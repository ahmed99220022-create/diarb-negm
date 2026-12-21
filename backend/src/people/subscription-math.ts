// R35 — pure subscription math (D-06/D-16/D-17/D-19). No DB, no Nest:
// every rule the service and the daily scheduler apply is a pure
// function here so it is unit-testable in isolation.
import {
  monthBoundsOf,
  shiftMonthKey,
  addCalendarMonth,
  calendarDayDiff,
} from '../calendar';

/** Unpaid calendar months in [firstMonth .. throughMonth] (inclusive),
 *  in order. `paidMonths` is the set of 'YYYY-MM' keys with a ledger
 *  row. Returns [] when firstMonth is null (no obligation yet). */
// الشهور غير المدفوعة بين أول شهر التزام وآخر شهر (بالترتيب)؛ [] إن لم يوجد التزام بعد.
export function unpaidMonths(
  firstMonth: string | null,
  paidMonths: ReadonlySet<string> | string[],
  throughMonth: string,
): string[] {
  if (!firstMonth) return [];
  const paid = new Set(paidMonths);
  const out: string[] = [];
  let cur = firstMonth;
  let guard = 0;
  while (cur <= throughMonth && guard++ < 1200) {
    if (!paid.has(cur)) out.push(cur);
    cur = shiftMonthKey(cur, 1);
  }
  return out;
}

/** Price in effect during month `yyyyMm` for a plan, from its price
 *  history. A history row covers [validFrom, validTo): the row whose
 *  validFrom is on/before the LAST day of the month and whose validTo
 *  is null or after the FIRST day of the month wins; the latest such
 *  row wins. No history at all (legacy plan / seed plan) falls back
 *  to the plan's current price — the same value the old code used, so
 *  legacy dues are unchanged. This is the D-17 fix: a plan-price edit
 *  is recorded as a new history row, so past unpaid months keep the
 *  price that was in effect when they accrued. */
// سعر الخطة الساري في شهر ما — من سجل الأسعار؛ تعديل السعر لا يعيد تسعير الشهور القديمة.
export function priceAtMonth(
  history: {
    priceMonthly: number;
    validFrom: Date | string;
    validTo?: Date | string | null;
  }[],
  currentPrice: number,
  yyyyMm: string,
): number {
  if (!history.length) return currentPrice;
  const { first, last } = monthBoundsOf(yyyyMm);
  const firstTs = new Date(first + 'T00:00:00').getTime();
  const lastTs = new Date(last + 'T23:59:59').getTime();
  let best: { priceMonthly: number; validFrom: Date | string } | null = null;
  let earliest: { priceMonthly: number; validFrom: Date | string } | null =
    null;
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
  if (best) return Number(best.priceMonthly);
  // No row covers the month: it predates the earliest recorded price
  // change, so the price then was the plan's ORIGINAL price — the
  // earliest history row. (A plan's price only ever changes through
  // updatePlan, which always appends a history row, so the earliest
  // row's price is the price in effect before it.) Falling back to
  // the CURRENT price here would reprice old arrears — the D-17 bug.
  if (earliest) return Number(earliest.priceMonthly);
  return currentPrice;
}

// Owner-configurable subscription payment grace period (2026-12-08 —
// Ahmed: the owner changes it from the panel like delivery fees,
// never hardcoded). The app_config row `subscription_grace_days`
// holds {days}; absent/invalid → the 7-day default. 0 = suspend from
// day 1; 60 = effectively never on the current month alone.
/** مفتاح إعداد فترة السماح في app_config. */
export const SUBSCRIPTION_GRACE_DAYS_KEY = 'subscription_grace_days';
/** فترة السماح الافتراضية (أيام بعد أول الشهر). */
export const DEFAULT_SUBSCRIPTION_GRACE_DAYS = 7;
/** أقصى فترة سماح يقبلها التحقق (0–60). */
export const MAX_SUBSCRIPTION_GRACE_DAYS = 60;

/** Read the owner-set grace days out of an app_config value
 *  ({days}); anything missing, non-integer or out of 0..60 falls
 *  back to the 7-day default — the same strict shape as
 *  defaultDeliveryFeeOf in delivery-math.ts. */
