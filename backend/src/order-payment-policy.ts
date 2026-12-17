// Design216 ease (c) — the vendor's full/partial payment policy
// applies to ALL transactions, not bookings only. A vendor who
// explicitly chose a policy (Vendor.paymentMode non-null) gets the
// same four modes on product orders: online_full (all online now),
// cash_full (all cash on delivery/pickup), split_cash / split_online
// (deposit online now, balance cash/online on delivery/pickup).
//
// A vendor who never chose (paymentMode null) keeps the legacy order
// behaviour exactly: the customer's chosen method decides — cash =
// all cash later, direct = all online now. The booking default
// (online_full) is NOT retro-imposed on legacy order vendors, or
// every COD order at a never-configured vendor would break.
import {
  cappedDepositAmount,
  isSplitPaymentMode,
  balanceMethodForMode,
  VENDOR_PAYMENT_MODES,
} from './entities';
import type {
  BalanceMethod,
  PaymentMethod,
  VendorPaymentMode,
} from './entities';

export interface OrderPaymentPlan {
  /** Explicit vendor mode snapshot, null = legacy (method decides). */
  mode: VendorPaymentMode | null;
  /** Online amount due NOW (before wallet credit). */
  dueNow: number;
  /** Remaining merchant amount due on delivery/pickup. */
  balance: number;
  balanceMethod: BalanceMethod | null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const DIRECT: PaymentMethod[] = [
  'vodafone_cash',
  'etisalat_cash',
  'orange_cash',
  'instapay',
  'bank_transfer',
  'card_gateway',
];

/**
 * Resolve the pay-what-when plan for an order total under the
 * vendor's policy. Throws Error (Arabic; caller wraps in
 * BadRequestException) when the chosen method violates an explicit
 * policy. `total` is the discounted merchant total (delivery fee is
 * always separate cash and never part of the plan).
 */
export function resolveOrderPaymentPlan(
  vendor:
    | {
        paymentMode?: VendorPaymentMode | null;
        depositAmount?: number | string | null;
      }
    | null
    | undefined,
  method: PaymentMethod | null | undefined,
  total: number,
): OrderPaymentPlan {
  const tot = round2(Math.max(0, Number(total) || 0));
  const mode =
    vendor &&
    VENDOR_PAYMENT_MODES.includes(vendor.paymentMode as VendorPaymentMode)
      ? (vendor.paymentMode as VendorPaymentMode)
      : null;
  const isCash = method === 'cash_on_delivery' || method === 'cash_on_site';
  const isDirect = !!method && DIRECT.includes(method);
  if (!mode) {
    return isCash
      ? {
          mode: null,
          dueNow: 0,
          balance: tot,
          balanceMethod: 'cash_on_delivery',
        }
      : { mode: null, dueNow: tot, balance: 0, balanceMethod: null };
  }
  if (mode === 'cash_full') {
    if (!isCash)
      throw new Error(
        'التاجر ده بيقبل الكاش بس — الدفع كاش بالكامل عند الاستلام',
      );
    return { mode, dueNow: 0, balance: tot, balanceMethod: 'cash_on_delivery' };
  }
  if (!isDirect) {
    throw new Error(
      mode === 'online_full'
        ? 'التاجر ده بيقبل الدفع الأونلاين الكامل بس — اختر طريقة دفع أونلاين'
        : 'التاجر ده بيطلب عربون أونلاين الأول — اختر طريقة دفع أونلاين للعربون',
    );
  }
  if (mode === 'online_full') {
    return { mode, dueNow: tot, balance: 0, balanceMethod: null };
  }
  // split_cash / split_online: deposit capped at the total (R3-D206
  // precedent — never due-now above the total; equal = fully paid).
  const dueNow = round2(cappedDepositAmount(vendor?.depositAmount ?? 0, tot));
  const balance = round2(tot - dueNow);
  return {
    mode,
    dueNow,
    balance,
    balanceMethod: balance > 0 ? balanceMethodForMode(mode) : null,
  };
}

export { isSplitPaymentMode };
