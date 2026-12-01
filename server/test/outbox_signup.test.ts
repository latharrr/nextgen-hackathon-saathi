import { describe, expect, it } from 'vitest';
import { LINES, SIGNUP_LINES, WELCOME } from '../src/copy.js';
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
    expect(h.sender.sent.map((s) => s.body)).toEqual([...WELCOME]);
    expect(h.store.outbox.filter((o) => o.kind === 'signup').map((o) => o.chunk_index)).toEqual([0, 1, 2]);
    expect(await h.store.findActiveStudentByPhone(STRANGER)).not.toBeNull();
    expect(JSON.stringify(h.store.audit)).not.toMatch(/ABCD|abcd/);
    await post(h.http, textPayload(STRANGER, "what's pending?"));
    await h.drain();
    expect(h.sender.sent).toHaveLength(4);
    expect(h.sender.sent[3]!.body).toContain('list_tasks');
  });
  it('crash right after the atomic redeem: retry finishes signup; code used once, one student, one welcome, model never runs', async () => {
    const h = await harness();
    await h.addCode('KXQM-7HPN-RT');
    await post(h.http, textPayload(STRANGER, 'kxqm-7hpn-rt'));
    const real = h.store.enqueueOutbox.bind(h.store);
    h.store.enqueueOutbox = async () => { throw new Error('process died'); }; // crash between register and welcome
    await h.rt.worker.tick();
    h.store.enqueueOutbox = real;
    expect(h.store.students.filter((s) => s.wa_phone === STRANGER)).toHaveLength(1);
    expect([...h.store.codes.values()][0]!.used).toBe(1);
    expect(JSON.stringify(h.store.jobs[0]!.payload)).toBe('{}'); // code text scrubbed even on failure
    h.store.jobs[0]!.available_at = 0; // skip the retry backoff
    await h.drain();
    expect(h.store.jobs[0]!.status).toBe('done');
    expect(h.sender.sent.map((s) => s.body)).toEqual([...WELCOME]);
    expect([...h.store.codes.values()][0]!.used).toBe(1);
    expect(h.store.students.filter((s) => s.wa_phone === STRANGER)).toHaveLength(1);
    expect(h.store.messages.filter((m) => m.direction === 'in')).toHaveLength(0);
    expect(h.stub.calls).toBe(0);
    expect(h.store.audit.map((a) => a.result_summary)).toContain('registered_resumed');
  });
  it('register_with_code: an existing (even disabled) phone never burns a code; two phones racing one code -> one student', async () => {
    const h = await harness();
    const { hashCode } = await import('../src/redact.js');
    await h.addCode('ZZZZ3333YY');
    const hh = hashCode(h.env.SIGNUP_CODE_PEPPER, 'ZZZZ3333YY');
    const disabled = await h.store.createStudent('+919833333333', null);
    disabled.status = 'disabled';
    expect(await h.store.registerWithCode(hh, '+919833333333', null, 'w1')).toBeNull();
    expect([...h.store.codes.values()][0]!.used).toBe(0);
    const r = await Promise.all([h.store.registerWithCode(hh, '+919844444441', null, 'w2'), h.store.registerWithCode(hh, '+919844444442', null, 'w3')]);
    expect(r.filter(Boolean)).toHaveLength(1);
    expect([...h.store.codes.values()][0]!.used).toBe(1);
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
    let compares = 0;
    const real = h.store.registerWithCode.bind(h.store);
    h.store.registerWithCode = async (...a) => (compares++, real(...a));
    for (let i = 0; i < 5; i++) await post(h.http, textPayload(STRANGER, `WRNGCDE${i + 2}XY`));
    await h.drain();
    expect(h.sender.sent.map((s) => s.body)).toEqual([LINES.badCode]);
    expect(compares).toBe(5);
    await post(h.http, textPayload(STRANGER, 'RMXQCDE99X')); // 6th attempt today, even the right code
    await h.drain();
    expect(compares).toBe(5); // not compared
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

describe('welcome copy', () => {
  it('is the three fixed messages, no emojis, ending with the first-name question; all allowed as signup lines', () => {
    expect(WELCOME).toEqual([
      "Hey, I'm Saathi. I do the boring part of college so you don't have to.",
      "Deadlines, forms, emails to professors, 'wait, what's due this week'. Send me a photo of a notice or a screenshot and I'll read it. I'll nudge you before things are due.",
      "One rule: I never do anything without your tap. I show you a card, you hit Yes, then it happens. What's your first name, and what do you have due soon?",
    ]);
    expect(WELCOME.join('')).not.toMatch(/\p{Extended_Pictographic}/u);
    for (const w of WELCOME) expect(SIGNUP_LINES).toContain(w);
  });
});

describe('open signup (SIGNUP_CODE_REQUIRED=false)', () => {
  it('a stranger with no code is registered and gets the welcome; the model does not run on that message', async () => {
    const h = await harness({ env: { SIGNUP_CODE_REQUIRED: 'false' } });
    await post(h.http, textPayload(STRANGER, 'hi'));
    await h.drain();
    expect(await h.store.findActiveStudentByPhone(STRANGER)).not.toBeNull();
    expect(h.sender.sent.map((s) => s.body)).toEqual([...WELCOME]);
    expect(h.stub.calls).toBe(0);
    expect(h.store.audit.map((a) => a.result_summary)).toContain('registered');
  });
  it('the next message from that number runs normally', async () => {
    const h = await harness({ env: { SIGNUP_CODE_REQUIRED: 'false' } });
    await post(h.http, textPayload(STRANGER, 'hi'));
    await h.drain();
    await post(h.http, textPayload(STRANGER, 'what is due this week'));
    await h.drain();
    expect(h.stub.calls).toBeGreaterThan(0);
  });
  it('daily cap: over SIGNUP_OPEN_MAX_PER_DAY a new number gets only the invite line and is not registered', async () => {
    const h = await harness({ env: { SIGNUP_CODE_REQUIRED: 'false', SIGNUP_OPEN_MAX_PER_DAY: '1' } });
    await post(h.http, textPayload(STRANGER, 'hi'));
    await h.drain();
    await post(h.http, textPayload('+919822222222', 'hi'));
    await h.drain();
    expect(await h.store.findActiveStudentByPhone(STRANGER)).not.toBeNull();
    expect(await h.store.findActiveStudentByPhone('+919822222222')).toBeNull();
    expect(h.sender.sent.map((s) => s.body)).toContain(LINES.invite);
  });
  it('default (flag unset) still requires a code', async () => {
    const h = await harness();
    await post(h.http, textPayload(STRANGER, 'hi'));
    await h.drain();
    expect(await h.store.findActiveStudentByPhone(STRANGER)).toBeNull();
    expect(h.sender.sent.map((s) => s.body)).toEqual([LINES.invite]);
  });
});
