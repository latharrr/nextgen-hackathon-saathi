'use client';
// Sign-in for the web chat. Holds no secrets: the button is a plain link to the server route, which runs the whole
// Google flow and sets an HttpOnly cookie this page cannot read.
import { useEffect, useState } from 'react';

const ERRORS: Record<string, string> = {
  cancelled: 'Sign-in was cancelled.',
  expired: 'That sign-in expired. Try again.',
  failed: 'Google sign-in did not work. Try again.',
  limit: 'Too many new accounts from this network today.',
};

const button = { display: 'inline-block', padding: '12px 20px', borderRadius: 8, border: '1px solid #1a7f4b', fontWeight: 600, fontSize: 16, textDecoration: 'none', cursor: 'pointer' } as const;

export default function Login() {
  const [error, setError] = useState('');
  const [linkEmail, setLinkEmail] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setError(ERRORS[q.get('error') ?? ''] ?? '');
    if (q.get('link') === '1') {
      fetch('/web-auth/link')
        .then((r) => (r.ok ? r.json() : null))
        .then((j: { email: string } | null) => (j ? setLinkEmail(j.email) : setError(ERRORS.expired!)))
        .catch(() => setError(ERRORS.failed!));
    }
  }, []);

  const answer = async (link: boolean) => {
    setBusy(true);
    const r = await fetch('/web-auth/link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ link }) }).catch(() => null);
    if (r?.ok) return window.location.assign('/chat');
    setBusy(false);
    setLinkEmail(null);
    setError(r?.status === 429 ? ERRORS.limit! : ERRORS.expired!);
  };

  return (
    <main style={{ maxWidth: 480, margin: '48px auto', lineHeight: 1.5 }}>
      <h1 style={{ fontSize: 24, margin: '0 0 8px' }}>Saathi</h1>
      {linkEmail ? (
        <>
          <p>
            There is a Saathi WhatsApp account connected to <strong>{linkEmail}</strong>. Link this sign-in to it? You will see the same chat and profile here.
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" disabled={busy} onClick={() => void answer(true)} style={{ ...button, background: '#1a7f4b', color: '#fff' }}>
              Yes, link it
            </button>
            <button type="button" disabled={busy} onClick={() => void answer(false)} style={{ ...button, background: '#fff', color: '#1a7f4b' }}>
              No, keep them separate
            </button>
          </div>
        </>
      ) : (
        <>
          <p>Sign in to chat with Saathi. Your chat is private to your Google account.</p>
          <a href="/web-auth/google/start" style={{ ...button, background: '#1a7f4b', color: '#fff' }}>
            Continue with Google
          </a>
          <p style={{ fontSize: 13, color: '#555' }}>Saathi asks Google only for your name, email and account id.</p>
        </>
      )}
      {error && (
        <p role="alert" style={{ color: '#b00020' }}>
          {error}
        </p>
      )}
    </main>
  );
}
