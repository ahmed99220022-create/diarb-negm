// «العمولات والمتابعة» في لوحة المالك (فحص حي 2026-12-10):
// 1) «جاري تحميل أرقام المبيعات…» أبدي و«إجمالي العمولات …» —
//    قسم المبيعات كان ينادي wfinLoad بلا شرط مع كل render،
//    وwfinRerender يعيد الرسم عند كل فشل، فتلفّ حلقة طلبات
//    لا نهائية (429 يبقى حيًا) ولا تظهر رسالة خطأ أبدًا.
// 2) toast شبحي «أدخل نسبة صحيحة من 0 إلى 100.» عند فتح القسم
//    والحقل فاضي لأن النسبة العامة لسه ما اتزامنتش من الخادم.
// الاختبار سلوكي: يُستخرج كتلة العمولات + wfin من index.html
// وتُنفَّذ فعلًا (vm) مع بدائل بسيطة.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function slice(from: string, to: string): string {
  const start = HTML.indexOf(from);
  const end = HTML.indexOf(to, start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return HTML.slice(start, end);
}

const flush = () => new Promise((r) => setTimeout(r, 30));

// escU الفعلية من الصفحة (استخراج harness كان ناقصًا: الكود
// المستخرج يناديها فمات بـ ReferenceError قبل أي assertion).
const escJs = vm.runInNewContext(
  slice('function escJs(s){', '/* R4-D428') + '; escJs',
) as (s: string | number | null | undefined) => string;
const escU = vm.runInNewContext(
  slice('function esc(s){', '/* ADV6-UI P2-7') +
    slice('function escU(s){', '/* محتوى مترجم') +
    '; escU',
) as (s: string | number | null | undefined) => string;

function runComm(opts: {
  report: 'ok' | 'fail429';
  rate: number | null;
  configLoaded: boolean;
  fieldValue?: string;
}) {
  const calls: string[] = [];
  const toasts: string[] = [];
  let renders = 0;
  type CommSandbox = {
    [key: string]: unknown;
    __html?: string;
    render?: () => void;
    adminComm: () => string;
    saveCommSettings: () => unknown;
  };
  const sandbox = {
    console,
    setTimeout,
    Promise,
    Date,
    esc: (s: string | number | null | undefined) => String(s ?? ''),
    escU,
    escJs,
    egp: (n: unknown) => `${Number(n || 0)} ج.م`,
    fmt: (n: unknown) => String(Number(n || 0)),
    icon: () => '',
    globalCommRate: () => opts.rate,
    guardOwnerOnly: () => false,
    guardCode: () => false,
    hasCode: () => true,
    hasAnyCode: () => true,
    addLog: () => undefined,
    saveState: () => undefined,
    bizRevenueModel: () => 'both',
    revModelBadge: () => '',
    catOf: () => ({ name: 'مطاعم' }),
    revTermsText: () => 'اشتراك + عمولة',
    w4BizOwnerName: () => '',
    w4BizOwnerLabelText: () => '',
    revModelChoiceHTML: () => '',
    revHasSub: () => true,
    revHasComm: () => true,
    revIsBookingCat: () => false,
    bizSubAmount: () => 100,
    bizCommRate: () => 10,
    bizOf: () => ({ name: 'مطعم' }),
    dateISO: () => '2026-12-10',
    cairoToday: () => '2026-12-10',
    adminTab: 'comm',
    W4: { configLoaded: opts.configLoaded },
    w4SyncConfig: () => Promise.resolve({}),
    S: {
      settings: {},
      businesses: [{ id: 'b1', name: 'مطعم', cat: 'food' }],
      products: [{ id: 'p1', biz: 'b1', name: 'مشويات', price: 500, stock: 5 }],
      tracking: [],
      subs: {},
    },
    document: {
      getElementById: (id: string) =>
        id === 'cm-default' ? { value: opts.fieldValue ?? '' } : null,
    },
    toast: (m: string) => {
      toasts.push(m);
    },
    apiPost: () => Promise.resolve({}),
    apiGet: (p: string) => {
      calls.push(p);
      if (opts.report === 'fail429' && p.startsWith('/finance/report')) {
        const e: Error & { status?: number } = new Error(
          'طلبات كثيرة جدًا — انتظر دقيقة وحاول مرة أخرى',
        );
        e.status = 429;
        return Promise.reject(e);
      }
      if (p.startsWith('/finance/report')) {
        return Promise.resolve({
          totals: { commission: 100 },
          byProduct: [{ id: 'p1', name: 'مشويات', sold: 2, amount: 1000 }],
        });
      }
      return Promise.resolve([]);
    },
  } as unknown as CommSandbox;
  sandbox.render = () => {
    renders += 1;
    if (renders <= 20) sandbox.__html = sandbox.adminComm();
  };
  vm.createContext(sandbox);
  vm.runInContext(
    slice('var WFIN_VIEWS = {};', '/* Fix round 2 (D9e)'),
    sandbox,
  );
  vm.runInContext(slice('var __cmCfgKicking', '/* إدارة الاشتراكات'), sandbox);
  sandbox.__html = sandbox.adminComm();
  return { sandbox, calls, toasts, renders: () => renders };
}

