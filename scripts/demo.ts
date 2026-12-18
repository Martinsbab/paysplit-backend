/**
 * Offline end-to-end demo of PaySplit using an in-memory HePaid/Dojah double.
 * The real HePaid signature verification code is used for webhooks.
 *
 * Prerequisites: PostgreSQL running (see README quick start) with migrations applied.
 * Usage: DATABASE_URL=postgresql://paysplit:paysplit@localhost:5433/paysplit?schema=public npm run demo
 */
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from '../src/app.js';
import type { AppConfig } from '../src/config/env.js';
import { createPrismaClient } from '../src/lib/prisma.js';
import { FakeKycProvider, FakePaymentProvider, signHePaidWebhook } from '../tests/helpers/fakes.js';

const WEBHOOK_SECRET = 'whsec_demo_secret';
const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://paysplit:paysplit@localhost:5433/paysplit?schema=public';

const config: Partial<AppConfig> = {
  nodeEnv: 'development',
  publicApiUrl: 'http://localhost:3000',
  databaseUrl: DATABASE_URL,
  jwtSecret: 'demo-jwt-secret-that-is-long-enough-123456',
  hashPepper: 'demo-hash-pepper-long-enough',
  corsOrigins: ['*'],
  paymentProvider: 'hepaid',
  hepaidBaseUrl: 'https://hepaid.test',
  hepaidSecretKey: '',
  hepaidWebhookSecret: WEBHOOK_SECRET,
  kycProvider: 'dojah',
  dojahBaseUrl: 'https://dojah.test',
  dojahAppId: 'demo',
  dojahSecretKey: 'demo',
  dojahWebhookSecret: 'dojah_demo_secret',
  emailDriver: 'none',
  rateLimitEnabled: false,
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`DEMO ASSERTION FAILED: ${message}`);
}

