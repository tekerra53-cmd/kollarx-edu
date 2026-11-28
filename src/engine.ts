import type pg from 'pg';
import { config, localParts, normalizeUid, pool, q, toMinutes, tx, withDefaults, type SchoolSettings } from './core.js';
import { enqueueNotifications } from './notify.js';

export interface TapIn { event_id: string; card_uid: string; tapped_at: string }
export interface TapResult { event_id: string; outcome: string; duplicate: boolean; student?: string }
interface School { id: string; name: string; timezone: string; settings: SchoolSettings }

const STALE_DAYS = 14;

export async function loadSchool(id: string): Promise<School> {
  const [s] = await q(pool, 'select id, name, timezone, settings from schools where id = $1', [id]);
  return { ...s, settings: withDefaults(s.settings) };
}

/**
 * Accepts a batch from an already-authenticated reader. Safe to call repeatedly with the same
 * events (offline re-sync): (reader_id, event_id) is unique, so replays return the first outcome.
 * Attendance is derived from the full set of taps for the student's day, so arrival order of
 * batches does not matter.
 */
export async function ingestBatch(reader: { id: string; school_id: string }, events: TapIn[]): Promise<TapResult[]> {
  const school = await loadSchool(reader.school_id);
  const ordered = [...events].sort((a, b) => a.tapped_at.localeCompare(b.tapped_at));
  const results: TapResult[] = [];
  for (const ev of ordered) results.push(await ingestOne(reader, school, ev));
  await pool.query('update readers set last_seen_at = now(), last_sync_at = now() where id = $1', [reader.id]);
  return results;
}

async function ingestOne(reader: { id: string; school_id: string }, school: School, ev: TapIn): Promise<TapResult> {
  const uid = normalizeUid(ev.card_uid);
  const at = new Date(ev.tapped_at);
  return tx(async (c) => {
    const ins = await q(c,
      `insert into tap_events (school_id, reader_id, event_id, card_uid, tapped_at, outcome)
       values ($1,$2,$3,$4,$5,'pending') on conflict (reader_id, event_id) do nothing returning id`,
      [school.id, reader.id, ev.event_id, uid, at]);
    if (!ins.length) {
      const [old] = await q(c, 'select outcome from tap_events where reader_id = $1 and event_id = $2', [reader.id, ev.event_id]);
      return { event_id: ev.event_id, outcome: old.outcome, duplicate: true };
    }
    const tapId = ins[0].id;
    const reject = async (outcome: string): Promise<TapResult> => {
      await c.query('update tap_events set outcome = $2 where id = $1', [tapId, outcome]);
      return { event_id: ev.event_id, outcome, duplicate: false };
    };

    const skewMs = config.readerClockSkewSec * 1000;
    if (at.getTime() > Date.now() + skewMs) return reject('bad_timestamp'); // reader clock is ahead
    if (at.getTime() < Date.now() - STALE_DAYS * 86400_000) return reject('stale');

    // Cards are looked up inside the reader's school only: tenant isolation at the door.
    const [card] = await q(c, 'select id, status, status_changed_at from cards where uid = $1 and school_id = $2', [uid, school.id]);
    if (!card) return reject('unknown_card');
    if (card.status !== 'active' && at >= card.status_changed_at) return reject('inactive_card');

    const [asg] = await q(c,
      `select a.student_id, s.status, s.full_name from card_assignments a join students s on s.id = a.student_id
       where a.card_id = $1 and a.assigned_at - make_interval(secs => $3) <= $2 and (a.unassigned_at is null or a.unassigned_at > $2)
       order by a.assigned_at desc limit 1`,
      [card.id, at, config.readerClockSkewSec]);
    if (!asg) return reject('unassigned_card');
    if (asg.status !== 'active') return reject('student_inactive');

    await c.query('update tap_events set student_id = $2 where id = $1', [tapId, asg.student_id]);
    const day = localParts(at, school.timezone).day;
    await recomputeDay(c, school, asg.student_id, day);
    const [row] = await q(c, 'select outcome from tap_events where id = $1', [tapId]);
    return { event_id: ev.event_id, outcome: row.outcome, duplicate: false, student: asg.full_name };
  });
}

