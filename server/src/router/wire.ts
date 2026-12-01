import type { Env } from '../env.js';
import type { Log } from '../log.js';
import { makeMessagesProvider } from '../agent/providers/anthropic.js';
import { FileFrontStore } from './choice.js';
import { FrontDesk } from './front.js';
import { liveTransport, MockTransport } from './send.js';
import { makeForward, type ForwardFn } from './forward.js';
import { ovenAgent, receptionistAgentDef, saathiAgent } from './agents/index.js';

/** Builds the front desk from env. Oven Express uses Claude Haiku (ANTHROPIC_API_KEY + OVEN_ANTHROPIC_MODEL); without both it answers with a fixed line. */
/** One forward function per forward agent that has a URL. */
export function makeForwarders(env: Env): Record<string, ForwardFn> {
  const out: Record<string, ForwardFn> = {};
  if (env.RECEPTIONIST_FORWARD_URL) out.receptionist = makeForward(env.RECEPTIONIST_FORWARD_URL);
  if (env.OVEN_FORWARD_URL) out.oven = makeForward(env.OVEN_FORWARD_URL);
  return out;
}

export function makeFront(env: Env, log: Log): FrontDesk {
  const tx = env.WA_SEND_MODE === 'mock'
    ? new MockTransport()
    : liveTransport({ token: env.WA_TOKEN!, phoneId: env.WA_PHONE_ID, graphVersion: env.WA_GRAPH_VERSION, timeoutMs: env.WA_FETCH_TIMEOUT_MS });
  const ovenKey = env.ANTHROPIC_API_KEY;
  const ovenModel = env.OVEN_ANTHROPIC_MODEL;
  const oven = ovenKey && ovenModel && env.LLM_MODE === "live"
    ? makeMessagesProvider({ name: "anthropic-oven", apiKey: ovenKey, model: ovenModel, timeoutMs: env.LLM_TIMEOUT_MS, maxOutputTokens: 400 })
    : null;
  return new FrontDesk({
    agents: [saathiAgent, receptionistAgentDef(env.RECEPTIONIST_FORWARD_URL), ovenAgent(oven, env.OVEN_FORWARD_URL, (env.OVEN_ALLOWED_PHONES ?? '').split(',').map((x) => x.trim()).filter(Boolean))].filter((a) => !(env.DISABLED_AGENTS ?? '').split(',').map((x) => x.trim().toLowerCase()).includes(a.id)),
    store: new FileFrontStore(env.ROUTER_STATE_FILE, env.PHONE_HASH_PEPPER),
    tx,
    log,
  });
}
