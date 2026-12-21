/* Diarb Negm — service worker (R55, Web Push via VAPID).
 *
 * This worker does ONE job: receive push messages and show them as
 * notifications. It is deliberately NOT a cache/offline worker — the
 * app is a live marketplace and a stale cache would serve old
 * prices, old order states and old code (the R52 stale-tab guard
 * exists precisely because of that risk).
 *
 * DEPLOY: the file must be served from the SAME directory as
 * index.html (./sw.js, scope ./) so its scope is the app's subpath
 * /diarb-negm/ on GitHub Pages. tools/stamp-version.sh copies it to
 * the gh-pages worktree next to index.html. A 404.html SPA fallback
 * must never answer for it: registration fails if the fetch returns
 * HTML instead of JavaScript.
 *
 * PUSH FLOW: the browser vendor's push service (FCM / Mozilla /
 * Apple) POSTs an encrypted payload → the browser decrypts it and
 * fires 'push' here → we show a notification. Tapping it opens (or
 * focuses) the URL carried in the payload (default: the app home).
 */
/* R62-followup — activate updates immediately: without skipWaiting the
 * new worker stays "waiting" until every tab controlled by the old
 * worker is closed, so a phone that keeps the app open keeps running
 * the OLD worker (and its old single shared tag) after a deploy. With
 * skipWaiting + clients.claim the new worker takes over on the next
 * navigation, even with the app open. Safe here: this worker only shows
 * notifications, it caches nothing. */
/* U-20: الصفحة الوحيدة المخزّنة هي offline.html الثابتة بلا أي بيانات
   (لا أسعار ولا حالات ولا كود تطبيق) — فتح التطبيق المثبّت دون اتصال
   يعرض شاشة «لا اتصال» من التطبيق بدل صفحة خطأ المتصفح. */
var DN_OFFLINE_CACHE = 'dn-offline-v1';
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches
      .open(DN_OFFLINE_CACHE)
      .then(function (cache) {
        return cache.add(new URL('offline.html', self.registration.scope).href);
      })
      .catch(function () {})
      .then(function () {
        return self.skipWaiting();
      }),
  );
});
self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (keys) {
        return Promise.all(
          keys
            .filter(function (k) {
              return k.indexOf('dn-offline-') === 0 && k !== DN_OFFLINE_CACHE;
            })
            .map(function (k) {
              return caches.delete(k);
            }),
        );
      })
      .catch(function () {})
      .then(function () {
        return self.clients.claim();
      }),
  );
});

/* Team16 R1 — fetch handler شبكي صرف (بلا أي كاش): غيابه كان يمنع
 * معيار قابلية التثبيت (installability) في متصفحات تشترط fetch
 * handler، رغم اكتمال manifest والأيقونات. لا نخزّن شيئًا إطلاقًا
 * — كل طلب يذهب للشبكة كما هو، فلا أسعار/حالات/كود قديم أبدًا
 * (نفس مبرر عدم الكاش في رأس الملف). */
self.addEventListener('fetch', function (event) {
  if (event.request.method !== 'GET') return;
  /* AUDIT-UI: لا نعترض طلبات API/الخطوط عبر النطاقات — الاعتراض بلا كاش
     لا يضيف شيئًا هناك ويضيف نقطة فشل؛ يكفي نفس النطاق لقابلية التثبيت. */
  try {
    if (new URL(event.request.url).origin !== self.location.origin) return;
  } catch {
    return;
  }
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(function () {
        return caches
          .match(new URL('offline.html', self.registration.scope).href)
          .then(function (cached) {
            return (
              cached ||
              new Response('لا يوجد اتصال بالإنترنت — No connection', {
                status: 503,
                headers: { 'Content-Type': 'text/plain; charset=utf-8' },
              })
            );
          });
      }),
    );
    return;
  }
  event.respondWith(fetch(event.request));
});

self.addEventListener('push', function (event) {
  var data = { title: 'ديرب نجم', body: '', url: '/' };
  try {
    if (event.data) {
      var parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        if (parsed.title) data.title = String(parsed.title).slice(0, 100);
        if (parsed.body) data.body = String(parsed.body).slice(0, 200);
        if (parsed.url) data.url = String(parsed.url).slice(0, 500);
        if (parsed.tag) data.tag = String(parsed.tag).slice(0, 100);
        /* U-20: لغة الإشعار من الـpayload نفسه — مش عربي RTL دايمًا. */
        if (parsed.lang === 'en' || parsed.lang === 'ar')
          data.lang = parsed.lang;
        if (parsed.titleEn) data.titleEn = String(parsed.titleEn).slice(0, 100);
        if (parsed.bodyEn) data.bodyEn = String(parsed.bodyEn).slice(0, 200);
      }
    }
  } catch {
    /* malformed payload: show the default title */
  }
  var lang =
    data.lang ||
    (/[\u0600-\u06FF]/.test(data.title + ' ' + data.body) ? 'ar' : 'en');
  if (lang === 'en' && data.titleEn) data.title = data.titleEn;
  if (lang === 'en' && data.bodyEn) data.body = data.bodyEn;
  var options = {
    body:
      data.body ||
      (lang === 'en'
        ? 'You have a new update in Diarb Negm.'
        : 'عندك تحديث جديد في ديرب نجم.'),
    // R4-D431: real icons generated from the embedded logo; they ship
    // next to index.html/sw.js via tools/stamp-version.sh (relative to
    // the worker scope, so /diarb-negm/ subpath stays correct).
    icon: new URL('icon-192.png', self.registration.scope).href,
    badge: new URL('favicon.png', self.registration.scope).href,
    dir: lang === 'en' ? 'ltr' : 'rtl',
    lang: lang,
    // R62 — per-event tag: a single shared tag ('diarb-negm') made every
    // notification replace the previous one, so 3 test pushes showed as
    // one. The backend sends a tag per order/event (order-<id>); when no
    // tag arrives, use a fresh unique one so distinct pushes stack
    // instead of collapsing. Same-order updates share a tag and still
    // replace each other, which is the wanted behaviour.
    tag:
      data.tag ||
      'dn-' +
        Date.now().toString(36) +
        '-' +
        Math.floor(Math.random() * 1e9).toString(36),
    renotify: true,
    data: { url: data.url },
  };
  /* PERF-PUSH (2026-12-12): بلّغ التبويبات المفتوحة عشان تحدّث
     إشعاراتها وطلباتها على طول، بدل استطلاع دوري سريع. */
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(data.title, options),
      self.clients
        .matchAll({ type: 'window', includeUncontrolled: true })
        .then(function (list) {
          list.forEach(function (client) {
            try {
              client.postMessage({ type: 'dn-push', tag: options.tag });
            } catch {
              /* tab gone */
            }
          });
        })
        .catch(function () {
          /* no clients */
        }),
    ]),
  );
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || '/';
  var target = new URL(url, self.registration.scope).href;
  /* AUDIT-UI: رابط إشعار خارج نطاق التطبيق لا يُفتح أبدًا (تصيّد) —
     نرجع لبداية نطاق التطبيق. */
  try {
    /* ADV3: same-origin is not enough on a shared origin (GitHub
       Pages) — the target must stay inside this app's scope. */
    var scope = self.registration.scope;
    if (
      new URL(target).origin !== self.location.origin ||
      target.indexOf(scope) !== 0
    )
      target = scope;
  } catch {
    target = self.registration.scope;
  }
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(function (list) {
        for (var i = 0; i < list.length; i++) {
          if (list[i].url === target && 'focus' in list[i])
            return list[i].focus();
        }
        if (self.clients.openWindow) return self.clients.openWindow(target);
        return undefined;
      }),
  );
});
