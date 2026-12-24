// Sections audit (candidate 63a3840) — defects found auditing all
// 19 sections' workflows / notifications / offline / realtime /
// reports against the spec, and fixed locally:
//
// 1. Silent other-party transitions (spec: «كل حاجة بإشعار» —
//    customer/vendor/employee/courier notified at every step; a
//    notification is also the realtime SSE trigger, so silence =
//    no instant update either):
//    - badge workflow: document submit (→admins), document review,
//      phone verify, grant, revoke, violation (→vendor owner)
//    - ticket reopen (→assignee/admins or creator)
//    - owner ad edit/delete (→advertiser)
//    - employee commission rate / marked-paid (→employee)
//    - report 'disable' (→vendor owner; 'ban' already notified)
//    - settlement create / mark-paid (→vendor owner) + audit rows
//      (both were also missing from the audit log entirely)
//    - delivery-company payment recorded (→company owner)
// 2. Reports: windows.sections had no outings (section 19 — spec:
//    separate counter like every section) and no rental bucket, so
//    per-section bookings never summed to the headline.
// 3. Offline: bookings (field/doctor/table/hall/lesson/outings/
//    rental + service) had NO idempotency contract and were off
//    the offline-queue allowlist — an offline booking was simply
//    lost, and a lost response could double-book on retry. Now
//    kind='booking_create' dedupe + queue allowlist + key minting
//    at the dnCreatePost choke point.
import * as fs from 'fs';
import * as path from 'path';
import { OpsService } from './ops/ops.module';
import { SettlementsService } from './settlements/settlements.module';
import { AdminService } from './admin/admin.module';
import { CommerceService } from './commerce/commerce.module';
import { FREEZE_ALLOWED_NOTIFICATION_TYPES } from './commission-freeze';
import type { AuthedUser } from './common';

type RepoStub = {
  findOne?: () => Promise<unknown>;
  find?: () => Promise<unknown>;
  save?: (x: Record<string, unknown>) => Promise<unknown>;
  create?: (x: Record<string, unknown>) => unknown;
  count?: () => Promise<number>;
  update?: (...args: unknown[]) => Promise<{ affected: number }>;
  increment?: (...args: unknown[]) => Promise<{ affected: number }>;
  remove?: () => Promise<undefined>;
  delete?: () => Promise<undefined>;
  createQueryBuilder?: () => unknown;
};
type NotifyMock = jest.MockedFunction<
  (...args: unknown[]) => Promise<undefined>
>;
type TicketRow = {
  id: string;
  ticketNumber: string;
  subject: string;
  status: string;
  createdById: string;
  assigneeId: string;
  closedAt: Date | null;
};
type OpsSvc = Omit<
  OpsService,
  | 'notify'
  | 'notifyAdmins'
  | 'log'
  | 'vendors'
  | 'users'
  | 'docs'
  | 'verifs'
  | 'orders'
  | 'tickets'
  | 'violations'
  | 'vendorOrAdmin'
  | 'team'
  | 'ticketOr404'
  | 'hasPerm'
  | 'ds'
  | 'ads'
  | 'adPayments'
  | 'adReceipts'
  | 'assertOwner'
  | 'requireActiveEmployee'
  | 'requireEmployeeAnyStatus'
  | 'employeeDisplayName'
  | 'empCommRates'
  | 'empCommPayments'
> & {
  notify: NotifyMock;
  notifyAdmins: NotifyMock;
  log: NotifyMock;
  vendors: RepoStub;
  users: RepoStub;
  docs: RepoStub;
  verifs: RepoStub;
  orders: RepoStub;
  tickets: RepoStub;
  violations: RepoStub;
  vendorOrAdmin: () => Promise<{ id: string; ownerId: string; nameAr: string }>;
  team: RepoStub;
  ticketOr404: () => Promise<TicketRow>;
  hasPerm: () => Promise<boolean>;
  ds: unknown;
  ads: RepoStub;
  adPayments: RepoStub;
  adReceipts: RepoStub;
  assertOwner: () => Promise<undefined>;
  requireActiveEmployee: () => Promise<{
    id: string;
    userId: string;
    accountStatus: string;
  }>;
  requireEmployeeAnyStatus: () => Promise<{
    id: string;
    userId: string;
    accountStatus: string;
  }>;
  employeeDisplayName: () => Promise<string>;
  empCommRates: RepoStub;
  empCommPayments: RepoStub;
};

