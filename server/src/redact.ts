import { createHash } from 'node:crypto';

let literalSecrets: string[] = [];
export const setLiteralSecrets = (values: string[]) => {
  literalSecrets = [...values].sort((a, b) => b.length - a.length);
};

/** Known secret shapes. Applied everywhere, including stored tool results. */
const SPECIFIC: RegExp[] = [
  /([?&](?:t|code|state|token)=)[^&\s"'#]+/gi, // connect tokens, OAuth code/state in URLs
  /\bya29\.[A-Za-z0-9._-]{10,}/g, // Google access tokens
  /\b1\/\/[A-Za-z0-9._-]{10,}/g, // Google refresh tokens
  /\bGOCSPX-[A-Za-z0-9_-]{10,}/g, // Google client secrets
  /(\bauthorization["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^"'\s,}]{4,}/gi, // echoed Authorization headers (Google API errors)
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bEAA[A-Za-z0-9]{20,}/g, // Meta access tokens
  /\bsk-[A-Za-z0-9_-]{16,}/g, // API keys (sk-..., sk-ant-...)
  /\bsk_[A-Za-z0-9_]{16,}/g, // sk_... keys (shape assumed for Sarvam; the literal SARVAM_API_KEY is scrubbed too via secretValues)
  /\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT-looking
  /(\bfbzx["']?\s*[:=]\s*["']?)-?\d{4,}/gi, // Google Forms hidden submit token
];
/** Catch-all for unknown long tokens. Logs and audit only: in tool results it would also eat spreadsheet and form ids. */
const GENERIC: RegExp[] = [
  /\b[a-fA-F0-9]{32,}\b/g, // long hex
  /\b[A-Za-z0-9+/]{32,}={0,2}/g, // long base64 runs
];
/**
 * Google spreadsheet ids and form public ids the generic rule must not hide: inside Sheets/Forms links, or bare in
 * their usual shapes (form ids start 1FAIpQL; spreadsheet ids are ~44 chars starting with 1).
 * shortcut: a bare 40-50 char token starting with "1" passes the generic rule in logs; tighten if a secret ever has that shape.
 */
const GOOGLE_IDS: RegExp[] = [
  /(?<=\/spreadsheets\/(?:u\/\d+\/)?d\/)[A-Za-z0-9_-]{20,}/g,
  /(?<=\/forms\/(?:u\/\d+\/)?d\/e\/)[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_-])1FAIpQL[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])1[A-Za-z0-9_-]{39,49}(?![A-Za-z0-9_-])/g,
];

const asText = (input: unknown) => (typeof input === 'string' ? input : JSON.stringify(input) ?? '');
const apply = (s: string, res: RegExp[]) => res.reduce((acc, re) => acc.replace(re, (_m, keep: unknown) => (typeof keep === 'string' ? `${keep}[REDACTED]` : '[REDACTED]')), s);

/** Literal secrets and known secret shapes only. For stored tool results: ids must replay intact. */
export function redactSecrets(input: unknown): string {
  let s = asText(input);
  for (const v of literalSecrets) s = s.split(v).join('[REDACTED]');
  return apply(s, SPECIFIC);
}

/** For logs and audit rows: redactSecrets plus the generic long-token rule, with Google sheet and form ids kept. */
export function redactText(input: unknown): string {
  const kept: string[] = [];
  let s = redactSecrets(input);
  for (const re of GOOGLE_IDS) s = s.replace(re, (m) => `\u0001${kept.push(m) - 1}\u0001`);
  s = apply(s, GENERIC);
  return s.replace(/\u0001(\d+)\u0001/g, (_m, i: string) => kept[Number(i)]!);
}

export const summarize = (input: unknown, max = 200) => {
  const s = redactText(input);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

export const maskPhone = (p: string) => (p.length > 7 ? `${p.slice(0, 3)}${'*'.repeat(p.length - 7)}${p.slice(-4)}` : '***');

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
export const hashPhone = (pepper: string, e164: string) => sha256(pepper + e164);

/** Signup codes: unambiguous alphabet, no 0/O/1/I/L. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const normalizeCode = (raw: string) => raw.trim().replace(/[\s-]+/g, '').toUpperCase();
export const looksLikeCode = (normalized: string) => new RegExp(`^[${CODE_ALPHABET}]{10,32}$`).test(normalized);
export const hashCode = (pepper: string, raw: string) => sha256(pepper + normalizeCode(raw));
