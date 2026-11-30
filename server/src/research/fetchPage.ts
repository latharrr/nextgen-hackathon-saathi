/**
 * Guarded page fetch for research. node:http/https with a custom DNS lookup, so the address actually connected
 * to is checked (no DNS rebinding), on every redirect hop. No new dependencies.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';

export type Resolved = { address: string; family: number };
export type Resolver = (host: string) => Promise<Resolved[]>;
export type FetchCfg = { timeoutMs: number; maxBytes: number; maxRedirects: number; maxChars: number };
export type FetchDeps = FetchCfg & {
  resolve?: Resolver;
  /** Tests and the offline simulator only (fake pages on 127.0.0.1). Production never sets it. */
  isBlocked?: (ip: string) => boolean;
  /** Every hop's hostname must be one of these (forms: docs.google.com only). A redirect elsewhere throws HostRefused. */
  allowHosts?: string[];
  /** Also return the raw HTML (forms scanning reads the page's embedded data, not its text). */
  keepHtml?: boolean;
};
export type Page = { url: string; finalUrl: string; title: string; text: string; truncated: boolean; fetchedAt: string; html?: string };
export class FetchRefused extends Error {}
export class HostRefused extends FetchRefused {
  constructor(readonly host: string) {
    super(`host ${host} not allowed`);
  }
}

// ---------------------------------------------------------------- address rules

const v4ToInt = (ip: string) => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0);
const V4_BLOCKS: [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
function v4Blocked(ip: string): boolean {
  const n = v4ToInt(ip);
  return V4_BLOCKS.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(v4ToInt(base) / 2 ** (32 - bits)));
}

