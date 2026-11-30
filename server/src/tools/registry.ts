import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../db/store.js';
import { redactText, summarize } from '../redact.js';
import { canonicalJson, payloadHash, type CommitInput } from './approvalGuard.js';

export type Level = 'read' | 'draft' | 'commit';
export type ToolCtx = { studentId: string; jobId: number; seq: number; signal: AbortSignal; idempotencyKey: string; db: Store };
export type ToolResult = { ok: boolean; data: unknown; proof?: unknown; error?: string; deduplicated?: boolean; replayed?: boolean };

export interface Tool<I = unknown> {
  name: string;
  description: string;
  level: Level;
  input: z.ZodType<I>;
  idempotent: boolean;
  run(ctx: ToolCtx, input: I): Promise<{ ok: boolean; data: unknown; proof?: unknown }>;
}
export type ToolDef = { name: string; description: string; input_schema: { type: 'object'; [k: string]: unknown } };
export type ToolCall = { id: string; name: string; input: unknown };

const RESULT_CAP = 8 * 1024;
export const inputHash = (input: unknown) => createHash('sha256').update(canonicalJson(input)).digest('hex');

function capResult(r: ToolResult): ToolResult {
  const s = JSON.stringify(r);
  return s.length <= RESULT_CAP ? r : { ok: r.ok, data: `${s.slice(0, RESULT_CAP)}… (truncated)`, error: r.error };
}

export function toolDef(t: Tool): ToolDef {
  const { $schema: _drop, ...schema } = z.toJSONSchema(t.input) as Record<string, unknown>;
  if (schema.type !== 'object') throw new Error(`tool ${t.name}: input schema must be an object`);
  return { name: t.name, description: t.description, input_schema: schema as ToolDef['input_schema'] };
}

export class Dispatcher {
  private tools = new Map<string, Tool>();
  constructor(tools: Tool[], private db: Store, private timeoutMs: number) {
    for (const t of tools) this.tools.set(t.name, t);
  }
  defs(): ToolDef[] {
    return [...this.tools.values()].map(toolDef);
  }

  /** Returns the result and the seq actually used (the loop continues from seq + 1). */
  async run(base: { studentId: string; signal: AbortSignal }, call: ToolCall, at: { jobId: number; seq: number }): Promise<{ result: ToolResult; seq: number }> {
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
          result = await this.execute(tool, parsed.data, { ...base, jobId, seq, idempotencyKey: `${jobId}:${seq}`, db: this.db });
          if (!result.ok) errorCode = result.error ?? 'tool_failed';
          if (tool.level === 'commit') await this.db.setApprovalResult((parsed.data as CommitInput).approvalId, base.studentId, { ok: result.ok, error: result.error ?? null }).catch(() => {});
        }
      }
    }

    result = capResult(result);
    const stored = JSON.parse(redactText(result)) as ToolResult;
    await this.db.saveToolExecution(jobId, base.studentId, { seq, tool: call.name, input_hash: inputHash(call.input), level: tool?.level ?? 'read', result: stored, ok: result.ok });
    await this.db.insertAudit({
      student_id: base.studentId, job_id: jobId, tool: call.name, level: tool?.level ?? 'read',
      input_summary: summarize(call.input), result_summary: summarize(result.ok ? result.proof ?? result.data : result.error),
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

  private async execute(tool: Tool, input: unknown, ctx: Omit<ToolCtx, 'signal'> & { signal: AbortSignal }): Promise<ToolResult> {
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
