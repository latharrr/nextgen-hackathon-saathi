/**
 * The LPU Live source. Everything Saathi reads from LPU Live comes through this interface; the only implementation
 * calls Pomerado's real API (tests use a fake Pomerado server from scripts/, which never ships in the app).
 *
 * One adapter, two sign-in modes (POMERADO_LOGIN_MODE):
 *  - saved (default): the password goes to Pomerado once, as a saved login there; Saathi keeps only the login id.
 *  - inline: Saathi keeps the ID and password itself, AES-256-GCM encrypted (AAD bound to the student), and sends
 *    them with each run. Refused while the Pomerado account holds any saved LPU Live login (see hasSavedLpuLogin).
 * Per-student isolation: every call takes the student id and decrypts only that student's own row; one run per
 * student at a time. Passwords are never logged and never sent to a model.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Store } from '../db/store.js';
import { aadFor, decrypt, encrypt } from '../oauth/tokenCrypto.js';
import { deleteLogin, findLpuLoginId, hasSavedLpuLogin, runTool, saveLogin, type Fail, type PomeradoCfg, type RunAuth } from './pomerado.js';

export type LpuGroup = { id: string; code: string; title: string; lastMessageAt: string | null };
export type LpuMessage = { sender: string; role: 'staff' | 'student'; text: string; sentAt: string };
export type Read<T> = { ok: true; value: T } | { ok: false; fail: Fail | 'not_connected' };

export interface LpuLiveSource {
  /** Checks the login works (a list-groups run, about 1.5 minutes) and saves it. */
  connect(studentId: string, lpuId: string, password: string, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; fail: Fail | 'taken' }>;
  listGroups(studentId: string, signal?: AbortSignal): Promise<Read<LpuGroup[]>>;
  getGroupMessages(studentId: string, groupId: string, sinceDays: number, signal?: AbortSignal): Promise<Read<LpuMessage[]>>;
  /** The owner (OWNER_PHONE) reads with the login already saved on the owner's Pomerado account: no link, no password. */
  adoptOwner(studentId: string): Promise<boolean>;
  /** Deletes the saved login at Pomerado (if Saathi made one) and everything Saathi stored. */
  disconnect(studentId: string): Promise<{ deleted: boolean; remoteDeleted: boolean }>;
}

export type LoginMode = 'saved' | 'inline';
/** messagesTool null: the groups tool returns each group's messages itself (they are reused for 2 minutes, in memory only). */
export type PomeradoSourceCfg = { ownerPhone: string | null; ownerLoginId: string | null; pom: PomeradoCfg; mode: LoginMode; groupsTool: string; messagesTool: string | null; key: Buffer; pepper: string; now: () => Date };
type Stored = { mode: 'saved'; id: string } | { mode: 'inline'; username: string; password: string } | { mode: 'owner' };
const LOGIN_AAD = 'lpulive-login';
const EMBED_TTL_MS = 120_000;

/** Peppered hash of a normalised LPU ID: one LPU Live account links to one student; the ID itself is not stored in clear. */
export const lpuIdHash = (pepper: string, lpuId: string) => createHmac('sha256', pepper).update(`lpulive|${lpuId.trim().toUpperCase()}`).digest('hex');
export const validLpuId = (s: string) => /^[A-Za-z0-9]{4,20}$/.test(s.trim());

