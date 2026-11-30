-- Saathi Phase 1a core schema. Apply to a DEV project first (see README "Staged rollout").
-- All access is server-side with the service role. anon/authenticated get nothing in this phase.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- tables

create table students (
  id uuid primary key default gen_random_uuid(),
  wa_phone text unique not null,
  name text,
  status text not null default 'active' check (status in ('active','disabled')),
  created_at timestamptz not null default now()
);

create table signup_codes (
  code_hash text primary key,                 -- sha256(pepper + normalized code); plain codes never stored
  max_uses int not null default 1,
  used_count int not null default 0,
  created_at timestamptz not null default now()
);

create table profile_facts (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  key text not null,
  value text not null,
  status text not null check (status in ('confirmed','suggested')),
  source text,
  created_at timestamptz not null default now(),
  unique (student_id, key)
);

create table tasks (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  title text not null,
  status text not null check (status in ('running','waiting','done','failed')),
  due_at timestamptz,
  meta jsonb not null default '{}',
  idempotency_key text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_id, idempotency_key)
);

create table messages (
  id uuid primary key default gen_random_uuid(),
  student_id uuid references students(id) on delete cascade,
  direction text not null check (direction in ('in','out')),
  wa_message_id text unique,
  kind text not null default 'text',
  body text,
  meta jsonb,
  at timestamptz not null default now()
);

