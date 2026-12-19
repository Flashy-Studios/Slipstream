'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const S = require('./core.js');

function storage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key(i) { return [...values.keys()][i] ?? null; },
    getItem(k) { return values.has(String(k)) ? values.get(String(k)) : null; },
    setItem(k, v) { values.set(String(k), String(v)); },
    removeItem(k) { values.delete(String(k)); },
    clear() { values.clear(); }
  };
}

async function main() {
  const pageLocation = {
    href: 'http://proxy.test/~https:example.com/dir/page?x=1',
    origin: 'http://proxy.test',
    pathname: '/~https:example.com/dir/page',
    search: '?x=1',
    protocol: 'http:',
    host: 'proxy.test',
    hash: '',
    assign(value) { this.lastNavigation = value; },
    replace(value) { this.lastReplacement = value; },
    reload() { this.reloaded = true; }
  };
  const sentMessages = [], fetchCalls = [], beaconCalls = [], openCalls = [], frameMessages = [];
  const serviceWorker = {
    controller: { postMessage(value) { sentMessages.push(value); } },
    addEventListener(type, handler) { this[type] = handler; }
  };
  class FakeXHR {
    open() { this.openArgs = Array.from(arguments); }
  }
  class FakeWebSocket {
    constructor(url, protocols) { this.url = url; this.protocols = protocols; }
  }
  class FakeWorker {
    constructor(url, options) { this.url = url; this.options = options; }
  }
  const doc = {};
  const nativeLocalStorage = storage();
  const nativeSessionStorage = storage();
  const win = {
    Slip: S,
    location: pageLocation,
    document: doc,
    localStorage: nativeLocalStorage,
    sessionStorage: nativeSessionStorage,
    Request,
    URL,
    XMLHttpRequest: FakeXHR,
    WebSocket: FakeWebSocket,
    Worker: FakeWorker,
    navigator: {
      serviceWorker,
      sendBeacon(url, data) { beaconCalls.push({ url, data }); return true; }
    },
    parent: { postMessage(value, origin) { frameMessages.push({ value, origin }); } },
    addEventListener(type, handler) { this[type]=handler; },
    history: {
      pushState(state, title, url) {
        this.last = { state, title, url };
        if (url != null) {
          const next = new URL(url, pageLocation.href);
          pageLocation.href = next.href;
          pageLocation.pathname = next.pathname;
          pageLocation.search = next.search;
          pageLocation.hash = next.hash;
        }
      },
      replaceState(state, title, url) {
        this.last = { state, title, url };
        if (url != null) {
          const next = new URL(url, pageLocation.href);
          pageLocation.href = next.href;
          pageLocation.pathname = next.pathname;
          pageLocation.search = next.search;
          pageLocation.hash = next.hash;
        }
      }
    },
    fetch(input, init) {
      fetchCalls.push({ url: input instanceof Request ? input.url : String(input), init });
      return Promise.resolve({ ok: true });
    },
    open(url, target, features) { openCalls.push({ url, target, features }); return { opened: true }; }
  };
  win.window = win;

  vm.runInNewContext(
    require('node:fs').readFileSync(require('node:path').join(__dirname, 'client.js'), 'utf8'),
    { window: win, URL, Request, DOMException }
  );

  assert.equal(win.SlipstreamClient.version, '0.2.0');
  const browserStore = win.__slBrowserStorage;
  assert.ok(browserStore && browserStore.local && browserStore.session,
    'browser UI gets a dedicated storage bridge');
  browserStore.local.setItem('sl:browser:data:v1', 'shared-tabs');
  browserStore.session.setItem('sl:browser:tab-id', 'tab-one');
  assert.equal(nativeLocalStorage.getItem('sl:browser:data:v1'), 'shared-tabs',
    'browser UI data uses the underlying profile storage');
  assert.equal(nativeSessionStorage.getItem('sl:browser:tab-id'), 'tab-one',
    'browser tab identity uses the unpartitioned page session');
  assert.equal(browserStore.local.getItem('ordinary-site-key'), null,
    'browser storage bridge rejects non-browser keys');
  browserStore.local.setItem('ordinary-site-key', 'blocked');
  assert.equal(nativeLocalStorage.getItem('ordinary-site-key'), null,
    'browser storage bridge cannot write ordinary site keys');
  await win.fetch('/api/data');
  assert.equal(fetchCalls.at(-1).url, 'http://proxy.test/~https:example.com/api/data',
    'root-relative fetch maps to current upstream origin');
  await win.fetch('https://cdn.example/assets/app.js');
  assert.equal(fetchCalls.at(-1).url, 'http://proxy.test/~https:cdn.example/assets/app.js',
    'absolute external fetch maps to Slipstream');

  const xhr = new win.XMLHttpRequest();
  xhr.open('GET', 'https://api.example.test/v1/items', true);
  assert.equal(xhr.openArgs[1], 'http://proxy.test/~https:api.example.test/v1/items',
    'XHR open maps absolute URLs');

  const ws = new win.WebSocket('wss://socket.example.test/live', ['chat']);
  assert.equal(ws.url, 'ws://proxy.test/~wss:socket.example.test/live',
    'WebSocket uses the local tunnel endpoint while retaining the upstream WSS scheme');
  assert.deepEqual(ws.protocols, ['chat']);
  const relativeWS = new win.WebSocket('/socket');
  assert.equal(relativeWS.url, 'ws://proxy.test/~wss:example.com/socket',
    'relative WebSocket URLs are encoded with the upstream ws scheme');

  doc.cookie = 'sid=abc; Path=/';
  assert.match(doc.cookie, /sid=abc/, 'document.cookie reads the page cookie jar');
  assert.equal(sentMessages.at(-1).type, 'sl:set-cookie', 'document.cookie writes persist through the service worker');
  const wsWithCookie = new win.WebSocket('/socket');
  assert.equal(new URL(wsWithCookie.url).searchParams.get('__slc'), 'sid=abc',
    'visible same-site cookies are forwarded to the WebSocket tunnel');
  const worker = new win.Worker('/worker.js', { type: 'module' });
  assert.equal(worker.url, 'http://proxy.test/~https:example.com/worker.js',
    'Worker script URLs are mapped through Slipstream');
  await assert.rejects(
    win.navigator.serviceWorker.register('/site-worker.js'),
    error => error && error.name === 'SecurityError',
    'proxied sites cannot replace Slipstream service worker registration'
  );

  win.history.pushState({}, '', '/next');
  assert.equal(win.history.last.url, '/~https:example.com/next',
    'History API uses virtual upstream URLs');
  assert.equal(frameMessages.at(-1).value.type,'sl:frame-url','SPA History changes notify the shell');
  assert.equal(frameMessages.at(-1).value.url,'https://example.com/next','SPA notifications use upstream URLs');
  const popupResult=win.open('https://docs.example.test/start','_blank');
  assert.equal(pageLocation.lastNavigation,'http://proxy.test/~https:docs.example.test/start','window.open stays in current viewer');
  assert.equal(popupResult,null,'window.open does not create a popup');
  assert.equal(openCalls.length,0,'native popup API is not invoked');

  assert.equal(win.navigator.sendBeacon('/events', 'ok'), true);
  assert.equal(beaconCalls.at(-1).url, 'http://proxy.test/~https:example.com/events',
    'sendBeacon routes through Slipstream');

  win.localStorage.setItem('key', 'one');
  assert.equal(win.localStorage.getItem('key'), 'one');
  pageLocation.pathname = '/~https:other.example/dir/page';
  pageLocation.search = '';
  assert.equal(win.localStorage.getItem('key'), null,
    'Web Storage is isolated by proxied site origin');
  assert.equal(browserStore.local.getItem('sl:browser:data:v1'), 'shared-tabs',
    'browser profile data remains shared after changing proxied site');
  assert.equal(browserStore.session.getItem('sl:browser:tab-id'), 'tab-one',
    'the active browser tab ID survives site partition changes');

  doc.baseURI = 'http://proxy.test/~https:base.example/base/';
  await win.fetch('relative.json');
  assert.equal(fetchCalls.at(-1).url, 'http://proxy.test/~https:base.example/base/relative.json',
    'relative fetch URLs resolve against the proxied document baseURI');

  console.log('client runtime: 31 passed, 0 failed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
