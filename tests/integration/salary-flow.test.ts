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
  type TestUser,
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

async function assertLedgerBalanced() {
  const postings = await ctx.prisma.ledgerPosting.findMany();
  let debits = 0n;
  let credits = 0n;
  for (const p of postings) {
    if (p.direction === 'DEBIT') debits += p.amount;
    else credits += p.amount;
  }
  expect(debits).toBe(credits);
  const wallets = await ctx.prisma.wallet.findMany();
  for (const w of wallets) {
    const account = await ctx.prisma.ledgerAccount.findUnique({ where: { code: `WALLET:${w.id}` } });
    expect(account).not.toBeNull();
    const rows = await ctx.prisma.ledgerPosting.findMany({ where: { ledgerAccountId: account!.id } });
    const balance = rows.reduce((s, r) => s + (r.direction === 'CREDIT' ? r.amount : -r.amount), 0n);
    expect(balance).toBe(w.balance);
  }
}

async function getBalances(user: TestUser) {
  const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/balances', headers: auth(user.accessToken) });
  expect(res.statusCode).toBe(200);
  return res.json().data;
}

describe('automatic salary processing via HePaid webhook', () => {
  it('verifies, splits 600,000 NGN, tracks pending transfers, handles success/failure and prevents duplicates', async () => {
    const { user, account, walletA, savings } = await setupSalaryScenario();
    const SALARY = 60_000_000; // 600,000 NGN in kobo
    ctx.pay.addIncomingPayment({ reference: 'sal_001', walletId: account.providerWalletId, amountKobo: SALARY });

    // --- Invalid signature is rejected ---
    const event = walletCreditedEvent('evt_1', account, 'sal_001', SALARY);
    const badSig = await sendHePaidWebhook(event, 'whsec_wrong_secret');
    expect(badSig.statusCode).toBe(401);
    expect(badSig.json().error.code).toBe('invalid_signature');
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);

    // --- Valid webhook triggers verification + split ---
    const res = await sendHePaidWebhook(event);
    expect(res.statusCode).toBe(200);
    const result = res.json().data;
    expect(result.duplicate).toBe(false);
    expect(result.status).toBe('PROCESSED');
    const salaryEventId = result.salaryEventId as string;
    const executionId = result.executionId as string;
    expect(salaryEventId).toBeTruthy();
    expect(executionId).toBeTruthy();

    // One salary event, one execution, two pending transfers.
    expect(await ctx.prisma.salaryEvent.count()).toBe(1);
    expect(await ctx.prisma.splitExecution.count()).toBe(1);
    expect(await ctx.prisma.transfer.count()).toBe(2);
    expect(ctx.pay.transferCalls).toBe(2);

    const eventRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/salary-events/${salaryEventId}`,
      headers: auth(user.accessToken),
    });
    expect(eventRes.statusCode).toBe(200);
    const execution = eventRes.json().data.execution;
    expect(eventRes.json().data.status).toBe('PROCESSING');
    expect(execution.status).toBe('PROCESSING');
    expect(execution.totalAmount).toBe(SALARY);
    expect(execution.savingsAmount).toBe(26_000_000); // 60,000 + 200,000 NGN
    expect(execution.beneficiaryAmount).toBe(0);
    expect(execution.reservedAmount).toBe(15_000_000); // 100,000 + 50,000 NGN pending
    expect(execution.retainedAmount).toBe(19_000_000); // 190,000 NGN
    expect(execution.allocations).toHaveLength(4);
    const byName = Object.fromEntries(execution.allocations.map((a: any) => [a.targetName, a]));
    expect(byName['Destination A'].amount).toBe(6_000_000);
    expect(byName['Destination A'].status).toBe('COMPLETED');
    expect(byName['Savings'].amount).toBe(20_000_000);
    expect(byName['Savings'].status).toBe('COMPLETED');
    expect(byName['Mother'].amount).toBe(10_000_000);
    expect(byName['Mother'].status).toBe('PENDING');
    expect(byName['Brother'].amount).toBe(5_000_000);
    expect(byName['Brother'].status).toBe('PENDING');
    expect(execution.transfers.every((t: any) => t.status === 'PENDING')).toBe(true);
    for (const t of execution.transfers) {
      expect(t.sourceWalletReference).toBe(account.providerReference);
      expect(t.recipientAccountName).toMatch(/^RESOLVED /);
    }

    // Wallet balances and ledger reconciliation.
    const balA = await ctx.app.inject({ method: 'GET', url: `/api/v1/wallets/${walletA.id}/balance`, headers: auth(user.accessToken) });
    expect(balA.json().data.balanceKobo).toBe(6_000_000);
    expect(balA.json().data.reconciled).toBe(true);
    const balS = await ctx.app.inject({ method: 'GET', url: `/api/v1/wallets/${savings.id}/balance`, headers: auth(user.accessToken) });
    expect(balS.json().data.balanceKobo).toBe(20_000_000);
    const walletTxs = await ctx.app.inject({ method: 'GET', url: `/api/v1/wallets/${walletA.id}/transactions`, headers: auth(user.accessToken) });
    expect(walletTxs.json().data).toHaveLength(1);
    expect(walletTxs.json().data[0].type).toBe('CREDIT');

    let balances = await getBalances(user);
    expect(balances.retainedKobo).toBe(19_000_000);
    expect(balances.walletTotalKobo).toBe(26_000_000);
    expect(balances.pendingTransfersKobo).toBe(15_000_000);
    expect(balances.totalKobo).toBe(SALARY);
    await assertLedgerBalanced();

    // Journal entries: salary received + 2 wallet allocations + 2 transfer initiations.
    const journals = await ctx.prisma.journalEntry.findMany();
    expect(journals).toHaveLength(5);
    expect(journals.filter((j) => j.type === 'SALARY_RECEIVED')).toHaveLength(1);
    expect(journals.filter((j) => j.type === 'WALLET_ALLOCATION')).toHaveLength(2);
    expect(journals.filter((j) => j.type === 'BENEFICIARY_TRANSFER_INITIATED')).toHaveLength(2);

    // Emails: salary received recorded; split completion not yet sent (still processing).
    expect(await ctx.prisma.emailLog.count({ where: { userId: user.id, template: 'salary_received' } })).toBe(1);
    expect(await ctx.prisma.emailLog.count({ where: { userId: user.id, template: 'split_completed' } })).toBe(0);

    // --- Duplicate webhook (same event id) is ignored ---
    const duplicate = await sendHePaidWebhook(event);
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json().data.duplicate).toBe(true);
    expect(await ctx.prisma.salaryEvent.count()).toBe(1);
    expect(await ctx.prisma.splitExecution.count()).toBe(1);
    expect(await ctx.prisma.transfer.count()).toBe(2);
    expect(ctx.pay.transferCalls).toBe(2);
    balances = await getBalances(user);
    expect(balances.totalKobo).toBe(SALARY);

    // --- Same provider transaction delivered under a new event id ---
    const replay = await sendHePaidWebhook(walletCreditedEvent('evt_1_retry', account, 'sal_001', SALARY));
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data.status).toBe('PROCESSED');
    expect(await ctx.prisma.salaryEvent.count()).toBe(1);
    expect(await ctx.prisma.splitExecution.count()).toBe(1);
    expect(await ctx.prisma.transfer.count()).toBe(2);
    expect(ctx.pay.transferCalls).toBe(2);

    // --- Manual re-execution is idempotent ---
    const reExecute = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/salary-events/${salaryEventId}/execute`,
      headers: { ...auth(user.accessToken), 'idempotency-key': 'manual-retry-1' },
    });
    expect(reExecute.statusCode).toBe(200);
    expect(reExecute.json().data.alreadyProcessed).toBe(true);
    expect(reExecute.json().data.execution.id).toBe(executionId);
    expect(await ctx.prisma.transfer.count()).toBe(2);
    expect(ctx.pay.transferCalls).toBe(2);

    // --- Transfer success webhook for Mother ---
    const motherTransfer = execution.transfers.find((t: any) => t.recipientAccountName === 'RESOLVED 0123456789');
    expect(motherTransfer).toBeTruthy();
    ctx.pay.setTransferStatus(motherTransfer.providerReference, 'SUCCEEDED');
    const successHook = await sendHePaidWebhook({
      id: 'evt_transfer_ok',
      type: 'transfer.succeeded',
      createdAt: new Date().toISOString(),
      mode: 'Test',
      data: { id: motherTransfer.providerTransferId, reference: motherTransfer.providerReference, status: 'Succeeded' },
    });
    expect(successHook.statusCode).toBe(200);
    expect(successHook.json().data.status).toBe('PROCESSED');

    let execRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/split-executions/${executionId}`,
      headers: auth(user.accessToken),
    });
    let exec = execRes.json().data;
    expect(exec.status).toBe('PROCESSING'); // brother transfer still pending
    expect(exec.beneficiaryAmount).toBe(10_000_000);
    expect(exec.reservedAmount).toBe(5_000_000);
    expect(exec.retainedAmount).toBe(19_000_000);
    const motherAlloc = exec.allocations.find((a: any) => a.targetName === 'Mother');
    expect(motherAlloc.status).toBe('COMPLETED');
    expect(exec.transfers.find((t: any) => t.id === motherTransfer.id).status).toBe('SUCCEEDED');

    balances = await getBalances(user);
    expect(balances.retainedKobo).toBe(19_000_000);
    expect(balances.walletTotalKobo).toBe(26_000_000);
    expect(balances.pendingTransfersKobo).toBe(5_000_000);
    // 10,000,000 kobo has left the provider to the beneficiary.
    expect(balances.totalKobo).toBe(SALARY - 10_000_000);
    await assertLedgerBalanced();

    // --- Duplicate transfer success webhook must not double-post ---
    const successAgain = await sendHePaidWebhook({
      id: 'evt_transfer_ok_2',
      type: 'transfer.succeeded',
      createdAt: new Date().toISOString(),
      mode: 'Test',
      data: { id: motherTransfer.providerTransferId, reference: motherTransfer.providerReference, status: 'Succeeded' },
    });
    expect(successAgain.statusCode).toBe(200);
    const completedCount = await ctx.prisma.journalEntry.count({ where: { type: 'BENEFICIARY_TRANSFER_COMPLETED' } });
    expect(completedCount).toBe(1);

    // --- Transfer failure webhook for Brother ---
    const brotherTransfer = exec.transfers.find((t: any) => t.recipientAccountName === 'RESOLVED 0987654321');
    expect(brotherTransfer).toBeTruthy();
    ctx.pay.setTransferStatus(brotherTransfer.providerReference, 'FAILED', 'Bank rejected the account');
    const failHook = await sendHePaidWebhook({
      id: 'evt_transfer_fail',
      type: 'transfer.failed',
      createdAt: new Date().toISOString(),
      mode: 'Test',
      data: {
        id: brotherTransfer.providerTransferId,
        reference: brotherTransfer.providerReference,
        status: 'Failed',
        failureReason: 'Bank rejected the account',
      },
    });
    expect(failHook.statusCode).toBe(200);
    expect(failHook.json().data.status).toBe('PROCESSED');

    execRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/split-executions/${executionId}`,
      headers: auth(user.accessToken),
    });
    exec = execRes.json().data;
    expect(exec.status).toBe('COMPLETED_WITH_FAILURES');
    expect(exec.completedAt).toBeTruthy();
    expect(exec.savingsAmount).toBe(26_000_000);
    expect(exec.beneficiaryAmount).toBe(10_000_000);
    expect(exec.reservedAmount).toBe(0);
    expect(exec.failedAmount).toBe(5_000_000);
    // Failed 50,000 NGN returns to retained: 190,000 + 50,000 = 240,000 NGN
    expect(exec.retainedAmount).toBe(24_000_000);
    expect(
      Number(exec.savingsAmount) + Number(exec.beneficiaryAmount) + Number(exec.reservedAmount) + Number(exec.retainedAmount),
    ).toBe(SALARY);
    const brotherAlloc = exec.allocations.find((a: any) => a.targetName === 'Brother');
    expect(brotherAlloc.status).toBe('FAILED');
    expect(brotherAlloc.failureReason).toContain('Bank rejected');

    const salaryRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/salary-events/${salaryEventId}`,
      headers: auth(user.accessToken),
    });
    expect(salaryRes.json().data.status).toBe('COMPLETED_WITH_FAILURES');

    balances = await getBalances(user);
    expect(balances.retainedKobo).toBe(24_000_000);
    expect(balances.walletTotalKobo).toBe(26_000_000);
    expect(balances.pendingTransfersKobo).toBe(0);
    expect(balances.totalKobo).toBe(SALARY - 10_000_000);
    await assertLedgerBalanced();

    const types = await ctx.prisma.journalEntry.groupBy({ by: ['type'], _count: { _all: true } });
    const typeCounts = Object.fromEntries(types.map((t) => [t.type, t._count._all]));
    expect(typeCounts.SALARY_RECEIVED).toBe(1);
    expect(typeCounts.WALLET_ALLOCATION).toBe(2);
    expect(typeCounts.BENEFICIARY_TRANSFER_INITIATED).toBe(2);
    expect(typeCounts.BENEFICIARY_TRANSFER_COMPLETED).toBe(1);
    expect(typeCounts.TRANSFER_FAILED_REVERSAL).toBe(1);

    // Emails recorded; email failures never roll back (driver=none records SKIPPED).
    expect(await ctx.prisma.emailLog.count({ where: { userId: user.id, template: 'salary_received' } })).toBe(1);
    expect(await ctx.prisma.emailLog.count({ where: { userId: user.id, template: 'split_completed' } })).toBe(1);
    expect(await ctx.prisma.emailLog.count({ where: { userId: user.id, template: 'transfer_failed' } })).toBe(1);

    // --- Transactions, statement and dashboard views ---
    const txList = await ctx.app.inject({ method: 'GET', url: '/api/v1/transactions', headers: auth(user.accessToken) });
    expect(txList.statusCode).toBe(200);
    expect(txList.json().data.items.length).toBe(7);
    const one = txList.json().data.items[0];
    const txDetail = await ctx.app.inject({ method: 'GET', url: `/api/v1/transactions/${one.id}`, headers: auth(user.accessToken) });
    expect(txDetail.statusCode).toBe(200);

    const statement = await ctx.app.inject({ method: 'GET', url: '/api/v1/statements', headers: auth(user.accessToken) });
    expect(statement.statusCode).toBe(200);
    expect(statement.json().data.closingBalanceKobo).toBe(50_000_000);

    const dashboard = await ctx.app.inject({ method: 'GET', url: '/api/v1/dashboard/summary', headers: auth(user.accessToken) });
    expect(dashboard.statusCode).toBe(200);
    const summary = dashboard.json().data;
    expect(summary.balances.totalKobo).toBe(50_000_000);
    expect(summary.salaryEvents.count).toBe(1);
    expect(summary.lastExecution.status).toBe('COMPLETED_WITH_FAILURES');
    expect(summary.pendingTransfersCount).toBe(0);

    // Wallet with non-zero balance cannot be deactivated.
    const delWallet = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/wallets/${walletA.id}`,
      headers: auth(user.accessToken),
    });
    expect(delWallet.statusCode).toBe(409);
    expect(delWallet.json().error.code).toBe('wallet_not_empty');
  });
});

