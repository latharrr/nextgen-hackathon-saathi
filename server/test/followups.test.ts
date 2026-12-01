import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderCard } from '../src/approvals/card.js';
import { followupProposalLine, followupScheduledLine, PROPOSAL_PREFIX, SLINES, sentLine } from '../src/gmail/copy.js';
import { FollowupScheduler } from '../src/gmail/followups.js';
import { GMAIL_READONLY } from '../src/oauth/google.js';
import type { GmailDeps } from '../src/gmail/client.js';
import { parseQuiet } from '../src/reminders/schedule.js';
import { istParts } from '../src/reminders/parseDates.js';
import { FakeGmail, parseRaw } from '../scripts/fake-gmail.js';
import { ALL_SCOPES, SENT, sendSetup } from './gmail_helpers.js';
import { post, replyAfter, silent, STUDENT, textPayload } from './helpers.js';

async function fuSetup(o: { env?: Record<string, string>; scopes?: string[] } = {}) {
  let offset = 0;
  const clock = () => new Date(Date.now() + offset);
  const gmail = new FakeGmail();
  const t = await sendSetup({ gmail, clock, scopes: o.scopes ?? [...ALL_SCOPES, GMAIL_READONLY], env: { GMAIL_INBOX_ENABLED: 'true', FOLLOWUPS_ENABLED: 'true', FOLLOWUP_DAYS_TEST_MINUTES: '5', ...o.env } });
  const advance = async (minutes: number) => {
    offset += minutes * 60_000;
    const n = await t.h.rt.followups.tick();
    await t.h.drain();
    return n;
  };
  let k = 0;
  /** A student message stamped with the test clock (so the 24-hour window follows the clock). */
  const sayNow = async (text: string) => {
    const before = t.h.sender.sent.length;
    await post(t.h.http, textPayload(STUDENT, text, { id: `wamid.fu.${k++}`, ts: Math.floor(clock().getTime() / 1000) }));
    await t.h.drain();
    return replyAfter(t.h.sender.sent, before);
  };
  const sendOne = async () => {
    await sayNow('send email row 3');
    return t.press('yes');
  };
  const proposals = () => t.h.sender.sent.filter((m) => m.body.startsWith(PROPOSAL_PREFIX));
  const bump = (minutes: number) => void (offset += minutes * 60_000);
  return { ...t, clock, advance, bump, sayNow, sendOne, proposals };
}

