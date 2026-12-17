// Unit tests for the finance bucket / totals pure functions
// (role-audit fix round, S1 / F7 / F8 / F11). Pure functions —
// no Nest, no DB (same pattern as role-permissions.spec.ts).
import {
  orderBucket,
  bookingBucket,
  orderMoney,
  bookingMoney,
  computeTotals,
  isDirectPaymentMethod,
  isCodPaymentMethod,
  bookingPaymentParts,
} from './finance-buckets';

describe('finance buckets', () => {
  it('sold order statuses bucket as sold', () => {
    for (const s of [
      'confirmed',
      'preparing',
      'with_courier',
      'on_way',
      'delivered',
    ]) {
      expect(orderBucket(s, 0)).toBe('sold');
    }
  });
  it('new / awaiting orders bucket as pending, cancelled as cancelled', () => {
    expect(orderBucket('new', 0)).toBe('pending');
    expect(orderBucket('awaiting_payment_confirmation', 0)).toBe('pending');
    expect(orderBucket('cancelled', 0)).toBe('cancelled');
  });
  it('an approved refund wins over any status', () => {
    expect(orderBucket('delivered', 50)).toBe('refunded');
    expect(orderBucket('cancelled', 50)).toBe('refunded');
    expect(bookingBucket('confirmed', 100)).toBe('refunded');
  });
  it('a cancelled unpaid order stays cancelled, never refunded', () => {
    expect(orderBucket('cancelled', 0)).toBe('cancelled');
    expect(bookingBucket('cancelled', 0)).toBe('cancelled');
    expect(bookingBucket('no_show', 0)).toBe('cancelled');
  });
  it('sold / pending booking statuses', () => {
    expect(bookingBucket('confirmed', 0)).toBe('sold');
    expect(bookingBucket('completed', 0)).toBe('sold');
    expect(bookingBucket('awaiting_payment_confirmation', 0)).toBe('pending');
  });
});

