// Classifieds-extra adversarial fixes (2026-12-21): 6 P1 + 8 P2 —
// resident used-car visibility (P1-1) together with the new-car
// vendor gate (P1-2), jobs vendor gate (P1-3), card-ad approval +
// ledger reversal (P1-4), viewing advisory lock (P1-5), serving
// gates (P1-6), and the P2 bounds/validation. In-memory fakes only.
import { OpsService } from './ops/ops.module';
import { JobsService } from './jobs/jobs.module';
import { CommerceService } from './commerce/commerce.module';
import { CardGatewayService } from './card-gateway/card-gateway.module';
import { dayStr, addCalendarDays } from './common';
import type { AuthedUser } from './common';
import * as fs from 'fs';
import * as path from 'path';

type Row = Record<string, unknown> & { id?: string };
const today = dayStr(new Date())!;
const U = (id: string, role = 'customer'): AuthedUser =>
  ({ id, role }) as unknown as AuthedUser;
const MERGED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CARS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ESTATE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CLASSIFIEDS = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const VENDOR = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const AD = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const statusOf = (e: unknown): number | undefined => {
  if (e && typeof e === 'object') {
    const o = e as { getStatus?: () => number; status?: number };
    return o.getStatus?.() ?? o.status;
  }
  return undefined;
};
const errOf = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

function opsSvc(ads: Row[], vendors: Row[], creators: Row[]) {
  const svc = Object.create(OpsService.prototype) as Row & {
    activeAds: OpsService['activeAds'];
    createAd: OpsService['createAd'];
    reviewAd: OpsService['reviewAd'];
    getAd: OpsService['getAd'];
    replyAd: OpsService['replyAd'];
    updateAd: OpsService['updateAd'];
  };
  svc.ads = {
    find: () => Promise.resolve(ads.map((a) => ({ ...a }))),
    findOne: () => Promise.resolve(ads[0] ? { ...ads[0] } : null),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
  };
  svc.vendors = {
    find: () => Promise.resolve(vendors),
    findOne: ({ where }: { where: { id?: string } }) =>
      Promise.resolve(vendors.find((v) => v.id === where.id) ?? null),
  };
  svc.categories = {
    find: () =>
      Promise.resolve([
        { id: CARS, slug: 'cars', isActive: true },
        { id: ESTATE, slug: 'events', isActive: true },
        { id: CLASSIFIEDS, slug: 'classifieds', isActive: true },
      ]),
    findOne: ({ where }: { where: { id?: string; slug?: string } }) =>
      Promise.resolve(
        [
          { id: CARS, slug: 'cars', isActive: true },
          { id: ESTATE, slug: 'events', isActive: true },
          { id: CLASSIFIEDS, slug: 'classifieds', isActive: true },
        ].find((c) => c.id === where.id || c.slug === where.slug) ?? null,
      ),
  };
  svc.users = {
    find: () => Promise.resolve(creators),
    findOne: ({ where }: { where: { id: string } }) =>
      Promise.resolve(
        creators.find((u) => u.id === where.id) ?? {
          id: where.id,
          role: 'customer',
          canAds: true,
          fullName: 'x',
        },
      ),
  };
  svc.config = { findOne: () => Promise.resolve(null) };
  svc.team = { findOne: () => Promise.resolve(null) };
  svc.ds = {
    getRepository: () => ({
      findOne: () => Promise.resolve({ id: 'owner-1', role: 'admin' }),
    }),
  };
  svc.log = () => Promise.resolve(undefined);
  svc.notify = () => Promise.resolve(undefined);
  svc.notifyAdmins = () => Promise.resolve(undefined);
  return svc;
}
const mergedVendor: Row = {
  id: MERGED,
  nameAr: 'الإعلانات المبوبة',
  ownerId: 'owner-1',
  categoryId: CLASSIFIEDS,
  carsKind: null,
  status: 'approved',
};
const baseAd = (over: Row = {}): Row => ({
  id: AD,
  vendorId: MERGED,
  kind: 'listing',
  status: 'approved',
  titleAr: 'عربية',
  adType: 'سيارات ومركبات',
  targetSectionId: CARS,
  price: 0,
  paidAmount: null,
  paymentStatus: 'unpaid',
  startsAt: addCalendarDays(today, -1),
  endsAt: addCalendarDays(today, 29),
  createdById: 'resident-1',
  contactPhone: '01012345678',
  ...over,
});

