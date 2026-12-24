// Gap-ops B (2026-12-17) — confirmed inventory gaps, each executed
// against the real service methods with mocked repositories:
// 1. awaiting booking + pending receipt >24h freed its slot
//    (isStaleAwaitingBooking ignored receiptStatus), then receipt
//    confirmation double-booked / confirmed a past appointment.
// 2. confirmCashBooking accepted awaiting/no_show/completed and
//    full-entity-saved over terminal rows.
// 3. broadcast service request: acceptance pinned no vendorId, so
//    another vendor could finish it; past creation dates accepted;
//    quotes stayed open after acceptance.
// 4. expireStaleAwaitingBookings: one row's notify failure silenced
//    every remaining expiry notice.
// 5. sweepStaleOrders full-entity-saved a stale row over a
//    confirm/cancel that landed during the notifications.
import {
  isStaleAwaitingBooking,
  capacityAllows,
  hallPeriodClash,
} from './booking-capacity';
import { CommerceService } from './commerce/commerce.module';
import { ServiceRequestsService } from './service-requests/service-requests.module';
type Row = {
  id?: string;
  status?: string;
  paymentStatus?: string;
  vendorId?: string | null;
  date?: string;
  expired?: number;
  errors?: number;
  reminded?: number;
  skipped?: number;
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
  take?(...args: unknown[]): Qb;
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
  bookings: Repo;
  resources: Repo;
  vendors: Repo;
  receipts: Repo;
  audit: Repo;
  orders: Repo;
  requests: Repo;
  quotes: Repo;
  users: Repo;
  products: Repo;
  ds: Ds;
  notify: MockFn<void>;
  notifyAdmins: MockFn<void>;
  notifyReceiptDecisionDual: MockFn<void>;
  notifyVendorTeamWithPerm: MockFn<void>;
  vendorIdForBooking: (...args: never[]) => Promise<string | null>;
  receiptActorKind: () => Promise<string>;
  assertTeamResourceScope: () => Promise<void>;
  presentBookingLoaded: (x: Row) => Row;
  present: (x: Row) => Row;
  vendorTitleOf: () => Promise<string>;
  customerNameOf: () => Promise<string>;
  auditActorName: () => Promise<string>;
  merchantNameOf: () => Promise<string | null>;
  staleOrderStaffUserIds: () => Promise<string[]>;
  myServiceVendors: MockFn<Row[]>;
  vendorServiceTypes: jest.Mock<string[], unknown[]>;
  confirmBookingReceipt(...args: unknown[]): Promise<Row>;
  confirmBookingPayment(...args: unknown[]): Promise<Row>;
  confirmCashBooking(...args: unknown[]): Promise<Row>;
  create(...args: unknown[]): Promise<Row>;
  update(...args: unknown[]): Promise<Row>;
  submitQuote(...args: unknown[]): Promise<Row>;
  expireStaleAwaitingBookings(...args: unknown[]): Promise<Row>;
  sweepStaleOrders(...args: unknown[]): Promise<Row>;
};

const BID = '11111111-1111-4111-8111-111111111111';
const RID = '22222222-2222-4222-8222-222222222222';
const VID = '33333333-3333-4333-8333-333333333333';
const VID2 = '44444444-4444-4444-8444-444444444444';
const CUST = '55555555-5555-4555-8555-555555555555';
const VOWNER = '66666666-6666-4666-8666-666666666666';
const dayPlus = (n: number) =>
  new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

