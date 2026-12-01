/**
 * Card text is rendered by code from canonical_payload only, never from model-written text:
 * what the student reads is exactly what is hashed and what will run.
 */
import { formatIst } from '../reminders/parseDates.js';
import { LLINES } from '../lpulive/copy.js';
import { LINES } from '../copy.js';
import type { ApprovalRow, CardButtons } from '../db/store.js';
import { factLabel } from '../profile/facts.js';
import { cellRef, parseCellRange } from '../sheets/ranges.js';
import { GLINES, SLINES } from '../gmail/copy.js';
import { CLINES } from '../calendar/copy.js';
import { DLINES } from '../tools/calendarDelete.js';
import { SHEET_CREATE_FOOTER } from '../tools/sheetCreate.js';
import { FLINES } from '../tools/formCreate.js';
import { whenLabel } from '../calendar/when.js';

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
  append_sheet_row: (a) => {
    const p = obj(a.canonical_payload.payload);
    if (!Array.isArray(p.values) || typeof p.sheet !== 'string') return genericRender(a);
    return [`Add a row to '${clean(a.canonical_payload.target ?? 'Google Sheet', 80)}', sheet ${clean(p.sheet, 60)}:`, '```', ...cellLines(p.values.map((v, i) => [String(i + 1), v])), '```'].join('\n');
  },
  update_sheet_range: (a) => {
    const p = obj(a.canonical_payload.payload);
    const rect = typeof p.range === 'string' ? parseCellRange(p.range) : null;
    if (!rect || !Array.isArray(p.values) || typeof p.sheet !== 'string') return genericRender(a);
    const rows = (p.values as unknown[]).slice(0, SHEET_ROWS_SHOWN);
    const cells = rows.flatMap((row, r) => (Array.isArray(row) ? row : []).slice(0, SHEET_COLS_SHOWN).map((v, c) => [cellRef({ col: rect.start.col + c, row: rect.start.row + r }), v] as [string, unknown]));
    const more = (p.values as unknown[]).length > SHEET_ROWS_SHOWN || (p.values as unknown[]).some((row) => Array.isArray(row) && row.length > SHEET_COLS_SHOWN);
    return [`Change '${clean(a.canonical_payload.target ?? 'Google Sheet', 80)}', ${clean(p.sheet, 60)}!${clean(p.range, 20)} to:`, '```', ...cellLines(cells), ...(more ? ['(more cells not shown)'] : []), '```'].join('\n');
  },
  submit_form: (a) => {
    const p = obj(a.canonical_payload.payload);
    if (!Array.isArray(p.answers)) return genericRender(a);
    const rows: [string, unknown][] = [...(typeof p.emailAddress === 'string' ? [['Email address', p.emailAddress] as [string, unknown]] : []), ...(p.answers as { title?: unknown; value?: unknown }[]).map((x) => [String(x.title ?? '?'), x.value] as [string, unknown])];
    return [`Submit the form '${clean(a.canonical_payload.target ?? 'Google Form', 120)}' with these answers:`, '```', ...rows.map(([q, v]) => `${clean(q, 60)}: ${answerShown(v)}`), '```', 'Submits to docs.google.com'].join('\n');
  },
  create_email_draft: (a) => {
    const p = obj(a.canonical_payload.payload);
    if (typeof p.subject !== 'string' || typeof p.body !== 'string') return genericRender(a);
    const src = String(p.toSource ?? '');
    const to = typeof p.to === 'string' && p.to ? `${clean(p.to, 254)}${src.startsWith('tracker_row:') ? ` (from tracker row ${clean(src.split(':')[1], 6)}, check it)` : ''}` : '(empty)';
    // the whole body, line breaks kept, control characters and code fences neutralised
    const body = p.body.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').replace(/`{3,}/g, "'''").trim();
    return ['Create this Gmail draft:', `To: ${to}`, `Subject: ${clean(p.subject, 200)}`, '```', body, '```', GLINES.cardFooter].join('\n');
  },
  send_email: (a) => {
    const p = obj(a.canonical_payload.payload);
    if (typeof p.subject !== 'string' || typeof p.body !== 'string' || typeof p.to !== 'string') return genericRender(a);
    const src = String(p.toSource ?? '');
    const n = clean(src.split(':')[1], 6);
    const label = src.startsWith('tracker_row:') ? ` (from tracker row ${n}, check it)` : src.startsWith('email_from:') ? ` (from email ${n}'s From header, check it)` : src.startsWith('followup:') ? ' (same address as your first email)' : '';
    const body = p.body.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').replace(/`{3,}/g, "'''").trim();
    return ['Send this email from your Gmail:', `To: ${clean(p.to, 254)}${label}`, `Subject: ${clean(p.subject, 200)}`, '```', body, '```', SLINES.sendFooter].join('\n');
  },
  create_calendar_event: (a) => {
    const p = obj(a.canonical_payload.payload);
    if (typeof p.title !== 'string' || typeof p.reminderMinutes !== 'number') return genericRender(a);
    const img = Array.isArray(p.fromImage) ? p.fromImage : [];
    const flag = (k: string) => (img.includes(k) ? ' (from image, check it)' : '');
    const when = whenLabel({ start: typeof p.start === 'string' ? p.start : null, allDayDate: typeof p.allDayDate === 'string' ? p.allDayDate : null });
    const mins = (n: number) => (n % 1440 === 0 ? `${n / 1440} day${n === 1440 ? '' : 's'}` : n % 60 === 0 ? `${n / 60} hour${n === 60 ? '' : 's'}` : `${n} minutes`);
    return [
      'Add this to your Google Calendar:',
      `Title: ${clean(p.title, 120)}${flag('title')}`,
      `Date and time (IST): ${when}${flag('when')}`,
      `Duration: ${typeof p.durationMinutes === 'number' ? mins(p.durationMinutes) : 'all day'}`,
      `Reminder: ${p.reminderMinutes === 0 ? 'at the start' : `${mins(p.reminderMinutes)} before`}`,
      ...(typeof p.notes === 'string' && p.notes ? ['Notes:', '```', clean(p.notes, 400), '```'] : []),
      CLINES.cardFooter,
    ].join('\n');
  },
  delete_calendar_event: (a) => {
    const p = obj(a.canonical_payload.payload);
    if (typeof p.title !== 'string') return genericRender(a);
    return ['Delete this event from your Google Calendar?', `Title: ${clean(p.title, 120)}`, `When: ${whenLabel({ start: typeof p.start === 'string' ? p.start : null, allDayDate: typeof p.allDayDate === 'string' ? p.allDayDate : null })}`, DLINES.footer].join('\n');
  },
  create_sheet: (a) => {
    const p = obj(a.canonical_payload.payload);
    if (typeof p.title !== 'string' || !Array.isArray(p.headers)) return genericRender(a);
    return ['Create a new Google Sheet in your Drive?', `Title: ${clean(p.title, 100)}`, `Columns: ${p.headers.map((h) => clean(h, 50)).join(' | ')}`, SHEET_CREATE_FOOTER].join('\n');
  },
  create_google_form: (a) => {
    const p = obj(a.canonical_payload.payload);
    if (typeof p.title !== 'string' || !Array.isArray(p.questions)) return genericRender(a);
    const kind = (t: unknown) => (t === 'rating' ? 'rating 1-5' : t === 'paragraph' ? 'long answer' : 'short answer');
    return ['Create this Google Form?', `Title: ${clean(p.title, 120)}`, ...p.questions.map(obj).map((q, k) => `${k + 1}. ${clean(q.title, 150)} (${kind(q.type)}${q.required ? ', required' : ''})`), FLINES.cardFooter].join('\n');
  },
  bundle: (a) => {
    const steps = obj(a.canonical_payload.payload).steps;
    if (!Array.isArray(steps)) return genericRender(a);
    const blocks = steps.map((s, k) => {
      const st = obj(s);
      const inner = (RENDERERS[String(st.tool)] ?? genericRender)({ ...a, tool: String(st.tool), canonical_payload: { tool: String(st.tool), action: String(st.action), target: (st.target as string | null) ?? null, payload: st.payload } });
      return `Step ${k + 1} of ${steps.length}: ${inner}`;
    });
    return [`One Yes runs these ${steps.length} steps in order. If a step fails, the rest do not run.`, ...blocks].join('\n\n');
  },
  lpu_live_add_deadlines: (a) => {
    const p = obj(a.canonical_payload.payload);
    if (!Array.isArray(p.items)) return genericRender(a);
    const items = p.items.map(obj);
    const undated = Array.isArray(p.undated) ? p.undated : [];
    return [
      `Add ${items.length === 1 ? 'this' : `these ${items.length}`} to your tracker?`,
      ...items.map((x) => `• ${clean(x.course, 20)} ${clean(x.title, 80)}: ${typeof x.due_at === 'string' ? formatIst(new Date(x.due_at)) : '?'}${x.time_assumed ? ' (no time given)' : ''}`),
      ...(undated.length ? ['Mentioned without a date (not added):', ...undated.map((u) => `• ${clean(u, 100)}`)] : []),
      'From LPU Live staff posts (not checked by Saathi).',
      LLINES.cardFooter,
    ].join('\n');
  },
  sheet_forget: (a) => {
    const p = obj(a.canonical_payload.payload);
    return `Forget the sheet '${clean(p.alias, 40)}'${p.title ? ` (${clean(p.title, 80)})` : ''}? The sheet itself is not changed.`;
  },
};

