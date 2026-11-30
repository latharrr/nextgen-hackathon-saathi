/**
 * In-memory Store with the same semantics as the SQL functions in supabase/migrations/0001_init.sql.
 * Each method runs with no await inside, so concurrent callers in one process see it as atomic,
 * which is what row locks give the SQL version. Used by tests and the offline simulator.
 */
import { randomUUID } from 'node:crypto';
import type { InboundEvent } from '../whatsapp/parse.js';
import type {
  Approval, ApprovalInsert, AuditInsert, HistoryMessage, Job, JobStatus, MessageInsert, ModelUsage,
  OutboxInsert, OutboxPatch, OutboxRow, Store, Student, Task, ToolExecution,
} from './store.js';

type JobRow = Job & { available_at: number; lease_expires_at: number | null; locked_by: string | null; last_error: string | null };
type OutRow = OutboxRow & { available_at: number; lease_expires_at: number | null; last_error: string | null; created_at: number };
type ApprovalRow = ApprovalInsert & { id: string; consumed_at: number | null; result: unknown };

const now = () => Date.now();
const TERMINAL: JobStatus[] = ['done', 'failed', 'dropped'];
const RANK: Record<string, number> = { queued: 0, sending: 1, unknown: 1, sent: 2, delivered: 3, read: 4 };

export class MemoryStore implements Store {
  jobs: JobRow[] = [];
  students: Student[] = [];
  codes = new Map<string, { max: number; used: number }>();
  counters = new Map<string, number>();
  messages: (MessageInsert & { id: string })[] = [];
  turnStates = new Map<number, { student_id: string; reply_text: string; model_used: string }>();
  toolExecs = new Map<string, ToolExecution & { student_id: string }>();
  audit: AuditInsert[] = [];
  usage: ModelUsage[] = [];
  tasks: (Task & { student_id: string; idempotency_key: string })[] = [];
  facts: { student_id: string; key: string; value: string; status: 'confirmed' | 'suggested' }[] = [];
  approvals: ApprovalRow[] = [];
  outbox: OutRow[] = [];
  /** Test hook: throw from enqueueInbound to simulate a DB outage. */
  failInbound = false;
  private nextJobId = 1;

  async enqueueInbound(events: InboundEvent[]) {
    if (this.failInbound) throw new Error('db down');
    for (const e of events) {
      if (this.jobs.some((j) => j.wa_message_id === e.waMessageId)) continue;
      this.jobs.push({
        id: this.nextJobId++, wa_message_id: e.waMessageId, wa_phone: e.from, wa_timestamp: e.waTimestamp, payload: e,
        status: 'queued', attempts: 0, available_at: now(), lease_expires_at: null, locked_by: null, last_error: null,
      });
    }
  }

  async claimNextJob(worker: string, leaseSeconds: number, maxAttempts: number) {
    const t = now();
    for (const j of this.jobs) {
      if (j.status === 'processing' && (j.lease_expires_at ?? 0) < t && j.attempts >= maxAttempts) {
        Object.assign(j, { status: 'failed', last_error: 'lease expired after max attempts', locked_by: null });
      }
    }
    const order = (a: JobRow, b: JobRow) => a.wa_timestamp.localeCompare(b.wa_timestamp) || a.id - b.id;
    const eligible = this.jobs
      .filter((j) =>
        (j.status === 'queued' && j.available_at <= t) ||
        (j.status === 'processing' && (j.lease_expires_at ?? 0) < t && j.attempts < maxAttempts))
      .filter((j) => {
        const same = this.jobs.filter((o) => o.wa_phone === j.wa_phone);
        const head = same.filter((o) => !TERMINAL.includes(o.status)).sort(order)[0];
        const busy = same.some((o) => o.id !== j.id && o.status === 'processing' && (o.lease_expires_at ?? 0) >= t);
        return head?.id === j.id && !busy;
      })
      .sort((a, b) => a.id - b.id);
    const j = eligible[0];
    if (!j) return null;
    Object.assign(j, { status: 'processing', locked_by: worker, lease_expires_at: t + leaseSeconds * 1000, attempts: j.attempts + 1 });
    return structuredClone(this.publicJob(j));
  }

