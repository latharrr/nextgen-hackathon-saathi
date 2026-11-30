/**
 * Offline end-to-end run: signed Cloud API webhook POSTs -> queue -> worker -> outbox -> MockSender.
 *
 *   npm run simulate -- "+91XXXXXXXXXX" "what's pending?"
 *   npm run simulate -- "+91XXXXXXXXXX" --text "note: buy notebook" --text "what's pending?"
 *   npm run simulate -- "+91XXXXXXXXXX" "hello" --replay
 *   npm run simulate -- "+91YYYYYYYYYY" --code ABCD-EFGH-JK "what time is it"
 *   npm run simulate -- "+91XXXXXXXXXX" "request: email the TPO" --button yes
 *   npm run simulate -- "+91XXXXXXXXXX" "request: email the TPO" --button edit --text "send it to the HOD" --button yes --approval <ref>
 *   npm run simulate -- "+91XXXXXXXXXX" "remember: cgpa=8.4" --button yes --text profile
 *   npm run simulate -- "+91XXXXXXXXXX" "connect google"
 *   npm run simulate -- "+91XXXXXXXXXX" "research: what does Zeta Systems ask for in their SDE intern role?"
 *   npm run simulate -- "+91XXXXXXXXXX" "sheets: remember tracker <DEMO_SHEET_URL>" "sheets: list" "sheets: read tracker"
 *   npm run simulate -- "+91XXXXXXXXXX" "sheets: remember tracker <url>" "sheets: append tracker Acme, SDE intern, applied today" --button yes
 *   npm run simulate -- "+91XXXXXXXXXX" "sheets: remember tracker <url>" "sheets: set tracker C2 applied" --button yes
 *   add --no-sheets-scope (stored grant predates Sheets), --sheets-timeout (append lands but the answer is lost)
 *   or --search-empty (the fake search finds nothing)
 *
 * Phase 3 runs against a fake Sheets API (served on 127.0.0.1 and used as GOOGLE_SHEETS_BASE_URL), MOCK job pages
 * and a fake search page. Nothing reaches Google, DuckDuckGo or any public site. "<DEMO_SHEET_URL>" is replaced
 * with the MOCK tracker's link and "<DEMO_JOB_URL>" with the job link in its row 2.
 *
 * Steps run in the order given. --button presses Yes/Edit/No on the newest card, or on the card whose ref
 * (shown on the card) follows as --approval <ref>.
 */
import { MemoryStore } from '../src/db/memory.js';
import { configSummary, loadEnv, LLM_CONFIRM, secretValues } from '../src/env.js';
import { loadDotEnv, makeStore } from '../src/index.js';
import { log } from '../src/log.js';
import { setLiteralSecrets } from '../src/redact.js';
import { runSimulation, simGoogle, type Step } from './sim-lib.js';
import { DEMO_SHEET_ID, DEMO_SHEET_URL, startPhase3Fakes } from './sim-phase3.js';

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const phone = argv[0];
let code: string | undefined;
const steps: Step[] = [];
for (let i = 1; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === '--code') code = argv[++i];
  else if (a === '--text') steps.push({ text: (argv[++i] ?? '').replace('<DEMO_SHEET_URL>', DEMO_SHEET_URL) });
  else if (a === '--button') {
    const choice = argv[++i];
    if (choice !== 'yes' && choice !== 'edit' && choice !== 'no') throw new Error('--button takes yes | edit | no');
    const ref = argv[i + 1] === '--approval' ? argv[(i += 2)] : undefined;
    steps.push({ button: choice, ref });
  } else if (a === '--approval') throw new Error('--approval must follow --button');
  else if (!a.startsWith('--')) steps.push({ text: a.replace('<DEMO_SHEET_URL>', DEMO_SHEET_URL) });
}
if (!phone || !/^\+[1-9]\d{7,14}$/.test(phone)) {
  console.error('usage: npm run simulate -- "+91XXXXXXXXXX" "message" [--text "msg"]... [--replay] [--code CODE] [--live-model]');
  process.exit(2);
}

