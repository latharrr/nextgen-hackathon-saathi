import type { RouterTransport } from './types.js';

type Opts = { token: string; phoneId: string; graphVersion: string; timeoutMs: number; fetchImpl?: typeof fetch };

/**
 * Sends only replies to people who just wrote to this number (inside WhatsApp's 24 h window).
 * Failures return false, never throw, and never log bodies or tokens.
 */
export function liveTransport(o: Opts): RouterTransport {
  const post = async (payload: unknown) => {
    try {
      const res = await (o.fetchImpl ?? fetch)(`https://graph.facebook.com/${o.graphVersion}/${o.phoneId}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${o.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(o.timeoutMs),
      });
      return res.ok;
    } catch {
      return false;
    }
  };
  const digits = (p: string) => p.replace(/^\+/, '');
  return {
    sendText: (to, body) => post({ messaging_product: 'whatsapp', to: digits(to), type: 'text', text: { body: body.slice(0, 4000) } }),
    sendList: (to, body, button, rows) =>
      post({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: digits(to),
        type: 'interactive',
        interactive: {
          type: 'list',
          body: { text: body.slice(0, 1024) },
          action: { button: button.slice(0, 20), sections: [{ title: 'Agents', rows: rows.slice(0, 10).map((r) => ({ id: r.id.slice(0, 200), title: r.title.slice(0, 24), description: r.description.slice(0, 72) })) }] },
        },
      }),
  };
}

/** Test and mock mode: records, never touches the network. */
export class MockTransport implements RouterTransport {
  sent: { to: string; kind: 'text' | 'list'; body: string; rows?: { id: string; title: string }[] }[] = [];
  async sendText(to: string, body: string) {
    this.sent.push({ to, kind: 'text', body });
    return true;
  }
  async sendList(to: string, body: string, _b: string, rows: { id: string; title: string; description: string }[]) {
    this.sent.push({ to, kind: 'list', body, rows });
    return true;
  }
}
