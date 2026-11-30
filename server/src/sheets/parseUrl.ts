/** Spreadsheet id extraction. Only docs.google.com/spreadsheets/[u/N/]d/<id> or a bare id; every other host or Google URL shape is refused. */
export const SHEET_ID = /^[A-Za-z0-9_-]{20,}$/;
const PATH = /^\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)(?:\/[A-Za-z]*)?\/?$/;

export function parseSheetRef(input: string): { spreadsheetId: string; gid: number | null } | null {
  const s = input.trim();
  if (SHEET_ID.test(s)) return { spreadsheetId: s, gid: null };
  let u: URL;
  try {
    u = new URL(/^docs\.google\.com\//i.test(s) ? `https://${s}` : s);
  } catch {
    return null;
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.hostname.toLowerCase() !== 'docs.google.com' || u.username || u.password || u.port) return null;
  const m = PATH.exec(u.pathname);
  if (!m || !SHEET_ID.test(m[1]!) || m[1] === 'e') return null; // /d/e/... is a publish-to-web id, not a spreadsheet id
  const gidRaw = u.searchParams.get('gid') ?? /(?:^|&)gid=(\d+)/.exec(u.hash.slice(1))?.[1] ?? null;
  const gid = gidRaw !== null && /^\d{1,12}$/.test(gidRaw) ? Number(gidRaw) : null;
  return { spreadsheetId: m[1]!, gid };
}

/** Every spreadsheet id that appears as a Sheets link in free text (for "a URL they sent in this conversation"). */
export function sheetIdsInText(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:https?:\/\/)?docs\.google\.com\/spreadsheets\/[^\s<>"')]+/gi)) {
    const r = parseSheetRef(m[0]);
    if (r) out.push(r.spreadsheetId);
  }
  return out;
}
