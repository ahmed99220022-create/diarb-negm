// Phase4 permsec2 — regression pins for three guard/signer defects:
// 1) Signer oracle: isOwnSensitivePhotoUrl checked only the FIRST
//    sensitive URL; own-URL prefix + embedded victim URL read back
//    signed from a sensitive field.
// 2) Scoped employee + strict code (subscriptions.manage) +
//    caller-supplied ?vendorId=/body vendorId=<scope> passed the
//    guard on platform surfaces (plans, delegate, run-*) whose
//    services only re-check the code.
// 3) teamGrantsAll trusted ?vendorId= over the :id row's vendor.
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { DataSource } from 'typeorm';
import { PermissionsGuard } from './rbac';
import { isOwnSensitivePhotoUrl } from './product-contract';

const SCOPE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const PLAN = '33333333-3333-4333-8333-333333333333';
const PRODUCT_OTHER = '44444444-4444-4444-8444-444444444444';
const PRODUCT_MINE = '55555555-5555-4555-8555-555555555555';

describe('1) sensitive-photo ownership checks EVERY embedded URL', () => {
  const me = 'aaaaaaaa-1111-4111-8111-111111111111';
  const victim = 'bbbbbbbb-2222-4222-8222-222222222222';
  const own = `https://x.co/storage/v1/object/photos/receipt/${me}/a.jpg`;
  const theirs = `https://y.co/storage/v1/object/photos-private/receipt/${victim}/b.jpg`;
  it('own single URL and non-storage values pass', () => {
    expect(isOwnSensitivePhotoUrl(own, me)).toBe(true);
    expect(isOwnSensitivePhotoUrl('data:image/jpeg;base64,AAAA', me)).toBe(
      true,
    );
    expect(isOwnSensitivePhotoUrl('https://example.com/pic.jpg', me)).toBe(
      true,
    );
    expect(isOwnSensitivePhotoUrl(null, me)).toBe(true);
  });
  it('victim URL alone, prefixed, or query-embedded all fail', () => {
    expect(isOwnSensitivePhotoUrl(theirs, me)).toBe(false);
    expect(isOwnSensitivePhotoUrl(`${own} ${theirs}`, me)).toBe(false);
    expect(isOwnSensitivePhotoUrl(`${own}?u=${theirs}`, me)).toBe(false);
    expect(isOwnSensitivePhotoUrl(`${own}#${theirs}`, me)).toBe(false);
    expect(
      isOwnSensitivePhotoUrl(
        `https://y.co/storage/v1/object/photos-private/document/${victim}/id.jpg`,
        me,
      ),
    ).toBe(false);
    expect(
      isOwnSensitivePhotoUrl(
        `https://y.co/storage/v1/object/photos/receipt//${victim}/b.jpg`,
        me,
      ),
    ).toBe(false);
  });
});

type UserRow = {
  id: string;
  status: string;
  role: string;
  customRoleId: string | null;
  scopeVendorId: string | null;
};
type VendorRow = { id: string; ownerId: string };
type RoleRow = { id: string; name: string; permissions: string[] };
type TeamRow = {
  userId: string;
  vendorId: string;
  status: string;
  permissions: string[];
};
type ProductRow = { id: string; vendorId: string };
type WhereQuery = {
  where?: { id?: string; vendorId?: string; name?: string };
};
type MockRepo =
  | { findOne: () => Promise<UserRow> }
  | { findOne: () => Promise<null> }
  | {
      count: () => Promise<number>;
      findOne: (q: WhereQuery) => Promise<VendorRow | null>;
      find: () => Promise<never[]>;
    }
  | { count: () => Promise<number>; findOne: () => Promise<null> }
  | {
      find: () => Promise<never[]>;
      findOne: (q: WhereQuery) => Promise<RoleRow | null>;
    }
  | {
      findOne: (q: WhereQuery) => Promise<TeamRow | null>;
      find: () => Promise<never[]>;
    }
  | { findOne: (q: WhereQuery) => Promise<ProductRow | null> }
  | {
      findOne: () => Promise<null>;
      find: () => Promise<never[]>;
      count: () => Promise<number>;
    };

