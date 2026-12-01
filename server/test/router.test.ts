import { describe, expect, it } from 'vitest';
import { FrontDesk } from '../src/router/front.js';
import { FileFrontStore } from '../src/router/choice.js';
import { MockTransport } from '../src/router/send.js';
import { ovenAgent, receptionistAgent, saathiAgent } from '../src/router/agents/index.js';
import type { InboundEvent } from '../src/whatsapp/parse.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const P1 = '+919000000001';
const P2 = '+919000000002';
let n = 0;
const text = (from: string, t: string): InboundEvent => ({ waMessageId: `wamid.${++n}`, from, waTimestamp: new Date().toISOString(), phoneNumberId: 'x', kind: 'text', text: t });
const tap = (from: string, id: string): InboundEvent => ({ waMessageId: `wamid.${++n}`, from, waTimestamp: new Date().toISOString(), phoneNumberId: 'x', kind: 'button', buttonId: id, buttonTitle: id });

function setup(llmText = 'ok') {
  const tx = new MockTransport();
  const store = new FileFrontStore(join(mkdtempSync(join(tmpdir(), 'front-')), 's.json'), 'p'.repeat(32));
  const llm = { name: 'x', model: 'm', async call() { return { text: llmText, toolCalls: [], stop: 'end' as const, usage: { input: 1, output: 1 }, provider: 'x', model: 'm', raw: null }; } };
  const front = new FrontDesk({ agents: [saathiAgent, receptionistAgent, ovenAgent(llm)], store, tx });
  return { tx, store, front };
}

