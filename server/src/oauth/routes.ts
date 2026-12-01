/**
 * /api/oauth/google/* — all OAuth logic lives here, never in /web. Registered only when Google is configured
 * (otherwise these paths 404). Query strings are never logged.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { LINES } from '../copy.js';
import { messageParts } from '../whatsapp/limits.js';
import type { Log } from '../log.js';
import { randomToken, redeemConnectToken, sha256hex } from './connectTokens.js';
import { buildAuthUrl, CALENDAR_EVENTS_OWNED, exchangeAndStore, GMAIL_COMPOSE, GMAIL_READONLY, newVerifier, type GoogleDeps } from './google.js';
import { calendarConsent } from '../calendar/copy.js';
import { issueConnectToken } from './connectTokens.js';
import { consentLine, inboxConsentLine } from '../gmail/copy.js';
import { aadFor, decrypt, encrypt } from './tokenCrypto.js';

const STATE_TTL_MS = 10 * 60_000;

export async function oauthRoutes(app: FastifyInstance, o: { google: GoogleDeps; log: Log }) {
  const { google: d, log } = o;
  const done = (reply: FastifyReply, ok: boolean) =>
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').redirect(`${d.cfg.publicBaseUrl}/connect/done?status=${ok ? 'ok' : 'fail'}`, 302);

  const notify = async (studentId: string, body: string) => {
    const s = await d.db.getStudent(studentId);
    // one link per message (the consent lines end with their link); parts keep their order by chunk_index
    if (s) await d.db.enqueueOutbox(messageParts(body).map((part, i) => ({ student_id: s.id, job_id: null, chunk_index: i, to_phone: s.wa_phone, kind: 'text' as const, body: part })));
  };

  app.get('/api/oauth/google/start', async (req, reply) => {
    const t = String((req.query as Record<string, unknown>).t ?? '');
    const studentId = await redeemConnectToken(d.db, t); // single use: a second visit fails
    if (!studentId) return done(reply, false);
    const state = randomToken();
    const verifier = newVerifier();
    await d.db.insertOAuthState(sha256hex(state), studentId, encrypt(d.cfg.key, verifier, aadFor(studentId, 'pkce')), new Date(Date.now() + STATE_TTL_MS).toISOString());
    return reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').redirect(buildAuthUrl(d, state, verifier), 302);
  });

  app.get('/api/oauth/google/callback', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const state = typeof q.state === 'string' ? q.state : '';
    const row = state ? await d.db.redeemOAuthState(sha256hex(state)) : null; // single use: a refreshed callback cannot redeem twice
    if (!row) return done(reply, false);
    // The student comes from the state row only, never from a query parameter.
    if (typeof q.error === 'string' || typeof q.code !== 'string') {
      await notify(row.student_id, LINES.googleCancelled);
      return done(reply, false);
    }
    try {
      const verifier = decrypt(d.cfg.key, row.code_verifier_enc, aadFor(row.student_id, 'pkce'));
      const r = await exchangeAndStore(d, row.student_id, q.code, verifier);
      if (!r.ok) log.warn({ reason: r.reason }, 'google connect failed');
      await notify(row.student_id, r.ok ? LINES.googleConnected : LINES.googleFailed);
      // drafts were asked for but the student unticked Gmail: say so again, with a fresh link (Sheets and Forms still work)
      if (r.ok && d.cfg.scopes.includes(GMAIL_COMPOSE) && !r.scopes.includes(GMAIL_COMPOSE)) {
        const t = await issueConnectToken(d.db, row.student_id, d.cfg.connectTtlMinutes);
        await notify(row.student_id, consentLine(`${d.cfg.publicBaseUrl}/connect?t=${t}`, !!d.cfg.gmailSend));
      }
      if (r.ok && d.cfg.scopes.includes(CALENDAR_EVENTS_OWNED) && !r.scopes.includes(CALENDAR_EVENTS_OWNED)) {
        const t = await issueConnectToken(d.db, row.student_id, d.cfg.connectTtlMinutes);
        await notify(row.student_id, calendarConsent(`${d.cfg.publicBaseUrl}/connect?t=${t}`));
      }
      // the inbox was asked for and unticked: say so with a fresh link (send, drafts, Sheets and Calendar still work)
      if (r.ok && d.cfg.scopes.includes(GMAIL_READONLY) && !r.scopes.includes(GMAIL_READONLY)) {
        const t = await issueConnectToken(d.db, row.student_id, d.cfg.connectTtlMinutes);
        await notify(row.student_id, inboxConsentLine(`${d.cfg.publicBaseUrl}/connect?t=${t}`));
      }
      return done(reply, r.ok);
    } catch (e) {
      log.error({ err: (e as Error).name }, 'google callback error');
      await notify(row.student_id, LINES.googleFailed).catch(() => {});
      return done(reply, false);
    }
  });
}
