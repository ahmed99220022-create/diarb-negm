// Adv8 api-matrix P2-1/P2-2/P2-3 (2026-12-22, base 4b1c8b0a):
// P2-1 guard/service perm mismatch — routes whose service accepts
//   products.create OR products.update declare both (any-of);
//   update-only team employee passes, create-only gains nothing on
//   update-only routes, a vetoed code does not count and the route
//   closes only when every named code is vetoed/ungranted.
// P2-2 role==='admin' bypass — authority re-read from the DB row;
//   a second admin keeps the documented named-code reach (veto
//   applied at the guard) but does NOT bypass suspended/frozen/
//   unapproved activity state; only the Platform Owner identity
//   is exempt; a forged/stale isAdmin hint grants nothing.
// P2-3 retry freeze check after authorisation (like edit): an
//   unauthorised caller gets 403, never the freeze state.
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { DataSource } from 'typeorm';
import { CatalogService, CreateProductGuard } from './catalog/catalog.module';
import { AppConfig, User, VendorTeamMember } from './entities';

const VENDOR = '11111111-1111-4111-8111-111111111111';
const PID = '33333333-3333-4333-8333-333333333333';
const OWNER_EMAIL = 'ahmed99220022@gmail.com';
const ANY_OF = ['products.create', 'products.update'];

type Row = Record<string, unknown>;
const userRow = (id: string, role = 'customer', email?: string): Row => ({
  id,
  role,
  email: email ?? `${id}@example.com`,
  status: 'active',
  customRoleId: null,
  scopeVendorId: null,
});
const teamRow = (userId: string, permissions: string[], extra: Row = {}) => ({
  vendorId: VENDOR,
  userId,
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
  createdBy: 'merchant',
  createdAt: new Date(Date.now() - 120_000).toISOString(),
});
const veto = (optionKey: string) => ({
  optionKey,
  scope: 'global',
  scopeId: '',
  enabled: false,
  revertTo: null,
  expiresAt: null,
});

