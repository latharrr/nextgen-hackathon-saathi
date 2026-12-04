import { randomUUID } from 'node:crypto';
import type { Button, SendCtx, SendResult, TypingResult, WhatsAppSender } from '../whatsapp/send.js';

/** Web chat students have addresses like `web:<hash>` in the wa_phone column; WhatsApp numbers always start with +. */
export const WEB_PREFIX = 'web:';
export const isWebAddress = (to: string) => to.startsWith(WEB_PREFIX);

export type WebMessage = { seq: number; id: string; kind: 'text' | 'card'; body: string; buttons?: Button[] };

const KEEP_PER_ADDRESS = 200;

/**
 * Delivers outbox rows for web chat students into a mailbox the page polls. Never touches the network.
 * shortcut: in memory per process (a restart loses unread replies); move to a table if web chat ever runs beyond local.
 */
export class WebSender implements WhatsAppSender {
  private boxes = new Map<string, WebMessage[]>();
  private seq = 0;

  private put(to: string, kind: WebMessage['kind'], body: string, buttons?: Button[]): SendResult {
    const id = `web.out.${randomUUID()}`;
    const box = this.boxes.get(to) ?? [];
    box.push({ seq: ++this.seq, id, kind, body, ...(buttons ? { buttons } : {}) });
    this.boxes.set(to, box.slice(-KEEP_PER_ADDRESS));
    return { kind: 'sent', waMessageId: id };
  }

  /** Messages for one address with seq above `after`, oldest first. */
  read(to: string, after: number): WebMessage[] {
    return (this.boxes.get(to) ?? []).filter((m) => m.seq > after);
  }

  async sendText(to: string, body: string, _ctx: SendCtx) {
    return this.put(to, 'text', body);
  }
  async sendInteractive(to: string, body: string, buttons: Button[], _ctx: { outboxId: string }) {
    return this.put(to, 'card', body, buttons);
  }
  async sendTemplate(to: string, _name: string, _lang: string, params: string[], _ctx: { outboxId: string }) {
    return this.put(to, 'text', params.join('\n')); // no 24-hour window on the web: the template's values as plain text
  }
  async markReadAndTyping(): Promise<TypingResult> {
    return { ok: true };
  }
  async react(): Promise<TypingResult> {
    return { ok: true };
  }
}

/** Sends `web:` recipients to the web mailbox and everyone else to the WhatsApp sender, so web replies never reach Meta. */
export class RoutingSender implements WhatsAppSender {
  constructor(private wa: WhatsAppSender, private web: WebSender) {}
  private pick = (to: string) => (isWebAddress(to) ? this.web : this.wa);
  sendText(to: string, body: string, ctx: SendCtx) {
    return this.pick(to).sendText(to, body, ctx);
  }
  sendInteractive(to: string, body: string, buttons: Button[], ctx: { outboxId: string }) {
    return this.pick(to).sendInteractive(to, body, buttons, ctx);
  }
  sendTemplate(to: string, name: string, lang: string, params: string[], ctx: { outboxId: string }) {
    return this.pick(to).sendTemplate(to, name, lang, params, ctx);
  }
  /** Inbound web messages have ids starting `web.`; they never go to Meta. */
  markReadAndTyping(waMessageId: string) {
    return waMessageId.startsWith('web.') ? this.web.markReadAndTyping() : this.wa.markReadAndTyping(waMessageId);
  }
  react(to: string, waMessageId: string, emoji: string) {
    return isWebAddress(to) ? this.web.react() : this.wa.react(to, waMessageId, emoji);
  }
}
