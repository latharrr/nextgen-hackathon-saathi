/**
 * Send, exactly once, never retried. Order on Yes (the card hash was checked by the guard before this runs):
 *   1. scope; 2. begin the email_sends row (one per approval) and check the daily cap; 3. create the draft from the
 *   card's reviewed set and save its id; 4. drafting -> sending (atomic), then drafts.send; 5. a message id: sent.
 * Any doubtful outcome after step 4 started is 'unknown' and is never sent again: not by a retry, not by a resumed
 * job, not by the model. Only outcomes that prove nothing left the account are 'failed_before_send'.
 * Nothing here moves 'sending' or 'unknown' back to 'drafting', and sendDraft is only called right after markSending.
 */
import type { EmailSendRow, Store } from '../db/store.js';
import { GMAIL_COMPOSE, GMAIL_READONLY, hasScope } from '../oauth/google.js';
import { aadFor, decrypt, encrypt } from '../oauth/tokenCrypto.js';
import { createDraft, getDraft, sendDraft, type GmailDeps } from './client.js';
import { followupScheduledLine, notSureLine, notSureSentLine, SLINES, sentLine } from './copy.js';
import { draftsFolderLink, sentFolderLink } from './links.js';
import { rawMessage } from './mime.js';

export type SendPayload = { to: string; toSource: string; subject: string; body: string };
export type FollowupCfg = { enabled: boolean; days: number; testMinutes?: number };
export type SendDeps = { gmail: GmailDeps; dailyMax: number; now: () => Date; followups: FollowupCfg; consent: () => Promise<string | null> };
type Ctx = { db: Store; studentId: string; jobId: number; signal: AbortSignal };
/** line: the fixed text for the student; state: the row state (for audit and tests). */
export type SendResult = { ok: boolean; line: string; state: string; row?: string; error?: string };

const IN_PROGRESS_MS = 2 * 60_000;
export const sendAad = (studentId: string, approvalId: string) => aadFor(studentId, `email_send:${approvalId}`);
export const followupDelayMs = (f: FollowupCfg) => (f.testMinutes ? f.testMinutes * 60_000 : f.days * 86_400_000);
export const followupDelayLabel = (f: FollowupCfg) => (f.testMinutes ? `${f.testMinutes} minute${f.testMinutes === 1 ? '' : 's'}` : `${f.days} day${f.days === 1 ? '' : 's'}`);
/** The original email this card follows up (payload toSource followup:<email_sends id>), or null. */
export const followupOf = (toSource: string) => /^followup:([0-9a-f-]{36})$/.exec(toSource)?.[1] ?? null;