describe('order money', () => {
  const base = {
    status: 'confirmed',
    paymentMethod: 'vodafone_cash',
    paymentStatus: 'paid',
    total: 100,
    subtotal: 100,
    cashOnDeliveryFee: 15,
    approvedRefundAmount: 0,
    commissionRate: 10,
    commissionAccrues: true,
  };
  it('a paid direct order: paid = total, supplied = subtotal, commission 10%', () => {
    const m = orderMoney(base);
    expect(m.paid).toBe(100);
    expect(m.supplied).toBe(100);
    expect(m.hold).toBe(0);
    expect(m.commission).toBe(10);
    expect(m.gross).toBe(115);
  });
  it('a subscription-only vendor accrues no commission even with a stored rate', () => {
    const m = orderMoney({ ...base, commissionAccrues: false });
    expect(m.commission).toBe(0);
  });
  it('a COD order pays nothing until delivered, then total (fee is courier money, not paid)', () => {
    const cod = {
      ...base,
      paymentMethod: 'cash_on_delivery',
      paymentStatus: 'pending_cod',
      commissionRate: 10,
    };
    expect(orderMoney({ ...cod, status: 'new' }).paid).toBe(0);
    expect(orderMoney({ ...cod, status: 'new' }).hold).toBe(100);
    expect(orderMoney({ ...cod, status: 'new' }).commission).toBe(0);
    const delivered = orderMoney({ ...cod, status: 'delivered' });
    expect(delivered.paid).toBe(100);
    expect(delivered.hold).toBe(0);
    expect(delivered.supplied).toBe(100);
    // قرار منتج 2: عمولة COD تستحق عند التسليم (10% من الإجمالي)،
    // لا عند الإنشاء — طلب ملغي لا عمولة عليه (أعلاه: 0 وهو new).
    expect(delivered.commission).toBe(10);
  });
  it('a receipt-submitted order holds its total', () => {
    const m = orderMoney({
      ...base,
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'receipt_submitted',
    });
    expect(m.hold).toBe(100);
    expect(m.paid).toBe(0);
    expect(m.supplied).toBe(0);
  });
  it('a fully refunded order: paid stays the money received, refunded subtracts it once — net sales 0, not negative', () => {
    // المرتجع السالب (2026-12-08): الإلغاء يخصم من مبيعات التاجر
    // بقيمة المبلغ المسترد مرة واحدة — قبل الإصلاح كان السطر يعطي
    // paid=0 مع refunded=المبلغ فينزل صافي مبيعاته إلى سالب المبلغ.
    const m = orderMoney({
      ...base,
      status: 'cancelled',
      paymentStatus: 'refunded',
      approvedRefundAmount: 100,
    });
    expect(m.paid).toBe(100);
    expect(m.refunded).toBe(100);
    expect(m.netSales).toBe(0);
    expect(m.hold).toBe(0);
    expect(m.supplied).toBe(0);
  });
  it('a partially refunded order: paid is the original total received, net is what the vendor keeps', () => {
    // القبول الجزئي يقلّل total الطلب؛ paid يجب أن يبقى الإجمالي
    // الأصلي المستلم، وإلا حُسب المرتجع مرتين (مرة في تقليل total
    // ومرة في عمود refunded).
    const m = orderMoney({
      ...base,
      total: 80,
      subtotal: 80,
      approvedRefundAmount: 20,
      paidTotal: 100,
    });
    expect(m.paid).toBe(100);
    expect(m.refunded).toBe(20);
    expect(m.netSales).toBe(80);
  });
  it('a cancelled order holds nothing and supplies nothing', () => {
    const m = orderMoney({
      ...base,
      status: 'cancelled',
      paymentStatus: 'awaiting_payment_confirmation',
    });
    expect(m.hold).toBe(0);
    expect(m.supplied).toBe(0);
    expect(m.paid).toBe(0);
  });
  it('audit-decisions-6: a sold-but-UNPAID online order accrues NO commission (commission is on collected money only)', () => {
    // طلب مباع (confirmed) لسه ما اتدفعش — paid=0 فعمولته صفر،
    // مش 10% من الإجمالي زي قبل. المدفوع كاملًا (الاختبار الأول
    // أعلاه) عمولته 10 زي ما هي.
    const m = orderMoney({
      ...base,
      paymentStatus: 'awaiting_payment_confirmation',
    });
    expect(m.paid).toBe(0);
    expect(m.commission).toBe(0);
  });
  it('audit-decisions-6: a partially refunded paid order accrues commission on the net collected (paid - refunded)', () => {
    // استلم 100 ورجع 20: المحصّل الصافي 80 × 10% = 8.
    const m = orderMoney({
      ...base,
      total: 80,
      subtotal: 80,
      approvedRefundAmount: 20,
      paidTotal: 100,
    });
    expect(m.paid).toBe(100);
    expect(m.commission).toBe(8);
  });
});