loadDotEnv();
const env = loadEnv();
setLiteralSecrets(secretValues(env));
if (env.WA_SEND_MODE !== 'mock') throw new Error('simulate refuses to run unless WA_SEND_MODE=mock (it never calls Graph)');
if (flag('--live-model')) {
  if (env.LLM_MODE !== 'live' || env.LLM_LIVE_CONFIRM !== LLM_CONFIRM) throw new Error('--live-model needs LLM_MODE=live and LLM_LIVE_CONFIRM');
  console.warn('!!! --live-model: this run makes REAL paid model calls !!!');
} else if (env.LLM_MODE !== 'stub') {
  throw new Error('simulate refuses to run unless LLM_MODE=stub (or pass --live-model)');
}

if (code) steps.unshift({ text: code });
if (!steps.length) steps.push({ text: "what's pending?" });

log.level = process.env.LOG_LEVEL ?? 'warn';
const store = makeStore(env);
for (const p of env.allowedPhones) await store.createStudent(p, null);

const phase3 = steps.some((st) => 'text' in st && /^(sheets|research):/i.test(st.text));
const google = simGoogle(env, store);
let fakes: Awaited<ReturnType<typeof startPhase3Fakes>> | null = null;
if (phase3) {
  const student = (await store.findActiveStudentByPhone(phone)) ?? (code ? null : await store.createStudent(phone, null));
  if (student) fakes = await startPhase3Fakes({ store, studentId: student.id, google, sheetsScope: !flag('--no-sheets-scope'), appendTimeout: flag('--sheets-timeout'), searchEmpty: flag('--search-empty') });
}

// <DEMO_JOB_URL>: the job link in row 2 of the MOCK tracker (the demo path reads the row, then fetches that link)
if (fakes) for (const st of steps) if ('text' in st) st.text = st.text.replace('<DEMO_JOB_URL>', `${fakes.web.base}/zeta-sde-intern`);

console.log(`MOCK simulate | ${JSON.stringify(configSummary(env))}`);
if (fakes) console.log(`Phase 3 fakes: GOOGLE_SHEETS_BASE_URL=${fakes.sheetsBase} (fake Sheets API), search=${fakes.web.searchBase} (fake), pages=${fakes.web.base} (MOCK)${flag('--no-sheets-scope') ? ' | stored grant WITHOUT the Sheets scope' : ''}${flag('--sheets-timeout') ? ' | append timeout mode' : ''}`);
const r = await runSimulation({ env, store, log, phone, steps, replay: flag('--replay'), code, google, extras: fakes?.extras });
fakes?.stop();
console.log(`POST ${r.url}\n`);
for (const p of r.posts) console.log(`user ${phone}: ${JSON.stringify(p.text)}${p.replayed ? '  (replayed same wa_message_id)' : ''}  -> HTTP ${p.status}`);
console.log('\n--- replies (MockSender) ---');
if (!r.replies.length) console.log('(no replies)');
for (const s of r.replies) console.log(`saathi -> ${s.to} [${s.kind}]:\n${s.body}${s.buttons ? `\n  ${s.buttons.map((b) => `[${b.title}]`).join(' ')}` : ''}\n`);
if (store instanceof MemoryStore) {
  console.log('--- queue ---');
  for (const j of store.jobs) console.log(`job ${j.id} ${j.status} attempts=${j.attempts} payload=${JSON.stringify(j.payload) === '{}' ? "'{}' (scrubbed)" : 'kept'}`);
  for (const a of store.approvals) console.log(`approval ref ${a.payload_hash.slice(0, 6)} ${a.tool}/${a.action} status=${a.status}${a.edit_state ? ` edit=${a.edit_state}` : ''}${a.supersedes_id ? ` supersedes=${a.supersedes_id.slice(0, 8)}` : ''}`);
  for (const f of store.facts) console.log(`fact ${f.key}=${f.value} (${f.status})`);
  for (const sh of store.sheets) console.log(`remembered sheet '${sh.alias}' -> ${sh.title}`);
  if (fakes) for (const [n, row] of fakes.sheets.grid(DEMO_SHEET_ID, 'Tracker').entries()) console.log(`fake sheet row ${n + 1}: ${row.join(' | ')}`);
  console.log(`tasks=${store.tasks.length} audit_rows=${store.audit.length} outbox=${store.outbox.map((o) => o.status).join(',')}`);
}