describe('P1-1+P1-2: resident used car serves, resident new car does not', () => {
  it('approved resident used-car listing under merged activity appears', async () => {
    const svc = opsSvc(
      [baseAd()],
      [mergedVendor],
      [{ id: 'resident-1', canAds: true }],
    );
    const out = await svc.activeAds();
    expect(out.map((a) => (a as Row).id)).toContain(AD);
  });

  it('resident new-car listing (price 0, unpaid) never serves', async () => {
    const svc = opsSvc(
      [baseAd({ adType: 'سيارات جديدة' })],
      [mergedVendor],
      [{ id: 'resident-1', canAds: true }],
    );
    const out = await svc.activeAds();
    expect(out.map((a) => (a as Row).id)).not.toContain(AD);
  });

  it('createAd: resident new-car listing is 403 with vendor steps', async () => {
    const svc = opsSvc(
      [],
      [mergedVendor],
      [{ id: 'resident-1', canAds: true, role: 'customer' }],
    );
    const err = await errOf(
      svc.createAd(U('resident-1'), {
        package: 'weekly',
        titleAr: 'زيرو',
        price: 0,
        kind: 'listing',
        itemPrice: 900000,
        targetSectionId: CARS,
        adType: 'سيارات جديدة',
        contactPhone: '01012345678',
      } as never),
    );
    expect(statusOf(err)).toBe(403);
  });

  it('createAd: bad contact phone and unknown section are 400 (P2-4)', async () => {
    const svc = opsSvc(
      [],
      [mergedVendor],
      [{ id: 'resident-1', canAds: true, role: 'customer' }],
    );
    const badPhone = await errOf(
      svc.createAd(U('resident-1'), {
        package: 'weekly',
        titleAr: 'عربية',
        price: 0,
        kind: 'listing',
        itemPrice: 1000,
        targetSectionId: CARS,
        adType: 'سيارات ومركبات',
        contactPhone: '123',
      } as never),
    );
    expect(statusOf(badPhone)).toBe(400);
    const badSection = await errOf(
      svc.createAd(U('resident-1'), {
        package: 'weekly',
        titleAr: 'عربية',
        price: 0,
        kind: 'listing',
        itemPrice: 1000,
        targetSectionId: '99999999-9999-4999-8999-999999999999',
        adType: 'سيارات ومركبات',
        contactPhone: '01012345678',
      } as never),
    );
    expect(statusOf(badSection)).toBe(400);
  });
});

describe('P1-6/P2-3: serving gates hide suspended vendor / canAds off / expired', () => {
  const paidVendor: Row = {
    id: VENDOR,
    nameAr: 'نشاط',
    ownerId: 'vendor-owner',
    categoryId: CLASSIFIEDS,
    carsKind: null,
    status: 'suspended',
  };
  const paidAd = baseAd({
    vendorId: VENDOR,
    adType: 'بيع',
    targetSectionId: CLASSIFIEDS,
    price: 200,
    paidAmount: 200,
    paymentStatus: 'verified',
    createdById: 'vendor-owner',
  });
  it('suspended vendor campaign does not serve', async () => {
    const svc = opsSvc(
      [paidAd],
      [paidVendor],
      [{ id: 'vendor-owner', canAds: true }],
    );
    expect((await svc.activeAds()).length).toBe(0);
  });
  it('canAds off hides the ad; getAd 404s for a stranger', async () => {
    const svc = opsSvc(
      [{ ...paidAd }],
      [{ ...paidVendor, status: 'approved' }],
      [{ id: 'vendor-owner', canAds: false }],
    );
    expect((await svc.activeAds()).length).toBe(0);
    const err = await errOf(svc.getAd(AD, U('stranger-1')));
    expect(statusOf(err)).toBe(404);
  });
  it('expired approved ad: getAd 404 and reply refused', async () => {
    const svc = opsSvc(
      [baseAd({ endsAt: addCalendarDays(today, -1) })],
      [mergedVendor],
      [{ id: 'resident-1', canAds: true }],
    );
    expect(statusOf(await errOf(svc.getAd(AD, U('stranger-1'))))).toBe(404);
    expect(
      statusOf(await errOf(svc.replyAd(AD, U('stranger-1'), 'مهتم'))),
    ).toBe(400);
  });
});

