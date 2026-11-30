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

export type OutboxKind = 'text' | 'template' | 'signup';
export type OutboxStatus = 'queued' | 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'unknown' | 'blocked_window';
export type OutboxInsert = {
  student_id: string | null;
  job_id: number | null;
  chunk_index: number;
  to_phone: string;
  kind: OutboxKind;
  body?: string | null;
  template_name?: string | null;
  template_params?: string[] | null;
};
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
export type ApprovalInsert = {
  student_id: string;
  tool: string;
  action: string;
  target: string | null;
  canonical_payload: unknown;
  payload_hash: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  expires_at: string;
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
  getTurnState(jobId: number): Promise<{ reply_text: string; model_used: string } | null>;
  saveTurnState(jobId: number, studentId: string, replyText: string, modelUsed: string): Promise<void>;
  getToolExecution(jobId: number, seq: number): Promise<ToolExecution | null>;
  saveToolExecution(jobId: number, studentId: string, ex: ToolExecution): Promise<void>;
  insertAudit(a: AuditInsert): Promise<void>;
  insertModelUsage(u: ModelUsage): Promise<void>;

  // student-scoped data
  insertTask(studentId: string, title: string, idempotencyKey: string): Promise<{ id: string; created: boolean }>;
  listTasks(studentId: string, limit: number): Promise<Task[]>;
  confirmedFacts(studentId: string): Promise<{ key: string; value: string }[]>;

  // approvals
  createApproval(a: ApprovalInsert): Promise<string>;
  consumeApproval(id: string, studentId: string, tool: string, payloadHash: string): Promise<Approval | null>;
  setApprovalResult(id: string, studentId: string, result: unknown): Promise<void>;

  // outbox
  enqueueOutbox(rows: OutboxInsert[]): Promise<void>; // on conflict (job_id, chunk_index) do nothing
  claimOutbox(leaseSeconds: number): Promise<OutboxRow | null>;
  updateOutbox(id: string, patch: OutboxPatch): Promise<void>;
  expireStuckSending(): Promise<OutboxRow[]>; // sending past lease -> unknown
  applyDeliveryStatus(waMessageId: string, status: 'sent' | 'delivered' | 'read' | 'failed'): Promise<boolean>;
  isActiveStudentPhone(phone: string): Promise<boolean>;
}
