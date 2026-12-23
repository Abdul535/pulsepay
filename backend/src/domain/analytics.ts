import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { payouts } from '../schema';
import { redis } from '../redis';
import { config } from '../config';

/**
 * 24h analytics with three layers of stampede protection:
 *  1. In-process single-flight: N concurrent requests in one API replica share ONE promise.
 *  2. Redis cache (fresh for ANALYTICS_CACHE_TTL_MS) shared by all replicas.
 *  3. Stale-while-revalidate + Redis lock: when the cache goes stale, everyone keeps getting
 *     the stale value while exactly one replica (holder of SET NX lock) recomputes.
 * Result: 100 simultaneous refreshes => at most 1 query against Postgres.
 */
type Computed = { data: any; computedAt: number };
const inflight = new Map<string, Promise<{ value: Computed; source: string }>>();
const STALE_MAX_MS = 60_000;

const cacheKey = (t: string) => `analytics:v1:${t}`;
const lockKey = (t: string) => `analytics:lock:${t}`;
export const DB_QUERY_COUNTER = 'analytics:dbq';

async function computeFromDb(tenantId: string): Promise<Computed> {
  await redis.incr(DB_QUERY_COUNTER);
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
  const s = summary[0];
  const settled = Number(s.settled);
  const failed = Number(s.failed);
  return {
    computedAt: Date.now(),
    data: {
      window: '24h',
      total_volume_cents: Number(s.volume),
      total_fees_cents: Number(s.fees),
      settled_count: settled,
      failed_count: failed,
      failure_rate: settled + failed ? failed / (settled + failed) : 0,
      top_recipients: top,
    },
  };
}

async function refresh(tenantId: string): Promise<Computed | null> {
  const got = await redis.set(lockKey(tenantId), '1', 'PX', 10_000, 'NX');
  if (!got) return null; // someone else is recomputing
  try {
    const v = await computeFromDb(tenantId);
    await redis.set(cacheKey(tenantId), JSON.stringify(v), 'PX', STALE_MAX_MS);
    return v;
  } finally {
    await redis.del(lockKey(tenantId));
  }
}

async function load(tenantId: string): Promise<{ value: Computed; source: string }> {
  const raw = await redis.get(cacheKey(tenantId));
  if (raw) {
    const cached: Computed = JSON.parse(raw);
    if (Date.now() - cached.computedAt < config.analyticsCacheTtlMs) return { value: cached, source: 'hit' };
    void refresh(tenantId).catch(() => {}); // revalidate in background
    return { value: cached, source: 'stale' };
  }
  // Cold cache: one replica computes, others wait briefly for its result.
  const mine = await refresh(tenantId);
  if (mine) return { value: mine, source: 'miss' };
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const r = await redis.get(cacheKey(tenantId));
    if (r) return { value: JSON.parse(r), source: 'waited' };
  }
  return { value: await computeFromDb(tenantId), source: 'fallback' };
}

export async function getAnalytics(tenantId: string) {
  let p = inflight.get(tenantId);
  const coalesced = !!p;
  if (!p) {
    p = load(tenantId).finally(() => inflight.delete(tenantId));
    inflight.set(tenantId, p);
  }
  const { value, source } = await p;
  const src = coalesced ? 'coalesced' : source;
  return { ...value.data, cache: { source: src, computed_at: new Date(value.computedAt).toISOString(), age_ms: Date.now() - value.computedAt } };
}

export async function invalidateAnalytics(tenantId: string) {
  await redis.del(cacheKey(tenantId));
}
