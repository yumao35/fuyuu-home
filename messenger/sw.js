/* Messenger 分层资源 Service Worker
   策略：
   - 资源（assets/*，文件名带内容哈希、不可变）→ 缓存优先，命中即秒回；
     没命中走 CDN 镜像（国内快），超时/失败自动回落同源。
   - game.html / index.html / 封面 → 网络优先，失败才回缓存。壳很小，走网络不慢，
     而缓存优先会让改版后第一次进来还是旧壳（用户会以为"没更新/又要下载"）。
   - install 不预取任何大文件（预取会和页面自己的首屏抢带宽）。
   - activate 把上一版缓存里的资源整批迁移进新缓存再删旧缓存 —— 以前是直接删，
     一升级 SW 用户下过的 100 多个资源就全没了、非得重下一遍。
   - 每服务一个资源就向页面 postMessage 一次真实计数，页面据此显示进度。 */

const VERSION = "msg-split-v5";
const GAME_CACHE = VERSION + "-game";
const ASSET_CACHE = VERSION + "-asset";
/* 迁移源：老版本的 *-asset 缓存也要搬过来，否则每次升级又把用户下过的东西丢一遍。 */
const OLD_ASSET = /^msg-split-v\d+-asset$/;

/* GitHub Pages（经 Cloudflare）直连国内只有几 KB/s、经常整页超时。
   多个 jsDelivr 边缘节点读同一个仓库，谁快用谁：
   实测同一个 2MB 的 App3D —— gcore 3.4s / testingcf 3.6s / fastly 5.8s /
   主站 cdn.jsdelivr.net 22~44s（极不稳定，排最后当兜底）。 */
const MIRRORS = [
  "https://gcore.jsdelivr.net/gh/yumao35/fuyuu-home@main",
  "https://testingcf.jsdelivr.net/gh/yumao35/fuyuu-home@main",
  "https://fastly.jsdelivr.net/gh/yumao35/fuyuu-home@main",
  "https://cdn.jsdelivr.net/gh/yumao35/fuyuu-home@main"
];
/* 只用 3.9KB 的小脚本探路：四个源同时试，谁先回来就用谁，
   代价是多下 3 份 4KB —— 换掉的是「2MB 全下四遍」。 */
const PROBE_PATH = "/messenger/assets/webgl-CS4l6lxD.js";
const PROBE_TIMEOUT = 4500;
const CDN_TIMEOUT = 10000;
/* 本地起服务器调试时别去拉 CDN（@main 有 12h 缓存，会拿到旧代码）。
   想在本机验证竞速逻辑：注册时写成 sw.js?cdn=1，这个判断看的是 SW 自己的 URL
   —— 页面的 search 在 SW 里读不到。 */
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/.test(self.location.hostname)
  && !/[?&]cdn=1/.test(self.location.search);

self.addEventListener("install", (e) => {
  e.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    const olds = keys.filter((k) => k !== ASSET_CACHE && k !== GAME_CACHE && OLD_ASSET.test(k));
    if (olds.length) {
      const target = await caches.open(ASSET_CACHE);
      for (const k of olds) {
        let src;
        try { src = await caches.open(k); } catch (err) { continue; }
        const reqs = await src.keys();
        for (const r of reqs) {
          if (await target.match(r, { ignoreSearch: true })) continue;
          const res = await src.match(r, { ignoreSearch: true });
          if (res) await target.put(r, res).catch(() => {});
        }
      }
    }
    await Promise.all(keys.map((k) => (k === ASSET_CACHE || k === GAME_CACHE ? null : caches.delete(k))));
    await self.clients.claim();
  })());
});

function isAsset(url) {
  return url.pathname.indexOf("/assets/") !== -1;
}

/* 页面看不到 SW 内部发出的请求（performance 里没有条目），
   所以由 SW 自己数，实时推给页面做真实进度。 */
let served = 0;
function noteServed() {
  served++;
  self.clients.matchAll({ includeUncontrolled: true, type: "window" }).then((cs) => {
    cs.forEach((c) => c.postMessage({ type: "asset-progress", count: served }));
  }).catch(() => {});
}

function timed(url, ms, init) {
  return new Promise((resolve, reject) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => { ctrl.abort(); reject(new Error("timeout")); }, ms);
    fetch(url, Object.assign({ signal: ctrl.signal, mode: "cors", credentials: "omit" }, init || {}))
      .then((r) => { clearTimeout(t); resolve(r); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/* 第一次访问时四个镜像同时探路，第一个真拿到 200 的成为首选；之后所有资源只打它。
   它要是后面超时了，把换来的结果抢先选中，下次请求重探。 */
let mirrorPick = null;
function pickMirror() {
  if (mirrorPick) return mirrorPick;
  mirrorPick = new Promise((resolve) => {
    let settled = false;
    const failed = new Set();
    const done = (m) => {
      if (settled) return;
      settled = true;
      resolve(m);
    };
    MIRRORS.forEach((m) => {
      timed(m + PROBE_PATH, PROBE_TIMEOUT, { method: "HEAD" })
        .then((r) => { if (r && r.ok) done(m); else failed.add(m); })
        .catch(() => failed.add(m))
        .then(() => { if (!settled && failed.size === MIRRORS.length) done(null); });
    });
    /* 兜底：全部拖过大半超时就先按原顺序走 */
    setTimeout(() => done(null), PROBE_TIMEOUT + 300);
  }).then((winner) => winner);
  return mirrorPick;
}

async function serveAsset(req, url) {
  const cache = await caches.open(ASSET_CACHE);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) { noteServed(); return hit; }

  /* 先走 CDN（探出来的首选，失败再换）；全失败回同源，最坏情况等于改造前 */
  if (!LOCAL) {
    const first = await pickMirror();
    const order = first ? [first].concat(MIRRORS.filter((m) => m !== first)) : MIRRORS.slice();
    for (const base of order) {
      try {
        const res = await timed(base + url.pathname, CDN_TIMEOUT);
        if (res && res.ok) {
          cache.put(req, res.clone()).catch(() => {});
          noteServed();
          if (first !== base) mirrorPick = Promise.resolve(base); /* 换个能用的记下来 */
          return res;
        }
      } catch (e) {}
    }
    mirrorPick = null; /* 全都不行，下次重新探 */
  }

  try {
    const res = await fetch(req);
    if (res && (res.ok || res.type === "opaque")) {
      cache.put(req, res.clone()).catch(() => {});
    }
    noteServed();
    return res;
  } catch (e) {
    return Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (isAsset(url)) {
    event.respondWith(serveAsset(req, url));
    return;
  }

  /* 页面（game.html / index.html）与封面：网络优先，失败才用缓存。 */
  const name = decodeURIComponent(url.pathname.split("/").pop() || "");
  if (name === "" || name === "index.html" || name === "game.html" || /^cover.*\.(jpg|png)$/.test(name)) {
    event.respondWith(
      caches.open(GAME_CACHE).then((cache) =>
        fetch(req).then((res) => {
          if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
          return res;
        }).catch(() => cache.match(req, { ignoreSearch: true }).then((hit) => hit || Response.error()))
      )
    );
  }
});