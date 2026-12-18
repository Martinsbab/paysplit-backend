import type { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/env.js';
import type { SessionCache } from '../lib/session-cache.js';
import type { PaymentProvider } from '../providers/payment/types.js';
import type { KycProvider } from '../providers/kyc/types.js';
import type { EmailService } from '../services/email.service.js';
import type { WebhookService } from '../modules/webhooks/webhooks.service.js';

export interface AuthUser {
  id: string;
  email: string;
  role: 'USER' | 'ADMIN';
  kycStatus: string;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
    sessionCache: SessionCache;
    prisma: PrismaClient;
    paymentProvider: PaymentProvider;
    kycProvider: KycProvider;
    emailService: EmailService;
    webhookService: WebhookService;
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }

  interface FastifyRequest {
    authUser: AuthUser | null;
    rawBody?: string;
  }
}
