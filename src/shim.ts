// Minimal Fastify-compatible shim backed by Hono. Lets the existing route
// functions (which use app.get/post, req.body/query/params, reply.code().send(),
// req.jwtVerify, app.register(fn,{prefix}), addHook, setErrorHandler) run
// unchanged on both Workers (hono.fetch) and Node (@hono/node-server).
// register() is synchronous -> no avvio boot, so it works on Cloudflare Workers.
import { Hono } from 'hono';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { serve } from '@hono/node-server';

type Handler = (req: any, reply: any) => any;

function parseExpiry(s: string): number {
  const m = /^(\d+)([smhd])?$/.exec(String(s));
  if (!m) return 3600;
  const n = Number(m[1]);
  return (m[2] ?? 's') === 's' ? n : m[2] === 'm' ? n * 60 : m[2] === 'h' ? n * 3600 : n * 86400;
}
const b64u = (s: string) => Buffer.from(s).toString('base64url');
function signJwt(secret: string, payload: Record<string, any>, expiresIn: string) {
  const now = Math.floor(Date.now() / 1000);
  const p = { ...payload, iat: now, exp: now + parseExpiry(expiresIn) };
  const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const pl = b64u(JSON.stringify(p));
  const sig = createHmac('sha256', secret).update(`${h}.${pl}`).digest('base64url');
  return `${h}.${pl}.${sig}`;
}
function verifyJwt(secret: string, token: string): any {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed');
  const [h, pl, sig] = parts;
  const expected = createHmac('sha256', secret).update(`${h}.${pl}`).digest('base64url');
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) throw new Error('bad signature');
  const payload = JSON.parse(Buffer.from(pl, 'base64url').toString('utf8'));
  if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) throw new Error('expired');
  return payload;
}

function makeReply() {
  const reply: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    sent: undefined as any,
    code(n: number) { reply.statusCode = n; return reply; },
    status(n: number) { return reply.code(n); },
    header(k: string, v: string) { reply.headers[String(k).toLowerCase()] = v; return reply; },
    type(t: string) { reply.headers['content-type'] = t; return reply; },
    send(x?: any) { reply.sent = x; return reply; },
  };
  return reply;
}

function buildResponse(reply: any, body: any): Response {
  const headers = new Headers(reply.headers);
  const status = reply.statusCode || 200;
  if (body === undefined || body === null) return new Response(null, { status, headers });
  if (typeof body === 'string') {
    if (!headers.has('content-type')) headers.set('content-type', 'text/plain; charset=utf-8');
    return new Response(body, { status, headers });
  }
  if (body instanceof Uint8Array) return new Response(body as any, { status, headers });
  if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  return new Response(JSON.stringify(body), { status, headers });
}

export class ShimApp {
  hono: Hono;
  log = { error: (...a: any[]) => console.error(...a), warn: (...a: any[]) => console.warn(...a), info: (...a: any[]) => console.log(...a), debug: () => {} };
  private prefix: string;
  private hooks: Handler[] = [];
  private errorHandler?: (err: any, req: any, reply: any) => any;
  private parent?: ShimApp;
  private jwtSecret = '';
  private rate?: { max: number; windowMs: number };
  private rateStore = new Map<string, { count: number; reset: number }>();

  constructor(prefix = '', parent?: ShimApp) { this.prefix = prefix; this.parent = parent; this.hono = parent?.hono ?? new Hono(); }

  decorateRequest(..._a: any[]) { return this; }
  addContentTypeParser(..._a: any[]) { return this; }
  setNotFoundHandler(..._a: any[]) { return this; }
  setErrorHandler(fn: any) { this.errorHandler = fn; return this; }
  addHook(_name: string, fn: Handler) { this.hooks.push(fn); return this; }
  useJwt(opts: any) { this.jwtSecret = opts.secret; return this; }
  useRateLimit(opts: any) { this.rate = { max: opts?.max ?? 100, windowMs: parseExpiry(opts?.timeWindow ?? '1 minute') * 1000 }; return this; }
  get jwt() { return { sign: (payload: any, o?: any) => signJwt(this.jwtSecret, payload, o?.expiresIn ?? '8h') }; }

