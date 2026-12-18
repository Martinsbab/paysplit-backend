/**
 * Starts a local embedded PostgreSQL server for development and tests.
 * Data is stored in .pgdata (gitignored). Port 5433 by default.
 *
 * Usage: npm run db:local
 */
import EmbeddedPostgres from 'embedded-postgres';
import fs from 'node:fs';
import path from 'node:path';

const dataDir = process.env.PGDATA_DIR ?? path.resolve(process.cwd(), '.pgdata');
const port = Number(process.env.PG_LOCAL_PORT ?? 5433);
const user = process.env.PG_LOCAL_USER ?? 'paysplit';
const password = process.env.PG_LOCAL_PASSWORD ?? 'paysplit';
const database = process.env.PG_LOCAL_DATABASE ?? 'paysplit';

export async function startLocalPostgres(): Promise<{ stop: () => Promise<void> }> {
  const firstRun = !fs.existsSync(path.join(dataDir, 'PG_VERSION'));
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user,
    password,
    port,
    persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
  });
  if (firstRun) {
    fs.mkdirSync(path.dirname(dataDir), { recursive: true });
    await pg.initialise();
  }
  await pg.start();
  try {
    await pg.createDatabase(database);
  } catch {
    // Database already exists.
  }
  return { stop: async () => pg.stop() };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startLocalPostgres()
    .then(({ stop }) => {
      console.log(
        `Local PostgreSQL running on port ${port}. DATABASE_URL=postgresql://${user}:${password}@localhost:${port}/${database}?schema=public`,
      );
      process.on('SIGINT', () => void stop().then(() => process.exit(0)));
      process.on('SIGTERM', () => void stop().then(() => process.exit(0)));
    })
    .catch((err) => {
      console.error('Failed to start local PostgreSQL:', err);
      process.exit(1);
    });
}
