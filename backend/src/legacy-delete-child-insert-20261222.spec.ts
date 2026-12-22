// Legacy-delete child-insert window (2026-12-22) — parent row
// lock + recount in the delete transaction does not stop a child
// inserted after the recount when the child column has no FK.
// Proven live on synthetic PG before the fix (orphan=1 for the
// no-FK shape; FK shapes block on KEY SHARE and fail cleanly).
// Fix: creators lock the parent row FOR SHARE inside the insert
// transaction and re-prove it exists (parent-row-lock.ts); the
// category guard also counts products, the employee guard counts
// subordinates, and company delete shares the payment advisory
// lock + recounts after courier unlink. Synthetic rows only.
import { AdminService } from './admin/admin.module';
import { CatalogService } from './catalog/catalog.module';
import { JobsService } from './jobs/jobs.module';
import { OpsService } from './ops/ops.module';
import { PeopleService } from './people/people.module';
import {
  AuditLog,
  Category,
  Courier,
  Delivery,
  DeliveryCompany,
  DeliveryCompanyPayment,
  Department,
  Employee,
  Job,
  Product,
  RoleEntity,
  User,
  Vendor,
} from './entities';
import { withParentRowsAlive } from './parent-row-lock';
import { DEFAULT_PLATFORM_OWNER_EMAIL } from './rbac';

type Row = Record<string, unknown> & { id?: string };
type Svc = Record<string, unknown>;

const OWNER = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const VENDOR = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const actor = { id: OWNER, sub: OWNER, role: 'admin', sid: 'sid-1' };
const ownerRow = {
  id: OWNER,
  role: 'admin',
  email: DEFAULT_PLATFORM_OWNER_EMAIL,
  fullName: 'Ahmed',
  status: 'active',
  customRoleId: null,
  scopeVendorId: null,
  customRoleExpiresAt: null,
  statusExpiresAt: null,
};
const otherRow = {
  id: OTHER,
  role: 'customer',
  email: 'synthetic@example.invalid',
  fullName: 'Synthetic',
  status: 'active',
  customRoleId: null,
  scopeVendorId: null,
  customRoleExpiresAt: null,
  statusExpiresAt: null,
};
const sessionRow = {
  authTimeAt: new Date(),
  stepUpRequired: false,
  revokedAt: null,
  expiresAt: null,
  createdAt: new Date(),
  lastUsedAt: new Date(),
  userRole: 'admin',
};

function makeTx(opts: {
  locked?: Map<unknown, Row | null>;
  repos?: Map<unknown, Row>;
}) {
  const deleted: Array<[unknown, unknown]> = [];
  const audits: Row[] = [];
  const queries: Array<[string, unknown]> = [];
  const repoFor = (entity: unknown): Row => {
    const base = opts.repos?.get(entity) ?? {};
    return {
      findOne: () => Promise.resolve(opts.locked?.get(entity) ?? null),
      find: () => Promise.resolve([]),
      count: () => Promise.resolve(0),
      ...base,
      delete: (criteria: unknown) => {
        deleted.push([entity, criteria]);
        return Promise.resolve({ affected: 1 });
      },
      create: (x: Row) => x,
      save: (x: Row) => {
        if (entity === AuditLog) audits.push(x);
        return Promise.resolve(x);
      },
    };
  };
  const tx = {
    findOne: (entity: unknown) =>
      Promise.resolve(opts.locked?.get(entity) ?? null),
    find: () => Promise.resolve([]),
    getRepository: repoFor,
    create: (_entity: unknown, x: Row) => x,
    save: (entityOrRow: unknown, maybeRow?: Row) => {
      const row = maybeRow ?? (entityOrRow as Row);
      if (row && typeof row === 'object' && 'action' in row) audits.push(row);
      return Promise.resolve(row);
    },
    query: (sql: string, params?: unknown) => {
      queries.push([sql, params]);
      return Promise.resolve([]);
    },
  };
  return { tx, deleted, audits, queries };
}

function makeDs(tx: unknown, initialized = false) {
  return {
    isInitialized: initialized,
    transaction: (cb: (t: unknown) => Promise<unknown>) => cb(tx),
    getRepository: (entity: unknown) => ({
      findOne: (o?: { where?: { id?: string } }) =>
        Promise.resolve(
          entity === User
            ? o?.where?.id === OTHER
              ? otherRow
              : ownerRow
            : null,
        ),
      find: () => Promise.resolve([]),
      count: () => Promise.resolve(0),
      create: (x: Row) => x,
      save: (x: Row) => Promise.resolve(x),
      delete: () => Promise.resolve({ affected: 1 }),
      update: () => Promise.resolve({ affected: 1 }),
    }),
    query: (sql: string) =>
      Promise.resolve(sql.includes('auth_sessions') ? [sessionRow] : []),
  };
}

