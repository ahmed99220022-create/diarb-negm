// اختبارات وحدة للمستحقات (ليه وعليه) — دوال نقية فقط.
import {
  cairoToday,
  dayKey,
  dueStatus,
  subscriptionArrears,
  bookingInstallmentBalance,
  codCashHeld,
  pendingRefundItem,
  rateAt,
  employeeCommissionDue,
  salaryRentDue,
  receivablesTotals,
} from './budget-receivables';
import type { ReceivableItem } from './budget-receivables';

describe('budget-receivables (pure)', () => {
  it('cairoToday يعطي YYYY-MM-DD وdayKey يقطع النصوص', () => {
    expect(cairoToday(new Date('2026-12-08T10:00:00+03:00'))).toBe(
      '2026-12-08',
    );
    expect(dayKey('2026-12-08T10:00:00.000Z')).toBe('2026-12-08');
    expect(dayKey(null)).toBeNull();
  });

  it('dueStatus: قبل اليوم متأخر، اليوم وبعده مستحق', () => {
    expect(dueStatus('2026-12-01', '2026-12-08')).toBe('overdue');
    expect(dueStatus('2026-12-08', '2026-12-08')).toBe('due');
    expect(dueStatus('2026-12-20', '2026-12-08')).toBe('due');
    expect(dueStatus(null, '2026-12-08')).toBe('due');
  });

  it('اشتراك متأخر: شهران غير مدفوعين بسعر الشهر، وبوابة نموذج الإيراد', () => {
    const base = {
      vendorId: 'v1',
      vendorName: 'مطعم',
      planName: 'أساسية',
      planPrice: 500,
      priceHistory: [],
      subs: [{ startsAt: '2026-10-01' }],
      payments: [
        {
          paidAt: '2026-10-05T00:00:00Z',
          periodStart: '2026-10-01',
          amount: 500,
        },
      ],
      revenueModel: 'subscription',
      today: '2026-12-08',
    };
    const items = subscriptionArrears(base);
    // أكتوبر مدفوع؛ نوفمبر متأخر وديسمبر مستحق.
    expect(items.map((i) => i.ref)).toEqual(['2026-11', '2026-12']);
    expect(items.map((i) => i.amount)).toEqual([500, 500]);
    expect(items.map((i) => i.status)).toEqual(['overdue', 'due']);
    expect(items[0].dueDate).toBe('2026-11-01');
    expect(items[0].side).toBe('due_to_us');
    // نموذج عمولة فقط بلا سجل شروط لا يجمع اشتراكات جديدة.
    expect(
      subscriptionArrears({ ...base, revenueModel: 'commission' }),
    ).toEqual([]);
    // شهر بسعر 0 لا دين فيه.
    expect(subscriptionArrears({ ...base, planPrice: 0 })).toEqual([]);
    // بلا اشتراك لا التزام.
    expect(subscriptionArrears({ ...base, subs: [], payments: [] })).toEqual(
      [],
    );
  });

  it('اشتراك ملغي: المتأخر التاريخي باقٍ ولا متأخرات جديدة بعد الإلغاء', () => {
    const items = subscriptionArrears({
      vendorId: 'v1',
      vendorName: 'مطعم',
      planName: 'أساسية',
      planPrice: 500,
      priceHistory: [],
      subs: [
        {
          startsAt: '2026-10-01',
          endsAt: '2026-11-15',
          status: 'cancelled',
        },
      ],
      payments: [],
      revenueModel: 'subscription',
      today: '2027-03-08',
    });
    // Oct + Nov (cancellation month) only — Dec..Mar accrue nothing.
    expect(items.map((i) => i.ref)).toEqual(['2026-10', '2026-11']);
    expect(items.map((i) => i.amount)).toEqual([500, 500]);
  });

  it('اشتراك متأخر: سعر الشهر من سجل الأسعار لا السعر الحالي', () => {
    const items = subscriptionArrears({
      vendorId: 'v1',
      vendorName: 'مطعم',
      planName: 'أساسية',
      planPrice: 600,
      priceHistory: [
        { priceMonthly: 500, validFrom: '2026-10-01T00:00:00Z', validTo: null },
      ],
      subs: [{ startsAt: '2026-11-01' }],
      payments: [],
      revenueModel: 'both',
      today: '2026-12-08',
    });
    expect(items.map((i) => i.amount)).toEqual([500, 500]);
  });

  it('مستحقات: دفعة جزئية تترك الباقي، والتخصيص الأقدم أولًا', () => {
    const items = subscriptionArrears({
      vendorId: 'v1',
      vendorName: 'مطعم',
      planName: 'أساسية',
      planPrice: 500,
      priceHistory: [],
      subs: [{ startsAt: '2026-10-01' }],
      // 700 في ديسمبر: تغطي أكتوبر كاملًا و200 من نوفمبر.
      payments: [
        {
          paidAt: '2026-12-05T00:00:00Z',
          periodStart: '2026-12-01',
          amount: 700,
        },
      ],
      revenueModel: 'subscription',
      today: '2026-12-08',
    });
    expect(items.map((i) => [i.ref, i.amount])).toEqual([
      ['2026-11', 300],
      ['2026-12', 500],
    ]);
  });

  it('مستحقات: شهر تجربة صفر، ومتأخرات ما قبل التبديل لعمولة-فقط باقية', () => {
    const items = subscriptionArrears({
      vendorId: 'v1',
      vendorName: 'مطعم',
      planName: 'أساسية',
      planPrice: 500,
      priceHistory: [],
      subs: [{ startsAt: '2026-09-01' }],
      payments: [],
      revenueModel: 'commission',
      termsHistory: [
        {
          revenueModel: 'subscription',
          amountMonthly: 500,
          commissionPercent: 0,
          kind: 'trial',
          validFrom: '2026-09-01T00:00:00Z',
          validTo: '2026-10-01T00:00:00Z',
        },
        {
          revenueModel: 'subscription',
          amountMonthly: 500,
          commissionPercent: 0,
          kind: 'terms',
          validFrom: '2026-10-01T00:00:00Z',
          validTo: '2026-12-01T00:00:00Z',
        },
        {
          revenueModel: 'commission',
          amountMonthly: 0,
          commissionPercent: 10,
          kind: 'terms',
          validFrom: '2026-12-01T00:00:00Z',
          validTo: null,
        },
      ],
      today: '2026-12-08',
    });
    // سبتمبر تجربة = صفر، ديسمبر عمولة-فقط = صفر، أكتوبر/نوفمبر دين تاريخي.
    expect(items.map((i) => [i.ref, i.amount])).toEqual([
      ['2026-10', 500],
      ['2026-11', 500],
    ]);
  });

  it('باقي قسط: جزئي مؤكد = الإجمالي − المدفوع؛ الملغي والمدفوع كاملًا بلا باقي', () => {
    const base = {
      id: 'b1',
      bookingNumber: 'BK-1',
      vendorId: 'v1',
      vendorName: 'قاعة',
      customerId: 'c1',
      customerName: 'عميل',
      totalPrice: 5000,
      paidAmount: 3000,
      date: '2026-12-20',
      status: 'confirmed',
      paymentStatus: 'partially_paid',
      today: '2026-12-08',
    };
    const item = bookingInstallmentBalance(base)!;
    expect(item.amount).toBe(2000);
    expect(item.kind).toBe('installment');
    expect(item.dueDate).toBe('2026-12-20');
    expect(item.status).toBe('due');
    expect(
      bookingInstallmentBalance({ ...base, status: 'cancelled' }),
    ).toBeNull();
    expect(
      bookingInstallmentBalance({
        ...base,
        paidAmount: 5000,
        paymentStatus: 'paid',
      }),
    ).toBeNull();
    expect(
      bookingInstallmentBalance({
        ...base,
        paymentStatus: 'awaiting_payment_confirmation',
        paidAmount: 0,
      }),
    ).toBeNull();
  });

  it('نقدية COD: مسلَّم + pending_cod + مندوب معيّن = بند؛ بلا مندوب لا بند', () => {
    const base = {
      orderId: 'o1',
      orderNumber: 'DN-1',
      total: 250,
      vendorId: 'v1',
      vendorName: 'مطعم',
      orderStatus: 'delivered',
      paymentStatus: 'pending_cod',
      paymentMethod: 'cash_on_delivery',
      delivery: { courierId: 'cr1', deliveredAt: '2026-12-08T09:00:00Z' },
      courierName: 'مندوب',
      companyName: 'شركة البراق',
      today: '2026-12-08',
    };
    const item = codCashHeld(base)!;
    expect(item.amount).toBe(250);
    expect(item.debtorName).toBe('شركة البراق');
    expect(item.kind).toBe('delivery_company');
    expect(codCashHeld({ ...base, delivery: null })).toBeNull();
    expect(codCashHeld({ ...base, orderStatus: 'confirmed' })).toBeNull();
    expect(codCashHeld({ ...base, paymentStatus: 'paid' })).toBeNull();
    // بلا شركة: المدين اسم المندوب نفسه.
    expect(codCashHeld({ ...base, companyName: null })!.debtorName).toBe(
      'مندوب',
    );
    // رصيد محفظة مطبَّق ليس نقدًا بحوزة المندوب.
    expect(codCashHeld({ ...base, walletCreditApplied: 100 })!.amount).toBe(
      150,
    );
    expect(codCashHeld({ ...base, walletCreditApplied: 250 })).toBeNull();
    // split_cash: deposit online, balance 150 cash at the door is
    // courier-held vendor money (was: zero debt).
    const split = codCashHeld({
      ...base,
      paymentStatus: 'partially_paid',
      paymentModeSnapshot: 'split_cash',
      balanceMethod: 'cash_on_delivery',
      balanceDue: 150,
    })!;
    expect(split.amount).toBe(150);
    expect(split.debtorId).toBe(base.delivery.courierId);
    // split_online balance is not courier cash.
    expect(
      codCashHeld({
        ...base,
        paymentStatus: 'partially_paid',
        paymentModeSnapshot: 'split_online',
        balanceMethod: 'online',
        balanceDue: 150,
      }),
    ).toBeNull();
  });

  it('مسترد معلّق: pending/approved/cash_pending_admin بمبلغ > 0؛ المُسوّى والمرفوض والصفر خارجها', () => {
    const base = {
      id: 'r1',
      requestNumber: 'RF-1',
      vendorId: 'v1',
      vendorName: 'مطعم',
      customerId: 'c1',
      customerName: 'عميل',
      kind: 'order',
      orderNumber: 'DN-1',
      bookingNumber: null,
      amount: 120,
      status: 'pending',
      ruleLabelAr: 'إلغاء',
      proofImageUrl: null,
      proofNote: null,
      createdAt: '2026-12-01T00:00:00Z',
      today: '2026-12-08',
    };
    const item = pendingRefundItem(base)!;
    expect(item.side).toBe('due_from_us');
    expect(item.debtorName).toBe('مطعم');
    expect(item.creditorName).toBe('عميل');
    expect(item.status).toBe('due'); // عمر 7 أيام بالضبط — ليس متأخرًا.
    expect(item.details).toMatchObject({ ageDays: 7, hasProof: false });
    expect(
      pendingRefundItem({ ...base, createdAt: '2026-11-01T00:00:00Z' })!.status,
    ).toBe('overdue');
    expect(pendingRefundItem({ ...base, status: 'settled_wallet' })).toBeNull();
    expect(pendingRefundItem({ ...base, status: 'rejected' })).toBeNull();
    expect(pendingRefundItem({ ...base, amount: 0 })).toBeNull();
    const proof = pendingRefundItem({
      ...base,
      status: 'cash_pending_admin',
      proofNote: 'إيصال 123',
    })!;
    expect(proof.details).toMatchObject({
      hasProof: true,
      refundStatus: 'cash_pending_admin',
    });
  });

  it('rateAt: أحدث نسبة سارية وقت الطلب؛ بلا سجل = 0', () => {
    const rates = [
      { ratePercent: 1, effectiveFrom: '2026-01-01T00:00:00Z' },
      { ratePercent: 2, effectiveFrom: '2026-12-01T00:00:00Z' },
    ];
    expect(rateAt(rates, '2026-06-01T00:00:00Z')).toBe(1);
    expect(rateAt(rates, '2026-12-05T00:00:00Z')).toBe(2);
    expect(rateAt(rates, '2025-06-01T00:00:00Z')).toBe(0);
    expect(rateAt([], '2026-06-01T00:00:00Z')).toBe(0);
  });

  it('عمولة موظف: مباع × النسبة وقت إنشائه − مسترد معتمد؛ فترة «اتدفعت» تُستبعد؛ لا تقل عن صفر', () => {
    const input = {
      employeeId: 'e1',
      employeeName: 'منى',
      today: '2026-12-08',
      rates: [{ ratePercent: 2, effectiveFrom: '2026-01-01T00:00:00Z' }],
      orders: [
        {
          vendorId: 'v1',
          total: 1000,
          status: 'delivered',
          createdAt: '2026-12-02T00:00:00Z',
        },
        {
          vendorId: 'v1',
          total: 500,
          status: 'cancelled',
          createdAt: '2026-12-02T00:00:00Z',
        },
        {
          vendorId: 'v1',
          total: 300,
          status: 'new',
          createdAt: '2026-12-02T00:00:00Z',
        },
      ],
      refunds: [{ vendorId: 'v1', amount: 100, at: '2026-12-03T00:00:00Z' }],
      paidPeriods: [],
      vendorNames: new Map([['v1', 'مطعم']]),
    };
    // 1000×2% − 100×2% = 18.
    expect(employeeCommissionDue(input)!.amount).toBe(18);
    // طلب داخل فترة «اتدفعت» لا عمولة عليه.
    const paid = employeeCommissionDue({
      ...input,
      paidPeriods: [{ fromDate: '2026-12-01', toDate: '2026-12-31' }],
    });
    expect(paid).toBeNull();
    // بلا نسب لا عمولة.
    expect(employeeCommissionDue({ ...input, rates: [] })).toBeNull();
  });

  it('راتب/إيجار: مستقبلي خلال 30 يومًا في الفئتين فقط؛ الماضي وفئة أخرى خارجها', () => {
    const costs = [
      {
        id: 'c1',
        label: 'راتب ديسمبر',
        amount: 5000,
        date: '2026-12-20',
        categoryName: 'رواتب الموظفين',
      },
      {
        id: 'c2',
        label: 'إيجار يناير',
        amount: 3000,
        date: '2027-01-05',
        categoryName: 'إيجارات',
      },
      {
        id: 'c3',
        label: 'إيجار نوفمبر',
        amount: 3000,
        date: '2026-11-01',
        categoryName: 'إيجارات',
      },
      {
        id: 'c4',
        label: 'إنترنت',
        amount: 500,
        date: '2026-12-20',
        categoryName: 'استضافات',
      },
      {
        id: 'c5',
        label: 'راتب بعيد',
        amount: 5000,
        date: '2027-03-01',
        categoryName: 'رواتب الموظفين',
      },
    ];
    const items = salaryRentDue(costs, '2026-12-08');
    expect(items.map((i) => i.id)).toEqual(['sched:c1', 'sched:c2']);
    expect(items.every((i) => i.status === 'due_soon')).toBe(true);
  });

  it('الإجماليات: ليه − عليه = الصافي', () => {
    const t = receivablesTotals([
      { side: 'due_to_us', amount: 100 } as unknown as ReceivableItem,
      { side: 'due_to_us', amount: 50 } as unknown as ReceivableItem,
      { side: 'due_from_us', amount: 30 } as unknown as ReceivableItem,
    ]);
    expect(t).toEqual({
      dueToUs: 150,
      dueFromUs: 30,
      net: 120,
      countToUs: 2,
      countFromUs: 1,
    });
  });
});
