(() => {
  'use strict';
  const root = new URL('.', document.currentScript.src);
  const $ = id => document.getElementById(id);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const status = $('family-status');
  const password = $('family-password');
  let currentVault = null;
  let working = false;
  let savedStore;
  let config;

  function rememberedStore() {
    if (!savedStore) savedStore = new Promise((resolve,reject) => {
      const req=indexedDB.open('family-room-v1:'+root.pathname,1);
      req.onupgradeneeded=()=>req.result.createObjectStore('access');
      req.onsuccess=()=>resolve(req.result);
      req.onerror=()=>reject(req.error);
      req.onblocked=()=>reject(new Error('storage unavailable'));
    });
    return savedStore;
  }
  async function deviceKey(action, salt, key) {
    const db=await rememberedStore();
    return new Promise((resolve,reject)=>{
      const tx=db.transaction('access',action==='get'?'readonly':'readwrite');
      const store=tx.objectStore('access');
      let result;
      if(action==='get'){
        const request=store.get(salt);
        request.onsuccess=()=>{result=request.result;};
      } else {
        store.clear();
        if(action==='save') store.put(key,salt);
      }
      tx.oncomplete=()=>resolve(result);
      tx.onerror=tx.onabort=()=>reject(tx.error || new Error('storage unavailable'));
    });
  }
  async function requestFile(relative, options) {
    const response=await fetch(new URL(relative,root), options);
    if (!response.ok) throw new Error('resource unavailable');
    return response;
  }
  async function getConfig() {
    if(config) return config;
    const data=await (await requestFile('config.json',{cache:'no-store'})).json();
    if(data.v!==1 || data.iterations!==600000 || !/^[a-f\d]+\.bin$/i.test(data.manifest) ||
       typeof data.salt!=='string' || atob(data.salt).length!==16) throw new Error('configuration invalid');
    config=data;
    return data;
  }
  function supported() {
    return window.isSecureContext && window.crypto && window.crypto.subtle;
  }
  async function deriveKey(phrase,cfg){
    const material=await crypto.subtle.importKey('raw',encoder.encode(phrase),'PBKDF2',false,['deriveKey']);
    const salt=Uint8Array.from(atob(cfg.salt),c=>c.charCodeAt(0));
    return crypto.subtle.deriveKey({name:'PBKDF2',hash:'SHA-256',iterations:cfg.iterations,salt},
      material,{name:'AES-GCM',length:256},false,['decrypt']);
  }
  async function decryptFile(key,blob,name,signal) {
    if(!/^[a-f\d]+\.bin$/i.test(blob)) throw new Error('invalid resource identifier');
    const data=await (await requestFile('vault/'+blob,{signal})).arrayBuffer();
    if(data.byteLength<28) throw new Error('incomplete download');
    return crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(data,0,12),additionalData:encoder.encode(name)},
      key,new Uint8Array(data,12));
  }
  function newVault(key, files) {
    const urls=new Map(), inflight=new Map();
    const controller=new AbortController();
    function record(name){
      if(!Object.prototype.hasOwnProperty.call(files,name)) throw new Error('missing game resource');
      return files[name];
    }
    async function bytes(name){
      const item=record(name);
      return decryptFile(key,item.blob,name,controller.signal);
    }
    function objectUrl(name,body,mime){
      if(controller.signal.aborted) throw new Error('locked');
      const url=URL.createObjectURL(new Blob([body],{type:mime}));
      urls.set(name,url);
      return url;
    }
    function load(name){
      if(urls.has(name)) return Promise.resolve(urls.get(name));
      if(!inflight.has(name)){
        const task=bytes(name).then(data=>objectUrl(name,data,record(name).mime))
          .finally(()=>inflight.delete(name));
        inflight.set(name,task);
      }
      return inflight.get(name);
    }
    return {
      load,ready:name=>urls.get(name)||null,files,objectUrl,
      async text(name){return decoder.decode(await bytes(name));},
      dispose(){
        controller.abort();
        for(const url of urls.values()) URL.revokeObjectURL(url);
        urls.clear();
      }
    };
  }
  function gamePath(href, relative='index.html'){
    const u=new URL(href,new URL(relative,root));
    if(u.origin!==root.origin || !u.pathname.startsWith(root.pathname)) throw new Error('unexpected game resource');
    return decodeURIComponent(u.pathname.slice(root.pathname.length));
  }
  async function makeDocument(vault){
    const page=new DOMParser().parseFromString(await vault.text('index.html'),'text/html');
    const scripts=Array.from(page.querySelectorAll('script[src]'));
    const styles=Array.from(page.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all([
      ...Object.keys(vault.files).filter(name=>vault.files[name].mime.startsWith('image/')).map(vault.load),
      ...scripts.map(async script=>{script.src=await vault.load(gamePath(script.getAttribute('src')));})
    ]);
    await Promise.all(styles.map(async link=>{
      const name=gamePath(link.getAttribute('href'));
      const css=(await vault.text(name)).replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g,(_all,_quote,href)=>{
        const url=vault.ready(gamePath(href.trim(),name));
        if(!url) throw new Error('missing image');
        return 'url("'+url+'")';
      });
      link.href=vault.objectUrl(name,css,'text/css');
    }));
    return '<!doctype html>\n'+page.documentElement.outerHTML;
  }
  function closeGame(){
    const frame=$('family-game');
    if(frame){
      const voice=frame.contentWindow && frame.contentWindow.ElementVoice;
      if(voice && typeof voice.dispose==='function') voice.dispose();
      frame.remove();
    }
    delete window.familyAssets;
    if(currentVault) currentVault.dispose();
    currentVault=null;
    $('family-room').hidden=true;
    $('family-gate').hidden=false;
  }
  function mount(html){
    return new Promise((resolve,reject)=>{
      const frame=document.createElement('iframe');
      frame.id='family-game';
      frame.title='家庭游戏';
      frame.allow='autoplay';
      frame.onload=()=>{
        const check=frame.contentDocument && frame.contentDocument.getElementById('launch-notice');
        if(check && check.hidden) resolve();
        else reject(new Error('game startup failed'));
      };
      frame.srcdoc=html;
      $('family-stage').append(frame);
    });
  }
  async function unlock(key,cfg,fromDevice){
    let manifest;
    try{
      manifest=JSON.parse(decoder.decode(await decryptFile(key,cfg.manifest,'manifest-v1')));
    }catch(e){
      if(e.name!=='OperationError') throw e;
      if(fromDevice) await deviceKey('clear').catch(()=>{});
      status.textContent=fromDevice?'请重新输入家庭口令。':'口令不对，请检查字母、数字和短横线。';
      password.focus();
      return;
    }
    password.value='';
    status.textContent='正在打开游戏…';
    const vault=newVault(key,manifest.files);
    currentVault=vault;
    window.familyAssets=Object.freeze({ready:vault.ready,load:vault.load});
    const html=await makeDocument(vault);
    // Only the first card is warmed on entry. Further recordings are decrypted on demand.
    if(vault.files['pearl-voice/card-1.mp3']) await vault.load('pearl-voice/card-1.mp3');
    // Give the canvas a real viewport while the game initializes.
    $('family-room').hidden=false;
    $('family-gate').hidden=true;
    await mount(html);
    let note='';
    if(!fromDevice){
      try{
        if($('family-remember').checked) await deviceKey('save',cfg.salt,key);
        else await deviceKey('clear');
      }catch{
        if($('family-remember').checked) note='本次已进入，下次需要再输口令。';
      }
    }
    $('family-device-note').textContent=note;
  }
  function busy(yes){
    working=yes;
    $('family-enter').disabled=yes;
    $('family-lock').disabled=yes;
  }
  function reportError(){
    closeGame();
    status.textContent='游戏加载失败，请检查网络后重试。';
  }
  $('family-form').addEventListener('submit',async e=>{
    e.preventDefault();
    if(working) return;
    if(!supported()){status.textContent='请使用支持安全连接的新版浏览器打开。';return;}
    const phrase=password.value.trim();
    if(!phrase){password.focus();return;}
    busy(true);
    status.textContent='正在核对口令…';
    try{
      const cfg=await getConfig();
      await unlock(await deriveKey(phrase,cfg),cfg,false);
    }catch{reportError();}
    finally{busy(false);}
  });
  $('family-lock').addEventListener('click',async()=>{
    if(working) return;
    busy(true);
    closeGame();
    $('family-remember').checked=false;
    password.value='';
    try{
      await deviceKey('clear');
      status.textContent='已退出并锁定。';
    }catch{
      status.textContent='已关闭游戏。如曾记住这台设备，请清除此站点数据以忘记口令。';
    }finally{busy(false);}
  });
  (async()=>{
    if(!supported()) return;
    busy(true);
    try{
      const cfg=await getConfig();
      const key=await deviceKey('get',cfg.salt).catch(()=>null);
      if(key){
        status.textContent='正在打开游戏…';
        await unlock(key,cfg,true);
      }
    }catch{reportError();}
    finally{busy(false);}
  })();
})();
