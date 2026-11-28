-- KollraX Edu core schema. Every school-owned table carries school_id.

create table plans (
  id            serial primary key,
  name          text not null unique,
  student_limit integer not null,
  price_kobo    bigint not null default 0
);
insert into plans (name, student_limit) values ('Pilot', 100), ('Standard', 500), ('Premium', 5000);

create table schools (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  slug       text not null unique,
  status     text not null default 'active' check (status in ('active','suspended','deactivated')),
  plan_id    integer not null references plans(id),
  timezone   text not null default 'Africa/Lagos',
  settings   jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create table users (
  id            uuid primary key default gen_random_uuid(),
  school_id     uuid references schools(id) on delete cascade,
  role          text not null check (role in ('super_admin','school_admin','attendance_officer','teacher','parent')),
  name          text not null,
  email         text not null unique,
  phone         text,
  password_hash text not null,
  status        text not null default 'active' check (status in ('active','disabled')),
  last_login_at timestamptz,
  created_at    timestamptz not null default now(),
  check ((role = 'super_admin') = (school_id is null))
);

create table classes (
  id         uuid primary key default gen_random_uuid(),
  school_id  uuid not null references schools(id) on delete cascade,
  name       text not null,
  level      text,
  department text,
  unique (school_id, name),
  unique (school_id, id)
);

create table teacher_classes (
  user_id  uuid not null references users(id) on delete cascade,
  class_id uuid not null references classes(id) on delete cascade,
  primary key (user_id, class_id)
);

create table academic_sessions (
  id         uuid primary key default gen_random_uuid(),
  school_id  uuid not null references schools(id) on delete cascade,
  name       text not null,
  starts_on  date not null,
  ends_on    date not null,
  is_current boolean not null default false,
  unique (school_id, name)
);

create table students (
  id         uuid primary key default gen_random_uuid(),
  school_id  uuid not null references schools(id) on delete cascade,
  student_no text not null,
  full_name  text not null,
  photo_url  text,
  class_id   uuid,
  status     text not null default 'active' check (status in ('active','suspended','graduated','withdrawn')),
  created_at timestamptz not null default now(),
  unique (school_id, student_no),
  unique (school_id, id),
  foreign key (school_id, class_id) references classes (school_id, id)
);

create table guardians (
  id           uuid primary key default gen_random_uuid(),
  school_id    uuid not null references schools(id) on delete cascade,
  full_name    text not null,
  phone        text,
  email        text,
  user_id      uuid references users(id) on delete set null, -- parent portal login (Phase 2)
  notify_sms   boolean not null default true,
  notify_email boolean not null default true,
  unique (school_id, id)
);

create table student_guardians (
  school_id    uuid not null,
  student_id   uuid not null,
  guardian_id  uuid not null,
  relationship text,
  primary key (student_id, guardian_id),
  foreign key (school_id, student_id) references students (school_id, id) on delete cascade,
  foreign key (school_id, guardian_id) references guardians (school_id, id) on delete cascade
);

-- A card UID belongs to exactly one school on the platform.
create table cards (
  id                uuid primary key default gen_random_uuid(),
  school_id         uuid not null references schools(id) on delete cascade,
  uid               text not null unique,
  status            text not null default 'active' check (status in ('active','inactive','lost')),
  status_changed_at timestamptz not null default now(),
  created_at        timestamptz not null default now(),
  unique (school_id, id)
);

-- Assignment history, so a tap synced late is attributed to whoever held the card at tap time.
create table card_assignments (
  id            bigserial primary key,
  school_id     uuid not null,
  card_id       uuid not null,
  student_id    uuid not null,
  assigned_at   timestamptz not null default now(),
  unassigned_at timestamptz,
  foreign key (school_id, card_id) references cards (school_id, id) on delete cascade,
  foreign key (school_id, student_id) references students (school_id, id) on delete cascade
);
create unique index one_open_assignment_per_card on card_assignments (card_id) where unassigned_at is null;
create unique index one_open_card_per_student on card_assignments (student_id) where unassigned_at is null;

create table readers (
  id           uuid primary key default gen_random_uuid(),
  school_id    uuid not null references schools(id) on delete cascade,
  name         text not null,
  location     text,
  model        text,
  status       text not null default 'active' check (status in ('active','disabled')),
  secret_enc   text not null,           -- AES-256-GCM, key from APP_KEY
  settings     jsonb not null default '{}',
  last_seen_at timestamptz,
  last_sync_at timestamptz,
  created_at   timestamptz not null default now(),
  unique (school_id, id)
);

-- Every tap a trusted reader reports, accepted or not. Source of truth for attendance.
create table tap_events (
  id          bigserial primary key,
  school_id   uuid not null references schools(id) on delete cascade,
  reader_id   uuid not null references readers(id) on delete cascade,
  event_id    uuid not null,            -- generated on the reader; makes re-sync idempotent
  card_uid    text not null,
  student_id  uuid,
  tapped_at   timestamptz not null,
  received_at timestamptz not null default now(),
  outcome     text not null,
  unique (reader_id, event_id)
);
create index tap_events_student_time on tap_events (student_id, tapped_at);
create index tap_events_reader_time on tap_events (reader_id, received_at desc);

create table reader_sync_log (
  id          bigserial primary key,
  reader_id   uuid,
  claimed_id  text,
  ok          boolean not null,
  detail      text,
  event_count integer,
  at          timestamptz not null default now()
);

create table attendance (
  id              bigserial primary key,
  school_id       uuid not null,
  student_id      uuid not null,
  day             date not null,
  status          text not null check (status in ('present','late','absent','excused')),
  check_in_at     timestamptz,
  check_out_at    timestamptz,
  early_departure boolean not null default false,
  source          text not null default 'nfc' check (source in ('nfc','manual','system')),
  note            text,
  updated_at      timestamptz not null default now(),
  unique (student_id, day),
  foreign key (school_id, student_id) references students (school_id, id) on delete cascade
);
create index attendance_school_day on attendance (school_id, day);

create table audit_log (
  id        bigserial primary key,
  school_id uuid,
  actor_id  uuid,
  action    text not null,
  entity    text not null,
  entity_id text,
  before    jsonb,
  after     jsonb,
  reason    text,
  at        timestamptz not null default now()
);
create index audit_school_at on audit_log (school_id, at desc);

create table notification_templates (
  school_id uuid not null references schools(id) on delete cascade,
  event     text not null,
  body      text not null,
  primary key (school_id, event)
);

create table notifications (
  id           bigserial primary key,
  school_id    uuid not null references schools(id) on delete cascade,
  student_id   uuid not null,
  guardian_id  uuid not null,
  day          date not null,
  event        text not null,           -- check_in | late | check_out
  channel      text not null,           -- sms | email
  to_addr      text not null,
  body         text not null,
  status       text not null default 'queued' check (status in ('queued','sent','delivered','failed')),
  provider     text,
  provider_ref text,
  error        text,
  attempts     integer not null default 0,
  created_at   timestamptz not null default now(),
  sent_at      timestamptz,
  unique (student_id, guardian_id, day, event, channel)  -- a parent is never told the same thing twice
);
create index notifications_queue on notifications (status, created_at) where status = 'queued';