/** Expands an IPv6 address to 8 hextets (handles :: and an embedded dotted IPv4 tail). */
function v6Hextets(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    const n = v4ToInt(tail[1]!);
    s = `${s.slice(0, -tail[1]!.length)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, rest] = s.split('::');
  const a = head ? head.split(':') : [];
  const b = rest !== undefined ? (rest ? rest.split(':') : []) : [];
  const fill = rest !== undefined ? 8 - a.length - b.length : 0;
  const all = [...a, ...Array(Math.max(0, fill)).fill('0'), ...b];
  if (all.length !== 8 || all.some((h) => !/^[0-9a-f]{1,4}$/.test(h))) return null;
  return all.map((h) => parseInt(h, 16));
}

export function isBlockedIp(ip: string): boolean {
  const kind = isIP(ip.replace(/^\[|\]$/g, ''));
  if (kind === 4) return v4Blocked(ip);
  if (kind !== 6) return true; // not an address: refuse
  const h = v6Hextets(ip);
  if (!h) return true;
  const zeroTo = (n: number) => h.slice(0, n).every((x) => x === 0);
  if (zeroTo(8)) return true; // ::
  if (zeroTo(7) && h[7] === 1) return true; // ::1
  const embedded = `${h[6]! >> 8}.${h[6]! & 255}.${h[7]! >> 8}.${h[7]! & 255}`;
  if (zeroTo(5) && h[5] === 0xffff) return v4Blocked(embedded); // ::ffff:a.b.c.d (IPv4-mapped)
  if (zeroTo(6)) return true; // ::a.b.c.d (deprecated IPv4-compatible)
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return v4Blocked(embedded); // 64:ff9b::/96 NAT64
  if ((h[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((h[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0]! & 0xff00) === 0xff00) return true; // multicast
  if (h[0] === 0x2001 && h[1] === 0xdb8) return true; // documentation
  return false;
}

/** Rules 1 and 2: scheme, userinfo, hostname shape and literal addresses (the URL parser already turned 2130706433, 0x7f.1 and 127.1 into 127.0.0.1). */
export function checkUrl(raw: string, blocked: (ip: string) => boolean = isBlockedIp): URL {
  if (/^\s*\/\//.test(raw)) throw new FetchRefused('protocol-relative URL');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new FetchRefused('not a URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new FetchRefused(`scheme ${u.protocol} not allowed`);
  if (u.username || u.password) throw new FetchRefused('userinfo not allowed');
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new FetchRefused('no host');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new FetchRefused('local name');
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare) && blocked(bare)) throw new FetchRefused('private or reserved address');
  if (!isIP(bare) && /^[\d.]+$/.test(bare)) throw new FetchRefused('numeric host'); // anything the parser did not normalise
  return u;
}

/** Rule 2a: resolve, refuse if ANY address is blocked, hand only vetted addresses to the socket. */
export function vettedLookup(resolve: Resolver, blocked: (ip: string) => boolean): LookupFunction {
  return ((hostname: string, options: { all?: boolean }, cb: (err: Error | null, address?: unknown, family?: number) => void) => {
    resolve(hostname).then(
      (addrs) => {
        if (!addrs.length) return cb(new FetchRefused('no address'));
        const bad = addrs.find((a) => blocked(a.address));
        if (bad) return cb(new FetchRefused('resolves to a private or reserved address'));
        if (options?.all) cb(null, addrs);
        else cb(null, addrs[0]!.address, addrs[0]!.family);
      },
      (e: Error) => cb(e),
    );
  }) as unknown as LookupFunction;
}

const systemResolve: Resolver = async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family }));

// ---------------------------------------------------------------- fetch

function once(u: URL, lookup: LookupFunction, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
      u,
      { method: 'GET', lookup, signal, headers: { 'user-agent': 'Mozilla/5.0 (compatible; SaathiResearch/1.0)', accept: 'text/html,text/plain;q=0.9', 'accept-encoding': 'identity' } },
      resolve,
    );
    req.on('error', reject);
    req.end();
  });
}

async function readCapped(res: IncomingMessage, maxBytes: number): Promise<{ body: Buffer; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of res) {
    const b = c as Buffer;
    if (size + b.length > maxBytes) {
      chunks.push(b.subarray(0, maxBytes - size));
      res.destroy(); // stop reading: the rest is never downloaded
      return { body: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(b);
    size += b.length;
  }
  return { body: Buffer.concat(chunks), truncated: false };
}

export async function fetchPage(rawUrl: string, d: FetchDeps, outer?: AbortSignal): Promise<Page> {
  const blocked = d.isBlocked ?? isBlockedIp;
  const lookup = vettedLookup(d.resolve ?? systemResolve, blocked);
  const signal = AbortSignal.any([AbortSignal.timeout(d.timeoutMs), ...(outer ? [outer] : [])]); // one deadline for every hop
  const allowed = (url: URL) => {
    if (d.allowHosts && !d.allowHosts.includes(url.hostname.toLowerCase())) throw new HostRefused(url.hostname.toLowerCase());
    return url;
  };
  let u = allowed(checkUrl(rawUrl, blocked));
  for (let hop = 0; ; hop++) {
    let res: IncomingMessage;
    try {
      res = await once(u, lookup, signal);
    } catch (e) {
      if (e instanceof FetchRefused) throw e;
      if (signal.aborted) throw new FetchRefused('timeout');
      throw new FetchRefused(`network error: ${(e as Error).message.slice(0, 80)}`);
    }
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      if (hop >= d.maxRedirects) throw new FetchRefused('too many redirects');
      u = allowed(checkUrl(new URL(res.headers.location, u).toString(), blocked));
      continue;
    }
    if (status < 200 || status >= 300) {
      res.resume();
      throw new FetchRefused(`HTTP ${status}`);
    }
    const type = String(res.headers['content-type'] ?? '').toLowerCase();
    const isHtml = type.startsWith('text/html');
    if (!isHtml && !type.startsWith('text/plain')) {
      res.destroy();
      throw new FetchRefused(`content type ${type.split(';')[0] || 'unknown'} not allowed`);
    }
    let read: { body: Buffer; truncated: boolean };
    try {
      read = await readCapped(res, d.maxBytes);
    } catch {
      throw new FetchRefused(signal.aborted ? 'timeout' : 'read error');
    }
    const raw = read.body.toString('utf8');
    const { title, text } = isHtml ? htmlToText(raw) : { title: '', text: raw };
    const capped = text.length > d.maxChars;
    return {
      url: rawUrl, finalUrl: u.toString(), title: title.slice(0, 200),
      text: capped ? `${text.slice(0, d.maxChars)}\n… (cut at ${d.maxChars} characters)` : text,
      truncated: capped || read.truncated, fetchedAt: new Date().toISOString(), ...(d.keepHtml ? { html: raw } : {}),
    };
  }
}

// ---------------------------------------------------------------- HTML to text (hand-written, conservative)

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', rupee: '₹' };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+|#39);/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (k.startsWith('#x') || (k.startsWith('#') && k !== '#39')) {
      const n = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
    }
    return NAMED[k] ?? m;
  });
}

const BLOCK = /<\/?(?:p|div|br|li|ul|ol|h[1-6]|tr|table|section|article|header|footer|main|nav|aside|blockquote|pre|dd|dt|dl|hr|form)\b[^>]*>/gi;
export function htmlToText(html: string): { title: string; text: string } {
  let s = html.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');
  const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(s)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  s = s.replace(/<(script|style|noscript|svg|iframe|template|head|object|canvas)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
  s = s.replace(BLOCK, '\n').replace(/<[^>]*>/g, ' ');
  s = decodeEntities(s)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text: s };
}
