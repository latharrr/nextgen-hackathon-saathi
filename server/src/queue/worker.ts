import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { ALREADY_DONE, HOLDING, holdingLine, LINES, undoCardLine, WELCOME } from '../copy.js';
import { cancelledLine } from '../reminders/copy.js';
import type { Env } from '../env.js';
import type { Job, Store, Student } from '../db/store.js';
import type { Log } from '../log.js';
import { hashCode, hashPhone, looksLikeCode, maskPhone, normalizeCode, redactText } from '../redact.js';
import type { InboundEvent } from '../whatsapp/parse.js';
import { messageParts } from '../whatsapp/limits.js';
import { AbortedError, PermanentError } from '../agent/types.js';
import type { EditContext, TurnCtx, TurnOut } from '../agent/loop.js';
import { cardRefLine, renderCard } from '../approvals/card.js';
import { parseButtonId, typedDecision } from '../approvals/inbound.js';
import type { Decision } from '../db/store.js';
import { DEFAULT_IMAGE_QUESTION, type TurnImage } from '../vision/describeImage.js';
import { MEDIA_LINES, voiceHeard } from '../media/copy.js';
import { PROPOSAL_PREFIX, SLINES } from '../gmail/copy.js';
import type { VoiceOut } from '../voice/transcribe.js';

