import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, Readable } from 'node:stream';
import { and, asc, desc, eq, gt, sql } from 'drizzle-orm';
import { db } from '../db';
import { payoutBatchChunks, payoutBatchErrors, payoutBatches, tenants } from '../schema';
import { config } from '../config';
import { withIdempotency } from '../lib/idempotency';
import { csvEscape } from '../lib/csv';
import { batchView } from './payouts';

/** Stream an upload to the shared volume (constant memory) while hashing it. */
export async function saveUpload(stream: Readable): Promise<{ filePath: string; sha256: string; bytes: number }> {
  await fs.promises.mkdir(config.uploadDir, { recursive: true });
  const tmp = path.join(config.uploadDir, `upload-${crypto.randomUUID()}.csv`);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  await pipeline(
    stream,
    new Transform({ transform(chunk, _enc, cb) { hash.update(chunk); bytes += chunk.length; cb(null, chunk); } }),
    fs.createWriteStream(tmp),
  );
  return { filePath: tmp, sha256: hash.digest('hex'), bytes };
}

/**
 * Create a batch exactly once per Idempotency-Key. The request hash is the file's sha256, so
 * retrying the same upload replays the original response; a different file under the same key -> 409.
 * The batch is committed as QUEUED; a worker picks it up by claiming a lease on it (see worker/batch-runner.ts).
 * Because the hand-off is a committed row, there is no window where the upload is accepted but lost.
 */
export async function createBatch(tenantId: string, idempotencyKey: string, upload: { filePath: string; sha256: string; bytes: number }, traceId?: string) {
  const res = await withIdempotency(tenantId, 'payout-batches', idempotencyKey, upload.sha256, async (tx) => {
    const [tenant] = await tx.select({ mainAccountId: tenants.mainAccountId }).from(tenants).where(eq(tenants.id, tenantId));
    const id = crypto.randomUUID();
    const finalPath = path.join(config.uploadDir, `${id}.csv`);
    // Rename inside the transaction: if the INSERT below fails, the file just sits unused on disk
    // (harmless). What can't happen is a committed batch row pointing at a missing file.
    await fs.promises.rename(upload.filePath, finalPath);
    const [b] = await tx.insert(payoutBatches).values({
      id, tenantId, sourceAccountId: tenant.mainAccountId, filePath: finalPath, fileSha256: upload.sha256, fileBytes: upload.bytes, traceId,
    }).returning();
    return { status: 202, body: batchView(b) };
  });
  // A replay means the batch already exists, so delete this duplicate copy of the file.
  if (res.replayed) await fs.promises.unlink(upload.filePath).catch(() => {});
  return res;
}

// Derived, not stored: ingest marks chunks done, so counting them can never drift from reality.
const chunksDone = sql<number>`(SELECT COUNT(*)::int FROM ${payoutBatchChunks} c WHERE c.batch_id = ${payoutBatches.id} AND c.done)`;

export async function listBatches(tenantId: string, limit = 20) {
  const rows = await db.select({ b: payoutBatches, chunksDone }).from(payoutBatches)
    .where(eq(payoutBatches.tenantId, tenantId)).orderBy(desc(payoutBatches.createdAt)).limit(limit);
  return rows.map((r) => batchView({ ...r.b, chunksDone: r.chunksDone }));
}

export async function getBatchForTenant(tenantId: string, batchId: string) {
  const [r] = await db.select({ b: payoutBatches, chunksDone }).from(payoutBatches)
    .where(and(eq(payoutBatches.id, batchId), eq(payoutBatches.tenantId, tenantId)));
  return r ? batchView({ ...r.b, chunksDone: r.chunksDone }) : null;
}

/** Stream the error report with keyset pagination: constant memory even for 100k+ errors. */
export async function* errorReportCsv(batchId: string): AsyncGenerator<string> {
  yield 'line_no,kind,reason,raw_row\n';
  let after = 0;
  const e = payoutBatchErrors;
  while (true) {
    const rows = await db.select({ id: e.id, lineNo: e.lineNo, kind: e.kind, reason: e.reason, raw: e.raw }).from(e)
      .where(and(eq(e.batchId, batchId), gt(e.id, after))).orderBy(asc(e.id)).limit(5000);
    if (!rows.length) return;
    yield rows.map((r) => `${r.lineNo},${r.kind},${csvEscape(r.reason)},${csvEscape(r.raw)}`).join('\n') + '\n';
    after = rows[rows.length - 1].id;
  }
}
