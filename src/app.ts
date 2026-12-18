import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest, type FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  serializerCompiler,
  validatorCompiler,
  jsonSchemaTransform,
} from 'fastify-type-provider-zod';
import { ZodError } from 'zod';
import { loadConfig, type AppConfig } from './config/env.js';
import { createPrismaClient } from './lib/prisma.js';
import { AppError } from './lib/errors.js';
import { registerAuthDecorators } from './plugins/auth.js';
import { HePaidAdapter } from './providers/payment/hepaid.adapter.js';
import type { PaymentProvider } from './providers/payment/types.js';
import { DojahAdapter } from './providers/kyc/dojah.adapter.js';
import type { KycProvider } from './providers/kyc/types.js';
import { EmailService } from './services/email.service.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { kycRoutes } from './modules/kyc/kyc.routes.js';
import { collectionAccountRoutes } from './modules/accounts/accounts.routes.js';
import { walletRoutes } from './modules/wallets/wallets.routes.js';
import { beneficiaryRoutes } from './modules/beneficiaries/beneficiaries.routes.js';
import { splitRuleRoutes } from './modules/splits/splits.routes.js';
import { salaryRoutes } from './modules/salary/salary.routes.js';
import { transactionRoutes } from './modules/transactions/transactions.routes.js';
import { webhookRoutes } from './modules/webhooks/webhooks.routes.js';
import { adminWebhookRoutes } from './modules/webhooks/webhook-admin.routes.js';
import { SessionCache } from './lib/session-cache.js';
import { WebhookService } from './modules/webhooks/webhooks.service.js';
import { schedulingRoutes } from './modules/scheduling/scheduling.routes.js';
import type { PrismaClient } from '@prisma/client';

export interface BuildAppOptions {
  config?: Partial<AppConfig>;
  prisma?: PrismaClient;
  paymentProvider?: PaymentProvider;
  kycProvider?: KycProvider;
  emailService?: EmailService;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const config = loadConfig(options.config);
  const prisma = options.prisma ?? createPrismaClient(config.databaseUrl);

  const app = Fastify({
    logger:
      options.logger !== undefined
        ? options.logger
        : config.nodeEnv === 'test'
          ? false
          : {
              level: config.logLevel,
              redact: [
                'req.headers.authorization',
                'req.headers.cookie',
                'req.headers["hepaid-signature"]',
                'req.headers["x-dojah-signature"]',
                'req.body.password',
                'req.body.newPassword',
                'req.body.nin',
                'req.body.bvn',
              ],
            },
    trustProxy:
      typeof config.trustProxy === 'number'
        ? (_address: string, hop: number) => hop < (config.trustProxy as number)
        : config.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
  });

  // Zod validation + serialization
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // Keep the raw JSON body so webhook signatures can be verified against exact bytes.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : (body as Buffer).toString('utf8');
    (req as FastifyRequest).rawBody = raw;
    if (!raw || raw.trim() === '') {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch {
      const err = new Error('Request body is not valid JSON.') as FastifyError;
      err.statusCode = 400;
      err.code = 'invalid_json';
      done(err, undefined);
    }
  });

  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  });

  await app.register(cors, {
    origin: config.corsOrigins.includes('*') ? true : config.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'HePaid-Signature'],
    credentials: false,
    maxAge: 86400,
  });

  if (config.rateLimitEnabled) {
    await app.register(rateLimit, {
      global: true,
      max: 300,
      timeWindow: '1 minute',
      errorResponseBuilder: (_req, context) => ({
        statusCode: 429,
        success: false,
        error: {
          code: 'rate_limited',
          message: `Too many requests. Retry in ${context.after}.`,
        },
      }),
    });
  }

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'PaySplit API',
        description:
          'PaySplit automatically distributes incoming salaries into savings wallets and beneficiary transfers using configurable fixed and percentage rules, with an auditable double-entry ledger. All NGN amounts are integer kobo (1 NGN = 100 kobo).',
        version: '1.0.0',
      },
      servers: [{ url: config.publicApiUrl, description: 'Current environment' }],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
      tags: [
        { name: 'Authentication' },
        { name: 'Users' },
        { name: 'KYC' },
        { name: 'Collection Accounts' },
        { name: 'Wallets' },
        { name: 'Beneficiaries' },
        { name: 'Split Rules' },
        { name: 'Salary Events' },
        { name: 'Transfers' },
        { name: 'Transactions' },
        { name: 'Balances' },
        { name: 'Statements' },
        { name: 'Dashboard' },
        { name: 'Webhooks' },
        { name: 'Salary Schedules' },
        { name: 'Admin' },
      ],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true },
    staticCSP: false,
  });

  // Shared dependencies
  app.decorate('config', config);
  app.decorate('prisma', prisma);
  app.decorate('sessionCache', new SessionCache(config.sessionCacheTtlMs));
  app.decorate(
    'paymentProvider',
    options.paymentProvider ??
      (config.paymentProvider === 'hepaid'
        ? new HePaidAdapter(config)
        : new HePaidAdapter(config)),
  );
  app.decorate(
    'kycProvider',
    options.kycProvider ??
      (config.kycProvider === 'dojah' ? new DojahAdapter(config) : new DojahAdapter(config)),
  );
  app.decorate('emailService', options.emailService ?? new EmailService(config, prisma, app.log));
  app.decorate(
    'webhookService',
    new WebhookService(prisma, config, app.paymentProvider, app.emailService),
  );
  await registerAuthDecorators(app);

  // Error handling
  app.setErrorHandler((error: FastifyError | AppError | ZodError, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        success: false,
        error: { code: error.code, message: error.message, details: error.details ?? null },
      });
    }
    if (error instanceof ZodError) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'validation_failed',
          message: 'Request validation failed.',
          details: error.issues,
        },
      });
    }
    const fastifyError = error as FastifyError;
    if (fastifyError.validation) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'validation_failed',
          message: fastifyError.message,
          details: fastifyError.validation,
        },
      });
    }
    const status = fastifyError.statusCode ?? 500;
    if (status >= 500) {
      request.log.error({ err: fastifyError }, 'Unhandled request error');
      return reply.code(500).send({
        success: false,
        error: { code: 'internal_error', message: 'An unexpected error occurred.' },
      });
    }
    return reply.code(status).send({
      success: false,
      error: {
        code: fastifyError.code ?? 'request_error',
        message: fastifyError.message,
        details: null,
      },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      success: false,
      error: { code: 'not_found', message: `Route ${request.method} ${request.url} was not found.` },
    });
  });

  // Operational endpoints
  app.get('/health', async (_request, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { status: 'ok', database: 'up', timestamp: new Date().toISOString(), version: '1.0.0' };
    } catch {
      return reply.code(503).send({ status: 'degraded', database: 'down', timestamp: new Date().toISOString() });
    }
  });

  app.get('/', async () => ({
    name: 'PaySplit API',
    version: '1.0.0',
    docs: '/docs',
    openapi: '/docs/json',
    health: '/health',
  }));

  // API v1
  await app.register(
    async (api) => {
      await api.register(async (auth) => {
        await authRoutes(auth);
      }, { prefix: '/auth' });
      await kycRoutes(api);
      await collectionAccountRoutes(api);
      await walletRoutes(api);
      await beneficiaryRoutes(api);
      await splitRuleRoutes(api);
      await salaryRoutes(api);
      await transactionRoutes(api);
      await webhookRoutes(api);
      await adminWebhookRoutes(api);
      await schedulingRoutes(api);
    },
    { prefix: '/api/v1' },
  );

  return app;
}
