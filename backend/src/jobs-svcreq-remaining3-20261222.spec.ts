// Jobs + service-requests remaining-3 adversarial slice (2026-12-22).
// The three open items left by the stage7 jobs/svcreq follow-up:
// apply replay echoes cvData, seeker updates are uncapped, and
// listVendor shows broadcast (new) work to powers-off activities.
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
const JID = '88888888-8888-4888-8888-888888888888';
const AID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PHONE = '01012345678';
const pdf = (tag: string) =>
  `data:application/pdf;base64,${Buffer.from(`%PDF-1.4 ${tag}`).toString(
    'base64',
  )}`;
const CV1 = pdf('one');
const CV2 = pdf('two-two');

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
const jobRow: Row = {
  id: JID,
  vendorId: VID,
  title: 'وظيفة',
  companyName: 'شركة',
  status: 'open',
};

describe('remaining3: apply replay must not echo cvData', () => {
  const setup = () => {
    const svc = Object.create(JobsService.prototype) as Svc;
    svc.jobs = { findOne: () => Promise.resolve({ ...jobRow }) };
    svc.apps = {
      findOne: () =>
        Promise.resolve({
          id: AID,
          jobId: JID,
          userId: CUST,
          name: 'متقدم',
          phone: PHONE,
          notes: null,
          cvFileName: 'cv.pdf',
          cvData: CV1,
          summary: null,
          status: 'review',
          createdAt: new Date(),
        }),
    };
    const apply = (
      svc as never as {
        applyJob: (j: string, u: Row, d: Row) => Promise<Row>;
      }
    ).applyJob.bind(svc) as (j: string, u: Row, d: Row) => Promise<Row>;
    return apply;
  };
  const dto = (over: Row = {}): Row => ({
    name: 'متقدم',
    phone: PHONE,
    cv: 'cv.pdf',
    cvData: CV1,
    idempotencyKey: 'key-12345678',
    ...over,
  });
  it('replay returns cvData:null + hasCvFile, never the file body', async () => {
    const out = await setup()(JID, { id: CUST, role: 'customer' }, dto());
    expect(out.deduped).toBe(true);
    expect(out.cvData).toBeNull();
    expect(out.hasCvFile).toBe(true);
    expect(JSON.stringify(out)).not.toContain(CV1.slice(30, 60));
  });
  it('same key with a DIFFERENT cv file is a 409, not a silent replay', async () => {
    await expect(
      setup()(JID, { id: CUST, role: 'customer' }, dto({ cvData: CV2 })),
    ).rejects.toThrow();
  });
  it('fresh apply response also carries hasCvFile only, no cvData echo', async () => {
    const svc = Object.create(JobsService.prototype) as Svc;
    svc.jobs = { findOne: () => Promise.resolve({ ...jobRow }) };
    svc.apps = {
      findOne: () => Promise.resolve(null),
      create: (x: Row) => x,
      save: (x: Row) => Promise.resolve({ ...x, id: AID }),
    };
    svc.vendors = { findOne: () => Promise.resolve(vendorRow()) };
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: CUST, fullName: 'متقدم', phone: PHONE }),
    };
    svc.notify = jest.fn(() => Promise.resolve(undefined));
    svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
    svc.ds = {
      getRepository: () => ({
        findOne: (opts: Row = {}) =>
          Promise.resolve(
            (opts.where as Row)?.slug
              ? { slug: 'jobs', isActive: true }
              : { id: CAT, slug: 'home-services', isActive: true },
          ),
      }),
    };
    const apply = (
      svc as never as {
        applyJob: (j: string, u: Row, d: Row) => Promise<Row>;
      }
    ).applyJob.bind(svc) as (j: string, u: Row, d: Row) => Promise<Row>;
    const out = await apply(JID, { id: CUST, role: 'customer' }, dto());
    expect(out.id).toBe(AID);
    expect(out.cvData).toBeNull();
    expect(out.hasCvFile).toBe(true);
  });
});

