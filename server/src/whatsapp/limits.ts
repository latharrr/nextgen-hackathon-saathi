const SHORTENED = '... (shortened)';

/** Split a reply into WhatsApp-sized chunks: paragraph, then line, then word boundaries; max 4 chunks. */
export function splitForWhatsApp(text: string, size = 3800, maxChunks = 4): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > size) {
    const window = rest.slice(0, size + 1);
    let cut = window.lastIndexOf('\n\n');
    if (cut < size / 2) cut = window.lastIndexOf('\n');
    if (cut < size / 2) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = size; // one giant word: hard split
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  if (chunks.length > maxChunks) {
    const kept = chunks.slice(0, maxChunks);
    const last = kept[maxChunks - 1]!;
    kept[maxChunks - 1] = `${last.slice(0, size - SHORTENED.length - 1)}\n${SHORTENED}`;
    return kept;
  }
  return chunks;
}