function mockDs(mode: 'scoped' | 'team'): DataSource {
  const userRow: UserRow =
    mode === 'scoped'
      ? {
          id: 'u-staff',
          status: 'active',
          role: 'customer',
          customRoleId: 'role-1',
          scopeVendorId: SCOPE,
        }
      : {
          id: 'u-team',
          status: 'active',
          role: 'customer',
          customRoleId: null,
          scopeVendorId: null,
        };
  const vendors: Record<string, VendorRow | undefined> = {
    [SCOPE]: { id: SCOPE, ownerId: 'u-merchant' },
    [OTHER]: { id: OTHER, ownerId: 'u-other' },
  };
  const repos: Record<string, MockRepo | undefined> = {
    User: { findOne: (): Promise<UserRow> => Promise.resolve(userRow) },
    Employee: { findOne: (): Promise<null> => Promise.resolve(null) },
    Vendor: {
      count: (): Promise<number> => Promise.resolve(0),
      findOne: (q: WhereQuery): Promise<VendorRow | null> =>
        Promise.resolve(
          (q.where?.id ? vendors[q.where.id] : undefined) ?? null,
        ),
      find: (): Promise<never[]> => Promise.resolve([]),
    },
    Courier: {
      count: (): Promise<number> => Promise.resolve(0),
      findOne: (): Promise<null> => Promise.resolve(null),
    },
    RoleEntity: {
      find: (): Promise<never[]> => Promise.resolve([]),
      findOne: (q: WhereQuery): Promise<RoleRow | null> =>
        Promise.resolve(
          q.where?.id === 'role-1' || q.where?.name === 'role-1'
            ? {
                id: 'role-1',
                name: 'scoped_role',
                permissions: ['subscriptions.manage', 'payments.view'],
              }
            : null,
        ),
    },
    VendorTeamMember: {
      findOne: (q: WhereQuery): Promise<TeamRow | null> =>
        Promise.resolve(
          mode === 'team' && q.where?.vendorId === SCOPE
            ? {
                userId: 'u-team',
                vendorId: SCOPE,
                status: 'active',
                permissions: ['products.update'],
              }
            : null,
        ),
      find: (): Promise<never[]> => Promise.resolve([]),
    },
    Product: {
      findOne: (q: WhereQuery): Promise<ProductRow | null> => {
        if (q.where?.id === PRODUCT_OTHER)
          return Promise.resolve({ id: PRODUCT_OTHER, vendorId: OTHER });
        if (q.where?.id === PRODUCT_MINE)
          return Promise.resolve({ id: PRODUCT_MINE, vendorId: SCOPE });
        return Promise.resolve(null);
      },
    },
  };
  return {
    getRepository: (e: { name: string }): MockRepo =>
      repos[e.name] ?? {
        findOne: (): Promise<null> => Promise.resolve(null),
        find: (): Promise<never[]> => Promise.resolve([]),
        count: (): Promise<number> => Promise.resolve(0),
      },
  } as unknown as DataSource;
}

type GuardReq = {
  method?: string;
  path?: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
};

async function runGuard(
  mode: 'scoped' | 'team',
  required: string[],
  req: GuardReq,
) {
  const reflector = {
    getAllAndOverride: (): string[] => required,
  } as unknown as Reflector;
  const ctx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({
        user: {
          id: mode === 'scoped' ? 'u-staff' : 'u-team',
          role: 'customer',
        },
        params: {},
        query: {},
        ...req,
      }),
    }),
  } as unknown as ExecutionContext;
  return new PermissionsGuard(reflector, mockDs(mode)).canActivate(ctx);
}

describe('2) strict code + caller-supplied vendorId never opens platform surfaces', () => {
  it('plan update/delete, delegate, run-* with spoofed scope all 403', async () => {
    for (const req of [
      {
        method: 'PATCH',
        path: `/subscriptions/plans/${PLAN}`,
        params: { id: PLAN },
        body: { vendorId: SCOPE, priceMonthly: 1 },
      },
      {
        method: 'DELETE',
        path: `/subscriptions/plans/${PLAN}`,
        params: { id: PLAN },
        query: { vendorId: SCOPE },
      },
      {
        method: 'POST',
        path: '/subscriptions/plans',
        body: { vendorId: SCOPE, nameAr: 'x', priceMonthly: 1 },
      },
      {
        method: 'PATCH',
        path: '/subscriptions/admin/commission-escalation-delegate',
        body: { vendorId: SCOPE, userId: OTHER },
      },
      {
        method: 'POST',
        path: '/subscriptions/admin/run-commission-settlement',
        body: { vendorId: SCOPE },
      },
      {
        method: 'GET',
        path: '/subscriptions/admin/subscribers',
        query: { vendorId: SCOPE },
      },
      {
        method: 'GET',
        path: '/subscriptions/owner-wallet',
        query: { vendorId: SCOPE },
      },
    ]) {
      await expect(
        runGuard('scoped', ['subscriptions.manage'], req),
      ).rejects.toMatchObject({ status: 403 });
    }
  });
  it('own-scope settlements and param-targeted vendor routes still pass', async () => {
    await expect(
      runGuard('scoped', ['subscriptions.manage'], {
        method: 'POST',
        path: '/settlements',
        body: { vendorId: SCOPE },
      }),
    ).resolves.toBe(true);
    await expect(
      runGuard('scoped', ['subscriptions.manage'], {
        method: 'GET',
        path: '/settlements',
        query: { vendorId: SCOPE },
      }),
    ).resolves.toBe(true);
    await expect(
      runGuard('scoped', ['subscriptions.manage'], {
        method: 'POST',
        path: `/subscriptions/vendor/${SCOPE}/freeze`,
        params: { vendorId: SCOPE },
      }),
    ).resolves.toBe(true);
    await expect(
      runGuard('scoped', ['subscriptions.manage'], {
        method: 'POST',
        path: `/subscriptions/vendor/${OTHER}/freeze`,
        params: { vendorId: OTHER },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('3) team grant resolves the :id row, never the query', () => {
  it('other vendor product + ?vendorId=<team vendor> 403; own product passes', async () => {
    await expect(
      runGuard('team', ['products.update'], {
        method: 'PATCH',
        params: { id: PRODUCT_OTHER },
        query: { vendorId: SCOPE },
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard('team', ['products.update'], {
        method: 'PATCH',
        params: { id: PRODUCT_MINE },
      }),
    ).resolves.toBe(true);
    await expect(
      runGuard('team', ['products.update'], {
        method: 'PATCH',
        params: { id: PLAN },
        query: { vendorId: SCOPE },
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
