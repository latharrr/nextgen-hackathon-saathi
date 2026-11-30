/** Sources rule, enforced in code: a research reply may only cite pages fetched in this turn. */
import { LINES } from '../copy.js';

export function normUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const path = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return null;
  }
}

const URLS = /https?:\/\/[^\s<>()"'*]+[^\s<>()"'*.,;:!?]/g;
// the header line, with or without the model's own words after the colon: everything under it is rebuilt from fetched URLs
const SOURCES_LINE = /^\s*[*_]*sources[*_]*\s*(?::[^\n]*)?$/im;

/**
 * fetched: original final URLs of pages fetched successfully this turn.
 * Unfetched URLs are removed (from the body too); no source left -> the fixed no-source line;
 * cited URLs without a Sources block -> one is built from the fetched URLs it used (or all fetched when it named none).
 */
export function enforceSources(reply: string, fetched: string[]): string {
  if (reply.trim().startsWith(LINES.noSource)) return reply;
  const allowed = new Map<string, string>();
  for (const f of fetched) {
    const n = normUrl(f);
    if (n && !allowed.has(n)) allowed.set(n, f);
  }
  const m = SOURCES_LINE.exec(reply);
  const body = m ? reply.slice(0, m.index) : reply;
  const listed = m ? [...reply.slice(m.index + m[0].length).matchAll(URLS)].map((x) => x[0]) : [];
  const cited = [...body.matchAll(URLS)].map((x) => x[0]);
  const keep = (urls: string[]) => [...new Set(urls.map(normUrl).filter((n): n is string => !!n && allowed.has(n)))].map((n) => allowed.get(n)!);
  const cleanBody = body.replace(URLS, (u) => (allowed.has(normUrl(u) ?? '') ? u : '')).replace(/[ \t]+\n/g, '\n').trim();
  const sources = m ? keep(listed) : keep(cited).length ? keep(cited) : [...allowed.values()];
  if (!sources.length || !cleanBody) return LINES.noSource;
  return `${cleanBody}\n\n${LINES.sourcesHeader}\n${sources.join('\n')}`;
}
