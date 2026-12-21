// أحمد (2026-12-15): المالك يتحكم في كل شيء ويمنح أي صلاحية لموظفينه،
// والتاجر يمنح أي صلاحية لموظفينه هو — مخفي لا معطّل. فحص ثابت +
// سلوك مستخرج من frontend/index.html الفعلي، بلا DB/HTTP.
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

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
  return extract(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
}

describe('owner-control — مصفوفة الأدوار تمنح/تسحب كل شيء', () => {
  const permSrc = [
    extract(/var PERM_DOMAINS = \[[\s\S]*?\];/),
    extract(/var PERM_FULL_CODE_ROWS = \{[^\n]*\};/),
    extract(
      /var PERM_REAL_CODES = \{\};[\s\S]*?function permCellSensitive\(domain, key\)\{[\s\S]*?\n\}/,
    ),
  ].join('\n');
  const env = vm.runInNewContext(
    `${permSrc}; ({ PERM_DOMAINS, PERM_FULL_CODE_ROWS, permCellCodes, permCellInert, permCellSensitive });`,
  ) as {
    PERM_DOMAINS: string[][];
    PERM_FULL_CODE_ROWS: Record<string, number>;
    permCellCodes: (domain: string, key: string) => string[];
    permCellInert: (domain: string, key: string) => boolean;
    permCellSensitive: (domain: string, key: string) => boolean;
  };

  it('صفوف admin.* الكاملة موجودة وخانة قراءتها تمنح الكود نفسه', () => {
    for (const code of [
      'admin.users',
      'admin.config',
      'admin.roles',
      'admin.audit',
      'admin.delivery_fees',
      'admin.reset',
      'admin.seed_demo',
      'admin.storage',
    ]) {
      expect(env.PERM_DOMAINS.some((d) => d[0] === code)).toBe(true);
      expect(env.PERM_FULL_CODE_ROWS[code]).toBe(1);
      expect(env.permCellCodes(code, 'r')).toEqual([code]);
      expect(env.permCellInert(code, 'r')).toBe(false);
    }
  });

  it('مجالات couriers/departments/employees/jobs/seekers/service_requests/settlements/receipts/resources/reviews/vendor_team/news/company_tasks لها خانات حقيقية', () => {
    const realCell: Record<string, string> = {
      couriers: 'm',
      departments: 'm',
      employees: 'm',
      jobs: 'w',
      seekers: 'w',
      service_requests: 'r',
      settlements: 'd',
      receipts: 'd',
      resources: 'w',
      reviews: 'd',
      vendor_team: 'm',
      news: 'r',
      company_tasks: 'd',
    };
    for (const [domain, key] of Object.entries(realCell)) {
      expect(env.PERM_DOMAINS.some((d) => d[0] === domain)).toBe(true);
      expect(env.permCellInert(domain, key)).toBe(false);
    }
    expect(env.permCellCodes('couriers', 'm')).toEqual(['couriers.manage']);
    expect(env.permCellCodes('company_tasks', 'd')).toEqual([
      'company_tasks.delete',
    ]);
  });

  it('الحساسة: subscriptions/vendors/couriers/employee_commissions/admin.* وأي *.delete', () => {
    for (const d of [
      'subs',
      'subscriptions',
      'merchants',
      'vendors',
      'couriers',
      'employee_commissions',
      'admin.users',
      'admin.reset',
      'admin.delivery_fees',
    ]) {
      expect(env.permCellSensitive(d, 'r')).toBe(true);
    }
    expect(env.permCellSensitive('products', 'd')).toBe(true);
    expect(env.permCellSensitive('orders', 'd')).toBe(true);
    expect(env.permCellSensitive('products', 'r')).toBe(false);
    expect(fnBody('setPerm')).toContain('permCellSensitive(domain, key)');
    expect(fnBody('setPerm')).toContain("guardCode('admin.roles'");
  });

  it('_rolePerms يقرأ الأكواد الجديدة راجعة لخاناتها (منح/سحب ظاهر)', () => {
    const body = fnBody('_rolePerms');
    for (const s of [
      "couriers: 'couriers'",
      "departments: 'departments'",
      "employees: 'employees'",
      "vendor_team: 'vendor_team'",
      "company_tasks: 'company_tasks'",
      "'admin.users': 'admin.users'",
      "'admin.delivery_fees': 'admin.delivery_fees'",
      "'admin.storage': 'admin.storage'",
    ]) {
      expect(body).toContain(s);
    }
  });
});

