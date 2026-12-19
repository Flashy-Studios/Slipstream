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
self.addEventListener('fetch', event => {
  event.respondWith((async () => {
    const target = await mapRequest(event.request, event.clientId);
    if (!target) return fetch(event.request);
    await ensureReady();
    const real = new URL(target, self.location.origin);
    const headers = new Headers(event.request.headers);
    headers.set('x-sl', '1');
    const cookie = jar.header(real);
    if (cookie) headers.set('x-sl-cookie', cookie);
    else headers.delete('x-sl-cookie');

    const init = {
      method: event.request.method,
      headers,
      mode: 'same-origin',
      credentials: 'omit',
      cache: event.request.cache,
      redirect: event.request.mode === 'navigate' ? 'follow' : event.request.redirect,
      referrerPolicy: event.request.referrerPolicy
    };
    if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
      init.body = await event.request.clone().arrayBuffer();
    }

    const response = await fetch(target, init);
    const setCookies = response.headers.get('x-sl-sc');
    let outward = response;
    if (setCookies) {
      try {
        const rows = JSON.parse(setCookies);
        if (Array.isArray(rows)) {
          for (const item of rows) if (typeof item === 'string') jar.add(item, real);
          await saveJar();
        }
      } catch (_) { /* Ignore malformed cookie metadata. */ }

      // Never expose the internal cookie transport header to proxied page scripts.
      const cleanHeaders = new Headers(response.headers);
      cleanHeaders.delete('x-sl-sc');
      try {
        const body = [204, 205, 304].includes(response.status) ? null : response.body;
        outward = new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: cleanHeaders
        });
        for (const key of ['url', 'redirected', 'type']) {
          try { Object.defineProperty(outward, key, { configurable: true, value: response[key] }); } catch (_) {}
        }
      } catch (_) { outward = response; }
    }
    await notifyClient(event.resultingClientId || event.clientId, real);
    return outward;
  })());
});
