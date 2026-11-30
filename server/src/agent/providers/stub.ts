/** Deterministic fake model for tests and the simulator. Exercises the real loop and dispatcher. */
import type { ModelRequest, ModelResponse, Provider } from '../types.js';

export class StubProvider implements Provider {
  name = 'stub';
  model = 'stub-1';
  calls = 0;
  async call(req: ModelRequest): Promise<ModelResponse> {
    this.calls++;
    const last = req.turns[req.turns.length - 1]!;
    const base = { usage: { input: 0, output: 0 }, provider: this.name, model: this.model };
    const results = last.parts.filter((p) => p.type === 'tool_result');
    if (results.length) {
      const text = results.map((r) => `${r.name}: ${JSON.stringify(r.output)}`).join('\n');
      return { ...base, text: `MOCK reply. Tool proof:\n${text}`, toolCalls: [], stop: 'end', raw: [] };
    }
    const texts = last.parts.filter((p) => p.type === 'text');
    const said = texts[texts.length - 1]?.text ?? '';
    const n = this.calls;
    const call = (name: string, input: unknown): ModelResponse => ({
      ...base, text: '', toolCalls: [{ id: `stub_${n}`, name, input }], stop: 'tool_use',
      raw: [{ type: 'tool_use', id: `stub_${n}`, name, input }],
    });
    const note = /^note:\s*(.+)$/is.exec(said);
    if (note) return call('save_note', { note: note[1]!.trim().slice(0, 200) });
    if (/\btime\b/i.test(said)) return call('get_time', {});
    if (/pending/i.test(said)) return call('list_tasks', {});
    return { ...base, text: 'MOCK reply: got it. (stub model; try "time", "note: ...", or "what\'s pending?")', toolCalls: [], stop: 'end', raw: [] };
  }
}
