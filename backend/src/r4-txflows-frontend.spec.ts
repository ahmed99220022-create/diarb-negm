// R4-TX (2026-12-17): cus-043/046/052/076 transaction journey visible.
// Root causes pinned here:
//  (1) cus-046/052/076: #product/<id> rendered details + price +
//      «view all products» only — contact (cars), enrol (education)
//      and slot booking (outings) lived on the category/business
//      pages, so the product capture showed no transaction. The
//      transaction panel now renders FIRST on the product page per
//      section rules, reusing existing flows; cars sale/workshop
//      stays contact-only with NO in-app payment CTA, rental books
//      by the day, education enrols with day/time, outings embeds
//      the venue slot grid. Cart button hidden for non-orderable.
//  (2) cus-043: server ads merged into S.listings only when the
//      estate category page rendered, so a direct
//      #estate-inquiry/<serverAdId> deep link showed «مش متاح» for a
//      live approved listing. dnEstateListing now merges + falls
//      back to active ads, and the inquiry form renders before the
//      long description/terms.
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

type TxCtx = {
  S: {
    listings: unknown[];
    adCampaigns: Record<string, unknown>[];
    outings: Record<string, unknown>;
    products: unknown[];
  };
  BK: {
    biz: string | null;
    date: string | null;
    start: string | null;
    hours: number;
  };
  dnProductTxHTML: (p: unknown, b: unknown) => string;
  dnEstateListing: (id: string) => { serverAdId: string } | null;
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

function makeCtx(over: Record<string, unknown> = {}): TxCtx {
  const ctx: Record<string, unknown> = {
    console,
    S: { listings: [], adCampaigns: [], outings: {}, products: [] },
    BK: { biz: null, date: null, start: null, hours: 1 },
    NO_PAY_CATS: ['estate', 'jobs', 'gov', 'classified', 'news', 'cars'],
    dnPick: (ar: string) => ar,
    dnPickContent: realDnPickContent('ar'),
    esc: (v: string | number | null | undefined) => String(v ?? ''),
    escU: (v: string | number | null | undefined) => String(v ?? ''),
    escJs: (v: string | number | null | undefined) => String(v ?? ''),
    egp: (v: string | number | null | undefined) => String(v) + ' ج.م',
    icon: () => '',
    dateISO: (n: number) => '2026-12-' + (17 + n),
    fmtHour: (h: number) => h + ':00',
    prodOf: () => null,
    bizOf: () => null,
    dnIsOwnBiz: () => false,
    carsKindOf: (b: { carsKind?: string }) => b.carsKind || 'used',
    carsRentalResources: () => [],
    bookingHTML: (b: { id: string }) =>
      '<div id="slot-grid">' + b.id + '</div>',
    dnTxHeroHTML: (
      key: string,
      title: string,
      _s: unknown,
      _i: unknown,
      body: string,
    ) =>
      '<section data-tx-hero="' +
      key +
      '"><h2>' +
      title +
      '</h2>' +
      body +
      '</section>',
    w6AdToListing: (a: { id: string; cat?: string; title?: string }) => ({
      id: 'srvad-' + a.id,
      serverAdId: a.id,
      kind: a.cat || 'estate',
      title: a.title,
    }),
    ...over,
  };
  vm.createContext(ctx);
  vm.runInContext(
    slice(
      'function dnEstateListing(id){',
      'function dnEstateInquiryDraft(id){',
    ) + slice('function dnProdEduBook(pid){', 'function renderProductPage(){'),
    ctx,
  );
  return ctx as unknown as TxCtx;
}

const prod = { id: 'p1', biz: 'b1', name: 'Synthetic', price: 100 };

describe('R4-TX product-page transaction panel', () => {
  it('cus-046 cars sale/workshop: contact first, no in-app payment CTA', () => {
    const ctx = makeCtx();
    const h = ctx.dnProductTxHTML(prod, {
      id: 'b1',
      cat: 'cars',
      carsKind: 'workshop',
      name: 'Workshop',
      active: true,
    });
    expect(h).toContain('data-tx-hero="cars-product"');
    expect(h).toContain("trackContact('biz','b1')");
    expect(h).toContain('بلا دفع جوه التطبيق');
    expect(h).not.toContain('dnProdRentalBook');
    expect(h).not.toContain('w8OpenServiceBooking');
    expect(h).not.toContain('openCart');
  });

  it('cus-046 cars rental: pickup day/time + daily booking CTA', () => {
    const ctx = makeCtx({
      carsRentalResources: () => [
        { id: 'r1', vendorId: 'b1', nameAr: 'Car', pricePerUnit: 800 },
      ],
    });
    const h = ctx.dnProductTxHTML(prod, {
      id: 'b1',
      cat: 'cars',
      carsKind: 'rental',
      name: 'Rental',
      active: true,
    });
    expect(h).toContain('id="prod-rent-car"');
    expect(h).toContain('id="prod-rent-date"');
    expect(h).toContain('id="prod-rent-time"');
    expect(h).toContain('dnProdRentalBook()');
  });

  it('cus-052 education: lesson day/time + enrol CTA on the product', () => {
    const ctx = makeCtx();
    const h = ctx.dnProductTxHTML(prod, {
      id: 'b1',
      cat: 'edu',
      name: 'Centre',
      active: true,
    });
    expect(h).toContain('data-tx-hero="education-product"');
    expect(h).toContain('id="prod-edu-date"');
    expect(h).toContain('id="prod-edu-time"');
    expect(h).toContain("dnProdEduBook('p1')");
  });

  it('cus-076 outings: venue slot grid embedded, BK preset to venue', () => {
    const ctx = makeCtx();
    ctx.S.outings = {
      b1: {
        dayPrice: 120,
        nightPrice: 180,
        nightFrom: 18,
        openHour: 10,
        closeHour: 23,
        disabledSlots: [],
      },
    };
    const h = ctx.dnProductTxHTML(prod, {
      id: 'b1',
      cat: 'outings',
      name: 'Venue',
      active: true,
    });
    expect(h).toContain('data-tx-hero="outings-product"');
    expect(h).toContain('id="bkZone"');
    expect(h).toContain('id="slot-grid"');
    expect(ctx.BK.biz).toBe('b1');
  });

  it('cus-076 outings without hourly resource: honest contact panel', () => {
    const ctx = makeCtx();
    const h = ctx.dnProductTxHTML(prod, {
      id: 'b1',
      cat: 'outings',
      name: 'Venue',
      active: true,
    });
    expect(h).toContain("trackContact('biz','b1')");
    expect(h).not.toContain('id="bkZone"');
  });

  it('own/inactive/closed business gets no transaction panel', () => {
    const ctx = makeCtx();
    expect(
      ctx.dnProductTxHTML(prod, {
        id: 'b1',
        cat: 'edu',
        name: 'C',
        active: false,
      }),
    ).toBe('');
    expect(
      ctx.dnProductTxHTML(prod, {
        id: 'b1',
        cat: 'edu',
        name: 'C',
        active: true,
        closedStatus: { closed: true },
      }),
    ).toBe('');
  });

  it('renderProductPage: tx panel before detail card, cart only when orderable', () => {
    const page = slice(
      'function renderProductPage(){',
      'function renderBizPage(){',
    );
    expect(page.indexOf('dnProductTxHTML(p, b)')).toBeGreaterThan(-1);
    expect(page.indexOf('dnProductTxHTML(p, b)')).toBeLessThan(
      page.indexOf('prodCard(p, true)'),
    );
    expect(page).toContain(
      '_orderable ? \'<button class="btn btn-ghost" onclick="openCart()">',
    );
  });
});

describe('R4-TX cus-043 estate inquiry deep link', () => {
  it('finds a live server listing even when category page never rendered', () => {
    let merged = false;
    const ctx = makeCtx({
      w6MergeServerListings: () => {
        merged = true;
      },
    });
    ctx.S.adCampaigns = [
      {
        id: 'ad-9',
        cat: 'estate',
        kind: 'listing',
        status: 'active',
        title: 'Flat',
      },
    ];
    const l = ctx.dnEstateListing('ad-9');
    expect(merged).toBe(true);
    expect(l).toBeTruthy();
    expect(l?.serverAdId).toBe('ad-9');
  });

  it('does not resurrect inactive or non-estate ads', () => {
    const ctx = makeCtx({ w6MergeServerListings: () => {} });
    ctx.S.adCampaigns = [
      {
        id: 'ad-x',
        cat: 'estate',
        kind: 'listing',
        status: 'pending',
        title: 'P',
      },
      {
        id: 'ad-y',
        cat: 'classified',
        kind: 'listing',
        status: 'active',
        title: 'C',
      },
    ];
    expect(ctx.dnEstateListing('ad-x')).toBeNull();
    expect(ctx.dnEstateListing('ad-y')).toBeNull();
  });

  it('inquiry form renders before long details/terms, inquiry-only', () => {
    const page = slice(
      'function renderEstateInquiryPage(){',
      '/* ================= «سلاتي المحفوظة»',
    );
    expect(page.indexOf('id="estate-inquiry-msg"')).toBeGreaterThan(-1);
    // form is appended to h; details appended after the form section
    expect(page).toContain("return h + '</section>' + details;");
    expect(page).not.toContain('lst-title');
    expect(page).not.toContain('submitListing');
  });
});
