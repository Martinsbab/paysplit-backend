import 'dotenv/config';
import { z } from 'zod';

const bool = (v: string | undefined, fallback: boolean) =>
  v === undefined ? fallback : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());

const DEV_JWT_SECRET = 'dev-only-jwt-secret-change-me-please';
const DEV_HASH_PEPPER = 'dev-only-hash-pepper-change-me';
const DEV_CORS = 'http://localhost:5173,http://localhost:3001';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),
  PUBLIC_API_URL: z.string().default('http://localhost:3000'),
  DATABASE_URL: z
    .string()
    .default('postgresql://paysplit:paysplit@localhost:5432/paysplit?schema=public'),
  JWT_SECRET: z.string().default(DEV_JWT_SECRET),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  HASH_PEPPER: z.string().default(DEV_HASH_PEPPER),
  CORS_ORIGINS: z.string().default(DEV_CORS),
  TRUST_PROXY: z.string().default('false'),
  PAYMENT_PROVIDER: z.string().default('hepaid'),
  HEPAID_BASE_URL: z.string().default('https://hepaid-be-dev-14573850302.europe-west1.run.app'),
  HEPAID_SECRET_KEY: z.string().default(''),
  HEPAID_WEBHOOK_SECRET: z.string().default(''),
  KYC_PROVIDER: z.string().default('dojah'),
  DOJAH_BASE_URL: z.string().default('https://api.dojah.io'),
  DOJAH_APP_ID: z.string().default(''),
  DOJAH_SECRET_KEY: z.string().default(''),
  DOJAH_WEBHOOK_SECRET: z.string().default(''),
  EMAIL_DRIVER: z.enum(['smtp', 'console', 'none']).default('console'),
  EMAIL_FROM: z.string().default('PaySplit <no-reply@paysplit.local>'),
  ZEPTOMAIL_SMTP_HOST: z.string().default('smtp.zeptomail.com'),
  ZEPTOMAIL_SMTP_PORT: z.coerce.number().int().positive().default(587),
  ZEPTOMAIL_SMTP_USER: z.string().default(''),
  ZEPTOMAIL_SMTP_PASS: z.string().default(''),
  KYC_UNVERIFIED_MAX_SALARY_KOBO: z.coerce.number().int().positive().default(5_000_000),
  RATE_LIMIT_ENABLED: z.string().optional(),
  // Webhook retry policy (all persisted in PostgreSQL).
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(8),
  WEBHOOK_BASE_BACKOFF_MS: z.coerce.number().int().positive().default(5_000),
  WEBHOOK_MAX_BACKOFF_MS: z.coerce.number().int().positive().default(900_000),
  WEBHOOK_STALE_LOCK_MS: z.coerce.number().int().positive().default(120_000),
  WEBHOOK_RECOVERY_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
  WEBHOOK_MAX_MANUAL_RETRIES: z.coerce.number().int().min(0).max(50).default(5),
  // Session revocation cache TTL (0 disables caching and checks the DB each request).
  SESSION_CACHE_TTL_MS: z.coerce.number().int().min(0).default(5_000),
});

export type TrustProxyConfig = boolean | number | string[];

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  host: string;
  logLevel: string;
  publicApiUrl: string;
  databaseUrl: string;
  jwtSecret: string;
  jwtAccessTtlSeconds: number;
  refreshTokenTtlDays: number;
  hashPepper: string;
  corsOrigins: string[];
  trustProxy: TrustProxyConfig;
  paymentProvider: string;
  hepaidBaseUrl: string;
  hepaidSecretKey: string;
  hepaidWebhookSecret: string;
  kycProvider: string;
  dojahBaseUrl: string;
  dojahAppId: string;
  dojahSecretKey: string;
  dojahWebhookSecret: string;
  emailDriver: 'smtp' | 'console' | 'none';
  emailFrom: string;
  zeptoHost: string;
  zeptoPort: number;
  zeptoUser: string;
  zeptoPass: string;
  kycUnverifiedMaxSalaryKobo: number;
  rateLimitEnabled: boolean;
  webhookMaxAttempts: number;
  webhookBaseBackoffMs: number;
  webhookMaxBackoffMs: number;
  webhookStaleLockMs: number;
  webhookRecoveryIntervalMs: number;
  webhookMaxManualRetries: number;
  sessionCacheTtlMs: number;
}

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV4_CIDR = /^(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;

function parseTrustProxy(raw: string, nodeEnv: string): TrustProxyConfig {
  const value = raw.trim().toLowerCase();
  if (value === '' || value === 'false' || value === '0') return false;
  if (value === 'true' || value === '*') {
    // Trusting every hop lets a client spoof X-Forwarded-For and bypass
    // IP-based rate limiting. Never allow a wildcard in production.
    if (nodeEnv === 'production') {
      throw new Error('TRUST_PROXY must name explicit trusted proxies or a hop count in production.');
    }
    return true;
  }

  const entries = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length === 0) return false;
  if (entries.length === 1 && /^\d+$/.test(entries[0])) {
    const hops = Number(entries[0]);
    if (hops > 10) throw new Error('TRUST_PROXY hop count is too large.');
    return hops;
  }
  for (const entry of entries) {
    if (!IPV4.test(entry) && !IPV4_CIDR.test(entry) && !entry.includes(':')) {
      throw new Error(`TRUST_PROXY contains an invalid proxy address: ${entry}`);
    }
  }
  return entries;
}

