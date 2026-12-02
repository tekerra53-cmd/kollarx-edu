// Seeds realistic demo data for the pilot school so the dashboard, reports and
// messages screens show real-looking numbers. Idempotent: skips if already seeded.
// Usage: DATABASE_URL=... npx tsx --env-file=.env scripts/seed-demo.ts
import { randomUUID } from 'node:crypto';
import { pool, q, seal, defaultSettings } from '../src/core.js';

const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
const dowOf = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();
const at = (day: string, hh: number, mm: number) => `${day}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+01:00`;

const FIRST = ['Adaeze', 'Bola', 'Chidi', 'Damilola', 'Emeka', 'Funke', 'Gbenga', 'Halima', 'Ifeanyi', 'Jumoke', 'Kelechi', 'Lola', 'Musa', 'Ngozi', 'Obinna', 'Patience', 'Quadri', 'Rukayat', 'Segun', 'Tunde', 'Uche', 'Victoria', 'Wale', 'Yemi', 'Zainab', 'Chinedu', 'Blessing', 'David', 'Esther', 'Femi', 'Grace', 'Henry', 'Ismail', 'Joy', 'Kelvin', 'Lawal', 'Mary', 'Nnamdi', 'Opeyemi', 'Peter', 'Rahmat', 'Samuel', 'Temitope', 'Usman', 'Verity', 'Wisdom', 'Yetunde', 'Zubby'];
const LAST = ['Adeyemi', 'Balogun', 'Chukwu', 'Danjuma', 'Eze', 'Fashola', 'Gowon', 'Hassan', 'Ibrahim', 'Johnson', 'Kanu', 'Lawal', 'Mohammed', 'Nwachukwu', 'Okonkwo', 'Patel', 'Queen', 'Roberts', 'Salami', 'Thompson', 'Umar', 'Vanguard', 'Williams', 'Yakubu', 'Zaria', 'Okafor', 'Adebayo', 'Bello', 'Chacha', 'Dogo'];
const CLASSES = [
  { name: 'JSS 1A', level: 'JSS1', department: 'Science' },
  { name: 'JSS 1B', level: 'JSS1', department: 'Arts' },
  { name: 'JSS 2A', level: 'JSS2', department: 'Science' },
  { name: 'JSS 2B', level: 'JSS2', department: 'Commerce' },
  { name: 'SSS 1A', level: 'SSS1', department: 'Science' },
];

