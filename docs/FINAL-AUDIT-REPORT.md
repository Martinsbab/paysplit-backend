# PaySplit Backend — Final Audit Remediation Report

This report covers the original independent audit findings, Phase 1 (financial correctness) and Phase 2 (remaining audit findings and webhook administration). Status is based on the actual code, migrations and test runs in this repository. No live provider sandbox calls, no real money movement and no public deployment were performed.

## Status summary

| Finding | Area | Status | Notes |
|---|---|---|---|
| H1 | Docker/Render deployment | **Implemented, not image-built** | Dockerfile rewritten: multi-stage, production deps only, Prisma Client generated in runtime image, schema/migrations included, non-root user, migrations before start, graceful shutdown, healthcheck. `render.yaml` updated (explicit CORS, `TRUST_PROXY=1`). Docker CLI unavailable in the sandbox, so a real image build was not executed. |
| H2 | HePaid fee accounting | **Resolved in Phase 1; regression tests passing** | Gross `amountPaid`, `fee`, `feePaidBy`, `creditedAmount` stored on `SalaryEvent`; net credited amount distributed; balanced `SALARY_RECEIVED` + `PROVIDER_FEE` journals with `SYSTEM:PROVIDER_FEE_CLEARING`; malformed/fractional fees rejected. Original tests remain green. |
| H3 | Transient webhook retry loss | **Resolved in Phase 1; enhanced in Phase 2** | Durable store-before-process, atomic claim, `RETRYING` state, HTTP 503 on transient failure, internal recovery worker, idempotent salary/ledger/transfer references. Phase 2 adds attempt cap, persisted exponential backoff, dead-letter (`retry_exhausted`), `WebhookAttempt` history and admin recovery. |
| H4 | Production security defaults | **Resolved locally** | Production fails fast on weak/placeholder `JWT_SECRET`/`HASH_PEPPER`, wildcard/invalid CORS, wildcard `TRUST_PROXY`, non-absolute `PUBLIC_API_URL`. `trustProxy` is explicitly configured (`false` default, hop count or IP/CIDR list). Tests cover invalid/missing production config. |
| M1 | Access-token invalidation | **Resolved** | `Session` model; access JWT carries `sid`; logout revokes current session, logout-all/password reset revoke all sessions; auth checks session validity with a short-lived cache; atomic refresh rotation with reuse detection revoking the family. Tests cover logout, logout-all, password reset, refresh after logout, concurrent refresh, replay/reuse. |
| M2 | HePaid payment verification | **Verified against docs; mocked HTTP tests added; live sandbox not tested** | Adapter uses documented `POST /v1/transactions/{reference}/verify` with Bearer secret key and a fresh UUID `Idempotency-Key`. Payment is only recognised after verification; pending/failed payments are not distributed; fee accounting preserved; 409/5xx/network/timeout are safe to retry; malformed payload is a permanent error. Direct adapter tests use controlled local HTTP responses. |
| M3 | Dojah callback authentication | **Resolved locally** | Callback requires `x-dojah-signature` = hex HMAC-SHA256 of the raw request body keyed with the per-subscription `DOJAH_WEBHOOK_SECRET` (per Dojah docs), compared in constant time. Payload validated; duplicate raw deliveries de-duplicated via `WebhookEvent`; callbacks cannot mark a user `VERIFIED` (success claims become `REQUIRES_REVIEW`); pending/rejected preserved; raw NIN/BVN never logged/stored. |
| M4 | Provider adapter test coverage | **Resolved with mocked HTTP** | Real `HePaidAdapter` and `DojahAdapter` execute against a local Node HTTP server covering auth headers, collection account, bank resolution, verify, transfer create/status, webhook signature, malformed payload, malformed JSON, HTTP errors, timeouts, fee/credited parsing; Dojah NIN/BVN/liveness, headers, parsing, rejection, outage, timeout, malformed responses, invalid credentials. No production credentials used. |
| M5 | Repeatable offline demo | **Resolved and verified** | Provider fake IDs now include a per-instance run id; demo uses a per-run id for email, references and event ids. `npm run demo` passed twice against the same persistent local database with existing data. Existing `CollectionAccount.providerReference` uniqueness constraint retained. |
| M6 | Email failure isolation | **Resolved locally** | `EmailService` accepts an injectable transport; console/warn logs no longer include recipients, bodies, tokens or SMTP credentials; failures recorded as `FAILED`. Integration test with a controlled failing SMTP transport proves financial transactions complete, notifications are recorded, salary is not marked failed, retries do not repeat financial operations. No live SMTP test. |
| Lower | Invalid enum filters | **Resolved** | Invalid `status` on salary events/transfers and invalid `type` on transactions return HTTP 400 via Zod enums. Tested. |
| Lower | Refresh-token concurrency | **Resolved** | Atomic conditional update inside a transaction; only one concurrent refresh succeeds; loser triggers family revocation. Tested. |
| Lower | Audit logging | **Resolved** | Added `salary.execute`, `transfer.initiate`, `transfer.status_change`, `transfer.reversal`, `kyc.status_change`, `kyc.callback`, `admin.webhook.retry`, `admin.salary_cycles.run`, `admin.ledger.reconcile`, `admin.transfer.reconcile`. No raw NIN/BVN, account numbers, passwords or secrets. Tested. |
| Lower | Rate limiting | **Documented, no shared store added** | In-memory `@fastify/rate-limit` per instance; limitation documented in README/ARCHITECTURE/DEPLOYMENT. No paid dependency added. Shared store recommended if scaled beyond one instance. |
| Feature | Webhook retry administration | **Implemented and tested locally** | See endpoints, authorization and retry policy below. |
| Feature | Recovery worker reliability | **Implemented** | Atomic claim and persisted schedule; in-process worker in `src/server.ts`; optional dedicated `src/worker.ts` (`npm run worker:webhooks`). Stale lock reclaim, restart recovery, multi-instance safety and attempt history tested. |

