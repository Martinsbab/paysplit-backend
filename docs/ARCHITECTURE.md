# PaySplit Architecture

## System context

```mermaid
flowchart LR
  subgraph Clients
    W[Web client]
    M[Mobile client]
  end
  subgraph PaySplit["PaySplit backend (Fastify, modular monolith)"]
    API[REST API /api/v1]
    AUTH[Auth module]
    KYC[KYC module]
    ACC[Collection accounts]
    WAL[Wallets & beneficiaries]
    SPL[Split engine + rules]
    SAL[Salary & transfer service]
    LED[Double-entry ledger]
    WH[Webhook receiver]
    SCH[Salary schedules & cycles]
    MAIL[Email service]
  end
  DB[(PostgreSQL)]
  HP[HePaid sandbox API]
  DJ[Dojah API]
  ZM[ZeptoMail SMTP]

  W & M -->|Bearer JWT| API
  API --> AUTH & KYC & ACC & WAL & SPL & SAL & LED & WH & SCH
  AUTH --> DB
  KYC --> DB
  KYC -->|NIN, BVN, liveness| DJ
  ACC -->|create wallet / funding account| HP
  ACC --> DB
  WAL -->|resolve bank account| HP
  WAL --> DB
  SPL --> DB
  SAL --> SPL
  SAL --> LED
  SAL -->|create transfer, get transfer| HP
  SAL --> DB
  LED --> DB
  WH -->|verify signature, verify payment, get transfer| HP
  WH --> SAL
  SCH --> DB
  AUTH & KYC & SAL --> MAIL
  MAIL -->|SMTP| ZM
```

## Module map

| Module | Routes | Services | Responsibility |
|---|---|---|---|
| `auth` | `/auth/*` | `AuthService` | Registration, login, token rotation, email verification, password reset, logout |
| `kyc` | `/kyc/*` | `KycService` | NIN/BVN/liveness submission, verification history, user KYC status, tier limits |
| `accounts` | `/collection-accounts/*` | `CollectionAccountService` | Provision user's dedicated HePaid collection wallet |
| `wallets` | `/wallets/*` | `WalletService` | Savings wallet CRUD, balance, transactions, deactivation rules |
| `beneficiaries` | `/beneficiaries/*` | `BeneficiaryService` | Beneficiary CRUD + bank account name enquiry |
| `splits` | `/split-rules/*` | `SplitRuleService`, pure `split-engine.ts` | Rule validation, CRUD, preview, deterministic allocation calculation |
| `salary` | `/salary-events/*`, `/split-executions/*`, `/transfers/*` | `SalaryService` | Payment verification, salary registration, split execution, transfer lifecycle, reconciliation |
| `transactions` | `/transactions`, `/balances`, `/statements`, `/dashboard/summary` | `LedgerService` | Ledger queries, statements, summaries |
| `webhooks` | `/webhooks/hepaid`, `/webhooks/dojah`, `/admin/webhooks/*` | `WebhookService`, `AdminWebhookService`, `KycService` | Signature verification, durable retry/recovery, attempt history, admin monitoring and safe manual retry |
| `scheduling` | `/salary-schedules/*`, `/admin/*` | `SchedulingService` | Monthly cycles, due checks, admin reconciliation |
| `services` | — | `LedgerService`, `EmailService` | Balanced journal posting, account balances, transactional email |
| `providers` | — | `HePaidAdapter`, `DojahAdapter` | Isolate all provider-specific HTTP and payload details |

## Data model (main entities)

```mermaid
erDiagram
  User ||--o{ RefreshToken : has
  User ||--o{ KycVerification : submits
  User ||--o{ CollectionAccount : owns
  User ||--o{ Wallet : owns
  User ||--o{ Beneficiary : owns
  User ||--o{ SplitRule : defines
  User ||--o{ SalaryEvent : receives
  User ||--o{ SplitExecution : has
  User ||--o{ Transfer : has
  User ||--o{ SalarySchedule : configures

  CollectionAccount ||--o{ SalaryEvent : receives
  SalaryEvent ||--o| SplitExecution : "processed by"
  SplitRule ||--o{ SplitRuleItem : contains
  SplitRule ||--o{ SplitExecution : "used by"
  SplitExecution ||--o{ SplitAllocation : creates
  SplitAllocation ||--o| Transfer : "beneficiary ->"
  SplitAllocation }o--o| Wallet : "wallet ->"
  SplitRuleItem }o--o| Beneficiary : targets
  SplitRuleItem }o--o| Wallet : targets
  Wallet ||--o{ WalletTransaction : records
  Wallet ||--o| LedgerAccount : "ledger account"
  JournalEntry ||--|{ LedgerPosting : has
  LedgerAccount ||--o{ LedgerPosting : "posted to"
  SalarySchedule ||--o{ SalaryCycle : generates
  SalaryCycle |o--o| SalaryEvent : "linked to verified payment"
```

