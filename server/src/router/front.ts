import type { InboundEvent } from '../whatsapp/parse.js';
import type { AgentDef, FrontOut, FrontStore, RouterTransport } from './types.js';

const GREETING = /^\s*(hi+|hello+|hey+|hola|namaste|start|menu|agents?|switch|change agent)[\s.!?]*$/i;
export const ROW_PREFIX = 'agent:';

export type FrontResult = FrontOut & { background: Promise<void> };
export type FrontDeps = { agents: AgentDef[]; store: FrontStore; tx: RouterTransport; log?: { warn(o: object, m: string): void } };

export const MENU_BODY = 'Which agent do you want to talk to? Tap the button and pick one. Type "menu" any time to switch.';
const FAIL = 'Sorry, something went wrong on my side. Please type "menu" and try again.';

/**
 * Front desk for one WhatsApp number. Decides, per message, whether it is a menu action, a message for an agent that
 * replies through this router, or a message for the existing Saathi pipeline (returned in `passthrough`).
 * Never throws: on any internal failure the user is told to type "menu" and nothing is half-routed.
 */
export class FrontDesk {
  constructor(private d: FrontDeps) {}

  private agent(id: string | null) {
    return this.d.agents.find((a) => a.id === id) ?? null;
  }
  private async menu(phone: string) {
    await this.d.tx.sendList(phone, MENU_BODY, 'Choose agent', this.d.agents.map((a) => ({ id: `${ROW_PREFIX}${a.id}`, title: a.title, description: a.description })));
  }

  /**
   * The fast part (menu, choice, pass-through decision) is awaited so the webhook can still ack quickly.
   * Replies from a router agent (a model call, seconds) run in `background`; the webhook must not wait for it.
   */
  async route(events: InboundEvent[]): Promise<FrontResult> {
    const passthrough: InboundEvent[] = [];
    const jobs: Promise<void>[] = [];
    for (const ev of events) {
      try {
        if (await this.d.store.wasSeen(ev.waMessageId)) continue; // a Meta retry of something already answered
        const r = await this.one(ev);
        if (r === 'pass') {
          passthrough.push(ev); // not marked: if the queue write fails, Meta's retry must get through
          continue;
        }
        await this.d.store.markSeen(ev.waMessageId); // before any slow work, so a retry cannot answer twice
        if (typeof r === 'function') jobs.push(r().catch((e) => this.fail(ev, e)));
      } catch (e) {
        await this.fail(ev, e);
        await this.d.store.markSeen(ev.waMessageId).catch(() => {});
      }
    }
    return { passthrough, background: Promise.all(jobs).then(() => undefined) };
  }

  private async fail(ev: InboundEvent, e: unknown) {
    this.d.log?.warn({ err: (e as Error).message }, 'front desk failed on a message');
    await this.d.tx.sendText(ev.from, FAIL).catch(() => {});
  }

  /** 'pass' = hand the event to the Saathi pipeline unchanged; 'done' = answered here; a function = answer later. */
  private async one(ev: InboundEvent): Promise<'pass' | 'done' | (() => Promise<void>)> {
    const phone = ev.from;
    if (ev.kind === 'ignored') return 'done';

    // 1. a tap on the agent list
    if (ev.kind === 'button' && ev.buttonId?.startsWith(ROW_PREFIX)) {
      const a = this.agent(ev.buttonId.slice(ROW_PREFIX.length));
      if (!a) {
        await this.menu(phone);
        return 'done';
      }
      await this.d.store.setChoice(phone, a.id);
      await this.d.tx.sendText(phone, `You are now talking to ${a.title}. Type "menu" to switch.`);
      return 'done';
    }

    const choice = this.agent(await this.d.store.getChoice(phone));
    const text = ev.kind === 'text' ? (ev.text ?? '') : '';

    // 2. menu words are handled here first, so switching never reaches an agent
    if (ev.kind === 'text' && GREETING.test(text)) {
      await this.menu(phone);
      return 'done';
    }
    // 3. nothing chosen yet (or the chosen agent was removed): show the menu
    if (!choice) {
      await this.menu(phone);
      return 'done';
    }
    // 4. Saathi: the existing pipeline, byte for byte
    if (choice.mode === 'passthrough') return 'pass';

    // 5. an agent that replies through the router
    if (ev.kind !== 'text' || !text.trim()) {
      await this.d.tx.sendText(phone, `${choice.title}: I can only read text messages for now.`);
      return 'done';
    }
    return async () => {
      const history = await this.d.store.history(choice.id, phone);
      const reply = (await choice.handle!({ agentId: choice.id, phone, name: ev.profileName, text, history })).trim();
      if (!reply) throw new Error('agent returned nothing');
      await this.d.store.append(choice.id, phone, [{ role: 'user', text }, { role: 'assistant', text: reply }]);
      await this.d.tx.sendText(phone, `*${choice.title}:* ${reply}`);
    };
  }
}
