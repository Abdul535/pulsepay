# PulsePay — Architecture

`docker compose up --build` starts `api` (Fastify), `worker` (batches), `dispatcher` (webhooks), `mock-receiver`, `web` (React + nginx), Postgres, Redis, Prometheus/Grafana and a one-shot `migrate`. Ingestion, delivery and the API each run in their own 256MB / 0.5 CPU container, so none can starve another. DB pools use 18 of Postgres's 25 connections. **Postgres is the source of truth for money; Redis only caches.**

## 1. Key design decisions
| Requirement | Decision |
|---|---|
| Never negative, total consistent | Integer cents and `CHECK (balance_cents >= 0)`. Double-entry ledger. Accounts are locked `FOR UPDATE` **in account-id order**, so opposing transfers queue instead of deadlocking. |
| 1% fee | Integer half-up rounding. Credited to `platform_fee_escrow` in the same transaction as the debit. |
| Idempotency-Key | The key row is the **first insert of the business transaction**. A duplicate waits on the unique index, then replays the stored response. A different payload hash returns `409`. A crash rolls back key and effect together. |
| 500k-row CSV | Streamed to disk, `202` returned. The worker processes byte-offset chunks: **ingest** 5k rows per transaction, then **settle** 2k per transaction with bulk `unnest` writes. Memory stays flat. |
| Invalid rows | Stored with a reason and never fail the batch. Streamed back as an error CSV. |
| Stale re-upload | `ON CONFLICT … WHERE status='CREATED' AND EXCLUDED.updated_at > payouts.updated_at`. Settled and failed payouts are immutable. Rejected rows go to the error report. |
| Signed webhooks | **Transactional outbox**: the event commits with the state change. Signed with HMAC-SHA256 (`t=…,v1=…`). |
| Slow tenant isolation | **Per-tenant bulkheads**: own claim loop (`SKIP LOCKED`), 16 in-flight slots, own HTTP pool, no DB connection held during HTTP. With one tenant at 10s delay, others stayed at p95 < 50ms. |
| Retry / DEAD / replay | Backoff 1s→60s. After 6 attempts the event is `DEAD`, visible in the UI and replayable. |
| Retries vs newer state | Events carry `state_version`. A retry for a payout that has moved on is `SUPERSEDED` and never sent. |
| Paging during ingestion | Keyset on `id DESC`, with `as_of` pinned in the cursor, so no skips or duplicates. |
| 100+ analytics refreshes | Single-flight, plus a Redis stale-while-revalidate cache, plus a `SET NX` recompute lock: **at most 1 DB query**. |

## 2. If the worker is force-killed mid-job
1. **Nothing half-applied.** Each chunk is one transaction, so the open one rolls back.
2. **Job not lost.** The batch holds a **lease** renewed every 5s. The restarted worker (stable `WORKER_ID`) reclaims it at once, and any other worker takes over after 15s.
3. **Nothing runs twice.** Done chunks are skipped. Settlement only touches payouts still `CREATED`, re-checked under `FOR UPDATE`, so even a zombie worker can't double-debit. Only the uncommitted unit is redone.
4. **Webhooks** are at-least-once from the outbox. Receivers dedupe on `X-PulsePay-Event-Id`.

Proven by `loadtest/suite.mjs`: two SIGKILLs on a 500k batch (one mid-ingest, one mid-settle), then one debit per settled payout, zero duplicate events and total = genesis.

## 3. What breaks first at 100× scale
1. **`platform_fee_escrow` hot row.** Every settlement locks it. Fix: shard it, or roll fees up from the ledger asynchronously.
2. **25 Postgres connections.** Pools saturate before CPU does. Fix: PgBouncer, plus read replicas for explorer and analytics.
3. **One source wallet per tenant** serialises that tenant's settlement. Fix: settlement shards or pre-reserved balances.
4. **Outbox growth** (about 1M rows per 500k batch). Fix: partition and archive `webhook_events`, and fan out via NATS JetStream.
5. **Analytics scans 24h of payouts.** Fix: hourly rollups written during settlement.

## Trade-offs and next steps
- Recipients are internal wallets, so the total is provably constant. Real payouts would exit via a sink account. Auth is static API keys, and the UI polls instead of using SSE.
- Drizzle handles ordinary queries. Bulk paths use `sql` + `unnest`, 6.5× faster than the builder ([benchmark](docs/benchmark.md)).
- **Bonuses:** a verification suite (k6 invariants, crash recovery, tenant isolation) and observability (JSON logs, Prometheus alerts, Grafana, trace ids from upload to webhook `traceparent`).
- **Next:** Temporal would replace only `worker/batch-runner.ts`, since its steps are already idempotent.
