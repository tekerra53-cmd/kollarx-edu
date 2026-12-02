import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import fs from 'node:fs';
import { z, ZodError } from 'zod';
import { config, HttpError, hmacHex, pool, q, safeEqualHex, unseal, verifyPassword } from './core.js';
import { ingestBatch } from './engine.js';
import { schoolRoutes } from './routes.js';
import { platformRoutes } from './platform.js';
import { reportRoutes } from './reports.js';
import { closeDueDays } from './engine.js';
import { processQueue } from './notify.js';

export type Role = 'super_admin' | 'school_admin' | 'attendance_officer' | 'teacher' | 'parent';
export interface Ctx { userId: string; role: Role; schoolId: string; classIds: string[] | null }
declare module 'fastify' {
  interface FastifyRequest { ctx: Ctx; rawBody?: string }
}

const uuid = z.string().uuid();

/**
 * Route guard. Resolves the caller, checks the role, and pins the request to one school.
 * Every school route reads req.ctx.schoolId; nothing takes a school id from the URL or body.
 */
export function guard(...roles: Role[]) {
  return async (req: FastifyRequest) => {
    let claims: { sub: string };
    try { claims = await req.jwtVerify(); } catch { throw new HttpError(401, 'Not signed in'); }
    const [u] = await q(pool,
      `select u.id, u.role, u.school_id, u.status, s.status as school_status
       from users u left join schools s on s.id = u.school_id where u.id = $1`, [claims.sub]);
    if (!u || u.status !== 'active') throw new HttpError(401, 'Account disabled');
    if (!roles.includes(u.role)) throw new HttpError(403, 'Not permitted for your role');
    let schoolId = u.school_id as string;
    if (u.role === 'super_admin') {
      const h = req.headers['x-school-id'];
      schoolId = typeof h === 'string' && uuid.safeParse(h).success ? h : '';
    } else if (u.school_status !== 'active') {
      throw new HttpError(403, 'School account is not active');
    }
    let classIds: string[] | null = null;
    if (u.role === 'teacher') {
      classIds = (await q(pool, 'select class_id from teacher_classes where user_id = $1', [u.id])).map((r) => r.class_id);
    }
    req.ctx = { userId: u.id, role: u.role, schoolId, classIds };
  };
}
/** For school-scoped routes: a super admin must name the school they are acting in. */
export function inSchool(...roles: Role[]) {
  const g = guard('super_admin', ...roles);
  return async (req: FastifyRequest) => {
    await g(req);
    if (!req.ctx.schoolId) throw new HttpError(400, 'x-school-id header required for platform administrators');
  };
}

