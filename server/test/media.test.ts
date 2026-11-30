import { describe, expect, it } from 'vitest';
import { StubProvider } from '../src/agent/providers/stub.js';
import type { ModelRequest } from '../src/agent/types.js';
import { downloadMedia, guardUrl } from '../src/media/download.js';
import { imageTooLarge, MEDIA_LINES } from '../src/media/copy.js';
import { sameType, sniff, isAnimatedWebp } from '../src/media/sniff.js';
import { splitExtract } from '../src/vision/describeImage.js';
import { LINES } from '../src/copy.js';
import { parseWebhook } from '../src/whatsapp/parse.js';
import { FakeMedia, GIF_1PX, PNG_1PX } from '../scripts/fake-media.js';
import { harness, mediaPayload, post, STUDENT } from './helpers.js';

const KEY = Buffer.alloc(32, 7).toString('base64');
const ON = { IMAGE_ENABLED: 'true', TOKEN_ENC_KEY: KEY };
class Spy extends StubProvider {
  reqs: ModelRequest[] = [];
  override call(req: ModelRequest) {
    this.reqs.push(req);
    return super.call(req);
  }
}
const bodies = (h: { sender: { sent: { body: string }[] } }) => h.sender.sent.map((s) => s.body);
const dump = (v: unknown) => JSON.stringify(v, (_k, x) => (x instanceof Map ? [...x.entries()] : x instanceof Uint8Array ? Buffer.from(x).toString('base64') : x));
const deps = (m: FakeMedia) => ({ fetch: m.fetch, token: 't', graphVersion: 'v23.0', timeoutMs: 200 });

