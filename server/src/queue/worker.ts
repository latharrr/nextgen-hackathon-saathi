import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { LINES } from '../copy.js';
import type { Env } from '../env.js';
import type { Job, Store, Student } from '../db/store.js';
import type { Log } from '../log.js';
import { hashCode, hashPhone, looksLikeCode, maskPhone, normalizeCode, redactText } from '../redact.js';
import type { InboundEvent } from '../whatsapp/parse.js';
import { splitForWhatsApp } from '../whatsapp/limits.js';
import { AbortedError, PermanentError } from '../agent/types.js';
import type { TurnCtx } from '../agent/loop.js';

export const FAILURE_CHUNK = 9999;
const RETRY_DELAYS = [5, 30, 120];
export const istDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);

export type RunTurn = (ctx: TurnCtx, text: string) => Promise<{ text: string; modelUsed: string }>;
type Cfg = Pick<Env, 'LEASE_SECONDS' | 'JOB_MAX_ATTEMPTS' | 'MAX_INBOUND_AGE_MINUTES' | 'STUDENT_DAILY_TURN_CAP' | 'GLOBAL_DAILY_TURN_CAP' | 'SIGNUP_MAX_ATTEMPTS_PER_DAY' | 'SIGNUP_CODE_PEPPER' | 'PHONE_HASH_PEPPER'>;

