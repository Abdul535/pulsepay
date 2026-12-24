#!/usr/bin/env node
/**
 * PulsePay verification suite: load, chaos and isolation checks against the running stack.
 * Zero dependencies (Node 20+, Docker). Run from the repo root with the stack up:
 *
 *   node loadtest/suite.mjs                      # everything (~3-4 min)
 *   node loadtest/suite.mjs --only crash         # one step: preflight,k6,crash,webhooks,metrics,verify
 *   node loadtest/suite.mjs --rows 200000 --burst 300
 *
 * The crash step spends real (demo) money from acme's main wallet. To keep your own data untouched,
 * run it against a throwaway stack (a separate compose project on another port):
 *   WEB_PORT=8081 PROM_PORT=9091 GRAFANA_PORT=3002 docker compose -p pulsepay-suite up --build -d
 *   node loadtest/suite.mjs --project pulsepay-suite --port 8081 --prom-port 9091 --grafana-port 3002
 *   docker compose -p pulsepay-suite down -v
 *
 * Steps:
 *   preflight  stack is healthy and every invariant holds before we start
 *   k6         k6/invariants.js: opposing transfers, idempotency races, 100 analytics refreshers and
 *              cross-tenant probes, all at once, then the balance invariants
 *   crash      upload a CSV, SIGKILL the worker mid-ingest and again mid-settlement, then prove:
 *              nothing half-applied while it was dead, every payout settled exactly once, one ledger
 *              debit per settled payout, no duplicate webhook events, row accounting adds up
 *   webhooks   one tenant's endpoint hangs 10s, the other is healthy: the healthy one must drain fast
 *              while the slow one is still backed up
 *   metrics    Prometheus scraped every service, the money metrics read 0 drift, no critical alert fires
 *   verify     the independent invariant checker (src/verify) over the whole database
 *
 * Exits 1 if any check fails.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
  return acc;
}, []));
const PORT = args.port ?? process.env.WEB_PORT ?? '8080';
const BASE = `http://localhost:${PORT}/api`;
const PROM = `http://127.0.0.1:${args['prom-port'] ?? process.env.PROM_PORT ?? '9090'}`;
const GRAFANA = `http://127.0.0.1:${args['grafana-port'] ?? process.env.GRAFANA_PORT ?? '3001'}`;
const PROJECT = args.project ? ['-p', args.project] : [];
const ROWS = Number(args.rows ?? 100_000);
const BURST = Number(args.burst ?? 200);
const ADMIN = 'admin_demo_key';
const ACME = 'pk_acme_demo';
const ALL = ['preflight', 'k6', 'crash', 'webhooks', 'metrics', 'verify'];
const only = args.only ? args.only.split(',') : ALL;
const steps = ALL.filter((s) => only.includes(s) && !(args.skip ?? '').split(',').includes(s));

// ---------------------------------------------------------------- helpers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function expect(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`  ${ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'}  ${name}${detail ? `  \x1b[2m${detail}\x1b[0m` : ''}`);
  return ok;
}
const info = (msg) => console.log(`  \x1b[2m·\x1b[0m ${msg}`);

function run(cmd, cmdArgs, { inherit = false } = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe', maxBuffer: 64 << 20 });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}
const compose = (...a) => run('docker', ['compose', ...PROJECT, ...a]);
/** One SQL query, returning the JSON value of its single cell. Read-only checks, straight from Postgres. */
function sqlJson(query) {
  const r = compose('exec', '-T', 'postgres', 'psql', '-U', 'pulsepay', '-d', 'pulsepay', '-tAc', query);
  if (r.code !== 0) throw new Error(`psql failed: ${r.err}`);
  return JSON.parse(r.out);
}
function verifyInvariants() {
  const r = compose('exec', '-T', 'api', 'node', 'dist/verify/main.js');
  return { ok: r.code === 0, out: r.out };
}
const workerRunning = () => compose('ps', '--status', 'running', '-q', 'worker').out !== '';

