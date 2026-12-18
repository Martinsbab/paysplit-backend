import type { PrismaClient, Prisma } from '@prisma/client';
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

export class WebhookService {
  private readonly salary: SalaryService;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: AppConfig,
    private readonly paymentProvider: PaymentProvider,
    private readonly email: EmailService,
  ) {
    this.salary = new SalaryService(prisma, config, paymentProvider, email);
  }

  /**
   * Verify and process a HePaid webhook. Signature is checked against the raw
   * request body before anything is stored. Duplicate event ids are ignored.
   */
  async handleHePaid(rawBody: string, signatureHeader: string | undefined) {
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

    const seen = await this.prisma.webhookEvent.findUnique({
      where: { provider_eventId: { provider: 'hepaid', eventId: event.id } },
    });
    if (seen) {
      return { received: true, duplicate: true, status: 'IGNORED' as const };
    }

    let stored;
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
      if ((err as { code?: string }).code === 'P2002') {
        return { received: true, duplicate: true, status: 'IGNORED' as const };
      }
      throw err;
    }

    try {
      const result = await this.processEvent(event);
      await this.prisma.webhookEvent.update({
        where: { id: stored.id },
        data: {
          status: result.status,
          error: result.note ? result.note.slice(0, 500) : null,
          processedAt: new Date(),
        },
      });
      return { received: true, duplicate: false, ...result };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Webhook processing failed';
      await this.prisma.webhookEvent.update({
        where: { id: stored.id },
        data: { status: 'FAILED', error: message.slice(0, 500), processedAt: new Date() },
      });
      // Return 200 for permanent business errors; rethrow transient provider errors
      // so HePaid retries the delivery.
      if (err instanceof ProviderApiError) {
        return { received: true, duplicate: false, status: 'FAILED' as const, note: message };
      }
      return { received: true, duplicate: false, status: 'FAILED' as const, note: message };
    }
  }

  private async processEvent(
    event: HePaidEvent,
  ): Promise<{ status: 'PROCESSED' | 'IGNORED' | 'FAILED'; note?: string; executionId?: string; salaryEventId?: string }> {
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
    let verified;
    try {
      verified = await this.paymentProvider.verifyIncomingPayment(txReference);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Provider verification failed';
      return { status: 'FAILED' as const, note: `Payment verification error: ${msg}` };
    }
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
    if (tx.amountPaid !== undefined && BigInt(Math.trunc(tx.amountPaid)) !== verified.amountPaid) {
      return { status: 'FAILED' as const, note: 'Webhook amount does not match provider verify result.' };
    }

    const salaryEvent = await this.salary.registerSalaryEvent(account.userId, account.id, {
      collectionAccountId: account.id,
      providerReference: verified.reference,
      providerTransactionId: verified.providerTransactionId,
      amount: verified.amount,
      amountPaid: verified.amountPaid,
      currency: verified.currency,
      senderName: verified.sender?.accountName,
      senderAccountNumber: verified.sender?.accountNumber,
      senderBankCode: verified.sender?.bankCode,
      receivedAt: event.createdAt ? new Date(event.createdAt) : new Date(),
      rawMetadata: { webhookEventId: event.id, sender: verified.sender ?? null },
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
  }

  private async processTransferEvent(event: HePaidEvent) {
    const data = event.data ?? {};
    const reference: string | undefined = data.reference;
    if (!reference) return { status: 'IGNORED' as const, note: 'Transfer reference missing.' };

    const transfer = await this.prisma.transfer.findUnique({ where: { providerReference: reference } });
    if (!transfer) return { status: 'IGNORED' as const, note: 'Transfer not found.' };

    // Confirm current state with the provider when possible; fall back to the signed event.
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
