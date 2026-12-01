import { LINES } from '../copy.js';
import { SLINES } from '../gmail/copy.js';
import { toneFilter } from './tone.js';
import { helpText } from './help.js';

const INBOX_READS = new Set(['list_inbox', 'read_email', 'lpu_live_notices']);
const LPU_READS = new Set(['lpu_live_notices']);
import { LLINES } from '../lpulive/copy.js';
import type { CanonicalPayload, Store } from '../db/store.js';
import { inputHash, type Dispatcher, type ToolResult } from '../tools/registry.js';
import { nowIST } from '../tools/phase1.js';
import type { ModelRouter } from './models.js';
import { buildSystemPrompt } from './systemPrompt.js';
import { enforceSources } from '../research/cite.js';
import { buildTurns, estimateTokens, type Part, type Turn } from './transcript.js';
import { AbortedError } from './types.js';
import { IMAGE_RULES, IMAGE_TURN_TOOLS, imageContextBlock, imagePart, readImageContext, saveImageContext, splitExtract, type TurnImage } from '../vision/describeImage.js';

export type LoopDeps = { store: Store; router: ModelRouter; dispatcher: Dispatcher; maxToolCalls: number; historyMessages: number; maxInputTokens: number; mediaKey?: Buffer | null; now?: () => Date; wit?: boolean };
export type EditContext = { approvalId: string; canonical: CanonicalPayload; text: string };
/** onToolStart: called once, when the first tool of this turn runs (the worker reacts 👀). */
export type TurnCtx = { studentId: string; studentName: string | null; jobId: number; waMessageId: string; signal: AbortSignal; edit?: EditContext | null; image?: TurnImage | null; fromVoice?: boolean; followup?: boolean; onToolStart?: () => void };
/**
 * held: a voice turn wanted a non-read tool; the worker asks the student to confirm the transcript first.
 * historyText: the reply showed inbox content; history, the transcript and the saved reply keep only this placeholder.
 */
/** toolOutcome: none (casual chat), ok (finished with proof), failed, or card (waiting for the student's Yes). */
export type TurnOut = { text: string; modelUsed: string; cards: string[]; held?: boolean; historyText?: string; toolOutcome?: 'none' | 'ok' | 'failed' | 'card' };

