import type { IncomingMessage, ServerResponse } from 'node:http';
import { buildApp } from '../src/portal-app.js';

// Reuse the initialized Fastify application on warm Vercel function instances.
const appPromise = buildApp();

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const app = await appPromise;
  await app.ready();

  // Vercel completes the invocation when this handler resolves, whereas
  // Fastify writes through Node's HTTP server asynchronously.
  await new Promise<void>((resolve, reject) => {
    res.once('finish', resolve);
    res.once('error', reject);
    app.server.emit('request', req, res);
  });
}
