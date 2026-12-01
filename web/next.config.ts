import type { NextConfig } from 'next';

// /oauth/callback (Phase 1a stub) is gone: Google redirects to the server route /api/oauth/google/callback.
const noStore = [
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Cache-Control', value: 'no-store' },
  { key: 'X-Frame-Options', value: 'DENY' },
];

const config: NextConfig = {
  poweredByHeader: false,
  // The marketing site is one static page in public/landing.html, served at "/".
  async rewrites() {
    return { beforeFiles: [{ source: '/', destination: '/landing.html' }], afterFiles: [], fallback: [] };
  },
  async headers() {
    return [
      { source: '/landing.html', headers: [{ key: 'Cache-Control', value: 'public, max-age=300, stale-while-revalidate=86400' }] },
      { source: '/connect', headers: noStore },
      { source: '/connect/:path*', headers: noStore },
    ];
  },
};

export default config;
