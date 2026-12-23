-- PulsePay schema. All money is integer cents (BIGINT) — never floats.

CREATE TABLE tenants (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  api_key         TEXT NOT NULL UNIQUE,
  webhook_url     TEXT,
  webhook_secret  TEXT NOT NULL,
  main_account_id TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Balance can NEVER go negative: enforced by the database itself, not just app code.
CREATE TABLE accounts (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT REFERENCES tenants(id),
  kind          TEXT NOT NULL DEFAULT 'wallet' CHECK (kind IN ('wallet', 'escrow')),
  balance_cents BIGINT NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  frozen        BOOLEAN NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX accounts_tenant_idx ON accounts (tenant_id);

-- Double-entry ledger: every money movement writes entries that sum to zero.
-- SUM(amount) per account must equal accounts.balance_cents (checked by the verify suite).
CREATE TABLE ledger_entries (
  id           BIGSERIAL PRIMARY KEY,
  txn_type     TEXT NOT NULL CHECK (txn_type IN ('genesis', 'transfer', 'payout', 'payout_fee')),
  txn_ref      TEXT NOT NULL,
  account_id   TEXT NOT NULL REFERENCES accounts(id),
  amount_cents BIGINT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ledger_account_idx ON ledger_entries (account_id);

CREATE TABLE transfers (
  id              UUID PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id),
  from_account_id TEXT NOT NULL REFERENCES accounts(id),
  to_account_id   TEXT NOT NULL REFERENCES accounts(id),
  amount_cents    BIGINT NOT NULL CHECK (amount_cents > 0),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Idempotency: (tenant, endpoint, key) is unique. The row is inserted inside the same
-- transaction as the side effect, so a concurrent duplicate blocks on the unique index
-- until the first one commits, then reads its stored response.
CREATE TABLE idempotency_keys (
  tenant_id     TEXT NOT NULL,
  scope         TEXT NOT NULL,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  response_code INT,
  response_body JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope, key)
);

CREATE TABLE payout_batches (
  id                UUID PRIMARY KEY,
  tenant_id         TEXT NOT NULL REFERENCES tenants(id),
  source_account_id TEXT NOT NULL REFERENCES accounts(id),
  file_path         TEXT NOT NULL,
  file_sha256       TEXT NOT NULL,
  file_bytes        BIGINT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'QUEUED'
                    CHECK (status IN ('QUEUED', 'INGESTING', 'SETTLING', 'COMPLETED', 'FAILED')),
  failure_reason    TEXT,
  total_chunks      INT,
  total_rows        INT NOT NULL DEFAULT 0,   -- data rows seen (excl. header)
  ingested_rows     INT NOT NULL DEFAULT 0,   -- rows accepted into payouts (inserted or updated)
  error_rows        INT NOT NULL DEFAULT 0,   -- invalid rows
  skipped_rows      INT NOT NULL DEFAULT 0,   -- valid but stale / already terminal / in-file dup
  settled_count     INT NOT NULL DEFAULT 0,
  failed_count      INT NOT NULL DEFAULT 0,
  -- Job lease: the worker holding the lease owns the batch. It renews every few seconds;
  -- if the worker dies the lease expires and any worker (or the same one after restart) resumes it.
  lease_owner       TEXT,
  lease_expires_at  TIMESTAMPTZ,
  attempts          INT NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at        TIMESTAMPTZ,
  ingested_at       TIMESTAMPTZ,
  completed_at      TIMESTAMPTZ
);
CREATE INDEX payout_batches_tenant_idx ON payout_batches (tenant_id, created_at DESC);
CREATE INDEX payout_batches_active_idx ON payout_batches (created_at) WHERE status IN ('QUEUED', 'INGESTING', 'SETTLING');

-- Byte-offset index of the uploaded file. done=true is written in the SAME transaction as
-- the chunk's effects, so a crash either commits a whole chunk or nothing.
CREATE TABLE payout_batch_chunks (
  batch_id    UUID NOT NULL REFERENCES payout_batches(id),
  chunk_no    INT NOT NULL,
  start_byte  BIGINT NOT NULL,
  end_byte    BIGINT NOT NULL,
  first_line  INT NOT NULL,
  done        BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (batch_id, chunk_no)
);

CREATE TABLE payout_batch_errors (
  id        BIGSERIAL PRIMARY KEY,
  batch_id  UUID NOT NULL REFERENCES payout_batches(id),
  line_no   INT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('invalid', 'skipped')),
  reason    TEXT NOT NULL,
  raw       TEXT NOT NULL
);
CREATE INDEX payout_batch_errors_batch_idx ON payout_batch_errors (batch_id, id);

-- One row per (tenant, external_ref). Last-write-wins on the CSV's updated_at, but only
-- while the payout is still CREATED; once SETTLED/FAILED it is immutable.
CREATE TABLE payouts (
  id                   BIGSERIAL PRIMARY KEY,
  tenant_id            TEXT NOT NULL REFERENCES tenants(id),
  external_ref         TEXT NOT NULL,
  batch_id             UUID REFERENCES payout_batches(id),
  source_account_id    TEXT NOT NULL REFERENCES accounts(id),
  recipient_account_id TEXT NOT NULL,
  amount_cents         BIGINT NOT NULL CHECK (amount_cents > 0),
  fee_cents            BIGINT,
  status               TEXT NOT NULL DEFAULT 'CREATED' CHECK (status IN ('CREATED', 'SETTLED', 'FAILED')),
  state_version        INT NOT NULL DEFAULT 1,
  failure_reason       TEXT,
  source_updated_at    TIMESTAMPTZ NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  status_changed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, external_ref)
);
CREATE INDEX payouts_tenant_id_idx ON payouts (tenant_id, id DESC);
CREATE INDEX payouts_tenant_status_idx ON payouts (tenant_id, status, id DESC);
CREATE INDEX payouts_batch_created_idx ON payouts (batch_id, id) WHERE status = 'CREATED';
CREATE INDEX payouts_tenant_changed_idx ON payouts (tenant_id, status_changed_at)
  INCLUDE (status, amount_cents, recipient_account_id);

-- Transactional outbox: webhook events are written in the same transaction as the state change.
-- The dispatcher reads this table directly (one claim loop per tenant).
CREATE TABLE webhook_events (
  id             BIGSERIAL PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id),
  payout_id      BIGINT NOT NULL,
  event_type     TEXT NOT NULL,
  state_version  INT NOT NULL,
  payload        JSONB NOT NULL,
  status         TEXT NOT NULL DEFAULT 'PENDING'
                 CHECK (status IN ('PENDING', 'DELIVERED', 'DEAD', 'SUPERSEDED')),
  attempts       INT NOT NULL DEFAULT 0,
  replay_count   INT NOT NULL DEFAULT 0,
  last_error     TEXT,
  last_status_code INT,
  last_latency_ms INT,
  -- When the event is next eligible for a delivery attempt. Claiming an event pushes this
  -- forward by a lease (30s), so a crashed dispatcher's in-flight events simply become due again.
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ
);
CREATE INDEX webhook_events_due_idx ON webhook_events (tenant_id, next_attempt_at, id) WHERE status = 'PENDING';
CREATE INDEX webhook_events_tenant_status_idx ON webhook_events (tenant_id, status, id DESC);
CREATE INDEX webhook_events_payout_idx ON webhook_events (payout_id);
