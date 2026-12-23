import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { config } from './config';
import { logger } from './logger';

/** Applies migrations/*.sql in order, each in a transaction, exactly once. Advisory lock = safe to run concurrently. */
async function main() {
  const client = new Client({ connectionString: config.databaseUrl });
  // Postgres may still be starting when compose launches us: retry for about 30s.
  for (let i = 0; ; i++) {
    try { await client.connect(); break; } catch (err) {
      if (i > 30) throw err;
      logger.info('waiting for postgres...');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  // Blocks until no other migrator is running (7262 is just an app-chosen lock id), so two copies can't apply the same file at once.
  await client.query('SELECT pg_advisory_lock(7262)');
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const dir = path.resolve(__dirname, '../migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const { rows } = await client.query('SELECT name FROM schema_migrations');
  const done = new Set(rows.map((r) => r.name));
  for (const f of files) {
    if (done.has(f)) continue;
    logger.info({ migration: f }, 'applying');
    // The file and its schema_migrations row commit together: a failed migration leaves no trace and can be retried.
    await client.query('BEGIN');
    try {
      await client.query(fs.readFileSync(path.join(dir, f), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
  await client.query('SELECT pg_advisory_unlock(7262)');
  await client.end();
  logger.info('migrations up to date');
}

main().catch((err) => { logger.fatal({ err }, 'migration failed'); process.exit(1); });
