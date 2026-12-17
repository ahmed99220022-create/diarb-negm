/**
 * R1 (2026-12-17) — ONE central payment-proof rule for DISPLAY.
 *
 * Pending never proves payment, and a legacy `paymentStatus='paid'`
 * alone never proves payment either. Payment is proven only by a
 * server confirmation: a confirmed receipt, tracked confirmed money
 * (paidAmount / paidOnlineAmount+paidCashAmount / depositPaid), a
 * server-set partially_paid (only ever written after a confirmed
 * deposit), full wallet-credit coverage, or a zero total.
 *
 * This mirrors dnPaymentProof in frontend/index.html exactly; the
 * r1-payment-display-unified spec runs the same matrix against both.
 * Display-only: refund/commission money math keeps its own rules
 * (bookingConfirmedPaidAmount still counts legacy paid+no-receipt —
 * flagged in the R1 report, not silently changed here).
 */
export type PaymentProofState =
  | 'confirmed'
  | 'partial'
  | 'pending'
  | 'rejected'
  | 'unproven'
  | 'unpaid'
  | 'cash_due'
  | 'refunded'
  | 'unknown';

export interface PaymentProofInput {
  paymentStatus?: string | null;
  receiptStatus?: string | null;
  receiptConfirmedAt?: Date | string | null;
  paidAmount?: number | string | null;
  paidOnlineAmount?: number | string | null;
  paidCashAmount?: number | string | null;
  depositPaid?: number | string | null;
  walletCreditApplied?: number | string | null;
  balanceDue?: number | string | null;
  amountDueNow?: number | string | null;
  vendorDepositAmount?: number | string | null;
  total?: number | string | null;
  totalPrice?: number | string | null;
  amount?: number | string | null;
}

export interface PaymentProof {
  state: PaymentProofState;
  confirmedAmount: number;
  fullyPaid: boolean;
  partiallyPaid: boolean;
  pendingReceipt: boolean;
  rejectedReceipt: boolean;
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n: number): number => Math.round(n * 100) / 100;

export function paymentProof(
  ent: PaymentProofInput | null | undefined,
): PaymentProof {
  const base = {
    confirmedAmount: 0,
    fullyPaid: false,
    partiallyPaid: false,
    pendingReceipt: false,
    rejectedReceipt: false,
  };
  if (!ent) return { state: 'unknown', ...base };
  const ps = ent.paymentStatus ?? null;
  const rs = ent.receiptStatus ?? null;
  const pendingReceipt = rs === 'pending' || ps === 'receipt_submitted';
  const rejectedReceipt = rs === 'rejected';
  const total = Math.max(
    0,
    num(ent.total ?? ent.totalPrice ?? ent.amount ?? 0),
  );
  const tracked = Math.max(
    num(ent.paidAmount),
    num(ent.paidOnlineAmount) + num(ent.paidCashAmount),
    num(ent.depositPaid),
  );
  const wallet = num(ent.walletCreditApplied);
  const balanceDue =
    ent.balanceDue == null ? null : Math.max(0, num(ent.balanceDue));
  const out = (
    state: PaymentProofState,
    confirmedAmount: number,
  ): PaymentProof => ({
    state,
    confirmedAmount: round2(Math.max(0, confirmedAmount)),
    fullyPaid: state === 'confirmed',
    partiallyPaid: state === 'partial',
    pendingReceipt,
    rejectedReceipt,
  });

  if (ps === 'refunded') return out('refunded', tracked);
  // Server only writes partially_paid after a confirmed deposit.
  if (ps === 'partially_paid') {
    let confirmed = tracked;
    if (!(confirmed > 0)) {
      if (balanceDue != null && total > 0)
        confirmed = Math.max(0, total - balanceDue);
      else
        confirmed = Math.max(
          num(ent.amountDueNow),
          num(ent.vendorDepositAmount),
          wallet,
        );
    }
    return out('partial', confirmed);
  }
  const receiptConfirmed = rs === 'confirmed' || !!ent.receiptConfirmedAt;
  if (receiptConfirmed && !pendingReceipt && !rejectedReceipt) {
    if (balanceDue != null && balanceDue > 0.005) {
      return out(
        'partial',
        tracked > 0 ? tracked : Math.max(0, total - balanceDue),
      );
    }
    return out('confirmed', tracked > 0 ? tracked : total);
  }
  if (tracked > 0) {
    if (
      total > 0 &&
      tracked >= total - 0.005 &&
      !pendingReceipt &&
      !rejectedReceipt
    ) {
      return out('confirmed', tracked);
    }
    return out('partial', tracked);
  }
  if (
    wallet > 0 &&
    total > 0 &&
    wallet >= total - 0.005 &&
    ps === 'paid' &&
    !pendingReceipt &&
    !rejectedReceipt
  ) {
    return out('confirmed', total);
  }
  const totalKnown =
    ent.total != null || ent.totalPrice != null || ent.amount != null;
  if (
    ps === 'paid' &&
    totalKnown &&
    total === 0 &&
    !pendingReceipt &&
    !rejectedReceipt
  ) {
    return out('confirmed', 0);
  }
  if (pendingReceipt)
    return out('pending', wallet > 0 && wallet < total ? wallet : 0);
  if (rejectedReceipt)
    return out('rejected', wallet > 0 && wallet < total ? wallet : 0);
  // Legacy paid with no server confirmation behind it: NOT proven.
  if (ps === 'paid') return out('unproven', 0);
  if (ps === 'pending_cod') return out('cash_due', 0);
  if (
    ps === 'awaiting_payment_confirmation' ||
    ps === 'pending_payment' ||
    ps === 'unpaid' ||
    ps === 'not_paid'
  ) {
    return out(
      wallet > 0 && total > 0 && wallet < total ? 'partial' : 'unpaid',
      wallet > 0 && total > 0 && wallet < total ? wallet : 0,
    );
  }
  return out('unknown', 0);
}
