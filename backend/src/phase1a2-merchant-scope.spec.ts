// Phase1A.2 slice A — merchant-employee scope (direct-ID security)
// + wfinActivationLabel render crash.
//
// Seeded evidence: staff 01000000002 (vendor_receptionist, scope =
// مطعم الشيف) saw NO activity in his panel despite scopeVendorId,
// while the same custom-role codes passed the route guard on ANY
// vendor's rows. Pins:
//  1. PermissionsGuard confines a scoped holder to his vendor
//     (param / query / :id row), own scope passes, earned
//     capacities (own vendor / team row / own customer row) pass.
//  2. assertOwnerOrGrantedForVendor / scopedStaffMayAccessVendor.
//  3. Auth sessionBinding carries the validated scope (login/me).
//  4. Settlements/coupons admin lists filter to the scope.
//  5. Frontend: panel resolves the scoped activity, staff tab
//     filtering, and wfinActivationLabel is defined early + guarded.
import * as fs from 'fs';
import * as path from 'path';
import {
  PermissionsGuard,
  assertOwnerOrGrantedForVendor,
  scopedStaffMayAccessVendor,
} from './rbac';
import { AuthService } from './auth/auth.module';
import { SettlementsService } from './settlements/settlements.module';
import { CouponsService } from './coupons/coupons.module';
import type { Reflector } from '@nestjs/core';
import type { ExecutionContext } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';

const SCOPE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ORDER_OTHER = '33333333-3333-4333-8333-333333333333';
const ORDER_MINE = '44444444-4444-4444-8444-444444444444';
const SUB_OTHER = '55555555-5555-4555-8555-555555555555';
const COUPON_PLATFORM = '66666666-6666-4666-8666-666666666666';
const ROLE_PERMS = [
  'orders.view',
  'bookings.view',
  'products.view',
  'vendors.view',
  'vendors.manage',
  'subscriptions.manage',
  'payments.view',
  'refunds.execute',
  'coupons.manage',
  'deliveries.view',
  'categories.manage',
  'employees.manage',
  'admin.users',
  'admin.reports',
];

type RepoQuery = { where?: { id?: string } };
function mockDs(opts: { scoped?: boolean } = {}): DataSource {
  const scoped = opts.scoped !== false;
  const userRow = {
    id: 'u-staff',
    status: 'active',
    role: 'vendor',
    customRoleId: '77777777-7777-4777-8777-777777777777',
    scopeVendorId: scoped ? SCOPE : null,
  };
  const vendors: Record<
    string,
    { id: string; ownerId: string; nameAr: string }
  > = {
    [SCOPE]: { id: SCOPE, ownerId: 'u-merchant', nameAr: 'مطعم الشيف' },
    [OTHER]: { id: OTHER, ownerId: 'u-other', nameAr: 'نشاط تاني' },
  };
  type RepoStub = {
    findOne?: (q?: RepoQuery) => Promise<unknown>;
    find?: () => Promise<unknown>;
    count?: () => Promise<number>;
  };
  const repos: Record<string, RepoStub> = {
    User: { findOne: () => Promise.resolve(userRow) },
    Employee: { findOne: () => Promise.resolve(null) },
    Vendor: {
      count: () => Promise.resolve(0),
      findOne: (q?: RepoQuery) =>
        Promise.resolve(vendors[q?.where?.id ?? ''] ?? null),
      find: () => Promise.resolve([]),
    },
    Courier: {
      count: () => Promise.resolve(0),
      findOne: () => Promise.resolve(null),
    },
    RoleEntity: {
      find: () => Promise.resolve([]),
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          q?.where?.id === '77777777-7777-4777-8777-777777777777'
            ? {
                id: '77777777-7777-4777-8777-777777777777',
                name: 'vendor_receptionist',
                permissions: ROLE_PERMS,
              }
            : null,
        ),
    },
    VendorTeamMember: {
      findOne: () => Promise.resolve(null),
      find: () => Promise.resolve([]),
    },
    Order: {
      findOne: (q?: RepoQuery) => {
        if (q?.where?.id === ORDER_OTHER)
          return Promise.resolve({
            id: ORDER_OTHER,
            vendorId: OTHER,
            userId: 'u-cust',
          });
        if (q?.where?.id === ORDER_MINE)
          return Promise.resolve({
            id: ORDER_MINE,
            vendorId: OTHER,
            userId: 'u-staff',
          });
        return Promise.resolve(null);
      },
    },
    Booking: { findOne: () => Promise.resolve(null) },
    BookableResource: { findOne: () => Promise.resolve(null) },
    Product: { findOne: () => Promise.resolve(null) },
    Subscription: {
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          q?.where?.id === SUB_OTHER
            ? { id: SUB_OTHER, vendorId: OTHER }
            : null,
        ),
    },
    SubscriptionPaymentReceipt: { findOne: () => Promise.resolve(null) },
    PaymentReceipt: { findOne: () => Promise.resolve(null) },
    AdCampaign: { findOne: () => Promise.resolve(null) },
    Job: { findOne: () => Promise.resolve(null) },
    ViewingRequest: { findOne: () => Promise.resolve(null) },
    Settlement: { findOne: () => Promise.resolve(null) },
    CommissionStatement: { findOne: () => Promise.resolve(null) },
    RefundRequest: { findOne: () => Promise.resolve(null) },
    ServiceRequest: { findOne: () => Promise.resolve(null) },
    JobApplication: { findOne: () => Promise.resolve(null) },
    Delivery: { findOne: () => Promise.resolve(null) },
    Coupon: {
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          q?.where?.id === COUPON_PLATFORM
            ? { id: COUPON_PLATFORM, vendorId: null }
            : null,
        ),
    },
    Review: { findOne: () => Promise.resolve(null) },
  };
  return {
    getRepository: (e: { name: string }) =>
      repos[e.name] ?? {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      },
  } as unknown as DataSource;
}

