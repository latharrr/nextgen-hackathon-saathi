/**
 * Fake Gmail API for tests and the simulator (MOCK, never Google). In-process fetch for drafts.create and drafts.get
 * only; any other Gmail URL is answered 404 and recorded, so a test can prove it was never called.
 * Modes: normal; reset-after-create (the draft is stored, then the connection drops: outcome unknown); error500json;
 * error500raw (unreadable 5xx); scope403; mismatch (the read-back shows a different subject); getfail (read-back errors).
 */
export type GmailMode = 'normal' | 'reset-after-create' | 'error500json' | 'error500raw' | 'scope403' | 'mismatch' | 'getfail';
type Stored = { id: string; messageId: string; raw: string; headers: Record<string, string>; body: string };

/** RFC 2047 B words back to text (for comparing what was stored). */
const decodeWords = (v: string) => v.replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=(?:\r\n )?/g, (_m, b: string) => Buffer.from(b, 'base64').toString('utf8'));

export function parseRaw(raw: string): { headers: Record<string, string>; body: string; text: string } {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const [head, ...rest] = text.split('\r\n\r\n');
  const headers: Record<string, string> = {};
  for (const line of head!.replace(/\r\n /g, ' ').split('\r\n')) {
    const i = line.indexOf(':');
    headers[line.slice(0, i).toLowerCase()] = decodeWords(line.slice(i + 1).trim()).replace(/ (?==\?)/g, '');
  }
  const body = Buffer.from(rest.join('\r\n\r\n').replace(/\r\n/g, ''), 'base64').toString('utf8');
  return { headers, body, text };
}

export class FakeGmail {
  drafts: Stored[] = [];
  calls: string[] = [];
  mode: GmailMode = 'normal';
  tokensSeen: string[] = [];
  private n = 0;

  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? 'GET';
    this.calls.push(`${method} ${url.pathname}${url.search}`);
    this.tokensSeen.push(String((init?.headers as Record<string, string> | undefined)?.authorization ?? ''));
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && url.pathname === '/gmail/v1/users/me/drafts') {
      if (this.mode === 'scope403') return json(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Request had insufficient authentication scopes.', errors: [{ reason: 'insufficientPermissions' }] } });
      if (this.mode === 'error500json') return json(500, { error: { code: 500, status: 'INTERNAL', message: 'backend error' } });
      if (this.mode === 'error500raw') return new Response('<html>oops</html>', { status: 502 });
      const raw = (JSON.parse(String(init?.body)) as { message: { raw: string } }).message.raw;
      const p = parseRaw(raw);
      const d: Stored = { id: `r-${++this.n}MOCKdraft`, messageId: `${(0x18c0000 + this.n).toString(16)}mockmsg`, raw, headers: p.headers, body: p.body };
      this.drafts.push(d);
      if (this.mode === 'reset-after-create') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      return json(200, { id: d.id, message: { id: d.messageId, threadId: d.messageId, labelIds: ['DRAFT'] } });
    }
    const m = /^\/gmail\/v1\/users\/me\/drafts\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && m) {
      if (this.mode === 'getfail') return json(500, { error: { code: 500 } });
      const d = this.drafts.find((x) => x.id === m[1]);
      if (!d) return json(404, { error: { code: 404 } });
      const subject = this.mode === 'mismatch' ? `${d.headers.subject} (changed)` : d.headers.subject ?? '';
      return json(200, { id: d.id, message: { id: d.messageId, labelIds: ['DRAFT'], payload: { headers: [...(d.headers.to ? [{ name: 'To', value: d.headers.to }] : []), { name: 'Subject', value: subject }] } } });
    }
    return json(404, { error: { code: 404, message: 'not part of the fake' } });
  }) as typeof fetch;
}
