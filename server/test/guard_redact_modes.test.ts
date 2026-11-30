import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defaultTools, makeProviders } from '../src/app.js';
import { MemoryStore } from '../src/db/memory.js';
import { LINES } from '../src/copy.js';
import { canonicalJson, payloadHash } from '../src/tools/approvalGuard.js';
import { Dispatcher, toolDef, type Tool } from '../src/tools/registry.js';
import { PHASE1_TOOLS } from '../src/tools/phase1.js';
import { maskPhone, redactText, setLiteralSecrets, summarize } from '../src/redact.js';
import { LiveSender, RecipientRefused } from '../src/whatsapp/send.js';
import { baseEnv, STUDENT, testEnv } from './helpers.js';
import { loadEnv } from '../src/env.js';

// ------------------------------------------------------------------ commit guard
let runs = 0;
const fakeCommit: Tool<{ approvalId: string; action: string; target?: string; payload: { to: string; body: string } }> = {
  name: 'fake_commit', description: 'test only', level: 'commit', idempotent: false,
  input: z.object({ approvalId: z.string(), action: z.string(), target: z.string().optional(), payload: z.object({ to: z.string(), body: z.string() }) }),
  run: async () => (runs++, { ok: true, data: 'committed' }),
};

async function guardSetup() {
  runs = 0;
  const s = new MemoryStore();
  const a = await s.createStudent('+919800000021', 'A');
  const b = await s.createStudent('+919800000022', 'B');
  const d = new Dispatcher([fakeCommit], s, 1000);
  const payload = { to: 'prof@uni.edu', body: 'hi' };
  const mk = async (over: Partial<{ student_id: string; tool: string; status: 'pending' | 'approved' | 'rejected' | 'expired'; expires_at: string }> = {}) =>
    s.createApproval({
      student_id: a.id, tool: 'fake_commit', action: 'send', target: 'gmail', canonical_payload: { tool: 'fake_commit', action: 'send', target: 'gmail', payload },
      payload_hash: payloadHash(over.tool ?? 'fake_commit', { action: 'send', target: 'gmail', payload }), status: 'approved',
      expires_at: new Date(Date.now() + 60_000).toISOString(), ...over,
    });
  let seq = 0;
  const call = (approvalId: string, p = payload, studentId = a.id) =>
    d.run({ studentId, signal: new AbortController().signal, origin: 'approval' }, { id: 'c', name: 'fake_commit', input: { approvalId, action: 'send', target: 'gmail', payload: p } }, { jobId: 1, seq: seq++ }).then((r) => r.result);
  return { s, a, b, mk, call, payload };
}

describe('commit guard', () => {
  it('refuses without a valid approval', async () => {
    const g = await guardSetup();
    expect((await g.call('00000000-0000-0000-0000-000000000000')).error).toBe('approval_required');
    for (const status of ['pending', 'rejected', 'expired'] as const) expect((await g.call(await g.mk({ status }))).error).toBe('approval_required');
    expect((await g.call(await g.mk({ expires_at: new Date(Date.now() - 1000).toISOString() }))).error).toBe('approval_required');
    expect((await g.call(await g.mk(), g.payload, g.b.id)).error).toBe('approval_required'); // another student's approval
    expect((await g.call(await g.mk({ tool: 'other_tool' }))).error).toBe('approval_required'); // another tool's approval
    expect((await g.call(await g.mk(), { to: 'evil@x.com', body: 'hi' })).error).toBe('approval_required'); // tampered payload
    expect(runs).toBe(0);
  });
  it('runs exactly once with a valid approval; concurrent attempts: one wins', async () => {
    const g = await guardSetup();
    const id = await g.mk();
    const [r1, r2] = await Promise.all([g.call(id), g.call(id)]);
    expect([r1.ok, r2.ok].sort()).toEqual([false, true]);
    expect(runs).toBe(1);
    expect((await g.call(id)).error).toBe('approval_required');
  });
  it('fails closed when the DB is unreachable', async () => {
    const g = await guardSetup();
    const id = await g.mk();
    g.s.consumeApproval = async () => { throw new Error('db down'); };
    expect((await g.call(id)).error).toBe('approval_required');
    expect(runs).toBe(0);
  });
  it('canonical hash: key order independent, any field change differs', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
    const h1 = payloadHash('t', { action: 'send', target: 'x', payload: { a: 1, b: 2 } });
    expect(payloadHash('t', { action: 'send', target: 'x', payload: { b: 2, a: 1 } })).toBe(h1);
    expect(payloadHash('t', { action: 'send', target: 'x', payload: { a: 1, b: 3 } })).not.toBe(h1);
    expect(payloadHash('t', { action: 'post', target: 'x', payload: { a: 1, b: 2 } })).not.toBe(h1);
    expect(payloadHash('t2', { action: 'send', target: 'x', payload: { a: 1, b: 2 } })).not.toBe(h1);
  });
});

