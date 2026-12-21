// Vendor onboarding readiness (ChatGPT plan, Ahmed-approved
// 2026-12-15): one ordered checklist —
//   account → business type → business info → configuration →
//   verification → first branch → services → operations →
//   invite employees → readiness → activate
// computed SERVER-side from the real rows, so the wizard, the
// vendor panel and the owner all read the same truth and the
// sequence can never be presented out of order.
//
// This is advisory sequencing ONLY. It never approves, activates
// or grants powers: owner approval + terms (vendor-activation.ts)
// stay exactly as settled, and `isLive` merely reflects the
// existing status/powers the caller computed. Pure, no imports.

export type OnboardingStepKey =
  | 'account'
  | 'business_type'
  | 'business_info'
  | 'configuration'
  | 'verification'
  | 'first_branch'
  | 'services'
  | 'operations'
  | 'invite_employees'
  | 'readiness'
  | 'activate';

export type OnboardingStepState = 'done' | 'missing' | 'optional' | 'blocked';

export interface OnboardingStep {
  key: OnboardingStepKey;
  labelAr: string;
  state: OnboardingStepState;
  required: boolean;
  hintAr: string;
}

export interface OnboardingSnapshot {
  /** Owner account exists and can sign in. */
  hasOwnerAccount: boolean;
  ownerPhoneVerified?: boolean;
  ownerEmailVerified?: boolean;
  /** Category/section chosen (one activity = one section; a vendor
   *  may run several activities, each readied on its own). */
  hasCategory: boolean;
  nameAr?: string | null;
  description?: string | null;
  imageUrl?: string | null;
  phone?: string | null;
  city?: string | null;
  area?: string | null;
  lat?: number | null;
  lng?: number | null;
  /** Explicitly enabled payment methods (names only, never values). */
  enabledPaymentMethods?: readonly string[] | null;
  /** Section takes no payment (e.g. free listings) — then the
   *  configuration step needs no payment method. */
  noPaymentSection?: boolean;
  paymentMode?: string | null;
  /** Verification badge/docs state, when a row exists. */
  verificationStatus?: string | null;
  verificationDocsPending?: number;
  /** Branches foundation: today the activity's own location IS the
   *  first branch; a future branches table passes its real count. */
  branchCount?: number;
  /** Products + bookable resources offered. */
  offeringCount: number;
  /** Section publishes no products (contact/booking-only shapes). */
  noProductSection?: boolean;
  workingDays?: readonly number[] | null;
  workingHours?: { from?: string; to?: string } | null;
  hoursText?: string | null;
  teamMemberCount?: number;
  pendingInvitationCount?: number;
  vendorStatus?: string | null;
  /** activationPowersOn() result from vendor-activation.ts. */
  powersOn?: boolean;
}

export interface OnboardingReadiness {
  steps: OnboardingStep[];
  /** First required step not done (the wizard's next screen), or
   *  'activate' when everything required is ready, or null live. */
  nextStepKey: OnboardingStepKey | null;
  requiredDone: number;
  requiredTotal: number;
  percentRequired: number;
  /** Arabic blockers for required-but-missing steps, in order. */
  blockersAr: string[];
  /** Required pre-approval steps done — safe to ask the owner. */
  canRequestApproval: boolean;
  /** Already approved with powers on (reflects, never grants). */
  isLive: boolean;
}

const nonEmpty = (v: unknown): boolean =>
  typeof v === 'string' ? v.trim().length > 0 : v != null;