// اقرأ فترة السماح من قيمة الإعداد؛ الغائب/الفاسد يرجع الافتراضي 7.
export function subscriptionGraceDaysOf(value: unknown): number {
  const days = (value as { days?: unknown } | null)?.days;
  return Number.isInteger(days) &&
    (days as number) >= 0 &&
    (days as number) <= MAX_SUBSCRIPTION_GRACE_DAYS
    ? (days as number)
    : DEFAULT_SUBSCRIPTION_GRACE_DAYS;
}

/** R35 suspension rule (spec: due on the 1st, 1-week reminders before
 *  temporary suspension). `owedMonths` counts unpaid months through
 *  the CURRENT month; `dayOfMonth` is today's Cairo day-of-month.
 *  - Active grace never suspends.
 *  - Nothing owed never suspends.
 *  - R45 follow-up (2026-12-08): a vendor who owes 0 EGP or less
 *    (e.g. a 0-EGP subscription) is NEVER suspended for non-payment
 *    — there is nothing owed, and the payment flow silently ignores
 *    zero amounts, so he could never clear the debt. Only enforced
 *    when the caller passes `owedAmount` (the daily job does).
 *  - A whole completed month unpaid (owedMonths >= 2 — the current
 *    month plus at least one earlier one) suspends any day.
 *  - Only the current month unpaid suspends once the grace period
 *    has elapsed (dayOfMonth > graceDays; default 7, owner-settable
 *    via `subscription_grace_days`). */
// قاعدة الإيقاف المؤقت: شهر كامل غير مدفوع يوقف فورًا؛ الشهر الحالي وحده يوقف بعد فترة السماح (الافتراضي 7 أيام، يحددها المالك)؛ المستحق 0 جنيه لا يوقف أبدًا.
export function shouldSuspendVendor(args: {
  owedMonths: number;
  dayOfMonth: number;
  graceActive: boolean;
  graceDays?: number;
  owedAmount?: number;
}): boolean {
  if (args.graceActive) return false;
  if (args.owedAmount !== undefined && args.owedAmount <= 0) return false;
  if (args.owedMonths <= 0) return false;
  if (args.owedMonths >= 2) return true;
  return args.dayOfMonth > (args.graceDays ?? DEFAULT_SUBSCRIPTION_GRACE_DAYS);
}

/** R43 — oldest unpaid month, or null when nothing is owed. First
 *  entry of unpaidMonths (same [firstMonth .. throughMonth] window). */
// أقدم شهر غير مدفوع، أو null إن لم يوجد دين.
export function oldestUnpaidMonth(
  firstMonth: string | null,
  paidMonths: ReadonlySet<string> | string[],
  throughMonth: string,
): string | null {
  const unpaid = unpaidMonths(firstMonth, paidMonths, throughMonth);
  return unpaid.length ? unpaid[0] : null;
}

/** R43 — has the reminder week after the OLDEST unpaid month elapsed?
 *  The oldest unpaid month ended more than 7 days before `today`
 *  (last day of that month + 7 days < today). Same rule the owner-load
 *  due sweep already applies (pastGraceWeek): the vendor has had a
 *  full month plus a week of reminders before suspension. Null (nothing
 *  owed) is false. */
// هل انقضى أسبوع التذكير بعد نهاية أقدم شهر غير مدفوع؟
export function oldestUnpaidMonthEndedOverWeekAgo(
  oldestUnpaid: string | null,
  today: string,
): boolean {
  if (!oldestUnpaid) return false;
  const { last } = monthBoundsOf(oldestUnpaid);
  const endPlus7 = new Date(last + 'T00:00:00');
  endPlus7.setDate(endPlus7.getDate() + 7);
  return endPlus7.getTime() < new Date(today + 'T00:00:00').getTime();
}

/** R43 — was there a payment on `lastPaidDay` within the last `days`
 *  days before `today` (inclusive)? Same guard the due sweep applies:
 *  a payment in the last 7 days buys a fresh week. Null = no payment. */
// هل دفع التاجر خلال الأيام الأخيرة؟ (دفع حديث يمنح أسبوعًا جديدًا قبل أي إيقاف)
export function paidWithinDays(
  lastPaidDay: string | null,
  today: string,
  days: number,
): boolean {
  if (!lastPaidDay) return false;
  // R4-D426: فرق أيام تقويمية لا مللي ثانية ثابتة — 7 أيام عبر
  // رجوع DST الخريفي = 169 ساعة فكانت الحماية تسقط قبل يومها.
  const diff = calendarDayDiff(lastPaidDay.slice(0, 10), today.slice(0, 10));
  return diff >= 0 && diff <= days;
}

