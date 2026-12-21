// PWA extra adversarial fixes (2026-12-21): 7 P1 + 11 P2.
// Backend contracts are executed; the service worker is executed in
// a vm with stubbed caches/clients; frontend wiring is pinned.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { safePushUrl } from './push/push.module';
import { notificationDestinationUrl } from './notification-copy';
import { clientBuildAllowed, clientVersionMiddleware } from './client-version';

const ROOT = path.join(__dirname, '..', '..');
const HTML = fs.readFileSync(
  path.join(ROOT, 'frontend', 'index.html'),
  'utf-8',
);
const SW = fs.readFileSync(path.join(ROOT, 'frontend', 'sw.js'), 'utf-8');
const HEADERS = fs.readFileSync(
  path.join(ROOT, 'frontend', '_headers'),
  'utf-8',
);
const STAMP = fs.readFileSync(
  path.join(ROOT, 'tools', 'stamp-version.sh'),
  'utf-8',
);

describe('P1-5 push destination survives safePushUrl (contract)', () => {
  it('notification destinations pass through unchanged', () => {
    const dest = notificationDestinationUrl({
      kind: 'order',
      id: 'abc-123',
    });
    expect(dest).toBe('./#notif/order/abc-123');
    expect(safePushUrl(dest)).toBe('./#notif/order/abc-123');
    expect(safePushUrl('#notif/booking/xyz')).toBe('./#notif/booking/xyz');
  });
  it('home is scope-relative ./, never origin root /', () => {
    expect(notificationDestinationUrl(null)).toBe('./');
    expect(safePushUrl(undefined)).toBe('./');
    expect(safePushUrl('/')).toBe('./');
    expect(safePushUrl('')).toBe('./');
  });
  it('external / script / protocol-relative URLs are refused', () => {
    expect(safePushUrl('https://evil.example/#notif/order/1')).toBe('./');
    expect(safePushUrl('//evil.example/x')).toBe('./');
    expect(safePushUrl('javascript:alert(1)')).toBe('./');
    expect(safePushUrl('./#notif/order/a b')).toBe('./');
    expect(safePushUrl('/diarb-negm/#notif/order/1')).toBe(
      '/diarb-negm/#notif/order/1',
    );
  });
});

describe('P1-4 minimum client build gate', () => {
  const env: NodeJS.ProcessEnv = { DN_MIN_CLIENT_BUILD: 'abc1234' };
  it('off by default; headerless clients allowed', () => {
    expect(clientBuildAllowed('old', {})).toBe(true);
    expect(clientBuildAllowed(undefined, env)).toBe(true);
    expect(clientBuildAllowed('abc1234', env)).toBe(true);
    expect(clientBuildAllowed('old9999', env)).toBe(false);
  });
  it('middleware 426s stale mutations, allows reads/logout', () => {
    const mw = clientVersionMiddleware(env);
    const run = (method: string, p: string, build?: string) => {
      let status = 0;
      let nexted = false;
      mw(
        { method, path: p, headers: build ? { 'x-dn-build': build } : {} },
        {
          status: (c: number) => {
            status = c;
            return { json: () => undefined };
          },
          setHeader: () => undefined,
        },
        () => {
          nexted = true;
        },
      );
      return { status, nexted };
    };
    expect(run('POST', '/orders', 'old9999')).toEqual({
      status: 426,
      nexted: false,
    });
    expect(run('POST', '/orders', 'abc1234').nexted).toBe(true);
    expect(run('GET', '/orders', 'old9999').nexted).toBe(true);
    expect(run('POST', '/auth/logout', 'old9999').nexted).toBe(true);
    expect(run('POST', '/orders').nexted).toBe(true);
  });
});

/* ---- service worker executed in a vm ---- */
function bootSw(opts: { fetchImpl?: (req: unknown) => Promise<unknown> } = {}) {
  const handlers: Record<string, (e: never) => void> = {};
  const shell = { body: 'SHELL', ok: true };
  const cacheStore = new Map<string, unknown>();
  const clientsList: Array<Record<string, unknown>> = [];
  const opened: string[] = [];
  const ctx: Record<string, unknown> = {
    console,
    URL,
    Promise,
    Response: class {
      constructor(
        public body: string,
        public init: unknown,
      ) {}
    },
    caches: {
      open: () =>
        Promise.resolve({
          add: (u: string) => Promise.resolve(void cacheStore.set(u, shell)),
          put: (u: string, r: unknown) =>
            Promise.resolve(void cacheStore.set(u, r)),
          match: (u: string) => Promise.resolve(cacheStore.get(u)),
        }),
      keys: () => Promise.resolve(['dn-shell-v1', 'old-cache']),
      delete: () => Promise.resolve(true),
    },
    fetch: opts.fetchImpl ?? (() => Promise.reject(new Error('offline'))),
  };
  ctx.self = ctx;
  ctx.location = { origin: 'https://ahmed99220022-create.github.io' };
  ctx.registration = {
    scope: 'https://ahmed99220022-create.github.io/diarb-negm/',
    showNotification: () => Promise.resolve(undefined),
    pushManager: {
      subscribe: () =>
        Promise.resolve({
          endpoint: 'https://push.example/new',
          toJSON: () => ({
            endpoint: 'https://push.example/new',
            keys: { p256dh: 'k', auth: 'a' },
          }),
        }),
    },
  };
  ctx.clients = {
    claim: () => Promise.resolve(undefined),
    matchAll: () => Promise.resolve(clientsList),
    openWindow: (u: string) => Promise.resolve(void opened.push(u)),
  };
  ctx.skipWaiting = () => Promise.resolve(undefined);
  ctx.addEventListener = (name: string, fn: (e: never) => void) => {
    handlers[name] = fn;
  };
  vm.createContext(ctx);
  vm.runInContext(SW, ctx);
  return { handlers, cacheStore, clientsList, opened, shell };
}

