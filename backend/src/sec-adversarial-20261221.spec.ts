// Security adversarial fixes 2026-12-21 — negative pins for:
// 1) storage-delete preview lied exists:false (slash-less parent
//    prefix mangled every listed path) + partial-bucket listing
//    read as "absent" instead of failing closed.
// 2) stale_orders.manage escaped scope confinement (platform
//    sweeps by a scope-confined employee).
// 3) admin-only classification was incomplete: hosting.view/pay,
//    stale_orders.*, viewing.delete, ads.delete written on the
//    customer base row reached every customer.
// 4) any admin was treated as the backup owner (create/download/
//    delete of the COMPLETE database); now Platform Owner
//    identity only, grants read metadata only.
// 5) HTTP-level negatives for POST /admin/actions/:id/execute and
//    POST /vendors/:vendorId/team/permissions-import[/preview]:
//    delegate / non-owner admin / no-permission = refusal with
//    zero handler/service effect.
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { JwtAuthGuard } from './common';
import type { AuthedUser } from './common';
import {
  PermissionsGuard,
  assertOwnerOrGranted,
  effectivePermissions,
  isAdminOnlyPermission,
  isPlatformOnlyPermission,
} from './rbac';
import { UploadsService } from './uploads/uploads.module';
import { ResetService } from './reset/reset.module';
import { backupAccessAllowed } from './backup/backup-math';
import { ActionRegistryController } from './action-registry/action-registry.module';
import { ActionExecutorService } from './action-registry/action-executor.service';
import { OpsService, VendorTeamController } from './ops/ops.module';

const OWNER_ID = '00000000-0000-4000-8000-000000000001';
const OWNER_EMAIL = 'ahmed99220022@gmail.com';
const ADMIN2_ID = '00000000-0000-4000-8000-000000000002';
const DELEGATE_ID = '00000000-0000-4000-8000-000000000003';
const SCOPED_ID = '00000000-0000-4000-8000-000000000004';
const CUSTOMER_ID = '00000000-0000-4000-8000-000000000005';
const VENDOR_A = '11111111-1111-4111-8111-111111111111';
const VENDOR_B = '22222222-2222-4222-8222-222222222222';
const ROLE_ID = '33333333-3333-4333-8333-333333333333';

interface UserRow {
  id: string;
  status: string;
  role: string;
  email: string;
  fullName: string;
  customRoleId: string | null;
  scopeVendorId: string | null;
}
const mkUser = (p: Partial<UserRow> & { id: string }): UserRow => ({
  status: 'active',
  role: 'customer',
  email: `${p.id}@example.com`,
  fullName: 'Test',
  customRoleId: null,
  scopeVendorId: null,
  ...p,
});

/** Fake DataSource: users + one custom role + base role rows +
 *  team rows; everything else empty. Capacity query = zeros. */
function fakeDs(opts: {
  users: Record<string, UserRow>;
  rolePerms?: string[];
  baseRows?: Array<{ name: string; permissions: string[] }>;
  team?: Array<Record<string, unknown>>;
}): DataSource {
  const repos: Record<string, Record<string, unknown>> = {
    User: {
      findOne: (q?: { where?: { id?: string } }) =>
        Promise.resolve(opts.users[q?.where?.id ?? ''] ?? null),
      find: () => Promise.resolve([]),
    },
    Employee: { findOne: () => Promise.resolve(null) },
    Courier: {
      count: () => Promise.resolve(0),
      findOne: () => Promise.resolve(null),
    },
    Vendor: {
      count: () => Promise.resolve(0),
      findOne: (q?: { where?: { id?: string } }) =>
        Promise.resolve(
          q?.where?.id === VENDOR_A
            ? { id: VENDOR_A, ownerId: 'merchant-a' }
            : q?.where?.id === VENDOR_B
              ? { id: VENDOR_B, ownerId: 'merchant-b' }
              : null,
        ),
      find: () => Promise.resolve([]),
    },
    RoleEntity: {
      find: (q?: { where?: Array<{ name?: string }> }) =>
        Promise.resolve(
          (opts.baseRows ?? []).filter((r) =>
            (q?.where ?? []).some((w) => w.name === r.name),
          ),
        ),
      findOne: (q?: { where?: { id?: string; name?: string } }) =>
        Promise.resolve(
          q?.where?.id === ROLE_ID
            ? {
                id: ROLE_ID,
                name: 'staff-role',
                permissions: opts.rolePerms ?? [],
              }
            : null,
        ),
    },
    VendorTeamMember: {
      findOne: (q?: { where?: { userId?: string; vendorId?: string } }) =>
        Promise.resolve(
          (opts.team ?? []).find(
            (t) =>
              t.userId === q?.where?.userId &&
              t.vendorId === q?.where?.vendorId,
          ) ?? null,
        ),
      find: () => Promise.resolve(opts.team ?? []),
    },
    OptionToggle: { find: () => Promise.resolve([]) },
  };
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

const authed = (id: string): AuthedUser =>
  ({ id, role: 'customer' }) as AuthedUser;

function runGuard(
  ds: DataSource,
  required: string[],
  userId: string,
  req: Record<string, unknown> = {},
) {
  const guard = new PermissionsGuard(
    { getAllAndOverride: () => required } as unknown as Reflector,
    ds,
  );
  const ctx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => ({
        user: authed(userId),
        params: {},
        query: {},
        method: 'POST',
        path: '/bookings/expire-stale',
        ...req,
      }),
    }),
  } as unknown as ExecutionContext;
  return guard.canActivate(ctx);
}

