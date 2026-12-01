import { describe, expect, it } from 'vitest';
import { renderCard } from '../src/approvals/card.js';
import { sentLine } from '../src/gmail/copy.js';
import { messageParts, splitLinks } from '../src/whatsapp/limits.js';
import { LiveSender } from '../src/whatsapp/send.js';
import { MemoryStore } from '../src/db/memory.js';
import { sendSetup } from './gmail_helpers.js';
import { harness, post, STUDENT, textPayload } from './helpers.js';

describe('one link per message', () => {
  it('text before a link stays with it; the link is alone on the last line; a second link is its own message', () => {
    expect(splitLinks('Sources:\nhttps://a.example/x\nhttps://b.example/y')).toEqual(['Sources:\nhttps://a.example/x', 'https://b.example/y']);
    expect(splitLinks('See the schedule at https://acme.example/slots and reply.')).toEqual(['See the schedule at\nhttps://acme.example/slots', 'and reply.']);
    expect(splitLinks('No links here.')).toEqual(['No links here.']);
    expect(splitLinks('https://only.example')).toEqual(['https://only.example']);
    // a link is never altered: a prefilled form link may end in the answer's own full stop
    expect(splitLinks('Open this:\nhttps://docs.google.com/forms/d/e/X/viewform?entry.1=I+like+users.')[0]).toBe('Open this:\nhttps://docs.google.com/forms/d/e/X/viewform?entry.1=I+like+users.');
    for (const p of messageParts(`${sentLine('hr@acme.example', 'S', 'https://mail.google.com/mail/u/0/#sent')}\nI'll check for a reply in 5 days.`)) expect((p.match(/https?:\/\//g) ?? []).length).toBeLessThanOrEqual(1);
  });
  it('the live sender asks for a preview only when the message has a link', async () => {
    const bodies: unknown[] = [];
    const store = new MemoryStore();
    await store.createStudent('+919800000001', null);
    const s = new LiveSender({ token: 't', phoneId: 'p', graphVersion: 'v26.0', timeoutMs: 1000, store, fetchImpl: (async (_u: string, i: RequestInit) => { bodies.push(JSON.parse(String(i.body))); return new Response(JSON.stringify({ messages: [{ id: 'wamid.x' }] }), { status: 200 }); }) as unknown as typeof fetch });
    await s.sendText('+919800000001', 'Open it:\nhttps://x.example', { outboxId: 'o1', kind: 'text' });
    await s.sendText('+919800000001', 'No link', { outboxId: 'o2', kind: 'text' });
    expect((bodies[0] as { text: { preview_url: boolean } }).text.preview_url).toBe(true);
    expect((bodies[1] as { text: { preview_url: boolean } }).text.preview_url).toBe(false);
  });
  it('a Gmail Sent reply arrives as text plus the Sent link on its last line; the send card is never split', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    const card = t.h.sender.sent.at(-1)!;
    expect(card.kind).toBe('interactive');
    expect(card.body).toBe(renderCard(t.newest()).body); // exactly as approved
    const before = t.h.sender.sent.length;
    await t.press('yes');
    const msgs = t.h.sender.sent.slice(before).map((m) => m.body);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.split('\n').at(-1)).toMatch(/^https:\/\/mail\.google\.com\/\S+#sent$/);
    expect(msgs[0]!.startsWith('Sent from your Gmail to hr@acme.example.')).toBe(true);
  });
  it('parts go strictly in order; a later part waits while an earlier one is retrying; a retried job resends only missing parts', async () => {
    const h = await harness();
    await post(h.http, textPayload(STUDENT, 'research: compare https://a.example/1 and https://b.example/2', { id: 'wamid.links.1' }));
    // the stub research path cannot reach those hosts in tests, so put a three-part reply straight on the outbox
    const job = h.store.jobs[0]!;
    const parts = messageParts('First https://a.example/1\nSecond https://b.example/2\nDone.');
    expect(parts).toEqual(['First\nhttps://a.example/1', 'Second\nhttps://b.example/2', 'Done.']);
    await h.store.enqueueOutbox(parts.map((body, i) => ({ student_id: h.student.id, job_id: 777001, chunk_index: i, to_phone: STUDENT, kind: 'text' as const, body })));
    h.sender.next.push({ kind: 'retryable', message: 'rate limited' }); // part 0 fails once
    while (await h.rt.outbox.tick()) { /* sends what is ready */ }
    const sentSoFar = h.sender.sent.filter((m) => parts.includes(m.body)).map((m) => m.body);
    expect(sentSoFar).toEqual([]); // part 0 is waiting for its retry, so parts 1 and 2 waited too
    const rows = h.store.outbox.filter((o) => o.job_id === 777001);
    for (const r of rows) (r as unknown as { available_at: number }).available_at = 0; // the retry delay passes
    while (await h.rt.outbox.tick()) { /* drain */ }
    expect(h.sender.sent.filter((m) => parts.includes(m.body)).map((m) => m.body)).toEqual(parts);
    // the job retried: the same parts are enqueued again and dropped, nothing is sent twice
    await h.store.enqueueOutbox(parts.map((body, i) => ({ student_id: h.student.id, job_id: 777001, chunk_index: i, to_phone: STUDENT, kind: 'text' as const, body })));
    while (await h.rt.outbox.tick()) { /* drain */ }
    expect(h.sender.sent.filter((m) => parts.includes(m.body))).toHaveLength(3);
    expect(job).toBeTruthy();
  });
  it('a retried job with only some parts sent sends just the missing ones', async () => {
    const h = await harness();
    const parts = messageParts('A https://a.example/1\nB https://b.example/2');
    await h.store.enqueueOutbox([{ student_id: h.student.id, job_id: 777002, chunk_index: 0, to_phone: STUDENT, kind: 'text', body: parts[0]! }]);
    while (await h.rt.outbox.tick()) { /* part 0 sent, then the job died */ }
    await h.store.enqueueOutbox(parts.map((body, i) => ({ student_id: h.student.id, job_id: 777002, chunk_index: i, to_phone: STUDENT, kind: 'text' as const, body })));
    while (await h.rt.outbox.tick()) { /* the retry */ }
    expect(h.sender.sent.map((m) => m.body)).toEqual(parts);
  });
});
