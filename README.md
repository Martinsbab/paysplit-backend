# PaySplit Backend

PaySplit is a fintech backend that automatically splits incoming salaries into savings wallets and beneficiary transfers using configurable fixed and percentage rules. Every movement is recorded in an auditable double-entry ledger. It supports separate web and mobile clients through a versioned REST API (`/api/v1`) with OpenAPI/Swagger documentation.

**Live API:** https://paysplit-backend-weld.vercel.app · Swagger UI: https://paysplit-backend-weld.vercel.app/docs · Health: https://paysplit-backend-weld.vercel.app/health

> **Money rule:** every NGN amount in the API, database and engine is an **integer in kobo** (1 NGN = 100 kobo). No floating-point arithmetic is used for financial calculations.

---

## Highlights

- **Authentication** — registration, login, bcrypt password hashing, short-lived JWT access tokens, rotating refresh tokens stored hashed with reuse detection, logout / logout-all, email verification, password reset, role-based access (`USER`, `ADMIN`).
- **KYC (Dojah adapter)** — NIN lookup, BVN validation, liveness check, verification history, provider references, optional callback endpoint, KYC states `UNVERIFIED / PENDING / VERIFIED / REJECTED / REQUIRES_REVIEW`. Raw NIN/BVN are never stored (HMAC + last 4 only).
- **Dedicated collection accounts (HePaid adapter)** — each user gets a HePaid wallet with reserved funding account numbers. Incoming credits arrive as signed `wallet.credited` webhooks (and `virtual_account.credited` is handled too).
- **Beneficiaries** — CRUD with bank-account name enquiry (`GET /v1/banks/resolve`), validation status, ownership checks.
- **Wallets** — CRUD, balance, wallet transactions, deactivation rules, ledger reconciliation.
- **Split engine** — fixed, percentage and mixed rules, priorities, active/inactive rules, previews, deterministic largest-remainder rounding in integer kobo, remaining-balance calculation, allocation snapshots.
- **Salary processing** — automatic (webhook → verify with provider → ownership check → duplicate protection → salary record → split → transfers → ledger → notifications) and manual (client supplies only a provider payment reference; the provider decides the amount and status). Only the net credited amount (`amountPaid` minus HePaid's fee when the recipient bears it) is distributable.
- **Durable webhooks** — HePaid events are stored before processing, claimed atomically, and retried on transient provider/database failures (HTTP 503 to HePaid plus a periodic internal recovery worker that recovers events after outages and restarts). Permanent validation failures are recorded as `FAILED` without moving funds.
- **Double-entry ledger** — balanced journals for salary received, HePaid provider fees, wallet allocations, beneficiary transfer initiation, completion, failure reversals and reversals. Posted records are never deleted. Idempotent by unique journal reference.
- **Transfer lifecycle** — `PENDING → PROCESSING → SUCCEEDED / FAILED / REVERSED`; pending transfers stay pending until confirmed; safe retries via provider `Idempotency-Key` and a reconcile endpoint.
- **Salary schedules / cycles** — monthly expected dates, due checks and cycle records, checked automatically by an in-process scheduler (`SCHEDULER_INTERVAL_MS`, hourly by default). Each schedule has at most one cycle per month (unique `scheduleId + cycleMonth`), so a cycle can never run twice. A scheduled date is never proof that funds arrived; only verified incoming payments fund distributions.
- **Transactions, statements, balances, dashboard** — history, details, wallet balances, statement data with opening/closing balances, financial summary.
- **Notifications** — in-app notifications (`GET /notifications`, mark read / read all) plus transactional email through ZeptoMail SMTP (nodemailer) with a console driver for local development, for salary received, split completed, transfer failed and KYC result. Notification and email failures never roll back financial operations.
- **Receipts** — printable receipts for each beneficiary transfer (with its ledger journals) and each salary split (line-by-line allocations and a reconciliation check).
- **Security** — input validation (Zod), rate limiting, CORS, Helmet headers, webhook HMAC verification against raw bytes, idempotency keys, audit log, secret redaction in logs, safe error envelope.
- **Tests** — 60 automated tests (23 unit + 37 integration against real PostgreSQL).

---

## Technology stack

| Area | Choice |
|---|---|
| Language | TypeScript (Node.js 22+) |
| Framework | Fastify 5 (modular monolith) |
| Database | PostgreSQL 16 |
| ORM / migrations | Prisma 6 |
| Validation / OpenAPI | Zod + `fastify-type-provider-zod`, `@fastify/swagger` + Swagger UI |
| Auth | JWT access tokens + opaque rotating refresh tokens (hashed), bcrypt |
| Payments | HePaid sandbox API (`https://hepaid-be-dev-14573850302.europe-west1.run.app`) via adapter |
| KYC | Dojah API (`https://api.dojah.io`) via adapter |
| Email | ZeptoMail SMTP via nodemailer |
| Tests | Vitest + embedded PostgreSQL |
| Lint / build | ESLint 9 + TypeScript strict |

See [TOOL-CHOICE.md](TOOL-CHOICE.md) for rationale and alternatives.

---

## Architecture at a glance

```
Web client / Mobile client
          │  HTTPS + Bearer JWT
          ▼
   Fastify API (/api/v1)  ── Swagger (/docs)
   ├── auth, users, kyc
   ├── collection accounts ──► HePaid adapter ──► HePaid sandbox
   ├── wallets, beneficiaries ◄── bank resolve ── HePaid
   ├── split rules ──► split engine (pure, integer kobo)
   ├── salary events / manual execution
   ├── transfers + reconcile
   ├── transactions / balances / statements / dashboard
   ├── webhooks (HePaid signature check, Dojah callback)
   └── salary schedules / cycles / admin
          │
          ▼
   PostgreSQL (Prisma)  +  Double-entry ledger
```

Full diagrams, data model, ledger accounts, state machines and the reconciliation invariant are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Quick start (local)

Requirements: Node.js 22+, npm. Either Docker (for PostgreSQL) or the built-in embedded PostgreSQL for local runs.

```bash
npm install
cp .env.example .env
# Edit .env: set JWT_SECRET, HASH_PEPPER, provider keys as available
```

**Option A — embedded PostgreSQL (no Docker, used in tests):**

```bash
npm run db:local          # starts PostgreSQL on port 5433, data in .pgdata
# In .env set:
# DATABASE_URL=postgresql://paysplit:paysplit@localhost:5433/paysplit?schema=public
```

**Option B — Docker Compose:**

```bash
docker compose up -d db
# .env default DATABASE_URL points at localhost:5432
```

**Create schema, generate client, run the API:**

```bash
npx prisma generate
npm run prisma:migrate     # prisma migrate deploy
npm run build && npm start # production build on http://localhost:3000
# or: npm run dev          # tsx watch
```

Check it:

```bash
curl http://localhost:3000/health
# {"status":"ok","database":"up",...}
```

- Interactive Swagger UI: `http://localhost:3000/docs`
- OpenAPI JSON: `http://localhost:3000/docs/json` (also exported at [docs/openapi.json](docs/openapi.json))

### Environment variables

All configuration is via environment variables. See [.env.example](.env.example) for the complete list. Key variables:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `JWT_SECRET` | HMAC secret for access tokens (≥16 chars; use 48+ random chars) |
| `HASH_PEPPER` | Pepper for HMAC-hashing NIN/BVN identifiers |
| `PUBLIC_API_URL` | Public base URL used in OpenAPI servers and email links |
| `CORS_ORIGINS` | Comma-separated origins or `*` |
| `HEPAID_SECRET_KEY` | HePaid test secret key (`hp_test_sk_…`) |
| `HEPAID_WEBHOOK_SECRET` | HePaid webhook endpoint signing secret (`whsec_…`) |
| `DOJAH_APP_ID`, `DOJAH_SECRET_KEY` | Dojah API credentials |
| `DOJAH_WEBHOOK_SECRET` | Shared secret for the optional Dojah callback endpoint |
| `EMAIL_DRIVER` | `smtp` (ZeptoMail), `console` (dev logging) or `none` |
| `ZEPTOMAIL_SMTP_*`, `EMAIL_FROM` | ZeptoMail SMTP credentials and sender |
| `KYC_UNVERIFIED_MAX_SALARY_KOBO` | Per-event split limit for users without VERIFIED KYC (default 5,000,000 kobo = ₦50,000) |
| `SCHEDULER_ENABLED`, `SCHEDULER_INTERVAL_MS` | Automatic pay-cycle checker (on outside tests; default every hour) |
| `CRON_SECRET` | Bearer secret for `GET /cron/tick` (pay-in sync, savings retries, pay-cycle check, webhook recovery) |
| `SANDBOX_SIMULATION_ENABLED` | `true` enables `POST /collection-accounts/:id/simulate-payin` (only ever with an `hp_test_` key) |

`.env` and `.env.*` are gitignored; only `.env.example` is committed.

---

## API overview

Base path: `/api/v1`. The complete, accurate request/response reference is the OpenAPI spec at `/docs` and [docs/openapi.json](docs/openapi.json). A generated Postman collection is at [docs/postman_collection.json](docs/postman_collection.json); runnable curl examples are in [docs/curl-examples.md](docs/curl-examples.md).

Response envelope: `{ "success": true, "data": ... }` or `{ "success": false, "error": { "code", "message", "details" } }`.

| Area | Endpoints |
|---|---|
| Auth | `POST /auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/logout-all`, `/auth/verify-email` (POST + GET), `/auth/resend-verification`, `/auth/forgot-password`, `/auth/reset-password`; `GET /auth/me` |
| KYC | `POST /kyc/nin`, `POST /kyc/bvn`, `POST /kyc/liveness`, `GET /kyc/status` |
| Collection accounts | `POST /collection-accounts`, `GET /collection-accounts`, `GET /collection-accounts/:id`, `POST /collection-accounts/:id/sync`, `POST /collection-accounts/:id/simulate-payin` (sandbox only) |
| Wallets | `POST /wallets`, `GET /wallets`, `GET/PATCH/DELETE /wallets/:id`, `POST /wallets/:id/provider-wallet`, `GET /wallets/:id/balance`, `GET /wallets/:id/transactions` |
| Beneficiaries | `POST /beneficiaries`, `GET /beneficiaries`, `GET/PATCH/DELETE /beneficiaries/:id`, `POST /beneficiaries/:id/validate` |
| Split rules | `POST /split-rules`, `GET /split-rules`, `GET/PUT/DELETE /split-rules/:id`, `POST /split-rules/:id/preview` |
| Salary events | `POST /salary-events/verify`, `POST /salary-events/:id/execute`, `GET /salary-events`, `GET /salary-events/:id`, `GET /split-executions`, `GET /split-executions/:id` |
| Transfers | `GET /transfers`, `GET /transfers/:id`, `POST /transfers/:id/reconcile` |
| Receipts | `GET /transfers/:id/receipt`, `GET /split-executions/:id/receipt` |
| Notifications | `GET /notifications`, `POST /notifications/:id/read`, `POST /notifications/read-all` |
| Transactions | `GET /transactions`, `GET /transactions/:id` |
| Balances / statements | `GET /balances`, `GET /statements` |
| Dashboard | `GET /dashboard/summary` |
| Salary schedules | `PUT /salary-schedules`, `GET /salary-schedules`, `POST /salary-schedules/run-check`, `GET /salary-schedules/cycles` |
| Webhooks | `POST /webhooks/hepaid`, `POST /webhooks/dojah` |
| Admin | `POST /admin/salary-cycles/run`, `GET /admin/ledger/reconcile`, `POST /admin/transfers/:id/reconcile` |
| Ops | `GET /health` |

### Split rule format

`value` is always an integer:

- `FIXED` → amount in **kobo**
- `PERCENTAGE` → **basis points** (`10000` = 100%, `1000` = 10%, `1250` = 12.5%)

```json
{
  "name": "Main salary split",
  "items": [
    { "type": "PERCENTAGE", "value": 1000, "targetType": "WALLET", "walletId": "<dest-A>", "priority": 1 },
    { "type": "FIXED", "value": 10000000, "targetType": "BENEFICIARY", "beneficiaryId": "<mother>", "priority": 2 },
    { "type": "FIXED", "value": 5000000, "targetType": "BENEFICIARY", "beneficiaryId": "<brother>", "priority": 3 },
    { "type": "FIXED", "value": 20000000, "targetType": "WALLET", "walletId": "<savings>", "priority": 4 }
  ]
}
```

### Worked example — ₦600,000 salary

| Allocation | Amount (NGN) | Kobo |
|---|---:|---:|
| 10% to destination A | 60,000 | 6,000,000 |
| Mother (fixed) | 100,000 | 10,000,000 |
| Brother (fixed) | 50,000 | 5,000,000 |
| Savings (fixed) | 200,000 | 20,000,000 |
| **Retained** | **190,000** | **19,000,000** |

### Rounding

Percentage allocations are computed on the gross incoming salary. Each item gets `floor(amount * bps / 10000)`; the remaining kobo (always fewer than the number of percentage rules) is given one kobo each to the rules with the largest fractional remainder, with ties broken by priority (lower `priority` number first), then rule order. The result is deterministic and never exceeds available funds.

### KYC tiers

| KYC status | Max salary event | Beneficiary disbursement |
|---|---|---|
| `VERIFIED` | no tier limit | allowed |
| anything else | `KYC_UNVERIFIED_MAX_SALARY_KOBO` (default ₦50,000) | blocked (rules rejected and execution refused) |

---

## Payment integration — HePaid (sandbox)

Implemented in `src/providers/payment/hepaid.adapter.ts` using the documented test environment `https://hepaid-be-dev-14573850302.europe-west1.run.app` ([docs](https://hepaid-docs.tobee.dev/)). Every amount is sent as an integer in minor units.

| Capability | HePaid endpoint used |
|---|---|
| Dedicated collection account | `POST /v1/wallets` (reserves a funding account with account numbers) |
| Incoming payment verification | `POST /v1/transactions/{reference}/verify` with a fresh `Idempotency-Key` (asks the gateway for the settled transaction, including `fee` and `feePaidBy`) |
| Bank account name enquiry | `GET /v1/banks/resolve?currency=NGN&bankCode=&accountNumber=` |
| Banks list (adapter) | `GET /v1/banks` |
| Transfer initiation | `POST /v1/transfers` with `Idempotency-Key`, `sourceWallet` = the user's collection wallet reference |
| Transfer status | `GET /v1/transfers/{reference}` |
| Pay-in detection without webhooks | `GET /v1/wallets/{reference}/transactions` (statement), then `POST /v1/transactions/{reference}/verify` for top-ups or `GET /v1/wallet-credits/{reference}` for wallet credits |
| Savings moved at the provider | `POST /v1/wallets/{savingsWallet}/credits` with `sourceWalletReference` = the collection wallet (no fee, settles at once) |
| Sandbox pay-in | `POST /v1/wallets/{collectionWallet}/credits` from the test organisation balance |
| Webhooks | `wallet.credited`, `virtual_account.credited`, `transfer.succeeded`, `transfer.failed`, `transfer.reversed`, `ping` |

Webhook signature: `HePaid-Signature: t=<unix>,v1=<hex>` is checked as HMAC-SHA256 of `"{t}.{raw body}"` with `HEPAID_WEBHOOK_SECRET` (full `whsec_…` value), in constant time, with a 300-second tolerance. The raw request bytes are preserved by a custom JSON content-type parser.

**Fee accounting (per HePaid docs):** a `wallet.credited` top-up credits `amountPaid - fee` when `feePaidBy` is `Recipient`; when `feePaidBy` is `Organization` the whole `amountPaid` is credited and the fee comes off the organization's own HePaid balance. `virtual_account.credited` credits `amountPaid - fee`. Missing or malformed fee fields (non-integer kobo, non-zero fee without a valid `feePaidBy`, fee above `amountPaid`) are rejected as a permanent failure and never treated as available money. When the recipient bears the fee, the ledger posts the gross receipt, an immediately cleared `SYSTEM:PROVIDER_FEE_CLEARING` leg and a `PROVIDER_FEE` journal; `SalaryEvent` stores `amount`, `amountPaid`, `fee`, `feePaidBy` and `creditedAmount`.

**Retry and recovery:** HePaid retries any non-2xx answer up to 8 times over about 10 minutes. A transient verification/provider/database error stores the event in `RETRYING` with exponential backoff and returns HTTP 503. A periodic internal recovery job (every 30 seconds in `src/server.ts`) also processes due `RECEIVED`/`RETRYING` events, so events recover even if provider retries stop or the process restarts. Permanent errors (invalid signature/payload, definitive provider rejection, amount mismatch) do not retry. All processing is idempotent through unique salary, execution, transfer and journal references.

**How a salary arrives (three paths, one result).** A pay-in to the collection wallet is picked up by (1) the signed `wallet.credited` webhook, (2) the statement sync, which reads the wallet's HePaid statement and runs on the scheduled tick and on `POST /collection-accounts/:id/sync`, or (3) `POST /salary-events/verify` with the provider reference. Every path confirms the payment with HePaid before any money is recognised, and the provider reference is unique per salary event, so a payment is registered and split exactly once whichever path sees it first.

**Sandbox pay-in.** Bank transfers into the sandbox funding accounts come from Monnify's bank simulator. To make the demo self-contained, `POST /collection-accounts/:id/simulate-payin` credits the collection wallet from the HePaid **test** organisation balance (a real HePaid wallet credit, no real money), writes an audit log and runs the same sync, so the split executes automatically. It only exists with an `hp_test_` key and `SANDBOX_SIMULATION_ENABLED=true`, and only on the caller's own account.

**Savings through the payment sandbox.** A savings wallet created with an `identity` (or later via `POST /wallets/:id/provider-wallet`) is backed by its own HePaid wallet. When a split allocates to it, the ledger records the savings and PaySplit moves the same amount from the collection wallet into that HePaid wallet with an idempotent wallet credit (`pssv_<allocationId>` is both the reference and the `Idempotency-Key`). An ambiguous outcome stays `PENDING` and the scheduled tick retries it; a duplicate reference is confirmed by looking the credit up, so savings are never moved twice. Savings wallets without a HePaid wallet are held in the collection wallet and tracked in the ledger.

> The adapter has been exercised against the live HePaid test environment with the issued test key (product check, balances, banks, wallet creation, wallet statements, wallet credits). Automated tests use an in-memory HePaid double that reuses the real signature verification.

## KYC integration — Dojah

Implemented in `src/providers/kyc/dojah.adapter.ts` ([docs](https://docs.dojah.io/)).

| Capability | Dojah endpoint |
|---|---|
| NIN lookup | `GET /api/v1/kyc/nin?nin=` |
| BVN validation | `GET /api/v1/kyc/bvn?bvn=&first_name=&last_name=&dob=` |
| Liveness | `POST /api/v1/ml/liveness` with `{ image }` |
| Callback (optional) | `POST /api/v1/webhooks/dojah` with `X-Dojah-Signature` |

Auth headers are `Authorization: <secret key>` (raw, no Bearer) and `AppId`. A user becomes `VERIFIED` only when at least one ID check (NIN or BVN) is `VERIFIED` and the liveness check is `VERIFIED`. Provider errors are returned as `503 kyc_provider_error`; the verification stays `PENDING` and the user is never auto-approved.

> No Dojah credentials were available in the build environment. The adapter follows the documented request/response formats and was tested with a fake KYC provider. Live sandbox calls were **not** executed.

## Email — ZeptoMail SMTP

`src/services/email.service.ts` uses nodemailer with `ZEPTOMAIL_SMTP_HOST/PORT/USER/PASS`. Templates recorded in `EmailLog`: `welcome_verify_email`, `password_reset`, `kyc_result`, `salary_received`, `split_completed`, `transfer_failed`. With `EMAIL_DRIVER=console` emails are logged (never containing secrets or raw identity numbers) and recorded as `SKIPPED`; with `smtp` delivery errors are recorded as `FAILED` and never propagate to financial code. The live deployment uses `EMAIL_DRIVER=smtp` with the issued ZeptoMail credentials (`smtp.zeptomail.com:587`, sender `@talentnation.ai`), stored as sensitive Vercel variables.

---

## Ledger and reconciliation invariant

Double-entry accounts (`LedgerAccount`):

- `SYSTEM:PROVIDER_FLOAT` (ASSET) — cash held at HePaid
- `SYSTEM:PROVIDER_FEE_CLEARING` (LIABILITY) — HePaid fees deducted from incoming credits, cleared immediately
- `SYSTEM:TRANSFER_CLEARING` (LIABILITY) — funds reserved for pending transfers
- `USER:<userId>:RETAINED` (LIABILITY) — retained salary balance
- `WALLET:<walletId>` (LIABILITY) — savings wallet balance

Journals (`JournalEntry` + `LedgerPosting`) are always balanced (`sum(debits) == sum(credits)`) and are written inside the same database transaction as the state change they describe:

| Event | Debit | Credit |
|---|---|---|
| Salary received (net credited) | `SYSTEM:PROVIDER_FLOAT` | `USER:<id>:RETAINED` |
| Salary received with recipient-paid fee | `SYSTEM:PROVIDER_FLOAT` (gross) | `USER:<id>:RETAINED` (net) + `SYSTEM:PROVIDER_FEE_CLEARING` (fee) |
| Provider fee settlement (`PROVIDER_FEE`) | `SYSTEM:PROVIDER_FEE_CLEARING` | `SYSTEM:PROVIDER_FLOAT` |
| Wallet allocation | `USER:<id>:RETAINED` | `WALLET:<walletId>` |
| Beneficiary transfer initiated | `USER:<id>:RETAINED` | `SYSTEM:TRANSFER_CLEARING` |
| Transfer succeeded | `SYSTEM:TRANSFER_CLEARING` | `SYSTEM:PROVIDER_FLOAT` |
| Transfer failed (pending) | `SYSTEM:TRANSFER_CLEARING` | `USER:<id>:RETAINED` |
| Transfer reversed (after success) | `SYSTEM:PROVIDER_FLOAT` | `USER:<id>:RETAINED` |

Execution-level invariant (enforced in `recomputeExecution`):

```
totalAmount = savingsCompleted + beneficiaryCompleted + retained + reservedForPendingTransfers
```

Failed transfers are returned to `retained`, so the identity always holds. Wallet cached balances are reconciled against their ledger accounts (`GET /wallets/:id/balance`, `GET /admin/ledger/reconcile`).

---

## Security

- bcrypt password hashing; password never returned or logged.
- JWT access tokens (15 min default) + opaque 48-byte refresh tokens stored as SHA-256 hashes with rotation and family revocation on reuse.
- Auth decorator reloads the user from the database on every request, so deactivated accounts and KYC/role changes take effect immediately.
- Every user-owned resource is queried with `userId` scoping; cross-user access returns `404`.
- Zod validation on every route; `Idempotency-Key` support on manual execution; unique DB constraints prevent duplicate webhooks, salary events, executions and transfers.
- Rate limiting (`@fastify/rate-limit`, global 300/min, stricter on auth routes), Helmet security headers, configurable CORS.
- Webhook HMAC verification over raw bytes before parsing/storing; event ids stored for replay protection.
- Sensitive identifiers (NIN/BVN) stored only as HMAC-SHA256 with `HASH_PEPPER` plus last 4 digits; identity passed to HePaid on account creation is not stored.
- Audit log for key operations; structured logs with redaction of authorization headers, passwords and identity numbers.
- Secrets only via environment variables; `.env` gitignored.

---

## Testing

```bash
npm run test:unit         # 23 unit tests (split engine + HePaid fee helpers; no database)
npm run test:integration  # 37 integration tests against embedded PostgreSQL
npm test                  # all 60 tests
npm run typecheck
npm run lint
npm run build
```

The integration suite starts a disposable embedded PostgreSQL on port 5434, runs `prisma migrate deploy`, and drives the real Fastify app through `app.inject()` with an in-memory HePaid double (signature verification uses the real adapter code) and a fake Dojah provider.

Covered scenarios include: registration/login/refresh rotation/reuse detection/logout/password reset/email verification/RBAC; ownership isolation; KYC verification states, raw identifier non-storage, provider outage handling and tier limits; collection accounts; wallet and beneficiary CRUD and validation; split rule CRUD/preview; the ₦600,000 mixed example; rounding and determinism; insufficient funds and invalid rules; HePaid recipient-paid, sender-paid, zero and malformed fee handling and net-credited distribution; webhook signature rejection, invalid payloads, duplicate and concurrent deliveries, provider outages/timeouts, database failure, durable retry and recovery after restart; duplicate salary references; pending transfer success/failure/reversal; definitive vs ambiguous provider errors and reconcile; ledger balance and wallet reconciliation; notifications; statements, balances and dashboard; salary cycles.

**Last run result:** `Test Files 9 passed (9)`, `Tests 60 passed (60)`.

---

## Deployment

Deployment configuration is included: [Dockerfile](Dockerfile), [render.yaml](render.yaml) (Render Blueprint: web service + free PostgreSQL), [docker-compose.yml](docker-compose.yml) for a self-hosted run.

**Live deployment:** https://paysplit-backend-weld.vercel.app (Vercel serverless, Node 22, `iad1`) backed by a Neon serverless PostgreSQL database.

| URL | Purpose |
|---|---|
| https://paysplit-backend-weld.vercel.app/health | Health and database check |
| https://paysplit-backend-weld.vercel.app/docs | Swagger UI |
| https://paysplit-backend-weld.vercel.app/docs/json | OpenAPI JSON |
| https://paysplit-backend-weld.vercel.app/api/v1 | API base path |

How it is deployed: [api/index.mjs](api/index.mjs) wraps the compiled Fastify app as a Vercel function, and [vercel.json](vercel.json) runs `prisma generate`, `prisma migrate deploy` (using `DATABASE_URL_UNPOOLED`) and `tsc` on every build. Because serverless functions don't keep a background timer, a daily Vercel Cron calls `/api/v1/cron/tick` (protected by `CRON_SECRET`) to run the salary-cycle scheduler. Required environment variables are listed in [Quick start](#quick-start-local); secrets are stored as sensitive Vercel variables and are never committed. The Dockerfile and Render Blueprint remain available for container hosting; see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

---

## Demonstration

A 3–5 minute demo script with curl commands is in [docs/DEMO.md](docs/DEMO.md). It covers registration, KYC, collection account, wallet/beneficiary creation, split rule setup, verified salary payment, automatic split, transaction history, remaining balance and duplicate execution prevention.

---

## Known limitations and blockers

| Item | Status | Notes |
|---|---|---|
| HePaid webhook secret | Needs console access | `HEPAID_WEBHOOK_SECRET` comes from the HePaid console (Products → Webhooks). Without it, pay-ins are still detected by the statement sync on the scheduled tick or `POST /collection-accounts/:id/sync`. |
| Dojah live sandbox calls | Awaiting Dojah account activation | The adapter (NIN, BVN, liveness) is implemented from Dojah's docs and covered by tests with a provider double. A Dojah sandbox account has been requested and Dojah activates new accounts within about 24 hours; once `DOJAH_APP_ID` and `DOJAH_SECRET_KEY` are set on Vercel, verification runs live with no code change. Until then no live user can reach `VERIFIED`, so beneficiary transfers are demonstrated in the automated tests rather than on the live API. |
| Liveness selfie data | Not stored | Only the verification result is stored. Liveness is a single check; face-match against the ID photo is not combined by the engine. |
| Transfer creation source | HePaid wallet balance | Transfers use `sourceWallet` = the user's collection wallet reference. In HePaid test mode transfers require the product/organization balance at the gateway to be funded; insufficient provider balance is treated as a definitive transfer failure and reversed to retained. |
| Provider callback for Dojah | Optional | Direct NIN/BVN/liveness calls update verification synchronously; the callback endpoint is available for hosted-flow references. |
| Rate limits | In-memory store | `@fastify/rate-limit` uses per-instance memory. For multi-instance deployments back it with Redis. |

---

## Repository layout

```
prisma/               Prisma schema, SQL migrations, optional admin seed
src/
  app.ts              Fastify app factory (plugins, swagger, routes, error handling)
  server.ts           HTTP server entrypoint + graceful shutdown
  config/env.ts       Zod-validated environment configuration
  lib/                errors, money, crypto, serialization, prisma client
  providers/
    payment/          PaymentProvider interface + HePaidAdapter
    kyc/              KycProvider interface + DojahAdapter
  services/           LedgerService, EmailService
  modules/
    auth/             authentication service + routes
    kyc/              KYC service + routes
    accounts/         collection accounts
    wallets/          wallet CRUD + reconciliation
    beneficiaries/    beneficiary CRUD + bank validation
    splits/           pure split engine, rule service + routes
    salary/           salary events, execution, transfers, reconciliation
    transactions/     transactions, balances, statements, dashboard
    webhooks/         HePaid/Dojah webhook verification and processing
    scheduling/       salary schedules, cycles, admin ledger endpoints
  plugins/auth.ts     authenticate / requireAdmin decorators
tests/
  unit/               split engine tests
  integration/        API + database tests
  helpers/            fake providers, test app factory
scripts/              local embedded PostgreSQL, OpenAPI export, Postman generator
docs/                 architecture, deployment, demo, curl examples, OpenAPI, Postman
```

Documentation files: [README.md](README.md), [TOOL-CHOICE.md](TOOL-CHOICE.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), [docs/DEMO.md](docs/DEMO.md), [docs/curl-examples.md](docs/curl-examples.md), [docs/openapi.json](docs/openapi.json), [docs/postman_collection.json](docs/postman_collection.json), [.env.example](.env.example).
