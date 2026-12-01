import { describe, expect, it } from 'vitest';
import { makeForward } from '../src/router/forward.js';
import { FrontDesk } from '../src/router/front.js';
import { FileFrontStore } from '../src/router/choice.js';
import { MockTransport } from '../src/router/send.js';
import { ovenAgent, receptionistAgentDef, saathiAgent } from '../src/router/agents/index.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('receptionist forwarding', () => {
  it('sends the exact body and signature to the service', async () => {
    let seen: { url: string; body: string; sig?: string; ct?: string } | null = null;
    const fake = (async (url: string, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      seen = { url, body: Buffer.from(init.body as Uint8Array).toString('utf8'), sig: h['x-hub-signature-256'], ct: h['content-type'] };
      return { ok: true } as Response;
    }) as unknown as typeof fetch;
    const raw = Buffer.from('{"entry":[ {"x":"\u00e9  spaced"} ]}');
    expect(await makeForward('http://127.0.0.1:8790/api/webhooks/meta', 1000, fake)(raw, 'sha256=abc')).toBe(true);
    expect(seen).toEqual({ url: 'http://127.0.0.1:8790/api/webhooks/meta', body: raw.toString('utf8'), sig: 'sha256=abc', ct: 'application/json' });
  });
  it('reports false when the service is down', async () => {
    expect(await makeForward('http://127.0.0.1:1/x', 500)(Buffer.from('{}'), undefined)).toBe(false);
  });
  it('routes a receptionist user to forward, not to Saathi, and never replies itself', async () => {
    const tx = new MockTransport();
    const store = new FileFrontStore(join(mkdtempSync(join(tmpdir(), 'fw-')), 's.json'), 'p'.repeat(32));
    const front = new FrontDesk({ agents: [saathiAgent, receptionistAgentDef('http://127.0.0.1:1/x')], store, tx });
    const ev = (t: string, k: 'text' | 'button' = 'text', b?: string) => ({ waMessageId: 'w' + Math.random(), from: '+919000000009', waTimestamp: new Date().toISOString(), phoneNumberId: 'x', kind: k, text: t, buttonId: b });
    await front.route([ev('', 'button', 'agent:receptionist')]);
    const m = ev('I need a website');
    const r = await front.route([m]);
    expect(r.forward).toEqual([m]);
    expect(r.passthrough).toEqual([]);
    expect(tx.sent.filter((s) => s.body.includes('website'))).toHaveLength(0);
    // /switch still opens the menu
    const r2 = await front.route([ev('/switch')]);
    expect(r2.forward).toEqual([]);
    expect(tx.sent.at(-1)!.kind).toBe('list');
  });
  it('without a forward URL the entry shows a fixed line that does not point at this number', async () => {
    const a = receptionistAgentDef();
    expect(a.mode).toBe('reply');
    const t = await a.handle!({ agentId: 'receptionist', phone: '+91', text: 'x', history: [] });
    expect(t).not.toMatch(/own WhatsApp number/);
  });
  it('two forward agents: each user is forwarded to their own agent only', async () => {
    const tx = new MockTransport();
    const store = new FileFrontStore(join(mkdtempSync(join(tmpdir(), 'fw2-')), 's.json'), 'p'.repeat(32));
    const front = new FrontDesk({ agents: [saathiAgent, receptionistAgentDef('http://x/r'), ovenAgent(null, 'http://x/o')], store, tx });
    const ev = (from: string, t: string, b?: string) => ({ waMessageId: 'w' + Math.random(), from, waTimestamp: new Date().toISOString(), phoneNumberId: 'x', kind: (b ? 'button' : 'text') as 'text' | 'button', text: t, buttonId: b });
    await front.route([ev('+919000000011', '', 'agent:oven'), ev('+919000000012', '', 'agent:receptionist')]);
    const r = await front.route([ev('+919000000011', 'one pizza'), ev('+919000000012', 'quote please')]);
    expect(r.forwardAgents.sort()).toEqual(['oven', 'receptionist']);
    const r2 = await front.route([ev('+919000000011', 'two burgers')]);
    expect(r2.forwardAgents).toEqual(['oven']);
    expect(r2.passthrough).toEqual([]);
  });
  it('an allow-listed Oven agent is closed to everyone else', async () => {
    const tx = new MockTransport();
    const store = new FileFrontStore(join(mkdtempSync(join(tmpdir(), 'fw3-')), 's.json'), 'p'.repeat(32));
    const front = new FrontDesk({ agents: [saathiAgent, ovenAgent(null, 'http://x/o', ['+919000000011'])], store, tx });
    const ev = (from: string, t: string, b?: string) => ({ waMessageId: 'w' + Math.random(), from, waTimestamp: new Date().toISOString(), phoneNumberId: 'x', kind: (b ? 'button' : 'text') as 'text' | 'button', text: t, buttonId: b });
    await front.route([ev('+919000000011', '', 'agent:oven'), ev('+919000000099', '', 'agent:oven')]);
    const ok = await front.route([ev('+919000000011', 'pizza')]);
    expect(ok.forwardAgents).toEqual(['oven']);
    const no = await front.route([ev('+919000000099', 'pizza')]);
    expect(no.forwardAgents).toEqual([]);
    expect(tx.sent.at(-1)!.body).toContain('Not open for orders yet');
  });
  it("matches the allow-list whether or not the sender id carries a plus (Meta sends digits only)", async () => {
    const tx = new MockTransport();
    const store = new FileFrontStore(join(mkdtempSync(join(tmpdir(), "fw4-")), "s.json"), "p".repeat(32));
    const front = new FrontDesk({ agents: [saathiAgent, ovenAgent(null, "http://x/o", ["+919000000011"])], store, tx });
    const ev = (from: string, t: string, b?: string) => ({ waMessageId: "w" + Math.random(), from, waTimestamp: new Date().toISOString(), phoneNumberId: "x", kind: (b ? "button" : "text") as "text" | "button", text: t, buttonId: b });
    await front.route([ev("919000000011", "", "agent:oven")]);
    const ok = await front.route([ev("919000000011", "pizza")]);
    expect(ok.forwardAgents).toEqual(["oven"]);
    const no = await front.route([ev("919000000012", "pizza")]);
    expect(no.forwardAgents).toEqual([]);
  });
  it("a user whose chosen agent was taken off the menu gets the menu, never that agent", async () => {
    const tx = new MockTransport();
    const store = new FileFrontStore(join(mkdtempSync(join(tmpdir(), "fw5-")), "s.json"), "p".repeat(32));
    const both = new FrontDesk({ agents: [saathiAgent, ovenAgent(null, "http://x/o")], store, tx });
    const ev = (from: string, t: string, b?: string) => ({ waMessageId: "w" + Math.random(), from, waTimestamp: new Date().toISOString(), phoneNumberId: "x", kind: (b ? "button" : "text") as "text" | "button", text: t, buttonId: b });
    await both.route([ev("919000000011", "", "agent:saathi")]);
    const oven = new FrontDesk({ agents: [ovenAgent(null, "http://x/o")], store, tx });
    const r = await oven.route([ev("919000000011", "hello")]);
    expect(r.passthrough).toEqual([]);
    expect(r.forwardAgents).toEqual([]);
  });
});
