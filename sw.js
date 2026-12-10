// 只快取 App 本身的 7 個檔（離線也打得開）；試算表資料不經過這裡。
// 審查 P2（2026-12-10）：兩個 App 放在同一個網域，清舊版時只清自己（money-開頭）的快取；只存清單裡、而且成功取得的檔。
const CACHE = 'money-v4';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.json', 'icon-192.png', 'icon-512.png'];
const SCOPE = new URL('./', self.location).pathname;
const inShell = u => SHELL.some(f => new URL(f, self.location).pathname === u.pathname);
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('money-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || !u.pathname.startsWith(SCOPE) || !inShell(u)) return;
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); } return r; }).catch(() => caches.match(e.request)));
});