describe('P1-4: card-paid ad approves; refund reverses ledger', () => {
  it('reviewAd accepts card_gateway verified without receiptNumber', async () => {
    const ad = baseAd({
      status: 'pending',
      kind: 'campaign',
      vendorId: VENDOR,
      adType: 'بيع',
      targetSectionId: CLASSIFIEDS,
      price: 200,
      paidAmount: 200,
      paymentStatus: 'verified',
      paymentMethod: 'card_gateway',
      receiptNumber: null,
      createdById: 'vendor-owner',
    });
    const svc = opsSvc(
      [ad],
      [
        {
          id: VENDOR,
          nameAr: 'نشاط',
          ownerId: 'vendor-owner',
          categoryId: CLASSIFIEDS,
          status: 'approved',
        },
      ],
      [{ id: 'vendor-owner', canAds: true }],
    );
    const ledger: Row[] = [{ id: 'led-1', adId: AD, amount: 200 }];
    svc.adPayments = {
      find: () => Promise.resolve(ledger),
      create: (x: Row) => x,
      save: jest.fn((x: Row) => Promise.resolve(x)),
      remove: jest.fn(() => Promise.resolve(undefined)),
    };
    (svc as Row).isFreeListing = () => Promise.resolve(false);
    const out = await svc.reviewAd(AD, U('owner-1', 'admin'), 'approved');
    expect((out as Row).status).toBe('approved');
    // exactly-once: settlement ledger row kept, no second row saved
    expect((svc.adPayments as { save: jest.Mock }).save).not.toHaveBeenCalled();
  });

  it('card refund decrements/removes the ad ledger row', async () => {
    const svc = Object.create(CardGatewayService.prototype) as Row & {
      applyRefundToTransaction: (s: Row, minor: number) => Promise<void>;
    };
    const ad: Row = {
      id: AD,
      vendorId: VENDOR,
      paidAmount: 200,
      paymentStatus: 'verified',
    };
    const ledger: Row = { id: 'led-1', adId: AD, amount: 200 };
    const removed: Row[] = [];
    svc.ds = {
      getRepository: (e: { name: string }) =>
        e.name === 'AdCampaign'
          ? {
              findOne: () => Promise.resolve(ad),
              save: (x: Row) => Promise.resolve(x),
            }
          : {
              findOne: () => Promise.resolve(ledger),
              save: (x: Row) => Promise.resolve(x),
              remove: (x: Row) => {
                removed.push(x);
                return Promise.resolve(undefined);
              },
            },
    };
    svc.log = () => Promise.resolve(undefined);
    await svc.applyRefundToTransaction(
      {
        id: 'sess-1',
        purpose: 'advertisement',
        referenceId: AD,
        userId: 'u1',
        amountMinor: 20000,
        refundedMinor: 20000,
      },
      20000,
    );
    expect(ad.paidAmount).toBe(0);
    expect(removed).toContain(ledger);
  });
});

describe('P2-2: updateAd validation + no free-type conversion', () => {
  it('rejects unknown adType and huge itemPrice', async () => {
    const svc = opsSvc(
      [baseAd({ status: 'pending' })],
      [mergedVendor],
      [{ id: 'resident-1', canAds: true }],
    );
    expect(
      statusOf(
        await errOf(
          svc.updateAd(AD, U('admin-1', 'admin'), { adType: 'نوع مخترع' }),
        ),
      ),
    ).toBe(400);
    expect(
      statusOf(
        await errOf(
          svc.updateAd(AD, U('admin-1', 'admin'), {
            itemPrice: 999999999999,
          }),
        ),
      ),
    ).toBe(400);
  });
});

