import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser } from '../../plugins/auth.js';
import { serialize, applyPagination, paged } from '../../lib/serialize.js';
import { notFound } from '../../lib/errors.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

/**
 * In-app notifications. Raised for key events alongside transactional email:
 * `salary_received`, `split_completed`, `transfer_failed`, `kyc_result`.
 */
export async function notificationRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/notifications',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Notifications'],
        summary: 'List in-app notifications for the current user (newest first)',
        description:
          'Notification `type` is one of `salary_received`, `split_completed`, `transfer_failed`, `kyc_result`. `data` carries related ids (executionId, transferId, salaryEventId) and kobo amounts. The response includes `unreadCount`.',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          unreadOnly: z.enum(['true', 'false']).optional(),
          type: z.string().optional(),
          page: z.coerce.number().int().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
        }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const q = request.query as { unreadOnly?: string; type?: string; page?: number; limit?: number };
      const { page, limit, skip, take } = applyPagination(q.page, q.limit);
      const where = {
        userId: user.id,
        ...(q.unreadOnly === 'true' ? { readAt: null } : {}),
        ...(q.type ? { type: q.type } : {}),
      };
      const [items, total, unreadCount] = await Promise.all([
        app.prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
        app.prisma.notification.count({ where }),
        app.prisma.notification.count({ where: { userId: user.id, readAt: null } }),
      ]);
      return { success: true as const, data: serialize({ ...paged(items, total, page, limit), unreadCount }) };
    },
  );

  app.post(
    '/notifications/:id/read',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Notifications'],
        summary: 'Mark one notification as read',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: envelope(z.any()) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const { id } = request.params as { id: string };
      const existing = await app.prisma.notification.findFirst({ where: { id, userId: user.id } });
      if (!existing) throw notFound('Notification not found.');
      const updated = existing.readAt
        ? existing
        : await app.prisma.notification.update({ where: { id }, data: { readAt: new Date() } });
      return { success: true as const, data: serialize(updated) };
    },
  );

  app.post(
    '/notifications/read-all',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Notifications'],
        summary: 'Mark all unread notifications as read',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.object({ updated: z.number() })) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const result = await app.prisma.notification.updateMany({
        where: { userId: user.id, readAt: null },
        data: { readAt: new Date() },
      });
      return { success: true as const, data: { updated: result.count } };
    },
  );
}
