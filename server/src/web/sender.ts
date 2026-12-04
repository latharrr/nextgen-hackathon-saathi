import { randomUUID } from 'node:crypto';
import type { Button, SendCtx, SendResult, TypingResult, WhatsAppSender } from '../whatsapp/send.js';

/**
 * Web chat addresses start with `web:`; WhatsApp numbers always start with +. A signed-in page sends as
 * `web:<student id>` (set by the server from the session, never by the page); a web-only student's own wa_phone is
 * `web:<hash>`, so reminders and notices sent to it are web replies too.
 */
export const WEB_PREFIX = 'web:';
export const isWebAddress = (to: string) => to.startsWith(WEB_PREFIX);
const STUDENT_ADDRESS = /^web:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export const webStudentAddress = (studentId: string) => `${WEB_PREFIX}${studentId}`;
/** The student id in a `web:<student id>` address, or null. */
export const studentOfAddress = (address: string) => STUDENT_ADDRESS.exec(address)?.[1] ?? null;

/**
 * "Delivers" a web reply: the outbox stores every sent row in messages, and the page reads its history from there,
 * so there is nothing to hand over here. Never touches the network.
 */
export class WebSender implements WhatsAppSender {
  private sent = (): SendResult => ({ kind: 'sent', waMessageId: `web.out.${randomUUID()}` });
  async sendText(_to: string, _body: string, _ctx: SendCtx) {
    return this.sent();
  }
  async sendInteractive(_to: string, _body: string, _buttons: Button[], _ctx: { outboxId: string }) {
    return this.sent();
  }
  async sendTemplate(_to: string, _name: string, _lang: string, _params: string[], _ctx: { outboxId: string }) {
    return this.sent(); // no 24-hour window on the web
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
