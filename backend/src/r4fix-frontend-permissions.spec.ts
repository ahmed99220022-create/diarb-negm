// R4-D453 (P2) — مطابقة صلاحيات الواجهة مع الـAPI (F-01..F-11 + P-01..P-03).
// فحص ثابت + سلوك مستخرج من frontend/index.html الفعلي، بلا DB/HTTP.
// القاعدة: ما لا صلاحية له يُخفى تمامًا، وحامل الكود الحقيقي يرى ويعمل.
import * as fs from 'fs';
import * as path from 'path';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8');

function extract(re: RegExp): string {
  const m = html.match(re);
  if (!m) throw new Error(`pattern not found: ${re}`);
  return m[0];
}
function fnBody(name: string): string {
  return extract(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
}

// ---------- بيئة hasCode/serverCan المستخرجة ----------
function makeHasCode(env: any): (code: string) => boolean {
  return new Function('S', 'actingAs', 'EMP_SESSION', 'actingRole',
    `${fnBody('hasCode')}; return hasCode;`)(
    env.S, env.actingAs ?? null, !!env.EMP_SESSION,
    () => env.role ?? null);
}
const owner = { S: { isOwner: true, serverPerms: [] } };
const restored = (perms: string[]) => ({
  S: { isOwner: false, meEmployee: { id: 'e1' }, serverPerms: perms },
});
const directEmp = (perms: string[]) => ({
  S: { isOwner: false, meEmployee: { id: 'e1' }, serverPerms: perms },
  actingAs: 'e1', EMP_SESSION: true,
});
const localImp = (permsMap: any) => ({
  S: { isOwner: true, serverPerms: [] }, actingAs: 'e1',
  role: { perms: permsMap },
});

describe('R4-D453 أساس — hasCode حرفي بمصادر الجلسة كلها', () => {
  it('المالك الحقيقي كل شيء، والعميل لا شيء', () => {
    expect(makeHasCode(owner)('orders.cancel')).toBe(true);
    expect(makeHasCode({ S: { isOwner: false, serverPerms: ['orders.cancel'] } })
      ('orders.cancel')).toBe(false); // بلا علامة موظف لا يرث كود قاعدة
  });
  it('F-03: جلسة موظف مستعادة بلا actingAs تُقاس بـserverPerms', () => {
    expect(makeHasCode(restored([]))('admin.reports')).toBe(false);
    expect(makeHasCode(restored(['admin.reports']))('admin.reports')).toBe(true);
    expect(fnBody('w18HasReportsPerm')).toContain("hasCode('admin.reports')");
    expect(fnBody('w18HasReportsPerm')).not.toContain('return true');
  });
  it('F-06: manage وحده لا يعني view ولا أي فعل آخر', () => {
    const h = makeHasCode(directEmp(['budget.manage']));
    expect(h('budget.manage')).toBe(true);
    expect(h('budget.view')).toBe(false);
    const sc: any = new Function('S', 'SRV_DOM', 'SRV_ACT',
      `${fnBody('serverCan')}; return serverCan;`)(
      { serverPerms: ['budget.manage'] }, {}, { r: ['view'], m: ['manage'] });
    expect(sc('budget', 'r')).toBe(false);
    expect(sc('budget', 'm')).toBe(true);
    expect(fnBody('serverCan')).not.toContain("'.manage') > -1) return true");
  });
  it('تقمّص محلي: خانة w لا تمنح cancel/update_status، وصف الكود الكامل يحكم', () => {
    const h = makeHasCode(localImp({ orders: { r: 1, w: 1 } }));
    expect(h('orders.view')).toBe(true);
    expect(h('orders.cancel')).toBe(false);
    expect(h('orders.update_status')).toBe(false);
    const h2 = makeHasCode(localImp({ 'orders.cancel': { r: 1 }, orders: { r: 1 } }));
    expect(h2('orders.cancel')).toBe(true);
    const h3 = makeHasCode(localImp({ merchants: { a: 1 }, cats: { m: 1 }, subs: { m: 1 } }));
    expect(h3('vendors.approve')).toBe(true);
    expect(h3('categories.manage')).toBe(true);
    expect(h3('subscriptions.manage')).toBe(true);
  });
  it('P-03: PERM_ACT فيه m وmanage', () => {
    expect(extract(/var PERM_ACT = \{[^}]*\};/)).toContain("m:'m'");
    expect(extract(/var PERM_ACT = \{[^}]*\};/)).toContain("manage:'m'");
  });
});

// ---------- ظهور تبويبات الإدارة ----------
function makeTabVisible(codes: string[]): (tab: string) => boolean {
  const hasCode = (c: string) => codes.indexOf(c) > -1;
  const canNow = () => false;
  const domains: any = new Function(
    `${extract(/var ADMIN_TAB_DOMAINS = \{[^\n]*\};/)}; return ADMIN_TAB_DOMAINS;`)();
  return new Function('canNow', 'ADMIN_TAB_DOMAINS', 'actingAs', 'EMP_SESSION', 'S',
    'w18HasReportsPerm', 'wHostCanView', 'hasCode',
    `${fnBody('adminTabVisible')}; return adminTabVisible;`)(
    canNow, domains, 'e1', true, { isOwner: false },
    () => hasCode('admin.reports'), () => false, hasCode);
}

