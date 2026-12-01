/** Shared by simulate.ts (CLI), smoke.ts (Gate C) and simulate-oauth.ts. Boots the server in-process because MockSender keeps replies in memory. */
import { randomBytes, randomUUID } from 'node:crypto';
import { buildHttp, buildRuntime, defaultTools, type Extras } from '../src/app.js';
import { buttonId } from '../src/approvals/card.js';
import { MemoryStore } from '../src/db/memory.js';
import type { Decision, Store } from '../src/db/store.js';
import type { Env } from '../src/env.js';
import type { Log } from '../src/log.js';
import type { GoogleDeps } from '../src/oauth/google.js';
import { hashCode } from '../src/redact.js';
import { MockSender } from '../src/whatsapp/send.js';
import { signBody } from '../src/whatsapp/signature.js';
import { fakeCommitWithCard } from './fake-tools.js';
import { FakeMedia, fakeVoice, PNG_1PX } from './fake-media.js';

export type Step = { text: string } | { media: 'image' | 'audio'; caption?: string; voiceText?: string } | { button: Decision; ref?: string } | { hook: string; run: (replies: { body: string }[]) => Promise<void> } | { advance: number } | { advanceFollowups: number };
export type SimOptions = {
  env: Env;
  store: Store;
  log: Log;
  phone: string;
  texts?: string[];
  steps?: Step[];
  replay?: boolean; // send each text twice with the same wa_message_id
  register?: boolean; // pre-register the phone as a student
  code?: string; // seed this signup code (in-memory store only)
  google?: GoogleDeps | null;
  extras?: Extras; // fake Sheets / fake web for the offline runs
  typing?: boolean; // record the read-receipt + typing call in MockSender (off by default, like production mock mode)
  reactions?: boolean; // record reactions in MockSender (off by default, like production mock mode)
};
export type SimResult = {
  url: string;
  posts: { text: string; status: number; replayed: boolean }[];
  replies: { to: string; body: string; kind: string; buttons?: { id: string; title: string }[] }[];
  typing: string[];
  reactions: { waMessageId: string; emoji: string }[];
};

/** Google for the simulator: links use PUBLIC_BASE_URL (or a fake one); any call to Google throws. */
export function simGoogle(env: Env, store: Store): GoogleDeps {
  return {
    db: store,
    fetchImpl: (async () => {
      throw new Error('the simulator never calls Google');
    }) as unknown as typeof fetch,
    cfg: {
      clientId: 'sim-client', clientSecret: 'sim-secret', redirectUri: 'https://saathi.example/api/oauth/google/callback', scopes: ['openid', 'email', 'profile'],
      key: randomBytes(32), publicBaseUrl: (env.PUBLIC_BASE_URL ?? 'https://saathi.example').replace(/\/$/, ''), connectTtlMinutes: env.CONNECT_LINK_TTL_MINUTES, connectLinksPerDay: env.CONNECT_LINKS_PER_DAY, gmailSend: env.GMAIL_SEND_ENABLED,
    },
  };
}

