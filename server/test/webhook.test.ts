import { describe, expect, it } from 'vitest';
import { parseWebhook } from '../src/whatsapp/parse.js';
import { signBody, verifySignature } from '../src/whatsapp/signature.js';
import { harness, post, SECRET, STUDENT, textPayload } from './helpers.js';

describe('webhook signature', () => {
  it('accepts a valid signature over the raw bytes', async () => {
    const h = await harness();
    expect((await post(h.http, textPayload(STUDENT, 'hi'))).statusCode).toBe(200);
    expect(h.store.jobs).toHaveLength(1);
  });
  it('rejects wrong secret, missing header, tampered body, re-serialized body', async () => {
    const h = await harness();
    const p = textPayload(STUDENT, 'hi');
    const raw = JSON.stringify(p);
    expect((await post(h.http, p, raw, signBody(raw, 'wrong-secret'))).statusCode).toBe(401);
    const noHeader = await h.http.inject({ method: 'POST', url: '/webhook', headers: { 'content-type': 'application/json' }, payload: raw });
    expect(noHeader.statusCode).toBe(401);
    expect((await post(h.http, p, raw.replace('hi', 'yo'), signBody(raw, SECRET))).statusCode).toBe(401);
    const pretty = JSON.stringify(p, null, 2); // same JSON, different whitespace
    expect((await post(h.http, p, pretty, signBody(raw, SECRET))).statusCode).toBe(401);
    expect((await post(h.http, p, raw, 'sha256=abc')).statusCode).toBe(401);
    expect(h.store.jobs).toHaveLength(0);
  });
  it('verifySignature works on raw bytes only', () => {
    const raw = Buffer.from('{"a": 1}');
    expect(verifySignature(raw, signBody(raw, 's3cret-xx'), 's3cret-xx')).toBe(true);
    expect(verifySignature(Buffer.from('{"a":1}'), signBody(raw, 's3cret-xx'), 's3cret-xx')).toBe(false);
  });
  it('GET verify: success and failure', async () => {
    const h = await harness();
    const ok = await h.http.inject({ method: 'GET', url: '/webhook?hub.mode=subscribe&hub.verify_token=verify-token-123&hub.challenge=42' });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('42');
    const bad = await h.http.inject({ method: 'GET', url: '/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42' });
    expect(bad.statusCode).toBe(403);
  });
});

describe('durable ack', () => {
  it('returns 200 only after the queue insert; 503 when the insert fails', async () => {
    const h = await harness();
    h.store.failInbound = true;
    expect((await post(h.http, textPayload(STUDENT, 'hi'))).statusCode).toBe(503);
    h.store.failInbound = false;
    expect((await post(h.http, textPayload(STUDENT, 'hi'))).statusCode).toBe(200);
    expect(h.store.jobs).toHaveLength(1);
  });
});

describe('parse', () => {
  it('text, status-only, unsupported types; malformed never throws', () => {
    const t = parseWebhook(textPayload(STUDENT, '  hello  '));
    expect(t.messages[0]).toMatchObject({ kind: 'text', text: 'hello', from: STUDENT });
    const status = { entry: [{ changes: [{ value: { metadata: { phone_number_id: 'X' }, statuses: [{ id: 'wamid.1', status: 'delivered' }] } }] }] };
    expect(parseWebhook(status)).toEqual({ messages: [], statuses: [{ waMessageId: 'wamid.1', status: 'delivered', phoneNumberId: 'X' }] });
    const img = textPayload(STUDENT, 'x');
    const m = img.entry[0]!.changes[0]!.value.messages[0]! as Record<string, unknown>;
    m.type = 'video'; // images and audio are handled since Phase 7; video is not
    m.video = { id: 'MEDIA1' };
    expect(parseWebhook(img).messages[0]).toMatchObject({ kind: 'unsupported', unsupportedType: 'video', mediaId: 'MEDIA1' });
    m.type = 'reaction';
    expect(parseWebhook(img).messages[0]!.kind).toBe('ignored');
    for (const bad of [null, 1, 'x', [], { entry: 'no' }, { entry: [{ changes: [{ value: { messages: [{}] } }] }] }]) {
      expect(() => parseWebhook(bad)).not.toThrow();
      expect(parseWebhook(bad).messages).toEqual([]);
    }
  });
  it('ignores messages for another phone_number_id', async () => {
    const h = await harness();
    expect((await post(h.http, textPayload(STUDENT, 'hi', { phoneId: 'OTHER' }))).statusCode).toBe(200);
    expect(h.store.jobs).toHaveLength(0);
  });
});

describe('dedupe', () => {
  it('duplicate wa_message_id yields one job and one reply', async () => {
    const h = await harness();
    const p = textPayload(STUDENT, 'hello', { id: 'wamid.DUP' });
    await post(h.http, p);
    await post(h.http, p);
    await h.drain();
    expect(h.store.jobs).toHaveLength(1);
    expect(h.sender.sent).toHaveLength(1);
  });
});
