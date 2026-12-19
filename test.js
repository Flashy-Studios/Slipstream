// Run: node --expose-internals test.js   (acorn is borrowed from Node's internals as the oracle)
'use strict';
const fs = require('fs');
const S = require('./core.js');
const acorn = require('internal/deps/acorn/acorn/dist/acorn');
const walk = require('internal/deps/acorn/acorn-walk/dist/walk');

let fails = 0, passes = 0;
const ok = (c, msg) => { if (c) passes++; else { fails++; console.log('  FAIL:', msg); } };
const eq = (a, b, msg) => ok(a === b, msg + '\n    got:      ' + JSON.stringify(a) + '\n    expected: ' + JSON.stringify(b));

/* ---------- codec ---------- */
console.log('codec');
for (const u of ['https://example.com/a/b?x=1&y=2#h', 'http://a.b:8080/', 'https://x.com', 'wss://s.io/sock?z=1']) {
  const e = S.encode(u), q = e.indexOf('?'), h = e.indexOf('#');
  const cut = Math.min(...[q, h, e.length].filter(x => x >= 0));
  const back = S.decode(e.slice(0, cut), q >= 0 ? e.slice(q, h >= 0 ? h : undefined) : '');
  eq(back, new URL(u).href.replace(/#.*/, ''), 'roundtrip ' + u);
}
eq(S.encode('/p?q', 'https://a.com/x/y'), '/~https:a.com/p?q', 'relative encode');
eq(S.encode('javascript:alert(1)', 'https://a.com/'), null, 'non-http is not encoded');
eq(S.siteOf('/~https:a.com:81/x/y'), '/~https:a.com:81', 'siteOf');
eq(S.decode('/not/proxied', ''), null, 'decode rejects non-proxy paths');
eq(S.b2s(S.s2b('héllo ✓')), 'héllo ✓', 'byte-string roundtrip');

/* ---------- html rewriter ---------- */
console.log('html');
const HEAD = '<!--H-->';
const DOC = '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'">' +
  '<title>a <b> x</title><link rel=stylesheet href="/s.css" integrity="sha256-x"><base href="/app/"></head><body>' +
  '<a href="/x?y=1">x</a><a href=\'https://other.com/p\'>o</a><a href="//cdn.com/z">p</a><a href=rel>rel</a>' +
  '<form action="/go"></form><iframe src="/f"></iframe><meta http-equiv="refresh" content="0; url=/next">' +
  '<script>var a=location.href; if(x.location){}</script><script src="/a.js" integrity="sha384-zzz"></script>' +
  '<script type="application/json">{"location":"x"}</script><style>a{background:url(font.woff2);content:"<a href=\'/no\'>"}</style>' +
  '<textarea><a href="/ta"></textarea><!-- <a href="/c"> --><img src="/i.png"></body></html>';
function rw(doc, chunks) {
  const r = S.htmlRewriter({ base: 'https://example.com/dir/page', head: HEAD, js: S.rewriteJS });
  let out = '';
  for (const c of chunks || [doc]) out += r.write(c);
  return out + r.end();
}
const whole = rw(DOC);
const has = (s, m) => ok(whole.includes(s), m + '  (missing ' + s + ')');
const hasNot = (s, m) => ok(!whole.includes(s), m + '  (found ' + s + ')');
has('<meta charset="utf-8">' + HEAD, 'head injected right after meta charset');
hasNot('Content-Security-Policy', 'CSP meta stripped');
has('<title>a <b> x</title>', 'title content untouched');
hasNot('integrity', 'SRI stripped (link + script)');
has('<base href="/~https:example.com/app/">', 'base rewritten');
has('<a href="/~https:example.com/x?y=1">', 'root-relative anchor');
has("<a href='/~https:other.com/p'>", 'absolute anchor, single quotes preserved');
has('<a href="/~https:cdn.com/z">', 'protocol-relative anchor');
has('<a href=/~https:example.com/app/rel>', 'relative anchor resolves against the document base href');
has('url(/~https:example.com/app/font.woff2)', 'inline CSS URL resolves against the document base href');
has('<form action="/~https:example.com/go">', 'form action');
has('<iframe src="/~https:example.com/f">', 'iframe src');
const targetDoc=rw('<html><body><a href="/x" target="_blank">x</a><area href="/y" target="_parent"><form action="/go" target="_top"><button formaction="/submit" formtarget="_blank">go</button></form></body></html>');
ok(targetDoc.includes('target="_self"') && !targetDoc.includes('target="_blank"') && !targetDoc.includes('target="_top"') && !targetDoc.includes('target="_parent"') && !targetDoc.includes('formtarget="_blank"'),'links and forms stay in the active viewer');
has('content="0; url=/~https:example.com/next"', 'meta refresh');
has('var a=__ssW(location).href; if(x.__sl){}', 'inline script rewritten');
has('{"location":"x"}', 'JSON script untouched');
has('<a href=\'/no\'>', 'style content untouched');
has('<textarea><a href="/ta"></textarea>', 'textarea content untouched');
has('<!-- <a href="/c"> -->', 'comment untouched');
has('<img src="/~https:example.com/i.png">', 'root-relative image URL is proxified');

// Chunk-split invariance: every 2-way split, then 200 random multi-way splits
let bad = 0;
for (let i = 1; i < DOC.length; i++) if (rw(DOC, [DOC.slice(0, i), DOC.slice(i)]) !== whole) bad++;
ok(bad === 0, 'two-way split invariance: ' + bad + ' of ' + (DOC.length - 1) + ' splits differ');
let rbad = 0;
for (let t = 0; t < 200; t++) {
  const cuts = new Set(); for (let k = 0; k < 1 + (Math.random() * 12 | 0); k++) cuts.add(1 + (Math.random() * (DOC.length - 1) | 0));
  const a = [...cuts].sort((x, y) => x - y), parts = []; let p = 0;
  for (const c of a) { parts.push(DOC.slice(p, c)); p = c; } parts.push(DOC.slice(p));
  if (rw(DOC, parts) !== whole) rbad++;
}
ok(rbad === 0, 'random multi-way split invariance: ' + rbad + ' of 200 differ');
// head with no meta charset, and with nothing at all
ok(rw('<html><head><title>x</title></head></html>').startsWith('<html><head><!--H--><title>'), 'head injected before first real tag when no charset meta');
ok(rw('plain text').length > 0, 'does not throw on non-markup input');

/* ---------- CSS URL rewriting ---------- */
console.log('CSS rewriting');
{
  const css = S.rewriteCSS('a{background:url(../img/a.png)} @import "https://cdn.example/a.css";', 'https://example.com/css/site.css');
  ok(css.includes('url(/~https:example.com/img/a.png)'), 'relative CSS url() resolves against stylesheet URL');
  ok(css.includes('@import "/~https:cdn.example/a.css"'), 'absolute CSS @import is proxified');
  ok(S.rewriteCSS('a{background:url(data:image/png;base64,abc)}', 'https://example.com/a.css').includes('data:image/png;base64,abc'), 'data URLs remain unchanged');
}

/* ---------- cookie jar ---------- */
console.log('cookies');
{
  const j = new S.Jar(), u = new URL('https://a.example.com/x/y');
  j.add('s=1; Path=/; HttpOnly', u); j.add('d=2; Domain=example.com; Path=/', u); j.add('p=3; Path=/x', u); j.add('sec=4; Secure', u);
  ok(/^p=3/.test(j.header(new URL('https://a.example.com/x/y'))), 'longest path first');
  ok(!j.header(new URL('https://a.example.com/x/y'), Date.now(), true).includes('s=1'), 'HttpOnly hidden from script');
  ok(j.header(new URL('https://b.example.com/')).includes('d=2'), 'domain cookie sent to sibling');
  ok(!j.header(new URL('https://b.example.com/')).includes('s=1'), 'host-only cookie not sent to sibling');
  ok(!j.header(new URL('http://a.example.com/')).includes('sec='), 'Secure cookie not sent over http');
  ok(!j.add('bad=1; Domain=other.com', u), 'foreign Domain rejected');
  j.add('d=gone; Domain=example.com; Max-Age=0', u);   // default path /x: different cookie identity, must NOT delete d (Path=/)
  ok(j.header(new URL('https://b.example.com/')).includes('d=2'), 'deletion with a different path does not delete');
  j.add('d=gone; Domain=example.com; Path=/; Max-Age=0', u);
  ok(!j.header(new URL('https://b.example.com/')).includes('d='), 'Max-Age=0 with matching name/domain/path deletes');
}

/* ---------- cache policy ---------- */
console.log('cache policy');
{
  const H = o => ({ get: k => o[k] });
  eq(S.fresh(H({ 'cache-control': 'no-store' })), null, 'no-store');
  eq(S.fresh(H({ 'cache-control': 'private, max-age=60' })), null, 'private is not shareable');
  eq(S.fresh(H({ 'cache-control': 'max-age=60', vary: 'Cookie' })), null, 'Vary: Cookie');
  eq(S.fresh(H({ 'cache-control': 'max-age=60', vary: 'Origin' })), null, 'Vary: Origin is not safe for the shared cache');
  eq(S.fresh(H({ 'cache-control': 'max-age=60', vary: 'Accept-Encoding, Origin' })), null, 'mixed Vary with Origin is not shared');
  ok(S.fresh(H({ 'cache-control': 'max-age=60', vary: 'Accept-Encoding' })).until > Date.now(), 'max-age, Vary: Accept-Encoding ok');
  ok(S.fresh(H({ etag: '"x"' })).et === '"x"', 'etag-only is revalidatable');
}

/* ---------- JS rewriter vs acorn AST oracle ---------- */
console.log('js rewriter (oracle = acorn AST)');
function parse(src) {
  for (const st of ['script', 'module']) { try { return acorn.parse(src, { ecmaVersion: 'latest', sourceType: st, allowHashBang: true }); } catch (e) { /* next */ } }
  return null;
}
function expected(ast) {
  const s = new Set();
  walk.full(ast, n => {
    if (n.type !== 'MemberExpression') return;
    if (!n.computed && n.property.type === 'Identifier' && n.property.name === 'location') s.add(n.property.start);
    if (n.object.type === 'Identifier' && n.object.name === 'location') s.add(n.object.start);
  });
  return s;
}
const unit = [
  ['window.location.href', 'window.__sl.href'], ['location.href=1', '__ssW(location).href=1'], ['location', 'location'],
  ['"location.href"', '"location.href"'], ['// location.x\nlocation.y', '// location.x\n__ssW(location).y'], ['/location.x/.test(a)', '/location.x/.test(a)'],
  ['a=`${location.href} location.x`', 'a=`${__ssW(location).href} location.x`'], ['({location:1}).location', '({location:1}).__sl'],
  ['var {location}=w; location.x', 'var {location}=w; __ssW(location).x'], ['a?.location?.href', 'a?.__sl?.href'], ['location?.href', '__ssW(location)?.href'],
  ['x = a / location.b / c', 'x = a / __ssW(location).b / c'], ['if(x)/location.a/.test(y)', 'if(x)/location.a/.test(y)'], ['a.b\n/location.x/g', 'a.b\n/__ssW(location).x/g'], ['a.b;\n/location.x/g.test(y)', 'a.b;\n/location.x/g.test(y)'],
  ['document.location=1', 'document.__sl=1'], ['location[k]', '__ssW(location)[k]'], ['mylocation.x; location2.x', 'mylocation.x; location2.x'],
];
for (const [i, o] of unit) eq(S.rewriteJS(i), o, 'unit: ' + JSON.stringify(i));

const corpus = [
  '/usr/share/javascript/jquery/jquery.js',
  '/opt/npm-tools/node_modules/react-dom/cjs/react-dom-client.development.js',
  '/opt/npm-tools/node_modules/react-dom/cjs/react-dom-profiling.development.js',
  '/opt/npm-tools/node_modules/mermaid/dist/mermaid.js',
  '/opt/npm-tools/node_modules/mermaid/dist/mermaid.min.js',
  '/opt/npm-tools/node_modules/@zenuml/core/dist/zenuml.js',
  '/opt/npm-tools/node_modules/html-to-image/dist/html-to-image.js',
  '/opt/npm-tools/node_modules/playwright-core/lib/coreBundle.js',
  '/opt/npm-tools/node_modules/playwright-core/lib/vite/htmlReport/report.js',
  '/opt/npm-tools/node_modules/playwright-core/lib/vite/traceViewer/uiMode.CU5KtEkS.js',
  '/usr/local/lib/python3.12/dist-packages/material/templates/assets/javascripts/bundle.d7400e89.min.js',
].filter(f => fs.existsSync(f));
let bytes = 0, tScan = 0, tAcorn = 0, tot = { exp: 0, act: 0, miss: 0, extra: 0, skipped: 0, brokeParse: 0 };
for (const f of corpus) {
  const src = fs.readFileSync(f, 'utf8');
  let t = process.hrtime.bigint(); const ast = parse(src); const dAcorn = Number(process.hrtime.bigint() - t) / 1e6;
  if (!ast) { tot.skipped++; console.log('  skip (original does not parse):', f.split('/').pop()); continue; }
  t = process.hrtime.bigint(); const e = S.scanJS(src); const dScan = Number(process.hrtime.bigint() - t) / 1e6;
  bytes += src.length; tScan += dScan; tAcorn += dAcorn;
  const exp = expected(ast), act = new Set(); for (let k = 0; k < e.length; k += 3) act.add(e[k]);
  const miss = [...exp].filter(x => !act.has(x)), extra = [...act].filter(x => !exp.has(x));
  tot.exp += exp.size; tot.act += act.size; tot.miss += miss.length; tot.extra += extra.length;
  if (!parse(S.rewriteJS(src))) { tot.brokeParse++; console.log('  FAIL: rewritten output no longer parses:', f); fails++; }
  console.log('  ' + f.split('/').pop().padEnd(34), (src.length / 1024 | 0) + ' KB', 'expected', exp.size, 'edits', act.size, 'missed', miss.length, 'extra', extra.length);
  for (const x of miss.slice(0, 3)) console.log('     missed:', JSON.stringify(src.slice(Math.max(0, x - 30), x + 30)));
  for (const x of extra.slice(0, 3)) console.log('     extra :', JSON.stringify(src.slice(Math.max(0, x - 30), x + 30)));
}
ok(corpus.length > 0, 'corpus found');
ok(tot.miss === 0, 'oracle: ' + tot.miss + ' missed rewrites');
ok(tot.extra === 0, 'oracle: ' + tot.extra + ' spurious rewrites');
console.log('  total: expected', tot.exp, 'edits', tot.act, 'missed', tot.miss, 'extra', tot.extra, 'unparseable originals', tot.skipped);
if (bytes) {
  const mb = bytes / 1048576;
  console.log('  speed (parsed files only, ' + mb.toFixed(1) + ' MB): scanJS ' + (mb / (tScan / 1000)).toFixed(0) + ' MB/s,  acorn.parse ' + (mb / (tAcorn / 1000)).toFixed(0) + ' MB/s  (reference only; NOT a Scramjet/Ultraviolet comparison)');
}
console.log('\n' + passes + ' passed, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
