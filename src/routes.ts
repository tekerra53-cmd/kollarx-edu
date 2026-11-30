import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { parse as parseCsv } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { audit, config, hashPassword, HttpError, localParts, newSecret, normalizeUid, pool, q, seal, tx, withDefaults } from './core.js';
import { inSchool, type Ctx } from './portal-app.js';
import { loadSchool } from './engine.js';

const ADMIN = inSchool('school_admin');
const OFFICER = inSchool('school_admin', 'attendance_officer');
const STAFF = inSchool('school_admin', 'attendance_officer', 'teacher');
const id = z.object({ id: z.string().uuid() });
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const dayStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Teachers only ever see their assigned classes. Returns an SQL predicate on a class_id column. */
export function classScope(ctx: Ctx, column: string, params: unknown[]): string {
  if (ctx.classIds === null) return 'true';
  params.push(ctx.classIds);
  return `${column} = any($${params.length}::uuid[])`;
}

async function assertStudentLimit(c: pg.PoolClient | pg.Pool, schoolId: string, adding: number) {
  const [r] = await q(c,
    `select p.student_limit, (select count(*)::int from students where school_id = s.id and status in ('active','suspended')) as n
     from schools s join plans p on p.id = s.plan_id where s.id = $1`, [schoolId]);
  if (r.n + adding > r.student_limit) throw new HttpError(402, `Plan limit of ${r.student_limit} students reached`);
}

const studentIn = z.object({
  student_no: z.string().min(1).max(40), full_name: z.string().min(2).max(120),
  class_id: z.string().uuid().nullish(), photo_url: z.string().url().nullish(),
  guardian: z.object({ full_name: z.string().min(2), phone: z.string().min(7).max(20).nullish(), email: z.string().email().nullish(), relationship: z.string().nullish() }).optional(),
});

async function createStudent(c: pg.PoolClient, schoolId: string, s: z.infer<typeof studentIn>) {
  const [row] = await q(c, 'insert into students (school_id, student_no, full_name, class_id, photo_url) values ($1,$2,$3,$4,$5) returning id',
    [schoolId, s.student_no, s.full_name, s.class_id ?? null, s.photo_url ?? null]);
  if (s.guardian) {
    const [g] = await q(c, 'insert into guardians (school_id, full_name, phone, email) values ($1,$2,$3,$4) returning id',
      [schoolId, s.guardian.full_name, s.guardian.phone ?? null, s.guardian.email ?? null]);
    await c.query('insert into student_guardians (school_id, student_id, guardian_id, relationship) values ($1,$2,$3,$4)',
      [schoolId, row.id, g.id, s.guardian.relationship ?? null]);
  }
  return row.id as string;
}

