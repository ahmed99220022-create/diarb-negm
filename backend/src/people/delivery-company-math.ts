// حسابات مستحقات شركة التوصيل — دوال نقية بلا قاعدة بيانات ولا Nest،
// قابلة لاختبار الوحدة في عزلة (نفس نمط people/subscription-math.ts).
//
// القواعد (أحمد 2026-12-08 — محاسبة شركة التوصيل زي التجار بالظبط):
// - نموذج الإيراد: اشتراك فقط / عمولة فقط / الاتنان. شركة بلا نموذج
//   (null) أو بمبالغ صفر = غير قابلة للمحاسبة (billable false).
// - الاشتراك: مبلغ شهري ثابت عن كل شهر تقويمي من شهر إنشاء الشركة
//   حتى الشهر الحالي؛ الشهر يُسعَّر من سجل الشروط الساري فيه
//   (تعديل الشروط لا يعيد تسعير شهر مضى — يسري لقدام بس).
// - العمولة: نسبة % من أجرة التوصيل (Delivery.fee) لكل طلب نفذه
//   مناديب الشركة فعلًا (status delivered)، بالنسبة السارية وقت
//   التسليم — لا عمولة على طلب ملغى أو لم يكتمل.
// - الدفعات المسجلة تُخصم من المستحق؛ مستحق شهر الاشتراك هو
//   مبلغه ناقص ما دُفع له فعلًا (periodStart في ذلك الشهر) —
//   دفعة جزئية لا تصفّر الشهر، والباقي يفضل مستحقًا ويقبل
//   التكملة (إصلاح فلوس 2026-12-11).
import { monthKey, monthBoundsOf, shiftMonthKey } from '../calendar';
import { subscriptionAccrues, commissionAccrues } from '../commission';
import { round2, commissionOf, addMoney, subMoney, sumMoney } from '../money';

export { round2 };

export type CompanyRateRow = {
  revenueModel: string | null;
  subscriptionAmountMonthly: number;
  commissionPercent: number;
  validFrom: Date | string;
  validTo?: Date | string | null;
};

export type CompanyDeliveryRow = {
  id: string;
  orderId: string;
  orderNumber?: string | null;
  courierId: string;
  courierName?: string | null;
  fee: number;
  deliveredAt: Date | string;
};

export type CompanyPaymentRow = {
  kind: 'subscription' | 'commission';
  amount: number;
  paidAt: Date | string;
  periodStart?: string | null;
  periodEnd?: string | null;
};

// التقريب العشري الموحّد في ../money.ts (R2-D102).

/** هل الشركة قابلة للمحاسبة؟ نموذج موجود + مبلغ/نسبة أكبر من صفر
 *  في الجانب الذي يشمله النموذج. شركة 0 جنيه (اشتراك 0 أو عمولة 0%)
 *  لا تستحق شيئًا أبدًا — مثل التاجر 0 جنيه. */
// هل الشركة قابلة للمحاسبة (نموذج موجود ومبلغ/نسبة أكبر من صفر)؟
export function companyBillable(
  model: string | null | undefined,
  subscriptionAmountMonthly: number,
  commissionPercent: number,
): boolean {
  if (!model) return false;
  if (subscriptionAccrues(model) && Number(subscriptionAmountMonthly) > 0)
    return true;
  if (commissionAccrues(model) && Number(commissionPercent) > 0) return true;
  return false;
}

/** صف الشروط الساري في شهر تقويمي — نفس قاعدة التداخل في
 *  priceAtMonth (D-17): الصف الذي يغطي الشهر (validFrom <= آخر يوم
 *  والـ validTo فارغ أو بعد أول يوم)؛ الأحدث validFrom يفوز. لا صف
 *  يغطي الشهر (الشهر قبل أول سجل) → أقدم صف (سعره هو الأصلي). */
// صف الشروط الساري في شهر ما (الأحدث الذي يغطيه، أو الأقدم إن سبقه).
export function rateRowCoveringMonth(
  history: CompanyRateRow[],
  yyyyMm: string,
): CompanyRateRow | null {
  if (!history.length) return null;
  const { first, last } = monthBoundsOf(yyyyMm);
  const firstTs = new Date(first + 'T00:00:00').getTime();
  const lastTs = new Date(last + 'T23:59:59').getTime();
  let best: CompanyRateRow | null = null;
  let earliest: CompanyRateRow | null = null;
  for (const h of history) {
    const fromTs = new Date(h.validFrom).getTime();
    if (isNaN(fromTs)) continue;
    if (!earliest || fromTs < new Date(earliest.validFrom).getTime())
      earliest = h;
    const toTs = h.validTo ? new Date(h.validTo).getTime() : Infinity;
    if (fromTs <= lastTs && toTs > firstTs) {
      if (!best || fromTs >= new Date(best.validFrom).getTime()) best = h;
    }
  }
  return best ?? earliest;
}

