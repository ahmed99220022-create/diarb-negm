// Unit tests for the role permission map <-> code-array conversion
// (fix round 15 follow-up, B15-6). Pure functions — no Nest, no DB.
import {
  normalizeRolePermissions,
  rolePermissionsFromMap,
  rolePermissionsToMap,
  isGrantablePermission,
  roleCan,
  roleMatrixTickCount,
  dashboardCounterVisibility,
  mergeRolePermissionsFromMap,
  STAFF_ROLE_DEFS,
  VENDOR_RECEPTIONIST_PERMISSIONS,
} from './role-permissions';
import { ADMIN_PERMISSIONS, TEAM_GRANTABLE_PERMISSIONS } from './rbac';

describe('role permissions — map to code array', () => {
  it('r/w/a/d/m ticks expand to the documented codes', () => {
    expect(
      rolePermissionsFromMap({
        orders: { r: 1, w: 1, a: 0, d: 0, m: 0 },
        bookings: { r: 0, w: 0, a: 1, d: 1, m: 0 },
        ads: { r: 0, w: 0, a: 0, d: 0, m: 1 },
      }),
    ).toEqual([
      'ads.manage',
      'bookings.approve',
      'bookings.delete',
      'orders.create',
      'orders.update',
      'orders.view',
    ]);
  });
  it('a full code (no action suffix) maps its r tick to itself', () => {
    expect(
      rolePermissionsFromMap({
        'admin.reports': { r: 1, w: 1, a: 1, d: 1, m: 1 },
        'tickets.assign': { r: 1, w: 0, a: 0, d: 0, m: 0 },
      }),
    ).toEqual(['admin.reports', 'tickets.assign']);
  });
  it('an empty map / null is an empty permission set', () => {
    expect(rolePermissionsFromMap({})).toEqual([]);
    expect(rolePermissionsFromMap(null)).toEqual([]);
    expect(rolePermissionsFromMap(undefined)).toEqual([]);
  });
  it('an array passes through sorted + de-duplicated', () => {
    expect(
      normalizeRolePermissions(['orders.view', 'orders.view', 'bookings.view']),
    ).toEqual(['bookings.view', 'orders.view']);
  });
  it('a blank code is an error, never a silent drop', () => {
    expect(() => normalizeRolePermissions(['orders.view', '  '])).toThrow();
    expect(() => normalizeRolePermissions(42)).toThrow();
  });
  it('عمولة الموظف (Ahmed 2026-12-08 19:01): employee_commissions.view/manage قابلتان للمنح', () => {
    expect(normalizeRolePermissions(['employee_commissions.view'])).toEqual([
      'employee_commissions.view',
    ]);
    expect(
      normalizeRolePermissions([
        'employee_commissions.manage',
        'employee_commissions.view',
      ]),
    ).toEqual(['employee_commissions.manage', 'employee_commissions.view']);
  });
});

describe('role permissions — code array to map (round-trip)', () => {
  it('every code the codebase uses round-trips', () => {
    const codes = [
      'orders.view',
      'orders.create',
      'orders.update',
      'orders.approve',
      'orders.delete',
      'ads.manage',
      'admin.reports',
      'tickets.assign',
      'vendors.approve',
      'refunds.view',
      'wallet.view',
    ];
    const back = rolePermissionsFromMap(rolePermissionsToMap(codes));
    expect(back).toEqual([...codes].sort());
  });
  it('the staff role sets survive the round-trip', () => {
    const content = [
      'orders.view',
      'bookings.view',
      'products.view',
      'vendors.view',
      'categories.view',
      'ads.view',
      'ads.manage',
      'badges.view',
      'tickets.view',
      'notifications.view',
      'myorders.view',
      'deliveries.view',
      'addresses.manage',
      'hall-pricing.view',
      'viewing.view',
    ];
    expect(rolePermissionsFromMap(rolePermissionsToMap(content))).toEqual(
      [...content].sort(),
    );
  });
});

