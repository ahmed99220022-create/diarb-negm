// حسابات شروط التاجر التاريخية — دوال نقية بلا قاعدة بيانات ولا Nest
// (نفس نمط delivery-company-math.ts لشركة التوصيل).
//
// ليه السجل ده؟ تغيير الرسوم/تبديل نموذج الإيراد كان بيسري بأثر
// رجعي: applyPendingTerms بيبدّل خطة الاشتراك فكل الشهور غير
// المدفوعة تتسعّر بالسعر الجديد، وبوابة النموذج الحالية في ملخص
// الاشتراك كانت بتصفّر عمولة/اشتراك الماضي كله عند التبديل، وفترة
// التجربة كانت بتتحسب شهر اشتراك مستحق ويتوقف النشاط أثناءها.
// الحل: كل تغيير شروط بيقفل صف السجل المفتوح ويفتح صفًا جديدًا
// (validFrom/validTo) — الشهر/الطلب يُسعَّر من الصف الساري وقتها،
// وفترة التجربة صف kind='trial' بمبلغ/عمولة صفر فلا تستحق شيئًا.
import { monthBoundsOf } from '../calendar';
import { subscriptionAccrues, commissionAccrues } from '../commission';
import { round2, sumMoney, subMoney, compareMoney } from '../money';

export type VendorTermsKind = 'terms' | 'trial';

export type VendorTermsRow = {
  revenueModel: string | null;
  amountMonthly: number;
  commissionPercent: number;
  kind?: string | null;
  validFrom: Date | string;
  validTo?: Date | string | null;
};

export type VendorTermsFallback = {
  revenueModel: string | null;
  amountMonthly: number;
  commissionPercent: number;
};

function ts(d: Date | string | null | undefined): number {
  if (!d) return NaN;
  return new Date(d).getTime();
}

/** صف الشروط الساري في شهر تقويمي — نفس قاعدة التداخل في
 *  priceAtMonth/rateRowCoveringMonth: الصف الذي يغطي الشهر
 *  (validFrom <= آخر يوم والـ validTo فارغ أو بعد أول يوم)،
 *  والأحدث validFrom يفوز (شهر التغيير بالسعر الجديد، والشهور
 *  قبله مجمّدة بسعرها). شهر قبل أول سجل → أقدم صف (الشروط
 *  الأصلية المزروعة عند أول تغيير). شهر بعد نهاية آخر صف بلا
 *  صف مفتوح (تجربة خلصت ولسه مفيش صف بعدها) → null، والمتصل
 *  يستخدم الشروط الحالية — التجربة ما تفضلش صفر للأبد. */
export function vendorTermsRowCoveringMonth(
  history: VendorTermsRow[],
  yyyyMm: string,
): VendorTermsRow | null {
  if (!history.length) return null;
  const { first, last } = monthBoundsOf(yyyyMm);
  const firstTs = new Date(first + 'T00:00:00').getTime();
  const lastTs = new Date(last + 'T23:59:59').getTime();
  let best: VendorTermsRow | null = null;
  let earliest: VendorTermsRow | null = null;
  let lastEnded: VendorTermsRow | null = null;
  for (const h of history) {
    const fromTs = ts(h.validFrom);
    if (isNaN(fromTs)) continue;
    if (!earliest || fromTs < ts(earliest.validFrom)) earliest = h;
    const toTs = h.validTo ? ts(h.validTo) : Infinity;
    if (fromTs <= lastTs && toTs > firstTs) {
      if (!best || fromTs >= ts(best.validFrom)) best = h;
    }
    if (toTs <= firstTs && (!lastEnded || toTs > ts(lastEnded.validTo)))
      lastEnded = h;
  }
  if (best) return best;
  if (lastEnded) return null; // بعد آخر صف منتهٍ — الشروط الحالية تحكم
  return earliest;
}

/** صف الشروط الساري في لحظة (عمولة طلب/حجز بلا لقطة): الصف الذي
 *  validFrom <= اللحظة < validTo، والأحدث يفوز. لحظة قبل أول سجل
 *  → أقدم صف؛ لحظة بعد نهاية آخر صف بلا مفتوح → null (الحالية). */