/** Rebuilds one student's attendance row for one day from that day's taps. */
export async function recomputeDay(c: pg.PoolClient, school: School, studentId: string, day: string) {
  const s = school.settings;
  await c.query('select pg_advisory_xact_lock(hashtext($1))', [`${studentId}:${day}`]);
  const taps = await q<{ id: string; tapped_at: Date }>(c,
    `select id, tapped_at from tap_events
     where student_id = $1 and (tapped_at at time zone $2)::date = $3::date order by tapped_at, id`,
    [studentId, school.timezone, day]);
  const [prev] = await q(c, 'select * from attendance where student_id = $1 and day = $2', [studentId, day]);

  if (prev?.source === 'manual') {
    // An administrator's correction stands until an administrator changes it.
    await c.query(`update tap_events set outcome = 'ignored_manual' where id = any($1) and outcome = 'pending'`, [taps.map((t) => t.id)]);
    return;
  }

  const outcome = new Map<string, string>();
  const kept: { id: string; tapped_at: Date }[] = [];
  for (const t of taps) {
    const last = kept[kept.length - 1];
    if (last && t.tapped_at.getTime() - last.tapped_at.getTime() < s.debounce_seconds * 1000) outcome.set(t.id, 'debounced');
    else kept.push(t);
  }
  if (!kept.length) return;

  const checkIn = kept[0];
  let checkOut: (typeof kept)[number] | undefined;
  if (s.checkout_enabled) {
    for (let i = kept.length - 1; i > 0; i--) {
      if (localParts(kept[i].tapped_at, school.timezone).minutes >= toMinutes(s.checkout_from)) { checkOut = kept[i]; break; }
    }
  }
  for (const t of kept) outcome.set(t.id, t === checkIn ? 'check_in' : t === checkOut ? 'check_out' : 'ignored');

  const late = localParts(checkIn.tapped_at, school.timezone).minutes > toMinutes(s.late_after);
  const early = !!checkOut && localParts(checkOut.tapped_at, school.timezone).minutes < toMinutes(s.closes_at);
  await c.query(
    `insert into attendance (school_id, student_id, day, status, check_in_at, check_out_at, early_departure, source)
     values ($1,$2,$3,$4,$5,$6,$7,'nfc')
     on conflict (student_id, day) do update set status = excluded.status, check_in_at = excluded.check_in_at,
       check_out_at = excluded.check_out_at, early_departure = excluded.early_departure, source = 'nfc', updated_at = now()`,
    [school.id, studentId, day, late ? 'late' : 'present', checkIn.tapped_at, checkOut?.tapped_at ?? null, early]);
  for (const [id, o] of outcome) await c.query('update tap_events set outcome = $2 where id = $1', [id, o]);

  if (!prev?.check_in_at) await enqueueNotifications(c, school, studentId, day, late ? 'late' : 'check_in', checkIn.tapped_at);
  if (checkOut && !prev?.check_out_at) await enqueueNotifications(c, school, studentId, day, 'check_out', checkOut.tapped_at);
}

/** Marks every active student with no record for the day as absent. Idempotent. */
export async function closeDay(schoolId: string, day: string): Promise<number> {
  const r = await pool.query(
    `insert into attendance (school_id, student_id, day, status, source)
     select school_id, id, $2::date, 'absent', 'system' from students
     where school_id = $1 and status = 'active' and created_at::date <= $2::date
     on conflict (student_id, day) do nothing`, [schoolId, day]);
  return r.rowCount ?? 0;
}

/** Run periodically: closes the day for each school once its closing time has passed. */
export async function closeDueDays(now = new Date()) {
  for (const s of await q(pool, `select id, timezone, settings from schools where status = 'active'`)) {
    const st = withDefaults(s.settings);
    const lp = localParts(now, s.timezone);
    if (st.school_days.includes(lp.dow) && lp.minutes >= toMinutes(st.closes_at)) await closeDay(s.id, lp.day);
  }
}
