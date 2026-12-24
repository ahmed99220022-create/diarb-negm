// Gap-ops E (2026-12-17) — deferred inventory gaps, executed against
// the real service methods with mocked repositories:
// 1. extra emergency slot taken by two patients; waitlist priority
//    not reserved in capacity + no escalation after offer expiry.
// 2. emergency choice unconditional writes + partial failure
//    (cancel_refund marked resolved before the cancel ran);
//    reschedule/regroup preview computed outside the transaction
//    and applied over a row that changed meanwhile.
// 3. duplicate receipt dispute while under review; silent upheld
//    resolution with no financial effect.
// 4. direct booking refund with no resolvable activity swallows
//    the money (refunded/cancelled, no wallet credit).
// 5. confirmed booking past its appointment stays confirmed
//    forever — no completion/no-show sweep, no reminder.
import { CommerceService } from './commerce/commerce.module';

type Recovery = {
  status?: string;
  waitlistOffer?: { startTime?: string; [key: string]: unknown } | null;
  [key: string]: unknown;
};
type Row = {
  id?: string;
  status?: string;
  paymentStatus?: string;
  vendorId?: string | null;
  date?: string;
  emergencyRecovery?: Recovery | null;
  expired?: number;
  reoffered?: number;
  autoCompleted?: number;
  reminded?: number;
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
  tickets: Repo;
  users: Repo;
  ds: Ds;
  notify: MockFn<void>;
  notifyAdmins: MockFn<void>;
  notifyVendorTeamWithPerm: MockFn<void>;
  notifyOwnerAndTeam: MockFn<void>;
  presentBookingLoaded: (x: Row) => Row;
  vendorIdForBooking: (...args: never[]) => Promise<string | null>;
  receiptActorKind: () => Promise<string>;
  assertTeamResourceScope: () => Promise<void>;
  merchantNameOf: () => Promise<string | null>;
  teamMemberHasPermForResource: () => Promise<boolean>;
  assertPlatformDelegate: () => Promise<boolean>;
  assertDelegateNotParty: () => Promise<void>;
  cancelBooking: MockFn<unknown>;
  chooseEmergencyRecovery(...args: unknown[]): Promise<Row>;
  recoverySlotFree(...args: unknown[]): Promise<boolean>;
  escalateExpiredWaitlistOffers(...args: unknown[]): Promise<Row>;
  applyRescheduleInTx(...args: unknown[]): Promise<Row>;
  regroupEmergencyPatients(...args: unknown[]): Promise<Row>;
  openReceiptDispute(...args: unknown[]): Promise<Row>;
  resolveReceiptDispute(...args: unknown[]): Promise<Row>;
  refundBooking(...args: unknown[]): Promise<Row>;
  sweepPastConfirmedBookings(...args: unknown[]): Promise<Row>;
  markBookingNoShow(...args: unknown[]): Promise<Row>;
};

const BID = '11111111-1111-4111-8111-111111111111';
const BID2 = '12121212-1212-4212-8212-121212121212';
const RID = '22222222-2222-4222-8222-222222222222';
const VID = '33333333-3333-4333-8333-333333333333';
const CUST = '55555555-5555-4555-8555-555555555555';
const CUST2 = '56565656-5656-4656-8656-565656565656';
const VOWNER = '66666666-6666-4666-8666-666666666666';
const dayPlus = (n: number) =>
  new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

