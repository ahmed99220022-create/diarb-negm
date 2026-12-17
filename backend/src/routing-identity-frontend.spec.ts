// All-screens ChatGPT REVISE (2026-12-16): screen identity/routing.
// Root causes pinned here: (1) tab bars wrapped into many rows and
// account/vendor preambles pushed the intended screen below the fold
// on mobile (CUS-078/087/088/091/093/096/097/099/100, employee
// sheets 18-20, doctor sheet 15); (2) employee landing overwrote an
// explicitly chosen tab; (3) owner wallet/subs had no direct route
// (panels 56/61 showed the dashboard); (4) transaction extras
// (homesvc/edu/gov/estate/cars) rendered after the listing grid;
// (5) no deep links for write-review/book/state screens; (6) identical
// validation toasts stacked and leaked across screens (mobiles).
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

describe('tab bars stay one scrollable row, active tab scrolled into view', () => {
  it('CSS nowrap + overflow-x', () => {
    expect(HTML).toContain(
      '.tabs{display:flex;gap:7px;flex-wrap:nowrap;overflow-x:auto',
    );
    expect(HTML).toContain('.tabs .tab-btn{flex:0 0 auto;white-space:nowrap}');
  });
  it('render sync scrolls active tab and clears stale toasts on screen change', () => {
    const wrap = slice('__dnScreenSyncWrapped', '</script>');
    expect(wrap).toContain("querySelector('.tabs .tab-btn.active')");
    expect(wrap).toContain('__dnLastScreenHash');
    expect(wrap).toContain("getAttribute('data-sticky')");
  });
});

describe('mine screens: intended content first, overview only on orders', () => {
  const head = slice('function mineHead(){', 'function renderFavoritesTab');
  it('title follows the tab', () => {
    expect(head).toContain("wallet:'محفظتي'");
    expect(head).toContain("addresses:'عناويني'");
    expect(head).toContain("favorites:'مفضلتي'");
  });
  it('sounds/notifications/account cards only on orders tab', () => {
    expect(head).toContain(
      "if(mineTab==='orders') h += '<div class=\"notice notice-gold\"",
    );
    expect(head).toContain("if(mineTab==='orders' && notifs.length)");
    expect(head).toContain("if(mineTab==='orders' && cu)");
    // T3 REVISE (15): sell/account extras moved after orders content
    // (mineHeadExtras, orders-gated) so screen identity comes first.
    expect(head).toContain("if(mineTab!=='orders') return '';");
    expect(head).toContain(
      "typeof sellRouteHTML === 'function' ? sellRouteHTML()",
    );
  });
  it('dedicated tabs exist: ads, tickets, newticket, refunds, wallettx', () => {
    expect(HTML).toContain(
      "['orders','favorites','reports','payments','refunds','tracking','wallet','wallettx'",
    );
    expect(HTML).toContain(
      "if(mineTab==='ads') return mineHead() + dnMyAdsTabHTML();",
    );
    expect(HTML).toContain(
      "if(mineTab==='tickets' || mineTab==='newticket') return mineHead() + dnTicketsTabHTML();",
    );
    expect(HTML).toContain('function dnMyAdsTabHTML(){');
    expect(HTML).toContain('function dnTicketsTabHTML(){');
    // tickets list first, newticket form first
    expect(HTML).toContain(
      "mineTab==='newticket') ? (form + list) : (list + form)",
    );
  });
});

describe('vendor/employee: explicit tab never overwritten, preamble compact', () => {
  it('employee landing defaults only from products', () => {
    expect(HTML).toContain("if(vendorTab === 'products'){");
  });
  it('big preamble cards gated to landing tabs', () => {
    expect(HTML).toContain(
      "vendorTab==='products') h += '<div class=\"notice notice-gold\">",
    );
    expect(HTML).toContain(
      "vendorTab==='orders') h += '<section class=\"card\"",
    );
  });
  it('vendor title names the tab (doctor sheet identity)', () => {
    expect(HTML).toContain("doctor:'مواعيدي وحجوزات المرضى'");
  });
});