describe('owner-control — تبويبات المالك لحامل الكود، مخفية عن غيره', () => {
  function makeTabVisible(codes: string[] | 'owner'): (tab: string) => boolean {
    const hasCode = (c: string) => codes === 'owner' || codes.indexOf(c) > -1;
    const domains = vm.runInNewContext(
      `${extract(/var ADMIN_TAB_DOMAINS = \{[^\n]*\};/)}; ADMIN_TAB_DOMAINS;`,
    ) as Record<string, string>;
    return vm.runInNewContext(
      `${fnBody('adminTabVisible')}; adminTabVisible;`,
      {
        canNow: () => false,
        ADMIN_TAB_DOMAINS: domains,
        actingAs: 'e1',
        EMP_SESSION: true,
        S: { isOwner: codes === 'owner' },
        w18HasReportsPerm: () => hasCode('admin.reports'),
        wHostCanView: () => false,
        hasCode,
        hasAnyCode: (cs: string[]) => cs.some((c) => hasCode(c)),
        wBackupCanView: () => false,
        window: {},
      },
    ) as (tab: string) => boolean;
  }
  const cases: Array<[string, string]> = [
    ['roles', 'admin.roles'],
    ['settings', 'admin.config'],
    ['settings', 'admin.delivery_fees'],
    ['comm', 'subscriptions.manage'],
    ['log', 'admin.audit'],
    ['loyalty', 'admin.config'],
    ['joinreq', 'vendors.approve'],
    ['grants', 'admin.users'],
    ['ops', 'ops.view'],
    ['subscribers', 'subscriptions.view'],
    ['resprices', 'resources.create'],
    ['receipt-review', 'admin.reports'],
  ];
  it('كل تبويب يظهر بكوده الحقيقي ويختفي بدونه، والمالك دائمًا', () => {
    for (const [tab, code] of cases) {
      expect(makeTabVisible([code])(tab)).toBe(true);
      expect(makeTabVisible([])(tab)).toBe(false);
      expect(makeTabVisible('owner')(tab)).toBe(true);
    }
  });
  it('محتوى receipt-review/joinreq/grants بلا بوابة مالك-بس', () => {
    expect(fnBody('adminReceiptReview')).toContain("hasCode('admin.reports')");
    expect(html).not.toContain("guardOwnerOnly('اعتماد طلبات الانضمام')");
    expect(html).not.toContain("guardOwnerOnly('منح الصلاحيات وتغيير النشاط')");
  });
});

