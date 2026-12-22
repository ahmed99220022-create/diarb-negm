// R4-D453 (P2) — مطابقة صلاحيات الواجهة مع الـAPI (F-01..F-11 + P-01..P-03).
// فحص ثابت + سلوك مستخرج من frontend/index.html الفعلي، بلا DB/HTTP.
// القاعدة: ما لا صلاحية له يُخفى تمامًا، وحامل الكود الحقيقي يرى ويعمل.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

function evalCode<T>(code: string): T {
  return vm.runInNewContext(code, {}) as T;
}
function evalFactory<T>(params: string[], body: string): T {
  return evalCode<T>(`(function(${params.join(',')}){ ${body} })`);
}
const scalar = (x: unknown): string =>
  typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean'
    ? String(x)
    : x == null
      ? String(x)
      : '';

const html = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf-8',
);

function extract(re: RegExp): string {
  const m = html.match(re);
  if (!m) throw new Error(`pattern not found: ${re}`);
  return m[0];
}
function fnBody(name: string): string {
  // (?:async )? — setPerm async فعلًا؛ إسقاطها كان يجعل await dnConfirm
  // خطأ نحو في الحزام وحده لا في الكود المنشور
  return extract(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
}

// ---------- بيئة hasCode/serverCan المستخرجة ----------
type HasCodeEnv = {
  S: {
    isOwner: boolean;
    serverPerms: string[];
    meEmployee?: { id: string };
  };
  actingAs?: string;
  EMP_SESSION?: boolean;
  role?: { perms: Record<string, Record<string, number>> };
};
function makeHasCode(env: HasCodeEnv): (code: string) => boolean {
  return evalFactory<
    (
      S: HasCodeEnv['S'],
      actingAs: string | null,
      EMP_SESSION: boolean,
      actingRole: () => HasCodeEnv['role'] | null,
    ) => (code: string) => boolean
  >(
    ['S', 'actingAs', 'EMP_SESSION', 'actingRole'],
    `${extract(/var SRV_DOM = \{[^\n]*\};/)}\n${extract(
      /var SRV_ACT = \{[^\n]*\};/,
    )}\n${extract(/var SRV_EXACT = \{[\s\S]*?\n\};/)}\n${fnBody(
      'serverCan',
    )}\n${fnBody('hasCode')}; return hasCode;`,
  )(env.S, env.actingAs ?? null, !!env.EMP_SESSION, () => env.role ?? null);
}
const owner = { S: { isOwner: true, serverPerms: [] } };
const restored = (perms: string[]) => ({
  S: { isOwner: false, meEmployee: { id: 'e1' }, serverPerms: perms },
});
const directEmp = (perms: string[]) => ({
  S: { isOwner: false, meEmployee: { id: 'e1' }, serverPerms: perms },
  actingAs: 'e1',
  EMP_SESSION: true,
});
const localImp = (permsMap: Record<string, Record<string, number>>) => ({
  S: { isOwner: true, serverPerms: [] },
  actingAs: 'e1',
  role: { perms: permsMap },
});

describe('R4-D453 أساس — hasCode حرفي بمصادر الجلسة كلها', () => {
  it('المالك الحقيقي كل شيء، والعميل لا شيء', () => {
    expect(makeHasCode(owner)('orders.cancel')).toBe(true);
    expect(
      makeHasCode({ S: { isOwner: false, serverPerms: ['orders.cancel'] } })(
        'orders.cancel',
      ),
    ).toBe(false); // بلا علامة موظف لا يرث كود قاعدة
  });
  it('F-03: جلسة موظف مستعادة بلا actingAs تُقاس بـserverPerms', () => {
    expect(makeHasCode(restored([]))('admin.reports')).toBe(false);
    expect(makeHasCode(restored(['admin.reports']))('admin.reports')).toBe(
      true,
    );
    expect(fnBody('w18HasReportsPerm')).toContain("hasCode('admin.reports')");
    expect(fnBody('w18HasReportsPerm')).not.toContain('return true');
  });
  it('F-06: manage وحده لا يعني view ولا أي فعل آخر', () => {
    const h = makeHasCode(directEmp(['budget.manage']));
    expect(h('budget.manage')).toBe(true);
    expect(h('budget.view')).toBe(false);
    // SRV_ACT/SRV_EXACT الحقيقيان: التطابق الدقيق (ADV2) أشد من توسيع
    // w القديم — الحزام القديم لم يمرر SRV_EXACT أصلًا
    const tables = evalFactory<
      () => {
        SRV_ACT: Record<string, string[]>;
        SRV_EXACT: Record<string, string[]>;
      }
    >(
      [],
      `${extract(/var SRV_ACT = \{[^}]*\};/)} ${extract(/var SRV_EXACT = \{[\s\S]*?\n\};/)} return { SRV_ACT, SRV_EXACT };`,
    )();
    const makeSc = (perms: string[]) =>
      evalFactory<
        (
          S: { serverPerms: string[] },
          SRV_DOM: Record<string, string>,
          SRV_ACT: Record<string, string[]>,
          SRV_EXACT: Record<string, string[]>,
        ) => (domain: string, act: string) => boolean
      >(
        ['S', 'SRV_DOM', 'SRV_ACT', 'SRV_EXACT'],
        `${fnBody('serverCan')}; return serverCan;`,
      )({ serverPerms: perms }, {}, tables.SRV_ACT, tables.SRV_EXACT);
    const sc = makeSc(['budget.manage']);
    expect(sc('budget', 'r')).toBe(false);
    expect(sc('budget', 'm')).toBe(true);
    // دقيق لا موسّع: vendors.manage لا يفتح اعتماد التجار، وapprove وحده يفتحه
    expect(makeSc(['vendors.manage'])('merchants', 'a')).toBe(false);
    expect(makeSc(['vendors.approve'])('merchants', 'a')).toBe(true);
    expect(makeSc(['categories.manage'])('cats', 'r')).toBe(false);
    expect(fnBody('serverCan')).not.toContain("'.manage') > -1) return true");
  });
  it('تقمّص محلي: خانة w لا تمنح cancel/update_status، وصف الكود الكامل يحكم', () => {
    const h = makeHasCode(localImp({ orders: { r: 1, w: 1 } }));
    expect(h('orders.view')).toBe(true);
    expect(h('orders.cancel')).toBe(false);
    expect(h('orders.update_status')).toBe(false);
    const h2 = makeHasCode(
      localImp({ 'orders.cancel': { r: 1 }, orders: { r: 1 } }),
    );
    expect(h2('orders.cancel')).toBe(true);
    const h3 = makeHasCode(
      localImp({ merchants: { a: 1 }, cats: { m: 1 }, subs: { m: 1 } }),
    );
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
  const domains = evalCode<Record<string, unknown>>(
    `(function(){ ${extract(/var ADMIN_TAB_DOMAINS = \{[^\n]*\};/)}; return ADMIN_TAB_DOMAINS; })()`,
  );
  return evalFactory<
    (
      canNow: () => boolean,
      ADMIN_TAB_DOMAINS: Record<string, unknown>,
      actingAs: string,
      EMP_SESSION: boolean,
      S: { isOwner: boolean },
      w18HasReportsPerm: () => boolean,
      wHostCanView: () => boolean,
      hasCodeFn: (c: string) => boolean,
      hasAnyCode: (cs: string[]) => boolean,
    ) => (tab: string) => boolean
  >(
    [
      'canNow',
      'ADMIN_TAB_DOMAINS',
      'actingAs',
      'EMP_SESSION',
      'S',
      'w18HasReportsPerm',
      'wHostCanView',
      'hasCode',
      'hasAnyCode',
    ],
    `${fnBody('adminTabVisible')}; return adminTabVisible;`,
  )(
    canNow,
    domains,
    'e1',
    true,
    { isOwner: false },
    () => hasCode('admin.reports'),
    () => false,
    hasCode,
    (cs: string[]) => cs.some((c) => hasCode(c)),
  );
}

describe('R4-D453 تبويبات الإدارة بالأكواد الحقيقية', () => {
  it('F-07: مراجعة المنتجات بـvendors.approve لا merchants.r', () => {
    expect(makeTabVisible(['vendors.view'])('prodreview')).toBe(false);
    expect(makeTabVisible(['vendors.approve'])('prodreview')).toBe(true);
    expect(fnBody('adminProdReview')).toContain("hasCode('vendors.approve')");
  });
  it('F-02: finance/pendreceipts/refunds بالأكواد الحقيقية لا payments', () => {
    expect(
      makeTabVisible(['payments.view', 'payments.manage'])('finance'),
    ).toBe(false);
    expect(makeTabVisible(['subscriptions.manage'])('finance')).toBe(true);
    expect(makeTabVisible(['orders.confirm_payment'])('pendreceipts')).toBe(
      true,
    );
    expect(makeTabVisible(['payments.approve'])('pendreceipts')).toBe(false);
    expect(makeTabVisible(['refunds.view'])('refunds')).toBe(true);
    expect(html).not.toContain("guardPerm('payments'");
    expect(html).not.toContain("canNow('payments'");
  });
  it('F-01: تبويب الطلبات/الحجوزات بقراءة حقيقية، وmanage لا يفتحه', () => {
    expect(makeTabVisible(['orders.view'])('ordersbookings')).toBe(true);
    expect(
      makeTabVisible(['orders.manage', 'bookings.manage'])('ordersbookings'),
    ).toBe(false);
    expect(makeTabVisible(['stale_orders.cancel'])('ordersbookings')).toBe(
      false,
    );
  });
  it('budget-compare/recurring/alerts بـbudget.view فقط', () => {
    expect(makeTabVisible(['budget.manage'])('budget-compare')).toBe(false);
    expect(makeTabVisible(['budget.view'])('budget-compare')).toBe(true);
    expect(makeTabVisible(['budget.manage'])('budget')).toBe(true);
  });
});

describe('R4-D453 F-01/F-02/F-11 — بوابات مصدر وحراس معالجات', () => {
  it('F-01: أزرار الطلب/الحجز الإدارية كلٌّ بكوده والمسح للمالك', () => {
    for (const c of [
      'orders.update_status',
      'orders.cancel',
      'bookings.cancel',
      'bookings.confirm_payment',
      'stale_orders.cancel',
    ]) {
      expect(html).toContain(`hasCode('${c}')`);
      expect(html).toContain(`guardCode('${c}'`);
    }
    expect(html).toContain("hasCode('orders.view')");
    expect(html).toContain("hasCode('bookings.view')");
  });
  it('F-02: تنفيذ الاسترداد refunds.execute والتسويات subscriptions.manage', () => {
    expect(fnBody('approveRefund')).toContain("guardCode('refunds.execute'");
    expect(fnBody('createSettlement')).toContain(
      "guardCode('subscriptions.manage'",
    );
    expect(fnBody('adminPendingReceipts')).toContain(
      "hasCode('subscriptions.manage')",
    );
    expect(fnBody('adminFinance')).toContain("hasCode('subscriptions.manage')");
  });
  it('F-11: بطاقتا المستخدمين والأنشطة ببوابة', () => {
    const dash = fnBody('adminDash');
    expect(dash).toContain("hasCode('admin.reports')");
    expect(dash).toContain("hasCode('vendors.view')");
  });
});

// ---------- فريق التاجر ----------
const teamPerms = evalCode<Array<{ key: string }>>(
  `(function(){ ${extract(/var TEAM_PERMS = \[[\s\S]*?\n\];/)}; return TEAM_PERMS; })()`,
);
const w4TeamPerm = evalCode<Record<string, string[]>>(
  `(function(){ ${extract(/var W4_TEAM_PERM = \{[\s\S]*?\n\};/)}; return W4_TEAM_PERM; })()`,
);
const teamPermOn = evalCode<
  (m: { perms: Record<string, boolean> }, key: string) => boolean
>(`(function(){ ${fnBody('teamPermOn')}; return teamPermOn; })()`);

describe('R4-D453 P-01/F-04/F-05 — خانات فريق مفردة قابلة للمنح', () => {
  it('كل كود حقيقي له خانة مفردة ترسل كوده وحده', () => {
    const singles: Record<string, string> = {
      cancelOrders: 'orders.cancel',
      assignDeliveries: 'deliveries.assign',
      cancelBookings: 'bookings.cancel',
      rescheduleBookings: 'bookings.reschedule',
      manageResources: 'resources.create',
      viewServiceRequests: 'service_requests.view',
      manageServiceRequests: 'service_requests.manage',
      confirmOrderReceipts: 'orders.confirm_payment',
      confirmBookingReceipts: 'bookings.confirm_payment',
      viewRefunds: 'refunds.view',
      cashProofRefunds: 'refunds.cash_proof',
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
    expect(fnBody('confirmCashBooking')).toContain(
      "teamCan('confirmBookingReceipts')",
    );
    expect(fnBody('setTableStatus')).toContain('confirmBookingReceipts');
    expect(fnBody('w8OpenPartialOfferModal')).toContain(
      "teamCan('updateOrderStatus')",
    );
    expect(fnBody('convertOrderToTask')).toContain('isVendorTeamSession');
    expect(fnBody('vendorOrders')).toContain('isVendorTeamSession');
  });
  it('F-09: عدّاد مبيعات المنتجات لا يُجلب بلا viewPayments', () => {
    const vp = fnBody('vendorProducts');
    expect(vp).toContain("teamCan('viewPayments')");
    expect(vp).toContain('if(_canSales && !_vfin.data');
  });
});

describe('R4-D453 F-08/P-02 — الحفظ لا يمسح منحًا خارجيًا', () => {
  it('F-08: setTeamPerm يبدّل كود الخانة فوق الأصل المخزّن', () => {
    // التجاوز الفعلي async مع تأكيد حساس منتظَر — النمط القديم بلا async
    const b = extract(
      /setTeamPerm = async function\(memberId, key, on\)\{[\s\S]*?\n\};/,
    );
    expect(b).toContain('m.server.permissions');
    expect(b).toContain('keyCodes.indexOf(c) < 0');
    expect(b).toContain('await dnConfirm(');
    expect(b.indexOf('await dnConfirm')).toBeLessThan(b.indexOf('apiPatch'));
  });
  it('P-02: setPerm أكواد حرفية محفوظة الأصل وخانات خاملة معطّلة', () => {
    const b = fnBody('setPerm');
    expect(b).toContain('permCellInert');
    expect(b).toContain('srv.permissions');
    expect(b).toContain('permCellCodes(domain, key)');
    const cell = evalCode<{
      permCellCodes: (domain: string, key: string) => string[];
      permCellInert: (domain: string, key: string) => boolean;
    }>(
      `(function(){ ${extract(/var PERM_FULL_CODE_ROWS = \{[^\n]*\};/)}
       ${extract(/var PERM_REAL_CODES = \{\};[\s\S]*?function permCellInert\(domain, key\)\{[\s\S]*?\n\}/)}
       return { permCellCodes, permCellInert }; })()`,
    );
    expect(cell.permCellCodes('merchants', 'a')).toEqual(['vendors.approve']);
    expect(cell.permCellCodes('subs', 'm')).toEqual(['subscriptions.manage']);
    expect(cell.permCellCodes('cats', 'm')).toEqual(['categories.manage']);
    expect(cell.permCellCodes('orders.confirm_payment', 'r')).toEqual([
      'orders.confirm_payment',
    ]);
    expect(cell.permCellInert('payments', 'm')).toBe(true);
    expect(cell.permCellInert('payments', 'r')).toBe(false);
    expect(cell.permCellInert('marketing', 'r')).toBe(true);
    expect(cell.permCellInert('wallet', 'w')).toBe(true);
    expect(cell.permCellInert('orders', 'm')).toBe(true);
    expect(cell.permCellInert('refunds.execute', 'r')).toBe(false);
    expect(cell.permCellInert('refunds.execute', 'w')).toBe(true);
    // صفوف الأكواد الكاملة الجديدة في المصفوفة
    for (const row of [
      'orders.confirm_payment',
      'bookings.confirm_payment',
      'orders.update_status',
      'orders.cancel',
      'bookings.cancel',
      'deliveries.assign',
      'refunds.execute',
      'refunds.cash_proof',
      'vendors.update_own',
    ]) {
      expect(html).toContain(`['${row}'`);
    }
  });
});

// ---------- دلتا المراجعة: مانعا pendreceipts وحفظ مصفوفة الأدوار ----------
function makePendingReceipts(
  codes: string[],
  pending: unknown,
  subReceipts: unknown,
) {
  const calls = { subHtml: 0 };
  // esc/escU الحقيقيتان من الملف نفسه لا بدائل هوية: اسم النشاط محتوى
  // مستخدم يجب أن يخرج مهربًا داخل bdi[data-no-i18n] (لا ترجمة تشوّهه).
  const realEsc = evalFactory<
    () => {
      esc: (x: unknown) => string;
      escU: (x: unknown) => string;
      w4TitledCustomerNameHtml: (x: unknown) => string;
    }
  >(
    [],
    // esc/escU سطر واحد لكلٍّ — fnBody (حتى أول \n}) يتجاوزهما.
    // esc-sweep: اسم العميل الملقّب صار w4TitledCustomerNameHtml
    // (لقب esc خارج bdi + اسم escU داخله) — يُستخرج حقيقيًا مع تبعياته.
    `${extract(/^function esc\(.*$/m)}; ${extract(/^function escU\(.*$/m)};
     function w4GenderOfUser(){ return null; }
     ${fnBody('w4CustomerNameOf')}; ${fnBody('w4CustomerGenderOf')};
     ${fnBody('w4TitledCustomerNameHtml')};
     return { esc, escU, w4TitledCustomerNameHtml };`,
  )();
  const fn = evalFactory<
    (
      W4: { pendingReceipts: unknown },
      w8LoadPendingReceipts: () => Promise<void>,
      adminTab: string,
      render: () => void,
      hasCodeFn: (c: string) => boolean,
      w4PendingSubReceiptsHTML: () => string,
      W4_PENDING_SUB_RECEIPTS: unknown,
      esc: (x: unknown) => string,
      escU: (x: unknown) => string,
      escJs: (x: unknown) => string,
      payStatusPill: () => string,
      w3ReceiptRowBadges: () => string,
      w4TitledCustomerNameHtml: (x: unknown) => string,
      egp: (x: unknown) => string,
      methodLabel: () => string,
      w3FmtCairo: () => string,
      w3ReceiptPhotoThumb: () => string,
      S: { isOwner: boolean },
      actingAs: string,
      w6AskDeleteReceipt: () => void,
      safeUrl: (u: unknown) => string,
      safeHref: (u: unknown) => string,
    ) => () => string
  >(
    [
      'W4',
      'w8LoadPendingReceipts',
      'adminTab',
      'render',
      'hasCode',
      'w4PendingSubReceiptsHTML',
      'W4_PENDING_SUB_RECEIPTS',
      'esc',
      'escU',
      'escJs',
      'payStatusPill',
      'w3ReceiptRowBadges',
      'w4TitledCustomerNameHtml',
      'egp',
      'methodLabel',
      'w3FmtCairo',
      'w3ReceiptPhotoThumb',
      'S',
      'actingAs',
      'w6AskDeleteReceipt',
      'safeUrl',
      'safeHref',
    ],
    `${fnBody('adminPendingReceipts')}; return adminPendingReceipts;`,
  )(
    { pendingReceipts: pending },
    () => Promise.resolve(),
    'pendreceipts',
    () => undefined,
    (c: string) => codes.indexOf(c) > -1,
    () => {
      calls.subHtml++;
      return Array.isArray(subReceipts)
        ? `<div>SUB-RECEIPTS:${subReceipts.length}</div>`
        : '<div>SUB-RECEIPTS:loading</div>';
    },
    subReceipts,
    realEsc.esc,
    realEsc.escU,
    (x: unknown) => scalar(x ?? ''),
    () => '',
    () => '',
    realEsc.w4TitledCustomerNameHtml,
    (x: unknown) => scalar(x),
    () => 'تحويل',
    () => '',
    () => '',
    { isOwner: false },
    'e1',
    () => undefined,
    // R4-D428: adminPendingReceipts now gates the receipt-photo link
    // through safeUrl/safeHref (assets step 10) — harness defines them.
    (u: unknown) => (u ? scalar(u) : ''),
    (u: unknown) => (u ? scalar(u) : ''),
  );
  return { fn, calls };
}
const receiptRows = [
  {
    id: 'r1',
    kind: 'order',
    orderId: 'o1',
    orderNumber: '1',
    amount: 10,
    vendorName: '<img src=x onerror=alert(1)>منتجات طازة',
  },
  {
    id: 'r2',
    kind: 'booking',
    bookingId: 'b1',
    bookingNumber: '2',
    amount: 20,
  },
];

describe('R4-D453 دلتا مانع 1 — pendreceipts بلا انهيار لكل حامل وحده', () => {
  it('حامل orders.confirm_payment وحده: يرى التبويب ويرسم بلا انهيار ولا جلب اشتراكات', () => {
    expect(makeTabVisible(['orders.confirm_payment'])('pendreceipts')).toBe(
      true,
    );
    // W4_PENDING_SUB_RECEIPTS = undefined ابتدائيًا ولا تُجلب لغير الحامل
    const { fn, calls } = makePendingReceipts(
      ['orders.confirm_payment'],
      receiptRows,
      undefined,
    );
    let out = '';
    expect(() => {
      out = fn();
    }).not.toThrow();
    expect(out).toContain("w8OwnerConfirmReceipt('order','o1')");
    expect(out).not.toContain("w8OwnerConfirmReceipt('booking','b1')");
    expect(out).toContain('2 تحويل');
    // اسم النشاط (محتوى مستخدم) مهرب داخل bdi بلا ترجمة — إزالة escU
    // أو استبدال esc بها وحدها تُفشل هذا السطر
    expect(out).toContain(
      '<bdi data-no-i18n data-user-content>&lt;img src=x onerror=alert(1)&gt;منتجات طازة</bdi>',
    );
    expect(out).not.toContain('<img src=x onerror');
    expect(calls.subHtml).toBe(0);
    expect(out).not.toContain('SUB-RECEIPTS');
  });
  it('حامل bookings.confirm_payment وحده: كذلك، وزر الحجز وحده', () => {
    expect(makeTabVisible(['bookings.confirm_payment'])('pendreceipts')).toBe(
      true,
    );
    const { fn, calls } = makePendingReceipts(
      ['bookings.confirm_payment'],
      receiptRows,
      undefined,
    );
    const out = fn();
    expect(out).toContain("w8OwnerConfirmReceipt('booking','b1')");
    expect(out).not.toContain("w8OwnerConfirmReceipt('order','o1')");
    expect(calls.subHtml).toBe(0);
  });
  it('حامل subscriptions.manage وحده: يرى التبويب وقسم الاشتراكات محمّلًا وجاريًا', () => {
    expect(makeTabVisible(['subscriptions.manage'])('pendreceipts')).toBe(true);
    const loaded = makePendingReceipts(
      ['subscriptions.manage'],
      [],
      [{ id: 's1' }],
    );
    const outLoaded = loaded.fn();
    expect(outLoaded).toContain('SUB-RECEIPTS:1');
    expect(outLoaded).toContain('1 تحويل');
    expect(loaded.calls.subHtml).toBe(1);
    const loading = makePendingReceipts(
      ['subscriptions.manage'],
      [],
      undefined,
    );
    let outLoading = '';
    expect(() => {
      outLoading = loading.fn();
    }).not.toThrow();
    expect(outLoading).toContain('SUB-RECEIPTS:loading');
    const failed = makePendingReceipts(['subscriptions.manage'], [], null);
    expect(() => failed.fn()).not.toThrow();
  });
  it('من لا يحمل أيًا من الثلاثة لا يرى التبويب أصلًا', () => {
    expect(makeTabVisible([])('pendreceipts')).toBe(false);
    expect(
      makeTabVisible([
        'orders.view',
        'bookings.view',
        'payments.view',
        'payments.manage',
        'refunds.view',
      ])('pendreceipts'),
    ).toBe(false);
  });
});

describe('R4-D453 دلتا مانع 2 — setPerm يحفظ على /admin/roles/:id خلف guardCode(admin.roles)', () => {
  function makeSetPerm(isOwner: boolean, confirmAnswer = true) {
    const confirmCalls: string[] = [];
    const apiCalls: Array<{
      path: string;
      body: { permissions: string[] };
    }> = [];
    const role: { id: string; perms: Record<string, unknown> } = {
      id: 'role-1',
      perms: {},
    };
    const srv: { id: string; permissions: string[] } = {
      id: 'role-1',
      permissions: ['refunds.view', 'external.code'],
    };
    const cellSrc = `${extract(/var PERM_FULL_CODE_ROWS = \{[^\n]*\};/)}
      ${extract(/var PERM_REAL_CODES = \{\};[\s\S]*?function permCellSensitive\(domain, key\)\{[\s\S]*?\n\}/)}`;
    const fn = evalFactory<
      (
        S: { isOwner: boolean; roles: Array<typeof role> },
        actingAs: null,
        EMP_SESSION: boolean,
        toast: () => void,
        addLog: () => void,
        saveState: () => void,
        openModal: () => void,
        icon: () => string,
        esc: (x: unknown) => string,
        actorLabel: () => string,
        exitActAsLabel: () => string,
        W4: { roles: Array<typeof srv> },
        apiPatch: (
          path: string,
          body: { permissions: string[] },
        ) => Promise<Record<string, unknown>>,
        render: () => void,
        srvErrMsg: () => string,
        dnConfirm: (msg: string) => Promise<boolean>,
        guardCode: (code: string) => boolean,
      ) => (
        roleId: string,
        domain: string,
        key: string,
        on: boolean,
      ) => Promise<void>
    >(
      [
        'S',
        'actingAs',
        'EMP_SESSION',
        'toast',
        'addLog',
        'saveState',
        'openModal',
        'icon',
        'esc',
        'actorLabel',
        'exitActAsLabel',
        'W4',
        'apiPatch',
        'render',
        'srvErrMsg',
        'dnConfirm',
        'guardCode',
      ],
      `${cellSrc}\n${fnBody('setPerm')}; return setPerm;`,
    )(
      { isOwner, roles: [role] },
      null,
      false,
      () => undefined,
      () => undefined,
      () => undefined,
      () => undefined,
      () => '',
      (x: unknown) => scalar(x),
      () => 'موظف',
      () => 'خروج',
      { roles: [srv] },
      (path: string, body: { permissions: string[] }) => {
        apiCalls.push({ path, body });
        return Promise.resolve({});
      },
      () => undefined,
      () => 'خطأ',
      // dnConfirm الحقيقية async (dnAsk) — الحزام ينتظرها كما ينتظرها الكود
      (msg: string) => {
        confirmCalls.push(msg);
        return Promise.resolve(confirmAnswer);
      },
      (code: string) => !(isOwner && code === 'admin.roles'),
    ); // sensitive confirm: owner explicitly confirms
    return { fn, apiCalls, role, srv, confirmCalls };
  }
  it('المالك: الحفظ يضرب المسار الصحيح ويحفظ المنح الخارجي', async () => {
    const { fn, apiCalls, srv, confirmCalls } = makeSetPerm(true);
    await fn('role-1', 'refunds.execute', 'r', true);
    // صلاحية حساسة: تأكيد صريح منتظَر قبل أي حفظ
    expect(confirmCalls.length).toBe(1);
    expect(confirmCalls[0]).toContain('صلاحية حساسة');
    expect(apiCalls.length).toBe(1);
    expect(apiCalls[0].path).toBe('/admin/roles/role-1');
    expect(apiCalls[0].body.permissions).toEqual(
      expect.arrayContaining([
        'refunds.view',
        'external.code',
        'refunds.execute',
      ]),
    );
    expect(srv.permissions).toContain('refunds.execute');
  });
  it('رفض التأكيد الحساس: لا تعديل ولا حفظ (سالب يفشل عند إزالة await dnConfirm)', async () => {
    const { fn, apiCalls, role, srv, confirmCalls } = makeSetPerm(true, false);
    await fn('role-1', 'refunds.execute', 'r', true);
    expect(confirmCalls.length).toBe(1);
    expect(apiCalls).toEqual([]);
    expect(role.perms).toEqual({});
    expect(srv.permissions).toEqual(['refunds.view', 'external.code']);
  });
  it('غير الحامل admin.roles: guardCode يمنع قبل أي تعديل أو نداء API', async () => {
    const { fn, apiCalls, role, srv, confirmCalls } = makeSetPerm(false);
    await fn('role-1', 'refunds.execute', 'r', true);
    expect(confirmCalls).toEqual([]);
    expect(apiCalls).toEqual([]);
    expect(role.perms).toEqual({});
    expect(srv.permissions).toEqual(['refunds.view', 'external.code']);
  });
  it('ثابتًا: لا مسار /roles/ عارٍ في setPerm، والحارس قبل الحفظ، والمسار يطابق المتحكم', () => {
    const b = fnBody('setPerm');
    expect(b).toContain("apiPatch('/admin/roles/' + roleId");
    expect(b).not.toContain("apiPatch('/roles/'");
    expect(
      b.indexOf("guardCode('admin.roles','إدارة الأدوار والصلاحيات')"),
    ).toBeGreaterThan(-1);
    expect(b.indexOf('guardCode')).toBeLessThan(b.indexOf('apiPatch'));
    // التأكيد الحساس منتظَر بـdnConfirm لا confirm متزامنة عارية
    expect(b).toContain('await dnConfirm(');
    expect(b).not.toMatch(/(^|[^A-Za-z])confirm\(/);
    expect(b.indexOf('await dnConfirm')).toBeLessThan(b.indexOf('apiPatch'));
    const admin = fs.readFileSync(
      path.join(__dirname, 'admin', 'admin.module.ts'),
      'utf-8',
    );
    expect(admin).toContain("@Controller('admin')");
    expect(admin).toContain("@Patch('roles/:id')");
  });
});

describe('R4-D453 — كتل السكربت 44/44', () => {
  it('45 كتلة وكلها قابلة للتحليل', () => {
    const blocks = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
    expect(blocks.length).toBe(45); // +AR/EN head+i18n blocks; +batch-gaps ADM-018 wallet-accounts block (a99b4fc)
    for (const b of blocks) expect(() => new vm.Script(b[1])).not.toThrow();
  });
});
