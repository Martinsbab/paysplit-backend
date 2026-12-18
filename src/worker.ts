/**
 * Optional dedicated webhook recovery worker.
 *
 * The API server also runs the same recovery loop in-process. Use this entry
 * point when you want to scale recovery separately from HTTP traffic:
 *
 *   npm run worker:webhooks       (after npm run build)
 *   npm run worker:webhooks:dev   (tsx)
 *
 * All work is coordinated through PostgreSQL atomic claims and persisted
 * nextAttemptAt values, so any number of API instances and workers can run at
 * the same time without processing the same event twice.
 */
import { loadConfig } from './config/env.js';
import { createPrismaClient, disconnectPrisma } from './lib/prisma.js';
import { HePaidAdapter } from './providers/payment/hepaid.adapter.js';
import { EmailService } from './services/email.service.js';
import { WebhookService } from './modules/webhooks/webhooks.service.js';

async function main() {
  const config = loadConfig();
  const prisma = createPrismaClient(config.databaseUrl);
  const provider = new HePaidAdapter(config);
  const email = new EmailService(config, prisma, console);
  const webhooks = new WebhookService(prisma, config, provider, email);
  let running = false;
  let timer: NodeJS.Timeout | null = null;

  const pass = async () => {
    if (running) return;
    running = true;
    try {
      const summary = await webhooks.processDueEvents();
      if (summary.attempted > 0) console.log(JSON.stringify({ event: 'webhook_recovery', ...summary }));
    } catch (err) {
      console.error(JSON.stringify({ event: 'webhook_recovery_error', message: (err as Error).message }));
    } finally {
      running = false;
    }
  };

  console.log(
    JSON.stringify({
      event: 'webhook_worker_started',
      intervalMs: config.webhookRecoveryIntervalMs,
      maxAttempts: config.webhookMaxAttempts,
    }),
  );
  await pass();
  timer = setInterval(() => void pass(), config.webhookRecoveryIntervalMs);

  const shutdown = async () => {
    if (timer) clearInterval(timer);
    await disconnectPrisma();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main();
