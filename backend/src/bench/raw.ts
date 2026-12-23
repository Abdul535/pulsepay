import type { PoolClient } from 'pg';
import { pool } from '../db';

/**
 * The ORIGINAL raw-SQL (node-postgres) implementations, kept verbatim for the benchmark.
 * Each function takes a PoolClient so the harness can wrap writes in BEGIN ... ROLLBACK.
 */

export async function tenantByKey(key: string) {
  const { rows } = await pool.query(`SELECT id FROM tenants WHERE api_key = $1`, [key]);
  return rows[0]?.id ?? null;
}

export async function explorerPage(tenantId: string, asOf: number, before: number, limit: number) {
  const { rows } = await pool.query(
    `SELECT id, external_ref, batch_id, recipient_account_id, amount_cents, fee_cents, status, state_version,
            failure_reason, source_updated_at, created_at, status_changed_at
     FROM payouts WHERE tenant_id=$1 AND id <= $2 AND id < $3
     ORDER BY id DESC LIMIT $4`,
    [tenantId, asOf, before, limit + 1],
  );
  return rows;
}

export async function analytics(tenantId: string) {
  const [summary, top] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(amount_cents) FILTER (WHERE status='SETTLED'), 0)::bigint AS volume,
              COALESCE(SUM(fee_cents) FILTER (WHERE status='SETTLED'), 0)::bigint AS fees,
              COUNT(*) FILTER (WHERE status='SETTLED') AS settled,
              COUNT(*) FILTER (WHERE status='FAILED') AS failed
       FROM payouts
       WHERE tenant_id=$1 AND status_changed_at > now() - interval '24 hours' AND status IN ('SETTLED','FAILED')`,
      [tenantId],
    ),
    pool.query(
      `SELECT recipient_account_id, SUM(amount_cents)::bigint AS volume_cents, COUNT(*)::int AS payouts
       FROM payouts
       WHERE tenant_id=$1 AND status='SETTLED' AND status_changed_at > now() - interval '24 hours'
       GROUP BY recipient_account_id ORDER BY volume_cents DESC LIMIT 10`,
      [tenantId],
    ),
  ]);
  return { summary: summary.rows[0], top: top.rows };
}

/** Full transfer path: idempotency insert + ordered lock + balance update + transfer + 2 ledger rows. */
export async function transfer(tx: PoolClient, tenantId: string, key: string, from: string, to: string, amount: number, id: string) {
  const ins = await tx.query(
    `INSERT INTO idempotency_keys (tenant_id, scope, key, request_hash) VALUES ($1,$2,$3,$4)
     ON CONFLICT DO NOTHING RETURNING key`, [tenantId, 'bench', key, 'h']);
  if (ins.rowCount === 0) throw new Error('dup');
  const { rows } = await tx.query(
    `SELECT id, tenant_id, balance_cents, frozen FROM accounts WHERE id = ANY($1) ORDER BY id FOR UPDATE`, [[from, to]]);
  const src = rows.find((r) => r.id === from);
  if (!src || src.balance_cents < amount) throw new Error('funds');
  await tx.query(
    `UPDATE accounts SET balance_cents = balance_cents + d.delta, updated_at = now()
     FROM (VALUES ($1::text, $3::bigint * -1), ($2::text, $3::bigint)) AS d(id, delta)
     WHERE accounts.id = d.id`, [from, to, amount]);
  await tx.query(
    `INSERT INTO transfers (id, tenant_id, from_account_id, to_account_id, amount_cents) VALUES ($1,$2,$3,$4,$5)`,
    [id, tenantId, from, to, amount]);
  await tx.query(
    `INSERT INTO ledger_entries (txn_type, txn_ref, account_id, amount_cents)
     VALUES ('transfer', $1, $2, -$4::bigint), ('transfer', $1, $3, $4::bigint)`, [id, from, to, amount]);
  await tx.query(
    `UPDATE idempotency_keys SET response_code=$4, response_body=$5 WHERE tenant_id=$1 AND scope=$2 AND key=$3`,
    [tenantId, 'bench', key, 201, JSON.stringify({ id })]);
}

export type BenchRow = { ref: string; recipient: string; amount: number; updatedAt: string };

/** The ingest hot path: bulk last-write-wins upsert via unnest() arrays. */
export async function bulkUpsertPayouts(tx: PoolClient, tenantId: string, source: string, rows: BenchRow[]) {
  const up = await tx.query(
    `INSERT INTO payouts (tenant_id, external_ref, batch_id, source_account_id, recipient_account_id, amount_cents, source_updated_at)
     SELECT $1, r.ref, NULL, $2, r.recipient, r.amount, r.updated_at
     FROM unnest($3::text[], $4::text[], $5::bigint[], $6::timestamptz[]) AS r(ref, recipient, amount, updated_at)
     ON CONFLICT (tenant_id, external_ref) DO UPDATE SET
       recipient_account_id = EXCLUDED.recipient_account_id, amount_cents = EXCLUDED.amount_cents,
       source_updated_at = EXCLUDED.source_updated_at, batch_id = EXCLUDED.batch_id, source_account_id = EXCLUDED.source_account_id
     WHERE payouts.status = 'CREATED' AND EXCLUDED.source_updated_at > payouts.source_updated_at
     RETURNING id, external_ref, (xmax = 0) AS inserted`,
    [tenantId, source, rows.map((r) => r.ref), rows.map((r) => r.recipient), rows.map((r) => r.amount), rows.map((r) => r.updatedAt)],
  );
  return up.rowCount;
}

/** The settle hot path: bulk ledger insert via unnest(). */
export async function bulkLedger(tx: PoolClient, entries: { type: string; ref: string; account: string; amount: number }[]) {
  const r = await tx.query(
    `INSERT INTO ledger_entries (txn_type, txn_ref, account_id, amount_cents)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::bigint[])`,
    [entries.map((l) => l.type), entries.map((l) => l.ref), entries.map((l) => l.account), entries.map((l) => l.amount)],
  );
  return r.rowCount;
}
