/* Slipstream page runtime.
 * Intended for an explicitly configured, authorized Slipstream deployment.
 * The service worker handles same-origin proxy requests; this file supplies the
 * virtual Location and per-site Web Storage compatibility layer.
 */
(function (g) {
  'use strict';
  if (!g.Slip || g.SlipstreamClient) return;
  const S = g.Slip;
  const decodeCurrent = () => S.decode(g.location.pathname, g.location.search);
  const current = () => decodeCurrent() || g.location.href;
  const siteKey = () => {
    try { return new URL(current()).origin; }
    catch (_) { return 'invalid'; }
  };
  const encodeTarget = value => S.encode(String(value), current()) || String(value);
  const virtualLocation = S.makeLocation({
    href: current,
    go(url, replace) {
      const next = encodeTarget(url);
      if (replace) g.location.replace(next);
      else g.location.assign(next);
    },
    hash(value) {
      const u = new URL(g.location.href);
      u.hash = value;
      g.location.hash = u.hash;
    },
    reload() { g.location.reload(); }
  });

  // The core rewriter changes window.location/document.location to .__sl.
  // Preserve ordinary objects' own or inherited location values.
  try {
    if (!Object.prototype.hasOwnProperty.call(Object.prototype, '__sl')) {
      Object.defineProperty(Object.prototype, '__sl', {
        configurable: true,
        get() {
          if (this === g || this === g.document) return virtualLocation;
          return this != null && 'location' in Object(this)
            ? Reflect.get(this, 'location') : undefined;
        }
      });
    }
  } catch (_) { /* A hardened page may prohibit prototype extensions. */ }
  g.__ssW = function (value) {
    return value === g.location || value === g.document.location
      ? virtualLocation : value;
  };

  try {
    const prefix = () => '__sl:' + siteKey() + ':';
    const local = g.localStorage, session = g.sessionStorage;
    if (local) {
      const view = S.makeStore(local, prefix);
      Object.defineProperty(g, 'localStorage', { configurable: true, get: () => view });
    }
    if (session) {
      const view = S.makeStore(session, prefix);
      Object.defineProperty(g, 'sessionStorage', { configurable: true, get: () => view });
    }
  } catch (_) { /* Storage may be disabled or locked by the browser. */ }

  for (const method of ['pushState', 'replaceState']) {
    const original = g.history && g.history[method];
    if (typeof original === 'function') {
      g.history[method] = function (state, title, url) {
        return original.call(this, state, title,
          url == null ? url : encodeTarget(new URL(String(url), current()).href));
      };
    }
  }

  g.SlipstreamClient = Object.freeze({
    version: '0.1.0',
    location: virtualLocation,
    encode: encodeTarget,
    decode: decodeCurrent,
    site: siteKey
  });
})(typeof window !== 'undefined' ? window : self);
