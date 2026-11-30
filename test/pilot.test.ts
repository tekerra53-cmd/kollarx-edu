// Covers the Section 7 pilot scenarios against a real Postgres database.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { defaultSettings, hashPassword, hmacHex, localParts, migrate, pool, q } from '../src/core.js';
import { buildApp } from '../src/portal-app.js';
import { closeDay } from '../src/engine.js';
import { processQueue } from '../src/notify.js';

let app: FastifyInstance;
const PW = 'a-long-test-password';
const tok: Record<string, string> = {};
const S: any = {}; // fixtures

const api = async (who: string, method: string, url: string, body?: unknown) => {
  const r = await app.inject({ method: method as any, url: `/api${url}`, headers: { authorization: `Bearer ${tok[who]}` }, payload: body as any });
  return { status: r.statusCode, body: r.headers['content-type']?.toString().includes('json') ? r.json() : r.rawPayload };
};
const tap = async (reader: { id: string; secret: string }, events: { card_uid: string; tapped_at: string; event_id?: string }[], opts: { ts?: number; secret?: string; mutate?: boolean } = {}) => {
  const payload = JSON.stringify({ events: events.map((e) => ({ event_id: e.event_id ?? crypto.randomUUID(), ...e })) });
  const ts = opts.ts ?? Math.floor(Date.now() / 1000);
  const sig = hmacHex(opts.secret ?? reader.secret, `${ts}.${payload}`);
  const r = await app.inject({ method: 'POST', url: '/v1/reader/events', payload: opts.mutate ? payload.replace('events', 'events ') : payload,
    headers: { 'content-type': 'application/json', 'x-reader-id': reader.id, 'x-timestamp': String(ts), 'x-signature': sig } });
  return { status: r.statusCode, body: r.json() };
};
/** An instant at HH:MM Lagos time, n days ago. Lagos is UTC+1 with no DST. */
const lagos = (daysAgo: number, hhmm: string) => {
  const day = localParts(new Date(Date.now() - daysAgo * 86400_000), 'Africa/Lagos').day;
  return { day, iso: `${day}T${hhmm}:00+01:00` };
};
const login = async (who: string, email: string) => {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PW } });
  assert.equal(r.statusCode, 200);
  tok[who] = r.json().token;
};
async function makeSchool(key: string) {
  const r = await api('root', 'POST', '/platform/schools', { name: `School ${key}`, slug: `school-${key}`, plan_id: 1, admin: { name: `Admin ${key}`, email: `admin@${key}.test`, password: PW } });
  assert.equal(r.status, 201);
  await login(key, `admin@${key}.test`);
  const reader = (await api(key, 'POST', '/readers', { name: 'Main gate', location: 'Gate 1', model: 'ACR122U' })).body;
  return { id: r.body.id, reader };
}
async function makeStudent(school: string, no: string, name: string, uid?: string, class_id?: string) {
  const r = await api(school, 'POST', '/students', { student_no: no, full_name: name, class_id, guardian: { full_name: `Parent of ${name}`, phone: '08030000000', email: `${no.toLowerCase()}@parents.test` } });
  assert.equal(r.status, 201);
  if (uid) assert.equal((await api(school, 'PUT', `/students/${r.body.id}/card`, { uid })).status, 200);
  return r.body.id as string;
}
const att = async (studentId: string, day: string) => (await q(pool, 'select * from attendance where student_id = $1 and day = $2', [studentId, day]))[0];

before(async () => {
  await pool.query('drop schema public cascade; create schema public');
  await migrate();
  app = await buildApp();
  await pool.query(`insert into users (role, name, email, password_hash) values ('super_admin','Root','root@kollrax.test',$1)`, [hashPassword(PW)]);
  await login('root', 'root@kollrax.test');
  S.a = await makeSchool('a');
  S.b = await makeSchool('b');
  S.jss1 = (await api('a', 'POST', '/classes', { name: 'JSS1' })).body.id;
  S.jss2 = (await api('a', 'POST', '/classes', { name: 'JSS2' })).body.id;
  S.ada = await makeStudent('a', 'A001', 'Ada Obi', '04:A1:B2:C3:D4:E5:01', S.jss1);
  S.bola = await makeStudent('a', 'A002', 'Bola Ade', '04A1B2C3D4E502', S.jss2);
  S.chi = await makeStudent('a', 'A003', 'Chi Eze', '04A1B2C3D4E503', S.jss1);
  // Cards were issued before the days these tests replay. A tap that predates its card's assignment is correctly rejected.
  await pool.query(`update card_assignments set assigned_at = now() - interval '10 days'`);
  await pool.query(`update students set created_at = now() - interval '10 days'`);
});
after(async () => { await app.close(); await pool.end(); });

