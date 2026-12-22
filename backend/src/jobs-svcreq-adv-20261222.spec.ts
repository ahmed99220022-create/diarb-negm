// Jobs + service-requests adversarial slice (2026-12-22, stage7 a35370ee).
// Synthetic fakes only — no DB, no production data.
import { readFileSync } from 'fs';
import { join } from 'path';
import { ServiceRequestsService } from './service-requests/service-requests.module';
import { JobsService } from './jobs/jobs.module';

type Row = Record<string, unknown> & { id?: string };
type Svc = { [k: string]: unknown };
const CUST = '11111111-1111-4111-8111-111111111111';
const TEAM = '22222222-2222-4222-8222-222222222222';
const VOWNER = '33333333-3333-4333-8333-333333333333';
const VID = '44444444-4444-4444-8444-444444444444';
const CAT = '55555555-5555-4555-8555-555555555555';
const RID = '66666666-6666-4666-8666-666666666666';
const PID = '77777777-7777-4777-8777-777777777777';
const JID = '88888888-8888-4888-8888-888888888888';

const dayPlus = (n: number) =>
  new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

/** Generic fake DataSource: every repository is empty unless overridden
 *  by entity class name. No .query — repository-count paths only. */
function fakeDs(over: Record<string, Row> = {}): Row {
  return {
    getRepository: (e: { name: string }) =>
      over[e.name] ?? {
        find: () => Promise.resolve([]),
        findOne: () => Promise.resolve(null),
        count: () => Promise.resolve(0),
      },
  };
}
const teamRow = (perms: string[]): Row => ({
  id: 'tm-1',
  vendorId: VID,
  userId: TEAM,
  role: 'manager',
  permissions: perms,
  permissionWindows: [],
  status: 'active',
  expiresAt: null,
});
const vendorRow = (over: Row = {}): Row => ({
  id: VID,
  ownerId: VOWNER,
  categoryId: CAT,
  nameAr: 'نشاط سباكة',
  status: 'approved',
  activityFrozen: false,
  activationState: 'active',
  ...over,
});

function srSvc(): Svc {
  const svc = Object.create(ServiceRequestsService.prototype) as Svc;
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  svc.auditEvent = jest.fn(() => Promise.resolve(undefined));
  svc.config = { findOne: () => Promise.resolve(null) };
  return svc;
}

describe('SR P1: vendor-team grant is not dead (myServiceVendors)', () => {
  const setup = (perms: string[]) => {
    const svc = srSvc();
    svc.categories = {
      find: () =>
        Promise.resolve([{ id: CAT, slug: 'home-services', isActive: true }]),
    };
    svc.vendors = {
      find: () => Promise.resolve([]),
      findOne: () => Promise.resolve(vendorRow()),
    };
    svc.ds = fakeDs({
      User: {
        findOne: () =>
          Promise.resolve({ id: TEAM, role: 'customer', status: 'active' }),
      },
      VendorTeamMember: { find: () => Promise.resolve([teamRow(perms)]) },
      Vendor: {
        findOne: () => Promise.resolve(vendorRow()),
        count: () => Promise.resolve(0),
      },
    });
    return svc as never as {
      myServiceVendors: (id: string, needManage?: boolean) => Promise<Row[]>;
    };
  };
  it('team member granted service_requests.manage resolves his activity for writes', async () => {
    const mine = await setup([
      'service_requests.view',
      'service_requests.manage',
    ]).myServiceVendors(TEAM, true);
    expect(mine.map((v) => v.id)).toEqual([VID]);
  });
  it('view-only team member reads but does not manage', async () => {
    const svc = setup(['service_requests.view']);
    expect((await svc.myServiceVendors(TEAM, false)).map((v) => v.id)).toEqual([
      VID,
    ]);
    expect(await svc.myServiceVendors(TEAM, true)).toEqual([]);
  });
});

