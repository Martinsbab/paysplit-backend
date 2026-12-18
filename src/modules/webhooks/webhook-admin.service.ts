import type { PrismaClient, Prisma, WebhookStatus } from '@prisma/client';
import type { AppConfig } from '../../config/env.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import type { WebhookHandleResult, WebhookService } from './webhooks.service.js';

export interface AdminActor {
  userId: string;
}

export interface AdminWebhookListQuery {
  status?: WebhookStatus;
  eventType?: string;
  from?: Date;
  to?: Date;
  minAttempts?: number;
  maxAttempts?: number;
  dueForRetry?: boolean;
  failed?: boolean;
  requiresInvestigation?: boolean;
  page: number;
  limit: number;
}

export interface SafeWebhookMetadata {
  id: string;
  provider: string;
  providerEventId: string;
  eventType: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastAttemptAt: Date | null;
  nextAttemptAt: Date | null;
  createdAt: Date;
  processedAt: Date | null;
  lastErrorCategory: string | null;
  lastError: string | null;
  locked: boolean;
  lockStale: boolean;
  lockedAt: Date | null;
  manualRetryCount: number;
  lastManualRetryBy: string | null;
  lastManualRetryReason: string | null;
  lastManualRetryAt: Date | null;
}

interface RawPayload {
  id?: string;
  type?: string;
  createdAt?: string;
  mode?: string;
  data?: Record<string, any>;
}

/** Build an allow-listed, redacted summary of the stored payload. */
function summarizePayload(payload: unknown): Record<string, unknown> {
  const p = (payload ?? {}) as RawPayload;
  const data = p.data ?? {};
  const tx = (data.transaction ?? {}) as Record<string, any>;
  const summary: Record<string, unknown> = {
    id: p.id ?? null,
    type: p.type ?? null,
    createdAt: p.createdAt ?? null,
    mode: p.mode ?? null,
  };
  if (tx && typeof tx === 'object' && Object.keys(tx).length > 0) {
    summary.transaction = {
      id: tx.id ?? null,
      reference: tx.reference ?? null,
      status: tx.status ?? null,
      amount: tx.amount ?? null,
      amountPaid: tx.amountPaid ?? null,
      fee: tx.fee ?? null,
      feePaidBy: tx.feePaidBy ?? null,
      currency: tx.currency ?? null,
      // Sender personal data is redacted.
      senderAccountNumberLast4: tx.sender?.accountNumber ? String(tx.sender.accountNumber).slice(-4) : null,
      senderNameRedacted: tx.sender?.accountName ? true : false,
    };
  }
  if (data.reference || data.status || data.id) {
    summary.transfer = {
      id: data.id ?? null,
      reference: data.reference ?? null,
      status: data.status ?? null,
      failureReason: typeof data.failureReason === 'string' ? data.failureReason.slice(0, 200) : null,
    };
  }
  if (data.message) summary.message = String(data.message).slice(0, 200);
  return summary;
}

