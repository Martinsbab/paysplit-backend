import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { createPrismaClient } from '../../src/lib/prisma.js';
import { TEST_DB_URL } from '../helpers/test-app.js';
import {
  auth,
  createBeneficiary,
  createCollectionAccount,
  createTestApp,
  createWallet,
  registerUser,
  truncateAll,
  verifyKyc,
  TEST_WEBHOOK_SECRET,
  type TestContext,
} from '../helpers/test-app.js';
import { signHePaidWebhook } from '../helpers/fakes.js';
import { ProviderApiError } from '../../src/providers/payment/types.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestApp();
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await truncateAll(ctx.prisma);
  ctx.pay.transfers.clear();
  ctx.pay.incoming.clear();
  ctx.pay.verifyError = null;
  ctx.pay.transferBehavior = 'pending';
  ctx.pay.transferCalls = 0;
});

async function sendHePaidWebhook(
  target: TestContext,
  event: Record<string, any> | string,
  secret = TEST_WEBHOOK_SECRET,
) {
  const raw = typeof event === 'string' ? event : JSON.stringify(event);
  const signature = signHePaidWebhook(secret, raw);
  return target.app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/hepaid',
    headers: { 'content-type': 'application/json', 'hepaid-signature': signature },
    payload: raw,
  });
}

async function setupSalary() {
  const user = await registerUser(ctx);
  await verifyKyc(ctx, user);
  const account = await createCollectionAccount(ctx, user);
  const wallet = await createWallet(ctx, user, 'Savings');
  const beneficiary = await createBeneficiary(ctx, user, { name: 'Mother', accountNumber: '0123456789' });
  const ruleRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/split-rules',
    headers: auth(user.accessToken),
    payload: {
      name: 'Main salary split',
      items: [
        { type: 'PERCENTAGE', value: 1000, targetType: 'WALLET', walletId: wallet.id, priority: 1 },
        {
          type: 'FIXED',
          value: 10_000_000,
          targetType: 'BENEFICIARY',
          beneficiaryId: beneficiary.id,
          priority: 2,
        },
      ],
    },
  });
  if (ruleRes.statusCode !== 201) throw new Error(`rule failed: ${ruleRes.body}`);
  return { user, account, wallet, beneficiary };
}

function walletCreditedEvent(
  eventId: string,
  account: { providerReference: string; providerWalletId: string },
  reference: string,
  amountKobo = 60_000_000,
) {
  return {
    id: eventId,
    type: 'wallet.credited',
    createdAt: new Date().toISOString(),
    mode: 'Test',
    data: {
      transaction: {
        id: `hptx_${reference}`,
        reference,
        status: 'Succeeded',
        amount: amountKobo,
        amountPaid: amountKobo,
        currency: 'NGN',
        walletId: account.providerWalletId,
      },
      wallet: {
        id: account.providerWalletId,
        reference: account.providerReference,
        status: 'Active',
      },
    },
  };
}

async function assertLedgerBalanced(prisma: TestContext['prisma']) {
  const postings = await prisma.ledgerPosting.findMany();
  let debits = 0n;
  let credits = 0n;
  for (const p of postings) {
    if (p.direction === 'DEBIT') debits += p.amount;
    else credits += p.amount;
  }
  expect(debits).toBe(credits);
}

