/** Production Store: Supabase Postgres via the service role. Atomic steps live in SQL functions (0001_init.sql). */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { InboundEvent } from '../whatsapp/parse.js';
import type {
  Approval, ApprovalInsert, ApprovalRow, AuditInsert, Decision, Fact, HistoryMessage, Job, JobStatus, MessageInsert, ModelUsage,
  CalendarEventInsert, CalendarEventRow, EmailDraftInsert, EmailDraftRow, EmailSendInsert, EmailSendRow, FollowupRow, FollowupState, DeadlineScan, ReminderRow, ScanCandidate, SendRow, FormReview, FormRow, FormSubmission, SubmissionInsert, SubmissionPatch, OAuthTokens, OutboxInsert, SheetRow, OutboxPatch, OutboxRow, Store, Student, Task, ToolExecution,
  LpuConnection,
  ChatRow, WebLinkOffer,
} from './store.js';

// PostgREST moves bytea as '\x<hex>' strings.
const toBytea = (b: Buffer) => `\\x${b.toString('hex')}`;
const fromBytea = (s: string | null) => (s ? Buffer.from(s.replace(/^\\x/, ''), 'hex') : null);
const DRAFT_COLS = 'id, student_id, approval_id, idempotency_key, content_hash, to_email, subject, body_enc, state, gmail_draft_id, gmail_message_id, lease_until, created_at';
const SEND_ROW_COLS = 'id, student_id, approval_id, idempotency_key, to_email_enc, subject_enc, content_hash, gmail_draft_id, gmail_message_id, state, reason, created_at, updated_at';
const FOLLOWUP_COLS = 'id, student_id, email_send_id, due_at, state, lease_until, proposed_at, reason, created_at';
const EVENT_COLS = 'id, student_id, approval_id, idempotency_key, content_hash, google_event_id, html_link, title_enc, start_at, all_day_date, state, lease_until, created_at';
const REMINDER_COLS = 'id, student_id, title, due_at, source, source_ref, status, created_at';
const SEND_COLS = 'id, reminder_id, lead_minutes, send_at, state, reason, attempts, claimed_at, retry_at, sent_at';
const FORM_COLS = 'alias, form_public_id, title, response_sheet_id, response_sheet_name, updated_at';
const SUB_COLS = 'id, student_id, approval_id, job_id, form_public_id, fingerprint, answers_hash, status, confirmation_text, verified_row, response_rows_before, answers_enc, answers_expires_at, created_at';
const APPROVAL_COLS = 'id, student_id, tool, action, target, canonical_payload, payload_hash, status, kind, expires_at, created_at, supersedes_id, decision, edit_state, edit_text';

type Res<T> = { data: T | null; error: { message: string } | null };
function must<T>(r: Res<T>, what: string): T {
  if (r.error) throw new Error(`db ${what}: ${r.error.message}`);
  return r.data as T;
}

export class SupabaseStore implements Store {
  private db: SupabaseClient;
  constructor(url: string, serviceKey: string) {
    this.db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  private async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    return must<T>((await this.db.rpc(fn, args)) as Res<T>, fn);
  }

  async enqueueInbound(events: InboundEvent[]) {
    const rows = events.map((e) => ({ wa_message_id: e.waMessageId, wa_phone: e.from, wa_timestamp: e.waTimestamp, payload: e }));
    must(await this.db.from('inbound_queue').upsert(rows, { onConflict: 'wa_message_id', ignoreDuplicates: true }), 'enqueueInbound');
  }
  async claimNextJob(worker: string, leaseSeconds: number, maxAttempts: number) {
    const rows = await this.rpc<Job[]>('claim_next_job', { p_worker: worker, p_lease_seconds: leaseSeconds, p_max_attempts: maxAttempts });
    return rows?.[0] ?? null;
  }
  extendLease(jobId: number, worker: string, leaseSeconds: number) {
    return this.rpc<boolean>('extend_lease', { p_job: jobId, p_worker: worker, p_lease_seconds: leaseSeconds });
  }
  finishJob(jobId: number, worker: string, status: JobStatus, error: string | null, retryDelaySeconds: number) {
    return this.rpc<boolean>('finish_job', { p_job: jobId, p_worker: worker, p_status: status, p_error: error, p_retry_delay_seconds: retryDelaySeconds });
  }
  async releaseLease(jobId: number, worker: string) {
    await this.rpc('release_lease', { p_job: jobId, p_worker: worker });
  }
  async scrubPayload(jobId: number) {
    must(await this.db.from('inbound_queue').update({ payload: {} }).eq('id', jobId), 'scrubPayload');
  }

  async findActiveStudentByPhone(phone: string) {
    return must(await this.db.from('students').select('id, wa_phone, name, status, signup_wa_message_id').eq('wa_phone', phone).eq('status', 'active').maybeSingle(), 'findStudent') as Student | null;
  }
  async createStudent(phone: string, name: string | null) {
    must(await this.db.from('students').upsert({ wa_phone: phone, name }, { onConflict: 'wa_phone', ignoreDuplicates: true }), 'createStudent');
    return must(await this.db.from('students').select('id, wa_phone, name, status, signup_wa_message_id').eq('wa_phone', phone).single(), 'createStudent') as Student;
  }
  async setStudentNameIfNull(studentId: string, name: string) {
    must(await this.db.from('students').update({ name }).eq('id', studentId).is('name', null), 'setName');
  }
  redeemSignupCode(codeHash: string) {
    return this.rpc<boolean>('redeem_signup_code', { p_code_hash: codeHash });
  }
  async registerWithCode(codeHash: string, phone: string, name: string | null, waMessageId: string) {
    const rows = await this.rpc<Student[]>('register_with_code', { p_code_hash: codeHash, p_phone: phone, p_name: name, p_wa_message_id: waMessageId });
    return rows?.[0] ?? null;
  }
  async insertSignupCodes(hashes: string[]) {
    must(await this.db.from('signup_codes').upsert(hashes.map((code_hash) => ({ code_hash })), { onConflict: 'code_hash', ignoreDuplicates: true }), 'insertSignupCodes');
  }
  bumpDailyCounter(day: string, scope: string, key: string, cap: number) {
    return this.rpc<boolean>('bump_daily_counter', { p_day: day, p_scope: scope, p_key: key, p_cap: cap });
  }

  async insertMessage(m: MessageInsert) {
    if (m.wa_message_id) must(await this.db.from('messages').upsert(m, { onConflict: 'wa_message_id', ignoreDuplicates: true }), 'insertMessage');
    else must(await this.db.from('messages').insert(m), 'insertMessage');
  }
  async recentMessages(studentId: string, excludeWaMessageId: string, limit: number): Promise<HistoryMessage[]> {
    const rows = must(
      await this.db.from('messages').select('direction, body, wa_message_id').eq('student_id', studentId).not('body', 'is', null)
        .order('at', { ascending: false }).limit(limit + 1),
      'recentMessages',
    ) as { direction: 'in' | 'out'; body: string; wa_message_id: string | null }[];
    return rows.filter((r) => r.wa_message_id !== excludeWaMessageId).slice(0, limit).reverse().map(({ direction, body }) => ({ direction, body }));
  }

