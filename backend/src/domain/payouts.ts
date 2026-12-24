import fs from 'node:fs';
import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { Tx, withTx, db, rows, arr } from '../db';
import { accounts, payoutBatchChunks, payoutBatches, payoutBatchErrors, payouts } from '../schema';
import { isValid, validateHeader, validateRow, InvalidRow, ValidRow } from '../lib/csv';
import { ESCROW_ACCOUNT_ID, platformFee } from '../lib/money';

/**
 * Batch pipeline (driven by the lease-based runner in worker/batch-runner.ts):
 *
 *   prepare  -> scan the file once, record byte offsets of every N-th line (payout_batch_chunks)
 *   ingest   -> per chunk, ONE transaction: validate rows, upsert payouts as CREATED (last-write-wins
 *               on updated_at), store errors, emit payout.created outbox events, mark chunk done
 *   settle   -> repeatedly take the next N CREATED payouts of the batch, ONE transaction: lock the
 *               accounts, move money (amount - 1% fee to recipient, fee to escrow), mark SETTLED/FAILED,
 *               write ledger entries + outbox events
 *   finalize -> COMPLETED
 *
 * Crash safety: every unit of work commits atomically together with its "done" marker
 * (chunk.done=true, or payout.status leaving CREATED). If the worker is SIGKILLed mid-chunk,
 * Postgres rolls back the open transaction; when the worker restarts (or another worker takes
 * over the expired lease) it skips done chunks and re-does exactly the uncommitted work.
 *
 * Query style: Drizzle's typed builder for ordinary statements; Drizzle's sql`` template for the
 * bulk hot paths (unnest() arrays, UPDATE ... FROM unnest, xmax), which the builder can't express
 * and which benchmark several times faster than multi-row VALUES (see docs/benchmark.md).
 */

export class InvalidFileError extends Error {}

/** Internal id of a tenant's auto-provisioned wallet for a CSV recipient id. */
export const scopedWalletId = (tenantId: string, recipientRef: string) => `${tenantId}:${recipientRef}`;

/** A valid row is < 200 bytes; anything far longer is junk that would bloat a chunk in worker memory. */
export const MAX_LINE_BYTES = 4096;

export type ChunkPlan = { totalChunks: number };
export type Batch = typeof payoutBatches.$inferSelect;

export async function getBatch(batchId: string): Promise<Batch> {
  const [b] = await db.select().from(payoutBatches).where(eq(payoutBatches.id, batchId));
  if (!b) throw new Error(`batch ${batchId} not found`);
  return b;
}

/** Scan file -> chunk byte ranges. Idempotent: a retry reuses the existing plan. */
export async function prepareBatch(batchId: string, chunkRows: number): Promise<ChunkPlan> {
  const batch = await getBatch(batchId);
  if (batch.totalChunks != null) return { totalChunks: batch.totalChunks };

  const fd = await fs.promises.open(batch.filePath, 'r');
  const chunks: { start: number; end: number; firstLine: number }[] = [];
  let headerEnd = -1;
  let headerText = '';
  try {
    const buf = Buffer.alloc(1 << 20);
    let pos = 0;
    let lineNo = 1; // 1-based; line 1 is the header
    let chunkStart = -1;
    let chunkFirstLine = 2;
    let linesInChunk = 0;
    let lineStart = 0;
    const tooLong = (n: number) =>
      new InvalidFileError(`line ${n} is longer than ${MAX_LINE_BYTES} bytes; the file is not a payout CSV`);
    while (true) {
      const { bytesRead } = await fd.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] !== 0x0a) continue;
        const abs = pos + i;
        if (abs - lineStart > MAX_LINE_BYTES) throw tooLong(lineNo);
        lineStart = abs + 1;
        if (headerEnd === -1) {
          headerEnd = abs + 1;
          headerText = (await readRange(batch.filePath, 0, abs)).toString('utf8');
          chunkStart = headerEnd;
        } else {
          linesInChunk++;
          if (linesInChunk === chunkRows) {
            chunks.push({ start: chunkStart, end: abs + 1, firstLine: chunkFirstLine });
            chunkStart = abs + 1;
            chunkFirstLine = lineNo + 1;
            linesInChunk = 0;
          }
        }
        lineNo++;
      }
      pos += bytesRead;
      if (pos - lineStart > MAX_LINE_BYTES) throw tooLong(lineNo); // newline-free run
    }
    if (headerEnd === -1) {
      headerText = (await readRange(batch.filePath, 0, pos)).toString('utf8');
      headerEnd = pos;
      chunkStart = pos;
    }
    if (chunkStart < pos) chunks.push({ start: chunkStart, end: pos, firstLine: chunkFirstLine });
  } finally {
    await fd.close();
  }

  const headerErr = validateHeader(headerText);
  if (headerErr) throw new InvalidFileError(headerErr);

  await withTx(async (tx) => {
    const [locked] = await tx.select({ totalChunks: payoutBatches.totalChunks })
      .from(payoutBatches).where(eq(payoutBatches.id, batchId)).for('update');
    if (locked.totalChunks != null) return; // a concurrent attempt already planned it
    if (chunks.length) {
      await tx.insert(payoutBatchChunks).values(chunks.map((c, i) => ({
        batchId, chunkNo: i, startByte: c.start, endByte: c.end, firstLine: c.firstLine,
      })));
    }
    await tx.update(payoutBatches).set({
      totalChunks: chunks.length, status: 'INGESTING', startedAt: sql`COALESCE(${payoutBatches.startedAt}, now())`,
    }).where(eq(payoutBatches.id, batchId));
  });
  return { totalChunks: chunks.length };
}

