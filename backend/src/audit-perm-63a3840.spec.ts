// Audit 2026-12-14 (candidate 63a3840) — permissions isolation:
// employees / vendors / couriers / delivery companies / owner,
// reports isolation, hierarchy (sequence) protection.
// Defects fixed:
//  1. admin.reports (accountant, financial read) also moderated user
//     reports (ban ads / disable vendors). Split user_reports.view/manage.
//  2. Scoped merchant employee + subscriptions.manage/vendors.manage/
//     *.delete with NO vendor target read platform-wide lists/ledgers
//     (guard passed when no vendor resolved).
//  3. Scoped admin.reports read platform bookings/revenue/dues/CSV
//     and platform user counter; finance budget.* scoped -> all.
//  4. Hierarchy: granted employee could suspend/reject/delete his
//     manager's vendor/courier/company and action reports on it.
import * as fs from 'fs';
import * as path from 'path';
import {
  PermissionsGuard,
  isPlatformOnlyPermission,
  SCOPED_NO_TARGET_PLATFORM_PERMISSIONS,
} from './rbac';
import { isGrantablePermission, STAFF_ROLE_DEFS } from './role-permissions';
import { ReportsService } from './reports/reports.module';

const SCOPE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ORDER_MINE = '44444444-4444-4444-8444-444444444444';
const ROLE_PERMS = [
  'orders.view',
  'orders.delete',
  'vendors.manage',
  'subscriptions.manage',
  'admin.reports',
  'user_reports.view',
  'user_reports.manage',
  'budget.view',
];

function mockDs(opts: { scoped?: boolean; perms?: string[] } = {}) {
  const scoped = opts.scoped !== false;
  const userRow = {
    id: 'u-staff',
    status: 'active',
    role: 'customer',
    customRoleId: 'role-1',
    scopeVendorId: scoped ? SCOPE : null,
  };
  const vendors: Record<string, any> = {
    [SCOPE]: { id: SCOPE, ownerId: 'u-merchant' },
    [OTHER]: { id: OTHER, ownerId: 'u-other' },
  };
  const repos: Record<string, any> = {
    User: { findOne: async () => userRow },
    Employee: { findOne: async () => null },
    Vendor: {
      count: async () => 0,
      findOne: async (q: any) => vendors[q?.where?.id] ?? null,
      find: async () => [],
    },
    Courier: { count: async () => 0, findOne: async () => null },
    RoleEntity: {
      find: async () => [],
      findOne: async (q: any) =>
        q?.where?.id === 'role-1'
          ? {
              id: 'role-1',
              name: 'scoped-role',
              permissions: opts.perms ?? ROLE_PERMS,
            }
          : null,
    },
    VendorTeamMember: { findOne: async () => null, find: async () => [] },
    Order: {
      findOne: async (q: any) =>
        q?.where?.id === ORDER_MINE
          ? { id: ORDER_MINE, vendorId: OTHER, userId: 'u-staff' }
          : null,
    },
  };
  return {
    getRepository: (e: any) =>
      repos[e.name] ?? {
        findOne: async () => null,
        find: async () => [],
        count: async () => 0,
      },
  } as any;
}

async function runGuard(required: string[], req: any = {}, opts: any = {}) {
  const reflector = { getAllAndOverride: () => required } as any;
  const ctx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({
        user: { id: 'u-staff', role: 'customer' },
        params: {},
        query: {},
        ...req,
      }),
    }),
  } as any;
  return new PermissionsGuard(reflector, mockDs(opts)).canActivate(ctx);
}

describe('audit-perm — scoped no-target platform surfaces', () => {
  it('subscriptions.manage with no vendor target is 403 for scoped, passes on scope', async () => {
    await expect(runGuard(['subscriptions.manage'], {})).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      runGuard(['subscriptions.manage'], { params: { vendorId: SCOPE } }),
    ).resolves.toBe(true);
    await expect(
      runGuard(['subscriptions.manage'], { params: { vendorId: OTHER } }),
    ).rejects.toMatchObject({ status: 403 });
    // unscoped platform staff keep platform-wide access
    await expect(
      runGuard(['subscriptions.manage'], {}, { scoped: false }),
    ).resolves.toBe(true);
  });

  it('vendors.manage / deletes with no target are 403; list reads still pass', async () => {
    await expect(runGuard(['vendors.manage'], {})).rejects.toMatchObject({
      status: 403,
    });
    await expect(runGuard(['orders.delete'], {})).rejects.toMatchObject({
      status: 403,
    });
    await expect(runGuard(['orders.view'], {})).resolves.toBe(true);
    expect(
      SCOPED_NO_TARGET_PLATFORM_PERMISSIONS.has('subscriptions.manage'),
    ).toBe(true);
  });

  it('own customer order does not unlock orders.delete at another vendor', async () => {
    await expect(
      runGuard(['orders.delete'], { params: { id: ORDER_MINE } }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(['orders.view'], { params: { id: ORDER_MINE } }),
    ).resolves.toBe(true);
  });
});

