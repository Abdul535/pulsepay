/**
 * Minimal RFC-4180 single-line parser. Records are line-delimited (a quoted field
 * containing a newline is not supported and surfaces as a malformed row). Returns
 * null when the line is malformed (e.g. unterminated quote, junk after closing quote).
 */
export function parseCsvLine(line: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  const n = line.length;
  while (true) {
    if (i < n && line[i] === '"') {
      let val = '';
      i++;
      while (true) {
        if (i >= n) return null; // unterminated quote
        const ch = line[i];
        if (ch === '"') {
          if (line[i + 1] === '"') { val += '"'; i += 2; continue; }
          i++;
          break;
        }
        val += ch;
        i++;
      }
      out.push(val);
      if (i === n) return out;
      if (line[i] !== ',') return null; // junk after closing quote
      i++;
    } else {
      const next = line.indexOf(',', i);
      const end = next === -1 ? n : next;
      const val = line.slice(i, end);
      if (val.includes('"')) return null; // stray quote in unquoted field
      out.push(val);
      if (next === -1) return out;
      i = next + 1;
    }
  }
}

export const EXPECTED_HEADER = ['external_ref', 'recipient_account_id', 'amount_cents', 'updated_at'] as const;

export type ValidRow = {
  lineNo: number;
  raw: string;
  externalRef: string;
  recipientAccountId: string;
  amountCents: number;
  updatedAt: string;   // original ISO string, passed to Postgres as timestamptz
  updatedAtMs: number; // for in-memory ordering only
};
export type InvalidRow = { lineNo: number; raw: string; reason: string };

const REF_RE = /^[A-Za-z0-9_\-:.]{1,128}$/;
const ACCOUNT_RE = /^[A-Za-z0-9_\-]{1,64}$/;
const INT_RE = /^[0-9]{1,13}$/;
// ISO-8601 date-time with explicit timezone (Z or ±hh:mm). Ambiguous local times are rejected.
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
export const MAX_AMOUNT_CENTS = 1_000_000_000_00; // $1B per payout

export function validateHeader(line: string): string | null {
  const cols = parseCsvLine(line.replace(/^\uFEFF/, '').trim());
  if (!cols) return 'header is not valid CSV';
  const norm = cols.map((c) => c.trim().toLowerCase());
  if (norm.length !== 4 || norm.some((c, i) => c !== EXPECTED_HEADER[i])) {
    return `header must be exactly: ${EXPECTED_HEADER.join(',')}`;
  }
  return null;
}

export function validateRow(lineNo: number, raw: string, forbiddenRecipients: Set<string>): ValidRow | InvalidRow {
  const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
  const cols = parseCsvLine(line);
  if (!cols) return { lineNo, raw: line, reason: 'malformed_csv' };
  if (cols.length !== 4) return { lineNo, raw: line, reason: `expected 4 columns, got ${cols.length}` };
  const [ref, recipient, amount, updatedAt] = cols.map((c) => c.trim());
  if (!REF_RE.test(ref)) return { lineNo, raw: line, reason: 'invalid external_ref' };
  if (!ACCOUNT_RE.test(recipient)) return { lineNo, raw: line, reason: 'invalid recipient_account_id' };
  if (forbiddenRecipients.has(recipient)) return { lineNo, raw: line, reason: 'recipient not allowed (source or escrow account)' };
  if (!INT_RE.test(amount)) return { lineNo, raw: line, reason: 'amount_cents must be a positive integer' };
  const amountCents = Number(amount);
  if (amountCents <= 0 || amountCents > MAX_AMOUNT_CENTS) return { lineNo, raw: line, reason: 'amount_cents out of range' };
  if (!ISO_RE.test(updatedAt)) return { lineNo, raw: line, reason: 'updated_at must be ISO-8601 with timezone' };
  const updatedAtMs = Date.parse(updatedAt);
  if (Number.isNaN(updatedAtMs)) return { lineNo, raw: line, reason: 'updated_at is not a real date' };
  return { lineNo, raw: line, externalRef: ref, recipientAccountId: recipient, amountCents, updatedAt, updatedAtMs };
}

export function isValid(r: ValidRow | InvalidRow): r is ValidRow {
  return (r as ValidRow).externalRef !== undefined;
}

/**
 * Escape a value for CSV output (error report). Cells starting with = + - @ tab or CR are
 * prefixed with ' so spreadsheets show them as text instead of running them as formulas.
 */
export function csvEscape(v: string | number): string {
  if (typeof v === 'number') return String(v);
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
