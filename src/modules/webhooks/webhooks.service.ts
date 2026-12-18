import type { PrismaClient, Prisma, WebhookEvent } from '@prisma/client';
import type { AppConfig } from '../../config/env.js';
import type { PaymentProvider } from '../../providers/payment/types.js';
import { ProviderApiError } from '../../providers/payment/types.js';
import type { EmailService } from '../../services/email.service.js';
import { SalaryService } from '../salary/salary.service.js';
import { AppError } from '../../lib/errors.js';

interface HePaidEvent {
  id: string;
  type: string;
  createdAt?: string;
  mode?: string;
  data?: Record<string, any>;
}

export type WebhookTrigger = 'PROVIDER' | 'WORKER' | 'ADMIN';

export interface AttemptContext {
  trigger: WebhookTrigger;
  actorUserId?: string;
  reason?: string;
}

export interface WebhookHandleResult {
  received: true;
  duplicate: boolean;
  status: 'PROCESSED' | 'IGNORED' | 'FAILED' | 'PROCESSING' | 'RETRYING';
  note?: string;
  errorCategory?: string;
  executionId?: string;
  salaryEventId?: string;
  retryAt?: string;
}

export interface WebhookRecoverySummary {
  attempted: number;
  processed: number;
  ignored: number;
  failed: number;
  retried: number;
}

export interface WebhookRetryPolicy {
  maxAttempts: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  staleLockMs: number;
  maxManualRetries: number;
}

export function classifyWebhookError(err: unknown): string {
  if (err instanceof ProviderApiError) {
    if (err.code === 'invalid_provider_payload' || err.code === 'invalid_payload') {
      return 'invalid_payload';
    }
    if (err.code === 'network_error' || err.code === 'timeout') {
      return /timeout|abort/i.test(err.message) ? 'timeout' : 'provider_error';
    }
    return 'provider_error';
  }
  if (err instanceof AppError) {
    return err.statusCode >= 500 ? 'server_error' : 'business_rule';
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/database|prisma|simulated database failure/i.test(message)) return 'database_error';
  if (/timeout|aborted/i.test(message)) return 'timeout';
  return 'unknown';
}

/**
 * Permanent errors (definitive provider rejections, 4xx business errors) stop
 * processing. Everything else, including network errors, timeouts, provider
 * 5xx responses and database errors, is retryable.
 */
function isTransientError(err: unknown): boolean {
  if (err instanceof ProviderApiError) return !err.definitive;
  if (err instanceof AppError) return err.statusCode >= 500;
  return true;
}

