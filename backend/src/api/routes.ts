import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { accounts, tenants } from '../schema';
import { actingTenant, assertTenant, HttpError, idempotencyKey, requireAdmin } from './auth';
import { withIdempotency } from '../lib/idempotency';
import { canonicalJson, sha256 } from '../lib/hash';
import { executeTransfer } from '../domain/transfers';
import { createBatch, errorReportCsv, getBatchForTenant, listBatches, saveUpload } from '../domain/batches';
import { listPayouts, newerSince } from '../domain/explorer';
import { getAnalytics } from '../domain/analytics';
import { systemBalance } from '../domain/balance';
import { getMockMode, listEvents, MOCK_MODES, MockMode, replayEvents, setMockMode, webhookStats } from '../domain/webhooks';
import { MAX_AMOUNT_CENTS } from '../lib/csv';
import { analyticsRequests, transfersTotal } from '../metrics';

// .strict() rejects unknown fields, so a typo like "amount" fails loudly instead of being ignored.
// Account ids allow up to 160 chars because scoped wallets are "<tenant>:<recipient id>".
const TransferBody = z.object({
  from_account_id: z.string().min(1).max(160),
  to_account_id: z.string().min(1).max(160),
  amount_cents: z.number().int().positive().max(MAX_AMOUNT_CENTS),
}).strict();

type TP = { Params: { id: string } }; // routes under /tenants/:id/*

// Every /tenants/:id/* handler calls assertTenant first: a tenant key can only reach its own data.

