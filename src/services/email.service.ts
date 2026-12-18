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

export interface SendEmailInput {
  to: string;
  userId?: string;
  template: EmailTemplate;
  subject: string;
  text: string;
  html?: string;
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
    transporter?: Transporter,
  ) {
    if (transporter) {
      this.transporter = transporter;
    } else if (config.emailDriver === 'smtp' && config.zeptoUser && config.zeptoPass) {
      this.transporter = nodemailer.createTransport({
        host: config.zeptoHost,
        port: config.zeptoPort,
        secure: config.zeptoPort === 465,
        auth: { user: config.zeptoUser, pass: config.zeptoPass },
      });
    }
  }

  async send(input: SendEmailInput): Promise<void> {
    try {
      if (this.config.emailDriver === 'none') {
        await this.record(input, 'SKIPPED');
        return;
      }
      if (this.config.emailDriver === 'console' || !this.transporter) {
        // Never log message bodies, recipient addresses, tokens or credentials.
        this.logger.info(
          { template: input.template, subject: input.subject },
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
      // Log only the template and error class name: SMTP errors can contain
      // credentials or addresses. The full message is stored in EmailLog.
      this.logger.warn(
        { template: input.template, errorName: (err as Error)?.name ?? 'Error' },
        'email delivery failed',
      );
      try {
        await this.record(input, 'FAILED', undefined, (err as Error)?.message ?? 'Email delivery failed');
      } catch {
        // Never propagate email errors.
      }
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

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
