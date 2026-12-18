# Deployment

## Current status

- **Live public deployment:** NOT DEPLOYED — blocked by account requirement. The build sandbox has no credentials for any hosting provider (Render, Railway, Fly.io, etc.). No live URL is invented or claimed.
- **Verified locally:** production build (`npm run build`) starts with `node dist/server.js`; `GET /health` returned `{"status":"ok","database":"up"}`, Swagger UI returned HTTP 200 at `/docs/`, and registration worked against PostgreSQL on `http://localhost:3000`.
- **Deployment artifacts provided:** `Dockerfile`, `docker-entrypoint.sh`, `render.yaml` (Render Blueprint with managed PostgreSQL), `docker-compose.yml`.
- **Docker build:** NOT VERIFIED — the build sandbox has no Docker CLI (`docker: command not found`). The Dockerfile was inspected and fixed but a real image build/container run was not performed.

## Option 1 — Render Blueprint (recommended free option)

1. Push this repository to GitHub (`main` branch).
2. Create a Render account and open **New → Blueprint**.
3. Select the `paysplit-backend` repository. Render reads `render.yaml` and provisions:
   - `paysplit-backend` web service (Docker, free plan, health check `/health`)
   - `paysplit-db` PostgreSQL database
4. Fill in the `sync: false` environment variables in the Render dashboard:
   - `PUBLIC_API_URL` — the Render service URL, e.g. `https://paysplit-backend.onrender.com`
   - `HEPAID_SECRET_KEY` — HePaid **test** secret key (`hp_test_sk_…`) from the [HePaid test console](https://hepaid-console-dev-14573850302.europe-west1.run.app)
   - `HEPAID_WEBHOOK_SECRET` — `whsec_…` secret from a HePaid webhook endpoint pointing to `https://<service-url>/api/v1/webhooks/hepaid`
   - `DOJAH_APP_ID`, `DOJAH_SECRET_KEY` — Dojah credentials (use `DOJAH_BASE_URL=https://sandbox.dojah.io` for sandbox)
   - `DOJAH_WEBHOOK_SECRET` — the per-subscription **webhook secret** from Dojah Developers → Webhooks (Dojah signs the raw body with HMAC-SHA256 in `x-dojah-signature`; this is not the API secret key)
   - `CORS_ORIGINS` — explicit client origins (for example `https://app.example.com`). Wildcard `*` is rejected in production
   - `EMAIL_FROM`, `ZEPTOMAIL_SMTP_USER`, `ZEPTOMAIL_SMTP_PASS` — ZeptoMail SMTP details
5. Deploy. The container entrypoint runs `npx prisma migrate deploy` before starting the server. `render.yaml` sets `TRUST_PROXY=1` (one Render proxy hop), so client-spoofed `X-Forwarded-For` cannot bypass rate limiting.
6. Verify:
   - `GET https://<service-url>/health` → `{"status":"ok","database":"up",...}`
   - `GET https://<service-url>/docs` → Swagger UI
   - `GET https://<service-url>/docs/json` → OpenAPI document

Note: confirm the current free-tier terms on Render before relying on them long-term. Free web services may sleep when idle and free databases may expire.

## Option 2 — Any Docker host (Railway, Fly.io, VPS)

```bash
docker build -t paysplit-backend .
docker run -p 3000:3000 \
  -e DATABASE_URL='postgresql://user:pass@host:5432/paysplit?schema=public' \
  -e JWT_SECRET='<48+ random chars>' \
  -e HASH_PEPPER='<32+ random chars>' \
  -e PUBLIC_API_URL='https://api.example.com' \
  -e CORS_ORIGINS='https://app.example.com' \
  -e HEPAID_SECRET_KEY='hp_test_sk_...' \
  -e HEPAID_WEBHOOK_SECRET='whsec_...' \
  -e DOJAH_APP_ID='...' -e DOJAH_SECRET_KEY='...' \
  -e EMAIL_DRIVER='smtp' -e ZEPTOMAIL_SMTP_USER='...' -e ZEPTOMAIL_SMTP_PASS='...' \
  paysplit-backend
```

The image is multi-stage: production dependencies only (`npm ci --omit=dev`), Prisma Client generated inside the runtime image, `prisma/` schema and migrations copied in, non-root `paysplit` user, `HEALTHCHECK` calling `/health`, and entrypoint `./docker-entrypoint.sh` running `npx prisma migrate deploy` then `exec node dist/server.js` (graceful SIGTERM shutdown). Set the platform health check to `GET /health` and `TRUST_PROXY` to the correct hop count or proxy IP list for the host.

Optional dedicated webhook recovery worker (the API server also runs recovery in-process):

```bash
npm run worker:webhooks       # node dist/worker.js after npm run build
# or inside the image: node dist/worker.js
```

Both the API and any number of workers coordinate through PostgreSQL atomic claims; multiple instances cannot process the same event simultaneously.

Required platform steps that cannot be done from code:

1. Create a managed PostgreSQL instance and set `DATABASE_URL`.
2. Register a public HTTPS URL for HePaid webhooks: `https://<host>/api/v1/webhooks/hepaid` (HePaid requires public HTTPS, no localhost). Copy its signing secret into `HEPAID_WEBHOOK_SECRET`.
3. Set `PUBLIC_API_URL` to the public HTTPS base URL.

## Option 3 — Local with Docker Compose

```bash
export JWT_SECRET="$(openssl rand -hex 48)"
export HASH_PEPPER="$(openssl rand -hex 32)"
docker compose up --build
```

- API: `http://localhost:3000`
- PostgreSQL: `localhost:5432` (user/password/db: `paysplit`)

## Option 4 — Local without Docker (used during development)

```bash
npm install
npm run db:local   # embedded PostgreSQL on port 5433
DATABASE_URL='postgresql://paysplit:paysplit@localhost:5433/paysplit?schema=public' npx prisma migrate deploy
npm run build && npm start
```

## Database migrations

- Migrations live in `prisma/migrations/` (`20261218121303_init`, `20261218140000_financial_correctness_phase_1`, `20261218170000_phase2_audit_webhook_admin`). All migrations are additive/backward-compatible; run them before starting the new application version.
- Production/CI: `npm run prisma:migrate` (`prisma migrate deploy`).
- Development: `npm run prisma:migrate:dev -- --name <change>` after editing `prisma/schema.prisma`.
- Prisma Client: `npm run prisma:generate`.
- Optional admin seed: `SEED_ADMIN_EMAIL=... SEED_ADMIN_PASSWORD=... npx tsx prisma/seed.ts`.

## Environment checklist

| Variable | Required in production | Notes |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL |
| `JWT_SECRET` | yes | ≥32 random chars; placeholders/dev defaults rejected at startup; rotate invalidates access tokens |
| `HASH_PEPPER` | yes | ≥16 random chars; placeholders/dev defaults rejected at startup; keep stable (changing it invalidates stored identifier hashes) |
| `PUBLIC_API_URL` | yes | Public HTTPS base URL (absolute http(s) URL) |
| `CORS_ORIGINS` | yes | Explicit client origins, not `*`; invalid URLs/paths rejected |
| `TRUST_PROXY` | yes | Explicit proxy hops (Render: `1`) or IP/CIDR list; wildcard rejected in production |
| `SESSION_CACHE_TTL_MS` | optional | Default `5000`; session revocation cache TTL |
| `WEBHOOK_MAX_ATTEMPTS` | optional | Default `8` automatic attempts before dead-letter |
| `WEBHOOK_BASE_BACKOFF_MS` / `WEBHOOK_MAX_BACKOFF_MS` | optional | Default `5000` / `900000` ms |
| `WEBHOOK_STALE_LOCK_MS` | optional | Default `120000` ms |
| `WEBHOOK_RECOVERY_INTERVAL_MS` | optional | Default `30000` ms |
| `WEBHOOK_MAX_MANUAL_RETRIES` | optional | Default `5` administrator retries per event |
| `HEPAID_SECRET_KEY` | yes | Test key for sandbox |
| `HEPAID_WEBHOOK_SECRET` | yes | Webhook endpoint secret |
| `DOJAH_APP_ID`, `DOJAH_SECRET_KEY` | yes | KYC |
| `DOJAH_BASE_URL` | sandbox | `https://sandbox.dojah.io` for Dojah sandbox |
| `EMAIL_DRIVER` | yes | `smtp` |
| `EMAIL_FROM`, `ZEPTOMAIL_SMTP_*` | yes | ZeptoMail |
| `KYC_UNVERIFIED_MAX_SALARY_KOBO` | optional | Default `5000000` |

## Post-deployment smoke check

```bash
curl https://<host>/health
curl -X POST https://<host>/api/v1/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"smoke@example.com","password":"Password123","firstName":"Smoke","lastName":"Test"}'
```

Never point HePaid or Dojah to production keys for this assessment; use sandbox/test only.

## Operational notes

- Health: `GET /health` checks PostgreSQL connectivity and returns 503 when the database is down.
- Webhook monitoring: promote an administrator (`SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` or existing user promotion) and use `GET /api/v1/admin/webhooks`, `GET /api/v1/admin/webhooks/summary`, `GET /api/v1/admin/webhooks/:id` and `POST /api/v1/admin/webhooks/:id/retry` (body `{ "reason": "..." }`). There is no bulk retry endpoint.
- Rate limiting is in-memory per instance. If you scale to multiple instances, add a shared store compatible with `@fastify/rate-limit` and configure `TRUST_PROXY` explicitly.
- Docker was not available during Phase 2 verification, so the image build, container startup, health check, Swagger endpoint, Prisma Client initialization and migrations inside the container remain unverified in this environment.
- Provider sandbox calls (HePaid/Dojah/ZeptoMail) remain unverified because no credentials are available. All provider code is tested against controlled local HTTP responses and fake SMTP transports.
