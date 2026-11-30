/** Test/simulator-only commit tool. Never part of the production registry (app.ts defaultTools). */
import { z } from 'zod';
import type { Tool } from '../src/tools/registry.js';

export const fakeCommitRuns: { studentId: string; input: unknown }[] = [];

export const fakeCommitWithCard: Tool<{ approvalId: string; action: 'send'; target?: string; payload: { note: string } }> = {
  name: 'fake_commit_with_card',
  description: 'MOCK outward action used to exercise approval cards',
  level: 'commit',
  idempotent: false,
  requestable: true,
  input: z.object({ approvalId: z.string().uuid(), action: z.literal('send'), target: z.string().max(200).optional(), payload: z.object({ note: z.string().min(1).max(300) }).strict() }).strict(),
  describe: (r) => `Done. MOCK sent: "${String((r.proof as { sent?: string })?.sent ?? '')}" (receipt ${String((r.proof as { receipt?: string })?.receipt ?? '?')}).`,
  run: async (ctx, input) => {
    fakeCommitRuns.push({ studentId: ctx.studentId, input });
    return { ok: true, data: { sent: input.payload.note }, proof: { sent: input.payload.note, receipt: `MOCK-${input.approvalId.slice(0, 8)}` } };
  },
};