describe('1) pending receipt holds the slot past 24h', () => {
  const old = new Date(Date.now() - 25 * 3600 * 1000);
  it('isStaleAwaitingBooking: pending receipt / receipt_submitted never stale', () => {
    expect(
      isStaleAwaitingBooking({
        status: 'awaiting_payment_confirmation',
        createdAt: old,
        receiptStatus: 'pending',
      }),
    ).toBe(false);
    expect(
      isStaleAwaitingBooking({
        status: 'awaiting_payment_confirmation',
        createdAt: old,
        paymentStatus: 'receipt_submitted',
      }),
    ).toBe(false);
    expect(
      isStaleAwaitingBooking({
        status: 'awaiting_payment_confirmation',
        createdAt: old,
        receiptStatus: null,
        paymentStatus: 'awaiting_payment_confirmation',
      }),
    ).toBe(true);
    expect(
      isStaleAwaitingBooking({
        status: 'awaiting_payment_confirmation',
        createdAt: old,
        receiptStatus: 'rejected',
      }),
    ).toBe(true);
  });
  it('capacity + hall period stay blocked by a pending-receipt hold', () => {
    const live = [
      {
        startTime: '17:00',
        hoursCount: 1,
        status: 'awaiting_payment_confirmation',
        createdAt: old,
        receiptStatus: 'pending',
      },
    ];
    expect(capacityAllows(live, 17 * 60, 18 * 60, 1, 1)).toBe(false);
    expect(
      hallPeriodClash(
        [
          {
            id: 'a',
            startTime: '10:00',
            status: 'awaiting_payment_confirmation',
            createdAt: old,
            receiptStatus: 'pending',
          },
        ],
        '12:00',
        18,
      ),
    ).toBe(true);
  });
});

function commerceSvc(booking: Row, liveRows: Row[] = []) {
  const svc = Object.create(CommerceService.prototype) as Svc;
  svc.bookings = {
    findOne: () => Promise.resolve(booking),
    find: () => Promise.resolve(liveRows),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.resources = {
    findOne: () => Promise.resolve({ id: RID, type: 'field', vendorId: VID }),
  };
  svc.vendors = {
    findOne: () =>
      Promise.resolve({ id: VID, ownerId: VOWNER, nameAr: 'ملعب' }),
  };
  svc.receipts = { update: jest.fn(() => Promise.resolve({ affected: 1 })) };
  // Bookings-extra P2-3: receipt confirmation now claims under the
  // advisory slot lock inside a transaction — mock ds accordingly.
  const bookingSnapshot = { ...booking };
  svc.ds = {
    transaction: (fn: TxFn) =>
      fn({
        query: () => Promise.resolve([]),
        findOne: () => Promise.resolve({ ...bookingSnapshot }),
        update: (_e: EntityArg, where: Row, patch: Row) =>
          (svc.bookings.update as MockFn<{ affected: number }>)(where, patch),
        getRepository: (e?: EntityArg) =>
          e?.name === 'BookableResource' ? svc.resources : svc.bookings,
      }),
  };
  svc.audit = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.vendorIdForBooking = () => Promise.resolve(VID);
  svc.receiptActorKind = () => Promise.resolve('vendor');
  svc.assertTeamResourceScope = () => Promise.resolve(undefined);
  svc.presentBookingLoaded = (x: Row) => x;
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  svc.notifyReceiptDecisionDual = jest.fn(() => Promise.resolve(undefined));
  svc.vendorTitleOf = () => Promise.resolve('صاحب النشاط');
  svc.customerNameOf = () => Promise.resolve('عميل');
  svc.auditActorName = () => Promise.resolve('تاجر');
  return svc;
}
const awaitingReceipt = (over: Row = {}): Row => ({
  id: BID,
  bookingNumber: 'BK-1',
  userId: CUST,
  resourceId: RID,
  vendorId: VID,
  date: dayPlus(2),
  startTime: '17:00',
  endTime: '18:00',
  hoursCount: 1,
  status: 'awaiting_payment_confirmation',
  paymentStatus: 'receipt_submitted',
  receiptStatus: 'pending',
  receiptAmount: 100,
  totalPrice: 100,
  paidAmount: 0,
  paidOnlineAmount: 0,
  depositPaid: 0,
  paymentMode: 'online_full',
  createdAt: new Date(Date.now() - 25 * 3600 * 1000),
  ...over,
});

describe('1) confirmBookingReceipt rechecks slot + past', () => {
  it('409 when another confirmed booking took the slot; receipt untouched', async () => {
    const svc = commerceSvc(awaitingReceipt(), [
      {
        id: 'other',
        startTime: '17:00',
        endTime: '18:00',
        hoursCount: 1,
        status: 'confirmed',
      },
    ]);
    await expect(
      svc.confirmBookingReceipt(BID, { id: VOWNER, role: 'vendor' }),
    ).rejects.toThrow(/اتحجزت خلاص/);
    expect(svc.bookings.update).not.toHaveBeenCalled();
    expect(svc.receipts.update).not.toHaveBeenCalled();
  });
  it('409 when the appointment already passed', async () => {
    const svc = commerceSvc(awaitingReceipt({ date: dayPlus(-1) }));
    await expect(
      svc.confirmBookingReceipt(BID, { id: VOWNER, role: 'vendor' }),
    ).rejects.toThrow(/فات خلاص/);
    expect(svc.bookings.update).not.toHaveBeenCalled();
  });
  it('alias confirmBookingPayment rechecks too', async () => {
    const svc = commerceSvc(awaitingReceipt(), [
      {
        id: 'other',
        startTime: '17:30',
        endTime: '18:30',
        hoursCount: 1,
        status: 'confirmed',
      },
    ]);
    await expect(
      svc.confirmBookingPayment(BID, { id: VOWNER, role: 'vendor' }),
    ).rejects.toThrow(/اتحجزت خلاص/);
    expect(svc.bookings.update).not.toHaveBeenCalled();
  });
  it('doctor emergency-regrouped booking confirms despite over-capacity hour', async () => {
    const svc = commerceSvc(
      awaitingReceipt({
        emergencyRecovery: { status: 'resolved', choice: 'doctor_regroup' },
      }),
      [
        {
          id: 'other',
          startTime: '17:00',
          endTime: '18:00',
          hoursCount: 1,
          status: 'confirmed',
        },
      ],
    );
    const out = await svc.confirmBookingReceipt(BID, {
      id: VOWNER,
      role: 'vendor',
    });
    expect(out.status).toBe('confirmed');
  });
  it('free future slot still confirms (claim carries the status guard)', async () => {
    const svc = commerceSvc(awaitingReceipt());
    const out = await svc.confirmBookingReceipt(BID, {
      id: VOWNER,
      role: 'vendor',
    });
    expect(out.status).toBe('confirmed');
    expect(svc.bookings.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: BID, receiptStatus: 'pending' }),
      expect.objectContaining({ status: 'confirmed', paymentStatus: 'paid' }),
    );
  });
});

