import { pgTable, text, bigint, bigserial, boolean, timestamp, uuid, integer, jsonb, primaryKey, unique } from 'drizzle-orm/pg-core';

/**
 * Drizzle table definitions. The SQL files in migrations/ remain the source of truth
 * (constraints, partial/covering indexes, seed). This file mirrors their columns so
 * every query is type-checked. BIGINT money columns use mode 'number' (amounts are capped
 * far below 2^53 by validation).
 *
 * Conventions:
 *  - All money is integer cents (no floats anywhere near money): 1050 = $10.50.
 *  - TS names are camelCase; the real column names are the snake_case strings.
 *  - Timestamps are TIMESTAMPTZ (stored in UTC) and come back as JS Date objects.
 */
const tz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const big = (name: string) => bigint(name, { mode: 'number' });

/** A business using PulsePay (acme, globex, initech). Everything else hangs off a tenant. */
export const tenants = pgTable('tenants', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  // The tenant's API key (X-Api-Key). Demo keys are plain text; production would store a hash.
  apiKey: text('api_key').notNull().unique(),
  // Where webhooks are POSTed. Null = this tenant gets no webhooks (events go straight to DEAD).
  webhookUrl: text('webhook_url'),
  // Shared secret used to HMAC-sign every webhook, so the tenant can check it really came from us.
  webhookSecret: text('webhook_secret').notNull(),
  // The wallet batches and single payouts are paid FROM. Every tenant has exactly one.
  mainAccountId: text('main_account_id').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
});

/**
 * A wallet holding money. A tenant can own many (main, ops, alice, auto-created recipient wallets).
 * The database itself enforces CHECK (balance_cents >= 0), so a balance can never go negative even
 * if application code had a bug.
 */
export const accounts = pgTable('accounts', {
  // e.g. 'acct_acme_main', or 'acme:acct_r_000123' for a recipient wallet auto-created by a payout.
  id: text('id').primaryKey(),
  // Owner. Null only for platform accounts that belong to no tenant (platform_fee_escrow).
  tenantId: text('tenant_id'),
  // 'wallet' for normal accounts; 'escrow' for platform_fee_escrow, where the 1% fees collect.
  kind: text('kind').notNull().default('wallet'),
  // Current balance, a cached total. The ledger is the source of truth: this must always equal
  // SUM(ledger_entries.amount_cents) for the account, and `verify` checks it.
  balanceCents: big('balance_cents').notNull().default(0),
  // Frozen wallets can't send or receive: transfers get 422, payouts to them FAIL.
  frozen: boolean('frozen').notNull().default(false),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
});

/**
 * Double-entry ledger: an append-only history of every money movement, one row per account
 * touched. The rows of one transaction always sum to zero (money moves, it is never created),
 * except 'genesis', which is how the seed mints the starting balances.
 *   transfer $5 A->B  =>  A -500, B +500
 *   payout   $10      =>  source -1000, recipient +990, escrow +10 (payout_fee)
 */
export const ledgerEntries = pgTable('ledger_entries', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  // 'genesis' | 'transfer' | 'payout' | 'payout_fee'
  txnType: text('txn_type').notNull(),
  // Which transaction these rows belong to: the transfer id, the payout id, or 'seed' for genesis.
  txnRef: text('txn_ref').notNull(),
  accountId: text('account_id').notNull(),
  // Signed: negative = money left this account, positive = money arrived.
  amountCents: big('amount_cents').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
});

/** One POST /transfers that went through: money moved between two wallets of the same tenant. No fee. */
export const transfers = pgTable('transfers', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  fromAccountId: text('from_account_id').notNull(),
  toAccountId: text('to_account_id').notNull(),
  amountCents: big('amount_cents').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
});

/**
 * "Run this request only once." One row per Idempotency-Key, written in the same transaction as the
 * money movement it protects, so it can never say "done" for something that rolled back.
 */