/** R43 — the daily job's suspension predicate. It is
 *  shouldSuspendVendor PLUS the two guards the bare rule assumes
 *  but never checks:
 *  - a whole month (or more) unpaid suspends only once the reminder
 *    week after that oldest month has elapsed (spec: due on the 1st,
 *    1-week reminders, THEN temporary suspension). Without this, the
 *    first run of the job after a deploy suspends every vendor whose
 *    arrears predate the job itself — vendors who never got a single
 *    reminder (live 2026-12-03: 37 seed vendors, arrears from Nov,
 *    suspended by the boot run before any reminder went out).
 *  - a payment in the last 7 days buys a fresh week (same guard as
 *    the due sweep — a paying vendor is never re-suspended the hour
 *    after he paid).
 *  The single-month branch is the owner-configurable grace period
 *  (2026-12-08): only the current month unpaid suspends once
 *  dayOfMonth > graceDays (default 7 — the reminder week IS the
 *  first 7 days of that month, during which the job reminds daily).
 *  The >= 2-months branch and the two guards above keep their
 *  fixed 7-day constants: they concern arrears that already
 *  survived a whole month plus a week — the grace setting is the
 *  reminder window for the CURRENT month's due, not a pardon for
 *  older debt. The 0-EGP rule rides along from shouldSuspendVendor
 *  (owedAmount <= 0 never suspends). */
// قاعدة الإيقاف للمهمة اليومية: القاعدة نفسها + حارسان (أسبوع تذكير بعد أقدم شهر، ودفع حديث).
export function shouldSuspendVendorDaily(args: {
  owedMonths: number;
  dayOfMonth: number;
  graceActive: boolean;
  oldestUnpaidMonth: string | null;
  today: string;
  lastPaidDay: string | null;
  graceDays?: number;
  owedAmount?: number;
  /** Finance audit #26: obligation start day (YYYY-MM-DD). A vendor
   *  who started Jan 20 was suspended Jan 21 by the day-of-month
   *  rule; grace runs from his start, not the calendar. */
  startsAt?: string | null;
}): boolean {
  if (!shouldSuspendVendor(args)) return false;
  if (args.owedMonths === 1 && args.startsAt) {
    const start = new Date(args.startsAt.slice(0, 10) + 'T00:00:00');
    if (!isNaN(start.getTime())) {
      start.setDate(
        start.getDate() + (args.graceDays ?? DEFAULT_SUBSCRIPTION_GRACE_DAYS),
      );
      const p = (n: number) => String(n).padStart(2, '0');
      const graceEnd = `${start.getFullYear()}-${p(start.getMonth() + 1)}-${p(start.getDate())}`;
      if (args.today <= graceEnd) return false;
    }
  }
  if (
    args.owedMonths >= 2 &&
    !oldestUnpaidMonthEndedOverWeekAgo(args.oldestUnpaidMonth, args.today)
  )
    return false;
  if (paidWithinDays(args.lastPaidDay, args.today, 7)) return false;
  return true;
}

// R44 — seed-vendor arrears reset (binding parent decision, recorded
// for Ahmed's later review/override; supersedes the R35/R36 "do NOT
// alter the live 27,300 EGP dues baseline" decision, which was made
// when the baseline was believed to be real vendor debt — R43 proved
// it is phantom seed debt).
//
// The seed approves demo vendors with no subscription rows, so
// ensureSubscriptionTerms() materialises terms with startsAt = the
// vendor's creation date (~27 Nov 2026) and no payment: in December
// every tier>0 seed vendor owes Nov+Dec (~27,300 EGP over 37 live
// vendors) although those vendors never signed up, never agreed to
// pay, and never received the spec's week of reminders. Their terms
// start December 2026 instead.
//
// How a SEED vendor is distinguished from a genuinely SELF-REGISTERED
// one (no seed flag exists on Vendor or Subscription — the predicate
// below is the whole discriminator, and every conjunct is required):
//   1. the vendor's OWNER is a seed fixture account: seed.ts plants
//      its demo users on the documented demo-number block
//      01000000000–06 and 01000000010–12 (seed.ts:11-14, mkUser calls
//      at seed.ts:197-207). A real vendor registers under his own
//      real phone — never a 010000000xx number. 01000000007/08/09 are
//      deliberately EXCLUDED (recorded as real-or-unknown).
//   2. the vendor was created before 2026-12-01 (the seed window,
//      ~27–28 Nov 2026).
//   3. the subscription row still carries a pre-December startsAt
//      (the phantom November month).
//   4. the vendor has NEVER made a subscription payment (no ledger
//      row kind='subscription'): a seed vendor who actually paid keeps
//      his real history untouched.
// The reset moves startsAt to 2026-12-01, so the vendor owes at most
// the current month (~0 backlog). It is idempotent by construction:
// after the move conjunct (3) is false, so a second run resets 0.

