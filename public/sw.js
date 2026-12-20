/* طق طق — service worker.
   شغلته اتنين:
   1) الإشعارات (تحت زي ما هي): يستقبل الطلب وهو شغال في الخلفية ويعرض إشعار.
   2) الكاش: التطبيق كله ملف واحد كبير (حوالي 950 كيلو)، فمن غير كاش كل فتحة
      بتنزّله من الأول — على نت ضعيف ده معناه ثواني طويلة قبل أي حاجة تظهر.
      بنحفظ الصفحة والأصول في الكاش، والفتحة الجديدة بتفتح من الكاش فورًا
      والنسخة الجديدة بتتحمّل في الخلفية وتظهر في الفتحة اللي بعدها. */

const SHELL_CACHE = 'ttq-shell-v1';
const SHELL_FILES = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];
/* طق طق — service worker للإشعارات.
   شغله الوحيد: يستقبل الطلب من السيرفر وهو شغال في الخلفية ويعرض إشعار،
   ولما الكابتن يدوس عليه يفتح شاشة الكابتن. مفيش كاش ولا تخزين صفحات. */

self.addEventListener('install', function (e) {
  /* بنجهّز الصفحة في الكاش وقت التثبيت. لو أي ملف فشل، التثبيت بيكمل عادي:
     الكاش مكسب مش شرط. */
  e.waitUntil(
    caches.open(SHELL_CACHE)
      .then(function (c) { return Promise.all(SHELL_FILES.map(function (u) { return c.add(new Request(u, { cache: 'reload' })).catch(function () { }); })); })
      .catch(function () { })
      .then(function () { return self.skipWaiting(); })
  );
});
self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys()
      .then(function (keys) { return Promise.all(keys.map(function (k) { return k === SHELL_CACHE ? null : caches.delete(k); })); })
      .then(function () { return self.clients.claim(); })
  );
});

/* الصفحة نفسها: من الكاش فورًا، وتحديث في الخلفية للفتحة الجاية */
function shellFromCache(req) {
  return caches.open(SHELL_CACHE).then(function (c) {
    return c.match(req, { ignoreSearch: true }).then(function (hit) {
      const net = fetch(req).then(function (res) {
        if (res && res.ok) c.put(req, res.clone()).catch(function () { });
        return res;
      }).catch(function () { return null; });
      if (hit) { net.catch(function () { }); return hit; }
      return net.then(function (res) { return res || caches.match('/'); });
    });
  });
}

/* الأصول الثابتة (صور ومكتبات): من الكاش، وتحديث في الخلفية */
function assetFromCache(req) {
  return caches.open(SHELL_CACHE).then(function (c) {
    return c.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res && res.ok) c.put(req, res.clone()).catch(function () { });
        return res;
      });
    });
  });
}

self.addEventListener('fetch', function (e) {
  const req = e.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return;
  /* أي حاجة ليها بيانات حيّة أو ملف تحميل: نت دايمًا، مفيش كاش */
  if (url.pathname.indexOf('/api/') === 0 || url.pathname.indexOf('/dl/') === 0 ||
      url.pathname.indexOf('/.well-known/') === 0 || url.pathname === '/sw.js' ||
      url.pathname === '/privacy' || url.pathname === '/terms' || url.pathname === '/download' ||
      url.pathname === '/delete-account') return;
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    e.respondWith(shellFromCache(req));
    return;
  }
  if (url.pathname.indexOf('/img/') === 0 || url.pathname.indexOf('/vendor/') === 0 ||
      /\.(png|webp|jpg|jpeg|svg|woff2?|css|js)$/.test(url.pathname)) {
    e.respondWith(assetFromCache(req));
  }
});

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
