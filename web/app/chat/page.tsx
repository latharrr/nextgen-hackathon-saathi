'use client';
// Web chat for local runs. Holds no secrets and no session token: the HttpOnly cookie set by the server's Google
// sign-in is the only credential, and the browser sends it by itself. Every message and card tap goes to the server,
// which runs the same pipeline as WhatsApp and decides everything.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

type Button = { id: string; title: string };
type Item = { seq: number; mine: boolean; body: string; card?: true; buttons?: Button[]; decided?: string };
type Line = Item & { key: string; pending?: true };
type Page = { messages: Item[]; more: boolean };

const toLine = (m: Item): Line => ({ ...m, key: `s${m.seq}` });
const post = (path: string, body: object) => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const toLogin = () => window.location.assign('/login');

export default function Chat() {
  const [lines, setLines] = useState<Line[]>([]);
  const [more, setMore] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const newest = useRef(0);
  const oldest = useRef(0);
  const loadingOlder = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  const keepFromBottom = useRef<number | null>(null); // set while prepending older messages, so the view does not jump
  const local = useRef(0);

  const history = useCallback(async (query: string): Promise<Page | null> => {
    const r = await fetch(`/web-chat/history${query}`).catch(() => null);
    if (r?.status === 401) {
      toLogin();
      return null;
    }
    return r?.ok ? ((await r.json()) as Page) : null;
  }, []);

  useEffect(() => {
    let stop = false;
    const poll = async () => {
      const page = await history(`?after=${newest.current}`);
      if (page?.messages.length) {
        newest.current = page.messages.at(-1)!.seq;
        const mine = page.messages.filter((m) => m.mine).length;
        setLines((l) => {
          // each saved message of mine replaces the oldest echo still waiting
          let drop = mine;
          return [...l.filter((x) => !(x.pending && drop-- > 0)), ...page.messages.map(toLine)];
        });
      }
      if (!stop) setTimeout(poll, 1500);
    };
    void (async () => {
      const page = await history('');
      if (!page) return;
      newest.current = page.messages.at(-1)?.seq ?? 0;
      oldest.current = page.messages[0]?.seq ?? 0;
      setLines(page.messages.map(toLine));
      setMore(page.more);
      setReady(true);
      if (!stop) setTimeout(poll, 1500);
    })();
    return () => {
      stop = true;
    };
  }, [history]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (keepFromBottom.current !== null) {
      el.scrollTop = el.scrollHeight - keepFromBottom.current;
      keepFromBottom.current = null;
    } else el.scrollTop = el.scrollHeight;
  }, [lines]);

  const loadOlder = async () => {
    if (!more || loadingOlder.current || !oldest.current) return;
    loadingOlder.current = true;
    const page = await history(`?before=${oldest.current}`);
    loadingOlder.current = false;
    if (!page) return;
    if (page.messages.length) oldest.current = page.messages[0]!.seq;
    setMore(page.more);
    keepFromBottom.current = box.current ? box.current.scrollHeight - box.current.scrollTop : null;
    setLines((l) => [...page.messages.map(toLine), ...l]);
  };

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t) return;
    setText('');
    setLines((l) => [...l, { key: `local${++local.current}`, seq: 0, mine: true, body: t, pending: true }]);
    const r = await post('/web-chat', { text: t }).catch(() => null);
    if (r?.status === 401) return toLogin();
    setError(!r ? 'Could not reach Saathi.' : r.ok ? '' : 'That message was not sent.');
  };

  const tap = async (line: Line, b: Button) => {
    setLines((l) => l.map((x) => (x.key === line.key ? { ...x, buttons: undefined, decided: b.title } : x)));
    const r = await post('/web-chat/tap', { buttonId: b.id }).catch(() => null);
    if (r?.status === 401) return toLogin();
    if (!r?.ok) setError('That tap was not sent.');
  };

  const logout = async () => {
    await post('/web-auth/logout', {}).catch(() => null);
    toLogin();
  };

  return (
    <main style={{ maxWidth: 560, margin: '0 auto', display: 'flex', flexDirection: 'column', height: 'calc(100dvh - 32px)' }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', margin: '0 0 8px' }}>
        <h1 style={{ fontSize: 20, margin: 0 }}>Saathi</h1>
        <button type="button" onClick={() => void logout()} style={{ padding: '6px 12px', borderRadius: 8, border: '1px solid #ccc', background: '#fff', fontSize: 14, cursor: 'pointer' }}>
          Log out
        </button>
      </header>
      <div
        ref={box}
        role="log"
        aria-live="polite"
        onScroll={(e) => {
          if (e.currentTarget.scrollTop < 40) void loadOlder();
        }}
        style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, padding: '8px 0' }}
      >
        {more && <p style={{ color: '#555', margin: 0, textAlign: 'center', fontSize: 13 }}>Scroll up for older messages</p>}
        {ready && lines.length === 0 && <p style={{ color: '#555', margin: 0 }}>Say hi to start.</p>}
        {lines
          .filter((m) => m.body || m.card)
          .map((m) => (
            <div key={m.key} style={{ alignSelf: m.mine ? 'flex-end' : 'flex-start', maxWidth: '85%', background: m.mine ? '#dcf5e6' : '#f1f1f1', borderRadius: 10, padding: '8px 12px', opacity: m.pending ? 0.6 : 1 }}>
              <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m.body}</div>
              {m.buttons && (
                <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  {m.buttons.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => void tap(m, b)}
                      style={{ padding: '8px 16px', borderRadius: 8, border: '1px solid #1a7f4b', background: '#fff', color: '#1a7f4b', fontWeight: 600, fontSize: 15, cursor: 'pointer' }}
                    >
                      {b.title}
                    </button>
                  ))}
                </div>
              )}
              {m.card && !m.buttons && m.decided && <div style={{ marginTop: 6, fontSize: 13, color: '#555' }}>{m.decided}</div>}
            </div>
          ))}
      </div>
      {error && (
        <p role="alert" style={{ color: '#b00020', margin: '4px 0' }}>
          {error}
        </p>
      )}
      <form onSubmit={send} style={{ display: 'flex', gap: 8, paddingTop: 8 }}>
        <label htmlFor="msg" style={{ position: 'absolute', left: -9999 }}>
          Message
        </label>
        <input id="msg" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" maxLength={4000} placeholder="Message" style={{ flex: 1, fontSize: 16, padding: '12px', borderRadius: 8, border: '1px solid #ccc' }} />
        <button type="submit" style={{ padding: '12px 20px', borderRadius: 8, border: 0, background: '#1a7f4b', color: '#fff', fontWeight: 600, fontSize: 16 }}>
          Send
        </button>
      </form>
    </main>
  );
}
