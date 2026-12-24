import http from 'node:http';
import client from 'prom-client';
import { config } from './config';
import { logger } from './logger';
import { pool } from './db';

/**
 * Prometheus metrics. Every process (api, worker, dispatcher, mock-receiver) has its own registry,
 * labelled with its service name, and Prometheus scrapes each one (ops/prometheus/prometheus.yml).
 *
 * Counters live in process memory, so they reset when a container restarts. Prometheus' rate() and
 * increase() handle resets, which is why dashboards and alerts use those rather than raw values.
 *
 * Cardinality: `tenant` is a label because per-tenant isolation is the thing we want to see. That is
 * fine for a handful of tenants; with thousands you'd drop it and use exemplars or logs instead.
 */
export const registry = new client.Registry();
registry.setDefaultLabels({ service: config.serviceName });
// Process CPU, memory, event-loop lag and GC: the first things to look at under a 256MB / 0.5 CPU limit.
client.collectDefaultMetrics({ register: registry, prefix: 'pulsepay_' });

export const counter = <L extends string>(name: string, help: string, labelNames: L[]) =>
  new client.Counter<L>({ name, help, labelNames, registers: [registry] });
const histogram = <L extends string>(name: string, help: string, labelNames: L[], buckets: number[]) =>
  new client.Histogram<L>({ name, help, labelNames, buckets, registers: [registry] });

// Pool pressure is what breaks first (max_connections=25 shared by every container), so expose it.
new client.Gauge({
  name: 'pulsepay_db_pool_connections', help: 'pg pool connections by state', labelNames: ['state'], registers: [registry],
  collect() {
    this.set({ state: 'total' }, pool.totalCount);
    this.set({ state: 'idle' }, pool.idleCount);
    this.set({ state: 'waiting' }, pool.waitingCount); // > 0 means requests are queueing for a connection
  },
});

// ---- api ----
// `route` is the route pattern (/tenants/:id/payouts), never the raw URL, so ids don't explode the label set.
export const httpDuration = histogram('pulsepay_http_request_duration_seconds', 'API request latency',
  ['method', 'route', 'status'], [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]);
export const transfersTotal = counter('pulsepay_transfers_total', 'POST /transfers outcomes (status = response code)', ['status', 'replayed']);
export const analyticsRequests = counter('pulsepay_analytics_requests_total', 'Analytics requests by the cache layer that answered', ['source']);

// ---- worker ----
export const batchRows = counter('pulsepay_batch_rows_total', 'CSV rows by ingest result', ['tenant', 'result']);
export const payoutsSettled = counter('pulsepay_payouts_total', 'Payouts that reached a terminal state', ['tenant', 'status']);
export const batchPhaseDuration = histogram('pulsepay_batch_unit_duration_seconds', 'One ingest chunk / settle chunk transaction',
  ['phase'], [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10]);
// A run with attempt > 1 is a resume after a crash, a lease takeover or a transient error.
export const batchRuns = counter('pulsepay_batch_runs_total', 'Batch runs by result', ['result']);

// ---- dispatcher ----
export const webhookDeliveries = counter('pulsepay_webhook_deliveries_total', 'Webhook delivery attempts by outcome', ['tenant', 'outcome']);
// Buckets reach past 10s so the mock "10s Delay" mode lands in a real bucket instead of +Inf.
export const webhookDuration = histogram('pulsepay_webhook_delivery_duration_seconds', 'Webhook HTTP latency per tenant',
  ['tenant'], [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 12, 15]);

/** Lets a module report a gauge that's read on each scrape (e.g. in-flight requests per lane). */
export function gauge(name: string, help: string, labelNames: string[], collect: (g: client.Gauge) => void | Promise<void>) {
  return new client.Gauge({ name, help, labelNames, registers: [registry], collect() { return collect(this); } });
}

/**
 * A bare /metrics endpoint on METRICS_PORT, separate from any public HTTP port (every service uses it).
 * It's only reachable inside the compose network; Prometheus scrapes it there.
 */
export function startMetricsServer(port = Number(process.env.METRICS_PORT ?? 9464)) {
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/metrics') { res.writeHead(404).end(); return; }
    try {
      res.writeHead(200, { 'content-type': registry.contentType }).end(await registry.metrics());
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });
  server.listen(port, '0.0.0.0', () => logger.info({ port }, 'metrics server listening'));
  return server;
}
