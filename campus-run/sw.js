/* 阳光校园跑 PWA Service Worker
   目的：让页面可「添加到主屏幕」并以独立应用(standalone)打开 —— 只剩手机系统状态栏、无浏览器地址栏/工具栏。
   策略：核心壳 app-shell 预缓存（cache-first），其余同源资源按需缓存（stale-while-revalidate），失败回退网络。 */
const VERSION = 'campus-run-v3';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/logo_sdu4.png'
];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(
    caches.open(VERSION).then((c) => Promise.allSettled(SHELL.map((u) => c.add(u))))
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 只管同源

  // 导航请求：网络优先，且绕开浏览器 HTTP 缓存（cache:'no-store'）——壳更新后
  // 老用户第一次打开就能拿到新壳，不用等 max-age 过期；拿不到再回退缓存的 index.html（离线可开）
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req, { cache: 'no-store' }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  // 其他同源资源：cache-first，命中即回，未命中拉网并写入缓存
  e.respondWith(
    caches.match(req).then((hit) => {
      if (hit) return hit;
      return fetch(req).then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => hit);
    })
  );
});
