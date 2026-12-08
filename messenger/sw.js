/* Messenger 分层资源 Service Worker
   策略：
   - 分级资源（assets/*，文件名带内容哈希，不可变）→ 缓存优先，命中即秒回。
   - game.html / index.html / cover → 先缓存后网络（stale-while-revalidate），
     下过一次后再次进入立刻显示，同时后台悄悄更新。
   目的：第一次进入只下载「首屏必需」那部分资源（约 7–8MB 就能出画面），
   其余关卡资源按需流式加载；下过的所有东西都留在本地，第二次全程走缓存，秒进。 */

const VERSION = "msg-split-v1";
const GAME_CACHE = VERSION + "-game";
const ASSET_CACHE = VERSION + "-asset";

/* 安装时预取「进游戏立刻要用」的最小集合，让第二次进入零等待 */
const PRECACHE = [
  "./",
  "./index.html",
  "./game.html",
  "./cover.jpg",
  "./cover-800.jpg",
  "./assets/webgl-CS4l6lxD.js",
  "./assets/App3D-DwM1eiaC.js"
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(GAME_CACHE)
      .then((c) => Promise.all(PRECACHE.map((u) =>
        c.add(new Request(u, { cache: "reload" })).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.map((k) => (k.indexOf(VERSION) === 0 ? null : caches.delete(k))))
    ).then(() => self.clients.claim())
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
