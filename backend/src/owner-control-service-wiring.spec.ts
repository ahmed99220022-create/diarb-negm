// Owner-control service wiring (Ahmed 2026-12-15): the guard already
// scopes TEAM_OWN_ACTIVITY_PERMISSIONS to the team row's vendor —
// these pins prove the SERVICE layer honours the same rule on every
// newly team-grantable surface: explicit team grant on that row's
// vendor passes, other-activity / platform (vendor-less) rows 403,
// platform owner and unscoped platform delegate unchanged. Plus
// cancelInvitation Tier-1 step-up and the delivery-companies list
// readable by a subscriptions.manage holder (scoped = confined).
// All synthetic, in-memory fakes only.
import { CommerceService } from './commerce/commerce.module';
import { CouponsService } from './coupons/coupons.module';
import { OpsService } from './ops/ops.module';
import { PeopleService } from './people/people.module';
import { ReviewsService } from './reviews/reviews.module';
import { ServiceRequestsService } from './service-requests/service-requests.module';
import type { AuthedUser } from './common';

type Row = Record<string, unknown>;
type RepoQuery = { where?: { id?: string; vendorId?: string } };
type RepoStub = {
  findOne?: (q?: RepoQuery) => Promise<unknown>;
  find?: () => Promise<unknown>;
  save?: (x: Row) => Promise<unknown>;
  create?: (x: Row) => unknown;
  count?: () => Promise<number>;
  update?: () => Promise<{ affected: number }>;
  remove?: () => Promise<undefined>;
  delete?: () => Promise<unknown>;
  createQueryBuilder?: () => unknown;
};
type Em = {
  findOne?: (e: { name: string }) => Promise<unknown>;
  find?: () => Promise<unknown>;
  delete?: jest.MockedFunction<() => Promise<unknown>>;
  query?: jest.MockedFunction<() => Promise<unknown>>;
  save?: jest.MockedFunction<(x: Row) => Promise<unknown>>;
  create?: (e: unknown, x: Row) => unknown;
  getRepository?: () => { delete: jest.MockedFunction<() => Promise<unknown>> };
};
type Ds = {
  getRepository: (e: { name: string }) => RepoStub;
  transaction?: (cb: (em: Em) => Promise<unknown>) => Promise<unknown>;
  createQueryRunner?: () => unknown;
  query?: () => Promise<unknown>;
};

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ROW = '33333333-3333-4333-8333-333333333333';
const EMP = '44444444-4444-4444-8444-444444444444';
const OWN_CODES = [
  'coupons.manage',
  'orders.delete',
  'bookings.delete',
  'deliveries.delete',
  'service_requests.delete',
  'ads.manage',
  'ads.delete',
  'refunds.execute',
];

type Actor =
  | 'team'
  | 'owner'
  | 'delegate'
  | 'scoped'
  | 'nobody'
  | 'activityOwner';

function mockDs(actor: Actor, extra: Record<string, unknown> = {}): Ds {
  const userRow = {
    id: EMP,
    status: 'active',
    role: actor === 'owner' ? 'admin' : 'customer',
    customRoleId: actor === 'delegate' || actor === 'scoped' ? 'role-1' : null,
    scopeVendorId: actor === 'scoped' ? A : null,
  };
  const repos: Record<string, RepoStub> = {
    User: { findOne: () => Promise.resolve(userRow) },
    Employee: { findOne: () => Promise.resolve(null) },
    Courier: {
      count: () => Promise.resolve(0),
      findOne: () => Promise.resolve(null),
    },
    Vendor: {
      count: () => Promise.resolve(0),
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          q?.where?.id
            ? {
                id: q.where.id,
                ownerId: actor === 'activityOwner' ? EMP : 'u-owner',
                nameAr: 'نشاط',
              }
            : null,
        ),
      find: () => Promise.resolve([]),
    },
    RoleEntity: {
      find: () => Promise.resolve([]),
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          q?.where?.id === 'role-1'
            ? {
                id: 'role-1',
                name: 'platform-staff',
                permissions: [
                  ...OWN_CODES,
                  'subscriptions.manage',
                  'couriers.manage',
                ],
              }
            : null,
        ),
    },
    VendorTeamMember: {
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          actor === 'team' && q?.where?.vendorId === A
            ? {
                vendorId: A,
                userId: EMP,
                status: 'active',
                permissions: [...OWN_CODES],
                permissionWindows: [],
                expiresAt: null,
              }
            : null,
        ),
      find: () => Promise.resolve([]),
    },
    OptionToggle: { find: () => Promise.resolve([]) },
  };
  return {
    getRepository: (e: { name: string }) =>
      repos[e.name] ?? {
        findOne: () => Promise.resolve(null),
        find: () => Promise.resolve([]),
        count: () => Promise.resolve(0),
      },
    ...extra,
  };
}