  private effError() { return this.errorHandler ?? this.parent?.effError(); }
  private effJwt() { return this.jwtSecret || this.parent?.effJwt() || ''; }

  private makeReq(c: any): any {
    const headers: Record<string, string> = {};
    (c.req.raw?.headers ?? c.req.headers).forEach((v: string, k: string) => { headers[k.toLowerCase()] = v; });
    const self = this;
    const req: any = {
      headers, method: c.req.method, url: c.req.url,
      query: c.req.query(), params: c.req.param(),
      body: undefined, rawBody: undefined, ctx: null, user: undefined, rateLimit: undefined,
      async jwtVerify() {
        const auth = req.headers['authorization'] ?? '';
        const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
        req.user = verifyJwt(self.effJwt(), token);
        return req.user;
      },
    };
    return req;
  }

  private applyRate(req: any, reply: any, routeRate?: { max: number; timeWindow: string }) {
    const conf = routeRate ? { max: routeRate.max, windowMs: parseExpiry(routeRate.timeWindow) * 1000 } : this.rate;
    if (!conf) return;
    const key = (req.headers['x-real-ip'] as string) || (req.headers['cf-connecting-ip'] as string) || 'local';
    const now = Date.now();
    let e = this.rateStore.get(key);
    if (!e || e.reset < now) { e = { count: 0, reset: now + conf.windowMs }; this.rateStore.set(key, e); }
    e.count += 1;
    req.rateLimit = { remaining: Math.max(0, conf.max - e.count) };
    if (e.count > conf.max) throw Object.assign(new Error('Too many requests'), { statusCode: 429 });
  }

  private wrap(handler: Handler, pre: Handler[], child: ShimApp, routeRate?: any) {
    return async (c: any) => {
      const req = child.makeReq(c);
      const reply = makeReply();
      try {
        for (const h of [...child.hooks, ...pre]) await h(req, reply);
        child.applyRate(req, reply, routeRate);
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          const text = await c.req.text();
          req.rawBody = text;
          const ct = (req.headers['content-type'] as string) || '';
          if (ct.includes('application/json')) req.body = text ? JSON.parse(text) : {};
        }
        const ret = await handler(req, reply);
        return buildResponse(reply, reply.sent !== undefined ? reply.sent : ret);
      } catch (err: any) {
        const eh = child.effError();
        if (eh) {
          const r2 = makeReply();
          const res = await eh(err, req, r2);
          return buildResponse(r2, r2.sent !== undefined ? r2.sent : res);
        }
        throw err;
      }
    };
  }

  private add(method: string, path: string, optsOrHandler: any, maybeHandler?: any) {
    let pre: Handler[] = [];
    let routeRate: any;
    let handler: Handler;
    if (typeof optsOrHandler === 'function') handler = optsOrHandler;
    else {
      if (optsOrHandler?.preHandler) pre = ([] as any[]).concat(optsOrHandler.preHandler);
      routeRate = optsOrHandler?.config?.rateLimit;
      handler = maybeHandler;
    }
    (this.hono as any).on(method, this.prefix + path, this.wrap(handler, pre, this, routeRate));
    return this;
  }
  get(p: string, o?: any, h?: any) { return this.add('GET', p, o, h); }
  post(p: string, o?: any, h?: any) { return this.add('POST', p, o, h); }
  put(p: string, o?: any, h?: any) { return this.add('PUT', p, o, h); }
  patch(p: string, o?: any, h?: any) { return this.add('PATCH', p, o, h); }
  delete(p: string, o?: any, h?: any) { return this.add('DELETE', p, o, h); }
  options(p: string, o?: any, h?: any) { return this.add('OPTIONS', p, o, h); }
  head(p: string, o?: any, h?: any) { return this.add('HEAD', p, o, h); }
  route(opts: any) { return this.add(String(opts.method).toUpperCase(), opts.url, opts); }

  register(plugin: any, opts?: any) {
    const prefix = opts?.prefix ?? '';
    const child = new ShimApp(this.prefix + prefix, this);
    plugin(child, opts ?? {});
  }

  async listen(opts: { port: number }) {
    return serve({ fetch: this.hono.fetch, port: opts.port });
  }
  async ready() { return; }
  async close() { return; }
}

export function createApp() { return new ShimApp(); }