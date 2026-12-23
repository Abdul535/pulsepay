import { useRef, useState } from 'react';
import { api, fileUrl, num } from '../api';
import { usePoll } from '../hooks';

export function BatchesTab({ tenant }: { tenant: string }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  // One Idempotency-Key per chosen file: pressing Upload twice (or a network retry) can't create two batches.
  const [key, setKey] = useState<string>(() => crypto.randomUUID());
  const batches = usePoll(() => api<{ data: any[] }>(`/tenants/${tenant}/payout-batches`, { tenant }), 1000, [tenant]);

  async function upload() {
    const f = fileRef.current?.files?.[0];
    if (!f) return setMsg('Choose a CSV first');
    setBusy(true); setMsg(null);
    try {
      const form = new FormData();
      form.append('file', f);
      const b = await api(`/tenants/${tenant}/payout-batches`, { method: 'POST', tenant, form, headers: { 'idempotency-key': key } });
      setMsg(`Batch ${b.id.slice(0, 8)} queued`);
      batches.refresh();
    } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  }

  return (
    <section>
      <h2>Bulk payout upload</h2>
      <div className="row">
        <input id="csv" ref={fileRef} type="file" accept=".csv,text/csv" onChange={() => setKey(crypto.randomUUID())} />
        <button className="primary" disabled={busy} onClick={upload}>{busy ? 'Uploading…' : `Upload to ${tenant}`}</button>
        <small className="muted">Idempotency-Key {key.slice(0, 8)}…</small>
        {msg && <span className="note">{msg}</span>}
      </div>
      <p className="muted">Generate a test file: <code>node scripts/generate-csv.mjs</code> (500k rows with duplicates, stale timestamps and malformed rows).</p>
      <div className="scroll">
        <table>
          <thead><tr><th>Batch</th><th>Status</th><th>Progress</th><th>Rows processed</th><th>Accepted</th><th>Invalid</th><th>Skipped</th><th>Settled</th><th>Failed</th><th>Throughput</th><th>Elapsed</th><th></th></tr></thead>
          <tbody>
            {(batches.data?.data ?? []).map((b) => {
              // Progress bar: ingest is the first half (chunks done), settle the second half (payouts decided).
              const pct = b.status === 'COMPLETED' ? 100
                : b.status === 'SETTLING' ? 50 + 50 * ((b.settled_count + b.failed_count) / Math.max(b.ingested_rows, 1))
                : b.total_chunks ? 50 * (b.chunks_done / b.total_chunks) : 0;
              return (
                <tr key={b.id}>
                  <td><code>{b.id.slice(0, 8)}</code></td>
                  <td><span className={`pill ${b.status}`}>{b.status}</span>{b.failure_reason && <div className="err">{b.failure_reason}</div>}</td>
                  <td><div className="bar"><span style={{ width: `${Math.min(pct, 100)}%` }} /></div></td>
                  <td>{num(b.rows_processed)}</td><td>{num(b.ingested_rows)}</td><td>{num(b.error_rows)}</td><td>{num(b.skipped_rows)}</td>
                  <td>{num(b.settled_count)}</td><td>{num(b.failed_count)}</td>
                  <td>{num(b.throughput_rows_per_sec)}/s</td><td>{b.elapsed_sec}s</td>
                  <td>{(b.error_rows + b.skipped_rows) > 0 && <a href={fileUrl(`/tenants/${tenant}/payout-batches/${b.id}/errors.csv`)}>Error CSV</a>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="muted">Invalid = malformed rows. Skipped = valid rows not applied (stale updated_at, duplicate in file, or payout already settled).</p>
    </section>
  );
}
