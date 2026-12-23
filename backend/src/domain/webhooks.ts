import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { db } from '../db';
import { webhookEvents as we } from '../schema';
import { redis } from '../redis';

// Mock receiver behaviour per tenant, stored in Redis so the api and mock-receiver processes share it.
// ok = 200, error = 500, delay = respond after 10s.
export type MockMode = 'ok' | 'error' | 'delay';
export const MOCK_MODES: MockMode[] = ['ok', 'error', 'delay'];
const modeKey = (t: string) => `mock:mode:${t}`;
export const statsKey = (t: string) => `mock:stats:${t}`;
export const latencyKey = (t: string) => `wh:lat:${t}`;

export async function getMockMode(tenantId: string): Promise<MockMode> {
  return ((await redis.get(modeKey(tenantId))) as MockMode) || 'ok';
}
export async function setMockMode(tenantId: string, mode: MockMode) {
  await redis.set(modeKey(tenantId), mode);
}

/** Recent delivery latencies (ring buffer of last 200 in Redis) + outcome counts. */
export async function webhookStats(tenantId: string) {
  const [lat, receiver, counts] = await Promise.all([
    redis.lrange(latencyKey(tenantId), 0, 199),
    redis.hgetall(statsKey(tenantId)),
    cachedCounts(tenantId),
  ]);
  const samples = lat.map((s) => JSON.parse(s) as { ms: number; ok: boolean; at: number });
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  const pct = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);
  return {
    mode: await getMockMode(tenantId),
    latency_ms: { p50: pct(0.5), p95: pct(0.95), max: sorted.length ? sorted[sorted.length - 1] : null, samples: sorted.length },
    recent: samples.slice(0, 20),
    events_by_status: counts,
    receiver: Object.fromEntries(Object.entries(receiver).map(([k, v]) => [k, Number(v)])),
  };
}

/** Events per status. GROUP BY over millions of events is too heavy to run on every 1s dashboard poll, so it's cached for 2s. */
async function cachedCounts(tenantId: string) {
  const key = `wh:counts:${tenantId}`;
  const c = await redis.get(key);
  if (c) return JSON.parse(c);
  const rows = await db.select({ status: we.status, n: sql<number>`COUNT(*)::int` }).from(we)
    .where(eq(we.tenantId, tenantId)).groupBy(we.status);
  const out = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  await redis.set(key, JSON.stringify(out), 'PX', 2000);
  return out;
}

/** Newest first. `before` is a keyset cursor (an event id), so deep pages stay fast. */
export async function listEvents(tenantId: string, status: string | undefined, limit: number, before?: number) {
  return db.select({
    id: we.id, payout_id: we.payoutId, event_type: we.eventType, state_version: we.stateVersion, status: we.status,
    attempts: we.attempts, replay_count: we.replayCount, last_error: we.lastError, last_status_code: we.lastStatusCode,
    last_latency_ms: we.lastLatencyMs, created_at: we.createdAt, finished_at: we.finishedAt, payload: we.payload,
  }).from(we)
    .where(and(eq(we.tenantId, tenantId), lt(we.id, before ?? Number.MAX_SAFE_INTEGER), status ? eq(we.status, status) : undefined))
    .orderBy(desc(we.id)).limit(Math.min(limit || 50, 200));
}

/**
 * Manual replay: reset to PENDING, due now; the dispatcher picks it up on its next claim.
 * attempts resets to 0, so the replay is treated as a first attempt and is always sent, even
 * for a SUPERSEDED event, because an operator asked for it explicitly. Receivers still order by
 * state_version, so an old state can't overwrite a newer one on their side.
 */
export async function replayEvents(tenantId: string, eventIds: number[] | 'all-dead') {
  const res = await db.update(we).set({
    status: 'PENDING', attempts: 0, replayCount: sql`${we.replayCount} + 1`, nextAttemptAt: sql`now()`, finishedAt: null,
  }).where(eventIds === 'all-dead'
    ? and(eq(we.tenantId, tenantId), eq(we.status, 'DEAD'))
    : and(eq(we.tenantId, tenantId), inArray(we.id, eventIds), inArray(we.status, ['DEAD', 'SUPERSEDED'])))
    .returning({ id: we.id });
  return res.length;
}
