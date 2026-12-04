/**
 * Storage contract. Two implementations: SupabaseStore (production) and MemoryStore (tests, offline simulate).
 * Rule: every read/write of student-owned data takes a mandatory studentId and filters by it.
 * The service role bypasses RLS, so this filter is the real isolation boundary.
 */
import type { InboundEvent } from '../whatsapp/parse.js';

export type JobStatus = 'queued' | 'processing' | 'done' | 'failed' | 'dropped';
export type Job = {
  id: number;
  wa_message_id: string;
  wa_phone: string;
  wa_timestamp: string;
  payload: InboundEvent | Record<string, never>;
  status: JobStatus;
  attempts: number;
};
export type Student = { id: string; wa_phone: string; name: string | null; status: 'active' | 'disabled'; signup_wa_message_id?: string | null };

export type OutboxKind = 'text' | 'template' | 'signup' | 'interactive';
export type CardButtons = { approvalId: string; buttons: { id: string; title: string }[] };
export type OutboxStatus = 'queued' | 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'unknown' | 'blocked_window';
export type OutboxInsert = {
  student_id: string | null;
  job_id: number | null;
  chunk_index: number;
  to_phone: string;
  kind: OutboxKind;
  body?: string | null;
  template_name?: string | null;
  /** Interactive cards reuse this jsonb column; a text row may carry { historyBody }: what the history keeps instead of the text (inbox replies). */
  template_params?: string[] | CardButtons | HistoryOverride | null;
  /** Rows with no job (reminders): reminder:<send id>. A second insert with the same key is dropped. */
  idempotency_key?: string | null;
};
export type HistoryOverride = { historyBody: string };
export type OutboxRow = OutboxInsert & { id: string; status: OutboxStatus; attempts: number; wa_message_id: string | null };
export type OutboxPatch = Partial<Pick<OutboxRow, 'status' | 'wa_message_id'>> & { last_error?: string | null; retry_in_seconds?: number };

export type MessageInsert = {
  student_id: string | null;
  direction: 'in' | 'out';
  wa_message_id: string | null;
  kind: string;
  body: string | null;
  meta?: Record<string, unknown>;
  at?: string;
};
export type HistoryMessage = { direction: 'in' | 'out'; body: string };
/** One row of a student's chat as the web page shows it; seq orders and pages it. */
export type ChatRow = { seq: number; direction: 'in' | 'out'; kind: string; body: string | null; meta: Record<string, unknown> | null; at: string };
export type WebLinkOffer = { google_sub: string; email: string; name: string | null; candidate_student_id: string };

export type AuditInsert = {
  student_id: string | null;
  job_id: number | null;
  tool: string;
  level: 'read' | 'draft' | 'commit' | 'system';
  input_summary: string;
  result_summary: string;
  ok: boolean;
  duration_ms?: number;
  error_code?: string | null;
};
export type ToolExecution = { seq: number; tool: string; input_hash: string; level: string; result: unknown; ok: boolean };
export type Task = { id: string; title: string; status: 'running' | 'waiting' | 'done' | 'failed'; due_at: string | null; created_at: string };
export type Approval = { id: string; student_id: string; tool: string; status: string; payload_hash: string };
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed' | 'superseded';
export type CanonicalPayload = { tool: string; action: string; target: string | null; payload: unknown };
export type ApprovalInsert = {
  student_id: string;
  tool: string;
  action: string;
  target: string | null;
  canonical_payload: CanonicalPayload;
  payload_hash: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  expires_at: string;
  kind?: 'action' | 'fact';
  idempotency_key?: string | null;
  supersedes_id?: string | null;
};
export type ApprovalRow = {
  id: string;
  student_id: string;
  tool: string;
  action: string;
  target: string | null;
  canonical_payload: CanonicalPayload;
  payload_hash: string;
  status: ApprovalStatus;
  kind: 'action' | 'fact';
  expires_at: string;
  created_at: string;
  supersedes_id: string | null;
  decision: 'yes' | 'no' | 'edit' | null;
  edit_state: 'awaiting' | 'captured' | 'lapsed' | 'cancelled' | null;
  edit_text: string | null;
};
export type Decision = 'yes' | 'no' | 'edit';
export type Fact = { key: string; value: string; status: 'confirmed' | 'suggested'; source: string | null };
export type OAuthTokens = {
  student_id: string;
  provider: 'google';
  scopes: string[];
  enc_refresh_token: Buffer;
  enc_access_token: Buffer | null;
  access_expires_at: string | null;
  google_sub: string | null;
  google_email: string | null;
};
export type SheetRow = { alias: string; spreadsheet_id: string; title: string | null; updated_at: string };
export type FormRow = { alias: string; form_public_id: string; title: string | null; response_sheet_id: string | null; response_sheet_name: string | null; updated_at: string };
export type SubmissionStatus = 'handed_over' | 'manual_verified' | 'submitting' | 'confirmed' | 'verified' | 'uncertain' | 'failed';
export type FormSubmission = {
  id: string;
  student_id: string;
  approval_id: string | null;
  job_id: number;
  form_public_id: string;
  fingerprint: string;
  answers_hash: string;
  status: SubmissionStatus;
  confirmation_text: string | null;
  verified_row: number | null;
  response_rows_before: number | null;
  answers_enc: Buffer | null;
  answers_expires_at: string | null;
  created_at: string;
};
export type SubmissionInsert = Pick<FormSubmission, 'approval_id' | 'job_id' | 'form_public_id' | 'fingerprint' | 'answers_hash' | 'status'> &
  Partial<Pick<FormSubmission, 'response_rows_before' | 'answers_enc' | 'answers_expires_at'>>;
