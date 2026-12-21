// عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01) —
// الحساب النقي هنا فقط، بلا Nest وبلا قاعدة بيانات (نفس نمط
// finance-buckets.ts)، حتى يغطيها الـ unit spec دون تشغيل أي شيء.
//
// القواعد (من المواصفة):
// - المنفذ = طلبات بحالة مباعة (نفس تعريف التقارير المالية
//   isSoldOrderStatus: مؤكد/تحضير/مع المندوب/في الطريق/تم التسليم)
//   وبمبلغ المحصّل فعلًا (تدقيق 2026-12-10: العمولة على المحصّل
//   بس — طلب مؤكد لسه ما اتدفعش أو COD لسه ما اتسلّمش عمولته صفر
//   لحد ما يتحصّل، والجزئي المسترد أساسه المستلم الأصلي ثم يُخصم
//   المسترد مرة واحدة). المتصل يمرر total = المحصّل عبر
//   employeeOrderCollected أدناه.
// - المعلّق = بانتظار تأكيد الدفع أو جديد — يُعرض لوحده ولا يدخل
//   في الصافي. الملغي لا يُحسب في أي عمود.
// - المسترد = الاستردادات المعتمدة فقط (المتصل يصفّيها).
// - الصافي = المنفذ − المسترد (لا يقل عن صفر).
// - العمولة = مجموع (كل طلب منفذ × النسبة السارية وقت إنشائه) −
//   مجموع (كل استرداد × النسبة السارية وقت اعتماده)، لا تقل عن صفر.
//   تغيير النسبة يسري من تاريخه لقدام مش بأثر رجعي.
// - المبلغ المحسوب هو total الطلب (مال التاجر فقط — رسوم التوصيل
//   كاش للمندوب ولا تدخل).
import {
  isSoldOrderStatus,
  round2,
  orderMoney,
} from './finance/finance-buckets';
import { commissionOf, addMoney, subMoney, sumMoney } from './money';

/** سجل نسبة: النسبة + تاريخ سريانها. */
export interface CommissionRateRow {
  ratePercent: number;
  effectiveFrom: Date | string;
}
/** طلب داخل نطاق التقرير. */
export interface CommissionOrderRow {
  vendorId: string;
  total: number;
  status: string;
  createdAt: Date | string;
}
/** استرداد معتمد داخل نطاق التقرير (at = وقت الاعتماد وإلا الإنشاء). */
export interface CommissionRefundRow {
  vendorId: string;
  amount: number;
  at: Date | string;
}

/** حالات الطلب المعلّقة (لسه متنفذتش ولا اتلغت): تُعرض ولا تدخل الصافي. */
export const PENDING_ORDER_STATUSES = [
  'awaiting_payment_confirmation',
  'new',
] as const;

/** النسبة السارية في لحظة معينة: أحدث سجل effectiveFrom <= at،
 *  وإن لم يوجد سجل بعد = 0 (بلا نسبة محددة = بلا عمولة). */
export function rateAt(rates: CommissionRateRow[], at: Date | string): number {
  const t = new Date(at).getTime();
  let best: CommissionRateRow | null = null;
  for (const r of rates) {
    const from = new Date(r.effectiveFrom).getTime();
    if (from <= t && (!best || from > new Date(best.effectiveFrom).getTime()))
      best = r;
  }
  return best ? Number(best.ratePercent) || 0 : 0;
}

export interface VendorCommissionTotals {
  vendorId: string;
  executedCount: number;
  executedTotal: number;
  pendingCount: number;
  pendingTotal: number;
  refundedCount: number;
  refundedTotal: number;
  /** الصافي = المنفذ − المسترد، لا يقل عن صفر. */
  net: number;
  /** العمولة المستحقة لهذا التاجر في الفترة. */
  commission: number;
  /** النسب التي طُبقت فعلًا على طلبات/استردادات هذا التاجر. */
  ratesUsed: number[];
}

export interface EmployeeCommissionTotals {
  executedCount: number;
  executedTotal: number;
  pendingCount: number;
  pendingTotal: number;
  refundedCount: number;
  refundedTotal: number;
  net: number;
  commission: number;
  ratesUsed: number[];
  perVendor: VendorCommissionTotals[];
}

/** يحسب عمولة موظف واحد على تجاره في فترة: المنفذ/المعلّق/المسترد
 *  والصافي والعمولة + تفصيلة كل تاجر. الطلبات والاستردادات هنا
 *  مصفّاة أصلًا على تجار الموظف والفترة (المتصل مسؤول عن النطاق). */
