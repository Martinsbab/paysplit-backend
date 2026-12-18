/**
 * Money helpers. All NGN amounts are integers in kobo (1 NGN = 100 kobo).
 * No floating point arithmetic is used for any financial value.
 */

export const KOBO_PER_NAIRA = 100n;
export const BPS_DENOMINATOR = 10_000n; // 100% in basis points

export function assertKobo(value: unknown, field = 'amountKobo'): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error(`${field} must not be negative`);
    return value;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer in kobo`);
  }
  return BigInt(value);
}

export function formatNaira(kobo: bigint): string {
  const negative = kobo < 0n;
  const abs = negative ? -kobo : kobo;
  const naira = abs / KOBO_PER_NAIRA;
  const rem = abs % KOBO_PER_NAIRA;
  return `${negative ? '-' : ''}${naira.toString()}.${rem.toString().padStart(2, '0')}`;
}

export function nairaToKobo(naira: number | string): bigint {
  const str = typeof naira === 'number' ? naira.toFixed(2) : naira.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(str)) {
    throw new Error('Invalid naira amount');
  }
  const [whole, frac = ''] = str.split('.');
  return BigInt(whole) * KOBO_PER_NAIRA + BigInt(frac.padEnd(2, '0'));
}
