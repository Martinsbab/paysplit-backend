import crypto from 'node:crypto';
import type { AppConfig } from '../../config/env.js';
import {
  HePaidPayloadError,
  computeHePaidCreditedAmount,
  parseHePaidFeePaidBy,
  parseHePaidMinorUnits,
} from './hepaid-fee.js';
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
} from './types.js';

interface HePaidEnvelope<T> {
  success: boolean;
  data: T | null;
  error: { code: string; message: string; details?: unknown } | null;
}

const TRANSFER_STATUS: Record<string, ProviderTransferStatus> = {
  Pending: 'PENDING',
  Processing: 'PROCESSING',
  Succeeded: 'SUCCEEDED',
  Failed: 'FAILED',
  Reversed: 'REVERSED',
};

const DEFINITIVE_HTTP = new Set([400, 401, 403, 404, 409, 422]);

export class HePaidAdapter implements PaymentProvider {
  readonly name = 'hepaid';
  private readonly config: AppConfig;
  private readonly timeoutMs: number;

  constructor(config: AppConfig, timeoutMs = 15_000) {
    this.config = config;
    this.timeoutMs = timeoutMs;
  }

  get configured(): boolean {
    return this.config.hepaidSecretKey.length > 0;
  }

  get testMode(): boolean {
    return this.config.hepaidSecretKey.startsWith('hp_test_');
  }