describe('owner-control — أفعال المال والرسوم والشركات بالأكواد', () => {
  it('لا نداء guardOwnerOnly باقيًا إلا مسح النشاط المدمر وأفعال الاشتراك بـsubscriptions.manage', () => {
    const calls = [...html.matchAll(/guardOwnerOnly\(/g)].length;
    // definition + w6AskDeleteVendor and its G3 override: DELETE
    // /vendors/:id became true owner-only destructive (2026-12-21),
    // so its UI entry is owner-guarded; nothing else may call it.
    expect(calls).toBe(3);
    expect(
      [...html.matchAll(/guardOwnerOnly\('([^']+)'\)/g)].map((m) => m[1]),
    ).toEqual(['مسح الأنشطة', 'مسح الأنشطة']);
    for (const fn of [
      'w4CreatePlan',
      'w4SubCashPaid',
      'w4GrantTrial',
      'w4ConfirmSubReceipt',
      'w4SubRecordPayment',
      'w4SubSuspend',
      'empCommMarkPaid',
    ]) {
      expect(fnBody(fn)).toMatch(
        /guardCode\('(subscriptions\.manage|employee_commissions\.manage)'/,
      );
    }
  });
  it('مصفوفة الرسوم مخفية بلا admin.delivery_fees وحارسها الكود لا orders', () => {
    expect(fnBody('w3FeeMatrixHTML')).toContain(
      "if(!hasCode('admin.delivery_fees')) return '';",
    );
    expect(fnBody('w3SaveMatrixAll')).toContain(
      "guardCode('admin.delivery_fees'",
    );
    expect(fnBody('w3DeleteMatrixCell')).toContain(
      "guardCode('admin.delivery_fees'",
    );
    expect(html).not.toContain("guardPerm('orders'");
  });
  it('قسم الشركات بـcouriers.manage/subscriptions.manage وأزراره بالأكواد', () => {
    const body = fnBody('w8CompaniesSectionHTML');
    expect(body).toContain(
      "hasAnyCode(['couriers.manage','subscriptions.manage'])",
    );
    expect(body).not.toContain('if(!S.isOwner)');
    expect(body).toContain("hasCode('couriers.manage')");
    expect(fnBody('w8SaveCompany')).toContain("guardCode('couriers.manage'");
    expect(fnBody('w8RecordCompanyPayment')).toContain(
      "guardCode('subscriptions.manage'",
    );
    expect(html).toContain('w8CompaniesSectionHTML()');
  });
  it('أزرار/معالجات المندوب والتوصيل بالأكواد', () => {
    expect(fnBody('w3ApproveCourier')).toContain(
      "guardCode('couriers.approve'",
    );
    expect(fnBody('toggleCourierAvailAdmin')).toContain(
      "guardCode('couriers.manage'",
    );
    expect(fnBody('w3AdminAssign')).toContain("guardCode('deliveries.assign'");
    expect(html).toContain("hasCode('couriers.delete')");
    expect(html).toContain("hasCode('deliveries.delete')");
    expect(html).toContain(
      "hasCode('deliveries.assign') && d.status==='accepted'",
    );
  });
});

describe('owner-control — صلاحيات مندوب الشركة كتالوج الفريق + merge-save', () => {
  it('الخيارات من permission-options، والاحتياطي محلي، والمجهول محفوظ', () => {
    type PermOption = { code: string; sensitive?: boolean };
    const opts = vm.runInNewContext(
      `${fnBody('i2CourierPermOptions')}; i2CourierPermOptions;`,
      {
        teamAllPermMetas: () => [
          { code: 'orders.view', label: 'عرض الطلبات', cats: ['transport'] },
        ],
        teamPermRelevant: () => true,
        teamLabelForCode: (c: string) => c,
      },
    ) as (bizId: string, current: string[], catalogue: unknown) => PermOption[];
    const fromCatalogue = opts(
      'b1',
      ['legacy.unknown_code'],
      [
        {
          code: 'refunds.view',
          labelAr: 'عرض الاستردادات',
          moneySensitive: true,
        },
      ],
    );
    expect(fromCatalogue.map((o) => o.code)).toEqual([
      'refunds.view',
      'legacy.unknown_code',
    ]);
    expect(fromCatalogue[0].sensitive).toBe(true);
    const fallback = opts('b1', [], null).map((o) => o.code);
    expect(fallback).toContain('deliveries.view');
    expect(fallback).toContain('deliveries.assign'.replace('assign', 'accept'));
    expect(fallback.length).toBeGreaterThan(5);
    expect(fnBody('i2CourierPerms')).toContain('/team/permission-options');
    const save = fnBody('i2SaveCourierPerms');
    expect(save).toContain('codes.indexOf(code) < 0');
    expect(save).toContain('merge-save');
    expect(save).not.toContain(
      "['orders.view','deliveries.view','deliveries.assign','products.view','vendor_team.manage']",
    );
  });
});
