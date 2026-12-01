/**
 * Job search on top of the Phase 3 research search. The list the student sees is built here from the search results,
 * never from model prose: every URL, title and snippet comes from a result returned this turn, and the model's own
 * wording is not sent with the list at all. Nothing is ranked by fit and nothing claims eligibility.
 */
import type { SearchResult } from '../research/search.js';
import { JOB_LINES } from './copy.js';

export type JobResult = { url: string; title: string; snippet: string; domain: string };
export const JOB_MAX = 8; // results kept from one search, before the per-student dedupe
export const JOB_SHOW_MAX = 5; // listings shown per search
export const JOB_RESULTS_TTL_MS = 2 * 60 * 60_000;

/** Job boards and login-walled sites: never shown as a direct posting. Exact registrable domains. */
const BOARDS = ['linkedin.com', 'naukri.com', 'indeed.com', 'glassdoor.com', 'glassdoor.co.in', 'internshala.com', 'foundit.in', 'shine.com', 'monster.com', 'timesjobs.com', 'apna.co', 'cutshort.io', 'wellfound.com', 'instahyre.com', 'unstop.com', 'hirist.tech'];
export const isBoard = (domain: string) => BOARDS.some((b) => domain === b || domain.endsWith(`.${b}`));
const ALLOWED_EXTRA = new Set(['job', 'jobs', 'role', 'roles', 'internship', 'internships', 'hiring', 'openings', 'opening', 'careers', 'career', 'vacancy', 'vacancies', 'fresher', 'freshers', 'in', 'for', 'and', 'or', 'the', 'india', '2026', '2027']);
const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}+#.]{2,}/gu) ?? [];

/** The search query must come from the student's own words (plus a few generic job words). */
export function queryFromStudent(query: string, studentText: string): boolean {
  const said = new Set(words(studentText));
  return words(query).every((w) => said.has(w) || ALLOWED_EXTRA.has(w));
}

/** Canonical form for dedupe: lowercase host without www, no hash, no tracking params, no trailing slash. */
export function canonicalUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (/^(utm_|ref$|refid$|trk|gclid|fbclid)/i.test(k)) u.searchParams.delete(k);
  return `${u.protocol}//${u.hostname.replace(/^www\./, '').toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
}

const clean = (s: string, n: number) => s.replace(/[\u0000-\u001f<>*_~`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

export function toJobResults(results: SearchResult[]): JobResult[] {
  const seen = new Set<string>();
  const out: JobResult[] = [];
  for (const r of results) {
    const c = canonicalUrl(r.url);
    if (!c || seen.has(c)) continue;
    seen.add(c);
    out.push({ url: r.url, title: clean(r.title, 120), snippet: clean(r.snippet, 300), domain: new URL(r.url).hostname.replace(/^www\./, '').toLowerCase() });
    if (out.length >= JOB_MAX) break;
  }
  return out;
}

/**
 * The whole reply, built from stored results only: per job one line (the result's own title, which carries company and
 * location when the source shows them, plus its domain) and the link on its own line. The outbox sends each job as its
 * own message (one link per message); the footer is the final message. Deadline and pay are never stated.
 */
export function renderJobList(rs: JobResult[]): string {
  if (!rs.length) return JOB_LINES.none;
  const lines = rs.map((r, i) => `${i + 1}. ${r.title || r.domain} (${r.domain}${isBoard(r.domain) ? ', job board' : ''})\n${r.url}`);
  const boards = rs.every((r) => isBoard(r.domain)) ? `\n${JOB_LINES.onlyBoards}` : '';
  return `${lines.join('\n')}${boards}\nSay "add 2 to my tracker" to save one.\n${JOB_LINES.footer}`;
}

/** Fixed, clearly fake listings for LLM_MODE=stub (the simulator never shows real-looking jobs). */
export const MOCK_JOBS = (q: string): JobResult[] =>
  [1, 2, 3].map((i) => ({ url: `https://jobs-${i}.example.invalid/posting/${i}`, title: `MOCK ${clean(q, 40)} listing ${i}`, snippet: `MOCK listing ${i} for ${clean(q, 40)}`, domain: `jobs-${i}.example.invalid` }));
