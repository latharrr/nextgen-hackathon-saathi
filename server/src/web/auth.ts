/**
 * Web chat sign-in with Google: authorization code flow with PKCE (S256) and a single-use state, on the existing
 * OAuth client, asking only for openid email profile. Google's tokens are read once for the id_token claims and
 * dropped; nothing from the token response is stored. The browser gets one HttpOnly session cookie; the database
 * keeps only its sha256. Query strings, codes and tokens are never logged.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { WELCOME } from '../copy.js';
import type { Store } from '../db/store.js';
import type { Log } from '../log.js';
import { randomToken, sha256hex } from '../oauth/connectTokens.js';
import { challengeS256, checkIdToken, GOOGLE_ENDPOINTS, newVerifier } from '../oauth/google.js';
import { aadFor, decrypt, encrypt } from '../oauth/tokenCrypto.js';
import { istDay } from '../queue/worker.js';
import { hashPhone } from '../redact.js';
import { WEB_PREFIX } from './sender.js';

export type WebLoginCfg = {
  clientId: string; clientSecret: string; redirectUri: string; origin: string; key: Buffer; pepper: string;
  sessionTtlHours: number; newStudentsPerIpDaily: number; fetchImpl?: typeof fetch; endpoints?: typeof GOOGLE_ENDPOINTS;
};

export const SESSION_COOKIE = 'saathi_session';
const LINK_COOKIE = 'saathi_link';
const STATE_TTL_MS = 10 * 60_000;
const SCOPES = 'openid email profile';
const TOKEN = /^[A-Za-z0-9_-]{43}$/; // randomToken(): 32 bytes, base64url

export function readCookie(req: FastifyRequest, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
const setCookie = (name: string, value: string, maxAgeSec: number) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;
const hashOf = (req: FastifyRequest, name: string) => {
  const t = readCookie(req, name);
  return t && TOKEN.test(t) ? sha256hex(t) : null;
};

/** The signed-in student, from the session cookie only. */
export async function sessionStudent(store: Store, req: FastifyRequest): Promise<string | null> {
  const h = hashOf(req, SESSION_COOKIE);
  return h ? store.webSessionStudent(h) : null;
}

/** POSTs must come from the page's own origin (SameSite=Lax already keeps the cookie off cross-site POSTs). */
export const fromOrigin = (req: FastifyRequest, origin: string) => req.headers.origin === origin;

/** A web-only student's wa_phone: a peppered hash of the Google sub, so the column stays unique and holds no identifier. */
export const webOnlyAddress = (pepper: string, googleSub: string) => `${WEB_PREFIX}${hashPhone(pepper, `google:${googleSub}`).slice(0, 32)}`;

