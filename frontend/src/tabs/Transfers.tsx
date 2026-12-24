import { useEffect, useState } from 'react';
import { ADMIN_KEY, api, money } from '../api';
import { usePoll } from '../hooks';

type Attempt = { at: string; key: string; from: string; to: string; cents: number; status: number; replayed: string | null; body: any };

/**
 * Test page for POST /transfers. It calls the API with fetch directly (not api()) so it can show the raw
 * HTTP status and the idempotent-replayed header, which is the point of the page.
 */
export function TransfersTab({ tenant }: { tenant: string }) {
  const accts = usePoll(() => api<{ data: any[] }>(`/tenants/${tenant}/accounts`, { tenant }), 1000, [tenant]);
  const wallets = accts.data?.data ?? [];
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [dollars, setDollars] = useState('5.00');
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [newKeyEachTime, setNewKeyEachTime] = useState(true);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<Attempt[]>([]);

  // Default to the first two wallets whenever the tenant changes.
  useEffect(() => { setFrom(''); setTo(''); setLog([]); }, [tenant]);
  useEffect(() => {
    if (!from && wallets[0]) setFrom(wallets[0].id);
    if (!to && wallets[1]) setTo(wallets[1].id);
  }, [wallets, from, to]);

  const bal = (id: string) => wallets.find((w) => w.id === id)?.balance_cents;

  async function send() {
    const cents = Math.round(Number(dollars) * 100);
    setBusy(true);
    try {
      const res = await fetch('/api/transfers', {
        method: 'POST',
        headers: { 'x-api-key': ADMIN_KEY, 'x-tenant-id': tenant, 'idempotency-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ from_account_id: from, to_account_id: to, amount_cents: cents }),
      });
      const text = await res.text();
      setLog((l) => [{ at: new Date().toLocaleTimeString(), key, from, to, cents, status: res.status,
        replayed: res.headers.get('idempotent-replayed'), body: text ? JSON.parse(text) : null }, ...l].slice(0, 20));
      if (newKeyEachTime) setKey(crypto.randomUUID());
      accts.refresh();
    } catch (e: any) {
      setLog((l) => [{ at: new Date().toLocaleTimeString(), key, from, to, cents, status: 0, replayed: null, body: { error: e.message } }, ...l]);
    } finally { setBusy(false); }
  }

  const options = wallets.map((w) => <option key={w.id} value={w.id}>{w.id} ({money(w.balance_cents)}){w.frozen ? ' frozen' : ''}</option>);

  return (
    <section>
      <h2>Single transfer (testing)</h2>
      <p className="muted">Moves money between two wallets of <b>{tenant}</b>. No fee, applied instantly.</p>
      <div className="row">
        <label>From <select id="tr-from" value={from} onChange={(e) => setFrom(e.target.value)}>{options}</select></label>
        <label>To <select id="tr-to" value={to} onChange={(e) => setTo(e.target.value)}>{options}</select></label>
        <label>Amount $ <input id="tr-amount" value={dollars} inputMode="decimal" size={8} onChange={(e) => setDollars(e.target.value)} /></label>
        <button className="primary" disabled={busy || !from || !to} onClick={send}>{busy ? 'Sending…' : 'Transfer'}</button>
      </div>
      <div className="row">
        <small className="muted">Idempotency-Key <code>{key.slice(0, 8)}…</code></small>
        <label><input type="checkbox" checked={newKeyEachTime} onChange={(e) => setNewKeyEachTime(e.target.checked)} /> new key for every transfer</label>
        <button onClick={() => setKey(crypto.randomUUID())}>New key now</button>
      </div>
      <p className="muted">
        Untick "new key" and press Transfer twice: the second press is a <b>replay</b> (same answer, money moves once).
        Then change the amount and press again with the same key: <b>409</b>. Other tries: more than the balance (422),
        the same wallet on both sides (422), a frozen wallet (422).
      </p>

      {from && to && (
        <div className="kpis">
          <div><b>{money(bal(from))}</b><span>{from}</span></div>
          <div><b>{money(bal(to))}</b><span>{to}</span></div>
        </div>
      )}

      <h2>Responses</h2>
      <div className="scroll">
        <table>
          <thead><tr><th>Time</th><th>Key</th><th>From → To</th><th>Amount</th><th>HTTP</th><th>Replayed</th><th>Result</th></tr></thead>
          <tbody>
            {log.map((a, i) => (
              <tr key={i}>
                <td>{a.at}</td><td><code>{a.key.slice(0, 8)}</code></td><td>{a.from} → {a.to}</td><td>{money(a.cents)}</td>
                <td><span className={`pill ${a.status === 201 ? 'COMPLETED' : 'FAILED'}`}>{a.status}</span></td>
                <td>{a.replayed === 'true' ? 'yes' : 'no'}</td>
                <td>{a.body?.error ? <span className="err">{a.body.error.code}: {a.body.error.message}</span> : <small>{a.body?.status} · id {String(a.body?.id).slice(0, 8)}</small>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
