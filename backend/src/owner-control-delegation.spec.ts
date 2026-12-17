// Owner-control delegation (Ahmed 2026-12-15): the platform owner
// controls everything and may grant any code to his employees
// (custom roles, incl. admin.* — '*' alone stays ungrantable); a
// vendor may grant ANY permission to his own employees scoped to his
// own activity — including the own-activity destructive/money codes
// (coupons.manage, *.delete, ads.manage/delete, refunds.execute) —
// with multi-activity isolation (a grant at activity A never opens
// activity B, even under the same owner). Platform codes (admin.*,
// subscriptions.manage, vendors.manage/approve,
// couriers.approve/manage, budget/expenses) stay withheld from teams.
import {
  PermissionsGuard,
  TEAM_GRANTABLE_PERMISSIONS,
  TEAM_OWN_ACTIVITY_PERMISSIONS,
  TEAM_SENSITIVE_PERMISSIONS,
  assertOwnerOrGrantedForVendor,
  effectiveTeamPermissions,
  isTeamSensitivePermission,
  teamPermissionOptionsForActivity,
  teamRowGrants,
  validateTeamPermissions,
} from './rbac';
import {
  SENSITIVE_TEAM_PERMISSIONS,
  employeeTemplatePermissions,
  isGrantablePermission,
  withoutSensitiveTeamPermissions,
} from './role-permissions';
import type { Reflector } from '@nestjs/core';
import type { ExecutionContext } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ORDER_A = '33333333-3333-4333-8333-333333333333';
const ORDER_B = '44444444-4444-4444-8444-444444444444';
const BOOKING_A = '55555555-5555-4555-8555-555555555555';
const COUPON_A = '66666666-6666-4666-8666-666666666666';
const COUPON_PLATFORM = '77777777-7777-4777-8777-777777777777';
const REVIEW_A = '88888888-8888-4888-8888-888888888888';
const REVIEW_COURIER = '99999999-9999-4999-8999-999999999999';
const AD_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AD_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SR_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SR_BROADCAST = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const DELIVERY_A = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const REFUND_A = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const NOW = Date.parse('2026-12-15T12:00:00Z');
const OWN = [...TEAM_OWN_ACTIVITY_PERMISSIONS];

interface Opts {
  userId?: string;
  scoped?: boolean;
  rolePerms?: string[];
  team?: Record<string, Record<string, unknown>>;
  vendorOwners?: Record<string, string>;
}

