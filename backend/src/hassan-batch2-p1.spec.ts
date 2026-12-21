// Hassan batch-2 (backend-core-auth-02) P1 negative tests:
// 1) scope/team vendor resolution: DB error != not-found, an
//    existing :id row with unresolved vendor never falls back to
//    caller-supplied ?vendorId=, cross-vendor spoof 403.
// 2) option toggles fail CLOSED on DB failure (only proven 42P01
//    missing-table reads as no toggles).
// 3) Platform Owner vs Platform Admin levels.
// 4) boot-leader / auth-limiter / HSTS fail-closed pins.
import * as fs from 'fs';
import * as path from 'path';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { DataSource } from 'typeorm';
import type { AuthedUser } from './common';
import {
  assertCanActOnUser,
  assertNotSelfDealing,
  assertPlatformOwnerOnly,
  effectivePermissions,
  effectiveTeamPermissionsWithToggles,
  PermissionsGuard,
} from './rbac';
import { assertBootLeaderGateForBoot } from './boot-leader';
import { securityHeadersMiddleware } from './security-headers';

const SCOPE = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const PRODUCT = '44444444-4444-4444-8444-444444444444';
const OWNER_EMAIL = 'ahmed99220022@gmail.com';

type Repo = {
  findOne?: (q: { where?: Record<string, string> }) => Promise<unknown>;
  find?: () => Promise<unknown[]>;
  count?: () => Promise<number>;
};

function guardDs(opts: {
  mode: 'scoped' | 'team';
  product: 'other' | 'null-vendor' | 'db-error';
}): DataSource {
  const userRow =
    opts.mode === 'scoped'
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
  const repos: Record<string, Repo> = {
    User: { findOne: () => Promise.resolve(userRow) },
    Employee: { findOne: () => Promise.resolve(null) },
    Vendor: {
      count: () => Promise.resolve(0),
      findOne: (q) =>
        Promise.resolve(
          q.where?.id === SCOPE
            ? { id: SCOPE, ownerId: 'u-merchant' }
            : q.where?.id === OTHER
              ? { id: OTHER, ownerId: 'u-other' }
              : null,
        ),
      find: () => Promise.resolve([]),
    },
    Courier: {
      count: () => Promise.resolve(0),
      findOne: () => Promise.resolve(null),
    },
    RoleEntity: {
      find: () => Promise.resolve([]),
      findOne: (q) =>
        Promise.resolve(
          q.where?.id === 'role-1'
            ? {
                id: 'role-1',
                name: 'scoped_role',
                permissions: ['products.update'],
              }
            : null,
        ),
    },
    VendorTeamMember: {
      findOne: (q) =>
        Promise.resolve(
          opts.mode === 'team' && q.where?.vendorId === SCOPE
            ? {
                userId: 'u-team',
                vendorId: SCOPE,
                status: 'active',
                permissions: ['products.update'],
              }
            : null,
        ),
      find: () => Promise.resolve([]),
    },
    Product: {
      findOne: () => {
        if (opts.product === 'db-error')
          return Promise.reject(
            Object.assign(new Error('db timeout'), { code: '57014' }),
          );
        if (opts.product === 'null-vendor')
          return Promise.resolve({ id: PRODUCT, vendorId: null });
        return Promise.resolve({ id: PRODUCT, vendorId: OTHER });
      },
    },
  };
  return {
    getRepository: (e: { name: string }): Repo =>
      repos[e.name] ?? {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      },
  } as unknown as DataSource;
}

async function runGuard(
  mode: 'scoped' | 'team',
  product: 'other' | 'null-vendor' | 'db-error',
) {
  const reflector = {
    getAllAndOverride: () => ['products.update'],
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
        method: 'PATCH',
        path: `/products/${PRODUCT}`,
        params: { id: PRODUCT },
        // the spoof: caller claims his own scope vendor
        query: { vendorId: SCOPE },
        body: { vendorId: SCOPE },
      }),
    }),
  } as unknown as ExecutionContext;
  return new PermissionsGuard(
    reflector,
    guardDs({ mode, product }),
  ).canActivate(ctx);
}

