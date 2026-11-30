/**
 * Server-side answer checks. The model proposes answers; nothing here trusts it. Every value must be traceable to a
 * confirmed profile fact (with the same value) or to the student's own recent message. Page, sheet and tool text never
 * counts as a source: this is how "never invent experience" is enforced in code.
 */
import { createHash } from 'node:crypto';
import { canonicalJson } from '../tools/approvalGuard.js';
import { checkDraft, isOpenEnded } from './draft.js';
import { EMAIL_ENTRY, type FormSchema, type Hidden, type QType, type Question } from './schema.js';

export type AnswerIn = { entryId: string; value: string | string[]; source: string };
/** What goes into the approval payload and the prefilled link. title is for the card only (the fingerprint ignores titles). */
export type Answer = { entryId: string; title: string; type: QType; value: string | string[]; other?: boolean; drafted?: boolean };
/** context: the form's own text plus the tracker row and job page read this turn (what a draft may draw on besides facts and messages). */
export type Trace = { facts: { key: string; value: string }[]; messages: string[]; context?: string[] };
export type Problem = { entryId: string; title: string; reason: string };
export type Checked = {
  status: 'ready' | 'missing' | 'invalid';
  answers: Answer[];
  emailAddress: string | null;
  missing: Question[];
  invalid: Problem[];
  /** Questions Saathi cannot fill (file upload, grids, unknown types): the student answers them on the form. */
  cannotFill: Question[];
  /** Open-ended questions with no answer yet: drafted by the model (source 'draft'), never asked. */
  toDraft: Question[];
};

const CAP: Partial<Record<QType, number>> = { short: 500, paragraph: 4000, email: 320 };
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** null = ok, otherwise the reason. */
function traced(q: Question, a: AnswerIn, values: string[], t: Trace): string | null {
  if (a.source === 'draft') {
    if (!isOpenEnded(q)) return 'only open-ended questions (why this role, motivation, cover note) can be drafted; ask the student for this one';
    return checkDraft(values[0] ?? '', q, [...t.facts.map((f) => `${f.key.replace(/_/g, ' ')} ${f.value}`), ...t.messages, ...(t.context ?? [])].join('\n'));
  }
  const fact = /^fact:([a-z_]+)$/.exec(a.source);
  if (fact) {
    const f = t.facts.find((x) => x.key === fact[1]);
    if (!f) return `fact ${fact[1]} is not a confirmed fact`;
    return values.length === 1 && values[0] === f.value.trim() ? null : `the value is not the confirmed ${fact[1]} (${f.value.slice(0, 40)})`;
  }
  if (/^student_message(?::[A-Za-z0-9._=-]{1,200})?$/.test(a.source)) {
    const said = t.messages.map(norm);
    return values.every((v) => said.some((m) => m.includes(norm(v)))) ? null : "the value does not appear in the student's recent messages; ask them";
  }
  return "source must be fact:<key>, student_message, or draft (open-ended questions only); page, sheet and tool text can't be used as an answer";
}

function checkOne(q: Question, a: AnswerIn): { ok: true; answer: Answer } | { ok: false; reason: string } {
  const list = Array.isArray(a.value) ? a.value.map((v) => String(v).trim()) : [String(a.value).trim()];
  if (q.type === 'unsupported') return { ok: false, reason: "Saathi can't fill this question type; the student answers it on the form" };
  if (q.type !== 'checkbox' && list.length !== 1) return { ok: false, reason: 'one value expected' };
  if (list.some((v) => CONTROL.test(v))) return { ok: false, reason: 'control characters are not allowed' };
  const v = list[0] ?? '';
  const base = { entryId: q.entryId, title: q.title, type: q.type };
  switch (q.type) {
    case 'short':
    case 'paragraph':
    case 'email': {
      if (v.length > CAP[q.type]!) return { ok: false, reason: `longer than ${CAP[q.type]} characters` };
      if (q.type === 'email' && !/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i.test(v)) return { ok: false, reason: 'not an email address' };
      return { ok: true, answer: { ...base, value: v } };
    }
    case 'choice':
    case 'dropdown': {
      if (q.options!.includes(v)) return { ok: true, answer: { ...base, value: v } };
      if (q.hasOther && q.type === 'choice' && /^student_message/.test(a.source) && v.length <= 500) return { ok: true, answer: { ...base, value: v, other: true } };
      return { ok: false, reason: `must be exactly one of: ${q.options!.join(' | ').slice(0, 300)}` };
    }
    case 'checkbox': {
      if (!list.length || new Set(list).size !== list.length) return { ok: false, reason: 'pick one or more distinct options' };
      const extra = list.filter((x) => !q.options!.includes(x));
      if (extra.length > 1 || (extra.length === 1 && !(q.hasOther && /^student_message/.test(a.source)))) return { ok: false, reason: `each value must be exactly one of: ${q.options!.join(' | ').slice(0, 300)}` };
      return { ok: true, answer: { ...base, value: [...list.filter((x) => q.options!.includes(x)), ...extra], ...(extra.length ? { other: true } : {}) } };
    }
    case 'scale': {
      const n = Number(v);
      return /^-?\d+$/.test(v) && n >= q.scale!.min && n <= q.scale!.max ? { ok: true, answer: { ...base, value: String(n) } } : { ok: false, reason: `a whole number from ${q.scale!.min} to ${q.scale!.max}` };
    }
    case 'date': {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
      const d = m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)) : null;
      return d && d.getUTCMonth() === +m![2]! - 1 && d.getUTCDate() === +m![3]! ? { ok: true, answer: { ...base, value: v } } : { ok: false, reason: 'a date as YYYY-MM-DD' };
    }
    case 'time':
      return /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? { ok: true, answer: { ...base, value: v } } : { ok: false, reason: 'a time as HH:MM (24h)' };
  }
}