test('student taps assigned card: attendance recorded and parent notified', async () => {
  const now = new Date();
  const r = await tap(S.a.reader, [{ card_uid: '04A1B2C3D4E501', tapped_at: now.toISOString() }]);
  assert.equal(r.status, 200);
  assert.equal(r.body.results[0].outcome, 'check_in');
  assert.equal(r.body.results[0].student, 'Ada Obi');
  const row = await att(S.ada, localParts(now, 'Africa/Lagos').day);
  assert.ok(['present', 'late'].includes(row.status));
  assert.equal(row.source, 'nfc');
  const notes = await q(pool, 'select channel, event, status, body from notifications where student_id = $1', [S.ada]);
  assert.deepEqual(notes.map((n) => n.channel).sort(), ['email', 'sms']);
  assert.match(notes[0].body, /Ada Obi/);
  await processQueue();
  const sent = await q(pool, `select status from notifications where student_id = $1`, [S.ada]);
  assert.ok(sent.every((n) => n.status === 'sent'));
  const dash = (await api('a', 'GET', '/dashboard/today')).body;
  assert.equal(dash.totals.present, 1);
  assert.equal(dash.totals.registered, 3);
});

test('repeated taps inside the debounce window create no second record or message', async () => {
  const r = await tap(S.a.reader, [{ card_uid: '04A1B2C3D4E501', tapped_at: new Date().toISOString() }]);
  assert.equal(r.body.results[0].outcome, 'debounced');
  const [{ n }] = await q(pool, 'select count(*)::int as n from attendance where student_id = $1', [S.ada]);
  assert.equal(n, 1);
  const [{ m }] = await q(pool, 'select count(*)::int as m from notifications where student_id = $1', [S.ada]);
  assert.equal(m, 2);
});

test('unregistered card is logged and rejected', async () => {
  const r = await tap(S.a.reader, [{ card_uid: '04FFFFFFFFFFFF', tapped_at: new Date().toISOString() }]);
  assert.equal(r.body.results[0].outcome, 'unknown_card');
});

test('deactivated card is rejected', async () => {
  const cards = (await api('a', 'GET', '/cards')).body;
  const card = cards.find((c: any) => c.uid === '04A1B2C3D4E503');
  await api('a', 'PATCH', `/cards/${card.id}`, { status: 'lost' });
  const r = await tap(S.a.reader, [{ card_uid: '04A1B2C3D4E503', tapped_at: new Date(Date.now() + 1000).toISOString() }]);
  assert.equal(r.body.results[0].outcome, 'inactive_card');
  assert.equal((await q(pool, 'select 1 from attendance where student_id = $1', [S.chi])).length, 0);
  await api('a', 'PATCH', `/cards/${card.id}`, { status: 'active' });
});

test('unauthorized readers are rejected: a card UID alone proves nothing', async () => {
  const ev = [{ card_uid: '04A1B2C3D4E502', tapped_at: new Date().toISOString() }];
  assert.equal((await tap({ id: crypto.randomUUID(), secret: 'x' }, ev)).status, 401);          // unknown device
  assert.equal((await tap(S.a.reader, ev, { secret: 'wrong-secret' })).body.error, 'bad_signature');
  assert.equal((await tap(S.a.reader, ev, { mutate: true })).body.error, 'bad_signature');       // body altered in transit
  assert.equal((await tap(S.a.reader, ev, { ts: Math.floor(Date.now() / 1000) - 3600 })).body.error, 'clock_skew'); // replayed old request
  const r2 = (await api('a', 'POST', '/readers', { name: 'Lost reader' })).body;
  await api('a', 'PATCH', `/readers/${r2.id}`, { status: 'disabled' });
  const dis = await tap(r2, ev);
  assert.equal(dis.status, 403);
  assert.equal(dis.body.error, 'reader_disabled');
  assert.equal((await q(pool, 'select 1 from attendance where student_id = $1', [S.bola])).length, 0);
  const [{ n }] = await q(pool, 'select count(*)::int as n from reader_sync_log where not ok');
  assert.equal(n, 5);
});

