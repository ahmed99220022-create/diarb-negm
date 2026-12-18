// التدفق النقدي — شريحة 4 من 8 من منسق ميزانية الشركة (2026-12-08).
// دوال نقية فقط — بلا Nest وبلا قاعدة بيانات — حتى يغطيها الـ unit
// spec دون تشغيل أي شيء (نفس نمط finance-buckets.ts).
//
// المصدر: الدفتر (GET /finance/ledger) والتقرير المالي فقط — لا حساب
// محاسبي جديد هنا:
//  - الداخل/الخارج اليومي = تجميع صفوف الدفتر حسب التاريخ (direction
//    'in' داخل، 'out' خارج). الدفتر نفسه مشتق من الإيصالات المؤكدة +
//    الاشتراكات + الإعلانات + الاستردادات المعتمدة + التحصيل النقدي +
//    التكاليف، فالسلسلة لا تخترع مالًا ولا تعيد حسابه.
//  - الصافي اليومي = داخل − خارج. معادلة الربح الثابتة لم تُمس:
//    commission + subscription + adRevenue − costs − employeeCommission.
//  - المتوقع: اشتراكات مستحقة/قرب استحقاقها من بيانات الاشتراكات
//    (آخر اشتراك نشط لكل تاجر: تاريخ الاستحقاق = endsAt، والمبلغ =
//    سعر الباقة الشهري الحالي). لا مصروفات قادمة مسجلة في النظام
//    اليوم — انظر CASHFLOW_GAPS.

import { round2 } from '../money';
import { subscriptionAccrues } from '../commission';

/** صف دفتر واحد — الحقول التي يحتاجها التجميع فقط. */
export interface CashflowLedgerRow {
  date: string; // YYYY-MM-DD
  amount: number;
  direction: 'in' | 'out';
}

/** صف يومي في السلسلة: داخل مقابل خارج + الصافي. */
export interface CashflowDay {
  date: string;
  in: number;
  out: number;
  net: number;
}

/** صف أسبوعي: الأسبوع يبدأ الاثنين، والتسمية تاريخ الاثنين. */
export interface CashflowWeek {
  weekStart: string;
  in: number;
  out: number;
  net: number;
}

/** إجماليات الفترة: داخل + خارج + صافي. */
export interface CashflowTotals {
  in: number;
  out: number;
  net: number;
}

/** اشتراك واحد داخل في المتوقع: أحدث اشتراك نشط للتاجر. */
export interface DueSubscriptionInput {
  vendorId: string;
  vendorName: string;
  /** تاريخ نهاية الاشتراك الحالي (YYYY-MM-DD) — هو تاريخ الاستحقاق. */
  endsAt: string;
  /** حالة الاشتراك: active/grace/past_due/suspended/cancelled. */
  status: string;
  /** سعر الباقة الشهري الحالي (جنيه) — null إن لم تُعرف الباقة. */
  priceMonthly: number | null;
  /** نموذج إيراد التاجر: 'commission' = عمولة فقط، لا اشتراك
   *  مستحق أصلًا — توقّع اشتراك له اختراع مال. غيابه = اشتراك
   *  (سلوك قديم). */
  revenueModel?: string | null;
}

/** صف في الإيرادات المتوقعة. */
export interface ForecastDueRow {
  vendorId: string;
  vendorName: string;
  /** تاريخ الاستحقاق (endsAt). */
  dueDate: string;
  amount: number;
  /** 'overdue' إن كان الاستحقاق قبل اليوم، وإلا 'dueSoon'. */
  status: 'overdue' | 'dueSoon';
}

/** أفق المتوقع بالأيام من اليوم (شاملًا اليوم). */
export const FORECAST_HORIZON_DAYS = 30;

/** الفجوات الموثقة في المتوقع — ليست تخمينًا ولا أرقامًا مصطنعة:
//  بواقي الدفعات المقسطة (نموذج فرع fix-vendor-payment-policy غير
//  موجود على main بعد — لا حقول paymentMode/balance في entities.ts
//  هنا)، والمصروفات المتكررة (البند 4، لم تُنفذ بعد). عند الدمج
//  تُضاف البواقي كمصدر دخل متوقع والمصروفات المتكررة كمصدر خرج
//  متوقع، لا أن تُحسب هنا من فراغ. */
export const CASHFLOW_GAPS: string[] = [
  'بواقي الدفعات المقسطة (حجوزات split_cash/split_online) غير مدرجة: نموذجها من فرع fix-vendor-payment-policy غير موجود على main بعد — تُضاف عند الدمج من حقول لقطة الحجز.',
  'لا مصروفات قادمة مسجلة: المصروفات المتكررة (البند 4) لم تُنفذ بعد، فالخرج المتوقع 0 حتى تُسجل مصروفات متكررة.',
  'المتوقع يشمل الاشتراكات فقط: العمولات المستحقة على الطلبات غير مدرجة لأنها تتراكم مع البيع نفسه لا بتاريخ استحقاق ثابت.',
];

// التقريب العشري الموحّد في ../money.ts (R2-D102).

