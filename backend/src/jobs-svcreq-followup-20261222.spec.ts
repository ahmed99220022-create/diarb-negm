// Jobs + service-requests follow-up adversarial slice (2026-12-22).
// Closes the open items from the stage7 jobs/svcreq audit:
// presentMany quote cap, offersFor starvation, updateQuote vs
// confirm race + price-oscillation flood, deleteJob /
// updateApplication frozen race, dead chosenQuote at confirm.
// Synthetic fakes only — no DB, no production data.
import { readFileSync } from 'fs';
import { join } from 'path';
import { ServiceRequestsService } from './service-requests/service-requests.module';
import { JobsService } from './jobs/jobs.module';

type Row = Record<string, unknown> & { id?: string };
type Svc = { [k: string]: unknown };
const CUST = '11111111-1111-4111-8111-111111111111';
const VOWNER = '33333333-3333-4333-8333-333333333333';
const VID = '44444444-4444-4444-8444-444444444444';
const VID2 = '44444444-4444-4444-8444-444444444445';
const CAT = '55555555-5555-4555-8555-555555555555';
const RID = '66666666-6666-4666-8666-666666666666';
const PID = '77777777-7777-4777-8777-777777777777';
const JID = '88888888-8888-4888-8888-888888888888';
const QID = '99999999-9999-4999-8999-999999999999';
const AID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const dayPlus = (n: number) =>
  new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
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
/** TypeORM FindOperator internals, read defensively for DB fakes. */
const opValue = (v: unknown): unknown =>
  v && typeof v === 'object' && '_value' in (v as Row) ? (v as Row)._value : v;

