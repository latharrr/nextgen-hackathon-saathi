-- 0014: web chat sign-in with Google (local only for now).
-- Only hashes of login states, link offers and session tokens are stored. Google's own tokens are never stored for
-- sign-in: the server reads the id_token once and drops it. Run only on a database the owner has approved.

-- Chat history pages by seq (a stable order; `at` can tie). Existing rows get numbers when the column is added.
alter table messages add column if not exists seq bigint generated always as identity;
create index if not exists messages_student_seq on messages (student_id, seq);

-- One student per Google account, matched on Google's sub (never on the email alone).
create table web_identities (
  google_sub text primary key,
  student_id uuid not null unique references students(id) on delete cascade,
  email text not null,
  created_at timestamptz not null default now()
);

-- Sign-in state (single use, 10 minutes). Like oauth_states, but there is no student yet.
create table web_login_states (
  state_hash text primary key,
  code_verifier_enc bytea not null,            -- PKCE verifier, encrypted
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

-- "Link to your WhatsApp Saathi account?": held until the student answers (single use, 10 minutes).
create table web_link_offers (
  token_hash text primary key,
  google_sub text not null,
  email text not null,
  name text,
  candidate_student_id uuid not null references students(id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create table web_sessions (
  token_hash text primary key,
  student_id uuid not null references students(id) on delete cascade,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index web_sessions_student on web_sessions (student_id);

create function redeem_web_login_state(p_hash text)
returns setof web_login_states language sql security invoker as $$
  update web_login_states set used_at = now()
   where state_hash = p_hash and used_at is null and expires_at > now()
  returning *;
$$;

create function redeem_web_link_offer(p_hash text)
returns setof web_link_offers language sql security invoker as $$
  update web_link_offers set used_at = now()
   where token_hash = p_hash and used_at is null and expires_at > now()
  returning *;
$$;

-- ---------------------------------------------------------------- lock down

alter table web_identities enable row level security;
alter table web_identities force row level security;
alter table web_login_states enable row level security;
alter table web_login_states force row level security;
alter table web_link_offers enable row level security;
alter table web_link_offers force row level security;
alter table web_sessions enable row level security;
alter table web_sessions force row level security;

revoke all on web_identities, web_login_states, web_link_offers, web_sessions from anon, authenticated;
revoke execute on function redeem_web_login_state(text), redeem_web_link_offer(text) from public, anon, authenticated;
grant execute on function redeem_web_login_state(text), redeem_web_link_offer(text) to service_role;
