import { describe, expect, it } from 'vitest';
import { LINES } from '../src/copy.js';
import { PROPOSAL_PREFIX } from '../src/gmail/copy.js';
import { MEDIA_LINES } from '../src/media/copy.js';
import { casualEmoji } from '../src/queue/worker.js';
import { MemoryStore } from '../src/db/memory.js';
import { LiveSender } from '../src/whatsapp/send.js';
import { sendSetup } from './gmail_helpers.js';
import { harness, post, STUDENT, textPayload } from './helpers.js';

let n = 0;
async function setup(o: { reactions?: boolean } = {}) {
  const h = await harness({ reactions: o.reactions ?? true });
  const say = async (text: string) => {
    const id = `wamid.re.${n++}`;
    await post(h.http, textPayload(STUDENT, text, { id }));
    await h.drain();
    return id;
  };
  const on = (id: string) => h.sender.reactions.filter((r) => r.waMessageId === id).map((r) => r.emoji);
  /** Saathi's last message was this (a question, a review, a proposal ...). */
  const lastOut = (body: string) => h.store.insertMessage({ student_id: h.student.id, direction: 'out', wa_message_id: `wamid.out.${n++}`, kind: 'text', body });
  return { h, say, on, lastOut };
}

describe('reactions', () => {
  it('the casual emoji comes from a fixed table, at most one', () => {
    expect(casualEmoji('haha that is funny')).toBe('😄');
    expect(casualEmoji('hello there')).toBe('🙌');
    expect(casualEmoji('you are awesome')).toBe('❤️');
    expect(casualEmoji('pls help me later')).toBe('🙏');
    expect(casualEmoji('nice')).toBe('👍');
    expect(casualEmoji('what is due this week')).toBeNull();
    for (const e of ['😄', '❤️', '🙌', '🙏', '👍']) expect(['👍', '😄', '🙌', '❤️', '🙏']).toContain(e);
  });
  it('a tool task: 👀 when it starts, ✅ when it finishes with proof', async () => {
    const t = await setup();
    const id = await t.say('note: buy a notebook');
    expect(t.on(id)).toEqual(['👀', '✅']);
  });
  it('a failed tool task: 👀 then removed, and the reply is still the plain text', async () => {
    const t = await setup();
    const id = await t.say('sheets: read tracker'); // Google is not configured in this harness: the tool fails
    expect(t.on(id)).toEqual(['👀', '']);
    expect(t.h.sender.sent.at(-1)!.body).toBeTruthy();
  });
  it('a card waiting for Yes: 👀 then removed (nothing is done yet)', async () => {
    const t = await setup();
    const id = await t.say('request: email the TPO');
    expect(t.on(id)).toEqual(['👀', '']);
  });
  it('casual chat: one emoji from the table', async () => {
    const t = await setup();
    expect(t.on(await t.say('hello there'))).toEqual(['🙌']);
    expect(t.on(await t.say('how does this work'))).toEqual([]);
  });
  it('"ok", "okay", "thanks", "thank you", "ty", "👍" with nothing pending: 👍 only, no text, no model call', async () => {
    const t = await setup();
    for (const text of ['ok', 'okay', 'thanks', 'thank you', 'ty', '👍', 'Thanks!']) {
      const calls = t.h.stub.calls;
      const sent = t.h.sender.sent.length;
      const id = await t.say(text);
      expect(t.on(id), text).toEqual(['👍']);
      expect(t.h.sender.sent.length, text).toBe(sent);
      expect(t.h.stub.calls, text).toBe(calls);
    }
  });
  it('anything pending: "ok" / "thanks" goes down its normal path, no 👍', async () => {
    const cases: [string, (t: Awaited<ReturnType<typeof setup>>) => Promise<unknown>][] = [
      ['an open card', (t) => t.say('request: email the TPO')],
      ['a form review', (t) => t.lastOut(`${LINES.formReviewHeader}\nFull name: Asha Rao\n${LINES.formReviewAsk}`)],
      ['a voice transcript', (t) => t.lastOut(`I heard: "email the TPO"\n\n${MEDIA_LINES.voiceConfirm}`)],
      ['a follow-up proposal', (t) => t.lastOut(`${PROPOSAL_PREFIX}hr@acme.example to "Data intern" (sent Tue, 1 Dec 2026). Want me to draft a follow-up? Reply yes or no.`)],
      ['a reminder question', (t) => t.lastOut("I'm not sure of the date for Acme form. What exact date and time should I use?")],
      ['an open deadline offer', (t) => t.h.store.saveDeadlineScan(t.h.student.id, [{ title: 'Acme form', due_at: new Date(Date.now() + 86_400_000).toISOString(), row: 3, flags: [], source_ref: 'r3' }], new Date(Date.now() + 30 * 60_000).toISOString())],
      ['an Edit in progress', async (t) => { await t.say('request: email the TPO'); const a = t.h.store.approvals.at(-1)!; const { buttonId } = await import('../src/approvals/card.js'); const { buttonPayload } = await import('./helpers.js'); await post(t.h.http, buttonPayload(STUDENT, buttonId(a, 'edit'), { id: `wamid.re.e${n++}` })); await t.h.drain(); }],
    ];
    for (const [label, arrange] of cases) {
      const t = await setup();
      await arrange(t);
      const sent = t.h.sender.sent.length;
      const calls = t.h.stub.calls;
      const id = await t.say('ok');
      expect(t.on(id), label).not.toContain('👍');
      expect(t.h.sender.sent.length > sent || t.h.stub.calls > calls || t.h.store.approvals.some((a) => a.edit_state === 'captured'), label).toBe(true);
    }
  });
  it('an open email send card: "thanks" goes down the normal path, no 👍, and nothing is sent', async () => {
    const t = await sendSetup({ reactions: true });
    await t.say('send email row 3');
    const before = t.h.sender.reactions.length;
    await t.say('thanks');
    expect(t.h.sender.reactions.slice(before).map((r) => r.emoji)).not.toContain('👍');
    expect(t.gmail.sendCalls()).toBe(0);
    expect(t.h.store.approvals.at(-1)!.status).toBe('pending');
  });
  it('a failing or hanging reaction never blocks or changes the reply', async () => {
    for (const mode of ['throws', 'hangs', 'refused'] as const) {
      const t = await setup();
      t.h.sender.react = mode === 'throws' ? async () => { throw new Error('graph down'); } : mode === 'hangs' ? () => new Promise(() => {}) : async () => ({ ok: false, code: 'http_400' });
      await t.say('note: buy a notebook');
      expect(t.h.sender.sent.at(-1)!.body, mode).toMatch(/note|Saved|MOCK/i);
    }
  });
  it('off in mock mode and tests unless turned on; the live call is a reaction message to an active student only', async () => {
    const off = await setup({ reactions: false });
    await off.say('note: buy a notebook');
    await off.say('thanks');
    expect(off.h.sender.reactions).toEqual([]);
    const bodies: unknown[] = [];
    const store = new MemoryStore();
    await store.createStudent('+919800000001', null);
    const s = new LiveSender({ token: 't', phoneId: 'p', graphVersion: 'v26.0', timeoutMs: 1000, store, fetchImpl: (async (_u: string, i: RequestInit) => { bodies.push(JSON.parse(String(i.body))); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch });
    expect(await s.react('+919800000001', 'wamid.A', '✅')).toEqual({ ok: true });
    expect(bodies[0]).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '919800000001', type: 'reaction', reaction: { message_id: 'wamid.A', emoji: '✅' } });
    expect(await s.react('+919811111111', 'wamid.B', '👍')).toEqual({ ok: false, code: 'recipient_refused' });
    expect(bodies).toHaveLength(1);
  });
});
