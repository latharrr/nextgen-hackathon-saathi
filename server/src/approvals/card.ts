/**
 * Card text is rendered by code from canonical_payload only, never from model-written text:
 * what the student reads is exactly what is hashed and what will run.
 */
import { LINES } from '../copy.js';
import type { ApprovalRow, CardButtons } from '../db/store.js';
import { factLabel } from '../profile/facts.js';

export const BODY_MAX = 1024; // WhatsApp interactive body limit
const VALUE_MAX = 200;
const SHORTENED = '... (shortened)';

export const shortRef = (hash: string) => hash.slice(0, 6);
export const buttonId = (a: { id: string; payload_hash: string }, choice: 'yes' | 'edit' | 'no') => `appr:${a.id}:${a.payload_hash.slice(0, 12)}:${choice}`;

/** Control chars out, whitespace collapsed, code fences neutralised, length capped. */
export function clean(v: unknown, max = VALUE_MAX): string {
  const s = (typeof v === 'string' ? v : JSON.stringify(v) ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/`{3,}/g, "'''")
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

type Renderer = (a: ApprovalRow) => string;
const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

const RENDERERS: Record<string, Renderer> = {
  fact_confirm: (a) => {
    const p = obj(a.canonical_payload.payload);
    return `Save to your profile: ${factLabel(String(p.key))} = ${clean(p.value)}?`;
  },
  fact_forget: (a) => `Remove from your profile: ${factLabel(String(obj(a.canonical_payload.payload).key))}?`,
  google_disconnect: () => 'Disconnect Google from Saathi? Saathi will delete its saved Google access.',
};

function genericRender(a: ApprovalRow): string {
  const c = a.canonical_payload;
  const lines = Object.entries(obj(c.payload)).slice(0, 12).map(([k, v]) => `${clean(k, 40)}: ${clean(v)}`);
  return [`Saathi wants to do this: ${clean(c.action, 60)}${c.target ? ` → ${clean(c.target, 80)}` : ''}`, '```', ...(lines.length ? lines : ['(no details)']), '```'].join('\n');
}

export function renderCard(a: ApprovalRow): { body: string; buttons: CardButtons } {
  const summary = (RENDERERS[a.canonical_payload.tool] ?? genericRender)(a);
  const tail = `\n\nRef ${shortRef(a.payload_hash)}\n${LINES.cardFooter}`;
  const room = BODY_MAX - tail.length;
  const fitted = summary.length > room ? `${summary.slice(0, room - SHORTENED.length - 1)}\n${SHORTENED}` : summary;
  return {
    body: fitted + tail,
    buttons: {
      approvalId: a.id,
      buttons: [
        { id: buttonId(a, 'yes'), title: 'Yes' },
        { id: buttonId(a, 'edit'), title: 'Edit' },
        { id: buttonId(a, 'no'), title: 'No' },
      ],
    },
  };
}

/** One line per open card, for "which one did you mean?" */
export const cardRefLine = (a: ApprovalRow) => `• Ref ${shortRef(a.payload_hash)}: ${clean(renderCard(a).body.split('\n')[0], 80)}`;