export async function runSend(d: SendDeps, ctx: Ctx, approvalId: string, p: SendPayload, contentHash: string): Promise<SendResult> {
  const email = (await ctx.db.getOAuthTokens(ctx.studentId, 'google'))?.google_email ?? null;
  const sentLink = sentFolderLink(email);
  const audit = (row: string | null, state: string, reason: string | null, ok: boolean) =>
    ctx.db.insertAudit({ student_id: ctx.studentId, job_id: ctx.jobId, tool: 'send_email', level: 'commit', input_summary: `approval ${approvalId.slice(0, 8)}${row ? ` send ${row}` : ''}`, result_summary: `${state}${reason ? ` (${reason})` : ''}`.slice(0, 200), ok, error_code: ok ? null : `send_${state}` });
  const log = d.gmail.log;

  const tokens = await ctx.db.getOAuthTokens(ctx.studentId, 'google');
  const key = d.gmail.google.cfg.key;
  const aad = sendAad(ctx.studentId, approvalId);
  const begun = await ctx.db.beginEmailSend(ctx.studentId, {
    approval_id: approvalId, idempotency_key: `gmail_send:${approvalId}`, content_hash: contentHash, to_email_enc: encrypt(key, p.to, aad), subject_enc: encrypt(key, p.subject, aad),
  });
  const row = begun.row;
  const id8 = row.id.slice(0, 8);
  if (!begun.created) return existing(d, ctx, row, sentLink, audit);

  // scope and cap, before anything reaches Gmail (the cap counts this row: two racing cards cannot both pass)
  if (!hasScope(tokens, GMAIL_COMPOSE)) {
    await ctx.db.markFailedBeforeSend(row.id, ctx.studentId, 'scope');
    await audit(id8, 'failed_before_send', 'scope', false);
    return { ok: false, line: (await d.consent()) ?? SLINES.notSent, state: 'failed_before_send', row: id8, error: 'gmail_consent' };
  }
  if ((await ctx.db.countSendsToday(ctx.studentId, d.now())) > d.dailyMax) {
    await ctx.db.markFailedBeforeSend(row.id, ctx.studentId, 'daily_cap');
    await audit(id8, 'failed_before_send', 'daily_cap', false);
    return { ok: false, line: SLINES.sendCap, state: 'failed_before_send', row: id8, error: 'send_cap' };
  }

  // 3. the draft, from the reviewed set; its id is saved before the send call
  const draft = await createDraft(d.gmail, ctx.studentId, rawMessage(p), ctx.signal);
  if (draft.kind !== 'created') {
    await ctx.db.markFailedBeforeSend(row.id, ctx.studentId, `draft_${draft.kind}`);
    await audit(id8, 'failed_before_send', `draft ${draft.kind}`, false);
    if (draft.kind === 'scope') return { ok: false, line: (await d.consent()) ?? SLINES.notSent, state: 'failed_before_send', row: id8, error: 'gmail_consent' };
    // an unconfirmed draft may sit in Drafts, but nothing was sent
    if (draft.kind === 'unknown') return { ok: false, line: `${SLINES.draftStepFailed} ${notSureLine(draftsFolderLink(email))}`, state: 'failed_before_send', row: id8, error: 'draft_unknown' };
    return { ok: false, line: SLINES.draftStepFailed, state: 'failed_before_send', row: id8, error: 'draft_failed' };
  }
  await ctx.db.setSendDraftId(row.id, ctx.studentId, draft.draftId);

  // 4. the only path to sendDraft: this row moved drafting -> sending just now
  if (!(await ctx.db.markSending(row.id, ctx.studentId))) {
    await audit(id8, 'unknown', 'not drafting at send time', false);
    return { ok: false, line: notSureSentLine(sentLink), state: 'unknown', row: id8, error: 'send_unknown' };
  }
  const out = await sendDraft(d.gmail, ctx.studentId, draft.draftId, ctx.signal);
  if (out.kind === 'sent') {
    await ctx.db.markSent(row.id, ctx.studentId, out.messageId);
    await audit(id8, 'sent', null, true);
    log?.debug({ send: id8, to: maskAddress(p.to), subject: p.subject.slice(0, 40) }, 'gmail sent');
    let line = sentLine(p.to, p.subject, sentLink);
    // follow-ups: only when the reply check is possible (readonly), never for a follow-up email itself
    if (d.followups.enabled && !followupOf(p.toSource) && hasScope(tokens, GMAIL_READONLY)) {
      await ctx.db.scheduleFollowup(ctx.studentId, row.id, new Date(d.now().getTime() + followupDelayMs(d.followups)).toISOString());
      line = `${line}\n${followupScheduledLine(followupDelayLabel(d.followups))}`;
    }
    return { ok: true, line, state: 'sent', row: id8 };
  }
  if (out.kind === 'unknown') {
    await ctx.db.markUnknown(row.id, ctx.studentId, out.reason);
    await audit(id8, 'unknown', out.reason, false);
    return { ok: false, line: await unknownLine(d, ctx, draft.draftId, sentLink), state: 'unknown', row: id8, error: 'send_unknown' };
  }
  await ctx.db.markFailedBeforeSend(row.id, ctx.studentId, out.kind === 'scope' ? 'scope' : out.reason);
  await audit(id8, 'failed_before_send', out.kind === 'scope' ? 'scope' : out.reason, false);
  if (out.kind === 'scope') return { ok: false, line: (await d.consent()) ?? SLINES.notSent, state: 'failed_before_send', row: id8, error: 'gmail_consent' };
  return { ok: false, line: out.reason === 'google_auth' ? SLINES.reauth : SLINES.notSent, state: 'failed_before_send', row: id8, error: 'send_not_sent' };
}

/** A row from an earlier attempt (a second tap, a retried job, a racing worker). Never calls sendDraft. */
async function existing(_d: SendDeps, ctx: Ctx, row: EmailSendRow, sentLink: string, audit: (r: string, s: string, why: string | null, ok: boolean) => Promise<void>): Promise<SendResult> {
  const id8 = row.id.slice(0, 8);
  if (row.state === 'sent') return { ok: true, line: SLINES.already, state: 'sent', row: id8 };
  if (row.state === 'sending' || row.state === 'unknown') {
    if (row.state === 'sending') {
      await ctx.db.markUnknown(row.id, ctx.studentId, 'resumed after a crash mid-send'); // the process died with the request possibly written
      await audit(id8, 'unknown', 'resumed in sending', false);
    }
    return { ok: false, line: notSureSentLine(sentLink), state: 'unknown', row: id8, error: 'send_unknown' };
  }
  if (row.state === 'drafting' && Date.now() - Date.parse(row.updated_at) < IN_PROGRESS_MS) return { ok: false, line: SLINES.inProgress, state: 'drafting', row: id8, error: 'send_in_progress' };
  if (row.state === 'drafting') {
    await ctx.db.markFailedBeforeSend(row.id, ctx.studentId, 'stale drafting'); // sendDraft was never called for this row
    await audit(id8, 'failed_before_send', 'stale drafting', false);
  }
  return { ok: false, line: SLINES.notSent, state: 'failed_before_send', row: id8, error: 'send_not_sent' };
}

/** Optional read-only evidence: a sent draft disappears from Drafts. It never upgrades the row to 'sent'. */
async function unknownLine(d: SendDeps, ctx: Ctx, draftId: string, sentLink: string) {
  const base = notSureSentLine(sentLink);
  if (!d.gmail.inbox) return base;
  const back = await getDraft(d.gmail, ctx.studentId, draftId).catch(() => ({ ok: false as const }));
  return !back.ok && 'notFound' in back && back.notFound ? `${base}\n${SLINES.looksSent}` : base;
}

/** a***@domain, for debug logs only. */
export const maskAddress = (a: string) => a.replace(/^(.)[^@]*@/, '$1***@');
export const decryptSend = (key: Buffer, row: EmailSendRow) => ({ to: decrypt(key, row.to_email_enc, sendAad(row.student_id, row.approval_id)), subject: decrypt(key, row.subject_enc, sendAad(row.student_id, row.approval_id)) });
