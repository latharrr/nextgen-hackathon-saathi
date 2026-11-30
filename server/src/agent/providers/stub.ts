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
    const call = (name: string, input: unknown, text = ''): ModelResponse => ({
      ...base, text, toolCalls: [{ id: `stub_${n}`, name, input }], stop: 'tool_use',
      raw: [{ type: 'tool_use', id: `stub_${n}`, name, input }],
    });

    // Edit turn: the system prompt carries the previous request; re-propose it with the student's change.
    const edit = /previous request: (\{.*\})\s*\n\s*requested change: (.*)\n<\/edit_request>/s.exec(req.system);
    if (edit) {
      const prev = JSON.parse(edit[1]!) as { tool: string; action: string; target: string | null; payload: Record<string, unknown> };
      const change = edit[2]!.trim();
      if (prev.tool === 'fact_confirm') return call('propose_fact', { key: prev.payload.key, value: change, source: 'student_message' });
      return call('request_approval', { tool: prev.tool, action: prev.action, ...(prev.target ? { target: prev.target } : {}), payload: { ...prev.payload, note: change } });
    }

    const request = /^request:\s*(.+)$/is.exec(said);
    if (request) return call('request_approval', { tool: 'fake_commit_with_card', action: 'send', target: 'demo', payload: { note: request[1]!.trim().slice(0, 200) } }, 'Here is what I will do.');
    const remember = /^remember:\s*([a-z_]+)\s*=\s*(.+)$/is.exec(said);
    if (remember) return call('propose_fact', { key: remember[1]!.toLowerCase(), value: remember[2]!.trim(), source: 'student_message' });
    const forget = /^forget (?:my )?([a-z_]+)$/i.exec(said.trim());
    if (forget) return call('forget_fact', { key: forget[1]!.toLowerCase() });
    if (/^disconnect google$/i.test(said.trim())) return call('disconnect_google', {});
    if (/^connect google$/i.test(said.trim())) return call('connect_google', {});
    if (/^profile$|what do you know about me/i.test(said.trim())) return call('get_profile', {});
    const note = /^note:\s*(.+)$/is.exec(said);
    if (note) return call('save_note', { note: note[1]!.trim().slice(0, 200) });
    if (/\btime\b/i.test(said)) return call('get_time', {});
    if (/pending/i.test(said)) return call('list_tasks', {});
    return { ...base, text: 'MOCK reply: got it. (stub model; try "time", "note: ...", "request: ...", "remember: cgpa=8.4", "profile", "connect google")', toolCalls: [], stop: 'end', raw: [] };
  }
}
