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
  const offline = window.FamilyOfflineLibrary.open(root);
  let entryRelease;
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
  async function readFile(relative,options={},timeout=12000) {
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),timeout);
    try {
      const response=await fetch(new URL(relative,root),{...options,signal:controller.signal});
      if (!response.ok) throw new Error('resource unavailable');
      return await response.arrayBuffer();
    } finally {clearTimeout(timer);}
  }
  async function readConfig() {
    const data=JSON.parse(decoder.decode(await readFile('config.json',{cache:'no-store'})));
    if(data.v!==1 || data.iterations!==600000 || !/^[a-f\d]+\.bin$/i.test(data.manifest) ||
       typeof data.salt!=='string' || atob(data.salt).length!==16) throw new Error('configuration invalid');
    return data;
  }
  function sameRelease(a,b) {
    return !!a && !!b && a.manifest===b.manifest && a.salt===b.salt && a.iterations===b.iterations;
  }
  async function networkRelease(cfg) {
    const encrypted=await readFile('vault/'+cfg.manifest,{cache:'no-store'});
    return {config:cfg,encrypted,ready:[]};
  }
  async function getEntryRelease() {
    if(entryRelease) return entryRelease;
    const saved=await offline.load().catch(()=>null);
    entryRelease=saved || await networkRelease(await readConfig());
    return entryRelease;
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
  async function openManifest(key,release) {
    const bytes=await decodeAsset(key,'manifest-v1',release.encrypted);
    const manifest=JSON.parse(decoder.decode(bytes));
    if(!Array.isArray(manifest.games) || !manifest.games.length || !manifest.files) throw new Error('Game library missing');
    return manifest;
  }
  function fetchAsset(blob) {
    return readFile('vault/'+blob,{},40000);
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
      prepareOffline(library,game);
    } catch{
      if(currentGame!==run) return;
      showLobby();
      $('library-status').textContent='游戏暂时打不开。如果这台设备还没下载完成，请联网后再试。';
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
    const complete=session.shellReady && session.ready.has(session.tokens.get(game.id)) && (done===total || session.newVersion);
    const percent=complete?100:Math.min(99,total?Math.floor(done*100/total):0);
    const active=!!session.preparing && session.wanted.has(game.id);
    $('offline-progress').value=percent;
    const retryUpdate=complete && !!session.issue && !active;
    $('offline-status').textContent=!available ? '这个浏览器不能保存下载，仍可在线玩。' :
      complete ? '可离线打开 · 100%'+(session.newVersion?' · 新版已备好，下次打开时使用':
        retryUpdate?' · 更新未完成，当前版本仍可游玩':' · 已保存在这台设备') :
      session.issue && !active ? session.issue :
      done===total ? '正在准备离线入口…' :
      percent+'% · '+done+' / '+total+' 个资源'+(active?' · 下载中…':'');
    $('offline-download').disabled=active || !available || !total || (complete && !retryUpdate);
    $('offline-download').textContent=retryUpdate?'重试更新':complete?'已下载':active?'下载中…':done?'继续下载':'下载全部资源';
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
  async function gameTokens(games) {
    return new Map(await Promise.all(games.map(async game=>{
      const digest=await crypto.subtle.digest('SHA-256',encoder.encode('family-game-default:'+game.id));
      return [game.id,btoa(String.fromCharCode(...new Uint8Array(digest)))];
    })));
  }

  async function stageRelease(session,checkOnline) {
    // Read the committed release before contacting the server. Another tab can finish
    // a newer download while this one is waiting for the network.
    const base=await offline.load();
    let release=base || session.release;
    if(checkOnline && navigator.onLine!==false) {
      const latest=await readConfig();
      if(!sameRelease(latest,release.config)) release=await networkRelease(latest);
    }
    if(release.config.salt!==session.release.config.salt) throw new Error('Family key changed');
    const isPlayingVersion=sameRelease(session.release.config,release.config);
    const manifest=isPlayingVersion?session.manifest:await openManifest(session.key,release);
    const tokens=isPlayingVersion?session.tokens:await gameTokens(manifest.games);
    const games=new Map(manifest.games.map(game=>[tokens.get(game.id),gameFiles(game,manifest.files)]));
    const include=Array.from(session.wanted,id=>tokens.get(id)).filter(Boolean);
    if(!include.length && !base?.ready.length) return;
    const required=new Set([...include,...(base?.ready || [])]);
    if(manifest.games.some(g=>g.kind==='web' && required.has(tokens.get(g.id)))) {
      await window.FamilyWebGame.prepare();
    }
    const isCurrent=()=>library===session;
    const snapshot=await offline.stage({
      base,config:release.config,encrypted:release.encrypted,games,include,isCurrent,
      inventory:session.assets.inventory,
      read:(name,file)=>session.assets.read(file.blob,name,data=>decodeAsset(session.key,name,data))
    });
    if(!isCurrent()) return;
    session.ready=new Set(snapshot.ready);
    session.newVersion=!sameRelease(session.release.config,snapshot.config);
    session.shellReady=await window.FamilyShell.ready();
    if(!session.shellReady) session.issue='离线入口尚未保存，请联网后在这里重试。';
  }

  function prepareOffline(session,game,checkOnline=false) {
    const additional=game && !session.wanted.has(game.id);
    if(game) session.wanted.add(game.id);
    session.checkOnline ||= checkOnline;
    if(session.preparing) {
      if(additional || checkOnline) session.repeat=true;
      return;
    }
    session.issue='';
    session.preparing=(async ()=>{
      do {
        session.repeat=false;
        const check=session.checkOnline;
        session.checkOnline=false;
        try {
          await stageRelease(session,check);
        } catch {
          session.issue='离线准备未完成，请检查网络和设备存储后重试。';
        }
      } while(session.repeat && library===session);
    })().finally(()=>{
      session.preparing=null;
      if(library===session) paintDownload();
    });
    paintDownload();
  }
  $('offline-download').addEventListener('click',()=>{
    if(selectedDownload) prepareOffline(selectedDownload.session,selectedDownload.game,true);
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
  async function unlock(key,release,fromDevice){
    const cfg=release.config;
    let manifest;
    try{
      manifest=await openManifest(key,release);
    }catch(e){
      entryRelease=null;
      if(e.name!=='OperationError') throw e;
      status.textContent=fromDevice?'解锁未成功，请重试或输入家庭口令。':'口令不对，请检查字母、数字和短横线。';
      password.focus();
      return;
    }
    password.value='';
    const tokens=await gameTokens(manifest.games);
    const assets=window.FamilyAssetCache.open(root,cfg.salt,fetchAsset);
    const session={key,release,manifest,files:manifest.files,assets,vault:newVault(key,manifest.files,assets),
      tokens,wanted:new Set(),ready:new Set(release.ready),shellReady:false};
    window.FamilyShell.ready().then(available=>{
      session.shellReady=available;
      if(library===session) paintDownload();
    });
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
    // A family with one game can finish the first download from the lobby.
    prepareOffline(session,manifest.games.length===1?manifest.games[0]:null,release.ready.length>0);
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
    status.textContent='暂时打不开大厅。首次准备或本机资料已清除时，请联网再打开。';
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
      const release=await getEntryRelease();
      await unlock(await deriveKey(phrase,release.config),release,false);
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
    entryRelease=null;
    $('family-remember').checked=false;
    password.value='';
    try{
      await deviceKey('clear');
      status.textContent='已退出并锁定。';
    }catch{
      status.textContent='已关闭游戏。如曾记住这台设备，请清除此站点数据以忘记口令。';
    }finally{busy(false);}
  });
  async function enterWithDeviceKey() {
    if(!supported() || working || library) return;
    busy(true);
    try{
      const release=await getEntryRelease();
      const key=await deviceKey('get',release.config.salt).catch(()=>null);
      if(key){status.textContent='正在打开游戏大厅…';await unlock(key,release,true);}
    }catch{reportError();}
    finally{busy(false);}
  }
  function checkOnReturn() {
    if(navigator.onLine===false) return;
    window.FamilyShell.update().catch(()=>{});
    if(library) prepareOffline(library,null,true);
    else enterWithDeviceKey();
  }
  window.addEventListener('online',checkOnReturn);
  window.addEventListener('pageshow',e=>{if(e.persisted) checkOnReturn();});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden) checkOnReturn();});
  enterWithDeviceKey();
})();