describe('front desk', () => {
  it('shows the menu on hi and on menu, and to a user with no choice', async () => {
    const { front, tx } = setup();
    expect((await front.route([text(P1, 'hi')])).passthrough).toEqual([]);
    expect((await front.route([text(P1, '/Switch')])).passthrough).toEqual([]);
    expect((await front.route([text(P1, 'what is my gpa')])).passthrough).toEqual([]);
    expect(tx.sent.filter((s) => s.kind === 'list')).toHaveLength(3);
    expect(tx.sent[0]!.rows!.map((r) => r.id)).toEqual(['agent:saathi', 'agent:receptionist', 'agent:oven']);
  });
  it('remembers the choice per user and passes Saathi messages through untouched', async () => {
    const { front, tx } = setup();
    await front.route([tap(P1, 'agent:saathi')]);
    const e = text(P1, 'remind me at 5');
    expect((await front.route([e])).passthrough).toEqual([e]);
    expect(tx.sent.at(-1)!.body).toContain('You are now talking to Saathi');
    // another user is unaffected
    expect((await front.route([text(P2, 'remind me at 5')])).passthrough).toEqual([]);
  });
  it('after a choice, hi/hey/hello/menu go to the chosen agent; only /switch opens the menu', async () => {
    const { front, tx } = setup('hey from oven');
    await front.route([tap(P1, 'agent:oven')]);
    for (const w of ['hi', 'Hey!', 'hello', 'menu']) {
      const n = tx.sent.length;
      await (await front.route([text(P1, w)])).background;
      expect(tx.sent.slice(n).map((x) => x.kind)).not.toContain('list');
      expect(tx.sent.at(-1)!.body).toBe('*Oven Express:* hey from oven');
    }
    await front.route([tap(P1, 'agent:saathi')]);
    const e = text(P1, 'hi');
    expect((await front.route([e])).passthrough).toEqual([e]);
  });
  it('menu always wins over the active agent, and switching works', async () => {
    const { front, tx } = setup('hello from oven');
    await front.route([tap(P1, 'agent:saathi')]);
    expect((await front.route([text(P1, '/switch')])).passthrough).toEqual([]);
    await front.route([tap(P1, 'agent:oven')]);
    await (await front.route([text(P1, 'what is on the menu today')])).background;
    expect(tx.sent.at(-1)!.body).toBe('*Oven Express:* hello from oven');
  });
  it('keeps agent memory separate per agent and per user', async () => {
    const { front, store } = setup();
    await front.route([tap(P1, 'agent:oven')]);
    await (await front.route([text(P1, 'one')])).background;
    await front.route([tap(P1, 'agent:receptionist')]);
    await (await front.route([text(P1, 'two')])).background;
    expect((await store.history('oven', P1)).map((t) => t.text)).toEqual(['one', 'ok']);
    expect((await store.history('receptionist', P1)).map((t) => t.text)[0]).toBe('two');
    expect(await store.history('oven', P2)).toEqual([]);
    expect(await store.history('saathi', P1)).toEqual([]);
  });
  it('drops a Meta retry of an answered message but not of a passed-through one', async () => {
    const { front, tx } = setup();
    const hi = text(P1, 'hi');
    await front.route([hi]);
    await front.route([hi]);
    expect(tx.sent).toHaveLength(1);
    await front.route([tap(P1, 'agent:saathi')]);
    const m = text(P1, 'hello saathi please');
    expect((await front.route([m])).passthrough).toEqual([m]);
    expect((await front.route([m])).passthrough).toEqual([m]); // enqueue may have failed: the retry must still pass
  });
  it('unknown list id shows the menu; media for Saathi passes through; media for a reply agent gets a plain line', async () => {
    const { front, tx } = setup();
    await front.route([tap(P1, 'agent:nope')]);
    expect(tx.sent.at(-1)!.kind).toBe('list');
    await front.route([tap(P1, 'agent:saathi')]);
    const img: InboundEvent = { ...text(P1, ''), kind: 'image', mediaId: 'm1' };
    expect((await front.route([img])).passthrough).toEqual([img]);
    await front.route([tap(P1, 'agent:oven')]);
    await (await front.route([{ ...img, waMessageId: 'wamid.img2' }])).background;
    expect(tx.sent.at(-1)!.body).toContain('only read text');
  });
  it('an agent failure tells the user to type menu and does not throw', async () => {
    const { front, tx } = setup();
    const bad = new FrontDesk({ agents: [saathiAgent, { id: 'boom', title: 'Boom', description: 'd', mode: 'reply', async handle() { throw new Error('nope'); } }], store: new FileFrontStore(null, 'p'.repeat(32)), tx });
    await bad.route([tap(P1, 'agent:boom')]);
    const r = await bad.route([text(P1, 'x y')]);
    await r.background;
    expect(r.passthrough).toEqual([]);
    expect(tx.sent.at(-1)!.body).toContain('type /switch');
    void front;
  });
  it('the state file holds no phone numbers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'front-'));
    const file = join(dir, 's.json');
    const store = new FileFrontStore(file, 'p'.repeat(32));
    await store.setChoice(P1, 'oven');
    await store.append('oven', P1, [{ role: 'user', text: 'a' }]);
    expect(readFileSync(file, 'utf8')).not.toContain('9000000001');
    expect(await new FileFrontStore(file, 'p'.repeat(32)).getChoice(P1)).toBe('oven');
  });
});

describe('webhook with the front desk on', () => {
  it('menu words never reach the queue; after choosing Saathi, messages do; other agents never do', async () => {
    const { harness, post, textPayload, buttonPayload, STUDENT } = await import('./helpers.js');
    const h = await harness({ env: { ROUTER_ENABLED: 'true', ROUTER_STATE_FILE: join(mkdtempSync(join(tmpdir(), 'front-')), 's.json') } });
    expect((await post(h.http, textPayload(STUDENT, 'hi'))).statusCode).toBe(200);
    expect((await post(h.http, textPayload(STUDENT, 'what is due today'))).statusCode).toBe(200);
    expect(h.store.jobs).toHaveLength(0);
    expect((await post(h.http, buttonPayload(STUDENT, 'agent:saathi'))).statusCode).toBe(200);
    expect(h.store.jobs).toHaveLength(0);
    expect((await post(h.http, textPayload(STUDENT, 'what is due today'))).statusCode).toBe(200);
    expect(h.store.jobs).toHaveLength(1);
    expect((await post(h.http, textPayload(STUDENT, '/switch'))).statusCode).toBe(200);
    await post(h.http, buttonPayload(STUDENT, 'agent:oven'));
    expect((await post(h.http, textPayload(STUDENT, 'is it open'))).statusCode).toBe(200);
    expect(h.store.jobs).toHaveLength(1);
  });
});