describe('Media', () => {
  it('sniffs the real type from the bytes and rejects a declared mime that disagrees', () => {
    expect(sniff(PNG_1PX)).toBe('image/png');
    expect(sniff(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniff(GIF_1PX)).toBe('image/gif');
    expect(sameType('image/jpeg', sniff(PNG_1PX))).toBe(false);
    expect(sameType('audio/ogg; codecs=opus', 'audio/ogg')).toBe(true);
    const anim = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8X'), Buffer.from([0, 0, 0, 0, 0x02, 0, 0, 0])]);
    expect(sniff(anim)).toBe('image/webp');
    expect(isAnimatedWebp(anim)).toBe(true);
  });

  it('parses image and audio messages into media references, not bytes', () => {
    const { messages } = parseWebhook(mediaPayload(STUDENT, 'image', { id: 'm1', mime_type: 'image/png', sha256: 'h', caption: ' what is this ' }));
    expect(messages[0]).toMatchObject({ kind: 'image', mediaId: 'm1', mime: 'image/png', text: 'what is this' });
    const a = parseWebhook(mediaPayload(STUDENT, 'audio', { id: 'a1', mime_type: 'audio/ogg; codecs=opus', voice: true })).messages[0];
    expect(a).toMatchObject({ kind: 'audio', mediaId: 'a1', voice: true });
  });

  it('refuses oversize media by declared size and by streamed size', async () => {
    const m = new FakeMedia();
    m.add('big', { bytes: PNG_1PX, mime: 'image/png', fileSize: 9_000_000 });
    expect(await downloadMedia(deps(m), 'big', 1000)).toEqual({ ok: false, reason: 'too_large' });
    m.add('liar', { bytes: new Uint8Array(5000), mime: 'image/png', fileSize: 10 });
    expect(await downloadMedia(deps(m), 'liar', 1000)).toEqual({ ok: false, reason: 'too_large' });
  });

  it('never follows a media url on a host that is not allowlisted, or over http', async () => {
    const m = new FakeMedia();
    m.add('evil', { bytes: PNG_1PX, mime: 'image/png', urlHost: 'evil.example' });
    expect(await downloadMedia(deps(m), 'evil', 100_000)).toEqual({ ok: false, reason: 'fetch_failed' });
    expect(m.calls.some((c) => c.startsWith('evil.example'))).toBe(false);
    expect(() => guardUrl('http://lookaside.fbsbx.com/x', ['lookaside.fbsbx.com'])).toThrow();
    expect(() => guardUrl('https://lookaside.fbsbx.com.evil.example/x', ['lookaside.fbsbx.com'])).toThrow();
  });

  it('re-asks for a fresh url once when the first one expired, and handles a timeout', async () => {
    const m = new FakeMedia();
    m.add('m1', { bytes: PNG_1PX, mime: 'image/png' });
    m.downloadStatus = [404];
    const r = await downloadMedia(deps(m), 'm1', 100_000);
    expect(r.ok).toBe(true);
    expect(m.calls.filter((c) => c.startsWith('graph.facebook.com'))).toHaveLength(2);
    m.hang = true;
    expect(await downloadMedia(deps(m), 'm1', 100_000)).toEqual({ ok: false, reason: 'fetch_failed' });
  });
});

describe('Image turn', () => {
  const setup = async (env: Record<string, string> = ON, clock?: () => Date) => {
    const media = new FakeMedia();
    media.add('png', { bytes: PNG_1PX, mime: 'image/png' });
    media.add('gif', { bytes: GIF_1PX, mime: 'image/gif' });
    media.add('mismatch', { bytes: PNG_1PX, mime: 'image/jpeg' });
    const stub = new Spy();
    const h = await harness({ env, provider: stub, mediaFetch: media.fetch, clock });
    return { ...h, media, spy: stub };
  };

  it('answers with the MOCK description, strips the extract line, offers tools only for a caption', async () => {
    const h = await setup();
    await post(h.http, mediaPayload(STUDENT, 'image', { id: 'png', mime_type: 'image/png' }));
    await h.drain();
    const reply = bodies(h).join('\n');
    expect(reply).toContain('MOCK image description');
    expect(reply).not.toContain('IMAGE_EXTRACT');
    expect(h.spy.reqs[0]!.tools).toEqual([]); // no caption: no tools at all
    expect(h.spy.reqs[0]!.turns.at(-1)!.parts.some((p) => p.type === 'text' && p.text === 'What is in this image?')).toBe(true);
    await post(h.http, mediaPayload(STUDENT, 'image', { id: 'png', mime_type: 'image/png', caption: 'remind me about this' }));
    await h.drain();
    expect(h.spy.reqs[1]!.tools.map((t) => t.name).every((n) => ['create_reminder', 'prepare_calendar_event'].includes(n))).toBe(true);
    expect(h.spy.reqs[1]!.tools.some((t) => t.name === 'request_approval')).toBe(false);
  });

  it('keeps no image bytes or base64 in the store, outbox, history or sends', async () => {
    const h = await setup();
    await post(h.http, mediaPayload(STUDENT, 'image', { id: 'png', mime_type: 'image/png', caption: 'what is it' }));
    await h.drain();
    const b64 = Buffer.from(PNG_1PX).toString('base64');
    const all = dump(h.store) + dump(h.sender.sent);
    expect(all).not.toContain(b64);
    expect(all).not.toContain(b64.slice(0, 40));
    const hist = await h.store.recentMessages(h.student.id, 'none', 10);
    expect(hist.find((x) => x.direction === 'in')!.body).toBe('[image sent, image/png] what is it');
    expect(h.store.mediaAudit[0]).toMatchObject({ kind: 'image', mime: 'image/png', outcome: 'ok' });
    expect(Object.keys(h.store.mediaAudit[0]!).sort()).toEqual(['bytes', 'created_at', 'kind', 'mime', 'outcome', 'student_id']); // no media id, no hash
  });

  it('ignores instructions in an image: a tool call it provokes is refused and nothing changes', async () => {
    const h = await setup();
    await post(h.http, mediaPayload(STUDENT, 'image', { id: 'png', mime_type: 'image/png', caption: 'injection test' }));
    await h.drain();
    expect(await h.store.listPendingApprovals(h.student.id)).toHaveLength(0);
    const audit = h.store.audit.filter((a) => a.tool === 'request_approval' || a.tool === 'propose_fact');
    expect(audit).toHaveLength(0); // never reached the dispatcher
  });

  it('rejects a GIF, a sticker, a type mismatch, and an oversize image with the fixed lines', async () => {
    const h = await setup({ ...ON, IMAGE_MAX_BYTES: '50' });
    await post(h.http, mediaPayload(STUDENT, 'image', { id: 'png', mime_type: 'image/png' }));
    await h.drain();
    expect(bodies(h).at(-1)).toBe(imageTooLarge(50));
    const h2 = await setup();
    await post(h2.http, mediaPayload(STUDENT, 'image', { id: 'gif', mime_type: 'image/gif' }));
    await post(h2.http, mediaPayload(STUDENT, 'image', { id: 'mismatch', mime_type: 'image/jpeg' }));
    await post(h2.http, mediaPayload(STUDENT, 'sticker', { id: 'gif', mime_type: 'image/webp' }));
    await h2.drain();
    expect(bodies(h2)).toEqual([MEDIA_LINES.imageUnsupported, MEDIA_LINES.imageUnsupported, LINES.unsupported]);
    expect(h2.spy.reqs).toHaveLength(0);
  });

  it('IMAGE_ENABLED=false returns the off line and downloads nothing; voice is off too', async () => {
    const h = await setup({});
    await post(h.http, mediaPayload(STUDENT, 'image', { id: 'png', mime_type: 'image/png' }));
    await post(h.http, mediaPayload(STUDENT, 'audio', { id: 'a', mime_type: 'audio/ogg', voice: true }));
    await h.drain();
    expect(bodies(h)).toEqual([MEDIA_LINES.imagesOff, MEDIA_LINES.voiceOff]);
    expect(h.media.calls).toHaveLength(0);
  });

  it('enforces the daily image cap', async () => {
    const h = await setup({ ...ON, IMAGE_PER_STUDENT_DAILY_MAX: '1' });
    await post(h.http, mediaPayload(STUDENT, 'image', { id: 'png', mime_type: 'image/png' }));
    await post(h.http, mediaPayload(STUDENT, 'image', { id: 'png', mime_type: 'image/png' }));
    await h.drain();
    expect(bodies(h).at(-1)).toBe(MEDIA_LINES.imageCap);
    expect(h.spy.reqs).toHaveLength(1);
  });
});

describe('Image context', () => {
  it('splitExtract keeps only the three capped fields and drops a malformed line', () => {
    const r = splitExtract(`hello\nIMAGE_EXTRACT: {"title": "${'x'.repeat(300)}", "date": "5 Dec", "place": "<b>", "to": "a@b.c"}`);
    expect(r.text).toBe('hello');
    expect(r.extract).toEqual({ title: 'x'.repeat(200), date: '5 Dec', place: 'b' });
    expect(splitExtract('hi\nIMAGE_EXTRACT: {oops').extract).toBeNull();
  });

  it('the next turn sees only the stored extract, labelled, and not after 15 minutes', async () => {
    let now = new Date();
    const media = new FakeMedia();
    media.add('png', { bytes: PNG_1PX, mime: 'image/png' });
    const spy = new Spy();
    const h = await harness({ env: ON, provider: spy, mediaFetch: media.fetch, clock: () => now });
    await post(h.http, mediaPayload(STUDENT, 'image', { id: 'png', mime_type: 'image/png' }));
    await h.drain();
    const { textPayload } = await import('./helpers.js');
    await post(h.http, textPayload(STUDENT, 'yes add it'));
    await h.drain();
    const sys = spy.reqs.at(-1)!.system;
    expect(sys).toContain('<image_context');
    expect(sys).toContain('title: Nimbus hiring drive');
    expect(sys).toContain('from image, check it');
    expect(dump(h.store.imageContext)).not.toContain('Nimbus'); // encrypted at rest
    now = new Date(now.getTime() + 16 * 60_000);
    await post(h.http, textPayload(STUDENT, 'yes add it again'));
    await h.drain();
    expect(spy.reqs.at(-1)!.system).not.toContain('<image_context');
  });
});
