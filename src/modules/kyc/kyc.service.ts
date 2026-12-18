import type { KycType, PrismaClient, User } from '@prisma/client';
import type { AppConfig } from '../../config/env.js';
import type { KycProvider } from '../../providers/kyc/types.js';
import { KycProviderError } from '../../providers/kyc/types.js';
import type { EmailService } from '../../services/email.service.js';
import { hmacHex, safeEqual, sha256 } from '../../lib/crypto.js';
import { AppError, badRequest, conflict, notFound, serviceUnavailable } from '../../lib/errors.js';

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
    if (before.kycStatus !== status) {
      await this.prisma.auditLog.create({
        data: {
          userId,
          action: 'kyc.status_change',
          resourceType: 'User',
          resourceId: userId,
          metadata: { from: before.kycStatus, to: status },
        },
      });
    }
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

  /**
   * Dojah webhook callback.
   *
   * Dojah signs every delivery with `x-dojah-signature`: the lowercase hex
   * HMAC-SHA256 of the exact raw request body, keyed with the webhook secret
   * for the subscription (not the API secret key). Verified in constant time
   * before parsing or storing anything. Replays of the same raw delivery are
   * de-duplicated through WebhookEvent (provider+eventId where the eventId is
   * SHA-256 of the authenticated raw body).
   *
   * A callback never promotes a verification to VERIFIED from its status
   * field alone: a provider callback claiming success is recorded as
   * REQUIRES_REVIEW until the direct verification flow confirms it.
   */
  async handleCallback(
    rawBody: string,
    signature: string | undefined,
  ): Promise<{ processed: boolean; duplicate?: boolean; status?: string }> {
    const secret = this.config.dojahWebhookSecret;
    if (!secret) {
      throw serviceUnavailable('kyc_webhook_not_configured', 'DOJAH_WEBHOOK_SECRET is not configured.');
    }
    if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) {
      throw new AppError(401, 'invalid_signature', 'Invalid callback signature.');
    }
    const expected = hmacHex(secret, rawBody);
    if (!safeEqual(signature.toLowerCase(), expected)) {
      throw new AppError(401, 'invalid_signature', 'Invalid callback signature.');
    }

    let payload: { providerReference?: unknown; reference?: unknown; status?: unknown; verified?: unknown; type?: unknown; eventId?: unknown };
    try {
      payload = JSON.parse(rawBody) as typeof payload;
    } catch {
      throw badRequest('invalid_payload', 'Callback body is not valid JSON.');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw badRequest('invalid_payload', 'Callback body must be a JSON object.');
    }
    const ref = payload.providerReference ?? payload.reference;
    if (typeof ref !== 'string' || ref.trim().length === 0 || ref.length > 200) {
      throw badRequest('invalid_payload', 'providerReference is required.');
    }
    if (payload.status !== undefined && typeof payload.status !== 'string') {
      throw badRequest('invalid_payload', 'status must be a string.');
    }
    if (payload.verified !== undefined && typeof payload.verified !== 'boolean') {
      throw badRequest('invalid_payload', 'verified must be a boolean.');
    }
    const rawStatus = typeof payload.status === 'string' ? payload.status.toUpperCase() : '';
    const allowedStatuses = [
      '',
      'PENDING',
      'VERIFIED',
      'SUCCESS',
      'SUCCESSFUL',
      'APPROVED',
      'REJECTED',
      'FAILED',
      'DECLINED',
      'REQUIRES_REVIEW',
      'PENDING_REVIEW',
      'MANUAL_REVIEW',
    ];
    if (!allowedStatuses.includes(rawStatus)) {
      throw badRequest('invalid_payload', 'Unsupported callback status.');
    }

    const eventId = sha256(rawBody);
    const existingEvent = await this.prisma.webhookEvent.findUnique({
      where: { provider_eventId: { provider: 'dojah', eventId } },
    });
    if (existingEvent) {
      return { processed: false, duplicate: true, status: existingEvent.status };
    }

    const verification = await this.prisma.kycVerification.findFirst({
      where: { providerReference: ref },
      orderBy: { createdAt: 'desc' },
    });
    if (!verification) throw notFound('Verification not found.');

    // Never downgrade a VERIFIED record. A success claim from a callback is
    // not sufficient to become VERIFIED: direct provider verification is
    // required, so it is routed to manual review instead.
    let status: 'REJECTED' | 'REQUIRES_REVIEW' | 'PENDING' = 'PENDING';
    const claimsSuccess =
      payload.verified === true || ['VERIFIED', 'SUCCESS', 'SUCCESSFUL', 'APPROVED'].includes(rawStatus);
    if (claimsSuccess) {
      status = 'REQUIRES_REVIEW';
    } else if (['REJECTED', 'FAILED', 'DECLINED'].includes(rawStatus)) {
      status = 'REJECTED';
    } else if (['REQUIRES_REVIEW', 'PENDING_REVIEW', 'MANUAL_REVIEW'].includes(rawStatus)) {
      status = 'REQUIRES_REVIEW';
    }

    if (verification.status !== 'VERIFIED') {
      await this.prisma.kycVerification.update({
        where: { id: verification.id },
        data: { status, reviewedAt: new Date() },
      });
    }
    await this.prisma.webhookEvent.create({
      data: {
        provider: 'dojah',
        eventId,
        eventType: 'kyc.callback',
        payload: { providerReference: ref, status: rawStatus || null, type: typeof payload.type === 'string' ? payload.type.slice(0, 100) : null },
        status: 'PROCESSED',
        processedAt: new Date(),
        attempts: 1,
        lastAttemptAt: new Date(),
      },
    });
    await this.recomputeUserStatus(verification.userId);
    await this.prisma.auditLog.create({
      data: {
        userId: verification.userId,
        action: 'kyc.callback',
        resourceType: 'KycVerification',
        resourceId: verification.id,
        metadata: { outcome: status, duplicate: false },
      },
    });
    return { processed: true, status };
  }
}

export function ensureNotAlreadyVerified(_user: User): void {
  // Placeholder helper kept for clarity; re-verification is allowed by design.
  void conflict;
}