export type SubmissionPatch = Partial<Pick<FormSubmission, 'status' | 'confirmation_text' | 'verified_row' | 'response_rows_before' | 'answers_enc' | 'answers_expires_at'>>;
export type FormReview = { fingerprint: string; answers_hash: string; answers_enc: Buffer | null; job_id: number };
/** LPU Live: Pomerado's login id (encrypted), never a password; the alert marker is a time and a hash, never text. */
export type LpuConnection = {
  student_id: string; login_ref_enc: Buffer; lpu_id_hash: string; status: 'connected' | 'needs_reconnect'; last_ok_at: string | null;
  alerts_on: boolean; last_seen_at: string | null; last_seen_hash: string | null; last_alert_check_at: string | null; created_at: string; updated_at: string;
};
export type ReminderRow = { id: string; student_id: string; title: string; due_at: string; source: 'tracker' | 'manual' | 'lpulive'; source_ref: string | null; status: 'active' | 'done' | 'cancelled'; created_at: string };
export type SendState = 'pending' | 'claimed' | 'sent' | 'skipped' | 'failed';
export type SendRow = { id: string; reminder_id: string; lead_minutes: number; send_at: string; state: SendState; reason: string | null; attempts: number; claimed_at: string | null; retry_at: string | null; sent_at: string | null };
export type ScanCandidate = { title: string; due_at: string; row: number; flags: string[]; source_ref: string };
export type DeadlineScan = { id: string; student_id: string; candidates: ScanCandidate[]; offer_open: boolean; expires_at: string };
export type EmailDraftState = 'creating' | 'created' | 'needs_check' | 'failed';
export type EmailDraftRow = {
  id: string; student_id: string; approval_id: string; idempotency_key: string; content_hash: string; to_email: string | null; subject: string;
  body_enc: Buffer; state: EmailDraftState; gmail_draft_id: string | null; gmail_message_id: string | null; lease_until: string | null; created_at: string;
};
export type EmailDraftInsert = Pick<EmailDraftRow, 'approval_id' | 'idempotency_key' | 'content_hash' | 'to_email' | 'subject' | 'body_enc' | 'lease_until'>;
export type CalendarEventState = 'creating' | 'created' | 'needs_check' | 'failed';
export type CalendarEventRow = {
  id: string; student_id: string; approval_id: string; idempotency_key: string; content_hash: string; google_event_id: string; html_link: string | null;
  title_enc: Buffer; start_at: string | null; all_day_date: string | null; state: CalendarEventState; lease_until: string | null; created_at: string;
};
export type CalendarEventInsert = Pick<CalendarEventRow, 'approval_id' | 'idempotency_key' | 'content_hash' | 'google_event_id' | 'title_enc' | 'start_at' | 'all_day_date' | 'lease_until'>;
export type EmailSendState = 'drafting' | 'sending' | 'sent' | 'unknown' | 'failed_before_send';
export type EmailSendRow = {
  id: string; student_id: string; approval_id: string; idempotency_key: string; to_email_enc: Buffer; subject_enc: Buffer; content_hash: string;
  gmail_draft_id: string | null; gmail_message_id: string | null; state: EmailSendState; reason: string | null; created_at: string; updated_at: string;
};
export type EmailSendInsert = Pick<EmailSendRow, 'approval_id' | 'idempotency_key' | 'to_email_enc' | 'subject_enc' | 'content_hash'>;
export type FollowupState = 'scheduled' | 'checking' | 'proposed' | 'replied' | 'skipped' | 'done';
export type FollowupRow = {
  id: string; student_id: string; email_send_id: string; due_at: string; state: FollowupState; lease_until: string | null; proposed_at: string | null; reason: string | null; created_at: string;
};
export type ModelUsage = { student_id: string | null; job_id: number | null; provider: string; model: string; input_tokens: number; output_tokens: number; ok: boolean };

