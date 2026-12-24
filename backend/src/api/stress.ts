import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { inArray } from 'drizzle-orm';
import { db } from '../db';
import { accounts } from '../schema';
import { redis } from '../redis';
import { config } from '../config';
import { requireAdmin } from './auth';
import { systemBalance } from '../domain/balance';
import { DB_QUERY_COUNTER, invalidateAnalytics } from '../domain/analytics';
import { createBatch, saveUpload } from '../domain/batches';
import { setMockMode } from '../domain/webhooks';

/**
 * Stress buttons. They hit the API over real HTTP (SELF_URL) so requests go through the full
 * stack (auth, idempotency, pool, locks) exactly like external clients would.
 */
const self = (path: string, init: RequestInit & { tenant: string }) =>
  fetch(`${config.selfUrl}${path}`, {
    ...init,
    headers: { 'x-api-key': config.adminApiKey, 'x-tenant-id': init.tenant, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });

/** Nearest-rank percentile, e.g. pct(latencies, 0.95) = p95. */
const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]) : 0;
};

async function balances(ids: string[]) {
  const rows = await db.select({ id: accounts.id, balance: accounts.balanceCents }).from(accounts).where(inArray(accounts.id, ids));
  return Object.fromEntries(rows.map((r) => [r.id, r.balance])) as Record<string, number>;
}