describe('Hassan batch-2 P1 — scope/team resolution fail-closed', () => {
  it('scoped employee: cross-vendor product + ?vendorId=<scope> spoof = 403', async () => {
    await expect(runGuard('scoped', 'other')).rejects.toMatchObject({
      status: 403,
    });
  });
  it('scoped employee: DB error resolving the row denies 403, never falls back to spoofed vendorId', async () => {
    // Ported onto be1aa4d3: findScopeRow already converts a scope
    // DB error into a 403 denial (stronger than propagating).
    await expect(runGuard('scoped', 'db-error')).rejects.toMatchObject({
      status: 403,
    });
  });
  it('scoped employee: existing row with unresolved vendor + spoof = 403', async () => {
    await expect(runGuard('scoped', 'null-vendor')).rejects.toMatchObject({
      status: 403,
    });
  });
  it('team member: cross-vendor product + ?vendorId=<his vendor> spoof = 403', async () => {
    await expect(runGuard('team', 'other')).rejects.toMatchObject({
      status: 403,
    });
  });
  it('team member: DB error resolving the row denies 403', async () => {
    await expect(runGuard('team', 'db-error')).rejects.toMatchObject({
      status: 403,
    });
  });
  it('team member: existing row with unresolved vendor + spoof = 403', async () => {
    await expect(runGuard('team', 'null-vendor')).rejects.toMatchObject({
      status: 403,
    });
  });
});

function toggleDs(toggleError: Error | null): DataSource {
  const repos: Record<string, Repo> = {
    Employee: { findOne: () => Promise.resolve(null) },
    Vendor: { count: () => Promise.resolve(0) },
    Courier: { count: () => Promise.resolve(0) },
    RoleEntity: { find: () => Promise.resolve([]) },
    OptionToggle: {
      find: () =>
        toggleError ? Promise.reject(toggleError) : Promise.resolve([]),
    },
  };
  return {
    getRepository: (e: { name: string }): Repo =>
      repos[e.name] ?? {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      },
  } as unknown as DataSource;
}

const dbUser = {
  id: 'u1',
  status: 'active',
  role: 'customer',
  customRoleId: null,
  scopeVendorId: null,
} as never;
const authed = { id: 'u1' } as unknown as AuthedUser;
const teamRow = {
  vendorId: SCOPE,
  userId: 'u1',
  status: 'active',
  permissions: ['products.update'],
} as never;

describe('Hassan batch-2 P1 — option toggles fail closed', () => {
  const timeout = Object.assign(new Error('toggle db timeout'), {
    code: '57014',
  });
  const missing = Object.assign(new Error('no table'), { code: '42P01' });
  it('effectivePermissions: toggle DB failure empties permissions (disable never silently lifts)', async () => {
    // Ported onto be1aa4d3: fail-closed = no permissions at all
    // until toggle state is readable (not a thrown 500).
    const eff = await effectivePermissions(toggleDs(timeout), authed, dbUser);
    expect(eff.permissions).toEqual([]);
    expect(eff.customRolePermissions).toEqual([]);
  });
  it('effectivePermissions: proven 42P01 still reads as no toggles', async () => {
    const eff = await effectivePermissions(toggleDs(missing), authed, dbUser);
    expect(eff.permissions.length).toBeGreaterThan(0);
  });
  it('effectiveTeamPermissionsWithToggles: DB failure empties, 42P01 keeps base', async () => {
    await expect(
      effectiveTeamPermissionsWithToggles(toggleDs(timeout), teamRow),
    ).resolves.toEqual([]);
    await expect(
      effectiveTeamPermissionsWithToggles(toggleDs(missing), teamRow),
    ).resolves.toContain('products.update');
  });
});

function usersDs(rows: Record<string, unknown>): DataSource {
  return {
    getRepository: () => ({
      findOne: (q: { where?: { id?: string } }) =>
        Promise.resolve(rows[q.where?.id ?? ''] ?? null),
    }),
  } as unknown as DataSource;
}