describe('role permissions — F13/F14 can() from the stored arrays', () => {
  const byName = new Map(STAFF_ROLE_DEFS.map((d) => [d.name, d.permissions]));
  const content = byName.get('role-content')!;
  const accountant = byName.get('role-accountant')!;
  const support = byName.get('role-support')!;

  it('the accountant may NOT approve payments (F14 contradiction)', () => {
    expect(roleCan(accountant, 'payments', 'a')).toBe(false);
    expect(roleCan(accountant, 'payments', 'approve')).toBe(false);
    expect(accountant.some((c) => c.startsWith('payments.'))).toBe(false);
  });
  it('the accountant reads the income statement and period comparison but cannot manage them (budget)', () => {
    expect(roleCan(accountant, 'budget', 'r')).toBe(true);
    expect(roleCan(accountant, 'budget', 'view')).toBe(true);
    expect(roleCan(accountant, 'budget', 'm')).toBe(false);
    expect(roleCan(accountant, 'budget', 'manage')).toBe(false);
    // budget خارج المجالات الثمانية: حفظ المصفوفة لا يمسحه أبدًا.
    expect(roleMatrixTickCount(['budget.view', 'budget.manage'])).toBe(0);
    expect(
      mergeRolePermissionsFromMap(['budget.view'], {
        orders: { r: 1, w: 0, a: 0, d: 0, m: 0 },
      }),
    ).toContain('budget.view');
  });
  it('the content manager may NOT approve payments or edit categories', () => {
    expect(roleCan(content, 'payments', 'a')).toBe(false);
    // The live matrix shows cats read-only for role-content; the old
    // local frontend seed wrongly said cats write — the stored array
    // is the truth and it holds categories.view only.
    expect(roleCan(content, 'cats', 'w')).toBe(false);
    expect(roleCan(content, 'cats', 'r')).toBe(true);
  });
  it('manage expands to every action in its domain; view is read-only', () => {
    expect(roleCan(content, 'ads', 'a')).toBe(true);
    expect(roleCan(content, 'ads', 'd')).toBe(true);
    expect(roleCan(content, 'ads', 'w')).toBe(true);
    expect(roleCan(content, 'ads', 'r')).toBe(true);
    // Codebase convention (serverCan / _rolePerms): x.manage implies
    // every action in domain x — so tickets.manage also approves.
    expect(roleCan(support, 'tickets', 'a')).toBe(true);
    expect(roleCan(support, 'tickets', 'w')).toBe(true);
    // …while a bare view grants nothing else.
    expect(roleCan(support, 'orders', 'a')).toBe(false);
    expect(roleCan(support, 'orders', 'w')).toBe(false);
    expect(roleCan(support, 'orders', 'd')).toBe(false);
  });
  it('the owner wildcard allows everything; an empty set allows nothing', () => {
    expect(roleCan(['*'], 'payments', 'a')).toBe(true);
    expect(roleCan([], 'orders', 'r')).toBe(false);
  });
  it('payment approval needs a real confirmation code, never a payments.* tick', () => {
    expect(roleCan(['orders.confirm_payment'], 'payments', 'a')).toBe(true);
    expect(roleCan(['payments.approve'], 'payments', 'a')).toBe(true);
    expect(roleCan(['payments.view'], 'payments', 'a')).toBe(false);
  });
});

