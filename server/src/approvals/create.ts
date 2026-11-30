import type { Store } from '../db/store.js';
import { payloadHash } from '../tools/approvalGuard.js';
import type { ApprovalCfg, ApprovalRequest, Tool } from '../tools/registry.js';
import { shortRef } from './card.js';

const PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Creates a pending approval. The server builds canonical_payload and computes the hash with the shared
 * payloadHash() from approvalGuard.ts; nothing here accepts a hash or status from the model.
 * The payload must already pass the target commit tool's own schema, so an approved payload always runs as is.
 */
export async function createApprovalRequest(
  db: Store,
  cfg: ApprovalCfg,
  tools: Map<string, Tool>,
  r: ApprovalRequest & { studentId: string; idempotencyKey: string; supersedesId: string | null },
): Promise<{ ok: true; approvalId: string; ref: string } | { ok: false; error: string }> {
  const tool = tools.get(r.tool);
  if (!tool || tool.level !== 'commit' || (r.viaRequestTool && !tool.requestable)) return { ok: false, error: `"${r.tool}" is not an action that can be approved` };
  if (tool.prepare) {
    const p = await tool.prepare({ db, studentId: r.studentId }, { target: r.target, payload: r.payload });
    if (!p.ok) return p;
    r = { ...r, payload: p.payload, target: p.target };
  }
  const check = tool.input.safeParse({ approvalId: PLACEHOLDER_ID, action: r.action, ...(r.target !== null ? { target: r.target } : {}), payload: r.payload });
  if (!check.success) {
    return { ok: false, error: `payload does not fit ${r.tool}: ${check.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ').slice(0, 200)}` };
  }

  const pending = await db.listPendingApprovals(r.studentId);
  if (pending.length >= cfg.maxPending) return { ok: false, error: `too many open requests (${pending.length}); ask the student to answer the open cards first` };

  const canonical = { tool: r.tool, action: r.action, target: r.target, payload: r.payload };
  const hash = payloadHash(r.tool, canonical);
  const approvalId = await db.createApproval({
    student_id: r.studentId,
    tool: r.tool,
    action: r.action,
    target: r.target,
    canonical_payload: canonical,
    payload_hash: hash,
    status: 'pending',
    expires_at: new Date(Date.now() + cfg.ttlMinutes * 60_000).toISOString(),
    kind: r.kind,
    idempotency_key: r.idempotencyKey,
    supersedes_id: r.supersedesId,
  });
  return { ok: true, approvalId, ref: shortRef(hash) };
}
