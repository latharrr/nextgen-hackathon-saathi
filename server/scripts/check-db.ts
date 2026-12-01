/**
 * Runs the SQL-level guarantees against a real Postgres (a Supabase DEV project, or a throwaway local one).
 *
 *   DATABASE_URL=postgresql://postgres:...@db.<ref>.supabase.co:5432/postgres \
 *     npm run check:db -- --yes-this-is-dev [--migrate]
 *
 *   --migrate                 apply supabase/migrations/*.sql that are not applied yet (checked by marker objects)
 *   --bootstrap-local-roles   plain local Postgres only: create anon/authenticated/service_role the way Supabase has them
 *
 * Checks: claim_next_job under concurrent workers, the lease-expiry path, redeem_signup_code and
 * register_with_code with no over-redeem, and RLS/grants for anon and authenticated.
 * Test rows use random '+999…' phones and 'chk-' ids and are deleted at the end.
 */
import { randomBytes, randomInt } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const args = process.argv.slice(2);
const url = process.env.DATABASE_URL;
if (!url || !args.includes('--yes-this-is-dev')) {
  console.error('Refusing to run: set DATABASE_URL to a DEV database and pass --yes-this-is-dev. Never point this at production.');
  process.exit(2);
}
const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
const MIGRATIONS = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url));
// Marker object per migration file: if it exists, the file is treated as applied.
const MARKERS: Record<string, string> = {
  '0001_init.sql': "select to_regclass('public.students') is not null as ok",
  '0002_register_with_code.sql': "select to_regprocedure('public.register_with_code(text,text,text,text)') is not null as ok",
  '0003_phase2.sql': "select to_regprocedure('public.decide_approval(uuid,uuid,text,text,text)') is not null as ok",
  '0004_phase3.sql': "select to_regclass('public.student_sheets') is not null as ok",
  '0005_phase4.sql': "select to_regclass('public.form_submissions') is not null as ok",
  '0006_form_asks.sql': "select to_regclass('public.form_asks') is not null as ok",
  '0007_form_reviews.sql': "select to_regclass('public.form_reviews') is not null as ok",
  '0008_reminders.sql': "select to_regclass('public.reminder_sends') is not null as ok",
  '0009_email_drafts.sql': "select to_regclass('public.email_drafts') is not null as ok",
  '0010_media_voice_calendar.sql': "select to_regclass('public.calendar_events') is not null as ok",
  '0011_calendar_event_id_check.sql': "select exists (select 1 from pg_constraint where conname = 'calendar_events_google_event_id_check' and pg_get_constraintdef(oid) like '%char_length%') as ok",
  '0012_email_sends.sql': "select to_regclass('public.email_followups') is not null as ok",
};

type Status = 'PASS' | 'FAIL' | 'NOT RUN';
const results: { check: string; status: Status; detail: string }[] = [];
const record = (check: string, status: Status, detail: string) => {
  results.push({ check, status, detail });
  console.log(`${status.padEnd(7)} ${check}: ${detail}`);
};

// Supabase needs TLS; its pooler/direct hosts are not in Node's default CA store, so this dev-only check skips verification.
const connect = async () => {
  const c = new pg.Client({ connectionString: url, ssl: local ? undefined : { rejectUnauthorized: false } });
  await c.connect();
  return c;
};
const pgCode = (e: unknown) => (e as { code?: string }).code ?? '';
const suffix = () => randomBytes(4).toString('hex');
const phone = () => `+999${randomInt(10_000_000, 99_999_999)}`;

const created = { phones: [] as string[], codes: [] as string[], msgIds: [] as string[] };

async function asService(c: pg.Client): Promise<string> {
  try {
    await c.query('set role service_role');
    return 'service_role';
  } catch {
    return 'connection user'; // e.g. role grant missing; still a privileged user on a dev DB
  }
}

