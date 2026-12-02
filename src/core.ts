import postgres, { type Sql } from 'postgres';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// ---------- config ----------
const env = process.env;
export const config = {
  port: Number(env.PORT ?? 3000),
  databaseUrl: env.DATABASE_URL ?? 'postgres://postgres@localhost:5432/kollrax',
  jwtSecret: env.JWT_SECRET ?? 'dev-only-jwt-secret-change-me',
  appKey: env.APP_KEY ?? 'dev-only-app-key-change-me', // encrypts reader secrets at rest
  readerClockSkewSec: Number(env.READER_CLOCK_SKEW_SEC ?? 300),
  readerOnlineWindowSec: Number(env.READER_ONLINE_WINDOW_SEC ?? 180),
  smsDriver: env.SMS_DRIVER ?? 'log', // log | termii
  termiiApiKey: env.TERMII_API_KEY ?? '',
  termiiSenderId: env.TERMII_SENDER_ID ?? 'KollraX',
  emailDriver: env.EMAIL_DRIVER ?? 'log', // log | smtp
  smtpUrl: env.SMTP_URL ?? '',
  emailFrom: env.EMAIL_FROM ?? 'KollraX Edu <no-reply@kollrax.example>',
  notifyMaxAgeHours: Number(env.NOTIFY_MAX_AGE_HOURS ?? 12),
};
if (env.NODE_ENV === 'production' && (config.jwtSecret.startsWith('dev-only') || config.appKey.startsWith('dev-only'))) {
  throw new Error('JWT_SECRET and APP_KEY must be set in production');
}

// ---------- database ----------
// postgres.js speaks the Postgres protocol over Hyperdrive's TCP socket. On Workers a
// TCP connection belongs to the request context that opened it: reusing a pooled
// connection in a later request triggers "promise resolved from a different request
// context" and the socket is closed (CONNECTION_CLOSED). So on serverless we open a
// fresh connection per request (via AsyncLocalStorage) and close it when the request
// ends; cold connects are reliable, cross-request reuse is not. A non-serverless
// process (local server, scripts, tests, cron) uses one shared pool. DATE (1082) is
// returned as a 'YYYY-MM-DD' string by default, matching the previous pg behaviour.
const isWorkers = typeof (globalThis as any).navigator !== 'undefined' && /Cloudflare/.test(String((globalThis as any).navigator.userAgent));
const isServerless = env.VERCEL === '1' || env.WORKERS === '1' || isWorkers;
const usesSupabase = /(^|\.)supabase\.co(?::|\/|$)/.test(config.databaseUrl);

export function makeSql(connectionString = config.databaseUrl): Sql {
  return postgres(connectionString, {
    max: isServerless ? 5 : 10,
    idle_timeout: isServerless ? 1 : 20,
    connect_timeout: 30,
    ssl: usesSupabase || env.DATABASE_SSL === 'require' ? 'require' : undefined,
    onnotice: () => {},
  });
}

/** Shared connection for non-request contexts (local server, scripts, cron, tests). */
export const sql = makeSql();
/** Per-request connection store; server.ts runs each fetch inside this. */
export const requestSql = new AsyncLocalStorage<Sql>();
const currentSql = (): Sql => requestSql.getStore() ?? sql;

/** Minimal query interface shared by the pool and by transactions, so call sites
 *  (q/db.query) work unchanged with either a pooled or a transactional handle. */
export interface Db {
  query<R = any>(text: string, params?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
  end?(): Promise<void>;
}

export const pool: Db & { end(): Promise<void> } = {
  query: async (text, params = []) => {
    const rows = (await (currentSql().unsafe as any)(text, params)) as any[];
    return { rows, rowCount: rows ? rows.length : 0 };
  },
  end: () => sql.end(),
};

export async function q<T = any>(db: Db, text: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query<T>(text, params)).rows;
}

export async function tx<T>(fn: (c: Db) => Promise<T>): Promise<T> {
  return currentSql().begin(async (t) => {
    const c: Db = {
      query: async (text, params = []) => {
        const rows = (await (t.unsafe as any)(text, params)) as any[];
        return { rows, rowCount: rows ? rows.length : 0 };
      },
    };
    return fn(c);
  });
}

export async function migrate(dir = path.resolve('migrations')) {
  await pool.query('create table if not exists schema_migrations (name text primary key, at timestamptz default now())');
  const done = new Set((await q(pool, 'select name from schema_migrations')).map((r) => r.name));
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    await tx(async (c) => {
      await c.query(fs.readFileSync(path.join(dir, f), 'utf8'));
      await c.query('insert into schema_migrations (name) values ($1)', [f]);
    });
  }
}

// ---------- crypto ----------
export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
export function verifyPassword(pw: string, stored: string): boolean {
  const [, salt, hash] = stored.split('$');
  if (!salt || !hash) return false;
  const a = Buffer.from(hash, 'hex');
  const b = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const aesKey = () => crypto.createHash('sha256').update(config.appKey).digest();
export function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', aesKey(), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
}
export function unseal(sealed: string): string {
  const [iv, tag, ct] = sealed.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', aesKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}
export const hmacHex = (secret: string, msg: string) => crypto.createHmac('sha256', secret).update(msg).digest('hex');
export function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
export const newSecret = () => crypto.randomBytes(32).toString('hex');

// ---------- time ----------
/** Local calendar date and minutes-past-midnight of an instant in a school's timezone. */
export function localParts(at: Date, tz: string): { day: string; minutes: number; hhmm: string; dow: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
    }).formatToParts(at).map((x) => [x.type, x.value]),
  );
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), hhmm: `${p.hour}:${p.minute}`, dow };
}
export const toMinutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

// ---------- school settings ----------
export interface SchoolSettings {
  opens_at: string; late_after: string; closes_at: string;
  checkout_enabled: boolean; checkout_from: string;
  debounce_seconds: number; school_days: number[];
  notify: { check_in: boolean; late: boolean; check_out: boolean };
  channels: ('sms' | 'email')[];
}
export const defaultSettings: SchoolSettings = {
  opens_at: '06:30', late_after: '08:00', closes_at: '14:30',
  checkout_enabled: true, checkout_from: '11:00',
  debounce_seconds: 120, school_days: [1, 2, 3, 4, 5],
  notify: { check_in: true, late: true, check_out: true },
  channels: ['sms', 'email'],
};
export const withDefaults = (s: Partial<SchoolSettings> | null): SchoolSettings => ({
  ...defaultSettings, ...(s ?? {}), notify: { ...defaultSettings.notify, ...(s?.notify ?? {}) },
});

export const normalizeUid = (uid: string) => uid.replace(/[^0-9a-fA-F]/g, '').toUpperCase();

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function audit(db: Db, a: { school_id: string | null; actor_id: string | null; action: string; entity: string; entity_id?: string; before?: unknown; after?: unknown; reason?: string }) {
  await db.query(
    'insert into audit_log (school_id, actor_id, action, entity, entity_id, before, after, reason) values ($1,$2,$3,$4,$5,$6,$7,$8)',
    [a.school_id, a.actor_id, a.action, a.entity, a.entity_id ?? null, a.before ? JSON.stringify(a.before) : null, a.after ? JSON.stringify(a.after) : null, a.reason ?? null],
  );
}
