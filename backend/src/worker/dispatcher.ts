import { Agent, request } from 'undici';
import { sql } from 'drizzle-orm';
import { db, rows, arr } from '../db';
import { tenants } from '../schema';
import { redis } from '../redis';
import { config } from '../config';
import { logger } from '../logger';
import { signPayload } from '../lib/signature';
import { latencyKey } from '../domain/webhooks';
import { traceparent } from '../lib/trace';
import { gauge, webhookDeliveries, webhookDuration } from '../metrics';

/**
 * Webhook dispatcher: reads the outbox (webhook_events) directly from Postgres.
 *
 * Isolation ("bulkheads"): every tenant gets its own lane = its own claim loop, its own
 * in-flight limit, and its own HTTP connection pool. A tenant whose endpoint hangs for 10s
 * only fills its own slots; DB connections are never held during HTTP calls, so healthy
 * tenants keep claiming and delivering at full speed.
 *
 * Claiming pushes next_attempt_at forward by a lease (timeout + 15s), so if the dispatcher
 * crashes mid-delivery the event becomes due again: at-least-once delivery. Receivers dedupe
 * on the event id.
 */
// Wait before retry N (1-based). Attempts past the end reuse the last value. After
// webhookMaxAttempts (6) failures the event goes DEAD and waits for a manual replay.
const BACKOFF_MS = [1_000, 5_000, 15_000, 30_000, 60_000];
// Longer than the HTTP timeout, so a claimed event never becomes due again while its request is still running.
const CLAIM_LEASE_MS = config.webhookTimeoutMs + 15_000;
let stopping = false;

/** One tenant's delivery lane. `inflight` counts requests in progress; `wake` lets a finishing request restart a full lane early. */
type Lane = {
  tenantId: string; url: string | null; secret: string;
  inflight: number; agent: Agent; wake?: () => void;
};
/** A claimed event, plus the payout's state_version right now (to detect stale retries) and its batch's trace id. */
type Claimed = {
  id: number; payout_id: number; event_type: string; state_version: number; payload: any;
  attempts: number; created_at: Date; current_version: number | null; trace_id: string | null;
};
/** The result of one delivery attempt, queued for the batched status writer. delayMs is the retry wait when status is PENDING. */
type Outcome = { id: number; status: 'PENDING' | 'DELIVERED' | 'DEAD' | 'SUPERSEDED'; error: string | null; code: number | null; latency: number | null; delayMs: number };

const lanes = new Map<string, Lane>();

// A lane stuck at the concurrency limit is the visible sign of a slow tenant endpoint.
gauge('pulsepay_webhook_inflight', 'Webhook requests in flight per tenant lane', ['tenant'], (g) => {
  for (const l of lanes.values()) g.set({ tenant: l.tenantId }, l.inflight);
});

// ---- batched status writer: one UPDATE per ~200ms instead of one per delivery ----
let pending: Outcome[] = [];
async function flush() {
  if (!pending.length) return;
  // Swap the buffer first, so deliveries that finish during the UPDATE go into the next flush.
  const items = pending;
  pending = [];
  try {
    await db.execute(sql`
      UPDATE webhook_events e SET
        status = u.status,
        last_error = u.err, last_status_code = u.code, last_latency_ms = u.lat,
        next_attempt_at = CASE WHEN u.status = 'PENDING' THEN now() + make_interval(secs => u.delay::float / 1000) ELSE e.next_attempt_at END,
        finished_at = CASE WHEN u.status <> 'PENDING' THEN now() ELSE NULL END
      FROM unnest(${arr(items.map((i) => i.id))}::bigint[], ${arr(items.map((i) => i.status))}::text[],
                  ${arr(items.map((i) => i.error))}::text[], ${arr(items.map((i) => i.code))}::int[],
                  ${arr(items.map((i) => i.latency))}::int[], ${arr(items.map((i) => i.delayMs))}::int[])
           AS u(id, status, err, code, lat, delay)
      -- Only PENDING rows change, so a late write can't undo a manual replay or a status set elsewhere.
      WHERE e.id = u.id AND e.status = 'PENDING'`);
  } catch (err) {
    logger.error({ err, n: items.length }, 'status flush failed; retrying');
    pending = items.concat(pending); // keep them for the next tick; nothing is lost
  }
}

async function claim(tenantId: string, limit: number): Promise<Claimed[]> {
  // One statement: pick due events (SKIP LOCKED, so parallel claimers never take the same row),
  // push next_attempt_at forward as a lease, count the attempt, and read the payout's current
  // state_version for the stale-retry check in deliver().
  const claimed = await rows<Claimed>(db, sql`
    WITH due AS (
      SELECT id FROM webhook_events
      WHERE tenant_id = ${tenantId} AND status = 'PENDING' AND next_attempt_at <= now()
      ORDER BY next_attempt_at, id LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)
    UPDATE webhook_events e
      SET next_attempt_at = now() + make_interval(secs => ${CLAIM_LEASE_MS}::float / 1000), attempts = e.attempts + 1
    FROM due WHERE e.id = due.id
    RETURNING e.id, e.payout_id, e.event_type, e.state_version, e.payload, e.attempts, e.created_at,
      (SELECT p.state_version FROM payouts p WHERE p.id = e.payout_id) AS current_version,
      (SELECT b.trace_id FROM payouts p JOIN payout_batches b ON b.id = p.batch_id WHERE p.id = e.payout_id) AS trace_id`);
  return claimed.sort((a, b) => a.id - b.id); // UPDATE ... RETURNING has no guaranteed order; send oldest first
}

