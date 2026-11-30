import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../db/store.js';
import { redactSecrets, summarize } from '../redact.js';
import { createApprovalRequest } from '../approvals/create.js';
import { canonicalJson, payloadHash, type CommitInput } from './approvalGuard.js';

export type Level = 'read' | 'draft' | 'commit';
/** 'model' = emitted by the model in the loop; 'approval' = the deterministic Yes path after a card was approved. */
export type Origin = 'model' | 'approval';
export type ApprovalRequest = { tool: string; action: string; target: string | null; payload: unknown; kind: 'action' | 'fact'; viaRequestTool?: boolean };
export type ToolCtx = {
  studentId: string;
  jobId: number;
  seq: number;
  signal: AbortSignal;
  idempotencyKey: string;
  db: Store;
  waMessageId: string;
  /** Creates a pending approval (server computes the hash). Bound to this call's job_id:seq and the edit being answered, if any. */
  requestApproval(r: ApprovalRequest): Promise<{ ok: true; approvalId: string; ref: string } | { ok: false; error: string }>;
};
/** approvalId set = this call produced a card; the loop stops and the card is sent. */
export type ToolResult = { ok: boolean; data: unknown; proof?: unknown; error?: string; deduplicated?: boolean; replayed?: boolean; approvalId?: string };
export type RunBase = { studentId: string; signal: AbortSignal; origin?: Origin; waMessageId?: string; editOf?: string | null };

export interface Tool<I = unknown> {
  name: string;
  description: string;
  level: Level;
  input: z.ZodType<I>;
  idempotent: boolean;
  /** Audit text for tools whose input or output must not be summarised (sheet values, page text, query text). */
  audit?(input: unknown, result: ToolResult): { input: string; result: string };
  /** Result size cap in bytes (default 8 KB). */
  resultCap?: number;
  /** Commit tools only: may the model ask for it through request_approval? Internal ones (facts, disconnect) are reached only via their draft tools. */
  requestable?: boolean;
  /** Deterministic proof line for the student after an approved run. */
  describe?(result: ToolResult): string;
  /** Fixed line for a failed approved run (instead of the generic "That didn't work"). Return null for the default. */
  describeFailure?(result: ToolResult): string | null;
  /**
   * Commit tools: runs at request time, before the schema check and the hash. May normalise the payload (the
   * card and the hash then show exactly what will run), set the card target, or refuse the request.
   */
  prepare?(ctx: { db: Store; studentId: string }, req: { target: string | null; payload: unknown }): Promise<{ ok: true; payload: unknown; target: string | null } | { ok: false; error: string }>;
  run(ctx: ToolCtx, input: I): Promise<{ ok: boolean; data: unknown; proof?: unknown; error?: string; approvalId?: string }>;
}
export type ApprovalCfg = { ttlMinutes: number; maxPending: number };
export type ToolDef = { name: string; description: string; input_schema: { type: 'object'; [k: string]: unknown } };
export type ToolCall = { id: string; name: string; input: unknown };

const RESULT_CAP = 8 * 1024;
export const inputHash = (input: unknown) => createHash('sha256').update(canonicalJson(input)).digest('hex');

function capResult(r: ToolResult, cap = RESULT_CAP): ToolResult {
  const s = JSON.stringify(r);
  return s.length <= cap ? r : { ok: r.ok, data: `${s.slice(0, cap)}… (truncated)`, error: r.error };
}

export function toolDef(t: Tool): ToolDef {
  const { $schema: _drop, ...schema } = z.toJSONSchema(t.input) as Record<string, unknown>;
  if (schema.type !== 'object') throw new Error(`tool ${t.name}: input schema must be an object`);
  return { name: t.name, description: t.description, input_schema: schema as ToolDef['input_schema'] };
}

export class Dispatcher {
  private tools = new Map<string, Tool>();
  constructor(tools: Tool[], private db: Store, private timeoutMs: number, private approvals: ApprovalCfg = { ttlMinutes: 30, maxPending: 5 }) {
    for (const t of tools) this.tools.set(t.name, t);
  }
  get(name: string) {
    return this.tools.get(name);
  }
  /** Tool definitions sent to the model. Commit tools are never offered: the model can only ask via request_approval. */
  defs(): ToolDef[] {
    return [...this.tools.values()].filter((t) => t.level !== 'commit').map(toolDef);
  }

