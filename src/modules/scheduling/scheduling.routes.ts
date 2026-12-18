import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize } from '../../lib/serialize.js';
import { SchedulingService } from './scheduling.service.js';
import { LedgerService } from '../../services/ledger.service.js';
import { SalaryService } from '../salary/salary.service.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

export async function schedulingRoutes(app: FastifyInstance): Promise<void> {
  const service = new SchedulingService(app.prisma);

  app.put(
    '/salary-schedules',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Salary Schedules'],
        summary: 'Create or update your monthly salary schedule',
        description:
          'Schedules create salary-cycle records and drive due-date checks. They never fund distributions: only verified incoming payments can do that.',
        security: [{ bearerAuth: [] }],
        body: z.object({
          dayOfMonth: z.number().int().min(1).max(31),
          expectedAmountKobo: z.number().int().positive().optional(),
          active: z.boolean().optional(),
        }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const body = request.body as { dayOfMonth: number; expectedAmountKobo?: number; active?: boolean };
      return { success: true as const, data: serialize(await service.upsertSchedule(user.id, body)) };
    },
  );

  app.get(
    '/salary-schedules',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Salary Schedules'],
        summary: 'Get your salary schedule and recent cycles',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return { success: true as const, data: serialize(await service.getSchedule(user.id)) };
    },
  );

  app.post(
    '/salary-schedules/run-check',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Salary Schedules'],
        summary: 'Run the salary-cycle check for the current user',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return { success: true as const, data: serialize(await service.checkDueCycles(new Date(), user.id)) };
    },
  );

  app.get(
    '/salary-schedules/cycles',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Salary Schedules'],
        summary: 'List your salary cycles',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return { success: true as const, data: serialize(await service.listCycles(user.id)) };
    },
  );

  app.post(
    '/admin/salary-cycles/run',
    {
      preHandler: [app.requireAdmin],
      schema: {
        tags: ['Admin'],
        summary: 'Run salary-cycle checks for all active schedules',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const actor = currentUser(request);
      const result = await service.checkDueCycles();
      await app.prisma.auditLog.create({
        data: {
          userId: actor.id,
          action: 'admin.salary_cycles.run',
          resourceType: 'SalaryCycle',
          ip: request.ip,
          metadata: { result: JSON.parse(JSON.stringify(serialize(result))) },
        },
      });
      return { success: true as const, data: serialize(result) };
    },
  );

  app.get(
    '/admin/ledger/reconcile',
    {
      preHandler: [app.requireAdmin],
      schema: {
        tags: ['Admin'],
        summary: 'Verify double-entry balance and wallet reconciliation',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const actor = currentUser(request);
      const ledger = new LedgerService(app.prisma);
      const totals = await ledger.totals();
      const wallets = await app.prisma.wallet.findMany();
      const mismatches: { walletId: string; storedBalance: bigint; ledgerBalance: bigint }[] = [];
      for (const w of wallets) {
        const ledgerBalance = await ledger.accountBalance(`WALLET:${w.id}`);
        if (ledgerBalance !== w.balance) {
          mismatches.push({ walletId: w.id, storedBalance: w.balance, ledgerBalance });
        }
      }
      await app.prisma.auditLog.create({
        data: {
          userId: actor.id,
          action: 'admin.ledger.reconcile',
          resourceType: 'Ledger',
          ip: request.ip,
          metadata: { walletsChecked: wallets.length, mismatches: mismatches.length },
        },
      });
      return {
        success: true as const,
        data: serialize({
          ledgerBalanced: totals.debits === totals.credits,
          totalDebitsKobo: totals.debits,
          totalCreditsKobo: totals.credits,
          walletsChecked: wallets.length,
          walletMismatches: mismatches,
        }),
      };
    },
  );

  app.post(
    '/admin/transfers/:id/reconcile',
    {
      preHandler: [app.requireAdmin],
      schema: {
        tags: ['Admin'],
        summary: 'Reconcile any transfer with the payment provider',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const actor = currentUser(request);
      const { id } = request.params as { id: string };
      const salary = new SalaryService(app.prisma, app.config, app.paymentProvider, app.emailService);
      const result = await salary.reconcileTransfer(id);
      await app.prisma.auditLog.create({
        data: {
          userId: actor.id,
          action: 'admin.transfer.reconcile',
          resourceType: 'Transfer',
          resourceId: id,
          ip: request.ip,
          metadata: { resultingStatus: result.transfer?.status ?? null },
        },
      });
      return { success: true as const, data: serialize(result) };
    },
  );
}
