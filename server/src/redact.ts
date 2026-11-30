import { createHash } from 'node:crypto';

let literalSecrets: string[] = [];
export const setLiteralSecrets = (values: string[]) => {
  literalSecrets = [...values].sort((a, b) => b.length - a.length);
};

const PATTERNS: RegExp[] = [
  /([?&](?:t|code|state|token)=)[^&\s"'#]+/gi, // connect tokens, OAuth code/state in URLs
  /\bya29\.[A-Za-z0-9._-]{10,}/g, // Google access tokens
  /\b1\/\/[A-Za-z0-9._-]{10,}/g, // Google refresh tokens
  /\bGOCSPX-[A-Za-z0-9_-]{10,}/g, // Google client secrets
  /(\bauthorization["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^"'\s,}]{4,}/gi, // echoed Authorization headers (Google API errors)
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bEAA[A-Za-z0-9]{20,}/g, // Meta access tokens
  /\bsk-[A-Za-z0-9_-]{16,}/g, // API keys (sk-..., sk-ant-...)
  /\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWT-looking
  /\b[a-fA-F0-9]{32,}\b/g, // long hex
  /\b[A-Za-z0-9+/]{32,}={0,2}/g, // long base64 runs
];

export function redactText(input: unknown): string {
  let s = typeof input === 'string' ? input : JSON.stringify(input) ?? '';
  for (const v of literalSecrets) s = s.split(v).join('[REDACTED]');
  for (const re of PATTERNS) s = s.replace(re, (_m, keep: unknown) => (typeof keep === 'string' ? `${keep}[REDACTED]` : '[REDACTED]'));
  return s;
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
