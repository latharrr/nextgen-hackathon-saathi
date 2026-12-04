import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseButtonId } from '../approvals/inbound.js';
import { WELCOME } from '../copy.js';
import type { Store } from '../db/store.js';
import type { Log } from '../log.js';
import { istDay } from '../queue/worker.js';
import { hashPhone } from '../redact.js';
import type { InboundEvent } from '../whatsapp/parse.js';
import { WEB_PREFIX, type WebSender } from './sender.js';

type Opts = { store: Store; log: Log; web: WebSender; pepper: string; phoneId: string; signupPerIpDaily: number };

const MAX_TEXT = 4000; // the same cap as a WhatsApp text (parse.ts)
/** Made by the page with crypto.randomUUID twice (or any 32+ url-safe chars); it is the browser's only credential. */
const SessionId = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
const ChatBody = z.object({ sessionId: SessionId, text: z.string().max(20_000) });
const TapBody = z.object({ sessionId: SessionId, buttonId: z.string().max(256) });
const PollBody = z.object({ sessionId: SessionId, after: z.number().int().min(0).default(0) });
const TITLES = { yes: 'Yes', edit: 'Edit', no: 'No' } as const;

/** The session id is never stored: the student's address is a peppered hash of it. */
export const webAddress = (pepper: string, sessionId: string) => `${WEB_PREFIX}${hashPhone(pepper, `web-session:${sessionId}`).slice(0, 32)}`;

/**
 * Web chat in front of the same pipeline as WhatsApp: a message or a tap becomes an inbound event on the same queue,
 * and the same worker runs signup, the model turn, cards and decisions. Nothing here decides or approves anything.
 */
export async function webChatRoutes(app: FastifyInstance, o: Opts) {
  const enqueue = async (address: string, ev: Partial<InboundEvent>) => {
    await o.store.enqueueInbound([{ waMessageId: `web.${randomUUID()}`, from: address, waTimestamp: new Date().toISOString(), phoneNumberId: o.phoneId, kind: 'text', ...ev }]);
  };

  app.post('/web-chat', async (req, reply) => {
    const b = ChatBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'bad request' });
    const text = b.data.text.trim();
    if (!text) return reply.code(400).send({ error: 'empty message' });
    const address = webAddress(o.pepper, b.data.sessionId);
    // No access code on the web: a new session's first message makes its student and gets the welcome. New sessions
    // are free to make, so new students are capped per IP per day.
    if (!(await o.store.findActiveStudentByPhone(address))) {
      const ok = await o.store.bumpDailyCounter(istDay(), 'web_unregistered', hashPhone(o.pepper, `ip:${req.ip}`), o.signupPerIpDaily);
      if (!ok) return reply.code(429).send({ error: 'too many attempts today' });
      await o.store.createStudent(address, null);
      for (const body of WELCOME) await o.web.sendText(address, body, { outboxId: 'web.welcome', kind: 'signup' });
    }
    await enqueue(address, { kind: 'text', text: text.slice(0, MAX_TEXT), ...(text.length > MAX_TEXT ? { truncated: true } : {}) });
    return reply.code(202).send({ ok: true });
  });

  // A card button: only a well-formed appr:<id>:<hash12>:<choice> id is queued; the worker's decision path checks the
  // hash, that the card belongs to this student and is still pending, then runs the commit guard.
  app.post('/web-chat/tap', async (req, reply) => {
    const b = TapBody.safeParse(req.body);
    const parsed = b.success ? parseButtonId(b.data.buttonId) : null;
    if (!b.success || !parsed) return reply.code(400).send({ error: 'bad request' });
    const address = webAddress(o.pepper, b.data.sessionId);
    if (!(await o.store.findActiveStudentByPhone(address))) return reply.code(403).send({ error: 'sign in first' });
    await enqueue(address, { kind: 'button', buttonId: b.data.buttonId, buttonTitle: TITLES[parsed.choice] });
    return reply.code(202).send({ ok: true });
  });

  app.post('/web-chat/poll', async (req, reply) => {
    const b = PollBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'bad request' });
    return { messages: o.web.read(webAddress(o.pepper, b.data.sessionId), b.data.after) };
  });
}
