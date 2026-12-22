// R3-F3 واجهة — R3-D501 (تبويب العروض) + R3-D502 (عمولة بطاقة
// التاجر) + R3-D503 (بصمة idempotency في الواجهة).
// الواجهة ملف واحد لا تُقاد من سويتات HTTP، فالعقد يُثبَّت هنا
// باستخراج الدوال نفسها من index.html وتنفيذها ببدائل (stubs)
// صغيرة — اختبار سلوك فعلي لا مجرد وجود نص.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

/** استخراج جسم دالة بالاسم بمطابقة الأقواس. */
function extractFn(name: string): string {
  const start = HTML.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let depth = 0;
  for (let i = HTML.indexOf('{', start); i < HTML.length; i++) {
    if (HTML[i] === '{') depth++;
    else if (HTML[i] === '}' && --depth === 0) return HTML.slice(start, i + 1);
  }
  throw new Error(`function ${name} unbalanced`);
}

describe('R3-D501 — تبويب العروض يختفي عمن لا محتوى له', () => {
  function offersVisible(perms: string[]): boolean {
    const canNow = (domain: string, level: string) =>
      perms.includes(`${domain}.${level}`);
    return vm.runInNewContext(
      `${extractFn('adminTabVisible')}; adminTabVisible('offers')`,
      {
        canNow,
        ADMIN_TAB_DOMAINS: { offers: 'coupons' },
        actingAs: null,
        EMP_SESSION: null,
        S: { isOwner: false },
        w18HasReportsPerm: () => false,
        wHostCanView: () => false,
      },
    ) as boolean;
  }
  it('merchants.r وحدها لا ترى التبويب أصلًا', () => {
    expect(offersVisible(['merchants.r'])).toBe(false);
    expect(offersVisible([])).toBe(false);
    expect(offersVisible(['orders.r', 'merchants.r'])).toBe(false);
  });
  it('من له محتوى يراه: coupons.m أو merchants.w أو merchants.m', () => {
    expect(offersVisible(['coupons.m'])).toBe(true);
    expect(offersVisible(['merchants.w'])).toBe(true);
    expect(offersVisible(['merchants.m'])).toBe(true);
    expect(offersVisible(['merchants.r', 'merchants.w'])).toBe(true);
  });
  it('بوابة محتوى adminOffers نفسها لم تتغير (coupons.m أو merchants.w/m)', () => {
    expect(HTML).toContain("var canCoupons = canNow('coupons','m');");
    expect(HTML).toContain(
      "var canPrices = canNow('merchants','w') || canNow('merchants','m');",
    );
    expect(HTML).not.toContain(
      "if(tab === 'offers') return canNow('coupons','m') || canNow('merchants','r')",
    );
  });
});

describe('R3-D502 — commForOrder يطابق مستحق الخادم', () => {
  const biz = { id: 'b1', cat: 'food' };
  function comm(
    order: Record<string, unknown>,
    bizOverride?: { id: string; cat: string },
  ): number {
    const fn = vm.runInNewContext(
      `${extractFn('moneyRound2')}\n${extractFn('dnPayTotalOf')}\n${extractFn('dnReceiptPending')}\n${extractFn('dnReceiptRejected')}\n${extractFn('dnPaymentProof')}\n${extractFn('dnConfirmedPaidAmount')}\n${extractFn('dnHasConfirmedMoney')}\n${extractFn('dnIsFullyPaid')}\n${extractFn('commForOrder')}; commForOrder`,
      {
        bizOf: () => bizOverride ?? biz,
        REV_BUY_CATS: [
          'food',
          'fashion',
          'mobiles',
          'pharmacy',
          'grocery',
          'shops',
        ],
        revHasComm: () => true,
        bizCommRate: () => 10,
      },
    ) as (o: Record<string, unknown>) => number;
    return fn({ biz: 'b1', total: 300, ...order });
  }
  it('COD قبل التسليم صفر، وبعد التسليم والتحصيل عمولته كاملة', () => {
    for (const status of ['new', 'confirmed', 'preparing', 'with_courier']) {
      expect(
        comm({
          status,
          payMethod: 'cod',
          paymentStatus: 'pending_cod',
          paid: false,
        }),
      ).toBe(0);
    }
    expect(
      comm({
        status: 'delivered',
        payMethod: 'cod',
        paymentStatus: 'pending_cod',
        paid: false,
      }),
    ).toBe(30);
    expect(
      comm({
        status: 'delivered',
        payMethod: 'cash_site',
        paymentStatus: 'pending_cod',
        paid: false,
      }),
    ).toBe(30);
  });
  it('أونلاين غير مدفوع/إيصال مُقدَّم صفر، والمدفوع عمولته على الإجمالي', () => {
    expect(
      comm({
        status: 'awaiting_payment_confirmation',
        payMethod: 'instapay',
        paymentStatus: 'awaiting_payment_confirmation',
        paid: false,
        total: 400,
      }),
    ).toBe(0);
    expect(
      comm({
        status: 'awaiting_payment_confirmation',
        payMethod: 'instapay',
        paymentStatus: 'receipt_submitted',
        paid: false,
        total: 400,
      }),
    ).toBe(0);
    expect(
      comm({
        status: 'confirmed',
        payMethod: 'instapay',
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
        paid: true,
        total: 400,
      }),
    ).toBe(40);
    expect(
      comm({
        status: 'delivered',
        payMethod: 'vodafone_cash',
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
        paid: true,
        total: 400,
      }),
    ).toBe(40);
  });
  it('ملغي/مرفوض صفر حتى لو كان مدفوعًا، والكلي المسترد صفر', () => {
    expect(
      comm({
        status: 'cancelled',
        payMethod: 'instapay',
        paymentStatus: 'refunded',
        paid: false,
        refundAmount: 300,
      }),
    ).toBe(0);
    expect(
      comm({
        status: 'cancelled',
        payMethod: 'cod',
        paymentStatus: 'pending_cod',
        paid: false,
      }),
    ).toBe(0);
    expect(
      comm({
        status: 'rejected',
        payMethod: 'instapay',
        paymentStatus: 'paid',
        paid: true,
      }),
    ).toBe(0);
    expect(
      comm({
        status: 'delivered',
        payMethod: 'instapay',
        paymentStatus: 'refunded',
        paid: false,
        refundAmount: 300,
      }),
    ).toBe(0);
  });
  it('جزئي على الصافي: 200 واسترداد 50 عمولته 15 (R2-D101 محفوظة)', () => {
    expect(
      comm({
        status: 'confirmed',
        payMethod: 'instapay',
        paymentStatus: 'paid',
        receiptStatus: 'confirmed',
        paid: true,
        total: 200,
        refundAmount: 50,
      }),
    ).toBe(15);
    expect(
      comm({
        status: 'delivered',
        payMethod: 'cod',
        paymentStatus: 'pending_cod',
        paid: false,
        total: 200,
        refundAmount: 50,
      }),
    ).toBe(15);
  });
  it('قسم غير مستحق أو اشتراك بس = صفر كما قبل', () => {
    expect(
      comm(
        {
          status: 'delivered',
          payMethod: 'instapay',
          paymentStatus: 'paid',
          paid: true,
        },
        { id: 'b1', cat: 'estate' },
      ),
    ).toBe(0);
  });
  it('بطاقة التاجر تعرض العمولة على المحصّل لا «الشراء الأونلاين»', () => {
    expect(HTML).toContain('عمولة المنصة (');
    expect(HTML).toContain('% على المحصّل): ');
    expect(HTML).toContain('commForOrder(o)>0');
  });
});

