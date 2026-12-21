// بوابات الأقسام (fix-category-gates، تدقيق 2026-12-11):
// 1) القسم المعطّل (Category.isActive=false) كان بيختفي من الرئيسية
//    بس — البحث والرابط المباشر والطلب/الحجز وانضمام تاجر جداد
//    كانوا شغالين. القاعدة هنا واحدة وكل المسارات تقرأها: قسم
//    معطّل (أو صف قسم مفقود أصلًا) = مش متاح للبيع/الحجز/الانضمام
//    ولا ظاهر للعامة؛ المالك وصاحب النشاط بس يشوفوا نشاطهم.
// 2) أقسام «بلا دفع» (commission.ts) slugها محمي: تغييره بيحوّل
//    قسمًا محظور الدفع لقسم مدفوع (أو العكس) من غير ما حد ياخد
//    باله — فالـslug ثابت في الاتجاهين.
// 3) مورد قابل للحجز لا يظهر للعامة إلا ونشاطه معتمد وقسمه مفعّل.
// Pure helpers — the services own the DB reads and the HTTP errors.
import {
  isNoPaymentCategorySlug,
  isNoProductPublishCategorySlug,
  isRentalCarsKind,
} from './commission';

export const CATEGORY_DISABLED_MESSAGE_AR =
  'القسم ده معطّل حاليًا — مش متاح للطلب أو الحجز أو انضمام أنشطة جديدة دلوقتي';
export const PROTECTED_CATEGORY_SLUG_MESSAGE_AR =
  'معرّف (slug) أقسام «بلا دفع» ثابت وماينفعش يتغيّر ولا يتنقل لقسم تاني';

/** A category row (or its absence) as the gates read it. A missing
 *  row fails CLOSED: a vendor pointing at a deleted/unknown category
 *  must not keep selling through the gap. */
export interface CategoryGateRow {
  slug?: string | null;
  isActive?: boolean | null;
}

export function isCategoryActive(
  cat: CategoryGateRow | null | undefined,
): boolean {
  return !!cat && cat.isActive !== false;
}

/** Protected slugs = the no-payment sections. Renaming one away
 *  would silently turn a contact-only section into a paid one (its
 *  vendors/resources suddenly bookable); renaming another section
 *  INTO one would do the reverse. Both directions are refused. */
export function isProtectedCategorySlug(slug?: string | null): boolean {
  return isNoPaymentCategorySlug(slug);
}

export function categorySlugChangeAllowed(
  currentSlug: string | null | undefined,
  nextSlug: string | null | undefined,
): boolean {
  if (!nextSlug || nextSlug === currentSlug) return true;
  return (
    !isProtectedCategorySlug(currentSlug) && !isProtectedCategorySlug(nextSlug)
  );
}

/** May a paid resource booking be created for this vendor? Every
 *  no-payment section refuses — EXCEPT car rental, the one paid kind
 *  inside cars, and only on a rental resource (a stale field/doctor
 *  resource sitting on a rental vendor, or a rental resource on a
 *  used/new/workshop vendor, never books). This is the createBooking
 *  counterpart of the createResource / createServiceBooking gates:
 *  a resource that already exists (legacy row, vendor moved sections,
 *  carsKind changed) must not become a paid-booking back door. */
export function resourceBookingAllowedInCategory(
  slug: string | null | undefined,
  carsKind: string | null | undefined,
  resourceType: string | null | undefined,
): boolean {
  return resourceTypeAllowedInCategory(slug, carsKind, resourceType);
}

/** Food-extra F-06: the ONLY bookable-resource types that exist, and
 *  which section each belongs to. A supermarket creating a 'doctor'
 *  or 'table', a restaurant creating a 'field', or an invented type
 *  ('banana') used to save and book under generic pricing. Sections
 *  absent here (supermarkets, fashion, shops, pharmacies, transport,
 *  home-services, no-payment sections) have NO bookable resources —
 *  their paid flow is orders / service bookings, not resources. */
export const RESOURCE_TYPES = [
  'field',
  'table',
  'doctor',
  'hall',
  'lesson',
  'outings',
  'rental',
  'salon',
] as const;
export const RESOURCE_TYPES_BY_CATEGORY: Record<string, readonly string[]> = {
  sports: ['field'],
  restaurants: ['table'],
  doctors: ['doctor'],
  events: ['hall'],
  education: ['lesson'],
  outings: ['outings'],
  cars: ['rental'],
  'home-services': ['salon'],
  shops: ['salon'],
};
export function resourceTypeAllowedInCategory(
  slug: string | null | undefined,
  carsKind: string | null | undefined,
  resourceType: string | null | undefined,
): boolean {
  if (!slug || !resourceType) return false;
  if (!(RESOURCE_TYPES as readonly string[]).includes(resourceType))
    return false;
  if (slug === 'cars')
    return resourceType === 'rental' && isRentalCarsKind(carsKind);
  if (isNoPaymentCategorySlug(slug)) return false;
  return (RESOURCE_TYPES_BY_CATEGORY[slug] ?? []).includes(resourceType);
}

/** Public visibility of a bookable resource: approved vendor +
 *  active category. Anything else is owner/admin-only (their panels
 *  still manage the row); guests and other users get the same answer
 *  as for a resource that does not exist. */
export function resourcePubliclyVisible(
  vendorStatus: string | null | undefined,
  cat: CategoryGateRow | null | undefined,
  resourceType?: string | null,
  carsKind?: string | null,
): boolean {
  // adv5-sections P1-3: government/news are directory/read-only —
  // a bookable resource carried there by a category transfer must
  // not stay publicly listed (creation there is already refused).
  if (isNoProductPublishCategorySlug(cat?.slug)) return false;
  // ADV7 P1-N2: a type-disguised resource (salon chair under a
  // restaurant, rental under a non-rental cars vendor, invented
  // type) is not publicly visible either — list and single read
  // share this one rule.
  if (
    resourceType !== undefined &&
    !resourceTypeAllowedInCategory(cat?.slug, carsKind, resourceType)
  )
    return false;
  return vendorStatus === 'approved' && isCategoryActive(cat);
}

/** Who may read a named patient's follow-up state. The config
 *  (count/prices) is public; the STATE (used/remaining/exhausted for
 *  a named patient) is health-adjacent and was readable by any guest
 *  who typed a four-part name. Now: the platform owner, the doctor
 *  activity's owner, the patient himself (account name matches), or
 *  the account that actually booked for that patient at this
 *  resource (a parent who booked a child's consultation). Names are
 *  compared already-normalised by the caller. */
export function canSeePatientFollowUpState(input: {
  requesterId?: string | null;
  isAdmin?: boolean;
  vendorOwnerId?: string | null;
  patientName: string;
  accountName?: string | null;
  bookedForPatient?: boolean;
}): boolean {
  if (!input.requesterId || !input.patientName) return false;
  if (input.isAdmin) return true;
  if (input.vendorOwnerId && input.requesterId === input.vendorOwnerId)
    return true;
  if (input.accountName && input.accountName === input.patientName) return true;
  return !!input.bookedForPatient;
}
