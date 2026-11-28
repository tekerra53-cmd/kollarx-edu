// Creates the platform super administrator and a demo pilot school. Usage: npm run seed
import { defaultSettings, hashPassword, migrate, pool, q } from '../src/core.js';

await migrate();
const pw = process.env.SEED_PASSWORD ?? 'ChangeMe-Pilot-2026';
const [{ n }] = await q(pool, `select count(*)::int as n from users where role = 'super_admin'`);
if (!n) await pool.query(`insert into users (role, name, email, password_hash) values ('super_admin','KollraX Admin','admin@kollrax.example',$1)`, [hashPassword(pw)]);
const [exists] = await q(pool, `select id from schools where slug = 'pilot-school'`);
if (!exists) {
  const [s] = await q(pool, `insert into schools (name, slug, plan_id, settings) values ('Pilot School','pilot-school',1,$1) returning id`, [JSON.stringify(defaultSettings)]);
  await pool.query(`insert into users (school_id, role, name, email, password_hash) values ($1,'school_admin','Pilot School Admin','admin@pilot-school.example',$2)`, [s.id, hashPassword(pw)]);
}
console.log(`Seeded. Platform: admin@kollrax.example  School: admin@pilot-school.example  Password: ${pw}`);
await pool.end();