describe('SR P1: vendor notification must not leak customer name pre-assign', () => {
  it('broadcast notify body/data carry no customerName', async () => {
    const svc = srSvc();
    const saved: Row = {
      id: RID,
      requestNumber: 'SR-TEST',
      userId: CUST,
      type: 'سباكة',
      area: 'ديرب نجم',
      date: dayPlus(2),
      timeHour: 10,
      description: 'تسريب',
      status: 'open',
      vendorId: null,
    };
    const qb = (rows: Row[]) => () => {
      const c: Row = {};
      for (const m of ['where', 'andWhere', 'orderBy', 'setParameter', 'take'])
        c[m] = () => c;
      c.getMany = () => Promise.resolve(rows);
      c.getCount = () => Promise.resolve(0);
      return c;
    };
    svc.requests = {
      findOne: () => Promise.resolve(null),
      find: () => Promise.resolve([]),
      update: () => Promise.resolve({ affected: 0 }),
      create: (x: Row) => x,
      save: (x: Row) => Promise.resolve({ ...saved, ...x, id: RID }),
      createQueryBuilder: qb([]),
    };
    svc.categories = {
      find: () =>
        Promise.resolve([{ id: CAT, slug: 'home-services', isActive: true }]),
    };
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: CUST, fullName: 'عميل سري', gender: 'male' }),
    };
    svc.vendors = {
      findOne: () => Promise.resolve(null),
      createQueryBuilder: qb([vendorRow()]),
    };
    svc.products = {
      createQueryBuilder: qb([
        {
          id: PID,
          vendorId: VID,
          kind: 'service',
          isAvailable: true,
          nameAr: 'سباكة منزلية',
          description: '',
          price: 100,
        },
      ]),
    };
    svc.present = (r: Row) => Promise.resolve(r);
    svc.ds = fakeDs();
    const create = (
      svc as never as { create: (u: Row, d: Row) => Promise<Row> }
    ).create.bind(svc) as (u: Row, d: Row) => Promise<Row>;
    await create(
      { id: CUST, role: 'customer' },
      {
        type: 'سباكة',
        area: 'ديرب نجم',
        date: dayPlus(2),
        timeHour: 10,
        description: 'تسريب',
      },
    );
    const calls = (svc.notify as jest.Mock).mock.calls as unknown[][];
    expect(calls.length).toBeGreaterThan(0);
    for (const [, , , body, data] of calls) {
      expect(String(body)).not.toContain('عميل سري');
      expect((data as Row).customerName ?? null).toBeNull();
    }
  });
});

describe('SR P2: activation powers gate new service work', () => {
  it('offersFor excludes a powers-off (paused_terms) vendor', async () => {
    const svc = srSvc();
    svc.categories = {
      find: () =>
        Promise.resolve([{ id: CAT, slug: 'home-services', isActive: true }]),
    };
    svc.vendors = {
      find: () =>
        Promise.resolve([vendorRow({ activationState: 'paused_terms' })]),
    };
    svc.products = {
      find: () =>
        Promise.resolve([
          {
            id: PID,
            vendorId: VID,
            kind: 'service',
            isAvailable: true,
            nameAr: 'سباكة منزلية',
            description: '',
            price: 100,
          },
        ]),
    };
    const offers = await (
      svc as never as { offersFor: (t: string) => Promise<Row[]> }
    ).offersFor('سباكة');
    expect(offers).toEqual([]);
  });
});

describe('Jobs P2: seekers specialization must be scalar', () => {
  it('object specialization is a clean 400, never a query param', async () => {
    const svc = Object.create(JobsService.prototype) as Svc;
    svc.seekers = { find: () => Promise.resolve([]) };
    svc.ds = fakeDs({
      Category: {
        findOne: () => Promise.resolve({ slug: 'jobs', isActive: true }),
      },
    });
    const list = (
      svc as never as {
        listSeekers: (s: unknown) => Promise<unknown>;
      }
    ).listSeekers.bind(svc) as (s: unknown) => Promise<unknown>;
    await expect(list({ $ne: null })).rejects.toThrow();
    await expect(list(['سباكة', 'كهرباء'])).rejects.toThrow();
  });
});

