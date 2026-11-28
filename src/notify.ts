import type pg from 'pg';
import nodemailer, { type Transporter } from 'nodemailer';
import { config, localParts, pool, q, type Db, type SchoolSettings } from './core.js';

export const defaultTemplates: Record<string, string> = {
  check_in: '{school}: {student} arrived at school at {time} on {date}.',
  late: '{school}: {student} arrived LATE at {time} on {date}.',
  check_out: '{school}: {student} left school at {time} on {date}.',
};

const render = (tpl: string, vars: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');

/** Writes to the outbox inside the attendance transaction; sending happens in the worker. */
export async function enqueueNotifications(
  c: pg.PoolClient, school: { id: string; name: string; timezone: string; settings: SchoolSettings },
  studentId: string, day: string, event: 'check_in' | 'late' | 'check_out', at: Date,
) {
  if (!school.settings.notify[event]) return;
  // A tap synced long after the fact updates the record but must not text a parent "arrived at 07:40" at night.
  if (Date.now() - at.getTime() > config.notifyMaxAgeHours * 3600_000) return;
  const [tpl] = await q(c, 'select body from notification_templates where school_id = $1 and event = $2', [school.id, event]);
  const [student] = await q(c, 'select full_name from students where id = $1', [studentId]);
  const lp = localParts(at, school.timezone);
  const body = render(tpl?.body ?? defaultTemplates[event], { school: school.name, student: student.full_name, time: lp.hhmm, date: lp.day });
  const guardians = await q(c,
    `select g.* from guardians g join student_guardians sg on sg.guardian_id = g.id where sg.student_id = $1`, [studentId]);
  for (const g of guardians) {
    const targets: [string, string | null][] = [];
    if (school.settings.channels.includes('sms') && g.notify_sms) targets.push(['sms', g.phone]);
    if (school.settings.channels.includes('email') && g.notify_email) targets.push(['email', g.email]);
    for (const [channel, to] of targets) {
      if (!to) continue;
      await c.query(
        `insert into notifications (school_id, student_id, guardian_id, day, event, channel, to_addr, body)
         values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing`,
        [school.id, studentId, g.id, day, event, channel, to, body]);
    }
  }
}

// ---------- providers ----------
interface SendResult { provider: string; ref?: string }
type Sender = (to: string, body: string) => Promise<SendResult>;

const logSender = (kind: string): Sender => async (to, body) => {
  if (process.env.NODE_ENV !== 'test') console.log(`[notify:${kind}] to=${to} ${body}`);
  return { provider: 'log' };
};

/** Termii (Nigerian SMS aggregator). Confirm endpoint and DND routing against your Termii account before go-live. */
const termiiSms: Sender = async (to, body) => {
  const res = await fetch('https://api.ng.termii.com/api/sms/send', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      api_key: config.termiiApiKey, to: to.replace(/^\+/, '').replace(/^0/, '234'), from: config.termiiSenderId,
      sms: body, type: 'plain', channel: process.env.TERMII_CHANNEL ?? 'dnd',
    }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`termii ${res.status}: ${JSON.stringify(json).slice(0, 200)}`);
  return { provider: 'termii', ref: json.message_id };
};

let transport: Transporter | undefined;
const smtpEmail: Sender = async (to, body) => {
  transport ??= nodemailer.createTransport(config.smtpUrl);
  const info = await transport.sendMail({ from: config.emailFrom, to, subject: 'School attendance update', text: body });
  return { provider: 'smtp', ref: info.messageId };
};

export const senders: Record<string, Sender> = {
  sms: config.smsDriver === 'termii' ? termiiSms : logSender('sms'),
  email: config.emailDriver === 'smtp' ? smtpEmail : logSender('email'),
};

/** Sends queued notifications. Multiple workers are safe (SKIP LOCKED). Retries up to 5 times. */
export async function processQueue(limit = 50, db: Db = pool): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const rows = await q(c, `select * from notifications where status = 'queued' order by created_at limit $1 for update skip locked`, [limit]);
    for (const n of rows) {
      try {
        const r = await senders[n.channel](n.to_addr, n.body);
        await c.query(`update notifications set status = 'sent', provider = $2, provider_ref = $3, sent_at = now(), attempts = attempts + 1, error = null where id = $1`, [n.id, r.provider, r.ref ?? null]);
      } catch (e: any) {
        await c.query(`update notifications set attempts = attempts + 1, error = $2, status = case when attempts + 1 >= 5 then 'failed' else 'queued' end where id = $1`, [n.id, String(e.message ?? e).slice(0, 500)]);
      }
    }
    await c.query('commit');
    return rows.length;
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }
}
