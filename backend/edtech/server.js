import express from "express";
import cors from "cors";
import "dotenv/config";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

// Import routes
import authRoutes from "./routes/auth.js";
import courseRoutes from "./routes/courses.js";
import { BUILTIN_COURSE_CATEGORIES } from "./constants/courseCategories.js";
import moduleRoutes from "./routes/modules.js";
import contentRoutes, { recoverInterruptedJobs } from "./routes/content.js";
import paymentRoutes, { PAYMENT_PROVIDER } from "./routes/payments.js";
import enrollmentRoutes from "./routes/enrollments.js";
import videoRoutes from "./routes/video.js";
import analyticsRoutes from "./routes/analytics.js";
import quizRoutes from "./routes/quiz.js";        // ✅ Quiz routes
import testRoutes from "./routes/test.js";        // ✅ Test routes (NEW)
import notificationRoutes from "./routes/notifications.js";
import supportRoutes from "./routes/support.js";
import homeRoutes from "./routes/home.js";
import galleryRoutes from "./routes/gallery.js";
import deviceRoutes from "./routes/devices.js";
import settingsRoutes from "./routes/settings.js";
import { verifyMail } from "./utils/mailer.js";

// Import config
import pool from "./config/database.js";
import { r2Client, R2_BUCKET_NAME } from "./config/r2.js";
import { RENEWED_TOKEN_HEADER, JWT_EXPIRES_IN } from "./config/jwt.js";
import { pipeStream } from "./utils/helpers.js";
import { reconcilePendingPayuOrders } from "./utils/payuSettlement.js";

const app = express();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMP_VIDEO_DIR = path.join(__dirname, "temp_videos");

if (!fs.existsSync(TEMP_VIDEO_DIR)) {
    fs.mkdirSync(TEMP_VIDEO_DIR, { recursive: true });
}