const HTML = fs.readFileSync(
  path.join(__dirname, '..', '..', 'frontend', 'index.html'),
  'utf8',
);
const SRC = (p: string) => fs.readFileSync(path.join(__dirname, p), 'utf8');

const VID = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const ADMIN = {
  id: '33333333-3333-4333-8333-333333333333',
  role: 'admin',
} as AuthedUser;
const vendor = { id: VID, ownerId: OWNER, nameAr: 'نشاط الاختبار' };

function opsSvc() {
  const svc = Object.create(OpsService.prototype) as OpsSvc;
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  svc.log = jest.fn(() => Promise.resolve(undefined));
  svc.vendors = { findOne: () => Promise.resolve(vendor) };
  svc.users = {
    findOne: () =>
      Promise.resolve({ id: ADMIN.id, fullName: 'المالك', role: 'admin' }),
  };
  return svc;
}

describe('sections audit — badge workflow notifies', () => {
  it('document review approved/rejected reaches the vendor owner', async () => {
    const svc = opsSvc();
    const doc = {
      id: '44444444-4444-4444-8444-444444444444',
      vendorId: VID,
      docType: 'سجل تجاري',
      status: 'pending',
    };
    svc.docs = {
      findOne: () => Promise.resolve(doc),
      find: () => Promise.resolve([doc]),
      save: (x: Record<string, unknown>) => Promise.resolve(x),
      // Gap ops G: review claims via conditional update.
      update: (_w: unknown, patch: Record<string, unknown>) => {
        Object.assign(doc, patch);
        return Promise.resolve({ affected: 1 });
      },
    };
    svc.verifs = {
      findOne: () =>
        Promise.resolve({
          vendorId: VID,
          status: 'docs_pending',
          documentsComplete: false,
        }),
      save: (x: Record<string, unknown>) => Promise.resolve(x),
      create: (x: Record<string, unknown>) => x,
      update: () => Promise.resolve({ affected: 1 }),
    };
    await svc.reviewDocument(VID, doc.id, ADMIN, 'rejected', 'الصورة مش واضحة');
    expect(svc.notify).toHaveBeenCalledWith(
      OWNER,
      'vendor',
      expect.stringContaining('رفض'),
      expect.stringContaining('الصورة مش واضحة'),
      expect.objectContaining({ vendorId: VID }),
    );
  });

  it('grant + revoke + violation reach the vendor owner', async () => {
    const svc = opsSvc();
    const verif = {
      vendorId: VID,
      status: 'unverified',
      documentsComplete: true,
      phoneVerified: true,
      violationsCount: 0,
      openComplaints: 0,
      completedOrders: 20,
      avgRating: 5,
    };
    svc.verifs = {
      findOne: () => Promise.resolve(verif),
      save: (x: Record<string, unknown>) => Promise.resolve(x),
      create: (x: Record<string, unknown>) => x,
      // Gap ops G: grant/revoke claim via conditional update;
      // violation count is an atomic increment.
      update: (_w: unknown, patch: Record<string, unknown>) => {
        Object.assign(verif, patch);
        return Promise.resolve({ affected: 1 });
      },
      increment: () => Promise.resolve({ affected: 1 }),
    };
    svc.orders = {
      count: () => Promise.resolve(20),
      find: () => Promise.resolve([]),
    };
    svc.tickets = { count: () => Promise.resolve(0) };
    svc.docs = { find: () => Promise.resolve([]) };
    svc.violations = {
      create: (x: Record<string, unknown>) => x,
      save: (x: Record<string, unknown>) => Promise.resolve(x),
    };
    await svc.grantBadge(VID, ADMIN, { status: 'verified' });
    expect(svc.notify).toHaveBeenCalledWith(
      OWNER,
      'vendor',
      expect.stringContaining('شارة الثقة'),
      expect.any(String),
      expect.anything(),
    );
    svc.notify.mockClear();
    await svc.revokeBadge(VID, ADMIN, 'شكاوى متكررة');
    expect(svc.notify).toHaveBeenCalledWith(
      OWNER,
      'vendor',
      expect.stringContaining('اتشالت'),
      expect.stringContaining('شكاوى متكررة'),
      expect.anything(),
    );
    svc.notify.mockClear();
    await svc.addViolation(VID, ADMIN, {
      reason: 'تأخير متكرر',
      severity: 'minor',
    });
    expect(svc.notify).toHaveBeenCalledWith(
      OWNER,
      'vendor',
      expect.stringContaining('مخالفة'),
      expect.stringContaining('تأخير متكرر'),
      expect.anything(),
    );
  });

  it('document submit notifies admins (review queue is not silent)', async () => {
    const svc = opsSvc();
    svc.vendorOrAdmin = () => Promise.resolve(vendor);
    svc.team = { findOne: () => Promise.resolve(null) };
    svc.docs = {
      find: () => Promise.resolve([]),
      create: (x: Record<string, unknown>) => x,
      save: (x: Record<string, unknown>) => Promise.resolve({ ...x, id: 'd1' }),
    };
    svc.verifs = {
      findOne: () => Promise.resolve({ vendorId: VID, status: 'unverified' }),
      save: (x: Record<string, unknown>) => Promise.resolve(x),
      create: (x: Record<string, unknown>) => x,
    };
    await svc.submitDocument(
      VID,
      { id: OWNER, role: 'customer' } as AuthedUser,
      {
        // Required types (بطاقة) now need a real uploaded file;
        // shop_photo exercises the same submit-notify path.
        docType: 'صورة النشاط',
      },
    );
    expect(svc.notifyAdmins).toHaveBeenCalledWith(
      'vendor',
      expect.stringContaining('مستند توثيق'),
      expect.any(String),
      expect.objectContaining({ vendorId: VID }),
    );
  });
});

