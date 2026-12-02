import { httpServerHandler } from 'cloudflare:node';

// Cloudflare Workers entrypoint. Fastify runs on workerd through the Node HTTP
// server bridge, so the real Fastify instance (and its plugins) is reused.
type Env = Record<string, any>;

// core.ts reads process.env at module load, so the Worker's vars/secrets must be
// copied into process.env before the app (and core) is imported.
function applyEnv(env: Env) {
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string') continue;
    try { if (process.env[k] === undefined) process.env[k] = v; } catch { /* read-only env */ }
  }
  // Prefer an explicit Hyperdrive binding when present.
  if (env.HYPERDRIVE?.connectionString) {
    try { process.env.DATABASE_URL = env.HYPERDRIVE.connectionString; } catch { /* read-only env */ }
  }
}

let handlerPromise: Promise<(req: any, env: any, ctx: any) => Promise<Response>> | undefined;
function getHandler(env: Env) {
  applyEnv(env);
  handlerPromise ??= (async () => {
    const { buildApp } = await import('./portal-app.js');
    const app = await buildApp();
    await app.ready();
    return httpServerHandler(app.server);
  })();
  return handlerPromise;
}

export default {
  async fetch(request: any, env: Env, ctx: any) {
    const handler = await getHandler(env);
    return handler(request, env, ctx);
  },
  // Cron: send queued notifications and close days whose closing time has passed.
  async scheduled(_controller: any, env: Env, _ctx: any) {
    applyEnv(env);
    const [{ processQueue }, { closeDueDays }] = await Promise.all([
      import('./notify.js'),
      import('./engine.js'),
    ]);
    const notifications = await processQueue();
    await closeDueDays();
    console.log('maintenance', { notifications });
  },
};