function jobsSvc(
  vendor: Row,
  opts: {
    vendorCatActive?: boolean;
    jobsCatActive?: boolean;
    jobStatus?: string;
    jobExpiresAt?: Date | null;
  } = {},
) {
  const svc = Object.create(JobsService.prototype) as Row & {
    createJob: JobsService['createJob'];
    listJobs: JobsService['listJobs'];
    applyJob: JobsService['applyJob'];
    listSeekers: JobsService['listSeekers'];
    createSeeker: JobsService['createSeeker'];
    listJobsClauses: string[];
  };
  // Semantic3 P2-1: every where/andWhere clause listJobs actually
  // builds, captured verbatim. The fake below EXECUTES those clauses
  // against the fixture row (like Postgres would) instead of
  // hard-coding the gate: delete or weaken a predicate in
  // jobs.module.ts and the ineligible row leaks into getMany, so the
  // behavioural assertions fail. The old fake returned [] for a
  // non-approved vendor unconditionally, which passed even with the
  // real SQL gate removed.
  const clauses: string[] = [];
  svc.listJobsClauses = clauses;
  const jobRow: Row = {
    id: AD,
    vendorId: vendor.id,
    title: 'وظيفة',
    companyName: 'x',
    status: opts.jobStatus ?? 'open',
    expiresAt: opts.jobExpiresAt ?? null,
  };
  svc.vendors = {
    findOne: () => Promise.resolve(vendor),
    find: () => Promise.resolve([vendor]),
  };
  svc.jobs = {
    find: () =>
      Promise.resolve([
        { id: AD, vendorId: vendor.id, title: 'وظيفة', companyName: 'x' },
      ]),
    findOne: () =>
      Promise.resolve({
        id: AD,
        vendorId: vendor.id,
        title: 'وظيفة',
        companyName: 'x',
      }),
    create: (x: Row) => x,
    save: (x: Row) => Promise.resolve({ ...x, id: AD }),
    count: () => Promise.resolve(1),
    // Coverage P2-4: listJobs scans via a cloned query builder.
    // Semantic3 P2-1: getMany applies ONLY the predicates present in
    // the captured SQL text — a predicate the service stops emitting
    // stops filtering here too, exactly as in Postgres.
    createQueryBuilder: () => {
      const qb: Row = {};
      for (const m of ['orderBy', 'addOrderBy', 'skip', 'take'])
        qb[m] = () => qb;
      for (const m of ['where', 'andWhere'])
        qb[m] = (clause: unknown) => {
          clauses.push(String(clause));
          return qb;
        };
      qb.clone = () => qb;
      qb.getMany = () => {
        const sql = clauses.join('\n');
        const vendorCatActive = opts.vendorCatActive !== false;
        const jobsCatActive = opts.jobsCatActive !== false;
        // EXISTS vendor gate (jobs.module.ts listJobs).
        if (
          /v\.status\s*=\s*'approved'/.test(sql) &&
          vendor.status !== 'approved'
        )
          return Promise.resolve([]);
        if (
          /v\."activityFrozen"\s+IS NOT TRUE/.test(sql) &&
          vendor.activityFrozen === true
        )
          return Promise.resolve([]);
        // JOB_VENDOR_POWERS_SQL: activation powers must be on.
        if (
          /v\."activationState"/.test(sql) &&
          vendor.activationState !== 'active' &&
          !(
            vendor.activationState === 'trial' &&
            typeof vendor.trialEndsAt === 'string' &&
            vendor.trialEndsAt.slice(0, 10) >= today
          )
        )
          return Promise.resolve([]);
        // Vendor's own section enabled (alias c, joined on categoryId).
        if (
          /FROM categories c[\s\S]*?c\."isActive"\s+IS NOT FALSE/.test(sql) &&
          !vendorCatActive
        )
          return Promise.resolve([]);
        // Jobs section itself enabled (alias jc, slug 'jobs').
        if (
          /FROM categories jc[\s\S]*?jc\.slug\s*=\s*'jobs'[\s\S]*?jc\."isActive"\s+IS NOT FALSE/.test(
            sql,
          ) &&
          !jobsCatActive
        )
          return Promise.resolve([]);
        // Open + unexpired board gate.
        if (/COALESCE\(j\.status, 'open'\) = 'open'/.test(sql)) {
          if ((jobRow.status ?? 'open') !== 'open') return Promise.resolve([]);
          if (
            jobRow.expiresAt instanceof Date &&
            jobRow.expiresAt.getTime() <= Date.now()
          )
            return Promise.resolve([]);
        }
        return Promise.resolve([{ ...jobRow }]);
      };
      return qb;
    },
  };
  svc.apps = {
    count: () => Promise.resolve(0),
    findOne: () => Promise.resolve(null),
  };
  svc.seekers = {
    find: jest.fn(() => Promise.resolve([])),
    findOne: () => Promise.resolve(null),
    create: (x: Row) => x,
    save: (x: Row) => Promise.resolve({ ...x, id: 'seeker-1' }),
  };
  svc.users = {
    findOne: ({ where }: { where: { id: string } }) =>
      Promise.resolve({
        id: where.id,
        fullName: 'متقدم',
        phone: '01012345678',
      }),
  };
  svc.notifyAdmins = () => Promise.resolve(undefined);
  svc.notify = () => Promise.resolve(undefined);
  svc.healJobsSeed = () => Promise.resolve({ seeded: false });
  svc.ds = {
    getRepository: () => ({
      findOne: ({ where }: { where: { slug?: string } }) =>
        Promise.resolve(
          where.slug === 'jobs'
            ? {
                id: 'jobs-cat',
                slug: 'jobs',
                isActive: opts.jobsCatActive !== false,
              }
            : {
                id: 'vendor-cat',
                slug: 'restaurants',
                isActive: opts.vendorCatActive !== false,
              },
        ),
    }),
  };
  return svc;
}
const jobVendor = (status: string): Row => ({
  id: VENDOR,
  categoryId: 'vendor-cat',
  nameAr: 'شركة',
  ownerId: 'vendor-owner',
  status,
  categoryId: 'cat-1',
  activationState: 'active',
  trialEndsAt: null,
  pendingTerms: null,
  activityFrozen: false,
});

