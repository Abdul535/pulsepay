function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing env var ${name}`);
  return v;
}
const int = (name: string, fallback: number) => Number(process.env[name] ?? fallback);

export const config = {
  serviceName: env('SERVICE_NAME', 'pulsepay'),
  databaseUrl: env('DATABASE_URL', 'postgres://pulsepay:pulsepay@localhost:5432/pulsepay'),
  // Postgres has max_connections=25 shared by every container, so each pool is small.
  dbPoolSize: int('DB_POOL_SIZE', 5),
  redisUrl: env('REDIS_URL', 'redis://localhost:6379'),
  uploadDir: env('UPLOAD_DIR', '/data/uploads'),
  port: int('PORT', 3000),
  adminApiKey: env('ADMIN_API_KEY', 'admin_demo_key'),
  ingestChunkRows: int('INGEST_CHUNK_ROWS', 5000),
  settleChunkRows: int('SETTLE_CHUNK_ROWS', 2000),
  webhookTimeoutMs: int('WEBHOOK_TIMEOUT_MS', 15000),
  webhookPerTenantConcurrency: int('WEBHOOK_PER_TENANT_CONCURRENCY', 16),
  webhookMaxAttempts: int('WEBHOOK_MAX_ATTEMPTS', 6),
  batchLeaseMs: int('BATCH_LEASE_MS', 15000),
  workerBatchSlots: int('WORKER_BATCH_SLOTS', 2),
  analyticsCacheTtlMs: int('ANALYTICS_CACHE_TTL_MS', 5000),
  selfUrl: env('SELF_URL', 'http://localhost:3000'),
};