function recoveryState(over: Row = {}): Recovery {
  const state: Recovery = {
    windowId: 'w1',
    vendorId: VID,
    resourceId: RID,
    resourceNameAr: 'دكتور',
    status: 'awaiting_customer',
    createdAt: new Date().toISOString(),
    originalDate: dayPlus(1),
    originalStartTime: '10:00',
    substitutes: [],
    earliest: null,
    extraSlots: [
      {
        resourceId: RID,
        resourceNameAr: 'دكتور',
        date: dayPlus(2),
        startTime: '20:00',
        durationMins: 30,
        insertBetween: false,
      },
    ],
    waitlistOffer: null,
    refundAmount: 100,
    choice: null,
    resolvedAt: null,
  };
  Object.assign(state, over);
  return state;
}
function baseSvc() {
  const svc = Object.create(CommerceService.prototype) as Svc;
  svc.audit = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  svc.notifyVendorTeamWithPerm = jest.fn(() => Promise.resolve(undefined));
  svc.notifyOwnerAndTeam = jest.fn(() => Promise.resolve(undefined));
  svc.presentBookingLoaded = (x: Row) => x;
  svc.ds = {
    query: () => Promise.resolve([]),
    getRepository: () => ({
      find: () => Promise.resolve([]),
      findOne: () => Promise.resolve(null),
    }),
  };
  svc.vendors = {
    findOne: () =>
      Promise.resolve({ id: VID, ownerId: VOWNER, nameAr: 'عيادة' }),
  };
  return svc;
}
const doctor = (over: Row = {}): Row => ({
  id: RID,
  vendorId: VID,
  type: 'doctor',
  nameAr: 'دكتور',
  isActive: true,
  workingHours: { from: '09:00', to: '21:00', slotMinutes: 60 },
  absenceWindows: [],
  emergencyExtraSlots: [],
  assignedUserId: null,
  ...over,
});