export const FAILURE_CHUNK = 9999;
/** Holding lines go before the reply (chunk 0): the sender sends a job's lower chunks first, and (job, chunk) is unique, so a retry never sends one twice. */
export const HOLD_CHUNK = -2;
export const SLOW_CHUNK = -1;
const UNDO = /^\s*(?:undo|cancel|cancel that|never ?mind)[.!]?\s*$/i;
const UNDO_WINDOW_MS = 10 * 60_000;
const NO_FOLLOWUP = /^\s*no follow-?up[.!]?\s*$/i;
const STOP_FOLLOWUPS = /^\s*(?:stop|no more) follow-?ups[.!]?\s*$/i;
const YES_NO = /^\s*(yes|no)[.!]?\s*$/i;
/** "ok" / "thanks" with nothing waiting for an answer: a 👍 reaction and no text. */
const ACK = /^\s*(?:ok|okay|thanks|thank you|ty|👍)[.!]*\s*$/i;
/** Casual chat: at most one emoji, from this fixed table (first match wins), never chosen by the model. */
export const CASUAL_EMOJI: [RegExp, string][] = [
  [/\b(?:haha+|lol|lmao)\b|😂|🤣/i, '😄'],
  [/\b(?:love (?:it|this|you)|you'?re the best|awesome|amazing)\b|❤️/i, '❤️'],
  [/^\s*(?:hi|hey|hello|yo|namaste)\b/i, '🙌'],
  [/\b(?:please|pls|plz)\b/i, '🙏'],
  [/\b(?:cool|nice|great|perfect)\b/i, '👍'],
];
export const casualEmoji = (text: string) => CASUAL_EMOJI.find(([re]) => re.test(text))?.[1] ?? null;
const RETRY_DELAYS = [5, 30, 120];
export const istDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);

export const CARD_CHUNK_BASE = 100; // outbox chunk_index for cards: text chunks are 0-3, the failure line 9999
export type RunTurn = (ctx: TurnCtx, text: string) => Promise<TurnOut>;
export type Decide = (p: { studentId: string; jobId: number; approvalId: string; hash12: string | null; choice: Decision; waMessageId: string; signal: AbortSignal }) => Promise<string>;
/** image: null/absent = IMAGE_ENABLED off. Loads one image for this turn (cap, download, type checks); bytes stay in memory. */
export type LoadImage = (p: { studentId: string; mediaId: string | undefined; mime: string | undefined; signal: AbortSignal }) => Promise<{ ok: true; image: TurnImage } | { ok: false; text: string }>;
/** voice: null/absent = VOICE_ENABLED off. */
export type VoiceDeps = {
  load(p: { studentId: string; mediaId: string | undefined; mime: string | undefined; signal: AbortSignal }): Promise<VoiceOut>;
  hold(studentId: string, text: string, language: string | null): Promise<void>;
  /** Consumes any pending transcript; returns it only for a fresh yes answering the confirm line. */
  confirm(studentId: string, typed: string, lastOut: string | null): Promise<string | null>;
};
/** react: null/absent = reactions off (mock mode and tests unless a test turns them on). Best effort only. */
export type WorkerDeps = { runTurn: RunTurn; decide: Decide; typing?: (waMessageId: string) => Promise<{ ok: boolean; code?: string }>; image?: LoadImage | null; voice?: VoiceDeps | null; followups?: boolean; react?: ((to: string, waMessageId: string, emoji: string) => Promise<{ ok: boolean; code?: string }>) | null; holding?: { afterMs: number; slowMs: number } | null };
type Cfg = Pick<Env, 'LEASE_SECONDS' | 'JOB_MAX_ATTEMPTS' | 'MAX_INBOUND_AGE_MINUTES' | 'STUDENT_DAILY_TURN_CAP' | 'GLOBAL_DAILY_TURN_CAP' | 'SIGNUP_MAX_ATTEMPTS_PER_DAY' | 'SIGNUP_CODE_REQUIRED' | 'SIGNUP_OPEN_MAX_PER_DAY' | 'SIGNUP_CODE_PEPPER' | 'PHONE_HASH_PEPPER'>;

export class Worker {
  readonly id = `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;
  private inFlight: Promise<void> | null = null;
  private current: { job: Job; abort: AbortController } | null = null;

  constructor(private store: Store, private cfg: Cfg, private deps: WorkerDeps, private log: Log, id?: string) {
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
      // A yes right after "Reply yes to use this" runs the held transcript as the student's own text; any other message
      // expires it. The stored message body becomes the transcript, so a retried job sees it again (the pending row is gone).
      let fromTranscript: string | null = null;
      if (ev.kind === 'text' && this.deps.voice) {
        const stored = await this.store.messageText(studentId, ev.waMessageId);
        if (stored !== null && stored !== (ev.text ?? '')) fromTranscript = stored;
        else if (stored === null) {
          const lastOut = (await this.store.recentMessages(studentId, ev.waMessageId, 6)).filter((m) => m.direction === 'out').at(-1)?.body ?? null;
          fromTranscript = await this.deps.voice.confirm(studentId, ev.text ?? '', lastOut);
        }
      }
      await this.store.insertMessage({
        student_id: studentId, direction: 'in', wa_message_id: ev.waMessageId, kind: ev.kind === 'text' || ev.kind === 'button' || ev.kind === 'image' || ev.kind === 'audio' ? ev.kind : ev.unsupportedType ?? 'unsupported',
        // history keeps a placeholder for an image (never bytes) plus the student's caption
        body: ev.kind === 'text' ? fromTranscript ?? ev.text ?? '' : ev.kind === 'image' ? `[image sent, ${ev.mime ?? 'unknown type'}]${ev.text ? ` ${ev.text}` : ''}` : null,
        meta: ev.kind === 'text' ? { truncated: !!ev.truncated, ...(fromTranscript ? { fromVoice: true } : {}) } : ev.kind === 'button' ? { title: ev.buttonTitle ?? null, context: ev.contextId ?? null } : ev.kind === 'image' || ev.kind === 'audio' ? { mime: ev.mime ?? null } : { mediaId: ev.mediaId ?? null },
        at: ev.waTimestamp,
      });

      // a follow-up proposal held for the student's next message (outside the 24-hour window) is due now
      if (this.deps.followups) await this.store.wakeHeldFollowups(studentId, new Date());
      const ageMin = (Date.now() - Date.parse(ev.waTimestamp)) / 60_000;
      if (ageMin > this.cfg.MAX_INBOUND_AGE_MINUTES || ev.kind === 'ignored') return void (await this.finish(job, 'done', null));

      let state = await this.store.getTurnState(job.id); // a reply already generated is reused: never re-decide or re-run the model
      if (!state) {
        const out = await this.respond(job, student, ev, signal, fromTranscript);
        if (!out) return; // daily cap: job already finished
        if (signal.aborted) throw new AbortedError('lease lost');
        if (out.historyText !== undefined) {
          // inbox content: queue the real text now (rows marked with the placeholder for history), then keep only the
          // placeholder as the saved reply. A retry before the save re-reads the inbox; its rows collide and are dropped.
          await this.store.enqueueOutbox(messageParts(out.text).map((body, i) => ({ student_id: studentId, job_id: job.id, chunk_index: i, to_phone: job.wa_phone, kind: 'text' as const, body, template_params: { historyBody: i === 0 ? out.historyText! : '' } })));
        }
        await this.store.saveTurnState(job.id, studentId, out.historyText ?? out.text, out.modelUsed, out.cards);
        state = (await this.store.getTurnState(job.id))!;
      }
      if (signal.aborted) throw new AbortedError('lease lost');
      if (state.reply_text) await this.enqueue(job, studentId, messageParts(state.reply_text));
      await this.enqueueCards(job, studentId, state.card_approval_ids ?? []);
      await this.finish(job, 'done', null);
    } catch (e) {
      await this.fail(job, student, e as Error, signal);
    }
  }

  /**
   * Order for a registered student: button press -> live edit capture -> typed yes/edit/no -> model.
   * The first three are deterministic and never call the model.
   */
  /**
   * Fire and forget, once per job: never awaited by the turn, never retried, never fails the job.
   * https://developers.facebook.com/docs/whatsapp/cloud-api/typing-indicators
   */
  private typing(job: Job, waMessageId: string) {
    const send = this.deps.typing;
    if (!send) return;
    void (async () => {
      if (!(await this.store.markTypingSent(job.id))) return;
      const r = await send(waMessageId);
      if (!r.ok) this.log.warn({ job: job.id, code: r.code }, 'read receipt / typing indicator failed');
    })().catch((e: Error) => this.log.warn({ job: job.id, code: e.name }, 'read receipt / typing indicator failed'));
  }

  private async respond(job: Job, student: Student, ev: InboundEvent, signal: AbortSignal, fromTranscript: string | null = null): Promise<TurnOut | null> {
    const fixed = (text: string): TurnOut => ({ text, modelUsed: 'none', cards: [] });
    const press = (approvalId: string, hash12: string | null, choice: Decision) => {
      this.typing(job, ev.waMessageId);
      return this.deps.decide({ studentId: student.id, jobId: job.id, approvalId, hash12, choice, waMessageId: ev.waMessageId, signal }).then(fixed);
    };

    if (ev.kind === 'button') {
      this.typing(job, ev.waMessageId);
      const b = parseButtonId(ev.buttonId ?? '');
      return b ? press(b.approvalId, b.hash12, b.choice) : fixed(LINES.alreadyHandled);
    }

    // follow-ups (deterministic, no model): "no follow-up", "stop follow-ups", and yes / no right after a proposal
    let followupYes = false;
    if (ev.kind === 'text' && !fromTranscript && this.deps.followups) {
      const text = ev.text ?? '';
      if (STOP_FOLLOWUPS.test(text)) {
        this.typing(job, ev.waMessageId);
        await this.store.setFollowupsOptedOut(student.id, true);
        await this.store.skipOpenFollowups(student.id, 'stopped_by_student');
        return fixed(SLINES.followupsStopped);
      }
      if (NO_FOLLOWUP.test(text)) {
        this.typing(job, ev.waMessageId);
        const open = await this.store.latestFollowup(student.id, ['scheduled', 'checking', 'proposed']);
        if (!open) return fixed(SLINES.noFollowupOpen);
        await this.store.markFollowupSkipped(open.id, 'student_said_no_follow_up');
        return fixed(SLINES.followupSkipped);
      }
      const yn = YES_NO.exec(text);
      if (yn) {
        // the same rule as the voice yes: only when Saathi's last message was that proposal
        const lastOut = (await this.store.recentMessages(student.id, ev.waMessageId, 6)).filter((m) => m.direction === 'out').at(-1)?.body ?? null;
        const proposed = lastOut?.startsWith(PROPOSAL_PREFIX) ? await this.store.latestFollowup(student.id, ['proposed']) : null;
        if (proposed && yn[1]!.toLowerCase() === 'no') {
          this.typing(job, ev.waMessageId);
          await this.store.markFollowupSkipped(proposed.id, 'student_said_no');
          return fixed(SLINES.followupSkipped);
        }
        if (proposed) followupYes = true; // a normal turn that drafts the follow-up card (below, after the daily cap)
      }
    }

    let edit: EditContext | null = null;
    if (ev.kind === 'text' && !fromTranscript && !followupYes) {
      const text = ev.text ?? '';
      await this.store.lapseStaleEdits();
      const captured = await this.store.captureEdit(student.id, text, ev.waMessageId);
      if (captured?.edit_state === 'cancelled') {
        this.typing(job, ev.waMessageId);
        return fixed(LINES.declined);
      }
      if (captured?.edit_state === 'captured') {
        edit = { approvalId: captured.id, canonical: captured.canonical_payload, text: captured.edit_text ?? text };
      } else {
        const choice = typedDecision(text);
        if (choice) {
          const pending = await this.store.listPendingApprovals(student.id);
          if (pending.length === 1) return press(pending[0]!.id, null, choice);
          if (pending.length > 1) {
            this.typing(job, ev.waMessageId);
            return fixed([LINES.whichCard, ...pending.map(cardRefLine)].join('\n'));
          }
        }
      }
    }

    // "undo" / "cancel that": the most recent pending item only; never anything already done, never a delete call
    if (ev.kind === 'text' && !fromTranscript && !edit && !followupYes && UNDO.test(ev.text ?? '')) {
      this.typing(job, ev.waMessageId);
      return fixed(await this.undo(job, student, ev.waMessageId, signal));
    }

    // "ok" / "thanks" with nothing waiting for an answer: a 👍 and no text, no model turn. Anything pending: normal path.
    if (ev.kind === 'text' && !fromTranscript && !edit && !followupYes && ACK.test(ev.text ?? '') && !(await this.somethingPending(student.id, ev.waMessageId))) {
      this.react(job, ev.waMessageId, '👍');
      return fixed('');
    }
    const day = istDay();
    const studentOk = await this.store.bumpDailyCounter(day, 'turn', student.id, this.cfg.STUDENT_DAILY_TURN_CAP);
    const globalOk = studentOk && (await this.store.bumpDailyCounter(day, 'turn', 'global', this.cfg.GLOBAL_DAILY_TURN_CAP));
    if (!studentOk || !globalOk) {
      if (await this.store.bumpDailyCounter(day, 'cap_notice', student.id, 1)) await this.enqueue(job, student.id, [LINES.dailyCap]);
      await this.finish(job, 'done', 'daily cap');
      return null;
    }
    this.typing(job, ev.waMessageId); // past the cap: this message will get a reply
    if (ev.kind === 'unsupported') return fixed(LINES.unsupported);
    if (ev.kind === 'audio') {
      if (!this.deps.voice) return fixed(MEDIA_LINES.voiceOff); // nothing is downloaded
      const v = await this.deps.voice.load({ studentId: student.id, mediaId: ev.mediaId, mime: ev.mime, signal });
      if (!v.ok) return fixed(v.text);
      const out = await this.deps.runTurn({ studentId: student.id, studentName: student.name, jobId: job.id, waMessageId: ev.waMessageId, signal, edit: null, fromVoice: true }, v.text);
      if (out.held || out.cards.length) {
        await this.deps.voice.hold(student.id, v.text, v.language);
        return { text: `${voiceHeard(v.text)}\n\n${MEDIA_LINES.voiceConfirm}`, modelUsed: out.modelUsed, cards: [] };
      }
      return { ...out, text: `${voiceHeard(v.text)}\n\n${out.text}` };
    }
    let image: TurnImage | null = null;
    if (ev.kind === 'image') {
      if (!this.deps.image) return fixed(MEDIA_LINES.imagesOff);
      const got = await this.deps.image({ studentId: student.id, mediaId: ev.mediaId, mime: ev.mime, signal });
      if (!got.ok) return fixed(got.text);
      image = { ...got.image, captioned: !!ev.text };
    }
    const ctx = { studentId: student.id, studentName: student.name, jobId: job.id, waMessageId: ev.waMessageId, signal, edit, image, followup: followupYes, onToolStart: () => this.react(job, ev.waMessageId, '👀') };
    const said = fromTranscript ?? (ev.kind === 'image' ? ev.text || DEFAULT_IMAGE_QUESTION : ev.text ?? '');
    const turn = await this.withHolding(job, student.id, said, () => this.deps.runTurn(ctx, said));
    // ✅ replaces 👀 when the task finished with proof; a failure or a card waiting for Yes removes it
    if (turn.toolOutcome === 'ok') this.react(job, ev.waMessageId, '✅');
    else if (turn.toolOutcome === 'failed' || turn.toolOutcome === 'card') this.react(job, ev.waMessageId, '');
    else if (turn.toolOutcome === 'none' && ev.kind === 'text') {
      const e = casualEmoji(ev.text ?? '');
      if (e) this.react(job, ev.waMessageId, e);
    }
    return turn;
  }

  /**
   * Is anything waiting for the student's answer? An open card of any kind, an Edit in progress, a form review, a voice
   * transcript, a follow-up proposal, an open deadline offer, or any question Saathi asked last.
   */
  private async somethingPending(studentId: string, waMessageId: string): Promise<boolean> {
    if ((await this.store.listPendingApprovals(studentId)).length) return true;
    const lastOut = (await this.store.recentMessages(studentId, waMessageId, 6)).filter((m) => m.direction === 'out').at(-1)?.body ?? '';
    if (lastOut.includes(LINES.formReviewAsk) || lastOut.endsWith(MEDIA_LINES.voiceConfirm) || lastOut.startsWith(PROPOSAL_PREFIX) || lastOut.trim().endsWith('?') || lastOut === LINES.editPrompt) return true;
    if (this.deps.followups && (await this.store.latestFollowup(studentId, ['proposed']))) return true;
    return !!(await this.store.latestOpenDeadlineScan(studentId, new Date()));
  }

  /** Fire and forget: never awaited by the turn, never retried, a failure is a debug line. */
  private react(job: Job, waMessageId: string, emoji: string) {
    const send = this.deps.react;
    if (!send) return;
    void send(job.wa_phone, waMessageId, emoji)
      .then((r) => (r.ok ? undefined : this.log.debug({ job: job.id, code: r.code }, 'reaction failed')))
      .catch((e: Error) => this.log.debug({ job: job.id, code: e.name }, 'reaction failed'));
  }

  private async undo(job: Job, student: Student, waMessageId: string, signal: AbortSignal): Promise<string> {
    const now = Date.now();
    const lastOut = (await this.store.recentMessages(student.id, waMessageId, 6)).filter((m) => m.direction === 'out').at(-1)?.body ?? '';
    // a held voice transcript is already dropped by this message (any reply but yes expires it)
    if (lastOut.endsWith(MEDIA_LINES.voiceConfirm)) return LINES.undoVoice;
    type Cand = { at: number; run: () => Promise<string> };
    const cands: Cand[] = [];
    const card = (await this.store.listPendingApprovals(student.id))[0];
    if (card) {
      cands.push({
        at: Date.parse(card.created_at),
        run: async () => {
          await this.deps.decide({ studentId: student.id, jobId: job.id, approvalId: card.id, hash12: null, choice: 'no', waMessageId, signal });
          return undoCardLine(renderCard(card).body.split('\n')[0]!.replace(/:$/, '.'));
        },
      });
    }
    const fu = this.deps.followups ? await this.store.latestFollowup(student.id, ['proposed']) : null;
    if (fu?.proposed_at) cands.push({ at: Date.parse(fu.proposed_at), run: async () => (await this.store.markFollowupSkipped(fu.id, 'undo'), LINES.undoFollowup) });
    for (const r of await this.store.listReminders(student.id)) {
      const fresh = now - Date.parse(r.created_at) < UNDO_WINDOW_MS && r.sends.every((s) => s.state === 'pending');
      if (fresh) cands.push({ at: Date.parse(r.created_at), run: async () => (await this.store.cancelReminder(student.id, r.id), cancelledLine(r.title)) });
    }
    const latest = cands.sort((a, b) => b.at - a.at)[0];
    if (latest) return latest.run();
    // nothing pending: if the last action already happened, say so and change nothing
    const last = await this.store.latestApproval(student.id);
    if (last && (last.status === 'consumed' || last.status === 'approved')) return ALREADY_DONE[last.tool] ?? "That's already done, I can't undo it.";
    return LINES.undoNothing;
  }

  private async enqueueCards(job: Job, studentId: string, approvalIds: string[]) {
    const rows = [];
    for (const [i, id] of approvalIds.entries()) {
      const a = await this.store.getApproval(id, studentId);
      if (!a) continue;
      const card = renderCard(a);
      rows.push({ student_id: studentId, job_id: job.id, chunk_index: CARD_CHUNK_BASE + i, to_phone: job.wa_phone, kind: 'interactive' as const, body: card.body, template_params: card.buttons });
    }
    if (rows.length) await this.store.enqueueOutbox(rows);
  }

  private async handleUnregistered(job: Job, ev: InboundEvent) {
    const hp = hashPhone(this.cfg.PHONE_HASH_PEPPER, job.wa_phone);
    const day = istDay();
    const normalized = ev.kind === 'text' ? normalizeCode(ev.text ?? '') : '';
    const isCodeAttempt = looksLikeCode(normalized);
    let outcome: string;
    let registered: Student | null = null;

    // Open signup (SIGNUP_CODE_REQUIRED=false): any number that messages is registered, up to a daily cap. Over the cap it gets the one invite line.
    if (!this.cfg.SIGNUP_CODE_REQUIRED && (await this.store.bumpDailyCounter(day, 'open_signup', 'all', this.cfg.SIGNUP_OPEN_MAX_PER_DAY))) {
      const s = await this.store.createStudent(job.wa_phone, ev.profileName ?? null);
      if (s.status !== 'active') {
        await this.store.scrubPayload(job.id);
        await this.signupAudit(job, 'disabled_silent', null);
        return this.finish(job, 'dropped', null);
      }
      return this.completeSignup(job, s, 'registered');
    }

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
    // one row per message, chunk_index 0-2: the outbox claims them in that order, so they arrive like three texts
    await this.store.enqueueOutbox(WELCOME.map((body, i) => ({ student_id: s.id, job_id: job.id, chunk_index: i, to_phone: job.wa_phone, kind: 'signup' as const, body })));
    await this.store.scrubPayload(job.id);
    await this.signupAudit(job, outcome, s.id);
    await this.finish(job, 'done', null);
  }

  /** Last holding line per student, so the next one differs. shortcut: in memory per process; a restart may repeat one once. */
  private lastHold = new Map<string, string>();
  /**
   * A model turn that is still running after HOLDING_MESSAGE_AFTER_MS gets one holding line, and one "still working" at
   * HOLDING_SLOW_AFTER_MS; a fast turn gets neither (both timers are cleared the moment the answer is ready). The rows
   * are queued before the answer is (any queue write in flight is awaited), so the answer always comes after them. They
   * never enter history (historyBody ''), the replay cache or the model's input, and are never an action or approval.
   */
  private async withHolding<T>(job: Job, studentId: string, said: string, work: () => Promise<T>): Promise<T> {
    const h = this.deps.holding;
    if (!h) return work();
    const writes: Promise<void>[] = [];
    const queue = (chunk: number, body: string) =>
      writes.push(this.store.enqueueOutbox([{ student_id: studentId, job_id: job.id, chunk_index: chunk, to_phone: job.wa_phone, kind: 'text', body, template_params: { historyBody: '' } }]).catch((e: Error) => this.log.warn({ job: job.id, code: e.name }, 'holding line not queued')));
    const first = setTimeout(() => {
      const line = holdingLine(said, this.lastHold.get(studentId) ?? null);
      this.lastHold.set(studentId, line);
      queue(HOLD_CHUNK, line);
    }, h.afterMs);
    const slow = setTimeout(() => queue(SLOW_CHUNK, HOLDING.slow), h.slowMs);
    try {
      return await work();
    } finally {
      clearTimeout(first);
      clearTimeout(slow);
      await Promise.all(writes);
    }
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
      this.react(job, job.wa_message_id, ''); // the task failed: no 👀 left behind, and the plain failure line follows
      await this.store
        .enqueueOutbox([{ student_id: student.id, job_id: job.id, chunk_index: FAILURE_CHUNK, to_phone: job.wa_phone, kind: 'text', body: LINES.failure }])
        .catch(() => {});
    }
    await this.finish(job, 'failed', e.message).catch(() => {});
  }
}
