import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Transporter } from 'nodemailer';
import { createPrismaClient } from '../../src/lib/prisma.js';
import { loadConfig } from '../../src/config/env.js';
import { EmailService } from '../../src/services/email.service.js';
import {
  auth,
  createCollectionAccount,
  createTestApp,
  createWallet,
  registerUser,
  testConfig,
  TEST_DB_URL,
  TEST_WEBHOOK_SECRET,
  truncateAll,
  verifyKyc,
  type TestContext,
} from '../helpers/test-app.js';
import { signHePaidWebhook } from '../helpers/fakes.js';

const basePrisma = createPrismaClient(TEST_DB_URL);
let ctx: TestContext;
let logs: { info: unknown[]; warn: unknown[] };

beforeAll(async () => {
  const config = loadConfig({
    ...testConfig,
    emailDriver: 'smtp',
    zeptoUser: 'smtp-user',
    zeptoPass: 'super-secret-smtp-pass',
  });
  logs = { info: [], warn: [] };
  const failingTransport = {
    sendMail: async () => {
      throw new Error('535 auth failed: user smtp-user pass super-secret-smtp-pass for ada@example.com');
    },
  } as unknown as Transporter;
  const emailService = new EmailService(
    config,
    basePrisma,
    {
      info: (o) => logs.info.push(o),
      warn: (o) => logs.warn.push(o),
    },
    failingTransport,
  );
  ctx = await createTestApp({ prisma: basePrisma, emailService });
});

afterAll(async () => {
  await ctx.close();
  await basePrisma.$disconnect().catch(() => undefined);
});

beforeEach(async () => {
  await truncateAll(ctx.prisma);
  ctx.pay.incoming.clear();
  ctx.pay.transferCalls = 0;
  logs.info.length = 0;
  logs.warn.length = 0;
});

async function sendHePaidWebhook(event: Record<string, any>) {
  const raw = JSON.stringify(event);
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/hepaid',
    headers: { 'content-type': 'application/json', 'hepaid-signature': signHePaidWebhook(TEST_WEBHOOK_SECRET, raw) },
    payload: raw,
  });
}

describe('email failure isolation', () => {
  it('does not roll back completed financial processing, records failures and never repeats money on retry', async () => {
    const user = await registerUser(ctx);
    await verifyKyc(ctx, user);
    const account = await createCollectionAccount(ctx, user);
    const wallet = await createWallet(ctx, user, 'Savings');
    const ruleRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/split-rules',
      headers: auth(user.accessToken),
      payload: {
        name: 'Savings only',
        items: [{ type: 'PERCENTAGE', value: 2500, targetType: 'WALLET', walletId: wallet.id, priority: 1 }],
      },
    });
    expect(ruleRes.statusCode).toBe(201);

    const reference = 'sal_email_fail';
    ctx.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 40_000_000 });
    const event = {
      id: 'evt_email_fail',
      type: 'wallet.credited',
      createdAt: new Date().toISOString(),
      mode: 'Test',
      data: {
        transaction: {
          id: 'hptx_email',
          reference,
          status: 'Succeeded',
          amount: 40_000_000,
          amountPaid: 40_000_000,
          currency: 'NGN',
          walletId: account.providerWalletId,
        },
        wallet: { id: account.providerWalletId, reference: account.providerReference, status: 'Active' },
      },
    };
    const res = await sendHePaidWebhook(event);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.status).toBe('PROCESSED');

    // Financial processing completed despite every email failing.
    const salary = await ctx.prisma.salaryEvent.findFirstOrThrow({ where: { userId: user.id } });
    expect(salary.status).toBe('COMPLETED');
    const execution = await ctx.prisma.splitExecution.findFirstOrThrow({ where: { userId: user.id } });
    expect(execution.status).toBe('COMPLETED');
    expect(execution.totalAmount).toBe(40_000_000n);
    expect(execution.savingsAmount).toBe(10_000_000n);
    expect(execution.retainedAmount).toBe(30_000_000n);
    const walletRow = await ctx.prisma.wallet.findUniqueOrThrow({ where: { id: wallet.id } });
    expect(walletRow.balance).toBe(10_000_000n);
    expect(await ctx.prisma.journalEntry.count({ where: { userId: user.id } })).toBe(2);

    const failedEmails = await ctx.prisma.emailLog.findMany({
      where: { userId: user.id, status: 'FAILED' },
      orderBy: { createdAt: 'asc' },
    });
    expect(failedEmails.map((e) => e.template)).toEqual(
      expect.arrayContaining(['welcome_verify_email', 'kyc_result', 'salary_received']),
    );
    expect(failedEmails.every((e) => e.error && e.error.length > 0)).toBe(true);

    // Logs never contain SMTP credentials, recipient address or message content.
    const logged = JSON.stringify({ info: logs.info, warn: logs.warn });
    expect(logs.warn.length).toBeGreaterThan(0);
    expect(logged).not.toContain('super-secret-smtp-pass');
    expect(logged).not.toContain('smtp-user');
    expect(logged).not.toContain('ada@');
    expect(logged).not.toContain('Verify your PaySplit');
    expect(logged).not.toContain('@example.com');

    // Retrying delivery does not repeat any financial operation.
    const duplicate = await sendHePaidWebhook(event);
    expect(duplicate.json().data.duplicate).toBe(true);
    const replay = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/salary-events/${salary.id}/execute`,
      headers: auth(user.accessToken),
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data.alreadyProcessed).toBe(true);

    expect(await ctx.prisma.splitExecution.count({ where: { userId: user.id } })).toBe(1);
    expect(await ctx.prisma.journalEntry.count({ where: { userId: user.id } })).toBe(2);
    expect(await ctx.prisma.emailLog.count({ where: { userId: user.id, template: 'salary_received' } })).toBe(1);
    expect((await ctx.prisma.wallet.findUniqueOrThrow({ where: { id: wallet.id } })).balance).toBe(10_000_000n);
  });
});
