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
import { PermissionsGuard, assertOwnerOrGrantedForVendor, scopedStaffMayAccessVendor } from './rbac';
import { AuthService } from './auth/auth.module';
import { SettlementsService } from './settlements/settlements.module';
import { CouponsService } from './coupons/coupons.module';

const SCOPE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const ORDER_OTHER = '33333333-3333-4333-8333-333333333333';
const ORDER_MINE = '44444444-4444-4444-8444-444444444444';
const SUB_OTHER = '55555555-5555-4555-8555-555555555555';
const COUPON_PLATFORM = '66666666-6666-4666-8666-666666666666';
const ROLE_PERMS = [
  'orders.view', 'bookings.view', 'products.view', 'vendors.view',
  'vendors.manage', 'subscriptions.manage', 'payments.view',
  'refunds.execute', 'coupons.manage', 'deliveries.view',
  'categories.manage', 'employees.manage', 'admin.users', 'admin.reports',
];

function mockDs(opts: { scoped?: boolean } = {}) {
  const scoped = opts.scoped !== false;
  const userRow = {
    id: 'u-staff', status: 'active', role: 'vendor',
    customRoleId: 'role-1', scopeVendorId: scoped ? SCOPE : null,
  };
  const vendors: Record<string, any> = {
    [SCOPE]: { id: SCOPE, ownerId: 'u-merchant', nameAr: 'مطعم الشيف' },
    [OTHER]: { id: OTHER, ownerId: 'u-other', nameAr: 'نشاط تاني' },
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
      findOne: async (q: any) => (q?.where?.id === 'role-1'
        ? { id: 'role-1', name: 'vendor_receptionist', permissions: ROLE_PERMS }
        : null),
    },
    VendorTeamMember: { findOne: async () => null, find: async () => [] },
    Order: {
      findOne: async (q: any) => {
        if (q?.where?.id === ORDER_OTHER) return { id: ORDER_OTHER, vendorId: OTHER, userId: 'u-cust' };
        if (q?.where?.id === ORDER_MINE) return { id: ORDER_MINE, vendorId: OTHER, userId: 'u-staff' };
        return null;
      },
    },
    Booking: { findOne: async () => null },
    BookableResource: { findOne: async () => null },
    Product: { findOne: async () => null },
    Subscription: {
      findOne: async (q: any) => (q?.where?.id === SUB_OTHER
        ? { id: SUB_OTHER, vendorId: OTHER } : null),
    },
    SubscriptionPaymentReceipt: { findOne: async () => null },
    PaymentReceipt: { findOne: async () => null },
    AdCampaign: { findOne: async () => null },
    Job: { findOne: async () => null },
    ViewingRequest: { findOne: async () => null },
    Settlement: { findOne: async () => null },
    CommissionStatement: { findOne: async () => null },
    RefundRequest: { findOne: async () => null },
    ServiceRequest: { findOne: async () => null },
    JobApplication: { findOne: async () => null },
    Delivery: { findOne: async () => null },
    Coupon: {
      findOne: async (q: any) => (q?.where?.id === COUPON_PLATFORM
        ? { id: COUPON_PLATFORM, vendorId: null } : null),
    },
    Review: { findOne: async () => null },
  };
  return {
    getRepository: (e: any) => repos[e.name] ?? { findOne: async () => null, find: async () => [], count: async () => 0 },
  } as any;
}

function guardCtx(required: string[], req: any) {
  const reflector = { getAllAndOverride: () => required } as any;
  return {
    reflector,
    ctx: {
      getHandler: () => ({}), getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => req }),
    } as any,
  };
}
async function runGuard(required: string[], req: any, scoped = true) {
  const { reflector, ctx } = guardCtx(required, {
    user: { id: 'u-staff', role: 'vendor' }, params: {}, query: {}, ...req,
  });
  const guard = new PermissionsGuard(reflector, mockDs({ scoped }));
  return guard.canActivate(ctx);
}

