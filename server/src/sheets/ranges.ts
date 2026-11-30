/** A1 notation: sheet-name quoting and cell-range validation. https://developers.google.com/workspace/sheets/api/guides/concepts#cell */

export const MAX_COLS = 26;

/** Sheet names: 1-100 chars, no control characters. */
export const validSheetName = (name: string) => name.length >= 1 && name.length <= 100 && !/[\u0000-\u001f\u007f]/.test(name);

/** Plain names stay bare; anything else is quoted, with a single quote doubled ('Jon''s Data'). */
export function quoteSheet(name: string): string {
  const looksLikeCell = /^[A-Za-z]{1,3}\d+$/.test(name) || /^R\d*C\d*$/i.test(name);
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !looksLikeCell ? name : `'${name.replace(/'/g, "''")}'`;
}

export type Cell = { col: number; row: number }; // 1-based
const CELL = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/;

export const colToNum = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
export const numToCol = (n: number): string => (n <= 0 ? '' : numToCol(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)));
export const cellRef = (c: Cell) => `${numToCol(c.col)}${c.row}`;

export function parseCell(s: string): Cell | null {
  const m = CELL.exec(s.trim().toUpperCase());
  return m ? { col: colToNum(m[1]!), row: Number(m[2]) } : null;
}

/** A bounded cell range "B4" or "B4:D6" (no sheet part). Columns stay within A..Z. */
export function parseCellRange(s: string): { start: Cell; end: Cell } | null {
  const [a, b, extra] = s.split(':');
  if (extra !== undefined || !a) return null;
  const start = parseCell(a);
  const end = b === undefined ? start : parseCell(b);
  if (!start || !end || end.col < start.col || end.row < start.row || end.col > MAX_COLS) return null;
  return { start, end };
}

/** The exact rectangle a values[][] grid covers when written from start. */
export const rectFor = (start: Cell, values: string[][]) => {
  const cols = Math.max(1, ...values.map((r) => r.length));
  const end = { col: start.col + cols - 1, row: start.row + Math.max(1, values.length) - 1 };
  return { start, end, a1: start.col === end.col && start.row === end.row ? cellRef(start) : `${cellRef(start)}:${cellRef(end)}` };
};

export const a1 = (sheet: string, cells?: string) => (cells ? `${quoteSheet(sheet)}!${cells}` : quoteSheet(sheet));

/** First row number of a returned range like "'My Sheet'!A3:E9" (defaults to 1). */
export function startRowOf(range: string | undefined): number {
  const cells = range?.slice(range.lastIndexOf('!') + 1) ?? '';
  const m = /^[A-Z]*(\d+)/.exec(cells.toUpperCase());
  return m ? Number(m[1]) : 1;
}
