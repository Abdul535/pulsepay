import crypto from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { PoolClient } from 'pg';
import { pool, Tx } from '../db';
import * as schema from '../schema';
import * as raw from './raw';
import * as dz from './drizzle';

/**
 * Raw node-postgres vs Drizzle, same operations, same database, same container limits.
 *   docker compose exec api node dist/bench/main.js
 *
 * - Writes run inside BEGIN ... ROLLBACK: nothing is persisted, money invariants are untouched.
 * - Each case runs variants in A,B,B,A order (2 rounds) after a warmup, to cancel cache/order bias.
 * - We report wall-clock latency AND client CPU per op (process.cpuUsage): with a 0.5-CPU budget,
 *   CPU spent building queries in Node is the real cost of an ORM.
 */
type Result = { case: string; variant: string; n: number; p50: number; p95: number; mean: number; opsPerSec: number; cpuMsPerOp: number };

async function inRollback<T>(fn: (client: PoolClient, tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    return await fn(client, drizzle({ client, schema }) as unknown as Tx);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

async function measure(fn: (i: number) => Promise<unknown>, n: number) {
  const lat: number[] = [];
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    await fn(i);
    lat.push(performance.now() - s);
  }
  const wall = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  return { lat, wall, cpuMs: (cpu.user + cpu.system) / 1000 };
}

async function runCase(name: string, n: number, warmup: number, variants: Record<string, (i: number) => Promise<unknown>>) {
  const names = Object.keys(variants);
  for (const v of names) for (let i = 0; i < warmup; i++) await variants[v](i);
  const acc: Record<string, { lat: number[]; wall: number; cpuMs: number }> = {};
  for (const order of [names, [...names].reverse()]) {
    for (const v of order) {
      const m = await measure(variants[v], n);
      const a = (acc[v] ??= { lat: [], wall: 0, cpuMs: 0 });
      a.lat.push(...m.lat); a.wall += m.wall; a.cpuMs += m.cpuMs;
    }
  }
  const out: Result[] = names.map((v) => {
    const a = acc[v];
    const s = [...a.lat].sort((x, y) => x - y);
    const total = s.length;
    return {
      case: name, variant: v, n: total,
      p50: s[Math.floor(total * 0.5)], p95: s[Math.min(total - 1, Math.floor(total * 0.95))],
      mean: a.wall / total, opsPerSec: total / (a.wall / 1000), cpuMsPerOp: a.cpuMs / total,
    };
  });
  for (const r of out) {
    console.error(`${r.case.padEnd(34)} ${r.variant.padEnd(22)} p50 ${r.p50.toFixed(2).padStart(8)}ms  p95 ${r.p95.toFixed(2).padStart(8)}ms  ${r.opsPerSec.toFixed(1).padStart(8)} ops/s  cpu ${r.cpuMsPerOp.toFixed(3)}ms/op`);
  }
  return out;
}

async function main() {
  const tenant = 'acme';
  const { rows: [m] } = await pool.query(`SELECT COALESCE(MAX(id),0)::bigint AS m, COUNT(*)::int AS n FROM payouts WHERE tenant_id=$1`, [tenant]);
  const asOf = Number(m.m);
  console.error(`dataset: ${m.n.toLocaleString()} payouts for ${tenant}; node ${process.version}`);
  if (m.n < 10_000) console.error('WARNING: upload the 500k CSV first for realistic numbers');
  const { rows: existing } = await pool.query(`SELECT external_ref FROM payouts WHERE tenant_id=$1 ORDER BY id LIMIT 2500`, [tenant]);
  const now = new Date().toISOString();
  // Half new refs (INSERT path), half existing settled refs (ON CONFLICT path, filtered by WHERE).
  const mkRows = (): raw.BenchRow[] => [
    ...Array.from({ length: 2500 }, (_, i) => ({ ref: `bench-${crypto.randomUUID()}-${i}`, recipient: `acct_r_${String(i % 5000).padStart(5, '0')}`, amount: 1000 + i, updatedAt: now })),
    ...existing.map((e, i) => ({ ref: e.external_ref as string, recipient: 'acct_r_00001', amount: 500 + i, updatedAt: now })),
  ];
  const ledger = Array.from({ length: 6000 }, (_, i) => ({ type: 'payout', ref: `bench-${i}`, account: i % 2 ? 'acct_alice' : 'acct_bob', amount: i % 2 ? 5 : -5 }));

  const results: Result[] = [];
  results.push(...await runCase('point lookup (tenant by api key)', 1000, 100, {
    'raw pg': () => raw.tenantByKey('pk_acme_demo'),
    'drizzle builder': () => dz.tenantByKey('pk_acme_demo'),
  }));
  results.push(...await runCase('explorer page (50 rows, deep page)', 300, 30, {
    'raw pg': (i) => raw.explorerPage(tenant, asOf, asOf - 100_000 - i * 50, 50),
    'drizzle builder': (i) => dz.explorerPage(tenant, asOf, asOf - 100_000 - i * 50, 50),
  }));
  results.push(...await runCase('analytics (24h aggregate, 475k rows)', 10, 2, {
    'raw pg': () => raw.analytics(tenant),
    'drizzle builder': () => dz.analytics(tenant),
  }));
  results.push(...await runCase('transfer transaction (7 statements)', 300, 30, {
    'raw pg': () => inRollback((c) => raw.transfer(c, tenant, crypto.randomUUID(), 'acct_alice', 'acct_bob', 1, crypto.randomUUID())),
    'drizzle builder': () => inRollback((_c, tx) => dz.transfer(tx, tenant, crypto.randomUUID(), 'acct_alice', 'acct_bob', 1, crypto.randomUUID())),
  }));
  results.push(...await runCase('bulk upsert 5,000 payouts', 6, 1, {
    'raw pg (unnest)': () => inRollback((c) => raw.bulkUpsertPayouts(c, tenant, 'acct_acme_main', mkRows())),
    'drizzle builder (VALUES)': () => inRollback((_c, tx) => dz.bulkUpsertPayoutsBuilder(tx, tenant, 'acct_acme_main', mkRows())),
    'drizzle sql`` (unnest)': () => inRollback((_c, tx) => dz.bulkUpsertPayoutsSqlUnnest(tx, tenant, 'acct_acme_main', mkRows())),
  }));
  results.push(...await runCase('bulk insert 6,000 ledger rows', 8, 1, {
    'raw pg (unnest)': () => inRollback((c) => raw.bulkLedger(c, ledger)),
    'drizzle builder (VALUES)': () => inRollback((_c, tx) => dz.bulkLedgerBuilder(tx, ledger)),
    'drizzle sql`` (unnest)': () => inRollback((_c, tx) => dz.bulkLedgerSqlUnnest(tx, ledger)),
  }));
  console.log(JSON.stringify({ dataset_payouts: m.n, node: process.version, results }, null, 2));
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
