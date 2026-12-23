import { eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { accounts, ledgerEntries } from '../schema';

// Genesis entries are written once by the seed and never change, so compute them once per process.
let genesisTotal: number | undefined;

/**
 * Total System Balance = SUM of every account balance (wallets + escrow). Every money movement is
 * zero-sum, so this must always equal the genesis total. A single SELECT sees one MVCC snapshot,
 * so even mid-batch it never observes a half-applied transfer.
 */
export async function systemBalance() {
  if (genesisTotal === undefined) {
    const [g] = await db.select({ g: sql<number>`COALESCE(SUM(${ledgerEntries.amountCents}), 0)::bigint` })
      .from(ledgerEntries).where(eq(ledgerEntries.txnType, 'genesis'));
    genesisTotal = Number(g.g);
  }
  const [r] = await db.select({
    total: sql<number>`COALESCE(SUM(${accounts.balanceCents}), 0)::bigint`,
    accounts: sql<number>`COUNT(*)::int`,
    negative: sql<number>`COUNT(*) FILTER (WHERE ${accounts.balanceCents} < 0)::int`,
    escrow: sql<number>`COALESCE(SUM(${accounts.balanceCents}) FILTER (WHERE ${accounts.kind} = 'escrow'), 0)::bigint`,
  }).from(accounts);
  const total = Number(r.total);
  return {
    total_cents: total,
    expected_cents: genesisTotal,
    consistent: total === genesisTotal && r.negative === 0,
    accounts: r.accounts,
    negative_accounts: r.negative,
    platform_fee_escrow_cents: Number(r.escrow),
    at: new Date().toISOString(),
  };
}
