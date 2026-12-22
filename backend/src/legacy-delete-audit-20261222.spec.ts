// Legacy delete adversarial audit (2026-12-22) — money/race guards on
// the non-phrase legacy DELETE paths, same pattern as app e2e pins:
// a guard read outside the delete transaction must be re-proven
// under the row lock, and paid money history must never hard-delete.
// Synthetic rows only; real service methods, mocked repositories.
import { ConflictException } from '@nestjs/common';
import { CommerceService } from './commerce/commerce.module';
import { OpsService } from './ops/ops.module';
import { PeopleService } from './people/people.module';
import { ServiceRequestsService } from './service-requests/service-requests.module';
import {
  AdCampaign,
  AuditLog,
  Booking,
  Delivery,
  Order,
  PaymentReceipt,
  PlanPriceHistory,
  RefundRequest,
  ServiceRequest,
  ServiceRequestQuote,
  Subscription,
  SubscriptionPayment,
  SubscriptionPaymentReceipt,
  SubscriptionPlan,
  SupportTicket,
  TicketInternalNote,
  TicketReply,
  User,
} from './entities';
import { DEFAULT_PLATFORM_OWNER_EMAIL } from './rbac';

type Row = Record<string, unknown> & { id?: string };
type Svc = Record<string, unknown>;

const OWNER = '11111111-1111-4111-8111-111111111111';
const TARGET = '22222222-2222-4222-8222-222222222222';
const VENDOR = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const actor = { id: OWNER, sub: OWNER, role: 'admin', sid: 'sid-1' };
const ownerRow = {
  id: OWNER,
  role: 'admin',
  email: DEFAULT_PLATFORM_OWNER_EMAIL,
  fullName: 'Ahmed',
  status: 'active',
  customRoleId: null,
  scopeVendorId: null,
  customRoleExpiresAt: null,
  statusExpiresAt: null,
};
const sessionRow = {
  authTimeAt: new Date(),
  stepUpRequired: false,
  revokedAt: null,
  expiresAt: null,
  createdAt: new Date(),
  lastUsedAt: new Date(),
  userRole: 'admin',
};

/** In-memory tx fake: locked reads return the CURRENT (flipped) row,
 *  deletes/removes/audits are recorded so a refused delete can prove
 *  it touched nothing. */
function makeTx(opts: {
  locked?: Map<unknown, Row | null>;
  repos?: Map<unknown, Row>;
}) {
  const deleted: Array<[unknown, unknown]> = [];
  const removed: unknown[] = [];
  const audits: Row[] = [];
  const repoFor = (entity: unknown): Row => {
    const base = opts.repos?.get(entity) ?? {};
    return {
      findOne: () => Promise.resolve(opts.locked?.get(entity) ?? null),
      find: () => Promise.resolve([]),
      count: () => Promise.resolve(0),
      ...base,
      delete: (criteria: unknown) => {
        deleted.push([entity, criteria]);
        return Promise.resolve({ affected: 1 });
      },
      remove: (row: unknown) => {
        removed.push(row);
        return Promise.resolve(row);
      },
      create: (x: Row) => x,
      save: (x: Row) => {
        if (entity === AuditLog) audits.push(x);
        return Promise.resolve(x);
      },
    };
  };
  const tx = {
    findOne: (entity: unknown) =>
      Promise.resolve(opts.locked?.get(entity) ?? null),
    find: () => Promise.resolve([]),
    getRepository: repoFor,
    delete: (entity: unknown, criteria: unknown) => {
      deleted.push([entity, criteria]);
      return Promise.resolve({ affected: 1 });
    },
    remove: (entityOrRow: unknown, maybeRow?: unknown) => {
      removed.push(maybeRow ?? entityOrRow);
      return Promise.resolve(maybeRow ?? entityOrRow);
    },
    create: (_entity: unknown, x: Row) => x,
    save: (entityOrRow: unknown, maybeRow?: Row) => {
      const row = maybeRow ?? (entityOrRow as Row);
      audits.push(row);
      return Promise.resolve(row);
    },
    query: () => Promise.resolve([]),
    createQueryBuilder: () => {
      const qb: Row = {};
      qb.delete = () => qb;
      qb.from = () => qb;
      qb.where = () => qb;
      qb.execute = () => Promise.resolve({ affected: 1 });
      return qb;
    },
  };
  return { tx, deleted, removed, audits };
}

