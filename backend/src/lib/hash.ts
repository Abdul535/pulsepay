import crypto from 'node:crypto';

/** Canonical JSON (sorted keys) so {a,b} and {b,a} hash the same. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(v as object).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(',')}}`;
}

export const sha256 = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');
