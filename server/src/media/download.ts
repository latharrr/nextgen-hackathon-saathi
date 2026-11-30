/**
 * The ONLY file that downloads WhatsApp media. Two steps (https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media):
 * GET graph.facebook.com/{version}/{media-id} -> { url, mime_type, sha256, file_size, id }, then GET that url with the
 * bearer token. The url is untrusted: only https and only the exact media host Meta documents are followed. Media URLs
 * expire after 5 minutes, so step 2 runs straight after step 1, and an expired url re-runs step 1 once.
 * Bytes stay in memory for the caller's turn only: never written to disk, the database or logs.
 */
export type MediaDeps = { fetch?: typeof fetch; token: string; graphVersion: string; timeoutMs: number; graphHost?: string; mediaHosts?: string[] };
export type Download = { ok: true; bytes: Uint8Array; declaredMime: string | undefined } | { ok: false; reason: 'too_large' | 'fetch_failed' };

export const GRAPH_HOST = 'graph.facebook.com';
export const MEDIA_HOSTS = ['lookaside.fbsbx.com']; // exact hostnames, no wildcards

class TooLarge extends Error {}
class Expired extends Error {}

/** Throws for anything not https on an allowlisted host. Redirects are never followed. */
export function guardUrl(raw: string, hosts: string[]): URL {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || !hosts.includes(u.hostname) || u.username || u.password || (u.port && u.port !== '443')) throw new Error('media host not allowed');
  return u;
}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new TooLarge();
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let n = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new TooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) (out.set(c, at), (at += c.length));
  return out;
}

export async function downloadMedia(d: MediaDeps, mediaId: string, maxBytes: number, signal?: AbortSignal): Promise<Download> {
  const f = d.fetch ?? fetch;
  const graph = d.graphHost ?? GRAPH_HOST;
  const hosts = d.mediaHosts ?? MEDIA_HOSTS;
  const auth = { authorization: `Bearer ${d.token}` };
  const timed = () => AbortSignal.any([AbortSignal.timeout(d.timeoutMs), ...(signal ? [signal] : [])]);
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(mediaId)) return { ok: false, reason: 'fetch_failed' };

  const once = async (): Promise<Download> => {
    const metaUrl = guardUrl(`https://${graph}/${d.graphVersion}/${mediaId}`, [graph]);
    const meta = await f(metaUrl, { headers: auth, redirect: 'error', signal: timed() });
    if (!meta.ok) return { ok: false, reason: 'fetch_failed' };
    const m = (await meta.json()) as { url?: unknown; mime_type?: unknown; file_size?: unknown };
    if (typeof m.url !== 'string') return { ok: false, reason: 'fetch_failed' };
    if (Number(m.file_size) > maxBytes) return { ok: false, reason: 'too_large' };
    const url = guardUrl(m.url, hosts);
    const res = await f(url, { headers: auth, redirect: 'error', signal: timed() });
    if (res.status === 404 || res.status === 401 || res.status === 403) throw new Expired();
    if (!res.ok) return { ok: false, reason: 'fetch_failed' };
    return { ok: true, bytes: await readCapped(res, maxBytes), declaredMime: typeof m.mime_type === 'string' ? m.mime_type : undefined };
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await once();
    } catch (e) {
      if (e instanceof TooLarge) return { ok: false, reason: 'too_large' };
      if (e instanceof Expired && attempt === 0) continue; // the 5-minute url lapsed: ask for a fresh one once
      return { ok: false, reason: 'fetch_failed' };
    }
  }
  return { ok: false, reason: 'fetch_failed' };
}