describe('booking money', () => {
  it('a paid booking: paid = paidAmount when present, supplied = total', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'paid',
      totalPrice: 500,
      paidAmount: 500,
      approvedRefundAmount: 0,
    });
    expect(m.paid).toBe(500);
    expect(m.supplied).toBe(500);
    expect(m.commission).toBe(0);
  });
  it('a partially-paid booking pays only the paid portion, holds the rest', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'partially_paid',
      totalPrice: 500,
      paidAmount: 200,
      approvedRefundAmount: 0,
    });
    expect(m.paid).toBe(200);
    // المعلّق = الباقي المنتظر (الإجمالي − المدفوع) — كان صفر غلط.
    expect(m.hold).toBe(300);
  });
  it('a cancelled partially-paid booking holds nothing', () => {
    const m = bookingMoney({
      status: 'cancelled',
      paymentStatus: 'partially_paid',
      totalPrice: 500,
      paidAmount: 200,
      approvedRefundAmount: 0,
    });
    expect(m.paid).toBe(200);
    expect(m.hold).toBe(0);
  });
  it('a receipt-submitted booking with a deposit paid holds the unpaid remainder', () => {
    const m = bookingMoney({
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'receipt_submitted',
      totalPrice: 10000,
      paidAmount: 3000,
      approvedRefundAmount: 0,
    });
    // العربون المحصّل يبقى مدفوعًا أثناء انتظار تأكيد إيصال الباقي
    // (كان يصفر فيختفي من المدفوع والمستحقات).
    expect(m.paid).toBe(3000);
    expect(m.hold).toBe(7000);
  });
  it('a refunded booking: paid stays the money received, net is zero after a full refund', () => {
    const m = bookingMoney({
      status: 'cancelled',
      paymentStatus: 'refunded',
      totalPrice: 500,
      paidAmount: 500,
      approvedRefundAmount: 500,
    });
    expect(m.paid).toBe(500);
    expect(m.refunded).toBe(500);
    expect(m.netSales).toBe(0);
  });
  it('a deposit-only refunded booking: net is zero (deposit received, deposit returned)', () => {
    const m = bookingMoney({
      status: 'cancelled',
      paymentStatus: 'refunded',
      totalPrice: 500,
      paidAmount: 200,
      approvedRefundAmount: 200,
    });
    expect(m.paid).toBe(200);
    expect(m.refunded).toBe(200);
    expect(m.netSales).toBe(0);
  });
  it('a receipt-submitted booking holds the unpaid remainder', () => {
    const m = bookingMoney({
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'receipt_submitted',
      totalPrice: 500,
      paidAmount: 0,
      approvedRefundAmount: 0,
    });
    expect(m.hold).toBe(500);
    expect(m.paid).toBe(0);
  });
  it('audit-decisions-6: a partially-paid rental booking accrues commission on the collected deposit only', () => {
    // تأجير سيارات: إجمالي 500، عربون محصّل 200 × 10% = 20 — مش 50.
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'partially_paid',
      totalPrice: 500,
      paidAmount: 200,
      approvedRefundAmount: 0,
      paymentMethod: 'instapay',
      commissionRate: 10,
      commissionAccrues: true,
    });
    expect(m.paid).toBe(200);
    expect(m.commission).toBe(20);
  });
  it('audit-decisions-6: a fully paid rental booking accrues commission on the full total (unchanged)', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'paid',
      totalPrice: 500,
      paidAmount: 500,
      approvedRefundAmount: 0,
      paymentMethod: 'instapay',
      commissionRate: 10,
      commissionAccrues: true,
    });
    expect(m.paid).toBe(500);
    expect(m.commission).toBe(50);
  });
  it('audit-decisions-6: a cash rental booking completed accrues commission on the collected cash', () => {
    const m = bookingMoney({
      status: 'completed',
      paymentStatus: 'paid',
      totalPrice: 500,
      paidAmount: 500,
      approvedRefundAmount: 0,
      paymentMethod: 'cash_on_delivery',
      commissionRate: 10,
      commissionAccrues: true,
    });
    expect(m.commission).toBe(50);
  });
  it('audit-decisions-6: a confirmed booking awaiting balance-receipt confirmation still accrues commission on the collected deposit', () => {
    // العربون 200 اتأكد قبل كده؛ إيصال الباقي لسه بانتظار التأكيد —
    // paid يبقى العربون والعمولة عليه 20، مش صفر.
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'receipt_submitted',
      totalPrice: 500,
      paidAmount: 200,
      approvedRefundAmount: 0,
      paymentMethod: 'instapay',
      commissionRate: 10,
      commissionAccrues: true,
    });
    expect(m.paid).toBe(200);
    expect(m.commission).toBe(20);
  });
  it('audit-decisions-6: an unpaid booking (mark-paid declaration only, nothing collected) accrues no commission', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'receipt_submitted',
      totalPrice: 500,
      paidAmount: 0,
      approvedRefundAmount: 0,
      paymentMethod: 'instapay',
      commissionRate: 10,
      commissionAccrues: true,
    });
    expect(m.commission).toBe(0);
  });
});

