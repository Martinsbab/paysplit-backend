import crypto from 'node:crypto';
import type { AppConfig } from '../../src/config/env.js';
import { HePaidAdapter } from '../../src/providers/payment/hepaid.adapter.js';
import {
  ProviderApiError,
  type CollectionAccountResult,
  type CreateCollectionAccountInput,
  type CreateTransferInput,
  type IncomingPayment,
  type PaymentProvider,
  type PaymentTransferResult,
  type ProviderTransferStatus,
  type ResolvedBankAccount,
  type WalletEntry,
  type WalletCreditResult,
  type CreditWalletInput,
} from '../../src/providers/payment/types.js';
import {
  KycProviderError,
  type KycCheckResult,
  type KycProvider,
  type LivenessInput,
  type VerifyBvnInput,
  type VerifyNinInput,
} from '../../src/providers/kyc/types.js';

export type TransferBehavior = 'pending' | 'succeed' | 'fail' | 'definitive_error' | 'ambiguous_error';

/**
 * In-memory HePaid double for tests. Signature verification uses the real
 * HePaidAdapter implementation.
 */
export class FakePaymentProvider implements PaymentProvider {
  readonly name = 'hepaid';
  readonly configured = true;
  readonly testMode = true;
  entries = new Map<string, WalletEntry[]>();
  credits = new Map<string, WalletCreditResult>();
  creditCalls = 0;
  creditError: Error | null = null;

  wallets = new Map<string, { walletId: string; accounts: { bankCode: string; bankName: string; accountNumber: string; accountName: string }[] }>();
  incoming = new Map<string, IncomingPayment>();
  transfers = new Map<string, PaymentTransferResult & { amount?: bigint; failureReason?: string }>();
  transferBehavior: TransferBehavior = 'pending';
  verifyError: Error | null = null;
  resolveCalls = 0;
  transferCalls = 0;
  private readonly signatureVerifier: HePaidAdapter;
  private readonly runId = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
  private seq = 0;

  constructor(private readonly config: AppConfig) {
    this.signatureVerifier = new HePaidAdapter(config);
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    // Include a per-instance run id so repeated demo/test runs never reuse
    // provider ids that are already present in a persistent database.
    return `${prefix}_${this.runId}_${this.seq.toString().padStart(6, '0')}`;
  }

  async createCollectionAccount(input: CreateCollectionAccountInput): Promise<CollectionAccountResult> {
    const walletId = this.nextId('hpwallet');
    const accounts = [
      {
        bankCode: '035',
        bankName: 'Wema Bank',
        accountNumber: `9${(100000000 + this.seq).toString().slice(0, 9)}`,
        accountName: input.accountName ?? input.customer.name,
      },
    ];
    this.wallets.set(input.reference, { walletId, accounts });
    return {
      providerWalletId: walletId,
      reference: input.reference,
      status: 'ACTIVE',
      accountName: input.accountName ?? input.customer.name,
      accounts,
    };
  }

  async verifyIncomingPayment(reference: string): Promise<IncomingPayment> {
    if (this.verifyError) throw this.verifyError;
    const payment = this.incoming.get(reference);
    if (!payment) {
      return {
        found: false,
        reference,
        status: 'NotFound',
        amount: 0n,
        amountPaid: 0n,
        fee: 0n,
        feePaidBy: null,
        creditedAmount: 0n,
        currency: 'NGN',
      };
    }
    return payment;
  }

  async resolveBankAccount(bankCode: string, accountNumber: string): Promise<ResolvedBankAccount> {
    this.resolveCalls += 1;
    if (accountNumber === '0000000000') {
      throw new ProviderApiError('hepaid', 'account_not_found', 'Account not found.', 404, true);
    }
    return { accountName: `RESOLVED ${accountNumber}`, accountNumber, bankCode };
  }

  async listBanks(): Promise<{ code: string; name: string }[]> {
    return [{ code: '058', name: 'GTBank' }];
  }

