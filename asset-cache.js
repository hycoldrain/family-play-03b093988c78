(() => {
  'use strict';
  function open(root, salt, fetchBytes) {
    const opening = Promise.resolve().then(() => window.caches.open('family-assets-v1:' + root.pathname + ':' + salt)).catch(() => null);
    const pending = new Map();
    const location = blob => new URL('vault/' + blob, root).href;
    const notify = new EventTarget();
    async function has(blob) {
      const cache = await opening;
      if (!cache) return false;
      return cache.match(location(blob)).then(Boolean, () => false);
    }
    function read(blob, name, decode) {
      if (!pending.has(name)) {
        const task = (async () => {
          const cache = await opening;
          const url = location(blob);
          const saved = cache && await cache.match(url).catch(() => null);
          if (saved) {
            try { return await decode(await saved.arrayBuffer()); }
            catch { await cache.delete(url).catch(() => {}); }
          }
          const encrypted = await fetchBytes(blob);
          const bytes = await decode(encrypted);
          if (cache) {
            try {
              await cache.put(url, new Response(encrypted, {headers:{'Content-Type':'application/octet-stream'}}));
              notify.dispatchEvent(new Event('saved'));
            } catch { /* A full cache must never prevent live playback. */ }
          }
          return bytes;
        })().finally(() => pending.delete(name));
        pending.set(name, task);
      }
      return pending.get(name);
    }
    return {read, has, available: () => opening.then(Boolean), notify};
  }
  window.FamilyAssetCache = Object.freeze({open});
})();
