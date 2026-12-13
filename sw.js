/* 站点根作用域 Service Worker —— 只负责让 fuyuu.top/ 被判定为「可安装 PWA」。
   Chrome/安卓只有在「页面有清单 + 有 fetch 处理器的 SW」时才会 fire beforeinstallprompt，
   「创建桌面」才能弹出原生安装。校园跑自己的 sw.js 作用域是 /campus-run/，接管不到根页，故在此单独注册。
   本 SW 刻意只做透传：不写缓存、不改动任何已存在的缓存键（同源下 messenger / campus-run 的离线缓存
   不能被我误删），装不装都不改变大厅与其它页面的访问行为。
   装出的快捷方式 start_url=/?campusrun=1，打开后大厅立即跳 /campus-run/，以独立全屏呈现。 */

self.addEventListener('install', () => self.skipWaiting());

// 只 claim，不清任何缓存 —— 缓存是整源共享的，删别人的缓存会弄坏其它子站的离线能力。
self.addEventListener('activate', (e) => {
  e.waitUntil(self.clients.claim());
});

// 空处理器即满足安装条件；不调用 respondWith，浏览器按默认网络行为处理一切请求。
self.addEventListener('fetch', () => {});