function mockDs(opts: Opts = {}): DataSource {
  const userId = opts.userId ?? 'u-emp';
  const userRow = {
    id: userId,
    status: 'active',
    role: 'customer',
    customRoleId: opts.scoped ? 'role-1' : null,
    scopeVendorId: opts.scoped ? A : null,
  };
  const vendors: Record<string, { id: string; ownerId: string }> = {
    // Same owner for both activities: isolation must come from the
    // team row, not from ownership.
    [A]: { id: A, ownerId: opts.vendorOwners?.[A] ?? 'u-owner' },
    [B]: { id: B, ownerId: opts.vendorOwners?.[B] ?? 'u-owner' },
  };
  const rows: Record<string, Record<string, Record<string, unknown>>> = {
    Order: {
      [ORDER_A]: { id: ORDER_A, vendorId: A, userId: 'u-cust' },
      [ORDER_B]: { id: ORDER_B, vendorId: B, userId: 'u-cust' },
    },
    Booking: { [BOOKING_A]: { id: BOOKING_A, vendorId: A, userId: 'u-cust' } },
    Coupon: {
      [COUPON_A]: { id: COUPON_A, vendorId: A },
      [COUPON_PLATFORM]: { id: COUPON_PLATFORM, vendorId: null },
    },
    Review: {
      [REVIEW_A]: { id: REVIEW_A, vendorId: A, userId: 'u-cust' },
      [REVIEW_COURIER]: {
        id: REVIEW_COURIER,
        vendorId: null,
        userId: 'u-cust',
      },
    },
    AdCampaign: {
      [AD_A]: { id: AD_A, vendorId: A },
      [AD_B]: { id: AD_B, vendorId: B },
    },
    ServiceRequest: {
      [SR_A]: { id: SR_A, vendorId: A, userId: 'u-cust' },
      [SR_BROADCAST]: { id: SR_BROADCAST, vendorId: null, userId: 'u-cust' },
    },
    Delivery: {
      [DELIVERY_A]: { id: DELIVERY_A, orderId: ORDER_A, courierId: null },
    },
    RefundRequest: {
      [REFUND_A]: { id: REFUND_A, vendorId: A, userId: 'u-cust' },
    },
  };
  const team = opts.team ?? {};
  type RepoQuery = { where?: { id?: string; vendorId?: string } };
  type RepoStub = {
    findOne?: (q?: RepoQuery) => Promise<unknown>;
    find?: () => Promise<unknown>;
    count?: () => Promise<number>;
  };
  const repos: Record<string, RepoStub> = {
    User: { findOne: () => Promise.resolve(userRow) },
    Employee: { findOne: () => Promise.resolve(null) },
    Courier: {
      count: () => Promise.resolve(0),
      findOne: () => Promise.resolve(null),
    },
    Vendor: {
      count: () => Promise.resolve(0),
      findOne: (q?: RepoQuery) =>
        Promise.resolve(vendors[q?.where?.id ?? ''] ?? null),
      find: () => Promise.resolve([]),
    },
    RoleEntity: {
      find: () => Promise.resolve([]),
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          q?.where?.id === 'role-1'
            ? {
                id: 'role-1',
                name: 'scoped-staff',
                permissions: opts.rolePerms ?? [],
              }
            : null,
        ),
    },
    VendorTeamMember: {
      findOne: (q?: RepoQuery) =>
        Promise.resolve(team[q?.where?.vendorId ?? ''] ?? null),
      find: () => Promise.resolve(Object.values(team)),
    },
    OptionToggle: { find: () => Promise.resolve([]) },
  };
  for (const [name, byId] of Object.entries(rows)) {
    repos[name] = {
      findOne: (q?: RepoQuery) =>
        Promise.resolve(byId[q?.where?.id ?? ''] ?? null),
    };
  }
  return {
    getRepository: (e: { name: string }) =>
      repos[e.name] ?? {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      },
  } as unknown as DataSource;
}

const teamRow = (
  vendorId: string,
  permissions: string[],
  extra: Record<string, unknown> = {},
) => ({
  vendorId,
  userId: 'u-emp',
  status: 'active',
  permissions,
  permissionWindows: [],
  expiresAt: null,
  ...extra,
});

function runGuard(
  required: string[],
  req: Record<string, unknown>,
  opts: Opts = {},
) {
  const reflector = {
    getAllAndOverride: () => required,
  } as unknown as Reflector;
  const ctx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({
        user: { id: opts.userId ?? 'u-emp' },
        params: {},
        query: {},
        method: 'GET',
        path: '/',
        ...req,
      }),
    }),
  } as unknown as ExecutionContext;
  return new PermissionsGuard(reflector, mockDs(opts)).canActivate(ctx);
}

