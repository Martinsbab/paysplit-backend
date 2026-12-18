# Tool Choice and Engineering Decisions

This document explains the technology decisions for the PaySplit backend, what alternatives were considered, and the trade-offs made under the four-hour delivery constraint.

## Summary

| Concern | Choice | Why |
|---|---|---|
| Language / runtime | TypeScript on Node.js 22 | Preferred stack; strong typing across money, provider payloads and API schemas; shared types between services and routes. |
| Web framework | Fastify 5 | Fast to build, first-class JSON schema/OpenAPI support, built-in plugin encapsulation, low overhead, excellent test injection (`app.inject`) without opening ports. |
| Architecture | Modular monolith | One deployable with clear module boundaries (routes → service → Prisma). Avoids microservice infrastructure and distributed-transaction problems while keeping ownership clear. |
| Database | PostgreSQL 16 | Strong constraints, transactions and `BIGINT` for kobo; free tiers widely available; Prisma support. |
| ORM / migrations | Prisma 6 | Type-safe queries, declarative schema, SQL migration history, `$transaction` for atomic ledger + state changes. |
| Validation | Zod + `fastify-type-provider-zod` | One schema validates input and generates OpenAPI; avoids drift between docs and code. |
| Auth | Own implementation: bcrypt + JWT access tokens + rotating opaque refresh tokens | Requirement demanded real authentication without a fake login. A managed identity provider would add an external account blocker and is unnecessary for email/password auth. Refresh tokens are random 48-byte values stored hashed, with rotation and family revocation on reuse. Access tokens are short-lived JWTs. |
| Payments | HePaid sandbox via `PaymentProvider` adapter | Required provider. The interface isolates all HePaid-specific details (base URL, envelope, PascalCase statuses, wallet funding accounts, `Idempotency-Key`, signature format). Tests use an in-memory implementation of the same interface. |
| KYC | Dojah via `KycProvider` adapter | Preferred Nigerian provider. Covers NIN lookup, BVN validation and liveness. Adapter keeps provider response handling separate from verification state logic. |
| Email | ZeptoMail SMTP via nodemailer | Required provider. SMTP keeps the integration simple and provider-portable; a console driver is used for local runs and tests. |
| Testing | Vitest + embedded PostgreSQL | Vitest runs TypeScript directly and is fast. Embedded PostgreSQL gives real Postgres semantics (transactions, unique constraints, BigInt) without Docker in the sandbox. |
| API docs | `@fastify/swagger` + Swagger UI + exported `docs/openapi.json` | Live interactive docs at `/docs`, machine-readable spec in the repo, Postman collection generated from it. |
| Hosting | Vercel (free Hobby plan) serverless function + Vercel Cron | Free, deploys straight from the GitHub repo, keeps secrets as sensitive environment variables, and gives a public HTTPS URL. `api/index.mjs` reuses the compiled Fastify app; a daily Vercel Cron calls `/api/v1/cron/tick` because serverless functions have no background timers. |
| Production database | Neon serverless PostgreSQL (free, via Vercel Storage) | Real PostgreSQL with branching and scale-to-zero on the free tier; the Vercel integration injects `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (used for `prisma migrate deploy` during each build). |
| Pay-in detection | HePaid webhooks **and** statement sync | Webhooks are fastest, but need a console-issued signing secret. The sync reads the wallet statement and confirms each credit with HePaid, so salaries are still picked up if a webhook is lost or not configured. Unique provider references make both paths safe together. |
| Deployment config (alternative) | Dockerfile + Render Blueprint + docker-compose | Kept for container hosting: Render's Blueprint provisions PostgreSQL and a Docker web service from one file; the Dockerfile runs on Railway/Fly/any container host. |

## Key design decisions

### 1. Integer kobo everywhere
All money is `BigInt` in TypeScript and `BIGINT` in PostgreSQL. API request/response fields that carry money are integers in kobo. Percentage values use basis points (`10000 = 100%`) so even rule configuration contains no floating point. `formatNaira` is only used for human-readable email text.

### 2. Split engine as a pure function
`computeSplit(amount, items, limits)` has no database or network access. That makes rounding, limits and invariants cheap to exhaustively unit test and deterministic across processes. The service snapshots the computation into `SplitExecution.allocationSnapshot` before any movement, so later rule edits cannot rewrite history.

Rounding algorithm: largest remainder with priority tie-break. Each percentage gets `floor(amount * bps / 10000)`; the leftover kobo (bounded by the number of percentage rules) go to the largest fractional remainders, ties by priority then rule order.

### 3. Two-phase execution (money transaction, then provider calls)
External transfer calls cannot be inside a long database transaction safely. Execution therefore works in two phases:

1. **One database transaction** claims the salary event (`VERIFIED → PROCESSING` with a conditional update), posts the salary journal, creates the execution and allocations, credits wallets with wallet transactions, creates `PENDING` transfer rows and reserves their funds in `TRANSFER_CLEARING`. At this point the money is fully accounted for even if the process crashes.
2. **Provider calls** happen after commit. Each transfer uses a deterministic `Idempotency-Key` and `providerReference`, so retries are safe. Definitive rejections are failed and reversed to retained. Ambiguous errors leave the transfer `PENDING` with funds reserved, and `POST /transfers/:id/reconcile` (or a webhook) resolves it later.

### 4. Ledger as the source of financial truth
Every state change writes a balanced `JournalEntry` with unique `reference` (`salary:<id>:received`, `exec:<id>:alloc:<item>`, `transfer:<id>:initiated`, `transfer:<id>:completed`, `transfer:<id>:failed`, `transfer:<id>:reversed`). Posting is idempotent by reference, which makes webhook retries and reconcile loops safe. Wallet balances are cached columns updated in the same transaction and independently verifiable against ledger accounts.

### 5. Webhooks verified against raw bytes
A custom JSON content-type parser stores the exact request body string on the request. `HePaidAdapter.verifyWebhookSignature` computes HMAC-SHA256 over `"{t}.{rawBody}"`, compares in constant time and enforces a 300-second tolerance. The event id is stored with a unique constraint (`provider, eventId`) before processing, so retries and resends are ignored. Incoming credits are additionally confirmed with `GET /v1/transactions/{reference}` before any salary is recognised; the webhook alone is not trusted as proof of funds.

### 6. PII minimisation
NIN and BVN are sent to Dojah and HePaid when needed but never persisted. `KycVerification` stores an HMAC-SHA256 (`HASH_PEPPER`) and the last four digits, plus non-sensitive summary metadata. Provider responses with full identity records are not stored.

### 7. Error contract
All errors use one envelope: `{ success: false, error: { code, message, details } }` with stable snake_case codes (e.g. `validation_failed`, `invalid_credentials`, `kyc_limit_exceeded`, `collection_account_mismatch`, `idempotency_key_reused`). Unexpected 500s never leak internals.

## Alternatives considered and rejected

| Alternative | Reason not chosen |
|---|---|
| NestJS | More structure and boilerplate than needed for the time budget; Fastify's plugin system and `fastify-type-provider-zod` gave the same separation with less code. |
| Express | Weaker built-in schema/OpenAPI story and no built-in encapsulation; slower JSON handling. |
| SQLite for local/tests | Would diverge from the required PostgreSQL semantics (concurrent transactions, `BIGINT`, `FOR UPDATE`-style behaviour). Embedded PostgreSQL keeps production parity. |
| Prisma + raw SQL ledger | Prisma transactions already cover atomicity; raw SQL would increase bugs without a performance need at this scale. |
| Redis/BullMQ queues | Adds infrastructure and another failure mode; synchronous post-commit transfer initiation plus webhooks and reconcile keeps the system simpler and correct. Documented as a scalability follow-up. |
| Managed auth (Auth0/Clerk) | Requires an external account and still requires user/KYC linkage; own implementation is fully testable here. |
| Provider SDKs | HePaid has a documented REST API with an OpenAPI spec; a small typed `fetch` adapter is easier to audit and mock than adding SDKs. |

## Trade-offs and follow-ups

- Rate-limit state is in-memory per instance; use a Redis-backed store for horizontal scaling.
- Automatic transfer initiation is awaited inside the webhook request for deterministic behaviour. For high volume, respond 2xx immediately and move provider calls to a background worker (the two-phase design already supports this).
- Provider API calls use `fetch` with a 15–20 s timeout; no circuit breaker yet.
- Liveness verifies a live selfie only; matching the selfie to the ID photo is a provider/flow feature that can be added later.
