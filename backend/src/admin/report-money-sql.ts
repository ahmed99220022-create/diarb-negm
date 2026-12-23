// Headline report money: SQL fragments + their TS mirrors, one home.
//
// The admin bookings-counts/revenue aggregates compute commissions in
// SQL (reportAggregates), while finance/report computes the same
// money in TS (finance-buckets orderMoney/bookingMoney). The two were
// hand-mirrored with no numeric equivalence test (full-code review
// 2026-12-21: «headline SQL مرآة يدوية لـTS بلا اختبار تكافؤ عددي»).
// The fragments live here verbatim (admin.module imports them; the
// strings are unchanged), each beside a branch-for-branch TS mirror
// of the SAME fragment, and report-headline-equivalence.spec.ts
// proves mirror == finance-buckets over a fixture matrix. Editing a
// fragment without its mirror (or vice versa) fails that spec's
// branch pins; editing either without finance-buckets fails the
// numeric matrix.
//
// $7 is the global commission percent parameter of the aggregate
// queries (positional, bound by reportAggregates callers).
import { commissionOf, round2 } from '../money';

export const COMMISSION_PCT_SQL = `CASE WHEN v.id IS NULL THEN $7 WHEN v."revenueModel" IN ('commission', 'both') THEN (CASE WHEN v."commissionExplicit" OR COALESCE(v."commissionPercent", 0) > 0 THEN COALESCE(v."commissionPercent", 0) ELSE $7 END) ELSE 0 END`;
// تدقيق 2026-12-10: لقطة الطلب/الحجز تغلب النسبة الحالية (نفس
// finance/report) — تغيير النسبة لا يسري بأثر رجعي.
// بند 7 (2026-12-21): سجل الشروط التاريخي كالمستحقات حرفيًا
// (transactionCommissionTerms): تجربة مسجلة وقت المعاملة تصفّر حتى
// مع لقطة قديمة، وبلا لقطة شروط وقت المعاملة لا الحالية. th = صف
// السجل الساري لحظة الإنشاء (termsJoinSql في admin.module).
export const HIST_ACCRUES_SQL = `(th.kind IS NOT NULL AND th.kind <> 'trial' AND th."revenueModel" IN ('commission', 'both'))`;
export const ORDER_PCT_SQL = `CASE WHEN th.kind = 'trial' THEN 0 WHEN o."commissionAccruesSnapshot" IS NOT NULL THEN COALESCE(o."commissionRateSnapshot", 0) WHEN o."commissionRateSnapshot" IS NOT NULL THEN o."commissionRateSnapshot" WHEN th.kind IS NOT NULL THEN (CASE WHEN ${HIST_ACCRUES_SQL} THEN COALESCE(th."commissionPercent", 0) ELSE 0 END) ELSE (${COMMISSION_PCT_SQL}) END`;
export const BOOKING_PCT_SQL = `CASE WHEN th.kind = 'trial' THEN 0 WHEN b."commissionAccruesSnapshot" IS NOT NULL THEN COALESCE(b."commissionRateSnapshot", 0) WHEN b."commissionRateSnapshot" IS NOT NULL THEN b."commissionRateSnapshot" WHEN th.kind IS NOT NULL THEN (CASE WHEN ${HIST_ACCRUES_SQL} THEN COALESCE(th."commissionPercent", 0) ELSE 0 END) ELSE (CASE WHEN v.id IS NULL THEN 0 WHEN v."revenueModel" IN ('commission', 'both') THEN (CASE WHEN v."commissionExplicit" OR COALESCE(v."commissionPercent", 0) > 0 THEN COALESCE(v."commissionPercent", 0) ELSE $7 END) ELSE 0 END) END`;
export const ORDER_ACCRUES_SQL = `CASE WHEN th.kind = 'trial' THEN FALSE WHEN o."commissionAccruesSnapshot" IS NOT NULL THEN o."commissionAccruesSnapshot" WHEN th.kind IS NOT NULL THEN ${HIST_ACCRUES_SQL} ELSE v."revenueModel" IN ('commission', 'both') END`;
export const BOOKING_ACCRUES_SQL = `CASE WHEN th.kind = 'trial' THEN FALSE WHEN b."commissionAccruesSnapshot" IS NOT NULL THEN b."commissionAccruesSnapshot" WHEN th.kind IS NOT NULL THEN ${HIST_ACCRUES_SQL} ELSE v."revenueModel" IN ('commission', 'both') END`;
// audit-decisions-6 — المحصّل من الطلب (أساس العمولة): المدفوع
// بإجماليه، وCOD عند التسليم بإجماليه، وغيره صفر. المحصّل الصافي:
// المستلم الأصلي (لقطة الجزئي) ناقص الاسترداد المعتمد — نفس
// orderMoney. rf = مجمع الاستردادات المعتمدة (refundJoinSql).
// تدقيق فلوس 2026-12-15: طلب جزئي قبل التسليم محصّله العربون
// (amountDueNow) لا الإجمالي — نفس orderCollectedAmount/orderMoney.
// adv-extra P1-1 (2026-12-21): split_online مسلَّم وباقيه لم يُدفع
// أونلاين (لا balancePaidAt وحالته ليست paid) محصّله العربون فقط —
// التسليم وحده لا يحصّل باقيًا أونلاين (عكس split_cash: كاش عند
// الباب). كان SQL يحسب الإجمالي كاملًا فعمولة headline ‏20 مقابل
// finance ‏8 لنفس الطلب، وspec التكافؤ نفسه كان يفشل على المرشح.
export const COLLECTED_ORDER_TOTAL_SQL = `CASE WHEN o.status <> 'delivered' AND o."paymentStatus" IN ('partially_paid', 'refunded') AND COALESCE(o."amountDueNow", 0) > 0 THEN GREATEST(0, LEAST(LEAST(COALESCE(rf.orig, o.total), o."amountDueNow"), o.total) - GREATEST(0, COALESCE(rf.amt, 0) - GREATEST(0, o."amountDueNow" - o.total))) ELSE GREATEST(0, (CASE WHEN o."paymentStatus" IN ('paid', 'partially_paid', 'refunded') THEN (CASE WHEN o."paymentModeSnapshot" IN ('split_cash', 'split_online') THEN (CASE WHEN o.status = 'delivered' AND o."paymentModeSnapshot" = 'split_online' AND o."balancePaidAt" IS NULL AND o."paymentStatus" <> 'paid' THEN (CASE WHEN COALESCE(o."amountDueNow", 0) > 0 THEN o."amountDueNow" ELSE o.total END) WHEN o.status = 'delivered' THEN GREATEST(o.total, COALESCE(o."amountDueNow", 0) + COALESCE(o."balanceDue", 0)) ELSE o."amountDueNow" END) WHEN o.status <> 'delivered' AND o."paymentModeSnapshot" = 'cash_full' THEN 0 WHEN o.status <> 'delivered' AND COALESCE(o."amountDueNow", 0) > 0 THEN o."amountDueNow" ELSE COALESCE(rf.orig, o.total) END) WHEN o."paymentMethod" IN ('cash_on_delivery', 'cash_on_site') AND o.status = 'delivered' THEN o.total ELSE 0 END) - COALESCE(rf.amt, 0)) END`;
export const refundJoinSql = (idExpr: string) =>
  `LEFT JOIN (SELECT "orderId", "bookingId", SUM(amount) AS amt, MAX("originalTotal") AS orig FROM refund_requests WHERE status IN ('approved','cash_pending_admin','settled_cash','settled_wallet','settled_customer','disputed') GROUP BY "orderId", "bookingId") rf ON rf.${idExpr}`;