export async function buildApp(fastifyFactory: typeof Fastify = Fastify): Promise<FastifyInstance> {
  const app = fastifyFactory({ logger: process.env.NODE_ENV === 'test' ? false : { level: 'info' }, bodyLimit: 8 * 1024 * 1024, trustProxy: true });
  await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: '8h' } });
  await app.register(rateLimit, { global: false });
  app.decorateRequest('ctx', null as any);

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'Invalid input', issues: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    if (err.code === '23505') return reply.code(409).send({ error: 'Already exists', detail: err.detail });
    if (err.code === '23503') return reply.code(400).send({ error: 'Referenced record not found in this school' });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    app.log.error(err);
    return reply.code(500).send({ error: 'Internal error' });
  });

  // ---------- user auth ----------
  app.post('/api/auth/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const { email, password } = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body);
    const [u] = await q(pool, 'select id, name, role, school_id, password_hash, status from users where lower(email) = lower($1)', [email]);
    if (!u || u.status !== 'active' || !verifyPassword(password, u.password_hash)) throw new HttpError(401, 'Wrong email or password');
    await pool.query('update users set last_login_at = now() where id = $1', [u.id]);
    return { token: app.jwt.sign({ sub: u.id }), user: { id: u.id, name: u.name, role: u.role, school_id: u.school_id } };
  });
  app.get('/api/me', { preHandler: guard('super_admin', 'school_admin', 'attendance_officer', 'teacher', 'parent') }, async (req) => {
    const [u] = await q(pool,
      `select u.id, u.name, u.email, u.role, u.school_id, s.name as school_name from users u left join schools s on s.id = u.school_id where u.id = $1`, [req.ctx.userId]);
    return u;
  });

  // ---------- reader device API (machine identity, HMAC-signed) ----------
  await app.register(async (r) => {
    r.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
      req.rawBody = body as string;
      try { done(null, JSON.parse(body as string)); } catch { done(new HttpError(400, 'Invalid JSON') as any); }
    });

    async function authReader(req: FastifyRequest) {
      const id = String(req.headers['x-reader-id'] ?? '');
      const ts = Number(req.headers['x-timestamp']);
      const sig = String(req.headers['x-signature'] ?? '');
      const fail = async (status: number, detail: string, readerId: string | null = null): Promise<never> => {
        await pool.query('insert into reader_sync_log (reader_id, claimed_id, ok, detail) values ($1,$2,false,$3)', [readerId, id.slice(0, 64), detail]);
        throw Object.assign(new HttpError(status, detail), { serverTime: Math.floor(Date.now() / 1000) });
      };
      if (!uuid.safeParse(id).success) await fail(401, 'unknown_reader');
      const [rd] = await q(pool,
        `select r.id, r.school_id, r.status, r.secret_enc, r.settings, s.status as school_status
         from readers r join schools s on s.id = r.school_id where r.id = $1`, [id]);
      if (!rd) await fail(401, 'unknown_reader');
      // Verify the signature before revealing anything about the reader's state.
      const expected = hmacHex(unseal(rd.secret_enc), `${ts}.${req.rawBody ?? ''}`);
      if (!/^[0-9a-f]{64}$/.test(sig) || !safeEqualHex(sig, expected)) await fail(401, 'bad_signature', rd.id);
      if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > config.readerClockSkewSec) await fail(401, 'clock_skew', rd.id);
      if (rd.status !== 'active') await fail(403, 'reader_disabled', rd.id);
      if (rd.school_status !== 'active') await fail(403, 'school_inactive', rd.id);
      return rd as { id: string; school_id: string; settings: any };
    }
    r.setErrorHandler((err: any, _req, reply) => {
      if (err instanceof ZodError) return reply.code(400).send({ error: 'invalid_payload' });
      if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message, server_time: (err as any).serverTime });
      r.log.error(err);
      return reply.code(500).send({ error: 'internal' });
    });

    const batch = z.object({
      events: z.array(z.object({
        event_id: uuid,
        card_uid: z.string().regex(/^[0-9a-fA-F:\s-]{8,32}$/),
        tapped_at: z.string().datetime({ offset: true }),
      })).min(1).max(500),
    });
    r.post('/v1/reader/events', async (req) => {
      const reader = await authReader(req);
      const { events } = batch.parse(req.body);
      const results = await ingestBatch(reader, events);
      await pool.query('insert into reader_sync_log (reader_id, ok, event_count) values ($1,true,$2)', [reader.id, events.length]);
      return { server_time: Math.floor(Date.now() / 1000), results };
    });
    r.post('/v1/reader/heartbeat', async (req) => {
      const reader = await authReader(req);
      await pool.query('update readers set last_seen_at = now() where id = $1', [reader.id]);
      return { server_time: Math.floor(Date.now() / 1000), settings: reader.settings };
    });
  });

  await app.register(platformRoutes, { prefix: '/api/platform' });
  await app.register(schoolRoutes, { prefix: '/api' });
  await app.register(reportRoutes, { prefix: '/api' });
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/api/cron/maintenance', async (req, reply) => {
    const expected = process.env.CRON_SECRET;
    if (!expected || req.headers.authorization !== `Bearer ${expected}`) return reply.code(401).send({ error: 'Unauthorized' });
    const [notifications] = await Promise.all([processQueue(), closeDueDays()]);
    return { ok: true, notifications };
  });
  app.get('/', async (_req, reply) => {
    let html: string;
    try { html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8'); }
    catch { html = '<!doctype html><title>KollraX Edu</title><h1>KollraX Edu API</h1>'; }
    return reply.type('text/html; charset=utf-8').send(html);
  });
  return app;
}
