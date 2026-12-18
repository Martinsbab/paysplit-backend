import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize } from '../../lib/serialize.js';
import { badRequest } from '../../lib/errors.js';
import { SplitRuleService, type RuleItemInput } from './splits.service.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

const itemInput = z.object({
  type: z.enum(['FIXED', 'PERCENTAGE']),
  value: z.number().int().nonnegative(),
  targetType: z.enum(['BENEFICIARY', 'WALLET']),
  beneficiaryId: z.string().uuid().optional(),
  walletId: z.string().uuid().optional(),
  priority: z.number().int().min(0).max(100000).optional(),
  active: z.boolean().optional(),
});

const ruleViewSchema = z.object({
  id: z.string(),
  userId: z.string(),
  name: z.string(),
  isDefault: z.boolean(),
  createdAt: z.union([z.string(), z.date()]),
  updatedAt: z.union([z.string(), z.date()]),
  items: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      value: z.union([z.number(), z.string()]),
      targetType: z.string(),
      beneficiaryId: z.string().nullable(),
      walletId: z.string().nullable(),
      priority: z.number(),
      active: z.boolean(),
      targetName: z.string(),
    }),
  ),
});

export async function splitRuleRoutes(app: FastifyInstance): Promise<void> {
  const service = new SplitRuleService(app.prisma, app.config);

  app.post(
    '/split-rules',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Split Rules'],
        summary: 'Create a salary split rule',
        description:
          'Create a rule with FIXED (kobo) and/or PERCENTAGE (basis points, 10000 = 100%) allocations. First rule becomes the default. Active beneficiary rules require VERIFIED KYC.',
        security: [{ bearerAuth: [] }],
        body: z.object({
          name: z.string().min(1).max(100),
          isDefault: z.boolean().optional(),
          items: z.array(itemInput).min(1).max(50),
        }),
        response: { 201: envelope(ruleViewSchema) },
      },
    },
    async (request, reply) => {
      const user = currentUser(request);
      const body = request.body as { name: string; isDefault?: boolean; items: RuleItemInput[] };
      const rule = await service.create(user.id, user.kycStatus, body);
      return reply.code(201).send(serialize({ success: true as const, data: rule }));
    },
  );

  app.get(
    '/split-rules',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Split Rules'],
        summary: 'List split rules',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.array(ruleViewSchema)) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return { success: true as const, data: serialize(await service.list(user.id)) };
    },
  );

  app.get(
    '/split-rules/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Split Rules'],
        summary: 'Get a split rule with items',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(ruleViewSchema) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await service.get(user.id, id)) };
    },
  );

  app.put(
    '/split-rules/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Split Rules'],
        summary: 'Update a split rule (replaces items when provided)',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          name: z.string().min(1).max(100).optional(),
          isDefault: z.boolean().optional(),
          items: z.array(itemInput).min(1).max(50).optional(),
        }),
        response: { 200: envelope(ruleViewSchema) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const body = request.body as { name?: string; isDefault?: boolean; items?: RuleItemInput[] };
      return {
        success: true as const,
        data: serialize(await service.update(user.id, user.kycStatus, id, body)),
      };
    },
  );

  app.delete(
    '/split-rules/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Split Rules'],
        summary: 'Delete a split rule',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(z.object({ deleted: z.boolean() })) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: await service.remove(user.id, id) };
    },
  );

  app.post(
    '/split-rules/:id/preview',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Split Rules'],
        summary: 'Preview allocations for a salary amount (integer kobo)',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ amountKobo: z.number().int().positive() }),
        response: {
          200: envelope(
            z.object({
              ruleId: z.string(),
              ruleName: z.string(),
              amountKobo: z.number(),
              allocations: z.array(
                z.object({
                  ruleItemId: z.string().nullable(),
                  kind: z.string(),
                  type: z.string(),
                  value: z.number(),
                  amountKobo: z.number(),
                  priority: z.number(),
                  targetName: z.string(),
                  beneficiaryId: z.string().nullable(),
                  walletId: z.string().nullable(),
                }),
              ),
              skipped: z.array(z.object({ ruleItemId: z.string(), reason: z.string() })),
              totalAllocatedKobo: z.number(),
              retainedKobo: z.number(),
              percentageTotalBps: z.number(),
            }),
          ),
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const { amountKobo } = request.body as { amountKobo: number };
      if (!Number.isSafeInteger(amountKobo) || amountKobo <= 0) {
        throw badRequest('invalid_amount', 'amountKobo must be a positive integer.');
      }
      const preview = await service.preview(user.id, user.kycStatus, id, BigInt(amountKobo));
      return { success: true as const, data: serialize(preview) };
    },
  );
}
