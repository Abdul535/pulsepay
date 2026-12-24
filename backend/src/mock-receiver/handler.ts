import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { tenants } from '../schema';
import { redis } from '../redis';
import { verifySignature } from '../lib/signature';
import { getMockMode, statsKey } from '../domain/webhooks';
import { counter } from '../metrics';

/**
 * Built-in mock tenant endpoint: POST /mock-webhook/:tenantId
 * Mode per tenant (Redis): ok -> 200, error -> 500, delay -> wait 10s then 200.
 * Behaves like a well-written consumer: verifies the HMAC signature, de-dupes by event id,
 * and ignores events whose state_version is older than what it already applied.
 */
// Small in-memory caches, so a burst of 1000s of webhooks doesn't mean 1000s of DB/Redis lookups.
// Secrets live for 30s; the mode only 500ms, so flipping it in the dashboard takes effect almost at once.
const secrets = new Map<string, { secret: string; at: number }>();
const modes = new Map<string, { mode: string; at: number }>();
const applied = new Map<string, number>(); // payout_id -> highest state_version applied (bounded)
const MAX_APPLIED = 200_000;

// The receiver's side of the story, next to the dispatcher's: Redis stats feed the dashboard, the counter feeds Prometheus.
const received = counter('pulsepay_mock_webhook_received_total', 'Mock receiver results', ['tenant', 'result']);
const record = (tenantId: string, result: string) => {
  redis.hincrby(statsKey(tenantId), result, 1);
  received.inc({ tenant: tenantId, result });
};

async function secretFor(tenantId: string) {
  const c = secrets.get(tenantId);
  if (c && Date.now() - c.at < 30_000) return c.secret;
  const [t] = await db.select({ secret: tenants.webhookSecret }).from(tenants).where(eq(tenants.id, tenantId));
  const secret = t?.secret ?? null;
  if (secret) secrets.set(tenantId, { secret, at: Date.now() });
  return secret;
}

async function modeFor(tenantId: string) {
  const c = modes.get(tenantId);
  if (c && Date.now() - c.at < 500) return c.mode;
  const mode = await getMockMode(tenantId);
  modes.set(tenantId, { mode, at: Date.now() });
  return mode;
}

export function registerMockReceiver(app: FastifyInstance) {
  app.register(async (scope) => {
    // Keep the raw body: signatures are computed over exact bytes.
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

    scope.post<{ Params: { tenantId: string } }>('/mock-webhook/:tenantId', async (req, reply) => {
      const { tenantId } = req.params;
      const body = req.body as string;
      const secret = await secretFor(tenantId);
      // This route is public and unauthenticated, so an unknown tenant id must not become a label value or a
      // Redis key: a flood of made-up ids would otherwise grow both without bound.
      if (!secret) {
        received.inc({ tenant: 'unknown', result: 'invalid_signature' });
        return reply.code(401).send({ error: 'invalid signature' });
      }
      if (!verifySignature(secret, body, req.headers['x-pulsepay-signature'] as string)) {
        record(tenantId, 'invalid_signature');
        return reply.code(401).send({ error: 'invalid signature' });
      }
      const mode = await modeFor(tenantId);
      if (mode === 'error') {
        record(tenantId, 'responded_500');
        return reply.code(500).send({ error: 'mock failure' });
      }
      // Simulates a hanging consumer. The dispatcher's per-tenant lane is what keeps this from slowing other tenants.
      if (mode === 'delay') await new Promise((r) => setTimeout(r, 10_000));

      const evt = JSON.parse(body);
      const key = String(evt.data?.payout_id);
      const version = Number(evt.data?.state_version);
      const seen = applied.get(key) ?? 0;
      // Ordering guard on the consumer side: never let an older state overwrite a newer one. Equal versions
      // are duplicates (at-least-once delivery) and re-applying them is harmless.
      if (version < seen) {
        record(tenantId, 'stale_ignored');
      } else {
        // Bounded memory: Map keeps insertion order, so this evicts the oldest entry (a simple FIFO).
        if (applied.size >= MAX_APPLIED) applied.delete(applied.keys().next().value!);
        applied.set(key, version);
        record(tenantId, 'applied');
      }
      record(tenantId, 'responded_200');
      return reply.code(200).send({ received: true });
    });
  });
}
