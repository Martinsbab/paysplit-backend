import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize } from '../../lib/serialize.js';
import { WalletService } from './wallets.service.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

const walletSchema = z.object({
  id: z.string(),
  userId: z.string(),
  name: z.string(),
  type: z.string(),
  currency: z.string(),
  status: z.string(),
  balance: z.union([z.number(), z.string()]),
  providerReference: z.string().nullable().optional(),
  providerAccounts: z.any().optional(),
  createdAt: z.union([z.string(), z.date()]),
  updatedAt: z.union([z.string(), z.date()]),
});

export async function walletRoutes(app: FastifyInstance): Promise<void> {
  const service = new WalletService(app.prisma, app.paymentProvider);
  const identitySchema = z
    .object({ type: z.enum(['BVN', 'NIN']), number: z.string().regex(/^\d{11}$/) })
    .describe('BVN or NIN of the wallet owner. Passed to HePaid to reserve the savings wallet; never stored.');

  app.post(
    '/wallets',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Wallets'],
        summary: 'Create a savings or general wallet',
        description:
          'With `identity`, PaySplit also reserves a HePaid wallet for it, and split savings are moved into that wallet through the payment sandbox. Without it, savings are held in the collection account and tracked in the ledger.',
        security: [{ bearerAuth: [] }],
        body: z.object({
          name: z.string().min(1).max(100),
          type: z.enum(['SAVINGS', 'GENERAL']).optional(),
          identity: identitySchema.optional(),
        }),
        response: { 201: envelope(walletSchema) },
      },
    },
    async (request, reply) => {
      const user = currentUser(request);
      const body = request.body as {
        name: string;
        type?: 'SAVINGS' | 'GENERAL';
        identity?: { type: 'BVN' | 'NIN'; number: string };
      };
      const wallet = await service.create(user.id, body);
      return reply.code(201).send(serialize({ success: true as const, data: wallet }));
    },
  );

  app.post(
    '/wallets/:id/provider-wallet',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Wallets'],
        summary: 'Back an existing wallet with a HePaid wallet',
        description:
          'Reserves a HePaid wallet for this savings wallet so future split savings move into it through the payment sandbox.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ identity: identitySchema }),
        response: { 200: envelope(walletSchema) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const { identity } = request.body as { identity: { type: 'BVN' | 'NIN'; number: string } };
      const wallet = await service.attachProviderWallet(user.id, id, identity);
      return serialize({ success: true as const, data: wallet });
    },
  );

  app.get(
    '/wallets',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Wallets'],
        summary: 'List your wallets',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.array(walletSchema)) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return { success: true as const, data: serialize(await service.list(user.id)) };
    },
  );

  app.get(
    '/wallets/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Wallets'],
        summary: 'Get a wallet',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(walletSchema) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await service.get(user.id, id)) };
    },
  );

  app.patch(
    '/wallets/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Wallets'],
        summary: 'Update a wallet name, type or status',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          name: z.string().min(1).max(100).optional(),
          type: z.enum(['SAVINGS', 'GENERAL']).optional(),
          status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
        }),
        response: { 200: envelope(walletSchema) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const body = request.body as { name?: string; type?: 'SAVINGS' | 'GENERAL'; status?: 'ACTIVE' | 'INACTIVE' };
      return { success: true as const, data: serialize(await service.update(user.id, id, body)) };
    },
  );

  app.delete(
    '/wallets/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Wallets'],
        summary: 'Deactivate a wallet (only when empty and not used by active rules)',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(walletSchema) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await service.deactivate(user.id, id)) };
    },
  );

  app.get(
    '/wallets/:id/balance',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Wallets'],
        summary: 'Get wallet balance and ledger reconciliation',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: envelope(
            z.object({
              walletId: z.string(),
              currency: z.string(),
              balanceKobo: z.number(),
              ledgerBalanceKobo: z.number(),
              reconciled: z.boolean(),
              status: z.string(),
            }),
          ),
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await service.balance(user.id, id)) };
    },
  );

  app.get(
    '/wallets/:id/transactions',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Wallets'],
        summary: 'List wallet transactions',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: envelope(
            z.array(
              z.object({
                id: z.string(),
                walletId: z.string(),
                type: z.string(),
                amount: z.union([z.number(), z.string()]),
                balanceAfter: z.union([z.number(), z.string()]),
                reference: z.string(),
                description: z.string(),
                createdAt: z.union([z.string(), z.date()]),
              }),
            ),
          ),
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await service.transactions(user.id, id)) };
    },
  );
}
