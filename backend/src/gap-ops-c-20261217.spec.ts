// Gap ops C (2026-12-17) — five confirmed inventory gaps, executed
// against the real service methods with in-memory repository fakes
// (same harness style as phase4-money2-audit.spec.ts):
//  1. Paid ad: the startsAt/endsAt window was minted at creation
//     (pending) and eaten while awaiting approval; activeAds also
//     clipped a live ad by TODAY's package days. Approval must
//     re-window from approval day (future-scheduled ads keep their
//     start; re-approving a live ad must not extend it), and
//     activeAds must respect the stored endsAt.
//  2. setVendorActive(true) flipped pending/rejected vendors to
//     approved, bypassing the approval/activation flow — 409.
//     (false on pending/rejected too: off->on via 'suspended' was
//     the same bypass in two steps.)
//  3. updateTask accepted any status string, any transition
//     (done/cancelled reversed by the assignee) and any assigneeId
//     (non-UUID / unknown user stored verbatim).
//  4. assignTicket assigned closed/resolved tickets and re-notified
//     the same assignee on every repeat call.
//  5. extendGrace added days onto an already-past graceUntil, so
//     the extension could still end in the past.
import { OpsService } from './ops/ops.module';
import { CatalogService } from './catalog/catalog.module';
import { PeopleService } from './people/people.module';
import { dayStr, addCalendarDays } from './common';
type Row = {
  id?: string | null;
  status?: string;
  startsAt?: string;
  endsAt?: string;
  graceUntil?: string | null;
  assigneeId?: string | null;
  vendorId?: string | null;
  [key: string]: unknown;
};

type MockFn<R = unknown> = jest.Mock<Promise<R>, unknown[]>;
type MockOrFn<R = unknown> = MockFn<R> | ((...args: never[]) => Promise<R>);
type Query = {
  where?: Row;
  order?: Row;
  take?: number;
  [key: string]: unknown;
};
type Qb = {
  where?(...args: unknown[]): Qb;
  andWhere?(...args: unknown[]): Qb;
  orderBy?(...args: unknown[]): Qb;
  update?(...args: unknown[]): Qb;
  set?(...args: unknown[]): Qb;
  getMany?(): Promise<Row[]>;
  execute?(): Promise<{ affected: number }>;
};
type Repo = {
  rows?: Row[];
  findOne?(q?: Query): Promise<Row | null>;
  find?(q?: Query): Promise<Row[]>;
  count?(q?: Query): Promise<number>;
  create?(x: Row): Row;
  save?: MockOrFn<Row>;
  update?: MockOrFn<{ affected: number }>;
  delete?: MockOrFn<{ affected: number }>;
  remove?: MockOrFn<Row | undefined>;
  increment?: MockOrFn<{ affected: number }>;
  query?(...args: unknown[]): Promise<Row[]>;
  createQueryBuilder?(): Qb;
};
type EntityArg = { name?: string };
type Em = {
  findOne?(e: EntityArg, q?: Query): Promise<Row | null>;
  find?(e: EntityArg, q?: Query): Promise<Row[]>;
  query?(...args: unknown[]): Promise<unknown[]>;
  create?(e: EntityArg, x: Row): Row;
  save?: MockOrFn<Row>;
  update?(e: EntityArg, where: Row, patch: Row): Promise<{ affected: number }>;
  getRepository?(e?: EntityArg): Repo;
};
type TxFn = (tx: Em) => Promise<unknown>;
type Ds = {
  query?(...args: unknown[]): Promise<unknown[]>;
  getRepository?(e?: EntityArg): Repo;
  transaction?(fn: TxFn): Promise<unknown>;
};

