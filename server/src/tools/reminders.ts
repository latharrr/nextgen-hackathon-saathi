/**
 * Job 6: deadlines and reminders. Reminders only ever message the student themselves, so they need no approval card;
 * nothing here sends, submits or edits anything outward. The server decides what gets scheduled: tracker reminders
 * come only from the server's own scan (deadline_scans), accepted only by the student's own "yes remind me" while the
 * offer is open; the model cannot add or change a deadline. Sheet cell text is data, copied as short strings only.
 */
import { z } from 'zod';
import type { ScanCandidate, Store } from '../db/store.js';
import { cancelledLine, createdLine, RLINES, sendsSet, unclearLine } from '../reminders/copy.js';
import { cleanCell, extractDeadlines } from '../reminders/extract.js';
import { formatIst, parseWhen } from '../reminders/parseDates.js';
import { planSends, type Quiet } from '../reminders/schedule.js';
import { getMeta, getRawValues, hasSheetsScope, type SheetsDeps } from '../sheets/client.js';
import { a1, startRowOf } from '../sheets/ranges.js';
import { normAlias } from './sheetTools.js';
import type { Tool, ToolCtx, ToolResult } from './registry.js';

export type RemindersDeps = { sheets: SheetsDeps | null; leads: number[]; quiet: Quiet; maxActive: number; readMaxRows: number; now: () => Date };
type R = ToolResult;

const OFFER_MINUTES = 30;
const YES_REMIND = /^\s*yes,?\s+remind\s+me\s*[.!]?\s*$/i;
const fixed = (reply: string, data: unknown = null): R => ({ ok: true, data, reply, endTurn: true });
/** Audit rows: counts and outcomes only, never reminder titles. */
const audit = (input: unknown, r: R) => {
  const i = (input ?? {}) as Record<string, unknown>;
  const keys = Object.entries(i).map(([k, v]) => `${k}${typeof v === 'string' ? ` ${v.length} chars` : Array.isArray(v) ? ` ${v.length}` : ''}`).join(' ');
  const d = (r.data ?? {}) as { created?: number; candidates?: number; ambiguous?: number; past?: number; cancelled?: boolean };
  return { input: keys || '(none)', result: r.ok ? `ok ${JSON.stringify(d).slice(0, 120)}` : String(r.error).split(':')[0]! };
};

