/**
 * Offline end-to-end run: signed Cloud API webhook POSTs -> queue -> worker -> outbox -> MockSender.
 *
 *   npm run simulate -- "+91XXXXXXXXXX" "what's pending?"
 *   npm run simulate -- "+91XXXXXXXXXX" --text "note: buy notebook" --text "what's pending?"
 *   npm run simulate -- "+91XXXXXXXXXX" "hello" --replay
 *   npm run simulate -- "+91YYYYYYYYYY" --code ABCD-EFGH-JK "what time is it"
 */
import { MemoryStore } from '../src/db/memory.js';
import { configSummary, loadEnv, LLM_CONFIRM, secretValues } from '../src/env.js';
import { loadDotEnv, makeStore } from '../src/index.js';
import { log } from '../src/log.js';
import { setLiteralSecrets } from '../src/redact.js';
import { runSimulation } from './sim-lib.js';

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const values = (name: string) => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1]!] : []));
const consumed = new Set<number>();
argv.forEach((a, i) => { if (a === '--text' || a === '--code') consumed.add(i).add(i + 1); if (a.startsWith('--')) consumed.add(i); });
const [phone, ...posTexts] = argv.filter((_, i) => !consumed.has(i));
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

const code = values('--code')[0];
const texts = [...(code ? [code] : []), ...posTexts, ...values('--text')];
if (!texts.length) texts.push("what's pending?");

log.level = process.env.LOG_LEVEL ?? 'warn';
const store = makeStore(env);
for (const p of env.allowedPhones) await store.createStudent(p, null);

console.log(`MOCK simulate | ${JSON.stringify(configSummary(env))}`);
const r = await runSimulation({ env, store, log, phone, texts, replay: flag('--replay'), code });
console.log(`POST ${r.url}\n`);
for (const p of r.posts) console.log(`user ${phone}: ${JSON.stringify(p.text)}${p.replayed ? '  (replayed same wa_message_id)' : ''}  -> HTTP ${p.status}`);
console.log('\n--- replies (MockSender) ---');
if (!r.replies.length) console.log('(no replies)');
for (const s of r.replies) console.log(`saathi -> ${s.to} [${s.kind}]:\n${s.body}\n`);
if (store instanceof MemoryStore) {
  console.log('--- queue ---');
  for (const j of store.jobs) console.log(`job ${j.id} ${j.status} attempts=${j.attempts} payload=${JSON.stringify(j.payload) === '{}' ? "'{}' (scrubbed)" : 'kept'}`);
  console.log(`tasks=${store.tasks.length} audit_rows=${store.audit.length} outbox=${store.outbox.map((o) => o.status).join(',')}`);
}
