import { buildApp } from './app.js';
import { loadConfig } from './config/env.js';
import { disconnectPrisma } from './lib/prisma.js';

async function main() {
  const config = loadConfig();
  const WEBHOOK_RECOVERY_INTERVAL_MS = config.webhookRecoveryIntervalMs;
  const app = await buildApp({ config });
  let recoveryTimer: NodeJS.Timeout | null = null;
  let recovering = false;
  try {
    await app.listen({ port: config.port, host: config.host });
    app.log.info(
      {
        port: config.port,
        env: config.nodeEnv,
        docs: `${config.publicApiUrl}/docs`,
        paymentProvider: config.paymentProvider,
        paymentConfigured: app.paymentProvider.configured,
        kycConfigured: app.kycProvider.configured,
        emailDriver: config.emailDriver,
      },
      'PaySplit API started',
    );

    // Durable internal recovery: retries stored HePaid webhook events whose
    // processing failed transiently, even after provider retries stop or the
    // process restarts.
    const runRecovery = async () => {
      if (recovering) return;
      recovering = true;
      try {
        const summary = await app.webhookService.processDueEvents();
        if (summary.attempted > 0) {
          app.log.info(summary, 'Processed due webhook events');
        }
      } catch (err) {
        app.log.error({ err }, 'Webhook recovery pass failed');
      } finally {
        recovering = false;
      }
    };
    recoveryTimer = setInterval(() => void runRecovery(), WEBHOOK_RECOVERY_INTERVAL_MS);
    recoveryTimer.unref?.();
    void runRecovery();
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down');
    if (recoveryTimer) clearInterval(recoveryTimer);
    await app.close();
    await disconnectPrisma();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