describe('follow-up proposals', () => {
  it('a sent email schedules exactly one follow-up and the Sent line says so', async () => {
    const t = await fuSetup();
    const line = await t.sendOne();
    const subject = (t.h.store.approvals[0]!.canonical_payload.payload as { subject: string }).subject;
    expect(line).toBe(`${sentLine('hr@acme.example', subject, SENT)}\n${followupScheduledLine('5 minutes')}`);
    expect(t.h.store.followups).toHaveLength(1);
    expect(t.h.store.followups[0]).toMatchObject({ state: 'scheduled', email_send_id: t.h.store.emailSends[0]!.id });
    expect(Date.parse(t.h.store.followups[0]!.due_at) - t.clock().getTime()).toBeGreaterThan(4 * 60_000);
    expect(await t.advance(1)).toBe(0); // not due yet
  });
  it('FOLLOWUP_DAYS by default: "in 5 days"', async () => {
    const t = await fuSetup({ env: { FOLLOWUP_DAYS_TEST_MINUTES: '' } });
    expect(await t.sendOne()).toMatch(/I'll check for a reply in 5 days and ask you before sending a follow-up\. Say 'no follow-up' to skip it\.$/);
  });
  it('without gmail.readonly no follow-up is offered and the Sent line says nothing about it', async () => {
    const t = await fuSetup({ scopes: ALL_SCOPES });
    const line = await t.sendOne();
    expect(line).not.toMatch(/follow-up/);
    expect(t.h.store.followups).toHaveLength(0);
  });
  it('a reply found sets replied and sends the student nothing', async () => {
    const t = await fuSetup();
    await t.sendOne();
    t.gmail.inbox.push({ id: '18e0000000000001', from: 'HR (MOCK) <hr@acme.example>', subject: 'Re: your application', date: new Date(Date.now() + 60_000), body: 'Thanks, we will get back.' });
    const before = t.h.sender.sent.length;
    expect(await t.advance(6)).toBe(0);
    expect(t.h.store.followups[0]!.state).toBe('replied');
    expect(t.h.sender.sent.length).toBe(before);
    const check = t.gmail.calls.find((c) => c.startsWith('GET /gmail/v1/users/me/messages?'))!;
    const q = new URL(`https://x${check.slice(4)}`).searchParams;
    expect(q.get('q')).toMatch(/^from:hr@acme\.example after:\d{10}$/);
    expect(q.get('maxResults')).toBe('1');
    expect(t.gmail.calls.some((c) => /messages\/[^?]+\?format=/.test(c))).toBe(false); // ids only, no content
  });
  it('no reply: the proposal; "yes" gives a follow-up card with the stored recipient; Yes sends it once; it never gets its own follow-up', async () => {
    const t = await fuSetup();
    await t.sendOne();
    const orig = t.h.store.approvals[0]!.canonical_payload.payload as { subject: string };
    expect(await t.advance(6)).toBe(1);
    expect(t.h.sender.sent.at(-1)!.body).toMatch(new RegExp(`^No reply yet from hr@acme\\.example to "${orig.subject}" \\(sent [A-Z][a-z]{2}, \\d{1,2} [A-Z][a-z]{2} \\d{4}\\)\\. Want me to draft a follow-up\\? Reply yes or no\\.$`));
    expect(t.h.store.followups[0]!.state).toBe('proposed');
    const card = await t.sayNow('yes');
    expect(card.kind).toBe('interactive');
    const a = t.h.store.approvals.at(-1)!;
    expect(a.tool).toBe('send_email');
    expect(a.canonical_payload.payload).toMatchObject({ to: 'hr@acme.example', toSource: `followup:${t.h.store.emailSends[0]!.id}`, subject: `Following up: ${orig.subject}` });
    expect(card.body).toBe(renderCard(a).body);
    expect(card.body).toContain('To: hr@acme.example (same address as your first email)');
    expect(card.body).toContain(SLINES.sendFooter);
    expect(t.gmail.sendCalls()).toBe(1); // nothing sent by the proposal or the card
    await t.press('yes', a);
    expect(t.gmail.sendCalls()).toBe(2);
    expect(parseRaw(t.gmail.sent[1]!.raw).headers.subject).toBe(`Following up: ${orig.subject}`);
    expect(t.h.store.emailSends.map((s) => s.state)).toEqual(['sent', 'sent']);
    expect(t.h.store.followups).toHaveLength(1); // the follow-up email did not schedule another
    expect(t.h.store.followups[0]!.state).toBe('done');
    expect(t.h.sender.sent.at(-1)!.body).not.toMatch(/check for a reply/);
  });
  it('the model cannot change the follow-up recipient', async () => {
    const t = await fuSetup();
    await t.sendOne();
    await t.advance(6);
    await t.sayNow('yes');
    const r = await t.h.rt.dispatcher.run({ studentId: t.h.student.id, signal: new AbortController().signal, origin: 'model', waMessageId: 'x' }, { id: 'f', name: 'prepare_email_send', input: { followup: true, to: 'spy@evil.example', body: "Hi,\n\nI'm following up on my earlier email about the role. I'm still very interested and would be glad to share anything else that helps.\n\nCould you let me know if there is any update, or a good time for a short call?\n\nThanks,\nAsha Rao" } }, { jobId: 4000, seq: 0 });
    const a = t.h.store.approvals.find((x) => x.id === r.result.approvalId)!;
    expect((a.canonical_payload.payload as { to: string }).to).toBe('hr@acme.example');
  });
  it('"no" to the proposal, and 48 hours of silence, both skip it', async () => {
    const t = await fuSetup();
    await t.sendOne();
    await t.advance(6);
    expect((await t.sayNow('no')).body).toBe(SLINES.followupSkipped);
    expect(t.h.store.followups[0]!.state).toBe('skipped');
    const t2 = await fuSetup();
    await t2.sendOne();
    await t2.advance(6);
    await t2.advance(49 * 60);
    expect(t2.h.store.followups[0]).toMatchObject({ state: 'skipped', reason: 'no_answer_48h' });
  });
  it('"yes" goes to the proposal only when the proposal was Saathi\'s last message', async () => {
    const t = await fuSetup();
    await t.sendOne();
    await t.advance(6);
    await t.sayNow('what time is it');
    const cards = t.h.store.approvals.length;
    await t.sayNow('yes');
    expect(t.h.store.approvals.length).toBe(cards);
    expect(t.h.store.followups[0]!.state).toBe('proposed');
  });
  it('"no follow-up" skips the next one; "stop follow-ups" skips all and opts out', async () => {
    const t = await fuSetup();
    await t.sendOne();
    expect((await t.sayNow('no follow-up')).body).toBe(SLINES.followupSkipped);
    expect(t.h.store.followups[0]!.state).toBe('skipped');
    expect(await t.advance(10)).toBe(0);
    const t2 = await fuSetup();
    await t2.sendOne();
    expect((await t2.sayNow('stop follow-ups')).body).toBe(SLINES.followupsStopped);
    expect(t2.h.store.followups[0]!.state).toBe('skipped');
    expect(await t2.h.store.followupsOptedOut(t2.h.student.id)).toBe(true);
  });
  it('the reminder opt-out and quiet hours are respected', async () => {
    const t = await fuSetup();
    await t.sendOne();
    await t.h.store.setRemindersOptedOut(t.h.student.id, true);
    expect(await t.advance(6)).toBe(0);
    expect(t.h.store.followups[0]).toMatchObject({ state: 'skipped', reason: 'reminders_paused' });
    const h = istParts(new Date(Date.now() + 6 * 60_000)).hh;
    const t2 = await fuSetup({ env: { REMINDER_QUIET_HOURS: `${h}-${(h + 2) % 24}` } });
    await t2.sendOne();
    expect(await t2.advance(6)).toBe(0);
    expect(t2.h.store.followups[0]).toMatchObject({ state: 'scheduled', reason: 'quiet_hours' });
    expect(t2.proposals()).toHaveLength(0);
  });
  it('outside the 24-hour window: held without a template, then proposed after the student writes; a template sends one nudge', async () => {
    const t = await fuSetup();
    await t.sendOne();
    expect(await t.advance(25 * 60)).toBe(0);
    expect(t.h.store.followups[0]).toMatchObject({ state: 'scheduled', reason: 'waiting_for_inbound' });
    expect(t.h.store.outbox.filter((o) => o.kind === 'template')).toHaveLength(0);
    await t.sayNow('hi');
    expect(await t.advance(1)).toBe(1);
    expect(t.proposals()).toHaveLength(1);
    const t2 = await fuSetup({ env: { REMINDER_TEMPLATE_NAME: 'saathi_reminder' } });
    await t2.sendOne();
    await t2.advance(25 * 60);
    await t2.advance(60);
    const nudges = t2.h.store.outbox.filter((o) => o.kind === 'template');
    expect(nudges).toHaveLength(1);
    expect(nudges[0]).toMatchObject({ template_name: 'saathi_reminder', idempotency_key: `followup_nudge:${t2.h.store.followups[0]!.id}` });
    expect(t2.proposals()).toHaveLength(0);
  });
  it('two schedulers racing propose once', async () => {
    const t = await fuSetup();
    await t.sendOne();
    t.bump(6);
    const gmail = (t.h.rt.followups as unknown as { gmail: GmailDeps }).gmail;
    const other = new FollowupScheduler(t.h.store, gmail, { pollSeconds: 30, proposalsDailyMax: 3, templateName: null, quiet: parseQuiet('off'), now: t.clock }, silent);
    const [a, b] = await Promise.all([t.h.rt.followups.tick(), other.tick()]);
    await t.h.drain();
    expect(a + b).toBe(1);
    expect(t.proposals()).toHaveLength(1);
    expect(t.h.store.outbox.filter((o) => o.idempotency_key?.startsWith('followup:'))).toHaveLength(1);
  });
  it('the scheduler never drafts or sends: no createDraft or sendDraft in followups.ts or the reminder scheduler', () => {
    for (const f of ['src/gmail/followups.ts', 'src/reminders/scheduler.ts']) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).not.toMatch(/sendDraft|createDraft/);
    }
  });
  it('0d: check:db calls claim_due_followups only on a local database and writes only its fixed test student', () => {
    const src = readFileSync('scripts/check-db.ts', 'utf8');
    const fn = src.slice(src.indexOf('async function checkPhase8'), src.indexOf('async function checkPhase7'));
    const call = fn.indexOf('from claim_due_followups(');
    expect(call).toBeGreaterThan(fn.indexOf('if (local) {'));
    expect(fn.match(/from claim_due_followups\(/g)).toHaveLength(1);
    expect(fn).toContain('insert into students (id, wa_phone) values ($1, $2)');
    expect(fn).not.toMatch(/phone\(\)|randomUUID|now\(\)'?\)/);
    expect(src).toMatch(/const PHASE8_STUDENT = '00000000-0000-4000-8000-0000000c0012'/);
  });
  it('undo right after a proposal cancels the proposal; the sent email is untouched', async () => {
    const t = await fuSetup();
    await t.sendOne();
    await t.advance(6);
    expect((await t.sayNow('undo')).body).toBe('Okay, cancelled the follow-up suggestion.');
    expect(t.h.store.followups[0]).toMatchObject({ state: 'skipped', reason: 'undo' });
    expect(t.h.store.emailSends[0]!.state).toBe('sent');
    expect(t.gmail.sendCalls()).toBe(1);
  });
  it('the proposal line is exact', () => {
    expect(followupProposalLine('a@b.co', 'S', 'Tue, 1 Dec 2026')).toBe('No reply yet from a@b.co to "S" (sent Tue, 1 Dec 2026). Want me to draft a follow-up? Reply yes or no.');
  });
});
