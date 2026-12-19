/* Slipstream service worker.
 * Routes requests made by a controlled, explicitly configured proxy origin.
 * It does not claim to intercept requests made to unrelated origins.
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
  try {
    const db = await openDb();
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('all');
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    jar.load(rows);
    db.close();
  } catch (_) { /* A session still works when persistent storage is unavailable. */ }
}
async function saveJar() {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(jar.dump(), 'all');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  } catch (_) { /* Cookie persistence is best-effort. */ }
}
async function ensureReady() {
  if (!ready) ready = loadJar();
  return ready;
}
function mapRequest(request) {
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/sl/')) return null;
  if (url.pathname.startsWith('/~')) return url.href;
  if (!request.referrer) return null;
  try {
    const ref = new URL(request.referrer);
    const realBase = Slip.decode(ref.pathname, ref.search);
    if (!realBase) return null;
    return Slip.encode(url.pathname + url.search + url.hash, realBase);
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
self.addEventListener('fetch', event => {
  const target = mapRequest(event.request);
  if (!target) return;
  event.respondWith((async () => {
    await ensureReady();
    const real = new URL(target);
    const headers = new Headers(event.request.headers);
    headers.set('x-sl', '1');
    const cookie = jar.header(real);
    if (cookie) headers.set('x-sl-cookie', cookie);
    else headers.delete('x-sl-cookie');

    const init = {
      method: event.request.method,
      headers,
      mode: 'same-origin',
      credentials: event.request.credentials,
      cache: event.request.cache,
      redirect: event.request.redirect,
      referrerPolicy: event.request.referrerPolicy,
      integrity: event.request.integrity
    };
    if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
      init.body = await event.request.clone().arrayBuffer();
    }
    const response = await fetch(target, init);
    const setCookies = response.headers.get('x-sl-sc');
    if (setCookies) {
      try {
        for (const item of JSON.parse(setCookies)) jar.add(item, real);
        await saveJar();
      } catch (_) { /* Ignore malformed cookie metadata. */ }
    }
    return response;
  })());
});