/** يوميات YYYY-MM-DD بين from وto (شاملًا الطرفين). */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const cur = new Date(from + 'T00:00:00');
  const last = new Date(to + 'T00:00:00');
  if (isNaN(cur.getTime()) || isNaN(last.getTime()) || cur > last) return out;
  while (cur <= last) {
    const y = cur.getFullYear();
    const m = String(cur.getMonth() + 1).padStart(2, '0');
    const d = String(cur.getDate()).padStart(2, '0');
    out.push(`${y}-${m}-${d}`);
    cur.setDate(cur.getDate() + 1);
  }
  return out;
}

/** الفترة الافتراضية: الشهر الحالي من أوله إلى اليوم (بتوقيت القاهرة
 *  — التاريخ يأتي من المتصل بصيغة YYYY-MM-DD). */
export function currentMonthRange(today: string): { from: string; to: string } {
  return { from: today.slice(0, 8) + '01', to: today };
}

/** السلسلة اليومية من صفوف الدفتر: تجميع داخل/خارج حسب التاريخ،
//  مع صف صفر لكل يوم بلا حركة في الفترة (حتى لا تنكسر السلسلة). */
export function cashflowDailySeries(
  rows: CashflowLedgerRow[],
  from: string,
  to: string,
): CashflowDay[] {
  const map = new Map<string, { in: number; out: number }>();
  for (const r of rows) {
    if (!r.date || r.date < from || r.date > to) continue;
    const amt = round2(Number(r.amount) || 0);
    if (amt <= 0) continue;
    const cur = map.get(r.date) ?? { in: 0, out: 0 };
    if (r.direction === 'in') cur.in = round2(cur.in + amt);
    else if (r.direction === 'out') cur.out = round2(cur.out + amt);
    map.set(r.date, cur);
  }
  return daysBetween(from, to).map((date) => {
    const cur = map.get(date) ?? { in: 0, out: 0 };
    return { date, in: cur.in, out: cur.out, net: round2(cur.in - cur.out) };
  });
}

/** إجماليات الفترة من السلسلة اليومية: داخل − خارج = صافي. */
export function cashflowTotals(daily: CashflowDay[]): CashflowTotals {
  const inT = round2(daily.reduce((s, d) => s + d.in, 0));
  const outT = round2(daily.reduce((s, d) => s + d.out, 0));
  return { in: inT, out: outT, net: round2(inT - outT) };
}

/** تاريخ الاثنين الذي يبدأ به أسبوع هذا التاريخ (YYYY-MM-DD). */
export function mondayOf(date: string): string {
  const d = new Date(date + 'T00:00:00');
  const dow = (d.getDay() + 6) % 7; // الاثنين 0 … الأحد 6
  d.setDate(d.getDate() - dow);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/** السلسلة الأسبوعية من اليومية: تجميع كل أسبوع يبدأ الاثنين. */
export function cashflowWeeklySeries(daily: CashflowDay[]): CashflowWeek[] {
  const map = new Map<string, { in: number; out: number }>();
  for (const d of daily) {
    const w = mondayOf(d.date);
    const cur = map.get(w) ?? { in: 0, out: 0 };
    cur.in = round2(cur.in + d.in);
    cur.out = round2(cur.out + d.out);
    map.set(w, cur);
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([weekStart, v]) => ({
      weekStart,
      in: v.in,
      out: v.out,
      net: round2(v.in - v.out),
    }));
}

/** أضف n يومًا إلى تاريخ YYYY-MM-DD. */
export function addDays(date: string, n: number): string {
  const d = new Date(date + 'T00:00:00');
  d.setDate(d.getDate() + n);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

/** الإيرادات المتوقعة: اشتراكات مستحقة (endsAt قبل اليوم) أو قرب
 *  استحقاقها (endsAt خلال الأفق) من الاشتراكات النشطة/المتأخرة.
//  الملغي والموقوف مستبعدان — لا دخل متوقع منهما. بلا باقة سعرية
//  (priceMonthly null) يُستبعد الصف ولا يُخترع له مبلغ. */
export function dueSubscriptions(
  subs: DueSubscriptionInput[],
  today: string,
  horizonDays: number = FORECAST_HORIZON_DAYS,
): ForecastDueRow[] {
  const horizonEnd = addDays(today, horizonDays);
  const out: ForecastDueRow[] = [];
  for (const s of subs) {
    if (!subscriptionAccrues(s.revenueModel)) continue;
    if (s.status === 'cancelled' || s.status === 'suspended') continue;
    if (s.priceMonthly == null || Number(s.priceMonthly) <= 0) continue;
    if (!s.endsAt || s.endsAt > horizonEnd) continue;
    out.push({
      vendorId: s.vendorId,
      vendorName: s.vendorName,
      dueDate: s.endsAt,
      amount: round2(Number(s.priceMonthly)),
      status: s.endsAt < today ? 'overdue' : 'dueSoon',
    });
  }
  return out.sort(
    (a, b) =>
      a.dueDate.localeCompare(b.dueDate) ||
      a.vendorName.localeCompare(b.vendorName, 'ar'),
  );
}
