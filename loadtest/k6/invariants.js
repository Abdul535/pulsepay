/**
 * k6 load test that checks PulsePay's invariants while it's under load. Four scenarios run at the same time:
 *
 *   opposing_transfers  50 VUs sending alice->bob and bob->alice transfers (deadlock bait, overdraft bait)
 *   idempotency         5 concurrent copies of one request -> one execution; a different body -> 409
 *   analytics_refresh   100 VUs refreshing the dashboard analytics once a second
 *   tenant_isolation    globex's key poking at acme's data and wallets
 *
 * teardown() then checks the money: alice+bob unchanged, nothing negative, system total == genesis.
 * Any failed check, any 5xx or a blown latency budget fails the run (non-zero exit).
 *
 *   docker compose run --rm k6 run /scripts/invariants.js         # no install needed
 *   k6 run -e BASE_URL=http://localhost:8080/api loadtest/k6/invariants.js
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:8080/api';
const DURATION = __ENV.DURATION || '20s';
const ACME = 'pk_acme_demo';
const GLOBEX = 'pk_globex_demo';
const ADMIN = 'admin_demo_key';
const A = 'acct_alice';
const B = 'acct_bob';

// Any 5xx is a bug: business errors (insufficient funds, 409, 403) must be 4xx.
const serverErrors = new Counter('server_errors');
// Broken invariants found in teardown. Counted separately so the summary says exactly what broke.
const invariantViolations = new Counter('invariant_violations');

export const options = {
  scenarios: {
    opposing_transfers: { executor: 'constant-vus', vus: 50, duration: DURATION, exec: 'opposingTransfers' },
    idempotency: { executor: 'constant-vus', vus: 5, duration: DURATION, exec: 'idempotency' },
    analytics_refresh: { executor: 'constant-vus', vus: 100, duration: DURATION, exec: 'analyticsRefresh' },
    tenant_isolation: { executor: 'shared-iterations', vus: 2, iterations: 20, exec: 'tenantIsolation' },
  },
  thresholds: {
    checks: ['rate==1'],
    server_errors: ['count==0'],
    invariant_violations: ['count==0'],
    // Budgets for a 0.5-CPU API with every scenario running at once.
    'http_req_duration{scenario:analytics_refresh}': ['p(95)<500'],
    'http_req_duration{scenario:opposing_transfers}': ['p(95)<1000'],
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'max'],
};

const headers = (key, extra = {}) => ({ 'x-api-key': key, 'content-type': 'application/json', ...extra });
const uuid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${__VU}-${__ITER}`;

function track(res) {
  if (res.status >= 500 || res.status === 0) serverErrors.add(1, { url: res.request.url, status: String(res.status) });
  return res;
}

function balances() {
  const res = http.get(`${BASE}/tenants/acme/accounts`, { headers: headers(ACME) });
  const rows = res.json('data') || [];
  const by = Object.fromEntries(rows.map((r) => [r.id, r.balance_cents]));
  return { a: by[A], b: by[B] };
}

function systemBalance() {
  return http.get(`${BASE}/system/balance`, { headers: headers(ADMIN) }).json();
}

export function setup() {
  const bal = balances();
  if (bal.a === undefined || bal.b === undefined) throw new Error(`seed wallets ${A}/${B} not found under acme`);
  const sys = systemBalance();
  if (!sys.consistent) throw new Error(`system already inconsistent before the test: ${JSON.stringify(sys)}`);
  return { bal, sys };
}

/** Half the VUs push A->B, half B->A, with amounts big enough that some MUST be refused. */
export function opposingTransfers(data) {
  const [from, to] = __VU % 2 === 0 ? [A, B] : [B, A];
  const base = Math.max(2, Math.min(data.bal.a, data.bal.b));
  const amount = Math.max(1, Math.floor(base * (0.1 + Math.random() * 0.7)));
  const res = track(http.post(`${BASE}/transfers`, JSON.stringify({ from_account_id: from, to_account_id: to, amount_cents: amount }), {
    headers: headers(ACME, { 'idempotency-key': uuid() }),
    tags: { name: 'POST /transfers' },
  }));
  check(res, {
    'transfer: 201 or insufficient_funds': (r) => r.status === 201 || (r.status === 422 && r.json('error.code') === 'insufficient_funds'),
  });
}

