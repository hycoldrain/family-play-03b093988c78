(() => {
  'use strict';

  const storeName = 'snapshots';
  const activeKey = 'active';

  function sameRelease(a, b) {
    return a.v === b.v && a.iterations === b.iterations && a.salt === b.salt && a.manifest === b.manifest;
  }

  function sameReady(a, b) {
    return a.length === b.length && a.every((token, i) => token === b[i]);
  }

  function open(root) {
    let opening;

    function database() {
      if (!opening) opening = new Promise((resolve, reject) => {
        const req = indexedDB.open('family-offline-v1:' + root.pathname, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(storeName);
        req.onerror = () => reject(req.error);
        let blocked = false;
        req.onblocked = () => { blocked = true; reject(new Error('Offline storage is busy')); };
        req.onsuccess = () => {
          const db = req.result;
          if (blocked) { db.close(); return; }
          db.onversionchange = () => { db.close(); opening = null; };
          resolve(db);
        };
      }).catch(error => { opening = null; throw error; });
      return opening;
    }

    async function load() {
      const db = await database();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(activeKey);
        tx.oncomplete = () => resolve(req.result || null);
        tx.onabort = () => reject(tx.error || new Error('Offline storage is unavailable'));
      });
    }

    async function commit(base, candidate, checkCurrent) {
      const db = await database();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite', {durability: 'strict'});
        const store = tx.objectStore(storeName);
        const req = store.get(activeKey);
        let result, failure;
        req.onsuccess = () => {
          try {
            checkCurrent();
            const active = req.result || null;
            if (active && sameRelease(active.config, candidate.config)) {
              // Other tabs can finish downloading another game on this same release.
              const ready = [...new Set([...active.ready, ...candidate.ready])].sort();
              if (sameReady(active.ready, ready)) { result = active; return; }
              candidate.ready = ready;
            } else if (active || base) {
              // A new version or newly ready game appeared while assets were being staged.
              if (!active || !base || !sameRelease(active.config, base.config) || !sameReady(active.ready, base.ready)) {
                throw new DOMException('The active offline snapshot changed', 'InvalidStateError');
              }
            }
            result = candidate;
            store.put(result, activeKey);
          } catch (error) {
            failure = error;
            tx.abort();
          }
        };
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(failure || tx.error || new Error('Offline snapshot was not saved'));
      });
    }

    // The caller authenticates the manifest first. Only its original ciphertext, public
    // decryption parameters and opaque preference tokens cross the storage boundary.
    async function stage({base, config, encrypted, games, include = [], read, inventory, isCurrent = () => true}) {
      function checkCurrent() {
        if (!isCurrent()) throw new DOMException('Offline download cancelled', 'AbortError');
      }
      checkCurrent();
      if (!(encrypted instanceof ArrayBuffer) || encrypted.byteLength < 28) throw new Error('Missing encrypted manifest');
      for (const token of include) {
        if (!games.has(token)) throw new Error('Game is missing from release');
      }
      const previous = new Set(base ? base.ready : []);
      const ready = [...new Set([...previous, ...include])].filter(token => games.has(token)).sort();
      const required = new Map(), verified = new Set();
      const unchanged = base && sameRelease(base.config, config);
      for (const token of ready) {
        const entries = Object.entries(games.get(token));
        if (!entries.length) throw new Error('Game has no offline resources');
        for (const [name, file] of entries) {
          required.set(name, file);
          if (unchanged && previous.has(token)) verified.add(file.blob);
        }
      }

      // Previously certified blobs can be reused directly within the same manifest.
      // New games and changed manifests authenticate even assets found in a legacy cache.
      let present = verified.size ? await inventory() : new Set();
      const pending = Array.from(required).filter(([, file]) => !verified.has(file.blob) || !present.has(file.blob));
      let next = 0, failure;
      async function worker() {
        while (next < pending.length && !failure) {
          const [name, file] = pending[next++];
          try {
            checkCurrent();
            await read(name, file);
          } catch (error) { failure = error || new Error('Offline resource unavailable'); }
        }
      }
      if (pending.length) {
        await Promise.all(Array.from({length: Math.min(3, pending.length)}, worker));
        if (failure) throw failure;
        present = await inventory();
      }
      for (const file of required.values()) {
        if (!present.has(file.blob)) throw new Error('Offline resource was not saved');
      }
      checkCurrent();
      const {v, iterations, salt, manifest} = config;
      return commit(base, {config: {v, iterations, salt, manifest}, encrypted, ready}, checkCurrent);
    }

    return Object.freeze({load, stage});
  }

  window.FamilyOfflineLibrary = Object.freeze({open});
})();
