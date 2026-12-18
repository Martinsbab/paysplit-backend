// Vercel serverless entry point. The compiled Fastify app (dist/) is built
// once per cold start and reused across invocations.
import { buildApp } from '../dist/app.js';

let ready;

function getApp() {
  if (!ready) {
    ready = buildApp().then(async (app) => {
      await app.ready();
      return app;
    });
  }
  return ready;
}

export default async function handler(req, res) {
  const app = await getApp();
  app.server.emit('request', req, res);
}