/** First day of the reset terms: seed vendors' subscriptions start
 *  December 2026, not their creation date. */
export const SEED_ARREARS_RESET_STARTS_AT = '2026-12-01';
/** Seed window cut-off: vendors created before this date are
 *  seed-window vendors (live seed ran ~27–28 Nov 2026). */
export const SEED_VENDOR_CREATED_BEFORE = '2026-12-01';

/** The seed fixture owner phones (seed.ts:11-14, 197-207):
 *  01000000000–01000000006 and 01000000010–01000000012.
 *  01000000007/08/09 are NOT fixtures (real-or-unknown) and never match. */
// هل هذا الهاتف من أرقام حسابات البذرة التجريبية (01000000000–06 و01000000010–12)؟
export function isSeedFixtureOwnerPhone(
  phone: string | null | undefined,
): boolean {
  return /^010000000(0[0-6]|1[0-2])$/.test(phone ?? '');
}

// تاريخ اليوم بصيغة YYYY-MM-DD بتوقيت الجهاز (التطبيق مثبّت على Africa/Cairo).
function dayKeyLocal(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Is this vendor a seed-created vendor (fixture owner + created in
 *  the November seed window)? Both conjuncts are required: a
 *  self-registered vendor under a real phone never matches, whatever
 *  his creation date; a fixture-owned vendor created in December
 *  (e.g. a later demo row) never matches either. */
// هل هذا التاجر من البذرة التجريبية (مالك تجريبي + أُنشئ في نافذة البذرة في نوفمبر)؟
export function isSeedVendor(
  vendorCreatedAt: Date | string,
  ownerPhone: string | null | undefined,
): boolean {
  if (!isSeedFixtureOwnerPhone(ownerPhone)) return false;
  const day = dayKeyLocal(new Date(vendorCreatedAt));
  return day < SEED_VENDOR_CREATED_BEFORE;
}

/** startsAt for a NEWLY materialised subscription row: seed vendors
 *  start 2026-12-01 (no phantom November month); every other vendor
 *  keeps his real creation date, unchanged. */
// بداية الاشتراك لصف جديد: تجار البذرة يبدؤون 2026-12-01 (بلا شهر نوفمبر الوهمي)؛ غيرهم من تاريخ إنشائهم.
export function seedTermsStartsAt(
  vendorCreatedAt: Date | string,
  ownerPhone: string | null | undefined,
): string {
  return isSeedVendor(vendorCreatedAt, ownerPhone)
    ? SEED_ARREARS_RESET_STARTS_AT
    : dayKeyLocal(new Date(vendorCreatedAt));
}

/** Which months a cash payment of `count` months settles: the earliest
 *  unpaid months first (oldest arrears first), continuing into future
 *  months as prepayment once every month through `currentMonth` is
 *  paid. `firstMonth` is the first month of the obligation (null = no
 *  obligation — settles the current month). */
// أي الشهور يسددها دفع نقدي بعدد شهور: الأقدم دينًا أولًا، ثم شهور مقدَّمة إن سُدد كل المستحق.
export function pickSettlementMonths(args: {
  firstMonth: string | null;
  paidMonths: ReadonlySet<string> | string[];
  count: number;
  currentMonth: string;
}): string[] {
  const paid = new Set(args.paidMonths);
  const out: string[] = [];
  let cur = args.firstMonth ?? args.currentMonth;
  let guard = 0;
  while (out.length < args.count && guard++ < 1200) {
    if (!paid.has(cur)) out.push(cur);
    cur = shiftMonthKey(cur, 1);
  }
  return out;
}

// ── النموذج المتدحرج (أحمد 2026-12-09) ──────────────────────────
// «لما أضغط تم الاستلام فالسيستم يفعّل له شهر من وقت الضغطة دي»:
// كل دفعة اشتراك مؤكدة = شهر كامل يبدأ لحظة التأكيد (أو لحظة انتهاء
// الشهر المدفوع الحالي إن كان لسه شغالًا — حتى لا تضيع أيام مدفوعة
// بدفع مبكر)، وينتهي بعد شهر تقويمي. الاستحقاق إذن عند انتهاء الشهر
// المفعّل، لا أول الشهر التقويمي؛ والتذكيرات قبله، والإيقاف بعد
// فترة السماح. عند التعارض، هذا النموذج هو الصح (قرار أحمد) —
// والقواعد التقويمية القديمة أعلاه تبقى للقيود التالية فقط:
//   - التاجر الذي لم يدفع أي اشتراك بعد (بلا paidUntil): يُطبَّق
//     عليه shouldSuspendVendorDaily التقويمي كما كان (استحقاق أول
//     شهر + سماح)، لأن لا شهر مفعّلًا بعدُ ليُقاس عليه.
//   - owedMonths/owedAmount في كشف المالك يبقيان حساب المتأخرات
//     التقويمية لدفاتر المالك (انظر buildSubscriptionSummary)؛
//     أما الإنفاذ (إيقاف/تذكير) فيستخدم paidUntil هنا.
// نهاية التغطية paidUntil هي تاريخ 'YYYY-MM-DD' — التاجر مغطى ما دام
// يوم اليوم < paidUntil (أي حتى نهاية اليوم السابق له).

/** بداية نافذة التفعيل لدفعة جديدة: لحظة الدفع، أو نهاية التغطية
 *  الحالية إن كانت أبعد (الدفع المبكر يمدّد، لا يلغي أيامًا مدفوعة). */
// بداية نافذة شهر جديد: الآن أو نهاية التغطية الحالية (أيهما أبعد).
export function rollingWindowStart(
  existingPaidUntil: string | null,
  now: Date,
): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  if (!existingPaidUntil) return today;
  return existingPaidUntil > today ? existingPaidUntil : today;
}

