# KollraX Edu

NFC school attendance platform: multi-school SaaS backend, reader device API, reader agent and a pilot web portal.
This covers Phase 1 of the scope plus offline sync, which was pulled forward from Phase 2 (see "Decisions").

## Run it

```bash
docker compose up -d                 # Postgres 16
cp .env.example .env                 # fill JWT_SECRET and APP_KEY
npm install
export $(grep -v '^#' .env | xargs)
npm run seed                         # super admin + "Pilot School" admin; prints the password
npm start                            # API and portal on http://localhost:3000 (migrations run on boot)
npm test                             # needs DATABASE_URL pointing at a throwaway database: it is wiped
```

## Deploy: Cloudflare Workers + Supabase

The Worker entrypoint is `src/server.ts`. Fastify runs on `workerd` through the Node
HTTP server bridge (`cloudflare:node`), so the real Fastify app and its plugins are reused.
Do not put the database password or application keys in Git; configure them as secrets.

1. Create a Supabase project in a region close to your schools. In **Connect**, copy the
   **Transaction pooler** connection string (port `6543`).
2. Install Wrangler and authenticate: `npm i -D wrangler` then `npx wrangler login`.
3. Set the secrets (`npx wrangler secret put <NAME>`): `DATABASE_URL` (the Supabase pooler
   string), `JWT_SECRET`, `APP_KEY`, and `CRON_SECRET`. Generate each secret with
   `openssl rand -hex 32`. Optionally set `DATABASE_SSL=require`. Notification variables are
   only needed when a real Termii/SMTP account is ready; leaving both drivers as `log` is safe.
4. Apply the schema once with a direct (non-pooled) connection: point a local `.env`
   `DATABASE_URL` at Supabase and run `npm run seed`. It applies `migrations/001_init.sql`,
   creates the pilot accounts, and prints the initial password.
5. Deploy: `npm run cf:deploy` (or `npx wrangler deploy`). The Worker is served at
   `<name>.<subdomain>.workers.dev`. The `scheduled` cron runs every 5 minutes to send queued
   notifications and close absent days.
6. Local Worker preview: `npm run cf:dev` (reads secrets from `.dev.vars`).

The legacy `kollarx-edu.tekerra53.workers.dev` address redirects to the canonical
`kollrax-edu.tekerra53.workers.dev` deployment. Deploy that redirect separately with
`npx wrangler deploy --config wrangler-redirect.jsonc`.

Regenerate the bundled portal after editing `web/index.html`: `npm run bundle:web`.
The application connects with one pooled connection per warm isolate. For heavy production
traffic, add a Hyperdrive binding (`HYPERDRIVE`) and the Worker will use its connection string
automatically.

Pilot walk-through: sign in as the school admin, add students (or bulk upload), assign a card to each,
register a reader under Readers, copy the ID and secret, then on the gate machine:

```bash
READER_ID=... READER_SECRET=... SERVER_URL=https://your-api node reader-agent/agent.mjs --pcsc
# no hardware yet? simulate taps by typing UIDs:
READER_ID=... READER_SECRET=... node reader-agent/agent.mjs --stdin
```

## Layout

| Path | What |
|---|---|
| `migrations/001_init.sql` | Full schema |
| `src/core.ts` | Config, DB, crypto, time, audit |
| `src/portal-app.ts` | Auth, role guard, reader device API |
| `src/engine.ts` | Attendance engine |
| `src/notify.ts` | Notification outbox, Termii SMS, SMTP email |
| `src/routes.ts` | School, staff, students, cards, readers, attendance |
| `src/reports.ts` | Dashboard, summaries, PDF/Excel export |
| `src/platform.ts` | KollraX super-admin API |
| `reader-agent/agent.mjs` | Gate-side agent with on-disk offline queue |
| `web/index.html` | Pilot portal (no build step) |
| `test/pilot.test.ts` | Section 7 pilot scenarios |

Stack: Node 22, TypeScript, Fastify, PostgreSQL 16, zod. No ORM; SQL is in the route files.

## Reader protocol

`POST /v1/reader/events`, JSON body `{"events":[{"event_id":"<uuid made on the reader>","card_uid":"04A1B2C3D4E501","tapped_at":"2026-11-30T07:41:09+01:00"}]}`, up to 500 per call.

Headers: `X-Reader-Id`, `X-Timestamp` (unix seconds), `X-Signature` = hex HMAC-SHA256 of `"<timestamp>.<raw body>"` with the reader secret.

The response lists an outcome per event: `check_in`, `check_out`, `debounced`, `ignored`, `ignored_manual`,
`unknown_card`, `inactive_card`, `unassigned_card`, `student_inactive`, `bad_timestamp`, `stale`.
Every response carries `server_time` so a reader can correct its clock. `POST /v1/reader/heartbeat` (empty `{}` body, same headers) keeps the reader shown as online.

Any device that can do HTTPS and HMAC-SHA256 can be a reader, which is what keeps hardware modular: an ESP32 + PN532 Wi-Fi unit implements the same two calls.

## Decisions worth knowing

- **Attendance is derived, not accumulated.** Each tap is stored, then the student's day is rebuilt from all of that day's taps: first tap is check-in, last tap after `checkout_from` is check-out. Batches can arrive late, twice or out of order and the result is the same.
- **Offline sync is in Phase 1.** Idempotency (`reader_id` + `event_id` unique) has to be in the protocol from day one; retrofitting it means re-flashing every reader.
- **Tenant isolation** is enforced three ways: the school id comes only from the signed-in user, every query filters on it, and composite foreign keys stop a row in one school pointing at a row in another. Postgres row-level security is the next hardening step.
- **Card history.** Assignments are time-ranged, so a tap synced after a card was reassigned is credited to whoever held the card when it was tapped.
- **Manual corrections win** over later taps for that day and always need a reason; before and after go to `audit_log`.
- **Stale taps do not message parents.** Past `NOTIFY_MAX_AGE_HOURS` the record updates silently.
- **Absent** is written when the school's closing time passes. Before that the dashboard shows "not in".

## Not built yet

- Parent portal and parent logins (schema is ready: `guardians.user_id`, role `parent`).
- Subscription billing and payments (plans and student limits are enforced; no payment provider).
- WhatsApp channel, delivery-receipt webhooks, password reset by email, photo upload storage (currently a URL field).
- Support-request module for the platform dashboard.
- ESP32 firmware. The protocol above is the contract for it.
- The portal is a functional pilot UI, not the designed product UI.

## Before a real school uses it

1. Hardware is untested here. Verify with the actual reader and NTAG213 cards; `--pcsc` targets ACR122U-class PC/SC readers.
2. Reader clocks: a reader that boots offline with a wrong clock stamps wrong times. Use hardware with a battery-backed RTC, or do not accept taps until the first server contact.
3. Confirm the Termii request format and sender-ID/DND registration on your own account; the driver was written from documentation memory and has not sent a live SMS.
4. Run behind HTTPS (Caddy or nginx), set real `JWT_SECRET` and `APP_KEY`, and schedule `pg_dump` backups off the server.
5. Children's data: get NDPA advice before the pilot. Review and finalize the portal's draft privacy, cookie and terms notices; document parental consent or another legal basis, a data-processing agreement with each school, and a retention period for attendance history.
6. NTAG213 UIDs can be cloned with a phone. That is tolerable for attendance and not for the Phase 3 wallet; plan NTAG 424 DNA or DESFire cards before any money touches a card.
