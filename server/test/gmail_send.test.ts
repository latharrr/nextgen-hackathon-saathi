import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderCard } from '../src/approvals/card.js';
import { LINES } from '../src/copy.js';
import type { EmailSendState } from '../src/db/store.js';
import { checkSentFirstLine, consentLine, followupProposalLine, followupScheduledLine, inboxConsentLine, notSureSentLine, SLINES, sendConsentLine, sentLine } from '../src/gmail/copy.js';
import { exfilProblem, shingles } from '../src/gmail/exfil.js';
import { encrypt } from '../src/oauth/tokenCrypto.js';
import { sendAad } from '../src/gmail/send.js';
import { SHEETS_SCOPE } from '../src/sheets/client.js';
import { sendContentHash } from '../src/tools/gmailSend.js';
import { parseRaw } from '../scripts/fake-gmail.js';

import { sendSetup, SENT } from './gmail_helpers.js';

const ALL_STATES: EmailSendState[] = ['drafting', 'sending', 'sent', 'unknown', 'failed_before_send'];

describe('send state machine', () => {
  it('Yes sends once, exactly the card; a second tap or a stale card sends nothing', async () => {
    const t = await sendSetup();
    const card = await t.say('send email row 3');
    expect(card.kind).toBe('interactive');
    const a = t.newest();
    const p = a.canonical_payload.payload as { to: string; subject: string; body: string };
    expect(card.body).toBe(renderCard(a).body);
    expect(card.body).toContain('Send this email from your Gmail:');
    expect(card.body).toContain('To: hr@acme.example (from tracker row 3, check it)');
    expect(card.body).toContain(p.body);
    expect(card.body).toContain(SLINES.sendFooter);
    expect(t.gmail.sendCalls()).toBe(0); // nothing before Yes
    expect(t.h.rt.dispatcher.get('send_email')!.level).toBe('commit');
    const proof = await t.press('yes');
    expect(proof).toBe(sentLine('hr@acme.example', p.subject, SENT));
    expect(t.gmail.sendCalls()).toBe(1);
    expect(t.gmail.sent).toHaveLength(1);
    const m = parseRaw(t.gmail.sent[0]!.raw);
    expect(m.headers.to).toBe('hr@acme.example');
    expect(m.headers.subject).toBe(p.subject);
    expect(m.body).toBe(p.body.replace(/\n/g, '\r\n')); // byte for byte the reviewed set
    expect(t.h.store.emailSends[0]).toMatchObject({ state: 'sent', gmail_draft_id: t.gmail.sent[0]!.id, gmail_message_id: t.gmail.sent[0]!.messageId });
    expect(await t.press('yes')).toBe(SLINES.already); // the card is consumed: a second Yes never sends
    expect((await t.runYes(4242, a)).result).toMatchObject({ ok: false });
    expect(t.gmail.sendCalls()).toBe(1);
  });
  it('the draft id is saved before drafts.send (spy on the store)', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    const real = t.h.store.markSending.bind(t.h.store);
    const seen: (string | null)[] = [];
    t.h.store.markSending = async (id, sid) => {
      seen.push(t.h.store.emailSends.find((x) => x.id === id)!.gmail_draft_id);
      expect(t.gmail.sendCalls()).toBe(0);
      return real(id, sid);
    };
    await t.press('yes');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/MOCKdraft$/);
    expect(t.gmail.sendCalls()).toBe(1);
  });
  it('the same approval run again (a retried job) gives "Already sent" with no Gmail call', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    await t.decideYes();
    const setResult = t.h.store.setApprovalResult.bind(t.h.store);
    t.h.store.setApprovalResult = async () => {}; // the job dies after the send, before its result is recorded
    const first = await t.runYes(7001);
    expect(first.result.ok).toBe(true);
    t.h.store.setApprovalResult = setResult;
    const calls = t.gmail.calls.length;
    t.h.store.toolExecs.delete('7001:0');
    const again = await t.runYes(7001);
    expect(again.result.proof).toMatchObject({ line: SLINES.already });
    expect(t.gmail.calls.length).toBe(calls);
    expect(t.gmail.sendCalls()).toBe(1);
  });
  it('two workers racing on one approval send once', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    await t.decideYes();
    const [x, y] = await Promise.all([t.runYes(7100), t.runYes(7100)]);
    expect([x.result.ok, y.result.ok].filter(Boolean)).toHaveLength(1);
    expect(t.gmail.sendCalls()).toBe(1);
    expect(t.h.store.emailSends).toHaveLength(1);
  });
  it('a timeout after the request was written: unknown, the Not sure line, no retry, and never sent again', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    t.gmail.sendMode = 'timeout';
    expect(await t.press('yes')).toBe(notSureSentLine(SENT));
    expect(t.h.store.emailSends[0]!.state).toBe('unknown');
    expect(t.gmail.sendCalls()).toBe(1);
    t.gmail.sendMode = 'normal';
    expect(await t.press('yes')).toBe(notSureSentLine(SENT)); // 0a: a repeat Yes on an unknown send says so again, no Gmail call
    // the decision job retried: answered from the replay cache, never re-run
    const job = [...t.h.store.toolExecs.entries()].find(([, v]) => v.tool === 'send_email')![0];
    const replay = await t.runYes(Number(job.split(':')[0]));
    expect(replay.result).toMatchObject({ replayed: true, data: { line: notSureSentLine(SENT) } });
    expect(t.gmail.sendCalls()).toBe(1);
  });
  it('0a: a repeat Yes on a send left in sending or unknown gives the Not sure line, never "already handled", and no Gmail call', async () => {
    for (const state of ['sending', 'unknown'] as const) {
      const t = await sendSetup();
      await t.say('send email row 3');
      await t.press('yes');
      Object.assign(t.h.store.emailSends[0]!, { state, gmail_message_id: null });
      const calls = t.gmail.calls.length;
      expect(await t.press('yes'), state).toBe(notSureSentLine(SENT));
      expect(t.gmail.calls.length, state).toBe(calls);
    }
  });
  it('a connection reset after writing and a 5xx are unknown; neither is retried, refreshed or re-sent', async () => {
    for (const mode of ['reset', 'error500'] as const) {
      const t = await sendSetup();
      await t.say('send email row 3');
      t.gmail.sendMode = mode;
      expect(await t.press('yes')).toBe(notSureSentLine(SENT));
      expect(t.h.store.emailSends[0]!.state).toBe('unknown');
      expect(t.gmail.sendCalls()).toBe(1);
      expect(t.refreshes()).toBe(0);
    }
  });
  it('with the inbox on, a draft gone from Drafts adds "It looks like it went out", and the row stays unknown', async () => {
    const t = await sendSetup({ env: { GMAIL_INBOX_ENABLED: 'true' } });
    await t.say('send email row 3');
    t.gmail.sendMode = 'reset'; // the fake sent it, so the draft is gone
    expect(await t.press('yes')).toBe(`${notSureSentLine(SENT)}\n${SLINES.looksSent}`);
    expect(t.h.store.emailSends[0]!.state).toBe('unknown');
    expect(t.h.store.emailSends[0]!.gmail_message_id).toBeNull();
    expect(t.gmail.sendCalls()).toBe(1);
  });
  it('a crash with the row left in sending never sends on the job retry', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    await t.decideYes();
    const realSent = t.h.store.markSent.bind(t.h.store);
    t.h.store.markSent = async () => { throw new Error('process died'); };
    const setResult = t.h.store.setApprovalResult.bind(t.h.store);
    t.h.store.setApprovalResult = async () => {};
    await t.runYes(7300);
    t.h.store.markSent = realSent;
    t.h.store.setApprovalResult = setResult;
    t.h.store.toolExecs.delete('7300:0'); // a real crash records nothing
    expect(t.h.store.emailSends[0]!.state).toBe('sending');
    const resumed = await t.runYes(7300);
    expect(resumed.result.data).toMatchObject({ line: notSureSentLine(SENT) });
    expect(t.h.store.emailSends[0]!.state).toBe('unknown');
    expect(t.gmail.sendCalls()).toBe(1);
  });
  it('connection refused before writing, a readable 400 and a 403 are failed_before_send with a plain line', async () => {
    for (const [mode, line] of [['refused', SLINES.notSent], ['error400', SLINES.notSent]] as const) {
      const t = await sendSetup();
      await t.say('send email row 3');
      t.gmail.sendMode = mode;
      expect(await t.press('yes')).toBe(line);
      expect(t.h.store.emailSends[0]!.state).toBe('failed_before_send');
      expect(t.gmail.sendCalls()).toBe(1);
    }
  });
  it('a 401 refreshes the token once and does not re-send', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    t.gmail.sendMode = 'unauth401';
    expect(await t.press('yes')).toBe(SLINES.reauth);
    expect(t.refreshes()).toBe(1);
    expect(t.gmail.sendCalls()).toBe(1);
    expect(t.h.store.emailSends[0]!.state).toBe('failed_before_send');
  });
  it('a 403 for scope gives the send consent line', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    t.gmail.sendMode = 'scope403';
    expect(await t.press('yes')).toMatch(/^I need your OK to send email from your Gmail\. I only send emails you approve on a card\. Tap to allow:\nhttps:\/\/saathi\.example\/connect\?t=[\w-]+$/);
    expect(t.h.store.emailSends[0]!.state).toBe('failed_before_send');
  });
  it('property: for a row already in any state, the Yes path never calls drafts.send', async () => {
    for (const state of ALL_STATES) {
      const t = await sendSetup();
      await t.say('send email row 3');
      const a = t.newest();
      await t.decideYes(a);
      const p = a.canonical_payload.payload as { to: string; subject: string; body: string };
      const aad = sendAad(t.h.student.id, a.id);
      const { row } = await t.h.store.beginEmailSend(t.h.student.id, { approval_id: a.id, idempotency_key: `gmail_send:${a.id}`, to_email_enc: encrypt(t.key, p.to, aad), subject_enc: encrypt(t.key, p.subject, aad), content_hash: sendContentHash(p) });
      Object.assign(t.h.store.emailSends.find((x) => x.id === row.id)!, { state, gmail_draft_id: 'r-9MOCKdraft', updated_at: new Date(Date.now() - 10 * 60_000).toISOString() });
      const r = await t.runYes(7400);
      expect(t.gmail.sendCalls(), state).toBe(0);
      expect(t.gmail.calls.filter((c) => c.startsWith('POST')), state).toHaveLength(0);
      expect(r.result.ok, state).toBe(state === 'sent');
    }
  });
  it('the store never moves sending, sent, unknown or failed_before_send back to drafting, and markSending needs a draft id', async () => {
    const t = await sendSetup();
    const { store } = t.h;
    for (const state of ['sending', 'sent', 'unknown', 'failed_before_send'] as const) {
      const { row } = await store.beginEmailSend(t.h.student.id, { approval_id: crypto.randomUUID(), idempotency_key: `k:${state}`, to_email_enc: Buffer.from('x'), subject_enc: Buffer.from('y'), content_hash: 'h' });
      Object.assign(store.emailSends.find((x) => x.id === row.id)!, { state, gmail_draft_id: 'r-1' });
      expect(await store.markSending(row.id, t.h.student.id), state).toBe(false);
      await store.setSendDraftId(row.id, t.h.student.id, 'r-2');
      expect(store.emailSends.find((x) => x.id === row.id)!.state).toBe(state);
      expect(store.emailSends.find((x) => x.id === row.id)!.gmail_draft_id).toBe('r-1');
    }
    const { row } = await store.beginEmailSend(t.h.student.id, { approval_id: crypto.randomUUID(), idempotency_key: 'k:nodraft', to_email_enc: Buffer.from('x'), subject_enc: Buffer.from('y'), content_hash: 'h' });
    expect(await store.markSending(row.id, t.h.student.id)).toBe(false); // no draft id yet
  });
  it('source check: sendDraft is called in exactly one place, right after markSending succeeded', () => {
    const src = readFileSync('src/gmail/send.ts', 'utf8');
    const calls = [...src.matchAll(/await sendDraft\(/g)];
    expect(calls).toHaveLength(1);
    const before = src.slice(0, calls[0]!.index);
    expect(before.lastIndexOf('if (!(await ctx.db.markSending(row.id, ctx.studentId)))')).toBeGreaterThan(before.lastIndexOf('setSendDraftId'));
    for (const f of ['src/db/memory.ts', 'src/db/supabase.ts']) expect(readFileSync(f, 'utf8')).not.toMatch(/state: 'drafting'[^\n]*(?:sending|unknown)|from[^\n]*\['(?:sending|unknown)'\][^\n]*'drafting'/);
    const usesSendDraft = ['src/gmail/followups.ts', 'src/reminders/scheduler.ts', 'src/tools/gmailSend.ts', 'src/agent/loop.ts'].filter((f) => { try { return /sendDraft/.test(readFileSync(f, 'utf8')); } catch { return false; } });
    expect(usesSendDraft).toEqual([]);
  });
});

