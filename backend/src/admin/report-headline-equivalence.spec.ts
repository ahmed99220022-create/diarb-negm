// Headline reports SQL x TS numeric equivalence (fixF 2026-12-21).
//
// The admin aggregates compute order/booking commissions in SQL
// (report-money-sql.ts fragments); finance/report computes the same
// money in TS (finance-buckets orderMoney/bookingMoney). This spec
// proves the fragments' branch-for-branch TS mirrors equal the
// finance TS over a fixture matrix (status x payment method/status x
// split/cash_full x refund x snapshot/accrues x vendor model), and
// pins that admin.module actually uses the fragments (no inline
// hand-mirror left to drift). Real-SQL execution equivalence is the
// e2e layer's job (seeded API); this unit layer catches definition
// drift between the two implementations numerically.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  BOOKING_COMMISSION_SQL,
  COLLECTED_ORDER_TOTAL_SQL,
  ORDER_COMMISSION_SQL,
  bookingCommissionTs,
  collectedOrderTotalTs,
  orderCommissionTs,
} from './report-money-sql';
import type { VendorMoneyInput } from './report-money-sql';
import { bookingMoney, orderMoney } from '../finance/finance-buckets';

const GLOBAL_PCT = 10;
const vendor: VendorMoneyInput = {
  exists: true,
  revenueModel: 'commission',
  commissionExplicit: true,
  commissionPercent: 10,
};

describe('headline SQL fragments are the ones admin.module runs', () => {
  const admin = readFileSync(join(__dirname, 'admin.module.ts'), 'utf8');
  it('imports fragments from report-money-sql, no inline copies', () => {
    expect(admin).toContain("from './report-money-sql'");
    expect(admin).toContain('${ORDER_COMMISSION_SQL}');
    expect(admin).toContain('BOOKING_COMMISSION_SQL');
    // the old inline hand-mirrors are gone
    expect(admin).not.toContain('const collectedOrderTotalSql = `GREATEST');
    expect(admin).not.toContain("oc.slug IN ('restaurants','fashion'");
  });
  it('adv-extra: admin aggregates share pv category, non-cancelled courier EXISTS, scalar 400', () => {
    // P2-2: every booking aggregate resolves category through the
    // product vendor too (headline select/filter, detail, windows,
    // paidByDay) — no surface left on r/v only.
    expect(admin).not.toContain(
      'COALESCE(r."categoryId"::text, v."categoryId"::text, \'unknown\')',
    );
    expect(
      admin.split('pv."categoryId"::text').length - 1,
    ).toBeGreaterThanOrEqual(5);
    // P1-2: cancelled delivery never attributes in admin either.
    expect(admin).toContain("d8.status <> 'cancelled'");
    // P2-3: repeated filter param validated before .trim() paths.
    expect(admin).toContain('assertScalarReportFilters(opts)');
    // P2-6: scoped bookings counter resolves vendor via resource.
    expect(admin).toContain(
      'COALESCE(b."vendorId", r."vendorId") = ANY($1::text[])',
    );
  });
  it('fragments carry every gate branch the mirrors implement', () => {
    for (const frag of [
      "'split_cash', 'split_online'",
      "'cash_full'",
      "'cash_on_delivery', 'cash_on_site'",
      'COALESCE(rf.amt, 0)',
      'COALESCE(rf.orig, o.total)',
      // adv-extra P1-1: unpaid split_online balance gate in SQL
      'o."balancePaidAt" IS NULL',
      'o."paymentModeSnapshot" = \'split_online\'',
    ])
      expect(COLLECTED_ORDER_TOTAL_SQL).toContain(frag);
    expect(ORDER_COMMISSION_SQL).toContain("'card_gateway'");
    expect(ORDER_COMMISSION_SQL).toContain('ROUND((');
    expect(BOOKING_COMMISSION_SQL).toContain("'rental'");
    // adv-extra P1-3: snapshot decides alone, no OR with live type
    expect(BOOKING_COMMISSION_SQL).toContain(
      'COALESCE(b."resourceType", r."type") = \'rental\'',
    );
    expect(BOOKING_COMMISSION_SQL).not.toContain('OR r."type"');
    expect(BOOKING_COMMISSION_SQL).toContain("b.status = 'completed'");
  });
});