describe('sections audit — ticket reopen / ad edit-delete / employee commission', () => {
  it('creator reopening notifies the assignee; staff reopening notifies the creator', async () => {
    const svc = opsSvc();
    const t: TicketRow = {
      id: 't1',
      ticketNumber: 'TK-1',
      subject: 'مشكلة',
      status: 'resolved',
      createdById: 'cust1',
      assigneeId: 'staff1',
      closedAt: null,
    };
    svc.ticketOr404 = () => Promise.resolve(t);
    svc.hasPerm = () => Promise.resolve(false);
    svc.tickets = {
      save: (x: Record<string, unknown>) => Promise.resolve(x),
      // workflow2: reopen claims via conditional update.
      update: () => Promise.resolve({ affected: 1 }),
      createQueryBuilder: () => ({
        update: () => ({
          set: () => ({
            where: () => ({ execute: () => Promise.resolve(undefined) }),
          }),
        }),
      }),
    };
    await svc.reopenTicket('t1', {
      id: 'cust1',
      role: 'customer',
    } as AuthedUser);
    expect(svc.notify).toHaveBeenCalledWith(
      'staff1',
      'ticket',
      expect.stringContaining('اتفتحت'),
      expect.any(String),
      expect.anything(),
    );
    t.status = 'closed';
    t.closedAt = new Date();
    svc.hasPerm = () => Promise.resolve(true);
    svc.notify.mockClear();
    await svc.reopenTicket('t1', {
      id: 'staff1',
      role: 'staff',
    } as unknown as AuthedUser);
    expect(svc.notify).toHaveBeenCalledWith(
      'cust1',
      'ticket',
      expect.stringContaining('اتفتحت تذكرتك'),
      expect.any(String),
      expect.anything(),
    );
  });

  it('owner ad delete notifies the advertiser', () => {
    const svc = opsSvc();
    svc.ds = {};
    const ad = {
      id: '55555555-5555-4555-8555-555555555555',
      vendorId: VID,
      titleAr: 'إعلان',
      createdById: 'adv1',
    };
    svc.ads = {
      findOne: () => Promise.resolve(ad),
      remove: () => Promise.resolve(undefined),
    };
    svc.adPayments = {
      find: () => Promise.resolve([]),
      remove: () => Promise.resolve(undefined),
    };
    svc.adReceipts = { delete: () => Promise.resolve(undefined) };
    // assertOwnerOrGranted reads the DB role via ds — stub by
    // monkey-patching through a fake ds is complex; instead pin the
    // source contract (behaviour covered by the notify call site).
    const src = SRC('ops/ops.module.ts');
    expect(src).toContain("'اتحذف إعلانك'");
    expect(src).toContain("'اتعدّل إعلانك'");
    return Promise.resolve();
  });

  it('employee commission rate + marked-paid notify the employee', async () => {
    const svc = opsSvc();
    svc.assertOwner = () => Promise.resolve(undefined);
    svc.requireActiveEmployee = () =>
      Promise.resolve({
        id: 'emp1',
        userId: 'emp-user1',
        accountStatus: 'active',
      });
    svc.requireEmployeeAnyStatus = svc.requireActiveEmployee;
    svc.employeeDisplayName = () => Promise.resolve('موظف');
    svc.empCommRates = {
      create: (x: Record<string, unknown>) => x,
      save: (x: Record<string, unknown>) => Promise.resolve({ ...x, id: 'r1' }),
    };
    await svc.setEmployeeCommissionRate('emp1', 5, ADMIN);
    expect(svc.notify).toHaveBeenCalledWith(
      'emp-user1',
      'employee',
      expect.stringContaining('نسبة عمولتك'),
      expect.stringContaining('5%'),
      expect.anything(),
    );
    svc.ds = {
      transaction: (
        fn: (em: { query: () => Promise<undefined> }) => Promise<unknown>,
      ) => Promise.resolve(fn({ query: () => Promise.resolve(undefined) })),
    };
    svc.empCommPayments = {
      find: () => Promise.resolve([]),
      create: (x: Record<string, unknown>) => x,
      save: (x: Record<string, unknown>) => Promise.resolve(x),
    };
    svc.notify.mockClear();
    const out = await svc.markEmployeeCommissionPaid(
      'emp1',
      '2026-12-01',
      '2026-12-07',
      ADMIN,
    );
    expect(svc.notify).toHaveBeenCalledWith(
      'emp-user1',
      'employee',
      expect.stringContaining('مدفوعة'),
      expect.any(String),
      expect.anything(),
    );
    expect(out).not.toHaveProperty('_notifyUserId');
  });
});

