// Stub for Phase 2 OAuth. No token handling yet.
// NOTE: nginx currently routes only /webhook and /healthz for saathi.143.lat, so this path 404s until a route is added.
export function GET() {
  return new Response('ok', { status: 200 });
}
