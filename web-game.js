(() => {
  'use strict';
  const root = new URL('.', document.currentScript.src);
  const workerURL = new URL('game-worker.js', root);
  const scope = new URL('_play/', root);
  const sessions = new Map();

  function randomToken() {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  }

  async function sendResource(event) {
    const request = event.data;
    const port = event.ports[0];
    if (!port || !request || request.type !== 'family-game-file' ||
        event.origin !== root.origin || event.source?.scriptURL !== workerURL.href) return;
    const session = sessions.get(request.token);
    try {
      if (!session) { port.postMessage({status:403}); return; }
      const relative = request.path;
      if (typeof relative !== 'string' || relative.split('/').some(p => !p || p === '.' || p === '..' || p.includes('\\'))) {
        port.postMessage({status:404}); return;
      }
      const name = session.prefix + relative;
      if (!Object.prototype.hasOwnProperty.call(session.vault.files, name)) {
        port.postMessage({status:404}); return;
      }
      const buffer = await session.vault.bytes(name);
      if (!sessions.has(request.token)) { port.postMessage({status:403}); return; }
      port.postMessage({status:200, mime:session.vault.files[name].mime, buffer}, [buffer]);
      if (name === session.entry) session.served = true;
    } catch {
      port.postMessage({status:503});
    } finally { port.close(); }
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', sendResource);

  async function activeWorker() {
    if (!navigator.serviceWorker) throw new Error('当前浏览器不支持独立网页游戏。');
    const previous = await navigator.serviceWorker.getRegistration(scope.href);
    const registration = previous?.scope === scope.href && previous.active?.scriptURL === workerURL.href
      ? previous : await navigator.serviceWorker.register(workerURL.href, {scope:scope.href});
    const worker = registration.active || registration.installing || registration.waiting;
    if (!worker) throw new Error('游戏载入器未就绪。');
    if (worker.state !== 'activated') await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(false), 30000);
      function finish(ok) {
        clearTimeout(timer);
        worker.removeEventListener('statechange', change);
        if (ok) resolve(); else reject(new Error('游戏载入器暂时不可用。'));
      }
      function change() {
        if (worker.state === 'activated') finish(true);
        else if (worker.state === 'redundant') finish(false);
      }
      worker.addEventListener('statechange', change);
      change();
    });
    return worker;
  }

  function getOwner(worker) {
    return new Promise((resolve, reject) => {
      const {port1,port2} = new MessageChannel();
      const timer = setTimeout(() => {port1.close(); reject(new Error('游戏载入器连接超时。'));}, 10000);
      port1.onmessage = ({data}) => {
        clearTimeout(timer);
        port1.close();
        if (data?.owner) resolve(data.owner);
        else reject(new Error('请从家庭游戏大厅打开。'));
      };
      worker.postMessage({type:'family-game-owner'}, [port2]);
    });
  }

  async function open({vault,game,stage,signal}) {
    const prefix = 'games/' + game.id + '/';
    if (!game.entry.startsWith(prefix) || !Object.prototype.hasOwnProperty.call(vault.files,game.entry)) {
      throw new Error('找不到这个游戏的入口。');
    }
    const worker = await activeWorker();
    const owner = await getOwner(worker);
    if (signal?.aborted) throw new DOMException('已离开游戏', 'AbortError');
    const token = randomToken();
    const session = {vault,prefix,entry:game.entry,served:false};
    sessions.set(token, session);
    const frame = document.createElement('iframe');
    frame.id = 'family-game';
    frame.title = game.title;
    frame.allow = 'autoplay; fullscreen; gamepad';
    frame.allowFullscreen = true;
    frame.referrerPolicy = 'no-referrer';
    const encodedEntry = game.entry.slice(prefix.length).split('/').map(encodeURIComponent).join('/');
    frame.src = new URL(encodeURIComponent(owner)+'/'+token+'/'+encodedEntry, scope).href;
    function cleanup() {
      sessions.delete(token);
      frame.remove();
      if (signal) signal.removeEventListener('abort',cleanup);
    }
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error('游戏打开超时，请重试。')), 120000);
        function finish(error) {
          clearTimeout(timer);
          frame.onload = frame.onerror = null;
          signal?.removeEventListener('abort', abort);
          if (error) reject(error); else resolve();
        }
        function abort() { cleanup(); finish(new DOMException('已离开游戏','AbortError')); }
        signal?.addEventListener('abort', abort, {once:true});
        frame.onload = () => finish(session.served ? null : new Error('未能载入游戏页面。'));
        frame.onerror = () => finish(new Error('未能载入游戏页面。'));
        stage.append(frame);
      });
      if (signal?.aborted) throw new DOMException('已离开游戏','AbortError');
      signal?.addEventListener('abort', cleanup, {once:true});
      return cleanup;
    } catch (error) {cleanup(); throw error;}
  }
  window.FamilyWebGame = Object.freeze({open,prepare:activeWorker});
})();
