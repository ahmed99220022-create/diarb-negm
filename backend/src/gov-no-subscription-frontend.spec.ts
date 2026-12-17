// صف نشاط بلا اشتراك في «العمولات والمتابعة» (فحص حي 2026-12-10):
// «مكتب حكومي المعتمد: اشتراك …/شهر» وحقل اشتراك فاضي للأبد —
// أنشطة الدليل الحكومي/الأخبار بلا صف اشتراك أصلًا فالمبلغ null
// نهائيًا، والواجهة كانت تعرضه كأنه لسه بيحمّل («…»).
// الإصلاح: علم خادم صريح hasSubscription؛ false تعني حالة نهائية
// تُعرض «بدون اشتراك»، وبلا العلم يبقى «…» (تحميل حقيقي).
// الاختبار سلوكي: تُستخرج الدوال من index.html وتُنفَّذ فعلًا (vm).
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

type Biz = {
  id: string;
  subscriptionAmount: number | null;
  hasSubscription?: boolean;
};

type GovSandbox = {
  console: Console;
  S: { subs: Record<string, unknown> };
  egp: (n: number | null | undefined) => string;
  revHasSub: (b: Biz) => boolean;
  revHasComm: (b: Biz) => boolean;
  bizCommRate: (b: Biz) => number;
  bizSubAmountText?: (b: Biz) => string;
  revTermsText?: (b: Biz) => string;
};

type GovFrontend = GovSandbox & {
  bizSubAmountText: (b: Biz) => string;
  revTermsText: (b: Biz) => string;
};

function load(): GovFrontend {
  const sandbox: GovSandbox = {
    console,
    S: { subs: {} },
    egp: (n: number | null | undefined) => `${Number(n || 0)} ج.م`,
    revHasSub: () => true,
    revHasComm: () => false,
    bizCommRate: () => 0,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    slice('function bizSubAmount(b){', 'function bizCommRate(b){') +
      slice('function revTermsText(b){', 'function revApprovedTitle(b){'),
    sandbox,
  );
  return sandbox as GovFrontend;
}

describe('نشاط بلا اشتراك (حكومي/أخبار) في عرض الشروط', () => {
  it('hasSubscription=false والمبلغ null: «بدون اشتراك» لا «…»', () => {
    const sb = load();
    const gov = { id: 'g1', subscriptionAmount: null, hasSubscription: false };
    expect(sb.bizSubAmountText(gov)).toBe('بدون اشتراك');
    expect(sb.revTermsText(gov)).toBe('بدون اشتراك');
  });

  it('بلا العلم والمبلغ null: لسه «…» (تحميل حقيقي لم يكتمل)', () => {
    const sb = load();
    const loading = { id: 'x1', subscriptionAmount: null };
    expect(sb.bizSubAmountText(loading)).toBe('…');
    expect(sb.revTermsText(loading)).toBe('اشتراك …/شهر');
  });

  it('مبلغ معتمد (حتى صفر) يتعرض زي ما هو — مفيش تغيير أرقام', () => {
    const sb = load();
    expect(
      sb.revTermsText({
        id: 'a',
        subscriptionAmount: 300,
        hasSubscription: true,
      }),
    ).toBe('اشتراك 300 ج.م/شهر');
    expect(
      sb.revTermsText({
        id: 'b',
        subscriptionAmount: 0,
        hasSubscription: true,
      }),
    ).toBe('اشتراك 0 ج.م/شهر');
  });

  it('حقل اشتراك صف العمولات يتملى صفر لنشاط بلا اشتراك، وفاضي أثناء التحميل', () => {
    // عقد الحقل في adminComm: null+لا-اشتراك = '0'، null+تحميل = ''.
    expect(HTML).toContain(
      "bizSubAmount(b)===null?(b.hasSubscription===false?'0':'')",
    );
  });
});
