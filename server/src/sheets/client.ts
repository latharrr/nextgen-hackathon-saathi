/**
 * Minimal Sheets API v4 client over fetch. https://developers.google.com/workspace/sheets/api/reference/rest
 * Raw HTTP bodies never leave this file: callers get typed results only.
 */
import type { Log } from '../log.js';
import { getGoogleAccessToken, type GoogleDeps } from '../oauth/google.js';
import { redactText } from '../redact.js';

export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
export type SheetsErrorCode = 'not_found' | 'permission' | 'api_disabled' | 'rate_limited' | 'auth' | 'invalid_range' | 'unknown' | 'missing_scope';
export type SheetsResult<T> = { ok: true; data: T } | { ok: false; code: SheetsErrorCode };
export type SheetsDeps = {
  google: GoogleDeps;
  baseUrl: string; // GOOGLE_SHEETS_BASE_URL
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  requestTimeoutMs?: number;
  log?: Log;
};
export type Meta = { title: string; timeZone: string | null; sheets: { title: string; rowCount: number; columnCount: number }[] };
export type ValueRange = { range: string; values: string[][] };

const BACKOFF = [1000, 4000];

/**
 * Google answers 403 for several unrelated reasons; only a plain PERMISSION_DENIED means "this account can't open
 * the spreadsheet". https://cloud.google.com/apis/design/errors (ErrorInfo.reason)
 */
export function classify403(body: string): SheetsErrorCode {
  if (/SERVICE_DISABLED|has not been used|is disabled/i.test(body)) return 'api_disabled'; // Sheets API off in the Cloud project
  if (/ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient authentication scopes/i.test(body)) return 'missing_scope';
  if (/PERMISSION_DENIED/.test(body)) return 'permission';
  return 'unknown';
}
const sleepReal = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Missing row or missing scope: short-circuit before any HTTP call. */
export async function hasSheetsScope(d: SheetsDeps, studentId: string): Promise<boolean> {
  const t = await d.google.db.getOAuthTokens(studentId, 'google');
  return !!t && t.scopes.includes(SHEETS_SCOPE);
}

type Req = { method: 'GET' | 'POST' | 'PUT'; path: string; query?: Record<string, string>; body?: unknown; signal?: AbortSignal; retryUnknown: boolean };

async function call<T>(d: SheetsDeps, studentId: string, r: Req): Promise<SheetsResult<T>> {
  if (!(await hasSheetsScope(d, studentId))) return { ok: false, code: 'missing_scope' };
  const url = new URL(`${d.baseUrl.replace(/\/$/, '')}/v4/spreadsheets${r.path ? `/${r.path}` : ''}`);
  for (const [k, v] of Object.entries(r.query ?? {})) url.searchParams.set(k, v);
  const sleep = d.sleep ?? sleepReal;
  let refreshed = false;
  let retries = 0;
  for (;;) {
    const token = await getGoogleAccessToken(d.google, studentId, refreshed).catch(() => null);
    if (!token) return { ok: false, code: 'auth' };
    let res: Response;
    try {
      const signals = [AbortSignal.timeout(d.requestTimeoutMs ?? 8000), ...(r.signal ? [r.signal] : [])];
      res = await (d.fetchImpl ?? fetch)(url, {
        method: r.method,
        headers: { authorization: `Bearer ${token}`, ...(r.body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: r.body !== undefined ? JSON.stringify(r.body) : undefined,
        signal: AbortSignal.any(signals),
      });
    } catch (e) {
      d.log?.debug({ err: redactText((e as Error).message).slice(0, 200) }, 'sheets network error');
      if (r.retryUnknown && retries < BACKOFF.length) {
        await sleep(BACKOFF[retries++]!);
        continue;
      }
      return { ok: false, code: 'unknown' };
    }
    if (res.ok) {
      const json = (await res.json().catch(() => null)) as T | null;
      return json === null ? { ok: false, code: 'unknown' } : { ok: true, data: json };
    }
    const text = await res.text().catch(() => '');
    d.log?.debug({ status: res.status, body: redactText(text).slice(0, 200) }, 'sheets error response');
    if (res.status === 401 && !refreshed) {
      refreshed = true;
      continue;
    }
    // 429 means the request was not processed, so it is always safe to retry; 5xx only when the caller allows it.
    if ((res.status === 429 || (res.status >= 500 && r.retryUnknown)) && retries < BACKOFF.length) {
      const after = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 10_000) : BACKOFF[retries]!);
      retries++;
      continue;
    }
    if (res.status === 401) return { ok: false, code: 'auth' };
    if (res.status === 403) return { ok: false, code: classify403(text) };
    if (res.status === 404) return { ok: false, code: 'not_found' };
    if (res.status === 429) return { ok: false, code: 'rate_limited' };
    if (res.status === 400 && /range/i.test(text)) return { ok: false, code: 'invalid_range' };
    return { ok: false, code: 'unknown' };
  }
}

const enc = encodeURIComponent;

