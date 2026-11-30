-- Saathi Phase 2: approval cards (yes / edit / no), confirmed-facts profile, Google OAuth connect.
-- Apply to a DEV project first. 0001 and 0002 are never edited.

-- ---------------------------------------------------------------- approvals

-- 0001 declared the status check inline, so Postgres named it approvals_status_check (verified on Postgres 18 by check:db).
alter table approvals drop constraint approvals_status_check;
alter table approvals add constraint approvals_status_check
  check (status in ('pending','approved','rejected','expired','consumed','superseded'));

alter table approvals
  add column kind text not null default 'action' check (kind in ('action','fact')),
  add column card_wa_message_id text,
  add column supersedes_id uuid references approvals(id) on delete set null,
  add column decision text check (decision in ('yes','no','edit')),
  add column edit_state text check (edit_state in ('awaiting','captured','lapsed','cancelled')),
  add column edit_requested_at timestamptz,
  add column edit_text text,
  add column edit_wa_message_id text,          -- the inbound text that captured/cancelled the edit (retry-safe capture)
  add column idempotency_key text,             -- job_id:seq of the tool call that created it
  add constraint approvals_student_idem unique (student_id, idempotency_key);

create index approvals_student_status_created on approvals (student_id, status, created_at desc);
-- At most one live edit window per student. Keyed on edit_state (not status, not decision): lapse_stale_edits() moves
-- old 'awaiting' rows out, so only live windows are in this index.
create unique index approvals_one_awaiting_edit on approvals (student_id) where edit_state = 'awaiting';

-- ---------------------------------------------------------------- outbox / turn_state

-- Interactive reply-button cards go through the same outbox. Smaller change: reuse template_params (jsonb) for
-- {"approvalId": ..., "buttons": [{"id","title"}]} instead of a new column.
alter table outbox drop constraint outbox_kind_check;
alter table outbox add constraint outbox_kind_check check (kind in ('text','template','signup','interactive'));

-- Cards produced by a turn, so a retried job re-enqueues the same cards without re-running the model.
alter table turn_state add column card_approval_ids uuid[] not null default '{}';

-- ---------------------------------------------------------------- oauth tables

create table oauth_tokens (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  provider text not null check (provider in ('google')),
  scopes text[] not null,
  enc_refresh_token bytea not null,            -- AES-256-GCM, AAD = student_id|provider; no plaintext column exists
  enc_access_token bytea,
  access_expires_at timestamptz,
  google_sub text,
  google_email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_id, provider)
);

create table connect_tokens (
  token_hash text primary key,                 -- sha256 of a 32-byte random token; the token itself is never stored
  student_id uuid not null references students(id) on delete cascade,
  purpose text not null check (purpose in ('google_connect')),
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create table oauth_states (
  state_hash text primary key,
  student_id uuid not null references students(id) on delete cascade,
  code_verifier_enc bytea not null,            -- PKCE verifier, encrypted
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- functions

-- Atomic decision. Retry-safe: if the same button press (same wa_message_id) already decided this approval,
-- return it with replayed = true so the caller continues the pipeline instead of saying "already handled".
create or replace function decide_approval(p_id uuid, p_student uuid, p_hash text, p_decision text, p_wa_message_id text)
returns table (status text, kind text, replayed boolean) language plpgsql security invoker as $$
#variable_conflict use_column
begin
  -- A newer Edit replaces an older edit still waiting for its text (the unique index allows one live window).
  if p_decision = 'edit' then
    update approvals a set edit_state = 'cancelled'
     where a.student_id = p_student and a.edit_state = 'awaiting' and a.id <> p_id
       and exists (select 1 from approvals x where x.id = p_id and x.student_id = p_student and x.status = 'pending'
                   and x.payload_hash = p_hash and x.expires_at > now());
  end if;

  return query
  update approvals a
     set status = case p_decision when 'yes' then 'approved' when 'no' then 'rejected' else 'superseded' end,
         decision = p_decision,
         decided_at = now(),
         decided_via_wa_message_id = p_wa_message_id,
         edit_state = case when p_decision = 'edit' then 'awaiting' else a.edit_state end,
         edit_requested_at = case when p_decision = 'edit' then now() else a.edit_requested_at end
   where a.id = p_id and a.student_id = p_student and a.payload_hash = p_hash
     and a.status = 'pending' and a.expires_at > now()
     and p_decision in ('yes','no','edit')
  returning a.status, a.kind, false;
  if found then return; end if;

  return query
  select a.status, a.kind, true from approvals a
   where a.id = p_id and a.student_id = p_student and a.decided_via_wa_message_id = p_wa_message_id;
end $$;

create or replace function lapse_stale_edits()
returns int language sql security invoker as $$
  with u as (
    update approvals set edit_state = 'lapsed'
     where edit_state = 'awaiting' and edit_requested_at < now() - interval '30 minutes'
    returning 1)
  select count(*)::int from u;
$$;

-- Captures the student's next text as the edit instruction ("cancel" ends the edit instead).
-- Retry-safe: the same inbound message returns the row it already captured.
create or replace function capture_edit(p_student uuid, p_text text, p_wa_message_id text)
returns setof approvals language plpgsql security invoker as $$
begin
  return query
  update approvals
     set edit_state = case when lower(btrim(p_text)) = 'cancel' then 'cancelled' else 'captured' end,
         edit_text = case when lower(btrim(p_text)) = 'cancel' then null else p_text end,
         edit_wa_message_id = p_wa_message_id
   where student_id = p_student and edit_state = 'awaiting'
     and edit_requested_at >= now() - interval '30 minutes'
  returning *;
  if found then return; end if;

  return query
  select * from approvals where student_id = p_student and edit_wa_message_id = p_wa_message_id;
end $$;

create or replace function redeem_connect_token(p_hash text)
returns setof connect_tokens language sql security invoker as $$
  update connect_tokens set used_at = now()
   where token_hash = p_hash and used_at is null and expires_at > now()
  returning *;
$$;

create or replace function redeem_oauth_state(p_hash text)
returns setof oauth_states language sql security invoker as $$
  update oauth_states set used_at = now()
   where state_hash = p_hash and used_at is null and expires_at > now()
  returning *;
$$;

-- expire_stale_approvals() from 0001 only touches pending/approved rows, so superseded and consumed rows are
-- never expired; no change needed.

-- ---------------------------------------------------------------- lock down

alter table oauth_tokens enable row level security;
alter table oauth_tokens force row level security;
alter table connect_tokens enable row level security;
alter table connect_tokens force row level security;
alter table oauth_states enable row level security;
alter table oauth_states force row level security;

revoke all on oauth_tokens, connect_tokens, oauth_states from anon, authenticated;
revoke execute on function decide_approval(uuid,uuid,text,text,text), lapse_stale_edits(), capture_edit(uuid,text,text),
  redeem_connect_token(text), redeem_oauth_state(text) from public, anon, authenticated;
grant execute on function decide_approval(uuid,uuid,text,text,text), lapse_stale_edits(), capture_edit(uuid,text,text),
  redeem_connect_token(text), redeem_oauth_state(text) to service_role;
