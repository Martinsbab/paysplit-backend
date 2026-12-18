import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../../src/app.js';
import type { AppConfig } from '../../src/config/env.js';
import { createPrismaClient } from '../../src/lib/prisma.js';
import type { EmailService } from '../../src/services/email.service.js';
import { FakeKycProvider, FakePaymentProvider } from './fakes.js';

export const TEST_WEBHOOK_SECRET = 'whsec_test_secret_123';
export const TEST_DOJAH_SECRET = 'dojah_test_secret_123';
export const TEST_DB_URL = `postgresql://paysplit:paysplit@localhost:5434/paysplit_test?schema=public`;

export const testConfig: Partial<AppConfig> = {
  nodeEnv: 'test',
  publicApiUrl: 'http://localhost:3000',
  databaseUrl: TEST_DB_URL,
  jwtSecret: 'test-jwt-secret-that-is-long-enough-123456',
  jwtAccessTtlSeconds: 900,
  refreshTokenTtlDays: 30,
  hashPepper: 'test-hash-pepper-long-enough',
  corsOrigins: ['*'],
  trustProxy: false,
  paymentProvider: 'hepaid',
  hepaidBaseUrl: 'https://hepaid.test',
  hepaidSecretKey: '',
  hepaidWebhookSecret: TEST_WEBHOOK_SECRET,
  kycProvider: 'dojah',
  dojahBaseUrl: 'https://dojah.test',
  dojahAppId: 'test-app-id',
  dojahSecretKey: 'test-secret-key',
  dojahWebhookSecret: TEST_DOJAH_SECRET,
  emailDriver: 'none',
  emailFrom: 'PaySplit <no-reply@paysplit.test>',
  kycUnverifiedMaxSalaryKobo: 5_000_000,
  rateLimitEnabled: false,
  webhookMaxAttempts: 8,
  webhookBaseBackoffMs: 5_000,
  webhookMaxBackoffMs: 900_000,
  webhookStaleLockMs: 120_000,
  webhookRecoveryIntervalMs: 30_000,
  webhookMaxManualRetries: 5,
  sessionCacheTtlMs: 5_000,
};

export interface TestContext {
  app: FastifyInstance;
  prisma: PrismaClient;
  pay: FakePaymentProvider;
  kyc: FakeKycProvider;
  close: () => Promise<void>;
}

export async function createTestApp(
  options: { prisma?: PrismaClient; emailService?: EmailService } = {},
): Promise<TestContext> {
  const prisma = options.prisma ?? createPrismaClient(TEST_DB_URL);
  const config = { ...testConfig } as AppConfig;
  // Build the app once to get resolved config, then pass fake providers.
  const pay = new FakePaymentProvider({
    ...config,
  });
  const kyc = new FakeKycProvider();
  const app = await buildApp({
    config: testConfig,
    prisma,
    paymentProvider: pay,
    kycProvider: kyc,
    emailService: options.emailService,
    logger: false,
  });
  await app.ready();
  return {
    app,
    prisma,
    pay,
    kyc,
    close: async () => {
      await app.close();
      await prisma.$disconnect();
    },
  };
}

export async function truncateAll(prisma: PrismaClient): Promise<void> {
  const tables = await prisma.$queryRawUnsafe<{ tablename: string }[]>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`,
  );
  if (tables.length === 0) return;
  const list = tables.map((t) => `"${t.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
  accessToken: string;
  refreshToken: string;
  user: Record<string, any>;
}

let counter = 0;

export async function registerUser(
  ctx: TestContext,
  overrides: { email?: string; password?: string; firstName?: string; lastName?: string } = {},
): Promise<TestUser> {
  counter += 1;
  const email = overrides.email ?? `user${counter}_${Date.now()}@example.com`;
  const password = overrides.password ?? 'Password123';
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      email,
      password,
      firstName: overrides.firstName ?? 'Ada',
      lastName: overrides.lastName ?? 'Obi',
      phone: '+2348012345678',
    },
  });
  if (res.statusCode !== 201) {
    throw new Error(`register failed ${res.statusCode}: ${res.body}`);
  }
  const body = res.json();
  return {
    id: body.data.user.id,
    email,
    password,
    accessToken: body.data.tokens.accessToken,
    refreshToken: body.data.tokens.refreshToken,
    user: body.data.user,
  };
}

export function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

export async function verifyKyc(ctx: TestContext, user: TestUser): Promise<void> {
  const ninRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/kyc/nin',
    headers: auth(user.accessToken),
    payload: { nin: '11111111111' },
  });
  if (ninRes.statusCode !== 200) throw new Error(`NIN failed: ${ninRes.body}`);
  const liveRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/kyc/liveness',
    headers: auth(user.accessToken),
    payload: { imageBase64: `data:image/jpeg;base64,${'live-image-data-'.repeat(20)}` },
  });
  if (liveRes.statusCode !== 200) throw new Error(`Liveness failed: ${liveRes.body}`);
  const me = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: auth(user.accessToken) });
  if (me.json().data.kycStatus !== 'VERIFIED') {
    throw new Error(`KYC not verified: ${me.body}`);
  }
}

export async function createCollectionAccount(ctx: TestContext, user: TestUser) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/collection-accounts',
    headers: auth(user.accessToken),
    payload: {},
  });
  if (res.statusCode !== 201) throw new Error(`collection account failed: ${res.statusCode} ${res.body}`);
  return res.json().data as {
    id: string;
    providerReference: string;
    providerWalletId: string;
    accounts: { accountNumber: string; bankName: string }[];
  };
}

export async function createWallet(ctx: TestContext, user: TestUser, name: string) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/wallets',
    headers: auth(user.accessToken),
    payload: { name, type: 'SAVINGS' },
  });
  if (res.statusCode !== 201) throw new Error(`wallet failed: ${res.body}`);
  return res.json().data as { id: string; name: string };
}

export async function createBeneficiary(
  ctx: TestContext,
  user: TestUser,
  input: { name: string; accountNumber: string; bankCode?: string },
) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/beneficiaries',
    headers: auth(user.accessToken),
    payload: {
      name: input.name,
      bankCode: input.bankCode ?? '058',
      bankName: 'GTBank',
      accountNumber: input.accountNumber,
    },
  });
  if (res.statusCode !== 201) throw new Error(`beneficiary failed: ${res.body}`);
  return res.json().data as { id: string; name: string; validationStatus: string };
}
