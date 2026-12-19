/*! Slipstream core. Runs in the service worker, the page and Node. No dependencies. */
(function (G) {
'use strict';
const P = '/~';

/* ---------- URL codec: /~https:host/path?query  <->  https://host/path?query ----------
   The site is ONE path segment: a stray "../" can never climb into the prefix (it lands on a
   root-relative path that the service worker repairs), and proxies that merge slashes
   (nginx default) cannot corrupt it. No XOR/base64 pass: the codec is two string splices. */
const DEC = /^\/~(https?|wss?):([^\/?#]+)(.*)$/;
const SITE = /^\/~(?:https?|wss?):[^\/?#]+/;
function decode(pathname, search) {
  const m = DEC.exec(pathname);
  return m ? m[1] + '://' + m[2] + (m[3] || '/') + (search || '') : null;
}
function encode(real, base) {
  let u; try { u = new URL(real, base); } catch (e) { return null; }
  const p = u.protocol;
  return p === 'http:' || p === 'https:' || p === 'ws:' || p === 'wss:' ? P + p + u.host + u.pathname + u.search + u.hash : null;
}
function siteOf(pathname) { const m = SITE.exec(pathname); return m ? m[0] : null; }
// Cookies travel as "byte strings" (one char per byte) so they survive headers untouched.
const s2b = s => { try { return unescape(encodeURIComponent(s)); } catch (e) { return s; } };
const b2s = s => { try { return decodeURIComponent(escape(s)); } catch (e) { return s; } };

/* ---------- streaming HTML rewriter ----------
   Works on latin1 "byte strings", so any ASCII-compatible charset passes through untouched and no
   decode/encode pass is needed. Navigation targets, common resource attributes, CSS URLs,
   SRI and CSP/referrer metas are handled here; inline scripts use the JS tokenizer. */
const TARGET = new Set(['a', 'area', 'form', 'iframe', 'frame', 'base', 'meta', 'link', 'script', 'img', 'source', 'video', 'audio', 'track', 'embed', 'object', 'input', 'button', 'image', 'use']);
const RAWS = { script: /<\/script(?=[\s\/>])/gi, style: /<\/style(?=[\s\/>])/gi, textarea: /<\/textarea(?=[\s\/>])/gi, title: /<\/title(?=[\s\/>])/gi };
const ATTR = /([^\s"'>\/=]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const JS_TYPE = /^(?:|module|(?:text|application)\/(?:x-)?(?:java|ecma)script)$/i;
const TAGRE = /<([a-zA-Z][^\s\/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/y;
const CHARSET = /charset\s*=|http-equiv\s*=\s*["']?\s*content-type/i;

function px(v, c) {
  const t = v.trim();
  if (!t || /^(?:#|data:|blob:|javascript:|mailto:|tel:|about:|sms:)/i.test(t)) return v;
  const mapped = encode(t, c.base);
  if (!mapped) return v;
  const left = v.slice(0, v.indexOf(t)), right = v.slice(v.indexOf(t) + t.length);
  return left + mapped + right;
}

function rewriteCSS(src, base) {
  const rewrite = value => px(value, { base });
  let out = String(src).replace(/url\(\s*(?:(["'])(.*?)\1|([^)]*?))\s*\)/gi, (all, quote, quoted, bare) => {
    const value = quote !== undefined ? quoted : bare.trim();
    const mapped = rewrite(value);
    return 'url(' + (quote || '') + mapped + (quote || '') + ')';
  });
  out = out.replace(/(@import\s+)(["'])(.*?)\2/gi, (all, prefix, quote, value) => prefix + quote + rewrite(value) + quote);
  return out;
}

function rewriteSrcset(value, context) {
  const out = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && (value.charCodeAt(i) <= 32 || value[i] === ',')) i++;
    if (i >= value.length) break;
    const start = i, isData = /^data:/i.test(value.slice(i));
    while (i < value.length && value.charCodeAt(i) > 32 && (isData || value[i] !== ',')) i++;
    const url = value.slice(start, i);
    const descStart = i;
    while (i < value.length && value[i] !== ',') i++;
    out.push(px(url, context) + value.slice(descStart, i));
    if (value[i] === ',') i++;
  }
  return out.join(',');
}

function fixAttrs(name, s, c) {
  let isJS = true, hasSrc = false, refresh = false;
  if (name === 'meta') {
    if (/(?:http-equiv|name)\s*=\s*["']?\s*(?:content-security-policy|x-frame-options|referrer)/i.test(s)) return null;
    refresh = /http-equiv\s*=\s*["']?\s*refresh/i.test(s);
  }
  const attrs = s.replace(ATTR, (m, n, eq, dq, sq, uq) => {
    const v = dq !== undefined ? dq : sq !== undefined ? sq : uq;
    if (v === undefined) return m;
    const k = n.toLowerCase();
    let nv = v;
    if (k === 'href') {
      if (name === 'a' || name === 'area' || name === 'base' || name === 'link' || name === 'image' || name === 'use') {
        nv = px(v, c);
        if (name === 'base' && !c.baseSet) {
          try { c.base = new URL(v, c.base).href; c.baseSet = true; } catch (_) { /* Keep the prior base URL. */ }
        }
      }
    } else if (k === 'action' || k === 'formaction') nv = px(v, c);
    else if ((k === 'target' || k === 'formtarget') && /^(?:a|area|form|input|button|base)$/.test(name)) nv = '_self';
    else if (k === 'src') {
      nv = px(v, c);
      if (name === 'script') hasSrc = true;
    } else if (k === 'poster' || k === 'data' || k === 'cite' || k === 'background' || k === 'xlink:href') nv = px(v, c);
    else if (k === 'srcset') nv = rewriteSrcset(v, c);
    else if (k === 'style') nv = rewriteCSS(v, c.base);
    else if (k === 'integrity') { if (name === 'script' || name === 'link') return ''; }
    else if (k === 'type') { if (name === 'script') isJS = JS_TYPE.test(v.trim()); }
    else if (k === 'content') { if (refresh) nv = v.replace(/(;\s*url\s*=\s*['"]?)(\S+)/i, (_, a, u) => a + px(u, c)); }
    if (nv === v) return m;
    const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '';
    return n + eq + q + nv + q;
  });
  return { attrs, rw: name === 'script' && isJS && !hasSrc };
}

function htmlRewriter(o) {
  const B = new URL(o.base), ctx = { base: B.href, baseSet: false };
  const head = o.head || '', js = o.js || (x => x), css = o.css || (x => rewriteCSS(x, ctx.base));
  let buf = '', raw = null, pend = !!head;

  function startTag(m) {
    const name = m[1].toLowerCase();
    let tag = m[0], pre = '', post = '', rw = false;
    if (pend) {                       // inject after <meta charset>, else before the first real tag
      if (name === 'meta') { if (CHARSET.test(m[2])) { pend = false; post = head; } }
      else if (name !== 'html' && name !== 'head') { pend = false; pre = head; }
    }
    if (TARGET.has(name)) {
      const r = fixAttrs(name, m[2], ctx);
      if (r === null) return pre + post;
      tag = '<' + m[1] + r.attrs + '>';
      rw = r.rw;
    }
    if (RAWS[name]) raw = { name, re: RAWS[name], rewrite: name === 'script' && rw ? js : name === 'style' ? css : null, scan: 0 };
    return pre + tag + post;
  }

  function run(final) {
    let out = '', pos = 0;
    const n = buf.length;
    while (pos < n) {
      if (raw) {
        raw.re.lastIndex = Math.max(pos, raw.scan);
        const m = raw.re.exec(buf);
        if (m) { const b = buf.slice(pos, m.index); out += raw.rewrite ? raw.rewrite(b) : b; pos = m.index; raw = null; continue; }
        if (final) { out += buf.slice(pos); pos = n; break; }
        if (raw.rewrite) { raw.scan = Math.max(pos, n - 10); break; }
        const keep = n - (raw.name.length + 3);
        if (keep > pos) { out += buf.slice(pos, keep); pos = keep; }
        break;
      }
      const lt = buf.indexOf('<', pos);
      if (lt < 0) { out += buf.slice(pos); pos = n; break; }
      if (lt > pos) { out += buf.slice(pos, lt); pos = lt; }
      if (lt + 1 >= n) { if (final) { out += '<'; pos = n; } break; }
      const c = buf.charCodeAt(lt + 1);
      if (c === 33) {
        if (!final && n - lt < 4) break;
        let end;
        if (buf.startsWith('<!--', lt)) { const e = buf.indexOf('-->', lt + 4); end = e < 0 ? -1 : e + 3; }
        else { const e = buf.indexOf('>', lt); end = e < 0 ? -1 : e + 1; }
        if (end < 0) { if (final) { out += buf.slice(lt); pos = n; } break; }
        out += buf.slice(lt, end); pos = end; continue;
      }
      if (c === 47 || c === 63) {
        const e = buf.indexOf('>', lt);
        if (e < 0) { if (final) { out += buf.slice(lt); pos = n; } break; }
        if (pend && c === 47 && /^<\/(?:head|body|html)/i.test(buf.substr(lt, 7))) { out += head; pend = false; }
        out += buf.slice(lt, e + 1); pos = e + 1; continue;
      }
      if ((c | 32) >= 97 && (c | 32) <= 122) {
        TAGRE.lastIndex = lt;
        const m = TAGRE.exec(buf);
        if (!m) { if (final) { out += buf.slice(lt); pos = n; } break; }
        out += startTag(m); pos = lt + m[0].length; continue;
      }
      out += '<'; pos = lt + 1;
    }
    buf = buf.slice(pos);
    if (raw) raw.scan = Math.max(0, raw.scan - pos);
    return out;
  }
  return { write(s) { buf += s; return run(false); }, end() { const r = run(true); buf = ''; return r; } };
}

/* ---------- tokenizer-based JS rewriter (no AST) ----------
   Only two rewrites, both safe at runtime even when a local variable is called `location`:
     x.location        ->  x.__sl              (Object.prototype accessor from client.js; identity for non-window objects)
     location.href ... ->  __ssW(location).href (__ssW(v) returns the shim only if v is the real Location)
   Strings, comments, regex literals and template literals are skipped. */
const NONE = [];
const KW = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'extends', 'if', 'while', 'for', 'with', 'var', 'let', 'const', 'function', 'class', 'import', 'export']);
const RX_AFTER = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '=>', ')c', '...', 'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'extends']);
const EXPR_BRACE = new Set(['(', '[', ',', '=', ':', '?', '+', '-', '*', '/', '%', '!', '~', '&', '|', '^', '<', '>', '...', 'return', 'typeof', 'void', 'delete', 'in', 'instanceof', 'throw', 'yield', 'await', 'case', 'of', 'var', 'let', 'const']);
const idStart = c => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 36 || c === 95 || c > 127 || c === 92 || c === 35;
const idPart = c => idStart(c) || (c >= 48 && c <= 57);

function scanJS(src) {
  if (src.indexOf('location') < 0) return NONE;
  const n = src.length, edits = [], braces = [], parens = [];
  let i = 0, prev = '';
  if (src.charCodeAt(0) === 35 && src.charCodeAt(1) === 33) { i = src.indexOf('\n'); if (i < 0) i = n; }

  const tplScan = j => {
    for (; j < n; j++) {
      const d = src.charCodeAt(j);
      if (d === 92) j++;
      else if (d === 96) { prev = 'v'; return j + 1; }
      else if (d === 36 && src.charCodeAt(j + 1) === 123) { braces.push('t'); prev = '{'; return j + 2; }
    }
    return n;
  };
  const scanRegex = j => {
    let k = j + 1, cls = false;
    for (; k < n; k++) {
      const d = src.charCodeAt(k);
      if (d === 92) k++;
      else if (d === 10 || d === 13) return -1;
      else if (cls) { if (d === 93) cls = false; }
      else if (d === 91) cls = true;
      else if (d === 47) break;
    }
    if (k >= n) return -1;
    k++;
    while (k < n && idPart(src.charCodeAt(k))) k++;
    return k;
  };

  while (i < n) {
    const c = src.charCodeAt(i);
    if (c <= 32) { i++; continue; }
    if (idStart(c)) {
      let j = i + 1;
      while (j < n && idPart(src.charCodeAt(j))) j++;
      let tok = 'id';
      const afterDot = prev === '.' || prev === '?.';
      if (j - i === 8 && src.startsWith('location', i)) {
        if (afterDot) edits.push(i, j, '__sl');
        else {
          let k = j;
          while (k < n && src.charCodeAt(k) <= 32) k++;
          const d = src.charCodeAt(k), e = src.charCodeAt(k + 1);
          if (d === 91 || (d === 46 && e !== 46) || (d === 63 && e === 46 && !(src.charCodeAt(k + 2) >= 48 && src.charCodeAt(k + 2) <= 57))) edits.push(i, j, '__ssW(location)');
        }
      } else if (!afterDot && j - i >= 2 && j - i <= 10) {
        const w = src.slice(i, j);
        if (KW.has(w)) tok = w;
      }
      prev = tok; i = j; continue;
    }
    if (c >= 48 && c <= 57) {
      let j = i + 1, dot = false;
      for (; j < n; j++) {
        const d = src.charCodeAt(j);
        if ((d >= 48 && d <= 57) || (d >= 97 && d <= 122) || (d >= 65 && d <= 90) || d === 95) continue;
        if (d === 46 && !dot && src.charCodeAt(j + 1) >= 48 && src.charCodeAt(j + 1) <= 57) { dot = true; continue; }
        break;
      }
      prev = 'v'; i = j; continue;
    }
    if (c === 34 || c === 39) {
      let j = i + 1;
      for (; j < n; j++) {
        const d = src.charCodeAt(j);
        if (d === c) { j++; break; }
        if (d === 92) j++;
        else if (d === 10 || d === 13) break;
      }
      prev = 'v'; i = j; continue;
    }
    if (c === 96) { i = tplScan(i + 1); continue; }
    if (c === 47) {
      const d = src.charCodeAt(i + 1);
      if (d === 47) { const e = src.indexOf('\n', i); i = e < 0 ? n : e; continue; }
      if (d === 42) { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
      if (RX_AFTER.has(prev)) { const e = scanRegex(i); if (e > 0) { prev = 'v'; i = e; continue; } }
      prev = '/'; i += d === 61 ? 2 : 1; continue;
    }
    switch (c) {
      case 46:
        if (src.charCodeAt(i + 1) === 46 && src.charCodeAt(i + 2) === 46) { prev = '...'; i += 3; }
        else if (src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57) { prev = 'v'; i += 2; while (i < n && idPart(src.charCodeAt(i))) i++; }
        else { prev = '.'; i++; }
        break;
      case 63:
        if (src.charCodeAt(i + 1) === 46 && !(src.charCodeAt(i + 2) >= 48 && src.charCodeAt(i + 2) <= 57)) { prev = '?.'; i += 2; }
        else { prev = '?'; i += src.charCodeAt(i + 1) === 63 ? 2 : 1; }
        break;
      case 61:
        if (src.charCodeAt(i + 1) === 62) { prev = '=>'; i += 2; }
        else { prev = '='; i += src.charCodeAt(i + 1) === 61 ? (src.charCodeAt(i + 2) === 61 ? 3 : 2) : 1; }
        break;
      case 43: case 45:
        if (src.charCodeAt(i + 1) === c) { prev = 'v'; i += 2; } else { prev = String.fromCharCode(c); i++; }
        break;
      case 40: parens.push(prev); prev = '('; i++; break;
      case 41: { const k = parens.pop(); prev = k === 'if' || k === 'while' || k === 'for' || k === 'with' ? ')c' : ')'; i++; break; }
      case 123: braces.push(!EXPR_BRACE.has(prev)); prev = '{'; i++; break;
      case 125: {
        const b = braces.pop();
        if (b === 't') { i = tplScan(i + 1); break; }
        prev = b === false ? '}e' : '}'; i++; break;
      }
      case 93: prev = ']'; i++; break;
      default: prev = String.fromCharCode(c); i++;
    }
  }
  return edits;
}
function rewriteJS(src) {
  const e = scanJS(src);
  if (!e.length) return src;
  let out = '', last = 0;
  for (let k = 0; k < e.length; k += 3) { out += src.slice(last, e[k]) + e[k + 2]; last = e[k + 1]; }
  return out + src.slice(last);
}

/* ---------- cookie jar (RFC 6265, simplified: no SameSite, no public-suffix list) ---------- */
class Jar {
  constructor() { this.m = new Map(); }
  add(str, url, now = Date.now(), fromScript = false) {
    const parts = str.split(';'), kv = parts[0], eq = kv.indexOf('=');
    if (eq < 1) return false;
    const c = { name: kv.slice(0, eq).trim(), value: kv.slice(eq + 1).trim(), path: '', domain: '', hostOnly: true, secure: false, httpOnly: false, exp: 0, t: now };
    const host = url.hostname.toLowerCase();
    let maxAge = null, expires = null, dom = '';
    for (let i = 1; i < parts.length; i++) {
      const p = parts[i], j = p.indexOf('=');
      const k = (j < 0 ? p : p.slice(0, j)).trim().toLowerCase(), v = j < 0 ? '' : p.slice(j + 1).trim();
      if (k === 'domain') dom = v.replace(/^\./, '').toLowerCase();
      else if (k === 'path') c.path = v;
      else if (k === 'max-age') { const x = parseInt(v, 10); if (!isNaN(x)) maxAge = x; }
      else if (k === 'expires') { const t = Date.parse(v); if (!isNaN(t)) expires = t; }
      else if (k === 'secure') c.secure = true;
      else if (k === 'httponly') c.httpOnly = !fromScript;
    }
    if (dom) {
      if (dom !== host && (!host.endsWith('.' + dom) || !dom.includes('.'))) return false;
      c.domain = dom; c.hostOnly = false;
    } else c.domain = host;
    if (c.secure && url.protocol !== 'https:' && url.protocol !== 'wss:') return false;
    if (c.path[0] !== '/') { const d = url.pathname, k = d.lastIndexOf('/'); c.path = k > 0 ? d.slice(0, k) : '/'; }
    c.exp = maxAge !== null ? (maxAge <= 0 ? 1 : now + maxAge * 1000) : expires !== null ? expires : 0;
    const key = c.domain + '\n' + c.path + '\n' + c.name;
    if (c.exp && c.exp <= now) this.m.delete(key);
    else { const old = this.m.get(key); if (old) c.t = old.t; this.m.set(key, c); }
    return true;
  }
  header(url, now = Date.now(), forScript = false) {
    const host = url.hostname.toLowerCase(), path = url.pathname || '/', https = url.protocol === 'https:' || url.protocol === 'wss:', list = [];
    for (const [key, c] of this.m) {
      if (c.exp && c.exp <= now) { this.m.delete(key); continue; }
      if ((c.secure && !https) || (forScript && c.httpOnly)) continue;
      if (c.hostOnly ? host !== c.domain : !(host === c.domain || host.endsWith('.' + c.domain))) continue;
      const cp = c.path;
      if (!(path === cp || (path.startsWith(cp) && (cp.endsWith('/') || path[cp.length] === '/')))) continue;
      list.push(c);
    }
    list.sort((a, b) => b.path.length - a.path.length || a.t - b.t);
    return list.map(c => c.name + '=' + c.value).join('; ');
  }
  dump() { return [...this.m.values()]; }
  load(a) { for (const c of a) this.m.set(c.domain + '\n' + c.path + '\n' + c.name, c); }
}

/* ---------- shared-cache policy for rewritten JS (used by the server's LRU) ----------
   h.get(name) -> string|undefined. Returns null when the response must not be reused. */
function fresh(h, now = Date.now()) {
  const cc = (h.get('cache-control') || '').toLowerCase();
  if (/(?:^|[\s,])(?:no-store|private)\b/.test(cc)) return null;
  for (const v of (h.get('vary') || '').toLowerCase().split(',')) { const t = v.trim(); if (t && t !== 'accept-encoding') return null; }
  const et = h.get('etag') || '', lm = h.get('last-modified') || '';
  let until = 0, m;
  if (!/(?:^|[\s,])no-cache\b/.test(cc)) {
    if ((m = /(?:^|[\s,])s-maxage=(\d+)/.exec(cc)) || (m = /(?:^|[\s,])max-age=(\d+)/.exec(cc))) until = now + m[1] * 1000 - (+h.get('age') || 0) * 1000;
    else if (h.get('expires')) { const t = Date.parse(h.get('expires')); if (t > now) until = t; }
  }
  return until || et || lm ? { until, et, lm } : null;
}

/* ---------- per-site localStorage/sessionStorage partition (all sites share one origin) ---------- */
function makeStore(s, pre) {
  const keys = () => { const p = pre(), r = []; for (let i = 0; i < s.length; i++) { const k = s.key(i); if (k.startsWith(p)) r.push(k.slice(p.length)); } return r; };
  const M = {
    getItem: k => s.getItem(pre() + k), setItem: (k, v) => s.setItem(pre() + k, v), removeItem: k => s.removeItem(pre() + k),
    key: i => { const k = keys()[i]; return k === undefined ? null : k; }, clear: () => keys().forEach(k => s.removeItem(pre() + k)),
  };
  return new Proxy(s, {
    get(t, k) { if (k === 'length') return keys().length; if (typeof k === 'symbol') return t[k]; if (k in M) return M[k]; const v = s.getItem(pre() + k); return v === null ? undefined : v; },
    set(t, k, v) { s.setItem(pre() + k, v); return true; },
    deleteProperty(t, k) { s.removeItem(pre() + k); return true; },
    has(t, k) { return k in M || k === 'length' || s.getItem(pre() + k) !== null; },
    ownKeys() { return keys(); },
    getOwnPropertyDescriptor(t, k) { const v = typeof k === 'string' ? s.getItem(pre() + k) : null; return v === null ? undefined : { value: v, writable: true, enumerable: true, configurable: true }; },
  });
}

/* ---------- virtual `location` for the page ----------
   env: { href(): real URL string, go(url, replace), hash(h), reload() } */
function makeLocation(env) {
  const U = () => new URL(env.href());
  const nav = (v, replace) => env.go(new URL(String(v), env.href()).href, replace);
  const L = {};
  const acc = (k, get, set) => Object.defineProperty(L, k, { get, set, enumerable: true, configurable: true });
  acc('href', () => env.href(), v => nav(v));
  acc('origin', () => U().origin);
  for (const k of ['protocol', 'host', 'hostname', 'port', 'pathname', 'search']) acc(k, () => U()[k], v => { const u = U(); u[k] = v; nav(u.href); });
  acc('hash', () => U().hash, v => env.hash(String(v)));
  const fn = (k, f) => Object.defineProperty(L, k, { value: f, enumerable: true, writable: true, configurable: true });
  fn('assign', v => nav(v)); fn('replace', v => nav(v, true)); fn('reload', () => env.reload()); fn('toString', () => env.href());
  Object.defineProperty(L, 'ancestorOrigins', { get: () => [], enumerable: true });
  Object.defineProperty(L, Symbol.toPrimitive, { value: () => env.href() });
  return L;
}

const api = { P, decode, encode, siteOf, s2b, b2s, htmlRewriter, scanJS, rewriteJS, rewriteCSS, Jar, fresh, makeStore, makeLocation };
if (typeof module !== 'undefined' && module.exports) module.exports = api; else G.Slip = api;
})(typeof self !== 'undefined' ? self : globalThis);
