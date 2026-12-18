import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  auth,
  createBeneficiary,
  createCollectionAccount,
  createTestApp,
  registerUser,
  truncateAll,
  verifyKyc,
  type TestContext,
  type TestUser,
} from '../helpers/test-app.js';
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
  ctx.pay.entries.clear();
  ctx.pay.credits.clear();
  ctx.pay.transferBehavior = 'pending';
  ctx.pay.transferCalls = 0;
  ctx.pay.creditCalls = 0;
  ctx.pay.creditError = null;
});

const SALARY = 60_000_000; // 600,000 NGN

async function createProviderSavingsWallet(user: TestUser, name: string) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/wallets',
    headers: auth(user.accessToken),
    payload: { name, type: 'SAVINGS', identity: { type: 'BVN', number: '22222222222' } },
  });
  expect(res.statusCode).toBe(201);
  const wallet = res.json().data;
  expect(wallet.providerReference).toMatch(/^pssav_/);
  return wallet as { id: string; providerReference: string };
}

async function setup() {
  const user = await registerUser(ctx);
  await verifyKyc(ctx, user);
  const account = await createCollectionAccount(ctx, user);
  const savings = await createProviderSavingsWallet(user, 'Savings');
  const mother = await createBeneficiary(ctx, user, { name: 'Mother', accountNumber: '0123456789' });
  const rule = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/split-rules',
    headers: auth(user.accessToken),
    payload: {
      name: 'Salary split',
      items: [
        { type: 'FIXED', value: 10_000_000, targetType: 'BENEFICIARY', beneficiaryId: mother.id, priority: 1 },
        { type: 'FIXED', value: 20_000_000, targetType: 'WALLET', walletId: savings.id, priority: 2 },
      ],
    },
  });
  expect(rule.statusCode).toBe(201);
  return { user, account, savings, mother };
}

describe('pay-in detection without webhooks and savings moved through HePaid', () => {
  it('simulates a sandbox pay-in, splits it automatically and moves savings into the HePaid savings wallet once', async () => {
    const { user, account, savings } = await setup();

    const sim = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/collection-accounts/${account.id}/simulate-payin`,
      headers: auth(user.accessToken),
      payload: { amountKobo: SALARY },
    });
    expect(sim.statusCode).toBe(200);
    const data = sim.json().data;
    expect(data.registered).toHaveLength(1);
    expect(data.registered[0].executionId).toBeTruthy();
    expect(String(data.registered[0].creditedAmount)).toBe(String(SALARY));

    // Beneficiary transfer initiated from the collection wallet.
    expect(ctx.pay.transferCalls).toBe(1);
    // Savings moved wallet-to-wallet at the provider, from the collection wallet.
    const savingsAlloc = await ctx.prisma.splitAllocation.findFirstOrThrow({ where: { walletId: savings.id } });
    expect(savingsAlloc.providerStatus).toBe('SUCCEEDED');
    const credit = ctx.pay.credits.get(savingsAlloc.providerReference!);
    expect(credit?.walletReference).toBe(savings.providerReference);
    expect(credit?.sourceWalletReference).toBe(account.providerReference);
    expect(credit?.amount).toBe(20_000_000n);

    // Syncing again (or the cron) never registers or splits the same pay-in twice.
    const again = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/collection-accounts/${account.id}/sync`,
      headers: auth(user.accessToken),
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().data.registered).toHaveLength(0);
    expect(await ctx.prisma.salaryEvent.count()).toBe(1);
    expect(await ctx.prisma.splitExecution.count()).toBe(1);
    expect(ctx.pay.transferCalls).toBe(1);

    const audit = await ctx.prisma.auditLog.count({ where: { action: 'SANDBOX_PAYIN_SIMULATED' } });
    expect(audit).toBe(1);
  });

  it('detects a bank top-up on the statement, verifies it with the provider and splits it', async () => {
    const { user, account } = await setup();
    ctx.pay.addTopUpEntry(account.providerReference, { reference: 'bank_topup_1', amountKobo: SALARY });

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/collection-accounts/${account.id}/sync`,
      headers: auth(user.accessToken),
    });
    expect(res.statusCode).toBe(200);
    const event = await ctx.prisma.salaryEvent.findFirstOrThrow();
    expect(event.providerReference).toBe('bank_topup_1');
    expect(event.source).toBe('SYNC');
    expect(event.creditedAmount).toBe(BigInt(SALARY));
    expect(await ctx.prisma.splitExecution.count()).toBe(1);
  });

  it('ignores a top-up the provider does not confirm', async () => {
    const { user, account } = await setup();
    ctx.pay.addTopUpEntry(account.providerReference, { reference: 'bank_topup_2', amountKobo: SALARY });
    ctx.pay.incoming.delete('bank_topup_2');
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/collection-accounts/${account.id}/sync`,
      headers: auth(user.accessToken),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.skipped).toHaveLength(1);
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);
  });

  it('keeps an ambiguous savings move pending and completes it on the scheduled retry', async () => {
    const { user, account, savings } = await setup();
    ctx.pay.creditError = null;
    // Simulated pay-in succeeds, then the savings move hits a provider outage.
    const originalCredit = ctx.pay.creditWallet.bind(ctx.pay);
    let calls = 0;
    ctx.pay.creditWallet = async (input) => {
      calls += 1;
      if (calls === 2) throw new ProviderApiError('hepaid', 'network_error', 'timeout', undefined, false);
      return originalCredit(input);
    };
    try {
      const sim = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/collection-accounts/${account.id}/simulate-payin`,
        headers: auth(user.accessToken),
        payload: { amountKobo: SALARY },
      });
      expect(sim.statusCode).toBe(200);
      let alloc = await ctx.prisma.splitAllocation.findFirstOrThrow({ where: { walletId: savings.id } });
      expect(alloc.providerStatus).toBe('PENDING');

      const tick = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/cron/tick',
        headers: { authorization: 'Bearer test-cron-secret' },
      });
      expect(tick.statusCode).toBe(200);
      expect(tick.json().data.savingsMoves.succeeded).toBe(1);
      alloc = await ctx.prisma.splitAllocation.findFirstOrThrow({ where: { walletId: savings.id } });
      expect(alloc.providerStatus).toBe('SUCCEEDED');
      // Exactly one credit reached the savings wallet.
      const savingsCredits = [...ctx.pay.credits.values()].filter((c) => c.walletReference === savings.providerReference);
      expect(savingsCredits).toHaveLength(1);
    } finally {
      ctx.pay.creditWallet = originalCredit;
    }
  });

  it('does not let a user sync or simulate on another user’s collection account', async () => {
    const { account } = await setup();
    const other = await registerUser(ctx);
    for (const path of ['sync', 'simulate-payin']) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/collection-accounts/${account.id}/${path}`,
        headers: auth(other.accessToken),
        payload: path === 'sync' ? undefined : { amountKobo: SALARY },
      });
      expect(res.statusCode).toBe(404);
    }
    expect(ctx.pay.creditCalls).toBe(0);
  });
});
