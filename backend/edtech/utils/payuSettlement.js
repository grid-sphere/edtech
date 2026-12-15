import pool from "../config/database.js";
import { formatAmount, verifyTransaction, payuConfigured } from "./payu.js";
import { expiryFrom } from "./enrollmentAccess.js";
import { notifyCourseOwner } from "./notify.js";

/**
 * The one place a PayU order turns into course access.
 *
 * Three things feed it: the browser callback (surl/furl), the background
 * reconciliation job, and the student's own course page asking "did my
 * payment go through?". All three must agree, so all three call this.
 *
 * Idempotent: a completed order is never re-granted, so it is safe to run
 * as often as the signals arrive, in any order.
 *
 * @param {{txnid: string, status: string, amount: string|number,
 *          gatewayPaymentId?: string|null, errorMessage?: string|null,
 *          source: string}} p
 * @returns {Promise<{outcome: 'success'|'pending'|'failed'|'unknown',
 *                    courseId: string|null, userId: string|null}>}
 */
export async function settlePayuOrder({ txnid, status, amount, gatewayPaymentId, errorMessage, source }) {
    const client = await pool.connect();
    let granted = null;
    try {
        await client.query("BEGIN");

        const orderRes = await client.query(
            `SELECT user_id, course_id, amount, status
               FROM payment_orders
              WHERE order_id = $1 AND provider = 'payu'
              FOR UPDATE`,
            [txnid]
        );
        if (orderRes.rows.length === 0) {
            await client.query("ROLLBACK");
            console.error(`[payu:${source}] unknown txnid ${txnid}`);
            return { outcome: "unknown", courseId: null, userId: null };
        }

        const order = orderRes.rows[0];
        const ids = { courseId: order.course_id, userId: order.user_id };

        if (order.status === "completed") {
            await client.query("ROLLBACK");
            return { outcome: "success", ...ids };
        }

        const s = String(status || "").toLowerCase();

        /*
         * PayU reports UPI and netbanking payments as "pending" while the bank
         * has not answered yet. That is not a failure: the money usually lands
         * minutes later. Marking it failed here is how students used to pay
         * and never get the course.
         */
        if (s === "pending" || s === "in progress" || s === "initiated") {
            await client.query(
                `UPDATE payment_orders SET status = 'pending', updated_at = NOW()
                  WHERE order_id = $1 AND status IN ('created', 'pending', 'failed')`,
                [txnid]
            );
            await client.query("COMMIT");
            return { outcome: "pending", ...ids };
        }

        if (s !== "success") {
            await client.query(
                `UPDATE payment_orders
                    SET status = 'failed', error_message = $2, updated_at = NOW()
                  WHERE order_id = $1`,
                [txnid, errorMessage || s || "failed"]
            );
            await client.query("COMMIT");
            return { outcome: "failed", ...ids };
        }

        // The amount check is the guard against a signed response for a
        // smaller amount unlocking a pricier course. It must stay.
        if (formatAmount(order.amount) !== formatAmount(amount)) {
            const msg = `amount mismatch: expected ${formatAmount(order.amount)}, got ${formatAmount(amount)}`;
            await client.query(
                `UPDATE payment_orders SET status = 'failed', error_message = $2, updated_at = NOW()
                  WHERE order_id = $1`,
                [txnid, msg]
            );
            await client.query("COMMIT");
            console.error(`[payu:${source}] ${msg} on ${txnid} — money taken, access NOT granted; review manually`);
            return { outcome: "failed", ...ids };
        }

        await client.query(
            `UPDATE payment_orders
                SET status = 'completed',
                    gateway_payment_id = COALESCE($2, gateway_payment_id),
                    error_message = NULL,
                    updated_at = NOW()
              WHERE order_id = $1`,
            [txnid, gatewayPaymentId || null]
        );

        const duration = await client.query(
            `SELECT access_duration_months, access_duration_minutes FROM courses WHERE id = $1`,
            [order.course_id]
        );
        const expiresAt = expiryFrom({
            months: duration.rows[0]?.access_duration_months,
            minutes: duration.rows[0]?.access_duration_minutes,
        });

        /*
         * Upsert, not UPDATE. A plain UPDATE that matched no row (the pending
         * enrolment had gone missing) still committed the order as paid, with
         * nothing granted.
         *
         * expires_at never moves backwards: a payment confirmed late by the
         * reconciler must not cut short access the student already has.
         */
        await client.query(
            `INSERT INTO enrollments
                    (user_id, course_id, status, payment_status, payment_id, amount_paid, enrolled_at, expires_at, enrollment_method)
             VALUES ($1, $2, 'active', 'completed', $3, $4, NOW(), $5, 'payu')
             ON CONFLICT (user_id, course_id) DO UPDATE SET
                    status = 'active',
                    payment_status = 'completed',
                    enrollment_method = 'payu',
                    granted_by = NULL,
                    enrollment_note = NULL,
                    payment_id = EXCLUDED.payment_id,
                    amount_paid = EXCLUDED.amount_paid,
                    enrolled_at = NOW(),
                    expires_at = CASE
                        WHEN enrollments.status = 'active' AND enrollments.payment_status = 'completed'
                             AND enrollments.expires_at IS NULL THEN NULL
                        WHEN EXCLUDED.expires_at IS NULL THEN NULL
                        ELSE GREATEST(COALESCE(enrollments.expires_at, EXCLUDED.expires_at), EXCLUDED.expires_at)
                    END,
                    updated_at = NOW()`,
            [order.user_id, order.course_id, gatewayPaymentId || txnid, order.amount, expiresAt]
        );

        await client.query("COMMIT");
        if (source !== "callback") {
            console.log(`[payu:${source}] recovered paid order ${txnid} — enrolment granted`);
        }
        granted = { ...order };
        return { outcome: "success", ...ids };
    } catch (err) {
        try { await client.query("ROLLBACK"); } catch { /* connection already gone */ }
        throw err;
    } finally {
        client.release();
        if (granted) {
            notifyCourseOwner(granted.course_id, {
                type: "enrolment",
                title: "A student enrolled",
                body: `Paid ₹${granted.amount}`,
                actorId: granted.user_id,
                link: `/analytics`,
            }).catch((e) => console.error("[payu] notify failed:", e));
        }
    }
}

