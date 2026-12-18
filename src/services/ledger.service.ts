import type { PrismaTx } from '../lib/prisma.js';
import type { JournalType, LedgerDirection } from '@prisma/client';

type Db = PrismaTx;

export interface PostingInput {
  /** Ledger account code, e.g. SYSTEM:PROVIDER_FLOAT or WALLET:<walletId> */
  code: string;
  direction: LedgerDirection;
  amount: bigint;
}

export const LEDGER_CODES = {
  providerFloat: 'SYSTEM:PROVIDER_FLOAT',
  providerFeeClearing: 'SYSTEM:PROVIDER_FEE_CLEARING',
  transferClearing: 'SYSTEM:TRANSFER_CLEARING',
  adjustments: 'SYSTEM:ADJUSTMENTS',
  userRetained: (userId: string) => `USER:${userId}:RETAINED`,
  wallet: (walletId: string) => `WALLET:${walletId}`,
} as const;

const SYSTEM_ACCOUNTS: { code: string; name: string; type: 'ASSET' | 'LIABILITY' }[] = [
  { code: LEDGER_CODES.providerFloat, name: 'Funds held at payment provider', type: 'ASSET' },
  { code: LEDGER_CODES.providerFeeClearing, name: 'Provider fees deducted from incoming credits', type: 'LIABILITY' },
  { code: LEDGER_CODES.transferClearing, name: 'Funds reserved for pending transfers', type: 'LIABILITY' },
  { code: LEDGER_CODES.adjustments, name: 'Adjustments and opening equity', type: 'LIABILITY' },
];

/**
 * Double-entry ledger service.
 * Every journal entry must balance: sum(debits) == sum(credits).
 */
export class LedgerService {
  constructor(private readonly db: Db) {}

  static async ensureSystemAccounts(db: Db): Promise<void> {
    for (const acc of SYSTEM_ACCOUNTS) {
      await db.ledgerAccount.upsert({
        where: { code: acc.code },
        create: { code: acc.code, name: acc.name, type: acc.type },
        update: {},
      });
    }
  }

  async ensureLedgerAccount(code: string, name: string, type: 'ASSET' | 'LIABILITY', extra: { userId?: string; walletId?: string } = {}) {
    return this.db.ledgerAccount.upsert({
      where: { code },
      create: { code, name, type, userId: extra.userId ?? null, walletId: extra.walletId ?? null },
      update: {},
    });
  }

  async ensureUserRetainedAccount(userId: string) {
    return this.ensureLedgerAccount(LEDGER_CODES.userRetained(userId), 'User retained salary balance', 'LIABILITY', { userId });
  }

  async ensureWalletAccount(walletId: string, userId: string, walletName: string) {
    return this.ensureLedgerAccount(LEDGER_CODES.wallet(walletId), `Wallet: ${walletName}`, 'LIABILITY', { userId, walletId });
  }

  /**
   * Post a balanced journal entry. Rejects unbalanced entries.
   * Idempotent by `reference`: if the reference already exists, the existing entry is returned.
   */
  async post(input: {
    reference: string;
    type: JournalType;
    description: string;
    userId?: string;
    salaryEventId?: string;
    splitExecutionId?: string;
    transferId?: string;
    walletId?: string;
    postings: PostingInput[];
  }) {
    const existing = await this.db.journalEntry.findUnique({ where: { reference: input.reference } });
    if (existing) return existing;

    let debit = 0n;
    let credit = 0n;
    for (const p of input.postings) {
      if (p.amount <= 0n) throw new Error('Ledger posting amount must be positive');
      if (p.direction === 'DEBIT') debit += p.amount;
      else credit += p.amount;
    }
    if (debit !== credit) {
      throw new Error(`Unbalanced journal entry ${input.reference}: debit ${debit} != credit ${credit}`);
    }
    if (input.postings.length === 0) throw new Error('Journal entry needs postings');

    const accounts = new Map<string, string>();
    for (const p of input.postings) {
      const acc = await this.db.ledgerAccount.findUnique({ where: { code: p.code } });
      if (!acc) throw new Error(`Unknown ledger account ${p.code}`);
      accounts.set(p.code, acc.id);
    }

    return this.db.journalEntry.create({
      data: {
        reference: input.reference,
        type: input.type,
        description: input.description,
        userId: input.userId ?? null,
        salaryEventId: input.salaryEventId ?? null,
        splitExecutionId: input.splitExecutionId ?? null,
        transferId: input.transferId ?? null,
        walletId: input.walletId ?? null,
        postings: {
          create: input.postings.map((p) => ({
            ledgerAccountId: accounts.get(p.code)!,
            direction: p.direction,
            amount: p.amount,
          })),
        },
      },
      include: { postings: { include: { ledgerAccount: true } } },
    });
  }

  /** Balance of a ledger account: credits - debits for LIABILITY, debits - credits for ASSET. */
  async accountBalance(code: string): Promise<bigint> {
    const acc = await this.db.ledgerAccount.findUnique({ where: { code } });
    if (!acc) return 0n;
    const postings = await this.db.ledgerPosting.findMany({ where: { ledgerAccountId: acc.id } });
    let debits = 0n;
    let credits = 0n;
    for (const p of postings) {
      if (p.direction === 'DEBIT') debits += p.amount;
      else credits += p.amount;
    }
    return acc.type === 'ASSET' ? debits - credits : credits - debits;
  }

  /** Sum of debits and credits across all postings, used to verify the whole ledger. */
  async totals(): Promise<{ debits: bigint; credits: bigint }> {
    const postings = await this.db.ledgerPosting.findMany();
    let debits = 0n;
    let credits = 0n;
    for (const p of postings) {
      if (p.direction === 'DEBIT') debits += p.amount;
      else credits += p.amount;
    }
    return { debits, credits };
  }
}
