import { describe, expect, it } from 'vitest';
import {
  HePaidPayloadError,
  computeHePaidCreditedAmount,
  parseHePaidFeePaidBy,
  parseHePaidMinorUnits,
} from '../../src/providers/payment/hepaid-fee.js';

describe('HePaid fee accounting helpers', () => {
  it('deducts the fee when the recipient bears it (wallet.credited sample)', () => {
    // Official sample: amountPaid 2,300,000, fee 46,000, feePaidBy Recipient,
    // wallet balance available 2,254,000.
    expect(
      computeHePaidCreditedAmount({
        amountPaid: 2_300_000n,
        fee: 46_000n,
        feePaidBy: 'RECIPIENT',
        walletTopUp: true,
      }),
    ).toBe(2_254_000n);
  });

  it('credits the whole amountPaid when the organization bears the fee', () => {
    expect(
      computeHePaidCreditedAmount({
        amountPaid: 2_300_000n,
        fee: 46_000n,
        feePaidBy: 'ORGANIZATION',
        walletTopUp: true,
      }),
    ).toBe(2_300_000n);
  });

  it('credits the full amountPaid when the fee is zero, even without feePaidBy', () => {
    expect(
      computeHePaidCreditedAmount({
        amountPaid: 60_000_000n,
        fee: 0n,
        feePaidBy: null,
        walletTopUp: true,
      }),
    ).toBe(60_000_000n);
  });

  it('uses amountPaid less fee for virtual account credits', () => {
    expect(
      computeHePaidCreditedAmount({
        amountPaid: 2_300_000n,
        fee: 46_000n,
        feePaidBy: null,
        walletTopUp: false,
      }),
    ).toBe(2_254_000n);
  });

  it('refuses missing or malformed fee information instead of assuming gross is available', () => {
    expect(() =>
      computeHePaidCreditedAmount({
        amountPaid: 2_300_000n,
        fee: 46_000n,
        feePaidBy: null,
        walletTopUp: true,
      }),
    ).toThrow(HePaidPayloadError);

    expect(() =>
      computeHePaidCreditedAmount({
        amountPaid: 1_000n,
        fee: 2_000n,
        feePaidBy: 'RECIPIENT',
        walletTopUp: true,
      }),
    ).toThrow(HePaidPayloadError);

    expect(() =>
      computeHePaidCreditedAmount({
        amountPaid: 1_000n,
        fee: -1n,
        feePaidBy: 'RECIPIENT',
        walletTopUp: true,
      }),
    ).toThrow(HePaidPayloadError);
  });

  it('rejects fractional kobo, negative values, strings and unknown fee payers', () => {
    expect(() => parseHePaidMinorUnits(100.5, 'fee')).toThrow(HePaidPayloadError);
    expect(() => parseHePaidMinorUnits(-1, 'fee')).toThrow(HePaidPayloadError);
    expect(() => parseHePaidMinorUnits(undefined, 'fee')).toThrow(HePaidPayloadError);
    expect(() => parseHePaidMinorUnits('100', 'fee')).toThrow(HePaidPayloadError);
    expect(() => parseHePaidMinorUnits(Number.NaN, 'fee')).toThrow(HePaidPayloadError);
    expect(() => parseHePaidFeePaidBy('Sender')).toThrow(HePaidPayloadError);
  });

  it('parses integer minor units exactly', () => {
    expect(parseHePaidMinorUnits(0, 'fee')).toBe(0n);
    expect(parseHePaidMinorUnits(59_899_999, 'amountPaid')).toBe(59_899_999n);
    expect(parseHePaidFeePaidBy('Recipient')).toBe('RECIPIENT');
    expect(parseHePaidFeePaidBy('Organization')).toBe('ORGANIZATION');
    expect(parseHePaidFeePaidBy(null)).toBeNull();
  });
});
