export const metadata = { title: 'Saathi', description: 'Your college errands, on WhatsApp.' };
export const viewport = { width: 'device-width', initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif', margin: 0, padding: 16, color: '#111', background: '#fff' }}>{children}</body>
    </html>
  );
}
