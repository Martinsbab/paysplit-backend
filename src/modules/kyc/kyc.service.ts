import type { KycType, PrismaClient, User } from '@prisma/client';
import type { AppConfig } from '../../config/env.js';
import type { KycProvider } from '../../providers/kyc/types.js';
import { KycProviderError } from '../../providers/kyc/types.js';
import type { EmailService } from '../../services/email.service.js';
import { hmacHex } from '../../lib/crypto.js';
import { badRequest, conflict, notFound, serviceUnavailable } from '../../lib/errors.js';

export type KycStatus = 'UNVERIFIED' | 'PENDING' | 'VERIFIED' | 'REJECTED' | 'REQUIRES_REVIEW';

export function resolveKycStatus(
  verifications: { type: KycType; status: string }[],
): KycStatus {
  const latest = new Map<string, string>();
  for (const v of verifications) {
    // Callers pass records sorted newest first; keep the most recent per type.
    if (!latest.has(v.type)) latest.set(v.type, v.status);
  }
  const idStatuses = [latest.get('NIN'), latest.get('BVN')].filter(Boolean) as string[];
  const liveness = latest.get('LIVENESS');
  const hasVerifiedId = idStatuses.includes('VERIFIED');
  if (hasVerifiedId && liveness === 'VERIFIED') return 'VERIFIED';
  if (latest.size === 0) return 'UNVERIFIED';
  if ([...latest.values()].includes('REQUIRES_REVIEW')) return 'REQUIRES_REVIEW';
  if (idStatuses.includes('PENDING') || liveness === 'PENDING' || hasVerifiedId) return 'PENDING';
  if ([...latest.values()].includes('REJECTED')) return 'REJECTED';
  return 'UNVERIFIED';
}

