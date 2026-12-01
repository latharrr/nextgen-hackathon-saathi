/** Fixed reminder copy (Phase 5 spec). */
import { formatIst } from './parseDates.js';
import { leadLabel, timeLeftLabel } from './schedule.js';

export const RLINES = {
  offer: "Want reminders for these? Say 'yes remind me' and I'll message you 1 day and 2 hours before each.",
  off: "Reminders are off. Say 'start reminders' to turn them back on.",
  on: 'Reminders are on again.',
  past: 'That time has already passed. Give me a future date.',
  noTracker: 'Send me your tracker link first: remember tracker <url>.',
  windowClosed: 'Saathi has a reminder for you. Reply to this message to see it.',
  nextStep: "Say 'fill this form' with the link and I'll start.",
} as const;

/** "Call my friends" -> "call your friends": the student's own words, spoken back naturally. */
const toAction = (title: string) =>
  title
    .trim()
    .replace(/\bmy\b/gi, (m) => (m.startsWith('M') ? 'Your' : 'your'))
    .replace(/^./, (c) => c.toLowerCase());

/** Firing now: one short natural line, no date clutter. Firing ahead: title plus when it is due. */
export const reminderLine = (title: string, due: Date, sentAt: Date) => {
  const left = timeLeftLabel(due, sentAt);
  return left === 'now' ? `Time to ${toAction(title)}.` : `Reminder: ${title} is due ${formatIst(due)} (${left}).`;
};
export const createdLine = (sendsSet: string, title: string, due: Date) => `Done. I'll remind you ${sendsSet} before ${title} (${formatIst(due)}). (I'll message you if you've chatted in the last 24 h.)`;
export const unclearLine = (title: string) => `I'm not sure of the date for ${title}. What exact date and time should I use?`;
export const cancelledLine = (title: string) => `Cancelled the reminder for ${title}.`;

/** "1 day and 2 hours", or "in 2 minutes" for a lead-0 send coming up within the hour. */
export function sendsSet(leads: number[], due: Date, now: Date): string {
  const parts = leads.filter((l) => l > 0).sort((a, b) => b - a).map((l) => leadLabel(l).replace(/^in /, ''));
  if (leads.includes(0)) {
    const mins = Math.round((due.getTime() - now.getTime()) / 60_000);
    parts.push(mins <= 60 ? `in ${mins} minute${mins === 1 ? '' : 's'}` : 'at the time');
  }
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] ?? 'no time left';
}