  /** Returns the result and the seq actually used (the loop continues from seq + 1). */
  async run(base: RunBase, call: ToolCall, at: { jobId: number; seq: number }): Promise<{ result: ToolResult; seq: number }> {
    const { jobId } = at;
    let seq = at.seq;
    // Replay cache: a retried job gets the recorded result. If the model took a different path on retry,
    // skip recorded slots so a new call never reuses another call's result or idempotency key.
    for (let rec = await this.db.getToolExecution(jobId, seq); rec; rec = await this.db.getToolExecution(jobId, ++seq)) {
      if (rec.tool === call.name && rec.input_hash === inputHash(call.input)) return { result: { ...(rec.result as ToolResult), replayed: true }, seq };
    }

    const tool = this.tools.get(call.name);
    const started = Date.now();
    let result: ToolResult;
    let errorCode: string | null = null;

    if (!tool) {
      result = { ok: false, data: null, error: `unknown tool: ${call.name}` };
      errorCode = 'unknown_tool';
    } else if (tool.level === 'commit' && base.origin !== 'approval') {
      result = { ok: false, data: null, error: 'approval_required' }; // only the deterministic Yes path may call a commit tool
      errorCode = 'commit_from_model';
    } else {
      const parsed = tool.input.safeParse(call.input);
      if (!parsed.success) {
        result = { ok: false, data: null, error: `invalid input: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ').slice(0, 200)}` };
        errorCode = 'invalid_input';
      } else {
        const guard = tool.level === 'commit' ? await this.consume(base.studentId, tool.name, parsed.data as CommitInput) : { ok: true as const };
        if (!guard.ok) {
          result = { ok: false, data: null, error: 'approval_required' };
          errorCode = 'approval_required';
        } else {
          const ctx: ToolCtx = {
            studentId: base.studentId, jobId, seq, signal: base.signal, idempotencyKey: `${jobId}:${seq}`, db: this.db, waMessageId: base.waMessageId ?? '',
            requestApproval: (r) => createApprovalRequest(this.db, this.approvals, this.tools, { ...r, studentId: base.studentId, idempotencyKey: `${jobId}:${seq}`, supersedesId: base.editOf ?? null }),
          };
          result = await this.execute(tool, parsed.data, ctx);
          if (!result.ok) errorCode = result.error ?? 'tool_failed';
          if (tool.level === 'commit') await this.db.setApprovalResult((parsed.data as CommitInput).approvalId, base.studentId, { ok: result.ok, error: result.error ?? null }).catch(() => {});
        }
      }
    }

    result = capResult(result, tool?.resultCap);
    const stored = JSON.parse(redactSecrets(result)) as ToolResult; // secrets out, spreadsheet/form ids kept so a replay targets the same thing
    await this.db.saveToolExecution(jobId, base.studentId, { seq, tool: call.name, input_hash: inputHash(call.input), level: tool?.level ?? 'read', result: stored, ok: result.ok });
    const custom = tool?.audit?.(call.input, result);
    await this.db.insertAudit({
      student_id: base.studentId, job_id: jobId, tool: call.name, level: tool?.level ?? 'read',
      input_summary: custom ? summarize(custom.input) : summarize(call.input), result_summary: custom ? summarize(custom.result) : summarize(result.ok ? result.proof ?? result.data : result.error),
      ok: result.ok, duration_ms: Date.now() - started, error_code: errorCode,
    });
    return { result, seq };
  }

  /** Atomic consume before execution. Any error (including DB down) refuses. */
  private async consume(studentId: string, tool: string, input: CommitInput): Promise<{ ok: boolean }> {
    try {
      const hash = payloadHash(tool, { action: input.action, target: input.target, payload: input.payload });
      return { ok: !!(await this.db.consumeApproval(input.approvalId, studentId, tool, hash)) };
    } catch {
      return { ok: false };
    }
  }

  private async execute(tool: Tool, input: unknown, ctx: ToolCtx): Promise<ToolResult> {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          ac.abort();
          rej(new Error('tool timeout'));
        }, this.timeoutMs);
      });
      return await Promise.race([tool.run({ ...ctx, signal: ac.signal }, input), timeout]);
    } catch (e) {
      return { ok: false, data: null, error: (e as Error).message.slice(0, 200) };
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
    }
  }
}
