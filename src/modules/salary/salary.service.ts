import type { PrismaClient, Prisma, SplitExecution } from '@prisma/client';
import type { PrismaTx } from '../../lib/prisma.js';
import type { AppConfig } from '../../config/env.js';
import type { PaymentProvider, PaymentTransferResult } from '../../providers/payment/types.js';
import { ProviderApiError } from '../../providers/payment/types.js';
import type { EmailService } from '../../services/email.service.js';
import { LedgerService, LEDGER_CODES } from '../../services/ledger.service.js';
import { SplitRuleService } from '../splits/splits.service.js';
import { computeSplit, SplitEngineError, type SplitComputation } from '../splits/split-engine.js';
import { conflict, forbidden, notFound, serviceUnavailable, unprocessable, AppError } from '../../lib/errors.js';
import { newId } from '../../lib/crypto.js';
import { formatNaira } from '../../lib/money.js';

export interface IncomingSalaryInput {
  collectionAccountId: string;
  providerReference: string;
  providerTransactionId?: string;
  amount: bigint;
  /** Gross amount paid by the sender. */
  amountPaid: bigint;
  /** Provider fee on the incoming credit. */
  fee: bigint;
  /** Who paid the provider fee. */
  feePaidBy: 'RECIPIENT' | 'ORGANIZATION' | null;
  /** Net amount actually credited and available to distribute. */
  creditedAmount: bigint;
  currency: string;
  senderName?: string;
  senderAccountNumber?: string;
  senderBankCode?: string;
  receivedAt: Date;
  rawMetadata?: Record<string, unknown>;
  source: 'WEBHOOK' | 'MANUAL_VERIFY' | 'SYNC';
}

