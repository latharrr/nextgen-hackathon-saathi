/** Shared by simulate.ts (CLI) and smoke.ts (Gate C). Boots the server in-process because MockSender keeps replies in memory. */
import { randomUUID } from 'node:crypto';
import { buildHttp, buildRuntime } from '../src/app.js';
import { MemoryStore } from '../src/db/memory.js';
import type { Store } from '../src/db/store.js';
import type { Env } from '../src/env.js';
import type { Log } from '../src/log.js';
import { hashCode } from '../src/redact.js';
import { MockSender } from '../src/whatsapp/send.js';
import { signBody } from '../src/whatsapp/signature.js';

export type SimOptions = {
  env: Env;
  store: Store;
  log: Log;
  phone: string;
  texts: string[];
  replay?: boolean; // send each message twice with the same wa_message_id
  register?: boolean; // pre-register the phone as a student
  code?: string; // seed this signup code (in-memory store only)
};
export type SimResult = {
  url: string;
  posts: { text: string; status: number; replayed: boolean }[];
  replies: { to: string; body: string; kind: string }[];
};

export async function runSimulation(o: SimOptions): Promise<SimResult> {
  const { env, store, log } = o;
  if (o.register) await store.createStudent(o.phone, null);
  if (o.code && store instanceof MemoryStore) await store.insertSignupCodes([hashCode(env.SIGNUP_CODE_PEPPER, o.code)]);

  const sender = new MockSender(false);
  const http = buildHttp(env, store, log);
  const rt = buildRuntime(env, store, log, { sender });
  await http.listen({ port: 0, host: '127.0.0.1' });
  const addr = http.server.address();
  const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/webhook`;
  rt.worker.start(50);
  rt.outbox.start(50);

  const posts: SimResult['posts'] = [];
  try {
    const base = Math.floor(Date.now() / 1000);
    for (const [i, text] of o.texts.entries()) {
      const body = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ id: 'WABA_SIM', changes: [{ field: 'messages', value: {
          messaging_product: 'whatsapp',
          metadata: { display_phone_number: '15550000000', phone_number_id: env.WA_PHONE_ID },
          contacts: [{ profile: { name: 'Sim Student' }, wa_id: o.phone.slice(1) }],
          messages: [{ from: o.phone.slice(1), id: `wamid.SIM.${randomUUID()}`, timestamp: String(base + i), type: 'text', text: { body: text } }],
        } }] }],
      });
      for (let n = 0; n < (o.replay ? 2 : 1); n++) {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signBody(body, env.WA_APP_SECRET) }, body });
        posts.push({ text, status: res.status, replayed: n > 0 });
      }
    }
    await waitIdle(store);
  } finally {
    await rt.worker.stop(2000);
    await rt.outbox.stop();
    await http.close();
  }
  return { url, posts, replies: sender.sent.map(({ to, body, kind }) => ({ to, body, kind })) };
}

async function waitIdle(store: Store) {
  const idle = () =>
    store instanceof MemoryStore &&
    store.jobs.every((j) => ['done', 'failed', 'dropped'].includes(j.status)) &&
    store.outbox.every((o) => !['queued', 'sending'].includes(o.status));
  const deadline = Date.now() + (store instanceof MemoryStore ? 10_000 : 6_000); // Supabase store: no cheap idle probe, fixed wait
  while (!idle() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));
}