describe('payment method helpers', () => {
  it('direct vs COD', () => {
    expect(isDirectPaymentMethod('vodafone_cash')).toBe(true);
    expect(isDirectPaymentMethod('instapay')).toBe(true);
    expect(isDirectPaymentMethod('cash_on_delivery')).toBe(false);
    expect(isCodPaymentMethod('cash_on_delivery')).toBe(true);
    expect(isCodPaymentMethod('vodafone_cash')).toBe(false);
  });
});

describe('computeTotals', () => {
  it('profit = commission + subscription + adRevenue - costs - employeeCommission (paid/refunded مال تاجر)', () => {
    const t = computeTotals({
      lines: [
        {
          paid: 100,
          supplied: 100,
          hold: 0,
          refunded: 0,
          commission: 10,
          gross: 115,
          netSales: 100,
        },
        {
          paid: 0,
          supplied: 0,
          hold: 50,
          refunded: 20,
          commission: 0,
          gross: 50,
          netSales: -20,
        },
      ],
      buckets: ['sold', 'refunded'],
      subscription: 300,
      adRevenue: 150,
      costs: 40,
    });
    expect(t.count).toBe(2);
    expect(t.soldCount).toBe(1);
    expect(t.refundedCount).toBe(1);
    expect(t.paid).toBe(100);
    expect(t.hold).toBe(50);
    expect(t.refunded).toBe(20);
    expect(t.netSales).toBe(80);
    expect(t.commission).toBe(10);
    expect(t.gross).toBe(165);
    // إيراد المنصة = عمولة 10 + اشتراك 300 + إعلانات 150؛ المدفوع
    // 100 والمسترد 20 أموال تجار لا يدخلان الربح.
    expect(t.platformRevenue).toBe(10 + 300 + 150);
    expect(t.profit).toBe(10 + 300 + 150 - 40);
    expect(t.employeeCommission).toBe(0);
    expect(t.profitFormula).toBe(
      'commission + subscription + adRevenue - costs - employeeCommission',
    );
  });

  it('employee commission is the only commission expense: it reduces profit', () => {
    const t = computeTotals({
      lines: [
        {
          paid: 100,
          supplied: 100,
          hold: 0,
          refunded: 0,
          commission: 10,
          gross: 115,
          netSales: 100,
        },
      ],
      buckets: ['sold'],
      subscription: 0,
      adRevenue: 0,
      costs: 0,
      employeeCommission: 5,
    });
    expect(t.employeeCommission).toBe(5);
    expect(t.commission).toBe(10); // عمولة التاجر دخل — لا تُطرح
    expect(t.profit).toBe(10 - 5);
  });

  it('عمولة التجار هي إيراد المنصة: تغيّر الربح، والمدفوع لا يغيّره', () => {
    // نفس المدفوع (مال التاجر) بعمولة 10 مرة و0 مرة — الربح يفرق
    // بالعمولة وحدها.
    const withComm = computeTotals({
      lines: [
        {
          paid: 100,
          supplied: 100,
          hold: 0,
          refunded: 0,
          commission: 10,
          gross: 115,
          netSales: 100,
        },
      ],
      buckets: ['sold'],
      subscription: 0,
      adRevenue: 0,
      costs: 0,
    });
    const noComm = computeTotals({
      lines: [
        {
          paid: 100,
          supplied: 100,
          hold: 0,
          refunded: 0,
          commission: 0,
          gross: 115,
          netSales: 100,
        },
      ],
      buckets: ['sold'],
      subscription: 0,
      adRevenue: 0,
      costs: 0,
    });
    expect(withComm.profit).toBe(10);
    expect(noComm.profit).toBe(0);
    expect(withComm.commission).toBe(10);
  });

  it('commissionSettled is informational only — it never enters the profit formula', () => {
    const t = computeTotals({
      lines: [
        {
          paid: 100,
          supplied: 100,
          hold: 0,
          refunded: 0,
          commission: 10,
          gross: 115,
          netSales: 100,
        },
      ],
      buckets: ['sold'],
      subscription: 300,
      adRevenue: 0,
      costs: 0,
      commissionSettled: 10,
    });
    // العمولة المسددة (10) لا تدخل؛ المتراكمة (10) هي الإيراد:
    // الربح = عمولة 10 + اشتراك 300 = 310 (المدفوع مال التاجر).
    expect(t.commissionSettled).toBe(10);
    expect(t.profit).toBe(10 + 300);
  });

  it('commissionSettled defaults to 0 when not supplied', () => {
    const t = computeTotals({
      lines: [],
      buckets: [],
      subscription: 0,
      adRevenue: 0,
      costs: 0,
    });
    expect(t.commissionSettled).toBe(0);
    expect(t.profit).toBe(0);
  });
});

