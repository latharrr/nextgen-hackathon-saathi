/**
 * Fake Pomerado REST API for tests (MOCK, never pomerado.ai, never LPU Live). In-process fetch for POST /v1/logins,
 * DELETE /v1/logins/{id}, POST /v1/runs, GET /v1/jobs/{id} and POST /v1/jobs/{id}/cancel. Anything else is 404 and
 * recorded. Accounts, groups and posts are made up. Request bodies are kept (bodies[]) only so a test can prove where
 * a canary password went.
 */
export type FakePost = { sender: string; role: 'staff' | 'student'; text: string; sent_at: string };
export type FakeAccount = { password: string; expired?: boolean; groups: { id: string; code: string; title: string; posts: FakePost[] }[] };
/** challenge: runs fail with challenge_unsolved. needs_input: runs stop to ask a question (an OTP). badShape: results break the contract. */
export type RunMode = 'normal' | 'challenge' | 'needs_input' | 'badShape' | 'hang';

export const GROUPS_TOOL = `tool_${'a'.repeat(32)}`;
export const MESSAGES_TOOL = `tool_${'b'.repeat(32)}`;
export const API_KEY = 'pom_test_key_123456';

export class FakePomerado {
  accounts = new Map<string, FakeAccount>();
  logins = new Map<string, { username: string; password: string; site: string }>();
  jobs = new Map<string, { status: string; result?: unknown; error?: { code: string }; pause?: { reason: string }; login: string }>();
  calls: string[] = [];
  bodies: string[] = [];
  runLogins: string[] = []; // the login id of every run, in order (isolation checks)
  mode: RunMode = 'normal';
  private n = 0;

  constructor(public now: () => Date = () => new Date()) {}

  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace(/^\/v1/, '');
    this.calls.push(`${method} ${path}`);
    if (init?.body) this.bodies.push(String(init.body));
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const err = (status: number, code: string) => json(status, { error: { code, message: code, retryable: false } });
    if ((init?.headers as Record<string, string> | undefined)?.authorization !== `Bearer ${API_KEY}`) return err(401, 'unauthorized');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (method === 'POST' && path === '/logins') {
      if (body.site_url !== 'https://lpulive.lpu.in' || typeof body.username !== 'string' || typeof body.password !== 'string') return err(400, 'invalid_input');
      const id = `login_${++this.n}`;
      this.logins.set(id, { username: body.username, password: body.password, site: body.site_url });
      return json(201, { id, site_url: body.site_url, status: 'unverified', username_masked: `${body.username.slice(0, 2)}***` });
    }
    if (method === 'GET' && path === '/logins') return json(200, { data: [...this.logins.entries()].map(([id, l]) => ({ id, site_url: l.site, username_masked: `${l.username.slice(0, 2)}***`, status: 'verified' })) });
    const del = /^\/logins\/([^/]+)$/.exec(path);
    if (method === 'DELETE' && del) return this.logins.delete(decodeURIComponent(del[1]!)) ? json(200, { deleted: true }) : err(404, 'not_found');

    if (method === 'POST' && path === '/runs') {
      // an inline login is used only when the site has no saved login (as Pomerado documents): then the saved one wins
      const inline = body.login as { username: string; password: string } | undefined;
      const savedForSite = [...this.logins.entries()].find(([, l]) => l.site === 'https://lpulive.lpu.in');
      const login = body.login_id ? this.logins.get(String(body.login_id)) : inline ? (savedForSite?.[1] ?? inline) : undefined;
      if (!login) return err(404, 'not_found');
      this.runLogins.push(body.login_id ? String(body.login_id) : savedForSite ? `inline->${savedForSite[0]}` : 'inline');
      const id = `job_${++this.n}`;
      this.jobs.set(id, { login: String(body.login_id), ...this.execute(String(body.tool_id), (body.input ?? {}) as Record<string, unknown>, login) });
      return json(202, { id, type: 'run', status: 'queued', tool_id: body.tool_id });
    }
    const job = /^\/jobs\/([^/]+)(\/cancel)?$/.exec(path);
    if (job) {
      const j = this.jobs.get(decodeURIComponent(job[1]!));
      if (!j) return err(404, 'not_found');
      if (method === 'POST' && job[2]) {
        j.status = 'cancelled';
        return json(200, { id: job[1], status: 'cancelled' });
      }
      return json(200, { id: job[1], type: 'run', status: j.status, result: j.result, error: j.error ?? null, pause: j.pause ?? null });
    }
    return err(404, 'not_found');
  }) as typeof fetch;

  /** What the finished job will hold. */
  private execute(tool: string, input: Record<string, unknown>, login: { username: string; password: string }) {
    if (this.mode === 'hang') return { status: 'running' };
    if (this.mode === 'challenge') return { status: 'failed', error: { code: 'challenge_unsolved' } };
    if (this.mode === 'needs_input') return { status: 'needs_input' };
    const acct = this.accounts.get(login.username);
    if (!acct || acct.password !== login.password) return { status: 'failed', error: { code: 'credentials_rejected' } };
    if (acct.expired) return { status: 'succeeded', result: { status: 'unauthorized' } };
    if (this.mode === 'badShape') return { status: 'succeeded', result: { whatever: true } };
    if (tool === GROUPS_TOOL) {
      return { status: 'succeeded', result: { status: 'ok', groups: acct.groups.map((g) => ({ id: g.id, code: g.code, title: g.title, last_message_at: g.posts.map((p) => p.sent_at).sort().at(-1) ?? null })) } };
    }
    if (tool === MESSAGES_TOOL) {
      const g = acct.groups.find((x) => x.id === input.group_id);
      if (!g) return { status: 'failed', error: { code: 'invalid_input' } };
      const since = this.now().getTime() - Number(input.since_days ?? 14) * 86_400_000;
      return { status: 'succeeded', result: { status: 'ok', messages: g.posts.filter((p) => Date.parse(p.sent_at) >= since) } };
    }
    return { status: 'failed', error: { code: 'not_found' } };
  }
}

/** A made-up account: two course groups with staff and student posts relative to `now`. */
export function seedAccount(f: FakePomerado, username: string, password: string, now: Date) {
  const ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
  f.accounts.set(username, {
    password,
    groups: [
      { id: 'g-int257', code: 'INT257', title: 'INT257 Data Structures (MOCK)', posts: [
        { sender: 'Dr. Mock Teacher', role: 'staff', text: 'CA2 marks uploaded. Check https://ums.example/marks for details.', sent_at: ago(20) },
        { sender: 'Dr. Mock Teacher', role: 'staff', text: 'CA3 will be held on 10 Dec at 10 AM in room 34-301.', sent_at: ago(30) },
        { sender: 'Student One', role: 'student', text: 'Is the syllabus same?', sent_at: ago(10) },
      ] },
      { id: 'g-cse408', code: 'CSE408', title: 'CSE408 Design and Analysis (MOCK)', posts: [
        { sender: 'Prof. Mock', role: 'staff', text: 'Class cancelled tomorrow. Assignment 2 submission by next Monday 5 PM.', sent_at: ago(5) },
        { sender: 'Prof. Mock', role: 'staff', text: 'Old notice from last month.', sent_at: ago(24 * 20) },
      ] },
    ],
  });
}
