/** 1% platform fee, rounded half-up to the nearest cent. Integer math only. */
export function platformFee(amountCents: number): number {
  return Math.floor((amountCents + 50) / 100);
}
export const ESCROW_ACCOUNT_ID = 'platform_fee_escrow';
