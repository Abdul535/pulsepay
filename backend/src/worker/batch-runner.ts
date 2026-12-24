import os from 'node:os';
import { and, asc, eq, sql } from 'drizzle-orm';
import { db, rows, arr } from '../db';
import { payoutBatchChunks, payoutBatches } from '../schema';
import { config } from '../config';
import { logger } from '../logger';
import { InvalidFileError, ingestChunk, prepareBatch, setBatchStatus, settleChunk } from '../domain/payouts';
import { batchPhaseDuration, batchRows, batchRuns, payoutsSettled } from '../metrics';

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
type Claimed = { id: string; tenant_id: string; status: string; attempts: number; trace_id: string | null };

/** Lease expiry computed by the DATABASE clock (now()), never the worker's, so clock skew can't matter. */
const leaseUntil = (ms = config.batchLeaseMs) => sql`now() + make_interval(secs => ${ms}::float / 1000)`;

async function claimBatch() {
  // Claim = UPDATE ... WHERE id = (SELECT ... FOR UPDATE SKIP LOCKED): one atomic statement, so two
  // workers can never claim the same batch. Kept as typed sql`` (the builder can't nest this).
  const [b] = await rows<Claimed>(db, sql`
    UPDATE payout_batches SET lease_owner = ${WORKER_ID}, lease_expires_at = ${leaseUntil()},
      attempts = attempts + 1
    WHERE id = (
      SELECT id FROM payout_batches
      WHERE status IN ('QUEUED', 'INGESTING', 'SETTLING')
        AND (lease_expires_at IS NULL OR lease_expires_at < now() OR lease_owner = ${WORKER_ID})
        AND NOT (id = ANY(${arr([...running])}::uuid[]))
      ORDER BY created_at LIMIT 1
      FOR UPDATE SKIP LOCKED)
    RETURNING id, tenant_id, status, attempts, trace_id`);
  return b;
}

async function runBatch(batch: Claimed) {
  // trace_id = the upload request's id, so these lines join up with the API's logs for the same upload.
  const log = logger.child({ batchId: batch.id, tenantId: batch.tenant_id, attempt: batch.attempts, trace_id: batch.trace_id ?? undefined });
  // Metrics are bumped after each commit, so a crash in between can drop a count. They show rates;
  // the batch row's counters (bumped inside the transactions) are the exact numbers.
  let leaseLost = false;
  // Heartbeat: renew the lease every lease/3 (5s of a 15s lease), so 2 missed beats are tolerated.
  // Renewal only succeeds while WE still own it; 0 rows updated = someone took over = stop.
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
    // A batch that crashes the worker every time must not loop forever.
    if (batch.attempts > MAX_ATTEMPTS) {
      await setBatchStatus(batch.id, 'FAILED', `gave up after ${MAX_ATTEMPTS} attempts`);
      batchRuns.inc({ result: 'gave_up' });
      return;
    }
    log.info({ status: batch.status }, batch.attempts > 1 ? 'resuming batch' : 'starting batch');
    batchRuns.inc({ result: batch.attempts > 1 ? 'resumed' : 'started' });
    const t0 = Date.now();
    // PHASE 1 - plan: split the file into chunks. A retry reuses the plan saved by an earlier attempt.
    await prepareBatch(batch.id, config.ingestChunkRows);

    // PHASE 2 - ingest. Resume point = "chunks not done yet", read from the database. After a crash at
    // chunk 36, this list starts at 36: chunks 0-35 committed and are skipped.

    const pending = await db.select({ chunkNo: payoutBatchChunks.chunkNo }).from(payoutBatchChunks)
      .where(and(eq(payoutBatchChunks.batchId, batch.id), eq(payoutBatchChunks.done, false)))
      .orderBy(asc(payoutBatchChunks.chunkNo));
    for (const { chunkNo } of pending) {
      // Stop BEFORE starting more work if another worker has taken over (we were too slow to heartbeat).
      checkLease();
      const end = batchPhaseDuration.startTimer({ phase: 'ingest' });
      const r = await ingestChunk(batch.id, chunkNo);
      end();
      batchRows.inc({ tenant: batch.tenant_id, result: 'ingested' }, r.ingested);
      batchRows.inc({ tenant: batch.tenant_id, result: 'invalid' }, r.invalid);
      batchRows.inc({ tenant: batch.tenant_id, result: 'skipped' }, r.skipped);
      log.debug({ chunk: chunkNo, ...r }, 'chunk ingested');
    }
    await setBatchStatus(batch.id, 'SETTLING');
    log.info({ chunks: pending.length, ms: Date.now() - t0 }, 'ingest phase done');

    // PHASE 3 - settle in transactions of up to 2,000 payouts until none are CREATED. The resume point
    // is again the database ("which payouts are still CREATED?"), so a restart just carries on.
    while (true) {
      checkLease();
      const end = batchPhaseDuration.startTimer({ phase: 'settle' });
      const r = await settleChunk(batch.id, config.settleChunkRows);
      end();
      if (r.processed === 0) break;
      payoutsSettled.inc({ tenant: batch.tenant_id, status: 'SETTLED' }, r.settled);
      payoutsSettled.inc({ tenant: batch.tenant_id, status: 'FAILED' }, r.failed);
    }
    await setBatchStatus(batch.id, 'COMPLETED');
    batchRuns.inc({ result: 'completed' });
    log.info({ ms: Date.now() - t0 }, 'batch completed');
  } catch (err) {
    if (err instanceof InvalidFileError) {
      log.warn({ reason: err.message }, 'batch rejected: invalid file');
      await setBatchStatus(batch.id, 'FAILED', err.message);
      batchRuns.inc({ result: 'rejected' });
    } else if (err instanceof LeaseLostError) {
      log.warn({ reason: err.message }, 'stopped working on batch');
      batchRuns.inc({ result: 'lease_lost' });
    } else {
      // Transient (DB blip, file not yet visible, ...): back off, another claim will resume it.
      log.error({ err }, 'batch attempt failed; will retry');
      batchRuns.inc({ result: 'retry' });
      const backoffMs = Math.min(1000 * 2 ** Math.min(batch.attempts, 5), 30_000);
      await db.update(payoutBatches).set({ leaseOwner: null, leaseExpiresAt: leaseUntil(backoffMs) })
        .where(and(eq(payoutBatches.id, batch.id), eq(payoutBatches.leaseOwner, WORKER_ID))).catch(() => {});
      return;
    }
  } finally {
    clearInterval(heartbeat);
  }
  // Finished (or gave up): release the lease, but only if it's still ours.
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
