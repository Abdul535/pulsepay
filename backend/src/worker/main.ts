import { logger } from '../logger';
import { pool } from '../db';
import { startBatchRunner, stopBatchRunner } from './batch-runner';
import { startDispatcher, stopDispatcher } from './dispatcher';
import { startMetricsServer } from '../metrics';

/**
 * One image, two roles (separate containers so a webhook storm can't slow CSV ingestion):
 *   ROLE=batches     -> batch runner
 *   ROLE=webhooks    -> webhook dispatcher
 *   ROLE=all         -> both (handy for local dev)
 */
const role = process.env.ROLE ?? 'all';

async function main() {
  logger.info({ role }, 'worker starting');
  startMetricsServer();
  if (role === 'webhooks' || role === 'all') await startDispatcher();
  if (role === 'batches' || role === 'all') void startBatchRunner();
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    logger.info({ sig }, 'shutting down');
    stopBatchRunner();
    await stopDispatcher();
    await pool.end().catch(() => {});
    process.exit(0);
  });
}

main().catch((err) => {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
});