create table inbound_queue (
  id bigserial primary key,
  wa_message_id text unique not null,
  wa_phone text not null,
  wa_timestamp timestamptz not null,
  payload jsonb not null,                     -- normalized event; scrubbed to '{}' for unregistered senders
  status text not null default 'queued' check (status in ('queued','processing','done','failed','dropped')),
  attempts int not null default 0,
  available_at timestamptz not null default now(),
  lease_expires_at timestamptz,
  locked_by text,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table outbox (
  id uuid primary key default gen_random_uuid(),
  student_id uuid references students(id) on delete cascade,
  job_id bigint references inbound_queue(id) on delete set null,
  chunk_index int not null default 0,
  to_phone text not null,
  kind text not null default 'text' check (kind in ('text','template','signup')),
  body text,
  template_name text,
  template_params jsonb,
  status text not null default 'queued' check (status in ('queued','sending','sent','delivered','read','failed','unknown','blocked_window')),
  attempts int not null default 0,
  wa_message_id text,
  last_error text,
  available_at timestamptz not null default now(),   -- retry backoff for 'retryable' sends
  lease_expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (job_id, chunk_index)
);

create table turn_state (
  job_id bigint primary key references inbound_queue(id) on delete cascade,
  student_id uuid not null references students(id) on delete cascade,
  reply_text text not null,
  model_used text,
  created_at timestamptz not null default now()
);

create table tool_executions (
  id uuid primary key default gen_random_uuid(),
  job_id bigint not null references inbound_queue(id) on delete cascade,
  student_id uuid not null references students(id) on delete cascade,
  seq int not null,
  tool text not null,
  input_hash text not null,
  level text not null,
  result jsonb,
  ok boolean not null,
  created_at timestamptz not null default now(),
  unique (job_id, seq)
);

create table audit_log (
  id uuid primary key default gen_random_uuid(),
  student_id uuid references students(id) on delete cascade,
  job_id bigint,
  tool text not null,
  level text not null check (level in ('read','draft','commit','system')),
  input_summary text,
  result_summary text,
  ok boolean not null,
  duration_ms int,
  error_code text,
  at timestamptz not null default now()
);

create table approvals (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  task_id uuid references tasks(id) on delete set null,
  tool text not null,
  action text not null,
  target text,
  canonical_payload jsonb not null,
  payload_hash text not null,
  status text not null default 'pending' check (status in ('pending','approved','rejected','expired','consumed')),
  shown_at timestamptz,
  decided_at timestamptz,
  decided_via_wa_message_id text,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  consumed_audit_id uuid,
  result jsonb,
  created_at timestamptz not null default now(),
  check (status <> 'consumed' or consumed_at is not null)
);

create table reminders (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  task_id uuid references tasks(id) on delete set null,
  fire_at timestamptz not null,
  template text not null,
  params jsonb not null default '{}',
  status text not null default 'scheduled' check (status in ('scheduled','sent','failed','cancelled')),
  created_at timestamptz not null default now()
);

create table model_usage (
  id uuid primary key default gen_random_uuid(),
  student_id uuid references students(id) on delete cascade,
  job_id bigint,
  provider text not null,
  model text not null,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  ok boolean not null,
  at timestamptz not null default now()
);

create table daily_counters (
  day date not null,                          -- IST calendar day
  scope text not null,                        -- turn | cap_notice | invite_notice | code_attempt
  key text not null,                          -- student id, 'global', or hashed phone (never a raw number)
  count int not null default 0,
  primary key (day, scope, key)
);

-- ---------------------------------------------------------------- indexes

create index messages_student_at on messages (student_id, at desc);
create index tasks_student_status on tasks (student_id, status);
create index audit_student_at on audit_log (student_id, at desc);
create index inbound_status_available on inbound_queue (status, available_at);
create index inbound_phone_order on inbound_queue (wa_phone, wa_timestamp, id);
create index outbox_status_created on outbox (status, created_at);
create index outbox_wa_message on outbox (wa_message_id);
create index approvals_student_status on approvals (student_id, status);
create index tool_exec_job on tool_executions (job_id);

-- ---------------------------------------------------------------- functions

-- Claims the oldest eligible job. Per phone: only the earliest non-terminal job, and only if no other
-- job for that phone holds a live lease. So no two workers ever run one student's messages at once or out of order.
create or replace function claim_next_job(p_worker text, p_lease_seconds int, p_max_attempts int)
returns setof inbound_queue language plpgsql security invoker as $$
declare v_id bigint;
begin
  -- dead jobs (lease expired, attempts used up) would block their phone forever: fail them
  update inbound_queue set status = 'failed', last_error = 'lease expired after max attempts', locked_by = null, updated_at = now()
   where status = 'processing' and lease_expires_at < now() and attempts >= p_max_attempts;

  select q.id into v_id
    from inbound_queue q
   where ((q.status = 'queued' and q.available_at <= now())
       or (q.status = 'processing' and q.lease_expires_at < now() and q.attempts < p_max_attempts))
     and not exists (select 1 from inbound_queue e
                      where e.wa_phone = q.wa_phone and e.status in ('queued','processing')
                        and (e.wa_timestamp, e.id) < (q.wa_timestamp, q.id))
     and not exists (select 1 from inbound_queue b
                      where b.wa_phone = q.wa_phone and b.id <> q.id
                        and b.status = 'processing' and b.lease_expires_at >= now())
   order by q.id
   limit 1
   for update of q skip locked;

  if v_id is null then return; end if;

  return query
  update inbound_queue
     set status = 'processing', locked_by = p_worker,
         lease_expires_at = now() + make_interval(secs => p_lease_seconds),
         attempts = attempts + 1, updated_at = now()
   where id = v_id
  returning *;
end $$;

create or replace function extend_lease(p_job bigint, p_worker text, p_lease_seconds int)
returns boolean language sql security invoker as $$
  with u as (
    update inbound_queue set lease_expires_at = now() + make_interval(secs => p_lease_seconds), updated_at = now()
     where id = p_job and locked_by = p_worker and status = 'processing'
    returning 1)
  select exists (select 1 from u);
$$;

-- Fenced by locked_by: a worker that lost its lease cannot complete the job.
create or replace function finish_job(p_job bigint, p_worker text, p_status text, p_error text, p_retry_delay_seconds int)
returns boolean language sql security invoker as $$
  with u as (
    update inbound_queue
       set status = p_status,
           last_error = p_error,
           locked_by = null,
           lease_expires_at = null,
           available_at = case when p_status = 'queued' then now() + make_interval(secs => p_retry_delay_seconds) else available_at end,
           updated_at = now()
     where id = p_job and locked_by = p_worker and status = 'processing'
    returning 1)
  select exists (select 1 from u);
$$;

create or replace function release_lease(p_job bigint, p_worker text)
returns void language sql security invoker as $$
  update inbound_queue set lease_expires_at = now() - interval '1 second', updated_at = now()
   where id = p_job and locked_by = p_worker and status = 'processing';
$$;

create or replace function consume_approval(p_id uuid, p_student uuid, p_tool text, p_hash text)
returns setof approvals language sql security invoker as $$
  update approvals set status = 'consumed', consumed_at = now()
   where id = p_id and student_id = p_student and tool = p_tool and payload_hash = p_hash
     and status = 'approved' and expires_at > now() and consumed_at is null
  returning *;
$$;

create or replace function redeem_signup_code(p_code_hash text)
returns boolean language sql security invoker as $$
  with u as (
    update signup_codes set used_count = used_count + 1
     where code_hash = p_code_hash and used_count < max_uses
    returning 1)
  select exists (select 1 from u);
$$;

create or replace function bump_daily_counter(p_day date, p_scope text, p_key text, p_cap int)
returns boolean language plpgsql security invoker as $$
declare v int;
begin
  insert into daily_counters (day, scope, key, count) values (p_day, p_scope, p_key, 1)
  on conflict (day, scope, key) do update set count = daily_counters.count + 1
  returning count into v;
  return v <= p_cap;
end $$;

create or replace function expire_stale_approvals()
returns int language sql security invoker as $$
  with u as (update approvals set status = 'expired' where status in ('pending','approved') and expires_at <= now() returning 1)
  select count(*)::int from u;
$$;

create or replace function insert_task(p_student uuid, p_title text, p_key text)
returns table (id uuid, created boolean) language plpgsql security invoker as $$
begin
  return query
  insert into tasks (student_id, title, status, idempotency_key) values (p_student, p_title, 'waiting', p_key)
  on conflict (student_id, idempotency_key) do nothing
  returning tasks.id, true;
  if not found then
    return query select t.id, false from tasks t where t.student_id = p_student and t.idempotency_key = p_key;
  end if;
end $$;

create or replace function claim_outbox(p_lease_seconds int)
returns setof outbox language plpgsql security invoker as $$
declare v_id uuid;
begin
  select o.id into v_id from outbox o
   where o.status = 'queued' and o.available_at <= now()
   order by o.created_at, o.chunk_index
   limit 1
   for update skip locked;
  if v_id is null then return; end if;
  return query
  update outbox set status = 'sending', attempts = attempts + 1,
         lease_expires_at = now() + make_interval(secs => p_lease_seconds), updated_at = now()
   where id = v_id
  returning *;
end $$;

create or replace function expire_stuck_sending()
returns setof outbox language sql security invoker as $$
  update outbox set status = 'unknown', last_error = 'stuck in sending past lease', updated_at = now()
   where status = 'sending' and lease_expires_at < now()
  returning *;
$$;

-- Status webhooks only move delivery state forward (sent < delivered < read); 'failed' always applies.
create or replace function apply_delivery_status(p_wa_message_id text, p_status text)
returns boolean language plpgsql security invoker as $$
declare v_found boolean;
begin
  select exists (select 1 from outbox where wa_message_id = p_wa_message_id) into v_found;
  if not v_found then return false; end if;
  update outbox set status = p_status, updated_at = now()
   where wa_message_id = p_wa_message_id
     and (p_status = 'failed'
       or (p_status = 'delivered' and status in ('sending','unknown','sent'))
       or (p_status = 'read' and status in ('sending','unknown','sent','delivered'))
       or (p_status = 'sent' and status in ('sending','unknown')));
  return true;
end $$;

-- ---------------------------------------------------------------- lock down

do $$
declare t text;
begin
  foreach t in array array['students','signup_codes','profile_facts','tasks','messages','inbound_queue','outbox',
                           'turn_state','tool_executions','audit_log','approvals','reminders','model_usage','daily_counters']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
  end loop;
end $$;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function claim_next_job(text,int,int), extend_lease(bigint,text,int), finish_job(bigint,text,text,text,int),
  release_lease(bigint,text), consume_approval(uuid,uuid,text,text), redeem_signup_code(text), bump_daily_counter(date,text,text,int),
  expire_stale_approvals(), insert_task(uuid,text,text), claim_outbox(int), expire_stuck_sending(), apply_delivery_status(text,text)
  to service_role;
-- No client policies in Phase 1a: with RLS forced and no policies, anon/authenticated see zero rows.