export class Worker {
  readonly id = `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private inFlight: Promise<void> | null = null;
  private current: { job: Job; abort: AbortController } | null = null;

  constructor(private store: Store, private cfg: Cfg, private runTurn: RunTurn, private log: Log, id?: string) {
    if (id) this.id = id;
  }

  start(pollMs = 500) {
    const tick = async () => {
      if (this.stopping) return;
      try {
        while (!this.stopping && (await this.tick())) { /* drain */ }
      } catch (e) {
        this.log.error({ err: redactText((e as Error).message) }, 'worker tick failed');
      }
      if (!this.stopping) this.timer = setTimeout(tick, pollMs);
    };
    this.timer = setTimeout(tick, 0);
  }

  /** Stop claiming; wait for the in-flight job; release its lease if still running so another worker can take it. */
  async stop(waitMs = 12_000) {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    if (!this.inFlight) return;
    const timedOut = await Promise.race([this.inFlight.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), waitMs))]);
    if (timedOut && this.current) {
      this.current.abort.abort();
      await this.store.releaseLease(this.current.job.id, this.id).catch(() => {});
    }
  }

  /** Claim and process one job. Returns false when the queue had nothing claimable. */
  async tick(): Promise<boolean> {
    const job = await this.store.claimNextJob(this.id, this.cfg.LEASE_SECONDS, this.cfg.JOB_MAX_ATTEMPTS);
    if (!job) return false;
    const abort = new AbortController();
    this.current = { job, abort };
    const hb = setInterval(async () => {
      const ok = await this.store.extendLease(job.id, this.id, this.cfg.LEASE_SECONDS).catch(() => false);
      if (!ok) abort.abort();
    }, (this.cfg.LEASE_SECONDS * 1000) / 3);
    this.inFlight = this.process(job, abort.signal).finally(() => {
      clearInterval(hb);
      this.current = null;
      this.inFlight = null;
    });
    await this.inFlight;
    return true;
  }

  private async process(job: Job, signal: AbortSignal) {
    let student: Student | null = null;
    try {
      const found = await this.store.findActiveStudentByPhone(job.wa_phone);
      // This job's code already registered the student (crash after the atomic redeem): finish the signup, never run the model on the code.
      if (found && found.signup_wa_message_id === job.wa_message_id) return void (await this.completeSignup(job, found, 'registered_resumed'));
      const ev = job.payload as InboundEvent;
      if (!ev.waMessageId) return void (await this.finish(job, 'dropped', 'empty payload'));
      student = found;
      if (!student) return void (await this.handleUnregistered(job, ev));

      const studentId = student.id;
      if (ev.profileName) await this.store.setStudentNameIfNull(studentId, ev.profileName);
      await this.store.insertMessage({
        student_id: studentId, direction: 'in', wa_message_id: ev.waMessageId, kind: ev.kind === 'text' ? 'text' : ev.unsupportedType ?? 'unsupported',
        body: ev.kind === 'text' ? ev.text ?? '' : null, meta: ev.kind === 'text' ? { truncated: !!ev.truncated } : { mediaId: ev.mediaId ?? null }, at: ev.waTimestamp,
      });

      const ageMin = (Date.now() - Date.parse(ev.waTimestamp)) / 60_000;
      if (ageMin > this.cfg.MAX_INBOUND_AGE_MINUTES || ev.kind === 'ignored') return void (await this.finish(job, 'done', null));

      let reply = (await this.store.getTurnState(job.id))?.reply_text;
      if (reply === undefined) {
        const day = istDay();
        const studentOk = await this.store.bumpDailyCounter(day, 'turn', studentId, this.cfg.STUDENT_DAILY_TURN_CAP);
        const globalOk = studentOk && (await this.store.bumpDailyCounter(day, 'turn', 'global', this.cfg.GLOBAL_DAILY_TURN_CAP));
        if (!studentOk || !globalOk) {
          if (await this.store.bumpDailyCounter(day, 'cap_notice', studentId, 1)) await this.enqueue(job, studentId, [LINES.dailyCap]);
          return void (await this.finish(job, 'done', 'daily cap'));
        }
        const out = ev.kind === 'unsupported'
          ? { text: LINES.unsupported, modelUsed: 'none' } // TODO(phase-later): media handling
          : await this.runTurn({ studentId, studentName: student.name, jobId: job.id, waMessageId: ev.waMessageId, signal }, ev.text ?? '');
        if (signal.aborted) throw new AbortedError('lease lost');
        await this.store.saveTurnState(job.id, studentId, out.text, out.modelUsed);
        reply = (await this.store.getTurnState(job.id))!.reply_text;
      }
      if (signal.aborted) throw new AbortedError('lease lost');
      await this.enqueue(job, studentId, splitForWhatsApp(reply));
      await this.finish(job, 'done', null);
    } catch (e) {
      await this.fail(job, student, e as Error, signal);
    }
  }

  private async handleUnregistered(job: Job, ev: InboundEvent) {
    const hp = hashPhone(this.cfg.PHONE_HASH_PEPPER, job.wa_phone);
    const day = istDay();
    const normalized = ev.kind === 'text' ? normalizeCode(ev.text ?? '') : '';
    const isCodeAttempt = looksLikeCode(normalized);
    let outcome: string;
    let registered: Student | null = null;

    if (isCodeAttempt && !(await this.store.bumpDailyCounter(day, 'code_attempt', hp, this.cfg.SIGNUP_MAX_ATTEMPTS_PER_DAY))) {
      outcome = 'code_attempt_cap';
    } else if (
      isCodeAttempt &&
      (registered = await this.store.registerWithCode(hashCode(this.cfg.SIGNUP_CODE_PEPPER, normalized), job.wa_phone, ev.profileName ?? null, job.wa_message_id))
    ) {
      return this.completeSignup(job, registered, 'registered');
    } else if (await this.store.bumpDailyCounter(day, 'invite_notice', hp, 1)) {
      await this.store.enqueueOutbox([{ student_id: null, job_id: job.id, chunk_index: 0, to_phone: job.wa_phone, kind: 'signup', body: isCodeAttempt ? LINES.badCode : LINES.invite }]);
      outcome = isCodeAttempt ? 'bad_code_notice' : 'invite_notice';
    } else {
      outcome = isCodeAttempt ? 'bad_code_silent' : 'silent';
    }
    await this.store.scrubPayload(job.id);
    await this.signupAudit(job, outcome, null);
    await this.finish(job, 'dropped', null);
  }

  /** Every step is idempotent, so a retry after a crash just repeats it. */
  private async completeSignup(job: Job, s: Student, outcome: 'registered' | 'registered_resumed') {
    await this.store.enqueueOutbox([{ student_id: s.id, job_id: job.id, chunk_index: 0, to_phone: job.wa_phone, kind: 'signup', body: LINES.welcome }]);
    await this.store.scrubPayload(job.id);
    await this.signupAudit(job, outcome, s.id);
    await this.finish(job, 'done', null);
  }

  private signupAudit(job: Job, outcome: string, studentId: string | null) {
    const hp = hashPhone(this.cfg.PHONE_HASH_PEPPER, job.wa_phone);
    return this.store.insertAudit({ student_id: studentId, job_id: job.id, tool: 'signup', level: 'system', input_summary: `${maskPhone(job.wa_phone)} ${hp.slice(0, 12)}`, result_summary: outcome, ok: true });
  }

  private async enqueue(job: Job, studentId: string, chunks: string[]) {
    await this.store.enqueueOutbox(chunks.map((body, i) => ({ student_id: studentId, job_id: job.id, chunk_index: i, to_phone: job.wa_phone, kind: 'text' as const, body })));
  }

  private async finish(job: Job, status: 'done' | 'dropped' | 'failed' | 'queued', error: string | null, retryDelay = 0) {
    const ok = await this.store.finishJob(job.id, this.id, status, error ? redactText(error).slice(0, 500) : null, retryDelay);
    if (!ok) this.log.warn({ job: job.id }, 'finish_job refused: lease lost');
  }

  private async fail(job: Job, student: Student | null, e: Error, signal: AbortSignal) {
    if (e instanceof AbortedError || signal.aborted) {
      this.log.warn({ job: job.id }, 'job aborted (lease lost or shutdown); left for reclaim');
      return;
    }
    const permanent = e instanceof PermanentError;
    const last = permanent || job.attempts >= this.cfg.JOB_MAX_ATTEMPTS;
    this.log.error({ job: job.id, attempt: job.attempts, permanent, err: redactText(e.message) }, 'job failed');
    // Unregistered sender: never keep their text (it may be a code). A retry resumes from students.signup_wa_message_id or drops.
    if (!student) await this.store.scrubPayload(job.id).catch(() => {});
    if (!last) return void (await this.finish(job, 'queued', e.message, RETRY_DELAYS[job.attempts - 1] ?? 120).catch(() => {}));
    if (student) {
      await this.store
        .enqueueOutbox([{ student_id: student.id, job_id: job.id, chunk_index: FAILURE_CHUNK, to_phone: job.wa_phone, kind: 'text', body: LINES.failure }])
        .catch(() => {});
    }
    await this.finish(job, 'failed', e.message).catch(() => {});
  }
}