describe('R4-D453 تبويبات الإدارة بالأكواد الحقيقية', () => {
  it('F-07: مراجعة المنتجات بـvendors.approve لا merchants.r', () => {
    expect(makeTabVisible(['vendors.view'])('prodreview')).toBe(false);
    expect(makeTabVisible(['vendors.approve'])('prodreview')).toBe(true);
    expect(fnBody('adminProdReview')).toContain("hasCode('vendors.approve')");
  });
  it('F-02: finance/pendreceipts/refunds بالأكواد الحقيقية لا payments', () => {
    expect(makeTabVisible(['payments.view', 'payments.manage'])('finance')).toBe(false);
    expect(makeTabVisible(['subscriptions.manage'])('finance')).toBe(true);
    expect(makeTabVisible(['orders.confirm_payment'])('pendreceipts')).toBe(true);
    expect(makeTabVisible(['payments.approve'])('pendreceipts')).toBe(false);
    expect(makeTabVisible(['refunds.view'])('refunds')).toBe(true);
    expect(html).not.toContain("guardPerm('payments'");
    expect(html).not.toContain("canNow('payments'");
  });
  it('F-01: تبويب الطلبات/الحجوزات بقراءة حقيقية، وmanage لا يفتحه', () => {
    expect(makeTabVisible(['orders.view'])('ordersbookings')).toBe(true);
    expect(makeTabVisible(['orders.manage', 'bookings.manage'])('ordersbookings')).toBe(false);
    expect(makeTabVisible(['stale_orders.cancel'])('ordersbookings')).toBe(false);
  });
  it('budget-compare/recurring/alerts بـbudget.view فقط', () => {
    expect(makeTabVisible(['budget.manage'])('budget-compare')).toBe(false);
    expect(makeTabVisible(['budget.view'])('budget-compare')).toBe(true);
    expect(makeTabVisible(['budget.manage'])('budget')).toBe(true);
  });
});

describe('R4-D453 F-01/F-02/F-11 — بوابات مصدر وحراس معالجات', () => {
  it('F-01: أزرار الطلب/الحجز الإدارية كلٌّ بكوده والمسح للمالك', () => {
    for (const c of ['orders.update_status', 'orders.cancel', 'bookings.cancel',
      'bookings.confirm_payment', 'stale_orders.cancel']) {
      expect(html).toContain(`hasCode('${c}')`);
      expect(html).toContain(`guardCode('${c}'`);
    }
    expect(html).toContain("hasCode('orders.view')");
    expect(html).toContain("hasCode('bookings.view')");
  });
  it('F-02: تنفيذ الاسترداد refunds.execute والتسويات subscriptions.manage', () => {
    expect(fnBody('approveRefund')).toContain("guardCode('refunds.execute'");
    expect(fnBody('createSettlement')).toContain("guardCode('subscriptions.manage'");
    expect(fnBody('adminPendingReceipts')).toContain("hasCode('subscriptions.manage')");
    expect(fnBody('adminFinance')).toContain("hasCode('subscriptions.manage')");
  });
  it('F-11: بطاقتا المستخدمين والأنشطة ببوابة', () => {
    const dash = fnBody('adminDash');
    expect(dash).toContain("hasCode('admin.reports')");
    expect(dash).toContain("hasCode('vendors.view')");
  });
});

// ---------- فريق التاجر ----------
const teamPerms: Array<{ key: string }> = new Function(
  `${extract(/var TEAM_PERMS = \[[\s\S]*?\n\];/)}; return TEAM_PERMS;`)();
const w4TeamPerm: Record<string, string[]> = new Function(
  `${extract(/var W4_TEAM_PERM = \{[\s\S]*?\n\};/)}; return W4_TEAM_PERM;`)();
const teamPermOn: (m: any, key: string) => boolean = new Function(
  `${fnBody('teamPermOn')}; return teamPermOn;`)();