export function reminderTools(d: RemindersDeps): Tool[] {
  const capOk = async (db: Store, studentId: string, adding: number) => (await db.countActiveReminders(studentId)) + adding <= d.maxActive;
  const overCap = (): R => ({ ok: false, data: null, error: `reminder_cap: at most ${d.maxActive} active reminders; ask the student to cancel some first` });

  const scan: Tool<{ alias?: string }> = {
    name: 'scan_tracker_deadlines',
    description: "Find deadlines in the student's remembered tracker sheet (alias 'tracker' unless they name another). Saathi replies with the list and offers reminders itself.",
    level: 'read',
    idempotent: true,
    audit,
    input: z.object({ alias: z.string().min(1).max(60).optional() }).strict(),
    run: async (ctx, i) => {
      const row = await ctx.db.getSheetByAlias(ctx.studentId, normAlias(i.alias ?? 'tracker'));
      if (!row) return fixed(RLINES.noTracker);
      if (!d.sheets) return { ok: false, data: null, error: 'google_not_configured: Google is not set up on this server yet' };
      if (!(await hasSheetsScope(d.sheets, ctx.studentId))) return { ok: false, data: null, error: 'missing_scope' };
      const meta = await getMeta(d.sheets, ctx.studentId, row.spreadsheet_id, ctx.signal);
      if (!meta.ok) return { ok: false, data: null, error: `${meta.code}: Saathi can't open the tracker` };
      const sheet = meta.data.sheets[0]?.title;
      if (!sheet) return fixed(`No deadlines found in '${cleanCell(meta.data.title, 80)}'.`);
      const v = await getRawValues(d.sheets, ctx.studentId, row.spreadsheet_id, a1(sheet, `A1:Z${d.readMaxRows}`), ctx.signal);
      if (!v.ok) return { ok: false, data: null, error: `${v.code}: Saathi can't read the tracker` };
      const now = d.now();
      const ex = extractDeadlines(v.data.values, { tz: meta.data.timeZone ?? 'Asia/Kolkata', now, firstRow: startRowOf(v.data.range) || 1 });
      const candidates: ScanCandidate[] = ex.candidates.map((c) => ({ ...c, source_ref: `${row.spreadsheet_id}:${c.row}` }));
      const title = cleanCell(meta.data.title, 80);
      const lines = candidates.length ? [`Deadlines in '${title}':`, ...candidates.map((c) => `• ${c.title}: ${formatIst(new Date(c.due_at))}${c.flags.includes('time_assumed') ? ' (no time given, end of day)' : ''} (row ${c.row})`)] : [`No upcoming deadlines found in '${title}'.`];
      if (ex.ambiguous.length) lines.push('Not sure about these:', ...ex.ambiguous.map((a) => `• ${a.title} (row ${a.row}): "${a.raw}"`));
      if (ex.past.length) lines.push('Already passed:', ...ex.past.map((p) => `• ${p.title}: ${formatIst(new Date(p.due_at))} (row ${p.row})`));
      if (candidates.length) {
        await ctx.db.saveDeadlineScan(ctx.studentId, candidates, new Date(now.getTime() + OFFER_MINUTES * 60_000).toISOString());
        lines.push(RLINES.offer);
      }
      return fixed(lines.join('\n'), { candidates: candidates.length, ambiguous: ex.ambiguous.length, past: ex.past.length, offerOpen: candidates.length > 0 });
    },
  };

  const createMany: Tool<{ candidates?: { row: number; due_at: string }[] }> = {
    name: 'create_reminders',
    description:
      "Create reminders for the deadlines from the last tracker scan. Call it only when the student has just said 'yes remind me'. The server checks that and uses its own scan; candidates (optional) may only narrow it to some rows.",
    level: 'draft',
    idempotent: true,
    audit,
    input: z.object({ candidates: z.array(z.object({ row: z.number().int().min(1), due_at: z.string().max(40) }).strict()).max(50).optional() }).strict(),
    run: async (ctx, i) => {
      const said = await ctx.db.messageText(ctx.studentId, ctx.waMessageId);
      if (!said || !YES_REMIND.test(said)) return { ok: false, data: null, error: "not_accepted: create reminders only after the student's own message 'yes remind me'" };
      const now = d.now();
      const offer = await ctx.db.latestOpenDeadlineScan(ctx.studentId, now);
      if (!offer) return { ok: false, data: null, error: 'no_open_offer: there is no open reminder offer (scans expire after 30 minutes); scan the tracker again' };
      let chosen = offer.candidates;
      if (i.candidates) {
        const bad = i.candidates.filter((c) => !offer.candidates.some((o) => o.row === c.row && Date.parse(o.due_at) === Date.parse(c.due_at)));
        if (bad.length) return { ok: false, data: null, error: `not_in_scan: rows ${bad.map((b) => b.row).join(', ')} are not deadlines from the last scan; only the scanned deadlines can be used` };
        chosen = offer.candidates.filter((o) => i.candidates!.some((c) => c.row === o.row));
      }
      const fresh = [];
      for (const c of chosen) {
        const plan = planSends(new Date(c.due_at), d.leads, now, { lead0: false, quiet: d.quiet });
        fresh.push({ c, plan });
      }
      if (!(await capOk(ctx.db, ctx.studentId, fresh.length))) return overCap();
      const lines: string[] = [];
      let created = 0;
      for (const { c, plan } of fresh) {
        const due = new Date(c.due_at);
        if (!plan.sends.length) {
          lines.push(`${c.title} (${formatIst(due)}) is too close for a reminder.`);
          continue;
        }
        const r = await ctx.db.createReminder(ctx.studentId, { title: c.title, due_at: c.due_at, source: 'tracker', source_ref: c.source_ref }, plan.sends.map((s) => ({ lead_minutes: s.lead_minutes, send_at: s.send_at.toISOString() })));
        if (r.created) created++;
        lines.push(createdLine(sendsSet(plan.sends.map((s) => s.lead_minutes), due, now), c.title, due));
      }
      await ctx.db.closeDeadlineScan(offer.id, ctx.studentId);
      return fixed(lines.join('\n'), { created });
    },
  };

  const createOne: Tool<{ title: string; when_text: string }> = {
    name: 'create_reminder',
    description:
      'Create one reminder from what the student asked ("remind me to submit the Acme form on Dec 3 at 5 PM", "... in 2 minutes"). Pass the exact time words in when_text; the server parses them in IST and never guesses.',
    level: 'draft',
    idempotent: false,
    audit,
    input: z.object({ title: z.string().min(1).max(200), when_text: z.string().min(1).max(80) }).strict(),
    run: async (ctx, i) => {
      const title = cleanCell(i.title);
      if (!title) return { ok: false, data: null, error: 'title is empty' };
      const now = d.now();
      const p = parseWhen(i.when_text, now);
      if (p.kind === 'ambiguous') return fixed(unclearLine(title), { status: 'unclear' });
      if (p.at.getTime() <= now.getTime()) return fixed(RLINES.past, { status: 'past' });
      if (!(await capOk(ctx.db, ctx.studentId, 1))) return overCap();
      const plan = planSends(p.at, d.leads, now, { lead0: true, quiet: d.quiet });
      if (!plan.sends.length) return fixed(RLINES.past, { status: 'no_send_possible' });
      const r = await ctx.db.createReminder(ctx.studentId, { title, due_at: p.at.toISOString(), source: 'manual', source_ref: null }, plan.sends.map((s) => ({ lead_minutes: s.lead_minutes, send_at: s.send_at.toISOString() })));
      return fixed(createdLine(sendsSet(plan.sends.map((s) => s.lead_minutes), p.at, now), title, p.at), { created: 1, id: r.id, due: formatIst(p.at), flags: Object.keys(p.flags) });
    },
  };

  const list: Tool<Record<string, never>> = {
    name: 'list_reminders',
    description: "The student's active reminders with their IST times.",
    level: 'read',
    idempotent: true,
    audit,
    input: z.object({}).strict(),
    run: async (ctx) => {
      const now = d.now().getTime();
      const rows = (await ctx.db.listReminders(ctx.studentId)).filter((r) => Date.parse(r.due_at) > now); // active only (the store), and not past due
      const off = (await ctx.db.remindersOptedOut(ctx.studentId)) ? [RLINES.off] : [];
      if (!rows.length) return fixed(['You have no reminders.', ...off].join('\n'), { count: 0 });
      return fixed(['Your reminders:', ...rows.map((r) => `• ${r.title}: ${formatIst(new Date(r.due_at))}`), ...off].join('\n'), { count: rows.length });
    },
  };

  const cancel: Tool<{ id_or_title: string }> = {
    name: 'cancel_reminder',
    description: 'Cancel one of the student\'s reminders by id or by (part of) its title. If several match, Saathi asks which.',
    level: 'draft',
    idempotent: true,
    audit,
    input: z.object({ id_or_title: z.string().min(1).max(200) }).strict(),
    run: async (ctx, i) => {
      const q = i.id_or_title.trim().toLowerCase().replace(/^(the|my)\s+/, '').replace(/\s+reminder$/, '');
      const rows = await ctx.db.listReminders(ctx.studentId);
      const byId = rows.filter((r) => q.length >= 6 && r.id.startsWith(q));
      const matches = byId.length ? byId : rows.filter((r) => r.title.toLowerCase().includes(q));
      if (!matches.length) return { ok: false, data: null, error: 'no active reminder matches that' };
      if (matches.length > 1) return fixed(['Which one?', ...matches.map((r) => `• ${r.title}: ${formatIst(new Date(r.due_at))}`)].join('\n'), { matches: matches.length });
      await ctx.db.cancelReminder(ctx.studentId, matches[0]!.id);
      return fixed(cancelledLine(matches[0]!.title), { cancelled: true });
    },
  };

  const pause: Tool<{ paused: boolean }> = {
    name: 'set_reminders_paused',
    description: "Turn the student's own reminder messages off ('stop reminders', paused true) or back on ('start reminders', paused false).",
    level: 'draft',
    idempotent: true,
    audit,
    input: z.object({ paused: z.boolean() }).strict(),
    run: async (ctx: ToolCtx, i) => {
      await ctx.db.setRemindersOptedOut(ctx.studentId, i.paused);
      return fixed(i.paused ? RLINES.off : RLINES.on, { paused: i.paused });
    },
  };

  return [scan, createMany, createOne, list, cancel, pause] as Tool[];
}
