/**
 * Google Forms links. Accepted: https://docs.google.com/forms/[u/N/]d/e/<publicId>/viewform (any query) or .../formResponse,
 * and https://forms.gle/<code> short links (resolved by the caller with the guarded fetch, then re-checked here).
 * /forms/d/<id>/edit is the owner's edit link: recognised only to refuse it with a clear message.
 */
export const FORM_ID = /^[A-Za-z0-9_-]{20,}$/;
export const DEFAULT_FORMS_BASE = 'https://docs.google.com';
export type FormRef = { kind: 'form'; publicId: string } | { kind: 'short'; code: string } | { kind: 'edit' } | null;

const VIEW = /^\/forms(?:\/u\/\d+)?\/d\/e\/([A-Za-z0-9_-]+)\/(?:viewform|formResponse)\/?$/;
const EDIT = /^\/forms(?:\/u\/\d+)?\/d\/(?!e\/)[A-Za-z0-9_-]{20,}(?:\/[A-Za-z]*)?\/?$/;
const SHORT = /^\/([A-Za-z0-9]{4,40})\/?$/;

/** base is GOOGLE_FORMS_BASE_URL (docs.google.com outside tests and the simulator). */
export function parseFormUrl(input: string, base = DEFAULT_FORMS_BASE): FormRef {
  const s = input.trim();
  let u: URL;
  try {
    u = new URL(/^(docs\.google\.com|forms\.gle)\//i.test(s) ? `https://${s}` : s);
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  const b = new URL(base);
  if (u.protocol === b.protocol && u.host.toLowerCase() === b.host.toLowerCase()) {
    const m = VIEW.exec(u.pathname);
    if (m && FORM_ID.test(m[1]!)) return { kind: 'form', publicId: m[1]! };
    return EDIT.test(u.pathname) ? { kind: 'edit' } : null;
  }
  if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'forms.gle' && !u.port) {
    const m = SHORT.exec(u.pathname);
    return m ? { kind: 'short', code: m[1]! } : null;
  }
  return null;
}

/** Form links in free text (a fetched page, a sheet row, a message), validated by parseFormUrl. Edit links are skipped. */
export function formLinksInText(text: string, base = DEFAULT_FORMS_BASE): string[] {
  const host = new URL(base).host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:https?://)?(?:${host}/forms/|forms\\.gle/)[^\\s<>"')\\]]+`, 'gi');
  const out: string[] = [];
  for (const m of text.matchAll(re)) {
    const raw = m[0].replace(/[.,;:]+$/, '');
    const r = parseFormUrl(/^https?:/i.test(raw) ? raw : `${new URL(base).protocol}//${raw}`, base);
    if (r && r.kind !== 'edit' && !out.includes(raw)) out.push(raw);
  }
  return out;
}