/** The reply that skips an optional question. It is never written into a form as an answer. */
export const isSkipWord = (v: string) => /^skip$/i.test(v.trim());

/**
 * missing = every question still without an answer (required AND optional, form order), except optional ones the
 * student skipped. Required questions cannot be skipped. Unsupported types are never asked (cannotFill).
 */
export function checkAnswers(schema: FormSchema, input: AnswerIn[], t: Trace, skipped: string[] = []): Checked {
  const byId = new Map(schema.questions.map((q) => [q.entryId, q]));
  const answers: Answer[] = [];
  const invalid: Problem[] = [];
  const seen = new Set<string>();
  let emailAddress: string | null = null;
  const leftBlank = new Set<string>();
  for (const a of input) {
    const q = byId.get(String(a.entryId));
    if (!q) {
      invalid.push({ entryId: String(a.entryId).slice(0, 40), title: '?', reason: 'no question with this entryId; take entryIds from scan_form only' });
      continue;
    }
    if (seen.has(q.entryId)) {
      invalid.push({ entryId: q.entryId, title: q.title, reason: 'answered twice' });
      continue;
    }
    seen.add(q.entryId);
    const empty = (Array.isArray(a.value) ? a.value : [a.value]).every((v) => String(v ?? '').trim() === '' || isSkipWord(String(v)));
    if (empty && a.source === 'draft' && !q.required && isOpenEnded(q)) leftBlank.add(q.entryId); // the student asked to leave an optional essay empty
    if (empty) continue; // treated as not answered
    const c = checkOne(q, a);
    if (!c.ok) {
      invalid.push({ entryId: q.entryId, title: q.title, reason: c.reason });
      continue;
    }
    const why = traced(q, a, Array.isArray(c.answer.value) ? c.answer.value : [c.answer.value], t);
    if (why) {
      invalid.push({ entryId: q.entryId, title: q.title, reason: why });
      continue;
    }
    if (q.entryId === EMAIL_ENTRY) emailAddress = c.answer.value as string;
    else answers.push(a.source === 'draft' ? { ...c.answer, drafted: true } : c.answer);
  }
  const answered = new Set([...answers.map((a) => a.entryId), ...(emailAddress ? [EMAIL_ENTRY] : [])]);
  const bad = new Set(invalid.map((p) => p.entryId));
  const cannotFill = schema.questions.filter((q) => q.type === 'unsupported');
  const skip = new Set(skipped);
  const open = (q: Question) => q.type !== 'unsupported' && !answered.has(q.entryId) && !bad.has(q.entryId);
  const missing = schema.questions.filter((q) => open(q) && !isOpenEnded(q) && !(skip.has(q.entryId) && !q.required));
  const toDraft = schema.questions.filter((q) => open(q) && isOpenEnded(q) && !leftBlank.has(q.entryId));
  // keep form order so the card and the link read like the form
  const order = new Map(schema.questions.map((q, i) => [q.entryId, i]));
  answers.sort((x, y) => order.get(x.entryId)! - order.get(y.entryId)!);
  return { status: invalid.length ? 'invalid' : missing.length || toDraft.length ? 'missing' : 'ready', answers, emailAddress, missing, invalid, cannotFill, toDraft };
}

export const answersHash = (answers: Answer[], emailAddress: string | null) =>
  createHash('sha256').update(canonicalJson({ answers: answers.map(({ entryId, value, other, drafted }) => ({ entryId, value, other: !!other, drafted: !!drafted })), emailAddress })).digest('hex');

/**
 * formResponse body (application/x-www-form-urlencoded). Conventions assumed from the fixtures: checkbox values repeat
 * the key; "Other" sends __other_option__ plus entry.<id>.other_option_response; dates split into _year/_month/_day,
 * times into _hour/_minute; the hidden fvv, fbzx, partialResponse and pageHistory (0,1,...,pages-1) go along.
 */
export function encodeSubmit(answers: Answer[], emailAddress: string | null, hidden: Hidden, pages: number): string {
  const p = new URLSearchParams();
  for (const a of answers) {
    const k = `entry.${a.entryId}`;
    const values = Array.isArray(a.value) ? a.value : [a.value];
    if (a.type === 'date') {
      const [y, m, d] = (values[0] ?? '').split('-');
      p.append(`${k}_year`, y!);
      p.append(`${k}_month`, String(Number(m)));
      p.append(`${k}_day`, String(Number(d)));
    } else if (a.type === 'time') {
      const [h, mi] = (values[0] ?? '').split(':');
      p.append(`${k}_hour`, h!);
      p.append(`${k}_minute`, mi!);
    } else if (a.other) {
      const free = a.type === 'checkbox' ? values[values.length - 1]! : values[0]!;
      for (const v of a.type === 'checkbox' ? values.slice(0, -1) : []) p.append(k, v);
      p.append(k, '__other_option__');
      p.append(`${k}.other_option_response`, free);
    } else for (const v of values) p.append(k, v);
  }
  if (emailAddress) p.append('emailAddress', emailAddress);
  p.append('fvv', hidden.fvv || '1');
  if (hidden.fbzx) {
    p.append('partialResponse', JSON.stringify([null, null, hidden.fbzx]));
    p.append('fbzx', hidden.fbzx);
  }
  p.append('pageHistory', Array.from({ length: Math.max(1, pages) }, (_, i) => i).join(','));
  return p.toString();
}
