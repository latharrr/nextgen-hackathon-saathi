/** Prefilled viewform link for the hand-over: the student opens it, checks it and presses Submit themselves. */
import type { Answer } from './fill.js';
import { viewformUrl } from './scan.js';

export const PREFILL_URL_MAX = 2000;

function linkFor(base: string, publicId: string, answers: Answer[], emailAddress: string | null): string {
  const p = new URLSearchParams({ usp: 'pp_url' });
  for (const a of answers) {
    const k = `entry.${a.entryId}`;
    const values = Array.isArray(a.value) ? a.value : [a.value];
    if (a.other) {
      for (const v of a.type === 'checkbox' ? values.slice(0, -1) : []) p.append(k, v);
      p.append(k, '__other_option__');
      p.append(`${k}.other_option_response`, values[values.length - 1]!);
    } else for (const v of values) p.append(k, v); // dates YYYY-MM-DD and times HH:MM prefill as is
  }
  if (emailAddress) p.append('emailAddress', emailAddress);
  return `${viewformUrl(base, publicId)}?${p.toString()}`;
}

/** Caps the link at PREFILL_URL_MAX: drops the longest paragraph answers first, then the longest others, and names them. */
export function prefillLink(base: string, publicId: string, answers: Answer[], emailAddress: string | null): { url: string; leftOut: string[] } {
  const kept = [...answers];
  const leftOut: string[] = [];
  const size = (a: Answer) => String(a.value).length;
  for (let url = linkFor(base, publicId, kept, emailAddress); url.length > PREFILL_URL_MAX; url = linkFor(base, publicId, kept, emailAddress)) {
    const pool = kept.some((a) => a.type === 'paragraph') ? kept.filter((a) => a.type === 'paragraph') : kept;
    if (!pool.length) break;
    const longest = pool.reduce((x, y) => (size(y) > size(x) ? y : x));
    kept.splice(kept.indexOf(longest), 1);
    leftOut.push(longest.title);
  }
  return { url: linkFor(base, publicId, kept, emailAddress), leftOut };
}
