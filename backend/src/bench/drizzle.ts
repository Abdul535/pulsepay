import crypto from 'node:crypto';
import { and, desc, eq, gt, inArray, lt, lte, sql } from 'drizzle-orm';
import { db, Tx, arr, rows } from '../db';
import { accounts, idempotencyKeys as ik, ledgerEntries, payouts, tenants, transfers } from '../schema';
import type { BenchRow } from './raw';

/** Drizzle implementations of the same operations as bench/raw.ts. */

export async function tenantByKey(key: string) {
  const [t] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.apiKey, key));
  return t?.id ?? null;
}

export async function explorerPage(tenantId: string, asOf: number, before: number, limit: number) {
  return db.select({
    id: payouts.id, external_ref: payouts.externalRef, batch_id: payouts.batchId,
    recipient_account_id: payouts.recipientAccountId, amount_cents: payouts.amountCents, fee_cents: payouts.feeCents,
    status: payouts.status, state_version: payouts.stateVersion, failure_reason: payouts.failureReason,
    source_updated_at: payouts.sourceUpdatedAt, created_at: payouts.createdAt, status_changed_at: payouts.statusChangedAt,
  }).from(payouts)
    .where(and(eq(payouts.tenantId, tenantId), lte(payouts.id, asOf), lt(payouts.id, before)))
    .orderBy(desc(payouts.id)).limit(limit + 1);
}

export async function analytics(tenantId: string) {
  const since = gt(payouts.statusChangedAt, sql`now() - interval '24 hours'`);
  const [summary, top] = await Promise.all([
    db.select({
      volume: sql<number>`COALESCE(SUM(${payouts.amountCents}) FILTER (WHERE ${payouts.status} = 'SETTLED'), 0)::bigint`,
      fees: sql<number>`COALESCE(SUM(${payouts.feeCents}) FILTER (WHERE ${payouts.status} = 'SETTLED'), 0)::bigint`,
      settled: sql<number>`COUNT(*) FILTER (WHERE ${payouts.status} = 'SETTLED')`,
      failed: sql<number>`COUNT(*) FILTER (WHERE ${payouts.status} = 'FAILED')`,
    }).from(payouts).where(and(eq(payouts.tenantId, tenantId), since, inArray(payouts.status, ['SETTLED', 'FAILED']))),
    db.select({
      recipient_account_id: payouts.recipientAccountId,
      volume_cents: sql<number>`SUM(${payouts.amountCents})::bigint`,
      payouts: sql<number>`COUNT(*)::int`,
    }).from(payouts).where(and(eq(payouts.tenantId, tenantId), eq(payouts.status, 'SETTLED'), since))
      .groupBy(payouts.recipientAccountId).orderBy(desc(sql`SUM(${payouts.amountCents})`)).limit(10),
  ]);
  return { summary: summary[0], top };
}

export async function transfer(tx: Tx, tenantId: string, key: string, from: string, to: string, amount: number, id: string) {
  const where = and(eq(ik.tenantId, tenantId), eq(ik.scope, 'bench'), eq(ik.key, key));
  const ins = await tx.insert(ik).values({ tenantId, scope: 'bench', key, requestHash: 'h' }).onConflictDoNothing().returning({ key: ik.key });
  if (!ins.length) throw new Error('dup');
  const rs = await tx.select({ id: accounts.id, balance: accounts.balanceCents, frozen: accounts.frozen })
    .from(accounts).where(inArray(accounts.id, [from, to])).orderBy(accounts.id).for('update');
  const src = rs.find((r) => r.id === from);
  if (!src || src.balance < amount) throw new Error('funds');
  await tx.update(accounts).set({ balanceCents: sql`${accounts.balanceCents} - ${amount}`, updatedAt: sql`now()` }).where(eq(accounts.id, from));
  await tx.update(accounts).set({ balanceCents: sql`${accounts.balanceCents} + ${amount}`, updatedAt: sql`now()` }).where(eq(accounts.id, to));
  await tx.insert(transfers).values({ id, tenantId, fromAccountId: from, toAccountId: to, amountCents: amount });
  await tx.insert(ledgerEntries).values([
    { txnType: 'transfer', txnRef: id, accountId: from, amountCents: -amount },
    { txnType: 'transfer', txnRef: id, accountId: to, amountCents: amount },
  ]);
  await tx.update(ik).set({ responseCode: 201, responseBody: { id } }).where(where);
}