## Findings still outstanding / limitations

- **Docker image build**: not performed because Docker is unavailable in the sandbox (`docker: command not found`). Dockerfile and entrypoint were statically reviewed and type/build checks pass, but container startup, `/health`, Swagger, Prisma Client initialization inside the image and container migrations are unverified.
- **Live provider sandbox verification**: HePaid, Dojah and ZeptoMail calls were not executed against real sandboxes because credentials are unavailable. Adapter behaviour is verified only with controlled local HTTP responses / fake SMTP transports.
- **Public deployment**: not performed; no hosting credentials. Render blueprint and Docker artifacts are ready.
- **Dojah callback replay window**: Dojah does not document a timestamp or event id in the callback; replay protection is exact-body deduplication via `WebhookEvent` (SHA-256 of raw body). A replayed but differently serialized payload could be processed again; it still cannot promote a verification to `VERIFIED` from callback data. IP allowlisting of `135.119.89.106` (documented by Dojah) is recommended at the proxy/edge if the deployment platform supports it.
- **Callback promotion design**: a callback claiming success is intentionally stored as `REQUIRES_REVIEW`; hosted-flow completion that relies only on a callback needs the direct verification flow or manual review.
- **Rate limiting** is per instance and resets on restart; a shared store is not included.
- **Session revocation propagation** across multiple instances is bounded by `SESSION_CACHE_TTL_MS` (default 5 s); local revocations are immediate.
- **Prisma CLI in runtime**: `prisma` was moved from devDependencies to dependencies so `npx prisma migrate deploy` can run in the production image. This is a deliberate runtime requirement, not a development tool.
- **HePaid verify endpoint** expects a fresh `Idempotency-Key`; the adapter generates a UUID per call. If the gateway is ambiguous (timeout/5xx), the webhook stays retryable and a fresh verify is safe.

## Root causes and fixes

