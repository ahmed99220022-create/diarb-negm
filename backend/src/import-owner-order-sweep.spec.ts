// Import/apply owner-before-fingerprint sweep (synthetic, no DB):
// a non-owner must get 403 even when the fingerprint/options are
// missing or malformed; the owner without a fingerprint stays 400;
// the owner with the correct preview fingerprint succeeds.
import { CatalogService, VendorsController } from './catalog/catalog.module';
import { PRODUCT_IMPORT_HEADERS } from './catalog/product-excel';
import { OpsService } from './ops/ops.module';
import { ActionExecutorService } from './action-registry/action-executor.service';
import { AppConfig, User, Vendor } from './entities';

const VENDOR_ID = '11111111-1111-4111-8111-111111111111';
const OWNER = 'owner-1';
const STRANGER = 'stranger-1';
const status = (p: Promise<unknown> | (() => Promise<unknown>)) =>
  (typeof p === 'function' ? Promise.resolve().then(p) : p).then(
    () => 200,
    (e: { status?: number; getStatus?: () => number }) =>
      e.status ?? e.getStatus?.() ?? 500,
  );

// ---------- catalog product import ----------
function makeCatalog() {
  const vendor = {
    id: VENDOR_ID,
    ownerId: OWNER,
    categoryId: 'cat-1',
    status: 'approved',
  };
  const usersById: Record<string, Record<string, unknown>> = {
    [OWNER]: { id: OWNER, role: 'vendor', status: 'active', fullName: 'O' },
    [STRANGER]: {
      id: STRANGER,
      role: 'vendor',
      status: 'active',
      fullName: 'S',
      customRoleId: null,
      scopeVendorId: null,
    },
  };
  const configRows = new Map<string, Record<string, unknown>>();
  const appConfigRepo = {
    findOne: ({ where }: { where: { key: string } }) =>
      Promise.resolve(configRows.get(where.key) ?? null),
    create: (x: Record<string, unknown>) => x,
    save: (x: Record<string, unknown>) => {
      configRows.set(String(x.key), x);
      return Promise.resolve(x);
    },
  };
  const saved: Array<Record<string, unknown>> = [];
  const genericRepo = {
    findOne: () => Promise.resolve(null),
    find: () => Promise.resolve([]),
    count: () => Promise.resolve(0),
    create: (x: Record<string, unknown>) => x,
    save: (x: unknown) => {
      const rows = (Array.isArray(x) ? x : [x]) as Array<
        Record<string, unknown>
      >;
      const withIds = rows.map((r, i) => ({
        ...r,
        id:
          r.id ??
          `22222222-2222-4222-8222-${String(saved.length + i).padStart(12, '0')}`,
      }));
      saved.push(...withIds);
      return Promise.resolve(Array.isArray(x) ? withIds : withIds[0]);
    },
    remove: () => Promise.resolve(),
  };
  const ds = {
    getRepository: (entity: unknown) =>
      entity === AppConfig
        ? appConfigRepo
        : entity === Vendor
          ? { ...genericRepo, findOne: () => Promise.resolve(vendor) }
          : entity === User
            ? {
                ...genericRepo,
                findOne: ({ where }: { where: { id: string } }) =>
                  Promise.resolve(usersById[where.id] ?? null),
              }
            : genericRepo,
    query: () => Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]),
    transaction: (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        query: () => Promise.resolve([]),
        getRepository: (entity: unknown) =>
          entity === AppConfig ? appConfigRepo : genericRepo,
      }),
  };
  const svc = new CatalogService(
    {} as never,
    {
      findOne: () =>
        Promise.resolve({ id: 'cat-1', slug: 'restaurants', nameAr: 'مطاعم' }),
    } as never,
    { findOne: () => Promise.resolve(vendor) } as never,
    genericRepo as never,
    {
      findOne: ({ where }: { where: { id: string } }) =>
        Promise.resolve(usersById[where.id] ?? null),
    } as never,
    {} as never,
    genericRepo as never,
    {} as never,
    {} as never,
    {} as never,
    ds as never,
    { assertFirstSubscriptionPaid: () => Promise.resolve() } as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { svc, ctrl: new VendorsController(svc), saved };
}
const CSV = `${PRODUCT_IMPORT_HEADERS.join(',')}\nكفتة,320,,كفتة على الفحم,محدودة,25,كيلو,,,,\n`;
const FILE = {
  buffer: Buffer.from(CSV),
  originalname: 'p.csv',
  size: Buffer.byteLength(CSV),
};
const asUser = (id: string) => ({ id, role: 'vendor' }) as never;