Key uniqueness constraints used for idempotency and duplicate protection:

- `SalaryEvent (provider, providerReference)` — one salary record per provider payment.
- `SplitExecution (salaryEventId)` — one execution per salary event; `(userId, idempotencyKey)`.
- `Transfer (idempotencyKey)`, `Transfer (providerReference)`, `Transfer (splitAllocationId)`.
- `WebhookEvent (provider, eventId)` — replay protection.
- `JournalEntry (reference)` — idempotent ledger posting.
- `WalletTransaction (reference)`, `SalaryCycle (scheduleId, cycleMonth)`.

## State machines

### Salary event

```
RECEIVED ──(provider verify)──► VERIFIED ──(executeSplit claim)──► PROCESSING
                                                                     │
                     ┌───────────────────────────────────────────────┤
                     ▼                        ▼                      ▼
                 COMPLETED      COMPLETED_WITH_FAILURES            FAILED
```

- `VERIFIED` events that fail validation (e.g. KYC tier limit) keep status `VERIFIED` with `failureReason`, so the user can retry after fixing the rule or KYC.
- The atomic claim is `UPDATE salary_events SET status='PROCESSING' WHERE id=? AND status='VERIFIED'`; zero rows updated means another worker won, and the existing execution is returned.

### Split execution

- `PROCESSING` — at least one beneficiary transfer is `PENDING`/`PROCESSING`.
- `COMPLETED` — all allocations completed (wallet credits + beneficiary transfers).
- `COMPLETED_WITH_FAILURES` — some allocations completed and some failed (failed funds returned to retained).
- `FAILED` — no allocation completed and at least one failed; the salary remains in retained.

### Transfer

```
PENDING ──► PROCESSING ──► SUCCEEDED ──► REVERSED (bank returns funds)
   │            │
   └────────────┴────────► FAILED (definitive rejection / provider failure)
```

- Created `PENDING` with funds reserved in `SYSTEM:TRANSFER_CLEARING`.
- A transfer stays `PENDING` on ambiguous provider errors; `reconcile` re-sends with the same `Idempotency-Key` and/or queries `GET /v1/transfers/{reference}`.
- Webhook `transfer.succeeded/failed/reversed` is confirmed with `getTransfer` when available, then applied.

## Automatic salary processing flow

```mermaid
sequenceDiagram
  participant Employer
  participant HePaid
  participant API as PaySplit /webhooks/hepaid
  participant DB as PostgreSQL
  participant Dojah as (not involved)
  participant Mail as Email (ZeptoMail)

  Employer->>HePaid: Bank transfer to user's funding account
  HePaid->>API: POST wallet.credited (signed)
  API->>API: Verify HMAC over raw body
  API->>DB: Store WebhookEvent (unique provider+eventId)
  alt Duplicate event id
    API-->>HePaid: 200 duplicate
  end
  API->>DB: Find CollectionAccount by wallet reference/id
  API->>HePaid: POST /v1/transactions/{reference}/verify (fresh Idempotency-Key)
  HePaid-->>API: status Succeeded, amountPaid, walletId
  API->>DB: Create/return SalaryEvent VERIFIED
  API->>DB: TX: claim event, post salary journal, create execution + snapshot
  API->>DB: TX: credit wallets + wallet transactions, create PENDING transfers + reserve funds
  API->>HePaid: POST /v1/transfers (Idempotency-Key, sourceWallet)
  HePaid-->>API: Pending/Processing/Succeeded/Failed
  API->>DB: Update transfers, allocations, execution totals
  API->>Mail: salary_received; split_completed / transfer_failed when final
  API-->>HePaid: 200 processed
```

## Ledger design

Accounts:

| Code | Type | Meaning |
|---|---|---|
| `SYSTEM:PROVIDER_FLOAT` | ASSET | Cash held at HePaid on behalf of PaySplit users |
| `SYSTEM:PROVIDER_FEE_CLEARING` | LIABILITY | HePaid fees deducted from incoming credits; cleared immediately in the same transaction |
| `SYSTEM:TRANSFER_CLEARING` | LIABILITY | Cash reserved for beneficiary transfers not yet confirmed |
| `SYSTEM:ADJUSTMENTS` | LIABILITY | Adjustments / re-reservation entries |
| `USER:<userId>:RETAINED` | LIABILITY | User's retained salary balance (after wallet allocations and transfer reservations) |
| `WALLET:<walletId>` | LIABILITY | Savings wallet balance |

Posting rules:

| Business event | Journal type | Debit | Credit |
|---|---|---|---|
| Salary received (net credited) | `SALARY_RECEIVED` | `SYSTEM:PROVIDER_FLOAT` | `USER:<id>:RETAINED` |
| Salary received with recipient-paid HePaid fee | `SALARY_RECEIVED` | `SYSTEM:PROVIDER_FLOAT` (gross `amountPaid`) | `USER:<id>:RETAINED` (net `creditedAmount`) + `SYSTEM:PROVIDER_FEE_CLEARING` (fee) |
| Provider fee settlement | `PROVIDER_FEE` | `SYSTEM:PROVIDER_FEE_CLEARING` | `SYSTEM:PROVIDER_FLOAT` |
| Savings allocation | `WALLET_ALLOCATION` | `USER:<id>:RETAINED` | `WALLET:<walletId>` |
| Beneficiary transfer initiated | `BENEFICIARY_TRANSFER_INITIATED` | `USER:<id>:RETAINED` | `SYSTEM:TRANSFER_CLEARING` |
| Beneficiary transfer succeeded | `BENEFICIARY_TRANSFER_COMPLETED` | `SYSTEM:TRANSFER_CLEARING` | `SYSTEM:PROVIDER_FLOAT` |
| Beneficiary transfer failed (while pending) | `TRANSFER_FAILED_REVERSAL` | `SYSTEM:TRANSFER_CLEARING` | `USER:<id>:RETAINED` |
| Transfer reversed after success | `TRANSFER_REVERSED` | `SYSTEM:PROVIDER_FLOAT` | `USER:<id>:RETAINED` |
| Late success after recorded failure | `ADJUSTMENT` | `USER:<id>:RETAINED` | `SYSTEM:TRANSFER_CLEARING` (then completion) |

Every journal is asserted balanced before insert. Journals, allocations, transfers, wallet updates and execution totals for one step are written in a single PostgreSQL transaction.

### Reconciliation invariant

For every `SplitExecution`:

```
totalAmount = savingsAmount + beneficiaryAmount + reservedAmount + retainedAmount
```

- `savingsAmount`: completed wallet allocations
- `beneficiaryAmount`: completed beneficiary transfers
- `reservedAmount`: pending beneficiary allocations (funds held in `TRANSFER_CLEARING`)
- `retainedAmount`: `totalAmount − savings − beneficiary completed − pending` (includes returned failed amounts)

`recomputeExecution` recomputes these from allocation rows and throws if the identity fails, which rolls back the surrounding transaction. `GET /balances` reports `totalKobo = retainedKobo + walletTotalKobo + pendingTransfersKobo`. `GET /admin/ledger/reconcile` checks global debits == credits and each wallet's cached balance vs its ledger account.

## Concurrency and idempotency

- Manual execution: optional `Idempotency-Key`; repeated calls return the existing execution (`alreadyProcessed: true`).
- Salary events are unique per provider reference; duplicate webhooks with new event ids still resolve to the same salary event.
- Webhook events are unique per provider event id. Processing uses an atomic claim (`status` + `lockedAt`) so concurrent deliveries cannot process the same event twice; stale locks are reclaimed after two minutes.
- HePaid fee accounting: `creditedAmount = amountPaid - fee` when `feePaidBy = Recipient`, otherwise `amountPaid` for wallet top-ups (`Organization` pays from its own balance). Only `creditedAmount` funds a split.
- Transfer creation uses a deterministic provider reference and `Idempotency-Key = transfer:<transferId>`.
- Ledger `post()` returns the existing journal if the reference exists, so retried steps never double-post.
- Database transactions wrap all multi-row money mutations.