describe('owner wallet/subs direct routes', () => {
  it('wallet is a real admin tab with picker entry and permission codes', () => {
    expect(HTML).toContain("['wallet','محفظة الاستردادات']");
    expect(HTML).toContain("else if(adminTab==='wallet')");
    expect(HTML).toContain('w4OwnerWalletHTML()');
    expect(HTML).toContain("wallet: ['wallet.view', 'subscriptions.manage']");
    expect(HTML).toContain("wallet:'wallet'");
  });
  it('aliases subscriptions/ownerwallet resolve', () => {
    const src = slice('function parseNavHash(h){', 'function dnScreenCid');
    interface NavCtx {
      console: Console;
      parseNavHash: (h: string) => Record<string, unknown>;
    }
    const ctx = vm.createContext({ console }) as unknown as NavCtx;
    // dnScreenTabs lives just above parseNavHash
    const tabs = slice('function dnScreenTabs(kind){', 'function pushNavState');
    vm.runInContext(tabs + src, ctx);
    expect(ctx.parseNavHash('#admin/subscriptions')).toMatchObject({
      panel: 'admin',
      tab: 'subs',
    });
    expect(ctx.parseNavHash('#admin/wallet')).toMatchObject({
      panel: 'admin',
      tab: 'wallet',
    });
    expect(ctx.parseNavHash('#admin/ownerwallet')).toMatchObject({
      panel: 'admin',
      tab: 'wallet',
    });
    expect(ctx.parseNavHash('#mine/tickets')).toMatchObject({
      page: 'mine',
      tab: 'tickets',
    });
    expect(ctx.parseNavHash('#mine/ads')).toMatchObject({
      page: 'mine',
      tab: 'ads',
    });
    expect(ctx.parseNavHash('#mine/refunds')).toMatchObject({
      page: 'mine',
      tab: 'refunds',
    });
    expect(ctx.parseNavHash('#review/b-food1')).toMatchObject({
      page: 'biz',
      biz: 'b-food1',
      focus: 'write-review',
    });
    expect(ctx.parseNavHash('#book/b-edu1')).toMatchObject({
      page: 'biz',
      biz: 'b-edu1',
      focus: 'book-service',
    });
    expect(ctx.parseNavHash('#state/success')).toMatchObject({
      page: 'state',
      state: 'success',
    });
    expect(ctx.parseNavHash('#state/empty')).toMatchObject({
      page: 'state',
      state: 'empty',
    });
  });
});

describe('transaction extras before listing grid; gov steps; anchors', () => {
  it('cat page puts transaction extras first', () => {
    // T1 REVISE: homesvc/transport landings are discovery-first; transaction extras first only where booking/contact is the entry.
    // R3-TXID (cus-067): gov joined extras-first — its request hero is the transaction, directory below.
    expect(HTML).toContain(
      "var extrasFirst = ['doctors','outings','edu','estate','cars','classified','gov'].indexOf(c.id) > -1",
    );
  });
  it('gov service steps + write-review/book anchors exist', () => {
    expect(HTML).toContain('id="gov-service"');
    expect(HTML).toContain('طلب خدمة حكومية — الخطوات');
    expect(HTML).toContain('id="write-review"');
    expect(HTML).toContain('id="book-service"');
  });
  it('state screens are genuine, success carries title/ref', () => {
    expect(HTML).toContain('function dnStatePageHTML(){');
    expect(HTML).toContain('function dnShowSuccess(title, ref){');
    expect(HTML).toContain("if(view.page==='state') return dnStatePageHTML();");
  });
});

describe('toast dedupe (mobiles validation banners)', () => {
  it('identical toast never stacks', () => {
    const t = slice('function toast(msg, err){', 'function toastSticky');
    expect(t).toContain("getAttribute('data-msg-key')");
    expect(t).toContain("setAttribute('data-toast-msg'");
  });
});
