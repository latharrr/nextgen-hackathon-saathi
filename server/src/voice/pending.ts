/**
 * The transcript waiting for the student's "yes". Encrypted (Phase 6 helper), 15-minute TTL, one per student,
 * replaced by the next voice note, deleted when read. A "yes" goes here only if Saathi's last message to the student
 * was the voice confirm line; otherwise it takes the existing path unchanged.
 */
import type { Store } from '../db/store.js';
import { MEDIA_LINES } from '../media/copy.js';
import { aadFor, decrypt, encrypt } from '../oauth/tokenCrypto.js';

export const PENDING_TTL_MS = 15 * 60_000;
const AAD = 'voice_pending';
export const YES = /^\s*(yes|y|haan|ha|han|ok|okay|yes please)[.!]?\s*$/i;

export async function holdTranscript(store: Store, key: Buffer, studentId: string, text: string, language: string | null, now: Date) {
  await store.putPendingTranscript(studentId, encrypt(key, text, aadFor(studentId, AAD)), language, new Date(now.getTime() + PENDING_TTL_MS).toISOString());
}

/** Always consumes the row (anything other than this yes expires it). Returns the transcript only for a fresh, confirmed yes. */
export async function takeIfConfirmed(store: Store, key: Buffer, studentId: string, typed: string, lastOut: string | null, now: Date): Promise<string | null> {
  const row = await store.takePendingTranscript(studentId, now);
  if (!row) return null;
  if (!YES.test(typed) || !lastOut?.trimEnd().endsWith(MEDIA_LINES.voiceConfirm)) return null;
  try {
    return decrypt(key, row.transcript_enc, aadFor(studentId, AAD));
  } catch {
    return null;
  }
}
