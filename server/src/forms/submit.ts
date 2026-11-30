/**
 * POST to formResponse: the unofficial, undocumented route a browser uses. Fixed host only (the forms base, which is
 * https://docs.google.com outside tests), no redirects off that host, and never an automatic retry: a form POST has no
 * idempotency key and a duplicate application is worse than an uncertain one.
 */
import { htmlToText } from '../research/fetchPage.js';
import { FORM_ID } from './parseUrl.js';

export type SubmitDeps = { baseUrl: string; fetchImpl?: typeof fetch; timeoutMs: number };
export type SubmitOutcome = { kind: 'confirmed'; text: string } | { kind: 'unknown'; reason: string } | { kind: 'failed'; reason: string };

const BOILERPLATE = /^(submit another response|edit your response|google forms|this content is neither created nor endorsed by google\.?|report abuse|terms of service|privacy policy|view score|-|·|\|)$/i;

/** The confirmation message on the page formResponse answers with (assumed shape: confirmation.html fixture). */
export function confirmationText(html: string, formTitle: string): string {
  const { title, text } = htmlToText(html);
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && l !== title && l !== formTitle && !BOILERPLATE.test(l));
  return (line ?? 'Your response has been recorded.').slice(0, 200);
}

export async function postFormResponse(d: SubmitDeps, publicId: string, formTitle: string, body: string, signal?: AbortSignal): Promise<SubmitOutcome> {
  if (!FORM_ID.test(publicId)) return { kind: 'failed', reason: 'bad form id' };
  const base = new URL(d.baseUrl);
  let url = new URL(`/forms/d/e/${publicId}/formResponse`, base);
  const deadline = AbortSignal.any([AbortSignal.timeout(d.timeoutMs), ...(signal ? [signal] : [])]);
  let method: 'POST' | 'GET' = 'POST';
  for (let hop = 0; hop < 3; hop++) {
    if (url.origin !== base.origin) return { kind: 'failed', reason: `redirected off ${base.hostname} (${url.hostname})` };
    let res: Response;
    try {
      res = await (d.fetchImpl ?? fetch)(url, {
        method,
        redirect: 'manual',
        headers: method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {},
        body: method === 'POST' ? body : undefined,
        signal: deadline,
      });
    } catch (e) {
      return { kind: 'unknown', reason: (e as Error).name === 'TimeoutError' || deadline.aborted ? 'timeout' : 'network' }; // the POST may or may not have landed
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return { kind: 'unknown', reason: `http ${res.status} without location` };
      url = new URL(loc, url);
      method = 'GET';
      continue;
    }
    const html = (await res.text().catch(() => '')).slice(0, 512 * 1024);
    if (!res.ok) return { kind: 'failed', reason: `http ${res.status}` };
    // The form itself coming back (instead of the confirmation page) means Google refused the answers.
    if (html.includes('FB_PUBLIC_LOAD_DATA_')) return { kind: 'failed', reason: 'the form came back instead of a confirmation (answers refused)' };
    return { kind: 'confirmed', text: confirmationText(html, formTitle) };
  }
  return { kind: 'failed', reason: 'too many redirects' };
}