describe('Phase1A.2 — PermissionsGuard merchant-scope confinement', () => {
  it('direct vendorId param: other vendor 403, scoped vendor passes', async () => {
    await expect(runGuard(['vendors.manage'], { params: { vendorId: OTHER } }))
      .rejects.toMatchObject({ status: 403 });
    await expect(runGuard(['vendors.manage'], { params: { vendorId: SCOPE } }))
      .resolves.toBe(true);
  });

  it('direct :id vendor row: other vendor 403, scoped vendor passes', async () => {
    await expect(runGuard(['vendors.manage'], { params: { id: OTHER } }))
      .rejects.toMatchObject({ status: 403 });
    await expect(runGuard(['vendors.manage'], { params: { id: SCOPE } }))
      .resolves.toBe(true);
  });

  it('direct order ID of another vendor 403; own customer order passes', async () => {
    await expect(runGuard(['orders.view'], { params: { id: ORDER_OTHER } }))
      .rejects.toMatchObject({ status: 403 });
    await expect(runGuard(['orders.view'], { params: { id: ORDER_MINE } }))
      .resolves.toBe(true);
  });

  it('direct subscription ID of another vendor 403 (subscriptions.manage)', async () => {
    await expect(runGuard(['subscriptions.manage'], { params: { id: SUB_OTHER } }))
      .rejects.toMatchObject({ status: 403 });
  });

  it('query vendorId (payments/vendor) other vendor 403, scope passes', async () => {
    await expect(runGuard(['payments.view'], { query: { vendorId: OTHER } }))
      .rejects.toMatchObject({ status: 403 });
    await expect(runGuard(['payments.view'], { query: { vendorId: SCOPE } }))
      .resolves.toBe(true);
  });

  it('platform-wide coupon is not the scoped activity (403)', async () => {
    await expect(runGuard(['coupons.manage'], { params: { id: COUPON_PLATFORM } }))
      .rejects.toMatchObject({ status: 403 });
  });

  it('unscoped platform staff keep platform-wide access', async () => {
    await expect(runGuard(['vendors.manage'], { params: { vendorId: OTHER } }, false))
      .resolves.toBe(true);
    await expect(runGuard(['orders.view'], { params: { id: ORDER_OTHER } }, false))
      .resolves.toBe(true);
  });

  it('platform-management codes never ride along with a merchant scope', async () => {
    await expect(runGuard(['categories.manage'], { params: { id: SCOPE } }))
      .rejects.toMatchObject({ status: 403 });
    await expect(runGuard(['employees.manage'], {}))
      .rejects.toMatchObject({ status: 403 });
    await expect(runGuard(['admin.users'], {}))
      .rejects.toMatchObject({ status: 403 });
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
    await expect(assertOwnerOrGrantedForVendor(ds, { id: 'u-staff' } as any, SCOPE, ['vendors.manage']))
      .resolves.toBeUndefined();
    await expect(assertOwnerOrGrantedForVendor(ds, { id: 'u-staff' } as any, OTHER, ['vendors.manage']))
      .rejects.toMatchObject({ status: 403 });
  });

  it('scopedStaffMayAccessVendor: perm + exact scope only', async () => {
    const ds = mockDs();
    await expect(scopedStaffMayAccessVendor(ds, { id: 'u-staff' } as any, SCOPE, 'orders.view'))
      .resolves.toBe(true);
    await expect(scopedStaffMayAccessVendor(ds, { id: 'u-staff' } as any, OTHER, 'orders.view'))
      .resolves.toBe(false);
    await expect(scopedStaffMayAccessVendor(ds, { id: 'u-staff' } as any, SCOPE, 'products.create'))
      .resolves.toBe(false);
  });
});