const user = { id: EMP, role: 'customer', sid: 'sid-1' } as AuthedUser;
const auditRepo = () => ({
  create: (x: Row) => x,
  save: jest.fn((x: Row) => Promise.resolve(x)),
});

/** Commerce fake with every repo the delete/refund paths touch. */
function commerce(
  actor: Actor,
  rowVendor: string | null,
  deliveryStatus = 'pending',
) {
  type CommerceSvc = Omit<
    CommerceService,
    | 'ds'
    | 'orders'
    | 'bookings'
    | 'deliveries'
    | 'refunds'
    | 'vendors'
    | 'users'
    | 'receipts'
    | 'notifications'
    | 'audit'
    | 'stockWatch'
    | 'presentRefund'
    | 'merchantNameOf'
    | 'notify'
    | 'notifyRefundTeam'
    | 'issueDeliveryCode'
    | 'enrichDelivery'
    | 'notifyOwnerAndTeam'
    | 'auditActorName'
  > & {
    ds: Ds;
    orders: RepoStub;
    bookings: RepoStub;
    deliveries: RepoStub;
    refunds: RepoStub;
    vendors: RepoStub;
    users: RepoStub;
    receipts: RepoStub;
    notifications: RepoStub;
    audit: ReturnType<typeof auditRepo>;
    stockWatch: { noteStockChange: () => Promise<undefined> };
    presentRefund: (r: {
      id: string;
      status: string;
    }) => Promise<{ id: string; status: string }>;
    merchantNameOf: () => Promise<string>;
    notify: () => Promise<undefined>;
    notifyRefundTeam: () => Promise<undefined>;
    issueDeliveryCode: () => Promise<undefined>;
    enrichDelivery: (d: {
      id: string;
    }) => Promise<{ id: string; unlocked: boolean }>;
    notifyOwnerAndTeam: () => Promise<undefined>;
    auditActorName: () => Promise<string>;
  };
  const s = Object.create(CommerceService.prototype) as CommerceSvc;
  s.ds = mockDs(actor, {
    transaction: (cb: (em: Em) => Promise<unknown>) =>
      Promise.resolve(
        cb({
          findOne: (e: { name: string }) =>
            Promise.resolve(
              e.name === 'Order'
                ? { id: ROW, vendorId: rowVendor, stockRestored: true }
                : e.name === 'Delivery'
                  ? {
                      id: ROW,
                      orderId: ROW,
                      status: deliveryStatus,
                      groupOrderIds: [ROW],
                    }
                  : null,
            ),
          find: () => Promise.resolve([]),
          delete: jest.fn(() => Promise.resolve({})),
          getRepository: () => ({
            delete: jest.fn(() => Promise.resolve({ affected: 1 })),
          }),
          create: (_e: unknown, x: Row) => x,
          query: jest.fn(() => Promise.resolve([])),
          save: jest.fn((x: Row) => Promise.resolve(x)),
        }),
      ),
    createQueryRunner: () => ({
      connect: () => Promise.resolve(undefined),
      startTransaction: () => Promise.resolve(undefined),
      rollbackTransaction: () => Promise.resolve(undefined),
      release: () => Promise.resolve(undefined),
      isTransactionActive: true,
      manager: {
        createQueryBuilder: () => ({
          update: () => ({
            set: () => ({
              where: () => ({
                execute: () => Promise.resolve({ affected: 0 }),
              }),
            }),
          }),
        }),
        findOne: () =>
          Promise.resolve({
            id: ROW,
            vendorId: rowVendor,
            userId: 'u-cust',
            status: 'approved',
          }),
      },
    }),
  });
  s.orders = {
    findOne: () =>
      Promise.resolve({
        id: ROW,
        vendorId: rowVendor,
        orderNumber: 'O1',
        stockRestored: true,
        deliveryGroupId: null,
      }),
    find: () => Promise.resolve([{ id: ROW, vendorId: rowVendor }]),
  };
  s.bookings = {
    findOne: () =>
      Promise.resolve({
        id: ROW,
        vendorId: rowVendor,
        bookingNumber: 'BK1',
        resourceId: null,
        productId: null,
        date: '2026-12-20',
        startTime: '10:00',
      }),
    remove: jest.fn(() => Promise.resolve(undefined)),
  };
  s.deliveries = {
    findOne: () =>
      Promise.resolve({
        id: ROW,
        orderId: ROW,
        status: deliveryStatus,
        groupOrderIds: [ROW],
        courierId: null,
        deliveryCodeLockedAt: new Date(),
        deliveryCodeAttempts: 5,
      }),
    remove: jest.fn(() => Promise.resolve(undefined)),
    save: jest.fn((x: Row) => Promise.resolve(x)),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
  };
  s.refunds = {
    findOne: () =>
      Promise.resolve({
        id: ROW,
        vendorId: rowVendor,
        userId: 'u-cust',
        status: 'pending',
        requestNumber: 'R1',
        amount: 50,
        ruleLabelAr: 'قاعدة',
      }),
    update: jest.fn(() => Promise.resolve({ affected: 1 })),
  };
  s.vendors = {
    findOne: (q?: RepoQuery) =>
      Promise.resolve({
        id: q?.where?.id,
        ownerId: 'u-owner',
        nameAr: 'نشاط',
      }),
    find: () =>
      Promise.resolve(
        rowVendor
          ? [{ id: rowVendor, ownerId: 'u-owner', nameAr: 'نشاط' }]
          : [],
      ),
  };
  s.users = { findOne: () => Promise.resolve({ id: EMP, fullName: 'موظف' }) };
  s.receipts = { delete: jest.fn(() => Promise.resolve({})) };
  s.notifications = {
    createQueryBuilder: () => {
      type Qb = {
        delete: () => Qb;
        where: () => Qb;
        execute: () => Promise<Record<string, unknown>>;
      };
      const qb: Qb = {
        delete: () => qb,
        where: () => qb,
        execute: () => Promise.resolve({}),
      };
      return qb;
    },
  };
  s.audit = auditRepo();
  s.stockWatch = { noteStockChange: () => Promise.resolve(undefined) };
  s.presentRefund = (r: { id: string; status: string }) =>
    Promise.resolve({ id: r.id, status: r.status });
  s.merchantNameOf = () => Promise.resolve('نشاط');
  s.notify = () => Promise.resolve(undefined);
  s.notifyRefundTeam = () => Promise.resolve(undefined);
  s.issueDeliveryCode = () => Promise.resolve(undefined);
  s.enrichDelivery = (d: { id: string }) =>
    Promise.resolve({ id: d.id, unlocked: true });
  s.notifyOwnerAndTeam = () => Promise.resolve(undefined);
  s.auditActorName = () => Promise.resolve('موظف');
  return s;
}

