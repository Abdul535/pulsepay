import { pool } from '../db';

/**
 * Invariant checker. Run any time, including mid-batch:
 *   docker compose exec api node dist/verify/main.js
 * Exits non-zero if any invariant is broken.
 *
 * Deliberately uses raw `pg` and hand-written SQL, sharing no query code with the app, so a bug in
 * the app's data layer can't hide itself from the auditor. Each entry: [name, query, pass test].
 */
const checks: [string, string, (r: any) => boolean][] = [
  ['no negative balances', `SELECT COUNT(*)::int AS n FROM accounts WHERE balance_cents < 0`, (r) => r.n === 0],
  // Money is only created by genesis entries (the seed). Transfers and payouts just move it around.
  ['total balance == genesis total (money is conserved)',
    `SELECT (SELECT SUM(balance_cents) FROM accounts)::bigint AS total,
            (SELECT SUM(amount_cents) FROM ledger_entries WHERE txn_type='genesis')::bigint AS genesis`,
    (r) => Number(r.total) === Number(r.genesis)],
  // The ledger is the source of truth. A stored balance that drifts from it means an update skipped the ledger.
  ['every account balance == SUM(its ledger entries)',
    `SELECT COUNT(*)::int AS n FROM accounts a
     LEFT JOIN (SELECT account_id, SUM(amount_cents) s FROM ledger_entries GROUP BY account_id) l ON l.account_id = a.id
     WHERE a.balance_cents <> COALESCE(l.s, 0)`, (r) => r.n === 0],
  // Double entry: every transaction's debits and credits cancel out (a payout = -amount, +net, +fee).
  ['every non-genesis ledger transaction sums to zero',
    `SELECT COUNT(*)::int AS n FROM (
       SELECT txn_ref FROM ledger_entries WHERE txn_type IN ('transfer')
       GROUP BY txn_ref HAVING SUM(amount_cents) <> 0
       UNION ALL
       SELECT txn_ref FROM ledger_entries WHERE txn_type IN ('payout','payout_fee')
       GROUP BY txn_ref HAVING SUM(amount_cents) <> 0) x`, (r) => r.n === 0],
  // Catches double settlement, e.g. two workers racing on the same payout after a crash or a lease takeover.
  ['no payout debited twice (settled payouts have exactly one source debit)',
    `SELECT COUNT(*)::int AS n FROM (
       SELECT txn_ref FROM ledger_entries WHERE txn_type='payout' AND amount_cents < 0
       GROUP BY txn_ref HAVING COUNT(*) <> 1) x`, (r) => r.n === 0],
  // Both directions in one pass: a SETTLED payout without a debit, or a debit without a SETTLED payout.
  // (FULL JOIN instead of correlated EXISTS: one hash join instead of ~1M index probes.)
  ['ledger debits exist only for SETTLED payouts',
    `SELECT COUNT(*)::int AS n FROM payouts p
     FULL JOIN (SELECT txn_ref FROM ledger_entries WHERE txn_type='payout' AND amount_cents < 0) d ON d.txn_ref = p.id::text
     WHERE (p.status = 'SETTLED') IS DISTINCT FROM (d.txn_ref IS NOT NULL)`,
    (r) => r.n === 0],
  ['escrow == SUM(fees of settled payouts)',
    `SELECT (SELECT balance_cents FROM accounts WHERE id='platform_fee_escrow')::bigint AS escrow,
            (SELECT COALESCE(SUM(fee_cents),0) FROM payouts WHERE status='SETTLED')::bigint AS fees`,
    (r) => Number(r.escrow) === Number(r.fees)],
];

async function main() {
  let failed = 0;
  for (const [name, sql, ok] of checks) {
    const { rows } = await pool.query(sql);
    const pass = ok(rows[0]);
    if (!pass) failed++;
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${JSON.stringify(rows[0])}`);
  }
  await pool.end();
  console.log(failed ? `\n${failed} invariant(s) BROKEN` : '\nall invariants hold');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
