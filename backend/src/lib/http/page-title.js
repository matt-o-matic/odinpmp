import { Resolver } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

import { Parser } from 'htmlparser2';

const MAX_BYTES = 128 * 1024;
const MAX_REDIRECTS = 3;
const special = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) special.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  special.addSubnet(address, prefix, 'ipv6');
}

function publicAddress({ address, family }) {
  if (!isIP(address) || family !== isIP(address)) return false;
  if (family === 4) return !special.check(address, 'ipv4');
  return globalV6.check(address, 'ipv6') && !special.check(address, 'ipv6');
}

function clean(text) {
  return text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
}

// Parse only the head. A title is plain text, even when it contains escaped markup.
export function pageTitle(html) {
  let title = '';
  let fallback = '';
  let inTitle = false;
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'body' || name === 'svg') parser.pause();
      if (name === 'title') inTitle = true;
      if (name === 'meta' && /^(og:title|twitter:title)$/i.test(attrs.property || attrs.name)) {
        fallback ||= clean(attrs.content || '');
      }
    },
    ontext(text) {
      if (inTitle) title += text;
    },
    onclosetag(name) {
      if (name === 'title') inTitle = false;
      if (name === 'head' || (name === 'title' && clean(title))) parser.pause();
    },
  });
  parser.end(html);
  return clean(title) || fallback || null;
}

// Only real meta tags in the first 1,024 bytes can declare the encoding.
function declaredCharset(bytes) {
  let charset;
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name !== 'meta') return;
      charset = attrs.charset?.trim();
      if (!charset && attrs['http-equiv']?.toLowerCase() === 'content-type') {
        charset = /\bcharset\s*=\s*["']?([\w.-]+)/i.exec(attrs.content)?.[1];
      }
      if (charset) parser.pause();
    },
  });
  parser.end(bytes.toString('latin1', 0, 1024));
  return charset;
}

async function readHead(response) {
  if (response.statusCode !== 200 || !/^text\/html(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    chunks.push(chunk.subarray(0, MAX_BYTES - size));
    size += chunk.length;
    if (size >= MAX_BYTES || /<\/(?:title|head)\s*>|<body\b/i.test(chunk.toString())) break;
  }
  const bytes = Buffer.concat(chunks);
  const charset = /;\s*charset\s*=\s*["']?([^;"'\s]+)/i.exec(response.headers['content-type'])?.[1]
    ?? declaredCharset(bytes);
  return pageTitle(new TextDecoder(charset || 'utf-8').decode(bytes));
}

// Give each page its own cancellable queries. A timed-out lookup must release its DNS
// work before another page can use the same slot.
async function lookup(host, { signal }) {
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const records = await Promise.all([4, 6].map(async (family) => {
      try {
        const addresses = family === 4 ? await resolver.resolve4(host) : await resolver.resolve6(host);
        return addresses.map((address) => ({ address, family }));
      } catch (error) {
        if (error.code === 'ENODATA') return [];
        throw error;
      }
    }));
    return records.flat();
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

function getPage(url, options) {
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    transport.get(url, options, resolve).on('error', reject);
  });
}

// Check all DNS answers at each hop. Pin the socket to one checked address while keeping
// the original hostname for the Host header and TLS. Never forward credentials or cookies.
export async function fetchPageTitle(url, { blockedHosts, get = getPage, resolve = lookup, timeoutMs = 4000 }) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  const timeout = new Promise((done) => {
    timer = setTimeout(() => { controller.abort(); done(null); }, timeoutMs);
  });
  async function visit(current, redirects) {
    const host = current.hostname.replace(/^\[|\]$|\.$/g, '');
    if (!['http:', 'https:'].includes(current.protocol) || current.port || current.username || current.password
      || blockedHosts.has(host) || (!host.includes('.') && !isIP(host)) || /\.(?:local|localhost|internal|home\.arpa)$/i.test(host)
      || /(?:^|\/)(?:unsubscribe|opt-?out|verify|confirm|invite|accept|activate|reset[-_]?password|magic[-_]?link|sign[-_]?in|logout)(?:\/|$)/i.test(decodeURIComponent(current.pathname))
      || [...current.searchParams.keys()].some((key) => /(?:token|password|api[_-]?key|signature|^sig$|^code$|^key$|^auth$|^secret$|^otp$)/i.test(key))) return null;
    const records = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host, { signal });
    if (signal.aborted || !records.length || !records.every(publicAddress)) return null;
    const { address, family } = records.find((record) => record.family === 4) ?? records[0];
    const response = await get(current, {
      agent: false,
      family,
      headers: { Accept: 'text/html', 'Accept-Encoding': 'identity', 'User-Agent': 'Odin-Link-Title/1.0' },
      lookup: (_name, _options, done) => done(null, address, family),
      signal,
    });
    try {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location && redirects < MAX_REDIRECTS) {
        const next = new URL(response.headers.location, current);
        if (current.protocol === 'https:' && next.protocol !== 'https:') return null;
        return visit(next, redirects + 1);
      }
      return await readHead(response);
    } finally {
      response.destroy();
    }
  }
  try {
    return await Promise.race([visit(url, 0), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
