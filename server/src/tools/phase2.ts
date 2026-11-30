import { z } from 'zod';
import { FACT_KEYS, factLabel, validateFact } from '../profile/facts.js';
import type { Tool, ToolCtx } from './registry.js';

const cardResult = (r: Awaited<ReturnType<ToolCtx['requestApproval']>>) =>
  r.ok
    ? { ok: true, data: { approvalId: r.approvalId, ref: r.ref, status: 'card sent; waiting for the student to tap Yes, Edit or No. Nothing has happened yet.' }, approvalId: r.approvalId }
    : { ok: false, data: null, error: r.error };

/** The only way the model can ask for a commit action. Unknown keys rejected: no hash, status or level can be passed in. */
export const requestApproval: Tool<{ tool: string; action: string; target?: string; payload: Record<string, unknown> }> = {
  name: 'request_approval',
  description:
    'Ask the student to approve an outward action. Sends them a Yes / Edit / No card. The action runs only if they tap Yes; you will not run it yourself. Use this for any send, submit, apply or write.',
  level: 'draft',
  idempotent: false,
  input: z.object({ tool: z.string().min(1).max(60), action: z.string().min(1).max(60), target: z.string().max(200).optional(), payload: z.record(z.string(), z.unknown()) }).strict(),
  // payload values (sheet cells, notes) stay out of the audit log; the approval row holds them
  audit: (input, r) => {
    const i = (input ?? {}) as { tool?: unknown; action?: unknown; payload?: unknown };
    return { input: `${String(i.tool)}/${String(i.action)} payload ${JSON.stringify(i.payload ?? {}).length} bytes`, result: r.ok ? `card ${String((r.data as { ref?: string })?.ref ?? '')}` : String(r.error) };
  },
  run: async (ctx, i) => {
    return cardResult(await ctx.requestApproval({ tool: i.tool, action: i.action, target: i.target ?? null, payload: i.payload, kind: 'action', viaRequestTool: true }));
  },
};

export const proposeFact: Tool<{ key: (typeof FACT_KEYS)[number]; value: string; source: 'student_message' | 'tool_output' | 'web' | 'email' | 'document' }> = {
  name: 'propose_fact',
  description:
    "Propose saving one fact the student stated in their own message. Sends a confirm card; the fact is used only after they tap Yes. source must be 'student_message'; facts from tools, web pages, email or documents are refused.",
  level: 'draft',
  idempotent: false,
  input: z.object({ key: z.enum(FACT_KEYS), value: z.string().min(1).max(200), source: z.enum(['student_message', 'tool_output', 'web', 'email', 'document']) }).strict(),
  run: async (ctx, i) => {
    if (i.source !== 'student_message') return { ok: false, data: null, error: "facts can only come from the student's own message" };
    const v = validateFact(i.key, i.value);
    if (!v.ok) return { ok: false, data: null, error: v.error };
    await ctx.db.suggestFact(ctx.studentId, i.key, v.value, `student_message:${ctx.waMessageId}`);
    return cardResult(await ctx.requestApproval({ tool: 'fact_confirm', action: 'confirm', target: i.key, payload: { key: i.key, value: v.value }, kind: 'fact' }));
  },
};

export const getProfile: Tool<Record<string, never>> = {
  name: 'get_profile',
  description: "What Saathi knows about the student: confirmed facts, and separately any unconfirmed suggestions. Answer 'what do you know about me' from this only.",
  level: 'read',
  idempotent: true,
  input: z.object({}).strict(),
  run: async (ctx) => {
    const [facts, pending] = await Promise.all([ctx.db.listFacts(ctx.studentId), ctx.db.listPendingApprovals(ctx.studentId)]);
    const confirmed = Object.fromEntries(facts.filter((f) => f.status === 'confirmed').map((f) => [f.key, f.value]));
    const unconfirmed = pending
      .filter((a) => a.tool === 'fact_confirm')
      .map((a) => a.canonical_payload.payload as { key: string; value: string })
      .map((p) => ({ key: p.key, value: p.value, status: 'UNCONFIRMED: not saved until the student taps Yes' }));
    return { ok: true, data: { confirmed, unconfirmed } };
  },
};

export const forgetFact: Tool<{ key: (typeof FACT_KEYS)[number] }> = {
  name: 'forget_fact',
  description: 'Ask to delete one saved fact. Sends a confirm card; the fact is deleted only after the student taps Yes.',
  level: 'draft',
  idempotent: false,
  input: z.object({ key: z.enum(FACT_KEYS) }).strict(),
  run: async (ctx, { key }) => {
    const facts = await ctx.db.listFacts(ctx.studentId);
    if (!facts.some((f) => f.key === key)) return { ok: false, data: null, error: `nothing saved for ${key}` };
    return cardResult(await ctx.requestApproval({ tool: 'fact_forget', action: 'forget', target: key, payload: { key }, kind: 'fact' }));
  },
};

// ---------------------------------------------------------------- internal commit tools (never offered to the model)

const commitBase = { approvalId: z.string().uuid(), target: z.string().max(200).optional() };

export const factConfirm: Tool<{ approvalId: string; action: 'confirm'; target?: string; payload: { key: (typeof FACT_KEYS)[number]; value: string } }> = {
  name: 'fact_confirm',
  description: 'internal: save a confirmed fact after an approved card',
  level: 'commit',
  idempotent: true,
  input: z.object({ ...commitBase, action: z.literal('confirm'), payload: z.object({ key: z.enum(FACT_KEYS), value: z.string().min(1).max(200) }).strict() }).strict(),
  describe: (r) => `Saved to your profile: ${String((r.proof as { saved?: string })?.saved ?? '')}.`,
  run: async (ctx, { payload }) => {
    const v = validateFact(payload.key, payload.value);
    if (!v.ok) return { ok: false, data: null, error: v.error };
    await ctx.db.confirmFact(ctx.studentId, payload.key, v.value, `approved_card:${ctx.waMessageId}`);
    return { ok: true, data: { key: payload.key }, proof: { saved: `${factLabel(payload.key)} = ${v.value}` } };
  },
};

export const factForget: Tool<{ approvalId: string; action: 'forget'; target?: string; payload: { key: (typeof FACT_KEYS)[number] } }> = {
  name: 'fact_forget',
  description: 'internal: delete a fact after an approved card',
  level: 'commit',
  idempotent: true,
  input: z.object({ ...commitBase, action: z.literal('forget'), payload: z.object({ key: z.enum(FACT_KEYS) }).strict() }).strict(),
  describe: (r) => `Removed ${String((r.proof as { removed?: string })?.removed ?? 'it')} from your profile.`,
  run: async (ctx, { payload }) => {
    const deleted = await ctx.db.deleteFact(ctx.studentId, payload.key, false);
    return { ok: true, data: { deleted }, proof: { removed: factLabel(payload.key) } };
  },
};

export const PROFILE_TOOLS = [requestApproval, proposeFact, getProfile, forgetFact, factConfirm, factForget] as Tool[];
