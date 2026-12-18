import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize } from '../../lib/serialize.js';
import { BeneficiaryService } from './beneficiaries.service.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

const beneficiarySchema = z.object({
  id: z.string(),
  userId: z.string(),
  name: z.string(),
  bankCode: z.string(),
  bankName: z.string().nullable(),
  accountNumber: z.string(),
  resolvedAccountName: z.string().nullable(),
  validationStatus: z.string(),
  validationMessage: z.string().nullable(),
  createdAt: z.union([z.string(), z.date()]),
  updatedAt: z.union([z.string(), z.date()]),
});

export async function beneficiaryRoutes(app: FastifyInstance): Promise<void> {
  const service = new BeneficiaryService(app.prisma, app.paymentProvider);

  app.post(
    '/beneficiaries',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Beneficiaries'],
        summary: 'Create a beneficiary and validate the bank account with the payment provider',
        security: [{ bearerAuth: [] }],
        body: z.object({
          name: z.string().min(1).max(120),
          bankCode: z.string().min(2).max(10),
          bankName: z.string().min(1).max(100).optional(),
          accountNumber: z.string().regex(/^\d{10}$/, 'Account number must be 10 digits'),
        }),
        response: { 201: envelope(beneficiarySchema) },
      },
    },
    async (request, reply) => {
      const user = currentUser(request);
      const body = request.body as {
        name: string;
        bankCode: string;
        bankName?: string;
        accountNumber: string;
      };
      const b = await service.create(user.id, body);
      return reply.code(201).send(serialize({ success: true as const, data: b }));
    },
  );

  app.get(
    '/beneficiaries',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Beneficiaries'],
        summary: 'List your beneficiaries',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.array(beneficiarySchema)) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return { success: true as const, data: serialize(await service.list(user.id)) };
    },
  );

  app.get(
    '/beneficiaries/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Beneficiaries'],
        summary: 'Get a beneficiary',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(beneficiarySchema) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await service.get(user.id, id)) };
    },
  );

  app.patch(
    '/beneficiaries/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Beneficiaries'],
        summary: 'Update a beneficiary (re-validates when bank details change)',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          name: z.string().min(1).max(120).optional(),
          bankCode: z.string().min(2).max(10).optional(),
          bankName: z.string().min(1).max(100).optional(),
          accountNumber: z.string().regex(/^\d{10}$/).optional(),
        }),
        response: { 200: envelope(beneficiarySchema) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const body = request.body as {
        name?: string;
        bankCode?: string;
        bankName?: string;
        accountNumber?: string;
      };
      return { success: true as const, data: serialize(await service.update(user.id, id, body)) };
    },
  );

  app.post(
    '/beneficiaries/:id/validate',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Beneficiaries'],
        summary: 'Re-run bank account name enquiry for a beneficiary',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(beneficiarySchema) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await service.validate(user.id, id)) };
    },
  );

  app.delete(
    '/beneficiaries/:id',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Beneficiaries'],
        summary: 'Delete a beneficiary (only when unused)',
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
}
