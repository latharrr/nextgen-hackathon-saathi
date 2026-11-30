-- Saathi Phase 3: remembered Google Sheets (alias -> spreadsheet id).
-- Sheet writes reuse the Phase 2 approvals path (kind = 'action'); no approval changes here.
-- Aliases are normalised (trimmed, lower-case) in code; the check only enforces the stored shape.

create table student_sheets (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references students(id) on delete cascade,
  alias text not null check (alias ~ '^[a-z0-9][a-z0-9 _-]{0,39}$'),
  spreadsheet_id text not null check (spreadsheet_id ~ '^[A-Za-z0-9_-]{20,}$'),
  title text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_id, alias)
);
create index student_sheets_student on student_sheets (student_id);

alter table student_sheets enable row level security;
alter table student_sheets force row level security;
revoke all on student_sheets from anon, authenticated;
