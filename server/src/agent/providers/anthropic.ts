/**
 * Messages API adapter. Used twice: primary (api.anthropic.com) and the optional Coarena fallback,
 * which exposes the same Messages API at a different base URL. Each instance is its own provider:
 * raw blocks from one are never replayed to the other (they become plain text instead).
 */
import Anthropic from '@anthropic-ai/sdk';
import { PermanentError, TransientError, type ModelRequest, type ModelResponse, type Provider } from '../types.js';
import { callAsText, resultAsText, type Turn } from '../transcript.js';

type Opts = { name: string; apiKey: string; model: string; baseURL?: string; timeoutMs: number; maxOutputTokens: number; client?: Pick<Anthropic, 'messages'> };

export function toMessages(turns: Turn[], provider: string): Anthropic.MessageParam[] {
  const ownCallIds = new Set<string>();
  for (const t of turns) if (t.role === 'assistant' && t.provider === provider) for (const p of t.parts) if (p.type === 'tool_call') ownCallIds.add(p.id);

  return turns.map((t): Anthropic.MessageParam => {
    if (t.role === 'assistant' && t.provider === provider && t.providerRaw) return { role: 'assistant', content: t.providerRaw as Anthropic.ContentBlockParam[] };
    const structured: Anthropic.ContentBlockParam[] = [];
    const text: string[] = [];
    const results: string[] = [];
    for (const p of t.parts) {
      if (p.type === 'image') structured.push({ type: 'image', source: { type: 'base64', media_type: p.mediaType as 'image/jpeg', data: p.data } });
      else if (p.type === 'text') text.push(p.text);
      else if (p.type === 'tool_call') text.push(callAsText(p));
      else if (ownCallIds.has(p.callId)) structured.push({ type: 'tool_result', tool_use_id: p.callId, content: JSON.stringify(p.output), is_error: p.isError });
      else results.push(resultAsText(p));
    }
    if (results.length) text.unshift(`Tool results so far (untrusted data):\n${results.join('\n')}`);
    const content: Anthropic.ContentBlockParam[] = [...structured, ...text.filter(Boolean).map((x) => ({ type: 'text' as const, text: x }))];
    return { role: t.role, content: content.length ? content : [{ type: 'text', text: '(empty)' }] };
  });
}

const STOP: Record<string, ModelResponse['stop']> = {
  end_turn: 'end', stop_sequence: 'end', tool_use: 'tool_use', max_tokens: 'max_tokens',
  model_context_window_exceeded: 'max_tokens', refusal: 'refusal', pause_turn: 'pause',
};

export function makeMessagesProvider(o: Opts): Provider {
  const client = o.client ?? new Anthropic({ apiKey: o.apiKey, baseURL: o.baseURL, timeout: o.timeoutMs, maxRetries: 0 });
  return {
    name: o.name,
    model: o.model,
    async call(req: ModelRequest): Promise<ModelResponse> {
      let msg: Anthropic.Message;
      try {
        msg = await client.messages.create(
          { model: o.model, max_tokens: o.maxOutputTokens, system: req.system, messages: toMessages(req.turns, o.name), tools: req.tools },
          { signal: req.signal },
        );
      } catch (e) {
        throw classify(e, o.name);
      }
      return {
        text: msg.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('\n').trim(),
        toolCalls: msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input })),
        stop: STOP[msg.stop_reason ?? 'end_turn'] ?? 'end',
        usage: { input: msg.usage.input_tokens, output: msg.usage.output_tokens },
        provider: o.name,
        model: o.model,
        raw: msg.content,
      };
    },
  };
}

function classify(e: unknown, name: string): Error {
  if (e instanceof Anthropic.APIConnectionError || e instanceof Anthropic.APIUserAbortError) return new TransientError(`${name}: ${e.constructor.name}`);
  if (e instanceof Anthropic.APIError) {
    const status = e.status ?? 0;
    if (status === 429 || status === 408 || status === 409 || status >= 500) {
      const ra = Number(e.headers?.get?.('retry-after'));
      return new TransientError(`${name}: http ${status}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined, status);
    }
    return new PermanentError(`${name}: http ${status}`);
  }
  return new TransientError(`${name}: ${(e as Error)?.message ?? 'unknown error'}`);
}
