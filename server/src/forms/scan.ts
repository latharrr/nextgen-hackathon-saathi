/** Fetch a public form's viewform page with the Phase 3 guarded fetch (forms host only) and parse it. */
import type { Log } from '../log.js';
import { fetchPage, FetchRefused, HostRefused, type FetchDeps } from '../research/fetchPage.js';
import { redactText } from '../redact.js';
import { FORM_ID, parseFormUrl } from './parseUrl.js';
import { blocker, parseFormHtml, type FormSchema, type Hidden, type NotSubmittable } from './schema.js';

export type ScanDeps = { baseUrl: string; shortLinkBase: string; fetch: FetchDeps; maxQuestions: number; log?: Log };
export type ScanOk = { ok: true; schema: FormSchema; hidden: Hidden; submittable: boolean; reason: NotSubmittable | null };
export type ScanFail = { ok: false; reason: 'requires_signin' | 'unreadable' | 'not_found' | 'unavailable' };
export type Scan = ScanOk | ScanFail;

const SIGNIN_HOSTS = ['accounts.google.com'];
const PAGE_BYTES = 2 * 1024 * 1024; // real viewform pages are a few hundred KB

const formHost = (base: string) => new URL(base).hostname.toLowerCase();
export const viewformUrl = (base: string, publicId: string) => `${base.replace(/\/$/, '')}/forms/d/e/${publicId}/viewform`;

/** forms.gle code -> public id: follow the redirect (forms.gle then the forms host only) and re-validate the final URL. */
export async function resolveShortLink(d: ScanDeps, code: string, signal?: AbortSignal): Promise<{ ok: true; publicId: string } | { ok: false; error: string }> {
  try {
    const page = await fetchPage(`${d.shortLinkBase.replace(/\/$/, '')}/${code}`, { ...d.fetch, maxBytes: PAGE_BYTES, allowHosts: [new URL(d.shortLinkBase).hostname.toLowerCase(), formHost(d.baseUrl)] }, signal);
    const r = parseFormUrl(page.finalUrl, d.baseUrl);
    return r?.kind === 'form' ? { ok: true, publicId: r.publicId } : { ok: false, error: 'that short link does not lead to a Google Form' };
  } catch (e) {
    if (e instanceof HostRefused && SIGNIN_HOSTS.includes(e.host)) return { ok: false, error: 'requires_signin: the form needs a Google sign-in' };
    return { ok: false, error: `could not open that short link (${e instanceof FetchRefused ? e.message : 'error'})` };
  }
}

export async function scanForm(d: ScanDeps, publicId: string, signal?: AbortSignal): Promise<Scan> {
  if (!FORM_ID.test(publicId)) return { ok: false, reason: 'unreadable' };
  let html: string;
  try {
    const page = await fetchPage(viewformUrl(d.baseUrl, publicId), { ...d.fetch, maxBytes: PAGE_BYTES, maxChars: 100, keepHtml: true, allowHosts: [formHost(d.baseUrl)] }, signal);
    html = page.html ?? '';
  } catch (e) {
    if (e instanceof HostRefused && SIGNIN_HOSTS.includes(e.host)) return { ok: false, reason: 'requires_signin' };
    const msg = e instanceof Error ? e.message : '';
    d.log?.debug({ err: redactText(msg).slice(0, 200) }, 'form scan failed');
    return { ok: false, reason: /HTTP 404|HTTP 410/.test(msg) ? 'not_found' : 'unavailable' };
  }
  const p = parseFormHtml(html, publicId, d.maxQuestions);
  if (!p.ok) return { ok: false, reason: /ServiceLogin|accounts\.google\.com\/v3\/signin/.test(html) ? 'requires_signin' : 'unreadable' };
  const reason = blocker(p);
  return { ok: true, schema: p.schema, hidden: p.hidden, submittable: !reason, reason };
}
