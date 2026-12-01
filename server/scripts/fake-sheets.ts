/**
 * Fake Google Sheets API v4 for tests and the simulator. Never calls Google.
 * Implements the four calls Saathi makes (metadata, values get, append, update) over an in-memory grid,
 * plus hooks to inject failures: forced statuses, and an append that writes but never answers (timeout).
 */
import { createServer, type Server } from 'node:http';

/** Cells are strings, or numbers (a number above 20000 is treated as a date serial, like a real date cell). */
type Grid = (string | number)[][];
type Sheet = { title: string; grid: Grid };
type Book = { title: string; timeZone: string; sheets: Sheet[] };

const colNum = (l: string) => [...l].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const colLetters = (n: number): string => (n <= 0 ? '' : colLetters(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)));

function parseRange(range: string): { sheet: string | null; c1: number; r1: number; c2: number | null; r2: number | null } {
  const bang = range.lastIndexOf('!');
  const rawSheet = bang >= 0 ? range.slice(0, bang) : range;
  const cells = bang >= 0 ? range.slice(bang + 1) : '';
  const sheet = rawSheet.startsWith("'") ? rawSheet.slice(1, -1).replace(/''/g, "'") : rawSheet || null;
  if (!cells) return { sheet, c1: 1, r1: 1, c2: null, r2: null };
  const [a, b] = cells.split(':');
  const m1 = /^([A-Z]+)(\d*)$/.exec(a ?? '');
  const m2 = b !== undefined ? /^([A-Z]+)(\d*)$/.exec(b) : m1;
  if (!m1 || !m2) throw new Error('bad range');
  return { sheet, c1: colNum(m1[1]!), r1: Number(m1[2] || 1), c2: colNum(m2[1]!), r2: m2[2] ? Number(m2[2]) : b === undefined ? Number(m1[2] || 1) : null };
}

const usDate = (serial: number) => {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
};

export class FakeSheets {
  books = new Map<string, Book>();
  calls: string[] = [];
  /** Statuses to answer with, in order, before handling normally (e.g. [401] or [429, 429]), or a status with an exact error body. */
  forced: (number | { status: number; body: unknown })[] = [];
  /** 'after-write': the next append is applied but the response never comes (client sees a timeout). 'before-write': nothing applied, no answer. */
  appendHang: 'after-write' | 'before-write' | null = null;
  appendHangTimes = 1;
  /** Count of values that USER_ENTERED would have turned into live formulas. Must stay 0. */
  liveFormulas = 0;
  tokensSeen: string[] = [];

  addBook(id: string, title: string, sheets: Record<string, Grid>, timeZone = 'Asia/Kolkata') {
    this.books.set(id, { title, timeZone, sheets: Object.entries(sheets).map(([t, grid]) => ({ title: t, grid: grid.map((r) => [...r]) })) });
  }
  grid(id: string, sheet: string): Grid {
    return this.books.get(id)?.sheets.find((s) => s.title === sheet)?.grid ?? [];
  }

