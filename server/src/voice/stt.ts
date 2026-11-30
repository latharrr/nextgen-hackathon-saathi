/**
 * Speech to text behind one interface. Providers are adapters picked by VOICE_PROVIDER: 'sarvam' (Saaras v4 over REST)
 * or 'fake' (tests and the simulator). The audio stays in memory for the provider call and is dropped.
 *
 * Sarvam, as documented (https://docs.sarvam.ai/api-reference-docs/speech-to-text/transcribe,
 * https://docs.sarvam.ai/api/api-guides-tutorials/models/saaras): POST https://api.sarvam.ai/speech-to-text,
 * header api-subscription-key, multipart/form-data with file, model=saaras:v4, mode, optional language_code and
 * keyterms (JSON list, max 50). Response: transcript, language_code, language_probability. REST takes at most 30 s of
 * audio; OGG/Opus is listed among the accepted formats.
 */
export type Transcript = { text: string; languageCode?: string; languageProbability?: number };
export type SttInput = { audio: Uint8Array; mime: string; keyterms: string[] };
export interface SttProvider {
  name: string;
  transcribe(i: SttInput, signal?: AbortSignal): Promise<Transcript>;
}
export class SttError extends Error {}

export const SARVAM_URL = 'https://api.sarvam.ai/speech-to-text';
export type SarvamMode = 'codemix' | 'transcribe' | 'translit';

/** The multipart body, separate so a test can check it without a network call. Language is auto-detected (never forced). */
export function sarvamForm(i: SttInput, mode: SarvamMode): FormData {
  const f = new FormData();
  f.append('file', new Blob([Buffer.from(i.audio)], { type: i.mime.split(';')[0]!.trim() }), 'voice.ogg');
  f.append('model', 'saaras:v4');
  f.append('mode', mode);
  const terms = [...new Set(i.keyterms.map((t) => t.trim()).filter((t) => t && t.length <= 60))].slice(0, 50);
  if (terms.length) f.append('keyterms', JSON.stringify(terms));
  return f;
}

export function sarvamProvider(o: { apiKey: string; mode: SarvamMode; timeoutMs?: number; fetchImpl?: typeof fetch }): SttProvider {
  return {
    name: 'sarvam',
    async transcribe(i, signal) {
      const res = await (o.fetchImpl ?? fetch)(SARVAM_URL, {
        method: 'POST',
        headers: { 'api-subscription-key': o.apiKey },
        body: sarvamForm(i, o.mode),
        redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(o.timeoutMs ?? 20_000), ...(signal ? [signal] : [])]),
      }).catch((e: Error) => {
        throw new SttError(`sarvam unreachable: ${e.name}`);
      });
      if (!res.ok) throw new SttError(`sarvam http ${res.status}`); // never the body: it can echo the request
      const j = (await res.json().catch(() => null)) as { transcript?: unknown; language_code?: unknown; language_probability?: unknown } | null;
      if (typeof j?.transcript !== 'string') throw new SttError('sarvam: no transcript');
      return { text: j.transcript, ...(typeof j.language_code === 'string' ? { languageCode: j.language_code } : {}), ...(typeof j.language_probability === 'number' ? { languageProbability: j.language_probability } : {}) };
    },
  };
}

/** Fake: the audio is OggS magic + "FAKEVOICE:<lang>:<text>". Never calls anything. */
export const FAKE_PREFIX = 'FAKEVOICE:';
export function fakeProvider(): SttProvider {
  return {
    name: 'fake',
    async transcribe(i) {
      const s = Buffer.from(i.audio).toString('utf8');
      const at = s.indexOf(FAKE_PREFIX);
      if (at < 0) throw new SttError('fake: not a fake voice note');
      const [lang, ...rest] = s.slice(at + FAKE_PREFIX.length).split(':');
      return { text: rest.join(':'), languageCode: lang, languageProbability: 0.9 };
    },
  };
}
