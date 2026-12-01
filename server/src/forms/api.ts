/**
 * Google Forms API v1 (https://developers.google.com/workspace/forms/api/reference/rest/v1/forms), scope forms.body.
 * The ONLY code that calls forms.googleapis.com, and only these three calls:
 *   POST /v1/forms?unpublished=true      forms.create: "Only the Info.title and Info.document_title fields are copied"
 *   POST /v1/forms/{id}:batchUpdate      add the questions (createItem with location.index)
 *   POST /v1/forms/{id}:setPublishSettings  publish once the questions are in (a half-built form is never public)
 * No get, no delete, no responses, no Drive permission change. Never retried: create has no idempotency.
 * The respondent routes in fill.ts/scan.ts (docs.google.com) are a separate, older path for filling public forms.
 */
import { getGoogleAccessToken, type GoogleDeps } from '../oauth/google.js';

const ORIGIN = 'https://forms.googleapis.com';
const ID = /^[A-Za-z0-9_-]{10,200}$/;
export type FormsApiDeps = { google: GoogleDeps; fetchImpl?: typeof fetch; timeoutMs?: number; origin?: string };
export type NewQuestion = { title: string; type: 'rating' | 'paragraph' | 'short'; required: boolean };
export class FormsUrlRefused extends Error {}

export function assertFormsAllowed(method: string, url: string, origin = ORIGIN): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new FormsUrlRefused('not a URL');
  }
  if (u.origin !== origin || u.username || u.password || method !== 'POST') throw new FormsUrlRefused(`Forms call not allowed: ${method} ${u.host}${u.pathname}`);
  const keys = [...u.searchParams.keys()];
  if (u.pathname === '/v1/forms' && keys.length === 1 && u.searchParams.get('unpublished') === 'true') return;
  const m = /^\/v1\/forms\/([^/:]+):(batchUpdate|setPublishSettings)$/.exec(u.pathname);
  if (m && ID.test(m[1]!) && !keys.length) return;
  throw new FormsUrlRefused(`Forms call not allowed: ${method} ${u.pathname}`);
}

/** One question as a createItem request. Rating is a 1-5 scale. */
export const itemRequest = (q: NewQuestion, index: number) => ({
  createItem: {
    item: {
      title: q.title,
      questionItem: { question: { required: q.required, ...(q.type === 'rating' ? { scaleQuestion: { low: 1, high: 5, lowLabel: 'Poor', highLabel: 'Excellent' } } : { textQuestion: { paragraph: q.type === 'paragraph' } }) } },
    },
    location: { index },
  },
});

type Err = { error?: { status?: string; message?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] } } | null;
const kindOf = (status: number, j: Err) => {
  const text = `${j?.error?.status ?? ''} ${j?.error?.message ?? ''} ${JSON.stringify(j?.error?.details ?? '')} ${j?.error?.errors?.map((e) => e.reason).join(' ') ?? ''}`;
  if (status === 403 && /SERVICE_DISABLED|has not been used|is disabled/i.test(text)) return 'api_off' as const;
  if (status === 403 && /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient/i.test(text)) return 'scope' as const;
  return null;
};

async function post(d: FormsApiDeps, studentId: string, url: string, body: unknown, signal?: AbortSignal) {
  assertFormsAllowed('POST', url, d.origin);
  for (const force of [false, true]) {
    const token = await getGoogleAccessToken(d.google, studentId, force).catch(() => null);
    if (!token) return { kind: 'noauth' as const };
    let res: Response;
    try {
      res = await (d.fetchImpl ?? fetch)(url, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(d.timeoutMs ?? 15_000), ...(signal ? [signal] : [])]),
      });
    } catch (e) {
      return { kind: 'neterr' as const, name: (e as Error).name };
    }
    if (res.status === 401 && !force) continue; // one refresh, then once more
    return { kind: 'response' as const, status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  }
  return { kind: 'noauth' as const };
}

export type CreateOutcome =
  | { kind: 'created'; formId: string; editUrl: string; responderUrl: string | null; publicId: string | null; published: boolean }
  | { kind: 'partial'; editUrl: string } // the form exists but the questions did not go in
  | { kind: 'scope' } | { kind: 'api_off' } | { kind: 'failed'; reason: string } | { kind: 'unknown'; reason: string };

export async function createForm(d: FormsApiDeps, studentId: string, title: string, questions: NewQuestion[], signal?: AbortSignal): Promise<CreateOutcome> {
  const origin = d.origin ?? ORIGIN;
  const c = await post(d, studentId, `${origin}/v1/forms?unpublished=true`, { info: { title, documentTitle: title } }, signal);
  if (c.kind === 'noauth') return { kind: 'failed', reason: 'google_auth' };
  if (c.kind === 'neterr') return { kind: 'unknown', reason: c.name };
  if (c.status < 200 || c.status >= 300) {
    const k = kindOf(c.status, c.json as Err);
    return k ? { kind: k } : c.status >= 500 ? { kind: 'unknown', reason: `http ${c.status}` } : { kind: 'failed', reason: `http ${c.status}` };
  }
  const formId = typeof c.json?.formId === 'string' && ID.test(c.json.formId) ? c.json.formId : null;
  if (!formId) return { kind: 'unknown', reason: 'create without formId' };
  const editUrl = `https://docs.google.com/forms/d/${formId}/edit`;
  const responderUrl = typeof c.json?.responderUri === 'string' && c.json.responderUri.startsWith('https://docs.google.com/forms/') ? c.json.responderUri : null;
  const publicId = responderUrl ? (/\/forms\/d\/e\/([A-Za-z0-9_-]{20,})\//.exec(responderUrl)?.[1] ?? null) : null;
  const b = await post(d, studentId, `${origin}/v1/forms/${formId}:batchUpdate`, { requests: questions.map(itemRequest) }, signal);
  if (b.kind !== 'response' || b.status < 200 || b.status >= 300) return { kind: 'partial', editUrl };
  const p = await post(d, studentId, `${origin}/v1/forms/${formId}:setPublishSettings`, { publishSettings: { publishState: { isPublished: true, isAcceptingResponses: true } }, updateMask: 'publishState' }, signal);
  const published = p.kind === 'response' && p.status >= 200 && p.status < 300;
  return { kind: 'created', formId, editUrl, responderUrl, publicId, published };
}