describe('booking money — vendor payment policy split (Ahmed 2026-12-08 20:26/20:29/20:30)', () => {
  it('split_cash partially-paid: paid online = deposit, hold cash = balance', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'partially_paid',
      totalPrice: 200,
      paidAmount: 50,
      approvedRefundAmount: 0,
      paymentMethod: 'wallet',
      balanceMethod: 'cash_on_delivery',
      paidOnlineAmount: 50,
      paidCashAmount: 0,
      depositAmount: 50,
    });
    expect(m.paid).toBe(50);
    expect(m.paidOnline).toBe(50);
    expect(m.paidCash).toBe(0);
    expect(m.hold).toBe(150);
    expect(m.holdCash).toBe(150);
    expect(m.holdOnline).toBe(0);
  });
  it('split_cash before deposit: hold splits into deposit online + balance cash', () => {
    const m = bookingMoney({
      status: 'awaiting_payment_confirmation',
      paymentStatus: 'receipt_submitted',
      totalPrice: 200,
      paidAmount: 0,
      approvedRefundAmount: 0,
      paymentMethod: 'wallet',
      balanceMethod: 'cash_on_delivery',
      paidOnlineAmount: 0,
      paidCashAmount: 0,
      depositAmount: 50,
    });
    expect(m.paid).toBe(0);
    expect(m.hold).toBe(200);
    expect(m.holdOnline).toBe(50);
    expect(m.holdCash).toBe(150);
  });
  it('split_online partially-paid: hold online = balance', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'partially_paid',
      totalPrice: 200,
      paidAmount: 50,
      approvedRefundAmount: 0,
      paymentMethod: 'wallet',
      balanceMethod: 'online',
      paidOnlineAmount: 50,
      paidCashAmount: 0,
      depositAmount: 50,
    });
    expect(m.paidOnline).toBe(50);
    expect(m.holdOnline).toBe(150);
    expect(m.holdCash).toBe(0);
  });
  it('split_cash fully paid: paid splits online deposit + cash balance', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'paid',
      totalPrice: 200,
      paidAmount: 200,
      approvedRefundAmount: 0,
      paymentMethod: 'wallet',
      balanceMethod: 'cash_on_delivery',
      paidOnlineAmount: 50,
      paidCashAmount: 150,
    });
    expect(m.paid).toBe(200);
    expect(m.paidOnline).toBe(50);
    expect(m.paidCash).toBe(150);
    expect(m.hold).toBe(0);
  });
  it('cash_full pending_cod: hold cash = total, nothing paid', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'pending_cod',
      totalPrice: 200,
      paidAmount: 0,
      approvedRefundAmount: 0,
      paymentMethod: 'cash_on_delivery',
    });
    expect(m.paid).toBe(0);
    expect(m.hold).toBe(200);
    expect(m.holdCash).toBe(200);
    expect(m.holdOnline).toBe(0);
  });
  it('cash_full paid: paid cash = total', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'paid',
      totalPrice: 200,
      paidAmount: 200,
      approvedRefundAmount: 0,
      paymentMethod: 'cash_on_delivery',
      paidOnlineAmount: 0,
      paidCashAmount: 200,
    });
    expect(m.paidCash).toBe(200);
    expect(m.paidOnline).toBe(0);
  });
  it('legacy booking without tracking: paid falls back to payment method', () => {
    const m = bookingMoney({
      status: 'confirmed',
      paymentStatus: 'paid',
      totalPrice: 500,
      paidAmount: 500,
      approvedRefundAmount: 0,
      paymentMethod: 'wallet',
    });
    expect(m.paidOnline).toBe(500);
    expect(m.paidCash).toBe(0);
  });
  it('computeTotals reconciles the split: paid = paidOnline + paidCash, hold = holdOnline + holdCash', () => {
    const t = computeTotals({
      lines: [
        bookingMoney({
          status: 'confirmed',
          paymentStatus: 'partially_paid',
          totalPrice: 200,
          paidAmount: 50,
          approvedRefundAmount: 0,
          paymentMethod: 'wallet',
          balanceMethod: 'cash_on_delivery',
          paidOnlineAmount: 50,
          paidCashAmount: 0,
          depositAmount: 50,
        }),
        bookingMoney({
          status: 'confirmed',
          paymentStatus: 'pending_cod',
          totalPrice: 200,
          paidAmount: 0,
          approvedRefundAmount: 0,
          paymentMethod: 'cash_on_delivery',
        }),
      ],
      buckets: ['sold', 'pending'],
      subscription: 0,
      adRevenue: 0,
      costs: 0,
    });
    expect(t.paid).toBe(50);
    expect(t.paidOnline).toBe(50);
    expect(t.paidCash).toBe(0);
    expect(t.hold).toBe(350);
    expect(t.holdOnline).toBe(0);
    expect(t.holdCash).toBe(350);
    expect(t.paid).toBe(t.paidOnline + t.paidCash);
    expect(t.hold).toBe(t.holdOnline + t.holdCash);
  });
});

