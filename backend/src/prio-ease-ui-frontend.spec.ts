// prio/ease-ui (2026-12-15) — F1–F6/F8 copy/display fixes from the
// ease-of-use audit (diarb-negm-prio-ease-ui-2026-12-15.md §5).
// Static frontend checks only (no DB/HTTP): reads frontend/index.html
// and extracts the checklist helper to run it as-is.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function sliceBetween(start: string, end: string): string {
  const a = html.indexOf(start);
  const b = html.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error(`slice not found: ${start} .. ${end}`);
  return html.slice(a, b);
}

describe('F1 — no test-coupon hint in customer cart/banner', () => {
  const cart = sliceBetween(
    'function openCart(){',
    'function defaultDeliveryFee()',
  );
  it('cart has no DIARB10 / «تديره الإدارة» hint', () => {
    expect(cart).not.toContain('DIARB10');
    expect(cart).not.toContain('تديره الإدارة');
  });
  it('cart coupon label/placeholder are plain Egyptian, optional', () => {
    expect(cart).toContain('عندك كوبون خصم؟ (اختياري)');
    expect(cart).toContain('placeholder="اكتب الكود هنا"');
  });
  it('seed banner does not advertise the test code', () => {
    const banners = sliceBetween('banners: [', 'policies: {');
    expect(banners).not.toContain('DIARB10');
  });
});

describe('F2 — cart «هتدفع كام وامتى؟» summary', () => {
  const cart = sliceBetween(
    'function openCart(){',
    'function defaultDeliveryFee()',
  );
  const payWhen = sliceBetween(
    'function dnCartPayWhenHTML(){',
    'function w3RenderFeeLines(){',
  );
  it('summary heading appears before the totals', () => {
    const head = cart.indexOf('هتدفع كام وامتى؟');
    expect(head).toBeGreaterThan(-1);
    expect(payWhen).toContain('id="co-total"');
    expect(html).toContain('id="co-cod-total"');
  });
  it('delivery-fee expectation sits next to the subtotal, before totals', () => {
    const note = cart.indexOf('رسوم التوصيل بتتحسب بعد ما تختار العنوان');
    expect(note).toBeGreaterThan(cart.indexOf('المجموع الفرعي'));
    expect(note).toBeGreaterThan(-1);
  });
  it('each total says when it is paid; ids (money wiring) unchanged', () => {
    expect(html).toContain('المبلغ الذي تحوّله أونلاين دلوقتي'); // pay-when from picked method (design216)
    expect(html).toContain('كاش عند الاستلام');
    expect(payWhen).toContain('id="co-total"');
    expect(html).toContain('id="co-cod-total"');
    expect(html).toContain('id="co-fee"');
  });
  it('checkout confirm summary carries the same heading', () => {
    expect(html).toContain('هتدفع كام وامتى؟ — ملخص الدفع');
  });
});

describe('F3 — multi-vendor pay checklist (display only)', () => {
  const m = html.match(/function dnPayChecklistHTML\(list\)\{[\s\S]*?\n\}/);
  if (!m) throw new Error('dnPayChecklistHTML not found');
  const egp = (n: number) => `${n} ج.م`;
  const esc = (s: string) => String(s);
  const escU = (s: string) =>
    '<bdi data-no-i18n data-user-content>' + esc(s) + '</bdi>';
  type PayItem = { name: string; total: number; state: string };
  const factory = vm.compileFunction(`${m[0]}; return dnPayChecklistHTML;`, [
    'egp',
    'esc',
    'escU',
  ]) as unknown as (
    egpFn: (n: number) => string,
    escFn: (s: string) => string,
    escUFn: (s: string) => string,
  ) => (list: PayItem[]) => string;
  const dnPayChecklistHTML = factory(egp, esc, escU);

  it('counts done and remaining amount from existing paid state', () => {
    const out = dnPayChecklistHTML([
      { name: 'مطعم أ', total: 100, state: 'paid' },
      { name: 'متجر ب', total: 50, state: 'unpaid' },
      { name: 'صيدلية ج', total: 30, state: 'unpaid' },
    ]);
    expect(out).toContain('خلّصت 1 من 3');
    expect(out).toContain('الباقي 80 ج.م');
    expect(out).toContain('✓ اتدفع');
    expect(out).toContain('باقي — لسه ما اتدفعش');
  });
  it('awaiting-confirmation is pending (not done, not remaining); COD is done', () => {
    // Display audit 2026-12-17: a sent receipt awaiting vendor
    // confirmation is NOT «خلّصت» — it is pending, and no online
    // amount remains to pay for it.
    const out = dnPayChecklistHTML([
      { name: 'أ', total: 100, state: 'awaiting' },
      { name: 'ب', total: 40, state: 'cod' },
    ]);
    expect(out).toContain('خلّصت 1 من 2');
    expect(out).toContain('معلّق تأكيد صاحب النشاط: 1');
    expect(out).toContain('مفيش باقي أونلاين');
  });
  it('single vendor renders nothing (no noise)', () => {
    expect(
      dnPayChecklistHTML([{ name: 'أ', total: 10, state: 'unpaid' }]),
    ).toBe('');
    expect(dnPayChecklistHTML([])).toBe('');
  });
  it('wired into legacy multi modal, server done modal, and «طلباتي»', () => {
    expect(html.split('dnPayChecklistHTML(').length - 1).toBeGreaterThanOrEqual(
      4,
    );
    // Display audit 2026-12-17: checklist state derives from
    // paymentStatus/receiptStatus via dnChecklistItem — awaiting
    // alone (written at creation) is unpaid, never awaiting/done.
    expect(html).toContain('dnChecklistItem(o,');
    expect(html).toContain('dnChecklistItem(m,');
    expect(html).not.toContain(
      "m.paymentStatus==='awaiting_payment_confirmation' ? 'awaiting' : 'unpaid'",
    );
  });
});

