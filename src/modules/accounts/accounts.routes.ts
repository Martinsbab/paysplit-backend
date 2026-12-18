import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize } from '../../lib/serialize.js';
import { CollectionAccountService } from './accounts.service.js';
import { SalaryService } from '../salary/salary.service.js';
import { AppError, notFound, unprocessable } from '../../lib/errors.js';
import { newId } from '../../lib/crypto.js';
import { ProviderApiError } from '../../providers/payment/types.js';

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
  const salary = new SalaryService(app.prisma, app.config, app.paymentProvider, app.emailService);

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

  app.post(
    '/collection-accounts/:id/sync',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Collection Accounts'],
        summary: 'Check HePaid for new salary payments and split them',
        description:
          'Reads the collection wallet statement at HePaid, confirms each new credit with the provider, registers it as a salary event and runs the split automatically. Safe to call any number of times: a payment is registered and split once, whether it arrived by webhook, sync or manual verify. The same check runs on the scheduled job.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await salary.syncCollectionAccount(id, user.id)) };
    },
  );

  app.post(
    '/collection-accounts/:id/simulate-payin',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Collection Accounts'],
        summary: 'Sandbox only: simulate a salary pay-in to the collection account',
        description:
          'Available only with a HePaid **test** key and `SANDBOX_SIMULATION_ENABLED=true`. Credits the collection wallet at HePaid from the sandbox organisation balance (a real HePaid wallet credit, no real money), then runs the same sync that detects salaries, so the split executes automatically. Amount is in kobo, ₦100 to ₦10,000,000.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          amountKobo: z.number().int().min(10_000).max(1_000_000_000),
          narration: z.string().min(1).max(100).optional(),
        }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      if (!app.config.sandboxSimulationEnabled || !app.paymentProvider.testMode) {
        throw notFound('Pay-in simulation is not available on this deployment.');
      }
      const { id } = request.params as { id: string };
      const { amountKobo, narration } = request.body as { amountKobo: number; narration?: string };
      const account = await service.get(user.id, id);
      if (account.status !== 'ACTIVE') {
        throw unprocessable('collection_account_inactive', 'The collection account is not active.');
      }
      const reference = `pssim_${newId().replace(/-/g, '')}`;
      try {
        await app.paymentProvider.creditWallet({
          walletReference: account.providerReference,
          reference,
          idempotencyKey: reference,
          amount: BigInt(amountKobo),
          currency: 'NGN',
          narration: narration ?? 'Simulated salary (sandbox)',
          metadata: { userId: user.id, simulated: 'true' },
        });
      } catch (err) {
        if (err instanceof ProviderApiError) {
          throw new AppError(502, 'payment_provider_error', `HePaid refused the sandbox credit: ${err.message}`);
        }
        throw err;
      }
      await app.prisma.auditLog.create({
        data: {
          userId: user.id,
          action: 'SANDBOX_PAYIN_SIMULATED',
          resourceType: 'CollectionAccount',
          resourceId: account.id,
          metadata: { providerReference: reference, amountKobo },
          ip: request.ip,
        },
      });
      const sync = await salary.syncCollectionAccount(account.id, user.id);
      return { success: true as const, data: serialize({ providerReference: reference, ...sync }) };
    },
  );
}
