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
 *
 * Runs inside the caller's transaction (withIdempotency -> withTx). The row locks taken here are
 * held until that transaction COMMITs or ROLLs BACK, so steps 2-5 below are one indivisible unit.
 *
 * Business errors are RETURNED (not thrown) on purpose: the transaction still commits, with no money
 * moved, so the idempotency layer stores the 4xx and replays it for the same key. A thrown error
 * (crash, DB failure) rolls everything back instead, and the client can safely retry.
 */
export async function executeTransfer(tx: Tx, tenantId: string, input: TransferInput): Promise<Result> {
  const { from_account_id: from, to_account_id: to, amount_cents: amount } = input;

  // STEP 1 - cheap checks that need no database (amount > 0 and its upper bound are checked by zod in routes.ts).
  if (from === to) return err(422, 'same_account', 'from and to must differ');
  if (to === ESCROW_ACCOUNT_ID || from === ESCROW_ACCOUNT_ID) return err(422, 'escrow_forbidden', 'escrow account cannot be used for transfers');

  // STEP 2 - LOCK both wallets. FOR UPDATE makes any other transaction that touches either wallet
  // WAIT here until we finish. ORDER BY id = everyone locks in the same order = no deadlocks.
  const rows = await tx.select({ id: accounts.id, tenantId: accounts.tenantId, balance: accounts.balanceCents, frozen: accounts.frozen })
    // Tenant isolation: both sides must be the caller's own accounts. Other tenants' accounts are
    // filtered out in SQL, so they look exactly like missing ones (same 404, checked before frozen
    // or balance) and are never locked: no cross-tenant transfers and no existence/state oracle.
    .from(accounts).where(and(inArray(accounts.id, [from, to]), eq(accounts.tenantId, tenantId)))
    .orderBy(accounts.id).for('update');
  // STEP 3 - validate AGAINST THE LOCKED ROWS. These balances can't change under us any more, so
  // "check, then deduct" is safe: two concurrent transfers can never both spend the same money.
  const src = rows.find((r) => r.id === from);
  const dst = rows.find((r) => r.id === to);
  if (!src || !dst) return err(404, 'account_not_found', `account ${!src ? from : to} not found`);
  if (src.frozen || dst.frozen) return err(422, 'account_frozen', 'account is frozen');
  if (src.balance < amount) return err(422, 'insufficient_funds', 'insufficient funds');

  const id = crypto.randomUUID();
  // STEP 4 - move the money. Relative updates (balance - amount) rather than writing a computed
  // value: the row is locked, so both are correct, but this reads as intent and can't use a stale
  // number. If a bug ever let a balance go below 0, the CHECK constraint would abort the transaction.
  // Both rows are already locked, so two small UPDATEs are safe (no lock-order change).
  await tx.update(accounts).set({ balanceCents: sql`${accounts.balanceCents} - ${amount}`, updatedAt: sql`now()` }).where(eq(accounts.id, from));
  await tx.update(accounts).set({ balanceCents: sql`${accounts.balanceCents} + ${amount}`, updatedAt: sql`now()` }).where(eq(accounts.id, to));
  // STEP 5 - record it. The transfer row says what happened; the two ledger rows (-amount, +amount)
  // sum to zero, which is how `verify` proves no money was created or destroyed.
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
