// R4-D443/D444 — أداء الواجهة: إلغاء طلبات الإقلاع المكررة صراحة
// وإيقاف polling W4 عند إخفاء التبويب. الاختبارات السلوكية تستخرج
// الكتلتين من index.html وتنفّذهما فعلًا (vm) مع عدّاد طلبات ومؤقتات
// وهمية — لا خادم ولا متصفح. قبل الإصلاح (من الحسم): /delivery-fees
// مرتين للضيف و≥3 للمسجّل، /resources مرتين، /news مرتين للعميل،
// refreshServerJoinRequests مرتين؛ وبعده طلب واحد لكلٍّ في نافذة
// الإقلاع (in-flight أو نتيجة طازجة ≤3 ثوانٍ)، وforce/طفرة = جلب جديد.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function slice(startMarker: string, endMarker: string): string {
  const start = HTML.indexOf(startMarker);
  const end = HTML.indexOf(endMarker, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

type DedupeSandbox = Record<string, unknown> & {
  dnGetDeduped: (p: string, force?: boolean) => Promise<unknown>;
  dnBumpGetGen: (p: Promise<unknown>) => Promise<unknown>;
  __dnGetCache: Record<string, { at: number }>;
};

function runDedupe() {
  const calls: string[] = [];
  const pending: Array<{
    resolve: (v: unknown) => void;
    reject: (e: unknown) => void;
  }> = [];
  const sandbox: Record<string, unknown> = {
    console,
    apiGet: (p: string) => {
      calls.push(p);
      return new Promise<unknown>((resolve, reject) =>
        pending.push({ resolve, reject }),
      );
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(slice('/* R4-D443:', '/* R4-D443-END */'), sandbox);
  return { sandbox: sandbox as DedupeSandbox, calls, pending };
}

describe('R4-D443 — dedupe طلبات الإقلاع المكررة', () => {
  it('المتزامنون والمتتابعون داخل نافذة الإقلاع = طلب واحد لكل مورد', async () => {
    const { sandbox, calls, pending } = runDedupe();
    // محاكاة إقلاع المسجّل: fees من التحليل + w3Init + w3RefreshAll + غلاف ما بعد الإقلاع
    const a = sandbox.dnGetDeduped('/delivery-fees');
    const b = sandbox.dnGetDeduped('/delivery-fees');
    const c = sandbox.dnGetDeduped('/delivery-fees');
    expect(calls).toEqual(['/delivery-fees']);
    pending[0].resolve([{ placeName: 'x', fee: 25 }]);
    await expect(a).resolves.toEqual([{ placeName: 'x', fee: 25 }]);
    await expect(b).resolves.toEqual([{ placeName: 'x', fee: 25 }]);
    await expect(c).resolves.toEqual([{ placeName: 'x', fee: 25 }]);
    // متتابع بعد الاستقرار داخل 3 ثوانٍ (غلاف ما بعد الإقلاع) — لا طلب ثانٍ
    await expect(sandbox.dnGetDeduped('/delivery-fees')).resolves.toEqual([
      { placeName: 'x', fee: 25 },
    ]);
    expect(calls).toEqual(['/delivery-fees']);
    // /resources و/news: الإقلاع ثم w3RefreshAll = طلب واحد لكلٍّ
    const r1 = sandbox.dnGetDeduped('/resources');
    const n1 = sandbox.dnGetDeduped('/news');
    pending[1].resolve([]);
    pending[2].resolve([]);
    await Promise.all([r1, n1]);
    await sandbox.dnGetDeduped('/resources');
    await sandbox.dnGetDeduped('/news');
    expect(calls).toEqual(['/delivery-fees', '/resources', '/news']);
  });

  it('لا دمج لأشكال مختلفة: /vendors وأشكالها و/news/admin منفصلة', async () => {
    const { sandbox, calls, pending } = runDedupe();
    const paths = [
      '/vendors',
      '/vendors?withSubs=1',
      '/vendors?ownerId=u1',
      '/vendors?status=pending',
      '/news',
      '/news/admin',
    ];
    const ps = paths.map((p) => sandbox.dnGetDeduped(p));
    expect(calls).toEqual(paths);
    pending.forEach((d, i) => d.resolve([i]));
    await Promise.all(ps);
    // نفس الشكل بالضبط يُدمج، وغيره لا
    await sandbox.dnGetDeduped('/vendors?ownerId=u1');
    expect(calls).toEqual(paths);
  });

  it('force يجلب جديدًا ويُسلسَل بعد الجاري فلا يسبقه رد ما قبل الطفرة', async () => {
    const { sandbox, calls, pending } = runDedupe();
    const first = sandbox.dnGetDeduped('/delivery-fees');
    const forced = sandbox.dnGetDeduped('/delivery-fees', true);
    const forced2 = sandbox.dnGetDeduped('/delivery-fees', true);
    expect(calls).toEqual(['/delivery-fees']); // force منتظر الجاري، لا متوازٍ
    pending[0].resolve([{ fee: 25 }]);
    await expect(first).resolves.toEqual([{ fee: 25 }]);
    // بعد استقرار الجاري انطلق جلب force واحد فقط للمستدعيين
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(['/delivery-fees', '/delivery-fees']);
    pending[1].resolve([{ fee: 30 }]);
    await expect(forced).resolves.toEqual([{ fee: 30 }]);
    await expect(forced2).resolves.toEqual([{ fee: 30 }]);
    // force بعد الاستقرار أيضًا جديد رغم النافذة الطازجة
    const again = sandbox.dnGetDeduped('/delivery-fees', true);
    expect(calls.length).toBe(3);
    pending[2].resolve([{ fee: 35 }]);
    await expect(again).resolves.toEqual([{ fee: 35 }]);
  });

  it('أي طفرة ناجحة تُبطل الطازج ولو بلا force، والفشل لا يُحفَظ', async () => {
    const { sandbox, calls, pending } = runDedupe();
    const a = sandbox.dnGetDeduped('/resources');
    pending[0].resolve([{ id: 'r1' }]);
    await a;
    await sandbox.dnBumpGetGen(Promise.resolve({ ok: true }));
    const b = sandbox.dnGetDeduped('/resources');
    expect(calls).toEqual(['/resources', '/resources']);
    pending[1].resolve([{ id: 'r1' }, { id: 'r2' }]);
    await expect(b).resolves.toEqual([{ id: 'r1' }, { id: 'r2' }]);
    // فشل لا يُحفَظ: النداء التالي يعيد المحاولة
    const f1 = sandbox.dnGetDeduped('/news');
    pending[2].reject(new Error('net'));
    await expect(f1).rejects.toThrow('net');
    const f2 = sandbox.dnGetDeduped('/news');
    expect(calls.filter((p) => p === '/news').length).toBe(2);
    pending[3].resolve([]);
    await f2;
  });

  it('بعد نافذة 3 ثوانٍ يُجلب من جديد (لا كاش طويل)', async () => {
    const { sandbox, calls, pending } = runDedupe();
    const a = sandbox.dnGetDeduped('/news');
    pending[0].resolve([]);
    await a;
    sandbox.__dnGetCache['/news'].at = Date.now() - 3001;
    const b = sandbox.dnGetDeduped('/news');
    expect(calls).toEqual(['/news', '/news']);
    pending[1].resolve([]);
    await b;
  });

  it('مواضع الاستدعاء مربوطة وforce بعد الطفرات، وأشكال /vendors الأخرى كما هي', () => {
    // PERF-LAZY (2026-12-12): الإقلاع بلا كتالوج — لا /vendors ولا
    // /products ولا /news في المرحلة الأولى؛ تُجلب عند دخول شاشة
    // تحتاجها (dnLoadCatalog).
    expect(HTML).toContain(
      "apiGet('/categories', __bootOpts), dnGetDeduped('/resources', false, __bootOpts), apiGet('/ads/active', __bootOpts)",
    );
    expect(HTML).not.toContain(
      "apiGet('/categories'), apiGet('/vendors'), apiGet('/products')",
    );
    expect(HTML).toContain('function dnLoadCatalog()');
    expect(HTML).toContain("dnGetDeduped('/delivery-fees', !!force)");
    expect(HTML).toContain("jobs.push(dnGetDeduped('/resources')");
    expect(HTML).toContain(
      "dnGetDeduped(_adminNews ? '/news/admin' : '/news', !!force)",
    );
    expect(HTML).toContain("dnGetDeduped('/join-requests', !!force)");
    expect(HTML).toContain('var jobs = [w3LoadFees(true)]');
    expect(HTML).toContain('w4SyncNews(true)');
    expect(
      (HTML.match(/refreshServerJoinRequests\([^)]*, true\)/g) || []).length,
    ).toBeGreaterThanOrEqual(8);
    // refreshServerVendors (/vendors?withSubs=1) لم يُلمس
    expect(HTML).toContain("apiGet('/vendors?withSubs=1')");
    // تبديل الجلسة يفرّغ الخريطة
    expect(
      (HTML.match(/__dnGetCache = \{\}/g) || []).length,
    ).toBeGreaterThanOrEqual(2);
  });
});

function runPolling() {
  const timers = new Map<number, { cb: () => void; ms: number }>();
  let nextId = 1;
  const listeners: Record<string, Array<() => void>> = {};
  const state = { authed: true, refreshes: 0 };
  const sandbox: Record<string, unknown> = {
    console,
    window: {},
    document: {
      hidden: false,
      addEventListener: (ev: string, cb: () => void) => {
        (listeners[ev] = listeners[ev] || []).push(cb);
      },
    },
    W4: { lastSync: 0, _refreshing: false },
    W6: {},
    w4IsAuthed: () => state.authed,
    w4RefreshAll: () => {
      state.refreshes++;
      (sandbox.W4 as { lastSync: number }).lastSync = Date.now();
      return Promise.resolve();
    },
    w6SafeRender: () => undefined,
    userIsInteracting: () => false,
    setInterval: (cb: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { cb, ms });
      return id;
    },
    clearInterval: (id: number) => timers.delete(id),
    setTimeout: () => 0,
  };
  vm.createContext(sandbox);
  vm.runInContext(slice('/* R4-D444:', '/* R4-D444-END */'), sandbox);
  const fireVisibility = () =>
    (listeners['visibilitychange'] || []).forEach((cb) => cb());
  return {
    sandbox: sandbox as Record<string, unknown> & {
      document: { hidden: boolean };
      W4: { lastSync: number; _refreshing: boolean };
      w4Init: () => void;
      w4MaybeRefresh: () => void;
    },
    timers,
    listeners,
    state,
    fireVisibility,
  };
}

describe('R4-D444 — إيقاف polling W4 عند إخفاء التبويب', () => {
  it('مؤقّت واحد دقيقتين ظاهرًا، يختفي مخفيًا، واستئناف فوري عند العودة إن كان مستحقًا', () => {
    const { sandbox, timers, listeners, state, fireVisibility } = runPolling();
    sandbox.w4Init();
    expect(listeners['visibilitychange'].length).toBe(1);
    expect(timers.size).toBe(1);
    expect([...timers.values()][0].ms).toBe(120000); // PERF-POLL: دقيقتان بدل 30 ثانية
    // المؤقّت ينفّذ polling مستحقًا
    [...timers.values()][0].cb();
    expect(state.refreshes).toBe(1);
    // إخفاء: المؤقّت يُلغى، وأي نداء render أثناء الإخفاء لا يطلب شيئًا
    sandbox.document.hidden = true;
    sandbox.W4.lastSync = Date.now() - 60000;
    fireVisibility();
    expect(timers.size).toBe(0);
    sandbox.w4MaybeRefresh();
    expect(state.refreshes).toBe(1);
    // عودة: استئناف فوري (مستحق) + مؤقّت واحد من جديد
    sandbox.document.hidden = false;
    fireVisibility();
    expect(state.refreshes).toBe(2);
    expect(timers.size).toBe(1);
  });

  it('إخفاء لحظي بمزامنة طازجة لا يصنع دفعة زائدة، وتكرار الإخفاء/الإظهار بلا مؤقتات مكررة', () => {
    const { sandbox, timers, state, fireVisibility } = runPolling();
    sandbox.w4Init();
    sandbox.W4.lastSync = Date.now();
    for (let i = 0; i < 5; i++) {
      sandbox.document.hidden = true;
      fireVisibility();
      expect(timers.size).toBe(0);
      sandbox.document.hidden = false;
      fireVisibility();
      expect(timers.size).toBe(1);
    }
    expect(state.refreshes).toBe(0);
    // w4Init ثانية لا تضيف مستمعًا ولا مؤقّتًا
    sandbox.w4Init();
    expect(timers.size).toBe(1);
  });

  it('بعد الخروج العودة للظهور لا تعيد polling، وبعد الدخول يستأنف', () => {
    const { sandbox, timers, state, fireVisibility } = runPolling();
    sandbox.w4Init();
    sandbox.W4.lastSync = Date.now() - 60000;
    state.authed = false; // logout
    sandbox.document.hidden = true;
    fireVisibility();
    sandbox.document.hidden = false;
    fireVisibility();
    expect(state.refreshes).toBe(0);
    expect(timers.size).toBe(1); // مؤقّت واحد خامل بحارس الدخول، لا طلبات
    [...timers.values()][0].cb();
    expect(state.refreshes).toBe(0);
    state.authed = true; // login من جديد
    sandbox.document.hidden = true;
    fireVisibility();
    sandbox.document.hidden = false;
    fireVisibility();
    expect(state.refreshes).toBe(1);
    expect(timers.size).toBe(1);
  });

  it('Push/service worker خارج المسار: لا لمس لهما في هذا الفرع', () => {
    const sw = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'sw.js'),
      'utf-8',
    );
    expect(sw).not.toContain('visibilitychange');
    // Four distinct listeners: W4 polling pause (R4-D444), auth
    // session refresh / pending-logout (continuous sessions),
    // offline-queue retry on tab return (PWA P1-3), and SW
    // registration.update on tab return. A fifth needs
    // justification here.
    expect(HTML.match(/visibilitychange/g)?.length).toBe(4);
  });
});
