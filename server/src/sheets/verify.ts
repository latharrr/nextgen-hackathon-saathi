/** Read-back helpers: what a cell shows after a USER_ENTERED write, compared with what was submitted. */

// A leading ' makes Sheets store the rest as literal text and is not shown when read back.
const shown = (v: string) => v.replace(/^'/, '').trim();
const trimRow = (r: string[]) => {
  const out = r.map(shown);
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
};
const sameCell = (a: string, b: string) => a === b || (a !== '' && b !== '' && !Number.isNaN(Number(a)) && Number(a) === Number(b));

/** Loose on number formatting ("8.40" vs "8.4"), strict on everything else. */
export function sameRow(written: string[], read: string[]): boolean {
  const a = trimRow(written);
  const b = trimRow(read);
  return a.length === b.length && a.every((v, i) => sameCell(v, b[i]!));
}
export const sameGrid = (written: string[][], read: string[][]) => written.every((row, i) => sameRow(row, read[i] ?? []));

export const renderRow = (r: string[]) => (r.length ? r.map(shown).join(', ') : '(empty)');
export const renderGrid = (g: string[][]) => (g.length && g.some((r) => r.some((c) => c !== '')) ? g.map(renderRow).join(' / ') : '(empty)');

/** Formula-looking text is written with a leading ' so Sheets stores it as literal text. Plain numbers stay numbers. */
const PLAIN_NUMBER = /^[+-]?\d+(\.\d+)?$/;
export const formulaLike = (v: string) => /^[=+\-@]/.test(v.trim()) && !PLAIN_NUMBER.test(v.trim());
export const asLiteral = (v: string) => (formulaLike(v) ? `'${v}` : v);