export const idempotencyKeys = pgTable('idempotency_keys', {
  tenantId: text('tenant_id').notNull(),
  // Which endpoint the key was used on ('transfers' | 'payout-batches'), so the same key string
  // used on two different endpoints doesn't collide.
  scope: text('scope').notNull(),
  key: text('key').notNull(),
  // sha256 of the request (canonical JSON body, or the uploaded file's bytes). Same key with a
  // different hash = a different request = 409.
  requestHash: text('request_hash').notNull(),
  // The original response, replayed exactly when the same request comes again.
  responseCode: integer('response_code'),
  responseBody: jsonb('response_body'),
  createdAt: tz('created_at').notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.tenantId, t.scope, t.key] })]);

/**
 * One uploaded CSV file and its progress. Lifecycle:
 *   QUEUED -> INGESTING (read rows into payouts) -> SETTLING (move the money) -> COMPLETED
 *   (or FAILED when the file itself is unusable, e.g. a bad header).
 */
export const payoutBatches = pgTable('payout_batches', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  // The wallet every payout in this batch is paid from: the tenant's main wallet at upload time.
  sourceAccountId: text('source_account_id').notNull(),
  // Where the uploaded CSV sits on the shared uploads volume (the worker reads it from there).
  filePath: text('file_path').notNull(),
  // Hash of the file, also used as the idempotency request hash: the same file re-uploaded with the
  // same key replays; a different file with the same key gets 409.
  fileSha256: text('file_sha256').notNull(),
  fileBytes: big('file_bytes').notNull(),
  // QUEUED | INGESTING | SETTLING | COMPLETED | FAILED
  status: text('status').notNull().default('QUEUED'),
  // Why the whole batch FAILED (e.g. "line 2 is longer than 4096 bytes"). Row-level problems go to
  // payout_batch_errors instead, and the batch still completes.
  failureReason: text('failure_reason'),
  // Set once the file has been split into chunks. Null = not planned yet.
  totalChunks: integer('total_chunks'),
  // Counters shown on the dashboard. Each is bumped in the same transaction as the work it counts,
  // so after a crash they never double count. Rows processed = ingested + error + skipped.
  totalRows: integer('total_rows').notNull().default(0),
  ingestedRows: integer('ingested_rows').notNull().default(0),
  errorRows: integer('error_rows').notNull().default(0),
  skippedRows: integer('skipped_rows').notNull().default(0),
  settledCount: integer('settled_count').notNull().default(0),
  failedCount: integer('failed_count').notNull().default(0),
  // Job lease (crash recovery): the worker currently running this batch, and until when its claim
  // holds. The worker keeps extending it (heartbeat). If it dies, the lease expires and another
  // worker (or the same one after a restart) takes the batch over and continues where it stopped.
  leaseOwner: text('lease_owner'),
  leaseExpiresAt: tz('lease_expires_at'),
  // How many times a worker has picked this batch up. More than 1 = it survived a crash.
  attempts: integer('attempts').notNull().default(0),
  createdAt: tz('created_at').notNull().defaultNow(),
  startedAt: tz('started_at'),
  ingestedAt: tz('ingested_at'),
  completedAt: tz('completed_at'),
  // Trace id of the upload request (migration 004). Worker logs and outgoing webhooks carry it.
  traceId: text('trace_id'),
});

/**
 * The batch file split into pieces of about 5,000 lines, by byte offset. Each chunk is ingested in
 * ONE transaction that also sets done=true, so after a crash the worker simply skips done chunks:
 * nothing is read twice, nothing is lost.
 */
export const payoutBatchChunks = pgTable('payout_batch_chunks', {
  batchId: uuid('batch_id').notNull(),
  chunkNo: integer('chunk_no').notNull(),
  // Byte range [startByte, endByte) of the file, so a chunk is re-read without scanning from the top.
  startByte: big('start_byte').notNull(),
  endByte: big('end_byte').notNull(),
  // Line number of the chunk's first row, so error reports can say "line 123,456".
  firstLine: integer('first_line').notNull(),
  done: boolean('done').notNull().default(false),
}, (t) => [primaryKey({ columns: [t.batchId, t.chunkNo] })]);