// ---- tolerant reading of the tools' output (the real tool's exact field names are not documented anywhere)
const str = (...v: unknown[]) => v.find((x): x is string => typeof x === 'string' && x.trim() !== '')?.trim() ?? null;
const arrayIn = (v: unknown, keys: string[]): unknown[] | null => {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') {
    for (const k of keys) {
      const x = (v as Record<string, unknown>)[k];
      if (Array.isArray(x)) return x;
      if (x && typeof x === 'object') {
        const inner = arrayIn(x, keys);
        if (inner) return inner;
      }
    }
  }
  return null;
};
/** The site sent the session to ?error=unauthorized (or the tool says so). */
export const saysUnauthorized = (v: unknown) => {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  return o?.status === 'unauthorized' || o?.error === 'unauthorized' || /error=unauthorized/.test(JSON.stringify(v ?? '').slice(0, 20_000));
};
export function parseGroups(v: unknown): (LpuGroup & { embedded: LpuMessage[] | null })[] | null {
  const list = arrayIn(v, ['groups', 'university_groups', 'data', 'items', 'result']);
  if (!list) return null;
  const out = [];
  for (const raw of list.slice(0, 200)) {
    if (!raw || typeof raw !== 'object') continue;
    const g = raw as Record<string, unknown>;
    const title = str(g.title, g.name, g.group_name, g.groupName) ?? '';
    const code = str(g.code, g.group_code, g.course_code, g.courseCode) ?? /\b[A-Z]{2,5}\d{2,4}[A-Z]?\b/.exec(title)?.[0] ?? '';
    const id = str(g.id, g.group_id, g.groupId, g.slug, typeof g.id === 'number' ? String(g.id) : null) ?? (title || code);
    if (!id) continue;
    const msgs = Array.isArray(g.messages) ? parseMessages(g.messages) : null;
    const last = str(g.last_message_at, g.lastMessageAt, g.last_message_date, g.lastMessageDate, g.date) ?? msgs?.map((m) => m.sentAt).sort().at(-1) ?? null;
    out.push({ id: id.slice(0, 120), code: code.slice(0, 40), title: title.slice(0, 200), lastMessageAt: last && Number.isFinite(Date.parse(last)) ? last : null, embedded: msgs });
  }
  return out;
}
/** Messages with a sender, a valid date and text. University groups are staff-only, so a missing role means staff. */
export function parseMessages(v: unknown): LpuMessage[] | null {
  const list = arrayIn(v, ['messages', 'data', 'items', 'result']);
  if (!list) return null;
  const out: LpuMessage[] = [];
  for (const raw of list.slice(0, 1000)) {
    if (!raw || typeof raw !== 'object') continue;
    const m = raw as Record<string, unknown>;
    const text = str(m.text, m.message, m.content, m.body);
    const at = str(m.sent_at, m.sentAt, m.date, m.timestamp, m.time, m.created_at, m.createdAt);
    if (!text || !at || !Number.isFinite(Date.parse(at))) continue;
    out.push({ sender: (str(m.sender, m.from, m.author, m.name) ?? '').slice(0, 200), role: m.role === 'student' ? 'student' : 'staff', text: text.slice(0, 20_000), sentAt: new Date(at).toISOString() });
  }
  return out;
}