describe('order commission: SQL mirror == finance orderMoney', () => {
  const statuses = [
    'new',
    'confirmed',
    'preparing',
    'with_courier',
    'on_way',
    'delivered',
    'cancelled',
  ];
  const methods = [
    'instapay',
    'vodafone_cash',
    'card_gateway',
    'cash_on_delivery',
    'cash_on_site',
    null,
  ];
  const payStatuses = ['paid', 'partially_paid', 'refunded', 'unpaid'];
  const modes: (string | null)[] = [
    null,
    'split_cash',
    'split_online',
    'cash_full',
  ];
  it('matrix: status x method x paymentStatus x mode x refund x balancePaidAt', () => {
    let checked = 0;
    for (const status of statuses)
      for (const paymentMethod of methods)
        for (const paymentStatus of payStatuses)
          for (const paymentModeSnapshot of modes)
            for (const refundAmt of [0, 25.5, 500])
              for (const balancePaidAt of [null, '2026-12-21T10:00:00Z']) {
                const total = 200;
                const amountDueNow = paymentModeSnapshot?.startsWith('split')
                  ? 80
                  : 0;
                const balanceDue = paymentModeSnapshot?.startsWith('split')
                  ? 120
                  : 0;
                const sql = orderCommissionTs(
                  {
                    status,
                    paymentStatus,
                    paymentMethod,
                    paymentModeSnapshot,
                    total,
                    amountDueNow,
                    balanceDue,
                    refundAmt,
                    balancePaidAt,
                    refundOrig: refundAmt > 0 ? total : null,
                    slug: 'restaurants',
                  },
                  vendor,
                  GLOBAL_PCT,
                );
                const ts = orderMoney({
                  status,
                  paymentMethod,
                  paymentStatus,
                  total,
                  subtotal: total,
                  cashOnDeliveryFee: 0,
                  approvedRefundAmount: refundAmt,
                  commissionRate: 10,
                  commissionAccrues: true,
                  paidTotal: total,
                  paymentModeSnapshot,
                  amountDueNow,
                  balanceDue,
                  balancePaidAt,
                }).commission;
                expect({
                  status,
                  paymentMethod,
                  paymentStatus,
                  paymentModeSnapshot,
                  refundAmt,
                  balancePaidAt,
                  sql,
                }).toEqual(expect.objectContaining({ sql: ts }));
                checked++;
              }
    expect(checked).toBe(7 * 6 * 4 * 4 * 3 * 2);
  });

  it('collected total: split delivered uses dueNow+balanceDue floor total', () => {
    expect(
      collectedOrderTotalTs({
        status: 'delivered',
        paymentStatus: 'paid',
        paymentModeSnapshot: 'split_online',
        total: 150,
        amountDueNow: 80,
        balanceDue: 120,
      }),
    ).toBe(200);
    expect(
      collectedOrderTotalTs({
        status: 'confirmed',
        paymentStatus: 'paid',
        paymentModeSnapshot: 'split_online',
        total: 200,
        amountDueNow: 80,
        balanceDue: 120,
        refundAmt: 30,
      }),
    ).toBe(50);
  });

  it('snapshot rate/accrues and vendor model gates match SQL CASEs', () => {
    const base = {
      status: 'delivered',
      paymentStatus: 'paid',
      paymentMethod: 'instapay',
      total: 100,
      slug: 'shops',
    };
    // snapshot rate wins over vendor/global
    expect(
      orderCommissionTs(
        { ...base, commissionRateSnapshot: 5 },
        vendor,
        GLOBAL_PCT,
      ),
    ).toBe(5);
    // accrues snapshot false kills it even for commission vendor
    expect(
      orderCommissionTs(
        { ...base, commissionAccruesSnapshot: false },
        vendor,
        GLOBAL_PCT,
      ),
    ).toBe(0);
    // subscription vendor, no snapshot: no accrual
    expect(
      orderCommissionTs(
        base,
        { exists: true, revenueModel: 'subscription' },
        GLOBAL_PCT,
      ),
    ).toBe(0);
    // non-sale slug: SQL gate excludes
    expect(
      orderCommissionTs({ ...base, slug: 'clinics' }, vendor, GLOBAL_PCT),
    ).toBe(0);
    // rounding per line (R2-D102): 10.05 x 10% = 1.01 both sides
    expect(
      orderCommissionTs({ ...base, total: 10.05 }, vendor, GLOBAL_PCT),
    ).toBe(
      orderMoney({
        status: 'delivered',
        paymentMethod: 'instapay',
        paymentStatus: 'paid',
        total: 10.05,
        subtotal: 10.05,
        cashOnDeliveryFee: 0,
        approvedRefundAmount: 0,
        commissionRate: 10,
        commissionAccrues: true,
      }).commission,
    );
  });
});

