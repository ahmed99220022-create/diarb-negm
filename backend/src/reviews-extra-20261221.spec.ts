// Reviews-extra adversarial fixes (2026-12-21) — 5 P1 + 8 P2.
// Service-level unit pins with in-memory fakes (no DB boot):
// dispute-marker separation, dispute close/delete freeze guards,
// assignee eligibility, review conflict-of-interest, wrongful-
// reject strike idempotency, ticket budgets/pagination/KPI SQL,
// reply semantics, and idempotency identity.
import { OpsService } from './ops/ops.module';
import { ReviewsService } from './reviews/reviews.module';
import { CommerceService } from './commerce/commerce.module';
import { TEAM_GRANTABLE_PERMISSIONS, validateTeamPermissions } from './rbac';
import type { AuthedUser } from './common';

type Row = Record<string, unknown>;
type MockFn = jest.Mock<Promise<unknown>, unknown[]>;
/** Fake service surface: real prototype + stubbed repos/methods. */
interface AnySvc {
  [key: string]: unknown;
  createTicket: (u: AuthedUser, d: Row) => Promise<Row>;
  assignTicket: (id: string, u: AuthedUser, a: string) => Promise<Row>;
  setTicketStatus: (id: string, u: AuthedUser, st: string) => Promise<Row>;
  deleteTicket: (id: string, u: AuthedUser) => Promise<Row>;
  reopenTicket: (id: string, u: AuthedUser) => Promise<Row>;
  addReply: (id: string, u: AuthedUser, d: Row) => Promise<Row>;
  listTickets: (u: AuthedUser, p?: Row) => Promise<Row[]>;
  ticketKpis: () => Promise<Row>;
  hasCompletedTransaction: (u: string, v: string) => Promise<boolean>;
  submitReview: (u: string, d: Row) => Promise<Row>;
  listReviews: (v: string, p?: Row) => Promise<Row>;
  openReceiptDispute: (
    k: string,
    id: string,
    u: AuthedUser,
    r?: string,
  ) => Promise<Row>;
  resolveReceiptDispute: (
    id: string,
    u: AuthedUser,
    up: boolean,
  ) => Promise<Row>;
  resolveRefundDispute: (
    id: string,
    u: AuthedUser,
    up: boolean,
  ) => Promise<Row>;
  recordWrongfulRejectStrike: (v: string, r: Row, a: string) => Promise<void>;
  tickets: { update: MockFn; findOne?: unknown };
  ds: { transaction: MockFn; query: MockFn };
  locked: Row;
  notifyAdmins: MockFn;
}

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';
const UUID3 = '33333333-3333-4333-8333-333333333333';
const VID = '44444444-4444-4444-8444-444444444444';
const RID = '55555555-5555-4555-8555-555555555555';
const statusOf = (e: unknown): number | undefined => {
  const o = e as { getStatus?: () => number; status?: number };
  return o?.getStatus?.() ?? o?.status;
};
const user = (id: string, role = 'customer'): AuthedUser =>
  ({ id, role, sub: id, phone: null }) as AuthedUser;

function opsSvc(over: Row = {}): AnySvc {
  const svc = Object.create(OpsService.prototype) as AnySvc;
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  svc.log = jest.fn(() => Promise.resolve(undefined));
  svc.hasPerm = () => Promise.resolve(true);
  svc.users = {
    findOne: (q: { where: { id: string } }) =>
      Promise.resolve({
        id: q.where.id,
        fullName: 'مستخدم',
        email: 'x@example.com',
        role: 'customer',
        status: 'active',
      }),
    find: () => Promise.resolve([]),
  };
  svc.orders = { findOne: () => Promise.resolve(null) };
  svc.bookings = { findOne: () => Promise.resolve(null) };
  svc.resources = { findOne: () => Promise.resolve(null) };
  svc.vendors = { findOne: () => Promise.resolve(null) };
  svc.team = { findOne: () => Promise.resolve(null) };
  svc.refunds = { findOne: () => Promise.resolve(null) };
  svc.ds = { query: () => Promise.resolve([]) };
  Object.assign(svc, over);
  return svc;
}
const ticketRow = (over: Row = {}): Row => ({
  id: UUID,
  ticketNumber: 'TK-1',
  subject: 'مشكلة',
  description: 'تفاصيل',
  type: 'other',
  category: null,
  priority: 'medium',
  status: 'new',
  assigneeId: null,
  createdById: 'cust-1',
  orderId: null,
  bookingId: null,
  disputeKind: null,
  disputeRefId: null,
  firstResponseAt: null,
  resolvedAt: null,
  closedAt: null,
  createdAt: new Date(),
  ...over,
});