export function pomeradoSource(c: PomeradoSourceCfg, db: Store): LpuLiveSource {
  const busy = new Set<string>(); // one run per student at a time (Pomerado also runs one job per login)
  const embedded = new Map<string, { at: number; groups: Map<string, LpuMessage[]> }>(); // memory only, 2 minutes
  const once = async <T>(studentId: string, f: () => Promise<Read<T>>): Promise<Read<T>> => {
    if (busy.has(studentId)) return { ok: false, fail: 'busy' };
    busy.add(studentId);
    try {
      return await f();
    } catch {
      return { ok: false, fail: 'unavailable' }; // never throws into the bot
    } finally {
      busy.delete(studentId);
    }
  };
  const seal = (studentId: string, s: Stored) => encrypt(c.key, JSON.stringify(s), aadFor(studentId, LOGIN_AAD));
  const open = (studentId: string, blob: Buffer): Stored => JSON.parse(decrypt(c.key, blob, aadFor(studentId, LOGIN_AAD))) as Stored;
  const authOf = async (studentId: string): Promise<RunAuth | null> => {
    const row = await db.getLpuConnection(studentId);
    if (!row || row.status !== 'connected') return null;
    const s = open(studentId, row.login_ref_enc);
    if (s.mode === 'owner') {
      const id = c.ownerLoginId ?? (await findLpuLoginId(c.pom));
      return id ? { loginId: id } : null;
    }
    return s.mode === 'saved' ? { loginId: s.id } : { login: { username: s.username, password: s.password } };
  };
  const run = async (tool: string, input: Record<string, unknown>, auth: RunAuth, signal?: AbortSignal) => {
    if ('login' in auth && (await hasSavedLpuLogin(c.pom, signal))) return { ok: false as const, fail: 'limit' as const, code: 'saved_login_present' };
    return runTool(c.pom, tool, input, auth, `lpu-${randomUUID()}`, signal);
  };
  const expired = async (studentId: string) => {
    await db.setLpuStatus(studentId, 'needs_reconnect');
    return { ok: false as const, fail: 'expired' as const };
  };
  const groupsWith = async (studentId: string, auth: RunAuth, signal?: AbortSignal): Promise<Read<LpuGroup[]>> => {
    const r = await run(c.groupsTool, {}, auth, signal);
    if (!r.ok) return r;
    if (saysUnauthorized(r.value)) return { ok: false, fail: 'expired' };
    const g = parseGroups(r.value);
    if (!g) return { ok: false, fail: 'bad_result' };
    if (g.some((x) => x.embedded)) embedded.set(studentId, { at: Date.now(), groups: new Map(g.map((x) => [x.id, x.embedded ?? []])) });
    return { ok: true, value: g.map(({ embedded: _e, ...x }) => x) };
  };

  return {
    async connect(studentId, lpuId, password, signal) {
      if (busy.has(studentId)) return { ok: false, fail: 'busy' };
      busy.add(studentId);
      let madeLogin: string | null = null;
      try {
        const hash = lpuIdHash(c.pepper, lpuId);
        if (await db.lpuIdTaken(hash, studentId)) return { ok: false, fail: 'taken' };
        let stored: Stored;
        if (c.mode === 'saved') {
          const saved = await saveLogin(c.pom, lpuId.trim(), password, `saathi-${hash.slice(0, 12)}`, signal);
          if (!saved.ok) return { ok: false, fail: saved.fail === 'expired' ? 'rejected' : saved.fail };
          madeLogin = saved.value;
          stored = { mode: 'saved', id: saved.value };
        } else stored = { mode: 'inline', username: lpuId.trim(), password };
        const test = await groupsWith(studentId, stored.mode === 'saved' ? { loginId: stored.id } : { login: { username: stored.username, password: stored.password } }, signal);
        if (!test.ok) return { ok: false, fail: test.fail === 'expired' ? 'rejected' : (test.fail as Fail) };
        const old = await db.getLpuConnection(studentId);
        const r = await db.saveLpuConnection(studentId, seal(studentId, stored), hash, c.now());
        if (r === 'taken') return { ok: false, fail: 'taken' };
        madeLogin = null; // kept
        // a reconnect replaces the old row: delete the old saved login at Pomerado
        if (old) {
          try {
            const prev = open(studentId, old.login_ref_enc);
            if (prev.mode === 'saved' && !(stored.mode === 'saved' && prev.id === stored.id)) await deleteLogin(c.pom, prev.id);
          } catch { /* an unreadable old row has nothing to delete remotely */ }
        }
        return { ok: true };
      } catch {
        return { ok: false, fail: 'unavailable' };
      } finally {
        if (madeLogin) await deleteLogin(c.pom, madeLogin); // a failed connect keeps nothing, here or at Pomerado
        busy.delete(studentId);
      }
    },

    listGroups: (studentId, signal) => once(studentId, async () => {
      const auth = await authOf(studentId);
      if (!auth) return { ok: false, fail: 'not_connected' };
      const r = await groupsWith(studentId, auth, signal);
      if (!r.ok && r.fail === 'expired') return expired(studentId);
      if (r.ok) await db.markLpuOk(studentId, c.now());
      return r;
    }),

    getGroupMessages: (studentId, groupId, sinceDays, signal) => once(studentId, async () => {
      const auth = await authOf(studentId);
      if (!auth) return { ok: false, fail: 'not_connected' };
      const since = c.now().getTime() - sinceDays * 86_400_000;
      const within = (ms: LpuMessage[]) => ms.filter((m) => Date.parse(m.sentAt) >= since);
      if (!c.messagesTool) {
        // one-tool mode: the groups run carried the messages; read them again only if that was over 2 minutes ago
        let e = embedded.get(studentId);
        if (!e || Date.now() - e.at > EMBED_TTL_MS) {
          const g = await groupsWith(studentId, auth, signal);
          if (!g.ok) return g.fail === 'expired' ? expired(studentId) : g;
          e = embedded.get(studentId);
        }
        const ms = e?.groups.get(groupId);
        if (ms) return { ok: true, value: within(ms) };
        // the same tool reads one course thread when given its name (the list carries no messages): newest first, one page
        const t = await run(c.groupsTool, { group_name: groupId, limit: 50 }, auth, signal);
        if (!t.ok) return t.fail === 'expired' ? expired(studentId) : t;
        if (saysUnauthorized(t.value)) return expired(studentId);
        const tm = parseMessages(t.value);
        if (!tm) return { ok: false, fail: 'bad_result' };
        await db.markLpuOk(studentId, c.now());
        return { ok: true, value: within(tm) };
      }
      const r = await run(c.messagesTool, { group_id: groupId, since_days: sinceDays }, auth, signal);
      if (!r.ok) return r.fail === 'expired' ? expired(studentId) : r;
      if (saysUnauthorized(r.value)) return expired(studentId);
      const m = parseMessages(r.value);
      if (!m) return { ok: false, fail: 'bad_result' };
      await db.markLpuOk(studentId, c.now());
      return { ok: true, value: within(m) };
    }),

    async adoptOwner(studentId) {
      if (!c.ownerPhone || (await db.getStudent(studentId))?.wa_phone !== c.ownerPhone) return false;
      const row = await db.getLpuConnection(studentId);
      if (row?.status === 'connected') return true;
      return (await db.saveLpuConnection(studentId, seal(studentId, { mode: 'owner' }), lpuIdHash(c.pepper, `owner-${studentId}`), c.now())) === 'saved';
    },

    async disconnect(studentId) {
      embedded.delete(studentId);
      const row = await db.getLpuConnection(studentId);
      if (!row) return { deleted: false, remoteDeleted: false };
      let remoteDeleted = true; // inline mode made nothing at Pomerado
      try {
        const s = open(studentId, row.login_ref_enc);
        if (s.mode === 'saved') remoteDeleted = await deleteLogin(c.pom, s.id); // owner: the login was saved by hand, Saathi leaves it
      } catch {
        remoteDeleted = false;
      }
      return { deleted: await db.deleteLpuConnection(studentId), remoteDeleted };
    },
  };
}
