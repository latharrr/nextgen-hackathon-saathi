-- Fix the calendar_events.google_event_id check from 0010. Postgres caps a regex repeat count at 255, so the old
-- pattern '^[a-v0-9]{5,1024}$' raised "invalid repetition count(s)" on every insert. Length and characters are now
-- checked separately (Google: base32hex a-v and 0-9, 5 to 1024 characters). The other 0010 tables are unchanged.

alter table calendar_events drop constraint if exists calendar_events_google_event_id_check;
alter table calendar_events add constraint calendar_events_google_event_id_check
  check (char_length(google_event_id) between 5 and 1024 and google_event_id ~ '^[a-v0-9]+$');