describe('1) extra emergency slot: one patient only', () => {
  it('second patient taking an already-used extra slot is refused', async () => {
    const svc = baseSvc();
    const state = recoveryState();
    const booking: Row = {
      id: BID,
      bookingNumber: 'BK-E1',
      userId: CUST,
      resourceId: RID,
      vendorId: VID,
      date: dayPlus(1),
      startTime: '10:00',
      endTime: '11:00',
      hoursCount: 1,
      status: 'confirmed',
      emergencyRecovery: state,
    };
    svc.bookings = {
      findOne: () => Promise.resolve(booking),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc.resources = { findOne: () => Promise.resolve(doctor()) };
    const resourceRow = doctor({
      emergencyExtraSlots: [
        {
          id: 'slot1',
          date: dayPlus(2),
          startTime: '20:00',
          durationMins: 30,
          insertBetween: false,
          createdBy: VOWNER,
          usedByBookingId: BID2,
        },
      ],
    });
    svc.ds = {
      transaction: (fn: TxFn) =>
        fn({
          findOne: (entity: EntityArg) =>
            Promise.resolve(
              entity?.name === 'BookableResource' ? resourceRow : booking,
            ),
          query: () => Promise.resolve([]),
          save: jest.fn((x: Row) => Promise.resolve(x)),
        }),
    };
    await expect(
      svc.chooseEmergencyRecovery({ id: CUST, role: 'customer' }, BID, {
        choice: 'extra',
        resourceId: RID,
        date: dayPlus(2),
        startTime: '20:00',
      }),
    ).rejects.toThrow(/اتاخد|مش متاح/);
    expect(booking.date).toBe(dayPlus(1));
  });

  it('waitlist offer reserves the slot in capacity (recoverySlotFree)', async () => {
    const svc = baseSvc();
    svc.bookings = {
      find: () => Promise.resolve([]),
      query: () =>
        Promise.resolve([
          {
            id: BID2,
            emergencyRecovery: recoveryState({
              status: 'waitlisted',
              waitlistOffer: {
                resourceId: RID,
                resourceNameAr: 'دكتور',
                date: dayPlus(2),
                startTime: '12:00',
                expiresAt: new Date(Date.now() + 3600000).toISOString(),
              },
            }),
          },
        ]),
    };
    const free = await svc.recoverySlotFree(
      doctor(),
      dayPlus(2),
      '12:00',
      60,
      BID,
    );
    expect(free).toBe(false);
  });

  it('expired waitlist offer escalates to the next patient', async () => {
    const svc = baseSvc();
    const expired = {
      id: BID,
      bookingNumber: 'BK-W1',
      userId: CUST,
      resourceId: RID,
      vendorId: VID,
      date: dayPlus(1),
      startTime: '10:00',
      status: 'confirmed',
      emergencyRecovery: recoveryState({
        status: 'waitlisted',
        waitlistOffer: {
          resourceId: RID,
          resourceNameAr: 'دكتور',
          date: dayPlus(2),
          startTime: '12:00',
          expiresAt: new Date(Date.now() - 60000).toISOString(),
        },
      }),
    };
    const next = {
      id: BID2,
      bookingNumber: 'BK-W2',
      userId: CUST2,
      resourceId: RID,
      vendorId: VID,
      date: dayPlus(1),
      startTime: '11:00',
      status: 'confirmed',
      emergencyRecovery: recoveryState({
        status: 'waitlisted',
        originalStartTime: '11:00',
        waitlistOffer: null,
      }),
    };
    const rows = [expired, next];
    const waitlistQb: Qb = {
      where: () => waitlistQb,
      andWhere: () => waitlistQb,
      orderBy: () => waitlistQb,
      take: () => waitlistQb,
      getMany: () => Promise.resolve(rows),
    };
    svc.bookings = {
      find: () => Promise.resolve(rows),
      findOne: ({ where }: Query) =>
        Promise.resolve(rows.find((r) => r.id === where?.id) ?? null),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
      createQueryBuilder: () => waitlistQb,
    };
    svc.resources = { findOne: () => Promise.resolve(doctor()) };
    svc.ds = {
      query: () => Promise.resolve([]),
      transaction: (fn: TxFn) =>
        fn({
          findOne: (e: EntityArg, { where }: Query) =>
            Promise.resolve(
              e?.name === 'BookableResource'
                ? doctor()
                : (rows.find((r) => r.id === where?.id) ?? null),
            ),
          query: () => Promise.resolve([]),
          save: jest.fn((x: Row) => Promise.resolve(x)),
          getRepository: () => ({ find: () => Promise.resolve(rows) }),
        }),
    };
    const out = await svc.escalateExpiredWaitlistOffers(new Date());
    expect(out.expired).toBe(1);
    expect(out.reoffered).toBe(1);
    expect(expired.emergencyRecovery.waitlistOffer).toBeNull();
    expect(next.emergencyRecovery.waitlistOffer?.startTime).toBe('12:00');
    expect(svc.notify).toHaveBeenCalledWith(
      CUST2,
      'booking',
      expect.stringContaining('الأولوية'),
      expect.any(String),
      expect.anything(),
    );
  });
});

describe('2) emergency choice conditional writes + partial failure', () => {
  it('waitlist choice rechecks the locked row (already resolved = 409, no write)', async () => {
    const svc = baseSvc();
    const booking: Row = {
      id: BID,
      bookingNumber: 'BK-E2',
      userId: CUST,
      resourceId: RID,
      vendorId: VID,
      date: dayPlus(1),
      startTime: '10:00',
      status: 'confirmed',
      emergencyRecovery: recoveryState(),
    };
    const fresh = {
      ...booking,
      emergencyRecovery: recoveryState({
        status: 'resolved',
        choice: 'earliest',
      }),
    };
    svc.bookings = {
      findOne: () => Promise.resolve(booking),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc.ds = {
      transaction: (fn: TxFn) =>
        fn({
          findOne: () => Promise.resolve(fresh),
          query: () => Promise.resolve([]),
          save: jest.fn((x: Row) => Promise.resolve(x)),
        }),
    };
    await expect(
      svc.chooseEmergencyRecovery({ id: CUST, role: 'customer' }, BID, {
        choice: 'waitlist',
      }),
    ).rejects.toThrow(/اتحسم|مش مفتوح|خلاص/);
    expect(svc.bookings.update).not.toHaveBeenCalled();
  });

  it('cancel_refund: a failing cancel leaves the recovery open for retry', async () => {
    const svc = baseSvc();
    const booking: Row = {
      id: BID,
      bookingNumber: 'BK-E3',
      userId: CUST,
      resourceId: RID,
      vendorId: VID,
      date: dayPlus(1),
      startTime: '10:00',
      status: 'confirmed',
      emergencyRecovery: recoveryState(),
    };
    svc.bookings = {
      findOne: () => Promise.resolve(booking),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc.cancelBooking = jest.fn(() => Promise.reject(new Error('cancel down')));
    await expect(
      svc.chooseEmergencyRecovery({ id: CUST, role: 'customer' }, BID, {
        choice: 'cancel_refund',
      }),
    ).rejects.toThrow('cancel down');
    // The resolved stamp must not land before the cancel succeeds.
    expect(svc.bookings.update).not.toHaveBeenCalled();
  });

  it('reschedule apply rechecks the preview inside the transaction', async () => {
    const svc = baseSvc();
    const fresh: Row = {
      id: BID,
      bookingNumber: 'BK-E4',
      userId: CUST,
      resourceId: RID,
      vendorId: VID,
      date: dayPlus(3),
      startTime: '12:00',
      endTime: '13:00',
      hoursCount: 1,
      status: 'confirmed',
      emergencyRecovery: recoveryState(),
    };
    const tx: Em = {
      findOne: (entity: EntityArg) =>
        Promise.resolve(entity?.name === 'BookableResource' ? doctor() : fresh),
      query: () => Promise.resolve([]),
      find: () => Promise.resolve([]),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    await expect(
      svc.applyRescheduleInTx(
        tx,
        { id: BID, date: dayPlus(1), startTime: '10:00' },
        { id: VID, nameAr: 'عيادة' },
        doctor(),
        null,
        dayPlus(2),
        '15:00',
        '16:00',
        60,
        false,
        { oldDate: dayPlus(1), oldStart: '10:00' },
      ),
    ).rejects.toThrow(/طارئ|اتغيّر|اختيار العميل/);
    expect(tx.save).not.toHaveBeenCalled();
  });

  it('regroup aborts whole when a patient changed since the preview', async () => {
    const svc = baseSvc();
    const patient: Row = {
      id: BID,
      bookingNumber: 'BK-E5',
      userId: CUST,
      resourceId: RID,
      vendorId: VID,
      date: dayPlus(1),
      startTime: '10:00',
      endTime: '11:00',
      status: 'confirmed',
      emergencyRecovery: recoveryState(),
    };
    svc.resources = { findOne: () => Promise.resolve(doctor()) };
    svc.teamMemberHasPermForResource = () => Promise.resolve(false);
    svc.bookings = { find: () => Promise.resolve([patient]) };
    const txSave = jest.fn((x: Row) => Promise.resolve(x));
    svc.ds = {
      transaction: (fn: TxFn) =>
        fn({
          findOne: (entity: EntityArg) =>
            Promise.resolve(
              entity?.name === 'BookableResource'
                ? doctor()
                : { ...patient, status: 'cancelled' },
            ),
          query: () => Promise.resolve([]),
          save: txSave,
          getRepository: () => ({
            find: () => Promise.resolve([]),
            findOne: () => Promise.resolve(null),
          }),
        }),
      getRepository: () => ({
        find: () => Promise.resolve([]),
        findOne: () => Promise.resolve(null),
      }),
    };
    await expect(
      svc.regroupEmergencyPatients({ id: VOWNER, role: 'vendor' }, RID, {
        sourceDate: dayPlus(1),
        sourceHour: 10,
        targetDate: dayPlus(2),
        targetStartTime: '12:00',
        minutesPerPatient: 15,
        notifyPatients: true,
      }),
    ).rejects.toThrow(/اتغيّر|اتلغى|مش نشط/);
    expect(txSave).not.toHaveBeenCalled();
  });
});

describe('3) receipt dispute duplicate + silent settlement', () => {
  it('no second dispute while the first is under review', async () => {
    const svc = baseSvc();
    svc.receipts = {
      findOne: () =>
        Promise.resolve({
          id: 'r1',
          kind: 'booking',
          bookingId: BID,
          userId: CUST,
          vendorId: VID,
          amount: 100,
          method: 'instapay',
          status: 'rejected',
          receiptNumber: 'X1',
          receiptPhotoUrl: null,
          createdAt: new Date(),
        }),
    };
    svc.tickets = {
      findOne: ({ where }: Query) =>
        Promise.resolve(
          // P1-1: duplicate check keys on the dispute marker.
          where?.disputeKind === 'receipt' && where?.disputeRefId === 'r1'
            ? {
                id: 't1',
                type: 'payment',
                disputeKind: 'receipt',
                disputeRefId: 'r1',
                bookingId: BID,
                status: 'under_review',
              }
            : null,
        ),
      create: (x: Row) => x,
      save: jest.fn((x: Row) => Promise.resolve({ ...x, id: 't2' })),
    };
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: CUST, fullName: 'عميل', phone: '0100' }),
    };
    await expect(
      svc.openReceiptDispute('booking', BID, { id: CUST, role: 'customer' }),
    ).rejects.toThrow(/نزاع مفتوح/);
    expect(svc.tickets.save).not.toHaveBeenCalled();
  });

  it('upheld with no possible financial effect leaves the ticket open', async () => {
    const svc = baseSvc();
    svc.assertPlatformDelegate = () => Promise.resolve(true);
    svc.assertDelegateNotParty = () => Promise.resolve(undefined);
    svc.tickets = {
      findOne: () =>
        Promise.resolve({
          id: 't1',
          ticketNumber: 'TKT-1',
          type: 'payment',
          disputeKind: 'receipt',
          disputeRefId: 'r1',
          bookingId: BID,
          orderId: null,
          status: 'under_review',
          createdById: CUST,
        }),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc.receipts = {
      findOne: () =>
        Promise.resolve({
          id: 'r1',
          kind: 'booking',
          bookingId: BID,
          userId: CUST,
          vendorId: VID,
          amount: 100,
          status: 'rejected',
        }),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc.bookings = {
      findOne: () =>
        Promise.resolve({
          id: BID,
          bookingNumber: 'BK-E6',
          userId: CUST,
          status: 'completed',
          paymentStatus: 'pending_cod',
          receiptStatus: 'rejected',
        }),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    await expect(
      svc.resolveReceiptDispute('t1', { id: VOWNER, role: 'admin' }, true),
    ).rejects.toThrow(/مفيش أثر|مش ممكن|حالة الحجز|تسوية يدوية/);
    expect(svc.tickets.update).not.toHaveBeenCalled();
  });
});

describe('4) booking refund with no resolvable activity', () => {
  it('refuses before any mutation instead of swallowing the money', async () => {
    const svc = baseSvc();
    const booking: Row = {
      id: BID,
      bookingNumber: 'BK-E7',
      userId: CUST,
      resourceId: null,
      vendorId: null,
      productId: null,
      date: dayPlus(1),
      startTime: '10:00',
      status: 'confirmed',
      paymentStatus: 'paid',
      totalPrice: 100,
      paidAmount: 100,
      paidOnlineAmount: 100,
      depositPaid: 0,
    };
    svc.bookings = { findOne: () => Promise.resolve(booking) };
    svc.vendorIdForBooking = () => Promise.resolve(null);
    svc.merchantNameOf = () => Promise.resolve(null);
    const emSave = jest.fn((_e: EntityArg, x: Row) => Promise.resolve(x));
    svc.ds = {
      transaction: (fn: TxFn) =>
        fn({
          findOne: () => Promise.resolve(booking),
          find: () => Promise.resolve([]),
          save: emSave,
          create: (_e: EntityArg, x: Row) => x,
        }),
    };
    await expect(
      svc.refundBooking(
        BID,
        { id: VOWNER, role: 'admin' },
        undefined,
        'سبب اختبار',
      ),
    ).rejects.toThrow(/نشاط/);
    expect(booking.status).toBe('confirmed');
    expect(booking.paymentStatus).toBe('paid');
    expect(emSave).not.toHaveBeenCalled();
    expect(svc.notifyAdmins).toHaveBeenCalled();
  });
});

describe('5) past confirmed booking sweep + no-show mark', () => {
  function sweepSvc(rows: Row[]) {
    const svc = baseSvc();
    svc.bookings = {
      find: () => Promise.resolve(rows),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc.vendorIdForBooking = (b: Row) => Promise.resolve(b.vendorId ?? VID);
    return svc;
  }
  const past = (id: string, daysAgo: number, over: Row = {}): Row => ({
    id,
    bookingNumber: `BK-${id.slice(0, 4)}`,
    userId: CUST,
    resourceId: RID,
    vendorId: VID,
    date: dayPlus(-daysAgo),
    startTime: '10:00',
    endTime: '11:00',
    hoursCount: 1,
    status: 'confirmed',
    paymentStatus: 'paid',
    totalPrice: 100,
    paidAmount: 100,
    paidOnlineAmount: 100,
    emergencyRecovery: null,
    pastDueRemindedAt: null,
    pastDueEscalatedAt: null,
    ...over,
  });

  it('reminds after the appointment, escalates, auto-completes after 7d — CAS only', async () => {
    const old = past(BID, 8);
    const recent = past(BID2, 1);
    const done = past('33333333-3333-4333-8333-333333333333', 8, {
      status: 'completed',
    });
    const future = past('44444444-4444-4444-8444-444444444444', -2);
    const svc = sweepSvc([old, recent, done, future]);
    const out = await svc.sweepPastConfirmedBookings(new Date());
    expect(out.autoCompleted).toBe(1);
    expect(out.reminded).toBe(1);
    expect(svc.bookings.update).toHaveBeenCalledWith(
      { id: BID, status: 'confirmed' },
      { status: 'completed' },
    );
    expect(svc.bookings.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: done.id }),
      expect.anything(),
    );
    expect(svc.notify).toHaveBeenCalledWith(
      VOWNER,
      'booking',
      expect.stringContaining('فات موعده'),
      expect.any(String),
      expect.anything(),
    );
  });

  it('vendor can mark no-show only once the appointment started', async () => {
    const svc = baseSvc();
    const booking = past(BID, 1);
    svc.bookings = {
      findOne: () => Promise.resolve(booking),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc.vendorIdForBooking = () => Promise.resolve(VID);
    svc.receiptActorKind = () => Promise.resolve('vendor');
    svc.assertTeamResourceScope = () => Promise.resolve(undefined);
    const out = await svc.markBookingNoShow(BID, {
      id: VOWNER,
      role: 'vendor',
    });
    expect(out.status).toBe('no_show');
    expect(svc.bookings.update).toHaveBeenCalledWith(
      { id: BID, status: 'confirmed' },
      { status: 'no_show' },
    );

    const svc2 = baseSvc();
    svc2.bookings = {
      findOne: () => Promise.resolve(past(BID, -2)),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    };
    svc2.vendorIdForBooking = () => Promise.resolve(VID);
    svc2.receiptActorKind = () => Promise.resolve('vendor');
    svc2.assertTeamResourceScope = () => Promise.resolve(undefined);
    await expect(
      svc2.markBookingNoShow(BID, { id: VOWNER, role: 'vendor' }),
    ).rejects.toThrow(/لسه|مبدأش|موعد/);
    expect(svc2.bookings.update).not.toHaveBeenCalled();
  });
});
