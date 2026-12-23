# Raw `pg` vs Drizzle ORM

PulsePay uses Drizzle as a **hybrid**: the query builder for ordinary queries, and Drizzle's `sql` template with `unnest` arrays for the bulk hot paths (ingest upsert, ledger insert, outbox insert, claim CTEs). This page explains why, with measurements.

Reproduce: `docker compose exec api node dist/bench/main.js`
- Code: `backend/src/bench/{raw,drizzle,main}.ts`
- Runs inside the api container (0.5 CPU / 256 MB).
- Dataset: 950k acme payouts; Node 22; drizzle-orm 0.38.3.
- Method: write cases run in `BEGIN … ROLLBACK`. Each case is warmed up, then run in ABBA order to cancel drift.
- `cpu` is Node process CPU per operation, so it measures ORM overhead and excludes Postgres time.

| Case | Variant | p50 | p95 | ops/s | Node CPU/op |
|---|---|---:|---:|---:|---:|
| Point lookup (tenant by API key) | raw pg | 0.10 ms | 0.15 ms | 5,598 | 0.10 ms |
| | Drizzle builder | 0.13 ms | 0.22 ms | 3,029 | 0.16 ms |
| Explorer page (50 rows, deep keyset) | raw pg | 0.25 ms | 0.45 ms | 2,323 | 0.20 ms |
| | Drizzle builder | 0.34 ms | 0.58 ms | 1,232 | 0.41 ms |
| Analytics (24h aggregate, 475k rows) | raw pg | 71.1 ms | 75.0 ms | 14.2 | 0.50 ms |
| | Drizzle builder | 68.3 ms | 76.0 ms | 14.4 | 0.69 ms |
| Transfer transaction (7 statements) | raw pg | 0.76 ms | 1.13 ms | 940 | 0.51 ms |
| | Drizzle builder | 1.09 ms | 1.68 ms | 490 | 1.01 ms |
| **Bulk upsert 5,000 payouts** | raw pg (unnest) | 91.6 ms | 99.6 ms | 10.9 | 13.8 ms |
| | **Drizzle builder (VALUES)** | **605 ms** | **712 ms** | **1.6** | **278 ms** |
| | Drizzle `sql` (unnest) | 92.3 ms | 113.9 ms | 10.4 | 13.6 ms |
| **Bulk insert 6,000 ledger rows** | raw pg (unnest) | 49.5 ms | 51.5 ms | 20.3 | 6.5 ms |
| | **Drizzle builder (VALUES)** | **316 ms** | **389 ms** | **3.1** | **160 ms** |
| | Drizzle `sql` (unnest) | 50.0 ms | 59.2 ms | 19.6 | 6.5 ms |

## What it means

1. **Small queries cost about 0.1–0.5 ms more with Drizzle.** That is Drizzle building the SQL string and mapping rows. Next to network and lock time it doesn't matter: a transfer takes 1.1 ms instead of 0.8 ms.
2. **Big queries don't notice Drizzle.** In analytics, Postgres does the work (70 ms) and both variants tie.
3. **Bulk writes through the builder are about 6.5× slower and use about 20× more CPU.**
   - `db.insert().values([...5000 rows])` makes one bind parameter per cell, so 5,000 × 9 = 45k parameters, and Drizzle builds and escapes each one in JS.
   - `unnest` sends one parameter per column instead, so 9 arrays, and Postgres expands them.
   - On a 0.5-CPU worker, 278 ms of CPU per chunk would make the 500k ingest about 6× slower. It also pushes the builder close to Postgres's 65,535-parameter limit: one more column, or a bigger chunk, and the query fails.
4. **Drizzle `sql` + unnest is exactly as fast as raw**, and it keeps type-safe column references, the schema file and one connection pool.

**Decision:** use the builder everywhere it is readable, and drop to `sql` + `unnest` for statements that touch thousands of rows. The invariant checker (`src/verify`) and the migrator stay on raw `pg` on purpose, so the auditor shares no code with the system it audits.

## Regression after the switch (same limits)

- **500k-row CSV with the worker SIGKILLed mid-ingest:** resumed on attempt 2 and completed in 121 s, about 15 s of which was waiting for the lease to expire.
  - 484,783 accepted + 7,444 invalid + 7,773 skipped = 500,000.
  - 470,466 settled, 4,795 failed.
- **Verify:** 7/7 invariants pass. Total balance equals genesis; escrow (705,813,024) equals the sum of fees.
- **Stress transfers:** 42 × 201 and 8 × 422. Invariants hold, the idempotent replay executed once, and the conflicting payload returned 409.
- **Analytics stress:** 100 concurrent refreshes caused 1 DB query.
- **Webhook burst:** initech delivered 200/200 with p95 47 ms while globex ran in 10 s delay mode with 16 in flight.
