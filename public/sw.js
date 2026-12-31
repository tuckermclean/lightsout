// Only here for notifications. It keeps no copies of the app, so you always get the latest one.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (ev) => ev.waitUntil(self.clients.claim()));
self.addEventListener('push', (ev) => {
  let m = {};
  try { m = ev.data.json(); } catch { /* shown as a plain note below */ }
  ev.waitUntil(self.registration.showNotification(m.title || 'Lights out', { body: m.body || '', icon: '/icons/icon-192.png', tag: m.title }));
});
self.addEventListener('notificationclick', (ev) => {
  ev.notification.close();
  ev.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((all) => (all[0] ? all[0].focus() : self.clients.openWindow('/'))));
});
