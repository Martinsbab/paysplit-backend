/**
 * PaySplit allocation engine.
 * Pure, deterministic, integer-kobo arithmetic. No floating point.
 */

export type AllocationTypeInput = 'FIXED' | 'PERCENTAGE';
export type RuleTargetTypeInput = 'BENEFICIARY' | 'WALLET';

export interface EngineRuleItem {
  id: string;
  type: AllocationTypeInput;
  /** FIXED: amount in kobo. PERCENTAGE: basis points (10000 = 100%). */
  value: bigint;
  targetType: RuleTargetTypeInput;
  beneficiaryId?: string | null;
  walletId?: string | null;
  priority: number;
  active: boolean;
  targetName?: string;
}

export interface ComputedAllocation {
  ruleItemId: string | null;
  kind: RuleTargetTypeInput;
  type: AllocationTypeInput;
  value: bigint;
  amount: bigint;
  priority: number;
  targetName: string;
  beneficiaryId?: string | null;
  walletId?: string | null;
}

export interface SkippedRule {
  ruleItemId: string;
  reason: string;
}

export interface SplitComputation {
  totalAmount: bigint;
  allocations: ComputedAllocation[];
  skipped: SkippedRule[];
  totalAllocated: bigint;
  retained: bigint;
  percentageTotalBps: bigint;
}

export interface SplitLimits {
  /** Maximum salary event amount allowed for this user's KYC tier. */
  maxAmountKobo?: bigint;
  /** Whether beneficiary disbursement is allowed for this user's KYC tier. */
  allowBeneficiary?: boolean;
}

export type SplitEngineErrorCode =
  | 'INVALID_AMOUNT'
  | 'INVALID_RULE'
  | 'INVALID_PERCENTAGE'
  | 'PERCENTAGE_EXCEEDS_100'
  | 'ALLOCATIONS_EXCEED_FUNDS'
  | 'KYC_LIMIT_EXCEEDED'
  | 'KYC_BENEFICIARY_BLOCKED'
  | 'TARGET_INACTIVE';

export class SplitEngineError extends Error {
  readonly code: SplitEngineErrorCode;
  readonly statusCode = 422;
  constructor(code: SplitEngineErrorCode, message: string) {
    super(message);
    this.name = 'SplitEngineError';
    this.code = code;
  }
}

export const BPS = 10_000n;

