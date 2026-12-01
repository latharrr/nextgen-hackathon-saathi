// Static result page. No student data: the status is the only input, and the WhatsApp link is a fixed number.
export const dynamic = 'force-dynamic';

/** Saathi's WhatsApp chat. Fixed: no token, no student id, nothing from the request. */
const WHATSAPP = 'https://wa.me/919999602901';

export default async function Done({ searchParams }: { searchParams: Promise<{ status?: string; for?: string }> }) {
  const { status, for: what } = await searchParams;
  const ok = status === 'ok';
  const checking = status === 'checking';
  const name = what === 'lpu-live' ? 'LPU Live' : 'Google';
  return (
    <main style={{ maxWidth: 520, margin: '0 auto', lineHeight: 1.5 }}>
      {/* back to WhatsApp after about 2 seconds; the button below is the fallback if the browser blocks it */}
      <meta httpEquiv="refresh" content={`2;url=${WHATSAPP}`} />
      <h1 style={{ fontSize: 24 }}>{checking ? `Checking ${name}, about a minute` : ok ? `${name} is connected` : `${name} connection didn't finish`}</h1>
      <p>{checking ? 'Saathi will message you on WhatsApp when it is done. You can close this page.' : ok ? 'You can close this page and go back to WhatsApp.' : name === 'Google' ? 'Go back to WhatsApp and ask Saathi to "connect google" again.' : 'Go back to WhatsApp and ask Saathi to "connect LPU Live" again.'}</p>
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