describe('bookingPaymentParts — employee commission accrues per payment (Ahmed 2026-12-08 20:31)', () => {
  it('deposit-only: one part, the deposit, at paidAt', () => {
    const d1 = new Date('2026-12-08T10:00:00Z');
    const parts = bookingPaymentParts({
      paidAmount: 50,
      paidOnlineAmount: 50,
      paidCashAmount: 0,
      paidAt: d1,
      balancePaidAt: null,
    });
    expect(parts).toEqual([{ amount: 50, at: d1 }]);
  });
  it('deposit + balance: two parts — balance at balancePaidAt, total = paid', () => {
    const d1 = new Date('2026-12-08T10:00:00Z');
    const d2 = new Date('2026-12-08T18:00:00Z');
    const parts = bookingPaymentParts({
      paidAmount: 200,
      paidOnlineAmount: 50,
      paidCashAmount: 150,
      paidAt: d1,
      balancePaidAt: d2,
    });
    expect(parts).toHaveLength(2);
    expect(parts[0]).toEqual({ amount: 50, at: d1 });
    expect(parts[1]).toEqual({ amount: 150, at: d2 });
    expect(parts.reduce((s, p) => s + p.amount, 0)).toBe(200);
  });
  it('cash_full: one cash part at balancePaidAt', () => {
    const d2 = new Date('2026-12-08T18:00:00Z');
    const parts = bookingPaymentParts({
      paidAmount: 200,
      paidOnlineAmount: 0,
      paidCashAmount: 200,
      paidAt: d2,
      balancePaidAt: d2,
    });
    expect(parts).toEqual([{ amount: 200, at: d2 }]);
  });
  it('unpaid booking: no parts', () => {
    expect(
      bookingPaymentParts({
        paidAmount: 0,
        paidOnlineAmount: 0,
        paidCashAmount: 0,
        paidAt: null,
        balancePaidAt: null,
      }),
    ).toEqual([]);
  });
  it('legacy row without tracking: one part with the full paid amount', () => {
    const d1 = new Date('2026-12-08T10:00:00Z');
    const parts = bookingPaymentParts({
      paidAmount: 500,
      paidOnlineAmount: 0,
      paidCashAmount: 0,
      paidAt: d1,
      balancePaidAt: null,
    });
    expect(parts).toEqual([{ amount: 500, at: d1 }]);
  });
});