describe('P1-3/P2-5/P2-6: jobs gate, seekers bounded + one profile', () => {
  it('pending vendor cannot create a job; approved can', async () => {
    const pending = jobsSvc(jobVendor('pending'));
    expect(
      statusOf(
        await errOf(
          pending.createJob(U('vendor-owner', 'vendor'), {
            vendorId: VENDOR,
            title: 'كاشير',
          }),
        ),
      ),
    ).toBe(403);
    const approved = jobsSvc(jobVendor('approved'));
    const out = await approved.createJob(U('vendor-owner', 'vendor'), {
      vendorId: VENDOR,
      title: 'كاشير',
    });
    expect((out as Row).title).toBe('كاشير');
  });
  it('suspended vendor jobs hidden from list and apply refused', async () => {
    const svc = jobsSvc(jobVendor('suspended'));
    expect((await svc.listJobs()).length).toBe(0);
    // Semantic3 P2-1: pin the actual SQL predicates listJobs emitted
    // — the behavioural 0 above is produced by executing these
    // clauses in the fake, so removing/weakening any of them in
    // jobs.module.ts fails this test (proven by temporary mutation,
    // see semantic3 fix report).
    const sql = svc.listJobsClauses.join('\n');
    expect(sql).toMatch(/v\.status\s*=\s*'approved'/);
    expect(sql).toMatch(/v\."activityFrozen"\s+IS NOT TRUE/);
    expect(sql).toMatch(/v\."activationState"/);
    expect(sql).toMatch(
      /FROM categories c[\s\S]*?c\."isActive"\s+IS NOT FALSE/,
    );
    expect(sql).toMatch(
      /FROM categories jc[\s\S]*?jc\.slug\s*=\s*'jobs'[\s\S]*?jc\."isActive"\s+IS NOT FALSE/,
    );
    expect(sql).toMatch(/COALESCE\(j\.status, 'open'\) = 'open'/);
    expect(
      statusOf(
        await errOf(
          svc.applyJob(AD, U('applicant-1'), {
            name: 'متقدم',
            phone: '01012345678',
          }),
        ),
      ),
    ).toBe(404);
  });
  it('listJobs SQL gate: only eligible employer/section/open rows surface', async () => {
    // Positive control: approved + unfrozen + both sections on +
    // open job is listed (the fake is not just always-empty).
    const ok = jobsSvc(jobVendor('approved'));
    expect((await ok.listJobs()).length).toBe(1);
    // Each ineligible variant must be filtered by the emitted SQL —
    // if its predicate is deleted from jobs.module.ts the row leaks
    // through the clause-executing fake and this fails.
    const frozen = jobsSvc({ ...jobVendor('approved'), activityFrozen: true });
    expect((await frozen.listJobs()).length).toBe(0);
    const powersOff = jobsSvc({
      ...jobVendor('approved'),
      activationState: 'paused_terms',
    });
    expect((await powersOff.listJobs()).length).toBe(0);
    const vendorCatOff = jobsSvc(jobVendor('approved'), {
      vendorCatActive: false,
    });
    expect((await vendorCatOff.listJobs()).length).toBe(0);
    const jobsCatOff = jobsSvc(jobVendor('approved'), {
      jobsCatActive: false,
    });
    expect((await jobsCatOff.listJobs()).length).toBe(0);
    const closed = jobsSvc(jobVendor('approved'), { jobStatus: 'closed' });
    expect((await closed.listJobs()).length).toBe(0);
    const expired = jobsSvc(jobVendor('approved'), {
      jobExpiresAt: new Date(Date.now() - 60_000),
    });
    expect((await expired.listJobs()).length).toBe(0);
    const pending = jobsSvc(jobVendor('pending'));
    expect((await pending.listJobs()).length).toBe(0);
  });
  it('listSeekers is paginated (take bounded)', async () => {
    const svc = jobsSvc(jobVendor('approved'));
    await svc.listSeekers(undefined, U('u1'), { limit: '99999' });
    const calls = (
      svc.seekers as {
        find: jest.Mock<Promise<Row[]>, [{ take?: number }]>;
      }
    ).find.mock.calls;
    expect(calls[0][0].take).toBeLessThanOrEqual(500);
  });
});

