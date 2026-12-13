(() => {
  'use strict';
  const root = new URL('.', document.currentScript.src);
  const workerURL = new URL('lobby-worker.js', root).href;
  let registering;
  let checking;
  let watched;
  let replaced = false;
  let controller = navigator.serviceWorker?.controller;

  function changed() {
    window.dispatchEvent(new Event('family-shell-update'));
  }
  navigator.serviceWorker?.addEventListener('controllerchange', () => {
    const next = navigator.serviceWorker.controller;
    if (controller && next && next !== controller) replaced = true;
    controller = next;
    changed();
  });

  function watch(reg) {
    if (reg !== watched) {
      watched = reg;
      const observe = () => reg.installing?.addEventListener('statechange', changed);
      reg.addEventListener('updatefound', observe);
      observe();
    }
    return reg;
  }

  function registration() {
    if (!registering) registering = (async () => {
      const container = navigator.serviceWorker;
      const existing = await container.getRegistration(root.href);
      if (existing?.scope === root.href && [existing.active, existing.installing, existing.waiting]
        .some(worker => worker?.scriptURL === workerURL)) return existing;
      return container.register(workerURL, {scope:root.href, updateViaCache:'none'});
    })().then(watch).finally(() => { registering = null; });
    return registering;
  }

  function activated(worker, allowWaiting = false) {
    if (!worker || worker.scriptURL !== workerURL) return Promise.resolve(false);
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(false), 30000);
      function finish(ok) {
        clearTimeout(timer);
        worker.removeEventListener('statechange', change);
        resolve(ok);
      }
      function change() {
        if (worker.state === 'activated' || (allowWaiting && worker.state === 'installed')) finish(true);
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
      if (reg.installing) return await activated(reg.installing, !!reg.active);
      await reg.update();
      return !reg.installing || await activated(reg.installing, !!reg.active);
    } catch { return false; }
  }

  function pending() {
    return replaced || watched?.waiting?.state === 'installed';
  }

  async function restart() {
    const worker = watched?.waiting;
    if (worker) {
      worker.postMessage({type:'family-shell-activate'});
      if (!await activated(worker)) throw new Error('Lobby update not activated');
    }
    location.reload();
  }
  window.FamilyShell = Object.freeze({ready, update, pending, restart});
  ready();
})();
