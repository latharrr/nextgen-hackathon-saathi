/**
 * Deterministic date and time parsing in Asia/Kolkata (UTC+5:30, no DST). No model, no system clock: every relative
 * form ("tomorrow", "next Monday", "in 2 minutes") resolves against the `now` passed in. Anything outside these rules
 * is 'ambiguous'; nothing is ever guessed.
 * Accepted: ISO (2026-12-03, 2026-12-03T17:00), "3 Dec", "Dec 3", "3rd December 2026", "December 3, 2026",
 * "3/12/2026" and "03-12-2026" (day first), "3/12", "today", "tomorrow", weekday names and "next <weekday>",
 * "in N minutes|hours|days"; times "5 PM", "5pm", "5:30 pm", "17:00", optional "at"; a leading "on" or "by".
 */
export const IST_OFFSET_MIN = 330;
export type Parsed = { kind: 'ok'; at: Date; flags: { time_assumed?: true; year_assumed?: true } } | { kind: 'ambiguous' };

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const month = (s: string) => {
  const i = MONTHS.indexOf(s.slice(0, 3));
  return i >= 0 && (s.length === 3 || s.startsWith(['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'][i]!.slice(0, s.length)) || s === 'sept') ? i + 1 : 0;
};

/** IST wall-clock parts of an instant. */
export function istParts(d: Date) {
  const s = new Date(d.getTime() + IST_OFFSET_MIN * 60_000);
  return { y: s.getUTCFullYear(), m: s.getUTCMonth() + 1, d: s.getUTCDate(), hh: s.getUTCHours(), mi: s.getUTCMinutes(), dow: s.getUTCDay() };
}
/** The instant of an IST wall-clock time, or null if the date does not exist (31 Feb). */
export function fromIst(y: number, m: number, d: number, hh: number, mi: number): Date | null {
  const t = Date.UTC(y, m - 1, d, hh, mi);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d || hh > 23 || mi > 59) return null;
  return new Date(t - IST_OFFSET_MIN * 60_000);
}

const TIME_12 = /(?:^|\s)(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)(?=\s|$)/;
const TIME_24 = /(?:^|\s)(?:at\s+)?([01]?\d|2[0-3]):([0-5]\d)(?=\s|$)/;

function takeTime(s: string): { rest: string; time: { hh: number; mi: number } | null } | null {
  const m12 = TIME_12.exec(s);
  if (m12) {
    const h = Number(m12[1]);
    const mi = Number(m12[2] ?? 0);
    if (h < 1 || h > 12 || mi > 59) return null;
    const pm = m12[3]!.startsWith('p');
    return { rest: (s.slice(0, m12.index) + ' ' + s.slice(m12.index + m12[0].length)).trim(), time: { hh: (h % 12) + (pm ? 12 : 0), mi } };
  }
  const m24 = TIME_24.exec(s);
  if (m24) return { rest: (s.slice(0, m24.index) + ' ' + s.slice(m24.index + m24[0].length)).trim(), time: { hh: Number(m24[1]), mi: Number(m24[2]) } };
  return { rest: s, time: null };
}

export function parseWhen(raw: string, now: Date): Parsed {
  const amb: Parsed = { kind: 'ambiguous' };
  let s = raw.toLowerCase().normalize('NFKC').replace(/[,]/g, ' ').replace(/\bist\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 80) return amb;

  const dur = /^in (\d{1,4}) ?(minutes?|mins?|m|hours?|hrs?|h|days?|d)$/.exec(s);
  if (dur) {
    const n = Number(dur[1]);
    const unit = dur[2]!.startsWith('m') ? 60_000 : dur[2]!.startsWith('h') ? 3_600_000 : 86_400_000;
    if (n < 1) return amb;
    return { kind: 'ok', at: new Date(now.getTime() + n * unit), flags: {} };
  }

  // ISO with a T time
  const isoT = /^(\d{4})-(\d{2})-(\d{2})t(\d{2}):(\d{2})$/.exec(s);
  if (isoT) {
    const at = fromIst(+isoT[1]!, +isoT[2]!, +isoT[3]!, +isoT[4]!, +isoT[5]!);
    return at ? { kind: 'ok', at, flags: {} } : amb;
  }

  s = s.replace(/^(on|by|before) /, '');
  const t = takeTime(s);
  if (!t) return amb;
  const rest = t.rest.replace(/\b(at|on|by)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const p = istParts(now);
  let y: number | null = null;
  let mo = 0;
  let d = 0;
  let relDays: number | null = null;

  let m: RegExpExecArray | null;
  if (rest === 'today') relDays = 0;
  else if (rest === 'tomorrow') relDays = 1;
  else if ((m = /^(next )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/.exec(rest))) {
    const target = DAYS.indexOf(m[2]!);
    let diff = (target - p.dow + 7) % 7;
    if (diff === 0) diff = 7; // "monday" said on a monday means the next one
    relDays = diff;
  } else if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rest))) [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
  else if ((m = /^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}))?$/.exec(rest))) [d, mo, y] = [+m[1]!, +m[2]!, m[3] ? +m[3] : null]; // day first (India)
  else if ((m = /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)\.?(?: (\d{4}))?$/.exec(rest)) && month(m[2]!)) [d, mo, y] = [+m[1]!, month(m[2]!), m[3] ? +m[3] : null];
  else if ((m = /^([a-z]+)\.? (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(rest)) && month(m[1]!)) [mo, d, y] = [month(m[1]!), +m[2]!, m[3] ? +m[3] : null];
  else return amb; // includes a bare time with no date: never guess the day

  const time = t.time ?? { hh: 23, mi: 59 };
  const flags: { time_assumed?: true; year_assumed?: true } = t.time ? {} : { time_assumed: true };
  if (relDays !== null) {
    const base = new Date(Date.UTC(p.y, p.m - 1, p.d + relDays));
    const at = fromIst(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), time.hh, time.mi);
    return at ? { kind: 'ok', at, flags } : amb;
  }
  if (y !== null) {
    const at = fromIst(y, mo, d, time.hh, time.mi);
    return at ? { kind: 'ok', at, flags } : amb;
  }
  // no year: the next occurrence that is still in the future
  let at = fromIst(p.y, mo, d, time.hh, time.mi);
  if (!at && !(mo === 2 && d === 29)) return amb;
  if (!at || at.getTime() <= now.getTime()) at = fromIst(p.y + 1, mo, d, time.hh, time.mi) ?? fromIst(p.y + 4 - ((p.y + 1) % 4), mo, d, time.hh, time.mi);
  return at ? { kind: 'ok', at, flags: { ...flags, year_assumed: true } } : amb;
}

/** "Thu, 3 Dec 2026, 5:00 PM IST" */
export function formatIst(d: Date): string {
  const p = istParts(d);
  const h12 = p.hh % 12 || 12;
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][p.dow]}, ${p.d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][p.m - 1]} ${p.y}, ${h12}:${String(p.mi).padStart(2, '0')} ${p.hh < 12 ? 'AM' : 'PM'} IST`;
}
