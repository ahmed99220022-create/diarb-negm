// تدفق اعتماد/تفعيل التاجر الجديد (أحمد 2026-12-10) — دوال نقية
// بلا imports عشان اختبارات الوحدة تغطيها (نفس قاعدة
// subscription-math.ts). الخدمة (people.module) هي اللي بتنفذ
// الانتقالات والإشعارات؛ هنا القرار بس.
//
// المصفوفة عند الاعتماد باختيار «موافق ونطبق عليه الشروط»:
//   اشتراك 0 + عمولة 0  -> active فورًا + رسالة «تم الموافقة»
//   اشتراك 0 + عمولة >0 -> pending_agreement (موافقة التاجر تفعّل)
//   اشتراك >0 (أي عمولة) -> pending_agreement ثم pending_payment
//                            (موافقة -> دفع -> «تم الاستلام» يفعّل)
// وباختيار «فترة تجربة»: trial بصلاحيات كاملة، وبانتهائها نفس
// التدفق، وبلا موافقة/دفع النشاط يقف مؤقتًا (paused_terms).

/** Scalar/date text: strings pass, Dates ISO-stringify, other
 *  objects never become '[object Object]' (quality batch 12). */
function scalarDateText(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return typeof v === 'string' ||
    typeof v === 'number' ||
    typeof v === 'boolean' ||
    typeof v === 'bigint'
    ? String(v)
    : '';
}

export type ActivationState =
  'active' | 'pending_agreement' | 'pending_payment' | 'trial' | 'paused_terms';

export interface PendingTerms {
  kind: 'initial' | 'trial' | 'fee_change';
  amountMonthly: number;
  commissionPercent: number;
  revenueModel: string;
  effectiveDate: string | null;
  agreedAt: string | null;
  paidConfirmedAt: string | null;
  pausedNotifiedAt?: string | null;
  // R4-D420: تغيير رسوم إلى 0/0 أُشعر إعلاميًا عند إنشائه —
  // التطبيق عند تاريخ السريان صامت (إشعار واحد إجمالًا).
  // غيابه على شروط صفر قديمة (قبل الإصلاح) يعني إن الإشعار
  // الإعلامي لسه ما اتبعتش، فيتبعت عند التطبيق.
  zeroFeeNotifiedAt?: string | null;
  // P1-5: يوم إنشاء الشروط المعلّقة — بداية الاشتراك تتصفّر
  // ليوم اكتمال التفعيل الأول لو مفيش دفعات قبل اليوم ده.
  since?: string | null;
}

export function normalizePendingTerms(raw: unknown): PendingTerms | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  return {
    kind: r.kind === 'trial' || r.kind === 'fee_change' ? r.kind : 'initial',
    amountMonthly: Number(r.amountMonthly ?? 0) || 0,
    commissionPercent: Number(r.commissionPercent ?? 0) || 0,
    revenueModel: scalarDateText(r.revenueModel) || 'subscription',
    effectiveDate: r.effectiveDate
      ? scalarDateText(r.effectiveDate).slice(0, 10)
      : null,
    agreedAt: r.agreedAt ? scalarDateText(r.agreedAt) || null : null,
    paidConfirmedAt: r.paidConfirmedAt
      ? scalarDateText(r.paidConfirmedAt) || null
      : null,
    pausedNotifiedAt: r.pausedNotifiedAt
      ? scalarDateText(r.pausedNotifiedAt) || null
      : null,
    zeroFeeNotifiedAt: r.zeroFeeNotifiedAt
      ? scalarDateText(r.zeroFeeNotifiedAt) || null
      : null,
    since: r.since ? scalarDateText(r.since).slice(0, 10) : null,
  };
}

/** الشروط صفر/صفر؟ (مفيش موافقة ولا دفع — تفعيل فوري، وصمت الصفر:
 *  مفيش إشعار دفع أبدًا). */
