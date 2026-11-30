/**
 * Web search. One provider in Phase 3: the free DuckDuckGo HTML endpoint (no key). It is unofficial and
 * rate-limited and often challenges datacenter IPs, so "search unavailable" is a normal outcome, never a throw.
 */
import type { Log } from '../log.js';
import { decodeEntities } from './fetchPage.js';

export type SearchResult = { title: string; url: string; snippet: string };
export type SearchOutcome = { ok: true; results: SearchResult[] } | { ok: false; code: 'unavailable'; detail: string };
export type SearchDeps = { provider: 'duckduckgo'; baseUrl: string; timeoutMs: number; maxResults: number; fetchImpl?: typeof fetch; log?: Log };

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const text = (html: string) => decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const attr = (attrs: string, name: string) => decodeEntities(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs)?.[1] ?? '');
const ANOMALY = /anomaly-modal|anomaly_modal|bots use DuckDuckGo too|challenge-form|g-recaptcha|Unfortunately, bots/i;

/** Result links are redirect-wrapped (//duckduckgo.com/l/?uddg=<target>); ads go through y.js. */
export function realTarget(href: string): string | null {
  let u: URL;
  try {
    u = new URL(href, 'https://duckduckgo.com');
  } catch {
    return null;
  }
  if (/(^|\.)duckduckgo\.com$/i.test(u.hostname)) {
    if (u.pathname.startsWith('/y.js')) return null; // ad
    const target = u.searchParams.get('uddg');
    if (!target) return null;
    try {
      u = new URL(target);
    } catch {
      return null;
    }
  }
  return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
}

export function parseDuckDuckGo(html: string, max: number): SearchResult[] {
  const out: SearchResult[] = [];
  const blocks = html.split(/<div\b(?=[^>]*\bclass="[^"]*\bresult\b)/i).slice(1);
  for (const b of blocks) {
    const head = /^[^>]*>/.exec(b)?.[0] ?? '';
    if (/result--ad|result--ad--small/i.test(head)) continue;
    const a = /<a\b([^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/i.exec(b);
    if (!a) continue;
    const url = realTarget(attr(a[1]!, 'href'));
    if (!url || out.some((r) => r.url === url)) continue;
    const sn = /<(?:a|div|td)\b[^>]*\bclass="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i.exec(b);
    out.push({ title: text(a[2]!).slice(0, 200), url, snippet: text(sn?.[1] ?? '').slice(0, 300) });
    if (out.length >= max) break;
  }
  return out;
}

export async function search(d: SearchDeps, query: string, signal?: AbortSignal): Promise<SearchOutcome> {
  const u = new URL(d.baseUrl);
  u.searchParams.set('q', query);
  let res: Response;
  try {
    res = await (d.fetchImpl ?? fetch)(u, { headers: { 'user-agent': UA, accept: 'text/html' }, signal: AbortSignal.any([AbortSignal.timeout(d.timeoutMs), ...(signal ? [signal] : [])]) });
  } catch {
    return { ok: false, code: 'unavailable', detail: 'no answer from the search provider' };
  }
  if (res.status === 202 || res.status === 403 || res.status === 429 || res.status >= 500 || !res.ok) {
    return { ok: false, code: 'unavailable', detail: `search provider answered HTTP ${res.status}` };
  }
  const html = await res.text().catch(() => '');
  if (ANOMALY.test(html)) return { ok: false, code: 'unavailable', detail: 'search provider asked for a bot check' };
  const results = parseDuckDuckGo(html, d.maxResults);
  if (!results.length && !/no results|No\s+more\s+results|result--no-result/i.test(html)) d.log?.warn({ bytes: html.length }, 'search markup not recognised; returning no results');
  return { ok: true, results };
}
