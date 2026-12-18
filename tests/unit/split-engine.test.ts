import { describe, expect, it } from 'vitest';
import {
  computeSplit,
  SplitEngineError,
  type EngineRuleItem,
} from '../../src/modules/splits/split-engine.js';

const KOBO = 100n;
const NGN = (n: number) => BigInt(n) * KOBO;

function item(partial: Partial<EngineRuleItem> & { id: string }): EngineRuleItem {
  return {
    type: 'FIXED',
    value: 100n,
    targetType: 'WALLET',
    walletId: 'w1',
    priority: 100,
    active: true,
    ...partial,
  };
}

function expectEngineError(fn: () => unknown, code: string) {
  try {
    fn();
    throw new Error('Expected SplitEngineError');
  } catch (err) {
    expect(err).toBeInstanceOf(SplitEngineError);
    expect((err as SplitEngineError).code).toBe(code);
  }
}

describe('split engine — fixed allocations', () => {
  it('allocates fixed amounts and calculates the remaining balance', () => {
    const result = computeSplit(NGN(600_000), [
      item({ id: 'mother', value: NGN(100_000), targetType: 'BENEFICIARY', beneficiaryId: 'b1', walletId: null, priority: 1, targetName: 'Mother' }),
      item({ id: 'brother', value: NGN(50_000), targetType: 'BENEFICIARY', beneficiaryId: 'b2', walletId: null, priority: 2, targetName: 'Brother' }),
      item({ id: 'savings', value: NGN(200_000), priority: 3, targetName: 'Savings' }),
    ]);
    expect(result.allocations.map((a) => a.amount)).toEqual([NGN(100_000), NGN(50_000), NGN(200_000)]);
    expect(result.totalAllocated).toBe(NGN(350_000));
    expect(result.retained).toBe(NGN(250_000));
    expect(result.totalAllocated + result.retained).toBe(NGN(600_000));
  });

  it('rejects fixed allocations that exceed the salary', () => {
    expectEngineError(
      () => computeSplit(NGN(100), [item({ id: 'a', value: NGN(101) })]),
      'ALLOCATIONS_EXCEED_FUNDS',
    );
  });
});

describe('split engine — percentage allocations', () => {
  it('allocates percentages of gross salary', () => {
    const result = computeSplit(NGN(600_000), [
      item({ id: 'p10', type: 'PERCENTAGE', value: 1000n, targetName: 'A' }),
      item({ id: 'p25', type: 'PERCENTAGE', value: 2500n, targetName: 'B' }),
    ]);
    expect(result.allocations.map((a) => a.amount)).toEqual([NGN(60_000), NGN(150_000)]);
    expect(result.retained).toBe(NGN(390_000));
    expect(result.percentageTotalBps).toBe(3500n);
  });

  it('rejects percentages above 100% in total', () => {
    expectEngineError(
      () =>
        computeSplit(NGN(100_000), [
          item({ id: 'a', type: 'PERCENTAGE', value: 6000n }),
          item({ id: 'b', type: 'PERCENTAGE', value: 4001n }),
        ]),
      'PERCENTAGE_EXCEEDS_100',
    );
  });

  it('rejects a percentage above 100% on a single rule', () => {
    expectEngineError(
      () => computeSplit(NGN(100_000), [item({ id: 'a', type: 'PERCENTAGE', value: 10001n })]),
      'INVALID_PERCENTAGE',
    );
  });

  it('handles the mixed 600,000 NGN example exactly', () => {
    // 10% destination A = 60,000; mother 100,000; brother 50,000; savings 200,000; retained 190,000
    const result = computeSplit(NGN(600_000), [
      item({ id: 'a', type: 'PERCENTAGE', value: 1000n, priority: 1, targetName: 'Destination A' }),
      item({ id: 'mother', type: 'FIXED', value: NGN(100_000), targetType: 'BENEFICIARY', beneficiaryId: 'b1', walletId: null, priority: 2, targetName: 'Mother' }),
      item({ id: 'brother', type: 'FIXED', value: NGN(50_000), targetType: 'BENEFICIARY', beneficiaryId: 'b2', walletId: null, priority: 3, targetName: 'Brother' }),
      item({ id: 'savings', type: 'FIXED', value: NGN(200_000), priority: 4, targetName: 'Savings' }),
    ]);
    expect(result.allocations.map((a) => a.amount)).toEqual([
      NGN(60_000),
      NGN(100_000),
      NGN(50_000),
      NGN(200_000),
    ]);
    expect(result.retained).toBe(NGN(190_000));
    expect(result.totalAllocated).toBe(NGN(410_000));
  });
});

