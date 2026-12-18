import { buildApp } from './app.js';
import { loadConfig } from './config/env.js';
import { disconnectPrisma } from './lib/prisma.js';

async function main() {
  const config = loadConfig();
  const app = await buildApp({ config });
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
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down');
    await app.close();
    await disconnectPrisma();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