// R2-D102: ROUND لكل سطر قبل الجمع — نفس commissionOf في money.ts.
// عمولة الحجز لتأجير السيارات بس، وعمولة الطلب لأقسام البيع الستة
// بس (oc.slug في استعلام الطلبات).
// adv-extra P1-3: لقطة resourceType تحسم وحدها إن وُجدت (نفس
// finance `b.resourceType ?? r?.type`) — كان OR في SQL يجعل حجز
// court تغيّر مورده لاحقًا إلى rental يأخذ عمولة headline ‏20
// مقابل finance ‏0.
export const BOOKING_COMMISSION_SQL = `CASE WHEN b.status IN ('confirmed','completed') AND COALESCE(b."resourceType", r."type") = 'rental' AND (${BOOKING_ACCRUES_SQL}) AND (CASE WHEN b."paymentMethod" IN ('cash_on_delivery','cash_on_site') THEN b.status = 'completed' ELSE b."paymentMethod" IN ('vodafone_cash','etisalat_cash','orange_cash','instapay','bank_transfer','card_gateway') END) THEN ROUND(GREATEST(0, (CASE WHEN COALESCE(b."paidAmount", 0) > 0 THEN b."paidAmount" WHEN b."paymentStatus" IN ('paid','refunded') THEN b."totalPrice" ELSE 0 END) - COALESCE(rf.amt, 0)) * (${BOOKING_PCT_SQL}) / 100, 2) ELSE 0 END`;
export const ORDER_COMMISSION_SQL = `CASE WHEN oc.slug IN ('restaurants','fashion','mobiles','pharmacies','supermarkets','shops') AND (${ORDER_ACCRUES_SQL}) AND (CASE WHEN o."paymentMethod" IN ('cash_on_delivery','cash_on_site') THEN o.status = 'delivered' ELSE o."paymentMethod" IN ('vodafone_cash','etisalat_cash','orange_cash','instapay','bank_transfer','card_gateway') END) THEN ROUND((${COLLECTED_ORDER_TOTAL_SQL}) * (${ORDER_PCT_SQL}) / 100, 2) ELSE 0 END`;