  async getTurnState(jobId: number) {
    return must(await this.db.from('turn_state').select('reply_text, model_used, card_approval_ids').eq('job_id', jobId).maybeSingle(), 'getTurnState') as {
      reply_text: string; model_used: string; card_approval_ids: string[];
    } | null;
  }
  async saveTurnState(jobId: number, studentId: string, replyText: string, modelUsed: string, cardApprovalIds: string[] = []) {
    must(
      await this.db.from('turn_state').upsert({ job_id: jobId, student_id: studentId, reply_text: replyText, model_used: modelUsed, card_approval_ids: cardApprovalIds }, { onConflict: 'job_id', ignoreDuplicates: true }),
      'saveTurnState',
    );
  }
  async markTypingSent(jobId: number) {
    const rows = must(await this.db.from('inbound_queue').update({ typing_sent_at: new Date().toISOString() }).eq('id', jobId).is('typing_sent_at', null).select('id'), 'markTypingSent') as unknown[];
    return rows.length > 0;
  }
  async getToolExecution(jobId: number, seq: number) {
    return must(await this.db.from('tool_executions').select('seq, tool, input_hash, level, result, ok').eq('job_id', jobId).eq('seq', seq).maybeSingle(), 'getToolExecution') as ToolExecution | null;
  }
  async saveToolExecution(jobId: number, studentId: string, ex: ToolExecution) {
    must(await this.db.from('tool_executions').upsert({ job_id: jobId, student_id: studentId, ...ex }, { onConflict: 'job_id,seq', ignoreDuplicates: true }), 'saveToolExecution');
  }
  async insertAudit(a: AuditInsert) {
    must(await this.db.from('audit_log').insert(a), 'insertAudit');
  }
  async insertModelUsage(u: ModelUsage) {
    must(await this.db.from('model_usage').insert(u), 'insertModelUsage');
  }

  async insertTask(studentId: string, title: string, idempotencyKey: string) {
    const rows = await this.rpc<{ id: string; created: boolean }[]>('insert_task', { p_student: studentId, p_title: title, p_key: idempotencyKey });
    return rows[0]!;
  }
  async listTasks(studentId: string, limit: number) {
    return must(await this.db.from('tasks').select('id, title, status, due_at, created_at').eq('student_id', studentId).order('created_at').limit(limit), 'listTasks') as Task[];
  }
  async confirmedFacts(studentId: string) {
    return must(await this.db.from('profile_facts').select('key, value').eq('student_id', studentId).eq('status', 'confirmed'), 'confirmedFacts') as { key: string; value: string }[];
  }

  async getStudent(studentId: string) {
    return must(await this.db.from('students').select('id, wa_phone, name, status, signup_wa_message_id').eq('id', studentId).maybeSingle(), 'getStudent') as Student | null;
  }
  async listFacts(studentId: string) {
    return must(await this.db.from('profile_facts').select('key, value, status, source').eq('student_id', studentId).order('key'), 'listFacts') as Fact[];
  }
  async suggestFact(studentId: string, key: string, value: string, source: string) {
    const cur = must(await this.db.from('profile_facts').select('status').eq('student_id', studentId).eq('key', key).maybeSingle(), 'suggestFact') as { status: string } | null;
    if (cur?.status === 'confirmed') return;
    must(await this.db.from('profile_facts').upsert({ student_id: studentId, key, value, source, status: 'suggested' }, { onConflict: 'student_id,key' }), 'suggestFact');
  }
  async confirmFact(studentId: string, key: string, value: string, source: string) {
    must(await this.db.from('profile_facts').upsert({ student_id: studentId, key, value, source, status: 'confirmed' }, { onConflict: 'student_id,key' }), 'confirmFact');
  }
  async deleteFact(studentId: string, key: string, onlySuggested: boolean) {
    let q = this.db.from('profile_facts').delete().eq('student_id', studentId).eq('key', key);
    if (onlySuggested) q = q.eq('status', 'suggested');
    return (must(await q.select('key'), 'deleteFact') as unknown[]).length > 0;
  }

