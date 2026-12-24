// PERF-POLL/LAZY (2026-12-12) — كبح الاستطلاع والإقلاع الكسول:
// دورة خفيفة حسب الشاشة (دقيقتان/4 دقائق) + دورة بطيئة للقوائم
// الثقيلة + ثوابت مرة واحدة + كتالوج عند الحاجة + Push يحدّث
// التبويب المفتوح. الاختبارات السلوكية تستخرج كتلة اختيار المهام
// من index.html وتنفّذها فعلًا (vm) — لا خادم ولا متصفح.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const SW = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'sw.js'),
  'utf-8',
);

function slice(startMarker: string, endMarker: string): string {
  const start = HTML.indexOf(startMarker);
  const end = HTML.indexOf(endMarker, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

interface PollScreen {
  role: string;
  page: string;
  adminTab: string;
  vendorTab: string;
  mineTab: string;
  emp: boolean;
}

interface PollSandbox {
  console: Console;
  dnPollJobNames: (
    kind: string | undefined,
    screen: PollScreen,
    flag: boolean,
  ) => string[];
  dnPollIntervalMs: (screen: PollScreen) => number;
}

function runJobs(): PollSandbox {
  const sandbox = { console } as unknown as PollSandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    slice('/* PERF-POLL-JOBS: */', '/* PERF-POLL-JOBS-END */'),
    sandbox,
  );
  return sandbox;
}

const scr = (o: Partial<PollScreen>): PollScreen => ({
  role: 'customer',
  page: 'home',
  adminTab: '',
  vendorTab: '',
  mineTab: '',
  emp: false,
  ...o,
});
const STATIC = [
  'config',
  'deliveryFees',
  'plans',
  'tiers',
  'departments',
  'roles',
];

describe('PERF-POLL — طبقات الاستطلاع حسب الشاشة', () => {
  it('التصفح العام: الإشعارات بس في الدورة الخفيفة، و4 دقائق', () => {
    const sb = runJobs();
    expect(sb.dnPollJobNames('poll', scr({}), false)).toEqual(['notifs']);
    expect(sb.dnPollJobNames('poll', scr({ page: 'cat' }), false)).toEqual([
      'notifs',
    ]);
    expect(sb.dnPollIntervalMs(scr({}))).toBe(240000);
  });

  it('«حسابي» واللوحات: دقيقتان ومهام الشاشة بس', () => {
    const sb = runJobs();
    expect(sb.dnPollIntervalMs(scr({ page: 'mine' }))).toBe(120000);
    expect(sb.dnPollJobNames('poll', scr({ page: 'mine' }), false)).toEqual([
      'notifs',
      'myOrders',
      'tickets',
    ]);
    const vendor = sb.dnPollJobNames(
      'poll',
      scr({ role: 'vendor', vendorTab: 'orders' }),
      false,
    );
    expect(vendor).toEqual(['notifs', 'myOrders', 'joinRequests']);
    expect(sb.dnPollIntervalMs(scr({ role: 'vendor' }))).toBe(120000);
  });

  it('المالك: لا ثوابت ولا تدقيق ولا قوائم كاملة في الدورة الخفيفة إلا على شاشتها', () => {
    const sb = runJobs();
    const dash = sb.dnPollJobNames(
      'poll',
      scr({ role: 'admin', adminTab: 'dash' }),
      true,
    );
    for (const k of [
      ...STATIC,
      'audit',
      'vendors',
      'joinRequests',
      'ads',
      'employees',
    ]) {
      expect(dash).not.toContain(k);
    }
    expect(dash).toContain('notifs');
    expect(dash).toContain('ops');
    // الثوابت تُعاد بس على شاشتها
    const settings = sb.dnPollJobNames(
      'poll',
      scr({ role: 'admin', adminTab: 'settings' }),
      true,
    );
    expect(settings).toContain('config');
    expect(settings).toContain('deliveryFees');
    const roles = sb.dnPollJobNames(
      'poll',
      scr({ role: 'admin', adminTab: 'roles' }),
      true,
    );
    expect(roles).toContain('departments');
    expect(roles).toContain('roles');
    const joinreq = sb.dnPollJobNames(
      'poll',
      scr({ role: 'admin', adminTab: 'joinreq' }),
      true,
    );
    expect(joinreq).toContain('joinRequests');
  });

  it('الدورة البطيئة: القوائم الثقيلة بلا ثوابت وبلا سجل تدقيق', () => {
    const sb = runJobs();
    const slowOwner = sb.dnPollJobNames(
      'slow',
      scr({ role: 'admin', adminTab: 'dash' }),
      true,
    );
    for (const k of [...STATIC, 'audit', 'ads'])
      expect(slowOwner).not.toContain(k);
    for (const k of [
      'notifs',
      'vendors',
      'joinRequests',
      'tickets',
      'reports',
      'dues',
      'adsPublic',
    ]) {
      expect(slowOwner).toContain(k);
    }
    const slowCustomer = sb.dnPollJobNames('slow', scr({}), false);
    for (const k of ['due', 'employees', 'reports', 'subs', 'dues']) {
      expect(slowCustomer).not.toContain(k);
    }
  });

  it('الكاملة (إقلاع/دخول/إبطال) كما كانت: كل المهام', () => {
    const sb = runJobs();
    const full = sb.dnPollJobNames(undefined, scr({}), false);
    expect(full.length).toBe(20);
    for (const k of [
      ...STATIC,
      'audit',
      'vendors',
      'joinRequests',
      'ads',
      'notifs',
    ]) {
      expect(full).toContain(k);
    }
  });

  it('ثوابت الإعلانات مرة واحدة، والإبطال الصريح يجبرها', () => {
    expect(HTML).toContain('if(forceStatic || !W4._adsStaticLoaded)');
    expect(HTML).toContain('w4SyncAds(true)');
    // قائمة كل المستخدمين لا تُجلب في الدورة الخفيفة
    expect(HTML).toContain(
      "if(mode !== 'poll' && w4IsOwner()) return w4SyncUsers()",
    );
    // شبكة الحجوزات/المواعيد: خنق دقيقة بدل 8 ثوانٍ
    expect(HTML).toContain('Date.now()-W3.lastSync < 60000');
  });
});

describe('PERF-LAZY — إقلاع كسول', () => {
  it('المرحلة الأولى بلا أنشطة/منتجات/أخبار، والكتالوج عند الحاجة مرة واحدة', () => {
    const boot = slice('function bootFromApi(){', 'function loadState(){');
    expect(boot).not.toContain("apiGet('/vendors')");
    expect(boot).not.toContain("apiGet('/products')");
    expect(boot).not.toContain("dnGetDeduped('/news')");
    expect(boot).toContain("apiGet('/categories', __bootOpts)"); // ease-ui bounded boot wait
    expect(HTML).toContain('function dnLoadCatalog()');
    expect(HTML).toContain(
      'if(__dnCatalogLoaded && !window.__dnProductsFailed) return Promise.resolve(true);',
    );
    // لا جلب قبل دخول التطبيق (شاشة البداية) — الريفريش يبقيك في شاشتك
    expect(HTML).toContain(
      "if(typeof window === 'undefined' || !window.__dnEntered) return false;",
    );
  });
});

describe('PERF-PUSH — Push يحدّث التبويب المفتوح', () => {
  it('service worker يبلّغ العملاء والواجهة تستمع وتحدّث بخنق', () => {
    expect(SW).toContain(
      "client.postMessage({ type: 'dn-push', tag: options.tag })",
    );
    expect(HTML).toContain(
      "navigator.serviceWorker.addEventListener('message', dnOnPushMessage)",
    );
    expect(HTML).toContain("d.type !== 'dn-push'");
    expect(HTML).toContain('Date.now() - __dnPushAt < 15000');
  });
});
