// Adv-extra reports audit 2026-12-21 (3 P1 + 6 P2) — finance-side
// behaviour with mock repositories, no DB:
//  P1-2 courier filter keeps group members, cancelled never attributes
//  P2-1 originalTotal = MAX across partial refunds (SQL parity)
//  P2-3 repeated filter param = Arabic 400, not 500
//  P2-4 deliveryWork matches ANY group member vendor/customer
//  P2-5 ledger refund rows carry courier; booking receipt vendor
//       falls back to the resource's vendor
import { FinanceService } from './finance.module';
import type { AuthedUser } from '../common';

const owner = { id: 'owner-1', role: 'admin' } as AuthedUser;
const AT = new Date('2026-12-10T10:00:00+02:00');

type Row = Record<string, unknown>;
type Where = Row | Row[] | null | undefined;
function matchWhere(row: Row, where: Where): boolean {
  if (!where) return true;
  if (Array.isArray(where)) return where.some((w) => matchWhere(row, w));
  return Object.entries(where).every(([k, v]) => {
    const op =
      v && typeof v === 'object' && !(v instanceof Date)
        ? (v as {
            type?: string;
            _type?: string;
            value?: unknown;
            _value?: unknown;
          })
        : null;
    const type = op?.type ?? op?._type;
    const val = op?.value ?? op?._value;
    if (type === 'in') return (val as unknown[]).includes(row[k]);
    if (type === 'not') return row[k] !== val;
    if (type === 'between') {
      const [a, b] = val as [Date, Date];
      const t = new Date(row[k] as string).getTime();
      return t >= new Date(a).getTime() && t <= new Date(b).getTime();
    }
    if (type) return true; // other operators: fixture rows are in-scope
    return row[k] === v;
  });
}
function repo(rows: Row[]) {
  return {
    find: jest.fn((q: { where?: Where } = {}) =>
      Promise.resolve(rows.filter((r) => matchWhere(r, q?.where))),
    ),
    findOne: jest.fn((q: { where?: Where } = {}) =>
      Promise.resolve(rows.find((r) => matchWhere(r, q?.where)) ?? null),
    ),
    count: jest.fn((q: { where?: Where } = {}) =>
      Promise.resolve(rows.filter((r) => matchWhere(r, q?.where)).length),
    ),
  };
}
function qbRepo(rows: Row[]) {
  return {
    ...repo(rows),
    createQueryBuilder: jest.fn(() => {
      const params: Record<string, unknown> = {};
      const qb: Record<string, unknown> = {};
      for (const m of [
        'select',
        'orderBy',
        'addOrderBy',
        'leftJoin',
        'take',
        'skip',
      ])
        qb[m] = () => qb;
      for (const m of ['where', 'andWhere'])
        qb[m] = (_sql: string, p?: Record<string, unknown>) => {
          Object.assign(params, p ?? {});
          return qb;
        };
      qb.getMany = () =>
        Promise.resolve(
          rows.filter((r) => {
            const at = r.reviewedAt ?? r.createdAt;
            const atMs =
              at instanceof Date
                ? at.getTime()
                : typeof at === 'string'
                  ? Date.parse(at)
                  : NaN;
            return (
              (!Array.isArray(params.st) ||
                (params.st as unknown[]).includes(r.status)) &&
              (!Array.isArray(params.vids) ||
                (params.vids as unknown[]).includes(r.vendorId)) &&
              (!(params.start instanceof Date) ||
                atMs >= params.start.getTime()) &&
              (!(params.end instanceof Date) || atMs <= params.end.getTime())
            );
          }),
        );
      return qb;
    }),
  };
}
const empty = repo([]);

