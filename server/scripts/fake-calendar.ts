/**
 * Fake Google Calendar API v3 (primary calendar only) for tests and the simulator. Never calls Google.
 * Insert honours client ids (409 when taken, even by a cancelled event, like Google), get returns cancelled events
 * with status "cancelled", list returns the window. Hooks: forced statuses and an insert that writes but never answers.
 */
type Ev = { id: string; status: string; summary: string; description?: string; start: { dateTime?: string; date?: string }; end: unknown; htmlLink: string; body: unknown };
export class FakeCalendar {
  events = new Map<string, Ev>();
  calls: string[] = [];
  bodies: unknown[] = [];
  /** Statuses to answer the next calls with, in order (e.g. [500] or [403 scope]). */
  forced: (number | { status: number; body: unknown })[] = [];
  /** 'after-write': the next insert is stored but the response never comes. 'before-write': nothing stored, no answer. */
  insertHang: 'after-write' | 'before-write' | null = null;
  getFails = 0;
  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? 'GET';
    this.calls.push(`${method} ${u.pathname}${u.search}`);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const f = this.forced.shift();
    if (typeof f === 'object') return json(f.status, f.body);
    if (f) return json(f, { error: { code: f, message: 'forced' } });
    const base = '/calendar/v3/calendars/primary/events';
    if (method === 'POST' && u.pathname === base) {
      const b = JSON.parse(String(init?.body)) as Ev & { id: string };
      this.bodies.push(b);
      if (this.insertHang === 'before-write') return this.hang(init);
      if (this.events.has(b.id)) return json(409, { error: { code: 409, message: 'The requested identifier already exists.', status: 'ALREADY_EXISTS' } });
      const ev: Ev = { id: b.id, status: 'confirmed', summary: b.summary, description: b.description, start: b.start, end: b.end, htmlLink: `https://www.google.com/calendar/event?eid=MOCK${b.id.slice(0, 10)}`, body: b };
      this.events.set(b.id, ev);
      if (this.insertHang === 'after-write') return this.hang(init);
      return json(200, ev);
    }
    if (method === 'GET' && u.pathname.startsWith(`${base}/`)) {
      if (this.getFails > 0) return (this.getFails--, json(503, { error: { code: 503 } }));
      const ev = this.events.get(u.pathname.slice(base.length + 1));
      return ev ? json(200, ev) : json(404, { error: { code: 404, message: 'Not Found' } });
    }
    if (method === 'DELETE' && u.pathname.startsWith(`${base}/`)) {
      const ev = this.events.get(u.pathname.slice(base.length + 1));
      if (!ev) return json(404, { error: { code: 404, message: 'Not Found' } });
      if (ev.status === 'cancelled') return json(410, { error: { code: 410, message: 'Resource has been deleted' } });
      ev.status = 'cancelled';
      return new Response(null, { status: 204 });
    }
    if (method === 'GET' && u.pathname === base) {
      const min = Date.parse(u.searchParams.get('timeMin')!);
      const max = Date.parse(u.searchParams.get('timeMax')!);
      const items = [...this.events.values()].filter((e) => e.status !== 'cancelled').filter((e) => {
        const t = Date.parse(e.start.dateTime ?? `${e.start.date}T00:00:00+05:30`);
        return t >= min && t < max;
      }).slice(0, Number(u.searchParams.get('maxResults') ?? 10));
      return json(200, { items: items.map((e) => ({ id: e.id, summary: e.summary, start: e.start, end: e.end, htmlLink: e.htmlLink })) });
    }
    return json(404, { error: { code: 404 } });
  }) as typeof fetch;
  private hang(init?: RequestInit) {
    this.insertHang = null;
    return new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('The operation was aborted', 'TimeoutError')), { once: true }));
  }
  /** Add an event directly (as if the student made it in Google Calendar). */
  seed(id: string, summary: string, start: { dateTime?: string; date?: string }, status = 'confirmed') {
    this.events.set(id, { id, status, summary, start, end: start, htmlLink: `https://www.google.com/calendar/event?eid=SEED${id.slice(0, 6)}`, body: null });
  }
}
