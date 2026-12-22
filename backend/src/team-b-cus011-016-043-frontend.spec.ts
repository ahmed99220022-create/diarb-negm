// Team B retry (2026-12-17): CUS-011 offers, CUS-016 guest gate,
// CUS-043 estate inquiry. Root causes pinned here:
//  (1) CUS-011: there was no customer offers screen at all — offers
//      lived as a capped strip under the categories grid on home, so
//      the offers capture showed categories. Now #offers is its own
//      screen: every real discounted product (discount %, saved
//      amount, before/after, terms, period) + active coupons from
//      the public GET /coupons (code, discount, scope, terms,
//      expiresAt period). No categories grid renders there.
//  (2) CUS-016: the guest gate had no screen identity of its own
//      (goMine opened a register modal over whatever was behind it,
//      and #mine/orders was the nearest route). Now #guest-gate is
//      the gate screen, goMine routes guests to it, and the intended
//      action is stored as a LABEL ONLY — no callback exists, so
//      signing in can never auto-execute an order/booking/payment/
//      inquiry; dnGuestGateAfterSignIn only informs and clears.
//  (3) CUS-043: the estate transaction surface was the add-listing
//      form at the bottom of the category page; a listing had no
//      inquiry identity. Now #estate-inquiry/<id> is inquiry ONLY
//      (summary + message via the existing POST /ads/:id/reply +
//      direct-deal terms) with no add-listing fields, no platform
//      booking/payment, an inline guest gate that preserves the
//      draft without auto-sending, and an honest contact-only state
//      for listings with no server advertiser (no fake send).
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

type TeamBCtx = {
  [key: string]: unknown;
  window: TeamBCtx & { scrollTo: () => void };
  __dnOfferCoupons?: unknown;
  __dnGuestGateAction?: string;
  renderOffersPage: () => string;
  renderGuestGatePage: () => string;
  renderEstateInquiryPage: () => string;
  dnGuestGateAfterSignIn: () => boolean;
  dnEstateInquiryDraft: (id: string) => { msg: string };
};
// dnPickContent الفعلية من الصفحة (استخراج harness كان ناقصًا).
// dnLang تقرأ lang من document/localStorage فتُمرَّر لغة الاختبار.
function realDnPickContent(lang: 'ar' | 'en') {
  return vm.runInNewContext(
    slice('function dnLang(){', 'function dnAltAttrs') + '; dnPickContent',
    {
      window: {},
      document: { documentElement: { getAttribute: () => lang } },
      localStorage: { getItem: () => lang },
    },
  ) as (ar: string, en: string) => string;
}

function makeCtx(over: Record<string, unknown> = {}): TeamBCtx {
  const ctx = {
    console,
    S: {
      products: [
        {
          id: 'p1',
          biz: 'b1',
          name: 'Synthetic offer',
          price: 80,
          oldPrice: 100,
        },
        { id: 'p2', biz: 'b1', name: 'No discount', price: 50, oldPrice: 50 },
        {
          id: 'p3',
          biz: 'b2',
          name: 'Suspended biz offer',
          price: 10,
          oldPrice: 20,
        },
      ],
      subs: { b1: { status: 'paid' }, b2: { status: 'paid' } },
      listings: [
        {
          id: 'lst1',
          serverAdId: 'ad-1',
          kind: 'estate',
          type: 'شقة للبيع',
          title: 'Synthetic flat',
          price: 900000,
          size: 120,
          areaName: 'وسط البلد',
          desc: 'desc',
          features: 'feat',
          owner: 'Advertiser',
          mine: false,
        },
        {
          id: 'lst2',
          kind: 'estate',
          type: 'أرض للبيع',
          title: 'Local land',
          price: 100,
          areaName: 'x',
          desc: 'd',
          owner: 'Someone',
          mine: false,
        },
      ],
    },
    view: { page: 'offers' },
    dnPick: (ar: string, _en: string) => {
      void _en;
      return ar;
    },
    dnPickContent: realDnPickContent('ar'),
    esc: (v: string | number | null | undefined) => String(v == null ? '' : v),
    escU: (v: string | number | null | undefined) => String(v == null ? '' : v),
    escJs: (v: string | number | null | undefined) =>
      String(v == null ? '' : v),
    egp: (n: unknown) => Number(n) + ' ج.م',
    icon: () => '',
    prodVisible: () => true,
    qtyOut: () => false,
    bizOf: (id: string) =>
      id === 'b1'
        ? { id, name: 'Biz One', active: true }
        : { id, name: 'Biz Two', active: false },
    prodCard: (p: { name: string }) => '<article>' + p.name + '</article>',
    apiGet: () => Promise.resolve([]),
    apiPost: () => Promise.resolve({}),
    dnCatalogReady: () => true,
    dnCatalogStateHTML: (t: string) => '<div>' + t + '</div>',
    dnContentSpan: (ar: string) => ar,
    adPublicOwnerName: (n: string) => n,
    accountActive: () => false,
    toast: () => undefined,
    toastSticky: () => undefined,
    render: () => undefined,
    srvErrMsg: (_e: unknown, fb: string) => fb,
    closeModal: () => undefined,
    pushNavState: () => undefined,
    openLogin: () => undefined,
    openRegister: () => undefined,
    document: { getElementById: () => null },
    ...over,
  } as unknown as TeamBCtx;
  ctx.window = ctx as TeamBCtx & { scrollTo: () => void };
  ctx.window.scrollTo = () => undefined;
  vm.createContext(ctx);
  const block = slice(
    'function goOffers(){',
    '/* ================= «سلاتي المحفوظة»',
  );
  vm.runInContext(block, ctx);
  return ctx;
}

