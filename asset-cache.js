(() => {
  'use strict';
  function open(root, salt, fetchBytes) {
    const namespace = 'family-assets-v1:' + root.pathname + ':' + salt;
    const legacy = Promise.resolve().then(() => window.caches.open(namespace)).catch(() => null);
    const opening = new Promise((resolve,reject)=>{
      const req = indexedDB.open('family-files-v1:' + root.pathname + ':' + salt, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('files');
      req.onsuccess = () => { const db=req.result; db.onversionchange=()=>db.close(); resolve(db); };
      req.onerror = req.onblocked = () => reject(req.error || Error('storage unavailable'));
    }).catch(()=>null);
    const pending = new Map(), notify = new EventTarget();
    const location = blob => new URL('vault/' + blob, root).href;
    function operate(db,mode,action) {
      return new Promise((resolve,reject)=>{
        const tx=db.transaction('files',mode), req=action(tx.objectStore('files'));
        tx.oncomplete=()=>resolve(req.result);
        tx.onerror=tx.onabort=()=>reject(tx.error || Error('storage unavailable'));
      });
    }
    async function inventory() {
      const [db,cache]=await Promise.all([opening,legacy]);
      const [keys,old]=await Promise.all([
        db?operate(db,'readonly',store=>store.getAllKeys()).catch(()=>[]):[],
        cache?cache.keys().catch(()=>[]):[]
      ]);
      return new Set([...keys,...old.map(request=>request.url.slice(request.url.lastIndexOf('/')+1))]);
    }
    async function persist(db,cache,blob,encr) {
      if(db) try {
        await operate(db,'readwrite',store=>store.put(encr,blob));
        return true;
      } catch { /* Try the previous browser cache when the database is unavailable. */ }
      if(cache) try {
        await cache.put(location(blob),new Response(encr,{headers:{'Content-Type':'application/octet-stream'}}));
        return true;
      } catch { /* Storage quota must not prevent live gameplay. */ }
      return false;
    }
    function read(blob,name,decode) {
      const id=blob+':'+name;
      if (!pending.has(id)) {
        const task=(async()=>{
          const [db,cache]=await Promise.all([opening,legacy]);
          const saved=db && await operate(db,'readonly',store=>store.get(blob)).catch(()=>null);
          if(saved) {
            try { return await decode(saved); }
            catch { await operate(db,'readwrite',store=>store.delete(blob)).catch(()=>{}); }
          }
          const old=cache && await cache.match(location(blob)).catch(()=>null);
          if(old) {
            try { return await decode(await old.arrayBuffer()); }
            catch { await cache.delete(location(blob)).catch(()=>{}); }
          }
          const encrypted=await fetchBytes(blob);
          const bytes=await decode(encrypted);
          if(await persist(db,cache,blob,encrypted)) notify.dispatchEvent(new Event('saved'));
          return bytes;
        })().finally(()=>pending.delete(id));
        pending.set(id,task);
      }
      return pending.get(id);
    }
    return {read,inventory,available:()=>Promise.all([opening,legacy]).then(([db,cache])=>Boolean(db||cache)),notify};
  }
  window.FamilyAssetCache=Object.freeze({open});
})();
