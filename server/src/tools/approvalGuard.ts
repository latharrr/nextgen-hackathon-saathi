import { createHash } from 'node:crypto';

/** Recursively sorted keys, no whitespace, undefined dropped. Same function for create and check. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}

export type CommitInput = { approvalId: string; action: string; target?: string | null; payload: unknown };

export const payloadHash = (tool: string, i: Omit<CommitInput, 'approvalId'>) =>
  createHash('sha256').update(canonicalJson({ tool, action: i.action, target: i.target ?? null, payload: i.payload }), 'utf8').digest('hex');
