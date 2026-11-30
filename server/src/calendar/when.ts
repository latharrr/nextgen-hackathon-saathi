/**
 * Event time from the student's words, via the Phase 5 parser (IST, injected now, never the system clock).
 * A date without a time becomes an all-day event: Saathi never invents a time.
 */
import { formatIst, istParts, parseWhen } from '../reminders/parseDates.js';

export type When =
  | { kind: 'timed'; start: string; end: string; durationMinutes: number }
  | { kind: 'allday'; date: string; endDate: string }
  | { kind: 'past' }
  | { kind: 'ambiguous' };

const ymd = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
export const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

export function resolveWhen(text: string, now: Date, durationMinutes = 30): When {
  const p = parseWhen(text, now);
  if (p.kind !== 'ok') return { kind: 'ambiguous' };
  if (p.flags.time_assumed) {
    const d = istParts(p.at);
    const date = ymd(d.y, d.m, d.d);
    const t = istParts(now);
    return date < ymd(t.y, t.m, t.d) ? { kind: 'past' } : { kind: 'allday', date, endDate: nextDay(date) };
  }
  if (p.at.getTime() <= now.getTime()) return { kind: 'past' };
  return { kind: 'timed', start: p.at.toISOString(), end: new Date(p.at.getTime() + durationMinutes * 60_000).toISOString(), durationMinutes };
}

/** "Thu, 3 Dec 2026, 5:00 PM IST" or "Thu, 3 Dec 2026 (all day)". */
export function whenLabel(p: { start: string | null; allDayDate: string | null }): string {
  if (p.start) return formatIst(new Date(p.start));
  const d = new Date(`${p.allDayDate}T00:00:00Z`);
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()]}, ${d.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]} ${d.getUTCFullYear()} (all day)`;
}
