import type { InboundEvent } from '../whatsapp/parse.js';

/** One agent behind the front desk. Everything an agent stores is namespaced by its id. */
export interface AgentDef {
  id: string; // lowercase [a-z0-9_-]; list row id is `agent:<id>`
  title: string; // list row title, max 24 chars, also the reply prefix
  description: string; // list row description, max 72 chars
  /** 'passthrough': the existing Saathi pipeline handles the message. 'reply': handle() returns the reply text. */
  mode: 'passthrough' | 'reply' | 'forward';
  handle?(ctx: AgentCtx): Promise<string>;
  /** If set, only these E.164 numbers reach this agent; everyone else is told it is not open yet. */
  allowPhones?: string[];
}
export type AgentCtx = {
  agentId: string;
  phone: string; // E.164
  name?: string;
  text: string;
  /** Only this agent's own history for this user. Other agents' data is not reachable from here. */
  history: AgentTurn[];
};
export type AgentTurn = { role: 'user' | 'assistant'; text: string };

/** Router state. Phones are stored only as keyed hashes. */
export interface FrontStore {
  getChoice(phone: string): Promise<string | null>;
  setChoice(phone: string, agentId: string): Promise<void>;
  history(agentId: string, phone: string): Promise<AgentTurn[]>;
  append(agentId: string, phone: string, turns: AgentTurn[]): Promise<void>;
  /** Meta retries deliver the same message twice: only messages this router answered itself are marked. */
  wasSeen(waMessageId: string): Promise<boolean>;
  markSeen(waMessageId: string): Promise<void>;
}

export type RouterTransport = {
  sendText(to: string, body: string): Promise<boolean>;
  sendList(to: string, body: string, button: string, rows: { id: string; title: string; description: string }[]): Promise<boolean>;
};

/** forward: events for an agent that runs as its own service and gets Meta's original webhook (see forward.ts). */
export type FrontOut = { passthrough: InboundEvent[]; forward: InboundEvent[]; /** ids of the forward agents those events belong to (each gets Meta's body once) */ forwardAgents: string[] };
