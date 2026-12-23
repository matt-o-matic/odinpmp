import assert from 'node:assert/strict';
import { Resolver } from 'node:dns/promises';
import http from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';

import { fetchPageTitle, pageTitle } from '../src/lib/http/page-title.js';
import { createLinkTitleResolver } from '../src/modules/chat/link-titles.js';

const blockedHosts = new Set(['app.example']);
const publicRecord = { address: '93.184.216.34', family: 4 };
const resolve = async () => [publicRecord];
const visitor = { reader: 'member:one', tenantId: 'one' };
function response(text, { headers = { 'content-type': 'text/html' }, statusCode = 200 } = {}) {
  return Object.assign(Readable.from([Buffer.from(text)]), { headers, statusCode });
}

test('titles use HTML character references and prefer the page title to a social title', () => {
  assert.equal(pageTitle('<head><meta property="og:title" content="Card"><title> One &amp;\n two &lt;test&gt; </title></head>'), 'One & two <test>');
  assert.equal(pageTitle('<meta content="Site &amp; Co." property="og:title"><title>  </title>'), 'Site & Co.');
  assert.equal(pageTitle('<html><head></head><body><svg><title>Icon</title></svg></body>'), null);
  assert.equal(pageTitle('<title>' + 'x'.repeat(500) + '</title>').length, 240);
});

