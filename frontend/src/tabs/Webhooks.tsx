import { useState } from 'react';
import { api, num } from '../api';
import { usePoll } from '../hooks';

const MODES = [['ok', '200 OK'], ['error', '500 Error'], ['delay', '10s Delay']] as const;

/** One card per tenant, so you can watch a slow tenant back up while the healthy one stays fast. */
function TenantCard({ tenant }: { tenant: string }) {
  const stats = usePoll(() => api(`/tenants/${tenant}/webhooks/stats`, { tenant }), 1500, [tenant]);
  const s = stats.data;
  async function setMode(mode: string) {
    await api(`/tenants/${tenant}/mock-webhook/mode`, { method: 'PUT', tenant, body: { mode } });
    stats.refresh();
  }
  const c = s?.events_by_status ?? {};
  return (
    <div className="card">
      <h3>{tenant}</h3>
      <div className="seg" role="group" aria-label={`Mock endpoint mode for ${tenant}`}>
        {MODES.map(([m, label]) => <button key={m} className={s?.mode === m ? 'on' : ''} onClick={() => setMode(m)}>{label}</button>)}
      </div>
      <dl>
        <dt>Latency p50 / p95 / max</dt><dd>{s?.latency_ms.p50 ?? '-'} / {s?.latency_ms.p95 ?? '-'} / {s?.latency_ms.max ?? '-'} ms <small className="muted">(last {s?.latency_ms.samples ?? 0})</small></dd>
        <dt>Pending</dt><dd>{num(c.PENDING ?? 0)}</dd>
        <dt>Delivered</dt><dd>{num(c.DELIVERED ?? 0)}</dd>
        <dt>Dead</dt><dd className={c.DEAD ? 'err' : ''}>{num(c.DEAD ?? 0)}</dd>
        <dt>Superseded</dt><dd>{num(c.SUPERSEDED ?? 0)}</dd>
        <dt>Receiver saw</dt><dd><small>{Object.entries(s?.receiver ?? {}).map(([k, v]) => `${k} ${num(v as number)}`).join(' · ') || '-'}</small></dd>
      </dl>
      {/* Mini bar chart of the last 20 deliveries, scaled so a full-height bar = 10s. */}
      <div className="spark" aria-label="Recent delivery latencies">
        {(s?.recent ?? []).slice().reverse().map((r: any, i: number) => (
          <i key={i} title={`${r.ms}ms ${r.code ?? ''}`} className={r.ok ? '' : 'bad'} style={{ height: `${Math.max(4, Math.min(100, (r.ms / 10000) * 100))}%` }} />
        ))}
      </div>
    </div>
  );
}

export function WebhooksTab({ tenants }: { tenants: string[] }) {
  const [tenant, setTenant] = useState('acme');
  const [filter, setFilter] = useState('DEAD');
  const events = usePoll(() => api<{ data: any[] }>(`/tenants/${tenant}/webhooks/events?status=${filter}&limit=50`, { tenant }), 2000, [tenant, filter]);
  async function replay(id?: number) {
    await api(id ? `/tenants/${tenant}/webhooks/events/${id}/replay` : `/tenants/${tenant}/webhooks/replay-dead`, { method: 'POST', tenant });
    events.refresh();
  }
  return (
    <section>
      <h2>Delivery by tenant</h2>
      <div className="cards">{tenants.map((t) => <TenantCard key={t} tenant={t} />)}</div>

      <h2>Events</h2>
      <div className="row">
        <select id="wh-tenant" value={tenant} onChange={(e) => setTenant(e.target.value)}>{tenants.map((t) => <option key={t}>{t}</option>)}</select>
        <select id="wh-filter" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="DEAD">Dead (permanently failed)</option><option value="SUPERSEDED">Superseded</option>
          <option value="PENDING">Pending</option><option value="DELIVERED">Delivered</option>
        </select>
        {filter === 'DEAD' && <button onClick={() => replay()}>Replay all dead</button>}
      </div>
      <div className="scroll">
        <table>
          <thead><tr><th>Event</th><th>Type</th><th>Payout</th><th>v</th><th>Status</th><th>Attempts</th><th>Last error</th><th>Latency</th><th></th></tr></thead>
          <tbody>
            {(events.data?.data ?? []).map((e) => (
              <tr key={e.id}>
                <td>evt_{e.id}</td><td>{e.event_type}</td><td>{e.payout_id}</td><td>{e.state_version}</td>
                <td><span className={`pill ${e.status}`}>{e.status}</span></td><td>{e.attempts}{e.replay_count ? ` (replayed ${e.replay_count}×)` : ''}</td>
                <td className="err">{e.last_error}</td><td>{e.last_latency_ms != null ? `${e.last_latency_ms}ms` : '-'}</td>
                <td>{(e.status === 'DEAD' || e.status === 'SUPERSEDED') && <button onClick={() => replay(e.id)}>Replay</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
