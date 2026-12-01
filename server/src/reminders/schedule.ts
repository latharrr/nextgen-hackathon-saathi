/** Lead-time expansion and quiet-hours shifting (IST). Pure functions: `now` is always passed in. */
import { fromIst, istParts } from './parseDates.js';

export type Quiet = { start: number; end: number } | null; // IST hours, e.g. 23-07; null = off
export type PlannedSend = { lead_minutes: number; send_at: Date };

/** "23-07" -> { start: 23, end: 7 }; "off" -> null. */
export function parseQuiet(v: string): Quiet {
  if (/^off$/i.test(v.trim())) return null;
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(v.trim());
  if (!m || +m[1]! > 23 || +m[2]! > 23 || m[1] === m[2]) throw new Error('REMINDER_QUIET_HOURS must be "HH-HH" (IST) or "off"');
  return { start: +m[1]!, end: +m[2]! };
}

const inQuiet = (h: number, q: NonNullable<Quiet>) => (q.start > q.end ? h >= q.start || h < q.end : h >= q.start && h < q.end);
/** The instant falls in the IST quiet window. */
export const isQuiet = (at: Date, q: Quiet) => !!q && inQuiet(istParts(at).hh, q);

/**
 * A send inside the quiet window moves to the window's end, never past the deadline. If the window ends after the
 * deadline, the send moves to the last minute before the window started (when that is still in the future), else null.
 */
export function shiftForQuiet(at: Date, due: Date, q: Quiet, now: Date): Date | null {
  if (!q) return at;
  const p = istParts(at);
  if (!inQuiet(p.hh, q)) return at;
  const day = (offset: number) => new Date(Date.UTC(p.y, p.m - 1, p.d + offset));
  const endDay = q.start > q.end && p.hh >= q.start ? day(1) : day(0); // the window ends the next morning when it started tonight
  const end = fromIst(endDay.getUTCFullYear(), endDay.getUTCMonth() + 1, endDay.getUTCDate(), q.end, 0)!;
  if (end.getTime() <= due.getTime()) return end;
  const startDay = q.start > q.end && p.hh < q.end ? day(-1) : day(0);
  const before = new Date(fromIst(startDay.getUTCFullYear(), startDay.getUTCMonth() + 1, startDay.getUTCDate(), q.start, 0)!.getTime() - 60_000);
  return before.getTime() > now.getTime() ? before : null;
}

/**
 * The sends for one reminder: each lead (minutes before the deadline) still in the future, plus a lead-0 send at the
 * deadline itself for manual reminders. Quiet hours shift each; a send that cannot be placed is dropped and reported.
 */
export function planSends(due: Date, leads: number[], now: Date, o: { lead0: boolean; quiet: Quiet }): { sends: PlannedSend[]; quietDropped: number[] } {
  const all = [...new Set([...leads.filter((l) => l > 0), ...(o.lead0 ? [0] : [])])].sort((a, b) => b - a);
  const sends: PlannedSend[] = [];
  const quietDropped: number[] = [];
  for (const lead of all) {
    const at = new Date(due.getTime() - lead * 60_000);
    if (at.getTime() <= now.getTime()) continue;
    const shifted = shiftForQuiet(at, due, o.quiet, now);
    const same = shifted && sends.find((s) => s.send_at.getTime() === shifted.getTime());
    if (same) {
      // two leads moved to the same slot by quiet hours: one message, from the lead closest to the deadline
      quietDropped.push(same.lead_minutes);
      same.lead_minutes = lead;
    } else if (shifted) sends.push({ lead_minutes: lead, send_at: shifted });
    else quietDropped.push(lead);
  }
  return { sends, quietDropped };
}

/** "(now | in 1 day | in 2 hours)" from the real time left, so a send moved by quiet hours still tells the truth. */
export function timeLeftLabel(due: Date, at: Date): string {
  const m = Math.round((due.getTime() - at.getTime()) / 60_000);
  if (m <= 1) return 'now';
  if (Math.abs(m - 1440) <= 5) return 'in 1 day';
  if (m >= 2880) return `in ${Math.round(m / 1440)} days`;
  if (m >= 1440) return `in ${Math.round(m / 60)} hours`;
  if (m >= 60) return `in ${Math.round(m / 60)} hour${Math.round(m / 60) === 1 ? '' : 's'}`;
  return `in ${m} minutes`;
}

export const leadLabel = (lead: number) =>
  lead === 0 ? 'now' : lead % 1440 === 0 ? `in ${lead / 1440} day${lead === 1440 ? '' : 's'}` : lead % 60 === 0 ? `in ${lead / 60} hour${lead === 60 ? '' : 's'}` : `in ${lead} minutes`;
