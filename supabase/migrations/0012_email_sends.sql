-- Saathi Phase 8: send email (card only, never retried), inbox read, follow-up proposals. Every flag is off by default.
-- WRITTEN BUT NOT RUN against any shared database. Apply through the deploy agent, then run npm run check:db.
-- (The Phase 8 brief called this 0011; 0011 is the calendar event-id check fix, so this is 0012.)

-- One send per approval (idempotency_key = gmail_send:<approval id>). The draft id is saved before drafts.send is
-- called. There is deliberately no unique index on content (the Phase 6 race lesson), and no state change ever moves
-- 'sending' or 'unknown' back to 'drafting': a send whose outcome is doubtful is never retried.
create table email_sends (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  approval_id uuid not null references approvals(id),
  idempotency_key text not null unique,
  to_email_enc bytea not null,   -- AES-256-GCM bound to the student and this approval; never plaintext
  subject_enc bytea not null,
  content_hash text not null,
  gmail_draft_id text,
  gmail_message_id text,
  state text not null default 'drafting' check (state in ('drafting','sending','sent','unknown','failed_before_send')),
  reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (state <> 'sent' or gmail_message_id is not null),        -- never 'sent' without Gmail's message id
  check (state not in ('sending','sent') or gmail_draft_id is not null) -- the draft id is saved before the send call
);
create index email_sends_student_created on email_sends (student_id, created_at);
create index email_sends_student_hash on email_sends (student_id, content_hash);

-- Forward-only states: a row in 'sending', 'sent', 'unknown' or 'failed_before_send' can never return to 'drafting',
-- and 'sent', 'unknown' and 'failed_before_send' are final. Enforced in the database as well as in code.
create function email_sends_forward_only() returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if old.state = new.state then return new; end if;
  if old.state = 'drafting' and new.state in ('sending','failed_before_send') then return new; end if;
  if old.state = 'sending' and new.state in ('sent','unknown','failed_before_send') then return new; end if;
  raise exception 'email_sends: % -> % is not allowed', old.state, new.state;
end;
$$;
revoke execute on function email_sends_forward_only() from public, anon, authenticated;
create trigger email_sends_forward_only before update of state on email_sends
  for each row execute function email_sends_forward_only();

-- The last inbox list: message ids, the From address, subject and date, plus one-way hashes of 30-character windows
-- of what was shown or read (for the exfiltration check). Encrypted, 30-minute TTL, one row per student. No bodies.
create table inbox_results (
  student_id uuid primary key references students(id) on delete cascade,
  items_enc bytea not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- One follow-up proposal per sent email, ever (unique email_send_id). Saathi only ever proposes: the follow-up email
-- itself needs a new card and a Yes like any send.
create table email_followups (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  email_send_id uuid not null unique references email_sends(id) on delete cascade,
  due_at timestamptz not null,
  state text not null default 'scheduled' check (state in ('scheduled','checking','proposed','replied','skipped','done')),
  lease_until timestamptz,
  proposed_at timestamptz,
  reason text,                   -- why it is waiting or was skipped (e.g. waiting_for_inbound, quiet_hours, opted_out)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index email_followups_state_due on email_followups (state, due_at);
create index email_followups_student on email_followups (student_id, state);

alter table students add column followups_opt_out boolean not null default false;

-- Claim due rows (scheduled and due, or checking with a lapsed lease), lease them, and hand them to one scheduler.
create function claim_due_followups(p_limit int, p_lease_seconds int)
returns setof email_followups
language sql
security invoker
set search_path = public
as $$
  with due as (
    select id from email_followups
     where (state = 'scheduled' and due_at <= now())
        or (state = 'checking' and lease_until < now())
     order by due_at
     limit greatest(p_limit, 0)
     for update skip locked
  )
  update email_followups f set state = 'checking', lease_until = now() + make_interval(secs => greatest(p_lease_seconds, 30)), updated_at = now()
    from due where f.id = due.id
  returning f.*;
$$;
revoke execute on function claim_due_followups(int, int) from public, anon, authenticated;
grant execute on function claim_due_followups(int, int) to service_role;

alter table email_sends enable row level security;
alter table email_sends force row level security;
alter table inbox_results enable row level security;
alter table inbox_results force row level security;
alter table email_followups enable row level security;
alter table email_followups force row level security;
revoke all on email_sends, inbox_results, email_followups from anon, authenticated;
