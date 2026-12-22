// Legacy delete lighter races (2026-12-22) — the check-then-act
// remainder from the legacy-delete audit: product / category / job /
// department / role / expense-category / courier / delivery-company /
// refund / employee. Each guard read outside the delete transaction
// must be re-proven under the row lock inside it, with the audit row
// in the same transaction. Synthetic rows only; real service methods,
// mocked repositories. The fake tx returns the CURRENT (flipped)
// state: a reference/status that appeared between the outer guard
// read and the lock must refuse the delete and touch nothing.
import { AdminService } from './admin/admin.module';
import { CatalogService } from './catalog/catalog.module';
import { CommerceService } from './commerce/commerce.module';
import { FinanceService } from './finance/finance.module';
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
  ExpenseCategory,
  Job,
  JobApplication,
  OrderItem,
  PlatformCost,
  Product,
  RefundRequest,
  RoleEntity,
  User,
  Vendor,
} from './entities';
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
  const removed: unknown[] = [];
  const audits: Row[] = [];
  const updates: Array<[unknown, unknown, unknown]> = [];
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
      remove: (row: unknown) => {
        removed.push(row);
        return Promise.resolve(row);
      },
      update: (criteria: unknown, partial: unknown) => {
        updates.push([entity, criteria, partial]);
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
    delete: (entity: unknown, criteria: unknown) => {
      deleted.push([entity, criteria]);
      return Promise.resolve({ affected: 1 });
    },
    remove: (entityOrRow: unknown, maybeRow?: unknown) => {
      removed.push(maybeRow ?? entityOrRow);
      return Promise.resolve(maybeRow ?? entityOrRow);
    },
    create: (_entity: unknown, x: Row) => x,
    save: (entityOrRow: unknown, maybeRow?: Row) => {
      const row = maybeRow ?? (entityOrRow as Row);
      if (row && typeof row === 'object' && 'action' in row) audits.push(row);
      return Promise.resolve(row);
    },
    query: () => Promise.resolve([]),
  };
  return { tx, deleted, removed, audits, updates };
}

function makeDs(tx: unknown) {
  return {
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
    save: (x: Row) => Promise.resolve(x),
  };
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  return svc;
}

type DelFn = (a: string, b: unknown) => Promise<Row>;
function delOf(svc: Svc, name: string): DelFn {
  return (svc[name] as DelFn).bind(svc) as DelFn;
}
const repo = (row: Row | null, extra: Row = {}): Row => ({
  findOne: () => Promise.resolve(row),
  find: () => Promise.resolve(row ? [row] : []),
  count: () => Promise.resolve(0),
  remove: jest.fn((x: unknown) => Promise.resolve(x)),
  delete: jest.fn(() => Promise.resolve({ affected: 1 })),
  update: jest.fn(() => Promise.resolve({ affected: 1 })),
  save: (x: Row) => Promise.resolve(x),
  create: (x: Row) => x,
  ...extra,
});