/** Rows from a batch file that were not applied. Feeds the downloadable error CSV. */
export const payoutBatchErrors = pgTable('payout_batch_errors', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  batchId: uuid('batch_id').notNull(),
  lineNo: integer('line_no').notNull(),
  // 'invalid' = malformed row (bad amount, bad date...). 'skipped' = a valid row that lost: an
  // older updated_at, a duplicate in the same file, or the payout was already settled.
  kind: text('kind').notNull(),
  reason: text('reason').notNull(),
  // The original line, exactly as uploaded.
  raw: text('raw').notNull(),
});

/**
 * One payment to one recipient. Lifecycle: CREATED (accepted, waiting) -> SETTLED (paid) or FAILED.
 * SETTLED and FAILED are final: a later CSV can never change them.
 */
export const payouts = pgTable('payouts', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  tenantId: text('tenant_id').notNull(),
  // The tenant's own id for this payout (the CSV's external_ref). Unique per tenant: uploading the
  // same ref again updates the existing payout (if newer and still CREATED), never makes a second one.
  externalRef: text('external_ref').notNull(),
  // The batch that last wrote this payout.
  batchId: uuid('batch_id'),
  sourceAccountId: text('source_account_id').notNull(),
  // The recipient id exactly as the CSV wrote it. At settlement it resolves to a wallet of this
  // tenant only: the same id if the tenant owns it, otherwise '<tenant>:<id>'.
  recipientAccountId: text('recipient_account_id').notNull(),
  amountCents: big('amount_cents').notNull(),
  // The 1% platform fee, set when SETTLED. The recipient receives amount - fee.
  feeCents: big('fee_cents'),
  // CREATED | SETTLED | FAILED
  status: text('status').notNull().default('CREATED'),
  // Counts state changes (1 = CREATED, 2 = SETTLED/FAILED). Sent with every webhook so a receiver
  // can ignore an older message that arrives after a newer one. Shown as "v" in the dashboard.
  stateVersion: integer('state_version').notNull().default(1),
  // Why it FAILED: insufficient_funds, recipient_account_frozen, recipient_invalid...
  failureReason: text('failure_reason'),
  // The CSV's updated_at. Last write wins on this, not on upload order, so a stale re-upload can't
  // overwrite newer data.
  sourceUpdatedAt: tz('source_updated_at').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
  // When status last changed. Analytics' "last 24 hours" window filters on this.
  statusChangedAt: tz('status_changed_at').notNull().defaultNow(),
}, (t) => [unique().on(t.tenantId, t.externalRef)]);

/**
 * Transactional outbox: one row per webhook to send. Rows are inserted in the SAME transaction as the
 * payout change they describe, so a webhook exists if and only if the change committed. The
 * dispatcher reads this table and delivers them (at least once).
 */
export const webhookEvents = pgTable('webhook_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  tenantId: text('tenant_id').notNull(),
  payoutId: big('payout_id').notNull(),
  // 'payout.created' | 'payout.settled' | 'payout.failed'
  eventType: text('event_type').notNull(),
  // The payout's state_version when this event was created (see payouts.stateVersion).
  stateVersion: integer('state_version').notNull(),
  // The JSON body sent to the tenant (a snapshot of the payout at that moment).
  payload: jsonb('payload').notNull(),
  // PENDING (to send / retrying) | DELIVERED (got a 2xx) | DEAD (gave up after 6 tries; replayable)
  // | SUPERSEDED (a retry dropped because the payout already moved on to a newer state)
  status: text('status').notNull().default('PENDING'),
  // Delivery tries so far. Reset to 0 by a manual replay.
  attempts: integer('attempts').notNull().default(0),
  // How many times an operator pressed Replay on it.
  replayCount: integer('replay_count').notNull().default(0),
  // Result of the latest try, for the Webhooks tab.
  lastError: text('last_error'),
  lastStatusCode: integer('last_status_code'),
  lastLatencyMs: integer('last_latency_ms'),
  // When it's next due. Set to now + backoff (1s, 5s, 15s, 30s, 60s) after a failure. While a
  // delivery is in flight it is pushed ahead as a lease, so a crashed dispatcher's event comes back.
  nextAttemptAt: tz('next_attempt_at').notNull().defaultNow(),
  createdAt: tz('created_at').notNull().defaultNow(),
  // When it reached a final status (DELIVERED / DEAD / SUPERSEDED).
  finishedAt: tz('finished_at'),
});