describe('2) confirmCashBooking: confirmed-only, CAS claim', () => {
  const cash = (status: string): Row => ({
    id: BID,
    bookingNumber: 'BK-2',
    userId: CUST,
    resourceId: RID,
    vendorId: VID,
    date: dayPlus(1),
    startTime: '17:00',
    status,
    paymentStatus: 'pending_cod',
    receiptStatus: null,
    totalPrice: 200,
    paidAmount: 0,
    paidCashAmount: 0,
    paymentMode: 'cash_full',
  });
  it.each(['awaiting_payment_confirmation', 'no_show', 'completed'])(
    'rejects %s without writing',
    async (status) => {
      const svc = commerceSvc(cash(status));
      await expect(
        svc.confirmCashBooking(BID, { id: VOWNER, role: 'vendor' }),
      ).rejects.toThrow(/لحجز مؤكد بس/);
      expect(svc.bookings.update).not.toHaveBeenCalled();
      expect(svc.bookings.save).not.toHaveBeenCalled();
    },
  );
  it('confirmed cash booking confirms via conditional claim, never save', async () => {
    const svc = commerceSvc(cash('confirmed'));
    const out = await svc.confirmCashBooking(BID, {
      id: VOWNER,
      role: 'vendor',
    });
    expect(out.paymentStatus).toBe('paid');
    expect(svc.bookings.update).toHaveBeenCalledWith(
      { id: BID, status: 'confirmed', paymentStatus: 'pending_cod' },
      expect.objectContaining({ paymentStatus: 'paid', paidCashAmount: 200 }),
    );
    expect(svc.bookings.save).not.toHaveBeenCalled();
  });
  it('losing the claim (cancel/complete landed meanwhile) is a 409', async () => {
    const svc = commerceSvc(cash('confirmed'));
    svc.bookings.update = jest.fn(() => Promise.resolve({ affected: 0 }));
    await expect(
      svc.confirmCashBooking(BID, { id: VOWNER, role: 'vendor' }),
    ).rejects.toThrow();
    expect(svc.notify).not.toHaveBeenCalled();
  });
});