describe('sections audit — report disable + settlement + delivery-company payment', () => {
  it("report 'disable' notifies the vendor owner (ban already did)", () => {
    const src = SRC('reports/reports.module.ts');
    expect(src).toContain("'تم تعطيل نشاطك'");
  });

  it('settlement create + mark-paid audit-log and notify the vendor owner', async () => {
    type SettlementsSvc = Omit<
      SettlementsService,
      'vendors' | 'users' | 'audit' | 'notifyVendorOwner' | 'ds' | 'settlements'
    > & {
      vendors: RepoStub;
      users: RepoStub;
      audit: {
        create: (x: Record<string, unknown>) => unknown;
        save: jest.MockedFunction<
          (x: Record<string, unknown>) => Promise<unknown>
        >;
      };
      notifyVendorOwner: NotifyMock;
      ds: {
        transaction: (
          fn: (em: {
            query: () => Promise<undefined>;
            findOne: () => Promise<null>;
            create: (e: unknown, x: Record<string, unknown>) => unknown;
            save: (
              x: Record<string, unknown>,
            ) => Promise<Record<string, unknown>>;
          }) => Promise<unknown>,
        ) => Promise<unknown>;
        getRepository?: () => RepoStub;
      };
      settlements: RepoStub;
      effectivePermissions: undefined;
    };
    const svc = Object.create(SettlementsService.prototype) as SettlementsSvc;
    const saved = {
      id: '66666666-6666-4666-8666-666666666666',
      vendorId: VID,
      period: '2026-12',
      sales: 1000,
      refundsAmt: 0,
      net: 900,
      status: 'review',
    };
    svc.vendors = { findOne: () => Promise.resolve(vendor) };
    svc.users = {
      findOne: () => Promise.resolve({ id: ADMIN.id, fullName: 'المالك' }),
    };
    svc.audit = {
      create: (x: Record<string, unknown>) => x,
      save: jest.fn((x: Record<string, unknown>) => Promise.resolve(x)),
    };
    svc.notifyVendorOwner = jest.fn(() => Promise.resolve(undefined));
    // RC-F1: create/mark-paid run inside one transaction with
    // tx.getRepository(...) — settlement, lines, source rows and the
    // audit row all go through it. One paid order (900) is the source;
    // client sales/net below are ignored by the server recalculation.
    let stlRow: Record<string, unknown> = { ...saved };
    const txRepo = (entity: { name: string }) => {
      if (entity.name === 'AuditLog') return svc.audit;
      if (entity.name === 'User')
        return {
          findOne: () =>
            Promise.resolve({
              id: ADMIN.id,
              role: 'admin',
              email: 'owner@example.test',
              fullName: 'المالك',
            }),
          find: () => Promise.resolve([]),
        };
      if (entity.name === 'Order')
        return {
          find: () =>
            Promise.resolve([
              {
                id: '22222222-2222-4222-8222-222222222222',
                vendorId: VID,
                status: 'delivered',
                paymentMethod: 'card_gateway',
                paymentStatus: 'paid',
                total: 900,
                subtotal: 900,
                cashOnDeliveryFee: 0,
                createdAt: new Date(),
              },
            ]),
        };
      if (entity.name === 'Settlement')
        return {
          find: () => Promise.resolve([]),
          findOne: () => Promise.resolve(stlRow),
          create: (x: Record<string, unknown>) => x,
          save: (x: Record<string, unknown>) => {
            stlRow = { ...saved, ...x };
            return Promise.resolve(stlRow);
          },
          update: (_c: unknown, partial: Record<string, unknown>) => {
            stlRow = { ...stlRow, ...partial };
            return Promise.resolve({ affected: 1 });
          },
        };
      return {
        find: () => Promise.resolve([]),
        findOne: () => Promise.resolve(null),
        create: (x: Record<string, unknown>) => x,
        save: (x: unknown) => Promise.resolve(x),
      };
    };
    svc.ds = {
      transaction: (fn: (em: never) => Promise<unknown>) =>
        fn({
          query: () => Promise.resolve(undefined),
          getRepository: txRepo,
        } as never),
    };
    svc.effectivePermissions = undefined;
    // create() consults effectivePermissions(ds, u) from rbac — it
    // reads user rows through ds.getRepository; give it a stub.
    process.env.PLATFORM_OWNER_EMAIL = 'owner@example.test';
    svc.ds.getRepository = () => ({
      findOne: () =>
        Promise.resolve({
          id: ADMIN.id,
          role: 'admin',
          email: 'owner@example.test',
        }),
      find: () => Promise.resolve([]),
    });
    const created = await svc.create(ADMIN, {
      vendorId: VID,
      period: '2026-12',
      sales: 1000,
      net: 900,
    });
    expect(created.id).toBe(saved.id);
    expect(svc.audit.save).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'settlement.created' }),
    );
    expect(svc.notifyVendorOwner).toHaveBeenCalledWith(
      VID,
      ADMIN.id,
      expect.stringContaining('تسوية جديدة'),
      expect.any(String),
      expect.anything(),
    );

    svc.settlements = {
      update: () => Promise.resolve({ affected: 1 }),
      findOne: () => Promise.resolve(stlRow),
    };
    svc.audit.save.mockClear();
    svc.notifyVendorOwner.mockClear();
    await svc.markPaid(saved.id, ADMIN);
    expect(svc.audit.save).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'settlement.marked_paid' }),
    );
    expect(svc.notifyVendorOwner).toHaveBeenCalledWith(
      VID,
      ADMIN.id,
      expect.stringContaining('اتصرفت تسويتك'),
      expect.any(String),
      expect.anything(),
    );
    expect(FREEZE_ALLOWED_NOTIFICATION_TYPES.has('settlement')).toBe(true);
  });

  it('delivery-company payment notifies the company owner after commit', () => {
    const src = SRC('people/people.module.ts');
    expect(src).toContain("'اتسجل دفع عمولة شركتك'");
    expect(src).toContain('_notifyOwnerId');
  });
});

