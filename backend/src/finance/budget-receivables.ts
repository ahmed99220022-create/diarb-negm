// المستحقات (ليه وعليه) — شريحة 5 من 8 من منسق ميزانية الشركة.
// دوال نقية بلا Nest وبلا قاعدة بيانات: كل قاعدة حساب هنا، والخادم
// (finance.module.ts) يجمع الصفوف فقط ويمررها — نفس نمط
// finance-buckets.ts و employee-commission.ts. لا تُغيّر أي قاعدة
// محاسبية: معادلة الربح الثابتة لا تُحسب هنا أصلًا، والمبالغ تُقرأ
// من السجلات القائمة لا تُخترع.
//
// المصادر (على main @ a0a5b21):
// - اشتراكات متأخرة: نفس رياضيات ملخص الاشتراكات (unpaidMonths +
//   priceAtMonth من people/subscription-math.ts) — شهور غير مدفوعة
//   بسعر الشهر نفسه، وبوابة نموذج الإيراد (اشتراك فقط يجمع، عمولة
//   فقط لا يجمع)؛ شهر بسعر 0 لا دين فيه (قاعدة R45: مستحق 0 لا يوقف
//   ولا يُحسب دينًا).
// - باقي قسط: حجز paymentStatus = 'partially_paid' (أو مدفوع جزئيًا
//   ومؤكد/مكتمل) — الباقي = الإجمالي − المدفوع، والاستحقاق = تاريخ
//   الحجز. على main لا توجد لقطة سياسة دفع (paymentMode /
//   balanceMethod / balancePaidAt — فرع fix-vendor-payment-policy):
//   عند الدمج تُؤخذ طريقة تحصيل الباقي (كاش/أونلاين عند الحضور) من
//   اللقطة، وتُستبدل هذه الدالة بـ bookingPaymentParts لذلك الفرع
//   لتفصيلة الجزأين؛ مبلغ الباقي نفسه لا يتغير.
// - نقدية COD بحوزة شركة التوصيل: طلب COD مسلَّم (paymentStatus ما
//   زال 'pending_cod' — لا يوجد انتقال pending_cod ← paid في الكود)
//   وله مهمة توصيل بمندوب معيّن — النقدية (مال التاجر فقط، بلا رسوم
//   التوصيل فهي أجرة المندوب) بحوزة المندوب/شركته حتى تُسلَّم.
// - عمولة موظف: نموذجها في فرع fix-employee-referral-commission
//   (Vendor.recruitedByEmployeeId + جدولا employee_commission_rates
//   و employee_commission_payments) — غير موجود على main، فيُقرأ
//   دفاعيًا فقط إن وُجدت الجداول (الخادم يفحص information_schema)؛
//   القاعدة هنا هي نفس قاعدة computeEmployeeCommission لذلك الفرع
//   (مباع × النسبة السارية وقت إنشاء الطلب − مسترد معتمد × النسبة
//   وقت اعتماده، خارج فترات «اتدفعت»، ولا تقل عن صفر)، وعند الدمج
//   تُستبدل بالاستيراد منه لا بنسخة ثانية.
// - مسترد معلّق: سجل استرداد RF-... بحالة pending/approved/
//   cash_pending_admin ومبلغ > 0 — مدين به التاجر للعميل. فرع
//   fix-refund-loop (دورة الاسترداد الكاملة) غير موجود وقت كتابة
//   هذه الشريحة (فرعه عند a0a5b21 بلا أي فرق عن main — تحققت بنفسي
//   بـ git diff)؛ عند الدمج تنقسم البنود إلى «بانتظار دفع التاجر»
//   و«بانتظار تأكيد العميل» (بعد تسجيل الإيصال) وتسقط المُسوّاة،
//   وشكل البند هنا يحمل أصلًا حقلي الإثبات (proof) والحالة.
// - راتب/إيجار قرب موعده: مصروف مجدول بتاريخ مستقبلي (خلال 30
//   يومًا) في فئتي رواتب/إيجارات من فرع fix-company-expenses
//   (PlatformCost.categoryId + جدول expense_categories) — غير
//   موجود على main، فيُقرأ دفاعيًا فقط إن وُجد؛ مصروف بتاريخ ماضٍ
//   تكلفة واقعة لا مستحق، فلا يدخل هنا.
// - تسوية تاجر بانتظار الصرف: Settlement بحالة 'review' وصافٍ > 0
//   (إضافة موثقة: سجل قائم على main، والمنصة مدينة به للتاجر).
import { round2, isSoldOrderStatus } from './finance-buckets';
import { commissionOf } from '../money';
import {
  unpaidMonths,
  priceAtMonth,
  subscriptionMonthAccrues,
} from '../people/subscription-math';
import {
  vendorSubscriptionDueForMonth,
  owedSubscriptionMonths,
  type VendorTermsRow,
} from '../people/vendor-terms-math';
import { nameMatches } from '../report-filters';
import type { ResolvedReportFilters } from '../report-filters';

