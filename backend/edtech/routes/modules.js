

import express from "express";
import pool from "../config/database.js";
import authMiddleware, { authOnly, canManage } from "../middleware/auth.js";

const router = express.Router()

/* ------------------------------------------------------------ module groups
 *
 * Optional headings over a course's modules ("Physical", "Organic",
 * "Inorganic" inside Chemistry). Registered before every `/:id` route, which
 * would otherwise take "groups" for a module id.
 *
 * These use authOnly and check ownership against the course themselves:
 * authMiddleware's id inference does not know what a group is.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === "string" && UUID_RE.test(v);

/** The course if this user may manage it, else sends the error and returns null. */
async function managedCourse(courseId, user, res) {
    if (!isUuid(courseId)) {
        res.status(400).json({ error: "courseId is required" });
        return null;
    }
    const r = await pool.query(
        `SELECT id, educator_id FROM courses WHERE id = $1 AND is_active = true`,
        [courseId]
    );
    if (r.rows.length === 0) {
        res.status(404).json({ error: "Course not found" });
        return null;
    }
    if (!canManage(r.rows[0].educator_id, user)) {
        res.status(403).json({ error: "Only the course owner or an admin can change its module groups" });
        return null;
    }
    return r.rows[0];
}

/** A group and the course it belongs to, if this user may manage it. */
async function managedGroup(groupId, user, res) {
    if (!isUuid(groupId)) {
        res.status(404).json({ error: "Group not found" });
        return null;
    }
    const r = await pool.query(
        `SELECT g.id, g.course_id, c.educator_id
           FROM module_groups g JOIN courses c ON c.id = g.course_id
          WHERE g.id = $1 AND c.is_active = true`,
        [groupId]
    );
    if (r.rows.length === 0) {
        res.status(404).json({ error: "Group not found" });
        return null;
    }
    if (!canManage(r.rows[0].educator_id, user)) {
        res.status(403).json({ error: "Only the course owner or an admin can change its module groups" });
        return null;
    }
    return r.rows[0];
}

/**
 * Is groupId one of this course's groups? null/"" means "no group" and is fine.
 * Returns the id to store, or undefined when it does not belong to the course.
 */
async function groupForCourse(groupId, courseId) {
    if (groupId === null || groupId === "") return null;
    if (!isUuid(groupId)) return undefined;
    const r = await pool.query(
        `SELECT id FROM module_groups WHERE id = $1 AND course_id = $2`,
        [groupId, courseId]
    );
    return r.rows[0]?.id;
}

const cleanTitle = (t) => (typeof t === "string" ? t.trim().slice(0, 255) : "");

// PUT /api/modules/groups/enabled  { courseId, enabled }
router.put("/groups/enabled", authOnly, async (req, res) => {
    try {
        const { courseId, enabled } = req.body;
        if (typeof enabled !== "boolean") {
            return res.status(400).json({ error: "enabled must be true or false" });
        }
        if (!(await managedCourse(courseId, req.user, res))) return;
        await pool.query(
            `UPDATE courses SET module_groups_enabled = $1, updated_at = NOW() WHERE id = $2`,
            [enabled, courseId]
        );
        res.json({ success: true, enabled });
    } catch (err) {
        console.error("Module groups toggle error:", err);
        res.status(500).json({ error: err.message });
    }
});

