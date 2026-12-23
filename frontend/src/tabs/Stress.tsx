import { useState } from 'react';
import { api } from '../api';

const TESTS = [
  { id: 'transfers', title: '50 concurrent opposing transfers', body: 'acct_alice ⇄ acct_bob at the same time, plus an idempotency replay and conflict check.' },
  { id: 'analytics', title: '100 simultaneous analytics refreshes', body: 'Clears the cache, then fires 100 parallel GET /analytics. Shows how many reached Postgres.' },
  { id: 'webhooks', title: 'Webhook burst: slow + healthy tenant', body: 'Sets globex to 10s delay and initech to 200, then creates 100 payouts for each (200 events each). Watch the Webhooks tab.' },
] as const;

export function StressTab() {
  const [results, setResults] = useState<Record<string, any>>({});
  const [running, setRunning] = useState<string | null>(null);
  async function run(id: string) {
    setRunning(id);
    try {
      const r = await api(`/admin/stress/${id}`, { method: 'POST', body: {} });
      setResults((s) => ({ ...s, [id]: r }));
    } catch (e: any) {
      setResults((s) => ({ ...s, [id]: { error: e.message } }));
    } finally { setRunning(null); }
  }
  return (
    <section>
      <h2>Stress controls</h2>
      <div className="cards">
        {TESTS.map((t) => (
          <div className="card" key={t.id}>
            <h3>{t.title}</h3>
            <p className="muted">{t.body}</p>
            <button className="primary" disabled={!!running} onClick={() => run(t.id)}>{running === t.id ? 'Running…' : 'Run'}</button>
            {results[t.id] && <Summary id={t.id} r={results[t.id]} />}
          </div>
        ))}
      </div>
    </section>
  );
}

/** Turns each stress result into a pass/fail, using the same rules the README describes. */
function Summary({ id, r }: { id: string; r: any }) {
  const verdict =
    id === 'transfers' ? r.system_consistent && r.no_negative_balances && r.pair_total_unchanged && r.idempotency?.executed_once && r.idempotency?.same_key_different_body_status === 409
    : id === 'analytics' ? r.db_queries_executed <= 1
    : !r.error;
  return (
    <>
      <p className={verdict ? 'ok' : 'err'}>{verdict ? '✓ invariants held' : '✗ check details'}</p>
      <pre>{JSON.stringify(r, null, 2)}</pre>
    </>
  );
}
