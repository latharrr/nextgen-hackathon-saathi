/**
 * Voice notes: cap, download, type and length checks, one provider call. The transcript is returned as the provider
 * gives it (Devanagari plus English words in codemix mode, or Roman); it is never machine-translated here.
 */
import type { Store } from '../db/store.js';
import { istDay } from '../queue/worker.js';
import { downloadMedia, type MediaDeps } from '../media/download.js';
import { MEDIA_LINES, voiceTooLong } from '../media/copy.js';
import { sameType, sniff } from '../media/sniff.js';
import type { SttProvider } from './stt.js';

export type VoiceCfg = { media: MediaDeps; stt: SttProvider; maxBytes: number; maxSeconds: number; dailyMax: number };
export type VoiceOut = { ok: true; text: string; language: string | null } | { ok: false; text: string };

/** Ogg duration from the last page's granule position (Opus always counts 48 kHz samples). null if unreadable. */
export function oggSeconds(b: Uint8Array): number | null {
  for (let i = b.length - 27; i >= 0; i--) {
    if (b[i] === 0x4f && b[i + 1] === 0x67 && b[i + 2] === 0x67 && b[i + 3] === 0x53) {
      const g = Buffer.from(b.subarray(i + 6, i + 14)).readBigUInt64LE(0);
      return g === 0xffffffffffffffffn ? null : Number(g) / 48_000;
    }
  }
  return null;
}

const bucket = (s: number | null) => (s === null ? 'unknown' : s <= 10 ? '0-10s' : s <= 20 ? '10-20s' : '20-30s+');

export async function loadVoice(store: Store, cfg: VoiceCfg, p: { studentId: string; mediaId: string | undefined; mime: string | undefined; keyterms: string[]; signal: AbortSignal }): Promise<VoiceOut> {
  // logs and audit: student id, language, duration bucket, outcome. Never the transcript or the audio.
  const audit = (bytes: number, outcome: string) => store.recordMediaAudit({ student_id: p.studentId, kind: 'voice', mime: 'audio/ogg', bytes, outcome }).catch(() => {});
  if (!(await store.bumpDailyCounter(istDay(), 'voice', p.studentId, cfg.dailyMax))) return (await audit(0, 'daily_cap'), { ok: false, text: MEDIA_LINES.voiceCap });
  if (!p.mediaId) return (await audit(0, 'no_media_id'), { ok: false, text: MEDIA_LINES.voiceFailed });
  const d = await downloadMedia(cfg.media, p.mediaId, cfg.maxBytes, p.signal);
  if (!d.ok) return (await audit(0, d.reason), { ok: false, text: d.reason === 'too_large' ? voiceTooLong(cfg.maxSeconds) : MEDIA_LINES.voiceFailed });
  // WhatsApp voice notes are Ogg/Opus; anything else is refused (no transcoding, no new library)
  if (sniff(d.bytes) !== 'audio/ogg' || !sameType(p.mime ?? d.declaredMime, 'audio/ogg')) return (await audit(d.bytes.length, 'unsupported'), { ok: false, text: MEDIA_LINES.voiceFailed });
  const secs = oggSeconds(d.bytes);
  if (secs !== null && secs > cfg.maxSeconds) return (await audit(d.bytes.length, `too_long ${bucket(secs)}`), { ok: false, text: voiceTooLong(cfg.maxSeconds) });
  try {
    const t = await cfg.stt.transcribe({ audio: d.bytes, mime: 'audio/ogg', keyterms: p.keyterms }, p.signal);
    const text = t.text.replace(/\s+/g, ' ').trim();
    if (!text || (t.languageProbability !== undefined && t.languageProbability < 0.2)) return (await audit(d.bytes.length, `empty ${bucket(secs)}`), { ok: false, text: MEDIA_LINES.voiceFailed });
    await audit(d.bytes.length, `ok ${t.languageCode ?? 'unknown'} ${bucket(secs)}`);
    return { ok: true, text: text.slice(0, 2000), language: t.languageCode ?? null };
  } catch {
    await audit(d.bytes.length, `stt_failed ${bucket(secs)}`);
    return { ok: false, text: MEDIA_LINES.voiceFailed };
  }
}