test('offline events sync later with original timestamps; re-sync creates no duplicates', async () => {
  const inn = lagos(1, '07:40'), out = lagos(1, '15:10');
  const events = [
    { event_id: crypto.randomUUID(), card_uid: '04A1B2C3D4E502', tapped_at: out.iso }, // deliberately out of order
    { event_id: crypto.randomUUID(), card_uid: '04A1B2C3D4E502', tapped_at: inn.iso },
  ];
  const first = await tap(S.a.reader, events);
  assert.deepEqual(first.body.results.map((r: any) => r.outcome), ['check_in', 'check_out']);
  const row = await att(S.bola, inn.day);
  assert.equal(row.status, 'present');
  assert.equal(row.check_in_at.toISOString(), new Date(inn.iso).toISOString());
  assert.equal(row.check_out_at.toISOString(), new Date(out.iso).toISOString());
  assert.equal(row.early_departure, false);
  const again = await tap(S.a.reader, events);
  assert.ok(again.body.results.every((r: any) => r.duplicate));
  const [{ n }] = await q(pool, 'select count(*)::int as n from tap_events where student_id = $1', [S.bola]);
  assert.equal(n, 2);
  // Events more than NOTIFY_MAX_AGE_HOURS old update the record without messaging the parent.
  assert.equal((await q(pool, 'select 1 from notifications where student_id = $1', [S.bola])).length, 0);
});

test('check-in and check-out arriving in separate batches, check-out first', async () => {
  const inn = lagos(2, '08:30'), out = lagos(2, '13:00');
  await tap(S.a.reader, [{ card_uid: '04A1B2C3D4E502', tapped_at: out.iso }]);
  await tap(S.a.reader, [{ card_uid: '04A1B2C3D4E502', tapped_at: inn.iso }]);
  const row = await att(S.bola, inn.day);
  assert.equal(row.status, 'late');             // 08:30 is after late_after 08:00
  assert.equal(row.check_in_at.toISOString(), new Date(inn.iso).toISOString());
  assert.equal(row.check_out_at.toISOString(), new Date(out.iso).toISOString());
  assert.equal(row.early_departure, true);      // 13:00 is before closes_at 14:30
});

test('incorrect card assignment can be corrected; history keeps old taps with the old holder', async () => {
  const clash = await api('a', 'PUT', `/students/${S.chi}/card`, { uid: '04A1B2C3D4E502' });
  assert.equal(clash.status, 409);
  assert.match(clash.body.error, /Bola Ade/);
  const dana = await makeStudent('a', 'A004', 'Dana Musa', undefined, S.jss2);
  assert.equal((await api('a', 'PUT', `/students/${dana}/card`, { uid: '04A1B2C3D4E502', reassign: true })).status, 200);
  const r = await tap(S.a.reader, [{ card_uid: '04A1B2C3D4E502', tapped_at: new Date(Date.now() + 2000).toISOString() }]);
  assert.equal(r.body.results[0].student, 'Dana Musa');
  const old = await tap(S.a.reader, [{ card_uid: '04A1B2C3D4E502', tapped_at: lagos(3, '07:30').iso }]); // queued before the reassignment
  assert.equal(old.body.results[0].student, 'Bola Ade');
});

test('schools are isolated from each other', async () => {
  assert.equal((await api('b', 'GET', `/students/${S.ada}`)).status, 404);
  assert.equal((await api('b', 'GET', '/students')).body.length, 0);
  assert.equal((await api('b', 'PUT', `/attendance/${S.ada}/2026-01-05`, { status: 'present', reason: 'cross-tenant attempt' })).status, 404);
  assert.equal((await api('b', 'PATCH', `/readers/${S.a.reader.id}`, { status: 'disabled' })).status, 404);
  const bStudent = await makeStudent('b', 'B001', 'Bisi Bello');
  assert.equal((await api('b', 'PUT', `/students/${bStudent}/card`, { uid: '04A1B2C3D4E501' })).status, 409); // school A's card
  const r = await tap(S.b.reader, [{ card_uid: '04A1B2C3D4E501', tapped_at: new Date().toISOString() }]);      // A's card at B's gate
  assert.equal(r.body.results[0].outcome, 'unknown_card');
  assert.equal((await api('b', 'POST', '/platform/schools', {})).status, 403);
});

