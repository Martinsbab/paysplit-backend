import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize } from '../../lib/serialize.js';
import { CollectionAccountService } from './accounts.service.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

const accountSchema = z.object({
  id: z.string(),
  userId: z.string(),
  provider: z.string(),
  providerReference: z.string(),
  providerWalletId: z.string().nullable(),
  accountName: z.string(),
  accounts: z.any(),
  status: z.string(),
  failureReason: z.string().nullable(),
  createdAt: z.union([z.string(), z.date()]),
  updatedAt: z.union([z.string(), z.date()]),
});

export async function collectionAccountRoutes(app: FastifyInstance): Promise<void> {
  const service = new CollectionAccountService(app.prisma, app.paymentProvider);

  app.post(
    '/collection-accounts',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Collection Accounts'],
        summary: 'Create a dedicated collection account (HePaid wallet with funding accounts)',
        description:
          'Reserves a dedicated account for the user at HePaid. Incoming transfers to these account numbers are credited to the user and trigger salary processing. Identity is passed through to the provider and never stored.',
        security: [{ bearerAuth: [] }],
        body: z
          .object({
            accountName: z.string().min(1).max(100).optional(),
            identity: z
              .object({
                type: z.enum(['BVN', 'NIN']),
                number: z.string().regex(/^\d{11}$/),
              })
              .optional(),
          })
          .default({}),
        response: { 201: envelope(accountSchema) },
      },
    },
    async (request, reply) => {
      const user = currentUser(request);
      const body = (request.body ?? {}) as {
        accountName?: string;
        identity?: { type: 'BVN' | 'NIN'; number: string };
      };
      const account = await service.create(user.id, body);
      return reply.code(201).send(serialize({ success: true as const, data: account }));
    },
  );

  app.get(
    '/collection-accounts',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Collection Accounts'],
        summary: 'List your collection accounts',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.array(accountSchema)) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return { success: true as const, data: serialize(await service.list(user.id)) };
    },
  );

  app.get(
    '/collection-accounts/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Collection Accounts'],
        summary: 'Get a collection account',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(accountSchema) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await service.get(user.id, id)) };
    },
  );
}
