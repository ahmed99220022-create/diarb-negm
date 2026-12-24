// OrderMoney aggregation supplement (after F1-F6): no aggregation may
// drop holdUnknownMethod / depositSurplusLiability / unbucketedBalance
// / excessRefund / paidKnown / exceptions and hide money. Synthetic
// only — fake repos, no DB.
import { readFileSync } from 'fs';
import { join } from 'path';
import { computeTotals, orderMoney } from './finance-buckets';
import type { OrderMoneyInput } from './finance-buckets';
import { FinanceService } from './finance.module';
import { reportExportRows } from './budget-export';
import {
  COLLECTED_ORDER_TOTAL_SQL,
  collectedOrderTotalTs,
  orderCommissionTs,
} from '../admin/report-money-sql';
import type { AuthedUser } from '../common';

const owner = { id: 'owner-1', role: 'admin' } as AuthedUser;
const base: OrderMoneyInput = {
  status: 'confirmed',
  paymentMethod: 'vodafone_cash',
  paymentStatus: 'partially_paid',
  total: 1000,
  subtotal: 1000,
  cashOnDeliveryFee: 0,
  approvedRefundAmount: 0,
  commissionRate: 10,
  commissionAccrues: true,
  paymentModeSnapshot: null,
  amountDueNow: 300,
  balanceDue: 700,
};
const om = (over: Partial<OrderMoneyInput> = {}) =>
  orderMoney({ ...base, ...over });

describe('computeTotals carries every new OrderMoney field', () => {
  it('unknown hold + surplus + unbucketed + excess + flags reconcile', () => {
    const lines = [
      om(), // holdUnknown 700
      om({ total: 250, subtotal: 250, balanceDue: 700 }), // surplus 50
      om({ balanceDue: 0 }), // unbucketed 700 + exception
      om({
        status: 'cancelled',
        paymentStatus: 'refunded',
        approvedRefundAmount: 400,
      }), // excessRefund 100 + exception
      om({ amountDueNow: NaN }), // paidKnown false, holdUnknown 700, unbucketed 300
    ];
    const t = computeTotals({
      lines,
      buckets: lines.map(() => 'sold' as const),
      subscription: 0,
      adRevenue: 0,
      costs: 0,
    });
    expect(t.hold).toBe(t.holdOnline + t.holdCash + t.holdUnknownMethod);
    expect(t.holdUnknownMethod).toBe(1400);
    expect(t.depositSurplusLiability).toBe(50);
    expect(t.unbucketedBalance).toBe(1000);
    expect(t.excessRefund).toBe(100);
    expect(t.paidUnknownCount).toBe(1);
    expect(t.moneyExceptionCount).toBeGreaterThanOrEqual(3);
  });
});