describe('P1-1/P2-8/P2-4 createTicket', () => {
  function createSvc(prior: Row | null = null) {
    const rows: Row[] = prior ? [prior] : [];
    return opsSvc({
      tickets: {
        findOne: () => Promise.resolve(prior),
        create: (x: Row) => ({ ...x }),
        save: jest.fn((x: Row) => {
          const row = { ...x, id: `t-${rows.length + 1}` };
          rows.push(row);
          return Promise.resolve(row);
        }),
      },
    });
  }
  it('ordinary payment ticket is NOT a dispute ticket', async () => {
    const svc = createSvc();
    const t = await svc.createTicket(user('cust-1'), {
      type: 'payment',
      subject: 'مشكلة دفع',
    });
    expect(t.type).toBe('payment');
    expect(t.disputeKind).toBeNull();
    expect(t.disputeRefId).toBeNull();
  });
  it('same idempotency key with different type/priority/category -> 409', async () => {
    const prior = ticketRow({
      createdById: 'cust-1',
      subject: 'شكوى',
      description: undefined,
      type: 'other',
      priority: 'medium',
      category: undefined,
      idempotencyKey: 'ticket-key-0001',
    });
    for (const dto of [
      { subject: 'شكوى', type: 'payment', idempotencyKey: 'ticket-key-0001' },
      {
        subject: 'شكوى',
        priority: 'high',
        idempotencyKey: 'ticket-key-0001',
      },
      {
        subject: 'شكوى',
        category: 'suggestion',
        idempotencyKey: 'ticket-key-0001',
      },
    ]) {
      const svc = createSvc(prior);
      const err = await svc
        .createTicket(user('cust-1'), dto)
        .catch((e: unknown) => e);
      expect(statusOf(err)).toBe(409);
    }
  });
  it('urgent priority is budgeted per user', async () => {
    const svc = createSvc();
    for (let i = 0; i < 3; i++) {
      await svc.createTicket(user('cust-urgent'), {
        subject: `عاجل ${i}`,
        priority: 'urgent',
      });
    }
    const err = await svc
      .createTicket(user('cust-urgent'), {
        subject: 'عاجل رابع',
        priority: 'urgent',
      })
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(429);
  });
});

