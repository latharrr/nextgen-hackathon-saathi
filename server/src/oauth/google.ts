/**
 * Google OAuth 2.0 (web server flow, PKCE S256) with plain fetch. Endpoints from
 * https://developers.google.com/identity/protocols/oauth2/web-server and https://accounts.google.com/.well-known/openid-configuration
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Store } from '../db/store.js';
import { aadFor, decrypt, encrypt } from './tokenCrypto.js';

export const GOOGLE_ENDPOINTS = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
};
const ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
// Google reports the short scopes back in their long form.
const SCOPE_ALIASES: Record<string, string> = { email: 'https://www.googleapis.com/auth/userinfo.email', profile: 'https://www.googleapis.com/auth/userinfo.profile' };
const normScope = (s: string) => SCOPE_ALIASES[s] ?? s;

/** Lets Saathi create drafts and send them (drafts.send). Google's own description is "Manage drafts and send emails" (a
 * restricted scope): the allowlist in gmail/client.ts, not the scope, limits what Saathi does, and a send only ever
 * follows a card Yes. */
export const GMAIL_COMPOSE = 'https://www.googleapis.com/auth/gmail.compose';
/** Calendar: "See, create, change, and delete events on Google calendars you own" (https://developers.google.com/workspace/calendar/api/auth).
 * Accepted by events.insert, events.get and events.list. The allowlist in calendar/client.ts keeps Saathi add-only. */
export const CALENDAR_EVENTS_OWNED = 'https://www.googleapis.com/auth/calendar.events.owned';
/** Broader calendar scopes Saathi must never ask for. */
export const FORBIDDEN_CALENDAR_SCOPES = ['https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/calendar.readonly', 'https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.settings.readonly', 'https://www.googleapis.com/auth/calendar.acls'];
/** Inbox read (Phase 8, only with GMAIL_INBOX_ENABLED): "View your email messages and settings" (restricted). */
export const GMAIL_READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
/** Gmail scopes Saathi must never ask for: gmail.metadata cannot use q; send goes through compose's drafts.send. */
export const FORBIDDEN_SCOPES = ['https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.metadata', 'https://mail.google.com/'];
const IDENTITY = ['openid', 'https://www.googleapis.com/auth/userinfo.email'];
export const hasScope = (t: { scopes: string[] } | null, scope: string) => !!t && t.scopes.includes(scope);

export type GoogleCfg = { clientId: string; clientSecret: string; redirectUri: string; scopes: string[]; key: Buffer; publicBaseUrl: string; connectTtlMinutes: number; connectLinksPerDay?: number; gmailSend?: boolean };
export type GoogleDeps = { cfg: GoogleCfg; db: Store; fetchImpl?: typeof fetch; endpoints?: typeof GOOGLE_ENDPOINTS };

export const newVerifier = () => randomBytes(48).toString('base64url'); // 64 chars, within PKCE's 43-128
export const challengeS256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

export function buildAuthUrl(d: GoogleDeps, state: string, verifier: string): string {
  const u = new URL((d.endpoints ?? GOOGLE_ENDPOINTS).auth);
  const p = {
    response_type: 'code',
    client_id: d.cfg.clientId,
    redirect_uri: d.cfg.redirectUri,
    scope: d.cfg.scopes.join(' '),
    state,
    code_challenge: challengeS256(verifier),
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  };
  for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
  return u.toString();
}

type TokenResponse = { access_token?: string; expires_in?: number; refresh_token?: string; scope?: string; id_token?: string; error?: string };

async function postForm(d: GoogleDeps, url: string, body: Record<string, string>): Promise<{ status: number; json: TokenResponse }> {
  const res = await (d.fetchImpl ?? fetch)(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, json: ((await res.json().catch(() => ({}))) ?? {}) as TokenResponse };
}

/** Claims we rely on. The token came straight from Google's token endpoint over TLS, so the signature check is not repeated here. */
export function checkIdToken(idToken: string, clientId: string, nowSec = Date.now() / 1000): { sub: string; email: string; emailVerified: boolean; name: string | null } {
  const part = idToken.split('.')[1];
  if (!part) throw new Error('id_token malformed');
  const c = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { iss?: string; aud?: string; exp?: number; sub?: string; email?: string; email_verified?: boolean | string; name?: string };
  if (!c.iss || !ISSUERS.has(c.iss)) throw new Error('id_token iss');
  if (c.aud !== clientId) throw new Error('id_token aud');
  if (!c.exp || c.exp <= nowSec) throw new Error('id_token expired');
  if (!c.sub || !c.email) throw new Error('id_token missing sub/email');
  return { sub: c.sub, email: c.email, emailVerified: c.email_verified === true || c.email_verified === 'true', name: typeof c.name === 'string' ? c.name : null };
}

