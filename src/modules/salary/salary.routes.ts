import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize, applyPagination, paged } from '../../lib/serialize.js';
import { badRequest } from '../../lib/errors.js';
import { SalaryService } from './salary.service.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

const salaryStatusSchema = z.enum([
  'RECEIVED',
  'VERIFIED',
  'PROCESSING',
  'COMPLETED',
  'COMPLETED_WITH_FAILURES',
  'FAILED',
]);
const transferStatusSchema = z.enum(['PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'REVERSED']);

export async function salaryRoutes(app: FastifyInstance): Promise<void> {
  const service = new SalaryService(app.prisma, app.config, app.paymentProvider, app.emailService);

  app.post(
    '/salary-events/verify',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Salary Events'],
        summary: 'Verify an incoming provider payment and register it as a salary event',
        description:
          'The client only supplies the provider payment reference. The server fetches the payment from HePaid, confirms it succeeded and was received by one of the user\'s collection accounts. The client never supplies the amount.',
        security: [{ bearerAuth: [] }],
        body: z.object({ providerReference: z.string().min(3).max(200) }),
        response: {
          200: envelope(
            z.object({
              salaryEvent: z.any(),
              alreadyRegistered: z.boolean(),
            }),
          ),
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { providerReference } = request.body as { providerReference: string };
      const result = await service.verifyAndRegisterManual(user.id, providerReference);
      return { success: true as const, data: serialize(result) };
    },
  );

  app.post(
    '/salary-events/:id/execute',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Salary Events'],
        summary: 'Manually execute the split for a verified salary event',
        description:
          'Calculates allocations with the default split rule, moves savings to wallets, initiates beneficiary transfers and writes the ledger. Idempotent: sending the same Idempotency-Key or calling again for an already processed salary event returns the existing execution.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        headers: z.object({ 'idempotency-key': z.string().min(1).max(200).optional() }).passthrough(),
        response: {
          200: envelope(z.object({ execution: z.any(), alreadyProcessed: z.boolean() })),
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const key = (request.headers['idempotency-key'] as string | undefined)?.trim() || undefined;
      if (key && key.length > 200) throw badRequest('invalid_idempotency_key', 'Idempotency-Key is too long.');
      const result = await service.executeSplit(user.id, id, key);
      return { success: true as const, data: serialize(result) };
    },
  );

  app.get(
    '/salary-events',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Salary Events'],
        summary: 'List salary events for the current user',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          page: z.coerce.number().int().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
          status: salaryStatusSchema.optional(),
        }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const q = request.query as { page?: number; limit?: number; status?: string };
      const { page, limit, skip, take } = applyPagination(q.page, q.limit);
      const where = { userId: user.id, ...(q.status ? { status: q.status as never } : {}) };
      const [items, total] = await Promise.all([
        app.prisma.salaryEvent.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take,
          include: { execution: { select: { id: true, status: true, retainedAmount: true } } },
        }),
        app.prisma.salaryEvent.count({ where }),
      ]);
      return { success: true as const, data: serialize(paged(items, total, page, limit)) };
    },
  );

  app.get(
    '/salary-events/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Salary Events'],
        summary: 'Get salary event details with its split execution',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const event = await app.prisma.salaryEvent.findFirst({
        where: { id, userId: user.id },
        include: {
          collectionAccount: true,
          execution: {
            include: {
              allocations: { orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }] },
              transfers: true,
            },
          },
        },
      });
      if (!event) {
        const { notFound } = await import('../../lib/errors.js');
        throw notFound('Salary event not found.');
      }
      return { success: true as const, data: serialize(event) };
    },
  );

  app.get(
    '/split-executions',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Salary Events'],
        summary: 'List split executions for the current user',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          page: z.coerce.number().int().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
        }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const q = request.query as { page?: number; limit?: number };
      const { page, limit, skip, take } = applyPagination(q.page, q.limit);
      const [items, total] = await Promise.all([
        app.prisma.splitExecution.findMany({
          where: { userId: user.id },
          orderBy: { createdAt: 'desc' },
          skip,
          take,
          include: {
            salaryEvent: { select: { id: true, providerReference: true, amountPaid: true } },
            allocations: { orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }] },
            transfers: true,
          },
        }),
        app.prisma.splitExecution.count({ where: { userId: user.id } }),
      ]);
      return { success: true as const, data: serialize(paged(items, total, page, limit)) };
    },
  );

  app.get(
    '/split-executions/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Salary Events'],
        summary: 'Get split execution details, allocations and transfers',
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
            include: { beneficiary: { select: { id: true, name: true, bankName: true } } },
          },
          transfers: true,
        },
      });
      if (!execution) {
        const { notFound } = await import('../../lib/errors.js');
        throw notFound('Split execution not found.');
      }
      return { success: true as const, data: serialize(execution) };
    },
  );

  app.get(
    '/transfers',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Transfers'],
        summary: 'List beneficiary transfer attempts and their statuses',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          page: z.coerce.number().int().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
          status: transferStatusSchema.optional(),
        }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const q = request.query as { page?: number; limit?: number; status?: string };
      const { page, limit, skip, take } = applyPagination(q.page, q.limit);
      const where = { userId: user.id, ...(q.status ? { status: q.status as never } : {}) };
      const [items, total] = await Promise.all([
        app.prisma.transfer.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
        app.prisma.transfer.count({ where }),
      ]);
      return { success: true as const, data: serialize(paged(items, total, page, limit)) };
    },
  );

  app.get(
    '/transfers/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Transfers'],
        summary: 'Get transfer details',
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
        include: { beneficiary: { select: { id: true, name: true } } },
      });
      if (!transfer) {
        const { notFound } = await import('../../lib/errors.js');
        throw notFound('Transfer not found.');
      }
      return { success: true as const, data: serialize(transfer) };
    },
  );

  app.post(
    '/transfers/:id/reconcile',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Transfers'],
        summary: 'Reconcile a transfer with HePaid (safe retry for pending transfers)',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await service.reconcileTransfer(id, user.id)) };
    },
  );
}
