// Static result page. No student data: the status is the only input.
export const dynamic = 'force-dynamic';

export default async function Done({ searchParams }: { searchParams: Promise<{ status?: string }> }) {
  const { status } = await searchParams;
  const ok = status === 'ok';
  return (
    <main style={{ maxWidth: 520, margin: '0 auto', lineHeight: 1.5 }}>
      <h1 style={{ fontSize: 24 }}>{ok ? 'Google is connected' : "Google connection didn't finish"}</h1>
      <p>{ok ? 'You can close this page and go back to WhatsApp.' : 'Go back to WhatsApp and ask Saathi to "connect google" again.'}</p>
    </main>
  );
}
