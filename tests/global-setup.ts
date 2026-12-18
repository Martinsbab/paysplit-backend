import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import EmbeddedPostgres from 'embedded-postgres';

export const TEST_DB_PORT = 5434;
export const TEST_DB_URL = `postgresql://paysplit:paysplit@localhost:${TEST_DB_PORT}/paysplit_test?schema=public`;

let pg: EmbeddedPostgres | null = null;

export async function setup() {
  // Unit tests do not need a database.
  if (process.argv.some((arg) => arg.includes('tests/unit'))) return;
  const dataDir = path.resolve(process.cwd(), '.pgdata-test');
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'paysplit',
    password: 'paysplit',
    port: TEST_DB_PORT,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('paysplit_test');
  execSync('npx prisma migrate deploy', {
    env: { ...process.env, DATABASE_URL: TEST_DB_URL },
    stdio: 'pipe',
  });
}

export async function teardown() {
  if (pg) {
    await pg.stop();
    pg = null;
  }
  fs.rmSync(path.resolve(process.cwd(), '.pgdata-test'), { recursive: true, force: true });
}
