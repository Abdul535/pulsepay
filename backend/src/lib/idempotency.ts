import { and, eq } from 'drizzle-orm';
import { Tx, withTx } from '../db';
import { idempotencyKeys as ik } from '../schema';

export class IdempotencyConflictError extends Error {
  statusCode = 409;
  constructor() { super('Idempotency-Key was already used with a different request payload'); }
}

export type StoredResponse = { status: number; body: unknown; replayed: boolean };

/**
 * Exactly-once wrapper for write endpoints.
 *
 * 1. INSERT the key row as the first statement of the business transaction.
 *    - If a concurrent request holds the same key (uncommitted), Postgres makes us WAIT on the
 *      unique index until it commits or rolls back. No double execution, no polling.
 * 2. Conflict -> read the stored row: same hash => replay stored response; different => 409.
 * 3. Otherwise run the handler in the same transaction and save its response alongside the
 *    side effects. A crash rolls back both, so the client can safely retry.
 *
 * Business errors (4xx) are stored and replayed too; 5xx/crashes roll back and are retryable.
 */
export async function withIdempotency(
  tenantId: string, scope: string, key: string, requestHash: string,
  handler: (tx: Tx) => Promise<{ status: number; body: unknown }>,
): Promise<StoredResponse> {
  const where = and(eq(ik.tenantId, tenantId), eq(ik.scope, scope), eq(ik.key, key));
  return withTx(async (tx) => {
    const ins = await tx.insert(ik).values({ tenantId, scope, key, requestHash })
      .onConflictDoNothing().returning({ key: ik.key });
    if (ins.length === 0) {
      const [row] = await tx.select({ requestHash: ik.requestHash, code: ik.responseCode, body: ik.responseBody })
        .from(ik).where(where);
      // Same key, different payload: almost certainly a client bug, so refuse loudly instead of guessing.
      if (row.requestHash !== requestHash) throw new IdempotencyConflictError();
      return { status: row.code!, body: row.body, replayed: true };
    }
    const result = await handler(tx);
    await tx.update(ik).set({ responseCode: result.status, responseBody: result.body }).where(where);
    return { ...result, replayed: false };
  });
}