// ---------- 1) storage preview honesty ----------
describe('storage-delete preview reflects real existence (fail-closed)', () => {
  const prevEnv = { ...process.env };
  beforeAll(() => {
    process.env.SUPABASE_URL = 'https://storage.example.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY =
      'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.signature';
  });
  afterAll(() => {
    process.env = prevEnv;
  });

  function uploadsWith(
    handler: (bucket: string, prefix: string) => unknown,
  ): UploadsService {
    const fetchFn = (url: string, init?: { body?: string }) => {
      const bucket = url.split('/object/list/')[1];
      const prefix =
        (JSON.parse(init?.body ?? '{}') as { prefix?: string }).prefix ?? '';
      const out = handler(bucket, prefix);
      if (out instanceof Error) return Promise.reject(out);
      const status = (out as { __status?: number }).__status ?? 200;
      return Promise.resolve({
        ok: status < 300,
        status,
        json: () => Promise.resolve(out),
        text: () => Promise.resolve(JSON.stringify(out)),
      });
    };
    return new UploadsService(fetchFn as never, undefined);
  }

  const oneObject = (bucket: string, prefix: string) =>
    prefix === 'receipt/u1/'
      ? [
          {
            name: 'a.jpg',
            id: 'obj-1',
            metadata: {
              size: 123,
              eTag: 'etag-1',
              mimetype: 'image/jpeg',
              lastModified: '2026-12-21T00:00:00Z',
            },
          },
        ]
      : [];

  it('slash-less parent prefix still finds the object with size/etag', async () => {
    const svc = uploadsWith(oneObject);
    // The exact call shape that used to lie: parent without '/'.
    const entries = await svc.listObjectsDetailed('receipt/u1');
    expect(entries).toHaveLength(2); // sensitive kind: both buckets listed
    expect(entries[0]).toMatchObject({
      path: 'receipt/u1/a.jpg',
      sizeBytes: 123,
      etag: 'etag-1',
    });
  });

  it('a failed bucket listing throws — never a partial exists:false', async () => {
    const svc = uploadsWith((bucket, prefix) =>
      bucket === 'photos' ? { __status: 500 } : oneObject(bucket, prefix),
    );
    await expect(svc.listObjectsDetailed('receipt/u1/')).rejects.toThrow();
  });

  it('previewStorageObject reports exists:true + size/etag and binds them', async () => {
    const ds = fakeDs({
      users: {
        [OWNER_ID]: mkUser({ id: OWNER_ID, role: 'admin', email: OWNER_EMAIL }),
      },
    });
    const svc = Object.assign(Object.create(ResetService.prototype), {
      ds,
      uploads: uploadsWith(oneObject),
    }) as ResetService;
    const pv = await svc.previewStorageObject(
      'receipt/u1/a.jpg',
      authed(OWNER_ID),
    );
    expect(pv.exists).toBe(true);
    expect(pv.entries[0]).toMatchObject({ sizeBytes: 123, etag: 'etag-1' });
    expect(pv.previewHash).toMatch(/^\d+\.[0-9a-f]{64}$/);
  });

  it('preview of a truly absent object reports exists:false', async () => {
    const ds = fakeDs({
      users: {
        [OWNER_ID]: mkUser({ id: OWNER_ID, role: 'admin', email: OWNER_EMAIL }),
      },
    });
    const svc = Object.assign(Object.create(ResetService.prototype), {
      ds,
      uploads: uploadsWith(() => []),
    }) as ResetService;
    const pv = await svc.previewStorageObject(
      'receipt/u1/nope.jpg',
      authed(OWNER_ID),
    );
    expect(pv.exists).toBe(false);
    expect(pv.entries).toEqual([]);
  });
});

