/**
 * LPU Live notices: staff posts only, newest first, grouped by course, one short line each. All LPU Live text is
 * untrusted (anyone with an account can type anything, and "staff" is what the page says): it is shown to the student
 * under a fixed header, links are never fetched and are not shown raw, and none of it enters conversation history.
 */
import { createHash } from 'node:crypto';
import { MSG_BREAK } from '../whatsapp/limits.js';
import type { LpuGroup, LpuMessage } from './source.js';

export type Notice = { course: string; at: Date; text: string };
export const NOTICE_HEADER = 'From LPU Live (staff posts, not checked by Saathi):';
export const MAX_LINES = 12;
const DAY = 86_400_000;

/** Short course label: the group code when it looks like one (INT257), else the start of the title. */
export const courseLabel = (g: Pick<LpuGroup, 'code' | 'title'>) => {
  const code = g.code.trim().toUpperCase();
  return /^[A-Z]{2,5}[- ]?\d{2,4}[A-Z]?$/.test(code) ? code.replace(/\s/g, '') : oneLine(g.title, 24) || 'Group';
};
/** One line, control characters out, links replaced (never fetched, never shown raw), capped. */
export function oneLine(s: string, max = 140): string {
  const t = s.replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, '[link]').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/[<>`*_~]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
const shortDate = (d: Date) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' }).format(d);

/** Groups worth opening: active within the window (or unknown), most recent first, at most `max`. */
export function activeGroups(groups: LpuGroup[], now: Date, days: number, max: number): LpuGroup[] {
  const since = now.getTime() - days * DAY;
  return groups
    .filter((g) => !g.lastMessageAt || !(Date.parse(g.lastMessageAt) < since))
    .sort((a, b) => (Date.parse(b.lastMessageAt ?? '') || 0) - (Date.parse(a.lastMessageAt ?? '') || 0))
    .slice(0, max);
}

/** Staff messages newer than `since`, newest first. */
export function staffNotices(byGroup: { group: LpuGroup; messages: LpuMessage[] }[], since: Date): Notice[] {
  return byGroup
    .flatMap(({ group, messages }) => messages.filter((m) => m.role === 'staff' && m.text.trim()).map((m) => ({ course: courseLabel(group), at: new Date(m.sentAt), text: m.text })))
    .filter((n) => Number.isFinite(n.at.getTime()) && n.at.getTime() > since.getTime())
    .sort((a, b) => b.at.getTime() - a.at.getTime());
}

/** The reply: header, then up to 12 lines grouped by course (courses ordered by their newest post). */
export function noticeLines(notices: Notice[]): string {
  if (!notices.length) return 'No new staff posts on LPU Live in the last 7 days.';
  const order: string[] = [];
  for (const n of notices) if (!order.includes(n.course)) order.push(n.course);
  const sorted = order.flatMap((c) => notices.filter((n) => n.course === c));
  const shown = sorted.slice(0, MAX_LINES).map((n) => `${n.course}, ${shortDate(n.at)}: ${oneLine(n.text)}`);
  const more = sorted.length - shown.length;
  return [NOTICE_HEADER, [...shown, ...(more > 0 ? [`(+${more} more. Open LPU Live to see them all.)`] : [])].join('\n')].join(MSG_BREAK);
}

/** The alert marker: the newest staff post's time and a hash of it. Message text itself is never stored. */
export const noticeHash = (n: Notice) => createHash('sha256').update(`${n.course}|${n.at.toISOString()}|${n.text}`).digest('hex');