describe('audit-perm — user reports split from financial reports', () => {
  it('accountant (admin.reports only) cannot list/action user reports', async () => {
    const accountant = STAFF_ROLE_DEFS.find(
      (r) => r.name === 'role-accountant',
    )!;
    expect(accountant.permissions).toContain('admin.reports');
    expect(accountant.permissions).not.toContain('user_reports.view');
    expect(accountant.permissions).not.toContain('user_reports.manage');
    await expect(
      runGuard(
        ['user_reports.view'],
        {},
        { scoped: false, perms: accountant.permissions },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['user_reports.manage'],
        {},
        { scoped: false, perms: accountant.permissions },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('granted unscoped moderator passes; scoped holder is platform-denied; codes grantable', async () => {
    await expect(
      runGuard(['user_reports.manage'], {}, { scoped: false }),
    ).resolves.toBe(true);
    await expect(runGuard(['user_reports.view'], {})).rejects.toMatchObject({
      status: 403,
    });
    expect(isGrantablePermission('user_reports.view')).toBe(true);
    expect(isGrantablePermission('user_reports.manage')).toBe(true);
    expect(isPlatformOnlyPermission('user_reports.manage')).toBe(true);
    expect(isPlatformOnlyPermission('employee_commissions.manage')).toBe(true);
    expect(isPlatformOnlyPermission('hosting.pay')).toBe(true);
  });

  it('report action on own vendor / manager vendor is 403', async () => {
    const report = {
      id: '99999999-9999-4999-8999-999999999999',
      no: 'RP-1',
      kind: 'content',
      targetId: OTHER,
      targetLabel: 'x',
      reason: 'r',
      reporterId: 'u-cust',
      reporterName: 'c',
      status: 'new',
    };
    const mk = (ownerId: string, teamRows: any[]) =>
      new ReportsService(
        {} as any,
        { findOne: async () => ({ ...report }) } as any,
        { findOne: async () => null } as any,
        {
          findOne: async () => ({ id: OTHER, ownerId, nameAr: 'نشاط' }),
        } as any,
        { findOne: async () => null, find: async () => [] } as any,
        {} as any,
        {} as any,
        {
          getRepository: (e: any) =>
            ({
              User: {
                findOne: async (q: any) => ({
                  id: q.where.id,
                  role: 'customer',
                }),
              },
              VendorTeamMember: { find: async () => teamRows },
              Vendor: { find: async () => [{ id: OTHER, ownerId }] },
              Employee: { findOne: async () => null },
            })[e.name] ?? { findOne: async () => null, find: async () => [] },
        } as any,
        {} as any,
      );
    await expect(
      mk('u-staff', []).actionReport(report.id, { id: 'u-staff' } as any, {
        action: 'disable',
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      mk('u-manager', [
        { vendorId: OTHER, userId: 'u-staff', status: 'active' },
      ]).actionReport(report.id, { id: 'u-staff' } as any, {
        action: 'disable',
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('audit-perm — reports/finance/company isolation wiring', () => {
  const src = (rel: string) =>
    fs.readFileSync(path.join(__dirname, rel), 'utf8');

  it('admin reports force scope (rows, headline, dues, users counter, CSV)', () => {
    const s = src('admin/admin.module.ts');
    expect(s).toContain('scopedReportOpts');
    expect(s).toContain('headlineVendorId: opts.__scopeVendorId ?? null');
    expect(s).toContain('vis.users && !scope');
    expect(s).toContain('duesSummary(eff.scopeVendorId ?? null)');
    // Phase8-A: CSV "today" window keeps the caller's report filters
    // (vendor/activity/customer/courier/company/time) AND still forces
    // the scoped caller — scope isolation must not regress to unfiltered.
    expect(s).toContain(
      'bookingsCounts({ ...opts, from: today, to: today }, caller)',
    );
    expect(s).toContain(
      "RequirePermissions('admin.reports') @Get('reports/bookings-counts')",
    );
  });

  it('finance scoped budget never resolves to platform-all', () => {
    const s = src('finance/finance.module.ts');
    expect(s).toContain(
      "p === 'budget.view' ||\n          p === 'budget.manage'",
    );
    expect(s).toContain(
      'if (\n      !eff.scopeVendorId &&\n      (eff.permissions.includes',
    );
  });

  it('delivery-company billing is vendor-confined; hierarchy guards present', () => {
    const people = src('people/people.module.ts');
    expect(people).toContain(
      "assertOwnerOrGrantedForVendor(this.ds, admin, c.vendorId ?? null, [\n        'subscriptions.manage',\n      ])",
    );
    expect(people).toContain('ممنوع تتصرف في حساب توصيل مديرك');
    expect(people).toContain('ممنوع تمسح شركة مديرك');
    expect(people).toContain('ممنوع توقف نشاط مديرك');
    expect(src('catalog/catalog.module.ts')).toContain(
      'ممنوع توقف أو ترفض نشاط مديرك',
    );
    expect(src('reports/reports.module.ts')).toContain(
      "RequirePermissions('user_reports.view')",
    );
    expect(src('reports/reports.module.ts')).not.toContain(
      "RequirePermissions('admin.reports')",
    );
  });

  it('frontend role editor can grant user_reports codes', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '../../frontend/index.html'),
      'utf8',
    );
    expect(html).toContain(
      'user_reports.view user_reports.manage user_reports.delete',
    );
    expect(html).toContain("['user_reports','بلاغات المستخدمين']");
  });
});