describe('own-activity codes are team-grantable, platform codes withheld', () => {
  it('the ten own-activity codes validate as explicit team grants', () => {
    expect(OWN.sort()).toEqual([
      'ads.delete',
      'ads.manage',
      'bookings.delete',
      'coupons.manage',
      'deliveries.delete',
      'orders.delete',
      'refunds.execute',
      'reviews.delete',
      'service_requests.delete',
      'viewing.delete',
    ]);
    for (const code of OWN) {
      expect(TEAM_GRANTABLE_PERMISSIONS.has(code)).toBe(true);
      expect(validateTeamPermissions([code])).toEqual([code]);
    }
  });

  it('platform codes stay withheld from teams however stuffed', async () => {
    const withheld = [
      'admin.users',
      'admin.config',
      'admin.roles',
      'admin.reports',
      'admin.reset',
      'admin.backup',
      'subscriptions.manage',
      'subscriptions.delete',
      'vendors.manage',
      'vendors.approve',
      'couriers.approve',
      'couriers.manage',
      'budget.view',
      'budget.manage',
      'expenses.view',
      'expenses.manage',
      '*',
    ];
    for (const code of withheld) {
      expect(TEAM_GRANTABLE_PERMISSIONS.has(code)).toBe(false);
      expect(() => validateTeamPermissions([code])).toThrow();
      await expect(
        runGuard(
          [code],
          { params: { id: ORDER_A } },
          { team: { [A]: teamRow(A, [code]) } },
        ),
      ).rejects.toMatchObject({ status: 403 });
    }
  });

  it('owner may grant any code to platform employees via custom roles', () => {
    for (const code of [
      ...OWN,
      'admin.users',
      'admin.config',
      'admin.roles',
      'admin.audit',
      'admin.delivery_fees',
      'admin.reset',
      'admin.backup',
      'subscriptions.manage',
      'vendors.approve',
      'couriers.approve',
      'budget.manage',
      'expenses.manage',
    ]) {
      expect(isGrantablePermission(code)).toBe(true);
    }
    expect(isGrantablePermission('*')).toBe(false);
  });
});

