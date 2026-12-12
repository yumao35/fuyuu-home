/* Messenger 分层资源 Service Worker
   策略：
   - 资源（assets/*，文件名带内容哈希、不可变）→ 缓存优先，命中即秒回；
     没命中就多个 CDN 镜像**并发竞速**，谁先回完整的谁算赢，其余立刻 abort。
   - game.html / index.html / 封面 → 网络优先，失败才回缓存。壳很小，走网络不慢，
     而缓存优先会让改版后第一次进来还是旧壳（用户会以为"没更新/又要下载"）。
   - install 不预取任何大文件（预取会和页面自己的首屏抢带宽）。
   - activate 把上一版缓存里的资源整批迁移进新缓存再删旧缓存。
   - 每服务一个资源就向页面 postMessage 一次真实计数，页面据此显示进度。 */

const VERSION = "msg-split-v13";
const GAME_CACHE = VERSION + "-game";
const ASSET_CACHE = VERSION + "-asset";
const OLD_ANY = /^msg-split-v\d+-(asset|game)$/;

/* GitHub Pages（经 Cloudflare）直连国内只有几 KB/s、经常整页超时。
   多个 jsDelivr 边缘节点读同一个仓库，谁快用谁：
   实测同一个 2MB 的 App3D —— gcore 3.4s / testingcf 3.6s / ghproxy 3.7s / fastly 5.8s /
   主站 cdn.jsdelivr.net 22~44s（还常报 QUIC 错误，排最后当兜底）。 */
/* ---------- 音频让路 ----------
   引擎对音频是 fire-and-forget：实测把音频整体延后 4 秒，画面只晚 100ms。
   但慢网下这 3.5MB 音频会和主程序抢带宽，代价巨大（1500kbps+2xCPU 实测）：
     音频全放行  36.6s
     音频压住    23.6s   ← 跟"音频全不加载"的 23.7s 一样
     600kbps 时 78.9s → 47.5s
   所以音频请求先压住，等页面报"真画面出来了"再一次性放行；
   20 秒兜底，避免引擎万一 await 音频时把画面拖死。 */
let audioOpen = false;
const audioWaiters = [];
function openAudio() {
  if (audioOpen) return;
  audioOpen = true;
  const w = audioWaiters.splice(0);
  w.forEach((fn) => { try { fn(); } catch (e) {} });
}
function audioGate() {
  if (audioOpen) return Promise.resolve();
  return new Promise((res) => {
    audioWaiters.push(res);
    setTimeout(res, 20000);
  });
}
function isAudio(url) {
  return url.pathname.indexOf("/assets/audio/") !== -1;
}

/* 2026-12-12 二次实测（同一个 2 MB 的 App3D，连测三轮取中位，本机山东移动）：
     raw.githubusercontent.com  930 KB/s   ← 直连 GitHub 的原始文件服务，最快
     fastly.jsdelivr.net        884 KB/s
     gh-proxy.com               673 KB/s
     ghfast.top                 265 KB/s
     gcore / testingcf          更慢，且 cdn.jsdelivr.net 直接 403
   raw.githubusercontent 自带 Access-Control-Allow-Origin: *（已实测），
   CORS 无障碍；但它对 .js/.drc 一律回 text/plain + nosniff，必须靠 fixHeaders 纠正。
   它被墙时才轮得到代理站（gh-proxy / ghfast）——之前只排代理站，是因为没意识
   到 raw 本身可用，等于每次都在给代理站交过路费。 */
const MIRRORS = [
  "https://raw.githubusercontent.com/yumao35/fuyuu-home/main",
  "https://fastly.jsdelivr.net/gh/yumao35/fuyuu-home@main",
  "https://gh-proxy.com/https://raw.githubusercontent.com/yumao35/fuyuu-home/main",
  "https://ghfast.top/https://raw.githubusercontent.com/yumao35/fuyuu-home/main",
  "https://gcore.jsdelivr.net/gh/yumao35/fuyuu-home@main",
  "https://testingcf.jsdelivr.net/gh/yumao35/fuyuu-home@main"
];
/* 竞速预算。旧值是「四路并发 + 20 秒超时」，最坏情况要 20.5 秒才回落同源
   （_zh2/race_test.mjs 复刻时序实测 20,508 ms）——这就是"SW 明明在，二次打开
   还是特别慢"的量化原因：四个镜像全静默超时，用户就盯着遮罩等 20 秒。
   现在：所有存活镜像**一路**并发（不分梯队）、拿到响应头即赢、全败立刻回落同源。
   ⚠️ 为什么绝不分梯队：Chrome 对黑洞连接（域名指向不可达 IP）abort 后仍要 5~6 秒
   才落 promise（Node 32 路探针实测同样 ~5.5s）。raceTier 的兜底定时器虽然能在
   ms+500 处 resolve null，但**每多一个梯队就多付一次这个钱包** —— 6 个镜像拆
   两梯队实测首字节 10.3 秒，比单梯队 5.5 秒整整慢一倍。梯度设计在「响应慢」时
   看似省流量，在真实故障（黑洞，一起全死）时纯属加倍惩罚。
   稳态靠 winnerBase 粘住赢家，之后只发一路，不浪费带宽。 */