test('manual correction is audited and is not overwritten by a later tap', async () => {
  const d = lagos(4, '07:30');
  assert.equal((await api('a', 'PUT', `/attendance/${S.chi}/${d.day}`, { status: 'excused' })).status, 400); // reason required
  const r = await api('a', 'PUT', `/attendance/${S.chi}/${d.day}`, { status: 'excused', reason: 'Hospital appointment, letter on file' });
  assert.equal(r.body.source, 'manual');
  const t = await tap(S.a.reader, [{ card_uid: '04A1B2C3D4E503', tapped_at: d.iso }]);
  assert.equal(t.body.results[0].outcome, 'ignored_manual');
  assert.equal((await att(S.chi, d.day)).status, 'excused');
  const [log] = await q(pool, `select * from audit_log where action = 'attendance.manual' and entity_id = $1`, [`${S.chi}:${d.day}`]);
  assert.equal(log.after.status, 'excused');
  assert.match(log.reason, /Hospital/);
});

test('roles: teacher sees only assigned classes; officer cannot manage students', async () => {
  const t = (await api('a', 'POST', '/users', { name: 'Mr T', email: 't@a.test', password: PW, role: 'teacher' })).body;
  await api('a', 'POST', '/users', { name: 'Ms O', email: 'o@a.test', password: PW, role: 'attendance_officer' });
  await api('a', 'PUT', `/classes/${S.jss1}/teachers`, { user_ids: [t.id] });
  await login('teacher', 't@a.test');
  await login('officer', 'o@a.test');
  const seen = (await api('teacher', 'GET', '/students')).body.map((s: any) => s.full_name).sort();
  assert.deepEqual(seen, ['Ada Obi', 'Chi Eze']);
  assert.equal((await api('teacher', 'GET', `/students/${S.bola}`)).status, 404);
  assert.equal((await api('teacher', 'PUT', `/attendance/${S.ada}/2026-01-05`, { status: 'present', reason: 'nope' })).status, 403);
  assert.equal((await api('officer', 'POST', '/students', { student_no: 'X', full_name: 'Nope Nope' })).status, 403);
  assert.equal((await api('officer', 'GET', '/attendance')).status, 200);
  assert.equal((await api('a', 'GET', '/platform/stats')).status, 403);
});

test('closing the day marks absentees; reports and exports work', async () => {
  const d = lagos(1, '00:00').day;
  await closeDay(S.a.id, d);
  assert.equal((await att(S.ada, d)).status, 'absent');
  assert.equal((await att(S.bola, d)).status, 'present'); // not overwritten
  const sum = (await api('a', 'GET', `/reports/summary?from=${d}&to=${d}&group=class`)).body;
  assert.ok(sum.find((r: any) => r.key === 'JSS1').absent >= 1);
  const xlsx = await api('a', 'GET', `/reports/export?from=${d}&to=${d}&format=xlsx`);
  assert.equal(xlsx.status, 200);
  assert.equal(xlsx.body.subarray(0, 2).toString(), 'PK');
  const pdf = await api('a', 'GET', `/reports/export?from=${d}&to=${d}&format=pdf`);
  assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');
});

test('bulk CSV import is all-or-nothing and the plan student limit is enforced', async () => {
  const bad = await api('b', 'POST', '/students/import', { csv: 'student_no,full_name,class,guardian_name,guardian_phone,guardian_email\nB010,Good Row,SS1,Mum,0803,\n,Missing Number,SS1,,,\nB010,Dup,SS1,,,' });
  assert.equal(bad.body.imported, 0);
  assert.equal(bad.body.errors.length, 2);
  const ok = await api('b', 'POST', '/students/import', { csv: 'student_no,full_name,class,guardian_name,guardian_phone,guardian_email\nB010,Good Row,SS1,Mum,08031112222,mum@x.test\nB011,Second Row,SS2,,,' });
  assert.equal(ok.body.imported, 2);
  assert.equal((await api('b', 'GET', '/classes')).body.length, 2);
  await pool.query(`update plans set student_limit = 3 where id = 1`);
  assert.equal((await api('b', 'POST', '/students', { student_no: 'B099', full_name: 'Over Limit' })).status, 402);
  await api('root', 'PATCH', `/platform/schools/${S.b.id}`, { status: 'suspended' });
  assert.equal((await api('b', 'GET', '/students')).status, 403);
  assert.equal((await tap(S.b.reader, [{ card_uid: '04AAAAAAAAAAAA', tapped_at: new Date().toISOString() }])).body.error, 'school_inactive');
});
