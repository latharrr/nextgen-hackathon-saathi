/** Real type from magic bytes. A declared mime is never trusted on its own. */
export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp';
export type Sniffed = ImageType | 'image/gif' | 'audio/ogg' | 'unknown';

const ascii = (b: Uint8Array, at: number, s: string) => [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

export function sniff(b: Uint8Array): Sniffed {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x)) return 'image/png';
  if (b.length >= 12 && ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return 'image/webp';
  if (b.length >= 6 && (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a'))) return 'image/gif';
  if (b.length >= 4 && ascii(b, 0, 'OggS')) return 'audio/ogg';
  return 'unknown';
}

/** WebP with an animation chunk (WhatsApp stickers are animated WebP): VP8X flag bit 1 or an ANIM chunk. */
export const isAnimatedWebp = (b: Uint8Array) => (ascii(b, 12, 'VP8X') && ((b[20] ?? 0) & 0x02) !== 0) || indexOfAscii(b, 'ANIM') >= 0;
function indexOfAscii(b: Uint8Array, s: string) {
  for (let i = 12; i + s.length <= Math.min(b.length, 4096); i++) if (ascii(b, i, s)) return i;
  return -1;
}

/** Declared mime (may carry "; codecs=...") agrees with the bytes. */
export const sameType = (declared: string | undefined, real: Sniffed) => !!declared && declared.split(';')[0]!.trim().toLowerCase() === real;
