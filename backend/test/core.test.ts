import { describe, expect, it } from 'vitest';
import { parseCsvLine, validateHeader, validateRow, isValid, csvEscape } from '../src/lib/csv';
import { platformFee } from '../src/lib/money';
import { signPayload, verifySignature } from '../src/lib/signature';
import { canonicalJson } from '../src/lib/hash';
import { decodeCursor, encodeCursor } from '../src/lib/cursor';
import { newTraceId, traceIdFrom, traceparent } from '../src/lib/trace';

describe('parseCsvLine', () => {
  it('parses plain and quoted fields', () => {
    expect(parseCsvLine('a,b,c')).toEqual(['a', 'b', 'c']);
    expect(parseCsvLine('"a,1","b ""q""",c')).toEqual(['a,1', 'b "q"', 'c']);
    expect(parseCsvLine('a,,c')).toEqual(['a', '', 'c']);
  });
  it('rejects malformed quoting', () => {
    expect(parseCsvLine('"unterminated,b')).toBeNull();
    expect(parseCsvLine('"a"x,b')).toBeNull();
    expect(parseCsvLine('a"b,c')).toBeNull();
  });
});

describe('validateRow', () => {
  const forbidden = new Set(['platform_fee_escrow', 'acct_main']);
  const ok = 'ref-1,acct_r_1,1500,2026-01-01T10:00:00Z';
  it('accepts a valid row', () => {
    const r = validateRow(2, ok, forbidden);
    expect(isValid(r)).toBe(true);
  });
  it.each([
    ['ref-1,acct_r_1,abc,2026-01-01T10:00:00Z', 'amount_cents'],
    ['ref-1,acct_r_1,-5,2026-01-01T10:00:00Z', 'amount_cents'],
    ['ref-1,acct_r_1,0,2026-01-01T10:00:00Z', 'out of range'],
    ['ref-1,acct_r_1,10,yesterday', 'updated_at'],
    ['ref-1,acct_r_1,10,2026-01-01T10:00:00', 'updated_at'], // no timezone
    ['ref-1,acct_r_1,10', 'columns'],
    [',acct_r_1,10,2026-01-01T10:00:00Z', 'external_ref'],
    ['ref-1,platform_fee_escrow,10,2026-01-01T10:00:00Z', 'not allowed'],
    ['ref-1,acct r,10,2026-01-01T10:00:00Z', 'recipient'],
  ])('rejects %s', (line, reason) => {
    const r = validateRow(2, line, forbidden);
    expect(isValid(r)).toBe(false);
    expect((r as any).reason).toContain(reason);
  });
  it('strips CRLF', () => expect(isValid(validateRow(2, ok + '\r', forbidden))).toBe(true));
});

describe('validateHeader', () => {
  it('accepts exact header (with BOM / case)', () => {
    expect(validateHeader('\uFEFFexternal_ref,recipient_account_id,amount_cents,updated_at')).toBeNull();
    expect(validateHeader('EXTERNAL_REF,recipient_account_id,amount_cents,updated_at\r')).toBeNull();
  });
  it('rejects wrong header', () => expect(validateHeader('a,b,c,d')).not.toBeNull());
});

describe('platformFee', () => {
  it('is 1% rounded half up, integer cents', () => {
    expect(platformFee(10_000)).toBe(100);
    expect(platformFee(150)).toBe(2); // 1.5 -> 2
    expect(platformFee(149)).toBe(1);
    expect(platformFee(49)).toBe(0);
  });
});

describe('signature', () => {
  it('verifies its own signature and rejects tampering', () => {
    const body = '{"a":1}';
    const sig = signPayload('s3cret', body);
    expect(verifySignature('s3cret', body, sig)).toBe(true);
    expect(verifySignature('s3cret', '{"a":2}', sig)).toBe(false);
    expect(verifySignature('other', body, sig)).toBe(false);
  });
  it('rejects old timestamps', () => {
    const sig = signPayload('s', 'x', Math.floor(Date.now() / 1000) - 3600);
    expect(verifySignature('s', 'x', sig)).toBe(false);
  });
});

describe('canonicalJson / cursor', () => {
  it('is key-order independent', () => expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 })));
  it('round-trips cursors and rejects garbage', () => {
    expect(decodeCursor(encodeCursor({ before: 10, asOf: 99 }))).toEqual({ before: 10, asOf: 99 });
    expect(() => decodeCursor('nope')).toThrow();
  });
});

describe('csvEscape', () => {
  it('neutralises spreadsheet formulas', () => {
    expect(csvEscape('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    expect(csvEscape('+1')).toBe("'+1");
    expect(csvEscape('-5,acct_x')).toBe(`"'-5,acct_x"`);
    expect(csvEscape('@SUM(A1)')).toBe("'@SUM(A1)");
  });
  it('leaves normal values and numbers alone', () => {
    expect(csvEscape('ref-1,acct_a,100')).toBe('"ref-1,acct_a,100"');
    expect(csvEscape(-5)).toBe('-5');
    expect(csvEscape('plain')).toBe('plain');
  });
});

describe('trace context', () => {
  it('continues an incoming traceparent', () => {
    expect(traceIdFrom('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
  });
  it('ignores missing, malformed and all-zero headers', () => {
    expect(traceIdFrom(undefined)).toBeNull();
    expect(traceIdFrom('garbage')).toBeNull();
    expect(traceIdFrom('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull();
  });
  it('emits a header that parses back to the same trace id, with a fresh span', () => {
    const id = newTraceId();
    const a = traceparent(id);
    expect(traceIdFrom(a)).toBe(id);
    expect(traceparent(id)).not.toBe(a);
  });
});