  private store(v: string) {
    if (v.startsWith("'")) return v.slice(1); // literal text marker, not shown in the cell
    if (/^[=+@]/.test(v.trim()) || (/^-/.test(v.trim()) && Number.isNaN(Number(v.trim())))) this.liveFormulas++;
    return v;
  }
  private trimmed(rows: Grid): Grid {
    // (string | number) cells: empty strings at the end of a row are not data
    const out = rows.map((r) => {
      const c = [...r];
      while (c.length && c[c.length - 1] === '') c.pop();
      return c;
    });
    while (out.length && out[out.length - 1]!.length === 0) out.pop();
    return out;
  }

  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? 'GET';
    this.tokensSeen.push(String((init?.headers as Record<string, string> | undefined)?.authorization ?? ''));
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && url.pathname === '/v4/spreadsheets') {
      this.calls.push('POST create');
      const forcedC = this.forced.shift();
      if (forcedC) return json(typeof forcedC === 'object' ? forcedC.status : forcedC, typeof forcedC === 'object' ? forcedC.body : { error: { code: forcedC } });
      const b = JSON.parse(String(init?.body)) as { properties: { title: string }; sheets: { properties: { title: string }; data: { rowData: { values: { userEnteredValue: { stringValue?: string; formulaValue?: string } }[] }[] }[] }[] };
      const id = `NEWSHEET${String(this.books.size).padStart(4, '0')}abcdefghijklmnop`;
      const header = b.sheets[0]!.data[0]!.rowData[0]!.values.map((v) => {
        if (v.userEnteredValue.stringValue === undefined) this.liveFormulas++;
        return v.userEnteredValue.stringValue ?? '';
      });
      this.addBook(id, b.properties.title, { [b.sheets[0]!.properties.title]: [header] });
      return json(200, { spreadsheetId: id, spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${id}/edit` });
    }
    const m = /^\/v4\/spreadsheets\/([^/]+)(?:\/values\/(.+?))?(:append)?$/.exec(url.pathname);
    this.calls.push(`${method} ${m?.[2] ? `values${m[3] ?? ''}` : 'meta'}`);
    const forced = this.forced.shift();
    if (typeof forced === 'object') return json(forced.status, forced.body);
    if (forced === 403) return json(403, { error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } });
    if (forced) return json(forced, { error: { code: forced, message: forced === 400 ? 'Unable to parse range' : 'forced', status: 'FORCED' } });
    if (!m) return json(404, { error: { code: 404 } });
    const book = this.books.get(decodeURIComponent(m[1]!));
    if (!book) return json(404, { error: { code: 404, message: 'Requested entity was not found.' } });
    if (!m[2]) {
      return json(200, { spreadsheetId: m[1], properties: { title: book.title, timeZone: book.timeZone }, sheets: book.sheets.map((s) => ({ properties: { title: s.title, gridProperties: { rowCount: 1000, columnCount: 26 } } })) });
    }
    let r: ReturnType<typeof parseRange>;
    try {
      r = parseRange(decodeURIComponent(m[2]));
    } catch {
      return json(400, { error: { code: 400, message: 'Unable to parse range' } });
    }
    const sheet = r.sheet ? book.sheets.find((s) => s.title === r.sheet) : book.sheets[0];
    if (!sheet) return json(400, { error: { code: 400, message: `Unable to parse range: ${r.sheet}` } });
    const name = /^[A-Za-z0-9_]+$/.test(sheet.title) ? sheet.title : `'${sheet.title.replace(/'/g, "''")}'`;
    const body = init?.body ? (JSON.parse(String(init.body)) as { values: string[][] }) : { values: [] };

    if (method === 'POST' && m[3]) {
      if (this.appendHang && this.appendHangTimes > 0) {
        this.appendHangTimes--;
        if (this.appendHang === 'after-write') sheet.grid.push(body.values[0]!.map((v) => this.store(v)));
        return new Promise<Response>((_, rej) => {
          const sig = init?.signal;
          sig?.addEventListener('abort', () => rej(new DOMException('The operation was aborted', 'TimeoutError')), { once: true });
        });
      }
      const at = this.trimmed(sheet.grid).length + 1;
      for (const row of body.values) sheet.grid.splice(at - 1, 0, row.map((v) => this.store(v)));
      const cols = Math.max(...body.values.map((x) => x.length));
      return json(200, { spreadsheetId: m[1], tableRange: `${name}!A1:${colLetters(cols)}${at - 1}`, updates: { spreadsheetId: m[1], updatedRange: `${name}!A${at}:${colLetters(cols)}${at + body.values.length - 1}`, updatedRows: body.values.length } });
    }
    if (method === 'PUT') {
      body.values.forEach((row, i) => {
        const rr = r.r1 - 1 + i;
        while (sheet.grid.length <= rr) sheet.grid.push([]);
        row.forEach((v, j) => {
          const cc = r.c1 - 1 + j;
          while (sheet.grid[rr]!.length <= cc) sheet.grid[rr]!.push('');
          sheet.grid[rr]![cc] = this.store(v);
        });
      });
      return json(200, { spreadsheetId: m[1], updatedRange: decodeURIComponent(m[2]), updatedRows: body.values.length });
    }
    // GET values
    const lastRow = r.r2 ?? Math.max(this.trimmed(sheet.grid).length, r.r1);
    const lastCol = r.c2 ?? 26;
    // FORMATTED_VALUE (the default) shows a date serial the way a US-locale sheet does: M/D/YYYY
    const raw = url.searchParams.get('valueRenderOption') === 'UNFORMATTED_VALUE';
    const show = (v: string | number) => (raw || typeof v === 'string' ? v : v > 20000 ? usDate(v) : String(v));
    const rows = this.trimmed(sheet.grid.slice(r.r1 - 1, lastRow).map((row) => row.slice(r.c1 - 1, lastCol).map(show)));
    return json(200, { range: `${name}!${colLetters(r.c1)}${r.r1}:${colLetters(lastCol)}${lastRow}`, majorDimension: 'ROWS', ...(rows.length ? { values: rows } : {}) });
  }) as typeof fetch;

  /** Serve the same fake over local HTTP (simulator: GOOGLE_SHEETS_BASE_URL points here). */
  async listen(): Promise<{ server: Server; base: string }> {
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const r = await this.fetch(`http://fake${req.url}`, { method: req.method, body: body || undefined, headers: { authorization: String(req.headers.authorization ?? '') } }).catch(() => null);
      if (!r) return res.destroy();
      res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text());
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    return { server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
  }
}