describe('catalog products/import owner-before-fingerprint', () => {
  it('non-owner: no fingerprint 403, malformed fingerprint 403, preview malformed mapping 403', async () => {
    const { ctrl } = makeCatalog();
    await expect(
      status(() =>
        ctrl.importProducts(VENDOR_ID, asUser(STRANGER), FILE, {} as never),
      ),
    ).resolves.toBe(403);
    await expect(
      status(() =>
        ctrl.importProducts(VENDOR_ID, asUser(STRANGER), FILE, {
          fingerprint: 'not-hex',
        } as never),
      ),
    ).resolves.toBe(403);
    await expect(
      status(() =>
        ctrl.previewImport(VENDOR_ID, asUser(STRANGER), FILE, {
          mapping: '{bad json',
        } as never),
      ),
    ).resolves.toBe(403);
  });
  it('owner: no fingerprint 400, malformed 400, correct preview fingerprint succeeds', async () => {
    const { ctrl } = makeCatalog();
    await expect(
      status(() =>
        ctrl.importProducts(VENDOR_ID, asUser(OWNER), FILE, {} as never),
      ),
    ).resolves.toBe(400);
    await expect(
      status(() =>
        ctrl.importProducts(VENDOR_ID, asUser(OWNER), FILE, {
          fingerprint: 'not-hex',
        } as never),
      ),
    ).resolves.toBe(400);
    const preview = (await ctrl.previewImport(
      VENDOR_ID,
      asUser(OWNER),
      FILE,
      {} as never,
    )) as { fingerprint: string };
    const out = (await ctrl.importProducts(VENDOR_ID, asUser(OWNER), FILE, {
      fingerprint: preview.fingerprint,
      idempotencyKey: 'sweep-idem-1',
    } as never)) as { createdCount: number };
    expect(out.createdCount).toBe(1);
  });
  it('import/undo + latest: non-owner 403 before batch validation, owner missing batch 400', async () => {
    const { svc } = makeCatalog();
    await expect(
      status(svc.undoImportProducts(VENDOR_ID, STRANGER, undefined)),
    ).resolves.toBe(403);
    await expect(
      status(svc.undoImportProducts(VENDOR_ID, OWNER, undefined)),
    ).resolves.toBe(400);
    await expect(
      status(svc.latestImportBatch(VENDOR_ID, STRANGER)),
    ).resolves.toBe(403);
  });
});

// ---------- ops permissions import ----------
function makeOps() {
  const vendor = { id: VENDOR_ID, ownerId: OWNER, nameAr: 'نشاط' };
  const member = {
    id: 'member-1',
    userId: 'emp-1',
    vendorId: VENDOR_ID,
    status: 'active',
    permissions: [] as string[],
    permissionWindows: [],
    resourceScopes: {},
    emergencyDelegation: null,
  };
  const svc = Object.assign(Object.create(OpsService.prototype), {
    vendors: { findOne: () => Promise.resolve(vendor) },
    vendorOrAdmin: () => Promise.resolve(vendor),
    users: {
      findOne: ({ where }: { where: { id: string } }) =>
        Promise.resolve({ id: where.id, fullName: 'U' }),
      find: () => Promise.resolve([{ id: 'emp-1', fullName: 'E' }]),
    },
    team: { find: () => Promise.resolve([member]) },
    resources: { find: () => Promise.resolve([]) },
    audit: {
      create: (x: Record<string, unknown>) => x,
      save: (x: unknown) => Promise.resolve(x),
    },
    notify: () => Promise.resolve(),
    ds: {
      query: () =>
        Promise.resolve([
          {
            authTimeAt: new Date(),
            stepUpRequired: false,
            revokedAt: null,
            expiresAt: null,
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: 'vendor',
          },
        ]),
      transaction: (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          find: () => Promise.resolve([member]),
          create: (_e: unknown, x: Record<string, unknown>) => x,
          save: (x: unknown) => Promise.resolve(x),
        }),
    },
  }) as OpsService;
  return { svc, member };
}
const PERM_CSV =
  'رقم العضو (memberId) *,كود الصلاحية *,الإجراء *\nmember-1,orders.view,منح\n';
const PERM_FILE = {
  buffer: Buffer.from(PERM_CSV),
  originalname: 'p.csv',
  size: Buffer.byteLength(PERM_CSV),
};

describe('ops permissions-import owner-before-fingerprint', () => {
  it('non-owner no fingerprint 403; owner no fingerprint 400; owner correct fingerprint succeeds', async () => {
    const { svc, member } = makeOps();
    const owner = { id: OWNER, role: 'vendor', sid: 'sid-1' } as never;
    const stranger = { id: STRANGER, role: 'vendor', sid: 'sid-2' } as never;
    await expect(
      status(svc.applyPermissionsImport(VENDOR_ID, stranger, PERM_FILE)),
    ).resolves.toBe(403);
    await expect(
      status(svc.previewPermissionsImport(VENDOR_ID, stranger, PERM_FILE)),
    ).resolves.toBe(403);
    await expect(
      status(svc.applyPermissionsImport(VENDOR_ID, owner, PERM_FILE)),
    ).resolves.toBe(400);
    const preview = await svc.previewPermissionsImport(
      VENDOR_ID,
      owner,
      PERM_FILE,
    );
    const out = await svc.applyPermissionsImport(
      VENDOR_ID,
      owner,
      PERM_FILE,
      preview.fingerprint,
    );
    expect(out.executed).toBe(true);
    expect(member.permissions).toContain('orders.view');
  });
});