## Security architecture

- Access JWT (`sub`, `role`, `type=access`, `sid`, 15 min default) is verified on each protected route. `sid` identifies a `Session` row. Logout revokes that session and its refresh tokens; logout-all and password reset revoke all user sessions. The auth decorator checks session validity through a short-lived in-process cache (`SESSION_CACHE_TTL_MS`, default 5 s, revoked entries cached immediately in this process; other instances converge within the TTL) and reloads the user row so disabled accounts and role/KYC changes apply immediately.
- Refresh tokens are 48 random bytes; only SHA-256 hashes are stored and each token belongs to a session (`familyId = session.id`). Rotation is atomic (`UPDATE refresh_tokens SET revokedAt=... WHERE id=? AND revokedAt IS NULL AND expiresAt > now`); only one concurrent request can win. A loser or any reuse of a rotated token revokes the whole session (possible theft).
- Ownership: all resource queries filter by `userId`; missing ownership returns 404 to avoid resource enumeration.
- Admin routes use `requireAdmin`; `AdminWebhookService` also re-checks the actor's current `ADMIN` role and active status in PostgreSQL before every operation.
- Production config fails fast: strong `JWT_SECRET`/`HASH_PEPPER`, explicit valid CORS origins (no `*`), explicit `TRUST_PROXY` (no wildcard trust), absolute `PUBLIC_API_URL`. `trustProxy` accepts a hop count or an explicit IP/CIDR list so spoofed `X-Forwarded-For` cannot bypass IP rate limiting.
- HePaid HMAC verification occurs before JSON parsing; webhook body limit is 2 MB. Dojah callbacks verify `x-dojah-signature` as constant-time HMAC-SHA256 of the raw body with `DOJAH_WEBHOOK_SECRET`; duplicate raw deliveries are de-duplicated via `WebhookEvent` (eventId = SHA-256 of raw body). A callback never promotes a verification to VERIFIED; success claims become `REQUIRES_REVIEW`.
- Helmet headers, explicit CORS allow-list, global + auth-specific rate limits (in-memory per instance).
- Structured logs redact `authorization`, cookies, webhook signatures (`hepaid-signature`, `x-dojah-signature`), passwords and identity numbers. Email bodies, recipient addresses, tokens and SMTP credentials are never logged.

## Failure handling

| Failure | Behaviour |
|---|---|
| Provider unavailable during KYC submit | `503 kyc_provider_error`, verification stays `PENDING`, user not verified |
| Provider unavailable or timeout during HePaid webhook processing | Event stored `RETRYING` with persisted exponential backoff and `errorCategory`; HTTP 503 returned so HePaid retries; internal recovery worker also retries; no funds recognised until verification succeeds |
| Automatic retry limit reached | Event marked `FAILED` with `errorCategory = retry_exhausted` (dead-letter); no further automatic retries; administrator can inspect and explicitly retry |
| Database failure during webhook processing | Event stays `RETRYING`; retried by provider redelivery or internal recovery; idempotent salary/ledger/transfer references prevent duplicates |
| Invalid webhook signature/payload | Rejected before storing (401/400); nothing recognised |
| Permanent webhook business failure (amount mismatch, malformed provider fee fields) | Event recorded `FAILED` with error category; no automatic retry, no funds recognised or distributed |
| Invalid/stale worker lock | Lock older than `WEBHOOK_STALE_LOCK_MS` is reclaimed atomically by the worker or provider delivery; event history remains in `WebhookAttempt` |
| Provider definitive transfer rejection | Transfer `FAILED`, allocation `FAILED`, funds returned to retained, email sent |
| Provider ambiguous/network error on transfer | Transfer stays `PENDING` with `failureReason` note, funds stay reserved, retry via reconcile |
| Email delivery failure | Recorded in `EmailLog` as `FAILED`, never thrown, never rolls back financial transactions; logs contain only template and error class |
| Dojah callback invalid signature/payload | Rejected (401/400) before any status change or event storage |
| Dojah callback replay | De-duplicated via `WebhookEvent`; returns `duplicate: true` without changing KYC state or audit log |
| Salary exceeds KYC tier or rule invalid | Execution refused before any money moves; salary event stays `VERIFIED` for later retry |
