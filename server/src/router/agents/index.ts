import type { AgentDef } from '../types.js';
import type { Provider } from '../../agent/types.js';

/** Saathi: the existing pipeline, unchanged. */
export const saathiAgent: AgentDef = { id: 'saathi', title: 'Saathi', description: 'Your student assistant: mail, reminders, jobs, LPU', mode: 'passthrough' };

const OVEN_SYSTEM = [
  'You are the Oven Express assistant on WhatsApp.',
  'Oven Express is a food business. The owner has not given you its menu, prices or timings yet.',
  'Never invent menu items, prices, offers or timings. If asked, say the details are being added and the owner will confirm.',
  'Reply in the same language as the customer, short and friendly, plain text, no markdown.',
].join(' ');

/** Oven Express: separate business from Tulips Oven. Shell until the owner supplies its menu and rules. */
export function ovenAgent(llm: Provider | null): AgentDef {
  return {
    id: 'oven', title: 'Oven Express', description: 'Oven Express menu and orders (setting up)', mode: 'reply',
    async handle(ctx) {
      if (!llm) return 'Oven Express is being set up. Please check back soon.';
      const turns = [...ctx.history, { role: 'user' as const, text: ctx.text }].map((t) => ({ role: t.role, parts: [{ type: 'text' as const, text: t.text }] }));
      const r = await llm.call({ system: OVEN_SYSTEM, turns, tools: [], signal: AbortSignal.timeout(30000) });
      return r.text || 'Sorry, I could not answer that. Please try again.';
    },
  };
}

/** Lathar Labs receptionist: lives on its own number and its own service. Not wired to this router yet. */
export const receptionistAgent: AgentDef = {
  id: 'receptionist', title: 'Lathar Labs', description: 'Lathar Labs AI receptionist', mode: 'reply',
  async handle() {
    return 'The Lathar Labs receptionist answers on its own WhatsApp number for now. Type "menu" to pick another agent.';
  },
};
