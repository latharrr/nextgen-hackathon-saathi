/**
 * Stub model, forms part (tests and the simulator only). Deterministic: scan -> prepare_form with answers taken from
 * the confirmed facts in the system prompt and from the student's replies to "One thing I need for this form:" lines.
 * Also drives the demo chain "research row N": read_sheet -> fetch_page(job link) -> scan_form -> prepare_form
 * (with then_update for the tracker), and "done" -> verify_form_submission -> read_sheet -> tracker update card.
 */
import { LINES } from '../../copy.js';
import type { Turn } from '../transcript.js';

type Call = { name: string; input: unknown };
type Out = { calls: Call[] } | { text: string } | null;
type Res = { name: string; ok: boolean; data: Record<string, unknown> };

const FACT_FOR: [RegExp, string][] = [
  [/\bname\b/i, 'name_preferred'], [/roll/i, 'roll_number'], [/cgpa/i, 'cgpa'], [/12th/i, 'twelfth_percentage'], [/resume/i, 'resume_link'],
  [/branch/i, 'branch'], [/college/i, 'college'], [/\byear of study\b/i, 'year'], [/skills/i, 'skills'], [/city/i, 'city'],
];
const CHAIN = /research (?:the opening in )?row (\d+)/i;
const FILL = /^form:\s*fill\s+(.+)$/i;

const texts = (t: Turn) => t.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
function results(turns: Turn[]): Res[] {
  const out: Res[] = [];
  for (const t of turns) for (const p of t.parts) if (p.type === 'tool_result') {
    const o = p.output as { ok: boolean; data: unknown };
    out.push({ name: p.name, ok: o.ok, data: (o.data && typeof o.data === 'object' ? o.data : {}) as Record<string, unknown> });
  }
  return out;
}

/** The form command this turn belongs to: the newest one, skipping over replies to "One thing I need" questions and "done". */
function command(turns: Turn[]): { kind: 'fill'; ref: string } | { kind: 'chain'; row: number } | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]!.role !== 'user') continue;
    const s = texts(turns[i]!).trim();
    if (!s) continue;
    const f = FILL.exec(s);
    if (f) return { kind: 'fill', ref: f[1]!.trim() };
    const c = CHAIN.exec(s);
    if (c) return { kind: 'chain', row: Number(c[1]) };
    const prev = turns.slice(0, i).reverse().find((t) => t.role === 'assistant' && texts(t).trim());
    const answering = prev && (texts(prev).includes(LINES.formMissingPrefix) || texts(prev).includes(LINES.formReviewAsk));
    if (!answering && !/^(done|submitted)\b/i.test(s)) return null;
  }
  return null;
}

/** Student answers: each "One thing I need for this form: <title>" followed by the student's next message. */
function told(turns: Turn[]): { title: string; value: string }[] {
  const out: { title: string; value: string }[] = [];
  for (let i = 0; i < turns.length - 1; i++) {
    const a = texts(turns[i]!);
    const at = a.indexOf(LINES.formMissingPrefix);
    if (turns[i]!.role !== 'assistant' || at < 0) continue;
    const next = turns.slice(i + 1).find((t) => t.role === 'user' && texts(t).trim());
    // the question title without its "(options)" / "(optional: ...)" tails; a later answer to the same title wins
    const title = a.slice(at + LINES.formMissingPrefix.length).replace(/(\s*\([^()]*\))+\s*$/, '').trim();
    if (next) out.unshift({ title, value: texts(next).trim() });
  }
  return out;
}

const facts = (system: string) => Object.fromEntries([...(/<profile_facts[^>]*>([\s\S]*?)<\/profile_facts>/.exec(system)?.[1] ?? '').matchAll(/^- ([a-z_]+): (.*)$/gm)].map((m) => [m[1]!, m[2]!.trim()]));

