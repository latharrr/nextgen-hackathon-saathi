import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { renderCard } from '../src/approvals/card.js';
import { buildSystemPrompt, WIT_BLOCK } from '../src/agent/systemPrompt.js';
import type { ModelRequest, Provider } from '../src/agent/types.js';
import { StubProvider } from '../src/agent/providers/stub.js';
import { LINES } from '../src/copy.js';
import type { MemoryStore } from '../src/db/memory.js';
import { CALENDAR_EVENTS_OWNED, type GoogleDeps } from '../src/oauth/google.js';
import { aadFor, encrypt } from '../src/oauth/tokenCrypto.js';
import { SHEETS_SCOPE } from '../src/sheets/client.js';
import { DLINES, notMineLine } from '../src/tools/calendarDelete.js';
import { SHEET_CREATE_FOOTER, SHEET_CREATE_UNSURE } from '../src/tools/sheetCreate.js';
import type { ToolResult } from '../src/tools/registry.js';
import { FakeCalendar } from '../scripts/fake-calendar.js';
import { FakeSheets } from '../scripts/fake-sheets.js';
import { buttonPayload, harness, post, replyAfter, STUDENT, testEnv, textPayload } from './helpers.js';
import { buttonId } from '../src/approvals/card.js';

const NOW = new Date('2026-12-01T04:30:00Z'); // Tue 1 Dec 2026, 10:00 IST
const BASE = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';

async function setup(o: { scopes?: string[]; env?: Record<string, string>; provider?: Provider } = {}) {
  const cal = new FakeCalendar();
  const sheets = new FakeSheets();
  const key = randomBytes(32);
  const tokenFetch = (async () => new Response(JSON.stringify({ access_token: 'ya29.access-two-xxxxxxxx', expires_in: 3599 }), { status: 200 })) as unknown as typeof fetch;
  const h = await harness({
    env: { CALENDAR_ENABLED: 'true', CALENDAR_LIST_ENABLED: 'true', ...o.env },
    clock: () => NOW,
    provider: o.provider,
    google: (s: MemoryStore): GoogleDeps => ({
      db: s, fetchImpl: tokenFetch, endpoints: { auth: 'https://g.fake/auth', token: 'https://g.fake/token', revoke: 'https://g.fake/revoke' },
      cfg: { clientId: 'c', clientSecret: 's', redirectUri: 'https://x/cb', scopes: ['openid', SHEETS_SCOPE, CALENDAR_EVENTS_OWNED], key, publicBaseUrl: 'https://saathi.example', connectTtlMinutes: 15 },
    }),
    extras: (_s, g) => ({
      calendar: { google: g!, listEnabled: true, fetchImpl: cal.fetch, timeoutMs: 100 },
      sheets: { google: g!, baseUrl: 'https://sheets.fake', fetchImpl: ((u: string, i?: RequestInit) => sheets.fetch(u, i)) as typeof fetch, sleep: async () => {}, requestTimeoutMs: 200 },
    }),
  });
  const aad = aadFor(h.student.id, 'google');
  await h.store.upsertOAuthTokens({
    student_id: h.student.id, provider: 'google', scopes: o.scopes ?? ['openid', SHEETS_SCOPE, CALENDAR_EVENTS_OWNED],
    enc_refresh_token: encrypt(key, '1//refresh-xxxxxxxxxx', aad), enc_access_token: encrypt(key, 'ya29.access-one-xxxxxxxx', aad),
    access_expires_at: new Date(Date.now() + 3_600_000).toISOString(), google_sub: 'g', google_email: 'a@example.com',
  });
  let n = 0;
  const say = async (text: string) => {
    const before = h.sender.sent.length;
    await post(h.http, textPayload(STUDENT, text, { id: `wamid.scw.${n++}` }));
    await h.drain();
    return replyAfter(h.sender.sent, before);
  };
  const press = async (choice: 'yes' | 'no' | 'edit', a = h.store.approvals.at(-1)!) => {
    const before = h.sender.sent.length;
    await post(h.http, buttonPayload(STUDENT, buttonId(a, choice), { id: `wamid.scw.${n++}` }));
    await h.drain();
    return replyAfter(h.sender.sent, before).body;
  };
  return { h, cal, sheets, say, press };
}
const deletes = (cal: FakeCalendar) => cal.calls.filter((c) => c.startsWith('DELETE'));