export function termsAreZero(t: {
  amountMonthly: number;
  commissionPercent: number;
}): boolean {
  return !(Number(t.amountMonthly) > 0) && !(Number(t.commissionPercent) > 0);
}

/** حالة البداية عند الاعتماد بلا تجربة. */
export function initialActivationState(t: {
  amountMonthly: number;
  commissionPercent: number;
}): ActivationState {
  return termsAreZero(t) ? 'active' : 'pending_agreement';
}

/** هل صلاحيات التاجر شغالة دلوقتي؟ التجربة شغالة لحد يوم نهايتها
 *  شامل؛ وبعدها تقف لحد ما يكمل التدفق. */
export function activationPowersOn(
  state: string | null | undefined,
  trialEndsAt: string | null | undefined,
  today: string,
  vendorStatus?: string | null,
  pendingTerms?: PendingTerms | null,
): boolean {
  // R3-D133: حالة النشاط نفسها جزء من الحقيقة — الموقوف (تعليق
  // يوم 8 أو يدوي) والمرفوض صلاحياتهما مقفولة مهما كانت حالة
  // التفعيل، فالسطح ما يقولش powersOn=true لموقوف. «pending»
  // (لسه بانتظار اعتماد المالك) يحتفظ بعقده القائم: صاحب النشاط
  // يجهّز كتالوجه قبل الاعتماد (Python R21 D1/R22/R24) والمنتجات
  // لا تظهر للجمهور قبل الاعتماد. الغياب = سلوك قديم (حالة
  // التفعيل بس) لمواقع لا تحمل صف التاجر.
  if (vendorStatus === 'suspended' || vendorStatus === 'rejected') return false;
  const s = state ?? 'active';
  // R4-D424 — رسوم جديدة جه تاريخ تنفيذها ولسه ما اكتملتش
  // (موافقة/دفع): الصلاحيات والظهور العام يقفوا من منتصف ليل
  // تاريخ التنفيذ نفسه، زي التجربة المنتهية بالضبط — قبل كده
  // «active» كانت بترجع true دايمًا فالنشاط يفضل ظاهر للجمهور
  // لحد سويب المهمة اليومية (حتى ~24 ساعة). القرار نفسه قرار
  // الانتقال الكسول (dueActivationTransition) فمفيش تعريفين:
  // المكتمل (وافق ودفع) يفضل شغال لحد ما الانتقال يطبّق الرسوم،
  // والمستقبلي لسه ما جاش تاريخه يفضل شغال بالقديم. من غير
  // pendingTerms (مواقع قديمة لا تحملها) السلوك كما كان.
  if (
    (s === 'active' || s === 'trial') &&
    pendingTerms &&
    dueActivationTransition({ state: s, trialEndsAt, pendingTerms, today }) ===
      'fee_change_pause'
  ) {
    return false;
  }
  if (s === 'active') return true;
  // إصلاح اشتراكات إضافية P2-9: تجربة بلا تاريخ نهاية (صف تالف/
  // قديم) مش تجربة أبدية — الصلاحيات مقفولة لحد ما المالك يمنح
  // تجربة بتاريخ أو يفعّل، والانتقال الكسول تحت بيحوّلها لوقف.
  if (s === 'trial')
    return !!trialEndsAt && today <= String(trialEndsAt).slice(0, 10);
  return false;
}

/** انتقال مستحق عند فحص اليوم (كسول في البوابة + المهمة اليومية):
 *  - تجربة خلصت: صفر/صفر -> active؛ غير كده -> paused_terms
 *    (إشعار انتهاء بالتفاصيل، والتدفق يكمل من هناك).
 *  - رسوم جديدة تاريخ تنفيذها وصل ولسه ما اكتملتش (موافقة/دفع)
 *    والتاجر كان شغال -> paused_terms.
 *  - رسوم جديدة اكتملت وتاريخها وصل -> 'apply_fee_change'.
 *  - R4-D420: رسوم جديدة نتيجتها 0/0 تاريخها وصل -> تطبيق
 *    مباشر بلا agreedAt وبلا وقف (مفيش التزام يُوافق عليه،
 *    نفس منطق الاعتماد 0/0 وانتهاء التجربة 0/0 السليمين).
 *  null = مفيش انتقال. */
