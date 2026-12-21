// RBAC fail-closed (Hassan batch 2 + Claude, 2026-12-21) —
// negative pins for four defects:
// 1) assertScopeConfines turned a DB error into "row not found"
//    and fell back to caller-supplied ?vendorId=/body vendorId.
// 2) effectivePermissions / effectiveTeamPermissionsWithToggles
//    returned the un-vetoed base set when the toggle read failed;
//    only a PROVEN 42P01 (missing table) may be tolerated.
// 3) teamGrantsAll fell back to vendorIdParam/?vendorId= when the
//    :id row's vendor did not resolve; fallback is only for
//    routes designed for it (no :id, :vendorId param, GET list
//    ?vendorId=, broadcast-quote).
// 4) Owner identity was inconsistent (any admin = owner in most
//    asserts, admin + owner email only for destructive): explicit
//    Platform Owner / Admin / Delegated levels, per-operation
//    policy documented at assertPlatformOwnerOnly in rbac.ts.
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';
import type { OptionToggleRow } from './option-toggles';
import {
  PermissionsGuard,
  assertCanActOnUser,
  assertDestructiveOwnerOnly,
  assertNotSelfDealing,
  assertOwnerOrGranted,
  assertOwnerOrGrantedForVendor,
  assertPlatformOwnerOnly,
  effectivePermissions,
  effectiveTeamPermissionsWithToggles,
  isProvenMissingTableError,
  platformAuthorityLevel,
} from './rbac';

const OWNER_EMAIL = 'ahmed99220022@gmail.com';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const PRODUCT_A = '33333333-3333-4333-8333-333333333333';
const PRODUCT_B = '44444444-4444-4444-8444-444444444444';
const PRODUCT_NO_VENDOR = '55555555-5555-4555-8555-555555555555';
const REFUND_B = '66666666-6666-4666-8666-666666666666';

const timeoutError = () =>
  Object.assign(new Error('canceling statement due to statement timeout'), {
    code: '57014',
  });
const missingTableError = () =>
  Object.assign(new Error('relation "option_toggles" does not exist'), {
    driverError: { code: '42P01' },
  });

interface UserRow {
  id: string;
  status: string;
  role: string;
  email: string;
  customRoleId: string | null;
  scopeVendorId: string | null;
}
interface Opts {
  users?: Record<string, UserRow>;
  rolePerms?: string[];
  team?: Record<string, Record<string, unknown>>;
  toggles?: OptionToggleRow[];
  toggleError?: Error;
  rowError?: Record<string, Error>;
}

const user = (p: Partial<UserRow> & { id: string }): UserRow => ({
  status: 'active',
  role: 'customer',
  email: `${p.id}@example.com`,
  customRoleId: null,
  scopeVendorId: null,
  ...p,
});