describe('P1-5/P2-7: viewing advisory lock + horizon', () => {
  function viewingSvc() {
    const svc = Object.create(CommerceService.prototype) as Row & {
      createViewingRequest: CommerceService['createViewingRequest'];
    };
    const queries: string[] = [];
    svc.vendors = {
      findOne: () =>
        Promise.resolve({
          id: VENDOR,
          nameAr: 'قاعة',
          ownerId: 'vendor-owner',
          status: 'approved',
          categoryId: 'halls-cat',
        }),
    };
    svc.resources = {
      findOne: () =>
        Promise.resolve({
          id: '44444444-4444-4444-8444-444444444444',
          vendorId: VENDOR,
          type: 'hall',
          isActive: true,
        }),
    };
    svc.categories = {
      findOne: () =>
        Promise.resolve({ id: 'halls-cat', slug: 'halls', isActive: true }),
    };
    svc.people = { assertVendorActivated: () => Promise.resolve(undefined) };
    svc.viewingHours = {
      findOne: () =>
        Promise.resolve({
          vendorId: VENDOR,
          fromTime: '10:00',
          toTime: '22:00',
          slotMinutes: 60,
          days: [0, 1, 2, 3, 4, 5, 6],
        }),
    };
    svc.bookings = {
      findOne: () =>
        Promise.resolve({ id: 'bk-1', date: addCalendarDays(today, 30) }),
    };
    svc.viewingRequests = { count: () => Promise.resolve(0) };
    svc.ds = {
      transaction: async (
        cb: (tx: Row) => Promise<unknown>,
      ): Promise<unknown> =>
        cb({
          query: (q: string) => {
            queries.push(q);
            return Promise.resolve([]);
          },
          find: () => Promise.resolve([]),
          update: () => Promise.resolve({ affected: 0 }),
          count: () => Promise.resolve(0),
          create: (_e: unknown, x: Row) => x,
          save: (x: Row) => Promise.resolve(Object.assign(x, { id: 'vr-1' })),
        }),
    };
    svc.people = { assertVendorActivated: () => Promise.resolve(undefined) };
    svc.customerPersonOf = () =>
      Promise.resolve({ name: 'عميل', gender: null });
    svc.notify = () => Promise.resolve(undefined);
    svc.notifyVendorTeamWithPerm = () => Promise.resolve(undefined);
    svc.notifyAdmins = () => Promise.resolve(undefined);
    return { svc, queries };
  }
  it('create takes pg_advisory_xact_lock on (vendor,date) before insert', async () => {
    const { svc, queries } = viewingSvc();
    const out = await svc.createViewingRequest(U('cust-1'), {
      vendorId: VENDOR,
      resourceId: '44444444-4444-4444-8444-444444444444',
      date: addCalendarDays(today, 2),
      startTime: '17:00',
      purpose: 'viewing',
    } as never);
    expect((out as Row).id).toBe('vr-1');
    expect(queries.some((q) => q.includes('pg_advisory_xact_lock'))).toBe(true);
  });
  it('horizon beyond 90 days refused', async () => {
    const { svc } = viewingSvc();
    const err = await errOf(
      svc.createViewingRequest(U('cust-1'), {
        vendorId: VENDOR,
        resourceId: '44444444-4444-4444-8444-444444444444',
        date: addCalendarDays(today, 120),
        startTime: '17:00',
        purpose: 'viewing',
      } as never),
    );
    expect(statusOf(err)).toBe(400);
  });
});

describe('source pins: remaining P2 bounds', () => {
  const read = (rel: string) =>
    fs.readFileSync(path.join(__dirname, rel), 'utf8');
  it('admin deleteUser cascades resident ads; ops reply rate-limited', () => {
    const admin = read('admin/admin.module.ts');
    expect(admin).toContain('adCampaignsCreated');
    expect(admin).toContain('delete({ createdById: id })');
    const ops = read('ops/ops.module.ts');
    expect(ops).toContain('ad-reply:');
    expect(ops).toContain('NEW_CAR_VENDOR_REQUIRED');
    const commerce = read('commerce/commerce.module.ts');
    expect(commerce).toContain('viewing:${v.id}:${dto.date}');
  });
});