// ---------- TS mirrors (branch-for-branch) ----------
export interface VendorMoneyInput {
  exists: boolean;
  revenueModel?: string | null;
  commissionExplicit?: boolean | null;
  commissionPercent?: number | string | null;
}
const num = (v: number | string | null | undefined) => Number(v ?? 0) || 0;

export function commissionPctTs(
  v: VendorMoneyInput,
  globalPct: number,
): number {
  if (!v.exists) return globalPct;
  if (v.revenueModel === 'commission' || v.revenueModel === 'both') {
    return v.commissionExplicit || num(v.commissionPercent) > 0
      ? num(v.commissionPercent)
      : globalPct;
  }
  return 0;
}
export interface TermsMoneyInput {
  kind?: string | null;
  revenueModel?: string | null;
  commissionPercent?: number | string | null;
}
const histAccruesTs = (th?: TermsMoneyInput | null) =>
  !!th?.kind &&
  th.kind !== 'trial' &&
  (th.revenueModel === 'commission' || th.revenueModel === 'both');
export function orderPctTs(
  snapshot: number | string | null | undefined,
  v: VendorMoneyInput,
  globalPct: number,
  th?: TermsMoneyInput | null,
  accruesSnapshot?: boolean | null,
): number {
  if (th?.kind === 'trial') return 0;
  if (accruesSnapshot !== null && accruesSnapshot !== undefined)
    return num(snapshot);
  if (snapshot !== null && snapshot !== undefined) return num(snapshot);
  if (th?.kind) return histAccruesTs(th) ? num(th.commissionPercent) : 0;
  return commissionPctTs(v, globalPct);
}
export function bookingPctTs(
  snapshot: number | string | null | undefined,
  v: VendorMoneyInput,
  globalPct: number,
  th?: TermsMoneyInput | null,
  accruesSnapshot?: boolean | null,
): number {
  if (th?.kind === 'trial') return 0;
  if (accruesSnapshot !== null && accruesSnapshot !== undefined)
    return num(snapshot);
  if (snapshot !== null && snapshot !== undefined) return num(snapshot);
  if (th?.kind) return histAccruesTs(th) ? num(th.commissionPercent) : 0;
  if (!v.exists) return 0;
  return commissionPctTs(v, globalPct);
}
export function accruesTs(
  snapshot: boolean | null | undefined,
  v: VendorMoneyInput,
  th?: TermsMoneyInput | null,
): boolean {
  if (th?.kind === 'trial') return false;
  if (snapshot !== null && snapshot !== undefined) return !!snapshot;
  if (th?.kind) return histAccruesTs(th);
  return v.revenueModel === 'commission' || v.revenueModel === 'both';
}

export interface CollectedOrderInput {
  status: string;
  paymentStatus: string;
  paymentMethod?: string | null;
  paymentModeSnapshot?: string | null;
  total: number;
  amountDueNow?: number | string | null;
  balanceDue?: number | string | null;
  /** split_online balance actually paid online (P1-1). */
  balancePaidAt?: Date | string | null;
  /** rf.amt — approved refund sum; rf.orig — original total snapshot. */
  refundAmt?: number | null;
  refundOrig?: number | null;
}
export function collectedOrderTotalTs(o: CollectedOrderInput): number {
  // Tracked deposit (orderMoney partialConfirmed): any snapshot incl.
  // cash_full/null/online_full with a tracked due before delivery.
  // Surplus above the total is a customer liability, never commission
  // base; a refund returns the surplus first. C/G due=0 stays legacy.
  if (
    o.status !== 'delivered' &&
    (o.paymentStatus === 'partially_paid' ||
      o.paymentStatus === 'refunded') &&
    num(o.amountDueNow) > 0
  ) {
    const due = num(o.amountDueNow);
    const salesPaid = Math.min(
      Math.min(o.refundOrig ?? o.total, due),
      o.total,
    );
    const surplus = Math.max(0, due - o.total);
    return Math.max(
      0,
      round2(salesPaid - Math.max(0, num(o.refundAmt) - surplus)),
    );
  }
  let base: number;
  if (['paid', 'partially_paid', 'refunded'].includes(o.paymentStatus)) {
    if (
      o.paymentModeSnapshot === 'split_cash' ||
      o.paymentModeSnapshot === 'split_online'
    ) {
      base =
        o.status === 'delivered' &&
        o.paymentModeSnapshot === 'split_online' &&
        !o.balancePaidAt &&
        o.paymentStatus !== 'paid'
          ? num(o.amountDueNow) > 0
            ? num(o.amountDueNow)
            : o.total
          : o.status === 'delivered'
            ? Math.max(o.total, num(o.amountDueNow) + num(o.balanceDue))
            : num(o.amountDueNow);
    } else if (
      o.status !== 'delivered' &&
      o.paymentModeSnapshot === 'cash_full'
    ) {
      base = 0;
    } else if (o.status !== 'delivered' && num(o.amountDueNow) > 0) {
      base = num(o.amountDueNow);
    } else {
      base = o.refundOrig ?? o.total;
    }
  } else if (
    (o.paymentMethod === 'cash_on_delivery' ||
      o.paymentMethod === 'cash_on_site') &&
    o.status === 'delivered'
  ) {
    base = o.total;
  } else {
    base = 0;
  }
  return Math.max(0, round2(base - num(o.refundAmt)));
}

