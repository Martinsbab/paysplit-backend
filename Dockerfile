# syntax=docker/dockerfile:1

# --- Dependencies (including build tooling) --------------------------------
FROM node:22-alpine AS deps
WORKDIR /app
RUN apk add --no-cache openssl
COPY package.json package-lock.json ./
RUN npm ci

# --- Build stage: generate Prisma Client and compile TypeScript -------------
FROM node:22-alpine AS build
WORKDIR /app
RUN apk add --no-cache openssl
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx prisma generate && npm run build

# --- Runtime image: production deps only, generated client, non-root user ---
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN apk add --no-cache openssl \
  && addgroup -S paysplit \
  && adduser -S paysplit -G paysplit

# Production dependencies only (prisma CLI is a production dependency because
# it runs `migrate deploy` at startup; TypeScript, ESLint and Vitest are not).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Prisma schema and migrations must be present at runtime, and the Prisma
# Client is generated inside the runtime image against that schema.
COPY prisma ./prisma
RUN npx prisma generate

COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh && chown -R paysplit:paysplit /app

USER paysplit
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/health" || exit 1

ENTRYPOINT ["./docker-entrypoint.sh"]