describe('SR follow-up: presentMany quotes are capped per request', () => {
  it('300-quote history presents at most 100, keeping the viewer open quote', async () => {
    const svc = srSvc();
    const base = Date.now() - 300 * 60000;
    const quotes: Row[] = Array.from({ length: 299 }, (_, i) => ({
      id: `q-${i}`,
      requestId: RID,
      vendorId: VID2,
      productId: PID,
      price: 100 + i,
      note: null,
      status: 'withdrawn',
      createdAt: new Date(base + i * 60000),
    }));
    quotes.push({
      id: QID,
      requestId: RID,
      vendorId: VID,
      productId: PID,
      price: 500,
      note: null,
      status: 'open',
      createdAt: new Date(),
    });
    svc.quotes = {
      find: (opts: Row = {}) => {
        let rows = [...quotes];
        const order = (opts.order ?? {}) as Row;
        if (order.createdAt === 'DESC')
          rows.sort(
            (a, b) =>
              new Date(b.createdAt as string).getTime() -
              new Date(a.createdAt as string).getTime(),
          );
        else
          rows.sort(
            (a, b) =>
              new Date(a.createdAt as string).getTime() -
              new Date(b.createdAt as string).getTime(),
          );
        if (typeof opts.take === 'number') rows = rows.slice(0, opts.take);
        return Promise.resolve(rows);
      },
    };
    svc.users = {
      find: () =>
        Promise.resolve([{ id: CUST, fullName: 'عميل', gender: 'male' }]),
    };
    svc.vendors = { find: () => Promise.resolve([vendorRow()]) };
    svc.products = {
      find: () => Promise.resolve([{ id: PID, nameAr: 'سباكة منزلية' }]),
    };
    svc.categories = {
      find: () =>
        Promise.resolve([{ id: CAT, slug: 'home-services', isActive: true }]),
    };
    svc.offersFor = () => Promise.resolve([]);
    svc.ds = {
      query: (sql: string) =>
        sql.includes('service_request_quotes')
          ? Promise.reject(new Error('fake: no window query'))
          : Promise.resolve([]),
      getRepository: () => ({ find: () => Promise.resolve([]) }),
    };
    const row: Row = {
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
    const out = await (
      svc as never as {
        presentMany: (r: Row[], v: Row) => Promise<Row[]>;
      }
    ).presentMany([row], { kind: 'vendor', vendorIds: new Set([VID]) });
    const presented = out[0].quotes as Row[];
    expect(presented.length).toBeLessThanOrEqual(100);
    expect(presented.some((q) => q.id === QID)).toBe(true);
    // ADV9-JS-R4: flag is per-viewer — this vendor's own quote
    // fits, so competitor history neither flags nor leaks to him.
    expect(out[0].quotesTruncated).toBe(false);
  });
});

describe('SR follow-up: offersFor starvation', () => {
  const setup = (vendors: Row[], products: Row[]) => {
    const svc = srSvc();
    svc.categories = {
      find: () =>
        Promise.resolve([{ id: CAT, slug: 'home-services', isActive: true }]),
    };
    svc.vendors = {
      find: (opts: Row = {}) => {
        let rows = [...vendors];
        const where = (opts.where ?? {}) as Row;
        const idVal = opValue(where.id);
        if (Array.isArray(idVal))
          rows = rows.filter((v) => idVal.includes(v.id));
        else if (typeof where.id === 'string')
          rows = rows.filter((v) => v.id === where.id);
        if (typeof opts.take === 'number') rows = rows.slice(0, opts.take);
        return Promise.resolve(rows);
      },
    };
    svc.products = {
      find: (opts: Row = {}) => {
        let rows = [...products];
        const wheres = (
          Array.isArray(opts.where) ? opts.where : [opts.where ?? {}]
        ) as Row[];
        rows = rows.filter((p) =>
          wheres.some((w) => {
            const vidVal = opValue(w.vendorId);
            if (Array.isArray(vidVal) && !vidVal.includes(p.vendorId))
              return false;
            if (typeof w.vendorId === 'string' && p.vendorId !== w.vendorId)
              return false;
            const nameVal = opValue(w.nameAr);
            if (
              typeof nameVal === 'string' &&
              !String(p.nameAr).includes(nameVal.replace(/%/g, ''))
            )
              return false;
            const descVal = opValue(w.description);
            const desc = typeof p.description === 'string' ? p.description : '';
            if (
              typeof descVal === 'string' &&
              !desc.includes(descVal.replace(/%/g, ''))
            )
              return false;
            return true;
          }),
        );
        rows.sort((a, b) => Number(a.price) - Number(b.price));
        const skip = typeof opts.skip === 'number' ? opts.skip : 0;
        if (typeof opts.take === 'number')
          rows = rows.slice(skip, skip + opts.take);
        return Promise.resolve(rows);
      },
    };
    return svc as never as {
      offersFor: (
        t: string,
        v?: string | null,
        viewer?: string[],
      ) => Promise<Row[]>;
    };
  };
  it('targeted vendor past the old 1000-vendor scan still gets his offer', async () => {
    const vendors: Row[] = Array.from({ length: 1500 }, (_, i) =>
      vendorRow({ id: `v-${i}`, nameAr: `نشاط ${i}` }),
    );
    vendors.push(vendorRow());
    const products: Row[] = Array.from({ length: 1500 }, (_, i) => ({
      id: `p-${i}`,
      vendorId: `v-${i}`,
      kind: 'service',
      isAvailable: true,
      nameAr: 'خدمة أخرى',
      description: '',
      price: 10 + i,
    }));
    products.push({
      id: PID,
      vendorId: VID,
      kind: 'service',
      isAvailable: true,
      nameAr: 'سباكة منزلية',
      description: '',
      price: 9999,
    });
    const offers = await setup(vendors, products).offersFor('سباكة', VID);
    expect(offers.map((o) => o.productId)).toContain(PID);
  });
  it('one vendor cannot flood top50; viewer vendor offer is guaranteed', async () => {
    const vendors = [vendorRow({ id: VID2, nameAr: 'رخيص' }), vendorRow()];
    const products: Row[] = Array.from({ length: 60 }, (_, i) => ({
      id: `p-${i}`,
      vendorId: VID2,
      kind: 'service',
      isAvailable: true,
      nameAr: 'سباكة منزلية',
      description: '',
      price: 10 + i,
    }));
    products.push({
      id: PID,
      vendorId: VID,
      kind: 'service',
      isAvailable: true,
      nameAr: 'سباكة منزلية',
      description: '',
      price: 9999,
    });
    const offers = await setup(vendors, products).offersFor('سباكة', null, [
      VID,
    ]);
    expect(offers.length).toBeLessThanOrEqual(50);
    expect(
      offers.filter((o) => o.vendorId === VID2).length,
    ).toBeLessThanOrEqual(3);
    expect(offers.some((o) => o.vendorId === VID)).toBe(true);
  });
});

describe('SR follow-up: updateQuote race + oscillation flood', () => {
  const setup = (freshStatus: string, auditCount: number) => {
    const svc = srSvc();
    const quote: Row = {
      id: QID,
      requestId: RID,
      vendorId: VID,
      productId: PID,
      price: 100,
      note: null,
      status: 'open',
      createdAt: new Date(),
    };
    const request: Row = {
      id: RID,
      requestNumber: 'SR-TEST',
      userId: CUST,
      type: 'سباكة',
      date: dayPlus(2),
      timeHour: 10,
      status: 'open',
      vendorId: null,
    };
    svc.quotes = {
      findOne: () => Promise.resolve({ ...quote }),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc.requests = { findOne: () => Promise.resolve({ ...request }) };
    svc.myServiceVendors = () => Promise.resolve([vendorRow()]);
    svc.serviceCategoryMap = () =>
      Promise.resolve(
        new Map([[CAT, { id: CAT, slug: 'home-services', isActive: true }]]),
      );
    svc.presentQuotes = () => Promise.resolve([{ id: QID, price: 120 }]);
    const txUpdate = jest.fn(() => Promise.resolve({ affected: 1 }));
    svc.ds = {
      transaction: async (fn: (tx: Row) => Promise<unknown>) => {
        const tx: Row = {
          query: () => Promise.resolve([{ n: auditCount }]),
          findOne: (e: { name: string }) =>
            Promise.resolve(
              e.name === 'ServiceRequest'
                ? { ...request, status: freshStatus }
                : { ...quote },
            ),
          update: txUpdate,
          create: (_e: unknown, x: Row) => x,
          save: (_e: unknown, x: Row) => Promise.resolve(x),
          getRepository: () => ({
            findOne: () => Promise.resolve({ ...quote }),
            update: txUpdate,
            create: (x: Row) => x,
            save: (x: Row) => Promise.resolve(x),
          }),
        };
        return fn(tx);
      },
      getRepository: () => ({ find: () => Promise.resolve([]) }),
    };
    const update = (
      svc as never as {
        updateQuote: (u: Row, r: string, q: string, d: Row) => Promise<Row>;
      }
    ).updateQuote.bind(svc) as (
      u: Row,
      r: string,
      q: string,
      d: Row,
    ) => Promise<Row>;
    return { svc, update, txUpdate };
  };
  it('request confirmed under the lock refuses the price edit', async () => {
    const { update, txUpdate } = setup('confirmed', 0);
    await expect(
      update({ id: VOWNER, role: 'vendor' }, RID, QID, { price: 120 }),
    ).rejects.toThrow();
    expect(txUpdate).not.toHaveBeenCalled();
  });
  it('price oscillation past the daily cap is 429, no write', async () => {
    const { update, txUpdate } = setup('open', 5);
    await expect(
      update({ id: VOWNER, role: 'vendor' }, RID, QID, { price: 120 }),
    ).rejects.toThrow();
    expect(txUpdate).not.toHaveBeenCalled();
  });
  it('a normal edit under the lock still lands', async () => {
    const { update, txUpdate } = setup('open', 0);
    const out = await update({ id: VOWNER, role: 'vendor' }, RID, QID, {
      price: 120,
    });
    expect(out.id).toBe(QID);
    expect(txUpdate).toHaveBeenCalled();
  });
});

describe('SR follow-up: dead chosenQuote is not a price authority', () => {
  type CheckFn = (
    q: Row | null,
    bookingPrice: number | null,
    productPrice: number,
  ) => void;
  const check = (): CheckFn => {
    const svc = srSvc();
    const fn = svc.assertConfirmQuotePrice as CheckFn;
    const bound: CheckFn = fn.bind(svc) as CheckFn;
    return bound;
  };
  const live = {
    id: QID,
    status: 'open',
    price: 100,
    createdAt: new Date(),
  };
  it('withdrawn quote price cannot confirm a booking', () => {
    expect(() => check()({ ...live, status: 'withdrawn' }, 100, 150)).toThrow();
  });
  it('expired open quote price cannot confirm a booking', () => {
    expect(() =>
      check()(
        { ...live, createdAt: new Date(Date.now() - 8 * 86400000) },
        100,
        150,
      ),
    ).toThrow();
  });
  it('live quote price confirms; catalog price confirms after withdrawal', () => {
    expect(() => check()(live, 100, 150)).not.toThrow();
    expect(() =>
      check()({ ...live, status: 'withdrawn' }, 150, 150),
    ).not.toThrow();
    expect(() => check()(live, 90, 150)).toThrow();
    expect(() => check()(null, 100, 150)).not.toThrow();
  });
});

describe('Jobs follow-up: frozen race in deleteJob/updateApplication', () => {
  const qb = (row: Row) => () => {
    const c: Row = {};
    for (const m of ['setLock', 'where', 'orderBy']) c[m] = () => c;
    c.getOne = () => Promise.resolve(row);
    c.getMany = () => Promise.resolve([row]);
    return c;
  };
  it('deleteJob: vendor frozen under the lock cannot delete/close', async () => {
    const svc = Object.create(JobsService.prototype) as Svc;
    const job: Row = {
      id: JID,
      vendorId: VID,
      title: 'وظيفة',
      status: 'open',
    };
    svc.jobs = { findOne: () => Promise.resolve({ ...job }) };
    svc.vendors = { findOne: () => Promise.resolve(vendorRow()) };
    svc.mayActOnJobVendor = () => Promise.resolve(true);
    svc.log = jest.fn(() => Promise.resolve(undefined));
    svc.notify = jest.fn(() => Promise.resolve(undefined));
    const frozenQb = qb(vendorRow({ activityFrozen: true }));
    const txDelete = jest.fn(() => Promise.resolve({ affected: 1 }));
    const txUpdate = jest.fn(() => Promise.resolve({ affected: 1 }));
    svc.ds = {
      transaction: async (fn: (tx: Row) => Promise<unknown>) => {
        const tx: Row = {
          getRepository: (e: { name: string }) => {
            if (e.name === 'Job')
              return {
                createQueryBuilder: qb({ ...job }),
                delete: txDelete,
                update: txUpdate,
              };
            if (e.name === 'Vendor') return { createQueryBuilder: frozenQb };
            return { count: () => Promise.resolve(0) };
          },
        };
        return fn(tx);
      },
    };
    const del = (
      svc as never as {
        deleteJob: (id: string, u: Row) => Promise<Row>;
      }
    ).deleteJob.bind(svc) as (id: string, u: Row) => Promise<Row>;
    await expect(del(JID, { id: VOWNER, role: 'vendor' })).rejects.toThrow();
    expect(txDelete).not.toHaveBeenCalled();
    expect(txUpdate).not.toHaveBeenCalled();
  });
  it('updateApplication: vendor frozen under the lock cannot decide', async () => {
    const svc = Object.create(JobsService.prototype) as Svc;
    const app: Row = {
      id: AID,
      jobId: JID,
      userId: CUST,
      name: 'متقدم',
      status: 'review',
    };
    const job: Row = { id: JID, vendorId: VID, title: 'وظيفة', status: 'open' };
    svc.apps = {
      findOne: () => Promise.resolve({ ...app }),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc.jobs = { findOne: () => Promise.resolve({ ...job }) };
    svc.vendors = { findOne: () => Promise.resolve(vendorRow()) };
    svc.mayActOnJobVendor = () => Promise.resolve(true);
    svc.presentApplications = (rows: Row[]) => Promise.resolve(rows);
    svc.log = jest.fn(() => Promise.resolve(undefined));
    svc.notify = jest.fn(() => Promise.resolve(undefined));
    const frozenQb = qb(vendorRow({ activityFrozen: true }));
    const txUpdate = jest.fn(() => Promise.resolve({ affected: 1 }));
    svc.ds = {
      transaction: async (fn: (tx: Row) => Promise<unknown>) => {
        const tx: Row = {
          getRepository: (e: { name: string }) => {
            if (e.name === 'Vendor') return { createQueryBuilder: frozenQb };
            if (e.name === 'Job') return { createQueryBuilder: qb({ ...job }) };
            return {
              createQueryBuilder: qb({ ...app }),
              update: txUpdate,
              findOne: () => Promise.resolve({ ...app }),
            };
          },
          update: txUpdate,
          findOne: (e: { name: string }) =>
            Promise.resolve(
              e.name === 'Vendor'
                ? vendorRow({ activityFrozen: true })
                : e.name === 'Job'
                  ? { ...job }
                  : { ...app },
            ),
        };
        return fn(tx);
      },
      getRepository: () => ({ find: () => Promise.resolve([]) }),
    };
    const upd = (
      svc as never as {
        updateApplication: (id: string, u: Row, d: Row) => Promise<Row>;
      }
    ).updateApplication.bind(svc) as (
      id: string,
      u: Row,
      d: Row,
    ) => Promise<Row>;
    await expect(
      upd(AID, { id: VOWNER, role: 'vendor' }, { status: 'accepted' }),
    ).rejects.toThrow();
    expect(txUpdate).not.toHaveBeenCalled();
    expect((svc.apps as Row).update as jest.Mock).not.toHaveBeenCalled();
  });
});

describe('source pins (follow-up wiring)', () => {
  const sr = readFileSync(
    join(__dirname, 'service-requests', 'service-requests.module.ts'),
    'utf8',
  );
  const jobs = readFileSync(join(__dirname, 'jobs', 'jobs.module.ts'), 'utf8');
  it('SR: confirm re-proves quote price inside the claim transaction', () => {
    expect(sr).toContain('ADV9-JS-FU confirm-tx');
    expect(sr).toContain('ADV9-JS-FU update-quote-tx');
    expect(sr).toContain('ADV9-JS-FU quotes-cap');
    expect(sr).toContain('ADV9-JS-FU offers-fair');
  });
  it('Jobs: frozen re-proven on locked vendor in delete/decide', () => {
    expect(jobs).toContain('ADV9-JS-FU delete-frozen-lock');
    expect(jobs).toContain('ADV9-JS-FU decide-frozen-lock');
  });
});
