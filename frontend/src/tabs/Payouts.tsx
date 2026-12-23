import { useEffect, useState } from 'react';
import { api, money, num } from '../api';
import { usePoll } from '../hooks';

export function PayoutsTab({ tenant }: { tenant: string }) {
  const [status, setStatus] = useState('');
  // Keyset cursors only go forward, so keep a stack of the ones we've visited: Prev = pop.
  const [cursors, setCursors] = useState<(string | null)[]>([null]); // stack for Prev
  const [page, setPage] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const cursor = cursors[cursors.length - 1];

  useEffect(() => { setCursors([null]); }, [tenant, status]); // new filter = start again from page 1
  useEffect(() => {
    const qs = new URLSearchParams({ limit: '50', ...(cursor ? { cursor } : {}), ...(status ? { status } : {}) });
    api(`/tenants/${tenant}/payouts?${qs}`, { tenant }).then((p) => { setPage(p); setErr(null); }).catch((e) => setErr(e.message));
  }, [tenant, status, cursor]);

  // Pages stay pinned to the page-1 snapshot (as_of_id) while a batch inserts rows. This just counts
  // what arrived since, so the user chooses when to jump to the latest.
  const newer = usePoll(
    () => (page ? api(`/tenants/${tenant}/payouts/newer?as_of=${page.as_of_id}`, { tenant }) : Promise.resolve({ newer: 0 })),
    3000, [page?.as_of_id, tenant]);
  const analytics = usePoll(() => api(`/tenants/${tenant}/analytics`, { tenant }), 5000, [tenant]);
  const a = analytics.data;

  return (
    <section>
      <h2>Last 24 hours</h2>
      <div className="kpis">
        <div><b>{money(a?.total_volume_cents)}</b><span>settled volume</span></div>
        <div><b>{a ? (a.failure_rate * 100).toFixed(2) + '%' : '-'}</b><span>failure rate ({num(a?.failed_count)} of {num((a?.failed_count ?? 0) + (a?.settled_count ?? 0))})</span></div>
        <div><b>{money(a?.total_fees_cents)}</b><span>platform fees</span></div>
        <div><small className="muted">cache: {a?.cache?.source} · age {a ? Math.round(a.cache.age_ms / 100) / 10 : '-'}s</small></div>
      </div>
      <details>
        <summary>Top 10 recipients</summary>
        <table><thead><tr><th>Recipient</th><th>Volume</th><th>Payouts</th></tr></thead>
          <tbody>{(a?.top_recipients ?? []).map((r: any) => <tr key={r.recipient_account_id}><td>{r.recipient_account_id}</td><td>{money(r.volume_cents)}</td><td>{num(r.payouts)}</td></tr>)}</tbody>
        </table>
      </details>

      <h2>Payouts</h2>
      <div className="row">
        <select id="status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option><option>CREATED</option><option>SETTLED</option><option>FAILED</option>
        </select>
        <button disabled={cursors.length < 2} onClick={() => setCursors((c) => c.slice(0, -1))}>‹ Prev</button>
        <button disabled={!page?.next_cursor} onClick={() => setCursors((c) => [...c, page.next_cursor])}>Next ›</button>
        <span className="muted">Page {cursors.length} · snapshot as of id {num(page?.as_of_id)}</span>
        {newer.data?.newer > 0 && <button className="note" onClick={() => setCursors([null])}>{num(newer.data.newer)} newer rows · jump to latest</button>}
        {err && <span className="err">{err}</span>}
      </div>
      <div className="scroll">
        <table>
          <thead><tr><th>ID</th><th>External ref</th><th>Recipient</th><th>Amount</th><th>Fee</th><th>Status</th><th>v</th><th>Source updated_at</th></tr></thead>
          <tbody>
            {(page?.data ?? []).map((p: any) => (
              <tr key={p.id}>
                <td>{p.id}</td><td>{p.external_ref}</td><td>{p.recipient_account_id}</td><td>{money(p.amount_cents)}</td><td>{money(p.fee_cents)}</td>
                <td><span className={`pill ${p.status}`}>{p.status}</span>{p.failure_reason && <small className="err"> {p.failure_reason}</small>}</td>
                <td>{p.state_version}</td><td>{new Date(p.source_updated_at).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