test('a real HTTP page returns a title through a relative redirect without reader credentials', async (t) => {
  // Only the last network hop is local. Verify the pinned address before routing the test
  // request to a disposable HTTP server instead of contacting an outside site.
  const visits = [];
  const server = http.createServer((request, reply) => {
    visits.push(request.url);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.referer, undefined);
    if (request.url === '/start') return reply.writeHead(302, { Location: '/guide' }).end();
    reply.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    reply.write('<head><ti');
    reply.end('tle>Design &amp; delivery</title></head>');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const original = http.get;
  t.mock.method(http, 'get', (url, options, done) => {
    assert.equal(url.hostname, 'docs.example');
    assert.equal(options.agent, false);
    options.lookup(url.hostname, {}, (error, address, family) => {
      assert.ifError(error);
      assert.deepEqual({ address, family }, publicRecord);
    });
    return original(new URL(url.pathname, 'http://127.0.0.1:' + server.address().port), options, done);
  });
  const title = await fetchPageTitle(new URL('http://docs.example/start'), { blockedHosts, resolve });
  assert.equal(title, 'Design & delivery');
  assert.deepEqual(visits, ['/start', '/guide']);
});

test('a public IPv6 literal needs no DNS lookup and keeps its host', async () => {
  const url = new URL('https://[2606:4700::1234]/');
  const title = await fetchPageTitle(url, {
    blockedHosts,
    resolve: assert.fail,
    get: async (target, options) => {
      assert.equal(target.href, url.href);
      assert.equal(options.family, 6);
      return response('<title>Network guide</title>');
    },
  });
  assert.equal(title, 'Network guide');
});

test('only public HTTP pages on standard ports qualify, including every redirect and DNS answer', async () => {
  const visits = [];
  const get = async (url) => {
    visits.push(url.href);
    return response('', { headers: { location: 'https://private.example/next' }, statusCode: 302 });
  };
  const options = {
    blockedHosts, get,
    resolve: async (host) => host === 'private.example' ? [publicRecord, { address: '10.20.30.40', family: 4 }] : [publicRecord],
  };
  for (const url of [
    'http://127.0.0.1', 'http://169.254.169.254', 'http://[::1]', 'http://[::ffff:127.0.0.1]',
    'http://[fd00::1]', 'https://app.example/path', 'https://app.example./path', 'http://localhost/',
    'https://docs.example:8888/', 'https://user:secret@docs.example/', 'https://docs.example/?token=private',
    'https://docs.example/unsubscribe/random', 'https://docs.example/%76erify/action', 'https://docs.example/?authToken=private',
    'file:///readme', 'https://private.example/', 'https://docs.example/redirect',
  ]) assert.equal(await fetchPageTitle(new URL(url), options), null);
  assert.deepEqual(visits, ['https://docs.example/redirect']);
});

test('only active charset declarations determine the title encoding', async () => {
  const read = (html) => fetchPageTitle(new URL('https://docs.example/'), { blockedHosts, resolve, get: async () => response(html) });
  const title = '<meta charset="utf-8"><title>Café</title>';
  assert.equal(await read('<!-- <meta charset=windows-1252> -->' + title), 'Café');
  assert.equal(await read('<script>const old = "<meta charset=windows-1252>"</script>' + title), 'Café');
  assert.equal(await read(Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=windows-1252"><title>Café</title>', 'latin1')), 'Café');
});

test('timeouts, non-HTML and oversized heads leave an address alone', async () => {
  const read = (get, overrides) => fetchPageTitle(new URL('https://docs.example/'), { blockedHosts, get, resolve, ...overrides });
  assert.equal(await read(async () => response(Buffer.from('<meta charset="windows-1252"><title>Café</title>', 'latin1'))), 'Café');
  assert.equal(await read(async () => response(Buffer.from('<title>Café</title>', 'latin1'), {
    headers: { 'content-type': 'text/html; charset="windows-1252"' },
  })), 'Café');
  assert.equal(await read(async () => response('<title>Oops</title>', { statusCode: 404 })), null);
  assert.equal(await read(async () => response('<title>Not HTML</title>', { headers: { 'content-type': 'text/plain' } })), null);
  assert.equal(await read(async () => response(' '.repeat(128 * 1024) + '<title>Late</title>')), null);
  assert.equal(await read(null, { resolve: () => new Promise(() => {}), timeoutMs: 20 }), null);
});

test('the resolver shares public lookups within a workspace and isolates failures and unrelated file parameters', async () => {
  const visits = [];
  const titles = createLinkTitleResolver({
    frontendAppUrl: 'https://app.example/app',
    fetchPageTitle: async (url) => {
      visits.push(url.href);
      if (url.pathname === '/failed') throw new Error('Unavailable');
      return 'Web page';
    },
  });
  const urls = ['https://site.example/?file=123', 'https://site.example/?file=123#second', 'https://site.example/failed', 'invalid'];
  const viewer = { ...visitor, readFile: () => assert.fail('Unexpected file lookup') };
  for (let run = 0; run < 2; run++) {
    assert.deepEqual((await titles({ urls, web: true }, viewer)).titles, ['Web page', 'Web page', null, null]);
  }
  assert.deepEqual(visits, [urls[0], urls[2]]);
  await assert.rejects(titles({ urls: Array(9).fill(urls[0]) }, viewer));
});

test('a page timeout cancels its IPv4 and IPv6 queries', async (t) => {
  const pending = new Set();
  const slow = () => new Promise((done) => pending.add(done));
  t.mock.method(Resolver.prototype, 'resolve4', slow);
  t.mock.method(Resolver.prototype, 'resolve6', slow);
  let cancelled = 0;
  t.mock.method(Resolver.prototype, 'cancel', () => {
    cancelled += pending.size;
    for (const done of pending) done([]);
    pending.clear();
  });
  assert.equal(await fetchPageTitle(new URL('https://docs.example/'), { blockedHosts, timeoutMs: 20 }), null);
  assert.equal(cancelled, 2);
});

test('a full web allowance and a long conversation leave file actions available', async () => {
  const lookup = createLinkTitleResolver({ fetchPageTitle: async () => 'Title' });
  const reader = { ...visitor, readFile: async (id) => ({ id, fileName: id + '.docx', version: 1 }) };
  const web = Array.from({ length: 8 }, (_, i) => 'https://site.example/' + i);
  for (let i = 0; i < 6; i++) await lookup({ urls: web, web: true }, reader);
  assert.deepEqual((await lookup({ urls: [web[0]], web: true }, reader)).titles, [null]);
  for (let i = 0; i < 8; i++) {
    const ids = Array.from({ length: 8 }, (_, j) => String(i * 8 + j));
    const urls = ids.map((id) => 'http://localhost:5173/api/files/' + id + '/content');
    assert.deepEqual((await lookup({ urls }, reader)).files.map((file) => file.id), ids);
  }
});

test('one workspace cannot occupy all page lookup slots', async () => {
  const { promise, resolve: finish } = Promise.withResolvers();
  const lookup = createLinkTitleResolver({ fetchPageTitle: () => promise });
  const urls = Array.from({ length: 8 }, (_, index) => `https://site.example/${index}`);
  const first = lookup({ urls, web: true }, visitor);
  const second = lookup({ urls: ['https://site.example/other'], web: true }, visitor);
  const other = lookup({ urls, web: true }, { ...visitor, tenantId: 'two' });
  finish('Title');
  assert.deepEqual((await first).titles, Array(8).fill('Title'));
  assert.deepEqual((await second).titles, [null]);
  assert.deepEqual((await other).titles, Array(8).fill('Title'));
});
