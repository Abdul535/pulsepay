import { useState } from 'react';
import { api, money } from './api';
import { usePoll } from './hooks';
import { BatchesTab } from './tabs/Batches';
import { PayoutsTab } from './tabs/Payouts';
import { WebhooksTab } from './tabs/Webhooks';
import { StressTab } from './tabs/Stress';
import { AccountsTab } from './tabs/Accounts';
import { TransfersTab } from './tabs/Transfers';

const TABS = ['Batches', 'Payouts', 'Accounts', 'Transfers', 'Webhooks', 'Stress'] as const;
type Tab = (typeof TABS)[number];

export function App() {
  const [tab, setTab] = useState<Tab>('Batches');
  const [tenant, setTenant] = useState('acme');
  const tenants = usePoll(() => api<{ data: any[] }>('/tenants'), 5000);
  // Polled every second: the headline invariant. Even mid-batch it must always equal the genesis total.
  const bal = usePoll(() => api('/system/balance'), 1000);

  return (
    <>
      <header>
        <strong className="logo">PulsePay ops</strong>
        <label>Tenant{' '}
          <select id="tenant" value={tenant} onChange={(e) => setTenant(e.target.value)}>
            {(tenants.data?.data ?? [{ id: 'acme', name: 'Acme' }]).map((t) => <option key={t.id} value={t.id}>{t.name} ({t.id})</option>)}
          </select>
        </label>
        <div className={`balance ${bal.data && !bal.data.consistent ? 'bad' : ''}`} title="SUM of every account balance. Must always equal the genesis total.">
          <span>Total system balance</span>
          <b>{money(bal.data?.total_cents)}</b>
          <small>
            {bal.data ? (bal.data.consistent ? '✓ consistent with genesis' : `✗ expected ${money(bal.data.expected_cents)}`) : bal.error ?? '…'}
            {bal.data && ` · escrow ${money(bal.data.platform_fee_escrow_cents)} · ${bal.data.accounts.toLocaleString()} accounts`}
          </small>
        </div>
      </header>
      <nav>
        {TABS.map((t) => <button key={t} className={t === tab ? 'on' : ''} onClick={() => setTab(t)}>{t}</button>)}
      </nav>
      <main>
        {tab === 'Batches' && <BatchesTab tenant={tenant} />}
        {tab === 'Payouts' && <PayoutsTab tenant={tenant} />}
        {tab === 'Accounts' && <AccountsTab tenant={tenant} />}
        {tab === 'Transfers' && <TransfersTab tenant={tenant} />}
        {tab === 'Webhooks' && <WebhooksTab tenants={(tenants.data?.data ?? []).map((t) => t.id)} />}
        {tab === 'Stress' && <StressTab />}
      </main>
    </>
  );
}
