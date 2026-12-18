# Deployment

## Current status

- **Live public deployment:** https://paysplit-backend-weld.vercel.app on Vercel (serverless function `api/index.mjs`, config in `vercel.json`) with a Neon PostgreSQL database. Migrations run during each build via `prisma migrate deploy` on `DATABASE_URL_UNPOOLED`; a daily Vercel Cron hits `/api/v1/cron/tick`.
- **Verified locally:** production build (`npm run build`) starts with `node dist/server.js`; `GET /health` returned `{"status":"ok","database":"up"}`, Swagger UI returned HTTP 200 at `/docs/`, and registration worked against PostgreSQL on `http://localhost:3000`.
- **Deployment artifacts provided:** `Dockerfile`, `render.yaml` (Render Blueprint with managed PostgreSQL), `docker-compose.yml`.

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
   - `DOJAH_WEBHOOK_SECRET` — any random string, also sent as `X-Dojah-Signature` by the caller
   - `EMAIL_FROM`, `ZEPTOMAIL_SMTP_USER`, `ZEPTOMAIL_SMTP_PASS` — ZeptoMail SMTP details
5. Deploy. The container command runs `npx prisma migrate deploy` before starting the server.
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

The image runs `npx prisma migrate deploy && node dist/server.js`. Set the platform health check to `GET /health`.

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

- Migrations live in `prisma/migrations/` (initial migration `20261218121303_init`).
- Production/CI: `npm run prisma:migrate` (`prisma migrate deploy`).
- Development: `npm run prisma:migrate:dev -- --name <change>` after editing `prisma/schema.prisma`.
- Prisma Client: `npm run prisma:generate`.
- Optional admin seed: `SEED_ADMIN_EMAIL=... SEED_ADMIN_PASSWORD=... npx tsx prisma/seed.ts`.

## Environment checklist

| Variable | Required in production | Notes |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL |
| `JWT_SECRET` | yes | 48+ random chars; rotate invalidates access tokens |
| `HASH_PEPPER` | yes | Keep stable; changing it invalidates stored identifier hashes |
| `PUBLIC_API_URL` | yes | Public HTTPS base URL |
| `CORS_ORIGINS` | yes | Explicit client origins, not `*` |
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

## Vercel + Neon (serverless)

The repo deploys to Vercel as-is (`vercel.json`, `api/index.mjs`):

1. Sign in to vercel.com with the GitHub account that owns the repo and **Add New → Project → Import** this repository. Leave the build settings as they are; `vercel.json` sets them.
2. In the project's **Storage** tab, add **Neon** (free). It sets `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (used for migrations at build time).
3. In **Settings → Environment Variables** add: `NODE_ENV=production`, `JWT_SECRET` (48+ random chars), `HASH_PEPPER`, `CRON_SECRET` (random), `PUBLIC_API_URL` (the Vercel URL), and the provider keys (`HEPAID_SECRET_KEY`, `HEPAID_WEBHOOK_SECRET`, `DOJAH_*`, `EMAIL_DRIVER=smtp`, `ZEPTOMAIL_SMTP_USER/PASS`, `EMAIL_FROM`).
4. Deploy (or redeploy after adding variables). Migrations run during the build.
5. Point the HePaid webhook endpoint at `https://<your-app>.vercel.app/api/v1/webhooks/hepaid`.

Background timers do not run on serverless, so Vercel Cron calls `GET /api/v1/cron/tick` (daily on the Hobby plan), which runs the pay-cycle check and durable webhook recovery. It is authenticated with `CRON_SECRET`.
