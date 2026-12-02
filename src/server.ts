// Cloudflare Workers entrypoint. Hono serves requests natively (no avvio boot).
// The app is imported lazily (after env is applied) so core.ts picks up the
// Hyperdrive connection string. Cloudflare also populates process.env from secrets.
function applyEnv(env: any) {
  for (const [k, v] of Object.entries(env ?? {})) {
    if (typeof v === 'string') { try { if (process.env[k] === undefined) process.env[k] = v; } catch { /* read-only */ } }
  }
  // Hyperdrive provides a managed, pooled connection string.
  if (env?.HYPERDRIVE?.connectionString) {
    try { process.env.DATABASE_URL = env.HYPERDRIVE.connectionString; process.env.DATABASE_SSL = ''; } catch { /* read-only */ }
  }
  try { process.env.WORKERS = '1'; } catch { /* read-only */ }
}

import { makeSql, requestSql } from './core.js';

let app: any;
async function getApp(env: any) {
  if (!app) {
    applyEnv(env);
    // core.ts reads DATABASE_URL at import time; applyEnv has now set the Hyperdrive
    // connection string, so this dynamic import picks it up.
    const { buildApp } = await import('./portal-app.js');
    app = buildApp();
  }
  return app;
}

export default {
  async fetch(request: Request, env: any, ctx: any) {
    const app = await getApp(env);
    // A Postgres connection belongs to the request context that opened it. Open a
    // fresh one per request and close it after the response so it never crosses into
    // another request (which Workers cancels as a cross-context promise resolution).
    const sql = makeSql(process.env.DATABASE_URL);
    try {
      return await requestSql.run(sql, () => app.hono.fetch(request, env, ctx));
    } finally {
      ctx.waitUntil(sql.end());
    }
  },
  async scheduled(_controller: any, env: any, _ctx: any) {
    await getApp(env);
    const [{ processQueue }, { closeDueDays }] = await Promise.all([
      import('./notify.js'),
      import('./engine.js'),
    ]);
    const notifications = await processQueue();
    await closeDueDays();
    console.log('maintenance', { notifications });
  },
};