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
