// The LPU Live sign-in page. Holds no secrets and runs no script of its own (strict CSP in next.config.ts):
// a plain form that POSTs to the Saathi server. A link with ?t= goes straight to the server, which swaps the
// single-use token for an HttpOnly cookie and sends the student back here with no token in the URL.
import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

const ERRORS: Record<string, string> = {
  wrong: "LPU Live didn't accept that ID and password. Check them and try again.",
  format: 'Enter your LPU ID (letters and numbers only) and your password.',
  taken: 'That LPU Live account is already connected to another Saathi number.',
  blocked: "LPU Live asked for an extra check Saathi can't do, so nothing was connected. Try again later.",
  busy: 'LPU Live is busy right now. Try again in a few minutes.',
  down: "Saathi couldn't reach LPU Live just now. Nothing was saved. Try again later.",
  limit: "Too many tries today. Ask Saathi on WhatsApp for a new link tomorrow.",
  expired: "This link isn't valid any more. Ask Saathi on WhatsApp to “connect LPU Live” for a new one.",
};
const field = { display: 'block', width: '100%', boxSizing: 'border-box' as const, padding: 12, fontSize: 16, border: '1px solid #888', borderRadius: 6, marginTop: 4 };

export default async function LpuLive({ searchParams }: { searchParams: Promise<{ t?: string; e?: string }> }) {
  const { t, e } = await searchParams;
  if (typeof t === 'string' && /^[A-Za-z0-9_-]{40,64}$/.test(t)) redirect(`/api/oauth/lpu-live/start?t=${encodeURIComponent(t)}`);
  const error = typeof e === 'string' ? ERRORS[e] : undefined;
  const dead = e === 'expired' || e === 'limit';
  return (
    <main style={{ maxWidth: 520, margin: '0 auto', lineHeight: 1.5 }}>
      <h1 style={{ fontSize: 24 }}>Connect LPU Live to Saathi</h1>
      <p>Saathi reads your LPU Live groups, read-only. It never posts or changes anything on LPU Live.</p>
      <p>
        Your LPU ID and password are processed by Pomerado, our sign-in partner, which signs in to LPU Live for you. Saathi keeps
        your sign-in encrypted and never shows it to an AI model. LPU does not run or endorse Saathi. Disconnect any time by
        telling Saathi &ldquo;disconnect LPU Live&rdquo;; that deletes everything, including the sign-in saved at Pomerado.
      </p>
      {error && <p role="alert" style={{ color: '#a40000', fontWeight: 600 }}>{error}</p>}
      {!dead && (
        <form method="post" action="/api/oauth/lpu-live/connect" autoComplete="on">
          <label style={{ display: 'block', marginBottom: 12 }}>
            LPU ID
            <input name="lpu_id" type="text" inputMode="text" autoComplete="username" required maxLength={20} pattern="[A-Za-z0-9]{4,20}" style={field} />
          </label>
          <label style={{ display: 'block', marginBottom: 16 }}>
            Password
            <input name="password" type="password" autoComplete="current-password" required maxLength={128} style={field} />
          </label>
          <button type="submit" style={{ width: '100%', padding: '14px 20px', fontSize: 16, background: '#1a7f4b', color: '#fff', border: 0, borderRadius: 6 }}>
            Connect
          </button>
          <p style={{ fontSize: 13, color: '#555' }}>Signing in takes about a minute; Saathi messages you on WhatsApp when it is done. This page works for 15 minutes.</p>
        </form>
      )}
    </main>
  );
}