/** صف الشروط الساري في لحظة ما (للعمولة وقت التسليم): الصف الذي
 *  validFrom <= اللحظة < validTo (أو validTo فارغ)؛ الأحدث يفوز.
 *  لحظة قبل أول سجل → أقدم صف (الشروط الأصلية). */
// صف الشروط الساري في لحظة ما (الأحدث الذي يغطيها).
export function rateRowAtDate(
  history: CompanyRateRow[],
  at: Date | string,
): CompanyRateRow | null {
  if (!history.length) return null;
  const ts = new Date(at).getTime();
  if (isNaN(ts)) return null;
  let best: CompanyRateRow | null = null;
  let earliest: CompanyRateRow | null = null;
  for (const h of history) {
    const fromTs = new Date(h.validFrom).getTime();
    if (isNaN(fromTs)) continue;
    if (!earliest || fromTs < new Date(earliest.validFrom).getTime())
      earliest = h;
    const toTs = h.validTo ? new Date(h.validTo).getTime() : Infinity;
    if (fromTs <= ts && toTs > ts) {
      if (!best || fromTs >= new Date(best.validFrom).getTime()) best = h;
    }
  }
  return best ?? earliest;
}

/** مبلغ الاشتراك المستحق عن شهر: من صف الشروط الساري فيه، صفر إن
 *  كان نموذج ذلك الصف لا يشمل الاشتراك. بلا سجل إطلاقًا → الشروط
 *  الحالية (احتياطي للشركات القديمة قبل وجود السجل). */
// مبلغ الاشتراك المستحق عن شهر من صف الشروط الساري فيه.
export function subscriptionAmountAtMonth(
  history: CompanyRateRow[],
  currentModel: string | null,
  currentAmount: number,
  yyyyMm: string,
): number {
  const row = rateRowCoveringMonth(history, yyyyMm);
  if (!row)
    return subscriptionAccrues(currentModel) ? Number(currentAmount) || 0 : 0;
  return subscriptionAccrues(row.revenueModel)
    ? Number(row.subscriptionAmountMonthly) || 0
    : 0;
}

/** نسبة العمولة السارية في لحظة: من صف الشروط الساري فيها، صفر إن
 *  كان نموذجه لا يشمل العمولة. بلا سجل → النسبة الحالية. */
// نسبة العمولة السارية في لحظة من صف الشروط الساري فيها.
export function commissionPercentAtDate(
  history: CompanyRateRow[],
  currentModel: string | null,
  currentPercent: number,
  at: Date | string,
): number {
  const row = rateRowAtDate(history, at);
  if (!row)
    return commissionAccrues(currentModel) ? Number(currentPercent) || 0 : 0;
  return commissionAccrues(row.revenueModel)
    ? Number(row.commissionPercent) || 0
    : 0;
}

export interface CompanyBillingMonth {
  month: string;
  amount: number;
  paid: number;
  due: number;
  paidAt: string | null;
}

export interface CompanyBillingOrder {
  deliveryId: string;
  orderId: string;
  orderNumber: string | null;
  courierId: string;
  courierName: string | null;
  fee: number;
  rate: number;
  commission: number;
  deliveredAt: string;
}

export interface CompanyBilling {
  companyId: string;
  billable: boolean;
  revenueModel: string | null;
  subscription: {
    months: CompanyBillingMonth[];
    totalDue: number;
    totalPaid: number;
    balance: number;
  };
  commission: {
    orders: CompanyBillingOrder[];
    totalAccrued: number;
    totalPaid: number;
    balance: number;
  };
  totals: { due: number; paid: number; balance: number };
}

/** كشف حساب شركة توصيل كامل: اشتراكات الشهور + عمولة الطلبات
 *  المنفذة − الدفعات المسجلة. `from`/`to` بصيغة YYYY-MM-DD تضيّق
 *  النطاق المعروض (الشهور والطلبات والدفعات)؛ بلا نطاق = كل شيء من
 *  شهر إنشاء الشركة حتى الشهر الحالي. */
