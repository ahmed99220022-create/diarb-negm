// EASE/UI/UX gap audit (2026-12-15, local synthetic): product detail
// screen + #product/<id> deep-link/refresh, false-empty guards on
// biz/cat/product while the catalog loads, persistent offline banner,
// 44px min-width for icon-only buttons. Static + vm nav round-trip.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

type NavSandbox = {
  console: Console;
  role: string;
  view: {
    page: string;
    prod: string | null;
    cat: string | null;
    biz: string | null;
    q: string;
  };
  vendorTab: string;
  adminTab: string;
  mineTab: string;
  VENDOR_BIZ: string;
  VENDOR_AS_CUSTOMER: boolean;
  COURIER_AS_CUSTOMER: boolean;
  actingAs: null;
  S: {
    isOwner: boolean;
    currentCustomerId: string;
    account: { customerId: string };
    meTeamMemberships: unknown[];
  };
  location: { hash: string };
  history: { replaceState: () => void; pushState: () => void };
  sessionStorage: {
    getItem: () => string | null;
    setItem: () => void;
    removeItem: () => void;
  };
  render: () => void;
  window: {
    addEventListener: () => void;
    scrollTo: () => void;
    __dnEntered: boolean;
    __sessionRestoreDone: boolean;
  };
};

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

describe('product detail + deep-link', () => {
  it('navHash/parseNavHash round-trip #product/<id>', () => {
    const src = slice(
      'function navHash(){',
      "window.addEventListener('popstate'",
    );
    const sandbox: NavSandbox = {
      console,
      role: 'customer',
      view: { page: 'product', prod: 'p 1', cat: null, biz: null, q: '' },
      vendorTab: 'products',
      adminTab: 'dash',
      mineTab: 'orders',
      VENDOR_BIZ: '',
      VENDOR_AS_CUSTOMER: false,
      COURIER_AS_CUSTOMER: false,
      actingAs: null,
      S: {
        isOwner: false,
        currentCustomerId: '',
        account: { customerId: '' },
        meTeamMemberships: [],
      },
      location: { hash: '' },
      history: { replaceState: () => {}, pushState: () => {} },
      sessionStorage: {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
      },
      render: () => {},
      window: {
        addEventListener: () => {},
        scrollTo: () => {},
        __dnEntered: true,
        __sessionRestoreDone: true,
      },
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(src, ctx);
    expect(vm.runInContext('navHash()', ctx)).toBe('#product/p%201');
    expect(
      vm.runInContext(`parseNavHash('#product/p%201')`, ctx),
    ).toMatchObject({ page: 'product', prod: 'p 1' });
    // applyNavHash keeps prod in view (refresh stays on the product)
    sandbox.location.hash = '#product/p9';
    expect(vm.runInContext('applyNavHash(true)', ctx)).toBe(true);
    expect(sandbox.view).toMatchObject({ page: 'product', prod: 'p9' });
  });

  it('card image + name open detail; detail reuses prodCard actions (guest cart gate unchanged)', () => {
    expect(HTML).toContain('aria-label="عرض تفاصيل: ');
    expect(HTML).toContain("onclick=\"goProduct(\\''+escJs(p.id)+'\\')\"");
    const detail = slice(
      'function renderProductPage(){',
      'function renderBizPage(){',
    );
    expect(detail).toContain('prodCard(p, true)');
    expect(detail).toContain('dnCopyProductLink');
    expect(detail).not.toContain('openRegister');
    expect(HTML).toContain(
      "if(view.page==='product') return (typeof renderProductPage==='function'",
    );
    // catalog must load on the product screen or a deep link spins forever
    expect(HTML).toContain("['home','cat','biz','product','search','map']");
  });

  it('detail/biz/cat show loading or error-retry, never false-empty/dead-end', () => {
    const detail = slice(
      'function renderProductPage(){',
      'function renderBizPage(){',
    );
    expect(detail).toContain('dnCatalogStateHTML');
    expect(detail).toContain('المنتج ده مش متاح دلوقتي');
    expect(HTML).toContain('if(!b){ if(!dnCatalogReady())');
    expect(HTML).toContain('if(!c){ if(!dnCatalogReady())');
    expect(HTML).toContain('if(!prods.length && !dnCatalogReady())');
  });
});

describe('offline + touch targets', () => {
  it('persistent offline banner, hidden on reconnect', () => {
    expect(HTML).toContain("b.id = 'dnOfflineBanner'");
    expect(HTML).toContain('dnOfflineBanner(true)');
    expect(HTML).toContain('dnOfflineBanner(false)');
    expect(HTML).toContain('navigator.onLine === false');
  });
  it('every button is at least 44px wide and tall', () => {
    expect(HTML).toContain('button{min-width:2.75rem}');
    expect(HTML).toMatch(
      /button,\[role="button"\][^{]*\{min-height:2\.75rem\}/,
    );
  });
  it('new strings have EN dict entries (no new residue)', () => {
    expect(HTML).toContain("'تفاصيل المنتج':'Product details'");
    expect(HTML).toContain("'نسخ رابط المنتج':'Copy product link'");
  });
});
