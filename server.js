'use strict';
/* Slipstream server. Zero dependencies (Node >= 18). Stateless: cookies live in the client's jar and travel
   in x-sl-cookie / x-sl-sc headers, so server memory does not grow with the number of users.
   Only HTML and JS are ever decompressed/rewritten; everything else is a raw byte pipe. */
const http = require('http'), https = require('https'), net = require('net'), dns = require('dns');
const zlib = require('zlib'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const { pipeline, Readable, Transform } = require('stream');
const S = require('./core.js');
const C = zlib.constants;
const REWRITER = 'r1';                    // bump when rewriter output changes (it is part of every rewritten ETag)
const noop = () => {};

const REQ_DENY = new Set(['host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'cookie', 'accept-encoding', 'via', 'forwarded', 'x-real-ip', 'true-client-ip', 'expect']);
const RES_DENY = new Set(['set-cookie', 'content-security-policy', 'content-security-policy-report-only', 'x-content-security-policy', 'x-webkit-csp',
  'x-frame-options', 'strict-transport-security', 'public-key-pins', 'public-key-pins-report-only', 'cross-origin-opener-policy',
  'cross-origin-embedder-policy', 'cross-origin-resource-policy', 'report-to', 'reporting-endpoints', 'nel', 'alt-svc', 'link', 'connection',
  'keep-alive', 'transfer-encoding', 'proxy-connection', 'upgrade', 'permissions-policy', 'origin-agent-cluster', 'clear-site-data']);

/* ---------- SSRF guard: refuse private/loopback/link-local targets, checked at connect time (defeats DNS rebinding) ---------- */
function v6bytes(ip) {
  ip = ip.split('%')[0];
  const m = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (m) ip = ip.slice(0, m.index) + ((m[1] << 8 | m[2]).toString(16)) + ':' + ((m[3] << 8 | m[4]).toString(16));
  const [h, t] = ip.split('::'), hs = h ? h.split(':') : [], ts = t === undefined ? [] : t ? t.split(':') : [];
  const g = t === undefined ? hs : [...hs, ...Array(8 - hs.length - ts.length).fill('0'), ...ts], b = [];
  for (const x of g) { const n = parseInt(x, 16); b.push(n >> 8, n & 255); }
  return b;
}
function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 0) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (!net.isIPv6(ip)) return true;
  const b = v6bytes(ip), zero = n => b.slice(0, n).every(x => x === 0), v4 = o => isPrivate(b.slice(o, o + 4).join('.'));
  if (zero(15) && b[15] <= 1) return true;                                   // :: and ::1
  if (zero(10) && b[10] === 0xff && b[11] === 0xff) return v4(12);           // ::ffff:a.b.c.d
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return v4(12);   // 64:ff9b::/96 NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return v4(2);                          // 2002::/16 6to4
  return (b[0] & 0xfe) === 0xfc || (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) || b[0] === 0xff;
}
function guardedLookup(host, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  dns.lookup(host, opts, (err, addr, fam) => {
    if (err) return cb(err);
    const list = Array.isArray(addr) ? addr : [{ address: addr }];
    for (const a of list) if (isPrivate(a.address)) return cb(Object.assign(new Error('blocked address'), { code: 'ESLBLOCK' }));
    cb(null, addr, fam);
  });
}

/* ---------- byte-budget LRU for rewritten JS ---------- */
class LRU {
  constructor(max) { this.max = max; this.size = 0; this.m = new Map(); }
  get(k) { const e = this.m.get(k); if (e) { this.m.delete(k); this.m.set(k, e); } return e; }
  del(k) { const e = this.m.get(k); if (e) { this.m.delete(k); this.size -= e.bytes; } }
  set(k, e) {
    this.del(k);
    if (e.bytes > this.max / 4) return;
    e.key = k; this.m.set(k, e); this.size += e.bytes; this.evict();
  }
  evict() { while (this.size > this.max) { const [kk, ee] = this.m.entries().next().value; this.m.delete(kk); this.size -= ee.bytes; } }
  grow(e, n) { e.bytes += n; if (this.m.get(e.key) === e) { this.size += n; this.evict(); } }   // only count entries still cached
}

function pickEnc(req) {
  const ae = req.headers['accept-encoding'] || '';
  if (/(?:^|[\s,])br\s*(?:;\s*q=(?!0(?:\.0*)?\b)|,|$)/i.test(ae)) return 'br';
  if (/(?:^|[\s,])gzip\s*(?:;\s*q=(?!0(?:\.0*)?\b)|,|$)/i.test(ae)) return 'gzip';
  return null;
}
const compressor = enc => enc === 'br'
  ? zlib.createBrotliCompress({ flush: C.BROTLI_OPERATION_FLUSH, params: { [C.BROTLI_PARAM_QUALITY]: 4 } })
  : zlib.createGzip({ level: 5, flush: C.Z_SYNC_FLUSH });                       // sync-flush per chunk keeps HTML streaming
const compressOnce = (enc, buf) => new Promise((ok, bad) => enc === 'br'
  ? zlib.brotliCompress(buf, { params: { [C.BROTLI_PARAM_QUALITY]: 6, [C.BROTLI_PARAM_SIZE_HINT]: buf.length } }, (e, r) => e ? bad(e) : ok(r))
  : zlib.gzip(buf, { level: 6 }, (e, r) => e ? bad(e) : ok(r)));
const text = (res, code, msg) => { if (res.headersSent) return res.destroy(); res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(msg); };

// If-None-Match uses weak comparison for GET/HEAD. Preserve commas inside quoted tags.
function etagMatches(header, etag) {
  if (!header || !etag) return false;
  const weak = value => value.trim().replace(/^W\//i, '');
  return String(header).trim().split(/,(?=\s*(?:W\/)?")/).some(tag => tag.trim() === '*' || weak(tag) === weak(etag));
}

function createProxy(o = {}) {
  const opt = Object.assign({ allowPrivate: false, cacheBytes: 64 << 20, maxRewriteBytes: 16 << 20, timeout: 30000,
    maxSockets: 256, maxFreeSockets: 32, keepAliveMsecs: 1000, keepAliveTimeout: 5000, headersTimeout: 60000,
    requestTimeout: 300000, maxRequestsPerSocket: 0, authorize: null, dir: __dirname, blockedPorts: [25, 465, 587] }, o);
  if (opt.authorize !== null && typeof opt.authorize !== 'function') throw new TypeError('authorize must be a synchronous function');
  const authorized = req => {
    if (!opt.authorize) return true;
    try { return opt.authorize(req) === true; } catch (e) { return false; }
  };
  const lookup = opt.allowPrivate ? undefined : guardedLookup;
  const agentOptions = { keepAlive: true, maxSockets: opt.maxSockets,
    maxFreeSockets: Math.min(opt.maxFreeSockets, opt.maxSockets), keepAliveMsecs: opt.keepAliveMsecs };
  const agents = { 'http:': new http.Agent(agentOptions), 'https:': new https.Agent(agentOptions) };
  const cache = new LRU(opt.cacheBytes);
  const stats = { requests: 0, denied: 0, cacheHits: 0, revalidated: 0, upstream: 0, rewrittenHtml: 0, rewrittenJs: 0, rewrittenCss: 0 };

  /* static assets: one client bundle (core + client), precompressed once at startup */
  const rd = f => { try { return fs.readFileSync(path.join(opt.dir, f)); } catch (e) { return null; } };
  const pre = raw => raw && { raw, br: zlib.brotliCompressSync(raw, { params: { [C.BROTLI_PARAM_QUALITY]: 11, [C.BROTLI_PARAM_SIZE_HINT]: raw.length } }), gz: zlib.gzipSync(raw, { level: 9 }) };
  const coreSrc = rd('core.js'), clientSrc = rd('client.js');
  const coreAsset = pre(coreSrc);
  const browserPage = pre(rd('browser.html'));
  const browserUI = pre(rd('browser-ui.js'));
  const settingsPage = pre(rd('settings.html'));
  const settingsScript = pre(rd('settings.js'));
  const settingsStyles = pre(rd('settings.css'));
  const bundle = pre(Buffer.concat([coreSrc, Buffer.from('\n'), clientSrc || Buffer.alloc(0)]));
  const bundleName = 'c.' + crypto.createHash('sha1').update(bundle.raw).digest('hex').slice(0, 10) + '.js';
  const sw = pre(rd('sw.js'));
  // Browser UI is loaded once by browser.html; proxied documents only need the site runtime.
  const HEAD = '<script src="/sl/' + bundleName + '"></script>';
  const BOOT = '<!doctype html><meta charset=utf-8><title>Slipstream setup</title><noscript>JavaScript is required.</noscript><script>' +
    '(function(){function show(m){var b=document.body;if(!b){b=document.createElement("body");document.documentElement.appendChild(b)}b.textContent=m}' +
    'var k="sl_try",n=0;try{n=+sessionStorage.getItem(k)||0}catch(e){}' +
    'if(!navigator.serviceWorker){show("Slipstream requires service-worker support and HTTPS (localhost is allowed).");return}' +
    'if(n>2){show("Slipstream could not activate its service worker. Check the deployment and reload.");return}' +
    'try{sessionStorage.setItem(k,n+1)}catch(e){}' +
    'navigator.serviceWorker.register("/sl/sw.js",{scope:"/"}).then(function(){return navigator.serviceWorker.ready})' +
    '.then(function(){try{sessionStorage.removeItem(k)}catch(e){}location.reload()})' +
    '.catch(function(e){show("Slipstream service-worker setup failed: "+e)})})()</script>';

  function sendStatic(req, res, a, type, cc) {
    if (!a) return text(res, 404, 'not found');
    const enc = pickEnc(req), body = enc === 'br' ? a.br : enc === 'gzip' ? a.gz : a.raw;
    const h = { 'content-type': type, 'cache-control': cc, 'content-length': body.length, vary: 'Accept-Encoding', 'service-worker-allowed': '/' };
    if (enc) h['content-encoding'] = enc;
    res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : body);
  }

  function reqHeaders(req, real) {
    const h = {};
    for (const k in req.headers) { if (REQ_DENY.has(k) || k.startsWith('sec-fetch-') || k.startsWith('x-sl') || k.startsWith('x-forwarded-') || k.startsWith('cf-')) continue; h[k] = req.headers[k]; }
    h.host = real.host;
    let refReal = null;
    if (req.headers.referer) { try { const r = new URL(req.headers.referer); refReal = S.decode(r.pathname, r.search); } catch (e) { /* ignore */ } }
    if (refReal) h.referer = refReal; else delete h.referer;
    if (req.headers.origin) h.origin = refReal ? new URL(refReal).origin : real.origin;
    const ae = (req.headers['accept-encoding'] || '').split(',').map(s => s.trim().split(';')[0].toLowerCase()).filter(x => x === 'gzip' || x === 'br' || x === 'deflate');
    if (ae.length) h['accept-encoding'] = ae.join(', ');
    if (req.headers['x-sl-cookie']) h.cookie = req.headers['x-sl-cookie'];
    return h;
  }

  function respHeaders(uh, real, kind) {
    const out = {};
    for (const k in uh) { if (!RES_DENY.has(k)) out[k] = uh[k]; }
    if (out.location) { const e = S.encode(out.location, real.href); if (e) out.location = e; }
    if (out.refresh) out.refresh = out.refresh.replace(/(url\s*=\s*['"]?)([^'"\s;]+)/i, (m, a, u) => a + (S.encode(u, real.href) || u));
    const sc = uh['set-cookie'];
    if (sc && sc.length) out['x-sl-sc'] = JSON.stringify(sc);
    if (kind) { delete out['content-length']; delete out['content-encoding']; }
    if (kind === 'html') { delete out.etag; delete out['last-modified']; }
    return out;
  }

  async function sendEntry(req, res, e) {
    const h = { 'content-type': e.type, etag: e.etag, vary: 'Accept-Encoding' };
    if (e.cc) h['cache-control'] = e.cc; if (e.expires) h.expires = e.expires; if (e.lm) h['last-modified'] = e.lm;
    const inm = req.headers['if-none-match'];
    if (etagMatches(inm, e.etag)) { res.writeHead(304, h); return res.end(); }
    const enc = pickEnc(req);
    let body = e.body;
    if (enc) {
      if (!e.variants[enc]) { const p = compressOnce(enc, e.body); e.variants[enc] = p; p.then(b => cache.grow(e, b.length), () => { delete e.variants[enc]; }); }
      body = await e.variants[enc]; h['content-encoding'] = enc;
    }
    h['content-length'] = body.length;
    res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : body);
  }

  async function proxy(req, res, pathname, search) {
    if (!authorized(req)) { stats.denied++; res.writeHead(401, { 'cache-control': 'no-store' }); return res.end('unauthorized'); }
    const dec = S.decode(pathname, search);
    if (!dec || /^wss?:/.test(dec)) return text(res, 404, 'bad target');
    let real; try { real = new URL(dec); } catch (e) { return text(res, 400, 'bad url'); }
    const hn = real.hostname.replace(/^\[|\]$/g, '');
    if (!opt.allowPrivate && net.isIP(hn) && isPrivate(hn)) return text(res, 403, 'blocked');
    if (opt.blockedPorts.includes(+real.port)) return text(res, 403, 'blocked');

    // Not coming through the service worker: a navigation gets the bootstrap page, anything else is relayed without a cookie jar.
    if (!req.headers['x-sl'] && req.method === 'GET') {
      const dest = req.headers['sec-fetch-dest'];
      if (dest === 'document' || dest === 'iframe' || dest === 'frame' || (!dest && /text\/html/.test(req.headers.accept || ''))) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); return res.end(BOOT);
      }
    }
    stats.requests++;
    const key = real.protocol + '//' + real.host + real.pathname + real.search;
    const cacheOK = req.method === 'GET' && !req.headers.range && !req.headers.authorization && req.headers['x-sl-view-source'] !== '1';
    const force = /no-cache|max-age=0/i.test(req.headers['cache-control'] || '');
    let ent = cacheOK ? cache.get(key) : null;
    if (ent && ent.until > Date.now() && !force) { stats.cacheHits++; return sendEntry(req, res, ent); }

    const headers = reqHeaders(req, real);
    if (ent) { delete headers['if-none-match']; delete headers['if-modified-since']; if (ent.uet) headers['if-none-match'] = ent.uet; if (ent.lm) headers['if-modified-since'] = ent.lm; }
    const isHttps = real.protocol === 'https:';
    stats.upstream++;
    const ureq = (isHttps ? https : http).request({
      protocol: real.protocol, hostname: hn, port: real.port || (isHttps ? 443 : 80), path: real.pathname + real.search,
      method: req.method, headers, agent: agents[real.protocol], lookup, timeout: opt.timeout,
    });
    ureq.on('timeout', () => ureq.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    ureq.on('error', e => text(res, e.code === 'ESLBLOCK' ? 403 : e.code === 'ETIMEDOUT' ? 504 : 502, e.code === 'ESLBLOCK' ? 'blocked' : e.code === 'ETIMEDOUT' ? 'upstream timeout' : 'upstream error'));
    res.on('close', () => { if (!res.writableEnded) ureq.destroy(); });
    ureq.on('response', ures => onResponse(req, res, real, key, ent, ures).catch(() => text(res, 502, 'upstream error')));
    if (req.method === 'GET' || req.method === 'HEAD') ureq.end(); else pipeline(req, ureq, noop);
  }

  async function onResponse(req, res, real, key, ent, ures) {
    const st = ures.statusCode, uh = ures.headers;
    if (req.headers['x-sl-view-source'] === '1') {
      const rawHeaders = respHeaders(uh, real, null);
      res.writeHead(st, rawHeaders);
      return pipeline(ures, res, noop);
    }
    if (st === 304 && ent) {                                         // our revalidation succeeded
      stats.revalidated++;
      const g = { get: k => uh[k] || (k === 'cache-control' ? ent.cc : k === 'expires' ? ent.expires : k === 'etag' ? ent.uet : k === 'last-modified' ? ent.lm : undefined) };
      const pol = S.fresh(g); ures.resume();
      if (pol) ent.until = pol.until; else cache.del(key);
      return sendEntry(req, res, ent);
    }
    const ct = (uh['content-type'] || '').toLowerCase();
    let kind = st >= 200 && st < 300 && st !== 204 && st !== 206 ? (/text\/html|application\/xhtml\+xml/.test(ct) ? 'html' : /javascript|ecmascript/.test(ct) ? 'js' : /text\/css/.test(ct) ? 'css' : null) : null;
    if (kind && /charset=["']?utf-?16/.test(ct)) kind = null;
    const ce = (uh['content-encoding'] || '').toLowerCase().trim();
    let dec = null;
    if (kind && ce && ce !== 'identity') {
      dec = ce === 'gzip' || ce === 'x-gzip' ? zlib.createGunzip() : ce === 'br' ? zlib.createBrotliDecompress() : ce === 'deflate' ? zlib.createInflate() : undefined;
      if (dec === undefined) { kind = null; dec = null; }
    }
    const out = respHeaders(uh, real, kind);

    if (!kind) { res.writeHead(st, out); return pipeline(ures, res, noop); }
    if (req.method === 'HEAD') { res.writeHead(st, out); ures.resume(); return res.end(); }

    const enc = pickEnc(req);
    out.vary = out.vary ? out.vary + ', Accept-Encoding' : 'Accept-Encoding';
    const src = dec ? ures.pipe(dec) : ures;
    if (dec) { ures.on('error', e => dec.destroy(e)); }

    if (kind === 'html') {
      stats.rewrittenHtml++;
      const rw = S.htmlRewriter({ base: real.href, head: HEAD, js: S.rewriteJS, css: x => S.rewriteCSS(x, real.href) });
      const t = new Transform({
        transform(c, _e, cb) { try { cb(null, Buffer.from(rw.write(c.toString('latin1')), 'latin1')); } catch (e) { cb(e); } },
        flush(cb) { try { cb(null, Buffer.from(rw.end(), 'latin1')); } catch (e) { cb(e); } },
      });
      if (enc) out['content-encoding'] = enc;
      res.writeHead(st, out);
      const stages = [src, t]; if (enc) stages.push(compressor(enc)); stages.push(res);
      return pipeline(stages, noop);
    }

    // JavaScript and CSS are buffered for deterministic rewriting. Oversized assets
    // are passed through unchanged rather than consuming unbounded memory.
    const it = src[Symbol.asyncIterator](), chunks = []; let total = 0, over = false;
    for (;;) {
      const { value, done } = await it.next();
      if (done) break;
      chunks.push(value); total += value.length;
      if (total > opt.maxRewriteBytes) { over = true; break; }
    }
    if (over) {
      out['x-sl-warn'] = kind + '-not-rewritten';
      if (enc) out['content-encoding'] = enc;
      res.writeHead(st, out);
      const rest = Readable.from((async function* () { for (const c of chunks) yield c; for (;;) { const { value, done } = await it.next(); if (done) return; yield value; } })());
      const stages = [rest]; if (enc) stages.push(compressor(enc)); stages.push(res);
      return pipeline(stages, noop);
    }
    const source = Buffer.concat(chunks).toString('latin1');
    const rewritten = kind === 'js' ? S.rewriteJS(source) : S.rewriteCSS(source, real.href);
    if (kind === 'js') stats.rewrittenJs++; else stats.rewrittenCss++;
    const body = Buffer.from(rewritten, 'latin1');
    const etag = 'W/"' + crypto.createHash('sha1').update(body).digest('base64url').slice(0, 16) + '-' + (kind === 'js' ? REWRITER : 'css1') + '"';
    const cc = uh['cache-control'] || '';
    const pol = (kind === 'js' || kind === 'css') ? S.fresh({ get: k => uh[k] }) : null;
    const shareable = (kind === 'js' || kind === 'css') && pol && !uh['set-cookie'] && req.method === 'GET' && !req.headers.range && !req.headers.authorization &&
      (!req.headers['x-sl-cookie'] || /\b(?:public|immutable)\b|s-maxage/i.test(cc));
    if (shareable) {
      const e = { body, etag, type: uh['content-type'], cc: uh['cache-control'], expires: uh.expires, lm: uh['last-modified'], uet: uh.etag, until: pol.until, bytes: body.length, variants: {} };
      cache.set(key, e);
      const sc = out['x-sl-sc']; if (sc) delete out['x-sl-sc'];
      return sendEntry(req, res, e);
    }
    out.etag = etag;
    const inm = req.headers['if-none-match'];
    if (etagMatches(inm, etag)) { delete out['content-type']; res.writeHead(304, out); return res.end(); }
    let payload = body;
    if (enc) { payload = await compressOnce(enc, body); out['content-encoding'] = enc; }
    out['content-length'] = payload.length;
    res.writeHead(st, out); res.end(payload);
  }

  function upgrade(req, socket, head) {
    if (!authorized(req)) { stats.denied++; socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    const qi = req.url.indexOf('?');
    let pathname = qi < 0 ? req.url : req.url.slice(0, qi), params = new URLSearchParams(qi < 0 ? '' : req.url.slice(qi + 1));
    const slc = params.get('__slc'); params.delete('__slc');
    const q = params.toString(), dec = S.decode(pathname, q ? '?' + q : '');
    const fail = (c, m) => { socket.end('HTTP/1.1 ' + c + ' ' + m + '\r\nConnection: close\r\n\r\n'); };
    if (req.method !== 'GET' || String(req.headers.upgrade || '').toLowerCase() !== 'websocket' ||
        !String(req.headers.connection || '').toLowerCase().split(',').some(v => v.trim() === 'upgrade'))
      return fail(400, 'Bad Request');
    if (!dec || !/^wss?:/.test(dec)) return fail(404, 'Not Found');
    let real; try { real = new URL(dec.replace(/^ws/, 'http')); } catch (e) { return fail(400, 'Bad Request'); }
    if (real.protocol !== 'http:' && real.protocol !== 'https:') return fail(400, 'Bad Request');
    const hn = real.hostname.replace(/^\[|\]$/g, ''), isHttps = real.protocol === 'https:';
    if (!opt.allowPrivate && net.isIP(hn) && isPrivate(hn)) return fail(403, 'Forbidden');
    if (opt.blockedPorts.includes(+real.port)) return fail(403, 'Forbidden');
    const h = {};
    for (const k in req.headers) { if (k === 'cookie' || k === 'host' || k.startsWith('x-forwarded-') || k.startsWith('x-sl')) continue; h[k] = req.headers[k]; }
    let pageOrigin = null;
    if (req.headers.referer) {
      try {
        const ref = new URL(req.headers.referer);
        const decodedRef = S.decode(ref.pathname, ref.search);
        if (decodedRef) pageOrigin = new URL(decodedRef).origin;
      } catch (_) { /* Use the target origin when no proxy page referrer is available. */ }
    }
    h.host = real.host; h.origin = pageOrigin || real.origin; if (slc) h.cookie = slc;
    const ureq = (isHttps ? https : http).request({ protocol: real.protocol, hostname: hn, port: real.port || (isHttps ? 443 : 80), path: real.pathname + real.search, method: 'GET', headers: h, lookup, timeout: opt.timeout });
    ureq.on('error', e => fail(e.code === 'ESLBLOCK' ? 403 : 502, 'Bad Gateway'));
    ureq.on('timeout', () => ureq.destroy());
    ureq.on('response', r => { r.resume(); fail(r.statusCode, 'Upstream Refused'); });
    ureq.on('upgrade', (ures, usock, uhead) => {
      let s = 'HTTP/1.1 101 Switching Protocols\r\n';
      for (let i = 0; i < ures.rawHeaders.length; i += 2) { const k = ures.rawHeaders[i].toLowerCase(); if (k !== 'set-cookie') s += ures.rawHeaders[i] + ': ' + ures.rawHeaders[i + 1] + '\r\n'; }
      socket.write(s + '\r\n'); if (uhead.length) socket.write(uhead); if (head.length) usock.write(head);
      socket.setNoDelay(true); usock.setNoDelay(true); ureq.setTimeout(0); usock.setTimeout(0);
      usock.pipe(socket); socket.pipe(usock);
      const kill = () => { usock.destroy(); socket.destroy(); };
      usock.on('error', kill); socket.on('error', kill); usock.on('close', kill); socket.on('close', kill);
    });
    ureq.end();
  }

  const server = http.createServer((req, res) => {
    const u = req.url, qi = u.indexOf('?'), pathname = qi < 0 ? u : u.slice(0, qi), search = qi < 0 ? '' : u.slice(qi);
    Promise.resolve().then(() => {
      if (pathname.startsWith('/~')) return proxy(req, res, pathname, search);
      if (pathname === '/' || pathname === '/browser' || pathname === '/sl/browser') return sendStatic(req, res, browserPage, 'text/html; charset=utf-8', 'no-store');
      if (pathname === '/settings' || pathname === '/sl/settings') return sendStatic(req, res, settingsPage, 'text/html; charset=utf-8', 'no-store');
      if (pathname === '/sl/settings.js') return sendStatic(req, res, settingsScript, 'application/javascript; charset=utf-8', 'no-cache');
      if (pathname === '/sl/settings.css') return sendStatic(req, res, settingsStyles, 'text/css; charset=utf-8', 'no-cache');
      if (pathname === '/sl/' + bundleName) return sendStatic(req, res, bundle, 'application/javascript; charset=utf-8', 'public, max-age=31536000, immutable');
      if (pathname === '/sl/core.js') return sendStatic(req, res, coreAsset, 'application/javascript; charset=utf-8', 'public, max-age=31536000, immutable');
      if (pathname === '/sl/sw.js') return sendStatic(req, res, sw, 'application/javascript; charset=utf-8', 'no-cache');
      if (pathname === '/sl/browser-ui.js') return sendStatic(req, res, browserUI, 'application/javascript; charset=utf-8', 'no-cache');
      return text(res, 404, 'slipstream');
    }).catch(() => text(res, 500, 'internal error'));
  });
  server.keepAliveTimeout = opt.keepAliveTimeout;
  server.headersTimeout = opt.headersTimeout;
  server.requestTimeout = opt.requestTimeout;
  server.maxRequestsPerSocket = opt.maxRequestsPerSocket;
  server.on('upgrade', upgrade);
  server.on('close', () => { agents['http:'].destroy(); agents['https:'].destroy(); });
  server.slStats = stats; server.slCache = cache; server.slBundleName = bundleName;
  return server;
}

module.exports = { createProxy, isPrivate, LRU };
if (require.main === module) {
  const port = +process.env.PORT || +process.argv[2] || 8080;
  const host = process.env.HOST || '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(host.toLowerCase())) {
    console.error('Slipstream CLI binds to loopback only. For a network deployment, embed createProxy() and provide an authorize callback.');
    process.exitCode = 1;
  } else {
    createProxy({ allowPrivate: process.env.ALLOW_PRIVATE === '1' }).listen(port, host, () => console.log('slipstream listening on http://' + host + ':' + port + '/~https:example.com/'));
  }
}
