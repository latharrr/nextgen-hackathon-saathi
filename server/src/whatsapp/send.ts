import { randomUUID } from 'node:crypto';
import { SIGNUP_LINES } from '../copy.js';
import type { Store } from '../db/store.js';
import { hasLink } from './limits.js';

export type SendResult =
  | { kind: 'sent'; waMessageId: string }
  | { kind: 'rejected'; code?: number; subcode?: number; message: string; windowClosed: boolean }
  | { kind: 'retryable'; message: string }
  | { kind: 'unknown'; message: string };

export type SendCtx = { outboxId: string; kind: 'text' | 'signup' };

export type Button = { id: string; title: string };

export interface WhatsAppSender {
  sendText(to: string, body: string, ctx: SendCtx): Promise<SendResult>;
  /** Reply-buttons message: max 3 buttons, title <= 20 chars, id <= 256, body <= 1024 (Cloud API limits). */
  sendInteractive(to: string, body: string, buttons: Button[], ctx: { outboxId: string }): Promise<SendResult>;
  sendTemplate(to: string, name: string, lang: string, params: string[], ctx: { outboxId: string }): Promise<SendResult>;
  /** Blue ticks + "typing…" for an inbound message, in one call. Never throws; failures come back as a code. */
  markReadAndTyping(waMessageId: string): Promise<TypingResult>;
  /** A reaction on the student's message ('' removes it). Never throws; failures come back as a code. */
  react(to: string, waMessageId: string, emoji: string): Promise<TypingResult>;
}
export type TypingResult = { ok: true } | { ok: false; code: string };

export const GRAPH = { WINDOW_CLOSED: 131047, RECIPIENT_NOT_ALLOWED: 131030 } as const;
const RATE_LIMIT_CODES = new Set([4, 80007, 130429, 131056]);

export class RecipientRefused extends Error {}

/** Default sender: records to memory, never touches the network. */
export class MockSender implements WhatsAppSender {
  sent: { to: string; body: string; kind: string; template?: string; buttons?: Button[] }[] = [];
  /** Tests can queue canned results; otherwise every send succeeds. */
  next: SendResult[] = [];
  constructor(private print = false) {}
  private result(): SendResult {
    return this.next.shift() ?? { kind: 'sent', waMessageId: `wamid.MOCK.${randomUUID()}` };
  }
  async sendText(to: string, body: string, ctx: SendCtx) {
    const r = this.result();
    if (r.kind === 'sent') this.sent.push({ to, body, kind: ctx.kind });
    if (this.print) console.log(`[MockSender -> ${to}] ${body}`);
    return r;
  }
  async sendInteractive(to: string, body: string, buttons: Button[], _ctx?: { outboxId: string }) {
    const r = this.result();
    if (r.kind === 'sent') this.sent.push({ to, body, kind: 'interactive', buttons });
    if (this.print) console.log(`[MockSender -> ${to}] ${body}\n  ${buttons.map((b) => `[${b.title}]`).join(' ')}`);
    return r;
  }
  async sendTemplate(to: string, name: string, _lang: string, params: string[], _ctx?: { outboxId: string }) {
    const r = this.result();
    if (r.kind === 'sent') this.sent.push({ to, body: params.join(' | '), kind: 'template', template: name });
    return r;
  }
  typing: string[] = [];
  async markReadAndTyping(waMessageId: string): Promise<TypingResult> {
    this.typing.push(waMessageId);
    return { ok: true };
  }
  reactions: { to: string; waMessageId: string; emoji: string }[] = [];
  async react(to: string, waMessageId: string, emoji: string): Promise<TypingResult> {
    this.reactions.push({ to, waMessageId, emoji });
    return { ok: true };
  }
}

type LiveOpts = { token: string; phoneId: string; graphVersion: string; timeoutMs: number; typingTimeoutMs?: number; store: Store; fetchImpl?: typeof fetch };

export class LiveSender implements WhatsAppSender {
  constructor(private o: LiveOpts) {}

  /** Hard recipient check before any HTTP call: a registered student, or a fixed signup line. */
  private async assertAllowed(to: string, body: string, kind: 'text' | 'signup' | 'template' | 'interactive') {
    if (kind === 'signup' && SIGNUP_LINES.includes(body)) return;
    if (await this.o.store.isActiveStudentPhone(to)) return;
    throw new RecipientRefused('recipient is not an active student');
  }

  async sendText(to: string, body: string, ctx: SendCtx) {
    await this.assertAllowed(to, body, ctx.kind);
    // a part carries at most one link (splitLinks), so the preview is for that link
    return this.post({ messaging_product: 'whatsapp', to: to.replace(/^\+/, ''), type: 'text', text: { body, preview_url: hasLink(body) } });
  }