export interface Store {
  // inbound queue
  enqueueInbound(events: InboundEvent[]): Promise<void>; // on conflict (wa_message_id) do nothing
  claimNextJob(worker: string, leaseSeconds: number, maxAttempts: number): Promise<Job | null>;
  extendLease(jobId: number, worker: string, leaseSeconds: number): Promise<boolean>;
  finishJob(jobId: number, worker: string, status: JobStatus, error: string | null, retryDelaySeconds: number): Promise<boolean>;
  scrubPayload(jobId: number): Promise<void>; // payload := '{}'
  releaseLease(jobId: number, worker: string): Promise<void>;

  // students and signup
  findActiveStudentByPhone(phone: string): Promise<Student | null>;
  createStudent(phone: string, name: string | null): Promise<Student>; // idempotent on wa_phone
  setStudentNameIfNull(studentId: string, name: string): Promise<void>;
  redeemSignupCode(codeHash: string): Promise<boolean>;
  /** Atomic: consume one use of the code AND create the student, or do neither. Null if the code is bad/used or the phone already exists. */
  registerWithCode(codeHash: string, phone: string, name: string | null, waMessageId: string): Promise<Student | null>;
  insertSignupCodes(codeHashes: string[]): Promise<void>;
  bumpDailyCounter(day: string, scope: string, key: string, cap: number): Promise<boolean>;

  // messages
  insertMessage(m: MessageInsert): Promise<void>; // on conflict (wa_message_id) do nothing
  recentMessages(studentId: string, excludeWaMessageId: string, limit: number): Promise<HistoryMessage[]>;

  // turn state and replay caches
  getTurnState(jobId: number): Promise<{ reply_text: string; model_used: string; card_approval_ids: string[] } | null>;
  saveTurnState(jobId: number, studentId: string, replyText: string, modelUsed: string, cardApprovalIds?: string[]): Promise<void>;
  /** Read receipt + typing indicator: true only the first time for a job (a retried job never sends it again). */
  markTypingSent(jobId: number): Promise<boolean>;
  getToolExecution(jobId: number, seq: number): Promise<ToolExecution | null>;
  saveToolExecution(jobId: number, studentId: string, ex: ToolExecution): Promise<void>;
  insertAudit(a: AuditInsert): Promise<void>;
  insertModelUsage(u: ModelUsage): Promise<void>;

  // student-scoped data
  insertTask(studentId: string, title: string, idempotencyKey: string): Promise<{ id: string; created: boolean }>;
  listTasks(studentId: string, limit: number): Promise<Task[]>;
  confirmedFacts(studentId: string): Promise<{ key: string; value: string }[]>;

  getStudent(studentId: string): Promise<Student | null>;
  listFacts(studentId: string): Promise<Fact[]>;
  /** Writes a 'suggested' row only when the key has no confirmed value (a confirmed value is never overwritten by a suggestion). */
  suggestFact(studentId: string, key: string, value: string, source: string): Promise<void>;
  confirmFact(studentId: string, key: string, value: string, source: string): Promise<void>;
  deleteFact(studentId: string, key: string, onlySuggested: boolean): Promise<boolean>;

