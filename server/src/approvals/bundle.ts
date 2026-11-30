/**
 * Bundled commit actions: one card, one Yes, 2-3 steps run in order ("submit the form, then mark the tracker").
 * The guard consumes the bundle's approval once; each step then runs through the dispatcher at its own fixed seq
 * (STEP_SEQ_BASE + k), so a retried job replays finished steps and only runs what is left. The first failure or
 * uncertain step stops the bundle: an unproven submit must never be recorded as "Applied".
 */
import { z } from 'zod';
import { bundlePartial } from '../copy.js';
import type { Tool, ToolResult } from '../tools/registry.js';
import { BODY_MAX, renderCard } from './card.js';

export const BUNDLE_STEP_TOOLS = ['submit_form', 'update_sheet_range', 'append_sheet_row'] as const;
const PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000';

const step = z.object({ tool: z.enum(BUNDLE_STEP_TOOLS), action: z.string().min(1).max(60), target: z.string().max(200).nullable(), payload: z.unknown() }).strict();
const bundlePayload = z.object({ steps: z.array(step).min(2).max(3) }).strict();
type Step = z.infer<typeof step>;
type BundleInput = { approvalId: string; action: 'run_in_order'; target?: string; payload: { steps: Step[] } };

export function bundleTool(get: (name: string) => Tool | undefined): Tool<BundleInput> {
  const line = (name: string, r: ToolResult) => get(name)?.describe?.(r) ?? 'done';
  /** Short reason for the partial-failure line ("Step 1 of 2 failed: <reason>."). */
  const reason = (r: ToolResult) => {
    const e = String(r.error ?? 'failed');
    if (e === 'submit_failed') return 'Google refused the submission';
    if (e === 'submit_uncertain' || e === 'tool timeout') return "I'm not sure the form went through (check its responses before trying again)";
    if (e === 'form_changed') return 'the form changed since the card';
    if (e.startsWith('write_uncertain')) return "I'm not sure the sheet update landed";
    if (e === 'missing_scope') return 'Google needs new permission for Sheets';
    return e.split(':')[0]!.replace(/_/g, ' ');
  };
  return {
    name: 'bundle',
    description: 'internal: run 2-3 approved commit steps in order after one approved card',
    level: 'commit',
    idempotent: false,
    resumable: true,
    runsSteps: true,
    timeoutMs: 60_000,
    // step tools and their values stay out of the audit log (each step writes its own privacy-safe row)
    audit: (input, r) => {
      const steps = ((input as { payload?: { steps?: { tool?: unknown }[] } })?.payload?.steps ?? []).map((s) => String(s.tool));
      const d = (r.data ?? {}) as { step?: number };
      return { input: `${steps.length} steps: ${steps.join(', ')}`, result: r.ok ? 'ok all steps' : `stopped at step ${d.step ?? '?'}: ${String(r.error).split(':')[0]}` };
    },
    input: z.object({ approvalId: z.string().uuid(), action: z.literal('run_in_order'), target: z.string().max(200).optional(), payload: bundlePayload }).strict(),
    /** Each step goes through its own tool's prepare and schema, so the hash covers exactly what each step will run. */
    prepare: async (ctx, req) => {
      const parsed = bundlePayload.safeParse(req.payload);
      if (!parsed.success) return { ok: false, error: `bundle payload: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ').slice(0, 200)}` };
      const steps: Step[] = [];
      for (const [k, s] of parsed.data.steps.entries()) {
        const tool = get(s.tool);
        if (!tool || tool.level !== 'commit' || tool.runsSteps) return { ok: false, error: `step ${k + 1}: ${s.tool} cannot be bundled` };
        let { payload, target } = s;
        if (tool.prepare) {
          const p = await tool.prepare(ctx, { target, payload });
          if (!p.ok) return { ok: false, error: `step ${k + 1}: ${p.error}` };
          ({ payload, target } = p);
        }
        const check = tool.input.safeParse({ approvalId: PLACEHOLDER_ID, action: s.action, ...(target !== null ? { target } : {}), payload });
        if (!check.success) return { ok: false, error: `step ${k + 1} does not fit ${s.tool}: ${check.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ').slice(0, 160)}` };
        steps.push({ ...s, target, payload });
      }
      const body = renderCard({ id: PLACEHOLDER_ID, payload_hash: '0'.repeat(64), canonical_payload: { tool: 'bundle', action: 'run_in_order', target: req.target, payload: { steps } } } as Parameters<typeof renderCard>[0]).body;
      if (body.includes('(shortened)') || body.length > BODY_MAX) return { ok: false, error: 'bundle_too_long: the steps do not fit on one card; send them as separate cards' };
      return { ok: true, payload: { steps }, target: req.target };
    },
    describe: (r) => ((r.proof as { lines?: string[] })?.lines ?? []).join('\n'),
    describeFailure: (r) => {
      const d = r.data as { step?: number; of?: number; reason?: string; done?: string[] } | null;
      return d?.step ? bundlePartial(d.step, d.of!, d.reason!, d.done?.length ? d.done.join(' ') : 'none') : null;
    },
    run: async (ctx, { approvalId, payload }) => {
      const done: string[] = [];
      const n = payload.steps.length;
      for (const [k, s] of payload.steps.entries()) {
        const r = await ctx.runStep!(k, { name: s.tool, input: { approvalId, action: s.action, ...(s.target !== null ? { target: s.target } : {}), payload: s.payload } });
        if (!r.ok) return { ok: false, data: { step: k + 1, of: n, reason: reason(r), done }, error: 'bundle_step_failed' };
        done.push(line(s.tool, r));
      }
      return { ok: true, data: null, proof: { lines: done } };
    },
  };
}