export type ExchangeOutcome = { ok: true; scopes: string[] } | { ok: false; reason: 'token_exchange' | 'no_refresh_token' | 'scope_missing' | 'id_token' };

/** Exchanges the code and stores the encrypted tokens for studentId (which always comes from the state row). */
export async function exchangeAndStore(d: GoogleDeps, studentId: string, code: string, verifier: string): Promise<ExchangeOutcome> {
  const { cfg } = d;
  const { status, json } = await postForm(d, (d.endpoints ?? GOOGLE_ENDPOINTS).token, {
    code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: cfg.redirectUri, grant_type: 'authorization_code', code_verifier: verifier,
  });
  if (status !== 200 || !json.access_token) return { ok: false, reason: 'token_exchange' };
  // Granular consent: the student can untick any scope. The token response's `scope` is the only truth; it is stored
  // as is (never unioned with what was asked for). Only the identity scopes are required to connect at all.
  const granted = new Set((json.scope ?? '').split(/\s+/).filter(Boolean).map(normScope));
  if (!IDENTITY.every((s) => granted.has(s))) return { ok: false, reason: 'scope_missing' };
  const previous = await d.db.getOAuthTokens(studentId, 'google');
  if (!json.refresh_token && !previous) return { ok: false, reason: 'no_refresh_token' };
  let who: { sub: string; email: string };
  try {
    who = checkIdToken(json.id_token ?? '', cfg.clientId);
  } catch {
    return { ok: false, reason: 'id_token' };
  }
  const aad = aadFor(studentId, 'google');
  await d.db.upsertOAuthTokens({
    student_id: studentId,
    provider: 'google',
    scopes: [...granted],
    // a new refresh token when Google sends one; otherwise keep the one already stored
    enc_refresh_token: json.refresh_token ? encrypt(cfg.key, json.refresh_token, aad) : previous!.enc_refresh_token,
    enc_access_token: encrypt(cfg.key, json.access_token, aad),
    access_expires_at: new Date(Date.now() + (json.expires_in ?? 3600) * 1000).toISOString(),
    google_sub: who.sub,
    google_email: who.email,
  });
  return { ok: true, scopes: [...granted] };
}

/** A valid access token for the student, refreshing when expired (or when force is set, after a 401). Server-side only. */
export async function getGoogleAccessToken(d: GoogleDeps, studentId: string, force = false): Promise<string | null> {
  const t = await d.db.getOAuthTokens(studentId, 'google');
  if (!t) return null;
  const aad = aadFor(studentId, 'google');
  if (!force && t.enc_access_token && t.access_expires_at && Date.parse(t.access_expires_at) - 60_000 > Date.now()) return decrypt(d.cfg.key, t.enc_access_token, aad);
  const { status, json } = await postForm(d, (d.endpoints ?? GOOGLE_ENDPOINTS).token, {
    grant_type: 'refresh_token', refresh_token: decrypt(d.cfg.key, t.enc_refresh_token, aad), client_id: d.cfg.clientId, client_secret: d.cfg.clientSecret,
  });
  if (status !== 200 || !json.access_token) return null;
  await d.db.updateOAuthAccess(studentId, 'google', encrypt(d.cfg.key, json.access_token, aad), new Date(Date.now() + (json.expires_in ?? 3600) * 1000).toISOString());
  return json.access_token;
}

/** Best-effort revoke, then always delete locally. */
export async function disconnectGoogle(d: GoogleDeps, studentId: string): Promise<{ deleted: boolean; revoked: boolean }> {
  const t = await d.db.getOAuthTokens(studentId, 'google');
  if (!t) return { deleted: false, revoked: false };
  let revoked = false;
  try {
    const token = decrypt(d.cfg.key, t.enc_refresh_token, aadFor(studentId, 'google'));
    revoked = (await postForm(d, (d.endpoints ?? GOOGLE_ENDPOINTS).revoke, { token })).status === 200;
  } catch {
    revoked = false;
  }
  return { deleted: await d.db.deleteOAuthTokens(studentId, 'google'), revoked };
}