describe('P1-3 assignee eligibility', () => {
  function assignSvc(emp: Row, over: Row = {}) {
    const t = ticketRow({ orderId: UUID2 });
    return opsSvc({
      tickets: {
        findOne: () => Promise.resolve({ ...t }),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      users: {
        findOne: (q: { where: { id: string } }) =>
          Promise.resolve(
            q.where.id === emp.id
              ? emp
              : {
                  id: q.where.id,
                  fullName: 'x',
                  role: 'admin',
                  status: 'active',
                },
          ),
      },
      orders: {
        findOne: () =>
          Promise.resolve({ id: UUID2, userId: 'cust-1', vendorId: VID }),
      },
      vendors: {
        findOne: () => Promise.resolve({ id: VID, ownerId: 'vendor-owner' }),
      },
      ...over,
    });
  }
  it('plain customer assignee -> 403', async () => {
    const svc = assignSvc({ id: UUID3, role: 'customer', status: 'active' });
    const err = await svc
      .assignTicket(UUID, user('admin-1', 'admin'), UUID3)
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(403);
    expect(svc.tickets.update).not.toHaveBeenCalled();
  });
  it('creator assignee -> 403 even if admin', async () => {
    const svc = assignSvc({ id: 'cust-1', role: 'admin', status: 'active' });
    // cust-1 is not a UUID; use a UUID creator instead
    svc.tickets.findOne = () =>
      Promise.resolve(ticketRow({ createdById: UUID3 }));
    const err = await svc
      .assignTicket(UUID, user('admin-1', 'admin'), UUID3)
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(403);
  });
  it('vendor-owner party assignee -> 403 even if admin', async () => {
    const svc = assignSvc({
      id: 'vendor-owner',
      role: 'admin',
      status: 'active',
    });
    svc.users.findOne = () =>
      Promise.resolve({ id: UUID3, role: 'admin', status: 'active' });
    svc.vendors.findOne = () => Promise.resolve({ id: VID, ownerId: UUID3 });
    const err = await svc
      .assignTicket(UUID, user('admin-1', 'admin'), UUID3)
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(403);
  });
  it('assign-only holder cannot self-assign; staff assignee passes', async () => {
    const svc = assignSvc({ id: UUID3, role: 'admin', status: 'active' });
    svc.hasPerm = () => Promise.resolve(false); // assign without manage
    const err = await svc
      .assignTicket(UUID, user(UUID3, 'employee'), UUID3)
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(403);
    const svc2 = assignSvc({ id: UUID3, role: 'admin', status: 'active' });
    const out = await svc2.assignTicket(UUID, user('admin-1', 'admin'), UUID3);
    expect(out.assigneeId).toBe(UUID3);
  });
});

describe('P1-2 dispute freeze guards', () => {
  const disputeTicket = (over: Row = {}) =>
    ticketRow({
      type: 'payment',
      disputeKind: 'refund',
      disputeRefId: RID,
      status: 'in_progress',
      ...over,
    });
  it('generic resolve/close of an open dispute ticket -> 409', async () => {
    const svc = opsSvc({
      tickets: {
        findOne: () => Promise.resolve(disputeTicket()),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      refunds: {
        findOne: () => Promise.resolve({ id: RID, status: 'disputed' }),
      },
    });
    for (const st of ['resolved', 'closed']) {
      const err = await svc
        .setTicketStatus(UUID, user('admin-1', 'admin'), st)
        .catch((e: unknown) => e);
      expect(statusOf(err)).toBe(409);
    }
    expect(svc.tickets.update).not.toHaveBeenCalled();
  });
  it('delete of an undecided dispute ticket -> 409', async () => {
    const svc = opsSvc({
      tickets: { findOne: () => Promise.resolve(disputeTicket()) },
      refunds: {
        findOne: () => Promise.resolve({ id: RID, status: 'disputed' }),
      },
      ds: {
        getRepository: () => ({
          findOne: () =>
            Promise.resolve({ id: 'admin-1', role: 'admin', email: 'a@b.c' }),
        }),
        query: () => Promise.resolve([]),
        transaction: jest.fn(),
      },
    });
    const err = await svc
      .deleteTicket(UUID, user('admin-1', 'admin'))
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(409);
    expect(svc.ds.transaction).not.toHaveBeenCalled();
  });
  it('reopen of a still-disputed refund ticket is exempt from 7 days', async () => {
    const t = disputeTicket({
      status: 'closed',
      closedAt: new Date(Date.now() - 30 * 86400000),
    });
    const svc = opsSvc({
      tickets: {
        findOne: () => Promise.resolve({ ...t }),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      refunds: {
        findOne: () => Promise.resolve({ id: RID, status: 'disputed' }),
      },
    });
    const out = await svc.reopenTicket(UUID, user('cust-1'));
    expect(out.status).toBe('in_progress');
  });
});

describe('P2-5 reply semantics', () => {
  function replySvc(row: Row, staff: boolean) {
    const svc = opsSvc({
      tickets: { findOne: () => Promise.resolve({ ...row }) },
    });
    svc.hasPerm = () => Promise.resolve(staff);
    const locked = { ...row };
    svc.ds = {
      query: () => Promise.resolve([]),
      transaction: (fn: (tx: Row) => Promise<unknown>) =>
        fn({
          findOne: () => Promise.resolve(locked),
          create: (_e: unknown, x: Row) => ({ ...x }),
          save: (x: Row) => Promise.resolve(x),
          update: jest.fn((_e: unknown, _w: Row, patch: Row) => {
            Object.assign(locked, patch);
            return Promise.resolve({ affected: 1 });
          }),
        }),
    };
    svc.locked = locked;
    return svc;
  }
  it('creator reply on resolved reopens; visibility forced true', async () => {
    const svc = replySvc(ticketRow({ status: 'resolved' }), false);
    const r = await svc.addReply(UUID, user('cust-1'), {
      body: 'لسه ما اتحلتش',
      visibleToCustomer: false,
    });
    expect(r.visibleToCustomer).toBe(true);
    expect(svc.locked.status).toBe('in_progress');
  });
  it('staff invisible reply does not stamp first response', async () => {
    const svc = replySvc(ticketRow({ status: 'new' }), true);
    await svc.addReply(UUID, user('admin-1', 'admin'), {
      body: 'ملاحظة داخلية',
      visibleToCustomer: false,
    });
    expect(svc.locked.firstResponseAt).toBeNull();
    expect(svc.locked.status).toBe('new');
  });
  it('non-staff assignee cannot reply (legacy assignment)', async () => {
    const svc = replySvc(ticketRow({ assigneeId: UUID3 }), false);
    const err = await svc
      .addReply(UUID, user(UUID3), { body: 'أنا المُسند' })
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(403);
  });
});

describe('P2-6/P2-7 lists, KPI, email', () => {
  it('listTickets is bounded and hides senderEmail from customers', async () => {
    const find = jest.fn(() => Promise.resolve([ticketRow()]));
    const svc = opsSvc({ tickets: { find } });
    svc.hasPerm = () => Promise.resolve(false);
    svc.users = {
      find: () =>
        Promise.resolve([
          { id: 'cust-1', fullName: 'عميل', email: 'c@example.com' },
        ]),
      findOne: () => Promise.resolve(null),
    };
    svc.bookings = { find: () => Promise.resolve([]) };
    svc.orders = { find: () => Promise.resolve([]) };
    const out = await svc.listTickets(user('cust-1'), { limit: '9999' });
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({ take: 500, skip: 0 }),
    );
    expect(out[0].senderEmail).toBeNull();
    expect(out[0].senderName).toBe('عميل');
  });
  it('ticketKpis aggregates in SQL', async () => {
    const svc = opsSvc({
      ds: {
        query: jest.fn(() =>
          Promise.resolve([
            {
              total: '10',
              open: '4',
              resolved: '3',
              closed: '3',
              avgFirst: '12.4',
              avgRes: '90.6',
            },
          ]),
        ),
      },
    });
    const k = await svc.ticketKpis();
    expect(k).toEqual({
      total: 10,
      open: 4,
      resolved: 3,
      closed: 3,
      avgFirstResponseMinutes: 12,
      avgResolutionMinutes: 91,
    });
    expect(svc.ds.query.mock.calls[0][0]).toContain('FROM support_tickets');
  });
});

describe('P1-4/P2-1/P2-2 reviews', () => {
  it('reviews.delete is not team-grantable', () => {
    expect(TEAM_GRANTABLE_PERMISSIONS.has('reviews.delete')).toBe(false);
    expect(() => validateTeamPermissions(['reviews.delete'])).toThrow();
  });
  it('booking gate SQL requires completed or past-due confirmed', async () => {
    const svc = Object.create(ReviewsService.prototype) as AnySvc;
    svc.orders = { findOne: () => Promise.resolve(null) };
    const qb: Row = {};
    const calls: unknown[][] = [];
    for (const m of ['leftJoin', 'where', 'andWhere', 'select']) {
      qb[m] = (...args: unknown[]) => {
        calls.push(args);
        return qb;
      };
    }
    qb.getOne = () => Promise.resolve(null);
    svc.bookings = { createQueryBuilder: () => qb };
    await expect(svc.hasCompletedTransaction('u1', VID)).resolves.toBe(false);
    const sql = calls.map((c) => String(c[0])).join(' ');
    expect(sql).toContain("b.status = 'completed'");
    expect(sql).toContain('b.date < :cairoToday');
  });
  it('team member cannot review his own activity', async () => {
    const svc = Object.create(ReviewsService.prototype) as AnySvc;
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: 'emp-1', fullName: 'موظف', canReview: true }),
    };
    svc.vendors = {
      findOne: () =>
        Promise.resolve({ id: VID, ownerId: 'owner-1', nameAr: 'نشاط' }),
    };
    svc.ds = {
      getRepository: (e: { name: string }) =>
        e.name === 'AppConfig'
          ? { findOne: () => Promise.resolve(null) }
          : {
              findOne: () =>
                Promise.resolve({
                  vendorId: VID,
                  userId: 'emp-1',
                  status: 'active',
                  permissionWindows: [],
                  expiresAt: null,
                }),
            },
    };
    const err = await svc
      .submitReview('emp-1', { vendorId: VID, stars: 5 })
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(403);
    expect(JSON.stringify(err)).toContain('SELF_REVIEW');
  });
  it('listReviews is bounded', async () => {
    const svc = Object.create(ReviewsService.prototype) as AnySvc;
    svc.vendors = {
      findOne: () => Promise.resolve({ id: VID, ratingAvg: 5, ratingCount: 1 }),
    };
    const find = jest.fn(() => Promise.resolve([]));
    svc.reviews = { find };
    svc.users = { findBy: () => Promise.resolve([]) };
    await svc.listReviews(VID, { limit: '9999' });
    expect(find).toHaveBeenCalledWith(
      expect.objectContaining({ take: 500, skip: 0 }),
    );
  });
});