const DIRECT_METHODS = [
  'vodafone_cash',
  'etisalat_cash',
  'orange_cash',
  'instapay',
  'bank_transfer',
  'card_gateway',
];
const SALE_SLUGS = [
  'restaurants',
  'fashion',
  'mobiles',
  'pharmacies',
  'supermarkets',
  'shops',
];
export function orderCommissionTs(
  o: CollectedOrderInput & {
    slug?: string | null;
    commissionRateSnapshot?: number | string | null;
    commissionAccruesSnapshot?: boolean | null;
    terms?: TermsMoneyInput | null;
  },
  v: VendorMoneyInput,
  globalPct: number,
): number {
  // The SQL aggregate FILTERs to sold statuses; mirror that here.
  if (
    !['confirmed', 'preparing', 'with_courier', 'on_way', 'delivered'].includes(
      o.status,
    )
  )
    return 0;
  const cod =
    o.paymentMethod === 'cash_on_delivery' ||
    o.paymentMethod === 'cash_on_site';
  const gate = cod
    ? o.status === 'delivered'
    : DIRECT_METHODS.includes(o.paymentMethod ?? '');
  if (
    !SALE_SLUGS.includes(o.slug ?? '') ||
    !accruesTs(o.commissionAccruesSnapshot, v, o.terms) ||
    !gate
  )
    return 0;
  return commissionOf(
    collectedOrderTotalTs(o),
    orderPctTs(
      o.commissionRateSnapshot,
      v,
      globalPct,
      o.terms,
      o.commissionAccruesSnapshot,
    ),
  );
}

export interface BookingCommissionInput {
  status: string;
  paymentStatus: string;
  paymentMethod?: string | null;
  resourceType?: string | null;
  resourceKind?: string | null;
  totalPrice: number;
  paidAmount?: number | string | null;
  refundAmt?: number | null;
  commissionRateSnapshot?: number | string | null;
  commissionAccruesSnapshot?: boolean | null;
  terms?: TermsMoneyInput | null;
}
export function bookingCommissionTs(
  b: BookingCommissionInput,
  v: VendorMoneyInput,
  globalPct: number,
): number {
  const cod =
    b.paymentMethod === 'cash_on_delivery' ||
    b.paymentMethod === 'cash_on_site';
  const gate = cod
    ? b.status === 'completed'
    : DIRECT_METHODS.includes(b.paymentMethod ?? '');
  if (
    !['confirmed', 'completed'].includes(b.status) ||
    (b.resourceType ?? b.resourceKind) !== 'rental' ||
    !accruesTs(b.commissionAccruesSnapshot, v, b.terms) ||
    !gate
  )
    return 0;
  // paidForCommission in bookingMoney: tracked paidAmount wins
  // under any status (deposit stays collected while a balance
  // receipt is pending); legacy untracked paid/refunded falls back
  // to totalPrice.
  const paidBase =
    num(b.paidAmount) > 0
      ? num(b.paidAmount)
      : b.paymentStatus === 'paid' || b.paymentStatus === 'refunded'
        ? b.totalPrice
        : 0;
  return commissionOf(
    Math.max(0, round2(paidBase - num(b.refundAmt))),
    bookingPctTs(
      b.commissionRateSnapshot,
      v,
      globalPct,
      b.terms,
      b.commissionAccruesSnapshot,
    ),
  );
}
