import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize } from '../../lib/serialize.js';
import { KycService } from './kyc.service.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

export async function kycRoutes(app: FastifyInstance): Promise<void> {
  const service = new KycService(app.prisma, app.config, app.kycProvider, app.emailService);

  const verificationSchema = z.object({
    id: z.string(),
    type: z.string(),
    status: z.string(),
    provider: z.string(),
    providerReference: z.string().nullable(),
    identifierLast4: z.string().nullable(),
    failureReason: z.string().nullable(),
    submittedAt: z.union([z.string(), z.date()]),
    reviewedAt: z.union([z.string(), z.date()]).nullable(),
  });
  const submitResponse = envelope(
    z.object({ verification: verificationSchema, kycStatus: z.string() }),
  );

  app.post(
    '/kyc/nin',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['KYC'],
        summary: 'Submit NIN for verification (Dojah)',
        description: 'Sends the NIN to Dojah for lookup. The raw NIN is never stored; only an HMAC and the last 4 digits are kept.',
        security: [{ bearerAuth: [] }],
        body: z.object({ nin: z.string().regex(/^\d{11}$/, 'NIN must be 11 digits') }),
        response: { 200: submitResponse },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { nin } = request.body as { nin: string };
      return { success: true as const, data: serialize(await service.submitNin(user.id, nin)) };
    },
  );

  app.post(
    '/kyc/bvn',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['KYC'],
        summary: 'Submit BVN for validation (Dojah)',
        description: 'Validates BVN against the account holder name and optional date of birth. Raw BVN is never stored.',
        security: [{ bearerAuth: [] }],
        body: z.object({
          bvn: z.string().regex(/^\d{11}$/, 'BVN must be 11 digits'),
          dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        }),
        response: { 200: submitResponse },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { bvn, dob } = request.body as { bvn: string; dob?: string };
      return { success: true as const, data: serialize(await service.submitBvn(user.id, bvn, dob)) };
    },
  );

  app.post(
    '/kyc/liveness',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['KYC'],
        summary: 'Submit a selfie for liveness verification (Dojah)',
        security: [{ bearerAuth: [] }],
        body: z.object({ imageBase64: z.string().min(100) }),
        response: { 200: submitResponse },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { imageBase64 } = request.body as { imageBase64: string };
      return {
        success: true as const,
        data: serialize(await service.submitLiveness(user.id, imageBase64)),
      };
    },
  );

  app.get(
    '/kyc/status',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['KYC'],
        summary: 'Get KYC status, verification history and tier limits',
        security: [{ bearerAuth: [] }],
        response: {
          200: envelope(
            z.object({
              kycStatus: z.string(),
              verifiedAt: z.union([z.string(), z.date()]).nullable(),
              limits: z.object({
                maxSalaryEventKobo: z.number(),
                beneficiaryDisbursementAllowed: z.boolean(),
                appliesToUnverified: z.boolean(),
              }),
              verifications: z.array(verificationSchema),
            }),
          ),
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      return { success: true as const, data: serialize(await service.getStatus(user.id)) };
    },
  );
}
