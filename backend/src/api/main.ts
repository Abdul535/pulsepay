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

const app = Fastify({ loggerInstance: logger as unknown as FastifyBaseLogger, disableRequestLogging: false, bodyLimit: 1024 * 1024 });

app.register(cors, { origin: true, exposedHeaders: ['idempotent-replayed', 'content-disposition'] });
app.register(multipart, { limits: { fileSize: 200 * 1024 * 1024, files: 1 } });

app.setErrorHandler((err: any, req, reply) => {
  if (err instanceof ZodError) return reply.code(400).send({ error: { code: 'validation_error', message: 'invalid request body', details: err.issues } });
  if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
  if (err instanceof IdempotencyConflictError) return reply.code(409).send({ error: { code: 'idempotency_conflict', message: err.message } });
  if (err?.message === 'invalid cursor') return reply.code(400).send({ error: { code: 'invalid_cursor', message: 'invalid cursor' } });
  if (err?.code === '23514') return reply.code(422).send({ error: { code: 'constraint_violation', message: 'operation would violate a balance constraint' } });
  if (err?.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: { code: err.code ?? 'bad_request', message: err.message } });
  req.log.error({ err }, 'unhandled error');
  return reply.code(500).send({ error: { code: 'internal', message: 'internal error' } });
});

app.get('/healthz', async () => {
  await db.execute(sql`SELECT 1`);
  return { ok: true };
});

// The built-in mock receiver (also deployed standalone as the mock-receiver service).
registerMockReceiver(app);

app.register(async (authed) => {
  authed.addHook('onRequest', authenticate);
  registerRoutes(authed);
  registerStress(authed);
});

app.listen({ host: '0.0.0.0', port: config.port }).catch((err) => {
  logger.fatal({ err }, 'api failed to start');
  process.exit(1);
});

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    await app.close();
    await pool.end().catch(() => {});
    process.exit(0);
  });
}