export class WebhookService {
  private readonly salary: SalaryService;
  readonly retryPolicy: WebhookRetryPolicy;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: AppConfig,
    private readonly paymentProvider: PaymentProvider,
    private readonly email: EmailService,
  ) {
    this.salary = new SalaryService(prisma, config, paymentProvider, email);
    this.retryPolicy = {
      maxAttempts: config.webhookMaxAttempts ?? 8,
      baseBackoffMs: config.webhookBaseBackoffMs ?? 5_000,
      maxBackoffMs: config.webhookMaxBackoffMs ?? 900_000,
      staleLockMs: config.webhookStaleLockMs ?? 120_000,
      maxManualRetries: config.webhookMaxManualRetries ?? 5,
    };
  }

  private nextBackoffMs(attempts: number): number {
    const exponent = Math.max(0, attempts - 1);
    return Math.min(this.retryPolicy.maxBackoffMs, this.retryPolicy.baseBackoffMs * 2 ** exponent);
  }

  /**
   * Verify and process a HePaid webhook.
   *
   * The event is verified against its raw body, persisted durably, then
   * processed under an atomic database claim. Duplicate deliveries are safe:
   * completed events are ignored, in-flight duplicates are not processed twice,
   * and transient failures leave the event in RETRYING with a non-2xx response
   * (HePaid retries up to 8 times) while the internal recovery worker also
   * retries it with exponential backoff until the configured attempt limit.
   */
  async handleHePaid(rawBody: string, signatureHeader: string | undefined): Promise<WebhookHandleResult> {
    if (!this.config.hepaidWebhookSecret) {
      throw new AppError(
        503,
        'webhook_not_configured',
        'HEPAID_WEBHOOK_SECRET is not configured on the server.',
      );
    }
    if (!signatureHeader || !this.paymentProvider.verifyWebhookSignature(rawBody, signatureHeader)) {
      throw new AppError(401, 'invalid_signature', 'Webhook signature verification failed.');
    }

    let event: HePaidEvent;
    try {
      event = JSON.parse(rawBody) as HePaidEvent;
    } catch {
      throw new AppError(400, 'invalid_payload', 'Webhook body is not valid JSON.');
    }
    if (!event.id || !event.type) {
      throw new AppError(400, 'invalid_payload', 'Webhook event is missing id or type.');
    }

    let stored = await this.prisma.webhookEvent.findUnique({
      where: { provider_eventId: { provider: 'hepaid', eventId: event.id } },
    });
    if (!stored) {
      try {
        stored = await this.prisma.webhookEvent.create({
          data: {
            provider: 'hepaid',
            eventId: event.id,
            eventType: event.type,
            payload: event as unknown as Prisma.InputJsonValue,
            status: 'RECEIVED',
          },
        });
      } catch (err) {
        if ((err as { code?: string }).code !== 'P2002') throw err;
        stored = await this.prisma.webhookEvent.findUniqueOrThrow({
          where: { provider_eventId: { provider: 'hepaid', eventId: event.id } },
        });
      }
    }

    const now = new Date();
    const staleBefore = new Date(now.getTime() - this.retryPolicy.staleLockMs);
    const claim = await this.prisma.webhookEvent.updateMany({
      where: {
        id: stored.id,
        status: { in: ['RECEIVED', 'RETRYING'] },
        attempts: { lt: this.retryPolicy.maxAttempts },
        OR: [{ lockedAt: null }, { lockedAt: { lt: staleBefore } }],
      },
      data: {
        lockedAt: now,
        attempts: { increment: 1 },
        lastAttemptAt: now,
        error: null,
      },
    });
    if (claim.count === 0) {
      const fresh = await this.prisma.webhookEvent.findUniqueOrThrow({ where: { id: stored.id } });
      return this.duplicateResponse(fresh);
    }

    const claimed = await this.prisma.webhookEvent.findUniqueOrThrow({ where: { id: stored.id } });
    const result = await this.processClaimedEvent(claimed, { trigger: 'PROVIDER' }, true);
    return result as WebhookHandleResult;
  }

  /**
   * Run the idempotent processing pipeline for an already-claimed event row.
   * Used by provider delivery, the recovery worker and administrator retries.
   */
  async processClaimedEvent(
    row: WebhookEvent,
    context: AttemptContext,
    throwOnTransient: boolean,
  ): Promise<WebhookHandleResult | null> {
    const attempt = await this.prisma.webhookAttempt.create({
      data: {
        webhookEventId: row.id,
        attemptNumber: row.attempts,
        trigger: context.trigger,
        status: 'STARTED',
        actorUserId: context.actorUserId ?? null,
        reason: context.reason ?? null,
      },
    });
    return this.attemptProcessing(row, context, attempt.id, throwOnTransient);
  }

  /**
   * Durable internal recovery. Processes stored events that are due for retry
   * (including events left in RECEIVED by a crash and events whose provider
   * retries have stopped). Safe to run repeatedly and concurrently with
   * provider deliveries and across multiple app instances because every path
   * uses the same atomic database claim and persisted nextAttemptAt.
   */
  async processDueEvents(
    options: { now?: Date; limit?: number } = {},
  ): Promise<WebhookRecoverySummary> {
    const now = options.now ?? new Date();
    const staleBefore = new Date(now.getTime() - this.retryPolicy.staleLockMs);
    const due = await this.prisma.webhookEvent.findMany({
      where: {
        provider: 'hepaid',
        status: { in: ['RECEIVED', 'RETRYING'] },
        attempts: { lt: this.retryPolicy.maxAttempts },
        AND: [
          { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
          { OR: [{ lockedAt: null }, { lockedAt: { lt: staleBefore } }] },
        ],
      },
      orderBy: [{ createdAt: 'asc' }],
      take: options.limit ?? 50,
    });

    const summary: WebhookRecoverySummary = {
      attempted: 0,
      processed: 0,
      ignored: 0,
      failed: 0,
      retried: 0,
    };

    for (const row of due) {
      const claim = await this.prisma.webhookEvent.updateMany({
        where: {
          id: row.id,
          status: { in: ['RECEIVED', 'RETRYING'] },
          attempts: { lt: this.retryPolicy.maxAttempts },
          AND: [
            { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
            { OR: [{ lockedAt: null }, { lockedAt: { lt: staleBefore } }] },
          ],
        },
        data: {
          lockedAt: new Date(),
          attempts: { increment: 1 },
          lastAttemptAt: new Date(),
          error: null,
        },
      });
      if (claim.count === 0) continue;

      summary.attempted += 1;
      const claimed = await this.prisma.webhookEvent.findUniqueOrThrow({ where: { id: row.id } });
      try {
        const result = await this.processClaimedEvent(claimed, { trigger: 'WORKER' }, false);
        if (!result) {
          summary.retried += 1;
        } else if (result.status === 'PROCESSED') {
          summary.processed += 1;
        } else if (result.status === 'IGNORED') {
          summary.ignored += 1;
        } else {
          summary.failed += 1;
        }
      } catch {
        // A failure to even record the retry outcome must not stop the batch.
        summary.retried += 1;
      }
    }
    return summary;
  }

  private duplicateResponse(row: WebhookEvent): WebhookHandleResult {
    if (row.status === 'PROCESSED' || row.status === 'IGNORED' || row.status === 'FAILED') {
      return {
        received: true,
        duplicate: true,
        status: row.status,
        note: row.error ?? undefined,
        errorCategory: row.errorCategory ?? undefined,
      };
    }
    // Event is currently being processed by another worker/delivery. It is
    // durably stored, so acknowledging in-progress is safe; failed attempts
    // are recovered by the internal worker.
    return { received: true, duplicate: true, status: 'PROCESSING' };
  }

  private async attemptProcessing(
    row: WebhookEvent,
    context: AttemptContext,
    attemptId: string,
    throwOnTransient: boolean,
  ): Promise<WebhookHandleResult | null> {
    const event = row.payload as unknown as HePaidEvent;
    try {
      const result = await this.processEvent(event);
      const errorCategory = result.status === 'FAILED' ? 'business_rule' : null;
      await this.finishEvent(row.id, result.status, result.note ?? null, errorCategory);
      await this.finishAttempt(attemptId, result.status, errorCategory, result.note ?? null);
      return {
        received: true,
        duplicate: false,
        ...result,
        errorCategory: errorCategory ?? undefined,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Webhook processing failed';
      const category = classifyWebhookError(err);
      if (isTransientError(err)) {
        if (row.attempts >= this.retryPolicy.maxAttempts) {
          // Dead-letter: automatic retries exhausted. An administrator can
          // inspect the event and request an explicit safe manual retry.
          const note = `Retry attempts exhausted (${category}): ${message}`;
          await this.finishEvent(row.id, 'FAILED', note, 'retry_exhausted');
          await this.finishAttempt(attemptId, 'FAILED', 'retry_exhausted', note);
          return { received: true, duplicate: false, status: 'FAILED', note, errorCategory: 'retry_exhausted' };
        }
        const nextAttemptAt = new Date(Date.now() + this.nextBackoffMs(row.attempts));
        await this.prisma.webhookEvent.update({
          where: { id: row.id },
          data: {
            status: 'RETRYING',
            error: message.slice(0, 500),
            errorCategory: category,
            nextAttemptAt,
            lockedAt: null,
            processedAt: null,
          },
        });
        await this.finishAttempt(attemptId, 'RETRYING', category, message);
        if (throwOnTransient) {
          throw new AppError(
            503,
            'webhook_processing_retry',
            'Webhook is stored and processing will be retried.',
            { eventId: row.eventId, attempts: row.attempts, retryAt: nextAttemptAt.toISOString() },
          );
        }
        return {
          received: true,
          duplicate: false,
          status: 'RETRYING',
          note: message,
          errorCategory: category,
          retryAt: nextAttemptAt.toISOString(),
        };
      }

      // Permanent validation/business failure: stop provider retries but keep
      // the failed event and reason for audit and manual investigation.
      await this.finishEvent(row.id, 'FAILED', message, category);
      await this.finishAttempt(attemptId, 'FAILED', category, message);
      return { received: true, duplicate: false, status: 'FAILED', note: message, errorCategory: category };
    }
  }

  private async finishAttempt(
    attemptId: string,
    status: string,
    errorCategory: string | null,
    error: string | null,
  ): Promise<void> {
    await this.prisma.webhookAttempt.update({
      where: { id: attemptId },
      data: {
        status,
        errorCategory,
        error: error ? error.slice(0, 500) : null,
        finishedAt: new Date(),
      },
    });
  }

  private async finishEvent(
    id: string,
    status: 'PROCESSED' | 'IGNORED' | 'FAILED',
    note: string | null,
    errorCategory: string | null,
  ): Promise<void> {
    await this.prisma.webhookEvent.update({
      where: { id },
      data: {
        status,
        error: note ? note.slice(0, 500) : null,
        errorCategory,
        processedAt: new Date(),
        lockedAt: null,
        nextAttemptAt: null,
      },
    });
  }

  private async processEvent(
    event: HePaidEvent,
  ): Promise<{
    status: 'PROCESSED' | 'IGNORED' | 'FAILED';
    note?: string;
    executionId?: string;
    salaryEventId?: string;
  }> {
    switch (event.type) {
      case 'ping':
        return { status: 'PROCESSED' };
      case 'wallet.credited':
      case 'virtual_account.credited':
        return this.processIncomingCredit(event);
      case 'transfer.succeeded':
      case 'transfer.failed':
      case 'transfer.reversed':
        return this.processTransferEvent(event);
      default:
        return { status: 'IGNORED', note: `Unhandled event type ${event.type}` };
    }
  }

  private async processIncomingCredit(event: HePaidEvent) {
    const data = event.data ?? {};
    const tx = data.transaction as Record<string, any> | undefined;
    if (!tx) return { status: 'IGNORED' as const, note: 'No transaction in event payload.' };

    const walletRef: string | undefined = data.wallet?.reference ?? data.virtualAccount?.reference;
    const walletId: string | undefined = data.wallet?.id ?? data.virtualAccount?.id;
    const txWalletId: string | undefined = tx.walletId ?? tx.virtualAccountId ?? undefined;
    const txReference: string | undefined = tx.reference;

    if (!txReference) return { status: 'IGNORED' as const, note: 'Transaction reference missing.' };

    // Collection-account ownership validation.
    const account = await this.prisma.collectionAccount.findFirst({
      where: {
        OR: [
          ...(walletRef ? [{ providerReference: walletRef }] : []),
          ...(walletId ? [{ providerWalletId: walletId }] : []),
          ...(txWalletId ? [{ providerWalletId: txWalletId }] : []),
        ],
      },
    });
    if (!account || account.status !== 'ACTIVE') {
      return { status: 'IGNORED' as const, note: 'Collection account not found for this credit.' };
    }
    if (txWalletId && account.providerWalletId && txWalletId !== account.providerWalletId) {
      return { status: 'IGNORED' as const, note: 'Collection account ownership mismatch.' };
    }
    if (walletId && account.providerWalletId && walletId !== account.providerWalletId) {
      return { status: 'IGNORED' as const, note: 'Collection wallet ownership mismatch.' };
    }
    if (tx.status && tx.status !== 'Succeeded') {
      return { status: 'IGNORED' as const, note: `Transaction status is ${tx.status}.` };
    }

    // Payment verification with the provider before any funds are recognised.
    // Transient verification errors propagate and keep the event retryable.
    const verified = await this.paymentProvider.verifyIncomingPayment(txReference);
    if (!verified.found || verified.status !== 'Succeeded') {
      return {
        status: 'FAILED' as const,
        note: `Payment not confirmed by provider (status: ${verified.status}).`,
      };
    }
    if (verified.walletId && account.providerWalletId && verified.walletId !== account.providerWalletId) {
      return { status: 'IGNORED' as const, note: 'Verified payment belongs to another wallet.' };
    }
    if (verified.currency !== 'NGN') {
      return { status: 'IGNORED' as const, note: 'Unsupported currency.' };
    }
    if (verified.amountPaid <= 0n) {
      return { status: 'IGNORED' as const, note: 'Zero amount payment.' };
    }
    if (verified.creditedAmount <= 0n) {
      return { status: 'IGNORED' as const, note: 'Zero credited amount payment.' };
    }
    if (verified.creditedAmount > verified.amountPaid) {
      return { status: 'FAILED' as const, note: 'Credited amount exceeds amount paid.' };
    }
    if (tx.amountPaid !== undefined && BigInt(Math.trunc(tx.amountPaid)) !== verified.amountPaid) {
      return { status: 'FAILED' as const, note: 'Webhook amount does not match provider verify result.' };
    }

    const salaryEvent = await this.salary.registerSalaryEvent(account.userId, account.id, {
      collectionAccountId: account.id,
      providerReference: verified.reference,
      providerTransactionId: verified.providerTransactionId,
      amount: verified.amount,
      amountPaid: verified.amountPaid,
      fee: verified.fee,
      feePaidBy: verified.feePaidBy,
      creditedAmount: verified.creditedAmount,
      currency: verified.currency,
      senderName: verified.sender?.accountName,
      senderAccountNumber: verified.sender?.accountNumber,
      senderBankCode: verified.sender?.bankCode,
      receivedAt: event.createdAt ? new Date(event.createdAt) : new Date(),
      rawMetadata: {
        webhookEventId: event.id,
        sender: verified.sender ?? null,
        feePaidBy: verified.feePaidBy,
        providerFee: verified.fee.toString(),
      },
      source: 'WEBHOOK',
    });

    // Automatic split execution.
    try {
      const result = await this.salary.executeSplit(account.userId, salaryEvent.id, `webhook:${event.id}`);
      return {
        status: 'PROCESSED' as const,
        salaryEventId: salaryEvent.id,
        executionId: result.execution.id,
        note: result.alreadyProcessed ? 'Already processed.' : undefined,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Split execution failed';
      // Permanent business errors (for example KYC limit or fixed allocations
      // exceeding the credited funds) leave the salary recorded for manual
      // retry. Transient errors propagate so the webhook is retried safely.
      if (err instanceof AppError && err.statusCode < 500) {
        await this.prisma.salaryEvent.update({
          where: { id: salaryEvent.id },
          data: { failureReason: message.slice(0, 500) },
        });
        return {
          status: 'PROCESSED' as const,
          salaryEventId: salaryEvent.id,
          note: `Salary recorded but split not executed: ${message}`,
        };
      }
      throw err;
    }
  }

  private async processTransferEvent(event: HePaidEvent) {
    const data = event.data ?? {};
    const reference: string | undefined = data.reference;
    if (!reference) return { status: 'IGNORED' as const, note: 'Transfer reference missing.' };

    const transfer = await this.prisma.transfer.findUnique({ where: { providerReference: reference } });
    if (!transfer) return { status: 'IGNORED' as const, note: 'Transfer not found.' };

    // Confirm current state with the provider when possible; fall back to the
    // signed event. Transient provider errors propagate so the event is retried.
    let providerStatus: string | undefined;
    let failureReason: string | undefined = data.failureReason ?? undefined;
    try {
      const current = await this.paymentProvider.getTransfer(reference);
      providerStatus = current.status;
      failureReason = current.failureReason ?? failureReason;
    } catch (err) {
      if (err instanceof ProviderApiError && err.httpStatus === 404) {
        return { status: 'IGNORED' as const, note: 'Transfer not found at provider.' };
      }
      throw err;
    }
    if (!providerStatus || providerStatus === 'PENDING' || providerStatus === 'PROCESSING') {
      const fallback: Record<string, string> = {
        'transfer.succeeded': 'Succeeded',
        'transfer.failed': 'Failed',
        'transfer.reversed': 'Reversed',
      };
      providerStatus = fallback[event.type] ?? providerStatus;
    }
    if (!providerStatus) return { status: 'IGNORED' as const, note: 'Transfer status unknown.' };

    await this.salary.applyProviderTransferStatus(
      transfer.id,
      providerStatus,
      failureReason,
      data.id,
    );
    return { status: 'PROCESSED' as const, note: `Transfer ${transfer.id} -> ${providerStatus}` };
  }
}
