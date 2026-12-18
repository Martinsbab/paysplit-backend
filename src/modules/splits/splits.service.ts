import type { PrismaClient, SplitRule } from '@prisma/client';
import type { AppConfig } from '../../config/env.js';
import {
  computeSplit,
  SplitEngineError,
  type EngineRuleItem,
  type SplitComputation,
  type SplitLimits,
} from './split-engine.js';
import { badRequest, conflict, notFound, unprocessable } from '../../lib/errors.js';

export interface RuleItemInput {
  type: 'FIXED' | 'PERCENTAGE';
  /** FIXED: kobo. PERCENTAGE: basis points (10000 = 100%). */
  value: number | bigint;
  targetType: 'BENEFICIARY' | 'WALLET';
  beneficiaryId?: string | null;
  walletId?: string | null;
  priority?: number;
  active?: boolean;
}

export interface RuleItemView {
  id: string;
  type: 'FIXED' | 'PERCENTAGE';
  value: bigint;
  targetType: 'BENEFICIARY' | 'WALLET';
  beneficiaryId: string | null;
  walletId: string | null;
  priority: number;
  active: boolean;
  targetName: string;
}

export class SplitRuleService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: AppConfig,
  ) {}

  private limitsFor(kycStatus: string): SplitLimits {
    const verified = kycStatus === 'VERIFIED';
    return {
      maxAmountKobo: verified ? undefined : BigInt(this.config.kycUnverifiedMaxSalaryKobo),
      allowBeneficiary: verified,
    };
  }

  private async validateItems(
    userId: string,
    kycStatus: string,
    items: RuleItemInput[],
  ): Promise<
    {
      type: 'FIXED' | 'PERCENTAGE';
      value: bigint;
      targetType: 'BENEFICIARY' | 'WALLET';
      beneficiaryId: string | null;
      walletId: string | null;
      priority: number;
      active: boolean;
    }[]
  > {
    if (!items || items.length === 0) {
      throw badRequest('empty_rule', 'A split rule needs at least one item.');
    }
    if (items.length > 50) throw badRequest('too_many_rules', 'A rule can have at most 50 items.');

    let percentTotal = 0n;
    const normalized = [] as {
      type: 'FIXED' | 'PERCENTAGE';
      value: bigint;
      targetType: 'BENEFICIARY' | 'WALLET';
      beneficiaryId: string | null;
      walletId: string | null;
      priority: number;
      active: boolean;
    }[];

    for (const [index, item] of items.entries()) {
      let value: bigint;
      try {
        value = BigInt(item.value);
      } catch {
        throw badRequest('invalid_rule', `Item ${index + 1}: value must be an integer.`);
      }
      if (item.type === 'FIXED') {
        if (value <= 0n) {
          throw badRequest('invalid_rule', `Item ${index + 1}: fixed amount must be greater than zero.`);
        }
      } else if (item.type === 'PERCENTAGE') {
        if (value <= 0n || value > 10_000n) {
          throw badRequest(
            'invalid_rule',
            `Item ${index + 1}: percentage value is in basis points and must be between 1 and 10000.`,
          );
        }
        if (item.active !== false) percentTotal += value;
      } else {
        throw badRequest('invalid_rule', `Item ${index + 1}: type must be FIXED or PERCENTAGE.`);
      }

      const active = item.active !== false;
      const priority = Number.isInteger(item.priority) ? (item.priority as number) : 100;
      if (priority < 0 || priority > 100000) {
        throw badRequest('invalid_rule', `Item ${index + 1}: priority must be between 0 and 100000.`);
      }

      if (item.targetType === 'BENEFICIARY') {
        if (!item.beneficiaryId) {
          throw badRequest('invalid_rule', `Item ${index + 1}: beneficiaryId is required.`);
        }
        const beneficiary = await this.prisma.beneficiary.findFirst({
          where: { id: item.beneficiaryId, userId },
        });
        if (!beneficiary) {
          throw badRequest('invalid_rule', `Item ${index + 1}: beneficiary not found.`);
        }
        if (active && kycStatus !== 'VERIFIED') {
          throw unprocessable(
            'kyc_required_for_beneficiary',
            'Complete KYC verification before adding beneficiary disbursement rules.',
          );
        }
        normalized.push({
          type: item.type,
          value,
          targetType: 'BENEFICIARY',
          beneficiaryId: item.beneficiaryId,
          walletId: null,
          priority,
          active,
        });
      } else if (item.targetType === 'WALLET') {
        if (!item.walletId) {
          throw badRequest('invalid_rule', `Item ${index + 1}: walletId is required.`);
        }
        const wallet = await this.prisma.wallet.findFirst({ where: { id: item.walletId, userId } });
        if (!wallet) throw badRequest('invalid_rule', `Item ${index + 1}: wallet not found.`);
        if (active && wallet.status !== 'ACTIVE') {
          throw badRequest('invalid_rule', `Item ${index + 1}: wallet is inactive.`);
        }
        normalized.push({
          type: item.type,
          value,
          targetType: 'WALLET',
          beneficiaryId: null,
          walletId: item.walletId,
          priority,
          active,
        });
      } else {
        throw badRequest('invalid_rule', `Item ${index + 1}: targetType must be BENEFICIARY or WALLET.`);
      }
    }

    if (percentTotal > 10_000n) {
      throw badRequest(
        'percentage_exceeds_100',
        'Total active percentage allocations must not exceed 100% (10000 basis points).',
      );
    }
    return normalized;
  }

  private async viewItems(ruleId: string): Promise<RuleItemView[]> {
    const items = await this.prisma.splitRuleItem.findMany({
      where: { splitRuleId: ruleId },
      include: { beneficiary: true, wallet: true },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    });
    return items.map((i) => ({
      id: i.id,
      type: i.type,
      value: i.value,
      targetType: i.targetType,
      beneficiaryId: i.beneficiaryId,
      walletId: i.walletId,
      priority: i.priority,
      active: i.active,
      targetName:
        i.targetType === 'BENEFICIARY'
          ? (i.beneficiary?.name ?? 'Beneficiary')
          : (i.wallet?.name ?? 'Wallet'),
    }));
  }

  private toView(rule: SplitRule, items: RuleItemView[]) {
    return { ...rule, items };
  }

  async create(
    userId: string,
    kycStatus: string,
    input: { name: string; isDefault?: boolean; items: RuleItemInput[] },
  ) {
    const items = await this.validateItems(userId, kycStatus, input.items);
    const existingCount = await this.prisma.splitRule.count({ where: { userId } });
    const makeDefault = input.isDefault === true || existingCount === 0;
    const rule = await this.prisma.$transaction(async (tx) => {
      if (makeDefault) {
        await tx.splitRule.updateMany({ where: { userId }, data: { isDefault: false } });
      }
      return tx.splitRule.create({
        data: {
          userId,
          name: input.name.trim(),
          isDefault: makeDefault,
          items: {
            create: items.map((i) => ({
              type: i.type,
              value: i.value,
              targetType: i.targetType,
              beneficiaryId: i.beneficiaryId,
              walletId: i.walletId,
              priority: i.priority,
              active: i.active,
            })),
          },
        },
      });
    });
    return this.toView(rule, await this.viewItems(rule.id));
  }

  async list(userId: string) {
    const rules = await this.prisma.splitRule.findMany({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
    return Promise.all(rules.map(async (r) => this.toView(r, await this.viewItems(r.id))));
  }

  async get(userId: string, id: string) {
    const rule = await this.prisma.splitRule.findFirst({ where: { id, userId } });
    if (!rule) throw notFound('Split rule not found.');
    return this.toView(rule, await this.viewItems(rule.id));
  }

  async update(
    userId: string,
    kycStatus: string,
    id: string,
    input: { name?: string; isDefault?: boolean; items?: RuleItemInput[] },
  ) {
    const rule = await this.prisma.splitRule.findFirst({ where: { id, userId } });
    if (!rule) throw notFound('Split rule not found.');
    const items = input.items
      ? await this.validateItems(userId, kycStatus, input.items)
      : undefined;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (input.isDefault === true) {
        await tx.splitRule.updateMany({ where: { userId }, data: { isDefault: false } });
      }
      if (items) {
        await tx.splitRuleItem.deleteMany({ where: { splitRuleId: id } });
      }
      return tx.splitRule.update({
        where: { id },
        data: {
          ...(input.name ? { name: input.name.trim() } : {}),
          ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
          ...(items
            ? {
                items: {
                  create: items.map((i) => ({
                    type: i.type,
                    value: i.value,
                    targetType: i.targetType,
                    beneficiaryId: i.beneficiaryId,
                    walletId: i.walletId,
                    priority: i.priority,
                    active: i.active,
                  })),
                },
              }
            : {}),
        },
      });
    });
    return this.toView(updated, await this.viewItems(updated.id));
  }

  async remove(userId: string, id: string) {
    const rule = await this.prisma.splitRule.findFirst({ where: { id, userId } });
    if (!rule) throw notFound('Split rule not found.');
    const wasDefault = rule.isDefault;
    await this.prisma.splitRule.delete({ where: { id } });
    if (wasDefault) {
      const next = await this.prisma.splitRule.findFirst({
        where: { userId },
        orderBy: { createdAt: 'asc' },
      });
      if (next) {
        await this.prisma.splitRule.update({ where: { id: next.id }, data: { isDefault: true } });
      }
    }
    return { deleted: true };
  }

  /** Load the default rule (or first rule) as engine items. Returns null when the user has no rule. */
  async loadDefaultRuleItems(
    userId: string,
  ): Promise<{ ruleId: string | null; ruleName: string | null; items: EngineRuleItem[] }> {
    let rule = await this.prisma.splitRule.findFirst({
      where: { userId, isDefault: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!rule) {
      rule = await this.prisma.splitRule.findFirst({
        where: { userId },
        orderBy: { createdAt: 'asc' },
      });
    }
    if (!rule) return { ruleId: null, ruleName: null, items: [] };
    const items = await this.prisma.splitRuleItem.findMany({
      where: { splitRuleId: rule.id },
      include: { beneficiary: true, wallet: true },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    });
    return {
      ruleId: rule.id,
      ruleName: rule.name,
      items: items.map((i) => ({
        id: i.id,
        type: i.type,
        value: i.value,
        targetType: i.targetType,
        beneficiaryId: i.beneficiaryId,
        walletId: i.walletId,
        priority: i.priority,
        active: i.active,
        targetName:
          i.targetType === 'BENEFICIARY'
            ? (i.beneficiary?.name ?? 'Beneficiary')
            : (i.wallet?.name ?? 'Wallet'),
      })),
    };
  }

  compute(items: EngineRuleItem[], amount: bigint, limits: SplitLimits): SplitComputation {
    return computeSplit(amount, items, limits);
  }

  async preview(userId: string, kycStatus: string, ruleId: string, amountKobo: bigint) {
    const rule = await this.prisma.splitRule.findFirst({ where: { id: ruleId, userId } });
    if (!rule) throw notFound('Split rule not found.');
    const items = await this.loadDefaultRuleItems(userId);
    // Preview the requested rule specifically.
    const ruleItemsRaw = await this.prisma.splitRuleItem.findMany({
      where: { splitRuleId: ruleId },
      include: { beneficiary: true, wallet: true },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    });
    const ruleItems: EngineRuleItem[] = ruleItemsRaw.map((i) => ({
      id: i.id,
      type: i.type,
      value: i.value,
      targetType: i.targetType,
      beneficiaryId: i.beneficiaryId,
      walletId: i.walletId,
      priority: i.priority,
      active: i.active,
      targetName:
        i.targetType === 'BENEFICIARY'
          ? (i.beneficiary?.name ?? 'Beneficiary')
          : (i.wallet?.name ?? 'Wallet'),
    }));
    void items;
    try {
      const computation = computeSplit(amountKobo, ruleItems, this.limitsFor(kycStatus));
      return { ruleId: rule.id, ruleName: rule.name, amountKobo, ...serializeComputation(computation) };
    } catch (err) {
      if (err instanceof SplitEngineError) {
        throw unprocessable(err.code, err.message);
      }
      throw err;
    }
  }
}

export function serializeComputation(c: SplitComputation) {
  return {
    allocations: c.allocations.map((a) => ({
      ruleItemId: a.ruleItemId,
      kind: a.kind,
      type: a.type,
      value: a.value,
      amountKobo: a.amount,
      priority: a.priority,
      targetName: a.targetName,
      beneficiaryId: a.beneficiaryId ?? null,
      walletId: a.walletId ?? null,
    })),
    skipped: c.skipped,
    totalAllocatedKobo: c.totalAllocated,
    retainedKobo: c.retained,
    percentageTotalBps: c.percentageTotalBps,
  };
}

export function ensureRuleNameAvailable(): void {
  void conflict;
}
