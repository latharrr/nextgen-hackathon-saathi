/**
 * Deterministic Google Calendar event id per approval. Google lets the caller choose the id on insert: "characters
 * allowed in the ID are those used in base32hex encoding, i.e. lowercase letters a-v and digits 0-9", length 5-1024
 * (https://developers.google.com/workspace/calendar/api/v3/reference/events). The same approval always maps to the
 * same id, so a retried insert can never create a second event.
 */
import { createHash } from 'node:crypto';

const ALPHABET = '0123456789abcdefghijklmnopqrstuv';
export const EVENT_ID = /^[a-v0-9]{5,1024}$/;

export function base32hex(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** 52 characters from sha256("saathi:" + approval id). */
export const eventIdFor = (approvalId: string) => base32hex(createHash('sha256').update(`saathi:${approvalId}`, 'utf8').digest());
