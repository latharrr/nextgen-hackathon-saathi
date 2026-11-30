import { describe, expect, it } from 'vitest';
import { LINES } from '../src/copy.js';
import { hashPhone } from '../src/redact.js';
import { harness, post, STRANGER, STUDENT, textPayload } from './helpers.js';

describe('outbox', () => {
  it('timeout -> unknown, no automatic resend', async () => {
    const h = await harness();
    h.sender.next.push({ kind: 'unknown', message: 'TimeoutError' });
    await post(h.http, textPayload(STUDENT, 'hello'));
    await h.drain();
    await h.drain();
    expect(h.store.outbox[0]!.status).toBe('unknown');
    expect(h.store.outbox[0]!.attempts).toBe(1);
    expect(h.store.audit.some((a) => a.error_code === 'send_unknown')).toBe(true);
  });
  it('131047 -> blocked_window, no resend', async () => {
    const h = await harness();
    h.sender.next.push({ kind: 'rejected', code: 131047, message: 'window', windowClosed: true });
    await post(h.http, textPayload(STUDENT, 'hello'));
    await h.drain();
    await h.drain();
    expect(h.store.outbox[0]).toMatchObject({ status: 'blocked_window', attempts: 1 });
  });
  it('131030 -> failed recipient_not_allowed, no resend', async () => {
    const h = await harness();
    h.sender.next.push({ kind: 'rejected', code: 131030, message: 'not allowed', windowClosed: false });
    await post(h.http, textPayload(STUDENT, 'hello'));
    await h.drain();
    await h.drain();
    expect(h.store.outbox[0]).toMatchObject({ status: 'failed', last_error: 'recipient_not_allowed', attempts: 1 });
  });
  it('sendTemplate works against the mock', async () => {
    const h = await harness();
    const r = await h.sender.sendTemplate(STUDENT, 'reminder', 'en', ['DBMS', 'Friday'], { outboxId: 'x' });
    expect(r.kind).toBe('sent');
    expect(h.sender.sent[0]).toMatchObject({ kind: 'template', template: 'reminder' });
  });
});

describe('signup and registration', () => {
  it('unknown number: invite at most once per day; body never stored', async () => {
    const h = await harness();
    for (const t of ['hey there', 'my roll no is 12345 and password hunter2', 'hello?']) await post(h.http, textPayload(STRANGER, t));
    await h.drain();
    expect(h.sender.sent.map((s) => s.body)).toEqual([LINES.invite]);
    expect(h.store.jobs.every((j) => JSON.stringify(j.payload) === '{}')).toBe(true);
    expect(h.store.messages.filter((m) => m.direction === 'in')).toHaveLength(0);
    const dump = JSON.stringify([h.store.audit, h.store.messages, h.store.jobs.map((j) => j.payload)]);
    expect(dump).not.toContain('hunter2');
    expect(dump).not.toContain(STRANGER);
    expect(h.stub.calls).toBe(0);
  });
  it('a valid code registers the sender, then normal replies', async () => {
    const h = await harness();
    await h.addCode('ABCD-EFGH-JK');
    await post(h.http, textPayload(STRANGER, 'abcd efgh jk'));
    await h.drain();
    expect(h.sender.sent.map((s) => s.body)).toEqual([LINES.welcome]);
    expect(await h.store.findActiveStudentByPhone(STRANGER)).not.toBeNull();
    expect(JSON.stringify(h.store.audit)).not.toMatch(/ABCD|abcd/);
    await post(h.http, textPayload(STRANGER, "what's pending?"));
    await h.drain();
    expect(h.sender.sent).toHaveLength(2);
    expect(h.sender.sent[1]!.body).toContain('list_tasks');
  });
  it('two concurrent redeems of one code: exactly one wins', async () => {
    const h = await harness();
    await h.addCode('ZZZZ2222YY');
    const { hashCode } = await import('../src/redact.js');
    const hh = hashCode(h.env.SIGNUP_CODE_PEPPER, 'zzzz-2222-yy');
    const r = await Promise.all([h.store.redeemSignupCode(hh), h.store.redeemSignupCode(hh)]);
    expect(r.filter(Boolean)).toHaveLength(1);
  });
  it('invalid code: one fixed line; 6th attempt not compared; counter keys are hashed', async () => {
    const h = await harness();
    await h.addCode('RMXQCDE99X');
    for (let i = 0; i < 5; i++) await post(h.http, textPayload(STRANGER, `WRNGCDE${i + 2}XY`));
    await h.drain();
    expect(h.sender.sent.map((s) => s.body)).toEqual([LINES.badCode]);
    let redeems = 0;
    const real = h.store.redeemSignupCode.bind(h.store);
    h.store.redeemSignupCode = async (x) => (redeems++, real(x));
    await post(h.http, textPayload(STRANGER, 'RMXQCDE99X')); // 6th attempt today, even the right code
    await h.drain();
    expect(redeems).toBe(0);
    expect(await h.store.findActiveStudentByPhone(STRANGER)).toBeNull();
    const keys = [...h.store.counters.keys()].filter((k) => k.includes('code_attempt') || k.includes('invite_notice'));
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) {
      expect(k).not.toContain(STRANGER);
      expect(k).toContain(hashPhone(h.env.PHONE_HASH_PEPPER, STRANGER));
    }
  });
  it('a registered number gets a normal reply', async () => {
    const h = await harness();
    await post(h.http, textPayload(STUDENT, 'what time is it'));
    await h.drain();
    expect(h.sender.sent[0]!.body).toContain('get_time');
  });
});
