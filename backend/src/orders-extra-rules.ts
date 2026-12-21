// Orders-extra adversarial fixes (2026-12-21) — pure rules, no
// Nest/TypeORM imports, so jest covers them directly (same pattern
// as stale-orders.ts / refund-rules.ts).

const round2 = (n: number) => Math.round(n * 100) / 100;

/** P1-1: wallet covering only the deposit confirms the order as
 *  partially_paid — 'paid' only when no balance remains. */
export function walletCoveredPaymentStatus(
  balanceDue: number | string | null | undefined,
): 'paid' | 'partially_paid' {
  return Number(balanceDue ?? 0) > 0.005 ? 'partially_paid' : 'paid';
}

export type ReceiptSubmitStage = 'initial' | 'balance';

/** P1-2: a receipt may be submitted in exactly two stages — the
 *  initial payment (order still awaiting confirmation, no confirmed
 *  receipt yet; a pending one reaches the idempotent re-submit
 *  check) or the split_online balance (deposit confirmed,
 *  partially_paid, online balance still owed). Anything else —
 *  notably a second receipt after a confirmed split_cash deposit —
 *  is refused instead of freezing the order. */
export function receiptSubmitStage(o: {
  status?: string | null;
  paymentStatus?: string | null;
  receiptStatus?: string | null;
  paymentModeSnapshot?: string | null;
  balanceMethod?: string | null;
  balanceDue?: number | string | null;
}): ReceiptSubmitStage | null {
  if (
    o.paymentModeSnapshot === 'split_online' &&
    o.balanceMethod === 'online' &&
    Number(o.balanceDue ?? 0) > 0.005 &&
    o.paymentStatus === 'partially_paid' &&
    o.status !== 'cancelled' &&
    o.status !== 'delivered'
  ) {
    return 'balance';
  }
  if (
    o.status === 'awaiting_payment_confirmation' &&
    (o.paymentStatus === 'awaiting_payment_confirmation' ||
      o.paymentStatus === 'receipt_submitted') &&
    o.receiptStatus !== 'confirmed'
  ) {
    return 'initial';
  }
  return null;
}

/** P1-3/P2-11: an order with no positive total has nothing to pay
 *  yet (unpriced Rx) — no method choice, no receipt, no stale
 *  "pay or cancel" reminder to the customer. */
export function orderHasPayableTotal(o: {
  total?: number | string | null;
}): boolean {
  return Number(o.total ?? 0) > 0.005;
}

/** P1-4: pharmacies are prepaid-in-full. Whatever policy the vendor
 *  saved (split/cash_full/legacy), a pharmacy order's plan is
 *  online_full: everything due now, no balance. */
export function pharmacyPaymentPlan(total: number): {
  mode: 'online_full';
  dueNow: number;
  balance: number;
  balanceMethod: null;
} {
  return {
    mode: 'online_full',
    dueNow: round2(Math.max(0, Number(total) || 0)),
    balance: 0,
    balanceMethod: null,
  };
}

/** P1-8: «اطلب أي حاجة» must not become a cash back-door for
 *  prescription medicine. Strong medicine/pharmacy signals in the
 *  free text or shop name route the customer to the Rx flow.
 *  Deliberately narrow (no generic «علاج»/«مسكن») to limit false
 *  positives on ordinary shopping. */
const MEDICINE_SIGNALS = [
  'صيدلي',
  'روشت',
  'دواء',
  'أدوي',
  'ادوي',
  'مضاد حيوي',
  'انسولين',
  'إنسولين',
  'pharmacy',
  'prescription',
  'medicine',
  'antibiotic',
  'insulin',
];
export function openRequestMedicineSignal(
  requestText: string,
  shopName: string,
): boolean {
  const hay = `${requestText} ${shopName}`.toLowerCase();
  if (MEDICINE_SIGNALS.some((s) => hay.includes(s))) return true;
  // Standalone «دوا» (Egyptian for medicine) as its own word.
  return /(^|[\s،,.؛:!?؟()\-/])دوا($|[\s،,.؛:!?؟()\-/])/.test(hay);
}

/** P2-3: a partial-offer line is product + size + extras — the same
 *  product in two sizes / with different extras is two lines. */
export function partialLineKey(
  productId: string,
  size?: string | null,
  extras?: Array<{ code: string } | string> | null,
): string {
  const codes = (extras ?? [])
    .map((x) => (typeof x === 'string' ? x : x.code))
    .sort()
    .join(',');
  return `${productId}|${(size ?? '').trim()}|${codes}`;
}

/** P2-3: value of removing `qty` units of a line, extras included
 *  (line total already carries them); removing the whole line is
 *  exactly its total, never a re-multiplied snapshot price. */
export function partialRemovalValue(
  row: { quantity: number; total: number | string },
  qty: number,
): number {
  const total = round2(Number(row.total) || 0);
  if (qty >= row.quantity) return total;
  return round2((total / Math.max(1, row.quantity)) * qty);
}

/** P2-6: re-pricing replaces the previous «أدوية: …» segment in the
 *  notes instead of stacking a new one every time, and the whole
 *  note stays within the DTO's 2000-char budget. */
export function replaceRxItemsNote(
  notes: string | null | undefined,
  itemsText: string,
): string {
  const clean = (notes ?? '')
    .replace(/\s*—\s*أدوية:[^—]*/g, '')
    .replace(/^أدوية:[^—]*(—\s*)?/, '')
    .trim();
  const segment = `أدوية: ${itemsText.trim().slice(0, 1000)}`;
  const joined = clean ? `${clean} — ${segment}` : segment;
  return joined.slice(0, 2000);
}

/** P2-5: pending unpriced Rx orders per customer+pharmacy cap. */
export const MAX_PENDING_RX_PER_VENDOR = 5;
