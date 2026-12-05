// Keeps the app shell available so it opens quickly from the home screen.
// Prices always come live from the network; only the page itself is cached.
const CACHE = 'simple-perps-v187';
const SHELL = ['/', '/index.html', '/manifest.json', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/mascot.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/audio/')) return; // live data and music go straight to the network
  // Network first, so updates show up right away; fall back to the cached copy when offline.
  e.respondWith(
    fetch(e.request).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request).then(r => r || caches.match('/')))
  );
});

// Phone alerts: a watched trader opened or closed a trade, or someone commented on yours
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Simple Perps', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Simple Perps', {
    body: d.body || '', tag: d.tag, icon: '/icon-192.png', badge: '/icon-192.png', data: { url: d.url || '/?view=board' },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const to = String(e.notification.data?.url || '/?view=board');
  const url = /^\/(?!\/)/.test(to) ? to : '/?view=board';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const open = list.find(c => new URL(c.url).origin === location.origin);
    if (open) { open.focus(); return open.navigate ? open.navigate(url) : null; }
    return self.clients.openWindow(url);
  }));
});
