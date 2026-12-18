import crypto from 'node:crypto';
import type { PrismaClient, WalletStatus, WalletType } from '@prisma/client';
import { AppError, conflict, notFound, serviceUnavailable, unprocessable } from '../../lib/errors.js';
import { LedgerService } from '../../services/ledger.service.js';
import type { PaymentProvider } from '../../providers/payment/types.js';
import { ProviderApiError } from '../../providers/payment/types.js';

export type IdentityInput = { type: 'BVN' | 'NIN'; number: string };

export class WalletService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly provider?: PaymentProvider,
  ) {}

  /**
   * Reserve a HePaid wallet that holds this savings wallet's money at the
   * provider. Split savings are then moved into it from the collection
   * account through the payment sandbox. The BVN/NIN is passed through to the
   * provider and never stored.
   */
  private async reserveProviderWallet(userId: string, walletId: string, name: string, identity: IdentityInput) {
    if (!this.provider?.configured) {
      throw serviceUnavailable(
        'payment_provider_not_configured',
        'Payment provider credentials are not configured. Set HEPAID_SECRET_KEY.',
      );
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw notFound();
    const reference = `pssav_${walletId.replace(/-/g, '')}`;
    const fullName = `${user.firstName} ${user.lastName}`.trim();
    try {
      const result = await this.provider.createCollectionAccount({
        reference,
        // A separate provider customer per savings wallet: HePaid allows one open wallet per customer.
        customer: { email: user.email, name: fullName, externalId: `${user.id}:savings:${walletId}` },
        accountName: `${fullName} ${name}`.slice(0, 100),
        identity,
        metadata: { userId: user.id, walletId, purpose: 'savings' },
      });
      if (result.status === 'FAILED') {
        throw unprocessable('provider_wallet_failed', result.failureReason ?? 'The provider could not open the wallet.');
      }
      return { reference, providerWalletId: result.providerWalletId, accounts: result.accounts };
    } catch (err) {
      if (err instanceof ProviderApiError) {
        if (err.code === 'not_configured') throw serviceUnavailable('payment_provider_not_configured', err.message);
        if (!err.definitive) {
          throw new AppError(502, 'payment_provider_error', `Payment provider error: ${err.message}`);
        }
        throw unprocessable(`provider_${err.code}`, `Payment provider refused the savings wallet: ${err.message}`);
      }
      throw err;
    }
  }

  async create(userId: string, input: { name: string; type?: WalletType; identity?: IdentityInput }) {
    const id = crypto.randomUUID();
    const provider = input.identity
      ? await this.reserveProviderWallet(userId, id, input.name.trim(), input.identity)
      : null;
    return this.prisma.$transaction(async (tx) => {
      const wallet = await tx.wallet.create({
        data: {
          id,
          userId,
          name: input.name.trim(),
          type: input.type ?? 'SAVINGS',
          ...(provider
            ? {
                providerReference: provider.reference,
                providerWalletId: provider.providerWalletId,
                providerAccounts: provider.accounts as unknown as object,
              }
            : {}),
        },
      });
      const ledger = new LedgerService(tx);
      await ledger.ensureWalletAccount(wallet.id, userId, wallet.name);
      return wallet;
    });
  }

  /** Back an existing wallet with a provider wallet so split savings move through the sandbox. */
  async attachProviderWallet(userId: string, id: string, identity: IdentityInput) {
    const wallet = await this.get(userId, id);
    if (wallet.providerReference) {
      throw conflict('provider_wallet_exists', 'This wallet is already backed by a provider wallet.');
    }
    if (wallet.status !== 'ACTIVE') throw conflict('wallet_inactive', 'Activate the wallet first.');
    const provider = await this.reserveProviderWallet(userId, id, wallet.name, identity);
    return this.prisma.wallet.update({
      where: { id },
      data: {
        providerReference: provider.reference,
        providerWalletId: provider.providerWalletId,
        providerAccounts: provider.accounts as unknown as object,
      },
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