type Svc = {
  [key: string]: unknown;
  ads: Repo;
  adPayments: Repo;
  vendors: Repo;
  categories: Repo;
  config: Repo;
  subs: Repo;
  tasks: Repo;
  tickets: Repo;
  users: Repo;
  audit: Repo;
  ds: Ds;
  notify: MockOrFn<void>;
  log: MockOrFn<void>;
  notifyTeamPaymentsView: MockFn<void>;
  isFreeListing: () => Promise<boolean>;
  hasPerm: () => Promise<boolean>;
  assertOwner: () => Promise<void>;
  setVendorStatus: MockFn<Row>;
  summaryFor: () => Promise<Row | null>;
  enrichVendorRow: (v: Row) => Promise<Row>;
  reviewAd(...args: unknown[]): Promise<Row>;
  activeAds(...args: unknown[]): Promise<Row[]>;
  setVendorActive(...args: unknown[]): Promise<Row>;
  updateTask(...args: unknown[]): Promise<Row>;
  assignTicket(...args: unknown[]): Promise<Row>;
  extendGrace(...args: unknown[]): Promise<Row>;
};
const statusOf = (e: unknown): number | undefined => {
  if (e && typeof e === 'object') {
    const o = e as { getStatus?: () => number; status?: number };
    return o.getStatus?.() ?? o.status;
  }
  return undefined;
};

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const UUID3 = '33333333-3333-4333-8333-333333333333';
const SID = '44444444-4444-4444-8444-444444444444';
const today = dayStr(new Date())!;
const admin: Row = { id: 'owner-1', role: 'admin', sid: SID };
const freshSessionDs = (extra: Partial<Ds> = {}): Ds => ({
  getRepository: () => ({
    findOne: () => Promise.resolve({ id: 'owner-1', role: 'admin' }),
  }),
  query: () =>
    Promise.resolve([
      {
        authTimeAt: new Date(),
        stepUpRequired: false,
        revokedAt: null,
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: new Date(),
        lastUsedAt: new Date(),
        userRole: 'admin',
      },
    ]),
  ...extra,
});

