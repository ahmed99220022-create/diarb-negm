/* Diarb Negm — service worker (R55, Web Push via VAPID).
 *
 * Jobs: (1) receive push messages and show them as notifications;
 * (2) PWA P1-6 offline shell: cache ONLY the app shell document
 * (index.html — code, no account/catalog data; all data comes from
 * the API) network-first, so an installed app opened with no
 * coverage shows the Arabic UI (queue badge, drafts, cart) instead
 * of a browser error page. API and every other request stay
 * network-only: no prices, order states or responses are ever
 * cached (the R52 stale-tab guard exists precisely for that risk),
 * and a successful navigation always replaces the cached shell, so
 * the shell can only be served when the network is unreachable and
 * the version guard prompts on reconnect if a newer build shipped.
 *
 * DEPLOY: the file must be served from the SAME directory as
 * index.html (./sw.js, scope ./) so its scope is the app's subpath
 * /diarb-negm/ on GitHub Pages. tools/stamp-version.sh copies it to
 * the gh-pages worktree next to index.html. A 404.html SPA fallback
 * must never answer for it: registration fails if the fetch returns
 * HTML instead of JavaScript.
 *
 * PUSH FLOW: the browser vendor's push service (FCM / Mozilla /
 * Apple) POSTs an encrypted payload, the browser decrypts it and
 * fires 'push' here, we show a notification. Tapping it focuses an
 * open app tab and navigates it to the payload URL (default: the
 * app home), or opens a new window when none is open.
 */
var DN_SHELL_CACHE = 'dn-shell-v1';
function dnShellUrl() {
  return new URL('./', self.registration.scope).href;
}
/* R62-followup — activate updates immediately: without skipWaiting the
 * new worker stays "waiting" until every tab controlled by the old
 * worker is closed, so a phone that keeps the app open keeps running
 * the OLD worker after a deploy. With skipWaiting + clients.claim the
 * new worker takes over on the next navigation, even with the app
 * open. */
/* U-20 + PWA: precache the app shell AND the static offline.html
   (no data in either beyond the app code itself). */
var DN_OFFLINE_CACHE = 'dn-offline-v1';
/* Logo asset extraction: the splash/brand logo used to be a base64
   webp data-URI inside index.html (~14.9KB of the shell). It now
   ships as a fingerprinted same-origin file (the name carries the
   first 12 hex of its sha256, so changed bytes = a new URL) and is
   precached + served cache-first below, so the first offline paint
   of the cached shell still shows the logo. Precaching alone would
   not do: the fetch handler is network-only for non-navigations. */
var DN_LOGO_CACHE = 'dn-logo-v1';
var DN_LOGO_FILE = 'logo-54008947910a.webp';
function dnLogoUrl() {
  return new URL(DN_LOGO_FILE, self.registration.scope).href;
}
self.addEventListener('install', function (event) {
  event.waitUntil(
    Promise.all([
      self.skipWaiting(),
      caches
        .open(DN_SHELL_CACHE)
        .then(function (cache) {
          return cache.add(dnShellUrl());
        })
        .catch(function () {
          /* offline install: shell caches on first navigation */
        }),
      caches
        .open(DN_OFFLINE_CACHE)
        .then(function (cache) {
          return cache.add(
            new URL('offline.html', self.registration.scope).href,
          );
        })
        .catch(function () {}),
      caches
        .open(DN_LOGO_CACHE)
        .then(function (cache) {
          return cache.add(dnLogoUrl());
        })
        .catch(function () {}),
    ]),
  );
});
self.addEventListener('activate', function (event) {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      caches
        .keys()
        .then(function (names) {
          return Promise.all(
            names
              .filter(function (n) {
                return (
                  n !== DN_SHELL_CACHE &&
                  n !== DN_OFFLINE_CACHE &&
                  n !== DN_LOGO_CACHE
                );
              })
              .map(function (n) {
                return caches.delete(n);
              }),
          );
        })
        .catch(function () {
          /* cache cleanup is best-effort */
        }),
    ]),
  );
});