describe('owner commissions tab — loading + ghost toast', () => {
  it('report failure: one request, clear error + retry, no eternal loading, no retry loop', async () => {
    const r = runComm({
      report: 'fail429',
      rate: 10,
      configLoaded: true,
      fieldValue: '10',
    });
    await flush();
    const reportCalls = r.calls.filter((c) => c.startsWith('/finance/report'));
    expect(reportCalls).toHaveLength(1);
    expect(r.renders()).toBeLessThan(5);
    expect(r.sandbox.__html).toContain(
      'ماقدرناش نحمّل أرقام المبيعات من المنصة',
    );
    expect(r.sandbox.__html).toContain('إعادة المحاولة');
    expect(r.sandbox.__html).not.toContain('جاري تحميل أرقام المبيعات');
    expect(r.sandbox.__html).toContain('ماقدرناش نحمّل الرقم من المنصة');
    expect(r.toasts).toEqual([]);
  });

  it('report success: commission total and sold numbers appear', async () => {
    const r = runComm({
      report: 'ok',
      rate: 10,
      configLoaded: true,
      fieldValue: '10',
    });
    await flush();
    expect(r.sandbox.__html).toContain('100 ج.م');
    expect(r.sandbox.__html).toContain('اتباع منه');
    expect(r.sandbox.__html).not.toContain('جاري تحميل أرقام المبيعات');
    expect(r.toasts).toEqual([]);
  });

  it('rate not synced yet: field+save disabled, ghost save is silent (no validation toast)', async () => {
    const r = runComm({
      report: 'ok',
      rate: null,
      configLoaded: false,
      fieldValue: '',
    });
    await flush();
    expect(r.sandbox.__html).toContain('disabled');
    expect(r.sandbox.__html).toContain('جاري تحميل النسبة الحالية');
    r.sandbox.saveCommSettings();
    await flush();
    expect(r.toasts).toEqual([]);
  });

  it('rate known and owner really clears the field: validation toast on save only', async () => {
    const r = runComm({
      report: 'ok',
      rate: 10,
      configLoaded: true,
      fieldValue: '',
    });
    await flush();
    expect(r.toasts).toEqual([]);
    r.sandbox.saveCommSettings();
    expect(r.toasts).toEqual(['أدخل نسبة صحيحة من 0 إلى 100.']);
  });

  it('valid save posts the rate and toasts success', async () => {
    const r = runComm({
      report: 'ok',
      rate: 10,
      configLoaded: true,
      fieldValue: '12.5',
    });
    await flush();
    r.sandbox.saveCommSettings();
    await flush();
    expect(r.toasts.some((t) => t.includes('تم حفظ النسبة العامة 12.5%'))).toBe(
      true,
    );
  });
});

// فحص حي 2026-12-10 (أ): «النسبة العامة الأساسية …%» وحقل فاضي.
// النسبة مضبوطة أصلًا على الخادم (seed ‏global_commission_rate=10
// وكل قارئ باك إند يرجع 10 عند الغياب) — العطل إن مزامنة ناجحة
// بلا المفتاح كانت تسيب commissionRate ‏null للأبد في الواجهة.
// الاختبار ينفّذ w4SyncConfig فعلًا (vm) بقوائم إعدادات مختلفة.
describe('w4SyncConfig — global commission rate resolution', () => {
  type ConfigEntry = { key: string; value: Record<string, unknown> };
  type SyncSandbox = {
    [key: string]: unknown;
    S: { settings: { commissionRate?: number }; cats: unknown[] };
    W4: { config: Record<string, unknown>; configLoaded: boolean };
    w4SyncConfig: () => Promise<unknown>;
  };
  async function syncRate(list: ConfigEntry[]): Promise<SyncSandbox> {
    const sandbox = {
      console,
      setTimeout,
      Promise,
      Date,
      w4IsOwner: () => true,
      hasCode: () => true,
      apiGet: () => Promise.resolve(list),
      w4LogErr: () => undefined,
      applyCitySettings: () => undefined,
      loyaltySettings: () => ({}),
      W4: { config: {}, configLoaded: false },
      S: { settings: {}, cats: [] },
    } as unknown as SyncSandbox;
    vm.createContext(sandbox);
    vm.runInContext(
      slice('function w4SyncConfig()', 'function w4SyncDeliveryFees()'),
      sandbox,
    );
    await sandbox.w4SyncConfig();
    return sandbox;
  }

  it('canonical key wins over the legacy key', async () => {
    const s = await syncRate([
      { key: 'commission_global', value: { percent: 7 } },
      { key: 'global_commission_rate', value: { percent: 12.5 } },
    ]);
    expect(s.S.settings.commissionRate).toBe(12.5);
    expect(s.W4.configLoaded).toBe(true);
  });

  it('a server 0 is a real 0, never the default', async () => {
    const s = await syncRate([
      { key: 'global_commission_rate', value: { percent: 0 } },
    ]);
    expect(s.S.settings.commissionRate).toBe(0);
  });

  it('legacy key alone still resolves', async () => {
    const s = await syncRate([
      { key: 'commission_global', value: { percent: 7 } },
    ]);
    expect(s.S.settings.commissionRate).toBe(7);
  });

  it('successful sync with NO rate key resolves to the server default 10 (not … forever)', async () => {
    const s = await syncRate([
      { key: 'news_visible', value: { visible: false } },
    ]);
    expect(s.W4.configLoaded).toBe(true);
    expect(s.S.settings.commissionRate).toBe(10);
  });

  it('corrupt rate value resolves to the server default 10', async () => {
    const s = await syncRate([
      { key: 'global_commission_rate', value: { percent: 'x' } },
    ]);
    expect(s.S.settings.commissionRate).toBe(10);
  });
});