function validateProductionConfig(config: AppConfig): void {
  if (config.nodeEnv !== 'production') return;
  const problems: string[] = [];

  if (config.jwtSecret.length < 32) {
    problems.push('JWT_SECRET must be at least 32 characters in production.');
  }
  if (
    config.jwtSecret === DEV_JWT_SECRET ||
    /change[-_]?me|dev-only|example|secret/i.test(config.jwtSecret) ||
    new Set(config.jwtSecret).size < 8
  ) {
    problems.push('JWT_SECRET uses an insecure or placeholder value.');
  }

  if (config.hashPepper.length < 16) {
    problems.push('HASH_PEPPER must be at least 16 characters in production.');
  }
  if (
    config.hashPepper === DEV_HASH_PEPPER ||
    /change[-_]?me|dev-only|example|secret/i.test(config.hashPepper) ||
    new Set(config.hashPepper).size < 8
  ) {
    problems.push('HASH_PEPPER uses an insecure or placeholder value.');
  }

  if (config.corsOrigins.length === 0) {
    problems.push('CORS_ORIGINS must list at least one explicit origin in production.');
  }
  for (const origin of config.corsOrigins) {
    if (origin === '*') {
      problems.push('CORS_ORIGINS must not contain "*" in production.');
      continue;
    }
    try {
      const url = new URL(origin);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        problems.push(`CORS_ORIGINS contains an unsupported origin: ${origin}`);
      }
      if (url.origin !== origin) {
        problems.push(`CORS_ORIGINS entries must be bare origins without paths: ${origin}`);
      }
    } catch {
      problems.push(`CORS_ORIGINS contains an invalid origin: ${origin}`);
    }
  }

  if (config.trustProxy === true) {
    problems.push('TRUST_PROXY must not trust every proxy in production.');
  }

  if (config.publicApiUrl && !/^https?:\/\//.test(config.publicApiUrl)) {
    problems.push('PUBLIC_API_URL must be an absolute http(s) URL.');
  }

  if (problems.length > 0) {
    throw new Error(`Invalid production configuration:\n- ${problems.join('\n- ')}`);
  }
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const raw = envSchema.parse(process.env);
  const base: AppConfig = {
    nodeEnv: raw.NODE_ENV,
    port: raw.PORT,
    host: raw.HOST,
    logLevel: raw.LOG_LEVEL,
    publicApiUrl: raw.PUBLIC_API_URL.replace(/\/$/, ''),
    databaseUrl: raw.DATABASE_URL,
    jwtSecret: raw.JWT_SECRET,
    jwtAccessTtlSeconds: raw.JWT_ACCESS_TTL_SECONDS,
    refreshTokenTtlDays: raw.REFRESH_TOKEN_TTL_DAYS,
    hashPepper: raw.HASH_PEPPER,
    corsOrigins: raw.CORS_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    trustProxy: parseTrustProxy(raw.TRUST_PROXY, raw.NODE_ENV),
    paymentProvider: raw.PAYMENT_PROVIDER,
    hepaidBaseUrl: raw.HEPAID_BASE_URL.replace(/\/$/, ''),
    hepaidSecretKey: raw.HEPAID_SECRET_KEY,
    hepaidWebhookSecret: raw.HEPAID_WEBHOOK_SECRET,
    kycProvider: raw.KYC_PROVIDER,
    dojahBaseUrl: raw.DOJAH_BASE_URL.replace(/\/$/, ''),
    dojahAppId: raw.DOJAH_APP_ID,
    dojahSecretKey: raw.DOJAH_SECRET_KEY,
    dojahWebhookSecret: raw.DOJAH_WEBHOOK_SECRET,
    emailDriver: raw.EMAIL_DRIVER,
    emailFrom: raw.EMAIL_FROM,
    zeptoHost: raw.ZEPTOMAIL_SMTP_HOST,
    zeptoPort: raw.ZEPTOMAIL_SMTP_PORT,
    zeptoUser: raw.ZEPTOMAIL_SMTP_USER,
    zeptoPass: raw.ZEPTOMAIL_SMTP_PASS,
    kycUnverifiedMaxSalaryKobo: raw.KYC_UNVERIFIED_MAX_SALARY_KOBO,
    rateLimitEnabled: bool(raw.RATE_LIMIT_ENABLED, raw.NODE_ENV !== 'test'),
    webhookMaxAttempts: raw.WEBHOOK_MAX_ATTEMPTS,
    webhookBaseBackoffMs: raw.WEBHOOK_BASE_BACKOFF_MS,
    webhookMaxBackoffMs: raw.WEBHOOK_MAX_BACKOFF_MS,
    webhookStaleLockMs: raw.WEBHOOK_STALE_LOCK_MS,
    webhookRecoveryIntervalMs: raw.WEBHOOK_RECOVERY_INTERVAL_MS,
    webhookMaxManualRetries: raw.WEBHOOK_MAX_MANUAL_RETRIES,
    sessionCacheTtlMs: raw.SESSION_CACHE_TTL_MS,
  };
  const resolved = { ...base, ...overrides };
  // Normalise origins again after overrides.
  if (overrides.corsOrigins) {
    resolved.corsOrigins = overrides.corsOrigins.map((s) => s.trim()).filter(Boolean);
  }
  validateProductionConfig(resolved);
  return resolved;
}
