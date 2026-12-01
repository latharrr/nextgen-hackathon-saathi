// Server-rendered, holds no secrets and does no token handling: it only links to the server route,
// which uses up the single-use token. Visiting this page leaves the link valid.
export const dynamic = 'force-dynamic';

export default async function Connect({ searchParams }: { searchParams: Promise<{ t?: string }> }) {
  const { t } = await searchParams;
  const valid = typeof t === 'string' && /^[A-Za-z0-9_-]{40,64}$/.test(t);
  return (
    <main style={{ maxWidth: 520, margin: '0 auto', lineHeight: 1.5 }}>
      <h1 style={{ fontSize: 24 }}>Connect Google to Saathi</h1>
      {valid ? (
        <>
          <p>Saathi will ask Google for:</p>
          <ul>
            <li>your basic sign-in identity (a Google account id)</li>
            <li>your email address</li>
            <li>your name and profile picture</li>
          </ul>
          <p>Google then lists any other access Saathi asks for, such as Sheets, Forms, Gmail or Calendar, and you can untick it. Each is used only for actions you approve in WhatsApp. Saathi never sees your Google password.</p>
          <p>You can disconnect any time by telling Saathi &ldquo;disconnect google&rdquo;.</p>
          <a
            href={`/api/oauth/google/start?t=${encodeURIComponent(t)}`}
            style={{ display: 'inline-block', padding: '12px 20px', background: '#1a73e8', color: '#fff', borderRadius: 6, textDecoration: 'none' }}
          >
            Connect Google
          </a>
          <p style={{ fontSize: 13, color: '#555' }}>This link works once and expires soon.</p>
        </>
      ) : (
        <p>This link is not valid or has expired. Ask Saathi on WhatsApp to &ldquo;connect google&rdquo; for a new one.</p>
      )}
    </main>
  );
}