### H1 — Docker runtime copied wrong dependencies
- **Root cause:** previous runtime stage copied the full development `node_modules` from the `deps` stage; Prisma Client was generated only in the build stage, so the generated client was not guaranteed in runtime, and the image ran as root without healthcheck/entrypoint separation.
- **Fix:** multi-stage Dockerfile (`deps`, `build`, `runtime`). Runtime installs only production dependencies (`npm ci --omit=dev`), copies `prisma/` schema and migrations, runs `npx prisma generate` in the runtime stage, copies compiled `dist`, uses non-root `paysplit`, adds `HEALTHCHECK` on `/health`, and uses `docker-entrypoint.sh` (`prisma migrate deploy` then `exec node dist/server.js`). `render.yaml` sets explicit trust proxy/CORS and webhook policy variables.

### H2 — HePaid fee accounting
- **Root cause:** Fee fields were not parsed/stored and gross `amountPaid` was treated as distributable; provider fees were not represented in the ledger.
- **Fix (Phase 1):** parse integer minor units and `feePaidBy`; compute credited amount per HePaid docs; store gross/fee/credited on `SalaryEvent`; distribute `creditedAmount`; balanced `SALARY_RECEIVED` and `PROVIDER_FEE` journals; reject malformed/fractional fees as permanent errors.

### H3 — Transient webhook failures lost
- **Root cause:** events were acknowledged before durable retry handling; transient provider/DB failures could be lost after provider retry budget or restart.
- **Fix (Phase 1 + Phase 2):** store event before processing; atomic DB claim (`lockedAt`, `attempts`); `RETRYING` + HTTP 503 for transient failures; persisted `nextAttemptAt` exponential backoff; recovery worker in-process (and optional dedicated process); stale lock reclaim; capped attempts with dead-letter `FAILED`/`retry_exhausted`; per-attempt `WebhookAttempt` history; idempotent salary/execution/transfer/journal references.

### H4 — Insecure production defaults
- **Root cause:** development defaults for `JWT_SECRET`, `HASH_PEPPER`, CORS `*`, and `trustProxy: true` could run in production.
- **Fix:** strict production validation in `src/config/env.ts`; explicit CORS origins (validated bare http(s) origins); explicit `TRUST_PROXY` parsing (hop count or IP/CIDR list, wildcard rejected in production); app uses configured trust proxy. Tests cover missing/invalid production config and env parsing.

### M1 — Access tokens stayed valid after logout/reset
- **Root cause:** access JWTs were stateless and only checked user existence/active state; refresh revocation did not invalidate access tokens.
- **Fix:** `Session` table and `sid` claim; logout revokes current session; logout-all/password reset revoke all sessions; auth plugin checks session validity via a TTL cache with immediate local invalidation; refresh rotation made atomic and reuse/race revokes the session family.

### M2 — HePaid payment verification
- **Root cause/risk:** verification endpoint clarity, fee handling and ambiguous response handling needed direct validation.
- **Fix:** confirmed adapter uses documented `POST /v1/transactions/{reference}/verify` with Bearer secret key and fresh UUID `Idempotency-Key`; only succeeded verified payments are registered; webhook amount must match verified amount; 409 treated as non-definitive; malformed provider payload is definitive/permanent. Direct adapter tests added.

### M3 — Dojah callback static secret
- **Root cause:** callback compared header directly to secret and trusted a status field to mark users verified.
- **Fix:** documented HMAC-SHA256 of raw body with `DOJAH_WEBHOOK_SECRET`, constant-time compare; raw body parser; payload validation; replay dedupe; never promote to `VERIFIED` from callback status (maps success claims to `REQUIRES_REVIEW`); audit records without PII.

### M4 — Provider adapter test coverage
- **Root cause:** only fakes covered most flows; adapters lacked direct tests.
- **Fix:** `tests/unit/adapters.test.ts` executes real adapters against a local HTTP server for both providers, including error/timeout/malformed cases.

### M5 — Demo non-repeatability
- **Root cause:** provider IDs reused fixed/date-based values that could collide with older database records.
- **Fix:** per-instance run id in fake provider IDs; unique per-run ids in demo; verified two consecutive runs against the same existing local database.

