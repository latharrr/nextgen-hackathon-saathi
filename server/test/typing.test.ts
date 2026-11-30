import { pino } from 'pino';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { typingEnabled } from '../src/app.js';
import { MemoryStore } from '../src/db/memory.js';
import { LiveSender, MockSender } from '../src/whatsapp/send.js';
import { harness, post, STRANGER, STUDENT, testEnv, textPayload } from './helpers.js';

const TOKEN = 'EAAtypingTestTokenValue1234567890';
const live = (fetchImpl: typeof fetch) => new LiveSender({ token: TOKEN, phoneId: 'PHONE_ID_1', graphVersion: 'v26.0', timeoutMs: 1000, typingTimeoutMs: 200, store: new MemoryStore(), fetchImpl });

describe('read receipt + typing indicator: the Cloud API call', () => {
  it('one POST with the documented URL, headers and body', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const s = live((async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response('{"success":true}', { status: 200 });
    }) as unknown as typeof fetch);
    expect(await s.markReadAndTyping('wamid.ABC')).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('https://graph.facebook.com/v26.0/PHONE_ID_1/messages');
    expect(seen[0]!.init.method).toBe('POST');
    expect(seen[0]!.init.headers).toEqual({ authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' });
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ messaging_product: 'whatsapp', status: 'read', message_id: 'wamid.ABC', typing_indicator: { type: 'text' } });
  });
  it('rejections, 4xx and 5xx come back as a code (no token, no body), never a throw', async () => {
    const reject = live((async () => { throw new TypeError(`fetch failed ${TOKEN}`); }) as unknown as typeof fetch);
    expect(await reject.markReadAndTyping('wamid.X')).toEqual({ ok: false, code: 'network' });
    const bad = live((async () => new Response(JSON.stringify({ error: { code: 131009, message: `bad ${TOKEN}` } }), { status: 400 })) as unknown as typeof fetch);
    expect(await bad.markReadAndTyping('wamid.X')).toEqual({ ok: false, code: 'http_400_graph_131009' });
    const down = live((async () => new Response('oops', { status: 503 })) as unknown as typeof fetch);
    expect(await down.markReadAndTyping('wamid.X')).toEqual({ ok: false, code: 'http_503' });
    const hang = live(((_u: string, init: RequestInit) => new Promise((_, rej) => init.signal!.addEventListener('abort', () => rej(new DOMException('t', 'TimeoutError'))))) as unknown as typeof fetch);
    expect(await hang.markReadAndTyping('wamid.X')).toEqual({ ok: false, code: 'timeout' });
  });
  it('only for live sends, outside tests, while WA_TYPING_INDICATOR is on', () => {
    expect(typingEnabled({ WA_SEND_MODE: 'live', NODE_ENV: 'production', WA_TYPING_INDICATOR: true })).toBe(true);
    expect(typingEnabled({ WA_SEND_MODE: 'mock', NODE_ENV: 'production', WA_TYPING_INDICATOR: true })).toBe(false);
    expect(typingEnabled({ WA_SEND_MODE: 'live', NODE_ENV: 'test', WA_TYPING_INDICATOR: true })).toBe(false);
    expect(typingEnabled({ WA_SEND_MODE: 'live', NODE_ENV: 'production', WA_TYPING_INDICATOR: false })).toBe(false);
    expect(testEnv().WA_TYPING_INDICATOR).toBe(true);
    expect(testEnv({ WA_TYPING_INDICATOR: 'false' }).WA_TYPING_INDICATOR).toBe(false);
  });
  it('the harness default (test mode) never sends it', async () => {
    const h = await harness();
    await post(h.http, textPayload(STUDENT, 'hello'));
    await h.drain();
    expect(h.sender.typing).toEqual([]);
    expect(h.sender.sent).toHaveLength(1);
  });
});

