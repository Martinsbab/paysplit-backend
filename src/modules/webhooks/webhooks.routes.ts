import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { KycService } from '../kyc/kyc.service.js';
import { serialize } from '../../lib/serialize.js';

export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  const hepaid = app.webhookService;
  const kyc = new KycService(app.prisma, app.config, app.kycProvider, app.emailService);

  app.post(
    '/webhooks/hepaid',
    {
      schema: {
        tags: ['Webhooks'],
        summary: 'HePaid webhook receiver',
        description:
          'Verifies the HePaid-Signature header (HMAC-SHA256 of "{t}.{raw body}"), stores the event id for duplicate protection, verifies incoming payments with the provider, records salary events using the net credited amount (gross minus HePaid fee when the recipient bears it) and executes splits automatically. Transient processing failures return HTTP 503 while the event is stored in a retryable state; permanent failures return HTTP 200 with status FAILED.',
        body: z.any(),
      },
    },
    async (request) => {
      const rawBody =
        request.rawBody ??
        (typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {}));
      const signature = request.headers['hepaid-signature'] as string | undefined;
      const result = await hepaid.handleHePaid(rawBody, signature);
      return serialize({ success: true as const, data: result });
    },
  );

  app.post(
    '/webhooks/dojah',
    {
      schema: {
        tags: ['Webhooks'],
        summary: 'Dojah KYC callback receiver',
        description:
          'Dojah KYC callback. Requires x-dojah-signature: hex HMAC-SHA256 of the raw request body keyed with DOJAH_WEBHOOK_SECRET, checked in constant time. Duplicate deliveries are ignored and a callback can never promote a verification to VERIFIED without direct provider verification.',
        body: z.any(),
      },
    },
    async (request) => {
      const rawBody =
        request.rawBody ??
        (typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? {}));
      const signature = request.headers['x-dojah-signature'] as string | undefined;
      const result = await kyc.handleCallback(rawBody, signature);
      return serialize({ success: true as const, data: result });
    },
  );
}
