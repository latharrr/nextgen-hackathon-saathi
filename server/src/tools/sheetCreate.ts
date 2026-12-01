/**
 * Create a new Google Sheet (spreadsheets.create, the existing spreadsheets scope). prepare_sheet_create (draft) makes
 * a card with the title and column headers; create_sheet (commit, internal) runs only on the card's Yes, once (never
 * retried: create has no idempotency). The new sheet is private to the student; Saathi never changes sharing.
 * Saathi cannot create Google Forms; nothing here touches Forms or Drive permissions.
 */
import { z } from 'zod';
import { LINES } from '../copy.js';
import { createSpreadsheet, hasSheetsScope, type SheetsDeps } from '../sheets/client.js';
import type { Tool, ToolResult } from './registry.js';

export const SHEET_CREATE_FOOTER = 'Only you can see it until you share it. You set sharing yourself in Google Sheets.';
export const sheetCreatedLine = (title: string, url: string) => `Created '${title}'. Only you can see it; to share it, use the Share button in Google Sheets. Open it:\n${url}`;
export const SHEET_CREATE_UNSURE = "I couldn't confirm the sheet was created. Check your Google Drive before asking again, so you don't get two.";
const cleanText = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const Payload = z.object({ title: z.string().min(1).max(100), headers: z.array(z.string().min(1).max(50)).min(1).max(26) }).strict();

export function sheetCreateTools(d: SheetsDeps | null): Tool[] {
  const prepare: Tool<{ title: string; headers: string[] }> = {
    name: 'prepare_sheet_create',
    description: "The student asked for a new Google Sheet ('make a sheet for today's class'). Give a short title and the column headers (from what they asked; sensible ones if they gave none). Saathi shows a Yes/Edit/No card and creates it only after Yes.",
    level: 'draft',
    idempotent: true,
    input: z.object({ title: z.string().min(1).max(200), headers: z.array(z.string().min(1).max(200)).min(1).max(26) }).strict(),
    audit: (i, r) => ({ input: `title ${String((i as { title?: string })?.title ?? '').length} chars, ${((i as { headers?: unknown[] })?.headers ?? []).length} headers`, result: r.ok ? 'ok card' : String(r.error) }),
    run: async (ctx, i) => {
      if (!d) return { ok: false, data: null, error: 'google_not_configured: Google is not set up on this server yet' };
      if (!(await hasSheetsScope(d, ctx.studentId))) return { ok: false, data: null, error: 'missing_scope' };
      const title = cleanText(i.title, 100);
      const headers = i.headers.map((h) => cleanText(h, 50).replace(/^[=+@-]+/, '').trim()).filter(Boolean); // plain text, never a formula
      if (!title || !headers.length) return { ok: false, data: null, error: 'a title and at least one column header are needed' };
      const a = await ctx.requestApproval({ tool: 'create_sheet', action: 'create', target: 'Google Sheets', payload: { title, headers }, kind: 'action' });
      return a.ok ? { ok: true, data: { status: 'card sent; nothing created yet', ref: a.ref }, approvalId: a.approvalId } : { ok: false, data: null, error: a.error };
    },
  };

  const create: Tool<{ approvalId: string; action: 'create'; target?: string; payload: z.infer<typeof Payload> }> = {
    name: 'create_sheet',
    description: 'internal: create the approved Google Sheet',
    level: 'commit',
    idempotent: false,
    requestable: false, // only prepare_sheet_create makes this card
    input: z.object({ approvalId: z.string().uuid(), action: z.literal('create'), target: z.literal('Google Sheets').optional(), payload: Payload }).strict(),
    describe: (r) => String((r.proof as { line?: string } | undefined)?.line ?? SHEET_CREATE_UNSURE),
    describeFailure: (r) => (r.error === 'missing_scope' ? LINES.sheetsReconnect : r.error === 'create_unknown' || r.error === 'tool timeout' ? SHEET_CREATE_UNSURE : null),
    run: async (ctx, i): Promise<ToolResult> => {
      if (!d) return { ok: false, data: null, error: 'google_not_configured' };
      const r = await createSpreadsheet(d, ctx.studentId, i.payload.title, i.payload.headers, ctx.signal);
      if (!r.ok) return { ok: false, data: null, error: r.code === 'unknown' ? 'create_unknown' : r.code };
      return { ok: true, data: { spreadsheetId: r.data.spreadsheetId }, proof: { spreadsheetId: r.data.spreadsheetId, line: sheetCreatedLine(i.payload.title, r.data.url) } };
    },
  };
  return [prepare, create] as Tool[];
}
