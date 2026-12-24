import { api, money } from '../api';
import { usePoll } from '../hooks';

/** The selected tenant's wallets and live balances (main wallet first, then largest balance; top 50). */
export function AccountsTab({ tenant }: { tenant: string }) {
  const accts = usePoll(() => api<{ data: any[] }>(`/tenants/${tenant}/accounts`, { tenant }), 1000, [tenant]);
  const rows = accts.data?.data ?? [];
  const total = rows.reduce((s, a) => s + a.balance_cents, 0);
  return (
    <section>
      <h2>Wallets for {tenant}</h2>
      <p className="muted">
        Updates every second. Batches and single payouts are paid from the <b>main</b> wallet. Recipients paid by CSV
        get an auto-created wallet named <code>{tenant}:&lt;recipient id&gt;</code>.
      </p>
      {accts.error && <p className="err">{accts.error}</p>}
      <div className="scroll">
        <table>
          <thead><tr><th>Account</th><th>Balance</th><th>Status</th></tr></thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.id}>
                <td><code>{a.id}</code>{a.is_main && <span className="pill COMPLETED"> main</span>}</td>
                <td>{money(a.balance_cents)}</td>
                <td>{a.frozen ? <span className="pill FAILED">frozen</span> : <span className="muted">active</span>}</td>
              </tr>
            ))}
          </tbody>
          <tfoot><tr><th>Total shown ({rows.length} wallets)</th><th>{money(total)}</th><th /></tr></tfoot>
        </table>
      </div>
      {rows.length === 50 && <p className="muted">Showing the 50 largest wallets.</p>}
    </section>
  );
}