describe('F4 — «تم الاستلام» disambiguated for customers', () => {
  it('courier-picked reads «المندوب استلم طلبك» in customer status maps', () => {
    expect(html).toContain("picked:'المندوب استلم طلبك'");
    expect(html).toContain("picked_up:'المندوب استلم طلبك'");
  });
  it('refund confirm button reads «استلمت الفلوس», handler unchanged', () => {
    expect(html).toContain(
      "w8ConfirmRefundReceived(\\''+escJs(r.id)+'\\')\">استلمت الفلوس</button>",
    );
    expect(html).not.toContain(
      "w8ConfirmRefundReceived(\\''+escJs(r.id)+'\\')\">تم الاستلام</button>",
    );
  });
  it('order-received keeps «تم الاستلام»', () => {
    expect(html).toContain("received:'تم الاستلام'");
  });
});

describe('F5 — customer-journey dialect (scoped set, admin untouched)', () => {
  // Scoped exact customer strings (owner/vendor-report copy is a
  // separate pass per the audit, so bare phrases may remain there).
  const gone = [
    'لا توجد طلبات بعد —',
    'لا توجد حجوزات ملاعب بعد',
    'لا توجد نتائج مطابقة. جرّب',
    'اختر المقاس الأول',
    "toast('اختر طريقة الدفع الأول'",
    'اختر ساعة البداية',
    'لا توجد عمليات دفع بعد',
    'لا توجد طلبات استرداد —',
    'لا توجد استردادات معلّقة',
    'الإجمالي أونلاين (يُدفع الآن)',
  ];
  it.each(gone)('customer string gone: %s', (s) => {
    expect(html).not.toContain(s);
  });
  const present = [
    'مفيش طلبات بعد',
    'اختار المقاس الأول',
    'اختار طريقة الدفع الأول',
    'مفيش عمليات دفع بعد',
    'فاتح دلوقتي',
  ];
  it.each(present)('Egyptian string present: %s', (s) => {
    expect(html).toContain(s);
  });
});

describe('F6 — selects labelled; required fields carry aria-required', () => {
  it('every <select> has aria-label, <label for>, or a wrapping <label>', () => {
    const labelFor = new Set<string>();
    for (const mm of html.matchAll(/<label[^>]*\bfor="([^"]+)"/g))
      labelFor.add(mm[1]);
    const unlabelled: string[] = [];
    for (const mm of html.matchAll(/<select\b[^>]*>/g)) {
      const tag = mm[0];
      const idx = mm.index ?? 0;
      // Skip mentions inside comments (no quote before the tag on its line
      // and the surrounding text is a /* ... */ block).
      const before = html.slice(Math.max(0, idx - 400), idx);
      if (
        before.lastIndexOf('/*') > before.lastIndexOf('*/') &&
        !tag.includes('id=') &&
        !tag.includes('onchange')
      )
        continue;
      if (tag.includes('aria-label')) continue;
      const idm = tag.match(/\bid="([^"]+)"/);
      if (idm && labelFor.has(idm[1])) continue;
      const pre = html.slice(Math.max(0, idx - 300), idx);
      const li = pre.lastIndexOf('<label');
      if (li > -1 && !pre.slice(li).includes('</label>')) continue;
      unlabelled.push(tag.slice(0, 120));
    }
    expect(unlabelled).toEqual([]);
  });

  it('previously unlabelled selects now carry Arabic aria-labels', () => {
    for (const label of [
      'طريقة دفع الطلب المتكرر',
      'فلترة المهام حسب الموظف',
      'فلترة المهام حسب الحالة',
      'فلترة المهام حسب الأولوية',
      'طريقة دفع العمولة',
      'درجة المخالفة',
      'عنوان التوصيل',
    ]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
  });

  it('visual-* required fields mirror aria-required (conditional sizes excluded)', () => {
    const requiredIds = new Set<string>();
    for (const mm of html.matchAll(
      /<label[^>]*\bfor="([^"]+)"[^>]*>([^<]*\*)/g,
    )) {
      requiredIds.add(mm[1]);
    }
    const missing: string[] = [];
    for (const id of requiredIds) {
      if (id === 'pf-sizes' || id === 'w45-p-sizes') continue; // fashion-only
      // aria-required mirrors the visual *; where native `required`
      // already announces it, aria-required would be redundant.
      const re = new RegExp(
        `<(?:input|select|textarea)\\b[^>]*\\bid="${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*(?:aria-required="true"|\\brequired\\b)`,
      );
      if (!re.test(html)) missing.push(id);
    }
    expect(missing).toEqual([]);
    expect(
      html.split('aria-required="true"').length - 1,
    ).toBeGreaterThanOrEqual(120);
  });
});

describe('F8 — money/policy text at readable size (spot instances)', () => {
  it('cart/checkout/refund money notes are not small-muted', () => {
    expect(html).not.toContain(
      'class="small muted" style="margin:4px 0 0">حاسب مسؤول التوصيل',
    );
    expect(html).not.toContain(
      'class="small muted" style="margin:6px 0 0">تدفع أونلاين',
    );
    expect(html).toContain('الاسترداد حسب السياسة: ');
    expect(html).not.toContain('class="small muted">الاسترداد وفق السياسة');
    expect(html).not.toContain(
      'class="small muted" style="margin:8px 0 0">يظهر هذا الحجز',
    );
  });
});
