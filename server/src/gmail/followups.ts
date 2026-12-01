/**
 * Follow-up proposals. "Auto" means proposed on time, never sent on its own: this loop only ever checks for a reply
 * (users.messages.list, ids only) and messages the STUDENT a yes/no question. It never creates a draft and never sends
 * an email; the follow-up itself goes through prepare_email_send, a send card and a Yes like any other email.
 * Reply-check results are not kept beyond the state change, and no inbox content reaches the model here.
 * Same queueing rules as Phase 5 reminders: one outbox row per proposal (idempotency key followup:<id>), free text
 * inside the 24-hour window, the approved reminder template outside it, quiet hours and opt-outs respected.
 */
import type { FollowupRow, Store } from '../db/store.js';
import type { Log } from '../log.js';
import { GMAIL_READONLY, hasScope } from '../oauth/google.js';
import { istDay } from '../queue/worker.js';
import { formatIst } from '../reminders/parseDates.js';
import { shiftForQuiet, type Quiet } from '../reminders/schedule.js';
import { listMessages, type GmailDeps } from './client.js';
import { followupProposalLine } from './copy.js';
import { decryptSend } from './send.js';

export type FollowupSchedulerCfg = { pollSeconds: number; proposalsDailyMax: number; templateName: string | null; quiet: Quiet; now: () => Date };
const WINDOW_MS = 24 * 3600_000;
const LEASE_S = 120;
const RETRY_MS = 30 * 60_000;
const HELD_MS = 30 * 86_400_000; // waiting for the student's next message (wakeHeldFollowups brings it forward)
const dateOnly = (d: Date) => formatIst(d).replace(/, \d{1,2}:\d{2} [AP]M IST$/, '');

export class FollowupScheduler {
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private running: Promise<number> | null = null;
  constructor(private store: Store, private gmail: GmailDeps | null, private cfg: FollowupSchedulerCfg, private log: Log) {}

  start() {
    const loop = async () => {
      if (this.stopping) return;
      try {
        this.running = this.tick();
        await this.running;
      } catch (e) {
        this.log.error({ err: (e as Error).name }, 'follow-up tick failed');
      }
      this.running = null;
      if (!this.stopping) this.timer = setTimeout(loop, this.cfg.pollSeconds * 1000);
    };
    this.timer = setTimeout(loop, 0);
  }
  async stop() {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => 0);
  }

  /** One pass. Returns how many proposals were queued. */
  async tick(): Promise<number> {
    const now = this.cfg.now();
    await this.store.expireFollowupProposals(now); // no answer in 48 hours: skipped
    let proposed = 0;
    for (const f of await this.store.claimDueFollowups(10, now, LEASE_S)) {
      try {
        if (await this.handle(f, now)) proposed++;
      } catch (e) {
        await this.store.rescheduleFollowup(f.id, new Date(now.getTime() + RETRY_MS).toISOString(), 'error');
        this.log.warn({ followup: f.id.slice(0, 8), err: (e as Error).name }, 'follow-up check failed; will retry');
      }
    }
    return proposed;
  }

  private async skip(f: FollowupRow, reason: string) {
    await this.store.markFollowupSkipped(f.id, reason);
    await this.audit(f, `skipped: ${reason}`, true);
    return false;
  }
  private async later(f: FollowupRow, at: Date, reason: string) {
    await this.store.rescheduleFollowup(f.id, at.toISOString(), reason);
    await this.audit(f, `waiting: ${reason}`, true);
    return false;
  }

  private async handle(f: FollowupRow, now: Date): Promise<boolean> {
    const student = await this.store.getStudent(f.student_id);
    if (!student || student.status !== 'active') return this.skip(f, 'no_student');
    if (await this.store.followupsOptedOut(student.id)) return this.skip(f, 'opted_out');
    if (await this.store.remindersOptedOut(student.id)) return this.skip(f, 'reminders_paused');
    const sent = await this.store.getEmailSend(f.email_send_id, student.id);
    if (!sent || sent.state !== 'sent') return this.skip(f, 'not_sent');
    // without gmail.readonly there is no reply check, and Saathi never guesses that nobody replied
    if (!this.gmail || !hasScope(await this.store.getOAuthTokens(student.id, 'google'), GMAIL_READONLY)) return this.skip(f, 'no_readonly');
    const shifted = shiftForQuiet(now, new Date(now.getTime() + 2 * 86_400_000), this.cfg.quiet, now);
    if (shifted && shifted.getTime() > now.getTime()) return this.later(f, shifted, 'quiet_hours');

    const last = await this.store.lastInboundAt(student.id);
    const inWindow = !!last && now.getTime() - Date.parse(last) < WINDOW_MS;
    const { to, subject } = decryptSend(this.gmail.google.cfg.key, sent);
    if (!inWindow) {
      // outside the window: never fake it. With an approved template, a nudge; either way the proposal waits for the student's next message
      if (this.cfg.templateName) {
        await this.store.enqueueOutbox([{ student_id: student.id, job_id: null, chunk_index: 0, to_phone: student.wa_phone, kind: 'template', body: 'Saathi has a reminder for you. Reply to this message to see it.', template_name: this.cfg.templateName, template_params: [`No reply yet to "${subject}"`.slice(0, 60), formatIst(now)], idempotency_key: `followup_nudge:${f.id}` }]);
      }
      return this.later(f, new Date(now.getTime() + HELD_MS), 'waiting_for_inbound');
    }

    // the reply check: ids only, never content
    const q = `from:${to} after:${Math.floor(Date.parse(sent.updated_at) / 1000)}`;
    const r = await listMessages(this.gmail, student.id, q, 1);
    if (!r.ok) return this.later(f, new Date(now.getTime() + RETRY_MS), r.scope ? 'reply_check_scope' : 'reply_check_failed');
    if (r.ids.length) {
      await this.store.markFollowupReplied(f.id);
      await this.audit(f, 'replied', true);
      return false;
    }
    if (!(await this.store.bumpDailyCounter(istDay(now), 'followup_proposal', student.id, this.cfg.proposalsDailyMax))) return this.later(f, new Date(now.getTime() + 6 * 3600_000), 'daily_cap');
    await this.store.enqueueOutbox([{ student_id: student.id, job_id: null, chunk_index: 0, to_phone: student.wa_phone, kind: 'text', body: followupProposalLine(to, subject, dateOnly(new Date(sent.updated_at))), idempotency_key: `followup:${f.id}` }]);
    await this.store.markFollowupProposed(f.id, now);
    await this.audit(f, 'proposed', true);
    return true;
  }

  private audit(f: FollowupRow, result: string, ok: boolean) {
    return this.store.insertAudit({ student_id: f.student_id, job_id: null, tool: 'followup', level: 'system', input_summary: `followup ${f.id.slice(0, 8)} send ${f.email_send_id.slice(0, 8)}`, result_summary: result, ok, error_code: null });
  }
}
