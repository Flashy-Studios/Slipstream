/* Slipstream page runtime.
 * Maps page-origin URL APIs into this explicitly configured Slipstream deployment.
 * The proxy server remains responsible for authorization and upstream safety.
 */
(function (g) {
  'use strict';
  if (!g.Slip || g.SlipstreamClient) return;
  const S = g.Slip;
  const native = {
    fetch: g.fetch,
    open: g.open,
    XHROpen: g.XMLHttpRequest && g.XMLHttpRequest.prototype.open,
    WebSocket: g.WebSocket,
    sendBeacon: g.navigator && g.navigator.sendBeacon,
    localStorage: (() => { try { return g.localStorage; } catch (_) { return null; } })(),
    sessionStorage: (() => { try { return g.sessionStorage; } catch (_) { return null; } })()
  };

  // The browser shell needs profile-wide keys, while upstream page scripts keep
  // their site-partitioned Storage views below. Only the browser UI namespace is
  // available through this narrow bridge.
  function makeBrowserStorage(storage) {
    return Object.freeze({
      getItem(key) {
        if (typeof key !== 'string' || !key.startsWith('sl:browser:')) return null;
        try { return storage ? storage.getItem(key) : null; } catch (_) { return null; }
      },
      setItem(key, value) {
        if (typeof key !== 'string' || !key.startsWith('sl:browser:')) return;
        try { if (storage) storage.setItem(key, String(value)); } catch (_) {}
      },
      removeItem(key) {
        if (typeof key !== 'string' || !key.startsWith('sl:browser:')) return;
        try { if (storage) storage.removeItem(key); } catch (_) {}
      }
    });
  }
  try {
    Object.defineProperty(g, '__slBrowserStorage', {
      configurable: true,
      enumerable: false,
      value: Object.freeze({
        local: makeBrowserStorage(native.localStorage),
        session: makeBrowserStorage(native.sessionStorage)
      })
    });
  } catch (_) { /* The browser UI falls back to the page's available Storage view. */ }

  const decodeCurrent = () => S.decode(g.location.pathname, g.location.search);
  const current = () => decodeCurrent() || g.location.href;
  const currentBase = () => {
    try {
      if (g.document && g.document.baseURI) {
        const base = new URL(g.document.baseURI);
        const decoded = S.decode(base.pathname, base.search);
        if (decoded) return decoded;
      }
    } catch (_) { /* Fall back to the document URL. */ }
    return current();
  };
  const siteKey = () => {
    try { return new URL(current()).origin; }
    catch (_) { return 'invalid'; }
  };

  // Translate either an ordinary web URL or an already-proxied URL. Same-origin
  // /~ and /sl paths are already in Slipstream's namespace and must not be encoded twice.
  function mapURL(value, websocket) {
    const raw = value && typeof value === 'object' && 'url' in value ? value.url : String(value);
    if (/^(?:data:|blob:|javascript:|mailto:|tel:|about:)/i.test(raw)) return raw;
    let browserURL;
    try { browserURL = new URL(raw, g.location.href); } catch (_) { return raw; }
    let mapped;
    const explicitProxyPath = /^\/(?:~|sl\/)/.test(raw);
    const absoluteSameOriginProxy = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) &&
      browserURL.origin === g.location.origin &&
      (browserURL.pathname.startsWith('/~') || browserURL.pathname.startsWith('/sl/'));
    if (explicitProxyPath || absoluteSameOriginProxy) {
      mapped = browserURL;
      if (websocket && browserURL.pathname.startsWith('/~')) {
        const decoded = S.decode(browserURL.pathname, browserURL.search);
        if (decoded) {
          let real;
          try { real = new URL(decoded); } catch (_) { return raw; }
          if (real.protocol === 'http:') real.protocol = 'ws:';
          else if (real.protocol === 'https:') real.protocol = 'wss:';
          const encoded = S.encode(real.href);
          if (encoded) mapped = new URL(encoded, g.location.origin);
        }
      }
    } else {
      let real;
      try { real = new URL(raw, currentBase()); } catch (_) { return raw; }
      if (websocket) {
        if (real.protocol === 'http:') real.protocol = 'ws:';
        else if (real.protocol === 'https:') real.protocol = 'wss:';
        if (real.protocol !== 'ws:' && real.protocol !== 'wss:') return raw;
      }
      const encoded = S.encode(real.href, currentBase());
      if (!encoded) return raw;
      mapped = new URL(encoded, g.location.origin);
    }
    if (websocket) mapped.protocol = g.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return mapped.href;
  }
  const encodeTarget = value => {
    const mapped = mapURL(value, false);
    const u = new URL(mapped, g.location.href);
    return u.pathname + u.search + u.hash;
  };
  function announceFrameURL() {
    try {
      if (g.parent && g.parent !== g) g.parent.postMessage({type:'sl:frame-url',url:current()+g.location.hash},g.location.origin);
    } catch (_) {}
  }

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

  // The core's tokenizer rewrites object.location to object.__sl. This accessor
  // returns the virtual location for Window/Document and preserves other objects.
  try {
    if (!Object.prototype.hasOwnProperty.call(Object.prototype, '__sl')) {
      Object.defineProperty(Object.prototype, '__sl', {
        configurable: true,
        get() {
          if (this === g || this === g.document) return virtualLocation;
          return this != null && 'location' in Object(this)
            ? Reflect.get(this, 'location') : undefined;
        },
        set(value) {
          if (this === g || this === g.document) virtualLocation.href = value;
          else if (this != null) Reflect.set(this, 'location', value);
        }
      });
    }
    Object.defineProperty(g, '__sl', {
      configurable: true,
      get: () => virtualLocation,
      set: value => { virtualLocation.href = value; }
    });
    Object.defineProperty(g.document, '__sl', {
      configurable: true,
      get: () => virtualLocation,
      set: value => { virtualLocation.href = value; }
    });
  } catch (_) { /* Hardened pages may prohibit prototype or Window properties. */ }
  g.__ssW = value => value === g.location || value === g.document.location ? virtualLocation : value;

  // Partition Web Storage because all proxied sites share the proxy's browser origin.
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
  } catch (_) { /* Storage may be disabled or locked by browser policy. */ }

  // Expose only the current site's non-HttpOnly cookies to page scripts.
  const cookieJar = new S.Jar();
  function activeController() {
    return g.navigator && g.navigator.serviceWorker && g.navigator.serviceWorker.controller;
  }
  if (g.navigator && g.navigator.serviceWorker) {
    g.navigator.serviceWorker.addEventListener('message', event => {
      const data = event.data || {};
      if (data.type === 'sl:cookie-state' && Array.isArray(data.cookies)) {
        cookieJar.m.clear();
        cookieJar.load(data.cookies);
      }
    });
  }
  try {
    Object.defineProperty(g.document, 'cookie', {
      configurable: true,
      get() {
        try { return cookieJar.header(new URL(current()), Date.now(), true); }
        catch (_) { return ''; }
      },
      set(value) {
        try {
          const url = new URL(current());
          cookieJar.add(String(value), url, Date.now(), true);
          const controller = activeController();
          if (controller) controller.postMessage({ type: 'sl:set-cookie', value: String(value), url: url.href });
        } catch (_) { /* Invalid cookie writes are ignored. */ }
      }
    });
  } catch (_) { /* Native document.cookie remains available if it cannot be wrapped. */ }

  // History/navigation methods need the real site URL, not the proxy's shared origin.
  if (g.history) {
    for (const method of ['pushState', 'replaceState']) {
      const original = g.history[method];
      if (typeof original === 'function') {
        g.history[method] = function (state, title, url) {
          const result=original.call(this,state,title,url==null?url:encodeTarget(url));
          announceFrameURL();
          return result;
        };
      }
    }
  }

  // Map programmatic requests before the browser performs origin/CORS checks. All
  // mapped network requests terminate at this Slipstream origin and are authorized
  // by the server's configured authorize callback when one is supplied.
  if (typeof native.fetch === 'function') {
    g.fetch = function (input, init) {
      const raw = input instanceof g.Request ? input.url : input;
      const mapped = mapURL(raw, false);
      if (input instanceof g.Request && mapped !== input.url) {
        return native.fetch.call(this, new g.Request(mapped, input), init);
      }
      return native.fetch.call(this, input instanceof g.Request ? input : mapped, init);
    };
  }
  if (native.XHROpen) {
    g.XMLHttpRequest.prototype.open = function () {
      const args = Array.from(arguments);
      args[1] = mapURL(args[1], false);
      return native.XHROpen.apply(this, args);
    };
  }
  if (typeof native.WebSocket === 'function') {
    function SlipstreamWebSocket(url, protocols) {
      const mapped = new URL(mapURL(url, true));
      const real = S.decode(mapped.pathname, mapped.search);
      if (real) {
        try {
          const upstream = new URL(real);
          const cookie = cookieJar.header(upstream, Date.now(), true);
          if (cookie) mapped.searchParams.set('__slc', cookie);
        } catch (_) {}
      }
      return protocols === undefined ? new native.WebSocket(mapped.href) : new native.WebSocket(mapped.href, protocols);
    }
    SlipstreamWebSocket.prototype = native.WebSocket.prototype;
    try { Object.setPrototypeOf(SlipstreamWebSocket, native.WebSocket); } catch (_) {}
    g.WebSocket = SlipstreamWebSocket;
  }
  for (const name of ['Worker', 'SharedWorker']) {
    const Original = g[name];
    if (typeof Original !== 'function') continue;
    function SlipstreamWorker(url, options) {
      const mapped = mapURL(url, false);
      return options === undefined ? new Original(mapped) : new Original(mapped, options);
    }
    SlipstreamWorker.prototype = Original.prototype;
    try { Object.setPrototypeOf(SlipstreamWorker, Original); } catch (_) {}
    g[name] = SlipstreamWorker;
  }
  if (g.navigator && g.navigator.serviceWorker) {
    try {
      Object.defineProperty(g.navigator.serviceWorker, 'register', {
        configurable: true,
        value() {
          return Promise.reject(new DOMException(
            'Service-worker registration is managed by Slipstream for proxied pages.',
            'SecurityError'
          ));
        }
      });
    } catch (_) { /* The browser may expose a non-configurable method. */ }
  }
  if (typeof native.open === 'function') {
    g.open = function (url) {
      if(url==null)return null;
      try{g.location.assign(mapURL(url,false));}catch(_){}
      return null;
    };
  }
  if (typeof g.addEventListener==='function') g.addEventListener('popstate',announceFrameURL);
  if (native.sendBeacon && g.navigator) {
    try {
      g.navigator.sendBeacon = function (url, data) {
        return native.sendBeacon.call(this, mapURL(url, false), data);
      };
    } catch (_) { /* Some browsers expose a non-writable method. */ }
  }

  g.SlipstreamClient = Object.freeze({
    version: '0.2.0',
    location: virtualLocation,
    encode: encodeTarget,
    mapURL,
    decode: decodeCurrent,
    site: siteKey,
    base: currentBase
  });
})(typeof window !== 'undefined' ? window : self);