describe('commerce deletes: team grant on row vendor only', () => {
  it('deleteOrder: team@A passes on A, 403 on B; owner/delegate pass on B', async () => {
    await expect(
      commerce('team', A).deleteOrder(ROW, user),
    ).resolves.toMatchObject({ deleted: true });
    await expect(commerce('team', B).deleteOrder(ROW, user)).rejects.toThrow(
      /403|للمالك|نشاطه/,
    );
    await expect(
      commerce('nobody', A).deleteOrder(ROW, user),
    ).rejects.toBeTruthy();
    await expect(
      commerce('owner', B).deleteOrder(ROW, user),
    ).resolves.toMatchObject({ deleted: true });
    await expect(
      commerce('delegate', B).deleteOrder(ROW, user),
    ).resolves.toMatchObject({ deleted: true });
  });
  it('deleteBooking: team@A passes on A, 403 on B', async () => {
    await expect(
      commerce('team', A).deleteBooking(ROW, user),
    ).resolves.toMatchObject({ deleted: true });
    await expect(
      commerce('team', B).deleteBooking(ROW, user),
    ).rejects.toBeTruthy();
    await expect(
      commerce('delegate', B).deleteBooking(ROW, user),
    ).resolves.toMatchObject({ deleted: true });
  });
  it('deleteDelivery + unlockDeliveryCode: team@A passes, other activity 403', async () => {
    await expect(
      commerce('team', A).deleteDelivery(ROW, user),
    ).resolves.toMatchObject({ deleted: true });
    await expect(
      commerce('team', B).deleteDelivery(ROW, user),
    ).rejects.toBeTruthy();
    // Unlock only a LIVE job (gap-ops D): accepted, not pending —
    // delete above keeps the pending fixture (accepted = courier
    // carrying it, undeletable).
    await expect(
      commerce('team', A, 'accepted').unlockDeliveryCode(ROW, user),
    ).resolves.toMatchObject({ unlocked: true });
    await expect(
      commerce('team', B, 'accepted').unlockDeliveryCode(ROW, user),
    ).rejects.toBeTruthy();
    await expect(
      commerce('owner', B, 'accepted').unlockDeliveryCode(ROW, user),
    ).resolves.toMatchObject({ unlocked: true });
  });
});