describe('tool schemas', () => {
  it('every tool schema is a plain object schema', () => {
    for (const t of defaultTools(testEnv(), null)) {
      const d = toolDef(t);
      expect(d.input_schema.type).toBe('object');
      expect(d.input_schema).not.toHaveProperty('$schema');
      expect(d).toMatchSnapshot(t.name);
    }
  });
  it('the Gmail draft tools when GMAIL_DRAFTS_ENABLED=true (both registered; create is commit level, so never offered)', () => {
    const tools = defaultTools(testEnv({ GMAIL_DRAFTS_ENABLED: 'true' }), null).filter((t) => /email_draft/.test(t.name));
    expect(tools.map((t) => [t.name, t.level, t.idempotent])).toEqual([['prepare_email_draft', 'draft', true], ['create_email_draft', 'commit', false]]);
    for (const t of tools) expect(toolDef(t)).toMatchSnapshot(`${t.name} (enabled)`);
  });
  it('the calendar tools when CALENDAR_ENABLED=true (prepare is draft, create is commit and never offered)', () => {
    const tools = defaultTools(testEnv({ CALENDAR_ENABLED: 'true' }), null).filter((t) => /calendar|upcoming/.test(t.name));
    expect(tools.map((t) => [t.name, t.level, t.idempotent])).toEqual([['prepare_calendar_event', 'draft', true], ['create_calendar_event', 'commit', false]]);
    for (const t of tools) expect(toolDef(t)).toMatchSnapshot(`${t.name} (enabled)`);
  });
  it('the job search tools when JOBSEARCH_ENABLED=true (read and draft only)', () => {
    const tools = defaultTools(testEnv({ JOBSEARCH_ENABLED: 'true' }), null).filter((t) => /job/.test(t.name));
    expect(tools.map((t) => [t.name, t.level, t.idempotent])).toEqual([['search_jobs', 'read', true], ['prepare_job_rows', 'draft', true]]);
    for (const t of tools) expect(toolDef(t)).toMatchSnapshot(`${t.name} (enabled)`);
  });
});

// ------------------------------------------------------------------ redaction
describe('redaction', () => {
  it('scrubs each secret pattern', () => {
    setLiteralSecrets(['my-literal-env-secret-value']);
    const fixture = [
      'Authorization: Bearer abcdefghijklmnop123',
      'meta EAAGm0PX4ZCpsBAKZCgYmZAbcdefghijklmnop',
      'key sk-ant-api03-abcdefghijklmnopqrstu',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'hex 0123456789abcdef0123456789abcdef01',
      'b64 QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZn==',
      'env my-literal-env-secret-value',
    ].join('\n');
    const out = redactText(fixture);
    for (const leak of ['abcdefghijklmnop123', 'EAAGm0PX4', 'sk-ant-api03', 'eyJhbGci', '0123456789abcdef0123', 'QUJDREVGR0hJ', 'my-literal-env-secret-value']) expect(out).not.toContain(leak);
    expect(summarize(`x ${'y'.repeat(500)}`).length).toBeLessThanOrEqual(200);
  });
  it('masks phones', () => {
    expect(maskPhone('+919812341234')).toBe('+91******1234');
  });
  it('audit summaries are redacted', async () => {
    const s = new MemoryStore();
    const st = await s.createStudent(STUDENT, null);
    const d = new Dispatcher(PHASE1_TOOLS, s, 1000);
    await d.run({ studentId: st.id, signal: new AbortController().signal }, { id: 'c', name: 'save_note', input: { note: 'my key is sk-ant-api03-abcdefghijklmnopqrstu' } }, { jobId: 9, seq: 0 });
    expect(JSON.stringify(s.audit)).not.toContain('sk-ant-api03');
    expect(JSON.stringify([...s.toolExecs.values()])).not.toContain('sk-ant-api03');
  });
});