export async function schoolRoutes(app: FastifyInstance) {
  // ---------- school profile & settings ----------
  app.get('/school', { preHandler: STAFF }, async (req) => {
    const [s] = await q(pool, 'select s.id, s.name, s.slug, s.timezone, s.settings, p.name as plan, p.student_limit from schools s join plans p on p.id = s.plan_id where s.id = $1', [req.ctx.schoolId]);
    return { ...s, settings: withDefaults(s.settings) };
  });
  app.patch('/school', { preHandler: ADMIN }, async (req) => {
    const b = z.object({
      name: z.string().min(2).optional(),
      settings: z.object({
        opens_at: hhmm, late_after: hhmm, closes_at: hhmm, checkout_enabled: z.boolean(), checkout_from: hhmm,
        debounce_seconds: z.number().int().min(5).max(3600), school_days: z.array(z.number().int().min(0).max(6)),
        notify: z.object({ check_in: z.boolean(), late: z.boolean(), check_out: z.boolean() }).partial(),
        channels: z.array(z.enum(['sms', 'email'])),
      }).partial().optional(),
    }).parse(req.body);
    const [before] = await q(pool, 'select name, settings from schools where id = $1', [req.ctx.schoolId]);
    const settings = withDefaults({ ...before.settings, ...(b.settings ?? {}), notify: { ...(before.settings.notify ?? {}), ...(b.settings?.notify ?? {}) } } as any);
    await pool.query('update schools set name = coalesce($2, name), settings = $3 where id = $1', [req.ctx.schoolId, b.name ?? null, JSON.stringify(settings)]);
    await audit(pool, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'school.settings', entity: 'school', entity_id: req.ctx.schoolId, before, after: { name: b.name, settings } });
    return { settings };
  });
  app.put('/notification-templates/:event', { preHandler: ADMIN }, async (req) => {
    const { event } = z.object({ event: z.enum(['check_in', 'late', 'check_out']) }).parse(req.params);
    const { body } = z.object({ body: z.string().min(5).max(300) }).parse(req.body);
    await pool.query('insert into notification_templates (school_id, event, body) values ($1,$2,$3) on conflict (school_id, event) do update set body = excluded.body', [req.ctx.schoolId, event, body]);
    return { ok: true };
  });

  // ---------- staff ----------
  app.get('/users', { preHandler: ADMIN }, async (req) =>
    q(pool, `select id, name, email, phone, role, status, last_login_at from users where school_id = $1 and role <> 'parent' order by name`, [req.ctx.schoolId]));
  app.post('/users', { preHandler: ADMIN }, async (req, reply) => {
    const b = z.object({ name: z.string().min(2), email: z.string().email(), phone: z.string().nullish(), password: z.string().min(10), role: z.enum(['school_admin', 'attendance_officer', 'teacher']) }).parse(req.body);
    const [u] = await q(pool, 'insert into users (school_id, role, name, email, phone, password_hash) values ($1,$2,$3,$4,$5,$6) returning id',
      [req.ctx.schoolId, b.role, b.name, b.email, b.phone ?? null, hashPassword(b.password)]);
    await audit(pool, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'user.create', entity: 'user', entity_id: u.id, after: { role: b.role, email: b.email } });
    return reply.code(201).send(u);
  });
  app.patch('/users/:id', { preHandler: ADMIN }, async (req) => {
    const p = id.parse(req.params);
    const b = z.object({ status: z.enum(['active', 'disabled']).optional(), role: z.enum(['school_admin', 'attendance_officer', 'teacher']).optional(), password: z.string().min(10).optional() }).parse(req.body);
    const r = await pool.query(`update users set status = coalesce($3, status), role = coalesce($4, role), password_hash = coalesce($5, password_hash) where id = $1 and school_id = $2 and role <> 'parent'`,
      [p.id, req.ctx.schoolId, b.status ?? null, b.role ?? null, b.password ? hashPassword(b.password) : null]);
    if (!r.rowCount) throw new HttpError(404, 'User not found');
    await audit(pool, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'user.update', entity: 'user', entity_id: p.id, after: { status: b.status, role: b.role, password_changed: !!b.password } });
    return { ok: true };
  });

  // ---------- classes & sessions ----------
  app.get('/classes', { preHandler: STAFF }, async (req) => {
    const params: unknown[] = [req.ctx.schoolId];
    const scope = classScope(req.ctx, 'c.id', params);
    return q(pool, `select c.*, (select count(*)::int from students where class_id = c.id and status = 'active') as students from classes c where c.school_id = $1 and ${scope} order by c.name`, params);
  });
  app.post('/classes', { preHandler: ADMIN }, async (req, reply) => {
    const b = z.object({ name: z.string().min(1), level: z.string().nullish(), department: z.string().nullish() }).parse(req.body);
    const [c] = await q(pool, 'insert into classes (school_id, name, level, department) values ($1,$2,$3,$4) returning id', [req.ctx.schoolId, b.name, b.level ?? null, b.department ?? null]);
    return reply.code(201).send(c);
  });
  app.put('/classes/:id/teachers', { preHandler: ADMIN }, async (req) => {
    const p = id.parse(req.params);
    const { user_ids } = z.object({ user_ids: z.array(z.string().uuid()) }).parse(req.body);
    await tx(async (c) => {
      const [cls] = await q(c, 'select id from classes where id = $1 and school_id = $2', [p.id, req.ctx.schoolId]);
      if (!cls) throw new HttpError(404, 'Class not found');
      const ok = await q(c, `select id from users where id = any($1::uuid[]) and school_id = $2 and role = 'teacher'`, [user_ids, req.ctx.schoolId]);
      if (ok.length !== user_ids.length) throw new HttpError(400, 'All users must be teachers in this school');
      await c.query('delete from teacher_classes where class_id = $1', [p.id]);
      for (const u of user_ids) await c.query('insert into teacher_classes (user_id, class_id) values ($1,$2)', [u, p.id]);
    });
    return { ok: true };
  });
  app.get('/sessions', { preHandler: STAFF }, async (req) => q(pool, 'select * from academic_sessions where school_id = $1 order by starts_on desc', [req.ctx.schoolId]));
  app.post('/sessions', { preHandler: ADMIN }, async (req, reply) => {
    const b = z.object({ name: z.string().min(1), starts_on: dayStr, ends_on: dayStr, is_current: z.boolean().default(false) }).parse(req.body);
    const out = await tx(async (c) => {
      if (b.is_current) await c.query('update academic_sessions set is_current = false where school_id = $1', [req.ctx.schoolId]);
      return (await q(c, 'insert into academic_sessions (school_id, name, starts_on, ends_on, is_current) values ($1,$2,$3,$4,$5) returning id', [req.ctx.schoolId, b.name, b.starts_on, b.ends_on, b.is_current]))[0];
    });
    return reply.code(201).send(out);
  });

  // ---------- students ----------
  app.get('/students', { preHandler: STAFF }, async (req) => {
    const f = z.object({ class_id: z.string().uuid().optional(), status: z.string().optional(), search: z.string().optional() }).parse(req.query);
    const params: unknown[] = [req.ctx.schoolId, f.class_id ?? null, f.status ?? null, f.search ? `%${f.search}%` : null];
    const scope = classScope(req.ctx, 's.class_id', params);
    return q(pool,
      `select s.id, s.student_no, s.full_name, s.status, s.photo_url, s.class_id, c.name as class, k.uid as card_uid, k.status as card_status
       from students s left join classes c on c.id = s.class_id
       left join card_assignments a on a.student_id = s.id and a.unassigned_at is null left join cards k on k.id = a.card_id
       where s.school_id = $1 and ($2::uuid is null or s.class_id = $2) and ($3::text is null or s.status = $3)
         and ($4::text is null or s.full_name ilike $4 or s.student_no ilike $4) and ${scope}
       order by s.full_name limit 2000`, params);
  });
  app.post('/students', { preHandler: ADMIN }, async (req, reply) => {
    const b = studentIn.parse(req.body);
    const sid = await tx(async (c) => {
      await assertStudentLimit(c, req.ctx.schoolId, 1);
      const sid = await createStudent(c, req.ctx.schoolId, b);
      await audit(c, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'student.create', entity: 'student', entity_id: sid });
      return sid;
    });
    return reply.code(201).send({ id: sid });
  });

  /**
   * Bulk upload. Body: { csv: "<text>" } or { xlsx_base64: "<file>" }.
   * Columns: student_no, full_name, class, guardian_name, guardian_phone, guardian_email.
   * All-or-nothing: any bad row rejects the file and reports every problem by row number.
   */
  app.post('/students/import', { preHandler: ADMIN }, async (req) => {
    const b = z.object({ csv: z.string().optional(), xlsx_base64: z.string().optional() }).refine((v) => v.csv || v.xlsx_base64, 'csv or xlsx_base64 required').parse(req.body);
    let rows: Record<string, string>[];
    if (b.csv) {
      rows = parseCsv(b.csv, { columns: (h: string[]) => h.map((x) => x.trim().toLowerCase()), skip_empty_lines: true, trim: true, bom: true });
    } else {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(b.xlsx_base64!, 'base64') as any);
      const ws = wb.worksheets[0];
      const head = (ws.getRow(1).values as any[]).map((v) => String(v ?? '').trim().toLowerCase());
      rows = [];
      ws.eachRow((r, n) => {
        if (n === 1) return;
        const o: Record<string, string> = {};
        (r.values as any[]).forEach((v, i) => { if (head[i]) o[head[i]] = String(v?.text ?? v ?? '').trim(); });
        if (Object.values(o).some(Boolean)) rows.push(o);
      });
    }
    if (!rows.length) throw new HttpError(400, 'File has no data rows');
    if (rows.length > 5000) throw new HttpError(400, 'Maximum 5000 rows per upload');
    const errors: string[] = [];
    const seen = new Set<string>();
    rows.forEach((r, i) => {
      const n = i + 2;
      if (!r.student_no) errors.push(`Row ${n}: student_no is missing`);
      else if (seen.has(r.student_no)) errors.push(`Row ${n}: student_no ${r.student_no} repeated in file`);
      seen.add(r.student_no);
      if (!r.full_name || r.full_name.length < 2) errors.push(`Row ${n}: full_name is missing`);
      if (r.guardian_email && !z.string().email().safeParse(r.guardian_email).success) errors.push(`Row ${n}: guardian_email is not valid`);
      if ((r.guardian_phone || r.guardian_email) && !r.guardian_name) errors.push(`Row ${n}: guardian_name is missing`);
    });
    const existing = await q(pool, 'select student_no from students where school_id = $1 and student_no = any($2)', [req.ctx.schoolId, [...seen]]);
    for (const e of existing) errors.push(`student_no ${e.student_no} already exists`);
    if (errors.length) return { imported: 0, errors: errors.slice(0, 100) };

    const imported = await tx(async (c) => {
      await assertStudentLimit(c, req.ctx.schoolId, rows.length);
      const classes = new Map<string, string>((await q(c, 'select id, name from classes where school_id = $1', [req.ctx.schoolId])).map((x) => [x.name.toLowerCase(), x.id]));
      for (const r of rows) {
        let classId: string | null = null;
        if (r.class) {
          classId = classes.get(r.class.toLowerCase()) ?? null;
          if (!classId) {
            classId = (await q(c, 'insert into classes (school_id, name) values ($1,$2) returning id', [req.ctx.schoolId, r.class]))[0].id;
            classes.set(r.class.toLowerCase(), classId!);
          }
        }
        await createStudent(c, req.ctx.schoolId, {
          student_no: r.student_no, full_name: r.full_name, class_id: classId,
          guardian: r.guardian_name ? { full_name: r.guardian_name, phone: r.guardian_phone || null, email: r.guardian_email || null } : undefined,
        });
      }
      await audit(c, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'student.import', entity: 'student', after: { count: rows.length } });
      return rows.length;
    });
    return { imported, errors: [] };
  });

  app.get('/students/:id', { preHandler: STAFF }, async (req) => {
    const p = id.parse(req.params);
    const params: unknown[] = [p.id, req.ctx.schoolId];
    const scope = classScope(req.ctx, 's.class_id', params);
    const [s] = await q(pool, `select s.*, c.name as class from students s left join classes c on c.id = s.class_id where s.id = $1 and s.school_id = $2 and ${scope}`, params);
    if (!s) throw new HttpError(404, 'Student not found');
    const guardians = await q(pool, 'select g.id, g.full_name, g.phone, g.email, g.notify_sms, g.notify_email, sg.relationship from guardians g join student_guardians sg on sg.guardian_id = g.id where sg.student_id = $1', [p.id]);
    const cards = await q(pool, 'select k.id, k.uid, k.status, a.assigned_at, a.unassigned_at from card_assignments a join cards k on k.id = a.card_id where a.student_id = $1 order by a.assigned_at desc', [p.id]);
    return { ...s, guardians, cards };
  });
  app.patch('/students/:id', { preHandler: ADMIN }, async (req) => {
    const p = id.parse(req.params);
    const b = z.object({ full_name: z.string().min(2).optional(), class_id: z.string().uuid().nullable().optional(), photo_url: z.string().url().nullable().optional(), status: z.enum(['active', 'suspended', 'graduated', 'withdrawn']).optional() }).parse(req.body);
    await tx(async (c) => {
      const [before] = await q(c, 'select full_name, class_id, photo_url, status from students where id = $1 and school_id = $2 for update', [p.id, req.ctx.schoolId]);
      if (!before) throw new HttpError(404, 'Student not found');
      const next = { ...before, ...b };
      await c.query('update students set full_name = $3, class_id = $4, photo_url = $5, status = $6 where id = $1 and school_id = $2', [p.id, req.ctx.schoolId, next.full_name, next.class_id, next.photo_url, next.status]);
      await audit(c, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'student.update', entity: 'student', entity_id: p.id, before, after: next });
    });
    return { ok: true };
  });
  app.post('/students/:id/guardians', { preHandler: ADMIN }, async (req, reply) => {
    const p = id.parse(req.params);
    const b = z.object({ full_name: z.string().min(2), phone: z.string().min(7).max(20).nullish(), email: z.string().email().nullish(), relationship: z.string().nullish() }).parse(req.body);
    const gid = await tx(async (c) => {
      const [g] = await q(c, 'insert into guardians (school_id, full_name, phone, email) values ($1,$2,$3,$4) returning id', [req.ctx.schoolId, b.full_name, b.phone ?? null, b.email ?? null]);
      // Composite FK (school_id, student_id) makes linking to another school's student impossible.
      await c.query('insert into student_guardians (school_id, student_id, guardian_id, relationship) values ($1,$2,$3,$4)', [req.ctx.schoolId, p.id, g.id, b.relationship ?? null]);
      return g.id;
    });
    return reply.code(201).send({ id: gid });
  });
  app.patch('/guardians/:id', { preHandler: ADMIN }, async (req) => {
    const p = id.parse(req.params);
    const b = z.object({ full_name: z.string().min(2).optional(), phone: z.string().nullable().optional(), email: z.string().email().nullable().optional(), notify_sms: z.boolean().optional(), notify_email: z.boolean().optional() }).parse(req.body);
    const [g] = await q(pool, 'select * from guardians where id = $1 and school_id = $2', [p.id, req.ctx.schoolId]);
    if (!g) throw new HttpError(404, 'Guardian not found');
    const n = { ...g, ...b };
    await pool.query('update guardians set full_name = $2, phone = $3, email = $4, notify_sms = $5, notify_email = $6 where id = $1', [p.id, n.full_name, n.phone, n.email, n.notify_sms, n.notify_email]);
    return { ok: true };
  });

  // ---------- NFC cards ----------
  /** Assign or replace a student's card. Replacing deactivates the old card. */
  app.put('/students/:id/card', { preHandler: ADMIN }, async (req) => {
    const p = id.parse(req.params);
    const b = z.object({ uid: z.string().min(8).max(32), reassign: z.boolean().default(false) }).parse(req.body);
    const uid = normalizeUid(b.uid);
    if (uid.length < 8 || uid.length > 20) throw new HttpError(400, 'Card UID must be 4 to 10 bytes of hex');
    return tx(async (c) => {
      const [student] = await q(c, 'select id from students where id = $1 and school_id = $2 for update', [p.id, req.ctx.schoolId]);
      if (!student) throw new HttpError(404, 'Student not found');
      let [card] = await q(c, 'select * from cards where uid = $1 for update', [uid]);
      if (card && card.school_id !== req.ctx.schoolId) throw new HttpError(409, 'This card is registered elsewhere');
      if (card) {
        const [held] = await q(c, 'select a.id, a.student_id, s.full_name from card_assignments a join students s on s.id = a.student_id where a.card_id = $1 and a.unassigned_at is null', [card.id]);
        if (held?.student_id === p.id && card.status === 'active') return { card_id: card.id, uid, unchanged: true };
        if (held && held.student_id !== p.id) {
          if (!b.reassign) throw new HttpError(409, `Card is currently assigned to ${held.full_name}. Send reassign=true to move it.`);
          await c.query('update card_assignments set unassigned_at = now() where id = $1', [held.id]);
        }
        if (card.status !== 'active') await c.query(`update cards set status = 'active', status_changed_at = now() where id = $1`, [card.id]);
      } else {
        [card] = await q(c, 'insert into cards (school_id, uid) values ($1,$2) returning *', [req.ctx.schoolId, uid]);
      }
      const [old] = await q(c, 'select a.id, a.card_id from card_assignments a where a.student_id = $1 and a.unassigned_at is null', [p.id]);
      if (old && old.card_id !== card.id) {
        await c.query('update card_assignments set unassigned_at = now() where id = $1', [old.id]);
        await c.query(`update cards set status = 'inactive', status_changed_at = now() where id = $1`, [old.card_id]);
      }
      if (!old || old.card_id !== card.id) await c.query('insert into card_assignments (school_id, card_id, student_id) values ($1,$2,$3)', [req.ctx.schoolId, card.id, p.id]);
      await audit(c, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'card.assign', entity: 'student', entity_id: p.id, after: { uid, replaced_card: old?.card_id ?? null } });
      return { card_id: card.id, uid };
    });
  });
  app.delete('/students/:id/card', { preHandler: ADMIN }, async (req) => {
    const p = id.parse(req.params);
    const r = await pool.query('update card_assignments set unassigned_at = now() where student_id = $1 and school_id = $2 and unassigned_at is null', [p.id, req.ctx.schoolId]);
    await audit(pool, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'card.unassign', entity: 'student', entity_id: p.id });
    return { unassigned: r.rowCount };
  });
  app.get('/cards', { preHandler: OFFICER }, async (req) => q(pool,
    `select k.id, k.uid, k.status, k.status_changed_at, s.id as student_id, s.full_name, s.student_no
     from cards k left join card_assignments a on a.card_id = k.id and a.unassigned_at is null left join students s on s.id = a.student_id
     where k.school_id = $1 order by k.created_at desc`, [req.ctx.schoolId]));
  app.patch('/cards/:id', { preHandler: ADMIN }, async (req) => {
    const p = id.parse(req.params);
    const b = z.object({ status: z.enum(['active', 'inactive', 'lost']) }).parse(req.body);
    const r = await pool.query('update cards set status = $3, status_changed_at = now() where id = $1 and school_id = $2', [p.id, req.ctx.schoolId, b.status]);
    if (!r.rowCount) throw new HttpError(404, 'Card not found');
    await audit(pool, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'card.status', entity: 'card', entity_id: p.id, after: b });
    return { ok: true };
  });

  // ---------- readers ----------
  app.get('/readers', { preHandler: OFFICER }, async (req) => q(pool,
    `select id, name, location, model, status, settings, last_seen_at, last_sync_at, created_at,
            coalesce(last_seen_at > now() - make_interval(secs => $2), false) as online
     from readers where school_id = $1 order by name`, [req.ctx.schoolId, config.readerOnlineWindowSec]));
  /** Registers a reader. The secret is returned exactly once; it is stored encrypted and never shown again. */
  app.post('/readers', { preHandler: ADMIN }, async (req, reply) => {
    const b = z.object({ name: z.string().min(2), location: z.string().nullish(), model: z.string().nullish() }).parse(req.body);
    const secret = newSecret();
    const [r] = await q(pool, 'insert into readers (school_id, name, location, model, secret_enc) values ($1,$2,$3,$4,$5) returning id', [req.ctx.schoolId, b.name, b.location ?? null, b.model ?? null, seal(secret)]);
    await audit(pool, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'reader.register', entity: 'reader', entity_id: r.id });
    return reply.code(201).send({ id: r.id, secret });
  });
  app.patch('/readers/:id', { preHandler: ADMIN }, async (req) => {
    const p = id.parse(req.params);
    const b = z.object({ name: z.string().min(2).optional(), location: z.string().nullable().optional(), status: z.enum(['active', 'disabled']).optional(), settings: z.record(z.string(), z.unknown()).optional() }).parse(req.body);
    const [before] = await q(pool, 'select name, location, status, settings from readers where id = $1 and school_id = $2', [p.id, req.ctx.schoolId]);
    if (!before) throw new HttpError(404, 'Reader not found');
    const n = { ...before, ...b };
    await pool.query('update readers set name = $2, location = $3, status = $4, settings = $5 where id = $1', [p.id, n.name, n.location, n.status, JSON.stringify(n.settings)]);
    await audit(pool, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'reader.update', entity: 'reader', entity_id: p.id, before, after: n });
    return { ok: true };
  });
  app.post('/readers/:id/rotate-secret', { preHandler: ADMIN }, async (req) => {
    const p = id.parse(req.params);
    const secret = newSecret();
    const r = await pool.query('update readers set secret_enc = $3 where id = $1 and school_id = $2', [p.id, req.ctx.schoolId, seal(secret)]);
    if (!r.rowCount) throw new HttpError(404, 'Reader not found');
    await audit(pool, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'reader.rotate_secret', entity: 'reader', entity_id: p.id });
    return { secret };
  });
  app.get('/readers/:id/activity', { preHandler: OFFICER }, async (req) => {
    const p = id.parse(req.params);
    const [r] = await q(pool, 'select id from readers where id = $1 and school_id = $2', [p.id, req.ctx.schoolId]);
    if (!r) throw new HttpError(404, 'Reader not found');
    const taps = await q(pool, `select t.card_uid, t.tapped_at, t.received_at, t.outcome, s.full_name from tap_events t left join students s on s.id = t.student_id where t.reader_id = $1 order by t.received_at desc, t.id desc limit 200`, [p.id]);
    const sync = await q(pool, 'select ok, detail, event_count, at from reader_sync_log where reader_id = $1 order by at desc limit 100', [p.id]);
    return { taps, sync };
  });

  // ---------- attendance ----------
  app.get('/attendance', { preHandler: STAFF }, async (req) => {
    const school = await loadSchool(req.ctx.schoolId);
    const f = z.object({ day: dayStr.optional(), class_id: z.string().uuid().optional() }).parse(req.query);
    const day = f.day ?? localParts(new Date(), school.timezone).day;
    const params: unknown[] = [req.ctx.schoolId, day, f.class_id ?? null];
    const scope = classScope(req.ctx, 's.class_id', params);
    const rows = await q(pool,
      `select s.id as student_id, s.student_no, s.full_name, c.name as class,
              coalesce(a.status, 'not_recorded') as status, a.check_in_at, a.check_out_at, coalesce(a.early_departure, false) as early_departure, a.source, a.note
       from students s left join classes c on c.id = s.class_id left join attendance a on a.student_id = s.id and a.day = $2
       where s.school_id = $1 and s.status = 'active' and ($3::uuid is null or s.class_id = $3) and ${scope}
       order by c.name nulls last, s.full_name`, params);
    return { day, rows };
  });

  /** Manual entry or correction. A reason is mandatory and the before/after is written to the audit trail. */
  app.put('/attendance/:id/:day', { preHandler: OFFICER }, async (req) => {
    const p = z.object({ id: z.string().uuid(), day: dayStr }).parse(req.params);
    const b = z.object({
      status: z.enum(['present', 'late', 'absent', 'excused']), reason: z.string().min(3).max(300),
      check_in_at: z.string().datetime({ offset: true }).nullish(), check_out_at: z.string().datetime({ offset: true }).nullish(), early_departure: z.boolean().default(false),
    }).parse(req.body);
    return tx(async (c) => {
      const [s] = await q(c, 'select id from students where id = $1 and school_id = $2', [p.id, req.ctx.schoolId]);
      if (!s) throw new HttpError(404, 'Student not found');
      await c.query('select pg_advisory_xact_lock(hashtext($1))', [`${p.id}:${p.day}`]);
      const [before] = await q(c, 'select status, check_in_at, check_out_at, early_departure, source, note from attendance where student_id = $1 and day = $2', [p.id, p.day]);
      const [after] = await q(c,
        `insert into attendance (school_id, student_id, day, status, check_in_at, check_out_at, early_departure, source, note)
         values ($1,$2,$3,$4,$5,$6,$7,'manual',$8)
         on conflict (student_id, day) do update set status = excluded.status, check_in_at = excluded.check_in_at, check_out_at = excluded.check_out_at,
           early_departure = excluded.early_departure, source = 'manual', note = excluded.note, updated_at = now()
         returning status, check_in_at, check_out_at, early_departure, source, note`,
        [req.ctx.schoolId, p.id, p.day, b.status, b.check_in_at ?? before?.check_in_at ?? null, b.check_out_at ?? before?.check_out_at ?? null, b.early_departure, b.reason]);
      await audit(c, { school_id: req.ctx.schoolId, actor_id: req.ctx.userId, action: 'attendance.manual', entity: 'attendance', entity_id: `${p.id}:${p.day}`, before, after, reason: b.reason });
      return after;
    });
  });

  app.get('/students/:id/attendance', { preHandler: STAFF }, async (req) => {
    const p = id.parse(req.params);
    const f = z.object({ from: dayStr, to: dayStr }).parse(req.query);
    const params: unknown[] = [p.id, req.ctx.schoolId, f.from, f.to];
    const scope = classScope(req.ctx, 's.class_id', params);
    return q(pool,
      `select a.day, a.status, a.check_in_at, a.check_out_at, a.early_departure, a.source, a.note
       from attendance a join students s on s.id = a.student_id
       where a.student_id = $1 and a.school_id = $2 and a.day between $3 and $4 and ${scope} order by a.day desc`, params);
  });

  app.get('/notifications', { preHandler: OFFICER }, async (req) => {
    const f = z.object({ day: dayStr.optional() }).parse(req.query);
    return q(pool,
      `select n.id, n.day, n.event, n.channel, n.to_addr, n.body, n.status, n.provider, n.error, n.attempts, n.created_at, n.sent_at, s.full_name
       from notifications n join students s on s.id = n.student_id
       where n.school_id = $1 and ($2::date is null or n.day = $2) order by n.created_at desc limit 500`, [req.ctx.schoolId, f.day ?? null]);
  });

  app.get('/audit', { preHandler: ADMIN }, async (req) => q(pool,
    `select l.id, l.action, l.entity, l.entity_id, l.before, l.after, l.reason, l.at, u.name as actor
     from audit_log l left join users u on u.id = l.actor_id where l.school_id = $1 order by l.at desc limit 300`, [req.ctx.schoolId]));
}
