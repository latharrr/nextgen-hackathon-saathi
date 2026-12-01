/**
 * Pomerado REST client (https://docs.pomerado.ai, base https://api.pomerado.ai/v1, bearer key). Pomerado signs in to
 * LPU Live and handles the site's bot checks; Saathi never drives a browser and never touches a challenge itself.
 *
 * Calls used, and nothing else: POST /logins (save the student's login once, from the connect page), DELETE
 * /logins/{id} (disconnect), POST /runs with one of two read-only tools the owner built in Pomerado, GET /jobs/{id}
 * (poll) and POST /jobs/{id}/cancel (a run that stops to ask a question or runs out of time).
 * The tools' output is a contract we define (README "LPU Live"); anything else fails closed.
 * Passwords: only in the saveLogin request body. Never logged, never in an error message, never returned.
 */
import { z } from 'zod';

export const LPU_LIVE_SITE = 'https://lpulive.lpu.in';
export type PomeradoCfg = { apiKey: string; baseUrl: string; timeoutMs: number; pollMs?: number; fetch?: typeof fetch };
/** expired: the LPU Live sign-in no longer works (reconnect). challenge: a bot check or extra sign-in step stopped the run. */
export type Fail = 'expired' | 'rejected' | 'challenge' | 'busy' | 'limit' | 'unavailable' | 'config' | 'bad_result';
export type PomResult<T> = { ok: true; value: T } | { ok: false; fail: Fail; code?: string };

const EXPIRED_CODES = new Set(['credentials_rejected', 'login_needs_attention']);
const CHALLENGE_CODES = new Set(['challenge_unsolved', 'site_access_refused', 'website_sign_in_unavailable', 'two_step_recovery_failed', 'two_step_recovery_throttled']);
const BUSY_CODES = new Set(['login_in_use', 'website_rate_limited']);
/** Plan limits (the Free plan keeps one login per site): Saathi says it is not available, never retries. */
const LIMIT_CODES = new Set(['saved_login_conflict', 'site_login_exists', 'login_identity_conflict', 'account_selection_required', 'try_limit_reached', 'sign_in_limit_reached']);
const CONFIG_CODES = new Set(['unauthorized', 'forbidden', 'key_permission_missing', 'login_access_required', 'pin_required', 'login_unlock_required', 'session_refresh_required', 'reauthentication_required', 'sign_in_required']);

export function failFor(code: string | undefined, status?: number): Fail {
  if (code && EXPIRED_CODES.has(code)) return 'expired';
  if (code && CHALLENGE_CODES.has(code)) return 'challenge';
  if (code && BUSY_CODES.has(code)) return 'busy';
  if (code && LIMIT_CODES.has(code)) return 'limit';
  if ((code && CONFIG_CODES.has(code)) || status === 401 || status === 403) return 'config'; // our API key, not the student's login
  if (status === 429) return 'busy';
  return 'unavailable';
}

const ErrBody = z.object({ error: z.object({ code: z.string().max(80) }).passthrough() }).passthrough();
const Job = z
  .object({
    id: z.string().min(1).max(200),
    status: z.enum(['queued', 'running', 'needs_input', 'paused', 'succeeded', 'failed', 'cancelled']),
    result: z.unknown().optional(),
    error: z.union([z.object({ code: z.string().max(80) }).passthrough(), z.string(), z.null()]).optional(),
    pause: z.object({ reason: z.string().max(80) }).passthrough().nullable().optional(),
  })
  .passthrough();
type JobT = z.infer<typeof Job>;

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((ok, no) => {
  const t = setTimeout(ok, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); no(new Error('aborted')); }, { once: true });
});

