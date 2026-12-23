import os from 'node:os';
import { and, asc, eq, sql } from 'drizzle-orm';
import { db, rows, arr } from '../db';
import { payoutBatchChunks, payoutBatches } from '../schema';
import { config } from '../config';
import { logger } from '../logger';
import { InvalidFileError, ingestChunk, prepareBatch, setBatchStatus, settleChunk } from '../domain/payouts';

/**
 * Postgres-backed job runner for payout batches.
 *
 * A worker "claims" a batch by writing its id + an expiry into the batch row (a lease), then
 * renews it every few seconds. Claiming uses FOR UPDATE SKIP LOCKED, so two workers never
 * grab the same batch. If a worker is SIGKILLed, its lease simply runs out and another
 * worker resumes the batch. The same container restarting keeps its hostname, so it may
 * reclaim its own lease immediately instead of waiting for expiry.
 *
 * Resuming is safe because all real work happens in the chunk / settle transactions, which
 * are atomic and idempotent (see domain/payouts.ts). The lease only decides WHO works; the
 * database decides WHAT is already done.
 *
 * Seam for later: this file is the only orchestration code. Swapping it for a Temporal workflow
 * means calling the same prepare/ingest/settle functions as activities.
 */
const WORKER_ID = process.env.WORKER_ID ?? os.hostname();
const MAX_ATTEMPTS = 25;
const running = new Set<string>();
let stopping = false;

class LeaseLostError extends Error {}

/** Lease expiry computed by the DATABASE clock (now()), never the worker's, so clock skew can't matter. */
const leaseUntil = (ms = config.batchLeaseMs) => sql`now() + make_interval(secs => ${ms}::float / 1000)`;

async function claimBatch() {
  // Claim = UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED): one atomic statement, so two
  // workers can never claim the same batch. Kept as typed sql`` (the builder can't nest this).
  const [b] = await rows<{ id: string; tenant_id: string; status: string; attempts: number }>(db, sql`
    UPDATE payout_batches SET lease_owner = ${WORKER_ID}, lease_expires_at = ${leaseUntil()},
      attempts = attempts + 1
    WHERE id = (
      SELECT id FROM payout_batches
      WHERE status IN ('QUEUED', 'INGESTING', 'SETTLING')
        AND (lease_expires_at IS NULL OR lease_expires_at < now() OR lease_owner = ${WORKER_ID})
        AND NOT (id = ANY(${arr([...running])}::uuid[]))
      ORDER BY created_at LIMIT 1
      FOR UPDATE SKIP LOCKED)
    RETURNING id, tenant_id, status, attempts`);
  return b;
}

async function runBatch(batch: { id: string; tenant_id: string; status: string; attempts: number }) {
  const log = logger.child({ batchId: batch.id, tenantId: batch.tenant_id, attempt: batch.attempts });
  let leaseLost = false;
  const heartbeat = setInterval(async () => {
    try {
      const r = await db.update(payoutBatches).set({ leaseExpiresAt: leaseUntil() })
        .where(and(eq(payoutBatches.id, batch.id), eq(payoutBatches.leaseOwner, WORKER_ID)))
        .returning({ id: payoutBatches.id });
      if (r.length === 0) leaseLost = true;
    } catch (err) {
      log.warn({ err }, 'lease heartbeat failed');
    }
  }, Math.floor(config.batchLeaseMs / 3));
  const checkLease = () => {
    if (leaseLost) throw new LeaseLostError('lease lost');
    if (stopping) throw new LeaseLostError('shutting down');
  };

  try {
    if (batch.attempts > MAX_ATTEMPTS) {
      await setBatchStatus(batch.id, 'FAILED', `gave up after ${MAX_ATTEMPTS} attempts`);
      return;
    }
    log.info({ status: batch.status }, batch.attempts > 1 ? 'resuming batch' : 'starting batch');
    const t0 = Date.now();
    await prepareBatch(batch.id, config.ingestChunkRows);

    const pending = await db.select({ chunkNo: payoutBatchChunks.chunkNo }).from(payoutBatchChunks)
      .where(and(eq(payoutBatchChunks.batchId, batch.id), eq(payoutBatchChunks.done, false)))
      .orderBy(asc(payoutBatchChunks.chunkNo));
    for (const { chunkNo } of pending) {
      checkLease();
      const r = await ingestChunk(batch.id, chunkNo);
      log.debug({ chunk: chunkNo, ...r }, 'chunk ingested');
    }
    await setBatchStatus(batch.id, 'SETTLING');
    log.info({ chunks: pending.length, ms: Date.now() - t0 }, 'ingest phase done');

    while (true) {
      checkLease();
      const r = await settleChunk(batch.id, config.settleChunkRows);
      if (r.processed === 0) break;
    }
    await setBatchStatus(batch.id, 'COMPLETED');
    log.info({ ms: Date.now() - t0 }, 'batch completed');
  } catch (err) {
    if (err instanceof InvalidFileError) {
      log.warn({ reason: err.message }, 'batch rejected: invalid file');
      await setBatchStatus(batch.id, 'FAILED', err.message);
    } else if (err instanceof LeaseLostError) {
      log.warn({ reason: err.message }, 'stopped working on batch');
    } else {
      // Transient (DB blip, file not yet visible, ...): back off, another claim will resume it.
      log.error({ err }, 'batch attempt failed; will retry');
      const backoffMs = Math.min(1000 * 2 ** Math.min(batch.attempts, 5), 30_000);
      await db.update(payoutBatches).set({ leaseOwner: null, leaseExpiresAt: leaseUntil(backoffMs) })
        .where(and(eq(payoutBatches.id, batch.id), eq(payoutBatches.leaseOwner, WORKER_ID))).catch(() => {});
      return;
    }
  } finally {
    clearInterval(heartbeat);
  }
  await db.update(payoutBatches).set({ leaseOwner: null, leaseExpiresAt: null })
    .where(and(eq(payoutBatches.id, batch.id), eq(payoutBatches.leaseOwner, WORKER_ID))).catch(() => {});
}

export async function startBatchRunner() {
  logger.info({ workerId: WORKER_ID, slots: config.workerBatchSlots }, 'batch runner started');
  // Several slots so one giant batch doesn't block a small batch from another tenant.
  const slot = async () => {
    while (!stopping) {
      try {
        const batch = await claimBatch();
        if (!batch) { await sleep(500); continue; }
        running.add(batch.id);
        try { await runBatch(batch); } finally { running.delete(batch.id); }
      } catch (err) {
        logger.error({ err }, 'batch runner loop error');
        await sleep(2000);
      }
    }
  };
  return Promise.all(Array.from({ length: config.workerBatchSlots }, slot));
}

export function stopBatchRunner() { stopping = true; }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
