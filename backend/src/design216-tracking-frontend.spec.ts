// DESIGN216 tracking + EN residue (2026-12-15, local synthetic only):
// one unified timeline (no competing steppers), affiliation company/«حر»,
// money split/pay-when, honest freshness (120s poll, stale never "live"),
// next step, AT announcements, stepper no 3+1 wrap, panel/tracking EN,
// counted labels EN, user content escU byte-identical, language switch
// in place preserving scroll/modal/drafts.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
const commerce = fs.readFileSync(
  path.join(__dirname, 'commerce', 'commerce.module.ts'),
  'utf-8',
);

type TrackOrder = {
  status?: string;
  deliveryType?: string;
  total?: number;
  fee?: number;
  paid?: boolean;
  payMethod?: string;
  paymentStatus?: string;
  receiptStatus?: string;
};
type TrackDelivery = {
  status?: string;
  courierId?: string;
  courierName?: string;
  courierAffiliationLabel?: string;
};
type TrackApi = {
  dnTrackModel: (
    order: TrackOrder,
    task: { status: string } | null,
    delivery: { status: string } | null,
  ) => { stages: string[]; idx: number; next: string };
  dnTrackMoneyHTML: (order: TrackOrder, task: null, pickup: boolean) => string;
  dnTrackFreshnessHTML: () => string;
  dnTrackAffiliationHTML: (
    order: Record<string, never>,
    task: null,
    delivery: TrackDelivery | null,
  ) => string;
  dnStepperHTML: (stages: string[], idx: number, label: string) => string;
};

function evalSegment(
  startMarker: string,
  endMarker: string,
  stubs: string,
): TrackApi {
  const a = html.indexOf(startMarker);
  const b = html.indexOf(endMarker, a);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  const body = html.slice(a, b);
  return vm.runInNewContext(
    `${stubs}\n${body}\n({ dnTrackModel, dnTrackMoneyHTML, dnTrackFreshnessHTML, dnTrackAffiliationHTML, dnStepperHTML });`,
  ) as TrackApi;
}

const stubs = `
  function esc(s){ return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
  function escU(s){ return '<span data-no-i18n>'+esc(s)+'</span>'; }
  function icon(){ return ''; }
  function egp(n){ return Number(n||0).toFixed(2)+' ج.م'; }
  function orderPayable(o){ return (Number(o.total)||0)+(Number(o.fee)||0); }
  function methodLabel(id){ return {cod:'الدفع عند الاستلام',instapay:'إنستا باي'}[id]||'—'; }
  function courierName(){ return 'مندوب'; }
  function w3FmtCairoTime(){ return '10:00'; }
  var W3={lastSync:Date.now()}, W4={lastSync:0}, S={couriers:[]};
`;
const T = evalSegment('function dnStepperHTML(', 'function taskPill(', stubs);