describe('manual salary verification and execution', () => {
  it('verifies the payment with the provider, uses the provider amount, and is idempotent', async () => {
    const { user, account } = await setupSalaryScenario();
    const SALARY = 60_000_000;
    ctx.pay.addIncomingPayment({ reference: 'sal_manual_1', walletId: account.providerWalletId, amountKobo: SALARY });
    ctx.pay.transferBehavior = 'succeed';

    const verifyRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-events/verify',
      headers: auth(user.accessToken),
      // Client attempts to claim a much larger salary; it must be ignored.
      payload: { providerReference: 'sal_manual_1', amountPaid: 999_999_999, amount: 999_999_999 },
    });
    expect(verifyRes.statusCode).toBe(200);
    const ev = verifyRes.json().data.salaryEvent;
    expect(ev.status).toBe('VERIFIED');
    expect(Number(ev.amountPaid)).toBe(SALARY);
    expect(Number(ev.amount)).toBe(SALARY);
    expect(verifyRes.json().data.alreadyRegistered).toBe(false);

    // Re-verifying the same reference returns the existing event.
    const verifyAgain = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-events/verify',
      headers: auth(user.accessToken),
      payload: { providerReference: 'sal_manual_1' },
    });
    expect(verifyAgain.statusCode).toBe(200);
    expect(verifyAgain.json().data.alreadyRegistered).toBe(true);
    expect(await ctx.prisma.salaryEvent.count()).toBe(1);

    // Execute with an Idempotency-Key.
    const execRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/salary-events/${ev.id}/execute`,
      headers: { ...auth(user.accessToken), 'idempotency-key': 'manual-exec-1' },
    });
    expect(execRes.statusCode).toBe(200);
    const execution = execRes.json().data.execution;
    expect(execRes.json().data.alreadyProcessed).toBe(false);
    expect(execution.status).toBe('COMPLETED');
    expect(execution.savingsAmount).toBe(26_000_000);
    expect(execution.beneficiaryAmount).toBe(15_000_000);
    expect(execution.reservedAmount).toBe(0);
    expect(execution.retainedAmount).toBe(19_000_000);
    expect(ctx.pay.transferCalls).toBe(2);
    expect(execution.transfers.every((t: any) => t.status === 'SUCCEEDED')).toBe(true);

    const balances = await getBalances(user);
    expect(balances.retainedKobo).toBe(19_000_000);
    expect(balances.walletTotalKobo).toBe(26_000_000);
    expect(balances.pendingTransfersKobo).toBe(0);
    // 15,000,000 kobo disbursed to beneficiaries.
    expect(balances.totalKobo).toBe(SALARY - 15_000_000);
    await assertLedgerBalanced();

    const salaryAfter = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/salary-events/${ev.id}`,
      headers: auth(user.accessToken),
    });
    expect(salaryAfter.json().data.status).toBe('COMPLETED');

    // Repeated execution with the same or a different key must not duplicate transfers.
    for (const key of ['manual-exec-1', 'another-key']) {
      const again = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/salary-events/${ev.id}/execute`,
        headers: { ...auth(user.accessToken), 'idempotency-key': key },
      });
      expect(again.statusCode).toBe(200);
      expect(again.json().data.alreadyProcessed).toBe(true);
      expect(again.json().data.execution.id).toBe(execution.id);
    }
    expect(ctx.pay.transferCalls).toBe(2);
    expect(await ctx.prisma.transfer.count()).toBe(2);
    expect(await ctx.prisma.salaryEvent.count()).toBe(1);
  });

  it('rejects payments that belong to another user or did not succeed', async () => {
    const a = await setupSalaryScenario();
    const bUser = await registerUser(ctx);
    await verifyKyc(ctx, bUser);
    const bAccount = await createCollectionAccount(ctx, bUser);

    ctx.pay.addIncomingPayment({ reference: 'sal_a_only', walletId: a.account.providerWalletId, amountKobo: 60_000_000 });
    const steal = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-events/verify',
      headers: auth(bUser.accessToken),
      payload: { providerReference: 'sal_a_only' },
    });
    expect(steal.statusCode).toBe(403);
    expect(steal.json().error.code).toBe('collection_account_mismatch');

    // Ownership of salary events / executions / transfers.
    const verifyA = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-events/verify',
      headers: auth(a.user.accessToken),
      payload: { providerReference: 'sal_a_only' },
    });
    const eventId = verifyA.json().data.salaryEvent.id;
    const stealEvent = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/salary-events/${eventId}`,
      headers: auth(bUser.accessToken),
    });
    expect(stealEvent.statusCode).toBe(404);
    const stealExecute = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/salary-events/${eventId}/execute`,
      headers: auth(bUser.accessToken),
    });
    expect(stealExecute.statusCode).toBe(404);

    // Payment that failed at the provider cannot fund a split.
    ctx.pay.addIncomingPayment({
      reference: 'sal_failed',
      walletId: bAccount.providerWalletId,
      amountKobo: 1_000_000,
      status: 'Failed',
    });
    const failed = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-events/verify',
      headers: auth(bUser.accessToken),
      payload: { providerReference: 'sal_failed' },
    });
    expect(failed.statusCode).toBe(422);
    expect(failed.json().error.code).toBe('payment_not_succeeded');

    const unknown = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-events/verify',
      headers: auth(bUser.accessToken),
      payload: { providerReference: 'does_not_exist' },
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('payment_not_found');
  });

  it('ignores webhooks whose payment was not verified or belongs to another wallet', async () => {
    const { user, account } = await setupSalaryScenario();
    // Incoming payment exists at the provider but under a DIFFERENT wallet id.
    ctx.pay.addIncomingPayment({ reference: 'sal_wrong_wallet', walletId: 'hpwallet_other', amountKobo: 10_000_000 });
    const res = await sendHePaidWebhook(walletCreditedEvent('evt_mismatch', account, 'sal_wrong_wallet', 10_000_000));
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('IGNORED');
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);
    expect(await ctx.prisma.journalEntry.count()).toBe(0);

    // Unknown transaction at the provider.
    const unverified = await sendHePaidWebhook(walletCreditedEvent('evt_unverified', account, 'sal_unknown', 10_000_000));
    expect(unverified.statusCode).toBe(200);
    expect(unverified.json().data.status).toBe('FAILED');
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);
    expect(await ctx.prisma.journalEntry.count()).toBe(0);
    void user;
  });
});

describe('transfer failure modes and retries', () => {
  it('returns funds to retained when the provider definitively rejects a transfer', async () => {
    const { user, account } = await setupSalaryScenario();
    ctx.pay.addIncomingPayment({ reference: 'sal_def_fail', walletId: account.providerWalletId, amountKobo: 60_000_000 });
    ctx.pay.transferBehavior = 'definitive_error';

    const verifyRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-events/verify',
      headers: auth(user.accessToken),
      payload: { providerReference: 'sal_def_fail' },
    });
    const execRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/salary-events/${verifyRes.json().data.salaryEvent.id}/execute`,
      headers: auth(user.accessToken),
    });
    expect(execRes.statusCode).toBe(200);
    const execution = execRes.json().data.execution;
    expect(execution.status).toBe('COMPLETED_WITH_FAILURES');
    expect(execution.transfers.every((t: any) => t.status === 'FAILED')).toBe(true);
    expect(execution.failedAmount).toBe(15_000_000);
    // 190,000 retained + 150,000 returned = 340,000 NGN
    expect(execution.retainedAmount).toBe(34_000_000);
    expect(
      Number(execution.savingsAmount) + Number(execution.beneficiaryAmount) + Number(execution.retainedAmount) + Number(execution.reservedAmount),
    ).toBe(60_000_000);

    const balances = await getBalances(user);
    expect(balances.retainedKobo).toBe(34_000_000);
    expect(balances.walletTotalKobo).toBe(26_000_000);
    expect(balances.pendingTransfersKobo).toBe(0);
    expect(balances.totalKobo).toBe(60_000_000);
    await assertLedgerBalanced();
    expect(await ctx.prisma.emailLog.count({ where: { userId: user.id, template: 'transfer_failed' } })).toBe(2);
  });

  it('keeps ambiguous transfers pending (funds reserved) until confirmed, then succeeds on reconcile', async () => {
    const { user, account } = await setupSalaryScenario();
    ctx.pay.addIncomingPayment({ reference: 'sal_ambig', walletId: account.providerWalletId, amountKobo: 60_000_000 });
    ctx.pay.transferBehavior = 'ambiguous_error';

    const verifyRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/salary-events/verify',
      headers: auth(user.accessToken),
      payload: { providerReference: 'sal_ambig' },
    });
    const execRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/salary-events/${verifyRes.json().data.salaryEvent.id}/execute`,
      headers: auth(user.accessToken),
    });
    const execution = execRes.json().data.execution;
    expect(execution.status).toBe('PROCESSING');
    expect(execution.transfers.every((t: any) => t.status === 'PENDING')).toBe(true);
    expect(execution.reservedAmount).toBe(15_000_000);
    expect(execution.failedAmount).toBe(0);

    let balances = await getBalances(user);
    expect(balances.totalKobo).toBe(60_000_000);
    expect(balances.pendingTransfersKobo).toBe(15_000_000);

    // Provider becomes available: reconcile creates the provider transfer (still PENDING).
    ctx.pay.transferBehavior = 'pending';
    const transferId = execution.transfers[0].id;
    const reconcile1 = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/transfers/${transferId}/reconcile`,
      headers: auth(user.accessToken),
    });
    expect(reconcile1.statusCode).toBe(200);
    expect(reconcile1.json().data.transfer.status).toBe('PENDING');
    expect(reconcile1.json().data.transfer.failureReason).toBeNull();

    // Provider confirms success -> reconcile applies it.
    const ref = execution.transfers[0].providerReference;
    ctx.pay.setTransferStatus(ref, 'SUCCEEDED');
    const reconcile2 = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/transfers/${transferId}/reconcile`,
      headers: auth(user.accessToken),
    });
    expect(reconcile2.statusCode).toBe(200);
    expect(reconcile2.json().data.transfer.status).toBe('SUCCEEDED');

    const execAfter = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/split-executions/${execution.id}`,
      headers: auth(user.accessToken),
    });
    const e = execAfter.json().data;
    expect(e.beneficiaryAmount).toBe(10_000_000);
    expect(e.reservedAmount).toBe(5_000_000);
    expect(e.status).toBe('PROCESSING');

    balances = await getBalances(user);
    expect(balances.totalKobo).toBe(50_000_000);
    await assertLedgerBalanced();
  });
});