describe('role permissions — F13a matrix tick counts match the audit', () => {
  it('stored length vs matrix ticks: 7/4, 15/8, 16/4, 14/3', () => {
    expect(VENDOR_RECEPTIONIST_PERMISSIONS.length).toBe(7);
    expect(roleMatrixTickCount(VENDOR_RECEPTIONIST_PERMISSIONS)).toBe(4);
    const byName = new Map(STAFF_ROLE_DEFS.map((d) => [d.name, d.permissions]));
    expect(byName.get('role-content')!.length).toBe(15);
    expect(roleMatrixTickCount(byName.get('role-content')!)).toBe(8);
    // المحاسب 16: 14 القديمة + budget.view + expenses.view (قراءة
    // فقط — خانات المصفوفة 4 كما قبل: النطاقان خارج المجالات الثمانية).
    expect(byName.get('role-accountant')!.length).toBe(16);
    expect(roleMatrixTickCount(byName.get('role-accountant')!)).toBe(4);
    expect(byName.get('role-support')!.length).toBe(14);
    expect(roleMatrixTickCount(byName.get('role-support')!)).toBe(3);
  });
  it('manage counts as four ticks, create+update as one write tick', () => {
    expect(roleMatrixTickCount(['ads.manage'])).toBe(4);
    expect(roleMatrixTickCount(['ads.create', 'ads.update'])).toBe(1);
    expect(
      roleMatrixTickCount([
        'ads.view',
        'ads.create',
        'ads.approve',
        'ads.delete',
      ]),
    ).toBe(4);
  });
  it('the accountant reads the budget and the expenses, but manages neither', () => {
    const accountant = STAFF_ROLE_DEFS.find(
      (d) => d.name === 'role-accountant',
    )!.permissions;
    expect(accountant).toContain('budget.view');
    expect(accountant).toContain('expenses.view');
    expect(accountant).not.toContain('budget.manage');
    expect(accountant).not.toContain('expenses.manage');
    expect(roleCan(accountant, 'budget', 'r')).toBe(true);
    expect(roleCan(accountant, 'expenses', 'r')).toBe(true);
    expect(roleCan(accountant, 'budget', 'm')).toBe(false);
  });
  it('a map save preserves budget/expenses view codes (outside the matrix)', () => {
    const accountant = STAFF_ROLE_DEFS.find(
      (d) => d.name === 'role-accountant',
    )!.permissions;
    const merged = mergeRolePermissionsFromMap(accountant, {
      orders: { r: 1, w: 0, a: 0, d: 0, m: 0 },
    });
    expect(merged).toContain('budget.view');
    expect(merged).toContain('expenses.view');
    expect(merged).toContain('admin.reports');
  });
  it('codes outside the eight matrix domains add no ticks', () => {
    expect(
      roleMatrixTickCount(['admin.reports', 'tickets.view', 'tasks.manage']),
    ).toBe(0);
    expect(roleMatrixTickCount(['*'])).toBe(32);
  });
});

describe('role permissions — F16 dashboard counter visibility', () => {
  it('orders/bookings view unlocks the true counts; users needs admin.reports', () => {
    expect(dashboardCounterVisibility(VENDOR_RECEPTIONIST_PERMISSIONS)).toEqual(
      { users: false, orders: true, bookings: true },
    );
    const accountant = STAFF_ROLE_DEFS.find(
      (d) => d.name === 'role-accountant',
    )!.permissions;
    expect(dashboardCounterVisibility(accountant)).toEqual({
      users: true,
      orders: true,
      bookings: true,
    });
    expect(dashboardCounterVisibility([])).toEqual({
      users: false,
      orders: false,
      bookings: false,
    });
    expect(dashboardCounterVisibility(['*'])).toEqual({
      users: true,
      orders: true,
      bookings: true,
    });
  });
});

