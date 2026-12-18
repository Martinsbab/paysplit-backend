import type { Beneficiary, BeneficiaryStatus, PrismaClient } from '@prisma/client';
import type { PaymentProvider } from '../../providers/payment/types.js';
import { ProviderApiError } from '../../providers/payment/types.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';

export class BeneficiaryService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly provider: PaymentProvider,
  ) {}

  async list(userId: string): Promise<Beneficiary[]> {
    return this.prisma.beneficiary.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });
  }

  async get(userId: string, id: string): Promise<Beneficiary> {
    const b = await this.prisma.beneficiary.findFirst({ where: { id, userId } });
    if (!b) throw notFound('Beneficiary not found.');
    return b;
  }

  private async resolve(
    bankCode: string,
    accountNumber: string,
  ): Promise<{ status: BeneficiaryStatus; resolvedAccountName: string | null; message: string | null }> {
    if (!this.provider.configured) {
      return { status: 'UNVERIFIED', resolvedAccountName: null, message: 'Payment provider not configured; account not validated.' };
    }
    try {
      const res = await this.provider.resolveBankAccount(bankCode, accountNumber);
      return { status: 'VALIDATED', resolvedAccountName: res.accountName, message: null };
    } catch (err) {
      if (err instanceof ProviderApiError) {
        if (err.definitive) {
          throw unprocessable(
            'bank_account_validation_failed',
            `Bank account could not be validated: ${err.message}`,
          );
        }
        return {
          status: 'UNVERIFIED',
          resolvedAccountName: null,
          message: `Account validation unavailable: ${err.code}`,
        };
      }
      return { status: 'UNVERIFIED', resolvedAccountName: null, message: 'Account validation unavailable.' };
    }
  }

  async create(
    userId: string,
    input: { name: string; bankCode: string; bankName?: string; accountNumber: string },
  ) {
    const existing = await this.prisma.beneficiary.findFirst({
      where: { userId, bankCode: input.bankCode, accountNumber: input.accountNumber },
    });
    if (existing) {
      throw conflict('beneficiary_exists', 'This beneficiary is already saved.', { beneficiaryId: existing.id });
    }
    const resolved = await this.resolve(input.bankCode, input.accountNumber);
    return this.prisma.beneficiary.create({
      data: {
        userId,
        name: input.name.trim(),
        bankCode: input.bankCode.trim(),
        bankName: input.bankName?.trim() || null,
        accountNumber: input.accountNumber.trim(),
        resolvedAccountName: resolved.resolvedAccountName,
        validationStatus: resolved.status,
        validationMessage: resolved.message,
      },
    });
  }

  async validate(userId: string, id: string) {
    const b = await this.get(userId, id);
    const resolved = await this.resolve(b.bankCode, b.accountNumber);
    return this.prisma.beneficiary.update({
      where: { id },
      data: {
        resolvedAccountName: resolved.resolvedAccountName,
        validationStatus: resolved.status,
        validationMessage: resolved.message,
      },
    });
  }

  async update(
    userId: string,
    id: string,
    input: { name?: string; bankCode?: string; bankName?: string; accountNumber?: string },
  ) {
    const existing = await this.get(userId, id);
    const bankCode = input.bankCode ?? existing.bankCode;
    const accountNumber = input.accountNumber ?? existing.accountNumber;
    const accountChanged = bankCode !== existing.bankCode || accountNumber !== existing.accountNumber;
    const resolved = accountChanged
      ? await this.resolve(bankCode, accountNumber)
      : {
          status: existing.validationStatus,
          resolvedAccountName: existing.resolvedAccountName,
          message: existing.validationMessage,
        };
    if (accountChanged) {
      const duplicate = await this.prisma.beneficiary.findFirst({
        where: { userId, bankCode, accountNumber, NOT: { id } },
      });
      if (duplicate) throw conflict('beneficiary_exists', 'This beneficiary is already saved.');
    }
    return this.prisma.beneficiary.update({
      where: { id },
      data: {
        ...(input.name ? { name: input.name.trim() } : {}),
        ...(input.bankName !== undefined ? { bankName: input.bankName?.trim() || null } : {}),
        bankCode,
        accountNumber,
        resolvedAccountName: resolved.resolvedAccountName,
        validationStatus: resolved.status,
        validationMessage: resolved.message,
      },
    });
  }

  async remove(userId: string, id: string) {
    await this.get(userId, id);
    const inRules = await this.prisma.splitRuleItem.count({ where: { beneficiaryId: id } });
    if (inRules > 0) {
      throw conflict(
        'beneficiary_in_use',
        'This beneficiary is referenced by a split rule. Remove the rule first.',
      );
    }
    const hasHistory =
      (await this.prisma.splitAllocation.count({ where: { beneficiaryId: id } })) > 0 ||
      (await this.prisma.transfer.count({ where: { beneficiaryId: id } })) > 0;
    if (hasHistory) {
      throw conflict(
        'beneficiary_has_history',
        'Beneficiaries with transfer history cannot be deleted.',
      );
    }
    await this.prisma.beneficiary.delete({ where: { id } });
    return { deleted: true };
  }
}
