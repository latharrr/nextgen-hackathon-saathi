import type { Env } from '../env.js';
import type { Log } from '../log.js';
import { makeMessagesProvider } from '../agent/providers/anthropic.js';
import { FileFrontStore } from './choice.js';
import { FrontDesk } from './front.js';
import { liveTransport, MockTransport } from './send.js';
import { ovenAgent, receptionistAgent, saathiAgent } from './agents/index.js';

/** Builds the front desk from env. Oven Express uses its own Coarena key; without one it answers with a fixed line. */
export function makeFront(env: Env, log: Log): FrontDesk {
  const tx = env.WA_SEND_MODE === 'mock'
    ? new MockTransport()
    : liveTransport({ token: env.WA_TOKEN!, phoneId: env.WA_PHONE_ID, graphVersion: env.WA_GRAPH_VERSION, timeoutMs: env.WA_FETCH_TIMEOUT_MS });
  const ovenKey = env.OVEN_COARENA_API_KEY;
  const ovenModel = env.OVEN_COARENA_MODEL ?? env.COARENA_MODEL;
  const oven = ovenKey && ovenModel && env.LLM_MODE === 'live'
    ? makeMessagesProvider({ name: 'coarena-oven', apiKey: ovenKey, model: ovenModel, baseURL: env.COARENA_BASE_URL, timeoutMs: env.LLM_TIMEOUT_MS, maxOutputTokens: 400 })
    : null;
  return new FrontDesk({
    agents: [saathiAgent, receptionistAgent, ovenAgent(oven)],
    store: new FileFrontStore(env.ROUTER_STATE_FILE, env.PHONE_HASH_PEPPER),
    tx,
    log,
  });
}
