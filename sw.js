// 離線快取 + 接收從其他 App 分享進來的檔案
const VER = 'v1';
const CORE = ['./', 'index.html', 'manifest.webmanifest', 'js/app.js', 'js/store.js', 'js/export.js', 'js/worker.js', 'js/compile.js',
  'lib/dist/libredwg-web.js', 'lib/wasm/libredwg-web.js', 'lib/wasm/libredwg-web.wasm', 'icons/icon-192.png', 'icons/icon-512.png', 'samples/example_2018.js'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(VER).then((c) => c.addAll(CORE)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VER && k !== 'shared-files').map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    e.respondWith((async () => {
      const form = await e.request.formData();
      const f = form.get('file');
      if (f) {
        const c = await caches.open('shared-files');
        await c.put('shared-file', new Response(f, { headers: { 'x-name': encodeURIComponent(f.name || 'shared.dwg') } }));
      }
      return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
    })());
    return;
  }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // 大檔（解析引擎）快取優先；其他先用網路取得最新版，離線時用快取
  if (url.pathname.includes('/lib/') || url.pathname.includes('/samples/')) {
    e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request).then((res) => { if (res.ok) { const cp = res.clone(); caches.open(VER).then((c) => c.put(e.request, cp)); } return res; })));
    return;
  }
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const cp = r.clone(); caches.open(VER).then((c) => c.put(e.request, cp)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))));
});