async function bootstrapRoles(c: pg.Client) {
  await c.query(`
    do $$ begin
      if not exists (select from pg_roles where rolname = 'anon') then create role anon nologin; end if;
      if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
      if not exists (select from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
    end $$;
    grant usage on schema public to anon, authenticated, service_role;
    -- Supabase's defaults grant everything to all three; the migration must take it away from anon/authenticated.
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
  record('bootstrap local roles', 'PASS', 'anon, authenticated, service_role (bypassrls) with Supabase-like default grants');
}

async function migrate(c: pg.Client) {
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    const marker = MARKERS[file];
    if (!marker) throw new Error(`no marker defined for ${file}; add one to MARKERS`);
    if ((await c.query(marker)).rows[0].ok) {
      record(`migration ${file}`, 'PASS', 'already applied (marker present), skipped');
      continue;
    }
    await c.query('begin');
    try {
      await c.query(readFileSync(MIGRATIONS + file, 'utf8'));
      await c.query('commit');
      record(`migration ${file}`, 'PASS', 'applied');
    } catch (e) {
      await c.query('rollback');
      record(`migration ${file}`, 'FAIL', (e as Error).message);
      throw e;
    }
  }
}

async function addJob(c: pg.Client, ph: string, secondsAgo: number) {
  const id = `chk-${suffix()}`;
  created.msgIds.push(id);
  const r = await c.query(
    `insert into inbound_queue (wa_message_id, wa_phone, wa_timestamp, payload) values ($1, $2, now() - make_interval(secs => $3), '{}') returning id`,
    [id, ph, secondsAgo],
  );
  return Number(r.rows[0].id);
}
const claim = (c: pg.Client, worker: string) =>
  c.query('select * from claim_next_job($1, 60, 3)', [worker]).then((r) => r.rows[0] as { id: string; wa_phone: string; attempts: number } | undefined);

async function checkClaimConcurrency(main: pg.Client) {
  const name = 'claim_next_job: 10 concurrent workers';
  const other = await main.query(`select count(*)::int as n from inbound_queue where status in ('queued','processing') and wa_message_id not like 'chk-%'`);
  if (other.rows[0].n > 0) return record(name, 'NOT RUN', `${other.rows[0].n} non-test jobs are queued/processing; a claim could take a real job`);
  const p1 = phone(), p2 = phone();
  created.phones.push(p1, p2);
  const first = await addJob(main, p1, 30);
  await addJob(main, p1, 20);
  await addJob(main, p1, 10);
  const otherPhone = await addJob(main, p2, 15);

  const clients = await Promise.all(Array.from({ length: 10 }, connect));
  try {
    await Promise.all(clients.map(asService));
    const got = (await Promise.all(clients.map((c, i) => claim(c, `chk-w${i}`)))).filter(Boolean);
    const ids = got.map((g) => Number(g!.id)).sort((a, b) => a - b);
    const ok = got.length === 2 && ids.includes(first) && ids.includes(otherPhone);
    record(name, ok ? 'PASS' : 'FAIL', `claimed ${got.length} job(s) [${ids.join(', ')}]; expected exactly the oldest job of each of 2 phones [${first}, ${otherPhone}]`);
    const again = await claim(clients[0]!, 'chk-late');
    record('claim_next_job: phone busy while its job holds a lease', again ? 'FAIL' : 'PASS', again ? `claimed ${again.id} while both phones were busy` : 'nothing claimable');
  } finally {
    await Promise.all(clients.map((c) => c.end()));
  }
}

async function checkLeaseExpiry(c: pg.Client) {
  const name = 'lease expiry + fencing';
  await c.query(`delete from inbound_queue where wa_message_id = any($1)`, [created.msgIds]);
  const other = await c.query(`select count(*)::int as n from inbound_queue where status in ('queued','processing')`);
  if (other.rows[0].n > 0) return record(name, 'NOT RUN', `${other.rows[0].n} other jobs queued/processing`);
  const p = phone();
  created.phones.push(p);
  const id = await addJob(c, p, 5);
  const a = await claim(c, 'chk-w1');
  await c.query(`update inbound_queue set lease_expires_at = now() - interval '1 second' where id = $1`, [id]); // w1 "crashed"
  const b = await claim(c, 'chk-w2');
  const staleFinish = (await c.query(`select finish_job($1, 'chk-w1', 'done', null, 0) as ok`, [id])).rows[0].ok;
  const staleExtend = (await c.query(`select extend_lease($1, 'chk-w1', 60) as ok`, [id])).rows[0].ok;
  const goodFinish = (await c.query(`select finish_job($1, 'chk-w2', 'done', null, 0) as ok`, [id])).rows[0].ok;
  const ok = Number(a?.id) === id && Number(b?.id) === id && b?.attempts === 2 && !staleFinish && !staleExtend && goodFinish;
  record(name, ok ? 'PASS' : 'FAIL', `reclaimed=${Number(b?.id) === id} attempts=${b?.attempts} oldWorkerFinish=${staleFinish} oldWorkerExtend=${staleExtend} newWorkerFinish=${goodFinish}`);

  const dead = await addJob(c, p, 1);
  await c.query(`update inbound_queue set status = 'processing', attempts = 3, locked_by = 'chk-dead', lease_expires_at = now() - interval '1 second' where id = $1`, [dead]);
  await claim(c, 'chk-w3');
  const st = (await c.query('select status from inbound_queue where id = $1', [dead])).rows[0].status;
  record('dead job (max attempts, expired lease) is failed, not left blocking', st === 'failed' ? 'PASS' : 'FAIL', `status=${st}`);
}

async function checkRedeem(c: pg.Client) {
  const code = `chk-${suffix()}`;
  created.codes.push(code);
  await c.query(`insert into signup_codes (code_hash, max_uses) values ($1, 1)`, [code]);
  const clients = await Promise.all(Array.from({ length: 8 }, connect));
  try {
    await Promise.all(clients.map(asService));
    const wins = (await Promise.all(clients.map((x) => x.query('select redeem_signup_code($1) as ok', [code])))).filter((r) => r.rows[0].ok).length;
    const used = (await c.query('select used_count from signup_codes where code_hash = $1', [code])).rows[0].used_count;
    record('redeem_signup_code: 8 concurrent redeems, max_uses 1', wins === 1 && used === 1 ? 'PASS' : 'FAIL', `true returned ${wins}x, used_count=${used}`);

    const code2 = `chk-${suffix()}`;
    created.codes.push(code2);
    await c.query(`insert into signup_codes (code_hash, max_uses) values ($1, 1)`, [code2]);
    const phones = clients.map(() => phone());
    created.phones.push(...phones);
    const regs = await Promise.all(clients.map((x, i) => x.query('select * from register_with_code($1, $2, null, $3)', [code2, phones[i], `chk-${suffix()}`])));
    const students = regs.filter((r) => r.rowCount === 1).length;
    const inDb = (await c.query('select count(*)::int as n from students where wa_phone = any($1)', [phones])).rows[0].n;
    const used2 = (await c.query('select used_count from signup_codes where code_hash = $1', [code2])).rows[0].used_count;
    record('register_with_code: 8 phones race one code', students === 1 && inDb === 1 && used2 === 1 ? 'PASS' : 'FAIL', `students returned=${students}, in db=${inDb}, used_count=${used2}`);

    const code3 = `chk-${suffix()}`;
    created.codes.push(code3);
    await c.query(`insert into signup_codes (code_hash, max_uses) values ($1, 1)`, [code3]);
    const existing = (regs.find((r) => r.rowCount === 1)?.rows[0] as { wa_phone: string } | undefined)?.wa_phone ?? phones[0]!; // the phone that won above
    const r = await c.query('select * from register_with_code($1, $2, null, $3)', [code3, existing, 'chk-x']);
    const used3 = (await c.query('select used_count from signup_codes where code_hash = $1', [code3])).rows[0].used_count;
    record('register_with_code: existing phone does not burn a code', r.rowCount === 0 && used3 === 0 ? 'PASS' : 'FAIL', `rows=${r.rowCount}, used_count=${used3}`);
  } finally {
    await Promise.all(clients.map((x) => x.end()));
  }
}

async function checkRls(c: pg.Client) {
  for (const role of ['anon', 'authenticated']) {
    try {
      await c.query(`set role ${role}`);
    } catch (e) {
      record(`RLS/grants as ${role}`, 'NOT RUN', `cannot "set role ${role}" from this connection: ${(e as Error).message}`);
      continue;
    }
    const probes: [string, string][] = [
      ['select students', 'select count(*) from public.students'],
      ['select inbound_queue', 'select count(*) from public.inbound_queue'],
      ['insert students', `insert into public.students (wa_phone) values ('+99900000000')`],
      ['call claim_next_job', `select * from public.claim_next_job('chk-anon', 60, 3)`],
      ['call register_with_code', `select * from public.register_with_code('x', '+99900000001', null, 'x')`],
      ['select oauth_tokens', 'select count(*) from public.oauth_tokens'],
      ['select connect_tokens', 'select count(*) from public.connect_tokens'],
      ['select student_sheets', 'select count(*) from public.student_sheets'],
      ['select student_forms', 'select count(*) from public.student_forms'],
      ['select form_submissions', 'select count(*) from public.form_submissions'],
      ['select form_asks', 'select count(*) from public.form_asks'],
      ['select form_reviews', 'select count(*) from public.form_reviews'],
      ['select reminders', 'select count(*) from public.reminders'],
      ['select email_drafts', 'select count(*) from public.email_drafts'],
      ['call claim_due_reminder_sends', 'select * from public.claim_due_reminder_sends(1)'],
      ['call decide_approval', `select * from public.decide_approval('00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000', 'x', 'yes', 'x')`],
    ];
    const outcomes: string[] = [];
    let ok = true;
    for (const [label, sql] of probes) {
      try {
        const r = await c.query(sql);
        const n = r.rows[0]?.count;
        const harmless = label.startsWith('select') && Number(n) === 0; // grant present but RLS hides every row
        outcomes.push(`${label}=${harmless ? '0 rows' : 'ALLOWED'}`);
        if (!harmless) ok = false;
      } catch (e) {
        outcomes.push(`${label}=${pgCode(e) === '42501' ? 'denied' : `error ${pgCode(e)}`}`);
        if (pgCode(e) !== '42501') ok = false;
      }
    }
    await c.query('reset role');
    record(`RLS/grants as ${role}`, ok ? 'PASS' : 'FAIL', outcomes.join(', '));
  }
  const who = await asService(c);
  try {
    await c.query('select count(*) from public.students');
    record('positive control: service role can read', 'PASS', `as ${who}`);
  } catch (e) {
    record('positive control: service role can read', 'FAIL', `as ${who}: ${(e as Error).message}`);
  } finally {
    await c.query('reset role');
  }
}

async function checkPhase3(c: pg.Client) {
  if (!(await c.query(MARKERS['0004_phase3.sql']!)).rows[0].ok) return record('0004 checks', 'NOT RUN', '0004_phase3.sql not applied (pass --migrate)');
  const ph = phone();
  created.phones.push(ph);
  const sid = (await c.query(`insert into students (wa_phone) values ($1) returning id`, [ph])).rows[0].id as string;
  const id = 'chk1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
  const ins = (alias: string, sheetId = id) => c.query(`insert into student_sheets (student_id, alias, spreadsheet_id) values ($1, $2, $3)`, [sid, alias, sheetId]);
  const rejects = async (p: Promise<unknown>, code: string) => p.then(() => false, (e) => pgCode(e) === code);
  await ins('internship tracker');
  const dup = await rejects(ins('internship tracker'), '23505');
  const upper = await rejects(ins('Tracker'), '23514');
  const badId = await rejects(ins('other', 'short'), '23514');
  const badIdChars = await rejects(ins('other2', `${id}!`), '23514');
  record('student_sheets: unique alias, alias and id checks', dup && upper && badId && badIdChars ? 'PASS' : 'FAIL', `dup=${dup} upper=${upper} shortId=${badId} badChars=${badIdChars}`);
  await c.query('delete from students where id = $1', [sid]);
  const left = Number((await c.query('select count(*) from student_sheets where student_id = $1', [sid])).rows[0].count);
  record('student_sheets: cascade on student delete', left === 0 ? 'PASS' : 'FAIL', `${left} rows left`);
  const rls = (await c.query(`select relrowsecurity and relforcerowsecurity as ok from pg_class where oid = 'public.student_sheets'::regclass`)).rows[0].ok;
  record('student_sheets: RLS enabled and forced', rls ? 'PASS' : 'FAIL', '');
}

async function checkPhase4(c: pg.Client) {
  if (!(await c.query(MARKERS['0005_phase4.sql']!)).rows[0].ok) return record('0005 checks', 'NOT RUN', '0005_phase4.sql not applied (pass --migrate)');
  const ph = phone();
  created.phones.push(ph);
  const sid = (await c.query(`insert into students (wa_phone) values ($1) returning id`, [ph])).rows[0].id as string;
  const rejects = async (p: Promise<unknown>, code: string) => p.then(() => false, (e) => pgCode(e) === code);
  const fid = '1FAIpQLSchkFormPublicId000000000000000000000000000000000';
  const insForm = (alias: string, id = fid) => c.query(`insert into student_forms (student_id, alias, form_public_id) values ($1, $2, $3)`, [sid, alias, id]);
  await insForm('nimbus');
  const dup = await rejects(insForm('nimbus'), '23505');
  const badId = await rejects(insForm('other', 'short'), '23514');
  record('student_forms: unique alias, id check', dup && badId ? 'PASS' : 'FAIL', `dup=${dup} badId=${badId}`);
  const appr = (await c.query(`insert into approvals (student_id, tool, action, canonical_payload, payload_hash, expires_at) values ($1, 'submit_form', 'submit', '{}', $2, now() + interval '30 minutes') returning id`, [sid, `chk-${suffix()}`])).rows[0].id as string;
  const sub = (approval: string | null, status = 'submitting') =>
    c.query(`insert into form_submissions (student_id, approval_id, job_id, form_public_id, fingerprint, answers_hash, status) values ($1, $2, 1, $3, 'f', 'h', $4)`, [sid, approval, fid, status]);
  await sub(appr);
  const twice = await rejects(sub(appr), '23505');
  await sub(null, 'handed_over');
  await sub(null, 'handed_over');
  const badStatus = await rejects(sub(null, 'sent'), '23514');
  record('form_submissions: one row per approval, many hand-overs, status check', twice && badStatus ? 'PASS' : 'FAIL', `secondSubmitRefused=${twice} badStatus=${badStatus}`);
  const job = (await c.query(`insert into inbound_queue (wa_message_id, wa_phone, wa_timestamp, payload) values ($1, $2, now(), '{}') returning id`, [`wamid.chk.${suffix()}`, ph])).rows[0].id as string;
  const mark = async () => (await c.query('update inbound_queue set typing_sent_at = now() where id = $1 and typing_sent_at is null returning id', [job])).rowCount;
  const first = await mark();
  const second = await mark();
  record('inbound_queue.typing_sent_at: set once', first === 1 && second === 0 ? 'PASS' : 'FAIL', `first=${first} second=${second}`);
  await c.query('delete from inbound_queue where id = $1', [job]);
  await c.query('delete from form_submissions where student_id = $1', [sid]);
  await c.query('delete from students where id = $1', [sid]);
  const rls = (await c.query(`select bool_and(relrowsecurity and relforcerowsecurity) as ok from pg_class where oid in ('public.student_forms'::regclass, 'public.form_submissions'::regclass)`)).rows[0].ok;
  record('student_forms, form_submissions: RLS enabled and forced', rls ? 'PASS' : 'FAIL', '');
}

async function checkFormAsks(c: pg.Client) {
  if (!(await c.query(MARKERS['0006_form_asks.sql']!)).rows[0].ok) return record('0006 checks', 'NOT RUN', '0006_form_asks.sql not applied (pass --migrate)');
  const ph = phone();
  created.phones.push(ph);
  const sid = (await c.query(`insert into students (wa_phone) values ($1) returning id`, [ph])).rows[0].id as string;
  const fid = '1FAIpQLSchkFormPublicId000000000000000000000000000000000';
  const ins = (entry: string, id = fid) => c.query(`insert into form_asks (student_id, form_public_id, entry_id, job_id) values ($1, $2, $3, 1)`, [sid, id, entry]);
  const rejects = async (p: Promise<unknown>, code: string) => p.then(() => false, (e) => pgCode(e) === code);
  await ins('1001');
  const dup = await rejects(ins('1001'), '23505');
  const badId = await rejects(ins('1002', 'short'), '23514');
  record('form_asks: one row per question, id check', dup && badId ? 'PASS' : 'FAIL', `dup=${dup} badId=${badId}`);
  await c.query('delete from students where id = $1', [sid]);
  const left = Number((await c.query('select count(*) from form_asks where student_id = $1', [sid])).rows[0].count);
  const rls = (await c.query(`select relrowsecurity and relforcerowsecurity as ok from pg_class where oid = 'public.form_asks'::regclass`)).rows[0].ok;
  record('form_asks: cascade on student delete, RLS forced', left === 0 && rls ? 'PASS' : 'FAIL', `${left} rows left, rls=${rls}`);
}

async function checkFormReviews(c: pg.Client) {
  if (!(await c.query(MARKERS['0007_form_reviews.sql']!)).rows[0].ok) return record('0007 checks', 'NOT RUN', '0007_form_reviews.sql not applied (pass --migrate)');
  const ph = phone();
  created.phones.push(ph);
  const sid = (await c.query(`insert into students (wa_phone) values ($1) returning id`, [ph])).rows[0].id as string;
  const fid = '1FAIpQLSchkFormPublicId000000000000000000000000000000000';
  const ins = (id = fid) => c.query(`insert into form_reviews (student_id, form_public_id, fingerprint, answers_hash, job_id) values ($1, $2, 'f', 'h', 1)`, [sid, id]);
  const rejects = async (p: Promise<unknown>, code: string) => p.then(() => false, (e) => pgCode(e) === code);
  await ins();
  const dup = await rejects(ins(), '23505');
  const badId = await rejects(ins('short'), '23514');
  await c.query('delete from students where id = $1', [sid]);
  const left = Number((await c.query('select count(*) from form_reviews where student_id = $1', [sid])).rows[0].count);
  const rls = (await c.query(`select relrowsecurity and relforcerowsecurity as ok from pg_class where oid = 'public.form_reviews'::regclass`)).rows[0].ok;
  record('form_reviews: one per student and form, id check, cascade, RLS forced', dup && badId && left === 0 && rls ? 'PASS' : 'FAIL', `dup=${dup} badId=${badId} left=${left} rls=${rls}`);
}

async function checkReminders(c: pg.Client) {
  if (!(await c.query(MARKERS['0008_reminders.sql']!)).rows[0].ok) return record('0008 checks', 'NOT RUN', '0008_reminders.sql not applied (pass --migrate)');
  const ph = phone();
  created.phones.push(ph);
  const sid = (await c.query(`insert into students (wa_phone) values ($1) returning id`, [ph])).rows[0].id as string;
  const rejects = async (p: Promise<unknown>, code: string) => p.then(() => false, (e) => pgCode(e) === code);
  // one fixed due_at for every insert: now() is per statement, so it would make each row distinct and hide the unique key
  const dueAt = new Date(Date.now() - 60_000).toISOString();
  const mk = (ref: string | null, source = 'tracker') => c.query(`insert into reminders (student_id, title, due_at, source, source_ref) values ($1, 'Chk', $2, $3, $4) returning id`, [sid, dueAt, source, ref]);
  const rid = (await mk('sheet:2')).rows[0].id as string;
  const dupTracker = await rejects(mk('sheet:2'), '23505');
  await mk(null, 'manual');
  await mk(null, 'manual'); // NULL source_ref: manual reminders never collide
  const badSource = await rejects(mk('x', 'email'), '23514');
  record('reminders: rescan cannot duplicate, manual ones can repeat, source check', dupTracker && badSource ? 'PASS' : 'FAIL', `dupTracker=${dupTracker} badSource=${badSource}`);
  const send = (lead: number) => c.query(`insert into reminder_sends (reminder_id, lead_minutes, send_at) values ($1, $2, now() - interval '1 minute') returning id`, [rid, lead]);
  await send(0);
  const dupSend = await rejects(send(0), '23505');
  await send(120);
  // two connections claim at once: disjoint rows, never the same send twice (skipped if real sends are pending: never claim them)
  const real = Number((await c.query(`select count(*) from reminder_sends where state in ('pending','claimed') and reminder_id <> $1`, [rid])).rows[0].count);
  if (real > 0) record('reminder_sends: concurrent claims', 'NOT RUN', `${real} real pending sends; not claiming them`);
  else {
    const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    await asService(other);
    const [a, b] = await Promise.all([c.query('select * from claim_due_reminder_sends(1)'), other.query('select * from claim_due_reminder_sends(10)')]);
    await other.end();
    const ids = [...a.rows, ...b.rows].map((r) => r.id as string);
    record('reminder_sends: unique (reminder, lead); concurrent claims are disjoint', dupSend && ids.length === 2 && new Set(ids).size === 2 ? 'PASS' : 'FAIL', `dupSend=${dupSend} claimed=${ids.length} distinct=${new Set(ids).size}`);
  }
  const ok1 = (await c.query(`insert into outbox (student_id, job_id, chunk_index, to_phone, kind, body, idempotency_key) values ($1, null, 0, $2, 'text', 'chk', $3) on conflict do nothing returning id`, [sid, ph, `reminder:chk-${suffix()}`])).rowCount;
  const key = `reminder:chk-${suffix()}`;
  await c.query(`insert into outbox (student_id, job_id, chunk_index, to_phone, kind, body, idempotency_key) values ($1, null, 0, $2, 'text', 'chk', $3)`, [sid, ph, key]);
  const again = (await c.query(`insert into outbox (student_id, job_id, chunk_index, to_phone, kind, body, idempotency_key) values ($1, null, 0, $2, 'text', 'chk', $3) on conflict do nothing returning id`, [sid, ph, key])).rowCount;
  record('outbox.idempotency_key: a second reminder row with the same key is dropped', ok1 === 1 && again === 0 ? 'PASS' : 'FAIL', `first=${ok1} second=${again}`);
  await c.query('delete from outbox where student_id = $1', [sid]);
  await c.query('delete from students where id = $1', [sid]);
  const rls = (await c.query(`select bool_and(relrowsecurity and relforcerowsecurity) as ok from pg_class where oid in ('public.reminders'::regclass, 'public.reminder_sends'::regclass, 'public.deadline_scans'::regclass)`)).rows[0].ok;
  record('reminders, reminder_sends, deadline_scans: RLS enabled and forced', rls ? 'PASS' : 'FAIL', '');
}

async function checkEmailDrafts(c: pg.Client) {
  if (!(await c.query(MARKERS['0009_email_drafts.sql']!)).rows[0].ok) return record('0009 checks', 'NOT RUN', '0009_email_drafts.sql not applied (pass --migrate)');
  const ph = phone();
  created.phones.push(ph);
  const sid = (await c.query(`insert into students (wa_phone) values ($1) returning id`, [ph])).rows[0].id as string;
  const rejects = async (p: Promise<unknown>, code: string) => p.then(() => false, (e) => pgCode(e) === code);
  const appr = async () => (await c.query(`insert into approvals (student_id, tool, action, canonical_payload, payload_hash, expires_at) values ($1, 'create_email_draft', 'create_draft', '{}', $2, now() + interval '30 minutes') returning id`, [sid, `chk-${suffix()}`])).rows[0].id as string;
  // fixed literals for anything that must collide (never two now() calls)
  const hash = `chk-hash-${suffix()}`;
  const ins = (approval: string, key: string, subject = 'Chk subject', state = 'creating') =>
    c.query(`insert into email_drafts (student_id, approval_id, idempotency_key, content_hash, subject, body_enc, state) values ($1, $2, $3, $4, $5, '\\x00', $6)`, [sid, approval, key, hash, subject, state]);
  const a1 = await appr();
  await ins(a1, `gmail_draft:${a1}`);
  const dupKey = await rejects(ins(a1, `gmail_draft:${a1}`), '23505');
  const a2 = await appr();
  await ins(a2, `gmail_draft:${a2}`, 'Chk subject', 'created');
  const a3 = await appr();
  const sameContentOk = await ins(a3, `gmail_draft:${a3}`, 'Chk subject', 'created').then(() => true, () => false); // no unique index on content, by design
  const badSubject = await rejects(ins(await appr(), `gmail_draft:x-${suffix()}`, ''), '23514');
  const badState = await rejects(ins(await appr(), `gmail_draft:y-${suffix()}`, 'Chk', 'sent'), '23514');
  record('email_drafts: one row per approval key, identical content allowed, subject and state checks', dupKey && sameContentOk && badSubject && badState ? 'PASS' : 'FAIL', `dupKey=${dupKey} sameContent=${sameContentOk} badSubject=${badSubject} badState=${badState}`);
  await c.query('delete from email_drafts where student_id = $1', [sid]);
  await c.query('delete from students where id = $1', [sid]);
  const rls = (await c.query(`select relrowsecurity and relforcerowsecurity as ok from pg_class where oid = 'public.email_drafts'::regclass`)).rows[0].ok;
  record('email_drafts: RLS enabled and forced', rls ? 'PASS' : 'FAIL', '');
}

/** One fixed test student for the 0012 checks: every row these checks write belongs to it, and it is removed first and last. */
const PHASE8_STUDENT = '00000000-0000-4000-8000-0000000c0012';
const PHASE8_PHONE = '+99900000012';
async function checkPhase8(c: pg.Client) {
  if (!(await c.query(MARKERS['0012_email_sends.sql']!)).rows[0].ok) return record('0012 checks', 'NOT RUN', '0012_email_sends.sql not applied (pass --migrate)');
  const wipe = async () => {
    await c.query('delete from email_followups where student_id = $1', [PHASE8_STUDENT]);
    await c.query('delete from email_sends where student_id = $1', [PHASE8_STUDENT]);
    await c.query('delete from approvals where student_id = $1', [PHASE8_STUDENT]);
    await c.query('delete from students where id = $1 or wa_phone = $2', [PHASE8_STUDENT, PHASE8_PHONE]);
  };
  await wipe(); // a run that died half-way left its rows: start clean
  const sid = (await c.query(`insert into students (id, wa_phone) values ($1, $2) returning id`, [PHASE8_STUDENT, PHASE8_PHONE])).rows[0].id as string;
  const rejects = async (p: Promise<unknown>, code: string) => p.then(() => false, (e) => pgCode(e) === code);
  const appr = async () => (await c.query(`insert into approvals (student_id, tool, action, canonical_payload, payload_hash, expires_at) values ($1, 'send_email', 'send', '{}', $2, now() + interval '30 minutes') returning id`, [sid, `chk-${suffix()}`])).rows[0].id as string;
  const hash = `chk-hash-${suffix()}`;
  const ins = async (approval: string, state = 'drafting', draft: string | null = null, msg: string | null = null) =>
    (await c.query(`insert into email_sends (student_id, approval_id, idempotency_key, to_email_enc, subject_enc, content_hash, state, gmail_draft_id, gmail_message_id) values ($1, $2, $3, '\\x00', '\\x00', $4, $5, $6, $7) returning id`, [sid, approval, `gmail_send:${approval}`, hash, state, draft, msg])).rows[0].id as string;
  const a1 = await appr();
  const row = await ins(a1);
  const dupKey = await rejects(ins(a1), '23505');
  const sameContentOk = await ins(await appr()).then(() => true, () => false);
  const badState = await rejects(ins(await appr(), 'retrying'), '23514');
  const sentNoId = await rejects(ins(await appr(), 'sent', 'r-1', null), '23514');
  const sendingNoDraft = await rejects(ins(await appr(), 'sending', null, null), '23514');
  record('email_sends: one row per approval key, identical content allowed, state/id checks', dupKey && sameContentOk && badState && sentNoId && sendingNoDraft ? 'PASS' : 'FAIL', `dupKey=${dupKey} sameContent=${sameContentOk} badState=${badState} sentNoId=${sentNoId} sendingNoDraft=${sendingNoDraft}`);
  // forward-only: drafting -> sending -> unknown is allowed; nothing goes back to drafting; unknown -> sent is refused
  const move = (id: string, state: string) => c.query(`update email_sends set state = $2 where id = $1`, [id, state]);
  await c.query(`update email_sends set gmail_draft_id = 'r-1' where id = $1`, [row]);
  const toSending = await move(row, 'sending').then(() => true, () => false);
  const backFromSending = await rejects(move(row, 'drafting'), 'P0001');
  const toUnknown = await move(row, 'unknown').then(() => true, () => false);
  const backFromUnknown = await rejects(move(row, 'drafting'), 'P0001');
  const unknownToSent = await rejects(c.query(`update email_sends set state = 'sent', gmail_message_id = 'm-1' where id = $1`, [row]), 'P0001');
  record('email_sends forward-only trigger: sending/unknown never return to drafting; unknown is final', toSending && backFromSending && toUnknown && backFromUnknown && unknownToSent ? 'PASS' : 'FAIL', `toSending=${toSending} back1=${backFromSending} toUnknown=${toUnknown} back2=${backFromUnknown} unknownToSent=${unknownToSent}`);
  // follow-ups: one per sent email, claim leases a due row to one caller only
  const sent = await ins(await appr(), 'sent', 'r-2', 'm-2');
  await c.query(`insert into email_followups (student_id, email_send_id, due_at) values ($1, $2, '2020-01-01T00:00:00Z')`, [sid, sent]);
  const dupFollowup = await rejects(c.query(`insert into email_followups (student_id, email_send_id, due_at) values ($1, $2, '2020-01-01T00:00:00Z')`, [sid, sent]), '23505');
  const badFuState = await rejects(c.query(`insert into email_followups (student_id, email_send_id, due_at, state) values ($1, $2, '2020-01-01T00:00:00Z', 'sent')`, [sid, await ins(await appr(), 'sent', 'r-3', 'm-3')]), '23514');
  record('email_followups: one per email, state check', dupFollowup && badFuState ? 'PASS' : 'FAIL', `dup=${dupFollowup} badState=${badFuState}`);
  // claim_due_followups has no student filter: it would lease any due row in the database. It is exercised only on a
  // throwaway local Postgres, never on a shared or live one.
  if (local) {
    const mine = async () => ((await c.query(`select id, student_id from claim_due_followups(50, 120)`)).rows as { student_id: string }[]).filter((r) => r.student_id === sid).length;
    const first = await mine();
    const second = await mine();
    record('claim_due_followups leases a due row once (local database only)', first === 1 && second === 0 ? 'PASS' : 'FAIL', `firstClaim=${first} secondClaim=${second}`);
  } else record('claim_due_followups leases a due row once', 'NOT RUN', 'remote database: the claim would lease other students\' rows, so it runs only on a throwaway local Postgres');
  const optOut = (await c.query(`select followups_opt_out from students where id = $1`, [sid])).rows[0].followups_opt_out;
  const anonExec = (await c.query(`select has_function_privilege('anon', 'public.claim_due_followups(int,int)', 'execute') as a, has_function_privilege('authenticated', 'public.claim_due_followups(int,int)', 'execute') as b`)).rows[0];
  record('students.followups_opt_out defaults false; claim_due_followups not executable by anon/authenticated', optOut === false && !anonExec.a && !anonExec.b ? 'PASS' : 'FAIL', `optOut=${optOut} anon=${anonExec.a} authenticated=${anonExec.b}`);
  await wipe();
  const rls = (await c.query(`select bool_and(relrowsecurity and relforcerowsecurity) as ok from pg_class where oid in ('public.email_sends'::regclass, 'public.inbox_results'::regclass, 'public.email_followups'::regclass)`)).rows[0].ok;
  record('0012 tables: RLS enabled and forced', rls ? 'PASS' : 'FAIL', '');
}

async function checkPhase7(c: pg.Client) {
  if (!(await c.query(MARKERS['0010_media_voice_calendar.sql']!)).rows[0].ok) return record('0010 checks', 'NOT RUN', '0010_media_voice_calendar.sql not applied (pass --migrate)');
  // without 0011 every calendar_events insert fails ("invalid repetition count"): the checks below would be meaningless
  if (!(await c.query(MARKERS['0011_calendar_event_id_check.sql']!)).rows[0].ok) return record('0010/0011 checks', 'NOT RUN', '0011_calendar_event_id_check.sql not applied (pass --migrate)');
  const ph = phone();
  created.phones.push(ph);
  const sid = (await c.query(`insert into students (wa_phone) values ($1) returning id`, [ph])).rows[0].id as string;
  const rejects = async (p: Promise<unknown>, code: string) => p.then(() => false, (e) => pgCode(e) === code);
  const appr = async () => (await c.query(`insert into approvals (student_id, tool, action, canonical_payload, payload_hash, expires_at) values ($1, 'create_calendar_event', 'create_event', '{}', $2, now() + interval '30 minutes') returning id`, [sid, `chk-${suffix()}`])).rows[0].id as string;
  const hash = `chk-hash-${suffix()}`;
  const start = '2026-12-05T10:00:00Z'; // one fixed literal, never now() twice
  const ins = (approval: string, key: string, eventId = 'abcdefgh0123', state = 'creating', allDay: string | null = null) =>
    c.query(`insert into calendar_events (student_id, approval_id, idempotency_key, content_hash, google_event_id, title_enc, start_at, all_day_date, state) values ($1, $2, $3, $4, $5, '\\x00', $6, $7, $8)`, [sid, approval, key, hash, eventId, allDay ? null : start, allDay, state]);
  const a1 = await appr();
  await ins(a1, `calendar_event:${a1}`);
  const dupKey = await rejects(ins(a1, `calendar_event:${a1}`), '23505');
  const a2 = await appr();
  const sameContentOk = await ins(a2, `calendar_event:${a2}`, 'abcdefgh0123', 'created').then(() => true, () => false);
  const badId = await rejects(ins(await appr(), `calendar_event:x-${suffix()}`, 'UPPER_case!'), '23514');
  const badState = await rejects(ins(await appr(), `calendar_event:y-${suffix()}`, 'abcdefgh0123', 'sent'), '23514');
  // 0011: real Google id lengths (52 chars from eventIdFor, up to 1024) are accepted; 4 and 1025 are refused
  const longOk = await ins(await appr(), `calendar_event:l-${suffix()}`, 'a'.repeat(1024)).then(() => true, () => false);
  const realOk = await ins(await appr(), `calendar_event:r-${suffix()}`, 'cn9mdmjmvau420te9cse1ammjltgb40rpovvuoi7ki36nqed0qjg').then(() => true, () => false);
  const tooShort = await rejects(ins(await appr(), `calendar_event:s-${suffix()}`, 'abcd'), '23514');
  const tooLong = await rejects(ins(await appr(), `calendar_event:t-${suffix()}`, 'a'.repeat(1025)), '23514');
  record('calendar_events.google_event_id (0011): 5-1024 chars of a-v and 0-9', longOk && realOk && tooShort && tooLong ? 'PASS' : 'FAIL', `1024=${longOk} real52=${realOk} short=${tooShort} long=${tooLong}`);
  const bothTimes = await rejects(c.query(`insert into calendar_events (student_id, approval_id, idempotency_key, content_hash, google_event_id, title_enc, start_at, all_day_date) values ($1, $2, $3, $4, 'abcdefgh0123', '\\x00', $5, '2026-12-05')`, [sid, await appr(), `calendar_event:z-${suffix()}`, hash, start]), '23514');
  record('calendar_events: one row per approval key, identical content allowed, id/state/time checks', dupKey && sameContentOk && badId && badState && bothTimes ? 'PASS' : 'FAIL', `dupKey=${dupKey} sameContent=${sameContentOk} badId=${badId} badState=${badState} bothTimes=${bothTimes}`);
  const tooMany = await rejects(c.query(`insert into job_results (student_id, results, expires_at) values ($1, $2, '2026-12-05T10:00:00Z')`, [sid, JSON.stringify(Array.from({ length: 9 }, () => ({})))]), '23514');
  const badKind = await rejects(c.query(`insert into media_audit (student_id, kind, outcome) values ($1, 'video', 'ok')`, [sid]), '23514');
  record('job_results max 8 items; media_audit kind check', tooMany && badKind ? 'PASS' : 'FAIL', `tooMany=${tooMany} badKind=${badKind}`);
  await c.query('delete from calendar_events where student_id = $1', [sid]);
  await c.query('delete from students where id = $1', [sid]);
  const rls = (await c.query(`select bool_and(relrowsecurity and relforcerowsecurity) as ok from pg_class where oid in ('public.media_audit'::regclass, 'public.image_context'::regclass, 'public.job_results'::regclass, 'public.calendar_events'::regclass, 'public.voice_pending'::regclass)`)).rows[0].ok;
  record('0010 tables: RLS enabled and forced', rls ? 'PASS' : 'FAIL', '');
}

async function checkPhase2(c: pg.Client) {
  if (!(await c.query(MARKERS['0003_phase2.sql']!)).rows[0].ok) return record('0003 checks', 'NOT RUN', '0003_phase2.sql not applied (pass --migrate)');
  const ph = phone();
  created.phones.push(ph);
  const sid = (await c.query(`insert into students (wa_phone) values ($1) returning id`, [ph])).rows[0].id as string;
  const mkApproval = async () =>
    (await c.query(
      `insert into approvals (student_id, tool, action, canonical_payload, payload_hash, expires_at) values ($1, 'fake', 'send', '{}', $2, now() + interval '30 minutes') returning id`,
      [sid, `chk-${suffix()}`],
    )).rows[0].id as string;
  const hashOf = async (id: string) => (await c.query('select payload_hash from approvals where id = $1', [id])).rows[0].payload_hash as string;

  // decide_approval: 8 concurrent presses (different messages) -> one decision; same message again -> replayed; others refused
  const a1 = await mkApproval();
  const h1 = await hashOf(a1);
  const clients = await Promise.all(Array.from({ length: 8 }, connect));
  try {
    await Promise.all(clients.map(asService));
    const res = await Promise.all(clients.map((x, i) => x.query('select * from decide_approval($1, $2, $3, $4, $5)', [a1, sid, h1, i % 2 ? 'yes' : 'no', `chk-press-${i}`])));
    const winners = res.filter((r) => r.rowCount === 1 && r.rows[0].replayed === false);
    const winnerIdx = res.findIndex((r) => r.rowCount === 1 && r.rows[0].replayed === false);
    const again = await c.query('select * from decide_approval($1, $2, $3, $4, $5)', [a1, sid, h1, 'yes', `chk-press-${winnerIdx}`]);
    const other = await c.query('select * from decide_approval($1, $2, $3, $4, $5)', [a1, sid, h1, 'yes', 'chk-press-late']);
    const ok = winners.length === 1 && again.rows[0]?.replayed === true && other.rowCount === 0;
    record('decide_approval: 8 concurrent presses, replay, late press', ok ? 'PASS' : 'FAIL', `winners=${winners.length} sameMessageReplayed=${again.rows[0]?.replayed} latePressRows=${other.rowCount}`);
  } finally {
    await Promise.all(clients.map((x) => x.end()));
  }

  // wrong hash and another student's id are refused
  const a2 = await mkApproval();
  const wrong = await c.query('select * from decide_approval($1, $2, $3, $4, $5)', [a2, sid, 'f'.repeat(64), 'yes', 'chk-w1']);
  const ph2 = phone();
  created.phones.push(ph2);
  const sid2 = (await c.query(`insert into students (wa_phone) values ($1) returning id`, [ph2])).rows[0].id as string;
  const foreign = await c.query('select * from decide_approval($1, $2, $3, $4, $5)', [a2, sid2, await hashOf(a2), 'yes', 'chk-w2']);
  record('decide_approval: wrong hash / other student refused', wrong.rowCount === 0 && foreign.rowCount === 0 ? 'PASS' : 'FAIL', `wrongHashRows=${wrong.rowCount} otherStudentRows=${foreign.rowCount}`);

  // edit windows: one awaiting per student (a newer Edit cancels the older one); capture is retry-safe; lapse works
  await c.query('select * from decide_approval($1, $2, $3, $4, $5)', [a2, sid, await hashOf(a2), 'edit', 'chk-e1']);
  const a3 = await mkApproval();
  await c.query('select * from decide_approval($1, $2, $3, $4, $5)', [a3, sid, await hashOf(a3), 'edit', 'chk-e2']);
  const awaiting = (await c.query(`select count(*)::int as n from approvals where student_id = $1 and edit_state = 'awaiting'`, [sid])).rows[0].n;
  let dupBlocked = false;
  try {
    await c.query(`update approvals set edit_state = 'awaiting', edit_requested_at = now() where id = $1`, [a2]);
  } catch (e) {
    dupBlocked = pgCode(e) === '23505';
  }
  const cap1 = await c.query('select id, edit_state, edit_text from capture_edit($1, $2, $3)', [sid, 'make it shorter', 'chk-cap']);
  const cap2 = await c.query('select id, edit_state from capture_edit($1, $2, $3)', [sid, 'make it shorter', 'chk-cap']);
  record(
    'edit window: one awaiting per student, capture retry-safe',
    awaiting === 1 && dupBlocked && cap1.rows[0]?.id === a3 && cap1.rows[0]?.edit_state === 'captured' && cap2.rows[0]?.id === a3 ? 'PASS' : 'FAIL',
    `awaiting=${awaiting} secondAwaitingBlockedByIndex=${dupBlocked} captured=${cap1.rows[0]?.edit_state} retryReturnsSame=${cap2.rows[0]?.id === a3}`,
  );
  const a4 = await mkApproval();
  await c.query('select * from decide_approval($1, $2, $3, $4, $5)', [a4, sid, await hashOf(a4), 'edit', 'chk-e3']);
  await c.query(`update approvals set edit_requested_at = now() - interval '31 minutes' where id = $1`, [a4]);
  await c.query('select lapse_stale_edits()');
  const lapsed = (await c.query('select edit_state from approvals where id = $1', [a4])).rows[0].edit_state;
  const none = await c.query('select id from capture_edit($1, $2, $3)', [sid, 'too late', 'chk-cap2']);
  record('edit window lapses after 30 minutes', lapsed === 'lapsed' && none.rowCount === 0 ? 'PASS' : 'FAIL', `edit_state=${lapsed} captureAfterLapseRows=${none.rowCount}`);

  // single-use connect token and oauth state
  const tk = `chk-${suffix()}`;
  await c.query(`insert into connect_tokens (token_hash, student_id, purpose, expires_at) values ($1, $2, 'google_connect', now() + interval '15 minutes')`, [tk, sid]);
  const t1 = await c.query('select * from redeem_connect_token($1)', [tk]);
  const t2 = await c.query('select * from redeem_connect_token($1)', [tk]);
  const st = `chk-${suffix()}`;
  await c.query(`insert into oauth_states (state_hash, student_id, code_verifier_enc, expires_at) values ($1, $2, '\\x01', now() - interval '1 second')`, [st, sid]);
  const s1 = await c.query('select * from redeem_oauth_state($1)', [st]);
  record('connect token single use; expired oauth state refused', t1.rowCount === 1 && t2.rowCount === 0 && s1.rowCount === 0 ? 'PASS' : 'FAIL', `firstRedeem=${t1.rowCount} secondRedeem=${t2.rowCount} expiredState=${s1.rowCount}`);
}

async function cleanup(c: pg.Client) {
  await c.query('reset role').catch(() => {});
  await c.query('delete from inbound_queue where wa_message_id = any($1)', [created.msgIds]);
  await c.query('delete from students where wa_phone = any($1)', [created.phones]);
  await c.query('delete from signup_codes where code_hash = any($1)', [created.codes]);
}

const main = await connect();
try {
  const v = (await main.query('select version()')).rows[0].version as string;
  console.log(`Connected: ${v.split(',')[0]} (${local ? 'local' : 'remote'})\n`);
  if (args.includes('--bootstrap-local-roles')) {
    if (!local) throw new Error('--bootstrap-local-roles is for a throwaway local Postgres only');
    await bootstrapRoles(main);
  }
  if (args.includes('--migrate')) await migrate(main);
  const role = await asService(main);
  console.log(`Running checks as ${role}\n`);
  const steps: [string, (c: pg.Client) => Promise<void>][] = [
    ['claim concurrency', checkClaimConcurrency],
    ['lease expiry', checkLeaseExpiry],
    ['redeem', checkRedeem],
    ['phase 2 (0003)', checkPhase2],
    ['phase 3 (0004)', checkPhase3],
    ['phase 4 (0005)', checkPhase4],
    ['form asks (0006)', checkFormAsks],
    ['form reviews (0007)', checkFormReviews],
    ['reminders (0008)', checkReminders],
    ['email drafts (0009)', checkEmailDrafts],
    ['phase 7 (0010, 0011)', checkPhase7],
    ['phase 8 (0012)', checkPhase8],
    ['rls', checkRls],
  ];
  for (const [label, fn] of steps) {
    try {
      await fn(main);
    } catch (e) {
      record(label, 'FAIL', `threw: ${(e as Error).message}`);
      await main.query('reset role').catch(() => {});
      await asService(main);
    }
  }
} finally {
  await cleanup(main).catch((e) => console.error('cleanup failed:', (e as Error).message));
  await main.end();
}

console.log('\nSummary');
console.table(results);
const failed = results.filter((r) => r.status === 'FAIL').length;
const notRun = results.filter((r) => r.status === 'NOT RUN').length;
console.log(`${results.length - failed - notRun} passed, ${failed} failed, ${notRun} not run`);
process.exit(failed ? 1 : 0);
