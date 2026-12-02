// Cloudflare Workers entrypoint. Fastify runs on workerd via its official
// inject() (light-my-request), which needs no Node HTTP server or port and
// routes every method/path correctly, including binary export responses.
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

let appPromise: Promise<any> | undefined;
function getApp(env: Env) {
  applyEnv(env);
  appPromise ??= (async () => {
    const { buildApp } = await import('./portal-app.js');
    const app = await buildApp();
    await app.ready();
    return app;
  })();
  return appPromise;
}

export default {
  async fetch(request: Request, env: Env, _ctx: any) {
    const app = await getApp(env);
    const url = new URL(request.url);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => { headers[key] = value; });

    let payload: string | undefined;
    if (request.method !== 'GET' && request.method !== 'HEAD') payload = await request.text();

    const res = await app.inject({ method: request.method, url: url.pathname + url.search, headers, payload });

    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(res.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) value.forEach((v) => responseHeaders.append(key, String(v)));
      else responseHeaders.set(key, String(value));
    }
    const body = res.rawPayload ?? res.body ?? '';
    return new Response(body as any, { status: res.statusCode, headers: responseHeaders });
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