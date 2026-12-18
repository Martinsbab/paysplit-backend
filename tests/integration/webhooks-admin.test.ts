import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AdminWebhookService } from '../../src/modules/webhooks/webhook-admin.service.js';
import { ProviderApiError } from '../../src/providers/payment/types.js';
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
  ctx.pay.verifyError = null;
  ctx.pay.transferBehavior = 'pending';
  ctx.pay.transferCalls = 0;
});

async function sendHePaidWebhook(event: Record<string, any> | string, secret = TEST_WEBHOOK_SECRET) {
  const raw = typeof event === 'string' ? event : JSON.stringify(event);
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/hepaid',
    headers: { 'content-type': 'application/json', 'hepaid-signature': signHePaidWebhook(secret, raw) },
    payload: raw,
  });
}

async function makeAdmin() {
  const admin = await registerUser(ctx);
  await ctx.prisma.user.update({ where: { id: admin.id }, data: { role: 'ADMIN' } });
  const login = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email: admin.email, password: admin.password },
  });
  return { ...admin, accessToken: login.json().data.tokens.accessToken as string };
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
      name: 'Main',
      items: [
        { type: 'PERCENTAGE', value: 1000, targetType: 'WALLET', walletId: wallet.id, priority: 1 },
        { type: 'FIXED', value: 10_000_000, targetType: 'BENEFICIARY', beneficiaryId: beneficiary.id, priority: 2 },
      ],
    },
  });
  expect(ruleRes.statusCode).toBe(201);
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
        sender: { accountName: 'ACME EMPLOYER', accountNumber: '0123456789', bankCode: '058' },
      },
      wallet: { id: account.providerWalletId, reference: account.providerReference, status: 'Active' },
    },
  };
}

async function assertLedgerBalanced() {
  const postings = await ctx.prisma.ledgerPosting.findMany();
  let debits = 0n;
  let credits = 0n;
  for (const p of postings) {
    if (p.direction === 'DEBIT') debits += p.amount;
    else credits += p.amount;
  }
  expect(debits).toBe(credits);
}

