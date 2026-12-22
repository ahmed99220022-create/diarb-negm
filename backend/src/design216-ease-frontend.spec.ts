// Design216 ease (a)(b)(d)(e)(f)(g) — frontend pins (vm harness).
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

interface PayPlan {
  mode: string | null;
  dueNow: number;
  balance: number;
  balanceMethod: string;
}

interface EaseSandbox extends vm.Context {
  console: Console;
  egp: (n: number) => string;
  dnExtraCodes?: (names: string[]) => string[];
  dnOrderPayPlan?: (
    biz: { paymentMode?: string; depositAmount?: number },
    method: string,
    total: number,
  ) => PayPlan;
  dnPayWhenLabel?: (plan: PayPlan, online: boolean) => string;
  dnFeeLegText?: (
    leg: { fee: number; reason: string; includedInSingleTrip?: boolean } | null,
  ) => string;
}

interface I18nSandbox extends vm.Context {
  console: Console;
  translateString?: (s: string) => string;
}

describe('extras codes + pay-when plan + fee wording', () => {
  const src =
    slice('var FOOD_EXTRAS = [', 'var custPid') +
    slice('function dnOrderPayPlan(', 'function w3FeeLegText');
  const ctx: EaseSandbox = {
    console,
    egp: (n: number) => `${n} ج.م`,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  if (
    !ctx.dnExtraCodes ||
    !ctx.dnOrderPayPlan ||
    !ctx.dnPayWhenLabel ||
    !ctx.dnFeeLegText
  ) {
    throw new Error('ease frontend functions not found');
  }
  const dnExtraCodes = ctx.dnExtraCodes;
  const dnOrderPayPlan = ctx.dnOrderPayPlan;
  const dnPayWhenLabel = ctx.dnPayWhenLabel;
  const dnFeeLegText = ctx.dnFeeLegText;

  it('(a) extras names map to server codes', () => {
    expect(dnExtraCodes(['جبنة إضافية', 'مشروب غازي'])).toEqual([
      'extra_cheese',
      'soft_drink',
    ]);
    expect(HTML).toContain(
      'extras: (g.c.extras && g.c.extras.length) ? dnExtraCodes(g.c.extras, g.p.id) : undefined',
    );
  });
  it('(b) COD is cash later, never online-now', () => {
    expect(dnOrderPayPlan({}, 'cash_on_delivery', 200)).toEqual({
      mode: null,
      dueNow: 0,
      balance: 200,
      balanceMethod: 'cash_on_delivery',
    });
    expect(
      dnPayWhenLabel(dnOrderPayPlan({}, 'cash_on_delivery', 200), false),
    ).toContain('مفيش تحويل أونلاين');
  });
  it('(c) split policy: deposit now + balance later', () => {
    expect(
      dnOrderPayPlan(
        { paymentMode: 'split_cash', depositAmount: 50 },
        'instapay',
        200,
      ),
    ).toEqual({
      mode: 'split_cash',
      dueNow: 50,
      balance: 150,
      balanceMethod: 'cash_on_delivery',
    });
    expect(
      dnOrderPayPlan({ paymentMode: 'cash_full' }, 'cash_on_delivery', 200)
        .dueNow,
    ).toBe(0);
  });
  it('(b) method radios recompute pay-when live', () => {
    expect(HTML).toContain('w3RenderFeeLines()');
    expect(HTML).toContain('id="w3-grand-cash-balance"');
    expect(HTML).toContain('id="w3-grand-remaining"');
  });
  it('(d) fee legs: pickup 0 labelled, single-trip included, unset …', () => {
    expect(dnFeeLegText(null)).toBe('…');
    expect(dnFeeLegText({ fee: 0, reason: 'pickup' })).toContain(
      'استلام من المحل',
    );
    expect(
      dnFeeLegText({
        fee: 0,
        reason: 'single-trip',
        includedInSingleTrip: true,
      }),
    ).toBe('مشمولة في مشوار واحد');
    expect(dnFeeLegText({ fee: 0, reason: 'separate-leg' })).toBe(
      'توصيل مجاني',
    );
    expect(dnFeeLegText({ fee: 25, reason: 'separate-leg' })).toContain('25');
  });
});

describe('catalog failure + guest wording (e)', () => {
  it('error state with retry, no admin wording on home/section empty', () => {
    expect(HTML).toContain('function dnCatalogErrorHTML()');
    expect(HTML).toContain('onclick="dnRetryCatalog()"');
    expect(HTML).toContain('window.__dnCatalogFailed = true');
    expect(HTML).not.toContain('جميع الأقسام معطّلة دلوقتي من لوحة الإدارة');
    expect(HTML).not.toContain(
      'يمكن للإدارة إضافة صاحب نشاط جديد من لوحة تحكم المنصة',
    );
    expect(HTML).toContain('لسه مفيش أنشطة ظاهرة في هذا القسم');
  });
});

describe('search dedupe + deep-link (g)', () => {
  it('cars/edu excluded from generic products, cars listings once', () => {
    expect(HTML).toContain("if(b.cat==='cars' || b.cat==='edu') return false;");
    expect(HTML).toContain("l.kind!=='cars'");
  });
  it('results deep-link to item/vendor, not section top', () => {
    expect(HTML).toContain('function dnSearchGoBiz(');
    expect(HTML).toContain('function dnSearchGoCat(');
    expect(HTML).not.toContain('onclick="goCat(\\\'cars\\\')">عرض التفاصيل');
    expect(HTML).not.toContain('onclick="goCat(\\\'edu\\\')">احجز حصة');
    expect(HTML).not.toContain('onclick="goCat(\\\'doctors\\\')">احجز موعد');
  });
});

describe('EN home (f)', () => {
  const src = slice('var DICT = {', 'var lang =');
  const ctx: I18nSandbox = { console };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  if (!ctx.translateString) throw new Error('translateString not found');
  const translateString = ctx.translateString;
  it('counts translate fully', () => {
    expect(translateString('2 نشاط')).toBe('2 businesses');
    expect(translateString('1 نشاط')).toBe('1 business');
    expect(translateString('18 قسمًا ظاهرًا')).toBe('18 sections shown');
    expect(translateString('3 نتيجة')).toBe('3 results');
  });
  it('home fragments translate, user content untouched', () => {
    expect(translateString('الأكثر طلب')).toBe('Most ordered');
    expect(translateString('مشمولة في مشوار واحد')).toBe(
      'Included in the single trip',
    );
    // Anchored counts only: a user name containing the word survives.
    expect(translateString('مطعم نشاط النور')).toContain('نشاط');
  });
});
