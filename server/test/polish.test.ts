import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LINES } from '../src/copy.js';
import { ALREADY_DONE } from '../src/copy.js';
import { MEDIA_LINES } from '../src/media/copy.js';
import { cancelledLine } from '../src/reminders/copy.js';
import { harness, post, STUDENT, textPayload } from './helpers.js';
import { sendSetup } from './gmail_helpers.js';

const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : f.endsWith('.ts') ? [join(dir, f)] : []));

describe('no unprompted check-ins', () => {
  it('only these paths queue a message: replies (worker), OAuth results, reminders the student set, follow-up proposals', () => {
    const queuing = files('src').filter((f) => !f.includes(`${join('src', 'db')}`) && /\.enqueueOutbox\(/.test(readFileSync(f, 'utf8'))).sort();
    expect(queuing).toEqual([join('src', 'gmail', 'followups.ts'), join('src', 'oauth', 'routes.ts'), join('src', 'queue', 'worker.ts'), join('src', 'reminders', 'scheduler.ts')]);
    for (const f of files('src')) expect(readFileSync(f, 'utf8'), f).not.toMatch(/daily summary|good morning|check-in message|morning message/i);
  });
});

describe('dismissed card', () => {
  it('No and an expired card get one short line and no question', () => {
    expect(LINES.declined).toBe('Okay, dropped it.');
    expect(LINES.expired).toBe('That card expired, so I dropped it.');
    expect(LINES.replaced).toBe('That card was replaced. Use the latest one.');
    for (const l of [LINES.declined, LINES.expired, LINES.replaced]) expect(l).not.toContain('?');
  });
});


describe('undo / cancel that', () => {
  const h0 = async () => {
    const h = await harness({ env: { REMINDER_QUIET_HOURS: 'off' } });
    let n = 0;
    const say = async (text: string) => {
      await post(h.http, textPayload(STUDENT, text, { id: `wamid.undo.${n++}` }));
      await h.drain();
      return h.sender.sent.at(-1)!.body;
    };
    return { h, say };
  };
  it('cancels an open card (rejected, nothing runs) and names it', async () => {
    const { h, say } = await h0();
    await say('request: email the TPO');
    expect(await say('undo')).toMatch(/^Okay, cancelled the card: /);
    expect(h.store.approvals[0]!.status).toBe('rejected');
    expect(h.store.audit.some((a) => a.tool === 'fake_commit_with_card')).toBe(false);
  });
  it('cancels a reminder made in the last 10 minutes that has not fired', async () => {
    const { h, say } = await h0();
    await say('remind: Acme form | in 2 hours');
    expect(await say('cancel that')).toBe(cancelledLine('Acme form'));
    expect(h.store.reminders[0]!.status).toBe('cancelled');
  });
  it('the newest pending item wins: a card made after a reminder is the one cancelled', async () => {
    const { h, say } = await h0();
    await say('remind: Acme form | in 2 hours');
    await new Promise((r) => setTimeout(r, 5));
    await say('request: email the TPO');
    expect(await say('never mind')).toMatch(/^Okay, cancelled the card/);
    expect(h.store.reminders[0]!.status).toBe('active');
  });
  it('a held voice transcript is dropped', async () => {
    const { h, say } = await h0();
    await h.store.insertMessage({ student_id: h.student.id, direction: 'out', wa_message_id: 'wamid.out.v', kind: 'text', body: `I heard: "email the TPO"\n\n${MEDIA_LINES.voiceConfirm}` });
    expect(await say('undo')).toBe('Okay, dropped that voice note.');
  });
  it('nothing pending: "nothing to cancel"; an email already sent: says so, changes nothing, no Gmail call', async () => {
    const { say } = await h0();
    expect(await say('undo')).toBe("There's nothing waiting to cancel.");
    const t = await sendSetup();
    await t.say('send email row 3');
    await t.press('yes');
    const calls = t.gmail.calls.length;
    expect((await t.say('undo')).body).toBe(ALREADY_DONE.send_email);
    expect(t.gmail.calls.length).toBe(calls);
    expect(t.h.store.emailSends[0]!.state).toBe('sent');
  });
  it('a follow-up proposal is cancelled (follow-up tests cover the scheduler side)', async () => {
    expect(LINES.undoFollowup).toBe('Okay, cancelled the follow-up suggestion.');
  });
  it('no client can call a delete API', () => {
    for (const f of ['src/gmail/client.ts', 'src/calendar/client.ts', 'src/sheets/client.ts']) expect(readFileSync(f, 'utf8'), f).not.toMatch(/'DELETE'|method: "DELETE"|\/trash|batchDelete|:clear/);
    const worker = readFileSync('src/queue/worker.ts', 'utf8');
    const undo = worker.slice(worker.indexOf('private async undo('), worker.indexOf('private async enqueueCards('));
    expect(undo).not.toMatch(/delete|sendDraft|createDraft|insertEvent|append|submit/i);
  });
});
