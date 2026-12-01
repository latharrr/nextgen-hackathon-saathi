/**
 * The ONLY code that talks to Google Calendar. Exactly these calls, on the literal calendar id "primary":
 *   insertEvent  POST https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=none
 *   getEvent     GET  https://www.googleapis.com/calendar/v3/calendars/primary/events/{id}
 *   listUpcoming GET  https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin&timeMax&maxResults&singleEvents&orderBy&fields
 *                (only when CALENDAR_LIST_ENABLED)
 *   deleteEvent  DELETE https://www.googleapis.com/calendar/v3/calendars/primary/events/{id}?sendUpdates=none
 *                (callers delete only ids of events Saathi itself created, after a Yes on a card)
 * https://developers.google.com/workspace/calendar/api/v3/reference/events/insert, …/get, …/list, …/delete
 * The scope also allows editing events; this allowlist is what keeps Saathi from ever editing or moving one.
 * Never logs tokens, event titles, notes or Google response bodies.
 */
import type { Log } from '../log.js';
import { getGoogleAccessToken, type GoogleDeps } from '../oauth/google.js';
import { EVENT_ID } from './eventId.js';

const ORIGIN = 'https://www.googleapis.com';
const EVENTS = '/calendar/v3/calendars/primary/events';
const LIST_KEYS = ['timeMin', 'timeMax', 'maxResults', 'singleEvents', 'orderBy', 'fields'];
export const LIST_FIELDS = 'items(id,summary,start,end,htmlLink)';

export type CalendarDeps = { google: GoogleDeps; listEnabled: boolean; fetchImpl?: typeof fetch; timeoutMs?: number; log?: Log; origin?: string };
export class CalendarUrlRefused extends Error {}

/** The fetch guard. Throws for any call not on the allowlist. */
export function assertAllowed(method: string, url: string, listEnabled: boolean, origin = ORIGIN): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new CalendarUrlRefused('not a URL');
  }
  if (u.origin !== origin || u.username || u.password) throw new CalendarUrlRefused(`host not allowed: ${u.host}`);
  const keys = [...u.searchParams.keys()];
  if (method === 'POST' && u.pathname === EVENTS && keys.length === 1 && u.searchParams.get('sendUpdates') === 'none') return;
  const id = u.pathname.startsWith(`${EVENTS}/`) ? u.pathname.slice(EVENTS.length + 1) : null;
  if (method === 'GET' && id !== null && EVENT_ID.test(id) && !keys.length) return;
  if (method === 'DELETE' && id !== null && EVENT_ID.test(id) && keys.length === 1 && u.searchParams.get('sendUpdates') === 'none') return;
  if (method === 'GET' && listEnabled && u.pathname === EVENTS && keys.length === LIST_KEYS.length && LIST_KEYS.every((k) => u.searchParams.has(k)) && u.searchParams.get('fields') === LIST_FIELDS && Number(u.searchParams.get('maxResults')) <= 10) return;
  throw new CalendarUrlRefused(`Calendar call not allowed: ${method} ${u.pathname}`);
}

/** What the card shows and the hash covers. The request body is built only from this. */
export type EventPayload = {
  title: string;
  start: string | null; // ISO instant for a timed event
  end: string | null;
  allDayDate: string | null; // YYYY-MM-DD for an all-day event
  durationMinutes: number | null;
  reminderMinutes: number;
  notes: string | null;
  fromImage: ('title' | 'when')[];
};