describe('teamGrantsAll scopes own-activity codes to the team vendor', () => {
  const cases: Array<[string, string]> = [
    ['orders.delete', ORDER_A],
    ['bookings.delete', BOOKING_A],
    ['deliveries.delete', DELIVERY_A],
    ['service_requests.delete', SR_A],
    ['coupons.manage', COUPON_A],
    ['reviews.delete', REVIEW_A],
    ['ads.manage', AD_A],
    ['ads.delete', AD_A],
    ['refunds.execute', REFUND_A],
    ['refunds.execute', ORDER_A],
  ];
  it.each(cases)(
    '%s on own activity row passes with explicit grant',
    async (code, id) => {
      await expect(
        runGuard(
          [code],
          { params: { id } },
          { team: { [A]: teamRow(A, [code]) } },
        ),
      ).resolves.toBe(true);
    },
  );

  it.each(cases)(
    '%s without the grant on the team row is 403',
    async (code, id) => {
      await expect(
        runGuard(
          [code],
          { params: { id } },
          { team: { [A]: teamRow(A, ['orders.view']) } },
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        runGuard([code], { params: { id } }, {}),
      ).rejects.toMatchObject({ status: 403 });
    },
  );

  it('multi-activity isolation: grant at A never opens B (same owner)', async () => {
    for (const [code, idB] of [
      ['orders.delete', ORDER_B],
      ['ads.manage', AD_B],
      ['ads.delete', AD_B],
    ] as const) {
      await expect(
        runGuard(
          [code],
          { params: { id: idB } },
          { team: { [A]: teamRow(A, [code]) } },
        ),
      ).rejects.toMatchObject({ status: 403 });
      // Membership at B without the code does not help either.
      await expect(
        runGuard(
          [code],
          { params: { id: idB } },
          {
            team: { [A]: teamRow(A, [code]), [B]: teamRow(B, ['orders.view']) },
          },
        ),
      ).rejects.toMatchObject({ status: 403 });
      // The same employee explicitly granted at B passes at B.
      await expect(
        runGuard(
          [code],
          { params: { id: idB } },
          { team: { [B]: teamRow(B, [code]) } },
        ),
      ).resolves.toBe(true);
    }
  });

  it('platform-wide / vendor-less rows deny even with the grant + ?vendorId=', async () => {
    const grant = { team: { [A]: teamRow(A, OWN) } };
    await expect(
      runGuard(
        ['coupons.manage'],
        { params: { id: COUPON_PLATFORM }, query: { vendorId: A } },
        grant,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['reviews.delete'],
        { params: { id: REVIEW_COURIER }, query: { vendorId: A } },
        grant,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['service_requests.delete'],
        { params: { id: SR_BROADCAST }, query: { vendorId: A } },
        grant,
      ),
    ).rejects.toMatchObject({ status: 403 });
    // Platform surfaces with no row: query/body spoofing never scopes.
    for (const req of [
      { path: '/ads/report', query: { vendorId: A } },
      { path: '/ads/packages', method: 'PUT', body: { vendorId: A } },
      { path: '/banners/admin', query: { vendorId: A } },
      { path: '/coupons/admin', query: { vendorId: A } },
    ]) {
      await expect(runGuard(['ads.manage'], req, grant)).rejects.toMatchObject({
        status: 403,
      });
    }
    await expect(
      runGuard(
        ['coupons.manage'],
        { path: '/coupons/admin', query: { vendorId: A } },
        grant,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('coupon create targets the body vendor only; platform coupon denies', async () => {
    const grant = { team: { [A]: teamRow(A, ['coupons.manage']) } };
    await expect(
      runGuard(
        ['coupons.manage'],
        { path: '/coupons', method: 'POST', body: { vendorId: A } },
        grant,
      ),
    ).resolves.toBe(true);
    await expect(
      runGuard(
        ['coupons.manage'],
        { path: '/coupons', method: 'POST', body: {} },
        grant,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['coupons.manage'],
        { path: '/coupons', method: 'POST', body: { vendorId: B } },
        grant,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('expiresAt honoured by effectiveTeamPermissions/teamRowGrants', () => {
  const row = (expiresAt: Date | string | null | undefined) => ({
    status: 'active',
    permissions: ['orders.delete', 'orders.view'],
    permissionWindows: [],
    expiresAt,
  });
  it('expired grant grants nothing; future/null grant works', () => {
    expect(effectiveTeamPermissions(row(new Date(NOW - 1)), NOW)).toEqual([]);
    expect(teamRowGrants(row(new Date(NOW - 1)), 'orders.delete', NOW)).toBe(
      false,
    );
    expect(
      teamRowGrants(row(new Date(NOW).toISOString()), 'orders.view', NOW),
    ).toBe(false);
    expect(effectiveTeamPermissions(row(new Date(NOW + 60_000)), NOW)).toEqual([
      'orders.delete',
      'orders.view',
    ]);
    expect(teamRowGrants(row(null), 'orders.delete', NOW)).toBe(true);
    expect(teamRowGrants(row(undefined), 'orders.delete', NOW)).toBe(true);
    // Unreadable expiry fails closed.
    expect(teamRowGrants(row('not-a-date'), 'orders.view', NOW)).toBe(false);
  });

  it('expired team row does not pass the guard', async () => {
    await expect(
      runGuard(
        ['orders.delete'],
        { params: { id: ORDER_A } },
        {
          team: {
            [A]: teamRow(A, ['orders.delete'], {
              expiresAt: new Date(Date.now() - 1000),
            }),
          },
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('assertScopeConfines team bypass requires the codes', () => {
  const scoped = (team: Opts['team'], extra: Opts = {}): Opts => ({
    userId: 'u-staff',
    scoped: true,
    rolePerms: ['orders.view'],
    team,
    ...extra,
  });
  const staffRow = (
    vendorId: string,
    permissions: string[],
    extra: Record<string, unknown> = {},
  ) => ({
    ...teamRow(vendorId, permissions, extra),
    userId: 'u-staff',
  });

  it('mere membership at the target vendor is not a bypass', async () => {
    await expect(
      runGuard(
        ['orders.view'],
        { params: { id: ORDER_B } },
        scoped({ [B]: staffRow(B, ['orders.update_status']) }),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('grant of every required code on the target row bypasses', async () => {
    await expect(
      runGuard(
        ['orders.view'],
        { params: { id: ORDER_B } },
        scoped({ [B]: staffRow(B, ['orders.view']) }),
      ),
    ).resolves.toBe(true);
  });

  it('grant only at another activity, or expired at target, confines', async () => {
    await expect(
      runGuard(
        ['orders.view'],
        { params: { id: ORDER_B } },
        scoped({ [A]: staffRow(A, ['orders.view']) }),
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['orders.view'],
        { params: { id: ORDER_B } },
        scoped({
          [B]: staffRow(B, ['orders.view'], {
            expiresAt: new Date(Date.now() - 1000),
          }),
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('activity-owner bypass stays', async () => {
    await expect(
      runGuard(
        ['orders.view'],
        { params: { id: ORDER_B } },
        scoped({}, { vendorOwners: { [B]: 'u-staff' } }),
      ),
    ).resolves.toBe(true);
  });

  it('scoped platform code passes only via explicit team grant on the row', async () => {
    const opts = (team: Opts['team']): Opts => ({
      userId: 'u-staff',
      scoped: true,
      rolePerms: ['ads.manage'],
      team,
    });
    await expect(
      runGuard(
        ['ads.manage'],
        { params: { id: AD_B } },
        opts({ [B]: staffRow(B, ['orders.view']) }),
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['ads.manage'],
        { params: { id: AD_B } },
        opts({ [B]: staffRow(B, ['ads.manage']) }),
      ),
    ).resolves.toBe(true);
    await expect(
      runGuard(
        ['ads.manage'],
        { path: '/ads/report', query: { vendorId: B } },
        opts({ [B]: staffRow(B, ['ads.manage']) }),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('sensitive = canonical set; catalogue labels + flags', () => {
  it('isTeamSensitivePermission derives from SENSITIVE_TEAM_PERMISSIONS', () => {
    expect(TEAM_SENSITIVE_PERMISSIONS).toBe(SENSITIVE_TEAM_PERMISSIONS);
    for (const code of [
      ...OWN,
      'products.delete',
      'resources.create',
      'refunds.create',
      'payments.view',
      'orders.confirm_payment',
    ]) {
      expect(isTeamSensitivePermission(code)).toBe(true);
      expect(SENSITIVE_TEAM_PERMISSIONS.has(code)).toBe(true);
    }
    for (const code of ['orders.view', 'products.create', 'ads.view']) {
      expect(isTeamSensitivePermission(code)).toBe(false);
    }
    // Sensitive never rides a template/default grant.
    expect(withoutSensitiveTeamPermissions(OWN)).toEqual([]);
    for (const role of ['manager', 'cashier', 'accountant', 'staff']) {
      for (const code of employeeTemplatePermissions(role)!) {
        expect(SENSITIVE_TEAM_PERMISSIONS.has(code)).toBe(false);
      }
    }
  });

  it('catalogue carries the own-activity codes, labelled + sensitive', () => {
    const all = teamPermissionOptionsForActivity('no-such-section');
    const byCode = Object.fromEntries(all.map((o) => [o.code, o]));
    for (const code of OWN) {
      expect(byCode[code]).toBeTruthy();
      expect(byCode[code].labelAr).not.toBe(code);
      expect(byCode[code].moneySensitive).toBe(true);
    }
    const restaurants = teamPermissionOptionsForActivity('restaurants').map(
      (o) => o.code,
    );
    for (const code of [
      'coupons.manage',
      'orders.delete',
      'deliveries.delete',
      'reviews.delete',
      'ads.manage',
      'ads.delete',
      'refunds.execute',
    ]) {
      expect(restaurants).toContain(code);
    }
    const home = teamPermissionOptionsForActivity('home-services').map(
      (o) => o.code,
    );
    expect(home).toContain('service_requests.delete');
    const doctors = teamPermissionOptionsForActivity('doctors').map(
      (o) => o.code,
    );
    expect(doctors).toContain('bookings.delete');
  });
});

describe('assertOwnerOrGrantedForVendor honours the scoped team grant', () => {
  it('team grant passes for that vendor only; platform code never', async () => {
    const ds = mockDs({
      team: { [A]: teamRow(A, ['refunds.execute', 'admin.users']) },
    });
    await expect(
      assertOwnerOrGrantedForVendor(ds, { id: 'u-emp' } as AuthedUser, A, [
        'refunds.execute',
      ]),
    ).resolves.toBeUndefined();
    await expect(
      assertOwnerOrGrantedForVendor(ds, { id: 'u-emp' } as AuthedUser, B, [
        'refunds.execute',
      ]),
    ).rejects.toThrow();
    await expect(
      assertOwnerOrGrantedForVendor(ds, { id: 'u-emp' } as AuthedUser, A, [
        'admin.users',
      ]),
    ).rejects.toThrow();
  });
});