const CDN_TIMEOUT = 5000;
const RACE_NOW = 6;
/* 本地起服务器调试时别去拉 CDN。想在本机验证竞速逻辑：注册时写成 sw.js?cdn=1。 */
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)$/.test(self.location.hostname)
  && !/[?&]cdn=1/.test(self.location.search);

self.addEventListener("install", (e) => {
  e.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    /* 旧版的资源缓存**和壳缓存**都迁移过来。壳缓存若被丢掉，升级后第一次
       进游戏又得从 GitHub Pages 慢慢拉 HTML —— 那正是暖启动还要 11 秒的原因。 */
    const olds = keys.filter((k) => k !== ASSET_CACHE && k !== GAME_CACHE && OLD_ANY.test(k));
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

function normalizePath(p) {
  return p.replace(/\/{2,}/g, "/");
}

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

/* 镜像选择：所有镜像并发竞速**只做一次**，之后整站都用赢家。
   为什么不能每个资源都竞速：首屏引擎一口气要 100 多个文件，每个都开 4 路 =
   400 个并发连接，互相抢带宽，单个 300KB 的 .drc 反而要 19 秒（实测）。
   竞速只留给"还不知道谁快"的第一发，赢家记住后单发直取，速度立刻恢复正常。
   赢家失败（超时/非 2xx）就清空重竞速。 */
let winnerBase = null;
const mirrorAlive = {};
/* 全部镜像都连不上时，本页剩下的资源不该每个都再白等 3 个梯队。
   进冷却期后直接走同源；过了冷却期（网络可能已恢复）再重新试镜像。 */
const DEAD_COOLDOWN = 60000;
let deadUntil = 0;

/* 分梯队竞速：第一梯队只开 RACE_NOW 路（按实测快慢排序：gcore > testingcf >
   fastly > cdn），ms 内没人给出响应才进下一梯队。
   关键点：全部失败（RST / DNS / 403）必须**立刻**回落同源，不能干等缩时器 ——
   旧实现在"四路全失败"时要等 20,508 ms 才回源，这正是"SW 明明在还特别慢"的根因。
   只有静默黑洞（连上了但不回包）才需要靠 abort 定时器兜底。 */
function raceTier(bases, pathname, ms) {
  return new Promise((resolve) => {
    if (!bases.length) return resolve(null);
    const ctrls = [];
    let settled = false;
    let pending = bases.length;
    const finish = (value, winnerCtrl) => {
      if (settled) return;
      settled = true;
      ctrls.forEach((c) => { if (c !== winnerCtrl) { try { c.abort(); } catch (e) {} } });
      resolve(value);
    };
    bases.forEach((base) => {
      const ctrl = new AbortController();
      ctrls.push(ctrl);
      const t = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, ms);
      fetch(base + pathname, { signal: ctrl.signal, mode: "cors", credentials: "omit" })
        .then((r) => {
          clearTimeout(t);
          if (r && r.ok) { finish({ res: r, base }, ctrl); return; }
          if (mirrorAlive[base] === undefined) mirrorAlive[base] = false;
          if (--pending === 0) finish(null);
        })
        .catch(() => {
          clearTimeout(t);
          if (--pending === 0) finish(null);
        });
    });
    /* 兜底比单路超时再多 500ms，避免 abort 之后 promise 迟迟不落 */
    setTimeout(() => finish(null), ms + 500);
  });
}

async function raceAll(pathname, ms) {
  let alive = MIRRORS.filter((b) => mirrorAlive[b] !== false);
  /* 全被标记成死链时清空重来：SW 活得比一次导航久，一次 5xx 不该让整场会话
     从此只能用同源。宁可多试一次，也不要静默降级成改造前的速度。 */
  if (!alive.length) {
    for (const k of Object.keys(mirrorAlive)) delete mirrorAlive[k];
    alive = MIRRORS.slice();
  }
  for (let i = 0; i < alive.length; i += RACE_NOW) {
    const win = await raceTier(alive.slice(i, i + RACE_NOW), pathname, ms);
    if (win) return win;
  }
  return null;
}

async function fetchOne(base, pathname, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, ms);
  try {
    const r = await fetch(base + pathname, { signal: ctrl.signal, mode: "cors", credentials: "omit" });
    clearTimeout(t);
    return r && r.ok ? r : null;
  } catch (e) { clearTimeout(t); return null; }
}

