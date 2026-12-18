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
  type TestContext,
} from '../helpers/test-app.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestApp();
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(async () => {
  await truncateAll(ctx.prisma);
  ctx.pay.resolveCalls = 0;
  ctx.pay.transferCalls = 0;
});

describe('collection accounts', () => {
  it('creates a dedicated account, lists it and enforces ownership', async () => {
    const user = await registerUser(ctx);
    const account = await createCollectionAccount(ctx, user);
    expect(account.providerReference).toMatch(/^pscol_/);
    expect(account.providerWalletId).toBeTruthy();
    expect(account.accounts.length).toBeGreaterThan(0);
    expect(account.accounts[0].accountNumber).toMatch(/^\d{10}$/);

    const dup = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/collection-accounts',
      headers: auth(user.accessToken),
      payload: {},
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('collection_account_exists');

    const list = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/collection-accounts',
      headers: auth(user.accessToken),
    });
    expect(list.json().data).toHaveLength(1);

    const other = await registerUser(ctx);
    const steal = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/collection-accounts/${account.id}`,
      headers: auth(other.accessToken),
    });
    expect(steal.statusCode).toBe(404);
    const noAuth = await ctx.app.inject({ method: 'GET', url: '/api/v1/collection-accounts' });
    expect(noAuth.statusCode).toBe(401);
  });
});

describe('wallets', () => {
  it('supports create, list, get, update, balance and deactivation with ownership checks', async () => {
    const user = await registerUser(ctx);
    const wallet = await createWallet(ctx, user, 'Japa Savings');
    const walletId = wallet.id;

    const get = await ctx.app.inject({ method: 'GET', url: `/api/v1/wallets/${walletId}`, headers: auth(user.accessToken) });
    expect(get.statusCode).toBe(200);
    expect(get.json().data.name).toBe('Japa Savings');

    const balance = await ctx.app.inject({ method: 'GET', url: `/api/v1/wallets/${walletId}/balance`, headers: auth(user.accessToken) });
    expect(balance.statusCode).toBe(200);
    expect(balance.json().data.balanceKobo).toBe(0);
    expect(balance.json().data.reconciled).toBe(true);

    const patch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/v1/wallets/${walletId}`,
      headers: auth(user.accessToken),
      payload: { name: 'Japa Fund' },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().data.name).toBe('Japa Fund');

    const tx = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/wallets/${walletId}/transactions`,
      headers: auth(user.accessToken),
    });
    expect(tx.statusCode).toBe(200);
    expect(tx.json().data).toEqual([]);

    const other = await registerUser(ctx);
    for (const [method, url] of [
      ['GET', `/api/v1/wallets/${walletId}`],
      ['PATCH', `/api/v1/wallets/${walletId}`],
      ['DELETE', `/api/v1/wallets/${walletId}`],
      ['GET', `/api/v1/wallets/${walletId}/balance`],
      ['GET', `/api/v1/wallets/${walletId}/transactions`],
    ] as const) {
      const res = await ctx.app.inject({
        method,
        url,
        headers: auth(other.accessToken),
        ...(method === 'PATCH' ? { payload: { name: 'Hacked' } } : {}),
      });
      expect(res.statusCode).toBe(404);
    }

    const del = await ctx.app.inject({ method: 'DELETE', url: `/api/v1/wallets/${walletId}`, headers: auth(user.accessToken) });
    expect(del.statusCode).toBe(200);
    expect(del.json().data.status).toBe('INACTIVE');

    // Inactive wallet cannot be targeted by an active rule.
    const rule = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/split-rules',
      headers: auth(user.accessToken),
      payload: {
        name: 'Rule',
        items: [{ type: 'FIXED', value: 1000, targetType: 'WALLET', walletId }],
      },
    });
    expect(rule.statusCode).toBe(400);
    expect(rule.json().error.code).toBe('invalid_rule');
  });
});

describe('beneficiaries', () => {
  it('validates bank accounts on create and update, and enforces ownership', async () => {
    const user = await registerUser(ctx);
    const mother = await createBeneficiary(ctx, user, { name: 'Mother', accountNumber: '0123456789' });
    expect(mother.validationStatus).toBe('VALIDATED');
    const dbMother = await ctx.prisma.beneficiary.findUniqueOrThrow({ where: { id: mother.id } });
    expect(dbMother.resolvedAccountName).toBe('RESOLVED 0123456789');
    expect(ctx.pay.resolveCalls).toBe(1);

    const invalid = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/beneficiaries',
      headers: auth(user.accessToken),
      payload: { name: 'Bad', bankCode: '058', accountNumber: '0000000000' },
    });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().error.code).toBe('bank_account_validation_failed');

    const dup = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/beneficiaries',
      headers: auth(user.accessToken),
      payload: { name: 'Mother Again', bankCode: '058', accountNumber: '0123456789' },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('beneficiary_exists');

    const update = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/v1/beneficiaries/${mother.id}`,
      headers: auth(user.accessToken),
      payload: { name: 'Mum', accountNumber: '0987654321' },
    });
    expect(update.statusCode).toBe(200);
    expect(update.json().data.resolvedAccountName).toBe('RESOLVED 0987654321');
    // 1 create + 1 invalid-account attempt + 1 update re-validation
    expect(ctx.pay.resolveCalls).toBe(3);

    const other = await registerUser(ctx);
    const steal = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/v1/beneficiaries/${mother.id}`,
      headers: auth(other.accessToken),
      payload: { name: 'Hacked' },
    });
    expect(steal.statusCode).toBe(404);

    const del = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/beneficiaries/${mother.id}`,
      headers: auth(user.accessToken),
    });
    expect(del.statusCode).toBe(200);
  });

  it('blocks deleting a beneficiary that is used by a split rule', async () => {
    const user = await registerUser(ctx);
    await verifyKyc(ctx, user);
    const mother = await createBeneficiary(ctx, user, { name: 'Mother', accountNumber: '0123456789' });
    const ruleRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/split-rules',
      headers: auth(user.accessToken),
      payload: {
        name: 'Main',
        items: [{ type: 'FIXED', value: 100000, targetType: 'BENEFICIARY', beneficiaryId: mother.id }],
      },
    });
    expect(ruleRes.statusCode).toBe(201);
    const del = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/beneficiaries/${mother.id}`,
      headers: auth(user.accessToken),
    });
    expect(del.statusCode).toBe(409);
    expect(del.json().error.code).toBe('beneficiary_in_use');
  });
});

describe('KYC', () => {
  it('verifies NIN + liveness and never stores the raw identifier', async () => {
    const user = await registerUser(ctx, { firstName: 'Ada', lastName: 'Obi' });
    const initial = await ctx.app.inject({ method: 'GET', url: '/api/v1/kyc/status', headers: auth(user.accessToken) });
    expect(initial.json().data.kycStatus).toBe('UNVERIFIED');
    expect(initial.json().data.limits.beneficiaryDisbursementAllowed).toBe(false);

    const nin = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/kyc/nin',
      headers: auth(user.accessToken),
      payload: { nin: '11111111111' },
    });
    expect(nin.statusCode).toBe(200);
    expect(nin.json().data.verification.status).toBe('VERIFIED');
    expect(nin.json().data.kycStatus).toBe('PENDING');

    const record = await ctx.prisma.kycVerification.findFirstOrThrow({ where: { userId: user.id, type: 'NIN' } });
    expect(record.identifierHash).not.toContain('11111111111');
    expect(record.identifierHash).toHaveLength(64);
    expect(record.identifierLast4).toBe('1111');
    expect(JSON.stringify(record.providerMetadata)).not.toContain('11111111111');

    const live = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/kyc/liveness',
      headers: auth(user.accessToken),
      payload: { imageBase64: `data:image/jpeg;base64,${'live-image-data-'.repeat(20)}` },
    });
    expect(live.statusCode).toBe(200);
    expect(live.json().data.kycStatus).toBe('VERIFIED');

    const status = await ctx.app.inject({ method: 'GET', url: '/api/v1/kyc/status', headers: auth(user.accessToken) });
    expect(status.json().data.kycStatus).toBe('VERIFIED');
    expect(status.json().data.verifications).toHaveLength(2);
    expect(status.json().data.verifications[0].identifierHash).toBeUndefined();

    const email = await ctx.prisma.emailLog.findFirst({ where: { userId: user.id, template: 'kyc_result' } });
    expect(email).not.toBeNull();
  });

  it('records rejected verification and provider errors without auto-approving', async () => {
    const user = await registerUser(ctx);
    const rejected = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/kyc/nin',
      headers: auth(user.accessToken),
      payload: { nin: '99999999999' },
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().data.verification.status).toBe('REJECTED');
    expect(rejected.json().data.kycStatus).toBe('REJECTED');

    ctx.kyc.shouldThrow = true;
    const outage = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/kyc/bvn',
      headers: auth(user.accessToken),
      payload: { bvn: '22222222222' },
    });
    expect(outage.statusCode).toBe(503);
    expect(outage.json().error.code).toBe('kyc_provider_error');
    const me = await ctx.app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: auth(user.accessToken) });
    expect(me.json().data.kycStatus).not.toBe('VERIFIED');

    const pendingRecord = await ctx.prisma.kycVerification.findFirstOrThrow({
      where: { userId: user.id, type: 'BVN' },
    });
    expect(pendingRecord.status).toBe('PENDING');
    ctx.kyc.shouldThrow = false;

    const invalid = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/kyc/bvn',
      headers: auth(user.accessToken),
      payload: { bvn: '123' },
    });
    expect(invalid.statusCode).toBe(400);
  });
});

describe('split rules and preview', () => {
  it('requires verified KYC for beneficiary rules and enforces limits', async () => {
    const user = await registerUser(ctx);
    const mother = await createBeneficiary(ctx, user, { name: 'Mother', accountNumber: '0123456789' });
    const blocked = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/split-rules',
      headers: auth(user.accessToken),
      payload: {
        name: 'Blocked',
        items: [{ type: 'FIXED', value: 100000, targetType: 'BENEFICIARY', beneficiaryId: mother.id }],
      },
    });
    expect(blocked.statusCode).toBe(422);
    expect(blocked.json().error.code).toBe('kyc_required_for_beneficiary');

    const wallet = await createWallet(ctx, user, 'Savings');
    const ok = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/split-rules',
      headers: auth(user.accessToken),
      payload: {
        name: 'Wallet only',
        items: [{ type: 'PERCENTAGE', value: 1000, targetType: 'WALLET', walletId: wallet.id }],
      },
    });
    expect(ok.statusCode).toBe(201);

    // Unverified user limit: 50,000 NGN = 5,000,000 kobo.
    const over = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/split-rules/${ok.json().data.id}/preview`,
      headers: auth(user.accessToken),
      payload: { amountKobo: 5_000_001 },
    });
    expect(over.statusCode).toBe(422);
    expect(over.json().error.code).toBe('KYC_LIMIT_EXCEEDED');

    const fine = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/split-rules/${ok.json().data.id}/preview`,
      headers: auth(user.accessToken),
      payload: { amountKobo: 5_000_000 },
    });
    expect(fine.statusCode).toBe(200);
    expect(fine.json().data.allocations[0].amountKobo).toBe(500_000);
    expect(fine.json().data.retainedKobo).toBe(4_500_000);
  });

  it('supports full CRUD and previews the mixed 600,000 NGN example', async () => {
    const user = await registerUser(ctx);
    await verifyKyc(ctx, user);
    const walletA = await createWallet(ctx, user, 'Destination A');
    const savings = await createWallet(ctx, user, 'Savings');
    const mother = await createBeneficiary(ctx, user, { name: 'Mother', accountNumber: '0123456789' });
    const brother = await createBeneficiary(ctx, user, { name: 'Brother', accountNumber: '0987654321' });

    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/split-rules',
      headers: auth(user.accessToken),
      payload: {
        name: 'My salary split',
        items: [
          { type: 'PERCENTAGE', value: 1000, targetType: 'WALLET', walletId: walletA.id, priority: 1 },
          { type: 'FIXED', value: 10_000_000, targetType: 'BENEFICIARY', beneficiaryId: mother.id, priority: 2 },
          { type: 'FIXED', value: 5_000_000, targetType: 'BENEFICIARY', beneficiaryId: brother.id, priority: 3 },
          { type: 'FIXED', value: 20_000_000, targetType: 'WALLET', walletId: savings.id, priority: 4 },
          { type: 'FIXED', value: 1_000_000, targetType: 'WALLET', walletId: savings.id, priority: 5, active: false },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const rule = created.json().data;
    expect(rule.isDefault).toBe(true);
    expect(rule.items).toHaveLength(5);

    // 600,000 NGN = 60,000,000 kobo
    const preview = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/split-rules/${rule.id}/preview`,
      headers: auth(user.accessToken),
      payload: { amountKobo: 60_000_000 },
    });
    expect(preview.statusCode).toBe(200);
    const p = preview.json().data;
    expect(p.allocations.map((a: any) => a.amountKobo)).toEqual([6_000_000, 10_000_000, 5_000_000, 20_000_000]);
    expect(p.totalAllocatedKobo).toBe(41_000_000);
    expect(p.retainedKobo).toBe(19_000_000);
    expect(p.skipped).toEqual([{ ruleItemId: rule.items[4].id, reason: 'INACTIVE' }]);

    // Invalid updates
    const tooMuch = await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/split-rules/${rule.id}`,
      headers: auth(user.accessToken),
      payload: {
        items: [
          { type: 'PERCENTAGE', value: 6000, targetType: 'WALLET', walletId: walletA.id },
          { type: 'PERCENTAGE', value: 5000, targetType: 'WALLET', walletId: savings.id },
        ],
      },
    });
    expect(tooMuch.statusCode).toBe(400);
    expect(tooMuch.json().error.code).toBe('percentage_exceeds_100');

    const foreignTarget = await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/split-rules/${rule.id}`,
      headers: auth(user.accessToken),
      payload: { items: [{ type: 'FIXED', value: 1000, targetType: 'WALLET', walletId: '00000000-0000-0000-0000-000000000000' }] },
    });
    expect(foreignTarget.statusCode).toBe(400);

    const renamed = await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/split-rules/${rule.id}`,
      headers: auth(user.accessToken),
      payload: { name: 'Renamed' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json().data.name).toBe('Renamed');
    expect(renamed.json().data.items).toHaveLength(5);

    const second = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/split-rules',
      headers: auth(user.accessToken),
      payload: {
        name: 'Second',
        items: [{ type: 'PERCENTAGE', value: 500, targetType: 'WALLET', walletId: savings.id }],
      },
    });
    expect(second.statusCode).toBe(201);
    expect(second.json().data.isDefault).toBe(false);

    const makeDefault = await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/split-rules/${second.json().data.id}`,
      headers: auth(user.accessToken),
      payload: { isDefault: true },
    });
    expect(makeDefault.statusCode).toBe(200);

    const list = await ctx.app.inject({ method: 'GET', url: '/api/v1/split-rules', headers: auth(user.accessToken) });
    expect(list.json().data).toHaveLength(2);
    expect(list.json().data.filter((r: any) => r.isDefault)).toHaveLength(1);

    const other = await registerUser(ctx);
    const steal = await ctx.app.inject({ method: 'GET', url: `/api/v1/split-rules/${rule.id}`, headers: auth(other.accessToken) });
    expect(steal.statusCode).toBe(404);
    const stealPreview = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/split-rules/${rule.id}/preview`,
      headers: auth(other.accessToken),
      payload: { amountKobo: 1000 },
    });
    expect(stealPreview.statusCode).toBe(404);

    const del = await ctx.app.inject({ method: 'DELETE', url: `/api/v1/split-rules/${second.json().data.id}`, headers: auth(user.accessToken) });
    expect(del.statusCode).toBe(200);
  });
});
