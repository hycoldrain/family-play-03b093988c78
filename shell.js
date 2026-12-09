(() => {
  'use strict';
  const root = new URL('.', document.currentScript.src);
  const workerURL = new URL('lobby-worker.js', root).href;
  let registering;
  let checking;

  function registration() {
    if (!registering) registering = (async () => {
      const container = navigator.serviceWorker;
      const existing = await container.getRegistration(root.href);
      if (existing?.scope === root.href && [existing.active, existing.installing, existing.waiting]
        .some(worker => worker?.scriptURL === workerURL)) return existing;
      return container.register(workerURL, {scope:root.href, updateViaCache:'none'});
    })().finally(() => { registering = null; });
    return registering;
  }

  function activated(worker) {
    if (!worker || worker.scriptURL !== workerURL) return Promise.resolve(false);
    if (worker.state === 'activated') return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(false), 30000);
      function finish(ok) {
        clearTimeout(timer);
        worker.removeEventListener('statechange', change);
        resolve(ok);
      }
      function change() {
        if (worker.state === 'activated') finish(true);
        if (worker.state === 'redundant') finish(false);
      }
      worker.addEventListener('statechange', change);
      change();
    });
  }

  function hasFiles(worker) {
    return new Promise(resolve => {
      const {port1, port2} = new MessageChannel();
      const timer = setTimeout(() => finish(false), 10000);
      function finish(ok) {
        clearTimeout(timer);
        port1.close();
        resolve(ok);
      }
      port1.onmessage = event => finish(event.data === true);
      try { worker.postMessage({type:'family-shell-ready'}, [port2]); }
      catch { finish(false); }
    });
  }

  function ready() {
    if (!checking) checking = (async () => {
      const reg = await registration();
      const worker = reg.active || reg.installing || reg.waiting;
      return await activated(worker) && await hasFiles(worker);
    })().catch(() => false).finally(() => { checking = null; });
    return checking;
  }

  async function update() {
    try {
      const reg = await registration();
      await reg.update();
      return true;
    } catch { return false; }
  }

  window.FamilyShell = Object.freeze({ready, update});
  ready();
})();
