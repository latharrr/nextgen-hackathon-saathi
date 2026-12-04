/**
 * In-memory Store with the same semantics as the SQL functions in supabase/migrations/*.sql.
 * Each method runs with no await inside, so concurrent callers in one process see it as atomic,
 * which is what row locks give the SQL version. Used by tests and the offline simulator.
 */
import { randomUUID } from 'node:crypto';
import type { InboundEvent } from '../whatsapp/parse.js';
import type {
  Approval, ApprovalInsert, ApprovalRow, AuditInsert, Decision, Fact, HistoryMessage, Job, JobStatus, MessageInsert, ModelUsage,
  CalendarEventInsert, CalendarEventRow, EmailDraftInsert, EmailDraftRow, EmailSendInsert, EmailSendRow, FollowupRow, FollowupState, DeadlineScan, ReminderRow, ScanCandidate, SendRow, FormReview, FormRow, FormSubmission, SubmissionInsert, SubmissionPatch, OAuthTokens, OutboxInsert, SheetRow, OutboxPatch, OutboxRow, Store, Student, Task, ToolExecution,
  LpuConnection, ChatRow, WebLinkOffer,
} from './store.js';

type JobRow = Job & { available_at: number; lease_expires_at: number | null; locked_by: string | null; last_error: string | null };
type OutRow = OutboxRow & { available_at: number; lease_expires_at: number | null; last_error: string | null; created_at: number };
type MemApproval = ApprovalRow & {
  idempotency_key: string | null; consumed_at: number | null; result: unknown; decided_via_wa_message_id: string | null;
  edit_requested_at: number | null; edit_wa_message_id: string | null; card_wa_message_id: string | null; shown_at: number | null;
};
const EDIT_WINDOW_MS = 30 * 60_000;

const now = () => Date.now();
const TERMINAL: JobStatus[] = ['done', 'failed', 'dropped'];
const RANK: Record<string, number> = { queued: 0, sending: 1, unknown: 1, sent: 2, delivered: 3, read: 4 };