// ---------------------------------------------------------------- 1
function adReviewSvc(ad: Row) {
  const svc = Object.create(OpsService.prototype) as Svc;
  svc.ads = {
    findOne: () => Promise.resolve({ ...ad }),
    find: () => Promise.resolve([]),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.adPayments = {
    find: jest.fn(() => Promise.resolve([])),
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
    remove: jest.fn(() => Promise.resolve(undefined)),
  };
  svc.isFreeListing = () => Promise.resolve(false);
  svc.categories = {
    find: () => Promise.resolve([]),
    findOne: () => Promise.resolve(null),
  };
  svc.users = {
    findOne: () => Promise.resolve({ id: 'u9', canAds: true }),
  };
  svc.audit = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.ds = freshSessionDs();
  svc.log = () => Promise.resolve(undefined);
  svc.vendors = { findOne: () => Promise.resolve(null) };
  svc.notify = () => Promise.resolve(undefined);
  return svc;
}
const paidAd = (over: Row = {}): Row => ({
  id: UUID,
  status: 'pending',
  paidAmount: 200,
  receiptNumber: 'R1',
  paymentStatus: 'receipt_submitted',
  vendorId: null,
  titleAr: 'إعلان',
  createdById: 'u9',
  price: 200,
  package: 'monthly',
  startsAt: addCalendarDays(today, -20),
  endsAt: addCalendarDays(today, 10),
  ...over,
});

describe('gap1: ad window moves at approval, stored endsAt respected', () => {
  it('pending 20 days: approval restarts the full 30-day window today', async () => {
    const svc = adReviewSvc(paidAd());
    const out = await svc.reviewAd(UUID, admin, 'approved');
    expect(svc.ads.update).toHaveBeenCalledWith(
      { id: UUID, status: 'pending' },
      expect.objectContaining({
        status: 'approved',
        startsAt: today,
        endsAt: addCalendarDays(today, 30),
      }),
    );
    expect(out.startsAt).toBe(today);
    expect(out.endsAt).toBe(addCalendarDays(today, 30));
  });

  it('future-scheduled pending ad keeps its chosen start on approval', async () => {
    const svc = adReviewSvc(
      paidAd({
        startsAt: addCalendarDays(today, 5),
        endsAt: addCalendarDays(today, 35),
      }),
    );
    const out = await svc.reviewAd(UUID, admin, 'approved');
    expect(out.startsAt).toBe(addCalendarDays(today, 5));
    expect(out.endsAt).toBe(addCalendarDays(today, 35));
  });

  it('re-approving an already-approved ad does not extend its window', async () => {
    const svc = adReviewSvc(paidAd({ status: 'approved' }));
    const out = await svc.reviewAd(UUID, admin, 'approved');
    expect(out.startsAt).toBe(addCalendarDays(today, -20));
    expect(out.endsAt).toBe(addCalendarDays(today, 10));
  });

  it('activeAds serves a live ad past today-package cap (stored endsAt wins)', async () => {
    const svc = Object.create(OpsService.prototype) as Svc;
    // Bought a 45-day window; owner later shrank the package to 7
    // days — the old cap (startsAt + 7) hid this ad 38 days ago.
    const ad = paidAd({
      status: 'approved',
      paymentStatus: 'verified',
      startsAt: addCalendarDays(today, -40),
      endsAt: addCalendarDays(today, 5),
      targetSectionId: null,
      targetZone: null,
      adType: null,
      area: null,
      imageUrl: null,
      contactPhone: null,
    });
    svc.ads = { find: () => Promise.resolve([{ ...ad }]) };
    svc.categories = {
      findOne: () => Promise.resolve(null),
      // activeAds fails closed on an empty category table.
      find: () =>
        Promise.resolve([{ id: 'cat-1', slug: 'restaurants', isActive: true }]),
    };
    svc.vendors = { find: () => Promise.resolve([]) };
    svc.config = {
      findOne: () =>
        Promise.resolve({
          value: {
            packages: [{ id: 'mo', name: 'شهري', days: 7, price: 200 }],
          },
        }),
    };
    const out = await svc.activeAds();
    expect(out.map((a: Row) => a.id)).toContain(UUID);
  });

  it('activeAds still hides an ad whose stored endsAt has passed', async () => {
    const svc = Object.create(OpsService.prototype) as Svc;
    const ad = paidAd({
      status: 'approved',
      paymentStatus: 'verified',
      startsAt: addCalendarDays(today, -40),
      endsAt: addCalendarDays(today, -1),
      targetSectionId: null,
      targetZone: null,
      adType: null,
      area: null,
      imageUrl: null,
      contactPhone: null,
    });
    svc.ads = { find: () => Promise.resolve([{ ...ad }]) };
    svc.categories = {
      findOne: () => Promise.resolve(null),
      // activeAds fails closed on an empty category table.
      find: () =>
        Promise.resolve([{ id: 'cat-1', slug: 'restaurants', isActive: true }]),
    };
    svc.vendors = { find: () => Promise.resolve([]) };
    svc.config = { findOne: () => Promise.resolve(null) };
    const out = await svc.activeAds();
    expect(out.map((a: Row) => a.id)).not.toContain(UUID);
  });
});

// ---------------------------------------------------------------- 2
function catalogSvc(status: string) {
  const svc = Object.create(CatalogService.prototype) as Svc;
  svc.ds = freshSessionDs();
  svc.vendors = {
    findOne: () =>
      Promise.resolve({ id: UUID, ownerId: 'u-owner', status, nameAr: 'نشاط' }),
  };
  svc.setVendorStatus = jest.fn(() =>
    Promise.resolve({ id: UUID, status: 'approved' }),
  );
  svc.subs = { findOne: () => Promise.resolve(null) };
  svc.summaryFor = () => Promise.resolve(null);
  svc.enrichVendorRow = (v: Row) => Promise.resolve(v);
  return svc;
}

describe('gap2: setVendorActive cannot bypass vendor approval', () => {
  it.each(['pending', 'rejected'])(
    'active=true on %s vendor -> 409, no flip',
    async (status) => {
      const svc = catalogSvc(status);
      const err = await svc
        .setVendorActive(UUID, true, admin)
        .catch((e: unknown) => e);
      expect(statusOf(err)).toBe(409);
      expect(svc.setVendorStatus).not.toHaveBeenCalled();
    },
  );

  it.each(['pending', 'rejected'])(
    'active=false on %s vendor -> 409 (no off->on detour)',
    async (status) => {
      const svc = catalogSvc(status);
      const err = await svc
        .setVendorActive(UUID, false, admin)
        .catch((e: unknown) => e);
      expect(statusOf(err)).toBe(409);
      expect(svc.setVendorStatus).not.toHaveBeenCalled();
    },
  );

  it('active=true on suspended vendor still reactivates', async () => {
    const svc = catalogSvc('suspended');
    await svc.setVendorActive(UUID, true, admin);
    expect(svc.setVendorStatus).toHaveBeenCalledWith(
      UUID,
      'approved',
      admin.id,
      undefined,
      undefined,
      { sid: SID },
    );
  });

  it('active=false on approved vendor still suspends', async () => {
    const svc = catalogSvc('approved');
    await svc.setVendorActive(UUID, false, admin);
    expect(svc.setVendorStatus).toHaveBeenCalledWith(
      UUID,
      'suspended',
      admin.id,
      undefined,
      undefined,
      { sid: SID },
    );
  });
});

// ---------------------------------------------------------------- 3
function taskSvc(row: Row, staff: boolean) {
  const svc = Object.create(OpsService.prototype) as Svc;
  const stored: Row = { ...row };
  svc.tasks = {
    findOne: () => Promise.resolve({ ...stored }),
    save: jest.fn((x: Row) => Promise.resolve(x)),
    // updateTask now CAS-updates on updatedAt instead of save().
    update: jest.fn((where: Row, patch: Row) => {
      if (where.updatedAt !== stored.updatedAt)
        return Promise.resolve({ affected: 0 });
      Object.assign(stored, patch);
      return Promise.resolve({ affected: 1 });
    }),
    createQueryBuilder: () => {
      let patch: Row = {};
      const qb: Row = {
        update: () => qb,
        set: (p: Row) => {
          patch = p;
          return qb;
        },
        where: () => qb,
        andWhere: () => qb,
        execute: () => {
          Object.assign(stored, patch);
          return Promise.resolve({ affected: 1 });
        },
      };
      return qb;
    },
  };
  svc.hasPerm = () => Promise.resolve(staff);
  svc.users = {
    findOne: (q: Query) =>
      Promise.resolve(
        q?.where?.id === UUID2 ? { id: UUID2, fullName: 'موظف' } : null,
      ),
  };
  svc.log = jest.fn(() => Promise.resolve(undefined));
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  return svc;
}
const taskRow = (over: Row = {}): Row => ({
  id: UUID,
  titleAr: 'مهمة',
  status: 'open',
  assigneeId: UUID3,
  priority: 'medium',
  dueDate: null,
  description: null,
  ...over,
});
const assignee: Row = { id: UUID3, role: 'employee' };
const staffUser: Row = { id: 'ops-1', role: 'employee' };

describe('gap3: updateTask status/transition/assignee validation', () => {
  it('unknown status string -> 400, nothing saved', async () => {
    const svc = taskSvc(taskRow(), true);
    const err = await svc
      .updateTask(UUID, staffUser, { status: 'garbage' })
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(400);
    expect(svc.tasks.save).not.toHaveBeenCalled();
  });

  it('assignee cannot reverse a done task', async () => {
    const svc = taskSvc(taskRow({ status: 'done' }), false);
    const err = await svc
      .updateTask(UUID, assignee, { status: 'in_progress' })
      .catch((e: unknown) => e);
    expect([400, 409]).toContain(statusOf(err));
    expect(svc.tasks.save).not.toHaveBeenCalled();
  });

  it('assignee cannot reopen a cancelled task; staff reopen to open only', async () => {
    const svcA = taskSvc(taskRow({ status: 'cancelled' }), false);
    const errA = await svcA
      .updateTask(UUID, assignee, { status: 'open' })
      .catch((e: unknown) => e);
    expect([400, 403, 409]).toContain(statusOf(errA));
    expect(svcA.tasks.save).not.toHaveBeenCalled();

    const svcB = taskSvc(taskRow({ status: 'done' }), true);
    const errB = await svcB
      .updateTask(UUID, staffUser, { status: 'in_progress' })
      .catch((e: unknown) => e);
    expect([400, 409]).toContain(statusOf(errB));

    const svcC = taskSvc(taskRow({ status: 'done' }), true);
    const out = await svcC.updateTask(UUID, staffUser, { status: 'open' });
    expect(out.status).toBe('open');
  });

  it('normal forward transitions still work for the assignee', async () => {
    for (const [from, to] of [
      ['open', 'in_progress'],
      ['in_progress', 'blocked'],
      ['blocked', 'in_progress'],
      ['in_progress', 'done'],
      ['open', 'cancelled'],
    ] as const) {
      const svc = taskSvc(taskRow({ status: from }), false);
      const out = await svc.updateTask(UUID, assignee, { status: to });
      expect(out.status).toBe(to);
    }
  });

  it('non-UUID assigneeId -> 404; unknown UUID assignee -> 404', async () => {
    const svcA = taskSvc(taskRow(), true);
    const errA = await svcA
      .updateTask(UUID, staffUser, { assigneeId: 'not-a-uuid' })
      .catch((e: unknown) => e);
    expect(statusOf(errA)).toBe(404);
    expect(svcA.tasks.save).not.toHaveBeenCalled();

    const svcB = taskSvc(taskRow(), true);
    const errB = await svcB
      .updateTask(UUID, staffUser, { assigneeId: UUID })
      .catch((e: unknown) => e);
    expect(statusOf(errB)).toBe(404);
    expect(svcB.tasks.save).not.toHaveBeenCalled();
  });

  it('known assignee reassigns + notifies once; null unassigns', async () => {
    const svc = taskSvc(taskRow(), true);
    const out = await svc.updateTask(UUID, staffUser, { assigneeId: UUID2 });
    expect(out.assigneeId).toBe(UUID2);
    expect(svc.notify).toHaveBeenCalledTimes(1);

    const svcB = taskSvc(taskRow(), true);
    const outB = await svcB.updateTask(UUID, staffUser, { assigneeId: null });
    expect(outB.assigneeId).toBeNull();
  });
});

// ---------------------------------------------------------------- 4
function ticketSvc(row: Row) {
  const svc = Object.create(OpsService.prototype) as Svc;
  svc.tickets = {
    findOne: () => Promise.resolve({ ...row }),
    save: jest.fn((x: Row) => Promise.resolve(x)),
    // Gap ops G: assignTicket claims via conditional update.
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
  };
  svc.users = {
    findOne: (q: Query) =>
      Promise.resolve({
        id: q?.where?.id,
        fullName: 'موظف دعم',
        role: 'admin',
        status: 'active',
      }),
  };
  svc.log = jest.fn(() => Promise.resolve(undefined));
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  return svc;
}
const ticketRow = (over: Row = {}): Row => ({
  id: UUID,
  ticketNumber: 'T-1',
  subject: 'مشكلة',
  status: 'new',
  assigneeId: null,
  createdById: 'u-customer',
  ...over,
});

describe('gap4: assignTicket closed/resolved + duplicate notify', () => {
  it.each(['closed', 'resolved'])(
    '%s ticket cannot be assigned',
    async (status) => {
      const svc = ticketSvc(ticketRow({ status }));
      const err = await svc
        .assignTicket(UUID, staffUser, UUID2)
        .catch((e: unknown) => e);
      expect([400, 409]).toContain(statusOf(err));
      expect(svc.tickets.save).not.toHaveBeenCalled();
      expect(svc.notify).not.toHaveBeenCalled();
    },
  );

  it('re-assigning the same person does not re-notify', async () => {
    const svc = ticketSvc(
      ticketRow({ status: 'in_progress', assigneeId: UUID2 }),
    );
    const out = await svc.assignTicket(UUID, staffUser, UUID2);
    expect(out.assigneeId).toBe(UUID2);
    expect(svc.notify).not.toHaveBeenCalled();
  });

  it('assigning a new person still notifies exactly once', async () => {
    const svc = ticketSvc(ticketRow());
    const out = await svc.assignTicket(UUID, staffUser, UUID2);
    expect(out.assigneeId).toBe(UUID2);
    expect(out.status).toBe('under_review');
    expect(svc.notify).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------- 5
function graceSvc(sub: Row) {
  const svc = Object.create(PeopleService.prototype) as Svc;
  svc.ds = freshSessionDs(); // no .transaction -> money lock runs unlocked
  svc.assertOwner = () => Promise.resolve(undefined);
  svc.subs = {
    findOne: () => Promise.resolve({ ...sub }),
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.vendors = {
    findOne: () =>
      Promise.resolve({
        id: sub.vendorId,
        ownerId: 'u-owner',
        nameAr: 'نشاط',
        status: 'approved',
        manuallySuspended: false,
      }),
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.audit = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyTeamPaymentsView = jest.fn(() => Promise.resolve(undefined));
  return svc;
}
const subRow = (over: Row = {}): Row => ({
  id: UUID,
  vendorId: UUID2,
  status: 'past_due',
  endsAt: addCalendarDays(today, -40),
  graceUntil: addCalendarDays(today, -30),
  ...over,
});

describe('gap5: extendGrace counts from max(today, graceUntil)', () => {
  it('graceUntil long past: +7 ends 7 days from today, not in the past', async () => {
    const svc = graceSvc(subRow());
    const out = await svc.extendGrace(UUID, admin, 7);
    expect(out.graceUntil).toBe(addCalendarDays(today, 7));
    expect(out.status).toBe('grace');
  });

  it('graceUntil still ahead: +7 stacks on the stored date', async () => {
    const svc = graceSvc(subRow({ graceUntil: addCalendarDays(today, 10) }));
    const out = await svc.extendGrace(UUID, admin, 7);
    expect(out.graceUntil).toBe(addCalendarDays(today, 17));
  });

  it('no graceUntil and endsAt past: counts from today', async () => {
    const svc = graceSvc(subRow({ graceUntil: null }));
    const out = await svc.extendGrace(UUID, admin, 7);
    expect(out.graceUntil).toBe(addCalendarDays(today, 7));
  });
});