describe('CUS-011: #offers is a real offers screen, not categories', () => {
  it('routes parse with their own identity', () => {
    const tabs = slice('function dnScreenTabs(kind){', 'function pushNavState');
    const src = slice('function parseNavHash(h){', 'function dnScreenCid');
    const rawCtx = vm.createContext({ console });
    vm.runInContext(tabs + src, rawCtx);
    const ctx = rawCtx as unknown as {
      parseNavHash: (h: string) => Record<string, unknown>;
    };
    expect(ctx.parseNavHash('#offers')).toMatchObject({ page: 'offers' });
    expect(ctx.parseNavHash('#guest-gate')).toMatchObject({
      page: 'guest-gate',
    });
    expect(ctx.parseNavHash('#estate-inquiry/lst1')).toMatchObject({
      page: 'estate-inquiry',
      listing: 'lst1',
    });
    expect(HTML).toContain("if(view.page==='offers') return '#offers';");
    expect(HTML).toContain(
      "if(view.page==='offers') return renderOffersPage();",
    );
    expect(HTML).toContain('onclick="goOffers()"');
  });

  it('renders discounted products with discount/terms/period + active coupons, no categories', () => {
    const ctx = makeCtx();
    ctx.__dnOfferCoupons = {
      loading: false,
      at: Date.now(),
      error: null,
      data: [
        {
          code: 'SYN10',
          type: 'pct',
          value: 10,
          vendorId: null,
          description: 'Synthetic terms',
          expiresAt: '2027-01-31T00:00:00.000Z',
        },
      ],
    };
    const h = ctx.renderOffersPage();
    expect(h).toContain('العروض والخصومات الحقيقية');
    expect(h).toContain('Synthetic offer');
    expect(h).toContain('20%'); // 80 vs 100
    expect(h).toContain('بتوفّر 20 ج.م');
    expect(h).toContain('فترة العرض: ساري طول ما هو ظاهر هنا'); // no recorded product end date — said honestly
    expect(h).toContain('SYN10');
    expect(h).toContain('خصم <b>10%</b>');
    expect(h).toContain('2027-01-31'); // real coupon period
    expect(h).toContain('كوبون واحد في الطلب');
    expect(h).not.toContain('No discount');
    expect(h).not.toContain('Suspended biz offer');
    expect(h).not.toContain('cat-grid');
    expect(h).not.toContain('<h2>الأقسام</h2>');
  });

  it('empty offers/coupons are honest, never substituted with categories', () => {
    const ctx = makeCtx({ S: { products: [], subs: {}, listings: [] } });
    ctx.__dnOfferCoupons = {
      loading: false,
      at: Date.now(),
      error: null,
      data: [],
    };
    const h = ctx.renderOffersPage();
    expect(h).toContain('مفيش خصومات منتجات سارية دلوقتي');
    expect(h).toContain('مفيش كوبونات مفعّلة دلوقتي');
    expect(h).not.toContain('cat-grid');
  });
});

