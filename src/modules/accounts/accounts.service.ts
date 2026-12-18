import type { PrismaClient } from '@prisma/client';
import type { PaymentProvider } from '../../providers/payment/types.js';
import { ProviderApiError } from '../../providers/payment/types.js';
import { conflict, notFound, serviceUnavailable, unprocessable } from '../../lib/errors.js';
import { randomToken } from '../../lib/crypto.js';

export class CollectionAccountService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly provider: PaymentProvider,
  ) {}

  async create(
    userId: string,
    input: {
      accountName?: string;
      identity?: { type: 'BVN' | 'NIN'; number: string };
    },
  ) {
    if (!this.provider.configured) {
      throw serviceUnavailable(
        'payment_provider_not_configured',
        'Payment provider credentials are not configured. Set HEPAID_SECRET_KEY.',
      );
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw notFound();

    const existing = await this.prisma.collectionAccount.findFirst({
      where: { userId, status: { in: ['ACTIVE', 'PENDING'] } },
    });
    if (existing) {
      throw conflict(
        'collection_account_exists',
        'You already have an active collection account.',
        { collectionAccountId: existing.id },
      );
    }

    const reference = `pscol_${userId.replace(/-/g, '').slice(0, 12)}_${randomToken(4)}`;
    const fullName = `${user.firstName} ${user.lastName}`.trim();

    try {
      const result = await this.provider.createCollectionAccount({
        reference,
        customer: {
          email: user.email,
          name: fullName,
          externalId: user.id,
          phone: user.phone ?? undefined,
        },
        accountName: input.accountName ?? fullName,
        identity: input.identity,
        metadata: { userId: user.id },
      });
      return this.prisma.collectionAccount.create({
        data: {
          userId,
          provider: this.provider.name,
          providerReference: reference,
          providerWalletId: result.providerWalletId,
          accountName: result.accountName,
          accounts: result.accounts as unknown as object,
          status: result.status,
          failureReason: result.failureReason ?? null,
        },
      });
    } catch (err) {
      if (err instanceof ProviderApiError) {
        if (err.code === 'identity_required') {
          throw unprocessable(
            'identity_required',
            'The payment provider requires your BVN or NIN to reserve an account. Resubmit with an identity object.',
          );
        }
        if (err.code === 'not_configured') {
          throw serviceUnavailable('payment_provider_not_configured', err.message);
        }
        await this.prisma.collectionAccount.create({
          data: {
            userId,
            provider: this.provider.name,
            providerReference: reference,
            accountName: input.accountName ?? fullName,
            accounts: [],
            status: 'FAILED',
            failureReason: `${err.code}: ${err.message}`.slice(0, 500),
          },
        });
        throw new (await import('../../lib/errors.js')).AppError(
          502,
          'payment_provider_error',
          `Payment provider rejected the account request: ${err.message}`,
        );
      }
      throw err;
    }
  }

  async list(userId: string) {
    return this.prisma.collectionAccount.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async get(userId: string, id: string) {
    const account = await this.prisma.collectionAccount.findFirst({ where: { id, userId } });
    if (!account) throw notFound('Collection account not found.');
    return account;
  }
}