/* Team16 R1 + PWA P1-6 — fetch handler: navigations are
 * network-first with the cached shell as the offline fallback;
 * every other same-origin GET is network-only (installability
 * fetch handler, zero data caching). Cross-origin (API/fonts) is
 * never intercepted. */
/* ADV5-UI P1-2: only the app document itself (scope root,
   index.html, 404.html SPA fallback) may refresh or be served as
   the offline shell. Sibling pages (privacy.html, offline.html)
   are network-only with offline.html as their failure fallback —
   visiting privacy must never poison the shell cache. */
function dnIsShellPath(url) {
  try {
    var scope = new URL(self.registration.scope);
    var u = new URL(url);
    if (u.origin !== scope.origin) return false;
    var rel = u.pathname.slice(scope.pathname.length);
    if (u.pathname.indexOf(scope.pathname) !== 0) {
      /* scope without trailing slash edge: exact scope path = root */
      return u.pathname === scope.pathname.replace(/\/$/, '');
    }
    if (rel === '' || rel === 'index.html' || rel === '404.html') return true;
    /* Extensionless SPA deep links (served by the 404 fallback)
       are app routes; sibling FILES (privacy.html, offline.html,
       anything with an extension) are not the shell. */
    return rel.indexOf('.') === -1;
  } catch {
    return false;
  }
}
function dnOfflineFallback() {
  return caches
    .match(new URL('offline.html', self.registration.scope).href)
    .then(function (cached) {
      if (cached) return cached;
      return new Response(
        '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<title>ديرب نجم — مفيش اتصال</title></head>' +
          '<body style="font-family:sans-serif;text-align:center;padding:48px 20px">' +
          '<h1>مفيش اتصال بالإنترنت</h1>' +
          '<p>افتح التطبيق مرة وانت متصل عشان يشتغل بعد كده من غير شبكة، وحاول تاني أول ما الاتصال يرجع.</p>' +
          '</body></html>',
        {
          status: 503,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        },
      );
    });
}
self.addEventListener('fetch', function (event) {
  if (event.request.method !== 'GET') return;
  try {
    if (new URL(event.request.url).origin !== self.location.origin) return;
  } catch {
    return;
  }
  if (event.request.mode === 'navigate') {
    var shellNav = dnIsShellPath(event.request.url);
    event.respondWith(
      fetch(event.request)
        .then(function (res) {
          /* Refresh the shell ONLY from a successful app-document
             navigation — never from privacy/offline siblings. */
          try {
            var ct = res.headers.get('content-type') || '';
            var reqPath = new URL(event.request.url).pathname;
            var scope = self.registration.scope;
            var scopePath = new URL(scope).pathname;
            var isShellDoc =
              reqPath === scopePath || reqPath === scopePath + 'index.html';
            if (
              shellNav &&
              res.ok &&
              ct.indexOf('text/html') !== -1 &&
              event.request.url.indexOf(scope) === 0 &&
              isShellDoc /* O4: never let privacy/test pages overwrite the shell */
            ) {
              var copy = res.clone();
              caches
                .open(DN_SHELL_CACHE)
                .then(function (cache) {
                  return cache.put(dnShellUrl(), copy);
                })
                .catch(function () {
                  /* shell refresh is best-effort */
                });
            }
          } catch {
            /* never break the navigation for the shell cache */
          }
          return res;
        })
        .catch(function () {
          if (!shellNav) return dnOfflineFallback();
          return caches
            .open(DN_SHELL_CACHE)
            .then(function (cache) {
              return cache.match(dnShellUrl());
            })
            .then(function (hit) {
              if (hit) return hit;
              return dnOfflineFallback();
            });
        }),
    );
    return;
  }
  /* Fingerprinted logo: cache-first (precached at install), network
     fill on a miss. Exact-URL match only — every other same-origin
     GET stays network-only, so no data response is ever cached. */
  if (event.request.url === dnLogoUrl()) {
    event.respondWith(
      caches
        .open(DN_LOGO_CACHE)
        .then(function (cache) {
          return cache.match(dnLogoUrl()).then(function (hit) {
            if (hit) return hit;
            return fetch(event.request).then(function (res) {
              if (res && res.ok) {
                var copy = res.clone();
                cache.put(dnLogoUrl(), copy).catch(function () {});
              }
              return res;
            });
          });
        })
        .catch(function () {
          return fetch(event.request);
        }),
    );
    return;
  }
  event.respondWith(fetch(event.request));
});

