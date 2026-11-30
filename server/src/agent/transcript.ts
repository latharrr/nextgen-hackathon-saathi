import type { HistoryMessage } from '../db/store.js';

export type Part =
  | { type: 'text'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; callId: string; name: string; output: unknown; isError: boolean }
  /** This turn's image only: built in memory, never stored, never in history. */
  | { type: 'image'; mediaType: string; data: string };
/** providerRaw + provider: exact content blocks for same-provider continuation inside the current turn. */
export type Turn = { role: 'user' | 'assistant'; parts: Part[]; providerRaw?: unknown; provider?: string };

export const estimateTokens = (s: string) => Math.ceil(s.length / 3.5);
const turnTokens = (t: Turn) => estimateTokens(JSON.stringify(t.parts));

/**
 * Prior text exchanges (current message already excluded by the query) + the current user text, exactly once, last.
 * Drops empties, merges same-role neighbours, starts with user, alternates, trims oldest-first to the token budget.
 */
export function buildTurns(history: HistoryMessage[], currentText: string, maxInputTokens: number, systemTokens = 0): Turn[] {
  const turns: Turn[] = [];
  const push = (role: Turn['role'], text: string) => {
    const last = turns[turns.length - 1];
    if (last?.role === role) last.parts.push({ type: 'text', text });
    else turns.push({ role, parts: [{ type: 'text', text }] });
  };
  for (const m of history) if (m.body.trim()) push(m.direction === 'in' ? 'user' : 'assistant', m.body.trim());
  push('user', currentText);

  const dropLeadingAssistant = () => {
    while (turns.length > 1 && turns[0]!.role === 'assistant') turns.shift();
  };
  dropLeadingAssistant();
  let total = systemTokens + turns.reduce((n, t) => n + turnTokens(t), 0);
  while (total > maxInputTokens && turns.length > 1) {
    total -= turnTokens(turns.shift()!);
    dropLeadingAssistant();
  }
  return turns;
}

const short = (v: unknown, n = 600) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};
export const callAsText = (p: Extract<Part, { type: 'tool_call' }>) => `[called ${p.name}(${short(p.input, 300)})]`;
export const resultAsText = (p: Extract<Part, { type: 'tool_result' }>) => `${p.name} -> ${p.isError ? 'ERROR ' : ''}${short(p.output)}`;