describe('calendar delete', () => {
  it('an event Saathi added: a card first, nothing deleted before Yes, then one DELETE that notifies nobody', async () => {
    const t = await setup();
    await t.say('calendar Placement talk @ friday 4pm');
    await t.press('yes');
    const id = t.h.store.calendarEvents[0]!.google_event_id;
    const card = await t.say('delete my 4pm placement');
    expect(card.kind).toBe('interactive');
    expect(card.body).toContain('Delete this event from your Google Calendar?\nTitle: Placement talk\nWhen: Fri, 4 Dec 2026, 4:00 PM IST');
    expect(card.body).toContain(DLINES.footer);
    expect(deletes(t.cal)).toEqual([]); // nothing before Yes
    expect(await t.press('yes')).toBe('Deleted Placement talk, Fri, 4 Dec 2026, 4:00 PM IST, from your calendar. Nobody was notified.');
    expect(deletes(t.cal)).toEqual([`DELETE /calendar/v3/calendars/primary/events/${id}?sendUpdates=none`]);
    expect(t.cal.events.get(id)!.status).toBe('cancelled');
    // asking again: already gone, no second card or call
    expect((await t.say('delete my 4pm placement')).body).toBe(DLINES.gone);
    expect(deletes(t.cal)).toHaveLength(1);
  });
  it('No on the card deletes nothing', async () => {
    const t = await setup();
    await t.say('calendar Placement talk @ friday 4pm');
    await t.press('yes');
    await t.say('delete my 4pm placement');
    expect(await t.press('no')).toBe(LINES.declined);
    expect(deletes(t.cal)).toEqual([]);
  });
  it('an event Saathi did not add: refused, said plainly, linked; never a card or a DELETE', async () => {
    const t = await setup();
    t.cal.seed('abcdefghij0123', 'DSA class', { dateTime: '2026-12-01T17:00:00+05:30' });
    const r = await t.say('delete my 5pm class');
    expect(r.body).toBe(notMineLine('https://www.google.com/calendar/event?eid=SEEDabcdef&authuser=a%40example.com'));
    expect(t.h.store.approvals).toHaveLength(0);
    expect(deletes(t.cal)).toEqual([]);
  });
  it('the model cannot reach the delete directly, and the commit re-checks that Saathi made the event', async () => {
    const t = await setup();
    t.cal.seed('abcdefghij0123', 'DSA class', { dateTime: '2026-12-01T17:00:00+05:30' });
    const run = (name: string, input: unknown, origin: 'model' | 'approval') =>
      t.h.rt.dispatcher.run({ studentId: t.h.student.id, signal: new AbortController().signal, origin, waMessageId: 'wamid.X' }, { id: 'x', name, input }, { jobId: 990, seq: origin === 'model' ? 0 : 1 }).then((o) => o.result as ToolResult);
    const input = { approvalId: '00000000-0000-4000-8000-000000000001', action: 'delete', payload: { eventId: 'abcdefghij0123', title: 'DSA class', start: '2026-12-01T11:30:00.000Z', allDayDate: null } };
    expect((await run('delete_calendar_event', input, 'model')).error).toBe('approval_required');
    expect((await run('request_approval', { tool: 'delete_calendar_event', action: 'delete', payload: input.payload }, 'model')).ok).toBe(false);
    expect((await run('delete_calendar_event', input, 'approval')).ok).toBe(false); // no consumed approval for it
    expect(deletes(t.cal)).toEqual([]);
  });
  it('the allowlist takes DELETE only for one event id with sendUpdates=none', async () => {
    const { assertAllowed } = await import('../src/calendar/client.js');
    expect(() => assertAllowed('DELETE', `${BASE}/abcdefgh0123?sendUpdates=none`, false)).not.toThrow();
    for (const u of [`${BASE}/abcdefgh0123`, `${BASE}/abcdefgh0123?sendUpdates=all`, `${BASE}?sendUpdates=none`, `${BASE}/UPPER?sendUpdates=none`]) expect(() => assertAllowed('DELETE', u, false), u).toThrow();
  });
});