async function getFromMirror(pathname, ms) {
  /* 冷却期内直接放弃镜像：实测镜像全死时，每个资源都要白等三个梯队
     才开始回落同源，98 个资源叠起来就是「一直卡着不动」。 */
  if (Date.now() < deadUntil) return null;
  if (winnerBase) {
    const r = await fetchOne(winnerBase, pathname, ms).catch(() => null);
    if (r) return r;
    winnerBase = null; /* 赢家这次失手，重竞速 */
  }
  const win = await raceAll(pathname, ms);
  if (!win) {
    deadUntil = Date.now() + DEAD_COOLDOWN;
    return null;
  }
  winnerBase = win.base;
  deadUntil = 0;
  return win.res;
}

/* ---------- 资源清单（上次引擎要过哪些文件） ----------
   引擎按它自己的顺序一个一个要资源：冷的机器上，2MB 主程序之后还要
   planet.drc 19 秒、basis_transcoder.wasm 16 秒、字体 14 秒（实测）——
   用户体感就是"一条进度条在遮罩上趴着不动"。
   这里把"服务过的资源路径"记下来（存进一个 cache，持久化），下次进游戏
   页面拿到清单就能**并行预取**，引擎真正要的时候多数已经在缓存里了。 */
const PATH_CACHE = VERSION + "-paths";
let pathSet = null;
let flushTimer = 0;

async function loadPaths() {
  if (pathSet) return pathSet;
  pathSet = new Set();
  try {
    const c = await caches.open(PATH_CACHE);
    const r = await c.match("/__manifest");
    if (r) (await r.json()).forEach((p) => pathSet.add(p));
  } catch (e) {}
  return pathSet;
}

function notePath(pathname) {
  if (!pathname || pathname.charAt(0) !== "/") return;
  if (!pathSet) { loadPaths().then(() => notePath(pathname)); return; }
  if (pathSet.has(pathname)) return;
  pathSet.add(pathname);
  if (flushTimer) return;
  flushTimer = setTimeout(async () => {
    flushTimer = 0;
    try {
      const c = await caches.open(PATH_CACHE);
      await c.put("/__manifest", new Response(JSON.stringify([...pathSet]), { headers: { "content-type": "application/json" } }));
    } catch (e) {}
  }, 2500);
}

self.addEventListener("message", (event) => {
  const d = event.data || {};
  const port = event.ports && event.ports[0];
  if (d.type === "open-audio") { openAudio(); return; }
  if (d.type === "get-manifest") {
    (async () => {
      await loadPaths();
      const list = [...pathSet].filter((x) => x.indexOf("/assets/") !== -1);
      if (port) port.postMessage({ type: "manifest", list });
    })();
  }
});

/* 镜像给回的 Content-Type 不可信：实测 gh-proxy.com / ghfast.top 把 .js 一律
   回成 text/plain（它们是 raw 代理，按扩展名猜不出来正确类型），而浏览器对
   <script type="module"> 和 worker 有严格 MIME 校验 —— text/plain 会直接报
   "Expected a JavaScript module script but the server responded with a MIME type of text/plain"，
   整个游戏白屏。wasm 同理：instantiateStreaming 只认 application/wasm。
   所以凡是经镜像拿到的响应，一律按扩展名重写 Content-Type，不看镜像的。 */
const MIME = {
  js: "application/javascript; charset=utf-8",
  mjs: "application/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  wasm: "application/wasm",
  html: "text/html; charset=utf-8",
  json: "application/json; charset=utf-8",
  font: "application/octet-stream",
  drc: "application/octet-stream",
  ktx2: "image/ktx2",
  icon: "application/octet-stream",
  ogg: "audio/ogg",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  avif: "image/avif",
  svg: "image/svg+xml"
};
function fixHeaders(res, pathname) {
  const headers = new Headers(res.headers);
  const ext = (pathname.split("?")[0].split(".").pop() || "").toLowerCase();
  if (MIME[ext]) headers.set("content-type", MIME[ext]);
  return headers;
}

/* 缓存里存过的响应可能是当时直接从 CDN 拿的，它的 url 就是 CDN 地址。
   模块脚本拿它当 base 拼 new Worker(...)，就成了跨域 worker，浏览器拒绝。
   命中时若发现不是同源地址，重新包一层把 url 抹掉。
   注意：body 只能读一次，所以要先用 arrayBuffer() 取出字节，再各包一份
   （缓存一份、返回一份），不能对同一个 Response 读两遍。 */