describe('split engine — rounding determinism', () => {
  it('rounds down then distributes leftover kobo by largest remainder', () => {
    // 10001 kobo: 33.33% -> 3333.3333 (floor 3333, rem 3333)
    //             66.67% -> 6667.6667 (floor 6667, rem 6667)
    // floors sum to 10000, 1 kobo leftover goes to the larger remainder (66.67%).
    const result = computeSplit(10001n, [
      item({ id: 'low', type: 'PERCENTAGE', value: 3333n, priority: 1 }),
      item({ id: 'high', type: 'PERCENTAGE', value: 6667n, priority: 2 }),
    ]);
    expect(result.allocations.map((a) => a.amount)).toEqual([3333n, 6668n]);
    expect(result.totalAllocated).toBe(10001n);
    expect(result.retained).toBe(0n);
  });

  it('breaks equal remainders by priority', () => {
    // 3 x 33.33% (99.99%) of 2 kobo: all floor to 0 with equal remainder 6666,
    // target total is 1 kobo and goes to the highest-priority rule (lowest number).
    const result = computeSplit(2n, [
      item({ id: 'third', type: 'PERCENTAGE', value: 3333n, priority: 30 }),
      item({ id: 'first', type: 'PERCENTAGE', value: 3333n, priority: 10 }),
      item({ id: 'second', type: 'PERCENTAGE', value: 3333n, priority: 20 }),
    ]);
    const byId = Object.fromEntries(result.allocations.map((a) => [a.ruleItemId, a.amount]));
    expect(byId.first).toBe(1n);
    expect(byId.second).toBe(0n);
    expect(byId.third).toBe(0n);
    expect(result.totalAllocated).toBe(1n);
    expect(result.retained).toBe(1n);
  });

  it('allocates 3 x 33.33% of 100 kobo to the exact percentage total (99 kobo)', () => {
    const result = computeSplit(100n, [
      item({ id: 'a', type: 'PERCENTAGE', value: 3333n, priority: 1 }),
      item({ id: 'b', type: 'PERCENTAGE', value: 3333n, priority: 2 }),
      item({ id: 'c', type: 'PERCENTAGE', value: 3333n, priority: 3 }),
    ]);
    expect(result.allocations.map((a) => a.amount)).toEqual([33n, 33n, 33n]);
    expect(result.retained).toBe(1n);
  });

  it('is deterministic across repeated runs', () => {
    const items = [
      item({ id: 'a', type: 'PERCENTAGE', value: 3300n, priority: 2 }),
      item({ id: 'b', type: 'PERCENTAGE', value: 3300n, priority: 1 }),
      item({ id: 'c', type: 'PERCENTAGE', value: 3300n, priority: 3 }),
      item({ id: 'd', type: 'FIXED', value: 7n, priority: 0 }),
    ];
    const first = computeSplit(1000n, items);
    for (let i = 0; i < 25; i += 1) {
      const next = computeSplit(1000n, items);
      expect(next.allocations.map((a) => a.amount.toString())).toEqual(first.allocations.map((a) => a.amount.toString()));
      expect(next.retained).toBe(first.retained);
    }
  });

  it('never exceeds the available funds with many percentages', () => {
    const items = Array.from({ length: 7 }, (_, i) =>
      item({ id: `p${i}`, type: 'PERCENTAGE', value: 1428n, priority: i + 1 }),
    ); // 99.96%
    for (const amount of [1n, 7n, 99n, 101n, 12345n]) {
      const result = computeSplit(amount, items);
      expect(result.totalAllocated).toBeLessThanOrEqual(amount);
      expect(result.totalAllocated + result.retained).toBe(amount);
      expect(result.allocations.reduce((s, a) => s + a.amount, 0n)).toBe(result.totalAllocated);
    }
  });
});