describe('R4-D453 P-01/F-04/F-05 — خانات فريق مفردة قابلة للمنح', () => {
  it('كل كود حقيقي له خانة مفردة ترسل كوده وحده', () => {
    const singles: Record<string, string> = {
      cancelOrders: 'orders.cancel', assignDeliveries: 'deliveries.assign',
      cancelBookings: 'bookings.cancel', rescheduleBookings: 'bookings.reschedule',
      manageResources: 'resources.create', viewServiceRequests: 'service_requests.view',
      manageServiceRequests: 'service_requests.manage',
      confirmOrderReceipts: 'orders.confirm_payment',
      confirmBookingReceipts: 'bookings.confirm_payment',
      viewRefunds: 'refunds.view', cashProofRefunds: 'refunds.cash_proof',
    };
    const keys = teamPerms.map((p) => p.key);
    for (const [k, code] of Object.entries(singles)) {
      expect(keys).toContain(k);
      expect(w4TeamPerm[k]).toEqual([code]);
    }
    expect(keys).not.toContain('confirmReceipts');
    expect(keys).not.toContain('manageBookings');
  });
  it('منح مفرد قديم عبر API يظهر ويعمل (لا حزمة every)', () => {
    const m = { perms: { confirmOrderReceipts: true } };
    expect(teamPermOn(m, 'confirmOrderReceipts')).toBe(true);
    expect(teamPermOn(m, 'confirmBookingReceipts')).toBe(false);
    expect(teamPermOn(m, 'confirmReceipts')).toBe(true); // اسم مستعار: أي ابن
    const m2 = { perms: { cancelBookings: true } };
    expect(teamPermOn(m2, 'cancelBookings')).toBe(true);
    expect(teamPermOn(m2, 'rescheduleBookings')).toBe(false);
    expect(teamPermOn(m2, 'manageBookings')).toBe(true);
  });
  it('F-04/F-05/F-10: بوابات مصدر الأزرار المنسية موجودة', () => {
    expect(html).toContain("teamCan('confirmBookingReceipts')");
    expect(html).toContain("teamCan('cancelBookings')");
    expect(html).toContain("teamCan('assignDeliveries')");
    expect(html).toContain("teamCan('manageResources')");
    expect(html).toContain("teamCan('manageServiceRequests')");
    expect(html).toContain("teamCan('cashProofRefunds')");
    expect(html).toContain("teamCan('updateOrderStatus')");
    expect(fnBody('confirmCashBooking')).toContain("teamCan('confirmBookingReceipts')");
    expect(fnBody('setTableStatus')).toContain('confirmBookingReceipts');
    expect(fnBody('w8OpenPartialOfferModal')).toContain("teamCan('updateOrderStatus')");
    expect(fnBody('convertOrderToTask')).toContain('isVendorTeamSession');
    expect(fnBody('vendorOrders')).toContain('isVendorTeamSession');
  });
  it('F-09: عدّاد مبيعات المنتجات لا يُجلب بلا viewPayments', () => {
    const vp = fnBody('vendorProducts');
    expect(vp).toContain("teamCan('viewPayments')");
    expect(vp).toContain("if(_canSales && !_vfin.data");
  });
});

describe('R4-D453 F-08/P-02 — الحفظ لا يمسح منحًا خارجيًا', () => {
  it('F-08: setTeamPerm يبدّل كود الخانة فوق الأصل المخزّن', () => {
    const b = extract(/setTeamPerm = function\(memberId, key, on\)\{[\s\S]*?\n\};/);
    expect(b).toContain('m.server.permissions');
    expect(b).toContain('keyCodes.indexOf(c) < 0');
  });
  it('P-02: setPerm أكواد حرفية محفوظة الأصل وخانات خاملة معطّلة', () => {
    const b = fnBody('setPerm');
    expect(b).toContain('permCellInert');
    expect(b).toContain('srv.permissions');
    expect(b).toContain('permCellCodes(domain, key)');
    const cell: any = new Function(
      `${extract(/var PERM_FULL_CODE_ROWS = \{[^\n]*\};/)}
       ${extract(/var PERM_REAL_CODES = \{\};[\s\S]*?function permCellInert\(domain, key\)\{[\s\S]*?\n\}/)}
       return { permCellCodes, permCellInert };`)();
    expect(cell.permCellCodes('merchants', 'a')).toEqual(['vendors.approve']);
    expect(cell.permCellCodes('subs', 'm')).toEqual(['subscriptions.manage']);
    expect(cell.permCellCodes('cats', 'm')).toEqual(['categories.manage']);
    expect(cell.permCellCodes('orders.confirm_payment', 'r'))
      .toEqual(['orders.confirm_payment']);
    expect(cell.permCellInert('payments', 'm')).toBe(true);
    expect(cell.permCellInert('payments', 'r')).toBe(false);
    expect(cell.permCellInert('marketing', 'r')).toBe(true);
    expect(cell.permCellInert('wallet', 'w')).toBe(true);
    expect(cell.permCellInert('orders', 'm')).toBe(true);
    expect(cell.permCellInert('refunds.execute', 'r')).toBe(false);
    expect(cell.permCellInert('refunds.execute', 'w')).toBe(true);
    // صفوف الأكواد الكاملة الجديدة في المصفوفة
    for (const row of ['orders.confirm_payment', 'bookings.confirm_payment',
      'orders.update_status', 'orders.cancel', 'bookings.cancel',
      'deliveries.assign', 'refunds.execute', 'refunds.cash_proof',
      'vendors.update_own']) {
      expect(html).toContain(`['${row}'`);
    }
  });
});

describe('R4-D453 — كتل السكربت 40/40', () => {
  it('40 كتلة وكلها قابلة للتحليل', () => {
    const blocks = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
    expect(blocks.length).toBe(40);
    for (const b of blocks) expect(() => new Function(b[1])).not.toThrow();
  });
});
