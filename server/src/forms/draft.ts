/**
 * Open-ended form questions ("Why this role?", motivation, cover-note style) are not asked: the model drafts them in the
 * student's voice, and this file checks each draft in code before the student ever sees it. A draft may only state what
 * is grounded: every number, link, email and capitalised name, and every "I built / worked / interned ..." claim, must
 * appear in the student's confirmed facts, their own messages, the form itself, or the tracker row and job page read in
 * this turn. It must be in the first person and within the length the form asks (default 2-3 sentences).
 * shortcut: grounding is lexical (words and numbers, not meaning); a rephrased invention in plain lowercase words can
 * pass. Upgrade to a claim-level check if drafts ever need to cover more than motivation.
 */
import type { Question } from './schema.js';

const OPEN_TITLE = /\b(why|motivat\w*|cover (?:note|letter)|statement of purpose|about yourself|tell us why|what (?:excites|interests|draws|attracts)|describe|explain|how would you|what makes you)\b/i;

/** Long-text questions Saathi drafts instead of asking. Everything else (names, numbers, links, ids, choices) is a fact question. */
export const isOpenEnded = (q: Question) => q.type === 'paragraph' || (q.type === 'short' && OPEN_TITLE.test(q.title));

export type Limit = { maxSentences: number | null; maxWords: number | null; maxChars: number };

/** The length the form asks for, read from the question's title and help ("2-3 lines", "100 words", "max 500 characters"). */
export function lengthLimit(q: Question): Limit {
  const t = `${q.title} ${q.help ?? ''}`;
  const range = /(\d+)\s*(?:-|to)\s*(\d+)\s*(?:lines|sentences)/i.exec(t);
  const one = /(?:max(?:imum)?|up to|at most|within)?\s*(\d+)\s*(?:lines|sentences)\b/i.exec(t);
  const words = /(\d+)\s*words?\b/i.exec(t);
  const chars = /(\d+)\s*(?:characters|chars)\b/i.exec(t);
  const maxChars = Math.min(chars ? Number(chars[1]) : 4000, q.type === 'short' ? 500 : 4000);
  if (words) return { maxSentences: null, maxWords: Number(words[1]), maxChars };
  const bySentences = (n: number) => ({ maxSentences: n, maxWords: null, maxChars: Math.min(maxChars, 200 * n) }); // ~200 characters a sentence
  if (range) return bySentences(Number(range[2]));
  if (one) return bySentences(Number(one[1]));
  return { maxSentences: 3, maxWords: null, maxChars: Math.min(maxChars, 600) };
}
export const limitText = (l: Limit) => (l.maxWords ? `at most ${l.maxWords} words` : `2-${l.maxSentences} sentences`) + `, at most ${l.maxChars} characters`;

const norm = (s: string) => s.normalize('NFKC').toLowerCase();
const sentences = (s: string) => s.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
export const FIRST_PERSON = /\b(I|I'm|I've|I'd|I'll|my|me)\b/;
const I_FORMS = new Set(['i', "i'm", "i've", "i'd", "i'll"]);
/** Common words that start a sentence; capitalised there for grammar, not because they are names. */
const STARTERS = new Set(
  'a an the this that these those my as at in on with for and but so because when while also over during through here there what why how after before since being having working building learning beyond besides today currently recently overall finally first second third i'.split(' '),
);
const CLAIM = /\b(?:I|I've|I have|I had)\s+(?:built|created|developed|made|worked|interned|led|won|published|designed|launched|managed|founded|organised|organized|taught|shipped|completed)\b\s+((?:[\w'&+#.-]+\s*){1,3})/gi;

/**
 * The grounding check shared by form drafts and email drafts: every link, email, number, capitalised name and
 * "I built / worked / interned ..." claim in `text` must appear in `corpus`. Returns what does not (empty = grounded).
 * Lines and sentences both count as sentence starts; `starters` adds words allowed to start one (greetings, sign-offs).
 */
export function inventedIn(text: string, corpus: string, starters: ReadonlySet<string> = new Set()): string[] {
  const t = text.trim();
  const c = norm(corpus);
  const words = new Set(c.split(/[^\p{L}\p{N}'&+#.-]+/u).map((w) => w.replace(/^[.'-]+|[.'-]+$/g, '')).filter(Boolean));
  const invented = new Set<string>();
  for (const m of t.matchAll(/https?:\/\/\S+|[\w.+-]+@[\w-]+\.[\w.]+/g)) if (!c.includes(norm(m[0].replace(/[.,;:)]+$/, '')))) invented.add(m[0]);
  for (const m of t.replace(/https?:\/\/\S+|[\w.+-]+@[\w-]+\.[\w.]+/g, ' ').matchAll(/\d+(?:[.,]\d+)*/g)) if (!c.includes(m[0])) invented.add(m[0]);
  for (const s of t.split(/\n+/).flatMap(sentences)) {
    const tokens = s.match(/[\p{L}][\p{L}\p{N}'&+#.-]*/gu) ?? [];
    tokens.forEach((tok, i) => {
      const w = tok.replace(/[.'-]+$/, '');
      if (!/^\p{Lu}/u.test(w) || I_FORMS.has(norm(w))) return;
      if (i === 0 && (STARTERS.has(norm(w)) || starters.has(norm(w)))) return;
      if (!words.has(norm(w))) invented.add(w);
    });
  }
  for (const m of t.matchAll(CLAIM)) {
    const claim = norm(m[0]).replace(/^(i|i've|i have|i had)\s+/, '').trim().replace(/[.,;:!?]+$/, '');
    if (!c.includes(claim)) invented.add(m[0].trim());
  }
  return [...invented];
}

/** null when the draft is grounded and fits; otherwise the reasons, for the model to fix. */
export function checkDraft(text: string, q: Question, corpus: string): string | null {
  const t = text.trim();
  const why: string[] = [];
  const l = lengthLimit(q);
  const ss = sentences(t);
  if (t.length > l.maxChars) why.push(`longer than ${l.maxChars} characters`);
  if (l.maxSentences && ss.length > l.maxSentences) why.push(`more than ${l.maxSentences} sentences`);
  if (l.maxWords && t.split(/\s+/).length > l.maxWords) why.push(`more than ${l.maxWords} words`);
  if (!FIRST_PERSON.test(t)) why.push("not in the student's voice (write in the first person)");
  const invented = inventedIn(t, corpus);
  if (invented.length) why.push(`states things that are not in the student's confirmed profile, their messages, the form or the job page/tracker row read this turn: ${invented.slice(0, 6).join(', ')}. Leave them out, or ask the student`);
  return why.length ? why.join('; ') : null;
}
