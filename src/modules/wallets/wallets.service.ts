import type { PrismaClient, WalletStatus, WalletType } from '@prisma/client';
import { conflict, notFound } from '../../lib/errors.js';
import { LedgerService } from '../../services/ledger.service.js';

export class WalletService {
  constructor(private readonly prisma: PrismaClient) {}

  async create(userId: string, input: { name: string; type?: WalletType }) {
    return this.prisma.$transaction(async (tx) => {
      const wallet = await tx.wallet.create({
        data: { userId, name: input.name.trim(), type: input.type ?? 'SAVINGS' },
      });
      const ledger = new LedgerService(tx);
      await ledger.ensureWalletAccount(wallet.id, userId, wallet.name);
      return wallet;
    });
  }

  async list(userId: string) {
    return this.prisma.wallet.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });
  }

  async get(userId: string, id: string) {
    const wallet = await this.prisma.wallet.findFirst({ where: { id, userId } });
    if (!wallet) throw notFound('Wallet not found.');
    return wallet;
  }

  async update(
    userId: string,
    id: string,
    input: { name?: string; status?: WalletStatus; type?: WalletType },
  ) {
    await this.get(userId, id);
    if (input.status === 'INACTIVE') {
      return this.deactivate(userId, id);
    }
    return this.prisma.wallet.update({
      where: { id },
      data: {
        ...(input.name ? { name: input.name.trim() } : {}),
        ...(input.type ? { type: input.type } : {}),
        ...(input.status === 'ACTIVE' ? { status: 'ACTIVE' } : {}),
      },
    });
  }

  async deactivate(userId: string, id: string) {
    const wallet = await this.get(userId, id);
    if (wallet.balance !== 0n) {
      throw conflict('wallet_not_empty', 'A wallet with a non-zero balance cannot be deactivated.');
    }
    const pending = await this.prisma.splitAllocation.count({
      where: { walletId: id, status: 'PENDING' },
    });
    if (pending > 0) {
      throw conflict('wallet_has_pending_allocations', 'Wallet has pending allocations.');
    }
    const ruleUse = await this.prisma.splitRuleItem.count({
      where: {
        walletId: id,
        active: true,
        splitRule: { userId },
      },
    });
    if (ruleUse > 0 && wallet.status === 'ACTIVE') {
      throw conflict(
        'wallet_in_use',
        'Remove this wallet from active split rules before deactivating it.',
      );
    }
    return this.prisma.wallet.update({ where: { id }, data: { status: 'INACTIVE' } });
  }

  async balance(userId: string, id: string) {
    const wallet = await this.get(userId, id);
    const ledger = new LedgerService(this.prisma);
    const ledgerBalance = await ledger.accountBalance(`WALLET:${wallet.id}`);
    return {
      walletId: wallet.id,
      currency: wallet.currency,
      balanceKobo: wallet.balance,
      ledgerBalanceKobo: ledgerBalance,
      reconciled: wallet.balance === ledgerBalance,
      status: wallet.status,
    };
  }

  async transactions(userId: string, id: string) {
    await this.get(userId, id);
    return this.prisma.walletTransaction.findMany({
      where: { walletId: id, userId },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }
}
