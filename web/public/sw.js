// Kira service worker: delivers push notifications. No caching on purpose —
// approvals and task state must never be served stale.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  const data = event.data?.json() ?? {};
  event.waitUntil(
    self.registration.showNotification(data.title || 'Kira', {
      body: data.body || '',
      tag: data.tag,
      icon: '/icon-512.png',
      badge: '/icon-512.png',
      data: { view: data.view || 'chat' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = `/#${event.notification.data?.view || 'chat'}`;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows[0];
      if (open) {
        await open.navigate(target).catch(() => {});
        return open.focus();
      }
      return self.clients.openWindow(target);
    })(),
  );
});
