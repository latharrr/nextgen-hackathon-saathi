import type { NextConfig } from 'next';

// /oauth/callback (Phase 1a stub) is gone: Google redirects to the server route /api/oauth/google/callback.
const noStore = [
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Cache-Control', value: 'no-store' },
  { key: 'X-Frame-Options', value: 'DENY' },
];

// The LPU Live password page: no scripts at all (the form works without them), posts only to this origin.
const lpuLive = [
  ...noStore,
  { key: 'Content-Security-Policy', value: "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" },
];

// Web chat (local): the pages talk to their own origin and Next forwards /web-chat* and /web-auth/* to the server, so
// there is no server URL or CORS in the browser, and the session cookie set by the server is on this origin.
const server = process.env.SAATHI_SERVER_URL ?? 'http://127.0.0.1:3140';

const config: NextConfig = {
  poweredByHeader: false,
  // The marketing site is one static page in public/landing.html, served at "/".
  async rewrites() {
    return {
      beforeFiles: [{ source: '/', destination: '/landing.html' }],
      afterFiles: [
        { source: '/web-chat', destination: `${server}/web-chat` },
        { source: '/web-chat/:path*', destination: `${server}/web-chat/:path*` },
        { source: '/web-auth/:path*', destination: `${server}/web-auth/:path*` },
      ],
      fallback: [],
    };
  },
  async headers() {
    return [
      { source: '/landing.html', headers: [{ key: 'Cache-Control', value: 'public, max-age=300, stale-while-revalidate=86400' }] },
      { source: '/connect', headers: noStore },
      { source: '/connect/:path*', headers: noStore },
      { source: '/connect/lpu-live', headers: lpuLive },
      { source: '/chat', headers: noStore },
      { source: '/login', headers: noStore },
    ];
  },
};

export default config;
