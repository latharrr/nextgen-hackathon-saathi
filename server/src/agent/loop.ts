import { LINES } from '../copy.js';
import type { Store } from '../db/store.js';
import { inputHash, type Dispatcher, type ToolResult } from '../tools/registry.js';
import { nowIST } from '../tools/phase1.js';
import type { ModelRouter } from './models.js';
import { buildSystemPrompt } from './systemPrompt.js';
import { buildTurns, estimateTokens, type Part, type Turn } from './transcript.js';
import { AbortedError } from './types.js';

export type LoopDeps = { store: Store; router: ModelRouter; dispatcher: Dispatcher; maxToolCalls: number; historyMessages: number; maxInputTokens: number };
export type TurnCtx = { studentId: string; studentName: string | null; jobId: number; waMessageId: string; signal: AbortSignal };

export async function runTurn(d: LoopDeps, ctx: TurnCtx, userText: string): Promise<{ text: string; modelUsed: string }> {
  const [history, facts, tasks] = await Promise.all([
    d.store.recentMessages(ctx.studentId, ctx.waMessageId, d.historyMessages),
    d.store.confirmedFacts(ctx.studentId),
    d.store.listTasks(ctx.studentId, 50),
  ]);
  const system = buildSystemPrompt({ name: ctx.studentName, facts, tasks, nowIST: nowIST().ist });
  const turns: Turn[] = buildTurns(history, userText, d.maxInputTokens, estimateTokens(system));
  const tools = d.dispatcher.defs();
  const seen = new Map<string, ToolResult>();
  let seq = 0;
  let toolCalls = 0;
  let modelUsed = 'none';

  for (let i = 0; i <= d.maxToolCalls; i++) {
    if (ctx.signal.aborted) throw new AbortedError('aborted');
    const res = await d.router.call({ system, turns, tools, signal: ctx.signal }, { jobId: ctx.jobId, studentId: ctx.studentId });
    modelUsed = `${res.provider}:${res.model}`;
    if (res.stop === 'refusal') return { text: LINES.refusal, modelUsed };
    if (res.stop === 'max_tokens') return { text: `${res.text || LINES.empty}\n\n(cut short)`, modelUsed };
    if (res.stop === 'pause') {
      turns.push({ role: 'assistant', parts: res.text ? [{ type: 'text', text: res.text }] : [], providerRaw: res.raw, provider: res.provider });
      continue;
    }
    if (!res.toolCalls.length) return { text: res.text || LINES.empty, modelUsed };

    const parts: Part[] = res.text ? [{ type: 'text', text: res.text }] : [];
    for (const c of res.toolCalls) parts.push({ type: 'tool_call', id: c.id, name: c.name, input: c.input });
    turns.push({ role: 'assistant', parts, providerRaw: res.raw, provider: res.provider });

    const results: Part[] = [];
    for (const call of res.toolCalls) {
      const key = `${call.name}:${inputHash(call.input)}`;
      let r: ToolResult;
      const earlier = seen.get(key);
      if (earlier) r = { ...earlier, deduplicated: true };
      else if (toolCalls >= d.maxToolCalls) r = { ok: false, data: null, error: 'tool budget exhausted' };
      else {
        toolCalls++;
        const out = await d.dispatcher.run({ studentId: ctx.studentId, signal: ctx.signal }, call, { jobId: ctx.jobId, seq });
        seq = out.seq + 1;
        r = out.result;
        seen.set(key, r);
      }
      results.push({ type: 'tool_result', callId: call.id, name: call.name, output: r, isError: !r.ok });
    }
    turns.push({ role: 'user', parts: results }); // all results of one assistant turn in one message, in call order
  }
  return { text: LINES.stepLimit, modelUsed };
}