export async function webAuthRoutes(app: FastifyInstance, o: { store: Store; log: Log; cfg: WebLoginCfg }) {
  const { store, log, cfg } = o;
  const endpoints = cfg.endpoints ?? GOOGLE_ENDPOINTS;
  const go = (reply: FastifyReply, path: string) => reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').redirect(`${cfg.origin}${path}`, 302);
  const sessionCookie = async (studentId: string) => {
    const token = randomToken();
    await store.insertWebSession(sha256hex(token), studentId, new Date(Date.now() + cfg.sessionTtlHours * 3_600_000).toISOString());
    return setCookie(SESSION_COOKIE, token, cfg.sessionTtlHours * 3600);
  };
  /** A new web-only student, with the welcome on the normal outbox (so it is in the history too); null when capped. */
  const newStudent = async (ip: string, who: { sub: string; email: string; name: string | null }) => {
    if (!(await store.bumpDailyCounter(istDay(), 'web_new_student', hashPhone(cfg.pepper, `ip:${ip}`), cfg.newStudentsPerIpDaily))) return null;
    const s = await store.createStudent(webOnlyAddress(cfg.pepper, who.sub), who.name);
    await store.insertWebIdentity(who.sub, s.id, who.email);
    await store.enqueueOutbox(WELCOME.map((body, i) => ({ student_id: s.id, job_id: null, chunk_index: i, to_phone: s.wa_phone, kind: 'signup' as const, body })));
    return s.id;
  };

  app.get('/web-auth/google/start', async (_req, reply) => {
    const state = randomToken();
    const verifier = newVerifier();
    const stateHash = sha256hex(state);
    await store.insertWebLoginState(stateHash, encrypt(cfg.key, verifier, aadFor(stateHash, 'web-login-pkce')), new Date(Date.now() + STATE_TTL_MS).toISOString());
    const u = new URL(endpoints.auth);
    const p = { response_type: 'code', client_id: cfg.clientId, redirect_uri: cfg.redirectUri, scope: SCOPES, state, code_challenge: challengeS256(verifier), code_challenge_method: 'S256', prompt: 'select_account' };
    for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
    return reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').redirect(u.toString(), 302);
  });

  app.get('/web-auth/google/callback', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const stateHash = typeof q.state === 'string' && TOKEN.test(q.state) ? sha256hex(q.state) : null;
    const row = stateHash ? await store.redeemWebLoginState(stateHash) : null; // single use: a refreshed callback fails
    if (!row || !stateHash) return go(reply, '/login?error=expired');
    if (typeof q.error === 'string' || typeof q.code !== 'string') return go(reply, '/login?error=cancelled');
    let who: ReturnType<typeof checkIdToken>;
    try {
      const res = await (cfg.fetchImpl ?? fetch)(endpoints.token, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: q.code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: cfg.redirectUri, grant_type: 'authorization_code',
          code_verifier: decrypt(cfg.key, row.code_verifier_enc, aadFor(stateHash, 'web-login-pkce')),
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      const json = (await res.json().catch(() => ({}))) as { id_token?: string };
      if (res.status !== 200 || !json.id_token) {
        log.warn({ status: res.status }, 'web login: token exchange failed');
        return go(reply, '/login?error=failed');
      }
      who = checkIdToken(json.id_token, cfg.clientId); // the access token in json is dropped here, never stored
    } catch (e) {
      log.warn({ err: (e as Error).name }, 'web login: callback error');
      return go(reply, '/login?error=failed');
    }

    const known = await store.findWebIdentity(who.sub);
    if (known) return go(reply.header('set-cookie', await sessionCookie(known.student_id)), '/chat');
    // A WhatsApp student with this Google account (same sub, or the same verified email): ask, never merge silently.
    const candidate = await store.findLinkCandidate(who.sub, who.emailVerified ? who.email : null);
    if (candidate) {
      const token = randomToken();
      await store.insertWebLinkOffer(sha256hex(token), { google_sub: who.sub, email: who.email, name: who.name, candidate_student_id: candidate }, new Date(Date.now() + STATE_TTL_MS).toISOString());
      return go(reply.header('set-cookie', setCookie(LINK_COOKIE, token, STATE_TTL_MS / 1000)), '/login?link=1');
    }
    const id = await newStudent(req.ip, who);
    if (!id) return go(reply, '/login?error=limit');
    return go(reply.header('set-cookie', await sessionCookie(id)), '/chat');
  });

  // The link question: which Google email it is about (the page shows it before asking).
  app.get('/web-auth/link', async (req, reply) => {
    const h = hashOf(req, LINK_COOKIE);
    const offer = h ? await store.peekWebLinkOffer(h) : null;
    return offer ? reply.header('cache-control', 'no-store').send({ email: offer.email }) : reply.code(404).send({ error: 'no link question' });
  });

  app.post('/web-auth/link', async (req, reply) => {
    if (!fromOrigin(req, cfg.origin)) return reply.code(403).send({ error: 'forbidden' });
    const b = z.object({ link: z.boolean() }).safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'bad request' });
    const h = hashOf(req, LINK_COOKIE);
    const offer = h ? await store.redeemWebLinkOffer(h) : null; // single use
    if (!offer) return reply.code(410).send({ error: 'expired, sign in again' });
    const clear = setCookie(LINK_COOKIE, '', 0);
    let studentId: string | null;
    if (b.data.link) {
      try {
        await store.insertWebIdentity(offer.google_sub, offer.candidate_student_id, offer.email);
      } catch {
        return reply.code(409).header('set-cookie', clear).send({ error: 'already linked, sign in again' });
      }
      studentId = offer.candidate_student_id;
    } else {
      studentId = await newStudent(req.ip, { sub: offer.google_sub, email: offer.email, name: offer.name });
      if (!studentId) return reply.code(429).header('set-cookie', clear).send({ error: 'too many new accounts today' });
    }
    return reply.header('set-cookie', [clear, await sessionCookie(studentId)]).send({ ok: true });
  });

  app.post('/web-auth/logout', async (req, reply) => {
    if (!fromOrigin(req, cfg.origin)) return reply.code(403).send({ error: 'forbidden' });
    const h = hashOf(req, SESSION_COOKIE);
    if (h) await store.revokeWebSession(h);
    return reply.header('set-cookie', setCookie(SESSION_COOKIE, '', 0)).send({ ok: true });
  });
}
