-- Saathi Phase 5: deadlines and reminders. Reminders only ever message the student themselves.
-- (0007 is form_reviews, so this is 0008.)

create table reminders (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  title text not null check (char_length(title) between 1 and 120),
  due_at timestamptz not null,
  source text not null check (source in ('tracker','manual')),
  source_ref text,
  status text not null default 'active' check (status in ('active','done','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- a rescan of the tracker cannot duplicate a reminder; NULLs are distinct, so manual reminders (no source_ref) never collide
  unique (student_id, source, source_ref, due_at)
);
create index reminders_student_status on reminders (student_id, status);

create table reminder_sends (
  id uuid primary key default gen_random_uuid(),
  reminder_id uuid not null references reminders(id) on delete cascade,
  lead_minutes int not null check (lead_minutes >= 0),
  send_at timestamptz not null,
  state text not null default 'pending' check (state in ('pending','claimed','sent','skipped','failed')),
  reason text,                 -- why skipped / failed (window_closed, opted_out, stale, inactive, daily_cap, quiet_hours, ...)
  retry_at timestamptz,        -- backoff after a queue error; null = due at send_at
  claimed_at timestamptz,
  sent_at timestamptz,         -- "sent" = queued in the outbox; the outbox worker makes the actual send
  attempts int not null default 0,
  unique (reminder_id, lead_minutes)  -- what makes double-sending impossible
);
create index reminder_sends_state_send_at on reminder_sends (state, send_at);

-- Atomically claim due sends: pending rows past their time, and claimed rows a crashed worker left behind (> 5 min).
create function claim_due_reminder_sends(p_limit int)
returns setof reminder_sends
language sql
security invoker
set search_path = public
as $$
  with due as (
    select id from reminder_sends
     where (state = 'pending' and coalesce(retry_at, send_at) <= now())
        or (state = 'claimed' and claimed_at < now() - interval '5 minutes')
     order by send_at
     limit greatest(p_limit, 0)
     for update skip locked
  )
  update reminder_sends s set state = 'claimed', claimed_at = now()
    from due where s.id = due.id
  returning s.*;
$$;
revoke execute on function claim_due_reminder_sends(int) from public, anon, authenticated;
grant execute on function claim_due_reminder_sends(int) to service_role;

-- A scan's candidates live 30 minutes so a later "yes remind me" (a new job) can be validated against them.
create table deadline_scans (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  candidates jsonb not null,
  offer_open boolean not null default true,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index deadline_scans_student_expires on deadline_scans (student_id, expires_at);

-- Reminder rows have no job, so (job_id, chunk_index) cannot dedupe them: this key (reminder:<send id>) does.
alter table outbox add column idempotency_key text unique;
alter table students add column reminders_opted_out boolean not null default false;

alter table reminders enable row level security;
alter table reminders force row level security;
alter table reminder_sends enable row level security;
alter table reminder_sends force row level security;
alter table deadline_scans enable row level security;
alter table deadline_scans force row level security;
revoke all on reminders, reminder_sends, deadline_scans from anon, authenticated;