### M6 — Email failure logging/isolation
- **Root cause:** email failures were already non-throwing but lacked proof and console logging included full body/recipient; no injectable transport for failure tests.
- **Fix:** injectable transport for tests; log only template/subject or template/error class; record failures in `EmailLog`; integration test proves isolation and no repeated financial operations; no credentials/bodies logged.

### Lower findings
- Invalid enum filters previously passed strings to Prisma causing 500; now Zod enums return 400.
- Concurrent refresh could both succeed; now conditional atomic update ensures one winner and reuse detection revokes family.
- Audit log expanded for financial/admin/KYC actions.
- Rate limiter limitation documented.

## Webhook retry policy and administration

- **Retry policy:** `WEBHOOK_MAX_ATTEMPTS` (default 8), exponential backoff `min(WEBHOOK_MAX_BACKOFF_MS, WEBHOOK_BASE_BACKOFF_MS * 2^(attempts-1))` (default 5 s → 15 min cap), stale lock `WEBHOOK_STALE_LOCK_MS` (default 120 s), recovery interval `WEBHOOK_RECOVERY_INTERVAL_MS` (default 30 s), max manual retries `WEBHOOK_MAX_MANUAL_RETRIES` (default 5).
- **Terminal state:** exhausted transient failures become `FAILED` with `errorCategory = retry_exhausted`; permanent invalid signatures/payloads/business failures become `FAILED` without automatic retry.
- **Endpoints (ADMIN only):**
  - `GET /api/v1/admin/webhooks` — paginated/filterable metadata.
  - `GET /api/v1/admin/webhooks/summary` — operational counts and flagged events (no bulk retry).
  - `GET /api/v1/admin/webhooks/:id` — redacted diagnostics and processing history.
  - `POST /api/v1/admin/webhooks/:id/retry` — explicit retry with required reason; audited; uses same idempotent pipeline; refuses locked/non-retryable/limit-reached events.
- **Authorization:** route `requireAdmin` plus `AdminWebhookService.assertAdmin` database role check; tests prove ordinary users cannot list/detail/retry/summary and direct service calls are rejected.
- **Worker:** in-process recovery in `src/server.ts`; optional dedicated `src/worker.ts` documented as `npm run worker:webhooks`. PostgreSQL atomic claims make multi-instance processing safe.

## Database migrations

1. `prisma/migrations/20261218121303_init` (existing initial schema)
2. `prisma/migrations/20261218140000_financial_correctness_phase_1` (existing Phase 1: fee fields, `PROVIDER_FEE`, `RETRYING`, webhook retry columns)
3. `prisma/migrations/20261218170000_phase2_audit_webhook_admin` (new: `Session`, `WebhookEvent` admin/retry columns, `WebhookAttempt`)
   - Additive and backward-compatible; no destructive changes; existing rows get defaults.

## Verification results

- `npx vitest run` — **15 files passed, 97 tests passed** (41 unit + 56 integration).
- `npm run lint` — exit 0.
- `npx tsc --noEmit` — exit 0.
- `npm run build` — exit 0.
- `npm run demo` — exit 0, all assertions passed, run twice against the same persistent local database.
- Docker build/run — **not performed** (Docker CLI unavailable).
- Live HePaid/Dojah/ZeptoMail sandbox — **not performed** (no credentials).
- Public deployment — **not performed**.

## Final delivery classification

| Item | Classification |
|---|---|
| H1 Dockerfile/entrypoint/render config | Implemented; statically checked; **not image-built** |
| H2, H3, M1, M2, M3, M4, M5, M6, lower findings, admin webhook feature | Implemented and tested locally |
| Provider HTTP behaviour | Tested with mocked/controlled local HTTP responses (real adapter code) |
| Real provider sandbox | **Not tested** — credentials unavailable |
| Email failure handling | Tested with controlled failing SMTP transport; live SMTP not tested |
| Docker container runtime | **Not tested** — Docker unavailable |
| Public deployment | **Not deployed** |
