-- Saathi Phase 4: read receipts + typing indicator flag, remembered Google Forms, form submissions.
-- Form submits reuse the Phase 2 approvals path (kind = 'action'); no approval changes here.

-- Read receipt + typing indicator is sent at most once per inbound job, even when the job is retried.
alter table inbound_queue add column typing_sent_at timestamptz;

create table student_forms (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  alias text not null check (alias ~ '^[a-z0-9][a-z0-9 _-]{0,39}$'),
  form_public_id text not null check (form_public_id ~ '^[A-Za-z0-9_-]{20,}$'),
  title text,
  response_sheet_id text null check (response_sheet_id is null or response_sheet_id ~ '^[A-Za-z0-9_-]{20,}$'),
  response_sheet_name text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_id, alias)
);
create index student_forms_student on student_forms (student_id);

-- One row per approval: the unique key is what stops a second submit for the same Yes, even across crashes.
-- approval_id is null for 'handed_over' rows (prefilled link, no card); Postgres allows many nulls under it.
create table form_submissions (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  approval_id uuid null references approvals(id),
  job_id bigint not null,
  form_public_id text not null,
  fingerprint text not null,
  answers_hash text not null,
  status text not null check (status in ('handed_over','manual_verified','submitting','confirmed','verified','uncertain','failed')),
  confirmation_text text,
  verified_row int,
  response_rows_before int,
  -- prepared answers for the manual-submit check: AES-256-GCM bound to the student (same helper as OAuth tokens),
  -- wiped after verification or after answers_expires_at (7 days)
  answers_enc bytea,
  answers_expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (approval_id)
);
create index form_submissions_student on form_submissions (student_id, created_at desc);

alter table student_forms enable row level security;
alter table student_forms force row level security;
revoke all on student_forms from anon, authenticated;
alter table form_submissions enable row level security;
alter table form_submissions force row level security;
revoke all on form_submissions from anon, authenticated;
