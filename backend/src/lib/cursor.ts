/** Opaque keyset cursor: { before: last id seen, asOf: high-water mark pinned on page 1 }. */
export type Cursor = { before: number; asOf: number };

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

export function decodeCursor(s: string | undefined): Cursor | null {
  if (!s) return null;
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString());
    if (Number.isSafeInteger(c.before) && Number.isSafeInteger(c.asOf)) return c;
  } catch {}
  throw new Error('invalid cursor');
}