export async function getMeta(d: SheetsDeps, studentId: string, id: string, signal?: AbortSignal): Promise<SheetsResult<Meta>> {
  const r = await call<{ properties?: { title?: string; timeZone?: string }; sheets?: { properties?: { title?: string; gridProperties?: { rowCount?: number; columnCount?: number } } }[] }>(d, studentId, {
    method: 'GET', path: enc(id), query: { fields: 'spreadsheetId,properties.title,properties.timeZone,sheets.properties.title,sheets.properties.gridProperties' }, signal, retryUnknown: true,
  });
  if (!r.ok) return r;
  return {
    ok: true,
    data: {
      title: r.data.properties?.title ?? '(untitled)',
      timeZone: r.data.properties?.timeZone ?? null,
      sheets: (r.data.sheets ?? []).map((s) => ({ title: s.properties?.title ?? '', rowCount: s.properties?.gridProperties?.rowCount ?? 0, columnCount: s.properties?.gridProperties?.columnCount ?? 0 })),
    },
  };
}

const asStrings = (rows: unknown): string[][] => (Array.isArray(rows) ? rows.map((row) => (Array.isArray(row) ? row.map((c) => String(c ?? '')) : [])) : []);

export async function getValues(d: SheetsDeps, studentId: string, id: string, range: string, signal?: AbortSignal): Promise<SheetsResult<ValueRange>> {
  const r = await call<{ range?: string; values?: unknown }>(d, studentId, { method: 'GET', path: `${enc(id)}/values/${enc(range)}`, query: { majorDimension: 'ROWS' }, signal, retryUnknown: true });
  return r.ok ? { ok: true, data: { range: r.data.range ?? range, values: asStrings(r.data.values) } } : r;
}

/**
 * Cells as typed values: numbers stay numbers and date cells come back as serial numbers (days since 1899-12-30 in the
 * spreadsheet's time zone), so a locale-formatted "12/3/2026" is never re-parsed as text.
 * https://developers.google.com/workspace/sheets/api/reference/rest/v4/ValueRenderOption and …/DateTimeRenderOption
 */
export async function getRawValues(d: SheetsDeps, studentId: string, id: string, range: string, signal?: AbortSignal): Promise<SheetsResult<{ range: string; values: unknown[][] }>> {
  const r = await call<{ range?: string; values?: unknown }>(d, studentId, {
    method: 'GET', path: `${enc(id)}/values/${enc(range)}`, query: { majorDimension: 'ROWS', valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER' }, signal, retryUnknown: true,
  });
  if (!r.ok) return r;
  const rows = Array.isArray(r.data.values) ? r.data.values.map((row) => (Array.isArray(row) ? (row as unknown[]) : [])) : [];
  return { ok: true, data: { range: r.data.range ?? range, values: rows } };
}

/** No automatic retry on an unknown outcome: append has no idempotency, the caller verifies by reading back. */
export async function appendRow(d: SheetsDeps, studentId: string, id: string, range: string, values: string[][], signal?: AbortSignal): Promise<SheetsResult<{ updatedRange: string | null }>> {
  const r = await call<{ updates?: { updatedRange?: string } }>(d, studentId, {
    method: 'POST', path: `${enc(id)}/values/${enc(range)}:append`, query: { valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS' },
    body: { range, majorDimension: 'ROWS', values }, signal, retryUnknown: false,
  });
  return r.ok ? { ok: true, data: { updatedRange: r.data.updates?.updatedRange ?? null } } : r;
}

/** Same values overwrite the same cells, so retrying is safe. */
export async function updateRange(d: SheetsDeps, studentId: string, id: string, range: string, values: string[][], signal?: AbortSignal): Promise<SheetsResult<{ updatedRange: string | null }>> {
  const r = await call<{ updatedRange?: string }>(d, studentId, {
    method: 'PUT', path: `${enc(id)}/values/${enc(range)}`, query: { valueInputOption: 'USER_ENTERED' }, body: { range, majorDimension: 'ROWS', values }, signal, retryUnknown: true,
  });
  return r.ok ? { ok: true, data: { updatedRange: r.data.updatedRange ?? null } } : r;
}

/**
 * spreadsheets.create (https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/create), under
 * the same spreadsheets scope. Headers go in as plain strings (stringValue), so nothing can become a formula. Never
 * retried: create has no idempotency, and a doubtful outcome is reported, not repeated.
 */
export async function createSpreadsheet(d: SheetsDeps, studentId: string, title: string, headers: string[], signal?: AbortSignal): Promise<SheetsResult<{ spreadsheetId: string; url: string }>> {
  const r = await call<{ spreadsheetId?: string; spreadsheetUrl?: string }>(d, studentId, {
    method: 'POST', path: '', query: { fields: 'spreadsheetId,spreadsheetUrl' },
    body: { properties: { title }, sheets: [{ properties: { title: 'Sheet1' }, data: [{ startRow: 0, startColumn: 0, rowData: [{ values: headers.map((h) => ({ userEnteredValue: { stringValue: h } })) }] }] }] },
    signal, retryUnknown: false,
  });
  if (!r.ok) return r;
  if (!r.data.spreadsheetId) return { ok: false, code: 'unknown' };
  return { ok: true, data: { spreadsheetId: r.data.spreadsheetId, url: r.data.spreadsheetUrl ?? `https://docs.google.com/spreadsheets/d/${r.data.spreadsheetId}/edit` } };
}