async function main() {
  const prisma: PrismaClient = createPrismaClient(DATABASE_URL);
  const pay = new FakePaymentProvider(config as AppConfig);
  const kyc = new FakeKycProvider();
  const app: FastifyInstance = await buildApp({
    config,
    prisma,
    paymentProvider: pay,
    kycProvider: kyc,
    logger: false,
  });
  await app.ready();

  const step = (n: number, text: string) => console.log(`\n[${n}] ${text}`);
  const post = (url: string, payload: unknown, token?: string, extraHeaders: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url,
      payload: payload as any,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
    });
  const get = (url: string, token: string) =>
    app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

  const runId = `${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const email = `demo_${runId}@example.com`;
  step(1, 'Register user and verify email');
  const reg = await post('/api/v1/auth/register', {
    email,
    password: 'Password123',
    firstName: 'Ada',
    lastName: 'Obi',
    phone: '+2348012345678',
  });
  assert(reg.statusCode === 201, `register ${reg.body}`);
  const regData = reg.json().data;
  const token = regData.tokens.accessToken as string;
  const verify = await post('/api/v1/auth/verify-email', { token: regData.devVerificationToken });
  assert(verify.statusCode === 200, 'verify email');
  console.log(`   user ${regData.user.id} registered; email verified; access token issued`);

  step(2, 'KYC: NIN lookup + liveness (Dojah double)');
  const nin = await post('/api/v1/kyc/nin', { nin: '11111111111' }, token);
  assert(nin.statusCode === 200 && nin.json().data.kycStatus === 'PENDING', `NIN ${nin.body}`);
  const live = await post('/api/v1/kyc/liveness', { imageBase64: `data:image/jpeg;base64,${'live-selfie-'.repeat(20)}` }, token);
  assert(live.statusCode === 200 && live.json().data.kycStatus === 'VERIFIED', `liveness ${live.body}`);
  console.log(`   KYC status: ${live.json().data.kycStatus}`);

  step(3, 'Create dedicated collection account (HePaid wallet with funding account)');
  const acc = await post('/api/v1/collection-accounts', {}, token);
  assert(acc.statusCode === 201, `collection account ${acc.body}`);
  const account = acc.json().data;
  console.log(`   reference ${account.providerReference}, account number ${account.accounts[0].accountNumber} (${account.accounts[0].bankName})`);

  step(4, 'Create wallets');
  const walletA = (await post('/api/v1/wallets', { name: 'Destination A', type: 'SAVINGS' }, token)).json().data;
  const savings = (await post('/api/v1/wallets', { name: 'Savings', type: 'SAVINGS' }, token)).json().data;
  console.log(`   Destination A ${walletA.id}, Savings ${savings.id}`);

  step(5, 'Create beneficiaries (bank account validation via provider)');
  const mother = (await post('/api/v1/beneficiaries', { name: 'Mother', bankCode: '058', bankName: 'GTBank', accountNumber: '0123456789' }, token)).json().data;
  const brother = (await post('/api/v1/beneficiaries', { name: 'Brother', bankCode: '058', bankName: 'GTBank', accountNumber: '0987654321' }, token)).json().data;
  assert(mother.validationStatus === 'VALIDATED' && brother.validationStatus === 'VALIDATED', 'beneficiaries validated');
  console.log(`   Mother ${mother.validationStatus} (${mother.resolvedAccountName}); Brother ${brother.validationStatus}`);

  step(6, 'Configure split rule for a 600,000 NGN salary');
  const ruleRes = await post(
    '/api/v1/split-rules',
    {
      name: 'Main salary split',
      items: [
        { type: 'PERCENTAGE', value: 1000, targetType: 'WALLET', walletId: walletA.id, priority: 1 },
        { type: 'FIXED', value: 10_000_000, targetType: 'BENEFICIARY', beneficiaryId: mother.id, priority: 2 },
        { type: 'FIXED', value: 5_000_000, targetType: 'BENEFICIARY', beneficiaryId: brother.id, priority: 3 },
        { type: 'FIXED', value: 20_000_000, targetType: 'WALLET', walletId: savings.id, priority: 4 },
      ],
    },
    token,
  );
  assert(ruleRes.statusCode === 201, `rule ${ruleRes.body}`);
  const rule = ruleRes.json().data;

  step(7, 'Preview allocations');
  const preview = (await post(`/api/v1/split-rules/${rule.id}/preview`, { amountKobo: 60_000_000 }, token)).json().data;
  console.log(
    `   allocations: ${preview.allocations.map((a: any) => `${a.targetName}=${a.amountKobo}`).join(', ')}; retained=${preview.retainedKobo}`,
  );
  assert(preview.totalAllocatedKobo === 41_000_000 && preview.retainedKobo === 19_000_000, 'preview amounts');

  step(8, 'Salary arrives in collection account -> signed HePaid wallet.credited webhook');
  pay.addIncomingPayment({
    reference: `sal_${runId}`,
    walletId: account.providerWalletId,
    amountKobo: 60_000_000,
    senderName: 'ACME EMPLOYER LTD',
  });
  const paymentRef = [...pay.incoming.keys()][0];
  const event = {
    id: `evt_${runId}`,
    type: 'wallet.credited',
    createdAt: new Date().toISOString(),
    mode: 'Test',
    data: {
      transaction: {
        id: `hptx_${runId}`,
        reference: paymentRef,
        status: 'Succeeded',
        amount: 60_000_000,
        amountPaid: 60_000_000,
        currency: 'NGN',
        walletId: account.providerWalletId,
      },
      wallet: { id: account.providerWalletId, reference: account.providerReference, status: 'Active' },
    },
  };
  const raw = JSON.stringify(event);
  const hook = await app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/hepaid',
    headers: { 'content-type': 'application/json', 'hepaid-signature': signHePaidWebhook(WEBHOOK_SECRET, raw) },
    payload: raw,
  });
  assert(hook.statusCode === 200 && hook.json().data.status === 'PROCESSED', `webhook ${hook.body}`);
  const { salaryEventId, executionId } = hook.json().data;
  console.log(`   webhook verified; salary event ${salaryEventId}; execution ${executionId}`);

  step(9, 'Inspect automatic split');
  let execution = (await get(`/api/v1/split-executions/${executionId}`, token)).json().data;
  console.log(`   status=${execution.status} total=${execution.totalAmount} savings=${execution.savingsAmount} beneficiary=${execution.beneficiaryAmount} reserved=${execution.reservedAmount} retained=${execution.retainedAmount}`);
  console.log(`   allocations: ${execution.allocations.map((a: any) => `${a.targetName}:${a.amount}:${a.status}`).join(', ')}`);
  console.log(`   transfers: ${execution.transfers.map((t: any) => `${t.recipientAccountName}:${t.amount}:${t.status}`).join(', ')}`);
  assert(execution.status === 'PROCESSING', 'execution processing while transfers pending');
  assert(execution.savingsAmount === 26_000_000 && execution.retainedAmount === 19_000_000 && execution.reservedAmount === 15_000_000, 'initial split totals');
  assert(execution.transfers.every((t: any) => t.status === 'PENDING'), 'transfers pending');

  step(10, 'Duplicate webhook and duplicate manual execution are ignored');
  const dup = await app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/hepaid',
    headers: { 'content-type': 'application/json', 'hepaid-signature': signHePaidWebhook(WEBHOOK_SECRET, raw) },
    payload: raw,
  });
  assert(dup.json().data.duplicate === true, 'duplicate webhook ignored');
  const again = await post(`/api/v1/salary-events/${salaryEventId}/execute`, {}, token, { 'idempotency-key': 'demo-1' });
  assert(again.statusCode === 200 && again.json().data.alreadyProcessed === true, 'duplicate execution ignored');
  const transfersAfterDup = (await get('/api/v1/transfers', token)).json().data.items;
  assert(transfersAfterDup.length === 2 && pay.transferCalls === 2, 'no duplicate transfers');
  console.log('   duplicate webhook: ignored; duplicate execute: alreadyProcessed=true; transfers still 2');

  step(11, 'Mother transfer confirmed (transfer.succeeded webhook)');
  const motherTransfer = execution.transfers.find((t: any) => t.recipientAccountName === 'RESOLVED 0123456789');
  pay.setTransferStatus(motherTransfer.providerReference, 'SUCCEEDED');
  const okEvent = JSON.stringify({
    id: `evt_ok_${runId}`,
    type: 'transfer.succeeded',
    createdAt: new Date().toISOString(),
    mode: 'Test',
    data: { id: motherTransfer.providerTransferId, reference: motherTransfer.providerReference, status: 'Succeeded' },
  });
  const okHook = await app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/hepaid',
    headers: { 'content-type': 'application/json', 'hepaid-signature': signHePaidWebhook(WEBHOOK_SECRET, okEvent) },
    payload: okEvent,
  });
  assert(okHook.json().data.status === 'PROCESSED', 'transfer success webhook');
  console.log('   Mother transfer SUCCEEDED');

  step(12, 'Brother transfer fails (transfer.failed webhook) -> funds returned to retained');
  const brotherTransfer = execution.transfers.find((t: any) => t.recipientAccountName === 'RESOLVED 0987654321');
  pay.setTransferStatus(brotherTransfer.providerReference, 'FAILED', 'Bank rejected the account');
  const failEvent = JSON.stringify({
    id: `evt_fail_${runId}`,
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
  const failHook = await app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/hepaid',
    headers: { 'content-type': 'application/json', 'hepaid-signature': signHePaidWebhook(WEBHOOK_SECRET, failEvent) },
    payload: failEvent,
  });
  assert(failHook.json().data.status === 'PROCESSED', 'transfer failed webhook');
  execution = (await get(`/api/v1/split-executions/${executionId}`, token)).json().data;
  console.log(`   execution status=${execution.status} savings=${execution.savingsAmount} beneficiary=${execution.beneficiaryAmount} reserved=${execution.reservedAmount} failed=${execution.failedAmount} retained=${execution.retainedAmount}`);
  assert(execution.status === 'COMPLETED_WITH_FAILURES', 'execution completed with failures');
  assert(execution.retainedAmount === 24_000_000 && execution.failedAmount === 5_000_000, 'failed funds returned to retained');
  assert(
    execution.savingsAmount + execution.beneficiaryAmount + execution.reservedAmount + execution.retainedAmount ===
      execution.totalAmount,
    'execution invariant holds',
  );

  step(13, 'Balances, ledger and dashboard');
  const balances = (await get('/api/v1/balances', token)).json().data;
  const statement = (await get('/api/v1/statements', token)).json().data;
  const summary = (await get('/api/v1/dashboard/summary', token)).json().data;
  console.log(`   balances: retained=${balances.retainedKobo} wallets=${balances.walletTotalKobo} pending=${balances.pendingTransfersKobo} total=${balances.totalKobo}`);
  assert(balances.retainedKobo === 24_000_000 && balances.walletTotalKobo === 26_000_000 && balances.pendingTransfersKobo === 0 && balances.totalKobo === 50_000_000, 'final balances');
  assert(statement.closingBalanceKobo === 50_000_000, 'statement closing balance');
  const postings = await prisma.ledgerPosting.findMany({ where: { journalEntry: { userId: regData.user.id } } });
  const debits = postings.filter((p) => p.direction === 'DEBIT').reduce((s, p) => s + p.amount, 0n);
  const credits = postings.filter((p) => p.direction === 'CREDIT').reduce((s, p) => s + p.amount, 0n);
  assert(debits === credits, 'ledger balanced');
  console.log(`   ledger debits=${debits} credits=${credits} (balanced); dashboard lastExecution=${summary.lastExecution.status}`);
  for (const w of balances.wallets) {
    const b = (await get(`/api/v1/wallets/${w.walletId}/balance`, token)).json().data;
    assert(b.reconciled === true, `wallet ${w.name} reconciled`);
  }

  step(14, 'Transaction history');
  const tx = (await get('/api/v1/transactions', token)).json().data;
  console.log(`   ${tx.items.length} journal entries:`);
  for (const j of tx.items.slice().reverse()) {
    console.log(`     - ${j.type}: ${j.description}`);
  }
  const emails = await prisma.emailLog.groupBy({ by: ['template'], where: { userId: regData.user.id }, _count: { _all: true } });
  console.log(`   notifications recorded: ${emails.map((e) => `${e.template} x${e._count._all}`).join(', ')}`);

  console.log('\nDEMO COMPLETE — all assertions passed.');
  await app.close();
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error(err);
  process.exit(1);
});
