import type { NextConfig } from 'next';

// /oauth/callback (Phase 1a stub) is gone: Google redirects to the server route /api/oauth/google/callback.
const noStore = [
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Cache-Control', value: 'no-store' },
  { key: 'X-Frame-Options', value: 'DENY' },
];

const config: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [
      { source: '/connect', headers: noStore },
      { source: '/connect/:path*', headers: noStore },
    ];
  },
};

export default config;