export function dueActivationTransition(input: {
  state: string | null | undefined;
  trialEndsAt: string | null | undefined;
  pendingTerms: PendingTerms | null;
  today: string;
}):
  | 'trial_expired_active'
  | 'trial_expired_paused'
  | 'fee_change_pause'
  | 'apply_fee_change'
  | null {
  const { state, trialEndsAt, pendingTerms: p, today } = input;
  // P2-9: تجربة بلا تاريخ نهاية = منتهية (لا إعفاء أبدي بصف تالف).
  const trialRunning =
    state === 'trial' &&
    !!trialEndsAt &&
    today <= String(trialEndsAt).slice(0, 10);
  const feeChangeDue =
    p?.kind === 'fee_change' && !!p.effectiveDate && today >= p.effectiveDate;
  // رسوم مستحقة صفر/مكتملة تُطبَّق أولًا حتى لو التجربة انتهت —
  // trial_expired_active كان هيصفّر المعلّقة ويضيّع التطبيق.
  if (feeChangeDue && p) {
    if (termsAreZero(p)) return 'apply_fee_change';
    const completed =
      !!p.agreedAt && (p.amountMonthly <= 0 || !!p.paidConfirmedAt);
    if (completed) return 'apply_fee_change';
  }
  if (state === 'trial' && !trialRunning) {
    if (!p || termsAreZero(p)) return 'trial_expired_active';
    // وافق ودفع أثناء التجربة خلاص -> يتفعّل، ما يقفش.
    if (p.agreedAt && (p.amountMonthly <= 0 || p.paidConfirmedAt))
      return 'trial_expired_active';
    return 'trial_expired_paused';
  }
  if (feeChangeDue) {
    // P2-1: رسوم حلّ تاريخها أثناء تجربة سارية لا توقف التجربة
    // في منتصفها (وعد «صلاحيات كاملة» طول التجربة) — الوقف عند
    // انتهاء التجربة نفسها لو لسه ما اكتملتش.
    if (trialRunning) return null;
    if (state === 'active' || state === 'trial') return 'fee_change_pause';
  }
  return null;
}

/** بعد ضغطة «موافق»: اشتراك > 0 لسه محتاج دفع وتأكيد مالك،
 *  غير كده التفعيل/التطبيق يتم (رسوم مستقبلية تتطبق في تاريخها
 *  ويفضل شغال بالقديم لحدها). */
export function stateAfterAgreement(input: {
  pendingTerms: PendingTerms;
  today: string;
}): ActivationState {
  const p = input.pendingTerms;
  if (p.amountMonthly > 0 && !p.paidConfirmedAt) {
    // رسوم جديدة لسه تاريخها مجاش: يفضل شغال بالرسوم القديمة
    // لحد ما يدفع أو التاريخ ييجي (الوقف عند التاريخ بس).
    if (
      p.kind === 'fee_change' &&
      p.effectiveDate &&
      input.today < p.effectiveDate
    )
      return 'active';
    return 'pending_payment';
  }
  return 'active';
}

/** R1-D304 — تاريخ تنفيذ رسوم جديدة: لازم يكون تاريخًا حقيقيًا
 *  النهاردة أو بعده (بتوقيت القاهرة — today من dayStr). الماضي
 *  مرفوض عربيًا قبل أي تغيير: كان بيعدي فيوقف النشاط فورًا
 *  ويستبدل الشروط المعلقة القائمة. null = صالح. */