export function registerStress(app: FastifyInstance) {
  /** (1) 50 concurrent opposing transfers between two accounts + idempotency checks. */
  app.post<{ Body: { count?: number; a?: string; b?: string } }>('/admin/stress/transfers', async (req) => {
    requireAdmin(req);
    const count = Math.min(req.body?.count ?? 50, 500);
    const a = req.body?.a ?? 'acct_alice';
    const b = req.body?.b ?? 'acct_bob';
    const tenant = 'acme';
    const before = await balances([a, b]);
    const sysBefore = await systemBalance();
    const t0 = Date.now();

    // Fire all transfers at once. Half go A->B and half B->A, so they contend for the same two row
    // locks in opposite directions: the classic deadlock setup, defused by locking in id order.
    const results = await Promise.all(Array.from({ length: count }, async (_, i) => {
      const [from, to] = i % 2 === 0 ? [a, b] : [b, a];
      // 10-80% of the smaller starting balance, so some transfers MUST be rejected for insufficient
      // funds whatever the balances are (works for $100 wallets and $10,000 wallets alike).
      const base = Math.min(before[a], before[b]);
      const amount = Math.max(1, Math.floor(base * (0.1 + Math.random() * 0.7)));
      const r = await self('/transfers', {
        tenant, method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify({ from_account_id: from, to_account_id: to, amount_cents: amount }),
      });
      return r.status;
    }));

    // Idempotency: same key x5 concurrently (same body) => one execution; then a different body => 409.
    const key = crypto.randomUUID();
    const body = JSON.stringify({ from_account_id: a, to_account_id: b, amount_cents: 1 });
    const dupes = await Promise.all(Array.from({ length: 5 }, async () => {
      const r = await self('/transfers', { tenant, method: 'POST', headers: { 'idempotency-key': key }, body });
      return { status: r.status, replayed: r.headers.get('idempotent-replayed'), id: ((await r.json()) as any).id };
    }));
    const conflict = await self('/transfers', {
      tenant, method: 'POST', headers: { 'idempotency-key': key },
      body: JSON.stringify({ from_account_id: a, to_account_id: b, amount_cents: 2 }),
    });

    // What "passed" means: money only moved between A and B (their sum is unchanged), nothing went
    // negative, and the whole system still adds up to the genesis total.
    const after = await balances([a, b]);
    const sysAfter = await systemBalance();
    const byStatus: Record<string, number> = {};
    results.forEach((s) => (byStatus[s] = (byStatus[s] ?? 0) + 1));
    return {
      requests: count,
      duration_ms: Date.now() - t0,
      responses_by_status: byStatus,
      balances_before: before,
      balances_after: after,
      pair_total_unchanged: before[a] + before[b] === after[a] + after[b],
      no_negative_balances: (Object.values(after) as number[]).every((v) => v >= 0),
      system_total_before: sysBefore.total_cents,
      system_total_after: sysAfter.total_cents,
      system_consistent: sysAfter.consistent,
      idempotency: {
        same_key_same_body_x5: dupes,
        executed_once: new Set(dupes.map((d) => d.id)).size === 1,
        same_key_different_body_status: conflict.status,
      },
    };
  });

  /** (2) 100 simultaneous analytics refreshes against a COLD cache. */
  app.post<{ Body: { count?: number; tenant?: string } }>('/admin/stress/analytics', async (req) => {
    requireAdmin(req);
    const count = Math.min(req.body?.count ?? 100, 1000);
    const tenant = req.body?.tenant ?? 'acme';
    // Start cold, which is the worst case: without single-flight, all 100 requests would run the query.
    await invalidateAnalytics(tenant);
    // Every real analytics query bumps this Redis counter, so (after - before) = queries that hit Postgres.
    const q0 = Number((await redis.get(DB_QUERY_COUNTER)) ?? 0);
    const t0 = Date.now();
    const runs = await Promise.all(Array.from({ length: count }, async () => {
      const s = performance.now();
      const r = await self(`/tenants/${tenant}/analytics`, { tenant, method: 'GET' });
      const j: any = await r.json();
      return { ms: performance.now() - s, source: j.cache?.source ?? `http_${r.status}` };
    }));
    const q1 = Number((await redis.get(DB_QUERY_COUNTER)) ?? 0);
    const sources: Record<string, number> = {};
    runs.forEach((r) => (sources[r.source] = (sources[r.source] ?? 0) + 1));
    const ms = runs.map((r) => r.ms);
    return {
      requests: count, duration_ms: Date.now() - t0, db_queries_executed: q1 - q0,
      served_from: sources, latency_ms: { p50: pct(ms, 0.5), p95: pct(ms, 0.95), max: pct(ms, 1) },
    };
  });

  /** (3) Burst of webhook events: one slow tenant (10s delay) and one healthy tenant. */
  app.post<{ Body: { count?: number; slow?: string; healthy?: string } }>('/admin/stress/webhooks', async (req) => {
    requireAdmin(req);
    const count = Math.min(req.body?.count ?? 100, 5000);
    const slow = req.body?.slow ?? 'globex';
    const healthy = req.body?.healthy ?? 'initech';
    // Make one tenant's receiver hang for 10s and keep the other healthy. If lanes are truly isolated,
    // the healthy tenant's latency stays flat while the slow one backs up.
    await setMockMode(slow, 'delay');
    await setMockMode(healthy, 'ok');
    const stamp = Date.now();
    const batches = [];
    // Go through the normal batch path (CSV -> ingest -> settle), so each payout emits 2 events (created + settled).
    for (const tenant of [slow, healthy]) {
      const now = new Date().toISOString();
      let csv = 'external_ref,recipient_account_id,amount_cents,updated_at\n';
      for (let i = 0; i < count; i++) csv += `burst-${stamp}-${i},acct_r_burst_${tenant}_${i % 10},${1000 + i},${now}\n`;
      const upload = await saveUpload(Readable.from([csv]));
      const res = await createBatch(tenant, `stress-${stamp}-${tenant}`, upload);
      batches.push({ tenant, batch_id: (res.body as any).id });
    }
    return {
      slow_tenant: slow, healthy_tenant: healthy, payouts_per_tenant: count,
      webhook_events_per_tenant: count * 2, batches,
      expectation: `${healthy} drains in seconds; ${slow} drains slowly (10s per call, ${config.webhookPerTenantConcurrency} in flight) without affecting ${healthy}`,
    };
  });
}