  private async request<T>(
    method: string,
    path: string,
    options: { body?: unknown; idempotencyKey?: string; query?: Record<string, string> } = {},
  ): Promise<T> {
    if (!this.configured) {
      throw new ProviderApiError('hepaid', 'not_configured', 'HePaid secret key is not configured.', 503, false);
    }
    const url = new URL(`${this.config.hepaidBaseUrl}${path}`);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      url.searchParams.set(k, v);
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.hepaidSecretKey}`,
      Accept: 'application/json',
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new ProviderApiError(
        'hepaid',
        'network_error',
        `HePaid request failed: ${(err as Error).message}`,
        undefined,
        false,
      );
    }

    let payload: HePaidEnvelope<T> | null = null;
    try {
      payload = (await res.json()) as HePaidEnvelope<T>;
    } catch {
      // Non-JSON response; handled below.
    }

    if (!res.ok || !payload?.success || payload.data === null || payload.data === undefined) {
      const code = payload?.error?.code ?? `http_${res.status}`;
      const message = payload?.error?.message ?? `HePaid returned HTTP ${res.status}.`;
      throw new ProviderApiError(
        'hepaid',
        code,
        message,
        res.status,
        DEFINITIVE_HTTP.has(res.status) || code === 'insufficient_balance',
      );
    }
    return payload.data;
  }

  async createCollectionAccount(input: CreateCollectionAccountInput): Promise<CollectionAccountResult> {
    // HePaid wallets reserve a dedicated funding account (account numbers) for a customer.
    const body: Record<string, unknown> = {
      reference: input.reference,
      customer: input.customer,
      currency: 'NGN',
    };
    if (input.accountName) body.accountName = input.accountName;
    if (input.identity) {
      body.identity = {
        type: input.identity.type === 'BVN' ? 'Bvn' : 'Nin',
        number: input.identity.number,
      };
    }
    if (input.metadata) body.metadata = input.metadata;

    interface WalletDto {
      id: string;
      reference: string;
      status: string;
      failureReason?: string | null;
      fundingAccount?: {
        accountName?: string;
        accounts?: { bankCode: string; bankName: string; accountNumber: string; accountName: string }[];
      };
    }
    const data = await this.request<WalletDto>('POST', '/v1/wallets', {
      body,
      idempotencyKey: `create-wallet-${input.reference}`,
    });
    const accounts = (data.fundingAccount?.accounts ?? []).map((a) => ({
      bankCode: a.bankCode,
      bankName: a.bankName,
      accountNumber: a.accountNumber,
      accountName: a.accountName,
    }));
    const status =
      data.status === 'Active' ? 'ACTIVE' : data.status === 'Failed' ? 'FAILED' : 'PENDING';
    return {
      providerWalletId: data.id,
      reference: data.reference,
      status,
      accountName: data.fundingAccount?.accountName ?? input.accountName ?? input.customer.name,
      accounts,
      failureReason: data.failureReason ?? undefined,
    };
  }

  async verifyIncomingPayment(reference: string): Promise<IncomingPayment> {
    interface TransactionDto {
      id: string;
      reference: string;
      status: string;
      amount: number;
      amountPaid: number;
      fee: number;
      feePaidBy?: string | null;
      currency: string;
      walletId?: string | null;
      virtualAccountId?: string | null;
      failureReason?: string | null;
      sender?: { accountName?: string; accountNumber?: string; bankCode?: string } | null;
    }
    try {
      // POST /v1/transactions/{reference}/verify asks the gateway for the latest
      // status and returns the settled transaction, including fee details.
      const data = await this.request<TransactionDto>(
        'POST',
        `/v1/transactions/${encodeURIComponent(reference)}/verify`,
        { idempotencyKey: crypto.randomUUID() },
      );
      const amount = parseHePaidMinorUnits(data.amount, 'amount');
      const amountPaid = parseHePaidMinorUnits(data.amountPaid, 'amountPaid');
      const fee = parseHePaidMinorUnits(data.fee, 'fee');
      const feePaidBy = parseHePaidFeePaidBy(data.feePaidBy);
      // Successful wallet top-ups use the wallet.credited fee rules; virtual
      // accounts credit amountPaid less fee. Failed payments credit nothing.
      const creditedAmount =
        data.status === 'Succeeded'
          ? computeHePaidCreditedAmount({
              amountPaid,
              fee,
              feePaidBy,
              walletTopUp: Boolean(data.walletId),
            })
          : 0n;
      return {
        found: true,
        reference: data.reference,
        providerTransactionId: data.id,
        status: data.status,
        amount,
        amountPaid,
        fee,
        feePaidBy,
        creditedAmount,
        currency: data.currency ?? 'NGN',
        walletId: data.walletId ?? undefined,
        virtualAccountId: data.virtualAccountId ?? undefined,
        sender: data.sender ?? undefined,
        failureReason: data.failureReason ?? undefined,
      };
    } catch (err) {
      if (err instanceof ProviderApiError && err.httpStatus === 404) {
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
      if (err instanceof HePaidPayloadError) {
        // Malformed provider data is a permanent failure, not a transient one.
        throw new ProviderApiError('hepaid', err.code, err.message, undefined, true);
      }
      throw err;
    }
  }

  async resolveBankAccount(bankCode: string, accountNumber: string): Promise<ResolvedBankAccount> {
    interface ResolvedDto {
      accountName: string;
      accountNumber: string;
      bankCode: string;
    }
    const data = await this.request<ResolvedDto>('GET', '/v1/banks/resolve', {
      query: { currency: 'NGN', bankCode, accountNumber },
    });
    return {
      accountName: data.accountName,
      accountNumber: data.accountNumber ?? accountNumber,
      bankCode: data.bankCode ?? bankCode,
    };
  }

  async listBanks(): Promise<{ code: string; name: string }[]> {
    interface BankDto {
      code: string;
      name: string;
    }
    const data = await this.request<BankDto[]>('GET', '/v1/banks', { query: { currency: 'NGN' } });
    return data.map((b) => ({ code: b.code, name: b.name }));
  }

  async createTransfer(input: CreateTransferInput): Promise<PaymentTransferResult> {
    const body: Record<string, unknown> = {
      reference: input.reference,
      amount: Number(input.amount),
      currency: input.currency,
      recipient: {
        bankCode: input.recipient.bankCode,
        bankName: input.recipient.bankName ?? null,
        accountNumber: input.recipient.accountNumber,
        accountName: input.recipient.accountName,
      },
      narration: input.narration,
      metadata: input.metadata ?? null,
      sourceWallet: input.sourceWalletReference ?? null,
    };
    return this.transferRequest('POST', '/v1/transfers', {
      body,
      idempotencyKey: input.idempotencyKey,
    });
  }

  async getTransfer(reference: string): Promise<PaymentTransferResult> {
    return this.transferRequest('GET', `/v1/transfers/${encodeURIComponent(reference)}`);
  }

  private async transferRequest(
    method: string,
    path: string,
    options: { body?: unknown; idempotencyKey?: string } = {},
  ): Promise<PaymentTransferResult> {
    interface TransferDto {
      id: string;
      reference: string;
      status: string;
      fee?: number;
      failureReason?: string | null;
    }
    const data = await this.request<TransferDto>(method, path, options);
    return {
      providerTransferId: data.id,
      reference: data.reference,
      status: TRANSFER_STATUS[data.status] ?? 'PENDING',
      fee: BigInt(Math.trunc(data.fee ?? 0)),
      failureReason: data.failureReason ?? undefined,
    };
  }

  async listWalletEntries(walletReference: string, page = 1, pageSize = 50): Promise<WalletEntry[]> {
    interface EntryDto {
      id: string;
      type: string;
      status?: string;
      amount: number;
      fee?: number;
      reference?: string | null;
      createdAt: string;
      sender?: { accountName?: string; accountNumber?: string; bankCode?: string } | null;
    }
    const data = await this.request<{ items: EntryDto[] }>(
      'GET',
      `/v1/wallets/${encodeURIComponent(walletReference)}/transactions`,
      { query: { page: String(page), pageSize: String(pageSize) } },
    );
    return (data.items ?? []).map((e) => ({
      id: e.id,
      type: e.type,
      status: e.status,
      amount: parseHePaidSignedMinorUnits(e.amount, 'amount'),
      fee: parseHePaidSignedMinorUnits(e.fee ?? 0, 'fee'),
      reference: e.reference ?? undefined,
      createdAt: e.createdAt,
      sender: e.sender ?? undefined,
    }));
  }

  async getWalletCredit(reference: string): Promise<WalletCreditResult | null> {
    try {
      const data = await this.request<WalletCreditDto>(
        'GET',
        `/v1/wallet-credits/${encodeURIComponent(reference)}`,
      );
      return mapWalletCredit(data);
    } catch (err) {
      if (err instanceof ProviderApiError && err.httpStatus === 404) return null;
      throw err;
    }
  }

  async creditWallet(input: CreditWalletInput): Promise<WalletCreditResult> {
    const body: Record<string, unknown> = {
      reference: input.reference,
      amount: Number(input.amount),
      currency: input.currency,
      narration: input.narration,
      metadata: input.metadata ?? null,
    };
    if (input.sourceWalletReference) body.sourceWalletReference = input.sourceWalletReference;
    const data = await this.request<WalletCreditDto>(
      'POST',
      `/v1/wallets/${encodeURIComponent(input.walletReference)}/credits`,
      { body, idempotencyKey: input.idempotencyKey },
    );
    return mapWalletCredit(data);
  }

  /**
   * HePaid-Signature: t=<unix seconds>,v1=<hex hmac-sha256 of "{t}.{raw body}">
   * The key is the full endpoint secret, including the whsec_ prefix.
   */
  verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean {
    const secret = this.config.hepaidWebhookSecret;
    if (!secret || !signatureHeader) return false;
    const parts = Object.fromEntries(
      signatureHeader
        .split(',')
        .map((p) => p.trim().split('='))
        .filter((p) => p.length === 2) as [string, string][],
    );
    const t = parts.t;
    const v1 = parts.v1;
    if (!t || !v1 || !/^\d+$/.test(t)) return false;
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${t}.`)
      .update(rawBody)
      .digest('hex');
    const v1Buf = Buffer.from(v1);
    const expBuf = Buffer.from(expected);
    if (v1Buf.length !== expBuf.length || !crypto.timingSafeEqual(v1Buf, expBuf)) return false;
    const toleranceSeconds = 300;
    return Math.abs(Date.now() / 1000 - Number(t)) <= toleranceSeconds;
  }
}

interface WalletCreditDto {
  id: string;
  reference: string;
  wallet: string;
  sourceWallet?: string | null;
  amount: number;
  currency: string;
  createdAt: string;
}

function mapWalletCredit(d: WalletCreditDto): WalletCreditResult {
  return {
    id: d.id,
    reference: d.reference,
    walletReference: d.wallet,
    sourceWalletReference: d.sourceWallet ?? undefined,
    amount: parseHePaidMinorUnits(d.amount, 'amount'),
    currency: d.currency ?? 'NGN',
    createdAt: d.createdAt,
  };
}

function parseHePaidSignedMinorUnits(value: unknown, field: string): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new HePaidPayloadError(`HePaid field "${field}" must be an integer in minor units.`);
  }
  return BigInt(value);
}
