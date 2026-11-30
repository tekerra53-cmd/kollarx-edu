import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildApp } from '../src/portal-app.js';

// Keep one initialized Fastify instance per warm Vercel function instance.
const appPromise = buildApp();

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const app = await appPromise;
  await app.ready();
  // Vercel treats the function as complete when this handler resolves. Fastify
  // dispatches through Node's HTTP server asynchronously, so keep the handler
  // alive until the response has actually been flushed.
  await new Promise<void>((resolve, reject) => {
    res.once('finish', resolve);
    res.once('error', reject);
    app.server.emit('request', req, res);
  });
}
