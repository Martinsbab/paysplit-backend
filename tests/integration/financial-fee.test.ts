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

async function sendHePaidWebhook(event: Record<string, any>, secret = TEST_WEBHOOK_SECRET) {
  const raw = JSON.stringify(event);
  const signature = signHePaidWebhook(secret, raw);
  return ctx.app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/hepaid',
    headers: { 'content-type': 'application/json', 'hepaid-signature': signature },
    payload: raw,
  });
}

async function setupSalary(fixedBeneficiaryKobo = 10_000_000) {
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
          value: fixedBeneficiaryKobo,
          targetType: 'BENEFICIARY',
          beneficiaryId: beneficiary.id,
          priority: 2,
        },
      ],
    },
  });
  if (ruleRes.statusCode !== 201) throw new Error(`rule failed: ${ruleRes.body}`);
  return { user, account, wallet, beneficiary, ruleId: ruleRes.json().data.id as string };
}

function walletCreditedEvent(
  eventId: string,
  account: { providerReference: string; providerWalletId: string },
  reference: string,
  amountKobo: number,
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

async function assertBalancedLedger() {
  const totals = await ctx.prisma.ledgerPosting.findMany();
  let debits = 0n;
  let credits = 0n;
  for (const p of totals) {
    if (p.direction === 'DEBIT') debits += p.amount;
    else credits += p.amount;
  }
  expect(debits).toBe(credits);
}

async function getBalances(user: TestUser) {
  const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/balances', headers: auth(user.accessToken) });
  expect(res.statusCode).toBe(200);
  return res.json().data;
}

describe('HePaid fee accounting on incoming salary credits', () => {
  it('distributes only the net credited amount when the recipient bears the fee', async () => {
    const { user, account } = await setupSalary();
    const GROSS = 60_000_000;
    const FEE = 100_000;
    const NET = GROSS - FEE;
    ctx.pay.addIncomingPayment({
      reference: 'sal_fee_recipient',
      walletId: account.providerWalletId,
      amountKobo: GROSS,
      feeKobo: FEE,
      feePaidBy: 'Recipient',
    });

    const res = await sendHePaidWebhook(walletCreditedEvent('evt_fee_recipient', account, 'sal_fee_recipient', GROSS));
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('PROCESSED');
    const salaryEventId = res.json().data.salaryEventId as string;
    const executionId = res.json().data.executionId as string;

    const salaryEvent = await ctx.prisma.salaryEvent.findUniqueOrThrow({ where: { id: salaryEventId } });
    expect(salaryEvent.amount).toBe(BigInt(GROSS));
    expect(salaryEvent.amountPaid).toBe(BigInt(GROSS));
    expect(salaryEvent.fee).toBe(BigInt(FEE));
    expect(salaryEvent.feePaidBy).toBe('RECIPIENT');
    expect(salaryEvent.creditedAmount).toBe(BigInt(NET));

    const execRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/split-executions/${executionId}`,
      headers: auth(user.accessToken),
    });
    const execution = execRes.json().data;
    expect(execution.totalAmount).toBe(NET);
    expect(execution.savingsAmount).toBe(5_990_000); // 10% of net credited amount
    expect(execution.reservedAmount).toBe(10_000_000);
    expect(execution.retainedAmount).toBe(43_910_000); // 59,900,000 - 5,990,000 - 10,000,000

    // Salary received is posted gross, with the fee clearing leg and settlement entry.
    const journals = await ctx.prisma.journalEntry.findMany({
      include: { postings: { include: { ledgerAccount: true } } },
    });
    expect(journals).toHaveLength(4);
    expect(journals.filter((j) => j.type === 'SALARY_RECEIVED')).toHaveLength(1);
    expect(journals.filter((j) => j.type === 'PROVIDER_FEE')).toHaveLength(1);
    expect(journals.filter((j) => j.type === 'WALLET_ALLOCATION')).toHaveLength(1);
    expect(journals.filter((j) => j.type === 'BENEFICIARY_TRANSFER_INITIATED')).toHaveLength(1);

    const received = journals.find((j) => j.type === 'SALARY_RECEIVED')!;
    const receivedByCode = Object.fromEntries(
      received.postings.map((p) => [p.ledgerAccount.code, { direction: p.direction, amount: p.amount }]),
    );
    expect(receivedByCode['SYSTEM:PROVIDER_FLOAT']).toEqual({ direction: 'DEBIT', amount: BigInt(GROSS) });
    expect(receivedByCode[`USER:${user.id}:RETAINED`]).toEqual({ direction: 'CREDIT', amount: BigInt(NET) });
    expect(receivedByCode['SYSTEM:PROVIDER_FEE_CLEARING']).toEqual({ direction: 'CREDIT', amount: BigInt(FEE) });

    const feeJournal = journals.find((j) => j.type === 'PROVIDER_FEE')!;
    const feeByCode = Object.fromEntries(
      feeJournal.postings.map((p) => [p.ledgerAccount.code, { direction: p.direction, amount: p.amount }]),
    );
    expect(feeByCode['SYSTEM:PROVIDER_FEE_CLEARING']).toEqual({ direction: 'DEBIT', amount: BigInt(FEE) });
    expect(feeByCode['SYSTEM:PROVIDER_FLOAT']).toEqual({ direction: 'CREDIT', amount: BigInt(FEE) });

    await assertBalancedLedger();
    const accounts = await ctx.prisma.ledgerAccount.findMany();
    const balances = new Map<string, bigint>();
    for (const acc of accounts) {
      const postings = await ctx.prisma.ledgerPosting.findMany({ where: { ledgerAccountId: acc.id } });
      const net = postings.reduce((s, p) => {
        const signed = p.direction === 'DEBIT' ? p.amount : -p.amount;
        return acc.type === 'ASSET' ? s + signed : s - signed;
      }, 0n);
      balances.set(acc.code, net);
    }
    expect(balances.get('SYSTEM:PROVIDER_FEE_CLEARING')).toBe(0n);
    expect(balances.get('SYSTEM:PROVIDER_FLOAT')).toBe(BigInt(NET));

    const userBalances = await getBalances(user);
    expect(userBalances.walletTotalKobo).toBe(5_990_000);
    expect(userBalances.pendingTransfersKobo).toBe(10_000_000);
    expect(userBalances.retainedKobo).toBe(43_910_000);
    expect(userBalances.totalKobo).toBe(NET);
  });

  it('credits the whole amountPaid when the sender (organization) bears the fee', async () => {
    const { user, account } = await setupSalary();
    const GROSS = 60_000_000;
    const FEE = 100_000;
    ctx.pay.addIncomingPayment({
      reference: 'sal_fee_sender',
      walletId: account.providerWalletId,
      amountKobo: GROSS,
      feeKobo: FEE,
      feePaidBy: 'Organization',
    });

    const res = await sendHePaidWebhook(walletCreditedEvent('evt_fee_sender', account, 'sal_fee_sender', GROSS));
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('PROCESSED');
    const salaryEventId = res.json().data.salaryEventId as string;
    const salaryEvent = await ctx.prisma.salaryEvent.findUniqueOrThrow({ where: { id: salaryEventId } });
    expect(salaryEvent.fee).toBe(BigInt(FEE));
    expect(salaryEvent.feePaidBy).toBe('ORGANIZATION');
    expect(salaryEvent.creditedAmount).toBe(BigInt(GROSS));

    const execution = await ctx.prisma.splitExecution.findUniqueOrThrow({
      where: { salaryEventId },
    });
    expect(execution.totalAmount).toBe(BigInt(GROSS));
    expect(execution.savingsAmount).toBe(6_000_000n);
    expect(execution.reservedAmount).toBe(10_000_000n);
    expect(execution.retainedAmount).toBe(44_000_000n);

    const journals = await ctx.prisma.journalEntry.findMany();
    // The organization pays the fee from its own HePaid balance; no user funds
    // are deducted and no provider fee journal touches the user's ledger.
    expect(journals.filter((j) => j.type === 'PROVIDER_FEE')).toHaveLength(0);
    expect(journals).toHaveLength(3);
    await assertBalancedLedger();

    const ledger = await ctx.prisma.ledgerAccount.findFirstOrThrow({
      where: { code: 'SYSTEM:PROVIDER_FLOAT' },
    });
    const postings = await ctx.prisma.ledgerPosting.findMany({ where: { ledgerAccountId: ledger.id } });
    const floatBalance = postings.reduce(
      (s, p) => s + (p.direction === 'DEBIT' ? p.amount : -p.amount),
      0n,
    );
    expect(floatBalance).toBe(BigInt(GROSS));

    const balances = await getBalances(user);
    expect(balances.totalKobo).toBe(GROSS);
  });

  it('handles a zero fee without creating a fee journal', async () => {
    const { user, account } = await setupSalary();
    const GROSS = 60_000_000;
    ctx.pay.addIncomingPayment({
      reference: 'sal_fee_zero',
      walletId: account.providerWalletId,
      amountKobo: GROSS,
      feeKobo: 0,
    });

    const res = await sendHePaidWebhook(walletCreditedEvent('evt_fee_zero', account, 'sal_fee_zero', GROSS));
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('PROCESSED');
    const salaryEvent = await ctx.prisma.salaryEvent.findFirstOrThrow({
      where: { providerReference: 'sal_fee_zero' },
    });
    expect(salaryEvent.fee).toBe(0n);
    expect(salaryEvent.feePaidBy).toBeNull();
    expect(salaryEvent.creditedAmount).toBe(BigInt(GROSS));
    expect(await ctx.prisma.journalEntry.count({ where: { type: 'PROVIDER_FEE' } })).toBe(0);
    expect(await ctx.prisma.journalEntry.count()).toBe(3);
    await assertBalancedLedger();
    const balances = await getBalances(user);
    expect(balances.totalKobo).toBe(GROSS);
  });

  it('fails permanently when provider fee information is missing or malformed', async () => {
    const { user, account } = await setupSalary();
    ctx.pay.addIncomingPayment({
      reference: 'sal_fee_malformed',
      walletId: account.providerWalletId,
      amountKobo: 60_000_000,
    });
    ctx.pay.verifyError = new ProviderApiError(
      'hepaid',
      'invalid_provider_payload',
      'HePaid transaction has a non-zero fee but feePaidBy is missing.',
      undefined,
      true,
    );

    const res = await sendHePaidWebhook(
      walletCreditedEvent('evt_fee_malformed', account, 'sal_fee_malformed', 60_000_000),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('FAILED');
    expect(res.json().data.note).toContain('feePaidBy');

    const webhook = await ctx.prisma.webhookEvent.findUniqueOrThrow({
      where: { provider_eventId: { provider: 'hepaid', eventId: 'evt_fee_malformed' } },
    });
    expect(webhook.status).toBe('FAILED');
    expect(webhook.error).toContain('feePaidBy');
    // No funds recognised, no salary event, no ledger entries.
    expect(await ctx.prisma.salaryEvent.count()).toBe(0);
    expect(await ctx.prisma.journalEntry.count()).toBe(0);
    expect(await ctx.prisma.transfer.count()).toBe(0);
    const balances = await getBalances(user);
    expect(balances.totalKobo).toBe(0);
  });

  it('refuses a split whose fixed allocations fit the gross amount but exceed the net credited amount', async () => {
    // 59,950,000 fits the gross 60,000,000 but exceeds the 59,900,000 actually credited.
    const { user, account } = await setupSalary(59_950_000);
    const GROSS = 60_000_000;
    const FEE = 100_000;
    ctx.pay.addIncomingPayment({
      reference: 'sal_fee_insufficient',
      walletId: account.providerWalletId,
      amountKobo: GROSS,
      feeKobo: FEE,
      feePaidBy: 'Recipient',
    });

    const res = await sendHePaidWebhook(
      walletCreditedEvent('evt_fee_insufficient', account, 'sal_fee_insufficient', GROSS),
    );
    expect(res.statusCode).toBe(200);
    const body = res.json().data;
    expect(body.status).toBe('PROCESSED');
    expect(body.executionId).toBeUndefined();
    expect(body.note).toContain('Fixed allocations exceed');

    const salaryEvent = await ctx.prisma.salaryEvent.findFirstOrThrow({
      where: { providerReference: 'sal_fee_insufficient' },
    });
    expect(salaryEvent.status).toBe('VERIFIED');
    expect(salaryEvent.creditedAmount).toBe(59_900_000n);
    expect(salaryEvent.failureReason).toContain('Fixed allocations exceed');
    expect(await ctx.prisma.splitExecution.count()).toBe(0);
    expect(await ctx.prisma.journalEntry.count()).toBe(0);
    expect(await ctx.prisma.transfer.count()).toBe(0);
    expect(ctx.pay.transferCalls).toBe(0);

    const execute = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/salary-events/${salaryEvent.id}/execute`,
      headers: auth(user.accessToken),
    });
    expect(execute.statusCode).toBe(422);
    expect(execute.json().error.code).toBe('ALLOCATIONS_EXCEED_FUNDS');
    const balances = await getBalances(user);
    expect(balances.totalKobo).toBe(0);
  });
});