/** Same key + same body, fired 5 at once: one transfer happens, the others replay it. Then a different body gets 409. */
export function idempotency() {
  const key = uuid();
  const body = JSON.stringify({ from_account_id: A, to_account_id: B, amount_cents: 1 });
  const params = { headers: headers(ACME, { 'idempotency-key': key }), tags: { name: 'POST /transfers (idempotent)' } };
  const dupes = http.batch(Array.from({ length: 5 }, () => ['POST', `${BASE}/transfers`, body, params])).map(track);
  const statuses = new Set(dupes.map((r) => r.status));
  const ids = new Set(dupes.filter((r) => r.status === 201).map((r) => r.json('id')));
  const replays = dupes.filter((r) => r.headers['Idempotent-Replayed'] === 'true').length;
  check(dupes, {
    'idempotency: every copy got the same status': () => statuses.size === 1,
    // 1 cent can only be refused if alice is exactly empty; then all 5 share that one stored 422.
    'idempotency: one transfer id across all copies': () => ids.size <= 1 && (ids.size === 1 || statuses.has(422)),
    'idempotency: exactly one copy executed, four replayed': () => replays === 4,
  });
  const conflict = track(http.post(`${BASE}/transfers`, JSON.stringify({ from_account_id: A, to_account_id: B, amount_cents: 2 }), params));
  check(conflict, { 'idempotency: same key, different body -> 409': (r) => r.status === 409 });
  sleep(0.2);
}

/** "100 users with the dashboard open": each refreshes analytics about once a second. */
export function analyticsRefresh() {
  const res = track(http.get(`${BASE}/tenants/acme/analytics`, { headers: headers(ACME), tags: { name: 'GET /analytics' } }));
  check(res, { 'analytics: 200 with a cache source': (r) => r.status === 200 && !!r.json('cache.source') });
  sleep(1);
}

/** globex must not be able to read, move or even detect acme's data. */
export function tenantIsolation() {
  const g = headers(GLOBEX);
  const forbidden = (path, method = 'GET', body = null) =>
    track(http.request(method, `${BASE}${path}`, body, { headers: g, tags: { name: `isolation ${method} ${path}` } }));

  for (const [method, path, body] of [
    ['GET', '/tenants/acme/payouts', null],
    ['GET', '/tenants/acme/analytics', null],
    ['GET', '/tenants/acme/accounts', null],
    ['GET', '/tenants/acme/payout-batches', null],
    ['GET', '/tenants/acme/webhooks/events', null],
    ['POST', '/tenants/acme/webhooks/replay-dead', '{}'],
    ['PUT', '/tenants/acme/mock-webhook/mode', JSON.stringify({ mode: 'error' })],
  ]) {
    const r = forbidden(path, method, body);
    check(r, { [`isolation: ${method} ${path} -> 403`]: (x) => x.status === 403 });
  }
  // Operator-only routes.
  check(forbidden('/system/balance'), { 'isolation: /system/balance needs admin': (r) => r.status === 403 });
  check(forbidden('/admin/stress/transfers', 'POST', '{}'), { 'isolation: stress endpoints need admin': (r) => r.status === 403 });

  // Moving acme's money with globex's key must look exactly like a missing account (no existence oracle).
  const transfer = (from, to) => track(http.post(`${BASE}/transfers`, JSON.stringify({ from_account_id: from, to_account_id: to, amount_cents: 1 }), {
    headers: headers(GLOBEX, { 'idempotency-key': uuid() }), tags: { name: 'isolation POST /transfers' },
  }));
  const steal = transfer(A, 'acct_globex_main');
  const pay = transfer('acct_globex_main', A);
  const ghost = transfer('acct_does_not_exist', 'acct_globex_main');
  check(steal, { 'isolation: debiting another tenant\'s wallet -> 404': (r) => r.status === 404 });
  check(pay, { 'isolation: crediting another tenant\'s wallet -> 404': (r) => r.status === 404 });
  check([steal, ghost], { 'isolation: foreign wallet == missing wallet': () => steal.status === ghost.status && steal.json('error.code') === ghost.json('error.code') });

  check(track(http.get(`${BASE}/tenants/acme/payouts`, { headers: headers('pk_not_a_real_key') })), { 'auth: unknown key -> 401': (r) => r.status === 401 });
}

export function teardown(data) {
  const after = balances();
  const sys = systemBalance();
  const rules = {
    'invariant: alice + bob unchanged (money only moved between them)': data.bal.a + data.bal.b === after.a + after.b,
    'invariant: no negative balances': after.a >= 0 && after.b >= 0 && sys.negative_accounts === 0,
    'invariant: system total == genesis': sys.consistent === true && sys.total_cents === data.sys.total_cents,
  };
  for (const [name, ok] of Object.entries(rules)) {
    check(null, { [name]: () => ok });
    if (!ok) invariantViolations.add(1, { invariant: name });
  }
  console.log(`balances before ${JSON.stringify(data.bal)} after ${JSON.stringify(after)}; system ${sys.total_cents} (expected ${sys.expected_cents})`);
}
