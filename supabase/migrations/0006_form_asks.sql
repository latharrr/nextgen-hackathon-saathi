-- Saathi Phase 4 follow-up: which form question Saathi last asked the student, and which optional ones they skipped.
-- A skip is recorded by the server only when the student's own message is "skip" right after an optional question;
-- required questions are never marked skipped. Rows are cleared when the form is handed over or carded.

create table form_asks (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  form_public_id text not null check (form_public_id ~ '^[A-Za-z0-9_-]{20,}$'),
  entry_id text not null,
  job_id bigint not null,
  skipped boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_id, form_public_id, entry_id)
);
create index form_asks_student_form on form_asks (student_id, form_public_id, updated_at desc);

alter table form_asks enable row level security;
alter table form_asks force row level security;
revoke all on form_asks from anon, authenticated;
