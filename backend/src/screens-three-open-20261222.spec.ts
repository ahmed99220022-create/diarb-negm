// Screens three-open (2026-12-22): EN sections stuck on Loading with
// Arabic names, guest add-to-cart never rendered, vendor employee
// landing on the customer interface after reload. News stays hidden
// and unrendered. Synthetic extraction tests only — no live browser.
import * as fs from 'fs';
import * as path from 'path';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function seg(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

type G = Record<string, unknown>;
const g = globalThis as unknown as G;

function installBase(): void {
  g.window = g;
  g.esc = (s: unknown) =>
    (typeof s === 'string' ||
    typeof s === 'number' ||
    typeof s === 'boolean' ||
    typeof s === 'bigint'
      ? String(s)
      : '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/"/g, '&quot;');
  g.escU = (s: unknown) =>
    `<bdi data-no-i18n>${(g.esc as (x: unknown) => string)(s)}</bdi>`;
  g.escJs = (s: unknown) =>
    typeof s === 'string' ||
    typeof s === 'number' ||
    typeof s === 'boolean' ||
    typeof s === 'bigint'
      ? String(s)
      : '';
  g.dnLang = () => 'en';
  g.icon = () => '<svg></svg>';
  g.safeColor = (c: string) => c || '#000000';
  g.safeHref = (u: string) => u;
  g.dnAltAttrs = () => 'alt=""';
  g.egp = (n: number) => `${n} EGP`;
  // Real dnContentSpan + dnCatName from the shipped file.
  (0, eval)(seg('function dnContentSpan(', '\n\n/* ===== Team C'));
  (0, eval)(seg('function dnCatName(', '\nfunction bizOf('));
}

describe('EN sections: English names, catalog load triggered', () => {
  beforeEach(installBase);

  it('dnCatName renders nameEn in EN, never data-no-i18n Arabic', () => {
    const dnCatName = g.dnCatName as (c: unknown) => string;
    const html = dnCatName({
      name: 'الملاعب والرياضة',
      nameAr: 'الملاعب والرياضة',
      nameEn: 'Sports & pitches',
    });
    expect(html).toContain('Sports &amp; pitches');
    expect(html).not.toContain('>الملاعب والرياضة<');
    // No nameEn: plain esc() so the DICT walker can translate it.
    expect(dnCatName({ name: 'الصيدليات' })).toBe('الصيدليات');
  });

  it('renderCatPage triggers dnLoadCatalog and renders EN hero', () => {
    let loads = 0;
    let ready = false;
    g.S = { settings: { newsVisible: false }, businesses: [], favVendors: [] };
    g.view = { page: 'cat', cat: 'sports' };
    g.catOf = () => ({
      id: 'sports',
      name: 'الملاعب والرياضة',
      nameAr: 'الملاعب والرياضة',
      nameEn: 'Sports & pitches',
      icon: 'ball',
      color: '#0f766e',
      enabled: true,
    });
    g.dnCatalogReady = () => ready;
    g.dnLoadCatalog = () => {
      loads++;
      return Promise.resolve(true);
    };
    g.dnCatalogStateHTML = (t: string) => `<div>LOADING:${t}</div>`;
    g.w46OwnerPreview = () => false;
    g.catExtraHTML = () => '';
    g.adsCatHTML = () => '';
    g.nearSortControlHTML = () => '';
    g.isBizOpenNow = () => true;
    g.NEAR_SORT = { mode: 'default' };
    g.catOpenNowOnly = false;
    (0, eval)(seg('function renderCatPage(){', '\n/* ---------- التسجيل'));
    const renderCatPage = g.renderCatPage as () => string;
    const first = renderCatPage();
    expect(loads).toBe(1);
    expect(first).toContain('Sports &amp; pitches');
    expect(first).not.toContain('>الملاعب والرياضة<');
    ready = true;
    const second = renderCatPage();
    expect(second).not.toContain('LOADING:');
    expect(second).toContain('Sports &amp; pitches');
  });

  it('hidden News deep link renders no name and no loading', () => {
    let loads = 0;
    g.S = { settings: { newsVisible: false }, businesses: [], favVendors: [] };
    g.view = { page: 'cat', cat: 'news' };
    g.catOf = () => null;
    g.dnCatalogReady = () => false;
    g.dnLoadCatalog = () => {
      loads++;
      return Promise.resolve(true);
    };
    g.dnCatalogStateHTML = (t: string) => `<div>LOADING:${t}</div>`;
    (0, eval)(seg('function renderCatPage(){', '\n/* ---------- التسجيل'));
    const html = (g.renderCatPage as () => string)();
    expect(html).not.toContain('الأخبار');
    expect(html).not.toContain('LOADING:');
    expect(loads).toBe(0);
  });
});

describe('guest add-to-cart: per-business products fetch', () => {
  beforeEach(installBase);

  it('biz page fetches its products, then re-renders with the button', async () => {
    const biz = {
      id: 'biz-chef',
      cat: 'food',
      name: 'مطعم الشيف — ديرب نجم',
      nameAr: 'مطعم الشيف — ديرب نجم',
      nameEn: 'Chef Restaurant',
      area: 'وسط البلد',
      hours: '',
      desc: '',
      active: true,
      ownerId: 'owner-1',
      img: '',
      phone: '',
    };
    let renders = 0;
    g.S = {
      settings: { newsVisible: false, tableDeposit: 50 },
      businesses: [biz],
      products: [] as unknown[],
      fields: {},
      outings: {},
      favVendors: [],
      account: { customerId: '' },
    };
    g.view = { page: 'biz', biz: biz.id, cat: 'food' };
    g.window = g;
    delete (g).__dnBp;
    delete (g).__dnProductsFailed;
    delete (g).__dnProductsPending;
    g.bizOf = () => biz;
    g.catOf = () => ({
      id: 'food',
      name: 'المطاعم والكافيهات',
      nameAr: 'المطاعم والكافيهات',
      nameEn: 'Restaurants & cafés',
      icon: 'food',
      color: '#c65d4e',
      enabled: true,
    });
    g.w4IsOwner = () => false;
    g.dnCatalogReady = () => true;
    g.dnLoadCatalog = () => Promise.resolve(true);
    g.prodVisible = () => true;
    g.dnSelfOrderBlockedHTML = () => '';
    g.trustBadgeRowHTML = () => '';
    g.w8RatingStarsHTML = () => '';
    g.bizDistanceLabelHTML = () => '';
    g.locationLinkHTML = () => '';
    g.accountActive = () => false;
    g.bizExtraHTML = () => '';
    g.tryAlsoRowHTML = () => '';
    g.dnCatalogStateHTML = (t: string) => `<div>LOADING:${t}</div>`;
    g.dnCatalogErrorHTML = () => '<div>ERROR-RETRY</div>';
    g.prodCard = () =>
      '<button onclick="w8AddToCart(\'p1\', this)">أضف للسلة</button>';
    g.render = () => {
      renders++;
    };
    g.refreshServerProducts = (vendorId: string) => {
      expect(vendorId).toBe(biz.id);
      (g.S as { products: unknown[] }).products.push({
        id: 'p1',
        biz: biz.id,
        active: true,
      });
      return Promise.resolve([]);
    };
    (0, eval)(seg('function renderBizPage(){', '\n/* ---------- F32'));
    const renderBizPage = g.renderBizPage as () => string;
    const first = renderBizPage();
    expect(first).toContain('LOADING:');
    expect(first).not.toContain('لا توجد منتجات معتمدة');
    await Promise.resolve();
    await Promise.resolve();
    expect(renders).toBeGreaterThan(0);
    const second = renderBizPage();
    expect(second).toContain('أضف للسلة');
    expect(second).toContain('Restaurants &amp; cafés');
  });

  it('prodCard keeps the real w8AddToCart button for orderable cats', () => {
    const s = seg(
      'function prodCard(p, showBiz){',
      '\n/* ---------- «جرّب كمان»',
    );
    expect(s).toContain("w8AddToCart(\\''+escJs(p.id)+'\\', this)");
    expect(s).toContain('أضف للسلة');
    expect(HTML).toContain(
      "var ORDERABLE_CATS = ['food','fashion','mobiles','pharmacy','grocery','shops'];",
    );
  });

  it('catalog retry refetches after a products failure', () => {
    expect(HTML).toContain(
      'if(__dnCatalogLoaded && !window.__dnProductsFailed) return Promise.resolve(true);',
    );
  });
});

describe('vendor employee after reload: scoped activity mirrored', () => {
  beforeEach(installBase);

  it('refreshServerJoinRequests fetches scopeVendorId by id and re-renders vendor panel', async () => {
    const upserted: string[] = [];
    let renders = 0;
    g.S = {
      account: { customerId: 'staff-1' },
      scopeVendorId: 'biz-chef',
      meTeamMemberships: [],
      businesses: [] as unknown[],
    };
    g.role = 'vendor';
    g.bizOf = (id: string) =>
      (g.S as { businesses: { id: string }[] }).businesses.find(
        (b) => b.id === id,
      ) || null;
    g.w9IsDeleted = () => false;
    g.upsertBizFromServer = (v: { id: string }) => {
      upserted.push(v.id);
      (g.S as { businesses: unknown[] }).businesses.push(v);
    };
    g.render = () => {
      renders++;
    };
    g.apiGet = (url: string) => {
      expect(url).toBe('/vendors/biz-chef');
      return Promise.resolve({ id: 'biz-chef', nameAr: 'مطعم الشيف' });
    };
    g.dnGetDeduped = () => Promise.resolve([]);
    g.w4IsOwner = () => false;
    g.mergeServerJoinRequests = () => undefined;
    g.syncMyVendorState = () => undefined;
    g.refreshMyVendorProducts = () => Promise.resolve([]);
    g.dnCatchLog = () => undefined;
    (0, eval)(
      seg(
        'function refreshServerJoinRequests(rerender, force){',
        '\n/* مزامنة حالة نشاط',
      ),
    );
    await (
      g.refreshServerJoinRequests as (
        a: boolean,
        b: boolean,
      ) => Promise<unknown>
    )(false, false);
    await Promise.resolve();
    expect(upserted).toEqual(['biz-chef']);
    expect(renders).toBeGreaterThan(0);
  });

  it('w15OpenPanel guard and navHash both accept scopeVendorId', () => {
    expect(HTML).toContain(
      '((S.meTeamMemberships && S.meTeamMemberships.length) || S.scopeVendorId)',
    );
    expect(HTML).toContain('(S && S.scopeVendorId === _bb.id)');
  });
});