async function call(cfg: PomeradoCfg, method: string, path: string, body: unknown, o: { idem?: string; signal?: AbortSignal } = {}): Promise<{ status: number; json: unknown }> {
  const ac = AbortSignal.timeout(Math.min(cfg.timeoutMs, 20_000));
  const signal = o.signal ? AbortSignal.any([ac, o.signal]) : ac;
  const res = await (cfg.fetch ?? fetch)(`${cfg.baseUrl.replace(/\/$/, '')}${path}`, {
    method,
    signal,
    redirect: 'error',
    headers: { authorization: `Bearer ${cfg.apiKey}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.idem ? { 'idempotency-key': o.idem } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

const errCode = (json: unknown) => {
  const e = ErrBody.safeParse(json);
  return e.success ? e.data.error.code : undefined;
};

/** Save the student's LPU Live login at Pomerado. Returns Pomerado's login id. The password leaves this process only here. */
export async function saveLogin(cfg: PomeradoCfg, username: string, password: string, label: string, signal?: AbortSignal): Promise<PomResult<string>> {
  try {
    const r = await call(cfg, 'POST', '/logins', { site_url: LPU_LIVE_SITE, label, username, password, sign_in: 'password' }, { signal });
    if (r.status !== 201 && r.status !== 202 && r.status !== 200) return { ok: false, fail: failFor(errCode(r.json), r.status), code: errCode(r.json) };
    const id = z.object({ id: z.string().min(1).max(200) }).passthrough().safeParse(r.json);
    return id.success ? { ok: true, value: id.data.id } : { ok: false, fail: 'bad_result' };
  } catch (e) {
    return { ok: false, fail: 'unavailable', code: (e as Error).name }; // the name only: an error message could carry the request
  }
}

/** Delete the saved login (erases the stored values at Pomerado). A 404 counts as deleted. */
export async function deleteLogin(cfg: PomeradoCfg, loginId: string): Promise<boolean> {
  try {
    const r = await call(cfg, 'DELETE', `/logins/${encodeURIComponent(loginId)}`, undefined);
    return (r.status >= 200 && r.status < 300) || r.status === 404;
  } catch {
    return false;
  }
}

async function cancel(cfg: PomeradoCfg, jobId: string) {
  await call(cfg, 'POST', `/jobs/${encodeURIComponent(jobId)}/cancel`, {}).catch(() => null);
}

/**
 * True when the Pomerado account holds a saved login for LPU Live. Inline logins are "used only when the site has no
 * saved login" (Pomerado docs), so inline mode refuses to run while one exists: it would read someone else's account.
 * An unreadable answer counts as "yes" (fail closed).
 */
export async function hasSavedLpuLogin(cfg: PomeradoCfg, signal?: AbortSignal): Promise<boolean> {
  try {
    const r = await call(cfg, 'GET', '/logins', undefined, { signal });
    if (r.status !== 200) return true;
    const j = r.json as Record<string, unknown> | unknown[] | null;
    const list = Array.isArray(j) ? j : j && typeof j === 'object' ? [j.data, j.logins, j.items].find(Array.isArray) : undefined;
    if (!Array.isArray(list)) return true;
    return list.some((x) => JSON.stringify(x ?? '').includes('lpulive.lpu.in'));
  } catch {
    return true;
  }
}

/** The id of the account's saved LPU Live login (the owner saved it by hand), or null. */
export async function findLpuLoginId(cfg: PomeradoCfg, signal?: AbortSignal): Promise<string | null> {
  try {
    const r = await call(cfg, 'GET', '/logins', undefined, { signal });
    if (r.status !== 200) return null;
    const j = r.json as Record<string, unknown> | unknown[] | null;
    const list = Array.isArray(j) ? j : j && typeof j === 'object' ? [j.data, j.logins, j.items].find(Array.isArray) : undefined;
    const hit = (Array.isArray(list) ? list : []).find((x) => x && typeof x === 'object' && JSON.stringify(x).includes('lpulive.lpu.in')) as Record<string, unknown> | undefined;
    return typeof hit?.id === 'string' ? hit.id : null;
  } catch {
    return null;
  }
}

/** A saved login at Pomerado (by id), or an inline username and password sent with the run (never stored there). */
export type RunAuth = { loginId: string } | { login: { username: string; password: string } };

/** Run one tool and wait for the job. A run that asks a question is cancelled, never answered. */
export async function runTool(cfg: PomeradoCfg, toolId: string, input: Record<string, unknown>, auth: RunAuth, idem: string, signal?: AbortSignal): Promise<PomResult<unknown>> {
  const deadline = Date.now() + cfg.timeoutMs;
  let job: JobT | null = null;
  try {
    const r = await call(cfg, 'POST', '/runs', { tool_id: toolId, input, ...('loginId' in auth ? { login_id: auth.loginId } : { login: auth.login }) }, { idem, signal });
    if (r.status !== 202 && r.status !== 200) return { ok: false, fail: failFor(errCode(r.json), r.status), code: errCode(r.json) };
    const j = Job.safeParse(r.json);
    if (!j.success) return { ok: false, fail: 'bad_result' };
    job = j.data;
    while (job.status === 'queued' || job.status === 'running') {
      if (Date.now() > deadline) {
        await cancel(cfg, job.id);
        return { ok: false, fail: 'busy', code: 'timeout' };
      }
      await sleep(cfg.pollMs ?? 1500, signal);
      const g = await call(cfg, 'GET', `/jobs/${encodeURIComponent(job.id)}`, undefined, { signal });
      if (g.status !== 200) return { ok: false, fail: failFor(errCode(g.json), g.status), code: errCode(g.json) };
      const n = Job.safeParse(g.json);
      if (!n.success) return { ok: false, fail: 'bad_result' };
      job = n.data;
    }
  } catch (e) {
    if (job) await cancel(cfg, job.id);
    return { ok: false, fail: 'unavailable', code: (e as Error).name };
  }
  if (job.status === 'succeeded') return { ok: true, value: job.result };
  if (job.status === 'needs_input') {
    await cancel(cfg, job.id); // e.g. LPU Live asked for an OTP: Saathi does not relay or answer sign-in questions
    return { ok: false, fail: 'challenge', code: 'needs_input' };
  }
  if (job.status === 'paused') {
    await cancel(cfg, job.id);
    const reason = job.pause?.reason;
    return { ok: false, fail: reason === 'sign_in_expired' || reason === 'credentials_rejected' ? 'expired' : 'challenge', code: reason };
  }
  const code = typeof job.error === 'string' ? job.error : job.error?.code;
  return { ok: false, fail: failFor(code), code };
}