// --- minimal fake-repo harness (same pattern as money-reports-fix) ---
type Row = Record<string, unknown>;
function matchWhere(row: Row, where: unknown): boolean {
  if (!where || typeof where !== 'object') return true;
  if (Array.isArray(where)) return where.some((w) => matchWhere(row, w));
  return Object.entries(where as Row).every(([k, v]) => {
    const op =
      v && typeof v === 'object'
        ? (v as {
            type?: string;
            _type?: string;
            value?: unknown;
            _value?: unknown;
          })
        : null;
    const type = op?.type ?? op?._type;
    const val = op?.value ?? op?._value;
    if (type === 'between') {
      const b = val as unknown[];
      const cmp = (a: unknown, c: unknown) =>
        new Date(a as string).getTime() - new Date(c as string).getTime();
      return cmp(row[k], b[0]) >= 0 && cmp(row[k], b[1]) <= 0;
    }
    if (type === 'in') return (val as unknown[]).includes(row[k]);
    return row[k] === v;
  });
}
function repo(rows: Row[]) {
  return {
    find: jest.fn((q: { where?: unknown } = {}) =>
      Promise.resolve(rows.filter((r) => matchWhere(r, q?.where))),
    ),
    findOne: jest.fn((q: { where?: unknown } = {}) =>
      Promise.resolve(rows.find((r) => matchWhere(r, q?.where)) ?? null),
    ),
  };
}
function qbRepo(rows: Row[]) {
  return {
    ...repo(rows),
    createQueryBuilder: jest.fn(() => {
      interface Qb {
        select: () => Qb;
        addSelect: () => Qb;
        innerJoin: () => Qb;
        groupBy: () => Qb;
        addGroupBy: () => Qb;
        getRawMany: () => Promise<Row[]>;
        leftJoin: () => Qb;
        orderBy: () => Qb;
        take: () => Qb;
        skip: () => Qb;
        where: () => Qb;
        andWhere: () => Qb;
        getMany: () => Promise<Row[]>;
      }
      const qb: Qb = {
        select: () => qb,
        addSelect: () => qb,
        innerJoin: () => qb,
        groupBy: () => qb,
        addGroupBy: () => qb,
        getRawMany: () => Promise.resolve([]),
        leftJoin: () => qb,
        orderBy: () => qb,
        take: () => qb,
        skip: () => qb,
        where: () => qb,
        andWhere: () => qb,
        getMany: () => Promise.resolve(rows),
      };
      return qb;
    }),
  };
}
const empty = repo([]);
const V1 = '11111111-1111-4111-8111-111111111111';
function reportSvc(orders: Row[], refunds: Row[] = []) {
  const svc = Object.create(FinanceService.prototype) as FinanceService;
  Object.assign(svc, {
    users: repo([
      { id: 'owner-1', role: 'admin', fullName: 'المالك' },
      { id: 'u1', role: 'customer', fullName: 'عميل', phone: '01000000001' },
    ]),
    config: {
      findOne: jest.fn(() => Promise.resolve({ value: { percent: 10 } })),
    },
    orders: repo(orders),
    orderItems: empty,
    bookings: empty,
    resources: empty,
    products: empty,
    refunds: qbRepo(refunds),
    receipts: empty,
    subPayments: empty,
    vendors: repo([
      {
        id: V1,
        nameAr: 'تاجر',
        categoryId: 'cat1',
        revenueModel: 'commission',
        commissionPercent: 10,
        commissionExplicit: true,
        status: 'approved',
        recruitedByEmployeeId: null,
      },
    ]),
    categories: repo([{ id: 'cat1', slug: 'shops', nameAr: 'محلات' }]),
    adPayments: empty,
    ads: empty,
    costs: qbRepo([]),
    expenseCats: empty,
    companyPayments: empty,
    companies: empty,
    couriers: empty,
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
  });
  return svc;
}
const orderRow = (over: Row = {}): Row => ({
  id: 'o1',
  orderNumber: 'DN-1',
  vendorId: V1,
  userId: 'u1',
  status: 'confirmed',
  paymentMethod: 'vodafone_cash',
  paymentStatus: 'partially_paid',
  total: 1000,
  subtotal: 1000,
  cashOnDeliveryFee: 0,
  discount: 0,
  paymentModeSnapshot: null,
  amountDueNow: 300,
  balanceDue: 700,
  balancePaidAt: null,
  commissionRateSnapshot: 10,
  commissionAccruesSnapshot: true,
  createdAt: new Date('2026-12-10T10:00:00+02:00'),
  ...over,
});

describe('finance/report aggregations carry the new fields', () => {
  it('byVendor/byCustomer/bySection/daily: hold split reconciles, surplus/unbucketed visible', async () => {
    const rep = await reportSvc([
      orderRow(), // holdUnknown 700
      orderRow({
        id: 'o2',
        orderNumber: 'DN-2',
        total: 250,
        subtotal: 250,
      }), // surplus 50
      orderRow({ id: 'o3', orderNumber: 'DN-3', balanceDue: 0 }), // unbucketed 700
    ]).report(owner, { from: '2026-12-01', to: '2026-12-31' });
    expect(rep.totals.holdUnknownMethod).toBe(700);
    expect(rep.totals.depositSurplusLiability).toBe(50);
    expect(rep.totals.unbucketedBalance).toBe(700);
    for (const rows of [
      rep.byVendor,
      rep.byCustomer,
      rep.bySection,
      rep.daily,
    ] as Array<Array<Record<string, unknown>>>) {
      const sum = (k: string) =>
        rows.reduce(
          (s: number, r) => s + (typeof r[k] === 'number' ? r[k] : 0),
          0,
        );
      expect(sum('hold')).toBe(
        sum('holdOnline') + sum('holdCash') + sum('holdUnknownMethod'),
      );
      expect(sum('holdUnknownMethod')).toBe(700);
      expect(sum('depositSurplusLiability')).toBe(50);
      expect(sum('unbucketedBalance')).toBe(700);
    }
    expect(rep.reconciliation.byVendorHoldUnknownMethod).toBe(700);
    expect(rep.reconciliation.holdUnknownMethod).toBe(700);
  });
});

