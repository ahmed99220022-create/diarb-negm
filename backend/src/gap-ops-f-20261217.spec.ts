// Gap ops F (2026-12-17) — five deferred inventory gaps, executed
// against the real service methods with in-memory repository fakes
// (same harness style as gap-ops-b/c):
//  1. Subscription suspension from a stale snapshot: the due-sweep
//     saved the snapshot vendor/subscription rows with no lock/CAS,
//     and the daily job's suspend never re-checked dues inside the
//     sub-pay lock — a vendor who paid during the run was suspended
//     anyway. expireGrace full-save could also overwrite a grace
//     extension granted concurrently.
//  2. already-settled consumed ONE manual payment for MORE than one
//     receipt: paidSinceSubmit was never allocated, so a second
//     pending receipt (race/legacy duplicate) closed as already
//     settled on the same money.
//  3. updateAd/deleteAd full-row save/remove overwrote a concurrent
//     review decision (status/paymentStatus/ledger).
//  4. Recurring sweep: cancel during the sweep was resurrected by
//     the full-row advance() save (and a draft was generated for a
//     cancelled subscription); expired-draft full save overwrote a
//     concurrent cancel/confirm. Lazy activation transition saved
//     the whole vendor row with no CAS, resurrecting a concurrent
//     suspension.
//  5. Subscription/ad receipt escalation was check-then-notify on
//     the audit log (no stamp column): concurrent sweeps notified
//     twice, and a receipt decided during the sweep still escalated.
import { PeopleService } from './people/people.module';
import { OpsService } from './ops/ops.module';
import { CommerceService } from './commerce/commerce.module';
import { RecurringService } from './recurring/recurring.service';
import { dayStr, addCalendarDays } from './common';
type Row = {
  id?: string;
  status?: string;
  titleAr?: string;
  activationState?: string;
  suspended?: number;
  skipped?: boolean;
  alreadySettled?: boolean;
  deleted?: boolean;
  ledgerReversed?: number;
  reversedAmount?: number;
  expired?: Row[];
  generated?: Row[];
  escalated?: number;
  action?: string;
  details?: { consumedAllocations?: unknown; [key: string]: unknown };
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

type AuditRepo = Repo & {
  save: jest.Mock<Promise<Row>, [Row]>;
  find?: MockFn<Row[]>;
  findOne?: MockFn<Row | null>;
};
type Svc = {
  [key: string]: unknown;
  vendors: Repo;
  subs: Repo;
  users: Repo;
  payments: Repo;
  subReceipts: Repo;
  adPayments: Repo;
  adReceipts: Repo;
  receipts: Repo;
  drafts: Repo;
  notifications: Repo;
  products: Repo;
  addresses: Repo;
  ds: Ds;
  audit: AuditRepo;
  ads: Repo & { update: MockFn<{ affected: number }> };
  __duesRepo: Repo & { update: MockFn<{ affected: number }> };
  __adsRepo: Repo & { update: MockFn<{ affected: number }> };
  commerce: { quoteDeliveryFees(): Promise<Row> };
  notify: MockFn<void>;
  notifyAdmins: MockFn<void>;
  notifyTeamPaymentsView: MockFn<void>;
  log: MockFn<void>;
  assertOwner: () => Promise<void>;
  auditActorName: () => Promise<string>;
  subscriptionGraceDays: () => Promise<number>;
  subscriptionSummariesBatch: () => Promise<Row[]>;
  subscriptionSummary: () => Promise<Row>;
  sendDueReminder: () => Promise<Row>;
  vendorSubscription: () => Promise<Row>;
  finalizeSubscriptionPayment: MockFn<void>;
  recordPayment: MockFn<void>;
  applyCommissionPaymentToStatements: MockFn<Row[]>;
  onSubscriptionPaymentConfirmed: MockFn<void>;
  runDueSubscriptionSweep(...args: unknown[]): Promise<Row>;
  suspendVendorInternal(...args: unknown[]): Promise<Row>;
  expireGrace(...args: unknown[]): Promise<boolean>;
  confirmSubscriptionReceiptLocked(...args: unknown[]): Promise<Row>;
  updateAd(...args: unknown[]): Promise<Row>;
  deleteAd(...args: unknown[]): Promise<Row>;
  sweep(...args: unknown[]): Promise<Row>;
  applyDueActivationTransition(...args: unknown[]): Promise<Row>;
  escalateStaleReceipts(...args: unknown[]): Promise<Row>;
};
const statusOf = (e: unknown): number | undefined => {
  if (e && typeof e === 'object') {
    const o = e as { getStatus?: () => number; status?: number };
    return o.getStatus?.() ?? o.status;
  }
  return undefined;
};

const V = '11111111-1111-4111-8111-111111111111';
const V2 = '22222222-2222-4222-8222-222222222222';
const V3 = '33333333-3333-4333-8333-333333333333';
const SID = '44444444-4444-4444-8444-444444444444';
const today = dayStr(new Date())!;
const admin: Row = { id: 'owner-1', role: 'admin', sid: SID };
const adminDs = (extra: Partial<Ds> = {}): Ds => ({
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
function peopleSvc(over: Row = {}) {
  const s = Object.create(PeopleService.prototype) as Svc;
  s.ds = adminDs();
  s.assertOwner = () => Promise.resolve(undefined);
  s.audit = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
    find: jest.fn(() => Promise.resolve([])),
  };
  s.notify = jest.fn(() => Promise.resolve(undefined));
  s.notifyTeamPaymentsView = jest.fn(() => Promise.resolve(undefined));
  s.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  s.auditActorName = () => Promise.resolve('مالك');
  Object.assign(s, over);
  return s;
}
const staleVendor = () => ({
  id: V,
  ownerId: 'u-owner',
  nameAr: 'نشاط',
  status: 'approved',
  manuallySuspended: false,
  revenueModel: 'subscription',
  activationState: 'active',
  trialEndsAt: null,
  pendingTerms: null,
});
const staleSub = () => ({
  id: V2,
  vendorId: V,
  status: 'active',
  graceUntil: null,
  startsAt: '2026-09-01',
  endsAt: '2026-09-30',
});
const owedSummary = {
  vendorId: V,
  owedMonths: 3,
  owedAmount: 300,
  paidMonths: [],
  startsAt: '2026-09-01',
  endsAt: '2026-09-30',
  lastPaidAt: null,
  oldestOwedMonth: '2026-09',
  subscriptionPaidUntil: null,
  amountMonthly: 100,
};
const paidSummary = {
  ...owedSummary,
  owedMonths: 0,
  owedAmount: 0,
  lastPaidAt: new Date(),
};

describe('gap1: suspension re-checks fresh dues inside the lock', () => {
  it('due-sweep: vendor paid during the run is NOT suspended from the stale snapshot', async () => {
    const s = peopleSvc({
      vendors: {
        find: () => Promise.resolve([staleVendor()]),
        findOne: () => Promise.resolve(staleVendor()), // fresh read: still approved
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      subs: {
        find: () => Promise.resolve([staleSub()]),
        findOne: () => Promise.resolve(staleSub()),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      users: {
        findOne: () => Promise.resolve({ id: 'owner-1', role: 'admin' }),
      },
      subscriptionGraceDays: () => Promise.resolve(7),
      subscriptionSummariesBatch: () => Promise.resolve([owedSummary]), // stale snapshot
      subscriptionSummary: () => Promise.resolve(paidSummary), // fresh: he just paid
      sendDueReminder: () => Promise.resolve({ sent: false }),
    });
    const out = await s.runDueSubscriptionSweep({ force: true });
    expect(out.suspended).toBe(0);
    expect(s.vendors.save).not.toHaveBeenCalled();
    expect(s.vendors.update).not.toHaveBeenCalled();
    expect(s.subs.save).not.toHaveBeenCalled();
  });

  it('due-sweep: still-owed vendor IS suspended (partial CAS update, no full save)', async () => {
    const s = peopleSvc({
      vendors: {
        find: () => Promise.resolve([staleVendor()]),
        findOne: () => Promise.resolve(staleVendor()),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      subs: {
        find: () => Promise.resolve([staleSub()]),
        findOne: () => Promise.resolve(staleSub()),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      users: {
        findOne: () => Promise.resolve({ id: 'owner-1', role: 'admin' }),
      },
      subscriptionGraceDays: () => Promise.resolve(7),
      subscriptionSummariesBatch: () => Promise.resolve([owedSummary]),
      subscriptionSummary: () => Promise.resolve(owedSummary),
      sendDueReminder: () => Promise.resolve({ sent: false }),
    });
    const out = await s.runDueSubscriptionSweep({ force: true });
    expect(out.suspended).toBe(1);
    expect(s.vendors.save).not.toHaveBeenCalled();
    expect(s.vendors.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: V, status: 'approved' }),
      expect.objectContaining({
        status: 'suspended',
        manuallySuspended: false,
      }),
    );
  });

  it('daily-job suspend with recheck: paid during the run -> skipped, no notify/audit', async () => {
    const s = peopleSvc({
      vendors: {
        findOne: () => Promise.resolve(staleVendor()),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      subs: {
        findOne: () => Promise.resolve(staleSub()),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      vendorSubscription: () => Promise.resolve(staleSub()),
      subscriptionSummary: () => Promise.resolve(paidSummary),
    });
    const out = await s.suspendVendorInternal(
      V,
      'owed 3 month(s), 300 EGP',
      null,
      { recheck: { mode: 'daily', today, graceDays: 7 } },
    );
    expect(out?.skipped).toBe(true);
    expect(s.vendors.save).not.toHaveBeenCalled();
    expect(s.vendors.update).not.toHaveBeenCalled();
    expect(s.notify).not.toHaveBeenCalled();
    expect(s.audit.save).not.toHaveBeenCalled();
  });

  it('daily-job suspend with recheck: still past due -> suspends', async () => {
    const s = peopleSvc({
      vendors: {
        findOne: () => Promise.resolve(staleVendor()),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      subs: {
        findOne: () => Promise.resolve(staleSub()),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      vendorSubscription: () => Promise.resolve(staleSub()),
      subscriptionSummary: () => Promise.resolve(owedSummary),
    });
    const out = await s.suspendVendorInternal(
      V,
      'owed 3 month(s), 300 EGP',
      null,
      { recheck: { mode: 'daily', today, graceDays: 7 } },
    );
    expect(out?.skipped).not.toBe(true);
    expect(s.vendors.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: V, status: 'approved' }),
      expect.objectContaining({ status: 'suspended' }),
    );
    expect(s.notify).toHaveBeenCalled();
  });

  it('expireGrace: concurrent grace extension wins (CAS), no full save', async () => {
    const s = peopleSvc({
      subs: {
        findOne: () =>
          Promise.resolve({
            id: V2,
            vendorId: V,
            status: 'grace',
            graceUntil: addCalendarDays(today, -1),
          }),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 0 })), // extended concurrently
      },
    });
    await expect(s.expireGrace(V2, today)).resolves.toBe(false);
    expect(s.subs.save).not.toHaveBeenCalled();
    expect(s.audit.save).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- 2
function receiptSvc(kind: 'subscription' | 'commission', priorAudit: Row[]) {
  const submittedAt = new Date(Date.now() - 2 * 86400_000);
  const manualPayment = {
    id: 'pay-1',
    vendorId: V,
    kind,
    amount: 100,
    method: 'cash',
    paidAt: new Date(Date.now() - 86400_000),
  };
  const pending = {
    id: V3,
    vendorId: V,
    subscriptionId: V2,
    kind,
    amount: 100,
    method: 'instapay',
    receiptNumber: 'R2',
    status: 'pending',
    submittedBy: 'u-owner',
    createdAt: submittedAt,
  };
  const s = peopleSvc({
    vendors: {
      findOne: () => Promise.resolve({ ...staleVendor(), pendingTerms: null }),
    },
    subs: { findOne: () => Promise.resolve(staleSub()) },
    vendorSubscription: () => Promise.resolve(staleSub()),
    subscriptionSummary: () => Promise.resolve({ commissionOwed: 0 }),
    payments: { find: () => Promise.resolve([manualPayment]) },
    subReceipts: {
      findOne: () => Promise.resolve({ ...pending }),
      find: () =>
        Promise.resolve(
          priorAudit.length
            ? [
                {
                  id: 'receipt-a',
                  vendorId: V,
                  kind,
                  amount: 100,
                  status: 'confirmed',
                  createdAt: submittedAt,
                },
              ]
            : [],
        ),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
    },
    audit: {
      create: (x: Row) => x,
      save: jest.fn((x: Row) => Promise.resolve(x)),
      find: jest.fn(() => Promise.resolve(priorAudit)),
    },
    // Commission confirm caps at max(owed, open-statement
    // remaining); no open statements here, owed summary is 0.
    commissionStatements: { find: jest.fn(() => Promise.resolve([])) },
    finalizeSubscriptionPayment: jest.fn(() => Promise.resolve(undefined)),
    recordPayment: jest.fn(() => Promise.resolve(undefined)),
    applyCommissionPaymentToStatements: jest.fn(() => Promise.resolve([])),
    onSubscriptionPaymentConfirmed: jest.fn(() => Promise.resolve(undefined)),
  });
  return s;
}
const consumedAudit = (kind: string) => [
  {
    action: `${kind}.receipt_already_settled`,
    resourceId: 'receipt-a',
    createdAt: new Date(),
    details: {
      vendorId: V,
      amount: 100,
      consumedAllocations: [{ paymentId: 'pay-1', amount: 100 }],
    },
  },
];

describe('gap2: one manual payment settles at most one receipt', () => {
  it('subscription: second receipt on the same manual payment is NOT already-settled', async () => {
    const s = receiptSvc('subscription', consumedAudit('subscription'));
    const out = await s.confirmSubscriptionReceiptLocked(admin, V3, 'سبب');
    expect(out.alreadySettled).not.toBe(true);
    expect(s.finalizeSubscriptionPayment).toHaveBeenCalled();
  });

  it('subscription: first receipt already-settles and records the allocation', async () => {
    const s = receiptSvc('subscription', []);
    const out = await s.confirmSubscriptionReceiptLocked(admin, V3, 'سبب');
    expect(out.alreadySettled).toBe(true);
    expect(s.finalizeSubscriptionPayment).not.toHaveBeenCalled();
    const auditRow = s.audit.save.mock.calls
      .map((c: [Row]) => c[0])
      .find((r: Row) => r.action === 'subscription.receipt_already_settled');
    expect(auditRow?.details?.consumedAllocations).toEqual([
      { paymentId: 'pay-1', amount: 100 },
    ]);
  });

  it('commission: second receipt on the same manual payment 409s (not already-settled)', async () => {
    const s = receiptSvc('commission', consumedAudit('commission'));
    const err = await s.confirmSubscriptionReceiptLocked(admin, V3, 'سبب').then(
      () => null,
      (e: unknown) => e,
    );
    expect(statusOf(err)).toBe(409);
    expect(s.recordPayment).not.toHaveBeenCalled();
  });

  it('commission: first receipt already-settles with allocation recorded', async () => {
    const s = receiptSvc('commission', []);
    const out = await s.confirmSubscriptionReceiptLocked(admin, V3, 'سبب');
    expect(out.alreadySettled).toBe(true);
    const auditRow = s.audit.save.mock.calls
      .map((c: [Row]) => c[0])
      .find((r: Row) => r.action === 'commission.receipt_already_settled');
    expect(auditRow?.details?.consumedAllocations).toEqual([
      { paymentId: 'pay-1', amount: 100 },
    ]);
  });
});

// ---------------------------------------------------------------- 3
function opsSvc(updateAffected: number, dsExtra: Partial<Ds> = {}) {
  const s = Object.create(OpsService.prototype) as Svc;
  s.ds = adminDs(dsExtra);
  s.ads = {
    findOne: () =>
      Promise.resolve({
        id: V,
        vendorId: V2,
        createdById: 'u-other',
        status: 'pending',
        paymentStatus: 'receipt_submitted',
        titleAr: 'إعلان',
        price: 200,
        paidAmount: 200,
        receiptNumber: 'R1',
        startsAt: today,
        endsAt: addCalendarDays(today, 30),
      }),
    update: jest.fn(() => Promise.resolve({ affected: updateAffected })),
    save: jest.fn((x: Row) => Promise.resolve(x)),
    remove: jest.fn(() => Promise.resolve(undefined)),
    delete: jest.fn(() => Promise.resolve({ affected: updateAffected })),
  };
  s.adPayments = {
    find: jest.fn(() =>
      Promise.resolve([{ id: 'led-1', adId: V, amount: 200 }]),
    ),
    remove: jest.fn(() => Promise.resolve(undefined)),
    delete: jest.fn(() => Promise.resolve({ affected: 1 })),
  };
  s.adReceipts = { delete: jest.fn(() => Promise.resolve({ affected: 1 })) };
  s.vendors = {
    findOne: () =>
      Promise.resolve({ id: V2, ownerId: 'u-owner', nameAr: 'نشاط' }),
  };
  // Delegated (non-self) update/delete reads the actor row for the
  // ads.manage veto; deleteAd also resolves free-two categories and
  // writes its tombstone through audit when consuming.
  s.users = {
    findOne: () => Promise.resolve({ id: 'owner-1', role: 'admin' }),
  };
  s.categories = { findOne: () => Promise.resolve(null) };
  s.audit = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  s.log = jest.fn(() => Promise.resolve(undefined));
  s.notify = jest.fn(() => Promise.resolve(undefined));
  return s;
}

describe('gap3: updateAd/deleteAd never overwrite a concurrent review', () => {
  it('updateAd: status changed concurrently -> 409, no full save', async () => {
    const s = opsSvc(0);
    const err = await s.updateAd(V, admin, { titleAr: 'جديد' }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(statusOf(err)).toBe(409);
    expect(s.ads.save).not.toHaveBeenCalled();
  });

  it('updateAd: partial CAS patch carries only edited fields', async () => {
    const s = opsSvc(1);
    const out = await s.updateAd(V, admin, { titleAr: 'جديد' });
    expect(out.titleAr).toBe('جديد');
    expect(s.ads.save).not.toHaveBeenCalled();
    const [criteria, patch] = s.ads.update.mock.calls[0];
    expect(criteria).toEqual({ id: V, status: 'pending' });
    expect(patch).toEqual({ titleAr: 'جديد' });
  });

  it('deleteAd: status changed concurrently -> 409, ledger and ad untouched', async () => {
    const s = opsSvc(0);
    const err = await s.deleteAd(V, admin).then(
      () => null,
      (e: unknown) => e,
    );
    expect(statusOf(err)).toBe(409);
    expect(s.adPayments.remove).not.toHaveBeenCalled();
    expect(s.ads.remove).not.toHaveBeenCalled();
    expect(s.adReceipts.delete).not.toHaveBeenCalled();
  });

  it('deleteAd: unchanged status deletes and reverses the ledger', async () => {
    const s = opsSvc(1);
    const out = await s.deleteAd(V, admin);
    expect(out).toMatchObject({
      deleted: true,
      ledgerReversed: 1,
      reversedAmount: 200,
    });
  });

  it('deleteAd (tx path): locked row re-read shows a review decision -> 409, nothing deleted', async () => {
    const manager: Em = {
      findOne: jest.fn(() =>
        Promise.resolve({
          id: V,
          vendorId: V2,
          status: 'approved',
          titleAr: 'إعلان',
        }),
      ),
      getRepository: jest.fn(() => ({
        find: jest.fn(() => Promise.resolve([])),
        delete: jest.fn(() => Promise.resolve({ affected: 1 })),
        remove: jest.fn(() => Promise.resolve(undefined)),
      })),
    };
    const s = opsSvc(1, {
      transaction: (cb: TxFn) => Promise.resolve(cb(manager)),
    });
    const err = await s.deleteAd(V, admin).then(
      () => null,
      (e: unknown) => e,
    );
    expect(statusOf(err)).toBe(409);
    expect(s.adPayments.remove).not.toHaveBeenCalled();
    expect(s.ads.remove).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- 4
function recurringSvc(over: Row = {}) {
  const s = Object.create(RecurringService.prototype) as Svc;
  s.notifications = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  s.commerce = { quoteDeliveryFees: () => Promise.resolve({ totalFee: 20 }) };
  // Category gate is fail-closed: generate needs an active category.
  s.cats = {
    findOne: () => Promise.resolve({ id: V3, isActive: true }),
  };
  Object.assign(s, over);
  return s;
}
const dueSub = () => ({
  id: V,
  userId: 'u-cust',
  vendorId: V2,
  name: 'أسبوعي',
  status: 'active',
  dayOfWeek: 4,
  timeOfDay: '10:00',
  addressId: null,
  deliveryType: 'pickup',
  paymentMethod: 'cash_on_delivery',
  nextRunAt: new Date(Date.now() - 3600_000),
  lastDraftAt: null,
  items: [{ productId: V3, quantity: 1, size: null }],
});

describe('gap4: recurring sweep + lazy activation are CAS-guarded', () => {
  it('sweep expiry: draft cancelled concurrently is not overwritten to expired', async () => {
    const s = recurringSvc({
      drafts: {
        find: () =>
          Promise.resolve([
            {
              id: V3,
              recurringOrderId: V,
              status: 'pending',
              expiresAt: new Date(Date.now() - 3600_000),
            },
          ]),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 0 })),
      },
      subs: {
        createQueryBuilder: () => ({
          where: () => ({
            andWhere: () => ({
              orderBy: () => ({ getMany: () => Promise.resolve([]) }),
            }),
          }),
        }),
      },
    });
    const out = await s.sweep(new Date());
    expect(out.expired).toHaveLength(0);
    expect(s.drafts.save).not.toHaveBeenCalled();
    expect(s.drafts.update).toHaveBeenCalledWith(
      { id: V3, status: 'pending' },
      { status: 'expired' },
    );
  });

  it('generate: subscription cancelled during sweep -> no draft, no resurrection save', async () => {
    const sub = dueSub();
    const s = recurringSvc({
      drafts: {
        find: () => Promise.resolve([]),
        findOne: () => Promise.resolve(null),
        create: (x: Row) => x,
        save: jest.fn((x: Row) => Promise.resolve({ ...x, id: 'draft-1' })),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      subs: {
        createQueryBuilder: () => ({
          where: () => ({
            andWhere: () => ({
              orderBy: () => ({ getMany: () => Promise.resolve([sub]) }),
            }),
          }),
        }),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 0 })), // cancelled mid-sweep
      },
      vendors: {
        findOne: () =>
          Promise.resolve({
            id: V2,
            status: 'approved',
            nameAr: 'نشاط',
            categoryId: V3,
          }),
      },
      products: {
        find: () =>
          Promise.resolve([
            {
              id: V3,
              vendorId: V2,
              nameAr: 'صنف',
              price: 50,
              isAvailable: true,
            },
          ]),
      },
      addresses: { findOne: () => Promise.resolve(null) },
    });
    const out = await s.sweep(new Date());
    expect(out.generated).toHaveLength(0);
    expect(s.drafts.save).not.toHaveBeenCalled();
    expect(s.subs.save).not.toHaveBeenCalled();
  });

  it('generate: still active -> draft generated, advance is a CAS update', async () => {
    const sub = dueSub();
    const s = recurringSvc({
      drafts: {
        find: () => Promise.resolve([]),
        findOne: () => Promise.resolve(null),
        create: (x: Row) => x,
        save: jest.fn((x: Row) => Promise.resolve({ ...x, id: 'draft-1' })),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      subs: {
        createQueryBuilder: () => ({
          where: () => ({
            andWhere: () => ({
              orderBy: () => ({ getMany: () => Promise.resolve([sub]) }),
            }),
          }),
        }),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      vendors: {
        findOne: () =>
          Promise.resolve({
            id: V2,
            status: 'approved',
            nameAr: 'نشاط',
            categoryId: V3,
          }),
      },
      products: {
        find: () =>
          Promise.resolve([
            {
              id: V3,
              vendorId: V2,
              nameAr: 'صنف',
              price: 50,
              isAvailable: true,
            },
          ]),
      },
      addresses: { findOne: () => Promise.resolve(null) },
    });
    const out = await s.sweep(new Date());
    expect(out.generated).toHaveLength(1);
    expect(s.subs.save).not.toHaveBeenCalled();
    expect(s.subs.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: V, status: 'active' }),
      expect.anything(),
    );
    const advancePatch = (s.subs.update as MockFn<{ affected: number }>).mock
      .calls[0][1] as Row;
    expect(advancePatch.lastDraftAt).toBeInstanceOf(Date);
  });

  it('lazy activation: concurrent suspension wins, transition does not resurrect/notify', async () => {
    const fresh = {
      ...staleVendor(),
      status: 'suspended',
      manuallySuspended: true,
      activationState: 'trial',
      trialEndsAt: '2020-01-01',
    };
    const s = peopleSvc({
      vendors: {
        findOne: () => Promise.resolve(fresh),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 0 })),
      },
    });
    const stale = {
      ...staleVendor(),
      activationState: 'trial',
      trialEndsAt: '2020-01-01',
    };
    const out = await s.applyDueActivationTransition(stale, today);
    expect(out.status).toBe('suspended');
    expect(s.vendors.save).not.toHaveBeenCalled();
    expect(s.notify).not.toHaveBeenCalled();
  });

  it('lazy activation: uncontended trial expiry transitions via partial CAS update', async () => {
    const s = peopleSvc({
      vendors: {
        findOne: () => Promise.resolve(staleVendor()),
        save: jest.fn((x: Row) => Promise.resolve(x)),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
    });
    const stale = {
      ...staleVendor(),
      activationState: 'trial',
      trialEndsAt: '2020-01-01',
    };
    const out = await s.applyDueActivationTransition(stale, today);
    expect(out.activationState).toBe('active');
    expect(s.vendors.save).not.toHaveBeenCalled();
    expect(s.vendors.update).toHaveBeenCalledWith(
      expect.objectContaining({
        id: V,
        activationState: 'trial',
        status: 'approved',
      }),
      expect.objectContaining({
        activationState: 'active',
        pendingTerms: null,
        trialEndsAt: null,
      }),
    );
    expect(s.notify).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- 5
function commerceSvc(claimAffected: number, notifyImpl?: () => Promise<void>) {
  const s = Object.create(CommerceService.prototype) as Svc;
  const old = new Date(Date.now() - 3 * 3600_000);
  const duesRepo = {
    find: () =>
      Promise.resolve([
        {
          id: V,
          kind: 'subscription',
          amount: 100,
          vendorId: V2,
          status: 'pending',
          createdAt: old,
          escalationNotifiedAt: null,
        },
      ]),
    update: jest.fn(() => Promise.resolve({ affected: claimAffected })),
  };
  const adsRepo = {
    find: () =>
      Promise.resolve([
        {
          id: V3,
          paidAmount: 200,
          receiptNumber: 'R1',
          vendorId: V2,
          status: 'pending',
          createdAt: old,
          escalationNotifiedAt: null,
        },
      ]),
    update: jest.fn(() => Promise.resolve({ affected: claimAffected })),
  };
  s.receipts = {
    find: () => Promise.resolve([]),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
  };
  s.ds = {
    getRepository: (e: EntityArg) =>
      e.name === 'AdCampaign' ? adsRepo : duesRepo,
  };
  s.audit = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
    findOne: jest.fn(() => Promise.resolve(null)),
  };
  s.notifyAdmins = jest.fn(notifyImpl ?? (() => Promise.resolve(undefined)));
  s.notify = jest.fn(() => Promise.resolve(undefined));
  s.__duesRepo = duesRepo;
  s.__adsRepo = adsRepo;
  return s;
}

describe('gap5: dues/ad receipt escalation is claim-first CAS', () => {
  it('concurrent sweep/decided receipt: claim loses -> no notify, no audit, escalated 0', async () => {
    const s = commerceSvc(0);
    const out = await s.escalateStaleReceipts(1);
    expect(out.escalated).toBe(0);
    expect(s.notifyAdmins).not.toHaveBeenCalled();
    expect(s.audit.save).not.toHaveBeenCalled();
  });

  it('uncontended: both candidates escalate once, stamped before notify', async () => {
    const s = commerceSvc(1);
    const out = await s.escalateStaleReceipts(1);
    expect(out.escalated).toBe(2);
    expect(s.notifyAdmins).toHaveBeenCalledTimes(2);
    expect(s.__duesRepo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: V, status: 'pending' }),
      expect.anything(),
    );
    expect(s.__adsRepo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: V3, status: 'pending' }),
      expect.anything(),
    );
    const duesPatch = s.__duesRepo.update.mock.calls[0][1] as Row;
    const adsPatch = s.__adsRepo.update.mock.calls[0][1] as Row;
    expect(duesPatch.escalationNotifiedAt).toBeInstanceOf(Date);
    expect(adsPatch.escalationNotifiedAt).toBeInstanceOf(Date);
  });

  it('notify failure releases the claim stamp for the next sweep', async () => {
    const s = commerceSvc(1, () => Promise.reject(new Error('bell down')));
    const out = await s.escalateStaleReceipts(1);
    expect(out.escalated).toBe(0);
    const releases = [
      ...s.__duesRepo.update.mock.calls,
      ...s.__adsRepo.update.mock.calls,
    ].filter(
      (c: unknown[]) =>
        (c[1] as Row | undefined)?.escalationNotifiedAt === null,
    );
    expect(releases).toHaveLength(2);
  });
});
