// Shows the agent's alerts while the page is closed. It keeps no files and answers no requests.
/* global self, clients */
const safari = /safari/i.test(self.navigator.userAgent) && !/chrome|chromium|android|crios|fxios/i.test(self.navigator.userAgent);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(clients.claim()));

const pages = async () => (await clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((c) => c.url.startsWith(self.registration.scope));

self.addEventListener('push', (event) => {
  let alert;
  try {
    alert = event.data.json();
  } catch {
    alert = { id: 'unreadable', level: 'info', text: 'Something new from your agent.', source: '' };
  }
  event.waitUntil((async () => {
    // Somebody looking at the app sees the alert there. Safari insists on a notification for every push.
    const looking = (await pages()).find((c) => c.focused && c.visibilityState === 'visible');
    if (looking) looking.postMessage({ type: 'alert', alert });
    if (looking && !safari) return;
    await self.registration.showNotification(alert.level === 'info' ? 'OneAgento' : `OneAgento: ${alert.level}`, {
      body: alert.text, tag: alert.id, icon: './icon-192.png', data: alert, requireInteraction: alert.level === 'critical',
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const alert = event.notification.data || {};
  const about = alert.id && alert.id !== 'test' && alert.id !== 'unreadable' ? alert.id : '';
  event.waitUntil((async () => {
    const open = (await pages())[0];
    if (!open) return clients.openWindow(self.registration.scope + (about ? `#/alert/${about}` : ''));
    if (about) open.postMessage({ type: 'open-alert', id: about });
    return open.focus();
  })());
});