describe('refunds approve/reject: team grant on refund vendor only', () => {
  it('rejectRefund: team@A passes, team on B 403, delegate passes', async () => {
    await expect(
      commerce('team', A).rejectRefund(ROW, user, 'سبب'),
    ).resolves.toMatchObject({ status: 'rejected' });
    await expect(
      commerce('team', B).rejectRefund(ROW, user, 'سبب'),
    ).rejects.toBeTruthy();
    await expect(
      commerce('delegate', B).rejectRefund(ROW, user, 'سبب'),
    ).resolves.toMatchObject({ status: 'rejected' });
  });
  it('approveRefund: other-activity team 403 before any claim; own passes the gate (idempotent read)', async () => {
    await expect(
      commerce('team', B).approveRefund(ROW, user),
    ).rejects.toBeTruthy();
    await expect(
      commerce('team', A).approveRefund(ROW, user),
    ).resolves.toMatchObject({ status: 'approved' });
    await expect(
      commerce('owner', B).approveRefund(ROW, user),
    ).resolves.toMatchObject({ status: 'approved' });
  });
  it('rejectCashProof: team@A passes, B 403', async () => {
    const ok = commerce('team', A);
    ok.refunds.findOne = () =>
      Promise.resolve({
        id: ROW,
        vendorId: A,
        userId: 'u-cust',
        status: 'cash_pending_admin',
        requestNumber: 'R1',
      });
    await expect(ok.rejectCashProof(ROW, user)).resolves.toBeTruthy();
    const no = commerce('team', B);
    no.refunds.findOne = () =>
      Promise.resolve({
        id: ROW,
        vendorId: B,
        userId: 'u-cust',
        status: 'cash_pending_admin',
        requestNumber: 'R1',
      });
    await expect(no.rejectCashProof(ROW, user)).rejects.toBeTruthy();
  });
});

function coupons(actor: Actor, couponVendor: string | null) {
  const repo = {
    findOne: (q?: RepoQuery) =>
      Promise.resolve(
        q?.where?.id
          ? {
              id: ROW,
              code: 'X10',
              type: 'pct',
              value: 10,
              active: true,
              vendorId: couponVendor,
            }
          : null,
      ),
    create: (x: Row) => ({ id: ROW, ...x }),
    save: jest.fn((x: Row) => Promise.resolve(x)),
    remove: jest.fn(() => Promise.resolve(undefined)),
  };
  const vendors = {
    findOne: (q?: RepoQuery) => Promise.resolve({ id: q?.where?.id }),
  };
  const users = {
    findOne: () =>
      Promise.resolve({
        id: EMP,
        role: actor === 'owner' ? 'admin' : 'customer',
        fullName: 'موظف',
      }),
  };
  return new CouponsService(
    repo as never,
    vendors as never,
    users as never,
    auditRepo() as never,
    {
      findOne: () => Promise.resolve(null),
      save: (x: unknown) => Promise.resolve(x),
      create: (x: unknown) => x,
    } as never,
    mockDs(actor) as never,
  );
}