describe('P1-6/P2-2/P2-3 service worker behaviour', () => {
  it('offline navigation serves the cached shell, not a browser error', async () => {
    const { handlers, cacheStore, shell } = bootSw();
    cacheStore.set('https://ahmed99220022-create.github.io/diarb-negm/', shell);
    let responded: Promise<unknown> | undefined;
    handlers.fetch({
      request: {
        method: 'GET',
        mode: 'navigate',
        url: 'https://ahmed99220022-create.github.io/diarb-negm/',
      },
      respondWith: (p: Promise<unknown>) => {
        responded = p;
      },
    });
    await expect(responded).resolves.toBe(shell);
  });

  it('notification click focuses the open tab and navigates it', async () => {
    const { handlers, clientsList, opened } = bootSw();
    const navigated: string[] = [];
    let focused = false;
    clientsList.push({
      url: 'https://ahmed99220022-create.github.io/diarb-negm/#home',
      focus: () => Promise.resolve(void (focused = true)),
      navigate: (u: string) => Promise.resolve(void navigated.push(u)),
      postMessage: () => undefined,
    });
    let waited: Promise<unknown> | undefined;
    handlers.notificationclick({
      notification: {
        close: () => undefined,
        data: { url: './#notif/order/abc-123' },
      },
      waitUntil: (p: Promise<unknown>) => {
        waited = p;
      },
    });
    await waited;
    expect(navigated).toEqual([
      'https://ahmed99220022-create.github.io/diarb-negm/#notif/order/abc-123',
    ]);
    expect(focused).toBe(true);
    expect(opened).toEqual([]);
  });

  it('pushsubscriptionchange resubscribes and notifies open tabs', async () => {
    const { handlers, clientsList } = bootSw();
    const messages: unknown[] = [];
    clientsList.push({
      url: 'https://ahmed99220022-create.github.io/diarb-negm/',
      postMessage: (m: unknown) => void messages.push(m),
    });
    let waited: Promise<unknown> | undefined;
    handlers.pushsubscriptionchange({
      oldSubscription: { options: { applicationServerKey: 'key' } },
      waitUntil: (p: Promise<unknown>) => {
        waited = p;
      },
    });
    await waited;
    expect(messages).toEqual([
      {
        type: 'dn-push-resubscribe',
        endpoint: 'https://push.example/new',
        keys: { p256dh: 'k', auth: 'a' },
      },
    ]);
  });
});

describe('frontend wiring pins', () => {
  it('P1-1 push dies on logout/switch; ownership verified', () => {
    expect(HTML).toContain('dnPushUnsubscribeOnLogout(tok)');
    expect(HTML).toContain('dnPushOnAccountSwitch');
    expect(HTML).toContain('dnPushOwnership');
    expect(HTML).toContain('مربوطة بحساب تاني');
  });
  it('P1-2/P1-3 queue merge-write, retry timer, visibility sync', () => {
    expect(HTML).toContain('__dnQueueSnapshot');
    expect(HTML).toContain('dnQueueScheduleRetry');
    expect(HTML).toContain("'dn-offline-queue-sync'");
    expect(HTML).toContain('__dnQueueSyncAgain');
  });
  it('P1-4 version re-notifies; minBuild forces; build header sent', () => {
    expect(HTML).toContain('__dnVerSnoozeUntil');
    expect(HTML).toContain('v.minBuild');
    expect(HTML).toContain("headers['X-DN-Build']");
    expect(STAMP).toContain('DN_MIN_BUILD');
  });
  it('P1-7/P2-7/P2-11 visible queue, confirm, not-saved, guest badge', () => {
    expect(HTML).toContain('DN_QUEUE_CONFIRM_AFTER_MS');
    expect(HTML).toContain('dnOfflineQueueDiscardOne');
    expect(HTML).toContain('dnQueueIntentHash');
    expect(HTML).toContain('ماتحفظتش ومش هتتبعت لوحدها');
    expect(HTML).toContain('عملية معلّقة محفوظة على الجهاز');
  });
  it('P2-1/P2-5 SW on boot, updateViaCache none, deep-link base', () => {
    expect(HTML).toContain('dnRegisterSWOnBoot');
    expect(HTML).toContain("updateViaCache: 'none'");
    expect(HTML).toContain('dnAppBasePath');
    expect(HTML).toContain("dnAppBasePath() + 'version.json'");
  });
  it('P2-4 _headers covers root/version/404', () => {
    expect(HEADERS).toContain('/version.json\n  Cache-Control: no-store');
    expect(HEADERS).toContain('/404.html\n  Cache-Control: no-cache');
    expect(HEADERS).toContain('/\n  Cache-Control: no-cache');
  });
  it('P2-9 BFCache + cross-tab logout reload', () => {
    expect(HTML).toContain("window.addEventListener('pageshow'");
    expect(HTML).toContain('e.persisted');
  });
});