describe('sheet create', () => {
  it('a card with title and columns first; created once after Yes; the reply has the link and says sharing is up to the student', async () => {
    const t = await setup();
    const card = await t.say("make a sheet DSA class 1 Dec | Name, Roll no, =HYPERLINK(\"x\"), Present");
    expect(card.kind).toBe('interactive');
    expect(card.body).toContain('Create a new Google Sheet in your Drive?\nTitle: DSA class 1 Dec\nColumns: Name | Roll no | HYPERLINK("x") | Present');
    expect(card.body).toContain(SHEET_CREATE_FOOTER);
    expect(t.sheets.calls.filter((c) => c === 'POST create')).toHaveLength(0); // nothing before Yes
    const reply = await t.press('yes');
    expect(t.sheets.calls.filter((c) => c === 'POST create')).toHaveLength(1);
    const [id, book] = [...t.sheets.books.entries()].at(-1)!;
    expect(book.title).toBe('DSA class 1 Dec');
    expect(book.sheets[0]!.grid[0]).toEqual(['Name', 'Roll no', 'HYPERLINK("x")', 'Present']);
    expect(t.sheets.liveFormulas).toBe(0);
    expect(reply).toBe(`Created 'DSA class 1 Dec'. Only you can see it; to share it, use the Share button in Google Sheets. Open it:\nhttps://docs.google.com/spreadsheets/d/${id}/edit`);
  });
  it('without the Sheets scope: the reconnect line, no card, no call', async () => {
    const t = await setup({ scopes: ['openid', CALENDAR_EVENTS_OWNED] });
    expect((await t.say('make a sheet Notes | Topic')).body).toBe(LINES.sheetsReconnect);
    expect(t.h.store.approvals).toHaveLength(0);
    expect(t.sheets.calls).toEqual([]);
  });
  it('the prompt routes new forms to prepare_form_create (Forms API), not to a sheet', () => {
    expect(buildSystemPrompt({ name: null, facts: [], tasks: [], nowIST: 'x' })).toContain('A NEW form ("make a feedback form for today\'s class"): call prepare_form_create');
  });
});

describe('wit', () => {
  it('one tone block, on by default; WIT_ENABLED=false takes it out and asks for plain replies', () => {
    expect(testEnv().WIT_ENABLED).toBe(true);
    const on = buildSystemPrompt({ name: null, facts: [], tasks: [], nowIST: 'x' });
    expect(on).toContain(WIT_BLOCK);
    expect(WIT_BLOCK).toMatch(/One short quip at most, never at the student's expense/);
    expect(WIT_BLOCK).toMatch(/no jokes, for: errors and failed sends, approval cards/);
    expect(WIT_BLOCK).toMatch(/no jokes about deletions, health, or a deadline in trouble/);
    const off = buildSystemPrompt({ name: null, facts: [], tasks: [], nowIST: 'x', wit: false });
    expect(off).not.toContain('Dry wit');
    expect(off).toContain('No jokes or sarcasm: keep every reply plain.');
  });
  it('the flag reaches the model: WIT_ENABLED=false sends the plain prompt', async () => {
    const systems: string[] = [];
    const stub = new StubProvider();
    const spy: Provider = { name: 'stub', model: 'stub-1', call: (req: ModelRequest) => (systems.push(req.system), stub.call(req)) };
    const t = await setup({ provider: spy, env: { WIT_ENABLED: 'false' } });
    await t.say('hello');
    expect(systems.at(-1)).not.toContain('Dry wit');
  });
  it('error lines and the delete and sheet cards are fixed copy with no quip', async () => {
    const t = await setup();
    await t.say('calendar Placement talk @ friday 4pm');
    await t.press('yes');
    await t.say('delete my 4pm placement');
    const del = renderCard(t.h.store.approvals.at(-1)!).body;
    await t.say('make a sheet Notes | Topic');
    const sheet = renderCard(t.h.store.approvals.at(-1)!).body;
    for (const s of [del, sheet, DLINES.failed, DLINES.notSure, DLINES.none, SHEET_CREATE_UNSURE, LINES.failure, LINES.sheetsReconnect]) expect(s).not.toMatch(/Future you|painless|placeholder\. Send|probably|lol|😄/i);
  });
});
