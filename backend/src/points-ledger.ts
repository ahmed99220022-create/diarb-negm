// دفتر النقاط — منطق نقي، مقفل افتراضيًا (ADM-030 مخفي مالك فقط).
// لا كسب ولا استبدال ولا عرض ما دام visible=false؛ التفعيل قرار مالك.
// Wallet-extra P1-5: visible=true is refused server-side (admin
// config) and ignored in the frontend until a real server ledger
// writer + spend path exist — points stay OFF, hidden, owner-only.
export interface LoyaltyConfig {
  visible?: boolean;
  earnPer100?: number;
  redeemRate?: number;
  redeemMin?: number;
}
export const pointsEnabled = (c?: LoyaltyConfig | null): boolean =>
  c?.visible === true;
/** نقاط كسب من مبلغ مدفوع فعلًا — صفر ما دام مقفلًا. */
export function earnPoints(paidEgp: number, c?: LoyaltyConfig | null): number {
  if (!pointsEnabled(c) || !(paidEgp > 0)) return 0;
  const per = Number(c?.earnPer100 ?? 0);
  if (!(per > 0)) return 0;
  return Math.floor((paidEgp / 100) * per);
}
export interface PointsEntry {
  points: number;
}
export const pointsBalance = (es: PointsEntry[]): number =>
  es.reduce((a, e) => a + (Number(e.points) || 0), 0);
/** استبدال: يرجع حركة سالبة أو null (مقفل/أقل من الحد/رصيد لا يكفي). */
export function redeemEntry(
  balance: number,
  want: number,
  c?: LoyaltyConfig | null,
): { points: number; egp: number } | null {
  if (!pointsEnabled(c)) return null;
  const min = Number(c?.redeemMin ?? 0),
    rate = Number(c?.redeemRate ?? 0);
  if (
    !Number.isInteger(want) ||
    want <= 0 ||
    want < min ||
    want > balance ||
    !(rate > 0)
  )
    return null;
  // Wallet-extra P2-7: deduct ONLY the whole hundreds that are
  // paid for — 199 points used to burn all 199 for the value of
  // 100, silently destroying 99. The remainder stays in balance.
  const ptsUsed = Math.floor(want / 100) * 100;
  // Subs-wallet adv5 wallet P2-7: min is an eligibility threshold
  // on `want` (checked above), not on the whole-hundreds actually
  // deducted — with min=150, want=150 used to return null although
  // the customer met the minimum (100 deducted, 50 stays).
  if (ptsUsed < 100) return null;
  return { points: -ptsUsed, egp: (ptsUsed / 100) * rate };
}