/** "Idiomatic" Drizzle bulk upsert: multi-row VALUES (6 params per row) + onConflictDoUpdate. */
export async function bulkUpsertPayoutsBuilder(tx: Tx, tenantId: string, source: string, rs: BenchRow[]) {
  const out = await tx.insert(payouts).values(rs.map((r) => ({
    tenantId, externalRef: r.ref, sourceAccountId: source, recipientAccountId: r.recipient,
    amountCents: r.amount, sourceUpdatedAt: new Date(r.updatedAt),
  }))).onConflictDoUpdate({
    target: [payouts.tenantId, payouts.externalRef],
    set: {
      recipientAccountId: sql`excluded.recipient_account_id`, amountCents: sql`excluded.amount_cents`,
      sourceUpdatedAt: sql`excluded.source_updated_at`, batchId: sql`excluded.batch_id`, sourceAccountId: sql`excluded.source_account_id`,
    },
    setWhere: sql`${payouts.status} = 'CREATED' AND excluded.source_updated_at > ${payouts.sourceUpdatedAt}`,
  }).returning({ id: payouts.id, externalRef: payouts.externalRef, inserted: sql<boolean>`(xmax = 0)` });
  return out.length;
}

/** Hybrid (what the app uses): Drizzle sql`` template with unnest() arrays. */
export async function bulkUpsertPayoutsSqlUnnest(tx: Tx, tenantId: string, source: string, rs: BenchRow[]) {
  const out = await rows(tx, sql`
    INSERT INTO payouts (tenant_id, external_ref, batch_id, source_account_id, recipient_account_id, amount_cents, source_updated_at)
    SELECT ${tenantId}, r.ref, NULL, ${source}, r.recipient, r.amount, r.updated_at
    FROM unnest(${arr(rs.map((r) => r.ref))}::text[], ${arr(rs.map((r) => r.recipient))}::text[],
                ${arr(rs.map((r) => r.amount))}::bigint[], ${arr(rs.map((r) => r.updatedAt))}::timestamptz[])
         AS r(ref, recipient, amount, updated_at)
    ON CONFLICT (tenant_id, external_ref) DO UPDATE SET
      recipient_account_id = EXCLUDED.recipient_account_id, amount_cents = EXCLUDED.amount_cents,
      source_updated_at = EXCLUDED.source_updated_at, batch_id = EXCLUDED.batch_id, source_account_id = EXCLUDED.source_account_id
    WHERE payouts.status = 'CREATED' AND EXCLUDED.source_updated_at > payouts.source_updated_at
    RETURNING id, external_ref, (xmax = 0) AS inserted`);
  return out.length;
}

export async function bulkLedgerBuilder(tx: Tx, entries: { type: string; ref: string; account: string; amount: number }[]) {
  await tx.insert(ledgerEntries).values(entries.map((l) => ({ txnType: l.type, txnRef: l.ref, accountId: l.account, amountCents: l.amount })));
  return entries.length;
}

export async function bulkLedgerSqlUnnest(tx: Tx, entries: { type: string; ref: string; account: string; amount: number }[]) {
  await tx.execute(sql`
    INSERT INTO ledger_entries (txn_type, txn_ref, account_id, amount_cents)
    SELECT * FROM unnest(${arr(entries.map((l) => l.type))}::text[], ${arr(entries.map((l) => l.ref))}::text[],
                         ${arr(entries.map((l) => l.account))}::text[], ${arr(entries.map((l) => l.amount))}::bigint[])`);
  return entries.length;
}

export const newId = () => crypto.randomUUID();