describe('role permissions — matrix save must not strip invisible powers', () => {
  it('a map save preserves codes the matrix cannot express', () => {
    const accountant = STAFF_ROLE_DEFS.find(
      (d) => d.name === 'role-accountant',
    )!.permissions;
    // The owner only toggles the orders read tick; admin.reports,
    // refunds.view and the rest must survive untouched.
    const merged = mergeRolePermissionsFromMap(accountant, {
      orders: { r: 1, w: 0, a: 0, d: 0, m: 0 },
    });
    expect(merged).toContain('admin.reports');
    expect(merged).toContain('refunds.view');
    // مصروفات متكررة: budget.view خارج الثمانية فيُحفظ كما هو.
    expect(merged).toContain('budget.view');
    expect(merged).toContain('orders.view');
    expect(merged).not.toContain('orders.create');
  });
  it('a map save re-expresses matrix-domain codes (untick drops them)', () => {
    const merged = mergeRolePermissionsFromMap(
      ['orders.view', 'bookings.view', 'tickets.view'],
      {
        orders: { r: 0, w: 0, a: 0, d: 0, m: 0 },
        bookings: { r: 1, w: 0, a: 0, d: 0, m: 0 },
      },
    );
    expect(merged).toEqual(['bookings.view', 'tickets.view']);
  });
  it('a map patch drops a matrix domain it omits (F15 B15-6) while keeping non-matrix codes', () => {
    // The map names orders only: bookings is a matrix domain, so its
    // codes are emptied; admin.reports is outside the eight domains,
    // so it survives untouched (the landmine fix still holds).
    const merged = mergeRolePermissionsFromMap(
      ['orders.view', 'orders.create', 'bookings.view', 'admin.reports'],
      { orders: { r: 1, w: 1, a: 0, d: 0, m: 0 } },
    );
    expect(merged).toEqual([
      'admin.reports',
      'orders.create',
      'orders.update',
      'orders.view',
    ]);
  });
  it('special-suffix codes survive even in matrix domains', () => {
    const merged = mergeRolePermissionsFromMap(
      ['orders.view', 'orders.confirm_payment'],
      { orders: { r: 0, w: 0, a: 0, d: 0, m: 0 } },
    );
    expect(merged).toEqual(['orders.confirm_payment']);
  });
  it('an invalid map still throws instead of silently dropping', () => {
    expect(() =>
      mergeRolePermissionsFromMap([], { 'foo.view': { r: 1 } }),
    ).toThrow(/ماينفعش تتاخد لدور مخصص/);
  });
  it('an explicit empty map clears the role (same contract as permsOf)', () => {
    expect(
      mergeRolePermissionsFromMap(['orders.view', 'admin.reports'], {}),
    ).toEqual([]);
  });
});
describe('role permissions — R35 whitelist (D-65)', () => {
  it('تفويض كامل (2026-12-10): admin.* قابلة للمنح، و* وحدها لا', () => {
    for (const ok of [
      'admin.users',
      'admin.config',
      'admin.roles',
      'admin.audit',
      'admin.delivery_fees',
      'admin.reset',
      'admin.seed_demo',
      'admin.storage',
    ]) {
      expect(isGrantablePermission(ok)).toBe(true);
    }
    for (const bad of [
      '*',
      'admin.view',
      'vendors.frobnicate',
      'foo.view',
      'orders.execute',
      'payments.frobnicate',
    ]) {
      expect(isGrantablePermission(bad)).toBe(false);
      expect(() => normalizeRolePermissions([bad])).toThrow(
        /ماينفعش تتاخد لدور مخصص/,
      );
    }
  });
  it('the editor map path accepts granted admin.* (تفويض كامل)', () => {
    expect(rolePermissionsFromMap({ 'admin.users': { r: 1 } })).toContain(
      'admin.users',
    );
    expect(rolePermissionsFromMap({ 'admin.config': { r: 1 } })).toContain(
      'admin.config',
    );
  });
  it('R1-D401 + Ahmed 2026-12-15: coupons.manage قابلة للمنح لدور منصة ولفريق التاجر (نشاطه بس)', () => {
    expect(isGrantablePermission('coupons.manage')).toBe(true);
    expect(normalizeRolePermissions(['coupons.manage'])).toEqual([
      'coupons.manage',
    ]);
    expect(
      rolePermissionsFromMap({ coupons: { r: 0, w: 0, a: 0, d: 0, m: 1 } }),
    ).toEqual(['coupons.manage']);
    // Own-activity delegation: the vendor grants ANY own-activity
    // permission to his own employees, scoped to his activity.
    for (const p of [
      'coupons.manage',
      'refunds.execute',
      'ads.manage',
      'ads.delete',
    ]) {
      expect(TEAM_GRANTABLE_PERMISSIONS.has(p)).toBe(true);
    }
    // Platform codes stay withheld from vendor teams.
    for (const p of [
      'admin.config',
      'admin.reports',
      'subscriptions.manage',
      'vendors.manage',
    ]) {
      expect(TEAM_GRANTABLE_PERMISSIONS.has(p)).toBe(false);
    }
  });
  it('R2-D501: حفظ المصفوفة لا يمسح أي كود مخزن، والمنح/السحب من الشاشة يعملان', () => {
    // حفظ خانة أخرى (ads) بخريطة لا تذكر الكوبونات: لا مسح صامت لأي كود
    const kept = mergeRolePermissionsFromMap(
      [
        'ads.view',
        'coupons.manage',
        'couriers.manage',
        'orders.view',
        'reviews.manage',
      ],
      {
        ads: { r: 1, w: 1, a: 0, d: 0, m: 0 },
        orders: { r: 1, w: 0, a: 0, d: 0, m: 0 },
      },
    );
    expect(kept).toEqual(
      expect.arrayContaining([
        'coupons.manage',
        'couriers.manage',
        'reviews.manage',
      ]),
    );
    // منح من المصفوفة: خانة «إدارة» في صف الكوبونات
    const granted = mergeRolePermissionsFromMap(
      ['orders.view', 'reviews.manage'],
      {
        orders: { r: 1, w: 0, a: 0, d: 0, m: 0 },
        coupons: { r: 0, w: 0, a: 0, d: 0, m: 1 },
      },
    );
    expect(granted).toEqual([
      'coupons.manage',
      'orders.view',
      'reviews.manage',
    ]);
    // سحب من المصفوفة: صف كوبونات مذكور صراحةً بلا خانة إدارة
    const revoked = mergeRolePermissionsFromMap(
      ['coupons.manage', 'orders.view', 'reviews.manage'],
      {
        orders: { r: 1, w: 0, a: 0, d: 0, m: 0 },
        coupons: { r: 0, w: 0, a: 0, d: 0, m: 0 },
      },
    );
    expect(revoked).toEqual(['orders.view', 'reviews.manage']);
    // كود كامل مذكور كمفتاح يُسحب بخانته، والغائب عن الخريطة يُحفظ
    expect(
      mergeRolePermissionsFromMap(['admin.reports', 'orders.view'], {
        orders: { r: 1, w: 0, a: 0, d: 0, m: 0 },
        'admin.reports': { r: 0, w: 0, a: 0, d: 0, m: 0 },
      }),
    ).toEqual(['orders.view']);
    expect(
      mergeRolePermissionsFromMap(['admin.reports', 'orders.view'], {
        orders: { r: 1, w: 0, a: 0, d: 0, m: 0 },
      }),
    ).toContain('admin.reports');
    // عدّاد الخانات: coupons.manage خانة واحدة، وroleCan يفتح أفعالها
    expect(roleMatrixTickCount(['coupons.manage'])).toBe(1);
    expect(roleCan(['coupons.manage'], 'coupons', 'm')).toBe(true);
    expect(roleCan(['coupons.manage'], 'coupons', 'w')).toBe(true);
    expect(roleCan(['coupons.manage'], 'coupons', 'd')).toBe(true);
    expect(roleCan([], 'coupons', 'm')).toBe(false);
  });
  it('R1-D401: كل صلاحيات المالك (ADMIN_PERMISSIONS) قابلة للمنح، و* وحدها لا', () => {
    for (const c of ADMIN_PERMISSIONS) {
      expect(isGrantablePermission(c)).toBe(true);
    }
    expect(isGrantablePermission('*')).toBe(false);
  });
  it('budget/expenses view+manage are grantable; invented suffixes are not', () => {
    for (const c of [
      'budget.view',
      'budget.manage',
      'expenses.view',
      'expenses.manage',
    ]) {
      expect(isGrantablePermission(c)).toBe(true);
    }
    for (const bad of [
      'budget.frobnicate',
      'expenses.frobnicate',
      'budget.view2',
    ]) {
      expect(isGrantablePermission(bad)).toBe(false);
      expect(() => normalizeRolePermissions([bad])).toThrow(
        /ماينفعش تتاخد لدور مخصص/,
      );
    }
  });
  it('every seeded staff-role code and every guard code is grantable', () => {
    const codes = [
      'orders.view',
      'bookings.view',
      'products.view',
      'vendors.view',
      'categories.view',
      'ads.view',
      'ads.manage',
      'badges.view',
      'tickets.view',
      'tickets.manage',
      'tickets.assign',
      'tasks.manage',
      'ops.view',
      'notifications.view',
      'myorders.view',
      'deliveries.view',
      'addresses.manage',
      'hall-pricing.view',
      'viewing.view',
      'subscriptions.view',
      'refunds.view',
      'admin.reports',
      'wallet.view',
      'budget.view',
      'budget.manage',
      'expenses.view',
      'expenses.manage',
      'orders.cancel',
      'bookings.cancel',
      'deliveries.accept',
      'deliveries.assign',
      'deliveries.update_status',
      'jobs.apply',
      'orders.confirm_payment',
      'bookings.confirm_payment',
      'refunds.cash_proof',
      'refunds.execute',
      'vendors.update_own',
      'vendors.approve',
      'couriers.approve',
      'subscriptions.manage',
      'orders.delete',
      'bookings.delete',
      'tickets.delete',
      'categories.manage',
      'employees.manage',
      'departments.manage',
      'service_requests.manage',
      'vendor_team.manage',
      'resources.create',
      // مصروفات الشركة (Ahmed 2026-12-08 20:34): النطاق لازم يتسجل
      // هنا وإلا المالك مش هيقدر يمنح الصلاحيتين لأي دور (فجوة
      // عمولة الموظف — القائمة البيضاء كانت ترفضهما بـ 400).
      'expenses.view',
      'expenses.manage', // قائمة الدخل (2026-12-08): budget.view للعرض، budget.manage للإدارة.
      // مقارنة الفترات (2026-12-08): budget.view للعرض، budget.manage للإدارة.
      // ميزانية الشركة (التدفق النقدي/قائمة الدخل): view للعرض،
      // manage لإدارة التكاليف — وإلا لا يقدر المالك على منحهما.
      // ميزانية الشركة (شريحة المستحقات): العرض والإدارة قابلان للمنح.
      'expenses.view',
      'expenses.manage',
      // الميزانية التخطيطية (شريحة 6، 2026-12-08): نفس الفجوة —
      // بلا تسجيل النطاق هنا يرفض منح budget.view/manage بـ 400.
      // مصروفات متكررة (شريحة الميزانية 7/8): نفس الفجوة — نطاق
      // budget لازم يتسجل وإلا 400 عند منح budget.view/manage.
      'budget.view',
      'budget.manage',
    ];
    for (const c of codes) expect(isGrantablePermission(c)).toBe(true);
    expect(normalizeRolePermissions(codes)).toEqual([...new Set(codes)].sort());
  });
  it('budget.view is grantable, budget.manage is grantable, budget.frobnicate is not', () => {
    expect(isGrantablePermission('budget.view')).toBe(true);
    expect(isGrantablePermission('budget.manage')).toBe(true);
    expect(isGrantablePermission('budget.frobnicate')).toBe(false);
    // المحاسب يحمل budget.view قراءةً فقط — بلا budget.manage.
    const accountant = STAFF_ROLE_DEFS.find(
      (d) => d.name === 'role-accountant',
    )!.permissions;
    expect(accountant).toContain('budget.view');
    expect(accountant).not.toContain('budget.manage');
  });
  it('the editor legacy local domains stay storable (inert, as today)', () => {
    expect(
      rolePermissionsFromMap({
        merchants: { r: 1, w: 1, a: 0, d: 0 },
        cats: { r: 1, w: 0, a: 0, d: 0 },
        subs: { r: 1, w: 0, a: 0, d: 0 },
        payments: { r: 1, w: 0, a: 0, d: 0 },
        marketing: { r: 0, w: 0, a: 0, d: 0 },
      }),
    ).toEqual([
      'cats.view',
      'merchants.create',
      'merchants.update',
      'merchants.view',
      'payments.view',
      'subs.view',
    ]);
  });
});

