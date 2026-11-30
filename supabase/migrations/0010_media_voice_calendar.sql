-- Saathi Phase 7: images, job search, calendar events and voice notes. Every feature is off by default (env flags).
-- No table stores image or audio bytes, a media id, or a hash that identifies content.

-- One row per image or voice note: what kind, how big, what happened. Nothing else.
create table media_audit (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  kind text not null check (kind in ('image','voice')),
  mime text,
  bytes int not null default 0 check (bytes >= 0),
  outcome text not null,
  created_at timestamptz not null default now()
);
create index media_audit_student_created on media_audit (student_id, created_at);

-- The last image's small extract (title, date, place text, each <= 200 chars), AES-256-GCM, 15-minute TTL.
create table image_context (
  student_id uuid primary key references students(id) on delete cascade,
  extract_enc bytea not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- The last job search result set (<= 8 items, each url/title/snippet/domain from the research tool), 2-hour TTL.
create table job_results (
  student_id uuid primary key references students(id) on delete cascade,
  results jsonb not null check (jsonb_typeof(results) = 'array' and jsonb_array_length(results) <= 8),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- One Google Calendar event per approval (idempotency_key = calendar_event:<approval id>). google_event_id is the
-- deterministic id, saved before the Google call. Content dedupe happens before the card, so no unique index on content.
create table calendar_events (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  approval_id uuid not null references approvals(id),
  idempotency_key text not null unique,
  content_hash text not null,
  google_event_id text not null check (google_event_id ~ '^[a-v0-9]{5,1024}$'),
  html_link text,
  title_enc bytea not null,
  start_at timestamptz,
  all_day_date date,
  state text not null default 'creating' check (state in ('creating','created','needs_check','failed')),
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((start_at is null) <> (all_day_date is null))
);
create index calendar_events_student_hash on calendar_events (student_id, content_hash, state);
create index calendar_events_student_created on calendar_events (student_id, created_at);

-- A voice note's transcript waiting for the student's yes. Encrypted, 15-minute TTL, one per student.
create table voice_pending (
  student_id uuid primary key references students(id) on delete cascade,
  transcript_enc bytea not null,
  language text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

alter table media_audit enable row level security;
alter table media_audit force row level security;
alter table image_context enable row level security;
alter table image_context force row level security;
alter table job_results enable row level security;
alter table job_results force row level security;
alter table calendar_events enable row level security;
alter table calendar_events force row level security;
alter table voice_pending enable row level security;
alter table voice_pending force row level security;
revoke all on media_audit, image_context, job_results, calendar_events, voice_pending from anon, authenticated;
