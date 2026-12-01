// Static result page. No student data: the status is the only input.
export const dynamic = 'force-dynamic';

/** Saathi's WhatsApp chat. Fixed: no token, no student id, nothing from the request. */

export default async function Done({ searchParams }: { searchParams: Promise<{ status?: string; for?: string }> }) {
  const { status, for: what } = await searchParams;
  const ok = status === 'ok';
  const checking = status === 'checking';
  const name = what === 'lpu-live' ? 'LPU Live' : 'Google';
  return (
    <main style={{ maxWidth: 520, margin: '0 auto', lineHeight: 1.5 }}>
      <h1 style={{ fontSize: 24 }}>{checking ? `Checking ${name}, about a minute` : ok ? `${name} is connected` : `${name} connection didn't finish`}</h1>
      <p>{checking ? 'Saathi will message you on WhatsApp when it is done. You can close this page.' : ok ? 'You can close this page and go back to WhatsApp.' : name === 'Google' ? 'Go back to WhatsApp and ask Saathi to "connect google" again.' : 'Go back to WhatsApp and ask Saathi to "connect LPU Live" again.'}</p>
    </main>
  );
}