export class MemoryStore implements Store {
  jobs: JobRow[] = [];
  students: Student[] = [];
  codes = new Map<string, { max: number; used: number }>();
  counters = new Map<string, number>();
  messages: (MessageInsert & { id: string; seq: number })[] = [];
  webLoginStates = new Map<string, { code_verifier_enc: Buffer; expires_at: number; used_at: number | null }>();
  webIdentities = new Map<string, { student_id: string; email: string }>();
  webLinkOffers = new Map<string, WebLinkOffer & { expires_at: number; used_at: number | null }>();
  webSessions = new Map<string, { student_id: string; expires_at: number; revoked_at: number | null }>();
  turnStates = new Map<number, { student_id: string; reply_text: string; model_used: string; card_approval_ids: string[] }>();
  toolExecs = new Map<string, ToolExecution & { student_id: string }>();
  audit: AuditInsert[] = [];
  usage: ModelUsage[] = [];
  tasks: (Task & { student_id: string; idempotency_key: string })[] = [];
  facts: (Fact & { student_id: string })[] = [];
  approvals: MemApproval[] = [];
  connectTokens = new Map<string, { student_id: string; expires_at: number; used_at: number | null }>();
  oauthStates = new Map<string, { student_id: string; code_verifier_enc: Buffer; expires_at: number; used_at: number | null }>();
  oauthTokens: OAuthTokens[] = [];
  outbox: OutRow[] = [];
  sheets: (SheetRow & { student_id: string })[] = [];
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
    this.messages.push({ ...m, id: randomUUID(), seq: this.messages.length + 1, at: m.at ?? new Date().toISOString() });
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
  async saveTurnState(jobId: number, studentId: string, replyText: string, modelUsed: string, cardApprovalIds: string[] = []) {
    if (!this.turnStates.has(jobId)) this.turnStates.set(jobId, { student_id: studentId, reply_text: replyText, model_used: modelUsed, card_approval_ids: cardApprovalIds });
  }
  typingSent = new Set<number>();
  async markTypingSent(jobId: number) {
    if (this.typingSent.has(jobId)) return false;
    this.typingSent.add(jobId);
    return true;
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

  async getStudent(studentId: string) {
    return this.students.find((s) => s.id === studentId) ?? null;
  }
  async listFacts(studentId: string) {
    return this.facts.filter((f) => f.student_id === studentId).map(({ key, value, status, source }) => ({ key, value, status, source }));
  }
  async suggestFact(studentId: string, key: string, value: string, source: string) {
    const f = this.facts.find((x) => x.student_id === studentId && x.key === key);
    if (f?.status === 'confirmed') return;
    if (f) Object.assign(f, { value, source });
    else this.facts.push({ student_id: studentId, key, value, status: 'suggested', source });
  }
  async confirmFact(studentId: string, key: string, value: string, source: string) {
    const f = this.facts.find((x) => x.student_id === studentId && x.key === key);
    if (f) Object.assign(f, { value, source, status: 'confirmed' });
    else this.facts.push({ student_id: studentId, key, value, status: 'confirmed', source });
  }
  async deleteFact(studentId: string, key: string, onlySuggested: boolean) {
    const i = this.facts.findIndex((x) => x.student_id === studentId && x.key === key && (!onlySuggested || x.status === 'suggested'));
    if (i < 0) return false;
    this.facts.splice(i, 1);
    return true;
  }

  async createApproval(a: ApprovalInsert) {
    const existing = a.idempotency_key ? this.approvals.find((x) => x.student_id === a.student_id && x.idempotency_key === a.idempotency_key) : undefined;
    if (existing) return existing.id;
    const id = randomUUID();
    this.approvals.push({
      ...a, id, kind: a.kind ?? 'action', idempotency_key: a.idempotency_key ?? null, supersedes_id: a.supersedes_id ?? null,
      created_at: new Date().toISOString(), decision: null, edit_state: null, edit_text: null, consumed_at: null, result: null,
      decided_via_wa_message_id: null, edit_requested_at: null, edit_wa_message_id: null, card_wa_message_id: null, shown_at: null,
    });
    return id;
  }
  private view(a: MemApproval): ApprovalRow {
    const { id, student_id, tool, action, target, canonical_payload, payload_hash, status, kind, expires_at, created_at, supersedes_id, decision, edit_state, edit_text } = a;
    return structuredClone({ id, student_id, tool, action, target, canonical_payload, payload_hash, status, kind, expires_at, created_at, supersedes_id, decision, edit_state, edit_text });
  }
  async getApproval(id: string, studentId: string) {
    const a = this.approvals.find((x) => x.id === id && x.student_id === studentId);
    return a ? this.view(a) : null;
  }
  async latestApproval(studentId: string) {
    const a = this.approvals.filter((x) => x.student_id === studentId).sort((p, q) => q.created_at.localeCompare(p.created_at))[0];
    return a ? this.view(a) : null;
  }
  async listPendingApprovals(studentId: string) {
    return this.approvals
      .filter((x) => x.student_id === studentId && x.status === 'pending' && Date.parse(x.expires_at) > now())
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((a) => this.view(a));
  }
  async decideApproval(id: string, studentId: string, hash: string, decision: Decision, waMessageId: string) {
    const a = this.approvals.find((x) => x.id === id && x.student_id === studentId);
    if (!a) return null;
    if (a.payload_hash === hash && a.status === 'pending' && Date.parse(a.expires_at) > now()) {
      if (decision === 'edit') for (const o of this.approvals) if (o.student_id === studentId && o.edit_state === 'awaiting' && o.id !== id) o.edit_state = 'cancelled';
      a.status = decision === 'yes' ? 'approved' : decision === 'no' ? 'rejected' : 'superseded';
      a.decision = decision;
      a.decided_via_wa_message_id = waMessageId;
      if (decision === 'edit') Object.assign(a, { edit_state: 'awaiting', edit_requested_at: now() });
      return { status: a.status, kind: a.kind, replayed: false };
    }
    return a.decided_via_wa_message_id === waMessageId ? { status: a.status, kind: a.kind, replayed: true } : null;
  }
  async markCardShown(approvalId: string, studentId: string, waMessageId: string) {
    const a = this.approvals.find((x) => x.id === approvalId && x.student_id === studentId);
    if (a) Object.assign(a, { card_wa_message_id: waMessageId, shown_at: now() });
  }
  async lapseStaleEdits() {
    const stale = this.approvals.filter((a) => a.edit_state === 'awaiting' && (a.edit_requested_at ?? 0) < now() - EDIT_WINDOW_MS);
    for (const a of stale) a.edit_state = 'lapsed';
    return stale.length;
  }
  async captureEdit(studentId: string, text: string, waMessageId: string) {
    const a = this.approvals.find((x) => x.student_id === studentId && x.edit_state === 'awaiting' && (x.edit_requested_at ?? 0) >= now() - EDIT_WINDOW_MS);
    if (a) {
      const cancel = text.trim().toLowerCase() === 'cancel';
      Object.assign(a, { edit_state: cancel ? 'cancelled' : 'captured', edit_text: cancel ? null : text, edit_wa_message_id: waMessageId });
      return this.view(a);
    }
    const again = this.approvals.find((x) => x.student_id === studentId && x.edit_wa_message_id === waMessageId);
    return again ? this.view(again) : null;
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
  async consumedWithoutResult(id: string, studentId: string, tool: string, payloadHash: string) {
    return this.approvals.some((x) => x.id === id && x.student_id === studentId && x.tool === tool && x.payload_hash === payloadHash && x.status === 'consumed' && x.result === null);
  }
  async setApprovalResult(id: string, studentId: string, result: unknown) {
    const a = this.approvals.find((x) => x.id === id && x.student_id === studentId);
    if (a) a.result = result;
  }

  async enqueueOutbox(rows: OutboxInsert[]) {
    for (const r of rows) {
      if (r.job_id !== null && this.outbox.some((o) => o.job_id === r.job_id && o.chunk_index === r.chunk_index)) continue;
      if (r.idempotency_key && this.outbox.some((o) => o.idempotency_key === r.idempotency_key)) continue; // on conflict do nothing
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
  async earlierPartPending(row: OutboxRow) {
    return row.job_id !== null && this.outbox.some((o) => o.job_id === row.job_id && o.chunk_index < row.chunk_index && (o.status === 'queued' || o.status === 'sending'));
  }
  async deferOutbox(id: string, seconds: number) {
    const o = this.outbox.find((x) => x.id === id);
    if (o) Object.assign(o, { status: 'queued', attempts: Math.max(0, o.attempts - 1), lease_expires_at: null, available_at: now() + seconds * 1000 });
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

  async insertConnectToken(tokenHash: string, studentId: string, expiresAt: string) {
    this.connectTokens.set(tokenHash, { student_id: studentId, expires_at: Date.parse(expiresAt), used_at: null });
  }
  async redeemConnectToken(tokenHash: string) {
    const t = this.connectTokens.get(tokenHash);
    if (!t || t.used_at !== null || t.expires_at <= now()) return null;
    t.used_at = now();
    return { student_id: t.student_id };
  }
  async insertOAuthState(stateHash: string, studentId: string, verifierEnc: Buffer, expiresAt: string) {
    this.oauthStates.set(stateHash, { student_id: studentId, code_verifier_enc: verifierEnc, expires_at: Date.parse(expiresAt), used_at: null });
  }
  async redeemOAuthState(stateHash: string) {
    const s = this.oauthStates.get(stateHash);
    if (!s || s.used_at !== null || s.expires_at <= now()) return null;
    s.used_at = now();
    return { student_id: s.student_id, code_verifier_enc: s.code_verifier_enc };
  }
  async upsertOAuthTokens(t: OAuthTokens) {
    const i = this.oauthTokens.findIndex((x) => x.student_id === t.student_id && x.provider === t.provider);
    if (i >= 0) this.oauthTokens[i] = { ...t };
    else this.oauthTokens.push({ ...t });
  }
  async getOAuthTokens(studentId: string, provider: 'google') {
    const t = this.oauthTokens.find((x) => x.student_id === studentId && x.provider === provider);
    return t ? { ...t } : null;
  }
  async updateOAuthAccess(studentId: string, provider: 'google', encAccess: Buffer, accessExpiresAt: string) {
    const t = this.oauthTokens.find((x) => x.student_id === studentId && x.provider === provider);
    if (t) Object.assign(t, { enc_access_token: encAccess, access_expires_at: accessExpiresAt });
  }
  async deleteOAuthTokens(studentId: string, provider: 'google') {
    const i = this.oauthTokens.findIndex((x) => x.student_id === studentId && x.provider === provider);
    if (i < 0) return false;
    this.oauthTokens.splice(i, 1);
    return true;
  }

  async saveSheet(studentId: string, alias: string, spreadsheetId: string, title: string | null) {
    const row = this.sheets.find((x) => x.student_id === studentId && x.alias === alias);
    const updated_at = new Date().toISOString();
    if (row) Object.assign(row, { spreadsheet_id: spreadsheetId, title, updated_at });
    else this.sheets.push({ student_id: studentId, alias, spreadsheet_id: spreadsheetId, title, updated_at });
    return { replaced: !!row };
  }
  async getSheetByAlias(studentId: string, alias: string) {
    const r = this.sheets.find((x) => x.student_id === studentId && x.alias === alias);
    return r ? { alias: r.alias, spreadsheet_id: r.spreadsheet_id, title: r.title, updated_at: r.updated_at } : null;
  }
  async listSheets(studentId: string) {
    return this.sheets.filter((x) => x.student_id === studentId).map(({ student_id: _s, ...r }) => r).sort((a, b) => a.alias.localeCompare(b.alias));
  }
  async deleteSheet(studentId: string, alias: string) {
    const i = this.sheets.findIndex((x) => x.student_id === studentId && x.alias === alias);
    if (i < 0) return false;
    this.sheets.splice(i, 1);
    return true;
  }

  forms: (FormRow & { student_id: string; created_at: number })[] = [];
  submissions: FormSubmission[] = [];
  async saveForm(studentId: string, f: Omit<FormRow, 'updated_at'>) {
    const row = this.forms.find((x) => x.student_id === studentId && x.alias === f.alias);
    const updated_at = new Date().toISOString();
    if (row) Object.assign(row, f, { updated_at, created_at: Date.now() });
    else this.forms.push({ ...f, student_id: studentId, updated_at, created_at: Date.now() });
    return { replaced: !!row };
  }
  private formOut = (r: FormRow & { student_id: string; created_at: number }): FormRow => {
    const { student_id: _s, created_at: _c, ...rest } = r;
    return { ...rest };
  };
  async getFormByAlias(studentId: string, alias: string) {
    const r = this.forms.find((x) => x.student_id === studentId && x.alias === alias);
    return r ? this.formOut(r) : null;
  }
  async getFormByPublicId(studentId: string, publicId: string) {
    const r = this.forms.filter((x) => x.student_id === studentId && x.form_public_id === publicId).sort((a, b) => b.created_at - a.created_at)[0];
    return r ? this.formOut(r) : null;
  }
  async listForms(studentId: string) {
    return this.forms.filter((x) => x.student_id === studentId).map(this.formOut).sort((a, b) => a.alias.localeCompare(b.alias));
  }
  async deleteForm(studentId: string, alias: string) {
    const i = this.forms.findIndex((x) => x.student_id === studentId && x.alias === alias);
    if (i < 0) return false;
    this.forms.splice(i, 1);
    return true;
  }
  private newSubmission(studentId: string, s: SubmissionInsert): FormSubmission {
    const at = new Date(Date.now() + this.submissions.length).toISOString(); // strictly increasing, for "latest"
    return { id: randomUUID(), student_id: studentId, confirmation_text: null, verified_row: null, response_rows_before: null, answers_enc: null, answers_expires_at: null, created_at: at, ...s };
  }
  async beginSubmission(studentId: string, s: SubmissionInsert & { approval_id: string }) {
    const existing = this.submissions.find((x) => x.approval_id === s.approval_id && x.student_id === studentId);
    if (existing) return { row: { ...existing }, created: false };
    const row = this.newSubmission(studentId, s);
    this.submissions.push(row);
    return { row: { ...row }, created: true };
  }
  async insertHandover(studentId: string, s: SubmissionInsert) {
    const row = this.newSubmission(studentId, s);
    this.submissions.push(row);
    return { ...row };
  }
  async finishSubmission(id: string, studentId: string, patch: SubmissionPatch) {
    const r = this.submissions.find((x) => x.id === id && x.student_id === studentId);
    if (r) Object.assign(r, patch);
  }
  async latestHandover(studentId: string, publicId: string | null) {
    const r = this.submissions
      .filter((x) => x.student_id === studentId && x.status === 'handed_over' && (!publicId || x.form_public_id === publicId))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    return r ? { ...r } : null;
  }
  async purgeExpiredFormAnswers() {
    let n = 0;
    for (const r of this.submissions) {
      if (r.answers_enc && r.answers_expires_at && Date.parse(r.answers_expires_at) <= Date.now()) {
        r.answers_enc = null;
        r.answers_expires_at = null;
        n++;
      }
    }
    return n;
  }

  formAsks: { student_id: string; form_public_id: string; entry_id: string; job_id: number; skipped: boolean; updated_at: number }[] = [];
  private asksFor(studentId: string, publicId: string) {
    const since = Date.now() - 24 * 3600_000;
    return this.formAsks.filter((a) => a.student_id === studentId && a.form_public_id === publicId && a.updated_at >= since);
  }
  async recordFormAsk(studentId: string, publicId: string, entryId: string, jobId: number) {
    const a = this.formAsks.find((x) => x.student_id === studentId && x.form_public_id === publicId && x.entry_id === entryId);
    const at = Math.max(Date.now(), ...this.formAsks.map((x) => x.updated_at + 1)); // strictly increasing, for "newest"
    if (a) Object.assign(a, { job_id: jobId, skipped: false, updated_at: at });
    else this.formAsks.push({ student_id: studentId, form_public_id: publicId, entry_id: entryId, job_id: jobId, skipped: false, updated_at: at });
  }
  async lastFormAsk(studentId: string, publicId: string) {
    const a = this.asksFor(studentId, publicId).sort((x, y) => y.updated_at - x.updated_at)[0];
    return a ? { entry_id: a.entry_id, job_id: a.job_id, skipped: a.skipped } : null;
  }
  async markFormSkip(studentId: string, publicId: string, entryId: string) {
    const a = this.formAsks.find((x) => x.student_id === studentId && x.form_public_id === publicId && x.entry_id === entryId);
    if (a) Object.assign(a, { skipped: true, updated_at: Math.max(Date.now(), ...this.formAsks.map((x) => x.updated_at + 1)) });
  }
  async listFormSkips(studentId: string, publicId: string) {
    return this.asksFor(studentId, publicId).filter((x) => x.skipped).map((x) => x.entry_id);
  }
  async clearFormAsks(studentId: string, publicId: string) {
    this.formAsks = this.formAsks.filter((x) => !(x.student_id === studentId && x.form_public_id === publicId));
  }
  async chatHistory(studentId: string, o: { before?: number; after?: number; limit: number }): Promise<ChatRow[]> {
    const mine = this.messages.filter((m) => m.student_id === studentId && (o.after === undefined || m.seq > o.after) && (o.before === undefined || m.seq < o.before));
    return (o.after !== undefined ? mine.slice(0, o.limit) : mine.slice(-o.limit)).map((m) => ({ seq: m.seq, direction: m.direction, kind: m.kind, body: m.body, meta: m.meta ?? null, at: m.at ?? '' }));
  }
  async insertWebLoginState(stateHash: string, verifierEnc: Buffer, expiresAt: string) {
    this.webLoginStates.set(stateHash, { code_verifier_enc: verifierEnc, expires_at: Date.parse(expiresAt), used_at: null });
  }
  async redeemWebLoginState(stateHash: string) {
    const s = this.webLoginStates.get(stateHash);
    if (!s || s.used_at !== null || s.expires_at <= now()) return null;
    s.used_at = now();
    return { code_verifier_enc: s.code_verifier_enc };
  }
  async findWebIdentity(googleSub: string) {
    const i = this.webIdentities.get(googleSub);
    return i ? { student_id: i.student_id } : null;
  }
  async insertWebIdentity(googleSub: string, studentId: string, email: string) {
    if (this.webIdentities.has(googleSub) || [...this.webIdentities.values()].some((i) => i.student_id === studentId)) throw new Error('web identity exists');
    this.webIdentities.set(googleSub, { student_id: studentId, email });
  }
  async findLinkCandidate(googleSub: string, email: string | null) {
    const linked = new Set([...this.webIdentities.values()].map((i) => i.student_id));
    const free = this.oauthTokens.filter((t) => !linked.has(t.student_id));
    const hit = free.find((t) => t.google_sub === googleSub) ?? (email ? free.find((t) => t.google_email?.toLowerCase() === email.toLowerCase()) : undefined);
    return hit?.student_id ?? null;
  }
  async insertWebLinkOffer(tokenHash: string, o: WebLinkOffer, expiresAt: string) {
    this.webLinkOffers.set(tokenHash, { ...o, expires_at: Date.parse(expiresAt), used_at: null });
  }
  async peekWebLinkOffer(tokenHash: string) {
    const o = this.webLinkOffers.get(tokenHash);
    return o && o.used_at === null && o.expires_at > now() ? { google_sub: o.google_sub, email: o.email, name: o.name, candidate_student_id: o.candidate_student_id } : null;
  }
  async redeemWebLinkOffer(tokenHash: string) {
    const o = await this.peekWebLinkOffer(tokenHash);
    if (o) this.webLinkOffers.get(tokenHash)!.used_at = now();
    return o;
  }
  async insertWebSession(tokenHash: string, studentId: string, expiresAt: string) {
    this.webSessions.set(tokenHash, { student_id: studentId, expires_at: Date.parse(expiresAt), revoked_at: null });
  }
  async webSessionStudent(tokenHash: string) {
    const s = this.webSessions.get(tokenHash);
    return s && s.revoked_at === null && s.expires_at > now() ? s.student_id : null;
  }
  async revokeWebSession(tokenHash: string) {
    const s = this.webSessions.get(tokenHash);
    if (s && s.revoked_at === null) s.revoked_at = now();
  }
  async messageText(studentId: string, waMessageId: string) {
    return this.messages.find((m) => m.student_id === studentId && m.wa_message_id === waMessageId && m.direction === 'in')?.body ?? null;
  }

  formReviews = new Map<string, FormReview & { at: number }>();
  async saveFormReview(studentId: string, publicId: string, r: FormReview) {
    this.formReviews.set(`${studentId}:${publicId}`, { ...r, at: Date.now() });
  }
  async getFormReview(studentId: string, publicId: string) {
    const r = this.formReviews.get(`${studentId}:${publicId}`);
    if (!r || r.at < Date.now() - 24 * 3600_000) return null;
    const { at: _at, ...rest } = r;
    return rest;
  }
  async clearFormReview(studentId: string, publicId: string) {
    this.formReviews.delete(`${studentId}:${publicId}`);
  }

  reminders: ReminderRow[] = [];
  sends: SendRow[] = [];
  scans: (DeadlineScan & { created: number })[] = [];
  optedOut = new Set<string>();
  async createReminder(studentId: string, r: Pick<ReminderRow, 'title' | 'due_at' | 'source' | 'source_ref'>, sends: { lead_minutes: number; send_at: string }[]) {
    const existing = r.source_ref ? this.reminders.find((x) => x.student_id === studentId && x.source === r.source && x.source_ref === r.source_ref && x.due_at === r.due_at) : undefined;
    if (existing) return { id: existing.id, created: false };
    const row: ReminderRow = { id: randomUUID(), student_id: studentId, status: 'active', created_at: new Date().toISOString(), ...r };
    this.reminders.push(row);
    for (const s of sends) {
      if (this.sends.some((x) => x.reminder_id === row.id && x.lead_minutes === s.lead_minutes)) continue; // unique (reminder_id, lead_minutes)
      this.sends.push({ id: randomUUID(), reminder_id: row.id, lead_minutes: s.lead_minutes, send_at: s.send_at, state: 'pending', reason: null, attempts: 0, claimed_at: null, retry_at: null, sent_at: null });
    }
    return { id: row.id, created: true };
  }
  async listReminders(studentId: string) {
    return this.reminders
      .filter((r) => r.student_id === studentId && r.status === 'active')
      .sort((a, b) => a.due_at.localeCompare(b.due_at))
      .map((r) => ({ ...r, sends: this.sends.filter((s) => s.reminder_id === r.id).map((s) => ({ ...s })) }));
  }
  async countActiveReminders(studentId: string) {
    return this.reminders.filter((r) => r.student_id === studentId && r.status === 'active').length;
  }
  async cancelReminder(studentId: string, id: string) {
    const r = this.reminders.find((x) => x.id === id && x.student_id === studentId && x.status === 'active');
    if (r) r.status = 'cancelled';
    return !!r;
  }
  async getReminder(id: string) {
    const r = this.reminders.find((x) => x.id === id);
    return r ? { ...r } : null;
  }
  async claimDueSends(limit: number, now: Date) {
    const t = now.getTime();
    const due = this.sends
      .filter((s) => (s.state === 'pending' && Date.parse(s.retry_at ?? s.send_at) <= t) || (s.state === 'claimed' && Date.parse(s.claimed_at!) < t - 5 * 60_000))
      .sort((a, b) => a.send_at.localeCompare(b.send_at))
      .slice(0, Math.max(0, limit));
    for (const s of due) Object.assign(s, { state: 'claimed', claimed_at: now.toISOString() });
    return due.map((s) => ({ ...s }));
  }
  async completeReminderIfFinished(reminderId: string) {
    const r = this.reminders.find((x) => x.id === reminderId && x.status === 'active');
    if (!r || this.sends.some((s) => s.reminder_id === reminderId && (s.state === 'pending' || s.state === 'claimed'))) return false;
    r.status = 'done';
    return true;
  }
  async markSendResult(sendId: string, patch: Partial<Pick<SendRow, 'state' | 'reason' | 'attempts' | 'retry_at' | 'sent_at'>>) {
    const s = this.sends.find((x) => x.id === sendId);
    if (s) Object.assign(s, patch);
  }
  async saveDeadlineScan(studentId: string, candidates: ScanCandidate[], expiresAt: string) {
    const id = randomUUID();
    this.scans.push({ id, student_id: studentId, candidates: structuredClone(candidates), offer_open: true, expires_at: expiresAt, created: this.scans.length });
    return id;
  }
  async latestOpenDeadlineScan(studentId: string, now: Date) {
    const s = this.scans.filter((x) => x.student_id === studentId).sort((a, b) => b.created - a.created)[0];
    if (!s || !s.offer_open || Date.parse(s.expires_at) <= now.getTime()) return null;
    const { created: _c, ...rest } = s;
    return structuredClone(rest);
  }
  async closeDeadlineScan(id: string, studentId: string) {
    const s = this.scans.find((x) => x.id === id && x.student_id === studentId);
    if (s) s.offer_open = false;
  }
  async setRemindersOptedOut(studentId: string, optedOut: boolean) {
    if (optedOut) this.optedOut.add(studentId);
    else this.optedOut.delete(studentId);
  }
  async remindersOptedOut(studentId: string) {
    return this.optedOut.has(studentId);
  }
  lpu = new Map<string, LpuConnection>();
  async getLpuConnection(studentId: string) {
    const r = this.lpu.get(studentId);
    return r ? { ...r } : null;
  }
  async lpuIdTaken(lpuIdHash: string, studentId: string) {
    return [...this.lpu.values()].some((r) => r.lpu_id_hash === lpuIdHash && r.student_id !== studentId);
  }
  async saveLpuConnection(studentId: string, loginRefEnc: Buffer, lpuIdHash: string, at: Date) {
    if (await this.lpuIdTaken(lpuIdHash, studentId)) return 'taken' as const;
    const old = this.lpu.get(studentId);
    const t = at.toISOString();
    // a reconnect keeps the alert choice and marker, but only for the same LPU ID
    const same = old && old.lpu_id_hash === lpuIdHash;
    this.lpu.set(studentId, { student_id: studentId, login_ref_enc: loginRefEnc, lpu_id_hash: lpuIdHash, status: 'connected', last_ok_at: t, alerts_on: same ? old.alerts_on : false, last_seen_at: same ? old.last_seen_at : null, last_seen_hash: same ? old.last_seen_hash : null, last_alert_check_at: same ? old.last_alert_check_at : null, created_at: old?.created_at ?? t, updated_at: t });
    return 'saved' as const;
  }
  async setLpuStatus(studentId: string, status: LpuConnection['status']) {
    const r = this.lpu.get(studentId);
    if (!r || r.status === status) return false;
    Object.assign(r, { status, updated_at: new Date().toISOString() });
    return true;
  }
  async markLpuOk(studentId: string, at: Date) {
    const r = this.lpu.get(studentId);
    if (r) Object.assign(r, { last_ok_at: at.toISOString(), updated_at: new Date().toISOString() });
  }
  async setLpuAlerts(studentId: string, on: boolean) {
    const r = this.lpu.get(studentId);
    if (!r) return false;
    Object.assign(r, { alerts_on: on, updated_at: new Date().toISOString() });
    return true;
  }
  async setLpuSeen(studentId: string, at: string, hash: string) {
    const r = this.lpu.get(studentId);
    if (r) Object.assign(r, { last_seen_at: at, last_seen_hash: hash, updated_at: new Date().toISOString() });
  }
  async claimLpuAlertChecks(now: Date, minIntervalMinutes: number, limit: number) {
    const before = now.getTime() - minIntervalMinutes * 60_000;
    const due = [...this.lpu.values()]
      .filter((r) => r.alerts_on && r.status === 'connected' && (!r.last_alert_check_at || Date.parse(r.last_alert_check_at) <= before))
      .sort((a, b) => (a.last_alert_check_at ?? '').localeCompare(b.last_alert_check_at ?? ''))
      .slice(0, limit);
    for (const r of due) r.last_alert_check_at = now.toISOString();
    return due.map((r) => ({ ...r }));
  }
  async deleteLpuConnection(studentId: string) {
    return this.lpu.delete(studentId);
  }

  async lastInboundAt(studentId: string) {
    const ins = this.messages.filter((m) => m.student_id === studentId && m.direction === 'in').map((m) => m.at ?? '').sort();
    return ins[ins.length - 1] ?? null;
  }

  mediaAudit: { student_id: string; kind: 'image' | 'voice'; mime: string | null; bytes: number; outcome: string; created_at: string }[] = [];
  imageContext = new Map<string, { extract_enc: Buffer; expires_at: string }>();
  async recordMediaAudit(r: { student_id: string; kind: 'image' | 'voice'; mime: string | null; bytes: number; outcome: string }) {
    this.mediaAudit.push({ ...r, created_at: new Date().toISOString() });
  }
  async putImageContext(studentId: string, extractEnc: Buffer, expiresAt: string) {
    this.imageContext.set(studentId, { extract_enc: Buffer.from(extractEnc), expires_at: expiresAt });
  }
  async getImageContext(studentId: string, now: Date) {
    const r = this.imageContext.get(studentId);
    return r && Date.parse(r.expires_at) > now.getTime() ? Buffer.from(r.extract_enc) : null;
  }
  jobResults = new Map<string, { results: { url: string; title: string; snippet: string; domain: string }[]; expires_at: string }>();
  async putJobResults(studentId: string, results: { url: string; title: string; snippet: string; domain: string }[], expiresAt: string) {
    this.jobResults.set(studentId, { results: structuredClone(results), expires_at: expiresAt });
  }
  async getJobResults(studentId: string, now: Date) {
    const r = this.jobResults.get(studentId);
    return r && Date.parse(r.expires_at) > now.getTime() ? structuredClone(r.results) : null;
  }
  voicePending = new Map<string, { transcript_enc: Buffer; language: string | null; expires_at: string }>();
  async putPendingTranscript(studentId: string, transcriptEnc: Buffer, language: string | null, expiresAt: string) {
    this.voicePending.set(studentId, { transcript_enc: Buffer.from(transcriptEnc), language, expires_at: expiresAt });
  }
  async takePendingTranscript(studentId: string, now: Date) {
    const r = this.voicePending.get(studentId);
    this.voicePending.delete(studentId);
    return r && Date.parse(r.expires_at) > now.getTime() ? { transcript_enc: r.transcript_enc, language: r.language } : null;
  }
  calendarEvents: CalendarEventRow[] = [];
  async beginCalendarEvent(studentId: string, e: CalendarEventInsert) {
    const existing = this.calendarEvents.find((x) => x.idempotency_key === e.idempotency_key);
    if (existing) return { row: { ...existing }, created: false }; // on conflict (idempotency_key) do nothing
    const row: CalendarEventRow = { id: randomUUID(), student_id: studentId, state: 'creating', html_link: null, created_at: new Date().toISOString(), ...e };
    this.calendarEvents.push(row);
    return { row: { ...row }, created: true };
  }
  private eventPatch(id: string, studentId: string, p: Partial<CalendarEventRow>) {
    const r = this.calendarEvents.find((x) => x.id === id && x.student_id === studentId);
    if (r) Object.assign(r, p);
  }
  async markCalendarEventCreated(id: string, studentId: string, htmlLink: string | null) {
    this.eventPatch(id, studentId, { state: 'created', lease_until: null, html_link: htmlLink });
  }
  async markCalendarEventNeedsCheck(id: string, studentId: string) {
    this.eventPatch(id, studentId, { state: 'needs_check', lease_until: null });
  }
  async markCalendarEventFailed(id: string, studentId: string) {
    this.eventPatch(id, studentId, { state: 'failed', lease_until: null });
  }
  async findCreatedEventByHash(studentId: string, contentHash: string) {
    const r = [...this.calendarEvents].reverse().find((x) => x.student_id === studentId && x.content_hash === contentHash && x.state === 'created');
    return r ? { ...r } : null;
  }
  async countEventsToday(studentId: string, now: Date) {
    const day = istDayOf(now);
    return this.calendarEvents.filter((x) => x.student_id === studentId && x.state !== 'failed' && istDayOf(new Date(x.created_at)) === day).length;
  }
  emailDrafts: EmailDraftRow[] = [];
  async beginEmailDraft(studentId: string, d: EmailDraftInsert) {
    const existing = this.emailDrafts.find((x) => x.idempotency_key === d.idempotency_key);
    if (existing) return { row: { ...existing }, created: false }; // on conflict (idempotency_key) do nothing
    const row: EmailDraftRow = { id: randomUUID(), student_id: studentId, state: 'creating', gmail_draft_id: null, gmail_message_id: null, created_at: new Date().toISOString(), ...d };
    this.emailDrafts.push(row);
    return { row: { ...row }, created: true };
  }
  private draftPatch(id: string, studentId: string, p: Partial<EmailDraftRow>) {
    const r = this.emailDrafts.find((x) => x.id === id && x.student_id === studentId);
    if (r) Object.assign(r, p);
  }
  async markEmailDraftCreated(id: string, studentId: string, ids: { gmail_draft_id: string; gmail_message_id: string }) {
    this.draftPatch(id, studentId, { state: 'created', lease_until: null, ...ids });
  }
  async markEmailDraftNeedsCheck(id: string, studentId: string) {
    this.draftPatch(id, studentId, { state: 'needs_check', lease_until: null });
  }
  async markEmailDraftFailed(id: string, studentId: string) {
    this.draftPatch(id, studentId, { state: 'failed', lease_until: null });
  }
  async findCreatedDraftByHash(studentId: string, contentHash: string) {
    const r = this.emailDrafts.find((x) => x.student_id === studentId && x.content_hash === contentHash && x.state === 'created');
    return r ? { ...r } : null;
  }
  async countDraftsToday(studentId: string, now: Date) {
    const day = istDayOf(now);
    return this.emailDrafts.filter((x) => x.student_id === studentId && x.state !== 'failed' && istDayOf(new Date(x.created_at)) === day).length;
  }
  async listCreatedDrafts(studentId: string, limit: number) {
    return this.emailDrafts.filter((x) => x.student_id === studentId && x.state === 'created').reverse().slice(0, limit).map((x) => ({ ...x }));
  }

  emailSends: EmailSendRow[] = [];
  async beginEmailSend(studentId: string, e: EmailSendInsert) {
    const existing = this.emailSends.find((x) => x.idempotency_key === e.idempotency_key);
    if (existing) return { row: { ...existing }, created: false }; // on conflict (idempotency_key) do nothing
    const at = new Date().toISOString();
    const row: EmailSendRow = { id: randomUUID(), student_id: studentId, state: 'drafting', gmail_draft_id: null, gmail_message_id: null, reason: null, created_at: at, updated_at: at, ...e };
    this.emailSends.push(row);
    return { row: { ...row }, created: true };
  }
  async getEmailSend(id: string, studentId: string) {
    const r = this.emailSends.find((x) => x.id === id && x.student_id === studentId);
    return r ? { ...r } : null;
  }
  async getEmailSendByApproval(studentId: string, approvalId: string) {
    const r = this.emailSends.find((x) => x.student_id === studentId && x.idempotency_key === `gmail_send:${approvalId}`);
    return r ? { ...r } : null;
  }
  async findSendByHash(studentId: string, contentHash: string) {
    const r = [...this.emailSends].reverse().find((x) => x.student_id === studentId && x.content_hash === contentHash && x.state !== 'failed_before_send');
    return r ? { ...r } : null;
  }
  /** The same forward-only rule as the 0012 trigger: an update from a state not listed is ignored. */
  private sendMove(id: string, studentId: string, from: EmailSendRow['state'][], p: Partial<EmailSendRow>) {
    const r = this.emailSends.find((x) => x.id === id && x.student_id === studentId && from.includes(x.state));
    if (r) Object.assign(r, p, { updated_at: new Date().toISOString() });
    return !!r;
  }
  async setSendDraftId(id: string, studentId: string, draftId: string) {
    this.sendMove(id, studentId, ['drafting'], { gmail_draft_id: draftId });
  }
  async markSending(id: string, studentId: string) {
    const r = this.emailSends.find((x) => x.id === id && x.student_id === studentId);
    return !!r?.gmail_draft_id && this.sendMove(id, studentId, ['drafting'], { state: 'sending' });
  }
  async markSent(id: string, studentId: string, messageId: string) {
    this.sendMove(id, studentId, ['sending'], { state: 'sent', gmail_message_id: messageId, reason: null });
  }
  async markUnknown(id: string, studentId: string, reason: string) {
    this.sendMove(id, studentId, ['sending'], { state: 'unknown', reason });
  }
  async markFailedBeforeSend(id: string, studentId: string, reason: string) {
    this.sendMove(id, studentId, ['drafting', 'sending'], { state: 'failed_before_send', reason });
  }
  async countSendsToday(studentId: string, now: Date) {
    const day = istDayOf(now);
    return this.emailSends.filter((x) => x.student_id === studentId && x.state !== 'failed_before_send' && istDayOf(new Date(x.created_at)) === day).length;
  }

  inboxResults = new Map<string, { items_enc: Buffer; expires_at: string }>();
  async putInboxResults(studentId: string, itemsEnc: Buffer, expiresAt: string) {
    this.inboxResults.set(studentId, { items_enc: Buffer.from(itemsEnc), expires_at: expiresAt });
  }
  async getInboxResults(studentId: string, now: Date) {
    const r = this.inboxResults.get(studentId);
    return r && Date.parse(r.expires_at) > now.getTime() ? { items_enc: Buffer.from(r.items_enc), expires_at: r.expires_at } : null;
  }

  followups: FollowupRow[] = [];
  followupsOut = new Set<string>();
  async scheduleFollowup(studentId: string, emailSendId: string, dueAt: string) {
    const existing = this.followups.find((x) => x.email_send_id === emailSendId);
    if (existing) return { id: existing.id, created: false };
    const row: FollowupRow = { id: randomUUID(), student_id: studentId, email_send_id: emailSendId, due_at: dueAt, state: 'scheduled', lease_until: null, proposed_at: null, reason: null, created_at: new Date().toISOString() };
    this.followups.push(row);
    return { id: row.id, created: true };
  }
  async claimDueFollowups(limit: number, now: Date, leaseSeconds: number) {
    const t = now.getTime();
    const due = this.followups
      .filter((f) => (f.state === 'scheduled' && Date.parse(f.due_at) <= t) || (f.state === 'checking' && Date.parse(f.lease_until!) < t))
      .sort((a, b) => a.due_at.localeCompare(b.due_at))
      .slice(0, Math.max(0, limit));
    for (const f of due) Object.assign(f, { state: 'checking', lease_until: new Date(t + Math.max(leaseSeconds, 30) * 1000).toISOString() });
    return due.map((f) => ({ ...f }));
  }
  private fu(id: string, p: Partial<FollowupRow>) {
    const f = this.followups.find((x) => x.id === id);
    if (f) Object.assign(f, p);
  }
  async rescheduleFollowup(id: string, dueAt: string, reason: string | null) {
    this.fu(id, { state: 'scheduled', due_at: dueAt, lease_until: null, reason });
  }
  async markFollowupReplied(id: string) {
    this.fu(id, { state: 'replied', lease_until: null, reason: null });
  }
  async markFollowupProposed(id: string, at: Date) {
    this.fu(id, { state: 'proposed', lease_until: null, proposed_at: at.toISOString(), reason: null });
  }
  async markFollowupSkipped(id: string, reason: string) {
    this.fu(id, { state: 'skipped', lease_until: null, reason });
  }
  async markFollowupDone(id: string) {
    this.fu(id, { state: 'done', lease_until: null });
  }
  async wakeHeldFollowups(studentId: string, now: Date) {
    const held = this.followups.filter((f) => f.student_id === studentId && f.state === 'scheduled' && f.reason === 'waiting_for_inbound');
    for (const f of held) Object.assign(f, { due_at: now.toISOString(), reason: null });
    return held.length;
  }
  async expireFollowupProposals(now: Date) {
    const old = this.followups.filter((f) => f.state === 'proposed' && Date.parse(f.proposed_at!) <= now.getTime() - 48 * 3600_000);
    for (const f of old) Object.assign(f, { state: 'skipped', reason: 'no_answer_48h' });
    return old.length;
  }
  async latestFollowup(studentId: string, states: FollowupState[]) {
    const r = [...this.followups].reverse().find((f) => f.student_id === studentId && states.includes(f.state));
    return r ? { ...r } : null;
  }
  async skipOpenFollowups(studentId: string, reason: string) {
    const open = this.followups.filter((f) => f.student_id === studentId && ['scheduled', 'checking', 'proposed'].includes(f.state));
    for (const f of open) Object.assign(f, { state: 'skipped', lease_until: null, reason });
    return open.length;
  }
  async setFollowupsOptedOut(studentId: string, optedOut: boolean) {
    if (optedOut) this.followupsOut.add(studentId);
    else this.followupsOut.delete(studentId);
  }
  async followupsOptedOut(studentId: string) {
    return this.followupsOut.has(studentId);
  }
}
const istDayOf = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