export function feeEffectiveDateError(
  effectiveDate: string,
  today: string,
): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) {
    return 'تاريخ تنفيذ الرسوم الجديدة إجباري (YYYY-MM-DD)';
  }
  const [y, m, d] = effectiveDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return 'تاريخ تنفيذ الرسوم الجديدة مش تاريخ حقيقي — اختر تاريخًا صحيحًا';
  }
  if (effectiveDate < today) {
    return 'تاريخ تنفيذ الرسوم الجديدة ما ينفعش يكون في الماضي — اختر تاريخ النهاردة أو بعده';
  }
  return null;
}

/** نص تفاصيل الشروط بالعربي للإشعارات والواجهة — الصفر ما
 *  يتقالش كدفع مستحق (صمت الصفر). */
export function termsDetailsAr(t: {
  amountMonthly: number;
  commissionPercent: number;
}): string {
  const bits: string[] = [];
  if (Number(t.amountMonthly) > 0)
    bits.push(`اشتراك شهري ${Number(t.amountMonthly)} جنيه`);
  if (Number(t.commissionPercent) > 0)
    bits.push(
      `عمولة ${Number(t.commissionPercent)}٪ من المبيعات أونلاين تُدفع نهاية كل شهر`,
    );
  return bits.length ? bits.join(' + ') : 'من غير اشتراك ولا عمولة';
}

/** R3-D202 — دمج تغيير الرسوم: المكوّن غير المرسل يفضل كما هو
 *  (الأساس = الشروط المعلّقة إن وجدت وإلا الحالية الفعالة)،
 *  والتصفير المقصود يكون بإرسال 0 صراحة. النموذج الجديد يصفّر
 *  المكوّن غير المستحق فيه (اشتراك فقط = عمولة 0 والعكس) كما قبل.
 *  القيم المرسلة الفاسدة (NaN/نص) تمر كما هي للتحقق عند المستدعي
 *  فترفض عربيًا ولا تتحول صامتًا لصفر. */
/** R4-D501 — تغيير رسوم بلا تغيير فعلي مرفوض عربيًا بلا أي أثر:
 *  لا مكوّن مرسل (الحقلان فاضيين في الواجهة فيُرسل التاريخ فقط)،
 *  أو القيم بعد الدمج مطابقة للأساس (الشروط المعلّقة القائمة إن
 *  وجدت وإلا الفعالة) ونموذج الإيراد كما هو. قبل كده كان الخادم
 *  يخلق pendingTerms بنفس القيم وينبّه التاجر بالموافقة/الدفع
 *  وإلا الوقف عند التاريخ رغم إن المالك ما غيّرش حاجة، وكان
 *  يعيد تصفير agreedAt لشروط معلقة وافق عليها التاجر خلاص.
 *  تغيير النموذج وحده تغيير حقيقي لو غيّر القيم المستحقة فعلًا
 *  (تصفير غير المستحق)؛ لو القيم صفر/صفر في النموذجين فهو
 *  لا-تغيير برضه. الأساس يُطبَّع بنموذجه الحالي قبل المقارنة
 *  (ملخص الاشتراك قد يحمل مبلغ باقة لنموذج عمولة-فقط لا يستحق).
 *  null = تغيير حقيقي يمر كما كان (مكوّن واحد، 0 صريح يصفّر
 *  مكوّنًا غير صفري، تاريخ سريان). */
