import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
  ctx.pay.transferBehavior = 'pending';
  ctx.pay.transferCalls = 0;
});

async function sendHePaidWebhook(event: Record<string, any>, secret = TEST_WEBHOOK_SECRET) {
  const raw = JSON.stringify(event);
  const signature = signHePaidWebhook(secret, raw);
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/hepaid',
    headers: { 'content-type': 'application/json', 'hepaid-signature': signature },
    payload: raw,
  });
  return res;
}

async function setupSalaryScenario() {
  const user = await registerUser(ctx);
  await verifyKyc(ctx, user);
  const account = await createCollectionAccount(ctx, user);
  const walletA = await createWallet(ctx, user, 'Destination A');
  const savings = await createWallet(ctx, user, 'Savings');
  const mother = await createBeneficiary(ctx, user, { name: 'Mother', accountNumber: '0123456789' });
  const brother = await createBeneficiary(ctx, user, { name: 'Brother', accountNumber: '0987654321' });
  const ruleRes = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/split-rules',
    headers: auth(user.accessToken),
    payload: {
      name: 'Main salary split',
      items: [
        { type: 'PERCENTAGE', value: 1000, targetType: 'WALLET', walletId: walletA.id, priority: 1 },
        { type: 'FIXED', value: 10_000_000, targetType: 'BENEFICIARY', beneficiaryId: mother.id, priority: 2 },
        { type: 'FIXED', value: 5_000_000, targetType: 'BENEFICIARY', beneficiaryId: brother.id, priority: 3 },
        { type: 'FIXED', value: 20_000_000, targetType: 'WALLET', walletId: savings.id, priority: 4 },
      ],
    },
  });
  if (ruleRes.statusCode !== 201) throw new Error(`rule failed: ${ruleRes.body}`);
  return { user, account, walletA, savings, mother, brother, ruleId: ruleRes.json().data.id as string };
}

function walletCreditedEvent(eventId: string, account: { providerReference: string; providerWalletId: string }, reference: string, amountKobo: number) {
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
        source: 'Wallet',
      },
      wallet: {
        id: account.providerWalletId,
        reference: account.providerReference,
        status: 'Active',
      },
    },
  };
}

describe('notifications, receipts and pay-cycle scheduling', () => {
  it('raises in-app notifications, issues reconciled receipts and links the pay cycle once', async () => {
    const { user, account } = await setupSalaryScenario();
    const SALARY = 60_000_000;

    // Schedule a salary on day 1 so the cycle for this month is already due.
    const sched = await ctx.app.inject({
      method: 'PUT',
      url: '/api/v1/salary-schedules',
      headers: auth(user.accessToken),
      payload: { dayOfMonth: 1, expectedAmountKobo: SALARY },
    });
    expect(sched.statusCode).toBe(200);

    ctx.pay.addIncomingPayment({ reference: 'sal_n1', walletId: account.providerWalletId, amountKobo: SALARY });
    const res = await sendHePaidWebhook(walletCreditedEvent('evt_n1', account, 'sal_n1', SALARY));
    expect(res.statusCode).toBe(200);
    const executionId = res.json().data.executionId as string;

    // salary_received + kyc_result (from verifyKyc) notifications exist.
    let list = await ctx.app.inject({ method: 'GET', url: '/api/v1/notifications', headers: auth(user.accessToken) });
    expect(list.statusCode).toBe(200);
    const types = list.json().data.items.map((n: any) => n.type);
    expect(types).toContain('salary_received');
    expect(list.json().data.unreadCount).toBe(list.json().data.items.length);

    // Fail both transfers -> transfer_failed notifications + split_completed once final.
    const transfers = await ctx.prisma.transfer.findMany({ where: { userId: user.id } });
    expect(transfers).toHaveLength(2);
    for (const [i, t] of transfers.entries()) {
      ctx.pay.setTransferStatus(t.providerReference, 'FAILED', 'Bank rejected the account');
      const hook = await sendHePaidWebhook({
        id: `evt_fail_${i}`,
        type: 'transfer.failed',
        createdAt: new Date().toISOString(),
        mode: 'Test',
        data: { id: t.providerTransferId, reference: t.providerReference, status: 'Failed', reason: 'Bank rejected the account' },
      });
      expect(hook.statusCode).toBe(200);
    }
    list = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/notifications?type=transfer_failed',
      headers: auth(user.accessToken),
    });
    expect(list.json().data.items).toHaveLength(2);
    expect(list.json().data.items[0].data.transferId).toBeTruthy();
    expect(await ctx.prisma.notification.count({ where: { userId: user.id, type: 'split_completed' } })).toBe(1);

    // Mark one read, then all.
    const first = list.json().data.items[0];
    const read = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${first.id}/read`,
      headers: auth(user.accessToken),
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().data.readAt).toBeTruthy();
    const readAll = await ctx.app.inject({ method: 'POST', url: '/api/v1/notifications/read-all', headers: auth(user.accessToken) });
    expect(readAll.json().data.updated).toBeGreaterThan(0);
    const unread = await ctx.app.inject({ method: 'GET', url: '/api/v1/notifications?unreadOnly=true', headers: auth(user.accessToken) });
    expect(unread.json().data.items).toHaveLength(0);
    expect(unread.json().data.unreadCount).toBe(0);

    // Split receipt reconciles to the salary amount.
    const splitReceipt = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/split-executions/${executionId}/receipt`,
      headers: auth(user.accessToken),
    });
    expect(splitReceipt.statusCode).toBe(200);
    const sr = splitReceipt.json().data;
    expect(sr.receiptNumber).toMatch(/^SPL-\d{8}-[0-9A-F]{10}$/);
    expect(sr.final).toBe(true);
    expect(sr.lines).toHaveLength(4);
    expect(sr.totals.total.kobo).toBe(SALARY);
    expect(sr.totals.reconciled).toBe(true);
    expect(sr.totals.retained.kobo).toBe(19_000_000 + 15_000_000); // failed transfers returned

    // Transfer receipt carries its ledger journals.
    const tr = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/transfers/${transfers[0].id}/receipt`,
      headers: auth(user.accessToken),
    });
    expect(tr.statusCode).toBe(200);
    expect(tr.json().data.status).toBe('FAILED');
    expect(tr.json().data.final).toBe(true);
    expect(tr.json().data.ledgerJournals.map((j: any) => j.type)).toEqual(
      expect.arrayContaining(['BENEFICIARY_TRANSFER_INITIATED', 'TRANSFER_FAILED_REVERSAL']),
    );

    // Another user cannot read these receipts or notifications.
    const other = await registerUser(ctx, { email: 'other@example.com' });
    const forbidden = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/split-executions/${executionId}/receipt`,
      headers: auth(other.accessToken),
    });
    expect(forbidden.statusCode).toBe(404);
    const otherRead = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${first.id}/read`,
      headers: auth(other.accessToken),
    });
    expect(otherRead.statusCode).toBe(404);

    // Scheduler runs repeatedly but keeps exactly one completed cycle for the month.
    const { SchedulingService } = await import('../../src/modules/scheduling/scheduling.service.js');
    const scheduling = new SchedulingService(ctx.prisma);
    await scheduling.checkDueCycles(new Date());
    await scheduling.checkDueCycles(new Date());
    const cycles = await ctx.prisma.salaryCycle.findMany({ where: { userId: user.id } });
    expect(cycles).toHaveLength(1);
    expect(cycles[0].status).toBe('COMPLETED');
    expect(await ctx.prisma.splitExecution.count({ where: { userId: user.id } })).toBe(1);
  });
});