function baseSvc(proto: object): Svc {
  const svc = Object.create(proto) as Svc;
  svc.assertOwner = () => Promise.resolve(undefined);
  svc.audit = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.users = {
    findOne: (o?: { where?: { id?: string } }) =>
      Promise.resolve(o?.where?.id === OTHER ? otherRow : ownerRow),
    count: () => Promise.resolve(0),
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  return svc;
}

const repo = (row: Row | null, extra: Row = {}): Row => ({
  findOne: () => Promise.resolve(row),
  find: () => Promise.resolve(row ? [row] : []),
  count: () => Promise.resolve(0),
  delete: jest.fn(() => Promise.resolve({ affected: 1 })),
  update: jest.fn(() => Promise.resolve({ affected: 1 })),
  save: jest.fn((x: Row) => Promise.resolve(x)),
  create: (x: Row) => x,
  ...extra,
});

describe('parent-row-lock helper', () => {
  it('parent gone under FOR SHARE -> refuse, insert never runs', async () => {
    const findOne = jest.fn(() => Promise.resolve(null));
    const ds = {
      isInitialized: true,
      transaction: (cb: (tx: unknown) => Promise<unknown>) =>
        cb({ findOne }),
    };
    const insert = jest.fn(() => Promise.resolve('inserted'));
    await expect(
      withParentRowsAlive(
        ds as never,
        [
          {
            entity: Category as never,
            id: TARGET,
            missing: () => new Error('gone'),
          },
        ],
        insert,
      ),
    ).rejects.toThrow('gone');
    expect(insert).not.toHaveBeenCalled();
    expect(findOne).toHaveBeenCalledWith(Category, {
      where: { id: TARGET },
      lock: { mode: 'pessimistic_read' },
    });
  });

  it('parent alive -> insert runs inside the lock transaction', async () => {
    const ds = {
      isInitialized: true,
      transaction: (cb: (tx: unknown) => Promise<unknown>) =>
        cb({ findOne: () => Promise.resolve({ id: TARGET }) }),
    };
    await expect(
      withParentRowsAlive(
        ds as never,
        [
          {
            entity: Category as never,
            id: TARGET,
            missing: () => new Error('gone'),
          },
        ],
        (tx, locked) =>
          Promise.resolve({ inTx: !!tx, parent: locked[0]?.id }),
      ),
    ).resolves.toEqual({ inTx: true, parent: TARGET });
  });

  it('multi-parent locks are taken in stable entity+id order', async () => {
    const seen: string[] = [];
    const ds = {
      isInitialized: true,
      transaction: (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          findOne: (entity: { name: string }, o: { where: { id: string } }) => {
            seen.push(`${entity.name}:${o.where.id}`);
            return Promise.resolve({ id: o.where.id });
          },
        }),
    };
    await withParentRowsAlive(
      ds as never,
      [
        {
          entity: Employee as never,
          id: OTHER,
          missing: () => new Error('gone'),
        },
        {
          entity: Department as never,
          id: TARGET,
          missing: () => new Error('gone'),
        },
      ],
      () => Promise.resolve('ok'),
    );
    expect(seen).toEqual([
      `Department:${TARGET}`,
      `Employee:${OTHER}`,
    ]);
  });

  it('unit fake without initialized ds runs unlocked (legacy repos)', async () => {
    await expect(
      withParentRowsAlive(
        { transaction: () => Promise.reject(new Error('must not open')) } as never,
        [
          {
            entity: Category as never,
            id: TARGET,
            missing: () => new Error('gone'),
          },
        ],
        (tx) => Promise.resolve(tx),
      ),
    ).resolves.toBeNull();
  });
});

