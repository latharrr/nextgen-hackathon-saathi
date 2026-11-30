import { describe, expect, it } from 'vitest';
import { ModelRouter } from '../src/agent/models.js';
import { makeMessagesProvider, toMessages } from '../src/agent/providers/anthropic.js';
import { TransientError, type Provider } from '../src/agent/types.js';
import type { Turn } from '../src/agent/transcript.js';
import { MemoryStore } from '../src/db/memory.js';
import { silent } from './helpers.js';

const req = (turns: Turn[]) => ({ system: 's', turns, tools: [], signal: new AbortController().signal });
const failing = (name: string): Provider & { calls: number } => ({
  name, model: 'm', calls: 0,
  async call() { this.calls++; throw new TransientError('boom', 1); },
});

describe('model router', () => {
  it('fallback disabled: primary retried once, then a transient error; fallback never called', async () => {
    const p = failing('anthropic');
    const r = new ModelRouter(p, null, new MemoryStore(), silent);
    await expect(r.call(req([{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }]), { jobId: 1, studentId: 's' })).rejects.toBeInstanceOf(TransientError);
    expect(p.calls).toBe(2);
  });

  it('fallback (stubbed Coarena client) gets plain-text tool history and returns parsed tool_use', async () => {
    let sent: unknown;
    const client = { messages: { create: async (body: unknown) => {
      sent = body;
      return { content: [{ type: 'tool_use', id: 'tu_1', name: 'list_tasks', input: {} }], stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 3 } };
    } } } as never;
    const coarena = makeMessagesProvider({ name: 'coarena', apiKey: 'k', model: 'free-model', timeoutMs: 1000, maxOutputTokens: 100, client });
    const r = new ModelRouter(failing('anthropic'), coarena, new MemoryStore(), silent);
    const turns: Turn[] = [
      { role: 'user', parts: [{ type: 'text', text: 'what time?' }] },
      { role: 'assistant', provider: 'anthropic', providerRaw: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 'a1', name: 'get_time', input: {} }],
        parts: [{ type: 'tool_call', id: 'a1', name: 'get_time', input: {} }] },
      { role: 'user', parts: [{ type: 'tool_result', callId: 'a1', name: 'get_time', output: { ist: 'noon' }, isError: false }] },
    ];
    const res = await r.call(req(turns), { jobId: 1, studentId: 's' });
    expect(res.toolCalls).toEqual([{ id: 'tu_1', name: 'list_tasks', input: {} }]);
    expect(res.provider).toBe('coarena');
    const body = JSON.stringify(sent);
    expect(body).not.toContain('signature'); // primary's raw blocks never reach the fallback
    expect(body).not.toContain('tool_use_id');
    expect(body).toContain('get_time -> ');
  });

  it('same provider continues with raw blocks verbatim and structured tool_result', () => {
    const raw = [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'tool_use', id: 'a1', name: 'get_time', input: {} }];
    const msgs = toMessages([
      { role: 'user', parts: [{ type: 'text', text: 'time?' }] },
      { role: 'assistant', provider: 'anthropic', providerRaw: raw, parts: [{ type: 'tool_call', id: 'a1', name: 'get_time', input: {} }] },
      { role: 'user', parts: [{ type: 'tool_result', callId: 'a1', name: 'get_time', output: 1, isError: false }] },
    ], 'anthropic');
    expect(msgs[1]!.content).toBe(raw);
    expect(msgs[2]!.content).toEqual([{ type: 'tool_result', tool_use_id: 'a1', content: '1', is_error: false }]);
  });
});
