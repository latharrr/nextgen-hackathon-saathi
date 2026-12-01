/**
 * Code backstop for the voice rules, applied only to text the model wrote: never to approval cards, fixed tool lines,
 * voice transcripts or inbox text the student asked to see.
 */
const OPENER = /^\s*(?:sure|certainly|absolutely|great question)\s*[!.,:]+\s*/i;

export function toneFilter(text: string): string {
  let t = text.replace(OPENER, '');
  if (t !== text && t) t = t.charAt(0).toUpperCase() + t.slice(1);
  // "a — b" reads as a pause: a comma; a dash ending a line or before a capital starts a new sentence
  t = t.replace(/\s*—\s*(?=$|\n)/g, '.').replace(/\s*—\s*(?=[A-Z])/g, '. ').replace(/\s*—\s*/g, ', ');
  return t;
}