  async sendInteractive(to: string, body: string, buttons: Button[]) {
    await this.assertAllowed(to, body, 'interactive');
    if (buttons.length < 1 || buttons.length > 3 || buttons.some((b) => b.title.length > 20 || b.id.length > 256) || body.length > 1024) {
      return { kind: 'rejected' as const, message: 'interactive message exceeds Cloud API limits', windowClosed: false };
    }
    return this.post({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: to.replace(/^\+/, ''),
      type: 'interactive',
      interactive: { type: 'button', body: { text: body }, action: { buttons: buttons.map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title } })) } },
    });
  }

  async sendTemplate(to: string, name: string, lang: string, params: string[]) {
    await this.assertAllowed(to, '', 'template');
    return this.post({
      messaging_product: 'whatsapp',
      to: to.replace(/^\+/, ''),
      type: 'template',
      template: { name, language: { code: lang }, components: params.length ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }] : [] },
    });
  }

  /** https://developers.facebook.com/docs/whatsapp/cloud-api/typing-indicators (read receipt and typing in one request). */
  async markReadAndTyping(waMessageId: string): Promise<TypingResult> {
    try {
      const res = await (this.o.fetchImpl ?? fetch)(`https://graph.facebook.com/${this.o.graphVersion}/${this.o.phoneId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.o.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: waMessageId, typing_indicator: { type: 'text' } }),
        signal: AbortSignal.timeout(this.o.typingTimeoutMs ?? 3000),
      });
      if (res.ok) return { ok: true };
      const b = (await res.json().catch(() => null)) as { error?: { code?: number } } | null;
      return { ok: false, code: `http_${res.status}${b?.error?.code !== undefined ? `_graph_${b.error.code}` : ''}` }; // code only: never the body
    } catch (e) {
      return { ok: false, code: (e as Error).name === 'TimeoutError' ? 'timeout' : 'network' };
    }
  }

  /**
   * https://developers.facebook.com/docs/whatsapp/cloud-api/messages/reaction-messages: type "reaction" with the message
   * id and the emoji. Removing with an empty emoji is not stated on that page (unverified). Best effort, never retried.
   */
  async react(to: string, waMessageId: string, emoji: string): Promise<TypingResult> {
    try {
      if (!(await this.o.store.isActiveStudentPhone(to))) return { ok: false, code: 'recipient_refused' };
      const res = await (this.o.fetchImpl ?? fetch)(`https://graph.facebook.com/${this.o.graphVersion}/${this.o.phoneId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.o.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: to.replace(/^\+/, ''), type: 'reaction', reaction: { message_id: waMessageId, emoji } }),
        signal: AbortSignal.timeout(this.o.typingTimeoutMs ?? 3000),
      });
      return res.ok ? { ok: true } : { ok: false, code: `http_${res.status}` }; // code only: never the body
    } catch (e) {
      return { ok: false, code: (e as Error).name === 'TimeoutError' ? 'timeout' : 'network' };
    }
  }

  private async post(payload: unknown): Promise<SendResult> {
    const url = `https://graph.facebook.com/${this.o.graphVersion}/${this.o.phoneId}/messages`;
    let res: Response;
    try {
      res = await (this.o.fetchImpl ?? fetch)(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.o.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.o.timeoutMs),
      });
    } catch (e) {
      return { kind: 'unknown', message: (e as Error).name }; // timeout / reset: acceptance unknown
    }
    return classifyGraphResponse(res.status, await res.json().catch(() => null));
  }
}

export function classifyGraphResponse(status: number, body: unknown): SendResult {
  const b = (body ?? {}) as { messages?: { id?: string }[]; error?: { code?: number; error_subcode?: number; message?: string; is_transient?: boolean } };
  if (status >= 200 && status < 300) {
    const id = b.messages?.[0]?.id;
    return id ? { kind: 'sent', waMessageId: id } : { kind: 'unknown', message: '2xx without message id' };
  }
  const err = b.error;
  if (!err) return { kind: 'unknown', message: `http ${status} without Graph error body` };
  const message = `graph ${err.code ?? '?'}: ${err.message ?? ''}`.slice(0, 200);
  if (status === 429 || (err.code !== undefined && RATE_LIMIT_CODES.has(err.code)) || (status >= 500 && err.is_transient)) return { kind: 'retryable', message };
  if (status >= 500) return { kind: 'unknown', message };
  return { kind: 'rejected', code: err.code, subcode: err.error_subcode, message, windowClosed: err.code === GRAPH.WINDOW_CLOSED };
}
