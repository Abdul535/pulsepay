# Verification suite

Repeatable load, chaos and isolation checks against a running stack. Needs only Node 20+ and Docker (k6 runs in a container).

```bash
node loadtest/suite.mjs                  # all steps, ~2 min on a fresh stack
node loadtest/suite.mjs --only crash     # one step
```

The crash step spends demo money from acme's main wallet (about $50M per 100k-row run). To keep your own data untouched, use a throwaway stack:

```bash
WEB_PORT=8081 PROM_PORT=9091 GRAFANA_PORT=3002 docker compose -p pulsepay-suite up --build -d
node loadtest/suite.mjs --project pulsepay-suite --port 8081 --prom-port 9091 --grafana-port 3002
docker compose -p pulsepay-suite down -v
```

| Step | What it proves |
|---|---|
| `preflight` | Stack is healthy, and `verify` passes before we touch anything. |
| `k6` | [`k6/invariants.js`](k6/invariants.js) runs four scenarios at once: 50 VUs of opposing alice↔bob transfers, 5-way idempotency races (one execution, four replays, then 409 on a different body), 100 VUs refreshing analytics every second, and globex's key probing acme's routes and wallets (403, or a 404 identical to a missing wallet). Teardown checks that alice+bob is unchanged, nothing is negative, and total == genesis. Any 5xx, failed check or blown p95 budget fails the run. |
| `crash` | Uploads a 100k-row CSV and SIGKILLs the worker once mid-ingest and once mid-settlement. While the worker is dead, `verify` must pass and the batch must not be marked done. After it resumes, Postgres must show: every row accounted for, 0 payouts left `CREATED`, ≥90% settled, **one ledger debit per settled payout**, **exactly one created + one final webhook per payout**, and batch counters equal to the payouts table. |
| `webhooks` | globex's endpoint hangs 10s and initech's is healthy. initech must drain its 400 events quickly with low p95 while globex is still backed up. |
| `metrics` | Prometheus scrapes all 4 services, the money gauges read 0, the resumed batch shows up in `pulsepay_batch_runs_total`, no critical alert fires, and Grafana serves the dashboard. |
| `verify` | The independent invariant checker (`backend/src/verify`) over the whole database. |

Watch it live at http://127.0.0.1:3001 (Grafana) while the suite runs: the services-up tile dips during the SIGKILLs, and the webhook latency panel shows the slow and healthy tenants side by side.

The suite exits 1 if any check fails. Options: `--rows` (crash batch size, default 100000), `--burst` (payouts per tenant in the webhook step, default 200).

k6 on its own: `docker compose run --rm k6 run /scripts/invariants.js`, or `k6 run -e BASE_URL=http://localhost:8080/api loadtest/k6/invariants.js` if you have k6 installed.
