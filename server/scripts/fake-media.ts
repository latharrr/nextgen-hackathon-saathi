/** Fake WhatsApp media endpoints (graph metadata + lookaside download) for tests and the simulator. Never calls Meta. */
export const PNG_1PX = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
export const GIF_1PX = Uint8Array.from(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'));

/** A tiny Ogg page header carrying the granule position (seconds * 48 kHz), then the fake STT payload. */
export const fakeVoice = (text: string, lang = 'hi-IN', seconds = 5) => {
  const head = Buffer.alloc(27);
  head.write('OggS', 0, 'ascii');
  head.writeBigUInt64LE(BigInt(seconds * 48_000), 6);
  return Uint8Array.from(Buffer.concat([head, Buffer.from(`FAKEVOICE:${lang}:${text}`, 'utf8')]));
};

type Item = { bytes: Uint8Array; mime: string; fileSize?: number; urlHost?: string };
export class FakeMedia {
  items = new Map<string, Item>();
  calls: string[] = [];
  /** Statuses for the next downloads (step 2), in order: e.g. [404] makes the first url look expired. */
  downloadStatus: number[] = [];
  hang = false;
  add(id: string, item: Item) {
    this.items.set(id, item);
  }
  fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    this.calls.push(`${u.hostname}${u.pathname}`);
    if (this.hang) {
      return new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'TimeoutError')), { once: true }));
    }
    if (u.hostname === 'graph.facebook.com') {
      const id = u.pathname.split('/').pop()!;
      const it = this.items.get(id);
      if (!it) return new Response('{}', { status: 404 });
      const url = `https://${it.urlHost ?? 'lookaside.fbsbx.com'}/whatsapp_business/attachments/?mid=${id}`;
      return Response.json({ messaging_product: 'whatsapp', url, mime_type: it.mime, sha256: 'x', file_size: it.fileSize ?? it.bytes.length, id });
    }
    if (u.hostname === 'lookaside.fbsbx.com') {
      const st = this.downloadStatus.shift();
      if (st) return new Response('', { status: st });
      const it = this.items.get(u.searchParams.get('mid') ?? '');
      return it ? new Response(Buffer.from(it.bytes), { status: 200 }) : new Response('', { status: 404 });
    }
    throw new Error(`fake media: unexpected host ${u.hostname}`);
  }) as typeof fetch;
}