/** نهاية نافذة تبدأ في `startDay`: نفس اليوم بعد شهر تقويمي. */
// نهاية شهر مفعّل يبدأ في هذا اليوم.
export function rollingWindowEnd(startDay: string): string {
  return addCalendarMonth(startDay, 1);
}

/** R35-rolling — قاعدة الإيقاف للنموذج المتدحرج: يُوقف التاجر فقط
 *  حين انتهى شهره المفعّل (paidUntil) وانقضت فترة السماح بعده
 *  (اليوم > paidUntil + graceDays)، بلا دفع خلال آخر 7 أيام، وبمبلغ
 *  مستحق > 0. بلا paidUntil (لم يدفع أبدًا) ترجع false — وعلى المتصل
 *  أن يستخدم القاعدة التقويمية shouldSuspendVendorDaily. */
// هل يُوقف التاجر في النموذج المتدحرج؟ (انتهى شهره + انقضى السماح + بلا دفع حديث)
export function shouldSuspendVendorRolling(args: {
  paidUntil: string | null;
  today: string;
  graceActive: boolean;
  lastPaidDay: string | null;
  graceDays?: number;
  owedAmount?: number;
}): boolean {
  if (!args.paidUntil) return false;
  if (args.graceActive) return false;
  if (args.owedAmount !== undefined && args.owedAmount <= 0) return false;
  if (paidWithinDays(args.lastPaidDay, args.today, 7)) return false;
  const end = new Date(args.paidUntil + 'T00:00:00');
  end.setDate(
    end.getDate() + (args.graceDays ?? DEFAULT_SUBSCRIPTION_GRACE_DAYS),
  );
  const p = (n: number) => String(n).padStart(2, '0');
  const graceEnd = `${end.getFullYear()}-${p(end.getMonth() + 1)}-${p(end.getDate())}`;
  return args.today > graceEnd;
}

