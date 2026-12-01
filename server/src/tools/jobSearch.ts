/**
 * search_jobs (read) and prepare_job_rows (draft). Job search reuses the Phase 3 research search (same provider,
 * same daily research cap); saving reuses the existing append_sheet_row card (one row) or the bundle card (2-3 rows).
 * Nothing here writes to a sheet: rows are built from the stored result set by index, and the card hash covers them.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { istDay } from '../queue/worker.js';
import { search, type SearchDeps } from '../research/search.js';
import { getMeta, getRawValues, type SheetsDeps } from '../sheets/client.js';
import { a1 } from '../sheets/ranges.js';
import { RLINES } from '../reminders/copy.js';
import { JOB_LINES, jobsSkipped } from '../jobs/copy.js';
import { canonicalUrl, JOB_RESULTS_TTL_MS, JOB_SHOW_MAX, MOCK_JOBS, queryFromStudent, renderJobList, toJobResults, type JobResult } from '../jobs/jobSearch.js';
import type { Tool } from './registry.js';

export type JobDeps = { enabled: boolean; mock: boolean; search: SearchDeps; researchCap: number; dailyMax: number; sheets: SheetsDeps | null; readMaxRows: number; now: () => Date };
const fixed = (reply: string) => ({ ok: true, data: { reply }, reply, endTurn: true });
const cellText = (c: unknown) => String(c ?? '').trim();

/** Tracker columns by header name; unknown columns stay empty. Never invents a company. */
export function rowFor(header: string[], r: JobResult): string[] {
  const find = (re: RegExp) => header.findIndex((h) => re.test(h.toLowerCase()));
  const link = find(/link|url|posting/);
  if (link < 0) return [r.title, r.url, r.domain];
  const out: string[] = Array.from({ length: header.length }, () => '');
  const role = find(/role|position|title|job/);
  const source = find(/source/);
  out[link] = r.url;
  if (role >= 0) out[role] = r.title;
  if (source >= 0) out[source] = r.domain;
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

export function jobSearchTools(d: JobDeps): Tool[] {
  if (!d.enabled) return [];
  const searchJobs: Tool<{ query_text: string; location?: string; role?: string }> = {
    name: 'search_jobs',
    description:
      "Find job or internship listings ('find me SDE roles in Punjab'). Use only the student's own words for query_text, role and location. The server sends the numbered list with real links itself and ends the turn: never restate, rank or add listings, and never say the student is eligible.",
    level: 'read',
    idempotent: true,
    input: z.object({ query_text: z.string().min(2).max(200), location: z.string().max(80).optional(), role: z.string().max(80).optional() }).strict(),
    audit: (input, r) => ({ input: `query length ${String((input as { query_text?: string })?.query_text ?? '').length}`, result: r.ok ? `${String((r.data as { count?: number })?.count ?? 0)} results` : String(r.error) }),
    run: async (ctx, i) => {
      const q = [i.role, i.query_text, i.location].filter(Boolean).join(' ');
      if (!queryFromStudent(q, (await ctx.db.messageText(ctx.studentId, ctx.waMessageId)) ?? '')) return { ok: false, data: null, error: "query_not_from_student: build the query only from the student's own words" };
      if (!(await ctx.db.bumpDailyCounter(istDay(), 'job_search', ctx.studentId, d.dailyMax))) return { ok: false, data: null, error: `daily job search limit reached (${d.dailyMax})` };
      let jobs: JobResult[];
      if (d.mock) jobs = MOCK_JOBS(q);
      else {
        if (!(await ctx.db.bumpDailyCounter(istDay(), 'research_query', ctx.studentId, d.researchCap))) return { ok: false, data: null, error: `daily research limit reached (${d.researchCap})` };
        const r = await search(d.search, q, ctx.signal);
        jobs = r.ok ? toJobResults(r.results) : [];
      }
      // never the same posting (canonical URL) to the same student within 24 hours: the daily counters for today and
      // yesterday (IST) hold one mark per shown posting, so a repeat is held back for 24 to 48 hours
      const now = d.now();
      const fresh: JobResult[] = [];
      for (const j of jobs) {
        if (fresh.length >= JOB_SHOW_MAX) break;
        const key = `${ctx.studentId}:${createHash('sha256').update(canonicalUrl(j.url) ?? j.url).digest('hex').slice(0, 32)}`;
        if (!(await ctx.db.bumpDailyCounter(istDay(new Date(now.getTime() - 86_400_000)), 'job_seen', key, 1))) continue; // shown yesterday
        if (!(await ctx.db.bumpDailyCounter(istDay(now), 'job_seen', key, 1))) continue; // shown today
        fresh.push(j);
      }
      if (jobs.length && !fresh.length) return { ok: true, data: { count: 0, reply: JOB_LINES.noNew }, reply: JOB_LINES.noNew, endTurn: true };
      if (fresh.length) await ctx.db.putJobResults(ctx.studentId, fresh, new Date(now.getTime() + JOB_RESULTS_TTL_MS).toISOString());
      const reply = renderJobList(fresh);
      return { ok: true, data: { count: fresh.length, reply }, reply, endTurn: true };
    },
  };

  const prepareRows: Tool<{ picks: number[] }> = {
    name: 'prepare_job_rows',
    description: "Save listings from the last search_jobs list to the student's tracker ('add 2 and 5 to my tracker'). picks are the list numbers. The server builds the rows from its stored list and shows the Yes / Edit / No card.",
    level: 'draft',
    idempotent: true,
    input: z.object({ picks: z.array(z.number().int().min(1).max(99)).min(1).max(8) }).strict(),
    run: async (ctx, { picks }) => {
      const set = await ctx.db.getJobResults(ctx.studentId, d.now());
      const want = [...new Set(picks)];
      if (!set || want.some((n) => n > set.length)) return fixed(JOB_LINES.expired);
      if (want.length > 3) return fixed(JOB_LINES.tooMany);
      const t = await ctx.db.getSheetByAlias(ctx.studentId, 'tracker');
      if (!t) return fixed(RLINES.noTracker);
      if (!d.sheets) return { ok: false, data: null, error: 'google_not_configured' };
      const meta = await getMeta(d.sheets, ctx.studentId, t.spreadsheet_id, ctx.signal);
      if (!meta.ok) return { ok: false, data: null, error: meta.code === 'missing_scope' ? 'missing_scope' : `${meta.code}: Saathi can't open the tracker` };
      const sheet = meta.data.sheets[0]?.title;
      if (!sheet) return { ok: false, data: null, error: 'the tracker has no sheets' };
      const v = await getRawValues(d.sheets, ctx.studentId, t.spreadsheet_id, a1(sheet, `A1:Z${d.readMaxRows}`), ctx.signal);
      if (!v.ok) return { ok: false, data: null, error: v.code === 'missing_scope' ? 'missing_scope' : `${v.code}: Saathi can't read the tracker` };
      const have = new Set(v.data.values.flat().map((c) => canonicalUrl(cellText(c))).filter(Boolean));
      const skipped = want.filter((n) => have.has(canonicalUrl(set[n - 1]!.url)));
      const add = want.filter((n) => !skipped.includes(n));
      if (!add.length) return fixed(JOB_LINES.allInTracker);
      const header = (v.data.values[0] ?? []).map(cellText);
      const step = (n: number) => ({ tool: 'append_sheet_row' as const, action: 'append', target: meta.data.title, payload: { spreadsheetId: t.spreadsheet_id, sheet, values: rowFor(header, set[n - 1]!) } });
      const req = add.length === 1 ? { ...step(add[0]!), kind: 'action' as const } : { tool: 'bundle', action: 'run_in_order', target: meta.data.title, payload: { steps: add.map(step) }, kind: 'action' as const };
      const r = await ctx.requestApproval(req);
      if (!r.ok) return { ok: false, data: null, error: r.error };
      return { ok: true, data: { ref: r.ref, rows: add }, approvalId: r.approvalId, ...(skipped.length ? { reply: jobsSkipped(skipped) } : {}) };
    },
  };
  return [searchJobs, prepareRows] as Tool[];
}
