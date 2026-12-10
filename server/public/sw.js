/* The service worker of the operations web. It keeps one page, shown when a page cannot be loaded for want of a
   network, and nothing else: what a person may see comes from the server each time, /api/ least of all.
   A push carries nothing. The worker asks the server what waits, with the person's cookie, and shows it. */
'use strict';
const CACHE = 'xdev-ops-offline-1', OFFLINE = '/offline.html';
const ICON = '/icon-192.png';

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.add(OFFLINE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

// Only a page that fails on the network gets the offline page. Every other request goes to the network as it is.
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE)));
});

/** A phone shows a notification for every push: when the server says nothing (signed out, no network), this one. */
const somethingWaits = () => self.registration.showNotification('xDev AI', { body: 'Có việc chờ bạn trên xDev AI', tag: 'xdev-ai', icon: ICON, data: { url: '/' } });

async function notify() {
  let events;
  try {
    const response = await fetch('/api/push/pending', { credentials: 'same-origin', cache: 'no-store' });
    events = response.ok ? (await response.json()).events : undefined;
  } catch {
    events = undefined;
  }
  if (!Array.isArray(events) || !events.length) return somethingWaits();
  await Promise.all(events.map(item => self.registration.showNotification(String(item.title), {
    body: String(item.body), tag: String(item.id), icon: ICON, data: { url: String(item.url) }
  })));
}

self.addEventListener('push', event => event.waitUntil(notify()));

/** A tap brings the open app to the item, or opens the app there. Only an address of this site is opened. */
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const origin = self.location.origin;
  let path = '/';
  try {
    const target = new URL(event.notification.data?.url || '/', origin);
    if (target.origin === origin) path = target.pathname + target.search;
  } catch { /* Opens the app at its start. */ }
  event.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find(client => new URL(client.url).origin === origin);
    if (open) {
      try {
        await open.focus();
        open.postMessage({ open: path });
        return;
      } catch { /* The window could not be brought up: a new one opens. */ }
    }
    await self.clients.openWindow(origin + path);
  })());
});