describe('KYC tier enforcement during execution', () => {
  it('blocks splits above the unverified limit and retains the salary for manual retry', async () => {
    const user = await registerUser(ctx);
    const account = await createCollectionAccount(ctx, user);
    const wallet = await createWallet(ctx, user, 'Savings');
    const ruleRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/split-rules',
      headers: auth(user.accessToken),
      payload: {
        name: 'Wallet only',
        items: [{ type: 'PERCENTAGE', value: 1000, targetType: 'WALLET', walletId: wallet.id }],
      },
    });
    expect(ruleRes.statusCode).toBe(201);

    // 60,000,000 kobo > 5,000,000 kobo unverified limit.
    ctx.pay.addIncomingPayment({ reference: 'sal_unverified', walletId: account.providerWalletId, amountKobo: 60_000_000 });
    const res = await sendHePaidWebhook(walletCreditedEvent('evt_unverified_limit', account, 'sal_unverified', 60_000_000));
    expect(res.statusCode).toBe(200);
    const body = res.json().data;
    expect(body.status).toBe('PROCESSED');
    expect(body.executionId).toBeUndefined();

    const event = await ctx.prisma.salaryEvent.findFirstOrThrow({ where: { userId: user.id } });
    expect(event.status).toBe('VERIFIED');
    expect(event.failureReason).toContain('KYC');
    // No funds moved, no wallet credit.
    expect(await ctx.prisma.splitExecution.count()).toBe(0);
    expect(await ctx.prisma.journalEntry.count()).toBe(0);
    expect(await ctx.prisma.transfer.count()).toBe(0);

    const execute = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/salary-events/${event.id}/execute`,
      headers: auth(user.accessToken),
    });
    expect(execute.statusCode).toBe(422);
    expect(execute.json().error.code).toBe('KYC_LIMIT_EXCEEDED');

    // After KYC verification the salary can be executed manually under the limit-free tier.
    await verifyKyc(ctx, user);
    // Note: the JWT still carries the old role, but the auth decorator reloads kycStatus from DB.
    const executeAgain = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/salary-events/${event.id}/execute`,
      headers: auth(user.accessToken),
    });
    expect(executeAgain.statusCode).toBe(200);
    expect(executeAgain.json().data.execution.status).toBe('COMPLETED');
    expect(executeAgain.json().data.execution.savingsAmount).toBe(6_000_000);
    expect(executeAgain.json().data.execution.retainedAmount).toBe(54_000_000);
  });
});