export function vendorTermsRowAtDate(
  history: VendorTermsRow[],
  at: Date | string,
): VendorTermsRow | null {
  if (!history.length) return null;
  const atTs = ts(at);
  if (isNaN(atTs)) return null;
  let best: VendorTermsRow | null = null;
  let earliest: VendorTermsRow | null = null;
  let endedBefore = false;
  for (const h of history) {
    const fromTs = ts(h.validFrom);
    if (isNaN(fromTs)) continue;
    if (!earliest || fromTs < ts(earliest.validFrom)) earliest = h;
    const toTs = h.validTo ? ts(h.validTo) : Infinity;
    if (fromTs <= atTs && toTs > atTs) {
      if (!best || fromTs >= ts(best.validFrom)) best = h;
    }
    if (toTs <= atTs) endedBefore = true;
  }
  if (best) return best;
  if (endedBefore) return null;
  return earliest;
}

/** هل اللحظة دي داخل فترة تجربة مسجلة؟ (طلبات التجربة بلا رسوم
 *  حتى لو لقطتها القديمة قالت تستحق — اللقطة اتكتبت قبل ما
 *  التجربة تتصفّر في المنشأ.) */
export function vendorInTrialAt(
  history: VendorTermsRow[],
  at: Date | string,
): boolean {
  const row = vendorTermsRowAtDate(history, at);
  return row?.kind === 'trial';
}

/** مبلغ الاشتراك المستحق عن شهر: من صف الشروط الساري فيه —
 *  صفر إن كان الشهر تجربة أو نموذج الصف عمولة-فقط. بلا صف
 *  يغطي الشهر (مفيش سجل، أو شهر بعد تجربة منتهية) → الشروط
 *  الحالية، لكن بسعر الخطة التاريخي الذي يمرره المتصل في
 *  fallback.amountMonthly (priceAtMonth) حتى لا يُعاد تسعير
 *  شهر قديم بسعر خطة اتعدّل بعدها. */
export function vendorSubscriptionDueForMonth(
  history: VendorTermsRow[],
  fallback: VendorTermsFallback,
  yyyyMm: string,
): number {
  const row = vendorTermsRowCoveringMonth(history, yyyyMm);
  if (!row) {
    return subscriptionAccrues(fallback.revenueModel)
      ? round2(Number(fallback.amountMonthly) || 0)
      : 0;
  }
  // إصلاح اشتراكات إضافية P1-2: صفر التجربة على أيامها بس،
  // بتناسب يومي — تجربة يومين تعبر حد شهر كانت تُصفّر شهرين
  // تقويميين كاملين (بما فيه متأخرات قبل المنح وبعد الانتهاء).
  // أي شهر يتداخل مع صف تجربة يُسعَّر يومًا بيوم: يوم التجربة
  // صفر، ويوم الشروط بسعر صفه، ويوم بلا صف (بعد انتهاء التجربة
  // وقبل صف لاحق) بالشروط الحالية، ويوم قبل أول صف في السجل
  // صفر (لسه مفيش التزام — اعتماد/تجربة بدأت في نص الشهر).
  // شهر بلا تجربة يفضل بالمبلغ الشهري الكامل كما كان (تغيير
  // الرسوم في نص الشهر بسعره الجديد للشهر كله — عقد قائم).
  const { first, last } = monthBoundsOf(yyyyMm);
  const firstTs = new Date(first + 'T00:00:00').getTime();
  const lastTs = new Date(last + 'T23:59:59').getTime();
  const trialOverlaps = history.some((h) => {
    if (h.kind !== 'trial') return false;
    const fromTs = ts(h.validFrom);
    const toTs = h.validTo ? ts(h.validTo) : Infinity;
    return !isNaN(fromTs) && fromTs <= lastTs && toTs > firstTs;
  });
  if (!trialOverlaps) {
    return subscriptionAccrues(row.revenueModel)
      ? round2(Number(row.amountMonthly) || 0)
      : 0;
  }
  const daysInMonth = Number(last.slice(8, 10));
  const earliestFrom = Math.min(
    ...history.map((h) => ts(h.validFrom)).filter((t) => !isNaN(t)),
  );
  let total = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const day = `${yyyyMm}-${String(d).padStart(2, '0')}T12:00:00`;
    const dayTs = new Date(day).getTime();
    if (dayTs < earliestFrom) continue; // قبل أول التزام
    const dayRow = vendorTermsRowAtDate(history, day);
    if (!dayRow) {
      // بعد آخر صف منتهٍ (تجربة خلصت) — الشروط الحالية تحكم.
      if (subscriptionAccrues(fallback.revenueModel))
        total += (Number(fallback.amountMonthly) || 0) / daysInMonth;
      continue;
    }
    if (dayRow.kind === 'trial') continue;
    if (subscriptionAccrues(dayRow.revenueModel))
      total += (Number(dayRow.amountMonthly) || 0) / daysInMonth;
  }
  return round2(total);
}

