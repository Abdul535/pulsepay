# PulsePay — Architecture

**Services** (`docker compose up --build`): `api` (Fastify), `worker` (batches), `dispatcher` (webhooks), `mock-receiver`, `web` (React + nginx), Postgres, Redis, Prometheus + Grafana, a one-shot `migrate`. Worker, dispatcher and mock-receiver are one image in separate containers, so a webhook storm can't starve ingestion or the API. Connection budget: 6+5+5+2 = 18 of 25.

## Key design decisions
- **Money correctness lives in Postgres.** Integer cents, `CHECK (balance_cents >= 0)`, double-entry `ledger_entries` that sum to zero per transaction. Every money path locks accounts `FOR UPDATE` **sorted by account id**, so opposing transfers queue instead of deadlocking.
- **Idempotency in the same transaction.** The `Idempotency-Key` row is the first insert. A concurrent duplicate waits on the unique index, then replays the stored response; a different payload hash returns `409`. A crash rolls back the key and the effect together.
- **Batches are chunked, and each chunk is atomic.** The upload streams to a shared volume and the API returns `202`. The worker splits the file into byte-offset chunks, **ingests** 5k rows per transaction (validate, upsert as `CREATED`, store bad rows, write outbox events, mark the chunk done), then **settles** 2k payouts per transaction (debit source, credit `amount − 1%` to the recipient, fee to `platform_fee_escrow`, ledger and outbox rows).
- **Stale data can't win.** `ON CONFLICT DO UPDATE … WHERE status='CREATED' AND EXCLUDED.updated_at > payouts.updated_at`. SETTLED/FAILED payouts are immutable. Every rejected row lands in the downloadable error CSV with a reason.
- **Transactional outbox + per-tenant bulkheads.** Webhook events commit with the state change. The dispatcher runs one claim loop per tenant (`SKIP LOCKED`, 16 in flight, its own HTTP pool, no DB connection held during HTTP), so a 10s-slow tenant only fills its own lane. Retries back off 1s→60s; after 6 attempts an event is `DEAD` and replayable. Events carry `state_version`: a retry whose payout has moved on is `SUPERSEDED`, never sent.
- **Reads.** Keyset pagination on `id DESC` with `as_of` pinned in the cursor, so rows ingested mid-browse never cause skips or duplicates. Analytics uses in-process single-flight, a Redis stale-while-revalidate cache and a `SET NX` recompute lock: **1 DB query for 100 concurrent refreshes**.

## If the worker is force-killed mid-job
Postgres rolls back the open chunk transaction, so nothing is half-applied. The batch row holds a **lease** renewed every 5s. The restarted worker (stable `WORKER_ID`) reclaims it at once, and any other worker would take over after 15s. It skips done chunks and payouts no longer `CREATED`, and redoes only the uncommitted unit. `loadtest/suite.mjs` proves it: two SIGKILLs (mid-ingest, mid-settlement), then exactly one debit per settled payout, zero duplicate events, total = genesis. Webhooks are at-least-once; receivers dedupe on `X-PulsePay-Event-Id`.

## What breaks first at 100× scale
1. **The `platform_fee_escrow` hot row.** Every settlement locks it. Fix: shard it, or roll fees up from the ledger asynchronously.
2. **25 Postgres connections.** Pools saturate before CPU. Fix: PgBouncer and read replicas for explorer and analytics.
3. **Outbox growth.** 1M events per 500k batch. Fix: partition `webhook_events`, archive delivered rows, fan out via a broker.
4. **One source wallet per tenant** serialises settlement. Fix: settlement shards or pre-reserved balances.
5. **Analytics scans 24h of payouts.** Fix: hourly rollups maintained in the settlement transaction.

## Trade-offs and next steps
- Drizzle for ordinary queries; bulk writes use its `sql` template with `unnest` (6.5× faster than the builder, see [docs/benchmark.md](docs/benchmark.md)). `verify` uses raw `pg` so the auditor shares no code with what it audits.
- Recipients are PulsePay wallets so the system total is provably constant; real payouts would leave via a sink account. Auth is static API keys. The UI polls instead of using SSE.
- **Bonuses done:** a verification suite (k6 invariants under load, crash recovery, tenant isolation) and observability (JSON logs, Prometheus with alerts, a provisioned Grafana dashboard, W3C trace ids from upload to worker to webhook `traceparent`). Traces are log-correlated, not full OTel spans, to fit the 256MB budget.
- **Next:** Temporal would replace only `worker/batch-runner.ts` (its steps are already idempotent). NATS JetStream would sit between the outbox and the per-tenant consumers.
