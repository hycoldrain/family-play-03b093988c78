'use strict';

const root = new URL(self.registration.scope);
// Bump this edition when publishing any changed shell file. Keep the URLs in
// sync with index.html so a waiting release never overwrites the active one.
const edition = 2;
const entry = new URL('index.html', root).href;
const urls = new Set([
  'index.html', 'family.webmanifest?v=1', 'gate.css?v=4', 'shell.js?v=2',
  'web-game.js?v=4', 'asset-cache.js?v=4', 'offline-library.js?v=1', 'app.js?v=6'
].map(path => new URL(path, root).href));
let opening, repairing;

function database() {
  if (!opening) opening = new Promise((resolve, reject) => {
    const req = indexedDB.open('family-lobby:' + root.pathname, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('editions');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); opening = null; };
      db.onclose = () => { opening = null; };
      resolve(db);
    };
  }).catch(error => { opening = null; throw error; });
  return opening;
}

async function transaction(mode, operation) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('editions', mode, {durability:'strict'});
    const req = operation(tx.objectStore('editions'));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error || new Error('Lobby storage unavailable'));
  });
}

function isLobby(url) {
  return url.origin === root.origin &&
    (url.pathname === root.pathname || url.pathname === new URL(entry).pathname);
}

function verifyContent(url, mime, text) {
  if (!text.trim()) throw new Error('Empty lobby file');
  const path = new URL(url).pathname;
  if (url === entry) {
    const links = new Set(Array.from(text.matchAll(/<(?:link|script)\b[^>]*?\s(?:href|src)="([^"]+)"/gi),
      match => new URL(match[1], root).href));
    if (mime !== 'text/html' || links.size !== urls.size - 1 ||
        !Array.from(links).every(link => link !== entry && urls.has(link))) {
      throw new Error('Lobby entry references a different release');
    }
  } else if (path.endsWith('.webmanifest')) {
    const manifest = JSON.parse(text);
    if (manifest.display !== 'standalone' || new URL(manifest.start_url, root).href !== root.href) {
      throw new Error('Unexpected lobby manifest');
    }
  } else {
    const expected = path.endsWith('.css') ? /^text\/css$/ : /^(text|application)\/(x-)?(java|ecma)script$/;
    if (!expected.test(mime) || text.trimStart().startsWith('<')) throw new Error('Unexpected lobby file type');
  }
}

async function verifiedFile(url) {
  const options = {mode:'same-origin', redirect:'error', cache:'reload'};
  const response = await fetch(new Request(url, options));
  if (response.status !== 200 || response.url !== url) throw new Error('Lobby file unavailable');
  const bytes = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  const mime = (headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  verifyContent(url, mime, new TextDecoder().decode(bytes));
  // Fetch already decoded the response body before handing it to us.
  headers.delete('Content-Encoding');
  headers.delete('Content-Length');
  headers.delete('Transfer-Encoding');
  return [url, {bytes, headers:Array.from(headers)}];
}

async function installShell() {
  // One small record makes the verified edition visible only after the whole
  // transaction commits. A waiting worker has a separate edition key.
  const files = Object.fromEntries(await Promise.all(Array.from(urls, verifiedFile)));
  await transaction('readwrite', store => store.put(files, edition));
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    await installShell();
    // Edition 1 cannot ask a waiting worker to activate. Migrate its next
    // navigation without ever navigating an already open game.
    if (edition === 2 && self.registration.active) await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await transaction('readwrite', store => store.delete(IDBKeyRange.upperBound(edition, true)));
    await self.clients.claim();
  })());
});

async function ensureShell() {
  const files = await transaction('readonly', store => store.get(edition));
  if (files && Array.from(urls).every(url => files[url]?.bytes.byteLength > 0)) return true;
  if (!repairing) repairing = installShell().finally(() => { repairing = null; });
  await repairing;
  return true;
}

self.addEventListener('message', event => {
  if (!event.source?.url || !isLobby(new URL(event.source.url))) return;
  if (event.data?.type === 'family-shell-activate') {
    event.waitUntil(self.skipWaiting());
    return;
  }
  const port = event.ports[0];
  if (event.data?.type !== 'family-shell-ready' || !port) return;
  event.waitUntil(ensureShell().then(ok => port.postMessage(ok), () => port.postMessage(false)));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const key = request.mode === 'navigate' && isLobby(url) ? entry : url.href;
  if (!urls.has(key)) return;
  event.respondWith((async () => {
    const files = await transaction('readonly', store => store.get(edition)).catch(() => null);
    const file = files?.[key];
    return file ? new Response(file.bytes, {headers:file.headers}) : fetch(request);
  })());
});
