import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { verifyAccessToken } from '../lib/crypto.js';
import type { SessionCache } from '../lib/session-cache.js';
import { forbidden, unauthorized } from '../lib/errors.js';
import type { AuthUser } from '../types/fastify.js';

export async function registerAuthDecorators(app: FastifyInstance): Promise<void> {
  app.decorateRequest('authUser', null);

  const authenticate = async (request: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const header = request.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) {
      throw unauthorized('Authentication required.');
    }
    const token = header.slice('Bearer '.length).trim();
    let payload: { sub: string; role: 'USER' | 'ADMIN'; sid: string };
    try {
      payload = verifyAccessToken(token, app.config.jwtSecret);
    } catch {
      throw unauthorized('Access token is invalid or expired.', 'invalid_token');
    }
    const cache: SessionCache = app.sessionCache;
    const sessionActive = await cache.isActive(payload.sid, payload.sub, (sid) =>
      app.prisma.session.findUnique({
        where: { id: sid },
        select: { id: true, userId: true, revokedAt: true, expiresAt: true },
      }),
    );
    if (!sessionActive) {
      throw unauthorized('Session has been revoked.', 'invalid_token');
    }
    const user = await app.prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || !user.isActive) {
      throw unauthorized('Account is not active.', 'invalid_token');
    }
    const authUser: AuthUser = {
      id: user.id,
      email: user.email,
      role: user.role,
      kycStatus: user.kycStatus,
    };
    request.authUser = authUser;
  };

  const requireAdmin = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await authenticate(request, reply);
    if (request.authUser?.role !== 'ADMIN') {
      throw forbidden('Administrator role is required.', 'admin_required');
    }
  };

  app.decorate('authenticate', authenticate);
  app.decorate('requireAdmin', requireAdmin);
}

export function currentUser(request: FastifyRequest): AuthUser {
  if (!request.authUser) throw unauthorized();
  return request.authUser;
}
