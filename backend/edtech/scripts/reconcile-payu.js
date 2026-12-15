/**
 * Find PayU payments that went through but never granted the course.
 *
 * Asks PayU about every unsettled (and, by default, every "failed") PayU order
 * in the window and prints what PayU says. With --apply it also enrols every
 * student PayU confirms has paid the right amount.
 *
 *   node scripts/reconcile-payu.js                 # dry run, last 30 days
 *   node scripts/reconcile-payu.js --days 90
 *   node scripts/reconcile-payu.js --apply
 *
 * Amount mismatches are reported but never granted: review those by hand.
 */
import pool from "../config/database.js";
import { payuConfigured, verifyTransaction, formatAmount } from "../utils/payu.js";
import { settlePayuOrder } from "../utils/payuSettlement.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const daysArg = args.indexOf("--days");
const days = daysArg >= 0 ? Number(args[daysArg + 1]) : 30;

if (!payuConfigured) {
    console.error("PAYU_MERCHANT_KEY / PAYU_MERCHANT_SALT are not set in .env");
    process.exit(1);
}

const { rows } = await pool.query(
    `SELECT o.order_id, o.amount, o.status, o.error_message, o.created_at,
            u.email, c.title
       FROM payment_orders o
       JOIN users u ON u.id = o.user_id
       JOIN courses c ON c.id = o.course_id
      WHERE o.provider = 'payu'
        AND o.status IN ('created', 'pending', 'failed')
        AND o.created_at >= NOW() - ($1::int * INTERVAL '1 day')
      ORDER BY o.created_at`,
    [days]
);

console.log(`\nChecking ${rows.length} unsettled PayU order(s) from the last ${days} day(s)${apply ? "" : " (dry run)"}\n`);

let paid = 0;
for (const o of rows) {
    let v;
    try {
        v = await verifyTransaction(o.order_id);
    } catch (err) {
        console.log(`  ?  ${o.order_id}  verify failed: ${err.message}`);
        continue;
    }
    if (!v || v.status !== "success") continue;

    paid++;
    const mismatch = formatAmount(v.amount) !== formatAmount(o.amount);
    console.log(
        `  ${mismatch ? "!!" : "✔ "} ${o.order_id}  ${o.email}  "${o.title}"  ` +
        `₹${formatAmount(v.amount)} paid, ₹${formatAmount(o.amount)} expected  ` +
        `(was ${o.status}${o.error_message ? `: ${o.error_message}` : ""})`
    );

    if (apply && !mismatch) {
        const r = await settlePayuOrder({
            txnid: o.order_id,
            status: v.status,
            amount: v.amount,
            gatewayPaymentId: v.mihpayid,
            source: "backfill",
        });
        console.log(`       -> ${r.outcome}`);
    }
}

console.log(`\n${paid} order(s) PayU reports as paid.${!apply && paid ? " Re-run with --apply to enrol them." : ""}\n`);
await pool.end();
