import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buttonId } from '../src/approvals/card.js';
import type { MemoryStore } from '../src/db/memory.js';
import { assertFormsAllowed, FormsUrlRefused } from '../src/forms/api.js';
import { FORMS_BODY, type GoogleDeps } from '../src/oauth/google.js';
import { aadFor, encrypt } from '../src/oauth/tokenCrypto.js';
import { SHEETS_SCOPE } from '../src/sheets/client.js';
import { FLINES } from '../src/tools/formCreate.js';
import type { ToolResult } from '../src/tools/registry.js';
import { FakeFormsApi } from '../scripts/fake-forms-api.js';
import { buttonPayload, harness, post, replyAfter, STUDENT, textPayload } from './helpers.js';

async function setup(o: { scopes?: string[]; env?: Record<string, string> } = {}) {
  const api = new FakeFormsApi();
  const key = randomBytes(32);
  const tokenFetch = (async () => new Response(JSON.stringify({ access_token: 'ya29.access-two-xxxxxxxx', expires_in: 3599 }), { status: 200 })) as unknown as typeof fetch;
  const h = await harness({
    env: o.env,
    google: (s: MemoryStore): GoogleDeps => ({
      db: s, fetchImpl: tokenFetch, endpoints: { auth: 'https://g.fake/auth', token: 'https://g.fake/token', revoke: 'https://g.fake/revoke' },
      cfg: { clientId: 'c', clientSecret: 's', redirectUri: 'https://x/cb', scopes: ['openid', SHEETS_SCOPE, FORMS_BODY], key, publicBaseUrl: 'https://saathi.example', connectTtlMinutes: 15, connectLinksPerDay: 3 },
    }),
    extras: (_s, g) => ({ formsApi: { google: g!, fetchImpl: api.fetch, timeoutMs: 200 } }),
  });
  const aad = aadFor(h.student.id, 'google');
  await h.store.upsertOAuthTokens({
    student_id: h.student.id, provider: 'google', scopes: o.scopes ?? ['openid', SHEETS_SCOPE, FORMS_BODY],
    enc_refresh_token: encrypt(key, '1//refresh-xxxxxxxxxx', aad), enc_access_token: encrypt(key, 'ya29.access-one-xxxxxxxx', aad),
    access_expires_at: new Date(Date.now() + 3_600_000).toISOString(), google_sub: 'g', google_email: 'a@example.com',
  });
  let n = 0;
  const say = async (text: string) => {
    const before = h.sender.sent.length;
    await post(h.http, textPayload(STUDENT, text, { id: `wamid.fc.${n++}` }));
    await h.drain();
    return replyAfter(h.sender.sent, before);
  };
  const press = async (choice: 'yes' | 'no') => {
    const before = h.sender.sent.length;
    await post(h.http, buttonPayload(STUDENT, buttonId(h.store.approvals.at(-1)!, choice), { id: `wamid.fc.${n++}` }));
    await h.drain();
    return replyAfter(h.sender.sent, before).body;
  };
  return { h, api, say, press };
}

