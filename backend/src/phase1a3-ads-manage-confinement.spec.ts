// Phase1A.3 — ADS track: platform ads.manage confinement.
//
// A scoped merchant employee (custom role + scopeVendorId) whose
// custom role carried ads.manage could reach platform surfaces:
// banners admin/create/update (banners.module RequirePermissions
// ads.manage), GET /ads/report, PUT /ads/packages,
// POST /ads/:id/review, PATCH/DELETE /ads/:id. Root cause:
// ads.manage was missing from PermissionsGuard's platform-only
// rejection list, and those routes have no vendor target for
// assertScopeConfines to confine to (vendorId resolves null ->
// allowed); an ad of his OWN vendor also passed. The service
// re-check (assertOwnerOrGranted(['ads.manage']) in updateAd) had
// no scope check either. hasPerm (listAds) already refused scoped
// holders — pinned here so it stays that way.
//
// Fix: ads.manage/ads.delete joined the shared
// PLATFORM_ONLY_PERMISSIONS set used by both the guard and
// assertOwnerOrGranted(/ForVendor). Only owner/admin and UNSCOPED
// granted staff may exercise platform ads.manage.
import {
  PermissionsGuard,
  assertOwnerOrGranted,
  assertOwnerOrGrantedForVendor,
  isPlatformOnlyPermission,
} from './rbac';
import { OpsService } from './ops/ops.module';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';

type Query = { where?: { id?: string; status?: string } };
type RepoMock = {
  findOne?: (q?: Query) => Promise<unknown>;
  find?: () => Promise<unknown[]>;
  count?: (q?: Query) => Promise<number>;
};
type ReqShape = {
  params?: Record<string, string>;
  query?: Record<string, string>;
};

const SCOPE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const AD_OWN = '33333333-3333-4333-8333-333333333333';
const AD_OTHER = '44444444-4444-4444-8444-444444444444';
const BANNER = '55555555-5555-4555-8555-555555555555';
const MISSING = '66666666-6666-4666-8666-666666666666';

type Actor = {
  id: string;
  role: string;
  customRoleId?: string | null;
  scopeVendorId?: string | null;
  rolePerms?: string[];
  approvedVendors?: number;
};
const ACTORS: Record<string, Actor> = {
  owner: { id: 'u-owner', role: 'admin' },
  unscopedGranted: {
    id: 'u-staff-ads',
    role: 'customer',
    customRoleId: '77777777-7777-4777-8777-777777777771',
    scopeVendorId: null,
    rolePerms: ['ads.manage', 'ads.delete', 'ads.view'],
  },
  unscopedNoPerm: {
    id: 'u-staff-none',
    role: 'customer',
    customRoleId: '77777777-7777-4777-8777-777777777772',
    scopeVendorId: null,
    rolePerms: ['orders.view'],
  },
  scopedAds: {
    id: 'u-scoped',
    role: 'vendor',
    customRoleId: '77777777-7777-4777-8777-777777777773',
    scopeVendorId: SCOPE,
    rolePerms: [
      'ads.manage',
      'ads.delete',
      'ads.view',
      'vendors.manage',
      'orders.view',
    ],
  },
  merchantOwner: { id: 'u-merchant', role: 'vendor', approvedVendors: 1 },
  customer: { id: 'u-customer', role: 'customer' },
};

function mockDs(actor: Actor) {
  const userRow = {
    id: actor.id,
    status: 'active',
    role: actor.role,
    customRoleId: actor.customRoleId ?? null,
    scopeVendorId: actor.scopeVendorId ?? null,
  };
  const vendors: Record<string, { id: string; ownerId: string }> = {
    [SCOPE]: { id: SCOPE, ownerId: 'u-merchant' },
    [OTHER]: { id: OTHER, ownerId: 'u-other' },
  };
  const ads: Record<string, { id: string; vendorId: string }> = {
    [AD_OWN]: { id: AD_OWN, vendorId: SCOPE },
    [AD_OTHER]: { id: AD_OTHER, vendorId: OTHER },
  };
  const repos: Record<string, RepoMock> = {
    User: { findOne: () => Promise.resolve(userRow) },
    Employee: { findOne: () => Promise.resolve(null) },
    Vendor: {
      count: (q?: Query) =>
        Promise.resolve(
          q?.where?.status === 'approved' ? (actor.approvedVendors ?? 0) : 0,
        ),
      findOne: (q?: Query) =>
        Promise.resolve(vendors[q?.where?.id ?? ''] ?? null),
      find: () =>
        Promise.resolve(
          actor.approvedVendors ? [{ id: SCOPE, ownerId: actor.id }] : [],
        ),
    },
    Courier: {
      count: () => Promise.resolve(0),
      findOne: () => Promise.resolve(null),
    },
    RoleEntity: {
      find: () => Promise.resolve([]),
      findOne: (q?: Query) =>
        Promise.resolve(
          actor.customRoleId && q?.where?.id === actor.customRoleId
            ? {
                id: actor.customRoleId,
                name: 'custom_role',
                permissions: actor.rolePerms ?? [],
              }
            : null,
        ),
    },
    VendorTeamMember: {
      findOne: () => Promise.resolve(null),
      find: () => Promise.resolve([]),
    },
    AdCampaign: {
      findOne: (q?: Query) => Promise.resolve(ads[q?.where?.id ?? ''] ?? null),
    },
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

function runGuard(actor: Actor, required: string[], req: ReqShape = {}) {
  const reflector = {
    getAllAndOverride: () => required,
  } as unknown as Reflector;
  const ctx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({
        user: { id: actor.id, role: actor.role },
        params: {},
        query: {},
        ...req,
      }),
    }),
  } as unknown as ExecutionContext;
  return Promise.resolve(
    new PermissionsGuard(reflector, mockDs(actor)).canActivate(ctx),
  );
}