  // approvals
  /** Idempotent on (student_id, idempotency_key): a retried tool call gets the existing id back. */
  createApproval(a: ApprovalInsert): Promise<string>;
  getApproval(id: string, studentId: string): Promise<ApprovalRow | null>;
  listPendingApprovals(studentId: string): Promise<ApprovalRow[]>; // pending and unexpired, newest first
  /** The student's newest approval in any status (undo: was the last action already done?). */
  latestApproval(studentId: string): Promise<ApprovalRow | null>;
  decideApproval(id: string, studentId: string, hash: string, decision: Decision, waMessageId: string): Promise<{ status: string; kind: string; replayed: boolean } | null>;
  markCardShown(approvalId: string, studentId: string, waMessageId: string): Promise<void>;
  lapseStaleEdits(): Promise<number>;
  /** Next text after an Edit: 'captured' (or 'cancelled' for "cancel"). Retry-safe on the same wa_message_id. */
  captureEdit(studentId: string, text: string, waMessageId: string): Promise<ApprovalRow | null>;
  consumeApproval(id: string, studentId: string, tool: string, payloadHash: string): Promise<Approval | null>;
  setApprovalResult(id: string, studentId: string, result: unknown): Promise<void>;
  /** Consumed, matching, and no result recorded yet (an earlier attempt crashed mid-run). */
  consumedWithoutResult(id: string, studentId: string, tool: string, payloadHash: string): Promise<boolean>;

  // outbox
  enqueueOutbox(rows: OutboxInsert[]): Promise<void>; // on conflict (job_id, chunk_index) do nothing
  claimOutbox(leaseSeconds: number): Promise<OutboxRow | null>;
  updateOutbox(id: string, patch: OutboxPatch): Promise<void>;
  expireStuckSending(): Promise<OutboxRow[]>; // sending past lease -> unknown
  /** An earlier part of the same reply (same job, lower chunk_index) is still queued or sending. */
  earlierPartPending(row: OutboxRow): Promise<boolean>;
  /** Back to queued for a few seconds without using up an attempt (waiting for an earlier part). */
  deferOutbox(id: string, seconds: number): Promise<void>;
  applyDeliveryStatus(waMessageId: string, status: 'sent' | 'delivered' | 'read' | 'failed'): Promise<boolean>;
  isActiveStudentPhone(phone: string): Promise<boolean>;

  // google connect (tokens only ever stored encrypted)
  insertConnectToken(tokenHash: string, studentId: string, expiresAt: string): Promise<void>;
  redeemConnectToken(tokenHash: string): Promise<{ student_id: string } | null>;
  insertOAuthState(stateHash: string, studentId: string, verifierEnc: Buffer, expiresAt: string): Promise<void>;
  redeemOAuthState(stateHash: string): Promise<{ student_id: string; code_verifier_enc: Buffer } | null>;
  upsertOAuthTokens(t: OAuthTokens): Promise<void>;
  getOAuthTokens(studentId: string, provider: 'google'): Promise<OAuthTokens | null>;
  updateOAuthAccess(studentId: string, provider: 'google', encAccess: Buffer, accessExpiresAt: string): Promise<void>;
  deleteOAuthTokens(studentId: string, provider: 'google'): Promise<boolean>;

  // remembered sheets (alias is normalised by the caller: trimmed, lower-case)
  /** Upsert on (student_id, alias). Returns whether an existing alias was overwritten. */
  saveSheet(studentId: string, alias: string, spreadsheetId: string, title: string | null): Promise<{ replaced: boolean }>;
  getSheetByAlias(studentId: string, alias: string): Promise<SheetRow | null>;
  listSheets(studentId: string): Promise<SheetRow[]>;
  deleteSheet(studentId: string, alias: string): Promise<boolean>;

  // remembered forms (alias normalised by the caller) and form submissions
  saveForm(studentId: string, f: Omit<FormRow, 'updated_at'>): Promise<{ replaced: boolean }>;
  getFormByAlias(studentId: string, alias: string): Promise<FormRow | null>;
  /** Newest remembered form with this public id (for its linked response sheet). */
  getFormByPublicId(studentId: string, publicId: string): Promise<FormRow | null>;
  listForms(studentId: string): Promise<FormRow[]>;
  deleteForm(studentId: string, alias: string): Promise<boolean>;
  /** Insert a 'submitting' row for this approval, or return the row that already exists (created=false): never submit twice for one Yes. */
  beginSubmission(studentId: string, s: SubmissionInsert & { approval_id: string }): Promise<{ row: FormSubmission; created: boolean }>;
  /** A prefilled-link hand-over (no approval). */
  insertHandover(studentId: string, s: SubmissionInsert): Promise<FormSubmission>;
  finishSubmission(id: string, studentId: string, patch: SubmissionPatch): Promise<void>;
  /** Latest 'handed_over' row, for this form or any form. */
  latestHandover(studentId: string, publicId: string | null): Promise<FormSubmission | null>;
  /** Wipe stored answers past answers_expires_at. */
  purgeExpiredFormAnswers(): Promise<number>;