export function registerRoutes(app: FastifyInstance) {
  // ---------- wallets & transfers ----------
  app.post('/transfers', async (req, reply) => {
    const tenantId = actingTenant(req);
    const key = idempotencyKey(req);
    const body = TransferBody.parse(req.body);
    // The request hash uses canonical JSON (sorted keys), so the same payload with keys in a different
    // order still counts as "the same request" and replays instead of returning 409.
    const res = await withIdempotency(tenantId, 'transfers', key, sha256(canonicalJson(body)),
      (tx) => executeTransfer(tx, tenantId, body));
    // A replay returns the original status and body exactly. The header tells the client it was a replay.
    reply.header('idempotent-replayed', String(res.replayed));
    transfersTotal.inc({ status: String(res.status), replayed: String(res.replayed) });
    return reply.code(res.status).send(res.body);
  });

  app.get<TP>('/tenants/:id/accounts', async (req) => {
    assertTenant(req, req.params.id);
    const isMain = sql<boolean>`(${accounts.id} = ${tenants.mainAccountId})`;
    const rows = await db.select({ id: accounts.id, balance_cents: accounts.balanceCents, frozen: accounts.frozen, is_main: isMain })
      .from(accounts).innerJoin(tenants, eq(tenants.id, accounts.tenantId))
      .where(eq(accounts.tenantId, req.params.id)).orderBy(desc(isMain), desc(accounts.balanceCents)).limit(50);
    return { data: rows };
  });

  app.get('/tenants', async (req) => {
    requireAdmin(req);
    const rows = await db.select({
      id: tenants.id, name: tenants.name, webhook_url: tenants.webhookUrl, main_account_id: tenants.mainAccountId,
      main_balance_cents: accounts.balanceCents,
    }).from(tenants).innerJoin(accounts, eq(accounts.id, tenants.mainAccountId)).orderBy(asc(tenants.id));
    return { data: await Promise.all(rows.map(async (r) => ({ ...r, mock_mode: await getMockMode(r.id) }))) };
  });

  app.get('/system/balance', async (req) => {
    requireAdmin(req); // platform-wide total: operators only, never a tenant
    return systemBalance();
  });

  // ---------- payout batches ----------
  app.post<TP>('/tenants/:id/payout-batches', async (req, reply) => {
    assertTenant(req, req.params.id);
    const key = idempotencyKey(req);
    const file = await req.file();
    if (!file) throw new HttpError(400, 'file_required', 'multipart field "file" with a CSV is required');
    // Stream the upload to disk (hashing it on the way), then return 202 right away. The worker does
    // the heavy lifting, so a 500k-row file never sits in API memory and never blocks a request.
    const upload = await saveUpload(file.file);
    // Multipart stops reading at the size limit and only sets this flag, so check it after the stream ends.
    if (file.file.truncated) throw new HttpError(413, 'file_too_large', 'file exceeds the upload limit');
    if (upload.bytes === 0) throw new HttpError(400, 'empty_file', 'file is empty');
    // req.id is the request's trace id: the worker logs it, and webhooks for this batch carry it.
    const res = await createBatch(req.params.id, key, upload, req.id);
    reply.header('idempotent-replayed', String(res.replayed));
    return reply.code(res.status).send(res.body);
  });

  app.get<TP>('/tenants/:id/payout-batches', async (req) => {
    assertTenant(req, req.params.id);
    return { data: await listBatches(req.params.id) };
  });

  app.get<{ Params: { id: string; bid: string } }>('/tenants/:id/payout-batches/:bid', async (req) => {
    assertTenant(req, req.params.id);
    const b = await getBatchForTenant(req.params.id, req.params.bid);
    if (!b) throw new HttpError(404, 'not_found', 'batch not found');
    return b;
  });

  app.get<{ Params: { id: string; bid: string } }>('/tenants/:id/payout-batches/:bid/errors.csv', async (req, reply) => {
    assertTenant(req, req.params.id);
    const b = await getBatchForTenant(req.params.id, req.params.bid);
    if (!b) throw new HttpError(404, 'not_found', 'batch not found');
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="batch-${b.id}-errors.csv"`);
    // Stream the report page by page, so 100k+ error rows never sit in memory at once.
    const { Readable } = await import('node:stream');
    return reply.send(Readable.from(errorReportCsv(b.id)));
  });

  // ---------- explorer & analytics ----------
  app.get<TP & { Querystring: { limit?: string; cursor?: string; status?: string } }>('/tenants/:id/payouts', async (req) => {
    assertTenant(req, req.params.id);
    const status = req.query.status;
    if (status && !['CREATED', 'SETTLED', 'FAILED'].includes(status)) throw new HttpError(400, 'bad_status', 'invalid status filter');
    return listPayouts(req.params.id, { limit: Number(req.query.limit ?? 50), cursor: req.query.cursor, status });
  });

  // "N new payouts since you loaded this page": the explorer keeps its own position steady during live
  // ingestion, and this cheap count lets the UI show a "refresh" hint.
  app.get<TP & { Querystring: { as_of: string } }>('/tenants/:id/payouts/newer', async (req) => {
    assertTenant(req, req.params.id);
    return { newer: await newerSince(req.params.id, Number(req.query.as_of) || 0) };
  });

  app.get<TP>('/tenants/:id/analytics', async (req) => {
    assertTenant(req, req.params.id);
    const res = await getAnalytics(req.params.id);
    analyticsRequests.inc({ source: res.cache.source });
    return res;
  });

  // ---------- webhooks ----------
  app.get<TP>('/tenants/:id/webhooks/stats', async (req) => {
    assertTenant(req, req.params.id);
    return webhookStats(req.params.id);
  });

  app.get<TP & { Querystring: { status?: string; limit?: string; before?: string } }>('/tenants/:id/webhooks/events', async (req) => {
    assertTenant(req, req.params.id);
    const before = req.query.before ? Number(req.query.before) : undefined;
    return { data: await listEvents(req.params.id, req.query.status, Number(req.query.limit ?? 50), before) };
  });

  // Replay puts a DEAD or SUPERSEDED event back to PENDING with fresh attempts. The dispatcher sends it again.
  app.post<{ Params: { id: string; eid: string } }>('/tenants/:id/webhooks/events/:eid/replay', async (req) => {
    assertTenant(req, req.params.id);
    const n = await replayEvents(req.params.id, [Number(req.params.eid)]);
    if (!n) throw new HttpError(409, 'not_replayable', 'event not found or not DEAD/SUPERSEDED');
    return { replayed: n };
  });

  app.post<TP>('/tenants/:id/webhooks/replay-dead', async (req) => {
    assertTenant(req, req.params.id);
    return { replayed: await replayEvents(req.params.id, 'all-dead') };
  });

  // Demo control: makes this tenant's mock receiver answer 200, 500, or after a 10s delay.
  app.get<TP>('/tenants/:id/mock-webhook/mode', async (req) => {
    assertTenant(req, req.params.id);
    return { mode: await getMockMode(req.params.id) };
  });

  app.put<TP & { Body: { mode: MockMode } }>('/tenants/:id/mock-webhook/mode', async (req) => {
    assertTenant(req, req.params.id);
    const mode = req.body?.mode;
    if (!MOCK_MODES.includes(mode)) throw new HttpError(400, 'bad_mode', `mode must be one of ${MOCK_MODES.join(', ')}`);
    await setMockMode(req.params.id, mode);
    return { mode };
  });
}
