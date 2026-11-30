/** Single-use connect links: 32 random bytes, only the sha256 is stored, short expiry, redeemed atomically. */
import { createHash, randomBytes } from 'node:crypto';
import type { Store } from '../db/store.js';

export const sha256hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
export const randomToken = () => randomBytes(32).toString('base64url');

/** Connect links a student can get per IST day (CONNECT_LINKS_PER_DAY). */
export const linksPerDay = (cfg: { connectLinksPerDay?: number }) => cfg.connectLinksPerDay ?? 3;

export async function issueConnectToken(db: Store, studentId: string, ttlMinutes: number): Promise<string> {
  const token = randomToken();
  await db.insertConnectToken(sha256hex(token), studentId, new Date(Date.now() + ttlMinutes * 60_000).toISOString());
  return token;
}

export async function redeemConnectToken(db: Store, token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) return null;
  return (await db.redeemConnectToken(sha256hex(token)))?.student_id ?? null;
}
