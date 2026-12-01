/**
 * Exfiltration guard for outgoing email (send and draft). An email in the inbox is attacker-controlled text, so a body
 * is refused when it carries (a) a 4-8 digit run that looks like a code (OTP, PIN) and is not in the student's own
 * material, or (b) any 30+ character run copied from inbox text Saathi showed or read in the last 30 minutes.
 * Inbox text is never stored: only keyed one-way hashes of its 30-character windows (in the encrypted inbox_results row).
 */
import { createHmac } from 'node:crypto';

export const SHINGLE = 30;
const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** Keyed hashes of every 30-character window of the text (after normalising case and spaces). */
export function shingles(key: Buffer, text: string): string[] {
  const t = norm(text);
  const out = new Set<string>();
  for (let i = 0; i + SHINGLE <= t.length; i++) out.add(createHmac('sha256', key).update(t.slice(i, i + SHINGLE)).digest('hex').slice(0, 16));
  return [...out];
}

const CODE = /(?<!\d)\d{4,8}(?!\d)/g;

/** null when the body is clean; otherwise the reason (for the model to fix, or for the refusal). */
export function exfilProblem(body: string, o: { studentCorpus: string; key: Buffer | null; inboxShingles: string[] }): string | null {
  const own = o.studentCorpus.replace(/\s+/g, ' ');
  const codes = [...body.matchAll(CODE)].map((m) => m[0]).filter((c) => !new RegExp(`(?<!\\d)${c}(?!\\d)`).test(own));
  if (codes.length) return `contains a number that looks like a code (${codes.slice(0, 3).join(', ')}) and is not something the student typed; leave it out`;
  if (o.key && o.inboxShingles.length) {
    const seen = new Set(o.inboxShingles);
    if (shingles(o.key, body).some((h) => seen.has(h))) return 'copies text from an email in the inbox; inbox text is never a source for an outgoing email';
  }
  return null;
}
