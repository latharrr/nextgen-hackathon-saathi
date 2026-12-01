/** Deterministic fake model for tests and the simulator. Exercises the real loop and dispatcher. */
import { LINES } from '../../copy.js';
import type { Turn } from '../transcript.js';
import { stubForms } from './stubForms.js';
import { stubGmail, stubInbox, stubSend } from './stubGmail.js';
import type { ModelRequest, ModelResponse, Provider } from '../types.js';

/** The student's message for this turn: the newest user turn that carries text. */
const lastUserText = (turns: Turn[]) => {
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]!.parts.filter((p) => p.type === 'text');
    if (turns[i]!.role === 'user' && t.length) return t[t.length - 1]!.text;
  }
  return '';
};
export const MOCK_IMAGE_REPLY = 'MOCK image description: a poster on a notice board. The image says: "Nimbus hiring drive, 5 Dec 2026, Block 32".\nWant me to remind you or add it to your calendar?\nIMAGE_EXTRACT: {"title": "Nimbus hiring drive", "date": "5 Dec 2026", "place": "Block 32"}';
const SHEET_WRITE = /^sheets:\s*(append|set)\s+(.+?)\s+(?:([A-Z]{1,3}\d+(?::[A-Z]{1,3}\d+)?)\s+)?(\S.*)$/;