  async createApproval(a: ApprovalInsert) {
    if (a.idempotency_key) {
      const existing = must(await this.db.from('approvals').select('id').eq('student_id', a.student_id).eq('idempotency_key', a.idempotency_key).maybeSingle(), 'createApproval') as { id: string } | null;
      if (existing) return existing.id;
    }
    return (must(await this.db.from('approvals').insert(a).select('id').single(), 'createApproval') as { id: string }).id;
  }
  async getApproval(id: string, studentId: string) {
    return must(await this.db.from('approvals').select(APPROVAL_COLS).eq('id', id).eq('student_id', studentId).maybeSingle(), 'getApproval') as ApprovalRow | null;
  }
  async latestApproval(studentId: string) {
    return must(await this.db.from('approvals').select(APPROVAL_COLS).eq('student_id', studentId).order('created_at', { ascending: false }).limit(1).maybeSingle(), 'latestApproval') as ApprovalRow | null;
  }
  async listPendingApprovals(studentId: string) {
    return must(
      await this.db.from('approvals').select(APPROVAL_COLS).eq('student_id', studentId).eq('status', 'pending').gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false }),
      'listPendingApprovals',
    ) as ApprovalRow[];
  }
  async decideApproval(id: string, studentId: string, hash: string, decision: Decision, waMessageId: string) {
    const rows = await this.rpc<{ status: string; kind: string; replayed: boolean }[]>('decide_approval', { p_id: id, p_student: studentId, p_hash: hash, p_decision: decision, p_wa_message_id: waMessageId });
    return rows?.[0] ?? null;
  }
  async markCardShown(approvalId: string, studentId: string, waMessageId: string) {
    must(await this.db.from('approvals').update({ card_wa_message_id: waMessageId, shown_at: new Date().toISOString() }).eq('id', approvalId).eq('student_id', studentId), 'markCardShown');
  }
  lapseStaleEdits() {
    return this.rpc<number>('lapse_stale_edits', {});
  }
  async captureEdit(studentId: string, text: string, waMessageId: string) {
    const rows = await this.rpc<ApprovalRow[]>('capture_edit', { p_student: studentId, p_text: text, p_wa_message_id: waMessageId });
    return rows?.[0] ?? null;
  }
  async consumeApproval(id: string, studentId: string, tool: string, payloadHash: string) {
    const rows = await this.rpc<Approval[]>('consume_approval', { p_id: id, p_student: studentId, p_tool: tool, p_hash: payloadHash });
    return rows?.[0] ?? null;
  }
  async consumedWithoutResult(id: string, studentId: string, tool: string, payloadHash: string) {
    const r = must(await this.db.from('approvals').select('id').eq('id', id).eq('student_id', studentId).eq('tool', tool).eq('payload_hash', payloadHash).eq('status', 'consumed').is('result', null).maybeSingle(), 'consumedWithoutResult');
    return !!r;
  }
  async setApprovalResult(id: string, studentId: string, result: unknown) {
    must(await this.db.from('approvals').update({ result }).eq('id', id).eq('student_id', studentId), 'setApprovalResult');
  }

  async enqueueOutbox(rows: OutboxInsert[]) {
    const keyed = rows.filter((r) => r.idempotency_key);
    const plain = rows.filter((r) => !r.idempotency_key);
    if (plain.length) must(await this.db.from('outbox').upsert(plain, { onConflict: 'job_id,chunk_index', ignoreDuplicates: true }), 'enqueueOutbox');
    // reminder rows have no job: on conflict (idempotency_key) do nothing
    if (keyed.length) must(await this.db.from('outbox').upsert(keyed, { onConflict: 'idempotency_key', ignoreDuplicates: true }), 'enqueueOutbox keyed');
  }
  async claimOutbox(leaseSeconds: number) {
    const rows = await this.rpc<OutboxRow[]>('claim_outbox', { p_lease_seconds: leaseSeconds });
    return rows?.[0] ?? null;
  }
  async updateOutbox(id: string, patch: OutboxPatch) {
    const { retry_in_seconds, ...rest } = patch;
    const row: Record<string, unknown> = { ...rest, lease_expires_at: null, updated_at: new Date().toISOString() };
    if (retry_in_seconds !== undefined) row.available_at = new Date(Date.now() + retry_in_seconds * 1000).toISOString();
    must(await this.db.from('outbox').update(row).eq('id', id), 'updateOutbox');
  }
  async earlierPartPending(row: OutboxRow) {
    if (row.job_id === null) return false;
    const r = await this.db.from('outbox').select('id', { count: 'exact', head: true }).eq('job_id', row.job_id).lt('chunk_index', row.chunk_index).in('status', ['queued', 'sending']);
    if (r.error) throw new Error(`earlierPartPending: ${r.error.message}`);
    return (r.count ?? 0) > 0;
  }
  async deferOutbox(id: string, seconds: number) {
    // the row is leased by this sender: read its attempts, then give the one this claim used back
    const r = must(await this.db.from('outbox').select('attempts').eq('id', id).single(), 'deferOutbox read') as { attempts: number };
    must(await this.db.from('outbox').update({ status: 'queued', attempts: Math.max(0, r.attempts - 1), lease_expires_at: null, available_at: new Date(Date.now() + seconds * 1000).toISOString(), updated_at: new Date().toISOString() }).eq('id', id), 'deferOutbox');
  }
  async expireStuckSending() {
    return (await this.rpc<OutboxRow[]>('expire_stuck_sending', {})) ?? [];
  }
  applyDeliveryStatus(waMessageId: string, status: 'sent' | 'delivered' | 'read' | 'failed') {
    return this.rpc<boolean>('apply_delivery_status', { p_wa_message_id: waMessageId, p_status: status });
  }
  async isActiveStudentPhone(phone: string) {
    return !!(await this.findActiveStudentByPhone(phone));
  }

  async insertConnectToken(tokenHash: string, studentId: string, expiresAt: string) {
    must(await this.db.from('connect_tokens').insert({ token_hash: tokenHash, student_id: studentId, purpose: 'google_connect', expires_at: expiresAt }), 'insertConnectToken');
  }
  async redeemConnectToken(tokenHash: string) {
    const rows = await this.rpc<{ student_id: string }[]>('redeem_connect_token', { p_hash: tokenHash });
    return rows?.[0] ? { student_id: rows[0].student_id } : null;
  }
  async insertOAuthState(stateHash: string, studentId: string, verifierEnc: Buffer, expiresAt: string) {
    must(await this.db.from('oauth_states').insert({ state_hash: stateHash, student_id: studentId, code_verifier_enc: toBytea(verifierEnc), expires_at: expiresAt }), 'insertOAuthState');
  }
  async redeemOAuthState(stateHash: string) {
    const rows = await this.rpc<{ student_id: string; code_verifier_enc: string }[]>('redeem_oauth_state', { p_hash: stateHash });
    const r = rows?.[0];
    return r ? { student_id: r.student_id, code_verifier_enc: fromBytea(r.code_verifier_enc)! } : null;
  }
  async upsertOAuthTokens(t: OAuthTokens) {
    must(
      await this.db.from('oauth_tokens').upsert(
        { ...t, enc_refresh_token: toBytea(t.enc_refresh_token), enc_access_token: t.enc_access_token ? toBytea(t.enc_access_token) : null, updated_at: new Date().toISOString() },
        { onConflict: 'student_id,provider' },
      ),
      'upsertOAuthTokens',
    );
  }
  async getOAuthTokens(studentId: string, provider: 'google') {
    const r = must(
      await this.db.from('oauth_tokens').select('student_id, provider, scopes, enc_refresh_token, enc_access_token, access_expires_at, google_sub, google_email').eq('student_id', studentId).eq('provider', provider).maybeSingle(),
      'getOAuthTokens',
    ) as (Omit<OAuthTokens, 'enc_refresh_token' | 'enc_access_token'> & { enc_refresh_token: string; enc_access_token: string | null }) | null;
    return r ? { ...r, enc_refresh_token: fromBytea(r.enc_refresh_token)!, enc_access_token: fromBytea(r.enc_access_token) } : null;
  }
  async updateOAuthAccess(studentId: string, provider: 'google', encAccess: Buffer, accessExpiresAt: string) {
    must(
      await this.db.from('oauth_tokens').update({ enc_access_token: toBytea(encAccess), access_expires_at: accessExpiresAt, updated_at: new Date().toISOString() }).eq('student_id', studentId).eq('provider', provider),
      'updateOAuthAccess',
    );
  }
  async deleteOAuthTokens(studentId: string, provider: 'google') {
    return (must(await this.db.from('oauth_tokens').delete().eq('student_id', studentId).eq('provider', provider).select('id'), 'deleteOAuthTokens') as unknown[]).length > 0;
  }

  async saveSheet(studentId: string, alias: string, spreadsheetId: string, title: string | null) {
    const before = await this.getSheetByAlias(studentId, alias);
    must(
      await this.db.from('student_sheets').upsert({ student_id: studentId, alias, spreadsheet_id: spreadsheetId, title, updated_at: new Date().toISOString() }, { onConflict: 'student_id,alias' }),
      'saveSheet',
    );
    return { replaced: !!before };
  }
  async getSheetByAlias(studentId: string, alias: string) {
    return must(await this.db.from('student_sheets').select('alias, spreadsheet_id, title, updated_at').eq('student_id', studentId).eq('alias', alias).maybeSingle(), 'getSheetByAlias') as SheetRow | null;
  }
  async listSheets(studentId: string) {
    return must(await this.db.from('student_sheets').select('alias, spreadsheet_id, title, updated_at').eq('student_id', studentId).order('alias'), 'listSheets') as SheetRow[];
  }
  async deleteSheet(studentId: string, alias: string) {
    return (must(await this.db.from('student_sheets').delete().eq('student_id', studentId).eq('alias', alias).select('id'), 'deleteSheet') as unknown[]).length > 0;
  }

  async saveForm(studentId: string, f: Omit<FormRow, 'updated_at'>) {
    const before = await this.getFormByAlias(studentId, f.alias);
    must(await this.db.from('student_forms').upsert({ student_id: studentId, ...f, updated_at: new Date().toISOString() }, { onConflict: 'student_id,alias' }), 'saveForm');
    return { replaced: !!before };
  }
  async getFormByAlias(studentId: string, alias: string) {
    return must(await this.db.from('student_forms').select(FORM_COLS).eq('student_id', studentId).eq('alias', alias).maybeSingle(), 'getFormByAlias') as FormRow | null;
  }
  async getFormByPublicId(studentId: string, publicId: string) {
    return must(await this.db.from('student_forms').select(FORM_COLS).eq('student_id', studentId).eq('form_public_id', publicId).order('updated_at', { ascending: false }).limit(1).maybeSingle(), 'getFormByPublicId') as FormRow | null;
  }
  async listForms(studentId: string) {
    return must(await this.db.from('student_forms').select(FORM_COLS).eq('student_id', studentId).order('alias'), 'listForms') as FormRow[];
  }
  async deleteForm(studentId: string, alias: string) {
    return (must(await this.db.from('student_forms').delete().eq('student_id', studentId).eq('alias', alias).select('id'), 'deleteForm') as unknown[]).length > 0;
  }
  private subIn = (studentId: string, s: SubmissionInsert) => ({ ...s, student_id: studentId, answers_enc: s.answers_enc ? toBytea(s.answers_enc) : null });
  private subOut = (r: Record<string, unknown>): FormSubmission => ({ ...(r as unknown as FormSubmission), answers_enc: fromBytea(r.answers_enc as string | null) });
  async beginSubmission(studentId: string, s: SubmissionInsert & { approval_id: string }) {
    // unique (approval_id): the insert is a no-op when a row exists, then we read whichever row won
    const ins = must(await this.db.from('form_submissions').upsert(this.subIn(studentId, s), { onConflict: 'approval_id', ignoreDuplicates: true }).select('id'), 'beginSubmission') as { id: string }[];
    const row = must(await this.db.from('form_submissions').select(SUB_COLS).eq('approval_id', s.approval_id).eq('student_id', studentId).single(), 'beginSubmission read') as Record<string, unknown>;
    return { row: this.subOut(row), created: ins.length > 0 };
  }
  async insertHandover(studentId: string, s: SubmissionInsert) {
    return this.subOut(must(await this.db.from('form_submissions').insert(this.subIn(studentId, s)).select(SUB_COLS).single(), 'insertHandover') as Record<string, unknown>);
  }
  async finishSubmission(id: string, studentId: string, patch: SubmissionPatch) {
    const p: Record<string, unknown> = { ...patch, updated_at: new Date().toISOString() };
    if ('answers_enc' in patch) p.answers_enc = patch.answers_enc ? toBytea(patch.answers_enc) : null;
    must(await this.db.from('form_submissions').update(p).eq('id', id).eq('student_id', studentId), 'finishSubmission');
  }
  async latestHandover(studentId: string, publicId: string | null) {
    let q = this.db.from('form_submissions').select(SUB_COLS).eq('student_id', studentId).eq('status', 'handed_over');
    if (publicId) q = q.eq('form_public_id', publicId);
    const r = must(await q.order('created_at', { ascending: false }).limit(1).maybeSingle(), 'latestHandover') as Record<string, unknown> | null;
    return r ? this.subOut(r) : null;
  }
  async purgeExpiredFormAnswers() {
    const rows = must(await this.db.from('form_submissions').update({ answers_enc: null, answers_expires_at: null }).lte('answers_expires_at', new Date().toISOString()).not('answers_enc', 'is', null).select('id'), 'purgeExpiredFormAnswers') as unknown[];
    return rows.length;
  }

  private asksSince = () => new Date(Date.now() - 24 * 3600_000).toISOString();
  async recordFormAsk(studentId: string, publicId: string, entryId: string, jobId: number) {
    must(await this.db.from('form_asks').upsert({ student_id: studentId, form_public_id: publicId, entry_id: entryId, job_id: jobId, skipped: false, updated_at: new Date().toISOString() }, { onConflict: 'student_id,form_public_id,entry_id' }), 'recordFormAsk');
  }
  async lastFormAsk(studentId: string, publicId: string) {
    return must(await this.db.from('form_asks').select('entry_id, job_id, skipped').eq('student_id', studentId).eq('form_public_id', publicId).gte('updated_at', this.asksSince()).order('updated_at', { ascending: false }).limit(1).maybeSingle(), 'lastFormAsk') as { entry_id: string; job_id: number; skipped: boolean } | null;
  }
  async markFormSkip(studentId: string, publicId: string, entryId: string) {
    must(await this.db.from('form_asks').update({ skipped: true, updated_at: new Date().toISOString() }).eq('student_id', studentId).eq('form_public_id', publicId).eq('entry_id', entryId), 'markFormSkip');
  }
  async listFormSkips(studentId: string, publicId: string) {
    return (must(await this.db.from('form_asks').select('entry_id').eq('student_id', studentId).eq('form_public_id', publicId).eq('skipped', true).gte('updated_at', this.asksSince()), 'listFormSkips') as { entry_id: string }[]).map((r) => r.entry_id);
  }
  async clearFormAsks(studentId: string, publicId: string) {
    must(await this.db.from('form_asks').delete().eq('student_id', studentId).eq('form_public_id', publicId), 'clearFormAsks');
  }
  async chatHistory(studentId: string, o: { before?: number; after?: number; limit: number }) {
    let q = this.db.from('messages').select('seq, direction, kind, body, meta, at').eq('student_id', studentId);
    if (o.after !== undefined) q = q.gt('seq', o.after).order('seq', { ascending: true });
    else {
      if (o.before !== undefined) q = q.lt('seq', o.before);
      q = q.order('seq', { ascending: false });
    }
    const rows = must(await q.limit(o.limit), 'chatHistory') as ChatRow[];
    return o.after !== undefined ? rows : rows.reverse();
  }
  async insertWebLoginState(stateHash: string, verifierEnc: Buffer, expiresAt: string) {
    must(await this.db.from('web_login_states').insert({ state_hash: stateHash, code_verifier_enc: toBytea(verifierEnc), expires_at: expiresAt }), 'insertWebLoginState');
  }
  async redeemWebLoginState(stateHash: string) {
    const r = (await this.rpc<{ code_verifier_enc: string }[]>('redeem_web_login_state', { p_hash: stateHash }))?.[0];
    return r ? { code_verifier_enc: fromBytea(r.code_verifier_enc)! } : null;
  }
  async findWebIdentity(googleSub: string) {
    return must(await this.db.from('web_identities').select('student_id').eq('google_sub', googleSub).maybeSingle(), 'findWebIdentity') as { student_id: string } | null;
  }
  async insertWebIdentity(googleSub: string, studentId: string, email: string) {
    must(await this.db.from('web_identities').insert({ google_sub: googleSub, student_id: studentId, email }), 'insertWebIdentity');
  }
  async findLinkCandidate(googleSub: string, email: string | null) {
    const pick = async (rows: { student_id: string }[]) => {
      for (const r of rows) {
        const taken = must(await this.db.from('web_identities').select('student_id').eq('student_id', r.student_id).maybeSingle(), 'findLinkCandidate');
        if (!taken) return r.student_id;
      }
      return null;
    };
    const bySub = must(await this.db.from('oauth_tokens').select('student_id').eq('provider', 'google').eq('google_sub', googleSub), 'findLinkCandidate') as { student_id: string }[];
    const hit = await pick(bySub);
    if (hit || !email) return hit;
    // ilike for a case-insensitive exact match: escape its wildcards
    const byEmail = must(await this.db.from('oauth_tokens').select('student_id').eq('provider', 'google').ilike('google_email', email.replace(/[\\%_]/g, '\\$&')), 'findLinkCandidate') as { student_id: string }[];
    return pick(byEmail);
  }
  async insertWebLinkOffer(tokenHash: string, o: WebLinkOffer, expiresAt: string) {
    must(await this.db.from('web_link_offers').insert({ token_hash: tokenHash, ...o, expires_at: expiresAt }), 'insertWebLinkOffer');
  }
  async peekWebLinkOffer(tokenHash: string) {
    return must(
      await this.db.from('web_link_offers').select('google_sub, email, name, candidate_student_id').eq('token_hash', tokenHash).is('used_at', null).gt('expires_at', new Date().toISOString()).maybeSingle(),
      'peekWebLinkOffer',
    ) as WebLinkOffer | null;
  }
  async redeemWebLinkOffer(tokenHash: string) {
    const r = (await this.rpc<WebLinkOffer[]>('redeem_web_link_offer', { p_hash: tokenHash }))?.[0];
    return r ? { google_sub: r.google_sub, email: r.email, name: r.name, candidate_student_id: r.candidate_student_id } : null;
  }
  async insertWebSession(tokenHash: string, studentId: string, expiresAt: string) {
    must(await this.db.from('web_sessions').insert({ token_hash: tokenHash, student_id: studentId, expires_at: expiresAt }), 'insertWebSession');
  }
  async webSessionStudent(tokenHash: string) {
    const r = must(
      await this.db.from('web_sessions').select('student_id').eq('token_hash', tokenHash).is('revoked_at', null).gt('expires_at', new Date().toISOString()).maybeSingle(),
      'webSessionStudent',
    ) as { student_id: string } | null;
    return r?.student_id ?? null;
  }
  async revokeWebSession(tokenHash: string) {
    must(await this.db.from('web_sessions').update({ revoked_at: new Date().toISOString() }).eq('token_hash', tokenHash).is('revoked_at', null), 'revokeWebSession');
  }
  async messageText(studentId: string, waMessageId: string) {
    const r = must(await this.db.from('messages').select('body').eq('student_id', studentId).eq('wa_message_id', waMessageId).eq('direction', 'in').maybeSingle(), 'messageText') as { body: string | null } | null;
    return r?.body ?? null;
  }

  async saveFormReview(studentId: string, publicId: string, r: FormReview) {
    must(await this.db.from('form_reviews').upsert({ student_id: studentId, form_public_id: publicId, ...r, answers_enc: r.answers_enc ? toBytea(r.answers_enc) : null, updated_at: new Date().toISOString() }, { onConflict: 'student_id,form_public_id' }), 'saveFormReview');
  }
  async getFormReview(studentId: string, publicId: string) {
    const r = must(await this.db.from('form_reviews').select('fingerprint, answers_hash, answers_enc, job_id').eq('student_id', studentId).eq('form_public_id', publicId).gte('updated_at', this.asksSince()).maybeSingle(), 'getFormReview') as (Omit<FormReview, 'answers_enc'> & { answers_enc: string | null }) | null;
    return r ? { ...r, answers_enc: fromBytea(r.answers_enc) } : null;
  }
  async clearFormReview(studentId: string, publicId: string) {
    must(await this.db.from('form_reviews').delete().eq('student_id', studentId).eq('form_public_id', publicId), 'clearFormReview');
  }

  async createReminder(studentId: string, r: Pick<ReminderRow, 'title' | 'due_at' | 'source' | 'source_ref'>, sends: { lead_minutes: number; send_at: string }[]) {
    const find = async () =>
      r.source_ref
        ? (must(await this.db.from('reminders').select('id').eq('student_id', studentId).eq('source', r.source).eq('source_ref', r.source_ref).eq('due_at', r.due_at).maybeSingle(), 'createReminder find') as { id: string } | null)
        : null;
    const existing = await find();
    if (existing) return { id: existing.id, created: false };
    const ins = await this.db.from('reminders').insert({ student_id: studentId, ...r }).select('id').single();
    if (ins.error?.code === '23505') return { id: (await find())!.id, created: false }; // a concurrent rescan won
    const id = (must(ins as Res<{ id: string }>, 'createReminder') as { id: string }).id;
    if (sends.length) must(await this.db.from('reminder_sends').upsert(sends.map((s) => ({ reminder_id: id, ...s })), { onConflict: 'reminder_id,lead_minutes', ignoreDuplicates: true }), 'createReminder sends');
    return { id, created: true };
  }
  async listReminders(studentId: string) {
    return must(await this.db.from('reminders').select(`${REMINDER_COLS}, sends:reminder_sends(${SEND_COLS})`).eq('student_id', studentId).eq('status', 'active').order('due_at'), 'listReminders') as (ReminderRow & { sends: SendRow[] })[];
  }
  async countActiveReminders(studentId: string) {
    const r = await this.db.from('reminders').select('id', { count: 'exact', head: true }).eq('student_id', studentId).eq('status', 'active');
    if (r.error) throw new Error(`countActiveReminders: ${r.error.message}`);
    return r.count ?? 0;
  }
  async cancelReminder(studentId: string, id: string) {
    return (must(await this.db.from('reminders').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('id', id).eq('student_id', studentId).eq('status', 'active').select('id'), 'cancelReminder') as unknown[]).length > 0;
  }
  async getReminder(id: string) {
    return must(await this.db.from('reminders').select(REMINDER_COLS).eq('id', id).maybeSingle(), 'getReminder') as ReminderRow | null;
  }
  async claimDueSends(limit: number, _now: Date) {
    return this.rpc<SendRow[]>('claim_due_reminder_sends', { p_limit: limit });
  }
  async completeReminderIfFinished(reminderId: string) {
    const open = await this.db.from('reminder_sends').select('id', { count: 'exact', head: true }).eq('reminder_id', reminderId).in('state', ['pending', 'claimed']);
    if (open.error) throw new Error(`completeReminderIfFinished: ${open.error.message}`);
    if ((open.count ?? 0) > 0) return false;
    return (must(await this.db.from('reminders').update({ status: 'done', updated_at: new Date().toISOString() }).eq('id', reminderId).eq('status', 'active').select('id'), 'completeReminderIfFinished') as unknown[]).length > 0;
  }
  async markSendResult(sendId: string, patch: Partial<Pick<SendRow, 'state' | 'reason' | 'attempts' | 'retry_at' | 'sent_at'>>) {
    must(await this.db.from('reminder_sends').update(patch).eq('id', sendId), 'markSendResult');
  }
  async saveDeadlineScan(studentId: string, candidates: ScanCandidate[], expiresAt: string) {
    return (must(await this.db.from('deadline_scans').insert({ student_id: studentId, candidates, expires_at: expiresAt }).select('id').single(), 'saveDeadlineScan') as { id: string }).id;
  }
  async latestOpenDeadlineScan(studentId: string, now: Date) {
    const r = must(await this.db.from('deadline_scans').select('id, student_id, candidates, offer_open, expires_at').eq('student_id', studentId).order('created_at', { ascending: false }).limit(1).maybeSingle(), 'latestOpenDeadlineScan') as DeadlineScan | null;
    return r && r.offer_open && Date.parse(r.expires_at) > now.getTime() ? r : null;
  }
  async closeDeadlineScan(id: string, studentId: string) {
    must(await this.db.from('deadline_scans').update({ offer_open: false }).eq('id', id).eq('student_id', studentId), 'closeDeadlineScan');
  }
  async setRemindersOptedOut(studentId: string, optedOut: boolean) {
    must(await this.db.from('students').update({ reminders_opted_out: optedOut }).eq('id', studentId), 'setRemindersOptedOut');
  }
  async remindersOptedOut(studentId: string) {
    return !!(must(await this.db.from('students').select('reminders_opted_out').eq('id', studentId).maybeSingle(), 'remindersOptedOut') as { reminders_opted_out: boolean } | null)?.reminders_opted_out;
  }
  private lpuOut = (r: Record<string, unknown>): LpuConnection => ({ ...(r as unknown as LpuConnection), login_ref_enc: fromBytea(r.login_ref_enc as string)! });
  async getLpuConnection(studentId: string) {
    const r = must(await this.db.from('lpu_live_connections').select('*').eq('student_id', studentId).maybeSingle(), 'getLpuConnection') as Record<string, unknown> | null;
    return r ? this.lpuOut(r) : null;
  }
  async lpuIdTaken(lpuIdHash: string, studentId: string) {
    return (must(await this.db.from('lpu_live_connections').select('student_id').eq('lpu_id_hash', lpuIdHash).neq('student_id', studentId).limit(1), 'lpuIdTaken') as unknown[]).length > 0;
  }
  async saveLpuConnection(studentId: string, loginRefEnc: Buffer, lpuIdHash: string, at: Date) {
    if (await this.lpuIdTaken(lpuIdHash, studentId)) return 'taken' as const;
    const old = await this.getLpuConnection(studentId);
    const same = old && old.lpu_id_hash === lpuIdHash;
    const t = at.toISOString();
    const r = await this.db.from('lpu_live_connections').upsert({
      student_id: studentId, login_ref_enc: toBytea(loginRefEnc), lpu_id_hash: lpuIdHash, status: 'connected', last_ok_at: t,
      alerts_on: same ? old.alerts_on : false, last_seen_at: same ? old.last_seen_at : null, last_seen_hash: same ? old.last_seen_hash : null, last_alert_check_at: same ? old.last_alert_check_at : null, updated_at: t,
    }, { onConflict: 'student_id' });
    if (r.error?.code === '23505') return 'taken' as const; // the unique hash, raced by another student
    must(r, 'saveLpuConnection');
    return 'saved' as const;
  }
  async setLpuStatus(studentId: string, status: LpuConnection['status']) {
    return (must(await this.db.from('lpu_live_connections').update({ status, updated_at: new Date().toISOString() }).eq('student_id', studentId).neq('status', status).select('student_id'), 'setLpuStatus') as unknown[]).length > 0;
  }
  async markLpuOk(studentId: string, at: Date) {
    must(await this.db.from('lpu_live_connections').update({ last_ok_at: at.toISOString(), updated_at: new Date().toISOString() }).eq('student_id', studentId), 'markLpuOk');
  }
  async setLpuAlerts(studentId: string, on: boolean) {
    return (must(await this.db.from('lpu_live_connections').update({ alerts_on: on, updated_at: new Date().toISOString() }).eq('student_id', studentId).select('student_id'), 'setLpuAlerts') as unknown[]).length > 0;
  }
  async setLpuSeen(studentId: string, at: string, hash: string) {
    must(await this.db.from('lpu_live_connections').update({ last_seen_at: at, last_seen_hash: hash, updated_at: new Date().toISOString() }).eq('student_id', studentId), 'setLpuSeen');
  }
  async claimLpuAlertChecks(now: Date, minIntervalMinutes: number, limit: number) {
    // shortcut: select-then-stamp, not a locked claim; fine for one scheduler process, needs an RPC if several run
    const before = new Date(now.getTime() - minIntervalMinutes * 60_000).toISOString();
    const rows = must(await this.db.from('lpu_live_connections').select('*').eq('alerts_on', true).eq('status', 'connected').or(`last_alert_check_at.is.null,last_alert_check_at.lte.${before}`).order('last_alert_check_at', { ascending: true, nullsFirst: true }).limit(limit), 'claimLpuAlertChecks') as Record<string, unknown>[];
    const claimed: LpuConnection[] = [];
    for (const r of rows) {
      const q = this.db.from('lpu_live_connections').update({ last_alert_check_at: now.toISOString() }).eq('student_id', r.student_id as string);
      const won = must(await (r.last_alert_check_at ? q.eq('last_alert_check_at', r.last_alert_check_at as string) : q.is('last_alert_check_at', null)).select('student_id'), 'claimLpuAlertChecks stamp') as unknown[];
      if (won.length) claimed.push(this.lpuOut(r));
    }
    return claimed;
  }
  async deleteLpuConnection(studentId: string) {
    return (must(await this.db.from('lpu_live_connections').delete().eq('student_id', studentId).select('student_id'), 'deleteLpuConnection') as unknown[]).length > 0;
  }

  async lastInboundAt(studentId: string) {
    const r = must(await this.db.from('messages').select('at').eq('student_id', studentId).eq('direction', 'in').order('at', { ascending: false }).limit(1).maybeSingle(), 'lastInboundAt') as { at: string } | null;
    return r?.at ?? null;
  }

  private draftOut = (r: Record<string, unknown>): EmailDraftRow => ({ ...(r as unknown as EmailDraftRow), body_enc: fromBytea(r.body_enc as string)! });
  async recordMediaAudit(r: { student_id: string; kind: 'image' | 'voice'; mime: string | null; bytes: number; outcome: string }) {
    must(await this.db.from('media_audit').insert(r), 'recordMediaAudit');
  }
  async putImageContext(studentId: string, extractEnc: Buffer, expiresAt: string) {
    must(await this.db.from('image_context').upsert({ student_id: studentId, extract_enc: toBytea(extractEnc), expires_at: expiresAt, created_at: new Date().toISOString() }, { onConflict: 'student_id' }), 'putImageContext');
  }
  async getImageContext(studentId: string, now: Date) {
    const rows = must(await this.db.from('image_context').select('extract_enc').eq('student_id', studentId).gt('expires_at', now.toISOString()).limit(1), 'getImageContext') as { extract_enc: string }[];
    return fromBytea(rows[0]?.extract_enc ?? null);
  }
  async putJobResults(studentId: string, results: { url: string; title: string; snippet: string; domain: string }[], expiresAt: string) {
    must(await this.db.from('job_results').upsert({ student_id: studentId, results, expires_at: expiresAt, created_at: new Date().toISOString() }, { onConflict: 'student_id' }), 'putJobResults');
  }
  async getJobResults(studentId: string, now: Date) {
    const rows = must(await this.db.from('job_results').select('results').eq('student_id', studentId).gt('expires_at', now.toISOString()).limit(1), 'getJobResults') as { results: { url: string; title: string; snippet: string; domain: string }[] }[];
    return rows[0]?.results ?? null;
  }
  async putPendingTranscript(studentId: string, transcriptEnc: Buffer, language: string | null, expiresAt: string) {
    must(await this.db.from('voice_pending').upsert({ student_id: studentId, transcript_enc: toBytea(transcriptEnc), language, expires_at: expiresAt, created_at: new Date().toISOString() }, { onConflict: 'student_id' }), 'putPendingTranscript');
  }
  async takePendingTranscript(studentId: string, now: Date) {
    const rows = must(await this.db.from('voice_pending').delete().eq('student_id', studentId).select('transcript_enc, language, expires_at'), 'takePendingTranscript') as { transcript_enc: string; language: string | null; expires_at: string }[];
    const r = rows[0];
    return r && Date.parse(r.expires_at) > now.getTime() ? { transcript_enc: fromBytea(r.transcript_enc)!, language: r.language } : null;
  }
  private eventOut(r: Record<string, unknown>): CalendarEventRow {
    return { ...(r as CalendarEventRow), title_enc: fromBytea(r.title_enc as string)! };
  }
  async beginCalendarEvent(studentId: string, e: CalendarEventInsert) {
    const ins = must(await this.db.from('calendar_events').upsert({ ...e, student_id: studentId, title_enc: toBytea(e.title_enc) }, { onConflict: 'idempotency_key', ignoreDuplicates: true }).select('id'), 'beginCalendarEvent') as { id: string }[];
    const row = must(await this.db.from('calendar_events').select(EVENT_COLS).eq('idempotency_key', e.idempotency_key).eq('student_id', studentId).single(), 'beginCalendarEvent read') as Record<string, unknown>;
    return { row: this.eventOut(row), created: ins.length > 0 };
  }
  private async eventPatch(id: string, studentId: string, p: Record<string, unknown>, what: string) {
    must(await this.db.from('calendar_events').update({ ...p, updated_at: new Date().toISOString() }).eq('id', id).eq('student_id', studentId), what);
  }
  async markCalendarEventCreated(id: string, studentId: string, htmlLink: string | null) {
    await this.eventPatch(id, studentId, { state: 'created', lease_until: null, html_link: htmlLink }, 'markCalendarEventCreated');
  }
  async markCalendarEventNeedsCheck(id: string, studentId: string) {
    await this.eventPatch(id, studentId, { state: 'needs_check', lease_until: null }, 'markCalendarEventNeedsCheck');
  }
  async markCalendarEventFailed(id: string, studentId: string) {
    await this.eventPatch(id, studentId, { state: 'failed', lease_until: null }, 'markCalendarEventFailed');
  }
  async findCreatedEventByHash(studentId: string, contentHash: string) {
    const r = must(await this.db.from('calendar_events').select(EVENT_COLS).eq('student_id', studentId).eq('content_hash', contentHash).eq('state', 'created').order('created_at', { ascending: false }).limit(1).maybeSingle(), 'findCreatedEventByHash') as Record<string, unknown> | null;
    return r ? this.eventOut(r) : null;
  }
  async countEventsToday(studentId: string, now: Date) {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
    const start = new Date(`${day}T00:00:00+05:30`).toISOString();
    const end = new Date(Date.parse(start) + 86_400_000).toISOString();
    const r = await this.db.from('calendar_events').select('id', { count: 'exact', head: true }).eq('student_id', studentId).neq('state', 'failed').gte('created_at', start).lt('created_at', end);
    if (r.error) throw new Error(`countEventsToday: ${r.error.message}`);
    return r.count ?? 0;
  }
  async beginEmailDraft(studentId: string, d: EmailDraftInsert) {
    const ins = must(await this.db.from('email_drafts').upsert({ ...d, student_id: studentId, body_enc: toBytea(d.body_enc) }, { onConflict: 'idempotency_key', ignoreDuplicates: true }).select('id'), 'beginEmailDraft') as { id: string }[];
    const row = must(await this.db.from('email_drafts').select(DRAFT_COLS).eq('idempotency_key', d.idempotency_key).eq('student_id', studentId).single(), 'beginEmailDraft read') as Record<string, unknown>;
    return { row: this.draftOut(row), created: ins.length > 0 };
  }
  private async draftPatch(id: string, studentId: string, p: Record<string, unknown>, what: string) {
    must(await this.db.from('email_drafts').update({ ...p, updated_at: new Date().toISOString() }).eq('id', id).eq('student_id', studentId), what);
  }
  async markEmailDraftCreated(id: string, studentId: string, ids: { gmail_draft_id: string; gmail_message_id: string }) {
    await this.draftPatch(id, studentId, { state: 'created', lease_until: null, ...ids }, 'markEmailDraftCreated');
  }
  async markEmailDraftNeedsCheck(id: string, studentId: string) {
    await this.draftPatch(id, studentId, { state: 'needs_check', lease_until: null }, 'markEmailDraftNeedsCheck');
  }
  async markEmailDraftFailed(id: string, studentId: string) {
    await this.draftPatch(id, studentId, { state: 'failed', lease_until: null }, 'markEmailDraftFailed');
  }
  async findCreatedDraftByHash(studentId: string, contentHash: string) {
    const r = must(await this.db.from('email_drafts').select(DRAFT_COLS).eq('student_id', studentId).eq('content_hash', contentHash).eq('state', 'created').order('created_at', { ascending: false }).limit(1).maybeSingle(), 'findCreatedDraftByHash') as Record<string, unknown> | null;
    return r ? this.draftOut(r) : null;
  }
  async countDraftsToday(studentId: string, now: Date) {
    // the IST calendar day of `now`: midnight IST is 18:30 UTC the day before
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
    const start = new Date(`${day}T00:00:00+05:30`).toISOString();
    const end = new Date(Date.parse(start) + 86_400_000).toISOString();
    const r = await this.db.from('email_drafts').select('id', { count: 'exact', head: true }).eq('student_id', studentId).neq('state', 'failed').gte('created_at', start).lt('created_at', end);
    if (r.error) throw new Error(`countDraftsToday: ${r.error.message}`);
    return r.count ?? 0;
  }
  private istDayRange(now: Date) {
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
    const start = new Date(`${day}T00:00:00+05:30`).toISOString();
    return { start, end: new Date(Date.parse(start) + 86_400_000).toISOString() };
  }
  async listCreatedDrafts(studentId: string, limit: number) {
    const rows = must(await this.db.from('email_drafts').select(DRAFT_COLS).eq('student_id', studentId).eq('state', 'created').order('created_at', { ascending: false }).limit(limit), 'listCreatedDrafts') as Record<string, unknown>[];
    return rows.map((r) => this.draftOut(r));
  }
  private sendOut = (r: Record<string, unknown>): EmailSendRow => ({ ...(r as unknown as EmailSendRow), to_email_enc: fromBytea(r.to_email_enc as string)!, subject_enc: fromBytea(r.subject_enc as string)! });
  async beginEmailSend(studentId: string, e: EmailSendInsert) {
    const ins = must(await this.db.from('email_sends').upsert({ ...e, student_id: studentId, to_email_enc: toBytea(e.to_email_enc), subject_enc: toBytea(e.subject_enc) }, { onConflict: 'idempotency_key', ignoreDuplicates: true }).select('id'), 'beginEmailSend') as { id: string }[];
    const row = must(await this.db.from('email_sends').select(SEND_ROW_COLS).eq('idempotency_key', e.idempotency_key).eq('student_id', studentId).single(), 'beginEmailSend read') as Record<string, unknown>;
    return { row: this.sendOut(row), created: ins.length > 0 };
  }
  async getEmailSend(id: string, studentId: string) {
    const r = must(await this.db.from('email_sends').select(SEND_ROW_COLS).eq('id', id).eq('student_id', studentId).maybeSingle(), 'getEmailSend') as Record<string, unknown> | null;
    return r ? this.sendOut(r) : null;
  }
  async getEmailSendByApproval(studentId: string, approvalId: string) {
    const r = must(await this.db.from('email_sends').select(SEND_ROW_COLS).eq('student_id', studentId).eq('idempotency_key', `gmail_send:${approvalId}`).maybeSingle(), 'getEmailSendByApproval') as Record<string, unknown> | null;
    return r ? this.sendOut(r) : null;
  }
  async findSendByHash(studentId: string, contentHash: string) {
    const r = must(await this.db.from('email_sends').select(SEND_ROW_COLS).eq('student_id', studentId).eq('content_hash', contentHash).neq('state', 'failed_before_send').order('created_at', { ascending: false }).limit(1).maybeSingle(), 'findSendByHash') as Record<string, unknown> | null;
    return r ? this.sendOut(r) : null;
  }
  /** Conditional on the current state, like the 0012 trigger: returns whether a row moved. */
  private async sendMove(id: string, studentId: string, from: string[], p: Record<string, unknown>, what: string, extra?: (q: any) => any) {
    let q = this.db.from('email_sends').update({ ...p, updated_at: new Date().toISOString() }).eq('id', id).eq('student_id', studentId).in('state', from);
    if (extra) q = extra(q);
    return (must(await q.select('id'), what) as unknown[]).length > 0;
  }
  async setSendDraftId(id: string, studentId: string, draftId: string) {
    await this.sendMove(id, studentId, ['drafting'], { gmail_draft_id: draftId }, 'setSendDraftId');
  }
  async markSending(id: string, studentId: string) {
    return this.sendMove(id, studentId, ['drafting'], { state: 'sending' }, 'markSending', (q) => q.not('gmail_draft_id', 'is', null));
  }
  async markSent(id: string, studentId: string, messageId: string) {
    await this.sendMove(id, studentId, ['sending'], { state: 'sent', gmail_message_id: messageId, reason: null }, 'markSent');
  }
  async markUnknown(id: string, studentId: string, reason: string) {
    await this.sendMove(id, studentId, ['sending'], { state: 'unknown', reason }, 'markUnknown');
  }
  async markFailedBeforeSend(id: string, studentId: string, reason: string) {
    await this.sendMove(id, studentId, ['drafting', 'sending'], { state: 'failed_before_send', reason }, 'markFailedBeforeSend');
  }
  async countSendsToday(studentId: string, now: Date) {
    const { start, end } = this.istDayRange(now);
    const r = await this.db.from('email_sends').select('id', { count: 'exact', head: true }).eq('student_id', studentId).neq('state', 'failed_before_send').gte('created_at', start).lt('created_at', end);
    if (r.error) throw new Error(`countSendsToday: ${r.error.message}`);
    return r.count ?? 0;
  }
  async putInboxResults(studentId: string, itemsEnc: Buffer, expiresAt: string) {
    must(await this.db.from('inbox_results').upsert({ student_id: studentId, items_enc: toBytea(itemsEnc), expires_at: expiresAt, created_at: new Date().toISOString() }, { onConflict: 'student_id' }), 'putInboxResults');
  }
  async getInboxResults(studentId: string, now: Date) {
    const rows = must(await this.db.from('inbox_results').select('items_enc, expires_at').eq('student_id', studentId).gt('expires_at', now.toISOString()).limit(1), 'getInboxResults') as { items_enc: string; expires_at: string }[];
    return rows[0] ? { items_enc: fromBytea(rows[0].items_enc)!, expires_at: rows[0].expires_at } : null;
  }
  async scheduleFollowup(studentId: string, emailSendId: string, dueAt: string) {
    const ins = must(await this.db.from('email_followups').upsert({ student_id: studentId, email_send_id: emailSendId, due_at: dueAt }, { onConflict: 'email_send_id', ignoreDuplicates: true }).select('id'), 'scheduleFollowup') as { id: string }[];
    if (ins[0]) return { id: ins[0].id, created: true };
    const r = must(await this.db.from('email_followups').select('id').eq('email_send_id', emailSendId).single(), 'scheduleFollowup read') as { id: string };
    return { id: r.id, created: false };
  }
  async claimDueFollowups(limit: number, _now: Date, leaseSeconds: number) {
    return this.rpc<FollowupRow[]>('claim_due_followups', { p_limit: limit, p_lease_seconds: leaseSeconds });
  }
  private async fu(id: string, p: Record<string, unknown>, what: string) {
    must(await this.db.from('email_followups').update({ ...p, updated_at: new Date().toISOString() }).eq('id', id), what);
  }
  async rescheduleFollowup(id: string, dueAt: string, reason: string | null) {
    await this.fu(id, { state: 'scheduled', due_at: dueAt, lease_until: null, reason }, 'rescheduleFollowup');
  }
  async markFollowupReplied(id: string) {
    await this.fu(id, { state: 'replied', lease_until: null, reason: null }, 'markFollowupReplied');
  }
  async markFollowupProposed(id: string, at: Date) {
    await this.fu(id, { state: 'proposed', lease_until: null, proposed_at: at.toISOString(), reason: null }, 'markFollowupProposed');
  }
  async markFollowupSkipped(id: string, reason: string) {
    await this.fu(id, { state: 'skipped', lease_until: null, reason }, 'markFollowupSkipped');
  }
  async markFollowupDone(id: string) {
    await this.fu(id, { state: 'done', lease_until: null }, 'markFollowupDone');
  }
  async wakeHeldFollowups(studentId: string, now: Date) {
    const rows = must(await this.db.from('email_followups').update({ due_at: now.toISOString(), reason: null, updated_at: now.toISOString() }).eq('student_id', studentId).eq('state', 'scheduled').eq('reason', 'waiting_for_inbound').select('id'), 'wakeHeldFollowups') as unknown[];
    return rows.length;
  }
  async expireFollowupProposals(now: Date) {
    const rows = must(await this.db.from('email_followups').update({ state: 'skipped', reason: 'no_answer_48h', updated_at: now.toISOString() }).eq('state', 'proposed').lte('proposed_at', new Date(now.getTime() - 48 * 3600_000).toISOString()).select('id'), 'expireFollowupProposals') as unknown[];
    return rows.length;
  }
  async latestFollowup(studentId: string, states: FollowupState[]) {
    return must(await this.db.from('email_followups').select(FOLLOWUP_COLS).eq('student_id', studentId).in('state', states).order('created_at', { ascending: false }).limit(1).maybeSingle(), 'latestFollowup') as FollowupRow | null;
  }
  async skipOpenFollowups(studentId: string, reason: string) {
    const rows = must(await this.db.from('email_followups').update({ state: 'skipped', lease_until: null, reason, updated_at: new Date().toISOString() }).eq('student_id', studentId).in('state', ['scheduled', 'checking', 'proposed']).select('id'), 'skipOpenFollowups') as unknown[];
    return rows.length;
  }
  async setFollowupsOptedOut(studentId: string, optedOut: boolean) {
    must(await this.db.from('students').update({ followups_opt_out: optedOut }).eq('id', studentId), 'setFollowupsOptedOut');
  }
  async followupsOptedOut(studentId: string) {
    return !!(must(await this.db.from('students').select('followups_opt_out').eq('id', studentId).maybeSingle(), 'followupsOptedOut') as { followups_opt_out: boolean } | null)?.followups_opt_out;
  }
}
