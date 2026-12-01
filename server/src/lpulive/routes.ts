/**
 * /api/oauth/lpu-live/* (under /api/oauth/ because that is the path nginx already sends to this server).
 * Registered only when Pomerado is configured; the link flow is for students only once LPU_LIVE_ENABLED_FOR_ALL=true. No request logging anywhere in this app (logger: false), and this
 * plugin's own error handler logs the error NAME only: never a body, a query string, a cookie or a password.
 *
 * start:   the WhatsApp link's single-use token -> a fresh short-lived session token in an HttpOnly, SameSite=Strict
 *          cookie, then a redirect to /connect/lpu-live with no token in the URL (so it does not linger in history).
 * connect: the form POST. At most 3 tries per student per day; each try uses up the session token (a fresh one is set
 *          on a format error). The sign-in takes about 1.5 minutes, so it runs in the background (LpuRunner): the page
 *          says "checking" at once and the result goes to WhatsApp. Saved mode: the password goes to Pomerado once and
 *          Saathi keeps only the login id; inline mode: Saathi keeps it AES-GCM encrypted. Never logged, never sent to a
 *          model. JS strings cannot be wiped, so the raw body buffer is zeroed and only the task's closure holds it.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Store } from '../db/store.js';
import type { Log } from '../log.js';
import { istDay } from '../queue/worker.js';
import { issueConnectToken, redeemConnectToken } from '../oauth/connectTokens.js';
import { LLINES } from './copy.js';
import type { LpuRunner } from './runner.js';
import { sendText } from '../tools/lpuLive.js';
import { validLpuId, type LpuLiveSource } from './source.js';

export const ATTEMPTS_PER_DAY = 3;
const COOKIE = 'saathi_lpl';
const PATH = '/api/oauth/lpu-live';
export type LpuRoutesDeps = { db: Store; source: LpuLiveSource; runner: LpuRunner; forAll: boolean; publicBaseUrl: string; ttlMinutes: number; log: Log; now?: () => Date };

export async function lpuLiveRoutes(app: FastifyInstance, d: LpuRoutesDeps) {
  const secure = d.publicBaseUrl.startsWith('https://');
  const page = (reply: FastifyReply, e?: string) => reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').redirect(`${d.publicBaseUrl}/connect/lpu-live${e ? `?e=${e}` : ''}`, 303);
  const setSession = (reply: FastifyReply, token: string) =>
    reply.header('set-cookie', `${COOKIE}=${token}; Path=${PATH}; Max-Age=${d.ttlMinutes * 60}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
  const clearSession = (reply: FastifyReply) => reply.header('set-cookie', `${COOKIE}=; Path=${PATH}; Max-Age=0; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
  const audit = (studentId: string, result: string, ok: boolean) =>
    d.db.insertAudit({ student_id: studentId, job_id: null, tool: 'lpu_live_connect', level: 'system', input_summary: 'connect page', result_summary: result, ok, error_code: ok ? null : result }).catch(() => {});
  const allowed = async (studentId: string) => {
    const s = await d.db.getStudent(studentId);
    return d.forAll && s && s.status === 'active' ? s : null;
  };

  // form bodies are parsed here only, as a capped buffer
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'buffer', bodyLimit: 2048 }, (_req, body, done) => done(null, body));
  app.setErrorHandler((err: Error, _req, reply) => {
    d.log.warn({ route: 'lpu-live', err: err.name }, 'lpu live route error');
    return page(clearSession(reply), 'down');
  });

  app.get(`${PATH}/start`, async (req, reply) => {
    const studentId = await redeemConnectToken(d.db, String((req.query as Record<string, unknown>).t ?? ''));
    if (!studentId || !(await allowed(studentId))) return page(clearSession(reply), 'expired');
    return page(setSession(reply, await issueConnectToken(d.db, studentId, d.ttlMinutes)));
  });

  app.post(`${PATH}/connect`, async (req: FastifyRequest, reply) => {
    const origin = req.headers.origin;
    if (origin && origin !== new URL(d.publicBaseUrl).origin) return page(reply, 'expired'); // another site posting the form
    const token = /(?:^|;\s*)saathi_lpl=([A-Za-z0-9_-]{40,64})/.exec(String(req.headers.cookie ?? ''))?.[1] ?? '';
    const studentId = await redeemConnectToken(d.db, token); // single use: this try consumes it
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    let lpuId = '';
    let password = '';
    try {
      const form = new URLSearchParams(raw.toString('utf8'));
      lpuId = (form.get('lpu_id') ?? '').trim();
      password = form.get('password') ?? '';
    } finally {
      raw.fill(0);
    }
    if (!studentId) return page(clearSession(reply), 'expired');
    const student = await allowed(studentId);
    if (!student) return page(clearSession(reply), 'expired');
    if (!(await d.db.bumpDailyCounter(istDay(d.now?.()), 'lpu_connect_try', studentId, ATTEMPTS_PER_DAY))) {
      await audit(studentId, 'limit', false);
      return page(clearSession(reply), 'limit'); // no fresh token: Saathi can't be used to guess passwords
    }
    const retry = async (e: string) => page(setSession(reply, await issueConnectToken(d.db, studentId, d.ttlMinutes)), e);
    if (!validLpuId(lpuId) || !password || password.length > 128) return retry('format');

    const pw = password;
    password = '';
    const started = Date.now();
    const queued = d.runner.start(studentId, 'connect', async () => {
      const r = await d.source.connect(studentId, lpuId, pw);
      await audit(studentId, `${r.ok ? 'connected' : r.fail} ${Date.now() - started}ms`, r.ok);
      await sendText(d.db, studentId, r.ok ? LLINES.connected : r.fail === 'rejected' ? LLINES.wrongLogin : r.fail === 'taken' ? LLINES.taken : LLINES.unavailable);
    }, () => sendText(d.db, studentId, LLINES.unavailable));
    if (!queued) return retry('busy');
    await sendText(d.db, studentId, LLINES.checking);
    return clearSession(reply).header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').redirect(`${d.publicBaseUrl}/connect/done?status=checking&for=lpu-live`, 303);
  });
}
