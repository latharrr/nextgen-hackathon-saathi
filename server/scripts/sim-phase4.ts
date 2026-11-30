/** Offline Phase 4 fixtures for the simulator: the MOCK Nimbus form on a fake Forms server, its fake response sheet, a MOCK job page. */
import type { Extras } from '../src/app.js';
import type { Store } from '../src/db/store.js';
import type { GoogleDeps } from '../src/oauth/google.js';
import { isBlockedIp } from '../src/research/fetchPage.js';
import type { FormsDeps } from '../src/tools/formTools.js';
import { FakeForms, FORM_IDS, jobPage, type PostMode } from './fake-forms.js';
import type { FakeSheets } from './fake-sheets.js';
import { DEMO_SHEET_ID } from './sim-phase3.js';

export const DEMO_FORM_ID = FORM_IDS.nimbus;
export const DEMO_RESPONSES_ID = '1MOCKnimbusResponsesSheet-00000000000000AbCd';
export const DEMO_RESPONSES_URL = `https://docs.google.com/spreadsheets/d/${DEMO_RESPONSES_ID}/edit`;

export async function startPhase4Fakes(o: { store: Store; studentId: string; google: GoogleDeps; sheets: FakeSheets; extras: Extras; direct: boolean; signin: boolean; mode: PostMode }) {
  const forms = new FakeForms();
  await forms.listen();
  forms.sheets = o.sheets;
  forms.mode = o.mode;
  o.sheets.addBook(DEMO_RESPONSES_ID, 'Nimbus responses (MOCK)', { 'Form Responses 1': [['Timestamp', 'Full name', 'Roll number', 'CGPA', '12th percentage', 'Resume link', 'Why this role?']] });
  forms.addForm(DEMO_FORM_ID, 'nimbus.html', { signin: o.signin, sheet: { book: DEMO_RESPONSES_ID, sheet: 'Form Responses 1' } });
  const formUrl = `${forms.base}/forms/d/e/${DEMO_FORM_ID}/viewform`;
  forms.pages.set('/jobs/nimbus', jobPage(formUrl));
  // Row 4 of the MOCK tracker is the Nimbus opening; its job page links to the form.
  o.sheets.grid(DEMO_SHEET_ID, 'Tracker').push(['Nimbus Labs (MOCK)', 'Product intern', 'to apply', `${forms.base}/jobs/nimbus`]);
  await o.store.saveSheet(o.studentId, 'tracker', DEMO_SHEET_ID, 'Internship Tracker (MOCK)');
  const fetch = { timeoutMs: 3000, maxBytes: 2_000_000, maxRedirects: 3, maxChars: 100, isBlocked: (ip: string) => ip !== '127.0.0.1' && isBlockedIp(ip) }; // fake forms live on loopback
  const formsDeps: FormsDeps = {
    baseUrl: forms.base, shortLinkBase: `${forms.base}/short`, fetch, maxQuestions: 40, fetchImpl: forms.fetch,
    submitTimeoutMs: 1500, verifyPollMs: 2000, pollEveryMs: 400, directSubmit: o.direct, allowlist: o.direct ? [DEMO_FORM_ID] : [], submitDailyCap: 15,
    sheets: o.extras.sheets ?? null, key: o.google.cfg.key,
  };
  const extras: Extras = { ...o.extras, forms: formsDeps, research: o.extras.research ? { ...o.extras.research, formsBase: forms.base } : undefined };

  /** The student opens the newest prefilled link and presses Submit (what they would do on their phone). */
  async function studentSubmits(replies: { body: string }[]) {
    const link = [...replies].reverse().map((r) => /https?:\/\/\S+\/viewform\?usp=pp_url\S*/.exec(r.body)?.[0]).find(Boolean);
    if (!link) throw new Error('no prefilled link in the replies yet');
    const u = new URL(link);
    const body = new URLSearchParams([...u.searchParams].filter(([k]) => k !== 'usp'));
    body.append('fvv', '1');
    await forms.fetch(`${forms.base}/forms/d/e/${DEMO_FORM_ID}/formResponse`, { method: 'POST', body: body.toString() });
  }
  return { forms, formUrl, extras, studentSubmits, changeForm: () => forms.replaceForm(DEMO_FORM_ID, 'nimbus.html', (h) => h.replace('[[6006,null,1]]', '[[6006,null,0]]')), stop: () => forms.close() };
}
