-- Saathi Phase 6: Gmail drafts. Saathi writes a draft into the student's own Gmail; it never sends and never reads mail.
-- One approval can create at most one draft (idempotency_key = gmail_draft:<approval id>).
-- No unique index on content: two approvals racing on identical content would both pass a lookup and the second
-- mark would fail after a real draft exists. Content dedupe happens at prepare time only.

create table email_drafts (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  approval_id uuid not null references approvals(id),
  idempotency_key text not null unique,
  content_hash text not null,
  to_email text,
  subject text not null check (char_length(subject) between 1 and 200),
  body_enc bytea not null,     -- the reviewed body, AES-256-GCM bound to the student (same helper as form reviews); never plaintext
  state text not null default 'creating' check (state in ('creating','created','needs_check','failed')),
  gmail_draft_id text,
  gmail_message_id text,
  lease_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index email_drafts_student_hash on email_drafts (student_id, content_hash);
create index email_drafts_student_created on email_drafts (student_id, created_at);

alter table email_drafts enable row level security;
alter table email_drafts force row level security;
revoke all on email_drafts from anon, authenticated;
