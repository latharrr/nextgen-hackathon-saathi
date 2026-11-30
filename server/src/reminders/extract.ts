/**
 * Tracker rows -> candidate deadlines. Cell text is untrusted data: this file only parses dates and copies short,
 * cleaned strings (max 120 characters). It never interprets what a cell says.
 * Date cells arrive as serial numbers (read with UNFORMATTED_VALUE + SERIAL_NUMBER) and are converted in the
 * sheet's own time zone; only cells that are text go through parseDates.ts. This avoids reading a US-locale
 * "12/3/2026" (3 December) as 12 March.
 */
import { parseWhen } from './parseDates.js';

export type Candidate = { title: string; due_at: string; row: number; flags: string[] };
export type Extracted = { candidates: Candidate[]; ambiguous: { title: string; row: number; raw: string }[]; past: Candidate[]; title_column: string | null; deadline_column: string | null };

const DEADLINE = /\b(deadline|due|closes|closing|last date|apply by|date)\b/i;
const TITLE = ['company', 'role', 'name', 'title', 'task'];
const DONE = /\b(applied|done|rejected|closed|submitted|withdrawn|completed|offer)\b/i;
export const cleanCell = (v: unknown, max = 120) => String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Offset (minutes) of a time zone at an instant, from Intl (no library). */
function tzOffsetMin(tz: string, at: Date): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return (Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - at.getTime()) / 60_000;
}

/** Sheets serial (days since 1899-12-30, local wall time of the sheet) -> instant. A whole number is a date only. */
export function serialToDate(serial: number, tz: string): { at: Date; time_assumed: boolean } | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2_958_465) return null;
  const dateOnly = Number.isInteger(serial);
  const wallMs = Math.round((serial + (dateOnly ? (23 * 60 + 59) / 1440 : 0)) * 86_400_000) + Date.UTC(1899, 11, 30);
  let guess = wallMs - tzOffsetMin(tz, new Date(wallMs)) * 60_000;
  guess = wallMs - tzOffsetMin(tz, new Date(guess)) * 60_000; // second pass settles DST edges
  return { at: new Date(guess), time_assumed: dateOnly };
}

export function extractDeadlines(rows: unknown[][], o: { tz: string; now: Date; firstRow?: number }): Extracted {
  const out: Extracted = { candidates: [], ambiguous: [], past: [], title_column: null, deadline_column: null };
  const h = rows.findIndex((r) => r.filter((c) => typeof c === 'string' && c.trim()).length >= 2);
  if (h < 0) return out;
  const header = rows[h]!.map((c) => cleanCell(c, 60).toLowerCase());
  const dl = header.findIndex((x) => DEADLINE.test(x));
  if (dl < 0) return out;
  const titleCol = TITLE.map((t) => header.findIndex((x) => x.includes(t))).find((i) => i >= 0) ?? -1;
  const statusCol = header.findIndex((x) => /status|stage/.test(x));
  out.title_column = titleCol >= 0 ? header[titleCol]! : null;
  out.deadline_column = header[dl]!;
  for (let i = h + 1; i < rows.length; i++) {
    const r = rows[i] ?? [];
    const row = (o.firstRow ?? 1) + i;
    const cell = r[dl];
    if (cell === undefined || cell === null || String(cell).trim() === '') continue;
    if (statusCol >= 0 && DONE.test(cleanCell(r[statusCol]))) continue;
    const title = cleanCell(titleCol >= 0 && cleanCell(r[titleCol]) ? r[titleCol] : r.find((c) => cleanCell(c))) || `Row ${row}`;
    let at: Date | null = null;
    const flags: string[] = [];
    if (typeof cell === 'number') {
      const s = serialToDate(cell, o.tz);
      if (s) {
        at = s.at;
        if (s.time_assumed) flags.push('time_assumed');
      }
    } else {
      const p = parseWhen(cleanCell(cell), o.now);
      if (p.kind === 'ok') {
        at = p.at;
        flags.push(...Object.keys(p.flags));
      }
    }
    if (!at) {
      out.ambiguous.push({ title, row, raw: cleanCell(cell, 60) });
      continue;
    }
    const c = { title, due_at: at.toISOString(), row, flags };
    (at.getTime() <= o.now.getTime() ? out.past : out.candidates).push(c);
  }
  return out;
}