/** Student replies to a review that are not "OK": edit requests for the drafts, oldest first. */
function edits(turns: Turn[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < turns.length - 1; i++) {
    if (turns[i]!.role !== 'assistant' || !texts(turns[i]!).includes(LINES.formReviewAsk)) continue;
    const next = turns.slice(i + 1).find((t) => t.role === 'user' && texts(t).trim());
    const s = next ? texts(next).trim() : '';
    if (s && !/^(ok|okay)\b/i.test(s)) out.push(s);
  }
  return out;
}

/** A grounded draft in the student's voice from confirmed facts only, with the student's requested changes applied. */
function draftFor(system: string, turns: Turn[]): string {
  const f = facts(system);
  let text = `I'm ${f.name_preferred ?? 'a student'}${f.branch ? `, a ${f.branch} student` : ''}${f.cgpa ? ` with a CGPA of ${f.cgpa}` : ''}. I want this role because it matches what I want to learn next, and I will bring steady, careful work to the team.`;
  for (const e of edits(turns)) {
    const add = /^(?:also )?(?:say|mention|add)(?: that)? (.+?)[.!]?$/i.exec(e);
    if (add) text += ` Also, ${add[1]}.`;
    else if (/shorter/i.test(e)) text = text.split(/(?<=\.)\s+/)[0]!;
  }
  return text;
}