function guardCtx(required: string[], req: Record<string, unknown>) {
  const reflector = {
    getAllAndOverride: () => required,
  } as unknown as Reflector;
  return {
    reflector,
    ctx: {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext,
  };
}
function runGuard(
  required: string[],
  req: Record<string, unknown>,
  scoped = true,
) {
  const { reflector, ctx } = guardCtx(required, {
    user: { id: 'u-staff', role: 'vendor' },
    params: {},
    query: {},
    ...req,
  });
  const guard = new PermissionsGuard(reflector, mockDs({ scoped }));
  return guard.canActivate(ctx);
}

describe('Phase1A.2 — PermissionsGuard merchant-scope confinement', () => {
  it('direct vendorId param: other vendor 403, scoped vendor passes', async () => {
    await expect(
      runGuard(['vendors.manage'], { params: { vendorId: OTHER } }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(['vendors.manage'], { params: { vendorId: SCOPE } }),
    ).resolves.toBe(true);
  });

  it('direct :id vendor row: other vendor 403, scoped vendor passes', async () => {
    await expect(
      runGuard(['vendors.manage'], { params: { id: OTHER } }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(['vendors.manage'], { params: { id: SCOPE } }),
    ).resolves.toBe(true);
  });

  it('direct order ID of another vendor 403; own customer order passes', async () => {
    await expect(
      runGuard(['orders.view'], { params: { id: ORDER_OTHER } }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(['orders.view'], { params: { id: ORDER_MINE } }),
    ).resolves.toBe(true);
  });

  it('direct subscription ID of another vendor 403 (subscriptions.manage)', async () => {
    await expect(
      runGuard(['subscriptions.manage'], { params: { id: SUB_OTHER } }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('query vendorId (payments/vendor) other vendor 403, scope passes', async () => {
    await expect(
      runGuard(['payments.view'], { query: { vendorId: OTHER } }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(['payments.view'], { query: { vendorId: SCOPE } }),
    ).resolves.toBe(true);
  });

  it('platform-wide coupon is not the scoped activity (403)', async () => {
    await expect(
      runGuard(['coupons.manage'], { params: { id: COUPON_PLATFORM } }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('unscoped platform staff keep platform-wide access', async () => {
    await expect(
      runGuard(['vendors.manage'], { params: { vendorId: OTHER } }, false),
    ).resolves.toBe(true);
    await expect(
      runGuard(['orders.view'], { params: { id: ORDER_OTHER } }, false),
    ).resolves.toBe(true);
  });

  it('platform-management codes never ride along with a merchant scope', async () => {
    await expect(
      runGuard(['categories.manage'], { params: { id: SCOPE } }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(runGuard(['employees.manage'], {})).rejects.toMatchObject({
      status: 403,
    });
    await expect(runGuard(['admin.users'], {})).rejects.toMatchObject({
      status: 403,
    });
    // admin.reports stays available — finance scopes it to the vendor.
    await expect(runGuard(['admin.reports'], {})).resolves.toBe(true);
  });

  it('list route with no vendor target still passes (service filters)', async () => {
    await expect(runGuard(['orders.view'], {})).resolves.toBe(true);
  });
});

describe('Phase1A.2 — scoped helpers', () => {
  it('assertOwnerOrGrantedForVendor: scoped own passes, other 403', async () => {
    const ds = mockDs();
    await expect(
      assertOwnerOrGrantedForVendor(
        ds,
        { id: 'u-staff' } as AuthedUser,
        SCOPE,
        ['vendors.manage'],
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertOwnerOrGrantedForVendor(
        ds,
        { id: 'u-staff' } as AuthedUser,
        OTHER,
        ['vendors.manage'],
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('scopedStaffMayAccessVendor: perm + exact scope only', async () => {
    const ds = mockDs();
    await expect(
      scopedStaffMayAccessVendor(
        ds,
        { id: 'u-staff' } as AuthedUser,
        SCOPE,
        'orders.view',
      ),
    ).resolves.toBe(true);
    await expect(
      scopedStaffMayAccessVendor(
        ds,
        { id: 'u-staff' } as AuthedUser,
        OTHER,
        'orders.view',
      ),
    ).resolves.toBe(false);
    await expect(
      scopedStaffMayAccessVendor(
        ds,
        { id: 'u-staff' } as AuthedUser,
        SCOPE,
        'products.create',
      ),
    ).resolves.toBe(false);
  });
});

describe('Phase1A.2 — auth sessionBinding carries the scope', () => {
  function authSvc(
    opts: { roleName?: string; empStatus?: string | null } = {},
  ) {
    const user = {
      id: 'u-staff',
      role: 'vendor',
      status: 'active',
      customRoleId: '77777777-7777-4777-8777-777777777777',
      scopeVendorId: SCOPE,
    };
    const repo = (rows: unknown) => ({
      findOne: () => Promise.resolve(rows),
      find: () => Promise.resolve([]),
    });
    return new AuthService(
      repo(user) as never,
      repo(null) as never,
      repo(
        opts.empStatus
          ? { id: 'e1', accountStatus: opts.empStatus, jobTitle: 'x' }
          : null,
      ) as never,
      {
        findOne: (q?: RepoQuery) =>
          Promise.resolve(
            q?.where?.id === SCOPE
              ? {
                  id: SCOPE,
                  nameAr: 'مطعم الشيف',
                  ownerId: 'u-merchant',
                  status: 'approved',
                }
              : null,
          ),
        find: () => Promise.resolve([]),
      } as never,
      repo(null) as never,
      repo(null) as never,
      {
        findOne: () =>
          Promise.resolve({
            id: '77777777-7777-4777-8777-777777777777',
            name: opts.roleName ?? 'vendor_receptionist',
            permissions: ROLE_PERMS,
          }),
      } as never,
      {} as never,
      {} as never,
      { find: () => Promise.resolve([]) } as never,
    );
  }

  it('scoped merchant employee: scopeVendorId + name in the binding', async () => {
    const b = await authSvc().sessionBinding('u-staff');
    expect(b.scopeVendorId).toBe(SCOPE);
    expect(b.scopeVendorName).toBe('مطعم الشيف');
    expect(b.vendorIds).toEqual([]);
    expect(b.teamMemberships).toEqual([]);
  });

  it('base-role customRoleId grants no scope; suspended employee neither', async () => {
    expect(
      (await authSvc({ roleName: 'vendor' }).sessionBinding('u-staff'))
        .scopeVendorId,
    ).toBeNull();
    expect(
      (await authSvc({ empStatus: 'suspended' }).sessionBinding('u-staff'))
        .scopeVendorId,
    ).toBeNull();
  });
});

describe('Phase1A.2 — settlements/coupons lists filter to scope', () => {
  it('settlements list: scoped holder sees only his vendor rows', async () => {
    const svc = new SettlementsService(
      {
        find: (q?: { where?: { vendorId?: string } }) =>
          Promise.resolve(
            [
              {
                id: 's1',
                vendorId: SCOPE,
                period: '2026-12',
                sales: 1,
                refundsAmt: 0,
                net: 1,
                status: 'review',
              },
              {
                id: 's2',
                vendorId: OTHER,
                period: '2026-12',
                sales: 2,
                refundsAmt: 0,
                net: 2,
                status: 'review',
              },
            ].filter(
              (r) => !q?.where?.vendorId || r.vendorId === q.where.vendorId,
            ),
          ),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      mockDs(),
      {} as never,
      {} as never,
    );
    const rows = await svc.list({ id: 'u-staff' } as AuthedUser);
    expect(rows.map((r) => r.id)).toEqual(['s1']);
  });

  it('coupons admin list: scoped holder sees only his vendor coupons', async () => {
    const svc = new CouponsService(
      {
        find: (q?: { where?: { vendorId?: string } }) =>
          Promise.resolve(
            [
              {
                id: 'c1',
                code: 'A',
                type: 'pct',
                value: 5,
                active: true,
                vendorId: SCOPE,
              },
              {
                id: 'c2',
                code: 'B',
                type: 'pct',
                value: 5,
                active: true,
                vendorId: OTHER,
              },
              {
                id: 'c3',
                code: 'C',
                type: 'pct',
                value: 5,
                active: true,
                vendorId: null,
              },
            ].filter(
              (r) => !q?.where?.vendorId || r.vendorId === q.where.vendorId,
            ),
          ),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      mockDs(),
    );
    const rows = await svc.listAll({ id: 'u-staff' } as AuthedUser);
    expect(rows.map((r) => r.id)).toEqual(['c1']);
  });
});

describe('Phase1A.2 — frontend pins (scope panel + wfin crash)', () => {
  const HTML = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf-8',
  );

  it('wfinActivationLabel defined in the first script block, before applyMe and any call', () => {
    const def = HTML.indexOf('function wfinActivationLabel(){');
    expect(def).toBeGreaterThan(-1);
    expect(def).toBeLessThan(HTML.indexOf('function applyMe(me){'));
    expect(def).toBeLessThan(HTML.indexOf('حسابك المسجّل'));
    // No bare unguarded call remains anywhere.
    expect(HTML).not.toContain('esc(wfinActivationLabel())');
    expect(HTML).toContain(
      "typeof wfinActivationLabel==='function'?wfinActivationLabel():'مفعّل'",
    );
  });

  it('vendor panel resolves the scoped activity (no more «لا يوجد نشاط»)', () => {
    expect(HTML).toContain(
      'if(!ownBiz && S.scopeVendorId) ownBiz = bizOf(S.scopeVendorId);',
    );
    expect(HTML).toContain('if(S.scopeVendorId) return true;');
    expect(HTML).toContain(
      "|| S.scopeVendorId){ w15OpenPanel('vendor'); return; }",
    );
  });

  it('scoped session is staff-filtered (tabs/buttons by server codes)', () => {
    expect(HTML).toContain('function isScopedEmployeeOf(bizId){');
    expect(HTML).toContain('function isVendorStaffOf(bizId){');
    expect(HTML).toContain('isVendorStaffOf(VENDOR_BIZ)');
    expect(HTML).toContain("viewOrders:['orders.view']");
    expect(HTML).toContain('S.scopeVendorId !== bizId');
  });
});
