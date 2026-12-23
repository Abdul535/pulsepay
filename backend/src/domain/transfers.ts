import crypto from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Tx } from '../db';
import { accounts, ledgerEntries, transfers } from '../schema';
import { ESCROW_ACCOUNT_ID } from '../lib/money';

export type TransferInput = { from_account_id: string; to_account_id: string; amount_cents: number };
type Result = { status: number; body: unknown };

const err = (status: number, code: string, message: string): Result => ({ status, body: { error: { code, message } } });

/**
 * Move money between two wallets atomically.
 *
 * Concurrency: both account rows are locked with SELECT ... FOR UPDATE in a fixed (id-sorted)
 * order. Every money-moving code path in PulsePay locks accounts in id order, so two opposing
 * transfers (A->B and B->A) queue up instead of deadlocking. The balance check happens AFTER
 * the lock, so no two transfers can both "see" the same funds. The CHECK (balance >= 0)
 * constraint is a final safety net.
 */
export async function executeTransfer(tx: Tx, tenantId: string, input: TransferInput): Promise<Result> {
  const { from_account_id: from, to_account_id: to, amount_cents: amount } = input;
  if (from === to) return err(422, 'same_account', 'from and to must differ');
  if (to === ESCROW_ACCOUNT_ID || from === ESCROW_ACCOUNT_ID) return err(422, 'escrow_forbidden', 'escrow account cannot be used for transfers');

  const rows = await tx.select({ id: accounts.id, tenantId: accounts.tenantId, balance: accounts.balanceCents, frozen: accounts.frozen })
    // Tenant isolation: both sides must be the caller's own accounts. Other tenants' accounts are
    // filtered out in SQL, so they look exactly like missing ones (same 404, checked before frozen
    // or balance) and are never locked: no cross-tenant transfers and no existence/state oracle.
    .from(accounts).where(and(inArray(accounts.id, [from, to]), eq(accounts.tenantId, tenantId)))
    .orderBy(accounts.id).for('update');
  const src = rows.find((r) => r.id === from);
  const dst = rows.find((r) => r.id === to);
  if (!src || !dst) return err(404, 'account_not_found', `account ${!src ? from : to} not found`);
  if (src.frozen || dst.frozen) return err(422, 'account_frozen', 'account is frozen');
  if (src.balance < amount) return err(422, 'insufficient_funds', 'insufficient funds');

  const id = crypto.randomUUID();
  // Both rows are already locked, so two small UPDATEs are safe (no lock-order change).
  await tx.update(accounts).set({ balanceCents: sql`${accounts.balanceCents} - ${amount}`, updatedAt: sql`now()` }).where(eq(accounts.id, from));
  await tx.update(accounts).set({ balanceCents: sql`${accounts.balanceCents} + ${amount}`, updatedAt: sql`now()` }).where(eq(accounts.id, to));
  await tx.insert(transfers).values({ id, tenantId, fromAccountId: from, toAccountId: to, amountCents: amount });
  await tx.insert(ledgerEntries).values([
    { txnType: 'transfer', txnRef: id, accountId: from, amountCents: -amount },
    { txnType: 'transfer', txnRef: id, accountId: to, amountCents: amount },
  ]);
  return {
    status: 201,
    body: { id, from_account_id: from, to_account_id: to, amount_cents: amount, status: 'COMPLETED' },
  };
}
