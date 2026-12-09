/* Messenger 分层资源 Service Worker
   策略：
   - 资源（assets/*，文件名带内容哈希，不可变）→ 缓存优先，命中即秒回；
     没命中就正常下载，顺手存进缓存（不给首屏多加一次下载）。
   - game.html / index.html / cover → 先给缓存，后台悄悄更新（stale-while-revalidate），
     下过之后再来立刻显示。

   关键：install 里**不预取任何大文件**。以前预取 App3D（2MB）会和游戏自己的
   首屏加载抢带宽，等于同一个文件下两遍，第一次进来反而更慢。
   现在第一次只下当次真正要用的，下过的全留在本地，第二次全程走缓存。 */

const VERSION = "msg-split-v2";
const GAME_CACHE = VERSION + "-game";
const ASSET_CACHE = VERSION + "-asset";

self.addEventListener("install", (e) => {
  e.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.map((k) => (k.indexOf(VERSION) === 0 ? null : caches.delete(k)))))
      .then(() => self.clients.claim())
  );
});

function isAsset(url) {
  return url.pathname.indexOf("/assets/") !== -1;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  /* 分级资源：缓存优先（文件名带哈希，永不改变） */
  if (isAsset(url)) {
    event.respondWith(
      caches.open(ASSET_CACHE).then((cache) =>
        cache.match(req, { ignoreSearch: true }).then((hit) => {
          if (hit) return hit;
          return fetch(req).then((res) => {
            if (res && (res.ok || res.type === "opaque")) {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          });
        })
      )
    );
    return;
  }

  /* 页面与封面：先给缓存，后台更新 */
  const name = decodeURIComponent(url.pathname.split("/").pop() || "");
  if (name === "" || name === "index.html" || name === "game.html" || /^cover.*\.(jpg|png)$/.test(name)) {
    event.respondWith(
      caches.open(GAME_CACHE).then((cache) =>
        cache.match(req, { ignoreSearch: true }).then((hit) => {
          const net = fetch(req).then((res) => {
            if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
            return res;
          }).catch(() => hit);
          return hit || net;
        })
      )
    );
  }
});
