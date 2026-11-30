/**
 * FormSchema built from the FB_PUBLIC_LOAD_DATA_ array embedded in a public form's viewform page.
 * The array layout is undocumented. Assumptions (all from the synthetic fixtures in server/test/fixtures/forms, to be
 * re-checked against a real form with `npm run check:form`):
 *   data[1][0] description, data[1][1] items, data[1][8] title (data[3] as fallback), data[1][10][6] >= 2 collects email.
 *   item = [itemId, title, help, typeCode, entries]; entry = [entryId, options, required(0|1), extra...].
 *   typeCode: 0 short, 1 paragraph, 2 multiple choice, 3 dropdown, 4 checkboxes, 5 linear scale, 7 grid, 9 date,
 *   10 time, 13 file upload; 6 text, 8 section break, 11 image, 12 video carry no answer.
 *   option = [label, ...]; option[4] === 1 marks the "Other" free-text option.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../tools/approvalGuard.js';

export type QType = 'short' | 'paragraph' | 'choice' | 'dropdown' | 'checkbox' | 'scale' | 'date' | 'time' | 'email' | 'unsupported';
export type Question = { entryId: string; title: string; help: string | null; type: QType; required: boolean; options?: string[]; hasOther?: boolean; scale?: { min: number; max: number } };
export type FormSchema = { publicId: string; title: string; description: string; pages: number; collectsEmail: boolean; questions: Question[] };
/** Hidden fields the submit needs; kept in the scan result, never in the schema or the card. */
export type Hidden = { fbzx: string | null; fvv: string; pageHistory: string };
export type NotSubmittable = 'requires_signin' | 'has_file_upload' | 'unsupported_question' | 'too_large' | 'unreadable';

export const EMAIL_ENTRY = 'emailAddress';
export const MAX_OPTIONS = 60;

/** Answers-relevant shape only: a typo fix in a title or help text keeps the fingerprint, any change to questions does not. */
export const fingerprint = (s: FormSchema) =>
  createHash('sha256').update(canonicalJson({ publicId: s.publicId, questions: s.questions.map((q) => ({ entryId: q.entryId, type: q.type, required: q.required, options: q.options ?? null })) })).digest('hex');

const TYPES: Record<number, QType> = { 0: 'short', 1: 'paragraph', 2: 'choice', 3: 'dropdown', 4: 'checkbox', 5: 'scale', 9: 'date', 10: 'time' };
const NO_ANSWER = new Set([6, 8, 11, 12]);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The array literal after `FB_PUBLIC_LOAD_DATA_ =`, isolated by bracket matching (string-aware). Never eval. */
export function isolateLoadData(html: string): string | null {
  const m = /FB_PUBLIC_LOAD_DATA_\s*=\s*\[/.exec(html);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) return html.slice(start, i + 1);
  }
  return null;
}

function hiddenField(html: string, name: string): string | null {
  const tag = new RegExp(`<input[^>]*\\bname="${name}"[^>]*>`, 'i').exec(html)?.[0];
  const v = tag ? /\bvalue="([^"]*)"/i.exec(tag)?.[1] : undefined;
  return v === undefined ? null : v.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

export type Parsed = { ok: true; schema: FormSchema; hidden: Hidden; fileUpload: boolean; tooLarge: boolean } | { ok: false; reason: 'unreadable' };

export function parseFormHtml(html: string, publicId: string, maxQuestions: number): Parsed {
  const literal = isolateLoadData(html);
  if (!literal) return { ok: false, reason: 'unreadable' };
  let data: unknown;
  try {
    data = JSON.parse(literal);
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const root = arr(arr(data)[1]);
  if (!Array.isArray(root[1])) return { ok: false, reason: 'unreadable' };
  const questions: Question[] = [];
  let pages = 1;
  let fileUpload = false;
  let tooLarge = false;
  for (const item of arr(root[1])) {
    if (!Array.isArray(item)) continue;
    const [itemId, title, help, code, entries] = item as [unknown, unknown, unknown, unknown, unknown];
    if (code === 8) pages++;
    if (typeof code !== 'number' || NO_ANSWER.has(code)) continue;
    const list = arr(entries).filter(Array.isArray) as unknown[][];
    const base = { title: str(title).slice(0, 300) || '(untitled question)', help: str(help).slice(0, 300) || null, required: list.some((e) => e[2] === 1) };
    const type = TYPES[code];
    if (code === 13) fileUpload = true;
    if (!type || list.length !== 1) {
      questions.push({ ...base, entryId: String(list[0]?.[0] ?? itemId ?? ''), type: 'unsupported' }); // grids, file upload, unknown types
      continue;
    }
    const e = list[0]!;
    const rawOpts = arr(e[1]).filter(Array.isArray) as unknown[][];
    if (rawOpts.length > MAX_OPTIONS) tooLarge = true;
    const q: Question = { ...base, entryId: String(e[0] ?? ''), type };
    if (type === 'choice' || type === 'dropdown' || type === 'checkbox') {
      q.options = rawOpts.filter((o) => o[4] !== 1).map((o) => str(o[0]).slice(0, 300));
      q.hasOther = rawOpts.some((o) => o[4] === 1);
    }
    if (type === 'scale') {
      const nums = rawOpts.map((o) => Number(str(o[0]))).filter(Number.isInteger);
      q.scale = nums.length ? { min: Math.min(...nums), max: Math.max(...nums) } : { min: 1, max: 5 };
    }
    if (!/^\d{1,15}$/.test(q.entryId)) q.type = 'unsupported';
    questions.push(q);
  }
  const collectsEmail = typeof arr(root[10])[6] === 'number' && (arr(root[10])[6] as number) >= 2;
  if (collectsEmail) questions.unshift({ entryId: EMAIL_ENTRY, title: 'Email address', help: null, type: 'email', required: true });
  if (questions.length > maxQuestions) tooLarge = true;
  const title = (str(root[8]) || str(arr(data)[3]) || '(untitled form)').slice(0, 200);
  const hidden: Hidden = { fbzx: hiddenField(html, 'fbzx'), fvv: hiddenField(html, 'fvv') ?? '1', pageHistory: hiddenField(html, 'pageHistory') ?? '0' };
  return { ok: true, schema: { publicId, title, description: str(root[0]).slice(0, 1000), pages, collectsEmail, questions }, hidden, fileUpload, tooLarge };
}

/** Why Saathi can't submit this form itself (it still prepares a prefilled link). null = submittable. */
export function blocker(p: { schema: FormSchema; fileUpload: boolean; tooLarge: boolean }): NotSubmittable | null {
  if (p.tooLarge) return 'too_large';
  if (p.fileUpload) return 'has_file_upload';
  if (p.schema.questions.some((q) => q.type === 'unsupported' && q.required)) return 'unsupported_question';
  return null;
}