export function computeOnboardingReadiness(
  s: OnboardingSnapshot,
): OnboardingReadiness {
  const hasLocation =
    nonEmpty(s.city) ||
    nonEmpty(s.area) ||
    (typeof s.lat === 'number' &&
      Number.isFinite(s.lat) &&
      Math.abs(s.lat) <= 90 &&
      typeof s.lng === 'number' &&
      Number.isFinite(s.lng) &&
      Math.abs(s.lng) <= 180);
  const branchCount = s.branchCount ?? (hasLocation ? 1 : 0);
  const methods = s.enabledPaymentMethods ?? [];
  const configured = s.noPaymentSection === true || methods.length > 0;
  const hasSchedule =
    (Array.isArray(s.workingDays) &&
      s.workingDays.some((d) => Number.isInteger(d) && d >= 0 && d <= 6)) ||
    (nonEmpty(s.workingHours?.from) && nonEmpty(s.workingHours?.to)) ||
    nonEmpty(s.hoursText);
  const verified = ['verified', 'trusted', 'premium_partner'].includes(
    s.verificationStatus ?? '',
  );
  const docsPending =
    (s.verificationDocsPending ?? 0) > 0 ||
    s.verificationStatus === 'docs_pending';
  const invited =
    (s.teamMemberCount ?? 0) > 0 || (s.pendingInvitationCount ?? 0) > 0;
  const isLive = s.vendorStatus === 'approved' && s.powersOn === true;

  const steps: OnboardingStep[] = [
    {
      key: 'account',
      labelAr: 'الحساب',
      required: true,
      state: s.hasOwnerAccount ? 'done' : 'missing',
      hintAr: s.hasOwnerAccount
        ? s.ownerPhoneVerified || s.ownerEmailVerified
          ? 'الحساب جاهز ومتحقق منه'
          : 'الحساب موجود — التحقق من الموبايل أو الإيميل يقوّي الثقة'
        : 'لازم حساب صاحب النشاط الأول',
    },
    {
      key: 'business_type',
      labelAr: 'نوع النشاط',
      required: true,
      state: s.hasCategory ? 'done' : 'missing',
      hintAr: s.hasCategory
        ? 'القسم متحدد'
        : 'اختار قسم النشاط — كل نشاط في قسم واحد',
    },
    {
      key: 'business_info',
      labelAr: 'بيانات النشاط',
      required: true,
      state:
        nonEmpty(s.nameAr) && (nonEmpty(s.phone) || hasLocation)
          ? 'done'
          : 'missing',
      hintAr: nonEmpty(s.nameAr)
        ? 'كمّل رقم التواصل أو العنوان عشان العملاء يوصلوا لك'
        : 'اكتب اسم النشاط وبيانات التواصل',
    },
    {
      key: 'configuration',
      labelAr: 'الإعدادات وطرق الدفع',
      required: true,
      state: configured ? 'done' : 'missing',
      hintAr: s.noPaymentSection
        ? 'القسم ده من غير دفع — مفيش إعداد دفع مطلوب'
        : configured
          ? 'طرق الدفع مفعّلة'
          : 'فعّل طريقة دفع واحدة على الأقل (كاش/محفظة/إنستاباي/حساب بنكي)',
    },
    {
      key: 'verification',
      labelAr: 'التوثيق',
      required: false,
      state: verified ? 'done' : docsPending ? 'blocked' : 'optional',
      hintAr: verified
        ? 'النشاط موثّق'
        : docsPending
          ? 'مستنداتك بانتظار المراجعة'
          : 'اختياري — التوثيق يزود ثقة العملاء',
    },
    {
      key: 'first_branch',
      labelAr: 'أول فرع / الموقع',
      required: true,
      state: branchCount > 0 ? 'done' : 'missing',
      hintAr:
        branchCount > 0
          ? 'الموقع متسجل'
          : 'سجّل موقع النشاط (مدينة/منطقة أو موقع على الخريطة)',
    },
    {
      key: 'services',
      labelAr: 'الخدمات والمنتجات',
      required: !s.noProductSection,
      state: s.noProductSection
        ? 'optional'
        : s.offeringCount > 0
          ? 'done'
          : 'missing',
      hintAr: s.noProductSection
        ? 'القسم ده من غير منتجات منشورة'
        : s.offeringCount > 0
          ? 'فيه عروض منشورة'
          : 'ضيف منتج أو خدمة واحدة على الأقل قبل الافتتاح',
    },
    {
      key: 'operations',
      labelAr: 'التشغيل ومواعيد العمل',
      required: true,
      state: hasSchedule ? 'done' : 'missing',
      hintAr: hasSchedule ? 'مواعيد العمل متسجلة' : 'حدد أيام ومواعيد العمل',
    },
    {
      key: 'invite_employees',
      labelAr: 'دعوة الموظفين',
      required: false,
      state: invited ? 'done' : 'optional',
      hintAr: invited
        ? 'فيه فريق أو دعوات معلّقة'
        : 'اختياري — تقدر تدعو موظفينك بالاسم ورقم الموبايل',
    },
  ];

  const requiredSteps = steps.filter((x) => x.required);
  const blockersAr = requiredSteps
    .filter((x) => x.state !== 'done')
    .map((x) => `${x.labelAr}: ${x.hintAr}`);
  // Coverage P2-8: a rejected/suspended vendor cannot request
  // approval again through readiness — owner decision first.
  const ownerBlocked =
    s.vendorStatus === 'rejected' || s.vendorStatus === 'suspended';
  const canRequestApproval = blockersAr.length === 0 && !ownerBlocked;

  steps.push({
    key: 'readiness',
    labelAr: 'قائمة الجاهزية',
    required: true,
    state: canRequestApproval ? 'done' : 'blocked',
    hintAr: canRequestApproval
      ? 'كل المطلوب جاهز — تقدر تطلب اعتماد المالك'
      : 'كمّل الخطوات الناقصة الأول بالترتيب',
  });
  steps.push({
    key: 'activate',
    labelAr: 'التفعيل',
    required: true,
    state: isLive
      ? 'done'
      : ownerBlocked
        ? 'blocked'
        : canRequestApproval
          ? 'missing'
          : 'blocked',
    hintAr: isLive
      ? 'النشاط شغال وظاهر للعملاء'
      : s.vendorStatus === 'approved'
        ? 'الاعتماد تم — كمّل الموافقة على الشروط/الدفع عشان الصلاحيات تشتغل'
        : s.vendorStatus === 'rejected'
          ? 'الطلب اترفض — راجع المالك قبل أي خطوة تانية'
          : s.vendorStatus === 'suspended'
            ? 'النشاط موقوف — التفعيل بيد المالك'
            : 'التفعيل بعد اعتماد المالك والموافقة على الشروط',
  });

  const firstMissing = steps.find((x) => x.required && x.state === 'missing');
  // Coverage P2-8: percent/total cover ALL required steps
  // including readiness + activate — 100% only when live.
  const allRequired = steps.filter((x) => x.required);
  const requiredDone = allRequired.filter((x) => x.state === 'done').length;
  return {
    steps,
    nextStepKey:
      isLive || ownerBlocked ? null : (firstMissing?.key ?? 'activate'),
    requiredDone,
    requiredTotal: allRequired.length,
    percentRequired:
      allRequired.length === 0
        ? 100
        : Math.round((requiredDone / allRequired.length) * 100),
    blockersAr,
    canRequestApproval,
    isLive,
  };
}
