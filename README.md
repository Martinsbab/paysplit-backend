# PaySplit Backend

PaySplit is a fintech backend that automatically splits incoming salaries into savings wallets and beneficiary transfers using configurable fixed and percentage rules. Every movement is recorded in an auditable double-entry ledger. It supports separate web and mobile clients through a versioned REST API (`/api/v1`) with OpenAPI/Swagger documentation.

> **Money rule:** every NGN amount in the API, database and engine is an **integer in kobo** (1 NGN = 100 kobo). No floating-point arithmetic is used for financial calculations.

---

## Highlights

- **Authentication** — registration, login, bcrypt password hashing, short-lived JWT access tokens tied to server-side sessions, rotating refresh tokens stored hashed with atomic rotation and reuse detection, logout / logout-all, email verification, password reset, role-based access (`USER`, `ADMIN`). Access tokens are invalidated immediately on logout, logout-all and password reset; a short-lived session cache avoids a database lookup on every request while other instances observe revocations within the cache TTL.
- **KYC (Dojah adapter)** — NIN lookup, BVN validation, liveness check, verification history, provider references, optional callback endpoint, KYC states `UNVERIFIED / PENDING / VERIFIED / REJECTED / REQUIRES_REVIEW`. Raw NIN/BVN are never stored (HMAC + last 4 only).
- **Dedicated collection accounts (HePaid adapter)** — each user gets a HePaid wallet with reserved funding account numbers. Incoming credits arrive as signed `wallet.credited` webhooks (and `virtual_account.credited` is handled too).
- **Beneficiaries** — CRUD with bank-account name enquiry (`GET /v1/banks/resolve`), validation status, ownership checks.
- **Wallets** — CRUD, balance, wallet transactions, deactivation rules, ledger reconciliation.
- **Split engine** — fixed, percentage and mixed rules, priorities, active/inactive rules, previews, deterministic largest-remainder rounding in integer kobo, remaining-balance calculation, allocation snapshots.
- **Salary processing** — automatic (webhook → verify with provider → ownership check → duplicate protection → salary record → split → transfers → ledger → notifications) and manual (client supplies only a provider payment reference; the provider decides the amount and status). Only the net credited amount (`amountPaid` minus HePaid's fee when the recipient bears it) is distributable.
- **Durable webhooks** — HePaid events are stored before processing, claimed atomically, and retried with persisted exponential backoff on transient provider/database failures (HTTP 503 to HePaid plus a periodic recovery worker that recovers events after outages and restarts). Retries are capped by a configurable maximum attempt count and dead-lettered as `FAILED` with category `retry_exhausted`; permanent validation failures are recorded as `FAILED` without retrying or moving funds. Every attempt is stored in a `WebhookAttempt` history.
- **Double-entry ledger** — balanced journals for salary received, HePaid provider fees, wallet allocations, beneficiary transfer initiation, completion, failure reversals and reversals. Posted records are never deleted. Idempotent by unique journal reference.
- **Transfer lifecycle** — `PENDING → PROCESSING → SUCCEEDED / FAILED / REVERSED`; pending transfers stay pending until confirmed; safe retries via provider `Idempotency-Key` and a reconcile endpoint.
- **Salary schedules / cycles** — monthly expected dates, due checks and cycle records. A scheduled date is never proof that funds arrived; only verified incoming payments fund distributions.
- **Transactions, statements, balances, dashboard** — history, details, wallet balances, statement data with opening/closing balances, financial summary.
- **Notifications** — transactional email through ZeptoMail SMTP (nodemailer) with a console driver for local development. Email failures never roll back financial operations.
- **Administrative webhook tools (ADMIN only)** — `GET /admin/webhooks`, `GET /admin/webhooks/:id`, `GET /admin/webhooks/summary` and `POST /admin/webhooks/:id/retry`. Authorization is enforced at the route and service layers, every retry records the administrator and reason in the audit log, raw payloads are never returned by default, and manual retries use the same idempotent verification pipeline (no duplicate salary events, ledger entries or payouts). There is no unrestricted bulk retry endpoint.
- **Security** — input validation (Zod), rate limiting, explicit production CORS/secret validation, explicit trusted-proxy configuration, session-backed access-token revocation, Helmet headers, HePaid HMAC verification against raw bytes, Dojah HMAC-SHA256 callback verification in constant time with replay de-duplication, idempotency keys, expanded audit log, secret redaction in logs, safe error envelope.
- **Tests** — 97 automated tests (41 unit + 56 integration against real PostgreSQL).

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
| `JWT_SECRET` | HMAC secret for access tokens. Production requires ≥32 chars and rejects placeholders/development defaults (startup fails fast) |
| `HASH_PEPPER` | Pepper for HMAC-hashing NIN/BVN identifiers. Production requires ≥16 chars and rejects placeholders/development defaults |
| `PUBLIC_API_URL` | Public base URL used in OpenAPI servers and email links (absolute http(s) URL in production) |
| `CORS_ORIGINS` | Comma-separated explicit origins. Production rejects `*`, empty lists, paths and invalid URLs. Local default: `http://localhost:5173,http://localhost:3001` |
| `TRUST_PROXY` | Explicit trusted proxies: `false` (default), a hop count such as `1` behind Render's single proxy, or a comma-separated list of IPs/CIDRs. `true`/`*` is rejected in production so clients cannot spoof `X-Forwarded-For` to bypass IP rate limits |
| `SESSION_CACHE_TTL_MS` | Session revocation cache TTL (default 5000 ms; `0` checks PostgreSQL on every request) |
| `WEBHOOK_MAX_ATTEMPTS` | Maximum automatic processing attempts before dead-lettering (default 8) |
| `WEBHOOK_BASE_BACKOFF_MS`, `WEBHOOK_MAX_BACKOFF_MS` | Exponential retry backoff base and cap (default 5 s, 15 min) |
| `WEBHOOK_STALE_LOCK_MS` | Age after which an abandoned processing lock is reclaimed (default 2 min) |
| `WEBHOOK_RECOVERY_INTERVAL_MS` | Periodic recovery worker interval (default 30 s) |
| `WEBHOOK_MAX_MANUAL_RETRIES` | Maximum explicit administrator retries per event (default 5) |
| `HEPAID_SECRET_KEY` | HePaid test secret key (`hp_test_sk_…`) |
| `HEPAID_WEBHOOK_SECRET` | HePaid webhook endpoint signing secret (`whsec_…`) |
| `DOJAH_APP_ID`, `DOJAH_SECRET_KEY` | Dojah API credentials |
| `DOJAH_WEBHOOK_SECRET` | Dojah subscription **webhook secret** used to verify `x-dojah-signature` (not the API secret key) |
| `EMAIL_DRIVER` | `smtp` (ZeptoMail), `console` (dev logging, no bodies logged) or `none` |
| `ZEPTOMAIL_SMTP_*`, `EMAIL_FROM` | ZeptoMail SMTP credentials and sender |
| `KYC_UNVERIFIED_MAX_SALARY_KOBO` | Per-event split limit for users without VERIFIED KYC (default 5,000,000 kobo = ₦50,000) |

`.env` and `.env.*` are gitignored; only `.env.example` is committed.

---

## API overview

Base path: `/api/v1`. The complete, accurate request/response reference is the OpenAPI spec at `/docs` and [docs/openapi.json](docs/openapi.json). A generated Postman collection is at [docs/postman_collection.json](docs/postman_collection.json); runnable curl examples are in [docs/curl-examples.md](docs/curl-examples.md).

Response envelope: `{ "success": true, "data": ... }` or `{ "success": false, "error": { "code", "message", "details" } }`.

| Area | Endpoints |
|---|---|
| Auth | `POST /auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/logout-all`, `/auth/verify-email` (POST + GET), `/auth/resend-verification`, `/auth/forgot-password`, `/auth/reset-password`; `GET /auth/me` |
| KYC | `POST /kyc/nin`, `POST /kyc/bvn`, `POST /kyc/liveness`, `GET /kyc/status` |
| Collection accounts | `POST /collection-accounts`, `GET /collection-accounts`, `GET /collection-accounts/:id` |
| Wallets | `POST /wallets`, `GET /wallets`, `GET/PATCH/DELETE /wallets/:id`, `GET /wallets/:id/balance`, `GET /wallets/:id/transactions` |
| Beneficiaries | `POST /beneficiaries`, `GET /beneficiaries`, `GET/PATCH/DELETE /beneficiaries/:id`, `POST /beneficiaries/:id/validate` |
| Split rules | `POST /split-rules`, `GET /split-rules`, `GET/PUT/DELETE /split-rules/:id`, `POST /split-rules/:id/preview` |
| Salary events | `POST /salary-events/verify`, `POST /salary-events/:id/execute`, `GET /salary-events`, `GET /salary-events/:id`, `GET /split-executions`, `GET /split-executions/:id` |
| Transfers | `GET /transfers`, `GET /transfers/:id`, `POST /transfers/:id/reconcile` |
| Transactions | `GET /transactions`, `GET /transactions/:id` |
| Balances / statements | `GET /balances`, `GET /statements` |
| Dashboard | `GET /dashboard/summary` |
| Salary schedules | `PUT /salary-schedules`, `GET /salary-schedules`, `POST /salary-schedules/run-check`, `GET /salary-schedules/cycles` |
| Webhooks | `POST /webhooks/hepaid`, `POST /webhooks/dojah` |
| Admin | `POST /admin/salary-cycles/run`, `GET /admin/ledger/reconcile`, `POST /admin/transfers/:id/reconcile`, `GET /admin/webhooks`, `GET /admin/webhooks/summary`, `GET /admin/webhooks/:id`, `POST /admin/webhooks/:id/retry` |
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
| Webhooks | `wallet.credited`, `virtual_account.credited`, `transfer.succeeded`, `transfer.failed`, `transfer.reversed`, `ping` |

Webhook signature: `HePaid-Signature: t=<unix>,v1=<hex>` is checked as HMAC-SHA256 of `"{t}.{raw body}"` with `HEPAID_WEBHOOK_SECRET` (full `whsec_…` value), in constant time, with a 300-second tolerance. The raw request bytes are preserved by a custom JSON content-type parser.

**Fee accounting (per HePaid docs):** a `wallet.credited` top-up credits `amountPaid - fee` when `feePaidBy` is `Recipient`; when `feePaidBy` is `Organization` the whole `amountPaid` is credited and the fee comes off the organization's own HePaid balance. `virtual_account.credited` credits `amountPaid - fee`. Missing or malformed fee fields (non-integer kobo, non-zero fee without a valid `feePaidBy`, fee above `amountPaid`) are rejected as a permanent failure and never treated as available money. When the recipient bears the fee, the ledger posts the gross receipt, an immediately cleared `SYSTEM:PROVIDER_FEE_CLEARING` leg and a `PROVIDER_FEE` journal; `SalaryEvent` stores `amount`, `amountPaid`, `fee`, `feePaidBy` and `creditedAmount`.

**Retry and recovery:** HePaid retries any non-2xx answer up to 8 times over about 10 minutes. A transient verification/provider/database error stores the event in `RETRYING` with persisted exponential backoff and returns HTTP 503. Automatic attempts are capped by `WEBHOOK_MAX_ATTEMPTS`; once exhausted the event becomes `FAILED` with category `retry_exhausted` (dead-letter) and is not retried automatically. A periodic recovery job (every 30 seconds in `src/server.ts`, or a dedicated `npm run worker:webhooks` process) processes due `RECEIVED`/`RETRYING` events, reclaims stale locks and survives restarts. Permanent errors (invalid signature/payload, definitive provider rejection, amount mismatch) do not retry. All processing is idempotent through unique salary, execution, transfer and journal references.

> **Important:** no HePaid test API key was available in the build environment, so the adapter was written against the official documentation and tested with an in-memory provider double (including real signature verification). Live sandbox calls were **not** executed. See [Known limitations](#known-limitations-and-blockers).

## KYC integration — Dojah

Implemented in `src/providers/kyc/dojah.adapter.ts` ([docs](https://docs.dojah.io/)).

| Capability | Dojah endpoint |
|---|---|
| NIN lookup | `GET /api/v1/kyc/nin?nin=` |
| BVN validation | `GET /api/v1/kyc/bvn?bvn=&first_name=&last_name=&dob=` |
| Liveness | `POST /api/v1/ml/liveness` with `{ image }` |
| Callback (optional) | `POST /api/v1/webhooks/dojah` with `x-dojah-signature` (HMAC-SHA256 of the raw body keyed with the subscription webhook secret) |

Auth headers are `Authorization: <secret key>` (raw, no Bearer) and `AppId`. Dojah callbacks are authenticated with `x-dojah-signature`: the lowercase hex HMAC-SHA256 of the exact raw request body keyed with `DOJAH_WEBHOOK_SECRET` (the per-subscription webhook secret, not the API secret key), compared in constant time. Duplicate raw deliveries are de-duplicated through `WebhookEvent` (SHA-256 of the authenticated body). A callback can never promote a verification to `VERIFIED` from its status field: a success claim is stored as `REQUIRES_REVIEW` until direct provider verification confirms it; pending and rejected states are preserved. A user becomes `VERIFIED` only when at least one ID check (NIN or BVN) is `VERIFIED` and the liveness check is `VERIFIED`. Provider errors are returned as `503 kyc_provider_error`; the verification stays `PENDING` and the user is never auto-approved.

> No Dojah credentials were available in the build environment. The adapter follows the documented request/response formats and was tested with a fake KYC provider. Live sandbox calls were **not** executed.

## Email — ZeptoMail SMTP

`src/services/email.service.ts` uses nodemailer with `ZEPTOMAIL_SMTP_HOST/PORT/USER/PASS`. Templates recorded in `EmailLog`: `welcome_verify_email`, `password_reset`, `kyc_result`, `salary_received`, `split_completed`, `transfer_failed`. With `EMAIL_DRIVER=console` emails are logged (never containing secrets or raw identity numbers) and recorded as `SKIPPED`; with `smtp` delivery errors are recorded as `FAILED` and never propagate to financial code. No ZeptoMail credentials were available, so real SMTP delivery was **not** tested. Failure isolation is tested with a controlled failing SMTP transport: failed notifications are recorded in `EmailLog` as `FAILED`, never roll back financial transactions, never mark successful salary processing as failed, and retries never repeat financial operations. Console logs and warning logs never contain message bodies, recipient addresses, tokens or SMTP credentials.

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

## Administrative webhook monitoring and retry

All endpoints require a valid Bearer token for a user with role `ADMIN`; ordinary users receive `403 admin_required`. Authorization is checked by `app.requireAdmin` and again inside `AdminWebhookService` against the current database role, so a route mistake cannot bypass it.

| Endpoint | Purpose |
|---|---|
| `GET /api/v1/admin/webhooks` | Paginated metadata list. Filters: `status`, `eventType`, `from`, `to`, `minAttempts`, `maxAttempts`, `dueForRetry=true`, `failed=true`, `requiresInvestigation=true`. Returns event id/provider/type/status, attempts/maxAttempts, lastAttemptAt, nextAttemptAt, createdAt, processedAt, lastErrorCategory, locked/lockStale, manual retry metadata. Never returns raw payloads. |
| `GET /api/v1/admin/webhooks/summary` | Counts for awaiting retry, due now, stuck in processing (stale lock), permanently failed, retry exhausted and requiring manual investigation, plus up to 20 flagged events. No bulk retry endpoint exists. |
| `GET /api/v1/admin/webhooks/:id` | Safe diagnostic detail: metadata, redacted payload summary, processing history, attempt count, error category, retry schedule, related salary event/transfer reference. Sender names/account numbers are redacted. |
| `POST /api/v1/admin/webhooks/:id/retry` | Body `{ "reason": "..." }` (3–500 chars). Only `FAILED` or `RETRYING` events that are not locked can be retried, within `WEBHOOK_MAX_MANUAL_RETRIES`. Uses the same atomic claim and idempotent verification pipeline; it cannot bypass signature/payment verification or turn a failed payment into a success. Records the administrator, reason, attempt history and audit log. Preserves the provider event ID. |

Retry policy: exponential backoff from `WEBHOOK_BASE_BACKOFF_MS` (5 s) doubling up to `WEBHOOK_MAX_BACKOFF_MS` (15 min), capped at `WEBHOOK_MAX_ATTEMPTS` (8) automatic attempts. When attempts are exhausted the event becomes `FAILED` with `errorCategory = retry_exhausted` (dead-letter) and automatic retries stop. Invalid signatures and permanently invalid payloads/business rules fail immediately without automatic retry. An administrator can inspect dead-lettered events and explicitly request a safe retry after the underlying issue is resolved; a manual retry starts a new attempt cycle (attempt count resets for the cycle, full history remains in `WebhookAttempt`).

Recovery worker: `src/server.ts` runs the recovery loop in-process every `WEBHOOK_RECOVERY_INTERVAL_MS`. For a dedicated worker, run `npm run worker:webhooks` (built `dist/worker.js`) or `npm run worker:webhooks:dev`. All instances coordinate through PostgreSQL atomic claims, `nextAttemptAt` persistence and stale-lock reclaim (`WEBHOOK_STALE_LOCK_MS`), so only one worker or delivery processes an event at a time and restarts do not lose due events.

Execution-level invariant (enforced in `recomputeExecution`):

```
totalAmount = savingsCompleted + beneficiaryCompleted + retained + reservedForPendingTransfers
```

Failed transfers are returned to `retained`, so the identity always holds. Wallet cached balances are reconciled against their ledger accounts (`GET /wallets/:id/balance`, `GET /admin/ledger/reconcile`).

---

## Security

- bcrypt password hashing; password never returned or logged.
- JWT access tokens (15 min default) carry a session id (`sid`); opaque 48-byte refresh tokens are stored as SHA-256 hashes and tied to that session. Logout revokes the current session (access + refresh tokens), logout-all and password reset revoke all sessions, and presenting a rotated refresh token revokes the whole session family. Concurrent refresh rotation is atomic (`UPDATE ... WHERE revokedAt IS NULL`); only one request can win.
- Session validity is cached in-process for `SESSION_CACHE_TTL_MS` (default 5 s) to avoid a database read on every request; local revocations clear the cache immediately and other instances converge within the TTL.
- Auth decorator still reloads the user from the database on every request, so deactivated accounts and KYC/role changes take effect immediately.
- Production configuration is validated at startup: strong `JWT_SECRET`/`HASH_PEPPER`, explicit CORS origins (no `*`), explicit `TRUST_PROXY` (no wildcard trust), absolute `PUBLIC_API_URL`. Invalid production configuration fails fast before the server listens.
- `trustProxy` is never blindly set to `true`: configure a hop count (e.g. `1` on Render) or explicit IP/CIDR list, so client-supplied `X-Forwarded-For` headers cannot bypass IP-based rate limiting.
- Admin webhook endpoints require the `ADMIN` role at the route and again in the service layer against the current database role; retries require a reason and are recorded in the audit log.
- Every user-owned resource is queried with `userId` scoping; cross-user access returns `404`.
- Zod validation on every route; `Idempotency-Key` support on manual execution; unique DB constraints prevent duplicate webhooks, salary events, executions and transfers.
- Rate limiting (`@fastify/rate-limit`, global 300/min, stricter on auth routes), Helmet security headers, configurable CORS.
- Webhook HMAC verification over raw bytes before parsing/storing; event ids stored for replay protection.
- Sensitive identifiers (NIN/BVN) stored only as HMAC-SHA256 with `HASH_PEPPER` plus last 4 digits; identity passed to HePaid on account creation is not stored.
- Audit log for key operations (`auth.*`, `kyc.submit`, `kyc.status_change`, `kyc.callback`, `salary.execute`, `transfer.initiate`, `transfer.status_change`, `transfer.reversal`, `admin.webhook.retry`, `admin.salary_cycles.run`, `admin.ledger.reconcile`, `admin.transfer.reconcile`) without raw NIN/BVN, beneficiary account numbers, passwords or secrets; structured logs with redaction of authorization headers, cookies, webhook signatures, passwords and identity numbers.
- Secrets only via environment variables; `.env` gitignored.

---

## Testing

```bash
npm run test:unit         # 41 unit tests (split engine, HePaid fee helpers, adapters vs controlled HTTP server, env validation; no database)
npm run test:integration  # 56 integration tests against embedded PostgreSQL
npm test                  # all 97 tests
npm run typecheck
npm run lint
npm run build
```

The integration suite starts a disposable embedded PostgreSQL on port 5434, runs `prisma migrate deploy`, and drives the real Fastify app through `app.inject()` with an in-memory HePaid double (signature verification uses the real adapter code) and a fake Dojah provider.

Covered scenarios include: registration/login/refresh rotation/reuse detection/logout/password reset/email verification/RBAC; ownership isolation; KYC verification states, raw identifier non-storage, provider outage handling and tier limits; collection accounts; wallet and beneficiary CRUD and validation; split rule CRUD/preview; the ₦600,000 mixed example; rounding and determinism; insufficient funds and invalid rules; HePaid recipient-paid, sender-paid, zero and malformed fee handling and net-credited distribution; webhook signature rejection, invalid payloads, duplicate and concurrent deliveries, provider outages/timeouts, database failure, durable retry and recovery after restart; duplicate salary references; pending transfer success/failure/reversal; definitive vs ambiguous provider errors and reconcile; ledger balance and wallet reconciliation; notifications; statements, balances and dashboard; salary cycles.

**Last run result:** `Test Files 15 passed (15)`, `Tests 97 passed (97)`. New Phase 2 coverage includes production configuration validation, direct HePaid/Dojah adapter tests against a real local HTTP test server, Dojah callback HMAC/replay/security tests, session invalidation and concurrent refresh tests, email failure isolation, invalid enum filters (HTTP 400), audit logging, administrative webhook authorization/monitoring/manual retry, retry exhaustion/dead-letter, stale lock recovery and worker recovery. Original Phase 1 financial correctness tests (recipient/organization fees, integer kobo, balanced fee journals, net distribution, retry recovery, duplicate/concurrent webhooks, no duplicate transfers) remain passing.

---

## Deployment

Deployment configuration is included: [Dockerfile](Dockerfile), [render.yaml](render.yaml) (Render Blueprint: web service + free PostgreSQL), [docker-compose.yml](docker-compose.yml) for a self-hosted run. The Docker image is multi-stage: production dependencies only (`npm ci --omit=dev`), Prisma Client generated inside the runtime image, schema/migrations included, non-root `paysplit` user, entrypoint runs `npx prisma migrate deploy` then `exec node dist/server.js` for graceful SIGTERM shutdown, and a `HEALTHCHECK` calls `/health`. Docker was not available in the build sandbox, so a real image build was not performed.

A **live public deployment could not be created** from the build environment because hosting providers require an authenticated account (no cloud credentials are available in the sandbox). See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for the exact blocker, verified local URLs, and step-by-step Render/Railway instructions. No live URL is claimed here because none was created.

---

## Demonstration

A 3–5 minute demo script with curl commands is in [docs/DEMO.md](docs/DEMO.md). It covers registration, KYC, collection account, wallet/beneficiary creation, split rule setup, verified salary payment, automatic split, transaction history, remaining balance and duplicate execution prevention.

---

## Known limitations and blockers

| Item | Status | Notes |
|---|---|---|
| HePaid live sandbox calls | Blocked by missing credential | Adapter implemented from official docs (including `POST /v1/transactions/{reference}/verify` and fee rules); needs `HEPAID_SECRET_KEY` and `HEPAID_WEBHOOK_SECRET` from the HePaid test console. |
| Dojah live sandbox calls | Blocked by missing credential | Adapter implemented from official docs; needs `DOJAH_APP_ID`, `DOJAH_SECRET_KEY` (sandbox base URL can be set via `DOJAH_BASE_URL=https://sandbox.dojah.io`). |
| ZeptoMail delivery | Blocked by missing credential | SMTP transport implemented; needs `ZEPTOMAIL_SMTP_USER` / `ZEPTOMAIL_SMTP_PASS`. |
| Live public deployment | Blocked by account requirement | Dockerfile + Render Blueprint provided. No hosting credentials available to the agent. |
| Liveness selfie data | Not stored | Only the verification result is stored. Liveness is a single check; face-match against the ID photo is not combined by the engine. |
| Transfer creation source | HePaid wallet balance | Transfers use `sourceWallet` = the user's collection wallet reference. In HePaid test mode transfers require the product/organization balance at the gateway to be funded; insufficient provider balance is treated as a definitive transfer failure and reversed to retained. |
| Provider callback for Dojah | Optional | Direct NIN/BVN/liveness calls update verification synchronously; the callback endpoint verifies `x-dojah-signature` (HMAC-SHA256 of raw body), deduplicates replays and never marks a user `VERIFIED` from the callback status alone (it routes success claims to `REQUIRES_REVIEW`). |
| Rate limits | In-memory store (per instance) | `@fastify/rate-limit` keeps counters in process memory. Limits are not shared across multiple instances/workers and reset on restart. The current deployment (single Render instance) does not need a paid dependency; if scaled out, add a shared store supported by `@fastify/rate-limit` (for example Redis) and set an explicit trusted proxy configuration so `X-Forwarded-For` cannot be spoofed. |
| Provider sandbox verification | Not performed | HePaid and Dojah adapters are tested directly against controlled local HTTP responses (real adapter code), but no real provider sandbox request was made because credentials are not available. |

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