  private publicJob(j: JobRow): Job {
    return { id: j.id, wa_message_id: j.wa_message_id, wa_phone: j.wa_phone, wa_timestamp: j.wa_timestamp, payload: j.payload, status: j.status, attempts: j.attempts };
  }

  async extendLease(jobId: number, worker: string, leaseSeconds: number) {
    const j = this.jobs.find((x) => x.id === jobId && x.locked_by === worker && x.status === 'processing');
    if (!j) return false;
    j.lease_expires_at = now() + leaseSeconds * 1000;
    return true;
  }

  async finishJob(jobId: number, worker: string, status: JobStatus, error: string | null, retryDelaySeconds: number) {
    const j = this.jobs.find((x) => x.id === jobId && x.locked_by === worker && x.status === 'processing');
    if (!j) return false;
    Object.assign(j, { status, last_error: error, locked_by: null, lease_expires_at: null });
    if (status === 'queued') j.available_at = now() + retryDelaySeconds * 1000;
    return true;
  }

  async releaseLease(jobId: number, worker: string) {
    const j = this.jobs.find((x) => x.id === jobId && x.locked_by === worker && x.status === 'processing');
    if (j) j.lease_expires_at = now() - 1;
  }

  async scrubPayload(jobId: number) {
    const j = this.jobs.find((x) => x.id === jobId);
    if (j) j.payload = {};
  }

  async findActiveStudentByPhone(phone: string) {
    return this.students.find((s) => s.wa_phone === phone && s.status === 'active') ?? null;
  }
  async createStudent(phone: string, name: string | null) {
    const existing = this.students.find((s) => s.wa_phone === phone);
    if (existing) return existing;
    const s: Student = { id: randomUUID(), wa_phone: phone, name, status: 'active' };
    this.students.push(s);
    return s;
  }
  async setStudentNameIfNull(studentId: string, name: string) {
    const s = this.students.find((x) => x.id === studentId);
    if (s && !s.name) s.name = name;
  }
  async redeemSignupCode(codeHash: string) {
    const c = this.codes.get(codeHash);
    if (!c || c.used >= c.max) return false;
    c.used++;
    return true;
  }
  async registerWithCode(codeHash: string, phone: string, name: string | null, waMessageId: string) {
    if (this.students.some((s) => s.wa_phone === phone)) return null;
    const c = this.codes.get(codeHash);
    if (!c || c.used >= c.max) return null;
    c.used++;
    const s: Student = { id: randomUUID(), wa_phone: phone, name, status: 'active', signup_wa_message_id: waMessageId };
    this.students.push(s);
    return s;
  }
  async insertSignupCodes(hashes: string[]) {
    for (const h of hashes) if (!this.codes.has(h)) this.codes.set(h, { max: 1, used: 0 });
  }
  async bumpDailyCounter(day: string, scope: string, key: string, cap: number) {
    const k = `${day}|${scope}|${key}`;
    const n = (this.counters.get(k) ?? 0) + 1;
    this.counters.set(k, n);
    return n <= cap;
  }

  async insertMessage(m: MessageInsert) {
    if (m.wa_message_id && this.messages.some((x) => x.wa_message_id === m.wa_message_id)) return;
    this.messages.push({ ...m, id: randomUUID(), at: m.at ?? new Date().toISOString() });
  }
  async recentMessages(studentId: string, excludeWaMessageId: string, limit: number): Promise<HistoryMessage[]> {
    return this.messages
      .filter((m) => m.student_id === studentId && m.wa_message_id !== excludeWaMessageId && m.body)
      .sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
      .slice(-limit)
      .map((m) => ({ direction: m.direction, body: m.body ?? '' }));
  }

  async getTurnState(jobId: number) {
    return this.turnStates.get(jobId) ?? null;
  }
  async saveTurnState(jobId: number, studentId: string, replyText: string, modelUsed: string) {
    if (!this.turnStates.has(jobId)) this.turnStates.set(jobId, { student_id: studentId, reply_text: replyText, model_used: modelUsed });
  }
  async getToolExecution(jobId: number, seq: number) {
    return this.toolExecs.get(`${jobId}:${seq}`) ?? null;
  }
  async saveToolExecution(jobId: number, studentId: string, ex: ToolExecution) {
    const k = `${jobId}:${ex.seq}`;
    if (!this.toolExecs.has(k)) this.toolExecs.set(k, { ...ex, student_id: studentId });
  }
  async insertAudit(a: AuditInsert) {
    this.audit.push(a);
  }
  async insertModelUsage(u: ModelUsage) {
    this.usage.push(u);
  }

