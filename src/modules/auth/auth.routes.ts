import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AuthService, toPublicUser } from './auth.service.js';
import { currentUser } from '../../plugins/auth.js';
import { serialize } from '../../lib/serialize.js';
import { notFound } from '../../lib/errors.js';

const envelope = <T extends z.ZodTypeAny>(data: T) =>
  z.object({ success: z.literal(true), data });

const tokensSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  tokenType: z.literal('Bearer'),
  expiresIn: z.number(),
  refreshExpiresAt: z.string(),
});

const userSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  firstName: z.string(),
  lastName: z.string(),
  phone: z.string().nullable(),
  role: z.string(),
  kycStatus: z.string(),
  emailVerified: z.boolean(),
  createdAt: z.union([z.string(), z.date()]),
});

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const service = new AuthService(app.prisma, app.config, app.emailService, app.sessionCache);
  const authLimit = { rateLimit: { max: 20, timeWindow: '1 minute' } };

  app.post(
    '/register',
    {
      config: authLimit,
      schema: {
        tags: ['Authentication'],
        summary: 'Register a new user',
        description: 'Creates an account, issues access and refresh tokens and sends an email verification token.',
        body: z.object({
          email: z.string().email(),
          password: z
            .string()
            .min(8)
            .max(128)
            .regex(/[A-Za-z]/, 'Password must contain a letter')
            .regex(/[0-9]/, 'Password must contain a number'),
          firstName: z.string().min(1).max(100),
          lastName: z.string().min(1).max(100),
          phone: z.string().min(7).max(20).optional(),
        }),
        response: {
          201: envelope(
            z.object({
              user: userSchema,
              tokens: tokensSchema,
              devVerificationToken: z.string().optional(),
            }),
          ),
        },
      },
    },
    async (request, reply) => {
      const body = request.body as {
        email: string;
        password: string;
        firstName: string;
        lastName: string;
        phone?: string;
      };
      const result = await service.register(body);
      return reply.code(201).send(serialize({ success: true as const, data: result }));
    },
  );

  app.post(
    '/login',
    {
      config: authLimit,
      schema: {
        tags: ['Authentication'],
        summary: 'Log in with email and password',
        body: z.object({ email: z.string().email(), password: z.string().min(1) }),
        response: {
          200: envelope(z.object({ user: userSchema, tokens: tokensSchema })),
        },
      },
    },
    async (request) => {
      const { email, password } = request.body as { email: string; password: string };
      const result = await service.login(email, password, {
        userAgent: request.headers['user-agent'],
        ip: request.ip,
      });
      return { success: true as const, data: serialize(result) };
    },
  );

  app.post(
    '/refresh',
    {
      config: authLimit,
      schema: {
        tags: ['Authentication'],
        summary: 'Rotate a refresh token and get a new access token',
        body: z.object({ refreshToken: z.string().min(20) }),
        response: { 200: envelope(tokensSchema) },
      },
    },
    async (request) => {
      const { refreshToken } = request.body as { refreshToken: string };
      const tokens = await service.refresh(refreshToken, {
        userAgent: request.headers['user-agent'],
        ip: request.ip,
      });
      return { success: true as const, data: serialize(tokens) };
    },
  );

  app.post(
    '/logout',
    {
      schema: {
        tags: ['Authentication'],
        summary: 'Revoke a refresh token',
        body: z.object({ refreshToken: z.string().min(20) }),
        response: { 200: envelope(z.object({ loggedOut: z.boolean() })) },
      },
    },
    async (request) => {
      const { refreshToken } = request.body as { refreshToken: string };
      await service.logout(refreshToken);
      return { success: true as const, data: { loggedOut: true } };
    },
  );

  app.post(
    '/logout-all',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Authentication'],
        summary: 'Revoke all refresh tokens for the current user',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(z.object({ loggedOut: z.boolean() })) },
      },
    },
    async (request) => {
      const user = currentUser(request);
      await service.logoutAll(user.id);
      return { success: true as const, data: { loggedOut: true } };
    },
  );

  app.post(
    '/verify-email',
    {
      config: authLimit,
      schema: {
        tags: ['Authentication'],
        summary: 'Verify email address with a token',
        body: z.object({ token: z.string().min(10) }),
        response: { 200: envelope(z.object({ verified: z.boolean() })) },
      },
    },
    async (request) => {
      const { token } = request.body as { token: string };
      await service.verifyEmail(token);
      return { success: true as const, data: { verified: true } };
    },
  );

  app.get(
    '/verify-email',
    {
      config: authLimit,
      schema: {
        tags: ['Authentication'],
        summary: 'Verify email address from an emailed link',
        querystring: z.object({ token: z.string().min(10) }),
        response: { 200: envelope(z.object({ verified: z.boolean() })) },
      },
    },
    async (request) => {
      const { token } = request.query as { token: string };
      await service.verifyEmail(token);
      return { success: true as const, data: { verified: true } };
    },
  );

  app.post(
    '/resend-verification',
    {
      preHandler: [app.authenticate],
      config: authLimit,
      schema: {
        tags: ['Authentication'],
        summary: 'Send a new email verification token',
        security: [{ bearerAuth: [] }],
        response: {
          200: envelope(z.object({ sent: z.boolean(), devVerificationToken: z.string().optional() })),
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const res = await service.resendVerification(user.id);
      return { success: true as const, data: serialize({ sent: true, ...res }) };
    },
  );

  app.post(
    '/forgot-password',
    {
      config: authLimit,
      schema: {
        tags: ['Authentication'],
        summary: 'Request a password reset token',
        body: z.object({ email: z.string().email() }),
        response: {
          200: envelope(
            z.object({ message: z.string(), devResetToken: z.string().optional() }),
          ),
        },
      },
    },
    async (request) => {
      const { email } = request.body as { email: string };
      const res = await service.forgotPassword(email);
      return {
        success: true as const,
        data: serialize({
          message: 'If an account exists for this email, a password reset token has been sent.',
          ...res,
        }),
      };
    },
  );

  app.post(
    '/reset-password',
    {
      config: authLimit,
      schema: {
        tags: ['Authentication'],
        summary: 'Reset password with a reset token',
        body: z.object({
          token: z.string().min(10),
          newPassword: z
            .string()
            .min(8)
            .max(128)
            .regex(/[A-Za-z]/, 'Password must contain a letter')
            .regex(/[0-9]/, 'Password must contain a number'),
        }),
        response: { 200: envelope(z.object({ reset: z.boolean() })) },
      },
    },
    async (request) => {
      const { token, newPassword } = request.body as { token: string; newPassword: string };
      await service.resetPassword(token, newPassword);
      return { success: true as const, data: { reset: true } };
    },
  );

  app.get(
    '/me',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['Users'],
        summary: 'Get the authenticated user',
        security: [{ bearerAuth: [] }],
        response: { 200: envelope(userSchema) },
      },
    },
    async (request) => {
      const auth = currentUser(request);
      const user = await app.prisma.user.findUnique({ where: { id: auth.id } });
      if (!user) throw notFound();
      return { success: true as const, data: serialize(toPublicUser(user)) };
    },
  );
}
