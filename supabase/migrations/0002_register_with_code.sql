-- Atomic signup: consuming a code and creating the student happen in one transaction.
-- A crash can no longer burn a code without registering anyone.

alter table students add column if not exists signup_wa_message_id text;  -- the inbound message whose code created this student

-- Returns the new student, or no row when the phone already exists (any status) or the code is unknown/used up.
-- Order matters: the phone check runs before the code is touched, so an existing or disabled number never burns a code.
-- If the insert hits a unique violation (should not happen: one phone is processed by one worker at a time),
-- the whole function rolls back, including the code use.
create or replace function register_with_code(p_code_hash text, p_phone text, p_name text, p_wa_message_id text)
returns setof students language plpgsql security invoker as $$
begin
  perform 1 from students where wa_phone = p_phone;
  if found then return; end if;

  update signup_codes set used_count = used_count + 1
   where code_hash = p_code_hash and used_count < max_uses;
  if not found then return; end if;

  return query
  insert into students (wa_phone, name, signup_wa_message_id) values (p_phone, p_name, p_wa_message_id)
  returning *;
end $$;

revoke execute on function register_with_code(text,text,text,text) from public, anon, authenticated;
grant execute on function register_with_code(text,text,text,text) to service_role;