function svc(over: Record<string, unknown>) {
  const s = Object.create(FinanceService.prototype) as FinanceService;
  Object.assign(s, {
    users: repo([
      { id: 'owner-1', role: 'admin', fullName: 'المالك' },
      { id: 'cust', role: 'customer', fullName: 'عميل' },
      { id: 'cust2', role: 'customer', fullName: 'عميل تاني' },
      { id: 'uc1', role: 'customer', fullName: 'مندوب واحد' },
      { id: 'ucA', role: 'customer', fullName: 'مندوب أ' },
      { id: 'ucB', role: 'customer', fullName: 'مندوب ب' },
    ]),
    config: {
      findOne: jest.fn(() => Promise.resolve({ value: { percent: 10 } })),
    },
    orders: empty,
    orderItems: empty,
    bookings: empty,
    resources: empty,
    products: empty,
    refunds: qbRepo([]),
    receipts: empty,
    subPayments: empty,
    vendors: repo([
      {
        id: 'v1',
        ownerId: 'vo1',
        categoryId: 'cat-rest',
        nameAr: 'مطعم',
        revenueModel: 'commission',
        commissionPercent: 10,
        commissionExplicit: true,
      },
      {
        id: 'v2',
        ownerId: 'vo2',
        categoryId: 'cat-rest',
        nameAr: 'مطعم تاني',
        revenueModel: 'commission',
        commissionPercent: 10,
        commissionExplicit: true,
      },
    ]),
    categories: repo([
      { id: 'cat-rest', slug: 'restaurants', nameAr: 'المطاعم' },
    ]),
    adPayments: empty,
    ads: empty,
    costs: qbRepo([]),
    expenseCats: empty,
    companyPayments: empty,
    companies: empty,
    couriers: repo([
      { id: 'c1', userId: 'uc1', companyId: null, company: null },
      { id: 'cA', userId: 'ucA', companyId: null, company: null },
      { id: 'cB', userId: 'ucB', companyId: null, company: null },
    ]),
    deliveries: empty,
    empCommRates: empty,
    subscriptions: empty,
    plans: empty,
    priceHistory: empty,
    settlements: empty,
    employees: empty,
    audit: qbRepo([]),
    ds: {
      query: jest.fn(() => Promise.resolve([])),
      getRepository: () => ({ find: () => Promise.resolve([]) }),
    },
    ...over,
  });
  return s;
}

const order = (id: string, vendorId = 'v1', userId = 'cust') => ({
  id,
  orderNumber: `DN-${id}`,
  vendorId,
  userId,
  total: 100,
  subtotal: 100,
  cashOnDeliveryFee: 0,
  deliveryFee: 0,
  discount: 0,
  status: 'delivered',
  paymentStatus: 'paid',
  paymentMethod: 'instapay',
  paymentModeSnapshot: null,
  amountDueNow: null,
  balanceDue: null,
  balancePaidAt: null,
  commissionRateSnapshot: null,
  commissionAccruesSnapshot: null,
  createdAt: AT,
});

describe('P1-2 finance/report courier filter', () => {
  const build = () =>
    svc({
      orders: repo([order('o1'), order('o2'), order('o3')]),
      deliveries: repo([
        {
          id: 'd1',
          orderId: 'o1',
          groupOrderIds: ['o1', 'o2'],
          courierId: 'c1',
          status: 'delivered',
          deliveredAt: AT,
          createdAt: AT,
          fee: 30,
        },
        // reassignment: delivered B listed before cancelled A
        {
          id: 'd3',
          orderId: 'o3',
          groupOrderIds: ['o3'],
          courierId: 'cB',
          status: 'delivered',
          deliveredAt: AT,
          createdAt: AT,
          fee: 10,
        },
        {
          id: 'd2',
          orderId: 'o3',
          groupOrderIds: ['o3'],
          courierId: 'cA',
          status: 'cancelled',
          deliveredAt: null,
          createdAt: AT,
          fee: 10,
        },
      ]),
    });
  it('group member o2 kept under courier c1 (was 100, now 200)', async () => {
    const rep = await build().report(owner, { courierId: 'c1' });
    const nos = rep.lines.filter((l) => l.kind === 'order').map((l) => l.no);
    expect(nos.sort()).toEqual(['DN-o1', 'DN-o2']);
  });
  it('cancelled courier A gets nothing; delivered B keeps o3', async () => {
    const a = await build().report(owner, { courierId: 'cA' });
    expect(a.lines.filter((l) => l.kind === 'order')).toEqual([]);
    const b = await build().report(owner, { courierId: 'cB' });
    expect(b.lines.filter((l) => l.kind === 'order').map((l) => l.no)).toEqual([
      'DN-o3',
    ]);
  });
});

