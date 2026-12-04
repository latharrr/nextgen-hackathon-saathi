import type { ExtractFn } from '../src/lpulive/deadlines.js';
import type { LpuKit } from '../src/app.js';
import { pino } from 'pino';
import { buildHttp, buildRuntime, defaultTools, type Extras } from '../src/app.js';
import type { GoogleDeps } from '../src/oauth/google.js';
import { fakeCommitWithCard } from '../scripts/fake-tools.js';
import { StubProvider } from '../src/agent/providers/stub.js';
import type { Provider } from '../src/agent/types.js';
import { MemoryStore } from '../src/db/memory.js';
import { loadEnv } from '../src/env.js';
import { hashCode } from '../src/redact.js';
import type { Tool } from '../src/tools/registry.js';
import { signBody } from '../src/whatsapp/signature.js';
import { MockSender } from '../src/whatsapp/send.js';
import type { WebSender } from '../src/web/sender.js';

export const SECRET = 'test-app-secret-123';
export const PHONE_ID = 'PHONE_ID_1';
export const STUDENT = '+919800000001';
export const OTHER = '+919800000002';
export const STRANGER = '+919811111111';

export const baseEnv = {
  NODE_ENV: 'test',
  WA_PHONE_ID: PHONE_ID,
  WA_VERIFY_TOKEN: 'verify-token-123',
  WA_APP_SECRET: SECRET,
  SIGNUP_CODE_PEPPER: 'c'.repeat(32),
  PHONE_HASH_PEPPER: 'p'.repeat(32),
};
export const testEnv = (over: Record<string, string> = {}) => loadEnv({ ...baseEnv, ...over });
export const silent = pino({ level: 'silent' });

export async function harness(o: { tools?: Tool[]; provider?: Provider; env?: Record<string, string>; google?: (s: MemoryStore) => GoogleDeps; extras?: (s: MemoryStore, g: GoogleDeps | null) => Extras; typing?: boolean; reactions?: boolean; sender?: MockSender; clock?: () => Date; mediaFetch?: typeof fetch; lpu?: (s: MemoryStore) => LpuKit; extract?: ExtractFn; web?: WebSender; loginFetch?: typeof fetch } = {}) {
  const env = testEnv(o.env);
  const store = new MemoryStore();
  const sender = o.sender ?? new MockSender(false);
  const stub = (o.provider ?? new StubProvider()) as StubProvider;
  const google = o.google ? o.google(store) : null;
  const lpu = o.lpu?.(store) ?? null;
  const extras = { ...o.extras?.(store, google), ...(lpu ? { lpu } : {}), ...(o.extract ? { extract: o.extract } : {}) };
  const rt = buildRuntime(env, store, silent, { sender, providers: { primary: stub, fallback: null }, tools: o.tools ?? [...defaultTools(env, google, { ...extras, ...(o.clock ? { clock: o.clock } : {}) }), fakeCommitWithCard], google, typing: o.typing, reactions: o.reactions, clock: o.clock, mediaFetch: o.mediaFetch, gmail: extras?.gmail, lpu, web: o.web });
  const http = buildHttp(env, store, silent, google, lpu, o.web ?? null, o.loginFetch);
  await http.ready();
  const student = await store.createStudent(STUDENT, 'Asha');
  const drain = async () => {
    while (await rt.worker.tick()) { /* jobs */ }
    while (await rt.outbox.tick()) { /* sends */ }
  };
  const addCode = (code: string) => store.insertSignupCodes([hashCode(env.SIGNUP_CODE_PEPPER, code)]);
  return { env, store, sender, stub, rt, http, student, drain, addCode };
}

let n = 0;
export function textPayload(from: string, text: string, o: { id?: string; ts?: number; phoneId?: string } = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp',
      metadata: { display_phone_number: '15550000000', phone_number_id: o.phoneId ?? PHONE_ID },
      contacts: [{ profile: { name: 'Test User' }, wa_id: from.slice(1) }],
      messages: [{ from: from.slice(1), id: o.id ?? `wamid.T${++n}.${Date.now()}`, timestamp: String(o.ts ?? Math.floor(Date.now() / 1000) + n), type: 'text', text: { body: text } }],
    } }] }],
  };
}

export function post(http: Awaited<ReturnType<typeof harness>>['http'], payload: unknown, raw?: string, sig?: string) {
  const body = raw ?? JSON.stringify(payload);
  return http.inject({ method: 'POST', url: '/webhook', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig ?? signBody(body, SECRET) }, payload: body });
}

export function mediaPayload(from: string, type: 'image' | 'audio' | 'sticker' | 'video', media: Record<string, unknown>, o: { id?: string } = {}) {
  const p = textPayload(from, 'x', o);
  const m = p.entry[0]!.changes[0]!.value.messages[0]! as Record<string, unknown>;
  delete m.text;
  m.type = type;
  m[type] = media;
  return p;
}

export function buttonPayload(from: string, buttonId: string, o: { id?: string; contextId?: string; ts?: number; title?: string } = {}) {
  const p = textPayload(from, 'x', o);
  const m = p.entry[0]!.changes[0]!.value.messages[0]! as Record<string, unknown>;
  delete m.text;
  m.type = 'interactive';
  m.interactive = { type: 'button_reply', button_reply: { id: buttonId, title: o.title ?? 'Yes' } };
  m.context = { from: '15550000000', id: o.contextId ?? 'wamid.CARD' };
  return p;
}

/**
 * What the student saw for one action: a card if one came last, otherwise the text parts after the last card joined in
 * order. A link now travels as its own message (splitLinks), so one reply can be several messages.
 */
export function replyAfter<T extends { body: string; kind: string }>(sent: T[], before: number): T {
  const msgs = sent.slice(before);
  const last = msgs[msgs.length - 1]!;
  if (!last || last.kind === 'interactive') return last;
  let i = msgs.length - 1;
  while (i > 0 && msgs[i - 1]!.kind !== 'interactive') i--;
  return { ...last, body: msgs.slice(i).map((m) => m.body).join('\n') };
}