describe('role permissions — stale orders (2026-12-09)', () => {
  it('stale_orders.cancel is grantable to a custom role (owner-granted only)', () => {
    expect(isGrantablePermission('stale_orders.cancel')).toBe(true);
    // No other action may be invented on the stale_orders domain.
    expect(isGrantablePermission('stale_orders.view')).toBe(true);
    expect(isGrantablePermission('stale_orders.manage')).toBe(true);
    expect(isGrantablePermission('stale_orders.frobnicate')).toBe(false);
    expect(isGrantablePermission('stale_orders.delete')).toBe(true);
  });
  it('the editor map round-trips the stale_orders.cancel full-code row exactly as the frontend sends it', () => {
    // The frontend role editor sends full code 'stale_orders.cancel'
    // (r -> itself) — see PERM_DOMAINS, same pattern as hosting.pay.
    expect(
      rolePermissionsFromMap({
        'stale_orders.cancel': { r: 1, w: 1, a: 1, d: 1, m: 1 },
      }),
    ).toEqual(['stale_orders.cancel']);
    expect(
      rolePermissionsFromMap(rolePermissionsToMap(['stale_orders.cancel'])),
    ).toEqual(['stale_orders.cancel']);
  });
});

describe('role permissions — hosting panel (2026-12-08)', () => {
  it('hosting.view and hosting.pay are grantable to a custom role', () => {
    expect(isGrantablePermission('hosting.view')).toBe(true);
    expect(isGrantablePermission('hosting.pay')).toBe(true);
    expect(isGrantablePermission('hosting.manage')).toBe(true);
    // 'pay' is NOT a generic action: no other domain may invent it.
    expect(isGrantablePermission('orders.pay')).toBe(false);
    expect(isGrantablePermission('hosting.delete')).toBe(true);
    expect(isGrantablePermission('hosting.frobnicate')).toBe(false);
  });
  it('the editor map round-trips hosting rows exactly as the frontend sends them', () => {
    // The frontend role editor sends domain 'hosting' (r -> view) and
    // full code 'hosting.pay' (r -> itself) — see PERM_DOMAINS.
    expect(
      rolePermissionsFromMap({
        hosting: { r: 1, w: 0, a: 0, d: 0, m: 0 },
        'hosting.pay': { r: 1, w: 1, a: 1, d: 1, m: 1 },
      }),
    ).toEqual(['hosting.pay', 'hosting.view']);
    expect(
      rolePermissionsFromMap(
        rolePermissionsToMap(['hosting.view', 'hosting.pay']),
      ),
    ).toEqual(['hosting.pay', 'hosting.view']);
  });
  it('roleCan distinguishes view from pay', () => {
    expect(roleCan(['hosting.view'], 'hosting', 'r')).toBe(true);
    expect(roleCan(['hosting.view'], 'hosting', 'pay')).toBe(false);
    expect(roleCan(['hosting.pay'], 'hosting', 'pay')).toBe(true);
    expect(roleCan(['hosting.pay'], 'hosting', 'r')).toBe(false);
  });
  it('a matrix save never strips hosting codes (outside the eight domains)', () => {
    const kept = mergeRolePermissionsFromMap(
      ['hosting.view', 'hosting.pay', 'orders.view'],
      { orders: { r: 0, w: 0, a: 0, d: 0, m: 0 } },
    );
    expect(kept).toEqual(['hosting.pay', 'hosting.view']);
  });
});