describe('split engine — rules, priorities, limits', () => {
  it('skips inactive rules', () => {
    const result = computeSplit(NGN(10_000), [
      item({ id: 'active', value: NGN(1_000), priority: 1 }),
      item({ id: 'inactive', value: NGN(5_000), priority: 2, active: false }),
    ]);
    expect(result.allocations).toHaveLength(1);
    expect(result.allocations[0].ruleItemId).toBe('active');
    expect(result.skipped).toEqual([{ ruleItemId: 'inactive', reason: 'INACTIVE' }]);
    expect(result.retained).toBe(NGN(9_000));
  });

  it('orders allocations by priority (lower number first)', () => {
    const result = computeSplit(NGN(10_000), [
      item({ id: 'later', value: NGN(100), priority: 50 }),
      item({ id: 'first', value: NGN(100), priority: 10 }),
    ]);
    expect(result.allocations.map((a) => a.ruleItemId)).toEqual(['first', 'later']);
  });

  it('rejects invalid amounts and rules', () => {
    expectEngineError(() => computeSplit(0n, []), 'INVALID_AMOUNT');
    expectEngineError(() => computeSplit(-5n, []), 'INVALID_AMOUNT');
    expectEngineError(() => computeSplit(NGN(100), [item({ id: 'a', value: 0n })]), 'INVALID_RULE');
    expectEngineError(
      () => computeSplit(NGN(100), [item({ id: 'a', value: 100n, targetType: 'BENEFICIARY', beneficiaryId: null, walletId: null })]),
      'INVALID_RULE',
    );
    expectEngineError(
      () => computeSplit(NGN(100), [item({ id: 'a', value: 100n, targetType: 'WALLET', walletId: null })]),
      'INVALID_RULE',
    );
  });

  it('enforces KYC tier limits', () => {
    expectEngineError(
      () => computeSplit(NGN(50_001), [], { maxAmountKobo: NGN(50_000) }),
      'KYC_LIMIT_EXCEEDED',
    );
    expectEngineError(
      () =>
        computeSplit(NGN(10_000), [
          item({ id: 'm', value: NGN(100), targetType: 'BENEFICIARY', beneficiaryId: 'b1', walletId: null }),
        ], { allowBeneficiary: false }),
      'KYC_BENEFICIARY_BLOCKED',
    );
    const ok = computeSplit(NGN(50_000), [item({ id: 's', value: NGN(1_000) })], {
      maxAmountKobo: NGN(50_000),
      allowBeneficiary: false,
    });
    expect(ok.retained).toBe(NGN(49_000));
  });

  it('rejects fixed + percentage combinations that exceed funds', () => {
    expectEngineError(
      () =>
        computeSplit(NGN(100_000), [
          item({ id: 'fixed', value: NGN(70_000), priority: 1 }),
          item({ id: 'pct', type: 'PERCENTAGE', value: 5000n, priority: 2 }),
        ]),
      'ALLOCATIONS_EXCEED_FUNDS',
    );
    // Exactly using all funds is allowed.
    const exact = computeSplit(NGN(100_000), [
      item({ id: 'fixed', value: NGN(70_000), priority: 1 }),
      item({ id: 'pct', type: 'PERCENTAGE', value: 3000n, priority: 2 }),
    ]);
    expect(exact.retained).toBe(0n);
    expect(exact.totalAllocated).toBe(NGN(100_000));
  });
});
