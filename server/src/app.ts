import Fastify from 'fastify';
import { runTurn } from './agent/loop.js';
import { ModelRouter } from './agent/models.js';
import { makeMessagesProvider } from './agent/providers/anthropic.js';
import { StubProvider } from './agent/providers/stub.js';
import type { Provider } from './agent/types.js';
import type { Env } from './env.js';
import type { Store } from './db/store.js';
import type { Log } from './log.js';
import { OutboxSender } from './queue/outbox.js';
import { Worker } from './queue/worker.js';
import { PHASE1_TOOLS } from './tools/phase1.js';
import { Dispatcher, type Tool } from './tools/registry.js';
import { LiveSender, MockSender, type WhatsAppSender } from './whatsapp/send.js';
import { webhookRoutes } from './whatsapp/webhook.js';

export function buildHttp(env: Env, store: Store, log: Log) {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 }); // no request logging: never log webhook headers/bodies
  app.get('/healthz', async () => ({ ok: true }));
  app.register(webhookRoutes, { store, log, appSecret: env.WA_APP_SECRET, verifyToken: env.WA_VERIFY_TOKEN, phoneId: env.WA_PHONE_ID });
  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    log.error({ err: err.message }, 'request error');
    reply.code(err.statusCode && err.statusCode < 500 ? err.statusCode : 500).send({ error: 'request failed' });
  });
  return app;
}

export function makeProviders(env: Env): { primary: Provider; fallback: Provider | null } {
  if (env.LLM_MODE === 'stub') return { primary: new StubProvider(), fallback: null };
  const common = { timeoutMs: env.LLM_TIMEOUT_MS, maxOutputTokens: env.LLM_MAX_OUTPUT_TOKENS };
  return {
    primary: makeMessagesProvider({ ...common, name: 'anthropic', apiKey: env.ANTHROPIC_API_KEY!, model: env.ANTHROPIC_MODEL }),
    fallback: env.coarenaOn ? makeMessagesProvider({ ...common, name: 'coarena', apiKey: env.COARENA_API_KEY!, model: env.COARENA_MODEL!, baseURL: env.COARENA_BASE_URL }) : null,
  };
}

export function makeSender(env: Env, store: Store): WhatsAppSender {
  if (env.WA_SEND_MODE === 'mock') return new MockSender(env.NODE_ENV !== 'test');
  return new LiveSender({ token: env.WA_TOKEN!, phoneId: env.WA_PHONE_ID, graphVersion: env.WA_GRAPH_VERSION, timeoutMs: env.WA_FETCH_TIMEOUT_MS, store });
}

export function buildRuntime(env: Env, store: Store, log: Log, o: { sender?: WhatsAppSender; providers?: { primary: Provider; fallback: Provider | null }; tools?: Tool[] } = {}) {
  const providers = o.providers ?? makeProviders(env);
  const sender = o.sender ?? makeSender(env, store);
  const router = new ModelRouter(providers.primary, providers.fallback, store, log);
  const dispatcher = new Dispatcher(o.tools ?? PHASE1_TOOLS, store, env.TOOL_TIMEOUT_MS);
  const loopDeps = { store, router, dispatcher, maxToolCalls: env.MAX_TOOL_CALLS_PER_TURN, historyMessages: env.HISTORY_MESSAGES, maxInputTokens: env.LLM_MAX_INPUT_TOKENS };
  const worker = new Worker(store, env, (ctx, text) => runTurn(loopDeps, ctx, text), log);
  const outbox = new OutboxSender(store, sender, log);
  return { worker, outbox, sender, router, dispatcher, providers };
}
