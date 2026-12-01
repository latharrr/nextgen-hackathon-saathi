// Saathi is paused. The bot is off, but Meta still posts to this URL: answer 200 so it does not retry or flag the webhook.
// Nothing is read, stored or sent. Turning Saathi back on means pointing saathi.143.lat back at the VPS.
export const dynamic = "force-dynamic";

export async function POST(): Promise<Response> {
  return new Response(null, { status: 200 });
}

export async function GET(): Promise<Response> {
  return new Response("Saathi is paused.", { status: 403 });
}
