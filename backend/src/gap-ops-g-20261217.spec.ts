// Gap ops G (2026-12-17) — deferred inventory gaps, executed against
// the real OpsService methods with in-memory repository fakes (same
// harness style as gap-ops-c-20261217.spec.ts):
//  1. Complaints (support tickets): reply/assign wrote the whole
//     ticket row from a stale read (outside CAS — a concurrent
//     close/reassign was stomped, replies landed on closed tickets,
//     firstResponse/status regressed), and create had no
//     idempotency (double-click/retry = duplicate tickets + bells).
//  2. Document/badge review had no re-decision guard: an approved
//     document could be flipped to rejected (and back), re-notifying
//     every time; grant/revoke/verify-phone repeated blindly with
//     full-row saves racing each other.
//  3. Pending items had no escalation/reminder at all: vendor join,
//     free ad, ticket, team invitation, overdue task sat forever
//     with only the creation bell. escalatePendingOps claims each
//     stale pending row once (pendingEscalatedAt CAS, receipt-
//     escalation pattern) and notifies the actor who can move it.
import { OpsService } from './ops/ops.module';
import { dayStr, addCalendarDays } from './common';
type Row = {
  id?: string;
  status?: string;
  assigneeId?: string | null;
  body?: string;
  escalated?: number;
  errors?: number;
  firstResponseAt?: unknown;
  pendingEscalatedAt?: unknown;
  documentsComplete?: boolean;
  phoneVerified?: boolean;
  createdAt?: unknown;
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

type TableRepo = {
  rows: Row[];
  find: MockFn<Row[]>;
  findOne: (q?: Query) => Promise<Row | null>;
  count: MockFn<number>;
  create: (x: Row) => Row;
  save: MockFn<Row>;
  update: MockFn<{ affected: number }>;
  increment: MockFn<{ affected: number }>;
  remove: MockFn<Row>;
};
type Svc = {
  [key: string]: unknown;
  users: TableRepo;
  audit: TableRepo;
  tickets: TableRepo;
  replies: TableRepo;
  docs: TableRepo;
  verifs: TableRepo;
  vendors: TableRepo;
  orders: TableRepo;
  bookings: TableRepo;
  violations: TableRepo;
  ads: TableRepo;
  tasks: TableRepo;
  invitations: TableRepo;
  ds: Ds;
  notify: MockFn<void>;
  notifyAdmins: MockFn<void>;
  log: MockFn<void>;
  hasPerm: () => Promise<boolean>;
  refreshCompletedOrders: (v: Row) => Promise<Row>;
  createTicket(...args: unknown[]): Promise<Row>;
  addReply(...args: unknown[]): Promise<Row>;
  assignTicket(...args: unknown[]): Promise<Row>;
  reviewDocument(...args: unknown[]): Promise<Row>;
  grantBadge(...args: unknown[]): Promise<Row>;
  revokeBadge(...args: unknown[]): Promise<Row>;
  verifyPhone(...args: unknown[]): Promise<Row>;
  escalatePendingOps(...args: unknown[]): Promise<Row>;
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
const VID = '44444444-4444-4444-8444-444444444444';
const OWNER = '55555555-5555-4555-8555-555555555555';
const H = 3600_000;

/** In-memory repo honouring the criteria shapes the service uses
 *  (equality, In, IsNull, LessThan, Not) so CAS claims behave like
 *  Postgres: update only touches rows still matching every term. */
function table(rows: Row[] = []): TableRepo {
  const match = (row: Row, where: Row): boolean =>
    Object.entries(where ?? {}).every(([k, v]: [string, unknown]) => {
      if (v && typeof v === 'object' && '_type' in v) {
        const op = v as { _type?: string; _value?: unknown };
        if (op._type === 'isNull') return row[k] == null;
        if (op._type === 'in')
          return Array.isArray(op._value) && op._value.includes(row[k]);
        if (op._type === 'lessThan')
          return (
            row[k] != null &&
            new Date(row[k] as string | Date) <
              new Date(op._value as string | Date)
          );
        if (op._type === 'not') return row[k] !== op._value;
        return false;
      }
      if (v instanceof Date)
        return (
          row[k] != null &&
          new Date(row[k] as string | Date).getTime() === v.getTime()
        );
      return row[k] === v;
    });
  const repo: TableRepo = {
    rows,
    find: jest.fn((q: Query = {}) => {
      const rawWhere: unknown = q.where;
      const wheres: Row[] = Array.isArray(rawWhere)
        ? (rawWhere as Row[])
        : [q.where ?? {}];
      let out = rows.filter((r) => wheres.some((w: Row) => match(r, w)));
      if (q.order?.createdAt === 'ASC')
        out = [...out].sort(
          (a, b) =>
            +new Date(a.createdAt as string | Date) -
            +new Date(b.createdAt as string | Date),
        );
      if (q.take) out = out.slice(0, q.take);
      return Promise.resolve(out.map((r) => ({ ...r })));
    }),
    findOne: jest.fn((q: Query = {}) => {
      const r = rows.find((x) => match(x, q.where ?? {}));
      return Promise.resolve(r ? { ...r } : null);
    }),
    count: jest.fn((q: Query = {}) =>
      Promise.resolve(rows.filter((r) => match(r, q.where ?? {})).length),
    ),
    create: (x: Row) => ({ ...x }),
    save: jest.fn((x: Row) => {
      if (!x.id) x.id = `gen-${rows.length + 1}`;
      const i = rows.findIndex((r) => r.id === x.id);
      if (i >= 0) rows[i] = { ...rows[i], ...x };
      else rows.push({ ...x });
      return Promise.resolve(x);
    }),
    update: jest.fn((where: Row, patch: Row) => {
      let affected = 0;
      for (const r of rows)
        if (match(r, where)) {
          Object.assign(r, patch);
          affected++;
        }
      return Promise.resolve({ affected });
    }),
    increment: jest.fn((where: Row, col: string, by: number) => {
      let affected = 0;
      for (const r of rows)
        if (match(r, where)) {
          const cur: unknown = r[col];
          r[col] = (typeof cur === 'number' ? cur : 0) + by;
          affected++;
        }
      return Promise.resolve({ affected });
    }),
    remove: jest.fn((x: Row) => Promise.resolve(x)),
  };
  return repo;
}

function baseSvc() {
  const svc = Object.create(OpsService.prototype) as Svc;
  svc.notify = jest.fn(() => Promise.resolve(undefined));
  svc.notifyAdmins = jest.fn(() => Promise.resolve(undefined));
  svc.log = jest.fn(() => Promise.resolve(undefined));
  svc.hasPerm = () => Promise.resolve(true);
  svc.users = table([
    { id: OWNER, fullName: 'صاحب النشاط', role: 'customer' },
    { id: UUID2, fullName: 'موظف الدعم', role: 'admin', status: 'active' },
    { id: UUID3, fullName: 'موظف تاني', role: 'admin', status: 'active' },
    { id: 'cust-1', fullName: 'عميل', role: 'customer' },
  ]);
  svc.audit = table([]);
  return svc;
}
const staff: Row = { id: UUID2, role: 'employee' };
const customer: Row = { id: 'cust-1', role: 'customer' };
const ticketRow = (over: Row = {}): Row => ({
  id: UUID,
  ticketNumber: 'TK-1',
  subject: 'مشكلة',
  status: 'new',
  assigneeId: null,
  createdById: 'cust-1',
  firstResponseAt: null,
  createdAt: new Date(Date.now() - 2 * H),
  updatedAt: new Date(Date.now() - 2 * H),
  pendingEscalatedAt: null,
  ...over,
});

// ---------------------------------------------------------------- 1a
describe('gap1: ticket create idempotency', () => {
  function createSvc() {
    const svc = baseSvc();
    svc.tickets = table([]);
    svc.orders = table([]);
    svc.bookings = table([]);
    return svc;
  }
  it('same creator + same key replays the original, one bell only', async () => {
    const svc = createSvc();
    const dto = {
      subject: 'شكوى',
      description: 'تفاصيل',
      idempotencyKey: 'ticket-key-0001',
    };
    const a = await svc.createTicket(customer, dto);
    const b = await svc.createTicket(customer, dto);
    expect(b.id).toBe(a.id);
    expect(svc.tickets.rows).toHaveLength(1);
    expect(svc.notifyAdmins).toHaveBeenCalledTimes(1);
  });
  it('same key, different content -> 409, nothing new', async () => {
    const svc = createSvc();
    await svc.createTicket(customer, {
      subject: 'شكوى',
      idempotencyKey: 'ticket-key-0002',
    });
    const err = await svc
      .createTicket(customer, {
        subject: 'موضوع تاني خالص',
        idempotencyKey: 'ticket-key-0002',
      })
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(409);
    expect(svc.tickets.rows).toHaveLength(1);
  });
  it('malformed key -> 400; no key keeps legacy behaviour', async () => {
    const svc = createSvc();
    const err = await svc
      .createTicket(customer, { subject: 'شكوى', idempotencyKey: 'x' })
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(400);
    const a = await svc.createTicket(customer, { subject: 'شكوى' });
    const b = await svc.createTicket(customer, { subject: 'شكوى' });
    expect(b.id).not.toBe(a.id);
  });
});

// ---------------------------------------------------------------- 1b
describe('gap1: ticket reply/assign are CAS-guarded', () => {
  function replySvc(row: Row) {
    const svc = baseSvc();
    svc.tickets = table([row]);
    svc.replies = table([]);
    svc.ds = {
      transaction: (fn: TxFn) =>
        fn({
          findOne: (_e: EntityArg, q: Query) => {
            const r = svc.tickets.rows.find((x: Row) => x.id === q.where?.id);
            return Promise.resolve(r ? { ...r } : null);
          },
          create: (_e: EntityArg, x: Row) => ({ ...x }),
          save: (x: Row) => svc.replies.save(x),
          update: (_e: EntityArg, where: Row, patch: Row) =>
            svc.tickets.update(where, patch),
        }),
    };
    return svc;
  }
  it('staff reply stamps first response + under_review via targeted update, not full save', async () => {
    const svc = replySvc(ticketRow());
    const r = await svc.addReply(UUID, staff, { body: 'بنراجع' });
    expect(r.body).toBe('بنراجع');
    expect(svc.tickets.rows[0].status).toBe('under_review');
    expect(svc.tickets.rows[0].firstResponseAt).toBeTruthy();
    expect(svc.tickets.save).not.toHaveBeenCalled();
  });
  it('reply racing a close: ticket closed after the read -> rejected, no reply row', async () => {
    const svc = replySvc(ticketRow());
    // The pre-read sees 'new'; by lock time the row is closed.
    svc.tickets.rows[0].status = 'closed';
    const origFindOne = svc.tickets.findOne;
    let first = true;
    svc.tickets.findOne = (q: Query) => {
      if (first) {
        first = false;
        return Promise.resolve(ticketRow());
      }
      return origFindOne(q);
    };
    const err = await svc
      .addReply(UUID, customer, { body: 'لسه المشكلة موجودة' })
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(400);
    expect(svc.replies.rows).toHaveLength(0);
  });
  it('assign claims conditionally: concurrent reassign wins, loser 409s without bell', async () => {
    const svc = baseSvc();
    svc.tickets = table([
      ticketRow({ status: 'in_progress', assigneeId: UUID3 }),
    ]);
    // Pre-read is stale (assignee null); the stored row already moved.
    const origFindOne = svc.tickets.findOne;
    let first = true;
    svc.tickets.findOne = (q: Query) => {
      if (first) {
        first = false;
        return Promise.resolve(
          ticketRow({ status: 'in_progress', assigneeId: null }),
        );
      }
      return origFindOne(q);
    };
    const err = await svc
      .assignTicket(UUID, staff, UUID2)
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(409);
    expect(svc.tickets.rows[0].assigneeId).toBe(UUID3);
    expect(svc.notify).not.toHaveBeenCalled();
    expect(svc.tickets.save).not.toHaveBeenCalled();
  });
  it('assign still works normally + same-person no-op', async () => {
    const svc = baseSvc();
    svc.tickets = table([ticketRow()]);
    const out = await svc.assignTicket(UUID, staff, UUID3);
    expect(out.assigneeId).toBe(UUID3);
    expect(out.status).toBe('under_review');
    expect(svc.notify).toHaveBeenCalledTimes(1);
    const again = await svc.assignTicket(UUID, staff, UUID3);
    expect(again.assigneeId).toBe(UUID3);
    expect(svc.notify).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------- 2
describe('gap2: document/badge re-decision guard', () => {
  function docSvc(docOver: Row = {}, verifOver: Row = {}) {
    const svc = baseSvc();
    const doc = {
      id: UUID,
      vendorId: VID,
      docType: 'سجل تجاري',
      status: 'pending',
      ...docOver,
    };
    svc.docs = table([doc]);
    svc.verifs = table([
      {
        id: UUID3,
        vendorId: VID,
        status: 'docs_pending',
        documentsComplete: false,
        phoneVerified: false,
        violationsCount: 0,
        ...verifOver,
      },
    ]);
    svc.vendors = table([{ id: VID, ownerId: OWNER, nameAr: 'نشاط' }]);
    svc.orders = table([]);
    svc.tickets = table([]);
    svc.violations = table([]);
    return svc;
  }
  const admin: Row = { id: 'admin-1', role: 'admin' };
  it('approved document cannot be flipped to rejected (409, no bell, state kept)', async () => {
    const svc = docSvc({ status: 'approved', reviewedBy: 'admin-1' });
    const err = await svc
      .reviewDocument(VID, UUID, admin, 'rejected', 'غيرت رأيي')
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(409);
    expect(svc.docs.rows[0].status).toBe('approved');
    expect(svc.notify).not.toHaveBeenCalled();
  });
  it('repeating the same decision is an idempotent no-op', async () => {
    const svc = docSvc({ status: 'rejected', reviewedBy: 'admin-1' });
    const out = await svc.reviewDocument(VID, UUID, admin, 'rejected');
    expect(out.status).toBe('rejected');
    expect(svc.notify).not.toHaveBeenCalled();
    expect(svc.log).not.toHaveBeenCalled();
  });
  it('pending document still reviews normally; garbage status 400s', async () => {
    const svc = docSvc();
    const out = await svc.reviewDocument(VID, UUID, admin, 'approved');
    expect(out.status).toBe('approved');
    // Coverage P1-7: one trade-license doc without a file (and
    // without national_id/tax_card) never completes documents.
    expect(svc.verifs.rows[0].documentsComplete).toBe(false);
    expect(svc.notify).toHaveBeenCalledTimes(1);
    const err = await svc
      .reviewDocument(VID, UUID, admin, 'whatever')
      .catch((e: unknown) => e);
    expect(statusOf(err)).toBe(400);
  });
  it('grant same badge twice: second is a no-op; revoke twice likewise', async () => {
    const svc = docSvc(
      {},
      {
        status: 'unverified',
        documentsComplete: true,
        phoneVerified: true,
        completedOrders: 20,
        avgRating: 5,
        openComplaints: 0,
      },
    );
    svc.refreshCompletedOrders = (v: Row) => Promise.resolve(v);
    // Coverage P1-7: completeness recomputes from the required
    // document set (approved + file), not the stored flag.
    svc.docs = table(
      ['national_id', 'trade_license', 'tax_card'].map((docType, i) => ({
        id: `doc-${i}`,
        vendorId: VID,
        docType,
        status: 'approved',
        fileUrl: `photos-private/document/u/${i}.pdf`,
      })),
    );
    await svc.grantBadge(VID, admin, { status: 'verified' });
    expect(svc.notify).toHaveBeenCalledTimes(1);
    await svc.grantBadge(VID, admin, { status: 'verified' });
    expect(svc.notify).toHaveBeenCalledTimes(1);
    await svc.revokeBadge(VID, admin, 'سبب');
    expect(svc.notify).toHaveBeenCalledTimes(2);
    await svc.revokeBadge(VID, admin, 'سبب تاني');
    expect(svc.notify).toHaveBeenCalledTimes(2);
    expect(svc.verifs.rows[0].status).toBe('unverified');
  });
  it('verify-phone twice notifies once', async () => {
    const svc = docSvc({}, { phoneVerified: false });
    await svc.verifyPhone(VID, admin);
    await svc.verifyPhone(VID, admin);
    expect(svc.notify).toHaveBeenCalledTimes(1);
    expect(svc.verifs.rows[0].phoneVerified).toBe(true);
  });
});

// ---------------------------------------------------------------- 3
describe('gap3: pending escalation sweep', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  const ago = (h: number) => new Date(now.getTime() - h * H);
  function sweepSvc() {
    const svc = baseSvc();
    svc.vendors = table([
      {
        id: VID,
        ownerId: OWNER,
        nameAr: 'نشاط معلّق',
        status: 'pending',
        createdAt: ago(30),
        pendingEscalatedAt: null,
      },
      {
        id: UUID3,
        ownerId: OWNER,
        nameAr: 'نشاط جديد',
        status: 'pending',
        createdAt: ago(2),
        pendingEscalatedAt: null,
      },
    ]);
    svc.ads = table([
      {
        id: UUID,
        vendorId: VID,
        titleAr: 'إعلان مجاني',
        status: 'pending',
        price: 0,
        createdById: OWNER,
        createdAt: ago(30),
        pendingEscalatedAt: null,
      },
      {
        id: UUID2,
        vendorId: VID,
        titleAr: 'إعلان مدفوع',
        status: 'pending',
        price: 200,
        createdById: OWNER,
        createdAt: ago(30),
        pendingEscalatedAt: null,
      },
    ]);
    svc.tickets = table([
      ticketRow({ id: UUID, createdAt: ago(30), updatedAt: ago(30) }),
      ticketRow({
        id: UUID2,
        status: 'in_progress',
        assigneeId: UUID3,
        createdAt: ago(100),
        updatedAt: ago(60),
      }),
      ticketRow({
        id: UUID3,
        status: 'resolved',
        createdAt: ago(100),
        updatedAt: ago(100),
      }),
    ]);
    svc.tasks = table([
      {
        id: UUID,
        titleAr: 'مهمة فاتت',
        status: 'open',
        assigneeId: UUID2,
        dueDate: addCalendarDays(dayStr(now)!, -2),
        createdAt: ago(100),
        pendingEscalatedAt: null,
      },
      {
        id: UUID2,
        titleAr: 'مهمة خلصت',
        status: 'done',
        assigneeId: UUID2,
        dueDate: addCalendarDays(dayStr(now)!, -2),
        createdAt: ago(100),
        pendingEscalatedAt: null,
      },
      {
        id: UUID3,
        titleAr: 'مهمة جاية',
        status: 'open',
        assigneeId: UUID2,
        dueDate: addCalendarDays(dayStr(now)!, 2),
        createdAt: ago(100),
        pendingEscalatedAt: null,
      },
    ]);
    const invitations = table([
      {
        id: UUID,
        vendorId: VID,
        inviteeUserId: 'cust-1',
        invitedBy: OWNER,
        role: 'staff',
        status: 'pending',
        createdAt: ago(100),
        pendingEscalatedAt: null,
      },
      {
        id: UUID2,
        vendorId: VID,
        inviteeUserId: 'cust-1',
        invitedBy: OWNER,
        role: 'staff',
        status: 'accepted',
        createdAt: ago(100),
        pendingEscalatedAt: null,
      },
    ]);
    svc.ds = { getRepository: () => invitations };
    svc.invitations = invitations;
    return svc;
  }
  it('escalates each stale pending kind once, to the actor who can move it', async () => {
    const svc = sweepSvc();
    const out = await svc.escalatePendingOps(now);
    expect(out.escalated).toBe(6); // vendor join, free ad, 2 tickets, invite, overdue task
    expect(out.errors).toBe(0);
    // admins: vendor join + free ad + unassigned ticket
    const adminKinds = svc.notifyAdmins.mock.calls.map(
      (c: unknown[]) => (c[3] as Row | undefined)?.actionKind,
    );
    expect(adminKinds).toEqual(
      expect.arrayContaining(['vendor_approval', 'ad_review', 'ticket_review']),
    );
    // invitee reminded, task assignee + ticket assignee notified
    const direct = svc.notify.mock.calls.map((c: unknown[]) => [c[0], c[1]]);
    expect(direct).toEqual(
      expect.arrayContaining([
        ['cust-1', 'team_invitation'],
        [UUID2, 'task'],
        [UUID3, 'ticket'],
      ]),
    );
    // paid ad + fresh vendor + resolved ticket + done/future tasks untouched
    expect(svc.ads.rows[1].pendingEscalatedAt).toBeNull();
    expect(svc.vendors.rows[1].pendingEscalatedAt).toBeNull();
    expect(svc.tasks.rows[1].pendingEscalatedAt).toBeNull();
    expect(svc.tasks.rows[2].pendingEscalatedAt).toBeNull();
  });
  it('second run is a no-op (idempotent, no repeat bells)', async () => {
    const svc = sweepSvc();
    await svc.escalatePendingOps(now);
    svc.notify.mockClear();
    svc.notifyAdmins.mockClear();
    const out = await svc.escalatePendingOps(new Date(now.getTime() + H));
    expect(out.escalated).toBe(0);
    expect(svc.notify).not.toHaveBeenCalled();
    expect(svc.notifyAdmins).not.toHaveBeenCalled();
  });
  it('one notify failure keeps its claim (no duplicate bells) and does not silence the rest', async () => {
    const svc = sweepSvc();
    let failed = false;
    svc.notifyAdmins = jest.fn((): Promise<void> => {
      if (!failed) {
        failed = true;
        return Promise.reject(new Error('bell down'));
      }
      return Promise.resolve(undefined);
    });
    const out = await svc.escalatePendingOps(now);
    expect(out.errors).toBe(1);
    expect(out.escalated).toBe(5);
    // Coverage P2-11: stamp is NOT released — recipients already
    // notified must not get duplicate bells on retry.
    const retry = await svc.escalatePendingOps(now);
    expect(retry.escalated).toBe(0);
  });
});