/** شروط عمولة معاملة بلا لقطة في لحظتها: من صف السجل الساري —
 *  التجربة/الاشتراك-فقط لا تستحق، والنسبة نسبة الصف لا الحالية
 *  (تبديل النموذج/النسبة لا يرجع على طلبات قبلها). بلا صف يغطي
 *  اللحظة → الشروط الحالية (نسبة فعالة محسوبة عند المتصل شاملة
 *  الافتراضي العام). */
/** شروط عمولة معاملة واحدة — القاعدة الموحدة لكل الأسطح (مستحقات/
 *  تقارير finance/admin/تفصيلة العمولة): بوابة القسم أولًا، ثم فترة
 *  التجربة المسجلة تصفّر حتى لو اللقطة القديمة قالت تستحق، ثم
 *  اللقطة الكاملة تغلب، واللقطة الجزئية (نسبة بلا علم) تأخذ
 *  الاستحقاق من شروط وقت المعاملة، وبلا لقطة شروط السجل وقتها
 *  لا الحالية. إصلاح مال متوسط 2026-12-21 (بند 7/8): كانت تقارير
 *  finance/admin وتفصيلة العمولة تقرأ الحالية/المخزنة فقط فتخالف
 *  المستحقات في التجربة والتبديلات التاريخية. */
export function transactionCommissionTerms(args: {
  eligible: boolean;
  snapshotRate?: number | string | null;
  snapshotAccrues?: boolean | null;
  history: VendorTermsRow[];
  fallbackModel: string | null;
  fallbackPercent: number;
  at?: Date | string | null;
}): { rate: number; accrues: boolean } {
  if (!args.eligible) return { rate: 0, accrues: false };
  const at = args.at ?? null;
  if (at && vendorInTrialAt(args.history, at))
    return { rate: 0, accrues: false };
  if (args.snapshotAccrues != null) {
    return {
      rate: Number(args.snapshotRate ?? 0),
      accrues: !!args.snapshotAccrues,
    };
  }
  if (args.snapshotRate != null) {
    const accrues = at
      ? vendorCommissionTermsAt(
          args.history,
          {
            revenueModel: args.fallbackModel,
            effectivePercent: args.fallbackPercent,
          },
          at,
        ).accrues
      : commissionAccrues(args.fallbackModel);
    return { rate: Number(args.snapshotRate), accrues };
  }
  if (!at) {
    const accrues = commissionAccrues(args.fallbackModel);
    return { rate: accrues ? args.fallbackPercent : 0, accrues };
  }
  const t = vendorCommissionTermsAt(
    args.history,
    {
      revenueModel: args.fallbackModel,
      effectivePercent: args.fallbackPercent,
    },
    at,
  );
  return { rate: t.percent, accrues: t.accrues };
}

export function vendorCommissionTermsAt(
  history: VendorTermsRow[],
  fallback: { revenueModel: string | null; effectivePercent: number },
  at: Date | string,
): { accrues: boolean; percent: number } {
  const row = vendorTermsRowAtDate(history, at);
  if (!row) {
    const accrues = commissionAccrues(fallback.revenueModel);
    return {
      accrues,
      percent: accrues ? Number(fallback.effectivePercent) || 0 : 0,
    };
  }
  if (row.kind === 'trial' || !commissionAccrues(row.revenueModel)) {
    return { accrues: false, percent: 0 };
  }
  return { accrues: true, percent: Number(row.commissionPercent) || 0 };
}

/** شهور الاشتراك المستحقة فعلًا من قائمة غير المدفوعة: كل شهر
 *  بمبلغه المجمّد، والشهور صفرية الاستحقاق (تجربة/عمولة-فقط/0)
 *  برّه — فلا تُحسب متأخرات ولا توقّف النشاط. */