describe('SQL mirror == orderMoney commission in tracked scope', () => {
  const vendor = {
    exists: true,
    revenueModel: 'commission',
    commissionExplicit: true,
    commissionPercent: 10,
  };
  const cases: Array<[string, Partial<OrderMoneyInput>]> = [
    ['cash_full tracked deposit', { paymentModeSnapshot: 'cash_full' }],
    ['online_full tracked deposit', { paymentModeSnapshot: 'online_full' }],
    ['null snapshot surplus', { total: 250, subtotal: 250 }],
    [
      'split_cash surplus, refund returns surplus first',
      {
        paymentModeSnapshot: 'split_cash',
        total: 250,
        subtotal: 250,
        approvedRefundAmount: 30,
      },
    ],
    [
      'null snapshot refunded tracked',
      { paymentStatus: 'refunded', approvedRefundAmount: 300 },
    ],
    [
      'cash_full refunded tracked surplus',
      {
        paymentModeSnapshot: 'cash_full',
        paymentStatus: 'refunded',
        total: 250,
        subtotal: 250,
        approvedRefundAmount: 30,
      },
    ],
  ];
  it.each(cases)('%s', (_name, over) => {
    const o: OrderMoneyInput = { ...base, ...over };
    const ts = orderMoney(o).commission;
    const sql = orderCommissionTs(
      {
        status: o.status,
        paymentStatus: o.paymentStatus,
        paymentMethod: o.paymentMethod,
        paymentModeSnapshot: o.paymentModeSnapshot,
        total: o.total,
        amountDueNow: o.amountDueNow,
        balanceDue: o.balanceDue,
        refundAmt: o.approvedRefundAmount,
        slug: 'shops',
      },
      vendor,
      10,
    );
    expect(sql).toBe(ts);
  });
  it('SQL fragment carries the tracked-deposit branch (not only its mirror)', () => {
    expect(COLLECTED_ORDER_TOTAL_SQL).toContain("'partially_paid', 'refunded'");
    expect(COLLECTED_ORDER_TOTAL_SQL).toContain('LEAST(');
    expect(
      collectedOrderTotalTs({
        status: 'confirmed',
        paymentStatus: 'partially_paid',
        paymentModeSnapshot: 'cash_full',
        total: 1000,
        amountDueNow: 300,
        balanceDue: 700,
      }),
    ).toBe(300);
  });
  it('C/G amountDueNow=0 legacy unchanged in SQL mirror (decision open)', () => {
    // split due=0: both 0; null due=0 refunded: both legacy total-refund
    expect(
      collectedOrderTotalTs({
        status: 'confirmed',
        paymentStatus: 'partially_paid',
        paymentModeSnapshot: 'split_cash',
        total: 1000,
        amountDueNow: 0,
        balanceDue: 700,
      }),
    ).toBe(0);
  });
});

describe('export + frontend consumers do not hide the new money', () => {
  it('budget-export totals rows show unknown hold / surplus / unbucketed when present', () => {
    const rows = reportExportRows({
      from: null,
      to: null,
      scope: 'all',
      person: null,
      lines: [],
      totals: {
        count: 1,
        soldCount: 1,
        pendingCount: 0,
        refundedCount: 0,
        paid: 300,
        supplied: 1000,
        hold: 700,
        refunded: 0,
        gross: 1000,
        commission: 30,
        subscription: 0,
        adRevenue: 0,
        costs: 0,
        profit: 30,
        profitFormula: 'x',
        holdUnknownMethod: 700,
        depositSurplusLiability: 50,
        unbucketedBalance: 200,
        excessRefund: 10,
        paidUnknownCount: 1,
        moneyExceptionCount: 2,
      },
      byVendor: [],
      byCustomer: [],
      daily: [],
      approvals: [],
    });
    const flat = rows.map((r) => r.join('|')).join('\n');
    expect(flat).toContain('700');
    expect(flat).toContain('50');
    expect(flat).toContain('200');
    expect(flat).toMatch(/غير معروف|مجهول/);
    expect(flat).toMatch(/فائض/);
  });
  it('frontend split display + CSV carry holdUnknownMethod', () => {
    const html = readFileSync(
      join(__dirname, '../../../frontend/index.html'),
      'utf8',
    );
    expect(html).toContain('holdUnknownMethod');
    expect(html).toContain('معلّق غير معروف الطريقة');
  });
});
