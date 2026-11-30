import { describe, expect, it } from 'vitest';
import { buildTurns } from '../src/agent/transcript.js';
import { MemoryStore } from '../src/db/memory.js';
import { Worker } from '../src/queue/worker.js';
import { harness, post, silent, STUDENT, testEnv, textPayload } from './helpers.js';

const ev = (id: string, from: string, ts: number) => ({ waMessageId: id, from, waTimestamp: new Date(ts).toISOString(), phoneNumberId: 'P', kind: 'text' as const, text: id });

describe('queue race', () => {
  it('two workers racing claim exactly one job', async () => {
    const s = new MemoryStore();
    await s.enqueueInbound([ev('a', STUDENT, 1000)]);
    const [x, y] = await Promise.all([s.claimNextJob('w1', 60, 3), s.claimNextJob('w2', 60, 3)]);
    expect([x, y].filter(Boolean)).toHaveLength(1);
  });
  it('second message from the same phone is not claimable while the first is processing; ordered', async () => {
    const s = new MemoryStore();
    await s.enqueueInbound([ev('second', STUDENT, 2000), ev('first', STUDENT, 1000), ev('other', '+919899999999', 1500)]);
    const a = await s.claimNextJob('w1', 60, 3);
    expect(a!.wa_message_id).toBe('first');
    const b = await s.claimNextJob('w2', 60, 3);
    expect(b!.wa_message_id).toBe('other'); // a different student is fine
    expect(await s.claimNextJob('w3', 60, 3)).toBeNull();
    await s.finishJob(a!.id, 'w1', 'done', null, 0);
    expect((await s.claimNextJob('w3', 60, 3))!.wa_message_id).toBe('second');
  });
  it('lease expiry lets another worker reclaim; the old worker cannot finish', async () => {
    const s = new MemoryStore();
    await s.enqueueInbound([ev('a', STUDENT, 1000)]);
    const j = await s.claimNextJob('w1', 60, 3);
    s.jobs[0]!.lease_expires_at = Date.now() - 1; // simulated crash
    const again = await s.claimNextJob('w2', 60, 3);
    expect(again!.id).toBe(j!.id);
    expect(again!.attempts).toBe(2);
    expect(await s.finishJob(j!.id, 'w1', 'done', null, 0)).toBe(false);
    expect(await s.extendLease(j!.id, 'w1', 60)).toBe(false);
    expect(await s.finishJob(j!.id, 'w2', 'done', null, 0)).toBe(true);
  });
});

describe('no duplicate effects', () => {
  it('crash after save_note ran but before finish_job: retry gives one task, one reply, no second model call', async () => {
    const h = await harness();
    await post(h.http, textPayload(STUDENT, 'note: submit DBMS assignment'));
    // Crashing worker: runs the whole pipeline but its finish_job is lost.
    const env = testEnv();
    const crashing = new Worker(h.store, env, { runTurn: (ctx, text) => runTurnVia(h, ctx, text), decide: async () => 'unused' }, silent, 'crasher');
    const realFinish = h.store.finishJob.bind(h.store);
    h.store.finishJob = async () => false;
    await crashing.tick();
    h.store.finishJob = realFinish;
    expect(h.stub.calls).toBe(2); // tool call + final answer
    expect(h.store.tasks).toHaveLength(1);

    h.store.jobs[0]!.lease_expires_at = Date.now() - 1; // lease runs out
    await h.drain();
    expect(h.stub.calls).toBe(2); // turn_state reused: model not called again
    expect(h.store.tasks).toHaveLength(1);
    expect(h.store.outbox).toHaveLength(1);
    expect(h.sender.sent).toHaveLength(1);
    expect(h.store.jobs[0]!.status).toBe('done');
  });
  it('mid-turn crash: tool replay cache prevents a second side effect', async () => {
    const h = await harness();
    await post(h.http, textPayload(STUDENT, 'note: pay hostel fee'));
    const job = (await h.store.claimNextJob('w1', 60, 3))!;
    const d = h.rt.dispatcher;
    const call = { id: 'x', name: 'save_note', input: { note: 'pay hostel fee' } };
    const first = await d.run({ studentId: h.student.id, signal: new AbortController().signal }, call, { jobId: job.id, seq: 0 });
    const replay = await d.run({ studentId: h.student.id, signal: new AbortController().signal }, call, { jobId: job.id, seq: 0 });
    expect(replay.result.replayed).toBe(true);
    expect(replay.result.data).toEqual(first.result.data);
    expect(h.store.tasks).toHaveLength(1);
    expect(h.store.audit.filter((a) => a.tool === 'save_note')).toHaveLength(1);
  });
});

describe('history', () => {
  it('excludes the current inbound message and appends it exactly once, last', async () => {
    const h = await harness();
    await post(h.http, textPayload(STUDENT, 'first message'));
    await h.drain();
    await post(h.http, textPayload(STUDENT, 'second message'));
    await h.drain();
    const second = h.store.messages.find((m) => m.body === 'second message')!;
    const hist = await h.store.recentMessages(h.student.id, second.wa_message_id!, 20);
    expect(hist.map((m) => m.body)).not.toContain('second message');
    const turns = buildTurns(hist, 'second message', 24000);
    const all = JSON.stringify(turns);
    expect(all.split('second message')).toHaveLength(2);
    expect(turns[0]!.role).toBe('user');
    expect(turns[turns.length - 1]!.role).toBe('user');
    for (let i = 1; i < turns.length; i++) expect(turns[i]!.role).not.toBe(turns[i - 1]!.role);
  });
});

describe('isolation', () => {
  it("student A's id never returns student B's rows", async () => {
    const s = new MemoryStore();
    const a = await s.createStudent('+919800000011', 'A');
    const b = await s.createStudent('+919800000012', 'B');
    await s.insertTask(b.id, 'B secret task', 'k1');
    await s.insertMessage({ student_id: b.id, direction: 'in', wa_message_id: 'wb', kind: 'text', body: 'B private' });
    expect(await s.listTasks(a.id, 50)).toEqual([]);
    expect(await s.recentMessages(a.id, 'x', 20)).toEqual([]);
    expect(await s.confirmedFacts(a.id)).toEqual([]);
  });
});

// Reuse the harness's real loop so the crashing worker shares the stub, dispatcher and store.
import { runTurn, type TurnCtx } from '../src/agent/loop.js';
function runTurnVia(h: Awaited<ReturnType<typeof harness>>, ctx: TurnCtx, text: string) {
  return runTurn({ store: h.store, router: h.rt.router, dispatcher: h.rt.dispatcher, maxToolCalls: 8, historyMessages: 20, maxInputTokens: 24000 }, ctx, text);
}