// ---------- 2) stale_orders.manage scope confinement ----------
describe('stale_orders.manage cannot escape scope confinement', () => {
  const scopedDs = () =>
    fakeDs({
      users: {
        [SCOPED_ID]: mkUser({
          id: SCOPED_ID,
          customRoleId: ROLE_ID,
          scopeVendorId: VENDOR_A,
        }),
      },
      rolePerms: ['stale_orders.manage', 'stale_orders.cancel'],
    });

  it('is classified platform-only like its sibling cancel', () => {
    expect(isPlatformOnlyPermission('stale_orders.manage')).toBe(true);
    expect(isPlatformOnlyPermission('stale_orders.cancel')).toBe(true);
  });

  it('scoped employee is denied by the guard (no vendor target to confine to)', async () => {
    await expect(
      runGuard(scopedDs(), ['stale_orders.manage'], SCOPED_ID),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('scoped employee is denied by the service re-check too', async () => {
    await expect(
      assertOwnerOrGranted(scopedDs(), authed(SCOPED_ID), [
        'stale_orders.manage',
      ]),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('unscoped explicit grant still works (owner delegation intact)', async () => {
    const ds = fakeDs({
      users: {
        [DELEGATE_ID]: mkUser({ id: DELEGATE_ID, customRoleId: ROLE_ID }),
      },
      rolePerms: ['stale_orders.manage'],
    });
    await expect(
      runGuard(ds, ['stale_orders.manage'], DELEGATE_ID),
    ).resolves.toBe(true);
    await expect(
      assertOwnerOrGranted(ds, authed(DELEGATE_ID), ['stale_orders.manage']),
    ).resolves.toBeUndefined();
  });
});

// ---------- 3) admin-only classification completeness ----------
describe('admin/financial codes never leak through a base role row', () => {
  const LEAKY = [
    'hosting.view',
    'hosting.pay',
    'stale_orders.manage',
    'stale_orders.cancel',
    'viewing.delete',
    'ads.delete',
    'admin.backup',
    'refunds.execute',
    'subscriptions.manage',
    // A future code nobody classified yet: fail-closed default.
    'future_admin.thing',
  ];

  it('every leaky code is admin-only for base-row purposes', () => {
    for (const code of LEAKY) expect(isAdminOnlyPermission(code)).toBe(true);
    // Genuine base capabilities stay writable on base rows.
    expect(isAdminOnlyPermission('orders.view')).toBe(false);
    expect(isAdminOnlyPermission('products.create')).toBe(false);
  });

  it('written on the customer row, none reach a plain customer', async () => {
    const ds = fakeDs({
      users: { [CUSTOMER_ID]: mkUser({ id: CUSTOMER_ID }) },
      baseRows: [{ name: 'customer', permissions: [...LEAKY, 'orders.view'] }],
    });
    const eff = await effectivePermissions(ds, authed(CUSTOMER_ID));
    for (const code of LEAKY) expect(eff.permissions).not.toContain(code);
    expect(eff.permissions).toContain('orders.view'); // base intact
  });

  it('the same codes still work via an explicit custom role', async () => {
    const ds = fakeDs({
      users: {
        [DELEGATE_ID]: mkUser({ id: DELEGATE_ID, customRoleId: ROLE_ID }),
      },
      rolePerms: ['hosting.pay', 'viewing.delete'],
    });
    const eff = await effectivePermissions(ds, authed(DELEGATE_ID));
    expect(eff.permissions).toContain('hosting.pay');
    expect(eff.permissions).toContain('viewing.delete');
  });
});

// ---------- 4) backup owner identity ----------
describe('complete backup: Platform Owner identity only', () => {
  const base = {
    userStatus: 'active',
    ownerEmail: OWNER_EMAIL,
    customRoleName: null,
    customRolePermissions: null,
    scopeVendorId: null,
  };

  it('owner (admin + owner email) may create/download/delete', () => {
    expect(
      backupAccessAllowed({
        ...base,
        userRole: 'admin',
        userEmail: OWNER_EMAIL,
        action: 'full',
      }),
    ).toBe('owner');
  });

  it('another admin is NOT the owner for a complete backup', () => {
    for (const action of ['full', undefined] as const) {
      expect(
        backupAccessAllowed({
          ...base,
          userRole: 'admin',
          userEmail: 'second-admin@example.com',
          action,
        }),
      ).toBeNull();
    }
    // Adv7-backup P2-11: …and may NOT read metadata by role
    // alone either — explicit admin.backup grant only.
    expect(
      backupAccessAllowed({
        ...base,
        userRole: 'admin',
        userEmail: 'second-admin@example.com',
        action: 'metadata',
      }),
    ).toBeNull();
  });

  it('explicit admin.backup grant: metadata only, never full', () => {
    const granted = {
      ...base,
      userRole: 'customer',
      userEmail: 'keeper@example.com',
      customRoleName: 'backup-keeper',
      customRolePermissions: ['admin.backup'],
    };
    expect(backupAccessAllowed({ ...granted, action: 'full' })).toBeNull();
    expect(backupAccessAllowed({ ...granted, action: 'metadata' })).toBe(
      'granted',
    );
  });

  it('missing email input fails closed for full access', () => {
    expect(
      backupAccessAllowed({ ...base, userRole: 'admin', action: 'full' }),
    ).toBeNull();
  });
});

// ---------- 5) HTTP negatives ----------
describe('HTTP negatives: admin/actions execute + permissions-import', () => {
  let app: INestApplication;
  const handlerCalls: string[] = [];
  const importCalls: string[] = [];

  const users: Record<string, UserRow> = {
    [OWNER_ID]: mkUser({ id: OWNER_ID, role: 'admin', email: OWNER_EMAIL }),
    [ADMIN2_ID]: mkUser({
      id: ADMIN2_ID,
      role: 'admin',
      email: 'second-admin@example.com',
    }),
    [DELEGATE_ID]: mkUser({ id: DELEGATE_ID, customRoleId: ROLE_ID }),
    [CUSTOMER_ID]: mkUser({ id: CUSTOMER_ID }),
    [SCOPED_ID]: mkUser({
      id: SCOPED_ID,
      customRoleId: ROLE_ID,
      scopeVendorId: VENDOR_A,
    }),
  };
  // Delegate/scoped share the role row in this fake: admin.backup
  // (prepare) + vendor_team.manage. Neither may execute/import.
  const ds = fakeDs({
    users,
    rolePerms: ['admin.backup', 'vendor_team.manage'],
    team: [
      {
        userId: DELEGATE_ID,
        vendorId: VENDOR_A,
        status: 'active',
        permissions: ['vendor_team.manage'],
        permissionWindows: [],
        expiresAt: null,
      },
    ],
  });

  beforeAll(async () => {
    const auditRepo = {
      create: (x: unknown) => x,
      save: () => Promise.resolve({}),
    };
    const usersRepo = {
      findOne: (q?: { where?: { id?: string } }) =>
        Promise.resolve(users[q?.where?.id ?? ''] ?? null),
    };
    const executor = new ActionExecutorService(
      ds,
      auditRepo as never,
      usersRepo as never,
    );
    executor.registerHandler('backup.restore', {
      execute: () => {
        handlerCalls.push('backup.restore');
        return Promise.resolve({ restored: true });
      },
    });
    // Read-risk owner-only action for the positive control (adv2):
    // the owner CAN execute, everyone else still cannot.
    executor.registerHandler('provider.status', {
      execute: () => {
        handlerCalls.push('provider.status');
        return Promise.resolve({ ok: true });
      },
    });

    // Real OpsService methods; only the vendor repository is stubbed,
    // matching the real DI (@InjectRepository(Vendor) vendors) that
    // vendorGrantOwnerOnly reads since 767ba09a moved the grant/import
    // paths off vendorOrAdmin. Vendor A belongs to someone else, so
    // the activity-owner assertion inside apply/preview is the real
    // one and must answer 403 (not a 500 from a missing repository).
    const ops = Object.assign(Object.create(OpsService.prototype), {
      vendors: {
        findOne: (q?: { where?: { id?: string } }) =>
          Promise.resolve(
            q?.where?.id === VENDOR_A
              ? { id: VENDOR_A, ownerId: 'merchant-a', nameAr: 'نشاط' }
              : q?.where?.id === VENDOR_B
                ? { id: VENDOR_B, ownerId: 'merchant-b', nameAr: 'نشاط' }
                : null,
          ),
      },
      ds: {
        transaction: () => {
          importCalls.push('transaction');
          return Promise.reject(new Error('must not be reached'));
        },
      },
    }) as OpsService;
    const moduleRef = await Test.createTestingModule({
      controllers: [ActionRegistryController, VendorTeamController],
      providers: [
        { provide: ActionExecutorService, useValue: executor },
        { provide: OpsService, useValue: ops },
        { provide: DataSource, useValue: ds },
        PermissionsGuard,
        Reflector,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest<{
            headers: Record<string, string>;
            user?: AuthedUser;
          }>();
          const id = req.headers['x-test-user'];
          if (!id) return false;
          req.user = authed(id);
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  const executeAs = (userId: string) =>
    request(app.getHttpServer() as never)
      .post('/admin/actions/backup.restore/execute')
      .set('x-test-user', userId)
      .send({ input: { id: VENDOR_A }, confirmText: 'احذف' });

  it('delegate with prepare permission cannot execute (403, handler untouched)', async () => {
    const res = await executeAs(DELEGATE_ID);
    expect(res.status).toBe(403);
    expect(handlerCalls).toEqual([]);
  });

  it('non-owner admin cannot execute (403, handler untouched)', async () => {
    const res = await executeAs(ADMIN2_ID);
    expect(res.status).toBe(403);
    expect(handlerCalls).toEqual([]);
  });

  it('plain customer cannot execute (403, handler untouched)', async () => {
    const res = await executeAs(CUSTOMER_ID);
    expect(res.status).toBe(403);
    expect(handlerCalls).toEqual([]);
  });

  // ADV2 positive/negative controls the first round lacked: owner
  // execute succeeds, unauthenticated and scoped actors refuse.
  const executeStatusAs = (userId?: string) => {
    const r = request(app.getHttpServer() as never).post(
      '/admin/actions/provider.status/execute',
    );
    if (userId) r.set('x-test-user', userId);
    return r.send({ input: {}, idempotencyKey: `adv2-${userId ?? 'anon'}` });
  };

  it('owner CAN execute a read action (positive control, handler runs once)', async () => {
    const res = await executeStatusAs(OWNER_ID);
    expect(res.status).toBe(200);
    expect(handlerCalls).toEqual(['provider.status']);
    handlerCalls.length = 0;
  });

  it('unauthenticated cannot execute (guard refuses, handler untouched)', async () => {
    const res = await executeStatusAs(undefined);
    expect(res.status).toBe(403); // fake guard; real JwtAuthGuard is 401 (e2e)
    expect(handlerCalls).toEqual([]);
  });

  it('scoped employee cannot execute (403, handler untouched)', async () => {
    const res = await executeStatusAs(SCOPED_ID);
    expect(res.status).toBe(403);
    expect(handlerCalls).toEqual([]);
  });

  it('delegate cannot execute even a read action (403, handler untouched)', async () => {
    const res = await executeStatusAs(DELEGATE_ID);
    expect(res.status).toBe(403);
    expect(handlerCalls).toEqual([]);
  });

  const importAs = (userId: string, vendorId: string, preview = false) =>
    request(app.getHttpServer() as never)
      .post(
        `/vendors/${vendorId}/team/permissions-import${preview ? '/preview' : ''}`,
      )
      .set('x-test-user', userId)
      .attach('file', Buffer.from('member,code\n'), 'perms.csv');

  it('customer without vendor_team.manage cannot import (403, no transaction)', async () => {
    const res = await importAs(CUSTOMER_ID, VENDOR_A);
    expect(res.status).toBe(403);
    expect(importCalls).not.toContain('transaction');
  });

  it('scoped employee cannot import into another vendor (403)', async () => {
    const res = await importAs(SCOPED_ID, VENDOR_B);
    expect(res.status).toBe(403);
    expect(importCalls).not.toContain('transaction');
  });

  it('team member (not activity owner) cannot apply import (403, no transaction)', async () => {
    const res = await importAs(DELEGATE_ID, VENDOR_A);
    expect(res.status).toBe(403);
    expect(importCalls).not.toContain('transaction');
  });

  it('team member (not activity owner) cannot preview import either (403)', async () => {
    const res = await importAs(DELEGATE_ID, VENDOR_A, true);
    expect(res.status).toBe(403);
    expect(importCalls).not.toContain('transaction');
  });
});
