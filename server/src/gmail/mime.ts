/**
 * Plain-text RFC 2822 message for a Gmail draft (https://developers.google.com/workspace/gmail/api/guides/drafts):
 * To (optional), Subject (RFC 2047 encoded-words when not ASCII), MIME-Version, Content-Type text/plain UTF-8,
 * Content-Transfer-Encoding base64, CRLF line endings, then base64url of the whole message for `raw`.
 * No From (Gmail fills in the account), no Cc, no Bcc, no Reply-To, no attachments.
 */
import { isSingleAddress } from './draftText.js';

const CRLF = '\r\n';
/** Header values can never break a line: CR and LF become spaces, so no extra header can be injected. */
export const headerSafe = (v: string) => v.replace(/[\r\n]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();

/** RFC 2047 B encoding, split so no encoded-word is over 75 characters and no UTF-8 character is cut in two. */
export function encodeSubject(subject: string): string {
  const s = headerSafe(subject);
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words: string[] = [];
  let chunk = '';
  for (const ch of s) {
    // "=?UTF-8?B?" + "?=" is 12 characters: 63 left for base64, i.e. at most 45 bytes per word
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(`${CRLF} `);
}

const base64Lines = (b: Buffer) => (b.toString('base64').match(/.{1,76}/g) ?? ['']).join(CRLF);

export function buildMessage(m: { to: string | null; subject: string; body: string }): string {
  const headers: string[] = [];
  if (m.to) {
    const to = headerSafe(m.to);
    if (!isSingleAddress(to)) throw new Error('to is not a single email address');
    headers.push(`To: ${to}`);
  }
  headers.push(`Subject: ${encodeSubject(m.subject)}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64');
  const body = m.body.replace(/\r\n?/g, '\n').replace(/\n/g, CRLF);
  return `${headers.join(CRLF)}${CRLF}${CRLF}${base64Lines(Buffer.from(body, 'utf8'))}${CRLF}`;
}

/** The `raw` field: base64url of the whole RFC 2822 message. */
export const rawMessage = (m: { to: string | null; subject: string; body: string }) => Buffer.from(buildMessage(m), 'utf8').toString('base64url');
