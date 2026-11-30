/**
 * Live scan-only check of a real Google Form (owner-run, opt-in). Fetches and parses the form ONCE and prints the
 * schema summary and whether Saathi could submit it. It never submits: nothing here imports the submit code.
 *
 *   npm run check:form -- --live --yes-this-is-a-scan "https://docs.google.com/forms/d/e/<publicId>/viewform"
 *   add --save-fixture nimbus-live  to save the page HTML as server/test/fixtures/forms/nimbus-live.html
 */
import { writeFileSync } from 'node:fs';
import { DEFAULT_FORMS_BASE, parseFormUrl } from '../src/forms/parseUrl.js';
import { resolveShortLink, scanForm, viewformUrl, type ScanDeps } from '../src/forms/scan.js';
import { fetchPage } from '../src/research/fetchPage.js';
import { FIXTURES } from './fake-forms.js';

const argv = process.argv.slice(2);
const url = argv.find((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== '--save-fixture');
const save = argv.includes('--save-fixture') ? argv[argv.indexOf('--save-fixture') + 1] : undefined;
if (!argv.includes('--live') || !argv.includes('--yes-this-is-a-scan') || !url) {
  console.error('Refusing: this fetches a real Google Form over the internet (one GET, never a submit).\nusage: npm run check:form -- --live --yes-this-is-a-scan <form url> [--save-fixture <name>]');
  process.exit(2);
}
if (save !== undefined && !/^[a-z0-9-]{1,40}$/.test(save)) {
  console.error('--save-fixture takes a short name: lower-case letters, digits and dashes');
  process.exit(2);
}

const d: ScanDeps = { baseUrl: DEFAULT_FORMS_BASE, shortLinkBase: 'https://forms.gle', fetch: { timeoutMs: 15000, maxBytes: 2_000_000, maxRedirects: 3, maxChars: 100 }, maxQuestions: 40 };
const ref = parseFormUrl(url);
if (!ref || ref.kind === 'edit') {
  console.error(ref ? "That is the owner's edit link: use the form's Send link (…/forms/d/e/<id>/viewform or forms.gle/…)." : 'Not a Google Form link.');
  process.exit(2);
}
let publicId: string;
if (ref.kind === 'short') {
  const r = await resolveShortLink(d, ref.code);
  if (!r.ok) {
    console.error(r.error);
    process.exit(1);
  }
  publicId = r.publicId;
} else publicId = ref.publicId;

console.log(`LIVE scan (GET only) of ${viewformUrl(DEFAULT_FORMS_BASE, publicId)}`);
const s = await scanForm(d, publicId);
if (!s.ok) {
  console.log(`not readable: ${s.reason}`);
  process.exit(1);
}
console.log(`title: ${s.schema.title}\npages: ${s.schema.pages}\ncollects email: ${s.schema.collectsEmail}\nhidden fields: fbzx ${s.hidden.fbzx ? 'present' : 'MISSING'}, fvv=${s.hidden.fvv}, pageHistory=${s.hidden.pageHistory}`);
for (const q of s.schema.questions) console.log(`  entry=${q.entryId} ${q.type}${q.required ? ' required' : ''}: ${q.title}${q.options ? ` [${q.options.join(' / ')}${q.hasOther ? ' / Other' : ''}]` : ''}`);
console.log(`submittable: ${s.submittable}${s.reason ? ` (${s.reason})` : ''}`);
if (save) {
  const page = await fetchPage(viewformUrl(DEFAULT_FORMS_BASE, publicId), { ...d.fetch, keepHtml: true, allowHosts: ['docs.google.com'] });
  const file = `${FIXTURES}${save}.html`;
  writeFileSync(file, `<!-- LIVE capture of a real public Google Form (${new Date().toISOString()}), saved by npm run check:form. -->\n${page.html ?? ''}`);
  console.log(`saved ${file}`);
}
