/**
 * The ONLY code that talks to Gmail. Exactly two operations, nothing else:
 *   createDraft  POST https://gmail.googleapis.com/gmail/v1/users/me/drafts        { message: { raw } }
 *   getDraft     GET  https://gmail.googleapis.com/gmail/v1/users/me/drafts/{id}?format=metadata
 * https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/create and …/users.drafts/get
 * The gmail.compose scope would also allow sending; this allowlist is what keeps Saathi draft-only.
 * Never logs tokens, message bodies or Gmail response bodies.
 */
import type { Log } from '../log.js';
import { getGoogleAccessToken, type GoogleDeps } from '../oauth/google.js';

export const GMAIL_HOST = 'https://gmail.googleapis.com';
const DRAFTS_PATH = '/gmail/v1/users/me/drafts';
const DRAFT_ID = /^[A-Za-z0-9_-]{1,200}$/;

export type GmailDeps = { google: GoogleDeps; fetchImpl?: typeof fetch; timeoutMs?: number; log?: Log };
export type CreateOutcome =
  | { kind: 'created'; draftId: string; messageId: string }
  | { kind: 'failed'; reason: string } // Gmail answered with an error and no id: nothing was created
  | { kind: 'scope' } // 403 insufficient scope: the student must allow Gmail drafts
  | { kind: 'unknown'; reason: string }; // timeout, reset after sending, unreadable 5xx: it may exist

export class GmailUrlRefused extends Error {}

/** The fetch guard: only drafts.create (POST, no query) and drafts.get (GET one id, format only). Throws for anything else. */
export function assertAllowed(method: string, url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new GmailUrlRefused('not a URL');
  }
  if (u.origin !== GMAIL_HOST || u.username || u.password) throw new GmailUrlRefused(`host not allowed: ${u.host}`);
  if (method === 'POST' && u.pathname === DRAFTS_PATH && !u.search) return;
  const id = u.pathname.startsWith(`${DRAFTS_PATH}/`) ? u.pathname.slice(DRAFTS_PATH.length + 1) : null;
  const queryOk = [...u.searchParams.keys()].every((k) => k === 'format') && ['metadata', 'minimal', null].includes(u.searchParams.get('format'));
  if (method === 'GET' && id !== null && DRAFT_ID.test(id) && queryOk) return;
  throw new GmailUrlRefused(`Gmail call not allowed: ${method} ${u.pathname}`);
}

async function call(d: GmailDeps, studentId: string, method: 'GET' | 'POST', url: string, body?: unknown, signal?: AbortSignal) {
  assertAllowed(method, url);
  const send = async (force: boolean) => {
    const token = await getGoogleAccessToken(d.google, studentId, force).catch(() => null);
    if (!token) return { kind: 'noauth' as const };
    try {
      const res = await (d.fetchImpl ?? fetch)(url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any([AbortSignal.timeout(d.timeoutMs ?? 15_000), ...(signal ? [signal] : [])]),
      });
      return { kind: 'response' as const, res };
    } catch (e) {
      const code = (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code;
      return { kind: 'neterr' as const, notSent: code === 'ECONNREFUSED' || code === 'ENOTFOUND', name: (e as Error).name };
    }
  };
  let r = await send(false);
  // one retry, only when the first try certainly did not reach Gmail: refused connection, or an HTTP 401 (then refresh)
  if (r.kind === 'neterr' && r.notSent) r = await send(false);
  else if (r.kind === 'response' && r.res.status === 401) r = await send(true);
  return r;
}

export async function createDraft(d: GmailDeps, studentId: string, raw: string, signal?: AbortSignal): Promise<CreateOutcome> {
  const r = await call(d, studentId, 'POST', `${GMAIL_HOST}${DRAFTS_PATH}`, { message: { raw } }, signal);
  if (r.kind === 'noauth') return { kind: 'failed', reason: 'google_auth' };
  if (r.kind === 'neterr') return r.notSent ? { kind: 'failed', reason: 'unreachable' } : { kind: 'unknown', reason: r.name === 'TimeoutError' ? 'timeout' : 'network' };
  const { res } = r;
  const text = await res.text().catch(() => null);
  let json: { id?: unknown; message?: { id?: unknown }; error?: { status?: string; message?: string; errors?: { reason?: string }[] } } | null = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (res.ok) {
    const draftId = json?.id;
    const messageId = json?.message?.id;
    return typeof draftId === 'string' && typeof messageId === 'string' ? { kind: 'created', draftId, messageId } : { kind: 'unknown', reason: '2xx without ids' };
  }
  d.log?.debug({ status: res.status, gmailStatus: json?.error?.status ?? null }, 'gmail create error'); // status only, never the body
  if (res.status === 403 && /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient/i.test(`${json?.error?.status ?? ''} ${json?.error?.errors?.map((e) => e.reason).join(' ') ?? ''} ${json?.error?.message ?? ''}`)) return { kind: 'scope' };
  if (res.status === 401) return { kind: 'failed', reason: 'google_auth' };
  if (res.status >= 500 && !json?.error) return { kind: 'unknown', reason: `http ${res.status} unreadable` };
  return { kind: 'failed', reason: `http ${res.status}${json?.error?.status ? ` ${json.error.status}` : ''}` };
}

/** Best-effort read-back of the draft we created: subject and To from its headers. */
export async function getDraft(d: GmailDeps, studentId: string, draftId: string, signal?: AbortSignal): Promise<{ ok: true; subject: string | null; to: string | null } | { ok: false }> {
  if (!DRAFT_ID.test(draftId)) return { ok: false };
  const r = await call(d, studentId, 'GET', `${GMAIL_HOST}${DRAFTS_PATH}/${draftId}?format=metadata`, undefined, signal);
  if (r.kind !== 'response' || !r.res.ok) return { ok: false };
  const json = (await r.res.json().catch(() => null)) as { message?: { payload?: { headers?: { name?: string; value?: string }[] } } } | null;
  const headers = json?.message?.payload?.headers ?? [];
  const h = (n: string) => headers.find((x) => x.name?.toLowerCase() === n)?.value ?? null;
  return { ok: true, subject: h('subject'), to: h('to') };
}