describe('administrative webhook monitoring and retry', () => {
  it('requires an explicit administrator role at route and service layers', async () => {
    const user = await registerUser(ctx);
    await verifyKyc(ctx, user);
    const account = await createCollectionAccount(ctx, user);
    const event = walletCreditedEvent('evt_auth', account, 'sal_auth');
    await sendHePaidWebhook(event);
    const row = await ctx.prisma.webhookEvent.findFirstOrThrow();

    const list = await ctx.app.inject({ method: 'GET', url: '/api/v1/admin/webhooks', headers: auth(user.accessToken) });
    expect(list.statusCode).toBe(403);
    expect(list.json().error.code).toBe('admin_required');

    const detail = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/admin/webhooks/${row.id}`,
      headers: auth(user.accessToken),
    });
    expect(detail.statusCode).toBe(403);

    const retry = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/admin/webhooks/${row.id}/retry`,
      headers: auth(user.accessToken),
      payload: { reason: 'attempting unauthorized retry' },
    });
    expect(retry.statusCode).toBe(403);
    expect((await ctx.prisma.webhookEvent.findUniqueOrThrow({ where: { id: row.id } })).manualRetryCount).toBe(0);

    const summary = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/admin/webhooks/summary',
      headers: auth(user.accessToken),
    });
    expect(summary.statusCode).toBe(403);

    const unauth = await ctx.app.inject({ method: 'GET', url: '/api/v1/admin/webhooks' });
    expect(unauth.statusCode).toBe(401);

    // Direct service call still enforces authorization.
    const service = new AdminWebhookService(ctx.prisma, ctx.app.config, ctx.app.webhookService);
    await expect(service.list({ userId: user.id }, { page: 1, limit: 10 })).rejects.toMatchObject({
      code: 'admin_required',
      statusCode: 403,
    });
    await expect(service.retry({ userId: user.id }, row.id, 'direct service call')).rejects.toMatchObject({
      code: 'admin_required',
    });
  });

  it('lists, filters, summarizes and returns redacted detail with processing history', async () => {
    const admin = await makeAdmin();
    const { account } = await setupSalary();
    const event = walletCreditedEvent('evt_failed', account, 'sal_not_found');
    const failed = await sendHePaidWebhook(event);
    expect(failed.statusCode).toBe(200);
    expect(failed.json().data.status).toBe('FAILED');
    const row = await ctx.prisma.webhookEvent.findUniqueOrThrow({
      where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_failed' } },
    });

    const listed = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/admin/webhooks?status=FAILED&eventType=wallet.credited&failed=true&page=1&limit=10',
      headers: auth(admin.accessToken),
    });
    expect(listed.statusCode).toBe(200);
    const body = listed.json().data;
    expect(body.items).toHaveLength(1);
    expect(body.items[0].id).toBe(row.id);
    expect(body.items[0].status).toBe('FAILED');
    expect(body.items[0].lastErrorCategory).toBe('business_rule');
    expect(body.items[0].maxAttempts).toBe(8);
    expect(body.items[0].locked).toBe(false);
    expect(JSON.stringify(body)).not.toContain('payload');
    expect(JSON.stringify(body)).not.toContain('0123456789');

    const due = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/admin/webhooks?dueForRetry=true',
      headers: auth(admin.accessToken),
    });
    expect(due.statusCode).toBe(200);
    expect(due.json().data.items).toHaveLength(0);

    const future = new Date(Date.now() + 86_400_000).toISOString();
    const empty = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/admin/webhooks?from=${encodeURIComponent(future)}`,
      headers: auth(admin.accessToken),
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json().data.items).toHaveLength(0);

    const badFilter = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/admin/webhooks?status=NOT_A_STATUS',
      headers: auth(admin.accessToken),
    });
    expect(badFilter.statusCode).toBe(400);

    const summary = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/admin/webhooks/summary',
      headers: auth(admin.accessToken),
    });
    expect(summary.statusCode).toBe(200);
    expect(summary.json().data.counts.permanentlyFailed).toBe(1);
    expect(summary.json().data.counts.requiresManualInvestigation).toBeGreaterThanOrEqual(1);
    expect(summary.json().data.eventsRequiringAttention).toHaveLength(1);

    const detail = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/admin/webhooks/${row.id}`,
      headers: auth(admin.accessToken),
    });
    expect(detail.statusCode).toBe(200);
    const d = detail.json().data;
    expect(d.event.id).toBe(row.id);
    expect(d.processingHistory).toHaveLength(1);
    expect(d.processingHistory[0].trigger).toBe('PROVIDER');
    expect(d.processingHistory[0].status).toBe('FAILED');
    expect(d.processingHistory[0].errorCategory).toBe('business_rule');
    expect(d.payloadSummary.transaction.reference).toBe('sal_not_found');
    expect(d.payloadSummary.transaction.senderAccountNumberLast4).toBe('6789');
    expect(JSON.stringify(d)).not.toContain('ACME EMPLOYER');
    expect(JSON.stringify(d)).not.toContain('0123456789');

    const missing = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/admin/webhooks/00000000-0000-4000-8000-000000000000',
      headers: auth(admin.accessToken),
    });
    expect(missing.statusCode).toBe(404);
  });

  it('manually retries a failed event through the idempotent pipeline, records actor/reason, and never duplicates money', async () => {
    const admin = await makeAdmin();
    const { user, account } = await setupSalary();
    const reference = 'sal_manual_retry';
    const event = walletCreditedEvent('evt_manual', account, reference);
    const failed = await sendHePaidWebhook(event);
    expect(failed.json().data.status).toBe('FAILED');
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);
    const row = await ctx.prisma.webhookEvent.findUniqueOrThrow({
      where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_manual' } },
    });

    // Reason is required.
    const noReason = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/admin/webhooks/${row.id}/retry`,
      headers: auth(admin.accessToken),
      payload: {},
    });
    expect(noReason.statusCode).toBe(400);

    // Provider now confirms the payment.
    ctx.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 60_000_000 });
    const retried = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/admin/webhooks/${row.id}/retry`,
      headers: auth(admin.accessToken),
      payload: { reason: 'Provider confirmed settlement after support ticket #42' },
    });
    expect(retried.statusCode, retried.body).toBe(200);
    expect(retried.json().data.result.status).toBe('PROCESSED');
    expect(retried.json().data.result.salaryEventId).toBeTruthy();
    expect(retried.json().data.event.providerEventId).toBe('evt_manual');
    expect(retried.json().data.event.status).toBe('PROCESSED');
    expect(retried.json().data.event.manualRetryCount).toBe(1);
    expect(retried.json().data.event.lastManualRetryBy).toBe(admin.id);
    expect(retried.json().data.reason).toContain('support ticket #42');

    expect(await ctx.prisma.salaryEvent.count({ where: { userId: user.id } })).toBe(1);
    expect(await ctx.prisma.splitExecution.count({ where: { userId: user.id } })).toBe(1);
    expect(await ctx.prisma.transfer.count({ where: { userId: user.id } })).toBe(1);
    expect(ctx.pay.transferCalls).toBe(1);
    expect(await ctx.prisma.journalEntry.count({ where: { userId: user.id } })).toBe(3);
    await assertLedgerBalanced();

    const audited = await ctx.prisma.auditLog.findFirst({
      where: { action: 'admin.webhook.retry', resourceId: row.id },
    });
    expect(audited).not.toBeNull();
    expect(audited?.userId).toBe(admin.id);
    expect(JSON.stringify(audited?.metadata)).toContain('support ticket #42');

    const history = await ctx.prisma.webhookAttempt.findMany({
      where: { webhookEventId: row.id },
      orderBy: { startedAt: 'asc' },
    });
    expect(history.map((h) => h.trigger)).toEqual(['PROVIDER', 'ADMIN']);
    expect(history[1].actorUserId).toBe(admin.id);
    expect(history[1].reason).toContain('support ticket #42');

    // A processed event cannot be manually retried, and redelivery is a duplicate.
    const again = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/admin/webhooks/${row.id}/retry`,
      headers: auth(admin.accessToken),
      payload: { reason: 'second manual retry' },
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('webhook_not_retryable');

    const duplicate = await sendHePaidWebhook(event);
    expect(duplicate.json().data.duplicate).toBe(true);
    expect(await ctx.prisma.salaryEvent.count()).toBe(1);
    expect(await ctx.prisma.transfer.count()).toBe(1);
    expect(ctx.pay.transferCalls).toBe(1);
    expect(await ctx.prisma.journalEntry.count({ where: { userId: user.id } })).toBe(3);

    // The related salary event reference is available in detail.
    const detail = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/admin/webhooks/${row.id}`,
      headers: auth(admin.accessToken),
    });
    expect(detail.json().data.related.salaryEvent.id).toBe(retried.json().data.result.salaryEventId);
  });

  it('blocks concurrent retries of locked events and enforces the manual retry limit', async () => {
    const admin = await makeAdmin();
    const { account } = await setupSalary();
    const event = walletCreditedEvent('evt_locked', account, 'sal_missing');
    await sendHePaidWebhook(event);
    const row = await ctx.prisma.webhookEvent.findUniqueOrThrow({
      where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_locked' } },
    });

    await ctx.prisma.webhookEvent.update({ where: { id: row.id }, data: { lockedAt: new Date() } });
    const locked = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/admin/webhooks/${row.id}/retry`,
      headers: auth(admin.accessToken),
      payload: { reason: 'locked retry attempt' },
    });
    expect(locked.statusCode).toBe(409);
    expect(locked.json().error.code).toBe('webhook_locked');

    await ctx.prisma.webhookEvent.update({
      where: { id: row.id },
      data: { lockedAt: null, manualRetryCount: 5 },
    });
    const exhausted = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/admin/webhooks/${row.id}/retry`,
      headers: auth(admin.accessToken),
      payload: { reason: 'manual retries exhausted' },
    });
    expect(exhausted.statusCode).toBe(409);
    expect(exhausted.json().error.code).toBe('manual_retry_limit_reached');
  });

  it('dead-letters events after retry exhaustion and allows explicit audited recovery', async () => {
    const admin = await makeAdmin();
    const { user, account } = await setupSalary();
    const reference = 'sal_exhaust';
    ctx.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 60_000_000 });
    const event = walletCreditedEvent('evt_exhaust', account, reference);

    // Simulate an event that has already been retried 7 times.
    await ctx.prisma.webhookEvent.create({
      data: {
        provider: 'hepaid',
        eventId: 'evt_exhaust',
        eventType: 'wallet.credited',
        payload: event as any,
        status: 'RETRYING',
        attempts: 7,
        nextAttemptAt: new Date(Date.now() - 1000),
        lastAttemptAt: new Date(Date.now() - 60_000),
      },
    });
    ctx.pay.verifyError = new ProviderApiError('hepaid', 'gateway_unavailable', 'Provider down', 503, false);
    const exhausted = await sendHePaidWebhook(event);
    expect(exhausted.statusCode).toBe(200);
    expect(exhausted.json().data.status).toBe('FAILED');
    expect(exhausted.json().data.errorCategory).toBe('retry_exhausted');

    const row = await ctx.prisma.webhookEvent.findUniqueOrThrow({
      where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_exhaust' } },
    });
    expect(row.status).toBe('FAILED');
    expect(row.errorCategory).toBe('retry_exhausted');
    expect(row.attempts).toBe(8);
    expect(row.lockedAt).toBeNull();
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);

    // Automatic worker does not retry a terminal/dead-letter event.
    ctx.pay.verifyError = null;
    const summary = await ctx.app.webhookService.processDueEvents({ now: new Date(Date.now() + 3_600_000) });
    expect(summary.attempted).toBe(0);
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);

    const overview = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/admin/webhooks/summary',
      headers: auth(admin.accessToken),
    });
    expect(overview.json().data.counts.retryExhausted).toBe(1);
    expect(overview.json().data.counts.permanentlyFailed).toBe(1);

    // Administrator explicitly retries after the provider recovers.
    const manual = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/admin/webhooks/${row.id}/retry`,
      headers: auth(admin.accessToken),
      payload: { reason: 'Provider outage resolved; verified status manually' },
    });
    expect(manual.statusCode, manual.body).toBe(200);
    expect(manual.json().data.result.status).toBe('PROCESSED');
    expect(await ctx.prisma.salaryEvent.count({ where: { userId: user.id } })).toBe(1);
    expect(await ctx.prisma.transfer.count({ where: { userId: user.id } })).toBe(1);
    expect(ctx.pay.transferCalls).toBe(1);
    await assertLedgerBalanced();
  });

  it('reclaims stale locks in the recovery worker and reports stuck events', async () => {
    const admin = await makeAdmin();
    const { user, account } = await setupSalary();
    const reference = 'sal_stale';
    ctx.pay.addIncomingPayment({ reference, walletId: account.providerWalletId, amountKobo: 60_000_000 });
    const event = walletCreditedEvent('evt_stale', account, reference);
    const staleAt = new Date(Date.now() - 10 * 60_000);
    await ctx.prisma.webhookEvent.create({
      data: {
        provider: 'hepaid',
        eventId: 'evt_stale',
        eventType: 'wallet.credited',
        payload: event as any,
        status: 'RETRYING',
        attempts: 1,
        nextAttemptAt: new Date(Date.now() - 60_000),
        lockedAt: staleAt,
      },
    });

    const before = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/admin/webhooks/summary',
      headers: auth(admin.accessToken),
    });
    expect(before.json().data.counts.stuckInProcessing).toBe(1);
    expect(before.json().data.counts.requiresManualInvestigation).toBeGreaterThanOrEqual(1);

    const summary = await ctx.app.webhookService.processDueEvents();
    expect(summary.attempted).toBe(1);
    expect(summary.processed).toBe(1);

    const recovered = await ctx.prisma.webhookEvent.findUniqueOrThrow({
      where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_stale' } },
    });
    expect(recovered.status).toBe('PROCESSED');
    expect(recovered.lockedAt).toBeNull();
    expect(await ctx.prisma.salaryEvent.count({ where: { userId: user.id } })).toBe(1);
    expect(ctx.pay.transferCalls).toBe(1);
    await assertLedgerBalanced();
  });
});