describe('remaining3: seeker saves are capped per day (audit ledger)', () => {
  const setup = (auditCount: number, existing: Row | null) => {
    const svc = Object.create(JobsService.prototype) as Svc;
    const seekerSave = jest.fn((x: Row) =>
      Promise.resolve({ ...x, id: x.id ?? SID }),
    );
    const auditSave = jest.fn((x: Row) => Promise.resolve(x));
    const countSql: string[] = [];
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: CUST, fullName: 'باحث', phone: PHONE }),
    };
    svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
    svc.ds = {
      getRepository: () => ({
        findOne: () => Promise.resolve({ slug: 'jobs', isActive: true }),
      }),
      transaction: async (fn: (tx: Row) => Promise<unknown>) => {
        const tx: Row = {
          query: (sql: string) => {
            if (sql.includes('audit_log')) {
              countSql.push(sql);
              return Promise.resolve([{ n: auditCount }]);
            }
            return Promise.resolve([]);
          },
          getRepository: (e: { name: string }) => {
            if (e.name === 'SeekerProfile')
              return {
                findOne: () =>
                  Promise.resolve(existing ? { ...existing } : null),
                create: (x: Row) => x,
                save: seekerSave,
              };
            if (e.name === 'AuditLog')
              return { create: (x: Row) => x, save: auditSave };
            return { findOne: () => Promise.resolve(null) };
          },
        };
        return fn(tx);
      },
    };
    const create = (
      svc as never as {
        createSeeker: (u: Row, d: Row) => Promise<Row>;
      }
    ).createSeeker.bind(svc) as (u: Row, d: Row) => Promise<Row>;
    return { create, seekerSave, auditSave, countSql };
  };
  const existing: Row = {
    id: SID,
    userId: CUST,
    name: 'باحث',
    title: 'باحث عن عمل — سباكة',
    specialization: 'سباكة',
    phone: PHONE,
  };
  const dto: Row = { specialization: 'سباكة', phone: PHONE };
  it('the 11th seeker update in 24h is 429 and writes nothing', async () => {
    const { create, seekerSave, countSql } = setup(10, existing);
    await expect(create({ id: CUST, role: 'customer' }, dto)).rejects.toThrow();
    expect(seekerSave).not.toHaveBeenCalled();
    expect(countSql.join(' ')).toContain('seeker_profile.saved');
    expect(countSql.join(' ')).toContain('24 hours');
  });
  it('delete + recreate does not bypass the cap (create counts too)', async () => {
    const { create, seekerSave } = setup(10, null);
    await expect(create({ id: CUST, role: 'customer' }, dto)).rejects.toThrow();
    expect(seekerSave).not.toHaveBeenCalled();
  });
  it('a normal save under the cap lands and writes the ledger row in-tx', async () => {
    const { create, seekerSave, auditSave } = setup(9, existing);
    const out = await create({ id: CUST, role: 'customer' }, dto);
    expect(out.id).toBe(SID);
    expect(seekerSave).toHaveBeenCalled();
    expect(auditSave).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: CUST,
        action: 'seeker_profile.saved',
        resourceId: SID,
      }),
    );
  });
});

describe('remaining3: listVendor broadcast vs powers-off / frozen', () => {
  const setup = (vendors: Row[], products: Row[]) => {
    const svc = Object.create(ServiceRequestsService.prototype) as Svc;
    const captured: Row[] = [];
    svc.users = {
      findOne: () => Promise.resolve({ id: VOWNER, role: 'vendor' }),
    };
    svc.myServiceVendors = () => Promise.resolve(vendors);
    svc.serviceCategoryMap = () =>
      Promise.resolve(
        new Map([[CAT, { id: CAT, slug: 'home-services', isActive: true }]]),
      );
    svc.products = { find: () => Promise.resolve(products) };
    svc.presentMany = (rows: Row[]) => Promise.resolve(rows);
    svc.requests = {
      createQueryBuilder: () => {
        const qb: Row = {};
        qb.where = () => qb;
        qb.andWhere = (_sql: string, params: Row) => {
          captured.push(params);
          return qb;
        };
        qb.orderBy = () => qb;
        qb.take = () => qb;
        qb.skip = () => qb;
        qb.getMany = () => Promise.resolve([]);
        return qb;
      },
    };
    const list = (
      svc as never as {
        listVendor: (u: Row) => Promise<Row[]>;
      }
    ).listVendor.bind(svc) as (u: Row) => Promise<Row[]>;
    return { list, captured };
  };
  const product = (vendorId: string, nameAr: string): Row => ({
    id: `p-${vendorId}-${nameAr}`,
    vendorId,
    kind: 'service',
    isAvailable: true,
    nameAr,
  });
  it('powers-off activity gets no broadcast types, pinned reading kept', async () => {
    const { list, captured } = setup(
      [vendorRow({ activationState: 'paused' })],
      [product(VID, 'سباكة منزلية')],
    );
    await list({ id: VOWNER, role: 'vendor' });
    expect(captured[0].types).toEqual(['__none__']);
    expect(captured[0].myIds).toEqual([VID]);
  });
  it('frozen activity gets no broadcast types either', async () => {
    const { list, captured } = setup(
      [vendorRow({ activityFrozen: true })],
      [product(VID, 'سباكة منزلية')],
    );
    await list({ id: VOWNER, role: 'vendor' });
    expect(captured[0].types).toEqual(['__none__']);
    expect(captured[0].myIds).toEqual([VID]);
  });
  it('powers-on activity still sees its broadcast types', async () => {
    const { list, captured } = setup(
      [vendorRow()],
      [product(VID, 'سباكة منزلية')],
    );
    await list({ id: VOWNER, role: 'vendor' });
    expect(captured[0].types).toContain('سباكة');
  });
  it('mixed activities: only the powers-on activity contributes types', async () => {
    const { list, captured } = setup(
      [
        vendorRow({ activationState: 'paused' }),
        vendorRow({ id: VID2, nameAr: 'نشاط كهرباء' }),
      ],
      [product(VID, 'سباكة منزلية'), product(VID2, 'كهرباء منازل')],
    );
    await list({ id: VOWNER, role: 'vendor' });
    expect(captured[0].types).toContain('كهرباء');
    expect(captured[0].types).not.toContain('سباكة');
    expect(captured[0].myIds).toEqual([VID, VID2]);
  });
});

describe('source pins (remaining3 wiring)', () => {
  const sr = readFileSync(
    join(__dirname, 'service-requests', 'service-requests.module.ts'),
    'utf8',
  );
  const jobs = readFileSync(join(__dirname, 'jobs', 'jobs.module.ts'), 'utf8');
  it('all three fixes carry their markers', () => {
    expect(jobs).toContain('ADV9-JS-R3 apply-no-cvdata');
    expect(jobs).toContain('ADV9-JS-R3 seeker-save-cap');
    expect(sr).toContain('ADV9-JS-R3 listvendor-broadcast-powers');
  });
});