export function owedSubscriptionMonths(
  unpaid: string[],
  dueForMonth: (yyyyMm: string) => number,
): { month: string; amount: number }[] {
  const out: { month: string; amount: number }[] = [];
  for (const mm of unpaid) {
    const amount = round2(dueForMonth(mm));
    if (amount > 0) out.push({ month: mm, amount });
  }
  return out;
}

// ── كشف العمولة الشهري ──────────────────────────────────────────

/** مبلغ كشف فترة بعينها: العمولة المتراكمة حتى نهاية الفترة
 *  (accruedThroughPeriod — طلبات/حجوزات شهرها <= الفترة، بعد
 *  خصم الاستردادات المعتمدة) ناقص كل ما دُفع من عمولة وناقص
 *  متبقي الكشوف المفتوحة الأقدم/المساوية. قبل كده الكشف كان
 *  بالمستحق التراكمي كله لحظة التشغيل — كسب الشهر الحالي
 *  (غير المستحق بعد) كان بيتلبس فترة الشهر المنتهي، خصوصًا
 *  عند تعويض فوات يوم 1 أو تشغيل يدوي متأخر. */
export function commissionStatementAmountForPeriod(args: {
  accruedThroughPeriod: number;
  commissionPaidTotal: number;
  openStatementRemaining: number;
}): number {
  // طرح exact بالقروش (ultimate-money) لا float ثم تقريب.
  return Math.max(
    0,
    subMoney(
      subMoney(args.accruedThroughPeriod || 0, args.commissionPaidTotal || 0),
      args.openStatementRemaining || 0,
    ),
  );
}

export type OpenStatementRow = {
  id: string;
  period: string;
  amount: number;
  paidAmount: number;
  status: string;
};

/** تسوية الكشوف المفتوحة على المستحق الحقيقي الحالي: استرداد
 *  معتمد بعد إنشاء الكشف بيقلّل العمولة المتراكمة، فمتبقي
 *  الكشف كان يفضل أكبر من المستحق — رصيد وهمي ما يقدرش
 *  التاجر يسدده أصلًا (سقف الدفع عند المستحق) ويفضل يطارد
 *  بالتذكيرات/التصعيد/التجميد. هنا المتبقي الكلي يُخفَّض
 *  لحد المستحق الحالي، من أحدث كشف أولًا (الاسترداد غالبًا
 *  على كسب حديث) حتى لا يتأثر استحقاق الشهور الأقدم.
 *  مبلغ الكشف لا ينزل تحت ما دُفع منه؛ واللي اتغطى بالكامل
 *  يبقى 'paid'. ترجع الصفوف المعدّلة بس. */
export function reconcileOpenStatements(
  open: OpenStatementRow[],
  owedTotal: number,
): { id: string; amount: number; paidAmount: number; status: string }[] {
  const rows = open
    .filter((s) => s.status === 'pending' || s.status === 'partial')
    .map((s) => ({
      id: s.id,
      period: s.period,
      amount: round2(Number(s.amount) || 0),
      paidAmount: round2(Number(s.paidAmount) || 0),
      status: s.status,
    }))
    .sort((a, b) => a.period.localeCompare(b.period));
  const remaining = sumMoney(
    rows.map((s) => Math.max(0, subMoney(s.amount, s.paidAmount))),
  );
  let excess = subMoney(remaining, Math.max(0, round2(Number(owedTotal) || 0)));
  if (compareMoney(excess, 0) <= 0) return [];
  const changed: {
    id: string;
    amount: number;
    paidAmount: number;
    status: string;
  }[] = [];
  for (let i = rows.length - 1; i >= 0 && compareMoney(excess, 0) > 0; i--) {
    const s = rows[i];
    const due = subMoney(s.amount, s.paidAmount);
    if (due <= 0) continue;
    const cut = Math.min(due, excess);
    s.amount = subMoney(s.amount, cut);
    excess = subMoney(excess, cut);
    s.status =
      compareMoney(s.amount, s.paidAmount) <= 0
        ? 'paid'
        : compareMoney(s.paidAmount, 0) > 0
          ? 'partial'
          : 'pending';
    changed.push({
      id: s.id,
      amount: s.amount,
      paidAmount: s.paidAmount,
      status: s.status,
    });
  }
  return changed;
}