function svcReqSvc(
  row: Row,
  mine: Row[] = [{ id: VID, ownerId: VOWNER, nameAr: 'سباكة النور' }],
) {
  const svc = Object.create(ServiceRequestsService.prototype) as Svc;
  svc.requests = {
    findOne: () => Promise.resolve(row),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
    save: jest.fn((x: Row) => Promise.resolve(x)),
    create: (x: Row) => x,
  };
  svc.quotes = { update: jest.fn(() => Promise.resolve({ affected: 1 })) };
  svc.users = {
    findOne: () =>
      Promise.resolve({ id: VOWNER, role: 'vendor', fullName: 'تاجر' }),
  };
  svc.vendors = {
    findOne: () =>
      Promise.resolve({ id: VID, ownerId: VOWNER, nameAr: 'سباكة النور' }),
  };
  svc.products = {
    find: () => Promise.resolve([]),
    findOne: () => Promise.resolve(null),
  };
  svc.myServiceVendors = jest.fn(() => Promise.resolve(mine));
  svc.vendorServiceTypes = jest.fn(() => ['سباكة']);
  svc.present = (x: Row) => x;
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  return svc;
}
const srRow = (over: Row = {}): Row => ({
  id: RID,
  requestNumber: 'SR-1',
  userId: CUST,
  type: 'سباكة',
  area: 'ديرب نجم',
  date: dayPlus(2),
  timeHour: 10,
  status: 'open',
  vendorId: null,
  ...over,
});

describe('3) broadcast service request pinning + quotes + past date', () => {
  it('acceptance pins the activity and withdraws open quotes', async () => {
    const svc = svcReqSvc(srRow());
    const out = await svc.update({ id: VOWNER, role: 'vendor' }, RID, {
      status: 'accepted',
    });
    expect(out.vendorId).toBe(VID);
    expect(svc.requests.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: RID, status: 'open' }),
      expect.objectContaining({ status: 'accepted', vendorId: VID }),
    );
    expect(svc.quotes.update).toHaveBeenCalledWith(
      { requestId: RID, status: 'open' },
      { status: 'withdrawn' },
    );
  });
  it('another vendor cannot finish a pinned request', async () => {
    const svc = svcReqSvc(srRow({ status: 'accepted', vendorId: VID }), [
      { id: VID2, ownerId: 'other-owner', nameAr: 'سباكة تانية' },
    ]);
    await expect(
      svc.update({ id: 'other-owner', role: 'vendor' }, RID, {
        status: 'done',
      }),
    ).rejects.toThrow(/موجّه لنشاط تاني/);
    expect(svc.requests.update).not.toHaveBeenCalled();
  });
  it('multi-activity owner must name the activity; naming it pins that one', async () => {
    const mine = [
      { id: VID, ownerId: VOWNER, nameAr: 'أ' },
      { id: VID2, ownerId: VOWNER, nameAr: 'ب' },
    ];
    const svc = svcReqSvc(srRow(), mine);
    await expect(
      svc.update({ id: VOWNER, role: 'vendor' }, RID, { status: 'accepted' }),
    ).rejects.toThrow(/حدد النشاط/);
    const svc2 = svcReqSvc(srRow(), mine);
    const out = await svc2.update({ id: VOWNER, role: 'vendor' }, RID, {
      status: 'assigned',
      vendorId: VID2,
    });
    expect(out.vendorId).toBe(VID2);
  });
  it('no quote on an accepted+pinned request', async () => {
    const svc = svcReqSvc(srRow({ status: 'accepted', vendorId: VID }));
    await expect(
      svc.submitQuote({ id: VOWNER, role: 'vendor' }, RID, {
        productId: '77777777-7777-4777-8777-777777777777',
        price: 100,
      }),
    ).rejects.toThrow(/عرض سعر/);
  });
  it('customer cancel withdraws open quotes', async () => {
    const svc = svcReqSvc(srRow());
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: CUST, role: 'customer', fullName: 'عميل' }),
    };
    await svc.update({ id: CUST, role: 'customer' }, RID, {
      status: 'cancelled',
    });
    expect(svc.quotes.update).toHaveBeenCalledWith(
      { requestId: RID, status: 'open' },
      { status: 'withdrawn' },
    );
  });
  it('past creation date is rejected before any write', async () => {
    const svc = svcReqSvc(srRow());
    await expect(
      svc.create(
        { id: CUST, role: 'customer' },
        {
          type: 'سباكة',
          area: 'ديرب نجم',
          date: '2020-01-01',
          timeHour: 10,
        },
      ),
    ).rejects.toThrow(/فات/);
    expect(svc.requests.save).not.toHaveBeenCalled();
  });
});

