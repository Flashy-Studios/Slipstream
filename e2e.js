// Run: node e2e.js   (spins up a mock upstream and the proxy on 127.0.0.1; needs no network)
'use strict';
const http = require('http'), zlib = require('zlib'), crypto = require('crypto');
const S = require('./core.js');
const { createProxy, isPrivate, LRU } = require('./server.js');
let WSS = null; try { WSS = require('/opt/npm-tools/node_modules/ws').WebSocketServer; } catch (e) { /* ws test skipped */ }

let fails = 0, passes = 0;
const ok = (c, m) => { if (c) passes++; else { fails++; console.log('  FAIL:', m); } };
const eq = (a, b, m) => ok(a === b, m + '\n    got:      ' + JSON.stringify(a) + '\n    expected: ' + JSON.stringify(b));

/* ---------- mock upstream ---------- */
const hits = {}, seen = {};
const IMG = crypto.randomBytes(300 * 1024);
const WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const JS = 'var u = window.location.href; if (location.hash) {} var s = "location.href";';
const PAGE = '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><title>t</title>' +
  '<link rel="stylesheet" href="https://cdn.example/style.css"></head>' +
  '<body><a href="/x?y=1">x</a><a href="https://other.com/p">o</a><form action="/go"></form><script>var a = location.href;</script>' +
  '<script src="/app.js"></script><img src="/img"><img src="https://cdn.example/picture.png" style="background:url(https://cdn.example/bg.png)">' +
  '<img srcset="https://cdn.example/one.png 1x, /two.png 2x"></body></html>';
const upstream = http.createServer((req, res) => {
  const p = req.url.split('?')[0]; hits[p] = (hits[p] || 0) + 1;
  const bodyChunks = []; req.on('data', c => bodyChunks.push(c));
  req.on('end', () => {
    const js = (cc, extra) => { const h = { 'content-type': 'application/javascript', 'cache-control': cc, ...extra }; if (h.etag && req.headers['if-none-match'] === h.etag) { res.writeHead(304, { 'cache-control': cc, etag: h.etag }); return res.end(); } res.writeHead(200, h); res.end(JS); };
    switch (p) {
      case '/page': res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', 'content-security-policy': "default-src 'none'", 'x-frame-options': 'DENY', 'set-cookie': ['sid=abc; Path=/; HttpOnly', 't=1; Expires=Wed, 21 Oct 2037 07:28:00 GMT'], etag: '"pg"' }); return res.end(zlib.gzipSync(PAGE));
      case '/echo': res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ h: req.headers, m: req.method, u: req.url, b: Buffer.concat(bodyChunks).toString() }));
      case '/style.css': res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); return res.end('@font-face{src:url(https://cdn.example/font.woff2)} @import "https://cdn.example/extra.css";');
      case '/tiny.wasm': res.writeHead(200, { 'content-type': 'application/wasm', 'content-length': WASM.length }); return res.end(WASM);
      case '/app.js': return js('max-age=60', { etag: '"v1"' });
      case '/vary-origin.js': return js('max-age=60', { etag: '"vo1"', vary: 'Origin' });
      case '/stale.js': return js('max-age=0', { etag: '"s1"' });
      case '/c1.js': return js('max-age=60', { etag: '"c1"' });
      case '/c2.js': return js('public, max-age=60', { etag: '"c2"' });
      case '/priv.js': return js('private, max-age=60', { etag: '"pv"' });
      case '/nocache.js': res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(JS);
      case '/big.js': res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(JS + ' /*' + 'x'.repeat(5000) + '*/');
      case '/redir': res.writeHead(302, { location: '/next' }); return res.end();
      case '/redir2': res.writeHead(301, { location: 'https://other.com/x' }); return res.end();
      case '/img': {
        if (req.headers['if-none-match'] === 'W/"i1"') { res.writeHead(304, { etag: 'W/"i1"' }); return res.end(); }
        if (req.headers.range) { res.writeHead(206, { 'content-type': 'image/png', 'content-range': 'bytes 0-99/' + IMG.length, 'content-length': 100 }); return res.end(IMG.subarray(0, 100)); }
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': IMG.length, etag: 'W/"i1"' }); return res.end(IMG);
      }
      case '/slow': res.writeHead(200, { 'content-type': 'text/html' }); res.write('<html><body>part-one '); return setTimeout(() => res.end('part-two <a href="/z">z</a></body></html>'), 300);
      case '/utf8.html': res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(Buffer.from('<html><head><meta charset=utf-8></head><body>héllo ✓ <a href="/x">k</a></body></html>', 'utf8'));
      case '/nobody': res.writeHead(204); return res.end();
      case '/bigpage': { res.writeHead(200, { 'content-type': 'text/html' }); const row = '<div class="row"><a href="/item/1?x=2">item</a> <img src="/i.png"> text text text text text text <script>var a=b.location;</script></div>\n'; const blk = row.repeat(450); res.write('<html><head><meta charset=utf-8></head><body>'); for (let i = 0; i < 89; i++) res.write(blk); return res.end('</body></html>'); }   // ~64 KB writes, like a real server
      case '/hang': return; // never answers
      default: res.writeHead(404); return res.end('nf');
    }
  });
});
let wss = null;
if (WSS) { wss = new WSS({ server: upstream }); wss.on('connection', (ws, rq) => { ws.send(JSON.stringify({ cookie: rq.headers.cookie, origin: rq.headers.origin, url: rq.url })); ws.on('message', m => ws.send('echo:' + m)); }); }

