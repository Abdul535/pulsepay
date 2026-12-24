import Fastify, { FastifyBaseLogger } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import { ZodError } from 'zod';
import { config } from '../config';
import { logger } from '../logger';
import { sql } from 'drizzle-orm';
import { db, pool } from '../db';
import { authenticate, HttpError } from './auth';
import { registerRoutes } from './routes';
import { registerStress } from './stress';
import { registerMockReceiver } from '../mock-receiver/handler';
import { IdempotencyConflictError } from '../lib/idempotency';
import { newTraceId, traceIdFrom } from '../lib/trace';
import { gauge, httpDuration, registry } from '../metrics';
import { systemBalance } from '../domain/balance';

// JSON bodies are capped at 1MB. CSVs come in through multipart, which has its own 200MB limit below.
// The request id IS the trace id: taken from an incoming W3C `traceparent` header, or freshly made.
// Every log line of the request carries it as trace_id, and batch uploads hand it on to the worker.
const app = Fastify({
  loggerInstance: logger as unknown as FastifyBaseLogger, disableRequestLogging: false, bodyLimit: 1024 * 1024,
  genReqId: (req) => traceIdFrom(req.headers.traceparent) ?? newTraceId(),
  requestIdLogLabel: 'trace_id',
});

// Echo the trace id, so a client (or the k6 suite) can quote it when something looks wrong.
app.addHook('onRequest', async (req, reply) => { reply.header('x-trace-id', req.id); });
// Latency per route pattern. Unmatched URLs share one label so random paths can't grow the series count.
app.addHook('onResponse', async (req, reply) => {
  const route = req.routeOptions.url ?? 'unmatched';
  if (route === '/metrics') return;
  httpDuration.observe({ method: req.method, route, status: String(reply.statusCode) }, reply.elapsedTime / 1000);
});

// The dashboard is served from the same origin through nginx. CORS is only for local dev, and the
// exposed headers let the UI read the idempotency-replay flag and the download filename.
app.register(cors, { origin: true, exposedHeaders: ['idempotent-replayed', 'content-disposition'] });
app.register(multipart, { limits: { fileSize: 200 * 1024 * 1024, files: 1 } });

// One place that turns errors into the API's error shape: { error: { code, message } }.
// Known errors map to 4xx; anything else is logged and returned as a generic 500, so internals never leak.
app.setErrorHandler((err: any, req, reply) => {
  if (err instanceof ZodError) return reply.code(400).send({ error: { code: 'validation_error', message: 'invalid request body', details: err.issues } });
  if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
  if (err instanceof IdempotencyConflictError) return reply.code(409).send({ error: { code: 'idempotency_conflict', message: err.message } });
  if (err?.message === 'invalid cursor') return reply.code(400).send({ error: { code: 'invalid_cursor', message: 'invalid cursor' } });
  // 23514 = Postgres CHECK violation (balance_cents >= 0). The app checks balances first, so this is the
  // database's last line of defence and shouldn't normally happen.
  if (err?.code === '23514') return reply.code(422).send({ error: { code: 'constraint_violation', message: 'operation would violate a balance constraint' } });
  if (err?.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: { code: err.code ?? 'bad_request', message: err.message } });
  req.log.error({ err }, 'unhandled error');
  return reply.code(500).send({ error: { code: 'internal', message: 'internal error' } });
});

// Used by the docker healthcheck. It touches the DB, so "healthy" means it can actually serve requests.
app.get('/healthz', async () => {
  await db.execute(sql`SELECT 1`);
  return { ok: true };
});

// Prometheus scrapes this inside the compose network. nginx doesn't forward it, so it isn't public.
app.get('/metrics', async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));

// The money invariant as a metric: total balance minus genesis must stay 0, and no balance may be
// negative. One cheap SUM per scrape; ops/prometheus/alerts.yml pages if either is ever non-zero.
// Both gauges are read in the same scrape, so they share one query.
let balanceScrape: { at: number; p: ReturnType<typeof systemBalance> } | undefined;
const scrapeBalance = () => {
  if (!balanceScrape || Date.now() - balanceScrape.at > 1000) balanceScrape = { at: Date.now(), p: systemBalance() };
  return balanceScrape.p;
};
gauge('pulsepay_system_balance_drift_cents', 'SUM(balances) - genesis total; must always be 0', [], async (g) => {
  try { const b = await scrapeBalance(); g.set(b.total_cents - b.expected_cents); } catch { /* keep the last value */ }
});
gauge('pulsepay_negative_balance_accounts', 'Accounts with a negative balance; must always be 0', [], async (g) => {
  try { g.set((await scrapeBalance()).negative_accounts); } catch { /* keep the last value */ }
});

// The built-in mock receiver (also deployed standalone as the mock-receiver service).
registerMockReceiver(app);

// Everything registered in this scope requires an API key (see auth.ts).
app.register(async (authed) => {
  authed.addHook('onRequest', authenticate);
  registerRoutes(authed);
  registerStress(authed);
});

app.listen({ host: '0.0.0.0', port: config.port }).catch((err) => {
  logger.fatal({ err }, 'api failed to start');
  process.exit(1);
});

// Graceful shutdown: finish in-flight requests, then close DB connections. Any open transaction rolls back.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    await app.close();
    await pool.end().catch(() => {});
    process.exit(0);
  });
}