  // form questions asked one at a time, and optional ones the student skipped (last 24 h only)
  recordFormAsk(studentId: string, publicId: string, entryId: string, jobId: number): Promise<void>;
  /** The newest question asked for this form (skipped tells whether the student already skipped it). */
  lastFormAsk(studentId: string, publicId: string): Promise<{ entry_id: string; job_id: number; skipped: boolean } | null>;
  markFormSkip(studentId: string, publicId: string, entryId: string): Promise<void>;
  listFormSkips(studentId: string, publicId: string): Promise<string[]>;
  clearFormAsks(studentId: string, publicId: string): Promise<void>;
  /** The answer set shown for review (one per student and form, last 24 h). */
  saveFormReview(studentId: string, publicId: string, r: FormReview): Promise<void>;
  getFormReview(studentId: string, publicId: string): Promise<FormReview | null>;
  clearFormReview(studentId: string, publicId: string): Promise<void>;
  // reminders (Phase 5). Reminders only ever message the student themselves.
  /** Idempotent on (student, source, source_ref, due_at) for tracker reminders: a rescan returns the existing id. */
  createReminder(studentId: string, r: Pick<ReminderRow, 'title' | 'due_at' | 'source' | 'source_ref'>, sends: { lead_minutes: number; send_at: string }[]): Promise<{ id: string; created: boolean }>;
  listReminders(studentId: string): Promise<(ReminderRow & { sends: SendRow[] })[]>; // active, soonest first
  countActiveReminders(studentId: string): Promise<number>;
  cancelReminder(studentId: string, id: string): Promise<boolean>;
  /** Scheduler only (system scope): the reminder a claimed send belongs to. */
  getReminder(id: string): Promise<ReminderRow | null>;
  /** Atomically claim due pending sends and sends a crashed worker left claimed > 5 min. `now` is the memory store's clock; Postgres uses now(). */
  claimDueSends(limit: number, now: Date): Promise<SendRow[]>;
  /** A reminder whose sends are all finished (none pending or claimed) becomes 'done'. Returns whether it changed. */
  completeReminderIfFinished(reminderId: string): Promise<boolean>;
  markSendResult(sendId: string, patch: Partial<Pick<SendRow, 'state' | 'reason' | 'attempts' | 'retry_at' | 'sent_at'>>): Promise<void>;
  saveDeadlineScan(studentId: string, candidates: ScanCandidate[], expiresAt: string): Promise<string>;
  latestOpenDeadlineScan(studentId: string, now: Date): Promise<DeadlineScan | null>;
  closeDeadlineScan(id: string, studentId: string): Promise<void>;
  setRemindersOptedOut(studentId: string, optedOut: boolean): Promise<void>;
  remindersOptedOut(studentId: string): Promise<boolean>;
  /** When the student last wrote to Saathi (the 24-hour customer service window). */
  lastInboundAt(studentId: string): Promise<string | null>;
  // Gmail drafts (Phase 6)
  /** Insert a 'creating' row for this key, or return the row that already exists (created=false). */
  beginEmailDraft(studentId: string, d: EmailDraftInsert): Promise<{ row: EmailDraftRow; created: boolean }>;
  markEmailDraftCreated(id: string, studentId: string, ids: { gmail_draft_id: string; gmail_message_id: string }): Promise<void>;
  markEmailDraftNeedsCheck(id: string, studentId: string): Promise<void>;
  markEmailDraftFailed(id: string, studentId: string): Promise<void>;
  findCreatedDraftByHash(studentId: string, contentHash: string): Promise<EmailDraftRow | null>;
  /** Rows started today (IST calendar day of `now`) in any state except failed. */
  countDraftsToday(studentId: string, now: Date): Promise<number>;
  // Phase 7: media audit (no content, no media id) and the short-lived encrypted extract of the last image
  recordMediaAudit(r: { student_id: string; kind: 'image' | 'voice'; mime: string | null; bytes: number; outcome: string }): Promise<void>;
  /** One row per student, replaced by the next image. */
  putImageContext(studentId: string, extractEnc: Buffer, expiresAt: string): Promise<void>;
  /** null once expires_at has passed (checked against `now`). */
  getImageContext(studentId: string, now: Date): Promise<Buffer | null>;
  /** The last job search list (<= 8, from the research tool), one per student, replaced by the next search. */
  putJobResults(studentId: string, results: { url: string; title: string; snippet: string; domain: string }[], expiresAt: string): Promise<void>;
  getJobResults(studentId: string, now: Date): Promise<{ url: string; title: string; snippet: string; domain: string }[] | null>;
  /** A voice transcript waiting for yes: one per student, replaced by the next voice note. */
  putPendingTranscript(studentId: string, transcriptEnc: Buffer, language: string | null, expiresAt: string): Promise<void>;
  /** Deletes on read; returns null when absent or past expires_at. */
  takePendingTranscript(studentId: string, now: Date): Promise<{ transcript_enc: Buffer; language: string | null } | null>;
  // Google Calendar events (Phase 7). google_event_id is deterministic and saved before the Google call.
  /** Insert a 'creating' row for this key, or return the row that already exists (created=false). */
  beginCalendarEvent(studentId: string, e: CalendarEventInsert): Promise<{ row: CalendarEventRow; created: boolean }>;
  markCalendarEventCreated(id: string, studentId: string, htmlLink: string | null): Promise<void>;
  markCalendarEventNeedsCheck(id: string, studentId: string): Promise<void>;
  markCalendarEventFailed(id: string, studentId: string): Promise<void>;
  findCreatedEventByHash(studentId: string, contentHash: string): Promise<CalendarEventRow | null>;
  /** Rows started today (IST calendar day of `now`) in any state except failed. */
  countEventsToday(studentId: string, now: Date): Promise<number>;
  /** The student's created drafts, newest first ("send draft 2" is the second newest). */
  listCreatedDrafts(studentId: string, limit: number): Promise<EmailDraftRow[]>;
  // Gmail send (Phase 8). Forward-only states: nothing moves 'sending' or 'unknown' back to 'drafting'.
  /** Insert a 'drafting' row for this key, or return the row that already exists (created=false). */
  beginEmailSend(studentId: string, s: EmailSendInsert): Promise<{ row: EmailSendRow; created: boolean }>;
  getEmailSend(id: string, studentId: string): Promise<EmailSendRow | null>;
  /** The send row of one approval (idempotency key gmail_send:<approval id>), if any. */
  getEmailSendByApproval(studentId: string, approvalId: string): Promise<EmailSendRow | null>;
  /** Newest row with this content in any state except failed_before_send. */
  findSendByHash(studentId: string, contentHash: string): Promise<EmailSendRow | null>;
  /** Only while 'drafting'. */
  setSendDraftId(id: string, studentId: string, draftId: string): Promise<void>;
  /** drafting -> sending, atomically. False when the row was not 'drafting' or has no draft id: then nothing may be sent. */
  markSending(id: string, studentId: string): Promise<boolean>;
  /** sending -> sent, with Gmail's message id. */
  markSent(id: string, studentId: string, messageId: string): Promise<void>;
  /** sending -> unknown. */
  markUnknown(id: string, studentId: string, reason: string): Promise<void>;
  /** drafting or sending -> failed_before_send (only for outcomes that prove nothing was sent). */
  markFailedBeforeSend(id: string, studentId: string, reason: string): Promise<void>;
  /** Rows started on the IST day of `now`, in every state except failed_before_send. */
  countSendsToday(studentId: string, now: Date): Promise<number>;
  // inbox read (Phase 8): the last list, encrypted, one per student
  putInboxResults(studentId: string, itemsEnc: Buffer, expiresAt: string): Promise<void>;
  getInboxResults(studentId: string, now: Date): Promise<{ items_enc: Buffer; expires_at: string } | null>;
  // follow-up proposals (Phase 8): one per sent email, ever
  /** Idempotent on email_send_id. */
  scheduleFollowup(studentId: string, emailSendId: string, dueAt: string): Promise<{ id: string; created: boolean }>;
  /** Scheduled rows past due_at, plus 'checking' rows whose lease lapsed; leased to the caller. `now` is the memory clock; Postgres uses now(). */
  claimDueFollowups(limit: number, now: Date, leaseSeconds: number): Promise<FollowupRow[]>;
  /** Back to 'scheduled' at dueAt (quiet hours, waiting for the student, a failed reply check). */
  rescheduleFollowup(id: string, dueAt: string, reason: string | null): Promise<void>;
  markFollowupReplied(id: string): Promise<void>;
  markFollowupProposed(id: string, at: Date): Promise<void>;
  markFollowupSkipped(id: string, reason: string): Promise<void>;
  markFollowupDone(id: string): Promise<void>;
  /** Rows held for the student's next message become due now. */
  wakeHeldFollowups(studentId: string, now: Date): Promise<number>;
  /** Proposals with no answer for 48 hours become 'skipped'. */
  expireFollowupProposals(now: Date): Promise<number>;
  /** The newest row in one of these states. */
  latestFollowup(studentId: string, states: FollowupState[]): Promise<FollowupRow | null>;
  /** Every scheduled, checking or proposed row of the student -> skipped. */
  skipOpenFollowups(studentId: string, reason: string): Promise<number>;
  setFollowupsOptedOut(studentId: string, optedOut: boolean): Promise<void>;
  followupsOptedOut(studentId: string): Promise<boolean>;
  // LPU Live (one row per student; one LPU ID per student, enforced by a unique hash)
  getLpuConnection(studentId: string): Promise<LpuConnection | null>;
  /** The LPU ID hash belongs to another student. */
  lpuIdTaken(lpuIdHash: string, studentId: string): Promise<boolean>;
  /** Insert or replace the student's row; 'taken' when another student holds the same LPU ID hash. */
  saveLpuConnection(studentId: string, loginRefEnc: Buffer, lpuIdHash: string, at: Date): Promise<'saved' | 'taken'>;
  /** Moves the status; returns true only when it changed (so expiry is told to the student once). */
  setLpuStatus(studentId: string, status: LpuConnection['status']): Promise<boolean>;
  markLpuOk(studentId: string, at: Date): Promise<void>;
  setLpuAlerts(studentId: string, on: boolean): Promise<boolean>;
  setLpuSeen(studentId: string, at: string, hash: string): Promise<void>;
  /** Connected rows with alerts on whose last check is older than minIntervalMinutes; each is stamped checked now (a claim). */
  claimLpuAlertChecks(now: Date, minIntervalMinutes: number, limit: number): Promise<LpuConnection[]>;
  deleteLpuConnection(studentId: string): Promise<boolean>;
  /** Body of one of the student's inbound messages (the text of the current turn). */
  messageText(studentId: string, waMessageId: string): Promise<string | null>;