  async createTransfer(input: CreateTransferInput): Promise<PaymentTransferResult> {
    this.transferCalls += 1;
    // Idempotency-Key semantics: a retried request returns the stored response.
    const existing = this.transfers.get(input.reference);
    if (existing) return existing;
    if (this.transferBehavior === 'ambiguous_error') {
      throw new ProviderApiError('hepaid', 'network_error', 'Simulated network timeout.', undefined, false);
    }
    if (this.transferBehavior === 'definitive_error') {
      throw new ProviderApiError('hepaid', 'insufficient_balance', 'Insufficient balance.', 422, true);
    }
    const id = this.nextId('hptransfer');
    let status: ProviderTransferStatus = 'PENDING';
    if (this.transferBehavior === 'succeed') status = 'SUCCEEDED';
    if (this.transferBehavior === 'fail') status = 'FAILED';
    const record: PaymentTransferResult & { amount?: bigint; failureReason?: string } = {
      providerTransferId: id,
      reference: input.reference,
      status,
      fee: 0n,
      amount: input.amount,
      ...(status === 'FAILED' ? { failureReason: 'Simulated bank rejection.' } : {}),
    };
    this.transfers.set(input.reference, record);
    return record;
  }

  async getTransfer(reference: string): Promise<PaymentTransferResult> {
    const record = this.transfers.get(reference);
    if (!record) {
      throw new ProviderApiError('hepaid', 'not_found', 'Transfer not found.', 404, true);
    }
    return record;
  }

  setTransferStatus(reference: string, status: ProviderTransferStatus, failureReason?: string) {
    const existing = this.transfers.get(reference);
    if (!existing) throw new Error(`Unknown fake transfer ${reference}`);
    existing.status = status;
    if (failureReason) existing.failureReason = failureReason;
  }

  async listWalletEntries(walletReference: string): Promise<WalletEntry[]> {
    if (!this.wallets.has(walletReference)) {
      throw new ProviderApiError('hepaid', 'not_found', 'Wallet not found.', 404, true);
    }
    return [...(this.entries.get(walletReference) ?? [])].reverse();
  }

  async getWalletCredit(reference: string): Promise<WalletCreditResult | null> {
    return this.credits.get(reference) ?? null;
  }

  async creditWallet(input: CreditWalletInput): Promise<WalletCreditResult> {
    this.creditCalls += 1;
    if (this.creditError) throw this.creditError;
    const existing = this.credits.get(input.reference);
    if (existing) {
      throw new ProviderApiError('hepaid', 'duplicate_reference', 'Duplicate reference.', 409, true);
    }
    if (!this.wallets.has(input.walletReference)) {
      throw new ProviderApiError('hepaid', 'wallet_not_found', 'Wallet not found.', 422, true);
    }
    const credit: WalletCreditResult = {
      id: this.nextId('hpcredit'),
      reference: input.reference,
      walletReference: input.walletReference,
      sourceWalletReference: input.sourceWalletReference,
      amount: input.amount,
      currency: input.currency,
      createdAt: new Date().toISOString(),
    };
    this.credits.set(input.reference, credit);
    this.pushEntry(input.walletReference, {
      id: this.nextId('hpentry'),
      type: 'Credit',
      status: 'Succeeded',
      amount: input.amount,
      fee: 0n,
      reference: input.reference,
      createdAt: credit.createdAt,
    });
    if (input.sourceWalletReference) {
      this.pushEntry(input.sourceWalletReference, {
        id: this.nextId('hpentry'),
        type: 'WalletCredit',
        status: 'Succeeded',
        amount: -input.amount,
        fee: 0n,
        reference: input.reference,
        createdAt: credit.createdAt,
      });
    }
    return credit;
  }

  private pushEntry(walletReference: string, entry: WalletEntry) {
    const list = this.entries.get(walletReference) ?? [];
    list.push(entry);
    this.entries.set(walletReference, list);
  }

