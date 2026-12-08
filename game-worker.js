'use strict';
// Only the virtual game directory is in this worker's registration scope.
const scope = new URL(self.registration.scope);
const lobby = new URL('../', scope);
function isLobby(client) {
  if (!client || client.type !== 'window') return false;
  const url = new URL(client.url);
  return url.origin === lobby.origin && (url.pathname === lobby.pathname || url.pathname === lobby.pathname+'index.html');
}
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  if (event.data?.type === 'family-game-owner' && event.ports[0]) {
    event.ports[0].postMessage(isLobby(event.source) ? {owner:event.source.id} : {});
  }
});
const denied = status => new Response(null, {status,headers:{'Cache-Control':'no-store'}});

async function handle(request,suffix) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return denied(405);
  const fields = suffix.split('/');
  let owner, path;
  try {
    owner = decodeURIComponent(fields.shift());
    const pieces = fields.slice(1).map(decodeURIComponent);
    if (pieces.some(p => !p || p === '.' || p === '..' || /[\/\\\0]/.test(p))) return denied(404);
    path = pieces.join('/');
  } catch {return denied(404);}
  const token = fields[0];
  if (!owner || !path || !/^[a-f0-9]{48}$/.test(token)) return denied(403);
  const client = await self.clients.get(owner);
  if (!isLobby(client)) return denied(403);
  // The owner tab holds the only session-to-package mapping. A restarted worker
  // simply asks it again; a closed/locked tab can no longer supply plaintext.
  const reply = await new Promise(resolve => {
    const {port1,port2} = new MessageChannel();
    const timer = setTimeout(() => {port1.close(); resolve({status:504});}, 120000);
    port1.onmessage = e => {clearTimeout(timer); port1.close(); resolve(e.data);};
    client.postMessage({type:'family-game-file', token, path}, [port2]);
  });
  if (reply?.status !== 200 || !(reply.buffer instanceof ArrayBuffer)) return denied(reply?.status || 503);
  const bytes = reply.buffer;
  const headers = new Headers({
    'Content-Type':reply.mime,
    'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
    'X-Content-Type-Options':'nosniff','Accept-Ranges':'bytes',
    'Content-Security-Policy':"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline' data: blob:; connect-src 'self' blob: data:; object-src 'none'; form-action 'none'; base-uri 'self'"
  });
  const range = request.headers.get('Range');
  if (!range) {
    headers.set('Content-Length',String(bytes.byteLength));
    return new Response(request.method === 'HEAD' ? null : bytes,{headers});
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  const size = bytes.byteLength;
  const start = m && m[1] ? Number(m[1]) : m && m[2] ? Math.max(0,size-Number(m[2])) : -1;
  const end = m && m[1] && m[2] ? Math.min(size-1,Number(m[2])) : size-1;
  if (start<0 || start>=size || end<start || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    headers.set('Content-Range','bytes */'+size);
    return new Response(null,{status:416,headers});
  }
  headers.set('Content-Range', 'bytes '+start+'-'+end+'/'+size);
  headers.set('Content-Length',String(end-start+1));
  return new Response(request.method === 'HEAD' ? null : bytes.slice(start,end+1), {status:206,headers});
}
self.addEventListener('fetch', event => {
  const url=new URL(event.request.url);
  if(url.origin===scope.origin && url.pathname.startsWith(scope.pathname)){
    event.respondWith(handle(event.request,url.pathname.slice(scope.pathname.length)).catch(()=>denied(503)));
  }
});