async function api(p, { key = ADMIN, tenant, method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${p}`, {
    method,
    headers: { 'x-api-key': key, ...(tenant ? { 'x-tenant-id': tenant } : {}), ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}

async function waitFor(label, fn, { timeoutMs = 120_000, everyMs = 200 } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(everyMs);
  }
  throw new Error(`timed out after ${timeoutMs / 1000}s waiting for: ${label}`);
}

async function promQuery(q) {
  const res = await fetch(`${PROM}/api/v1/query?query=${encodeURIComponent(q)}`);
  const j = await res.json();
  if (j.status !== 'success') throw new Error(`prometheus: ${JSON.stringify(j)}`);
  return j.data.result;
}

// ---------------------------------------------------------------- steps
const STEPS = {
  async preflight() {
    const h = await api('/healthz').catch((e) => ({ status: 0, json: String(e) }));
    expect('api is up', h.status === 200, h.status ? '' : `${BASE} unreachable; start the stack with docker compose up --build`);
    if (h.status !== 200) throw new Error('stack not running');
    expect('worker container is running', workerRunning());
    const v = verifyInvariants();
    expect('all invariants hold before the run', v.ok, v.ok ? '' : `\n${v.out}`);
  },

  async k6() {
    info('docker compose run --rm k6 run /scripts/invariants.js (output below)');
    const r = run('docker', ['compose', ...PROJECT, 'run', '--rm', 'k6', 'run', '--quiet', '/scripts/invariants.js'], { inherit: true });
    // k6 exits 99 when a threshold (failed check, 5xx, latency budget, broken invariant) is crossed.
    expect('k6: every check, threshold and teardown invariant passed', r.code === 0, `exit ${r.code}`);
  },

  async crash() {
    if (!workerRunning()) compose('start', 'worker');
    // Payouts are $1-$1,000 (about $500 on average). If the wallet can't fund them, nearly all would FAIL
    // with insufficient_funds and "no double debit" would be checked against almost nothing.
    const main = (await api('/tenants/acme/accounts', { key: ACME })).json.data.find((a) => a.is_main);
    const needed = ROWS * 50_000;
    if (!expect('acme main wallet can fund the batch', main.balance_cents >= needed,
      `has $${(main.balance_cents / 100).toLocaleString()}, needs ~$${(needed / 100).toLocaleString()}; use a fresh stack (see the header of this file)`)) return;
    const stamp = Date.now();
    const file = path.join(os.tmpdir(), `pulsepay-chaos-${stamp}.csv`);
    run('node', ['scripts/generate-csv.mjs', '--rows', String(ROWS), '--prefix', `chaos${stamp}`, '--seed', String(stamp % 100_000), '--out', file]);
    const form = new FormData();
    form.append('file', await fs.openAsBlob(file), 'chaos.csv');
    const up = await api('/tenants/acme/payout-batches', { key: ACME, method: 'POST', body: form, headers: { 'idempotency-key': `chaos-${stamp}` } });
    fs.rmSync(file, { force: true });
    if (!expect('upload accepted (202)', up.status === 202, `${up.status} ${JSON.stringify(up.json).slice(0, 200)}`)) return;
    const id = up.json.id;
    info(`batch ${id}, ${ROWS.toLocaleString()} rows, trace_id ${up.json.trace_id}`);
    const batch = async () => (await api(`/tenants/acme/payout-batches/${id}`, { key: ACME })).json;

    // Kill the worker (SIGKILL: no shutdown hook, no cleanup) with work committed and work still to do,
    // then check the database while it's dead: nothing may be half-applied.
    const killAndCheck = async (phase, b) => {
      compose('kill', '-s', 'SIGKILL', 'worker');
      info(`SIGKILL worker during ${phase}: ${b.chunks_done}/${b.total_chunks} chunks, ${b.settled_count + b.failed_count} settled/failed`);
      expect(`${phase}: worker is dead`, !workerRunning());
      const v = verifyInvariants();
      expect(`${phase}: invariants hold while the worker is dead`, v.ok, v.ok ? '' : `\n${v.out}`);
      const frozen = await batch();
      expect(`${phase}: batch is left mid-flight, not marked done`, !['COMPLETED', 'FAILED'].includes(frozen.status), frozen.status);
      compose('start', 'worker');
      info('worker restarted; it reclaims its own lease and resumes from the database');
    };

    // 1) Mid-ingest: at least a third of the chunks are committed, and some are not.
    const b1 = await waitFor('ingest one third done', async () => {
      const b = await batch();
      if (b.status === 'SETTLING' || b.status === 'COMPLETED') throw new Error(`ingest finished before we could kill it; rerun with a bigger --rows (now ${ROWS})`);
      return b.status === 'INGESTING' && b.total_chunks && b.chunks_done >= Math.max(1, Math.floor(b.total_chunks / 3)) && b.chunks_done < b.total_chunks ? b : null;
    }, { everyMs: 100 });
    await killAndCheck('mid-ingest', b1);

    // 2) Mid-settlement: between a quarter and three quarters of the payouts are settled.
    const b2 = await waitFor('settlement one quarter done', async () => {
      const b = await batch();
      if (b.status === 'COMPLETED') throw new Error('settlement finished before we could kill it; rerun with a bigger --rows');
      const done = b.settled_count + b.failed_count;
      return b.status === 'SETTLING' && done >= b.ingested_rows * 0.25 && done < b.ingested_rows * 0.75 ? b : null;
    }, { timeoutMs: 300_000, everyMs: 100 });
    await killAndCheck('mid-settlement', b2);

    const t0 = Date.now();
    const done = await waitFor('batch COMPLETED', async () => {
      const b = await batch();
      return ['COMPLETED', 'FAILED'].includes(b.status) ? b : null;
    }, { timeoutMs: 600_000, everyMs: 500 });
    info(`resumed and finished in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    expect('batch COMPLETED after two crashes', done.status === 'COMPLETED', done.failure_reason ?? done.status);
    expect('every CSV row accounted for exactly once (rows = ingested + invalid + skipped)',
      done.rows_processed === ROWS && done.rows_processed === done.ingested_rows + done.error_rows + done.skipped_rows,
      `rows ${done.rows_processed}/${ROWS}: ${done.ingested_rows} ingested + ${done.error_rows} invalid + ${done.skipped_rows} skipped`);

    // Ground truth from Postgres, not from the API's own counters. IN (subquery) rather than a join on a
    // CTE: ledger_entries.txn_ref has no index, and this shape lets Postgres hash the ids once.
    const ids = `SELECT id FROM payouts WHERE batch_id = '${id}'`;
    const q = sqlJson(`
      SELECT json_build_object(
        'attempts', (SELECT attempts FROM payout_batches WHERE id = '${id}'),
        'payouts', (SELECT count(*) FROM payouts WHERE batch_id = '${id}'),
        'created', (SELECT count(*) FROM payouts WHERE batch_id = '${id}' AND status = 'CREATED'),
        'settled', (SELECT count(*) FROM payouts WHERE batch_id = '${id}' AND status = 'SETTLED'),
        'failed', (SELECT count(*) FROM payouts WHERE batch_id = '${id}' AND status = 'FAILED'),
        'chunks_left', (SELECT count(*) FROM payout_batch_chunks WHERE batch_id = '${id}' AND NOT done),
        'debits', (SELECT count(*) FROM ledger_entries WHERE txn_type = 'payout' AND amount_cents < 0
                   AND txn_ref IN (SELECT id::text FROM payouts WHERE batch_id = '${id}')),
        'events', (SELECT count(*) FROM webhook_events WHERE payout_id IN (${ids})),
        'dup_events', (SELECT count(*) FROM (SELECT payout_id, event_type FROM webhook_events WHERE payout_id IN (${ids})
                        GROUP BY 1, 2 HAVING count(*) > 1) d))`);
    expect('the worker really resumed (batch picked up 3 times)', q.attempts >= 3, `attempts=${q.attempts}`);
    expect('no payout left behind (0 CREATED, 0 chunks pending)', q.created === 0 && q.chunks_left === 0, `created=${q.created} chunks_left=${q.chunks_left}`);
    expect('payouts really settled (money moved, not just FAILED)', q.settled >= q.payouts * 0.9, `${q.settled} settled, ${q.failed} failed`);
    expect('batch counters match the payouts table', done.settled_count === q.settled && done.failed_count === q.failed,
      `api ${done.settled_count}/${done.failed_count} vs db ${q.settled}/${q.failed}`);
    expect('exactly one ledger debit per settled payout (no double debit)', q.debits === q.settled, `${q.debits} debits for ${q.settled} settled`);
    expect('exactly one created + one final webhook event per payout (no duplicates)', q.dup_events === 0 && q.events === 2 * q.payouts,
      `${q.events} events for ${q.payouts} payouts, ${q.dup_events} duplicated`);
  },

  async webhooks() {
    const r = await api('/admin/stress/webhooks', { method: 'POST', body: { count: BURST } });
    if (!expect('burst started (slow=globex, healthy=initech)', r.status === 200, JSON.stringify(r.json).slice(0, 200))) return;
    const { slow_tenant: slow, healthy_tenant: healthy, batches } = r.json;
    const healthyBatch = batches.find((b) => b.tenant === healthy).batch_id;
    const t0 = Date.now();
    const pending = async (t) => (await api(`/tenants/${t}/webhooks/events?status=PENDING&limit=1`, { tenant: t })).json.data.length > 0;
    info(`${BURST} payouts per tenant -> ${BURST * 2} webhook events each; ${slow} answers after 10s`);

    try {
      await waitFor(`${healthy} drained`, async () => {
        const b = (await api(`/tenants/${healthy}/payout-batches/${healthyBatch}`, { tenant: healthy })).json;
        return b.status === 'COMPLETED' && !(await pending(healthy));
      }, { timeoutMs: 90_000, everyMs: 250 });
      const drainS = (Date.now() - t0) / 1000;
      const slowBacklog = await pending(slow);
      const hs = (await api(`/tenants/${healthy}/webhooks/stats`, { tenant: healthy })).json;
      expect(`${healthy} delivered all ${BURST * 2} events quickly`, drainS < 60, `${drainS.toFixed(1)}s`);
      expect(`${slow} was still backed up at that moment (so the test really overlapped them)`, slowBacklog);
      expect(`${healthy} p95 latency stayed low while ${slow} hung`, hs.latency_ms.p95 !== null && hs.latency_ms.p95 < 1000, `p95=${hs.latency_ms.p95}ms over ${hs.latency_ms.samples} samples`);

      // The slow tenant's first answers arrive after 10s; wait for some so the contrast is on record.
      const ss = await waitFor(`${slow} latency samples`, async () => {
        const s = (await api(`/tenants/${slow}/webhooks/stats`, { tenant: slow })).json;
        return s.latency_ms.samples >= 16 ? s : null;
      }, { timeoutMs: 40_000, everyMs: 1000 }).catch(() => null);
      if (ss) info(`${slow} p95=${ss.latency_ms.p95}ms (the 10s mock delay), ${healthy} p95=${hs.latency_ms.p95}ms`);
    } finally {
      // Let the slow tenant's backlog drain in the background (requests already in flight still take 10s).
      await api(`/tenants/${slow}/mock-webhook/mode`, { tenant: slow, method: 'PUT', body: { mode: 'ok' } });
      info(`${slow} switched back to 200 OK; its backlog drains on its own`);
    }
  },

  async metrics() {
    // Ask Prometheus for its live target list rather than querying `up`: after a restart or a config change,
    // `up` keeps returning removed targets for up to 5 minutes. A just-restarted worker is back within a scrape or two.
    const targets = async () => (await (await fetch(`${PROM}/api/v1/targets?state=active`)).json()).data.activeTargets
      .filter((t) => t.labels.job === 'pulsepay');
    const allUp = (ts) => ts.length >= 4 && ts.every((t) => t.health === 'up');
    const up = await waitFor('all targets up', async () => { const ts = await targets(); return allUp(ts) ? ts : null; },
      { timeoutMs: 30_000, everyMs: 1000 }).catch(targets);
    expect('Prometheus scrapes api, worker, dispatcher and mock-receiver', allUp(up),
      up.map((t) => `${t.labels.instance}=${t.health}`).join(' '));
    const drift = await promQuery('pulsepay_system_balance_drift_cents');
    const neg = await promQuery('pulsepay_negative_balance_accounts');
    expect('metric: system balance drift is 0', drift.length > 0 && drift.every((x) => x.value[1] === '0'), drift.map((x) => x.value[1]).join(','));
    expect('metric: no negative balances', neg.length > 0 && neg.every((x) => x.value[1] === '0'));
    const delivered = await promQuery('sum by (tenant) (pulsepay_webhook_deliveries_total{outcome="delivered"})');
    info(`webhooks delivered since dispatcher start: ${delivered.map((x) => `${x.metric.tenant}=${x.value[1]}`).join(' ') || 'none'}`);
    if (steps.includes('crash')) {
      const resumed = await promQuery('sum(pulsepay_batch_runs_total{result="resumed"})');
      expect('metric: worker reported resuming the crashed batch', Number(resumed[0]?.value[1] ?? 0) >= 1, `resumed=${resumed[0]?.value[1] ?? 0}`);
    }
    const alerts = (await (await fetch(`${PROM}/api/v1/alerts`)).json()).data.alerts;
    const critical = alerts.filter((a) => a.state === 'firing' && a.labels.severity === 'critical');
    expect('no critical alert firing', critical.length === 0, critical.map((a) => a.labels.alertname).join(', '));
    const warnings = alerts.filter((a) => a.state === 'firing').map((a) => `${a.labels.alertname}${a.labels.tenant ? `(${a.labels.tenant})` : ''}`);
    if (warnings.length) info(`warnings firing (expected after chaos/slow-tenant tests): ${warnings.join(', ')}`);
    const dash = await fetch(`${GRAFANA}/api/dashboards/uid/pulsepay`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    expect('Grafana serves the provisioned PulsePay dashboard', !!dash, `${GRAFANA}/d/pulsepay`);
  },

  async verify() {
    const v = verifyInvariants();
    console.log(v.out.split('\n').map((l) => `    ${l}`).join('\n'));
    expect('independent invariant checker passes on the whole database', v.ok);
  },
};

// ---------------------------------------------------------------- main
const t0 = Date.now();
for (const s of steps) {
  console.log(`\n\x1b[1m▸ ${s}\x1b[0m`);
  try {
    await STEPS[s]();
  } catch (err) {
    expect(`${s} finished without errors`, false, err.message);
    if (s === 'preflight') break;
  } finally {
    // A crash step that died halfway must not leave the worker down for the next steps.
    if (s === 'crash' && !workerRunning()) compose('start', 'worker');
  }
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length ? '\x1b[31m' : '\x1b[32m'}${results.length - failed.length}/${results.length} checks passed\x1b[0m in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
for (const f of failed) console.log(`  \x1b[31m✗\x1b[0m ${f.name}`);
process.exit(failed.length ? 1 : 0);