/** R4-D423 — فترة كشف العمولة المستحقة للتعويض (catch-up): الفترة
 *  السابقة للشهر الحالي، ما دامت لم تُسوَّ بعد (آخر فترة مسوّاة
 *  أقدم منها). قبل كده التسوية كانت تعمل يوم 1 بس، فلو العملية
 *  وقفت طول يوم 1 تأخر الكشف شهرًا كاملًا واتوسم مبلغ شهرين بفترة
 *  واحدة. دلوقتي أي تشغيل يومي بعد فوات يوم 1 يسوّي الفترة
 *  السابقة نفسها — والفحص الفريد (vendorId, period) + علامة آخر
 *  فترة مسوّاة يمنعان التكرار ووسم فترة خاطئ.
 *  null = مفيش شغل تلقائي: يا الفترة السابقة مسوّاة خلاص، يا
 *  مفيش علامة أصلًا (أول نشر قبل العلامة — الخدمة بتهيّئ العلامة
 *  = الفترة السابقة وبتتخطى التعويض المرة دي، لأن المستحق
 *  التراكمي وقتها قد يشمل كسب الشهر الحالي غير المستحق بعد،
 *  وكشفه موسومًا بالفترة السابقة يبدأ ساعة تذكير/تصعيد قبل
 *  الاستحقاق. تعويض شهر النشر يفضل متاحًا بزر المالك اليدوي
 *  بفترة صريحة). */
export function commissionSettlementDuePeriod(
  today: string,
  lastSettledPeriod: string | null | undefined,
): string | null {
  if (!lastSettledPeriod) return null;
  const prev = shiftMonthKey(today.slice(0, 7), -1);
  if (lastSettledPeriod >= prev) return null;
  return prev;
}

/** Money-adversarial 2026-12-21 — a cancelled subscription stops
 *  accruing. cancelVendorSubscription sets status='cancelled' and
 *  endsAt=today, but the arrears math kept pricing every month up
 *  to the current month forever (and paying a cancelled sub is
 *  refused, so the debt could never be settled). Months after a
 *  cancelled row's endsAt month owe 0 unless a later subscription
 *  row starts on/before that month; historical months up to and
 *  including the cancellation month keep their due. */
export interface SubscriptionSpan {
  startsAt?: string | Date | null;
  endsAt?: string | Date | null;
  status?: string | null;
}
const spanMonth = (v: string | Date | null | undefined): string | null => {
  if (!v) return null;
  const d = v instanceof Date ? dayKeyLocal(v) : String(v).slice(0, 10);
  return /^\d{4}-\d{2}/.test(d) ? d.slice(0, 7) : null;
};
/** Subs-wallet adv5 P1-6 — legacy paidUntil fallback, capped by
 *  the money: ledger rows without periodEnd used to fall back to
 *  the subscription row's endsAt, so ANY free endsAt extension
 *  (plan reassign, reactivation, recreate-after-cancel) invented
 *  paid coverage. The fallback is now the earlier of endsAt and
 *  the first day after the latest paid month — coverage can
 *  never extend past a month somebody actually paid for. */
export function legacyPaidUntil(
  paidMonths: string[],
  endsAt: string | null | undefined,
): string | null {
  if (!paidMonths.length) return null;
  const latest = [...paidMonths].sort()[paidMonths.length - 1];
  if (!/^\d{4}-\d{2}$/.test(latest)) return endsAt ?? null;
  const afterPaidMonth = `${shiftMonthKey(latest, 1)}-01`;
  const end = endsAt ? String(endsAt).slice(0, 10) : null;
  return end && end < afterPaidMonth ? end : afterPaidMonth;
}

/** Subs-wallet adv5 P2-14 — granting trial days during a running
 *  trial EXTENDS it (from the current end), never shortens it:
 *  a 1-day grant inside a 30-day trial used to end it tomorrow. */
export function trialEndAfterGrant(
  today: string,
  currentTrialEndsAt: string | null | undefined,
  days: number,
): string {
  const cur = currentTrialEndsAt
    ? String(currentTrialEndsAt).slice(0, 10)
    : null;
  const base = cur && cur >= today ? cur : null;
  const start = new Date((base ?? today) + 'T12:00:00Z');
  start.setUTCDate(start.getUTCDate() + (base ? days : days - 1));
  return start.toISOString().slice(0, 10);
}

export function subscriptionMonthAccrues(
  subs: SubscriptionSpan[],
  month: string,
): boolean {
  for (const s of subs) {
    if (s.status !== 'cancelled') continue;
    const endMonth = spanMonth(s.endsAt);
    if (!endMonth || month <= endMonth) continue;
    const restarted = subs.some((x) => {
      if (x === s) return false;
      const startMonth = spanMonth(x.startsAt);
      return !!startMonth && startMonth > endMonth && startMonth <= month;
    });
    if (!restarted) return false;
  }
  return true;
}