export class SalaryService {
  private readonly ledger: LedgerService;
  private readonly splitRules: SplitRuleService;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly config: AppConfig,
    private readonly paymentProvider: PaymentProvider,
    private readonly email: EmailService,
  ) {
    this.ledger = new LedgerService(prisma);
    this.splitRules = new SplitRuleService(prisma, config);
  }

  // ---------------------------------------------------------------------------
  // Salary event registration
  // ---------------------------------------------------------------------------

  /**
   * Verify a provider payment reference and register it as a verified salary
   * event for the user. The client never supplies the salary amount.
   */
  async verifyAndRegisterManual(userId: string, providerReference: string) {
    if (!this.paymentProvider.configured) {
      throw serviceUnavailable(
        'payment_provider_not_configured',
        'Payment provider credentials are not configured. Set HEPAID_SECRET_KEY.',
      );
    }
    const accounts = await this.prisma.collectionAccount.findMany({
      where: { userId, status: 'ACTIVE' },
    });
    if (accounts.length === 0) {
      throw unprocessable('no_collection_account', 'Create an active collection account first.');
    }

    const incoming = await this.paymentProvider.verifyIncomingPayment(providerReference);
    if (!incoming.found) {
      throw notFound('Incoming payment was not found at the payment provider.', 'payment_not_found');
    }
    if (incoming.status !== 'Succeeded') {
      throw unprocessable(
        'payment_not_succeeded',
        `Payment status is ${incoming.status}. Only succeeded payments can fund a split.`,
      );
    }
    const account = accounts.find(
      (a) =>
        (incoming.walletId && a.providerWalletId === incoming.walletId) ||
        (incoming.virtualAccountId && a.providerWalletId === incoming.virtualAccountId),
    );
    if (!account) {
      throw forbidden(
        'This payment was not received by one of your collection accounts.',
        'collection_account_mismatch',
      );
    }
    if (incoming.currency !== 'NGN') {
      throw unprocessable('unsupported_currency', 'Only NGN payments are supported.');
    }
    if (incoming.creditedAmount <= 0n) {
      throw unprocessable('invalid_amount', 'Credited payment amount must be greater than zero.');
    }

    const existing = await this.prisma.salaryEvent.findUnique({
      where: {
        provider_providerReference: {
          provider: this.paymentProvider.name,
          providerReference: incoming.reference,
        },
      },
    });
    if (existing) {
      if (existing.userId !== userId) throw forbidden();
      return { salaryEvent: existing, alreadyRegistered: true };
    }

    const event = await this.registerSalaryEvent(userId, account.id, {
      collectionAccountId: account.id,
      providerReference: incoming.reference,
      providerTransactionId: incoming.providerTransactionId,
      amount: incoming.amount,
      amountPaid: incoming.amountPaid,
      fee: incoming.fee,
      feePaidBy: incoming.feePaidBy,
      creditedAmount: incoming.creditedAmount,
      currency: incoming.currency,
      senderName: incoming.sender?.accountName,
      senderAccountNumber: incoming.sender?.accountNumber,
      senderBankCode: incoming.sender?.bankCode,
      receivedAt: new Date(),
      source: 'MANUAL_VERIFY',
    });
    return { salaryEvent: event, alreadyRegistered: false };
  }

  /** Insert a verified salary event (idempotent by provider reference) and link any salary cycle. */
  async registerSalaryEvent(userId: string, collectionAccountId: string, input: IncomingSalaryInput) {
    const existing = await this.prisma.salaryEvent.findUnique({
      where: {
        provider_providerReference: {
          provider: this.paymentProvider.name,
          providerReference: input.providerReference,
        },
      },
    });
    if (existing) return existing;

    let event;
    try {
      event = await this.prisma.$transaction(async (tx) => {
        const created = await tx.salaryEvent.create({
          data: {
            userId,
            collectionAccountId,
            provider: this.paymentProvider.name,
            providerReference: input.providerReference,
            providerTransactionId: input.providerTransactionId ?? null,
            amount: input.amount,
            amountPaid: input.amountPaid,
            fee: input.fee,
            feePaidBy: input.feePaidBy,
            creditedAmount: input.creditedAmount,
            currency: input.currency,
            senderName: input.senderName ?? null,
            senderAccountNumber: input.senderAccountNumber ?? null,
            senderBankCode: input.senderBankCode ?? null,
            source: input.source,
            status: 'VERIFIED',
            receivedAt: input.receivedAt,
            verifiedAt: new Date(),
            rawMetadata: (input.rawMetadata ?? undefined) as Prisma.InputJsonValue | undefined,
          },
        });
        await this.linkSalaryCycle(tx, created.id, userId, input.receivedAt);
        return created;
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        const again = await this.prisma.salaryEvent.findUniqueOrThrow({
          where: {
            provider_providerReference: {
              provider: this.paymentProvider.name,
              providerReference: input.providerReference,
            },
          },
        });
        return again;
      }
      throw err;
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (user) {
      await this.email.send({
        to: user.email,
        userId: user.id,
        template: 'salary_received',
        subject: `Salary received: ${formatNaira(input.creditedAmount)} NGN`,
        text: `Hello ${user.firstName},\n\nWe received ${formatNaira(input.creditedAmount)} NGN into your PaySplit collection account${input.senderName ? ` from ${input.senderName}` : ''}.${input.fee > 0n && input.feePaidBy === 'RECIPIENT' ? `\nProvider fee deducted: ${formatNaira(input.fee)} NGN.` : ''}\n\nReference: ${input.providerReference}`,
      });
    }
    return event;
  }

  private async linkSalaryCycle(tx: PrismaTx, salaryEventId: string, userId: string, receivedAt: Date) {
    const cycleMonth = `${receivedAt.getUTCFullYear()}-${String(receivedAt.getUTCMonth() + 1).padStart(2, '0')}`;
    const cycle = await tx.salaryCycle.findFirst({
      where: {
        userId,
        cycleMonth,
        salaryEventId: null,
        status: { in: ['SCHEDULED', 'DUE'] },
      },
      orderBy: { expectedDate: 'desc' },
    });
    if (cycle) {
      await tx.salaryCycle.update({
        where: { id: cycle.id },
        data: { salaryEventId, status: 'COMPLETED', checkedAt: new Date() },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Split execution
  // ---------------------------------------------------------------------------

  async executeSplit(userId: string, salaryEventId: string, idempotencyKey?: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw notFound();

    const event = await this.prisma.salaryEvent.findUnique({
      where: { id: salaryEventId },
      include: { collectionAccount: true, execution: true },
    });
    if (!event || event.userId !== userId) throw notFound('Salary event not found.');

    if (event.execution) {
      return this.executionResult(event.execution.id, true);
    }

    if (idempotencyKey) {
      const replay = await this.prisma.splitExecution.findUnique({
        where: { userId_idempotencyKey: { userId, idempotencyKey } },
      });
      if (replay) {
        if (replay.salaryEventId !== salaryEventId) {
          throw conflict(
            'idempotency_key_reused',
            'This Idempotency-Key was already used for a different salary event.',
          );
        }
        return this.executionResult(replay.id, true);
      }
    }

    if (event.status !== 'VERIFIED') {
      throw conflict(
        'salary_not_executable',
        `Salary event status is ${event.status}. Only VERIFIED salary events can be processed.`,
      );
    }

    // Only the amount actually credited by the provider is distributable.
    const payable = event.creditedAmount;
    if (payable <= 0n) throw unprocessable('invalid_amount', 'Credited salary amount must be greater than zero.');
    if (event.amountPaid < payable) {
      throw unprocessable('invalid_amount', 'Credited salary amount cannot exceed the amount paid.');
    }

    if (event.collectionAccount.userId !== userId || event.collectionAccount.status !== 'ACTIVE') {
      throw unprocessable(
        'collection_account_inactive',
        'The collection account for this salary is not active.',
      );
    }

    // Load active split rule and compute allocations before touching money.
    const { ruleId, ruleName, items } = await this.splitRules.loadDefaultRuleItems(userId);
    const limits = {
      maxAmountKobo:
        user.kycStatus === 'VERIFIED' ? undefined : BigInt(this.config.kycUnverifiedMaxSalaryKobo),
      allowBeneficiary: user.kycStatus === 'VERIFIED',
    };

    let computation: SplitComputation;
    try {
      computation = computeSplit(payable, items, limits);
    } catch (err) {
      if (err instanceof SplitEngineError) {
        throw unprocessable(err.code, err.message);
      }
      throw err;
    }

    // Validate targets before the money transaction.
    for (const alloc of computation.allocations) {
      if (alloc.kind === 'WALLET') {
        const wallet = await this.prisma.wallet.findFirst({
          where: { id: alloc.walletId!, userId },
        });
        if (!wallet || wallet.status !== 'ACTIVE') {
          throw unprocessable('TARGET_INACTIVE', `Wallet target "${alloc.targetName}" is not active.`);
        }
      } else {
        const beneficiary = await this.prisma.beneficiary.findFirst({
          where: { id: alloc.beneficiaryId!, userId },
        });
        if (!beneficiary) {
          throw unprocessable('TARGET_NOT_FOUND', `Beneficiary "${alloc.targetName}" was not found.`);
        }
        if (beneficiary.validationStatus !== 'VALIDATED') {
          throw unprocessable(
            'beneficiary_not_validated',
            `Beneficiary "${beneficiary.name}" must be validated before disbursement. Run POST /beneficiaries/${beneficiary.id}/validate.`,
          );
        }
      }
    }

    const zeroAllocs = computation.allocations.filter((a) => a.amount > 0n);
    const executionId = newId();
    const createdTransferIds: string[] = [];
    const savingsMoveIds: string[] = [];
    let completedImmediately = false;

    try {
      await this.prisma.$transaction(async (tx) => {
        // Atomic claim: only one worker can move the event out of VERIFIED.
        const claimed = await tx.salaryEvent.updateMany({
          where: { id: salaryEventId, userId, status: 'VERIFIED' },
          data: { status: 'PROCESSING', failureReason: null },
        });
        if (claimed.count === 0) {
          throw conflict('salary_not_executable', 'Salary event is already being processed.');
        }

        const ledger = new LedgerService(tx);
        await LedgerService.ensureSystemAccounts(tx);
        await ledger.ensureUserRetainedAccount(userId);

        // 1. Record the incoming salary at the amount actually credited by the provider.
        // When the recipient bears HePaid's fee, the gross amount is received and
        // the fee is cleared immediately. Only the net amount becomes user funds.
        const deductedFee = event.amountPaid - payable;
        if (deductedFee > 0n) {
          await ledger.post({
            reference: `salary:${salaryEventId}:received`,
            type: 'SALARY_RECEIVED',
            description: `Incoming salary ${event.providerReference} (gross ${event.amountPaid}, provider fee ${deductedFee}, credited ${payable})`,
            userId,
            salaryEventId,
            postings: [
              { code: LEDGER_CODES.providerFloat, direction: 'DEBIT', amount: event.amountPaid },
              { code: LEDGER_CODES.userRetained(userId), direction: 'CREDIT', amount: payable },
              { code: LEDGER_CODES.providerFeeClearing, direction: 'CREDIT', amount: deductedFee },
            ],
          });
          await ledger.post({
            reference: `salary:${salaryEventId}:provider_fee`,
            type: 'PROVIDER_FEE',
            description: `HePaid fee deducted from incoming salary ${event.providerReference}`,
            userId,
            salaryEventId,
            postings: [
              { code: LEDGER_CODES.providerFeeClearing, direction: 'DEBIT', amount: deductedFee },
              { code: LEDGER_CODES.providerFloat, direction: 'CREDIT', amount: deductedFee },
            ],
          });
        } else {
          await ledger.post({
            reference: `salary:${salaryEventId}:received`,
            type: 'SALARY_RECEIVED',
            description: `Incoming salary ${event.providerReference}`,
            userId,
            salaryEventId,
            postings: [
              { code: LEDGER_CODES.providerFloat, direction: 'DEBIT', amount: payable },
              { code: LEDGER_CODES.userRetained(userId), direction: 'CREDIT', amount: payable },
            ],
          });
        }

        // 2. Create the execution record with an immutable allocation snapshot.
        const snapshot = {
          ruleId,
          ruleName,
          computedAt: new Date().toISOString(),
          amountKobo: payable.toString(),
          allocations: computation.allocations.map((a) => ({
            ruleItemId: a.ruleItemId,
            kind: a.kind,
            type: a.type,
            value: a.value.toString(),
            amount: a.amount.toString(),
            priority: a.priority,
            targetName: a.targetName,
            beneficiaryId: a.beneficiaryId ?? null,
            walletId: a.walletId ?? null,
          })),
          skipped: computation.skipped,
          retainedKobo: computation.retained.toString(),
          percentageTotalBps: computation.percentageTotalBps.toString(),
        };
        await tx.splitExecution.create({
          data: {
            id: executionId,
            userId,
            salaryEventId,
            splitRuleId: ruleId,
            idempotencyKey: idempotencyKey ?? null,
            status: 'PROCESSING',
            totalAmount: payable,
            retainedAmount: computation.retained,
            allocationSnapshot: snapshot as unknown as Prisma.InputJsonValue,
          },
        });

        // 3. Apply allocations in priority order.
        let savings = 0n;
        let reserved = 0n;
        for (const alloc of zeroAllocs) {
          if (alloc.kind === 'WALLET') {
            const wallet = await tx.wallet.findFirstOrThrow({
              where: { id: alloc.walletId!, userId },
            });
            if (wallet.status !== 'ACTIVE') {
              throw unprocessable('TARGET_INACTIVE', `Wallet target "${wallet.name}" is not active.`);
            }
            const updatedWallet = await tx.wallet.update({
              where: { id: wallet.id },
              data: { balance: { increment: alloc.amount } },
            });
            await ledger.ensureWalletAccount(wallet.id, userId, wallet.name);
            const journal = await ledger.post({
              reference: `exec:${executionId}:alloc:${alloc.ruleItemId}`,
              type: 'WALLET_ALLOCATION',
              description: `Salary split to wallet "${wallet.name}"`,
              userId,
              salaryEventId,
              splitExecutionId: executionId,
              walletId: wallet.id,
              postings: [
                { code: LEDGER_CODES.userRetained(userId), direction: 'DEBIT', amount: alloc.amount },
                { code: LEDGER_CODES.wallet(wallet.id), direction: 'CREDIT', amount: alloc.amount },
              ],
            });
            await tx.walletTransaction.create({
              data: {
                walletId: wallet.id,
                userId,
                type: 'CREDIT',
                amount: alloc.amount,
                balanceAfter: updatedWallet.balance,
                reference: `wt:${executionId}:${alloc.ruleItemId}`,
                journalEntryId: journal.id,
                description: `Salary split allocation from ${event.providerReference}`,
              },
            });
            const ruleItem = alloc.ruleItemId
              ? await tx.splitRuleItem.findUnique({ where: { id: alloc.ruleItemId } })
              : null;
            // A wallet backed by a HePaid wallet also receives the money at the
            // provider: the move is queued here and sent after commit.
            const movesAtProvider = Boolean(wallet.providerReference && alloc.amount > 0n);
            const savingsAllocationId = newId();
            await tx.splitAllocation.create({
              data: {
                id: savingsAllocationId,
                splitExecutionId: executionId,
                ruleItemId: ruleItem ? ruleItem.id : null,
                kind: 'WALLET',
                type: alloc.type,
                value: alloc.value,
                amount: alloc.amount,
                priority: alloc.priority,
                targetName: alloc.targetName,
                walletId: wallet.id,
                status: 'COMPLETED',
                ...(movesAtProvider
                  ? {
                      providerReference: `pssv_${savingsAllocationId.replace(/-/g, '')}`,
                      providerStatus: 'PENDING',
                    }
                  : {}),
              },
            });
            if (movesAtProvider) savingsMoveIds.push(savingsAllocationId);
            savings += alloc.amount;
          } else {
            const beneficiary = await tx.beneficiary.findFirstOrThrow({
              where: { id: alloc.beneficiaryId!, userId },
            });
            const ruleItem = alloc.ruleItemId
              ? await tx.splitRuleItem.findUnique({ where: { id: alloc.ruleItemId } })
              : null;
            const allocation = await tx.splitAllocation.create({
              data: {
                splitExecutionId: executionId,
                ruleItemId: ruleItem ? ruleItem.id : null,
                kind: 'BENEFICIARY',
                type: alloc.type,
                value: alloc.value,
                amount: alloc.amount,
                priority: alloc.priority,
                targetName: beneficiary.name,
                beneficiaryId: beneficiary.id,
                status: 'PENDING',
              },
            });
            const transferId = newId();
            const providerReference = `pstr_${transferId.replace(/-/g, '')}`;
            const transfer = await tx.transfer.create({
              data: {
                id: transferId,
                userId,
                splitExecutionId: executionId,
                splitAllocationId: allocation.id,
                beneficiaryId: beneficiary.id,
                provider: this.paymentProvider.name,
                providerReference,
                amount: alloc.amount,
                currency: 'NGN',
                status: 'PENDING',
                recipientBankCode: beneficiary.bankCode,
                recipientBankName: beneficiary.bankName,
                recipientAccountNumber: beneficiary.accountNumber,
                recipientAccountName: beneficiary.resolvedAccountName ?? beneficiary.name,
                narration: `PaySplit salary split - ${beneficiary.name}`,
                sourceWalletReference: event.collectionAccount.providerReference,
                idempotencyKey: `transfer:${transferId}`,
              },
            });
            // Reserve funds: Dr user retained, Cr transfer clearing.
            await ledger.post({
              reference: `transfer:${transfer.id}:initiated`,
              type: 'BENEFICIARY_TRANSFER_INITIATED',
              description: `Salary split transfer to ${beneficiary.name} initiated`,
              userId,
              salaryEventId,
              splitExecutionId: executionId,
              transferId: transfer.id,
              postings: [
                { code: LEDGER_CODES.userRetained(userId), direction: 'DEBIT', amount: alloc.amount },
                { code: LEDGER_CODES.transferClearing, direction: 'CREDIT', amount: alloc.amount },
              ],
            });
            reserved += alloc.amount;
            createdTransferIds.push(transfer.id);
          }
        }

        const now = new Date();
        const finalNow = createdTransferIds.length === 0;
        completedImmediately = finalNow;
        await tx.splitExecution.update({
          where: { id: executionId },
          data: {
            savingsAmount: savings,
            beneficiaryAmount: 0n,
            retainedAmount: payable - savings - reserved,
            reservedAmount: reserved,
            failedAmount: 0n,
            ...(finalNow ? { status: 'COMPLETED', completedAt: now } : { status: 'PROCESSING' }),
          },
        });
        if (finalNow) {
          await tx.salaryEvent.update({
            where: { id: salaryEventId },
            data: { status: 'COMPLETED' },
          });
        }
      });
    } catch (err) {
      if (err instanceof AppError && err.code === 'salary_not_executable') {
        const existing = await this.prisma.splitExecution.findUnique({ where: { salaryEventId } });
        if (existing) return this.executionResult(existing.id, true);
      }
      throw err;
    }

    // 4. Initiate provider transfers and savings moves after the money transaction commits.
    for (const transferId of createdTransferIds) {
      await this.initiateTransfer(transferId);
    }
    for (const allocationId of savingsMoveIds) {
      await this.pushSavingsMove(allocationId);
    }
    // A split with no beneficiary transfers is final now; transfer-driven splits
    // notify when their last transfer settles.
    if (completedImmediately) await this.sendSplitCompletedEmail(executionId);

    const finalResult = await this.executionResult(executionId, false);
    return finalResult;
  }

  private async executionResult(executionId: string, alreadyProcessed: boolean) {
    const execution = await this.prisma.splitExecution.findUniqueOrThrow({
      where: { id: executionId },
      include: {
        allocations: { orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }] },
        transfers: { orderBy: { createdAt: 'asc' } },
        salaryEvent: true,
      },
    });
    return { execution, alreadyProcessed };
  }

  // ---------------------------------------------------------------------------
  // Savings moves at the payment provider
  // ---------------------------------------------------------------------------

  /**
   * Move a savings allocation from the collection wallet into the savings
   * wallet's own HePaid wallet. Safe to call repeatedly: the credit reference
   * and Idempotency-Key are fixed per allocation, so HePaid never moves it twice.
   */
  async pushSavingsMove(allocationId: string): Promise<'SUCCEEDED' | 'PENDING' | 'FAILED' | 'SKIPPED'> {
    const allocation = await this.prisma.splitAllocation.findUnique({
      where: { id: allocationId },
      include: { wallet: true, splitExecution: { include: { salaryEvent: { include: { collectionAccount: true } } } } },
    });
    if (!allocation?.providerReference || !allocation.wallet?.providerReference) return 'SKIPPED';
    if (allocation.providerStatus === 'SUCCEEDED' || allocation.providerStatus === 'FAILED') {
      return allocation.providerStatus;
    }
    const source = allocation.splitExecution.salaryEvent.collectionAccount.providerReference;
    const reference = allocation.providerReference;
    const done = async (status: 'SUCCEEDED' | 'PENDING' | 'FAILED', error?: string) => {
      await this.prisma.splitAllocation.update({
        where: { id: allocation.id },
        data: { providerStatus: status, providerError: error ? error.slice(0, 500) : null },
      });
      return status;
    };
    try {
      await this.paymentProvider.creditWallet({
        walletReference: allocation.wallet.providerReference,
        reference,
        idempotencyKey: reference,
        amount: allocation.amount,
        currency: 'NGN',
        narration: `PaySplit savings: ${allocation.targetName}`.slice(0, 100),
        sourceWalletReference: source,
        metadata: { allocationId: allocation.id, userId: allocation.wallet.userId },
      });
      return done('SUCCEEDED');
    } catch (err) {
      if (err instanceof ProviderApiError) {
        if (err.code === 'duplicate_reference') {
          // Already moved by an earlier attempt whose response was lost.
          const existing = await this.paymentProvider.getWalletCredit(reference).catch(() => null);
          if (existing && existing.amount === allocation.amount) return done('SUCCEEDED');
        }
        // Definitive refusals stop retrying; the money stays in the collection
        // wallet and the ledger still shows it in the savings wallet.
        if (err.definitive) return done('FAILED', `${err.code}: ${err.message}`);
        return done('PENDING', `retryable ${err.code}: ${err.message}`);
      }
      return done('PENDING', `retryable: ${(err as Error).message}`);
    }
  }

  /** Retry savings moves whose outcome was ambiguous (network errors, provider outages). */
  async retryPendingSavingsMoves(limit = 50) {
    const pending = await this.prisma.splitAllocation.findMany({
      where: { providerStatus: 'PENDING' },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    const results = { attempted: pending.length, succeeded: 0, failed: 0, pending: 0 };
    for (const a of pending) {
      const status = await this.pushSavingsMove(a.id);
      if (status === 'SUCCEEDED') results.succeeded += 1;
      else if (status === 'FAILED') results.failed += 1;
      else if (status === 'PENDING') results.pending += 1;
    }
    return results;
  }

  // ---------------------------------------------------------------------------
  // Pay-in detection by statement sync (works without webhooks)
  // ---------------------------------------------------------------------------

  /**
   * Read the collection wallet's statement at HePaid and register every new
   * salary credit, then split it automatically. Each credit is confirmed with
   * the provider before any money is recognised, and the provider reference is
   * unique, so a credit seen by a webhook, a sync and a manual verify is only
   * ever registered and split once.
   */
  async syncCollectionAccount(collectionAccountId: string, userId?: string) {
    const account = await this.prisma.collectionAccount.findUnique({ where: { id: collectionAccountId } });
    if (!account || (userId && account.userId !== userId)) throw notFound('Collection account not found.');
    if (account.status !== 'ACTIVE') {
      throw unprocessable('collection_account_inactive', 'The collection account is not active.');
    }
    if (!this.paymentProvider.configured) {
      throw serviceUnavailable('payment_provider_not_configured', 'Payment provider credentials are not configured.');
    }

    const entries = await this.paymentProvider.listWalletEntries(account.providerReference, 1, 50);
    const incoming = entries.filter(
      (e) =>
        (e.type === 'TopUp' || e.type === 'Credit') &&
        e.amount > 0n &&
        e.reference &&
        (e.status === undefined || e.status === 'Succeeded') &&
        new Date(e.createdAt) >= new Date(account.createdAt.getTime() - 60_000),
    );
    const outcome: {
      checked: number;
      registered: { salaryEventId: string; providerReference: string; creditedAmount: bigint; executionId?: string; note?: string }[];
      skipped: { providerReference: string; reason: string }[];
    } = { checked: incoming.length, registered: [], skipped: [] };

    // Oldest first so salary events are recorded in the order they arrived.
    for (const entry of incoming.reverse()) {
      const reference = entry.reference!;
      const known = await this.prisma.salaryEvent.findUnique({
        where: { provider_providerReference: { provider: this.paymentProvider.name, providerReference: reference } },
      });
      if (known) continue;

      let input: IncomingSalaryInput;
      if (entry.type === 'TopUp') {
        const verified = await this.paymentProvider.verifyIncomingPayment(reference);
        if (!verified.found || verified.status !== 'Succeeded' || verified.creditedAmount <= 0n) {
          outcome.skipped.push({ providerReference: reference, reason: `not confirmed (${verified.status})` });
          continue;
        }
        if (verified.walletId && account.providerWalletId && verified.walletId !== account.providerWalletId) {
          outcome.skipped.push({ providerReference: reference, reason: 'belongs to another wallet' });
          continue;
        }
        if (verified.currency !== 'NGN' || verified.creditedAmount > verified.amountPaid) {
          outcome.skipped.push({ providerReference: reference, reason: 'invalid amount or currency' });
          continue;
        }
        input = {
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
          receivedAt: new Date(entry.createdAt),
          rawMetadata: { detectedBy: 'statement_sync', entryId: entry.id },
          source: 'SYNC',
        };
      } else {
        const credit = await this.paymentProvider.getWalletCredit(reference);
        if (!credit || credit.walletReference !== account.providerReference || credit.amount !== entry.amount) {
          outcome.skipped.push({ providerReference: reference, reason: 'credit not confirmed by provider' });
          continue;
        }
        if (credit.currency !== 'NGN') {
          outcome.skipped.push({ providerReference: reference, reason: 'unsupported currency' });
          continue;
        }
        input = {
          collectionAccountId: account.id,
          providerReference: credit.reference,
          providerTransactionId: credit.id,
          amount: credit.amount,
          amountPaid: credit.amount,
          fee: 0n,
          feePaidBy: null,
          creditedAmount: credit.amount,
          currency: credit.currency,
          senderName: credit.sourceWalletReference ? `HePaid wallet ${credit.sourceWalletReference}` : 'HePaid sandbox credit',
          receivedAt: new Date(credit.createdAt),
          rawMetadata: { detectedBy: 'statement_sync', entryId: entry.id, kind: 'wallet_credit' },
          source: 'SYNC',
        };
      }

      const event = await this.registerSalaryEvent(account.userId, account.id, input);
      const executed = await this.autoExecute(account.userId, event.id, `sync:${reference}`);
      outcome.registered.push({
        salaryEventId: event.id,
        providerReference: reference,
        creditedAmount: input.creditedAmount,
        ...executed,
      });
    }
    return outcome;
  }

  /** Sync every active collection account (scheduled job). */
  async syncAllCollectionAccounts(limit = 200) {
    if (!this.paymentProvider.configured) return { accounts: 0, registered: 0, errors: 0 };
    const accounts = await this.prisma.collectionAccount.findMany({
      where: { status: 'ACTIVE', provider: this.paymentProvider.name },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    let registered = 0;
    let errors = 0;
    for (const a of accounts) {
      try {
        const r = await this.syncCollectionAccount(a.id);
        registered += r.registered.length;
      } catch {
        errors += 1;
      }
    }
    return { accounts: accounts.length, registered, errors };
  }

  /**
   * Split a newly verified salary automatically. Business refusals (KYC limits,
   * fixed amounts above the salary, no default rule) are recorded on the salary
   * event for a manual retry; transient errors propagate.
   */
  async autoExecute(userId: string, salaryEventId: string, idempotencyKey: string) {
    try {
      const result = await this.executeSplit(userId, salaryEventId, idempotencyKey);
      return { executionId: result.execution.id, note: result.alreadyProcessed ? 'Already processed.' : undefined };
    } catch (err) {
      if (err instanceof AppError && err.statusCode < 500) {
        await this.prisma.salaryEvent.update({
          where: { id: salaryEventId },
          data: { failureReason: err.message.slice(0, 500) },
        });
        return { note: `Split not executed: ${err.message}` };
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Transfer lifecycle
  // ---------------------------------------------------------------------------

  async initiateTransfer(transferId: string): Promise<void> {
    const transfer = await this.prisma.transfer.findUnique({
      where: { id: transferId },
      include: { allocation: true, splitExecution: { include: { salaryEvent: true } } },
    });
    if (!transfer) return;
    if (transfer.status !== 'PENDING' && transfer.status !== 'PROCESSING') return;

    try {
      const result = await this.paymentProvider.createTransfer({
        reference: transfer.providerReference,
        idempotencyKey: transfer.idempotencyKey,
        amount: transfer.amount,
        currency: transfer.currency,
        recipient: {
          bankCode: transfer.recipientBankCode,
          bankName: transfer.recipientBankName ?? undefined,
          accountNumber: transfer.recipientAccountNumber,
          accountName: transfer.recipientAccountName,
        },
        narration: transfer.narration,
        sourceWalletReference: transfer.sourceWalletReference ?? undefined,
        metadata: { transferId: transfer.id, userId: transfer.userId },
      });
      await this.applyTransferProviderResult(transfer.id, result);
    } catch (err) {
      if (err instanceof ProviderApiError) {
        if (err.definitive) {
          await this.markTransferFailed(
            transfer.id,
            'FAILED',
            `${err.code}: ${err.message}`,
            `${err.code}: ${err.message}`,
          );
        } else {
          // Ambiguous outcome: keep pending, keep funds reserved, allow safe retry.
          await this.prisma.transfer.update({
            where: { id: transfer.id },
            data: {
              status: 'PENDING',
              failureReason: `Provider error (retryable): ${err.code}`.slice(0, 500),
            },
          });
        }
      } else {
        await this.prisma.transfer.update({
          where: { id: transfer.id },
          data: {
            status: 'PENDING',
            failureReason: `Unexpected error (retryable): ${(err as Error).message}`.slice(0, 500),
          },
        });
      }
    }
  }

  private async applyTransferProviderResult(transferId: string, result: PaymentTransferResult) {
    const transfer = await this.prisma.transfer.findUnique({ where: { id: transferId } });
    if (!transfer) return;
    if (result.status === 'SUCCEEDED') {
      await this.markTransferSucceeded(transferId, result);
    } else if (result.status === 'FAILED' || result.status === 'REVERSED') {
      await this.markTransferFailed(
        transferId,
        'FAILED',
        result.failureReason ?? 'Transfer failed at provider.',
        undefined,
        result.fee,
        result.providerTransferId,
      );
    } else {
      await this.prisma.transfer.update({
        where: { id: transferId },
        data: {
          status: result.status,
          providerTransferId: result.providerTransferId ?? transfer.providerTransferId,
          fee: result.fee,
          failureReason: null,
        },
      });
    }
  }

  async markTransferSucceeded(transferId: string, details?: { providerTransferId?: string; fee?: bigint }) {
    const outcome = await this.prisma.$transaction(async (tx) => {
      const transfer = await tx.transfer.findUnique({ where: { id: transferId } });
      if (!transfer) throw notFound('Transfer not found.');
      if (transfer.status === 'SUCCEEDED' || transfer.status === 'REVERSED') {
        return { becameFinal: false, executionId: null as string | null };
      }
      if (transfer.status === 'FAILED') {
        // A late success after a recorded failure: re-reserve the funds from retained.
        const ledger = new LedgerService(tx);
        await ledger.ensureUserRetainedAccount(transfer.userId);
        await ledger.post({
          reference: `transfer:${transfer.id}:re-reserve`,
          type: 'ADJUSTMENT',
          description: `Re-reserve funds for transfer ${transfer.providerReference} after late success`,
          userId: transfer.userId,
          transferId: transfer.id,
          postings: [
            { code: LEDGER_CODES.userRetained(transfer.userId), direction: 'DEBIT', amount: transfer.amount },
            { code: LEDGER_CODES.transferClearing, direction: 'CREDIT', amount: transfer.amount },
          ],
        });
      }
      const now = new Date();
      await tx.transfer.update({
        where: { id: transfer.id },
        data: {
          status: 'SUCCEEDED',
          providerTransferId: details?.providerTransferId ?? transfer.providerTransferId,
          fee: details?.fee ?? transfer.fee,
          failureReason: null,
          completedAt: now,
        },
      });
      const ledger = new LedgerService(tx);
      await ledger.ensureUserRetainedAccount(transfer.userId);
      await ledger.post({
        reference: `transfer:${transfer.id}:completed`,
        type: 'BENEFICIARY_TRANSFER_COMPLETED',
        description: `Beneficiary transfer to ${transfer.recipientAccountName} completed`,
        userId: transfer.userId,
        transferId: transfer.id,
        splitExecutionId: transfer.splitExecutionId ?? undefined,
        postings: [
          { code: LEDGER_CODES.transferClearing, direction: 'DEBIT', amount: transfer.amount },
          { code: LEDGER_CODES.providerFloat, direction: 'CREDIT', amount: transfer.amount },
        ],
      });
      if (transfer.splitAllocationId) {
        await tx.splitAllocation.update({
          where: { id: transfer.splitAllocationId },
          data: { status: 'COMPLETED', failureReason: null },
        });
      }
      let executionId: string | null = null;
      let becameFinal = false;
      if (transfer.splitExecutionId) {
        executionId = transfer.splitExecutionId;
        const res = await this.recomputeExecution(tx, transfer.splitExecutionId);
        becameFinal = res.becameFinal;
      }
      return { becameFinal, executionId };
    });
    if (outcome.executionId && outcome.becameFinal) await this.sendSplitCompletedEmail(outcome.executionId);
  }

  async markTransferFailed(
    transferId: string,
    status: 'FAILED' | 'REVERSED',
    reason: string,
    allocationReason?: string,
    fee?: bigint,
    providerTransferId?: string,
  ) {
    const outcome = await this.prisma.$transaction(async (tx) => {
      const transfer = await tx.transfer.findUnique({ where: { id: transferId } });
      if (!transfer) throw notFound('Transfer not found.');
      const from = transfer.status;
      const allowed =
        from === 'PENDING' || from === 'PROCESSING' || (from === 'SUCCEEDED' && status === 'REVERSED');
      if (!allowed) {
        return { becameFinal: false, executionId: null as string | null, notify: null };
      }

      const ledger = new LedgerService(tx);
      await LedgerService.ensureSystemAccounts(tx);
      await ledger.ensureUserRetainedAccount(transfer.userId);

      const wasSucceeded = from === 'SUCCEEDED';
      if (!wasSucceeded) {
        // Pending or processing: release the reservation back to the user's retained balance.
        await ledger.post({
          reference: `transfer:${transfer.id}:failed`,
          type: 'TRANSFER_FAILED_REVERSAL',
          description: `Transfer to ${transfer.recipientAccountName} failed; funds returned to retained balance`,
          userId: transfer.userId,
          transferId: transfer.id,
          splitExecutionId: transfer.splitExecutionId ?? undefined,
          postings: [
            { code: LEDGER_CODES.transferClearing, direction: 'DEBIT', amount: transfer.amount },
            { code: LEDGER_CODES.userRetained(transfer.userId), direction: 'CREDIT', amount: transfer.amount },
          ],
        });
      } else {
        // Succeeded earlier and now reversed: bring the cash back from provider, restore liability.
        await ledger.post({
          reference: `transfer:${transfer.id}:reversed`,
          type: 'TRANSFER_REVERSED',
          description: `Transfer to ${transfer.recipientAccountName} reversed by receiving bank`,
          userId: transfer.userId,
          transferId: transfer.id,
          splitExecutionId: transfer.splitExecutionId ?? undefined,
          postings: [
            { code: LEDGER_CODES.providerFloat, direction: 'DEBIT', amount: transfer.amount },
            { code: LEDGER_CODES.userRetained(transfer.userId), direction: 'CREDIT', amount: transfer.amount },
          ],
        });
      }

      await tx.transfer.update({
        where: { id: transfer.id },
        data: {
          status,
          failureReason: reason.slice(0, 500),
          ...(fee !== undefined ? { fee } : {}),
          ...(providerTransferId ? { providerTransferId } : {}),
          completedAt: new Date(),
        },
      });
      if (transfer.splitAllocationId) {
        await tx.splitAllocation.update({
          where: { id: transfer.splitAllocationId },
          data: { status: 'FAILED', failureReason: (allocationReason ?? reason).slice(0, 500) },
        });
      }
      let executionId: string | null = null;
      let becameFinal = false;
      if (transfer.splitExecutionId) {
        executionId = transfer.splitExecutionId;
        const res = await this.recomputeExecution(tx, transfer.splitExecutionId);
        becameFinal = res.becameFinal;
      }
      return {
        becameFinal,
        executionId,
        notify: {
          userId: transfer.userId,
          amount: transfer.amount,
          name: transfer.recipientAccountName,
        },
      };
    });

    const notify = outcome.notify;
    if (notify) {
      const user = await this.prisma.user.findUnique({ where: { id: notify.userId } });
      if (user) {
        await this.email.send({
          to: user.email,
          userId: user.id,
          template: 'transfer_failed',
          subject: `Transfer failed: ${formatNaira(notify.amount)} NGN`,
          text: `Hello ${user.firstName},\n\nYour PaySplit transfer of ${formatNaira(notify.amount)} NGN to ${notify.name} failed. Reason: ${reason}.\n\nThe funds have been returned to your retained balance.`,
          data: { transferId, executionId: outcome.executionId ?? null, amount: notify.amount },
        });
      }
    }
    if (outcome.executionId && outcome.becameFinal) await this.sendSplitCompletedEmail(outcome.executionId);
  }

  /** Recompute execution totals, enforce the reconciliation invariant and update statuses. */
  private async recomputeExecution(
    tx: PrismaTx,
    executionId: string,
  ): Promise<{ execution: SplitExecution; becameFinal: boolean; salaryEventId: string }> {
    const execution = await tx.splitExecution.findUniqueOrThrow({
      where: { id: executionId },
      include: { allocations: true },
    });
    let savings = 0n;
    let beneficiaryCompleted = 0n;
    let reserved = 0n;
    let failed = 0n;
    let pendingCount = 0;
    let completedCount = 0;
    let failedCount = 0;

    for (const a of execution.allocations) {
      if (a.status === 'COMPLETED') {
        completedCount += 1;
        if (a.kind === 'WALLET') savings += a.amount;
        else beneficiaryCompleted += a.amount;
      } else if (a.status === 'FAILED') {
        failedCount += 1;
        failed += a.amount;
      } else {
        pendingCount += 1;
        reserved += a.amount;
      }
    }

    const retained = execution.totalAmount - savings - beneficiaryCompleted - reserved;
    if (retained < 0n) {
      throw new Error(`Reconciliation invariant violated for execution ${executionId}: negative retained balance`);
    }
    const reconciled =
      savings + beneficiaryCompleted + reserved + retained === execution.totalAmount;
    if (!reconciled) {
      throw new Error(`Reconciliation invariant violated for execution ${executionId}`);
    }

    let status: 'PROCESSING' | 'COMPLETED' | 'COMPLETED_WITH_FAILURES' | 'FAILED';
    if (pendingCount > 0) status = 'PROCESSING';
    else if (failedCount > 0 && completedCount > 0) status = 'COMPLETED_WITH_FAILURES';
    else if (failedCount > 0) status = 'FAILED';
    else status = 'COMPLETED';

    const wasFinal = execution.status !== 'PROCESSING' && execution.completedAt !== null;
    const isFinal = status !== 'PROCESSING';
    const becameFinal = isFinal && !wasFinal;

    const updated = await tx.splitExecution.update({
      where: { id: executionId },
      data: {
        status,
        savingsAmount: savings,
        beneficiaryAmount: beneficiaryCompleted,
        retainedAmount: retained,
        reservedAmount: reserved,
        failedAmount: failed,
        ...(isFinal ? { completedAt: execution.completedAt ?? new Date() } : { completedAt: null }),
      },
    });
    const eventStatus =
      status === 'COMPLETED'
        ? 'COMPLETED'
        : status === 'COMPLETED_WITH_FAILURES'
          ? 'COMPLETED_WITH_FAILURES'
          : status === 'FAILED'
            ? 'FAILED'
            : 'PROCESSING';
    await tx.salaryEvent.update({
      where: { id: execution.salaryEventId },
      data: { status: eventStatus },
    });
    return { execution: updated, becameFinal, salaryEventId: execution.salaryEventId };
  }

  private async sendSplitCompletedEmail(executionId: string): Promise<void> {
    const execution = await this.prisma.splitExecution.findUnique({
      where: { id: executionId },
      include: { salaryEvent: true, allocations: true },
    });
    if (!execution) return;
    const user = await this.prisma.user.findUnique({ where: { id: execution.userId } });
    if (!user) return;
    const lines = execution.allocations.map(
      (a) => `- ${a.targetName}: ${formatNaira(a.amount)} NGN (${a.status})`,
    );
    await this.email.send({
      to: user.email,
      userId: user.id,
      template: 'split_completed',
      subject: `Salary split ${execution.status.toLowerCase().replace(/_/g, ' ')} (${formatNaira(execution.totalAmount)} NGN)`,
      text: `Hello ${user.firstName},\n\nYour salary of ${formatNaira(execution.totalAmount)} NGN was processed.\nStatus: ${execution.status}\n\n${lines.join('\n')}\n- Retained balance: ${formatNaira(execution.retainedAmount)} NGN\n\nReference: ${execution.salaryEvent.providerReference}`,
      data: { executionId: execution.id, salaryEventId: execution.salaryEventId, status: execution.status, totalAmount: execution.totalAmount },
    });
  }

  /**
   * Reprocess or reconcile a transfer: fetch its current provider status and
   * apply it. Safe to call repeatedly.
   */
  async reconcileTransfer(transferId: string, userId?: string) {
    const transfer = await this.prisma.transfer.findFirst({
      where: { id: transferId, ...(userId ? { userId } : {}) },
    });
    if (!transfer) throw notFound('Transfer not found.');

    if (!this.paymentProvider.configured) {
      throw serviceUnavailable(
        'payment_provider_not_configured',
        'Payment provider credentials are not configured. Set HEPAID_SECRET_KEY.',
      );
    }

    if (transfer.status === 'PENDING' && !transfer.providerTransferId) {
      // The provider may never have received this transfer; creating it again
      // reuses the same Idempotency-Key, so this is safe.
      await this.initiateTransfer(transfer.id);
    }

    const current = await this.prisma.transfer.findUniqueOrThrow({ where: { id: transfer.id } });
    if (current.status === 'PENDING' || current.status === 'PROCESSING') {
      try {
        const providerState = await this.paymentProvider.getTransfer(current.providerReference);
        await this.applyTransferProviderResult(current.id, providerState);
      } catch (err) {
        if (err instanceof ProviderApiError && err.httpStatus === 404) {
          // Provider never received the transfer; keep pending for a retry.
          return { transfer: current, providerStatus: null };
        }
        if (!(err instanceof ProviderApiError)) throw err;
      }
    }
    return { transfer: await this.prisma.transfer.findUniqueOrThrow({ where: { id: transfer.id } }) };
  }

  async applyProviderTransferStatus(
    transferId: string,
    providerStatus: string,
    failureReason?: string,
    providerTransferId?: string,
  ) {
    // Accept both HePaid's PascalCase ("Succeeded") and internal enum ("SUCCEEDED").
    const normalized = providerStatus.toUpperCase();
    if (normalized === 'SUCCEEDED') {
      await this.markTransferSucceeded(transferId, { providerTransferId });
    } else if (normalized === 'FAILED') {
      await this.markTransferFailed(
        transferId,
        'FAILED',
        failureReason ?? 'Transfer failed at provider.',
        undefined,
        undefined,
        providerTransferId,
      );
    } else if (normalized === 'REVERSED') {
      await this.markTransferFailed(
        transferId,
        'REVERSED',
        failureReason ?? 'Transfer was reversed by the receiving bank.',
        undefined,
        undefined,
        providerTransferId,
      );
    } else if (normalized === 'PROCESSING') {
      const t = await this.prisma.transfer.findUnique({ where: { id: transferId } });
      if (t && (t.status === 'PENDING' || t.status === 'PROCESSING')) {
        await this.prisma.transfer.update({
          where: { id: transferId },
          data: { status: 'PROCESSING', providerTransferId: providerTransferId ?? t.providerTransferId },
        });
      }
    }
  }
}