describe('P2-5 ledger attribution', () => {
  const build = () =>
    svc({
      orders: repo([order('o1')]),
      bookings: repo([
        {
          id: 'b1',
          bookingNumber: 'BK-1',
          vendorId: null,
          resourceId: 'res1',
          userId: 'cust',
          totalPrice: 200,
          paidCashAmount: 0,
          paidAt: AT,
          balancePaidAt: null,
          createdAt: AT,
        },
      ]),
      resources: repo([{ id: 'res1', vendorId: 'v1', type: 'court' }]),
      receipts: repo([
        {
          id: 'r1',
          orderId: null,
          bookingId: 'b1',
          vendorId: null,
          userId: 'cust',
          status: 'confirmed',
          amount: 200,
          receiptNumber: 'RC-1',
          method: 'instapay',
          confirmedAt: AT,
          createdAt: AT,
          confirmedBy: null,
        },
      ]),
      refunds: repo([
        {
          id: 'rf1',
          requestNumber: 'RF-1',
          kind: 'order',
          orderId: 'o1',
          bookingId: null,
          vendorId: 'v1',
          vendorName: 'مطعم',
          userId: 'cust',
          amount: 50,
          status: 'approved',
          reviewedAt: AT,
          reviewedBy: null,
          createdAt: AT,
        },
      ]),
      deliveries: repo([
        {
          id: 'd1',
          orderId: 'oX',
          groupOrderIds: ['oX', 'o1'],
          courierId: 'c1',
          status: 'delivered',
          deliveredAt: AT,
          createdAt: AT,
          fee: 10,
        },
      ]),
    });
  it('refund row survives courier filter (group member o1)', async () => {
    const led = await build().ledger(owner, { courierId: 'c1' });
    const refund = led.items.find((i) => i.kind === 'refund');
    expect(refund?.amount).toBe(50);
    expect(refund?.courierId).toBe('c1');
  });
  it('booking receipt survives vendor filter via resource vendor', async () => {
    const led = await build().ledger(owner, { vendorId: 'v1' });
    const receipt = led.items.find((i) => i.kind === 'receipt');
    expect(receipt?.vendorId).toBe('v1');
  });
});

describe('P2-4 deliveryWork any-member match', () => {
  it('second vendor / second customer keep the group fee', async () => {
    const s = svc({
      orders: repo([order('o1', 'v1', 'cust'), order('o2', 'v2', 'cust2')]),
      deliveries: repo([
        {
          id: 'd1',
          orderId: 'o1',
          groupOrderIds: ['o1', 'o2'],
          courierId: 'c1',
          status: 'delivered',
          deliveredAt: AT,
          createdAt: AT,
          fee: 30,
        },
      ]),
    }) as unknown as {
      deliveryWorkSection: (
        scope: unknown,
        range: unknown,
        narrow: unknown,
      ) => Promise<{ totals: { feesEarned: number } }>;
      resolveFinanceFilters: (q: unknown) => Promise<unknown>;
    };
    const scope = {
      kind: 'all',
      vendorIds: null,
      customerId: null,
      courierId: null,
      isOwnerLike: true,
    };
    for (const q of [{ vendorId: 'v2' }, { customerId: 'cust2' }]) {
      const narrow = await s.resolveFinanceFilters(q);
      const section = await s.deliveryWorkSection(
        scope,
        { from: null, to: null },
        narrow,
      );
      expect(section.totals.feesEarned).toBe(30);
    }
    const narrowNone = await s.resolveFinanceFilters({ vendorId: 'nope' });
    const emptySection = await s.deliveryWorkSection(
      scope,
      { from: null, to: null },
      narrowNone,
    );
    expect(emptySection.totals.feesEarned).toBe(0);
  });
});

describe('P2-1 originalTotal MAX', () => {
  it('two partial refunds: MAX wins regardless of row order', async () => {
    const rows = [
      {
        id: 'rf-a',
        kind: 'order',
        orderId: 'o1',
        bookingId: null,
        vendorId: 'v1',
        userId: 'cust',
        amount: 30,
        originalTotal: 150,
        status: 'approved',
        reviewedAt: AT,
        createdAt: AT,
      },
      {
        id: 'rf-b',
        kind: 'order',
        orderId: 'o1',
        bookingId: null,
        vendorId: 'v1',
        userId: 'cust',
        amount: 50,
        originalTotal: 200,
        status: 'approved',
        reviewedAt: AT,
        createdAt: AT,
      },
    ];
    for (const list of [rows, [...rows].reverse()]) {
      const s = svc({ refunds: qbRepo(list) }) as unknown as {
        approvedRefundMap: (
          scope: unknown,
          range: unknown,
        ) => Promise<
          Map<string, { amount: number; originalTotal: number | null }>
        >;
      };
      const map = await s.approvedRefundMap(
        { kind: 'all', vendorIds: null, customerId: null },
        { start: null, end: null },
      );
      expect(map.get('o:o1')).toMatchObject({ amount: 80, originalTotal: 200 });
    }
  });
});

describe('P2-3 scalar filter params', () => {
  it('report/ledger repeated param = 400 BadRequest, never 500', async () => {
    const s = svc({});
    await expect(
      s.report(owner, { vendorName: ['a', 'b'] } as never),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      s.ledger(owner, { courierId: ['c1'] } as never),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      s.report(owner, { from: ['2026-12-01'] } as never),
    ).rejects.toMatchObject({ status: 400 });
  });
});
