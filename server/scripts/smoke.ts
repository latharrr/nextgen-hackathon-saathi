/**
 * Gate C smoke test. Run on the VPS (or locally) with the server up under pm2 in mock modes:
 *
 *   npm run smoke                 # checks the running server on 127.0.0.1:$PORT, then 5 simulator transcripts
 *   npm run smoke -- --skip-server
 *   npm run smoke -- --url http://127.0.0.1:3140
 *
 * The running server only gets stateless checks (health, verify, unsigned POST): nothing is written to its database.
 * The transcripts run in-process on a fresh in-memory store each, so the smoke test never writes to Supabase.
 * Prints PASS/FAIL per check and exits 1 on any failure.
 */
import { LINES, WELCOME } from '../src/copy.js';
import { MemoryStore } from '../src/db/memory.js';
import { loadEnv, secretValues } from '../src/env.js';
import { loadDotEnv } from '../src/index.js';
import { log } from '../src/log.js';
import { setLiteralSecrets } from '../src/redact.js';
import { runSimulation, type SimOptions, type SimResult } from './sim-lib.js';

loadDotEnv();
const env = loadEnv();
setLiteralSecrets(secretValues(env));
if (env.WA_SEND_MODE !== 'mock' || env.LLM_MODE !== 'stub') {
  console.error('smoke refuses to run unless WA_SEND_MODE=mock and LLM_MODE=stub (Gate C is mock only)');
  process.exit(2);
}
log.level = 'silent';

const args = process.argv.slice(2);
const urlArg = args[args.indexOf('--url') + 1];
const base = args.includes('--url') && urlArg ? urlArg.replace(/\/$/, '') : `http://127.0.0.1:${env.PORT}`;
let failures = 0;
const report = (name: string, ok: boolean, detail: string, lines: string[] = []) => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  for (const l of lines) console.log(`        ${l}`);
};

// ---------------------------------------------------------------- running server (stateless)
if (args.includes('--skip-server')) {
  console.log(`SKIP  running server checks (--skip-server)`);
} else {
  const get = (path: string, init?: RequestInit) => fetch(base + path, { ...init, signal: AbortSignal.timeout(3000) });
  try {
    const h = await get('/healthz');
    const body = await h.text();
    report(`server ${base}/healthz`, h.status === 200 && body.includes('"ok":true'), `HTTP ${h.status} ${body}`);
    const v = await get(`/webhook?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(env.WA_VERIFY_TOKEN)}&hub.challenge=smoke42`);
    const vb = await v.text();
    report('server GET /webhook verify (right token)', v.status === 200 && vb === 'smoke42', `HTTP ${v.status}`);
    const bad = await get('/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x');
    report('server GET /webhook verify (wrong token)', bad.status === 403, `HTTP ${bad.status}`);
    const unsigned = await get('/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    report('server POST /webhook unsigned is rejected', unsigned.status === 401, `HTTP ${unsigned.status}`);
  } catch (e) {
    report(`server reachable at ${base}`, false, `${(e as Error).name}: is it running under pm2? (or pass --skip-server)`);
  }
}

// ---------------------------------------------------------------- simulator transcripts
const STUDENT = '+919990000001';
const STRANGER = '+919990000002';
const NEWBIE = '+919990000003';
const CODE = 'SMKE-7QXR-4P';

type Case = { name: string; opts: Omit<SimOptions, 'env' | 'store' | 'log'>; check: (r: SimResult, s: MemoryStore) => string[] };
const cases: Case[] = [
  {
    name: 'one normal message',
    opts: { phone: STUDENT, register: true, texts: ["what's pending?"] },
    check: (r) => [
      r.posts.every((p) => p.status === 200) ? '' : 'a POST was not 200',
      r.replies.length === 1 ? '' : `expected 1 reply, got ${r.replies.length}`,
      r.replies[0]?.body.includes('list_tasks') ? '' : 'reply has no list_tasks proof',
    ],
  },
  {
    name: 'duplicate replay (same wa_message_id twice)',
    opts: { phone: STUDENT, register: true, texts: ['hello'], replay: true },
    check: (r, s) => [
      r.posts.length === 2 && r.posts.every((p) => p.status === 200) ? '' : 'expected two 200s',
      s.jobs.length === 1 ? '' : `expected 1 job, got ${s.jobs.length}`,
      r.replies.length === 1 ? '' : `expected 1 reply, got ${r.replies.length}`,
    ],
  },
  {
    name: 'two ordered messages',
    opts: { phone: STUDENT, register: true, texts: ['note: submit DBMS assignment', "what's pending?"] },
    check: (r, s) => [
      r.replies.length === 2 ? '' : `expected 2 replies, got ${r.replies.length}`,
      r.replies[0]?.body.includes('save_note') ? '' : 'first reply is not the save_note proof',
      r.replies[1]?.body.includes('submit DBMS assignment') ? '' : 'second reply does not list the saved task',
      s.tasks.length === 1 ? '' : `expected 1 task, got ${s.tasks.length}`,
    ],
  },
  {
    name: 'unregistered number (invite once, then silence)',
    opts: { phone: STRANGER, texts: ['hi who is this', 'hello??', 'my password is hunter2'] },
    check: (r, s) => [
      r.replies.length === 1 && r.replies[0]!.body === LINES.invite ? '' : `expected exactly the invite line, got ${JSON.stringify(r.replies.map((x) => x.body))}`,
      s.jobs.every((j) => JSON.stringify(j.payload) === '{}') ? '' : 'a payload was not scrubbed',
      s.messages.some((m) => m.direction === 'in') ? 'an inbound body was stored' : '',
      JSON.stringify([s.audit, s.messages]).includes('hunter2') ? 'message text leaked into audit/messages' : '',
    ],
  },
  {
    name: 'valid-code signup, then a normal message',
    opts: { phone: NEWBIE, code: CODE, texts: [CODE.toLowerCase(), 'what time is it'] },
    check: (r, s) => [
      r.replies.slice(0, 3).map((x) => x.body).join('|') === WELCOME.join('|') ? '' : 'first replies are not the three welcome messages in order',
      r.replies[3]?.body.includes('get_time') ? '' : 'reply after the welcome has no get_time proof',
      s.students.some((x) => x.wa_phone === NEWBIE) ? '' : 'student not registered',
      [...s.codes.values()][0]?.used === 1 ? '' : 'code not used exactly once',
    ],
  },
];

for (const c of cases) {
  const store = new MemoryStore();
  try {
    const r = await runSimulation({ env, store, log, ...c.opts });
    const problems = c.check(r, store).filter(Boolean);
    const transcript = [
      ...r.posts.map((p) => `user: ${JSON.stringify(p.text)}${p.replayed ? ' (replay)' : ''} -> HTTP ${p.status}`),
      ...r.replies.map((x) => `saathi [${x.kind}]: ${x.body.replace(/\n/g, ' ⏎ ').slice(0, 140)}`),
    ];
    report(`transcript: ${c.name}`, problems.length === 0, problems.join('; '), transcript);
  } catch (e) {
    report(`transcript: ${c.name}`, false, `threw: ${(e as Error).message}`);
  }
}

console.log(failures ? `\nSMOKE FAILED: ${failures} check(s)` : '\nSMOKE PASSED');
process.exit(failures ? 1 : 0);