describe('booking commission: SQL mirror == finance bookingMoney', () => {
  it('matrix: status x method x paymentStatus x paidAmount x refund', () => {
    let checked = 0;
    for (const status of ['pending', 'confirmed', 'completed', 'cancelled'])
      for (const paymentMethod of [
        'instapay',
        'card_gateway',
        'cash_on_delivery',
        null,
      ])
        for (const paymentStatus of [
          'paid',
          'partially_paid',
          'refunded',
          'unpaid',
        ])
          for (const paidAmount of [0, 60, 200])
            for (const refundAmt of [0, 20, 500]) {
              const sql = bookingCommissionTs(
                {
                  status,
                  paymentStatus,
                  paymentMethod,
                  resourceType: 'rental',
                  totalPrice: 200,
                  paidAmount,
                  refundAmt,
                },
                vendor,
                GLOBAL_PCT,
              );
              const ts = bookingMoney({
                status,
                paymentStatus,
                paymentMethod,
                totalPrice: 200,
                paidAmount,
                approvedRefundAmount: refundAmt,
                commissionRate: 10,
                commissionAccrues: true,
              }).commission;
              expect({
                status,
                paymentMethod,
                paymentStatus,
                paidAmount,
                refundAmt,
                sql,
              }).toEqual(expect.objectContaining({ sql: ts }));
              checked++;
            }
    expect(checked).toBe(4 * 4 * 4 * 3 * 3);
  });

  it('adv-extra P1-1: delivered split_online, balance unpaid = deposit only (8 not 20)', () => {
    const base = {
      status: 'delivered',
      paymentMethod: 'instapay',
      paymentModeSnapshot: 'split_online',
      total: 200,
      amountDueNow: 80,
      balanceDue: 120,
      slug: 'restaurants',
    };
    expect(
      orderCommissionTs(
        { ...base, paymentStatus: 'partially_paid' },
        vendor,
        GLOBAL_PCT,
      ),
    ).toBe(8);
    expect(
      orderCommissionTs(
        {
          ...base,
          paymentStatus: 'partially_paid',
          balancePaidAt: '2026-12-21T10:00:00Z',
        },
        vendor,
        GLOBAL_PCT,
      ),
    ).toBe(20);
    expect(
      orderCommissionTs({ ...base, paymentStatus: 'paid' }, vendor, GLOBAL_PCT),
    ).toBe(20);
    // split_cash delivered: cash at the door, full even unpaid-online
    expect(
      orderCommissionTs(
        {
          ...base,
          paymentModeSnapshot: 'split_cash',
          paymentStatus: 'partially_paid',
        },
        vendor,
        GLOBAL_PCT,
      ),
    ).toBe(20);
  });

  it('adv-extra P1-3: resourceType snapshot decides rental alone', () => {
    const base = {
      status: 'confirmed',
      paymentStatus: 'paid',
      paymentMethod: 'instapay',
      totalPrice: 200,
      paidAmount: 200,
    };
    // snapshot court, live resource since changed to rental: 0
    expect(
      bookingCommissionTs(
        { ...base, resourceType: 'court', resourceKind: 'rental' },
        vendor,
        GLOBAL_PCT,
      ),
    ).toBe(0);
    // snapshot rental, live resource court: still accrues
    expect(
      bookingCommissionTs(
        { ...base, resourceType: 'rental', resourceKind: 'court' },
        vendor,
        GLOBAL_PCT,
      ),
    ).toBe(20);
    // legacy no snapshot: live type decides
    expect(
      bookingCommissionTs(
        { ...base, resourceType: null, resourceKind: 'rental' },
        vendor,
        GLOBAL_PCT,
      ),
    ).toBe(20);
  });

  it('non-rental bookings never accrue in SQL (resource gate)', () => {
    expect(
      bookingCommissionTs(
        {
          status: 'completed',
          paymentStatus: 'paid',
          paymentMethod: 'instapay',
          resourceType: 'court',
          totalPrice: 200,
          paidAmount: 200,
        },
        vendor,
        GLOBAL_PCT,
      ),
    ).toBe(0);
  });
});
