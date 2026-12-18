// Vendor titles + customer honorifics (Ahmed 2026-12-06 ~23:29).
// A vendor is shown with the proper title for profession AND gender,
// never a generic label: male teacher «أستاذ», female teacher
// «أستاذة», male restaurant/shop owner «التاجر», female «التاجرة»,
// male doctor «دكتور», female doctor «دكتورة». A customer is
// «السيد <name>» (male) / «السيدة <name>» (female).
// Gender is NEVER inferred from a name — it comes only from the
// recorded User.gender field ('male' | 'female' | null). NULL means
// unknown and always falls back to the neutral wording, never a guess.
// Single shared helper: the backend computes titles server-side
// (enrichVendor, bookingsCounts, order/booking reads, notify send-time)
// and the frontend reuses the same map for directory-joined rows.
// Stored notification bodies are NOT retroactively retitled — only
// notifications created after this change carry titles.
//
// Title-map decisions (audit §5, defaults adopted — flagged for Ahmed):
// - restaurants: «التاجر/التاجرة» (Ahmed's own words, not «صاحب المطعم»).
// - real-estate: «صاحب مكتب العقارات/صاحبة مكتب العقارات» (not «سمسار»).
// - home-services: NO gendered title — the section mixes individual
//   tradespeople («فني») and companies («صاحب الشركة») and the data
//   model has no sub-type field, so «فني» would mislabel a cleaning
//   company owner. Falls back to neutral «صاحب النشاط» until Ahmed
//   picks one or a sub-type exists.
// - government / news: NO personal title (institutions / a news page).
// - classifieds: «المعلن/المعلنة» for individual ad posters; the single
//   merged admin-owned activity («الإعلانات المبوبة») gets no personal
//   title — in practice it renders the neutral fallback because its
//   owner is the admin account with no recorded gender.

export type Gender = 'male' | 'female' | null;

/** The neutral fallback label — today's wording, kept whenever the
 *  profession title cannot be computed (unknown gender/category). */
export const NEUTRAL_VENDOR_TITLE = 'صاحب النشاط';

/** Per-category profession title, male / female. `null` = the section
 *  has no personal title at all (government / news), or no safe
 *  gendered default exists (home-services — see header). */
export const VENDOR_TITLES: Readonly<
  Record<string, Readonly<{ male: string; female: string }> | null>
> = {
  sports: { male: 'صاحب الملعب', female: 'صاحبة الملعب' },
  restaurants: { male: 'التاجر', female: 'التاجرة' },
  fashion: { male: 'التاجر', female: 'التاجرة' },
  mobiles: { male: 'التاجر', female: 'التاجرة' },
  doctors: { male: 'دكتور', female: 'دكتورة' },
  pharmacies: { male: 'صيدلي', female: 'صيدلانية' },
  supermarkets: { male: 'التاجر', female: 'التاجرة' },
  'real-estate': { male: 'صاحب مكتب العقارات', female: 'صاحبة مكتب العقارات' },
  cars: { male: 'صاحب المعرض', female: 'صاحبة المعرض' },
  jobs: { male: 'صاحب شركة التوظيف', female: 'صاحبة شركة التوظيف' },
  education: { male: 'أستاذ', female: 'أستاذة' },
  'home-services': null,
  events: { male: 'صاحب القاعة', female: 'صاحبة القاعة' },
  outings: { male: 'صاحب مكان الألعاب', female: 'صاحبة مكان الألعاب' },
  transport: { male: 'صاحب شركة النقل', female: 'صاحبة شركة النقل' },
  shops: { male: 'التاجر', female: 'التاجرة' },
  government: null,
  classifieds: { male: 'المعلن', female: 'المعلنة' },
  news: null,
};

/** Normalize a raw gender value. Accepts only 'male' | 'female' |
 *  null | undefined (anything else is a caller bug, not a gender). */
// وحّد قيمة الجنس المخزنة (ذكر/أنثى)؛ أي قيمة أخرى تُعامل كغير محددة.
export function normalizeGender(value: unknown): Gender {
  if (value === 'male' || value === 'female') return value;
  return null;
}

/** Strict validation for write paths: 'male' | 'female' | null are
 *  valid; any other non-undefined value must be rejected with 400. */
// هل قيمة الجنس هذه صالحة (ذكر/أنثى)؟
export function isValidGender(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === 'male' ||
    value === 'female'
  );
}

/** Profession title for one (category slug, gender) pair, or null when
 *  no gendered title applies (unknown gender, unknown slug, or a
 *  section with no personal title). Never guesses. */
// لقب التاجر الصحيح لمهنته وجنسه (أستاذ/أستاذة، دكتور/دكتورة، التاجر/التاجرة...) — لا لقب عام «التاجر» أبدًا.
export function vendorTitleFor(
  categorySlug: string | null | undefined,
  gender: Gender,
): string | null {
  if (!categorySlug || (gender !== 'male' && gender !== 'female')) return null;
  const entry = VENDOR_TITLES[categorySlug];
  if (!entry) return null;
  return gender === 'male' ? entry.male : entry.female;
}

/** Title with the neutral fallback applied — what render sites show
 *  as the label before the owner's name. */
// لقب التاجر، أو اللقب العام فقط إن لم تُعرف مهنته.
export function vendorTitleOrFallback(
  categorySlug: string | null | undefined,
  gender: Gender,
): string {
  return vendorTitleFor(categorySlug, gender) ?? NEUTRAL_VENDOR_TITLE;
}

/** «السيد» / «السيدة», or null when gender is unknown. */
export function customerHonorific(gender: Gender): string | null {
  if (gender === 'male') return 'السيد';
  if (gender === 'female') return 'السيدة';
  return null;
}

/** Honorific + name for display next to an existing label
 *  («العميل:», «صاحب الطلب:» …): gender known → «السيد <name>» /
 *  «السيدة <name>»; unknown → bare name (the label already says who
 *  the person is — never invent an honorific, never duplicate
 *  «العميل»). Returns '' when there is no name at all. */
export function titledCustomerName(
  gender: Gender,
  fullName: string | null | undefined,
): string {
  const name = (fullName ?? '').trim();
  if (!name) return '';
  const honorific = customerHonorific(gender);
  return honorific ? `${honorific} ${name}` : name;
}

/** Honorific + name for a standalone sentence (notification bodies):
 *  gender known → «السيد <name>» / «السيدة <name>»; unknown but named
 *  → «العميل <name>»; unnamed → the bare generic noun «عميل». */
export function titledCustomerNameStandalone(
  gender: Gender,
  fullName: string | null | undefined,
): string {
  const name = (fullName ?? '').trim();
  if (!name) return 'عميل';
  const honorific = customerHonorific(gender);
  return honorific ? `${honorific} ${name}` : `العميل ${name}`;
}

/** Vendor title inside a notification sentence that names the business
 *  («صاحب النشاط «مطعم…» استلم…»): gendered title when known, else
 *  the neutral «صاحب النشاط». */
export function vendorTitleInSentence(
  categorySlug: string | null | undefined,
  gender: Gender,
): string {
  return vendorTitleOrFallback(categorySlug, gender);
}
