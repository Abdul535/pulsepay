import { pgTable, text, bigint, bigserial, boolean, timestamp, uuid, integer, jsonb, primaryKey, unique } from 'drizzle-orm/pg-core';

/**
 * Drizzle table definitions. The SQL files in migrations/ remain the source of truth
 * (constraints, partial/covering indexes, seed). This file mirrors their columns so
 * every query is type-checked. BIGINT money columns use mode 'number' (amounts are capped
 * far below 2^53 by validation).
 */
const tz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const big = (name: string) => bigint(name, { mode: 'number' });

export const tenants = pgTable('tenants', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  apiKey: text('api_key').notNull().unique(),
  webhookUrl: text('webhook_url'),
  webhookSecret: text('webhook_secret').notNull(),
  mainAccountId: text('main_account_id').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
});

export const accounts = pgTable('accounts', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id'),
  kind: text('kind').notNull().default('wallet'),
  balanceCents: big('balance_cents').notNull().default(0),
  frozen: boolean('frozen').notNull().default(false),
  createdAt: tz('created_at').notNull().defaultNow(),
  updatedAt: tz('updated_at').notNull().defaultNow(),
});

export const ledgerEntries = pgTable('ledger_entries', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  txnType: text('txn_type').notNull(),
  txnRef: text('txn_ref').notNull(),
  accountId: text('account_id').notNull(),
  amountCents: big('amount_cents').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
});

export const transfers = pgTable('transfers', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  fromAccountId: text('from_account_id').notNull(),
  toAccountId: text('to_account_id').notNull(),
  amountCents: big('amount_cents').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
});

export const idempotencyKeys = pgTable('idempotency_keys', {
  tenantId: text('tenant_id').notNull(),
  scope: text('scope').notNull(),
  key: text('key').notNull(),
  requestHash: text('request_hash').notNull(),
  responseCode: integer('response_code'),
  responseBody: jsonb('response_body'),
  createdAt: tz('created_at').notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.tenantId, t.scope, t.key] })]);

export const payoutBatches = pgTable('payout_batches', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  sourceAccountId: text('source_account_id').notNull(),
  filePath: text('file_path').notNull(),
  fileSha256: text('file_sha256').notNull(),
  fileBytes: big('file_bytes').notNull(),
  status: text('status').notNull().default('QUEUED'),
  failureReason: text('failure_reason'),
  totalChunks: integer('total_chunks'),
  totalRows: integer('total_rows').notNull().default(0),
  ingestedRows: integer('ingested_rows').notNull().default(0),
  errorRows: integer('error_rows').notNull().default(0),
  skippedRows: integer('skipped_rows').notNull().default(0),
  settledCount: integer('settled_count').notNull().default(0),
  failedCount: integer('failed_count').notNull().default(0),
  leaseOwner: text('lease_owner'),
  leaseExpiresAt: tz('lease_expires_at'),
  attempts: integer('attempts').notNull().default(0),
  createdAt: tz('created_at').notNull().defaultNow(),
  startedAt: tz('started_at'),
  ingestedAt: tz('ingested_at'),
  completedAt: tz('completed_at'),
});

export const payoutBatchChunks = pgTable('payout_batch_chunks', {
  batchId: uuid('batch_id').notNull(),
  chunkNo: integer('chunk_no').notNull(),
  startByte: big('start_byte').notNull(),
  endByte: big('end_byte').notNull(),
  firstLine: integer('first_line').notNull(),
  done: boolean('done').notNull().default(false),
}, (t) => [primaryKey({ columns: [t.batchId, t.chunkNo] })]);

export const payoutBatchErrors = pgTable('payout_batch_errors', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  batchId: uuid('batch_id').notNull(),
  lineNo: integer('line_no').notNull(),
  kind: text('kind').notNull(),
  reason: text('reason').notNull(),
  raw: text('raw').notNull(),
});

export const payouts = pgTable('payouts', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  tenantId: text('tenant_id').notNull(),
  externalRef: text('external_ref').notNull(),
  batchId: uuid('batch_id'),
  sourceAccountId: text('source_account_id').notNull(),
  recipientAccountId: text('recipient_account_id').notNull(),
  amountCents: big('amount_cents').notNull(),
  feeCents: big('fee_cents'),
  status: text('status').notNull().default('CREATED'),
  stateVersion: integer('state_version').notNull().default(1),
  failureReason: text('failure_reason'),
  sourceUpdatedAt: tz('source_updated_at').notNull(),
  createdAt: tz('created_at').notNull().defaultNow(),
  statusChangedAt: tz('status_changed_at').notNull().defaultNow(),
}, (t) => [unique().on(t.tenantId, t.externalRef)]);

export const webhookEvents = pgTable('webhook_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  tenantId: text('tenant_id').notNull(),
  payoutId: big('payout_id').notNull(),
  eventType: text('event_type').notNull(),
  stateVersion: integer('state_version').notNull(),
  payload: jsonb('payload').notNull(),
  status: text('status').notNull().default('PENDING'),
  attempts: integer('attempts').notNull().default(0),
  replayCount: integer('replay_count').notNull().default(0),
  lastError: text('last_error'),
  lastStatusCode: integer('last_status_code'),
  lastLatencyMs: integer('last_latency_ms'),
  nextAttemptAt: tz('next_attempt_at').notNull().defaultNow(),
  createdAt: tz('created_at').notNull().defaultNow(),
  finishedAt: tz('finished_at'),
});