  async insertTask(studentId: string, title: string, idempotencyKey: string) {
    const existing = this.tasks.find((t) => t.student_id === studentId && t.idempotency_key === idempotencyKey);
    if (existing) return { id: existing.id, created: false };
    const t = { id: randomUUID(), student_id: studentId, idempotency_key: idempotencyKey, title, status: 'waiting' as const, due_at: null, created_at: new Date().toISOString() };
    this.tasks.push(t);
    return { id: t.id, created: true };
  }
  async listTasks(studentId: string, limit: number): Promise<Task[]> {
    return this.tasks.filter((t) => t.student_id === studentId).slice(-limit).map(({ id, title, status, due_at, created_at }) => ({ id, title, status, due_at, created_at }));
  }
  async confirmedFacts(studentId: string) {
    return this.facts.filter((f) => f.student_id === studentId && f.status === 'confirmed').map(({ key, value }) => ({ key, value }));
  }

  async createApproval(a: ApprovalInsert) {
    const id = randomUUID();
    this.approvals.push({ ...a, id, consumed_at: null, result: null });
    return id;
  }
  async consumeApproval(id: string, studentId: string, tool: string, payloadHash: string): Promise<Approval | null> {
    const a = this.approvals.find(
      (x) => x.id === id && x.student_id === studentId && x.tool === tool && x.payload_hash === payloadHash &&
        x.status === 'approved' && Date.parse(x.expires_at) > now() && x.consumed_at === null,
    );
    if (!a) return null;
    (a as { status: string }).status = 'consumed';
    a.consumed_at = now();
    return { id: a.id, student_id: a.student_id, tool: a.tool, status: 'consumed', payload_hash: a.payload_hash };
  }
  async setApprovalResult(id: string, studentId: string, result: unknown) {
    const a = this.approvals.find((x) => x.id === id && x.student_id === studentId);
    if (a) a.result = result;
  }

  async enqueueOutbox(rows: OutboxInsert[]) {
    for (const r of rows) {
      if (r.job_id !== null && this.outbox.some((o) => o.job_id === r.job_id && o.chunk_index === r.chunk_index)) continue;
      this.outbox.push({ ...r, id: randomUUID(), status: 'queued', attempts: 0, wa_message_id: null, available_at: now(), lease_expires_at: null, last_error: null, created_at: now() });
    }
  }
  async claimOutbox(leaseSeconds: number) {
    const t = now();
    const o = this.outbox.filter((x) => x.status === 'queued' && x.available_at <= t).sort((a, b) => a.created_at - b.created_at || a.chunk_index - b.chunk_index)[0];
    if (!o) return null;
    Object.assign(o, { status: 'sending', attempts: o.attempts + 1, lease_expires_at: t + leaseSeconds * 1000 });
    return { ...o };
  }
  async updateOutbox(id: string, patch: OutboxPatch) {
    const o = this.outbox.find((x) => x.id === id);
    if (!o) return;
    const { retry_in_seconds, ...rest } = patch;
    Object.assign(o, rest, { lease_expires_at: null });
    if (retry_in_seconds !== undefined) o.available_at = now() + retry_in_seconds * 1000;
  }
  async expireStuckSending() {
    const t = now();
    const stuck = this.outbox.filter((o) => o.status === 'sending' && (o.lease_expires_at ?? 0) < t);
    for (const o of stuck) Object.assign(o, { status: 'unknown', last_error: 'stuck in sending past lease' });
    return stuck.map((o) => ({ ...o }));
  }
  async applyDeliveryStatus(waMessageId: string, status: 'sent' | 'delivered' | 'read' | 'failed') {
    const o = this.outbox.find((x) => x.wa_message_id === waMessageId);
    if (!o) return false;
    if (status === 'failed' || (RANK[status] ?? 0) > (RANK[o.status] ?? 99)) o.status = status;
    return true;
  }
  async isActiveStudentPhone(phone: string) {
    return this.students.some((s) => s.wa_phone === phone && s.status === 'active');
  }
}
