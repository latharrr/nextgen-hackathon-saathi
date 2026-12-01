import { describe, expect, it } from 'vitest';
import { StubProvider } from '../src/agent/providers/stub.js';
import { PermanentError, type ModelRequest, type Provider } from '../src/agent/types.js';
import { HOLDING, holdingLine, LINES } from '../src/copy.js';
import { harness, post, STUDENT, textPayload } from './helpers.js';

/** The stub model, slowed down; fail: 'permanent' or 'transient' makes the first call throw after the delay. */
class SlowProvider implements Provider {
  name = 'stub';
  model = 'stub-1';
  stub = new StubProvider();
  calls = 0;
  constructor(public delayMs: number, public fail: 'permanent' | 'transient' | null = null) {}
  async call(req: ModelRequest) {
    this.calls++;
    await new Promise((ok) => setTimeout(ok, this.delayMs));
    if (this.fail === 'permanent') throw new PermanentError('model refused the request');
    if (this.fail === 'transient' && this.calls <= 2) throw new Error('model timeout'); // both router attempts: the job is retried
    return this.stub.call(req);
  }
}
const FAST = { HOLDING_MESSAGE_AFTER_MS: '30', HOLDING_SLOW_AFTER_MS: '250' };
const ALL_HOLDING = [...HOLDING.general, ...HOLDING.tasks.flatMap(([, l]) => l)];

async function run(provider: Provider, env: Record<string, string> = FAST, text = 'what time is it') {
  const h = await harness({ provider, env });
  await post(h.http, textPayload(STUDENT, text, { id: `wamid.hold.${Math.random()}` }));
  await h.drain();
  return { h, sent: h.sender.sent.map((m) => m.body) };
}

describe('holding messages', () => {
  it('a fast turn sends only the answer', async () => {
    const { sent } = await run(new SlowProvider(0));
    expect(sent).toHaveLength(1);
    expect(ALL_HOLDING).not.toContain(sent[0]);
  });
  it('the default threshold is 10 seconds and the flag is on', async () => {
    const { h, sent } = await run(new SlowProvider(40), {});
    expect(h.env.HOLDING_MESSAGES_ENABLED).toBe(true);
    expect(h.env.HOLDING_MESSAGE_AFTER_MS).toBe(10_000);
    expect(sent).toHaveLength(1);
  });
  it('a slow turn: one holding line, then the answer, in that order; the holding line is not in history', async () => {
    const { h, sent } = await run(new SlowProvider(50)); // two model calls (tool, then answer): 100 ms
    expect(sent).toHaveLength(2);
    expect(HOLDING.general).toContain(sent[0]); // "what time is it" names no task: the general set
    expect(sent[1]).toMatch(/get_time|IST|time/i);
    const out = h.store.messages.filter((m) => m.direction === 'out');
    expect(out.map((m) => m.body)).not.toContain(sent[0]);
  });
  it('still running at the slow mark: one "still working" line, then nothing more until the answer', async () => {
    const { sent } = await run(new SlowProvider(150)); // 300 ms: past both marks
    expect(sent).toHaveLength(3);
    expect(ALL_HOLDING).toContain(sent[0]);
    expect(sent[1]).toBe('Still working, this one is slow.');
  });
  it('a failure after the holding line sends the existing error line, never silence', async () => {
    const { sent } = await run(new SlowProvider(70, 'permanent'));
    expect(sent).toHaveLength(2);
    expect(ALL_HOLDING).toContain(sent[0]);
    expect(sent[1]).toBe(LINES.failure);
  });
  it('a retried job does not send a second holding line', async () => {
    const p = new SlowProvider(70, 'transient');
    const { h } = await run(p);
    const job = h.store.jobs[0]!;
    expect(job.status).toBe('queued'); // first attempt failed and was put back
    job.available_at = Date.now();
    await h.drain();
    const sent = h.sender.sent.map((m) => m.body);
    expect(sent.filter((b) => ALL_HOLDING.includes(b))).toHaveLength(1); // the retry's holding line hit the same (job, chunk) and was dropped
    expect(sent.filter((b) => b === HOLDING.slow)).toHaveLength(1); // the first attempt ran past the slow mark (router backoff)
    expect(ALL_HOLDING).toContain(sent[0]);
    expect(sent.at(-1)).toMatch(/get_time|IST|time/i); // then the answer, last
  });
  it('off: no holding line even for a slow turn', async () => {
    const { sent } = await run(new SlowProvider(70), { ...FAST, HOLDING_MESSAGES_ENABLED: 'false' });
    expect(sent).toHaveLength(1);
  });
  it('fits the task when the words name it, and never repeats the last line for the student', () => {
    expect(HOLDING.tasks.find(([re]) => re.test('any new notices on lpu live?'))![1]).toContain(holdingLine('any new notices on lpu live?', null, () => 0));
    expect(HOLDING.tasks.find(([re]) => re.test('find SDE internships'))![1]).toContain(holdingLine('find SDE internships', null, () => 0));
    expect(HOLDING.tasks.find(([re]) => re.test('draft an email to Acme'))![1]).toContain(holdingLine('draft an email to Acme', null, () => 0));
    expect(HOLDING.tasks.find(([re]) => re.test('read my tracker sheet'))![1]).toContain(holdingLine('read my tracker sheet', null, () => 0));
    let last: string | null = null;
    for (let i = 0; i < 50; i++) {
      const next = holdingLine('hello there', last);
      expect(next).not.toBe(last);
      last = next;
    }
    expect(HOLDING.general.length).toBeGreaterThanOrEqual(6);
    expect(HOLDING.general.length).toBeLessThanOrEqual(8);
  });
});
