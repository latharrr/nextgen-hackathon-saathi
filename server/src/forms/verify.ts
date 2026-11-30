/**
 * Read-back against the form's linked response sheet (Phase 3 Sheets client). A response row matches when every
 * submitted value appears among its cells (normalised text, any column order); the timestamp column is ignored, and
 * date/time answers are skipped because the sheet shows them in the sheet's locale.
 */
import { getMeta, getValues, type SheetsDeps, type SheetsErrorCode } from '../sheets/client.js';
import { a1, startRowOf } from '../sheets/ranges.js';
import type { Answer } from './fill.js';

export type Responses = { title: string; sheet: string; firstRow: number; rows: string[][] };
const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

export async function readResponses(d: SheetsDeps, studentId: string, sheetId: string, sheetName: string | null, signal?: AbortSignal): Promise<{ ok: true; data: Responses } | { ok: false; code: SheetsErrorCode }> {
  const meta = await getMeta(d, studentId, sheetId, signal);
  if (!meta.ok) return meta;
  const sheet = sheetName && meta.data.sheets.some((s) => s.title === sheetName) ? sheetName : meta.data.sheets[0]?.title;
  if (!sheet) return { ok: false, code: 'not_found' };
  const v = await getValues(d, studentId, sheetId, a1(sheet, 'A1:Z'), signal);
  if (!v.ok) return v;
  return { ok: true, data: { title: meta.data.title, sheet, firstRow: startRowOf(v.data.range) || 1, rows: v.data.values } };
}

export function rowMatches(row: string[], answers: Answer[], emailAddress: string | null): boolean {
  const cells = row.slice(1).map(norm); // column A is Google's timestamp
  const expected = [
    ...answers.filter((a) => a.type !== 'date' && a.type !== 'time').map((a) => norm(Array.isArray(a.value) ? a.value.join(', ') : a.value)),
    ...(emailAddress ? [norm(emailAddress)] : []),
  ];
  const pool = [...cells];
  for (const e of expected) {
    const i = pool.indexOf(e);
    if (i < 0) return false;
    pool.splice(i, 1);
  }
  return expected.length > 0;
}

/** Sheet row number of the newest matching row after the first `before` rows, or null. */
export function findResponse(r: Responses, before: number | null, answers: Answer[], emailAddress: string | null): number | null {
  const from = before ?? Math.max(1, r.rows.length - 20); // no count from before: look at the last 20 rows
  for (let i = r.rows.length - 1; i >= Math.max(from, 1); i--) if (rowMatches(r.rows[i]!, answers, emailAddress)) return r.firstRow + i;
  return null;
}