function mockDs(opts: Opts = {}): DataSource {
  const users: Record<string, UserRow> = opts.users ?? {
    'u-emp': user({ id: 'u-emp' }),
  };
  const vendors: Record<string, { id: string; ownerId: string }> = {
    [A]: { id: A, ownerId: 'u-merchant-a' },
    [B]: { id: B, ownerId: 'u-merchant-b' },
  };
  const rows: Record<string, Record<string, Record<string, unknown>>> = {
    Product: {
      [PRODUCT_A]: { id: PRODUCT_A, vendorId: A },
      [PRODUCT_B]: { id: PRODUCT_B, vendorId: B },
      [PRODUCT_NO_VENDOR]: { id: PRODUCT_NO_VENDOR, vendorId: null },
    },
    RefundRequest: {
      [REFUND_B]: { id: REFUND_B, vendorId: B, userId: 'u-cust' },
    },
  };
  type RepoQuery = {
    where?:
      | {
          id?: string;
          vendorId?: string;
          scope?: string;
          scopeId?: string;
          optionKey?: { value?: string[] };
        }
      | Array<{
          scope?: string;
          scopeId?: string;
          optionKey?: { value?: string[] };
        }>;
  };
  type RepoStub = {
    findOne?: (q?: RepoQuery) => Promise<unknown>;
    find?: (q?: RepoQuery) => Promise<unknown>;
    count?: () => Promise<number>;
  };
  const repos: Record<string, RepoStub> = {
    User: {
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          users[(q?.where as { id?: string } | undefined)?.id ?? ''] ?? null,
        ),
    },
    Employee: { findOne: () => Promise.resolve(null) },
    Courier: {
      count: () => Promise.resolve(0),
      findOne: () => Promise.resolve(null),
    },
    Vendor: {
      count: () => Promise.resolve(0),
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          vendors[(q?.where as { id?: string } | undefined)?.id ?? ''] ?? null,
        ),
      find: () => Promise.resolve([]),
    },
    RoleEntity: {
      find: () => Promise.resolve([]),
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          (q?.where as { id?: string; name?: string } | undefined)?.id ===
            'role-1' ||
            (q?.where as { name?: string } | undefined)?.name === 'role-1'
            ? {
                id: 'role-1',
                name: 'staff-role',
                permissions: opts.rolePerms ?? [],
              }
            : null,
        ),
    },
    VendorTeamMember: {
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          opts.team?.[
            (q?.where as { vendorId?: string } | undefined)?.vendorId ?? ''
          ] ?? null,
        ),
      find: () => Promise.resolve(Object.values(opts.team ?? {})),
    },
    OptionToggle: {
      find: (q?: RepoQuery) => {
        if (opts.toggleError) return Promise.reject(opts.toggleError);
        type ToggleClause = {
          scope?: string;
          scopeId?: string;
          optionKey?: { value?: string[] };
        };
        const clauses: Array<ToggleClause | undefined> = Array.isArray(q?.where)
          ? q.where
          : [q?.where];
        return Promise.resolve(
          (opts.toggles ?? []).filter((t) =>
            clauses.some(
              (c) =>
                c &&
                c.scope === t.scope &&
                c.scopeId === t.scopeId &&
                (c.optionKey?.value ?? []).includes(t.optionKey),
            ),
          ),
        );
      },
    },
  };
  for (const [name, byId] of Object.entries(rows)) {
    repos[name] = {
      findOne: (q?: RepoQuery) => {
        const err = opts.rowError?.[name];
        if (err) return Promise.reject(err);
        return Promise.resolve(
          byId[(q?.where as { id?: string } | undefined)?.id ?? ''] ?? null,
        );
      },
    };
  }
  return {
    getRepository: (e: { name: string }) =>
      repos[e.name] ?? {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      },
    query: () => Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]),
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

const denyWindow = (code: string | null) => ({
  id: 'w1',
  code,
  effect: 'deny',
  startsAt: new Date(Date.now() - 60_000).toISOString(),
  endsAt: new Date(Date.now() + 60_000).toISOString(),
  createdBy: 'u-merchant-a',
  createdAt: new Date(Date.now() - 120_000).toISOString(),
});

