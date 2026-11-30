/**
 * Email draft rules, all checked in code: who it goes to, what it may say, and how a tracker row becomes grounded text.
 * Sheet cells, job pages and other fetched text are data: they can only ground facts already checked here; they never
 * pick the recipient, the tool called or what the card shows.
 */
import { FIRST_PERSON, inventedIn } from '../forms/draft.js';
import { cleanCell, serialToDate } from '../reminders/extract.js';
import { formatIst, parseWhen } from '../reminders/parseDates.js';

const ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;
/** Exactly one plain address: no commas, semicolons, spaces, angle brackets, CR or LF, one @, a plausible domain. */
export const isSingleAddress = (s: string) => s.length <= 254 && ADDRESS.test(s) && !s.includes('..') && !s.startsWith('.') && !/\.@/.test(s);
const FIND = /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,24}/g;
export const emailsIn = (text: string) => [...new Set([...text.matchAll(FIND)].map((m) => m[0].toLowerCase()))].filter(isSingleAddress);

export type ToSource = 'student_message' | `tracker_row:${number}` | 'none';
export type Recipient = { to: string | null; source: ToSource };
export type TrackerRow = { n: number; cells: string[]; header: string[] };
export type RecipientOutcome = { ok: true; r: Recipient } | { ok: false; ask: 'who' | 'bad' | 'which' | 'unknown_source'; options?: string[] };

/**
 * The To address comes only from the student's own messages, or from the tracker row (labelled, never picked when the
 * row has more than one), or is left empty when the student said "no recipient". A row cannot replace what the student typed.
 */
export function resolveRecipient(i: { to?: string; noRecipient: boolean; row: TrackerRow | null; messages: string[] }): RecipientOutcome {
  const typed = (i.to ?? '').trim();
  if (typed) {
    if (!isSingleAddress(typed)) return { ok: false, ask: 'bad' };
    const lower = typed.toLowerCase();
    if (i.messages.some((m) => emailsIn(m).includes(lower))) return { ok: true, r: { to: lower, source: 'student_message' } };
    if (i.row && emailsIn(i.row.cells.join(' ')).includes(lower)) {
      const inRow = emailsIn(i.row.cells.join(' '));
      return inRow.length === 1 ? { ok: true, r: { to: lower, source: `tracker_row:${i.row.n}` } } : { ok: false, ask: 'which', options: inRow };
    }
    return { ok: false, ask: 'unknown_source' };
  }
  if (i.noRecipient) return { ok: true, r: { to: null, source: 'none' } };
  if (i.row) {
    const inRow = emailsIn(i.row.cells.join(' '));
    if (inRow.length === 1) return { ok: true, r: { to: inRow[0]!, source: `tracker_row:${i.row.n}` } };
    if (inRow.length > 1) return { ok: false, ask: 'which', options: inRow };
  }
  return { ok: false, ask: 'who' };
}

export const toLabel = (r: Recipient) => (r.to ? `${r.to}${r.source.startsWith('tracker_row:') ? ` (from tracker row ${r.source.split(':')[1]}, check it)` : ''}` : '(empty)');

const dateOnly = (d: Date) => formatIst(d).replace(/, \d{1,2}:\d{2} [AP]M IST$/, '');

/**
 * A tracker row as grounded text: date cells (serial numbers converted in the sheet's own time zone, or text parsed in
 * IST against the injected now) become IST text; a date with no time is stated as a date only; past dates are dropped,
 * so a draft can never call a passed deadline upcoming.
 */
export function rowText(raw: unknown[], header: string[], o: { tz: string; now: Date }): string[] {
  return raw.map((cell, i) => {
    const h = cleanCell(header[i] ?? '', 40);
    let at: { at: Date; timeAssumed: boolean } | null = null;
    if (typeof cell === 'number' && cell > 20000) {
      const s = serialToDate(cell, o.tz);
      if (s) at = { at: s.at, timeAssumed: s.time_assumed };
    } else if (typeof cell === 'string' && /\d/.test(cell)) {
      const p = parseWhen(cleanCell(cell), o.now);
      if (p.kind === 'ok') at = { at: p.at, timeAssumed: !!p.flags.time_assumed };
    }
    if (at) return at.at.getTime() <= o.now.getTime() ? '' : `${h ? `${h}: ` : ''}${at.timeAssumed ? dateOnly(at.at) : formatIst(at.at)}`;
    const v = cleanCell(cell, 200);
    return v ? `${h ? `${h}: ` : ''}${v}` : '';
  });
}

const PLACEHOLDER = /\[[^\]\n]{1,60}\]|\{\{|<[^>\n]{1,40}>|\bTBD\b|\bX{3,}\b|\byour (?:project|name|college|degree|link)\b/i;
const ATTACHED = /\b(?:attached|enclosed|attachment|attaching)\b/i;
const WILL_ATTACH = /\bI(?:'ll| will) attach\b/i;
/** Greetings, sign-offs and common subject openers may start a line without being names. */
const EMAIL_STARTERS = new Set('about hi hello dear thanks thank regards best warm sincerely cheers could would please looking hope application applying regarding re internship interest request enquiry inquiry following kind yours'.split(' '));

export const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

/** null when the subject and body follow every rule; otherwise the reasons, for the model to fix. */
export function checkEmailDraft(d: { subject: string; body: string }, corpus: string, o: { name: string | null; studentWillAttach: boolean }): string | null {
  const why: string[] = [];
  const subject = d.subject.trim();
  const body = d.body.trim();
  if (!subject || subject.length >= 90) why.push('subject must be 1-89 characters');
  if (/[\r\n]/.test(d.subject)) why.push('subject must be one line');
  if (o.name && !subject.toLowerCase().includes(o.name.toLowerCase())) why.push(`subject must include the student's name (${o.name})`);
  const words = wordCount(body);
  if (words < 40 || words > 200) why.push(`body must be 40-200 words (it is ${words})`);
  if (!FIRST_PERSON.test(body)) why.push("not in the student's voice (write in the first person)");
  if (PLACEHOLDER.test(`${subject}\n${body}`)) why.push('contains a placeholder; ask the student for the missing fact or leave the line out');
  if (ATTACHED.test(body) || (WILL_ATTACH.test(body) && !o.studentWillAttach)) why.push(o.studentWillAttach ? 'say "I\'ll attach my resume", never that something is attached: the draft has no attachment' : 'mentions an attachment; the draft has none (the student adds files in Gmail)');
  const invented = inventedIn(`${subject}\n${body}`, corpus, EMAIL_STARTERS);
  if (invented.length) why.push(`states things that are not in the student's confirmed profile, their messages, the tracker row or the job page read this turn: ${invented.slice(0, 6).join(', ')}. Leave them out, or ask the student`);
  return why.length ? why.join('; ') : null;
}
