/**
 * The ONLY code that talks to Gmail. Exactly these operations, nothing else:
 *   createDraft   POST https://gmail.googleapis.com/gmail/v1/users/me/drafts            { message: { raw } }
 *   getDraft      GET  https://gmail.googleapis.com/gmail/v1/users/me/drafts/{id}?format=metadata
 *   sendDraft     POST https://gmail.googleapis.com/gmail/v1/users/me/drafts/send       { id }            (never retried)
 *   listMessages  GET  https://gmail.googleapis.com/gmail/v1/users/me/messages?labelIds=INBOX&q=&maxResults<=5  (inbox flag only)
 *   getMessage    GET  https://gmail.googleapis.com/gmail/v1/users/me/messages/{id}?format=metadata|full  (inbox flag only; never raw)
 * https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts (create, get, send) and
 * …/users.messages/list, …/users.messages/get. The scope would allow more; this allowlist is what limits Saathi.
 * Saathi always sends through a draft, so a draft id is saved before anything leaves the account.
 * Never logs tokens, message bodies or Gmail response bodies.
 */
import type { Log } from '../log.js';
import { getGoogleAccessToken, type GoogleDeps } from '../oauth/google.js';

const GMAIL_HOST = 'https://gmail.googleapis.com';
const DRAFTS_PATH = '/gmail/v1/users/me/drafts';
const SEND_PATH = `${DRAFTS_PATH}/send`;
const MESSAGES_PATH = '/gmail/v1/users/me/messages';
const DRAFT_ID = /^[A-Za-z0-9_-]{1,200}$/;
const MESSAGE_ID = /^[A-Za-z0-9]{1,64}$/;
export const LIST_MAX = 5;
const METADATA_HEADERS = ['From', 'Subject', 'Date'];

/** inbox: GMAIL_INBOX_ENABLED. Without it the inbox reads are refused by the guard itself. */
export type GmailDeps = { google: GoogleDeps; fetchImpl?: typeof fetch; timeoutMs?: number; log?: Log; inbox?: boolean };
type CreateOutcome =
  | { kind: 'created'; draftId: string; messageId: string }
  | { kind: 'failed'; reason: string } // Gmail answered with an error and no id: nothing was created
  | { kind: 'scope' } // 403 insufficient scope: the student must allow Gmail drafts
  | { kind: 'unknown'; reason: string }; // timeout, reset after sending, unreadable 5xx: it may exist
export type SendOutcome =
  | { kind: 'sent'; messageId: string }
  | { kind: 'not_sent'; reason: string } // definitely not sent: refused before writing, 400/403 with a readable error, 401
  | { kind: 'scope' } // 403 insufficient scope: also definitely not sent
  | { kind: 'unknown'; reason: string }; // anything else after the request may have been written

export class GmailUrlRefused extends Error {}

/** The fetch guard: the five operations above and nothing else. Throws for any other method, path or query. */
export function assertAllowed(method: string, url: string, o: { inbox?: boolean } = {}): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new GmailUrlRefused('not a URL');
  }
  if (u.origin !== GMAIL_HOST || u.username || u.password) throw new GmailUrlRefused(`host not allowed: ${u.host}`);
  const keys = [...u.searchParams.keys()];
  if (method === 'POST' && (u.pathname === DRAFTS_PATH || u.pathname === SEND_PATH) && !u.search) return;
  if (method === 'GET' && u.pathname.startsWith(`${DRAFTS_PATH}/`)) {
    const id = u.pathname.slice(DRAFTS_PATH.length + 1);
    const queryOk = keys.every((k) => k === 'format') && ['metadata', 'minimal', null].includes(u.searchParams.get('format'));
    if (DRAFT_ID.test(id) && id !== 'send' && queryOk) return;
  }
  if (o.inbox && method === 'GET' && u.pathname === MESSAGES_PATH) {
    const max = Number(u.searchParams.get('maxResults'));
    // labels: INBOX, optionally with UNREAD (the "new emails" filter); nothing else, no repeats
    const labels = u.searchParams.getAll('labelIds');
    const labelsOk = labels.length === 0 || (labels[0] === 'INBOX' && (labels.length === 1 || (labels.length === 2 && labels[1] === 'UNREAD')));
    if (keys.every((k) => k === 'q' || k === 'maxResults' || k === 'labelIds') && labelsOk && u.searchParams.getAll('maxResults').length === 1 && Number.isInteger(max) && max >= 1 && max <= LIST_MAX) return;
  }
  if (o.inbox && method === 'GET' && u.pathname.startsWith(`${MESSAGES_PATH}/`)) {
    const id = u.pathname.slice(MESSAGES_PATH.length + 1);
    const format = u.searchParams.getAll('format');
    const headers = u.searchParams.getAll('metadataHeaders');
    const okMeta = format.length === 1 && format[0] === 'metadata' && headers.every((h) => METADATA_HEADERS.includes(h)) && keys.every((k) => k === 'format' || k === 'metadataHeaders');
    const okFull = format.length === 1 && format[0] === 'full' && keys.every((k) => k === 'format');
    if (MESSAGE_ID.test(id) && (okMeta || okFull)) return;
  }
  throw new GmailUrlRefused(`Gmail call not allowed: ${method} ${u.pathname}`);
}