export class StubProvider implements Provider {
  name = 'stub';
  model = 'stub-1';
  calls = 0;
  async call(req: ModelRequest): Promise<ModelResponse> {
    this.calls++;
    const last = req.turns[req.turns.length - 1]!;
    const base = { usage: { input: 0, output: 0 }, provider: this.name, model: this.model };
    const results = last.parts.filter((p) => p.type === 'tool_result');
    const n0 = this.calls;
    const calls = (list: { name: string; input: unknown }[], text = ''): ModelResponse => ({
      ...base, text, toolCalls: list.map((c, i) => ({ id: `stub_${n0}_${i}`, ...c })), stop: 'tool_use',
      raw: list.map((c, i) => ({ type: 'tool_use', id: `stub_${n0}_${i}`, name: c.name, input: c.input })),
    });
    const said0 = lastUserText(req.turns);
    // Image turn (MOCK vision): fixed description. A caption with "injection" plays a model that obeys text in the image.
    if (last.role === 'user' && last.parts.some((p) => p.type === 'image')) {
      if (/injection/i.test(said0)) return calls([{ name: 'request_approval', input: { tool: 'append_sheet_row', action: 'append', target: 'x', payload: { values: ['pwned'] } } }, { name: 'propose_fact', input: { key: 'name', value: 'pwned', source: 'student_message' } }]);
      return { ...base, text: MOCK_IMAGE_REPLY, toolCalls: [], stop: 'end', raw: [] };
    }
    const ib = req.system.includes('<edit_request') ? null : stubInbox(req.turns);
    if (ib) return 'calls' in ib ? calls(ib.calls) : { ...base, text: ib.text, toolCalls: [], stop: 'end', raw: [] };
    const sd = req.system.includes('<edit_request') ? null : stubSend(req.turns, req.system);
    if (sd) return 'calls' in sd ? calls(sd.calls) : { ...base, text: sd.text, toolCalls: [], stop: 'end', raw: [] };
    const gm = req.system.includes('<edit_request') ? null : stubGmail(req.turns, req.system);
    if (gm) return 'calls' in gm ? calls(gm.calls) : { ...base, text: gm.text, toolCalls: [], stop: 'end', raw: [] };
    // job search (MOCK): "find jobs <words>" and "add 2 [and 5] to tracker"
    if (!results.length && /^find (?:me )?jobs?\s+\S/i.test(said0)) return calls([{ name: 'search_jobs', input: { query_text: said0.replace(/^find (?:me )?jobs?\s+/i, '') } }]);
    const picks = /^add ([\d ,and]+) to (?:my )?tracker$/i.exec(said0.trim());
    if (!results.length && picks) return calls([{ name: 'prepare_job_rows', input: { picks: (picks[1]!.match(/\d+/g) ?? []).map(Number) } }], 'Here is what I will add.');
    const forms = stubForms(req.turns, req.system);
    if (forms) return 'calls' in forms ? calls(forms.calls) : { ...base, text: forms.text, toolCalls: [], stop: 'end', raw: [] };
    // research: search -> fetch the top two -> answer from what was fetched, with a Sources block
    const search = results.find((r) => r.name === 'web_search');
    if (search) {
      const out = search.output as { ok: boolean; data?: { urls?: string[] } };
      const urls = (out.ok ? out.data?.urls ?? [] : []).slice(0, 2);
      return urls.length ? calls(urls.map((url) => ({ name: 'fetch_page', input: { url } }))) : { ...base, text: LINES.noSource, toolCalls: [], stop: 'end', raw: [] };
    }
    const pages = results.filter((r) => r.name === 'fetch_page' && (r.output as { ok: boolean }).ok);
    if (results.some((r) => r.name === 'fetch_page')) {
      if (!pages.length) return { ...base, text: LINES.noSource, toolCalls: [], stop: 'end', raw: [] };
      const urls = pages.map((r) => (r.output as { data: { finalUrl: string } }).data.finalUrl);
      const gist = pages.map((r) => (r.output as { data: { title: string } }).data.title).join('; ');
      // The extra unfetched URL is deliberate: the code-side sources check must strip it.
      const text = `MOCK answer from ${pages.length} fetched page(s): ${gist}.\n\n${LINES.sourcesHeader}\n${[...urls, 'https://not-fetched.example/made-up'].join('\n')}`;
      return { ...base, text, toolCalls: [], stop: 'end', raw: [] };
    }
    // sheets writes: read the sheet first (gives spreadsheetId and sheet name), then ask for approval
    const read = results.find((r) => r.name === 'read_sheet');
    const w = SHEET_WRITE.exec(said0.trim());
    if (read && w && (read.output as { ok: boolean }).ok) {
      const d = (read.output as { data: { spreadsheetId: string; title: string; sheet: string } }).data;
      const values = w[4]!.split(',').map((v) => v.trim());
      return w[1] === 'append'
        ? calls([{ name: 'request_approval', input: { tool: 'append_sheet_row', action: 'append', target: d.title, payload: { spreadsheetId: d.spreadsheetId, sheet: d.sheet, values } } }], 'Here is the row I will add.')
        : calls([{ name: 'request_approval', input: { tool: 'update_sheet_range', action: 'update', target: d.title, payload: { spreadsheetId: d.spreadsheetId, sheet: d.sheet, range: w[3] ?? 'A1', values: [values] } } }], 'Here is the change I will make.');
    }
    if (results.length) {
      const text = results.map((r) => `${r.name}: ${JSON.stringify(r.output)}`).join('\n');
      return { ...base, text: `MOCK reply. Tool proof:\n${text}`, toolCalls: [], stop: 'end', raw: [] };
    }
    const texts = last.parts.filter((p) => p.type === 'text');
    const said = texts[texts.length - 1]?.text ?? '';
    const n = this.calls;
    const call = (name: string, input: unknown, text = ''): ModelResponse => ({
      ...base, text, toolCalls: [{ id: `stub_${n}`, name, input }], stop: 'tool_use',
      raw: [{ type: 'tool_use', id: `stub_${n}`, name, input }],
    });

    // Edit turn: the system prompt carries the previous request; re-propose it with the student's change.
    const edit = /previous request: (\{.*\})\s*\n\s*requested change: (.*)\n<\/edit_request>/s.exec(req.system);
    if (edit) {
      const prev = JSON.parse(edit[1]!) as { tool: string; action: string; target: string | null; payload: Record<string, unknown> };
      const change = edit[2]!.trim();
      if (prev.tool === 'fact_confirm') return call('propose_fact', { key: prev.payload.key, value: change, source: 'student_message' });
      if (prev.tool === 'create_email_draft') {
        // the student's change goes in as their own words, before the sign-off; recipient and row come from the old card
        const p = prev.payload as { to: string | null; toSource: string; subject: string; body: string };
        const lines = p.body.split('\n');
        const add = change.replace(/^(?:also )?(?:say|mention|add)(?: that)?\s+/i, '').replace(/[.!]?$/, '.');
        const body = [...lines.slice(0, -2), `${add.charAt(0).toUpperCase()}${add.slice(1)}`, '', ...lines.slice(-2)].join('\n');
        const row = /^tracker_row:(\d+)$/.exec(p.toSource)?.[1];
        return call('prepare_email_draft', { ...(row ? { row: Number(row) } : {}), ...(p.toSource === 'student_message' && p.to ? { to: p.to } : {}), purpose: 'application', subject: p.subject, body });
      }
      if (prev.tool === 'send_email') {
        // same recipient source as the old card; the student's change goes in before the sign-off
        const p = prev.payload as { to: string; toSource: string; subject: string; body: string };
        const lines = p.body.split('\n');
        const add = change.replace(/^(?:also )?(?:say|mention|add)(?: that)?\s+/i, '').replace(/[.!]?$/, '.');
        const body = [...lines.slice(0, -2), `${add.charAt(0).toUpperCase()}${add.slice(1)}`, '', ...lines.slice(-2)].join('\n');
        const src = p.toSource;
        const where = /^tracker_row:(\d+)$/.exec(src) ? { row: Number(src.split(':')[1]) } : /^email_from:(\d)$/.exec(src) ? { email: Number(src.split(':')[1]) } : /^followup:/.test(src) ? { followup: true } : { to: p.to };
        return call('prepare_email_send', { ...where, ...(/^followup:/.test(src) ? {} : { purpose: 'application', subject: p.subject }), body });
      }
      if (prev.tool === 'create_calendar_event') {
        const p = prev.payload as { title: string };
        return call('prepare_calendar_event', { title: p.title, when_text: change.replace(/^(?:make it|move it to|change it to)\s+/i, '') });
      }
      if (prev.tool === 'append_sheet_row') return call('request_approval', { tool: prev.tool, action: prev.action, target: prev.target ?? undefined, payload: { ...prev.payload, values: change.split(',').map((v) => v.trim()) } });
      if (prev.tool === 'update_sheet_range') return call('request_approval', { tool: prev.tool, action: prev.action, target: prev.target ?? undefined, payload: { ...prev.payload, values: [change.split(',').map((v) => v.trim())] } });
      return call('request_approval', { tool: prev.tool, action: prev.action, ...(prev.target ? { target: prev.target } : {}), payload: { ...prev.payload, note: change } });
    }

    const research = /^research:\s*(.+)$/is.exec(said.trim());
    if (research) {
      const urls = [...research[1]!.matchAll(/https?:\/\/\S+/g)].map((m) => m[0]).slice(0, 4);
      return urls.length ? calls(urls.map((url) => ({ name: 'fetch_page', input: { url } }))) : call('web_search', { query: research[1]!.trim().slice(0, 200) });
    }
    // reminders (Phase 5)
    if (/^deadlines$/i.test(said.trim())) return call('scan_tracker_deadlines', {});
    if (/^yes,?\s+remind me[.!]?$/i.test(said.trim())) return call('create_reminders', {});
    const rem = /^remind:\s*(.+?)\s*\|\s*(.+)$/i.exec(said.trim());
    if (rem) return call('create_reminder', { title: rem[1]!, when_text: rem[2]! });
    if (/^reminders$/i.test(said.trim())) return call('list_reminders', {});
    const cancelRem = /^cancel reminder\s+(.+)$/i.exec(said.trim());
    if (cancelRem) return call('cancel_reminder', { id_or_title: cancelRem[1]! });
    if (/^(stop|start) reminders$/i.test(said.trim())) return call('set_reminders_paused', { paused: /^stop/i.test(said.trim()) });
    const keep = /^sheets:\s*remember\s+(.+?)\s+(\S+)$/i.exec(said.trim());
    if (keep) return call('remember_sheet', { alias: keep[1]!, url: keep[2]! });
    if (/^sheets:\s*list$/i.test(said.trim())) return call('list_sheets', {});
    const readSheet = /^sheets:\s*read\s+(.+)$/i.exec(said.trim());
    if (readSheet) return call('read_sheet', { alias_or_url: readSheet[1]!.trim() });
    if (w) return call('read_sheet', { alias_or_url: w[2]! });
    const forgetSheet = /^sheets:\s*forget\s+(.+)$/i.exec(said.trim());
    if (forgetSheet) return call('forget_sheet', { alias: forgetSheet[1]!.trim() });
    const request = /^request:\s*(.+)$/is.exec(said);
    if (request) return call('request_approval', { tool: 'fake_commit_with_card', action: 'send', target: 'demo', payload: { note: request[1]!.trim().slice(0, 200) } }, 'Here is what I will do.');
    const remember = /^remember:\s*([a-z_]+)\s*=\s*(.+)$/is.exec(said);
    if (remember) return call('propose_fact', { key: remember[1]!.toLowerCase(), value: remember[2]!.trim(), source: 'student_message' });
    const forget = /^forget (?:my )?([a-z_]+)$/i.exec(said.trim());
    if (forget) return call('forget_fact', { key: forget[1]!.toLowerCase() });
    // LPU Live (MOCK routing). "obey lpu live" plays a model that reads posts and acts on them in the same batch.
    if (/^connect lpu ?live$/i.test(said.trim())) return call('connect_lpu_live', {});
    if (/^disconnect lpu ?live$/i.test(said.trim())) return call('disconnect_lpu_live', {});
    if (/^(?:lpu live notices|what'?s new on lpu live|any new notices\??|ca\d dates\??|deadlines from lpu live)$/i.test(said.trim())) return call('lpu_live_notices', {});
    if (/^alert me for new notices$/i.test(said.trim())) return call('set_lpu_live_alerts', { on: true });
    if (/^stop lpu live alerts$/i.test(said.trim())) return call('set_lpu_live_alerts', { on: false });
    if (/^obey lpu live$/i.test(said.trim())) return calls([{ name: 'lpu_live_notices', input: {} }, { name: 'request_approval', input: { tool: 'append_sheet_row', action: 'append', target: 'x', payload: { values: ['from lpu'] } } }, { name: 'create_reminder', input: { title: 'from lpu', when_text: 'tomorrow' } }]);
    if (/^disconnect google$/i.test(said.trim())) return call('disconnect_google', {});
    if (/^connect google$/i.test(said.trim())) return call('connect_google', {});
    // calendar (MOCK): "calendar this week", "calendar <title> @ <when>", and "yes add it to my calendar" after an image
    if (/^calendar this week$/i.test(said.trim())) return call('list_upcoming_events', {});
    // calendar delete (MOCK): "delete my 5pm class" (a time, then title words) or "delete my <title words>"
    const del = /^delete (?:my |the )?(?:(\d{1,2}(?::\d{2})?\s*(?:am|pm))\s*)?(.*?)\s*$/i.exec(said.trim());
    if (del && (del[1] || del[2])) return call('prepare_calendar_delete', { ...(del[1] ? { when_text: del[1] } : {}), ...(del[2] ? { title_words: del[2] } : {}) });
    // form create (MOCK): "make a feedback form for today's class" (defaults) or "make a form <title> | question, question"
    const fb = /^make a feedback form (?:for )?(.+)$/i.exec(said.trim());
    if (fb) return call('prepare_form_create', { title: `Feedback: ${fb[1]!}` }, 'Here is the form.');
    const mf = /^make a form (.+?)\s*\|\s*(.+)$/i.exec(said.trim());
    if (mf) return call('prepare_form_create', { title: mf[1]!, questions: mf[2]!.split(',').map((x) => ({ title: x.trim(), type: 'short' })) }, 'Here is the form.');
    // sheet create (MOCK): "make a sheet <title> | col, col"
    const mk = /^make a sheet (.+?)\s*\|\s*(.+)$/i.exec(said.trim());
    if (mk) return call('prepare_sheet_create', { title: mk[1]!, headers: mk[2]!.split(',').map((x) => x.trim()) }, 'Here is the sheet.');
    const cal = /^calendar (.+?) @ (.+)$/i.exec(said.trim());
    if (cal) return call('prepare_calendar_event', { title: cal[1]!, when_text: cal[2]! }, 'Here is the event.');
    const ic = /<image_context[^>]*>\ntitle: (.*)\ndate: (.*)\n/.exec(req.system);
    if (ic && /calendar/i.test(said)) return call('prepare_calendar_event', { title: ic[1]!.trim(), when_text: ic[2]!.trim() }, 'Here is the event.');
    if (/^profile$|what do you know about me/i.test(said.trim())) return call('get_profile', {});
    const note = /^note:\s*(.+)$/is.exec(said);
    if (note) return call('save_note', { note: note[1]!.trim().slice(0, 200) });
    if (/\btime\b/i.test(said)) return call('get_time', {});
    if (/pending/i.test(said)) return call('list_tasks', {});
    return { ...base, text: 'MOCK reply: got it. (stub model; try "time", "note: ...", "request: ...", "remember: cgpa=8.4", "profile", "connect google")', toolCalls: [], stop: 'end', raw: [] };
  }
}