function answersFor(block: string, system: string, turns: Turn[]) {
  const f = facts(system);
  const said = told(turns);
  const out: { entryId: string; value: string; source: string }[] = [];
  for (const m of block.matchAll(/^entry=(\S+) \| (\w+) \| (\w+) \| (.*?)(?: \(|$| \|)/gm)) {
    const [, entryId, , , title] = m as unknown as [string, string, string, string, string];
    const t = said.find((x) => title.startsWith(x.title) || x.title.startsWith(title));
    if (t) {
      out.push({ entryId, value: t.value, source: 'student_message' });
      continue;
    }
    const key = FACT_FOR.find(([re]) => re.test(title))?.[1];
    if (key && f[key]) out.push({ entryId, value: f[key], source: `fact:${key}` });
  }
  return out;
}

/** Row N of a read_sheet block: header cells, row cells, and the status column letter. */
function row(read: Res, n: number) {
  const block = String(read.data.rows ?? '');
  const cells = (k: number) => (new RegExp(`^row ${k}: (.*)$`, 'm').exec(block)?.[1] ?? '').split(' | ').map((c) => c.trim());
  const header = cells(1).map((h) => h.toLowerCase());
  const r = cells(n);
  const at = (re: RegExp) => r[header.findIndex((h) => re.test(h))] ?? '';
  const status = header.findIndex((h) => /status/.test(h));
  return { job: at(/job/) || r.find((c) => /^https?:\/\//.test(c) && !/\/forms\//.test(c)) || '', form: at(/form/), statusCell: status >= 0 ? `${String.fromCharCode(65 + status)}${n}` : null };
}

export function stubForms(turns: Turn[], system: string): Out {
  const cmd = command(turns);
  const said = (() => {
    for (let i = turns.length - 1; i >= 0; i--) if (turns[i]!.role === 'user' && texts(turns[i]!).trim()) return texts(turns[i]!).trim();
    return '';
  })();
  const last = turns[turns.length - 1]!;
  const now = last.role === 'user' ? results([last]) : [];
  const all = results(turns);
  const latest = (name: string) => [...all].reverse().find((r) => r.name === name);

  const remember = /^form:\s*remember\s+(\S+)\s+(\S+)(?:\s+responses\s+(\S+))?$/i.exec(said);
  if (!now.length && remember) return { calls: [{ name: 'remember_form', input: { alias: remember[1]!, url: remember[2]!, ...(remember[3] ? { responseSheetUrl: remember[3] } : {}) } }] };
  const scanOnly = /^form:\s*scan\s+(.+)$/i.exec(said);
  if (!now.length && scanOnly) return { calls: [{ name: 'scan_form', input: { alias_or_url: scanOnly[1]!.trim() } }] };

  // "done": verify, then (demo chain) read the tracker and propose the status update
  if (/^(done|submitted)\b/i.test(said)) {
    if (!now.length) return { calls: [{ name: 'verify_form_submission', input: {} }] };
    const v = now.find((r) => r.name === 'verify_form_submission');
    const chain = command(turns.slice(0, -1));
    if (v && v.ok && v.data.status === 'manual_verified') return chain?.kind === 'chain' ? { calls: [{ name: 'read_sheet', input: { alias_or_url: 'tracker' } }] } : { text: '' };
    const read = now.find((r) => r.name === 'read_sheet');
    if (read?.ok && chain?.kind === 'chain') {
      const cell = row(read, chain.row).statusCell;
      if (cell) return { calls: [{ name: 'request_approval', input: { tool: 'update_sheet_range', action: 'update', target: String(read.data.title), payload: { spreadsheetId: read.data.spreadsheetId, sheet: read.data.sheet, range: cell, values: [['Applied']] } } }] };
    }
    return v ? { text: '' } : null;
  }

  if (!cmd) return null;
  const ref = cmd.kind === 'fill' ? cmd.ref : null;
  if (!now.length) return cmd.kind === 'fill' ? { calls: [{ name: 'scan_form', input: { alias_or_url: ref } }] } : { calls: [{ name: 'read_sheet', input: { alias_or_url: 'tracker' } }] };

  const read = latest('read_sheet');
  const r = cmd.kind === 'chain' && read?.ok ? row(read, cmd.row) : null;
  if (now.some((x) => x.name === 'read_sheet') && r) {
    if (r.job) return { calls: [{ name: 'fetch_page', input: { url: r.job } }] };
    if (r.form) return { calls: [{ name: 'scan_form', input: { alias_or_url: r.form } }] };
    return { text: 'MOCK: row has no job or form link.' };
  }
  const page = now.find((x) => x.name === 'fetch_page');
  if (page && r) {
    const link = r.form || (page.ok ? (page.data.formLinks as string[] | undefined)?.[0] : undefined);
    return link ? { calls: [{ name: 'scan_form', input: { alias_or_url: link } }] } : { text: 'MOCK: no form link in the row or on the job page.' };
  }
  const scan = now.find((x) => x.name === 'scan_form');
  if (scan) {
    if (!scan.ok) return { text: `MOCK: scan failed (${JSON.stringify(scan.data).slice(0, 80)})` };
    const link = cmd.kind === 'fill' ? ref! : r?.form || (latest('fetch_page')?.data.formLinks as string[] | undefined)?.[0] || '';
    const then = cmd.kind === 'chain' && read && r?.statusCell ? { then_update: { spreadsheetId: read.data.spreadsheetId, sheet: read.data.sheet, range: r.statusCell, values: [['Applied']] } } : {};
    return { calls: [{ name: 'prepare_form', input: { alias_or_url: link, answers: answersFor(String(scan.data.questions ?? ''), system, turns), ...then } }] };
  }
  const prep = now.find((x) => x.name === 'prepare_form');
  if (prep?.ok && prep.data.status === 'needs_drafts') {
    const lastScan = latest('scan_form');
    const link = cmd.kind === 'fill' ? ref! : r?.form || (latest('fetch_page')?.data.formLinks as string[] | undefined)?.[0] || '';
    const then = cmd.kind === 'chain' && read && r?.statusCell ? { then_update: { spreadsheetId: read.data.spreadsheetId, sheet: read.data.sheet, range: r.statusCell, values: [['Applied']] } } : {};
    const drafts = (prep.data.questions as { entryId: string }[]).map((q) => ({ entryId: q.entryId, value: draftFor(system, turns), source: 'draft' }));
    return { calls: [{ name: 'prepare_form', input: { alias_or_url: link, answers: [...answersFor(String(lastScan?.data.questions ?? ''), system, turns), ...drafts], ...then } }] };
  }
  if (prep) return { text: prep.ok ? `MOCK: prepare_form says ${String(prep.data.status)}: ${JSON.stringify(prep.data.invalid ?? '').slice(0, 300)}` : `MOCK: prepare_form failed.` };
  return null;
}