type Attempt = { kind: 'noauth' } | { kind: 'response'; res: Response } | { kind: 'neterr'; notSent: boolean; name: string };

async function attempt(d: GmailDeps, studentId: string, method: 'GET' | 'POST', url: string, body: unknown, signal: AbortSignal | undefined, force: boolean): Promise<Attempt> {
  const token = await getGoogleAccessToken(d.google, studentId, force).catch(() => null);
  if (!token) return { kind: 'noauth' };
  try {
    const res = await (d.fetchImpl ?? fetch)(url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([AbortSignal.timeout(d.timeoutMs ?? 15_000), ...(signal ? [signal] : [])]),
    });
    return { kind: 'response', res };
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code;
    // only a refused connection or a failed DNS lookup proves the request was never written
    return { kind: 'neterr', notSent: code === 'ECONNREFUSED' || code === 'ENOTFOUND', name: (e as Error).name };
  }
}

/** Reads and creates: one retry, only when the first try certainly did not reach Gmail (refused connection, or a 401 then refresh). */
async function call(d: GmailDeps, studentId: string, method: 'GET' | 'POST', url: string, body?: unknown, signal?: AbortSignal) {
  assertAllowed(method, url, { inbox: d.inbox });
  let r = await attempt(d, studentId, method, url, body, signal, false);
  if (r.kind === 'neterr' && r.notSent) r = await attempt(d, studentId, method, url, body, signal, false);
  else if (r.kind === 'response' && r.res.status === 401) r = await attempt(d, studentId, method, url, body, signal, true);
  return r;
}

type GmailError = { error?: { status?: string; message?: string; errors?: { reason?: string }[] } };
async function readJson<T>(res: Response): Promise<T | null> {
  const text = await res.text().catch(() => null);
  try {
    return text ? (JSON.parse(text) as T) : null;
  } catch {
    return null;
  }
}
const isScope403 = (status: number, j: GmailError | null) =>
  status === 403 && /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient/i.test(`${j?.error?.status ?? ''} ${j?.error?.errors?.map((e) => e.reason).join(' ') ?? ''} ${j?.error?.message ?? ''}`);

export async function createDraft(d: GmailDeps, studentId: string, raw: string, signal?: AbortSignal): Promise<CreateOutcome> {
  const r = await call(d, studentId, 'POST', `${GMAIL_HOST}${DRAFTS_PATH}`, { message: { raw } }, signal);
  if (r.kind === 'noauth') return { kind: 'failed', reason: 'google_auth' };
  if (r.kind === 'neterr') return r.notSent ? { kind: 'failed', reason: 'unreachable' } : { kind: 'unknown', reason: r.name === 'TimeoutError' ? 'timeout' : 'network' };
  const { res } = r;
  const json = await readJson<{ id?: unknown; message?: { id?: unknown } } & GmailError>(res);
  if (res.ok) {
    const draftId = json?.id;
    const messageId = json?.message?.id;
    return typeof draftId === 'string' && typeof messageId === 'string' ? { kind: 'created', draftId, messageId } : { kind: 'unknown', reason: '2xx without ids' };
  }
  d.log?.debug({ status: res.status, gmailStatus: json?.error?.status ?? null }, 'gmail create error'); // status only, never the body
  if (isScope403(res.status, json)) return { kind: 'scope' };
  if (res.status === 401) return { kind: 'failed', reason: 'google_auth' };
  if (res.status >= 500 && !json?.error) return { kind: 'unknown', reason: `http ${res.status} unreadable` };
  return { kind: 'failed', reason: `http ${res.status}${json?.error?.status ? ` ${json.error.status}` : ''}` };
}

/** Best-effort read-back of a draft: subject and To from its headers. notFound: Gmail said 404 (a sent draft is gone). */
export async function getDraft(d: GmailDeps, studentId: string, draftId: string, signal?: AbortSignal): Promise<{ ok: true; subject: string | null; to: string | null } | { ok: false; notFound?: boolean }> {
  if (!DRAFT_ID.test(draftId)) return { ok: false };
  const r = await call(d, studentId, 'GET', `${GMAIL_HOST}${DRAFTS_PATH}/${draftId}?format=metadata`, undefined, signal);
  if (r.kind !== 'response') return { ok: false };
  if (!r.res.ok) return { ok: false, notFound: r.res.status === 404 };
  const json = (await r.res.json().catch(() => null)) as { message?: { payload?: { headers?: { name?: string; value?: string }[] } } } | null;
  const headers = json?.message?.payload?.headers ?? [];
  const h = (n: string) => headers.find((x) => x.name?.toLowerCase() === n)?.value ?? null;
  return { ok: true, subject: h('subject'), to: h('to') };
}

/**
 * drafts.send, exactly once. NO retry of any kind here: not on a timeout, not on a reset, not after a token refresh.
 * A 401 refreshes the token once (for the next card) and reports not sent.
 */
