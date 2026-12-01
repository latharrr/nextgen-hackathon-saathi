import { randomBytes } from 'node:crypto';
import { buttonId } from '../src/approvals/card.js';
import type { MemoryStore } from '../src/db/memory.js';
import { sentFolderLink } from '../src/gmail/links.js';
import { GMAIL_COMPOSE, GMAIL_READONLY, type GoogleDeps } from '../src/oauth/google.js';
import { aadFor, encrypt } from '../src/oauth/tokenCrypto.js';
import { SHEETS_SCOPE } from '../src/sheets/client.js';
import { FakeGmail } from '../scripts/fake-gmail.js';
import { FakeSheets } from '../scripts/fake-sheets.js';
import type { Provider } from '../src/agent/types.js';
import { buttonPayload, harness, post, STUDENT, textPayload, replyAfter } from './helpers.js';

const TRACKER = '1SENDtrackerMock00000000000000000000000Ab';
export const SENT = sentFolderLink('asha@example.com');
export const ALL_SCOPES = ['openid', 'https://www.googleapis.com/auth/userinfo.email', SHEETS_SCOPE, GMAIL_COMPOSE];

export async function sendSetup(o: { env?: Record<string, string>; scopes?: string[]; gmail?: FakeGmail; clock?: () => Date; provider?: Provider; reactions?: boolean } = {}) {
  const gmail = o.gmail ?? new FakeGmail();
  const sheets = new FakeSheets();
  sheets.addBook(TRACKER, 'Applications Tracker (MOCK)', {
    Tracker: [
      ['Company', 'Role', 'Status', 'Contact'],
      ['Zeta (MOCK)', 'SDE intern', 'to apply', 'recruiter@zeta.example'],
      ['Acme (MOCK)', 'Data intern', 'to apply', 'hr@acme.example'],
      ['Quark (MOCK)', 'Ops intern', 'to apply', ''],
    ],
  });
  const key = randomBytes(32);
  let refreshes = 0;
  const google = (s: MemoryStore): GoogleDeps => ({
    db: s,
    fetchImpl: (async (u: string) => {
      if (String(u).endsWith('/token')) {
        refreshes++;
        return new Response(JSON.stringify({ access_token: 'ya29.refreshed-xxxxxxxx', expires_in: 3599 }), { status: 200 });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch,
    endpoints: { auth: 'https://g.fake/auth', token: 'https://g.fake/token', revoke: 'https://g.fake/revoke' },
    cfg: { clientId: 'c', clientSecret: 's', redirectUri: 'https://x/cb', scopes: ['openid', 'email', SHEETS_SCOPE, GMAIL_COMPOSE, GMAIL_READONLY], key, publicBaseUrl: 'https://saathi.example', connectTtlMinutes: 15, gmailSend: true },
  });
  const h = await harness({
    env: { GMAIL_DRAFTS_ENABLED: 'true', GMAIL_SEND_ENABLED: 'true', REMINDER_QUIET_HOURS: 'off', ...o.env },
    google,
    clock: o.clock,
    provider: o.provider,
    reactions: o.reactions,
    extras: (_s, g) => ({
      sheets: { google: g!, baseUrl: 'https://sheets.fake', fetchImpl: ((u: string, i?: RequestInit) => sheets.fetch(u, i)) as typeof fetch, sleep: async () => {}, requestTimeoutMs: 200 },
      gmail: { google: g!, fetchImpl: gmail.fetch, timeoutMs: 300 },
    }),
  });
  await h.store.upsertOAuthTokens({
    student_id: h.student.id, provider: 'google', scopes: o.scopes ?? ALL_SCOPES,
    enc_refresh_token: encrypt(key, '1//refresh-xxxxxxxxxx', aadFor(h.student.id, 'google')), enc_access_token: encrypt(key, 'ya29.access-xxxxxxxxxx', aadFor(h.student.id, 'google')),
    access_expires_at: new Date(Date.now() + 3_600_000).toISOString(), google_sub: 'g', google_email: 'asha@example.com',
  });
  for (const [k, v] of Object.entries({ name_preferred: 'Asha Rao', branch: 'CSE', cgpa: '8.4' })) await h.store.confirmFact(h.student.id, k, v, 'test');
  await h.store.saveSheet(h.student.id, 'tracker', TRACKER, 'Applications Tracker (MOCK)');
  let n = 0;
  const say = async (text: string) => {
    const before = h.sender.sent.length;
    await post(h.http, textPayload(STUDENT, text, { id: `wamid.sd.${n++}`, ts: Math.floor(Date.now() / 1000) }));
    await h.drain();
    return replyAfter(h.sender.sent, before);
  };
  const newest = () => h.store.approvals[h.store.approvals.length - 1]!;
  const press = async (choice: 'yes' | 'no' | 'edit', a = newest()) => {
    const before = h.sender.sent.length;
    await post(h.http, buttonPayload(STUDENT, buttonId(a, choice), { id: `wamid.sdb.${n++}` }));
    await h.drain();
    return replyAfter(h.sender.sent, before).body;
  };
  /** Runs send_email for an approval directly at a given job id (a retried job, a racing worker). */
  const runYes = (jobId: number, a = newest()) =>
    h.rt.dispatcher.run({ studentId: h.student.id, signal: new AbortController().signal, origin: 'approval' }, { id: `y${jobId}`, name: 'send_email', input: { approvalId: a.id, action: 'send', target: a.canonical_payload.target, payload: a.canonical_payload.payload } }, { jobId, seq: 0 });
  const decideYes = async (a = newest()) => h.store.decideApproval(a.id, h.student.id, a.payload_hash, 'yes', `wamid.dec.${n++}`);
  return { h, gmail, key, say, press, newest, runYes, decideYes, refreshes: () => refreshes };
}

