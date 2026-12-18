/**
 * Exports the generated OpenAPI specification to docs/openapi.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildApp } from '../src/app.js';

async function main() {
  const app = await buildApp({
    config: {
      nodeEnv: 'test',
      publicApiUrl: process.env.PUBLIC_API_URL ?? 'http://localhost:3000',
      rateLimitEnabled: false,
    },
    logger: false,
  });
  await app.ready();
  const spec = app.swagger();
  const outDir = path.resolve(process.cwd(), 'docs');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'openapi.json');
  fs.writeFileSync(outFile, JSON.stringify(spec, null, 2));
  console.log(`OpenAPI spec written to ${outFile}`);
  await app.close();
  process.exit(0);
}

void main();
