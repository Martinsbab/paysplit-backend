/**
 * HePaid fee and credited-amount helpers.
 *
 * HePaid documents (https://hepaid-docs.tobee.dev/webhooks/event-types.md):
 *  - wallet.credited: the amount added to the wallet is `amountPaid - fee` when
 *    `feePaidBy` is `Recipient`. When `feePaidBy` is `Organization`, the wallet
 *    receives the whole `amountPaid` and the fee comes off the organization's
 *    HePaid balance instead. `feePaidBy` is null only before a top-up succeeds
 *    or for non-wallet payments.
 *  - virtual_account.credited: the amount less `fee` goes to the organization
 *    balance, so the credited amount is `amountPaid - fee`.
 *
 * All values are integer minor units (kobo). Anything else is a malformed
 * provider payload and must never be treated as available money.
 */

export type HePaidFeePaidBy = 'RECIPIENT' | 'ORGANIZATION' | null;

export class HePaidPayloadError extends Error {
  readonly code = 'invalid_provider_payload';
  constructor(message: string) {
    super(message);
    this.name = 'HePaidPayloadError';
  }
}

/** Parse a required integer minor-unit value from a HePaid JSON response. */
export function parseHePaidMinorUnits(value: unknown, field: string): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new HePaidPayloadError(`HePaid field "${field}" must be an integer in minor units.`);
  }
  if (value < 0) {
    throw new HePaidPayloadError(`HePaid field "${field}" must not be negative.`);
  }
  return BigInt(value);
}

/** Parse the optional `feePaidBy` field. Unknown values are malformed. */
export function parseHePaidFeePaidBy(value: unknown): HePaidFeePaidBy {
  if (value === undefined || value === null) return null;
  if (value === 'Recipient') return 'RECIPIENT';
  if (value === 'Organization') return 'ORGANIZATION';
  throw new HePaidPayloadError('HePaid field "feePaidBy" must be Recipient, Organization or null.');
}

export interface CreditedAmountInput {
  /** Gross amount the sender paid, from the provider transaction. */
  amountPaid: bigint;
  /** HePaid fee on the credit. */
  fee: bigint;
  /** Who paid the fee, as reported by HePaid. */
  feePaidBy: HePaidFeePaidBy;
  /** True for a wallet top-up (`wallet.credited`); false for virtual accounts. */
  walletTopUp: boolean;
}

/**
 * Compute the amount actually credited to the collection account.
 * Never assumes the gross `amountPaid` is distributable.
 */
export function computeHePaidCreditedAmount(input: CreditedAmountInput): bigint {
  const { amountPaid, fee, feePaidBy, walletTopUp } = input;
  if (amountPaid < 0n) throw new HePaidPayloadError('amountPaid must not be negative.');
  if (fee < 0n) throw new HePaidPayloadError('fee must not be negative.');
  if (fee > amountPaid) {
    throw new HePaidPayloadError('HePaid fee exceeds the amount paid.');
  }

  if (!walletTopUp) {
    // Virtual account credits: the amount less the fee goes to the balance.
    return amountPaid - fee;
  }

  if (fee === 0n) {
    return amountPaid;
  }
  if (feePaidBy === 'RECIPIENT') {
    return amountPaid - fee;
  }
  if (feePaidBy === 'ORGANIZATION') {
    // The fee is taken from the organization's balance; the wallet gets the whole amount.
    return amountPaid;
  }
  // A non-zero fee without a valid fee payer is ambiguous. Refuse to guess.
  throw new HePaidPayloadError(
    'HePaid transaction has a non-zero fee but feePaidBy is missing; credited amount is unknown.',
  );
}
