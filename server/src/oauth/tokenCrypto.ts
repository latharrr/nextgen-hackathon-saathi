/**
 * AES-256-GCM for OAuth tokens and PKCE verifiers.
 * Stored format: [version 1 byte][iv 12][tag 16][ciphertext]. AAD binds each ciphertext to its student and purpose,
 * so a value copied into another student's row fails to decrypt. The version byte leaves room for key rotation.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 1;

export function parseKey(b64: string): Buffer {
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new Error('TOKEN_ENC_KEY must decode to exactly 32 bytes');
  return key;
}

export const aadFor = (studentId: string, purpose: string) => Buffer.from(`saathi|${studentId}|${purpose}`, 'utf8');

export function encrypt(key: Buffer, plaintext: string, aad: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), ct]);
}

export function decrypt(key: Buffer, blob: Buffer, aad: Buffer): string {
  if (blob.length < 29 || blob[0] !== VERSION) throw new Error('unknown token ciphertext version');
  const d = createDecipheriv('aes-256-gcm', key, blob.subarray(1, 13));
  d.setAAD(aad);
  d.setAuthTag(blob.subarray(13, 29));
  return Buffer.concat([d.update(blob.subarray(29)), d.final()]).toString('utf8');
}
