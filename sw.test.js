'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const S = require('./core.js');

function makeIndexedDB() {
  const records = new Map();
  const store = {
    get(key) {
      const req = {};
      queueMicrotask(() => {
        req.result = records.get(key) || [];
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
    put(value, key) { records.set(key, value); }
  };
  const db = {
    objectStoreNames: { contains(name) { return name === 'jars'; } },
    createObjectStore() { return store; },
    transaction() {
      const tx = { objectStore: () => store, close() {} };
      queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
      return tx;
    },
    close() {}
  };
  return {
    open() {
      const request = { result: db };
      queueMicrotask(() => {
        if (request.onsuccess) request.onsuccess();
      });
      return request;
    }
  };
}

async function main() {
  const handlers = {}, calls = [], messages = [];
  const client = {
    id: 'page-1',
    url: 'http://proxy.test/~https:example.com/dir/page',
    postMessage(value) { messages.push(value); }
  };
  const self = {
    location: new URL('http://proxy.test/'),
    addEventListener(type, fn) { handlers[type] = fn; },
    skipWaiting() { return Promise.resolve(); },
    clients: {
      get: async id => id === client.id ? client : null,
      claim: async () => {}
    }
  };
  const networkFetch = async (url, init) => {
    calls.push({ url, init });
    const pathname = new URL(url, 'http://proxy.test').pathname;
    if (pathname.endsWith('/redirect-start')) {
      return new Response(null, {
        status: 302,
        headers: {
          location: '/~https:sub.example.com/redirected',
          'x-sl-sc': JSON.stringify(['sid=abc; Domain=example.com; Path=/'])
        }
      });
    }
    if (pathname.endsWith('/api/first')) {
      return new Response('ok', {
        status: 200,
        headers: { 'x-sl-sc': JSON.stringify(['sid=abc; Path=/']) }
      });
    }
    return new Response('ok', { status: 200 });
  };
  const context = {
    self,
    Slip: S,
    indexedDB: makeIndexedDB(),
    URL,
    Headers,
    Request,
    Response,
    fetch: networkFetch,
    importScripts() {}
  };
  vm.runInNewContext(
    require('node:fs').readFileSync(require('node:path').join(__dirname, 'sw.js'), 'utf8'),
    context
  );

  function dispatchFetch(path) {
    const event = {
      request: {
        url: 'http://proxy.test' + path,
        referrer: '',
        method: 'GET',
        headers: new Headers(),
        mode: 'cors',
        cache: 'default',
        redirect: 'follow',
        referrerPolicy: 'strict-origin'
      },
      clientId: client.id,
      resultingClientId: '',
      respondWith(promise) { this.responsePromise = promise; }
    };
    handlers.fetch(event);
    return event.responsePromise;
  }

  const firstResponse = await dispatchFetch('/api/first');
  assert.equal(firstResponse.headers.get('x-sl-sc'), null,
    'internal cookie transport header is not exposed to page JavaScript');
  assert.equal(calls[0].url, '/~https:example.com/api/first',
    'client URL maps root-relative request even when referrer is empty');
  assert.equal(calls[0].init.headers.get('x-sl'), '1',
    'proxy marker is attached');
  assert.equal(messages[0].type, 'sl:cookie-state',
    'updated cookie state is sent to the controlled page');
  assert.equal(messages[0].cookies[0].name, 'sid',
    'cookie state is scoped to the active page URL');

  await dispatchFetch('/api/second');
  assert.equal(calls[1].init.headers.get('x-sl-cookie'), 'sid=abc',
    'stored upstream cookie is attached to the next request');

  let rejectedCookiePromise;
  handlers.message({
    data: { type: 'sl:set-cookie', value: 'poison=1; Path=/', url: 'https://example.com/dir/page' },
    source: { id: 'other-page', url: 'http://proxy.test/~https:evil.example/page' },
    waitUntil(promise) { rejectedCookiePromise = promise; }
  });
  await rejectedCookiePromise;
  await dispatchFetch('/api/third');
  assert.doesNotMatch(calls[2].init.headers.get('x-sl-cookie') || '', /poison=1/,
    'a page cannot write cookies for a different proxied site');

  let messagePromise;
  handlers.message({
    data: { type: 'sl:set-cookie', value: 'theme=dark; Path=/', url: 'https://example.com/dir/page' },
    source: client,
    waitUntil(promise) { messagePromise = promise; }
  });
  await messagePromise;
  await dispatchFetch('/api/fourth');
  assert.match(calls[3].init.headers.get('x-sl-cookie'), /theme=dark/,
    'document.cookie writes are stored for later upstream requests');

  const redirectEvent = {
    request: {
      url: 'http://proxy.test/~https:example.com/redirect-start',
      referrer: '',
      method: 'GET',
      headers: new Headers(),
      mode: 'cors',
      cache: 'default',
      redirect: 'follow',
      referrerPolicy: 'strict-origin'
    },
    clientId: client.id,
    resultingClientId: '',
    respondWith(promise) { this.responsePromise = promise; }
  };
  handlers.fetch(redirectEvent);
  const redirectResult = await redirectEvent.responsePromise;
  assert.equal(redirectResult.status, 200,
    'manual redirect handler follows the next proxied response');
  assert.equal(calls[4].init.redirect, 'manual',
    'service worker obtains each redirect hop explicitly');
  assert.match(calls[5].init.headers.get('x-sl-cookie'), /sid=abc/,
    'cookie set on one hop is re-evaluated for the redirected subdomain');

  console.log('service worker: 11 passed, 0 failed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
