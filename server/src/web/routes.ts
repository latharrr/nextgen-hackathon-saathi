import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parseButtonId } from '../approvals/inbound.js';
import type { ApprovalRow, ChatRow, Store } from '../db/store.js';
import type { Log } from '../log.js';
import type { InboundEvent } from '../whatsapp/parse.js';
import { fromOrigin, sessionStudent } from './auth.js';
import { webStudentAddress } from './sender.js';

type Opts = { store: Store; log: Log; phoneId: string; origin: string };

const MAX_TEXT = 4000; // the same cap as a WhatsApp text (parse.ts)
const PAGE = 50;
const ChatBody = z.object({ text: z.string().max(20_000) });
const TapBody = z.object({ buttonId: z.string().max(256) });
const Cursor = z.coerce.number().int().min(0).optional();
const HistoryQuery = z.object({ before: Cursor, after: Cursor });
const TITLES = { yes: 'Yes', edit: 'Edit', no: 'No' } as const;

export type ChatItem = { seq: number; mine: boolean; body: string; card?: true; buttons?: { id: string; title: string }[]; decided?: string };

const decidedLabel = (a: ApprovalRow | null) =>
  a?.decision === 'yes' ? 'Approved' : a?.decision === 'no' ? 'Declined' : a?.decision === 'edit' ? 'Edit asked' : a?.status === 'superseded' ? 'Replaced' : a?.status === 'expired' ? 'Expired' : 'Closed';

/** A history row as the page shows it: a card keeps its buttons only while its approval is still pending. */
async function toItem(store: Store, studentId: string, r: ChatRow): Promise<ChatItem> {
  const meta = r.meta ?? {};
  const base: ChatItem = { seq: r.seq, mine: r.direction === 'in', body: r.kind === 'button' && typeof meta.title === 'string' ? meta.title : r.body ?? '' };
  if (r.kind !== 'interactive') return base;
  const approval = typeof meta.approval_id === 'string' ? await store.getApproval(meta.approval_id, studentId) : null;
  if (approval?.status === 'pending' && Array.isArray(meta.buttons)) return { ...base, card: true, buttons: meta.buttons as ChatItem['buttons'] };
  return { ...base, card: true, decided: decidedLabel(approval) };
}

/**
 * Web chat in front of the same pipeline as WhatsApp: a message or a tap becomes an inbound event on the same queue,
 * and the same worker runs the model turn, cards and decisions. The student always comes from the session cookie,
 * never from the request body; nothing here decides or approves anything.
 */
export async function webChatRoutes(app: FastifyInstance, o: Opts) {
  const enqueue = async (studentId: string, ev: Partial<InboundEvent>) => {
    await o.store.enqueueInbound([{ waMessageId: `web.${randomUUID()}`, from: webStudentAddress(studentId), waTimestamp: new Date().toISOString(), phoneNumberId: o.phoneId, kind: 'text', ...ev }]);
  };

  app.post('/web-chat', async (req, reply) => {
    if (!fromOrigin(req, o.origin)) return reply.code(403).send({ error: 'forbidden' });
    const studentId = await sessionStudent(o.store, req);
    if (!studentId) return reply.code(401).send({ error: 'sign in' });
    const b = ChatBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: 'bad request' });
    const text = b.data.text.trim();
    if (!text) return reply.code(400).send({ error: 'empty message' });
    await enqueue(studentId, { kind: 'text', text: text.slice(0, MAX_TEXT), ...(text.length > MAX_TEXT ? { truncated: true } : {}) });
    return reply.code(202).send({ ok: true });
  });

  // A card button: only a well-formed appr:<id>:<hash12>:<choice> id of this student's own card is queued; the worker's
  // decision path still checks the hash, the owner and that it is pending, then runs the commit guard.
  app.post('/web-chat/tap', async (req, reply) => {
    if (!fromOrigin(req, o.origin)) return reply.code(403).send({ error: 'forbidden' });
    const studentId = await sessionStudent(o.store, req);
    if (!studentId) return reply.code(401).send({ error: 'sign in' });
    const b = TapBody.safeParse(req.body);
    const parsed = b.success ? parseButtonId(b.data.buttonId) : null;
    if (!b.success || !parsed) return reply.code(400).send({ error: 'bad request' });
    if (!(await o.store.getApproval(parsed.approvalId, studentId))) return reply.code(404).send({ error: 'no such card' });
    await enqueue(studentId, { kind: 'button', buttonId: b.data.buttonId, buttonTitle: TITLES[parsed.choice] });
    return reply.code(202).send({ ok: true });
  });

  // The latest 50 (or the 50 before `before`, for scrolling up), or what came after `after` (live updates).
  app.get('/web-chat/history', async (req, reply) => {
    const studentId = await sessionStudent(o.store, req);
    if (!studentId) return reply.code(401).send({ error: 'sign in' });
    const q = HistoryQuery.safeParse(req.query);
    if (!q.success || (q.data.before !== undefined && q.data.after !== undefined)) return reply.code(400).send({ error: 'bad request' });
    const rows = await o.store.chatHistory(studentId, { ...q.data, limit: q.data.after !== undefined ? 200 : PAGE });
    const items = await Promise.all(rows.map((r) => toItem(o.store, studentId, r)));
    return reply.header('cache-control', 'no-store').send({ messages: items, more: q.data.after === undefined && rows.length === PAGE });
  });
}
