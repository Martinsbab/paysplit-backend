import 'dotenv/config';
import { z } from 'zod';

const bool = (v: string | undefined, fallback: boolean) =>
  v === undefined ? fallback : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.string().default('info'),
  PUBLIC_API_URL: z.string().default('http://localhost:3000'),
  DATABASE_URL: z
    .string()
    .default('postgresql://paysplit:paysplit@localhost:5432/paysplit?schema=public'),
  JWT_SECRET: z.string().min(16).default('dev-only-jwt-secret-change-me-please'),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
  HASH_PEPPER: z.string().min(8).default('dev-only-hash-pepper-change-me'),
  CORS_ORIGINS: z.string().default('*'),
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
  SCHEDULER_ENABLED: z.string().optional(),
  CRON_SECRET: z.string().default(''),
  SANDBOX_SIMULATION_ENABLED: z.string().optional(),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().positive().default(3_600_000),
});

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
  schedulerEnabled: boolean;
  schedulerIntervalMs: number;
  cronSecret: string;
  /** Allows the sandbox pay-in simulator (only ever active with a provider test key). */
  sandboxSimulationEnabled: boolean;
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
    corsOrigins: raw.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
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
    schedulerEnabled: bool(raw.SCHEDULER_ENABLED, raw.NODE_ENV !== 'test'),
    schedulerIntervalMs: raw.SCHEDULER_INTERVAL_MS,
    cronSecret: raw.CRON_SECRET,
    sandboxSimulationEnabled: raw.SANDBOX_SIMULATION_ENABLED === 'true',
  };
  return { ...base, ...overrides };
}
