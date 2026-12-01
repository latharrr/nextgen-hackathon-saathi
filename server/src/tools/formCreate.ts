/**
 * Create a new Google Form (Forms API, scope forms.body, asked for incrementally). prepare_form_create (draft) drafts
 * the card from the title and questions (class-feedback defaults when none are given); create_google_form (commit,
 * internal) runs only on the card's Yes, once: create unpublished, add the questions, then publish. The new form goes
 * into the student's form list (remember_form's table) so it can be named later. Without forms.body the student gets
 * the one-tap connect link, never an error. Saathi never changes who can respond or edit; the student does.
 */
import { z } from 'zod';
import { createForm, type FormsApiDeps, type NewQuestion } from '../forms/api.js';
import { issueConnectToken, linksPerDay } from '../oauth/connectTokens.js';
import { FORMS_BODY, hasScope } from '../oauth/google.js';
import { istDay } from '../queue/worker.js';
import type { Store } from '../db/store.js';
import { normAlias } from './sheetTools.js';
import type { Tool, ToolCtx, ToolResult } from './registry.js';

type R = ToolResult;
const fixed = (reply: string, data: unknown = null): R => ({ ok: true, data, reply, endTurn: true });
const clean = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
export const FEEDBACK_DEFAULTS: NewQuestion[] = [
  { title: "How would you rate today's class?", type: 'rating', required: true },
  { title: 'What worked well?', type: 'paragraph', required: false },
  { title: 'What was confusing?', type: 'paragraph', required: false },
  { title: 'Any suggestions?', type: 'paragraph', required: false },
];
export const FLINES = {
  off: "Creating Google Forms isn't turned on yet.",
  apiOff: "Creating Google Forms isn't available right now. Nothing was created.",
  failed: "That didn't work: Google Forms refused it. Nothing was created.",
  unsure: "I couldn't confirm the form was created. Check your Google Forms before asking again, so you don't get two.",
  cardFooter: 'This creates a new form in your Google account. You choose who can respond and who can edit, in Google Forms.',
} as const;
export const formsConsentLine = (link: string) => `I need your OK to create Google Forms for you. Google calls this access to your forms; I only create the forms you approve. Tap to allow:\n${link}`;
export const formCreatedLine = (o: { title: string; editUrl: string; responderUrl: string | null; published: boolean; alias: string | null }) =>
  [
    `Created the form '${o.title}'.`,
    `Edit it:\n${o.editUrl}`,
    o.responderUrl && o.published ? `Share this link to collect responses:\n${o.responderUrl}` : 'It is not published yet: open it and press Publish to collect responses.',
    o.alias ? `Saved in your forms as '${o.alias}'. To let me check responses later, link a response sheet in Google Forms (Responses, Link to Sheets) and send me that sheet's link.` : '',
  ].filter(Boolean).join('\n');
export const formPartialLine = (editUrl: string) => `I made the form but couldn't add the questions. Open it to finish:\n${editUrl}`;

const QuestionIn = z.object({ title: z.string().min(1).max(300), type: z.enum(['rating', 'paragraph', 'short']), required: z.boolean() }).strict();
const Payload = z.object({ title: z.string().min(1).max(120), questions: z.array(QuestionIn).min(1).max(20) }).strict();

/** A free alias for the new form: its title, then "-2", "-3"... (an existing saved form is never replaced). */
async function freeAlias(db: Store, studentId: string, title: string): Promise<string | null> {
  const base = normAlias(title).replace(/[^\p{L}\p{N} ]+/gu, '').trim().slice(0, 50) || 'form';
  for (let i = 1; i <= 9; i++) {
    const a = i === 1 ? base : `${base}-${i}`;
    if (!(await db.getFormByAlias(studentId, a))) return a;
  }
  return null;
}

