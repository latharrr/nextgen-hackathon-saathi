import type { Decision } from '../db/store.js';

const BUTTON_ID = /^appr:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([0-9a-f]{12}):(yes|edit|no)$/;

export function parseButtonId(id: string): { approvalId: string; hash12: string; choice: Decision } | null {
  const m = BUTTON_ID.exec(id);
  return m ? { approvalId: m[1]!, hash12: m[2]!, choice: m[3] as Decision } : null;
}

/** "yes", " YES ", "Yes." apply; anything longer ("yes please", "no idea") does not. */
export function typedDecision(text: string): Decision | null {
  const m = /^\s*(yes|edit|no)\.?\s*$/i.exec(text);
  return m ? (m[1]!.toLowerCase() as Decision) : null;
}
