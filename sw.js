// Hammerfall Games: offline support for the games site (Knightfall, Wet Paint).
// Network first (so updates show up right away), falling back to the saved copy when offline.
const CACHE='hammerfall-v176';
const PRECACHE=['./','./index.html','./manifest.webmanifest','./icon-192.png','./icon-512.png','./auth.js','./firebase-config.js',
  './chess/','./chess/index.html','./chess/puzzles.js?v=2','./chess/piecesets.js?v=1','./chess/openings-data.js?v=2','./chess/openings.js?v=4','./chess/manifest.webmanifest','./chess/icon-192.png','./chess/icon-512.png','./chess/preview.jpg'];
self.addEventListener('install',e=>{
  e.waitUntil(caches.open(CACHE).then(c=>c.addAll(PRECACHE)).then(()=>self.skipWaiting()));
});
self.addEventListener('activate',e=>{
  e.waitUntil(caches.keys().then(async keys=>{
      const old=keys.filter(k=>k!==CACHE);
      await Promise.all(old.map(k=>caches.delete(k)));
      await self.clients.claim();
      const cs=await self.clients.matchAll({type:'window'});
      // an update replaced an older version: tell open pages (they show an update bar with a Refresh button)
      // instead of reloading them, so nobody loses a game in progress
      cs.forEach(c=>c.postMessage(old.length?'updated':'cached'));
    }));
});
self.addEventListener('fetch',e=>{
  const req=e.request,url=new URL(req.url);
  if(req.method!=='GET'||url.origin!==location.origin)return;
  // only handle the games site itself; leave the rest of the domain (Forge, Ironclad) alone
  if(!url.pathname.startsWith(new URL('./',self.registration.scope).pathname))return;
  if(url.searchParams.has('ping')||url.searchParams.has('vcheck'))return; // connection and version checks must really reach the network
  if(url.pathname.endsWith('.mp4'))return; // videos stream in pieces; let the browser handle them
  if(url.pathname.startsWith('/ironclad/')||url.pathname.startsWith('/games/'))return; // separate project / old-address redirects
  e.respondWith(
    fetch(req,{cache:'no-cache'}).then(res=>{
      if(res.ok){const copy=res.clone();caches.open(CACHE).then(c=>c.put(req,copy));}
      return res;
    }).catch(()=>caches.match(req,{ignoreSearch:true}).then(r=>r||(req.mode==='navigate'?caches.match('./index.html'):Response.error())))
  );
});
