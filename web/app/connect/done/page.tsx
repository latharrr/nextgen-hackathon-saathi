// Static result page. No student data: the status is the only input, and the WhatsApp link is a fixed number.
export const dynamic = 'force-dynamic';

/** Saathi's WhatsApp chat. Fixed: no token, no student id, nothing from the request. */
const WHATSAPP = 'https://wa.me/919999602901';

export default async function Done({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { status } = await searchParams;
  const ok = status === 'ok';
  return (
    <main style={{ maxWidth: 520, margin: '0 auto', lineHeight: 1.5 }}>
      {/* back to WhatsApp after about 2 seconds; the button below is the fallback if the browser blocks it */}
      <meta httpEquiv="refresh" content={`2;url=${WHATSAPP}`} />
      <h1 style={{ fontSize: 24 }}>{ok ? 'Google is connected' : "Google connection didn't finish"}</h1>
      <p>{ok ? 'You can close this page and go back to WhatsApp.' : 'Go back to WhatsApp and ask Saathi to "connect google" again.'}</p>
      <p>
        <a
          href={WHATSAPP}
          rel="noopener noreferrer"
          style={{ display: 'inline-block', padding: '12px 20px', borderRadius: 8, background: '#25D366', color: '#fff', fontWeight: 600, textDecoration: 'none' }}
        >
          Open WhatsApp
        </a>
      </p>
    </main>
  );
}