describe('CUS-016: guest gate screen, no auto-execute after sign-in', () => {
  it('goMine routes guests to the gate; guard keeps a label only', () => {
    expect(HTML).toContain("goGuestGate('طلباتي وحجوزاتي')");
    expect(HTML).toContain('window.__dnGuestGateAction = String(action');
    expect(HTML).toContain('تسجيل الدخول مش هينفّذ');
    // no stored callback anywhere in the gate mechanism
    const block = slice(
      'function goOffers(){',
      '/* ================= «سلاتي المحفوظة»',
    );
    expect(block).not.toMatch(/__dnGuestGateAction\s*\(/);
    expect(block).not.toContain('pendingAction');
  });

  it('gate page shows sign-in gate, not orders/bookings', () => {
    const ctx = makeCtx();
    ctx.__dnGuestGateAction = 'طلباتي وحجوزاتي';
    // dnGuestGateHTML lives outside the extracted block; pin its copy in source
    expect(HTML).toContain('data-screen="guest-gate"');
    expect(HTML).toContain('التصفح مفتوح للكل من غير حساب');
    expect(HTML).toContain('مش هينفّذ أي إجراء لوحده');
    const signed = makeCtx({ accountActive: () => true });
    const h = signed.renderGuestGatePage();
    expect(h).toContain('أنت مسجّل دخولك بالفعل');
    expect(h).toContain('مفيش إجراء اتنفّذ لوحده');
    expect(ctx.__dnGuestGateAction).toBe('طلباتي وحجوزاتي');
  });

  it('after sign-in: informs + clears the label, executes nothing', () => {
    const notices: string[] = [];
    const ctx = makeCtx({ toastSticky: (m: string) => notices.push(m) });
    ctx.__dnGuestGateAction = 'إتمام الطلب';
    expect(ctx.dnGuestGateAfterSignIn()).toBe(true);
    expect(ctx.__dnGuestGateAction).toBe('');
    expect(notices[0]).toContain('ما اتنفّذش لوحده');
    expect(ctx.dnGuestGateAfterSignIn()).toBe(false); // nothing left to run
    expect(HTML).toContain('dnGuestGateAfterSignIn()');
  });
});

describe('CUS-043: estate inquiry only, never the add-listing form', () => {
  it('listing card carries the inquiry entry; inquiry page has no listing-form fields', () => {
    expect(HTML).toContain('استفسر عن العقار');
    expect(HTML).toContain("goEstateInquiry(\\''+escJs(l.id)+'\\')");
    const ctx = makeCtx({
      accountActive: () => true,
      view: { page: 'estate-inquiry', listing: 'lst1' },
    });
    const h = ctx.renderEstateInquiryPage();
    expect(h).toContain('استفسار عن عقار');
    expect(h).toContain('Synthetic flat');
    expect(h).toContain('id="estate-inquiry-msg"');
    expect(h).toContain('ابعت الاستفسار للمعلن');
    expect(h).toContain('مفيش حجز ولا دفع ولا عمولة');
    expect(h).not.toContain('lst-title');
    expect(h).not.toContain('انشر إعلانك');
    expect(h).not.toContain('إرسال الإعلان للمراجعة');
    expect(h).not.toContain('lst-price');
  });

  it('guest sees inline gate, draft preserved, no send button / no auto-send', () => {
    const ctx = makeCtx({ view: { page: 'estate-inquiry', listing: 'lst1' } });
    ctx.dnEstateInquiryDraft('lst1').msg = 'هل لسه متاح؟';
    const h = ctx.renderEstateInquiryPage();
    expect(h).toContain('هل لسه متاح؟');
    expect(h).toContain('مش هيتبعت لوحده');
    expect(h).not.toContain('ابعت الاستفسار للمعلن</button>');
    expect(h).toContain('تسجيل الدخول');
  });

  it('listing without a server advertiser: honest contact-only, no fake send', () => {
    const ctx = makeCtx({
      accountActive: () => true,
      view: { page: 'estate-inquiry', listing: 'lst2' },
    });
    const h = ctx.renderEstateInquiryPage();
    expect(h).toContain('مش مربوط بمعلن');
    expect(h).toContain('إظهار رقم التواصل');
    expect(h).not.toContain('ابعت الاستفسار للمعلن</button>');
  });

  it('submit posts to the existing ad-reply endpoint and guards double-send', () => {
    const block = slice(
      'function submitEstateInquiry(listingId){',
      'function renderEstateInquiryPage(){',
    );
    expect(block).toContain("apiPost('/ads/' + l.serverAdId + '/reply'");
    expect(block).toContain('if(d.sending || d.sent) return;');
    expect(block).toContain('مش هيتبعت لوحده');
  });
});