export async function startSim(o: { env: Env; store: Store; log: Log; google?: GoogleDeps | null; port?: number; extras?: Extras; typing?: boolean; reactions?: boolean }) {
  const { env, store, log } = o;
  const google = o.google !== undefined ? o.google : simGoogle(env, store);
  const sender = new MockSender(false);
  const http = buildHttp(env, store, log, google);
  // the simulator's clock: real time plus whatever --advance added (reminder tools and the scheduler use it)
  let offsetMs = 0;
  const clock = () => new Date(Date.now() + offsetMs);
  const media = new FakeMedia(); // MOCK WhatsApp media: graph.facebook.com and lookaside.fbsbx.com are never reached
  const rt = buildRuntime(env, store, log, { sender, google, tools: [...defaultTools(env, google, { ...o.extras, clock }), fakeCommitWithCard], typing: o.typing, reactions: o.reactions, clock, mediaFetch: media.fetch, gmail: o.extras?.gmail });
  await http.listen({ port: o.port ?? 0, host: '127.0.0.1' });
  const addr = http.server.address();
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  rt.worker.start(50);
  rt.outbox.start(50);
  let tick = Math.floor(Date.now() / 1000);

  const postMessage = async (phone: string, message: Record<string, unknown>, replays = 1) => {
    // WhatsApp timestamps have 1 s resolution and are never in the future: wait for the next second so history
    // (ordered by time) puts this message after the replies to the previous one
    tick = Math.max(tick + 1, Math.ceil(Date.now() / 1000));
    while (Date.now() < tick * 1000) await new Promise((r) => setTimeout(r, 20));
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: 'WABA_SIM', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: '15550000000', phone_number_id: env.WA_PHONE_ID },
        contacts: [{ profile: { name: 'Sim Student' }, wa_id: phone.slice(1) }],
        messages: [{ from: phone.slice(1), id: `wamid.SIM.${randomUUID()}`, timestamp: String(tick), ...message }],
      } }] }],
    });
    const statuses: number[] = [];
    for (let n = 0; n < replays; n++) {
      const res = await fetch(`${base}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signBody(body, env.WA_APP_SECRET) }, body });
      statuses.push(res.status);
    }
    return statuses;
  };

  return {
    base,
    sender,
    google,
    sendText: (phone: string, text: string, replays = 1) => postMessage(phone, { type: 'text', text: { body: text } }, replays),
    /** A MOCK image (a 1x1 PNG) or a MOCK voice note (Ogg header + the fake STT payload). */
    sendMedia(phone: string, kind: 'image' | 'audio', o2: { caption?: string; voiceText?: string }) {
      const id = `MOCKMEDIA${randomUUID().replace(/-/g, '')}`;
      if (kind === 'image') {
        media.add(id, { bytes: PNG_1PX, mime: 'image/png' });
        return postMessage(phone, { type: 'image', image: { id, mime_type: 'image/png', sha256: 'mock', ...(o2.caption ? { caption: o2.caption } : {}) } });
      }
      media.add(id, { bytes: fakeVoice(o2.voiceText ?? '', 'hi-IN', 6), mime: 'audio/ogg; codecs=opus' });
      return postMessage(phone, { type: 'audio', audio: { id, mime_type: 'audio/ogg; codecs=opus', voice: true } });
    },
    /** Presses a button on the card whose ref (first hex chars of the hash) matches, or the newest card. In-memory store only. */
    async pressButton(phone: string, choice: Decision, ref?: string) {
      if (!(store instanceof MemoryStore)) throw new Error('--button needs the in-memory store');
      const student = await store.findActiveStudentByPhone(phone);
      const cards = store.approvals.filter((a) => a.student_id === student?.id && (!ref || a.payload_hash.startsWith(ref)));
      const a = cards[cards.length - 1];
      if (!a) throw new Error(`no card${ref ? ` with ref ${ref}` : ''} for ${phone}`);
      const statuses = await postMessage(phone, {
        type: 'interactive',
        interactive: { type: 'button_reply', button_reply: { id: buttonId(a, choice), title: choice === 'yes' ? 'Yes' : choice === 'no' ? 'No' : 'Edit' } },
        context: { from: '15550000000', id: a.card_wa_message_id ?? 'wamid.UNKNOWN' },
      });
      return { statuses, ref: a.payload_hash.slice(0, 6) };
    },
    idle: () => waitIdle(store),
    /** Move the clock forward and run one scheduler tick (the outbox loop then sends what it queued). */
    async advance(minutes: number) {
      offsetMs += minutes * 60_000;
      return rt.scheduler.tick();
    },
    /** Move the clock forward and run one follow-up scheduler tick. */
    async advanceFollowups(minutes: number) {
      offsetMs += minutes * 60_000;
      return rt.followups.tick();
    },
    async stop() {
      await rt.worker.stop(2000);
      await rt.outbox.stop();
      await http.close();
    },
  };
}

export async function runSimulation(o: SimOptions): Promise<SimResult> {
  const { env, store } = o;
  if (o.register) await store.createStudent(o.phone, null);
  if (o.code && store instanceof MemoryStore) await store.insertSignupCodes([hashCode(env.SIGNUP_CODE_PEPPER, o.code)]);
  const sim = await startSim(o);
  const posts: SimResult['posts'] = [];
  const steps: Step[] = o.steps ?? (o.texts ?? []).map((text) => ({ text }));
  try {
    for (const step of steps) {
      if ('advanceFollowups' in step) {
        const proposed = await sim.advanceFollowups(step.advanceFollowups);
        await sim.idle();
        posts.push({ text: `[clock +${step.advanceFollowups} min, follow-up scheduler tick: ${proposed} proposal(s) queued]`, status: 0, replayed: false });
        continue;
      }
      if ('advance' in step) {
        const queued = await sim.advance(step.advance);
        await sim.idle();
        posts.push({ text: `[clock +${step.advance} min, scheduler tick: ${queued} reminder send(s) queued]`, status: 0, replayed: false });
        continue;
      }
      if ('hook' in step) {
        await step.run(sim.sender.sent);
        posts.push({ text: `[${step.hook}]`, status: 0, replayed: false });
        continue;
      }
      if ('media' in step) {
        const st = await sim.sendMedia(o.phone, step.media, step);
        posts.push({ text: step.media === 'image' ? `[MOCK image${step.caption ? `, caption ${JSON.stringify(step.caption)}` : ''}]` : `[MOCK voice note saying ${JSON.stringify(step.voiceText)}]`, status: st[0]!, replayed: false });
      } else if ('text' in step) {
        const st = await sim.sendText(o.phone, step.text, o.replay ? 2 : 1);
        st.forEach((status, n) => posts.push({ text: step.text, status, replayed: n > 0 }));
      } else {
        const { statuses, ref } = await sim.pressButton(o.phone, step.button, step.ref);
        posts.push({ text: `[button ${step.button} on card ${ref}]`, status: statuses[0]!, replayed: false });
      }
      await sim.idle(); // cards must exist before the next button press
    }
  } finally {
    await sim.stop();
  }
  return { url: `${sim.base}/webhook`, posts, replies: sim.sender.sent.map(({ to, body, kind, buttons }) => ({ to, body, kind, buttons })), typing: sim.sender.typing, reactions: sim.sender.reactions };
}

async function waitIdle(store: Store) {
  const idle = () =>
    store instanceof MemoryStore &&
    store.jobs.every((j) => ['done', 'failed', 'dropped'].includes(j.status)) &&
    store.outbox.every((o) => !['queued', 'sending'].includes(o.status));
  const deadline = Date.now() + (store instanceof MemoryStore ? 10_000 : 6_000); // Supabase store: no cheap idle probe, fixed wait
  while (!idle() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 150));
}