describe('Phase1A.3 — ads.manage is a platform-only code', () => {
  it('classification: ads.manage/ads.delete platform-only, ads.view/create not', () => {
    expect(isPlatformOnlyPermission('ads.manage')).toBe(true);
    expect(isPlatformOnlyPermission('ads.delete')).toBe(true);
    expect(isPlatformOnlyPermission('ads.view')).toBe(false);
    expect(isPlatformOnlyPermission('ads.create')).toBe(false);
    expect(isPlatformOnlyPermission('admin.reports')).toBe(false);
  });
});

describe('Phase1A.3 — PermissionsGuard ads.manage routes', () => {
  // Every ads.manage route shape: banners admin/create (no id),
  // banner update/delete (:id banner), ads report/packages (no id),
  // ad review/edit/delete (:id ad).
  const routeShapes: Array<[string, ReqShape]> = [
    ['no-id platform route (banners admin/create, ads report/packages)', {}],
    ['banner :id', { params: { id: BANNER } }],
    ['own-vendor ad :id (review/edit/delete)', { params: { id: AD_OWN } }],
    ['other-vendor ad :id', { params: { id: AD_OTHER } }],
    ['nonexistent :id', { params: { id: MISSING } }],
    ['scoped vendorId param smuggled in', { params: { vendorId: SCOPE } }],
    ['scoped vendorId query smuggled in', { query: { vendorId: SCOPE } }],
    ['other vendorId param', { params: { vendorId: OTHER } }],
  ];

  it('scoped merchant employee with ads.manage in custom role: 403 on every shape (changing ids is no bypass)', async () => {
    for (const [, req] of routeShapes) {
      await expect(
        runGuard(ACTORS.scopedAds, ['ads.manage'], req),
      ).rejects.toMatchObject({ status: 403 });
    }
  });

  it('owner/admin allowed on every shape', async () => {
    for (const [, req] of routeShapes) {
      await expect(runGuard(ACTORS.owner, ['ads.manage'], req)).resolves.toBe(
        true,
      );
    }
  });

  it('unscoped granted staff allowed on every shape', async () => {
    for (const [, req] of routeShapes) {
      await expect(
        runGuard(ACTORS.unscopedGranted, ['ads.manage'], req),
      ).resolves.toBe(true);
    }
  });

  it('unscoped staff without the grant denied', async () => {
    await expect(
      runGuard(ACTORS.unscopedNoPerm, ['ads.manage'], {}),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(ACTORS.unscopedNoPerm, ['ads.manage'], {
        params: { id: AD_OWN },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('merchant owner without grant denied platform ads (own ad id too)', async () => {
    await expect(
      runGuard(ACTORS.merchantOwner, ['ads.manage'], {}),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(ACTORS.merchantOwner, ['ads.manage'], {
        params: { id: AD_OWN },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('customer denied', async () => {
    await expect(
      runGuard(ACTORS.customer, ['ads.manage'], {}),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(ACTORS.customer, ['ads.manage'], { params: { id: AD_OWN } }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('scoped employee keeps non-platform scoped powers (ads.view list, vendors.manage own vendor)', async () => {
    await expect(runGuard(ACTORS.scopedAds, ['ads.view'], {})).resolves.toBe(
      true,
    );
    await expect(
      runGuard(ACTORS.scopedAds, ['vendors.manage'], {
        params: { vendorId: SCOPE },
      }),
    ).resolves.toBe(true);
    await expect(
      runGuard(ACTORS.scopedAds, ['vendors.manage'], {
        params: { vendorId: OTHER },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('Phase1A.3 — assertOwnerOrGranted service re-check (updateAd/deleteAd path)', () => {
  it('scoped holder of ads.manage/ads.delete: 403 (no service-layer re-open)', async () => {
    await expect(
      assertOwnerOrGranted(
        mockDs(ACTORS.scopedAds),
        { id: ACTORS.scopedAds.id } as AuthedUser,
        ['ads.manage'],
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertOwnerOrGranted(
        mockDs(ACTORS.scopedAds),
        { id: ACTORS.scopedAds.id } as AuthedUser,
        ['ads.delete'],
      ),
    ).rejects.toMatchObject({ status: 403 });
    // Even framed as his own vendor's activity.
    await expect(
      assertOwnerOrGrantedForVendor(
        mockDs(ACTORS.scopedAds),
        { id: ACTORS.scopedAds.id } as AuthedUser,
        SCOPE,
        ['ads.manage'],
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('owner and unscoped granted staff pass; ungranted staff/merchant/customer denied', async () => {
    await expect(
      assertOwnerOrGranted(
        mockDs(ACTORS.owner),
        { id: ACTORS.owner.id } as AuthedUser,
        ['ads.manage'],
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertOwnerOrGranted(
        mockDs(ACTORS.unscopedGranted),
        { id: ACTORS.unscopedGranted.id } as AuthedUser,
        ['ads.manage'],
      ),
    ).resolves.toBeUndefined();
    for (const a of [
      ACTORS.unscopedNoPerm,
      ACTORS.merchantOwner,
      ACTORS.customer,
    ]) {
      await expect(
        assertOwnerOrGranted(mockDs(a), { id: a.id } as AuthedUser, [
          'ads.manage',
        ]),
      ).rejects.toMatchObject({ status: 403 });
    }
  });

  it('mixed grant lists: scoped non-platform alternative still works, platform-only alternative does not', async () => {
    // scopedAds holds vendors.manage (non-platform) + ads.manage.
    await expect(
      assertOwnerOrGranted(
        mockDs(ACTORS.scopedAds),
        { id: ACTORS.scopedAds.id } as AuthedUser,
        ['vendors.manage', 'vendors.approve'],
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertOwnerOrGrantedForVendor(
        mockDs(ACTORS.scopedAds),
        { id: ACTORS.scopedAds.id } as AuthedUser,
        SCOPE,
        ['vendors.manage'],
      ),
    ).resolves.toBeUndefined();
  });
});

describe('Phase1A.3 — listAds / hasPerm path stays confined', () => {
  function opsSvc(actor: Actor) {
    const svc = Object.create(OpsService.prototype) as Omit<
      OpsService,
      'ads' | 'vendors' | 'ds'
    > & {
      ds: DataSource;
      vendors: {
        find: () => Promise<Array<{ id: string; ownerId: string }>>;
      };
      ads: {
        find: jest.MockedFunction<
          (q: { where?: unknown }) => Promise<Array<{ __query: unknown }>>
        >;
      };
    };
    svc.ds = mockDs(actor);
    svc.vendors = {
      find: () =>
        Promise.resolve(
          actor.approvedVendors ? [{ id: SCOPE, ownerId: actor.id }] : [],
        ),
    };
    svc.ads = {
      find: jest.fn((q: { where?: unknown }) =>
        Promise.resolve([{ __query: q }]),
      ),
    };
    return svc;
  }

  it('scoped ads.manage holder lists ONLY his vendor ads (+ own submissions), never platform-wide', async () => {
    const svc = opsSvc(ACTORS.scopedAds);
    await svc.listAds({
      id: ACTORS.scopedAds.id,
      role: 'vendor',
    } as AuthedUser);
    const q = svc.ads.find.mock.calls[0][0];
    expect(q.where).toEqual([
      { vendorId: SCOPE },
      { createdById: ACTORS.scopedAds.id },
    ]);
  });

  it('unscoped granted staff and owner list platform-wide', async () => {
    for (const a of [ACTORS.unscopedGranted, ACTORS.owner]) {
      const svc = opsSvc(a);
      await svc.listAds({ id: a.id, role: a.role } as AuthedUser);
      const q = svc.ads.find.mock.calls[0][0];
      expect(q.where).toBeUndefined();
    }
  });

  it('merchant owner lists only his own vendor ads; customer only own submissions', async () => {
    const merchant = opsSvc(ACTORS.merchantOwner);
    await merchant.listAds({
      id: ACTORS.merchantOwner.id,
      role: 'vendor',
    } as AuthedUser);
    expect(merchant.ads.find.mock.calls[0][0].where).toEqual([
      { vendorId: SCOPE },
      { createdById: ACTORS.merchantOwner.id },
    ]);
    const customer = opsSvc(ACTORS.customer);
    await customer.listAds({
      id: ACTORS.customer.id,
      role: 'customer',
    } as AuthedUser);
    expect(customer.ads.find.mock.calls[0][0].where).toEqual([
      { createdById: ACTORS.customer.id },
    ]);
  });
});