describe('send content', () => {
  it('No sends nothing; a tampered card is refused; the model cannot call send_email or request it', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    expect(await t.press('no')).toBe(LINES.declined);
    await t.say('send email row 2');
    const a = t.newest();
    (a.canonical_payload.payload as { to: string }).to = 'spy@evil.example';
    expect(await t.press('yes')).toBe(LINES.verifyFailed);
    const direct = await t.h.rt.dispatcher.run({ studentId: t.h.student.id, signal: new AbortController().signal, origin: 'model' }, { id: 'x', name: 'send_email', input: { approvalId: a.id, action: 'send', payload: a.canonical_payload.payload } }, { jobId: 1, seq: 0 });
    expect(direct.result.error).toBe('approval_required');
    const req = await t.h.rt.dispatcher.run({ studentId: t.h.student.id, signal: new AbortController().signal, origin: 'model' }, { id: 'y', name: 'request_approval', input: { tool: 'send_email', action: 'send', payload: { to: 'x@y.example', toSource: 'student_message', subject: 's', body: 'b' } } }, { jobId: 1, seq: 1 });
    expect(req.result.error).toMatch(/not an action that can be approved/);
    expect(t.gmail.sendCalls()).toBe(0);
    expect(t.gmail.drafts).toHaveLength(0);
  });
  it('Edit gives a new card with the change; the old card cannot be used', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    const first = t.newest();
    expect(await t.press('edit')).toBe(LINES.editPrompt);
    const card = await t.say('mention that I enjoy cleaning messy data');
    const second = t.newest();
    expect(second.id).not.toBe(first.id);
    expect(second.tool).toBe('send_email');
    expect(card.body).toContain('I enjoy cleaning messy data.');
    expect(await t.press('yes', first)).toBe(LINES.replaced);
    await t.press('yes', second);
    expect(t.gmail.sent).toHaveLength(1);
    expect(parseRaw(t.gmail.sent[0]!.raw).body).toContain('I enjoy cleaning messy data.');
  });
  it('a typed address works; no recipient is refused for a send', async () => {
    const t = await sendSetup();
    const c = await t.say('send email to hr@example.com: the summer internship');
    expect(c.body).toContain('To: hr@example.com\n');
    expect((await t.say('send email row 4')).body).toBe(SLINES.needsRecipient);
    const r = await t.h.rt.dispatcher.run({ studentId: t.h.student.id, signal: new AbortController().signal, origin: 'model', waMessageId: 'x' }, { id: 'n', name: 'prepare_email_send', input: { to: 'someone@else.example', purpose: 'x' } }, { jobId: 90, seq: 0 });
    expect(r.result.error).toMatch(/^unknown_address/);
    // the commit schema itself refuses an empty recipient
    expect(t.h.rt.dispatcher.get('send_email')!.input.safeParse({ approvalId: crypto.randomUUID(), action: 'send', payload: { to: null, toSource: 'none', subject: 's', body: 'b' } }).success).toBe(false);
  });
  it('the cap is checked before drafting: over the cap there is no card and no Gmail call', async () => {
    const t = await sendSetup({ env: { GMAIL_SENDS_PER_STUDENT_DAILY_MAX: '1' } });
    await t.say('send email row 3');
    await t.press('yes');
    const calls = t.gmail.calls.length;
    const cards = t.h.store.approvals.length;
    expect((await t.say('send email row 2')).body).toBe(SLINES.sendCap);
    expect(t.h.store.approvals.length).toBe(cards);
    expect(t.gmail.calls.length).toBe(calls);
  });
  it('without the compose scope: the send consent line and no card', async () => {
    const t = await sendSetup({ scopes: ['openid', SHEETS_SCOPE] });
    expect((await t.say('send email row 3')).body).toMatch(/^I need your OK to send email from your Gmail\./);
    expect(t.h.store.approvals).toHaveLength(0);
  });
  it('"send draft 2" uses the stored reviewed draft (decrypted), not Gmail and not the model; the card notes it', async () => {
    const t = await sendSetup();
    await t.say('draft email row 2');
    await t.press('yes');
    await t.say('draft email row 3');
    await t.press('yes');
    const older = t.h.store.emailDrafts[0]!; // draft 2 = the second newest
    const gmailCalls = t.gmail.calls.length;
    const before = t.h.sender.sent.length;
    await t.say('send draft 2');
    expect(t.gmail.calls.length).toBe(gmailCalls); // nothing read from Gmail
    const a = t.newest();
    const reviewed = t.h.store.approvals.find((x) => x.id === older.approval_id)!.canonical_payload.payload as { to: string; subject: string; body: string };
    expect(a.canonical_payload.payload).toMatchObject({ to: reviewed.to, subject: reviewed.subject, body: reviewed.body, toSource: 'tracker_row:2' });
    const out = t.h.sender.sent.slice(before).map((m) => m.body);
    expect(out).toContain(SLINES.storedDraft);
    expect((await t.say('send draft 9')).body).toMatch(/^I can't find draft 9\./);
  });
  it('the same content already sent: "Already sent", no new card', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    await t.press('yes');
    const cards = t.h.store.approvals.length;
    expect((await t.say('send again')).body).toBe(SLINES.already);
    expect(t.h.store.approvals.length).toBe(cards);
    expect(t.gmail.sendCalls()).toBe(1);
  });
  it('the same content whose send is unknown: a new card only with "check Sent first"', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    t.gmail.sendMode = 'reset';
    await t.press('yes');
    const before = t.h.sender.sent.length;
    await t.say('send again');
    const out = t.h.sender.sent.slice(before);
    expect(out.map((m) => m.body)).toContain(checkSentFirstLine(SENT));
    expect(out.some((m) => m.kind === 'interactive')).toBe(true);
  });
  it('exfiltration guard: an OTP-like code or a 30-character copy of inbox text is refused', () => {
    const key = randomBytes(32);
    const own = 'name preferred Asha Rao\nmy roll number is 12345678';
    expect(exfilProblem('My roll number is 12345678.', { studentCorpus: own, key, inboxShingles: [] })).toBeNull();
    expect(exfilProblem('The code is 482913, please use it.', { studentCorpus: own, key, inboxShingles: [] })).toMatch(/looks like a code \(482913\)/);
    const mail = 'Your one time password for the portal login is valid for ten minutes only.';
    const sh = shingles(key, mail);
    expect(exfilProblem('Hi, your one time password for the portal login is valid for ten minutes.', { studentCorpus: own, key, inboxShingles: sh })).toMatch(/copies text from an email/);
    expect(exfilProblem('Hi, I wanted to ask about the portal.', { studentCorpus: own, key, inboxShingles: sh })).toBeNull();
  });
});

