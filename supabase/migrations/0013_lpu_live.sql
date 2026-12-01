-- Saathi: LPU Live connect (read only, through Pomerado). LPU_LIVE_ENABLED is off by default.
-- WRITTEN BUT NOT RUN against any shared database. Apply through the deploy agent, then run npm run check:db.
--
-- Saathi never stores the LPU Live password: the connect page hands it to Pomerado once, as a saved login there.
-- This row keeps only Pomerado's login id (AES-256-GCM, key LPU_LIVE_ENC_KEY, AAD bound to the student), a peppered
-- hash of the LPU ID (one LPU Live account links to one Saathi student), the status and the alert marker.
-- No message text is ever stored: the alert marker is a timestamp plus a hash.
create table lpu_live_connections (
  student_id uuid primary key references students(id) on delete cascade,
  login_ref_enc bytea not null,
  lpu_id_hash text not null unique,
  status text not null default 'connected' check (status in ('connected','needs_reconnect')),
  last_ok_at timestamptz,
  alerts_on boolean not null default false,
  last_seen_at timestamptz,
  last_seen_hash text,
  last_alert_check_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index lpu_live_alerts_due on lpu_live_connections (last_alert_check_at) where alerts_on and status = 'connected';

-- Deadlines the student approved from LPU Live become ordinary reminders.
alter table reminders drop constraint reminders_source_check;
alter table reminders add constraint reminders_source_check check (source in ('tracker','manual','lpulive'));

alter table lpu_live_connections enable row level security;
alter table lpu_live_connections force row level security;
revoke all on lpu_live_connections from anon, authenticated;
