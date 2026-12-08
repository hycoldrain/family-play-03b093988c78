(() => {
  'use strict';
  const root = new URL('.', document.currentScript.src);
  const $ = id => document.getElementById(id);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const status = $('family-status');
  const password = $('family-password');
  const defaultButton = $('family-default');
  const defaultChoice = $('family-default-choice');
  const preferenceKey = 'family-default-v1:'+root.pathname;
  let library = null;
  let currentGame = null;
  let working = false;
  let savedStore;
  let config;
  let selectedDownload = null;
  let viewStamp = 0;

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
  async function fetchAsset(blob) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 40000);
    try {
      return await (await requestFile('vault/'+blob,{signal:controller.signal})).arrayBuffer();
    } finally { clearTimeout(timer); }
  }
  function gameFiles(game, files) {
    const prefix = game.kind === 'web' ? 'games/'+game.id+'/' : '';
    const art = new Set([game.cover,...(game.art || [])]);
    return Object.fromEntries(Object.entries(files).filter(([name]) =>
      art.has(name) || (prefix ? name.startsWith(prefix) : !name.startsWith('games/'))));
  }
  function decodeAsset(key, name, data) {
    if(data.byteLength<28) throw new Error('incomplete download');
    return crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(data,0,12),additionalData:encoder.encode(name)},
      key,new Uint8Array(data,12));
  }
  function newVault(key, files, assets) {
    const urls=new Map(), inflight=new Map();
    const controller=new AbortController();
    function record(name){
      if(!Object.prototype.hasOwnProperty.call(files,name)) throw new Error('missing game resource');
      return files[name];
    }
    async function bytes(name){
      const item=record(name);
      if(controller.signal.aborted) throw new DOMException('Closed','AbortError');
      if(!/^[a-f\d]+\.bin$/i.test(item.blob)) throw new Error('invalid resource identifier');
      const result = await assets.read(item.blob, name, data => decodeAsset(key,name,data));
      if(controller.signal.aborted) throw new DOMException('Closed','AbortError');
      return result;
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
      bytes,load,ready:name=>urls.get(name)||null,files,objectUrl,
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
  async function makeDocument(vault,entry){
    const page=new DOMParser().parseFromString(await vault.text(entry),'text/html');
    const scripts=Array.from(page.querySelectorAll('script[src]'));
    const styles=Array.from(page.querySelectorAll('link[rel="stylesheet"]'));
    await Promise.all([
      ...Object.keys(vault.files).filter(name=>vault.files[name].mime.startsWith('image/')).map(vault.load),
      ...scripts.map(async script=>{script.src=await vault.load(gamePath(script.getAttribute('src'),entry));})
    ]);
    await Promise.all(styles.map(async link=>{
      const name=gamePath(link.getAttribute('href'),entry);
      const css=(await vault.text(name)).replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g,(_all,_quote,href)=>{
        const url=vault.ready(gamePath(href.trim(),name));
        if(!url) throw new Error('missing image');
        return 'url("'+url+'")';
      });
      link.href=vault.objectUrl(name,css,'text/css');
    }));
    return '<!doctype html>\n'+page.documentElement.outerHTML;
  }
  function stopGame(){
    const run=currentGame;
    currentGame=null;
    if(!run) return;
    run.controller.abort();
    const frame=run.stage.querySelector('iframe');
    try{
      if(frame && run.game.kind!=='web'){
        const voice=frame.contentWindow && frame.contentWindow.ElementVoice;
        if(voice && typeof voice.dispose==='function') voice.dispose();
      }
      if(run.cleanup) run.cleanup();
    }catch{
      // A game that has already torn down its own runtime can still be left safely.
    }finally{
      run.stage.remove();
      delete window.familyAssets;
      run.vault.dispose();
    }
  }
  function readDefault(){
    try{return localStorage.getItem(preferenceKey);}catch{return null;}
  }
  function writeDefault(token){
    try{
      if(token) localStorage.setItem(preferenceKey,token);
      else localStorage.removeItem(preferenceKey);
      return true;
    }catch{return false;}
  }
  function updateDefaultButton(){
    const token=readDefault();
    let defaultId='';
    if(library) for(const [id,value] of library.tokens) if(value===token) defaultId=id;
    const selected=Boolean(currentGame && currentGame.game.id===defaultId);
    defaultButton.setAttribute('aria-pressed',String(selected));
    defaultButton.textContent=selected?'取消默认游戏':'设为默认游戏';
    defaultChoice.value=defaultId;
  }
  function savePreference(token){
    if(!writeDefault(token)) $('family-device-note').textContent='这台设备暂时无法保存默认游戏。';
    updateDefaultButton();
  }
  function lockRoom(){
    closeSettings();
    stopGame();
    $('family-game-settings').hidden=true;
    if(library) library.vault.dispose();
    library=null;
    $('family-library').replaceChildren();
    $('library-status').textContent='';
    $('family-device-note').textContent='';
    $('family-lobby').hidden=true;
    $('family-stage').hidden=true;
    $('family-back').hidden=true;
    defaultButton.hidden=true;
    $('family-default-more').hidden=true;
    defaultChoice.replaceChildren();
    $('family-room').hidden=true;
    $('family-gate').hidden=false;
  }
  function mount(html,run){
    return new Promise((resolve,reject)=>{
      const frame=document.createElement('iframe');
      frame.id='family-game';
      frame.title=run.game.title;
      frame.allow='autoplay';
      const cancel=()=>reject(new Error('Game launch cancelled'));
      run.controller.signal.addEventListener('abort',cancel,{once:true});
      frame.onload=()=>{
        run.controller.signal.removeEventListener('abort',cancel);
        const check=frame.contentDocument && frame.contentDocument.getElementById('launch-notice');
        if(check && check.hidden) resolve();
        else reject(new Error('game startup failed'));
      };
      frame.srcdoc=html;
      run.stage.append(frame);
    });
  }

  function showLobby(){
    $('family-game-settings').hidden=true;
    const last=currentGame && currentGame.button;
    stopGame();
    $('family-room').classList.remove('in-game');
    $('family-stage').hidden=true;
    $('family-back').hidden=true;
    defaultButton.hidden=true;
    $('family-default-more').hidden=true;
    $('family-lobby').hidden=false;
    if(last && last.isConnected) last.focus();
    else $('library-heading').focus();
  }
  async function launch(game,button){
    if(currentGame || !library) return;
    const files=gameFiles(game,library.files);
    const stage=document.createElement('div');
    stage.className='active-stage';
    const loading=document.createElement('p');
    loading.className='stage-loading';
    loading.setAttribute('role','status');
    loading.textContent='正在打开游戏…';
    stage.append(loading);
    const vault=newVault(library.key,files,library.assets);
    const controller=new AbortController();
    const run={game,button,controller,vault,stage};
    currentGame=run;
    $('library-status').textContent='';
    $('family-room').classList.add('in-game');
    $('family-back').hidden=false;
    $('family-game-settings').hidden=false;
    defaultButton.hidden=false;
    defaultButton.disabled=true;
    $('family-default-more').hidden=library.tokens.size<2;
    defaultChoice.disabled=true;
    updateDefaultButton();
    $('family-lobby').hidden=true;
    $('family-stage').hidden=false;
    $('family-stage').replaceChildren(stage);
    $('family-back').focus();
    try{
      if(game.kind==='web'){
        const cleanup=await window.FamilyWebGame.open({game,vault,stage,root,signal:controller.signal});
        if(currentGame!==run){if(cleanup) cleanup();return;}
        run.cleanup=cleanup;
      } else {
        window.familyAssets=Object.freeze({ready:vault.ready,load:vault.load});
        const [html]=await Promise.all([makeDocument(vault,game.entry),vault.load('pearl-voice/card-1.mp3')]);
        if(currentGame!==run) return;
        await mount(html,run);
      }
      if(currentGame!==run) return;
      loading.remove();
      defaultButton.disabled=false;
      defaultChoice.disabled=false;
    } catch{
      if(currentGame!==run) return;
      if(library.tokens.get(game.id)===readDefault()) writeDefault(null);
      showLobby();
      $('library-status').textContent='游戏没能打开，点封面可以再试一次。';
    }
  }

  const settings = $('offline-settings');
  function closeSettings() {
    selectedDownload=null;
    ++viewStamp;
    if (settings.open) {
      if (typeof settings.close==='function') settings.close();
      else settings.removeAttribute('open');
    }
  }
  async function paintDownload() {
    const view = selectedDownload;
    if (!view) return;
    const stamp = ++viewStamp;
    const {files, session, game}=view;
    const present = await session.assets.inventory();
    const done = files.filter(([,file])=>present.has(file.blob)).length;
    const available = await session.assets.available();
    if (stamp!==viewStamp || selectedDownload!==view) return;
    const total = files.length;
    const percent=total?Math.floor(done*100/total):0;
    const active=session.downloads.has(game.id);
    $('offline-progress').value=percent;
    $('offline-status').textContent=!available ? '这个浏览器不能保存下载，仍可在线玩。' :
      percent===100 ? '100% · '+done+' / '+total+' 个资源已保存在本机' :
      percent+'% · '+done+' / '+total+' 个资源'+(active?' · 下载中…':
        session.failures.has(game.id)?' · 有资源未保存，可重试':'');
    $('offline-download').disabled=active || !available || !total || percent===100;
    $('offline-download').textContent=percent===100?'已下载':active?'下载中…':done?'继续下载':'下载全部资源';
  }
  function showSettings(game,session) {
    selectedDownload={game,session,files:Object.entries(gameFiles(game,session.files))};
    $('offline-heading').textContent=game.title+' · 下载设置';
    $('offline-progress').value=0;
    $('offline-status').textContent='正在检查本机资源…';
    $('offline-download').disabled=true;
    if (!settings.open) {
      if (typeof settings.showModal==='function') settings.showModal();
      else settings.setAttribute('open','');
    }
    paintDownload();
  }
  $('offline-close').addEventListener('click',closeSettings);
  settings.addEventListener('close',()=>{ if (!settings.open) { selectedDownload=null; ++viewStamp; } });
  $('offline-download').addEventListener('click',async ()=>{
    const view=selectedDownload;
    if(!view) return;
    const {game,files,session}=view;
    if(session.downloads.has(game.id)) return;
    session.downloads.add(game.id);
    session.failures.delete(game.id);
    paintDownload();
    let cursor=0, failed=false;
    const present=await session.assets.inventory();
    async function downloadNext() {
      while(library===session && cursor<files.length) {
        const [name,file]=files[cursor++];
        if(present.has(file.blob)) continue;
        try {
          await session.vault.bytes(name);
        } catch { failed=true; }
      }
    }
    try {
      await Promise.all([downloadNext(),downloadNext(),downloadNext()]);
      const results=await session.assets.inventory();
      if(files.some(([,file])=>!results.has(file.blob))) failed=true;
    } finally {
      session.downloads.delete(game.id);
      if(failed) session.failures.add(game.id);
      paintDownload();
    }
  });
  $('family-game-settings').addEventListener('click',()=>{
    if(library && currentGame) showSettings(currentGame.game,library);
  });
  function gameCard(game,session){
    const button=document.createElement('button');
    button.type='button';
    button.className='game-card';
    button.dataset.gameId=game.id;
    button.setAttribute('aria-label','开始玩：'+game.title);
    const art=document.createElement('span');
    art.className='card-art';
    art.setAttribute('aria-hidden','true');
    const paths=[game.cover,...(game.art || [])];
    paths.forEach((name,i)=>{
      if(!name || !session.files[name]) return;
      const image=new Image();
      image.alt='';
      image.draggable=false;
      image.className=i===0?'cover-image':'cover-layer layer-'+i;
      session.vault.load(name).then(url=>{
        if(library!==session) return;
        image.src=url;
        art.append(image);
      }).catch(()=>{ /* The card remains playable if only an illustration fails to load. */ });
    });
    const caption=document.createElement('span');
    caption.className='card-caption';
    const copy=document.createElement('span');
    copy.className='card-copy';
    const title=document.createElement('strong');
    title.textContent=game.title;
    const description=document.createElement('span');
    description.textContent=game.description || '';
    copy.append(title,description);
    const play=document.createElement('span');
    play.className='card-play';
    play.textContent='开始玩';
    caption.append(copy,play);
    button.append(art,caption);
    button.addEventListener('click',()=>launch(game,button));
    const tile=document.createElement('div');
    tile.className='game-tile';
    const options=document.createElement('button');
    options.type='button';
    options.className='game-options';
    options.textContent='↓ 下载设置';
    options.setAttribute('aria-label',game.title+'：下载设置');
    options.addEventListener('click',()=>showSettings(game,session));
    tile.append(button,options);
    return tile;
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
    if(!Array.isArray(manifest.games) || !manifest.games.length) throw new Error('Game library missing');
    const tokens=new Map(await Promise.all(manifest.games.map(async game=>{
      const digest=await crypto.subtle.digest('SHA-256',encoder.encode('family-game-default:'+game.id));
      return [game.id,btoa(String.fromCharCode(...new Uint8Array(digest)))];
    })));
    const assets=window.FamilyAssetCache.open(root,cfg.salt,fetchAsset);
    const session={key,files:manifest.files,assets,vault:newVault(key,manifest.files,assets),tokens,downloads:new Set(),failures:new Set()};
    let repaintTimer;
    assets.notify.addEventListener('saved',()=>{
      if(selectedDownload?.session!==session || repaintTimer) return;
      repaintTimer=setTimeout(()=>{repaintTimer=null;paintDownload();},150);
    });
    library=session;
    const cards=manifest.games.map(game=>gameCard(game,session));
    $('family-library').replaceChildren(...cards);
    defaultChoice.replaceChildren(new Option('每次先看大厅',''),...manifest.games.map(game=>new Option(game.title,game.id)));
    $('family-room').hidden=false;
    $('family-gate').hidden=true;
    const preferred=readDefault();
    const index=preferred ? manifest.games.findIndex(game=>tokens.get(game.id)===preferred) : -1;
    if(index>=0) launch(manifest.games[index],cards[index].querySelector('.game-card'));
    else{
      if(preferred) writeDefault(null);
      showLobby();
    }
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
    lockRoom();
    status.textContent='大厅加载失败，请检查网络后重试。';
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
  defaultButton.addEventListener('click',()=>{
    if(!currentGame || defaultButton.disabled) return;
    const token=library.tokens.get(currentGame.game.id);
    savePreference(token===readDefault()?null:token);
  });
  defaultChoice.addEventListener('change',()=>{
    if(currentGame && !defaultChoice.disabled) savePreference(library.tokens.get(defaultChoice.value) || null);
  });
  window.addEventListener('storage',event=>{
    if(currentGame && (event.key===preferenceKey || event.key===null)) updateDefaultButton();
  });
  $('family-back').addEventListener('click',showLobby);
  $('family-lock').addEventListener('click',async()=>{
    if(working) return;
    busy(true);
    lockRoom();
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
        status.textContent='正在打开游戏大厅…';
        await unlock(key,cfg,true);
      }
    }catch{reportError();}
    finally{busy(false);}
  })();
})();