describe('legacy delete child-insert guards', () => {
  it('category: products still pointing at it refuse the delete', async () => {
    const svc = baseSvc(CatalogService.prototype);
    const c = { id: TARGET, nameAr: 'قسم' };
    svc.cats = repo(c);
    svc.vendors = repo(null);
    const t = makeTx({
      locked: new Map([[Category, c]]),
      repos: new Map([
        [Vendor, { count: () => Promise.resolve(0) }],
        [Product, { count: () => Promise.resolve(2) }],
      ]),
    });
    svc.ds = makeDs(t.tx);
    await expect(
      (svc.deleteCategory as (a: string, b: unknown) => Promise<Row>).call(
        svc,
        TARGET,
        actor,
      ),
    ).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
  });

  it('employee: subordinates still pointing at the record refuse', async () => {
    const svc = baseSvc(OpsService.prototype);
    const outer = {
      id: TARGET,
      userId: OTHER,
      accountStatus: 'terminated',
      jobTitle: 'مدير',
    };
    svc.employees = repo(outer);
    svc.empActivity = repo(null);
    svc.assertEmployeeDelegateTarget = () => Promise.resolve(undefined);
    svc.realtime = { closeUser: jest.fn() };
    const t = makeTx({
      locked: new Map([
        [Employee, outer],
        [User, otherRow],
      ]),
      repos: new Map([[Employee, { count: () => Promise.resolve(3) }]]),
    });
    svc.ds = makeDs(t.tx);
    await expect(
      (svc.deleteEmployee as (a: string, b: unknown) => Promise<Row>).call(
        svc,
        TARGET,
        actor,
      ),
    ).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
  });

  it('company: snapshot landing during courier unlink refuses + payment lock shared', async () => {
    const svc = baseSvc(PeopleService.prototype);
    const c = { id: TARGET, name: 'شركة', ownerUserId: null, vendorId: null };
    svc.companies = repo(c);
    svc.companyPayments = repo(null);
    svc.deliveries = repo(null);
    svc.getDeliveryCompanyBilling = () =>
      Promise.resolve({ totals: { balance: 0 } });
    svc.auditActorName = () => Promise.resolve('Ahmed');
    let snapshotCounts = 0;
    const t = makeTx({
      locked: new Map([[DeliveryCompany, c]]),
      repos: new Map([
        [DeliveryCompanyPayment, { count: () => Promise.resolve(0) }],
        [
          Delivery,
          {
            count: () => Promise.resolve(snapshotCounts++ === 0 ? 0 : 1),
          },
        ],
        [Courier, { find: () => Promise.resolve([]) }],
      ]),
    });
    svc.ds = makeDs(t.tx);
    await expect(
      (
        svc.deleteDeliveryCompany as (
          a: string,
          b: unknown,
        ) => Promise<Row>
      ).call(svc, TARGET, actor),
    ).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
    expect(
      t.queries.some(
        ([sql, params]) =>
          sql.includes('pg_advisory_xact_lock(hashtext($1))') &&
          JSON.stringify(params).includes(`company-payment:${TARGET}`),
      ),
    ).toBe(true);
  });

  it('applyJob: job deleted under the share lock -> refuse, no insert', async () => {
    const svc = baseSvc(JobsService.prototype);
    const j = { id: TARGET, vendorId: VENDOR, title: 'وظيفة', companyName: 'x' };
    svc.jobs = repo(j);
    svc.vendors = repo({ id: VENDOR, ownerId: OWNER, status: 'approved' });
    svc.vendorMayPublishJobs = () => true;
    svc.assertJobVendorEligible = () => Promise.resolve(undefined);
    const appsSave = jest.fn((x: Row) => Promise.resolve(x));
    svc.apps = repo(null, { save: appsSave });
    svc.users = repo({ ...otherRow, phone: '01012345678', fullName: 'Synthetic' });
    const t = makeTx({ locked: new Map([[Job, null]]) });
    svc.ds = makeDs(t.tx, true);
    await expect(
      (
        svc.applyJob as (
          a: string,
          b: unknown,
          c: unknown,
        ) => Promise<Row>
      ).call(
        svc,
        TARGET,
        { id: OTHER, role: 'customer' },
        { name: 'Synthetic', phone: '01012345678' },
      ),
    ).rejects.toThrow();
    expect(appsSave).not.toHaveBeenCalled();
  });

  it('assignRole: role deleted under the share lock -> refuse, no save', async () => {
    const svc = baseSvc(AdminService.prototype);
    svc.assertGrantOwnerOnly = () => Promise.resolve(undefined);
    const role = { id: TARGET, name: 'role-custom-x', permissions: [] };
    svc.roles = repo(role);
    const userSave = jest.fn((x: Row) => Promise.resolve(x));
    svc.users = repo({ ...otherRow }, { save: userSave });
    const t = makeTx({ locked: new Map([[RoleEntity, null]]) });
    svc.ds = makeDs(t.tx, true);
    await expect(
      (
        svc.assignRole as (
          a: string,
          b: unknown,
          c: unknown,
        ) => Promise<Row>
      ).call(svc, OTHER, { customRoleId: TARGET }, actor),
    ).rejects.toThrow();
    expect(userSave).not.toHaveBeenCalled();
  });
});