describe('Jobs P2: seeker partial update keeps account phone + title', () => {
  it('omitted phone rebinds to the account number; omitted title/spec keeps headline', async () => {
    const svc = Object.create(JobsService.prototype) as Svc;
    const existing: Row = {
      id: RID,
      userId: CUST,
      name: 'باحث',
      title: 'سباك خبرة 10 سنين',
      specialization: 'سباكة',
      phone: '01000000000',
      area: 'ديرب نجم',
      notes: 'متاح',
    };
    svc.users = {
      findOne: () =>
        Promise.resolve({
          id: CUST,
          fullName: 'باحث',
          phone: '01111111111',
        }),
    };
    svc.seekers = {
      findOne: () => Promise.resolve(existing),
      save: (x: Row) => Promise.resolve(x),
      create: (x: Row) => x,
    };
    svc.ds = fakeDs({
      Category: {
        findOne: () => Promise.resolve({ slug: 'jobs', isActive: true }),
      },
    });
    svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
    const out = await (
      svc as never as {
        createSeeker: (u: Row, d: Row) => Promise<Row>;
      }
    ).createSeeker({ id: CUST, role: 'customer' }, {});
    expect(out.phone).toBe('01111111111');
    expect(out.title).toBe('سباك خبرة 10 سنين');
  });
});

describe('Jobs P2: updateJob re-proves publisher powers under lock', () => {
  it('vendor frozen between pre-check and transaction cannot edit an open job', async () => {
    const svc = Object.create(JobsService.prototype) as Svc;
    const job: Row = {
      id: JID,
      vendorId: VID,
      title: 'وظيفة',
      companyName: 'نشاط سباكة',
      status: 'open',
      expiresAt: null,
    };
    const cat = { id: CAT, slug: 'jobs', isActive: true };
    const vendorCat = { id: CAT, slug: 'home-services', isActive: true };
    svc.jobs = { findOne: () => Promise.resolve({ ...job }) };
    svc.vendors = { findOne: () => Promise.resolve(vendorRow()) };
    svc.ds = {
      getRepository: (e: { name: string }) =>
        e.name === 'Category'
          ? {
              findOne: (o: { where: Row }) =>
                Promise.resolve(o.where.slug === 'jobs' ? cat : vendorCat),
            }
          : {
              find: () => Promise.resolve([]),
              findOne: () => Promise.resolve(null),
            },
      transaction: async (fn: (tx: Row) => Promise<unknown>) => {
        const qbFor = (row: Row | Row[]) => () => {
          const c: Row = {};
          for (const m of ['setLock', 'where', 'orderBy']) c[m] = () => c;
          c.getOne = () => Promise.resolve(row);
          c.getMany = () => Promise.resolve([cat, vendorCat]);
          return c;
        };
        const tx: Row = {
          getRepository: (e: { name: string }) => {
            if (e.name === 'Job')
              return {
                createQueryBuilder: qbFor({ ...job }),
                save: (x: Row) => Promise.resolve(x),
              };
            if (e.name === 'Vendor')
              return {
                createQueryBuilder: qbFor(vendorRow({ activityFrozen: true })),
              };
            return {
              createQueryBuilder: qbFor([]),
              findOne: (o: { where: Row }) =>
                Promise.resolve(o.where.slug === 'jobs' ? cat : vendorCat),
            };
          },
        };
        return fn(tx);
      },
    };
    svc.notify = jest.fn(() => Promise.resolve(undefined));
    const update = (
      svc as never as {
        updateJob: (id: string, u: Row, d: Row) => Promise<Row>;
      }
    ).updateJob.bind(svc) as (id: string, u: Row, d: Row) => Promise<Row>;
    await expect(
      update(JID, { id: VOWNER, role: 'vendor' }, { title: 'عنوان جديد' }),
    ).rejects.toThrow();
  });
});

describe('source pins (race/self-dealing wiring)', () => {
  const sr = readFileSync(
    join(__dirname, 'service-requests', 'service-requests.module.ts'),
    'utf8',
  );
  const jobs = readFileSync(join(__dirname, 'jobs', 'jobs.module.ts'), 'utf8');
  it('SR: team rows feed myServiceVendors; targeted self-request checks team membership', () => {
    expect(sr).toContain('teamRowGrantsWithToggles');
    expect(sr).toContain('isTeamMemberOf');
  });
  it('SR: submitQuote re-proves vendor/product inside the insert transaction + flood cap', () => {
    expect(sr).toContain('ADV9-JS P2-1');
    expect(sr).toContain('ADV9-JS P2-2');
  });
  it('SR: create caps/dedupe run under a per-user advisory lock', () => {
    expect(sr).toContain('svc-create:');
  });
  it('Jobs: seekers controller scalar-guards specialization; createJob locks eligibility', () => {
    expect(jobs).toContain("scalarQueryParam(specialization, 'التخصص')");
    expect(jobs).toContain('ADV9-JS P2-3');
  });
});