describe('design216 unified tracking timeline', () => {
  it('one 4-stage system; courier stages are sub-status, not a stepper', () => {
    const m = T.dnTrackModel(
      { status: 'preparing' },
      { status: 'onway' },
      { status: 'on_way' },
    );
    expect(m.stages).toHaveLength(4);
    expect(m.idx).toBe(2);
    expect(m.next).toContain('في الطريق إليك');
    expect(
      T.dnTrackModel({ status: 'awaiting_payment_confirmation' }, null, null)
        .idx,
    ).toBe(0);
    expect(T.dnTrackModel({ status: 'confirmed' }, null, null).idx).toBe(1);
    expect(
      T.dnTrackModel({ status: 'preparing' }, null, { status: 'delivered' })
        .idx,
    ).toBe(3);
    expect(
      T.dnTrackModel(
        { status: 'with_courier', deliveryType: 'pickup' },
        null,
        null,
      ).stages[2],
    ).toBe('جاهز للاستلام');
    // competing systems gone from the card
    expect(html).not.toContain('route-nodes');
    expect(html).not.toContain('cls(1)');
    const card = html.slice(
      html.indexOf('function renderTrackingTab('),
      html.indexOf('function vendorPaymentsTab('),
    );
    expect(card).toContain('dnTrackTimelineHTML(o, t, _srvD)');
    expect(card).not.toContain('deliveryStepsHTML(t) +');
    expect(card).not.toContain('trackSteps(o.status)');
  });

  it('stepper: nowrap equal columns (no 3+1), aria-current on current', () => {
    expect(html).toMatch(/\.track-steps\{[^}]*flex-wrap:nowrap/);
    expect(html).toMatch(/\.track-step\{flex:1 1 0;min-width:0/);
    const h = T.dnStepperHTML(['أ', 'ب', 'ج', 'د'], 1, 'حالة الطلب: ب');
    expect(h).toContain('aria-current="step"');
    expect((h.match(/<li/g) || []).length).toBe(4);
  });

  it('AT: persistent live region announces stage change only', () => {
    expect(html).toContain("r.id='dnTrackLive'");
    expect(html).toContain("r.setAttribute('aria-live','polite')");
    expect(html).toContain('if(prev===undefined || prev===text) return;');
  });

  it('affiliation: company name escU, «حر», unknown never guessed', () => {
    const co = T.dnTrackAffiliationHTML({}, null, {
      courierId: 'c1',
      courierName: 'أحمد منتجات',
      courierAffiliationLabel: 'شركة النور',
    });
    expect(co).toContain('data-no-i18n');
    expect(co).toContain('النور');
    expect(
      T.dnTrackAffiliationHTML({}, null, {
        courierId: 'c1',
        courierName: 'س',
        courierAffiliationLabel: 'حر',
      }),
    ).toContain('حر — لا ينتمي لشركة توصيل');
    expect(
      T.dnTrackAffiliationHTML({}, null, { courierId: 'c1', courierName: 'س' }),
    ).toContain('الانتماء غير مُبلَّغ بعد');
    expect(T.dnTrackAffiliationHTML({}, null, null)).toContain('لسه ما اتسندش');
    // backend sends it on the customer's own delivery row
    expect(commerce).toContain('courierAffiliationLabel:');
    expect(commerce).toContain('paymentStatus: o?.paymentStatus ?? null');
  });

  it('money split / pay-when: paid, COD, awaiting, unpaid, pickup', () => {
    expect(
      T.dnTrackMoneyHTML(
        { total: 100, fee: 15, paid: true, payMethod: 'instapay' },
        null,
        false,
      ),
    ).toContain('مدفوعة');
    expect(
      T.dnTrackMoneyHTML(
        { total: 100, fee: 15, paid: true, payMethod: 'instapay' },
        null,
        false,
      ),
    ).toContain('15.00');
    const cod = T.dnTrackMoneyHTML(
      { total: 100, fee: 15, payMethod: 'cod' },
      null,
      false,
    );
    expect(cod).toContain('115.00');
    expect(cod).toContain('مش محتاج تدفع حاجة دلوقتي');
    // Display audit 2026-12-17: awaiting_payment_confirmation alone
    // (written at creation, no receipt yet) is NOT transferred —
    // only a sent receipt (pending) awaits the business confirmation.
    expect(
      T.dnTrackMoneyHTML(
        { total: 100, fee: 15, status: 'awaiting_payment_confirmation' },
        null,
        false,
      ),
    ).toContain('لسه ما اتدفعتش');
    expect(
      T.dnTrackMoneyHTML(
        {
          total: 100,
          fee: 15,
          status: 'awaiting_payment_confirmation',
          paymentStatus: 'receipt_submitted',
          receiptStatus: 'pending',
        },
        null,
        false,
      ),
    ).toContain('بانتظار تأكيد النشاط');
    expect(T.dnTrackMoneyHTML({ total: 100, fee: 15 }, null, false)).toContain(
      'لسه ما اتدفعتش',
    );
    expect(
      T.dnTrackMoneyHTML({ total: 100, fee: 15, payMethod: 'cod' }, null, true),
    ).not.toContain('رسوم توصيل 15');
  });

  it('freshness: timestamp + 120s honesty, stale labelled, never live', () => {
    const fresh = T.dnTrackFreshnessHTML();
    expect(fresh).toContain('آخر تحديث');
    expect(fresh).toContain('مش بث لحظي');
    expect(html).not.toContain('تتبع حي لحالة');
    expect(html).toContain('ageS > 150');
    expect(html).toContain('بيانات قديمة — آخر تحديث');
  });
});

describe('design216 EN residue', () => {
  const a = html.indexOf('var DICT = {');
  const b = html.indexOf("var lang = 'ar';", a);
  const i18n = vm.runInNewContext(
    `${html.slice(a, b)}\n({ translateString });`,
  ) as { translateString: (s: string) => string };

  it('panel/tracking labels translate fully', () => {
    for (const s of [
      'تتبع طلبي',
      'مدفوعاتي',
      'محفظتي',
      'عناويني',
      'سلاتي المحفوظة',
      'طلباتي — تتبع التوصيل',
      'تفاصيل التوصيل',
      'انتماء مسؤول التوصيل',
      'الخطوة الجاية: النشاط بيراجع طلبك ويأكده.',
      'حسابي — طلباتي وحجوزاتي ومدفوعاتي',
    ]) {
      expect(i18n.translateString(s)).not.toMatch(/[؀-ۿ]/);
    }
  });

  it('counted labels translate; user content patterns untouched', () => {
    expect(i18n.translateString('مدفوعاتي (3)')).toBe('My payments (3)');
    expect(i18n.translateString('عناويني (1)')).toBe('My addresses (1)');
    expect(i18n.translateString('الانضمام للمنصة (2 قيد المراجعة)')).toBe(
      'Join the platform (2 under review)',
    );
    expect(i18n.translateString('3 طلب')).toBe('3 orders');
    expect(i18n.translateString('1 حجز')).toBe('1 booking');
    expect(i18n.translateString('2 نشاط')).toBe('2 businesses');
    // a user/business name is not a UI head/noun pair — unchanged
    expect(i18n.translateString('منتجات طازة (3)')).toBe('منتجات طازة (3)');
    expect(i18n.translateString('مطعم الشيف')).toBe('مطعم الشيف');
  });

  it('escU expanded on tracking/panel/chat user content', () => {
    expect((html.match(/escU\(/g) || []).length).toBeGreaterThanOrEqual(40);
    for (const frag of [
      'escU(b?b.name:',
      'escU(o.items)',
      'escU(m.body)',
      'escU(e.provider)',
      'escU(S.account.name',
    ]) {
      expect(html).toContain(frag);
    }
  });

  it('language switch in place preserves scroll/modal/drafts', () => {
    const i = html.indexOf('function setLang(');
    const body = html.slice(i, i + 3500);
    expect(body).toContain('scrollSnap');
    expect(body).toContain(
      "'.overlay,.modal,.chat-msgs,.tabs,[data-preserve-scroll]'",
    );
    expect(body).toContain('focusSnap');
    expect(body).not.toContain('render()');
    expect(body).not.toContain('location.reload');
  });
});
