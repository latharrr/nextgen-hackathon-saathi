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

const URL_RE = /https?:\/\/[^\s<>"'`]+/;
export const MAX_PARTS = 20;

/**
 * WhatsApp previews only the first link in a message. Each part carries at most one link, alone on its last line;
 * text before a link stays with it, text after it starts the next part. Order is kept.
 */
export function splitLinks(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  for (let m = URL_RE.exec(rest); m; m = URL_RE.exec(rest)) {
    const url = m[0]; // never trimmed: a prefilled form link can end in an answer's own full stop
    const before = rest.slice(0, m.index).replace(/[ \t]+$/, '').replace(/\n+$/, '');
    parts.push(before.trim() ? `${before}\n${url}` : url);
    rest = rest.slice(m.index + url.length).replace(/^[ \t]*\n?/, '').trim();
  }
  if (rest.trim()) parts.push(rest.trim());
  return parts.length ? parts : [text];
}

/** Put between parts of a fixed reply that must arrive as separate messages (the inbox list: one email per message). */
export const MSG_BREAK = '\u001e';
/** A text reply as the messages to send: explicit breaks, size chunks, then one link per message. Never used for cards. */
export const messageParts = (text: string) =>
  text.split(MSG_BREAK).map((t) => t.trim()).filter(Boolean).flatMap((t) => splitForWhatsApp(t).flatMap(splitLinks)).slice(0, MAX_PARTS);
export const hasLink = (text: string) => URL_RE.test(text);