  /** Simulate a bank transfer into a collection wallet that shows on its statement (no webhook). */
  addTopUpEntry(walletReference: string, input: { reference: string; amountKobo: number; senderName?: string }) {
    const wallet = this.wallets.get(walletReference);
    if (!wallet) throw new Error(`Unknown fake wallet ${walletReference}`);
    this.addIncomingPayment({
      reference: input.reference,
      walletId: wallet.walletId,
      amountKobo: input.amountKobo,
      senderName: input.senderName,
    });
    this.pushEntry(walletReference, {
      id: this.nextId('hpentry'),
      type: 'TopUp',
      status: 'Succeeded',
      amount: BigInt(input.amountKobo),
      fee: 0n,
      reference: input.reference,
      createdAt: new Date().toISOString(),
    });
  }

  verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean {
    return this.signatureVerifier.verifyWebhookSignature(rawBody, signatureHeader);
  }

  /** Add a succeeded incoming payment into a collection wallet. */
  addIncomingPayment(input: {
    reference: string;
    walletId: string;
    amountKobo: number;
    senderName?: string;
    status?: string;
    amountPaidKobo?: number;
    feeKobo?: number;
    feePaidBy?: 'Recipient' | 'Organization' | null;
  }) {
    const amount = BigInt(input.amountKobo);
    const amountPaid = BigInt(input.amountPaidKobo ?? input.amountKobo);
    const fee = BigInt(input.feeKobo ?? 0);
    const rawFeePaidBy = input.feePaidBy === undefined ? null : input.feePaidBy;
    const feePaidBy =
      rawFeePaidBy === 'Recipient'
        ? ('RECIPIENT' as const)
        : rawFeePaidBy === 'Organization'
          ? ('ORGANIZATION' as const)
          : null;
    let creditedAmount = 0n;
    if ((input.status ?? 'Succeeded') === 'Succeeded') {
      if (fee === 0n) creditedAmount = amountPaid;
      else if (feePaidBy === 'RECIPIENT') creditedAmount = amountPaid - fee;
      else if (feePaidBy === 'ORGANIZATION') creditedAmount = amountPaid;
    }
    this.incoming.set(input.reference, {
      found: true,
      reference: input.reference,
      providerTransactionId: this.nextId('hptx'),
      status: input.status ?? 'Succeeded',
      amount,
      amountPaid,
      fee,
      feePaidBy,
      creditedAmount,
      currency: 'NGN',
      walletId: input.walletId,
      sender: {
        accountName: input.senderName ?? 'ACME EMPLOYER LTD',
        accountNumber: '0123456789',
        bankCode: '058',
      },
    });
  }
}

export class FakeKycProvider implements KycProvider {
  readonly name = 'dojah';
  configured = true;
  shouldThrow = false;

  async verifyBvn(input: VerifyBvnInput): Promise<KycCheckResult> {
    if (this.shouldThrow) throw new KycProviderError('dojah', 'insufficient_balance', 'Simulated provider outage.', 402);
    if (input.bvn === '22222222222') {
      return { status: 'VERIFIED', verified: true, providerReference: 'dojah_bvn_ok', message: 'Verified' };
    }
    return { status: 'REQUIRES_REVIEW', verified: false, providerReference: 'dojah_bvn_review', message: 'Name mismatch' };
  }

  async verifyNin(input: VerifyNinInput): Promise<KycCheckResult> {
    if (this.shouldThrow) throw new KycProviderError('dojah', 'insufficient_balance', 'Simulated provider outage.', 402);
    if (input.nin === '11111111111') {
      return { status: 'VERIFIED', verified: true, providerReference: 'dojah_nin_ok', message: 'Verified' };
    }
    return { status: 'REJECTED', verified: false, providerReference: 'dojah_nin_bad', message: 'Record not found' };
  }

  async liveness(input: LivenessInput): Promise<KycCheckResult> {
    if (this.shouldThrow) throw new KycProviderError('dojah', 'insufficient_balance', 'Simulated provider outage.', 402);
    if (input.imageBase64.includes('live')) {
      return { status: 'VERIFIED', verified: true, providerReference: 'dojah_live_ok', message: 'Live person' };
    }
    return { status: 'REJECTED', verified: false, providerReference: 'dojah_live_bad', message: 'Not live' };
  }
}

export function signHePaidWebhook(secret: string, rawBody: string, timestamp = Math.floor(Date.now() / 1000)): string {
  const sig = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}