// ---------- action-registry execute (apply-like) ----------
describe('admin/actions execute owner-before-validation/fingerprint', () => {
  const prevEnv = process.env.PLATFORM_OWNER_EMAIL;
  beforeAll(() => {
    process.env.PLATFORM_OWNER_EMAIL = 'owner@example.com';
  });
  afterAll(() => {
    if (prevEnv === undefined) delete process.env.PLATFORM_OWNER_EMAIL;
    else process.env.PLATFORM_OWNER_EMAIL = prevEnv;
  });
  function makeExecutor() {
    const usersById: Record<string, Record<string, unknown>> = {
      'platform-owner': {
        id: 'platform-owner',
        role: 'admin',
        email: 'owner@example.com',
        fullName: 'Owner',
        status: 'active',
        customRoleId: null,
        scopeVendorId: null,
      },
      'customer-1': {
        id: 'customer-1',
        role: 'customer',
        email: 'c@example.com',
        fullName: 'C',
        status: 'active',
        customRoleId: null,
        scopeVendorId: null,
      },
    };
    const ds = {
      query: (sql: string) => {
        if (sql.includes('auth_sessions'))
          return Promise.resolve([
            {
              authTimeAt: new Date(),
              stepUpRequired: false,
              revokedAt: null,
              expiresAt: null,
              createdAt: new Date(),
              lastUsedAt: new Date(),
              userRole: 'admin',
            },
          ]);
        if (sql.includes('DELETE FROM action_idempotency_records'))
          return Promise.resolve([{ idempotency_key: 'x' }]);
        return Promise.resolve([{ av: 0, sv: 0, ac: 0, sc: 0 }]);
      },
      getRepository: (e: { name: string }) =>
        e.name === 'User'
          ? {
              findOne: ({ where }: { where: { id: string } }) =>
                Promise.resolve(usersById[where.id] ?? null),
              find: () => Promise.resolve([]),
              count: () => Promise.resolve(0),
            }
          : {
              findOne: () => Promise.resolve(null),
              find: () => Promise.resolve([]),
              count: () => Promise.resolve(0),
            },
    };
    const ex = new ActionExecutorService(
      ds as never,
      {
        create: (x: Record<string, unknown>) => x,
        save: (x: unknown) => Promise.resolve(x),
      } as never,
      {
        findOne: ({ where }: { where: { id: string } }) =>
          Promise.resolve(usersById[where.id] ?? null),
      } as never,
    );
    ex.registerHandler('provider.rollback', {
      preview: () => Promise.resolve({ data: { ok: true }, state: { v: 1 } }),
      previewState: () => Promise.resolve({ v: 1 }),
      execute: () => Promise.resolve({ rolledBack: true }),
    });
    return ex;
  }
  const owner = { id: 'platform-owner', role: 'admin', sid: 'sid-1' } as never;
  const customer = {
    id: 'customer-1',
    role: 'customer',
    sid: 'sid-2',
  } as never;
  it('non-owner: no previewHash 403, extra envelope key 403 (not 400)', async () => {
    const ex = makeExecutor();
    await expect(
      status(
        ex.execute(customer, 'provider.rollback', {
          input: { serviceId: 'ai' },
          confirmText: 'رجوع',
        }),
      ),
    ).resolves.toBe(403);
    await expect(
      status(
        ex.execute(customer, 'provider.rollback', {
          input: { serviceId: 'ai' },
          confirmText: 'رجوع',
          bogus: 1,
        } as never),
      ),
    ).resolves.toBe(403);
  });
  it('owner: no previewHash 400, extra envelope key 400, correct previewHash succeeds', async () => {
    const ex = makeExecutor();
    await expect(
      status(
        ex.execute(owner, 'provider.rollback', {
          input: { serviceId: 'ai' },
          confirmText: 'رجوع',
        }),
      ),
    ).resolves.toBe(400);
    await expect(
      status(
        ex.execute(owner, 'provider.rollback', {
          input: { serviceId: 'ai' },
          confirmText: 'رجوع',
          bogus: 1,
        } as never),
      ),
    ).resolves.toBe(400);
    const preview = await ex.preview(owner, 'provider.rollback', {
      input: { serviceId: 'ai' },
    });
    const out = await ex.execute(owner, 'provider.rollback', {
      input: { serviceId: 'ai' },
      confirmText: 'رجوع',
      previewHash: preview.previewHash,
    });
    expect(out.result).toEqual({ rolledBack: true });
  });
});
