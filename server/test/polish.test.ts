import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LINES } from '../src/copy.js';
import { toneFilter } from '../src/agent/tone.js';
import { helpText } from '../src/agent/help.js';
import { buildSystemPrompt } from '../src/agent/systemPrompt.js';
import { ALREADY_DONE } from '../src/copy.js';
import { MEDIA_LINES } from '../src/media/copy.js';
import { cancelledLine } from '../src/reminders/copy.js';
import { harness, post, STUDENT, textPayload } from './helpers.js';
import { sendSetup } from './gmail_helpers.js';

const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : /\.tsx?$/.test(f) ? [join(dir, f)] : []));

describe('no unprompted check-ins', () => {
  it('only these paths queue a message: replies (worker), OAuth results, reminders the student set, follow-up proposals, LPU Live results the student asked for and opt-in LPU Live alerts', () => {
    const queuing = files('src').filter((f) => !f.includes(`${join('src', 'db')}`) && /\.enqueueOutbox\(/.test(readFileSync(f, 'utf8'))).sort();
    expect(queuing).toEqual([join('src', 'gmail', 'followups.ts'), join('src', 'lpulive', 'alerts.ts'), join('src', 'oauth', 'routes.ts'), join('src', 'queue', 'worker.ts'), join('src', 'reminders', 'scheduler.ts'), join('src', 'tools', 'lpuLive.ts')]);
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
  it('no client can call a delete API, except the one calendar delete reached only through an approved card', () => {
    for (const f of ['src/gmail/client.ts', 'src/sheets/client.ts']) expect(readFileSync(f, 'utf8'), f).not.toMatch(/'DELETE'|method: "DELETE"|\/trash|batchDelete|:clear/);
    // calendar: the single DELETE is deleteEvent, and only the commit tool delete_calendar_event calls it
    const cal = readFileSync('src/calendar/client.ts', 'utf8');
    expect(cal).not.toMatch(/\/trash|batchDelete|:clear/);
    expect(cal.match(/'DELETE'/g)).toHaveLength(3); // the guard rule, the call() method type, and deleteEvent's one call
    const callers = files('src').filter((f) => /\bdeleteEvent\(/.test(readFileSync(f, 'utf8')) && !f.endsWith(join('calendar', 'client.ts')));
    expect(callers).toEqual([join('src', 'tools', 'calendarDelete.ts')]);
    const del = readFileSync('src/tools/calendarDelete.ts', 'utf8');
    expect(del.slice(del.indexOf("name: 'delete_calendar_event'"))).toContain("level: 'commit'");
    const worker = readFileSync('src/queue/worker.ts', 'utf8');
    const undo = worker.slice(worker.indexOf('private async undo('), worker.indexOf('private async enqueueCards('));
    expect(undo).not.toMatch(/delete|sendDraft|createDraft|insertEvent|append|submit/i);
  });
});

describe('tone', () => {
  it('the backstop drops "Sure!" style openers and replaces em dashes; plain text is untouched', () => {
    expect(toneFilter('Sure! Your form is due Friday.')).toBe('Your form is due Friday.');
    expect(toneFilter('Certainly, here it is.')).toBe('Here it is.');
    expect(toneFilter('Great question! It closes at 5.')).toBe('It closes at 5.');
    expect(toneFilter('Two left — both due Friday.')).toBe('Two left, both due Friday.');
    expect(toneFilter('Done — Next up is Acme.')).toBe('Done. Next up is Acme.');
    expect(toneFilter('Saved. That was painless.')).toBe('Saved. That was painless.');
  });
  it('the prompt asks for English replies, short answers, no openers, no em dashes, no mood or time talk', () => {
    const p = buildSystemPrompt({ name: 'Asha', facts: [], tasks: [], nowIST: 'x' });
    for (const line of ['Lead with the answer.', 'Normal replies are 1 to 3 lines.', 'Never open with "Sure!"', 'No em dashes', 'Reply in English. Understand Hinglish and Hindi input', "Never say \"done\", \"sent\", \"added\" or \"saved\" unless the tool result proves it.", 'at most once in a conversation']) expect(p).toContain(line);
    expect(p).not.toContain('Hinglish in, Hinglish out');
  });
  it('outgoing stub replies carry no em dash, opener, time-of-day or mood talk', async () => {
    const h = await harness();
    let n = 0;
    for (const text of ['help', 'what time is it', 'note: buy a notebook', "what's pending?", 'hello', 'profile', 'request: email the TPO']) {
      await post(h.http, textPayload(STUDENT, text, { id: `wamid.tone.${n++}` }));
      await h.drain();
    }
    const out = h.sender.sent.map((m) => m.body).join('\n');
    expect(out).not.toMatch(/—|^(Sure|Certainly|Absolutely)\b|Great question|good morning|good night|late night|it's late|you seem (stressed|tired|low)|\btired\b/im);
  });
  it('"help" lists only enabled features, at most four', async () => {
    expect(helpText((t) => ['scan_tracker_deadlines', 'create_reminder', 'web_search'].includes(t))).toBe('I handle the boring side of college for you. Try:\n"Check my tracker for deadlines"\n"Remind me to submit the Nimbus form tomorrow 6pm"\n"What does Zeta ask for in its SDE intern role?"');
    const h = await harness();
    await post(h.http, textPayload(STUDENT, 'help', { id: 'wamid.help' }));
    await h.drain();
    const body = h.sender.sent.at(-1)!.body;
    expect(body).not.toMatch(/Find SDE internships|Send the Acme email|calendar|emails from recruiters/); // those flags are off
    expect(body.split('\n').length).toBeLessThanOrEqual(5);
    expect(h.stub.calls).toBe(0); // no model call
  });
});

describe('connect done page', () => {
  it('shows an "Open WhatsApp" button to the fixed wa.me link and opens it after about 2 seconds, with no data in the URL', () => {
    const src = readFileSync('../web/app/connect/done/page.tsx', 'utf8');
    expect(src).toContain("const WHATSAPP = 'https://wa.me/919999602901';");
    expect(src).toMatch(/<a\s[^>]*href=\{WHATSAPP\}[\s\S]*?>\s*Open WhatsApp\s*<\/a>/);
    expect(src).toContain('<meta httpEquiv="refresh" content={`2;url=${WHATSAPP}`} />');
    expect(src).toContain('You can close this page and go back to WhatsApp.'); // the existing text stays
    expect(src).toContain('Go back to WhatsApp and ask Saathi to "connect google" again.');
    expect(src).not.toMatch(/wa\.me\/919999602901[?&#]/); // nothing appended to the link
  });
});

describe('public website', () => {
  const web = (p: string) => readFileSync(join('..', 'web', p), 'utf8');
  it('the page title is "Saathi" with the description', () => {
    expect(web('app/layout.tsx')).toContain("export const metadata = { title: 'Saathi', description: 'Your college errands, on WhatsApp.' };");
  });
  it('the homepage says what Saathi does and links to WhatsApp; no stats, no student data', () => {
    const src = web('app/page.tsx');
    expect(src).toContain("const WHATSAPP = 'https://wa.me/919999602901';");
    expect(src).toMatch(/<a\s[^>]*href=\{WHATSAPP\}[\s\S]*?>\s*Open WhatsApp\s*<\/a>/);
    expect(src).toContain('One WhatsApp chat that researches jobs, updates sheets, fills and creates forms, and drafts and sends your emails, only after your approval, with proof.');
    expect(src).toContain('Built for college students.');
    expect(src).not.toMatch(/\d+\s*(?:students|users|emails|forms)|searchParams|fetch\(/);
  });
  it('/log is gone and nothing links to it', () => {
    expect(() => statSync(join('..', 'web', 'app', 'log'))).toThrow();
    const appFiles = files(join('..', 'web', 'app'));
    for (const f of appFiles) expect(readFileSync(f, 'utf8'), f).not.toMatch(/["'`]\/log\b/);
  });
  it('web/ contains no "MOCK" string (source and config; node_modules and the build cache excluded)', () => {
    const all = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      if (f === 'node_modules' || f === '.next') return [];
      return statSync(p).isDirectory() ? all(p) : [p];
    });
    const hits = all(join('..', 'web')).filter((f) => /\.(tsx?|jsx?|json|mjs|cjs|css|md|html)$/.test(f) && readFileSync(f, 'utf8').includes('MOCK'));
    expect(hits).toEqual([]);
  });
});