async function deliver(lane: Lane, e: Claimed): Promise<Outcome> {
  const base = { id: e.id, error: null, code: null, latency: null, delayMs: 0 };
  // A delayed RETRY of an old state must never land after a newer state: drop it.
  // The first attempt always goes out, even if the payout has since moved on, because receivers
  // should see every transition. They order events by state_version (sent in the header and payload).
  if (e.attempts > 1 && e.current_version != null && e.current_version > e.state_version) {
    return { ...base, status: 'SUPERSEDED', error: `payout moved on to state_version ${e.current_version}` };
  }
  if (!lane.url) return { ...base, status: 'DEAD', error: 'tenant has no webhook_url' };

  // Sign the exact bytes we send. The receiver verifies HMAC(secret, "<t>.<body>") before parsing.
  const body = JSON.stringify({ id: `evt_${e.id}`, type: e.event_type, created_at: e.created_at, attempt: e.attempts, data: e.payload });
  const t0 = performance.now();
  let code: number | null = null;
  let error: string | null = null;
  try {
    const res = await request(lane.url, {
      method: 'POST', body, dispatcher: lane.agent,
      headersTimeout: config.webhookTimeoutMs, bodyTimeout: config.webhookTimeoutMs,
      headers: {
        'content-type': 'application/json',
        'x-pulsepay-event-id': `evt_${e.id}`,
        'x-pulsepay-signature': signPayload(lane.secret, body),
        'x-pulsepay-state-version': String(e.state_version),
        // Continue the upload's trace, so the tenant can tie this webhook back to their batch request.
        ...(e.trace_id ? { traceparent: traceparent(e.trace_id) } : {}),
      },
    });
    code = res.statusCode;
    await res.body.dump(); // always drain the body, or undici can't reuse the keep-alive socket
    if (code < 200 || code >= 300) error = `HTTP ${code}`;
  } catch (err: any) {
    error = err?.code ?? err?.message ?? 'request failed'; // timeouts, refused connections, DNS errors
  }
  const latency = Math.round(performance.now() - t0);
  webhookDuration.observe({ tenant: lane.tenantId }, latency / 1000);
  // Last 200 latencies per tenant, for the dashboard's p50/p95. Fire-and-forget: metrics must never block delivery.
  redis.pipeline()
    .lpush(latencyKey(lane.tenantId), JSON.stringify({ ms: latency, ok: !error, code, at: Date.now(), event: e.id }))
    .ltrim(latencyKey(lane.tenantId), 0, 199)
    .exec().catch(() => {});

  if (!error) return { ...base, status: 'DELIVERED', code, latency };
  if (e.attempts >= config.webhookMaxAttempts) return { ...base, status: 'DEAD', error, code, latency };
  return { ...base, status: 'PENDING', error, code, latency, delayMs: BACKOFF_MS[Math.min(e.attempts - 1, BACKOFF_MS.length - 1)] };
}

/** A tenant's claim loop: keep up to `max` requests in flight, and only claim as many events as there are free slots. */
async function pump(lane: Lane) {
  const max = config.webhookPerTenantConcurrency;
  while (!stopping) {
    const free = max - lane.inflight;
    if (free <= 0) {
      // Lane is full: sleep until a request finishes (wake) or 1s passes, whichever comes first.
      await new Promise<void>((r) => { lane.wake = r; setTimeout(r, 1000); });
      continue;
    }
    let events: Claimed[] = [];
    try {
      events = await claim(lane.tenantId, free);
    } catch (err) {
      logger.error({ err, tenant: lane.tenantId }, 'claim failed');
      await sleep(1000);
      continue;
    }
    // Don't await: requests run in the background, and the loop goes back to claiming for any free slots.
    for (const e of events) {
      lane.inflight++;
      deliver(lane, e)
        .then((o) => {
          webhookDeliveries.inc({ tenant: lane.tenantId, outcome: o.status === 'PENDING' ? 'retry' : o.status.toLowerCase() });
          if (o.status === 'DEAD') logger.warn({ tenant: lane.tenantId, event: e.id, trace_id: e.trace_id ?? undefined, error: o.error }, 'webhook dead-lettered');
          pending.push(o);
          if (pending.length >= 500) void flush();
        })
        .catch((err) => logger.error({ err, event: e.id }, 'deliver crashed'))
        .finally(() => { lane.inflight--; lane.wake?.(); });
    }
    // The queue is drained for now. Back off a little so idle tenants don't hammer Postgres with empty claims.
    if (events.length < free) await sleep(events.length ? 50 : 250);
  }
}

/** Start a lane for every new tenant, and pick up changed webhook URLs or secrets for existing ones. Runs every 10s. */
async function refreshLanes() {
  const all = await db.select({ id: tenants.id, url: tenants.webhookUrl, secret: tenants.webhookSecret }).from(tenants);
  for (const t of all) {
    const lane = lanes.get(t.id);
    if (lane) { lane.url = t.url; lane.secret = t.secret; continue; }
    const fresh: Lane = {
      tenantId: t.id, url: t.url, secret: t.secret, inflight: 0,
      // Per-tenant connection pool: a slow tenant can't exhaust sockets used by others.
      agent: new Agent({ connections: config.webhookPerTenantConcurrency, keepAliveTimeout: 10_000 }),
    };
    lanes.set(t.id, fresh);
    logger.info({ tenant: t.id }, 'webhook lane started');
    void pump(fresh);
  }
}

export async function startDispatcher() {
  await refreshLanes();
  setInterval(() => refreshLanes().catch((err) => logger.error({ err }, 'lane refresh failed')), 10_000);
  setInterval(() => void flush(), 200);
}

/** Graceful shutdown: stop claiming and write the last outcomes. Unfinished events come back when their lease expires. */
export async function stopDispatcher() {
  stopping = true;
  await sleep(300);
  await flush();
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