// كشف حساب شركة: اشتراكات الشهور + عمولة المنفذ − الدفعات.
export function computeCompanyBilling(args: {
  companyId: string;
  createdAt: Date | string;
  revenueModel: string | null;
  subscriptionAmountMonthly: number;
  commissionPercent: number;
  history: CompanyRateRow[];
  deliveries: CompanyDeliveryRow[];
  payments: CompanyPaymentRow[];
  from?: string | null;
  to?: string | null;
  now?: Date;
}): CompanyBilling {
  const now = args.now ?? new Date();
  const curMonth = monthKey(now);
  const firstMonth = monthKey(new Date(args.createdAt));
  const fromMonth = args.from ? args.from.slice(0, 7) : null;
  const toMonth = args.to ? args.to.slice(0, 7) : null;
  const startMonth =
    fromMonth && fromMonth > firstMonth ? fromMonth : firstMonth;
  const endMonth = toMonth && toMonth < curMonth ? toMonth : curMonth;
  const inDayRange = (d: Date | string): boolean => {
    // التاريخ المحلي (الخادم مثبّت على Africa/Cairo في main.ts) —
    // لا toISOString (UTC) حتى لا يزيح يومًا قرب منتصف الليل.
    const dt = new Date(d);
    const p = (n: number) => String(n).padStart(2, '0');
    const key = `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}`;
    if (args.from && key < args.from) return false;
    if (args.to && key > args.to) return false;
    return true;
  };

  const subPayments = args.payments.filter(
    (p) => p.kind === 'subscription' && inDayRange(p.paidAt),
  );
  const commPayments = args.payments.filter(
    (p) => p.kind === 'commission' && inDayRange(p.paidAt),
  );
  const paidMonthKeys = new Set(
    subPayments.map((p) => {
      const ps = p.periodStart ? String(p.periodStart).slice(0, 7) : null;
      return ps ?? monthKey(new Date(p.paidAt));
    }),
  );
  const paidMonthAmount = new Map<string, number>();
  const paidMonthAt = new Map<string, string>();
  for (const p of subPayments) {
    const key = p.periodStart
      ? String(p.periodStart).slice(0, 7)
      : monthKey(new Date(p.paidAt));
    paidMonthAmount.set(key, addMoney(paidMonthAmount.get(key) ?? 0, p.amount));
    if (!paidMonthAt.has(key))
      paidMonthAt.set(key, new Date(p.paidAt).toISOString());
  }

  const months: CompanyBillingMonth[] = [];
  let subDue = 0;
  let subPaid = 0;
  let cur = startMonth;
  let guard = 0;
  while (cur <= endMonth && guard++ < 1200) {
    const amount = subscriptionAmountAtMonth(
      args.history,
      args.revenueModel,
      args.subscriptionAmountMonthly,
      cur,
    );
    const paid = paidMonthKeys.has(cur) ? (paidMonthAmount.get(cur) ?? 0) : 0;
    // دفعة جزئية لا تصفّر الشهر: المستحق = المبلغ − المدفوع له
    // (أرضية صفر — زيادة مدفوعة قديمة لا تصنع رصيدًا سالبًا).
    const due = Math.max(0, subMoney(amount, paid));
    months.push({
      month: cur,
      amount: round2(amount),
      paid: round2(paid),
      due,
      paidAt: paidMonthAt.get(cur) ?? null,
    });
    subDue = addMoney(subDue, due);
    subPaid = addMoney(subPaid, paid);
    cur = shiftMonthKey(cur, 1);
  }

  const orders: CompanyBillingOrder[] = [];
  let commAccrued = 0;
  for (const d of args.deliveries) {
    if (!inDayRange(d.deliveredAt)) continue;
    const rate = commissionPercentAtDate(
      args.history,
      args.revenueModel,
      args.commissionPercent,
      d.deliveredAt,
    );
    const commission = commissionOf(Number(d.fee), rate);
    orders.push({
      deliveryId: d.id,
      orderId: d.orderId,
      orderNumber: d.orderNumber ?? null,
      courierId: d.courierId,
      courierName: d.courierName ?? null,
      fee: round2(Number(d.fee)),
      rate,
      commission,
      deliveredAt: new Date(d.deliveredAt).toISOString(),
    });
    commAccrued = addMoney(commAccrued, commission);
  }
  orders.sort((a, b) => a.deliveredAt.localeCompare(b.deliveredAt));
  const commPaid = sumMoney(commPayments.map((p) => p.amount));

  const billable = companyBillable(
    args.revenueModel,
    args.subscriptionAmountMonthly,
    args.commissionPercent,
  );
  const totals = {
    due: addMoney(subDue, subMoney(commAccrued, commPaid)),
    paid: addMoney(subPaid, commPaid),
    balance: subMoney(addMoney(subDue, commAccrued), commPaid),
  };
  return {
    companyId: args.companyId,
    billable,
    revenueModel: args.revenueModel,
    subscription: {
      months,
      totalDue: subDue,
      totalPaid: subPaid,
      balance: subDue,
    },
    commission: {
      orders,
      totalAccrued: commAccrued,
      totalPaid: commPaid,
      balance: subMoney(commAccrued, commPaid),
    },
    totals,
  };
}