describe('Phase1A.2 — auth sessionBinding carries the scope', () => {
  function authSvc(opts: { roleName?: string; empStatus?: string | null } = {}) {
    const user = {
      id: 'u-staff', role: 'vendor', status: 'active',
      customRoleId: 'role-1', scopeVendorId: SCOPE,
    };
    const repo = (rows: any) => ({ findOne: async () => rows, find: async () => [] });
    return new AuthService(
      repo(user) as any, repo(null) as any,
      repo(opts.empStatus ? { id: 'e1', accountStatus: opts.empStatus, jobTitle: 'x' } : null) as any,
      {
        findOne: async (q: any) => (q?.where?.id === SCOPE
          ? { id: SCOPE, nameAr: 'مطعم الشيف', ownerId: 'u-merchant', status: 'approved' } : null),
        find: async () => [],
      } as any,
      repo(null) as any, repo(null) as any,
      {
        findOne: async () => ({ id: 'role-1', name: opts.roleName ?? 'vendor_receptionist', permissions: ROLE_PERMS }),
      } as any,
      {} as any, {} as any, { find: async () => [] } as any,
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
    expect((await authSvc({ roleName: 'vendor' }).sessionBinding('u-staff')).scopeVendorId).toBeNull();
    expect((await authSvc({ empStatus: 'suspended' }).sessionBinding('u-staff')).scopeVendorId).toBeNull();
  });
});

describe('Phase1A.2 — settlements/coupons lists filter to scope', () => {
  it('settlements list: scoped holder sees only his vendor rows', async () => {
    const svc = new SettlementsService(
      {
        find: async () => [
          { id: 's1', vendorId: SCOPE, period: '2026-12', sales: 1, refundsAmt: 0, net: 1, status: 'review' },
          { id: 's2', vendorId: OTHER, period: '2026-12', sales: 2, refundsAmt: 0, net: 2, status: 'review' },
        ],
      } as any,
      {} as any, {} as any, {} as any, mockDs(), {} as any, {} as any,
    );
    const rows = await svc.list({ id: 'u-staff' } as any);
    expect(rows.map((r: any) => r.id)).toEqual(['s1']);
  });

  it('coupons admin list: scoped holder sees only his vendor coupons', async () => {
    const svc = new CouponsService(
      {
        find: async () => [
          { id: 'c1', code: 'A', type: 'pct', value: 5, active: true, vendorId: SCOPE },
          { id: 'c2', code: 'B', type: 'pct', value: 5, active: true, vendorId: OTHER },
          { id: 'c3', code: 'C', type: 'pct', value: 5, active: true, vendorId: null },
        ],
      } as any,
      {} as any, {} as any, {} as any, mockDs(),
    );
    const rows = await svc.listAll({ id: 'u-staff' } as any);
    expect(rows.map((r: any) => r.id)).toEqual(['c1']);
  });
});

describe('Phase1A.2 — frontend pins (scope panel + wfin crash)', () => {
  const HTML = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf-8',
  );

  it('wfinActivationLabel defined in the first script block, before applyMe and any call', () => {
    const def = HTML.indexOf('function wfinActivationLabel(){');
    expect(def).toBeGreaterThan(-1);
    expect(def).toBeLessThan(HTML.indexOf('function applyMe(me){'));
    expect(def).toBeLessThan(HTML.indexOf('حسابك المسجّل'));
    // No bare unguarded call remains anywhere.
    expect(HTML).not.toContain('esc(wfinActivationLabel())');
    expect(HTML).toContain("typeof wfinActivationLabel==='function'?wfinActivationLabel():'مفعّل'");
  });

  it('vendor panel resolves the scoped activity (no more «لا يوجد نشاط»)', () => {
    expect(HTML).toContain('if(!ownBiz && S.scopeVendorId) ownBiz = bizOf(S.scopeVendorId);');
    expect(HTML).toContain('if(S.scopeVendorId) return true;');
    expect(HTML).toContain('|| S.scopeVendorId){ w15OpenPanel(\'vendor\'); return; }');
  });

  it('scoped session is staff-filtered (tabs/buttons by server codes)', () => {
    expect(HTML).toContain('function isScopedEmployeeOf(bizId){');
    expect(HTML).toContain('function isVendorStaffOf(bizId){');
    expect(HTML).toContain('isVendorStaffOf(VENDOR_BIZ)');
    expect(HTML).toContain("viewOrders:['orders.view']");
    expect(HTML).toContain('S.scopeVendorId !== bizId');
  });
});