describe('legacy delete lighter races: guard flips under the lock', () => {
  it('product: order item appears after outer count -> refuse, nothing deleted', async () => {
    const svc = baseSvc(CatalogService.prototype);
    const p = { id: TARGET, vendorId: VENDOR, nameAr: 'منتج', imageUrl: null };
    svc.products = repo(p);
    svc.vendors = repo({ id: VENDOR, ownerId: OWNER });
    svc.cleanupProductPhoto = jest.fn(() => Promise.resolve(undefined));
    const t = makeTx({
      locked: new Map([[Product, p]]),
      repos: new Map([[OrderItem, { count: () => Promise.resolve(1) }]]),
    });
    svc.ds = makeDs(t.tx);
    await expect(delOf(svc, 'deleteProduct')(TARGET, OWNER)).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
    expect(
      (svc.products as Row).remove as jest.Mock,
    ).not.toHaveBeenCalled();
  });

  it('category: vendor points at it after outer count -> refuse', async () => {
    const svc = baseSvc(CatalogService.prototype);
    const c = { id: TARGET, nameAr: 'قسم' };
    svc.cats = repo(c);
    svc.vendors = repo(null);
    const t = makeTx({
      locked: new Map([[Category, c]]),
      repos: new Map([[Vendor, { count: () => Promise.resolve(2) }]]),
    });
    svc.ds = makeDs(t.tx);
    await expect(delOf(svc, 'deleteCategory')(TARGET, actor)).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
  });

  it('category unused: deletes with audit inside the transaction', async () => {
    const svc = baseSvc(CatalogService.prototype);
    const c = { id: TARGET, nameAr: 'قسم' };
    svc.cats = repo(c);
    svc.vendors = repo(null);
    const t = makeTx({ locked: new Map([[Category, c]]) });
    svc.ds = makeDs(t.tx);
    await expect(delOf(svc, 'deleteCategory')(TARGET, actor)).resolves.toEqual(
      { deleted: true },
    );
    expect(t.deleted).toEqual([[Category, { id: TARGET }]]);
    expect(t.audits).toHaveLength(1);
    expect(t.audits[0].action).toBe('category.deleted');
  });

  it('job: application arrives after outer count -> refuse', async () => {
    const svc = baseSvc(JobsService.prototype);
    const j = { id: TARGET, vendorId: VENDOR, title: 'وظيفة' };
    svc.jobs = repo(j);
    svc.vendors = repo({ id: VENDOR, ownerId: OWNER, nameAr: 'نشاط' });
    svc.apps = repo(null);
    svc.mayActOnJobVendor = () => Promise.resolve(true);
    const t = makeTx({
      locked: new Map([[Job, j]]),
      repos: new Map([[JobApplication, { count: () => Promise.resolve(1) }]]),
    });
    svc.ds = makeDs(t.tx);
    await expect(delOf(svc, 'deleteJob')(TARGET, actor)).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
  });

  it('department: employee moved in after outer count -> refuse', async () => {
    const svc = baseSvc(OpsService.prototype);
    const d = { id: TARGET, nameAr: 'إدارة' };
    svc.departments = repo(d);
    svc.employees = repo(null);
    const t = makeTx({
      locked: new Map([[Department, d]]),
      repos: new Map([[Employee, { count: () => Promise.resolve(1) }]]),
    });
    svc.ds = makeDs(t.tx);
    await expect(
      delOf(svc, 'deleteDepartment')(TARGET, actor),
    ).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
  });

  it('role: holder assigned after outer count -> refuse', async () => {
    const svc = baseSvc(AdminService.prototype);
    const r = { id: TARGET, name: 'role-x', permissions: [] };
    svc.roles = repo(r);
    svc.assertGrantOwnerOnly = () => Promise.resolve(undefined);
    const t = makeTx({
      locked: new Map([[RoleEntity, r]]),
      repos: new Map([[User, { count: () => Promise.resolve(1) }]]),
    });
    svc.ds = makeDs(t.tx);
    await expect(delOf(svc, 'deleteRole')(TARGET, actor)).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
  });

  it('expense-category: cost lands after outer count -> refuse', async () => {
    const svc = baseSvc(FinanceService.prototype);
    const row = { id: TARGET, name: 'تصنيف' };
    svc.expenseCats = repo(row);
    svc.costs = repo(null);
    svc.budgets = repo(null);
    svc.recRules = repo(null);
    const t = makeTx({
      locked: new Map([[ExpenseCategory, row]]),
      repos: new Map([[PlatformCost, { count: () => Promise.resolve(1) }]]),
    });
    svc.ds = makeDs(t.tx);
    await expect(
      delOf(svc, 'deleteExpenseCategory')(actor, TARGET),
    ).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
  });

  it('courier: job goes live after outer check -> refuse, no unlink', async () => {
    const svc = baseSvc(PeopleService.prototype);
    const c = { id: TARGET, userId: OTHER, companyId: null, company: null };
    svc.couriers = repo(c);
    svc.deliveries = repo(null);
    const t = makeTx({
      locked: new Map([[Courier, c]]),
      repos: new Map([
        [
          Delivery,
          {
            findOne: () =>
              Promise.resolve({ id: VENDOR, status: 'accepted' }),
          },
        ],
      ]),
    });
    svc.ds = makeDs(t.tx);
    await expect(delOf(svc, 'deleteCourier')(TARGET, actor)).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.updates).toEqual([]);
    expect(t.audits).toEqual([]);
    expect(svc.notify).not.toHaveBeenCalled();
  });

  it('delivery-company: payment lands after outer guard -> refuse', async () => {
    const svc = baseSvc(PeopleService.prototype);
    const c = {
      id: TARGET,
      name: 'شركة',
      ownerUserId: null,
      vendorId: null,
    };
    svc.companies = repo(c);
    svc.companyPayments = repo(null);
    svc.deliveries = repo(null);
    svc.couriers = repo(null, { find: () => Promise.resolve([]) });
    svc.team = repo(null);
    svc.companyRateHistory = repo(null);
    svc.getDeliveryCompanyBilling = () =>
      Promise.resolve({ totals: { balance: 0 } });
    const t = makeTx({
      locked: new Map([[DeliveryCompany, c]]),
      repos: new Map([
        [DeliveryCompanyPayment, { count: () => Promise.resolve(1) }],
      ]),
    });
    svc.ds = makeDs(t.tx);
    await expect(
      delOf(svc, 'deleteDeliveryCompany')(TARGET, actor),
    ).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
  });

  it('refund: rejected flips to approved under lock -> refuse (money history)', async () => {
    const svc = baseSvc(CommerceService.prototype);
    const outer = {
      id: TARGET,
      status: 'rejected',
      amount: 100,
      requestNumber: 'R-1',
      kind: 'order',
      vendorId: VENDOR,
    };
    svc.refunds = repo(outer);
    const t = makeTx({
      locked: new Map([[RefundRequest, { ...outer, status: 'approved' }]]),
    });
    svc.ds = makeDs(t.tx);
    await expect(delOf(svc, 'deleteRefund')(TARGET, actor)).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
  });

  it('refund rejected: deletes with audit inside the transaction', async () => {
    const svc = baseSvc(CommerceService.prototype);
    const r = {
      id: TARGET,
      status: 'rejected',
      amount: 100,
      requestNumber: 'R-1',
      kind: 'order',
      vendorId: VENDOR,
    };
    svc.refunds = repo(r);
    const t = makeTx({ locked: new Map([[RefundRequest, r]]) });
    svc.ds = makeDs(t.tx);
    await expect(delOf(svc, 'deleteRefund')(TARGET, actor)).resolves.toEqual({
      deleted: true,
      refundId: TARGET,
      requestNumber: 'R-1',
    });
    expect(t.deleted).toEqual([[RefundRequest, { id: TARGET }]]);
    expect(t.audits).toHaveLength(1);
    expect(t.audits[0].action).toBe('refund.deleted');
  });

  it('employee: terminated flips back to active under lock -> refuse', async () => {
    const svc = baseSvc(OpsService.prototype);
    const outer = {
      id: TARGET,
      userId: OTHER,
      accountStatus: 'terminated',
      jobTitle: 'موظف',
    };
    svc.employees = repo(outer);
    svc.empActivity = repo(null);
    svc.assertEmployeeDelegateTarget = () => Promise.resolve(undefined);
    svc.realtime = { closeUser: jest.fn() };
    const t = makeTx({
      locked: new Map([
        [Employee, { ...outer, accountStatus: 'active' }],
        [User, otherRow],
      ]),
    });
    svc.ds = makeDs(t.tx);
    await expect(delOf(svc, 'deleteEmployee')(TARGET, actor)).rejects.toThrow();
    expect(t.deleted).toEqual([]);
    expect(t.audits).toEqual([]);
  });
});
