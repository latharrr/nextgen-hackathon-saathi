import { describe, expect, it } from 'vitest';
import { StubProvider } from '../src/agent/providers/stub.js';
import type { ModelRequest } from '../src/agent/types.js';
import { MEDIA_LINES, voiceHeard, voiceTooLong } from '../src/media/copy.js';
import { loadEnv, secretValues } from '../src/env.js';
import { redactText } from '../src/redact.js';
import { SARVAM_URL, sarvamForm, sarvamProvider } from '../src/voice/stt.js';
import { oggSeconds } from '../src/voice/transcribe.js';
import { FakeMedia, fakeVoice } from '../scripts/fake-media.js';
import { baseEnv, harness, mediaPayload, post, STUDENT, textPayload } from './helpers.js';

const KEY = Buffer.alloc(32, 9).toString('base64');
const ON = { VOICE_ENABLED: 'true', VOICE_PROVIDER: 'fake', TOKEN_ENC_KEY: KEY };
class Spy extends StubProvider {
  reqs: ModelRequest[] = [];
  override call(req: ModelRequest) {
    this.reqs.push(req);
    return super.call(req);
  }
}

async function setup(env: Record<string, string> = ON, clock?: () => Date) {
  const media = new FakeMedia();
  const spy = new Spy();
  const h = await harness({ env: { CALENDAR_ENABLED: 'false', ...env }, provider: spy, mediaFetch: media.fetch, clock });
  let n = 0;
  const voice = async (text: string, o: { lang?: string; seconds?: number; mime?: string } = {}) => {
    const id = `voice${++n}`;
    media.add(id, { bytes: fakeVoice(text, o.lang, o.seconds), mime: o.mime ?? 'audio/ogg; codecs=opus' });
    await post(h.http, mediaPayload(STUDENT, 'audio', { id, mime_type: o.mime ?? 'audio/ogg; codecs=opus', voice: true }));
    await h.drain();
    return h.sender.sent.at(-1)!.body;
  };
  const say = async (text: string) => {
    await post(h.http, textPayload(STUDENT, text));
    await h.drain();
    return h.sender.sent.at(-1)!;
  };
  return { h, media, spy, voice, say };
}

