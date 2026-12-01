/**
 * The due-reminder loop. Every poll: claim due sends (claim_due_reminder_sends, SKIP LOCKED), check each one, and
 * queue ONE outbox row with idempotency key reminder:<send id> (on conflict do nothing). It never calls the sender:
 * the outbox worker makes every send, so "sent" on a reminder_sends row means "queued". A crash between queueing and
 * marking re-claims the row after 5 minutes and re-inserts the same key, which is dropped: no duplicate message.
 */
import type { SendRow, Store } from '../db/store.js';
import type { Log } from '../log.js';
import { istDay } from '../queue/worker.js';
import { RLINES, reminderLine } from './copy.js';
import { formatIst } from './parseDates.js';

export type SchedulerCfg = { pollSeconds: number; dailyCap: number; templateName: string | null; now: () => Date };
const STALE_MS = 30 * 60_000;
const WINDOW_MS = 24 * 3600_000;
const BACKOFF_S = [60, 300];
export const MAX_SEND_ATTEMPTS = 3;

export class ReminderScheduler {
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private running: Promise<number> | null = null;
  constructor(private store: Store, private cfg: SchedulerCfg, private log: Log) {}

  start() {
    const loop = async () => {
      if (this.stopping) return;
      try {
        this.running = this.tick();
        await this.running;
      } catch (e) {
        this.log.error({ err: (e as Error).name }, 'reminder tick failed');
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

  /** One pass. Returns how many sends were queued. */
  async tick(): Promise<number> {
    const now = this.cfg.now();
    let queued = 0;
    for (const s of await this.store.claimDueSends(10, now)) {
      try {
        if (await this.handle(s, now)) queued++;
        await this.store.completeReminderIfFinished(s.reminder_id); // one-shot: done after its last send
      } catch (e) {
        const attempts = s.attempts + 1;
        const failed = attempts >= MAX_SEND_ATTEMPTS;
        await this.store.markSendResult(s.id, failed ? { state: 'failed', attempts, reason: 'queue_error' } : { state: 'pending', attempts, retry_at: new Date(now.getTime() + BACKOFF_S[attempts - 1]! * 1000).toISOString() });
        this.log.warn({ send: s.id.slice(0, 8), attempts, err: (e as Error).name }, 'reminder send could not be queued');
        if (failed) await this.audit(null, s, 'failed after 3 attempts', false, 'reminder_failed');
      }
    }
    return queued;
  }

  private async skip(s: SendRow, studentId: string | null, reason: string, warn = false) {
    await this.store.markSendResult(s.id, { state: 'skipped', reason });
    await this.audit(studentId, s, `skipped: ${reason}`, !warn, warn ? `reminder_${reason}` : null);
    if (warn) this.log.warn({ send: s.id.slice(0, 8), reason }, 'reminder skipped');
    return false;
  }

  private async handle(s: SendRow, now: Date): Promise<boolean> {
    const r = await this.store.getReminder(s.reminder_id);
    if (!r || r.status !== 'active') return this.skip(s, r?.student_id ?? null, 'inactive');
    const student = await this.store.getStudent(r.student_id);
    if (!student || student.status !== 'active') return this.skip(s, null, 'no_student');
    if (await this.store.remindersOptedOut(student.id)) return this.skip(s, student.id, 'opted_out'); // checked at queue time, after the claim
    if (now.getTime() - Date.parse(s.send_at) > STALE_MS) return this.skip(s, student.id, 'stale'); // send_at, not due_at
    const last = await this.store.lastInboundAt(student.id);
    const inWindow = !!last && now.getTime() - Date.parse(last) < WINDOW_MS;
    if (!inWindow && !this.cfg.templateName) return this.skip(s, student.id, 'window_closed', true); // never fake the window
    if (!(await this.store.bumpDailyCounter(istDay(now), 'reminder_send', student.id, this.cfg.dailyCap))) return this.skip(s, student.id, 'daily_cap');
    const due = new Date(r.due_at);
    await this.store.enqueueOutbox([
      inWindow
        ? { student_id: student.id, job_id: null, chunk_index: 0, to_phone: student.wa_phone, kind: 'text', /* the form hint belongs on tracker (form deadline) reminders only */ body: `${reminderLine(r.title, due, now)}${r.source === 'tracker' ? `\n${RLINES.nextStep}` : ''}`, idempotency_key: `reminder:${s.id}` }
        : { student_id: student.id, job_id: null, chunk_index: 0, to_phone: student.wa_phone, kind: 'template', body: RLINES.windowClosed, template_name: this.cfg.templateName, template_params: [r.title.slice(0, 60), formatIst(due)], idempotency_key: `reminder:${s.id}` },
    ]);
    await this.store.markSendResult(s.id, { state: 'sent', sent_at: now.toISOString(), reason: inWindow ? null : 'template' });
    await this.audit(student.id, s, `queued${inWindow ? '' : ' (template)'}`, true, null);
    this.log.debug({ send: s.id.slice(0, 8), title: r.title.slice(0, 60) }, 'reminder queued');
    return true;
  }

  private audit(studentId: string | null, s: SendRow, result: string, ok: boolean, code: string | null) {
    return this.store.insertAudit({ student_id: studentId, job_id: null, tool: 'reminder', level: 'system', input_summary: `reminder ${s.reminder_id.slice(0, 8)} send ${s.id.slice(0, 8)} lead ${s.lead_minutes}`, result_summary: result, ok, error_code: code });
  }
}