export function computeEmployeeCommission(
  orders: CommissionOrderRow[],
  refunds: CommissionRefundRow[],
  rates: CommissionRateRow[],
): EmployeeCommissionTotals {
  const byVendor = new Map<string, VendorCommissionTotals>();
  const touch = (vendorId: string): VendorCommissionTotals => {
    let v = byVendor.get(vendorId);
    if (!v) {
      v = {
        vendorId,
        executedCount: 0,
        executedTotal: 0,
        pendingCount: 0,
        pendingTotal: 0,
        refundedCount: 0,
        refundedTotal: 0,
        net: 0,
        commission: 0,
        ratesUsed: [],
      };
      byVendor.set(vendorId, v);
    }
    return v;
  };
  const noteRate = (v: VendorCommissionTotals, rate: number) => {
    if (v.ratesUsed.indexOf(rate) === -1) v.ratesUsed.push(rate);
  };
  for (const o of orders) {
    const v = touch(o.vendorId);
    const total = round2(Number(o.total) || 0);
    if (isSoldOrderStatus(o.status)) {
      const rate = rateAt(rates, o.createdAt);
      v.executedCount += 1;
      v.executedTotal = addMoney(v.executedTotal, total);
      v.commission = addMoney(v.commission, commissionOf(total, rate));
      noteRate(v, rate);
    } else if (
      (PENDING_ORDER_STATUSES as readonly string[]).includes(o.status)
    ) {
      v.pendingCount += 1;
      v.pendingTotal = addMoney(v.pendingTotal, total);
    }
    // الملغي (cancelled) لا يُحسب في أي عمود.
  }
  for (const r of refunds) {
    const v = touch(r.vendorId);
    const amount = round2(Number(r.amount) || 0);
    const rate = rateAt(rates, r.at);
    v.refundedCount += 1;
    v.refundedTotal = addMoney(v.refundedTotal, amount);
    v.commission = subMoney(v.commission, commissionOf(amount, rate));
    noteRate(v, rate);
  }
  const perVendor = [...byVendor.values()].map((v) => ({
    ...v,
    net: Math.max(0, subMoney(v.executedTotal, v.refundedTotal)),
    commission: Math.max(0, round2(v.commission)),
  }));
  const sum = (
    k:
      | 'executedCount'
      | 'executedTotal'
      | 'pendingCount'
      | 'pendingTotal'
      | 'refundedCount'
      | 'refundedTotal'
      | 'net'
      | 'commission',
  ) => sumMoney(perVendor.map((v) => v[k]));
  const ratesUsed = [...new Set(perVendor.flatMap((v) => v.ratesUsed))].sort(
    (a, b) => a - b,
  );
  return {
    executedCount: sum('executedCount'),
    executedTotal: sum('executedTotal'),
    pendingCount: sum('pendingCount'),
    pendingTotal: sum('pendingTotal'),
    refundedCount: sum('refundedCount'),
    refundedTotal: sum('refundedTotal'),
    net: sum('net'),
    commission: Math.max(0, sum('commission')),
    ratesUsed,
    perVendor,
  };
}

/** المحصّل فعلًا من طلب واحد (أساس عمولة الموظف): نفس orderMoney
 *  في التقارير — مدفوع أونلاين بإجماليه الأصلي (لقطة الاسترداد
 *  الجزئي)، وكاش عند التسليم، وغيره صفر. */
export function employeeOrderCollected(o: {
  status: string;
  paymentMethod?: string | null;
  paymentStatus: string;
  total: number;
  subtotal?: number;
  cashOnDeliveryFee?: number;
  originalTotal?: number | null;
  paymentModeSnapshot?: string | null;
  amountDueNow?: number | string | null;
  balanceDue?: number | string | null;
  balancePaidAt?: Date | string | null;
}): number {
  return orderMoney({
    status: o.status,
    paymentMethod: o.paymentMethod ?? null,
    paymentStatus: o.paymentStatus,
    total: Number(o.total),
    subtotal: Number(o.subtotal ?? o.total),
    cashOnDeliveryFee: Number(o.cashOnDeliveryFee ?? 0),
    approvedRefundAmount: 0,
    commissionRate: 0,
    commissionAccrues: false,
    paidTotal: o.originalTotal ?? undefined,
    paymentModeSnapshot: o.paymentModeSnapshot ?? null,
    amountDueNow: o.amountDueNow ?? null,
    balanceDue: o.balanceDue ?? null,
    balancePaidAt: o.balancePaidAt ?? null,
  }).paid;
}
