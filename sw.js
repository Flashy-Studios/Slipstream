/* Slipstream service worker.
 * Handles same-origin proxy URLs and maps unresolved root-relative resource
 * requests using the controlled page URL. External targets are encoded by
 * client.js and the HTML/CSS rewriters before they reach this worker.
 */
'use strict';
importScripts('/sl/core.js');

const DB_NAME = 'slipstream-cookie-store';
const DB_VERSION = 1;
const STORE_NAME = 'jars';
const jar = new Slip.Jar();
let ready;

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME))
        request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function loadJar() {
  let db;
  try {
    db = await openDb();
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('all');
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    jar.load(rows);
  } catch (_) {
    // The proxy can still operate for the current worker lifetime without IDB.
  } finally {
    if (db) db.close();
  }
}
async function saveJar() {
  let db;
  try {
    db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(jar.dump(), 'all');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch (_) {
    // Persistence is best-effort; in-memory cookie handling still works.
  } finally {
    if (db) db.close();
  }
}
async function ensureReady() {
  if (!ready) ready = loadJar();
  return ready;
}

function cookieMatches(cookie, url) {
  const host = url.hostname.toLowerCase(), path = url.pathname || '/';
  const domainOK = cookie.hostOnly ? host === cookie.domain :
    (host === cookie.domain || host.endsWith('.' + cookie.domain));
  const pathOK = path === cookie.path ||
    (path.startsWith(cookie.path) && (cookie.path.endsWith('/') || path[cookie.path.length] === '/'));
  return !cookie.httpOnly && (!cookie.secure || url.protocol === 'https:') &&
    (!cookie.exp || cookie.exp > Date.now()) && domainOK && pathOK;
}
function visibleCookies(url) {
  return jar.dump().filter(c => cookieMatches(c, url));
}
async function notifyClient(clientId, url) {
  if (!clientId) return;
  try {
    const client = await self.clients.get(clientId);
    if (!client) return;
    let pageURL = url;
    try {
      const page = new URL(client.url);
      const decoded = Slip.decode(page.pathname, page.search);
      if (decoded) pageURL = new URL(decoded);
    } catch (_) { /* Fall back to the request URL. */ }
    client.postMessage({ type: 'sl:cookie-state', cookies: visibleCookies(pageURL) });
  } catch (_) { /* The page may have navigated away. */ }
}

async function mapRequest(request, clientId) {
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/sl/')) return null;
  if (url.pathname.startsWith('/~')) return url.href;

  let pageURL = '';
  try {
    const client = clientId ? await self.clients.get(clientId) : null;
    pageURL = client && client.url ? client.url : request.referrer;
  } catch (_) { pageURL = request.referrer; }
  if (!pageURL) return null;
  try {
    const ref = new URL(pageURL);
    const realBase = Slip.decode(ref.pathname, ref.search);
    if (!realBase) return null;
    const real = new URL(url.pathname + url.search + url.hash, realBase);
    return Slip.encode(real.href, realBase);
  } catch (_) { return null; }
}

self.addEventListener('install', event => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await ensureReady();
    await self.clients.claim();
  })());
});
self.addEventListener('message', event => {
  const data = event.data || {};
  if (data.type !== 'sl:set-cookie' || typeof data.value !== 'string' || typeof data.url !== 'string') return;
  event.waitUntil((async () => {
    await ensureReady();
    try {
      const url = new URL(data.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
      const sourceURL = event.source && event.source.url ? new URL(event.source.url) : null;
      const sourceReal = sourceURL && Slip.decode(sourceURL.pathname, sourceURL.search);
      if (!sourceReal || new URL(sourceReal).origin !== url.origin) return;
      jar.add(data.value, url, Date.now(), true);
      await saveJar();
      if (event.source && event.source.id) await notifyClient(event.source.id, url);
    } catch (_) { /* Ignore invalid message payloads. */ }
  })());
});
function cleanCookieMetadata(response) {
  if (!response.headers.has('x-sl-sc')) return response;
  const headers = new Headers(response.headers);
  headers.delete('x-sl-sc');
  try {
    const body = [204, 205, 304].includes(response.status) ? null : response.body;
    const clean = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
    for (const key of ['url', 'redirected', 'type']) {
      try { Object.defineProperty(clean, key, { configurable: true, value: response[key] }); } catch (_) {}
    }
    return clean;
  } catch (_) { return response; }
}

async function absorbCookies(response, real) {
  const setCookies = response.headers.get('x-sl-sc');
  if (!setCookies) return;
  try {
    const rows = JSON.parse(setCookies);
    if (Array.isArray(rows)) {
      for (const item of rows) if (typeof item === 'string') jar.add(item, real);
      await saveJar();
    }
  } catch (_) { /* Ignore malformed cookie metadata. */ }
}

async function fetchProxyTarget(target, request, event) {
  let next = target;
  let method = request.method;
  let body = null;
  if (method !== 'GET' && method !== 'HEAD') body = await request.clone().arrayBuffer();
  const originalHeaders = new Headers(request.headers);

  for (let redirects = 0; redirects <= 20; redirects++) {
    const proxyURL = new URL(next, self.location.origin);
    const decoded = Slip.decode(proxyURL.pathname, proxyURL.search);
    if (!decoded) throw new TypeError('Invalid Slipstream redirect target');
    const real = new URL(decoded);
    const headers = new Headers(originalHeaders);
    headers.set('x-sl', '1');
    const cookie = jar.header(real);
    if (cookie) headers.set('x-sl-cookie', cookie);
    else headers.delete('x-sl-cookie');

    const init = {
      method,
      headers,
      mode: 'same-origin',
      credentials: 'omit',
      cache: request.cache,
      redirect: 'manual',
      referrerPolicy: request.referrerPolicy
    };
    if (body !== null && method !== 'GET' && method !== 'HEAD') init.body = body;

    const response = await fetch(next, init);
    await absorbCookies(response, real);
    const location = response.headers.get('location');
    const redirect = [301, 302, 303, 307, 308].includes(response.status) && location;

    // Navigations must return the redirect to the browser so the next navigation
    // is dispatched through this worker with a fresh cookie lookup.
    if (!redirect || request.mode === 'navigate' || request.redirect === 'manual') {
      await notifyClient(event.resultingClientId || event.clientId, real);
      return cleanCookieMetadata(response);
    }
    if (request.redirect === 'error') {
      if (response.body) await response.body.cancel().catch(() => {});
      throw new TypeError('The request was redirected but redirect mode is error');
    }
    if (redirects === 20) {
      if (response.body) await response.body.cancel().catch(() => {});
      return new Response('Too many upstream redirects', {
        status: 508,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
      });
    }

    let nextURL;
    try { nextURL = new URL(location, proxyURL); } catch (_) {
      await notifyClient(event.resultingClientId || event.clientId, real);
      return cleanCookieMetadata(response);
    }
    const nextDecoded = Slip.decode(nextURL.pathname, nextURL.search);
    if (!nextDecoded) {
      await notifyClient(event.resultingClientId || event.clientId, real);
      return cleanCookieMetadata(response);
    }
    const nextReal = new URL(nextDecoded);
    const changedOrigin = nextReal.origin !== real.origin;
    if ((response.status === 303 && method !== 'HEAD') ||
        ((response.status === 301 || response.status === 302) && method === 'POST')) {
      method = 'GET';
      body = null;
      originalHeaders.delete('content-length');
      originalHeaders.delete('content-type');
      originalHeaders.delete('content-encoding');
    }
    if (changedOrigin) {
      originalHeaders.delete('authorization');
      originalHeaders.delete('proxy-authorization');
    }
    if (response.body) await response.body.cancel().catch(() => {});
    next = nextURL.href;
  }
  throw new TypeError('Redirect processing failed');
}

self.addEventListener('fetch', event => {
  event.respondWith((async () => {
    const target = await mapRequest(event.request, event.clientId);
    if (!target) return fetch(event.request);
    await ensureReady();
    return fetchProxyTarget(target, event.request, event);
  })());
});