/** اليوم بتقويم القاهرة YYYY-MM-DD. */
// اليوم بتقويم القاهرة.
export function cairoToday(d = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** يوم YYYY-MM-DD من قيمة تاريخ/نص (أول 10 أحرف للنصوص). */
export function dayKey(v: Date | string | null | undefined): string | null {
  if (v == null) return null;
  if (typeof v === 'string') return v.slice(0, 10) || null;
  if (v instanceof Date && !isNaN(v.getTime())) {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  return null;
}

export type ReceivableSide = 'due_to_us' | 'due_from_us';
export type ReceivableKind =
  | 'subscription'
  | 'installment'
  | 'delivery_company'
  | 'employee_commission'
  | 'refund'
  | 'salary_rent'
  | 'settlement';
export type ReceivableStatus = 'overdue' | 'due' | 'due_soon';

/** بند مستحق واحد — ليه أو عليه — بتاريخ استحقاقه. */
export interface ReceivableItem {
  id: string;
  kind: ReceivableKind;
  side: ReceivableSide;
  amount: number;
  /** تاريخ الاستحقاق YYYY-MM-DD (أو null حين لا يوجد تاريخ تعاقدي —
   *  عمولة الموظف مثلًا تستحق الآن). */
  dueDate: string | null;
  status: ReceivableStatus;
  debtorName: string | null;
  debtorId: string | null;
  creditorName: string | null;
  creditorId: string | null;
  ref: string | null;
  label: string;
  details: Record<string, unknown>;
}

/** حالة بند حسب تاريخ استحقاقه واليوم: مضى = متأخر، وإلا مستحق. */
export function dueStatus(
  dueDate: string | null,
  today: string,
): ReceivableStatus {
  if (!dueDate) return 'due';
  return dueDate < today ? 'overdue' : 'due';
}

// ---- اشتراكات متأخرة (ليه) ----

export interface SubscriptionArrearsInput {
  vendorId: string;
  vendorName: string;
  planName: string | null;
  /** سعر الباقة الشهري الحالي (للسقوط عند غياب السجل). */
  planPrice: number | null;
  priceHistory: {
    priceMonthly: number;
    validFrom: Date | string;
    validTo?: Date | string | null;
  }[];
  /** صفوف الاشتراك (الأقدم أولًا). */
  subs: {
    startsAt: string | Date | null;
    endsAt?: string | Date | null;
    status?: string | null;
  }[];
  /** مدفوعات الاشتراك (kind = 'subscription' فقط). */
  payments: {
    periodStart?: string | Date | null;
    paidAt: Date | string;
    /** مبلغ الدفعة — التخصيص الأقدم أولًا يحتاجه (دفعة جزئية
     *  لا تُغلق شهرًا كاملًا). غيابه في صفوف قديمة = صفر. */
    amount?: number | string | null;
  }[];
  revenueModel: string | null | undefined;
  /** سجل شروط التاجر (تجربة/صفر مجمّد/تبديل نموذج) — نفس
   *  مصدر buildSubscriptionSummary. غيابه = الشروط الحالية. */
  termsHistory?: VendorTermsRow[];
  commissionPercent?: number | null;
  today: string;
}

/** شهور الاشتراك غير المدفوعة لتاجر واحد — بند لكل شهر (تاريخ
 *  الاستحقاق = أول الشهر؛ المستحق هو الشهر الحالي، والمتأخر ما قبله).
 *  نفس رياضيات buildSubscriptionSummary: أول شهر التزام من أقدم
 *  startsAt (أو أول شهر مدفوع)، والشهور المدفوعة من periodStart
 *  (أو paidAt للصفوف القديمة)، والسعر من سجل الأسعار وقت الشهر. */
export function subscriptionArrears(
  input: SubscriptionArrearsInput,
): ReceivableItem[] {
  // Money review 2026-12-21 (high): mirror buildSubscriptionSummary
  // exactly — due per month from the vendor terms history (trial /
  // frozen-zero / commission-only months accrue 0, historical
  // subscription arrears survive a switch to commission-only), and
  // payments allocated OLDEST first by amount (a partial payment
  // leaves the remainder owed; any payment in a month no longer
  // marks that month fully paid). Headline here must equal
  // duesSummary totalOwed for the same vendor.
  if (!input.subs.length && !input.payments.length) return [];
  const currentMonth = input.today.slice(0, 7);
  let firstMonth: string | null = null;
  for (const sub of input.subs) {
    const d = dayKey(sub.startsAt);
    if (d) {
      firstMonth = d.slice(0, 7);
      break;
    }
  }
  const paidMonths = [
    ...new Set(
      input.payments
        .map((pay) => {
          const ps = dayKey(pay.periodStart ?? null);
          if (ps) return ps.slice(0, 7);
          return dayKey(pay.paidAt)?.slice(0, 7) ?? '';
        })
        .filter(Boolean),
    ),
  ].sort();
  if (paidMonths.length && (!firstMonth || paidMonths[0] < firstMonth))
    firstMonth = paidMonths[0];
  if (!firstMonth) return [];
  const dueForMonth = (mm: string): number =>
    // Cancelled subscription accrues nothing after its endsAt
    // month (mirror buildSubscriptionSummary exactly).
    !subscriptionMonthAccrues(input.subs, mm)
      ? 0
      : vendorSubscriptionDueForMonth(
          input.termsHistory ?? [],
          {
            revenueModel: input.revenueModel ?? 'subscription',
            amountMonthly: priceAtMonth(
              input.priceHistory,
              Number(input.planPrice ?? 0),
              mm,
            ),
            commissionPercent: Number(input.commissionPercent ?? 0),
          },
          mm,
        );
  const dueMonthsAll = owedSubscriptionMonths(
    unpaidMonths(firstMonth, [], currentMonth),
    dueForMonth,
  );
  let allocable = round2(
    input.payments
      .filter((pay) => {
        const ps = dayKey(pay.periodStart ?? null);
        const key = ps ? ps.slice(0, 7) : dayKey(pay.paidAt)?.slice(0, 7);
        return !key || key <= currentMonth;
      })
      .reduce((a, pay) => a + Number(pay.amount ?? 0), 0),
  );
  const out: ReceivableItem[] = [];
  for (const row of dueMonthsAll) {
    const covered = Math.min(allocable, row.amount);
    allocable = round2(allocable - covered);
    const remaining = round2(row.amount - covered);
    if (!(remaining > 0.005)) continue;
    out.push({
      id: `sub:${input.vendorId}:${row.month}`,
      kind: 'subscription',
      side: 'due_to_us',
      amount: remaining,
      dueDate: `${row.month}-01`,
      status: row.month < currentMonth ? 'overdue' : 'due',
      debtorName: input.vendorName,
      debtorId: input.vendorId,
      creditorName: 'المنصة',
      creditorId: null,
      ref: row.month,
      label: `اشتراك ${input.planName ?? ''} — شهر ${row.month}`.trim(),
      details: {
        month: row.month,
        planName: input.planName,
        amountMonthly: row.amount,
        paidAllocated: round2(covered),
      },
    });
  }
  return out;
}

// ---- باقي قسط حجز (ليه) ----

export interface BookingBalanceInput {
  id: string;
  bookingNumber: string;
  vendorId: string | null;
  vendorName: string | null;
  customerId: string;
  customerName: string | null;
  totalPrice: number;
  paidAmount: number;
  /** تاريخ الحجز YYYY-MM-DD (يوم الخدمة — موعد استحقاق الباقي). */
  date: string;
  status: string;
  paymentStatus: string;
  today: string;
}

/** باقي حجز مقسّط لم يُدفع بعد: الإجمالي − المدفوع. يُقبل الحجز
 *  الجزئي (partially_paid) أو أي حجز مؤكد/مكتمل مدفوع جزئيًا؛
 *  الملغي والمكتمل الدفع لا باقي لهما. */
export function bookingInstallmentBalance(
  b: BookingBalanceInput,
): ReceivableItem | null {
  if (b.status === 'cancelled') return null;
  const total = Number(b.totalPrice) || 0;
  const paid = Number(b.paidAmount) || 0;
  const balance = round2(total - paid);
  if (!(balance > 0)) return null;
  // إيصال الباقي المقدَّم بعد عربون محصّل: الباقي لسه مستحقًا حتى
  // يُؤكَّد الإيصال — كان يختفي من المستحقات بمجرد تقديم الإيصال.
  const balanceReceipt =
    paid > 0 &&
    (b.paymentStatus === 'receipt_submitted' ||
      b.paymentStatus === 'awaiting_payment_confirmation');
  if (
    b.paymentStatus !== 'partially_paid' &&
    !balanceReceipt &&
    !(paid > 0 && (b.status === 'confirmed' || b.status === 'completed'))
  )
    return null;
  return {
    id: `inst:${b.id}`,
    kind: 'installment',
    side: 'due_to_us',
    amount: balance,
    dueDate: b.date,
    status: dueStatus(b.date, b.today),
    debtorName: b.customerName,
    debtorId: b.customerId,
    creditorName: b.vendorName,
    creditorId: b.vendorId,
    ref: b.bookingNumber,
    label: `باقي حجز ${b.bookingNumber} — ${balance} من ${total}`,
    details: {
      bookingNumber: b.bookingNumber,
      totalPrice: total,
      paidAmount: paid,
      paymentStatus: b.paymentStatus,
      // لا توجد لقطة سياسة دفع على main: طريقة تحصيل الباقي
      // (كاش/أونلاين عند الحضور) تُؤخذ من فرع سياسة الدفع عند الدمج.
      balanceMethod: null,
    },
  };
}

// ---- نقدية COD بحوزة شركة التوصيل (ليه) ----

export interface CodCashHeldInput {
  orderId: string;
  orderNumber: string;
  /** مال التاجر فقط (Order.total — بلا رسوم التوصيل). */
  total: number;
  /** رصيد محفظة مطبَّق على الطلب — ليس نقدًا بحوزة المندوب. */
  walletCreditApplied?: number | null;
  vendorId: string;
  vendorName: string | null;
  orderStatus: string;
  paymentStatus: string;
  paymentMethod: string | null;
  paymentModeSnapshot?: string | null;
  balanceMethod?: string | null;
  balanceDue?: number | null;
  balancePaidMethod?: string | null;
  courierCashSettledAt?: Date | string | null;
  /** مهمة التوصيل المعيّنة (null = بلا مندوب معيّن — لا شركة مدينة). */
  delivery: {
    courierId: string | null;
    deliveredAt: Date | string | null;
  } | null;
  courierName: string | null;
  companyName: string | null;
  today: string;
}

/** طلب COD مسلَّم وما زال pending_cod وله مندوب معيّن: النقدية
 *  بحوزة المندوب/شركته. بلا مهمة توصيل لا يوجد حائز للنقدية فلا بند. */
export function codCashHeld(input: CodCashHeldInput): ReceivableItem | null {
  if (input.orderStatus !== 'delivered') return null;
  if (!input.delivery || !input.delivery.courierId) return null;
  // pending_cod: whole merchant total. split_cash: only the cash
  // balance collected at the door (deposit was online) — same
  // definition as courierCashHeldForOrder.
  const amount = input.courierCashSettledAt
    ? 0
    : input.paymentStatus === 'pending_cod'
      ? Math.max(
          0,
          round2(
            (Number(input.total) || 0) - Number(input.walletCreditApplied ?? 0),
          ),
        )
      : input.paymentModeSnapshot === 'split_cash' &&
          input.balanceMethod === 'cash_on_delivery' &&
          input.balancePaidMethod !== 'online' &&
          input.paymentStatus === 'partially_paid'
        ? Math.max(0, round2(Number(input.balanceDue ?? 0)))
        : 0;
  if (!(amount > 0)) return null;
  const dueDate = dayKey(input.delivery.deliveredAt) ?? input.today;
  return {
    id: `cod:${input.orderId}`,
    kind: 'delivery_company',
    side: 'due_to_us',
    amount,
    dueDate,
    status: dueStatus(dueDate, input.today),
    debtorName: input.companyName ?? input.courierName,
    debtorId: input.delivery.courierId,
    creditorName: input.vendorName,
    creditorId: input.vendorId,
    ref: input.orderNumber,
    label: `نقدية طلب ${input.orderNumber} بحوزة ${input.companyName ?? input.courierName ?? 'المندوب'}`,
    details: {
      orderNumber: input.orderNumber,
      companyName: input.companyName,
      courierName: input.courierName,
      deliveryFeeExcluded: true,
    },
  };
}

// ---- استرداد معلّق (وعليه — التاجر مدين للعميل) ----

export interface PendingRefundInput {
  id: string;
  requestNumber: string;
  vendorId: string;
  vendorName: string | null;
  customerId: string;
  customerName: string | null;
  kind: string;
  orderNumber: string | null;
  bookingNumber: string | null;
  amount: number;
  status: string;
  ruleLabelAr: string | null;
  proofImageUrl: string | null;
  proofNote: string | null;
  createdAt: Date | string;
  today: string;
}

/** حالات الاسترداد المعلّقة — المال لم يخرج من ذمة التاجر بعد
 *  (المُسوّى والمرفوض خارجها). العمر للعرض فقط: لا يوجد موعد
 *  تعاقدي للاسترداد على main (فرع دورة الاسترداد يملك المواعيد). */
export function pendingRefundItem(
  r: PendingRefundInput,
): ReceivableItem | null {
  if (
    !['pending', 'approved', 'cash_pending_admin', 'disputed'].includes(
      r.status,
    )
  )
    return null;
  const amount = round2(Number(r.amount) || 0);
  if (!(amount > 0)) return null;
  const since = dayKey(r.createdAt) ?? r.today;
  const ageDays = Math.max(
    0,
    Math.floor(
      (new Date(`${r.today}T00:00:00`).getTime() -
        new Date(`${since}T00:00:00`).getTime()) /
        86400000,
    ),
  );
  return {
    id: `ref:${r.id}`,
    kind: 'refund',
    side: 'due_from_us',
    amount,
    dueDate: since,
    status: ageDays > 7 ? 'overdue' : 'due',
    debtorName: r.vendorName,
    debtorId: r.vendorId,
    creditorName: r.customerName,
    creditorId: r.customerId,
    ref: r.requestNumber,
    label: `مسترد ${r.requestNumber} — ${r.vendorName ?? 'التاجر'} مدين لـ ${r.customerName ?? 'العميل'}`,
    details: {
      requestNumber: r.requestNumber,
      kind: r.kind,
      orderNumber: r.orderNumber,
      bookingNumber: r.bookingNumber,
      refundStatus: r.status,
      ruleLabelAr: r.ruleLabelAr,
      hasProof: !!(r.proofImageUrl || r.proofNote),
      proofNote: r.proofNote,
      ageDays,
      since,
    },
  };
}

// ---- عمولة موظف (وعليه) ----
// نفس قاعدة computeEmployeeCommission في فرع الإحالة (انظر مقدمة
// الملف): مباع × النسبة السارية وقت إنشاء الطلب − مسترد معتمد ×
// النسبة وقت اعتماده، خارج فترات «اتدفعت»، ولا تقل عن صفر. عند
// الدمج تُستبدل هذه الدوال بالاستيراد من ذلك الفرع.

export interface CommissionRateRow {
  ratePercent: number;
  effectiveFrom: Date | string;
}
export interface CommissionOrderRow {
  vendorId: string;
  total: number;
  status: string;
  createdAt: Date | string;
}
export interface CommissionRefundRow {
  vendorId: string;
  amount: number;
  at: Date | string;
}
export interface CommissionPaidPeriod {
  fromDate: string;
  toDate: string;
}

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

function inPaidPeriod(periods: CommissionPaidPeriod[], day: string): boolean {
  return periods.some((p) => day >= p.fromDate && day <= p.toDate);
}

export interface EmployeeCommissionDueInput {
  employeeId: string;
  employeeName: string | null;
  rates: CommissionRateRow[];
  orders: CommissionOrderRow[];
  refunds: CommissionRefundRow[];
  paidPeriods: CommissionPaidPeriod[];
  vendorNames: Map<string, string>;
  today: string;
}

/** عمولة موظف واحد المستحقة الآن على تجاره (خارج فترات «اتدفعت»).
 *  null حين لا شيء مستحق (بلا نسبة، أو بلا طلبات مباعة، أو الكل مدفوع). */
export function employeeCommissionDue(
  input: EmployeeCommissionDueInput,
): ReceivableItem | null {
  if (!input.rates.length) return null;
  const perVendor = new Map<
    string,
    { executedTotal: number; refundedTotal: number; commission: number }
  >();
  const touch = (vendorId: string) => {
    let v = perVendor.get(vendorId);
    if (!v) {
      v = { executedTotal: 0, refundedTotal: 0, commission: 0 };
      perVendor.set(vendorId, v);
    }
    return v;
  };
  for (const o of input.orders) {
    if (!isSoldOrderStatus(o.status)) continue;
    const day = dayKey(o.createdAt);
    if (day && inPaidPeriod(input.paidPeriods, day)) continue;
    const rate = rateAt(input.rates, o.createdAt);
    if (!rate) continue;
    const v = touch(o.vendorId);
    const total = round2(Number(o.total) || 0);
    v.executedTotal = round2(v.executedTotal + total);
    v.commission = round2(v.commission + commissionOf(total, rate));
  }
  for (const r of input.refunds) {
    const day = dayKey(r.at);
    if (day && inPaidPeriod(input.paidPeriods, day)) continue;
    const rate = rateAt(input.rates, r.at);
    if (!rate) continue;
    const v = touch(r.vendorId);
    const amount = round2(Number(r.amount) || 0);
    v.refundedTotal = round2(v.refundedTotal + amount);
    v.commission = round2(v.commission - commissionOf(amount, rate));
  }
  const vendors = [...perVendor.entries()]
    .map(([vendorId, v]) => ({
      vendorId,
      vendorName: input.vendorNames.get(vendorId) ?? null,
      executedTotal: v.executedTotal,
      refundedTotal: v.refundedTotal,
      commission: Math.max(0, round2(v.commission)),
    }))
    .filter((v) => v.commission > 0);
  const commission = round2(vendors.reduce((a, v) => a + v.commission, 0));
  if (!(commission > 0)) return null;
  return {
    id: `empcomm:${input.employeeId}`,
    kind: 'employee_commission',
    side: 'due_from_us',
    amount: commission,
    dueDate: input.today,
    status: 'due',
    debtorName: 'المنصة',
    debtorId: null,
    creditorName: input.employeeName,
    creditorId: input.employeeId,
    ref: null,
    label: `عمولة مستحقة لـ ${input.employeeName ?? 'الموظف'} على تجاره`,
    details: {
      perVendor: vendors,
      ratesUsed: [
        ...new Set(input.rates.map((r) => Number(r.ratePercent))),
      ].sort((a, b) => a - b),
    },
  };
}

// ---- راتب/إيجار قرب موعده (وعليه) ----

/** فئتا المصروفات المجدولة (أسماء الفئات الجاهزة في فرع المصروفات). */
export const SALARY_RENT_CATEGORY_NAMES = [
  'رواتب الموظفين',
  'إيجارات',
] as const;

export interface ScheduledCostInput {
  id: string;
  label: string;
  amount: number;
  date: string;
  categoryName: string | null;
}

/** مصروفات مجدولة (تاريخ مستقبلي خلال 30 يومًا) في فئتي الرواتب
 *  والإيجارات. مصروف بتاريخ ماضٍ تكلفة واقعة لا مستحق. */
export function salaryRentDue(
  costs: ScheduledCostInput[],
  today: string,
): ReceivableItem[] {
  const horizon = new Date(`${today}T00:00:00`);
  horizon.setDate(horizon.getDate() + 30);
  const horizonKey = dayKey(horizon) ?? today;
  const out: ReceivableItem[] = [];
  for (const c of costs) {
    if (
      !c.categoryName ||
      !(SALARY_RENT_CATEGORY_NAMES as readonly string[]).includes(
        c.categoryName,
      )
    )
      continue;
    if (c.date < today || c.date > horizonKey) continue;
    const amount = round2(Number(c.amount) || 0);
    if (!(amount > 0)) continue;
    out.push({
      id: `sched:${c.id}`,
      kind: 'salary_rent',
      side: 'due_from_us',
      amount,
      dueDate: c.date,
      status: 'due_soon',
      debtorName: 'المنصة',
      debtorId: null,
      creditorName: c.categoryName,
      creditorId: null,
      ref: null,
      label: `${c.categoryName} — ${c.label} (${c.date})`,
      details: { categoryName: c.categoryName, label: c.label, date: c.date },
    });
  }
  return out.sort((a, b) => (a.dueDate ?? '').localeCompare(b.dueDate ?? ''));
}

// ---- إجماليات ----

/** إجماليات القسم: ليه / عليه / الصافي (ليه − عليه). */
export function receivablesTotals(items: ReceivableItem[]): {
  dueToUs: number;
  dueFromUs: number;
  net: number;
  countToUs: number;
  countFromUs: number;
} {
  const dueToUs = round2(
    items
      .filter((i) => i.side === 'due_to_us')
      .reduce((a, i) => a + i.amount, 0),
  );
  const dueFromUs = round2(
    items
      .filter((i) => i.side === 'due_from_us')
      .reduce((a, i) => a + i.amount, 0),
  );
  return {
    dueToUs,
    dueFromUs,
    net: round2(dueToUs - dueFromUs),
    countToUs: items.filter((i) => i.side === 'due_to_us').length,
    countFromUs: items.filter((i) => i.side === 'due_from_us').length,
  };
}

// ---- فلاتر المستحقات (تصدير 2026-12-15) ----
// نفس فلاتر الشاشة والتصدير حرفيًا: الخدمة تبني البنود بالنطاق
// الخادمي أولًا، ثم هذا الفلتر النقي يضيّقها، والإجماليات تُعاد
// من البنود المفلترة نفسها (receivablesTotals) — فالعنوان =
// التفصيل = الملف، وفلتر بلا مطابقة = صفر بند وصفر إجمالي،
// أبدًا القائمة غير المفلترة.

export interface ReceivableFilterOpts {
  from?: string;
  to?: string;
  kind?: string;
  side?: string;
  status?: string;
  /** بحث بالاسم/البيان/المرجع (تطبيع عربي مثل باقي التقارير). */
  q?: string;
}

/** إسناد البند لأبعاد الفلتر: أي نشاط/عميل/مندوب يخصه البند.
 *  بند بلا إسناد لبُعد مُمرَّر لا يطابق أبدًا (نفس قاعدة
 *  financeRowMatches للسطور غير المسندة). */
export function receivableAttribution(item: ReceivableItem): {
  vendorIds: string[];
  customerId: string | null;
  courierId: string | null;
} {
  const d = item.details ?? {};
  switch (item.kind) {
    case 'subscription': // المدين هو النشاط
      return {
        vendorIds: item.debtorId ? [item.debtorId] : [],
        customerId: null,
        courierId: null,
      };
    case 'installment': // المدين عميل، الدائن نشاط
      return {
        vendorIds: item.creditorId ? [item.creditorId] : [],
        customerId: item.debtorId,
        courierId: null,
      };
    case 'delivery_company': // المدين مندوب (وشركته عبر فلتر الشركة)، الدائن نشاط
      return {
        vendorIds: item.creditorId ? [item.creditorId] : [],
        customerId: null,
        courierId: item.debtorId,
      };
    case 'refund': // المدين نشاط، الدائن عميل
      return {
        vendorIds: item.debtorId ? [item.debtorId] : [],
        customerId: item.creditorId,
        courierId: null,
      };
    case 'settlement': // الدائن نشاط
      return {
        vendorIds: item.creditorId ? [item.creditorId] : [],
        customerId: null,
        courierId: null,
      };
    case 'employee_commission': {
      // أنشطة الموظف المفصّلة في details
      const per = Array.isArray(d.perVendor)
        ? (d.perVendor as { vendorId?: string }[])
        : [];
      return {
        vendorIds: per.map((v) => v.vendorId).filter((x): x is string => !!x),
        customerId: null,
        courierId: null,
      };
    }
    default: // salary_rent: بلا نشاط/عميل/مندوب
      return { vendorIds: [], customerId: null, courierId: null };
  }
}

export function filterReceivableItems(
  items: ReceivableItem[],
  opts: ReceivableFilterOpts,
  narrow?: ResolvedReportFilters | null,
  allowedVendorIds?: Set<string> | null,
): ReceivableItem[] {
  const q = (opts.q ?? '').trim();
  const kept = items.filter((item) => {
    if (opts.kind && item.kind !== opts.kind) return false;
    if (opts.side && item.side !== opts.side) return false;
    if (opts.status && item.status !== opts.status) return false;
    if (opts.from || opts.to) {
      if (!item.dueDate) return false;
      if (opts.from && item.dueDate < opts.from) return false;
      if (opts.to && item.dueDate > opts.to) return false;
    }
    if (q) {
      const hay = [item.debtorName, item.creditorName, item.label, item.ref]
        .filter(Boolean)
        .join(' ');
      if (!nameMatches(hay, q)) return false;
    }
    const att = receivableAttribution(item);
    if (
      allowedVendorIds &&
      !att.vendorIds.some((id) => allowedVendorIds.has(id))
    )
      return false;
    if (narrow) {
      if (
        narrow.vendorNameIds &&
        !att.vendorIds.some((id) => narrow.vendorNameIds!.has(id))
      )
        return false;
      if (
        narrow.customerIds &&
        !(att.customerId && narrow.customerIds.includes(att.customerId))
      )
        return false;
      // فلتر مندوب/شركة: resolveReportFilters يطوي الشركة في
      // مجموعة المناديب («حر» included)، فإسناد المندوب يكفي.
      if (
        narrow.courierIds &&
        !(att.courierId && narrow.courierIds.includes(att.courierId))
      )
        return false;
      // بنود المستحقات بلا وقت إنشاء (تاريخ استحقاق فقط): فلتر
      // وقت مُمرَّر لا يطابق بندًا غير مُوقَّت — صفر صريح، لا تجاهل.
      if (narrow.timeFrom || narrow.timeTo) return false;
    }
    return true;
  });
  // بند 9: بند عمولة موظف على تجار عدة — فلتر بائع واحد كان يُبقي
  // المبلغ كليًا ما دام أي تاجر يطابق. يُعاد حساب المبلغ والتفصيلة
  // من تجار الفلتر/النطاق فقط، وصفره يُسقط البند.
  const vendorRestriction =
    narrow?.vendorNameIds || allowedVendorIds
      ? new Set(
          [...(narrow?.vendorNameIds ?? [])]
            .filter((id) => !allowedVendorIds || allowedVendorIds.has(id))
            .concat(narrow?.vendorNameIds ? [] : [...(allowedVendorIds ?? [])]),
        )
      : null;
  if (!vendorRestriction) return kept;
  const out: ReceivableItem[] = [];
  for (const item of kept) {
    if (item.kind !== 'employee_commission') {
      out.push(item);
      continue;
    }
    const per = Array.isArray(item.details?.perVendor)
      ? (item.details.perVendor as {
          vendorId?: string;
          commission?: number;
        }[])
      : [];
    const subset = per.filter(
      (v) => v.vendorId && vendorRestriction.has(v.vendorId),
    );
    const amount = round2(
      subset.reduce((sum, v) => sum + Number(v.commission ?? 0), 0),
    );
    if (!(amount > 0)) continue;
    out.push({
      ...item,
      amount,
      details: { ...item.details, perVendor: subset },
    });
  }
  return out;
}
