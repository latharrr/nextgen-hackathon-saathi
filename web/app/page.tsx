/** The public landing page: what Saathi does, and one way in. No stats, no student data. */
const WHATSAPP = 'https://wa.me/919999602901';

export default function Home() {
  return (
    <main style={{ maxWidth: 560, margin: '0 auto', minHeight: '80vh', display: 'flex', flexDirection: 'column', justifyContent: 'center', lineHeight: 1.5 }}>
      <h1 style={{ fontSize: 40, margin: '0 0 12px' }}>Saathi</h1>
      <p style={{ fontSize: 18, margin: '0 0 24px' }}>
        One WhatsApp chat that researches jobs, updates sheets, fills and creates forms, and drafts and sends your emails, only after your approval, with proof.
      </p>
      <p style={{ margin: '0 0 24px' }}>
        <a
          href={WHATSAPP}
          rel="noopener noreferrer"
          style={{ display: 'inline-block', padding: '14px 24px', borderRadius: 8, background: '#1a7f4b', color: '#fff', fontWeight: 600, fontSize: 18, textDecoration: 'none' }}
        >
          Open WhatsApp
        </a>
      </p>
      <p style={{ fontSize: 14, color: '#555', margin: 0 }}>Built for college students.</p>
    </main>
  );
}