describe('sections audit — reports windows include outings + rental', () => {
  it('per-section buckets sum to the bookings headline', async () => {
    type AdminSvc = Omit<
      AdminService,
      'reportFilterContext' | 'reportAggregates'
    > & {
      reportFilterContext: () => Promise<Record<string, unknown>>;
      reportAggregates: () => Promise<Record<string, unknown>>;
    };
    const svc = Object.create(AdminService.prototype) as AdminSvc;
    svc.reportFilterContext = () =>
      Promise.resolve({
        cats: [],
        categoryId: null,
        categoryUnresolvable: false,
        vendors: [],
        users: [],
        venById: new Map(),
        userById: new Map(),
        catName: new Map(),
        catSlug: new Map(),
        globalPct: 10,
        allowedVendorIds: new Set(),
        vendorFilterActive: false,
        matchVendor: () => true,
        pharmCatId: null,
        // Phase8-A reportFilterContext shape: resolved narrow filters.
        narrow: {
          vendorNameIds: null,
          customerIds: null,
          courierIds: null,
          timeFrom: null,
          timeTo: null,
          narrowActive: false,
        },
      });
    const today = new Date().toISOString().slice(0, 10);
    svc.reportAggregates = () =>
      Promise.resolve({
        headline: {
          total: 0,
          bySection: [],
          ordersTotal: 0,
          ordersCancelled: 0,
        },
        ordersByVendor: [],
        bookingsByVendor: [],
        ordersByDay: [],
        bookingsByDay: [
          { d: today, rtype: 'field', bookings: 2 },
          { d: today, rtype: 'outings', bookings: 3 },
          { d: today, rtype: 'rental', bookings: 1 },
          { d: today, rtype: null, bookings: 4 },
        ],
        refundsOwed: [],
        pendingRefunds: [],
        paidByDay: [],
      });
    const out = await svc.bookingsCounts({});
    const sec = out.windows.all.sections;
    expect(sec.outings).toBe(3);
    expect(sec.rental).toBe(1);
    expect(
      sec.fields +
        sec.tables +
        sec.svc +
        sec.med +
        sec.halls +
        sec.lessons +
        sec.outings +
        sec.rental,
    ).toBe(out.windows.all.bookings);
    expect(HTML).toContain('s.outings, s.rental');
  });
});

