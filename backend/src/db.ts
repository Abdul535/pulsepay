import { Pool, PoolClient, types } from 'pg';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql, SQL } from 'drizzle-orm';
import { config } from './config';
import { logger } from './logger';
import * as schema from './schema';

// BIGINT -> JS number. Safe: amounts are capped far below 2^53 by validation.
types.setTypeParser(20, (v) => Number(v));

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolSize,
  idleTimeoutMillis: 30_000,
  application_name: config.serviceName,
});
pool.on('error', (err: any) => logger.error({ code: err?.code, message: err?.message }, 'pg pool idle client error'));

export type Db = NodePgDatabase<typeof schema>;
/** Shared Drizzle instance on the same small pool (no extra connections). */
export const db: Db = drizzle({ client: pool, schema });

/** A transaction handle: Drizzle bound to one checked-out connection. */
export type Tx = Db & { $client: PoolClient };

/**
 * Run fn in a transaction with retries on serialization failures / deadlocks.
 * We manage BEGIN/COMMIT ourselves (rather than db.transaction) to own the retry loop.
 */
export async function withTx<T>(fn: (tx: Tx) => Promise<T>, retries = 5): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    const tx = drizzle({ client, schema }) as unknown as Tx;
    try {
      await client.query('BEGIN');
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      // 40001 serialization failure / 40P01 deadlock: Postgres rolled us back, and a retry is safe.
      const code = err?.code ?? err?.cause?.code;
      if ((code === '40001' || code === '40P01') && attempt < retries) {
        // Exponential backoff plus jitter, so the two sides of a deadlock don't collide again in lockstep.
        await new Promise((r) => setTimeout(r, 10 * 2 ** attempt + Math.random() * 20));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

/** Run a raw SQL statement through Drizzle and get typed rows back. */
export async function rows<T = any>(exec: Pick<Db, 'execute'>, query: SQL): Promise<T[]> {
  const res: any = await exec.execute(query);
  return res.rows as T[];
}

/** Pass a JS array as ONE Postgres array parameter (Drizzle's sql`` would expand it to a list). */
export const arr = (values: unknown[]) => sql.param(values);