describe('create a Google Form', () => {
  it('class feedback: a card with the default questions; nothing created before Yes; then create, questions, publish, both links, saved to the form list', async () => {
    const t = await setup();
    const card = await t.say("make a feedback form for today's class");
    expect(card.kind).toBe('interactive');
    expect(card.body).toContain("Create this Google Form?\nTitle: Feedback: today's class\n1. How would you rate today's class? (rating 1-5, required)\n2. What worked well? (long answer)\n3. What was confusing? (long answer)\n4. Any suggestions? (long answer)");
    expect(card.body).toContain(FLINES.cardFooter);
    expect(t.api.calls).toEqual([]); // nothing before Yes
    const reply = await t.press('yes');
    expect(t.api.calls.map((c) => c.replace(/MOCKFORM\w+/, 'ID'))).toEqual(['POST /v1/forms?unpublished=true', 'POST /v1/forms/ID:batchUpdate', 'POST /v1/forms/ID:setPublishSettings']);
    const [id, form] = [...t.api.forms.entries()][0]!;
    expect(form.items).toHaveLength(4);
    expect(form.items[0]).toEqual({ title: "How would you rate today's class?", questionItem: { question: { required: true, scaleQuestion: { low: 1, high: 5, lowLabel: 'Poor', highLabel: 'Excellent' } } } });
    expect(form.items[1]).toEqual({ title: 'What worked well?', questionItem: { question: { required: false, textQuestion: { paragraph: true } } } });
    expect(form).toMatchObject({ published: true, accepting: true });
    expect(reply).toContain(`Edit it:\nhttps://docs.google.com/forms/d/${id}/edit`);
    expect(reply).toContain(`Share this link to collect responses:\nhttps://docs.google.com/forms/d/e/1FAIpQLSmock${id}/viewform`);
    expect(reply).toContain("Saved in your forms as 'feedback todays class'.");
    expect(await t.h.store.getFormByAlias(t.h.student.id, 'feedback todays class')).toMatchObject({ form_public_id: `1FAIpQLSmock${id}`, title: "Feedback: today's class" });
  });
  it('No on the card creates nothing', async () => {
    const t = await setup();
    await t.say('make a form Lab sign-up | Name, Roll number');
    await t.press('no');
    expect(t.api.calls).toEqual([]);
  });
  it('without forms.body: the one-tap connect link, never an error; no card, no API call', async () => {
    const t = await setup({ scopes: ['openid', SHEETS_SCOPE] });
    const r = await t.say("make a feedback form for today's class");
    expect(r.body).toMatch(/^I need your OK to create Google Forms for you\. .*Tap to allow:\nhttps:\/\/saathi\.example\/connect\?t=[A-Za-z0-9_-]{40,}$/s);
    expect(t.h.store.approvals).toHaveLength(0);
    expect(t.api.calls).toEqual([]);
  });
  it('the Forms API switched off in the Cloud project: one plain line, no crash, nothing saved', async () => {
    const t = await setup();
    await t.say("make a feedback form for today's class");
    t.api.mode = 'apiOff';
    expect(await t.press('yes')).toBe(FLINES.apiOff);
    expect(t.h.store.forms ?? []).toEqual([]);
    // the bot keeps answering
    expect((await t.say('what time is it')).body).toMatch(/time|IST/i);
  });
  it('the questions refused after the form exists: says so and links the form to finish it', async () => {
    const t = await setup();
    await t.say('make a form Lab sign-up | Name, Roll number');
    t.api.mode = 'batchFail';
    const reply = await t.press('yes');
    expect(reply).toMatch(/^I made the form but couldn't add the questions\. Open it to finish:\nhttps:\/\/docs\.google\.com\/forms\/d\/MOCKFORM\w+\/edit$/);
  });
  it('the model cannot create a form without the card', async () => {
    const t = await setup();
    const r = (await t.h.rt.dispatcher.run({ studentId: t.h.student.id, signal: new AbortController().signal, origin: 'model', waMessageId: 'wamid.X' }, { id: 'x', name: 'create_google_form', input: { approvalId: '00000000-0000-4000-8000-000000000001', action: 'create', payload: { title: 'X', questions: [{ title: 'Q', type: 'short', required: false }] } } }, { jobId: 990, seq: 0 })).result as ToolResult;
    expect(r.error).toBe('approval_required');
    expect(t.api.calls).toEqual([]);
  });
  it('the client may call only create (unpublished), batchUpdate and setPublishSettings', () => {
    const F = 'https://forms.googleapis.com/v1/forms';
    for (const u of [`${F}?unpublished=true`, `${F}/abcdefghij123:batchUpdate`, `${F}/abcdefghij123:setPublishSettings`]) expect(() => assertFormsAllowed('POST', u), u).not.toThrow();
    for (const [m, u] of [['POST', F], ['GET', `${F}/abcdefghij123`], ['GET', `${F}/abcdefghij123/responses`], ['DELETE', `${F}/abcdefghij123`], ['POST', `${F}/abcdefghij123:watches`], ['POST', 'https://evil.example/v1/forms?unpublished=true']] as const) expect(() => assertFormsAllowed(m, u), `${m} ${u}`).toThrow(FormsUrlRefused);
  });
  it('FORMS_CREATE_ENABLED=false: a plain line, no link, no card', async () => {
    const t = await setup({ env: { FORMS_CREATE_ENABLED: 'false' } });
    expect((await t.say("make a feedback form for today's class")).body).toBe(FLINES.off);
    expect(t.api.calls).toEqual([]);
  });
});
