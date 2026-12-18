export type ProviderAccountStatus = 'PENDING' | 'ACTIVE' | 'FAILED';
export type ProviderTransferStatus = 'PENDING' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED' | 'REVERSED';

export interface ProviderBankAccount {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export interface CreateCollectionAccountInput {
  reference: string;
  customer: { email: string; name: string; externalId: string; phone?: string };
  accountName?: string;
  identity?: { type: 'BVN' | 'NIN'; number: string };
  metadata?: Record<string, string>;
}

export interface CollectionAccountResult {
  providerWalletId: string;
  reference: string;
  status: ProviderAccountStatus;
  accountName: string;
  accounts: ProviderBankAccount[];
  failureReason?: string;
}

export interface IncomingPayment {
  found: boolean;
  reference: string;
  providerTransactionId?: string;
  status: string;
  /** Amount requested when the payment was created. */
  amount: bigint;
  /** Gross amount the sender actually paid. */
  amountPaid: bigint;
  /** HePaid fee on the credit. */
  fee: bigint;
  /** Who paid the fee: RECIPIENT (deducted from the credit), ORGANIZATION or null. */
  feePaidBy: 'RECIPIENT' | 'ORGANIZATION' | null;
  /** Amount actually credited and available for distribution. */
  creditedAmount: bigint;
  currency: string;
  walletId?: string;
  virtualAccountId?: string;
  sender?: { accountName?: string; accountNumber?: string; bankCode?: string };
  failureReason?: string;
}

export interface ResolvedBankAccount {
  accountName: string;
  accountNumber: string;
  bankCode: string;
}

export interface CreateTransferInput {
  reference: string;
  idempotencyKey: string;
  amount: bigint;
  currency: string;
  recipient: { bankCode: string; bankName?: string; accountNumber: string; accountName: string };
  narration: string;
  sourceWalletReference?: string;
  metadata?: Record<string, string>;
}

export interface PaymentTransferResult {
  providerTransferId?: string;
  reference: string;
  status: ProviderTransferStatus;
  fee: bigint;
  failureReason?: string;
}

/** One movement on a provider wallet statement (positive amounts are money in). */
export interface WalletEntry {
  id: string;
  type: string;
  status?: string;
  amount: bigint;
  fee: bigint;
  reference?: string;
  createdAt: string;
  sender?: { accountName?: string; accountNumber?: string; bankCode?: string };
}

/** A wallet credit: money moved inside the provider into a wallet, settled at once. */
export interface WalletCreditResult {
  id: string;
  reference: string;
  walletReference: string;
  sourceWalletReference?: string;
  amount: bigint;
  currency: string;
  createdAt: string;
}

export interface CreditWalletInput {
  /** The wallet to credit (our reference for it). */
  walletReference: string;
  /** The credit's own unique reference. */
  reference: string;
  idempotencyKey: string;
  amount: bigint;
  currency: string;
  narration: string;
  /** Pay out of this wallet instead of the organisation balance. */
  sourceWalletReference?: string;
  metadata?: Record<string, string>;
}

export class ProviderApiError extends Error {
  readonly provider: string;
  readonly code: string;
  readonly httpStatus?: number;
  /** True when the provider definitively rejected the request (no ambiguous outcome). */
  readonly definitive: boolean;

  constructor(
    provider: string,
    code: string,
    message: string,
    httpStatus?: number,
    definitive = false,
  ) {
    super(message);
    this.name = 'ProviderApiError';
    this.provider = provider;
    this.code = code;
    this.httpStatus = httpStatus;
    this.definitive = definitive;
  }
}

export interface PaymentProvider {
  readonly name: string;
  readonly configured: boolean;
  createCollectionAccount(input: CreateCollectionAccountInput): Promise<CollectionAccountResult>;
  verifyIncomingPayment(reference: string): Promise<IncomingPayment>;
  resolveBankAccount(bankCode: string, accountNumber: string): Promise<ResolvedBankAccount>;
  listBanks(): Promise<{ code: string; name: string }[]>;
  createTransfer(input: CreateTransferInput): Promise<PaymentTransferResult>;
  getTransfer(reference: string): Promise<PaymentTransferResult>;
  verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean;
  /** True when the provider runs against its sandbox (test keys). */
  readonly testMode: boolean;
  /** Newest-first statement of a provider wallet. */
  listWalletEntries(walletReference: string, page?: number, pageSize?: number): Promise<WalletEntry[]>;
  /** A wallet credit by its reference, or null when it does not exist. */
  getWalletCredit(reference: string): Promise<WalletCreditResult | null>;
  /** Move money into a wallet inside the provider (no gateway, no fee). */
  creditWallet(input: CreditWalletInput): Promise<WalletCreditResult>;
}
