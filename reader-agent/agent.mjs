#!/usr/bin/env node
// KollraX Edu reader agent. Runs on the gate PC / Raspberry Pi next to the NFC reader.
// Every tap is written to disk first, then synced. Nothing is lost if power or internet drops.
//
//   READER_ID=... READER_SECRET=... SERVER_URL=https://api.example.com node agent.mjs --pcsc
//   ... node agent.mjs --stdin      (keyboard-wedge readers, or type/pipe UIDs to simulate taps)
//
// Needs Node 20+. --pcsc additionally needs `npm i pcsc-mini` and the PC/SC service (pcscd on Linux, winscard on Windows).
// On Windows: pcsc-mini includes prebuilt binaries; no Visual Studio needed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import readline from 'node:readline';

const SERVER = (process.env.SERVER_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const ID = process.env.READER_ID;
const SECRET = process.env.READER_SECRET;
const QUEUE = process.env.QUEUE_FILE ?? './kollrax-queue.jsonl';
const SYNC_MS = Number(process.env.SYNC_INTERVAL_MS ?? 3000);
const LOCAL_DEBOUNCE_MS = Number(process.env.LOCAL_DEBOUNCE_MS ?? 3000); // card held on the reader
if (!ID || !SECRET) { console.error('READER_ID and READER_SECRET are required'); process.exit(1); }

let clockOffsetSec = 0; // server time minus local time, learned from every response
const lastSeen = new Map();
let syncing = false;

const pending = () => (fs.existsSync(QUEUE) ? fs.readFileSync(QUEUE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

export function recordTap(rawUid) {
  const uid = String(rawUid).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (uid.length < 8) return;
  const now = Date.now();
  if (now - (lastSeen.get(uid) ?? 0) < LOCAL_DEBOUNCE_MS) return;
  lastSeen.set(uid, now);
  const ev = { event_id: crypto.randomUUID(), card_uid: uid, tapped_at: new Date(now + clockOffsetSec * 1000).toISOString() };
  const fd = fs.openSync(QUEUE, 'a');
  fs.writeSync(fd, JSON.stringify(ev) + '\n');
  fs.fsyncSync(fd); // on disk before we beep
  fs.closeSync(fd);
  console.log(`tap ${uid} queued`);
  sync();
}

async function call(path, body) {
  const payload = JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000) + clockOffsetSec;
  const sig = crypto.createHmac('sha256', SECRET).update(`${ts}.${payload}`).digest('hex');
  const res = await fetch(SERVER + path, {
    method: 'POST', body: payload, signal: AbortSignal.timeout(15000),
    headers: { 'content-type': 'application/json', 'x-reader-id': ID, 'x-timestamp': String(ts), 'x-signature': sig },
  });
  const json = await res.json().catch(() => ({}));
  if (json.server_time) clockOffsetSec = json.server_time - Math.floor(Date.now() / 1000);
  return { status: res.status, json };
}

async function sync() {
  if (syncing) return;
  syncing = true;
  try {
    const batch = pending().slice(0, 200);
    if (!batch.length) { await call('/v1/reader/heartbeat', {}); return; }
    const { status, json } = await call('/v1/reader/events', { events: batch });
    if (status === 200) {
      const acked = new Set(json.results.map((r) => r.event_id));
      for (const r of json.results) console.log(`  ${r.outcome}${r.duplicate ? ' (already synced)' : ''} ${r.student ?? ''}`);
      // Rewrite atomically, keeping anything tapped while this request was in flight.
      const rest = pending().filter((e) => !acked.has(e.event_id));
      fs.writeFileSync(QUEUE + '.tmp', rest.map((e) => JSON.stringify(e)).join('\n') + (rest.length ? '\n' : ''));
      fs.renameSync(QUEUE + '.tmp', QUEUE);
    } else if (status === 401 && json.error === 'clock_skew') {
      console.warn('clock corrected from server time; retrying'); // offset already updated by call()
    } else {
      console.error(`sync refused: ${status} ${json.error ?? ''} — ${batch.length} taps kept on disk`);
    }
  } catch (e) {
    console.warn(`offline (${e.message}); ${pending().length} taps waiting`);
  } finally {
    syncing = false;
  }
}

if (process.argv.includes('--pcsc')) {
  const { Client, CardMode, ReaderStatus } = await import('pcsc-mini');
  const client = new Client();
  client.on('reader', (reader) => {
    console.log(`reader attached: ${reader}`);
    let card = null;
    reader.on('change', async (status, atr) => {
      if (!status.has(ReaderStatus.PRESENT)) return;
      if (status.hasAny(ReaderStatus.MUTE, ReaderStatus.IN_USE)) return;
      try {
        card = await reader.connect(CardMode.SHARED);
        const state = await card.state();
        const uid = Array.from(state.atr).map(b => b.toString(16).toUpperCase().padStart(2, '0')).join('');
        recordTap(uid);
      } catch (e) {
        console.error('card read error', e.message);
      }
    });
    reader.on('disconnect', () => {
      if (card) {
        card.disconnect().catch(() => {});
        card = null;
      }
      console.warn('reader detached');
    });
  });
  client.on('error', (e) => console.error('pcsc error', e.message));
  client.start();
} else if (process.argv.includes('--stdin')) {
  console.log('Type or scan a card UID and press Enter.');
  readline.createInterface({ input: process.stdin }).on('line', recordTap);
} else {
  console.error('Choose a mode: --pcsc or --stdin'); process.exit(1);
}
setInterval(sync, SYNC_MS);
sync();
