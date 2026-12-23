# PulsePay

Multi-tenant bulk payout and webhook platform. Node.js (TypeScript) · PostgreSQL · Redis · React.

```bash
docker compose up --build
```

- Dashboard: http://localhost:8080
- API: http://localhost:8080/api (only one host port is published, to avoid clashes; set `WEB_PORT` to change it)

Design notes: [ARCHITECTURE.md](ARCHITECTURE.md).

## Try it

```bash
# 1. Generate a 500k-row CSV (duplicates, stale timestamps, malformed rows, frozen recipients)
node scripts/generate-csv.mjs                      # -> payouts-500k.csv
node scripts/generate-csv.mjs --stale --out stale.csv   # same refs, 1 year older: re-upload must change nothing

# 2. Upload it in the dashboard (Batches tab), or:
curl -X POST localhost:8080/api/tenants/acme/payout-batches \
  -H 'x-api-key: pk_acme_demo' -H 'idempotency-key: my-upload-1' -F file=@payouts-500k.csv

# 3. Check every money invariant (safe to run mid-batch)
docker compose exec api node dist/verify/main.js

# 4. Crash recovery: kill the worker mid-batch, restart, verify
docker kill pulsepay-worker-1 && docker start pulsepay-worker-1
```

Unit tests: `cd backend && npm ci && npm test`.

## Demo credentials (seeded)

| Tenant | API key | Main wallet | Notes |
|---|---|---|---|
| acme | `pk_acme_demo` | `acct_acme_main` ($1B) | also owns `acct_alice`, `acct_bob` (used by the transfer stress test) |
| globex | `pk_globex_demo` | `acct_globex_main` | the "slow" tenant in the webhook burst |
| initech | `pk_initech_demo` | `acct_initech_main` | the "healthy" tenant in the webhook burst |
| admin | `admin_demo_key` | – | dashboard key; acts as any tenant via `X-Tenant-Id` |

`acct_r_frozen_1..3` are frozen recipients: payouts to them FAIL, so the failure rate has data.

A CSV recipient id is looked up only inside the uploading tenant. If the tenant already owns a wallet with that id, the payout goes there. Otherwise it goes to an auto-created wallet `<tenant>:<id>`, for example `acme:acct_r_000123`. A tenant can't pay into, pre-claim, or learn anything about another tenant's wallets, even when the ids match.

**Demo shortcuts (not for production):**
- The dashboard has no login. It ships `admin_demo_key` to the browser and acts as each tenant through `X-Tenant-Id`. A real deployment would use operator login with a server-side session.
- Error-report downloads accept `?api_key=` in the URL so the browser can follow a plain link, which means the key can show up in access logs. In production, use a short-lived signed URL instead.
- The mock webhook receiver is served from the public API, without auth, so you can watch it work. It would not be deployed in production.

## API

| Method & path | |
|---|---|
| `POST /transfers` | `{from_account_id, to_account_id, amount_cents}` · `Idempotency-Key` required · both accounts must belong to the caller; any other account gets the same 404 as a missing one |
| `POST /tenants/:id/payout-batches` | multipart `file` · `Idempotency-Key` required |
| `GET /tenants/:id/payout-batches[/:bid]` | progress: rows, invalid, skipped, settled, failed, rows/s |
| `GET /tenants/:id/payout-batches/:bid/errors.csv` | streamed error report |
| `GET /tenants/:id/payouts?limit=&cursor=&status=` | keyset pagination (`next_cursor`, `as_of_id`) |
| `GET /tenants/:id/analytics` | 24h volume, failure rate, top 10 recipients |
| `GET /tenants/:id/webhooks/stats` · `GET …/webhooks/events?status=DEAD` | delivery latency and events |
| `POST /tenants/:id/webhooks/events/:eid/replay` · `POST …/webhooks/replay-dead` | manual replay |
| `PUT /tenants/:id/mock-webhook/mode` | `{"mode": "ok" \| "error" \| "delay"}` |
| `POST /mock-webhook/:tenantId` | built-in mock receiver (verifies the HMAC signature) |
| `GET /system/balance` | live Total System Balance vs. genesis |
| `POST /admin/stress/{transfers,analytics,webhooks}` | the three stress buttons |

Webhooks are signed `X-PulsePay-Signature: t=<unix>,v1=HMAC_SHA256(secret, "<t>.<body>")`, with `X-PulsePay-Event-Id` for dedupe and `state_version` in the payload for ordering.

## Raw SQL vs Drizzle

The code uses Drizzle's builder for ordinary queries and `sql` + `unnest` for bulk writes. To see why, run `docker compose exec api node dist/bench/main.js`; the results are in [docs/benchmark.md](docs/benchmark.md).

## Layout

```
backend/
  migrations/        schema + seed
  src/domain/        transfers, payouts (ingest/settle), analytics, explorer, webhooks
  src/worker/        batch-runner (leases), dispatcher (per-tenant lanes)
  src/api/           routes, auth, stress endpoints
  src/mock-receiver/ mock webhook endpoint
  src/schema.ts      Drizzle table definitions (SQL migrations stay the source of truth)
  src/bench/         raw pg vs Drizzle benchmark (docs/benchmark.md)
  src/verify/        invariant checker (raw pg on purpose)
frontend/            React dashboard
scripts/             CSV generator
```