async function main() {
  const [school] = await q(pool, `select id, timezone from schools where slug = 'pilot-school'`);
  if (!school) throw new Error('Run scripts/seed.ts first to create the pilot school.');
  const schoolId = school.id as string;

  const [already] = await q(pool, `select id from classes where school_id = $1 and name = 'JSS 1A'`, [schoolId]);
  if (already) { console.log('Demo data already present; skipping.'); return; }

  // Classes
  const classIds: Record<string, string> = {};
  for (const c of CLASSES) {
    const [row] = await q(pool, `insert into classes (school_id, name, level, department) values ($1,$2,$3,$4) returning id`, [schoolId, c.name, c.level, c.department]);
    classIds[c.name] = row.id;
  }
  const classNames = CLASSES.map((c) => c.name);

  // Readers
  const readers: { id: string; name: string }[] = [];
  for (const r of [{ name: 'Main Gate', location: 'Entrance A', model: 'KX-R200' }, { name: 'Block B Door', location: 'Block B', model: 'KX-R200' }, { name: 'Dining Hall', location: 'Refectory', model: 'KX-R100' }]) {
    const [row] = await q(pool, `insert into readers (school_id, name, location, model, status, secret_enc) values ($1,$2,$3,$4,'active',$5) returning id`, [schoolId, r.name, r.location, r.model, seal(randomUUID())]);
    readers.push({ id: row.id, name: r.name });
  }

  // Students + guardians + cards
  const students: { id: string; no: string; name: string; classId: string; uid: string }[] = [];
  const N = 48;
  for (let i = 0; i < N; i++) {
    const name = `${FIRST[i % FIRST.length]} ${LAST[(i * 7 + 3) % LAST.length]}`;
    const no = `KX-${String(i + 1).padStart(4, '0')}`;
    const cls = classNames[i % classNames.length];
    const [s] = await q(pool, `insert into students (school_id, student_no, full_name, class_id, status) values ($1,$2,$3,$4,'active') returning id`, [schoolId, no, name, classIds[cls]]);
    const uid = randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase();
    const [card] = await q(pool, `insert into cards (school_id, uid, status) values ($1,$2,'active') returning id`, [schoolId, uid]);
    await pool.query(`insert into card_assignments (school_id, card_id, student_id) values ($1,$2,$3)`, [schoolId, card.id, s.id]);
    const gname = `${LAST[(i * 5 + 1) % LAST.length]} ${LAST[(i * 3 + 2) % LAST.length]}`;
    const [g] = await q(pool, `insert into guardians (school_id, full_name, phone, email, notify_sms, notify_email) values ($1,$2,$3,$4,true,true) returning id`, [schoolId, gname, `+2348${String(100000000 + i * 137).slice(0, 8)}`, `guardian${i + 1}@example.com`]);
    await pool.query(`insert into student_guardians (school_id, student_id, guardian_id, relationship) values ($1,$2,$3,'Parent')`, [schoolId, s.id, g.id]);
    students.push({ id: s.id, no, name, classId: classIds[cls], uid });
  }

  // Last 7 school days (incl. today)
  const days: string[] = [];
  const d = new Date();
  while (days.length < 7) {
    const ds = d.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
    const dow = dowOf(ds);
    if (dow >= 1 && dow <= 5) days.unshift(ds);
    d.setDate(d.getDate() - 1);
  }

  // Deterministic pseudo-random for stable distribution
  const frac = (n: number) => { const x = Math.sin(n) * 10000; return x - Math.floor(x); };

  for (let di = 0; di < days.length; di++) {
    const day = days[di];
    const isToday = day === todayStr();
    for (let i = 0; i < students.length; i++) {
      const st = students[i];
      const r = frac((di + 1) * 97 + i * 13);
      let status: string;
      if (r < 0.82) status = 'present';
      else if (r < 0.9) status = 'late';
      else if (r < 0.96) status = 'excused';
      else status = 'absent';

      let checkIn: string | null = null;
      let checkOut: string | null = null;
      let early = false;
      if (status === 'present' || status === 'late') {
        const mm = status === 'late' ? 5 + Math.floor(frac(i * 3 + di) * 25) : Math.floor(frac(i * 5 + di) * 55);
        const hh = status === 'late' ? 8 : 6;
        checkIn = at(day, hh, mm);
        if (frac(i * 11 + di * 7) > 0.82) { checkOut = at(day, 14, Math.floor(frac(i + di) * 50)); early = frac(i * 2 + di) > 0.6; }
      }
      await pool.query(
        `insert into attendance (school_id, student_id, day, status, check_in_at, check_out_at, early_departure, source) values ($1,$2,$3,$4,$5,$6,$7,'nfc')`,
        [schoolId, st.id, day, status, checkIn, checkOut, early],
      );

      // Taps for today feed the "Latest taps" panel
      if (isToday && checkIn) {
        const reader = readers[i % readers.length];
        await pool.query(
          `insert into tap_events (school_id, reader_id, event_id, card_uid, student_id, tapped_at, outcome) values ($1,$2,$3,$4,$5,$6,$7)`,
          [schoolId, reader.id, randomUUID(), st.uid, st.id, checkIn, status === 'late' ? 'check_in' : 'check_in'],
        );
        if (checkOut) {
          await pool.query(
            `insert into tap_events (school_id, reader_id, event_id, card_uid, student_id, tapped_at, outcome) values ($1,$2,$3,$4,$5,$6,'check_out')`,
            [schoolId, reader.id, randomUUID(), st.uid, st.id, checkOut],
          );
        }
      }
    }
  }

  // A few notifications for today so Messages isn't empty
  for (let i = 0; i < 6; i++) {
    const st = students[i * 5 % students.length];
    const [g] = await q(pool, `select guardian_id from student_guardians where student_id = $1 limit 1`, [st.id]);
    await pool.query(
      `insert into notifications (school_id, student_id, guardian_id, day, event, channel, to_addr, body, status, sent_at) values ($1,$2,$3,$4,'check_in','sms',$5,$6,'sent', now()) on conflict do nothing`,
      [schoolId, st.id, g.guardian_id, todayStr(), `+2348${String(100000000 + i).slice(0, 8)}`, `KollraX: ${st.name} arrived at school.`],
    );
  }

  console.log(`Seeded demo data for ${schoolId}: ${students.length} students, ${CLASSES.length} classes, ${readers.length} readers, ${days.length} days.`);
}

main().then(() => pool.end!()).catch(async (e) => { console.error(e); await pool.end!(); process.exit(1); });