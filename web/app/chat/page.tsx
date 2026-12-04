'use client';
// Web chat for local runs. Holds no secrets: the session id is made here and is the browser's only credential; every
// message and card tap goes to the server, which runs the same pipeline as WhatsApp and decides everything.
import { useEffect, useRef, useState } from 'react';

type Button = { id: string; title: string };
type Msg = { seq: number; id: string; kind: 'text' | 'card'; body: string; buttons?: Button[] };
type Line = { key: string; mine: boolean; body: string; buttons?: Button[] };

const KEY = 'saathi.webchat.session';
function sessionId() {
  let s = localStorage.getItem(KEY);
  if (!s) {
    s = `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, '');
    localStorage.setItem(KEY, s);
  }
  return s;
}
const api = (path: string, body: object) =>
  fetch(`/web-chat${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export default function Chat() {
  const [lines, setLines] = useState<Line[]>([]);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [tapped, setTapped] = useState<Record<string, string>>({}); // card message id -> the button title tapped
  const sid = useRef('');
  const after = useRef(0);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    sid.current = sessionId();
    let stop = false;
    const poll = async () => {
      try {
        const r = await api('/poll', { sessionId: sid.current, after: after.current });
        if (r.ok) {
          const { messages } = (await r.json()) as { messages: Msg[] };
          if (messages.length) {
            after.current = messages[messages.length - 1]!.seq;
            setLines((l) => [...l, ...messages.map((m) => ({ key: m.id, mine: false, body: m.body, buttons: m.buttons }))]);
          }
        }
      } catch {
        /* server not up yet: try again on the next tick */
      }
      if (!stop) setTimeout(poll, 1500);
    };
    void poll();
    return () => {
      stop = true;
    };
  }, []);

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' }); // braces: newer browsers return a Promise here, and an effect may only return a cleanup
  }, [lines]);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    setText('');
    setLines((l) => [...l, { key: `me.${Date.now()}`, mine: true, body: t }]);
    const r = await api('', { sessionId: sid.current, text: t }).catch(() => null);
    setError(!r ? 'Could not reach Saathi.' : r.status === 429 ? 'Too many attempts today.' : r.ok ? '' : 'That message was not sent.');
  };

  const tap = async (cardId: string, b: Button) => {
    setTapped((x) => ({ ...x, [cardId]: b.title }));
    setLines((l) => [...l, { key: `me.${Date.now()}`, mine: true, body: b.title }]);
    const r = await api('/tap', { sessionId: sid.current, buttonId: b.id }).catch(() => null);
    if (!r?.ok) setError('That tap was not sent.');
  };

  return (
    <main style={{ maxWidth: 560, margin: '0 auto', display: 'flex', flexDirection: 'column', height: 'calc(100dvh - 32px)' }}>
      <h1 style={{ fontSize: 20, margin: '0 0 8px' }}>Saathi</h1>
      <div role="log" aria-live="polite" style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, padding: '8px 0' }}>
        {lines.length === 0 && <p style={{ color: '#555', margin: 0 }}>Send your access code to start.</p>}
        {lines.map((m) => (
          <div key={m.key} style={{ alignSelf: m.mine ? 'flex-end' : 'flex-start', maxWidth: '85%', background: m.mine ? '#dcf5e6' : '#f1f1f1', borderRadius: 10, padding: '8px 12px' }}>
            <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m.body}</div>
            {m.buttons && (
              <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                {m.buttons.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    disabled={!!tapped[m.key]}
                    onClick={() => void tap(m.key, b)}
                    style={{ padding: '8px 16px', borderRadius: 8, border: '1px solid #1a7f4b', background: tapped[m.key] === b.title ? '#1a7f4b' : '#fff', color: tapped[m.key] === b.title ? '#fff' : '#1a7f4b', fontWeight: 600, fontSize: 15 }}
                  >
                    {b.title}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
        <div ref={end} />
      </div>
      {error && <p role="alert" style={{ color: '#b00020', margin: '4px 0' }}>{error}</p>}
      <form onSubmit={send} style={{ display: 'flex', gap: 8, paddingTop: 8 }}>
        <label htmlFor="msg" style={{ position: 'absolute', left: -9999 }}>Message</label>
        <input id="msg" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" maxLength={4000} placeholder="Message" style={{ flex: 1, fontSize: 16, padding: '12px', borderRadius: 8, border: '1px solid #ccc' }} />
        <button type="submit" style={{ padding: '12px 20px', borderRadius: 8, border: 0, background: '#1a7f4b', color: '#fff', fontWeight: 600, fontSize: 16 }}>Send</button>
      </form>
    </main>
  );
}