  // web sign-in with Google (only hashes of states, offers and session tokens are stored)
  /** The student's chat, newest `limit` rows before `before`, or every row after `after`; always oldest first. */
  chatHistory(studentId: string, o: { before?: number; after?: number; limit: number }): Promise<ChatRow[]>;
  insertWebLoginState(stateHash: string, verifierEnc: Buffer, expiresAt: string): Promise<void>;
  redeemWebLoginState(stateHash: string): Promise<{ code_verifier_enc: Buffer } | null>;
  findWebIdentity(googleSub: string): Promise<{ student_id: string } | null>;
  insertWebIdentity(googleSub: string, studentId: string, email: string): Promise<void>;
  /** A WhatsApp student (no web identity yet) whose Google connect has this sub, or else this verified email. */
  findLinkCandidate(googleSub: string, email: string | null): Promise<string | null>;
  insertWebLinkOffer(tokenHash: string, o: WebLinkOffer, expiresAt: string): Promise<void>;
  peekWebLinkOffer(tokenHash: string): Promise<WebLinkOffer | null>;
  redeemWebLinkOffer(tokenHash: string): Promise<WebLinkOffer | null>;
  insertWebSession(tokenHash: string, studentId: string, expiresAt: string): Promise<void>;
  /** The student of a live (not revoked, not expired) session. */
  webSessionStudent(tokenHash: string): Promise<string | null>;
  revokeWebSession(tokenHash: string): Promise<void>;
}