describe('coupons create/update/remove: team grant, no reassignment', () => {
  it('create: team creates for A only; platform/other 403; owner+delegate platform ok', async () => {
    const dto = { code: 'A10', type: 'pct' as const, value: 10 };
    await expect(
      coupons('team', A).create({ ...dto, vendorId: A }, user),
    ).resolves.toMatchObject({ vendorId: A });
    await expect(
      coupons('team', A).create({ ...dto }, user),
    ).rejects.toBeTruthy();
    await expect(
      coupons('team', A).create({ ...dto, vendorId: B }, user),
    ).rejects.toBeTruthy();
    await expect(
      coupons('owner', null).create({ ...dto }, user),
    ).resolves.toMatchObject({ vendorId: null });
    await expect(
      coupons('delegate', null).create({ ...dto }, user),
    ).resolves.toMatchObject({ vendorId: null });
  });
  it('update: team edits A in place; reassign to B/platform 403; delegate may reassign', async () => {
    await expect(
      coupons('team', A).update(ROW, { value: 20 }, user),
    ).resolves.toMatchObject({ value: 20 });
    await expect(
      coupons('team', A).update(ROW, { vendorId: A, value: 20 }, user),
    ).resolves.toBeTruthy();
    await expect(
      coupons('team', A).update(ROW, { vendorId: B }, user),
    ).rejects.toThrow(/نقل الكوبون/);
    await expect(
      coupons('team', A).update(ROW, { vendorId: null }, user),
    ).rejects.toThrow(/نقل الكوبون/);
    await expect(
      coupons('team', B).update(ROW, { value: 20 }, user),
    ).rejects.toBeTruthy();
    await expect(
      coupons('team', null).update(ROW, { value: 20 }, user),
    ).rejects.toBeTruthy();
    await expect(
      coupons('delegate', A).update(ROW, { vendorId: B }, user),
    ).resolves.toMatchObject({ vendorId: B });
    await expect(
      coupons('scoped', A).update(ROW, { vendorId: null }, user),
    ).rejects.toThrow(/نقل الكوبون/);
  });
  it('remove: team removes A coupon; platform/other 403; owner removes platform', async () => {
    await expect(coupons('team', A).remove(ROW, user)).resolves.toMatchObject({
      deleted: true,
    });
    await expect(coupons('team', null).remove(ROW, user)).rejects.toBeTruthy();
    await expect(coupons('team', B).remove(ROW, user)).rejects.toBeTruthy();
    await expect(
      coupons('owner', null).remove(ROW, user),
    ).resolves.toMatchObject({ deleted: true });
  });
});

describe('reviews / service-requests delete: team grant on row vendor only', () => {
  function reviews(actor: Actor, vendorId: string | null) {
    type ReviewsSvc = Omit<
      ReviewsService,
      'ds' | 'reviews' | 'users' | 'audit' | 'recomputeVendorRating'
    > & {
      ds: Ds;
      reviews: RepoStub;
      users: RepoStub;
      audit: ReturnType<typeof auditRepo>;
      recomputeVendorRating: () => Promise<Record<string, unknown>>;
    };
    const s = Object.create(ReviewsService.prototype) as ReviewsSvc;
    s.ds = mockDs(actor);
    s.reviews = {
      findOne: () =>
        Promise.resolve({ id: ROW, vendorId, userId: 'u-cust', stars: 1 }),
      remove: jest.fn(() => Promise.resolve(undefined)),
    };
    s.users = { findOne: () => Promise.resolve({ id: EMP, fullName: 'موظف' }) };
    s.audit = auditRepo();
    s.recomputeVendorRating = () => Promise.resolve({});
    return s;
  }
  it('deleteReview: team@A 403 (P1-4 conflict); courier review + other activity 403; owner passes', async () => {
    await expect(
      reviews('team', A).deleteReview(ROW, user),
    ).rejects.toBeTruthy();
    await expect(
      reviews('team', null).deleteReview(ROW, user),
    ).rejects.toBeTruthy();
    await expect(
      reviews('team', B).deleteReview(ROW, user),
    ).rejects.toBeTruthy();
    await expect(
      reviews('owner', null).deleteReview(ROW, user),
    ).resolves.toMatchObject({ deleted: true });
  });
  function srs(actor: Actor, vendorId: string | null) {
    type SrsSvc = Omit<
      ServiceRequestsService,
      'ds' | 'requests' | 'users' | 'audit'
    > & {
      ds: Ds;
      requests: RepoStub;
      users: RepoStub;
      audit: ReturnType<typeof auditRepo>;
    };
    const s = Object.create(ServiceRequestsService.prototype) as SrsSvc;
    s.ds = mockDs(actor, {
      transaction: (cb: (em: Em) => Promise<unknown>) =>
        Promise.resolve(
          cb({
            findOne: () =>
              Promise.resolve({
                id: ROW,
                vendorId,
                userId: 'u-cust',
                requestNumber: 'SR1',
                type: 'سباكة',
                status: 'pending',
                bookingId: null,
              }),
            getRepository: () => ({
              delete: jest.fn(() => Promise.resolve({})),
            }),
            create: (_e: unknown, x: Row) => x,
            save: jest.fn((x: Row) => Promise.resolve(x)),
          }),
        ),
    });
    s.requests = {
      findOne: () =>
        Promise.resolve({
          id: ROW,
          vendorId,
          requestNumber: 'SR1',
          type: 'سباكة',
          status: 'pending',
        }),
    };
    s.users = { findOne: () => Promise.resolve({ id: EMP, fullName: 'موظف' }) };
    s.audit = auditRepo();
    return s;
  }
  it('deleteServiceRequest: team@A passes; broadcast + other activity 403', async () => {
    await expect(
      srs('team', A).deleteServiceRequest(ROW, user),
    ).resolves.toMatchObject({ deleted: true });
    await expect(
      srs('team', null).deleteServiceRequest(ROW, user),
    ).rejects.toBeTruthy();
    await expect(
      srs('team', B).deleteServiceRequest(ROW, user),
    ).rejects.toBeTruthy();
    await expect(
      srs('delegate', null).deleteServiceRequest(ROW, user),
    ).resolves.toMatchObject({ deleted: true });
  });
});

