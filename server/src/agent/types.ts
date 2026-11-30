import type { ToolCall, ToolDef } from '../tools/registry.js';
import type { Turn } from './transcript.js';

export type ModelRequest = { system: string; turns: Turn[]; tools: ToolDef[]; signal: AbortSignal };
export type ModelResponse = {
  text: string;
  toolCalls: ToolCall[];
  stop: 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause';
  usage: { input: number; output: number };
  provider: string;
  model: string;
  raw: unknown; // provider content blocks, replayed verbatim to the same provider only
};
export interface Provider {
  name: string;
  model: string;
  call(req: ModelRequest): Promise<ModelResponse>;
}

/** Worth retrying later (5xx, 429, timeout, network, DB blip). */
export class TransientError extends Error {
  constructor(message: string, public retryAfterMs?: number, public status?: number) {
    super(message);
  }
}
/** Will not improve on retry (400/401/403/404/422, bad config). */
export class PermanentError extends Error {}
/** Lease lost or shutdown: stop without sending anything. */
export class AbortedError extends Error {}