function runGuard(
  required: string[],
  req: Record<string, unknown>,
  opts: Opts = {},
  userId = 'u-emp',
) {
  const reflector = {
    getAllAndOverride: () => required,
  } as unknown as Reflector;
  const ctx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({
        user: { id: userId, role: 'customer' },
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

const authed = (id: string): AuthedUser => ({ id }) as unknown as AuthedUser;

describe('1) assertScopeConfines — DB error / unresolved row never falls back', () => {
  const scoped: Opts = {
    users: {
      'u-staff': user({
        id: 'u-staff',
        customRoleId: 'role-1',
        scopeVendorId: A,
      }),
    },
    rolePerms: ['payments.view'],
  };
  it('cross-vendor refund + ?vendorId=<scope> spoof is 403', async () => {
    await expect(
      runGuard(
        ['payments.view'],
        {
          method: 'POST',
          path: `/refunds/${REFUND_B}/approve`,
          params: { id: REFUND_B },
          query: { vendorId: A },
        },
        scoped,
        'u-staff',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('DB timeout resolving the :id row denies instead of trusting ?vendorId=', async () => {
    await expect(
      runGuard(
        ['payments.view'],
        {
          method: 'POST',
          path: `/refunds/${REFUND_B}/approve`,
          params: { id: REFUND_B },
          query: { vendorId: A },
          body: { vendorId: A },
        },
        { ...scoped, rowError: { RefundRequest: timeoutError() } },
        'u-staff',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('existing row with unresolved vendor denies, no caller fallback', async () => {
    await expect(
      runGuard(
        ['payments.view'],
        {
          method: 'PATCH',
          params: { id: PRODUCT_NO_VENDOR },
          query: { vendorId: A },
        },
        scoped,
        'u-staff',
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it(':vendorId param naming another vendor than the :id row denies', async () => {
    await expect(
      runGuard(
        ['payments.view'],
        { params: { vendorId: A, id: PRODUCT_B } },
        scoped,
        'u-staff',
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['payments.view'],
        { params: { vendorId: A, id: PRODUCT_A } },
        scoped,
        'u-staff',
      ),
    ).resolves.toBe(true);
  });
});

describe('2) toggle reads fail closed except proven 42P01', () => {
  it('isProvenMissingTableError requires the structured code', () => {
    expect(isProvenMissingTableError({ code: '42P01' })).toBe(true);
    expect(isProvenMissingTableError(missingTableError())).toBe(true);
    expect(isProvenMissingTableError(timeoutError())).toBe(false);
    // Message substring alone is never proof.
    expect(
      isProvenMissingTableError(new Error('42P01 relation does not exist')),
    ).toBe(false);
    expect(isProvenMissingTableError(null)).toBe(false);
  });
  it('effectivePermissions: toggle DB timeout empties the set, 42P01 keeps base', async () => {
    const denied = await effectivePermissions(
      mockDs({ toggleError: timeoutError() }),
      authed('u-emp'),
    );
    expect(denied.permissions).toEqual([]);
    expect(denied.customRolePermissions).toEqual([]);
    const tolerated = await effectivePermissions(
      mockDs({ toggleError: missingTableError() }),
      authed('u-emp'),
    );
    expect(tolerated.permissions).toContain('orders.view');
  });
  it('effectiveTeamPermissionsWithToggles: timeout [], 42P01 base, global disable vetoes', async () => {
    const row = teamRow(A, ['products.update', 'orders.view']);
    await expect(
      effectiveTeamPermissionsWithToggles(
        mockDs({ toggleError: timeoutError() }),
        row,
      ),
    ).resolves.toEqual([]);
    await expect(
      effectiveTeamPermissionsWithToggles(
        mockDs({ toggleError: missingTableError() }),
        row,
      ),
    ).resolves.toEqual(['orders.view', 'products.update']);
    await expect(
      effectiveTeamPermissionsWithToggles(
        mockDs({
          toggles: [
            {
              optionKey: 'products.update',
              scope: 'global',
              scopeId: '',
              enabled: false,
              revertTo: null,
              expiresAt: null,
            },
          ],
        }),
        row,
      ),
    ).resolves.toEqual(['orders.view']);
  });
});

describe('3) teamGrantsAll — fallback only for designed routes', () => {
  const grant: Opts = { team: { [A]: teamRow(A, ['products.update']) } };
  it('other-vendor product + ?vendorId=<team vendor> spoof is 403; own passes', async () => {
    await expect(
      runGuard(
        ['products.update'],
        {
          method: 'PATCH',
          params: { id: PRODUCT_B },
          query: { vendorId: A },
        },
        grant,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['products.update'],
        { method: 'PATCH', params: { id: PRODUCT_A } },
        grant,
      ),
    ).resolves.toBe(true);
  });
  it('DB timeout resolving the product denies instead of trusting ?vendorId=', async () => {
    await expect(
      runGuard(
        ['products.update'],
        {
          method: 'PATCH',
          params: { id: PRODUCT_B },
          query: { vendorId: A },
        },
        { ...grant, rowError: { Product: timeoutError() } },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('existing row with unresolved vendor + ?vendorId= is 403', async () => {
    await expect(
      runGuard(
        ['products.update'],
        {
          method: 'PATCH',
          params: { id: PRODUCT_NO_VENDOR },
          query: { vendorId: A },
        },
        grant,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('non-UUID :id never falls back to ?vendorId=', async () => {
    await expect(
      runGuard(
        ['products.update'],
        {
          method: 'PATCH',
          params: { id: 'mine' },
          query: { vendorId: A },
        },
        grant,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('designed fallback: GET list ?vendorId= passes, POST query spoof denies', async () => {
    const pay: Opts = { team: { [A]: teamRow(A, ['payments.view']) } };
    await expect(
      runGuard(
        ['payments.view'],
        { method: 'GET', path: '/payments/vendor', query: { vendorId: A } },
        pay,
      ),
    ).resolves.toBe(true);
    await expect(
      runGuard(
        ['payments.view'],
        { method: 'POST', path: '/payments/vendor', query: { vendorId: A } },
        pay,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['payments.view'],
        { method: 'GET', path: '/payments/vendor', query: { vendorId: B } },
        pay,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('deny window, expired membership and global disable all close the team grant', async () => {
    await expect(
      runGuard(
        ['products.update'],
        { method: 'PATCH', params: { id: PRODUCT_A } },
        {
          team: {
            [A]: teamRow(A, ['products.update'], {
              permissionWindows: [denyWindow('products.update')],
            }),
          },
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['products.update'],
        { method: 'PATCH', params: { id: PRODUCT_A } },
        {
          team: {
            [A]: teamRow(A, ['products.update'], {
              permissionWindows: [denyWindow(null)],
            }),
          },
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['products.update'],
        { method: 'PATCH', params: { id: PRODUCT_A } },
        {
          team: {
            [A]: teamRow(A, ['products.update'], {
              expiresAt: new Date(Date.now() - 1000),
            }),
          },
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(
        ['products.update'],
        { method: 'PATCH', params: { id: PRODUCT_A } },
        {
          ...grant,
          toggles: [
            {
              optionKey: 'products.update',
              scope: 'global',
              scopeId: '',
              enabled: false,
              revertTo: null,
              expiresAt: null,
            },
          ],
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('4) explicit Platform Owner / Admin / Delegated levels', () => {
  const users: Record<string, UserRow> = {
    owner: user({ id: 'owner', role: 'admin', email: OWNER_EMAIL }),
    admin2: user({ id: 'admin2', role: 'admin', email: 'a2@example.com' }),
    admin3: user({ id: 'admin3', role: 'admin', email: 'a3@example.com' }),
    staff: user({ id: 'staff', customRoleId: 'role-1' }),
    cust: user({ id: 'cust' }),
  };
  const ds = () => mockDs({ users, rolePerms: ['vendors.manage'] });

  it('platformAuthorityLevel distinguishes owner identity from admin', () => {
    expect(platformAuthorityLevel(users.owner)).toBe('platform-owner');
    expect(platformAuthorityLevel(users.admin2)).toBe('admin');
    expect(platformAuthorityLevel(users.staff, true)).toBe('delegated');
    expect(platformAuthorityLevel(users.cust)).toBe('none');
    expect(platformAuthorityLevel(null)).toBe('none');
  });
  it('permission granting + destructive execution are owner-email only', async () => {
    await expect(
      assertPlatformOwnerOnly(ds(), authed('owner')),
    ).resolves.toBeUndefined();
    await expect(
      assertPlatformOwnerOnly(ds(), authed('admin2')),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertDestructiveOwnerOnly(ds(), authed('owner')),
    ).resolves.toBeUndefined();
    await expect(
      assertDestructiveOwnerOnly(ds(), authed('admin2')),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('self-dealing exemption is owner-email only', async () => {
    await expect(
      assertNotSelfDealing(ds(), authed('owner'), 'owner'),
    ).resolves.toBeUndefined();
    await expect(
      assertNotSelfDealing(ds(), authed('admin2'), 'admin2'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertNotSelfDealing(ds(), authed('admin2'), 'cust'),
    ).resolves.toBeUndefined();
  });
  it('assertOwnerOrGranted: empty list owner-only, named code admin/delegated', async () => {
    await expect(
      assertOwnerOrGranted(ds(), authed('owner'), []),
    ).resolves.toBeUndefined();
    await expect(
      assertOwnerOrGranted(ds(), authed('admin2'), []),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertOwnerOrGranted(ds(), authed('admin2'), ['vendors.manage']),
    ).resolves.toBeUndefined();
    await expect(
      assertOwnerOrGranted(ds(), authed('staff'), ['vendors.manage']),
    ).resolves.toBeUndefined();
    await expect(
      assertOwnerOrGranted(ds(), authed('staff'), ['admin.config']),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertOwnerOrGrantedForVendor(ds(), authed('admin2'), A, []),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertOwnerOrGrantedForVendor(ds(), authed('owner'), A, []),
    ).resolves.toBeUndefined();
  });
  it('assertCanActOnUser: admin never acts on owner or another admin', async () => {
    await expect(
      assertCanActOnUser(ds(), authed('owner'), 'admin2'),
    ).resolves.toBeUndefined();
    await expect(
      assertCanActOnUser(ds(), authed('admin2'), 'owner'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertCanActOnUser(ds(), authed('admin2'), 'admin3'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertCanActOnUser(ds(), authed('admin2'), 'cust'),
    ).resolves.toBeUndefined();
    await expect(
      assertCanActOnUser(ds(), authed('staff'), 'owner'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertCanActOnUser(ds(), authed('staff'), 'admin2'),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('global kill-switch vetoes a second admin, never the owner', async () => {
    const toggles: OptionToggleRow[] = [
      {
        optionKey: 'products.update',
        scope: 'global',
        scopeId: '',
        enabled: false,
        revertTo: null,
        expiresAt: null,
      },
    ];
    await expect(
      runGuard(['products.update'], {}, { users, toggles }, 'owner'),
    ).resolves.toBe(true);
    await expect(
      runGuard(['products.update'], {}, { users, toggles }, 'admin2'),
    ).rejects.toMatchObject({ status: 403 });
  });
});