describe('ads review/update/delete: team grant on ad vendor only', () => {
  function ops(actor: Actor, vendorId: string | null) {
    type OpsSvc = Omit<
      OpsService,
      | 'ds'
      | 'ads'
      | 'adPayments'
      | 'adReceipts'
      | 'vendors'
      | 'isFreeListing'
      | 'log'
      | 'notify'
    > & {
      ds: Ds;
      ads: RepoStub;
      adPayments: RepoStub;
      adReceipts: RepoStub;
      vendors: RepoStub;
      isFreeListing: () => Promise<boolean>;
      log: () => Promise<undefined>;
      notify: () => Promise<undefined>;
    };
    const s = Object.create(OpsService.prototype) as OpsSvc;
    s.ds = mockDs(actor);
    s.ads = {
      findOne: () =>
        Promise.resolve({
          id: ROW,
          vendorId,
          createdById: 'u-other',
          status: 'pending',
          paidAmount: null,
          receiptNumber: null,
          paymentStatus: 'unpaid',
          startsAt: null,
          endsAt: null,
          titleAr: 'إعلان',
          price: 0,
        }),
      update: jest.fn(() => Promise.resolve({ affected: 1 })),
      save: jest.fn((x: Row) => Promise.resolve(x)),
      remove: jest.fn(() => Promise.resolve(undefined)),
    };
    s.adPayments = {
      find: jest.fn(() => Promise.resolve([])),
      remove: jest.fn(() => Promise.resolve(undefined)),
    };
    s.adReceipts = { delete: jest.fn(() => Promise.resolve({})) };
    s.vendors = {
      findOne: (q?: RepoQuery) =>
        Promise.resolve(
          q?.where?.id
            ? { id: q.where.id, ownerId: 'u-owner', nameAr: 'نشاط' }
            : null,
        ),
    };
    s.isFreeListing = () => Promise.resolve(true);
    s.log = () => Promise.resolve(undefined);
    s.notify = () => Promise.resolve(undefined);
    return s;
  }
  it('reviewAd: team@A reviews A ad; B/vendor-less 403; owner/delegate pass', async () => {
    await expect(
      ops('team', A).reviewAd(ROW, user, 'approved'),
    ).resolves.toMatchObject({ status: 'approved' });
    await expect(
      ops('team', B).reviewAd(ROW, user, 'approved'),
    ).rejects.toBeTruthy();
    await expect(
      ops('team', null).reviewAd(ROW, user, 'approved'),
    ).rejects.toBeTruthy();
    await expect(
      ops('owner', B).reviewAd(ROW, user, 'approved'),
    ).resolves.toBeTruthy();
    await expect(
      ops('delegate', B).reviewAd(ROW, user, 'approved'),
    ).resolves.toBeTruthy();
  });
  it('updateAd/deleteAd: team@A passes, B 403', async () => {
    await expect(
      ops('team', A).updateAd(ROW, user, { titleAr: 'جديد' }),
    ).resolves.toMatchObject({ titleAr: 'جديد' });
    await expect(
      ops('team', B).updateAd(ROW, user, { titleAr: 'جديد' }),
    ).rejects.toBeTruthy();
    await expect(ops('team', A).deleteAd(ROW, user)).resolves.toMatchObject({
      deleted: true,
    });
    await expect(ops('team', B).deleteAd(ROW, user)).rejects.toBeTruthy();
  });
});