async function readRange(path: string, start: number, end: number): Promise<Buffer> {
  const fd = await fs.promises.open(path, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    await fd.read(buf, 0, buf.length, start);
    return buf;
  } finally {
    await fd.close();
  }
}

export type IngestResult = { alreadyDone: boolean; rows: number; ingested: number; invalid: number; skipped: number; created: number };

/**
 * Ingest ONE chunk (~5,000 CSV lines) in ONE transaction: validate rows, upsert payouts as CREATED,
 * record bad rows, queue payout.created webhooks, bump counters, and mark the chunk done.
 *
 * Crash safety: all of that commits together or not at all. If the worker dies mid-chunk, the
 * transaction rolls back and the chunk is still done=false, so the next attempt redoes exactly this
 * chunk and nothing else. No money moves here; ingest only records what should be paid.
 */
export async function ingestChunk(batchId: string, chunkNo: number): Promise<IngestResult> {
  return withTx(async (tx) => {
    const c = payoutBatchChunks;
    const b = payoutBatches;
    // Lock the chunk row: a zombie duplicate attempt blocks here, then sees done=true.
    const [chunk] = await tx.select({
      startByte: c.startByte, endByte: c.endByte, firstLine: c.firstLine, done: c.done,
      tenantId: b.tenantId, sourceAccountId: b.sourceAccountId, filePath: b.filePath,
    }).from(c).innerJoin(b, eq(b.id, c.batchId))
      .where(and(eq(c.batchId, batchId), eq(c.chunkNo, chunkNo)))
      .for('update', { of: c });
    if (!chunk) throw new Error(`chunk ${chunkNo} of ${batchId} missing`);
    // Already ingested by an earlier (or concurrent zombie) attempt: do nothing. This is what makes a retry safe.
    if (chunk.done) return { alreadyDone: true, rows: 0, ingested: 0, invalid: 0, skipped: 0, created: 0 };

    const text = (await readRange(chunk.filePath, chunk.startByte, chunk.endByte)).toString('utf8');
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();

    // A CSV may not pay the escrow account or the batch's own source wallet (paying yourself).
    const forbidden = new Set([ESCROW_ACCOUNT_ID, chunk.sourceAccountId]);
    const invalid: InvalidRow[] = [];
    const skipped: InvalidRow[] = [];
    // In-file duplicates: keep the row with the newest updated_at per external_ref.
    const winners = new Map<string, ValidRow>();
    let dataRows = 0;
    lines.forEach((raw, i) => {
      if (raw.trim() === '') return;
      dataRows++;
      const r = validateRow(chunk.firstLine + i, raw, forbidden);
      if (!isValid(r)) return void invalid.push(r);
      const prev = winners.get(r.externalRef);
      if (!prev) return void winners.set(r.externalRef, r);
      if (r.updatedAtMs > prev.updatedAtMs) {
        skipped.push({ lineNo: prev.lineNo, raw: prev.raw, reason: `superseded in file by line ${r.lineNo} (newer updated_at)` });
        winners.set(r.externalRef, r);
      } else {
        skipped.push({ lineNo: r.lineNo, raw: r.raw, reason: `stale/duplicate in file (line ${prev.lineNo} has same or newer updated_at)` });
      }
    });

    // Sorted by ref so concurrent batches lock payout rows in the same order (no deadlocks).
    const valid = [...winners.values()].sort((a, b) => (a.externalRef < b.externalRef ? -1 : 1));
    let ingested = 0;
    let createdIds: number[] = [];
    if (valid.length) {
      // Last-write-wins, guarded twice: only newer updated_at, and only while still CREATED.
      // Hot path: one statement for up to 5k rows via unnest() (see benchmark).
      const up = await rows<{ id: number; external_ref: string; inserted: boolean }>(tx, sql`
        INSERT INTO payouts (tenant_id, external_ref, batch_id, source_account_id, recipient_account_id, amount_cents, source_updated_at)
        SELECT ${chunk.tenantId}, r.ref, ${batchId}::uuid, ${chunk.sourceAccountId}, r.recipient, r.amount, r.updated_at
        FROM unnest(${arr(valid.map((r) => r.externalRef))}::text[], ${arr(valid.map((r) => r.recipientAccountId))}::text[],
                    ${arr(valid.map((r) => r.amountCents))}::bigint[], ${arr(valid.map((r) => r.updatedAt))}::timestamptz[])
             AS r(ref, recipient, amount, updated_at)
        ON CONFLICT (tenant_id, external_ref) DO UPDATE SET
          recipient_account_id = EXCLUDED.recipient_account_id,
          amount_cents = EXCLUDED.amount_cents,
          source_updated_at = EXCLUDED.source_updated_at,
          batch_id = EXCLUDED.batch_id,
          source_account_id = EXCLUDED.source_account_id
        WHERE payouts.status = 'CREATED' AND EXCLUDED.source_updated_at > payouts.source_updated_at
        RETURNING id, external_ref, (xmax = 0) AS inserted`);
      // RETURNING only lists rows actually written (the WHERE above filters out the losers).
      // xmax = 0 is a Postgres trick: true for a freshly INSERTed row, false for an UPDATE of an existing one.
      ingested = up.length;
      createdIds = up.filter((r) => r.inserted).map((r) => Number(r.id));

      // Some valid rows were not written. Look up why, so the error report can say so.
      if (ingested < valid.length) {
        const accepted = new Set(up.map((r) => r.external_ref));
        const rejected = valid.filter((r) => !accepted.has(r.externalRef));
        const existing = await tx.select({ ref: payouts.externalRef, status: payouts.status, updatedAt: payouts.sourceUpdatedAt })
          .from(payouts)
          .where(and(eq(payouts.tenantId, chunk.tenantId), inArray(payouts.externalRef, rejected.map((r) => r.externalRef))));
        const byRef = new Map(existing.map((e) => [e.ref, e]));
        for (const r of rejected) {
          const e = byRef.get(r.externalRef);
          const existingMs = e ? e.updatedAt.getTime() : 0;
          const reason = r.updatedAtMs <= existingMs
            ? `stale updated_at: stored version is newer or equal (${new Date(existingMs).toISOString()})`
            : `payout already ${e?.status}; terminal payouts are immutable`;
          skipped.push({ lineNo: r.lineNo, raw: r.raw, reason });
        }
      }
      // Only brand-new payouts get payout.created. An update of a still-CREATED payout is not a new state.
      if (createdIds.length) await insertOutboxEvents(tx, createdIds, 'payout.created');
    }

    const errors = [
      ...invalid.map((e) => ({ ...e, kind: 'invalid' })),
      ...skipped.map((e) => ({ ...e, kind: 'skipped' })),
    ];
    if (errors.length) {
      await tx.insert(payoutBatchErrors).values(errors.map((e) => ({
        batchId, lineNo: e.lineNo, kind: e.kind, reason: e.reason, raw: e.raw.slice(0, 2000),
      })));
    }
    // The checkpoint. Marked done in the SAME transaction as the work, so "done" can never be true
    // for work that didn't commit, or false for work that did.
    await tx.update(c).set({ done: true }).where(and(eq(c.batchId, batchId), eq(c.chunkNo, chunkNo)));
    await tx.update(b).set({
      totalRows: sql`${b.totalRows} + ${dataRows}`,
      ingestedRows: sql`${b.ingestedRows} + ${ingested}`,
      errorRows: sql`${b.errorRows} + ${invalid.length}`,
      skippedRows: sql`${b.skippedRows} + ${skipped.length}`,
    }).where(eq(b.id, batchId));
    return { alreadyDone: false, rows: dataRows, ingested, invalid: invalid.length, skipped: skipped.length, created: createdIds.length };
  });
}

