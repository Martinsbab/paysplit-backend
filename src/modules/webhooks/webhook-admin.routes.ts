import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize, applyPagination, paged } from '../../lib/serialize.js';
import { AdminWebhookService } from './webhook-admin.service.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

const webhookStatusSchema = z.enum(['RECEIVED', 'RETRYING', 'PROCESSED', 'IGNORED', 'FAILED']);

export async function adminWebhookRoutes(app: FastifyInstance): Promise<void> {
  const service = new AdminWebhookService(app.prisma, app.config, app.webhookService);
  const adminOnly = { preHandler: [app.requireAdmin] };

  app.get(
    '/admin/webhooks',
    {
      ...adminOnly,
      schema: {
        tags: ['Admin'],
        summary: 'List webhook events with operational metadata (ADMIN only)',
        description:
          'Safe operational monitoring for stored webhook events. Returns metadata only; raw payloads and provider secrets are never exposed. Supports status, event type, date range, attempt count, due-for-retry, failed and investigation filters.',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          page: z.coerce.number().int().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
          status: webhookStatusSchema.optional(),
          eventType: z.string().min(1).max(100).optional(),
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
          minAttempts: z.coerce.number().int().min(0).optional(),
          maxAttempts: z.coerce.number().int().min(0).optional(),
          dueForRetry: z.enum(['true', 'false']).optional(),
          failed: z.enum(['true', 'false']).optional(),
          requiresInvestigation: z.enum(['true', 'false']).optional(),
        }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const actor = currentUser(request);
      const q = request.query as {
        page?: number;
        limit?: number;
        status?: 'RECEIVED' | 'RETRYING' | 'PROCESSED' | 'IGNORED' | 'FAILED';
        eventType?: string;
        from?: string;
        to?: string;
        minAttempts?: number;
        maxAttempts?: number;
        dueForRetry?: 'true' | 'false';
        failed?: 'true' | 'false';
        requiresInvestigation?: 'true' | 'false';
      };
      const { page, limit, skip } = applyPagination(q.page, q.limit);
      const result = await service.list(
        { userId: actor.id },
        {
          status: q.status,
          eventType: q.eventType,
          from: q.from ? new Date(q.from) : undefined,
          to: q.to ? new Date(q.to) : undefined,
          minAttempts: q.minAttempts,
          maxAttempts: q.maxAttempts,
          dueForRetry: q.dueForRetry === 'true',
          failed: q.failed === 'true',
          requiresInvestigation: q.requiresInvestigation === 'true',
          page,
          limit,
        },
      );
      void skip;
      return {
        success: true as const,
        data: serialize(paged(result.items, result.pagination.total, page, limit)),
      };
    },
  );

  app.get(
    '/admin/webhooks/summary',
    {
      ...adminOnly,
      schema: {
        tags: ['Admin'],
        summary: 'Bulk operational webhook visibility (ADMIN only)',
        description:
          'Counts and safe metadata for events awaiting retry, stuck in processing, permanently failed, retry-exhausted or requiring manual investigation. There is no unrestricted bulk retry endpoint.',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const actor = currentUser(request);
      return { success: true as const, data: serialize(await service.summary({ userId: actor.id })) };
    },
  );

  app.get(
    '/admin/webhooks/:id',
    {
      ...adminOnly,
      schema: {
        tags: ['Admin'],
        summary: 'Get safe webhook diagnostic detail (ADMIN only)',
        description:
          'Returns event metadata, safe redacted payload summary, processing history, attempt counts, error category, retry schedule and related salary event/transfer references. Sensitive personal data and provider secrets are redacted.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const actor = currentUser(request);
      const { id } = request.params as { id: string };
      return { success: true as const, data: serialize(await service.detail({ userId: actor.id }, id)) };
    },
  );

  app.post(
    '/admin/webhooks/:id/retry',
    {
      ...adminOnly,
      schema: {
        tags: ['Admin'],
        summary: 'Manually retry a FAILED or RETRYING webhook event (ADMIN only)',
        description:
          'Explicit, audited administrator retry. The event must be FAILED or RETRYING and not currently locked. Retrying reuses the idempotent processing pipeline (including provider payment verification); it never bypasses financial controls and never duplicates salary events, ledger entries or payouts. A reason is required and the administrator is recorded.',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          reason: z.string().trim().min(3).max(500),
        }),
        response: { 200: envelope(z.any()), 202: envelope(z.any()) },
      },
    },
    async (request) => {
      const actor = currentUser(request);
      const { id } = request.params as { id: string };
      const { reason } = request.body as { reason: string };
      const result = await service.retry({ userId: actor.id }, id, reason, request.ip);
      return { success: true as const, data: serialize(result) };
    },
  );
}