describe('people: cancelInvitation step-up + companies list', () => {
  function people(actor: Actor, stepUpFresh: boolean) {
    type PeopleSvc = Omit<
      PeopleService,
      | 'ds'
      | 'vendors'
      | 'notify'
      | 'companies'
      | 'couriers'
      | 'getDeliveryCompanyBilling'
    > & {
      ds: Ds;
      vendors: RepoStub;
      notify: () => Promise<undefined>;
      companies: RepoStub;
      couriers: RepoStub;
      getDeliveryCompanyBilling: () => Promise<{
        billable: boolean;
        totals: { balance: number; paid: number };
      }>;
    };
    const s = Object.create(PeopleService.prototype) as PeopleSvc;
    s.ds = mockDs(actor, {
      query: () =>
        Promise.resolve([
          {
            authTimeAt: stepUpFresh
              ? new Date()
              : new Date(Date.now() - 24 * 3600 * 1000),
            stepUpRequired: !stepUpFresh,
            revokedAt: null,
            expiresAt: null,
            createdAt: new Date(),
            lastUsedAt: new Date(),
            userRole: 'customer',
          },
        ]),
      transaction: (cb: (em: Em) => Promise<unknown>) =>
        Promise.resolve(
          cb({
            findOne: () =>
              Promise.resolve({
                id: ROW,
                vendorId: A,
                inviteeUserId: 'u-invitee',
                role: 'staff',
                permissions: [],
                permissionWindows: [],
                status: 'pending',
              }),
            save: jest.fn((x: Row) => Promise.resolve(x)),
            create: (_e: unknown, x: Row) => x,
          }),
        ),
    });
    s.vendors = {
      findOne: () =>
        Promise.resolve({
          id: A,
          ownerId: EMP,
          nameAr: 'نشاطي',
          activityFrozen: false,
        }),
    };
    s.notify = () => Promise.resolve(undefined);
    s.companies = {
      find: () =>
        Promise.resolve([
          {
            id: 'c-a',
            name: 'شركة أ',
            vendorId: A,
            ownerUserId: 'u-owner',
            subscriptionAmountMonthly: 100,
            commissionPercent: 5,
          },
          {
            id: 'c-b',
            name: 'شركة ب',
            vendorId: B,
            ownerUserId: 'u-owner',
            subscriptionAmountMonthly: 100,
            commissionPercent: 5,
          },
          {
            id: 'c-p',
            name: 'شركة منصة',
            vendorId: null,
            ownerUserId: null,
            subscriptionAmountMonthly: 100,
            commissionPercent: 5,
          },
        ]),
    };
    s.couriers = { count: () => Promise.resolve(2) };
    s.getDeliveryCompanyBilling = () =>
      Promise.resolve({
        billable: true,
        totals: { balance: 10, paid: 5 },
      });
    return s;
  }
  it('cancelInvitation: stale session STEP_UP_REQUIRED, fresh passes', async () => {
    await expect(
      people('activityOwner', false).cancelInvitation(A, user, ROW),
    ).rejects.toThrow(/STEP_UP_REQUIRED/);
    await expect(
      people('activityOwner', true).cancelInvitation(A, user, ROW),
    ).resolves.toMatchObject({ status: 'cancelled' });
  });
  it('companies list: subscriptions.manage delegate reads all; scoped confined; nobody 403', async () => {
    const delegateRows = await people(
      'delegate',
      true,
    ).listDeliveryCompaniesAdmin(user);
    expect(delegateRows.map((r) => r.id)).toEqual(['c-a', 'c-b', 'c-p']);
    const scopedRows = await people('scoped', true).listDeliveryCompaniesAdmin(
      user,
    );
    expect(scopedRows.map((r) => r.id)).toEqual(['c-a']);
    const ownerRows = await people('owner', true).listDeliveryCompaniesAdmin(
      user,
    );
    expect(ownerRows).toHaveLength(3);
    await expect(
      people('nobody', true).listDeliveryCompaniesAdmin(user),
    ).rejects.toBeTruthy();
    await expect(
      people('team', true).listDeliveryCompaniesAdmin(user),
    ).rejects.toBeTruthy();
  });
});