describe('R3-D503 — بصمة idempotency في الواجهة تشمل المحتوى كاملًا', () => {
  it('checkout: عنوان/مكان/ملاحظات/هاتف/كوبون داخل البصمة', () => {
    expect(HTML).toContain('var _couponForThis =');
    expect(HTML).toContain("isPickup ? '' : (serverAddrId || '')");
    expect(HTML).toContain("isPickup ? '' : (place || '')");
    expect(HTML).toContain("_notes, delPh || '', _couponForThis");
    expect(HTML).toContain(
      "idempotencyKey: dnIdemKey('checkout:' + bid, _idemFp)",
    );
    // الكوبون الذي سيحمله الطلب نفسه يُرسل (لا كوبون السلة العام).
    expect(HTML).toContain('body.couponCode = _couponForThis;');
  });
  it('روشتة/دواء/طلب مفتوح: العنوان والهاتف داخل البصمة', () => {
    expect(HTML).toContain(
      "dnIdemKey('rx', [biz, note, place || '', serverAddrId || '', img.length",
    );
    expect(HTML).toContain(
      "dnIdemKey('med', [m.biz, m.id, method, place || '', serverAddrId || '']",
    );
    expect(HTML).toContain(
      "dnIdemKey('open-request', [text, shop, addressId || '', phone || '']",
    );
  });
  it('dnIdemKey: بصمة مختلفة = مفتاح جديد، ونفسها = نفس المفتاح', () => {
    // Team B: idem keys persist in localStorage (hashed fingerprint).
    const store = new Map<string, string>();
    const { dnIdemKey, dnIdemClear } = vm.runInNewContext(
      `var DN_IDEM_KEYS_KEY = 'dn-idem-keys-v1'; var DN_QUEUE_TTL_MS = 604800000; var DN_IDEM_TTL_MS = 30 * 24 * 60 * 60 * 1000; var __dnIdemSnapshot = {}; var __dnIdemExpiryWarned = false; var __dnIdemPersistWarned = false; var __dnIdemPersistFailed = false;\n` +
        `${extractFn('dnIdemHash')}\n${extractFn('dnIdemHashLegacy')}\n${extractFn('dnIdemLoad')}\n${extractFn('dnIdemSave')}\n` +
        `${extractFn('dnNewIdemKey')}\n${extractFn('dnTokenClaims')}\n${extractFn('dnIdemScope')}\n${extractFn('dnIdemKey')}\n` +
        `${extractFn('dnIdemClear')}; ({ dnIdemKey, dnIdemClear })`,
      {
        window: {},
        localStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => void store.set(k, v),
          removeItem: (k: string) => void store.delete(k),
        },
      },
    ) as {
      dnIdemKey: (scope: string, fp: string) => string;
      dnIdemClear: (scope: string) => void;
    };
    const k1 = dnIdemKey('checkout:b1', 'fp-a');
    expect(dnIdemKey('checkout:b1', 'fp-a')).toBe(k1);
    const k2 = dnIdemKey('checkout:b1', 'fp-b');
    expect(k2).not.toBe(k1);
    dnIdemClear('checkout:b1');
    expect(dnIdemKey('checkout:b1', 'fp-b')).not.toBe(k2);
  });
});