// PUT /api/modules/groups/reorder  { courseId, orderedIds }
router.put("/groups/reorder", authOnly, async (req, res) => {
    try {
        const { courseId, orderedIds } = req.body;
        if (!Array.isArray(orderedIds) || orderedIds.length === 0 || !orderedIds.every(isUuid)) {
            return res.status(400).json({ error: "orderedIds array is required" });
        }
        if (!(await managedCourse(courseId, req.user, res))) return;
        // The whole list, every group once: a partial list would leave the
        // groups it skipped sharing positions with the ones it moved.
        const all = await pool.query(`SELECT id FROM module_groups WHERE course_id = $1`, [courseId]);
        const known = new Set(all.rows.map((r) => r.id));
        if (new Set(orderedIds).size !== orderedIds.length
            || orderedIds.length !== known.size
            || !orderedIds.every((g) => known.has(g))) {
            return res.status(400).json({ error: "Send every group of this course once, in the new order" });
        }
        // Pinned to this course, so ids from another course are never touched.
        const { rowCount } = await pool.query(
            `UPDATE module_groups AS g
                SET group_order = v.ord, updated_at = NOW()
               FROM (
                    SELECT unnest($2::uuid[]) AS id,
                           generate_subscripts($2::uuid[], 1) - 1 AS ord
               ) AS v
              WHERE g.id = v.id AND g.course_id = $1::uuid`,
            [courseId, orderedIds]
        );
        res.json({ success: true, reordered: rowCount });
    } catch (err) {
        console.error("Module group reorder error:", err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/modules/groups  { courseId, title }
router.post("/groups", authOnly, async (req, res) => {
    try {
        const { courseId } = req.body;
        const title = cleanTitle(req.body.title);
        if (!title) return res.status(400).json({ error: "Give the group a name" });
        if (!(await managedCourse(courseId, req.user, res))) return;
        const result = await pool.query(
            `INSERT INTO module_groups (course_id, title, group_order)
             VALUES ($1, $2, (SELECT COALESCE(MAX(group_order), -1) + 1 FROM module_groups WHERE course_id = $1))
             RETURNING id, course_id, title, group_order`,
            [courseId, title]
        );
        res.status(201).json({ success: true, group: result.rows[0] });
    } catch (err) {
        console.error("Module group create error:", err);
        res.status(500).json({ error: err.message });
    }
});

// PUT /api/modules/groups/:groupId  { title }
router.put("/groups/:groupId", authOnly, async (req, res) => {
    try {
        const title = cleanTitle(req.body.title);
        if (!title) return res.status(400).json({ error: "Give the group a name" });
        if (!(await managedGroup(req.params.groupId, req.user, res))) return;
        const result = await pool.query(
            `UPDATE module_groups SET title = $1, updated_at = NOW() WHERE id = $2
             RETURNING id, course_id, title, group_order`,
            [title, req.params.groupId]
        );
        res.json({ success: true, group: result.rows[0] });
    } catch (err) {
        console.error("Module group rename error:", err);
        res.status(500).json({ error: err.message });
    }
});

// DELETE /api/modules/groups/:groupId — its modules stay, ungrouped.
router.delete("/groups/:groupId", authOnly, async (req, res) => {
    try {
        if (!(await managedGroup(req.params.groupId, req.user, res))) return;
        await pool.query(`DELETE FROM module_groups WHERE id = $1`, [req.params.groupId]);
        res.json({ success: true });
    } catch (err) {
        console.error("Module group delete error:", err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/modules
router.post("/", authMiddleware, async (req, res) => {
    try {
        const { course_id, title, description } = req.body;

        // Only the course's owner or an admin may add modules to it.
        // authMiddleware has no :id here, so it never checked this.
        if (!(await managedCourse(course_id, req.user, res))) return;

        // Optional. An id from another course is refused rather than stored.
        let groupId = null;
        if (req.body.group_id !== undefined) {
            groupId = await groupForCourse(req.body.group_id, course_id);
            if (groupId === undefined) {
                return res.status(400).json({ error: "That group does not belong to this course" });
            }
        }

        // FIX: Removed 'AND is_active = true' from this query.
        // It will now safely count deleted modules to avoid unique constraint crashes.
        const orderResult = await pool.query(
            `SELECT COALESCE(MAX(module_order), -1) + 1 AS next_order FROM modules WHERE course_id = $1`,
            [course_id]
        );
        
        const nextOrder = orderResult.rows[0]?.next_order || 0;
        
        const result = await pool.query(`
            INSERT INTO modules (course_id, title, description, module_order, content_ids, is_active, group_id)
            VALUES ($1, $2, $3, $4, $5, true, $6) RETURNING *
        `, [course_id, title, description, nextOrder, [], groupId]);
        
        res.status(201).json({ success: true, module: result.rows[0] });
    } catch (err) {
        console.error("Module creation error:", err);
        res.status(500).json({ success: false, error: err.message });
    }
});
// GET /api/modules/:id
router.get("/:id", async (req, res) => {
    try {
        const { id } = req.params;
        const result = await pool.query(`SELECT * FROM modules WHERE id = $1 AND is_active = true`, [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Module not found" });
        }
        res.json({ success: true, module: result.rows[0] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// GET /api/courses/:courseId/modules
router.get("/courses/:courseId/modules", async (req, res) => {
    try {
        const { courseId } = req.params;
        const result = await pool.query(`
            SELECT * FROM modules 
            WHERE course_id = $1 AND is_active = true
            ORDER BY module_order ASC
        `, [courseId]);
        res.json({ success: true, modules: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * PUT /api/modules/reorder — set the order of chapters within one course.
 *
 * Body: { courseId, orderedIds: [moduleId, ...] }
 *
 * Registered BEFORE `/:id` on purpose. Express matches in registration order,
 * so putting this after would let `/:id` swallow it — the request would arrive
 * at the update handler with id === "reorder", fail to find that module, and
 * answer 404 for a route that plainly exists. The same trap is documented in
 * routes/content.js for stream-image.
 *
 * One statement rather than a loop. Twenty chapters meant twenty round trips,
 * and a connection that died halfway left the list half-reordered — which is
 * worse than not reordering at all, because the order it lands in is one nobody
 * chose. A single UPDATE ... FROM (VALUES ...) is atomic by construction.
 */
router.put("/reorder", authMiddleware, async (req, res) => {
    try {
        const { courseId, orderedIds } = req.body;

        if (!courseId) return res.status(400).json({ error: "courseId is required" });
        if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
            return res.status(400).json({ error: "orderedIds array is required" });
        }

        /*
         * Ownership is checked against the course, not each module.
         *
         * authMiddleware cannot help here: there is no :id in the path for it
         * to resolve, so req.isCourseCreator is never set for this route.
         */
        const course = await pool.query(
            `SELECT educator_id FROM courses WHERE id = $1 AND is_active = true`,
            [courseId]
        );
        if (course.rows.length === 0) {
            return res.status(404).json({ error: "Course not found" });
        }
        if (!canManage(course.rows[0].educator_id, req.user)) {
            return res.status(403).json({ error: "Only the course owner can reorder its chapters" });
        }

        /*
         * The WHERE clause pins the update to this course.
         *
         * Without it, a caller could pass any module id at all and silently
         * renumber chapters in somebody else's course — the ids are the only
         * thing being trusted, so they have to be constrained to the course we
         * just authorised.
         */
        const { rowCount } = await pool.query(
            `UPDATE modules AS m
                SET module_order = v.ord, updated_at = NOW()
               FROM (
                    SELECT unnest($2::uuid[]) AS id,
                           generate_subscripts($2::uuid[], 1) - 1 AS ord
               ) AS v
              WHERE m.id = v.id
                AND m.course_id = $1::uuid`,
            [courseId, orderedIds]
        );

        res.json({ success: true, reordered: rowCount });
    } catch (err) {
        console.error("Module reorder error:", err);
        res.status(500).json({ error: err.message });
    }
});

// PUT /api/modules/:id
router.put("/:id", authMiddleware, async (req, res) => {
    try {
        const { id } = req.params;
        const { title, description, module_order } = req.body;
        
        if (!req.isCourseCreator) {
            return res.status(403).json({ error: "Only course creator can update modules" });
        }

        /*
         * Checked against the module's own course. Inside this router
         * authMiddleware takes a module id for a content id, misses, and lets
         * any educator through — so one teacher could edit another's modules.
         */
        const owner = await pool.query(
            `SELECT m.course_id, c.educator_id
               FROM modules m JOIN courses c ON c.id = m.course_id
              WHERE m.id = $1`,
            [id]
        );
        if (owner.rows.length === 0) return res.status(404).json({ error: "Module not found" });
        if (!canManage(owner.rows[0].educator_id, req.user)) {
            return res.status(403).json({ error: "Only the course owner or an admin can update its modules" });
        }

        const updateFields = [];
        const values = [];
        let paramCounter = 1;
        
        if (title !== undefined) {
            updateFields.push(`title = $${paramCounter++}`);
            values.push(title === "" ? null : title);
        }
        if (description !== undefined) {
            updateFields.push(`description = $${paramCounter++}`);
            values.push(description === "" ? null : description);
        }
        if (module_order !== undefined) {
            updateFields.push(`module_order = $${paramCounter++}`);
            values.push(module_order);
        }
        if (req.body.group_id !== undefined) {
            const groupId = await groupForCourse(req.body.group_id, owner.rows[0].course_id);
            if (groupId === undefined) {
                return res.status(400).json({ error: "That group does not belong to this course" });
            }
            updateFields.push(`group_id = $${paramCounter++}`);
            values.push(groupId);
        }
        
        if (updateFields.length === 0) {
            return res.status(400).json({ error: "No fields to update" });
        }
        
        updateFields.push(`updated_at = NOW()`);
        values.push(id);
        
        const query = `
            UPDATE modules 
            SET ${updateFields.join(', ')}
            WHERE id = $${paramCounter}
            RETURNING *
        `;
        
        const result = await pool.query(query, values);
        res.json({ success: true, module: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DELETE /api/modules/:id
// DELETE /api/modules/:id
/**
 * PUT /api/modules/:moduleId/reorder
 * Body: { items: [{ id, type: 'content' | 'quiz' }, ...] }  — in display order
 *
 * Content and quizzes live in different tables but share a `priority` column,
 * which is what lets a quiz sit between two PDFs in one list.
 *
 * Position comes from the array index, so the list is renumbered 0..n-1 on
 * every save. That is deliberate: uploads default to the same priority, so
 * without a full renumber the values stay tied and the order is undefined.
 *
 * One UPDATE per table via unnest, inside a transaction — not a query per row.
 * A move near the top of the list renumbers most of it, and a partial write
 * would leave duplicate priorities and an order nobody chose.
 */
router.put("/:moduleId/reorder", authMiddleware, async (req, res) => {
    const client = await pool.connect();
    try {
        const { moduleId } = req.params;
        const { items } = req.body;

        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: "items must be a non-empty array" });
        }

        const ownership = await client.query(`
            SELECT c.educator_id, m.content_ids
            FROM modules m
            JOIN courses c ON m.course_id = c.id
            WHERE m.id = $1
        `, [moduleId]);

        if (ownership.rows.length === 0) {
            return res.status(404).json({ error: "Module not found" });
        }
        if (ownership.rows[0].educator_id !== req.user.id && req.user.role !== 'admin') {
            return res.status(403).json({ error: "Only the course creator can reorder content" });
        }

        // Only ids that genuinely belong to this module may be written.
        // Checking membership here rather than in a correlated subquery keeps
        // the SQL trivial (and testable) without weakening the guarantee: an
        // id from another course is simply never sent to the database.
        const moduleContentIds = new Set(
            (ownership.rows[0].content_ids || []).map(String)
        );

        // Split into the two tables, carrying each item's position.
        const contentIds = [];
        const contentPositions = [];
        const quizIds = [];
        const quizPositions = [];

        items.forEach((item, index) => {
            if (!item || !item.id) return;
            if (item.type === 'quiz') {
                quizIds.push(item.id);
                quizPositions.push(index);
            } else if (moduleContentIds.has(String(item.id))) {
                contentIds.push(item.id);
                contentPositions.push(index);
            }
        });

        await client.query("BEGIN");

        let contentUpdated = 0;
        let quizUpdated = 0;

        // One statement per row rather than a single unnest-based UPDATE.
        // Both are correct, but this form is plain SQL that can be verified
        // locally, and a module holds tens of items, not thousands — the extra
        // round trips inside one transaction are not worth untested cleverness.
        for (let i = 0; i < contentIds.length; i++) {
            const result = await client.query(
                `UPDATE content_items SET priority = $1 WHERE id = $2`,
                [contentPositions[i], contentIds[i]]
            );
            contentUpdated += result.rowCount;
        }

        for (let i = 0; i < quizIds.length; i++) {
            const result = await client.query(`
                UPDATE quizzes
                SET priority = $1, updated_at = NOW()
                WHERE id = $2 AND module_id = $3
            `, [quizPositions[i], quizIds[i], moduleId]);
            quizUpdated += result.rowCount;
        }

        await client.query("COMMIT");

        res.json({
            success: true,
            content: contentUpdated,
            quizzes: quizUpdated,
            total: contentUpdated + quizUpdated,
        });

    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        console.error("Module reorder error:", err);
        res.status(500).json({ success: false, error: err.message });
    } finally {
        client.release();
    }
});

router.delete("/:id", authMiddleware, async (req, res) => {
    try {
        const { id } = req.params;
        
        // 1. FIRST, fetch the educator_id from the database using a JOIN
        const courseResult = await pool.query(`
            SELECT c.educator_id 
            FROM courses c
            JOIN modules m ON c.id = m.course_id
            WHERE m.id = $1
        `, [id]);

        // 2. Check if the module actually exists before proceeding
        if (courseResult.rows.length === 0) {
            return res.status(404).json({ error: "Module not found" });
        }

        // 3. NOW we can safely check if the logged-in user is the creator
        if (!canManage(courseResult.rows[0].educator_id, req.user)) {
            return res.status(403).json({ error: "Only the course creator or an admin can delete modules" });
        }                
        
        // 4. Finally, do the actual soft-delete
        const result = await pool.query(`
            UPDATE modules 
            SET is_active = false, 
                updated_at = NOW()
            WHERE id = $1 AND is_active = true
            RETURNING id
        `, [id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: "Module not found or already deleted" });
        }
        
        res.json({ success: true, message: "Module deactivated successfully" });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});        
router.post("/:id/reactivate", authMiddleware, async (req, res) => {
    try {
        const { id } = req.params;
        
        if (!req.isCourseCreator) {
            return res.status(403).json({ error: "Only course creator can reactivate" });
        }
        
        const result = await pool.query(`
            UPDATE modules 
            SET is_active = true, 
                updated_at = NOW()
            WHERE id = $1 AND is_active = false
            RETURNING id
        `, [id]);
        
        res.json({ success: true, message: "Module reactivated successfully" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/modules/:moduleId/content
router.post("/:moduleId/content", authMiddleware, async (req, res) => {
    try {
        const { moduleId } = req.params;
        const { content_id } = req.body;
        
        if (!req.isCourseCreator) {
            return res.status(403).json({ error: "Only course creator can add content to modules" });
        }
        
        const moduleResult = await pool.query(
            `SELECT content_ids FROM modules WHERE id = $1 AND is_active = true`,
            [moduleId]
        );
        
        if (moduleResult.rows.length === 0) {
            return res.status(404).json({ error: "Module not found or inactive" });
        }
        
        let currentIds = moduleResult.rows[0]?.content_ids || [];
        if (!currentIds.includes(content_id)) {
            currentIds.push(content_id);
            await pool.query(`UPDATE modules SET content_ids = $1, updated_at = NOW() WHERE id = $2`, [currentIds, moduleId]);
        }
        
        res.json({ success: true, message: "Content added to module" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// DELETE /api/modules/:moduleId/content/:contentId
router.delete("/:moduleId/content/:contentId", async (req, res) => {
    try {
        const { moduleId, contentId } = req.params;
        const moduleResult = await pool.query(`SELECT content_ids FROM modules WHERE id = $1`, [moduleId]);
        if (moduleResult.rows.length === 0) {
            return res.status(404).json({ error: "Module not found" });
        }
        const currentIds = moduleResult.rows[0]?.content_ids || [];
        const newIds = currentIds.filter(id => id !== contentId);
        await pool.query(`UPDATE modules SET content_ids = $1, updated_at = NOW() WHERE id = $2`, [newIds, moduleId]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

export default router;
