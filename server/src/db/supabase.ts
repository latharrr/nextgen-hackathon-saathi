/** Production Store: Supabase Postgres via the service role. Atomic steps live in SQL functions (0001_init.sql). */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { InboundEvent } from '../whatsapp/parse.js';
import type {
  Approval, ApprovalInsert, AuditInsert, HistoryMessage, Job, JobStatus, MessageInsert, ModelUsage,
  OutboxInsert, OutboxPatch, OutboxRow, Store, Student, Task, ToolExecution,
} from './store.js';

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
    return must(await this.db.from('turn_state').select('reply_text, model_used').eq('job_id', jobId).maybeSingle(), 'getTurnState') as { reply_text: string; model_used: string } | null;
  }
  async saveTurnState(jobId: number, studentId: string, replyText: string, modelUsed: string) {
    must(await this.db.from('turn_state').upsert({ job_id: jobId, student_id: studentId, reply_text: replyText, model_used: modelUsed }, { onConflict: 'job_id', ignoreDuplicates: true }), 'saveTurnState');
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

  async createApproval(a: ApprovalInsert) {
    return (must(await this.db.from('approvals').insert(a).select('id').single(), 'createApproval') as { id: string }).id;
  }
  async consumeApproval(id: string, studentId: string, tool: string, payloadHash: string) {
    const rows = await this.rpc<Approval[]>('consume_approval', { p_id: id, p_student: studentId, p_tool: tool, p_hash: payloadHash });
    return rows?.[0] ?? null;
  }
  async setApprovalResult(id: string, studentId: string, result: unknown) {
    must(await this.db.from('approvals').update({ result }).eq('id', id).eq('student_id', studentId), 'setApprovalResult');
  }

  async enqueueOutbox(rows: OutboxInsert[]) {
    must(await this.db.from('outbox').upsert(rows, { onConflict: 'job_id,chunk_index', ignoreDuplicates: true }), 'enqueueOutbox');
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
  async expireStuckSending() {
    return (await this.rpc<OutboxRow[]>('expire_stuck_sending', {})) ?? [];
  }
  applyDeliveryStatus(waMessageId: string, status: 'sent' | 'delivered' | 'read' | 'failed') {
    return this.rpc<boolean>('apply_delivery_status', { p_wa_message_id: waMessageId, p_status: status });
  }
  async isActiveStudentPhone(phone: string) {
    return !!(await this.findActiveStudentByPhone(phone));
  }
}