describe('durable and retry-safe HePaid webhook processing', () => {
  it('keeps a webhook retryable after a provider timeout and processes it on retry without duplicates', async () => {
    const { user, account } = await setupSalary();
    const reference = 'sal_timeout';
    ctx.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 60_000_000 });
    const event = walletCreditedEvent('evt_timeout', account, reference);

    ctx.pay.verifyError = new ProviderApiError(
      'hepaid',
      'network_error',
      'HePaid request failed: The operation was aborted due to timeout',
      undefined,
      false,
    );
    const first = await sendHePaidWebhook(ctx, event);
    expect(first.statusCode).toBe(503);
    expect(first.json().error.code).toBe('webhook_processing_retry');

    const stored = await ctx.prisma.webhookEvent.findUniqueOrThrow({
      where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_timeout' } },
    });
    expect(stored.status).toBe('RETRYING');
    expect(stored.attempts).toBe(1);
    expect(stored.nextAttemptAt).not.toBeNull();
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);
    expect(await ctx.prisma.journalEntry.count()).toBe(0);
    expect(ctx.pay.transferCalls).toBe(0);

    // Provider is available again and redelivers the same event.
    ctx.pay.verifyError = null;
    const retry = await sendHePaidWebhook(ctx, event);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().data.status).toBe('PROCESSED');
    expect(retry.json().data.duplicate).toBe(false);

    const salaryEvent = await ctx.prisma.salaryEvent.findFirstOrThrow({ where: { userId: user.id } });
    expect(salaryEvent.status).toBe('PROCESSING');
    expect(await ctx.prisma.salaryEvent.count()).toBe(1);
    expect(await ctx.prisma.splitExecution.count()).toBe(1);
    expect(await ctx.prisma.transfer.count()).toBe(1);
    expect(ctx.pay.transferCalls).toBe(1);
    expect(await ctx.prisma.journalEntry.count()).toBe(3);

    const retriedRow = await ctx.prisma.webhookEvent.findUniqueOrThrow({
      where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_timeout' } },
    });
    expect(retriedRow.status).toBe('PROCESSED');
    expect(retriedRow.attempts).toBe(2);

    // Repeated delivery after success is ignored and creates nothing new.
    const repeated = await sendHePaidWebhook(ctx, event);
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().data.duplicate).toBe(true);
    expect(await ctx.prisma.salaryEvent.count()).toBe(1);
    expect(await ctx.prisma.splitExecution.count()).toBe(1);
    expect(await ctx.prisma.transfer.count()).toBe(1);
    expect(await ctx.prisma.journalEntry.count()).toBe(3);
    expect(ctx.pay.transferCalls).toBe(1);
    await assertLedgerBalanced(ctx.prisma);
  });

  it('recovers a transient outage through the internal worker after an application restart', async () => {
    const { user, account } = await setupSalary();
    const reference = 'sal_outage';
    ctx.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 60_000_000 });
    const event = walletCreditedEvent('evt_outage', account, reference);

    // Temporary provider outage: HTTP 503 from HePaid (non-definitive).
    ctx.pay.verifyError = new ProviderApiError(
      'hepaid',
      'gateway_unavailable',
      'HePaid returned HTTP 503.',
      503,
      false,
    );
    const first = await sendHePaidWebhook(ctx, event);
    expect(first.statusCode).toBe(503);

    const failed = await ctx.prisma.webhookEvent.findUniqueOrThrow({
      where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_outage' } },
    });
    expect(failed.status).toBe('RETRYING');
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);

    // Simulate a new process: fresh app, Prisma client and provider client, same database.
    const restarted = await createTestApp();
    try {
      restarted.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 60_000_000 });
      const summary = await restarted.app.webhookService.processDueEvents({
        now: new Date(Date.now() + 60_000),
      });
      expect(summary).toEqual({ attempted: 1, processed: 1, ignored: 0, failed: 0, retried: 0 });

      const recovered = await restarted.prisma.webhookEvent.findUniqueOrThrow({
        where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_outage' } },
      });
      expect(recovered.status).toBe('PROCESSED');
      expect(recovered.attempts).toBe(2);
      expect(recovered.lockedAt).toBeNull();

      expect(await restarted.prisma.salaryEvent.count({ where: { userId: user.id } })).toBe(1);
      expect(await restarted.prisma.splitExecution.count({ where: { userId: user.id } })).toBe(1);
      expect(await restarted.prisma.transfer.count({ where: { userId: user.id } })).toBe(1);
      expect(restarted.pay.transferCalls).toBe(1);
      expect(await restarted.prisma.journalEntry.count({ where: { userId: user.id } })).toBe(3);
      await assertLedgerBalanced(restarted.prisma);

      // A second recovery pass does not reprocess the completed event.
      const second = await restarted.app.webhookService.processDueEvents({
        now: new Date(Date.now() + 120_000),
      });
      expect(second.attempted).toBe(0);
      expect(restarted.pay.transferCalls).toBe(1);
      expect(await restarted.prisma.journalEntry.count({ where: { userId: user.id } })).toBe(3);
    } finally {
      await restarted.close();
    }
  });

  it('handles concurrent duplicate deliveries safely without duplicate salary, ledger entries or transfers', async () => {
    const { user, account } = await setupSalary();
    const reference = 'sal_concurrent';
    ctx.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 60_000_000 });
    const event = walletCreditedEvent('evt_concurrent', account, reference);

    const [a, b] = await Promise.all([sendHePaidWebhook(ctx, event), sendHePaidWebhook(ctx, event)]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    const results = [a.json().data, b.json().data];
    expect(results.some((r) => r.duplicate === false && r.status === 'PROCESSED')).toBe(true);
    expect(results.every((r) => r.status === 'PROCESSED' || r.status === 'PROCESSING')).toBe(true);

    expect(await ctx.prisma.webhookEvent.count()).toBe(1);
    expect(await ctx.prisma.salaryEvent.count({ where: { userId: user.id } })).toBe(1);
    expect(await ctx.prisma.splitExecution.count({ where: { userId: user.id } })).toBe(1);
    expect(await ctx.prisma.transfer.count({ where: { userId: user.id } })).toBe(1);
    expect(ctx.pay.transferCalls).toBe(1);
    expect(await ctx.prisma.journalEntry.count({ where: { userId: user.id } })).toBe(3);
    await assertLedgerBalanced(ctx.prisma);

    const again = await sendHePaidWebhook(ctx, event);
    expect(again.statusCode).toBe(200);
    expect(again.json().data.duplicate).toBe(true);
    expect(await ctx.prisma.salaryEvent.count({ where: { userId: user.id } })).toBe(1);
    expect(await ctx.prisma.transfer.count({ where: { userId: user.id } })).toBe(1);
    expect(ctx.pay.transferCalls).toBe(1);
    expect(await ctx.prisma.journalEntry.count({ where: { userId: user.id } })).toBe(3);
  });

  it('rejects permanent invalid signatures and invalid payloads without storing events', async () => {
    const account = { providerReference: 'wref_bad', providerWalletId: 'hpwallet_bad' };
    const event = walletCreditedEvent('evt_bad_sig', account, 'sal_bad');

    const badSig = await sendHePaidWebhook(ctx, event, 'whsec_wrong_secret');
    expect(badSig.statusCode).toBe(401);
    expect(badSig.json().error.code).toBe('invalid_signature');

    const missingId = await sendHePaidWebhook(ctx, { type: 'wallet.credited', data: {} });
    expect(missingId.statusCode).toBe(400);
    expect(missingId.json().error.code).toBe('invalid_payload');

    const missingType = await sendHePaidWebhook(ctx, { id: 'evt_no_type', data: {} });
    expect(missingType.statusCode).toBe(400);
    expect(missingType.json().error.code).toBe('invalid_payload');

    const invalidJson = await sendHePaidWebhook(ctx, '{"id":');
    expect(invalidJson.statusCode).toBe(400);

    expect(await ctx.prisma.webhookEvent.count()).toBe(0);
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);
    expect(await ctx.prisma.journalEntry.count()).toBe(0);
  });

  it('treats a database failure during processing as retryable and recovers it', async () => {
    const { user, account } = await setupSalary();
    const reference = 'sal_db_fail';
    ctx.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 60_000_000 });
    const event = walletCreditedEvent('evt_db_fail', account, reference);

    // Wrap a fresh Prisma client so the first salary-event lookup rejects once,
    // simulating a database failure in the middle of processing.
    let failedOnce = false;
    const basePrisma = createPrismaClient(TEST_DB_URL);
    const failingPrisma = new Proxy(basePrisma, {
      get(target, prop, receiver) {
        if (prop === 'salaryEvent' && !failedOnce) {
          const delegate = Reflect.get(target, prop, receiver);
          return new Proxy(delegate, {
            get(dtarget, dprop, dreceiver) {
              if (dprop === 'findUnique' && !failedOnce) {
                return async () => {
                  failedOnce = true;
                  throw new Error('simulated database failure');
                };
              }
              const value = Reflect.get(dtarget, dprop, dreceiver);
              return typeof value === 'function' ? value.bind(dtarget) : value;
            },
          });
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as PrismaClient;

    const failingApp = await createTestApp({ prisma: failingPrisma });
    try {
      failingApp.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 60_000_000 });
      const failed = await sendHePaidWebhook(failingApp, event);
      expect(failed.statusCode).toBe(503);
      expect(failed.json().error.code).toBe('webhook_processing_retry');

      const stored = await ctx.prisma.webhookEvent.findUniqueOrThrow({
        where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_db_fail' } },
      });
      expect(stored.status).toBe('RETRYING');
      expect(stored.error).toContain('simulated database failure');
      expect(await ctx.prisma.salaryEvent.count()).toBe(0);
      expect(await ctx.prisma.journalEntry.count()).toBe(0);
      expect(failingApp.pay.transferCalls).toBe(0);

      const retry = await sendHePaidWebhook(failingApp, event);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json().data.status).toBe('PROCESSED');
      expect(await ctx.prisma.salaryEvent.count({ where: { userId: user.id } })).toBe(1);
      expect(await ctx.prisma.splitExecution.count({ where: { userId: user.id } })).toBe(1);
      expect(await ctx.prisma.transfer.count({ where: { userId: user.id } })).toBe(1);
      expect(failingApp.pay.transferCalls).toBe(1);
      expect(await ctx.prisma.journalEntry.count({ where: { userId: user.id } })).toBe(3);
      await assertLedgerBalanced(ctx.prisma);
    } finally {
      await failingApp.close();
    }
  });
});