describe('P1-1/P1-2/P1-5 commerce disputes', () => {
  function commerceSvc(over: Row = {}): AnySvc {
    const svc = Object.create(CommerceService.prototype) as AnySvc;
    svc.notify = jest.fn(() => Promise.resolve(undefined));
    svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
    svc.notifyRefundTeam = jest.fn(() => Promise.resolve(undefined));
    svc.merchantNameOf = () => Promise.resolve('نشاط');
    svc.presentRefund = (r: Row) => r;
    svc.audit = {
      create: (x: Row) => ({ ...x }),
      save: jest.fn((x: Row) => Promise.resolve(x)),
    };
    svc.users = {
      findOne: () =>
        Promise.resolve({ id: 'cust-1', fullName: 'عميل', phone: '0100' }),
    };
    svc.vendors = {
      findOne: () =>
        Promise.resolve({ id: VID, nameAr: 'نشاط', ownerId: 'o1' }),
    };
    Object.assign(svc, over);
    return svc;
  }
  const receipt = {
    id: RID,
    kind: 'order',
    orderId: UUID2,
    userId: 'cust-1',
    vendorId: VID,
    amount: 100,
    method: 'instapay',
    status: 'rejected',
    receiptNumber: 'X1',
    receiptPhotoUrl: null,
    createdAt: new Date(),
  };
  it('ordinary payment ticket does not block a receipt dispute', async () => {
    const saved: Row[] = [];
    const svc = commerceSvc({
      receipts: { findOne: () => Promise.resolve({ ...receipt }) },
      tickets: {
        // duplicate check keys on disputeKind/disputeRefId only
        findOne: (q: { where: Row }) =>
          Promise.resolve(
            q.where.disputeKind === 'receipt' ? null : ticketRow(),
          ),
        create: (x: Row) => ({ ...x }),
        save: (x: Row) => {
          const row = { ...x, id: UUID3 };
          saved.push(row);
          return Promise.resolve(row);
        },
      },
    });
    const out = await svc.openReceiptDispute(
      'order',
      UUID2,
      user('cust-1'),
      'دفعت',
    );
    expect(out.ticketId).toBe(UUID3);
    expect(saved[0].disputeKind).toBe('receipt');
    expect(saved[0].disputeRefId).toBe(RID);
  });
  it('resolveReceiptDispute refuses an ordinary payment ticket', async () => {
    const svc = commerceSvc({
      assertPlatformDelegate: () => Promise.resolve(true),
      tickets: {
        findOne: () =>
          Promise.resolve(
            ticketRow({ type: 'payment', orderId: UUID2, status: 'new' }),
          ),
      },
      ds: { query: () => Promise.resolve([]) },
    });
    const err = await svc
      .resolveReceiptDispute(UUID, user('admin-1', 'admin'), true)
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(400);
  });
  it('resolveRefundDispute works on a generically-closed ticket while disputed', async () => {
    const refund = {
      id: RID,
      userId: 'cust-1',
      vendorId: VID,
      status: 'disputed',
      disputeTicketId: UUID,
      requestNumber: 'RF-1',
      amount: 50,
    };
    const svc = commerceSvc({
      assertPlatformDelegate: () => Promise.resolve(true),
      assertDelegateNotParty: () => Promise.resolve(undefined),
      tickets: {
        findOne: () =>
          Promise.resolve(
            ticketRow({
              type: 'payment',
              disputeKind: 'refund',
              disputeRefId: RID,
              status: 'closed',
            }),
          ),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      refunds: {
        findOne: () => Promise.resolve({ ...refund }),
        update: jest.fn(() => Promise.resolve({ affected: 1 })),
      },
      vendors: { findOne: () => Promise.resolve(null) },
    });
    const out = await svc.resolveRefundDispute(
      UUID,
      user('admin-1', 'admin'),
      true,
    );
    expect(out.status).toBe('approved');
  });
  it('wrongful-reject strike is idempotent per receipt', async () => {
    let recorded = false;
    let strikes = 0;
    const svc = commerceSvc({
      ds: {
        transaction: (fn: (tx: Row) => Promise<unknown>) =>
          fn({
            findOne: () =>
              Promise.resolve({
                id: VID,
                nameAr: 'نشاط',
                wrongfulRejectStrikes: strikes,
              }),
            query: () => Promise.resolve(recorded ? [{ '?column?': 1 }] : []),
            update: (_e: unknown, _w: Row, patch: Row) => {
              strikes = patch.wrongfulRejectStrikes as number;
              return Promise.resolve({ affected: 1 });
            },
            create: (_e: unknown, x: Row) => ({ ...x }),
            save: (x: Row) => {
              recorded = true;
              return Promise.resolve(x);
            },
          }),
      },
    });
    await svc.recordWrongfulRejectStrike(VID, receipt, 'admin-1');
    await svc.recordWrongfulRejectStrike(VID, receipt, 'admin-1');
    expect(strikes).toBe(1);
    expect(svc.notifyAdmins).not.toHaveBeenCalled();
  });
});
