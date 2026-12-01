/**
 * Opt-in alerts for new LPU Live staff posts (LPU_LIVE_ALERTS_ENABLED, off by default). Only students who said "alert
 * me for new notices", at most one check per student every LPU_LIVE_ALERT_POLL_MINUTES (min 30), a few students per
 * tick, never in quiet hours, and a daily cap per student. Same proactive path as Phase 5 reminders: free text inside
 * the 24-hour window, the approved template outside it, the reminder opt-out respected. The alert carries only a count
 * and course codes; what is stored is the newest post's time and a hash, never message text.
 */
import type { LpuConnection, Store } from '../db/store.js';
import type { Log } from '../log.js';
import { istDay } from '../queue/worker.js';
import { formatIst } from '../reminders/parseDates.js';
import { isQuiet, type Quiet } from '../reminders/schedule.js';
import { alertLine, LLINES } from './copy.js';
import { activeGroups, noticeHash, staffNotices } from './notices.js';
import type { LpuLiveSource } from './source.js';

export type LpuAlertCfg = {
  pollSeconds: number; intervalMinutes: number; perTick: number; dailyMax: number; quiet: Quiet; templateName: string | null;
  link: { publicBaseUrl: string; ttlMinutes: number }; now: () => Date;
};
const WINDOW_MS = 24 * 3600_000;
const FIRST_LOOK_MS = 86_400_000; // no marker yet: only the last day counts as new

export class LpuAlertScheduler {
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private running: Promise<number> | null = null;
  constructor(private store: Store, private source: LpuLiveSource, private cfg: LpuAlertCfg, private log: Log) {}

  start() {
    const loop = async () => {
      if (this.stopping) return;
      try {
        this.running = this.tick();
        await this.running;
      } catch (e) {
        this.log.error({ err: (e as Error).name }, 'lpu live alert tick failed');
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

  /** One pass. Returns how many alerts were queued. Quiet hours: nothing is read at all. */
  async tick(): Promise<number> {
    const now = this.cfg.now();
    if (isQuiet(now, this.cfg.quiet)) return 0;
    let sent = 0;
    for (const c of await this.store.claimLpuAlertChecks(now, this.cfg.intervalMinutes, this.cfg.perTick)) {
      try {
        if (await this.check(c, now)) sent++;
      } catch (e) {
        await this.audit(c.student_id, `error ${(e as Error).name}`, false);
      }
    }
    return sent;
  }

  private async check(c: LpuConnection, now: Date): Promise<boolean> {
    const student = await this.store.getStudent(c.student_id);
    if (!student || student.status !== 'active') return false;
    if (await this.store.remindersOptedOut(student.id)) return this.audit(student.id, 'skipped opted_out', true);
    const inWindow = await this.inWindow(student.id, now);
    const since = c.last_seen_at ? new Date(c.last_seen_at) : new Date(now.getTime() - FIRST_LOOK_MS);
    const days = Math.min(7, Math.max(1, Math.ceil((now.getTime() - since.getTime()) / 86_400_000)));

    const groups = await this.source.listGroups(student.id);
    const byGroup = [];
    let fail = groups.ok ? null : groups.fail;
    if (groups.ok) {
      for (const g of activeGroups(groups.value, now, days, 4)) {
        const m = await this.source.getGroupMessages(student.id, g.id, days);
        if (!m.ok) {
          fail = m.fail;
          break;
        }
        byGroup.push({ group: g, messages: m.value });
      }
    }
    if (fail === 'expired') {
      // the source marked the row needs_reconnect, so this is said once: the claim only picks connected rows
      await this.send(student, inWindow, LLINES.unavailable, `lpu_expired:${student.id}:${istDay(now)}`, 'LPU Live is not available right now', now);
      return this.audit(student.id, 'expired', true);
    }
    if (fail) return this.audit(student.id, `read_failed ${fail}`, false);

    const fresh = staffNotices(byGroup, since).filter((n) => !c.last_seen_hash || noticeHash(n) !== c.last_seen_hash);
    if (!fresh.length) return this.audit(student.id, 'no_new', true);
    if (!(await this.store.bumpDailyCounter(istDay(now), 'lpu_alert', student.id, this.cfg.dailyMax))) return this.audit(student.id, 'daily_cap', true);
    const courses = [...new Set(fresh.map((n) => n.course))];
    const newest = fresh[0]!;
    const hash = noticeHash(newest);
    const queued = await this.send(student, inWindow, alertLine(fresh.length, courses), `lpu_alert:${student.id}:${hash.slice(0, 16)}`, `${fresh.length} new LPU Live post${fresh.length === 1 ? '' : 's'}`, now);
    if (!queued) return this.audit(student.id, 'held outside window (no template)', true); // the marker stays, so they are told later
    await this.store.setLpuSeen(student.id, newest.at.toISOString(), hash);
    await this.audit(student.id, `alerted ${fresh.length}`, true);
    return true;
  }

  private async inWindow(studentId: string, now: Date) {
    const last = await this.store.lastInboundAt(studentId);
    return !!last && now.getTime() - Date.parse(last) < WINDOW_MS;
  }

  /** Inside the window: the line. Outside: the approved template, or nothing (never a free-text message outside it). */
  private async send(student: { id: string; wa_phone: string }, inWindow: boolean, body: string, key: string, short: string, now: Date): Promise<boolean> {
    if (inWindow) {
      await this.store.enqueueOutbox([{ student_id: student.id, job_id: null, chunk_index: 0, to_phone: student.wa_phone, kind: 'text', body, idempotency_key: key }]);
      return true;
    }
    if (!this.cfg.templateName) return false;
    await this.store.enqueueOutbox([{ student_id: student.id, job_id: null, chunk_index: 0, to_phone: student.wa_phone, kind: 'template', body: 'Saathi has a reminder for you. Reply to this message to see it.', template_name: this.cfg.templateName, template_params: [short.slice(0, 60), formatIst(now)], idempotency_key: key }]);
    return true;
  }

  private async audit(studentId: string, result: string, ok: boolean) {
    await this.store.insertAudit({ student_id: studentId, job_id: null, tool: 'lpu_live_alert', level: 'system', input_summary: 'alert check', result_summary: result, ok, error_code: ok ? null : result.split(' ')[0]! });
    return false;
  }
}
