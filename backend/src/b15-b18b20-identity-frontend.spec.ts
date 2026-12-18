// Priority30 ChatGPT REVISE (2026-12-17): b15-doctor + b18/b19/b20
// employee orders/receipts/bookings.
// Root causes pinned here:
//  (1) w15OpenPanel('vendor') ignored any intended tab and always
//      reset vendorTab='products' — assistant/notification/deep-link
//      navigation to orders/receipts/bookings landed on product
//      management (b18-b20 all identical).
//  (2) An explicitly requested tab outside the employee's
//      permissions silently fell back to the first allowed tab
//      (products) instead of an honest no-permission screen naming
//      the requested tab.
//  (3) No receipts route/identity: #vendor/receipts was unknown
//      (null -> stayed on products) and a receipts-only employee
//      saw a "payments & settlements" title over receipt content.
//  (4) b15: no customer doctor route — #vendor/doctor is provider
//      management; the customer booking screen needed its own
//      #doctor/<id> identity accepting doctor id OR business id.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);
interface NavSandbox extends vm.Context {
  console: Console;
  parseNavHash?: (h: string) => unknown;
}

function parseNavHashFrom(tabs: string, src: string): (h: string) => unknown {
  const ctx: NavSandbox = { console };
  vm.createContext(ctx);
  vm.runInContext(tabs + src, ctx);
  if (!ctx.parseNavHash) throw new Error('parseNavHash not found');
  return ctx.parseNavHash;
}

function slice(from: string, to: string): string {
  const a = HTML.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = HTML.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return HTML.slice(a, b);
}

describe('b18-b20: intended vendor tab is honoured, never clobbered to products', () => {
  it('w15OpenPanel applies the vendor tab argument (receipts alias included)', () => {
    const fn = slice(
      'function w15OpenPanel(panel, tab){',
      'function w15SwitchVendorBiz',
    );
    expect(fn).toContain("var _vt = (tab === 'receipts') ? 'payments' : tab;");
    expect(fn).toContain("dnScreenTabs('vendor').indexOf(_vt) > -1");
    expect(fn).toContain(
      'vendorTab = _vt; window.__dnExplicitVendorTab = _vt;',
    );
    // default landing (no tab) still products
    expect(fn).toContain(
      "vendorTab = 'products'; window.__dnExplicitVendorTab = '';",
    );
  });
  it('assistant + notification destinations pass the tab, not pre-set it', () => {
    expect(HTML).toContain("w15OpenPanel(\\'vendor\\',\\'' + tab + '\\')");
    expect(HTML).not.toContain(
      "vendorTab=\\'' + tab + '\\';if(typeof w15OpenPanel",
    );
    expect(HTML).toContain("w15OpenPanel('vendor','orders')");
    expect(HTML).toContain("w15OpenPanel('vendor','bookings')");
    expect(HTML).toContain(
      "function vendorTabGo(tab){ routed(); w15OpenPanel('vendor', tab); render(); }",
    );
  });
  it('setRole guard admits team/scope employees to their business panel', () => {
    // w15OpenPanel accepted team membership but the setRole wrapper
    // rejected a pure team employee (no owned business), leaving him
    // on the home page whatever tab was intended.
    expect(HTML).toContain('var isTeam = false;');
    expect(HTML).toContain(
      '(S.meTeamMemberships && S.meTeamMemberships.length) || S.scopeVendorId',
    );
    expect(HTML).toContain('ownsBiz || isTeam');
  });
  it('deep links parse: orders/bookings/receipts keep their identity', () => {
    const tabs = slice('function dnScreenTabs(kind){', 'function pushNavState');
    const src = slice('function parseNavHash(h){', 'function dnScreenCid');
    const parseNavHash = parseNavHashFrom(tabs, src);
    expect(parseNavHash('#vendor/orders')).toMatchObject({
      panel: 'vendor',
      tab: 'orders',
    });
    expect(parseNavHash('#vendor/bookings')).toMatchObject({
      panel: 'vendor',
      tab: 'bookings',
    });
    expect(parseNavHash('#vendor/receipts')).toMatchObject({
      panel: 'vendor',
      tab: 'payments',
    });
    expect(parseNavHash('#vendor/receipts/b-food1')).toMatchObject({
      panel: 'vendor',
      tab: 'payments',
      biz: 'b-food1',
    });
    expect(parseNavHash('#vendor/doctor')).toMatchObject({
      panel: 'vendor',
      tab: 'doctor',
    });
  });
});

describe('b18-b20: forbidden explicit tab = honest no-permission screen', () => {
  it('normalization keeps forbidden explicit tab instead of substituting products', () => {
    const rv = slice('function renderVendor(){', 'function vendorProducts');
    expect(rv).toContain("var _vtForbidden = '';");
    expect(rv).toContain('window.__dnExplicitVendorTab === vendorTab');
    expect(rv).toContain(
      'if(_vtForbidden) h += \'<div class="empty" role="status">',
    );
    expect(rv).toContain('ماعندكش صلاحية «');
    // real content functions stay permission-gated with their own empty states
    expect(HTML).toContain(
      "if(!teamCan('viewOrders')) return '<div class=\"empty\">ماعندكش صلاحية عرض الطلبات",
    );
    expect(HTML).toContain(
      "if(!teamCan('viewBookings')) return '<div class=\"empty\">ماعندكش صلاحية عرض حجوزات",
    );
    expect(HTML).toContain(
      "if(!teamCan('viewPayments') && !teamCan('confirmReceipts')",
    );
  });
  it('receipts-only employee: receipts title + tab label, EN dictionary present', () => {
    expect(HTML).toContain('_empReceiptsOnly = _isEmpPanel');
    expect(HTML).toContain(
      "teamCan('confirmReceipts') && !teamCan('viewPayments')",
    );
    expect(HTML).toContain("_vtTitle = 'إيصالات بانتظار تأكيدي'");
    expect(HTML).toContain(
      "'إيصالات بانتظار تأكيدي':'Receipts awaiting my confirmation'",
    );
  });
});

describe('b15: customer doctor screen has its own identity', () => {
  it('#doctor/<id> parses to the customer doctors category, not the vendor panel', () => {
    const tabs = slice('function dnScreenTabs(kind){', 'function pushNavState');
    const src = slice('function parseNavHash(h){', 'function dnScreenCid');
    const parseNavHash = parseNavHashFrom(tabs, src);
    expect(parseNavHash('#doctor/doc-1')).toMatchObject({
      page: 'cat',
      cat: 'doctors',
      doctor: 'doc-1',
    });
    expect(parseNavHash('#doctor/b-doc1')).toMatchObject({
      page: 'cat',
      cat: 'doctors',
      doctor: 'b-doc1',
    });
  });
  it('doctor cards carry doctor-id and biz-id anchors; hash round-trips', () => {
    expect(HTML).toContain(
      'id="doctor-card-\'+esc(d.id)+\'" data-doctor-biz="\'',
    );
    expect(HTML).toContain(
      "return '#doctor/' + encodeURIComponent(view.doctor);",
    );
    // #book/<doctors-biz> resolves to the customer doctor screen
    expect(HTML).toContain("_bbk.cat === 'doctors'");
    expect(HTML).toContain("doctor:v.biz, focus:'doctor-card'");
    // provider management keeps its own distinct title
    expect(HTML).toContain("doctor:'مواعيدي وحجوزات المرضى'");
  });
});