/** Outbox: events are built from the payout rows inside the same transaction as the state change. */
async function insertOutboxEvents(tx: Tx, payoutIds: number[], eventType: string) {
  await tx.execute(sql`
    INSERT INTO webhook_events (tenant_id, payout_id, event_type, state_version, payload)
    SELECT p.tenant_id, p.id, ${eventType}, p.state_version,
      jsonb_build_object(
        'payout_id', p.id, 'external_ref', p.external_ref, 'status', p.status,
        'state_version', p.state_version, 'amount_cents', p.amount_cents, 'fee_cents', p.fee_cents,
        'recipient_account_id', p.recipient_account_id, 'failure_reason', p.failure_reason,
        'batch_id', p.batch_id, 'occurred_at', p.status_changed_at)
    FROM payouts p WHERE p.id = ANY(${arr(payoutIds)}::bigint[]) ORDER BY p.id`);
}

export type SettleResult = { processed: number; settled: number; failed: number };

/**
 * Settle up to `limit` CREATED payouts of a batch in ONE transaction: this is where money moves.
 *
 *   1. lock the payouts             4. decide each payout in memory (running balance)
 *   2. resolve/create recipients    5. apply all balance changes in one UPDATE
 *   3. lock every wallet involved   6. ledger + status (v+1) + webhooks + counters
 *
 * Crash safety: everything above commits together. Killed at any point -> full rollback -> the
 * payouts are still CREATED and the next attempt settles them. Already SETTLED/FAILED payouts are
 * never selected again, so nobody is paid twice.
 * Returns processed=0 when nothing is left, which tells the runner the batch is finished.
 */