function makeDs(tx: unknown, repos?: Map<unknown, Row>) {
  return {
    transaction: (cb: (t: unknown) => Promise<unknown>) => cb(tx),
    getRepository: (entity: unknown) => ({
      findOne: () => Promise.resolve(entity === User ? ownerRow : null),
      find: () => Promise.resolve([]),
      count: () => Promise.resolve(0),
      create: (x: Row) => x,
      save: (x: Row) => Promise.resolve(x),
      delete: () => Promise.resolve({ affected: 1 }),
      ...(repos?.get(entity) ?? {}),
    }),
    query: (sql: string) =>
      Promise.resolve(sql.includes('auth_sessions') ? [sessionRow] : []),
  };
}

function baseSvc(proto: object): Svc {
  const svc = Object.create(proto) as Svc;
  svc.assertOwner = () => Promise.resolve(undefined);
  svc.audit = {
    create: (x: Row) => x,
    save: jest.fn((x: Row) => Promise.resolve(x)),
  };
  svc.users = { findOne: () => Promise.resolve(ownerRow) };
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  return svc;
}

describe('legacy delete: subscription money history', () => {
  it('paid subscription (ledger row > 0) is 409 and nothing deletes', async () => {
    const svc = baseSvc(PeopleService.prototype);
    const sub = {
      id: TARGET,
      vendorId: VENDOR,
      planId: OTHER,
      status: 'active',
    };
    svc.subs = { findOne: () => Promise.resolve(sub) };
    const { tx, deleted, audits } = makeTx({
      locked: new Map([[Subscription, sub]]),
      repos: new Map([
        [
          SubscriptionPayment,
          {
            find: () =>
              Promise.resolve([
                { id: OTHER, amount: 500, kind: 'subscription' },
              ]),
          },
        ],
        [SubscriptionPaymentReceipt, { find: () => Promise.resolve([]) }],
      ]),
    });
    // Pre-fix path deletes payments by subscriptionId unconditionally;
    // give it the same ledger through the outer repos too.
    svc.ds = makeDs(tx);
    const del = (
      svc.deleteSubscription as (id: string, u: typeof actor) => Promise<Row>
    ).bind(svc);
    await expect(del(TARGET, actor)).rejects.toBeInstanceOf(ConflictException);
    expect(deleted).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('pending dues receipt is 409 (evidence of money in flight)', async () => {
    const svc = baseSvc(PeopleService.prototype);
    const sub = {
      id: TARGET,
      vendorId: VENDOR,
      planId: OTHER,
      status: 'active',
    };
    svc.subs = { findOne: () => Promise.resolve(sub) };
    const { tx, deleted } = makeTx({
      locked: new Map([[Subscription, sub]]),
      repos: new Map([
        [SubscriptionPayment, { find: () => Promise.resolve([]) }],
        [
          SubscriptionPaymentReceipt,
          {
            find: () =>
              Promise.resolve([{ id: OTHER, amount: 500, status: 'pending' }]),
          },
        ],
      ]),
    });
    svc.ds = makeDs(tx);
    const del = (
      svc.deleteSubscription as (id: string, u: typeof actor) => Promise<Row>
    ).bind(svc);
    await expect(del(TARGET, actor)).rejects.toBeInstanceOf(ConflictException);
    expect(deleted).toEqual([]);
  });

  it('unpaid subscription still deletes, audit inside the same tx', async () => {
    const svc = baseSvc(PeopleService.prototype);
    const sub = {
      id: TARGET,
      vendorId: VENDOR,
      planId: OTHER,
      status: 'active',
    };
    svc.subs = { findOne: () => Promise.resolve(sub) };
    const { tx, deleted, audits } = makeTx({
      locked: new Map([[Subscription, sub]]),
      repos: new Map([
        [SubscriptionPayment, { find: () => Promise.resolve([]) }],
        [
          SubscriptionPaymentReceipt,
          {
            find: () =>
              Promise.resolve([{ id: OTHER, amount: 500, status: 'rejected' }]),
          },
        ],
      ]),
    });
    svc.ds = makeDs(tx);
    const del = (
      svc.deleteSubscription as (id: string, u: typeof actor) => Promise<Row>
    ).bind(svc);
    const out = await del(TARGET, actor);
    expect(out.deleted).toBe(true);
    expect(deleted.map(([e]) => e)).toContain(Subscription);
    expect(audits.map((a) => a.action)).toContain('subscription.deleted');
  });
});

describe('legacy delete: plan reference race + price history', () => {
  it('subscription landing after the pre-check blocks plan delete', async () => {
    const svc = baseSvc(PeopleService.prototype);
    const plan = {
      id: TARGET,
      nameAr: 'باقة',
      priceMonthly: 100,
      categoryId: null,
    };
    svc.plans = {
      findOne: () => Promise.resolve(plan),
      remove: jest.fn((x: Row) => Promise.resolve(x)),
    };
    svc.subs = { count: () => Promise.resolve(0) };
    const { tx, deleted, removed } = makeTx({
      locked: new Map([[SubscriptionPlan, plan]]),
      repos: new Map([[Subscription, { count: () => Promise.resolve(1) }]]),
    });
    svc.ds = makeDs(tx);
    const del = (
      svc.deletePlan as (id: string, u: typeof actor) => Promise<Row>
    ).bind(svc);
    await expect(del(TARGET, actor)).rejects.toBeInstanceOf(ConflictException);
    expect(removed).toEqual([]);
    expect(deleted).toEqual([]);
    expect((svc.plans as { remove: jest.Mock }).remove).not.toHaveBeenCalled();
  });

  it('unused plan deletes with its price history, audit in tx', async () => {
    const svc = baseSvc(PeopleService.prototype);
    const plan = {
      id: TARGET,
      nameAr: 'باقة',
      priceMonthly: 100,
      categoryId: null,
    };
    svc.plans = {
      findOne: () => Promise.resolve(plan),
      remove: jest.fn((x: Row) => Promise.resolve(x)),
    };
    svc.subs = { count: () => Promise.resolve(0) };
    const { tx, deleted, audits } = makeTx({
      locked: new Map([[SubscriptionPlan, plan]]),
      repos: new Map([[Subscription, { count: () => Promise.resolve(0) }]]),
    });
    svc.ds = makeDs(tx);
    const del = (
      svc.deletePlan as (id: string, u: typeof actor) => Promise<Row>
    ).bind(svc);
    const out = await del(TARGET, actor);
    expect(out.deleted).toBe(true);
    expect(deleted.map(([e]) => e)).toContain(PlanPriceHistory);
    expect(audits.map((a) => a.action)).toContain('plan.deleted');
  });
});

describe('legacy delete: service-request confirm race', () => {
  it('request confirmed after the pre-check is 409 under the lock', async () => {
    const svc = baseSvc(ServiceRequestsService.prototype);
    const open = {
      id: TARGET,
      requestNumber: 'SR-1',
      type: 'سباكة',
      status: 'open',
      vendorId: VENDOR,
      userId: OTHER,
      bookingId: null,
    };
    svc.requests = { findOne: () => Promise.resolve(open) };
    const { tx, deleted } = makeTx({
      locked: new Map([
        [ServiceRequest, { ...open, status: 'confirmed', bookingId: OTHER }],
      ]),
    });
    svc.ds = makeDs(tx);
    const del = (
      svc.deleteServiceRequest as (id: string, u: typeof actor) => Promise<Row>
    ).bind(svc);
    await expect(del(TARGET, actor)).rejects.toBeInstanceOf(ConflictException);
    expect(deleted).toEqual([]);
  });
});

describe('legacy delete: delivery accept race', () => {
  it('courier accepting after the pre-check blocks delivery delete', async () => {
    const svc = baseSvc(CommerceService.prototype);
    const pending = {
      id: TARGET,
      orderId: OTHER,
      status: 'pending',
      groupOrderIds: [OTHER],
    };
    svc.deliveries = {
      findOne: () => Promise.resolve(pending),
      remove: jest.fn((x: Row) => Promise.resolve(x)),
    };
    svc.orders = {
      findOne: () =>
        Promise.resolve({ id: OTHER, vendorId: VENDOR, status: 'confirmed' }),
    };
    const { tx, removed, audits } = makeTx({
      locked: new Map([
        [Delivery, { ...pending, status: 'picked_up' }],
        [Order, { id: OTHER, vendorId: VENDOR, status: 'confirmed' }],
      ]),
    });
    svc.ds = makeDs(tx);
    const del = (
      svc.deleteDelivery as (id: string, u: typeof actor) => Promise<Row>
    ).bind(svc);
    await expect(del(TARGET, actor)).rejects.toBeInstanceOf(ConflictException);
    expect(removed).toEqual([]);
    expect(audits).toEqual([]);
    expect(
      (svc.deliveries as { remove: jest.Mock }).remove,
    ).not.toHaveBeenCalled();
  });
});

describe('legacy delete: receipt parent-live race', () => {
  it('order going live after the pre-check blocks receipt delete', async () => {
    const svc = baseSvc(CommerceService.prototype);
    const receipt = {
      id: TARGET,
      status: 'pending',
      kind: 'order',
      orderId: OTHER,
      bookingId: null,
      adId: null,
      vendorId: VENDOR,
      userId: OTHER,
      receiptPhotoUrl: null,
    };
    svc.receipts = {
      findOne: () => Promise.resolve(receipt),
      remove: jest.fn((x: Row) => Promise.resolve(x)),
    };
    svc.orders = {
      findOne: () =>
        Promise.resolve({
          id: OTHER,
          status: 'cancelled',
          paymentStatus: 'paid',
        }),
    };
    svc.bookings = { findOne: () => Promise.resolve(null) };
    svc.uploads = { removeObject: jest.fn(() => Promise.resolve(undefined)) };
    const { tx, removed } = makeTx({
      locked: new Map([
        [PaymentReceipt, receipt],
        [
          Order,
          {
            id: OTHER,
            status: 'confirmed',
            paymentStatus: 'receipt_submitted',
          },
        ],
        [Booking, null],
        [AdCampaign, null],
      ]),
    });
    svc.ds = makeDs(tx);
    const del = (
      svc.deleteReceipt as (id: string, u: typeof actor) => Promise<Row>
    ).bind(svc);
    await expect(del(TARGET, actor)).rejects.toBeInstanceOf(ConflictException);
    expect(removed).toEqual([]);
    expect(
      (svc.receipts as { remove: jest.Mock }).remove,
    ).not.toHaveBeenCalled();
  });
});

describe('legacy delete: ticket dispute race', () => {
  it('dispute opening after the pre-check blocks ticket delete', async () => {
    const svc = baseSvc(OpsService.prototype);
    const ticket = {
      id: TARGET,
      ticketNumber: 'T-1',
      type: 'support',
      status: 'open',
      disputeKind: null,
      disputeRefId: null,
    };
    svc.ticketOr404 = () => Promise.resolve(ticket);
    svc.refunds = { findOne: () => Promise.resolve(null) };
    const lockedTicket = {
      ...ticket,
      type: 'payment',
      disputeKind: 'refund',
      disputeRefId: OTHER,
    };
    const { tx, deleted } = makeTx({
      locked: new Map([[SupportTicket, lockedTicket]]),
      repos: new Map([
        [
          RefundRequest,
          {
            findOne: () => Promise.resolve({ id: OTHER, status: 'disputed' }),
          },
        ],
      ]),
    });
    svc.ds = makeDs(tx);
    const del = (
      svc.deleteTicket as (id: string, u: typeof actor) => Promise<Row>
    ).bind(svc);
    await expect(del(TARGET, actor)).rejects.toBeInstanceOf(ConflictException);
    expect(deleted).toEqual([]);
    void TicketReply;
    void TicketInternalNote;
    void ServiceRequestQuote;
  });
});