// ============================================
// Database Schema Setup
// ============================================
async function setupDatabase() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                email VARCHAR(255) UNIQUE NOT NULL,
                password_hash VARCHAR(255) NOT NULL,
                name VARCHAR(255) NOT NULL,
                phone VARCHAR(32),
                role VARCHAR(50) DEFAULT 'student',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`
            INSERT INTO users (id, email, password_hash, name, role)
            VALUES ('11111111-1111-1111-1111-111111111111', 'educator@example.com', 'hashed_password', 'Default Educator', 'educator')
            ON CONFLICT (id) DO NOTHING
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS courses (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                educator_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                title VARCHAR(255) NOT NULL,
                description TEXT,
                thumbnail_url TEXT,
                price DECIMAL(10,2) DEFAULT 0,
                status VARCHAR(50) DEFAULT 'draft',
                -- Nullable on purpose: 'uncategorised' is a real state, and a
                -- course with no category shows under "All" only rather than
                -- being filed under a board it may not belong to.
                category VARCHAR(64),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                is_active BOOLEAN DEFAULT TRUE,
                deleted_at TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS content_items (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                title VARCHAR(512) NOT NULL,
                description TEXT,
                content_type VARCHAR(50) NOT NULL,
                file_hash VARCHAR(64) UNIQUE,
                file_name VARCHAR(512),
                file_size_bytes BIGINT,
                mime_type VARCHAR(127),
                r2_key VARCHAR(1024),
                duration_seconds INT,
                thumbnail_url TEXT,
                status VARCHAR(50) DEFAULT 'processing',
                metadata JSONB DEFAULT '{}',
                created_by UUID REFERENCES users(id),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                is_published BOOLEAN DEFAULT TRUE,
                preview BOOLEAN DEFAULT FALSE,
                is_active BOOLEAN DEFAULT TRUE,
                deleted_at TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS modules (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
                title VARCHAR(255) NOT NULL,
                description TEXT,
                module_order INT DEFAULT 0,
                content_ids UUID[] DEFAULT '{}',
                is_published BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                is_active BOOLEAN DEFAULT TRUE,
                deleted_at TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS payment_orders (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                order_id VARCHAR(255) UNIQUE NOT NULL,
                user_id UUID REFERENCES users(id) ON DELETE CASCADE,
                course_id UUID REFERENCES courses(id) ON DELETE CASCADE,
                amount DECIMAL(10,2),
                currency VARCHAR(3) DEFAULT 'INR',
                status VARCHAR(50) DEFAULT 'created',
                razorpay_payment_id VARCHAR(255) UNIQUE,
                razorpay_signature VARCHAR(512),
                error_message TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        /*
         * enrollments and folders were never created here.
         *
         * Both are read and written all over the codebase, but the only
         * statement that mentioned enrollments was an ALTER adding expires_at.
         * On the production database that works, because the tables were made
         * by hand at some point; on a fresh one the ALTER throws, the catch
         * below swallows it, and every enrolment query fails afterwards with a
         * "relation does not exist" that looks nothing like the real cause.
         *
         * That made the schema impossible to stand up from scratch — which is
         * to say, impossible to develop against anything but production.
         */
        await pool.query(`
            CREATE TABLE IF NOT EXISTS enrollments (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
                status VARCHAR(50) DEFAULT 'pending',
                payment_status VARCHAR(50) DEFAULT 'pending',
                payment_id VARCHAR(255),
                amount_paid DECIMAL(10,2) DEFAULT 0,
                enrolled_at TIMESTAMPTZ DEFAULT NOW(),
                expires_at TIMESTAMPTZ DEFAULT NULL,
                last_accessed TIMESTAMPTZ DEFAULT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                updated_at TIMESTAMPTZ DEFAULT NOW(),
                -- Required: the purchase and renewal paths both rely on
                -- ON CONFLICT (user_id, course_id) to re-activate a lapsed
                -- enrolment rather than inserting a second row.
                UNIQUE (user_id, course_id)
            )
        `);

        // Tabs within a module. content_items, quizzes and test_files all carry
        // a folder_id pointing here.
        await pool.query(`
            CREATE TABLE IF NOT EXISTS folders (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                module_id UUID NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
                title VARCHAR(255) NOT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        // Installs that predate this block may lack the newer columns.
        await pool.query(`ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS last_accessed TIMESTAMPTZ`);
        await pool.query(`ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`);
        await pool.query(`ALTER TABLE content_items ADD COLUMN IF NOT EXISTS folder_id UUID`);
        /*
         * quizzes.folder_id is added further down, after the quizzes table is
         * created — not here.
         *
         * It used to sit on this line, which works on every database that
         * already has the table and fails on a brand new one: CREATE TABLE
         * quizzes is 20 lines below, so on an empty database this aborted
         * setupDatabase with 'relation "quizzes" does not exist' and every
         * table after it silently never got made.
         */
        await pool.query(`ALTER TABLE content_items ADD COLUMN IF NOT EXISTS priority INT DEFAULT 0`);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS video_progress (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                content_id UUID NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
                course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
                position INT DEFAULT 0,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(user_id, content_id)
            )
        `);

        // ============================================
        // QUIZ TABLES
        // ============================================
        await pool.query(`
            CREATE TABLE IF NOT EXISTS quizzes (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                module_id UUID REFERENCES modules(id) ON DELETE CASCADE,
                title VARCHAR(255) NOT NULL,
                description TEXT,
                created_by UUID REFERENCES users(id),
                folder_id UUID DEFAULT NULL,
                time_limit INT DEFAULT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS quiz_questions (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                quiz_id UUID REFERENCES quizzes(id) ON DELETE CASCADE,
                question_text TEXT NOT NULL,
                options JSONB NOT NULL,
                correct_option_index INT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        // ============================================
        // QUIZ ATTEMPT TABLES
        // ============================================
        await pool.query(`
            CREATE TABLE IF NOT EXISTS quiz_attempts (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                quiz_id UUID NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                score DECIMAL(5,2) DEFAULT 0,
                total_questions INT DEFAULT 0,
                correct_answers INT DEFAULT 0,
                answers JSONB DEFAULT '{}',
                time_taken INT DEFAULT 0,
                status VARCHAR(50) DEFAULT 'completed',
                started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                completed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(quiz_id, user_id)
            )
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS quiz_answers (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                attempt_id UUID NOT NULL REFERENCES quiz_attempts(id) ON DELETE CASCADE,
                question_id UUID NOT NULL REFERENCES quiz_questions(id) ON DELETE CASCADE,
                selected_option INT,
                is_correct BOOLEAN DEFAULT FALSE,
                answered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(attempt_id, question_id)
            )
        `);

        // ============================================
        // TEST FILES TABLE
        // ============================================
        await pool.query(`
            CREATE TABLE IF NOT EXISTS test_files (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                module_id UUID REFERENCES modules(id) ON DELETE CASCADE,
                title VARCHAR(255) NOT NULL,
                description TEXT,
                file_name VARCHAR(512) NOT NULL,
                file_size_bytes BIGINT,
                r2_key VARCHAR(1024) NOT NULL,
                folder_id UUID DEFAULT NULL,
                status VARCHAR(50) DEFAULT 'ready',
                created_by UUID REFERENCES users(id) ON DELETE SET NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                is_active BOOLEAN DEFAULT TRUE
            )
        `);

        // ============================================
        // INDEXES
        // ============================================
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_modules_course_id ON modules(course_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_content_items_hash ON content_items(file_hash)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_courses_educator_id ON courses(educator_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_payment_orders_order_id ON payment_orders(order_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_video_progress_user_content ON video_progress(user_id, content_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_quizzes_module_id ON quizzes(module_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_quiz_questions_quiz_id ON quiz_questions(quiz_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_quiz_attempts_quiz_id ON quiz_attempts(quiz_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_quiz_attempts_user_id ON quiz_attempts(user_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_quiz_answers_attempt_id ON quiz_answers(attempt_id)`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_test_files_module_id ON test_files(module_id)`);

        // CREATE TABLE IF NOT EXISTS does nothing to a table that already
        // exists, so new columns need an explicit ALTER or every existing
        // database silently lacks them.
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(32)`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`);

        // ============================================
        // STUDENT DETAILS
        // ============================================
        /*
         * Email stops being mandatory.
         *
         * Students sign up with a mobile number; an email address is optional
         * and many will not have one. The column stays UNIQUE, so two accounts
         * still cannot share an address — Postgres permits any number of NULLs
         * in a unique index, which is exactly the behaviour wanted here.
         */
        await pool.query(`ALTER TABLE users ALTER COLUMN email DROP NOT NULL`);

        /*
         * Phone becomes a login identifier, so it has to be unique.
         *
         * A partial index rather than a plain UNIQUE constraint: every account
         * created before this feature has phone NULL, and while Postgres would
         * tolerate those duplicates anyway, being explicit documents that only
         * real numbers are constrained.
         */
        await pool.query(`
            CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique
                ON users(phone) WHERE phone IS NOT NULL
        `);

        // Academic profile. All nullable: educators do not have a class, and
        // accounts created before this shipped have none of it.
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS class_level VARCHAR(20)`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS board VARCHAR(40)`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS state VARCHAR(80)`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS school VARCHAR(255)`);

        // Which tab a quiz belongs to. Moved here from above the quizzes
        // CREATE, where it could only ever work on a database that already
        // had the table.
        await pool.query(`ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS folder_id UUID`);

        // Quizzes need a sort key so they can be interleaved with PDFs and
        // videos in one ordered list. content_items already has `priority`;
        // this gives quizzes the same field so both sort together.
        await pool.query(`ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS priority INT DEFAULT 0`);

        // Manual course ordering on the educator dashboard. Course creation
        // now writes MAX + 1 into this, so a missing column would fail every
        // insert rather than just disabling the reorder arrows.
        await pool.query(`ALTER TABLE courses ADD COLUMN IF NOT EXISTS display_order INT DEFAULT 0`);

        // Per-quiz shuffling, teacher-controlled. Default true so quizzes that
        // already exist keep the anti-copying behaviour rather than silently
        // reverting to a fixed order when this ships.
        await pool.query(`ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS shuffle_questions BOOLEAN DEFAULT true`);
        await pool.query(`ALTER TABLE quizzes ADD COLUMN IF NOT EXISTS shuffle_options BOOLEAN DEFAULT true`);

        // Timed access. NULL on both means unlimited, so every existing course
        // and every enrolment already sold keeps working untouched.
        await pool.query(`ALTER TABLE courses ADD COLUMN IF NOT EXISTS access_duration_months INT DEFAULT NULL`);
        /*
         * TIMESTAMPTZ, not TIMESTAMP.
         *
         * A bare TIMESTAMP stores a wall-clock reading with no zone attached.
         * Postgres then evaluates `expires_at > NOW()` using the database
         * session's zone, while the browser reads the serialised value as an
         * instant in its own — so the server could report "access until today"
         * for a row the student's browser had already shown as expired. The
         * two disagreed by exactly the offset between them.
         *
         * An expiry is a moment in time, not a wall-clock reading, so it needs
         * a type that says which moment.
         */
        await pool.query(`ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ DEFAULT NULL`);

        /*
         * Convert installs created before the type was corrected.
         *
         * The old values must be interpreted in the NODE process's zone, not
         * the database's. node-postgres serialises a JS Date to a local
         * wall-clock string, and a naive TIMESTAMP column keeps exactly that —
         * so the reading was recorded in the app server's zone. Converting
         * with the database's zone instead shifts every row by the offset
         * between them, which on an IST app server against a UTC database
         * pushed every expiry 5.5 hours into the future and stopped anything
         * expiring at all.
         */
        const nodeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        await pool.query(`
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'enrollments'
                      AND column_name = 'expires_at'
                      AND data_type = 'timestamp without time zone'
                ) THEN
                    ALTER TABLE enrollments
                        ALTER COLUMN expires_at TYPE TIMESTAMPTZ
                        USING expires_at AT TIME ZONE ${JSON.stringify(nodeZone).replace(/"/g, "'")};
                END IF;
            END $$;
        `);
        // Short-duration override, so the expiry behaviour can be verified
        // without waiting a calendar month. Takes precedence over months.
        await pool.query(`ALTER TABLE courses ADD COLUMN IF NOT EXISTS access_duration_minutes INT DEFAULT NULL`);
        // Every access check filters on it, and it is the column that decides
        // whether a student can open a paid course.
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_enrollments_expires_at ON enrollments(expires_at)`);

        /*
         * Stamped the first time a course is announced to students.
         *
         * Publishing is a toggle, and a teacher fixing a typo may well
         * unpublish and republish several times. Without a record that the
         * announcement already went out, every one of those flips would push a
         * fresh notification to every student on the platform.
         *
         * NULL means "never announced", which is the correct starting state
         * for courses that already exist — they are not new to anyone.
         */
        await pool.query(`ALTER TABLE courses ADD COLUMN IF NOT EXISTS announced_at TIMESTAMPTZ DEFAULT NULL`);

        /*
         * Drives the filter chips on the student home screen.
         *
         * VARCHAR(64) rather than an enum type: the list of boards will change
         * (a new exam, a new state board) and adding a value to a Postgres enum
         * is a migration, whereas adding one to the shared JS constant is a
         * one-line change validated in the API.
         */
        await pool.query(`ALTER TABLE courses ADD COLUMN IF NOT EXISTS category VARCHAR(64) DEFAULT NULL`);

        /*
         * Which gateway took the money, and its id for the payment.
         *
         * payment_orders was built around Razorpay: `razorpay_payment_id` and
         * `razorpay_signature` are named for it. Storing PayU's mihpayid in a
         * column called razorpay_payment_id would be a lie that survives in the
         * accounting records, so PayU gets its own column and the Razorpay ones
         * are left to mean what they say.
         *
         * Existing rows predate any choice of gateway and are all Razorpay,
         * which is why that is the default.
         */
        await pool.query(
            `ALTER TABLE payment_orders
             ADD COLUMN IF NOT EXISTS provider VARCHAR(20) NOT NULL DEFAULT 'razorpay'`
        );
        await pool.query(
            `ALTER TABLE payment_orders
             ADD COLUMN IF NOT EXISTS gateway_payment_id VARCHAR(255)`
        );

        /*
         * The categories themselves, so teachers can add their own.
         *
         * The five built-ins used to be a hardcoded list in two files. That is
         * fine until a school needs "Rajasthan Board" or "Foundation" — then
         * adding one means a code change and a deploy.
         *
         * A table rather than free text on the course. The id is a slug, so
         * "HP Board", "HP board" and "hp  board" all collapse to hp_board
         * instead of becoming three chips that each hide two thirds of the
         * courses. The label is stored once here rather than per course, so
         * two courses cannot disagree about how the same category is spelled.
         *
         * No foreign key from courses.category. Existing rows hold ids that
         * predate this table, and a constraint would reject them at migration
         * time — a chip pointing at a deleted category is a cosmetic problem,
         * a failed boot is not.
         */
        await pool.query(`
            CREATE TABLE IF NOT EXISTS course_categories (
                id VARCHAR(64) PRIMARY KEY,
                label VARCHAR(64) NOT NULL,
                -- Built-ins cannot be renamed or removed by a teacher: the
                -- frontend ships them for first paint, so a renamed one would
                -- read differently before and after the page finished loading.
                is_builtin BOOLEAN NOT NULL DEFAULT FALSE,
                created_by UUID REFERENCES users(id) ON DELETE SET NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        /*
         * Seeded idempotently. ON CONFLICT DO UPDATE rather than DO NOTHING so
         * a corrected built-in label reaches an existing database, which
         * DO NOTHING would silently skip.
         */
        /*
         * The order the chips appear in, which a teacher can change.
         *
         * Seeded from the shipped array's own order so an existing database
         * keeps the arrangement it already had, rather than jumping to
         * alphabetical the moment this column appears.
         */
        /*
         * Home-screen banner images.
         *
         * Their own table rather than a flag on courses. The carousel used to
         * be "published classes that happen to have a thumbnail", which made
         * the most prominent surface in the app a side effect of a teacher
         * uploading a cover.
         *
         * link_course_id is ON DELETE SET NULL, deliberately. CASCADE would
         * mean deleting a class silently removes a banner an admin uploaded
         * and positioned — losing their work to a change they made somewhere
         * else entirely. The banner survives with no link and the admin can
         * repoint or remove it.
         */
        await pool.query(`
            CREATE TABLE IF NOT EXISTS gallery_images (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                image_url TEXT NOT NULL,
                caption VARCHAR(120),
                link_course_id UUID REFERENCES courses(id) ON DELETE SET NULL,
                sort_order INT NOT NULL DEFAULT 0,
                is_active BOOLEAN NOT NULL DEFAULT TRUE,
                created_by UUID REFERENCES users(id) ON DELETE SET NULL,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `);

        await pool.query(`ALTER TABLE course_categories ADD COLUMN IF NOT EXISTS sort_order INT`);
        await pool.query(`
            UPDATE course_categories SET sort_order = 1000
             WHERE sort_order IS NULL AND is_builtin = FALSE
        `);

        /*
         * Seeded once, on an empty table — not re-asserted on every boot.
         *
         * The five are a starting point, not a permanent fixture: a teacher can
         * delete any of them. Re-inserting them at startup would bring a
         * deleted tag back the next time the server restarted, which is the
         * worst kind of bug — it works when you test it and undoes itself
         * overnight.
         *
         * A school that genuinely wants them all gone ends up with an empty
         * table, and that is a legitimate state rather than a signal to reseed.
         */
        /*
         * Created here rather than with the other settings tables further down.
         *
         * The seeding below reads and writes platform_settings, and the CREATE
         * used to sit ~240 lines after this point — so on an empty database
         * this whole block failed with 'relation "platform_settings" does not
         * exist'. It worked everywhere it was ever tested because those
         * databases already had the table.
         *
         * IF NOT EXISTS, so an existing install is unaffected.
         */
        await pool.query(`
            CREATE TABLE IF NOT EXISTS platform_settings (
                id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
                theme VARCHAR(40) DEFAULT 'default',
                mode VARCHAR(32) DEFAULT 'light',
                density VARCHAR(32) DEFAULT 'comfortable',
                updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
                updated_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        /*
         * Marked, not inferred from the table being empty.
         *
         * "Empty means never seeded" is wrong in exactly the case that matters:
         * a school that deletes all five ends up with an empty table and gets
         * them all back on the next restart. A flag records that seeding
         * happened once, so an empty table stays empty because someone meant
         * it to be.
         */
        await pool.query(
            `ALTER TABLE platform_settings
             ADD COLUMN IF NOT EXISTS categories_seeded BOOLEAN NOT NULL DEFAULT FALSE`
        );
        await pool.query(
            `INSERT INTO platform_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`
        );

        const seeded = await pool.query(
            `SELECT categories_seeded FROM platform_settings WHERE id = 1`
        );
        if (!seeded.rows[0]?.categories_seeded) {
            for (const c of BUILTIN_COURSE_CATEGORIES) {
                await pool.query(
                    `INSERT INTO course_categories (id, label, is_builtin, sort_order)
                          VALUES ($1, $2, TRUE, $3)
                     ON CONFLICT (id) DO NOTHING`,
                    [c.id, c.label, BUILTIN_COURSE_CATEGORIES.indexOf(c)]
                );
            }
            await pool.query(
                `UPDATE platform_settings SET categories_seeded = TRUE WHERE id = 1`
            );
        }

        /*
         * Personal appearance override.
         *
         * All four are nullable, and null is meaningful: it means "follow
         * whatever the school has set". A default of 'default' would be wrong
         * — it would pin every existing account to one palette the moment this
         * column appeared, and a teacher changing the platform theme would
         * then have no effect on anyone.
         *
         * Separate from platform_settings on purpose. That table is one row
         * for the whole site and only educators may write it; these columns
         * are per-account and every user owns their own.
         */
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pref_theme VARCHAR(64) DEFAULT NULL`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pref_mode VARCHAR(32) DEFAULT NULL`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pref_density VARCHAR(32) DEFAULT NULL`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS pref_style VARCHAR(32) DEFAULT NULL`);
        // The home screen filters on it and nothing else selects by it, so one
        // partial index over the rows that actually have a value is enough.
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_courses_category ON courses(category) WHERE category IS NOT NULL`);

        /*
         * Backfill: everything already published pre-dates this feature.
         *
         * Without this, the first publish-toggle on any existing course would
         * announce it as new, and a teacher tidying up their catalogue could
         * notify every student about a course that has been up for months.
         */
        await pool.query(`
            UPDATE courses
               SET announced_at = COALESCE(updated_at, created_at, NOW())
             WHERE announced_at IS NULL
               AND status = 'published'
        `);

        // ============================================
        // PASSWORD RESET
        // ============================================
        /*
         * The OTP is stored hashed, like a password.
         *
         * A reset code is a temporary credential: anyone holding it can take
         * the account. Storing it in plain text means a leaked database dump —
         * or a stray log of a query — hands over every in-flight reset. bcrypt
         * costs a few milliseconds on a route nobody hits in a loop.
         *
         * `attempts` caps guessing: six digits is a million combinations, which
         * is a lot for a human and nothing for a script.
         */
        await pool.query(`
            CREATE TABLE IF NOT EXISTS password_resets (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                code_hash TEXT NOT NULL,
                expires_at TIMESTAMPTZ NOT NULL,
                attempts INT DEFAULT 0,
                consumed_at TIMESTAMPTZ DEFAULT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        // Every lookup is "the newest live reset for this user".
        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_password_resets_user
                ON password_resets(user_id, created_at DESC)
        `);

        /*
         * Clear out anything long dead on boot.
         *
         * Codes are useless minutes after they are issued, but the rows would
         * otherwise accumulate for the life of the install — and every one of
         * them is a bcrypt hash of a credential that no longer needs to exist.
         */
        await pool.query(`DELETE FROM password_resets WHERE created_at < NOW() - INTERVAL '7 days'`);

        // ============================================
        // EMAIL VERIFICATION
        // ============================================
        /*
         * A separate table from password_resets, not a `purpose` column on it.
         *
         * The two look alike but differ where it matters: a reset code lets
         * someone take over an account, a verification code only confirms an
         * address they already control. Sharing a table would mean one query
         * bug could let a verification code be spent as a reset — the kind of
         * mistake that is invisible until it is exploited.
         */
        await pool.query(`
            CREATE TABLE IF NOT EXISTS email_verifications (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                email VARCHAR(255) NOT NULL,
                code_hash TEXT NOT NULL,
                expires_at TIMESTAMPTZ NOT NULL,
                attempts INT DEFAULT 0,
                consumed_at TIMESTAMPTZ DEFAULT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_email_verifications_user
                ON email_verifications(user_id, created_at DESC)
        `);

        await pool.query(`DELETE FROM email_verifications WHERE created_at < NOW() - INTERVAL '7 days'`);

        /*
         * Codes sent to an address before any account exists.
         *
         * Keyed by email, not user_id — that is the whole difference. The
         * address is confirmed during signup, while the person is still filling
         * in the form, so there is no row in `users` to hang the code off yet.
         *
         * Rows here are not evidence of an account and must never be treated as
         * such: a completed verification produces a short-lived signed proof,
         * and the proof is what registration accepts.
         */
        await pool.query(`
            CREATE TABLE IF NOT EXISTS signup_email_verifications (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                email VARCHAR(255) NOT NULL,
                code_hash TEXT NOT NULL,
                expires_at TIMESTAMPTZ NOT NULL,
                attempts INT DEFAULT 0,
                consumed_at TIMESTAMPTZ DEFAULT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_signup_email_verifications_email
                ON signup_email_verifications(email, created_at DESC)
        `);
        /*
         * Which kind of account the code was requested for.
         *
         * Bound to the row, not just the request, because the proof handed out
         * on success carries it. Without that, someone could confirm a student
         * code for their own address and then post it to /register asking for
         * an educator account — the proof would be perfectly valid, and the
         * approval step would be decoration.
         */
        await pool.query(
            `ALTER TABLE signup_email_verifications
             ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'student'`
        );


        await pool.query(`DELETE FROM signup_email_verifications WHERE created_at < NOW() - INTERVAL '2 days'`);

        /*
         * The address is stored on the verification row as well as the user.
         *
         * Without it, a code issued for one address could be redeemed after
         * the address changed, marking the new one verified on the strength of
         * an email sent to the old one.
         */
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT FALSE`);

        /*
         * When the person closed their own account.
         *
         * Deletion anonymises rather than removing the row: enrolment and
         * payment records point at it, and losing those means a refund dispute
         * months later has nothing to check against. The identifying columns
         * are scrubbed and this timestamp records that it happened.
         *
         * It is also the flag every sign-in path checks. A scrubbed row still
         * has a password hash — a random one nobody holds — so this is what
         * makes "the account is gone" a stated rule rather than an accident of
         * the hash being unguessable.
         */
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL`);

        /*
         * Everyone who already has an account keeps it usable.
         *
         * Existing accounts were created before verification existed, so their
         * addresses are unverified by definition — but flagging them all would
         * put a warning banner in front of every current user for something
         * they had no way to do. They are grandfathered in; the requirement
         * applies to accounts created from here on.
         */
        await pool.query(`
            UPDATE users SET email_verified = TRUE
             WHERE email IS NOT NULL AND email_verified IS NOT TRUE
               AND created_at < NOW()
        `);

        // ============================================
        // PLATFORM APPEARANCE
        // ============================================
        /*
         * One row, enforced by a CHECK on a constant primary key.
         *
         * These are platform-wide settings, not per-user preferences — a second
         * row would mean two answers to "what does the site look like" with
         * nothing to say which wins. The constraint makes that unrepresentable
         * rather than merely discouraged.
         */
        /*
         * Widths sized to the longest allowed value, not guessed.
         *
         * density was VARCHAR(10) and "comfortable" is eleven characters, so
         * inserting the default row failed with "value too long" — and because
         * setupDatabase catches its own errors, the failure appeared as a log
         * line while everything after it in this block silently never ran.
         *
         * The allowed values live in routes/settings.js; if any gains a longer
         * option these need widening to match. 32 leaves room to do that
         * without another migration.
         */
        /*
         * platform_settings is created earlier now, above the category seeding
         * that reads and writes it — see the comment there. This block keeps
         * only the migrations that widen it.
         */

        /*
         * Widen columns on installs created before the fix.
         *
         * CREATE TABLE IF NOT EXISTS does nothing to a table that already
         * exists, so a database that got the narrow version keeps it — and
         * every attempt to save "comfortable" would go on failing.
         */
        await pool.query(`ALTER TABLE platform_settings ALTER COLUMN mode TYPE VARCHAR(32)`);
        await pool.query(`ALTER TABLE platform_settings ALTER COLUMN density TYPE VARCHAR(32)`);

        /*
         * The visual language, separate from the palette.
         *
         * 'brutal' is what the app was built in and stays the default, so
         * nothing changes for an existing install until someone chooses
         * otherwise.
         */
        await pool.query(
            `ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS style VARCHAR(32) DEFAULT 'brutal'`
        );

        /*
         * Device management. NULL device_limit = unlimited (the existing
         * behaviour), so nothing changes until an admin sets a number.
         */
        await pool.query(`ALTER TABLE platform_settings ADD COLUMN IF NOT EXISTS device_limit INT`);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS user_sessions (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                device_id VARCHAR(64),
                device_name VARCHAR(80),
                user_agent TEXT,
                ip VARCHAR(64),
                created_at TIMESTAMP NOT NULL DEFAULT NOW(),
                last_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
                revoked_at TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_user_sessions_active
                ON user_sessions (user_id) WHERE revoked_at IS NULL
        `);

        // Seed the single row so reads never have to cope with its absence.
        await pool.query(`
            INSERT INTO platform_settings (id, theme, mode, density, style)
            VALUES (1, 'eduverse', 'light', 'comfortable', 'soft')
            ON CONFLICT (id) DO NOTHING
        `);

        // ============================================
        // NOTIFICATIONS
        // ============================================
        /*
         * One row per recipient, not one row per event.
         *
         * The alternative — a single announcement row plus a join table of who
         * has read it — saves storage but makes every read expensive: the
         * unread badge, which polls, would need an anti-join against the read
         * table on each poll. Fanning out at write time means the badge is a
         * single indexed COUNT, and per-user state (read, dismissed) has an
         * obvious home. Writes are rare; reads happen every minute per user.
         */
        await pool.query(`
            CREATE TABLE IF NOT EXISTS notifications (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
                type VARCHAR(40) NOT NULL,
                title VARCHAR(255) NOT NULL,
                body TEXT,
                course_id UUID REFERENCES courses(id) ON DELETE CASCADE,
                link TEXT,
                read_at TIMESTAMPTZ DEFAULT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        // The feed query is "my notifications, newest first"; the badge is
        // "my unread count". Both are covered here.
        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_notifications_user_created
                ON notifications(user_id, created_at DESC)
        `);
        // Partial index: only unread rows are ever counted, and read rows
        // accumulate indefinitely, so indexing them wastes space.
        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_notifications_unread
                ON notifications(user_id) WHERE read_at IS NULL
        `);

        // ============================================
        // SUPPORT TICKETS
        // ============================================
        await pool.query(`
            CREATE TABLE IF NOT EXISTS support_tickets (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                subject VARCHAR(255) NOT NULL,
                category VARCHAR(40) DEFAULT 'other',
                course_id UUID REFERENCES courses(id) ON DELETE SET NULL,
                status VARCHAR(20) DEFAULT 'open',
                created_at TIMESTAMPTZ DEFAULT NOW(),
                updated_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        /*
         * The opening message is stored here too, rather than as a `body`
         * column on the ticket. A thread whose first entry lives in a
         * different table than the rest needs special-casing at every render
         * and every ordering; one uniform list does not.
         */
        await pool.query(`
            CREATE TABLE IF NOT EXISTS support_ticket_messages (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                ticket_id UUID NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
                user_id UUID REFERENCES users(id) ON DELETE SET NULL,
                body TEXT NOT NULL,
                created_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);

        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_support_tickets_user
                ON support_tickets(user_id, created_at DESC)
        `);
        await pool.query(`
            CREATE INDEX IF NOT EXISTS idx_support_ticket_messages_ticket
                ON support_ticket_messages(ticket_id, created_at)
        `);

        /* ============================================================
         * Schema that only ever existed in hand-run migration scripts.
         *
         * migrate.js and migrate-progress.js were run once, by hand, against
         * the live database — and never folded back in here. The result is a
         * schema split across three files where only one of them runs
         * automatically, so every database created from scratch since then has
         * been missing columns the application writes to on ordinary paths.
         *
         * It stayed invisible because nobody built a fresh database: every
         * environment was a copy of one that had already had the scripts run
         * against it. The first genuinely empty database (Neon) failed on
         * `column c.parent_course_id does not exist` from the dashboard.
         *
         * Everything below is idempotent, so an existing install is unchanged.
         * Placed last, after every CREATE TABLE above, so the tables exist.
         * ============================================================ */

        // Links a sub-course ("Mathematics") to its parent class ("9th Class").
        // 36 references across 7 files — enrolment inheritance, the dashboard,
        // notifications and access checks all read it.
        await pool.query(
            `ALTER TABLE courses ADD COLUMN IF NOT EXISTS parent_course_id UUID REFERENCES courses(id) DEFAULT NULL`
        );

        /*
         * Columns the users table grew by hand.
         *
         * last_login is the instructive one: routes/auth.js carries a comment
         * saying it "has existed since the first schema", and it never did.
         * stampLastLogin() swallows its own errors, so every login has been
         * failing to record one, silently, for as long as that comment has been
         * wrong — and routes/analytics.js selects the column outright, which
         * breaks the Students view on any database that was built rather than
         * copied.
         *
         * is_active and phone_verified default to the values the old rows
         * carried, so a restored backup reads the same as it did before.
         */
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login TIMESTAMPTZ`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified BOOLEAN DEFAULT FALSE`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT`);

        /*
         * Which payment bought this enrolment.
         *
         * VARCHAR to match payment_orders.order_id, which is the provider's own
         * reference string rather than a uuid — PayU and Razorpay both issue
         * their own format, so this is not a foreign key to our ids.
         *
         * No constraint back to payment_orders: a free enrolment has no order
         * at all, and a manually granted one has no order either.
         */
        await pool.query(`ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS order_id VARCHAR(255)`);

        /*
         * How an enrolment came about, and who made it happen.
         *
         * Admins needed to see "who enrolled when and how" — online, free, or
         * paid in cash at the office and granted by hand. Rows from before this
         * column existed stay NULL and are classified from payment_orders when
         * read (see GET /api/analytics/students).
         */
        await pool.query(`ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS enrollment_method VARCHAR(20)`);
        await pool.query(`ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS granted_by UUID REFERENCES users(id) ON DELETE SET NULL`);
        await pool.query(`ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS enrollment_note TEXT`);

        /*
         * Optional groups of modules — "Physical", "Organic", "Inorganic" inside
         * Chemistry.
         *
         * Off by default per course (module_groups_enabled), so every existing
         * course keeps its flat list until a teacher turns grouping on. Turning
         * it off again hides the headings but keeps each module's group_id, so
         * the grouping comes back as it was.
         *
         * Deleting a group never deletes modules: ON DELETE SET NULL leaves them
         * ungrouped.
         */
        await pool.query(`
            CREATE TABLE IF NOT EXISTS module_groups (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                course_id UUID NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
                title VARCHAR(255) NOT NULL,
                group_order INT DEFAULT 0,
                created_at TIMESTAMPTZ DEFAULT NOW(),
                updated_at TIMESTAMPTZ DEFAULT NOW()
            )
        `);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_module_groups_course_id ON module_groups(course_id)`);
        await pool.query(`ALTER TABLE modules ADD COLUMN IF NOT EXISTS group_id UUID REFERENCES module_groups(id) ON DELETE SET NULL`);
        await pool.query(`ALTER TABLE courses ADD COLUMN IF NOT EXISTS module_groups_enabled BOOLEAN DEFAULT FALSE`);

        /*
         * Chapter tabs had no order of their own.
         *
         * The list endpoint sorted them by created_at, which is not an order so
         * much as an accident: whatever sequence a teacher happened to create
         * them in was the sequence students saw for ever, and nothing could
         * change it. Adding "Revision" early meant it sat before chapter one.
         */
        await pool.query(`ALTER TABLE folders ADD COLUMN IF NOT EXISTS sort_order INT DEFAULT 0`);

        /*
         * Backfill from creation time, once.
         *
         * Every existing row defaults to 0, so without this they would all tie
         * and fall back to an arbitrary order — the tabs would appear to
         * shuffle themselves the moment this shipped. Numbering by created_at
         * reproduces exactly what was on screen before, so the change is
         * invisible until someone actually moves a tab.
         *
         * Guarded on "every row in this module is still 0", so it runs once and
         * never undoes a teacher's arrangement afterwards.
         */
        await pool.query(`
            WITH unordered AS (
                SELECT module_id
                  FROM folders
                 GROUP BY module_id
                HAVING BOOL_AND(COALESCE(sort_order, 0) = 0) AND COUNT(*) > 1
            ),
            numbered AS (
                SELECT f.id,
                       ROW_NUMBER() OVER (PARTITION BY f.module_id ORDER BY f.created_at) - 1 AS ord
                  FROM folders f
                  JOIN unordered u ON u.module_id = f.module_id
            )
            UPDATE folders SET sort_order = n.ord
              FROM numbered n
             WHERE folders.id = n.id
        `);

        // Written by the completion tracking in routes/video.js. Without it,
        // every attempt to record that a student finished a video or PDF fails.
        await pool.query(
            `ALTER TABLE video_progress ADD COLUMN IF NOT EXISTS is_completed BOOLEAN DEFAULT FALSE`
        );

        // Quiz questions can carry a diagram.
        await pool.query(
            `ALTER TABLE quiz_questions ADD COLUMN IF NOT EXISTS image_url TEXT`
        );

        // Stamped whenever an attempt changes, by the submit/answer routes.
        await pool.query(
            `ALTER TABLE quiz_attempts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()`
        );

        /*
         * What makes `ON CONFLICT (attempt_id, question_id)` legal.
         *
         * routes/quiz.js uses that clause in two places so a re-answered
         * question updates its row instead of duplicating. Postgres rejects
         * ON CONFLICT outright when no matching unique constraint exists, so
         * without this every quiz submission errors.
         *
         * ADD CONSTRAINT has no IF NOT EXISTS, so it is guarded by a lookup
         * rather than by swallowing the error — catching everything here would
         * also hide a genuine failure, such as the constraint being rejected
         * because existing rows already violate it.
         */
        const quizAnswerUnique = await pool.query(
            `SELECT 1 FROM pg_constraint WHERE conname = 'quiz_answers_attempt_question_unique'`
        );
        if (quizAnswerUnique.rows.length === 0) {
            await pool.query(
                `ALTER TABLE quiz_answers
                 ADD CONSTRAINT quiz_answers_attempt_question_unique UNIQUE (attempt_id, question_id)`
            );
        }

        // From migrate-progress.js. content_id is deliberately not a foreign
        // key: that script created it without one, and adding the reference now
        // would fail on any install holding rows for since-deleted content.
        await pool.query(`
            CREATE TABLE IF NOT EXISTS content_progress (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                user_id UUID REFERENCES users(id) ON DELETE CASCADE,
                course_id UUID REFERENCES courses(id) ON DELETE CASCADE,
                content_id UUID NOT NULL,
                is_completed BOOLEAN DEFAULT true,
                completed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(user_id, content_id)
            )
        `);
        await pool.query(
            `CREATE INDEX IF NOT EXISTS idx_content_progress_course ON content_progress(course_id, user_id)`
        );

        console.log("✅ Database schema ready");
    } catch (err) {
        console.error("❌ Database setup error:", err);
    }
}

setupDatabase()
    // Only after the schema is in place: the recovery reads content_items and
    // would race the migrations on a first boot.
    .then(() => recoverInterruptedJobs())
    .catch((err) => console.error("Startup tasks failed:", err));

/*
 * Settle PayU payments whose browser redirect never arrived.
 *
 * The redirect back from PayU is the student's browser, and browsers get
 * closed, lose signal, or stay in a UPI app. Every few minutes, ask PayU
 * about orders still waiting on an answer, so a paid student gets access
 * even if they never come back to the site.
 */
if (PAYMENT_PROVIDER === "payu") {
    let reconciling = false;
    const runPayuReconcile = async () => {
        if (reconciling) return;
        reconciling = true;
        try {
            const results = await reconcilePendingPayuOrders({
                minAgeMinutes: 5, maxAgeHours: 72, source: "job",
            });
            const recovered = results.filter((r) => r.outcome === "success").length;
            if (recovered) console.log(`💳 PayU reconcile: ${recovered} paid order(s) enrolled`);
        } catch (err) {
            console.error("PayU reconcile job failed:", err.message);
        } finally {
            reconciling = false;
        }
    };
    setTimeout(runPayuReconcile, 60 * 1000);
    setInterval(runPayuReconcile, 10 * 60 * 1000).unref();
}

// ============================================
// CORS Middleware (MUST BE FIRST!)
// ============================================
const corsOptions = {
    origin: ['http://localhost:5173', 'http://localhost:3000', 'https://sv.gridsphere.in', 'http://localhost:5174'],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    credentials: true,
    optionsSuccessStatus: 200
};
app.use(cors({
    origin: true, // ✅ Dynamically reflects the incoming request origin (bulletproof for dev & prod)
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],
    /*
     * Without this the sliding session silently does nothing in development.
     *
     * A cross-origin response's headers are invisible to JavaScript unless the
     * server names them here — fetch would see no X-Renewed-Token, the client
     * would never swap it in, and sessions would keep expiring on their original
     * clock. Production is same-origin behind nginx so it works either way,
     * which is exactly how this would have gone unnoticed.
     */
    exposedHeaders: [RENEWED_TOKEN_HEADER],
    credentials: true,
    optionsSuccessStatus: 200
}));

// ============================================
// Body Parsers & Security Headers
// ============================================
app.use(express.json({ limit: "500mb" }));
app.use(express.urlencoded({ limit: "500mb", extended: true }));

// Serve uploaded files statically
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/temp_videos', express.static(path.join(__dirname, 'temp_videos')));

app.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'self' http://localhost:5173 https://sv.gridsphere.in");
    next();
});

// ============================================
// Routes
// ============================================
app.use("/api/auth", authRoutes);
app.use("/api/courses", courseRoutes);
app.use("/api/modules", moduleRoutes);
app.use("/api/content", contentRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/enrollments", enrollmentRoutes);
app.use("/api/video", videoRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/quiz", quizRoutes);      // ✅ Quiz routes
app.use("/api/test", testRoutes);      // ✅ Test routes (NEW)
app.use("/api/notifications", notificationRoutes);
app.use("/api/support", supportRoutes);
app.use("/api/home", homeRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/gallery", galleryRoutes);
app.use("/api/devices", deviceRoutes);

// ============================================
// HLS Proxy Route
// ============================================
app.get("/api/hls/serve", async (req, res) => {
    try {
        const { videoId, path: hlsPathRaw } = req.query;
        if (!videoId || !hlsPathRaw) return res.status(400).send("Missing videoId or path");

        const hlsPath = hlsPathRaw;
        if (hlsPath.includes("..")) return res.status(400).send("Invalid path");

        const result = await pool.query(
            `SELECT r2_key, status FROM content_items WHERE id = $1`,
            [videoId]
        );
        if (result.rows.length === 0) return res.status(404).send("Content not found");

        const content = result.rows[0];
        if (content.status !== "ready") return res.status(202).send("Video still processing");
        if (!content.r2_key) return res.status(404).send("Manifest not found");

        const r2Base = content.r2_key.replace(/\/master\.m3u8$/, "");
        const r2Key = hlsPath === "master.m3u8" ? content.r2_key : `${r2Base}/${hlsPath}`;

        console.log(`HLS: ${videoId} → ${r2Key}`);

        let r2Response;
        try {
            const { GetObjectCommand } = await import("@aws-sdk/client-s3");
            r2Response = await r2Client.send(new GetObjectCommand({ Bucket: R2_BUCKET_NAME, Key: r2Key }));
        } catch (err) {
            if (err.name === "NoSuchKey" || err.$metadata?.httpStatusCode === 404) {
                console.error(`R2 not found: ${r2Key}`);
                return res.status(404).send(`Not found: ${hlsPath}`);
            }
            throw err;
        }

        const isM3u8 = hlsPath.endsWith(".m3u8");
        const isTs = hlsPath.endsWith(".ts");

        res.setHeader("Content-Type",
            isM3u8 ? "application/vnd.apple.mpegurl"
                : isTs ? "video/mp2t"
                    : "application/octet-stream"
        );
        res.setHeader("Cache-Control", "no-cache, no-store, private");
        res.setHeader("Access-Control-Allow-Origin", "*");
        
        if (r2Response.ContentLength) {
            res.setHeader("Content-Length", r2Response.ContentLength);
        }
        if (isTs) {
            /*
             * The biggest leak of the three. hls.js cancels in-flight segment
             * requests routinely — on seek, on quality change, and whenever it
             * has buffered far enough ahead — so this path aborted more often
             * than it completed. See pipeStream.
             */
            pipeStream(r2Response.Body, res, `hls ${videoId}/${hlsPath}`);
            return;
        }

        const chunks = [];
        for await (const chunk of r2Response.Body) chunks.push(chunk);
        let manifest = Buffer.concat(chunks).toString("utf-8");

        const currentDir = hlsPath.includes("/")
            ? hlsPath.substring(0, hlsPath.lastIndexOf("/") + 1)
            : "";

        const rewritten = manifest.split("\n").map(line => {
            const t = line.trim();
            if (!t || t.startsWith("#")) return line;
            if (t.startsWith("/api/") || t.startsWith("http")) return line;

            const fullPath = currentDir + t;
            return `/api/hls/serve?videoId=${videoId}&path=${encodeURIComponent(fullPath)}`;
        });

        res.send(rewritten.join("\n"));

    } catch (err) {
        console.error("HLS proxy error:", err);
        res.status(500).send("Proxy error: " + err.message);
    }
});

// ============================================
// Monitoring & Health
// ============================================
app.get("/api/transcode/active", (req, res) => {
    res.json({ success: true, activeJobs: [], count: 0 });
});

app.get("/api/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");
        res.json({ status: "ok", database: "connected", r2: "configured" });
    } catch (err) {
        res.status(500).json({ status: "error", database: "disconnected", error: err.message });
    }
});

// ============================================
// Error Handling
// ============================================
app.use((err, req, res, next) => {
    console.error("Unhandled error:", err);
    res.status(500).json({ error: "Internal server error", message: err.message });
});

// ============================================
// Start Server
// ============================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`\n${"=".repeat(70)}`);
    console.log(`🚀 Server running on http://localhost:${PORT}`);
    console.log(`📁 Temp:   ${TEMP_VIDEO_DIR}`);
    console.log(`☁️  R2:     ${R2_BUCKET_NAME}`);
    console.log(`📁 Routes loaded:`);
    console.log(`   - /api/auth`);
    console.log(`   - /api/courses`);
    console.log(`   - /api/modules`);
    console.log(`   - /api/content`);
    console.log(`   - /api/payments`);
    console.log(`   - /api/enrollments`);
    console.log(`   - /api/video`);
    console.log(`   - /api/analytics`);
    console.log(`   - /api/quiz`);
    console.log(`   - /api/test`);  // ✅ Added test route
    console.log(`   - /api/notifications`);
    console.log(`   - /api/support`);

    /*
     * Configuration the operator needs to know about, reported at boot.
     *
     * Both of these degrade quietly rather than failing: without SMTP a reset
     * code goes to this log instead of an inbox, and without Razorpay the paid
     * checkout returns "not available". Neither produces an error anyone would
     * notice until a user reports it, so they are surfaced here where the
     * person who can fix them is already looking.
     */
    console.log("");
    /*
     * Reports the provider the app actually resolved, not a second guess at it.
     *
     * This line used to test RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET directly,
     * so a fully working PayU install printed
     * "Payments: DISABLED — free courses still work" — while routes/payments.js,
     * a few lines earlier in the same boot, printed "Payments: PayU (test
     * mode)". Two messages, opposite claims, and the wrong one is the one that
     * sounds authoritative.
     *
     * Importing PAYMENT_PROVIDER means there is one answer. Adding a third
     * provider changes this line for free; duplicating the test is what let it
     * go stale in the first place.
     */
    console.log(
        PAYMENT_PROVIDER === "none"
            ? "💳 Payments: DISABLED — free courses still work"
            : `💳 Payments: enabled via ${PAYMENT_PROVIDER}`
    );

    /*
     * Printed because "why am I being logged out?" is unanswerable from the
     * outside: the lifetime lives in an env file on the server, and the symptom
     * — a sign-in screen some days later — looks identical whatever the cause.
     * One line at boot makes the setting checkable.
     */
    console.log(
        JWT_EXPIRES_IN
            ? `🔑 Sessions: ${JWT_EXPIRES_IN}, renewed on use (set JWT_EXPIRES_IN=never for no expiry)`
            : "🔑 Sessions: no expiry — tokens are valid until JWT_SECRET changes"
    );

    /*
     * Authenticate against the mail server at boot.
     *
     * Without this, wrong SMTP credentials are only discovered when a student
     * requests a reset code that never arrives — and the failure is a log line
     * nobody is watching, because the UI reports success either way (it has to:
     * telling the caller whether an address exists would leak who is
     * registered).
     *
     * Deliberately not awaited: mail is not required for the server to serve
     * requests, and a slow or unreachable SMTP host should not delay startup.
     */
    verifyMail().then((result) => {
        if (!result.configured) {
            console.log(`✉️  Email:   NOT CONFIGURED — reset codes print to this log`);
        } else if (result.ok) {
            console.log(`✉️  Email:   ✅ connected to ${process.env.SMTP_HOST} as ${process.env.SMTP_USER}`);
        } else {
            console.log(
                `\n${"=".repeat(70)}\n` +
                `❌ Email:   SMTP is configured but the login was REJECTED.\n` +
                `   Password reset codes will not be delivered.\n\n` +
                `${result.error}\n\n` +
                `   Raw error: ${result.raw}\n` +
                `${"=".repeat(70)}`
            );
        }
        console.log(`${"=".repeat(70)}\n`);
    });
});