export async function runTurn(d: LoopDeps, ctx: TurnCtx, userText: string): Promise<TurnOut> {
  if (/^\s*help[.!?]*\s*$/i.test(userText) && !ctx.image && !ctx.edit) return { text: helpText((n) => !!d.dispatcher.get(n)), modelUsed: 'none', cards: [] };
  const [history, facts, tasks] = await Promise.all([
    d.store.recentMessages(ctx.studentId, ctx.waMessageId, d.historyMessages),
    d.store.confirmedFacts(ctx.studentId),
    d.store.listTasks(ctx.studentId, 50),
  ]);
  const now = d.now?.() ?? new Date();
  const lastImage = ctx.image ? null : await readImageContext(d.store, d.mediaKey ?? null, ctx.studentId, now).catch(() => null);
  const system = buildSystemPrompt({ name: ctx.studentName, facts, tasks, nowIST: nowIST().ist, edit: ctx.edit ?? null, jobSearch: !!d.dispatcher.get('search_jobs'), gmailSend: !!d.dispatcher.get('send_email'), inbox: !!d.dispatcher.get('read_email'), followup: !!ctx.followup, wit: d.wit ?? true }) + (ctx.image ? IMAGE_RULES : lastImage ? imageContextBlock(lastImage) : '');
  const turns: Turn[] = buildTurns(history, userText, d.maxInputTokens, estimateTokens(system) + (ctx.image ? 1600 : 0));
  if (ctx.image) turns[turns.length - 1]!.parts.unshift(imagePart(ctx.image));
  // Image turns: no tools unless the student's own caption asks for something; never request_approval or a commit tool.
  const tools = ctx.image ? (ctx.image.captioned ? d.dispatcher.defs().filter((t) => IMAGE_TURN_TOOLS.includes(t.name)) : []) : d.dispatcher.defs();
  const seen = new Map<string, ToolResult>();
  let seq = 0;
  let toolCalls = 0;
  let modelUsed = 'none';
  let researched = false; // web_search or fetch_page ran this turn: the reply goes through the sources check
  const fetched: string[] = [];
  const fixed: string[] = []; // tool-provided fixed replies (links, verification lines): sent instead of model wording
  let inboxTainted = false; // a turn that read the inbox: write and prepare tools refuse for the rest of it
  let lpuRead = false; // the taint came (at least partly) from LPU Live: its own refusal line
  let emailShown = false; // read_email ran: the model's answer carries the inbox header
  const inboxNotes: string[] = []; // placeholders for history: inbox content never enters it
  let toolsRan = false;
  let lastBatchOk = true;
  const out = (o: TurnOut): TurnOut => {
    const toolOutcome = o.cards.length ? 'card' : !toolsRan ? 'none' : lastBatchOk && o.text !== LINES.stepLimit ? 'ok' : 'failed';
    return { ...o, toolOutcome, ...(inboxNotes.length ? { historyText: inboxNotes.join(' ') } : {}) };
  };
  // fixed tool lines win; model wording goes through the tone backstop (never inbox text the student asked to see)
  const finalText = (model: string) => (fixed.length ? fixed.join('\n\n') : emailShown && model && !model.startsWith(SLINES.inboxHeader) ? `${SLINES.inboxHeader}\n${model}` : toneFilter(model));

  for (let i = 0; i <= d.maxToolCalls; i++) {
    if (ctx.signal.aborted) throw new AbortedError('aborted');
    const res = await d.router.call({ system, turns, tools, signal: ctx.signal }, { jobId: ctx.jobId, studentId: ctx.studentId });
    modelUsed = `${res.provider}:${res.model}`;
    if (res.stop === 'refusal') return out({ text: LINES.refusal, modelUsed, cards: [] });
    if (res.stop === 'max_tokens') return out({ text: `${res.text || LINES.empty}\n\n(cut short)`, modelUsed, cards: [] });
    if (res.stop === 'pause') {
      turns.push({ role: 'assistant', parts: res.text ? [{ type: 'text', text: res.text }] : [], providerRaw: res.raw, provider: res.provider });
      continue;
    }
    if (!res.toolCalls.length) {
      let text = res.text;
      if (ctx.image) {
        const s = splitExtract(text);
        text = s.text;
        if (s.extract) await saveImageContext(d.store, d.mediaKey ?? null, ctx.studentId, s.extract, now).catch(() => {});
      }
      return out({ text: finalText(researched ? enforceSources(text, fetched) : text || LINES.empty), modelUsed, cards: [] });
    }

    const parts: Part[] = res.text ? [{ type: 'text', text: res.text }] : [];
    for (const c of res.toolCalls) parts.push({ type: 'tool_call', id: c.id, name: c.name, input: c.input });
    turns.push({ role: 'assistant', parts, providerRaw: res.raw, provider: res.provider });

    const results: Part[] = [];
    const cards: string[] = [];
    // the whole batch is tainted when any call in it reads the inbox (the model may have planned around an email)
    if (res.toolCalls.some((c) => INBOX_READS.has(c.name))) inboxTainted = true;
    if (res.toolCalls.some((c) => LPU_READS.has(c.name))) lpuRead = true;
    for (const call of res.toolCalls) {
      const key = `${call.name}:${inputHash(call.input)}`;
      let r: ToolResult;
      const earlier = seen.get(key);
      if (earlier) r = { ...earlier, deduplicated: true };
      else if (!tools.some((t) => t.name === call.name)) r = { ok: false, data: null, error: `tool not available in this turn: ${call.name}` }; // e.g. anything an image's text asked for
      else if (toolCalls >= d.maxToolCalls) r = { ok: false, data: null, error: 'tool budget exhausted' };
      else {
        toolCalls++;
        if (!toolsRan) ctx.onToolStart?.();
        toolsRan = true;
        const out = await d.dispatcher.run(
          { studentId: ctx.studentId, signal: ctx.signal, origin: 'model', waMessageId: ctx.waMessageId, editOf: ctx.edit?.approvalId ?? null, fromVoice: !!ctx.fromVoice, fromInbox: inboxTainted },
          call,
          { jobId: ctx.jobId, seq },
        );
        seq = out.seq + 1;
        r = out.result;
        seen.set(key, r);
      }
      results.push({ type: 'tool_result', callId: call.id, name: call.name, output: r, isError: !r.ok });
      if (call.name === 'web_search' || call.name === 'fetch_page') researched = true;
      if (call.name === 'fetch_page' && r.ok) fetched.push(String((r.data as { finalUrl?: unknown })?.finalUrl ?? ''));
      if (r.ok && r.approvalId && !cards.includes(r.approvalId)) cards.push(r.approvalId);
      if (r.ok && r.reply && !fixed.includes(r.reply)) fixed.push(r.reply);
      if (call.name === 'read_email' && r.ok && !r.reply) emailShown = true;
      const note = r.ok ? (r.data as { historyNote?: unknown } | null)?.historyNote : undefined;
      if (typeof note === 'string' && !inboxNotes.includes(note)) inboxNotes.push(note);
    }
    lastBatchOk = results.every((x) => x.type !== 'tool_result' || (x.output as ToolResult).ok);
    if (results.some((x) => x.type === 'tool_result' && (x.output as ToolResult).error === 'voice_needs_confirm')) return { text: '', modelUsed, cards: [], held: true };
    // an email (or a model obeying one) tried to make Saathi act: one fixed line, nothing else this turn
    if (results.some((x) => x.type === 'tool_result' && (x.output as ToolResult).error === 'inbox_tainted')) return out({ text: lpuRead ? LLINES.tainted : SLINES.tainted, modelUsed, cards: [] });
    // A card was produced: stop here. The student sees the card (plus at most one short sentence); the model
    // never continues as if the action happened.
    if (cards.length) return out({ text: finalText(res.text.replace(/\s+/g, ' ').trim().slice(0, 200)), modelUsed, cards });
    if (results.some((p) => p.type === 'tool_result' && (p.output as ToolResult).ok && (p.output as ToolResult).endTurn)) return out({ text: finalText(LINES.empty), modelUsed, cards: [] });
    // The stored Google grant lacks the Sheets scope: one fixed line, no model wording.
    if (results.some((p) => p.type === 'tool_result' && (p.output as ToolResult).error === 'missing_scope')) return out({ text: LINES.sheetsReconnect, modelUsed, cards: [] });
    turns.push({ role: 'user', parts: results }); // all results of one assistant turn in one message, in call order
  }
  return out({ text: LINES.stepLimit, modelUsed, cards: [] });
}