describe('Voice', () => {
  it('Hinglish, Hindi and English transcripts pass through unchanged and a read-only request is answered after "I heard"', async () => {
    const s = await setup();
    for (const t of ['kal ka placement talk kitne baje hai', 'मुझे कल की deadline बताओ', 'what is my name']) {
      const r = await s.voice(t);
      expect(r.startsWith(`${voiceHeard(t)}\n\n`)).toBe(true);
    }
    expect(s.spy.reqs.at(-1)!.turns.at(-1)!.parts.some((p) => p.type === 'text' && p.text === 'what is my name')).toBe(true);
  });

  it('a transcript that would make a card is held: no card, the confirm line; yes runs it and the card follows', async () => {
    const s = await setup({ ...ON });
    const r = await s.voice('request: email the TPO');
    expect(r).toBe(`${voiceHeard('request: email the TPO')}\n\n${MEDIA_LINES.voiceConfirm}`);
    expect(s.h.store.approvals).toHaveLength(0);
    expect(JSON.stringify([...s.h.store.voicePending.entries()])).not.toContain('TPO'); // encrypted at rest
    await s.say('yes');
    expect(s.h.store.approvals).toHaveLength(1); // the normal card, from the transcript as text
    expect(s.h.sender.sent.at(-1)!.kind).toBe('interactive');
    expect(s.h.store.voicePending.size).toBe(0);
  });

  it('the fromVoice flag makes the guard refuse every non-read tool, commit tools included', async () => {
    const s = await setup();
    const run = (name: string, input: unknown) => s.h.rt.dispatcher.run({ studentId: s.h.student.id, signal: new AbortController().signal, origin: 'model', fromVoice: true }, { id: 'v', name, input }, { jobId: 77, seq: 0 });
    for (const [name, input] of [['request_approval', { tool: 'fake_commit', action: 'x', payload: {} }], ['propose_fact', { key: 'name', value: 'x', source: 'student_message' }], ['create_reminder', { title: 'x', when_text: 'tomorrow 5pm' }]] as const) {
      expect((await run(name, input)).result.error, name).toBe('voice_needs_confirm');
    }
  });

  it('an open card, then a voice note, then yes: the transcript is used and the card is left untouched', async () => {
    const s = await setup();
    await s.say('request: first thing');
    const card = s.h.store.approvals[0]!;
    await s.voice('request: second thing');
    await s.say('yes');
    expect(s.h.store.approvals[0]!.status).toBe(card.status); // still pending
    expect(s.h.store.approvals).toHaveLength(2);
  });

  it('a voice note, then a typed message that makes a card, then yes: yes approves the card and the transcript has expired', async () => {
    const s = await setup();
    await s.voice('request: from voice');
    await s.say('request: typed instead');
    expect(s.h.store.voicePending.size).toBe(0);
    await s.say('yes');
    expect(s.h.store.approvals).toHaveLength(1);
    expect(s.h.store.approvals[0]!.status).not.toBe('pending');
  });

  it('an expired or replaced transcript is never acted on', async () => {
    let now = new Date();
    const s = await setup(ON, () => now);
    await s.voice('request: old one');
    await s.voice('request: new one');
    now = new Date(now.getTime() + 16 * 60_000);
    await s.say('yes');
    expect(s.h.store.approvals).toHaveLength(0);
    const s2 = await setup();
    await s2.voice('request: replaced');
    await s2.voice('request: replacement');
    await s2.say('yes');
    expect(JSON.stringify(s2.h.store.approvals[0]!.canonical_payload)).toContain('replacement');
    expect(s2.h.store.approvals).toHaveLength(1);
  });

  it('too long, too big, empty, wrong type: the fixed lines, no model call; audio bytes never stored', async () => {
    const s = await setup({ ...ON, VOICE_MAX_SECONDS: '10' });
    expect(await s.voice('hello', { seconds: 25 })).toBe(voiceTooLong(10));
    expect(await s.voice('   ')).toBe(MEDIA_LINES.voiceFailed);
    expect(await s.voice('hello', { mime: 'audio/mpeg' })).toBe(MEDIA_LINES.voiceFailed);
    const big = await setup({ ...ON, VOICE_MAX_BYTES: '10' });
    expect(await big.voice('hello')).toBe(voiceTooLong(30));
    expect(s.spy.reqs).toHaveLength(0);
    const b64 = Buffer.from(fakeVoice('hello')).toString('base64').slice(0, 30);
    expect(JSON.stringify([...s.h.store.messages, ...s.h.store.mediaAudit])).not.toContain(b64);
    expect(JSON.stringify(s.h.store.mediaAudit)).not.toContain('hello');
    expect(oggSeconds(fakeVoice('x', 'en-IN', 12))).toBe(12);
  });

  it('builds the Sarvam request: saaras:v4, codemix, api-subscription-key, no forced language; parses the reply', async () => {
    const f = sarvamForm({ audio: fakeVoice('x'), mime: 'audio/ogg; codecs=opus', keyterms: ['Nimbus', 'Nimbus', ' Acme '] }, 'codemix');
    expect(f.get('model')).toBe('saaras:v4');
    expect(f.get('mode')).toBe('codemix');
    expect(f.has('language_code')).toBe(false);
    expect(JSON.parse(String(f.get('keyterms')))).toEqual(['Nimbus', 'Acme']);
    expect((f.get('file') as Blob).type).toBe('audio/ogg');
    let seen: { url: string; headers: Record<string, string> } | null = null;
    const p = sarvamProvider({ apiKey: 'sk_test_abcdefghijklmnop1234', mode: 'codemix', fetchImpl: (async (url: string, init: RequestInit) => {
      seen = { url, headers: init.headers as Record<string, string> };
      return Response.json({ request_id: 'r', transcript: 'kal placement hai', language_code: 'hi-IN', language_probability: 0.95 });
    }) as unknown as typeof fetch });
    expect(await p.transcribe({ audio: fakeVoice('x'), mime: 'audio/ogg', keyterms: [] })).toEqual({ text: 'kal placement hai', languageCode: 'hi-IN', languageProbability: 0.95 });
    expect(seen!.url).toBe(SARVAM_URL);
    expect(seen!.headers['api-subscription-key']).toBe('sk_test_abcdefghijklmnop1234');
  });

  it('the key never appears in logs; startup fails clearly without provider or key when voice is on', () => {
    const env = loadEnv({ ...baseEnv, VOICE_ENABLED: 'true', VOICE_PROVIDER: 'sarvam', SARVAM_API_KEY: 'sarvam-key-1234567890', TOKEN_ENC_KEY: KEY });
    expect(secretValues(env)).toContain('sarvam-key-1234567890');
    expect(redactText('failed with sk_live_abcdefghijklmnopqrstu')).not.toContain('abcdefghijklmnop');
    expect(() => loadEnv({ ...baseEnv, VOICE_ENABLED: 'true', TOKEN_ENC_KEY: KEY })).toThrow(/VOICE_PROVIDER/);
    expect(() => loadEnv({ ...baseEnv, VOICE_ENABLED: 'true', VOICE_PROVIDER: 'sarvam', TOKEN_ENC_KEY: KEY })).toThrow(/SARVAM_API_KEY/);
    expect(() => loadEnv({ ...baseEnv, VOICE_ENABLED: 'true', VOICE_PROVIDER: 'whisper', TOKEN_ENC_KEY: KEY })).toThrow(/VOICE_PROVIDER/);
    expect(() => loadEnv({ ...baseEnv, VOICE_PROVIDER: 'whisper' })).not.toThrow(); // off: ignored
  });

  it('VOICE_ENABLED=false downloads nothing and returns the off line', async () => {
    const s = await setup({});
    expect(await s.voice('hello')).toBe(MEDIA_LINES.voiceOff);
    expect(s.media.calls).toHaveLength(0);
  });
});
