import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit, config, defaultSettings, hashPassword, HttpError, pool, q, tx } from './core.js';
import { guard } from './portal-app.js';

/** KollraX team only. */
export async function platformRoutes(app: FastifyInstance) {
  app.addHook('preHandler', guard('super_admin'));

  app.get('/plans', async () => q(pool, 'select * from plans order by student_limit'));

  app.get('/schools', async () => q(pool,
    `select s.id, s.name, s.slug, s.status, s.created_at, p.name as plan, p.student_limit,
       (select count(*)::int from students where school_id = s.id and status = 'active') as students,
       (select count(*)::int from readers where school_id = s.id) as readers
     from schools s join plans p on p.id = s.plan_id order by s.created_at desc`));

  app.post('/schools', async (req, reply) => {
    const b = z.object({
      name: z.string().min(2), slug: z.string().regex(/^[a-z0-9-]{2,40}$/), plan_id: z.number().int(),
      timezone: z.string().default('Africa/Lagos'),
      admin: z.object({ name: z.string().min(2), email: z.string().email(), password: z.string().min(10) }),
    }).parse(req.body);
    const out = await tx(async (c) => {
      const [s] = await q(c, 'insert into schools (name, slug, plan_id, timezone, settings) values ($1,$2,$3,$4,$5) returning id',
        [b.name, b.slug, b.plan_id, b.timezone, JSON.stringify(defaultSettings)]);
      const [u] = await q(c, `insert into users (school_id, role, name, email, password_hash) values ($1,'school_admin',$2,$3,$4) returning id`,
        [s.id, b.admin.name, b.admin.email, hashPassword(b.admin.password)]);
      await audit(c, { school_id: s.id, actor_id: req.ctx.userId, action: 'school.create', entity: 'school', entity_id: s.id });
      return { id: s.id, admin_id: u.id };
    });
    return reply.code(201).send(out);
  });

  app.patch('/schools/:id', async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ status: z.enum(['active', 'suspended', 'deactivated']).optional(), plan_id: z.number().int().optional(), name: z.string().min(2).optional() }).parse(req.body);
    const [before] = await q(pool, 'select status, plan_id, name from schools where id = $1', [id]);
    if (!before) throw new HttpError(404, 'School not found');
    await pool.query('update schools set status = coalesce($2, status), plan_id = coalesce($3, plan_id), name = coalesce($4, name) where id = $1', [id, b.status ?? null, b.plan_id ?? null, b.name ?? null]);
    await audit(pool, { school_id: id, actor_id: req.ctx.userId, action: 'school.update', entity: 'school', entity_id: id, before, after: b });
    return { ok: true };
  });

  app.get('/stats', async () => {
    const [s] = await q(pool,
      `select (select count(*)::int from schools) as schools,
              (select count(*)::int from schools where status = 'active') as active_schools,
              (select count(*)::int from students where status = 'active') as students,
              (select count(*)::int from readers) as readers,
              (select count(*)::int from readers where last_seen_at > now() - make_interval(secs => $1)) as readers_online,
              (select count(*)::int from tap_events where received_at > now() - interval '24 hours') as taps_24h,
              (select count(*)::int from notifications where status = 'failed' and created_at > now() - interval '24 hours') as failed_notifications_24h,
              (select count(*)::int from reader_sync_log where not ok and at > now() - interval '24 hours') as rejected_reader_calls_24h`,
      [config.readerOnlineWindowSec]);
    return s;
  });

  app.get('/readers', async () => q(pool,
    `select r.id, r.name, r.location, r.model, r.status, r.last_seen_at, r.last_sync_at, s.name as school,
            coalesce(r.last_seen_at > now() - make_interval(secs => $1), false) as online
     from readers r join schools s on s.id = r.school_id order by s.name, r.name`, [config.readerOnlineWindowSec]));

  app.get('/reader-errors', async () => q(pool, 'select * from reader_sync_log where not ok order by at desc limit 200'));
}
