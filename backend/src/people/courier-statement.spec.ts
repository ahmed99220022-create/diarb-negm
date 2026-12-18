// كشف المندوب الحر المنفصل (فكرة 2 — أحمد 2026-12-10): الأجور
// مستحقاته، ونقدية COD اللي لسه بحوزته ذمته للتاجر، والنطاق
// بالتاريخ يضيّق الصفوف. الحساب نقي — الخدمة مسؤولة عن تغذّيه
// بتوصيلات المندوب نفسه بس (لا شركة ولا تاجر ولا مندوب تاني).
import { computeCourierStatement, courierCashHeld } from './courier-statement';
import type { CourierStatementDeliveryInput } from './courier-statement';

const D = (
  over: Partial<CourierStatementDeliveryInput> = {},
): CourierStatementDeliveryInput => ({
  deliveryId: 'd1',
  orderId: 'o1',
  orderNumber: 'DN-1',
  vendorId: 'v1',
  vendorName: 'مطعم',
  fee: 15,
  deliveredAt: new Date('2026-12-01T10:00:00Z'),
  orderPaymentStatus: 'paid',
  orderTotal: 200,
  ...over,
});

describe('courierCashHeld — ذمة النقدية', () => {
  it('pending_cod بعد التسليم = مال التاجر بحوزة المندوب', () => {
    expect(
      courierCashHeld({ orderPaymentStatus: 'pending_cod', orderTotal: 200 }),
    ).toBe(200);
  });
  it('مدفوع أونلاين/اتسوّى = مفيش ذمة', () => {
    expect(
      courierCashHeld({ orderPaymentStatus: 'paid', orderTotal: 200 }),
    ).toBe(0);
    expect(courierCashHeld({ orderPaymentStatus: null, orderTotal: 200 })).toBe(
      0,
    );
  });
  it('مبلغ صفر/سالب ما يعملش ذمة', () => {
    expect(
      courierCashHeld({ orderPaymentStatus: 'pending_cod', orderTotal: 0 }),
    ).toBe(0);
  });
});

describe('computeCourierStatement — الكشف المنفصل', () => {
  it('يجمع الأجور والنقدية المحتجزة والصافي', () => {
    const s = computeCourierStatement([
      D(),
      D({
        deliveryId: 'd2',
        orderId: 'o2',
        fee: 25,
        orderPaymentStatus: 'pending_cod',
        orderTotal: 300,
        deliveredAt: new Date('2026-12-02T10:00:00Z'),
      }),
    ]);
    expect(s.totals).toEqual({
      deliveredCount: 2,
      feesEarned: 40,
      cashHeldOwed: 300,
      netPosition: -260,
    });
    expect(s.rows[0].cashHeld).toBe(0);
    expect(s.rows[1].cashHeld).toBe(300);
  });
  it('النطاق من/إلى يضيّق الصفوف والمجاميع معًا', () => {
    const s = computeCourierStatement(
      [
        D(),
        D({
          deliveryId: 'd2',
          deliveredAt: new Date('2026-12-20T10:00:00Z'),
          fee: 99,
        }),
      ],
      { from: '2026-12-10', to: '2026-12-31' },
    );
    expect(s.totals.deliveredCount).toBe(1);
    expect(s.totals.feesEarned).toBe(99);
  });
  it('كشف فاضي = أصفار، لا NaN', () => {
    expect(computeCourierStatement([]).totals).toEqual({
      deliveredCount: 0,
      feesEarned: 0,
      cashHeldOwed: 0,
      netPosition: 0,
    });
  });
  it('الصفوف مرتبة بوقت التسليم والمبالغ مقربة لقرشين', () => {
    const s = computeCourierStatement([
      D({
        deliveryId: 'late',
        deliveredAt: new Date('2026-12-03T00:00:00Z'),
        fee: 10.005,
      }),
      D({
        deliveryId: 'early',
        deliveredAt: new Date('2026-12-01T00:00:00Z'),
        fee: 10,
      }),
    ]);
    expect(s.rows.map((r) => r.deliveryId)).toEqual(['early', 'late']);
    expect(s.rows[1].fee).toBe(10.01);
  });
});
