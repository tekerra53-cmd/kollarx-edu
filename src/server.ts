// Cloudflare Workers entrypoint. Fastify is built lazily and served via inject().
// NOTE: Fastify's avvio plugin boot does not advance under this Workers runtime,
// so app.ready() deadlocks here. This entry is kept for reference; the app runs
// reliably on Node (npm run dev / start). See README for the deployment note.
import { buildApp } from './portal-app.js';

let appPromise: Promise<any> | undefined;
function getApp(env: any) {
  for (const [k, v] of Object.entries(env ?? {})) {
    if (typeof v === 'string') { try { if (process.env[k] === undefined) process.env[k] = v; } catch { /* read-only */ } }
  }
  if (env?.HYPERDRIVE?.connectionString) { try { process.env.DATABASE_URL = env.HYPERDRIVE.connectionString; } catch { /* read-only */ } }
  try { process.env.WORKERS = '1'; } catch { /* read-only */ }
  appPromise ??= buildApp();
  return appPromise;
}

export default {
  async fetch(request: Request, env: any, _ctx: any) {
    const app = await getApp(env);
    await app.ready();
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
    return new Response((res.rawPayload ?? res.body ?? '') as any, { status: res.statusCode, headers: responseHeaders });
  },
  async scheduled(_controller: any, env: any, _ctx: any) {
    const app = await getApp(env);
    await app.ready();
    const [{ processQueue }, { closeDueDays }] = await Promise.all([import('./notify.js'), import('./engine.js')]);
    const notifications = await processQueue();
    await closeDueDays();
    console.log('maintenance', { notifications });
  },
};