const ANSWER_SHOWN = 60;
/** Answers on the submit card: first 60 chars (the full value is what is hashed and sent), long ones with their length. */
function answerShown(v: unknown): string {
  const s = clean(Array.isArray(v) ? v.join(', ') : v, 5000);
  return s.length > ANSWER_SHOWN ? `${s.slice(0, ANSWER_SHOWN)}... (${s.length} chars)` : s || '(empty)';
}

const SHEET_COLS_SHOWN = 8;
const SHEET_ROWS_SHOWN = 6;
const CELL_SHOWN = 40;
/** Aligned "label  value" lines. A leading ' (literal text) is shown as the value will appear, marked (text). */
function cellLines(cells: [string, unknown][]): string[] {
  const shown = cells.slice(0, SHEET_COLS_SHOWN * SHEET_ROWS_SHOWN);
  const w = Math.max(...shown.map(([k]) => k.length), 1);
  const lines = shown.map(([k, v]) => {
    const raw = String(v ?? '');
    const lit = raw.startsWith("'");
    const text = clean(lit ? raw.slice(1) : raw, 1000);
    const capped = text.length > CELL_SHOWN ? `${text.slice(0, CELL_SHOWN - 3)}...` : text;
    return `${k.padEnd(w)}  ${capped || '(empty)'}${lit ? ' (text)' : ''}`;
  });
  return cells.length > SHEET_COLS_SHOWN && cells.every(([k]) => /^\d+$/.test(k)) ? [...lines.slice(0, SHEET_COLS_SHOWN), `(+${cells.length - SHEET_COLS_SHOWN} more columns)`] : lines;
}

function genericRender(a: ApprovalRow): string {
  const c = a.canonical_payload;
  const lines = Object.entries(obj(c.payload)).slice(0, 12).map(([k, v]) => `${clean(k, 40)}: ${clean(v)}`);
  return [`Saathi wants to do this: ${clean(c.action, 60)}${c.target ? ` → ${clean(c.target, 80)}` : ''}`, '```', ...(lines.length ? lines : ['(no details)']), '```'].join('\n');
}

export function renderCard(a: ApprovalRow): { body: string; buttons: CardButtons } {
  const summary = (RENDERERS[a.canonical_payload.tool] ?? genericRender)(a);
  const tail = `\n\n${LINES.cardFooter}`;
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