describe('4) expireStaleAwaitingBookings per-row isolation', () => {
  it('one row failing does not silence the rest', async () => {
    const svc = Object.create(CommerceService.prototype) as Svc;
    const rows = [
      { id: 'b1', bookingNumber: 'BK-A', userId: 'u1', vendorId: null },
      { id: 'b2', bookingNumber: 'BK-B', userId: 'u2', vendorId: null },
    ];
    svc.ds = {
      query: (sql: string) =>
        Promise.resolve(sql.startsWith('SELECT') ? [] : [rows, 2]),
    };
    let auditCalls = 0;
    svc.audit = {
      create: (x: Row) => x,
      save: jest.fn((): Promise<Row> => {
        auditCalls++;
        if (auditCalls === 1) return Promise.reject(new Error('audit down'));
        return Promise.resolve({});
      }),
    };
    svc.notify = jest.fn(() => Promise.resolve(undefined));
    svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
    svc.notifyVendorTeamWithPerm = jest.fn(() => Promise.resolve(undefined));
    svc.merchantNameOf = () => Promise.resolve(null);
    svc.vendors = { findOne: () => Promise.resolve(null) };
    const out = await svc.expireStaleAwaitingBookings();
    expect(out.expired).toBe(2);
    expect(out.errors).toBe(1);
    expect(svc.notify).toHaveBeenCalledWith(
      'u2',
      'booking',
      expect.stringContaining('انتهت مهلة'),
      expect.any(String),
      expect.anything(),
    );
  });
});

describe('5) sweepStaleOrders CAS stamp', () => {
  function sweepSvc(stampAffected: number) {
    const svc = Object.create(CommerceService.prototype) as Svc;
    const order = {
      id: 'o1',
      orderNumber: 'ORD-1',
      userId: CUST,
      vendorId: VID,
      total: 100,
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'awaiting_payment_confirmation',
      receiptStatus: null,
      createdAt: new Date(Date.now() - 48 * 3600 * 1000),
      staleRemindedAt: null,
      staleReminderCount: 0,
    };
    const candidatesQb: Qb = {
      where: () => candidatesQb,
      andWhere: () => candidatesQb,
      orderBy: () => candidatesQb,
      take: () => candidatesQb,
      getMany: () => Promise.resolve([order]),
    };
    const stampQb: Qb = {
      update: () => stampQb,
      set: () => stampQb,
      where: () => stampQb,
      andWhere: () => stampQb,
      execute: () => Promise.resolve({ affected: stampAffected }),
    };
    let qbCalls = 0;
    svc.orders = {
      // Orders-extra P2-11: Rx pricing-history lookup.
      manager: { query: () => Promise.resolve([]) },
      createQueryBuilder: () => (++qbCalls === 1 ? candidatesQb : stampQb),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    svc.staleOrderStaffUserIds = () => Promise.resolve([]);
    svc.merchantNameOf = () => Promise.resolve('نشاط');
    svc.customerNameOf = () => Promise.resolve('عميل');
    svc.notify = jest.fn(() => Promise.resolve(undefined));
    svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
    svc.vendors = { findOne: () => Promise.resolve(null) };
    svc.audit = {
      create: (x: Row) => x,
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    return svc;
  }
  it('resolved during notifications: no overwrite, no audit, counted skipped', async () => {
    const svc = sweepSvc(0);
    const out = await svc.sweepStaleOrders(new Date());
    expect(out.reminded).toBe(0);
    expect(out.skipped).toBe(1);
    expect(svc.orders.save).not.toHaveBeenCalled();
    expect(svc.audit.save).not.toHaveBeenCalled();
  });
  it('still stale: stamp lands, reminded + audited, never save', async () => {
    const svc = sweepSvc(1);
    const out = await svc.sweepStaleOrders(new Date());
    expect(out.reminded).toBe(1);
    expect(svc.orders.save).not.toHaveBeenCalled();
    expect(svc.audit.save).toHaveBeenCalled();
  });
});