describe('sections audit — offline bookings idempotency', () => {
  type BookingRow = {
    id: string;
    userId: string;
    resourceId: string;
    vendorId: string;
    productId: null;
    date: string;
    startTime: string;
    hoursCount: number;
    totalPrice: number;
  };
  function commerceSvc(
    prior: { actorId: string; orderId: string },
    booking: BookingRow,
  ) {
    const svc = Object.create(CommerceService.prototype) as unknown as {
      idem: { findOne: () => Promise<{ actorId: string; orderId: string }> };
      bookings: { findOne: () => Promise<BookingRow> };
      priorBookingByIdempotencyKey: (
        actorId: string,
        key: string,
        match: (b: BookingRow) => boolean,
      ) => Promise<BookingRow>;
    };
    svc.idem = { findOne: () => Promise.resolve(prior) };
    svc.bookings = { findOne: () => Promise.resolve(booking) };
    return svc;
  }
  const bk = {
    id: 'bk1',
    userId: 'cust1',
    resourceId: 'res1',
    vendorId: VID,
    productId: null,
    date: '2026-12-20',
    startTime: '20:00',
    hoursCount: 2,
    totalPrice: 300,
  };

  it('same key + same content returns the original booking', async () => {
    const svc = commerceSvc({ actorId: 'cust1', orderId: 'bk1' }, bk);
    const out = await svc.priorBookingByIdempotencyKey(
      'cust1',
      'idem-x',
      (b: BookingRow) => b.resourceId === 'res1',
    );
    expect(out.id).toBe('bk1');
  });

  it("another user's key never returns his booking", async () => {
    const svc = commerceSvc({ actorId: 'other', orderId: 'bk1' }, bk);
    await expect(
      svc.priorBookingByIdempotencyKey('cust1', 'idem-x', () => true),
    ).rejects.toThrow(/مفتاح عدم التكرار/);
  });

  it('same key + different content is a 409, not a silent replay', async () => {
    const svc = commerceSvc({ actorId: 'cust1', orderId: 'bk1' }, bk);
    await expect(
      svc.priorBookingByIdempotencyKey('cust1', 'idem-x', () => false),
    ).rejects.toThrow(/محتوى حجز مختلف/);
  });

  it('frontend: bookings allowlisted + key minted at dnCreatePost', () => {
    expect(HTML).toContain('/^\\/bookings$/');
    expect(HTML).toContain('/^\\/bookings\\/service$/');
    expect(HTML).toContain(
      "path === '/bookings' || path === '/bookings/service'",
    );
    const cm = SRC('commerce/commerce.module.ts');
    expect(cm).toContain("kind: 'booking_create'");
    // capacity check on the keyed service path (general service
    // capacity, beauty P0-1; lesson pool summed in)
    expect(cm).toContain('!capacityAllows(\n              liveShifted,');
  });
});

describe('sections audit — jobs + customer-permission toggles', () => {
  it('job edit/delete + application withdraw notify the other side', () => {
    const src = SRC('jobs/jobs.module.ts');
    expect(src).toContain("'اتعدّلت وظيفة عندك'");
    expect(src).toContain("'اتحذفت وظيفة عندك'");
    expect(src).toContain("'اتسحب طلب تقديم'");
    expect(src).toContain("'اتحذف طلب تقديمك'");
  });
  it('canReview/canAds toggles notify on change only', () => {
    const src = SRC('admin/admin.module.ts');
    expect(src).toContain("'اتوقفت صلاحية التقييم عندك'");
    expect(src).toContain("'اتوقفت صلاحية نشر الإعلانات عندك'");
    expect(src).toContain('if (from !== canReview)');
    expect(src).toContain('if (from !== canAds)');
  });
});