export function computeSplit(
  amount: bigint,
  items: EngineRuleItem[],
  limits: SplitLimits = {},
): SplitComputation {
  if (amount <= 0n) {
    throw new SplitEngineError('INVALID_AMOUNT', 'Salary amount must be greater than zero.');
  }
  if (limits.maxAmountKobo !== undefined && amount > limits.maxAmountKobo) {
    throw new SplitEngineError(
      'KYC_LIMIT_EXCEEDED',
      'This salary event exceeds the limit for your current KYC tier. Complete KYC verification to raise the limit.',
    );
  }

  const indexed = items.map((item, index) => ({ item, index }));
  const skipped: SkippedRule[] = [];
  const active = indexed.filter(({ item }) => {
    if (!item.active) {
      skipped.push({ ruleItemId: item.id, reason: 'INACTIVE' });
      return false;
    }
    return true;
  });

  // Deterministic order: lower priority number first, then original rule order.
  active.sort((a, b) => a.item.priority - b.item.priority || a.index - b.index);

  // Validate rules before computing anything.
  let percentageTotal = 0n;
  let fixedTotal = 0n;
  for (const { item } of active) {
    if (item.type === 'FIXED') {
      if (item.value <= 0n) {
        throw new SplitEngineError('INVALID_RULE', `Rule ${item.id}: fixed amount must be greater than zero.`);
      }
      fixedTotal += item.value;
    } else if (item.type === 'PERCENTAGE') {
      if (item.value <= 0n || item.value > BPS) {
        throw new SplitEngineError(
          'INVALID_PERCENTAGE',
          `Rule ${item.id}: percentage must be between 0.01% and 100%.`,
        );
      }
      percentageTotal += item.value;
    } else {
      throw new SplitEngineError('INVALID_RULE', `Rule ${item.id}: unsupported allocation type.`);
    }

    if (item.targetType === 'BENEFICIARY' && !item.beneficiaryId) {
      throw new SplitEngineError('INVALID_RULE', `Rule ${item.id}: a beneficiary is required.`);
    }
    if (item.targetType === 'WALLET' && !item.walletId) {
      throw new SplitEngineError('INVALID_RULE', `Rule ${item.id}: a wallet is required.`);
    }
  }

  if (percentageTotal > BPS) {
    throw new SplitEngineError(
      'PERCENTAGE_EXCEEDS_100',
      'Total percentage across active rules must not exceed 100%.',
    );
  }
  if (fixedTotal > amount) {
    throw new SplitEngineError(
      'ALLOCATIONS_EXCEED_FUNDS',
      'Fixed allocations exceed the incoming salary amount.',
    );
  }

  if (limits.allowBeneficiary === false) {
    const hasBeneficiary = active.some(({ item }) => item.targetType === 'BENEFICIARY');
    if (hasBeneficiary) {
      throw new SplitEngineError(
        'KYC_BENEFICIARY_BLOCKED',
        'Beneficiary disbursement is blocked until KYC verification is successful.',
      );
    }
  }

  // Percentage allocations are a percentage of the gross incoming salary.
  // Round down each one, then distribute the leftover kobo deterministically
  // (largest fractional remainder first, tie-break by priority order).
  const percentItems = active
    .map((entry, order) => ({ entry, order }))
    .filter(({ entry }) => entry.item.type === 'PERCENTAGE')
    .map(({ entry, order }) => {
      const numerator = amount * entry.item.value;
      const floor = numerator / BPS;
      const remainder = numerator % BPS;
      return { entry, order, floor, remainder, extra: 0n };
    });

  // Target total for all percentage rules: floor(amount * totalBps / 10000).
  // Largest-remainder rounding distributes the leftover kobo (always fewer
  // than the number of percentage rules) so the total is exact.
  const totalPercentBps = percentItems.reduce((sum, p) => sum + p.entry.item.value, 0n);
  const targetPercentTotal = (amount * totalPercentBps) / BPS;
  if (fixedTotal + targetPercentTotal > amount) {
    throw new SplitEngineError(
      'ALLOCATIONS_EXCEED_FUNDS',
      'Allocations exceed the incoming salary amount.',
    );
  }
  const allocatedPercent = percentItems.reduce((sum, p) => sum + p.floor, 0n);
  let leftover = targetPercentTotal - allocatedPercent;
  if (leftover < 0n) {
    throw new SplitEngineError(
      'ALLOCATIONS_EXCEED_FUNDS',
      'Allocations exceed the incoming salary amount.',
    );
  }

  const roundingOrder = [...percentItems].sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    if (a.entry.item.priority !== b.entry.item.priority) {
      return a.entry.item.priority - b.entry.item.priority;
    }
    return a.order - b.order;
  });
  for (const p of roundingOrder) {
    if (leftover <= 0n) break;
    p.extra = 1n;
    leftover -= 1n;
  }
  const extraByRule = new Map(percentItems.map((p) => [p.entry.item.id, p.extra]));

  const allocations: ComputedAllocation[] = active.map(({ item }) => {
    let value: bigint;
    if (item.type === 'FIXED') {
      value = item.value;
    } else {
      const floor = (amount * item.value) / BPS;
      value = floor + (extraByRule.get(item.id) ?? 0n);
    }
    return {
      ruleItemId: item.id,
      kind: item.targetType,
      type: item.type,
      value: item.value,
      amount: value,
      priority: item.priority,
      targetName: item.targetName ?? (item.targetType === 'WALLET' ? 'Wallet' : 'Beneficiary'),
      beneficiaryId: item.beneficiaryId ?? null,
      walletId: item.walletId ?? null,
    };
  });

  const totalAllocated = allocations.reduce((sum, a) => sum + a.amount, 0n);
  if (totalAllocated > amount) {
    throw new SplitEngineError(
      'ALLOCATIONS_EXCEED_FUNDS',
      'Allocations exceed the incoming salary amount.',
    );
  }
  const retained = amount - totalAllocated;

  // Defensive invariant check.
  if (totalAllocated + retained !== amount) {
    throw new SplitEngineError('INVALID_RULE', 'Allocation reconciliation failed.');
  }

  return {
    totalAmount: amount,
    allocations,
    skipped,
    totalAllocated,
    retained,
    percentageTotalBps: percentageTotal,
  };
}
