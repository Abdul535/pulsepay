import { and, desc, eq, gt, lt, lte, sql } from 'drizzle-orm';
import { db } from '../db';
import { payouts } from '../schema';
import { decodeCursor, encodeCursor } from '../lib/cursor';

/**
 * Keyset pagination, newest first, on the immutable BIGSERIAL id.
 *  - No OFFSET: page 5,000 costs the same as page 1 (index range scan on (tenant_id, id DESC)).
 *  - Page 1 pins a high-water mark (as_of = max id). Later pages read `id <= as_of AND id < before`,
 *    so rows inserted by a concurrently running batch never shift pages: no duplicates, no skips.
 *  - Status changes update rows in place and never change their position.
 * The response reports how many newer rows have arrived since as_of so the UI can offer a refresh.
 */
const columns = {
  id: payouts.id, external_ref: payouts.externalRef, batch_id: payouts.batchId,
  recipient_account_id: payouts.recipientAccountId, amount_cents: payouts.amountCents, fee_cents: payouts.feeCents,
  status: payouts.status, state_version: payouts.stateVersion, failure_reason: payouts.failureReason,
  source_updated_at: payouts.sourceUpdatedAt, created_at: payouts.createdAt, status_changed_at: payouts.statusChangedAt,
};

export async function listPayouts(tenantId: string, opts: { limit: number; cursor?: string; status?: string }) {
  const limit = Math.min(Math.max(opts.limit || 50, 1), 500);
  const cur = decodeCursor(opts.cursor);
  let asOf = cur?.asOf;
  if (asOf === undefined) {
    const [r] = await db.select({ m: sql<number>`COALESCE(MAX(${payouts.id}), 0)` }).from(payouts).where(eq(payouts.tenantId, tenantId));
    asOf = Number(r.m);
  }
  const before = cur?.before ?? asOf + 1;
  const rows = await db.select(columns).from(payouts)
    .where(and(eq(payouts.tenantId, tenantId), lte(payouts.id, asOf), lt(payouts.id, before),
      opts.status ? eq(payouts.status, opts.status) : undefined))
    .orderBy(desc(payouts.id)).limit(limit + 1); // fetch one extra row: if it exists, there's a next page
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    data: page,
    next_cursor: hasMore && last ? encodeCursor({ before: last.id, asOf }) : null,
    as_of_id: asOf,
  };
}

/** How many payouts arrived after the page-1 snapshot (powers the "N new - refresh" hint). */
export async function newerSince(tenantId: string, asOf: number) {
  const [r] = await db.select({ n: sql<number>`COUNT(*)::int` }).from(payouts)
    .where(and(eq(payouts.tenantId, tenantId), gt(payouts.id, asOf)));
  return r.n;
}
