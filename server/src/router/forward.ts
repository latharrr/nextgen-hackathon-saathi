/** Passes Meta's webhook, byte for byte with its original signature header, to an agent that runs as its own service on this server. */
export type ForwardFn = (raw: Buffer, signature: string | undefined) => Promise<boolean>;

export function makeForward(url: string, timeoutMs = 8000, fetchFn: typeof fetch = fetch): ForwardFn {
  return async (raw, signature) => {
    try {
      const r = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(signature ? { 'x-hub-signature-256': signature } : {}) }, body: new Uint8Array(raw), signal: AbortSignal.timeout(timeoutMs) });
      return r.ok;
    } catch {
      return false;
    }
  };
}