// ------------------------------------------------------------------ modes
describe('modes', () => {
  it('boot fails for live sends without confirmation; names only, never values', () => {
    expect(() => loadEnv({ ...baseEnv, WA_SEND_MODE: 'live', WA_TOKEN: 'EAAsecretvalue123456789' })).toThrow(/WA_LIVE_CONFIRM/);
    try {
      loadEnv({ ...baseEnv, WA_SEND_MODE: 'live', WA_TOKEN: 'EAAsecretvalue123456789' });
    } catch (e) {
      expect((e as Error).message).not.toContain('EAAsecretvalue');
    }
    expect(() => loadEnv({ ...baseEnv, LLM_MODE: 'live', ANTHROPIC_API_KEY: 'x' })).toThrow(/LLM_LIVE_CONFIRM/);
    expect(() => loadEnv({ ...baseEnv, PHONE_HASH_PEPPER: 'short' })).toThrow(/PHONE_HASH_PEPPER/);
  });
  it('defaults boot in mock/stub', () => {
    const e = testEnv();
    expect([e.WA_SEND_MODE, e.LLM_MODE, e.googleOn]).toEqual(['mock', 'stub', false]);
  });
  it('LiveSender refuses a non-registered recipient before any fetch; allows fixed signup lines', async () => {
    const s = new MemoryStore();
    await s.createStudent(STUDENT, null);
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.X' }] }), { status: 200 }));
    const live = new LiveSender({ token: 't', phoneId: 'P', graphVersion: 'v26.0', timeoutMs: 1000, store: s, fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(live.sendText('+919811111111', 'hello stranger', { outboxId: 'o', kind: 'text' })).rejects.toBeInstanceOf(RecipientRefused);
    await expect(live.sendText('+919811111111', 'not a fixed line', { outboxId: 'o', kind: 'signup' })).rejects.toBeInstanceOf(RecipientRefused);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await live.sendText('+919811111111', LINES.invite, { outboxId: 'o', kind: 'signup' })).kind).toBe('sent');
    expect((await live.sendText(STUDENT, 'hi', { outboxId: 'o', kind: 'text' })).kind).toBe('sent');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('Claude only: no env value (COARENA_ENABLED, FALLBACK_PROVIDER) ever produces a fallback provider', () => {
    const live = { LLM_MODE: 'live', LLM_LIVE_CONFIRM: 'I_UNDERSTAND_THIS_SPENDS_MONEY', ANTHROPIC_API_KEY: 'k' };
    const extras: Record<string, string>[] = [{}, { COARENA_API_KEY: 'k2', COARENA_MODEL: 'm' }, { COARENA_ENABLED: 'true', COARENA_API_KEY: 'k2', COARENA_MODEL: 'm' }, { FALLBACK_PROVIDER: 'coarena' }, { FALLBACK_PROVIDER: 'gemini' }];
    for (const extra of extras) {
      const p = makeProviders(testEnv({ ...live, ...extra }));
      expect(p.fallback).toBeNull();
      expect(p.primary.name).toBe('anthropic');
    }
  });
});
