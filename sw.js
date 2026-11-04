// Network-first app shell: online → always the latest files (updates apply on next open);
// offline or slow (>2.5s) → cached copy. `cache: 'no-cache'` bypasses GitHub Pages' 10-min HTTP cache.
// Cache name includes the scope so several instances on one github.io origin (/sop/, /SOP1/) keep separate caches.
const CACHE = self.registration.scope + '|v5';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  // Delete only this scope's old versions, plus legacy unscoped names (sop-v1..v4)
  const mine = k => k.startsWith(self.registration.scope + '|') || /^sop-v\d+$/.test(k);
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => mine(k) && k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return; // API calls go straight to network
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await Promise.race([
        fetch(e.request.url, { cache: 'no-cache' }),
        new Promise((_, reject) => setTimeout(reject, 2500)),
      ]);
      if (res.ok) cache.put(e.request, res.clone());
      return res;
    } catch {
      return (await cache.match(e.request, { ignoreSearch: true })) || Response.error();
    }
  })());
});
