/**
 * Offline end-to-end run: signed Cloud API webhook POSTs -> queue -> worker -> outbox -> MockSender.
 * Boots the server in-process (MockSender lives in memory, so it must share the process).
 *
 *   npm run simulate -- "+91XXXXXXXXXX" "what's pending?"
 *   npm run simulate -- "+91XXXXXXXXXX" --text "note: buy notebook" --text "what's pending?"
 *   npm run simulate -- "+91XXXXXXXXXX" "hello" --replay
 *   npm run simulate -- "+91YYYYYYYYYY" --code ABCD-EFGH-JK "what time is it"
 */
import { randomUUID } from 'node:crypto';
import { buildHttp, buildRuntime } from '../src/app.js';
import { MemoryStore } from '../src/db/memory.js';
import { configSummary, loadEnv, LLM_CONFIRM, secretValues } from '../src/env.js';
import { loadDotEnv, makeStore } from '../src/index.js';
import { log } from '../src/log.js';
import { hashCode, setLiteralSecrets } from '../src/redact.js';
import { MockSender } from '../src/whatsapp/send.js';
import { signBody } from '../src/whatsapp/signature.js';

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const values = (name: string) => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1]!] : []));
const consumed = new Set<number>();
argv.forEach((a, i) => { if (a === '--text' || a === '--code') consumed.add(i).add(i + 1); if (a.startsWith('--')) consumed.add(i); });
const positional = argv.filter((_, i) => !consumed.has(i));

const [phone, ...posTexts] = positional;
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
if (code && store instanceof MemoryStore) await store.insertSignupCodes([hashCode(env.SIGNUP_CODE_PEPPER, code)]);

const sender = new MockSender(false);
const http = buildHttp(env, store, log);
const rt = buildRuntime(env, store, log, { sender });
await http.listen({ port: 0, host: '127.0.0.1' });
const addr = http.server.address();
const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : env.PORT}/webhook`;
rt.worker.start(50);
rt.outbox.start(50);

console.log(`MOCK simulate | ${JSON.stringify(configSummary(env))}`);
console.log(`POST ${url}\n`);

const base = Math.floor(Date.now() / 1000);
for (const [i, text] of texts.entries()) {
  const id = `wamid.SIM.${randomUUID()}`;
  const payload = {
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA_SIM', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: '15550000000', phone_number_id: env.WA_PHONE_ID },
      contacts: [{ profile: { name: 'Sim Student' }, wa_id: phone.slice(1) }],
      messages: [{ from: phone.slice(1), id, timestamp: String(base + i), type: 'text', text: { body: text } }],
    } }] }],
  };
  const body = JSON.stringify(payload);
  for (let n = 0; n < (flag('--replay') ? 2 : 1); n++) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signBody(body, env.WA_APP_SECRET) }, body });
    console.log(`user ${phone}: ${JSON.stringify(text)}${n ? '  (replayed same wa_message_id)' : ''}  -> HTTP ${res.status}`);
  }
}

// Wait until the queue and outbox are idle.
const idle = () =>
  store instanceof MemoryStore
    ? store.jobs.every((j) => ['done', 'failed', 'dropped'].includes(j.status)) && store.outbox.every((o) => !['queued', 'sending'].includes(o.status))
    : false;
const deadline = Date.now() + (store instanceof MemoryStore ? 10_000 : 6_000);
while (!idle() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
await new Promise((r) => setTimeout(r, 200));

console.log('\n--- replies (MockSender) ---');
if (!sender.sent.length) console.log('(no replies)');
for (const s of sender.sent) console.log(`saathi -> ${s.to} [${s.kind}]:\n${s.body}\n`);
if (store instanceof MemoryStore) {
  console.log('--- queue ---');
  for (const j of store.jobs) console.log(`job ${j.id} ${j.status} attempts=${j.attempts} payload=${JSON.stringify(j.payload) === '{}' ? "'{}' (scrubbed)" : 'kept'}`);
  console.log(`tasks=${store.tasks.length} audit_rows=${store.audit.length} outbox=${store.outbox.map((o) => o.status).join(',')}`);
}
await rt.worker.stop(2000);
await rt.outbox.stop();
await http.close();