export function feeChangeNoopError(input: {
  base: { amountMonthly: number; commissionPercent: number };
  baseSubscriptionAccrues: boolean;
  baseCommissionAccrues: boolean;
  merged: { amountMonthly: number; commissionPercent: number };
  // R4-D501 (ملاحظة مراجعة): ما أرسله المالك صراحةً. معلّقة قائمة
  // بنموذج مختلف عن الفعّال + تاريخ فقط (بلا revenueModel) كان
  // المدمج يُحسب بنموذج الفعّال فيختلف عن المعلّقة فيمر ويستبدلها
  // ويصفّر agreedAt ويُشعر التاجر رغم إن المالك ما كتبش أي قيمة —
  // نفس عيب D501. بلا مكوّن صريح وبلا نموذج صريح = لا تغيير مهما
  // اختلف المدمج؛ وقيم صريحة مطابقة للمعلّقة نفسها لا تغيير برضه.
  // مكوّن مختلف فعلًا أو نموذج صريح يمر كما كان.
  explicit?: {
    amountMonthly?: unknown;
    commissionPercent?: unknown;
    revenueModelSent?: boolean;
  };
}): string | null {
  const baseAmount = input.baseSubscriptionAccrues
    ? Number(input.base.amountMonthly ?? 0)
    : 0;
  const baseCommission = input.baseCommissionAccrues
    ? Number(input.base.commissionPercent ?? 0)
    : 0;
  const same = (a: number, b: number) => Math.abs(a - b) <= 1e-9;
  const sameValues =
    same(Number(input.merged.amountMonthly), baseAmount) &&
    same(Number(input.merged.commissionPercent), baseCommission);
  // القيم المستحقة هي هي — سواء النموذج كما هو أو مختلفًا بقيم
  // صفر/صفر: لا شروط جديدة ولا إشعار ولا وقف على لا شيء. تغيير
  // النموذج وحده له مساره المنفصل؛ هنا لازم قيمة تتغير فعلًا.
  const noopMsg =
    'مفيش تغيير في الرسوم — اكتب قيمة جديدة واحدة على الأقل (اشتراك أو عمولة) مختلفة عن الحالية، أو سيب الرسوم كما هي';
  if (sameValues) return noopMsg;
  if (input.explicit && !input.explicit.revenueModelSent) {
    const sent = (raw: unknown): number | null => {
      if (raw === undefined || raw === null) return null;
      if (typeof raw === 'string' && raw.trim() === '') return null;
      if (typeof raw !== 'number' && typeof raw !== 'string') return NaN;
      return Number(raw);
    };
    const sentAmount = sent(input.explicit.amountMonthly);
    const sentCommission = sent(input.explicit.commissionPercent);
    if (sentAmount === null && sentCommission === null) return noopMsg;
    const amountSame =
      sentAmount === null ||
      (Number.isFinite(sentAmount) && same(sentAmount, baseAmount));
    const commissionSame =
      sentCommission === null ||
      (Number.isFinite(sentCommission) && same(sentCommission, baseCommission));
    if (amountSame && commissionSame) return noopMsg;
  }
  return null;
}

export function mergeFeeChangeTerms(input: {
  base: { amountMonthly: number; commissionPercent: number };
  dto: {
    amountMonthly?: number | string | null;
    commissionPercent?: number | string | null;
  };
  subscriptionAccrues: boolean;
  commissionAccrues: boolean;
}): { amountMonthly: number; commissionPercent: number } {
  // R4-D501 (تأكيد فريق المال): "" كالغياب تمامًا — Number('')
  // صفر، فكان الحقلان "" يصفّران الرسوم صامتًا في pendingTerms
  // 0/0. الأنواع الفاسدة (boolean/array/object) تمر NaN فيرفضها
  // المستدعي عربيًا ولا تتحول أرقامًا صامتة (Number(true)=1).
  const component = (raw: unknown, baseValue: number): number => {
    if (raw === undefined || raw === null) return Number(baseValue ?? 0);
    if (typeof raw === 'string' && raw.trim() === '')
      return Number(baseValue ?? 0);
    if (typeof raw !== 'number' && typeof raw !== 'string') return NaN;
    return Number(raw);
  };
  const amountMonthly = !input.subscriptionAccrues
    ? 0
    : component(input.dto.amountMonthly, input.base.amountMonthly);
  const commissionPercent = !input.commissionAccrues
    ? 0
    : component(input.dto.commissionPercent, input.base.commissionPercent);
  return { amountMonthly, commissionPercent };
}
