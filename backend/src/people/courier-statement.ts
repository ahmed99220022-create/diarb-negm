// كشف حساب المندوب وذمته المالية المنفصلة (فكرة 2 — أحمد 2026-12-10):
// «العميل اللي يطلب يكون مندوب ومش تابع لشركة = مندوب حر — له كشفه
// المنفصل وذمة مالية منفصلة». الكشف ده حساب نقي (بلا قاعدة بيانات):
// كل صف توصيلة منفذة فعلًا للمندوب نفسه بس — أجرها مستحق له، ونقدية
// COD اللي لسه بحوزته (طلب مسلَّم وpaymentStatus لسه pending_cod)
// ذمة عليه للتاجر صاحب الطلب (نفس تعريف codCashHeld في
// finance/budget-receivables.ts: مبلغ الطلب Order.total مال التاجر،
// وأجر التوصيل برّه). مفيش خلط: لا صفوف شركة، لا صفوف تاجر، لا صفوف
// مندوب تاني — الخدمة بتغذّيه بتوصيلات المندوب المطلوب وحده، وكشف
// الشركة (computeCompanyBilling) بياخد مناديب الشركة بـcompanyId بس،
// فالحر (companyId = null) عمره ما يدخل كشف شركة.

import { round2 } from '../money';
import { cairoDayStr } from '../calendar';

export interface CourierStatementDeliveryInput {
  deliveryId: string;
  orderId: string;
  orderNumber: string | null;
  vendorId: string | null;
  vendorName: string | null;
  /** أجر التوصيلة (Delivery.fee) — مستحق المندوب عن المشوار. */
  fee: number;
  deliveredAt: Date | string;
  /** حالة دفع الطلب — pending_cod بعد التسليم = النقدية بحوزة المندوب. */
  orderPaymentStatus: string | null;
  /** مال التاجر في الطلب (Order.total، بلا أجر التوصيل). */
  orderTotal: number;
  /** Depths people P2-4: group attribution — every order/vendor in
   *  the group whose cash is summed into this row, not just anchor. */
  groupOrderNumbers?: (string | null)[];
  groupVendorNames?: (string | null)[];
}

export interface CourierStatementRow {
  deliveryId: string;
  orderId: string;
  orderNumber: string | null;
  vendorId: string | null;
  vendorName: string | null;
  fee: number;
  /** نقدية COD بحوزة المندوب عن الصف ده (0 لو اتسوّت/مدفوعة أونلاين). */
  cashHeld: number;
  deliveredAt: string;
  groupOrderNumbers: (string | null)[];
  groupVendorNames: (string | null)[];
}

export interface CourierStatement {
  rows: CourierStatementRow[];
  totals: {
    deliveredCount: number;
    /** مجموع أجور التوصيلات المنفذة — مستحقات المندوب. */
    feesEarned: number;
    /** مجموع نقدية COD اللي لسه بحوزته — ذمته للتجار أصحاب الطلبات. */
    cashHeldOwed: number;
    /** الصافي الاسترشادي: مستحقاته ناقص اللي عليه. السطران اللي فوق
     *  هما الحقيقة المحاسبية؛ الصافي للعرض بس، لأن الأجر ممكن يكون
     *  اتحصّل كاش أصلًا وقت التسليم. */
    netPosition: number;
  };
}

// التقريب العشري الموحّد في ../money.ts (R2-D102).

/** نقدية COD بحوزة المندوب عن توصيلة واحدة: طلب مسلَّم ولسه
 *  pending_cod = فلوس التاجر في إيد المندوب. غير كده صفر. */
export function courierCashHeld(input: {
  orderPaymentStatus: string | null;
  orderTotal: number;
}): number {
  if (input.orderPaymentStatus !== 'pending_cod') return 0;
  const amount = round2(input.orderTotal);
  return amount > 0 ? amount : 0;
}

/** Money-adversarial 2026-12-21 — cash a courier holds for ONE
 *  delivered order. pending_cod (cash_full): the whole merchant
 *  total minus wallet credit. split_cash: the deposit was paid
 *  online and the balanceDue was collected in cash at the door —
 *  that balance is the vendor's money in the courier's hand, but
 *  paymentStatus stays partially_paid, so every pending_cod-only
 *  surface showed it as zero debt. split_online/cash balance paid
 *  online and pickup balances never touch a courier: 0. */
export function courierCashHeldForOrder(o: {
  status?: string | null;
  paymentStatus?: string | null;
  paymentModeSnapshot?: string | null;
  balanceMethod?: string | null;
  balanceDue?: number | string | null;
  balancePaidMethod?: string | null;
  courierCashSettledAt?: Date | string | null;
  total?: number | string | null;
  walletCreditApplied?: number | string | null;
  isOpenRequest?: boolean | null;
}): number {
  if (o.status !== 'delivered') return 0;
  // ADV5 P2-6: an open request («اطلب أي حاجة») has no vendor —
  // total is the purchase amount the courier fronted and collected
  // back; it is his reimbursement, never a debt to a merchant.
  if (o.isOpenRequest) return 0;
  // Money-adversarial-3 P2-6: once the vendor confirms the
  // courier handed the cash over, the debt is cleared — it used
  // to show forever. A split_cash order at paymentStatus='paid'
  // settled its balance online/in full, so no courier cash.
  if (o.courierCashSettledAt) return 0;
  if (o.paymentStatus === 'pending_cod') {
    return Math.max(
      0,
      round2(Number(o.total ?? 0) - Number(o.walletCreditApplied ?? 0)),
    );
  }
  if (
    o.paymentModeSnapshot === 'split_cash' &&
    o.balanceMethod === 'cash_on_delivery' &&
    o.balancePaidMethod !== 'online' &&
    o.paymentStatus === 'partially_paid'
  ) {
    return Math.max(0, round2(Number(o.balanceDue ?? 0)));
  }
  return 0;
}

export function computeCourierStatement(
  deliveries: CourierStatementDeliveryInput[],
  range: { from?: string | null; to?: string | null } = {},
): CourierStatement {
  const from = range.from ?? null;
  const to = range.to ?? null;
  const rows: CourierStatementRow[] = [];
  for (const d of deliveries) {
    const at =
      d.deliveredAt instanceof Date ? d.deliveredAt : new Date(d.deliveredAt);
    if (isNaN(at.getTime())) continue;
    // R4-D426: يوم القاهرة لا UTC — توصيلة 00:30 قاهرة تنتمي
    // ليومها القاهري في فلترة from/to، لا لليوم السابق.
    const day = cairoDayStr(at)!;
    if (from && day < from) continue;
    if (to && day > to) continue;
    rows.push({
      deliveryId: d.deliveryId,
      orderId: d.orderId,
      orderNumber: d.orderNumber ?? null,
      vendorId: d.vendorId ?? null,
      vendorName: d.vendorName ?? null,
      fee: round2(d.fee),
      cashHeld: courierCashHeld(d),
      deliveredAt: at.toISOString(),
      groupOrderNumbers: d.groupOrderNumbers ?? [d.orderNumber ?? null],
      groupVendorNames: d.groupVendorNames ?? [d.vendorName ?? null],
    });
  }
  rows.sort((a, b) => a.deliveredAt.localeCompare(b.deliveredAt));
  const feesEarned = round2(rows.reduce((s, r) => s + r.fee, 0));
  const cashHeldOwed = round2(rows.reduce((s, r) => s + r.cashHeld, 0));
  return {
    rows,
    totals: {
      deliveredCount: rows.length,
      feesEarned,
      cashHeldOwed,
      netPosition: round2(feesEarned - cashHeldOwed),
    },
  };
}
