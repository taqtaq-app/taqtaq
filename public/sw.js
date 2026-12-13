/* طق طق — service worker للإشعارات.
   شغله الوحيد: يستقبل الطلب من السيرفر وهو شغال في الخلفية ويعرض إشعار،
   ولما الكابتن يدوس عليه يفتح شاشة الكابتن. مفيش كاش ولا تخزين صفحات. */

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = {}; }
  /* لو التطبيق مفتوح: نقوله إن فيه طلب جديد بدل ما يستنى اللفة الجاية */
  try {
    e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      list.forEach(function (c) { try { c.postMessage({ type: 'tt-push', payload: d }); } catch (err) { } });
    }));
  } catch (err) { }
  var title = d.title || 'طلب جديد على خطك';
  var body = d.body || '';
  var url = d.url || '/?captain=1';
  var tag = d.tag || ('tt-' + (d.rideId || Date.now()));
  e.waitUntil(self.registration.showNotification(title, {
    body: body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: tag,
    renotify: true,
    /* طلب مشوار بيفضل على الشاشة لحد ما الكابتن يتصرف، مش يختفي لوحده */
    requireInteraction: !!d.rideId,
    vibrate: d.rideId ? [180, 90, 180] : undefined,
    dir: 'rtl',
    lang: 'ar',
    timestamp: Date.now(),
    data: { url: url, rideId: d.rideId || null }
  }));
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || '/?captain=1';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c.url.indexOf(self.location.origin) === 0 && 'focus' in c) {
        if ('navigate' in c) { try { c.navigate(url); } catch (err) {} }
        return c.focus();
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(url);
  }));
});
