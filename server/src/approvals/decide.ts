/**
 * Deterministic decision path: no model call decides, interprets or rebuilds anything here.
 * Yes runs the stored canonical_payload through the Phase 1a guard (consume_approval) with a fixed seq,
 * so a retried job replays the recorded result instead of running the tool twice.
 */
import { LINES } from '../copy.js';
import type { Decision, Store } from '../db/store.js';
import type { Log } from '../log.js';
import { summarize } from '../redact.js';
import { payloadHash } from '../tools/approvalGuard.js';
import type { Dispatcher, ToolResult } from '../tools/registry.js';
import { shortRef } from './card.js';

export const EXECUTION_SEQ = 0; // decision jobs never run the model, so seq 0 is free for the one execution

type Deps = { store: Store; dispatcher: Dispatcher; log: Log };
type Press = { studentId: string; jobId: number; approvalId: string; hash12: string | null; choice: Decision; waMessageId: string; signal: AbortSignal };

export async function applyDecision(d: Deps, p: Press): Promise<string> {
  const audit = (outcome: string, ok: boolean, errorCode: string | null = null, ref = '?') =>
    d.store.insertAudit({
      student_id: p.studentId, job_id: p.jobId, tool: 'approval', level: 'system',
      input_summary: `approval ${p.approvalId.slice(0, 8)} ref ${ref} decision ${p.choice}`, result_summary: outcome, ok, error_code: errorCode,
    });

  const a = await d.store.getApproval(p.approvalId, p.studentId); // studentId is mandatory: another student's id is "not found"
  if (!a) {
    await audit('not found', false, 'approval_not_found');
    return LINES.alreadyHandled;
  }
  const ref = shortRef(a.payload_hash);
  const recomputed = payloadHash(a.canonical_payload.tool, a.canonical_payload);
  if (recomputed !== a.payload_hash || a.canonical_payload.tool !== a.tool || (p.hash12 !== null && !recomputed.startsWith(p.hash12))) {
    await audit('refused: hash mismatch', false, 'hash_mismatch', ref);
    return LINES.verifyFailed;
  }

  const r = await d.store.decideApproval(a.id, p.studentId, recomputed, p.choice, p.waMessageId);
  if (!r) {
    const expired = a.status === 'pending' && Date.parse(a.expires_at) <= Date.now();
    await audit(expired ? 'refused: expired' : `refused: already ${a.status}`, false, expired ? 'expired' : 'not_pending', ref);
    if (expired) return LINES.expired;
    if (a.status === 'superseded') return LINES.replaced; // an Edit replaced this card: its buttons do nothing
    return (await d.dispatcher.get(a.tool)?.repeatLine?.({ db: d.store, studentId: p.studentId }, a.id).catch(() => null)) ?? LINES.alreadyHandled;
  }
  if (!r.replayed) await audit(`${a.tool}/${a.action}: ${r.status}`, true, null, ref);

  if (r.status === 'rejected') {
    if (a.tool === 'fact_confirm') await d.store.deleteFact(p.studentId, String((a.canonical_payload.payload as { key?: unknown }).key), true);
    return LINES.declined;
  }
  if (r.status === 'superseded') return LINES.editPrompt;
  // 'approved' (or 'consumed' when replaying after the tool already ran)
  const c = a.canonical_payload;
  const input = { approvalId: a.id, action: c.action, ...(c.target !== null ? { target: c.target } : {}), payload: c.payload };
  const { result } = await d.dispatcher.run({ studentId: p.studentId, signal: p.signal, origin: 'approval', waMessageId: p.waMessageId }, { id: `approval_${a.id}`, name: c.tool, input }, { jobId: p.jobId, seq: EXECUTION_SEQ });
  return proofLine(d.dispatcher, c.tool, result);
}

export function proofLine(dispatcher: Dispatcher, toolName: string, r: ToolResult): string {
  const fixed = !r.ok && r.error !== 'approval_required' ? dispatcher.get(toolName)?.describeFailure?.(r) : null;
  if (fixed) return fixed;
  if (!r.ok) return r.error === 'approval_required' ? LINES.alreadyHandled : `That didn't work: ${summarize(r.error, 150)}. Nothing else was changed.`;
  const describe = dispatcher.get(toolName)?.describe;
  return describe ? describe(r) : `Done. ${summarize(r.proof ?? r.data, 300)}`;
}
