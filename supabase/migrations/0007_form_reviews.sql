-- Saathi Phase 4 follow-up: the answer set (facts + drafted open-ended answers) shown to the student for review.
-- On "OK" the link or card is built from exactly this stored set, never from new model output.
-- answers_enc: AES-256-GCM bound to the student (same helper as OAuth tokens); null when Google/TOKEN_ENC_KEY is off,
-- then only answers_hash is kept and the resent answers must hash to it. One row per student and form.

create table form_reviews (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  form_public_id text not null check (form_public_id ~ '^[A-Za-z0-9_-]{20,}$'),
  fingerprint text not null,
  answers_hash text not null,
  answers_enc bytea,
  job_id bigint not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_id, form_public_id)
);

alter table form_reviews enable row level security;
alter table form_reviews force row level security;
revoke all on form_reviews from anon, authenticated;
