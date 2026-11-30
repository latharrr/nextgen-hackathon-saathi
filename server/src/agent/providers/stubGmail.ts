/**
 * Stub model, Gmail drafts part (tests and the simulator only). "draft email row <n>", "draft email to <addr>: <purpose>",
 * "no recipient" and "draft email again" (re-run the last draft request). On needs_text it writes a short draft from the
 * confirmed facts in the system prompt and the tracker row the server returned, then asks for the card.
 */
import type { Turn } from '../transcript.js';

type Out = { calls: { name: string; input: unknown }[] } | { text: string } | null;
const texts = (t: Turn) => t.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');
const ROW = /^draft email row (\d+)$/i;
const TO = /^draft email to (\S+?):\s*(.+)$/i;
const FOLLOW = /^(no recipient|draft email again)$/i;

function command(turns: Turn[]): { row?: number; to?: string; purpose: string } | null {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]!.role !== 'user') continue;
    const s = texts(turns[i]!).trim();
    if (!s) continue;
    const r = ROW.exec(s);
    if (r) return { row: Number(r[1]), purpose: 'application' };
    const t = TO.exec(s);
    if (t) return { to: t[1]!, purpose: t[2]!.trim() };
    if (!FOLLOW.test(s)) return null;
  }
  return null;
}

const facts = (system: string) => Object.fromEntries([...(/<profile_facts[^>]*>([\s\S]*?)<\/profile_facts>/.exec(system)?.[1] ?? '').matchAll(/^- ([a-z_]+): (.*)$/gm)].map((m) => [m[1]!, m[2]!.trim()]));

export function draftFromFacts(system: string, name: string, row: string | null, purpose: string) {
  const f = facts(system);
  const field = (re: RegExp) => (row ?? '').split('\n').map((l) => /^([^:]+): (.*)$/.exec(l)).find((m) => m && re.test(m[1]!))?.[2] ?? null;
  const company = field(/company/i);
  const role = field(/role/i);
  const about = company && role ? `the ${role} role at ${company}` : purpose;
  const subject = company && role ? `${role} application - ${name}` : `About ${purpose} - ${name}`;
  const me = `I'm ${name}${f.branch ? `, a ${f.branch} student` : ''}${f.cgpa ? ` with a CGPA of ${f.cgpa}` : ''}.`;
  const body = `Hi,\n\n${me} I'm writing about ${about}, which matches what I want to learn and work on next.\n\nI'd be glad to talk about how I can help the team. Could we find a short slot for a call this week or next?\n\nThanks,\n${name}`;
  return { subject: subject.slice(0, 89), body };
}

export function stubGmail(turns: Turn[], system: string): Out {
  const last = turns[turns.length - 1]!;
  const results = last.role === 'user' ? last.parts.filter((p) => p.type === 'tool_result') : [];
  const cmd = command(turns);
  if (!cmd) return null;
  const prep = results.find((p) => p.name === 'prepare_email_draft');
  if (!prep) return results.length ? null : { calls: [{ name: 'prepare_email_draft', input: cmd }] };
  const out = (prep as { output: { ok: boolean; data?: { status?: string; name?: string; row?: string | null; problems?: string } } }).output;
  if (out.ok && out.data?.status === 'needs_text') {
    const dr = draftFromFacts(system, out.data.name ?? '', out.data.row ?? null, cmd.purpose);
    return { calls: [{ name: 'prepare_email_draft', input: { ...cmd, ...dr } }] };
  }
  return { text: out.ok ? `MOCK: draft ${out.data?.status}: ${out.data?.problems ?? ''}` : 'MOCK: the draft could not be prepared.' };
}
