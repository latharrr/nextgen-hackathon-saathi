import type { FastifyInstance } from 'fastify';
import type { Store } from '../db/store.js';
import type { Log } from '../log.js';
import { parseWebhook } from './parse.js';
import { safeEqual, verifySignature } from './signature.js';

import type { FrontDesk } from '../router/front.js';
import type { ForwardFn } from '../router/forward.js';

type Opts = { store: Store; log: Log; appSecret: string; verifyToken: string; phoneId: string; front?: FrontDesk; forwards?: Record<string, ForwardFn> };

export async function webhookRoutes(app: FastifyInstance, o: Opts) {
  // Scoped to this plugin: keep the exact raw bytes, the signature is over them.
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.get('/webhook', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    if (q['hub.mode'] === 'subscribe' && safeEqual(q['hub.verify_token'] ?? '', o.verifyToken)) {
      return reply.type('text/plain').send(q['hub.challenge'] ?? '');
    }
    return reply.code(403).send();
  });

  app.post('/webhook', async (req, reply) => {
    const raw = req.body;
    if (!Buffer.isBuffer(raw) || !verifySignature(raw, req.headers['x-hub-signature-256'] as string | undefined, o.appSecret)) {
      o.log.warn({ ip: req.ip }, 'webhook signature rejected');
      return reply.code(401).send();
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return reply.code(400).send();
    }
    const { messages, statuses } = parseWebhook(payload);
    const ours = messages.filter((m) => m.phoneNumberId === o.phoneId);
    if (ours.length !== messages.length) o.log.info({ ignored: messages.length - ours.length }, 'messages for another phone_number_id ignored');

    // Front desk (off unless ROUTER_ENABLED): menu and other agents are answered here; only Saathi's messages continue below.
    let toSaathi = ours;
    if (o.front && ours.length) {
      const routed = await o.front.route(ours);
      toSaathi = routed.passthrough;
      void routed.background; // slow agent replies never hold the ack
      // Messages for the receptionist: Meta's original body and signature go to its own service. Fire and forget; it dedupes by message id.
      const sig = req.headers['x-hub-signature-256'] as string | undefined;
      for (const id of routed.forwardAgents) void o.forwards?.[id]?.(raw, sig);
    }
    if (toSaathi.length) {
      try {
        await o.store.enqueueInbound(toSaathi); // durable BEFORE ack; Meta retries on non-200
      } catch (e) {
        o.log.error({ err: (e as Error).message }, 'inbound enqueue failed');
        return reply.code(503).send();
      }
    }
    // Delivery receipts for what the forwarded services (receptionist, Oven) sent from this number go to it as well (status-only bodies).
    if (o.front && o.forwards && !messages.length && statuses.length) for (const f of Object.values(o.forwards)) void f(raw, req.headers['x-hub-signature-256'] as string | undefined);
    for (const s of statuses.filter((x) => x.phoneNumberId === o.phoneId)) {
      const matched = await o.store.applyDeliveryStatus(s.waMessageId, s.status).catch(() => false);
      if (!matched) o.log.debug({ status: s.status }, 'status for unknown outbox message');
    }
    return reply.code(200).send();
  });
}