function rewrap(buf, headers) {
  return new Response(buf, { status: 200, statusText: "OK", headers: new Headers(headers) });
}

async function serveAsset(req, url) {
  const cache = await caches.open(ASSET_CACHE);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (!hit && isAudio(url)) await audioGate();
  if (hit) {
    noteServed();
    notePath(url.pathname);
    /* 只有「缓存的响应带着别处（CDN）的绝对地址」才需要重包。
       注意 hit.url 可能是空串（我们自己 rewrap 出来的 Response 就没有 url），
       空串并不等于"跨源"，用 "/" 开头判断即可；否则每个缓存命中都要把
       整份字节读一遍再写回缓存，暖启动反而更慢（实测踩过）。 */
    if (hit.url && hit.url.charAt(0) !== "/" && hit.url.indexOf(self.location.origin) !== 0) {
      const buf = await hit.arrayBuffer();
      const headers = fixHeaders(hit, url.pathname);
      cache.put(req, rewrap(buf, headers)).catch(() => {});
      return rewrap(buf, headers);
    }
    return hit;
  }

  if (!LOCAL) {
    const res = await getFromMirror(url.pathname, CDN_TIMEOUT);
    if (res) {
      /* 必须重新包一层 Response，不能直接把 CDN 的响应丢回去。
         直接丢回去时模块的 import.meta.url 会变成 CDN 的绝对地址，引擎拿它拼
         new Worker(new URL("./glyphworker-*.js", import.meta.url))，就变成了
         跨域 worker —— 浏览器直接拒绝（Failed to construct 'Worker'），画面再也出不来。
         自己 new 一个 Response，它的 url 是空的，模块就按同源请求地址解析。
         顺带把镜像的 MIME 纠正掉（见 fixHeaders 注释）。 */
      const buf = await res.arrayBuffer();
      const headers = fixHeaders(res, url.pathname);
      const wrapped = new Response(buf, { status: 200, statusText: "OK", headers });
      cache.put(req, new Response(buf, { status: 200, statusText: "OK", headers })).catch(() => {});
      noteServed();
      notePath(url.pathname);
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
    if (/\/\//.test(url.pathname)) url.pathname = normalizePath(url.pathname);
    event.respondWith(serveAsset(req, url));
    return;
  }

  const name = decodeURIComponent(url.pathname.split("/").pop() || "");
  if (name === "" || name === "index.html" || name === "game.html" || /^cover.*\.(jpg|png)$/.test(name)) {
    /* 壳：缓存优先 + 后台静默更新（stale-while-revalidate）。
       之前是网络优先，实测暖启动时光壳一个 HTML 就要 11~16 秒才从
       GitHub Pages（经 Cloudflare）回来，遮罩上就卡着"正在启动引擎…"，
       用户以为又要下载一遍。壳只有 20KB，缓存里那份先顶上，
       同时后台拿新的写回缓存，下一次进来就是最新的。
       改版时 SW 的 VERSION 会变，壳缓存跟着重建，不会出现"永远旧壳"。 */
    event.respondWith(
      caches.open(GAME_CACHE).then(async (cache) => {
        const cached = await cache.match(req, { ignoreSearch: true });
        const net = fetch(req).then((res) => {
          if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
          return res;
        }).catch(() => null);
        if (cached) { net; return cached; }
        /* 缓存里没有（首访/刚升级）：GitHub Pages 经 Cloudflare 实测要 11~16 秒
           才吐回一个 20KB 的壳，用户就卡在遮罩上看"正在启动引擎"。
           HTML 是纯静态文件，CDN 镜像上有同一份，2 秒内就能拿到 —— 先问镜像，
           拿不到才回源站。 */
        if (!LOCAL) {
          /* jsDelivr 按分支缓存 game.html 十几小时，刚 push 完镜像上还是旧壳；
             资源文件名带 hash 无所谓，壳必须靠查询串换新，否则新访客拿到没预取的旧版。 */
          const m = await getFromMirror(url.pathname + "?v=" + VERSION, 6000);
          if (m) {
            const buf = await m.arrayBuffer();
            const wrapped = new Response(buf, { status: 200, statusText: "OK", headers: { "content-type": "text/html; charset=utf-8" } });
            cache.put(req, new Response(buf, { status: 200, statusText: "OK", headers: { "content-type": "text/html; charset=utf-8" } })).catch(() => {});
            net;
            return wrapped;
          }
        }
        const res = await net;
        return res || Response.error();
      })
    );
  }
});