#!/usr/bin/env node
/**
 * Generate a payout CSV for PulsePay. Zero dependencies; streams to disk (constant memory).
 *
 *   node scripts/generate-csv.mjs                       # 500k rows -> payouts-500k.csv
 *   node scripts/generate-csv.mjs --rows 10000 --out small.csv
 *   node scripts/generate-csv.mjs --stale --out stale.csv   # same refs, timestamps 1 year older
 *
 * Mix (approximate, deterministic for a given --seed):
 *   ~94%  valid new payouts
 *   ~2%   duplicate external_ref with a NEWER updated_at  (later row must win)
 *   ~1.5% duplicate external_ref with an OLDER updated_at  (stale, must be skipped)
 *   ~1.5% malformed / invalid rows (bad amount, bad date, missing column, broken quotes, ...)
 *   ~1%   payouts to frozen recipients                    (valid row, payout FAILS at settlement)
 */
import fs from 'node:fs';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
    return acc;
  }, []),
);
const rows = Number(args.rows ?? 500_000);
const out = args.out ?? `payouts-${rows >= 1000 ? `${Math.round(rows / 1000)}k` : rows}.csv`;
const prefix = args.prefix ?? 'pay';
const stale = args.stale === 'true';
let seed = Number(args.seed ?? 42);

// Small deterministic PRNG (mulberry32) so runs are reproducible.
const rand = () => {
  seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const pad = (n, w = 7) => String(n).padStart(w, '0');

const base = Date.now() - 60 * 60 * 1000 - (stale ? 365 * 24 * 3600 * 1000 : 0);
const ts = (i) => new Date(base + i * 5).toISOString();
const recipient = () => (rand() < 0.01 ? pick(['acct_r_frozen_1', 'acct_r_frozen_2', 'acct_r_frozen_3']) : `acct_r_${pad(Math.floor(rand() * 5000), 5)}`);
const amount = () => 100 + Math.floor(rand() * 99_900); // $1 .. $1,000

const malformed = [
  (i) => `${prefix}-${pad(i)},${recipient()},12.50,${ts(i)}`,           // non-integer amount
  (i) => `${prefix}-${pad(i)},${recipient()},-500,${ts(i)}`,            // negative
  (i) => `${prefix}-${pad(i)},${recipient()},abc,${ts(i)}`,             // not a number
  (i) => `${prefix}-${pad(i)},${recipient()},${amount()},not-a-date`,   // bad timestamp
  (i) => `${prefix}-${pad(i)},${recipient()},${amount()},2026-13-45T99:00:00Z`, // impossible date
  (i) => `${prefix}-${pad(i)},${recipient()},${amount()}`,              // missing column
  (i) => `${prefix}-${pad(i)},${recipient()},${amount()},${ts(i)},extra`, // extra column
  (i) => `"${prefix}-${pad(i)},${recipient()},${amount()},${ts(i)}`,    // unterminated quote
  (i) => `,${recipient()},${amount()},${ts(i)}`,                         // empty external_ref
  (i) => `${prefix}-${pad(i)},platform_fee_escrow,${amount()},${ts(i)}`, // forbidden recipient
  (i) => `${prefix}-${pad(i)},bad recipient!,${amount()},${ts(i)}`,     // invalid account id
  () => `;;;garbage;;;`,
];

const ws = fs.createWriteStream(out, { highWaterMark: 1 << 20 });
const write = (s) => (ws.write(s) ? null : new Promise((r) => ws.once('drain', r)));

const stats = { valid: 0, dupNewer: 0, dupOlder: 0, malformed: 0 };
await write('external_ref,recipient_account_id,amount_cents,updated_at\n');
let nextRef = 1;
let buf = '';
for (let i = 1; i <= rows; i++) {
  const r = rand();
  let line;
  if (r < 0.015) {
    line = pick(malformed)(nextRef++); stats.malformed++;
  } else if (r < 0.035 && nextRef > 100) {
    // re-send an earlier ref with a NEWER timestamp: this version must win
    const ref = 1 + Math.floor(rand() * (nextRef - 1));
    line = `${prefix}-${pad(ref)},${recipient()},${amount()},${ts(i + rows)}`; stats.dupNewer++;
  } else if (r < 0.05 && nextRef > 100) {
    // re-send an earlier ref with an OLDER timestamp: must be ignored
    const ref = 1 + Math.floor(rand() * (nextRef - 1));
    line = `${prefix}-${pad(ref)},${recipient()},${amount()},${new Date(base - 86_400_000 - i).toISOString()}`; stats.dupOlder++;
  } else {
    line = `${prefix}-${pad(nextRef++)},${recipient()},${amount()},${ts(i)}`; stats.valid++;
  }
  buf += line + '\n';
  if (buf.length > 1 << 16) { await write(buf); buf = ''; }
}
await write(buf);
ws.end();
await new Promise((r) => ws.on('finish', r));
console.log(JSON.stringify({ out, rows, unique_refs: nextRef - 1, ...stats, stale_mode: stale }, null, 2));
