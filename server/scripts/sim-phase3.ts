/** Offline Phase 3 fixtures for the simulator: a MOCK tracker in a fake Sheets API, MOCK job pages, a fake search page. */
import { randomBytes } from 'node:crypto';
import type { Extras } from '../src/app.js';
import type { Store } from '../src/db/store.js';
import type { GoogleDeps } from '../src/oauth/google.js';
import { aadFor, encrypt } from '../src/oauth/tokenCrypto.js';
import { SHEETS_SCOPE } from '../src/sheets/client.js';
import { FakeSheets } from './fake-sheets.js';
import { startFakeWeb } from './fake-web.js';

export const DEMO_SHEET_ID = '1MOCKtrackerDemoSheet-0000000000000000AbCd';
export const DEMO_SHEET_URL = `https://docs.google.com/spreadsheets/d/${DEMO_SHEET_ID}/edit#gid=0`;

export async function startPhase3Fakes(o: { store: Store; studentId: string; google: GoogleDeps; sheetsScope: boolean; appendTimeout: boolean; searchEmpty?: boolean }) {
  const web = await startFakeWeb({ searchEmpty: o.searchEmpty });
  const sheets = new FakeSheets();
  sheets.addBook(DEMO_SHEET_ID, 'Internship Tracker (MOCK)', {
    Tracker: [
      ['Company', 'Role', 'Status', 'Link'],
      ['Zeta Systems (MOCK)', 'SDE intern', 'to apply', `${web.base}/zeta-sde-intern`],
      ['Acme (MOCK)', 'Data intern', 'applied', `http://careers.test:${web.port}/acme-careers`],
    ],
  });
  if (o.appendTimeout) sheets.appendHang = 'after-write';
  const fakeSheets = await sheets.listen();
  // A connected Google account with an unexpired access token, so nothing ever calls Google's token endpoint.
  const aad = aadFor(o.studentId, 'google');
  const key = o.google.cfg.key;
  await o.store.upsertOAuthTokens({
    student_id: o.studentId, provider: 'google',
    scopes: ['openid', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', ...(o.sheetsScope ? [SHEETS_SCOPE] : [])],
    enc_refresh_token: encrypt(key, `1//sim-${randomBytes(6).toString('hex')}`, aad), enc_access_token: encrypt(key, 'ya29.sim-access-token', aad),
    access_expires_at: new Date(Date.now() + 3_600_000).toISOString(), google_sub: 'sim', google_email: 'student@example.com',
  });
  const extras: Extras = {
    sheets: { google: o.google, baseUrl: fakeSheets.base, fetchImpl: fetch, requestTimeoutMs: o.appendTimeout ? 1500 : 8000 },
    research: {
      search: { provider: 'duckduckgo', baseUrl: web.searchBase, timeoutMs: 5000, maxResults: 8 },
      fetch: web.fetchDeps(),
      dailyCap: 20,
    },
  };
  return {
    extras, sheets, sheetsBase: fakeSheets.base, web, google: o.google,
    stop: () => {
      web.server.close();
      fakeSheets.server.closeAllConnections();
      fakeSheets.server.close();
    },
  };
}
