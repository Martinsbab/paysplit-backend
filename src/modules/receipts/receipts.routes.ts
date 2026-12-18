import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize } from '../../lib/serialize.js';
import { notFound } from '../../lib/errors.js';
import { formatNaira } from '../../lib/money.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

/** Stable, human-readable receipt number derived from the record id. */
function receiptNumber(prefix: string, id: string, at: Date): string {
  const ymd = at.toISOString().slice(0, 10).replace(/-/g, '');
  return `${prefix}-${ymd}-${id.replace(/-/g, '').slice(0, 10).toUpperCase()}`;
}

function money(kobo: bigint) {
  return { kobo, naira: formatNaira(kobo) };
}

/**
 * Receipts are read-only views built from the stored transfer / execution and
 * its ledger journals. They are safe to render or print on web and mobile.
 */
export async function receiptRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/transfers/:id/receipt',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Receipts'],
        summary: 'Receipt for a beneficiary transfer',
        description:
          'Returns a printable receipt with sender, recipient, amount (kobo and formatted NGN), fee, status, provider reference and the ledger journal references for the transfer. `final` is false while the transfer is PENDING/PROCESSING.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const transfer = await app.prisma.transfer.findFirst({
        where: { id, userId: user.id },
        include: { user: { select: { firstName: true, lastName: true, email: true } } },
      });
      if (!transfer) throw notFound('Transfer not found.');
      const journals = await app.prisma.journalEntry.findMany({
        where: { transferId: transfer.id },
        orderBy: { createdAt: 'asc' },
        select: { id: true, reference: true, type: true, createdAt: true },
      });
      const receipt = {
        receiptNumber: receiptNumber('TRF', transfer.id, transfer.createdAt),
        kind: 'BENEFICIARY_TRANSFER',
        issuedAt: new Date(),
        final: ['SUCCEEDED', 'FAILED', 'REVERSED'].includes(transfer.status),
        status: transfer.status,
        currency: transfer.currency,
        amount: money(transfer.amount),
        fee: money(transfer.fee),
        narration: transfer.narration,
        sender: {
          name: `${transfer.user.firstName} ${transfer.user.lastName}`,
          email: transfer.user.email,
          sourceWalletReference: transfer.sourceWalletReference,
        },
        recipient: {
          beneficiaryId: transfer.beneficiaryId,
          accountName: transfer.recipientAccountName,
          accountNumber: transfer.recipientAccountNumber,
          bankCode: transfer.recipientBankCode,
          bankName: transfer.recipientBankName,
        },
        references: {
          transferId: transfer.id,
          providerReference: transfer.providerReference,
          providerTransferId: transfer.providerTransferId,
          splitExecutionId: transfer.splitExecutionId,
        },
        failureReason: transfer.failureReason,
        initiatedAt: transfer.createdAt,
        completedAt: transfer.completedAt,
        ledgerJournals: journals,
      };
      return { success: true as const, data: serialize(receipt) };
    },
  );

  app.get(
    '/split-executions/:id/receipt',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Receipts'],
        summary: 'Receipt for a salary split (one pay cycle)',
        description:
          'Line-by-line breakdown of how one incoming salary was split: each allocation with its rule (FIXED kobo / PERCENTAGE basis points), target, amount and status, plus totals. `totals.reconciled` is true when savings + beneficiary + retained + reserved equals the salary amount.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const execution = await app.prisma.splitExecution.findFirst({
        where: { id, userId: user.id },
        include: {
          salaryEvent: true,
          allocations: {
            orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
            include: { transfer: { select: { id: true, status: true, providerReference: true } } },
          },
          user: { select: { firstName: true, lastName: true, email: true } },
        },
      });
      if (!execution) throw notFound('Split execution not found.');
      const sum =
        execution.savingsAmount + execution.beneficiaryAmount + execution.retainedAmount + execution.reservedAmount;
      const receipt = {
        receiptNumber: receiptNumber('SPL', execution.id, execution.createdAt),
        kind: 'SALARY_SPLIT',
        issuedAt: new Date(),
        final: execution.status !== 'PROCESSING',
        status: execution.status,
        currency: execution.salaryEvent.currency,
        account: {
          name: `${execution.user.firstName} ${execution.user.lastName}`,
          email: execution.user.email,
        },
        salary: {
          salaryEventId: execution.salaryEventId,
          providerReference: execution.salaryEvent.providerReference,
          senderName: execution.salaryEvent.senderName,
          receivedAt: execution.salaryEvent.receivedAt,
          amountPaid: money(execution.salaryEvent.amountPaid),
          fee: money(execution.salaryEvent.fee),
          credited: money(execution.salaryEvent.creditedAmount),
        },
        lines: execution.allocations.map((a) => ({
          allocationId: a.id,
          target: a.kind,
          targetName: a.targetName,
          walletId: a.walletId,
          beneficiaryId: a.beneficiaryId,
          rule: a.type === 'PERCENTAGE' ? { type: a.type, basisPoints: a.value } : { type: a.type, kobo: a.value },
          amount: money(a.amount),
          status: a.status,
          failureReason: a.failureReason,
          transfer: a.transfer,
        })),
        totals: {
          total: money(execution.totalAmount),
          savings: money(execution.savingsAmount),
          beneficiaries: money(execution.beneficiaryAmount),
          retained: money(execution.retainedAmount),
          reservedForPendingTransfers: money(execution.reservedAmount),
          reconciled: sum === execution.totalAmount,
        },
        processedAt: execution.createdAt,
        completedAt: execution.completedAt,
      };
      return { success: true as const, data: serialize(receipt) };
    },
  );
}