/**
 * Ask PayU what happened to one txnid and settle it accordingly.
 * Leaves the order untouched when PayU has no record of it.
 */
export async function reconcilePayuOrder(txnid, source = "verify") {
    const result = await verifyTransaction(txnid);
    if (!result) return { outcome: "unknown", courseId: null, userId: null };
    return settlePayuOrder({
        txnid,
        status: result.status,
        amount: result.amount,
        gatewayPaymentId: result.mihpayid,
        errorMessage: result.errorMessage,
        source,
    });
}

/**
 * Re-check PayU orders that never reached a final answer.
 *
 * @param {{userId?: string, courseId?: string, minAgeMinutes?: number,
 *          maxAgeHours?: number, includeFailed?: boolean, limit?: number,
 *          source?: string}} opts
 *   includeFailed also re-checks orders marked failed, except amount
 *   mismatches — older code marked PayU "pending" as failed, and PayU's own
 *   answer is authoritative either way.
 */
export async function reconcilePendingPayuOrders({
    userId = null,
    courseId = null,
    minAgeMinutes = 5,
    maxAgeHours = 72,
    includeFailed = false,
    limit = 50,
    source = "reconcile",
} = {}) {
    if (!payuConfigured) return [];

    const { rows } = await pool.query(
        `SELECT order_id
           FROM payment_orders
          WHERE provider = 'payu'
            AND (status IN ('created', 'pending')
                 OR ($5::boolean AND status = 'failed'
                     AND COALESCE(error_message, '') NOT LIKE 'amount mismatch%'))
            AND created_at <= NOW() - ($3::int * INTERVAL '1 minute')
            AND created_at >= NOW() - ($4::int * INTERVAL '1 hour')
            AND ($1::uuid IS NULL OR user_id = $1::uuid)
            AND ($2::uuid IS NULL OR course_id = $2::uuid)
          ORDER BY created_at DESC
          LIMIT $6`,
        [userId, courseId, minAgeMinutes, maxAgeHours, includeFailed, limit]
    );

    const results = [];
    for (const { order_id: txnid } of rows) {
        try {
            results.push({ txnid, ...(await reconcilePayuOrder(txnid, source)) });
        } catch (err) {
            console.error(`[payu:${source}] could not verify ${txnid}:`, err.message);
            results.push({ txnid, outcome: "error" });
        }
    }
    return results;
}