describe('Hassan batch-2 P1 — Platform Owner vs Platform Admin', () => {
  const owner = { id: 'owner', role: 'admin', email: OWNER_EMAIL };
  const otherAdmin = { id: 'admin2', role: 'admin', email: 'x@example.com' };
  const customer = { id: 'cust', role: 'customer', email: 'c@example.com' };
  it('perm-grant: owner passes, another admin is a delegate = 403', async () => {
    await expect(
      assertPlatformOwnerOnly(usersDs({ owner }), {
        id: 'owner',
      } as AuthedUser),
    ).resolves.toBeUndefined();
    await expect(
      assertPlatformOwnerOnly(usersDs({ admin2: otherAdmin }), {
        id: 'admin2',
      } as AuthedUser),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('self-dealing exemption is the owner alone, not any admin', async () => {
    await expect(
      assertNotSelfDealing(
        usersDs({ admin2: otherAdmin }),
        {
          id: 'admin2',
        } as AuthedUser,
        'admin2',
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertNotSelfDealing(
        usersDs({ owner }),
        { id: 'owner' } as AuthedUser,
        'owner',
      ),
    ).resolves.toBeUndefined();
  });
  it('non-owner admin cannot act on the owner account, can act on a customer', async () => {
    const ds = usersDs({ admin2: otherAdmin, owner, cust: customer });
    await expect(
      assertCanActOnUser(ds, { id: 'admin2' } as AuthedUser, 'owner'),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertCanActOnUser(ds, { id: 'admin2' } as AuthedUser, 'cust'),
    ).resolves.toBeUndefined();
  });
});

describe('Hassan batch-2 — boot/limiter/HSTS fail-closed', () => {
  it('boot leader lock failure is fatal in production, tolerated locally, gate-off is operator choice', () => {
    expect(() =>
      assertBootLeaderGateForBoot({ reason: 'lock-error' }, true),
    ).toThrow();
    expect(() =>
      assertBootLeaderGateForBoot(
        { reason: 'transaction-pooler-no-dedicated-lock' },
        true,
      ),
    ).toThrow();
    expect(() =>
      assertBootLeaderGateForBoot({ reason: 'lock-error' }, false),
    ).not.toThrow();
    expect(() =>
      assertBootLeaderGateForBoot({ reason: 'gate-off' }, true),
    ).not.toThrow();
    expect(() =>
      assertBootLeaderGateForBoot({ reason: 'acquired' }, true),
    ).not.toThrow();
  });
  it('HSTS only on req.secure, never a raw x-forwarded-proto header', () => {
    const run = (req: {
      headers: Record<string, string>;
      secure?: boolean;
    }) => {
      const headers: Record<string, string> = {};
      securityHeadersMiddleware()(
        req,
        { setHeader: (k: string, v: string) => void (headers[k] = v) },
        () => undefined,
      );
      return headers;
    };
    expect(
      run({ headers: {}, secure: true })['Strict-Transport-Security'],
    ).toContain('max-age=31536000');
    expect(
      run({ headers: { 'x-forwarded-proto': 'https' } })[
        'Strict-Transport-Security'
      ],
    ).toBeUndefined();
  });
  it('main.ts pins: auth limiter 503 fail-closed, owner-password/scheduler fatal in prod', () => {
    const main = fs.readFileSync(path.join(__dirname, 'main.ts'), 'utf-8');
    expect(main).not.toContain('catch(() => next())');
    // limiter failure fails closed via authLimiterUnavailable (503
    // in rate-limit-window.ts), never next()
    expect(main).toContain('authLimiterUnavailable(res)');
    const rlw = fs.readFileSync(
      path.join(__dirname, 'rate-limit-window.ts'),
      'utf-8',
    );
    expect(rlw).toContain('res.status(503)');
    // owner-password rotation failure is fatal in production
    expect(main).toContain('[owner-password] not applied in production');
    expect(main).toContain(
      'assertBootLeaderGateForBoot(bootGate, isProductionLike())',
    );
  });
});