function rq(port, p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((done, bad) => {
    const t0 = Date.now();
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers, agent: false }, res => {
      const chunks = [], times = [];
      res.on('data', c => { chunks.push(c); times.push(Date.now() - t0); });
      res.on('end', () => {
        const raw = Buffer.concat(chunks); let b = raw; const ce = res.headers['content-encoding'];
        try { if (ce === 'br') b = zlib.brotliDecompressSync(raw); else if (ce === 'gzip') b = zlib.gunzipSync(raw); } catch (e) { /* leave raw */ }
        done({ status: res.statusCode, headers: res.headers, raw, body: b, text: b.toString('latin1'), times, ms: Date.now() - t0 });
      });
    });
    r.on('error', bad); if (body) r.write(body); r.end();
  });
}

(async () => {
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const UP = upstream.address().port, site = '/~http:127.0.0.1:' + UP;
  const proxy = createProxy({ allowPrivate: true, timeout: 5000 }); await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const PX = proxy.address().port, SL = { 'x-sl': '1' };
  const jsOut = 'var u = window.__sl.href; if (__ssW(location).hash) {} var s = "location.href";';

  console.log('static + bootstrap');
  { const r = await rq(PX, '/'); eq(r.status, 200, 'root serves Slipstream new tab'); ok(r.text.includes('data-slipstream-home="true"'), 'new tab app entry served'); }
  { const r = await rq(PX, '/sl/browser'); eq(r.status, 200, 'service-worker-safe new tab route'); }
  { const r = await rq(PX, '/sl/settings'); eq(r.status, 200, 'settings page route'); ok(r.text.includes('Search engine') && r.text.includes('Proxy engine'), 'settings page includes search and proxy controls'); ok(r.text.includes('DuckDuckGo is the default') && r.text.includes('Add a search engine'), 'settings page documents DuckDuckGo default and custom provider form'); }
  { const r = await rq(PX, '/settings'); eq(r.status, 200, 'direct settings page alias'); }
  { const r = await rq(PX, '/sl/settings.js'); eq(r.status, 200, 'settings script route'); ok(r.text.includes('validSearchTemplate') && r.text.includes('searchConfigured'), 'settings script validates custom providers and persists search selection'); ok(r.text.includes('window.parent !== window') && r.text.includes('sl:settings-close'), 'settings returns to the active shell without leaving the homepage'); }
  { const r = await rq(PX, '/sl/settings.css'); eq(r.status, 200, 'settings stylesheet route'); ok(r.text.includes('.settings-layout') && r.text.includes('@media'), 'settings stylesheet includes responsive settings layout'); }
  { const r = await rq(PX, '/sl/browser-ui.js'); eq(r.status, 200, 'browser UI script served'); ok(r.text.includes('Slipstream') && r.text.includes('renderInspector'), 'browser UI contains Slipstream shell and inspector'); ok(r.text.includes('id="viewer"') && r.text.includes('function openProxyURL'), 'search and site navigation use an in-page viewer'); ok(r.text.includes("openLocalPage('/sl/settings'") && r.text.includes('SEARCH_TEMPLATES'), 'settings and searches stay in the single-page shell'); ok(!r.text.includes('location.assign(proxyPath(url))') && !r.text.includes("location.assign('/sl/settings')"), 'search/settings do not navigate the top-level page'); ok(r.text.includes('__slBrowserStorage') && r.text.includes('function activateTab') && r.text.includes('function closeTab'), 'browser UI uses shared profile storage and tab lifecycle handlers'); }
  { const r = await rq(PX, '/sl/' + proxy.slBundleName, { headers: { 'accept-encoding': 'br' } });
    eq(r.status, 200, 'bundle served'); ok(/immutable/.test(r.headers['cache-control']), 'bundle immutable'); eq(r.headers['content-encoding'], 'br', 'bundle precompressed br'); ok(r.text.includes('makeLocation'), 'bundle contains core'); }
  { const r = await rq(PX, '/sl/sw.js'); eq(r.status, 200, 'service worker served'); ok(r.text.includes("importScripts('/sl/core.js')"), 'service worker imports shared core'); }
  { const r = await rq(PX, '/sl/core.js'); eq(r.status, 200, 'shared core served'); ok(r.text.includes('function decode'), 'core source available to service worker'); }
  { const r = await rq(PX, '/sl/' + proxy.slBundleName); ok(r.text.includes('SlipstreamClient'), 'page runtime included in bundle'); ok(r.text.includes('__slBrowserStorage'), 'page bundle includes the browser-owned shared storage bridge'); }
  { const r = await rq(PX, site + '/page', { headers: { 'sec-fetch-dest': 'document', accept: 'text/html' } }); ok(r.text.includes('serviceWorker.register'), 'navigation without SW gets bootstrap page'); eq(hits['/page'], undefined, 'bootstrap does not touch upstream'); }

  console.log('html');
  { const r = await rq(PX, site + '/page', { headers: { ...SL, 'accept-encoding': 'br, gzip' } });
    eq(r.status, 200, 'status'); eq(r.headers['content-encoding'], 'br', 'recompressed with br'); ok(!r.headers['content-length'], 'no stale content-length');
    ok(r.text.includes('<script src="/sl/' + proxy.slBundleName + '"></script>'), 'client bundle injected');
    ok(!r.text.includes('/sl/browser-ui.js'), 'full Slipstream UI is not reinjected into proxied documents');
    ok(r.text.includes('<a href="' + site + '/x?y=1">'), 'root-relative link'); ok(r.text.includes('<a href="/~https:other.com/p">'), 'absolute link');
    ok(r.text.includes('<form action="' + site + '/go">'), 'form'); ok(r.text.includes('var a = __ssW(location).href;'), 'inline script');
    ok(r.text.includes('<link rel="stylesheet" href="/~https:cdn.example/style.css">'), 'external stylesheet URL is proxified');
    ok(r.text.includes('<script src="' + site + '/app.js">') && r.text.includes('<img src="' + site + '/img">'), 'root-relative script and image URLs are proxified');
    ok(r.text.includes('<img src="/~https:cdn.example/picture.png"'), 'external image URL is proxified');
    ok(r.text.includes('url(/~https:cdn.example/bg.png)'), 'inline CSS url() is proxified');
    ok(r.text.includes('srcset="/~https:cdn.example/one.png 1x,/~http:127.0.0.1:' + UP + '/two.png 2x"'), 'srcset candidates are proxified');
    ok(!/content-security-policy/i.test(r.text), 'CSP meta stripped'); ok(!r.headers['content-security-policy'] && !r.headers['x-frame-options'], 'CSP/XFO headers stripped');
    ok(!r.headers['set-cookie'], 'real Set-Cookie never reaches the browser'); ok(!r.headers.etag, 'etag dropped on rewritten html');
    const sc = JSON.parse(r.headers['x-sl-sc']); eq(sc.length, 2, 'both cookies delivered in x-sl-sc'); ok(sc[1].includes('Expires=Wed, 21 Oct 2037'), 'cookie with comma in Expires survives'); }
  { const r = await rq(PX, site + '/page', { headers: { ...SL, 'x-sl-view-source': '1' } });
    eq(r.status, 200, 'view-source request status'); ok(r.text.includes('<img src="/img">'), 'view-source returns upstream HTML without URL rewriting');
    ok(!r.text.includes('/sl/browser-ui.js'), 'view-source omits injected browser UI'); }
  { const r = await rq(PX, site + '/page', { headers: SL }); ok(!r.headers['content-encoding'] && r.text.includes(site + '/x?y=1'), 'identity when client accepts no encoding'); }
  { const r = await rq(PX, site + '/style.css', { headers: SL });
    ok(r.text.includes('url(/~https:cdn.example/font.woff2)'), 'external CSS url() is proxified');
    ok(r.text.includes('@import "/~https:cdn.example/extra.css"'), 'external CSS @import is proxified');
    eq(proxy.slStats.rewrittenCss, 1, 'CSS rewrite is counted'); }
  { const r = await rq(PX, site + '/utf8.html', { headers: SL }); ok(r.body.toString('utf8').includes('héllo ✓'), 'UTF-8 bytes preserved'); ok(r.text.includes(site + '/x'), 'rewritten alongside'); }
  { const r = await rq(PX, site + '/page', { method: 'HEAD', headers: { ...SL, 'accept-encoding': 'gzip' } }); eq(r.status, 200, 'HEAD ok'); eq(r.raw.length, 0, 'HEAD has no body'); ok(!r.headers['content-length'], 'HEAD does not advertise upstream length'); }
  { const r = await rq(PX, site + '/slow', { headers: { ...SL, 'accept-encoding': 'gzip' } });
    ok(r.times[0] < 250, 'first bytes reach the client before upstream finishes (' + r.times[0] + ' ms)'); ok(r.ms >= 280, 'and the rest follows (' + r.ms + ' ms)'); ok(r.text.includes(site + '/z'), 'streamed document fully rewritten'); }

  console.log('request header hygiene');
  { const r = await rq(PX, site + '/echo?q=1', { method: 'POST', body: 'hello=world', headers: { ...SL, 'x-sl-cookie': 'a=1; b=2', referer: 'http://127.0.0.1:' + PX + site + '/dir/page?x=1', origin: 'http://127.0.0.1:' + PX,
      'sec-fetch-mode': 'cors', 'x-forwarded-for': '1.2.3.4', 'accept-encoding': 'br, gzip, zstd', 'user-agent': 'UA-test', 'content-type': 'application/x-www-form-urlencoded', 'content-length': '11' } });
    const e = JSON.parse(r.text), h = e.h;
    eq(h.cookie, 'a=1; b=2', 'cookie comes from x-sl-cookie'); eq(h.referer, 'http://127.0.0.1:' + UP + '/dir/page?x=1', 'referer decoded to the real URL'); eq(h.origin, 'http://127.0.0.1:' + UP, 'origin is the real origin');
    eq(h.host, '127.0.0.1:' + UP, 'host is the upstream host'); ok(!Object.keys(h).some(k => k.startsWith('x-sl') || k.startsWith('sec-fetch') || k.startsWith('x-forwarded')), 'no proxy/fetch-metadata/forwarding headers leak upstream');
    eq(h['accept-encoding'], 'br, gzip', 'accept-encoding limited to what we can handle'); eq(h['user-agent'], 'UA-test', 'user-agent passed'); eq(e.b, 'hello=world', 'POST body relayed'); eq(e.u, '/echo?q=1', 'path and query intact'); }

  console.log('javascript cache');
  { const a = await rq(PX, site + '/app.js', { headers: { ...SL, 'accept-encoding': 'br' } });
    eq(a.text, jsOut, 'rewritten'); eq(hits['/app.js'], 1, 'upstream hit once'); ok(/^W\/"[\w-]+-r1"$/.test(a.headers.etag), 'etag is hash + rewriter version'); eq(a.headers['content-encoding'], 'br', 'compressed variant served');
    const b = await rq(PX, site + '/app.js', { headers: SL }); eq(b.text, jsOut, 'second response identical'); eq(hits['/app.js'], 1, 'served from cache, no upstream hit');
    const c = await rq(PX, site + '/app.js', { headers: { ...SL, 'if-none-match': a.headers.etag } }); eq(c.status, 304, 'client conditional answered 304 locally'); eq(hits['/app.js'], 1, 'still no upstream hit');
    const d = await rq(PX, site + '/app.js', { headers: { ...SL, 'cache-control': 'max-age=0' } }); eq(d.status, 200, 'forced reload revalidates'); eq(d.text, jsOut, 'body from cache after upstream 304'); eq(hits['/app.js'], 2, 'one conditional upstream hit');
    eq(proxy.slStats.revalidated, 1, 'revalidation counted'); }
  { await rq(PX, site + '/stale.js', { headers: SL }); await rq(PX, site + '/stale.js', { headers: SL }); eq(hits['/stale.js'], 2, 'max-age=0 revalidates every time'); eq(proxy.slStats.revalidated, 2, 'via upstream 304'); }
  { await rq(PX, site + '/c1.js', { headers: { ...SL, 'x-sl-cookie': 'u=1' } }); await rq(PX, site + '/c1.js', { headers: SL }); eq(hits['/c1.js'], 2, 'cookie-bearing response without public/immutable is not shared'); }
  { await rq(PX, site + '/c2.js', { headers: { ...SL, 'x-sl-cookie': 'u=1' } }); await rq(PX, site + '/c2.js', { headers: SL }); eq(hits['/c2.js'], 1, 'Cache-Control: public is shared even if first request had cookies'); }
  { await rq(PX, site + '/priv.js', { headers: SL }); await rq(PX, site + '/priv.js', { headers: SL }); eq(hits['/priv.js'], 2, 'private is never shared'); }
  { const a = await rq(PX, site + '/nocache.js', { headers: SL }), b = await rq(PX, site + '/nocache.js', { headers: { ...SL, 'if-none-match': a.headers.etag } });
    eq(hits['/nocache.js'], 2, 'no validators/no freshness: not cached'); eq(b.status, 304, 'but still 304s the browser when the rewritten bytes are identical'); }
  { await rq(PX, site + '/vary-origin.js', { headers: { ...SL, origin: 'https://one.example' } });
    await rq(PX, site + '/vary-origin.js', { headers: { ...SL, origin: 'https://two.example' } });
    eq(hits['/vary-origin.js'], 2, 'Vary: Origin responses are never shared across origins'); }
  { const a = await rq(PX, site + '/app.js', { headers: SL });
    const b = await rq(PX, site + '/app.js', { headers: { ...SL, 'if-none-match': '"unrelated", ' + a.headers.etag } });
    eq(b.status, 304, 'If-None-Match lists use weak comparison');
    const c = await rq(PX, site + '/app.js', { headers: { ...SL, 'if-none-match': '*' } });
    eq(c.status, 304, 'If-None-Match wildcard is supported'); }

  console.log('passthrough');
  { const r = await rq(PX, site + '/tiny.wasm', { headers: SL });
    ok(r.raw.equals(WASM), 'WebAssembly module bytes pass through unchanged');
    eq(r.headers['content-type'], 'application/wasm', 'WebAssembly MIME type preserved'); }
  { const r = await rq(PX, site + '/img', { headers: { ...SL, 'accept-encoding': 'br, gzip' } }); ok(r.raw.equals(IMG), 'binary byte-identical'); eq(+r.headers['content-length'], IMG.length, 'content-length preserved'); ok(!r.headers['content-encoding'] && !r.headers['x-sl-warn'], 'untouched'); }
  { const r = await rq(PX, site + '/img', { headers: { ...SL, range: 'bytes=0-99' } }); eq(r.status, 206, 'range -> 206'); eq(r.raw.length, 100, '100 bytes'); ok(r.raw.equals(IMG.subarray(0, 100)), 'correct slice'); ok(/bytes 0-99/.test(r.headers['content-range']), 'content-range kept'); }
  { const r = await rq(PX, site + '/img', { headers: { ...SL, 'if-none-match': 'W/"i1"' } }); eq(r.status, 304, 'upstream 304 relayed'); }
  { const r = await rq(PX, site + '/nobody', { headers: SL }); eq(r.status, 204, '204 relayed'); }
  { const r = await rq(PX, site + '/redir', { headers: SL }); eq(r.status, 302, '302 not followed'); eq(r.headers.location, site + '/next', 'relative redirect re-encoded'); }
  { const r = await rq(PX, site + '/redir2', { headers: SL }); eq(r.headers.location, '/~https:other.com/x', 'absolute redirect re-encoded'); }

  console.log('limits and failure modes');
  { const p2 = createProxy({ allowPrivate: true, maxRewriteBytes: 1000, timeout: 400 }); await new Promise(r => p2.listen(0, '127.0.0.1', r)); const P2 = p2.address().port;
    const r = await rq(P2, site + '/big.js', { headers: { ...SL, 'accept-encoding': 'gzip' } }); ok(r.text.includes('window.location.href') && !r.text.includes('__sl'), 'over-cap JS relayed unmodified'); eq(r.headers['x-sl-warn'], 'js-not-rewritten', 'and flagged');
    const t = await rq(P2, site + '/hang', { headers: SL }); eq(t.status, 504, 'hung upstream -> 504'); ok(t.ms < 1500, 'within timeout (' + t.ms + ' ms)');
    const x = await rq(P2, '/~http:127.0.0.1:1/', { headers: SL }); eq(x.status, 502, 'refused connection -> 502');
    p2.close(); }
  { const gated = createProxy({ allowPrivate: true, authorize: req => req.headers['x-sl-proxy-key'] === 'test-secret' });
    await new Promise(r => gated.listen(0, '127.0.0.1', r)); const G = gated.address().port;
    const before = hits['/echo'] || 0;
    const denied = await rq(G, site + '/echo', { headers: SL }); eq(denied.status, 401, 'authorization callback rejects missing key');
    eq(hits['/echo'] || 0, before, 'unauthorized request never reaches upstream');
    const allowed = await rq(G, site + '/echo', { headers: { ...SL, 'x-sl-proxy-key': 'test-secret' } }); eq(allowed.status, 200, 'authorization callback accepts valid key');
    const upstreamHeaders = JSON.parse(allowed.text).h; ok(!upstreamHeaders['x-sl-proxy-key'], 'proxy credential is not forwarded upstream');
    const wsDenied = await new Promise(resolve => {
      const request = http.request({ host: '127.0.0.1', port: G, path: '/~ws:127.0.0.1:' + UP + '/chat',
        headers: { connection: 'Upgrade', upgrade: 'websocket' } });
      request.on('response', response => { response.resume(); resolve(response.statusCode); });
      request.on('upgrade', () => resolve(101));
      request.on('error', () => resolve(0)); request.end();
    });
    eq(wsDenied, 401, 'authorization callback protects WebSocket upgrades too');
    eq(gated.slStats.denied, 2, 'denied HTTP and WebSocket requests counted'); gated.close(); }
  { const b = createProxy({ allowPrivate: false }); await new Promise(r => b.listen(0, '127.0.0.1', r)); const B = b.address().port;
    for (const t of ['127.0.0.1:' + UP, 'localhost:' + UP, '[::1]:' + UP, '169.254.169.254', '10.0.0.1', '192.168.1.1', '[::ffff:127.0.0.1]', '2130706433', '0x7f.1', '[fd00::1]'])
      eq((await rq(B, '/~http:' + t + '/', { headers: SL })).status, 403, 'blocked: ' + t);
    eq((await rq(B, '/~http:93.184.216.34:25/', { headers: SL })).status, 403, 'SMTP port blocked');
    const wsBlocked = await new Promise(resolve => {
      const request = http.request({ host: '127.0.0.1', port: B, path: '/~ws:93.184.216.34:25/chat',
        headers: { connection: 'Upgrade', upgrade: 'websocket' } });
      request.on('response', response => { response.resume(); resolve(response.statusCode); });
      request.on('upgrade', () => resolve(101));
      request.on('error', () => resolve(0)); request.end();
    });
    eq(wsBlocked, 403, 'blocked destination ports are also denied for WebSocket upgrades');
    eq((await rq(B, '/~ftp:host/x', { headers: SL })).status, 404, 'non-http scheme rejected');
    b.close(); }
  for (const [ip, want] of [['8.8.8.8', false], ['1.1.1.1', false], ['172.32.0.1', false], ['172.16.0.1', true], ['100.64.0.1', true], ['0.0.0.0', true], ['224.0.0.1', true], ['2606:4700:4700::1111', false], ['fe80::1', true],
    ['fd00::1', true], ['::', true], ['0:0:0:0:0:0:0:1', true], ['::ffff:8.8.8.8', false], ['::ffff:7f00:1', true], ['64:ff9b::7f00:1', true], ['2002:7f00:1::', true]])
    eq(isPrivate(ip), want, 'isPrivate(' + ip + ')');
  { const l = new LRU(1000), e = n => ({ bytes: n, variants: {} }), E = {};
    for (const k of 'abcdef') E[k] = e(200);
    for (const k of 'abcde') l.set(k, E[k]);
    eq(l.size, 1000, 'LRU fills exactly to budget'); l.get('a'); l.set('f', E.f);
    eq(l.size, 1000, 'adding past budget evicts down to budget'); ok(!l.m.has('b'), 'least recently used (b) evicted'); ok(l.m.has('a'), 'recently read (a) survives');
    l.grow(E.c, 300); ok(!l.m.has('c'), 'entry that outgrows the budget is evicted'); eq(l.size, 800, 'size accounting consistent after growth eviction');
    l.grow(E.b, 999); eq(l.size, 800, 'growing an already-evicted entry is not counted');
    l.set('big', e(300)); ok(!l.m.has('big'), 'entries over a quarter of the budget are not cached'); }

  if (wss) {
    console.log('websocket');
    const msgs = []; const ws = new WebSocket('ws://127.0.0.1:' + PX + '/~ws:127.0.0.1:' + UP + '/chat?a=1&__slc=' + encodeURIComponent('k=v'));
    await new Promise((res, rej) => { ws.onmessage = m => { msgs.push(String(m.data)); if (msgs.length === 1) ws.send('hi'); if (msgs.length === 2) res(); }; ws.onerror = () => rej(new Error('ws error')); setTimeout(() => rej(new Error('ws timeout')), 3000); }).catch(e => ok(false, 'websocket: ' + e.message));
    const first = JSON.parse(msgs[0] || '{}');
    eq(first.cookie, 'k=v', 'ws cookie forwarded from __slc'); eq(first.origin, 'http://127.0.0.1:' + UP, 'ws origin is the real origin'); eq(first.url, '/chat?a=1', '__slc stripped from upstream URL'); eq(msgs[1], 'echo:hi', 'ws frames relayed both ways');
    ws.close();
  } else console.log('websocket: SKIPPED (ws module not found; used only as the mock upstream)');

  console.log('throughput (loopback, single process, mock upstream; not comparable to other proxies)');
  { const t0 = process.hrtime.bigint(); const r = await rq(PX, site + '/bigpage', { headers: SL }); const s = Number(process.hrtime.bigint() - t0) / 1e9;
    console.log('  ' + (r.raw.length / 1048576).toFixed(1) + ' MB streamed HTML rewritten in ' + s.toFixed(2) + ' s = ' + (r.raw.length / 1048576 / s).toFixed(0) + ' MB/s'); ok(r.text.includes(site + '/item/1?x=2') && r.text.includes('b.__sl;'), 'large document rewritten correctly'); }

  console.log('\n' + passes + ' passed, ' + fails + ' failed');
  proxy.close(); upstream.close(); process.exit(fails ? 1 : 0);
})().catch(e => { console.error('CRASH', e); process.exit(2); });