export class AdminWebhookService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: AppConfig,
    private readonly webhooks: WebhookService,
  ) {}

  /**
   * Service-layer authorization. Even if a caller reaches this service from a
   * route that forgot its preHandler, the actor's current role is checked
   * against the database.
   */
  async assertAdmin(actor: AdminActor): Promise<void> {
    if (!actor || !actor.userId) throw forbidden('Administrator role is required.', 'admin_required');
    const user = await this.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { id: true, role: true, isActive: true },
    });
    if (!user || !user.isActive || user.role !== 'ADMIN') {
      throw forbidden('Administrator role is required.', 'admin_required');
    }
  }

  private get staleBefore(): Date {
    return new Date(Date.now() - this.webhooks.retryPolicy.staleLockMs);
  }

  private toMetadata(row: {
    id: string;
    provider: string;
    eventId: string;
    eventType: string;
    status: string;
    attempts: number;
    lastAttemptAt: Date | null;
    nextAttemptAt: Date | null;
    createdAt: Date;
    processedAt: Date | null;
    error: string | null;
    errorCategory: string | null;
    lockedAt: Date | null;
    manualRetryCount: number;
    lastManualRetryBy: string | null;
    lastManualRetryReason: string | null;
    lastManualRetryAt: Date | null;
  }): SafeWebhookMetadata {
    const staleBefore = this.staleBefore;
    return {
      id: row.id,
      provider: row.provider,
      providerEventId: row.eventId,
      eventType: row.eventType,
      status: row.status,
      attempts: row.attempts,
      maxAttempts: this.webhooks.retryPolicy.maxAttempts,
      lastAttemptAt: row.lastAttemptAt,
      nextAttemptAt: row.nextAttemptAt,
      createdAt: row.createdAt,
      processedAt: row.processedAt,
      lastErrorCategory: row.errorCategory,
      lastError: row.error,
      locked: row.lockedAt !== null,
      lockStale: row.lockedAt !== null && row.lockedAt < staleBefore,
      lockedAt: row.lockedAt,
      manualRetryCount: row.manualRetryCount,
      lastManualRetryBy: row.lastManualRetryBy,
      lastManualRetryReason: row.lastManualRetryReason,
      lastManualRetryAt: row.lastManualRetryAt,
    };
  }

  async list(actor: AdminActor, query: AdminWebhookListQuery) {
    await this.assertAdmin(actor);
    const now = new Date();
    const where: Prisma.WebhookEventWhereInput = {};
    if (query.status) where.status = query.status;
    if (query.eventType) where.eventType = query.eventType;
    if (query.from || query.to) {
      where.createdAt = {
        ...(query.from ? { gte: query.from } : {}),
        ...(query.to ? { lte: query.to } : {}),
      };
    }
    if (query.minAttempts !== undefined || query.maxAttempts !== undefined) {
      where.attempts = {
        ...(query.minAttempts !== undefined ? { gte: query.minAttempts } : {}),
        ...(query.maxAttempts !== undefined ? { lte: query.maxAttempts } : {}),
      };
    }
    if (query.dueForRetry) {
      where.status = { in: ['RECEIVED', 'RETRYING'] };
      where.AND = [
        { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
        { OR: [{ lockedAt: null }, { lockedAt: { lt: this.staleBefore } }] },
        { attempts: { lt: this.webhooks.retryPolicy.maxAttempts } },
      ];
    }
    if (query.failed) where.status = 'FAILED';
    if (query.requiresInvestigation) {
      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
        {
          OR: [
            { status: 'FAILED' },
            { errorCategory: 'retry_exhausted' },
            { AND: [{ lockedAt: { not: null } }, { lockedAt: { lt: this.staleBefore } }] },
          ],
        },
      ];
    }
    const skip = (query.page - 1) * query.limit;
    const [rows, total] = await Promise.all([
      this.prisma.webhookEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: query.limit,
      }),
      this.prisma.webhookEvent.count({ where }),
    ]);
    return {
      items: rows.map((row) => this.toMetadata(row)),
      pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) },
    };
  }

  async detail(actor: AdminActor, id: string) {
    await this.assertAdmin(actor);
    const row = await this.prisma.webhookEvent.findUnique({
      where: { id },
      include: {
        attemptsHistory: { orderBy: { startedAt: 'desc' }, take: 50 },
      },
    });
    if (!row) throw notFound('Webhook event not found.');

    const payload = row.payload as unknown as RawPayload;
    const txReference = payload?.data?.transaction?.reference as string | undefined;
    const transferReference = payload?.data?.reference as string | undefined;

    let salaryEvent: { id: string; providerReference: string; status: string } | null = null;
    if (txReference) {
      salaryEvent = await this.prisma.salaryEvent.findUnique({
        where: { provider_providerReference: { provider: row.provider, providerReference: txReference } },
        select: { id: true, providerReference: true, status: true },
      });
    }
    let transfer: { id: string; providerReference: string; status: string } | null = null;
    if (transferReference) {
      transfer = await this.prisma.transfer.findUnique({
        where: { providerReference: transferReference },
        select: { id: true, providerReference: true, status: true },
      });
    }

    return {
      event: this.toMetadata(row),
      payloadSummary: summarizePayload(row.payload),
      related: { salaryEvent, transfer },
      processingHistory: row.attemptsHistory.map((a) => ({
        id: a.id,
        attemptNumber: a.attemptNumber,
        trigger: a.trigger,
        status: a.status,
        errorCategory: a.errorCategory,
        error: a.error,
        actorUserId: a.actorUserId,
        reason: a.reason,
        startedAt: a.startedAt,
        finishedAt: a.finishedAt,
      })),
      retryPolicy: this.webhooks.retryPolicy,
    };
  }

  /**
   * Explicit, audited manual retry by an administrator. It uses the same
   * atomic claim and idempotent processing pipeline as automatic retries, so
   * it cannot bypass signature/verification controls or duplicate money.
   */
  async retry(actor: AdminActor, id: string, reason: string, ip?: string) {
    await this.assertAdmin(actor);
    const cleanReason = (reason ?? '').trim();
    if (cleanReason.length < 3 || cleanReason.length > 500) {
      throw badRequest('invalid_reason', 'A retry reason between 3 and 500 characters is required.');
    }

    const existing = await this.prisma.webhookEvent.findUnique({ where: { id } });
    if (!existing) throw notFound('Webhook event not found.');
    if (existing.lockedAt && existing.lockedAt >= this.staleBefore) {
      throw conflict('webhook_locked', 'Webhook event is currently locked by another worker.');
    }
    if (existing.status !== 'FAILED' && existing.status !== 'RETRYING') {
      throw conflict(
        'webhook_not_retryable',
        `Webhook event status is ${existing.status}; only FAILED or RETRYING events can be retried manually.`,
      );
    }
    if (existing.manualRetryCount >= this.webhooks.retryPolicy.maxManualRetries) {
      throw conflict(
        'manual_retry_limit_reached',
        `Manual retry limit (${this.webhooks.retryPolicy.maxManualRetries}) reached for this event.`,
      );
    }

    const now = new Date();
    const claim = await this.prisma.webhookEvent.updateMany({
      where: {
        id,
        status: { in: ['FAILED', 'RETRYING'] },
        OR: [{ lockedAt: null }, { lockedAt: { lt: this.staleBefore } }],
        manualRetryCount: { lt: this.webhooks.retryPolicy.maxManualRetries },
      },
      data: {
        status: 'RECEIVED',
        lockedAt: now,
        attempts: 1,
        lastAttemptAt: now,
        nextAttemptAt: now,
        processedAt: null,
        error: null,
        errorCategory: null,
        manualRetryCount: { increment: 1 },
        lastManualRetryBy: actor.userId,
        lastManualRetryReason: cleanReason,
        lastManualRetryAt: now,
      },
    });
    if (claim.count === 0) {
      const fresh = await this.prisma.webhookEvent.findUnique({ where: { id } });
      if (!fresh) throw notFound('Webhook event not found.');
      if (fresh.lockedAt && fresh.lockedAt >= this.staleBefore) {
        throw conflict('webhook_locked', 'Webhook event is currently locked by another worker.');
      }
      throw conflict('webhook_not_retryable', 'Webhook event cannot be retried in its current state.');
    }

    const claimed = await this.prisma.webhookEvent.findUniqueOrThrow({ where: { id } });
    let result: WebhookHandleResult | null = null;
    try {
      result = await this.webhooks.processClaimedEvent(
        claimed,
        { trigger: 'ADMIN', actorUserId: actor.userId, reason: cleanReason },
        false,
      );
    } catch (err) {
      // Processing outcome is stale; re-read below for the response/audit.
      result = null;
      void err;
    }

    const fresh = await this.prisma.webhookEvent.findUniqueOrThrow({ where: { id } });
    await this.prisma.auditLog.create({
      data: {
        userId: actor.userId,
        action: 'admin.webhook.retry',
        resourceType: 'WebhookEvent',
        resourceId: id,
        ip: ip ?? null,
        metadata: {
          providerEventId: existing.eventId,
          previousStatus: existing.status,
          reason: cleanReason,
          resultStatus: fresh.status,
          errorCategory: fresh.errorCategory,
        },
      },
    });

    return {
      event: this.toMetadata(fresh),
      result: result
        ? {
            status: result.status,
            duplicate: result.duplicate,
            note: result.note ?? null,
            errorCategory: result.errorCategory ?? null,
            salaryEventId: result.salaryEventId ?? null,
            executionId: result.executionId ?? null,
          }
        : {
            status: fresh.status,
            duplicate: false,
            note: fresh.error,
            errorCategory: fresh.errorCategory,
            salaryEventId: null,
            executionId: null,
          },
      attemptedBy: actor.userId,
      reason: cleanReason,
    };
  }

  /** Safe operational overview. No bulk retry endpoint is exposed. */
  async summary(actor: AdminActor) {
    await this.assertAdmin(actor);
    const now = new Date();
    const staleBefore = this.staleBefore;
    const maxAttempts = this.webhooks.retryPolicy.maxAttempts;
    const [awaitingRetry, stuckInProcessing, permanentlyFailed, retryExhausted, requiresInvestigation, dueNow] =
      await Promise.all([
        this.prisma.webhookEvent.count({ where: { status: { in: ['RECEIVED', 'RETRYING'] } } }),
        this.prisma.webhookEvent.count({
          where: { status: { in: ['RECEIVED', 'RETRYING'] }, lockedAt: { not: null, lt: staleBefore } },
        }),
        this.prisma.webhookEvent.count({ where: { status: 'FAILED' } }),
        this.prisma.webhookEvent.count({ where: { status: 'FAILED', errorCategory: 'retry_exhausted' } }),
        this.prisma.webhookEvent.count({
          where: {
            OR: [
              { status: 'FAILED' },
              { errorCategory: 'retry_exhausted' },
              { status: { in: ['RECEIVED', 'RETRYING'] }, lockedAt: { not: null, lt: staleBefore } },
              { attempts: { gte: maxAttempts } },
            ],
          },
        }),
        this.prisma.webhookEvent.count({
          where: {
            status: { in: ['RECEIVED', 'RETRYING'] },
            attempts: { lt: maxAttempts },
            OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
            AND: [{ OR: [{ lockedAt: null }, { lockedAt: { lt: staleBefore } }] }],
          },
        }),
      ]);

    const flagged = await this.prisma.webhookEvent.findMany({
      where: {
        OR: [
          { status: 'FAILED' },
          { errorCategory: 'retry_exhausted' },
          { status: { in: ['RECEIVED', 'RETRYING'] }, lockedAt: { not: null, lt: staleBefore } },
          { attempts: { gte: maxAttempts } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    return {
      counts: {
        awaitingRetry,
        dueForRetryNow: dueNow,
        stuckInProcessing,
        permanentlyFailed,
        retryExhausted,
        retryThresholdReached: retryExhausted,
        requiresManualInvestigation: requiresInvestigation,
      },
      retryPolicy: this.webhooks.retryPolicy,
      eventsRequiringAttention: flagged.map((row) => this.toMetadata(row)),
    };
  }
}
