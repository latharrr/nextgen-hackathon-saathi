/**
 * Calendar delete, only for events Saathi itself created (a calendar_events row of this student, state created, matched
 * by Google event id). prepare_calendar_delete (draft) finds the event from the student's own words and makes a card;
 * delete_calendar_event (commit, internal, never requestable by the model) runs only on the card's Yes and checks the
 * ownership again before the one DELETE call. An event Saathi did not make is never deleted: Saathi says so and links it.
 * Never edits or moves an event; deletes notify nobody (sendUpdates=none).
 */
import { z } from 'zod';
import { deleteEvent, getEvent, listUpcoming, type CalendarDeps, type GoogleEvent } from '../calendar/client.js';
import { CALENDAR_HOME, withAuthuser } from '../calendar/links.js';
import { whenLabel } from '../calendar/when.js';
import type { CalendarEventRow, Store } from '../db/store.js';
import { aadFor, decrypt } from '../oauth/tokenCrypto.js';
import { istParts, parseWhen } from '../reminders/parseDates.js';
import type { Tool, ToolCtx, ToolResult } from './registry.js';

type R = ToolResult;
const fixed = (reply: string, data: unknown = null): R => ({ ok: true, data, reply, endTurn: true });
const ONLY_TIME = /^\s*(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\s*$/i;
const STOP = new Set(['my', 'the', 'a', 'an', 'at', 'on', 'from', 'calendar', 'event', 'today', 'tomorrow', 'pm', 'am']);
const ymd = (d: Date) => {
  const p = istParts(d);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
};
export const DLINES = {
  footer: 'This deletes the event from your Google Calendar. Nobody is notified.',
  none: "I can only delete events I added to your calendar, and none of those match. You can delete it in Google Calendar:",
  gone: 'That event is already gone from your calendar.',
  failed: "That didn't work: Google Calendar refused the delete. The event is still there.",
  notSure: "I couldn't confirm the delete. Please check your calendar before asking again:",
  which: 'Which one? Tell me the time or the name:',
} as const;
export const notMineLine = (link: string) => `That event wasn't added by me, so I won't delete it. You can delete it in Google Calendar:\n${link}`;
export const deletedLine = (title: string, when: string) => `Deleted ${title}, ${when}, from your calendar. Nobody was notified.`;

type Mine = { row: CalendarEventRow; title: string; start: string | null; allDayDate: string | null };

/** Saathi's own events matching the student's words: a time alone matches that time of day, other time words a date (and time if given); title words narrow. */
export function matchEvents(mine: Mine[], words: { when_text?: string; title_words?: string }, now: Date): Mine[] {
  let out = mine.filter((m) => Date.parse(m.start ?? `${m.allDayDate}T23:59:00+05:30`) >= now.getTime() - 86_400_000);
  const w = words.when_text?.trim();
  if (w) {
    const t = ONLY_TIME.exec(w);
    if (t && (t[3] || t[2])) {
      const h24 = t[3] ? (Number(t[1]) % 12) + (t[3].toLowerCase() === 'pm' ? 12 : 0) : Number(t[1]);
      const mi = Number(t[2] ?? 0);
      out = out.filter((m) => m.start && istParts(new Date(m.start)).hh === h24 && istParts(new Date(m.start)).mi === mi);
    } else {
      const p = parseWhen(w, now);
      if (p.kind !== 'ok') return [];
      out = out.filter((m) => (m.start ? ymd(new Date(m.start)) === ymd(p.at) && (p.flags.time_assumed || Date.parse(m.start) === p.at.getTime()) : m.allDayDate === ymd(p.at)));
    }
  }
  const tw = (words.title_words ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((x) => x.length > 1 && !STOP.has(x));
  if (tw.length) {
    const byTitle = out.filter((m) => tw.every((x) => m.title.toLowerCase().includes(x)));
    // words like "class" may not be in the title: they only narrow when something still matches
    if (byTitle.length || !w) out = byTitle;
  }
  return out;
}

export function calendarDeleteTools(cal: CalendarDeps, now: () => Date, scoped: (ctx: ToolCtx) => Promise<boolean>, consent: (ctx: ToolCtx) => Promise<R>): Tool[] {
  const titleOf = (studentId: string, r: CalendarEventRow) => {
    try {
      return decrypt(cal.google.cfg.key, r.title_enc, aadFor(studentId, `calendar_event:${r.approval_id}`));
    } catch {
      return '(untitled event)';
    }
  };
  const linkFor = async (db: Store, studentId: string, link: string | null) => withAuthuser(link ?? CALENDAR_HOME, (await db.getOAuthTokens(studentId, 'google'))?.google_email ?? null);

  const prepare: Tool<{ when_text?: string; title_words?: string }> = {
    name: 'prepare_calendar_delete',
    description: "The student asked to delete a calendar event ('delete my 5pm class'). Pass their own words: when_text (the time words) and/or title_words. Only events Saathi added can be deleted; the server finds the event and makes the Yes/Edit/No card, or says it was not added by Saathi.",
    level: 'draft',
    idempotent: true,
    input: z.object({ when_text: z.string().max(80).optional(), title_words: z.string().max(120).optional() }).strict().refine((i) => !!(i.when_text?.trim() || i.title_words?.trim()), 'give when_text or title_words'),
    audit: (_i, r) => ({ input: '(delete request)', result: r.ok ? `ok ${String((r.data as { status?: string })?.status ?? '')}` : String(r.error) }),
    run: async (ctx, i) => {
      if (!(await scoped(ctx))) return consent(ctx);
      const t = now();
      const mine: Mine[] = (await ctx.db.listCreatedEvents(ctx.studentId, 50)).map((row) => ({ row, title: titleOf(ctx.studentId, row), start: row.start_at, allDayDate: row.all_day_date }));
      let found = matchEvents(mine, i, t);
      // drop the ones already deleted in Google (a second delete request, or the student deleted it by hand)
      if (found.length === 1) {
        const g = await getEvent(cal, ctx.studentId, found[0]!.row.google_event_id, ctx.signal);
        if ((g.ok && g.event.status === 'cancelled') || (!g.ok && g.missing)) return fixed(DLINES.gone, { status: 'gone' });
      }
      if (found.length > 1) {
        found = found.slice(0, 5);
        return fixed([DLINES.which, ...found.map((m) => `• ${m.title}, ${whenLabel(m)}`)].join('\n'), { status: 'which', count: found.length });
      }
      if (!found.length) {
        // an event Saathi did not make: say so and link to it (only when listing is on; never deleted)
        if (cal.listEnabled) {
          const g = await listUpcoming(cal, ctx.studentId, t, ctx.signal);
          if (g.ok) {
            const asMine = (e: GoogleEvent): Mine => ({ row: { google_event_id: e.id } as CalendarEventRow, title: e.summary, start: e.start && e.start.length > 10 ? e.start : null, allDayDate: e.start && e.start.length === 10 ? e.start : null });
            const theirs = matchEvents(g.events.filter((e) => !mine.some((m) => m.row.google_event_id === e.id)).map(asMine), i, t);
            const hit = theirs.length ? g.events.find((e) => e.id === theirs[0]!.row.google_event_id) : null;
            if (hit) return fixed(notMineLine(await linkFor(ctx.db, ctx.studentId, hit.htmlLink)), { status: 'not_saathi' });
          }
        }
        return fixed(`${DLINES.none}\n${await linkFor(ctx.db, ctx.studentId, null)}`, { status: 'none' });
      }
      const m = found[0]!;
      const a = await ctx.requestApproval({ tool: 'delete_calendar_event', action: 'delete', target: 'Google Calendar', payload: { eventId: m.row.google_event_id, title: m.title.slice(0, 120), start: m.start, allDayDate: m.allDayDate }, kind: 'action' });
      return a.ok ? { ok: true, data: { status: 'card sent; nothing deleted yet', ref: a.ref }, approvalId: a.approvalId } : { ok: false, data: null, error: a.error };
    },
  };

  const del: Tool<{ approvalId: string; action: 'delete'; target?: string; payload: { eventId: string; title: string; start: string | null; allDayDate: string | null } }> = {
    name: 'delete_calendar_event',
    description: 'internal: delete one event Saathi created, after an approved card',
    level: 'commit',
    idempotent: true,
    requestable: false, // only prepare_calendar_delete makes this card
    input: z.object({ approvalId: z.string().uuid(), action: z.literal('delete'), target: z.literal('Google Calendar').optional(), payload: z.object({ eventId: z.string().regex(/^[a-v0-9]{5,1024}$/), title: z.string().min(1).max(120), start: z.string().datetime().nullable(), allDayDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() }).strict() }).strict(),
    // the card can only name an event this student's Saathi created
    prepare: async (c, req) => {
      const p = req.payload as { eventId?: unknown };
      if (typeof p.eventId !== 'string' || !(await c.db.getCreatedEventByGoogleId(c.studentId, p.eventId))) return { ok: false, error: 'not_saathi_event: only events Saathi added can be deleted' };
      return { ok: true, payload: req.payload, target: 'Google Calendar' };
    },
    describe: (r) => String((r.proof as { line?: string } | undefined)?.line ?? DLINES.failed),
    describeFailure: (r) => (r.error === 'not_saathi_event' ? "That event wasn't added by me, so I didn't delete it." : r.error === 'delete_unknown' ? `${DLINES.notSure}\n${CALENDAR_HOME}` : r.error === 'calendar_consent' ? null : DLINES.failed),
    run: async (ctx, i) => {
      if (!(await ctx.db.getCreatedEventByGoogleId(ctx.studentId, i.payload.eventId))) return { ok: false, data: null, error: 'not_saathi_event' };
      const out = await deleteEvent(cal, ctx.studentId, i.payload.eventId, ctx.signal);
      if (out.kind === 'scope') return { ok: false, data: null, error: 'calendar_consent' };
      if (out.kind === 'unknown') return { ok: false, data: null, error: 'delete_unknown' };
      if (out.kind === 'failed') return { ok: false, data: null, error: 'delete_failed' };
      const line = out.kind === 'gone' ? DLINES.gone : deletedLine(i.payload.title, whenLabel(i.payload));
      return { ok: true, data: { state: out.kind }, proof: { state: out.kind, line } };
    },
  };
  return [prepare, del] as Tool[];
}