export async function sendDraft(d: GmailDeps, studentId: string, draftId: string, signal?: AbortSignal): Promise<SendOutcome> {
  if (!DRAFT_ID.test(draftId)) return { kind: 'not_sent', reason: 'bad draft id' };
  const url = `${GMAIL_HOST}${SEND_PATH}`;
  assertAllowed('POST', url, { inbox: d.inbox });
  const r = await attempt(d, studentId, 'POST', url, { id: draftId }, signal, false);
  if (r.kind === 'noauth') return { kind: 'not_sent', reason: 'google_auth' };
  if (r.kind === 'neterr') return r.notSent ? { kind: 'not_sent', reason: 'unreachable' } : { kind: 'unknown', reason: r.name === 'TimeoutError' ? 'timeout' : 'network' };
  const { res } = r;
  const json = await readJson<{ id?: unknown } & GmailError>(res);
  if (res.ok) return typeof json?.id === 'string' && json.id ? { kind: 'sent', messageId: json.id } : { kind: 'unknown', reason: '2xx without a message id' };
  d.log?.debug({ status: res.status, gmailStatus: json?.error?.status ?? null }, 'gmail send error'); // status only, never the body
  if (res.status === 401) {
    await getGoogleAccessToken(d.google, studentId, true).catch(() => null); // one refresh, no re-send
    return { kind: 'not_sent', reason: 'google_auth' };
  }
  if ((res.status === 400 || res.status === 403) && json?.error) return isScope403(res.status, json) ? { kind: 'scope' } : { kind: 'not_sent', reason: `http ${res.status}${json.error.status ? ` ${json.error.status}` : ''}` };
  return { kind: 'unknown', reason: `http ${res.status}${json?.error ? '' : ' unreadable'}` };
}

/** estimate: Gmail's resultSizeEstimate for the whole query (an estimate, not an exact count). */
export type ListOutcome = { ok: true; ids: string[]; estimate: number | null } | { ok: false; scope?: boolean; reason: string };
/** Message ids only (users.messages.list), at most LIST_MAX, whatever the caller asks for. inbox: labelIds=INBOX. */
export async function listMessages(d: GmailDeps, studentId: string, q: string, maxResults: number, signal?: AbortSignal, o: { inboxOnly?: boolean; unread?: boolean } = {}): Promise<ListOutcome> {
  const n = Math.max(1, Math.min(LIST_MAX, Math.floor(maxResults)));
  const u = new URL(`${GMAIL_HOST}${MESSAGES_PATH}`);
  if (o.inboxOnly) u.searchParams.append('labelIds', 'INBOX');
  if (o.inboxOnly && o.unread) u.searchParams.append('labelIds', 'UNREAD'); // the label only, never q=is:unread
  if (q.trim()) u.searchParams.set('q', q.slice(0, 500));
  u.searchParams.set('maxResults', String(n));
  const r = await call(d, studentId, 'GET', u.toString(), undefined, signal);
  if (r.kind !== 'response') return { ok: false, reason: r.kind };
  const json = await readJson<{ messages?: { id?: unknown }[]; resultSizeEstimate?: unknown } & GmailError>(r.res);
  if (!r.res.ok) return { ok: false, scope: isScope403(r.res.status, json), reason: `http ${r.res.status}` };
  const estimate = typeof json?.resultSizeEstimate === 'number' && json.resultSizeEstimate >= 0 ? Math.floor(json.resultSizeEstimate) : null;
  return { ok: true, ids: (json?.messages ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string' && MESSAGE_ID.test(id)).slice(0, n), estimate };
}

export type GmailHeader = { name?: string; value?: string };
export type GmailPart = { partId?: string; mimeType?: string; filename?: string; headers?: GmailHeader[]; body?: { size?: number; data?: string; attachmentId?: string }; parts?: GmailPart[] };
export type GmailMessage = { id?: string; snippet?: string; internalDate?: string; payload?: GmailPart };
/** One message (users.messages.get), metadata (From, Subject, Date) or full. Never raw. */
export async function getMessage(d: GmailDeps, studentId: string, id: string, format: 'metadata' | 'full', signal?: AbortSignal): Promise<{ ok: true; message: GmailMessage } | { ok: false; scope?: boolean; reason: string }> {
  if (!MESSAGE_ID.test(id)) return { ok: false, reason: 'bad id' };
  const u = new URL(`${GMAIL_HOST}${MESSAGES_PATH}/${id}`);
  u.searchParams.set('format', format);
  if (format === 'metadata') for (const h of METADATA_HEADERS) u.searchParams.append('metadataHeaders', h);
  const r = await call(d, studentId, 'GET', u.toString(), undefined, signal);
  if (r.kind !== 'response') return { ok: false, reason: r.kind };
  const json = await readJson<GmailMessage & GmailError>(r.res);
  if (!r.res.ok || !json) return { ok: false, scope: isScope403(r.res.status, json), reason: `http ${r.res.status}` };
  return { ok: true, message: json };
}