export async function settleChunk(batchId: string, limit: number): Promise<SettleResult> {
  return withTx(async (tx) => {
    const [batch] = await tx.select({ tenantId: payoutBatches.tenantId }).from(payoutBatches).where(eq(payoutBatches.id, batchId));
    // STEP 1 - lock the next CREATED payouts of this batch.
    // FOR UPDATE re-checks status after waiting on a lock, so a payout taken over by a newer
    // batch, or already settled by a zombie attempt, is never settled twice.
    const todo = await tx.select({
      id: payouts.id, source: payouts.sourceAccountId, recipient: payouts.recipientAccountId, amount: payouts.amountCents,
    }).from(payouts)
      .where(and(eq(payouts.batchId, batchId), eq(payouts.status, 'CREATED')))
      .orderBy(asc(payouts.id)).limit(limit).for('update');
    if (!todo.length) return { processed: 0, settled: 0, failed: 0 };

    // STEP 2 - resolve each recipient to a wallet of THIS tenant, creating missing ones.
    // Recipients are wallets inside PulsePay; auto-provision unknown ones so money stays in-system
    // and the Total System Balance invariant holds.
    // Tenant isolation: a recipient id from a CSV resolves *inside the uploading tenant only*:
    //   - the exact id, if this tenant already owns a wallet with that id (seeded/registered wallets);
    //   - otherwise the tenant-scoped wallet "<tenant>:<id>" (auto-provisioned on first use).
    // ':' is not allowed in CSV account ids, so tenants can never collide or pre-claim each
    // other's ids, and the outcome never depends on (or reveals) what other tenants own.
    const refs = [...new Set(todo.map((p) => p.recipient))];
    const owned = new Set((await tx.select({ id: accounts.id }).from(accounts)
      .where(and(inArray(accounts.id, refs), eq(accounts.tenantId, batch.tenantId)))).map((a) => a.id));
    const resolve = new Map(refs.map((r) => [r, owned.has(r) ? r : scopedWalletId(batch.tenantId, r)]));
    const provision = [...resolve.values()].filter((id) => !owned.has(id));
    if (provision.length) {
      await tx.insert(accounts).values(provision.map((id) => ({ id, tenantId: batch.tenantId }))).onConflictDoNothing();
    }
    const recipientIds = [...resolve.values()];
    const sourceIds = [...new Set(todo.map((p) => p.source))];
    const lockIds = [...new Set([...sourceIds, ...recipientIds, ESCROW_ACCOUNT_ID])];
    // STEP 3 - lock every wallet this chunk touches: source(s), recipients and escrow.
    // Global lock order = account id. Same rule as transfers -> no deadlocks.
    const accts = await tx.select({ id: accounts.id, tenantId: accounts.tenantId, balance: accounts.balanceCents, frozen: accounts.frozen, kind: accounts.kind })
      .from(accounts).where(inArray(accounts.id, lockIds)).orderBy(asc(accounts.id)).for('update');
    const acct = new Map(accts.map((a) => [a.id, a]));
    // Running balance per source wallet. Decisions are made in order against what is LEFT, not the
    // starting balance: with $100 and payouts of $60, $30, $20, the first two settle and the third
    // fails with insufficient_funds.
    const available = new Map(sourceIds.map((id) => [id, acct.get(id)!.balance]));

    // Net change per wallet across the whole chunk, applied in one statement in step 5.
    const delta = new Map<string, number>();
    const add = (id: string, v: number) => delta.set(id, (delta.get(id) ?? 0) + v);
    const upd: { id: number; status: 'SETTLED' | 'FAILED'; fee: number | null; reason: string | null }[] = [];
    const ledger: { type: string; ref: string; account: string; amount: number }[] = [];

    // STEP 4 - decide each payout. Nothing is written yet; a FAILED payout moves no money and the
    // rest of the chunk carries on.
    for (const p of todo) {
      const recipient = resolve.get(p.recipient)!;
      const r = acct.get(recipient);
      const bal = available.get(p.source)!;
      let reason: string | null = null;
      // Ownership is checked before any other property, so nothing about a foreign account leaks.
      // (Resolution above already guarantees ownership; this is defence in depth.)
      if (!r || r.kind !== 'wallet' || r.tenantId !== batch.tenantId) reason = 'recipient_invalid';
      else if (r.frozen) reason = 'recipient_account_frozen';
      else if (acct.get(p.source)!.frozen) reason = 'source_account_frozen';
      else if (bal < p.amount) reason = 'insufficient_funds';
      if (reason) {
        upd.push({ id: p.id, status: 'FAILED', fee: null, reason });
        continue;
      }
      // Money split for one payout, e.g. $10.00: source -1000, recipient +990, escrow +10 (sums to 0).
      const fee = platformFee(p.amount);
      available.set(p.source, bal - p.amount);
      add(p.source, -p.amount);
      add(recipient, p.amount - fee);
      add(ESCROW_ACCOUNT_ID, fee);
      ledger.push({ type: 'payout', ref: String(p.id), account: p.source, amount: -p.amount });
      ledger.push({ type: 'payout', ref: String(p.id), account: recipient, amount: p.amount - fee });
      if (fee > 0) ledger.push({ type: 'payout_fee', ref: String(p.id), account: ESCROW_ACCOUNT_ID, amount: fee });
      upd.push({ id: p.id, status: 'SETTLED', fee, reason: null });
    }

    // STEP 5 - apply all balance changes in ONE statement (thousands of payouts, but only one row update
    // per wallet). The rows are locked since step 3, so nobody else can change them in between.
    const deltas = [...delta.entries()].filter(([, v]) => v !== 0).sort(([a], [b]) => (a < b ? -1 : 1));
    if (deltas.length) {
      await tx.execute(sql`
        UPDATE accounts a SET balance_cents = a.balance_cents + d.delta, updated_at = now()
        FROM unnest(${arr(deltas.map(([id]) => id))}::text[], ${arr(deltas.map(([, v]) => v))}::bigint[]) AS d(id, delta)
        WHERE a.id = d.id`);
    }
    // STEP 6 - record: ledger rows, payout status, webhooks, counters. All in this same transaction, so
    // a webhook says "settled" only if the money really moved.
    if (ledger.length) {
      await tx.execute(sql`
        INSERT INTO ledger_entries (txn_type, txn_ref, account_id, amount_cents)
        SELECT * FROM unnest(${arr(ledger.map((l) => l.type))}::text[], ${arr(ledger.map((l) => l.ref))}::text[],
                             ${arr(ledger.map((l) => l.account))}::text[], ${arr(ledger.map((l) => l.amount))}::bigint[])`);
    }
    // State transition guarded by status='CREATED' + version bump: the version lets webhook
    // consumers (and our own dispatcher) discard out-of-order / delayed deliveries.
    await tx.execute(sql`
      UPDATE payouts p SET status = u.status, fee_cents = u.fee, failure_reason = u.reason,
        state_version = p.state_version + 1, status_changed_at = now()
      FROM unnest(${arr(upd.map((u) => u.id))}::bigint[], ${arr(upd.map((u) => u.status))}::text[],
                  ${arr(upd.map((u) => u.fee))}::bigint[], ${arr(upd.map((u) => u.reason))}::text[]) AS u(id, status, fee, reason)
      WHERE p.id = u.id AND p.status = 'CREATED'`);
    const settled = upd.filter((u) => u.status === 'SETTLED');
    const failed = upd.filter((u) => u.status === 'FAILED');
    if (settled.length) await insertOutboxEvents(tx, settled.map((u) => u.id), 'payout.settled');
    if (failed.length) await insertOutboxEvents(tx, failed.map((u) => u.id), 'payout.failed');
    await tx.update(payoutBatches).set({
      settledCount: sql`${payoutBatches.settledCount} + ${settled.length}`,
      failedCount: sql`${payoutBatches.failedCount} + ${failed.length}`,
    }).where(eq(payoutBatches.id, batchId));
    return { processed: upd.length, settled: settled.length, failed: failed.length };
  });
}