interface GuardOpts {
  users?: Record<string, Row>;
  vendor?: Row | null;
  team?: Row | null;
  toggles?: Row[];
}
function guardDs(opts: GuardOpts): DataSource {
  const users = opts.users ?? { emp: userRow('emp') };
  const repos: Record<string, Row> = {
    User: {
      findOne: (q: { where: { id: string } }) =>
        Promise.resolve(users[q.where.id] ?? null),
    },
    Employee: { findOne: () => Promise.resolve(null) },
    Courier: { count: () => Promise.resolve(0) },
    Vendor: {
      count: () => Promise.resolve(0),
      findOne: () =>
        Promise.resolve(
          opts.vendor === undefined
            ? { id: VENDOR, ownerId: 'merchant', status: 'approved' }
            : opts.vendor,
        ),
    },
    RoleEntity: { find: () => Promise.resolve([]) },
    VendorTeamMember: {
      findOne: (q: { where: { userId?: string } }) =>
        Promise.resolve(
          opts.team && opts.team.userId === q.where.userId ? opts.team : null,
        ),
    },
    OptionToggle: {
      find: (q: {
        where: Array<{
          scope: string;
          scopeId: string;
          optionKey: { value: string[] };
        }>;
      }) =>
        Promise.resolve(
          (opts.toggles ?? []).filter((t) =>
            q.where.some(
              (c) =>
                c.scope === t.scope &&
                c.scopeId === t.scopeId &&
                c.optionKey.value.includes(t.optionKey as string),
            ),
          ),
        ),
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
function runGuard(
  declared: string[] | string | undefined,
  userId: string | null,
  opts: GuardOpts = {},
) {
  const reflector = { get: () => declared } as unknown as Reflector;
  const ctx = {
    getHandler: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({
        user: userId ? { id: userId, role: 'customer' } : undefined,
        params: { id: VENDOR },
      }),
    }),
  } as unknown as ExecutionContext;
  return new CreateProductGuard(guardDs(opts), reflector).canActivate(ctx);
}

describe('P2-1 CreateProductGuard any-of (guard == service intent)', () => {
  it('update-only team employee passes an any-of route (was 403)', async () => {
    await expect(
      runGuard(ANY_OF, 'emp', { team: teamRow('emp', ['products.update']) }),
    ).resolves.toBe(true);
  });
  it('create-only team employee passes an any-of route', async () => {
    await expect(
      runGuard(ANY_OF, 'emp', { team: teamRow('emp', ['products.create']) }),
    ).resolves.toBe(true);
  });
  it('create-only employee gains nothing on update-only retry/edit', async () => {
    await expect(
      runGuard(['products.update'], 'emp', {
        team: teamRow('emp', ['products.create']),
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('update-only employee gains nothing on create-only import/latest', async () => {
    await expect(
      runGuard(['products.create'], 'emp', {
        team: teamRow('emp', ['products.update']),
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('no grant / guest / stranger team row are 403', async () => {
    await expect(
      runGuard(ANY_OF, 'emp', { team: teamRow('emp', ['products.view']) }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(runGuard(ANY_OF, null)).rejects.toMatchObject({
      status: 403,
    });
    await expect(runGuard(ANY_OF, 'emp')).rejects.toMatchObject({
      status: 403,
    });
  });
  it('team deny on update leaves create; deny-all closes any-of', async () => {
    await expect(
      runGuard(ANY_OF, 'emp', {
        team: teamRow('emp', ANY_OF, {
          permissionWindows: [denyWindow('products.update')],
        }),
      }),
    ).resolves.toBe(true);
    await expect(
      runGuard(ANY_OF, 'emp', {
        team: teamRow('emp', ANY_OF, {
          permissionWindows: [denyWindow(null)],
        }),
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('global veto of one code: other granted code still counts; both vetoed closes', async () => {
    await expect(
      runGuard(ANY_OF, 'emp', {
        team: teamRow('emp', ANY_OF),
        toggles: [veto('products.create')],
      }),
    ).resolves.toBe(true);
    // update-only holder whose only code is vetoed: closed.
    await expect(
      runGuard(ANY_OF, 'emp', {
        team: teamRow('emp', ['products.update']),
        toggles: [veto('products.update')],
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(ANY_OF, 'emp', {
        team: teamRow('emp', ANY_OF),
        toggles: [veto('products.create'), veto('products.update')],
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('second admin: named code passes, veto on both codes closes; owner never vetoed', async () => {
    const users = {
      admin2: userRow('admin2', 'admin'),
      owner: userRow('owner', 'admin', OWNER_EMAIL),
    };
    await expect(runGuard(ANY_OF, 'admin2', { users })).resolves.toBe(true);
    await expect(
      runGuard(ANY_OF, 'admin2', {
        users,
        toggles: [veto('products.create'), veto('products.update')],
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runGuard(ANY_OF, 'owner', {
        users,
        toggles: [veto('products.create'), veto('products.update')],
      }),
    ).resolves.toBe(true);
  });
  it('pending vendor owner passes any-of (onboarding); declared-empty fails closed', async () => {
    await expect(
      runGuard(ANY_OF, 'merchant', {
        users: { merchant: userRow('merchant') },
        vendor: { id: VENDOR, ownerId: 'merchant', status: 'pending' },
      }),
    ).resolves.toBe(true);
    await expect(
      runGuard([], 'emp', { team: teamRow('emp', ANY_OF) }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

// ---- service level ----
interface SvcOpts {
  vendor?: Row;
  users?: Record<string, Row>;
  team?: Row | null;
  frozen?: boolean;
}
function makeSvc(opts: SvcOpts = {}) {
  const users = opts.users ?? {};
  const vendor = opts.vendor ?? {
    id: VENDOR,
    ownerId: 'merchant',
    status: 'approved',
    activityFrozen: false,
  };
  const product: Row = {
    id: PID,
    vendorId: VENDOR,
    nameAr: 'عسل',
    nameEn: null,
    description: 'وصف',
    descriptionAr: 'وصف',
    descriptionEn: null,
  };
  const svc = Object.create(CatalogService.prototype) as Record<
    string,
    unknown
  > & {
    translationStatus: (
      v: string,
      u: string,
      a?: boolean,
    ) => Promise<{ items: unknown[] }>;
    retryProductTranslation: (
      v: string,
      p: string,
      u: string,
      a?: boolean,
      f?: unknown,
    ) => Promise<unknown>;
    latestImportBatch: (
      v: string,
      u: string,
      a?: boolean,
    ) => Promise<{ batch: unknown }>;
  };
  svc.vendors = { findOne: () => Promise.resolve(vendor) };
  svc.users = {
    findOne: (q: { where: { id: string } }) =>
      Promise.resolve(users[q.where.id] ?? null),
  };
  svc.products = {
    find: () => Promise.resolve([]),
    findOne: () => Promise.resolve(product),
    update: () => Promise.resolve({ affected: 1 }),
  };
  svc.audit = {
    create: (x: Row) => x,
    save: (x: Row) => Promise.resolve(x),
  };
  svc.ds = {
    getRepository: (e: unknown) => {
      if (e === AppConfig)
        return {
          findOne: () =>
            Promise.resolve(
              opts.frozen
                ? { value: { services: { translation: { frozen: true } } } }
                : null,
            ),
        };
      if (e === VendorTeamMember)
        return {
          findOne: (q: { where: { userId?: string } }) =>
            Promise.resolve(
              opts.team && opts.team.userId === q.where.userId
                ? opts.team
                : null,
            ),
        };
      if (e === User) return svc.users;
      return {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      };
    },
  };
  return svc;
}
const adminUsers = {
  admin2: userRow('admin2', 'admin'),
  owner: userRow('owner', 'admin', OWNER_EMAIL),
  emp: userRow('emp'),
  stranger: userRow('stranger'),
};

describe('P2-1/P2-2 service: team perms + admin authority re-read', () => {
  it('update-only team employee reads translation-status; stranger 403', async () => {
    const svc = makeSvc({
      users: adminUsers,
      team: teamRow('emp', ['products.update']),
    });
    await expect(svc.translationStatus(VENDOR, 'emp')).resolves.toMatchObject({
      items: [],
    });
    await expect(
      svc.translationStatus(VENDOR, 'stranger'),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('second admin on approved other vendor: documented named-code reach', async () => {
    const svc = makeSvc({ users: adminUsers });
    await expect(
      svc.translationStatus(VENDOR, 'admin2', true),
    ).resolves.toMatchObject({ items: [] });
    await expect(
      svc.latestImportBatch(VENDOR, 'admin2', true),
    ).resolves.toEqual({ batch: null });
  });
  it('second admin does NOT bypass suspended/frozen activity; platform owner does', async () => {
    for (const vendor of [
      { id: VENDOR, ownerId: 'merchant', status: 'suspended' },
      {
        id: VENDOR,
        ownerId: 'merchant',
        status: 'approved',
        activityFrozen: true,
      },
    ]) {
      const svc = makeSvc({ users: adminUsers, vendor });
      await expect(
        svc.translationStatus(VENDOR, 'admin2', true),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        svc.translationStatus(VENDOR, 'owner', true),
      ).resolves.toMatchObject({ items: [] });
    }
  });
  it('forged/stale isAdmin hint (DB role customer / missing row) grants nothing', async () => {
    const svc = makeSvc({ users: adminUsers });
    await expect(
      svc.translationStatus(VENDOR, 'stranger', true),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      svc.latestImportBatch(VENDOR, 'ghost', true),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('latestImport: create-only team passes, update-only team 403', async () => {
    await expect(
      makeSvc({
        users: adminUsers,
        team: teamRow('emp', ['products.create']),
      }).latestImportBatch(VENDOR, 'emp'),
    ).resolves.toEqual({ batch: null });
    await expect(
      makeSvc({
        users: adminUsers,
        team: teamRow('emp', ['products.update']),
      }).latestImportBatch(VENDOR, 'emp'),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('P2-3 retry: authorisation before freeze (no state leak)', () => {
  it('unauthorised + frozen => 403, not the freeze message', async () => {
    const svc = makeSvc({ users: adminUsers, frozen: true });
    await expect(
      svc.retryProductTranslation(VENDOR, PID, 'stranger', false, 'nameEn'),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('create-only team + frozen => 403 (retry is update-only)', async () => {
    const svc = makeSvc({
      users: adminUsers,
      frozen: true,
      team: teamRow('emp', ['products.create']),
    });
    await expect(
      svc.retryProductTranslation(VENDOR, PID, 'emp', false, 'nameEn'),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('authorised update-only team + frozen => freeze refusal', async () => {
    const svc = makeSvc({
      users: adminUsers,
      frozen: true,
      team: teamRow('emp', ['products.update']),
    });
    await expect(
      svc.retryProductTranslation(VENDOR, PID, 'emp', false, 'nameEn'),
    ).rejects.toThrow(/متجمدة/);
  });
  it('authorised + not frozen => retry succeeds', async () => {
    const svc = makeSvc({
      users: adminUsers,
      team: teamRow('emp', ['products.update']),
    });
    await expect(
      svc.retryProductTranslation(VENDOR, PID, 'emp', false, 'nameEn'),
    ).resolves.toMatchObject({ productId: PID });
  });
});
