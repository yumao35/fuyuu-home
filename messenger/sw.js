/* Messenger 分层资源 Service Worker
   策略：
   - 资源（assets/*，文件名带内容哈希、不可变）→ 缓存优先，命中即秒回；
     没命中就多个 CDN 镜像**并发竞速**，谁先回完整的谁算赢，其余立刻 abort。
   - game.html / index.html / 封面 → 网络优先，失败才回缓存。壳很小，走网络不慢，
     而缓存优先会让改版后第一次进来还是旧壳（用户会以为"没更新/又要下载"）。
   - install 不预取任何大文件（预取会和页面自己的首屏抢带宽）。
   - activate 把上一版缓存里的资源整批迁移进新缓存再删旧缓存。
   - 每服务一个资源就向页面 postMessage 一次真实计数，页面据此显示进度。 */

const VERSION = "msg-split-v7";
const GAME_CACHE = VERSION + "-game";
const ASSET_CACHE = VERSION + "-asset";
const OLD_ASSET = /^msg-split-v\d+-asset$/;

/* GitHub Pages（经 Cloudflare）直连国内只有几 KB/s、经常整页超时。
   多个 jsDelivr 边缘节点读同一个仓库，谁快用谁：
   实测同一个 2MB 的 App3D —— gcore 3.4s / testingcf 3.6s / ghproxy 3.7s / fastly 5.8s /
   主站 cdn.jsdelivr.net 22~44s（还常报 QUIC 错误，排最后当兜底）。 */
const MIRRORS = [
  "https://gcore.jsdelivr.net/gh/yumao35/fuyuu-home@main",
  "https://testingcf.jsdelivr.net/gh/yumao35/fuyuu-home@main",
  "https://gh-proxy.com/https://raw.githubusercontent.com/yumao35/fuyuu-home/main",
  "https://fastly.jsdelivr.net/gh/yumao35/fuyuu-home@main",
  "https://cdn.jsdelivr.net/gh/yumao35/fuyuu-home@main"
];
const CDN_TIMEOUT = 20000;
/* 本地起服务器调试时别去拉 CDN。想在本机验证竞速逻辑：注册时写成 sw.js?cdn=1。 */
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

let served = 0;
function noteServed() {
  served++;
  self.clients.matchAll({ includeUncontrolled: true, type: "window" }).then((cs) => {
    cs.forEach((c) => c.postMessage({ type: "asset-progress", count: served }));
  }).catch(() => {});
}

/* 竞速：所有镜像同时发，第一个 ok 的赢，其余的 abort 掉省带宽。
   串行逐个试在 2MB 大文件上会 4 x 20 秒往下拖，用户就卡在遮罩上——这是之前实测的坑。 */
function raceMirrors(pathname, ms) {
  return new Promise((resolve) => {
    const ctrls = [];
    let settled = false;
    const finish = (value, winnerCtrl) => {
      if (settled) return;
      settled = true;
      /* 只 abort 没赢的，赢家那一路的信号一 abort 会把响应体也掐断 */
      ctrls.forEach((c) => { if (c !== winnerCtrl) { try { c.abort(); } catch (e) {} } });
      resolve(value);
    };
    MIRRORS.forEach((base) => {
      const ctrl = new AbortController();
      ctrls.push(ctrl);
      const t = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, ms);
      fetch(base + pathname, { signal: ctrl.signal, mode: "cors", credentials: "omit" })
        .then((r) => { clearTimeout(t); if (r && r.ok) finish(r, ctrl); })
        .catch(() => { clearTimeout(t); });
    });
    setTimeout(() => finish(null), ms + 500);
  });
}

/* 缓存里存过的响应可能是当时直接从 CDN 拿的，它的 url 就是 CDN 地址。
   模块脚本拿它当 base 拼 new Worker(...)，就成了跨域 worker，浏览器拒绝。
   命中时若发现不是同源地址，重新包一层把 url 抹掉。 */
async function sameOriginCopy(res) {
  const buf = await res.arrayBuffer();
  return new Response(buf, { status: 200, statusText: "OK", headers: new Headers(res.headers) });
}

async function serveAsset(req, url) {
  const cache = await caches.open(ASSET_CACHE);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) {
    noteServed();
    if (hit.url && hit.url.indexOf(self.location.origin) !== 0) {
      const fixed = await sameOriginCopy(hit);
      cache.put(req, await sameOriginCopy(fixed)).catch(() => {});
      return fixed;
    }
    return hit;
  }

  if (!LOCAL) {
    const res = await raceMirrors(url.pathname, CDN_TIMEOUT);
    if (res) {
      /* 必须重新包一层 Response，不能直接把 CDN 的响应丢回去。
         直接丢回去时模块的 import.meta.url 会变成 CDN 的绝对地址，引擎拿它拼
         new Worker(new URL("./glyphworker-*.js", import.meta.url))，就变成了
         跨域 worker —— 浏览器直接拒绝（Failed to construct 'Worker'），画面再也出不来。
         自己 new 一个 Response，它的 url 是空的，模块就按同源请求地址解析。 */
      const buf = await res.arrayBuffer();
      const headers = new Headers(res.headers);
      const wrapped = new Response(buf, { status: 200, statusText: "OK", headers });
      cache.put(req, new Response(buf, { status: 200, statusText: "OK", headers })).catch(() => {});
      noteServed();
      return wrapped;
    }
  }

  /* 全都不行才回同源，最坏情况等于改造前 */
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

  const name = decodeURIComponent(url.pathname.split("/").pop() || "");
  if (name === "" || name === "index.html" || name === "game.html" || /^cover.*\.(jpg|png)$/.test(name)) {
    event.respondWith(
      caches.open(GAME_CACHE).then((cache) =>
        fetch(req).then((res) => {
          if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
          return res;
        }).catch(() => cache.match(req, { ignoreSearch: true }).then((h) => h || Response.error()))
      )
    );
  }
});