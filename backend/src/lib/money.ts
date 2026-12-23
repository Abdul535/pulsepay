/**
 * 1% platform fee, rounded half-up to the nearest cent. Integer math only (no floats near money).
 * e.g. 1000 -> 10, 1049 -> 10, 1050 -> 11, 49 -> 0 (tiny payouts pay no fee).
 */
export function platformFee(amountCents: number): number {
  return Math.floor((amountCents + 50) / 100);
}
export const ESCROW_ACCOUNT_ID = 'platform_fee_escrow';