export function formCreateTools(d: { enabled: boolean; api: FormsApiDeps | null }): Tool[] {
  /** The one-tap connect link for forms.body (never an error); null when today's links are used up. */
  const consent = async (ctx: ToolCtx | { db: Store; studentId: string }): Promise<string | null> => {
    const cfg = d.api!.google.cfg;
    if (!(await ctx.db.bumpDailyCounter(istDay(), 'connect_link', ctx.studentId, linksPerDay(cfg)))) return null;
    return formsConsentLine(`${cfg.publicBaseUrl}/connect?t=${await issueConnectToken(ctx.db, ctx.studentId, cfg.connectTtlMinutes)}`);
  };

  const prepare: Tool<{ title: string; questions?: { title: string; type: 'rating' | 'paragraph' | 'short' }[] }> = {
    name: 'prepare_form_create',
    description: "The student asked for a new Google Form ('make a feedback form for today's class'). Give a short title and the questions (type rating = 1 to 5, paragraph, or short). For class feedback with no questions given, leave questions out: the server uses rating 1-5, what worked, what was confusing, suggestions. Saathi shows a Yes/Edit/No card and creates it only after Yes.",
    level: 'draft',
    idempotent: true,
    input: z.object({ title: z.string().min(1).max(200), questions: z.array(z.object({ title: z.string().min(1).max(300), type: z.enum(['rating', 'paragraph', 'short']) }).strict()).max(20).optional() }).strict(),
    audit: (i, r) => ({ input: `${((i as { questions?: unknown[] })?.questions ?? []).length} questions`, result: r.ok ? String((r.data as { status?: string })?.status ?? 'ok') : String(r.error) }),
    run: async (ctx, i) => {
      if (!d.enabled) return fixed(FLINES.off, { status: 'off' });
      if (!d.api) return { ok: false, data: null, error: 'google_not_configured: Google is not set up on this server yet' };
      if (!hasScope(await ctx.db.getOAuthTokens(ctx.studentId, 'google'), FORMS_BODY)) {
        const line = await consent(ctx);
        return line ? fixed(line, { status: 'needs_consent' }) : { ok: false, data: null, error: `link limit reached for today (${linksPerDay(d.api.google.cfg)})` };
      }
      const title = clean(i.title, 120);
      const questions: NewQuestion[] = i.questions?.length
        ? i.questions.map((q, k) => ({ title: clean(q.title, 300), type: q.type, required: k === 0 && q.type === 'rating' })).filter((q) => q.title)
        : FEEDBACK_DEFAULTS;
      if (!title || !questions.length) return { ok: false, data: null, error: 'a title and at least one question are needed' };
      const a = await ctx.requestApproval({ tool: 'create_google_form', action: 'create', target: 'Google Forms', payload: { title, questions }, kind: 'action' });
      return a.ok ? { ok: true, data: { status: 'card sent; nothing created yet', ref: a.ref }, approvalId: a.approvalId } : { ok: false, data: null, error: a.error };
    },
  };

  const create: Tool<{ approvalId: string; action: 'create'; target?: string; payload: z.infer<typeof Payload> }> = {
    name: 'create_google_form',
    description: 'internal: create the approved Google Form',
    level: 'commit',
    idempotent: false,
    requestable: false, // only prepare_form_create makes this card
    timeoutMs: 45_000,
    input: z.object({ approvalId: z.string().uuid(), action: z.literal('create'), target: z.literal('Google Forms').optional(), payload: Payload }).strict(),
    describe: (r) => String((r.proof as { line?: string } | undefined)?.line ?? FLINES.unsure),
    describeFailure: (r) => {
      const line = (r.data as { line?: string } | null)?.line;
      if (line) return line;
      return r.error === 'forms_api_off' ? FLINES.apiOff : r.error === 'forms_unknown' || r.error === 'tool timeout' ? FLINES.unsure : FLINES.failed;
    },
    run: async (ctx, i): Promise<R> => {
      if (!d.enabled || !d.api) return { ok: false, data: { line: FLINES.off }, error: 'forms_off' };
      const out = await createForm(d.api, ctx.studentId, i.payload.title, i.payload.questions, ctx.signal);
      if (out.kind === 'scope') return { ok: false, data: { line: (await consent(ctx)) ?? FLINES.failed }, error: 'forms_consent' };
      if (out.kind === 'api_off') return { ok: false, data: null, error: 'forms_api_off' };
      if (out.kind === 'unknown') return { ok: false, data: null, error: 'forms_unknown' };
      if (out.kind === 'failed') return { ok: false, data: null, error: 'forms_failed' };
      if (out.kind === 'partial') return { ok: true, data: { state: 'partial' }, proof: { state: 'partial', line: formPartialLine(out.editUrl) } };
      let alias: string | null = null;
      if (out.publicId) {
        alias = await freeAlias(ctx.db, ctx.studentId, i.payload.title);
        if (alias) await ctx.db.saveForm(ctx.studentId, { alias, form_public_id: out.publicId, title: i.payload.title, response_sheet_id: null, response_sheet_name: null });
      }
      return { ok: true, data: { formId: out.formId, published: out.published }, proof: { state: 'created', formId: out.formId, line: formCreatedLine({ title: i.payload.title, editUrl: out.editUrl, responderUrl: out.responderUrl, published: out.published, alias }) } };
    },
  };
  return [prepare, create] as Tool[];
}