describe('read receipt + typing indicator: when the worker sends it', () => {
  it('a registered student text gets it once, before the reply', async () => {
    const h = await harness({ typing: true });
    await post(h.http, textPayload(STUDENT, 'hello', { id: 'wamid.HELLO' }));
    await h.drain();
    expect(h.sender.typing).toEqual(['wamid.HELLO']);
    expect(h.sender.sent).toHaveLength(1);
  });
  it('a retried job does not send it again', async () => {
    const h = await harness({ typing: true });
    let n = 0;
    const real = h.store.saveTurnState.bind(h.store);
    h.store.saveTurnState = async (...a) => (n++ === 0 ? Promise.reject(new Error('db blip')) : real(...a));
    await post(h.http, textPayload(STUDENT, 'hello', { id: 'wamid.RETRY' }));
    await h.drain();
    expect(h.store.jobs[0]!.status).toBe('queued');
    h.store.jobs[0]!.available_at = 0;
    await h.drain();
    expect(h.store.jobs[0]!.status).toBe('done');
    expect(h.sender.typing).toEqual(['wamid.RETRY']);
  });
  it('not for unregistered numbers, signup codes, stale messages, reactions or capped jobs', async () => {
    const h = await harness({ typing: true, env: { STUDENT_DAILY_TURN_CAP: '1' } });
    await h.addCode('ABCDEFGHJK');
    await post(h.http, textPayload(STRANGER, 'hi there'));
    await post(h.http, textPayload('+919822222222', 'ABCDEFGHJK'));
    await post(h.http, textPayload(STUDENT, 'old one', { id: 'wamid.STALE', ts: Math.floor(Date.now() / 1000) - 7 * 3600 }));
    const reaction = textPayload(STUDENT, 'x', { id: 'wamid.REACT' });
    const m = reaction.entry[0]!.changes[0]!.value.messages[0]! as Record<string, unknown>;
    delete m.text;
    m.type = 'reaction';
    m.reaction = { message_id: 'wamid.OUT', emoji: '👍' };
    await post(h.http, reaction);
    await post(h.http, textPayload(STUDENT, 'first', { id: 'wamid.OK' }));
    await post(h.http, textPayload(STUDENT, 'second, over the cap', { id: 'wamid.CAPPED' }));
    await h.drain();
    expect(h.sender.typing).toEqual(['wamid.OK']);
  });
  it('a status webhook is not a job and gets nothing', async () => {
    const h = await harness({ typing: true });
    const body = { object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '1', phone_number_id: 'PHONE_ID_1' }, statuses: [{ id: 'wamid.S', status: 'read', timestamp: '1', recipient_id: '919800000001' }] } }] }] };
    await post(h.http, body);
    await h.drain();
    expect(h.store.jobs).toHaveLength(0);
    expect(h.sender.typing).toEqual([]);
  });
  it('a failing or hanging call never fails or delays the job, and only the code is logged', async () => {
    const lines: string[] = [];
    const log = pino({ level: 'warn' }, new Writable({ write(c, _e, cb) { lines.push(String(c)); cb(); } }));
    for (const behaviour of ['reject', 'error', 'hang'] as const) {
      const sender = new MockSender(false);
      sender.markReadAndTyping = async () => {
        if (behaviour === 'reject') throw new TypeError(`boom ${TOKEN}`);
        if (behaviour === 'error') return { ok: false, code: 'http_401_graph_190' };
        return new Promise(() => {}); // never answers
      };
      const h = await harness({ typing: true, sender });
      (h.rt.worker as unknown as { log: typeof log }).log = log;
      await post(h.http, textPayload(STUDENT, 'hello'));
      const t0 = Date.now();
      await h.drain();
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(h.store.jobs[0]!.status).toBe('done');
      expect(h.sender.sent).toHaveLength(1);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(lines.join('')).toContain('http_401_graph_190');
    expect(lines.join('')).toContain('TypeError');
    expect(lines.join('')).not.toContain(TOKEN);
  });
});