self.addEventListener('push', function (event) {
  var data = { title: 'ديرب نجم', body: '', url: './' };
  try {
    if (event.data) {
      var parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        if (parsed.title) data.title = String(parsed.title).slice(0, 100);
        if (parsed.body) data.body = String(parsed.body).slice(0, 200);
        if (parsed.url) data.url = String(parsed.url).slice(0, 500);
        if (parsed.tag) data.tag = String(parsed.tag).slice(0, 100);
        if (parsed.renotify === false) data.renotify = false;
        if (parsed.lang === 'en' || parsed.lang === 'ar')
          data.lang = parsed.lang;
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
    renotify: data.renotify !== false,
    data: { url: data.url },
  };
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

/* PWA P2-2 — the browser rotated/expired the subscription: resubscribe
 * with the same applicationServerKey and hand the new endpoint+keys to
 * any open tab, which re-registers it for the signed-in account. With
 * no tab open, the page re-verifies ownership on next boot/login
 * (dnPushSyncOwnership), so a dead endpoint never stays enabled. */
self.addEventListener('pushsubscriptionchange', function (event) {
  var oldSub = event.oldSubscription;
  var key =
    oldSub && oldSub.options ? oldSub.options.applicationServerKey : null;
  event.waitUntil(
    self.registration.pushManager
      .subscribe({ userVisibleOnly: true, applicationServerKey: key })
      .then(function (sub) {
        var plain = sub && sub.toJSON ? sub.toJSON() : null;
        return self.clients
          .matchAll({ type: 'window', includeUncontrolled: true })
          .then(function (list) {
            list.forEach(function (client) {
              try {
                client.postMessage({
                  type: 'dn-push-resubscribe',
                  endpoint: plain ? plain.endpoint : sub.endpoint,
                  keys: plain ? plain.keys : null,
                });
              } catch {
                /* tab gone */
              }
            });
          });
      })
      .catch(function () {
        /* permission revoked etc.: page ownership sync will surface it */
      }),
  );
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || './';
  var target = new URL(url, self.registration.scope).href;
  /* AUDIT-UI: a notification URL outside the app scope is never
     opened (phishing) — fall back to the app home. */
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
        /* PWA P2-3: focus ANY open in-scope tab and navigate it to
           the destination — exact-URL matching opened a fresh tab
           on almost every tap. */
        var inScope = list.filter(function (c) {
          return c.url && c.url.indexOf(self.registration.scope) === 0;
        });
        var client = inScope[0] || list[0];
        if (client) {
          var focusIt = function () {
            return 'focus' in client ? client.focus() : undefined;
          };
          if (client.url === target) return focusIt();
          if ('navigate' in client) {
            return client
              .navigate(target)
              .then(focusIt)
              .catch(function () {
                try {
                  client.postMessage({ type: 'dn-open-url', url: target });
                } catch {
                  /* tab gone */
                }
                return focusIt();
              });
          }
          try {
            client.postMessage({ type: 'dn-open-url', url: target });
          } catch {
            /* tab gone */
          }
          return focusIt();
        }
        if (self.clients.openWindow) return self.clients.openWindow(target);
        return undefined;
      }),
  );
});