/** Built key by key: no attendees, conferenceData, guest flags or source can ever be sent. */
export function eventBody(id: string, p: EventPayload) {
  return {
    id,
    summary: p.title,
    ...(p.notes ? { description: p.notes } : {}),
    start: p.allDayDate ? { date: p.allDayDate } : { dateTime: p.start!, timeZone: 'Asia/Kolkata' },
    end: p.allDayDate ? { date: new Date(Date.parse(`${p.allDayDate}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) } : { dateTime: p.end!, timeZone: 'Asia/Kolkata' },
    reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: p.reminderMinutes }] },
  };
}

type Ev = { id?: unknown; status?: unknown; summary?: unknown; htmlLink?: unknown; start?: { dateTime?: unknown; date?: unknown } };
export type GoogleEvent = { id: string; status: string; summary: string; htmlLink: string | null; start: string | null };
const toEvent = (j: Ev): GoogleEvent => ({
  id: String(j.id ?? ''), status: String(j.status ?? 'confirmed'), summary: String(j.summary ?? ''), htmlLink: typeof j.htmlLink === 'string' ? j.htmlLink : null,
  start: typeof j.start?.dateTime === 'string' ? new Date(j.start.dateTime).toISOString() : typeof j.start?.date === 'string' ? j.start.date : null,
});

async function call(d: CalendarDeps, studentId: string, method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown, signal?: AbortSignal) {
  assertAllowed(method, url, d.listEnabled, d.origin);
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
  // one retry, only when the first try certainly did not reach Google: refused connection, or a 401 (then refresh)
  if (r.kind === 'neterr' && r.notSent) r = await send(false);
  else if (r.kind === 'response' && r.res.status === 401) r = await send(true);
  return r;
}

const isScope = (status: number, j: { error?: { status?: string; message?: string; errors?: { reason?: string }[] } } | null) =>
  status === 403 && /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient/i.test(`${j?.error?.status ?? ''} ${j?.error?.errors?.map((e) => e.reason).join(' ') ?? ''} ${j?.error?.message ?? ''}`);

export type InsertOutcome = { kind: 'created'; event: GoogleEvent } | { kind: 'exists' } | { kind: 'scope' } | { kind: 'failed'; reason: string } | { kind: 'unknown'; reason: string };

export async function insertEvent(d: CalendarDeps, studentId: string, id: string, p: EventPayload, signal?: AbortSignal): Promise<InsertOutcome> {
  const r = await call(d, studentId, 'POST', `${d.origin ?? ORIGIN}${EVENTS}?sendUpdates=none`, eventBody(id, p), signal);
  if (r.kind === 'noauth') return { kind: 'failed', reason: 'google_auth' };
  if (r.kind === 'neterr') return r.notSent ? { kind: 'failed', reason: 'unreachable' } : { kind: 'unknown', reason: r.name === 'TimeoutError' ? 'timeout' : 'network' };
  const j = (await r.res.json().catch(() => null)) as (Ev & { error?: { status?: string; message?: string; errors?: { reason?: string }[] } }) | null;
  if (r.res.ok) return j?.id ? { kind: 'created', event: toEvent(j) } : { kind: 'unknown', reason: '2xx without id' };
  d.log?.debug({ status: r.res.status }, 'calendar insert error'); // status only, never the body
  if (r.res.status === 409) return { kind: 'exists' };
  if (isScope(r.res.status, j)) return { kind: 'scope' };
  if (r.res.status >= 500) return { kind: 'unknown', reason: `http ${r.res.status}` };
  return { kind: 'failed', reason: `http ${r.res.status}` };
}

/** 'missing' = 404 (never created). A 200 with status "cancelled" is returned as is: callers treat it as not on the calendar. */
export async function getEvent(d: CalendarDeps, studentId: string, id: string, signal?: AbortSignal): Promise<{ ok: true; event: GoogleEvent } | { ok: false; missing: boolean }> {
  if (!EVENT_ID.test(id)) return { ok: false, missing: false };
  const r = await call(d, studentId, 'GET', `${d.origin ?? ORIGIN}${EVENTS}/${id}`, undefined, signal);
  if (r.kind !== 'response') return { ok: false, missing: false };
  if (r.res.status === 404 || r.res.status === 410) return { ok: false, missing: true };
  if (!r.res.ok) return { ok: false, missing: false };
  const j = (await r.res.json().catch(() => null)) as Ev | null;
  return j ? { ok: true, event: toEvent(j) } : { ok: false, missing: false };
}

export async function listUpcoming(d: CalendarDeps, studentId: string, now: Date, signal?: AbortSignal): Promise<{ ok: true; events: GoogleEvent[] } | { ok: false; scope: boolean }> {
  const q = new URLSearchParams({ timeMin: now.toISOString(), timeMax: new Date(now.getTime() + 7 * 86_400_000).toISOString(), maxResults: '10', singleEvents: 'true', orderBy: 'startTime', fields: LIST_FIELDS });
  const r = await call(d, studentId, 'GET', `${d.origin ?? ORIGIN}${EVENTS}?${q}`, undefined, signal);
  if (r.kind !== 'response') return { ok: false, scope: false };
  const j = (await r.res.json().catch(() => null)) as { items?: Ev[]; error?: { status?: string; message?: string } } | null;
  if (!r.res.ok) return { ok: false, scope: isScope(r.res.status, j) };
  return { ok: true, events: (j?.items ?? []).slice(0, 10).map(toEvent) };
}

/** 'deleted' also when Google says the event is already gone (404/410). */
export async function deleteEvent(d: CalendarDeps, studentId: string, id: string, signal?: AbortSignal): Promise<{ kind: 'deleted' | 'gone' | 'scope' } | { kind: 'failed' | 'unknown'; reason: string }> {
  if (!EVENT_ID.test(id)) return { kind: 'failed', reason: 'bad id' };
  const r = await call(d, studentId, 'DELETE', `${d.origin ?? ORIGIN}${EVENTS}/${id}?sendUpdates=none`, undefined, signal);
  if (r.kind === 'noauth') return { kind: 'failed', reason: 'google_auth' };
  if (r.kind === 'neterr') return r.notSent ? { kind: 'failed', reason: 'unreachable' } : { kind: 'unknown', reason: r.name === 'TimeoutError' ? 'timeout' : 'network' };
  if (r.res.ok) return { kind: 'deleted' };
  if (r.res.status === 404 || r.res.status === 410) return { kind: 'gone' };
  const j = (await r.res.json().catch(() => null)) as { error?: { status?: string; message?: string; errors?: { reason?: string }[] } } | null;
  d.log?.debug({ status: r.res.status }, 'calendar delete error');
  if (isScope(r.res.status, j)) return { kind: 'scope' };
  return r.res.status >= 500 ? { kind: 'unknown', reason: `http ${r.res.status}` } : { kind: 'failed', reason: `http ${r.res.status}` };
}
