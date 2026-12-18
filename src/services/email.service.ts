import nodemailer, { type Transporter } from 'nodemailer';
import type { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/env.js';

export type EmailTemplate =
  | 'welcome_verify_email'
  | 'password_reset'
  | 'kyc_result'
  | 'salary_received'
  | 'split_completed'
  | 'transfer_failed';

/** Templates that also raise an in-app notification (GET /api/v1/notifications). */
const IN_APP_TEMPLATES: ReadonlySet<EmailTemplate> = new Set([
  'kyc_result',
  'salary_received',
  'split_completed',
  'transfer_failed',
]);

export interface SendEmailInput {
  to: string;
  userId?: string;
  template: EmailTemplate;
  subject: string;
  text: string;
  html?: string;
  /** Optional structured payload stored on the in-app notification (ids, amounts). */
  data?: Record<string, unknown>;
}

/**
 * Transactional email through ZeptoMail SMTP (or console in development).
 * Email failures are logged and never throw, so they cannot roll back
 * financial operations.
 */
export class EmailService {
  private transporter: Transporter | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly prisma: PrismaClient,
    private readonly logger: { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void } = console,
  ) {
    if (config.emailDriver === 'smtp' && config.zeptoUser && config.zeptoPass) {
      this.transporter = nodemailer.createTransport({
        host: config.zeptoHost,
        port: config.zeptoPort,
        secure: config.zeptoPort === 465,
        auth: { user: config.zeptoUser, pass: config.zeptoPass },
      });
    }
  }

  async send(input: SendEmailInput): Promise<void> {
    await this.notify(input);
    try {
      if (this.config.emailDriver === 'none') {
        await this.record(input, 'SKIPPED');
        return;
      }
      if (this.config.emailDriver === 'console' || !this.transporter) {
        this.logger.info(
          { to: input.to, template: input.template, subject: input.subject, text: input.text },
          '[email:console] transactional email not sent (no SMTP transport configured)',
        );
        await this.record(input, 'SKIPPED');
        return;
      }
      const info = await this.transporter.sendMail({
        from: this.config.emailFrom,
        to: input.to,
        subject: input.subject,
        text: input.text,
        html: input.html ?? `<p>${escapeHtml(input.text).replace(/\n/g, '<br/>')}</p>`,
      });
      await this.record(input, 'SENT', info.messageId);
    } catch (err) {
      this.logger.warn({ err: (err as Error).message, template: input.template }, 'email delivery failed');
      try {
        await this.record(input, 'FAILED', undefined, (err as Error).message);
      } catch {
        // Never propagate email errors.
      }
    }
  }

  /**
   * Store an in-app notification for key events. Like email, this never
   * throws, so it cannot roll back financial operations.
   */
  private async notify(input: SendEmailInput): Promise<void> {
    if (!input.userId || !IN_APP_TEMPLATES.has(input.template)) return;
    try {
      await this.prisma.notification.create({
        data: {
          userId: input.userId,
          type: input.template,
          title: input.subject,
          body: input.text,
          ...(input.data ? { data: JSON.parse(JSON.stringify(input.data, bigintReplacer)) } : {}),
        },
      });
    } catch (err) {
      this.logger.warn({ err: (err as Error).message, template: input.template }, 'in-app notification failed');
    }
  }

  private async record(
    input: SendEmailInput,
    status: 'SENT' | 'FAILED' | 'SKIPPED',
    providerMessageId?: string,
    error?: string,
  ): Promise<void> {
    try {
      await this.prisma.emailLog.create({
        data: {
          userId: input.userId ?? null,
          to: input.to,
          template: input.template,
          subject: input.subject,
          status,
          providerMessageId: providerMessageId ?? null,
          error: error ?? null,
        },
      });
    } catch {
      // Logging failure must never break the caller.
    }
  }
}

function bigintReplacer(_key: string, v: unknown): unknown {
  return typeof v === 'bigint' ? v.toString() : v;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
