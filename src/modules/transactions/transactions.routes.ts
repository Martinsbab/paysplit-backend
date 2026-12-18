import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize, applyPagination, paged } from '../../lib/serialize.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { LedgerService, LEDGER_CODES } from '../../services/ledger.service.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

const journalTypeSchema = z.enum([
  'SALARY_RECEIVED',
  'WALLET_ALLOCATION',
  'BENEFICIARY_TRANSFER_INITIATED',
  'BENEFICIARY_TRANSFER_COMPLETED',
  'TRANSFER_FAILED_REVERSAL',
  'TRANSFER_REVERSED',
  'WALLET_FUNDING',
  'WALLET_WITHDRAWAL',
  'ADJUSTMENT',
  'PROVIDER_FEE',
]);

export async function transactionRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/transactions',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Transactions'],
        summary: 'List ledger transactions (journal entries) for the current user',
        description: 'All amounts are in kobo. Filter by journal type and date range.',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          type: journalTypeSchema.optional(),
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
          page: z.coerce.number().int().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
        }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const q = request.query as { type?: string; from?: string; to?: string; page?: number; limit?: number };
      const { page, limit, skip, take } = applyPagination(q.page, q.limit);
      const where = {
        userId: user.id,
        ...(q.type ? { type: q.type as never } : {}),
        ...(q.from || q.to
          ? {
              createdAt: {
                ...(q.from ? { gte: new Date(q.from) } : {}),
                ...(q.to ? { lte: new Date(q.to) } : {}),
              },
            }
          : {}),
      };
      const [items, total] = await Promise.all([
        app.prisma.journalEntry.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take,
          include: {
            postings: {
              include: { ledgerAccount: { select: { code: true, name: true, type: true } } },
            },
          },
        }),
        app.prisma.journalEntry.count({ where }),
      ]);
      return { success: true as const, data: serialize(paged(items, total, page, limit)) };
    },
  );

  app.get(
    '/transactions/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Transactions'],
        summary: 'Get a single transaction (journal entry) with postings',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const tx = await app.prisma.journalEntry.findFirst({
        where: { id, userId: user.id },
        include: {
          postings: {
            include: { ledgerAccount: { select: { code: true, name: true, type: true } } },
          },
        },
      });
      if (!tx) throw notFound('Transaction not found.');
      return { success: true as const, data: serialize(tx) };
    },
  );

  app.get(
    '/balances',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Balances'],
        summary: 'Get wallet balances, retained balance and pending transfer reservations',
        description:
          'totalKobo = walletTotalKobo + retainedKobo + pendingTransfersKobo. All values are integer kobo.',
        security: [{ bearerAuth: [] }],
        response: {
          200: envelope(
            z.object({
              currency: z.string(),
              retainedKobo: z.number(),
              walletTotalKobo: z.number(),
              pendingTransfersKobo: z.number(),
              totalKobo: z.number(),
              wallets: z.array(
                z.object({
                  walletId: z.string(),
                  name: z.string(),
                  type: z.string(),
                  status: z.string(),
                  balanceKobo: z.number(),
                }),
              ),
            }),
          ),
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const ledger = new LedgerService(app.prisma);
      const retained = await ledger.accountBalance(LEDGER_CODES.userRetained(user.id));
      const wallets = await app.prisma.wallet.findMany({
        where: { userId: user.id },
        orderBy: { createdAt: 'asc' },
      });
      const walletTotal = wallets.reduce((sum, w) => sum + w.balance, 0n);
      const pendingAgg = await app.prisma.splitAllocation.aggregate({
        where: {
          status: 'PENDING',
          kind: 'BENEFICIARY',
          splitExecution: { userId: user.id },
        },
        _sum: { amount: true },
      });
      const pending = pendingAgg._sum.amount ?? 0n;
      return {
        success: true as const,
        data: serialize({
          currency: 'NGN',
          retainedKobo: retained,
          walletTotalKobo: walletTotal,
          pendingTransfersKobo: pending,
          totalKobo: retained + walletTotal + pending,
          wallets: wallets.map((w) => ({
            walletId: w.id,
            name: w.name,
            type: w.type,
            status: w.status,
            balanceKobo: w.balance,
          })),
        }),
      };
    },
  );

  app.get(
    '/statements',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Statements'],
        summary: 'Get an account statement for a date range',
        description:
          'Returns ledger entries affecting the user\'s balances (retained + wallets) with opening and closing balances, suitable for receipts and statements. All amounts are kobo.',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
        }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const q = request.query as { from?: string; to?: string };
      const from = q.from ? new Date(q.from) : new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
      const to = q.to ? new Date(q.to) : new Date();
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
        throw badRequest('invalid_date', 'from and to must be ISO 8601 datetimes.');
      }
      if (from > to) throw badRequest('invalid_range', 'from must be before to.');

      // Accounts owned by the user (retained + wallets) are all LIABILITY accounts.
      const accounts = await app.prisma.ledgerAccount.findMany({
        where: { userId: user.id, type: 'LIABILITY' },
        select: { id: true },
      });
      const accountIds = accounts.map((a) => a.id);

      const beforePostings = accountIds.length
        ? await app.prisma.ledgerPosting.findMany({
            where: { ledgerAccountId: { in: accountIds }, createdAt: { lt: from } },
          })
        : [];
      let opening = 0n;
      for (const p of beforePostings) {
        opening += p.direction === 'CREDIT' ? p.amount : -p.amount;
      }

      const journals = accountIds.length
        ? await app.prisma.journalEntry.findMany({
            where: {
              userId: user.id,
              createdAt: { gte: from, lte: to },
              postings: { some: { ledgerAccountId: { in: accountIds } } },
            },
            orderBy: { createdAt: 'asc' },
            include: {
              postings: {
                where: { ledgerAccountId: { in: accountIds } },
                include: { ledgerAccount: { select: { code: true, name: true } } },
              },
            },
          })
        : [];

      let running = opening;
      let totalCredits = 0n;
      let totalDebits = 0n;
      const entries = journals.map((j) => {
        let net = 0n;
        const postings = j.postings.map((p) => {
          const effect = p.direction === 'CREDIT' ? p.amount : -p.amount;
          net += effect;
          if (p.direction === 'CREDIT') totalCredits += p.amount;
          else totalDebits += p.amount;
          return {
            accountCode: p.ledgerAccount.code,
            accountName: p.ledgerAccount.name,
            direction: p.direction,
            amountKobo: p.amount,
          };
        });
        running += net;
        return {
          id: j.id,
          reference: j.reference,
          type: j.type,
          description: j.description,
          createdAt: j.createdAt,
          postings,
          netEffectKobo: net,
          balanceAfterKobo: running,
        };
      });

      return {
        success: true as const,
        data: serialize({
          period: { from, to },
          currency: 'NGN',
          openingBalanceKobo: opening,
          closingBalanceKobo: running,
          totalCreditsKobo: totalCredits,
          totalDebitsKobo: totalDebits,
          entries,
        }),
      };
    },
  );

  app.get(
    '/dashboard/summary',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Dashboard'],
        summary: 'Financial dashboard summary for the current user',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const ledger = new LedgerService(app.prisma);
      const [retained, wallets, pendingAgg, salaryAgg, lastExecution, pendingTransfers, beneficiaryCount, ruleCount, recentTransactions, collectionAccount] =
        await Promise.all([
          ledger.accountBalance(LEDGER_CODES.userRetained(user.id)),
          app.prisma.wallet.findMany({ where: { userId: user.id } }),
          app.prisma.splitAllocation.aggregate({
            where: { status: 'PENDING', kind: 'BENEFICIARY', splitExecution: { userId: user.id } },
            _sum: { amount: true },
          }),
          app.prisma.salaryEvent.aggregate({
            where: { userId: user.id },
            _count: { _all: true },
            _sum: { creditedAmount: true },
          }),
          app.prisma.splitExecution.findFirst({
            where: { userId: user.id },
            orderBy: { createdAt: 'desc' },
          }),
          app.prisma.transfer.count({ where: { userId: user.id, status: { in: ['PENDING', 'PROCESSING'] } } }),
          app.prisma.beneficiary.count({ where: { userId: user.id } }),
          app.prisma.splitRule.count({ where: { userId: user.id } }),
          app.prisma.journalEntry.findMany({
            where: { userId: user.id },
            orderBy: { createdAt: 'desc' },
            take: 5,
            include: { postings: { include: { ledgerAccount: { select: { code: true, name: true } } } } },
          }),
          app.prisma.collectionAccount.findFirst({
            where: { userId: user.id, status: 'ACTIVE' },
            orderBy: { createdAt: 'desc' },
          }),
        ]);
      const walletTotal = wallets.reduce((sum, w) => sum + w.balance, 0n);
      const pending = pendingAgg._sum.amount ?? 0n;
      return {
        success: true as const,
        data: serialize({
          user: { id: user.id, email: user.email, kycStatus: user.kycStatus },
          collectionAccount: collectionAccount
            ? {
                id: collectionAccount.id,
                accountName: collectionAccount.accountName,
                accounts: collectionAccount.accounts,
                status: collectionAccount.status,
              }
            : null,
          balances: {
            currency: 'NGN',
            retainedKobo: retained,
            walletTotalKobo: walletTotal,
            pendingTransfersKobo: pending,
            totalKobo: retained + walletTotal + pending,
          },
          wallets: wallets.map((w) => ({
            id: w.id,
            name: w.name,
            type: w.type,
            status: w.status,
            balanceKobo: w.balance,
          })),
          salaryEvents: {
            count: salaryAgg._count._all,
            totalReceivedKobo: salaryAgg._sum.creditedAmount ?? 0n,
          },
          lastExecution: lastExecution
            ? {
                id: lastExecution.id,
                status: lastExecution.status,
                totalAmountKobo: lastExecution.totalAmount,
                retainedAmountKobo: lastExecution.retainedAmount,
                savingsAmountKobo: lastExecution.savingsAmount,
                beneficiaryAmountKobo: lastExecution.beneficiaryAmount,
                reservedAmountKobo: lastExecution.reservedAmount,
                failedAmountKobo: lastExecution.failedAmount,
                createdAt: lastExecution.createdAt,
                completedAt: lastExecution.completedAt,
              }
            : null,
          pendingTransfersCount: pendingTransfers,
          beneficiariesCount: beneficiaryCount,
          splitRulesCount: ruleCount,
          recentTransactions,
        }),
      };
    },
  );
}