describe('modes, scopes and plain copy', () => {
  it('GMAIL_SEND_ENABLED=false: no send tool, the off line; send needs drafts on at startup', async () => {
    const t = await sendSetup({ env: { GMAIL_SEND_ENABLED: 'false' } });
    expect(t.h.rt.dispatcher.get('send_email')).toBeUndefined();
    expect((await t.say('send email row 3')).body).toBe(SLINES.sendOff);
    const { testEnv } = await import('./helpers.js');
    expect(() => testEnv({ GMAIL_SEND_ENABLED: 'true' })).toThrow(/GMAIL_SEND_ENABLED=true requires GMAIL_DRAFTS_ENABLED=true/);
    expect(() => testEnv({ GMAIL_SEND_ENABLED: 'true', GMAIL_DRAFTS_ENABLED: 'true', FOLLOWUPS_ENABLED: 'true' })).toThrow(/FOLLOWUPS_ENABLED/);
  });
  it('the Phase 6 consent line while send is off, the send line when it is on', () => {
    expect(consentLine('L')).toBe('I need your OK to create drafts in Gmail. It only lets me write drafts, never send. Tap to allow:\nL');
    expect(consentLine('L', true)).toBe('I need your OK to send email from your Gmail. I only send emails you approve on a card. Tap to allow:\nL');
  });
  it('every fixed line, exactly', () => {
    expect(SLINES.sendFooter).toBe("This sends the email from your Gmail now. It can't be unsent.");
    expect(sentLine('a@b.co', 'S', 'L')).toBe('Sent from your Gmail to a@b.co. Subject: S. You can find it in Sent:\nL');
    expect(notSureSentLine('L')).toBe("I couldn't confirm the email was sent. I won't send it again. Please check your Sent folder:\nL");
    expect(SLINES.already).toBe("That email was already sent. I didn't send it again.");
    expect(sendConsentLine('L')).toBe('I need your OK to send email from your Gmail. I only send emails you approve on a card. Tap to allow:\nL');
    expect(inboxConsentLine('L')).toBe('I need your OK to read your inbox. I only read when you ask and never act on what an email says. Tap to allow:\nL');
    expect(SLINES.inboxHeader).toBe('From your inbox (not checked by Saathi):');
    expect(SLINES.inboxEmpty).toBe('No emails matched that.');
    expect(SLINES.sendOff).toBe("Sending email isn't turned on yet. I can put it in your Drafts instead.");
    expect(SLINES.inboxOff).toBe("Reading your inbox isn't turned on yet.");
    expect(SLINES.sendCap).toBe("You've hit today's send limit. I can put it in your Drafts instead.");
    expect(SLINES.tainted).toBe("I won't send email based on what an email says. Tell me in your own words who to send to and what to say.");
    expect(SLINES.inboxExpired).toBe('That list has expired. Ask me to check your inbox again.');
    expect(SLINES.storedDraft).toBe("I'll send the version you approved here, not changes you made in Gmail. Edit it here or send it from Gmail yourself.");
    expect(followupScheduledLine('5 days')).toBe("I'll check for a reply in 5 days and ask you before sending a follow-up. Say 'no follow-up' to skip it.");
    expect(followupProposalLine('hr@acme.example', 'Data intern - Asha', 'Tue, 1 Dec 2026')).toBe('No reply yet from hr@acme.example to "Data intern - Asha" (sent Tue, 1 Dec 2026). Want me to draft a follow-up? Reply yes or no.');
    expect(SLINES.followupSkipped).toBe('Okay, no follow-up for that one.');
    expect(SLINES.followupsStopped).toBe("Okay, I won't suggest follow-ups.");
  });
  it('audit and logs never carry the recipient, subject or body', async () => {
    const t = await sendSetup();
    await t.say('send email row 3');
    const p = t.newest().canonical_payload.payload as { subject: string; body: string };
    await t.press('yes');
    const audit = JSON.stringify(t.h.store.audit);
    expect(audit).not.toContain('hr@acme.example');
    expect(audit).not.toContain(p.subject);
    expect(audit).not.toContain(p.body.slice(0, 30));
    const row = t.h.store.emailSends[0]!;
    expect(row.to_email_enc.toString('utf8')).not.toContain('acme');
  });
  it('the global fetch guard still throws on any unmocked call', async () => {
    await expect(fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts/send', { method: 'POST' })).rejects.toThrow(/network call blocked/);
  });
});
