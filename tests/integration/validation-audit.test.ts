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
  ctx.pay.transferCalls = 0;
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

describe('invalid enum filters return HTTP 400', () => {
  it('rejects invalid status/type filters for salary events, transfers and transactions', async () => {
    const user = await registerUser(ctx);
    for (const url of [
      '/api/v1/salary-events?status=NOT_A_STATUS',
      '/api/v1/transfers?status=NOT_A_STATUS',
      '/api/v1/transactions?type=NOT_A_JOURNAL',
    ]) {
      const res = await ctx.app.inject({ method: 'GET', url, headers: auth(user.accessToken) });
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error.code).toBe('validation_failed');
    }
    for (const url of [
      '/api/v1/salary-events?status=COMPLETED',
      '/api/v1/transfers?status=PENDING',
      '/api/v1/transactions?type=SALARY_RECEIVED',
    ]) {
      const res = await ctx.app.inject({ method: 'GET', url, headers: auth(user.accessToken) });
      expect(res.statusCode, url).toBe(200);
    }
  });
});

describe('audit logging for financial and KYC actions', () => {
  it('records salary execution, transfer lifecycle, reversal and KYC changes without sensitive identifiers', async () => {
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
        name: 'Main',
        items: [
          { type: 'FIXED', value: 5_000_000, targetType: 'WALLET', walletId: wallet.id, priority: 1 },
          { type: 'FIXED', value: 10_000_000, targetType: 'BENEFICIARY', beneficiaryId: beneficiary.id, priority: 2 },
        ],
      },
    });
    expect(ruleRes.statusCode).toBe(201);

    const reference = 'sal_audit';
    ctx.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 20_000_000 });
    const credited = await sendHePaidWebhook({
      id: 'evt_audit_salary',
      type: 'wallet.credited',
      createdAt: new Date().toISOString(),
      mode: 'Test',
      data: {
        transaction: {
          id: 'hptx_audit',
          reference,
          status: 'Succeeded',
          amount: 20_000_000,
          amountPaid: 20_000_000,
          currency: 'NGN',
          walletId: account.providerWalletId,
        },
        wallet: { id: account.providerWalletId, reference: account.providerReference, status: 'Active' },
      },
    });
    expect(credited.statusCode, credited.body).toBe(200);
    const transfer = await ctx.prisma.transfer.findFirstOrThrow({ where: { userId: user.id } });
    expect(ctx.pay.transferCalls).toBe(1);

    // Transfer succeeds.
    ctx.pay.setTransferStatus(transfer.providerReference, 'SUCCEEDED');
    const ok = await sendHePaidWebhook({
      id: 'evt_audit_success',
      type: 'transfer.succeeded',
      createdAt: new Date().toISOString(),
      mode: 'Test',
      data: { id: transfer.providerTransferId, reference: transfer.providerReference, status: 'Succeeded' },
    });
    expect(ok.json().data.status).toBe('PROCESSED');

    // Reversed after success.
    ctx.pay.setTransferStatus(transfer.providerReference, 'REVERSED', 'Bank reversal');
    const reversed = await sendHePaidWebhook({
      id: 'evt_audit_reversed',
      type: 'transfer.reversed',
      createdAt: new Date().toISOString(),
      mode: 'Test',
      data: {
        id: transfer.providerTransferId,
        reference: transfer.providerReference,
        status: 'Reversed',
        failureReason: 'Bank reversal',
      },
    });
    expect(reversed.json().data.status).toBe('PROCESSED');

    const audits = await ctx.prisma.auditLog.findMany({ where: { userId: user.id } });
    const actions = new Set(audits.map((a) => a.action));
    expect(actions.has('kyc.submit')).toBe(true);
    expect(actions.has('kyc.status_change')).toBe(true);
    expect(actions.has('salary.execute')).toBe(true);
    expect(actions.has('transfer.initiate')).toBe(true);
    expect(actions.has('transfer.status_change')).toBe(true);
    expect(actions.has('transfer.reversal')).toBe(true);

    const serialized = JSON.stringify(audits);
    expect(serialized).not.toContain('11111111111'); // raw NIN
    expect(serialized).not.toContain('0123456789'); // beneficiary account number
  });
});