export async function setBatchStatus(batchId: string, status: 'SETTLING' | 'COMPLETED' | 'FAILED', reason?: string) {
  const terminal = status === 'COMPLETED' || status === 'FAILED';
  await db.update(payoutBatches).set({
    status,
    ...(reason ? { failureReason: reason } : {}),
    ...(status === 'SETTLING' ? { ingestedAt: sql`now()` } : {}),
    ...(terminal ? { completedAt: sql`now()` } : {}),
  }).where(and(eq(payoutBatches.id, batchId), notInArray(payoutBatches.status, ['COMPLETED', 'FAILED'])));
}

export function batchView(b: Batch & { chunksDone?: number | null }) {
  const end = b.completedAt ? b.completedAt.getTime() : Date.now();
  const start = b.startedAt ? b.startedAt.getTime() : null;
  const elapsedSec = start ? Math.max((end - start) / 1000, 0.001) : 0;
  return {
    id: b.id, tenant_id: b.tenantId, status: b.status, failure_reason: b.failureReason,
    file_bytes: b.fileBytes, total_chunks: b.totalChunks, chunks_done: b.chunksDone ?? null,
    rows_processed: b.totalRows, ingested_rows: b.ingestedRows, error_rows: b.errorRows, skipped_rows: b.skippedRows,
    settled_count: b.settledCount, failed_count: b.failedCount,
    throughput_rows_per_sec: elapsedSec ? Math.round(b.totalRows / elapsedSec) : 0,
    elapsed_sec: Math.round(elapsedSec * 10) / 10,
    created_at: b.createdAt, started_at: b.startedAt, ingested_at: b.ingestedAt, completed_at: b.completedAt,
    trace_id: b.traceId,
  };
}
