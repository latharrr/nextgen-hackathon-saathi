/**
 * Inbox read (Phase 8). Everything that comes out of an email is untrusted data from strangers: it is capped,
 * stripped of control characters, shown to the student under a fixed header and handed to the model inside an
 * untrusted block. Nothing here fetches a link, an image or an attachment, and no body is ever stored.
 * The last list lives encrypted for 30 minutes: ids, the From address, subject and date, plus keyed one-way hashes of
 * what was shown or read (gmail/exfil.ts), so an outgoing email can be checked against it.
 */
import type { Store } from '../db/store.js';
import { aadFor, decrypt, encrypt } from '../oauth/tokenCrypto.js';
import { formatIst } from '../reminders/parseDates.js';
import type { GmailMessage, GmailPart } from './client.js';
import { isSingleAddress } from './draftText.js';

export const INBOX_TTL_MS = 30 * 60_000;
export const SNIPPET_MAX = 100;
export const BODY_MAX_CHARS = 1500;
export type InboxItem = { id: string; name: string; from: string | null; subject: string; date: string; listDate: string; snippet: string };
type Stored = { items: Omit<InboxItem, 'snippet'>[]; shingles: string[] };

const aad = (studentId: string) => aadFor(studentId, 'inbox_results');

/** Control characters out (newlines kept only where asked), whitespace collapsed, capped. */
export function sanitize(v: unknown, max: number, keepNewlines = false): string {
  let s = String(v ?? '').normalize('NFKC');
  s = keepNewlines ? s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n') : s.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ');
  s = s.replace(/`{3,}/g, "'''").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** "Name <a@b.c>" or "a@b.c". The address is kept only when it is one plain address. Reply-To and Sender are never read. */
export function parseFrom(v: string): { name: string; from: string | null } {
  const raw = sanitize(v, 400);
  const m = /^(.*?)<([^<>]+)>\s*$/.exec(raw);
  const addr = (m ? m[2]! : raw).trim().toLowerCase();
  if ((raw.match(/@/g) ?? []).length > 1) return { name: sanitize((m ? m[1]! : '').replace(/<[^>]*>|[",]/g, ' '), 80), from: null }; // more than one address: none is used
  const name = sanitize((m ? m[1]! : '').trim().replace(/^"+|"+$/g, ''), 80);
  return { name, from: isSingleAddress(addr) ? addr.slice(0, 254) : null };
}

const header = (m: GmailMessage, n: string) => m.payload?.headers?.find((h) => h.name?.toLowerCase() === n.toLowerCase())?.value ?? '';

/** One list entry from a format=metadata message. */
export function itemFrom(m: GmailMessage): InboxItem {
  const f = parseFrom(header(m, 'From'));
  const d = Date.parse(header(m, 'Date'));
  const at = Number.isFinite(d) ? new Date(d) : m.internalDate ? new Date(Number(m.internalDate)) : null;
  const valid = !!at && Number.isFinite(at.getTime());
  const subject = sanitize(header(m, 'Subject'), 150) || '(no subject)';
  // a Google security alert is still listed, under a plain label instead of a long sender name
  const alert = !!f.from && /(^|\.)google\.com$/.test(f.from.split('@')[1] ?? '') && /security alert|sign-in|new sign in|security/i.test(`${f.name} ${subject}`);
  return { id: String(m.id ?? ''), name: alert ? 'Security alert' : f.name, from: f.from, subject, date: valid ? formatIst(at!) : '(no date)', listDate: valid ? shortIst(at!) : '(no date)', snippet: sanitize(decodeEntities(m.snippet ?? ''), SNIPPET_MAX) };
}

/** "Tue 1 Dec, 10:48 AM" in IST. */
export function shortIst(d: Date): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute} ${String(p.dayPeriod).toUpperCase()}`;
}

const b64url = (s: string) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
function charsetOf(p: GmailPart): string {
  const ct = p.headers?.find((h) => h.name?.toLowerCase() === 'content-type')?.value ?? '';
  return /charset="?([\w-]+)"?/i.exec(ct)?.[1]?.toLowerCase() ?? 'utf-8';
}
function decodePart(p: GmailPart): string {
  if (!p.body?.data) return '';
  const bytes = b64url(p.body.data);
  try {
    return new TextDecoder(charsetOf(p), { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes); // an unknown charset label: read it as UTF-8
  }
}
const decodeEntities = (s: string) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n) % 0x110000));

/** HTML to plain text: scripts and styles dropped, tags removed, a link's URL kept as text after it (never fetched). */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<a\s[^>]*href\s*=\s*["']?([^"'\s>]+)["']?[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) => `${text} (${href})`)
      .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/ ([.,;:!?)])/g, '$1')
    .replace(/^ +| +$/gm, '');
}

/** Walks the MIME tree: the first text/plain part that is not an attachment, else the first text/html part as text. */
export function plainText(payload: GmailPart | undefined): string {
  const parts: GmailPart[] = [];
  const walk = (p: GmailPart | undefined, depth: number) => {
    if (!p || depth > 10) return;
    parts.push(p);
    for (const c of p.parts ?? []) walk(c, depth + 1);
  };
  walk(payload, 0);
  const isFile = (p: GmailPart) => !!p.filename || !!p.body?.attachmentId;
  const plain = parts.find((p) => p.mimeType?.toLowerCase() === 'text/plain' && !isFile(p) && p.body?.data);
  if (plain) return decodePart(plain);
  const html = parts.find((p) => p.mimeType?.toLowerCase() === 'text/html' && !isFile(p) && p.body?.data);
  return html ? htmlToText(decodePart(html)) : '';
}

export const bodyText = (m: GmailMessage) => sanitize(plainText(m.payload), BODY_MAX_CHARS, true);

export async function saveInbox(db: Store, key: Buffer, studentId: string, s: Stored, expiresAt: string) {
  await db.putInboxResults(studentId, encrypt(key, JSON.stringify(s), aad(studentId)), expiresAt);
}
/** The last list (null when there is none or it expired), with its expiry so an update keeps it. */
export async function readInbox(db: Store, key: Buffer | null, studentId: string, now: Date): Promise<(Stored & { expires_at: string }) | null> {
  if (!key) return null;
  const r = await db.getInboxResults(studentId, now);
  if (!r) return null;
  try {
    return { ...(JSON.parse(decrypt(key, r.items_enc, aad(studentId))) as Stored), expires_at: r.expires_at };
  } catch {
    return null;
  }
}