export class KycService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: AppConfig,
    private readonly provider: KycProvider,
    private readonly email: EmailService,
  ) {}

  private assertConfigured(): void {
    if (!this.provider.configured) {
      throw serviceUnavailable(
        'kyc_provider_not_configured',
        'KYC provider credentials are not configured. Set DOJAH_APP_ID and DOJAH_SECRET_KEY.',
      );
    }
  }

  private identifierHash(type: string, value: string): string {
    return hmacHex(this.config.hashPepper, `${type}:${value}`);
  }

  private async recomputeUserStatus(userId: string): Promise<KycStatus> {
    const verifications = await this.prisma.kycVerification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { type: true, status: true },
    });
    const status = resolveKycStatus(verifications);
    const before = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        kycStatus: status,
        kycVerifiedAt: status === 'VERIFIED' ? (before.kycVerifiedAt ?? new Date()) : before.kycVerifiedAt,
      },
    });
    if (before.kycStatus !== status && ['VERIFIED', 'REJECTED', 'REQUIRES_REVIEW'].includes(status)) {
      await this.email.send({
        to: before.email,
        userId: before.id,
        template: 'kyc_result',
        subject: `PaySplit KYC status: ${status}`,
        text: `Hello ${before.firstName},\n\nYour PaySplit identity verification status is now: ${status}.\n\nYou can view details in the app.`,
      });
    }
    return status;
  }

  private async submit(
    userId: string,
    type: KycType,
    identifier: string,
    run: () => Promise<{
      status: 'VERIFIED' | 'REJECTED' | 'REQUIRES_REVIEW' | 'PENDING';
      providerReference?: string;
      message?: string;
      metadata?: Record<string, unknown>;
    }>,
    meta: { last4?: string } = {},
  ) {
    this.assertConfigured();
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw notFound();

    const verification = await this.prisma.kycVerification.create({
      data: {
        userId,
        type,
        status: 'PENDING',
        provider: this.provider.name,
        identifierHash: this.identifierHash(type, identifier),
        identifierLast4: meta.last4 ?? identifier.slice(-4),
      },
    });

    try {
      const result = await run();
      await this.prisma.kycVerification.update({
        where: { id: verification.id },
        data: {
          status: result.status,
          providerReference: result.providerReference ?? null,
          failureReason: result.status === 'VERIFIED' ? null : (result.message ?? null),
          providerMetadata: (result.metadata ?? {}) as object,
          reviewedAt: new Date(),
        },
      });
    } catch (err) {
      const isProviderErr = err instanceof KycProviderError;
      const message = isProviderErr ? `${err.code}: ${err.message}` : 'Verification provider error.';
      await this.prisma.kycVerification.update({
        where: { id: verification.id },
        data: {
          status: 'PENDING',
          failureReason: message.slice(0, 500),
        },
      });
      await this.recomputeUserStatus(userId);
      throw serviceUnavailable(
        'kyc_provider_error',
        `KYC provider request failed: ${message}`,
      );
    }

    const userStatus = await this.recomputeUserStatus(userId);
    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'kyc.submit',
        resourceType: 'KycVerification',
        resourceId: verification.id,
        metadata: { type },
      },
    });
    const updated = await this.prisma.kycVerification.findUniqueOrThrow({ where: { id: verification.id } });
    return {
      verification: {
        id: updated.id,
        type: updated.type,
        status: updated.status,
        provider: updated.provider,
        providerReference: updated.providerReference,
        identifierLast4: updated.identifierLast4,
        failureReason: updated.failureReason,
        submittedAt: updated.submittedAt,
        reviewedAt: updated.reviewedAt,
      },
      kycStatus: userStatus,
    };
  }

  async submitNin(userId: string, nin: string) {
    if (!/^\d{11}$/.test(nin)) throw badRequest('invalid_nin', 'NIN must be an 11-digit number.');
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return this.submit(userId, 'NIN', nin, () =>
      this.provider.verifyNin({ nin, firstName: user.firstName, lastName: user.lastName }),
    );
  }

  async submitBvn(userId: string, bvn: string, dob?: string) {
    if (!/^\d{11}$/.test(bvn)) throw badRequest('invalid_bvn', 'BVN must be an 11-digit number.');
    const user: User = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    return this.submit(userId, 'BVN', bvn, () =>
      this.provider.verifyBvn({ bvn, firstName: user.firstName, lastName: user.lastName, dob }),
    );
  }

  async submitLiveness(userId: string, imageBase64: string) {
    const image = imageBase64.replace(/^data:image\/[a-z]+;base64,/, '');
    if (image.length < 100) throw badRequest('invalid_image', 'A Base64 selfie image is required.');
    return this.submit(userId, 'LIVENESS', image, () => this.provider.liveness({ imageBase64: image }), {
      last4: '****',
    });
  }

  async getStatus(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw notFound();
    const verifications = await this.prisma.kycVerification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    return {
      kycStatus: user.kycStatus,
      verifiedAt: user.kycVerifiedAt,
      limits: {
        maxSalaryEventKobo: Number(this.config.kycUnverifiedMaxSalaryKobo),
        beneficiaryDisbursementAllowed: user.kycStatus === 'VERIFIED',
        appliesToUnverified: user.kycStatus !== 'VERIFIED',
      },
      verifications: verifications.map((v) => ({
        id: v.id,
        type: v.type,
        status: v.status,
        provider: v.provider,
        providerReference: v.providerReference,
        identifierLast4: v.identifierLast4,
        failureReason: v.failureReason,
        submittedAt: v.submittedAt,
        reviewedAt: v.reviewedAt,
      })),
    };
  }

  async handleCallback(
    payload: { providerReference?: string; reference?: string; status?: string; verified?: boolean; type?: string },
    signature: string | undefined,
  ): Promise<{ processed: boolean }> {
    const secret = this.config.dojahWebhookSecret;
    if (!secret) {
      throw serviceUnavailable('kyc_webhook_not_configured', 'DOJAH_WEBHOOK_SECRET is not configured.');
    }
    if (!signature || signature !== secret) {
      throw new (await import('../../lib/errors.js')).AppError(401, 'invalid_signature', 'Invalid callback signature.');
    }
    const ref = payload.providerReference ?? payload.reference;
    if (!ref) throw badRequest('invalid_payload', 'providerReference is required.');
    const verification = await this.prisma.kycVerification.findFirst({
      where: { providerReference: ref },
      orderBy: { createdAt: 'desc' },
    });
    if (!verification) throw notFound('Verification not found.');
    let status: 'VERIFIED' | 'REJECTED' | 'REQUIRES_REVIEW' | 'PENDING' = 'PENDING';
    const raw = (payload.status ?? '').toUpperCase();
    if (payload.verified === true || ['VERIFIED', 'SUCCESS', 'SUCCESSFUL', 'APPROVED'].includes(raw)) {
      status = 'VERIFIED';
    } else if (['REJECTED', 'FAILED', 'DECLINED'].includes(raw)) {
      status = 'REJECTED';
    } else if (['REQUIRES_REVIEW', 'PENDING_REVIEW', 'MANUAL_REVIEW'].includes(raw)) {
      status = 'REQUIRES_REVIEW';
    }
    await this.prisma.kycVerification.update({
      where: { id: verification.id },
      data: { status, reviewedAt: new Date() },
    });
    await this.recomputeUserStatus(verification.userId);
    return { processed: true };
  }
}

export function ensureNotAlreadyVerified(_user: User): void {
  // Placeholder helper kept for clarity; re-verification is allowed by design.
  void conflict;
}
