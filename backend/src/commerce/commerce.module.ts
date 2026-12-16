// Commerce module: orders, bookings, deliveries (courier task pool).
// Key rules (Ahmed's decisions):
// - Direct payment: customer transfers to the VENDOR's own details; the
//   vendor confirms receipt in his panel -> order becomes confirmed.
//   The order response carries ONLY the chosen method's detail.
// - Payment methods are exactly four, in BOTH directions (customer ->
//   merchant and merchant -> Ahmed): cash, wallet (Vodafone/Etisalat/
//   Orange Cash), InstaPay, bank account. There is NO gateway and NO
//   other method — a paymentMethod outside this set is rejected with 400.
// - Prepaid only: field/doctor bookings (and pharmacy orders) cannot be
//   confirmed before payment. COD is allowed only for product orders
//   (restaurants/shops) where it fits real local practice.
// - Double-booking is prevented in a DB transaction AND by a partial
//   UNIQUE index on bookings (see entities.ts).
// - No admin review for paid product orders: a paid order goes straight
//   to the vendor and into the courier pool.
import {
  Module, Injectable, Controller, Get, Post, Patch, Delete, Param, Body, Query,
  UseGuards, NotFoundException, ForbiddenException, BadRequestException,
  ConflictException, ValidationPipe,
} from '@nestjs/common';
import { redactLogString } from '../observability';
import { randomBytes } from 'crypto';
import { prepareNotification } from '../notification-copy';
import { TypeOrmModule } from '@nestjs/typeorm';
import { arabicDiagnosticError } from '../http-exception-filter';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, QueryFailedError, In, EntityManager, IsNull, Between, LessThan } from 'typeorm';
import { IsString, IsOptional, IsNumber, IsArray, IsIn, ValidateNested, IsInt, Min, Max, IsBoolean, IsNotEmpty, ArrayMinSize, ArrayMaxSize, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';
import {
  Order, OrderItem, OrderStatusHistory, OrderMessage, BookableResource, Booking,
  Delivery, Courier, DeliveryCompany, Vendor, Product, Address, DeliveryFee, DeliveryFeeMatrix, Notification,
  DIRECT_PAYMENT_METHODS, availablePaymentMethods, paymentDetailForMethod, paymentDetailNameForMethod, PaymentConfirmation, AuditLog,
  User, PaymentReceipt, SubscriptionPaymentReceipt, DoctorSettings, DOCTOR_FOLLOW_UP_DEFAULT_COUNT, DOCTOR_FOLLOW_UP_DEFAULT_PRICES,
  RefundRequest, WalletLedgerEntry, HallPricing, ViewingHours, ViewingRequest, Category,
  ServiceRequest, ServiceRequestQuote, AdCampaign, SupportTicket, PartialOffer, RoleEntity,
  VendorTeamMember,
  vendorPaymentMode, isSplitPaymentMode, balanceMethodForMode, VENDOR_PAYMENT_MODES, cappedDepositAmount,
  normalizeOutingsSubtype, OUTINGS_SUBTYPE_MAX_LEN,
} from '../entities';
import {
  normalizeReceiptRef, isValidReceiptRef, RECEIPT_REF_INVALID_AR, extractReceiptPayee, checkReceiptSenderName, namesMatch, sha256Hex,
  fetchReceiptPhotoBytes, escalationDeadline, isReceiptEscalated,
  RECEIPT_ESCALATION_HOURS, FAKE_RECEIPT_FLAG_STRIKES, FAKE_RECEIPT_LOCK_STRIKES,
  VENDOR_WRONGFUL_REJECT_FLAG_STRIKES,
} from '../receipt-antifraud';
import {
  isOwnSensitivePhotoUrl, SENSITIVE_PHOTO_NOT_OWN_ERROR_AR,
} from '../product-contract';
import {
  computeBookingRefund, computeOrderRefund, round2, REFUND_POLICY, REFUND_RULE_LABELS, hoursUntil,
  cairoAppointmentInstant, orderMoneyCollected, orderCollectedAmount,
  DEFAULT_REFUND_BANDS, parseHallDepositBands,} from '../refund-rules';
import type { RefundComputation, RefundRuleKey, RefundBands } from '../refund-rules';
import type { PaymentMethod, VisitReason, ViewingStatus, PaymentDetails, VendorPaymentMode } from '../entities';
import { JwtAuthGuard, OptionalJwtGuard, RolesGuard, Roles, CurrentUser } from '../common';
import { isCategoryActive, resourceBookingAllowedInCategory, resourcePubliclyVisible, canSeePatientFollowUpState, CATEGORY_DISABLED_MESSAGE_AR } from '../category-gates';
import type { AuthedUser } from '../common';
/** R61 — Egyptian-mobile validation + the legacy-placeholder gate for
 *  the phone fallbacks (see common.ts). */
import { isEgyptianMobile, normalizeEgyptianPhone, realPhone, isolateLtrAr, dayStr } from '../common';
import {
  orderIdempotencyFingerprint, openRequestIdempotencyFingerprint,
  legacyOrderMatchesContent, legacyOpenRequestMatchesContent,
  IDEMPOTENCY_CONTENT_CONFLICT_MESSAGE_AR,
} from '../order-idempotency';
import { priceOrderExtras } from '../order-extras';
import { resolveOrderPaymentPlan } from '../order-payment-policy';
import { vendorTitleFor, normalizeGender, titledCustomerName, titledCustomerNameStandalone } from '../vendor-titles';
import { pickAllowed, assertMoneyNotNegative, assertMoneyPositive } from '../update-whitelist';
import { assertMoneyCap, clampOffset } from '../input-limits';
import { parsePagination, paginateArray, slimHeavyFields } from '../pagination';
import { PermissionsGuard, RequirePermissions, effectivePermissions, staffMayReadAll, staffMayAccessVendor, assertOwnerOrGranted, assertOwnerOrGrantedForVendor, assertNotSelfDealing, teamRowGrants, effectiveTeamPermissions, teamRowDenies, teamOptionEnabled, teamMembershipActive, teamRowGrantsWithToggles, } from '../rbac';
import { dispatchWorkMirror, stampNotificationEventKey } from '../company-notify';
import { runReceiptSerialized, RECEIPT_CONFLICT_AR } from '../receipt-atomicity';
import { assertPaymentReferenceFree, claimPaymentReference, paymentMethodsCompatible, receiptRefLockKey } from '../payment-reference';
import { isStaleOrderRow, staleReminderDue, STALE_ORDER_HOURS, STALE_ORDER_REMINDER_HOURS } from '../stale-orders';
/** إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
 *  منطق الإغلاق على مستوى التاجر (دوام/إجازات) من open-now. */
import { vendorClosedStatus, vendorClosedOnDate, vendorSlotAvailable } from '../open-now';
import { AppConfig } from '../entities';
import { PeopleModule, PeopleService, courierProfileIncomplete, COURIER_PROFILE_INCOMPLETE_MSG } from '../people/people.module';
import { PushModule, PushService } from '../push/push.module';
// تنبيهات واتساب (Ahmed 2026-12-08 22:33) — نفس قاعدة الإشعارات:
// كل طرف يتنبّه بكل ما يخصه؛ القناة مغلقة افتراضيًا وبوابة الإرسال
// best-effort مثل الـ push تمامًا.
import { WhatsappModule, WhatsappService } from '../whatsapp/whatsapp.module';
import { StockWatchService, StockWatchModule } from '../stock-watch/stock-watch.module';
import { applyStockDelta, canFulfillQuantity, isOpenQuantity, MAX_QUANTITY, quantityWithinLimit, orderTotalWithinLimit } from '../product-quantity';
// R64 Path A (D19) — حذف صورة الإيصال من الدلو مع حذف الإيصال.
import { UploadsModule, UploadsService, extractStoragePath } from '../uploads/uploads.module';
// Fix round 2 (D7) — server-side coupons: discount validated +
// computed here at order creation, never trusted from the client.
import { CouponsModule, CouponsService, computeCouponDiscount } from '../coupons/coupons.module';
import { markupWholeEgp, toPiasters, fromPiasters, parsePiastersStrict, piastersToString } from '../money';
// قرار منتج 3 (Subs F3) — لقطة شروط عمولة التاجر وقت إنشاء الطلب.
import {
  effectiveCommissionPercentForModel, commissionAccrues,
  parseGlobalCommissionRate, GLOBAL_COMMISSION_RATE_KEY,
  isOrderCategorySlug, isNoPaymentCategorySlug,
  bookingCommissionEligible, commissionSnapshotFor,
  isRentalCarsKind, isNoPaymentCarsVendor,
} from '../commission';
import {
  ACTIVITY_FROZEN_MESSAGE_AR, ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR,
  assertActivityNotFrozen, isActivityFrozen, shouldSuppressFrozenNotification,
} from '../commission-freeze';
// دوال سعة الحجوزات النقية (ملف منفصل — شوف booking-capacity.ts).
import {
  minutesOf, BOOKING_HOLD_MS, isStaleAwaitingBooking,
  resourceCapacity, capacityAllows, coerceBookingCapacity, hallPeriodClash,
  bookingInterval, shiftDateStr,
} from '../booking-capacity';
// «اطلب أي حاجة» — المنطق النقي (كاش عند التسليم، إلغاء قبل الشراء
// بس، تسجيل مبلغ الشراء) — بلا استيرادات ثقيلة (زي delivery-math).
import {
  isValidOpenRequestText, isValidOpenRequestShop, isValidPurchaseAmount,
  cashTotalDue, canCancelOpenRequest, canRecordPurchase,
} from '../open-request';
import {
  orderTransitionAllowed, courierStageAllowsOrderStatus, groupOrderDeliveredEligible,
} from '../order-workflow';
import type { Coupon } from '../entities';
import {
  NEAR_MERCHANT_KM, allMerchantsNear, maxPairwiseKm,
  AREA_ZONE_KEYWORDS, areaZoneId, normalizeArea, namesakeZoneId, zoneIdFromPlaceType,
  defaultDeliveryFeeOf, placeZoneId, resolveRouteFee,
  SAME_ZONE_DELIVERY_FEE_KEY, sameZoneDeliveryFeeOf, DELIVERY_ZONE_IDS, DELIVERY_ZONE_AR, DELIVERY_ZONE_EN,
  vendorLocationComplete, vendorDirectionsUrl,
  FRESH_LOCATION_MINUTES, sortCouriersForVendor,
} from '../delivery-math';
import type { MerchantPoint } from '../delivery-math';

import { formatAddressAr, resolveBookingContact } from '../booking-contact';
export { formatAddressAr } from '../booking-contact';
// بطاقة مهمة المندوب + قفل القبول (أحمد 2026-12-08 §5): كود تأكيد
// التسليم — دوال نقية منقولة من فرع F32-delivery (delivery-code.ts).
// الفارق عن تصميم ذلك الفرع: الكود هناك كان يدخله المندوب عند
// الاستلام؛ هنا يدخله العميل في تطبيقه بعد ضغطة المندوب «تم التسليم».
import {
  DELIVERY_CODE_MAX_ATTEMPTS, makeDeliveryCode, isDeliveryCodeFormat,
  deliveryCodeActive, deliveryCodeLocked, deliveryCodeExpiryFrom,
} from '../delivery-code';

// بطاقة مهمة المندوب (أحمد 2026-12-08): وقت التجهيز بالدقائق —
// عدد صحيح بين 0 و480 (8 ساعات حدًا أقصى)؛ أي قيمة أخرى = null
// (يردّها المتصل 400). نافذة الاستلام بين 5 و240 دقيقة.
function clampPrepMinutes(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 480) return null;
  return v;
}
function clampPickupWindowMinutes(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 5 || v > 240) return null;
  return v;
}
/** شات الطلب — القواعد النقية (طول الرسالة، منع الأرقام، سكوب
 *  الطرفين، نشط/منتهي) — انظر src/order-chat.ts. */
import { isOrderChatActive, resolveChatAccess, validateChatBody } from '../order-chat';
import { assertOwnerOptionEnabled, assertPaymentMethodOptionEnabled } from '../owner-options';
import { cardGatewayEffectivelyActive } from '../card-gateway/card-gateway-state';
import {
  absenceOverlapsBooking, normalizeAbsenceWindows, proposeSequentialMoves,
  resourceScopeAllows, validateAbsenceWindow,
} from '../clinic-scheduling';
import {
  buildRecoveryState, isRecoveryOpen, offeredSlotFor, substituteOptions,
  waitlistOrder, insertImpact, type EmergencyRecoveryState,
} from '../emergency-recovery';

/** The four real payment methods (cash, wallet, InstaPay, bank account).
 *  Anything else (card, gateway, or any other string) is rejected. */
export const SUPPORTED_PAYMENT_METHODS: PaymentMethod[] = [
  ...DIRECT_PAYMENT_METHODS, 'cash_on_delivery', 'cash_on_site',
];
const UNSUPPORTED_METHOD = {
  error: 'UNSUPPORTED_PAYMENT_METHOD',
  // Finish-line onboarding: name the accepted API values, not the
  // display names — the old text said «cash» is a method while
  // rejecting the literal value 'cash' (the real value is
  // 'cash_on_delivery' / 'cash_on_site').
  // F32 api-contract (F1): the message is Arabic (the API values stay
  // literal — the frontend and the tests match on them).
  message: 'طرق الدفع المتاحة هي فقط: cash_on_delivery, cash_on_site, vodafone_cash, etisalat_cash, orange_cash, instapay, bank_transfer. لا يوجد دفع بالبطاقة.',
};

function assertSupportedMethod(method: PaymentMethod) {
  if (!SUPPORTED_PAYMENT_METHODS.includes(method)) {
    throw new BadRequestException(UNSUPPORTED_METHOD);
  }
}
/** إنشاء معاملة بالبطاقة مسموح فقط بعد تفعيل المالك + بوابة جاهزة؛
 *  وهي مقفولة تترفض كأنها مش موجودة. الإيصالات اليدوية لا تقبلها. */
async function assertCreationMethod(config: Repository<AppConfig>, method: PaymentMethod) {
  if (method === 'card_gateway') {
    if (!(await cardGatewayEffectivelyActive(config))) {
      throw new BadRequestException(UNSUPPORTED_METHOD);
    }
    return;
  }
  assertSupportedMethod(method);
}

export function orderNumber(prefix: string) {
  // تسلسل أرقام الطلب/الاسترداد: 4 أحرف عشوائية (36^4) على نفس
  // المللي ثانية كانت تصطدم تحت الحمل (قيد فريد → 500 عند إنشاء
  // الطلب). 10 أحرف من crypto (36^10) بنفس الشكل الظاهر.
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const bytes = randomBytes(10);
  let suffix = '';
  for (const b of bytes) suffix += alphabet[b % 36];
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${suffix}`;
}
/** Fix round 10 (W20-B2): ids are uuids — a non-uuid id (e.g. the
 *  literal 'mine' hitting a :id route) must 404, never reach Postgres
 *  as a uuid cast and 500. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function addMinutes(t: string, mins: number) {
  const [h, m] = t.split(':').map(Number);
  const d = new Date(2000, 0, 1, h, m + mins);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function hhmmOf(mins: number): string {
  const m = ((mins % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
/** R35 fix (Fields D5/D6) — "today" / "now" in the app timezone.
 *  main.ts pins process.env.TZ = 'Africa/Cairo', so the local date
 *  parts ARE Cairo's. */
function cairoTodayStr(): string {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
}
function cairoNowMinutes(): number {
  const n = new Date();
  return n.getHours() * 60 + n.getMinutes();
}
/** R3-D401 — حارس الماضي الموحّد لكل مسارات الحجز (مورد/خدمة/
 *  إعادة جدولة) بتوقيت القاهرة: تاريخ قبل النهاردة أو وقت النهاردة
 *  فات = رفض عربي 400. حجز النهاردة بوقت لسه جاي والمستقبل
 *  يعدّيان كما هما. يرجع رسالة الخطأ أو null. */
export function bookingPastError(date: string, startTime: string, today: string, nowMinutes: number): string | null {
  if (date < today) return 'مينفعش تحجز في تاريخ فات — اختر تاريخ النهاردة أو بعده';
  if (date === today && minutesOf(startTime) <= nowMinutes) {
    return 'الوقت ده فات النهاردة — اختر وقتًا لسه جاي أو يوم تاني';
  }
  return null;
}
/** تاريخ حقيقي بصيغة YYYY-MM-DD (2027-02-30 مش حقيقي) — R4-D464
 *  (train 19): same 2000–2100 window as input-limits.isRealDateStr,
 *  so commerce dates reject year 9999 like every other module. */
export function isRealDateStr(date: unknown): boolean {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split('-').map(Number);
  if (y < 2000 || y > 2100) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
/** R35 fix (S9-D3) — the only order statuses PATCH /orders/:id/status
 *  may set. Anything else (incl. arbitrary strings) is a 400.
 *  'with_courier' IS a real status (vendor hands the order to the
 *  courier — frontend button «تسليم الطلب لمسؤول التوصيل», label
 *  «خرج للتوصيل»); the OrderStatus union in entities.ts carries it
 *  too. It moves the order forward, so the receipt gate below covers
 *  it like on_way/delivered. */
export const ORDER_STATUSES = [
  'awaiting_payment_confirmation', 'new', 'confirmed', 'preparing', 'with_courier', 'on_way', 'delivered', 'cancelled',
] as const;
/** تعديل الطلب بعد الإرسال (فكرة 7 من better-features-PROPOSAL.md §ب):
 *  العميل يعدّل بنود طلبه (كمية / حذف / إضافة من نفس التاجر) ما دام
 *  الطلب لسه في انتظار تأكيد التاجر؛ نافذة التعديل تتقفل لحظة تأكيد
 *  التاجر. دالة نقية (بلا DB) تحدد سبب المنع — تُختبر وحدويًا وتُستخدم
 *  في الخدمة وفي presentOrder (حقل canEdit) بنفس القواعد:
 *  - الحالة: قابل للتعديل بس وهو 'awaiting_payment_confirmation' أو
 *    'new' (COD بانتظار قبول التاجر). بعد التأكيد ('confirmed' وما
 *    بعدها) أو الإلغاء/التسليم → 409.
 *  - قاعدة الدفع الصارمة: طلب اتدفع أصلًا بإيصال (إنستاباي/حساب بنكي)
 *    ممنوع تعديله → 409، لأن قاعدة حماية الإيصالات S4 تلزم تطابق
 *    المبلغ مع الإيصال بالظبط — وأي تغيير في البنود يغيّر الإجمالي
 *    فيكسر التطابق ويولّد نزاع إيصال. المنع يشمل الإيصال المُرسَل
 *    بانتظار التأكيد (receipt_submitted / receiptStatus pending)
 *    مش المدفوع المؤكد بس: الفلوس اتحوّلت فعلًا بالمبلغ القديم.
 *    التعديل مسموح بس للطلبات غير المدفوعة بعد (كاش عند التسليم أو
 *    بانتظار الدفع بلا إيصال مرسَل).
 *  - رصيد محفظة مطبَّق (walletCreditApplied > 0): ممنوع أيضًا → 409،
 *    لأن الرصيد اتحسب من الإجمالي القديم وإعادة حسابه تحتاج فكّ
 *    قيد المحفظة وإعادة تطبيقه — خارج نطاق التعديل البسيط. */
export type OrderEditBlockCode =
  | 'not_editable_status' | 'already_paid' | 'receipt_submitted' | 'wallet_credit_applied';
export interface OrderEditBlock { code: OrderEditBlockCode; message: string; }
export function orderEditBlockReason(o: {
  status: string; paymentStatus: string; receiptStatus?: string | null;
  walletCreditApplied?: number | null;
}): OrderEditBlock | null {
  if (o.status !== 'awaiting_payment_confirmation' && o.status !== 'new') {
    return {
      code: 'not_editable_status',
      message: `لا يمكن تعديل الطلب بعد تأكيده من صاحب النشاط — الطلب الآن بحالة «${o.status}»`,
    };
  }
  if (o.paymentStatus === 'paid' || o.receiptStatus === 'confirmed') {
    return {
      code: 'already_paid',
      message: 'الطلب مدفوع بالفعل بإيصال — لا يمكن تعديله، لأن قاعدة حماية الإيصالات (S4) تلزم تطابق المبلغ مع الإيصال بالظبط',
    };
  }
  if (o.paymentStatus === 'receipt_submitted' || o.receiptStatus === 'pending') {
    return {
      code: 'receipt_submitted',
      message: 'أُرسل إيصال دفع لهذا الطلب — لا يمكن تعديله قبل تأكيد التاجر، لأن المبلغ يجب أن يطابق الإيصال بالظبط (قاعدة S4)',
    };
  }
  if (Number(o.walletCreditApplied ?? 0) > 0) {
    return {
      code: 'wallet_credit_applied',
      message: 'طُبّق رصيد محفظة على هذا الطلب — لا يمكن تعديله لأن الرصيد اتحسب من الإجمالي القديم',
    };
  }
  return null;
}
/** هل الطلب قابل للتعديل من الواجهة؟ نفس قواعد orderEditBlockReason
 *  + طلب الروشتة بلا أصناف (يحدد سعره الصيدلي) غير قابل للتعديل.
 *  `items` اختياري: حين لا تكون العلاقة محمّلة (بعض مسارات العرض)
 *  لا يُحجب الزر بسببها — نقطة النهاية نفسها ترفض الروشتة بـ 400. */
export function isOrderEditable(o: {
  status: string; paymentStatus: string; receiptStatus?: string | null;
  walletCreditApplied?: number | null; items?: unknown[] | null;
}): boolean {
  if (orderEditBlockReason(o) !== null) return false;
  if (Array.isArray(o.items) && o.items.length === 0) return false;
  return true;
}

/** إصلاح فلوس (2026-12-11) — حساب الباقي المستحق من الاسترداد:
 *  منع الازدواج القديم كان يرجّع آخر طلب استرداد كما هو مهما كان
 *  مبلغه، فاسترداد جزئي معتمد (أو رفض صفري قبل تأكيد الإيصال)
 *  كان ياكل باقي المستحق للأبد. القاعدة الآن: المستحق الكلي
 *  (comp.amount) ناقص ما حُسب أصلًا في طلبات سابقة = طلب تكميلي
 *  بالباقي فقط. المحسوب يشمل المعلّق والمعتمد والمُسوّى والمتنازع
 *  وبانتظار إثبات الكاش، والمرفوض بمبلغ موجب (رفض إداري بعد
 *  مراجعة لا يُعاد طلبه بنفس المبلغ)؛ الرفض الصفري يساهم بصفر
 *  فلا يمنع شيئًا. استثناء: استرداد العرض الجزئي (partialOfferId)
 *  قلّل إجمالي الطلب نفسه وقت قبوله، فخصمه تاني من مستحق محسوب
 *  على الإجمالي المخفَّض ياكل الفلوس مرتين — لا يُحسب هنا.
 *  (تدقيق فلوس 2026-12-15: مستحق الإلغاء صار المحصّل فعلًا ناقص
 *  المسترد جزئيًا أصلًا — انظر orderRefundComp — فيبقى الاستثناء
 *  صحيحًا للجزئي والكامل معًا.) */
export function refundAccountedAmount(rows: Array<{
  amount?: number | string | null; status?: string | null;
  partialOfferId?: string | null;
}>): number {
  return round2(rows
    .filter((r) => !r.partialOfferId)
    .reduce((sum, r) => sum + Math.max(0, Number(r.amount ?? 0)), 0));
}
/** الباقي المستحق فوق ما حُسب أصلًا (0 = لا طلب تكميلي). */
export function supplementaryRefundAmount(
  entitlement: number,
  rows: Parameters<typeof refundAccountedAmount>[0],
): number {
  return Math.max(0, round2(round2(entitlement) - refundAccountedAmount(rows)));
}
/** المال المؤكد فعلًا على حجز: paidAmount المتتبع (إيصالات مؤكدة /
 *  كاش مؤكد من التاجر) أولًا؛ وحجز قديم paymentStatus='paid' بلا
 *  paidAmount يُحسب بإجماليه — إلا لو إيصالُه لسه معلّقًا
 *  (receiptStatus='pending': إعلان تحويل قديم لم يؤكده التاجر)،
 *  فالمؤكد صفر: لا استرداد لإيصال غير مؤكد أبدًا. */
export function bookingConfirmedPaidAmount(b: {
  paidAmount?: number | string | null; totalPrice?: number | string | null;
  paymentStatus?: string | null; receiptStatus?: string | null;
}): number {
  const tracked = round2(Number(b.paidAmount ?? 0));
  if (tracked > 0) return tracked;
  if (b.paymentStatus === 'paid' && b.receiptStatus !== 'pending') {
    return round2(Number(b.totalPrice ?? 0));
  }
  return 0;
}
/** مفتاح قفل محفظة عميل عند نشاط واحد — كل صرف/حجز/تسوية على نفس
 *  المحفظة يتسلسل على نفس القفل الاستشاري داخل المعاملة. */
export function walletLockKey(userId: string, vendorId: string): string {
  return `wallet:${userId}:${vendorId}`;
}
/** Phase4 money — وسيلة إثبات دفع الاسترداد: المثبّتة على الأصلية
 *  إن وُجدت (S4)، وإلا اختيار التاجر من وسائل التحويل المباشر فقط
 *  (محفظة/إنستاباي/بنك — الكاش له مسار إثباته الخاص). قبل هذا كان
 *  أي نص حر («fawry» مثلًا) يُخزَّن وسيلةَ دفع، وغياب الوسيلة مع
 *  رقم إيصال كان يتخطى فحص تكرار الرقم كليًا فيُعاد استخدام نفس
 *  الإيصال لتسوية استردادين. يرجع الوسيلة أو رسالة الرفض. */
export function resolveRefundPayoutMethod(
  originalMethod: string | null | undefined,
  submitted: string | null | undefined,
): { method: string } | { error: string } {
  const pinned = (originalMethod ?? '').trim() || null;
  const chosen = (submitted ?? '').trim() || null;
  if (pinned && chosen && chosen !== pinned) {
    return { error: `الاسترداد لازم يتدفع بنفس وسيلة الدفع الأصلية (${pinned}) — مش وسيلة تانية` };
  }
  const method = chosen ?? pinned;
  if (!method) {
    return { error: 'اختار وسيلة دفع الاسترداد (محفظة أو إنستاباي أو تحويل بنكي) — إثبات التحويل لازم يتربط بوسيلة' };
  }
  if (!pinned && !(DIRECT_PAYMENT_METHODS as string[]).includes(method)) {
    return { error: 'وسيلة دفع الاسترداد لازم تكون محفظة أو إنستاباي أو تحويل بنكي — الدفع النقدي له مسار إثبات الكاش' };
  }
  return { method };
}
/** "HH:MM" -> numeric hour (16:30 -> 16.5) for renderers that add hours. */
function hourNum(t: string | null | undefined): number | null {
  if (!t) return null;
  const [h, m] = String(t).split(':').map(Number);
  if (Number.isNaN(h)) return null;
  return h + (Number.isNaN(m) ? 0 : m) / 60;
}
/** R35-HALLS (D-10): "HH:MM" -> minutes since midnight, WITHOUT the
 *  midnight wrap addMinutes() applies. String-comparing "00:30" <
 *  "22:00" let a slot starting after closing pass; numeric minutes
 *  cannot wrap. Use the UNWRAPPED end (start + duration) for range
 *  checks, never the wrapped endTime string. */
function toMinutes(t: string): number {
  const [h, m] = String(t).split(':').map(Number);
  return (Number.isNaN(h) ? 0 : h) * 60 + (Number.isNaN(m) ? 0 : m);
}
/** R35-HALLS: does [startA, endA) overlap [startB, endB)? All inputs
 *  are minutes-since-midnight (unwrapped ends, so a slot ending past
 *  midnight still overlaps correctly). */
function intervalsOverlap(startA: number, endA: number, startB: number, endB: number): boolean {
  return startA < endB && startB < endA;
}

// ---------------------------------------------------------------------------
// Fix round 14 — doctors (Ahmed notes 19/20/37): consultation price,
// working days + hours, days off, per-follow-up prices, four-part
// patient name, «كشف جديد» vs «إعادة» with server-side follow-up
// counting. Helpers shared by the resource endpoints and createBooking.
// ---------------------------------------------------------------------------
/** Collapse whitespace; the stored patient name is always normalized,
 *  so follow-up counting by name compares like with like. */
export function normalizePatientName(name: string): string {
  return String(name ?? '').trim().replace(/\s+/g, ' ');
}
/** The four-part name (الاسم الرباعي): at least 4 space-separated
 *  parts. Ahmed's correction (note 19, 20:51) — four parts, not three. */
export function isFourPartName(name: string): boolean {
  return normalizePatientName(name).split(' ').filter(Boolean).length >= 4;
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** R35 (D5) — strict HH:MM (00:00–23:59, two digits). */
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** R35 (D5) — normalize a time to padded HH:MM ("9:00" → "09:00");
 *  anything else (missing, "25:00", "9:5") returns null. Used by
 *  createBooking so a non-padded start time can never defeat the
 *  lexicographic working-hours comparison. */
export function normalizeHHMM(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = v.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}
/** R35 (D5) — a resource's working-hours window, normalized, or null
 *  when the resource has none or they are malformed. slotMinutes
 *  defaults to 60 when absent or out of range. */
function workingHoursWindow(r: BookableResource): { from: string; to: string; slotMinutes: number } | null {
  const wh = r.workingHours;
  if (!wh || typeof wh !== 'object') return null;
  const from = normalizeHHMM(wh.from);
  const to = normalizeHHMM(wh.to);
  if (!from || !to || !(from < to)) return null;
  const slotMinutes = typeof wh.slotMinutes === 'number' && Number.isFinite(wh.slotMinutes) && wh.slotMinutes >= 5 && wh.slotMinutes <= 240
    ? Math.round(wh.slotMinutes) : 60;
  return { from, to, slotMinutes };
}
/** Weekday of a YYYY-MM-DD date as JS getUTCDay: 0 = Sunday … 6 =
 *  Saturday. Noon UTC avoids any timezone shifting the day. */
export function weekdayOf(date: string): number {
  return new Date(`${date}T12:00:00Z`).getUTCDay();
}
/** Doctor settings with the round-14 defaults applied — no nulls
 *  except workingDays (null = every day). The stored row may predate
 *  round 14 and carry nulls; doctorSettingsOf() resolves them. */
export interface DoctorSettingsResolved {
  consultationPrice: number;
  workingDays: number[] | null;
  daysOff: string[];
  followUpCount: number;
  followUpPrices: number[];
  /** R35 (D6) — disabled slot start-hours (0–23) for this doctor. */
  disabledSlots: number[];
  /** Fix round 15 (R-07) — lowercase aliases of the two follow-up
   *  fields. The UI reads/writes `followupCount`/`followupPrices`
   *  (lowercase u); the backend historically used `followUpCount` /
   *  `followUpPrices`. Every read returns BOTH casings with identical
   *  values, so either spelling loads the real settings. */
  followupCount: number;
  followupPrices: number[];
}
/** Doctor settings with the round-14 defaults applied (used by the
 *  availability endpoint and by pricing — the stored row may predate
 *  round 14 and carry nulls). */
export function doctorSettingsOf(r: BookableResource): DoctorSettingsResolved {
  const followUpCount = r.followUpCount ?? DOCTOR_FOLLOW_UP_DEFAULT_COUNT;
  const followUpPrices = r.followUpPrices ?? [...DOCTOR_FOLLOW_UP_DEFAULT_PRICES];
  return {
    consultationPrice: Number(r.pricePerUnit),
    workingDays: r.workingDays ?? null,
    daysOff: r.daysOff ?? [],
    followUpCount,
    followUpPrices,
    // R35 merge: the column holds numbers (doctor hours, D6) or
    // "HH:MM" strings (field hours, Fields D4) — coerce to hours.
    disabledSlots: Array.isArray(r.disabledSlots)
      ? [...new Set(
          r.disabledSlots
            .map((x) => (typeof x === 'number' ? x : (/^(\d{1,2}):\d{2}$/.test(String(x)) ? Number(String(x).split(':')[0]) : NaN)))
            .filter((hh): hh is number => Number.isInteger(hh) && hh >= 0 && hh <= 23),
        )]
      : [],
    followupCount: followUpCount,
    followupPrices: [...followUpPrices],
  };
}
/** Fix round 15 (R-07) — present one resource for reads. Doctor
 *  resources carry the RESOLVED follow-up settings (defaults applied,
 *  never null) under BOTH casings, plus a `doctorSettings` object with
 *  both casings — so a UI reading either spelling sees the real
 *  settings instead of 0 / []. Non-doctor resources carry null under
 *  both casings and `doctorSettings: null`. */
/** A resource as returned to callers: the stored row plus the
 *  lowercase follow-up aliases and a resolved `doctorSettings`
 *  object (both casings). Still a BookableResource, so internal
 *  callers can pass it to doctorSettingsOf / unitPriceFor /
 *  presentBooking unchanged. */
export type PresentedResource = BookableResource & {
  followupCount: number | null;
  followupPrices: number[] | null;
  doctorSettings: DoctorSettingsResolved | null;
};
export function presentResource(r: BookableResource): PresentedResource {
  const base = { ...(r as unknown as Record<string, any>) } as unknown as PresentedResource;
  // Employee assignment is internal; absence reason/actor are internal.
  delete (base as unknown as Record<string, unknown>).assignedUserId;
  // Emergency extra slots are offered only to affected patients.
  delete (base as unknown as Record<string, unknown>).emergencyExtraSlots;
  base.absenceWindows = normalizeAbsenceWindows(r.absenceWindows)
    .map((w) => ({ id: w.id, startsAt: w.startsAt, endsAt: w.endsAt })) as typeof base.absenceWindows;
  if (r.type === 'doctor') {
    const s = doctorSettingsOf(r);
    base.followUpCount = s.followUpCount;
    base.followupCount = s.followupCount;
    base.followUpPrices = [...s.followUpPrices];
    base.followupPrices = [...s.followupPrices];
    base.doctorSettings = { ...s, followUpPrices: [...s.followUpPrices], followupPrices: [...s.followupPrices] };
  } else {
    base.followUpCount = r.followUpCount ?? null;
    base.followupCount = r.followUpCount ?? null;
    base.followUpPrices = r.followUpPrices ?? null;
    base.followupPrices = r.followUpPrices ?? null;
    base.doctorSettings = null;
  }
  return base;
}
/** Fix round 15 (R-07) — coerce a follow-up count from either casing.
 *  Accepts a number or a numeric string ("5"); anything else (a
 *  non-integer, a non-numeric string, a boolean, an object) is a 400,
 *  never silently dropped. `null` clears back to the default. */
function coerceFollowUpCount(v: unknown): number | null {
  if (v === null) return null;
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) throw new BadRequestException('عدد المتابعات لازم يكون عددًا صحيحًا من 0 لـ10');
    return v;
  }
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') throw new BadRequestException('عدد المتابعات لازم يكون عددًا صحيحًا من 0 لـ10');
    const n = Number(t);
    if (!Number.isInteger(n)) throw new BadRequestException('عدد المتابعات لازم يكون عددًا صحيحًا من 0 لـ10');
    return n;
  }
  throw new BadRequestException('عدد المتابعات لازم يكون عددًا صحيحًا من 0 لـ10');
}
/** Fix round 15 (R-07) — coerce follow-up prices from either casing.
 *  Accepts an array of numbers / numeric strings, a single number, or
 *  a comma-separated string ("30,80" — the shape the owner resprices
 *  form sends). Anything else is a 400, never silently dropped.
 *  `null` clears back to the default. */
function coerceFollowUpPrices(v: unknown): number[] | null {
  if (v === null) return null;
  let raw: unknown[];
  if (typeof v === 'string') {
    const t = v.trim();
    raw = t === '' ? [] : t.split(',').map((s) => s.trim());
  } else if (typeof v === 'number') {
    raw = [v];
  } else if (Array.isArray(v)) {
    raw = v;
  } else {
    throw new BadRequestException('أسعار المتابعات لازم تكون بالجنيه، وكل سعر صفر أو أكتر (صفر يعني متابعة مجانية)');
  }
  if (raw.length > 100) throw new BadRequestException('أسعار المتابعة كتير أوي — الحد الأقصى 100 سعر'); // R4-D463
  const nums = raw.map((p) => (typeof p === 'number' ? p : typeof p === 'string' && p.trim() !== '' ? Number(p.trim()) : NaN));
  if (nums.some((p) => typeof p !== 'number' || !Number.isFinite(p))) {
    throw new BadRequestException('أسعار المتابعات لازم تكون بالجنيه، وكل سعر صفر أو أكتر (صفر يعني متابعة مجانية)');
  }
  for (const p of nums) assertMoneyCap(p, 'سعر المتابعة'); // R4-D462
  return nums;
}
/** Validate + normalize doctor-profile fields from a resource
 *  create/update body. `isDoctor` is the resource type (the stored
 *  type on update, the dto type on create). Doctor fields on a
 *  non-doctor resource are rejected — they would be dead data. A
 *  followUpPrices array is padded with 0 / truncated to followUpCount
 *  so every allowed ordinal has exactly one price. */
function validateDoctorSettings(
  // R35 merge: disabledSlots arrives as numbers (doctor hours, D6) or
  // "HH:MM" strings (field hours, Fields D4) — the column holds both.
  // Only a doctor's numbers are validated here (see below); a field's
  // strings are validated by the resource path, never here.
  input: Omit<Partial<DoctorSettings>, 'disabledSlots'> & { disabledSlots?: Array<string | number> | null; followupCount?: unknown; followupPrices?: unknown },
  isDoctor: boolean,
  /** The resource's stored followUpCount (update path) — a
   *  prices-only PATCH must not silently shrink it. */
  currentCount?: number | null,
  /** The resource's stored followUpPrices (update path) — a
   *  count-only PATCH must not silently push the count past the
   *  priced ordinals (R35 D8). */
  currentPrices?: number[] | null,
  /** The resource's stored workingHours (update path) — hours not
   *  sent in this request fall back to the stored ones (R35 D5). */
  currentWorkingHours?: { from: string; to: string; slotMinutes: number } | null,
): Partial<DoctorSettings> {
  // Fix round 15 (R-07) — accept BOTH casings on write. The UI sends
  // `followupCount` / `followupPrices` (lowercase u); the backend
  // stores `followUpCount` / `followUpPrices`. A lowercase-only body
  // used to fall through here unnoticed (the canonical keys were
  // undefined) and the fields were silently dropped. Now the lowercase
  // spelling is merged into the canonical one BEFORE any validation,
  // so an invalid lowercase value is a 400, not a silent drop. When
  // both casings are sent, the canonical one wins (documented in
  // API.md §13.33); the lowercase one is then ignored, never stored.
  const raw = (input ?? {}) as Record<string, unknown>;
  const merged: Partial<DoctorSettings> = { ...(input as Partial<DoctorSettings>) };
  // R36 (decision 13 — HONOR the nested shape): the read path returns
  // a nested `doctorSettings` object (presentResource), so a client
  // round-tripping a read resource sends exactly that shape — and it
  // used to be silently dropped (200, stored []), the same silent-drop
  // class R-07 fixed for the lowercase aliases. Unwrap its recognised
  // fields into the flat merge BEFORE any coercion/validation, so a
  // nested invalid value is a 400 exactly like a flat one. Flat
  // top-level keys win on conflict (they are the documented write
  // shape); the nested object is the convenience alias. A non-object
  // `doctorSettings` is a 400, never silently dropped. `hasAny` below
  // sees the unwrapped fields, so a nested body on a non-doctor
  // resource still 400s. (`consultationPrice` is NOT unwrapped here —
  // it is the price, handled by the resource path; see updateResource.)
  const nested = raw.doctorSettings;
  if (nested !== undefined) {
    if (nested === null || typeof nested !== 'object' || Array.isArray(nested)) {
      throw new BadRequestException('إعدادات الطبيب غير صحيحة');
    }
    const nestedRec = nested as Record<string, unknown>;
    for (const k of ['workingDays', 'daysOff', 'followUpCount', 'followupCount', 'followUpPrices', 'followupPrices', 'disabledSlots', 'workingHours'] as const) {
      if (nestedRec[k] !== undefined && (merged as Record<string, unknown>)[k] === undefined) {
        (merged as Record<string, unknown>)[k] = nestedRec[k];
      }
    }
  }
  if (merged.followUpCount === undefined && raw.followupCount !== undefined) {
    merged.followUpCount = coerceFollowUpCount(raw.followupCount);
  } else if (merged.followUpCount !== undefined) {
    merged.followUpCount = coerceFollowUpCount(merged.followUpCount);
  }
  if (merged.followUpPrices === undefined && raw.followupPrices !== undefined) {
    merged.followUpPrices = coerceFollowUpPrices(raw.followupPrices);
  } else if (merged.followUpPrices !== undefined) {
    merged.followUpPrices = coerceFollowUpPrices(merged.followUpPrices);
  }
  const hasAny = merged.workingDays !== undefined || merged.daysOff !== undefined
    || merged.followUpCount !== undefined || merged.followUpPrices !== undefined
    || (isDoctor && merged.disabledSlots !== undefined)
    || raw.followupCount !== undefined || raw.followupPrices !== undefined
    // R36 (decision 13): a nested doctorSettings body on a non-doctor
    // resource is doctor settings too — it must 400 here, not fall
    // through silently (a nested-only disabledSlots would otherwise
    // miss the isDoctor-gated check above).
    || raw.doctorSettings !== undefined;
  if (!isDoctor && hasAny) {
    throw new BadRequestException('إعدادات الطبيب (أيام العمل والإجازات والمتابعات) لموارد الأطباء بس');
  }
  const out: Partial<DoctorSettings> = {};
  if (merged.workingDays !== undefined) {
    if (merged.workingDays !== null) {
      if (!Array.isArray(merged.workingDays) || merged.workingDays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
        throw new BadRequestException('أيام العمل لازم تكون أرقام أيام الأسبوع من 0 (الأحد) لـ6 (السبت)');
      }
      out.workingDays = [...new Set(merged.workingDays)];
    } else out.workingDays = null;
  }
  if (merged.daysOff !== undefined) {
    if (merged.daysOff !== null) {
      if (!Array.isArray(merged.daysOff) || merged.daysOff.some((d) => typeof d !== 'string' || !isRealDateStr(d))) {
        throw new BadRequestException('أيام الإجازة لازم تكون تواريخ حقيقية بصيغة YYYY-MM-DD');
      }
      out.daysOff = [...new Set(merged.daysOff)].sort();
    } else out.daysOff = null;
  }
  /* R35 (D5) — doctors must declare working hours, and they must be
     valid: from/to as HH:MM with from < to, slotMinutes 5–240 (default
     60). On update, hours not sent in this request fall back to the
     stored hours — so a legacy doctor without hours cannot be PATCHed
     at all until he sets them (the panel always sends hours). */
  if (isDoctor) {
    const whRaw = (merged as Record<string, unknown>).workingHours;
    const wh = whRaw !== undefined ? whRaw : currentWorkingHours;
    if (wh == null || typeof wh !== 'object') {
      throw new BadRequestException('مواعيد عمل الطبيب إجبارية (من/إلى بصيغة HH:MM)');
    }
    const whFrom = normalizeHHMM((wh as Record<string, unknown>).from);
    const whTo = normalizeHHMM((wh as Record<string, unknown>).to);
    const slotRaw = (wh as Record<string, unknown>).slotMinutes;
    if (!whFrom || !whTo || !(whFrom < whTo)) {
      throw new BadRequestException('مواعيد العمل لازم تكون من/إلى بصيغة HH:MM والبداية قبل النهاية');
    }
    const slotMinutes = typeof slotRaw === 'number' && Number.isFinite(slotRaw) && slotRaw >= 5 && slotRaw <= 240
      ? Math.round(slotRaw) : 60;
    out.workingHours = { from: whFrom, to: whTo, slotMinutes };
  }
  // R35 merge: only a doctor's disabledSlots are validated here
  // (hours 0–23). A field's "HH:MM" strings are validated by the
  // resource path (updateResource) and must never reach this check —
  // they are not doctor settings.
  if (isDoctor && merged.disabledSlots !== undefined) {
    if (merged.disabledSlots !== null) {
      if (!Array.isArray(merged.disabledSlots) || merged.disabledSlots.some((h) => !Number.isInteger(h) || h < 0 || h > 23)) {
        throw new BadRequestException('المواعيد المعطّلة لازم تكون ساعات بداية من 0 لـ23');
      }
      out.disabledSlots = [...new Set(merged.disabledSlots)].sort((a, b) => a - b);
    } else out.disabledSlots = null;
  }
  if (merged.followUpCount !== undefined) {
    if (merged.followUpCount !== null) {
      if (!Number.isInteger(merged.followUpCount) || merged.followUpCount < 0 || merged.followUpCount > 10) {
        throw new BadRequestException('عدد المتابعات لازم يكون عددًا صحيحًا من 0 لـ10');
      }
      out.followUpCount = merged.followUpCount;
    } else out.followUpCount = null;
  }
  if (merged.followUpPrices !== undefined) {
    if (merged.followUpPrices !== null) {
      if (!Array.isArray(merged.followUpPrices) || merged.followUpPrices.some((p) => typeof p !== 'number' || !Number.isFinite(p) || p < 0)) {
        throw new BadRequestException('أسعار المتابعات لازم تكون بالجنيه، وكل سعر صفر أو أكتر (صفر يعني متابعة مجانية)');
      }
      out.followUpPrices = [...merged.followUpPrices];
    } else out.followUpPrices = null;
  }
  // R35 (D8) — every allowed follow-up needs exactly one price (note 37:
  // the doctor sets the price of EACH follow-up). A prices list shorter
  // than the allowed count used to be padded with 0 — silently making
  // the extra follow-ups FREE. Now it is a 400, on both shapes: prices
  // sent short in this request, and a count-only PATCH that would push
  // the count past the stored (or default) priced ordinals. Prices past
  // the count are still dropped (truncation is harmless).
  if (out.followUpPrices !== null && out.followUpPrices !== undefined) {
    const count = out.followUpCount ?? currentCount ?? out.followUpPrices.length;
    if (typeof count === 'number') {
      if (out.followUpPrices.length < count) {
        throw new BadRequestException(`لازم تسعّر كل متابعة مسموحة (${count} سعر لـ${count} متابعة — وصل ${out.followUpPrices.length})`);
      }
      out.followUpPrices = out.followUpPrices.slice(0, count);
    }
  } else if (out.followUpCount !== undefined && out.followUpCount !== null) {
    const priced = currentPrices ?? [...DOCTOR_FOLLOW_UP_DEFAULT_PRICES];
    if (out.followUpCount > priced.length) {
      throw new BadRequestException(`عدد المتابعات (${out.followUpCount}) أكبر من المتابعات المسعّرة (${priced.length}) — حط سعر لكل متابعة`);
    }
  }
  return out;
}
/** قسم «الخروجات والألعاب» (2026-12-09): نوع مكان الألعاب على المورد.
 *  مورد `outings` بس اللي يقبل `subtype` — مفتاح معروف (ملاهي أطفال /
 *  بلايستيشن / بولينج) أو نص حر لنوع جديد (حتى 40 حرفًا). مورد مش
 *  مكان ألعاب يتبعتله subtype = 400 (مش تجاهل صامت). غايب = بلا نوع.
 *  يرجع القيمة المُطَبَّعة للحفظ (null عند الغياب/الفراغ). */
function validateOutingsSubtype(
  input: { subtype?: unknown },
  isOutings: boolean,
): string | null {
  const raw = (input ?? {}).subtype;
  if (raw === undefined) return null;
  if (!isOutings) {
    throw new BadRequestException('النوع الفرعي لأماكن الخروجات والألعاب بس');
  }
  if (raw !== null && typeof raw !== 'string') {
    throw new BadRequestException('النوع الفرعي لازم يكون نصًا');
  }
  const norm = normalizeOutingsSubtype(raw);
  if (norm !== null && norm.length > OUTINGS_SUBTYPE_MAX_LEN) {
    throw new BadRequestException(`النوع الفرعي أقصاه ${OUTINGS_SUBTYPE_MAX_LEN} حرف`);
  }
  return norm;
}


// ---------- أقسام بلا دفع (أحمد 2026-12-09 — 3 تعديلات) ----------
// سلَج قسم التاجر من categoryId؛ null لو مفيش قسم مربوط.
/** بوابات الأقسام: قسم النشاط لازم يكون مفعّلًا لأي بيع/حجز جديد —
 *  القسم المعطّل كان بيختفي من الرئيسية بس والطلب/الحجز شغالين.
 *  صف قسم مفقود يقفل برضه (fail closed). يرجع صف القسم لإعادة
 *  استعمال سلَجه في بوابات «بلا دفع» من غير قراءة تانية. */
async function assertVendorCategoryActive(vendor: Vendor, categories: Repository<Category>): Promise<Category> {
  const cat = vendor.categoryId
    ? await categories.findOne({ where: { id: vendor.categoryId } })
    : null;
  if (!isCategoryActive(cat)) throw new BadRequestException(CATEGORY_DISABLED_MESSAGE_AR);
  return cat!;
}

// Fix round 14 (B4 — note 22): hall pricing matrix. Seasons (northern
// hemisphere, Egypt): winter Dec–Feb, spring Mar–May, summer Jun–Aug,
// autumn Sep–Nov. Thursday costs MORE than any other day, every week
// (premium applied automatically). Day/night splits on the resource's
// nightFromHour (default 18:00) — the same hour createBooking charges
// the night rate from. Weekdays use JS getUTCDay: 0 = Sunday … 6 =
// Saturday; noon UTC avoids any timezone shifting the day.
// ---------------------------------------------------------------------------
export type Season = 'winter' | 'spring' | 'summer' | 'autumn';
export const SEASON_AR: Record<Season, string> = {
  winter: 'الشتاء', spring: 'الربيع', summer: 'الصيف', autumn: 'الخريف',
};
export const WEEKDAY_AR = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
export function seasonForDate(date: string): Season {
  const month = Number(String(date).slice(5, 7));
  if (month === 12 || month <= 2) return 'winter';
  if (month <= 5) return 'spring';
  if (month <= 8) return 'summer';
  return 'autumn';
}
export function isThursday(date: string): boolean {
  return weekdayOf(date) === 4;
}
/** Night when the start hour is at/after the resource's night hour. */
export function timeOfDayFor(startTime: string, nightFromHour?: number | null): 'day' | 'night' {
  const hour = Number(String(startTime).split(':')[0]);
  return hour >= (nightFromHour ?? 18) ? 'night' : 'day';
}
/** Resolve one hall price from the owner's matrix: seasonal price when
 *  the owner set one for this season + day/night, else the base price;
 *  then the Thursday premium on top (rounded to whole EGP). Pure — the
 *  pricing endpoint, availability and createBooking all read this. */
export function hallPriceFor(
  p: HallPricing, date: string, timeOfDay: 'day' | 'night',
): { price: number; basePrice: number; season: Season; isThursday: boolean; thursdayPremiumPercent: number } {
  const season = seasonForDate(date);
  const thursday = isThursday(date);
  const seasonal: Record<Season, { day: number | null | undefined; night: number | null | undefined }> = {
    winter: { day: p.winterDayPrice, night: p.winterNightPrice },
    spring: { day: p.springDayPrice, night: p.springNightPrice },
    summer: { day: p.summerDayPrice, night: p.summerNightPrice },
    autumn: { day: p.autumnDayPrice, night: p.autumnNightPrice },
  };
  const seasonalPrice = seasonal[season][timeOfDay];
  const basePrice = seasonalPrice != null ? Number(seasonalPrice) : Number(timeOfDay === 'day' ? p.dayPrice : p.nightPrice);
  const premium = Number(p.thursdayPremiumPercent ?? 20);
  // exact (ultimate-money): 50 عند +15% = 57.5 → 58؛ كان
  // Math.round(50 * 1.15) في float يعطي 57 (جنيه ناقص).
  const price = thursday ? markupWholeEgp(basePrice, premium) : basePrice;
  return { price, basePrice, season, isThursday: thursday, thursdayPremiumPercent: premium };
}
/** Fix round 15 (R-24): the fallback matrix for a hall whose owner
 *  never set one — the resource's own day rate, its night rate (or
 *  the day rate when no night rate is set), no seasonal prices, and
 *  the default 20% Thursday premium. The quote endpoint, the
 *  availability priceByHour and createBooking ALL price through
 *  hallPriceFor() with this matrix, so a hall without a matrix is
 *  quoted and charged exactly the same price in every season — the
 *  D5 defect (Thursday night quoted 12000, booked 10000) was the
 *  booking/availability paths using the flat unitPriceFor() with no
 *  Thursday premium and no season at all. */
export function hallFallbackPricing(r: BookableResource): HallPricing {
  return {
    dayPrice: Number(r.pricePerUnit),
    nightPrice: r.nightPricePerUnit != null ? Number(r.nightPricePerUnit) : Number(r.pricePerUnit),
    winterDayPrice: null, winterNightPrice: null,
    springDayPrice: null, springNightPrice: null,
    summerDayPrice: null, summerNightPrice: null,
    autumnDayPrice: null, autumnNightPrice: null,
    thursdayPremiumPercent: 20,
  } as HallPricing;
}
/** The merged matrix view the GET endpoint returns: stored values when
 *  the owner set a matrix, else the resource's own prices as the base
 *  (day = pricePerUnit, night = nightPricePerUnit) with the default
 *  20% Thursday premium — so a hall always has a quotable price. */
export function presentHallPricing(
  r: BookableResource, p: HallPricing | null,
): Record<string, unknown> {
  const num = (v: unknown): number | null => (v == null ? null : Number(v));
  return {
    resourceId: r.id, resourceName: r.nameAr, vendorId: r.vendorId,
    customized: p != null,
    dayPrice: p ? Number(p.dayPrice) : Number(r.pricePerUnit),
    nightPrice: p ? Number(p.nightPrice) : num(r.nightPricePerUnit),
    winterDayPrice: p ? num(p.winterDayPrice) : null,
    winterNightPrice: p ? num(p.winterNightPrice) : null,
    springDayPrice: p ? num(p.springDayPrice) : null,
    springNightPrice: p ? num(p.springNightPrice) : null,
    summerDayPrice: p ? num(p.summerDayPrice) : null,
    summerNightPrice: p ? num(p.summerNightPrice) : null,
    autumnDayPrice: p ? num(p.autumnDayPrice) : null,
    autumnNightPrice: p ? num(p.autumnNightPrice) : null,
    thursdayPremiumPercent: p ? Number(p.thursdayPremiumPercent) : 20,
    nightFromHour: r.nightFromHour ?? 18,
    depositAmount: Number(r.depositAmount),
  };
}

export class OrderItemDto {
  @IsString() @MaxLength(128) productId!: string;
  @IsInt() @Min(1) @Max(MAX_QUANTITY, { message: 'كمية الصنف كبيرة أوي — الحد الأقصى 1000000 للصنف الواحد، راجع الرقم.' }) quantity!: number;
  /** R35 fix (S1-D3) — chosen size for sized products (fashion).
   *  Validated against the product's sizes list in createOrder and
   *  stored on the order item, so a size exchange can swap it later. */
  @IsOptional() @IsString() @MaxLength(64) size?: string;
  /** Design216 ease (a) — extras CODES only; the server prices them
   *  from its own catalogue (order-extras.ts). extrasTotal is the
   *  client's displayed claim, verified server-side: a mismatch
   *  (tampered/stale) is a 400, never a silent reprice. */
  @IsOptional() @IsArray() @IsString({ each: true }) @MaxLength(64, { each: true }) @ArrayMaxSize(20) extras?: string[];
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(99999999.99) extrasTotal?: number;
}
/** R35 fix (S1-D3) — size-exchange request: swap ONE order item to a
 *  different size of the same product (same price, same product). */
export class ExchangeOrderItemDto {
  @IsString() @MaxLength(128) itemId!: string;
  @IsString() @MaxLength(64) size!: string;
}
/** تعديل الطلب بعد الإرسال (فكرة 7 من better-features-PROPOSAL.md §ب):
 *  القائمة الكاملة الجديدة للبنود — تستبدل بنود الطلب كلها: تغيير كمية
 *  = نفس المنتج بكمية مختلفة، حذف = غياب المنتج من القائمة، إضافة =
 *  منتج جديد من نفس التاجر. الأسعار من الخادم دائمًا (سعر الكتالوج
 *  الحالي) — العميل يرسل productId + quantity (+ size) فقط، بلا أي
 *  مبلغ. قائمة فارغة مرفوضة: الطلب لازم يفضل فيه بند واحد على الأقل
 *  (الحذف الكامل = إلغاء الطلب عبر POST /orders/:id/cancel). */
export class EditOrderDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => OrderItemDto) @ArrayMaxSize(200) items!: OrderItemDto[];
}
/** Fix round 14 (note 27) — multi-merchant delivery-fee quote, called by
 *  the checkout BEFORE the customer pays: the customer sees the fee per
 *  merchant + the total, and whether it is one trip or separate legs. */
export class DeliveryFeeQuoteDto {
  @IsArray() @IsString({ each: true }) @MaxLength(64, { each: true }) @ArrayMaxSize(1000) vendorIds!: string[];
  @IsOptional() @IsString() @MaxLength(500) place?: string;
  @IsOptional() @IsString() @MaxLength(128) addressId?: string;
}
export class CreateOrderDto {
  @IsString() @MaxLength(128) vendorId!: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => OrderItemDto) @ArrayMaxSize(200) items!: OrderItemDto[];
  @IsOptional() @IsString() @MaxLength(128) addressId?: string;
  /** R61 — the recipient's mobile for THIS order (the customer may send
   *  to a different person than the account holder, each time). Optional;
   *  when present it must be an Egyptian mobile (validated in
   *  createOrder) and is stored on the order, never on the address. */
  @IsOptional() @IsString() @MaxLength(32) deliveryPhone?: string;
  /** تنبيه «المندوب قرب منك» (فكرة 8) — إحداثيات مكان التوصيل لهذا
   *  الطلب، يرسلها العميل اختياريًا مع الطلب (من موقعه الحالي عند
   *  الدفع). بلا إحداثيات لا قرب ولا إشعار — العنوان النصي وحده لا
   *  يكفي لحساب مسافة. نطاق خط العرض/الطول يُتحقق هنا وفي createOrder. */
  @IsOptional() @IsNumber() @Min(-90) @Max(90) deliveryLat?: number;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) deliveryLng?: number;
  @IsOptional() @IsIn(['delivery', 'pickup']) deliveryType?: string;
  /** Fix round 10 follow-up (2026-11-29) — Rx prescription orders send
   *  EMPTY items and NO paymentMethod (the pharmacist prices the
   *  prescription later); paymentMethod is required only when items
   *  are present (enforced in createOrder). */
  @IsOptional() @IsString() @MaxLength(255) paymentMethod?: PaymentMethod;
  @IsOptional() @IsString() @MaxLength(500) place?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  /** R35 (D-13) — the prescription photo as a resized data URL
   *  (max 880px JPEG from the client). Stored in the order's
   *  rxImageDataUrl text column; the pharmacist opens the real image. */
  @IsOptional() @IsString() @MaxLength(2000000) rxImageDataUrl?: string;
  /** Fix round 2 (D7) — server-side coupons: the customer sends only
   *  the CODE; the discount is validated + computed server-side in
   *  createOrder (CouponsService.resolveForOrder) and stored on the
   *  order (discount + couponCode). A client-sent amount is never
   *  trusted. Rx (empty-items) orders reject a coupon — there is no
   *  subtotal to discount yet. */
  @IsOptional() @IsString() @MaxLength(32) couponCode?: string;
  /** Fix round 14 (notes 27 + 31): client-generated checkout-group id
   *  (one UUID per multi-merchant checkout). Orders sharing it are one
   *  checkout; near merchants share ONE delivery job and ONE courier. */
  @IsOptional() @IsString() @MaxLength(128) deliveryGroupId?: string;
  /** Fix round 14 (notes 4/5 — refunds-only wallet): spend the
   *  customer's refund balance with THIS business on this order
   *  (auto-deduct from the next invoice). Default true — the balance
   *  is applied automatically up to the online total; false opts out
   *  and keeps the balance for later. The delivery fee is cash on
   *  delivery and is never covered by wallet credit. */
  @IsOptional() @IsBoolean() useWalletCredit?: boolean;
  /** R2-OBS-DOUBLE-SUBMIT — مفتاح idempotency لنية الشراء هذه:
   *  العميل يولّد مفتاحًا واحدًا لكل نية شراء (لكل نشاط داخل
   *  عملية الشراء) ويعيد إرساله كما هو عند النقر المزدوج أو
   *  إعادة المحاولة بعد انقطاع الرد؛ نية جديدة = مفتاح جديد.
   *  الخادم يعيد الطلب الأصلي عند تكرار نفس المفتاح لنفس
   *  العميل بدل إنشاء طلب ثانٍ — متزامنًا كان الإرسال أم
   *  متتاليًا، توصيلًا كان أم استلامًا. اختياري للتوافق مع
   *  العملاء القدامى (يحميهم deliveryGroupId للتوصيل). */
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
/** «اطلب أي حاجة» — طلب مفتوح من محل مش مسجل (مقترح المميزات (ب)
 *  فكرة 1): العميل يكتب اللي عاوزه + اسم المحل/المكان؛ بلا vendorId
 *  وبلا أصناف — التاجر هنا محل برّه التطبيق. الدفع كاش عند التسليم
 *  بس (ثمن الحاجة + الأجرة الثابتة حسب المنطقة)، والعنوان إلزامي
 *  (عنوان محفوظ أو place) عشان المندوب يعرف يوصّل. */
export class CreateOpenRequestDto {
  @IsString() @IsNotEmpty() @MaxLength(2000) requestText!: string;
  @IsString() @IsNotEmpty() @MaxLength(255) shopName!: string;
  @IsOptional() @IsString() @MaxLength(128) addressId?: string;
  @IsOptional() @IsString() @MaxLength(500) place?: string;
  /** R61 — موبايل المستلم لهذا الطلب (اختياري؛ لازم موبايل مصري
   *  صالح لو اتبعت، زي createOrder). */
  @IsOptional() @IsString() @MaxLength(32) deliveryPhone?: string;
  /** R2-OBS-DOUBLE-SUBMIT — نفس عقد idempotencyKey في CreateOrderDto. */
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
/** «اطلب أي حاجة» — المندوب يسجّل المبلغ اللي دفعه فعلًا من جيبه
 *  عند الشراء (+ صورة إيصال المحل اختياريًا). المبلغ يظهر للعميل
 *  فورًا — مفيش مفاجأة عند التسليم. */
export class RecordPurchaseDto {
  @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) amount!: number;
  @IsOptional() @IsString() @MaxLength(200000) receiptPhotoUrl?: string;
}
export class CreateBookingDto {
  @IsString() @MaxLength(128) resourceId!: string;
  @IsString() @MaxLength(64) date!: string; // YYYY-MM-DD
  @IsString() @MaxLength(16) startTime!: string; // HH:MM
  @IsOptional() @IsInt() @Min(1) @Max(24) hoursCount?: number;
  @IsString() @MaxLength(255) paymentMethod!: PaymentMethod;
  /** Fix round 14 — doctor visit reason (Ahmed note 20): the PATIENT
   *  chooses «كشف جديد» ('new') or «إعادة» ('followup') at booking.
   *  Defaults to 'new' for doctor bookings; ignored on non-doctor
   *  resources. An invalid value is a 400 from the validation pipe. */
  @IsOptional() @IsIn(['new', 'followup']) visitReason?: VisitReason;
  /** Fix round 14 — the patient's FOUR-PART name (الاسم الرباعي).
   *  Required for doctor bookings: when omitted, the account's
   *  fullName is used — and it must itself be four-part. */
  @IsOptional() @IsString() @MaxLength(255) patientName?: string;
  /** Fix round 8 — optional product driving the price (per-service
   *  home-services pricing): must belong to the resource's vendor; when
   *  present, price/deposit come from the product, not the resource. */
  @IsOptional() @IsString() @MaxLength(128) productId?: string;
  /** Sections audit (offline): same idempotency contract as orders —
   *  one key per booking intent; an offline-queued replay (or a
   *  retry after a lost response) returns the ORIGINAL booking
   *  instead of double-booking / 409ing on its own slot. */
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
/** Fix round 8 (service bookings) — a priced service booked directly
 *  from a vendor's service product (home services, courses, car
 *  maintenance, events services): no bookable resource exists for these
 *  in the frontend's local arrays, and createSvcBooking was local-only.
 *  productId is REQUIRED here (the price comes from the product — a
 *  service booking without a priced service is meaningless); timeSlot is
 *  a day-part label or an HH:MM time. */
export class CreateServiceBookingDto {
  @IsString() @MaxLength(128) vendorId!: string;
  @IsString() @MaxLength(128) productId!: string;
  @IsString() @MaxLength(64) date!: string; // YYYY-MM-DD
  @IsString() @MaxLength(32) timeSlot!: string; // morning | afternoon | evening | HH:MM
  @IsString() @MaxLength(255) paymentMethod!: PaymentMethod;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  /** R35 (D-46): choosing a vendor quote — the booking is priced at
   *  the QUOTED price (not the catalog price) and the request is
   *  confirmed with this booking. The quote's product must match
   *  productId. */
  @IsOptional() @IsString() @MaxLength(128) quoteId?: string;
  /** Sections audit (offline): same contract as CreateBookingDto. */
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
/** Day-part labels for service bookings (the frontend's createSvcBooking
 *  offers morning/afternoon/evening slots). HH:MM passes through. */
export const SERVICE_TIME_SLOTS: Record<string, string> = {
  morning: '09:00', afternoon: '15:00', evening: '19:00',
};
/** Fix round 14 (receipt flow, notes 1 + 21) — the customer submits
 *  his payment receipt after transferring to the vendor's details:
 *  the method he paid with (must match the order/booking's method),
 *  the transfer receipt/operation number, and the amount transferred.
 *  The amount must equal the online payable total (order subtotal /
 *  booking totalPrice) — the delivery fee is cash on delivery and is
 *  NEVER part of it (note 31). */
export class SubmitReceiptDto {
  @IsString() @MaxLength(255) method!: PaymentMethod;
  /** R60 — number and/or photo: at least one is required (enforced
   *  in validateReceiptInput, which the controllers actually use —
   *  this DTO is documentation, not the live validator). */
  @IsOptional() @IsString() @MaxLength(64) receiptNumber?: string;
  @IsOptional() @IsString() @MaxLength(200000) receiptPhotoUrl?: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) amount!: number;
}
export class RejectReceiptDto {
  @IsOptional() @IsString() @MaxLength(2000) reason?: string;
}
export class CreateResourceDto {
  @IsString() @MaxLength(128) categoryId!: string;
  @IsString() @MaxLength(255) type!: string; // field | table | doctor | hall | lesson | outings | rental (تأجير سيارات — يوم كامل بسعر يومي)
  /** نوع مكان الألعاب (type='outings' بس): مفتاح معروف أو نص حر
   *  لنوع جديد (حتى 40 حرفًا)؛ غيرها 400. */
  @IsOptional() @IsString() @MaxLength(255) subtype?: string | null;
  /** سعة الحجوزات (أحمد 2026-12-09): أقصى عدد حجوزات متزامنة
   *  في كل نص ساعة / كل ساعة. 1–50؛ null = الافتراضي 1.
   *  الملاعب والتأجير دايمًا 1 (الخادم بيفرضها). لازم تتسجل هنا عشان
   *  الـ ValidationPipe ميمسحهاش في POST /resources/vendor/:vendorId
   *  قبل ما الخدمة تشوفها. */
  @IsOptional() @IsInt() @Min(1) @Max(50) maxBookingsPerHalfHour?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(50) maxBookingsPerHour?: number | null;
  @IsString() @MaxLength(255) nameAr!: string;
  // R4-D461+D462: resource money is never negative (service also
  // enforces price > 0 except table/lesson) and never above the
  // decimal(10,2) ceiling.
  @IsNumber({}, { message: 'سعر المورد لا يمكن أن يكون سالبًا — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ' })
  @Min(0, { message: 'سعر المورد لا يمكن أن يكون سالبًا — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ' }) @Max(99999999.99) pricePerUnit!: number;
  /** Alias for pricePerUnit (the daytime rate) — the booking UI sends
   *  `dayPricePerUnit` (the name the availability endpoint returns), so
   *  the write path accepts it too. ONE price source: pricePerUnit IS the
   *  day rate; there is no second day-price column anywhere. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0, { message: 'سعر المورد لا يمكن أن يكون سالبًا — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ' }) @Max(99999999.99) dayPricePerUnit?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0, { message: 'سعر الليل لا يمكن أن يكون سالبًا — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ' }) @Max(99999999.99) nightPricePerUnit?: number;
  @IsOptional() @IsNumber() @Max(23) nightFromHour?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0, { message: 'مبلغ العربون لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر' }) @Max(99999999.99) depositAmount?: number;
  /** R35 — disabled slots, TWO shapes by resource type (see the
   *  BookableResource column): doctor hours as numbers 0–23 (D6),
   *  field hours as "HH:MM" strings (Fields D4). Declared here so
   *  the whitelisting ValidationPipe on PATCH /resources/:id does
   *  not strip it before the service sees it. */
  @IsOptional() @IsArray() @ArrayMaxSize(48) disabledSlots?: Array<string | number> | null;
  @IsOptional() @IsString() @MaxLength(2000) depositRefundPolicy?: string;
  @IsOptional() workingHours?: { from: string; to: string; slotMinutes: number };
  /** Fix round 14 — doctor profile fields (Ahmed notes 19/37): only
   *  valid on type='doctor' resources (rejected otherwise). workingDays
   *  = weekday numbers 0 (Sunday)–6 (Saturday); daysOff = YYYY-MM-DD
   *  dates; followUpCount = follow-ups allowed per patient per
   *  consultation (0–10); followUpPrices = EGP per follow-up ordinal
   *  ([1st, 2nd, ...], 0 = free). */
  @IsOptional() @IsArray() @ArrayMaxSize(7) workingDays?: number[] | null;
  @IsOptional() @IsArray() @ArrayMaxSize(366) daysOff?: string[] | null;
  @IsOptional() @IsInt() @Min(0) @Max(100) followUpCount?: number | null;
  @IsOptional() @IsArray() @ArrayMaxSize(100) followUpPrices?: number[] | null;
  /** Fix round 15 (R-07) — lowercase aliases the UI actually sends
   *  (`followupCount` / `followupPrices`). They MUST be declared here:
   *  the create endpoint runs a whitelisting ValidationPipe, which
   *  strips any undeclared key before the service ever sees it — that
   *  is how a lowercase-only create silently lost the fields. No
   *  strict validators on the aliases: the service coerces ("5",
   *  "30,80") and 400s on invalid values instead of the pipe doing so
   *  before the canonical path can report them. */
  @IsOptional() followupCount?: number | string | null;
  @IsOptional() followupPrices?: number[] | string | null;
  /** R36 (decision 13) — the nested read shape (`presentResource`
   *  returns `doctorSettings: {...}`). Declared so the whitelisting
   *  ValidationPipe on create does not strip it before
   *  validateDoctorSettings unwraps it into the flat fields. */
  @IsOptional() doctorSettings?: Record<string, unknown>;
  /** Employee account this resource belongs to (doctor himself). */
  @IsOptional() @IsString() @MaxLength(128) assignedUserId?: string | null;
}
/** R4-D460: real all-optional DTO for PATCH /resources/:id (was
 *  Partial<CreateResourceDto> = bypassed the pipe into
 *  Object.assign(r, rest) — vendorId/id/type were writable).
 *  type/vendorId/id are deliberately NOT here; categoryId stays so
 *  the one-section guard can 400 a move. Price @Min(0) here because
 *  the DTO cannot see the stored type: the service enforces > 0 on
 *  price update except table/lesson (>= 0), aligning with create. */
export class UpdateResourceDto {
  // R4-D462 (train 19): same caps as CreateResourceDto on every field
  // (Min from massassign + caps from input-limits, together).
  @IsOptional() @IsString() @MaxLength(128) categoryId?: string;
  @IsOptional() @IsString() @MaxLength(255) subtype?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(50) maxBookingsPerHalfHour?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(50) maxBookingsPerHour?: number | null;
  @IsOptional() @IsString() @MaxLength(255) nameAr?: string;
  @IsOptional() @IsNumber({}, { message: 'سعر المورد لا يمكن أن يكون سالبًا — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ' })
  @Min(0, { message: 'سعر المورد لا يمكن أن يكون سالبًا — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ' }) @Max(99999999.99) pricePerUnit?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0, { message: 'سعر المورد لا يمكن أن يكون سالبًا — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ' }) @Max(99999999.99) dayPricePerUnit?: number | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0, { message: 'سعر الليل لا يمكن أن يكون سالبًا — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ' }) @Max(99999999.99) nightPricePerUnit?: number | null;
  @IsOptional() @IsNumber() @Max(23) nightFromHour?: number | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0, { message: 'مبلغ العربون لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر' }) @Max(99999999.99) depositAmount?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(48) disabledSlots?: Array<string | number> | null;
  @IsOptional() @IsString() @MaxLength(2000) depositRefundPolicy?: string;
  @IsOptional() workingHours?: { from: string; to: string; slotMinutes: number };
  @IsOptional() @IsArray() @ArrayMaxSize(7) workingDays?: number[] | null;
  @IsOptional() @IsArray() @ArrayMaxSize(366) daysOff?: string[] | null;
  @IsOptional() @IsInt() @Min(0) @Max(100) followUpCount?: number | null;
  @IsOptional() @IsArray() @ArrayMaxSize(100) followUpPrices?: number[] | null;
  @IsOptional() followupCount?: number | string | null;
  @IsOptional() followupPrices?: number[] | string | null;
  @IsOptional() doctorSettings?: Record<string, unknown>;
  @IsOptional() @IsString() @MaxLength(128) assignedUserId?: string | null;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

/** Fix round 14 (notes 4–7/15/18) — refund request DTOs. A request
 *  targets exactly one order OR one booking. `defective` is the
 *  customer's claim that a delivered product is defective (the remedy
 *  is a replacement, amount 0 — no money moves). */
export class CreateRefundDto {
  @IsOptional() @IsString() @MaxLength(128) orderId?: string;
  @IsOptional() @IsString() @MaxLength(128) bookingId?: string;
  @IsOptional() @IsString() @MaxLength(2000) reason?: string;
  @IsOptional() @IsBoolean() defective?: boolean;
}
export class RejectRefundDto {
  @IsOptional() @IsString() @MaxLength(2000) reason?: string;
}
export class CashProofDto {
  // R35 (refunds D4) — the photo is REQUIRED: an empty proof used to
  // pass validation, move the request to cash_pending_admin, and let
  // approveCashPayout zero the wallet with zero evidence on file.
  // The service also rejects blank strings (defence in depth — the
  // DTO is the gate, the service is the guarantee).
  @IsString() @IsNotEmpty() @MaxLength(2000000) proofImageUrl!: string;
  @IsOptional() @IsString() @MaxLength(2000) proofNote?: string;
}

/** Refund loop (2026-12-08) — إثبات التاجر لتحويل الاسترداد للعميل
 *  خارج السيستم: رقم الإيصال و/أو صورة الإثبات، على نفس الوسيلة
 *  الأصلية. واحد منهما على الأقل إجباري (الخدمة تفرض ذلك). */
export class PayoutProofDto {
  @IsOptional() @IsString() @MaxLength(64) receiptNumber?: string;
  @IsOptional() @IsString() @MaxLength(2000000) proofImageUrl?: string;
  @IsOptional() @IsString() @MaxLength(255) payoutMethod?: string;
  @IsOptional() @IsString() @MaxLength(2000) proofNote?: string;
}

/** التوفير الجزئي (refund loop §7) — التاجر يقترح الأصناف غير
 *  المتوفرة: [{productId, quantity?}]؛ quantity الافتراضية = كامل
 *  كمية الصنف في الطلب. */
export class PartialOfferDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => PartialOfferItemDto) @ArrayMaxSize(200) items!: PartialOfferItemDto[];
  @IsOptional() @IsString() @MaxLength(2000) note?: string;
}
export class PartialOfferItemDto {
  @IsString() @IsNotEmpty() @MaxLength(128) productId!: string;
  @IsOptional() @IsInt() @Min(1) @Max(MAX_QUANTITY, { message: 'كمية الصنف كبيرة أوي — الحد الأقصى 1000000 للصنف الواحد، راجع الرقم.' }) quantity?: number;
}

// ---------------- Fix round 14 (B4) DTOs ----------------
/** Hall pricing matrix (note 22) — set by the HALL OWNER, never the
 *  admin. Seasonal prices are optional (null = base price applies);
 *  thursdayPremiumPercent defaults to 20 and must stay > 0 — Thursday
 *  costs more than any other day, every week. */
export class HallPricingDto {
  @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) dayPrice!: number;
  @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) nightPrice!: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) winterDayPrice?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) winterNightPrice?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) springDayPrice?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) springNightPrice?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) summerDayPrice?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) summerNightPrice?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) autumnDayPrice?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) autumnNightPrice?: number;
  @IsOptional() @IsNumber() @Max(1000) thursdayPremiumPercent?: number;
}
/** Viewing/inspection hours (note 23) — set by the ACTIVITY OWNER.
 *  days: JS getUTCDay numbers (0 = Sunday … 6 = Saturday). */
export class ViewingHoursDto {
  @IsString() @MaxLength(16) fromTime!: string;
  @IsString() @MaxLength(16) toTime!: string;
  @IsOptional() @IsInt() @Min(15) @Max(240) slotMinutes?: number;
  @IsOptional() @IsArray() @ArrayMaxSize(7) days?: number[];
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}
/** A viewing request (notes 25 + 26). */
export class CreateViewingRequestDto {
  @IsString() @MaxLength(128) vendorId!: string;
  @IsOptional() @IsString() @MaxLength(128) resourceId?: string;
  @IsString() @MaxLength(64) date!: string; // YYYY-MM-DD
  @IsString() @MaxLength(16) startTime!: string; // "HH:MM"
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  /** R35-HALLS (D-42): 'viewing' (inside the vendor's viewing hours)
   *  or 'meeting' (the hall-owner meeting appointment — same slot
   *  mechanics + overlap guard, no viewing-hours window). */
  @IsOptional() @IsIn(['viewing', 'meeting']) purpose?: 'viewing' | 'meeting';
}
export class ViewingRequestStatusDto {
  @IsString() @IsIn(['confirmed', 'cancelled', 'rejected']) status!: ViewingStatus;
}
/** R46 (owner-options) — reschedule a viewing request: a new date
 *  and/or start time (and/or notes). At least one field must change. */
export class RescheduleViewingRequestDto {
  @IsOptional() @IsString() @MaxLength(64) date?: string; // YYYY-MM-DD
  @IsOptional() @IsString() @MaxLength(16) startTime?: string; // "HH:MM"
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

@Injectable()
export class CommerceService {
  /** Phase4 D-3 — negative-ledger alarm dedup: scope+sum -> last
   *  alerted epoch ms. Lazily created (see alarmNegativeLedger). */
  private negativeLedgerAlarms?: Map<string, number>;
  constructor(
    @InjectRepository(Order) private orders: Repository<Order>,
    @InjectRepository(OrderItem) private orderItems: Repository<OrderItem>,
    /** شات الطلب — رسائل المحادثة المربوطة بالطلب. */
    @InjectRepository(OrderMessage) private orderMessages: Repository<OrderMessage>,
    @InjectRepository(BookableResource) private resources: Repository<BookableResource>,
    @InjectRepository(Booking) private bookings: Repository<Booking>,
    @InjectRepository(Delivery) private deliveries: Repository<Delivery>,
    @InjectRepository(Courier) private couriers: Repository<Courier>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(Address) private addresses: Repository<Address>,
    @InjectRepository(DeliveryFee) private fees: Repository<DeliveryFee>,
    @InjectRepository(DeliveryFeeMatrix) private matrix: Repository<DeliveryFeeMatrix>,
    @InjectRepository(Notification) private notifications: Repository<Notification>,
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(PaymentConfirmation) private idem: Repository<PaymentConfirmation>,
    @InjectRepository(PaymentReceipt) private receipts: Repository<PaymentReceipt>,
    @InjectRepository(RefundRequest) private refunds: Repository<RefundRequest>,
    @InjectRepository(WalletLedgerEntry) private ledger: Repository<WalletLedgerEntry>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
    // Fix round 14 (B4) — hall pricing matrix, viewing hours, viewing requests.
    @InjectRepository(HallPricing) private hallPricing: Repository<HallPricing>,
    @InjectRepository(ViewingHours) private viewingHours: Repository<ViewingHours>,
    @InjectRepository(ViewingRequest) private viewingRequests: Repository<ViewingRequest>,
    // Fix round 35 (D-46) — vendor quotes on service requests: choosing
    // a quote books at the quoted price and confirms the request.
    @InjectRepository(ServiceRequest) private svcRequests: Repository<ServiceRequest>,
    @InjectRepository(ServiceRequestQuote) private svcQuotes: Repository<ServiceRequestQuote>,
    @InjectRepository(Category) private categories: Repository<Category>,
    // S4b — receipt disputes open a support ticket for the owner.
    @InjectRepository(SupportTicket) private tickets: Repository<SupportTicket>,
    // Refund loop §7 — عروض التوفير الجزئي (الأصناف غير المتوفرة).
    @InjectRepository(PartialOffer) private partialOffers: Repository<PartialOffer>,
    @InjectDataSource() private ds: DataSource,
    // Single availability truth lives in PeopleService (D5).
    private people: PeopleService,
    // R60 (D3) — web push mirrors every bell row (see notify()).
    // PushService throws 503 when VAPID is unconfigured; notify()
    // swallows that, so the push wiring can never break a transition.
    private push: PushService,
    // تنبيهات واتساب — نفس نمط الـ push: sendNotification لا ترمي
    // أبدًا (مغلق/غير متربط/بلا رقم = تخطٍّ صامت)، وnotify() يبتلع
    // أي فشل؛ فالقناة لا تكسر أي انتقال مهما حصل.
    private whatsapp: WhatsappService,
    // R64 Path A (D19) — حذف صورة الإيصال من الدلو مع حذف الإيصال.
    private uploads: UploadsService,
    // Fix round 2 (D7) — server-side coupons (discount validated +
    // computed at order creation).
    private coupons: CouponsService,
    // F32 DISCOVERY — back-in-stock: order sell-out arms the stockout
    // event; cancel/hard-delete stock restore is a restock event.
    private stockWatch: StockWatchService,
  ) {}

  /** Fix round 2 (D9c) — صفوف التدقيق التي تكتبها مسارات التأكيد
   *  كانت تخزّن actorId فقط بلا actorName/resourceName (نمط D8a):
   *  أي قارئ لا يحلّ الاسم يعرض «—». يُخزَّن الاسم ورقم المورد
   *  وقت الكتابة؛ والقارئ يبقى احتياطًا للصفوف القديمة. */
  private async auditActorName(userId: string): Promise<string | null> {
    const u = await this.users.findOne({ where: { id: userId } });
    return u?.fullName ?? null;
  }

  /** Prio-money (2026-12-15) — atomic money tails, commerce side:
   *  the payment-confirm doors claimed the order, confirmed the
   *  receipt, wrote history/audit/idempotency as separate commits —
   *  a crash mid-tail left a paid+confirmed order whose receipt row
   *  stayed pending (or no audit/idempotency record for the retry).
   *  moneyTx commits the critical writes together; delivery +
   *  notifications stay after commit (delivery creation is
   *  idempotent by the unique orderId and healed on replay).
   *  Unit fakes without ds.transaction get em=null + injected
   *  repositories, identical legacy behaviour. */
  private async moneyTx<T>(fn: (em: EntityManager | null) => Promise<T>): Promise<T> {
    if (typeof (this.ds as any)?.transaction !== 'function') return fn(null);
    return this.ds.transaction(async (tx) => fn(tx));
  }
  private moneyRepo(em: EntityManager | null, entity: any, fallback: any): any {
    return em ? em.getRepository(entity) : fallback;
  }

  /** R35 (D-62) — scoped-employee read check for one vendor's rows.
   *  The employee's EFFECTIVE permissions (DB-resolved, never the JWT
   *  claim) must include the view permission AND his scopeVendorId must
   *  equal the row's vendor. The blanket `user.employeeId` bypass is
   *  gone: an employeeId in the JWT used to open ANY order/booking
   *  platform-wide. Admins pass (the DB-role check is the caller's). */
  /** Round-2 audit B-1 — vendor team membership (spec §27 item 8: staff
   *  log in with their OWN account linked to the vendor, passwords are
   *  never shared). An ACTIVE vendor_team_members row whose permissions
   *  include the required permission grants that vendor's rows to the
   *  member — INDEPENDENT of his effective (platform) permissions, which
   *  never carried team membership: before this fix no authorization
   *  check read vendor_team_members at all, so a receptionist with
   *  orders.view got 403 'الطلب ده مش بتاعك' on his own vendor's orders
   *  (and an empty list). The row is vendor-scoped by construction, and
   *  inactive rows grant nothing. */
  private async teamMemberHasPerm(userId: string, vendorId: string | null, perm: string): Promise<boolean> {
    if (!vendorId) return false;
    const row = await this.ds.getRepository(VendorTeamMember).findOne({
      where: { userId, vendorId },
    });
    return !!row && teamMembershipActive(row) && !teamRowDenies(row, perm) && !teamRowDenies(row, null)
      && await teamOptionEnabled(this.ds, vendorId, userId, perm, teamRowGrants(row, perm));
  }
  /** Clinic sequence: team permission AND resource scope. Legacy row
   *  (no scope entry) = activity-wide; explicit list = named doctors
   *  only; [] = none. Assignment alone grants nothing. */
  private async teamMemberHasPermForResource(
    userId: string, vendorId: string | null, perm: string,
    resourceId: string | null | undefined,
  ): Promise<boolean> {
    if (!vendorId) return false;
    const row = await this.ds.getRepository(VendorTeamMember).findOne({
      where: { userId, vendorId },
    });
    if (!row || !teamMembershipActive(row) || teamRowDenies(row, perm)
      || teamRowDenies(row, null)) return false;
    if (!resourceScopeAllows(row.resourceScopes, perm, resourceId)) return false;
    return teamOptionEnabled(this.ds, vendorId, userId, perm, teamRowGrants(row, perm));
  }
  /** True when a team row explicitly scopes this code away from the
   *  resource — used to narrow list/get/money reads for a secretary. */
  private async teamScopeDeniesResource(
    userId: string, vendorId: string | null, perm: string,
    resourceId: string | null | undefined,
  ): Promise<boolean> {
    if (!vendorId) return false;
    const row = await this.ds.getRepository(VendorTeamMember).findOne({
      where: { userId, vendorId },
    });
    if (!row || !teamMembershipActive(row)) return false;
    const scopes = row.resourceScopes;
    if (!scopes || !(perm in scopes)) return false;
    return !resourceScopeAllows(scopes, perm, resourceId);
  }
  /** Clinic scope: the caller's team row at a vendor (null if none). */
  private async teamRowOf(userId: string, vendorId: string) {
    return this.ds.getRepository(VendorTeamMember).findOne({
      where: { userId, vendorId },
    });
  }
  /** True when money/read rows must be narrowed for this caller:
   *  not admin, not activity owner, and his team row explicitly
   *  scopes `perm` to named resources (or none). Legacy/all-scope
   *  rows and platform employees keep existing behaviour. */
  private async teamScopeNarrows(
    user: AuthedUser, vendor: Vendor, perm: string,
  ): Promise<Record<string, string[]> | null> {
    if (user.role === 'admin' || vendor.ownerId === user.id) return null;
    const row = await this.teamRowOf(user.id, vendor.id);
    if (!row || !teamMembershipActive(row)) return null;
    const entry = row.resourceScopes?.[perm];
    if (entry === undefined || entry.includes('*')) return null;
    return row.resourceScopes;
  }
  private async assertTeamResourceScope(
    user: AuthedUser, vendor: Vendor | null, perm: string,
    resourceId: string | null | undefined,
  ): Promise<void> {
    if (!vendor || user.role === 'admin' || vendor.ownerId === user.id) return;
    if (await this.teamScopeDeniesResource(user.id, vendor.id, perm, resourceId)) {
      throw new ForbiddenException('الحجز ده خارج نطاق الأطباء/الموارد المخوّل لك');
    }
  }
  /** فكرة 1 (حسم أحمد 2026-12-10): تأكيد/رفض إيصال الدفع صلاحية
   *  موظف صريحة يمنحها التاجر (orders.confirm_payment /
   *  bookings.confirm_payment) — مش تلقائية مع أي صلاحية تانية،
   *  وadmin-only تفضل محجوبة عن مسار الفريق. بيرجع نوع الفاعل
   *  عشان الإشعار المزدوج وسجل التدقيق يفرّقوا فعل الموظف. */
  private async receiptActorKind(
    v: Vendor | null, user: AuthedUser, perm: string,
  ): Promise<'owner' | 'admin' | 'team' | null> {
    if (!v) return null;
    if (v.ownerId === user.id) return 'owner';
    if (user.role === 'admin') return 'admin';
    if (await this.teamMemberHasPerm(user.id, v.id, perm)) return 'team';
    // Phase1A.2: scoped merchant employee with the explicit
    // confirm_payment code — his scoped vendor only.
    if (await this.employeeMayActOnVendor(user, v.id, perm)) return 'team';
    return null;
  }
  /** R4-D401/D402/D405 — قرار إيصال (تأكيد/رفض): لا نسخة مرآة
   *  للفاعل نفسه. صاحب النشاط يأخذ نسخته لو الفاعل موظف، وباقي
   *  موظفي النشاط أصحاب صلاحية الحدث يأخذون نسختهم (الموظف
   *  الشامل ضمنهم) باستبعاد الفاعل والصاحب — طلبات:
   *  orders.confirm_payment؛ حجوزات: bookings.view أو
   *  bookings.confirm_payment (موظف الحجوزات يعرف تأكيد حجزه).
   *  نوع payment — مش من أنواع الشغل الممسوخة، فلا تكرار مرآة. */
  private async notifyReceiptDecisionDual(
    v: Vendor, user: AuthedUser, actorKind: string | null,
    titleAr: string, bodyAr: string, data: Record<string, unknown>,
  ): Promise<void> {
    const actorName = await this.auditActorName(user.id);
    const payload = { ...data, vendorId: v.id, merchantName: v.nameAr, actorId: user.id, actorName, viaTeamMember: actorKind === 'team' };
    if (actorKind !== 'owner' && v.ownerId !== user.id) {
      await this.notify(v.ownerId, 'payment', titleAr,
        actorKind === 'team'
          ? `موظفك «${actorName ?? ''}» ${bodyAr}`
          : `«${actorName ?? 'إدارة المنصة'}» ${bodyAr}`, payload);
    }
    const perms = data.bookingId
      ? ['bookings.view', 'bookings.confirm_payment']
      : ['orders.confirm_payment'];
    await this.notifyVendorTeamWithPerm(v, perms, 'payment', titleAr,
      actorKind === 'team'
        ? `موظف «${actorName ?? ''}» ${bodyAr} في نشاط «${v.nameAr}»`
        : `${bodyAr} في نشاط «${v.nameAr}»`,
      payload, user.id);
  }
  /** فكرة 1 — إشعارات الشغل المزدوجة: حدث شغل عند نشاط (طلب/حجز/
   *  إيصال جديد) يوصل التاجر (موجود أصلًا) وموظفينه النشطين اللي
   *  معاهم صلاحية الشغل ده معًا — بلا تكرار لصاحب النشاط نفسه.
   *  نوع payment/order/booking: order/booking تتمسّخ للمالك عبر
   *  mirrorOwners، فبنحط actorId=المالك عشان النسخة ما تتكررش. */
  private async notifyVendorTeamWithPerm(
    vendor: Vendor, perm: string | string[], type: string, titleAr: string,
    bodyAr: string, data: Record<string, unknown>, excludeUserId?: string,
  ): Promise<void> {
    try {
      const perms = Array.isArray(perm) ? perm : [perm];
      const rows = await this.ds.getRepository(VendorTeamMember).find({
        where: { vendorId: vendor.id },
      });
      for (const row of rows) {
        if (row.userId === vendor.ownerId) continue;
        if (!teamMembershipActive(row)) continue;
        if (excludeUserId && row.userId === excludeUserId) continue;
        let granted = false;
        for (const x of perms) {
          if (await teamRowGrantsWithToggles(this.ds, row, x)
            && resourceScopeAllows(row.resourceScopes, x,
              typeof data.resourceId === 'string' ? data.resourceId : null)) {
            granted = true; break;
          }
        }
        if (!granted) continue;
        await this.notify(row.userId, type, titleAr, bodyAr,
          { ...data, vendorId: vendor.id, merchantName: vendor.nameAr, actorId: vendor.ownerId });
      }
    } catch { /* إشعار الموظف جهد إضافي — فشله ما يكسرش الحدث */ }
  }
  /** R4-D412 — حدث شغل عند نشاط: صاحب النشاط (لو مش هو الفاعل ولسه
   *  ما أخدش نسخته الصريحة) + موظفوه أصحاب صلاحية الحدث باستبعاد
   *  الفاعل. لا مرآة فاعل ولا ازدواج: نسخة الفريق actorId=الصاحب
   *  فلا تتمسّخ له فوق نسخته، والفاعل نفسه مستبعد من الفريق. */
  private async notifyOwnerAndTeam(
    vendor: Vendor, perm: string | string[], type: string, titleAr: string,
    bodyAr: string, data: Record<string, unknown>, actorId?: string,
    ownerAlreadyNotified = false,
  ): Promise<void> {
    if (!ownerAlreadyNotified && actorId !== vendor.ownerId) {
      await this.notify(vendor.ownerId, type, titleAr, bodyAr,
        { ...data, vendorId: vendor.id, merchantName: vendor.nameAr, actorId: actorId ?? null });
    }
    await this.notifyVendorTeamWithPerm(vendor, perm, type, titleAr, bodyAr,
      { ...data, realActorId: actorId ?? null }, actorId);
  }
  /** R4-D413 — نسخة شركة المندوب عن خطوة مندوبها: صريحة من
   *  companyId (لا مرآة من نسخة الفاعل). تُتخطى لو صاحب الشركة هو
   *  المندوب نفسه أو أخد نسخته بصفة تانية (تاجر الطلب/عميله —
   *  excludeUserIds). الحر بلا شركة = بلا نسخة. فشلها معزول. */
  private async notifyCourierCompany(
    courierId: string | null | undefined, titleAr: string, bodyAr: string,
    data: Record<string, unknown>, excludeUserIds: string[] = [],
  ): Promise<void> {
    try {
      if (!courierId) return;
      const courier = await this.couriers.findOne({ where: { id: courierId } });
      if (!courier?.companyId) return;
      const company = await this.ds.getRepository(DeliveryCompany)
        .findOne({ where: { id: courier.companyId } });
      const ownerId = company?.ownerUserId ?? null;
      if (!ownerId || ownerId === courier.userId || excludeUserIds.includes(ownerId)) return;
      const courierName = await this.customerNameOf(courier.userId);
      await this.notify(ownerId, 'delivery', titleAr,
        `مندوبك «${courierName ?? 'مسؤول التوصيل'}»: ${bodyAr}`,
        { ...data, courierId: courier.id, courierName, actorId: courier.userId });
    } catch { /* نسخة الشركة جهد إضافي — فشلها ما يكسرش الخطوة */ }
  }
  private async employeeMayReadVendor(user: AuthedUser, vendorId: string | null, viewPerm: string): Promise<boolean> {
    if (!vendorId) return false;
    if (user.role === 'admin') return true;
    if (await this.teamMemberHasPerm(user.id, vendorId, viewPerm)) return true;
    const eff = await effectivePermissions(this.ds, user);
    if (eff.permissions.includes('*')) return true;
    // Team L (provenance): the view code must come from the explicit
    // custom-role grant, not the customer/vendor base union.
    return staffMayAccessVendor(eff, vendorId, viewPerm);
  }
  /** Refund loop (2026-12-08) — موظف مخوّل يلغي طلب/حجز مدفوع:
   *  نفس قاعدة القراءة (F16) لكن بصلاحية الإجراء: صلاحياته الفعلية
   *  (من قاعدة البيانات) تشمل الصلاحية المطلوبة، ونطاقه
   *  (scopeVendorId) يطابق التاجر أو هو موظف منصة بلا نطاق يحمل
   *  دورًا مخصّصًا. المالك يمنح الصلاحية من لوحة الأدوار. (الاسم
   *  عام — نفس الفحص بيخدم الإلغاء وإعادة الجدولة وغيرهما.) */
  private async employeeMayActOnVendor(user: AuthedUser, vendorId: string | null, perm: string): Promise<boolean> {
    if (!vendorId) return false;
    if (user.role === 'admin') return true;
    if (await this.teamMemberHasPerm(user.id, vendorId, perm)) return true;
    const eff = await effectivePermissions(this.ds, user);
    if (eff.permissions.includes('*')) return true;
    return staffMayAccessVendor(eff, vendorId, perm);
  }
  /** فكرة 1 (تحقق مالي 2026-12-10): تسوية الاسترداد فعل جانب تاجر
   *  بصلاحية refunds.cash_proof الصريحة — صاحب النشاط أو المالك أو
   *  موظف النشاط صاحب الصلاحية. كانت الخدمة تقفلها على صاحب النشاط
   *  بس رغم إن الصلاحية قابلة للمنح والحارس بيعدّيها. */
  private async assertRefundSettlementActor(r: { vendorId: string; userId?: string }, user: AuthedUser, what: string) {
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (!v) throw new ForbiddenException(what);
    // تعارض مصالح (خيارات الموظفين 2026-12-15): موظف النشاط ما
    // يسوّيش استرداده هو (حجز كاش/إثبات دفع لنفسه) بصلاحية
    // مفوَّضة — صاحب النشاط أو مالك المنصة أو موظف تاني. صاحب
    // النشاط نفسه ومالك المنصة أصحاب قرار أصلًا.
    if (r.userId && r.userId === user.id && v.ownerId !== user.id && user.role !== 'admin') {
      throw new ForbiddenException('ماينفعش تسوّي استردادك أنت بصلاحية موظف — ده لصاحب النشاط أو موظف تاني');
    }
    // تجميد النشاط: تسوية استرداد جانب تاجر (إثبات كاش/حجز/فك/إثبات
    // دفع) قراءة فقط للتاجر وفريقه وقت التجميد؛ المالك وموظف المنصة
    // المخوّل مستثنيان — العميل ما يتحبسش فلوسه عند نشاط مجمّد.
    const vendorSide = v.ownerId === user.id
      || await this.teamMemberHasPerm(user.id, r.vendorId, 'refunds.cash_proof');
    if (vendorSide) assertActivityNotFrozen(v, user.role === 'admin');
    if (v.ownerId === user.id || user.role === 'admin') return v;
    // تعارض مصالح: موظف ما يسوّيش استرداده هو (حجز/إثبات كاش) بصلاحيته.
    if (r.userId && r.userId === user.id) {
      throw new ForbiddenException('مينفعش تسوّي استردادك انت بصلاحية الموظف — لازم صاحب النشاط أو موظف تاني');
    }
    if (await this.employeeMayActOnVendor(user, r.vendorId, 'refunds.cash_proof')) return v;
    throw new ForbiddenException(what);
  }
  /** إشعار مزدوج: صاحب النشاط يعرف إن موظفه سوّى استردادًا،
   *  وباقي موظفي refunds.view يعرفون الخطوة (R4-D412 — كل
   *  الاسترداد كان صفرًا لهم). الفاعل بلا نسخة. */
  private async notifyVendorOwnerOfSettlement(v: Vendor,
    user: AuthedUser, titleAr: string, bodyAr: string, data: Record<string, unknown>) {
    if (user.id !== v.ownerId) {
      await this.notify(v.ownerId, 'refund', titleAr, bodyAr,
        { ...data, vendorId: v.id, merchantName: v.nameAr, actorId: user.id });
    }
    await this.notifyVendorTeamWithPerm(v, 'refunds.view', 'refund', titleAr,
      `${titleAr} في نشاط «${v.nameAr}»`, { ...data, realActorId: user.id }, user.id);
  }
  /** R4-D412 — نسخة خطوة استرداد لموظفي refunds.view (الصاحب
   *  أخد نسخته الصريحة في موضعها؛ الفاعل مستبعد). */
  private async notifyRefundTeam(
    vendorId: string | null | undefined, titleAr: string, bodyAr: string,
    data: Record<string, unknown>, actorId?: string,
  ): Promise<void> {
    if (!vendorId) return;
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) return;
    await this.notifyVendorTeamWithPerm(v, 'refunds.view', 'refund', titleAr, bodyAr,
      { ...data, realActorId: actorId ?? null }, actorId);
  }
  /** F16 — قراءة المنصة الكاملة لموظف بلا نطاق: حامل دور موظفين مخصّص
   *  (customRoleId) بلا scopeVendorId، وصلاحياته الفعلية تشمل صلاحية
   *  القراءة، يقرأ صفوف المنصة كلها — نفس قاعدة عدّادات لوحة المعلومات
   *  (GET /admin/reports/dashboard-counters) التي تحسب «الكل» لحاملي
   *  القراءة بلا نطاق، وإلا بقي تبويب «الطلبات والحجوزات» فارغًا لهم
   *  بينما العدّاد يعرض أرقام المنصة. هذا مقيّد بالصلاحية وبالدور
   *  المخصّص معًا، لا التفاف blanket مثل تجاوز employeeId الذي أزالته
   *  R35 (D-62): بلا صلاحية القراءة لا يُقرأ شيء، وبلا دور مخصّص يبقى
   *  العميل/التاجر على قاعدة صفوفه هو. ذو النطاق يبقى داخل نطاقه. */
  private async unscopedStaffMayReadAll(user: AuthedUser, viewPerm: string): Promise<boolean> {
    // Team L (HIGH, staff provenance): role-less active employees used
    // to read ALL orders/bookings/refunds (customer PII) because the
    // customer base carries orders.view and an Employee record was
    // treated as a platform-read grant. Now only an explicit,
    // unscoped custom-role grant of the view code reads platform-wide
    // (staffMayReadAll); scoped holders stay in scope, everyone else
    // reads own/vendor/team rows via the other branches.
    const eff = await effectivePermissions(this.ds, user);
    if (eff.permissions.includes('*')) return true;
    return staffMayReadAll(eff, viewPerm);
  }
  /** R35 (D-62) — vendor ids this caller may read business rows for:
   *  vendors he owns, plus his scope vendor when his effective
   *  permissions include the view permission. Role-column free, so a
   *  courier-role user who owns a business sees that business's rows. */
  private async readableVendorIds(user: AuthedUser, viewPerm: string): Promise<string[]> {
    const mine = await this.vendors.find({ where: { ownerId: user.id } });
    const ids = mine.map((v) => v.id);
    const eff = await effectivePermissions(this.ds, user);
    // Team L: scope counts only with the view code granted by the
    // custom role itself (effectivePermissions already nulls a scope
    // that has no valid custom role behind it).
    if (eff.scopeVendorId && (eff.permissions.includes('*') || (eff.customRolePermissions ?? []).includes(viewPerm)) && !ids.includes(eff.scopeVendorId)) {
      ids.push(eff.scopeVendorId);
    }
    // Round-2 audit B-1: vendors the caller serves as an ACTIVE team
    // member with this view permission (vendor-scoped, never platform-wide).
    const teamRows = await this.ds.getRepository(VendorTeamMember).find({
      where: { userId: user.id },
    });
    for (const row of teamRows) {
      if (!ids.includes(row.vendorId) && teamMembershipActive(row) && !teamRowDenies(row, viewPerm) && !teamRowDenies(row, null)
        && await teamOptionEnabled(this.ds, row.vendorId, user.id, viewPerm, teamRowGrants(row, viewPerm))) {
        ids.push(row.vendorId);
      }
    }
    return ids;
  }

  /** Owner-only hard delete (fix round 3, 2026-11-28, F6): the owner can
   *  delete ANYTHING, even a confirmed order. The DB role is checked
   *  here (not just the JWT claim, which can be stale) so no custom role
   *  that somehow holds the permission can delete. */
  private async assertOwner(user: AuthedUser, ...granted: string[]) {
    await assertOwnerOrGranted(this.ds, user, granted);
  }

  /** Platform-delegate gate (Ahmed owner-control 2026-12-15): the
   *  DB-role owner, OR an UNSCOPED custom-role holder whose role
   *  itself carries EVERY route code. Provenance matters here:
   *  orders/bookings.confirm_payment and deliveries.assign are in
   *  the vendor BASE, so a plain effective-permissions check would
   *  let any vendor resolve his own receipt dispute / assign any
   *  delivery platform-wide. A scoped merchant employee is likewise
   *  not a platform delegate. Returns true for the DB owner (the
   *  self-dealing exemption), false for a delegate. */
  private async assertPlatformDelegate(
    user: AuthedUser, codes: string[], message: string,
  ): Promise<boolean> {
    const caller = await this.users.findOne({ where: { id: user.id } });
    if (caller?.role === 'admin') return true;
    const eff = await effectivePermissions(this.ds, user);
    if (eff.permissions.includes('*')) return true;
    if (eff.customRoleId && !eff.scopeVendorId
      && codes.every((c) => (eff.customRolePermissions ?? []).includes(c))) {
      return false;
    }
    throw new ForbiddenException(message);
  }

  /** A delegate never judges his own money: not the customer who
   *  disputed, not the owner of the vendor in the dispute. The DB
   *  owner is exempt (he is the principal). */
  private async assertDelegateNotParty(
    user: AuthedUser, isOwner: boolean,
    partyUserIds: (string | null | undefined)[], vendorId: string | null | undefined,
  ): Promise<void> {
    if (isOwner) return;
    if (partyUserIds.some((id) => !!id && id === user.id)) {
      throw new ForbiddenException('ماينفعش تحسم نزاعك أنت بصلاحية مفوَّضة — ده لمالك المنصة أو موظف تاني');
    }
    if (vendorId) {
      const v = await this.vendors.findOne({ where: { id: vendorId } });
      if (v?.ownerId === user.id) {
        throw new ForbiddenException('ماينفعش تحسم نزاع نشاطك أنت بصلاحية مفوَّضة — ده لمالك المنصة أو موظف تاني');
      }
    }
  }

  /** R35 courier fix (S9-D8) + R36 (Decision 9) — the ONE full
   *  delivery address rendering for every vendor/courier view: the
   *  address parts (formatAddressAr — street + building + floor +
   *  apartment + area + city + governorate) PLUS the customer phone.
   *  The courier pool, the enriched delivery and the vendor's order
   *  read (presentOrder) all use this method, so vendor and courier
   *  always see the same complete address. The old code stored
   *  «street, area» only and dropped the rest, so the courier could
   *  not find the door. */
  private formatDeliveryAddress(addr: Address | null | undefined): string | undefined {
    if (!addr) return undefined;
    const base = formatAddressAr(addr) ?? '';
    // R61 — the legacy placeholder is not a reachable number: never
    // render it in the address line the vendor/courier reads.
    const phone = realPhone(addr.phone) ? ` — هاتف: ${realPhone(addr.phone)}` : '';
    return base || phone ? `${base}${phone}` : undefined;
  }

  /** Attach order/vendor/courier display fields to a delivery — the pool,
   *  vendor and courier screens need the order number, vendor name and
   *  total without a second round-trip (and the courier may NOT read the
   *  order itself: GET /orders/:id is scoped to customer/vendor/admin).
   *  Fix round 14: a NEAR group job also carries every member order
   *  (groupOrderIds / groupOrderNumbers / groupVendorNames) and
   *  isMultiMerchant, so the pool shows ONE job for the whole checkout. */
  private async enrichDelivery(d: Delivery, revealDeliveryCode = false) {
    const groupIds = d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId];
    const o = d.orderId ? await this.orders.findOne({ where: { id: d.orderId } }) : null;
    const groupOrders = groupIds.length > 1
      ? await this.orders.find({ where: groupIds.map((id) => ({ id })) })
      : (o ? [o] : []);
    const groupVendors = groupOrders.length
      ? await this.vendors.find({ where: [...new Set(groupOrders.map((g) => g.vendorId).filter((x): x is string => !!x))].map((id) => ({ id })) })
      : [];
    const vById = new Map(groupVendors.map((v) => [v.id, v]));
    const v = o ? vById.get(o.vendorId ?? '') ?? await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } }) : null;
    const c = d.courierId ? await this.couriers.findOne({ where: { id: d.courierId } }) : null;
    const cu = c ? await this.users.findOne({ where: { id: c.userId } }) : null;
    // Fix round 16 (R-33): the pool payload carried no customer field at
    // all, so the courier task row could only show the generic fallback
    // «صاحب الطلب». The order's user is the customer — load him here so
    // every delivery listing (pool, courier's own tasks, vendor's list,
    // owner's list — all go through enrichDelivery) carries his name.
    const orderUser = o ? await this.users.findOne({ where: { id: o.userId } }) : null;
    // جولة إصلاح تدقيق الأدوار (F17) — عرض الأجرة: مهمة مخزنة بأجرة 0
    // (من طلب استلام قديم أو بذرة قديمة) تُعرض بأجرة طلبها
    // (cashOnDeliveryFee/deliveryFee — 15 داخل المدينة) بدل الصفر،
    // بلا تعديل للصف المخزن (لا هجرة بيانات بلا مراجعة).
    const storedFee = Number(d.fee ?? 0);
    const orderFee = o ? Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0) : 0;
    const displayFee = storedFee > 0 ? storedFee : orderFee;
    // Finish-line DATA (F17 legacy rows) — why the old fallback still
    // showed 0 on the seven seed tasks: they are PICKUP orders
    // confirmed before the F17 fix, so BOTH the stored fee and the
    // order's fee are genuinely 0 — there is no "real fee" to fall
    // back to, and a pickup needs no courier at all. The row is
    // therefore flagged isPickup (the pool filters it out; owner /
    // vendor lists render «استلام» instead of «أجر 0») rather than
    // inventing a fee. A task whose order is gone entirely (o null)
    // likewise carries no fee to display.
    const isPickup = o?.deliveryType === 'pickup';
    // R35 courier fix (S10/S9-D8): the delivery row's stored address
    // used to be «street, area» only. Resolve the order's chosen
    // address fresh here so every listing carries the FULL address
    // (building/floor/apartment/phone) even for jobs created before
    // the fix, when only the truncated string was stored.
    const addr = o?.addressId ? await this.addresses.findOne({ where: { id: o.addressId } }) : null;
    const fullAddress = this.formatDeliveryAddress(addr) ?? d.deliveryAddress ?? null;
    // بطاقة مهمة المندوب + قفل القبول (أحمد 2026-12-08): وقت الجاهزية
    // ونافذة الاستلام — يُحسبان من readyAt المخزنة على المهمة. القبول
    // قبل الجاهزية مسموح، فالبطاقة لازم تعرض الانتظار بوضوح («جاهز بعد
    // X دقيقة / الساعة HH:MM») حتى يقبل المندوب وهو يعرف قدامه قد إيه.
    const readyAtMs = d.readyAt ? new Date(d.readyAt).getTime() : null;
    const readyInMinutes = readyAtMs == null ? null : Math.max(0, Math.ceil((readyAtMs - Date.now()) / 60000));
    const pickupWindowEnd = readyAtMs != null && d.pickupWindowMinutes != null
      ? new Date(readyAtMs + d.pickupWindowMinutes * 60000) : null;
    // الموقع الحي يظهر أثناء المهمة النشطة فقط (انظر courierLat تحت).
    const livePositionVisible = d.status === 'accepted' || d.status === 'picked_up' || d.status === 'on_way';
    return {
      ...d,
      // بطاقة مهمة المندوب — الجاهزية ونافذة الاستلام + لقطتا وقت
      // التجهيز والنافذة الساريتين على المهمة (انظر أعلاه).
      readyAt: d.readyAt ?? null,
      readyInMinutes,
      pickupWindowMinutes: d.pickupWindowMinutes ?? null,
      pickupWindowEnd,
      // رقم المندوب — يظهر للعميل والتاجر في سياق طلبهم فقط (قوائمهم
      // مقيّدة بطلباتهم أصلًا؛ المجمّع لا يعرض مهمة مسندة إلا لصاحبها).
      courierPhone: realPhone(cu?.phone) ?? null,
      // كود تأكيد التسليم: القيمة نفسها لا تظهر إلا للعميل صاحب الطلب
      // (revealDeliveryCode — تُمرَّر true من myOrderDeliveries فقط)؛
      // كل القراءات الأخرى تحمل deliveryCodeSet (هل يوجد كود فعّال).
      deliveryCodeSet: deliveryCodeActive(d),
      deliveryCode: revealDeliveryCode && deliveryCodeActive(d) ? (d.deliveryCode ?? null) : null,
      // كود مقفل بعد استنفاد المحاولات — يظهر للمالك ليفك القفل.
      deliveryCodeLocked: !!d.deliveryCodeLockedAt,
      // بانتظار كود العميل: المندوب ضغط «تم التسليم» والسيستم ينتظر
      // الكود من العميل قبل تأكيد التسليم.
      handoverPending: !!(d.handoverRequestedAt && d.status === 'on_way'),
      // F17 — الأجرة المعروضة (انظر أعلاه): المخزن 0 يُستبدل عرضًا
      // بأجرة الطلب؛ الصف المخزن نفسه لا يُمس.
      fee: displayFee,
      // Finish-line DATA (F17 legacy rows) — pickup flag + order
      // delivery type, so the pool can drop pickup jobs and the
      // owner/vendor lists can render «استلام» instead of «أجر 0».
      // payableTotal is the same all-in number the finance report
      // shows for the order (items after discount + cash fee).
      isPickup,
      deliveryType: o?.deliveryType ?? null,
      payableTotal: o ? round2(Number(o.total) + displayFee) : null,
      deliveryAddress: fullAddress,
      deliveryAddressDetails: addr ? {
        label: addr.label ?? null, street: addr.street ?? null,
        building: addr.building ?? null, floor: addr.floor ?? null,
        apartment: addr.apartment ?? null, area: addr.area ?? null,
        city: addr.city ?? null, governorate: addr.governorate ?? null,
        phone: addr.phone ?? null,
      } : null,
      customerPhone: realPhone(orderUser?.phone) ?? null,
      // R61 — deliveryPhone: the order's explicit recipient number
      // first (covers jobs created before R61, whose stored delivery
      // row predates it), then the job's stored phone, then the
      // chosen address's phone, then the account phone. The legacy
      // placeholder counts as missing at every step (realPhone).
      deliveryPhone: realPhone(o?.deliveryPhone) ?? realPhone(d.deliveryPhone) ?? realPhone(addr?.phone) ?? realPhone(orderUser?.phone) ?? null,      orderNumber: o?.orderNumber ?? null,
      vendorName: v?.nameAr ?? null,
      vendorId: o?.vendorId ?? null,
      // «اطلب أي حاجة» — الطلب المفتوح بلا تاجر: نص الطلب واسم المحل
      // والمبلغ اللي دفعه المندوب يركبوا على صف المهمة (المجمّع +
      // تتبع العميل + لوحة المالك)، عشان المندوب يعرف هيشتري إيه
      // ومنين، والعميل يشوف المبلغ قبل التسليم. payableTotal هو
      // نفسه الكاش المستحق (ثمن الحاجة + الأجرة الثابتة).
      isOpenRequest: !!o?.isOpenRequest,
      openRequestText: o?.openRequestText ?? null,
      shopName: o?.shopName ?? null,
      purchaseAmount: o?.purchaseAmount != null ? Number(o.purchaseAmount) : null,
      purchaseReceiptPhotoUrl: o?.purchaseReceiptPhotoUrl ?? null,
      cashTotalDue: o?.isOpenRequest
        ? cashTotalDue(o.purchaseAmount != null ? Number(o.purchaseAmount) : null, displayFee)
        : null,
      total: o ? Number(o.total) : null,
      paymentMethod: o?.paymentMethod ?? null,
      customerName: orderUser?.fullName ?? null,
      customerId: o?.userId ?? null,
      courierName: cu?.fullName ?? null,
      // DESIGN216 tracking: affiliation is visible to the customer on
      // his own order (company name or «حر») — same label rule as the
      // vendor courier list; null only when no courier is assigned.
      courierCompany: c?.company?.trim() ? c.company.trim().replace(/^شركة\s+/, '').trim() : null,
      courierAffiliationLabel: c
        ? (c.company?.trim() ? `شركة ${c.company.trim().replace(/^شركة\s+/, '').trim()}` : 'حر')
        : null,
      paymentStatus: o?.paymentStatus ?? null,
      // R35 (D5): live-location truth on the delivery row — the vendor
      // sees whether the assigned courier is sharing a live position
      // (accept deliberately proceeds without one, R15 — but the
      // vendor must SEE that, not discover it later). Fresh = reported
      // inside the F17 10-minute window.
      // جولة 1 فريق 5 (مندوب حر): الموقع الحي للمهمة النشطة بس
      // (accepted/picked_up/on_way — نفس نافذة العرض في الواجهة).
      // قبل الإصلاح كان صف المهمة المسلَّمة/الملغاة يفضل كاشفًا
      // إحداثيات المندوب الحالية للعميل السابق للأبد، فيقدر يتبّعه
      // وهو بيوصّل لغيره. بعد انتهاء المهمة: لا إحداثيات ولا وقت.
      courierHasLocation: !!(livePositionVisible && c && c.lat != null && c.lng != null),
      courierHasFreshLocation: !!(livePositionVisible && c && c.lat != null && c.lng != null && c.lastLocationAt
        && new Date(c.lastLocationAt).getTime() >= Date.now() - FRESH_LOCATION_MINUTES * 60 * 1000),
      // R35 (S5-D6): the courier's ACTUAL live position, for the
      // customer tracking tab (and the vendor/owner rows) — the free
      // route: numbers only; the frontend turns them into an official
      // Google Maps link, no key, no in-app map (D-09 holds the
      // schematic). Null when the courier shares nothing — never a
      // fabricated pin. Decimal columns come back as strings from
      // Postgres, so coerce with Number() (same trap as delivery-math).
      courierLat: livePositionVisible && c && c.lat != null ? Number(c.lat) : null,
      courierLng: livePositionVisible && c && c.lng != null ? Number(c.lng) : null,
      courierLastLocationAt: livePositionVisible ? (c?.lastLocationAt ?? null) : null,
      groupOrderIds: groupIds,
      groupOrderNumbers: groupOrders.map((g) => g.orderNumber),
      groupVendorNames: [...new Set(groupOrders.map((g) => vById.get(g.vendorId ?? '')?.nameAr).filter(Boolean))],
      isMultiMerchant: groupOrders.length > 1,
    };
  }
  private async enrichDeliveries(list: Delivery[], revealDeliveryCode = false) {
    const rows = await Promise.all(list.map((d) => this.enrichDelivery(d, revealDeliveryCode)));
    // إثبات التسليم base64 خارج قوائم التوصيل (علم وجود بس).
    return rows.map((r) => slimHeavyFields(r as unknown as Record<string, unknown>,
      { proofImageUrl: 'hasProofImage' }) as typeof r & { hasProofImage: boolean });
  }

  private async notify(userId: string, type: string, titleAr: string, bodyAr: string, data: Record<string, unknown> = {}) {
    // تجميد النشاط (أحمد 2026-12-11): إشعارات النشاط تتكتم عن
    // التاجر المجمّد وفريقه — المستحقات والتجميد/فكه بس اللي توصل،
    // وإشعاراته كعميل عادي توصل عادي.
    if (await shouldSuppressFrozenNotification(this.ds, userId, type, data)) return;
    // F32 RTL: isolate LTR tokens (order/refund/booking codes, phones,
    // emails) inside the Arabic notice so the bell renders them in order.
    titleAr = isolateLtrAr(titleAr);
    bodyAr = isolateLtrAr(bodyAr);
    // FINISH-LINE (notifications-audit — fill-test sender labels):
    // the bell's «من:» line is rendered from data, and the old
    // call sites never named the SENDER — so the frontend fell back
    // to mirror lookups that named the WRONG person (a customer's own
    // order notice read «من: <his own name>», a booking notice read
    // «من: <the vendor owner>» for the same kind of event). Derive
    // the sender here, once, from data the call sites already carry:
    // a notice TO the customer is FROM the merchant; any other notice
    // carrying a customerName is FROM that customer. An explicit
    // data.senderName (courier accept, ticket, …) always wins.
    const d: Record<string, unknown> = { ...data };
    if (d.senderName == null) {
      if (d.customerId != null && String(d.customerId) === String(userId) && d.merchantName) d.senderName = d.merchantName;
      else if (d.customerName) d.senderName = d.customerName;
      // Many customer notices carry merchantName but no customerId
      // (booking created, payment confirmed, refund approved, …) —
      // the customerId rule above cannot fire for them. Fall back to
      // the vendor row: anyone who is NOT the vendor owner hears the
      // notice FROM the merchant (the customer, and the admins).
      // Best-effort: a failed lookup leaves the row sender-less and
      // the frontend falls back as before — it must never fail the
      // order transition that called notify.
      else if (d.merchantName && d.vendorId) {
        try {
          const _snV = await this.vendors.findOne({ where: { id: String(d.vendorId) } });
          if (_snV && String(_snV.ownerId) !== String(userId)) d.senderName = d.merchantName;
          // R4-D448: صاحب النشاط نفسه لا يسمع «من: نشاطه» — المنصة هي المرسل.
          else if (_snV) d.senderName = 'ديرب نجم';
        } catch { /* sender stays unset; frontend fallback applies */ }
      }
    }
    const _prep = prepareNotification(userId, type, titleAr, bodyAr, d);
    titleAr = _prep.titleAr; bodyAr = _prep.bodyAr;
    // R4-D454 + notification-copy (train 14): prepare first, then stamp
    // the event identity on the PREPARED data, and save that stamped
    // data — neither side alone (copy-only loses dedup, stamp-only
    // loses sender/destination cleaning).
    await stampNotificationEventKey(this.ds, type, _prep.data);
    await this.notifications.save(this.notifications.create({ userId, type, titleAr, bodyAr, data: _prep.data }));
    // R60 (D3) — every bell row ALSO gets a best-effort web push, so
    // the vendor/customer is pinged outside the app. Failure isolation
    // is MANDATORY: a push failure — including unconfigured VAPID
    // (sendToUser throws 503 push-not-configured) — must NEVER fail
    // the order transition that called notify. Swallow everything.
    // R60+R62 — same-order/booking updates share one tag (order-<id> /
    // booking-<id>) so a newer one replaces the older on the device;
    // events with no order/booking get R62's fresh unique tag.
    const oid = data.orderId != null ? String(data.orderId) : '';
    const bid = data.bookingId != null ? String(data.bookingId) : '';
    const tag = oid ? `order-${oid}` : bid ? `booking-${bid}` : undefined;
    try {
      await this.push.sendToUser(userId, { title: titleAr, body: bodyAr, url: _prep.url, tag });
    } catch {
      // Best-effort only: the bell row above is the durable record.
    }
    // تنبيهات واتساب (Ahmed 2026-12-08 22:33) — نفس قاعدة الإشعارات:
    // كل طرف يتنبّه بكل ما يخصه، والقناة مغلقة افتراضيًا (زرّا
    // تفعيل/عدم تفعيل في لوحة المالك). best-effort مثل الـ push:
    // مغلق/غير متربط/بلا رقم = تخطٍّ صامت، وأي فشل يُبتلع.
    try {
      await this.whatsapp.sendNotification(userId, titleAr, bodyAr);
    } catch {
      // Best-effort only: the bell row above is the durable record.
    }
    // إشعارات مزدوجة (فكرة 2 — أحمد 2026-12-10): إشعار شغل لموظف/
    // مندوب تابع يروح نسخة منه لشركته/التاجر بتاعه معًا، من غير
    // تكرار لنفس الشخص ولا لنفس الحدث عند نفس الشركة. النسخة
    // نفسها ما تتمسّخش (mirroredForUserId) وأي فشل يُبتلع.
    try {
      // R4-D454: الحساب والكتم مركزيان في company-notify (دور
      // المستلم + نطاق النشاط + هوية الحدث لا العنوان).
      await dispatchWorkMirror(this.ds, this.notifications,
        (uid, t, title, body, data) => this.notify(uid, t, title, body, data),
        userId, type, titleAr, bodyAr, _prep.data);
    } catch { /* best-effort — الأصلي وصل خلاص */ }
  }

  /** Fix round 16 (R-33 / W-REP): order/booking/receipt/delivery events
   *  used to notify only the vendor owner (or nobody at all), so the
   *  owner's bell held ZERO notifications for them — an order + 3
   *  bookings created nothing the owner could see. The owner (every
   *  active admin) gets the same named notification; ids in `skip`
   *  (e.g. a vendor owner who is also an admin) are not notified twice. */
  private async notifyAdmins(type: string, titleAr: string, bodyAr: string, data: Record<string, unknown> = {}, skip: string[] = []) {
    const admins = await this.users.find({ where: { role: 'admin', status: 'active' } });
    for (const a of admins) {
      if (skip.includes(a.id)) continue;
      await this.notify(a.id, type, titleAr, bodyAr, data);
    }
  }

  /** FINISH-LINE (notifications-audit): a delivered order told NOBODY
   *  — the customer waiting for it, the vendor, and the owner all
   *  learned nothing (setOrderStatus 'delivered' and the courier's
   *  setDeliveryStatus both flipped the status silently). One notice
   *  per delivered order: the customer (always), the vendor owner
   *  (unless he marked it delivered himself), every active admin
   *  (unless an admin marked it, or the vendor owner is also admin). */
  private async notifyOrderDelivered(o: Order, actor?: AuthedUser) {
    const merchantName = await this.merchantNameOf(o.vendorId);
    // «اطلب أي حاجة»: الطلب المفتوح بلا تاجر (vendorId null) — البحث
    // بـ IsNull() يطابق لا شيء ويرجع null، بلا وصول لـ Postgres بقيمة
    // null (TypeORM لا يقبل null في where). نفس النمط في كل بحث عن
    // تاجر بمعرّف قد يكون null في هذا الملف.
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    const data = { orderId: o.id, customerId: o.userId, merchantName, vendorId: o.vendorId };
    await this.notify(o.userId, 'order', 'تم توصيل طلبك', `وصل طلبك ${o.orderNumber} من «${merchantName ?? 'النشاط'}» — شكرًا لثقتك`, data);
    if (v && actor?.id !== v.ownerId) {
      await this.notify(v.ownerId, 'order', 'تم توصيل الطلب', `تم توصيل الطلب ${o.orderNumber} للعميل — اكتمل التوصيل`, data);
    }
    await this.notifyAdmins('order', 'تم توصيل طلب', `تم توصيل الطلب ${o.orderNumber} — النشاط: «${merchantName ?? ''}»`, data, [
      ...(v ? [v.ownerId] : []),
      ...(actor?.role === 'admin' ? [actor.id] : []),
    ]);
    // R4-D412: موظف الطلبات/التوصيل يعرف اكتمال توصيل نشاطه.
    if (v) {
      await this.notifyVendorTeamWithPerm(v, ['orders.view', 'deliveries.view'], 'order',
        'تم توصيل الطلب', `تم توصيل الطلب ${o.orderNumber} للعميل — اكتمل التوصيل في نشاط «${v.nameAr}»`,
        { ...data, realActorId: actor?.id ?? null }, actor?.id);
    }
  }

  /** Fix round 15 (B-03 — same pattern as the round-14 B6 ticket fix):
   *  every order/payment/booking/delivery/ad notification carries the
   *  PERSON in the body AND in `data`, so the UI renders a person line
   *  without a mirror lookup. customerName = the ordering customer's
   *  account name; merchantName = the business nameAr. Null when the
   *  row is gone — the body then falls back to the bare wording. */
  private async customerNameOf(userId: string | null | undefined): Promise<string | null> {
    if (!userId) return null;
    const u = await this.users.findOne({ where: { id: userId } });
    return u?.fullName ?? null;
  }
  /** Vendor titles + customer honorifics (Ahmed 2026-12-06): the
   *  person behind a user id — name + RECORDED gender (null when
   *  unknown; never inferred from the name). */
  private async customerPersonOf(userId: string | null | undefined): Promise<{ name: string | null; gender: 'male' | 'female' | null }> {
    if (!userId) return { name: null, gender: null };
    const u = await this.users.findOne({ where: { id: userId } });
    return { name: u?.fullName ?? null, gender: normalizeGender(u?.gender) };
  }
  /** Computed profession title for one vendor row (null when the
   *  owner's gender is unknown, the slug is unmapped, or the section
   *  has no personal title). */
  private async vendorTitleOf(v: Vendor | null | undefined): Promise<string | null> {
    if (!v) return null;
    const [owner, cat] = await Promise.all([
      this.users.findOne({ where: { id: v.ownerId } }),
      this.categories.findOne({ where: { id: v.categoryId } }),
    ]);
    return vendorTitleFor(cat?.slug ?? null, normalizeGender(owner?.gender));
  }
  private async vendorTitleForVendorId(vendorId: string | null | undefined): Promise<string | null> {
    if (!vendorId) return null;
    return this.vendorTitleOf(await this.vendors.findOne({ where: { id: vendorId } }));
  }
  /** Bulk version for the list presenters (3 queries for the set). */
  private async vendorTitlesById(vendorIds: string[]): Promise<Map<string, string | null>> {
    const uniq = [...new Set(vendorIds.filter(Boolean))];
    const out = new Map<string, string | null>();
    if (!uniq.length) return out;
    const vendors = await this.vendors.find({ where: uniq.map((id) => ({ id })) });
    const owners = await this.users.find({ where: [...new Set(vendors.map((v) => v.ownerId))].map((id) => ({ id })) });
    const cats = await this.categories.find();
    const ownerById = new Map(owners.map((u) => [u.id, u]));
    const slugById = new Map(cats.map((c) => [c.id, c.slug]));
    for (const v of vendors) {
      out.set(v.id, vendorTitleFor(slugById.get(v.categoryId) ?? null, normalizeGender(ownerById.get(v.ownerId)?.gender)));
    }
    return out;
  }
  private async merchantNameOf(vendorId: string | null | undefined): Promise<string | null> {
    if (!vendorId) return null;
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    return v?.nameAr ?? null;
  }

  /** D5 — free a courier when he has no other active delivery (used by
   *  every path that finishes a delivery: courier marks delivered, the
   *  vendor marks the order delivered, the order is cancelled). The
   *  stored flag used to stay 'busy' when a delivery ended through the
   *  ORDER path, because only the courier's own status endpoint cleared
   *  it. */
  private async freeCourierIfIdle(courierId: string) {
    const c = await this.couriers.findOne({ where: { id: courierId } });
    if (!c) return;
    const stillActive = await this.deliveries.findOne({
      where: [
        { courierId, status: 'accepted' },
        { courierId, status: 'picked_up' },
        { courierId, status: 'on_way' },
      ],
    });
    if (!stillActive && c.availability !== 'available') {
      c.availability = 'available';
      c.availabilitySource = 'delivery';
      await this.couriers.save(c);
    }
  }

  // ---- Fix round 14 (notes 27 + 31): ONE courier for a NEAR group ----
  private vendorPoint(v: Vendor): MerchantPoint {
    return {
      lat: v.lat != null ? Number(v.lat) : null,
      lng: v.lng != null ? Number(v.lng) : null,
      area: v.area ?? v.city ?? null,
    };
  }
  /** The delivery job an order rides on: its own row (orderId = itself)
   *  or, for a non-anchor member of a NEAR group, the group job anchored
   *  at a sibling order. Null when no job exists yet. */
  private async findDeliveryForOrder(o: Order): Promise<Delivery | null> {
    const direct = await this.deliveries.findOne({ where: { orderId: o.id } });
    if (direct) return direct;
    if (!o.deliveryGroupId) return null;
    const siblings = await this.orders.find({
      where: { deliveryGroupId: o.deliveryGroupId, userId: o.userId },
    });
    const sibIds = siblings.filter((s) => s.id !== o.id).map((s) => s.id);
    if (!sibIds.length) return null;
    const ds = await this.deliveries.find({ where: sibIds.map((id) => ({ orderId: id })) });
    return ds.find((d) => (d.groupOrderIds ?? []).includes(o.id)) ?? null;
  }
  /** Fix round 14 (note 27) — FAR-group leg repricing. When a second
   *  merchant confirms into a group that turns out FAR, every member
   *  order's cash fee becomes its own merchant-area leg fee (per-village
   *  table / fixed tiers) — including members confirmed earlier, whose
   *  fee was only the customer-area fee at creation. The job fee follows
   *  the order fee. NEAR groups return early: one trip = one fee, and
   *  the attach logic below owns it. */
  private async repriceGroupLegs(o: Order): Promise<void> {
    if (!o.deliveryGroupId) return;
    const siblings = await this.orders.find({
      where: { deliveryGroupId: o.deliveryGroupId, userId: o.userId },
    });
    const active = siblings.filter((s) => s.status !== 'cancelled');
    if (active.length < 2) return;
    const vendors = await this.vendors.find({
      where: [...new Set(active.map((s) => s.vendorId).filter((x): x is string => !!x))].map((id) => ({ id })),
    });
    const vById = new Map(vendors.map((v) => [v.id, v]));
    const points = active.map((s) => this.vendorPoint(vById.get(s.vendorId ?? '')!));
    // R35 (S12/F-D8): nearness uses the server-owned zone keywords.
    if (allMerchantsNear(points, await this.zoneKeywords())) return;
    for (const s of active) {
      const v = vById.get(s.vendorId ?? '')!;
      const leg = await this.deliveryFeeForRoute(v.area ?? v.city ?? null, s.place ?? o.place);
      if (Number(s.cashOnDeliveryFee ?? 0) !== leg.fee || Number(s.deliveryFee ?? 0) !== leg.fee) {
        s.cashOnDeliveryFee = leg.fee;
        s.deliveryFee = leg.fee;
        await this.orders.save(s);
      }
      const d = await this.deliveries.findOne({ where: { orderId: s.id } });
      if (d && Number(d.fee) !== leg.fee) {
        d.fee = leg.fee;
        await this.deliveries.save(d);
      }
    }
  }
  /** Create the delivery job for a confirmed/accepted order. A NEAR
   *  multi-merchant group joins the job that already exists for the
   *  group (ONE courier, ONE trip, ONE cash fee — the anchor order
   *  already carries it, so this order's cash fee drops to 0); a FAR
   *  merchant, or a first order, gets its own job with its own leg fee. */
  private async createDeliveryForOrder(o: Order, vendor: Vendor): Promise<Delivery | null> {
    // جولة إصلاح تدقيق الأدوار (F17/F32 — القاعدة موثقة في الكود):
    // مهمة التوصيل تُنشأ عند تأكيد الطلب (دفع مؤكد، أو قبول COD)،
    // لا عند إنشائه. وطلب الاستلام (pickup) لا يحتاج مندوبًا أصلًا —
    // كان تأكيد طلب استلام ينشئ مهمة بأجرة 0 في المجمّع (وهذا مصدر
    // مهام البذرة السبع بأجرة 0: طلبات استلام مؤكدة عبر المسار
    // الحقيقي). لا مهمة هنا، وبلا إشعار — العميل يستلم بنفسه.
    if (o.deliveryType === 'pickup') return null;
    await this.repriceGroupLegs(o);
    const addr = o.addressId ? await this.addresses.findOne({ where: { id: o.addressId } }) : null;
    const deliveryAddress = this.formatDeliveryAddress(addr);
    // R61 — the order's explicit recipient number wins; then the
    // chosen address's phone, then the account phone. The legacy
    // placeholder counts as missing at every step (realPhone) so a
    // fake number is never stored on the delivery job.
    const deliveryPhone = realPhone(o.deliveryPhone)
      ?? realPhone(addr?.phone)
      ?? realPhone((await this.users.findOne({ where: { id: o.userId } }))?.phone) ?? undefined;    if (o.deliveryGroupId) {
      const siblings = await this.orders.find({
        where: { deliveryGroupId: o.deliveryGroupId, userId: o.userId },
      });
      const sibIds = siblings.filter((s) => s.id !== o.id).map((s) => s.id);
      if (sibIds.length) {
        const candidates = await this.deliveries.find({ where: sibIds.map((id) => ({ orderId: id })) });
        for (const d of candidates) {
          if (!['pending', 'accepted', 'picked_up', 'on_way'].includes(d.status)) continue;
          const groupIds = d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId];
          if (groupIds.includes(o.id)) return d; // already riding this job
          const groupOrders = await this.orders.find({ where: groupIds.map((id) => ({ id })) });
          const groupVendors = await this.vendors.find({ where: groupOrders.map((g) => g.vendorId).filter((x): x is string => !!x).map((id) => ({ id })) });
          const points = [...groupVendors.map((v) => this.vendorPoint(v)), this.vendorPoint(vendor)];
          // R35 (S12/F-D8): nearness uses the server-owned zone keywords.
          if (allMerchantsNear(points, await this.zoneKeywords())) {
            d.groupOrderIds = [...new Set([...groupIds, o.id])];
            await this.deliveries.save(d);
            // Fix round 15 follow-up (B-R12): the joiner stores no fee
            // at all in a NEAR group — the anchor carries the group's
            // single fee (cashOnDeliveryFee was already zeroed here;
            // deliveryFee now too, so the two fields never disagree).
            o.cashOnDeliveryFee = 0;
            o.deliveryFee = 0;
            await this.orders.save(o);
            return d;
          }
        }
      }
    }
    // بطاقة مهمة المندوب + قفل القبول (أحمد 2026-12-08): لحظة الجاهزية
    // = لحظة إنشاء المهمة (تأكيد الطلب) + وقت تجهيز التاجر. القبول
    // قبلها مسموح؛ «تم الاستلام» قبلها ممنوع. اللقطتان (وقت التجهيز
    // ونافذة الاستلام) تُحفظان على المهمة حتى لو غيّر التاجر إعداداته
    // بعدها. مهمة مجموعة NEAR تنضم لمهمة قائمة فتحتفظ بreadyAt الأصلية.
    const prepMinutes = Math.max(0, Number(vendor.prepMinutes ?? 30) || 0);
    const pickupWindowMinutes = Math.max(0, Number(vendor.pickupWindowMinutes ?? 30) || 0);
    // R3-D301 — deliveries("orderId") is unique: a concurrent confirm
    // that already created the task must never surface as a bare 500
    // here. The loser returns the winner's row and notifies nobody
    // (the winner's notifications already fired).
    let _r16delivery: Delivery;
    try {
      _r16delivery = await this.deliveries.save(this.deliveries.create({
        orderId: o.id, status: 'pending',
        fee: Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0),
        groupOrderIds: [o.id],
        pickupAddress: vendor.nameAr, deliveryAddress, deliveryPhone,
        readyAt: new Date(Date.now() + prepMinutes * 60000),
        prepMinutes, pickupWindowMinutes,
      }));
    } catch (e) {
      const code = (e as { code?: string; driverError?: { code?: string } }).driverError?.code
        ?? (e as { code?: string }).code;
      if (e instanceof QueryFailedError && code === '23505') {
        const existing = await this.deliveries.findOne({ where: { orderId: o.id } });
        if (existing) return existing;
      }
      throw e;
    }
    // Fix round 16 (R-33): a new delivery task notified nobody — the
    // owner only learned of it from the pool. Named notification to the
    // admins (customer + merchant in body AND data, B-03 style). A
    // group-join returns an EXISTING task above, so it notifies nothing.
    const _r16dcn = await this.customerNameOf(o.userId);
    await this.notifyAdmins('delivery', 'مهمة توصيل جديدة',
      `مهمة توصيل جديدة للطلب ${o.orderNumber} — العميل «${_r16dcn ?? 'عميل'}» من «${vendor.nameAr}»`,
      { deliveryId: _r16delivery.id, orderId: o.id, customerId: o.userId, customerName: _r16dcn, merchantName: vendor.nameAr, vendorId: vendor.id, actionKind: 'delivery_review' });
    await this.notifyVendorTeamWithPerm(vendor, 'deliveries.view', 'delivery', 'مهمة توصيل جديدة',
      `مهمة توصيل جديدة للطلب ${o.orderNumber} من «${vendor.nameAr}»`,
      { deliveryId: _r16delivery.id, orderId: o.id, customerId: o.userId, actionKind: 'delivery_review' });
    // F32 (notifs-matrix): a new task in the pool notified only the
    // owner — the available couriers it is FOR never heard about it
    // (they had to poll the pool). Fan out to every approved +
    // effectively-available courier with a complete delivery profile
    // (same gate as availableCouriers). Best-effort: a courier-notify
    // failure must never break the order confirmation that created
    // the task. notify() also pushes to each courier's devices.
    try {
      const _f32all = await this.couriers.find({ where: { status: 'approved' } });
      const _f32eff = await this.people.effectiveAvailability(_f32all);
      for (const _f32c of _f32all) {
        if (_f32eff.get(_f32c.id)?.availability !== 'available') continue;
        if (courierProfileIncomplete(_f32c)) continue;
        await this.notify(_f32c.userId, 'delivery', 'مهمة توصيل جديدة متاحة',
          `مهمة توصيل جديدة للطلب ${o.orderNumber} من «${vendor.nameAr}» — أجرة ${Number(_r16delivery.fee)} جنيه — اقبلها من مجمّع المهام`,
          { deliveryId: _r16delivery.id, orderId: o.id, customerId: o.userId, customerName: _r16dcn, merchantName: vendor.nameAr, vendorId: vendor.id, actionKind: 'delivery_review', senderName: vendor.nameAr });
      }
    } catch { /* best-effort only — the task itself already exists */ }
    return _r16delivery;
  }
  /** Detach one order from its group job (cancel/delete). The job itself
   *  survives while any member order still rides it (re-anchored when the
   *  anchor leaves); it is cancelled only when the last member leaves.
   *  When the leaving order carried the group's single cash fee, the fee
   *  moves to the next remaining order so the courier is still paid once. */
  private async detachFromGroupDelivery(d: Delivery, orderId: string): Promise<void> {
    const members = (d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId])
      .filter((id) => id !== orderId);
    if (!members.length) {
      const courierId = d.courierId;
      d.status = 'cancelled';
      d.courierId = null;
      d.groupOrderIds = [];
      await this.deliveries.save(d);
      if (courierId) {
        await this.freeCourierIfIdle(courierId);
        // F32 (notifs-matrix): cancelling the last order on a job
        // silently dropped the courier's assigned task — he kept
        // showing as busy until the free above, and never learned the
        // job was gone. Tell him (FROM the platform) so he knows he
        // is free for new tasks.
        try {
          const _f32c = await this.couriers.findOne({ where: { id: courierId } });
          if (_f32c) {
            const _f32o = await this.orders.findOne({ where: { id: orderId } });
            await this.notify(_f32c.userId, 'delivery', 'أُلغيت مهمة توصيل مسندة إليك',
              `أُلغي الطلب ${_f32o?.orderNumber ?? ''} فأُلغيت مهمة توصيله المسندة إليك — صرت متاحًا لمهام جديدة`,
              { deliveryId: d.id, orderId, courierId, senderName: 'مالك المنصة' });
          }
        } catch { /* best-effort only — the cancel already landed */ }
      }
      return;
    }
    const leaving = await this.orders.findOne({ where: { id: orderId } });
    if (leaving && Number(leaving.cashOnDeliveryFee ?? 0) > 0) {
      const next = await this.orders.findOne({ where: { id: members[0] } });
      if (next) {
        // Fix round 15 follow-up (B-R12): the fee moves whole — the
        // stored deliveryFee moves with the cash fee, so the next
        // member becomes the anchor in both fields.
        next.cashOnDeliveryFee = Number(d.fee);
        next.deliveryFee = Number(d.fee);
        await this.orders.save(next);
      }
    }
    d.groupOrderIds = members;
    if (d.orderId === orderId) d.orderId = members[0];
    await this.deliveries.save(d);
  }

  /** Fix round 14 (note 10) — per-village delivery fees. Resolution
   *  order for a place name:
   *  1. `village`: an exact active row for that village (the admin-set
   *     per-village table — `GET /delivery-fees` lists it, the owner
   *     sets it via `POST /admin/delivery-fees`).
   *  2. `village-base`: the same exact match on the NORMALISED base
   *     area (the part before a «، …» / « — …» suffix), so a full
   *     address such as «بهنيا، ديرب نجم» hits the «بهنيا» row instead
   *     of mis-zoning as city (R35 fees D4).
   *  3. `tier-label`: the place IS a tier row's group label
   *     (placeName minus its parenthetical village list, e.g.
   *     «القرى البعيدة») — exact match on the stripped label, never
   *     a substring scan.
   *  4. `tier`: the row whose effective zone link (`zoneIdOfRow`:
   *     stored zoneId, else derived from its placeType, else
   *     keyword-derived — R35 settings F-D6/D-35) equals the place's
   *     zone — but ONLY when the place IS the zone's namesake
   *     (namesakeZoneId: the normalised base area equals a zone
   *     keyword, from the server-owned `city.zoneKeywords` table —
   *     R35 S12/F-D8 — so an owner keyword edit applies here too).
   *     R36 (decision 1): the hamlet exception — a compound name
   *     whose first word IS the hamlet keyword («عزبة النور») is a
   *     hamlet by definition and takes the hamlet tier (45); a
   *     compound name of any other zone («كفر بهنيا») still prices
   *     from its own row, else the default (R14 pin «unknown
   *     place → 15» preserved).
   *     Matching on the zone link means renaming a tier in admin
   *     cannot break tier matching.
   *  5. `default`: the `default_delivery_fee` config (city rate, 15).   *  A village with its own row always beats its tier group. */
  /** R35 (S12/F-D8) — the one server-owned zone-keyword table
   *  (app_config `city.zoneKeywords`); absent/invalid => the compiled
   *  table (same keywords as the UI default). One indexed read per
   *  quote/fee resolution — no caching, so an owner edit applies
   *  immediately. */
  private async zoneKeywords(): Promise<Record<string, string[]>> {
    const row = await this.config.findOne({ where: { key: 'city.zoneKeywords' } });
    const v = row?.value as Record<string, unknown> | null;
    if (v && typeof v === 'object') {
      const out: Record<string, string[]> = {};
      let ok = true;
      for (const z of ['z-city', 'z-near', 'z-far', 'z-hamlet']) {
        const list = v[z];
        if (!Array.isArray(list) || (list as unknown[]).some((x) => typeof x !== 'string')) { ok = false; break; }
        out[z] = (list as string[]).map((s) => s.trim()).filter(Boolean);
      }
      if (ok) return out;
    }
    return AREA_ZONE_KEYWORDS;
  }

  /** R35 (S12/F-D6) — a fee row's effective zone link: the stored
   *  zoneId, else derived from its placeType, else keyword-derived
   *  from its own place name (legacy tier rows whose type is the
   *  generic 'village'). */
  private zoneIdOfRow(r: DeliveryFee, keywords: Record<string, string[]>): string | null {
    return r.zoneId ?? zoneIdFromPlaceType(r.placeType) ?? areaZoneId(r.placeName, keywords);
  }

  private async deliveryFeeForPlace(place?: string): Promise<{
    fee: number; source: 'village' | 'tier' | 'default'; matchedPlace: string | null;
  }> {
    const def = async () => {
      const cfg = await this.config.findOne({ where: { key: 'default_delivery_fee' } });
      // R35 (D-56/D-70, D-11) — the fallback is the CITY rate, 15 —
      // never 10, which matches no published tier (15/25/35/45). A
      // missing config row must not invent a fee tier of its own. This
      // is the ONE shared fallback — every fee quote (orders, courier
      // legs) funnels through deliveryFeeForPlace. S3: the value itself
      // is the owner's setting (POST /admin/config), read here through
      // the shared pure helper — a corrupt row falls back to the city
      // rate instead of pricing NaN.
      return defaultDeliveryFeeOf(cfg?.value);
    };
    if (place) {      const exact = await this.fees.findOne({ where: { placeName: place, isActive: true } });
      if (exact) return { fee: Number(exact.fee), source: 'village', matchedPlace: exact.placeName };
      const base = normalizeArea(place);
      if (base && base !== place) {
        const baseRow = await this.fees.findOne({ where: { placeName: base, isActive: true } });
        if (baseRow) return { fee: Number(baseRow.fee), source: 'village', matchedPlace: baseRow.placeName };
      }
      const rows = await this.fees.find({ where: { isActive: true } });
      const p = place.trim();
      const stripLabel = (name: string) => name.replace(/\s*\([^)]*\)\s*/g, '').trim();
      const labelHit = rows.find((r) => stripLabel(r.placeName) === p || (base && stripLabel(r.placeName) === base));
      if (labelHit) return { fee: Number(labelHit.fee), source: 'tier', matchedPlace: labelHit.placeName };
      const keywords = await this.zoneKeywords();
      const zone = namesakeZoneId(place, keywords);
      if (zone) {
        const tier = rows.find((r) => this.zoneIdOfRow(r, keywords) === zone);
        if (tier) return { fee: Number(tier.fee), source: 'tier', matchedPlace: tier.placeName };
        // Pre-migration fallback: DBs seeded before R35 carry no
        // zoneId on any row, so the zone link matches nothing. The
        // old substring tier scan keeps those DBs pricing correctly
        // until an admin re-saves the tiers (which stamps zoneId).
        // It fires ONLY when no row carries a zoneId at all.
        if (!rows.some((r) => r.zoneId)) {
          const legacy = rows.slice().sort((a, b) => Number(a.fee) - Number(b.fee))
            .find((r) => r.placeName.includes(p) || p.includes(r.placeName));
          if (legacy) return { fee: Number(legacy.fee), source: 'tier', matchedPlace: legacy.placeName };
        }
      }    }
    return { fee: await def(), source: 'default', matchedPlace: null };
  }

  private async deliveryFeeFor(place?: string): Promise<number> {
    return (await this.deliveryFeeForPlace(place)).fee;
  }

  /** Zone-to-zone fee (2026-12-08 — Ahmed: «مفيش من منطقة لمنطقة»):
   *  the price of ONE trip from the VENDOR's registered area (origin,
   *  automatic — never typed by the customer) to the CUSTOMER's
   *  address zone (destination). Resolution is the pure rule in
   *  delivery-math.ts (`resolveRouteFee`):
   *    1. an explicit matrix cell (origin → destination);
   *    2. same zone, no cell → the owner-set same-zone fee (10 by
   *       default — the cheapest rate, e.g. a village vendor serving
   *       his own village);
   *    3. an explicit cell for the reverse pair (the same road the
   *       other way — a village → city leg costs what city → village
   *       costs until the owner prices it separately);
   *    4. otherwise the legacy city → destination fee (the published
   *       zone price — the old behaviour, never a silent 0).
   *  A place that maps to no zone (an unknown village, a per-village
   *  row with no keyword) falls through to the legacy per-place table
   *  via `deliveryFeeForPlace`, so exact village rows keep working. */
  // رسم التوصيل من مكان التاجر (تلقائي) إلى منطقة العميل: خلية المصفوفة، ثم رسم المنطقة نفسها، ثم العكسي، ثم رسم المدينة→الوجهة.
  private async deliveryFeeForRoute(originPlace?: string | null, destPlace?: string | null): Promise<{
    fee: number; source: 'matrix' | 'same-zone' | 'reverse' | 'fallback';
    originZone: string | null; destZone: string | null;
  }> {
    const keywords = await this.zoneKeywords();
    const originZone = placeZoneId(originPlace ?? undefined, keywords);
    const destZone = placeZoneId(destPlace ?? undefined, keywords);
    let matrixFee: number | null = null;
    let reverseFee: number | null = null;
    if (originZone && destZone) {
      const cells = await this.matrix.find({ where: { isActive: true } });
      const cell = cells.find((c) => c.originZoneId === originZone && c.destinationZoneId === destZone);
      if (cell) matrixFee = Number(cell.fee);
      const rev = cells.find((c) => c.originZoneId === destZone && c.destinationZoneId === originZone);
      if (rev) reverseFee = Number(rev.fee);
    }
    // An explicit cell or the same-zone rate answers without touching
    // the legacy table; only the reverse/fallback paths need it.
    if (matrixFee !== null && Number.isFinite(matrixFee) && matrixFee >= 0) {
      return { fee: matrixFee, source: 'matrix', originZone, destZone };
    }
    if (originZone && destZone && originZone === destZone) {
      return { fee: await this.sameZoneDeliveryFee(), source: 'same-zone', originZone, destZone };
    }
    const fallbackFee = (await this.deliveryFeeForPlace(destPlace ?? undefined)).fee;
    const r = resolveRouteFee({ originZone, destZone, matrixFee, reverseFee, sameZoneFee: await this.sameZoneDeliveryFee(), fallbackFee });
    return { ...r, originZone, destZone };
  }

  /** The owner-set same-zone fee (app_config `same_zone_delivery_fee`
   *  {fee}); a missing/corrupt row falls back to 10 — the same
   *  never-throws shape as `subscriptionGraceDays()` in PeopleService. */
  // رسم المنطقة نفسها الذي حدده المالك (10 إن لم يُضبط).
  private async sameZoneDeliveryFee(): Promise<number> {
    const cfg = await this.config.findOne({ where: { key: SAME_ZONE_DELIVERY_FEE_KEY } });
    return sameZoneDeliveryFeeOf(cfg?.value);
  }

  /** The active zone-to-zone matrix as the owner panel and the
   *  checkout read it: one entry per set pair, plus the same-zone fee
   *  and the four zone labels. Unset pairs are absent on purpose —
   *  the resolver's fallback chain prices them, and the editor shows
   *  the effective (fallback) fee next to every empty cell. */
  // المصفوفة النشطة + رسم المنطقة نفسها + أسماء المناطق (للوحة المالك).
  async listFeeMatrix(): Promise<{
    cells: Array<{ id: string; originZoneId: string; destinationZoneId: string; fee: number }>;
    sameZoneFee: number;
    zones: Array<{ id: string; nameAr: string; nameEn: string }>;
  }> {
    const cells = await this.matrix.find({ where: { isActive: true }, order: { originZoneId: 'ASC', destinationZoneId: 'ASC' } });
    return {
      cells: cells.map((c) => ({ id: c.id, originZoneId: c.originZoneId, destinationZoneId: c.destinationZoneId, fee: Number(c.fee) })),
      sameZoneFee: await this.sameZoneDeliveryFee(),
      zones: DELIVERY_ZONE_IDS.map((id) => ({ id, nameAr: DELIVERY_ZONE_AR[id], nameEn: DELIVERY_ZONE_EN[id] })),
    };
  }

  /** Fix round 14 (note 27) — multi-merchant delivery-fee quote. The
   *  frontend calls this at checkout, BEFORE the customer pays, and
   *  shows the breakdown (fee per merchant + total). Rules:
   *  - Merchants NEAR each other (< 1 km apart when both have
   *    coordinates, else the same delivery zone / normalised base area
   *    — `merchantsAreNear`, aligned with the UI zone rule in round 16,
   *    R-12) = ONE trip: one courier, ONE fee — the zone-to-zone fee
   *    from the merchants' shared origin to the customer's zone
   *    (`legs[0]` — every leg in one trip starts in the same zone, so
   *    they price the same). `courierCount: 1`.
   *  - Merchants FAR apart = one leg per merchant: each leg's fee is
   *    the ZONE-TO-ZONE fee from THAT merchant's own registered area
   *    to the customer's zone (matrix cell, else the same-zone rate,
   *    else the reverse pair, else the legacy city → destination fee);
   *    the total is the sum of the legs. Any of the couriers may take
   *    the legs (`courierCount` = number of legs).
   *  - The fee is ALWAYS cash on delivery (note 31): it is never added
   *    to any online total — `cashOnDelivery: true` on every quote.
   *  - This quote is the single source of truth for money: order
   *    creation stores exactly what it says (B-R12 anchor storage +
   *    the round-16 creation-time leg reprice), so stored == quoted ==
   *    displayed. The UI must display this response, never its own
   *    local zone maths, when it has it. */
  async quoteDeliveryFees(user: AuthedUser, dto: DeliveryFeeQuoteDto) {
    if (!dto.vendorIds?.length) {
      throw new BadRequestException('اختر نشاطًا واحدًا على الأقل');
    }
    if (dto.vendorIds.length > 20) {
      throw new BadRequestException('أقصى عدد أنشطة في طلب التسعير 20 نشاطًا');
    }
    // Fix round 15 (R-38): a legacy/non-UUID vendor id must 404, never
    // reach Postgres as a uuid cast and 500 (same family as the
    // /viewing-requests/vendor/b-food1 500).
    const badId = dto.vendorIds.find((id) => !UUID_RE.test(id));
    if (badId) throw new NotFoundException(`النشاط غير موجود`);
    const vendors = await this.vendors.find({
      where: dto.vendorIds.map((id) => ({ id })),
    });
    if (vendors.length !== new Set(dto.vendorIds).size) {
      const found = new Set(vendors.map((v) => v.id));
      const missing = dto.vendorIds.find((id) => !found.has(id));
      throw new NotFoundException(`النشاط غير موجود`);
    }
    const byId = new Map(vendors.map((v) => [v.id, v]));
    let place = dto.place?.trim() || undefined;
    if (dto.addressId) {
      const address = await this.addresses.findOne({ where: { id: dto.addressId, userId: user.id } });
      if (!address) throw new NotFoundException('العنوان غير موجود');
      // Fix round 2 (D6): the address's STORED place wins — it is the
      // zone the customer chose in the form, not a re-derivation from
      // the district text. A client-supplied place still rides along
      // when the address stores none (legacy rows).
      place = address.placeName?.trim() || place || address.area?.trim() || address.city?.trim() || undefined;
    }
    const customerFee = await this.deliveryFeeForPlace(place);
    const legs: Array<{
      vendorId: string; vendorName: string; area: string | null;
      lat: number | null; lng: number | null; fee: number; feeSource: string;
      originZone: string | null; destZone: string | null;
    }> = [];
    for (const id of dto.vendorIds) {
      const v = byId.get(id)!;
      // Zone-to-zone (2026-12-08): each leg is priced from THAT
      // vendor's registered area to the customer's zone — never from
      // the city alone. A village vendor serving his own village
      // quotes the same-zone rate, not the city → village price.
      const legFee = await this.deliveryFeeForRoute(v.area ?? v.city ?? null, place);
      legs.push({
        vendorId: v.id, vendorName: v.nameAr,
        area: v.area ?? v.city ?? null,
        lat: v.lat != null ? Number(v.lat) : null,
        lng: v.lng != null ? Number(v.lng) : null,
        fee: legFee.fee, feeSource: legFee.source,
        originZone: legFee.originZone, destZone: legFee.destZone,
      });
    }
    const points = vendors.map((v) => this.vendorPoint(v));
    // R35 (S12/F-D8): nearness uses the server-owned zone keywords.
    const singleTrip = allMerchantsNear(points, await this.zoneKeywords());
    const totalFee = singleTrip ? legs[0].fee : legs.reduce((s, l) => s + l.fee, 0);
    return {
      place: place ?? null,
      customerFee: customerFee.fee,
      customerFeeSource: customerFee.source,
      legs,
      singleTrip,
      courierCount: singleTrip ? 1 : legs.length,
      nearThresholdKm: NEAR_MERCHANT_KM,
      maxDistanceKm: maxPairwiseKm(points),
      totalFee,
      cashOnDelivery: true,
      messageAr: singleTrip
        ? `مشوار واحد بمندوب واحد — رسوم التوصيل ${totalFee} جنيه تدفع كاش للمندوب عند الاستلام`
        : `مشاوير منفصلة (${legs.length}) — رسوم التوصيل ${totalFee} جنيه تدفع كاش للمندوب عند الاستلام`,
    };
  }

  /** Fix round 15 (R-38, BD-4): POST /delivery-fees/calculate — the
   *  endpoint the checkout calls with {vendorIds, place}. It IS the
   *  quote above, plus the per-leg reason the spec (BD-4) promises
   *  ('single-trip' when the merchants share one trip, else
   *  'separate-leg') and the active per-place fee table, so the UI
   *  never needs a local fallback table. Same auth/permission as
   *  /quote (orders.create); the quote never charges anything. */
  async calculateDeliveryFees(user: AuthedUser, dto: DeliveryFeeQuoteDto) {
    const q = await this.quoteDeliveryFees(user, dto);
    const fees = await this.fees.find({ where: { isActive: true }, order: { fee: 'ASC' } });
    const matrix = await this.listFeeMatrix();
    return {
      ...q,
      legs: q.legs.map((l, i) => ({ ...l, reason: q.singleTrip ? 'single-trip' : 'separate-leg',
        // Design216 ease (d): legs 2+ of a single trip are INCLUDED
        // in the one fee — the UI labels them «مشمولة في مشوار واحد»,
        // never a silent 0. An explicit owner-set 0 fee on a separate
        // leg stays 0 and is labelled free; unset never reaches 0
        // (fallback chain), pickup is the only other true 0.
        includedInSingleTrip: q.singleTrip && i > 0 })),
      fees: fees.map((f) => ({ placeName: f.placeName, placeNameEn: f.placeNameEn ?? null, placeType: f.placeType, fee: Number(f.fee), zoneId: f.zoneId ?? null, etaMin: f.etaMin ?? null })),
      // Zone-to-zone (2026-12-08): the active matrix + the same-zone
      // rate ride along so the checkout/owner UI never needs a local
      // copy of the price list.
      feeMatrix: matrix.cells,
      sameZoneFee: matrix.sameZoneFee,
      feeZones: matrix.zones,
    };
  }

  /** Fix round 14 (note 31) — ONE order shape for every order response.
   *  `total` is merchant money ONLY (what the customer pays ONLINE to
   *  the merchant); the delivery fee is NEVER inside it. `cashOnDeliveryFee`
   *  is the cash the customer hands the courier on delivery, and
   *  `cashOnDeliveryMessageAr` says exactly that in Arabic so the
   *  checkout can show «ادفع للمندوب كذا عند الاستلام» without guessing.
   *  Fix round 14 (receipt flow, notes 1 + 21) — `customerName` /
   *  `customerPhone`: the merchant's view of the order («العميل (الاسم
   *  + الرقم) طلب الأوردر ده بقيمة كذا ودفع بإيصال رقم كذا») — passed
   *  in by the read paths that load the customer (get/list bulk-load
   *  once); confirmation responses that do not load it carry null.
   *  R44 (phone-lines): `customerPhone` falls back to the chosen
   *  address's phone when the account has none. Email-only accounts
   *  carry phone NULL by construction (`registerEmail` creates
   *  phone:null, auth.module.ts; User.phone is nullable,
   *  entities.ts) — the live order DN-MX26V1VD-OKN8's customer
   *  («ششش ششش», aaa@aaa.com) is one, so the vendor card's
   *  «هاتف صاحب الطلب» line vanished even though the order's own
   *  address carries the requester's delivery-contact phone
   *  (01000400025) — the vendor was even told to «اطلب منه» the
   *  receipt number with no number to call. The address phone IS
   *  the requester's contact phone for this order, so it is the
   *  correct fallback; the account phone still wins when present
   *  (the R38/R42 fixture shape: account 01000000005, address
   *  01000000999 — unchanged). */
  /** S4b — the payment-details snapshot as it may reach ANY reader:
   *  wallet/InstaPay holder names are stripped; the BANK holder name
   *  stays with the bank name + account number (فكرة 3، أحمد
   *  2026-12-10 — the customer writes the first two names when he
   *  transfers). NULL when no snapshot was taken (pre-S4b rows). */
  /** S4b — the payment-details snapshot as it may reach ANY reader:
   *  the private names are stripped, AND only the CHOSEN method's
   *  detail is shown. The full snapshot
   *  stays in the DB for the payDetailsChanged comparison, but
   *  presenting every method's number in an order read leaked the
   *  vendor's other payment numbers to any order reader (the python
   *  suite's «order shows ONLY vodafone detail» check caught it:
   *  an order paid by Vodafone must not carry the Etisalat/InstaPay/
   *  bank numbers anywhere in its JSON). */
  /** Audit R1-A (F-A1) — a stored vendorPaymentDetail computed before
   *  the flat-shape fix may carry a legacy nested `value` object.
   *  Normalize on READ: value becomes the account-number string, and
   *  bank name + holder name ride as flat fields (فكرة 3، أحمد
   *  2026-12-10). Applied in presentOrder / presentBooking. */
  private normalizeStoredPaymentDetail(d: any): any {
    if (!d || typeof d !== 'object') return d;
    const v: any = (d as any).value;
    if (v && typeof v === 'object') {
      const out: any = { ...d, value: typeof v.accountNumber === 'string' ? v.accountNumber : '' };
      if (typeof v.bankName === 'string' && !out.bankName) out.bankName = v.bankName;
      if (typeof v.accountHolderName === 'string' && !out.bankAccountName) out.bankAccountName = v.accountHolderName;
      return out;
    }
    return d;
  }

  private stripPaymentDetailNames(d: PaymentDetails | null | undefined, method?: string | null): PaymentDetails | null {
    if (!d) return null;
    // Audit R1-A (F-A1): a LEGACY nested bankAccount object must never
    // pass through whole as the value. Emit the account-number string
    // + bank name + holder name (فكرة 3، أحمد 2026-12-10) flat.
    const bankNum = typeof d.bankAccount === 'string'
      ? d.bankAccount
      : (d.bankAccount && typeof (d.bankAccount as any).accountNumber === 'string'
        ? (d.bankAccount as any).accountNumber : null);
    const bankName = d.bankName
      || (d.bankAccount && typeof (d.bankAccount as any).bankName === 'string'
        ? (d.bankAccount as any).bankName : null);
    const bankHolder = d.bankAccountName
      || (d.bankAccount && typeof (d.bankAccount as any).accountHolderName === 'string'
        ? (d.bankAccount as any).accountHolderName : null);
    if (!method) {
      const out: PaymentDetails = {};
      if (bankNum) out.bankAccount = bankNum;
      // اسم البنك + اسم صاحب الحساب يفضلوا مع الرقم (أحمد 2026-12-08
      // و2026-12-10 فكرة 3).
      if (bankName) out.bankName = bankName;
      if (bankHolder) out.bankAccountName = bankHolder;
      if (d.wallets) out.wallets = { ...d.wallets };
      if (d.instapay) out.instapay = d.instapay;
      return out;
    }
    const out: PaymentDetails = {};
    if (method === 'bank_transfer' && bankNum) {
      out.bankAccount = bankNum;
      if (bankName) out.bankName = bankName;
      if (bankHolder) out.bankAccountName = bankHolder;
    }
    if (method === 'instapay' && d.instapay) out.instapay = d.instapay;
    if (method === 'vodafone_cash' && d.wallets?.vodafone) out.wallets = { vodafone: d.wallets.vodafone };
    if (method === 'etisalat_cash' && d.wallets?.etisalat) out.wallets = { etisalat: d.wallets.etisalat };
    if (method === 'orange_cash' && d.wallets?.orange) out.wallets = { orange: d.wallets.orange };
    return out;
  }

  /** S4b — did the vendor change his payment NUMBERS since the
   *  order/booking snapshot? Compares only the numbers (a name-only
   *  correction is invisible to the customer and must not warn him).
   *  False when there is no snapshot (legacy rows) or no vendor. */
  private payDetailsChanged(
    snapshot: { details: PaymentDetails; enabled: PaymentMethod[] | null } | null | undefined,
    vendor: Vendor | null | undefined,
  ): boolean {
    if (!snapshot || !vendor) return false;
    const snap = snapshot.details ?? {};
    const cur = vendor.paymentDetails ?? {};
    const methods: PaymentMethod[] = ['vodafone_cash', 'etisalat_cash', 'orange_cash', 'instapay', 'bank_transfer'];
    const num = (d: PaymentDetails, m: PaymentMethod): string | null => {
      const detail = paymentDetailForMethod(m, d, snapshot.enabled ?? null);
      return detail?.value ?? null;
    };
    return methods.some((m) => num(snap, m) !== num(cur, m));
  }

  /** S4b — receipt deadline fields for an order/booking read: the
   *  1-hour vendor reply deadline (Ahmed: «ساعة مش ٢٤») and whether
   *  it passed with the receipt still pending. NULL/false when no
   *  receipt is pending. */
  private receiptDeadlineFields(o: { receiptStatus?: string | null; receiptSubmittedAt?: Date | null; escalationNotifiedAt?: Date | null }) {
    if (o.receiptStatus !== 'pending' || !o.receiptSubmittedAt) {
      return { receiptDeadlineAt: null as Date | null, receiptEscalated: false };
    }
    const deadline = escalationDeadline(o.receiptSubmittedAt);
    return { receiptDeadlineAt: deadline, receiptEscalated: isReceiptEscalated(o.receiptSubmittedAt) || !!o.escalationNotifiedAt };
  }

  /** Part-B (بند 3) — warning flags of the latest receipt row for an
   *  order/booking, for the single-read payloads (the receipt detail
   *  dialog reads GET /orders/:id or /bookings/:id, not the pending
   *  queue). The list presenters do NOT call this (the pending queue
   *  already carries the flags; no N+1). */
  private async receiptWarningFlags(kind: 'order' | 'booking', id: string) {
    const row = await this.receipts.findOne({
      where: kind === 'order' ? { kind: 'order', orderId: id } : { kind: 'booking', bookingId: id },
      order: { createdAt: 'DESC' },
    });
    return {
      senderMismatch: row?.senderMismatch ?? false,
      senderMismatchDetail: row?.senderMismatchDetail ?? null,
      payeeMismatch: row?.payeeMismatch ?? false,
      payeeMismatchDetail: row?.payeeMismatchDetail ?? null,
    };
  }

  /** Ahmed 2026-12-09 — «مين اللي لغاه»: اسم مين اللي لغى طلبًا،
   *  للعرض جنب الطلب مع سبب الإلغاء. المالك يظهر «المالك»، غيره
   *  باسمه الكامل. */
  private async cancelledByLabel(userId: string | null | undefined): Promise<string | null> {
    if (!userId) return null;
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) return null;
    if (u.role === 'admin') return 'المالك';
    return u.fullName ?? null;
  }

  private presentOrder(o: Order, customer?: { fullName?: string; phone?: string | null; gender?: string | null } | null, address?: Address | null, titles?: { customerTitle?: string | null; merchantTitle?: string | null } | null, vendor?: Vendor | null, cancelledByName?: string | null) {
    const fee = Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0);
    const walletCredit = Number((o as Order).walletCreditApplied ?? 0);
    // R35 (D-56/D3) + R36 (Decision 9): the vendor sees the FULL
    // chosen address — the structured record plus its one-line
    // rendering — and the delivery contact phone, not the opaque
    // addressId / tier name alone. ONE renderer (formatDeliveryAddress,
    // the same one the courier pool uses) so vendor and courier see
    // the same complete address, phone included.
    const fullAddress = this.formatDeliveryAddress(address ?? null) ?? null;
    return {
      ...o,
      // R3-D503: بصمة محتوى idempotency داخلية — لا تخرج في أي قراءة.
      idempotencyFingerprint: undefined,
      // Audit R1-A (F-A1): normalize a legacy stored vendorPaymentDetail
      // (nested `value` object) on read into flat bank fields.
      vendorPaymentDetail: this.normalizeStoredPaymentDetail((o as any).vendorPaymentDetail),
      address: address ? {
        id: address.id, label: address.label, governorate: address.governorate ?? null,
        city: address.city ?? null, area: address.area ?? null, street: address.street,
        building: address.building ?? null, floor: address.floor ?? null,
        apartment: address.apartment ?? null, phone: address.phone ?? null,
        isDefault: address.isDefault, fullText: fullAddress,
        // Fix round 2 (D6): the stored zone/place rides with the
        // address so vendor/courier views can show what the customer
        // actually chose, not a re-derived tier.
        zoneId: address.zoneId ?? null,
        placeName: address.placeName ?? null,
      } : null,
      deliveryAddress: fullAddress ?? (o.place || null),
      // R61 — deliveryPhone: the order's explicit recipient number
      // first, then the chosen address's phone, then the account
      // phone. The legacy placeholder counts as missing at every step
      // (realPhone) — never show a fake number to a vendor/courier.
      deliveryPhone: realPhone(o.deliveryPhone) ?? realPhone(address?.phone) ?? realPhone(customer?.phone) ?? null,
      subtotal: Number(o.subtotal),
      // Fix round 2 (D7): the server-computed coupon discount + code
      // ride on every order read (the spread above already carries
      // them; the explicit numbers keep the shape stable like
      // subtotal/total).
      discount: Number((o as Order).discount ?? 0),
      couponCode: (o as Order).couponCode ?? null,
      deliveryFee: Number(o.deliveryFee),
      cashOnDeliveryFee: fee,
      total: Number(o.total),
      onlinePayableTotal: Number(o.total),
      /** Finish-line DATA (35-vs-50) — ONE canonical all-in payable:
       *  items after discount (total) + cash delivery fee. The
       *  finance report's line `amount` is exactly this number; the
       *  order cards used to headline `total` alone (35) while finance
       *  showed 50. `total` itself is UNCHANGED (online merchant
       *  money — the receipt flow must equal it); `payableTotal` is
       *  the display number, `itemsAmount` the pre-fee items sum, and
       *  `discount` (carried above) is shown separately next to it. */
      payableTotal: round2(Number(o.total) + fee),
      itemsAmount: Number(o.subtotal),
      /** R35 courier fix (S9-D8): the vendor's order read used to
       *  carry only `addressId` — no resolved address at all. The
       *  full chosen address (building/floor/apartment/phone) now
       *  rides on the order, so the vendor sees where to send it. */
      deliveryAddressDetails: address ? {
        label: address.label ?? null, street: address.street ?? null,
        building: address.building ?? null, floor: address.floor ?? null,
        apartment: address.apartment ?? null, area: address.area ?? null,
        city: address.city ?? null, governorate: address.governorate ?? null,
        phone: address.phone ?? null,
      } : null,
      /** Fix round 14 — refunds-only wallet: credit auto-applied from
       *  the customer's refund balance with this business, and what he
       *  still has to transfer online (total − credit). The delivery
       *  fee stays cash on delivery and is never covered by credit. */
      walletCreditApplied: walletCredit,
      // Design216 ease (c): due-now follows the policy snapshot;
      // legacy rows (no snapshot amounts) fall back to the old
      // total-minus-credit / cash-by-method reading.
      paymentModeSnapshot: (o as Order).paymentModeSnapshot ?? null,
      amountDueNow: (o as Order).paymentModeSnapshot
        ? Number((o as Order).amountDueNow ?? 0)
        : (DIRECT_PAYMENT_METHODS.includes(o.paymentMethod as PaymentMethod) ? Number(o.total) : 0),
      balanceDue: (o as Order).paymentModeSnapshot
        ? Number((o as Order).balanceDue ?? 0)
        : (DIRECT_PAYMENT_METHODS.includes(o.paymentMethod as PaymentMethod) ? 0 : Number(o.total)),
      balancePaidMethod: (o as Order).balancePaidMethod ?? null,
      balancePaidAt: (o as Order).balancePaidAt ?? null,
      balanceMethod: (o as Order).balanceMethod
        ?? (DIRECT_PAYMENT_METHODS.includes(o.paymentMethod as PaymentMethod) ? null : 'cash_on_delivery'),
      amountDueOnline: round2(((o as Order).paymentModeSnapshot
        ? Number((o as Order).amountDueNow ?? 0) : Number(o.total)) - walletCredit),
      cashOnDeliveryMessageAr: fee > 0
        ? `ادفع للمندوب ${fee} جنيه عند الاستلام`
        : null,
      // «اطلب أي حاجة» — كاش بس، بلا أي مبلغ أونلاين: onlinePayableTotal
      // وamountDueOnline صفر دايمًا (total هنا هو ثمن الحاجة اللي
      // دفعها المندوب — كاش، مش أونلاين)، والكاش المستحق عند التسليم
      // = ثمن الحاجة + الأجرة الثابتة (صفر ثمن قبل الشراء: الأجرة بس).
      ...(o.isOpenRequest ? {
        onlinePayableTotal: 0,
        amountDueOnline: 0,
        purchaseAmount: o.purchaseAmount != null ? Number(o.purchaseAmount) : null,
        cashTotalDue: cashTotalDue(o.purchaseAmount != null ? Number(o.purchaseAmount) : null, fee),
        cashOnDeliveryMessageAr: o.purchaseAmount != null
          ? `ادفع للمندوب ${cashTotalDue(Number(o.purchaseAmount), fee)} جنيه عند الاستلام (ثمن الحاجة + أجرة التوصيل)`
          : `ادفع للمندوب أجرة التوصيل ${fee} جنيه + ثمن الحاجة عند الاستلام — المبلغ يظهر لك قبل التسليم`,
      } : {}),
      /** Pickup (2026-12-08 — Ahmed: the customer chooses per vendor,
       *  delivery OR pickup from the shop). A pickup order carries NO
       *  delivery fee and NO courier task; the customer instead gets
       *  the vendor's place (area + pin + free Google Maps directions
       *  link) and the pickup instructions. Null for delivery orders.
       *  `locationComplete: false` means the vendor has not pinned his
       *  place yet (legacy row) — the area still shows, and the panel
       *  prompt asks him to add the pin. */
      // بيانات الاستلام من المحل (لطلبات الاستلام فقط): عنوان التاجر ورابط الاتجاهات والتعليمات.
      pickupInfo: o.deliveryType === 'pickup' && vendor ? {
        vendorName: vendor.nameAr,
        vendorArea: vendor.area ?? vendor.city ?? null,
        vendorCity: vendor.city ?? null,
        vendorLat: vendor.lat != null ? Number(vendor.lat) : null,
        vendorLng: vendor.lng != null ? Number(vendor.lng) : null,
        directionsUrl: vendorDirectionsUrl(vendor),
        locationComplete: vendorLocationComplete(vendor),
        instructionsAr: 'استلام من المحل — تعالَ إلى عنوان النشاط أعلاه في مواعيد العمل، وأظهر رقم الطلب عند الاستلام. لا توجد رسوم توصيل ولا مندوب توصيل لهذا الطلب.',
      } : null,
      customerName: customer?.fullName ?? null,
      // Vendor titles / customer honorifics: the vendor sees the
      // customer as «السيد/السيدة <name>» (bare name when gender is
      // unknown — never guessed), and the merchant's own profession
      // title for this vendor. Null when not computed for this read.
      customerTitle: titles?.customerTitle ?? (customer ? titledCustomerName(normalizeGender((customer as { gender?: string | null }).gender), customer.fullName) : null),
      merchantTitle: titles?.merchantTitle ?? null,
      // R44 (phone-lines): email-only requesters have no account phone
      // — fall back to the order's own delivery-contact phone so the
      // vendor card always shows a «هاتف صاحب الطلب» line.
      // R61 — the legacy placeholder counts as missing here too
      // (realPhone): the fallback must never surface a fake number.
      customerPhone: realPhone(customer?.phone) ?? realPhone(address?.phone) ?? null,
      // S4b — the vendor's payment setup at ORDER time (private names
      // stripped; bank holder name shown, فكرة 3) + whether the
      // vendor changed his payment NUMBERS since (warn the customer
      // BEFORE he pays: «بيانات دفع التاجر اتغيرت بعد الطلب»).
      // + the 1-hour vendor reply deadline for a pending receipt.
      payDetailsSnapshot: this.stripPaymentDetailNames(o.payDetailsSnapshot?.details, o.paymentMethod),
      payDetailsChanged: this.payDetailsChanged(o.payDetailsSnapshot, vendor),
      ...this.receiptDeadlineFields(o),
      /** تعديل الطلب (فكرة 7): هل الطلب قابل للتعديل الآن؟ نفس قواعد
       *  orderEditBlockReason — الواجهة تُظهر زر «تعديل الطلب» بس
       *  حين تكون true، والخادم يعيد التحقق في نقطة النهاية نفسها. */
      canEdit: isOrderEditable({
        status: o.status, paymentStatus: o.paymentStatus,
        receiptStatus: o.receiptStatus ?? null,
        walletCreditApplied: Number((o as Order).walletCreditApplied ?? 0),
        items: (o as Order).items ?? null,
      }),
      /** Ahmed 2026-12-09 — «مين اللي لغاه والسبب ايه»: الإلغاء
       *  يلغي الطلب كاملًا، ويُعرض جنب الطلب مين اللي لغاه
       *  (cancelledByName — يحلّه المُحمِّل غير المتزامن: presentOrders
       *  دفعة واحدة، presentOrderLoaded لوحده) والسبب (cancelReason)
       *  ووقته (cancelledAt — يركب مع ...o أعلاه). null لغير الملغي. */
      cancelledByName: cancelledByName ?? null,
      // R2-D101 — التراكمي المسترد (جزئي أو كلي) رقمًا صريحًا:
      // الواجهة تحسب عمولة الصافي منه، وpaymentStatus يبقى
      // 'paid' ما دام جزئيًا.
      refundAmount: o.refundAmount != null ? Number(o.refundAmount) : null,
    };
  }
  /** Fix round 14 — bulk order presenter: one user query for the whole
   *  list, so the merchant's order list carries every customer's name
   *  + phone without an N+1. R35 (D-56/D3): one address query too, so
   *  every order also carries its full chosen address. */
  private async presentOrders(list: Order[]) {
    if (!list.length) return [];
    const uids = [...new Set(list.map((o) => o.userId))];
    const users = await this.users.find({ where: uids.map((id) => ({ id })) });
    const byId = new Map(users.map((u) => [u.id, u]));
    const aIds = [...new Set(list.map((o) => o.addressId).filter((x): x is string => !!x))];
    const addrs = aIds.length ? await this.addresses.find({ where: aIds.map((id) => ({ id })) }) : [];
    const aById = new Map(addrs.map((a) => [a.id, a]));
    const _mt = await this.vendorTitlesById(list.map((o) => o.vendorId).filter((x): x is string => !!x));
    // S4b — bulk-load the vendors so the payDetailsChanged flag is
    // computed without an N+1 (one query for the whole list).
    const vIds = [...new Set(list.map((o) => o.vendorId).filter((x): x is string => !!x))];
    const vs = vIds.length ? await this.vendors.find({ where: vIds.map((id) => ({ id })) }) : [];
    const vById = new Map(vs.map((v) => [v.id, v]));
    // Ahmed 2026-12-09 — «مين اللي لغاه»: أسماء الملغين دفعة واحدة.
    const cIds = [...new Set(list.filter((o) => o.cancelledBy).map((o) => o.cancelledBy as string))];
    const cancellers = cIds.length ? await this.users.find({ where: cIds.map((id) => ({ id })) }) : [];
    const cById = new Map(cancellers.map((u) => [u.id, u.role === 'admin' ? 'المالك' : (u.fullName ?? null)]));
    return list.map((o) => {
      const _cu = byId.get(o.userId) ?? null;
      // DTO نحيف للقوائم: الروشتة/صورة الإيصال/إيصال المحل base64
      // (110-270KB/صف) لا تسافر مع كل قائمة — علم وجود بس، والصورة
      // نفسها من GET /orders/:id/private-image بطلب مفرد مصادق
      // (نفس حارس قراءة الطلب). روابط https تبقى كما هي.
      return slimHeavyFields(this.presentOrder(o, _cu, o.addressId ? aById.get(o.addressId) ?? null : null, {
        customerTitle: _cu ? titledCustomerName(normalizeGender(_cu.gender), _cu.fullName) : null,
        merchantTitle: _mt.get(o.vendorId ?? '') ?? null,
      }, vById.get(o.vendorId ?? '') ?? null, o.cancelledBy ? (cById.get(o.cancelledBy) ?? null) : null),
      { rxImageDataUrl: 'hasRxImage', receiptPhotoUrl: 'hasReceiptPhoto', purchaseReceiptPhotoUrl: 'hasPurchaseReceiptPhoto' });
    });  }
  private async presentOrderLoaded(o: Order) {
    const customer = await this.users.findOne({ where: { id: o.userId } });
    const address = o.addressId ? await this.addresses.findOne({ where: { id: o.addressId } }) : null;
    const _mt = await this.vendorTitlesById(o.vendorId ? [o.vendorId] : []);
    const vendor = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    return {
      ...(await this.presentOrder(o, customer ?? null, address, {
        customerTitle: customer ? titledCustomerName(normalizeGender(customer.gender), customer.fullName) : null,
        merchantTitle: _mt.get(o.vendorId ?? '') ?? null,
      }, vendor ?? null, await this.cancelledByLabel(o.cancelledBy))),
      // Part-B (بند 3): receipt warning flags for the detail dialog.
      ...(await this.receiptWarningFlags('order', o.id)),
    };
  }

  // ---------------- ORDERS ----------------
  /** R2-OBS-DOUBLE-SUBMIT — تطبيع مفتاح idempotency والتحقق من
   *  شكله: فارغ/غائب = بلا مفتاح (null)؛ شكل غير صالح = 400 عربي
   *  صريح بدل تخزين مفتاح لا يمكن الوثوق به. */
  private normalizeIdempotencyKey(raw: unknown): string | null {
    if (raw === undefined || raw === null || String(raw).trim() === '') return null;
    const key = String(raw).trim();
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
      throw new BadRequestException('مفتاح عدم التكرار (idempotencyKey) غير صالح — أعد المحاولة من التطبيق');
    }
    return key;
  }
  /** Sections audit (offline bookings): prior booking for this
   *  idempotency key, or null. A key minted by ANOTHER user never
   *  returns his booking (409, no leak); same key + different
   *  content is a 409, not a silent replay of the wrong booking. */
  private async priorBookingByIdempotencyKey(
    userId: string, key: string,
    match: (b: Booking) => boolean,
  ): Promise<Booking | null> {
    const prior = await this.idem.findOne({ where: { kind: 'booking_create', idempotencyKey: key } });
    if (!prior) return null;
    if (prior.actorId && prior.actorId !== userId) {
      throw new ConflictException('مفتاح عدم التكرار ده مستخدم في حجز تاني — أعد المحاولة من التطبيق');
    }
    const b = await this.bookings.findOne({ where: { id: prior.orderId } });
    if (!b) return null;
    if (b.userId !== userId || !match(b)) {
      throw new ConflictException('نفس مفتاح عدم التكرار بمحتوى حجز مختلف — أعد المحاولة من التطبيق');
    }
    return b;
  }
  private async presentPriorBooking(b: Booking) {
    const r = b.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
    const product = b.productId ? await this.products.findOne({ where: { id: b.productId } }) : null;
    return {
      ...this.presentBooking(b, r ?? null, product ?? null),
      unitPrice: Number(b.totalPrice) / Math.max(1, Number(b.hoursCount) || 1),
      idempotentReplay: true,
    };
  }
  /** R3-D503 — نفس المفتاح بمحتوى مختلف ليس إعادة إرسال: 409
   *  عربي صريح يطلب محاولة جديدة، بدل رجوع الأصلي بصمت. البصمة
   *  المحفوظة وقت الإنشاء هي الحكم؛ طلب قديم بلا بصمة تُقارن
   *  حقوله المخزنة عبر legacyMatch. */
  private async assertIdempotencyContent(
    prior: Order, fingerprint: string,
    legacyMatch: (prior: Order) => Promise<boolean>,
  ) {
    if (prior.idempotencyFingerprint) {
      if (prior.idempotencyFingerprint !== fingerprint) {
        throw new ConflictException(IDEMPOTENCY_CONTENT_CONFLICT_MESSAGE_AR);
      }
      return;
    }
    if (!(await legacyMatch(prior))) {
      throw new ConflictException(IDEMPOTENCY_CONTENT_CONFLICT_MESSAGE_AR);
    }
  }
  /** R2-OBS-DOUBLE-SUBMIT + R3-D503 — طلب سابق بنفس مفتاح نية
   *  الشراء لنفس العميل، إن وجد. إعادة استخدام المفتاح لنشاط
   *  مختلف أو بمحتوى مختلف ليست إعادة إرسال بل خطأ عميل: 409
   *  عربي صريح ولا طلب جديد ولا خصم مخزون ثانٍ. */
  private async priorOrderByIdempotencyKey(
    userId: string, key: string, vendorId: string | null,
    fingerprint: string,
    legacyMatch: (prior: Order) => Promise<boolean>,
  ) {
    const prior = await this.orders.findOne({ where: { userId, idempotencyKey: key } });
    if (prior && (prior.vendorId ?? null) !== vendorId) {
      throw new ConflictException('مفتاح عدم التكرار ده اتستخدم لطلب عند نشاط تاني — ابدأ عملية شراء جديدة');
    }
    if (prior) await this.assertIdempotencyContent(prior, fingerprint, legacyMatch);
    return prior;
  }

  async createOrder(user: AuthedUser, dto: CreateOrderDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(dto.vendorId)) throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: dto.vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    // R3-D201: حد الكمية الموحّد (1,000,000 = حد مخزون Excel)
    // قبل أي فحص/حركة — كمية خيالية 400 عربي لا 500 overflow.
    // الحارس هنا ثانٍ بعد DTO لمن ينادي الخدمة بلا أنبوب تحقق.
    for (const it of dto.items ?? []) {
      if (!quantityWithinLimit(it.quantity)) {
        throw new BadRequestException('كمية الصنف كبيرة أوي — الحد الأقصى 1000000 للصنف الواحد، راجع الرقم.');
      }
    }
    // R2-OBS-DOUBLE-SUBMIT: إعادة إرسال نية شراء وصلت قبل كده
    // ترجع الطلب الأصلي فورًا — قبل فحوص الإغلاق/التفعيل، فلا
    // يتحول نجاح سابق لخطأ لأن المحل قفل بعدها. الفحص الحاسم
    // ضد التزامن داخل معاملة الإنشاء تحت قفل استشاري (تحت).
    const idemKey = this.normalizeIdempotencyKey(dto.idempotencyKey);
    const idemFingerprint = idemKey ? orderIdempotencyFingerprint(dto) : null;
    const legacyOrderMatch = async (prior: Order) => legacyOrderMatchesContent(
      prior, await this.orderItems.find({ where: { orderId: prior.id } }), dto);
    if (idemKey && idemFingerprint) {
      const prior = await this.priorOrderByIdempotencyKey(
        user.id, idemKey, vendor.id, idemFingerprint, legacyOrderMatch);
      if (prior) return this.getOrder(prior.id, user);
    }
    // Owner options (2026-12-15): new orders can be paused by the
    // owner (permanently or for a duration); idempotent replay above
    // is never gated, existing orders are untouched.
    await assertOwnerOptionEnabled(this.config, 'orders_new');
    if (vendor.status === 'suspended') throw new BadRequestException('النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي');
    // تجميد النشاط (أحمد 2026-12-11): لا استقبال طلبات/حجوزات جديدة.
    if (isActivityFrozen(vendor)) throw new BadRequestException(ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR);
    // Fix round 23 (X3): a PENDING vendor takes no orders either —
    // checkout is approved-vendors only, same as public discovery.
    if (vendor.status !== 'approved') throw new BadRequestException('النشاط لسه مش معتمد');
    // بوابات الأقسام: لا بيع من نشاط قسمه معطّل.
    const _orderCat = await assertVendorCategoryActive(vendor, this.categories);
    // تدفق التفعيل: نشاط معلّق/واقف مؤقتًا ما يستقبلش طلبات.
    try { await this.people.assertVendorActivated(vendor.id); }
    catch { throw new BadRequestException('النشاط واقف مؤقتًا ومش بيستقبل طلبات دلوقتي'); }
    // إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
    // المحل المقفول (خارج الدوام أو في إجازة) ميتطلبش منه خالص:
    // فلتر «فاتح دلوقتي» بيخفيه من نتايج البحث بس، أما الطلب نفسه
    // فيتقفل هنا على الخادم — مفيش طلب يعدّي من واجهة مباشرة.
    // (تاجر مظبطش دوام/إجازات خالص: فاتح على طول، زي قبل كده.)
    const _cs = vendorClosedStatus(vendor, new Date());
    if (_cs.closed) {
      throw new BadRequestException(_cs.messageAr ?? 'المحل مغلق حاليًا ولا يستقبل طلبات');
    }
    // أحمد 2026-12-09 (3 تعديلات — أقسام بلا دفع): الطلب من تاجر
    // في قسم مش بيبيع منتجات أونلاين مرفوض — العميل يتواصل مع
    // صاحب النشاط مباشرة. ده بيقفل بيع السيارات من السلة (العرض
    // تواصل فقط زي العقارات) وكل أقسام بلا دفع (عقارات/وظائف/
    // حكومية/مبوبة/أخبار)؛ أقسام الحجز (ملاعب/أطباء/مناسبات/
    // خروجات/تعليم/خدمات/نقل) بتتباع عبر الحجز مش السلة.
    // Audit R1 team C (F-C2): the two cases need DIFFERENT messages —
    // a booking-section customer was told "هذا القسم بلا دفع داخل
    // التطبيق" although the section DOES take in-app payment via
    // booking. No-payment sections keep the contact-only message.
    const _orderSlug = _orderCat.slug;
    if (!isOrderCategorySlug(_orderSlug)) {
      if (isNoPaymentCategorySlug(_orderSlug)) {
        throw new BadRequestException('هذا القسم بلا دفع داخل التطبيق — تواصل مباشرة مع صاحب النشاط');
      }
      throw new BadRequestException('هذا القسم يبيع عن طريق الحجز وليس السلة — احجز الخدمة مباشرة من صفحة النشاط');
    }
    // R61 — an order needs a reachable mobile: the ACCOUNT phone must
    // exist to create an order (legacy email-only accounts have none).
    // The frontend prompts for it first and saves it via PATCH
    // /auth/me; a direct API call gets this Arabic 400 instead of a
    // phoneless order the vendor/courier could never follow up. The
    // legacy placeholder counts as missing (realPhone). Applies to
    // delivery AND pickup — the vendor still needs to reach the
    // customer — and to Rx orders too.
    const account = await this.users.findOne({ where: { id: user.id } });
    if (!realPhone(account?.phone)) {
      throw new BadRequestException('لا يوجد رقم موبايل مرتبط بحسابك — أضف رقم موبايل من بيانات حسابك ثم أعد المحاولة');
    }
    // S4b — a customer whose online payment is locked (3 fake-receipt
    // strikes) may only order cash-on-delivery / cash-on-site; a
    // direct-method order is refused at creation, not just at the
    // receipt step.
    if (account?.onlinePayLocked && dto.paymentMethod && DIRECT_PAYMENT_METHODS.includes(dto.paymentMethod)) {
      throw new ForbiddenException('الدفع أونلاين مقفول مؤقتًا على حسابك — تقدر تطلب بالدفع كاش بس لحد ما الإدارة تراجع حسابك');
    }
    // R61 — explicit per-order recipient number: Egyptian mobile when
    // supplied (400 on a bad format), stored on the order — never on
    // the address, the recipient may differ every order.
    let deliveryPhone: string | null = null;
    if (dto.deliveryPhone !== undefined && dto.deliveryPhone !== null && String(dto.deliveryPhone).trim() !== '') {
      deliveryPhone = normalizeEgyptianPhone(dto.deliveryPhone);
      if (!isEgyptianMobile(deliveryPhone)) {
        throw new BadRequestException('رقم موبايل المستلم غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)');
      }
    }
    // تنبيه «المندوب قرب منك» (فكرة 8) — إحداثيات مكان التوصيل لهذا
    // الطلب: اختياريتان، معًا أو لا شيء (نصف زوج بلا معنى → 400)،
    // وفي النطاق الجغرافي (الـ DTO يتحقق أيضًا؛ هذا حارس ثانٍ لمن
    // ينادي createOrder من غير أنبوب التحقق). لطلب الاستلام (pickup)
    // لا معنى لهما — العميل يستلم بنفسه — فتُتجاهلان حتى لو أُرسلتا.
    let deliveryLat: number | null = null;
    let deliveryLng: number | null = null;
    if (dto.deliveryType !== 'pickup'
      && (dto.deliveryLat !== undefined || dto.deliveryLng !== undefined)) {
      if (dto.deliveryLat === undefined || dto.deliveryLng === undefined) {
        throw new BadRequestException('أرسل إحداثيات مكان التوصيل كاملة (خط عرض وخط طول) أو لا ترسل شيئًا');
      }
      const la = Number(dto.deliveryLat);
      const ln = Number(dto.deliveryLng);
      if (!Number.isFinite(la) || !Number.isFinite(ln) || la < -90 || la > 90 || ln < -180 || ln > 180) {
        throw new BadRequestException('إحداثيات مكان التوصيل غير صحيحة — خط العرض بين -90 و 90 وخط الطول بين -180 و 180');
      }
      deliveryLat = la; deliveryLng = ln;
    }
    /** Fix round 10 follow-up (2026-11-29) — Rx prescription order:
     *  empty items + no paymentMethod yet (pharmacist prices it later).
     *  A normal order (items present) without a paymentMethod is still
     *  a 400 — the method is what the prepaid gate and the vendor's
     *  payment confirmation run on. */
    const isRx = !dto.items || dto.items.length === 0;
    // Guest/customer round 1 (2026-12-12): an empty-items order is a
    // prescription (Rx) order — pharmacies only. Without this gate any
    // customer could create a zero-total, item-less order at a
    // restaurant/shop (verified live on the test env: 201 at a
    // restaurant), polluting the vendor panel and notifications.
    if (isRx) {
      const cat = vendor.categoryId ? await this.categories.findOne({ where: { id: vendor.categoryId } }) : null;
      if (cat?.slug !== 'pharmacies') {
        throw new BadRequestException('الطلب من غير أصناف ده طلب روشتة للصيدليات بس — اختر أصنافك الأول');
      }
    }
    if (!isRx && !dto.paymentMethod) {
      throw new BadRequestException('اختر طريقة الدفع للطلب');
    }
    if (dto.paymentMethod) await assertCreationMethod(this.config, dto.paymentMethod);
    await assertPaymentMethodOptionEnabled(this.config, dto.paymentMethod);
    // Fix round 2 (D7) — server-side coupon: only the CODE comes from
    // the client. Existence / active / expiry / vendor scope are
    // validated here, BEFORE any stock moves; the discount itself is
    // recomputed inside the transaction from the real subtotal (a
    // client-sent amount is never trusted). Rx orders have no subtotal
    // yet, so a coupon on one is a 400.
    let coupon: Coupon | null = null;
    const couponCode = typeof dto.couponCode === 'string' ? dto.couponCode.trim() : '';
    if (couponCode) {
      if (isRx) throw new BadRequestException('الكوبون لا يسري على طلبات الروشتة — لا يوجد مبلغ يُخصم منه بعد');
      coupon = (await this.coupons.resolveForOrder(couponCode, 0, vendor.id)).coupon;
    }
    // R35 fix (S9-D2, P0) — pharmacy purchases are PREPAID ONLY (spec:
    // «الدفع المسبق إلزامي… الشراء من الصيدليات: دفع مسبق كامل قبل
    // تأكيد الطلب»): a pharmacy-category vendor takes no cash on
    // delivery / cash on site, for any order. COD stays allowed for
    // restaurants/shops, where it fits real local practice.
    if (dto.paymentMethod === 'cash_on_delivery' || dto.paymentMethod === 'cash_on_site') {
      const cat = vendor.categoryId ? await this.categories.findOne({ where: { id: vendor.categoryId } }) : null;
      if (cat?.slug === 'pharmacies') {
        throw new BadRequestException('طلبات الصيدليات دفع مقدّم بس — الدفع عند الاستلام مش متاح للصيدليات');
      }
    }
    const isDirect = !!dto.paymentMethod && DIRECT_PAYMENT_METHODS.includes(dto.paymentMethod);
    const detail = isDirect ? paymentDetailForMethod(dto.paymentMethod!, vendor.paymentDetails, vendor.enabledPaymentMethods) : null;
    if (dto.paymentMethod === 'card_gateway' && !vendor.enabledPaymentMethods?.includes('card_gateway')) {
      throw new BadRequestException('النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية');
    }
    if (isDirect && !detail) {
      throw new BadRequestException('النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية');
    }
    // R63 — cash is toggleable per vendor: an explicit enabled list
    // that omits cash takes COD off the menu (a disabled method 400s
    // exactly like a missing number does for direct methods). Legacy
    // (NULL) lists always offer cash, as before. `cash_on_site` is
    // never in an explicit list, so it 400s there too (D12).
    if ((dto.paymentMethod === 'cash_on_delivery' || dto.paymentMethod === 'cash_on_site')
      && !availablePaymentMethods(vendor.paymentDetails, vendor.enabledPaymentMethods).includes(dto.paymentMethod)) {
      throw new BadRequestException('النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية');
    }
    // Design216 ease (c) — vendor full/partial policy applies to
    // product orders too, not bookings only. Explicit policy only:
    // cash_full rejects online, online_full/split reject cash.
    // Legacy vendor (paymentMode null) keeps method-decides. Rx
    // orders have no method/total yet — the policy bites when the
    // pharmacist prices and the customer picks a method.
    if (!isRx && dto.paymentMethod) {
      try { resolveOrderPaymentPlan(vendor, dto.paymentMethod, 0); }
      catch (e) { throw new BadRequestException((e as Error).message); }
    }
    // R35 (D-13) — the prescription photo itself (resized data URL from
    // the client, max 880px JPEG): stored in the order's rxImageDataUrl
    // text column so the pharmacist opens the real image. Only for Rx
    // (empty-items) orders; capped at 1 MB — a client sending a raw
    // multi-MB photo is a 400, not a silent truncation.
    let rxImageDataUrl: string | null = null;
    if (dto.rxImageDataUrl !== undefined && dto.rxImageDataUrl !== null && dto.rxImageDataUrl !== '') {
      if (!isRx) throw new BadRequestException('صورة الروشتة لطلبات الروشتة بس');
      if (typeof dto.rxImageDataUrl !== 'string' || !dto.rxImageDataUrl.startsWith('data:image/')) {
        throw new BadRequestException('صورة الروشتة لازم تكون صورة صحيحة');
      }
      if (dto.rxImageDataUrl.length > 1000000) {
        throw new BadRequestException('صورة الروشتة كبيرة أوي — أقصاها 1 ميجا بعد التصغير');
      }
      rxImageDataUrl = dto.rxImageDataUrl;
    }
    let address: Address | null = null;
    if (dto.addressId) {
      // R55: a non-UUID addressId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.addressId)) throw new NotFoundException('العنوان غير موجود');
      address = await this.addresses.findOne({ where: { id: dto.addressId, userId: user.id } });
      if (!address) throw new NotFoundException('العنوان غير موجود');
    }
    // R35 (D-56/D1): a delivery order with NO address at all used to be
    // created (and even spawned a delivery job with an undefined
    // address). Pickup needs none; delivery needs an addressId or a
    // place. Placed AFTER the payment-method checks above, so an
    // unsupported-method order still fails as UNSUPPORTED_PAYMENT_METHOD.
    const isDelivery = dto.deliveryType !== 'pickup';
    if (isDelivery && !address && !(dto.place?.trim())) {
      throw new BadRequestException('عنوان التوصيل إجباري — اختر عنوانًا من دفتر عناوينك');
    }
    // Fix round 2 (D6): the fee follows the address's STORED place —
    // the zone the customer chose in the form — never the free-text
    // district alone, and never an independent place picker. When an
    // address is present the place is derived from it; a
    // client-supplied place that maps to a different delivery zone
    // than the address is rejected outright (e.g. an address in
    // صفط زريق with place بهنيا). A place the zone lookup cannot map
    // (unknown village) does not trip the check — the address still
    // wins and the fee falls back to the city rate (D-70).
    const addrPlace = address?.placeName?.trim() || address?.area || undefined;
    let effectivePlace = dto.place?.trim() || addrPlace;
    if (addrPlace && dto.place?.trim()) {
      const zAddr = areaZoneId(addrPlace);
      const zPlace = areaZoneId(dto.place);
      if (zAddr && zPlace && zAddr !== zPlace) {
        throw new BadRequestException('مكان التوصيل مش مطابق للعنوان المختار');
      }
      effectivePlace = addrPlace;
    }
    const deliveryFee = dto.deliveryType === 'pickup' ? 0
      : (await this.deliveryFeeForRoute(vendor.area ?? vendor.city ?? null, effectivePlace)).fee;
    // Fix round 14 (note 27): a LATER order joining a group that is
    // already FAR pays its own merchant-area leg fee from creation (the
    // quote the customer saw).
    // Fix round 15 follow-up (B-R12): a LATER order joining a NEAR
    // group stores NO fee at all — the ANCHOR (first) order is the
    // only one carrying the group's single stored fee (deliveryFee +
    // cashOnDeliveryFee both 0 here). Before this fix every grouped
    // order stored the full 15, so stored fees (15+15) never matched
    // the displayed single-trip fee. A group that turns out FAR is
    // repriced leg-by-leg by repriceGroupLegs at creation (below) and
    // again at confirm; a cancelled anchor's fee moves to the next
    // member in doCancelOrder.
    let groupLegFee: number | null = null;
    if (dto.deliveryGroupId?.trim() && dto.deliveryType !== 'pickup') {
      const sibs = await this.orders.find({
        where: { deliveryGroupId: dto.deliveryGroupId.trim(), userId: user.id },
      });
      const activeSibs = sibs.filter((s) => s.status !== 'cancelled');
      if (activeSibs.length) {
        const sibVendors = await this.vendors.find({
          where: [...new Set(activeSibs.map((s) => s.vendorId).filter((x): x is string => !!x))].map((id) => ({ id })),
        });
        const points = [...sibVendors.map((v) => this.vendorPoint(v)), this.vendorPoint(vendor)];
        // R35 (S12/F-D8): nearness uses the server-owned zone keywords.
        if (!allMerchantsNear(points, await this.zoneKeywords())) {
          groupLegFee = (await this.deliveryFeeForRoute(
            vendor.area ?? vendor.city ?? null, effectivePlace,
          )).fee;
        } else {
          groupLegFee = 0;
        }
      }
    }
    const finalDeliveryFee = groupLegFee ?? deliveryFee;

    // Finish-32 edge-cases (duplicate submits) + R2-OBS-DOUBLE-SUBMIT:
    // a replayed checkout — double-click / double-tap on «تأكيد
    // الطلبات», or a retried POST whose first attempt already
    // landed — re-sends the SAME idempotencyKey (per purchase
    // intent, delivery AND pickup) and/or the SAME deliveryGroupId
    // for the same customer + vendor. The server is the last line
    // of defence: return the ORIGINAL order instead of creating a
    // second one. The check that matters runs INSIDE the creation
    // transaction under advisory locks keyed by the intent, so two
    // CONCURRENT submits serialise: the loser blocks on the lock,
    // then sees the winner's committed order and replays it — no
    // duplicate order, no second stock decrement, no second
    // notification. A different key/group is a genuinely new order
    // (two legitimate consecutive orders are never blocked).
    // Cancelled orders don't count for the GROUP guard — a re-order
    // after a cancellation is a genuinely new order with a fresh
    // group id anyway; the idempotency KEY always replays its
    // original order (a new intent must mint a new key).
    const groupId = dto.deliveryGroupId?.trim() ? dto.deliveryGroupId.trim() : null;
    const created = await this.ds.transaction(async (tx) => {
      if (idemKey) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`order-idem:${user.id}:${idemKey}`]);
        const prior = await tx.findOne(Order, { where: { userId: user.id, idempotencyKey: idemKey } });
        if (prior) {
          if ((prior.vendorId ?? null) !== vendor.id) {
            throw new ConflictException('مفتاح عدم التكرار ده اتستخدم لطلب عند نشاط تاني — ابدأ عملية شراء جديدة');
          }
          // R3-D503 داخل القفل نفسه: متزامن بمحتوى مختلف = 409،
          // لا رجوع صامت لطلب الفائز ولا خصم مخزون ثانٍ.
          await this.assertIdempotencyContent(prior, idemFingerprint!, async (p) =>
            legacyOrderMatchesContent(
              p, await tx.find(OrderItem, { where: { orderId: p.id } }), dto));
          return { order: prior, replayed: true };
        }
      }
      if (groupId) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`order-group:${user.id}:${vendor.id}:${groupId}`]);
        const prior = await tx.findOne(Order, {
          where: { deliveryGroupId: groupId, userId: user.id, vendorId: vendor.id },
          order: { createdAt: 'DESC' },
        });
        if (prior && prior.status !== 'cancelled') return { order: prior, replayed: true };
      }
      let subtotal = 0;
      const items: OrderItem[] = [];
      // Audit-arch: lock product rows in ONE global order (productId
      // ascending). Locking in cart order deadlocks two concurrent
      // carts holding the same products in reverse order (one tx
      // dies with 40P01 -> bare 500). Display order is restored
      // below via the original index.
      const lockOrderedItems = dto.items
        .map((it, idx) => ({ it, idx }))
        .sort((a, b) => (a.it.productId < b.it.productId ? -1 : a.it.productId > b.it.productId ? 1 : a.idx - b.idx));
      for (const { it, idx } of lockOrderedItems) {
        // R55: a non-UUID productId must 404 (same message as an unknown product UUID), never reach Postgres as a uuid cast and 500.
        if (!UUID_RE.test(it.productId)) throw new NotFoundException(`المنتج غير موجود عند النشاط ده`);
        // قفل صف المنتج داخل المعاملة: طلبان متزامنان على آخر قطعة
        // يتسلسلان هنا — الثاني يقرأ المخزون بعد خصم الأول فيُرفض،
        // بدل ما الاتنين يعدّوا فحص stock>=quantity على نفس القيمة.
        const p = await tx.findOne(Product, {
          where: { id: it.productId, vendorId: vendor.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!p) throw new NotFoundException(`المنتج غير موجود عند النشاط ده`);
        if (!p.isAvailable) throw new BadRequestException(`«${p.nameAr}» غير متوفر حاليًا`);
        // R35 fix (S1-D3) — a supplied size must exist on the product.
        const itemSize = typeof it.size === 'string' ? it.size.trim() : '';
        if (itemSize && Array.isArray((p as Product & { sizes?: string[] }).sizes)
          && (p as Product & { sizes?: string[] }).sizes!.length
          && !(p as Product & { sizes?: string[] }).sizes!.includes(itemSize)) {
          throw new BadRequestException(`المقاس ${itemSize} غير متوفر في «${p.nameAr}»`);
        }
        // كمية محدودة: حجز عند إنشاء الطلب ويقف عند الصفر. مفتوحة:
        // لا فحص ولا خصم — stock يفضل كما هو مهما اتطلب.
        if (!canFulfillQuantity(p, it.quantity)) throw new BadRequestException(`المخزون مش كافي من «${p.nameAr}» — قلّل الكمية أو اختر منتج تاني`);
        p.stock = applyStockDelta(p, it.quantity) as number;
        // F32 DISCOVERY — a sell-out by purchase arms the stockout
        // event (lastStockoutAt) so the next restock notifies the
        // product's «notify me» watchers. Stock was >0 here (the
        // check above), so hitting 0 is always a fresh sell-out.
        if (!isOpenQuantity(p) && p.stock === 0) p.lastStockoutAt = new Date();
        await tx.save(p);
        // Design216 ease (a) — extras priced from the SERVER
        // catalogue; unknown/duplicate codes and a tampered claimed
        // total are 400s. Extras exist only on food customize.
        let pricedExtras;
        try { pricedExtras = priceOrderExtras(it.extras, it.extrasTotal); }
        catch (e) { throw new BadRequestException((e as Error).message); }
        if (pricedExtras.extras.length && _orderSlug !== 'food') {
          throw new BadRequestException('الإضافات متاحة لمنتجات المطاعم بس');
        }
        const total = round2((Number(p.price) + pricedExtras.extrasTotal) * it.quantity);
        subtotal = round2(subtotal + total);
        // R3-D201: إجمالي فوق سقف numeric(10,2) رفض عربي قبل
        // الكتابة (المعاملة تتراجع والمخزون يرجع كما كان).
        if (!orderTotalWithinLimit(total) || !orderTotalWithinLimit(subtotal)) {
          throw new BadRequestException('إجمالي الطلب كبير أوي — قلّل الكمية أو قسّم الطلب على طلبين.');
        }
        items[idx] = tx.create(OrderItem, {
          productId: p.id, nameSnapshot: p.nameAr,
          priceSnapshot: Number(p.price), quantity: it.quantity, total,
          size: itemSize || null, quantityType: p.quantityType ?? 'limited',
          extras: pricedExtras.extras.length ? pricedExtras.extras : null,
          extrasTotal: pricedExtras.extrasTotal,
        });
      }
      // Concurrency audit 2026-12-15: re-validate the coupon INSIDE
      // the transaction (row-locked via resolveForOrder's manager
      // path). The pre-tx resolve above is only an early 400; using
      // its stale snapshot let a coupon deactivated / re-valued /
      // expired after that read still discount this order at the old
      // terms. A failure here rolls the stock decrement back too.
      if (couponCode) {
        coupon = (await this.coupons.resolveForOrder(couponCode, subtotal, vendor.id, tx)).coupon;
      }
      // قرار منتج 3 — لقطة شروط عمولة التاجر وقت الإنشاء (النسبة
      // الفعالة + هل تستحق): تغيير النموذج/النسبة لاحقًا لا يرجّع
      // على الطلبات القديمة — كل طلب يفضل على لقطته.
      // Audit-arch: read config on the TRANSACTION manager. The
      // repository read needed a second pool connection while this
      // tx held one (pool max=10): 10 concurrent checkouts could
      // starve each other into connectionTimeout 500s.
      const globalPctRow = await tx.findOne(AppConfig, { where: { key: GLOBAL_COMMISSION_RATE_KEY } })
        ?? await tx.findOne(AppConfig, { where: { key: 'commission_global' } });
      // R1-D301: بوابة الاستحقاق — طلبات الأقسام الستة بس (مفروضة
      // أصلًا فوق، واللقطة تحملها صراحة).
      const _snap = commissionSnapshotFor({
        eligible: isOrderCategorySlug(_orderSlug),
        model: vendor.revenueModel ?? 'subscription',
        storedPercent: Number(vendor.commissionPercent ?? 0),
        commissionExplicit: vendor.commissionExplicit,
        globalPct: parseGlobalCommissionRate(globalPctRow?.value),
        trialActive: (vendor as any).activationState === 'trial' && (!(vendor as any).trialEndsAt || String((vendor as any).trialEndsAt).slice(0, 10) >= dayStr(new Date())!),
      });
      const snapRate = _snap.rate;
      const snapAccrues = _snap.accrues;
      const o = tx.create(Order, {
        orderNumber: orderNumber('DN'),
        userId: user.id, vendorId: vendor.id,
        commissionRateSnapshot: snapRate, commissionAccruesSnapshot: snapAccrues,
        addressId: address?.id,
        // R61 — the explicit per-order recipient mobile (null = fall
        // back to address/account phone in the presenters).
        deliveryPhone,
        // تنبيه «المندوب قرب منك» (فكرة 8) — إحداثيات مكان التوصيل
        // (null = العميل لم يرسلها؛ بلا إحداثيات لا إشعار قرب أبدًا).
        deliveryLat, deliveryLng,
        deliveryType: dto.deliveryType ?? 'delivery',
        paymentMethod: dto.paymentMethod ?? null,
        // Rx orders wait on the pharmacist to price the prescription
        // first, so they sit in awaiting_payment_confirmation like a
        // direct-payment order — never 'new'/'pending_cod', no method
        // was chosen yet.
        status: isDirect || isRx ? 'awaiting_payment_confirmation' : 'new',
        paymentStatus: isDirect || isRx ? 'awaiting_payment_confirmation' : 'pending_cod',
        vendorPaymentDetail: detail,
        // S4b — full snapshot of the vendor's payment setup at ORDER
        // time (numbers + enabled list; the presenter strips the
        // account-holder names before any customer read). If the
        // vendor changes his details later, the pay modal warns the
        // customer (payDetailsChanged).
        payDetailsSnapshot: { details: vendor.paymentDetails ?? {}, enabled: vendor.enabledPaymentMethods ?? null },
        subtotal, deliveryFee: finalDeliveryFee,
        // Fix round 14 (note 31): the delivery fee is CASH on delivery
        // — it is NEVER inside `total`. `total` is merchant money ONLY
        // (what the customer transfers online); `cashOnDeliveryFee` is
        // the cash handed to the courier on delivery (0 for pickup).
        cashOnDeliveryFee: finalDeliveryFee,
        // Fix round 2 (D7): the discount is computed HERE from the
        // real subtotal — never from a client-sent amount. `total` is
        // subtotal − discount; the delivery fee stays cash and is
        // never discounted.
        discount: coupon ? computeCouponDiscount(coupon, subtotal) : 0,
        couponCode: coupon ? coupon.code : null,
        total: coupon ? round2(subtotal - computeCouponDiscount(coupon, subtotal)) : subtotal,
        // Design216 ease (c) — pay-what-when snapshot from the
        // vendor policy (legacy: method decides). Receipt amount =
        // amountDueNow - wallet credit; balanceDue is collected on
        // delivery/pickup per balanceMethod.
        ...(() => {
          const _tot = coupon ? round2(subtotal - computeCouponDiscount(coupon, subtotal)) : subtotal;
          const _plan = isRx
            ? { mode: null, dueNow: 0, balance: 0, balanceMethod: null }
            : resolveOrderPaymentPlan(vendor, dto.paymentMethod, _tot);
          return {
            paymentModeSnapshot: _plan.mode, amountDueNow: _plan.dueNow,
            balanceDue: _plan.balance, balanceMethod: _plan.balanceMethod,
          };
        })(),
        deliveryGroupId: groupId,
        idempotencyKey: idemKey,
        idempotencyFingerprint: idemFingerprint,
        notes: dto.notes, place: effectivePlace,
        rxImageDataUrl,        items,
      });
      await tx.save(o);
      await tx.save(tx.create(OrderStatusHistory, {
        orderId: o.id, status: o.status, changedBy: user.id,
        note: isRx ? 'Rx order created — pharmacist prices the prescription'
          : isDirect ? 'Order created — awaiting vendor payment confirmation' : 'Order created (cash on delivery)',
      }));
      // Fix round 14 (notes 4/5 — refunds-only wallet, auto-deduct):
      // the customer's refund balance with THIS business is applied
      // automatically to his next invoice from that business (up to
      // the online total). Rx orders have no total yet — nothing to
      // apply against. `useWalletCredit: false` opts out.
      // Fix round 2 (D7): the credit caps at the DISCOUNTED total —
      // a coupon must not let wallet credit exceed what is owed.
      // رصيد المحفظة ائتمان على المستحق أونلاين فقط: تطبيقه على
      // طلب كاش كان يخصم الرصيد ثم يدفع العميل الإجمالي كاملًا
      // نقدًا عند التسليم (دفع مزدوج) — الكاش لا مستحق أونلاين له.
      if (isDirect && !isRx && dto.useWalletCredit !== false) {
        const applied = await this.applyWalletCreditTx(tx, user.id, vendor.id, o.id, Number(o.amountDueNow ?? o.total));
        if (applied > 0) {
          o.walletCreditApplied = applied;
          await tx.save(o);
        }
      }
      return { order: o, replayed: false };
    }).catch(async (e: any) => {
      // R2-OBS-DOUBLE-SUBMIT backstop: the unique (userId,
      // idempotencyKey) index is the last line if a writer ever
      // bypasses the advisory lock — replay the winner's order
      // instead of surfacing a 500. The loser's transaction (stock
      // included) has already rolled back.
      if (idemKey && idemFingerprint && e?.code === '23505') {
        const prior = await this.priorOrderByIdempotencyKey(
          user.id, idemKey, vendor.id, idemFingerprint, legacyOrderMatch);
        if (prior) return { order: prior, replayed: true };
      }
      throw e;
    });
    const order = created.order;
    // إعادة إرسال: الطلب الأصلي كما هو — بلا إعادة تسعير مجموعة
    // وبلا إشعارات ثانية وبلا تأكيد تلقائي ثانٍ.
    if (created.replayed) return this.getOrder(order.id, user);

    const _r16group = dto.deliveryGroupId?.trim() && dto.deliveryType !== 'pickup';
    if (_r16group) {
      // Fix round 16 (R-12): stored == quoted == displayed, from
      // creation — not only at confirm. The joiner's own fee above is
      // already its leg fee, but the ANCHOR was priced when the group
      // had one member, from the CUSTOMER's area fee: in a FAR group
      // that is not its own leg fee (e.g. a بهنيا anchor created first
      // for a city customer stored 15, while the quote charges its
      // 35 leg — stored 15+15 vs quoted 50). Repricing the whole
      // group now corrects the anchor to its own leg fee; NEAR groups
      // return early inside repriceGroupLegs (anchor 15 + joiner 0).
      await this.repriceGroupLegs(order);
    }

    const _r15custP = await this.customerPersonOf(order.userId);
    const _r15cust = _r15custP.name;
    const _r15custT = titledCustomerName(_r15custP.gender, _r15cust);
    await this.notify(vendor.ownerId, 'order', 'طلب جديد', `طلب جديد من «${titledCustomerNameStandalone(_r15custP.gender, _r15cust)}» ${order.orderNumber} بقيمة ${order.total} جنيه`, { orderId: order.id, customerId: order.userId, customerName: _r15cust, customerTitle: _r15custT || null, merchantName: vendor.nameAr, vendorId: vendor.id, actionKind: 'order_review' });
    await this.notifyVendorTeamWithPerm(vendor, 'orders.view', 'order', 'طلب جديد', `طلب جديد من «${titledCustomerNameStandalone(_r15custP.gender, _r15cust)}» ${order.orderNumber} بقيمة ${order.total} جنيه في نشاط «${vendor.nameAr}»`, { orderId: order.id, customerId: order.userId, customerName: _r15cust, customerTitle: _r15custT || null, actionKind: 'order_review' });
    // Fix round 16 (R-33): the owner never saw orders — only the vendor
    // owner was notified. Same named notification to every admin.
    await this.notifyAdmins('order', 'طلب جديد', `طلب جديد من «${titledCustomerNameStandalone(_r15custP.gender, _r15cust)}» ${order.orderNumber} بقيمة ${order.total} جنيه — النشاط: «${vendor.nameAr}»`, { orderId: order.id, customerId: order.userId, customerName: _r15cust, customerTitle: _r15custT || null, merchantName: vendor.nameAr, vendorId: vendor.id, actionKind: 'order_review' }, [vendor.ownerId]);
    // جولة إصلاح تدقيق الأدوار (F24): إنشاء الطلب نفسه حدثٌ للعميل —
    // كان الإشعار يذهب للتاجر والمالك فقط، فبقي مركز إشعارات العميل
    // فارغًا بعد إنشاء طلبه (أحد أسباب F24).
    await this.notify(order.userId, 'order', 'تم استلام طلبك', `استلمنا طلبك ${order.orderNumber} من «${vendor.nameAr}» بقيمة ${order.total} جنيه — هنبلّغك أول ما يتأكد`, { orderId: order.id, customerId: order.userId, merchantName: vendor.nameAr, vendorId: vendor.id });
    // Fix round 15 (R-06) — a fully wallet-covered order (amountDueOnline
    // == 0) has nothing left to transfer, so there is no receipt the
    // customer could ever submit for it; leaving it in
    // awaiting_payment_confirmation stuck it forever (3/3 in the R14
    // wallet test). Auto-confirm it at creation: same effects as a
    // vendor receipt confirmation (confirmed + paid + delivery task in
    // the pool + customer notified), with the audit row saying the
    // refund credit covered the full total. Rx orders are excluded
    // (no total yet) and so are COD orders (isDirect is false).
    if (isDirect && !isRx && round2(Number(order.amountDueNow ?? order.total) - Number(order.walletCreditApplied ?? 0)) === 0) {
      await this.autoConfirmZeroAmountOrder(order, vendor, user);
    }
    return this.getOrder(order.id, user);
  }

  /** «اطلب أي حاجة» — إنشاء طلب مفتوح من محل مش مسجل (مقترح
   *  المميزات (ب) فكرة 1). بلا تاجر وبلا أصناف: الطلب هو نص العميل +
   *  اسم المحل. كاش عند التسليم بس — paymentMethod ثابت
   *  cash_on_delivery وpaymentStatus pending_cod، وwalletCreditApplied
   *  صفر دايمًا (مفيش خصم محفظة ولا دفع إلكتروني في الطلب ده أبدًا).
   *  الأجرة هي الرسوم الثابتة حسب المنطقة من deliveryFeeForPlace
   *  (نفس قواعد رسوم التوصيل — بلا مزاد وبلا تفاوض) وتتخزن في
   *  deliveryFee + cashOnDeliveryFee. مهمة التوصيل تُنشأ فورًا في
   *  المجمّع (pending، بلا مندوب) — أي مندوب معتمد متاح يقدر يقبلها،
   *  والقبول نفسه يحجزها (accept يقفلها بقفل كتابة). الطلب يتتبع زي
   *  أي طلب (نفس presentOrder ونفس سجل الحالات). */
  async createOpenRequest(user: AuthedUser, dto: CreateOpenRequestDto) {
    // R2-OBS-DOUBLE-SUBMIT: نفس عقد createOrder — إعادة إرسال نية
    // الشراء المفتوحة ترجع الطلب الأصلي؛ الفحص الحاسم تحت قفل
    // استشاري داخل معاملة الإنشاء.
    const idemKey = this.normalizeIdempotencyKey(dto.idempotencyKey);
    const idemFingerprint = idemKey
      ? openRequestIdempotencyFingerprint(dto) : null;
    const legacyOpenMatch = async (prior: Order) =>
      legacyOpenRequestMatchesContent(prior, dto);
    if (idemKey && idemFingerprint) {
      const prior = await this.priorOrderByIdempotencyKey(
        user.id, idemKey, null, idemFingerprint, legacyOpenMatch);
      if (prior) return this.getOrder(prior.id, user);
    }
    await assertOwnerOptionEnabled(this.config, 'open_requests');
    await assertPaymentMethodOptionEnabled(this.config, 'cash_on_delivery');
    const requestText = typeof dto.requestText === 'string' ? dto.requestText.trim() : '';
    const shopName = typeof dto.shopName === 'string' ? dto.shopName.trim() : '';
    if (!isValidOpenRequestText(requestText)) {
      throw new BadRequestException('اكتب اللي عاوزه (3–500 حرف)');
    }
    if (!isValidOpenRequestShop(shopName)) {
      throw new BadRequestException('اكتب اسم المحل أو المكان (2–120 حرف)');
    }
    // R61 — موبايل المستلم لهذا الطلب (اختياري؛ لو اتبعت لازم يكون
    // موبايل مصري صالح، زي createOrder).
    const deliveryPhone = typeof dto.deliveryPhone === 'string' && dto.deliveryPhone.trim()
      ? dto.deliveryPhone.trim()
      : undefined;
    if (deliveryPhone && !isEgyptianMobile(deliveryPhone)) {
      throw new BadRequestException('رقم موبايل التوصيل لازم يكون مصري صحيح');
    }
    let address: Address | null = null;
    if (dto.addressId) {
      if (!UUID_RE.test(dto.addressId)) throw new NotFoundException('العنوان غير موجود');
      address = await this.addresses.findOne({ where: { id: dto.addressId, userId: user.id } });
      if (!address) throw new NotFoundException('العنوان غير موجود');
    }
    // التوصيل محتاج عنوان: عنوان محفوظ أو place مكتوب — بلا عنوان
    // المندوب ميعرفش يوصّل فين (نفس قاعدة createOrder).
    const addrPlace = address?.placeName?.trim() || address?.area || undefined;
    const effectivePlace = dto.place?.trim() || addrPlace;
    if (!address && !effectivePlace) {
      throw new BadRequestException('عنوان التوصيل إجباري — اختر عنوانًا من دفتر عناوينك');
    }
    if (addrPlace && dto.place?.trim()) {
      const zAddr = areaZoneId(addrPlace);
      const zPlace = areaZoneId(dto.place);
      if (zAddr && zPlace && zAddr !== zPlace) {
        throw new BadRequestException('مكان التوصيل مش مطابق للعنوان المختار');
      }
    }
    // الأجرة الثابتة حسب المنطقة — نفس مصدر رسوم التوصيل لكل الطلبات.
    const fee = await this.deliveryFeeFor(effectivePlace);
    const created = await this.ds.transaction(async (tx) => {
      if (idemKey) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`order-idem:${user.id}:${idemKey}`]);
        const prior = await tx.findOne(Order, { where: { userId: user.id, idempotencyKey: idemKey } });
        if (prior) {
          if ((prior.vendorId ?? null) !== null) {
            throw new ConflictException('مفتاح عدم التكرار ده اتستخدم لطلب عند نشاط تاني — ابدأ عملية شراء جديدة');
          }
          await this.assertIdempotencyContent(
            prior, idemFingerprint!, legacyOpenMatch);
          return { order: prior, replayed: true };
        }
      }
      const o = tx.create(Order, {
        orderNumber: orderNumber('DN'),
        userId: user.id, vendorId: null,
        addressId: address?.id,
        deliveryPhone: deliveryPhone ?? null,
        deliveryType: 'delivery',
        paymentMethod: 'cash_on_delivery',
        status: 'new',
        paymentStatus: 'pending_cod',
        subtotal: 0, total: 0, discount: 0,
        deliveryFee: fee, cashOnDeliveryFee: fee,
        walletCreditApplied: 0,
        place: effectivePlace,
        idempotencyKey: idemKey,
        idempotencyFingerprint: idemFingerprint,
        isOpenRequest: true,
        openRequestText: requestText,
        shopName,
        purchaseAmount: null,
        purchaseReceiptPhotoUrl: null,
        purchasedAt: null,
      });
      await tx.save(o);
      await tx.save(tx.create(OrderStatusHistory, {
        orderId: o.id, status: 'new', changedBy: user.id,
        note: `طلب مفتوح «اطلب أي حاجة» من «${shopName}» — بانتظار مندوب يقبل`,
      }));
      // مهمة التوصيل في المجمّع فورًا: الاستلام من اسم المحل (مش
      // تاجر مسجل)، والتسليم على عنوان العميل، والأجرة الثابتة.
      const addr = address;
      const deliveryAddress = this.formatDeliveryAddress(addr);
      const deliveryPhoneStored = realPhone(deliveryPhone)
        ?? realPhone(addr?.phone)
        ?? realPhone((await tx.findOne(User, { where: { id: user.id }, select: { phone: true } }))?.phone) ?? undefined;
      await tx.save(tx.create(Delivery, {
        orderId: o.id, status: 'pending',
        fee, groupOrderIds: [o.id],
        pickupAddress: shopName, deliveryAddress, deliveryPhone: deliveryPhoneStored,
      }));
      return { order: o, replayed: false };
    }).catch(async (e: any) => {
      if (idemKey && idemFingerprint && e?.code === '23505') {
        const prior = await this.priorOrderByIdempotencyKey(
          user.id, idemKey, null, idemFingerprint, legacyOpenMatch);
        if (prior) return { order: prior, replayed: true };
      }
      throw e;
    });
    const order = created.order;
    if (created.replayed) return this.getOrder(order.id, user);
    const cust = await this.customerPersonOf(order.userId);
    await this.notifyAdmins('order', 'طلب مفتوح جديد «اطلب أي حاجة»',
      `طلب مفتوح جديد من «${titledCustomerNameStandalone(cust.gender, cust.name)}» ${order.orderNumber} — «${requestText}» من «${shopName}» — أجرة التوصيل ${fee} جنيه كاش`,
      { orderId: order.id, customerId: order.userId, customerName: cust.name, merchantName: shopName, vendorId: null, actionKind: 'order_review' });
    await this.notify(order.userId, 'order', 'تم استلام طلبك المفتوح',
      `استلمنا طلبك المفتوح ${order.orderNumber} — «${requestText}» من «${shopName}» — أول مندوب متاح يقبله، وتدفع كاش عند التسليم (ثمن الحاجة + ${fee} جنيه أجرة التوصيل)`,
      { orderId: order.id, customerId: order.userId, merchantName: shopName, vendorId: null });
    return this.getOrder(order.id, user);
  }

  /** «اطلب أي حاجة» — المندوب يسجّل المبلغ اللي دفعه فعلًا من جيبه
   *  عند الشراء (+ صورة إيصال المحل اختياريًا). لازم يكون هو المندوب
   *  المسند إليه المهمة، والمهمة في 'accepted' أو 'picked_up' (قبل
   *  ما يطلع «في الطريق»)، والطلب لسه متسلمش ولا اتلغى — التسجيل بعد
   *  الطلوع مينفعش عشان المبلغ ميتغيرش والعميل في الطريق. المبلغ
   *  يتخزن على الطلب (purchaseAmount + purchasedAt) ويتحدّث total/
   *  subtotal عليه (ثمن الحاجة — الكاش المستحق = المبلغ + الأجرة)،
   *  والعميل يتنبّه فورًا بالمبلغ عشان مفيش مفاجأة عند التسليم.
   *  إعادة التسجيل قبل الطلوع مسموحة (تصحيح مبلغ اتكتب غلط) — آخر
   *  قيمة هي المعتمدة. */
  async recordPurchase(deliveryId: string, user: AuthedUser, dto: RecordPurchaseDto) {
    if (!UUID_RE.test(deliveryId)) throw new NotFoundException('مهمة التوصيل غير موجودة');
    const amount = typeof dto?.amount === 'number' ? dto.amount : Number(dto?.amount);
    if (!isValidPurchaseAmount(amount)) {
      throw new BadRequestException('المبلغ لازم يكون رقم أكبر من صفر وأقصاه 1000000');
    }
    // R4-D463: an over-long photo was silently slice()d, corrupting
    // the data URL — reject it with a named Arabic 400 instead.
    if (typeof dto?.receiptPhotoUrl === 'string' && dto.receiptPhotoUrl.trim().length > 200000) {
      throw new BadRequestException('صورة الإيصال كبيرة أوي — ارفع صورة أصغر');
    }
    const receiptPhotoUrl = typeof dto?.receiptPhotoUrl === 'string' && dto.receiptPhotoUrl.trim()
      ? dto.receiptPhotoUrl.trim()
      : null;
    if (receiptPhotoUrl && !isOwnSensitivePhotoUrl(receiptPhotoUrl, user.id)) {
      throw new BadRequestException(SENSITIVE_PHOTO_NOT_OWN_ERROR_AR);
    }
    const c = await this.couriers.findOne({ where: { userId: user.id } });
    const d = await this.deliveries.findOne({ where: { id: deliveryId } });
    if (!d) throw new NotFoundException('مهمة التوصيل غير موجودة');
    if (!c || d.courierId !== c.id) throw new ForbiddenException('مهمة التوصيل دي مش بتاعتك');
    const o = await this.orders.findOne({ where: { id: d.orderId } });
    if (!o || !o.isOpenRequest) throw new BadRequestException('تسجيل مبلغ الشراء لطلبات «اطلب أي حاجة» المفتوحة بس');
    if (!canRecordPurchase(d.status, o.status)) {
      throw new BadRequestException(`ماينفعش تسجّل شراء والتوصيل حالته «${d.status}» والطلب حالته «${o.status}»`);
    }
    const wasRecorded = o.purchaseAmount != null;
    o.purchaseAmount = amount;
    o.purchaseReceiptPhotoUrl = receiptPhotoUrl;
    o.purchasedAt = new Date();
    // ثمن الحاجة هو total الطلب (كاش عند التسليم — الأجرة برّه total
    // زي كل الطلبات: payableTotal = total + الأجرة).
    o.subtotal = amount;
    o.total = amount;
    await this.orders.save(o);
    await this.orders.manager.save(OrderStatusHistory, {
      orderId: o.id, status: o.status, changedBy: user.id,
      note: wasRecorded
        ? `المندوب صحّح مبلغ الشراء إلى ${amount} جنيه`
        : `المندوب اشترى بـ ${amount} جنيه من «${o.shopName ?? ''}» — الكاش المستحق عند التسليم ${cashTotalDue(amount, Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0))} جنيه`,
    });
    const courierName = await this.customerNameOf(c.userId);
    await this.notify(o.userId, 'order', 'المندوب اشترى طلبك',
      `المندوب «${courierName ?? 'مسؤول التوصيل'}» اشترى طلبك المفتوح ${o.orderNumber} بـ ${amount} جنيه من «${o.shopName ?? ''}» — الكاش المستحق عند التسليم ${cashTotalDue(amount, Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0))} جنيه (ثمن الحاجة + أجرة التوصيل)`,
      { orderId: o.id, deliveryId: d.id, merchantName: o.shopName ?? null, vendorId: null });
    await this.notifyCourierCompany(c.id, 'المندوب اشترى طلبًا مفتوحًا',
      `اشترى الطلب المفتوح ${o.orderNumber} بـ ${amount} جنيه من «${o.shopName ?? ''}»`,
      { orderId: o.id, deliveryId: d.id }, [o.userId]);
    // العرض بلا حارس ملكية (presentOrderLoaded): المندوب المسند إليه
    // مش صاحب الطلب — getOrder(user) كان يرفضه 403 «Not your order»
    // بعد ما سجّل الشراء بنجاح.
    const fresh = await this.orders.findOne({ where: { id: o.id } });
    return this.presentOrderLoaded(fresh ?? o);
  }

  /** Fix round 15 (R-06) — system-side confirmation of a zero-amount
   *  order: the customer's refund credit with this business already
   *  paid the whole online total, so no transfer and no receipt exist
   *  to wait for. Mirrors confirmPayment's effects (confirmed + paid
   *  + paidAt + history + audit + delivery task + customer notice)
   *  without a vendor call — the money is already the vendor's own
   *  refund debt being settled, not a transfer the vendor must verify. */
  private async autoConfirmZeroAmountOrder(o: Order, vendor: Vendor, user: AuthedUser) {
    const target = (await this.orders.findOne({ where: { id: o.id } })) ?? o;
    if (target.status !== 'awaiting_payment_confirmation') return;
    target.status = 'confirmed';
    target.paymentStatus = 'paid';
    if (!target.paidAt) target.paidAt = new Date();
    await this.orders.save(target);
    await this.orders.manager.save(OrderStatusHistory, {
      orderId: target.id, status: 'confirmed', changedBy: user.id,
      note: 'Wallet credit covered the full order total — auto-confirmed, no online transfer due',
    });
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'order.payment_confirmed', resourceType: 'order',
      resourceId: target.id, resourceName: target.orderNumber, details: {
        orderNumber: target.orderNumber, amount: Number(target.total),
        walletCreditApplied: Number(target.walletCreditApplied ?? 0),
        autoConfirmed: true, reason: 'wallet_full_coverage',
      },
    }));
    await this.createDeliveryForOrder(target, vendor);
    await this.notify(target.userId, 'payment', 'تم تأكيد الدفع', `تم تأكيد طلبك ${target.orderNumber} — رصيد الاسترداد غطّى المبلغ كاملًا`, { orderId: target.id, merchantName: vendor.nameAr, vendorId: vendor.id });
  }

  /** R35 (D2) — system-side confirmation of a zero-total booking (a
   *  free follow-up, a free service): nothing is owed, so no transfer
   *  and no receipt exist to wait for. Mirrors
   *  autoConfirmZeroAmountOrder (confirmed + paid + paidAt + audit +
   *  customer notice) without a vendor call and without a delivery
   *  (bookings have none). */
  private async autoConfirmZeroAmountBooking(b: Booking, vendor: Vendor, user: AuthedUser) {
    const target = (await this.bookings.findOne({ where: { id: b.id } })) ?? b;
    if (target.status !== 'awaiting_payment_confirmation') return target;
    target.status = 'confirmed';
    target.paymentStatus = 'paid';
    if (!target.paidAt) target.paidAt = new Date();
    await this.bookings.save(target);
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'booking.payment_confirmed', resourceType: 'booking',
      resourceId: target.id, resourceName: target.bookingNumber, details: {
        bookingNumber: target.bookingNumber, amount: Number(target.totalPrice),
        autoConfirmed: true, reason: 'zero_total',
      },
    }));
    await this.notify(target.userId, 'booking', 'تم تأكيد الحجز', `تم تأكيد حجزك ${target.bookingNumber} — لا يوجد مبلغ مستحق`, { bookingId: target.id, merchantName: vendor.nameAr, vendorId: vendor.id });
    return target;
  }

  /** Only the vendor detail for the CHOSEN method is ever exposed, and only
   *  to: the ordering customer, the vendor owner, or an admin. */
  async getOrder(id: string, user?: AuthedUser) {
    // Fix round 10 (W20-B2): a non-UUID id used to reach Postgres as a
    // uuid cast and explode into a 500 — GET /orders/mine was swallowed
    // by the :id route below and 500'd for every customer. Unknown ids
    // are a 404, never a 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id }, relations: { items: true, history: true } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    // R35 — the blanket employee bypass is gone: `user.employeeId` in
    // the JWT used to open ANY order platform-wide. An employee reads
    // an order only when his effective permissions include orders.view
    // AND his scopeVendorId is the order's vendor (see
    // employeeMayReadVendor). The customer / vendor-owner checks are
    // role-column free (roles are non-exclusive).
    if (!user) return this.presentOrderLoaded(o); // internal call — trusted
    if (user.role === 'admin') return this.presentOrderLoaded(o);
    if (o.userId === user.id) return this.presentOrderLoaded(o);
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    if (v && v.ownerId === user.id) return this.presentOrderLoaded(o);
    if (await this.employeeMayReadVendor(user, o.vendorId, 'orders.view')) {
      return this.presentOrderLoaded(o);
    }
    throw new ForbiddenException('الطلب ده مش بتاعك');
  }

  /** Finish-32 edge-cases (huge lists): the admin «الطلبات والحجوزات»
   *  tab renders every row the server returns, and GET /orders +
   *  GET /bookings used to return the WHOLE table unbounded — a
   *  platform with thousands of orders would ship megabytes of JSON
   *  and freeze the panel. Both lists now take ?limit= (default 200,
   *  max 500) and ?offset=; the array shape is unchanged so existing
   *  clients keep working, and the frontend caps what it renders. */
  private listPage(limit?: unknown, offset?: unknown): { take: number; skip: number } {
    const n = typeof limit === 'string' ? parseInt(limit, 10) : Number(limit);
    return {
      take: Number.isFinite(n) ? Math.min(Math.max(n, 1), 500) : 200,
      skip: clampOffset(offset), // R4-D463: ?offset=1e30 ceiling
    };
  }

  async listOrders(user: AuthedUser, page?: { limit?: unknown; offset?: unknown }) {
    const { take, skip } = this.listPage(page?.limit, page?.offset);
    if (user.role === 'admin') {
      const all = await this.orders.find({ relations: { items: true }, order: { createdAt: 'DESC' }, take, skip });
      return this.presentOrders(all);
    }
    // F16: موظف منصة بلا نطاق يحمل orders.view يقرأ طلبات المنصة كلها
    // (انظر unscopedStaffMayReadAll) — وإلا بقي تبويب «الطلبات
    // والحجوزات» فارغًا له بينما عدّاد اللوحة يعرض أرقام المنصة.
    if (await this.unscopedStaffMayReadAll(user, 'orders.view')) {
      const all = await this.orders.find({ relations: { items: true }, order: { createdAt: 'DESC' }, take, skip });
      return this.presentOrders(all);
    }
    // R35 — role-column free: a courier-role user who owns a business
    // sees that business's orders (and a scoped employee sees his
    // scope vendor's). A vendor is also a customer, so his own
    // customer orders ride along with his businesses' orders.
    const ids = await this.readableVendorIds(user, 'orders.view');
    const where: Record<string, unknown>[] = [
      ...ids.map((id) => ({ vendorId: id })),
      { userId: user.id },
    ];
    const rows = await this.orders.find({ where, relations: { items: true }, order: { createdAt: 'DESC' }, take, skip });
    return this.presentOrders(rows);
  }

  /** Fix round 10 (W20-B2) — GET /orders/mine: the caller's OWN
   *  orders as a customer, for EVERY role (a vendor's business
   *  orders are not "mine" — they are his businesses'; listOrders
   *  above is the business view). */
  async listMyOrders(user: AuthedUser, page?: { limit?: unknown; offset?: unknown }) {
    const { take, skip } = this.listPage(page?.limit, page?.offset);
    const rows = await this.orders.find({ where: { userId: user.id }, relations: { items: true }, order: { createdAt: 'DESC' }, take, skip });
    return this.presentOrders(rows);
  }
  /** صورة خاصة مفردة (روشتة/إيصال/إيصال محل): خرجت من القوائم
   *  (DTO نحيف) وتُجلب وحدها عند الفتح — بنفس حارس قراءة الطلب
   *  بالحرف (العميل/صاحب النشاط/المالك/موظف orders.view بنطاقه)،
   *  فلا تتسع الخصوصية ولا تضيق. */
  async getOrderPrivateImage(id: string, user: AuthedUser, kind?: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({
      where: { id },
      select: { id: true, userId: true, vendorId: true, rxImageDataUrl: true, receiptPhotoUrl: true, purchaseReceiptPhotoUrl: true },
    });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    let allowed = user.role === 'admin' || o.userId === user.id;
    if (!allowed && o.vendorId) {
      const v = await this.vendors.findOne({ where: { id: o.vendorId } });
      allowed = !!v && v.ownerId === user.id;
    }
    if (!allowed) allowed = await this.employeeMayReadVendor(user, o.vendorId, 'orders.view');
    if (!allowed) throw new ForbiddenException('الطلب ده مش بتاعك');
    const k = kind === 'receipt' || kind === 'purchase' ? kind : 'rx';
    const image = k === 'receipt' ? (o.receiptPhotoUrl ?? null)
      : k === 'purchase' ? (o.purchaseReceiptPhotoUrl ?? null)
        : (o.rxImageDataUrl ?? null);
    return { orderId: o.id, kind: k, image };
  }

  /** Vendor confirms he RECEIVED the customer's direct transfer.
   *  Fix round 15 (R-30) — this is NOT a free-standing confirmation
   *  anymore: it confirms the PENDING receipt the customer submitted
   *  (POST /orders/:id/receipt). A confirm with no receipt waiting is
   *  rejected with 400 — a vendor could previously confirm any
   *  awaiting order with no evidence at all (the R14 pay test
   *  confirmed two old orders that had no receipt). The canonical
   *  path stays POST /orders/:id/confirm-receipt; this endpoint is
   *  its alias for old callers, with the same receipt requirement.
   *  Idempotency (friend prompt §22 rule 3): the same idempotencyKey can
   *  never confirm twice — a replay returns the same order instead of
   *  creating a second delivery task. A key already used for a DIFFERENT
   *  order is rejected with 409. The idempotency check runs FIRST, so a
   *  replay of an already-confirmed order still returns it as-is. */
  /** R35 (D-RX-1) — pharmacist prices a prescription (Rx) order.
   *  Rx orders are created with empty items + total 0 and wait on the
   *  pharmacist (see createOrder's isRx branch); before this endpoint
   *  nothing ever wrote the price back, so the order could never be
   *  prepaid or delivered and the local price was wiped by the next
   *  sync. Only the order's vendor (or the owner) may price it, only
   *  while it is still an unpriced Rx order (empty items, awaiting
   *  payment confirmation, total 0). The priced total is the online
   *  payable amount (the delivery fee stays cash on delivery, note 31);
   *  the customer then pays through the normal receipt flow and the
   *  order proceeds like any paid order. */
  async priceOrder(orderId: string, user: AuthedUser, body: { price?: unknown; itemsText?: unknown }) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    if (!v || (v.ownerId !== user.id && user.role !== 'admin')) {
      throw new ForbiddenException('تسعير الطلب ده لصاحب النشاط بس');
    }
    // تجميد النشاط: كتابة جانب تاجر — قراءة فقط للتاجر وفريقه وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, user.role === 'admin');
    const rawPrice = typeof body?.price === 'number' ? body.price : Number(body?.price);
    // Task-B piastre: raw-body price bypasses DTO maxDecimalPlaces.
    // Round half-up to the piastre BEFORE storing/notifying, and
    // reject a sub-piastre price (0.001 stored as decimal(10,2)=0.00
    // left a priced-at-zero Rx order nobody could pay).
    const price = Number.isFinite(rawPrice) ? round2(rawPrice) : rawPrice;
    if (!Number.isFinite(price) || price <= 0) {
      throw new BadRequestException('السعر لازم يكون رقم أكبر من صفر');
    }
    if (price > 1000000) {
      throw new BadRequestException('السعر كبير أوي بشكل غير معقول — راجع الرقم');
    }
    const items = await this.orderItems.find({ where: { orderId: o.id } });
    if (items.length) {
      throw new BadRequestException('التسعير بالطريقة دي لطلبات الروشتة من غير أصناف بس');
    }
    if (o.status !== 'awaiting_payment_confirmation' || o.paymentStatus !== 'awaiting_payment_confirmation') {
      throw new BadRequestException(`الطلب حالته «${o.status}» والدفع «${o.paymentStatus}» — التسعير لطلب روشتة لسه ما اتسعّرش ومستني الدفع بس`);
    }
    // R35 (item 1) — re-pricing is allowed while the order still awaits
    // payment (the pharmacist correcting a price before the customer
    // pays); the history row says so. Once paid/confirmed, the status
    // gate above already blocks any change.
    const wasPriced = Number(o.total) > 0;
    const itemsText = typeof body?.itemsText === 'string' ? body.itemsText.trim().slice(0, 1000) : '';
    const notes = itemsText
      ? (o.notes ? `${o.notes} — أدوية: ${itemsText}` : `أدوية: ${itemsText}`)
      : o.notes;
    // Task-B atomicity: conditional claim, never a full-entity save.
    // A save(o) here raced confirmPayment/cancel: the stale entity
    // (awaiting_payment_confirmation) overwrote a just-paid/cancelled
    // order back to awaiting with a new total. Only a still-awaiting
    // order may be (re)priced; the loser gets an Arabic 409.
    const claim = await this.orders.update(
      { id: o.id, status: 'awaiting_payment_confirmation', paymentStatus: 'awaiting_payment_confirmation' },
      { subtotal: price, total: price, ...(itemsText ? { notes } : {}) });
    if (!claim.affected) {
      throw new ConflictException('الطلب اتغيّرت حالته دلوقتي — التسعير لطلب روشتة لسه مستني الدفع بس، راجع حالة الطلب');
    }
    o.subtotal = price;
    o.total = price;
    o.notes = notes;
    await this.orders.manager.save(OrderStatusHistory, {
      orderId: o.id, status: o.status, changedBy: user.id,
      note: `${wasPriced ? 'Pharmacist re-priced the prescription' : 'Pharmacist priced the prescription'} — ${price} EGP`,
    });
    await this.notify(o.userId, 'payment', 'تم تحديد سعر الروشتة', `حدّد نشاط «${v.nameAr}» سعر روشتتك ${o.orderNumber} — ${price} جنيه — ادفع مقدّم عشان التوصيل يتم`, { orderId: o.id, merchantName: v.nameAr, vendorId: v.id });
    // R4-D412: صاحب النشاط لو موظفه سعّر، وموظف orders.view.
    await this.notifyOwnerAndTeam(v, 'orders.view', 'payment', 'تم تحديد سعر روشتة',
      `اتحدّد سعر الروشتة ${o.orderNumber} في نشاط «${v.nameAr}» — ${price} جنيه`,
      { orderId: o.id, customerId: o.userId }, user.id);
    const fresh = await this.orders.findOne({ where: { id: o.id } });
    return this.presentOrder(fresh ?? o);
  }

  /** R35 (D-RX-1) — the customer chooses the direct-payment method for
   *  his prescription order. Rx orders are created with NO paymentMethod
   *  (the pharmacist prices first; the method is the customer's choice
   *  at pay time), and the receipt flow refuses an order with no method
   *  — so without this step a priced Rx could never be prepaid. Only
   *  the ordering customer (or the owner) may set it, only once, only
   *  while the order still awaits payment, and only to a direct method
   *  the vendor actually offers (COD / cash-on-site are refused: Rx is
   *  prepaid-only). The chosen method's vendor payment detail is
   *  snapshotted, so the pay screen can show exactly where to transfer. */
  async setOrderPaymentMethod(orderId: string, user: AuthedUser, paymentMethod: unknown) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    if (o.userId !== user.id && user.role !== 'admin') {
      throw new ForbiddenException('اختيار طريقة الدفع للعميل صاحب الطلب بس');
    }
    if (o.paymentMethod) {
      throw new BadRequestException('طريقة دفع الطلب ده اتحددت أصلًا');
    }
    if (o.status !== 'awaiting_payment_confirmation' || o.paymentStatus !== 'awaiting_payment_confirmation') {
      throw new BadRequestException(`الطلب حالته «${o.status}» والدفع «${o.paymentStatus}» — طريقة الدفع تتختار وهو مستني الدفع بس`);
    }
    const items = await this.orderItems.find({ where: { orderId: o.id } });
    if (items.length) {
      throw new BadRequestException('طريقة الدفع بالشكل ده لطلبات الروشتة من غير أصناف بس');
    }
    if (typeof paymentMethod !== 'string' || !paymentMethod) {
      throw new BadRequestException('اختر طريقة الدفع');
    }
    await assertCreationMethod(this.config, paymentMethod as PaymentMethod);
    await assertPaymentMethodOptionEnabled(this.config, paymentMethod as string);
    if (!DIRECT_PAYMENT_METHODS.includes(paymentMethod as PaymentMethod)) {
      throw new BadRequestException('طلبات الروشتة دفع مقدّم بس — اختر طريقة دفع مباشرة');
    }
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const detail = paymentDetailForMethod(paymentMethod as PaymentMethod, v.paymentDetails, v.enabledPaymentMethods);
    if (!detail) {
      throw new BadRequestException('النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية');
    }
    // Task-B atomicity: conditional claim (method still unset +
    // still awaiting), never a full-entity save that could resurrect
    // a concurrently cancelled/paid order or overwrite a method a
    // racing request just chose.
    // Design216 ease (c): vendor policy snapshot for the Rx order
    // too (split = deposit now). Pharmacy prepaid-only above wins
    // over a cash_full policy — Rx never goes cash.
    const _rxPlan = v.paymentMode && v.paymentMode !== 'cash_full'
      ? resolveOrderPaymentPlan(v, paymentMethod as PaymentMethod, Number(o.total))
      : null;
    const claim = await this.orders.update(
      { id: o.id, status: 'awaiting_payment_confirmation', paymentStatus: 'awaiting_payment_confirmation', paymentMethod: IsNull() },
      { paymentMethod: paymentMethod as PaymentMethod, vendorPaymentDetail: detail,
        ...(_rxPlan ? {
          paymentModeSnapshot: _rxPlan.mode, amountDueNow: _rxPlan.dueNow,
          balanceDue: _rxPlan.balance, balanceMethod: _rxPlan.balanceMethod,
        } : {}) });
    if (!claim.affected) {
      throw new ConflictException('طريقة دفع الطلب ده اتحددت أو حالته اتغيّرت دلوقتي — راجع حالة الطلب');
    }
    o.paymentMethod = paymentMethod as PaymentMethod;
    o.vendorPaymentDetail = detail;
    const fresh = await this.orders.findOne({ where: { id: o.id } });
    return this.presentOrder(fresh ?? o);
  }

  async confirmPayment(orderId: string, user: AuthedUser, idempotencyKey?: string) {
    // R3 F1a — serialised per order (see receipt-atomicity.ts).
    return runReceiptSerialized([`order:${orderId}`],
      (contended) => this.confirmPaymentLocked(contended, orderId, user, idempotencyKey));
  }
  private async confirmPaymentLocked(contended: boolean, orderId: string, user: AuthedUser, idempotencyKey?: string) {
    if (idempotencyKey) {
      const prior = await this.idem.findOne({ where: { kind: 'payment_confirmation', idempotencyKey } });
      if (prior) {
        if (prior.orderId !== orderId) throw new ConflictException('مفتاح عدم التكرار ده اتستخدم قبل كده لطلب تاني — ابدأ عملية جديدة.');
        return this.getOrder(orderId, user); // replay: same result, no side effects
      }
    }
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    const actorKind = await this.receiptActorKind(v, user, 'orders.confirm_payment');
    if (!v || !actorKind) {
      throw new ForbiddenException('صاحب النشاط بس هو اللي يقدر يأكد استلام الدفع.');
    }
    // Finance audit #8: nobody confirms their OWN receipt (a team
    // member ordering from his vendor and confirming his fake
    // receipt). Platform admin deciding is the dispute path, exempt.
    if (actorKind !== 'admin' && o.userId === user.id) {
      throw new ForbiddenException('مينفعش تأكد إيصال دفعك انت — لازم صاحب النشاط أو موظف تاني يراجعه');
    }
    // تجميد النشاط: تأكيد/رفض دفع جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, actorKind === 'admin');
    if (actorKind !== 'admin') await this.people.assertVendorActivated(v.id);
    // إصلاح فلوس (3): إيصال معلّق على طلب ملغي يتأكد هنا لتسوية
    // الاسترداد، لا لإحياء الطلب.
    if (o.status === 'cancelled' && o.receiptStatus === 'pending') {
      await this.settleCancelledOrderReceipt(o, user);
      const freshCancelled = await this.orders.findOne({ where: { id: o.id } });
      return this.presentOrderLoaded(freshCancelled ?? o);
    }
    const balanceStage = this.orderBalanceReceiptStage(o);
    if (o.status !== 'awaiting_payment_confirmation' && !balanceStage) {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
      throw new BadRequestException('الطلب ده مش بانتظار تأكيد الدفع دلوقتي — راجع حالة الطلب.');
    }
    // Fix round 15 (R-30) — no receipt, no confirm: the vendor may
    // only confirm a payment the customer actually evidenced with a
    // submitted receipt (number + method + amount).
    if (o.receiptStatus !== 'pending') {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
      throw new BadRequestException('مفيش إيصال معلّق للطلب ده — العميل لازم يبعت إيصال الدفع الأول.');
    }
    const priorStatus = o.status;
    o.status = balanceStage ? o.status : 'confirmed';
    o.paymentStatus = this.stageOrderReceiptConfirm(o);
    // Fix round 8 (D3/N8) — stamp the payment date for /payments/mine.
    if (!o.paidAt) o.paidAt = new Date();
    // Fix round 14 — a direct confirm also confirms a pending receipt
    // (the vendor confirming payment confirms whatever receipt is
    // waiting); the receipt path is canonical, this endpoint is its
    // alias with the same receipt requirement (fix round 15, R-30).
    // R3 F1a — conditional claim: only the request that flips
    // awaiting+pending → confirmed runs the side effects below.
    // Prio-money: claim + receipt confirm + idempotency + history +
    // audit commit or roll back together; delivery/notify after.
    const actorName = await this.auditActorName(user.id);
    let idemReplay = false;
    await this.moneyTx(async (em) => {
      const orders = this.moneyRepo(em, Order, this.orders);
      const claim = await orders.update(
        { id: o.id, status: priorStatus, receiptStatus: 'pending' },
        { status: o.status, paymentStatus: o.paymentStatus, paidAt: o.paidAt ?? undefined,
          ...(o.balancePaidMethod ? { balancePaidMethod: o.balancePaidMethod } : {}),
          ...(o.balancePaidAt ? { balancePaidAt: o.balancePaidAt } : {}) });
      if (!claim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
      await this.markOrderReceiptConfirmed(o, user, em);
      await orders.save(o);
      if (idempotencyKey) {
        const idem = this.moneyRepo(em, PaymentConfirmation, this.idem);
        // Savepoint: a 23505 inside the transaction would abort it
        // (25P02 on every later write); rolling back to the
        // savepoint keeps the claim committable, as before.
        if (em) await em.query('SAVEPOINT confirm_payment_idem');
        try {
          await idem.save(idem.create({
            kind: 'payment_confirmation', orderId: o.id, idempotencyKey,
            actorId: user.id, amount: Number(o.receiptAmount ?? o.total),
          }));
          if (em) await em.query('RELEASE SAVEPOINT confirm_payment_idem');
        } catch (e) {
          if (em) {
            await em.query('ROLLBACK TO SAVEPOINT confirm_payment_idem').catch(() => undefined);
            await em.query('RELEASE SAVEPOINT confirm_payment_idem').catch(() => undefined);
          }
          // Race: another request already recorded this key — replay.
          if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
            idemReplay = true;
            return;
          }
          throw e;
        }
      }
      const history = { orderId: o.id, status: 'confirmed', changedBy: user.id, note: 'Vendor confirmed payment receipt' };
      if (em) await em.save(OrderStatusHistory, history);
      else await this.orders.manager.save(OrderStatusHistory, history);
      const audit = this.moneyRepo(em, AuditLog, this.audit);
      await audit.save(audit.create({
        actorId: user.id, actorName,
        action: 'order.payment_confirmed', resourceType: 'order',
        resourceId: o.id, resourceName: o.orderNumber,
        details: { orderNumber: o.orderNumber, amount: Number(o.receiptAmount ?? o.total), stage: balanceStage ? 'balance' : 'initial', paymentStatus: o.paymentStatus, viaTeamMember: actorKind === 'team' },
      }));
    });
    if (idemReplay) return this.getOrder(orderId, user);
    // Paid order goes straight to the vendor + courier pool — NO admin review.
    // Fix round 14: a NEAR multi-merchant group joins ONE job (one
    // courier, one cash fee) instead of spawning a job per merchant.
    await this.createDeliveryForOrder(o, v);
    // R60 (D2) — product orders: the customer hears the vendor got
    // the money AND the order is being prepared. The order itself
    // stays 'confirmed' (D1) — preparation is still a separate vendor
    // step; only the wording carries «وجاري تجهيز طلبك».
    await this.notify(o.userId, 'payment', 'تم تأكيد الدفع', `${(await this.vendorTitleOf(v)) ?? 'صاحب النشاط'} «${v.nameAr}» استلم مبلغ الطلب ${o.orderNumber} وجاري تجهيز طلبك`, { orderId: o.id, merchantName: v.nameAr, merchantTitle: await this.vendorTitleOf(v), vendorId: v.id });
    // F32 (notifs-matrix): a payment confirmation is a money event —
    // the owner saw the receipt submission, but never the confirmation
    // itself. Same named notice to every active admin (skip the vendor
    // owner when he is also an admin).
    await this.notifyAdmins('payment', 'تم تأكيد دفع طلب', `تم تأكيد دفع الطلب ${o.orderNumber} — العميل: «${(await this.customerNameOf(o.userId)) ?? ''}» — النشاط: «${v.nameAr}» — ${Number(o.total)} جنيه`, { orderId: o.id, customerId: o.userId, customerName: await this.customerNameOf(o.userId), merchantName: v.nameAr, vendorId: v.id, amount: Number(o.total) }, [v.ownerId]);
    await this.notifyReceiptDecisionDual(v, user, actorKind, 'تم تأكيد إيصال دفع',
      `أكّد إيصال دفع الطلب ${o.orderNumber} بقيمة ${Number(o.total)} جنيه`, { orderId: o.id, amount: Number(o.total) });
    const fresh = await this.orders.findOne({ where: { id: o.id } });
    return this.presentOrderLoaded(fresh ?? o);
  }

  async setOrderStatus(orderId: string, user: AuthedUser, status: string, opts: { force?: boolean; prepMinutes?: unknown; reason?: string } = {}) {
    // R3 F1a (D128) — cancel-vs-confirm serialised per order.
    return runReceiptSerialized([`order:${orderId}`],
      (contended) => this.setOrderStatusLocked(contended, orderId, user, status, opts));
  }
  private async setOrderStatusLocked(contended: boolean, orderId: string, user: AuthedUser, status: string, opts: { force?: boolean; prepMinutes?: unknown; reason?: string } = {}) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    // فكرة 1: موظف بصلاحية orders.update_status يحدّث حالة طلبات
    // نشاطه؛ الإلغاء عبر PATCH (بيحرّك استرداد) يحتاج orders.cancel
    // كمان — الصلاحية الصريحة لكل فعل.
    const statusActorKind = await this.receiptActorKind(v, user, 'orders.update_status');
    if (!v || !statusActorKind) {
      throw new ForbiddenException('تعديل الطلب ده لصاحب النشاط بس');
    }
    if (statusActorKind === 'team' && status === 'cancelled'
      && !(await this.teamMemberHasPerm(user.id, v.id, 'orders.cancel'))) {
      throw new ForbiddenException('تعديل الطلب ده لصاحب النشاط بس');
    }
    // تعارض مصالح: موظف ما يلغيش طلبه المدفوع هو من مسار الموظفين
    // (استرداد معتمد تلقائيًا لنفسه) — إلغاء العميل العادي بس،
    // والاسترداد يعدّي بمراجعة صاحب النشاط/المالك.
    if (statusActorKind === 'team' && status === 'cancelled' && o.userId === user.id) {
      throw new ForbiddenException('ماينفعش تلغي طلبك أنت بصلاحية موظف — الغيه كعميل والاسترداد يتراجع من صاحب النشاط');
    }
    // تجميد النشاط (أحمد 2026-12-11): قراءة فقط — التاجر وفريقه
    // ما يغيّروش حالة طلبات وقت التجميد؛ المالك مستثنى.
    if (statusActorKind !== 'admin' && isActivityFrozen(v)) {
      throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
    }
    if (!status || typeof status !== 'string') {
      throw new BadRequestException('الحالة إجبارية');
    }
    // R35 fix (S9-D3, P0) — the R15 PATCH bypass fix was incomplete:
    // it gated ONLY 'confirmed', so a vendor could PATCH 'delivered'
    // (or any arbitrary string — no whitelist at all) on an unpaid
    // awaiting_payment_confirmation order and the 'delivered' branch
    // below completed the delivery + freed the courier while the
    // money was never confirmed. Two gates now, in this order:
    // (1) WHITELIST — only real OrderStatus values are accepted.
    // (2) RECEIPT GATE on EVERY transition that moves an order
    // forward (confirmed / preparing / with_courier / on_way /
    // delivered): a direct-payment order whose paymentStatus is still
    // awaiting_payment_confirmation / receipt_submitted cannot move
    // forward without a vendor-confirmed receipt. COD orders
    // (paymentStatus 'pending_cod') have no receipt step, so they
    // stay legal here, as do already-paid orders. The OWNER may
    // still force it with an explicit {force: true} — audit-logged
    // — because the owner can delete or modify anything from his
    // panel; a vendor's force flag is ignored (the DB role is
    // checked, not the JWT claim).
    if (!(ORDER_STATUSES as readonly string[]).includes(status)) {
      throw new BadRequestException(`حالة طلب غير معروفة: ${status}`);
    }
    if (['confirmed', 'preparing', 'with_courier', 'on_way', 'delivered'].includes(status)
      && ['awaiting_payment_confirmation', 'receipt_submitted'].includes(o.paymentStatus)) {
      const dbUser = await this.users.findOne({ where: { id: user.id } });
      if (!opts.force || !dbUser || dbUser.role !== 'admin') {
        throw new BadRequestException(
          'لا يمكن تأكيد الطلب قبل تأكيد استلام الدفع — أرسل الإيصال أولًا',
        );
      }
      await this.audit.save(this.audit.create({
        actorId: user.id, action: status === 'confirmed' ? 'order.confirmed_forced' : 'order.status_forced', resourceType: 'order',
        resourceId: o.id, details: { orderNumber: o.orderNumber, paymentStatus: o.paymentStatus, forcedStatus: status },
      }));
    }
    const statusBefore = o.status;
    // R3-D128 — a cancelled order is terminal: a racing PATCH
    // 'confirmed' must never resurrect it (it did, silently, when
    // the cancel landed first). PATCH cancelled→cancelled stays the
    // documented idempotent 200 sequentially; a contended duplicate
    // transition (confirm/cancel burst) is a clear Arabic 409.
    if (statusBefore === 'cancelled' && status !== 'cancelled') {
      throw new ConflictException(RECEIPT_CONFLICT_AR.orderCancelled);
    }
    // Audit finance-deep (H1) — 'delivered' is terminal too, exactly
    // like doCancelOrder already treats it: PATCH delivered→cancelled
    // (or →new/preparing/…) erased a collected sale from every report
    // (COD cash + commission vanished) with NO refund request, because
    // patchCancel below excludes delivered. The vendor/team may never
    // move a delivered order; the platform owner may still correct a
    // mistaken delivery mark with an explicit {force: true} (audited,
    // same contract as the receipt-gate force above).
    if (statusBefore === 'delivered' && status !== 'delivered') {
      const dbUser = statusActorKind === 'admin'
        ? await this.users.findOne({ where: { id: user.id } }) : null;
      if (!opts.force || !dbUser || dbUser.role !== 'admin') {
        throw new BadRequestException('الطلب اتسلّم خلاص — حالته نهائية وماينفعش تتغيّر أو تتلغي بعد التسليم');
      }
      await this.audit.save(this.audit.create({
        actorId: user.id, action: 'order.delivered_status_forced', resourceType: 'order',
        resourceId: o.id, details: { orderNumber: o.orderNumber, forcedStatus: status },
      }));
    }
    if (contended && status === statusBefore && (status === 'confirmed' || status === 'cancelled')) {
      throw new ConflictException(status === 'cancelled'
        ? RECEIPT_CONFLICT_AR.orderAlreadyCancelled
        : RECEIPT_CONFLICT_AR.orderAlreadyConfirmed);
    }
    // تدقيق التسلسل (2026-12-14): خريطة انتقال صريحة زي المعاينة/
    // طلبات الخدمة/مراحل المندوب — لا رجوع للخلف، لا awaiting→new
    // هروبًا من بوابة الدفع، لا new→delivered بلا تأكيد (كان يسلّم
    // COD بلا مهمة توصيل ولا أجرة). المالك يقدر يجبر بforce صريح
    // مدقَّق (نفس عقد بوابة الإيصال/التسليم النهائي فوق).
    let sequenceForced = false;
    if (!orderTransitionAllowed(statusBefore, status)) {
      const dbUser = statusActorKind === 'admin'
        ? await this.users.findOne({ where: { id: user.id } }) : null;
      if (!opts.force || !dbUser || dbUser.role !== 'admin') {
        throw new BadRequestException(
          `ماينفعش تنقل طلب حالته «${statusBefore}» لحالة «${status}» — حالات الطلب بالترتيب: تأكيد ثم تجهيز ثم مع مسؤول التوصيل ثم تسليم`);
      }
      sequenceForced = true;
      await this.audit.save(this.audit.create({
        actorId: user.id, action: 'order.sequence_forced', resourceType: 'order',
        resourceId: o.id, details: { orderNumber: o.orderNumber, from: statusBefore, forcedStatus: status },
      }));
    }
    // «مع مسؤول التوصيل»/«في الطريق» لازم مندوب قبل المهمة فعلًا
    // (الواجهة QA-fix C06 كانت الحارس الوحيد؛ الخادم كان يقبل طلب
    // استلام أو مهمة في المجمّع). إجبار المالك المدقَّق فوق يستثنى.
    if (!sequenceForced && (status === 'with_courier' || status === 'on_way')
      && status !== statusBefore) {
      const dj = await this.findDeliveryForOrder(o);
      if (!courierStageAllowsOrderStatus(dj, status)) {
        throw new BadRequestException(status === 'with_courier'
          ? 'ماينفعش نقل الطلب إلى «مع مسؤول التوصيل» قبل قبول مسؤول توصيل فعلي للمهمة'
          : 'ماينفعش نقل الطلب إلى «في الطريق» قبل ما مسؤول التوصيل يستلمه فعلًا');
      }
    }
    // التوفير الجزئي §7 — مينفعش يجهز من غير ما يبلّغ العميل الأول:
    // طلب فيه عرض جزئي معلّق لا يتحول لـ preparing حتى يقرر العميل
    // (قبول أو رفض)؛ وإلا جهّز التاجر أصنافًا العميل لسه مقررش فيها.
    if (status === 'preparing') {
      const pendingOffer = await this.partialOffers.findOne({ where: { orderId: o.id, status: 'pending' } });
      if (pendingOffer) {
        throw new BadRequestException('في عرض أصناف غير متوفرة معلّق على الطلب — بلّغ العميل الأول واستنى قراره قبل التجهيز');
      }
    }
    // Refund loop §1 — إلغاء التاجر/المالك عبر PATCH بعد بدء التجهيز
    // ممنوع كما في doCancelOrder (الطلب اتجهز فعلًا).
    if (status === 'cancelled' && ['preparing', 'with_courier', 'on_way'].includes(statusBefore)) {
      throw new BadRequestException('لا يمكن إلغاء الطلب بعد بدء التجهيز — الطلب قيد التجهيز أو التوصيل');
    }
    // Finance audit #16: delivered is terminal — PATCH must not flip
    // it to cancelled (sale erased + stock restored after receipt).
    if (status === 'cancelled' && statusBefore === 'delivered') {
      throw new BadRequestException('الطلب اتسلّم خلاص — مينفعش يتلغي، الاسترداد من مسار الاستردادات');
    }
    // جولة إصلاح تدقيق الأدوار — فجوة إلغاء PATCH: إلغاء طلب مدفوع عبر
    // PATCH كان لا يُنشئ طلب استرداد إطلاقًا (خلاف doCancelOrder الذي
    // يُنشئه دائمًا) فكان المال يختفي بصمت. نحسب الاسترداد هنا قبل قلب
    // الحالة — المحرك يحتاج الحالة قبل الإلغاء + إشارة الإرسال — تمامًا
    // كما يفعل doCancelOrder، ونُنشئ الطلب بعد الحفظ.
    const patchCancel = status === 'cancelled' && !['delivered', 'cancelled'].includes(statusBefore);
    // Refund loop §1 — سبب إجباري لإلغاء طلب مدفوع عبر PATCH أيضًا.
    if (patchCancel && (o.paymentStatus === 'paid' || o.paymentStatus === 'partially_paid' || o.receiptStatus === 'pending') && !(opts.reason ?? '').trim()) {
      throw new BadRequestException('السبب إجباري عند إلغاء طلب مدفوع — اكتب ليه الطلب اتلغى');
    }
    const patchCancelDispatched = patchCancel ? await this.orderWasDispatched(o) : false;
    const patchCancelComp = patchCancel ? await this.orderRefundComputation(o, {
      paid: o.paymentStatus === 'paid' || o.paymentStatus === 'partially_paid',
      orderStatus: statusBefore,
      dispatched: patchCancelDispatched,
    }) : null;
    o.status = status as Order['status'];
    // R3 F1a — conditional claim on the pre-state.
    const statusClaim = await this.orders.update(
      { id: o.id, status: statusBefore }, { status: status as Order['status'] });
    if (!statusClaim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
    // Fix round 21 (Z3): a vendor/owner PATCH that sets the order to
    // 'cancelled' is also a cancellation — the reserved stock comes
    // back. Only from a live status: a delivered order never returns
    // stock (goods received), and an already-cancelled order never
    // restores twice (guarded by stockRestored as well).
    if (status === 'cancelled' && !['delivered', 'cancelled'].includes(statusBefore)) {
      await this.restoreOrderStock(o);
      // جولة إصلاح تدقيق الأدوار — متابعة فجوة إلغاء PATCH: الإلغاء
      // عبر PATCH كان يترك مهمة التوصيل معلّقة (الكوريير يبقى
      // «مشغول» للأبد) خلاف doCancelOrder الذي يفصلها. نفصلها هنا
      // بنفس المنطق تمامًا: مهمة وحيدة → تُلغى ويُحرَّر الكوريير؛
      // عضو مجموعة → يُفصَل وتتحرك الرسوم للعضو التالي. ونفس نقل
      // رسوم المجموعة إذا أُلغي المرسي قبل وجود مهمة.
      const d = await this.findDeliveryForOrder(o);
      if (d && ['pending', 'accepted', 'picked_up', 'on_way'].includes(d.status)) {
        await this.detachFromGroupDelivery(d, o.id);
      }
      if (Number(o.deliveryFee ?? 0) > 0 && o.deliveryGroupId) {
        const siblings = (await this.orders.find({
          where: { deliveryGroupId: o.deliveryGroupId, userId: o.userId },
        })).filter((s) => s.id !== o.id && s.status !== 'cancelled')
          .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
        if (siblings.length && !siblings.some((s) => Number(s.deliveryFee ?? 0) > 0)) {
          const next = siblings[0];
          next.deliveryFee = Number(o.deliveryFee);
          next.cashOnDeliveryFee = Number(o.cashOnDeliveryFee ?? o.deliveryFee);
          await this.orders.save(next);
        }
      }
    }
    // جولة إصلاح تدقيق الأدوار (PATCH-cancel): أنشئ طلب الاسترداد —
    // مدفوع → طلب معلّق بقيمة المبلغ المدفوع؛ غير مدفوع → النتيجة
    // المرئية الصفرية المرفوضة (قاعدة 'not_paid') كما في doCancelOrder.
    // createRefundRequest يمنع الازدواج (طلب حي أو مرفوض لنفس الطلب
    // يُعاد كما هو)، فإلغاء PATCH بعد إلغاء عادي لا يصنع صفًا ثانيًا.
    // طلب مُسلَّم يُلغى عبر PATCH لا يُنشئ استردادًا (البضاعة استُلمت)
    // — نفس حارس استرجاع المخزون أعلاه.
    // «اطلب أي حاجة»: الطلب المفتوح بلا تاجر وبلا مبلغ أونلاين — مفيش
    // طلب استرداد أصلًا (الكاش لسه مدفعش).
    let patchCancelRefund: RefundRequest | null = null;
    if (patchCancel && patchCancelComp && !o.isOpenRequest) {
      // Refund loop — إلغاء PATCH من التاجر/المالك يعتمد الاسترداد
      // فورًا وينزّل المبلغ محفظة العميل (autoApprove)، كما في
      // doCancelOrder؛ لا مراجعة مالك على إلغاء التاجر نفسه.
      // الحارس يستبعد الطلب المفتوح (بلا تاجر)؛ وهنا له تاجر لزامًا.
      try {
        patchCancelRefund = await this.createCancelRefund({
          userId: o.userId, vendorId: o.vendorId!, kind: 'order', orderId: o.id,
          comp: patchCancelComp, actorId: user.id,
          // موظف يلغي طلبه هو عبر PATCH: لا اعتماد فوري (تعارض مصالح).
          autoApprove: !(statusActorKind === 'team' && o.userId === user.id),
          reason: opts.reason,
        });
      } catch (e) {
        // Finance audit #17: refund creation failed after the cancel
        // claim — revert the claim so the paid order is not left
        // cancelled with no refund; owner can retry.
        await this.orders.update(
          { id: o.id, status: 'cancelled' }, { status: statusBefore as Order['status'] })
          .catch(() => undefined);
        throw e;
      }
      // طلب غير مدفوع كان عليه رصيد محفظة مخصوم: أعد الرصيد كما يفعل
      // doCancelOrder — الطلب لن يُدفع أبدًا.
      if (o.paymentStatus !== 'paid' && o.paymentStatus !== 'partially_paid' && Number(o.walletCreditApplied) > 0) {
        await this.reverseWalletSpend(o);
      }
      // التوفير الجزئي — إلغاء الطلب يُبطل أي عرض جزئي معلّق عليه.
      await this.voidPendingPartialOffer(o.id);
    }
    await this.orders.manager.save(OrderStatusHistory, { orderId: o.id, status, changedBy: user.id });
    // D5: the vendor marking the order delivered also completes the
    // delivery task and frees the courier — this path used to leave the
    // courier 'busy' forever (only the courier's own status endpoint
    // cleared the flag). Fix round 14: a group job delivers ALL its
    // orders together (one courier, one trip).
    if (status === 'delivered') {
      const d = await this.findDeliveryForOrder(o);
      if (d && d.status !== 'delivered' && d.status !== 'cancelled') {
        d.status = 'delivered';
        d.deliveredAt = new Date();
        await this.deliveries.save(d);
      }
      if (d) {
        const ids = d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId];
        const groupOrders = await this.orders.find({ where: ids.map((id) => ({ id })) });
        for (const go of groupOrders) {
          // عضو ملغي/مستني دفع ما يرجعش «تم التسليم» بتسليم المجموعة.
          if (groupOrderDeliveredEligible(go.status)) {
            go.status = 'delivered';
            await this.orders.save(go);
          }
        }
      }
      if (d?.courierId) await this.freeCourierIfIdle(d.courierId);
      // FINISH-LINE (notifications-audit): the delivery is complete —
      // tell the customer(s), the vendor(s) and the owner. A group job
      // delivers every member order, so every member is notified.
      const deliveredIds = d ? (d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId]) : [o.id];
      const deliveredOrders = deliveredIds.length > 1
        ? (await this.orders.find({ where: deliveredIds.map((id) => ({ id })) }))
          .filter((x) => x.status === 'delivered')
        : [o];
      for (const dOrder of deliveredOrders) await this.notifyOrderDelivered(dOrder, user);
      // R4-D413: شركة المندوب تعرف اكتمال التسليم (مرة للمهمة).
      if (d?.courierId) {
        await this.notifyCourierCompany(d.courierId, 'اكتمل تسليم طلب',
          `اكتمل تسليم الطلب ${o.orderNumber} من «${v.nameAr}»`,
          { deliveryId: d.id, orderId: o.id, vendorId: v.id, merchantName: v.nameAr },
          [v.ownerId, o.userId, user.id]);
      }
    }
    // COD orders have no payment-confirmation step, so no delivery exists
    // yet: the vendor accepting the order (confirmed/preparing) is what
    // puts it into the courier pool — exactly once, never duplicated.
    // Fix round 14: a NEAR group joins the one shared job.
    if ((status === 'confirmed' || status === 'preparing') && o.paymentStatus === 'pending_cod') {
      const existing = await this.findDeliveryForOrder(o);
      if (!existing) await this.createDeliveryForOrder(o, v);
    }
    // بطاقة مهمة المندوب (أحمد 2026-12-08): تجاوز وقت التجهيز لهذا
    // الطلب عند التأكيد/التجهيز — يُعيد حساب جاهزية المهمة. يسري فقط
    // والمهمة لسه pending (لم يقبلها مندوب بعد)؛ بعد القبول لا يتغير
    // وقت الجاهزية الذي قبله المندوب على أساسه. قيمة غير صالحة = 400.
    if ((status === 'confirmed' || status === 'preparing') && opts.prepMinutes !== undefined && opts.prepMinutes !== null) {
      const pm = clampPrepMinutes(opts.prepMinutes);
      if (pm == null) throw new BadRequestException('وقت التحضير لازم يكون عددًا صحيحًا بين 0 و480 دقيقة');
      const dj = await this.findDeliveryForOrder(o);
      if (dj && dj.status === 'pending') {
        dj.prepMinutes = pm;
        dj.readyAt = new Date(Date.now() + pm * 60000);
        await this.deliveries.save(dj);
      }
    }
    // جولة إصلاح تدقيق الأدوار (F24): تأكيد الطلب عبر PATCH (قبول
    // COD من التاجر، أو إجبار المالك) كان صامتًا تمامًا للعميل —
    // مسارا confirmPayment/confirmReceipt يُشعرانه أصلًا، وهذا المسار
    // لا يمر بهما فلا ازدواج. والإلغاء عبر PATCH كذلك يُشعِر العميل.
    if (status === 'confirmed' && statusBefore !== 'confirmed') {
      await this.notify(o.userId, 'order', 'تم تأكيد طلبك', `${(await this.vendorTitleOf(v)) ?? 'صاحب النشاط'} «${v.nameAr}» أكّد طلبك ${o.orderNumber} — جارٍ تجهيزه`, { orderId: o.id, merchantName: v.nameAr, merchantTitle: await this.vendorTitleOf(v), vendorId: v.id });
      // R4-D412: تأكيد بغير إيصال — الصاحب لو موظفه أكّد، وموظف orders.view.
      await this.notifyOwnerAndTeam(v, 'orders.view', 'order', 'تم تأكيد طلب',
        `تم تأكيد الطلب ${o.orderNumber} في نشاط «${v.nameAr}»`,
        { orderId: o.id, customerId: o.userId, customerName: await this.customerNameOf(o.userId) }, user.id);
    }
    // R4-D403 — بدء التجهيز كان صامتًا تمامًا: العميل يعرف إن طلبه
    // دخل التجهيز، وصاحب النشاط يعرف لو موظفه هو اللي حرّك الحالة
    // (بلا نسخة مرآة للفاعل لو هو الصاحب نفسه).
    if (status === 'preparing' && statusBefore !== 'preparing') {
      await this.notify(o.userId, 'order', 'جارٍ تجهيز طلبك', `${(await this.vendorTitleOf(v)) ?? 'صاحب النشاط'} «${v.nameAr}» بدأ تجهيز طلبك ${o.orderNumber}`, { orderId: o.id, merchantName: v.nameAr, merchantTitle: await this.vendorTitleOf(v), vendorId: v.id, actorId: user.id });
      if (v.ownerId !== user.id) {
        await this.notify(v.ownerId, 'order', 'بدأ تجهيز طلب', `بدأ تجهيز الطلب ${o.orderNumber} في نشاط «${v.nameAr}»`, { orderId: o.id, customerId: o.userId, customerName: await this.customerNameOf(o.userId), merchantName: v.nameAr, vendorId: v.id, actorId: user.id });
      }
      // R4-D412: موظف orders.view (الشامل ضمنهم) يعرف بدء التجهيز.
      await this.notifyVendorTeamWithPerm(v, 'orders.view', 'order', 'بدأ تجهيز طلب',
        `بدأ تجهيز الطلب ${o.orderNumber} في نشاط «${v.nameAr}»`,
        { orderId: o.id, customerId: o.userId, realActorId: user.id }, user.id);
    }
    // R4-D411: with_courier/on_way/new عبر PATCH كانت صامتة تمامًا
    // (نفس نمط D403) — العميل والصاحب (لو مش الفاعل) وموظف orders.view.
    if (['with_courier', 'on_way', 'new'].includes(status) && statusBefore !== status) {
      const _stCust = status === 'with_courier' ? 'طلبك مع مسؤول التوصيل'
        : status === 'on_way' ? 'طلبك في الطريق إليك' : 'رجع طلبك لقائمة الانتظار';
      const _stOwn = status === 'with_courier' ? 'الطلب مع مسؤول التوصيل'
        : status === 'on_way' ? 'الطلب في الطريق إلى العميل' : 'رجع طلب لقائمة الانتظار';
      const _stBody = status === 'with_courier'
        ? `الطلب ${o.orderNumber} من «${v.nameAr}» بقى مع مسؤول التوصيل`
        : status === 'on_way'
        ? `الطلب ${o.orderNumber} من «${v.nameAr}» في الطريق إلى العميل`
        : `الطلب ${o.orderNumber} في «${v.nameAr}» رجع لحالة الانتظار (جديد)`;
      await this.notify(o.userId, 'order', _stCust, _stBody,
        { orderId: o.id, merchantName: v.nameAr, vendorId: v.id, actorId: user.id });
      await this.notifyOwnerAndTeam(v, 'orders.view', 'order', _stOwn, _stBody,
        { orderId: o.id, customerId: o.userId, customerName: await this.customerNameOf(o.userId) }, user.id);
    }
    if (status === 'cancelled' && statusBefore !== 'cancelled') {
      await this.notify(o.userId, 'order', 'تم إلغاء الطلب', `أُلغي طلبك ${o.orderNumber}${patchCancelRefund ? ` — طلب الاسترداد ${patchCancelRefund.requestNumber} بقيمة ${Number(patchCancelRefund.amount)} جنيه` : ''}`, { orderId: o.id, merchantName: v.nameAr, vendorId: v.id });
      // قاعدة الإشعارات (2026-12-08): الإلغاء عبر PATCH يُشعِر
      // التاجر دائمًا — حتى لو هو نفسه من ألغى — فصف الجرس هو السجل
      // الدائم للإلغاء في نشاطه.
      const _pcCustomer = await this.customerNameOf(o.userId);
      const _pcData = { orderId: o.id, customerId: o.userId, customerName: _pcCustomer, merchantName: v.nameAr, vendorId: v.id };
      await this.notify(v.ownerId, 'order', 'تم إلغاء طلب', `أُلغي الطلب ${o.orderNumber}${patchCancelRefund ? ` — طلب الاسترداد ${patchCancelRefund.requestNumber} بقيمة ${Number(patchCancelRefund.amount)} جنيه` : ''}`, _pcData);
      await this.notifyAdmins('order', 'تم إلغاء طلب', `أُلغي الطلب ${o.orderNumber} — العميل: «${_pcCustomer ?? ''}» — النشاط: «${v.nameAr}»`, _pcData, [
        v.ownerId,
        ...(user.role === 'admin' ? [user.id] : []),
      ]);
      // R4-D412: موظف orders.view يعرف إلغاء طلب نشاطه (الصاحب أخد نسخته فوق).
      await this.notifyVendorTeamWithPerm(v, 'orders.view', 'order', 'تم إلغاء طلب',
        `أُلغي الطلب ${o.orderNumber} في نشاط «${v.nameAr}»`,
        { ..._pcData, realActorId: user.id }, user.id);
    }
    const fresh = await this.orders.findOne({ where: { id: o.id } });
    const presented = await this.presentOrderLoaded(fresh ?? o);
    // جولة إصلاح تدقيق الأدوار (PATCH-cancel): أعد كتلة الاسترداد في
    // الرد كما يفعل doCancelOrder — ليرى المُلغي فورًا أين ذهب المال.
    if (patchCancel && patchCancelComp) {
      return {
        ...presented,
        refund: {
          amount: patchCancelComp.amount, rule: patchCancelComp.rule, ruleLabelAr: patchCancelComp.ruleLabelAr,
          deliveryFeeIncluded: patchCancelComp.deliveryFeeIncluded,
          refundRequestId: patchCancelRefund?.id ?? null,
          requestNumber: patchCancelRefund?.requestNumber ?? null,
          status: patchCancelRefund?.status ?? ((o.paymentStatus === 'paid' || o.paymentStatus === 'partially_paid') ? 'rejected' : 'not_paid'),
          request: patchCancelRefund ? await this.presentRefund(patchCancelRefund) : null,
        },
      };
    }
    return presented;
  }

  /** R35 fix (S1-D3, P1 — spec §3 «استبدال واسترجاع») — minimal
   *  size-exchange flow: the customer swaps ONE order item to a
   *  different size OF THE SAME PRODUCT (same price, same product —
   *  stock is per-product, so no stock move is needed). Rules:
   *  caller owns the order (or is the owner/admin); the order must
   *  still be undispatchable (new / awaiting_payment_confirmation /
   *  confirmed / preparing — never on_way / with_courier / delivered /
   *  cancelled);
   *  the product must actually offer sizes and the new size must be
   *  one of them and different from the current one. A swap to a
   *  DIFFERENT product, or to a different price, is NOT covered here
   *  (price differences need a payment flow) — the customer cancels
   *  and re-orders for that. The vendor is notified so he packs the
   *  right size. */
  async exchangeOrderItem(orderId: string, user: AuthedUser, dto: ExchangeOrderItemDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    const allowed = user.role === 'admin' || user.id === o.userId || (v && v.ownerId === user.id);
    if (!allowed) throw new ForbiddenException('ماينفعش تبدّل أصناف في الطلب ده');
    // تجميد النشاط: تبديل صاحب النشاط كتابة نشاط؛ العميل في حقه.
    if (v && v.ownerId === user.id) assertActivityNotFrozen(v, user.role === 'admin');
    if (['on_way', 'with_courier', 'delivered', 'cancelled'].includes(o.status)) {
      throw new BadRequestException(`ماينفعش تبدّل مقاسات وطلبك حالته «${o.status}»`);
    }
    // R55: a non-UUID itemId must 404, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(dto.itemId)) throw new NotFoundException('صنف الطلب غير موجود');
    const item = await this.orderItems.findOne({ where: { id: dto.itemId, orderId: o.id } });
    if (!item) throw new NotFoundException('صنف الطلب غير موجود');
    const p = await this.products.findOne({ where: { id: item.productId } });
    if (!p) throw new NotFoundException('المنتج غير موجود');
    const sizes = (p as Product & { sizes?: string[] }).sizes ?? [];
    const newSize = (dto.size ?? '').trim();
    if (!Array.isArray(sizes) || !sizes.length) {
      throw new BadRequestException('المنتج ده مفيهوش مقاسات تتبدّل');
    }
    if (!newSize || !sizes.includes(newSize)) {
      throw new BadRequestException(`المقاس ${newSize || '(فاضي)'} غير متوفر في «${p.nameAr}»`);
    }
    if ((item.size ?? null) === newSize) {
      throw new BadRequestException('الصنف بالمقاس ده أصلًا');
    }
    const oldSize = item.size ?? null;
    item.size = newSize;
    await this.orderItems.save(item);
    await this.orders.manager.save(OrderStatusHistory, {
      orderId: o.id, status: o.status, changedBy: user.id,
      note: `استبدال مقاس: «${item.nameSnapshot}» من ${oldSize ?? '—'} إلى ${newSize}`,
    });
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'order.size_exchanged', resourceType: 'order',
      resourceId: o.id, details: { orderNumber: o.orderNumber, itemId: item.id, productId: item.productId, oldSize, newSize },
    }));
    if (v) {
      await this.notify(v.ownerId, 'order', 'طلب استبدال مقاس',
        `العميل طلب استبدال مقاس «${item.nameSnapshot}» في الطلب ${o.orderNumber} من ${oldSize ?? '—'} إلى ${newSize}`,
        { orderId: o.id, merchantName: v.nameAr, vendorId: v.id });
      await this.notifyVendorTeamWithPerm(v, 'orders.view', 'order', 'طلب استبدال مقاس',
        `العميل طلب استبدال مقاس «${item.nameSnapshot}» في الطلب ${o.orderNumber} من ${oldSize ?? '—'} إلى ${newSize} في نشاط «${v.nameAr}»`,
        { orderId: o.id, customerId: o.userId, realActorId: user.id }, user.id);
    }
    return this.getOrder(o.id, user);
  }

  /** تعديل الطلب بعد الإرسال (فكرة 7 من better-features-PROPOSAL.md §ب):
   *  العميل يعدّل بنود طلبه (كمية / حذف / إضافة من نفس التاجر) قبل ما
   *  التاجر يأكده؛ نافذة التعديل تتقفل لحظة تأكيد التاجر. القواعد:
   *  - المُعدِّل هو عميل الطلب نفسه بس — أي عميل تاني → 403 (التاجر
   *    والمالك أيضًا: التعديل حق العميل وحده، والتاجر يأكد أو يرفض).
   *  - الحالة: 'awaiting_payment_confirmation' أو 'new' بس — بعد
   *    التأكيد → 409 (orderEditBlockReason).
   *  - قاعدة الدفع الصارمة: طلب مدفوع بإيصال (مدفوع مؤكد، أو إيصال
   *    مرسَل بانتظار التأكيد) → 409 — قاعدة S4 تلزم تطابق المبلغ مع
   *    الإيصال بالظبط، وأي تعديل يغيّر الإجمالي فيكسر التطابق.
   *    التعديل مسموح بس للطلبات غير المدفوعة بعد (كاش عند التسليم
   *    أو بانتظار الدفع بلا إيصال).
   *  - طلب الروشتة بلا أصناف (يسعّره الصيدلي) → 400.
   *  - المخزون: زيادة الكمية تتحقق من المخزون المتاح (المخزون
   *    الحالي بعد خصم الحجز الأصلي) → غير كافٍ 400؛ نقصان الكمية أو
   *    حذف بند يرجّع المخزون. كله في معاملة واحدة.
   *  - إعادة الحساب كاملة من أسعار الخادم: subtotal من سعر الكتالوج
   *    الحالي × الكمية، والكوبون يُعاد حسابه من الـ subtotal الجديد
   *    (ولو انتهت صلاحيته بعد الإنشاء يُحفَظ الخصم الممنوح أصلًا
   *    م capped بالـ subtotal الجديد — التعديل لا يلغي خصمًا مُنح)،
   *    ورسوم التوصيل تُعاد حسابها من مكان الطلب (ما عدا طلبات
   *    المجموعة deliveryGroupId: الرسوم ملك المجموعة، فتُحفَظ كما هي
   *    ويُستدعى repriceGroupLegs لتبقى أرجل المجموعة متسقة).
   *  - إشعار (جرس + push عبر notify) لصاحب النشاط بكل تعديل، وسجل
   *    تدقيق 'order.edited' + سطر في سجل حالة الطلب. */
  async editOrder(orderId: string, user: AuthedUser, dto: EditOrderDto) {
    // R3-D131 — serialised on the SAME per-order key as receipt
    // submit/confirm/reject/cancel: an edit racing a receipt
    // decision can no longer pass its guard on a pre-decision read
    // and then write a new total (or stale status columns) over a
    // confirmed receipt. One consistent outcome: edit-first (the
    // receipt then submits against the edited total) or
    // receipt-first (the edit re-reads the decided state and 409s).
    return runReceiptSerialized([`order:${orderId}`],
      () => this.editOrderLocked(orderId, user, dto));
  }
  private async editOrderLocked(orderId: string, user: AuthedUser, dto: EditOrderDto) {
    // R3-D201: نفس حد الكمية الموحّد في تعديل الطلب.
    for (const it of dto.items ?? []) {
      if (!quantityWithinLimit(it.quantity)) {
        throw new BadRequestException('كمية الصنف كبيرة أوي — الحد الأقصى 1000000 للصنف الواحد، راجع الرقم.');
      }
    }
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    // التعديل لعميل الطلب نفسه بس — أي عميل تاني (أو التاجر أو المالك) 403.
    if (o.userId !== user.id) {
      throw new ForbiddenException('تعديل الطلب للعميل صاحبه بس');
    }
    const oldItems = await this.orderItems.find({ where: { orderId: o.id } });
    if (!oldItems.length) {
      throw new BadRequestException('طلبات الروشتة بلا أصناف يحدد سعرها الصيدلي — لا يمكن تعديل أصنافها هنا');
    }
    const block = orderEditBlockReason({
      status: o.status, paymentStatus: o.paymentStatus,
      receiptStatus: o.receiptStatus ?? null,
      walletCreditApplied: Number(o.walletCreditApplied ?? 0),
    });
    if (block) throw new ConflictException(block.message);
    if (!dto.items?.length) {
      throw new BadRequestException('الطلب لازم يكون فيه منتج واحد على الأقل — لو عاوز تشيل الكل، ألغِ الطلب');
    }
    const v = await this.vendors.findOne({ where: { id: o.vendorId! } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // مفتاح البند = المنتج + المقاس: نفس المنتج بمقاسين مختلفين بندان
    // مختلفان (المخزون لكل منتج، والمقاس صفة على البند).
    const keyOf = (productId: string, size?: string | null, extras?: string[] | null) =>
      `${productId}|${(size ?? '').trim()}|${[...(extras ?? [])].sort().join(',')}`;
    const seen = new Set<string>();
    for (const it of dto.items) {
      const k = keyOf(it.productId, it.size, it.extras);
      if (seen.has(k)) throw new BadRequestException(`المنتج مكرر في الطلب — اجمعه في سطر واحد`);
      seen.add(k);
    }
    const oldSubtotal = Number(o.subtotal);
    const oldLines = oldItems.map((i) => ({ productId: i.productId, name: i.nameSnapshot, quantity: i.quantity, size: i.size ?? null }));
    // رسوم التوصيل تُعاد حسابها من مكان الطلب (طلبات غير مجمّعة فقط —
    // المجموعة رسومها ملك المجموعة، انظر أدناه).
    const newDeliveryFee = o.deliveryGroupId ? null
      : o.deliveryType === 'pickup' ? 0 : await this.deliveryFeeFor(o.place);
    const updated = await this.ds.transaction(async (tx) => {
      // الكيانات داخل المعاملة تُحمَّل من مديرها نفسه — لا كيانات
      // محمّلة خارجها — حتى لا يرفض TypeORM الحفظ/الحذف.
      // R3-D131 — lock the order row and re-run the edit guard on
      // the LOCKED fresh state before any mutation (multi-instance
      // backstop to the in-process serialisation above): a receipt
      // submitted/confirmed after the pre-check above blocks the
      // edit with the same Arabic 409 instead of being overwritten.
      const orderInTx = await tx.findOneOrFail(Order, {
        where: { id: o.id }, lock: { mode: 'pessimistic_write' },
      });
      const freshBlock = orderEditBlockReason({
        status: orderInTx.status, paymentStatus: orderInTx.paymentStatus,
        receiptStatus: orderInTx.receiptStatus ?? null,
        walletCreditApplied: Number(orderInTx.walletCreditApplied ?? 0),
      });
      if (freshBlock) throw new ConflictException(freshBlock.message);
      if (orderInTx.userId !== user.id) {
        throw new ForbiddenException('تعديل الطلب للعميل صاحبه بس');
      }
      const lockedOldTotal = Number(orderInTx.total);
      const oldInTx = await tx.find(OrderItem, { where: { orderId: o.id } });
      if (!oldInTx.length) {
        throw new BadRequestException('طلبات الروشتة بلا أصناف يحدد سعرها الصيدلي — لا يمكن تعديل أصنافها هنا');
      }
      const oldByKey = new Map(oldInTx.map((i) => [keyOf(i.productId, i.size, (i.extras ?? []).map((x) => x.code)), i]));
      // تحقق أولًا من كل البنود الجديدة (منتج من نفس التاجر + مقاس
      // صحيح + مخزون كافٍ للزيادة) قبل أي تغيير في المخزون.
      let subtotal = 0;
      const lines: { p: Product; quantity: number; size: string; delta: number; extras: { code: string; nameAr: string; price: number }[]; extrasTotal: number }[] = [];
      // Audit-arch: same global product lock order as createOrder
      // (productId ascending) — cart order deadlocks vs a reversed
      // concurrent cart/edit.
      const lockOrderedEditItems = [...dto.items]
        .sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
      for (const it of lockOrderedEditItems) {
        // R55: a non-UUID productId must 404, never reach Postgres as a uuid cast and 500.
        if (!UUID_RE.test(it.productId)) throw new NotFoundException(`المنتج غير موجود عند النشاط ده`);
        const p = await tx.findOne(Product, {
          where: { id: it.productId, vendorId: v.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!p) throw new NotFoundException(`المنتج غير موجود عند النشاط ده`);
        const size = (it.size ?? '').trim();
        const sizes = (p as Product & { sizes?: string[] }).sizes ?? [];
        if (size && Array.isArray(sizes) && sizes.length && !sizes.includes(size)) {
          throw new BadRequestException(`المقاس ${size} غير متوفر في «${p.nameAr}»`);
        }
        // الزيادة تُخصم من المخزون الحالي (المتاح بعد حجز الكمية
        // الأصلية) — النقصان يرجّع الفرق.
        let pricedExtras;
        try { pricedExtras = priceOrderExtras(it.extras, it.extrasTotal); }
        catch (e) { throw new BadRequestException((e as Error).message); }
        const oldLine = oldByKey.get(keyOf(it.productId, size, it.extras));
        const oldQty = oldLine?.quantity ?? 0;
        // حركة المخزون الصافية: إرجاع الحجز القديم لو كان محدودًا
        // (لقطة البند) وخصم الجديد لو المنتج محدود دلوقتي. المفتوح
        // في أي طرف لا يحرّك مخزونًا.
        const release = oldLine && oldLine.quantityType !== 'open' ? oldQty : 0;
        const reserve = isOpenQuantity(p) ? 0 : it.quantity;
        const delta = reserve - release;
        if (delta > 0 && p.stock < delta) throw new BadRequestException(`المخزون مش كافي من «${p.nameAr}» — قلّل الكمية أو اختر منتج تاني`);
        subtotal = round2(subtotal + (Number(p.price) + pricedExtras.extrasTotal) * it.quantity);
        if (!orderTotalWithinLimit(round2((Number(p.price) + pricedExtras.extrasTotal) * it.quantity)) || !orderTotalWithinLimit(subtotal)) {
          throw new BadRequestException('إجمالي الطلب كبير أوي — قلّل الكمية أو قسّم الطلب على طلبين.');
        }
        lines.push({ p, quantity: it.quantity, size, delta, extras: pricedExtras.extras, extrasTotal: pricedExtras.extrasTotal });
      }
      // طبّق حركة المخزون: زيادة/نقصان للبنود الباقية، واسترجاع كامل
      // للبنود المحذوفة (غير موجودة في القائمة الجديدة).
      for (const l of lines) {
        if (l.delta !== 0) { l.p.stock -= l.delta; await tx.save(l.p); }
      }
      const newKeys = new Set(lines.map((l) => keyOf(l.p.id, l.size, l.extras.map((x) => x.code))));
      // Audit-arch: restock removed lines under the product row lock
      // (was an unlocked read-modify-write: a concurrent checkout's
      // decrement could be overwritten by the stale absolute value),
      // in the same global productId order.
      const removedLines = oldInTx
        .filter((oldIt) => !newKeys.has(keyOf(oldIt.productId, oldIt.size, (oldIt.extras ?? []).map((x) => x.code))) && oldIt.quantityType !== 'open')
        .sort((a, b) => (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0));
      for (const oldIt of removedLines) {
        const p = await tx.findOne(Product, {
          where: { id: oldIt.productId }, lock: { mode: 'pessimistic_write' },
        });
        if (p) { p.stock += oldIt.quantity; await tx.save(p); }
      }
      // استبدال البنود: حذف القديم كله وإدخال الجديد بأسعار الخادم.
      await tx.remove(oldInTx);
      const newItems = lines.map((l) => tx.create(OrderItem, {
        orderId: o.id, productId: l.p.id, nameSnapshot: l.p.nameAr,
        priceSnapshot: Number(l.p.price), quantity: l.quantity,
        total: round2((Number(l.p.price) + l.extrasTotal) * l.quantity), size: l.size || null,
        quantityType: l.p.quantityType ?? 'limited',
        extras: l.extras.length ? l.extras : null, extrasTotal: l.extrasTotal,
      }));
      await tx.save(newItems);
      // إعادة حساب الخصم: الكوبون يُعاد التحقق منه على الـ subtotal
      // الجديد؛ لو لم يعد صالحًا (انتهى/تعطّل بعد الإنشاء) يُحفَظ
      // الخصم الممنوح أصلًا م capped بالـ subtotal الجديد.
      let discount = 0;
      if (orderInTx.couponCode) {
        try {
          const { discount: d } = await this.coupons.resolveForOrder(orderInTx.couponCode, subtotal, v.id, tx);
          discount = d;
        } catch {
          discount = Math.min(Number(orderInTx.discount ?? 0), subtotal);
        }
      }
      orderInTx.subtotal = subtotal;
      orderInTx.discount = discount;
      orderInTx.total = round2(subtotal - discount);
      if (orderInTx.paymentModeSnapshot) {
        const _plan = resolveOrderPaymentPlan(
          { paymentMode: orderInTx.paymentModeSnapshot, depositAmount: v.depositAmount },
          orderInTx.paymentMethod, Number(orderInTx.total));
        orderInTx.amountDueNow = _plan.dueNow;
        orderInTx.balanceDue = _plan.balance;
        orderInTx.balanceMethod = _plan.balanceMethod;
      }
      if (newDeliveryFee !== null) {
        orderInTx.deliveryFee = newDeliveryFee;
        orderInTx.cashOnDeliveryFee = newDeliveryFee;
      }
      await tx.save(orderInTx);
      await tx.save(tx.create(OrderStatusHistory, {
        orderId: o.id, status: orderInTx.status, changedBy: user.id,
        note: `العميل عدّل الطلب — الإجمالي من ${lockedOldTotal} إلى ${Number(orderInTx.total)} جنيه`,
      }));
      return { order: orderInTx, subtotal, discount, oldTotal: lockedOldTotal };
    });
    // طلبات المجموعة: أرجل رسوم المجموعة تُعاد حسابها بعد التعديل.
    if (o.deliveryGroupId) await this.repriceGroupLegs(updated.order);
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'order.edited', resourceType: 'order',
      resourceId: o.id, resourceName: o.orderNumber,
      details: {
        orderNumber: o.orderNumber, oldSubtotal, newSubtotal: updated.subtotal,
        oldTotal: updated.oldTotal, newTotal: Number(updated.order.total),
        oldItems: oldLines,
        newItems: dto.items.map((i) => ({ productId: i.productId, quantity: i.quantity, size: (i.size ?? '').trim() || null })),
      },
    }));
    const customerName = await this.customerNameOf(o.userId);
    await this.notify(v.ownerId, 'order', 'تم تعديل الطلب',
      `عدّل العميل «${customerName ?? 'صاحب الطلب'}» الطلب ${o.orderNumber} — الإجمالي الجديد ${Number(updated.order.total)} جنيه (كان ${updated.oldTotal})`,
      { orderId: o.id, customerId: o.userId, customerName, merchantName: v.nameAr, vendorId: v.id, actionKind: 'order_edited' });
    await this.notifyAdmins('order', 'تم تعديل طلب',
      `عدّل العميل «${customerName ?? ''}» الطلب ${o.orderNumber} — الإجمالي الجديد ${Number(updated.order.total)} جنيه — النشاط: «${v.nameAr}»`,
      { orderId: o.id, customerId: o.userId, customerName, merchantName: v.nameAr, vendorId: v.id, actionKind: 'order_edited' }, [v.ownerId]);
    await this.notifyVendorTeamWithPerm(v, 'orders.view', 'order', 'تم تعديل الطلب',
      `عدّل العميل «${customerName ?? 'صاحب الطلب'}» الطلب ${o.orderNumber} في نشاط «${v.nameAr}» — الإجمالي الجديد ${Number(updated.order.total)} جنيه`,
      { orderId: o.id, customerId: o.userId, actionKind: 'order_edited', realActorId: user.id }, user.id);
    return this.getOrder(o.id, user);
  }

  async cancelOrder(orderId: string, user: AuthedUser, reason?: string) {
    // R3 F1a (D128) — serialised against confirm/reject/status.
    return runReceiptSerialized([`order:${orderId}`],
      (contended) => this.cancelOrderLocked(contended, orderId, user, reason));
  }
  private async cancelOrderLocked(contended: boolean, orderId: string, user: AuthedUser, reason?: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    const isVendor = !!(v && v.ownerId === user.id);
    // Refund loop — موظف مخوّل (صلاحية orders.cancel + النطاق) يلغي.
    const isEmployee = await this.employeeMayActOnVendor(user, o.vendorId, 'orders.cancel');
    const allowed = user.role === 'admin' || user.id === o.userId || isVendor || isEmployee;
    if (!allowed) throw new ForbiddenException('ماينفعش تلغي الطلب ده');
    // تجميد النشاط: إلغاء التاجر/فريقه كتابة نشاط مرفوضة؛ إلغاء
    // العميل لطلبه وموظف المنصة المخوّل والمالك يفضلوا شغالين.
    if (user.role !== 'admin' && v && (isVendor
      || await this.teamMemberHasPerm(user.id, v.id, 'orders.cancel'))
      && !(o.userId === user.id && !isVendor)) {
      assertActivityNotFrozen(v);
    }
    // Refund loop §1 — إلغاء التاجر/المالك/الموظف لطلب مدفوع لازم
    // سبب (إجباري)؛ إلغاء العميل يبقى السبب اختياريًا كما كان.
    // تعارض مصالح: موظف يلغي طلبه هو = إلغاء عميل عادي بلا اعتماد
    // تلقائي للاسترداد لنفسه (صاحب النشاط/مالك المنصة أصحاب قرار).
    const isStaffCancel = (user.role === 'admin' || isVendor || isEmployee)
      && !(o.userId === user.id && !isVendor && user.role !== 'admin');
    if (isStaffCancel && (o.paymentStatus === 'paid' || o.paymentStatus === 'partially_paid' || o.receiptStatus === 'pending') && !(reason ?? '').trim()) {
      throw new BadRequestException('السبب إجباري عند إلغاء طلب مدفوع — اكتب ليه الطلب اتلغى');
    }
    return this.doCancelOrder(o, user, reason, { autoApprove: isStaffCancel, contended });
  }

  /** Fix round 14 (notes 4–7/15/18) — the business refuses a PAID order
   *  (note 8): full refund INCLUDING the delivery fee (when it was paid
   *  online), after admin review/approval of the refund request this
   *  creates. Only the business itself (or the owner) can refuse; the
   *  customer path is cancelOrder above. */
  async rejectOrder(orderId: string, user: AuthedUser, reason?: string) {
    return runReceiptSerialized([`order:${orderId}`],
      (contended) => this.rejectOrderLocked(contended, orderId, user, reason));
  }
  private async rejectOrderLocked(contended: boolean, orderId: string, user: AuthedUser, reason?: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    if (!v || (v.ownerId !== user.id && user.role !== 'admin')) {
      throw new ForbiddenException('رفض الطلب لصاحب النشاط بس');
    }
    // تجميد النشاط: كتابة جانب تاجر — قراءة فقط للتاجر وفريقه وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, user.role === 'admin');
    return this.doCancelOrder(o, user, reason ?? 'رفض صاحب النشاط للطلب', { vendorRefused: true, autoApprove: true, contended });
  }

  /** Fix round 21 (Z3) — return an order's reserved stock. Idempotent:
   *  guarded by Order.stockRestored, so a cancel followed by an owner
   *  hard-delete (or a direct admin refund after a cancel) never
   *  restores twice. Whole-order quantities only — there is no partial
   *  cancel in the API. An order whose product was deleted since is
   *  skipped gracefully (same rule as deleteOrder's restore). */
  private async restoreOrderStock(o: Order): Promise<void> {
    if (o.stockRestored) return;
    // Audit-arch: claim + restock in ONE transaction. The old
    // read-modify-write loop double-restocked when (a) two processes
    // cancelled/deleted concurrently (both read stockRestored=false)
    // or (b) the process died mid-loop (flag never set, retry
    // restocked the already-restored lines again), and its absolute
    // stock writes could overwrite a concurrent checkout decrement.
    // Now: conditional UPDATE claims the restore exactly once,
    // quantities aggregate per product, and each restock is an
    // atomic stock = stock + qty in global productId order (the
    // same lock order create/edit/delete use). Watcher
    // notifications fire only after commit.
    const restocked: Array<{ id: string; oldStock: number; available: boolean }> = [];
    await this.ds.transaction(async (tx) => {
      const claim = await tx.update(Order,
        { id: o.id, stockRestored: false }, { stockRestored: true });
      if ((claim.affected ?? 0) !== 1) return;
      const items = await tx.find(OrderItem, { where: { orderId: o.id } });
      const qtyByProduct = new Map<string, number>();
      for (const it of items) {
        // بند مفتوح الكمية لم يحجز مخزونًا أصلًا — لا إرجاع له حتى لو
        // المنتج بقى محدودًا بعد الطلب (اللقطة هي الحكم).
        if (it.quantityType === 'open') continue;
        qtyByProduct.set(it.productId, (qtyByProduct.get(it.productId) ?? 0) + it.quantity);
      }
      for (const productId of [...qtyByProduct.keys()].sort()) {
        const qty = qtyByProduct.get(productId)!;
        const rows: Array<{ stock: number; isAvailable: boolean }> = await tx.query(
          'UPDATE products SET stock = stock + $1 WHERE id = $2 RETURNING stock, "isAvailable"',
          [qty, productId],
        );
        if (rows.length) {
          restocked.push({ id: productId, oldStock: Number(rows[0].stock) - qty, available: rows[0].isAvailable });
        }
      }
    });
    o.stockRestored = true;
    // F32 DISCOVERY — returning reserved stock is a restock: the
    // watchers of a sold-out product get their one notification
    // (once per stockout event). Best-effort, never breaks cancel.
    for (const r of restocked) {
      try { await this.stockWatch.noteStockChange(r.id, r.oldStock, r.available); } catch { /* best effort */ }
    }
  }

  /** Shared cancel core (customer cancel + business refuse). The refund
   *  is computed BEFORE the status flips (the engine needs the
   *  pre-cancel status + dispatch signal), and a refund request is
   *  ALWAYS created for a paid order — cancelling a paid order can
   *  never silently drop the money (note 18: DN-MX22B4JM-BM0R was
   *  cancelled with zero refund anywhere). The response carries the
   *  refund (amount + rule + request) so the customer sees immediately
   *  where his money went. */
  private async doCancelOrder(o: Order, user: AuthedUser, reason?: string, opts: { vendorRefused?: boolean; autoApprove?: boolean; contended?: boolean } = {}) {
    if (['delivered', 'cancelled'].includes(o.status)) {
      if (opts.contended && o.status === 'cancelled') {
        throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyCancelled);
      }
      throw new BadRequestException(`الطلب حالته «${o.status}» أصلًا`);
    }
    // «اطلب أي حاجة»: الإلغاء قبل الشراء بس — بعد ما المندوب يدفع
    // من جيبه (purchaseAmount متسجل) الإلغاء ممنوع، وإلا العميل
    // يلغي والمندوب يفضل بالحاجة على حسابه.
    if (o.isOpenRequest && o.purchaseAmount != null) {
      throw new BadRequestException('لا يمكن إلغاء الطلب بعد ما المندوب اشترى — المبلغ مدفوع بالفعل من جيبه');
    }
    // Refund loop §1 — إلغاء التاجر/المالك/الموظف بعد بدء التجهيز
    // ممنوع (الطلب اتجهز فعلًا)؛ إلغاء العميل يبقى كما كان (مسلَّم/
    // ملغًى فقط هما الممنوعان عليه).
    if (opts.autoApprove && ['preparing', 'with_courier', 'on_way'].includes(o.status)) {
      throw new BadRequestException('لا يمكن إلغاء الطلب بعد بدء التجهيز — الطلب قيد التجهيز أو التوصيل');
    }
    // Finance audit #16: customer cannot cancel once the courier has
    // (open-request pre-purchase exempt — purchaseAmount guard above)
    // the goods (on_way/with_courier) — goods + full refund + stock.
    if (!opts.autoApprove && o.userId === user.id && !o.isOpenRequest
      && ['with_courier', 'on_way'].includes(o.status)) {
      throw new BadRequestException('الطلب خرج للتوصيل خلاص — مينفعش يتلغي دلوقتي، كلّم النشاط أو الدعم');
    }
    const statusBefore = o.status;
    const dispatched = await this.orderWasDispatched(o);
    const comp = await this.orderRefundComputation(o, {
      paid: o.paymentStatus === 'paid' || o.paymentStatus === 'partially_paid',
      orderStatus: statusBefore,
      dispatched,
      vendorRefused: opts.vendorRefused,
    });
    o.status = 'cancelled';
    o.cancelReason = opts.vendorRefused ? 'vendor_refused' : (reason ?? undefined);
    o.cancelledAt = new Date();
    // Ahmed 2026-12-09 — «يتكتب جنبه مين اللي لغاه»: مين اللي لغى
    // الطلب كاملًا (الإلغاء هنا يلغي الطلب كله دائمًا — مش جزئي)،
    // يُعرض جنب الطلب مع السبب (cancelledByName في presentOrder).
    o.cancelledBy = user.id;
    // R3 F1a — conditional claim on the pre-cancel status: a racing
    // transition that already moved the order makes this cancel a
    // clear Arabic 409 instead of a silent overwrite / 500.
    // Finance audit #17: cancel claim + refund creation in ONE
    // transaction — a failure between them left a paid order
    // cancelled with no refund and no retry path.
    let refundRequest = null as RefundRequest | null;
    let refundCreated = false;
    await this.ds.transaction(async (tx) => {
      const cancelClaim = await tx.update(Order,
        { id: o.id, status: statusBefore },
        { status: 'cancelled', cancelledAt: o.cancelledAt, cancelledBy: o.cancelledBy,
          ...(o.cancelReason !== undefined ? { cancelReason: o.cancelReason } : {}) });
      if (!cancelClaim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
      if (!o.isOpenRequest) {
        const res = await this.createCancelRefundTx(tx, {
          userId: o.userId, vendorId: o.vendorId!, kind: 'order', orderId: o.id,
          comp, reason, actorId: user.id, autoApprove: !!opts.autoApprove,
        });
        refundRequest = res.request; refundCreated = res.created;
      }
    });
    if (refundCreated && refundRequest) {
      await this.notifyRefundCreated(refundRequest, {
        userId: o.userId, vendorId: o.vendorId!, comp,
        forceStatus: opts.autoApprove ? 'approved' : undefined, actorId: user.id,
      });
    }
    // Fix round 21 (Z3): cancelling returns the reserved stock — BOTH
    // paths reserve it at placement (paid orders and COD orders alike),
    // so both get it back here. The guard in restoreOrderStock makes a
    // second cancel impossible anyway (already-cancelled throws above).
    await this.restoreOrderStock(o);
    // D5: cancelling frees the courier and returns the delivery to the
    // pool (cancelled) — a cancelled order used to leave the courier
    // 'busy' with a dangling active delivery. Fix round 14: a member
    // leaving a NEAR group detaches from the shared job — the job
    // survives for the remaining members (and the single cash fee moves
    // to the next member when the carrier leaves).
    const d = await this.findDeliveryForOrder(o);
    if (d && ['pending', 'accepted', 'picked_up', 'on_way'].includes(d.status)) {
      await this.detachFromGroupDelivery(d, o.id);
    }
    // Fix round 15 follow-up (B-R12) — the anchor carries the group's
    // single stored fee. If the anchor is cancelled BEFORE any
    // delivery job exists (both orders still awaiting), no job exists
    // to move the fee, so it moves here to the earliest remaining
    // member — otherwise the group would keep a 0 fee forever. When a
    // job existed, detachFromGroupDelivery already moved the fee and
    // the guard below (a sibling already carries a fee) skips this.
    if (Number(o.deliveryFee ?? 0) > 0 && o.deliveryGroupId) {
      const siblings = (await this.orders.find({
        where: { deliveryGroupId: o.deliveryGroupId, userId: o.userId },
      })).filter((s) => s.id !== o.id && s.status !== 'cancelled')
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      if (siblings.length && !siblings.some((s) => Number(s.deliveryFee ?? 0) > 0)) {
        const next = siblings[0];
        next.deliveryFee = Number(o.deliveryFee);
        next.cashOnDeliveryFee = Number(o.cashOnDeliveryFee ?? o.deliveryFee);
        await this.orders.save(next);
      }
    }
    await this.orders.manager.save(OrderStatusHistory, {
      orderId: o.id, status: 'cancelled', changedBy: user.id,
      note: opts.vendorRefused ? 'Business refused the order — refund requested' : (reason ?? 'Order cancelled'),
    });
    // The refund request: ALWAYS created on cancel — paid orders get
    // the pending request for their money; an unpaid order gets the
    // visible rejected zero-amount outcome (rule 'not_paid') instead
    // of vanishing. Fix round 26 (W1): the UI cancel dialog calls
    // this path (not POST /refunds), so before this fix an unpaid
    // cancel left NO row anywhere — the customer saw nothing in
    // GET /refunds/mine and the owner saw nothing in Refunds.
    // createRefundRequest dedups (an existing live OR rejected
    // request for the same order is returned as-is), so a customer
    // who POSTed /refunds first (rejected row) and then cancels
    // gets no second row. Cancel semantics unchanged: the order
    // still ends up 'cancelled'.
    // «اطلب أي حاجة»: الطلب المفتوح بلا تاجر وبلا مبلغ أونلاين — مفيش
    // طلب استرداد أصلًا (الكاش لسه مدفعش، ومفيش تاجر يُنسب إليه
    // الطلب). refundRequest يفضل null والرد يحمل rule 'not_paid'
    // بقيمة صفر كما below.
    // (refund created atomically with the cancel claim above)
    // التوفير الجزئي — إلغاء الطلب يُبطل أي عرض جزئي معلّق عليه.
    await this.voidPendingPartialOffer(o.id);
    // Unpaid order that had wallet credit applied: the credit was
    // earmarked for an order that will never be paid — reverse the
    // spend so the customer does not lose refund money on an abandoned
    // checkout. A PAID order needs no reversal: its refund request
    // covers the full order value (online-paid + the credit it
    // consumed), which is exactly what the business owes back.
    if (o.paymentStatus !== 'paid' && o.paymentStatus !== 'partially_paid' && Number(o.walletCreditApplied) > 0) {
      await this.reverseWalletSpend(o);
    }
    // جولة إصلاح تدقيق الأدوار (F24): إلغاء الطلب حدثٌ للعميل — كان
    // بلا إشعار (إنشاء الاسترداد يُشعِر التاجر والمالك فقط).
    await this.notify(o.userId, 'order', 'تم إلغاء الطلب', `أُلغي طلبك ${o.orderNumber}${opts.vendorRefused ? ' — رفضه صاحب النشاط' : ''}${refundRequest ? ` — طلب الاسترداد ${refundRequest.requestNumber} بقيمة ${Number(refundRequest.amount)} جنيه` : ''}`, { orderId: o.id, merchantName: await this.merchantNameOf(o.vendorId), vendorId: o.vendorId });
    // قاعدة الإشعارات (2026-12-08 — كل طرف يُنبَّه بكل ما يخصه في
    // كل خطوة): الإلغاء يُشعِر التاجر دائمًا — حتى لو هو نفسه من
    // ألغى/رفض — فصف الجرس هو السجل الدائم للإلغاء في نشاطه، لا
    // مجرد إشعار طلب الاسترداد (وقد لا يُرسَل أصلًا لو كان الطلب
    // مكررًا). والمالك يُشعَر بعدها (ما لم يكن هو المُلغي).
    const _cxMerchant = await this.merchantNameOf(o.vendorId);
    const _cxVendor = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    const _cxCustomer = await this.customerNameOf(o.userId);
    const _cxData = { orderId: o.id, customerId: o.userId, customerName: _cxCustomer, merchantName: _cxMerchant, vendorId: o.vendorId };
    if (_cxVendor) {
      await this.notify(_cxVendor.ownerId, 'order', 'تم إلغاء طلب', `أُلغي الطلب ${o.orderNumber}${refundRequest ? ` — طلب الاسترداد ${refundRequest.requestNumber} بقيمة ${Number(refundRequest.amount)} جنيه` : ''}`, _cxData);
    }
    await this.notifyAdmins('order', 'تم إلغاء طلب', `أُلغي الطلب ${o.orderNumber} — العميل: «${_cxCustomer ?? ''}» — النشاط: «${_cxMerchant ?? ''}»`, _cxData, [
      ...(_cxVendor ? [_cxVendor.ownerId] : []),
      ...(user.role === 'admin' ? [user.id] : []),
    ]);
    // R4-D412: موظف orders.view يعرف إلغاء طلب نشاطه أيًّا كان المُلغي.
    if (_cxVendor) {
      await this.notifyVendorTeamWithPerm(_cxVendor, 'orders.view', 'order', 'تم إلغاء طلب',
        `أُلغي الطلب ${o.orderNumber} في نشاط «${_cxVendor.nameAr}»`,
        { ..._cxData, realActorId: user.id }, user.id);
    }
    const fresh = await this.orders.findOne({ where: { id: o.id } });
    return {
      ...(await this.presentOrderLoaded(fresh ?? o)),
      refund: {
        amount: comp.amount, rule: comp.rule, ruleLabelAr: comp.ruleLabelAr,
        deliveryFeeIncluded: comp.deliveryFeeIncluded,
        refundRequestId: refundRequest?.id ?? null,
        requestNumber: refundRequest?.requestNumber ?? null,
        status: refundRequest?.status ?? ((o.paymentStatus === 'paid' || o.paymentStatus === 'partially_paid') ? 'rejected' : 'not_paid'),
        request: refundRequest ? await this.presentRefund(refundRequest) : null,
      },
    };
  }

  /** Owner hard-delete of an order (fix round 3, 2026-11-28, F6 — the
   *  owner can delete ANYTHING, even a confirmed purchase). One
   *  transaction: order items + status history + delivery task +
   *  payment-confirmation records go with it; reserved stock is
   *  returned; a courier on the delivery is freed if idle. Audit-log
   *  entries are NEVER deleted (they are the owner's permanent record).
   *  R64 (D2): refund requests pointing at the order go with it (their
   *  lifecycle is void once the order is gone) and bell notifications
   *  pointing at it go too (dead link) — other notifications stay,
   *  the historical inbox is untouched. */
  async deleteOrder(orderId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');

    const o = await this.orders.findOne({ where: { id: orderId }, relations: { items: true } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    // Own-activity delegation: owner / platform delegate unchanged;
    // a team employee passes ONLY on an explicit orders.delete grant
    // at THIS order's vendor (other activity = 403).
    await assertOwnerOrGrantedForVendor(this.ds, user, o.vendorId, ['orders.delete']);
    const orderNumber = o.orderNumber;
    const vendorId = o.vendorId;
    let courierId: string | null = null;
    // F32 DISCOVERY — products whose reserved stock this delete
    // returns (collected inside the transaction, notified after it
    // commits — a notification must never fire for a rolled-back
    // restore).
    const restocked: Array<{ id: string; oldStock: number; available: boolean }> = [];
    await this.ds.transaction(async (tx) => {
      // Fix round 21 (Z3): restore the reserved stock ONLY if the
      // cancel path has not already returned it — a cancelled order
      // carries stockRestored=true, and restoring again here would
      // double-count. A never-cancelled order (including one cancelled
      // before round 21, when cancel never restored) still restores.
      // Audit-arch: re-read the flag under the order row lock (the
      // pre-tx read `o` goes stale if a cancel restores concurrently
      // — that race double-restocked), aggregate per product, and
      // restock with atomic increments in global productId order.
      const lockedOrder = await tx.findOne(Order, {
        where: { id: orderId }, lock: { mode: 'pessimistic_write' },
      });
      if (lockedOrder && !lockedOrder.stockRestored) {
        const items = await tx.find(OrderItem, { where: { orderId } });
        const qtyByProduct = new Map<string, number>();
        for (const it of items) {
          if (it.quantityType === 'open') continue;
          qtyByProduct.set(it.productId, (qtyByProduct.get(it.productId) ?? 0) + it.quantity);
        }
        for (const productId of [...qtyByProduct.keys()].sort()) {
          const qty = qtyByProduct.get(productId)!;
          const rows: Array<{ stock: number; isAvailable: boolean }> = await tx.query(
            'UPDATE products SET stock = stock + $1 WHERE id = $2 RETURNING stock, "isAvailable"',
            [qty, productId],
          );
          if (rows.length) {
            restocked.push({ id: productId, oldStock: Number(rows[0].stock) - qty, available: rows[0].isAvailable });
          }
        }
      }
      const d = await tx.findOne(Delivery, { where: { orderId } });
      if (d) {
        // Fix round 14: a NEAR group shares ONE job — deleting one member
        // must not delete the job the other members still ride on.
        const members = (d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId])
          .filter((id) => id !== orderId);
        if (members.length) {
          d.groupOrderIds = members;
          d.orderId = members[0];
          await tx.save(d);
        } else {
          courierId = d?.courierId ?? null;
          await tx.delete(Delivery, { orderId });
        }
      } else if (o.deliveryGroupId) {
        // Non-anchor member: the job is anchored at a sibling order.
        const sibs = await tx.find(Order, { where: { deliveryGroupId: o.deliveryGroupId } });
        const sibIds = sibs.map((s) => s.id).filter((id) => id !== orderId);
        if (sibIds.length) {
          const ds = await tx.find(Delivery, { where: sibIds.map((id) => ({ orderId: id })) });
          const gd = ds.find((x) => (x.groupOrderIds ?? []).includes(orderId));
          if (gd) {
            gd.groupOrderIds = (gd.groupOrderIds ?? []).filter((id) => id !== orderId);
            await tx.save(gd);
          }
        }
      }
      await tx.delete(OrderItem, { orderId });
      await tx.delete(OrderStatusHistory, { orderId });
      await tx.delete(PaymentConfirmation, { orderId });
      await tx.delete(PaymentReceipt, { orderId });
      // جولة إصلاح تدقيق الأدوار (F18) — طلبات الاسترداد المرتبطة
      // بالطلب تبقى بعد حذفه (كانت R64 D2 تحذفها، فاختفت 3 طلبات
      // استرداد من القائمة وبقيت آثارها في سجل التدقيق فقط): المال
      // الذي طُلب استرداده أثر مالي يجب أن يبقى قابلًا للتتبع، ورقم
      // الطلب محفوظ في لقطة RefundRequest.orderNumber مع علامة
      // orderDeleted في العرض. أرصدة المحفظة الصادرة فعلًا تبقى
      // سطورًا في السجل ولا تُمس (كما قبل). وإشعارات الجرس التي
      // تشير إلى الطلب تُحذف (رابط ميت — مثلما تفعل deleteUser)،
      // بينما بقية الإشعارات التاريخية تبقى.
      await tx.query("DELETE FROM notifications WHERE data ->> 'orderId' = $1", [orderId]);
      // Fix round 14 (B1 cross-worker restore): OrderStatusHistory rows
      // carry a FK to orders (no cascade) — the round-14 group-delivery
      // rewrite of this method dropped the history delete, so deleting
      // an order 500s on the FK. Restored to the pre-round-14 behaviour.
      await tx.delete(OrderStatusHistory, { orderId });
      await tx.delete(Order, { id: orderId });
    });
    // After commit (the delivery row is gone): free the courier if idle.
    // Must run outside the transaction — inside it the delivery row is
    // still visible to the non-transactional repository.
    if (courierId) await this.freeCourierIfIdle(courierId);
    // F32 DISCOVERY — the stock this delete returned is a restock:
    // watchers of a sold-out product get their one notification.
    // Post-commit only (see `restocked` above); best-effort.
    for (const r of restocked) {
      try { await this.stockWatch.noteStockChange(r.id, r.oldStock, r.available); } catch { /* best effort */ }
    }
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'order.deleted', resourceType: 'order',
      resourceId: orderId, details: { orderNumber, vendorId },
    }));
    return { deleted: true, orderId, orderNumber };
  }

  /** Refund a paid order (admin only, `refunds.execute`).
   *  A refund is NEVER recorded before it is executed: this endpoint is the
   *  execution record itself (direct-payment refunds are manual transfers
   *  back to the customer, confirmed by the admin here). Idempotent on
   *  idempotencyKey — a replay returns the same refunded order.
   *  R2-D101 — الاسترداد الجزئي لا يلغي الطلب ولا يصفّر العمولة:
   *  الطلب يبقى بحالته (مؤكد/تحضير/مسلَّم) وpaymentStatus='paid'،
   *  وrefundAmount تراكمي، والعمولة في كل سطح على الصافي المحصّل
   *  (paid − مجموع الاستردادات المعتمدة) عبر orderMoney/SQL.
   *  جزئي متكرر مسموح حتى يبلغ التراكمي الإجمالي؛ عندها فقط
   *  يصير 'refunded' ويُلغى غير المسلَّم (والعمولة صفر). كل ذلك
   *  في معاملة واحدة تحت قفل كتابة على الطلب، فلا يتجاوز
   *  استردادان متزامنان السقف ولا تُضاف المحفظة مرتين. */
  async refundOrder(orderId: string, user: AuthedUser, amount?: number, reason?: string, idempotencyKey?: string) {
    if (idempotencyKey) {
      const prior = await this.idem.findOne({ where: { kind: 'refund', idempotencyKey } });
      if (prior) {
        if (prior.orderId !== orderId) throw new ConflictException('مفتاح عدم التكرار ده اتستخدم قبل كده لطلب تاني — ابدأ عملية جديدة.');
        return this.getOrder(orderId, user);
      }
    }
    // R55: a non-UUID orderId must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const APPROVED = ['approved', 'cash_pending_admin', 'settled_cash', 'settled_wallet', 'settled_customer', 'disputed'];
    let o!: Order;
    let refundAmount = 0;
    let cumulative = 0;
    let partial = false;
    let createdRequest: RefundRequest | null = null;
    let createdInput: { userId: string; vendorId: string; comp: RefundComputation; forceStatus: 'approved' } | null = null;
    try {
      await this.ds.transaction(async (em) => {
        const locked = await em.findOne(Order, {
          where: { id: orderId }, lock: { mode: 'pessimistic_write' },
        });
        if (!locked) throw new NotFoundException('الطلب غير موجود');
        o = locked;
        // R3-D203: COD المسلَّم محصَّل نقدًا عند الاستلام رغم بقاء
        // paymentStatus='pending_cod' بالتصميم والعمولة مستحقة —
        // قابل للاسترداد جزئيًا وكليًا كالأونلاين (محفظة + عمولة
        // على الصافي عبر orderMoney). غير المسلَّم لم يُحصَّل: لا
        // استرداد. الجزئي يبقي pending_cod كما هي (النقد لسه
        // بحوزة المندوب/التاجر) والكلي يصير refunded.
        if (!orderMoneyCollected(o)) {
          throw new BadRequestException(o.paymentStatus === 'pending_cod'
            ? 'الطلب ده مفيهوش مبلغ محصّل يتسترد — طلب الدفع عند الاستلام لسه ما اتسلّمش، والاسترداد بعد تحصيل الدفع بس.'
            : 'الطلب ده مفيهوش مبلغ محصّل يتسترد — الاسترداد للطلبات المدفوعة أو المسلّمة كاش بس.');
        }
        const collectedPaymentStatus = o.paymentStatus;
        // السقف المحصّل فعلًا (عربون الجزئي قبل التسليم) لا الإجمالي
        // — تدقيق فلوس 2026-12-15، توأم refundBooking.
        const total = orderCollectedAmount(o);
        const priorRows = await em.find(RefundRequest, { where: { orderId: o.id } });
        // استرداد العرض الجزئي قلّل إجمالي الطلب أصلًا — خصمه من
        // السقف تاني ياكل الباقي مرتين (إصلاح فلوس 1). يُحسب في
        // refundAmount التراكمي المعروض بس، لا في سقف الباقي.
        const priorApprovedAll = round2(priorRows
          .filter((r) => APPROVED.includes(r.status))
          .reduce((sum, r) => sum + Number(r.amount ?? 0), 0));
        const priorApproved = priorApprovedAll;
        const remaining = round2(total - priorApproved);
        // MoneyWF audit: explicit raw-body amount is piastre-exact
        // or rejected (same policy as commission cash-paid) —
        // 10.005 silently rounding to a 10.01 wallet credit pays
        // money nobody authorised. Omitted amount = full remaining.
        if (amount !== undefined && amount !== null
          && (!Number.isFinite(Number(amount))
            || fromPiasters(toPiasters(Number(amount))) !== Number(amount))) {
          throw new BadRequestException('مبلغ الاسترداد لازم يكون بالقرش (خانتين عشريتين كحد أقصى)');
        }
        refundAmount = round2(amount ?? remaining);
        if (!(refundAmount > 0) || refundAmount > remaining) {
          throw new BadRequestException(`مبلغ الاسترداد لازم يكون أكبر من صفر وما يزيدش عن الباقي القابل للاسترداد (${remaining} جنيه) — راجع المبلغ وحاول تاني.`);
        }
        cumulative = round2(priorApprovedAll + refundAmount);
        partial = round2(priorApproved + refundAmount) < total;
        o.refundAmount = cumulative;
        o.refundReason = reason ?? o.refundReason ?? undefined;
        o.refundedAt = new Date();
        if (!partial) {
          o.paymentStatus = 'refunded';
          if (o.status !== 'delivered') {
            o.status = 'cancelled';
            o.cancelReason = reason ?? 'Refunded';
            o.cancelledAt = new Date();
            // Ahmed 2026-12-09 — «مين اللي لغاه» يُسجَّل هنا أيضًا
            // (المالك منفّذ الاسترداد) عشان يظهر جنب الطلب مع السبب.
            o.cancelledBy = user.id;
          }
        }
        await em.save(Order, o);
        if (idempotencyKey) {
          await em.save(PaymentConfirmation, em.create(PaymentConfirmation, {
            kind: 'refund', orderId: o.id, idempotencyKey, actorId: user.id, amount: refundAmount,
          }));
        }
        await em.save(OrderStatusHistory, {
          orderId: o.id, status: o.status, changedBy: user.id,
          note: `Refunded ${refundAmount} EGP${partial ? ` (partial, cumulative ${cumulative})` : ''}${reason ? ` — ${reason}` : ''}`,
        });
        await em.save(AuditLog, em.create(AuditLog, {
          actorId: user.id, action: 'order.refunded', resourceType: 'order',
          resourceId: o.id,
          details: { amount: refundAmount, cumulative, partial, reason: reason ?? null },
        }));
        // Fix round 14 (notes 4–7/18) — a direct admin refund is also
        // a WALLET credit in the customer's refunds-only wallet. A
        // pending request for this order is approved by this same act
        // instead of duplicated; a prior APPROVED partial does not
        // block the next partial (allowAdditionalRefund, R2-D101).
        const pending = priorRows
          .filter((r) => r.status === 'pending')
          .sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt))[0];
        if (pending) {
          pending.status = 'approved';
          pending.amount = refundAmount;
          pending.reviewedBy = user.id;
          pending.reviewedAt = new Date();
          await em.save(RefundRequest, pending);
          await this.creditWalletForApproved(pending, user, em, { markRefunded: !partial });
        } else {
          const comp: RefundComputation = {
            amount: refundAmount, rule: 'admin_direct',
            ruleLabelAr: partial ? 'استرداد جزئي مباشر معتمد من الإدارة' : 'استرداد مباشر معتمد من الإدارة',
            deliveryFeeIncluded: this.feePaidOnline(o) > 0, hoursUntilAppointment: null,
          };
          const { request, created } = await this.createRefundRequestTx(em, {
            userId: o.userId, vendorId: o.vendorId!, kind: 'order', orderId: o.id,
            comp, reason, actorId: user.id, forceStatus: 'approved',
            allowAdditionalRefund: true,
          });
          if (!created) {
            // طلب حي مانع (متنازع/بانتظار إثبات كاش): لا ائتمان
            // مكرر ولا استرداد صامت — المعاملة كلها تتراجع.
            throw new ConflictException('يوجد طلب استرداد حي على هذا الطلب — حسمه أولًا قبل استرداد إضافي');
          }
          createdRequest = request;
          createdInput = { userId: o.userId, vendorId: o.vendorId!, comp, forceStatus: 'approved' };
          await this.creditWalletForApproved(request, user, em, { markRefunded: !partial });
        }
        // creditWalletForApproved (الكلي) يكتب refundAmount بمبلغ
        // هذا الاسترداد وحده — التراكمي هو الحقيقة عند التكرار.
        const fresh = await em.findOne(Order, { where: { id: o.id } });
        if (fresh) {
          fresh.refundAmount = cumulative;
          // الجزئي يبقي حالة التحصيل الأصلية: paid للأونلاين
          // وpending_cod لـ COD المسلَّم (R3-D203).
          if (partial) fresh.paymentStatus = collectedPaymentStatus;
          await em.save(Order, fresh);
          o = fresh;
        }
      });
    } catch (e) {
      if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505' && idempotencyKey) {
        return this.getOrder(orderId, user);
      }
      throw e;
    }
    if (createdRequest && createdInput) {
      await this.notifyRefundCreated(createdRequest, createdInput);
    }
    // Fix round 21 (Z3): a FULL direct admin refund that cancels a
    // non-delivered paid order returns its reserved stock too.
    // Partial refunds keep the order (and its stock) alive;
    // delivered orders keep their stock consumed.
    if (!partial && o.status === 'cancelled') await this.restoreOrderStock(o);
    const _r15mn = await this.merchantNameOf(o.vendorId);
    await this.notify(o.userId, 'refund', 'تم اعتماد الاسترداد', `اعتُمد استرداد ${partial ? 'جزئي ' : ''}${refundAmount} جنيه للطلب ${o.orderNumber} من «${_r15mn ?? 'النشاط'}» — راجعه في «محفظتي»`, { orderId: o.id, merchantName: _r15mn, vendorId: o.vendorId });
    const _drV = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    if (_drV) {
      const _drCn = await this.customerNameOf(o.userId);
      await this.notify(_drV.ownerId, 'refund', 'استرداد مباشر من نشاطك', `اعتُمد استرداد ${partial ? 'جزئي ' : ''}مباشر ${refundAmount} جنيه للطلب ${o.orderNumber} لـ«${_drCn ?? 'عميل'}» — سيُخصم من تسويتك القادمة${partial ? ' والطلب باقٍ كما هو' : ''}`, { orderId: o.id, customerId: o.userId, customerName: _drCn, merchantName: _r15mn, vendorId: o.vendorId });
      await this.notifyRefundTeam(_drV.id, 'استرداد مباشر من نشاطك',
        `اعتُمد استرداد مباشر ${refundAmount} جنيه للطلب ${o.orderNumber} في نشاط «${_drV.nameAr}»`,
        { orderId: o.id, customerId: o.userId }, user.id);
    }
    return this.presentOrderLoaded(o);
  }

  // ---------------- PAYMENT RECEIPTS (fix round 14, notes 1 + 21 + 31) ----------------
  // The receipt flow is the ONLY customer payment-confirmation path:
  // the customer transfers the money himself to the vendor's
  // registered details (wallet / InstaPay / bank — no gateway), then
  // submits {method, receiptNumber, amount}. The vendor sees the
  // customer name + phone + amount + receipt number + method, and
  // confirms receipt (preparation/delivery starts) or rejects it.
  // The old «أكدت التحويل» / «أكدت الحجز» buttons are gone from the
  // frontend; POST /bookings/:id/mark-paid is wired to the same flow
  // (fix round 15, R-30: it requires + records the receipt number).
  // Fix round 15 (R-06): an order whose refund credit covered the
  // whole total (amountDueOnline == 0) is auto-confirmed at creation
  // — there is no transfer and no receipt to wait for — and a
  // zero-amount receipt is accepted for pre-fix stuck orders.
  /** What the customer still has to transfer online for this order:
   *  the online total minus any refund wallet credit already applied
   *  to it (round 14, notes 4–7). Normally the credit is 0, so this
   *  is exactly `total` — the delivery fee is NEVER in it (note 31:
   *  the fee is cash on delivery). */
  private onlinePayableForOrder(o: Order): number {
    // Design216 ease (c): a split order's receipt is the DEPOSIT
    // (amountDueNow), not the full total; legacy rows keep total.
    const due = o.paymentModeSnapshot ? Number(o.amountDueNow ?? 0) : Number(o.total);
    return round2(due - Number(o.walletCreditApplied ?? 0));
  }

  /** Split policy snapshot with a real remaining balance. */
  private orderHasSplitBalance(o: Order): boolean {
    return (o.paymentModeSnapshot === 'split_online' || o.paymentModeSnapshot === 'split_cash')
      && Number(o.balanceDue ?? 0) > 0.005;
  }
  /** Second stage: deposit confirmed, online balance still owed. */
  private orderBalanceReceiptStage(o: Order): boolean {
    return o.paymentModeSnapshot === 'split_online' && o.balanceMethod === 'online'
      && Number(o.balanceDue ?? 0) > 0.005 && o.paymentStatus === 'partially_paid';
  }
  /** Payment status after a vendor-confirmed order receipt: deposit
   *  confirm -> partially_paid (balance still owed, never 'paid');
   *  balance confirm -> paid + balancePaidMethod/At recorded. */
  private stageOrderReceiptConfirm(o: Order): 'paid' | 'partially_paid' {
    if (this.orderBalanceReceiptStage(o)) {
      o.balancePaidMethod = 'online';
      if (!o.balancePaidAt) o.balancePaidAt = new Date();
      return 'paid';
    }
    if (this.orderHasSplitBalance(o)) return 'partially_paid';
    return 'paid';
  }

  // R60 — receipt number AND/OR receipt photo (Ahmed 2026-12-06):
  // the customer may send the transfer number, a photo of the
  // receipt, or both. `receiptNumber` is required-unless-photo; at
  // least one of the two is required or 400. A photo URL must be
  // URL-shaped and length-capped (a Supabase public URL is short;
  // 2048 leaves ample room and keeps the column out of abuse).
  private validateReceiptInput(b: { method?: unknown; receiptNumber?: unknown; amount?: unknown; receiptPhotoUrl?: unknown; ocrText?: unknown; ocrPayeeName?: unknown; ocrPayeeNumber?: unknown }, userId?: string) {
    if (!b || typeof b.method !== 'string' || !SUPPORTED_PAYMENT_METHODS.includes(b.method as PaymentMethod)) {
      throw new BadRequestException('طريقة الدفع غير مدعومة — اختر طريقة دفع صحيحة');
    }
    const receiptNumber = typeof b.receiptNumber === 'string' && b.receiptNumber.trim()
      ? b.receiptNumber.trim() : null;
    if (receiptNumber && receiptNumber.length > 64) {
      throw new BadRequestException('رقم الإيصال مطلوب (بحد أقصى 64 حرفًا)');
    }
    // Finance audit #2: '---' / short refs normalised to null and
    // skipped all dedup — a supplied number must be a real reference.
    if (receiptNumber && !isValidReceiptRef(receiptNumber)) {
      throw new BadRequestException(RECEIPT_REF_INVALID_AR);
    }
    // S4b — client-side OCR text (tesseract.js in the pay modal):
    // the raw text the browser read off the receipt photo (capped at
    // 4 KB — it is evidence for the payee check only, never trusted
    // for the reference number: the customer still types/confirms the
    // number, and uniqueness is enforced server-side from the number
    // itself). The OCR payee name/number ride along separately so the
    // server can run the recipient-name check without re-running OCR.
    const ocrText = typeof b.ocrText === 'string' ? b.ocrText.slice(0, 4000) : null;
    const ocrPayeeName = typeof b.ocrPayeeName === 'string' ? b.ocrPayeeName.trim().slice(0, 120) || null : null;
    const ocrPayeeNumber = typeof b.ocrPayeeNumber === 'string' ? b.ocrPayeeNumber.trim().slice(0, 64) || null : null;
    let receiptPhotoUrl: string | null = null;
    if (b.receiptPhotoUrl !== undefined && b.receiptPhotoUrl !== null && b.receiptPhotoUrl !== '') {
      if (typeof b.receiptPhotoUrl !== 'string' || !/^https?:\/\//.test(b.receiptPhotoUrl.trim())
        || b.receiptPhotoUrl.trim().length > 2048) {
        throw new BadRequestException('رابط صورة الإيصال يجب أن يكون رابطًا صحيحًا (بحد أقصى 2048 حرفًا)');
      }
      receiptPhotoUrl = b.receiptPhotoUrl.trim();
      // H1: a planted victim receipt URL must not sign on read-back.
      if (userId && !isOwnSensitivePhotoUrl(receiptPhotoUrl, userId)) {
        throw new BadRequestException(SENSITIVE_PHOTO_NOT_OWN_ERROR_AR);
      }
    }
    if (!receiptNumber && !receiptPhotoUrl) {
      throw new BadRequestException('رقم الإيصال أو صورة الإيصال مطلوبة — أرسل رقم التحويل أو صورة الإيصال أو الاثنين معًا');
    }
    // Fix round 15 (R-06) — amount 0 is allowed here: an order whose
    // refund credit covered the whole total has an online payable of
    // exactly 0 (a pre-fix stuck order is recovered by submitting that
    // zero receipt). The per-endpoint equality check below is the real
    // gate — the amount must equal the order/booking payable exactly,
    // so a 0 receipt on a payable > 0 still 400s.
    if (typeof b.amount !== 'number' || !Number.isFinite(b.amount) || b.amount < 0) {
      throw new BadRequestException('المبلغ يجب أن يكون رقمًا أكبر من أو يساوي صفر');
    }
    return { method: b.method as PaymentMethod, receiptNumber, receiptPhotoUrl, amount: b.amount, ocrText, ocrPayeeName, ocrPayeeNumber };
  }

  /** R60 — how a submitted receipt is described in notification
   *  bodies, so a photo-only receipt NEVER renders «إيصال رقم
   *  undefined». `phrase` fits «ودفع … من خلال <method>»; `paren`
   *  fits «(…)» after the amount in the admin copy. */
  private receiptEvidence(input: { receiptNumber: string | null; receiptPhotoUrl: string | null }): { phrase: string; paren: string } {
    if (input.receiptNumber && input.receiptPhotoUrl) {
      return { phrase: `بإيصال رقم ${input.receiptNumber} مع صورة الإيصال`, paren: `(إيصال رقم ${input.receiptNumber} + صورة)` };
    }
    if (input.receiptNumber) {
      return { phrase: `بإيصال رقم ${input.receiptNumber}`, paren: `(إيصال رقم ${input.receiptNumber})` };
    }
    return { phrase: 'بصورة الإيصال', paren: '(صورة إيصال)' };
  }

  /** F32-VENDOR — Arabic payment-method label for notification
   *  bodies: the vendor/owner copies used to render the raw code
   *  («من خلال vodafone_cash») in an otherwise Arabic sentence.
   *  Unknown codes fall back to the raw value, never blank. */
  // اسم طريقة الدفع بالعربي في نصوص الإشعارات (بدل الكود الإنجليزي).
  private paymentMethodAr(method: string | null | undefined): string {
    const labels: Record<string, string> = {
      cash_on_delivery: 'الدفع عند الاستلام',
      cash_on_site: 'نقدي في الموقع',
      vodafone_cash: 'فودافون كاش',
      etisalat_cash: 'اتصالات كاش',
      orange_cash: 'أورنج كاش',
      instapay: 'إنستاباي',
      bank_transfer: 'تحويل بنكي',
    };
    return labels[method ?? ''] ?? (method ?? '');
  }

  // S4 — per-method normalised receipt-number uniqueness (replaces
  // the R16 global check). The key is (paymentMethod, normalised
  // reference): «123 456» / «123-456» / «123456» are ONE number, and
  // the same digits under a DIFFERENT method are a DIFFERENT payment
  // (Ahmed: two identical numbers from Vodafone Cash and InstaPay
  // must never false-reject). A live (pending/confirmed) row for the
  // same key on ANY other record is a 409 DUPLICATE_RECEIPT_NUMBER
  // with a clear Arabic message. Rows for THIS record are not a
  // clash (same-record re-submit is idempotent, see the callers).
  // REJECTED rows: the number is freed FOR THE SAME CUSTOMER ONLY —
  // another customer may NEVER reuse a rejected number (the fraud
  // the rule exists for: a second customer re-proving with the first
  // customer's disproven number). Same key under a different method
  // does NOT reject — it returns { crossMethod: true } and the caller
  // stores the soft warning flag on the row («الرقم ده ظهر قبل كده
  // مع وسيلة دفع تانية — راجع الإيصال»). The DB backstop is the
  // partial unique index (method, receiptNumberNorm) WHERE status IN
  // ('pending','confirmed'); saveReceiptRow maps its 23505 to the
  // same clean 409 (it still races — two parallel submits can both
  // pass the SELECT before either INSERTs — so the index is what
  // makes the rule airtight).
  private async assertReceiptNumberFree(
    kind: 'order' | 'booking' | 'ad',
    recordId: string,
    receiptNumber: string,
    method: PaymentMethod,
    customerId: string,
  ): Promise<{ crossMethod: boolean }> {
    const norm = normalizeReceiptRef(receiptNumber);
    if (!norm) return { crossMethod: false };
    const rows = await this.receipts.find({ where: { receiptNumberNorm: norm } });
    const sameMethodLive = rows.find((r) => paymentMethodsCompatible(method, r.method) && r.status !== 'rejected'
      && ((kind === 'order' && r.orderId !== recordId)
        || (kind === 'booking' && r.bookingId !== recordId)
        || (kind === 'ad' && r.adId !== recordId)));
    if (sameMethodLive) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_NUMBER',
        message: 'رقم المرجع ده مستخدم قبل كده — كل عملية دفع ليها رقم مرجعي واحد مبيتكررش',
      });
    }
    // A rejected row under the same method frees the number ONLY for
    // the customer who owned that rejected submission.
    const rejectedSameMethod = rows.find((r) => paymentMethodsCompatible(method, r.method) && r.status === 'rejected'
      && ((kind === 'order' && r.orderId !== recordId)
        || (kind === 'booking' && r.bookingId !== recordId)
        || (kind === 'ad' && r.adId !== recordId)));
    if (rejectedSameMethod && rejectedSameMethod.userId !== customerId) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_NUMBER',
        message: 'رقم المرجع ده مستخدم قبل كده — كل عملية دفع ليها رقم مرجعي واحد مبيتكررش',
      });
    }
    // Soft warning: the number already lives under a DIFFERENT
    // method (live or rejected — the reviewer should still see it).
    const crossMethod = rows.some((r) => !paymentMethodsCompatible(method, r.method)
      && ((kind === 'order' && r.orderId !== recordId)
        || (kind === 'booking' && r.bookingId !== recordId)
        || (kind === 'ad' && r.adId !== recordId)));
    // R4-D409 — the same reference must not already evidence a
    // subscription/commission payment or a paid ad either (this
    // direction was missing: subscription-first then order was
    // accepted twice). Soft cross-method warning merges in.
    const cross = await assertPaymentReferenceFree(this.ds.manager, {
      method, receiptNumber, submitterId: customerId,
      tables: ['subscription', 'ad'],
    });
    return { crossMethod: crossMethod || cross.crossMethod };
  }

  // S4 — receipt-IMAGE dedup: the SHA-256 of the uploaded receipt
  // file must not match any live (pending/confirmed) receipt's hash,
  // across ALL methods — this catches the fraud even when the
  // customer edits the reference number. A rejected row frees the
  // image for the SAME customer only (same rule as the number).
  // The fetch FAILS OPEN: when the photo cannot be fetched (fake /
  // expired URL, storage down, non-public host) the hash is NULL and
  // the check is skipped — never block a paying customer on a fetch.
  // G3 (fix-s4-n1) — the fail-open is LOUD, not silent: the submit is
  // console-logged AND written to the audit log (action
  // 'receipt.photo_unfetchable', actor = the submitting customer) so
  // the owner can see a customer bypassing the image dedup with a
  // dead URL. Only the URL's HOST is logged — never the full URL
  // (a signed storage URL carries a token).
  private async checkReceiptPhotoHashFree(
    kind: 'order' | 'booking',
    recordId: string,
    photoUrl: string | null,
    customerId: string,
    hasValidNumber = false,
  ): Promise<string | null> {
    if (!photoUrl) return null;
    const bytes = await fetchReceiptPhotoBytes(photoUrl);
    if (!bytes) {
      let host = 'unparseable-url';
      try { host = new URL(photoUrl).host || 'unparseable-url'; } catch { /* keep the fallback */ }
      console.warn('[receipt-photo] unfetchable receipt photo — image dedup skipped (fail-open)', redactLogString(JSON.stringify({ kind, recordId, customerId, host }), 2000));
      await this.audit.save(this.audit.create({
        actorId: customerId, action: 'receipt.photo_unfetchable', resourceType: 'payment_receipt',
        resourceId: recordId, details: { kind, host },
      })).catch(() => undefined);
      // Finance audit #3 fail-closed: a dead photo URL with NO valid
      // receipt number is no evidence at all (one 404 link proved
      // every order). With a valid number the number dedup applies
      // and the vendor still reviews manually.
      if (!hasValidNumber) {
        throw new BadRequestException('صورة الإيصال مش بتفتح — ارفع الصورة تاني أو اكتب رقم التحويل');
      }
      return null;
    }
    const hash = sha256Hex(bytes);
    const rows = await this.receipts.find({ where: { receiptPhotoHash: hash } });
    const clash = rows.find((r) => r.status !== 'rejected'
      && ((kind === 'order' && r.orderId !== recordId)
        || (kind === 'booking' && r.bookingId !== recordId)));
    if (clash) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_PHOTO',
        message: 'صورة الإيصال دي مستخدمة قبل كده في تأكيد دفع تاني — كل عملية دفع ليها إيصالها الخاص',
      });
    }
    const rejected = rows.find((r) => r.status === 'rejected'
      && ((kind === 'order' && r.orderId !== recordId)
        || (kind === 'booking' && r.bookingId !== recordId)));
    if (rejected && rejected.userId !== customerId) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_PHOTO',
        message: 'صورة الإيصال دي مستخدمة قبل كده في تأكيد دفع تاني — كل عملية دفع ليها إيصالها الخاص',
      });
    }
    // Prio-money (2026-12-15) — cross-table photo dedup, the missing
    // direction: the dues side (people.checkDuesReceiptPhotoHash)
    // already checks payment_receipts, but an order/booking submit
    // never checked subscription_payment_receipts — a photo that
    // proved a subscription/commission payment could prove a
    // customer order payment too (one transfer, two settlements).
    // Same S4 semantics: live row blocks anyone; a rejected row
    // frees the image for its own submitter only.
    const subRepo = (this.ds as any)?.manager?.getRepository?.(SubscriptionPaymentReceipt);
    if (subRepo) {
      const subRows = await subRepo.find({ where: { receiptPhotoHash: hash } });
      const subClash = subRows.find((r: any) => r.status !== 'rejected'
        || r.submittedBy !== customerId);
      if (subClash) {
        throw new ConflictException({
          error: 'DUPLICATE_RECEIPT_PHOTO',
          message: 'صورة الإيصال دي مستخدمة قبل كده في تأكيد دفع تاني — كل عملية دفع ليها إيصالها الخاص',
        });
      }
    }
    return hash;
  }

  // S4b — payee check (warning only, NEVER a rejection): the OCR
  // read the recipient name/number off the receipt photo; compare
  // them with the vendor's REGISTERED payment details for this
  // method. A name mismatch (or a number that is not the vendor's
  // registered number for this method) sets a STRONG warning flag
  // on the row + a notification to the vendor and the owner — the
  // confirmation and the order proceed completely normally (Ahmed,
  // explicit: «لو مختلف ميرفضش الطلب لكن يدي تنبيه للتاجر») and the
  // vendor decides himself. When the vendor registered a number
  // WITHOUT a name (legacy row) the name check is skipped quietly
  // (no false warning); the vendor is nudged to complete the name.
  // Returns { mismatch, detail, nameMissing } — detail is
  // 'name_mismatch' | 'number_mismatch' | null.
  private async checkReceiptPayee(
    vendor: Vendor,
    method: PaymentMethod,
    ocr: { ocrText?: string | null; ocrPayeeName?: string | null; ocrPayeeNumber?: string | null },
  ): Promise<{ mismatch: boolean; detail: 'name_mismatch' | 'number_mismatch' | null; nameMissing: boolean }> {
    const registeredName = paymentDetailNameForMethod(method, vendor.paymentDetails, vendor.enabledPaymentMethods);
    const registered = paymentDetailForMethod(method, vendor.paymentDetails, vendor.enabledPaymentMethods);
    // G7 (fix-s4-n1) — the payee evidence comes from the SERVER-side
    // extraction of ocrText FIRST: ocrPayeeName/ocrPayeeNumber arrive
    // from the browser and a malicious client could send a matching
    // name to suppress the warning. The client-supplied fields are
    // only a fallback when there is no OCR text (or it yields
    // nothing). The warning stays advisory-only either way — no
    // security decision depends on it.
    const serverPayee = ocr.ocrText ? extractReceiptPayee(ocr.ocrText) : null;
    const payee = (serverPayee && (serverPayee.name || serverPayee.number))
      ? serverPayee
      : (ocr.ocrPayeeName || ocr.ocrPayeeNumber
        ? { name: ocr.ocrPayeeName ?? null, number: ocr.ocrPayeeNumber ?? null }
        : null);
    if (!payee || (!payee.name && !payee.number)) {
      return { mismatch: false, detail: null, nameMissing: !registeredName };
    }
    // The number, when OCR found one, must be the vendor's
    // registered number for this method (digits compared loosely:
    // strip non-digits; an InstaPay handle compares as text).
    if (payee.number && registered) {
      const digits = (s: string) => s.replace(/\D/g, '');
      const sameNumber = method === 'instapay'
        ? payee.number.trim().toLowerCase() === registered.value.trim().toLowerCase()
        : digits(payee.number) === digits(registered.value)
          || digits(payee.number).endsWith(digits(registered.value))
          || digits(registered.value).endsWith(digits(payee.number));
      if (!sameNumber) return { mismatch: true, detail: 'number_mismatch', nameMissing: !registeredName };
    }
    // The name, when OCR found one AND the vendor registered one:
    // fuzzy match (partial / initials across alphabets / common-name
    // transliteration — see receipt-antifraud.ts). No registered name
    // → skip quietly (legacy row, no false warning).
    if (payee.name && registeredName && !namesMatch(registeredName, payee.name)) {
      return { mismatch: true, detail: 'name_mismatch', nameMissing: false };
    }
    return { mismatch: false, detail: null, nameMissing: !registeredName };
  }

  // S4b — fake-receipt strike: the vendor rejected this customer's
  // confirmation AS FAKE (reasonCode 'fake'). 2 strikes → flagged
  // for the owner; 3rd → online payment locked (cash only) until the
  // owner reviews. Every strike is an audit row; the lock is an
  // audit row + owner notification + customer notification.
  private async recordFakeReceiptStrike(customerId: string, receipt: PaymentReceipt) {
    const customer = await this.users.findOne({ where: { id: customerId } });
    if (!customer) return;
    const strikes = (customer.receiptFraudStrikes ?? 0) + 1;
    await this.users.update({ id: customerId }, { receiptFraudStrikes: strikes });
    // The actor is the VENDOR's owner user (the one who rejected the
    // receipt as fake) — AuditLog actorId is a UUID; the vendor id
    // itself is a UUID too but points at vendors, not users, so the
    // audit list could not resolve it to a name.
    const vendor = await this.vendors.findOne({ where: { id: receipt.vendorId } });
    await this.audit.save(this.audit.create({
      actorId: vendor?.ownerId ?? undefined, action: 'customer.receipt_strike', resourceType: 'user',
      resourceId: customerId, details: { strikes, receiptId: receipt.id, orderId: receipt.orderId ?? null, bookingId: receipt.bookingId ?? null, receiptNumber: receipt.receiptNumber ?? null },
    }));
    if (strikes === FAKE_RECEIPT_FLAG_STRIKES) {
      await this.notifyAdmins('payment', 'عميل عليه مخالفتان في الإيصالات',
        `العميل «${customer.fullName}» (${customer.phone ?? ''}) اترفض له تأكيدا دفع كمزيّفين — راجع ملفه قبل ما يبعت تأكيد تالت`,
        { customerId, strikes, actionKind: 'customer_flagged' });
    }
    if (strikes >= FAKE_RECEIPT_LOCK_STRIKES) {
      await this.users.update({ id: customerId }, {
        onlinePayLocked: true, onlinePayLockedAt: new Date(),
        onlinePayLockReason: '3 تأكيدات دفع مرفوضة كمزيّفة',
      });
      await this.audit.save(this.audit.create({
        actorId: vendor?.ownerId ?? undefined, action: 'customer.online_pay_locked', resourceType: 'user',
        resourceId: customerId, details: { strikes, receiptId: receipt.id },
      }));
      await this.notifyAdmins('payment', 'تم قفل الدفع أونلاين لعميل',
        `العميل «${customer.fullName}» (${customer.phone ?? ''}) اتقفل عليه الدفع أونلاين بعد 3 تأكيدات مرفوضة كمزيّفة — الدفع كاش بس لحد ما تراجع`,
        { customerId, strikes, actionKind: 'customer_locked' });
      await this.notify(customerId, 'payment', 'الدفع أونلاين مقفول مؤقتًا',
        'اترفضت لك 3 تأكيدات دفع كمزيّفة، فالدفع أونلاين مقفول مؤقتًا — تقدر تدفع كاش بس لحد ما الإدارة تراجع حسابك', { actionKind: 'online_pay_locked' });
    }
  }

  // S4b — the owner's dispute verdict overturned a vendor rejection:
  // the vendor rejected a CORRECT confirmation. Count it (mirror of
  // the customer strikes); 2 → flagged for the owner. The actor is
  // the OWNER who resolved the dispute (a real user id — AuditLog
  // actorId is a UUID; the literal 'owner' 500'd GET /admin/audit-log
  // because listAudit looks the actor up in users by id).
  private async recordWrongfulRejectStrike(vendorId: string, receipt: PaymentReceipt, actorId: string) {
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) return;
    const strikes = (vendor.wrongfulRejectStrikes ?? 0) + 1;
    await this.vendors.update({ id: vendorId }, { wrongfulRejectStrikes: strikes });
    await this.audit.save(this.audit.create({
      actorId, action: 'vendor.wrongful_reject_strike', resourceType: 'vendor',
      resourceId: vendorId, details: { strikes, receiptId: receipt.id, orderId: receipt.orderId ?? null, bookingId: receipt.bookingId ?? null },
    }));
    if (strikes >= VENDOR_WRONGFUL_REJECT_FLAG_STRIKES) {
      await this.notifyAdmins('payment', 'تاجر بيرفض تأكيدات صحيحة',
        `النشاط «${vendor.nameAr}» اترفضت منه ${strikes} تأكيدات دفع صحيحة والمالك لغى الرفض — راجع النشاط`,
        { vendorId, strikes, actionKind: 'vendor_flagged' });
    }
  }

  // Fix round 35 (R15 duplicate pair) — the DB backstop's API contract.
  // The partial unique indexes on payment_receipts reject the loser's
  // INSERT when two submits race past the service checks (proven 9/12
  // burst rounds locally on the pre-index code). Without this mapping
  // that rejection surfaces as a bare 500; with it the client gets the
  // same clean 409 the service check returns, and the loser's
  // booking/order is untouched (the INSERT threw before any mirror
  // write). 23505 is Postgres "unique_violation". S4: two indexes now
  // — (method, receiptNumberNorm) and receiptPhotoHash — so the
  // constraint name decides which Arabic message the client gets.
  private async saveReceiptRow(row: PaymentReceipt): Promise<PaymentReceipt> {
    try {
      return await this.receipts.save(row);
    } catch (e) {
      const code = (e as { code?: string; driverError?: { code?: string } }).driverError?.code
        ?? (e as { code?: string }).code;
      if (e instanceof QueryFailedError && code === '23505') {
        const constraint = String((e as { constraint?: string }).constraint ?? '')
          || String((e as { driverError?: { constraint?: string } }).driverError?.constraint ?? '');
        if (constraint.includes('photo_hash')) {
          throw new ConflictException({
            error: 'DUPLICATE_RECEIPT_PHOTO',
            message: 'صورة الإيصال دي مستخدمة قبل كده في تأكيد دفع تاني — كل عملية دفع ليها إيصالها الخاص',
          });
        }
        throw new ConflictException({
          error: 'DUPLICATE_RECEIPT_NUMBER',
          message: 'رقم المرجع ده مستخدم قبل كده — كل عملية دفع ليها رقم مرجعي واحد مبيتكررش',
        });
      }
      throw e;
    }
  }

  /** Customer submits his payment receipt for an order. One PENDING
   *  receipt per order at a time (409 while one waits); after a
   *  rejection he may submit a corrected one. The amount must equal
   *  the online payable (total minus wallet credit) — the delivery
   *  fee is cash on delivery and is never part of it. Sets
   *  paymentStatus='receipt_submitted' + receiptStatus='pending' so
   *  the vendor knows to check and start preparation/delivery. */
  async submitOrderReceipt(orderId: string, user: AuthedUser, b: { method?: unknown; receiptNumber?: unknown; amount?: unknown; receiptPhotoUrl?: unknown }) {
    // R3 F1a (D116) — serialised per order AND per (method, reference).
    const norm = typeof b?.receiptNumber === 'string' ? normalizeReceiptRef(b.receiptNumber) : null;
    const keys = [`order:${orderId}`];
    if (norm) keys.push(receiptRefLockKey(norm));
    return runReceiptSerialized(keys,
      (contended) => this.submitOrderReceiptLocked(contended, orderId, user, b));
  }
  private async submitOrderReceiptLocked(contended: boolean, orderId: string, user: AuthedUser, b: { method?: unknown; receiptNumber?: unknown; amount?: unknown; receiptPhotoUrl?: unknown }) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');

    const input = this.validateReceiptInput(b, user.id);
    assertSupportedMethod(input.method);
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    if (o.userId !== user.id) throw new ForbiddenException('صاحب الطلب بس هو اللي يقدر يبعت إيصال دفعه.');
    if (o.status === 'cancelled') throw new BadRequestException('الطلب ده ملغي — مفيش إيصال يتبعت له.');
    if (o.paymentStatus === 'paid') throw new BadRequestException('الطلب ده مدفوع بالفعل — مفيش إيصال تاني يتبعت.');
    if (!o.paymentMethod) throw new BadRequestException('لسه ما اخترتش طريقة دفع للطلب ده — اختر طريقة الدفع الأول.');
    if (!DIRECT_PAYMENT_METHODS.includes(o.paymentMethod)) {
      throw new BadRequestException('الدفع عند الاستلام مفيهوش إيصال — ادفع كاش للمندوب عند التسليم.');
    }
    if (input.method !== o.paymentMethod) {
      throw new BadRequestException(`طريقة دفع الإيصال لازم تطابق طريقة دفع الطلب (${this.paymentMethodAr(o.paymentMethod)}) — راجع الطريقة وحاول تاني.`);
    }
    // S4b — a customer whose online payment is locked (3 fake-receipt
    // strikes) pays cash only; the server refuses any direct-method
    // receipt, not just the UI.
    const submitter = await this.users.findOne({ where: { id: user.id } });
    if (submitter?.onlinePayLocked) {
      throw new ForbiddenException('الدفع أونلاين مقفول مؤقتًا على حسابك — تقدر تدفع كاش بس لحد ما الإدارة تراجع حسابك');
    }
    // S4b — the method must be one the vendor actually HAS (a
    // registered number for it). The enabled list is NOT re-checked
    // here: the receipt method is already forced to equal the order's
    // own paymentMethod above, and R63 (g) requires an in-flight
    // order to survive a disable — the vendor may have switched the
    // method off after the order was placed, and the customer who
    // already paid to the stored number must still be able to send
    // his receipt. A method the vendor never registered still 400s.
    const orderVendor = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    if (orderVendor && !paymentDetailForMethod(input.method, orderVendor.paymentDetails, null)) {
      throw new BadRequestException('وسيلة الدفع دي مش مشغلة عند التاجر دلوقتي — اختار وسيلة تانية أو كلم التاجر');
    }
    const balanceStage = this.orderBalanceReceiptStage(o);
    const expected = balanceStage ? round2(Number(o.balanceDue)) : this.onlinePayableForOrder(o);
    if (Math.abs(input.amount - expected) > 0.005) {
      throw new BadRequestException(`مبلغ الإيصال لازم يساوي المبلغ المستحق أونلاين بالظبط (${expected} جنيه) — رسوم التوصيل (${Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0)} جنيه) كاش عند التسليم ومش من مبلغ التحويل.`);
    }
    const pending = await this.receipts.findOne({ where: { kind: 'order', orderId, status: 'pending' } });
    if (pending) {
      // Fix round 16 (F3) — idempotent re-submit: the customer
      // re-entering the SAME pending receipt (re-opened pay screen,
      // double tap) gets the existing pending receipt back — no second
      // row, no second notification. A DIFFERENT number while one waits
      // is still 409 (R14 rule, unchanged). R60: a photo-only pending
      // receipt has no number to key on, so its idempotency is keyed
      // by order id — any photo-only re-submit while one waits returns
      // the existing pending receipt. S4: the same-number test is
      // NORMALISED («123 456» re-submitted as «123456» is the same
      // receipt, not a second one).
      const sameNumber = !!input.receiptNumber && !!pending.receiptNumber
        && normalizeReceiptRef(input.receiptNumber) === normalizeReceiptRef(pending.receiptNumber);
      const samePhotoOnly = !input.receiptNumber && !pending.receiptNumber;
      // R3-D116 — a CONCURRENT duplicate submit is one acceptance +
      // Arabic 409s; only a sequential re-submit stays idempotent.
      if (sameNumber || samePhotoOnly) {
        if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.receiptAlreadySubmitted);
        return this.presentOrderLoaded(o);
      }
      throw new ConflictException('فيه إيصال مستني تأكيد صاحب النشاط للطلب ده بالفعل — استنى رده قبل ما تبعت إيصال تاني.');
    }
    // S4 — the number must not already evidence another order or
    // booking (pending or confirmed) under the SAME method; a
    // rejected number is freed for the SAME customer only. R60:
    // skipped when no number was supplied — a photo has no number to
    // clash on. The return value is the soft cross-method warning.
    let crossMethodDuplicate = false;
    if (input.receiptNumber) {
      ({ crossMethod: crossMethodDuplicate } = await this.assertReceiptNumberFree('order', o.id, input.receiptNumber, input.method, user.id));
    }
    // S4 — the receipt IMAGE must not already prove another live
    // payment (any method). Fail-open: a NULL hash (photo unfetchable)
    // skips the check, never blocks the customer.
    const receiptPhotoHash = await this.checkReceiptPhotoHashFree('order', o.id, input.receiptPhotoUrl, user.id, !!input.receiptNumber);
    // S4b — payee check (warning only): OCR recipient name/number
    // vs the vendor's registered details for this method.
    const payee = orderVendor
      ? await this.checkReceiptPayee(orderVendor, input.method, input)
      : { mismatch: false, detail: null, nameMissing: false };
    const customer = await this.users.findOne({ where: { id: user.id } });
    // Part-B (بند 3) — sender-vs-customer check (WARNING ONLY, never
    // a rejection): the OCR-read sender name on the receipt vs the
    // customer's account name, fuzzy (S4 namesMatch). No sender in
    // the OCR text → no warning.
    const sender = checkReceiptSenderName(customer?.fullName, input.ocrText);
    // R4-D409 — atomic cross-type claim immediately before the row.
    const orderRefClaim = input.receiptNumber
      ? await claimPaymentReference(this.ds.manager, {
          method: input.method, receiptNumber: input.receiptNumber,
          ownerId: user.id, kind: 'order', recordId: o.id,
        })
      : null;
    try {
    await this.saveReceiptRow(this.receipts.create({
      // الطلب المفتوح «اطلب أي حاجة» كاش بس ومرفوض فوق (حارس
      // DIRECT_PAYMENT_METHODS)؛ وهنا الطلب له تاجر لزامًا.
      kind: 'order', orderId: o.id, userId: user.id, vendorId: o.vendorId!,
      method: input.method, receiptNumber: input.receiptNumber ?? null,
      receiptNumberNorm: normalizeReceiptRef(input.receiptNumber),
      receiptPhotoUrl: input.receiptPhotoUrl ?? null, receiptPhotoHash,
      crossMethodDuplicate, payeeMismatch: payee.mismatch,
      payeeMismatchDetail: payee.detail,
      senderMismatch: sender.mismatch,
      senderMismatchDetail: sender.senderName,
      amount: input.amount, status: 'pending',
    }));
    } catch (e) { await orderRefClaim?.release(); throw e; }
    // R60: mirror the photo URL onto the order snapshot alongside the
    // number. A resubmit after a rejection OVERWRITES both fields —
    // a photo the vendor rejected is never left attached (`?? null`
    // clears it when the new submission carries no photo).
    o.receiptNumber = input.receiptNumber ?? null;
    o.receiptPhotoUrl = input.receiptPhotoUrl ?? null;
    o.receiptMethod = input.method;
    o.receiptAmount = input.amount;
    o.receiptStatus = 'pending';
    o.receiptSubmittedAt = new Date();
    // Balance receipt keeps partially_paid (deposit already confirmed).
    o.paymentStatus = balanceStage ? 'partially_paid' : 'receipt_submitted';
    await this.orders.save(o);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'order.receipt_submitted', resourceType: 'order',
      resourceId: o.id, details: { orderNumber: o.orderNumber, method: input.method, receiptNumber: input.receiptNumber, receiptNumberNorm: normalizeReceiptRef(input.receiptNumber), receiptPhotoUrl: input.receiptPhotoUrl ?? null, receiptPhotoHash, crossMethodDuplicate, payeeMismatch: payee.mismatch, payeeMismatchDetail: payee.detail, senderMismatch: sender.mismatch, senderMismatchDetail: sender.senderName, amount: input.amount, stage: balanceStage ? 'balance' : 'initial' },
    }));
    const evidence = this.receiptEvidence(input);
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    if (v) {
      // S4b — payee mismatch is a WARNING only: the vendor gets a
      // clear alert (badge in the pending row + this notification)
      // and decides himself; the order proceeds normally. The owner
      // gets the same alert. A missing registered name (legacy row)
      // is a quiet nudge inside the normal notification, never a
      // false warning.
      const payeeAlert = payee.mismatch
        ? ' — ⚠️ تنبيه: اسم/رقم المستلم في الإيصال مختلف عن بيانات الدفع المسجلة عندك — راجع الإيصال قبل ما تأكد'
        : '';
      // Part-B (بند 3): sender mismatch — warning only, same rule.
      const senderAlert = sender.mismatch
        ? ` — ⚠️ تنبيه: اسم المرسل في الإيصال «${sender.senderName}» مختلف عن اسم حساب العميل — راجع الإيصال قبل ما تأكد`
        : '';
      const nameNudge = !payee.mismatch && payee.nameMissing
        ? ' — ملاحظة: كمّل اسم صاحب الحساب في بيانات الدفع عشان النظام يقدر يطابق اسم المستلم في الإيصالات'
        : '';
      await this.notify(v.ownerId, 'payment', 'إيصال دفع جديد لطلب',
        `${titledCustomerNameStandalone(normalizeGender(customer?.gender), customer?.fullName)} (${customer?.phone ?? ''}) طلب ${o.orderNumber} بقيمة ${input.amount} جنيه ودفع ${evidence.phrase} من خلال ${this.paymentMethodAr(input.method)} — راجع الإيصال وأكّد الاستلام${payeeAlert}${senderAlert}${nameNudge}`,
        // F32 (notifs-matrix): the vendor's receipt notice MUST carry
        // amount + reference + method + customer name + phone in `data`
        // too, not just in the body — the bell / pending queue read data.
        { orderId: o.id, customerId: user.id, customerName: customer?.fullName ?? null, customerPhone: customer?.phone ?? null, customerTitle: titledCustomerName(normalizeGender(customer?.gender), customer?.fullName) || null, merchantName: v.nameAr, vendorId: v.id, amount: input.amount, method: input.method, receiptNumber: input.receiptNumber ?? null, receiptPhotoUrl: input.receiptPhotoUrl ?? null, payeeMismatch: payee.mismatch, payeeMismatchDetail: payee.detail, senderMismatch: sender.mismatch, senderMismatchDetail: sender.senderName, crossMethodDuplicate, actionKind: 'receipt_review' });
        // R4-D448 دلتا: موظف تأكيد الدفع يقرر بنفس حقائق الصاحب —
        // تحذيرات عدم تطابق المستلم/المرسل وازدواج الوسيلة وصورة
        // الإيصال في النص وdata، لصاحب orders.confirm_payment وحده.
        await this.notifyVendorTeamWithPerm(v, 'orders.confirm_payment', 'payment', 'إيصال دفع جديد لطلب', `إيصال دفع جديد للطلب ${o.orderNumber} من ${titledCustomerNameStandalone(normalizeGender(customer?.gender), customer?.fullName)} (${customer?.phone ?? ''}) بقيمة ${input.amount} جنيه من خلال ${this.paymentMethodAr(input.method)}${input.receiptNumber ? ` — إيصال ${input.receiptNumber}` : ''} في نشاط «${v.nameAr}» — راجع الإيصال وأكّد الاستلام${payeeAlert}${senderAlert}${crossMethodDuplicate ? ' — ⚠️ تنبيه: الرقم ده ظهر قبل كده مع وسيلة دفع تانية — راجع الإيصال قبل ما تأكد' : ''}`, { orderId: o.id, customerId: user.id, customerName: customer?.fullName ?? null, customerPhone: customer?.phone ?? null, customerTitle: titledCustomerName(normalizeGender(customer?.gender), customer?.fullName) || null, amount: input.amount, method: input.method, receiptNumber: input.receiptNumber ?? null, receiptPhotoUrl: input.receiptPhotoUrl ?? null, payeeMismatch: payee.mismatch, payeeMismatchDetail: payee.detail, senderMismatch: sender.mismatch, senderMismatchDetail: sender.senderName, crossMethodDuplicate, actionKind: 'receipt_review' });
      // Fix round 16 (R-33): the owner never saw payment receipts either.
      await this.notifyAdmins('payment', 'إيصال دفع جديد لطلب',
        `«${titledCustomerNameStandalone(normalizeGender(customer?.gender), customer?.fullName)}» أرسل إيصال دفع للطلب ${o.orderNumber} بقيمة ${input.amount} جنيه ${evidence.paren} — النشاط: «${v.nameAr}»${payee.mismatch ? ' — ⚠️ تنبيه: اسم/رقم المستلم في الإيصال مختلف عن بيانات الدفع المسجلة' : ''}${sender.mismatch ? ` — ⚠️ تنبيه: اسم المرسل في الإيصال «${sender.senderName}» مختلف عن اسم حساب العميل` : ''}${crossMethodDuplicate ? ' — الرقم ده ظهر قبل كده مع وسيلة دفع تانية — راجع الإيصال' : ''}`,
        { orderId: o.id, customerId: user.id, customerName: customer?.fullName ?? null, customerPhone: customer?.phone ?? null, customerTitle: titledCustomerName(normalizeGender(customer?.gender), customer?.fullName) || null, merchantName: v.nameAr, vendorId: v.id, receiptNumber: input.receiptNumber, receiptPhotoUrl: input.receiptPhotoUrl ?? null, amount: input.amount, method: input.method, payeeMismatch: payee.mismatch, payeeMismatchDetail: payee.detail, senderMismatch: sender.mismatch, senderMismatchDetail: sender.senderName, crossMethodDuplicate, actionKind: 'receipt_review' }, [v.ownerId]);
    }
    return this.presentOrderLoaded(o);
  }

  /** Customer submits his payment receipt for a booking. Bookings are
   *  prepaid-only, so the amount must equal totalPrice exactly and the
   *  method must match the booking's method. */
  /** الوضع الفعلي لحجز: لقطته وقت الإنشاء أولًا (تغيير التاجر
   *  لسياسته بعدها مبيغيّرش حجوزات قديمة)، وإلا وضع التاجر الحالي
   *  (حجوزات قديمة قبل الميزة لقطتها null). */
  private bookingPaymentMode(bk: Booking, vendor?: Vendor | null): VendorPaymentMode {
    if (bk.paymentMode && (VENDOR_PAYMENT_MODES as readonly string[]).includes(bk.paymentMode)) {
      return bk.paymentMode as VendorPaymentMode;
    }
    return vendorPaymentMode(vendor ?? null);
  }

  /** عربون التاجر للتقسيم (لقطة الحجز، وإلا الوضع الحالي للتاجر) —
   *  للأنواع اللي ملهاش عربون من نوعها بس (ملعب/مكان ألعاب/كشف/خدمة/درس).
   *  القاعة عربونها من المورد، والطاولة إجماليها هو العربون نفسه —
   *  فالـ helper ده بيرجع 0 ليهم. */
  private vendorDepositFor(bk: Booking, r: BookableResource | null, vendor?: Vendor | null): number {
    if (r?.type === 'hall' || r?.type === 'table') return 0;
    if (!isSplitPaymentMode(this.bookingPaymentMode(bk, vendor))) return 0;
    // R3-D206: العربون الفعلي مسقوف بإجمالي الحجز دائمًا.
    return cappedDepositAmount(bk.vendorDepositAmount ?? vendor?.depositAmount ?? 0, bk.totalPrice);
  }

  /** عربون القاعة الفعلي لحجز: لقطة الإنشاء (vendorDepositAmount)
   *  أولًا — تعديل عربون المورد بعد الحجز لا يغيّر مستحق حجز قائم.
   *  حجز قديم بلا لقطة يرجع لعربون المورد الحي كما كان. */
  private hallDepositFor(bk: Booking, r: BookableResource | null): number {
    return cappedDepositAmount(bk.vendorDepositAmount ?? r?.depositAmount ?? 0, bk.totalPrice);
  }

  /** R35-HALLS (D-02 staged deposit): the amount a hall booking
   *  currently accepts as a receipt. Stage 1 = the deposit
   *  (depositAmount, while depositPaid < depositAmount); stage 2 =
   *  the remaining balance (totalPrice - paidAmount). A hall with no
   *  deposit configured (depositAmount <= 0) takes the full total in
   *  one receipt, like every other booking. Non-hall bookings always
   *  expect the full total. Null when nothing is due anymore (fully
   *  paid). `r` is the booking's resource (null for service bookings
   *  — those are never halls). At the deposit stage the FULL total is
   *  also accepted (alsoAccepts): a customer may pay everything up
   *  front instead of the deposit — the legacy full-pay path (R15
   *  pay_booking) stays valid; the confirm tail settles depositPaid +
   *  paidAmount either way.
   *
   *  سياسة دفع التاجر (Ahmed 2026-12-08 20:24 + 20:29) — الوضع
   *  بييجي من التاجر (vendor.paymentMode، والافتراضي كله أونلاين):
   *  - cash_full: مفيش إيصال أونلاين أصلًا (الدفع كاش عند الحضور).
   *  - online_full: الإجمالي كاملًا؛ وسطر جزئي قديم مسجّل يترفض
   *    400 «راجع الإدارة» بدل ما نطالب بالإجمالي فوق الجزئي فيدفع
   *    العميل مرتين (الحارس ده من فرع fix-field-booking-fullpay —
   *    نحتفظ بيه).
   *  - split_cash / split_online: القاعة عربونها من المورد (منطق
   *    موجود)، والطاولة إجماليها هو العربون نفسه، وأي نوع تاني
   *    (ملعب/مكان ألعاب/كشف/خدمة/درس) عربونه من لقطة الحجز
   *    (vendorDepositAmount — من التاجر وقت الإنشاء). */
  private stagedReceiptExpectation(bk: Booking, r: BookableResource | null, vendor?: Vendor | null): { expected: number; stage: 'deposit' | 'balance' | 'full'; alsoAccepts?: number } | null {
    const total = Number(bk.totalPrice);
    const paid = Number(bk.paidAmount ?? 0);
    if (paid >= total - 0.005) return null;
    const mode: VendorPaymentMode = this.bookingPaymentMode(bk, vendor);
    // كله-كاش: مفيش إيصال أونلاين — الدفع كاش عند الحضور.
    if (mode === 'cash_full') {
      throw new BadRequestException('هذا الحجز كله كاش عند الحضور — مفيش إيصال أونلاين');
    }
    // حارس الدفع المزدوج (من الفرع القديم — نحتفظ بيه): تاجر
    // كامل-بس وفيه سطر جزئي قديم مسجّل → نرفض بدل ما نطالب
    // بالإجمالي كاملًا فوق الجزئي. submitBookingReceipt وmarkBookingPaid
    // الاتنين بيعدّوا من هنا.
    if (mode === 'online_full' && paid > 0 && paid < total - 0.005) {
      throw new BadRequestException('هذا الحجز مسجّل عليه دفعة جزئية قديمة — راجع الإدارة');
    }
    if (r?.type === 'hall') {
      // القاعة: التاجر الكامل-بس بياخد الإجمالي كاملًا (العربون
      // متجاوز)؛ التاجر المقسّط بياخد عربون المورد ثم الباقي.
      if (mode === 'online_full') return { expected: total, stage: 'full' };
      const deposit = this.hallDepositFor(bk, r);
      const depositPaid = Number(bk.depositPaid ?? 0);
      if (deposit > 0 && deposit < total - 0.005 && depositPaid < deposit - 0.005) {
        return { expected: deposit, stage: 'deposit', alsoAccepts: total };
      }
      // الباقي كاش عند الحضور (split_cash): مفيش إيصال أونلاين
      // للباقي — التاجر بيأكد استلام الكاش عند الحضور.
      if (bk.balanceMethod === 'cash_on_delivery') {
        throw new BadRequestException('الباقي كاش عند الحضور — مفيش إيصال أونلاين للباقي، التاجر بيأكد استلام الكاش عند الحضور');
      }
      return { expected: round2(total - paid), stage: 'balance' };
    }
    // الطاولة: إجماليها هو العربون نفسه — التقسيم مبيغيّرش حاجة.
    if (r?.type === 'table') return { expected: total, stage: 'full' };
    if (isSplitPaymentMode(mode)) {
      // عربون التاجر (لقطة الحجز — من التاجر وقت الإنشاء).
      const dep = this.vendorDepositFor(bk, r, vendor);
      if (dep >= 10 && dep < total - 0.005) {
        const depPaid = Number(bk.depositPaid ?? 0);
        if (depPaid < dep - 0.005) {
          return { expected: dep, stage: 'deposit', alsoAccepts: total };
        }
        // الباقي كاش عند الحضور (split_cash): مفيش إيصال أونلاين
        // للباقي — التاجر بيأكد استلام الكاش عند الحضور.
        if (bk.balanceMethod === 'cash_on_delivery') {
          throw new BadRequestException('الباقي كاش عند الحضور — مفيش إيصال أونلاين للباقي، التاجر بيأكد استلام الكاش عند الحضور');
        }
        return { expected: round2(total - paid), stage: 'balance' };
      }
      // عربون ناقص/تالف/أكبر من الإجمالي → نرجع للكامل (دفاع).
    }
    return { expected: total, stage: 'full' };
  }

  /** R35-HALLS (D-02): the shared tail of a vendor-confirmed booking
   *  receipt — moves the money the receipt evidences. paidAmount
   *  grows by the confirmed receipt; for halls the deposit portion
   *  lands in depositPaid; the booking CONFIRMS on the deposit
   *  receipt (status='confirmed'); paymentStatus is 'partially_paid'
   *  until the cumulative money reaches the total. Used by
   *  confirmBookingReceipt and its confirmBookingPayment alias.
   *
   *  سياسة دفع التاجر (Ahmed 2026-12-08 20:24 + 20:29): الإيصال
   *  الأونلاين بيتحسب في paidOnlineAmount (عشان التقارير تقسم
   *  المدفوع أونلاين/كاش)؛ والعربون بيتتبع في depositPaid للقاعة
   *  ولعربون التاجر. تاجر online_full مبيقبلش جزئي بعد التأكيد
   *  (الحارس ده بدل FULL_PAY الصلب من الفرع القديم)؛ وحجز
   *  cash_full مبيوصلش هنا أصلًا (مفيش إيصال — دفاع في العمق).
   *  لما إيصال الباقي يكمّل الدفع، بيتسجّل balancePaidMethod =
   *  'online' + balancePaidAt (لعمولة الموظف على كل دفعة). */
  private stageConfirmedReceipt(b: Booking, r: BookableResource | null, vendor?: Vendor | null) {
    // إصلاح فلوس (5) — «كان جزئيًا» تُشتق من المدفوع المؤكد قبل
    // هذا الإيصال، لا من paymentStatus: إرسال إيصال الباقي كان
    // يكتب 'receipt_submitted' فوق 'partially_paid' فتأكيد الباقي
    // ما يسجّلش balancePaidMethod/balancePaidAt، وتاريخ دفعة
    // الباقي وعمولة الموظف عليها يضيعوا (تتحسب بتاريخ العربون).
    const priorPaid = round2(Number(b.paidAmount ?? 0));
    const wasPartial = priorPaid > 0 && priorPaid < Number(b.totalPrice) - 0.005;
    const receipt = Number(b.receiptAmount ?? 0);
    b.paidAmount = round2(Number(b.paidAmount ?? 0) + receipt);
    // المدفوع أونلاين فعلًا (التقارير بتقسم بيه): كل إيصال مؤكد
    // أونلاين — ومجموع paidOnlineAmount + paidCashAmount = paidAmount.
    b.paidOnlineAmount = round2(Number(b.paidOnlineAmount ?? 0) + receipt);
    // تتبع العربون: قاعة (منطق موجود) أو عربون التاجر.
    const dep = r?.type === 'hall'
      ? this.hallDepositFor(b, r)
      : this.vendorDepositFor(b, r, vendor);
    if (dep > 0 && Number(b.depositPaid ?? 0) < dep) {
      b.depositPaid = Math.min(dep, round2(Number(b.depositPaid ?? 0) + receipt));
    }
    const mode: VendorPaymentMode = this.bookingPaymentMode(b, vendor);
    // حارس الكامل-بس: تاجر online_full + جزئي بعد التأكيد → 400.
    // الرمي قبل أي save فمفيش كتابة جزئية.
    if (mode === 'cash_full') {
      throw new BadRequestException('هذا الحجز كله كاش عند الحضور — مفيش إيصال أونلاين');
    }
    if (mode === 'online_full' && Number(b.paidAmount) < Number(b.totalPrice) - 0.005) {
      throw new BadRequestException('التاجر ده بيقبل الدفع الكامل أونلاين بس — مفيش دفع جزئي');
    }
    b.status = 'confirmed';
    b.paymentStatus = Number(b.paidAmount) >= Number(b.totalPrice) - 0.005 ? 'paid' : 'partially_paid';
    b.receiptStatus = 'confirmed';
    b.receiptConfirmedAt = new Date();
    if (!b.paidAt) b.paidAt = new Date();
    // إيصال الباقي كمّل الدفع: الباقي اتحصّل أونلاين — لحظته
    // بتتسجّل لعمولة الموظف على كل دفعة.
    if (wasPartial && b.paymentStatus === 'paid') {
      b.balancePaidMethod = 'online';
      if (!b.balancePaidAt) b.balancePaidAt = new Date();
    }
  }

  async submitBookingReceipt(bookingId: string, user: AuthedUser, b: { method?: unknown; receiptNumber?: unknown; amount?: unknown; receiptPhotoUrl?: unknown }) {
    const norm = typeof b?.receiptNumber === 'string' ? normalizeReceiptRef(b.receiptNumber) : null;
    const keys = [`booking:${bookingId}`];
    if (norm) keys.push(receiptRefLockKey(norm));
    return runReceiptSerialized(keys,
      (contended) => this.submitBookingReceiptLocked(contended, bookingId, user, b));
  }
  private async submitBookingReceiptLocked(contended: boolean, bookingId: string, user: AuthedUser, b: { method?: unknown; receiptNumber?: unknown; amount?: unknown; receiptPhotoUrl?: unknown }) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const input = this.validateReceiptInput(b, user.id);
    assertSupportedMethod(input.method);
    const bk = await this.bookings.findOne({ where: { id: bookingId } });
    if (!bk) throw new NotFoundException('الحجز غير موجود');
    if (bk.userId !== user.id) throw new ForbiddenException('صاحب الحجز بس هو اللي يقدر يبعت إيصال دفعه.');
    if (bk.status === 'cancelled') throw new BadRequestException('الحجز ده ملغي — مفيش إيصال يتبعت له.');
    if (bk.paymentStatus === 'paid') throw new BadRequestException('الحجز ده مدفوع بالفعل — مفيش إيصال تاني يتبعت.');
    if (input.method !== bk.paymentMethod) {
      throw new BadRequestException(`طريقة دفع الإيصال لازم تطابق طريقة دفع الحجز (${this.paymentMethodAr(bk.paymentMethod)}) — راجع الطريقة وحاول تاني.`);
    }
    // S4b — online-pay lock (3 fake-receipt strikes): cash only.
    const bkSubmitter = await this.users.findOne({ where: { id: user.id } });
    if (bkSubmitter?.onlinePayLocked) {
      throw new ForbiddenException('الدفع أونلاين مقفول مؤقتًا على حسابك — تقدر تدفع كاش بس لحد ما الإدارة تراجع حسابك');
    }
    // S4b — the method must be one the vendor actually HAS (a
    // registered number for it) — the enabled list is NOT re-checked
    // here, for the same in-flight reason as orders above (R63 (g):
    // a booking placed with a method that the vendor later disabled
    // must still accept its receipt).
    const bkVendorId = await this.vendorIdForBooking(bk);
    const bkVendor = bkVendorId ? await this.vendors.findOne({ where: { id: bkVendorId } }) : null;
    if (bkVendor && !paymentDetailForMethod(input.method, bkVendor.paymentDetails, null)) {
      throw new BadRequestException('وسيلة الدفع دي مش مشغلة عند التاجر دلوقتي — اختار وسيلة تانية أو كلم التاجر');
    }
    // R35-HALLS (D-02): a hall booking accepts the DEPOSIT receipt
    // first (amount == depositAmount), then the BALANCE receipt
    // (amount == totalPrice - paidAmount). At the deposit stage the
    // FULL total is also accepted (a customer may pay everything up
    // front). Anything else keeps the exact-amount rule.
    const bkResource = bk.resourceId ? await this.resources.findOne({ where: { id: bk.resourceId } }) : null;
    const staged = this.stagedReceiptExpectation(bk, bkResource, bkVendor);
    if (!staged) throw new BadRequestException('الحجز ده مدفوع بالكامل بالفعل — مفيش مبلغ تاني يتدفع.');
    const expected = staged.expected;
    const alsoOk = staged.alsoAccepts != null && Math.abs(input.amount - staged.alsoAccepts) <= 0.005;
    if (Math.abs(input.amount - expected) > 0.005 && !alsoOk) {
      throw new BadRequestException(
        staged.stage === 'deposit'
          ? `مبلغ إيصال العربون لازم يساوي عربون القاعة (${expected} جنيه) أو إجمالي الحجز بالكامل (${staged.alsoAccepts} جنيه)`
          : staged.stage === 'balance'
            ? `مبلغ إيصال الباقي لازم يساوي الرصيد المتبقي (${expected} جنيه)`
            : `مبلغ الإيصال لازم يساوي إجمالي الحجز (${expected} جنيه)`,
      );
    }
    const pending = await this.receipts.findOne({ where: { kind: 'booking', bookingId, status: 'pending' } });
    if (pending) {
      // Fix round 16 (F3) — idempotent re-submit, same rule as orders.
      // R60: photo-only idempotency is keyed by booking id (no number).
      // S4: the same-number test is NORMALISED.
      const sameNumber = !!input.receiptNumber && !!pending.receiptNumber
        && normalizeReceiptRef(input.receiptNumber) === normalizeReceiptRef(pending.receiptNumber);
      const samePhotoOnly = !input.receiptNumber && !pending.receiptNumber;
      if (sameNumber || samePhotoOnly) {
        if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.receiptAlreadySubmitted);
        return this.presentBookingLoaded(bk);
      }
      throw new ConflictException('فيه إيصال مستني تأكيد صاحب النشاط للحجز ده بالفعل — استنى رده قبل ما تبعت إيصال تاني.');
    }
    // S4 — per-method normalised uniqueness (rejected frees the number
    // for the SAME customer only) + soft cross-method warning + photo
    // hash dedup (any method) + payee check (warning only).
    let bkCrossMethodDuplicate = false;
    if (input.receiptNumber) {
      ({ crossMethod: bkCrossMethodDuplicate } = await this.assertReceiptNumberFree('booking', bk.id, input.receiptNumber, input.method, user.id));
    }
    const bkReceiptPhotoHash = await this.checkReceiptPhotoHashFree('booking', bk.id, input.receiptPhotoUrl, user.id, !!input.receiptNumber);
    const bkPayee = bkVendor
      ? await this.checkReceiptPayee(bkVendor, input.method, input)
      : { mismatch: false, detail: null, nameMissing: false };
    const vendorId = await this.vendorIdForBooking(bk);
    const customer = await this.users.findOne({ where: { id: user.id } });
    // Part-B (بند 3) — sender-vs-customer check (WARNING ONLY, never
    // a rejection): same rule as orders — see submitOrderReceipt.
    const bkSender = checkReceiptSenderName(customer?.fullName, input.ocrText);
    const bookingRefClaim = input.receiptNumber
      ? await claimPaymentReference(this.ds.manager, {
          method: input.method, receiptNumber: input.receiptNumber,
          ownerId: user.id, kind: 'booking', recordId: bk.id,
        })
      : null;
    try {
    await this.saveReceiptRow(this.receipts.create({
      kind: 'booking', bookingId: bk.id, userId: user.id, vendorId: vendorId ?? '',
      method: input.method, receiptNumber: input.receiptNumber ?? null,
      receiptNumberNorm: normalizeReceiptRef(input.receiptNumber),
      receiptPhotoUrl: input.receiptPhotoUrl ?? null, receiptPhotoHash: bkReceiptPhotoHash,
      crossMethodDuplicate: bkCrossMethodDuplicate, payeeMismatch: bkPayee.mismatch,
      payeeMismatchDetail: bkPayee.detail,
      senderMismatch: bkSender.mismatch,
      senderMismatchDetail: bkSender.senderName,
      amount: input.amount, status: 'pending',
    }));
    } catch (e) { await bookingRefClaim?.release(); throw e; }
    // R60: mirror the photo URL onto the booking snapshot; a resubmit
    // after a rejection overwrites it (`?? null` clears a rejected photo).
    bk.receiptNumber = input.receiptNumber ?? null;
    bk.receiptPhotoUrl = input.receiptPhotoUrl ?? null;
    bk.receiptMethod = input.method;
    bk.receiptAmount = input.amount;
    bk.receiptStatus = 'pending';
    bk.receiptSubmittedAt = new Date();
    // عربون مؤكد + إيصال باقي معلّق: الحالة partially_paid (المال
    // المؤكد ظاهر في التقارير) والإيصال المعلّق في receiptStatus —
    // لا نمسح الجزئي بـ receipt_submitted.
    bk.paymentStatus = Number(bk.paidAmount ?? 0) > 0 ? 'partially_paid' : 'receipt_submitted';
    await this.bookings.save(bk);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'booking.receipt_submitted', resourceType: 'booking',
      resourceId: bk.id, details: { bookingNumber: bk.bookingNumber, method: input.method, receiptNumber: input.receiptNumber, receiptNumberNorm: normalizeReceiptRef(input.receiptNumber), receiptPhotoUrl: input.receiptPhotoUrl ?? null, receiptPhotoHash: bkReceiptPhotoHash, crossMethodDuplicate: bkCrossMethodDuplicate, payeeMismatch: bkPayee.mismatch, payeeMismatchDetail: bkPayee.detail, senderMismatch: bkSender.mismatch, senderMismatchDetail: bkSender.senderName, amount: input.amount },
    }));
    const bkEvidence = this.receiptEvidence(input);
    if (vendorId) {
      const v = await this.vendors.findOne({ where: { id: vendorId } });
      if (v) {
        // S4b — payee mismatch: warning only (same rule as orders).
        const bkPayeeAlert = bkPayee.mismatch
          ? ' — ⚠️ تنبيه: اسم/رقم المستلم في الإيصال مختلف عن بيانات الدفع المسجلة عندك — راجع الإيصال قبل ما تأكد'
          : '';
        // Part-B (بند 3): sender mismatch — warning only, same rule.
        const bkSenderAlert = bkSender.mismatch
          ? ` — ⚠️ تنبيه: اسم المرسل في الإيصال «${bkSender.senderName}» مختلف عن اسم حساب العميل — راجع الإيصال قبل ما تأكد`
          : '';
        const bkNameNudge = !bkPayee.mismatch && bkPayee.nameMissing
          ? ' — ملاحظة: كمّل اسم صاحب الحساب في بيانات الدفع عشان النظام يقدر يطابق اسم المستلم في الإيصالات'
          : '';
        await this.notify(v.ownerId, 'payment', 'إيصال دفع جديد لحجز',
          `${titledCustomerNameStandalone(normalizeGender(customer?.gender), customer?.fullName)} (${customer?.phone ?? ''}) حجز ${bk.bookingNumber} بقيمة ${input.amount} جنيه ودفع ${bkEvidence.phrase} من خلال ${this.paymentMethodAr(input.method)} — راجع الإيصال وأكّد الاستلام${bkPayeeAlert}${bkSenderAlert}${bkNameNudge}`,
          // F32 (notifs-matrix): same payload rule as orders — amount +
          // reference + method + customer name + phone in `data` too.
          { bookingId: bk.id, customerId: user.id, customerName: customer?.fullName ?? null, customerPhone: customer?.phone ?? null, customerTitle: titledCustomerName(normalizeGender(customer?.gender), customer?.fullName) || null, merchantName: v.nameAr, vendorId: v.id, amount: input.amount, method: input.method, receiptNumber: input.receiptNumber ?? null, receiptPhotoUrl: input.receiptPhotoUrl ?? null, payeeMismatch: bkPayee.mismatch, payeeMismatchDetail: bkPayee.detail, senderMismatch: bkSender.mismatch, senderMismatchDetail: bkSender.senderName, crossMethodDuplicate: bkCrossMethodDuplicate, actionKind: 'receipt_review' });
          // R4-D448 دلتا: نفس حقائق الصاحب لموظف bookings.confirm_payment
          // وحده — تحذيرات عدم التطابق/ازدواج الوسيلة وصورة الإيصال.
          await this.notifyVendorTeamWithPerm(v, 'bookings.confirm_payment', 'payment', 'إيصال دفع جديد لحجز', `إيصال دفع جديد للحجز ${bk.bookingNumber} من ${titledCustomerNameStandalone(normalizeGender(customer?.gender), customer?.fullName)} (${customer?.phone ?? ''}) بقيمة ${input.amount} جنيه من خلال ${this.paymentMethodAr(input.method)}${input.receiptNumber ? ` — إيصال ${input.receiptNumber}` : ''} في نشاط «${v.nameAr}» — راجع الإيصال وأكّد الاستلام${bkPayeeAlert}${bkSenderAlert}${bkCrossMethodDuplicate ? ' — ⚠️ تنبيه: الرقم ده ظهر قبل كده مع وسيلة دفع تانية — راجع الإيصال قبل ما تأكد' : ''}`, { bookingId: bk.id, customerId: user.id, customerName: customer?.fullName ?? null, customerPhone: customer?.phone ?? null, customerTitle: titledCustomerName(normalizeGender(customer?.gender), customer?.fullName) || null, amount: input.amount, method: input.method, receiptNumber: input.receiptNumber ?? null, receiptPhotoUrl: input.receiptPhotoUrl ?? null, payeeMismatch: bkPayee.mismatch, payeeMismatchDetail: bkPayee.detail, senderMismatch: bkSender.mismatch, senderMismatchDetail: bkSender.senderName, crossMethodDuplicate: bkCrossMethodDuplicate, actionKind: 'receipt_review' });
        // Fix round 16 (R-33): the owner never saw booking receipts either.
        await this.notifyAdmins('payment', 'إيصال دفع جديد لحجز',
          `«${titledCustomerNameStandalone(normalizeGender(customer?.gender), customer?.fullName)}» أرسل إيصال دفع للحجز ${bk.bookingNumber} بقيمة ${input.amount} جنيه ${bkEvidence.paren} — النشاط: «${v.nameAr}»${bkPayee.mismatch ? ' — ⚠️ تنبيه: اسم/رقم المستلم في الإيصال مختلف عن بيانات الدفع المسجلة' : ''}${bkSender.mismatch ? ` — ⚠️ تنبيه: اسم المرسل في الإيصال «${bkSender.senderName}» مختلف عن اسم حساب العميل` : ''}${bkCrossMethodDuplicate ? ' — الرقم ده ظهر قبل كده مع وسيلة دفع تانية — راجع الإيصال' : ''}`,
          { bookingId: bk.id, customerId: user.id, customerName: customer?.fullName ?? null, customerPhone: customer?.phone ?? null, customerTitle: titledCustomerName(normalizeGender(customer?.gender), customer?.fullName) || null, merchantName: v.nameAr, vendorId: v.id, receiptNumber: input.receiptNumber, receiptPhotoUrl: input.receiptPhotoUrl ?? null, amount: input.amount, method: input.method, payeeMismatch: bkPayee.mismatch, payeeMismatchDetail: bkPayee.detail, senderMismatch: bkSender.mismatch, senderMismatchDetail: bkSender.senderName, crossMethodDuplicate: bkCrossMethodDuplicate, actionKind: 'receipt_review' }, [v.ownerId]);
      }
    }
    return this.presentBookingLoaded(bk);
  }

  /** Shared tail of a vendor-confirmed order payment: marks a pending
   *  receipt confirmed (when the confirm came through the receipt
   *  path), stamps the payment date, and puts the order into the
   *  courier pool via the shared group delivery (round 14). Used by
   *  confirmPayment (legacy direct confirm) and confirmOrderReceipt. */
  private async markOrderReceiptConfirmed(o: Order, user: AuthedUser, em?: EntityManager | null) {
    if (o.receiptStatus === 'pending') {
      o.receiptStatus = 'confirmed';
      o.receiptConfirmedAt = new Date();
      await this.moneyRepo(em ?? null, PaymentReceipt, this.receipts).update(
        { kind: 'order', orderId: o.id, status: 'pending' },
        { status: 'confirmed', confirmedBy: user.id, confirmedAt: new Date() },
      );
    }
  }

  /** Vendor confirms he RECEIVED the payment for a submitted receipt.
   *  Same effects as confirmPayment (confirmed + paid + delivery task
   *  in the pool + customer notified) plus the receipt is marked
   *  confirmed. Idempotent replay: an already-confirmed order returns
   *  as-is. */
  async confirmOrderReceipt(orderId: string, user: AuthedUser) {
    // R3 F1a (D114/D115/D301) — one winner, contended losers 409.
    return runReceiptSerialized([`order:${orderId}`],
      (contended) => this.confirmOrderReceiptLocked(contended, orderId, user));
  }
  private async confirmOrderReceiptLocked(contended: boolean, orderId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    const actorKind = await this.receiptActorKind(v, user, 'orders.confirm_payment');
    if (!v || !actorKind) {
      throw new ForbiddenException('صاحب النشاط بس هو اللي يقدر يأكد استلام الدفع.');
    }
    if (actorKind !== 'admin' && o.userId === user.id) {
      throw new ForbiddenException('مينفعش تأكد إيصال دفعك انت — لازم صاحب النشاط أو موظف تاني يراجعه');
    }
    // تجميد النشاط: تأكيد/رفض دفع جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, actorKind === 'admin');
    if (o.paymentStatus === 'paid' && o.receiptStatus === 'confirmed') {
      // R3 F1a — concurrent duplicate confirm: Arabic 409. A
      // sequential replay (nothing in flight) stays idempotent.
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyConfirmed);
      // Fix round 15 (R-30) — heal a legacy row whose receipt was
      // confirmed before the booking/order status flipped (the old
      // mark-paid path confirmed receipts without confirming the
      // booking); a paid + receipt-confirmed order is confirmed.
      if (o.status === 'awaiting_payment_confirmation') {
        o.status = 'confirmed';
        await this.orders.save(o);
      }
      // Prio-money heal: a crash after the confirm commit but
      // before createDeliveryForOrder left a paid+confirmed order
      // with no courier task and no retry path. Delivery creation
      // is idempotent (unique orderId; group-join returns the
      // existing job), so a sequential replay safely ensures it.
      if (o.status === 'confirmed') await this.createDeliveryForOrder(o, v);
      return this.presentOrderLoaded(o);
    }
    // Fix round 38 (Side finding C) — a cancelled (or otherwise
    // non-awaiting) order must never be resurrected by confirming its
    // still-pending receipt (cancel leaves receiptStatus 'pending'):
    // the status gate mirrors confirmPayment. Placed after the R15
    // heal branch above, so a paid + receipt-confirmed legacy row
    // that is still awaiting still heals to confirmed.
    // إصلاح فلوس (3): تأكيد إيصال طلب ملغي يسوّي الاسترداد
    // التكميلي بالمؤكد، والطلب يفضل ملغيًا.
    if (o.status === 'cancelled' && o.receiptStatus === 'pending') {
      await this.settleCancelledOrderReceipt(o, user);
      await this.notifyReceiptDecisionDual(v, user, actorKind, 'تم تأكيد إيصال دفع طلب ملغي',
        `أكّد إيصال دفع الطلب الملغي ${o.orderNumber} بقيمة ${Number(o.receiptAmount ?? o.total)} جنيه — اتعمل طلب استرداد بالمبلغ المؤكد`, { orderId: o.id, amount: Number(o.receiptAmount ?? o.total) });
      const freshCancelled = await this.orders.findOne({ where: { id: o.id } });
      return this.presentOrderLoaded(freshCancelled ?? o);
    }
    const balanceStage = this.orderBalanceReceiptStage(o);
    if (o.status !== 'awaiting_payment_confirmation' && !balanceStage) {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
      throw new BadRequestException('الطلب ده مش بانتظار تأكيد الدفع دلوقتي — راجع حالة الطلب.');
    }
    // Fix round 15 (R-30) — the gate is the pending receipt alone: a
    // booking declared paid via mark-paid carries paymentStatus 'paid'
    // with a PENDING receipt, and its receipt must be confirmable here.
    if (o.receiptStatus !== 'pending') {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
      throw new BadRequestException('مفيش إيصال معلّق للطلب ده.');
    }
    const priorStatus = o.status;
    o.status = balanceStage ? o.status : 'confirmed';
    o.paymentStatus = this.stageOrderReceiptConfirm(o);
    if (!o.paidAt) o.paidAt = new Date();
    // Prio-money: claim + receipt confirm + history + audit in ONE
    // transaction (delivery/notify after commit, healed on replay).
    const actorName = await this.auditActorName(user.id);
    await this.moneyTx(async (em) => {
      const orders = this.moneyRepo(em, Order, this.orders);
      // R3 F1a — conditional claim (multi-instance backstop).
      const claim = await orders.update(
        { id: o.id, status: priorStatus, receiptStatus: 'pending' },
        { status: o.status, paymentStatus: o.paymentStatus, paidAt: o.paidAt,
          ...(o.balancePaidMethod ? { balancePaidMethod: o.balancePaidMethod } : {}),
          ...(o.balancePaidAt ? { balancePaidAt: o.balancePaidAt } : {}) });
      if (!claim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
      await this.markOrderReceiptConfirmed(o, user, em);
      await orders.save(o);
      const history = {
        orderId: o.id, status: 'confirmed', changedBy: user.id,
        note: `Vendor confirmed receipt ${o.receiptNumber ?? ''} (${o.receiptMethod ?? ''}, ${o.receiptAmount ?? ''} EGP)`,
      };
      if (em) await em.save(OrderStatusHistory, history);
      else await this.orders.manager.save(OrderStatusHistory, history);
      const audit = this.moneyRepo(em, AuditLog, this.audit);
      await audit.save(audit.create({
        actorId: user.id, actorName,
        action: 'order.receipt_confirmed', resourceType: 'order',
        resourceId: o.id, resourceName: o.orderNumber,
        details: { orderNumber: o.orderNumber, receiptNumber: o.receiptNumber, method: o.receiptMethod, amount: Number(o.receiptAmount ?? o.total), stage: balanceStage ? 'balance' : 'initial', paymentStatus: o.paymentStatus, viaTeamMember: actorKind === 'team' },
      }));
    });
    await this.createDeliveryForOrder(o, v);
    // R60 (D2) — product orders: «استلم المبلغ وجاري تجهيز طلبك»
    // (same wording as the legacy confirmPayment alias above).
    await this.notify(o.userId, 'payment', 'تم تأكيد الدفع', `${(await this.vendorTitleOf(v)) ?? 'صاحب النشاط'} «${v.nameAr}» استلم مبلغ الطلب ${o.orderNumber} وجاري تجهيز طلبك`, { orderId: o.id, merchantName: v.nameAr, merchantTitle: await this.vendorTitleOf(v), vendorId: v.id });
    // F32 (notifs-matrix): receipt confirmed — the owner hears the
    // confirmation itself, not just the submission (see confirmPayment).
    await this.notifyAdmins('payment', 'تم تأكيد دفع طلب', `تم تأكيد دفع الطلب ${o.orderNumber} — العميل: «${(await this.customerNameOf(o.userId)) ?? ''}» — النشاط: «${v.nameAr}» — ${Number(o.receiptAmount ?? o.total)} جنيه`, { orderId: o.id, customerId: o.userId, customerName: await this.customerNameOf(o.userId), merchantName: v.nameAr, vendorId: v.id, amount: Number(o.receiptAmount ?? o.total), receiptNumber: o.receiptNumber ?? null, method: o.receiptMethod ?? null }, [v.ownerId]);
    await this.notifyReceiptDecisionDual(v, user, actorKind, 'تم تأكيد إيصال دفع',
      `أكّد إيصال دفع الطلب ${o.orderNumber} بقيمة ${Number(o.receiptAmount ?? o.total)} جنيه`, { orderId: o.id, amount: Number(o.receiptAmount ?? o.total) });
    const fresh = await this.orders.findOne({ where: { id: o.id } });
    return this.presentOrderLoaded(fresh ?? o);
  }

  /** Vendor rejects a submitted receipt (wrong number / wrong amount /
   *  money not received). The receipt is marked rejected, the order
   *  goes back to awaiting_payment_confirmation so the customer can
   *  submit a corrected receipt, and the customer is notified.
   *  S4b — `reasonCode` is the structured reason: 'fake' (the receipt
   *  is forged / someone else's — counts a strike toward the
   *  customer's 2-flag / 3-lock rule), 'unclear' (unreadable photo),
   *  'wrong_amount', 'wrong_number', 'other'. Only 'fake' strikes. */
  async rejectOrderReceipt(orderId: string, user: AuthedUser, reason?: string, reasonCode?: string) {
    return runReceiptSerialized([`order:${orderId}`],
      (contended) => this.rejectOrderReceiptLocked(contended, orderId, user, reason, reasonCode));
  }
  private async rejectOrderReceiptLocked(contended: boolean, orderId: string, user: AuthedUser, reason?: string, reasonCode?: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
    const actorKind = await this.receiptActorKind(v, user, 'orders.confirm_payment');
    if (!v || !actorKind) {
      throw new ForbiddenException('صاحب النشاط بس هو اللي يقدر يرفض الإيصال.');
    }
    // تجميد النشاط: تأكيد/رفض دفع جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, actorKind === 'admin');
    // R38 — a receipt may only be rejected while the order is still
    // awaiting payment confirmation: rejecting on a cancelled (or
    // completed) order would flip its paymentStatus back to
    // awaiting_payment_confirmation and write a receipt_rejected audit
    // on a terminal record. Strict gate — orders have no staged-payment
    // flow. Mirrors confirmPayment (:1929).
    // إصلاح فلوس (3): رفض إيصال طلب ملغي مسموح لقفل الإيصال
    // المعلّق بلا استرداد (غير مؤكد) وبلا إحياء الطلب.
    const balanceStage = this.orderBalanceReceiptStage(o);
    if (o.status !== 'awaiting_payment_confirmation' && o.status !== 'cancelled' && !balanceStage) {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
      throw new BadRequestException('الطلب ده مش بانتظار تأكيد الدفع دلوقتي — راجع حالة الطلب.');
    }
    if (o.receiptStatus !== 'pending') {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
      throw new BadRequestException('مفيش إيصال معلّق للطلب ده.');
    }
    o.receiptStatus = 'rejected';
    // Rejected balance receipt: deposit stays confirmed, resubmit allowed.
    o.paymentStatus = balanceStage ? 'partially_paid' : 'awaiting_payment_confirmation';
    // R3 F1a — conditional claim: confirm-vs-reject has one winner.
    const claim = await this.orders.update(
      { id: o.id, status: o.status, receiptStatus: 'pending' },
      { receiptStatus: 'rejected', paymentStatus: o.paymentStatus });
    if (!claim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
    await this.receipts.update(
      { kind: 'order', orderId: o.id, status: 'pending' },
      reason ? { status: 'rejected', rejectReason: reason } : { status: 'rejected' },
    );
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'order.receipt_rejected', resourceType: 'order',
      resourceId: o.id, resourceName: o.orderNumber, details: { orderNumber: o.orderNumber, receiptNumber: o.receiptNumber, reason: reason ?? null, reasonCode: reasonCode ?? null, stage: balanceStage ? 'balance' : 'initial', viaTeamMember: actorKind === 'team' },
    }));
    // S4b — a 'fake' rejection strikes the customer (2 = flagged,
    // 3 = online payment locked, cash only). Other reasons never
    // strike — an unclear photo is not fraud.
    if (reasonCode === 'fake') {
      const rejectedReceipt = await this.receipts.findOne({ where: { kind: 'order', orderId: o.id, status: 'rejected' }, order: { updatedAt: 'DESC' } });
      if (rejectedReceipt) await this.recordFakeReceiptStrike(o.userId, rejectedReceipt);
    }
    await this.notify(o.userId, 'payment', 'الإيصال مرفوض', `${(await this.vendorTitleOf(v)) ?? 'صاحب النشاط'} «${v.nameAr}» رفض إيصال الطلب ${o.orderNumber}${reason ? ` — ${reason}` : ''} — راجع رقم الإيصال والمبلغ وأرسل إيصالًا صحيحًا`, { orderId: o.id, merchantName: v.nameAr, merchantTitle: await this.vendorTitleOf(v), vendorId: v.id });
    // F32 (notifs-matrix): a rejected receipt is a money event the
    // owner must see too (the submission already notified him; the
    // rejection decides the order's fate and can start the S4 strike
    // chain). Skip the vendor owner when he is also an admin.
    await this.notifyAdmins('payment', 'تم رفض إيصال دفع', `رفض «${v.nameAr}» إيصال الطلب ${o.orderNumber}${reason ? ` — ${reason}` : ''} — العميل: «${(await this.customerNameOf(o.userId)) ?? ''}»`, { orderId: o.id, customerId: o.userId, customerName: await this.customerNameOf(o.userId), merchantName: v.nameAr, vendorId: v.id, reason: reason ?? null, reasonCode: reasonCode ?? null }, [v.ownerId]);
    await this.notifyReceiptDecisionDual(v, user, actorKind, 'تم رفض إيصال دفع',
      `رفض إيصال دفع الطلب ${o.orderNumber}${reason ? ` — ${reason}` : ''}`, { orderId: o.id, reason: reason ?? null });
    return this.presentOrderLoaded(o);
  }

  /** قرار منتج 6 (S4 G5) — إشارة التاجر اللي بيرفض مدفوعات صحيحة
   *  ظلمًا: معدل رفض قرارات الإيصالات لكل تاجر (مرفوض ÷ كل القرارات)
   *  مقابل وسيط المنصة. تاجر قراراته ≥ 5 ومعدل رفضه > ضعف الوسيط
   *  يتحط في قائمة مراجعة المالك — بلا عقوبة تلقائية ولا وقف تلقائي،
   *  المالك هو اللي يراجع ويقرر. القرارات من سجل التدقيق (كل تأكيد/
   *  رفض إيصال طلب أو حجز سطر فيه) فالعدد تاريخي كامل لا آخر حالة
   *  فقط. الوسيط 0 (محدش بيرفض) يعني أي معدل > 0 إشارة.
   *  Part-B D5: قرارات إيصالات الحجوزات (booking.receipt_*) كانت
   *  مستبعدة — رفض إيصال حجز فعلي لم يظهر في القائمة أبدًا. */
  async receiptRejectReview(user: AuthedUser) {
    await this.assertOwner(user, 'admin.reports');
    // Phase1A.2: scoped admin.reports holder sees ONLY his vendor.
    const scopeEff = await effectivePermissions(this.ds, user);
    const rows = await this.audit.find({
      where: { action: In(['order.receipt_confirmed', 'order.receipt_rejected', 'booking.receipt_confirmed', 'booking.receipt_rejected']) },
      order: { createdAt: 'DESC' },
    });
    const orderIds = [...new Set(rows.filter((r) => r.action.startsWith('order.')).map((r) => r.resourceId).filter((x): x is string => !!x))];
    const bookingIds = [...new Set(rows.filter((r) => r.action.startsWith('booking.')).map((r) => r.resourceId).filter((x): x is string => !!x))];
    const orders = orderIds.length
      ? await this.orders.find({ where: orderIds.map((id) => ({ id })) })
      : [];
    const bookings = bookingIds.length
      ? await this.bookings.find({ where: bookingIds.map((id) => ({ id })) })
      : [];
    const vendorByOrder = new Map(orders.map((o) => [o.id, o.vendorId]));
    const vendorByBooking = new Map<string, string>();
    for (const b of bookings) {
      const vid = await this.vendorIdForBooking(b);
      if (vid) vendorByBooking.set(b.id, vid);
    }
    const vendorIds = [...new Set([...orders.map((o) => o.vendorId), ...vendorByBooking.values()].filter((x): x is string => !!x))];
    const vendors = vendorIds.length
      ? await this.vendors.find({ where: vendorIds.map((id) => ({ id })) })
      : [];
    const vendorById = new Map(vendors.map((v) => [v.id, v]));
    const stats = new Map<string, { decisions: number; rejected: number; confirmed: number }>();
    for (const r of rows) {
      const vid = r.resourceId
        ? (r.action.startsWith('booking.') ? vendorByBooking.get(r.resourceId) : vendorByOrder.get(r.resourceId))
        : undefined;
      if (!vid) continue;
      const st = stats.get(vid) ?? { decisions: 0, rejected: 0, confirmed: 0 };
      st.decisions += 1;
      if (r.action === 'order.receipt_rejected' || r.action === 'booking.receipt_rejected') st.rejected += 1;
      else st.confirmed += 1;
      stats.set(vid, st);
    }
    if (scopeEff.scopeVendorId) {
      for (const vid of [...stats.keys()]) {
        if (vid !== scopeEff.scopeVendorId) stats.delete(vid);
      }
    }
    const rates = [...stats.values()].map((st) => st.rejected / st.decisions).sort((a, b) => a - b);
    const median = rates.length === 0
      ? 0
      : rates.length % 2 === 1
        ? rates[Math.floor(rates.length / 2)]
        : (rates[rates.length / 2 - 1] + rates[rates.length / 2]) / 2;
    const threshold = median * 2;
    const list = [...stats.entries()].map(([vendorId, st]) => {
      const rejectRate = st.decisions ? st.rejected / st.decisions : 0;
      return {
        vendorId,
        vendorName: vendorById.get(vendorId)?.nameAr ?? null,
        decisions: st.decisions,
        confirmed: st.confirmed,
        rejected: st.rejected,
        rejectRate: Math.round(rejectRate * 10000) / 100,
        flagged: st.decisions >= 5 && rejectRate > threshold,
      };
    }).sort((a, b) => b.rejectRate - a.rejectRate || b.decisions - a.decisions);
    return {
      median: Math.round(median * 10000) / 100,
      threshold: Math.round(threshold * 10000) / 100,
      flaggedCount: list.filter((x) => x.flagged).length,
      vendors: list,
    };
  }

  /** Vendor confirms he RECEIVED the payment for a submitted booking
   *  receipt — the booking becomes confirmed (preparation / the
   *  appointment starts). Idempotent replay returns as-is. */
  async confirmBookingReceipt(bookingId: string, user: AuthedUser) {
    // R3 F1a (D127/D402) — one winner, one notification set.
    return runReceiptSerialized([`booking:${bookingId}`],
      (contended) => this.confirmBookingReceiptLocked(contended, bookingId, user));
  }
  private async confirmBookingReceiptLocked(contended: boolean, bookingId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('الحجز غير موجود');
    const vendorId = await this.vendorIdForBooking(b);
    const v = vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null;
    const actorKind = await this.receiptActorKind(v, user, 'bookings.confirm_payment');
    await this.assertTeamResourceScope(user, v, 'bookings.confirm_payment', b.resourceId);
    if (!v || !actorKind) {
      throw new ForbiddenException('صاحب النشاط بس هو اللي يقدر يأكد استلام الدفع.');
    }
    if (actorKind !== 'admin' && b.userId === user.id) {
      throw new ForbiddenException('مينفعش تأكد إيصال دفعك انت — لازم صاحب النشاط أو موظف تاني يراجعه');
    }
    // تجميد النشاط: تأكيد/رفض دفع جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, actorKind === 'admin');
    if (b.paymentStatus === 'paid' && b.receiptStatus === 'confirmed') {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyConfirmed);
      // Fix round 15 (R-30) — heal a legacy row whose receipt was
      // confirmed before the booking status flipped (the old
      // mark-paid path confirmed receipts without confirming the
      // booking); a paid + receipt-confirmed booking is confirmed.
      if (b.status === 'awaiting_payment_confirmation') {
        b.status = 'confirmed';
        await this.bookings.save(b);
      }
      return this.presentBookingLoaded(b);
    }
    // Fix round 38 (Side finding C) — status gate, mirroring
    // confirmBookingPayment, PLUS the R35 hall staged-balance case:
    // confirming a receipt on a CANCELLED booking resurrected it to
    // confirmed/paid while its refund stayed pending (probed on
    // BK-MX7IJO80-WZR2). A live booking is confirmable while it is
    // awaiting payment confirmation, or while it is confirmed but
    // still owed money — a hall whose deposit was confirmed and whose
    // balance receipt is now pending (paymentStatus
    // 'receipt_submitted' after the balance submit, 'partially_paid'
    // before it). Terminal states (cancelled / completed) are never
    // confirmable. Placed after the R15 heal branch above, so a paid +
    // receipt-confirmed legacy row that is still awaiting still heals
    // to confirmed, and a mark-paid booking (paid + PENDING receipt,
    // still awaiting) still confirms.
    // إصلاح فلوس (3): تأكيد إيصال حجز ملغي يسوّي الاسترداد
    // التكميلي بالمؤكد، والحجز يفضل ملغيًا.
    if (b.status === 'cancelled' && b.receiptStatus === 'pending') {
      await this.settleCancelledBookingReceipt(b, user, v);
      await this.notifyReceiptDecisionDual(v, user, actorKind, 'تم تأكيد إيصال دفع حجز ملغي',
        `أكّد إيصال دفع الحجز الملغي ${b.bookingNumber} بقيمة ${Number(b.receiptAmount ?? b.totalPrice)} جنيه — اتعمل طلب استرداد بالمبلغ المؤكد`, { bookingId: b.id, amount: Number(b.receiptAmount ?? b.totalPrice) });
      const freshCancelled = await this.bookings.findOne({ where: { id: b.id } });
      return this.presentBookingLoaded(freshCancelled ?? b);
    }
    const bkConfirmable = b.status === 'awaiting_payment_confirmation'
      || (b.status === 'confirmed' && (b.paymentStatus === 'receipt_submitted' || b.paymentStatus === 'partially_paid'));
    if (!bkConfirmable) {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
      throw new BadRequestException('الحجز ده مش بانتظار تأكيد الدفع دلوقتي — راجع حالة الحجز.');
    }
    // Fix round 15 (R-30) — the gate is the pending receipt alone: a
    // booking declared paid via mark-paid carries paymentStatus 'paid'
    // with a PENDING receipt, and its receipt must be confirmable here.
    if (b.receiptStatus !== 'pending') {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
      throw new BadRequestException('مفيش إيصال معلّق للحجز ده.');
    }
    // R35-HALLS (D-02): staged deposit — the confirmed receipt moves
    // paidAmount/depositPaid and the booking confirms on the deposit.
    const crResource = b.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
    const crVendorId = await this.vendorIdForBooking(b);
    const crVendor = crVendorId ? await this.vendors.findOne({ where: { id: crVendorId } }) : null;
    this.stageConfirmedReceipt(b, crResource, crVendor);
    // R3 F1a — conditional claim on the pending receipt: the staged
    // money moves exactly once even across processes.
    const claim = await this.bookings.update(
      { id: b.id, receiptStatus: 'pending' },
      { status: b.status, paymentStatus: b.paymentStatus, receiptStatus: b.receiptStatus,
        receiptConfirmedAt: b.receiptConfirmedAt ?? undefined, paidAt: b.paidAt ?? undefined,
        paidAmount: b.paidAmount, paidOnlineAmount: b.paidOnlineAmount, depositPaid: b.depositPaid,
        ...(b.balancePaidMethod ? { balancePaidMethod: b.balancePaidMethod } : {}),
        ...(b.balancePaidAt ? { balancePaidAt: b.balancePaidAt } : {}) });
    if (!claim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
    await this.receipts.update(
      { kind: 'booking', bookingId: b.id, status: 'pending' },
      { status: 'confirmed', confirmedBy: user.id, confirmedAt: new Date() },
    );
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'booking.receipt_confirmed', resourceType: 'booking',
      resourceId: b.id, resourceName: b.bookingNumber,
      details: { bookingNumber: b.bookingNumber, receiptNumber: b.receiptNumber, method: b.receiptMethod, amount: Number(b.receiptAmount ?? b.totalPrice), viaTeamMember: actorKind === 'team' },
    }));
    // R60 (D2) — bookings are neutral: never «التجهيز والتوصيل» for
    // a doctor / field / hall — a booking is confirmed, not prepared.
    await this.notify(b.userId, 'booking', 'تم تأكيد الحجز', `${(await this.vendorTitleOf(v)) ?? 'صاحب النشاط'} «${v?.nameAr ?? 'النشاط'}» استلم المبلغ — حجزك ${b.bookingNumber} مؤكد`, { bookingId: b.id, merchantName: v?.nameAr ?? null, merchantTitle: await this.vendorTitleOf(v), vendorId: vendorId ?? null });
    // F32 (notifs-matrix): receipt confirmed — the owner hears the
    // confirmation itself, not just the submission (see confirmPayment).
    await this.notifyAdmins('booking', 'تم تأكيد دفع حجز', `تم تأكيد دفع الحجز ${b.bookingNumber} — العميل: «${(await this.customerNameOf(b.userId)) ?? ''}» — النشاط: «${v?.nameAr ?? ''}» — ${Number(b.receiptAmount ?? b.totalPrice)} جنيه`, { bookingId: b.id, customerId: b.userId, customerName: await this.customerNameOf(b.userId), merchantName: v?.nameAr ?? null, vendorId: vendorId ?? null, amount: Number(b.receiptAmount ?? b.totalPrice), receiptNumber: b.receiptNumber ?? null, method: b.receiptMethod ?? null }, v ? [v.ownerId] : []);
    await this.notifyReceiptDecisionDual(v, user, actorKind, 'تم تأكيد إيصال دفع حجز',
      `أكّد إيصال دفع الحجز ${b.bookingNumber} بقيمة ${Number(b.receiptAmount ?? b.totalPrice)} جنيه`, { bookingId: b.id, amount: Number(b.receiptAmount ?? b.totalPrice) });
    return this.presentBookingLoaded(b);
  }

  /** Vendor rejects a submitted booking receipt — the booking goes
   *  back to awaiting_payment_confirmation for a corrected receipt.
   *  S4b — `reasonCode` 'fake' counts a strike (see
   *  rejectOrderReceipt). */
  async rejectBookingReceipt(bookingId: string, user: AuthedUser, reason?: string, reasonCode?: string) {
    return runReceiptSerialized([`booking:${bookingId}`],
      (contended) => this.rejectBookingReceiptLocked(contended, bookingId, user, reason, reasonCode));
  }
  private async rejectBookingReceiptLocked(contended: boolean, bookingId: string, user: AuthedUser, reason?: string, reasonCode?: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('الحجز غير موجود');
    const vendorId = await this.vendorIdForBooking(b);
    const v = vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null;
    const actorKind = await this.receiptActorKind(v, user, 'bookings.confirm_payment');
    await this.assertTeamResourceScope(user, v, 'bookings.confirm_payment', b.resourceId);
    if (!v || !actorKind) {
      throw new ForbiddenException('صاحب النشاط بس هو اللي يقدر يرفض الإيصال.');
    }
    // تجميد النشاط: تأكيد/رفض دفع جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, actorKind === 'admin');
    // R38 — same gate shape as confirmBookingReceipt's refined gate
    // (R38 Side finding C): awaiting, or confirmed-but-still-owed —
    // the R35 hall staged case, where the deposit confirm moved the
    // booking to confirmed/partially_paid and a wrong balance receipt
    // must still be rejectable so the customer can resubmit it.
    // Terminal states (cancelled/completed) are never rejectable:
    // rejecting there would flip paymentStatus back to
    // awaiting_payment_confirmation and write a receipt_rejected audit
    // on a dead record. The transition below is unchanged — a rejected
    // balance receipt returns the (still confirmed) booking to
    // awaiting_payment_confirmation with depositPaid/paidAmount intact,
    // and the balance resubmit + confirm round-trip closes it.
    // إصلاح فلوس (3): رفض إيصال حجز ملغي يقفل الإيصال المعلّق
    // بلا استرداد للجزء غير المؤكد؛ العربون المؤكد يفضل ظاهرًا
    // partially_paid واسترداده كما هو.
    if (!(b.status === 'awaiting_payment_confirmation' || b.status === 'cancelled' ||
      (b.status === 'confirmed' &&
        (b.paymentStatus === 'receipt_submitted' || b.paymentStatus === 'partially_paid')))) {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
      throw new BadRequestException('الحجز ده مش بانتظار تأكيد الدفع دلوقتي — راجع حالة الحجز.');
    }
    if (b.receiptStatus !== 'pending') {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
      throw new BadRequestException('مفيش إيصال معلّق للحجز ده.');
    }
    b.receiptStatus = 'rejected';
    b.paymentStatus = Number(b.paidAmount ?? 0) > 0
      ? 'partially_paid' : 'awaiting_payment_confirmation';
    const claim = await this.bookings.update(
      { id: b.id, receiptStatus: 'pending' },
      { receiptStatus: 'rejected', paymentStatus: b.paymentStatus });
    if (!claim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
    await this.receipts.update(
      { kind: 'booking', bookingId: b.id, status: 'pending' },
      reason ? { status: 'rejected', rejectReason: reason } : { status: 'rejected' },
    );
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'booking.receipt_rejected', resourceType: 'booking',
      resourceId: b.id, resourceName: b.bookingNumber, details: { bookingNumber: b.bookingNumber, receiptNumber: b.receiptNumber, reason: reason ?? null, reasonCode: reasonCode ?? null, viaTeamMember: actorKind === 'team' },
    }));
    // S4b — 'fake' rejection strikes the customer (2 = flagged,
    // 3 = online locked). Other reasons never strike.
    if (reasonCode === 'fake') {
      const rejectedReceipt = await this.receipts.findOne({ where: { kind: 'booking', bookingId: b.id, status: 'rejected' }, order: { updatedAt: 'DESC' } });
      if (rejectedReceipt) await this.recordFakeReceiptStrike(b.userId, rejectedReceipt);
    }
    await this.notify(b.userId, 'booking', 'الإيصال مرفوض', `${(await this.vendorTitleOf(v)) ?? 'صاحب النشاط'} «${v?.nameAr ?? 'النشاط'}» رفض إيصال الحجز ${b.bookingNumber}${reason ? ` — ${reason}` : ''} — راجع رقم الإيصال والمبلغ وأرسل إيصالًا صحيحًا`, { bookingId: b.id, merchantName: v?.nameAr ?? null, merchantTitle: await this.vendorTitleOf(v), vendorId: vendorId ?? null });
    // F32 (notifs-matrix): a rejected booking receipt is a money event
    // the owner must see too (see rejectOrderReceipt).
    await this.notifyAdmins('booking', 'تم رفض إيصال دفع', `رفض «${v?.nameAr ?? 'النشاط'}» إيصال الحجز ${b.bookingNumber}${reason ? ` — ${reason}` : ''} — العميل: «${(await this.customerNameOf(b.userId)) ?? ''}»`, { bookingId: b.id, customerId: b.userId, customerName: await this.customerNameOf(b.userId), merchantName: v?.nameAr ?? null, vendorId: vendorId ?? null, reason: reason ?? null, reasonCode: reasonCode ?? null }, v ? [v.ownerId] : []);
    await this.notifyReceiptDecisionDual(v, user, actorKind, 'تم رفض إيصال دفع حجز',
      `رفض إيصال دفع الحجز ${b.bookingNumber}${reason ? ` — ${reason}` : ''}`, { bookingId: b.id, reason: reason ?? null });
    return this.presentBookingLoaded(b);
  }

  /** Pending receipts for the vendor's own businesses (oldest first —
   *  the vendor acts on the oldest first). Each row carries exactly
   *  what note 1 requires: customer name + phone, amount, receipt
   *  number, method, plus the order/booking number and business name.
   *  Admin sees every pending receipt. */
  async listPendingReceipts(user: AuthedUser) {
    let vendorIds: string[] | null = null;
    // فكرة 1: موظف الإيصالات يشوف المعلّق عند نشاطه حسب نوعه —
    // orders.confirm_payment لإيصالات الطلبات و
    // bookings.confirm_payment لإيصالات الحجوزات، كلٌّ على حدة.
    const teamKinds = new Map<string, Set<string>>();
    const teamRowByVendor = new Map<string, VendorTeamMember>();
    if (user.role !== 'admin') {
      const mine = await this.vendors.find({ where: { ownerId: user.id } });
      vendorIds = mine.map((v) => v.id);
      const teamRows = await this.ds.getRepository(VendorTeamMember).find({
        where: { userId: user.id },
      });
      for (const row of teamRows) {
        if (!teamMembershipActive(row)) continue;
        const kinds = new Set<string>();
        if (await teamRowGrantsWithToggles(this.ds, row, 'orders.confirm_payment')) kinds.add('order');
        if (await teamRowGrantsWithToggles(this.ds, row, 'bookings.confirm_payment')) kinds.add('booking');
        if (kinds.size) {
          teamKinds.set(row.vendorId, kinds);
          teamRowByVendor.set(row.vendorId, row);
          if (!vendorIds.includes(row.vendorId)) vendorIds.push(row.vendorId);
        }
      }
      // Phase1A.2: scoped merchant employee — pending receipts of
      // HIS vendor, per confirm_payment kind in his custom role.
      const effPend = await effectivePermissions(this.ds, user);
      if (effPend.scopeVendorId) {
        const kinds = new Set<string>();
        if ((effPend.customRolePermissions ?? []).includes('orders.confirm_payment')) kinds.add('order');
        if ((effPend.customRolePermissions ?? []).includes('bookings.confirm_payment')) kinds.add('booking');
        if (kinds.size) {
          const prev = teamKinds.get(effPend.scopeVendorId) ?? new Set<string>();
          kinds.forEach((k) => prev.add(k));
          teamKinds.set(effPend.scopeVendorId, prev);
          if (!vendorIds.includes(effPend.scopeVendorId)) vendorIds.push(effPend.scopeVendorId);
        }
      }
      if (!vendorIds.length) return [];
    }
    const allRows = await this.receipts.find({
      where: vendorIds ? vendorIds.map((id) => ({ vendorId: id, status: 'pending' as const })) : { status: 'pending' as const },
      order: { createdAt: 'ASC' },
    });
    const ownedIds = new Set<string>();
    if (user.role !== 'admin') {
      const mine = await this.vendors.find({ where: { ownerId: user.id } });
      for (const v of mine) ownedIds.add(v.id);
    }
    const rows = user.role === 'admin' ? allRows : allRows.filter((r) =>
      ownedIds.has(r.vendorId) || (teamKinds.get(r.vendorId)?.has(r.kind) ?? false));
    if (!rows.length) return [];
    const uids = [...new Set(rows.map((r) => r.userId))];
    const users = await this.users.find({ where: uids.map((id) => ({ id })) });
    const byUid = new Map(users.map((u) => [u.id, u]));
    const vids = [...new Set(rows.map((r) => r.vendorId))];
    const vendors = await this.vendors.find({ where: vids.map((id) => ({ id })) });
    const byVid = new Map(vendors.map((v) => [v.id, v]));
    const orderIds = rows.filter((r) => r.kind === 'order' && r.orderId).map((r) => r.orderId!);
    const bookingIds = rows.filter((r) => r.kind === 'booking' && r.bookingId).map((r) => r.bookingId!);
    const orders = orderIds.length ? await this.orders.find({ where: orderIds.map((id) => ({ id })) }) : [];
    const bookings = bookingIds.length ? await this.bookings.find({ where: bookingIds.map((id) => ({ id })) }) : [];
    const byOid = new Map(orders.map((o) => [o.id, o]));
    const byBid = new Map(bookings.map((b) => [b.id, b]));
    // R45 (follow-up 1): the receipt's own order carries the
    // requester's delivery-contact phone on its chosen address —
    // the same fallback presentOrder uses (R44 phone-lines). Bookings
    // carry no address, so their fallback is the requester's default
    // address on file (loaded below, one query for the whole list).
    const oAddrIds = [...new Set(orders.map((o) => o.addressId).filter((x): x is string => !!x))];
    const oAddrs = oAddrIds.length ? await this.addresses.find({ where: oAddrIds.map((id) => ({ id })) }) : [];
    const byAddrId = new Map(oAddrs.map((a) => [a.id, a]));
    const custAddrs = uids.length ? await this.addresses.find({ where: uids.map((id) => ({ userId: id })) }) : [];
    const defaultAddrByUid = new Map<string, { phone?: string | null }>();
    for (const a of custAddrs) {
      const prev = defaultAddrByUid.get(a.userId);
      if (!prev || a.isDefault) defaultAddrByUid.set(a.userId, a);
    }
    const _mt = await this.vendorTitlesById([...vids]);
    // Clinic scope: a secretary scoped to named doctors sees only
    // those doctors' booking receipts (order receipts only when his
    // orders.confirm_payment scope is legacy/all). Owner/admin and
    // platform-employee access unchanged.
    const visibleRows = rows.filter((r) => {
      if (user.role === 'admin' || ownedIds.has(r.vendorId)) return true;
      const trow = teamRowByVendor.get(r.vendorId);
      if (!trow) return true; // scoped platform employee path
      if (r.kind === 'booking') {
        const b = r.bookingId ? byBid.get(r.bookingId) : undefined;
        return resourceScopeAllows(trow.resourceScopes,
          'bookings.confirm_payment', b?.resourceId ?? null);
      }
      return resourceScopeAllows(trow.resourceScopes,
        'orders.confirm_payment', null);
    });
    return visibleRows.map((r) => {
      const customer = byUid.get(r.userId);
      const o = r.orderId ? byOid.get(r.orderId) : undefined;
      const b = r.bookingId ? byBid.get(r.bookingId) : undefined;
      const oAddr = o?.addressId ? byAddrId.get(o.addressId) : undefined;
      return {
        id: r.id, kind: r.kind,
        orderId: r.orderId ?? null, bookingId: r.bookingId ?? null,
        orderNumber: o?.orderNumber ?? null, bookingNumber: b?.bookingNumber ?? null,
        vendorId: r.vendorId, vendorName: byVid.get(r.vendorId)?.nameAr ?? null,
        merchantTitle: _mt.get(r.vendorId) ?? null,
        customerId: r.userId,
        customerName: customer?.fullName ?? null,
        customerTitle: customer ? titledCustomerName(normalizeGender(customer.gender), customer.fullName) : null,
        // R45 (follow-up 1): email-only requesters have no account
        // phone — fall back to the receipt's own order address phone,
        // then the requester's default address phone, so the
        // «تحويلات بانتظار تأكيدي» tab always shows a «هاتف» line.
        // The account phone still wins when present.
        // R61 — the legacy placeholder counts as missing at every
        // step (realPhone): never show a fake number to the vendor.
        customerPhone: realPhone(customer?.phone) ?? realPhone(oAddr?.phone) ?? realPhone(defaultAddrByUid.get(r.userId)?.phone) ?? null,
        method: r.method, receiptNumber: r.receiptNumber,
        // R60 — the mapper is explicit, so the photo URL does NOT
        // ride along automatically (unlike presentOrder's spread).
        receiptPhotoUrl: r.receiptPhotoUrl ?? null,
        amount: Number(r.amount), status: r.status,
        submittedAt: r.createdAt,
        // S4 — soft warning: this number already appeared under a
        // DIFFERENT payment method (shown in the row itself).
        crossMethodDuplicate: r.crossMethodDuplicate ?? false,
        // S4b — STRONG warning: the OCR recipient name/number on the
        // receipt does not match the vendor's registered details
        // (warning only — the vendor decides; see checkReceiptPayee).
        payeeMismatch: r.payeeMismatch ?? false,
        payeeMismatchDetail: r.payeeMismatchDetail ?? null,
        // Part-B (بند 3) — sender warning: the OCR sender name on the
        // receipt does not fuzzy-match the customer's account name
        // (warning only — the order is never rejected for the name
        // alone; senderMismatchDetail is the OCR-read sender name).
        senderMismatch: r.senderMismatch ?? false,
        senderMismatchDetail: r.senderMismatchDetail ?? null,
        // S4b — 1-hour vendor reply deadline (Ahmed: «ساعة مش ٢٤»):
        // the deadline is submittedAt + 1h; `receiptEscalated` is
        // true once the hour passed with the receipt still pending
        // OR the sweep/manual task already escalated it (the guard
        // escalationNotifiedAt is set) — the daily task + manual
        // sweep notify the owner once.
        receiptDeadlineAt: escalationDeadline(r.createdAt),
        receiptEscalated: isReceiptEscalated(r.createdAt) || !!r.escalationNotifiedAt,
        escalationNotifiedAt: r.escalationNotifiedAt ?? null,
      };
    });
  }

  /** S4b — 1-hour vendor reply deadline (Ahmed: «ساعة مش ٢٤»).
   *  Finds every still-pending receipt whose hour has passed and
   *  which the owner has not been notified about yet, notifies the
   *  owner (once per receipt — escalationNotifiedAt is the guard),
   *  stamps the guard, and writes an audit row. The customer sees
   *  the same deadline on his order/booking (presentOrder /
   *  presentBooking carry receiptDeadlineAt + receiptEscalated).
   *  Called by the 15-minute interval task `escalate-stale-receipts`
   *  (main.ts, G2 fix-s4-n1 — NOT the daily job: the deadline is 1
   *  hour, so the sweep must run well inside the hour)
   *  /payments/admin/escalate-stale-receipts (the e2e test uses the
   *  sweep with a 0-hour threshold to prove the escalation without
   *  waiting an hour). Returns how many receipts were escalated. */
  async escalateStaleReceipts(olderThanHours = RECEIPT_ESCALATION_HOURS, user?: AuthedUser): Promise<{ escalated: number }> {
    // Owner or platform delegate when called through the HTTP
    // endpoint: vendors hold the confirm permissions in their base,
    // so the delegate check requires the codes from an unscoped
    // custom role (assertPlatformDelegate — same pattern as
    // resolveReceiptDispute). The daily task calls with no user and
    // stays unaffected.
    if (user) {
      await this.assertPlatformDelegate(user,
        ['orders.confirm_payment', 'bookings.confirm_payment'],
        'تشغيل تصعيد العمولات المتأخرة لمالك المنصة بس');
    }
    const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);
    // Finance audit #10: bounded, oldest-first batch — never load
    // every pending receipt into memory.
    const stale = await this.receipts.find({
      where: { status: 'pending', escalationNotifiedAt: IsNull(), createdAt: LessThan(cutoff) },
      order: { createdAt: 'ASC' }, take: 200,
    });
    let escalated = 0;
    let errors = 0;
    for (const r of stale) {
      // R1-team15 — مطالبة ذرّية قبل أي إشعار: كان الإشعار يسبق ختم
      // escalationNotifiedAt (تحديث غير مشروط بالمعرّف فقط)، فـ8
      // تشغيلات متزامنة (مؤقّت 15 دقيقة + زر المالك، أو نسختان)
      // صعّدت نفس الإيصال 8 مرات بـ8 أجراس، وإيصال تأكّد أثناء
      // الفحص كان يُصعَّد وهو لم يعد معلّقًا. الآن UPDATE مشروط
      // (pending + بلا ختم) يختار فائزًا واحدًا؛ الخاسر يتخطى بلا
      // أثر. فشل الإشعار بعد المطالبة يحرّر الختم فتُعاد المحاولة
      // في التشغيل التالي بدل ضياع التصعيد.
      const claimAt = new Date();
      const claim = await this.receipts.update(
        { id: r.id, status: 'pending', escalationNotifiedAt: IsNull() },
        { escalationNotifiedAt: claimAt });
      if (!claim.affected) continue;
      try {
      const vendor = await this.vendors.findOne({ where: { id: r.vendorId } });
      const customer = await this.users.findOne({ where: { id: r.userId } });
      const ref = r.orderId ?? r.bookingId ?? r.adId ?? r.id;
      await this.notifyAdmins('payment', 'تأكيد دفع متأخر — تصعيد',
        `إيصال دفع بقيمة ${Number(r.amount)} جنيه (${this.paymentMethodAr(r.method)}، رقم ${r.receiptNumber ?? 'بدون رقم'}) من «${customer?.fullName ?? 'عميل'}» للنشاط «${vendor?.nameAr ?? 'غير محدد'}» بقاله أكتر من ${olderThanHours} ساعة من غير تأكيد أو رفض — راجع التحويلات بانتظار تأكيدي`,
        { receiptId: r.id, orderId: r.orderId ?? null, bookingId: r.bookingId ?? null, vendorId: r.vendorId, customerId: r.userId, amount: Number(r.amount), actionKind: 'receipt_escalated' });
      if (vendor) {
        await this.notify(vendor.ownerId, 'payment', 'تأكيد الدفع اتصعّد للمالك',
          `إيصال الدفع بقيمة ${Number(r.amount)} جنيه للطلب/الحجز ${ref} عدى عليه ${olderThanHours} ساعة من غير رد منك واتصعّد للمالك — رد عليه بسرعة`,
          { receiptId: r.id, orderId: r.orderId ?? null, bookingId: r.bookingId ?? null, actionKind: 'receipt_escalated' });
      }
      // No actorId: this is a SYSTEM action (the daily sweep), not a
      // user's — AuditLog actorId is a UUID and 'system' 500'd
      // GET /admin/audit-log (listAudit looks the actor up in users).
      await this.audit.save(this.audit.create({
        action: 'receipt.escalated', resourceType: 'payment_receipt',
        resourceId: r.id, details: { orderId: r.orderId ?? null, bookingId: r.bookingId ?? null, vendorId: r.vendorId, customerId: r.userId, amount: Number(r.amount), olderThanHours },
      }));
      escalated++;
      } catch (e) {
        // Finance audit #10: one poison receipt must not stop the
        // sweep for everyone behind it.
        errors++;
        console.error(`[receipt-escalation] receipt ${r.id} failed:`, redactLogString(e instanceof Error ? e.message : String(e)));
        await this.receipts.update(
          { id: r.id, escalationNotifiedAt: claimAt },
          { escalationNotifiedAt: null }).catch(() => undefined);
      }
    }
    // Finance audit #10: subscription/commission dues receipts and
    // paid-ad receipts escalate too (audit row = once-guard, as
    // those tables carry no escalation stamp).
    try {
      const dues = await this.ds.getRepository(SubscriptionPaymentReceipt).find({
        where: { status: 'pending', createdAt: LessThan(cutoff) },
        order: { createdAt: 'ASC' }, take: 200,
      });
      const ads = await this.ds.getRepository(AdCampaign).find({
        where: { status: 'pending', createdAt: LessThan(cutoff) },
        order: { createdAt: 'ASC' }, take: 200,
      });
      const candidates = [
        ...dues.map((d) => ({ id: d.id, kind: d.kind === 'commission' ? 'إيصال عمولة' : 'إيصال اشتراك', amount: Number(d.amount), vendorId: d.vendorId })),
        ...ads.filter((a) => Number(a.paidAmount ?? 0) > 0 && a.receiptNumber)
          .map((a) => ({ id: a.id, kind: 'إيصال إعلان مدفوع', amount: Number(a.paidAmount), vendorId: a.vendorId ?? null })),
      ];
      for (const c of candidates) {
        try {
          const already = await this.audit.findOne({
            where: { action: 'receipt.escalated', resourceId: c.id },
          });
          if (already) continue;
          await this.notifyAdmins('payment', 'تأكيد دفع متأخر — تصعيد',
            `${c.kind} بقيمة ${c.amount} جنيه بقاله أكتر من ${olderThanHours} ساعة من غير تأكيد أو رفض — راجعه`,
            { receiptId: c.id, vendorId: c.vendorId, amount: c.amount, actionKind: 'receipt_escalated' });
          await this.audit.save(this.audit.create({
            action: 'receipt.escalated', resourceType: 'dues_or_ad_receipt',
            resourceId: c.id, details: { kind: c.kind, vendorId: c.vendorId, amount: c.amount, olderThanHours },
          }));
          escalated++;
        } catch (e) {
          errors++;
          console.error(`[receipt-escalation] ${c.id} failed:`, redactLogString(e instanceof Error ? e.message : String(e)));
        }
      }
    } catch (e) {
      errors++;
      console.error('[receipt-escalation] dues/ad sweep failed:', redactLogString(e instanceof Error ? e.message : String(e)));
    }
    return { escalated, errors } as { escalated: number };
  }

  // الطلبات المتأخرة بدون دفع (Ahmed 2026-12-09 09:58) — فحص دوري
  // كل 6 ساعات (مهمة فاصلة في المؤقّت الوحيد للتطبيق، مش مؤقّت
  // جديد — تُسجَّل في main.ts): طلب لم يُدفع منه شيء وفات يوم كامل
  // على موعده (إنشائه — لا موعد تنفيذ مجدول على الطلب اليوم) بلا
  // إلغاء، يتذكّر به العميل والتاجر والمالك والموظفون الحاملون
  // صلاحية إلغاء الطلبات المتأخرة، كل 6 ساعات لحد ما يتحل.
  // التذكير يقف فور الحل (الإلغاء/الدفع/الاكتمال يخرج الطلب من
  // قاعدة «متأخر» فلا يعود مرشحًا أصلًا). نفس شكل قاعدة انتهاء
  // الحجوزات غير المدفوعة بعد 24 ساعة: بلا إيصال معلّق، وCOD
  // مستثناة (طبيعتها الدفع عند التسليم). كل طلب يُعالَج وحده —
  // فشل طلب لا يوقف باقي الطلبات، والفشل يُجمَع في التقرير.
  async sweepStaleOrders(now: Date = new Date()): Promise<{ checked: number; stale: number; reminded: number; skipped: number; errors: string[] }> {
    const out = { checked: 0, stale: 0, reminded: 0, skipped: 0, errors: [] as string[] };
    const cutoff = new Date(now.getTime() - STALE_ORDER_HOURS * 3600 * 1000);
    const candidates = await this.orders.createQueryBuilder('o')
      .where(`o.status = 'awaiting_payment_confirmation'`)
      .andWhere(`o."paymentStatus" = 'awaiting_payment_confirmation'`)
      .andWhere(`(o."receiptStatus" IS NULL OR o."receiptStatus" <> 'pending')`)
      .andWhere(`o."createdAt" < :cutoff`, { cutoff })
      .getMany();
    out.checked = candidates.length;
    const staffIds = await this.staleOrderStaffUserIds();
    for (const o of candidates) {
      if (!isStaleOrderRow(o, now)) { out.skipped++; continue; }
      out.stale++;
      if (!staleReminderDue(o, now)) { out.skipped++; continue; }
      try {
        const count = Number(o.staleReminderCount ?? 0) + 1;
        const merchant = await this.merchantNameOf(o.vendorId);
        const customer = await this.customerNameOf(o.userId);
        const due = dayStr(o.createdAt) ?? '';
        const data = { orderId: o.id, orderNumber: o.orderNumber, customerId: o.userId, customerName: customer, merchantName: merchant, vendorId: o.vendorId, amount: Number(o.total), dueAt: due, reminderCount: count, actionKind: 'stale_order_reminder' };
        const notified = new Set<string>([o.userId]);
        // العميل صاحب الطلب.
        await this.notify(o.userId, 'order', 'طلبك متأخر بدون دفع — تذكير',
          `طلبك ${o.orderNumber} من «${merchant ?? 'النشاط'}» اتعمل يوم ${due} ولسه بدون دفع ولا إلغاء — ادفع من مدفوعاتي أو ألغِ الطلب لو مش محتاجه.`,
          data);
        // التاجر.
        const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
        if (v) {
          notified.add(v.ownerId);
          await this.notify(v.ownerId, 'order', 'طلب متأخر بدون دفع — تذكير',
            `الطلب ${o.orderNumber} من «${customer ?? 'عميل'}» اتعمل يوم ${due} ولسه بدون دفع ولا إلغاء — راجع الطلب وتابع مع العميل.`,
            data);
        }
        // الموظفون الحاملون صلاحية إلغاء الطلبات المتأخرة.
        for (const sid of staffIds) {
          if (notified.has(sid)) continue;
          notified.add(sid);
          await this.notify(sid, 'order', 'طلب متأخر بدون دفع — محتاج متابعة',
            `الطلب ${o.orderNumber} — العميل «${customer ?? ''}» — النشاط «${merchant ?? ''}» — اتعمل يوم ${due} ولسه بدون دفع ولا إلغاء — ده التذكير رقم ${count}.`,
            data);
        }
        // المالك (كل مدير نشط) — التخطّي يمنع التكرار لمن وصله الإشعار بصفة تانية.
        await this.notifyAdmins('order', 'طلب متأخر بدون دفع — تذكير',
          `طلب متأخر بدون دفع: ${o.orderNumber} — العميل «${customer ?? ''}» — النشاط «${merchant ?? ''}» — اتعمل يوم ${due} ولسه بدون دفع ولا إلغاء — ده التذكير رقم ${count}.`,
          data, [...notified]);
        o.staleRemindedAt = now;
        o.staleReminderCount = count;
        await this.orders.save(o);
        await this.audit.save(this.audit.create({
          action: 'order.stale_reminder', resourceType: 'order', resourceId: o.id,
          details: { orderNumber: o.orderNumber, vendorId: o.vendorId, customerId: o.userId, reminderCount: count, dueAt: due, actor: 'system' },
        }));
        out.reminded++;
      } catch (e: unknown) {
        console.error(`[stale-order-sweep] order ${o.id} failed:`, redactLogString(e instanceof Error ? e.message : String(e)));
        out.errors.push(arabicDiagnosticError(`طلب ${o.id}`));
      }
    }
    return out;
  }

  /** الموظفون الحاملون صلاحية إلغاء الطلبات المتأخرة (أدوار مخصصة
   *  فقط — الصلاحية يمنحها المالك، ولا توجد في أي دور أساسي): هم
   *  مستلمو تذكيرات الطلبات المتأخرة من الموظفين، وهم وحدهم من
   *  يقدر يلغي طلبًا متأخرًا من زر الإلغاء. */
  private async staleOrderStaffUserIds(): Promise<string[]> {
    const roles = await this.ds.getRepository(RoleEntity).find();
    const roleIds = roles.filter((r) => (r.permissions ?? []).includes('stale_orders.cancel')).map((r) => r.id);
    if (!roleIds.length) return [];
    const users = await this.users.find({ where: { customRoleId: In(roleIds), status: 'active' } });
    return users.map((u) => u.id);
  }

  /** قائمة الطلبات المتأخرة بدون دفع (للوحة المالك والموظفين).
   *  النطاق: المالك يرى الكل؛ الموظف المخوّل يرى نطاقه (أو الكل بلا
   *  نطاق — نفس قاعدة unscopedStaffMayReadAll)؛ صاحب النشاط يرى
   *  نشاطه بس. العميل العادي (بلا نطاق ولا صلاحية) 403 — طلباته
   *  المتأخرة يراها في «طلباتي» أصلًا. */
  async listStaleOrders(user: AuthedUser, now: Date = new Date()) {
    const cutoff = new Date(now.getTime() - STALE_ORDER_HOURS * 3600 * 1000);
    let vendorIds: string[] | null = null;
    if (user.role !== 'admin') {
      const unscoped = await this.unscopedStaffMayReadAll(user, 'stale_orders.cancel');
      if (!unscoped) {
        vendorIds = await this.readableVendorIds(user, 'stale_orders.cancel');
        if (!vendorIds.length) throw new ForbiddenException('عرض الطلبات القديمة المعلّقة للمالك أو صاحب النشاط أو موظف عنده صلاحيتها بس');
      }
    }
    const qb = this.orders.createQueryBuilder('o')
      .where(`o.status = 'awaiting_payment_confirmation'`)
      .andWhere(`o."paymentStatus" = 'awaiting_payment_confirmation'`)
      .andWhere(`(o."receiptStatus" IS NULL OR o."receiptStatus" <> 'pending')`)
      .andWhere(`o."createdAt" < :cutoff`, { cutoff });
    if (vendorIds) qb.andWhere(`o."vendorId" IN (:...vendorIds)`, { vendorIds });
    const rows = await qb.orderBy(`o."createdAt"`, 'ASC').getMany();
    const out: { id: string; orderNumber: string; customerId: string; customerName: string | null; vendorId: string | null; merchantName: string | null; total: number; createdAt: Date; staleRemindedAt: Date | null; staleReminderCount: number; hoursOverdue: number }[] = [];
    for (const o of rows) {
      out.push({
        id: o.id, orderNumber: o.orderNumber,
        customerId: o.userId, customerName: await this.customerNameOf(o.userId),
        vendorId: o.vendorId, merchantName: await this.merchantNameOf(o.vendorId),
        total: Number(o.total), createdAt: o.createdAt,
        staleRemindedAt: o.staleRemindedAt ?? null,
        staleReminderCount: Number(o.staleReminderCount ?? 0),
        hoursOverdue: Math.floor((now.getTime() - new Date(o.createdAt).getTime()) / 3600000),
      });
    }
    return out;
  }

  /** إلغاء طلب متأخر بدون دفع — المالك أو موظف يحمل صلاحية
   *  stale_orders.cancel فقط (العميل والتاجر يلغون طلباتهم من
   *  POST /orders/:id/cancel بالقواعد الموجودة). السبب إجباري،
   *  والإلغاء يوقف التذكيرات فورًا (الطلب الملغى يخرج من قاعدة
   *  «متأخر»). يعيد استخدام doCancelOrder (استرداد المخزون،
   *  تحرير المندوب، إشعارات الإلغاء للعميل والتاجر والمالك). */
  async cancelStaleOrder(orderId: string, user: AuthedUser, reason?: string) {
    return runReceiptSerialized([`order:${orderId}`],
      (contended) => this.cancelStaleOrderLocked(contended, orderId, user, reason));
  }
  private async cancelStaleOrderLocked(contended: boolean, orderId: string, user: AuthedUser, reason?: string) {
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const isEmployee = await this.employeeMayActOnVendor(user, o.vendorId, 'stale_orders.cancel');
    if (user.role !== 'admin' && !isEmployee) {
      throw new ForbiddenException('إلغاء طلب قديم معلّق للمالك أو موظف عنده صلاحية الإلغاء بس');
    }
    if (!isStaleOrderRow(o)) {
      throw new BadRequestException('هذا الطلب ليس طلبًا متأخرًا بدون دفع — لا يمكن إلغاؤه من هنا');
    }
    if (!(reason ?? '').trim()) {
      throw new BadRequestException('السبب إجباري عند إلغاء طلب متأخر — اكتب ليه الطلب اتلغى');
    }
    const cleanReason = (reason ?? '').trim();
    const out = await this.doCancelOrder(o, user, cleanReason, { autoApprove: true, contended });
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'order.stale_cancelled', resourceType: 'order', resourceId: o.id,
      details: { orderNumber: o.orderNumber, vendorId: o.vendorId, customerId: o.userId, reason: cleanReason, reminderCount: Number(o.staleReminderCount ?? 0) },
    }));
    // باقي الموظفين المخوّلين يعرفوا إن الطلب اتلغى (التذكيرات تقف).
    const actorName = user.role === 'admin' ? 'المالك' : (await this.customerNameOf(user.id)) ?? 'موظف';
    const staff = await this.staleOrderStaffUserIds();
    for (const sid of staff) {
      if (sid === user.id) continue;
      await this.notify(sid, 'order', 'أُلغي طلب متأخر',
        `ألغى ${actorName} الطلب المتأخر ${o.orderNumber} — السبب: ${cleanReason}`,
        { orderId: o.id, orderNumber: o.orderNumber, vendorId: o.vendorId, customerId: o.userId, actionKind: 'stale_order_cancelled' });
    }
    return out;
  }

  /** تشغيل يدوي لفحص الطلبات المتأخرة (المالك بس — نفس نمط
   *  runStaleBookingExpiry؛ وللاختبارات بدل انتظار 6 ساعات). */
  async runStaleOrderSweep(user: AuthedUser) {
    await this.assertOwner(user, 'stale_orders.manage');
    return this.sweepStaleOrders();
  }

  /** S4b — the customer opens a «نزاع» (dispute) on a payment
   *  confirmation: a support ticket for the owner carrying ALL the
   *  evidence (receipt, number, amount, method, dates, vendor,
   *  customer). The owner decides it with resolveReceiptDispute
   *  (upheld → the payment is confirmed and the vendor takes a
   *  wrongful-reject strike when he had rejected it; rejected →
   *  the dispute is closed and the receipt stands as the vendor
   *  left it). The dispute never changes the receipt by itself. */
  async openReceiptDispute(kind: 'order' | 'booking', recordId: string, user: AuthedUser, reason?: string) {
    if (!UUID_RE.test(recordId)) throw new NotFoundException(kind === 'order' ? 'الطلب غير موجود' : 'الحجز غير موجود');
    const receipt = await this.receipts.findOne({
      where: kind === 'order' ? { kind, orderId: recordId } : { kind, bookingId: recordId },
      order: { createdAt: 'DESC' },
    });
    if (!receipt) throw new NotFoundException('لسه مفيش تأكيد دفع للسجل ده');
    if (receipt.userId !== user.id) throw new ForbiddenException('فتح النزاع للعميل اللي دفع بس');
    const existing = await this.tickets.findOne({
      where: kind === 'order'
        ? { type: 'payment', orderId: recordId, status: 'new' }
        : { type: 'payment', bookingId: recordId, status: 'new' },
    });
    if (existing) throw new ConflictException('في نزاع مفتوح أصلًا على تأكيد الدفع ده');
    const num = `TKT-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const vendor = await this.vendors.findOne({ where: { id: receipt.vendorId } });
    // G6 (fix-s4-n1) — the ticket text names the customer (name +
    // phone), not a bare UUID: the owner reading the ticket must see
    // WHO is disputing without chasing createdById.
    const customer = await this.users.findOne({ where: { id: user.id } });
    const customerLabel = customer
      ? `${customer.fullName ?? 'عميل'} (${customer.phone ?? 'بدون رقم'})`
      : user.id;
    const ticket = await this.tickets.save(this.tickets.create({
      ticketNumber: num, createdById: user.id, type: 'payment', category: 'complaint',
      orderId: kind === 'order' ? recordId : undefined,
      bookingId: kind === 'booking' ? recordId : undefined,
      subject: `نزاع على تأكيد دفع — ${kind === 'order' ? 'طلب' : 'حجز'} ${recordId}`,
      description: [
        reason ? `سبب النزاع: ${reason}` : null,
        `المبلغ: ${Number(receipt.amount)} جنيه — وسيلة الدفع: ${receipt.method}`,
        `رقم الإيصال/المرجع: ${receipt.receiptNumber ?? 'بدون رقم'} — صورة الإيصال: ${receipt.receiptPhotoUrl ? 'مرفقة بسجل تأكيد الدفع (تتفتح منه)' : 'بدون صورة'}`,
        `حالة التأكيد: ${receipt.status} — بُعت في: ${receipt.createdAt.toISOString()}`,
        `النشاط: ${vendor?.nameAr ?? receipt.vendorId} — العميل: ${customerLabel}`,
      ].filter(Boolean).join('\n'),
      priority: 'high', status: 'new',
    }));
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'receipt.dispute_opened', resourceType: 'payment_receipt',
      resourceId: receipt.id, details: { ticketId: ticket.id, ticketNumber: num, orderId: receipt.orderId ?? null, bookingId: receipt.bookingId ?? null, vendorId: receipt.vendorId, amount: Number(receipt.amount), reason: reason ?? null },
    }));
    await this.notifyAdmins('payment', 'نزاع جديد على تأكيد دفع',
      `عميل فتح نزاع على تأكيد دفع بقيمة ${Number(receipt.amount)} جنيه (${this.paymentMethodAr(receipt.method)}) للنشاط «${vendor?.nameAr ?? 'غير محدد'}» — راجع التذكرة ${num}`,
      { ticketId: ticket.id, ticketNumber: num, receiptId: receipt.id, actionKind: 'receipt_dispute' });
    return { ticketId: ticket.id, ticketNumber: num, status: ticket.status };
  }

  /** S4b — the OWNER resolves a receipt dispute. `upheld: true`
   *  means the customer was right: the payment is confirmed (the
   *  order/booking confirm tail runs) and — when the vendor had
   *  REJECTED this receipt — the vendor takes a wrongful-reject
   *  strike (2 = flagged for the owner). `upheld: false` closes the
   *  dispute with the receipt as the vendor left it. Either way the
   *  ticket closes and an audit row records the verdict. */
  async resolveReceiptDispute(ticketId: string, user: AuthedUser, upheld: boolean, note?: string) {
    // Finance audit #6: serialise per ticket (+record below via CAS
    // ticket claim) — two concurrent 'upheld' resolutions each added
    // the receipt amount to the booking's paid total.
    return runReceiptSerialized([`receipt-dispute:${ticketId}`],
      () => this.resolveReceiptDisputeLocked(ticketId, user, upheld, note));
  }
  private async resolveReceiptDisputeLocked(ticketId: string, user: AuthedUser, upheld: boolean, note?: string) {
    // Owner or platform delegate holding BOTH route codes in an
    // unscoped custom role: a vendor (base confirm codes, no custom
    // role) must never resolve a dispute about his own receipts.
    const isOwner = await this.assertPlatformDelegate(user,
      ['orders.confirm_payment', 'bookings.confirm_payment'],
      'مالك المنصة بس هو اللي يقدر يحسم اعتراض الدفع.');
    const ticket = await this.tickets.findOne({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundException('تذكرة الدعم غير موجودة');
    if (ticket.type !== 'payment') throw new BadRequestException('التذكرة دي مش اعتراض دفع.');
    if (ticket.status !== 'new' && ticket.status !== 'under_review' && ticket.status !== 'in_progress' && ticket.status !== 'waiting_customer') {
      throw new BadRequestException('الاعتراض ده اتقفل قبل كده.');
    }
    const receipt = await this.receipts.findOne({
      where: ticket.orderId
        ? { kind: 'order' as const, orderId: ticket.orderId }
        : { kind: 'booking' as const, bookingId: ticket.bookingId },
      order: { createdAt: 'DESC' },
    });
    await this.assertDelegateNotParty(user, isOwner,
      [ticket.createdById, receipt?.userId], receipt?.vendorId);
    // CAS claim: exactly one resolver flips the ticket out of its
    // open status; a concurrent loser 409s BEFORE any money moves.
    const ticketClaim = await this.tickets.update(
      { id: ticket.id, status: ticket.status },
      { status: 'resolved', resolvedAt: new Date() } as never);
    if (!ticketClaim.affected) throw new ConflictException('الاعتراض ده اتقفل قبل كده.');
    try {
    if (upheld && receipt) {
      // The customer was right: confirm the payment. When the vendor
      // had rejected this receipt, the rejection was wrongful.
      const wasRejected = receipt.status === 'rejected';
      if (receipt.status === 'pending' || receipt.status === 'rejected') {
        if (receipt.kind === 'order' && receipt.orderId) {
          const o = await this.orders.findOne({ where: { id: receipt.orderId } });
          if (o && o.status === 'cancelled') {
            // حسم النزاع لصالح العميل على طلب ملغي: المال مؤكد
            // بقرار المالك، فالاسترداد التكميلي يعتمد فورًا.
            o.receiptStatus = receipt.status;
            await this.settleCancelledOrderReceipt(o, user, { autoApprove: true });
          } else if (o && o.status === 'awaiting_payment_confirmation') {
            o.status = 'confirmed'; o.paymentStatus = 'paid';
            o.receiptStatus = 'confirmed'; o.receiptConfirmedAt = new Date();
            if (!o.paidAt) o.paidAt = new Date();
            await this.orders.save(o);
            await this.receipts.update({ id: receipt.id }, { status: 'confirmed', confirmedBy: user.id, confirmedAt: new Date() });
            const v = await this.vendors.findOne({ where: { id: o.vendorId ?? IsNull() } });
            if (v) await this.createDeliveryForOrder(o, v);
            await this.notify(o.userId, 'payment', 'تم تأكيد الدفع بعد النزاع', `المالك راجع النزاع وأكّد دفع الطلب ${o.orderNumber}`, { orderId: o.id, actionKind: 'dispute_upheld' });
          }
        } else if (receipt.kind === 'booking' && receipt.bookingId) {
          const b = await this.bookings.findOne({ where: { id: receipt.bookingId } });
          if (b && b.status === 'cancelled') {
            b.receiptStatus = receipt.status;
            await this.settleCancelledBookingReceipt(b, user, null, { autoApprove: true });
          } else if (b && (b.status === 'awaiting_payment_confirmation' || b.status === 'confirmed')) {
            const r = b.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
            const rVendorId = await this.vendorIdForBooking(b);
            const rVendor = rVendorId ? await this.vendors.findOne({ where: { id: rVendorId } }) : null;
            this.stageConfirmedReceipt(b, r, rVendor);
            await this.bookings.save(b);
            await this.receipts.update({ id: receipt.id }, { status: 'confirmed', confirmedBy: user.id, confirmedAt: new Date() });
            await this.notify(b.userId, 'booking', 'تم تأكيد الحجز بعد النزاع', `المالك راجع النزاع وأكّد دفع الحجز ${b.bookingNumber}`, { bookingId: b.id, actionKind: 'dispute_upheld' });
          }
        }
      }
      if (wasRejected) await this.recordWrongfulRejectStrike(receipt.vendorId, receipt, user.id);
    }
    } catch (e) {
      // Money step failed after the claim: reopen so the owner can retry.
      await this.tickets.update({ id: ticket.id, status: 'resolved' as never },
        { status: ticket.status, resolvedAt: null } as never).catch(() => undefined);
      throw e;
    }
    await this.audit.save(this.audit.create({
      actorId: user.id, action: upheld ? 'receipt.dispute_upheld' : 'receipt.dispute_rejected', resourceType: 'payment_receipt',
      resourceId: receipt?.id ?? ticket.id, details: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, upheld, note: note ?? null },
    }));
    if (receipt) {
      await this.notify(receipt.userId, 'payment', upheld ? 'النزاع اتحسم لصالحك' : 'النزاع اتقفل',
        upheld
          ? `المالك راجع نزاعك على تأكيد الدفع وأكّد الدفع`
          : `المالك راجع نزاعك على تأكيد الدفع وقرر إن التأكيد زي ما هو${note ? ` — ${note}` : ''}`,
        { receiptId: receipt.id, actionKind: 'dispute_resolved' });
    }
    return { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, status: 'resolved', upheld };
  }

  // ---------------- REFUNDS + WALLET (fix round 14, notes 4–7/15/18) ----------------
  // The wallet is REFUNDS-ONLY. There is deliberately NO top-up
  // endpoint anywhere in this file (and none in the whole backend —
  // grep for 'topup' finds nothing server-side; the old «شحن الرصيد»
  // button was a frontend-local `S.wallet.real += 100` with no server
  // call at all). A balance increases ONLY here, in
  // creditWalletForApproved, and ONLY for an admin-approved refund.
  // It decreases ONLY in applyWalletCreditTx (spent on a later order
  // from the SAME business) and approveCashPayout (cash paid by the
  // business, admin-approved on photo proof). Balances are always
  // DERIVED from the ledger — no stored balance column exists.

  /** Delivery fee that was part of the ONLINE payment: for legacy
   *  orders total = subtotal + fee (the fee is inside the total); for
   *  round-14 orders total = subtotal and the fee is cash on delivery
   *  (cashOnDeliveryFee), so 0. Never negative. */
  private feePaidOnline(o: Order): number {
    const diff = round2(Number(o.total) - Number(o.subtotal));
    return diff > 0 ? diff : 0;
  }

  /** رسم التوصيل المدفوع أونلاين من المحصّل فعلًا: الرسم القديم
   *  داخل الإجمالي لا يُسترد إلا لو الإجمالي كله اتحصّل، لا من
   *  عربون جزئي أصغر منه (تدقيق فلوس 2026-12-15). */
  private feeCollectedOnline(o: Order): number {
    return orderCollectedAmount(o) >= round2(Number(o.total))
      ? this.feePaidOnline(o) : 0;
  }

  /** مستحق استرداد طلب من المحصّل فعلًا (تدقيق فلوس 2026-12-15):
   *  عربون الجزئي قبل التسليم لا الإجمالي، ناقص ما استُرد جزئيًا
   *  أصلًا (قبول جزئي قلّل الإجمالي ودفع/خصم جزءًا — الباقي فقط
   *  يُسترد عند الإلغاء، لا المحصّل كله مرة تانية). */
  private async orderRefundComputation(o: Order, extra: {
    paid: boolean; orderStatus?: string | null;
    dispatched?: boolean; vendorRefused?: boolean; defective?: boolean;
  }): Promise<RefundComputation> {
    const rows = await this.refunds.find({ where: { orderId: o.id } });
    const partialApproved = round2(rows
      .filter((r) => r.partialOfferId
        && ['approved', 'cash_pending_admin', 'settled_cash', 'settled_wallet', 'settled_customer', 'disputed'].includes(r.status))
      .reduce((sum, r) => sum + Number(r.amount ?? 0), 0));
    const fee = this.feeCollectedOnline(o);
    return computeOrderRefund({
      paid: extra.paid,
      paidAmount: Math.max(0, round2(orderCollectedAmount(o) - partialApproved - fee)),
      deliveryFeePaidOnline: fee,
      orderStatus: extra.orderStatus,
      dispatched: extra.dispatched,
      vendorRefused: extra.vendorRefused,
      defective: extra.defective,
    });
  }

  /** Did this order ever leave the business (picked up / on its way /
   *  delivered)? The delivery row is the signal; the status history is
   *  the backstop for orders whose delivery row is gone. */
  private async orderWasDispatched(o: Order): Promise<boolean> {
    const d = await this.findDeliveryForOrder(o);
    if (d && ['picked_up', 'on_way', 'delivered'].includes(d.status)) return true;
    const h = await this.orders.manager.find(OrderStatusHistory, { where: { orderId: o.id } });
    return h.some((x) => ['on_way', 'delivered'].includes(x.status));
  }

  /** Server-side refund computation for a booking (general 24h rule;
   *  fields get the 48h/50% bands). إصلاح فلوس (3): الاسترداد
   *  يُسعَّر من المال المؤكد بس (bookingConfirmedPaidAmount) —
   *  إيصال معلّق لم يؤكده التاجر لا يُسترد أبدًا (إيصال مزيّف كان
   *  يتصرف: receipt_submitted كان يُسعَّر من receiptAmount كاملًا)،
   *  والمؤكد لا يضيع: عربون مؤكد + إيصال باقي معلّق يُسعَّر من
   *  العربون، ولما الباقي يتأكد بعد الإلغاء ينشأ طلب تكميلي
   *  بالفرق. `now` اختياري لتسعير تأكيد-بعد-إلغاء بتاريخ
   *  الإلغاء نفسه، فتأخير التاجر في التأكيد ما ينزّلش الاسترداد
   *  لنطاق أقل. A hall refund prices the deposit portion by the
   *  7d/3d bands and any balance by the general 24h rule. */
  private async bookingRefundComputation(b: Booking, now?: Date): Promise<RefundComputation> {
    const r = b.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
    const appointmentAt = cairoAppointmentInstant(b.date, b.startTime);
    const paidAmount = bookingConfirmedPaidAmount(b);
    // Emergency recovery (Ahmed 2026-12-16): vendor-caused emergency
    // = FULL refund of confirmed-paid money, no time bands — the
    // patient did nothing wrong and must not lose money for waiting.
    const rec = b.emergencyRecovery as unknown as EmergencyRecoveryState | null;
    if (rec && (rec.choice === 'cancel_refund' || isRecoveryOpen(rec))) {
      return {
        amount: paidAmount, rule: 'emergency_vendor_full',
        ruleLabelAr: 'استرداد كامل — ظرف طارئ عند مقدم الخدمة',
        deliveryFeeIncluded: false,
        hoursUntilAppointment: hoursUntil(appointmentAt, now),
      };
    }
    if (paidAmount <= 0) {
      return {
        amount: 0, rule: 'not_paid',
        ruleLabelAr: 'لم يتم دفع أي مبلغ مؤكد — لا يوجد ما يُسترد',
        deliveryFeeIncluded: false, hoursUntilAppointment: hoursUntil(appointmentAt, now),
      };
    }
    const isHall = r?.type === 'hall';
    const depositPaid = isHall ? Number(b.depositPaid ?? 0) : 0;
    return computeBookingRefund({
      paidAmount,
      resourceType: r?.type ?? (b.productId ? 'service' : null),
      appointmentAt,
      ...(now ? { now } : {}),
      hallDeposit: isHall ? { depositPaid, balancePaid: Math.max(0, round2(paidAmount - depositPaid)) } : null,
      ...(r?.type === 'hall' && Number(b.depositPaid) > 0
        ? { depositAmount: Number(b.depositPaid), depositBands: parseHallDepositBands(r.depositRefundPolicy) }
        : {}),
    }, await this.refundBands());
  }

  /** إصلاح فلوس (3) — تأكيد إيصال طلب ملغي أصلًا: الإلغاء وإيصال
   *  معلّق كان يضيّع الفلوس (استرداد صفري «not_paid» والإيصال
   *  يفضل معلّقًا لا يتأكد ولا يترفض لأن الطلب ملغي). دلوقتي
   *  التاجر يقدر يقرر الإيصال بعد الإلغاء: التأكيد يثبت المال
   *  المؤكد وينشئ طلب استرداد تكميليًا بالمستحق (الرفض الصفري
   *  القديم لا يمنعه — بند 1)، من غير ما الطلب يرجع حيًا ولا
   *  مهمة توصيل تتنشأ. المستحق هو مبلغ الإيصال الأونلاين بس:
   *  رصيد المحفظة المطبَّق اتعكس أصلًا وقت الإلغاء، فحسابه تاني
   *  هنا يدفع مرتين. إلغاء التاجر/المالك يعتمد فورًا كالمعتاد؛
   *  إلغاء العميل يبقى بمراجعة المالك. */
  private async settleCancelledOrderReceipt(
    o: Order, user: AuthedUser, opts: { autoApprove?: boolean } = {},
  ): Promise<RefundRequest | null> {
    const receiptStatusBefore = o.receiptStatus;
    const paidAt = o.paidAt ?? new Date();
    const claim = await this.orders.update(
      { id: o.id, status: 'cancelled', receiptStatus: receiptStatusBefore ?? undefined },
      { receiptStatus: 'confirmed', receiptConfirmedAt: new Date(), paymentStatus: 'paid', paidAt });
    if (!claim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.orderAlreadyDecided);
    o.receiptStatus = 'confirmed'; o.receiptConfirmedAt = new Date();
    o.paymentStatus = 'paid'; o.paidAt = paidAt;
    await this.receipts.update(
      { kind: 'order', orderId: o.id, status: receiptStatusBefore === 'rejected' ? 'rejected' : 'pending' },
      { status: 'confirmed', confirmedBy: user.id, confirmedAt: new Date() },
    );
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'order.receipt_confirmed_after_cancel', resourceType: 'order',
      resourceId: o.id, resourceName: o.orderNumber,
      details: { orderNumber: o.orderNumber, receiptNumber: o.receiptNumber, amount: Number(o.receiptAmount ?? 0) },
    }));
    if (!o.vendorId) return null;
    const receiptAmount = round2(Number(o.receiptAmount
      ?? Math.max(0, Number(o.total) - Number(o.walletCreditApplied ?? 0))));
    const feeOnline = this.feePaidOnline(o);
    const comp = computeOrderRefund({
      paid: receiptAmount > 0,
      paidAmount: Math.max(0, round2(receiptAmount - feeOnline)),
      deliveryFeePaidOnline: feeOnline,
      orderStatus: 'cancelled',
      dispatched: await this.orderWasDispatched(o),
    });
    const autoApprove = opts.autoApprove
      ?? (!!o.cancelledBy && o.cancelledBy !== o.userId);
    const refund = await this.createCancelRefund({
      userId: o.userId, vendorId: o.vendorId, kind: 'order', orderId: o.id,
      comp, reason: 'تأكيد إيصال بعد إلغاء الطلب', actorId: user.id, autoApprove,
    });
    await this.notify(o.userId, 'refund', 'تأكد دفع طلبك الملغي',
      `صاحب النشاط أكّد استلام مبلغ الطلب الملغي ${o.orderNumber} — طلب الاسترداد ${refund.requestNumber} بقيمة ${Number(refund.amount)} جنيه${refund.status === 'approved' ? ' نزل في محفظتك' : ' بانتظار مراجعة الإدارة'}`,
      { orderId: o.id, refundRequestId: refund.id, vendorId: o.vendorId });
    return refund;
  }

  /** إصلاح فلوس (3) — توأم الحجز: تأكيد إيصال حجز ملغي يثبت
   *  المال المؤكد (عربون/باقي) وينشئ طلبًا تكميليًا بالمستحق
   *  مسعَّرًا بتاريخ الإلغاء (أول طلب استرداد على الحجز)، من غير
   *  ما الحجز يرجع مؤكدًا. بمراجعة المالك دايمًا (لا نعرف مين
   *  لغى الحجز — لا cancelledBy عليه) إلا حسم نزاع المالك. */
  private async settleCancelledBookingReceipt(
    b: Booking, user: AuthedUser, vendor?: Vendor | null,
    opts: { autoApprove?: boolean } = {},
  ): Promise<RefundRequest | null> {
    const receiptStatusBefore = b.receiptStatus;
    const r = b.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
    const vendorId = vendor?.id ?? await this.vendorIdForBooking(b);
    const v = vendor ?? (vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null);
    this.stageConfirmedReceipt(b, r, v);
    b.status = 'cancelled';
    const claim = await this.bookings.update(
      { id: b.id, status: 'cancelled', receiptStatus: receiptStatusBefore ?? undefined },
      { status: 'cancelled', paymentStatus: b.paymentStatus, receiptStatus: b.receiptStatus,
        receiptConfirmedAt: b.receiptConfirmedAt ?? undefined, paidAt: b.paidAt ?? undefined,
        paidAmount: b.paidAmount, paidOnlineAmount: b.paidOnlineAmount, depositPaid: b.depositPaid,
        ...(b.balancePaidMethod ? { balancePaidMethod: b.balancePaidMethod } : {}),
        ...(b.balancePaidAt ? { balancePaidAt: b.balancePaidAt } : {}) });
    if (!claim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
    await this.receipts.update(
      { kind: 'booking', bookingId: b.id, status: receiptStatusBefore === 'rejected' ? 'rejected' : 'pending' },
      { status: 'confirmed', confirmedBy: user.id, confirmedAt: new Date() },
    );
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'booking.receipt_confirmed_after_cancel', resourceType: 'booking',
      resourceId: b.id, resourceName: b.bookingNumber,
      details: { bookingNumber: b.bookingNumber, receiptNumber: b.receiptNumber, amount: Number(b.receiptAmount ?? 0), paidAmount: Number(b.paidAmount ?? 0) },
    }));
    if (!vendorId) return null;
    const firstRefund = await this.refunds.findOne({
      where: { bookingId: b.id }, order: { createdAt: 'ASC' },
    });
    const comp = await this.bookingRefundComputation(
      b, firstRefund?.createdAt ? new Date(firstRefund.createdAt) : undefined);
    const refund = await this.createCancelRefund({
      userId: b.userId, vendorId, kind: 'booking', bookingId: b.id,
      comp, reason: 'تأكيد إيصال بعد إلغاء الحجز', actorId: user.id,
      autoApprove: !!opts.autoApprove,
    });
    await this.notify(b.userId, 'refund', 'تأكد دفع حجزك الملغي',
      `صاحب النشاط أكّد استلام مبلغ الحجز الملغي ${b.bookingNumber} — طلب الاسترداد ${refund.requestNumber} بقيمة ${Number(refund.amount)} جنيه${refund.status === 'approved' ? ' نزل في محفظتك' : ' بانتظار مراجعة الإدارة'}`,
      { bookingId: b.id, refundRequestId: refund.id, vendorId });
    return refund;
  }

  /** R35 (S12/T-D3, D-08) — the owner-set refund bands (app_config
   *  `refund_policy` {bands}); absent/invalid => the spec defaults. */
  private async refundBands(): Promise<RefundBands> {
    const row = await this.config.findOne({ where: { key: 'refund_policy' } });
    const b = (row?.value as { bands?: unknown } | null)?.bands as Record<string, unknown> | undefined;
    if (!b || typeof b !== 'object') return DEFAULT_REFUND_BANDS;
    const num = (k: string, fb: number): number => {
      const v = b[k];
      return typeof v === 'number' && Number.isFinite(v) ? v : fb;
    };
    return {
      fieldFullHours: num('fieldFullHours', 48),
      fieldHalfHours: num('fieldHalfHours', 24),
      fieldHalfPercent: num('fieldHalfPercent', 50),
      generalFullHours: num('generalFullHours', 24),
    };  }

  /** Phase4 D-3 — a NEGATIVE ledger sum means over-debit/corruption:
   *  debits are capped by the balance at write time, so it must never
   *  happen. The old Math.max(0, …) masked it silently. Now it is
   *  logged, audited and alerted to admins (deduped per scope+sum for
   *  an hour so list reads cannot spam), while callers still get 0
   *  spendable — fail-safe, no credit is ever invented from a broken
   *  ledger. Best-effort: an alarm failure never breaks the read. */
  private async alarmNegativeLedger(
    scope: { kind: 'wallet' | 'request'; userId?: string; vendorId?: string; refundRequestId?: string },
    piasters: bigint, entries?: number,
  ): Promise<void> {
    if (piasters >= 0n) return;
    const key = [scope.kind, scope.userId ?? '', scope.vendorId ?? '',
      scope.refundRequestId ?? '', piasters.toString()].join(':');
    const alarms = (this.negativeLedgerAlarms ??= new Map());
    const now = Date.now();
    if (now - (alarms.get(key) ?? 0) < 3_600_000) return;
    alarms.set(key, now);
    if (alarms.size > 512) {
      for (const [k, t] of alarms) if (now - t >= 3_600_000) alarms.delete(k);
    }
    const details = {
      scope: scope.kind,
      ...(scope.userId ? { userId: scope.userId } : {}),
      ...(scope.vendorId ? { vendorId: scope.vendorId } : {}),
      ...(scope.refundRequestId ? { refundRequestId: scope.refundRequestId } : {}),
      sumPiasters: piasters.toString(),
      sumEgp: piastersToString(piasters),
      ...(entries != null ? { entries } : {}),
    };
    console.error('[wallet-ledger-negative] negative wallet ledger sum — spendable clamped to 0, investigate before any payout',
      redactLogString(JSON.stringify(details), 2000));
    try {
      await this.audit.save(this.audit.create({
        action: 'wallet.ledger_negative', resourceType: 'wallet_ledger',
        resourceId: scope.refundRequestId ?? scope.userId, details,
      }));
    } catch { /* log line above is the durable minimum */ }
    try {
      await this.notifyAdmins('refund', 'تنبيه: رصيد محفظة سالب في الدفتر',
        `مجموع قيود محفظة الاستردادات طلع سالب (${piastersToString(piasters)} جنيه) — الصرف واقف عند صفر لحد ما تراجع الدفتر. العميل: ${scope.userId ?? '—'}، النشاط: ${scope.vendorId ?? '—'}، طلب الاسترداد: ${scope.refundRequestId ?? '—'}`,
        { ...details, senderName: 'ديرب نجم', actionKind: 'wallet_ledger_negative' });
    } catch { /* audit + log already recorded */ }
  }

  /** Phase4 D-3 — SQL SUM over the covering indexes
   *  (IDX_wallet_ledger_user_vendor_amount /
   *  IDX_wallet_ledger_request_amount), parsed from the decimal text
   *  to exact piasters — no row load, no JS float sum. `em` reads
   *  inside the caller's transaction (R35 atomicity). An unreadable
   *  sum fails closed (throws) rather than inventing a balance. */
  private async ledgerSumPiasters(
    whereSql: string, params: string[], em?: EntityManager,
  ): Promise<{ piasters: bigint; entries: number }> {
    const rows = await (em ?? this.ds).query(
      `SELECT COALESCE(SUM(amount), 0)::text AS total, COUNT(*)::text AS entries
         FROM wallet_ledger WHERE ${whereSql}`, params) as
      Array<{ total: string | null; entries: string }>;
    const total = rows?.[0]?.total;
    const piasters = total == null ? 0n : parsePiastersStrict(total);
    if (piasters === null) {
      console.error('[wallet-ledger-negative] unreadable ledger SUM — failing closed',
        redactLogString(JSON.stringify({ whereSql, params, total }), 2000));
      throw new Error('wallet ledger sum unreadable');
    }
    return { piasters, entries: Number(rows?.[0]?.entries ?? 0) || 0 };
  }

  /** RAW per-business balance in piasters (may be negative — alarmed).
   *  Writers derive balanceAfter from this, never from the clamped
   *  spendable value, so a credit on a broken ledger cannot overstate
   *  the snapshot. */
  private async walletBalancePiasters(
    userId: string, vendorId: string, em?: EntityManager,
  ): Promise<bigint> {
    const { piasters, entries } = await this.ledgerSumPiasters(
      '"userId" = $1 AND "vendorId" = $2', [userId, vendorId], em);
    await this.alarmNegativeLedger({ kind: 'wallet', userId, vendorId }, piasters, entries);
    return piasters;
  }

  /** balanceAfter snapshot from a RAW piastre total: clamped only
   *  for the balanceAfter >= 0 CHECK, never inflated by a clamped
   *  spendable balance (D-3). */
  private balanceAfterOf(rawPiasters: bigint): number {
    return rawPiasters > 0n ? fromPiasters(rawPiasters) : 0;
  }

  /** Per-business wallet balance for a customer (EGP, derived = SQL
   *  SUM of ledger rows). Spendable value: never negative — a negative
   *  raw sum alarms (above) and reads as 0. API shape unchanged. */
  private async walletBalance(userId: string, vendorId: string, em?: EntityManager): Promise<number> {
    const piasters = await this.walletBalancePiasters(userId, vendorId, em);
    return piasters > 0n ? fromPiasters(piasters) : 0;
  }

  /** Money still owed on one approved request (credit minus its
   *  debits), spendable value: a negative raw sum alarms and reads 0,
   *  so no payout/spend can be sized from a broken ledger. */
  private async remainingForRequest(requestId: string, em?: EntityManager): Promise<number> {
    const { piasters, entries } = await this.ledgerSumPiasters(
      '"refundRequestId" = $1', [requestId], em);
    await this.alarmNegativeLedger(
      { kind: 'request', refundRequestId: requestId }, piasters, entries);
    return piasters > 0n ? fromPiasters(piasters) : 0;
  }

  /** Refund loop (2026-12-08) — حالة الدفع المشتقة للعرض: أين وصلت
   *  فلوس الاسترداد بين التاجر والعميل (الواجهة تعرضها نصًا
   *  وأزرارًا حسبها). 'disputed' مالها لسه معلّق — الرصيد نزل
   *  المحفظة أصلًا لكن النزاع مفتوح فلا يُصرف ولا يُسوَّى. */
  private payoutStateOf(r: RefundRequest): string {
    if (r.status === 'pending') return 'awaiting_review';
    if (r.status === 'rejected') return 'rejected';
    if (r.status === 'disputed') return 'disputed';
    if (r.status === 'cash_pending_admin') return 'awaiting_admin_proof_review';
    if (['settled_cash', 'settled_wallet', 'settled_customer'].includes(r.status)) return 'settled';
    // approved: بلا إثبات → بانتظار دفع التاجر؛ بإثبات → بانتظار تأكيد العميل.
    return r.proofSubmittedAt ? 'awaiting_customer_confirmation' : 'awaiting_vendor_payment';
  }

  /** Refund loop §2 (توضيح أحمد 21:19) — تفصيلة الطلب/الحجز ورا كل
   *  بند مسترد في المحفظة: المبلغ + التاجر + رقم الطلب + المنتجات/
   *  الخدمة + التاريخ + المبلغ الأصلي — عشان العميل يعرف كل جنيه
   *  من مين وعن إيه. المبلغ الأصلي من لقطة originalTotal (لا يتغيّر
   *  بعد قبول جزئي يقلّل إجمالي الطلب)؛ الصفوف القديمة بلا لقطة
   *  تقرأ الإجمالي الحي. */
  private async orderDetailFor(r: RefundRequest): Promise<{
    kind: 'order' | 'booking'; number: string | null; date: string | null;
    originalTotal: number | null;
    items: Array<{ name: string; quantity: number; unitPrice: number; lineTotal: number }>;
  } | null> {
    if (r.kind === 'order' && r.orderId) {
      const o = await this.orders.findOne({ where: { id: r.orderId } });
      const items = await this.orderItems.find({ where: { orderId: r.orderId } });
      return {
        kind: 'order',
        number: r.orderNumber ?? o?.orderNumber ?? null,
        date: o?.createdAt ? new Date(o.createdAt).toISOString() : null,
        originalTotal: r.originalTotal != null ? Number(r.originalTotal) : (o ? Number(o.total) : null),
        items: items.map((it) => ({
          name: it.nameSnapshot, quantity: it.quantity,
          unitPrice: Number(it.priceSnapshot), lineTotal: Number(it.total),
        })),
      };
    }
    if (r.kind === 'booking' && r.bookingId) {
      const b = await this.bookings.findOne({ where: { id: r.bookingId } });
      const res = b?.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
      return {
        kind: 'booking',
        number: r.bookingNumber ?? b?.bookingNumber ?? null,
        date: b ? `${b.date} ${b.startTime}` : null,
        originalTotal: r.originalTotal != null ? Number(r.originalTotal) : (b ? Number(b.totalPrice) : null),
        items: b ? [{
          name: res?.nameAr ?? 'حجز',
          quantity: 1, unitPrice: Number(b.totalPrice), lineTotal: Number(b.totalPrice),
        }] : [],
      };
    }
    return null;
  }

  /** Present one refund request with the names + numbers every screen
   *  needs (customer, business, order/booking code) and the money
   *  still owed on it. */
  private async presentRefund(r: RefundRequest) {
    const [v, u, o, b] = await Promise.all([
      this.vendors.findOne({ where: { id: r.vendorId } }),
      this.users.findOne({ where: { id: r.userId } }),
      r.orderId ? this.orders.findOne({ where: { id: r.orderId } }) : Promise.resolve(null),
      r.bookingId ? this.bookings.findOne({ where: { id: r.bookingId } }) : Promise.resolve(null),
    ]);
    // Refund loop — النزاع مال معلّق: الرصيد نزل المحفظة أصلًا،
    // فالمتبقي يُحسب له كالمعتمد (متنازع عليه، لا يُصرف ولا يُسوَّى).
    const remaining = ['approved', 'cash_pending_admin', 'disputed'].includes(r.status)
      ? await this.remainingForRequest(r.id) : 0;
    // جولة إصلاح تدقيق الأدوار (F18): الطلب/الحجز المحذوف لا يُخفي
    // الاسترداد — الرقم من اللقطة، وعلامة orderDeleted/bookingDeleted
    // تقول للواجهة إن الأصل حُذف (الصفوف القديمة بلا لقطة تقرأ الرقم
    // من الصف الحي، فإن غاب فالرقم null والعلامة true).
    const orderGone = !!r.orderId && !o;
    const bookingGone = !!r.bookingId && !b;
    // Refund loop §2 — تفصيلة الطلب/الحجز ورا البند المسترد + الأصناف
    // الملغاة في قبول جزئي (من العرض المرتبط إن وُجد).
    const orderDetail = await this.orderDetailFor(r);
    const partialOffer = r.partialOfferId
      ? await this.partialOffers.findOne({ where: { id: r.partialOfferId } })
      : null;
    return {
      ...r,
      amount: Number(r.amount),
      originalTotal: r.originalTotal != null ? Number(r.originalTotal) : null,
      payoutState: this.payoutStateOf(r),
      orderDetail,
      cancelledItems: partialOffer?.items ?? null,
      // S4b (G4, fix-s4-n1) — the refund DESTINATION, pinned to the
      // original payment: the refund goes back on the SAME method +
      // reference only. Exposed explicitly (not just via the raw
      // originalMethod/originalReference columns) so the owner,
      // vendor and customer UIs can show it: null = the original
      // payment was cash / no confirmed receipt exists, so there is
      // no online destination to pin to.
      refundDestination: r.originalMethod
        ? { method: r.originalMethod, reference: r.originalReference ?? null }
        : null,
      // Fix round 26 (W2): the name comes from the per-request
      // snapshot first — a deleted business has no live row to join
      // against. Pre-round-26 rows (snapshot null) still use the
      // live join. (The settlement list renders these same rows via
      // presentRefund, so it is covered too.)
      vendorName: r.vendorName ?? v?.nameAr ?? null,
      customerName: u?.fullName ?? null,
      customerTitle: u ? titledCustomerName(normalizeGender(u.gender), u.fullName) : null,
      merchantTitle: await this.vendorTitleOf(v),
      orderNumber: r.orderNumber ?? o?.orderNumber ?? null,
      bookingNumber: r.bookingNumber ?? b?.bookingNumber ?? null,
      orderDeleted: orderGone,
      bookingDeleted: bookingGone,
      remainingBalance: remaining,
    };
  }
  private async presentRefunds(list: RefundRequest[]) {
    // إثبات التحويل/الكاش base64 خارج قوائم الاسترداد (علم وجود
    // بس) — القراءة المفردة presentRefund تبقى كاملة للمخوّل.
    const rows = await Promise.all(list.map((r) => this.presentRefund(r)));
    return rows.map((r) => slimHeavyFields(r as unknown as Record<string, unknown>,
      { proofImageUrl: 'hasProofImage' }) as typeof r & { hasProofImage: boolean });
  }

  /** Create a refund request (deduplicated: a live request for the
   *  same order/booking is returned as-is, never duplicated). Status:
   *  amount > 0 (or a defective-product replacement claim) → 'pending'
   *  for admin review; a 0-amount rule outcome → 'rejected' with the
   *  rule itself as the reason, so the outcome is VISIBLE instead of
   *  vanishing. `forceStatus: 'approved'` is for direct admin refunds
   *  (the admin already approved by executing them). */
  /** الشغل الداتابيزي لإنشاء طلب الاسترداد داخل معاملة يملكها
   *  المتصل (em): قفل كتابة على الأب + منع الازدواج + إدخال +
   *  تدقيق — بلا إشعارات إطلاقًا (المتصل يرسلها بعد تثبيت معاملته).
   *  المرتجع السالب (2026-12-08): createCancelRefund يمرّر em
   *  فيُنشأ الطلب ويُخصم من المبيعات وتُضاف المحفظة في معاملة
   *  واحدة — لو فشل الخصم مفيش إضافة. */
  private async createRefundRequestTx(em: EntityManager, input: {
    userId: string; vendorId: string; kind: 'order' | 'booking';
    orderId?: string; bookingId?: string; comp: RefundComputation;
    reason?: string; actorId: string; forceStatus?: 'approved';
    /** التوفير الجزئي — id العرض اللي نتج عنه الاسترداد. */
    partialOfferId?: string;
    /** لقطة المبلغ الأصلي الصريحة (القبول الجزئي: الإجمالي قبل
     *  التقليل — createRefundRequest تقرأ الأب بعد تقليله). */
    originalTotalOverride?: number;
    /** R2-D101 — استرداد إداري مباشر إضافي (جزئي متكرر): طلب
     *  سابق معتمد/مسوّى/مرفوض لا يمنع طلبًا جديدًا بمبلغ جديد؛
     *  السقف التراكمي يفرضه المتصل تحت قفل الأب. المعلّق/
     *  المتنازع/بانتظار إثبات كاش يبقى مانعًا كما كان. */
    allowAdditionalRefund?: boolean;
  }): Promise<{ request: RefundRequest; created: boolean }> {
    // R35 (refunds D5) — the find-then-insert dedup was not atomic:
    // two concurrent creates for the same order could both pass the
    // check and insert two live requests. The whole dedup runs in ONE
    // transaction that first takes a write lock on the parent
    // order/booking row, serialising concurrent creates for the same
    // order/booking (different orders still run in parallel).
    if (input.orderId) {
      await em.findOne(Order, { where: { id: input.orderId }, lock: { mode: 'pessimistic_write' } });
    } else if (input.bookingId) {
      await em.findOne(Booking, { where: { id: input.bookingId }, lock: { mode: 'pessimistic_write' } });
    }
    // جولة إصلاح تدقيق الأدوار (F18) — لقطة رقم الطلب/الحجز هنا، بعد
    // القفل، حتى يبقى الرقم في الصف ولو حُذف الأصل لاحقًا.
    // Refund loop — لقطة المبلغ الأصلي معها (عرض «المبلغ الأصلي» في
    // المحفظة حتى بعد تقليل إجمالي الطلب بقبول جزئي).
    const parentOrder = input.orderId
      ? await em.findOne(Order, { where: { id: input.orderId } })
      : null;
    const parentBooking = !input.orderId && input.bookingId
      ? await em.findOne(Booking, { where: { id: input.bookingId } })
      : null;
    const parentNumber = parentOrder?.orderNumber ?? parentBooking?.bookingNumber ?? null;
    const originalTotal = input.originalTotalOverride ?? (parentOrder ? Number(parentOrder.total)
      : parentBooking ? Number(parentBooking.totalPrice) : null);
    // S4b — the refund goes back on the SAME payment method and the
    // SAME original reference only: snapshot them from the CONFIRMED
    // receipt for this order/booking (null for cash orders — no
    // reference exists — and for refunds created before S4b).
    const confirmedReceipt = await em.findOne(PaymentReceipt, {
      where: input.kind === 'order'
        ? { kind: 'order', orderId: input.orderId, status: 'confirmed' }
        : { kind: 'booking', bookingId: input.bookingId, status: 'confirmed' },
      order: { confirmedAt: 'DESC' },
    });
    const existingRows = await em.find(RefundRequest, {
      where: input.kind === 'order' ? { orderId: input.orderId } : { bookingId: input.bookingId },
      order: { createdAt: 'DESC' },
    });
    const existing = existingRows[0] ?? null;
    // إصلاح فلوس (1) — comp.amount هنا هو المستحق الكلي (إلغاء/
    // طلب استرداد)، لا مبلغًا إضافيًا: الطلب الجديد تكميلي بالباقي
    // فوق المحسوب أصلًا بس. استرداد جزئي سابق أو رفض صفري ما
    // ياكلش الباقي، وطلب مكرر بنفس المستحق ما يصنعش صفًا تاني.
    // allowAdditionalRefund عكسه: مبلغ إضافي صريح (إداري مباشر /
    // عرض جزئي) بسقف يفرضه المتصل — يبقى مانعه الطلب الحي
    // المعلّق/المتنازع/بانتظار إثبات الكاش وحده.
    let amount = round2(input.comp.amount);
    if (input.allowAdditionalRefund) {
      const blocking = existingRows.find((r) =>
        ['pending', 'disputed', 'cash_pending_admin'].includes(r.status));
      if (blocking) return { request: blocking, created: false };
    } else if (amount > 0) {
      amount = supplementaryRefundAmount(amount, existingRows);
      if (amount <= 0 && existing) return { request: existing, created: false };
    } else if (existing) {
      // نتيجة صفرية مرئية واحدة تكفي — إلا مطالبة استبدال معيب
      // جديدة بعد رفض صفري قديم (قاعدة مختلفة، حق مختلف).
      const sameZero = existingRows.find((r) =>
        Number(r.amount ?? 0) <= 0 && r.rule === input.comp.rule);
      if (sameZero) return { request: sameZero, created: false };
      if (input.comp.rule !== 'defective_replacement') {
        return { request: existing, created: false };
      }
    }
    const status = amount > 0 && input.forceStatus ? input.forceStatus : (
      amount > 0 || input.comp.rule === 'defective_replacement' ? 'pending' : 'rejected'
    );
    const request = await em.save(RefundRequest, em.create(RefundRequest, {
      requestNumber: orderNumber('RF'),
      userId: input.userId, vendorId: input.vendorId, kind: input.kind,
      // Fix round 26 (W2): snapshot the vendor name at creation —
      // presentRefund reads this first (live join is the fallback).
      vendorName: await this.merchantNameOf(input.vendorId),
      orderId: input.orderId ?? null, bookingId: input.bookingId ?? null,
      // جولة إصلاح تدقيق الأدوار (F18): لقطة رقم الطلب/الحجز.
      orderNumber: input.kind === 'order' ? parentNumber : null,
      bookingNumber: input.kind === 'booking' ? parentNumber : null,
      amount,
      deliveryFeeIncluded: input.comp.deliveryFeeIncluded,
      // Refund loop — لقطة المبلغ الأصلي + العرض الجزئي (إن وُجد).
      originalTotal: originalTotal ?? null,
      partialOfferId: input.partialOfferId ?? null,
      // S4b — refund destination is pinned to the original payment
      // (same method + same reference) — it can never be redirected
      // to another account.
      originalMethod: confirmedReceipt?.method ?? null,
      originalReference: confirmedReceipt?.receiptNumber ?? null,
      rule: input.comp.rule, ruleLabelAr: input.comp.ruleLabelAr,
      reason: input.reason ?? null,
      status,
      rejectReason: status === 'rejected' ? input.comp.ruleLabelAr : null,
      reviewedBy: status === 'approved' ? input.actorId : null,
      reviewedAt: status === 'approved' ? new Date() : null,
    }));
    await em.save(AuditLog, em.create(AuditLog, {
      actorId: input.actorId, action: 'refund.request_created', resourceType: 'refund_request',
      resourceId: request.id, details: {
        requestNumber: request.requestNumber, kind: input.kind,
        orderId: input.orderId ?? null, bookingId: input.bookingId ?? null,
        amount: Number(request.amount), rule: input.comp.rule, status,
        // الطلب التكميلي: المستحق الكلي اللي اتحسب منه الباقي.
        entitlementAmount: round2(input.comp.amount),
        supplementary: !input.allowAdditionalRefund && amount < round2(input.comp.amount),
      },
    }));
    return { request, created: true };
  }

  /** إشعارات إنشاء طلب الاسترداد (تاجر + كل مالك نشط) — تُرسل بعد
   *  تثبيت المعاملة فقط، حتى لا يصل إشعار عن طلب لم يُحفظ أصلًا.
   *  push + صف جرس في نفس الاستدعاء (انظر notify). */
  private async notifyRefundCreated(request: RefundRequest, input: {
    userId: string; vendorId: string; comp: RefundComputation; forceStatus?: 'approved';
    actorId?: string;
  }): Promise<void> {
    const v = await this.vendors.findOne({ where: { id: input.vendorId } });
    if (v) {
      const _r15cnP = await this.customerPersonOf(input.userId);
      const _r15cn = _r15cnP.name;
      await this.notify(v.ownerId, 'refund', 'طلب استرداد جديد',
        // Refund loop — الاسترداد المعتمد فورًا (إلغاء تاجر/مالك/موظف)
        // إشعاره يقول إنه نزل المحفظة، لا «بانتظار مراجعة الإدارة».
        `طلب استرداد من «${titledCustomerNameStandalone(_r15cnP.gender, _r15cn)}» ${request.requestNumber} بقيمة ${Number(request.amount)} جنيه${input.forceStatus ? ' — اعتُمد فورًا ونزل في محفظة العميل (إلغاء من التاجر/الإدارة)' : ' — بانتظار مراجعة الإدارة'}`, { refundRequestId: request.id, actionKind: 'refund_review', customerId: input.userId, customerName: _r15cn, customerTitle: titledCustomerName(_r15cnP.gender, _r15cn) || null, merchantName: v.nameAr, vendorId: v.id });
      await this.notifyRefundTeam(v.id, 'طلب استرداد جديد',
        `طلب استرداد ${request.requestNumber} بقيمة ${Number(request.amount)} جنيه في نشاط «${v.nameAr}»`,
        { refundRequestId: request.id, actionKind: 'refund_review', customerId: input.userId }, input.actorId);
    }
    // R35 (S11-D-07) — the old code notified only the FIRST admin row
    // (findOne) and carried no actionKind, so the bell showed no
    // approve button though owner approval is required. Now every
    // active admin is notified, with actionKind 'refund_review' for
    // the bell's approve/reject buttons.
    const _r15cn2P = await this.customerPersonOf(input.userId);
    const _r15cn2 = _r15cn2P.name;
    await this.notifyAdmins('refund', input.forceStatus ? 'استرداد اعتُمد فورًا' : 'طلب استرداد بانتظار الاعتماد',
      `طلب استرداد من «${titledCustomerNameStandalone(_r15cn2P.gender, _r15cn2)}» ${request.requestNumber} بقيمة ${Number(request.amount)} جنيه (${input.comp.ruleLabelAr}) — النشاط: «${v?.nameAr ?? ''}»${input.forceStatus ? ' — اعتُمد فورًا ونزل في محفظة العميل' : ''}`, { refundRequestId: request.id, actionKind: 'refund_review', customerId: input.userId, customerName: _r15cn2, customerTitle: titledCustomerName(_r15cn2P.gender, _r15cn2) || null, merchantName: v?.nameAr ?? null, vendorId: input.vendorId }, v ? [v.ownerId] : []);
  }

  private async createRefundRequest(input: {
    userId: string; vendorId: string; kind: 'order' | 'booking';
    orderId?: string; bookingId?: string; comp: RefundComputation;
    reason?: string; actorId: string; forceStatus?: 'approved';
    /** التوفير الجزئي — id العرض اللي نتج عنه الاسترداد. */
    partialOfferId?: string;
    /** لقطة المبلغ الأصلي الصريحة (القبول الجزئي: الإجمالي قبل
     *  التقليل — createRefundRequest تقرأ الأب بعد تقليله). */
    originalTotalOverride?: number;
  }): Promise<{ request: RefundRequest; created: boolean }> {
    const qr = this.ds.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    let result: { request: RefundRequest; created: boolean };
    try {
      result = await this.createRefundRequestTx(qr.manager, input);
      await qr.commitTransaction();
    } catch (e) {
      if (qr.isTransactionActive) await qr.rollbackTransaction().catch(() => undefined);
      throw e;
    } finally {
      await qr.release();
    }
    // الإشعارات بعد التثبيت فقط (كما كان).
    if (result.created) await this.notifyRefundCreated(result.request, input);
    return result;
  }

  /** Refund loop (2026-12-08) — الاسترداد الناتج عن إلغاء: التاجر/
   *  المالك/الموظف المخوّل يلغي → الاسترداد معتمد فورًا والرصيد ينزل
   *  محفظة العميل لحظة الإلغاء (لا مراجعة مالك على إلغاء اعترف به
   *  التاجر نفسه)؛ إلغاء العميل يبقى بمراجعة المالك كما كان.
   *  autoApprove=true فقط عندما يكون المُلغي تاجرًا/مالكًا/موظفًا
   *  مخوّلًا. الائتمان مرة واحدة: createRefundRequest يمنع الازدواج
   *  (طلب حي يُعاد كما هو وcreated=false)، والائتمان هنا فقط عند
   *  الإنشاء (created=true) والمبلغ > 0 والحالة approved — فلا
   *  ائتمان مزدوج أبدًا.
   *  المرتجع السالب (2026-12-08 — رصيد التاجر = مبيعاته): إنشاء
   *  الطلب + الخصم من المبيعات (تعليم الأصل «مسترد») + إضافة
   *  المحفظة كلها في معاملة واحدة — لو فشل أي جزء تراجع الكل، فلا
   *  محفظة بلا خصم مبيعات ولا خصم بلا محفظة أبدًا. الإشعارات بعد
   *  التثبيت فقط (انظر notifyRefundCreated). */
  private async createCancelRefund(input: {
    userId: string; vendorId: string; kind: 'order' | 'booking';
    orderId?: string; bookingId?: string; comp: RefundComputation;
    reason?: string; actorId: string; autoApprove: boolean;
    partialOfferId?: string;
    /** التوفير الجزئي: true = لا تعلّم الطلب/الحجز «مسترد» بالكامل. */
    markRefunded?: boolean;
    /** لقطة المبلغ الأصلي الصريحة (القبول الجزئي: قبل تقليل الإجمالي). */
    originalTotalOverride?: number;
    /** مبلغ إضافي صريح (عرض جزئي) لا مستحق كلي — انظر createRefundRequestTx. */
    allowAdditionalRefund?: boolean;
  }): Promise<RefundRequest> {
    const result = await this.ds.transaction(async (tx) => this.createCancelRefundTx(tx, input));
    if (result.created) await this.notifyRefundCreated(result.request, input);
    return result.request;
  }

  /** نسخة المعاملة من createCancelRefund داخل معاملة يملكها المتصل
   *  (القبول الجزئي): بلا إشعارات — المتصل يرسلها بعد تثبيت معاملته. */
  private async createCancelRefundTx(em: EntityManager, input: {
    userId: string; vendorId: string; kind: 'order' | 'booking';
    orderId?: string; bookingId?: string; comp: RefundComputation;
    reason?: string; actorId: string; autoApprove: boolean;
    partialOfferId?: string;
    /** التوفير الجزئي: true = لا تعلّم الطلب/الحجز «مسترد» بالكامل. */
    markRefunded?: boolean;
    /** لقطة المبلغ الأصلي الصريحة (القبول الجزئي: قبل تقليل الإجمالي). */
    originalTotalOverride?: number;
    /** مبلغ إضافي صريح (عرض جزئي) لا مستحق كلي — انظر createRefundRequestTx. */
    allowAdditionalRefund?: boolean;
  }): Promise<{ request: RefundRequest; created: boolean }> {
    const { request, created } = await this.createRefundRequestTx(em, {
      ...input,
      forceStatus: input.autoApprove && input.comp.amount > 0 ? 'approved' : undefined,
    });
    if (created && input.autoApprove && request.status === 'approved' && Number(request.amount) > 0) {
      await this.creditWalletForApproved(request, { id: input.actorId } as AuthedUser, em, { markRefunded: input.markRefunded });
    }
    return { request, created };
  }

  /** إصلاح فلوس (2) — قفل محفظة (عميل × نشاط) الاستشاري داخل
   *  معاملة المتصل: صرف المحفظة كان يقرأ الرصيد ويخصم بلا أي قفل،
   *  فطلبان متزامنان يقرآن نفس الرصيد ويصرفانه مرتين
   *  (double-spend). كل مسار يحرّك دفتر المحفظة أو يحجز طلب
   *  استرداد عن الصرف (صرف، إضافة، تسوية كاش/تاجر، حجز للدفع
   *  النقدي، عكس صرف) يأخذ نفس القفل أولًا فيتسلسل على نفس
   *  المحفظة، ومحافظ مختلفة تمشي بالتوازي. القفل xact: يتحرر
   *  مع تثبيت/تراجع المعاملة تلقائيًا. */
  private async lockWallet(em: EntityManager, userId: string, vendorId: string): Promise<void> {
    await em.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [walletLockKey(userId, vendorId)]);
  }

  /** تعديل طلب استرداد معتمد (حجز/فك حجز/إرفاق إثبات) تحت قفل
   *  المحفظة مع إعادة قراءة الحالة جوّه المعاملة: صرف متزامن إما
   *  يسبق فيُرى الطلب مُسوّى فيُرفض التعديل، أو يلحق فيرى الحجز/
   *  الحالة الجديدة فيتخطى الطلب — لا دفع مزدوج من النافذة بين
   *  قراءة الحالة والحفظ. mutate ترجع false لو الحالة المطلوبة
   *  موجودة أصلًا (idempotent، بلا حفظ ولا تدقيق). */
  private async mutateApprovedRefund(
    r: RefundRequest, errorAr: string,
    mutate: (fresh: RefundRequest) => boolean,
    // Phase4 money: optional in-transaction guard (advisory lock +
    // re-check) run under the wallet lock before the mutation, so a
    // proof-dedup check and the write it protects are atomic across
    // different wallets/refunds — the old read-then-write dedup let
    // two concurrent submissions reuse one receipt/photo.
    guard?: (tx: EntityManager) => Promise<void>,
  ): Promise<boolean> {
    return this.ds.transaction(async (tx) => {
      await this.lockWallet(tx, r.userId, r.vendorId);
      if (guard) await guard(tx);
      const fresh = await tx.findOne(RefundRequest, { where: { id: r.id } });
      if (!fresh || fresh.status !== 'approved') throw new BadRequestException(errorAr);
      const changed = mutate(fresh);
      if (changed) await tx.save(fresh);
      Object.assign(r, fresh);
      return changed;
    });
  }

  /** Credit an approved refund to the customer's refunds-only wallet
   *  (per business) and mark the source order/booking 'refunded'.
   *  Called exactly once per approval — approve paths either approve
   *  a pending request (one credit) or create an already-approved one
   *  (one credit). A 0-amount approval (defective replacement) writes
   *  no ledger row: no money moves.
   *  المرتجع السالب (2026-12-08 — رصيد التاجر = مبيعاته): الترتيب
   *  هنا هو الخصم من المبيعات أولًا ثم إضافة المحفظة — تعليم الطلب/
   *  الحجز «مسترد» (الذي يُنزل المبلغ من مبيعات التاجر في التقارير)
   *  يحدث قبل كتابة قيد المحفظة، وفي نفس المعاملة عندما يُمرَّر em
   *  (فلا محفظة بلا خصم مبيعات أبدًا). */
  private async creditWalletForApproved(r: RefundRequest, admin: AuthedUser, em?: EntityManager, opts: { markRefunded?: boolean } = {}) {
    // R35 (refunds D5) — when `em` is given, every write lands in
    // that transaction (approveRefund's claim + credit commit or roll
    // back together); without it the old repo behaviour is kept for
    // the direct-admin-refund callers.
    const ledger = em ? em.getRepository(WalletLedgerEntry) : this.ledger;
    const orders = em ? em.getRepository(Order) : this.orders;
    const bookings = em ? em.getRepository(Booking) : this.bookings;
    if (em && Number(r.amount) > 0) await this.lockWallet(em, r.userId, r.vendorId);
    // أولًا: الخصم من مبيعات التاجر — تعليم الأصل «مسترد» (مرتجع
    // سالب بقيمة المبلغ) قبل أي إضافة لمحفظة العميل.
    // Refund loop — استرداد جزئي (قبول جزئي) لا يعلّم الطلب كله
    // «مسترد»: الطلب يبقى مدفوعًا ويكمل تجهيزه بباقي أصنافه؛ مبلغ
    // الاسترداد الجزئي يعيش على صف طلب الاسترداد نفسه.
    if (opts.markRefunded !== false) {
      if (r.kind === 'order' && r.orderId) {
        const o = await orders.findOne({ where: { id: r.orderId } });
        if (o && o.paymentStatus !== 'refunded') {
          o.paymentStatus = 'refunded';
          o.refundAmount = round2(Number(r.amount));
          o.refundReason = r.reason ?? r.ruleLabelAr ?? undefined;
          o.refundedAt = new Date();
          await orders.save(o);
        }
      }
      if (r.kind === 'booking' && r.bookingId) {
        const b = await bookings.findOne({ where: { id: r.bookingId } });
        if (b && b.paymentStatus !== 'refunded') {
          b.paymentStatus = 'refunded';
          await bookings.save(b);
        }
      }
    }
    // ثانيًا: إضافة المحفظة (بعد الخصم من المبيعات).
    if (Number(r.amount) > 0) {
      // Finance audit #12: idempotent per refund request — a double
      // call (retry/race outside the approve CAS) must not credit
      // twice. DB backstop: partial unique index on
      // (refundRequestId) WHERE kind='refund_credit' (migration
      // audit-finance-wallet-credit-unique.sql).
      const already = await ledger.findOne({
        where: { refundRequestId: r.id, kind: 'refund_credit' },
      });
      if (already) return;
      const rawBalance = await this.walletBalancePiasters(r.userId, r.vendorId, em);
      await ledger.save(ledger.create({
        userId: r.userId, vendorId: r.vendorId, refundRequestId: r.id,
        // Fix round 21 (Z4): snapshot the vendor name — the history
        // must keep it after the business is deleted.
        vendorName: await this.merchantNameOf(r.vendorId),
        // Fix round 25 (Z4): snapshot the request number too — same
        // reason (the request row may go with a deleted business).
        requestNumber: r.requestNumber,
        kind: 'refund_credit', amount: round2(Number(r.amount)),
        // D-3: from the RAW sum (clamped only for the >= 0 CHECK) —
        // a credit over a negative ledger must not overstate it.
        balanceAfter: this.balanceAfterOf(rawBalance + toPiasters(r.amount)),
        note: `استرداد معتمد ${r.requestNumber} — ${r.ruleLabelAr ?? ''}`,
      }));
    }
  }

  /** Auto-deduct inside the createOrder transaction (note 5): spend the
   *  customer's refund balance with THIS business on his next invoice
   *  from that business, up to the online total. FIFO over the oldest
   *  APPROVED requests first, so each request settles in order; a
   *  request whose remaining hits 0 becomes 'settled_wallet'. Only
   *  'approved' requests are consumable — a request awaiting cash-proof
   *  approval is not spent (its money is on its way out as cash), and
   *  neither is one HELD for cash payout (R35 D7: cashHold) — spending
   *  it here between the handover and the photo proof would pay the
   *  vendor twice.
   *  Returns the applied amount (0 when there is no balance). */
  private async applyWalletCreditTx(
    tx: EntityManager, userId: string, vendorId: string, orderId: string, total: number,
  ): Promise<number> {
    // القفل قبل قراءة الرصيد: طلبان متزامنان لنفس العميل عند نفس
    // النشاط يتسلسلان، والتاني يقرأ الرصيد بعد خصم الأول.
    await this.lockWallet(tx, userId, vendorId);
    // D-3: spendable balance from SQL SUM (negative alarms + reads 0,
    // so a broken ledger spends nothing); rows load only for the FIFO
    // per-request plan once there is something to spend.
    const balance = await this.walletBalance(userId, vendorId, tx);
    if (balance <= 0 || round2(total) <= 0) return 0;
    const entries = await tx.find(WalletLedgerEntry, { where: { userId, vendorId } });
    // R35 (refunds D7 / D-04) — a request HELD for cash payout is NOT
    // spent here: its money is on its way out as cash, and spending it
    // on a later order between the handover and the photo proof would
    // pay the vendor twice. Only approved + unheld requests are
    // consumable (cash_pending_admin was already excluded the same way).
    const requests = await tx.find(RefundRequest, {
      where: { userId, vendorId, status: 'approved', cashHold: false }, order: { createdAt: 'ASC' },
    });
    // Plan the FIFO consumption in memory first (no partial writes).
    const plan: { r: RefundRequest; take: number }[] = [];
    let toSpend = Math.min(balance, round2(total));
    for (const r of requests) {
      if (toSpend <= 0) break;
      const remainingP = entries.filter((e) => e.refundRequestId === r.id)
        .reduce((s, e) => s + toPiasters(e.amount), 0n);
      if (remainingP < 0n) {
        await this.alarmNegativeLedger(
          { kind: 'request', refundRequestId: r.id, userId, vendorId }, remainingP);
      }
      const remaining = fromPiasters(remainingP);
      if (remaining <= 0) continue;
      const take = Math.min(remaining, toSpend);
      plan.push({ r, take });
      toSpend = round2(toSpend - take);
    }
    const applied = plan.reduce((s, p) => s + p.take, 0);
    if (applied <= 0) return 0;
    // Fix round 21 (Z4): snapshot the vendor name on every spend row.
    const vendorName = await this.merchantNameOf(vendorId);
    let running = balance;
    for (const { r, take } of plan) {
      running = round2(running - take);
      await tx.save(tx.create(WalletLedgerEntry, {
        userId, vendorId, refundRequestId: r.id, orderId,
        vendorName,
        // Fix round 25 (Z4): snapshot the request number (see
        // creditWalletForApproved).
        requestNumber: r.requestNumber,
        kind: 'wallet_spend', amount: -take, balanceAfter: running,
        note: `خصم تلقائي من رصيد الاسترداد ${r.requestNumber} في الطلب الجديد`,
      }));
      const remainingP = entries.filter((e) => e.refundRequestId === r.id)
        .reduce((s, e) => s + toPiasters(e.amount), 0n) - toPiasters(take);
      const remaining = fromPiasters(remainingP);
      if (remaining <= 0) {
        r.status = 'settled_wallet';
        r.settledAt = new Date();
        await tx.save(r);
      }
    }
    return round2(applied);
  }

  /** Reverse a wallet spend: an order that consumed refund credit
   *  was cancelled BEFORE payment, so the credit returns to the
   *  customer's per-business balance (one reversal entry per original
   *  spend debit, against the same refund request). A request that the
   *  spend had settled flips back to `approved` — the money is owed
   *  again. Never called for paid orders (their refund request covers
   *  the full value instead). */
  private async reverseWalletSpend(o: Order): Promise<void> {
    if (!o.vendorId) return;
    const vendorId = o.vendorId;
    // معاملة + قفل المحفظة + منع عكس مكرر: عكسان متزامنان (إلغاء
    // مكرر من مسارين) كانا يرجّعان الرصيد مرتين.
    await this.ds.transaction(async (tx) => {
      await this.lockWallet(tx, o.userId, vendorId);
      const spends = await tx.find(WalletLedgerEntry, {
        where: { orderId: o.id, kind: 'wallet_spend' }, order: { createdAt: 'ASC' },
      });
      if (!spends.length) return;
      const already = await tx.find(WalletLedgerEntry, {
        where: { orderId: o.id, kind: 'spend_reversal' },
      });
      if (already.length) return;
      // D-3: running balance from the RAW SQL sum (alarms if negative);
      // balanceAfter clamps only for the >= 0 CHECK.
      let running = await this.walletBalancePiasters(o.userId, vendorId, tx);
      const vendorName = await this.merchantNameOf(vendorId);
      for (const spend of spends) {
        const back = round2(Math.abs(Number(spend.amount)));
        running += toPiasters(back);
        const r = spend.refundRequestId
          ? await tx.findOne(RefundRequest, { where: { id: spend.refundRequestId } })
          : null;
        await tx.save(tx.create(WalletLedgerEntry, {
          userId: o.userId, vendorId,
          vendorName,
          refundRequestId: spend.refundRequestId ?? undefined, orderId: o.id,
          requestNumber: r?.requestNumber ?? undefined,
          kind: 'spend_reversal', amount: back,
          balanceAfter: this.balanceAfterOf(running),
          note: 'إلغاء طلب غير مدفوع — إعادة رصيد الاسترداد المستخدم فيه',
        }));
        if (r && ['settled_wallet', 'settled_cash', 'settled_customer', 'cash_pending_admin'].includes(r.status)) {
          // العكس أعاد جزءًا من المال لذمة التاجر بعد تسوية الباقي
          // (كاش/تأكيد عميل) أو أثناء انتظار اعتماد إثبات الكاش:
          // الطلب المُسوّى لا يُصرف منه الرصيد العائد أبدًا (الصرف
          // للمعتمد فقط) فيتجمّد، وإثبات الكاش القديم كان سيُعتمد
          // على مبلغ أكبر مما دفعه التاجر فعلًا. يُعاد فتحه معتمدًا
          // بإثبات نظيف — الجزء العائد مستحق من جديد.
          r.status = 'approved';
          r.settledAt = null;
          r.cashHold = false;
          r.proofImageUrl = null;
          r.proofNote = null;
          r.proofImageSha = null;
          r.proofSubmittedAt = null;
          r.receiptNumber = null;
          r.payoutMethod = null;
          await tx.save(r);
        }
      }
    });
  }

  // ---- public refund / wallet API ----

  /** The published refund policy (rules + the corrected vendor-refused
   *  wording). Any signed-in user may read it — it is shown before
   *  payment. */
  /** R35 (S12/T-D3, D-08) — the published refund policy: the canonical
   *  texts, with the owner's stored overrides merged in (app_config
   *  `refund_policy` {texts}), plus the live bands. Any signed-in user
   *  may read it — it is shown before payment. */
  async refundPolicy() {
    const row = await this.config.findOne({ where: { key: 'refund_policy' } });
    const texts = (row?.value as { texts?: Record<string, unknown> } | null)?.texts;
    const policy = REFUND_POLICY.map((s) => {
      const t = texts?.[s.scope];
      return typeof t === 'string' && t.trim() ? { ...s, ruleAr: t } : s;
    });
    return {
      policy,
      bands: await this.refundBands(),
      noTopUp: true,
      noteAr: 'المحفظة للاستردادات فقط — لا يوجد شحن رصيد: الرصيد يزيد فقط باسترداد معتمد، وينقص فقط بالصرف في طلب تالٍ من نفس النشاط أو بالاسترداد النقدي المعتمد من الإدارة.',
    };
  }

  /** «محفظتي» — the customer's refunds-only wallet: total balance,
   *  per-business balances (which business owes how much), the full
   *  ledger, and refund requests still awaiting admin review. */
  async getWallet(user: AuthedUser) {
    const entries = await this.ledger.find({ where: { userId: user.id }, order: { createdAt: 'DESC' } });
    const vendorIds = [...new Set(entries.map((e) => e.vendorId))];
    const vendors = vendorIds.length
      ? await this.vendors.find({ where: vendorIds.map((id) => ({ id })) })
      : [];
    const vById = new Map(vendors.map((v) => [v.id, v]));
    const byVendorP = new Map<string, bigint>();
    for (const e of entries) {
      byVendorP.set(e.vendorId, (byVendorP.get(e.vendorId) ?? 0n) + toPiasters(e.amount));
    }
    // D-3: a negative per-business total alarms instead of vanishing
    // behind the > 0 display filter below (API shape unchanged).
    for (const [vendorId, piasters] of byVendorP) {
      await this.alarmNegativeLedger({ kind: 'wallet', userId: user.id, vendorId }, piasters);
    }
    const byVendor = new Map([...byVendorP].map(([k, v]) => [k, fromPiasters(v)]));
    // Fix round 21 (Z4): the name comes from the per-entry snapshot
    // first — a deleted business has no live row to join against.
    // Pre-round-21 rows (vendorName null) still use the live join.
    const snapName = new Map<string, string>();
    for (const e of entries) {
      if (e.vendorName && !snapName.has(e.vendorId)) snapName.set(e.vendorId, e.vendorName);
    }
    const vendorNameOf = (vendorId: string, fallback?: string | null) =>
      snapName.get(vendorId) ?? vById.get(vendorId)?.nameAr ?? fallback ?? null;
    const perVendor = [...byVendor.entries()]
      .filter(([, b]) => b > 0)
      .map(([vendorId, balance]) => ({
        vendorId, vendorName: vendorNameOf(vendorId), balance,
      }))
      .sort((a, b) => b.balance - a.balance);
    const totalBalance = round2(perVendor.reduce((s, p) => s + p.balance, 0));
    const pendingRequests = await this.refunds.find({
      where: [
        { userId: user.id, status: 'pending' },
        { userId: user.id, status: 'cash_pending_admin' },
      ],
      order: { createdAt: 'DESC' },
    });
    // Refund loop §2 — استردادات معتمدة بانتظار دفع التاجر أو تأكيد
    // العميل (أو متنازع عليها): المال في المحفظة لكنه معلّق — قسم
    // مستقل في «محفظتي» يوضح للعميل مَن لسه مدفعش. المتبقي > 0 فقط
    // (المُسوَّى بالكامل لا يظهر).
    const awaitingRequests = await this.refunds.find({
      where: [
        { userId: user.id, status: 'approved' },
        { userId: user.id, status: 'disputed' },
      ],
      order: { createdAt: 'DESC' },
    });
    const awaitingRefunds = (await this.presentRefunds(awaitingRequests))
      .filter((r) => (r.remainingBalance ?? 0) > 0);
    const allMyRefunds = await this.refunds.find({ where: { userId: user.id } });
    const reqNumbers = new Map(allMyRefunds.map((r) => [r.id, r.requestNumber]));
    // Refund loop §2 — تفصيلة الطلب/الحجز على كل قيد دفتر مرتبط
    // باسترداد (المبلغ + التاجر + رقم الطلب + الأصناف + التاريخ +
    // المبلغ الأصلي)، حتى يعرف العميل كل جنيه من مين وعن إيه.
    const detailByRequest = new Map<string, unknown>();
    for (const rid of [...new Set(entries.map((e) => e.refundRequestId).filter((x): x is string => !!x))]) {
      const rr = allMyRefunds.find((r) => r.id === rid);
      if (rr) detailByRequest.set(rid, await this.orderDetailFor(rr));
    }
    return {
      userId: user.id,
      totalBalance,
      perVendor,
      entries: entries.map((e) => ({
        ...e,
        amount: Number(e.amount),
        balanceAfter: Number(e.balanceAfter),
        vendorName: vendorNameOf(e.vendorId, e.vendorName),
        // Fix round 25 (Z4): the number comes from the per-entry
        // snapshot first — a deleted business's refund-request row
        // no longer takes the history's reference with it.
        // Pre-round-25 rows (snapshot null) still use the live join.
        requestNumber: e.refundRequestId
          ? (e.requestNumber ?? reqNumbers.get(e.refundRequestId) ?? null)
          : null,
        orderDetail: e.refundRequestId ? (detailByRequest.get(e.refundRequestId) ?? null) : null,
      })),
      pendingRequests: await this.presentRefunds(pendingRequests),
      awaitingRefunds,
    };
  }

  private async narrowRefundsByScope(
    user: AuthedUser, list: RefundRequest[],
  ): Promise<RefundRequest[]> {
    if (user.role === 'admin' || !list.length) return list;
    const vendorIds = [...new Set(list.map((r) => r.vendorId))];
    const vendors = await this.vendors.find({
      where: vendorIds.map((id) => ({ id })),
    });
    const scopesByVendor = new Map<string, Record<string, string[]> | null>();
    for (const v of vendors) {
      scopesByVendor.set(v.id,
        await this.teamScopeNarrows(user, v, 'refunds.view'));
    }
    if (![...scopesByVendor.values()].some(Boolean)) return list;
    const bookingIds = [...new Set(list.map((r) => r.bookingId)
      .filter((x): x is string => !!x))];
    const bookings = bookingIds.length
      ? await this.bookings.find({ where: bookingIds.map((id) => ({ id })) })
      : [];
    const byBid = new Map(bookings.map((b) => [b.id, b]));
    return list.filter((r) => {
      const scopes = scopesByVendor.get(r.vendorId);
      if (!scopes) return true;
      const bk = r.bookingId ? byBid.get(r.bookingId) : undefined;
      return !!bk && resourceScopeAllows(scopes, 'refunds.view', bk.resourceId);
    });
  }

  /** The customer's own refund requests (every status). */
  async listMyRefunds(user: AuthedUser) {
    const list = await this.refunds.find({ where: { userId: user.id }, order: { createdAt: 'DESC' } });
    return this.presentRefunds(list);
  }

  /** All refund requests (owner) or the business's own (business
   *  owner). Optional ?status= / ?vendorId= filters. */
  async listRefunds(user: AuthedUser, opts: { status?: string; vendorId?: string }) {
    // Refund loop — مرشحان افتراضيان لحالة الدفع (المالك يرى
    // المتأخرة): awaiting_vendor_payment = معتمد بلا إثبات تحويل؛
    // awaiting_customer_confirmation = معتمد بإثبات بانتظار تأكيد
    // العميل. كلاهما يُقرأ من صفوف approved ثم يُصفَّى في الذاكرة.
    const virtual = opts.status === 'awaiting_vendor_payment' || opts.status === 'awaiting_customer_confirmation';
    const dbStatus = virtual ? 'approved' : opts.status;
    const virtualFilter = (list: RefundRequest[]) => virtual
      ? list.filter((r) => opts.status === 'awaiting_vendor_payment' ? !r.proofSubmittedAt : !!r.proofSubmittedAt)
      : list;
    if (user.role === 'admin') {
      const list = await this.refunds.find({
        where: {
          ...(dbStatus ? { status: dbStatus as RefundRequest['status'] } : {}),
          ...(opts.vendorId ? { vendorId: opts.vendorId } : {}),
        },
        order: { createdAt: 'DESC' },
      });
      return this.presentRefunds(virtualFilter(list));
    }
    // R35 — role-column free + scoped: a vendor reads his businesses'
    // refunds; a scoped employee reads his scope vendor's.
    // F32: موظف منصة بلا نطاق يحمل refunds.view يقرأ استردادات المنصة
    // كلها (نفس قاعدة F16 في listOrders/listBookings) — وإلا بقيت
    // قراءة الاستردادات التي يعد بها دور المحاسب مستحيلة: القائمة
    // 403 بينما قراءة الاسترداد الواحد (getRefund عبر
    // employeeMayReadVendor) مسموحة له أصلًا.
    if (await this.unscopedStaffMayReadAll(user, 'refunds.view')) {
      const list = await this.refunds.find({
        where: {
          ...(opts.status ? { status: opts.status as RefundRequest['status'] } : {}),
          ...(opts.vendorId ? { vendorId: opts.vendorId } : {}),
        },
        order: { createdAt: 'DESC' },
      });
      return this.presentRefunds(list);
    }
    const ids = await this.readableVendorIds(user, 'refunds.view');
    if (!ids.length) throw new ForbiddenException('الحساب ده مش حساب نشاط — مفيش استردادات نشاط تتعرض له.');
    const list = await this.refunds.find({
      where: ids.map((id) => ({
        vendorId: id,
        ...(dbStatus ? { status: dbStatus as RefundRequest['status'] } : {}),
      })),
      order: { createdAt: 'DESC' },
    });
    // Clinic scope: refunds.view scoped to named doctors narrows
    // booking refunds to those doctors; order refunds excluded.
    const narrowed = await this.narrowRefundsByScope(user, list);
    return this.presentRefunds(virtualFilter(narrowed));
  }

  async getRefund(id: string, user: AuthedUser) {
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const r = await this.refunds.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الاسترداد غير موجود');
    if (user.role === 'admin' || r.userId === user.id) return this.presentRefund(r);
    const mine = await this.vendors.find({ where: { ownerId: user.id } });
    if (mine.some((v) => v.id === r.vendorId)) return this.presentRefund(r);
    // Clinic scope: a named-doctor refunds.view team grant does not
    // open another doctor's (or an order) refund.
    const refundVendor = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (refundVendor) {
      const scopes = await this.teamScopeNarrows(user, refundVendor, 'refunds.view');
      if (scopes) {
        const bk = r.bookingId
          ? await this.bookings.findOne({ where: { id: r.bookingId } }) : null;
        if (!bk || !resourceScopeAllows(scopes, 'refunds.view', bk.resourceId)) {
          throw new ForbiddenException('طلب الاسترداد ده خارج نطاق الأطباء/الموارد المخوّل لك');
        }
        return this.presentRefund(r);
      }
    }
    // R35 — a scoped employee reads his scope vendor's refund requests.
    if (await this.employeeMayReadVendor(user, r.vendorId, 'refunds.view')) {
      return this.presentRefund(r);
    }
    throw new ForbiddenException('طلب الاسترداد ده مش طلبك.');
  }

  /** Customer submits a refund request for a cancelled/paid order or
   *  booking (note 18's live case: an already-cancelled paid order
   *  with no refund anywhere gets one here). An active paid order/
   *  booking is cancelled first (same rules engine, same request).
   *  An UNPAID order/booking is never cancelled by this endpoint:
   *  nothing was paid, so the request is recorded as a visible
   *  rejected zero-amount outcome (rule 'not_paid') and the
   *  order/booking stays active awaiting payment. A delivered order
   *  needs defective=true (replacement, no money).
   *  Duplicate live requests are a 409. */
  async requestRefund(user: AuthedUser, dto: CreateRefundDto) {
    if (!dto.orderId && !dto.bookingId) {
      throw new BadRequestException('حدد الطلب أو الحجز اللي عاوز تسترد فلوسه الأول.');
    }
    if (dto.orderId && dto.bookingId) {
      throw new BadRequestException('اختر طلبًا واحدًا أو حجزًا واحدًا بس لطلب الاسترداد.');
    }
    // إصلاح فلوس (1): التعارض 409 لما المستحق كله محسوب أصلًا في
    // طلب حي بس — استرداد جزئي سابق يسيب الباقي لطلب تكميلي،
    // ورفض صفري ما يمنعش حاجة.
    const assertNoLiveDuplicate = async (
      where: { orderId: string } | { bookingId: string },
      comp: RefundComputation, labelAr: string,
    ) => {
      // بلا إرجاع مبكر عند صفر: طلب حي قائم (معتمد/معلّق) على طلب
      // ملغي/مسلّم يعيد حساب المستحق صفرًا (المال اتحسم خلاص)،
      // فكان الطلب المكرر يرجع القديم بصمت بدل 409 المعلن.
      // supplementary(0)=0 فينطبق نفس شرط التعارض؛ الرفض الصفري
      // وحده مش حي فلا يمنع طلبًا جديدًا (استبدال معيب بعد رفض).
      const rows = await this.refunds.find({ where });
      const liveRows = rows.filter((r) =>
        ['pending', 'approved', 'cash_pending_admin', 'disputed'].includes(r.status));
      // استبدال معيب (صفر) حق مختلف عن استرداد مالي سابق: لا يمنعه
      // إلا طلب استبدال حي بنفس القاعدة.
      const live = comp.amount <= 0 && comp.rule === 'defective_replacement'
        ? liveRows.some((r) => r.rule === 'defective_replacement')
        : liveRows.length > 0;
      if (live && supplementaryRefundAmount(comp.amount, rows) <= 0) {
        throw new ConflictException(`فيه طلب استرداد قائم على ${labelAr} ده بالفعل — استنى حسمه قبل ما تطلب استرداد تاني.`);
      }
    };
    if (dto.orderId) {
      if (!UUID_RE.test(dto.orderId)) throw new NotFoundException('الطلب غير موجود');
      const o = await this.orders.findOne({ where: { id: dto.orderId } });
      if (!o) throw new NotFoundException('الطلب غير موجود');
      if (o.isOpenRequest) {
        throw new BadRequestException('الطلب المفتوح كاش عند التسليم — مفيش مبلغ أونلاين يتسترد');
      }
      if (user.role !== 'admin' && o.userId !== user.id) {
        throw new ForbiddenException('الطلب ده مش طلبك — الاسترداد لصاحب الطلب بس.');
      }
      if (o.status === 'delivered' && !dto.defective) {
        throw new BadRequestException('الطلب المسلَّم استرداده لمنتج معيب بس (استبدال) — اكتب سبب العيب في طلب الاسترداد.');
      }
      const terminal = o.status === 'delivered' || o.status === 'cancelled';
      const comp = await this.orderRefundComputation(o, {
        // المؤكد بس: مدفوع أونلاين أو COD مسلَّم محصَّل؛ إيصال
        // معلّق على طلب ملغي لا يُسترد قبل تأكيده (بند 3).
        paid: terminal ? orderMoneyCollected(o) : (o.paymentStatus === 'paid' || o.paymentStatus === 'partially_paid'),
        orderStatus: o.status,
        dispatched: await this.orderWasDispatched(o),
        defective: dto.defective,
      });
      await assertNoLiveDuplicate({ orderId: o.id }, comp, 'الطلب');
      if (!terminal && (o.paymentStatus === 'paid' || o.paymentStatus === 'partially_paid')) {
        // Active paid order: cancel first (same rules engine, same
        // request — تكميلي بالباقي لو فيه جزئي سابق).
        const cancelled = await this.cancelOrder(o.id, user, dto.reason ?? 'طلب استرداد');
        return cancelled.refund?.request
          ?? (await this.presentRefund((await this.refunds.findOne({ where: { orderId: o.id }, order: { createdAt: 'DESC' } }))!));
      }
      // Terminal or unpaid active: price from stored state, never
      // cancel an unpaid order here (Z2) — visible zero outcome.
      const { request } = await this.createRefundRequest({
        userId: o.userId, vendorId: o.vendorId!, kind: 'order', orderId: o.id,
        comp, reason: dto.reason, actorId: user.id,
      });
      return this.presentRefund(request);
    }
    if (!UUID_RE.test(dto.bookingId!)) throw new NotFoundException('الحجز غير موجود');
    const b = await this.bookings.findOne({ where: { id: dto.bookingId } });
    if (!b) throw new NotFoundException('الحجز غير موجود');
    if (user.role !== 'admin' && b.userId !== user.id) {
      throw new ForbiddenException('الحجز ده مش حجزك — الاسترداد لصاحب الحجز بس.');
    }
    const vendorId = await this.vendorIdForBooking(b);
    if (!vendorId) throw new BadRequestException('الحجز ده مش مربوط بنشاط — راجع الإدارة لاسترداده.');
    const comp = await this.bookingRefundComputation(b);
    await assertNoLiveDuplicate({ bookingId: b.id }, comp, 'الحجز');
    // إصلاح فلوس (4): حجز مدفوع جزئيًا (عربون مؤكد،
    // partially_paid أو إيصال باقي معلّق فوق عربون) كان ينشأ له
    // طلب استرداد من غير إلغاء الحجز — العميل ياخد العربون
    // والحجز يفضل قائمًا. أي مال مؤكد على حجز نشط يربط
    // الاسترداد بالإلغاء أولًا زي المدفوع كاملًا بالظبط.
    const hasConfirmedMoney = bookingConfirmedPaidAmount(b) > 0 || b.paymentStatus === 'paid';
    if (b.status !== 'completed' && b.status !== 'cancelled' && hasConfirmedMoney) {
      const cancelled = await this.cancelBooking(b.id, user, dto.reason ?? 'طلب استرداد');
      return cancelled.refund?.request
        ?? (await this.presentRefund((await this.refunds.findOne({ where: { bookingId: b.id }, order: { createdAt: 'DESC' } }))!));
    }
    // Completed / cancelled / no confirmed money: price from stored
    // state (zero visible outcome for unconfirmed), never cancel an
    // unpaid booking here (Z2 twin).
    const { request } = await this.createRefundRequest({
      userId: b.userId, vendorId, kind: 'booking', bookingId: b.id,
      comp, reason: dto.reason, actorId: user.id,
    });
    return this.presentRefund(request);
  }

  /** Admin approves a pending refund request (note 6 decision: admin
   *  approval is REQUIRED). The credit lands in the customer's
   *  refunds-only wallet immediately and the business's next
   *  settlement shows it as a pending deduction. Idempotent: an
   *  already-approved request returns as-is (no second credit).
   *  R35 (refunds D5) — atomic: the status flip and the wallet credit
   *  commit or roll back together. The claim is a conditional UPDATE
   *  (… WHERE status='pending'): two concurrent approves of the same
   *  request cannot both claim it, so the wallet is credited exactly
   *  once — the old sequential save() pair could double-credit. */
  /** Task C: a delegated refunds.execute holder may not decide a
   *  refund he requested himself, nor one owed by his own activity. */
  private async assertRefundNotSelf(admin: AuthedUser, r: RefundRequest) {
    await assertNotSelfDealing(this.ds, admin, r.userId);
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    await assertNotSelfDealing(this.ds, admin, v?.ownerId);
  }
  async approveRefund(id: string, admin: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const pre = await this.refunds.findOne({ where: { id } });
    if (pre) {
      await this.assertRefundNotSelf(admin, pre);
      // Own-activity delegation: explicit refunds.execute team grant
      // at THIS refund's vendor passes; other activity = 403.
      // Owner / unscoped platform delegate unchanged.
      await assertOwnerOrGrantedForVendor(this.ds, admin, pre.vendorId, ['refunds.execute']);
    }
    const qr = this.ds.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    let r: RefundRequest;
    // G4 — set inside the transaction when the pin is healed (see below).
    let destinationHealed = false;
    try {
      const claimed = await qr.manager.createQueryBuilder()
        .update(RefundRequest)
        .set({ status: 'approved', reviewedBy: admin.id, reviewedAt: new Date() })
        .where('id = :id AND status = :st', { id, st: 'pending' })
        .execute();
      if ((claimed.affected ?? 0) === 0) {
        const cur = await qr.manager.findOne(RefundRequest, { where: { id } });
        await qr.rollbackTransaction();
        if (!cur) throw new NotFoundException('طلب الاسترداد غير موجود');
        if (['approved', 'settled_cash', 'settled_wallet'].includes(cur.status)) {
          return this.presentRefund(cur);
        }
        if (cur.status === 'cash_pending_admin') {
          throw new BadRequestException('إثبات الدفع النقدي مستني الاعتماد — اعتمده من مسار اعتماد الكاش.');
        }
        throw new BadRequestException('طلب الاسترداد ده اترفض قبل كده — مفيش اعتماد بعده.');
      }
      r = (await qr.manager.findOne(RefundRequest, { where: { id } }))!;
      // G4 (fix-s4-n1) — ENFORCE the pin before money moves: the pin
      // is snapshotted at request creation, but a receipt can be
      // confirmed AFTER the request was created (e.g. the order was
      // cancelled while the receipt was still pending), leaving a
      // stale/empty pin. If a confirmed receipt now exists and the
      // pin disagrees with it, heal the pin from the receipt inside
      // this same transaction — the approval never credits a refund
      // whose destination is wrong or unknown. The heal is
      // audit-logged below (refund.destination_healed).
      // MoneyWF audit: a legacy/orphaned request with no parent id
      // used to 500 here (TypeORM refuses a null where value) and
      // could never be approved. No parent = no receipt to heal
      // from; the approval proceeds on the pinned snapshot.
      const parentId = r.kind === 'order' ? r.orderId : r.bookingId;
      const confirmedReceipt = parentId ? await qr.manager.findOne(PaymentReceipt, {
        where: r.kind === 'order'
          ? { kind: 'order', orderId: parentId, status: 'confirmed' }
          : { kind: 'booking', bookingId: parentId, status: 'confirmed' },
        order: { confirmedAt: 'DESC' },
      }) : null;
      if (confirmedReceipt && (r.originalMethod !== confirmedReceipt.method || r.originalReference !== confirmedReceipt.receiptNumber)) {
        await qr.manager.update(RefundRequest, { id: r.id }, {
          originalMethod: confirmedReceipt.method,
          originalReference: confirmedReceipt.receiptNumber,
        });
        r.originalMethod = confirmedReceipt.method;
        r.originalReference = confirmedReceipt.receiptNumber;
        destinationHealed = true;
      }
      // Finance audit #15: re-check cumulative entitlement at
      // approve time — supplementary + direct refunds approved in
      // between must not push total refunds past the original paid
      // total (snapshot; partial-offer rows excluded, they already
      // reduced the order total).
      {
        const siblings = parentId ? await qr.manager.find(RefundRequest, {
          where: r.kind === 'order' ? { orderId: parentId } : { bookingId: parentId },
        }) : [r];
        // سقف الطلب المحصّل فعلًا (عربون الجزئي) لا لقطة الإجمالي —
        // تدقيق فلوس 2026-12-15. الحجز يبقى بلقطة إجماليه (مستحقه
        // مسعَّر من paidAmount المؤكد أصلًا). الجزئي المعتمد يدخل
        // في المحسوب: مجموع كل الاستردادات لا يعدّي المحصّل.
        const parentOrder = r.kind === 'order' && parentId
          ? await qr.manager.findOne(Order, { where: { id: parentId } }) : null;
        const cap = parentOrder
          ? orderCollectedAmount(parentOrder)
          : Math.max(0, ...siblings.map((x) => Number(x.originalTotal ?? 0)),
            Number(r.originalTotal ?? 0));
        const approvedOthers = siblings
          .filter((x) => x.id !== r.id
            && ['approved', 'cash_pending_admin', 'settled_cash', 'settled_wallet', 'settled_customer', 'disputed'].includes(x.status))
          .reduce((sum, x) => sum + Number(x.amount ?? 0), 0);
        if (cap > 0
          && round2(approvedOthers + Number(r.amount)) > round2(cap) + 0.005) {
          throw new BadRequestException('مجموع الاستردادات هيعدّي المبلغ المدفوع أصلًا — راجع الاستردادات السابقة الأول');
        }
      }
      await this.creditWalletForApproved(r, admin, qr.manager);
      await qr.commitTransaction();
    } catch (e) {
      if (qr.isTransactionActive) await qr.rollbackTransaction().catch(() => undefined);
      throw e;
    } finally {
      await qr.release();
    }
    if (destinationHealed) {
      await this.audit.save(this.audit.create({
        actorId: admin.id, action: 'refund.destination_healed', resourceType: 'refund_request',
        resourceId: r.id, details: {
          requestNumber: r.requestNumber,
          originalMethod: r.originalMethod ?? null, originalReference: r.originalReference ?? null,
        },
      }));
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'refund.approved', resourceType: 'refund_request',
      resourceId: r.id, details: { requestNumber: r.requestNumber, amount: Number(r.amount) },
    }));
    // Fix round 26 (W2): snapshot-first — the vendor may already be
    // gone (a path-B hard-delete keeps the request row), so the live
    // join alone would name no business in the notification.
    const _r15mn2 = r.vendorName ?? (await this.merchantNameOf(r.vendorId));
    await this.notify(r.userId, 'refund', 'تم اعتماد الاسترداد',
      `اعتُمد استرداد ${Number(r.amount)} جنيه (${r.requestNumber}) من «${_r15mn2 ?? 'النشاط'}» — أُضيف إلى «محفظتي»`, { refundRequestId: r.id, merchantName: _r15mn2, vendorId: r.vendorId });
    // استرداد معتمد بعد كشف عمولة: متبقي الكشف يتسوّى على
    // المستحق الحقيقي فورًا، بلا رصيد وهمي (إصلاح فلوس
    // 2026-12-11). جهد إضافي — التسوية اليومية/عند القراءة
    // بتعوّض أي فشل هنا، والاسترداد نفسه التزم خلاص.
    if (r.vendorId) {
      await this.people.reconcileCommissionStatements(r.vendorId).catch(() => undefined);
    }
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (v) {
      const _r15cn3P = await this.customerPersonOf(r.userId);
      const _r15cn3 = _r15cn3P.name;
      await this.notify(v.ownerId, 'refund', 'اعتُمد استرداد من نشاطك',
        `اعتُمد الاسترداد ${r.requestNumber} لـ«${titledCustomerNameStandalone(_r15cn3P.gender, _r15cn3)}» بقيمة ${Number(r.amount)} جنيه — سيُخصم من تسويتك القادمة`, { refundRequestId: r.id, customerId: r.userId, customerName: _r15cn3, customerTitle: titledCustomerName(_r15cn3P.gender, _r15cn3) || null, merchantName: v.nameAr, vendorId: v.id });
      await this.notifyRefundTeam(v.id, 'اعتُمد استرداد من نشاطك',
        `اعتُمد الاسترداد ${r.requestNumber} بقيمة ${Number(r.amount)} جنيه في نشاط «${v.nameAr}»`,
        { refundRequestId: r.id, customerId: r.userId }, admin.id);
    }
    return this.presentRefund(r);
  }

  /** Admin rejects a pending refund request (with a reason the
   *  customer sees). */
  async rejectRefund(id: string, admin: AuthedUser, reason?: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const r = await this.refunds.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الاسترداد غير موجود');
    await this.assertRefundNotSelf(admin, r);
    await assertOwnerOrGrantedForVendor(this.ds, admin, r.vendorId, ['refunds.execute']);
    if (r.status !== 'pending') {
      throw new BadRequestException('طلب الاسترداد ده مش معلّق دلوقتي — اتحسم قبل كده.');
    }
    // Finance audit #12: CAS pending->rejected (a racing approve
    // must not be overwritten back to rejected after crediting).
    const rejectClaim = await this.refunds.update(
      { id: r.id, status: 'pending' },
      { status: 'rejected', rejectReason: reason ?? r.ruleLabelAr ?? 'رفضته الإدارة',
        reviewedBy: admin.id, reviewedAt: new Date() });
    if (!rejectClaim.affected) {
      throw new BadRequestException('طلب الاسترداد ده مش معلّق دلوقتي — اتحسم قبل كده.');
    }
    r.status = 'rejected';
    r.rejectReason = reason ?? r.ruleLabelAr ?? 'رفضته الإدارة';
    r.reviewedBy = admin.id;
    r.reviewedAt = new Date();
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'refund.rejected', resourceType: 'refund_request',
      resourceId: r.id, details: { requestNumber: r.requestNumber, reason: r.rejectReason },
    }));
    const _r15mn3 = await this.merchantNameOf(r.vendorId);
    await this.notify(r.userId, 'refund', 'رُفض طلب الاسترداد',
      `رُفض طلب الاسترداد ${r.requestNumber} من «${_r15mn3 ?? 'النشاط'}» — ${r.rejectReason}`, { refundRequestId: r.id, merchantName: _r15mn3, vendorId: r.vendorId });
    // FINISH-LINE (notifications-audit): the rejection told the vendor
    // nothing, although the request is money out of his settlement —
    // he only learned of the request itself, never its outcome.
    const _rjV = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (_rjV) {
      const _rjCnP = await this.customerPersonOf(r.userId);
      await this.notify(_rjV.ownerId, 'refund', 'رُفض طلب استرداد من نشاطك', `رُفض طلب الاسترداد ${r.requestNumber} لـ«${titledCustomerNameStandalone(_rjCnP.gender, _rjCnP.name)}» — ${r.rejectReason}`, { refundRequestId: r.id, customerId: r.userId, customerName: _rjCnP.name, customerTitle: titledCustomerName(_rjCnP.gender, _rjCnP.name) || null, merchantName: _r15mn3, vendorId: r.vendorId });
      await this.notifyRefundTeam(_rjV.id, 'رُفض طلب استرداد من نشاطك',
        `رُفض طلب الاسترداد ${r.requestNumber} في نشاط «${_rjV.nameAr}» — ${r.rejectReason}`,
        { refundRequestId: r.id, customerId: r.userId }, admin.id);
    }
    return this.presentRefund(r);
  }

  /** The business submits cash-payout proof (note 6): a photo of the
   *  customer receiving the cash, or the payment receipt. Only after
   *  the business has paid AND the owner approves the proof (next
   *  endpoint) does the wallet balance return to zero. */
  async submitCashProof(id: string, user: AuthedUser, dto: CashProofDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const r = await this.refunds.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الاسترداد غير موجود');
    const v = await this.assertRefundSettlementActor(r, user, 'صاحب النشاط بس هو اللي يقدر يرفع إثبات الدفع النقدي للاسترداد.');
    if (r.status !== 'approved') {
      throw new BadRequestException('إثبات الدفع النقدي لطلب استرداد معتمد بس — الطلب ده لسه مش معتمد.');
    }
    // R35 (refunds D4) — defence in depth behind the DTO's
    // @IsNotEmpty(): a blank proof must never reach the ledger —
    // the old code stored whatever arrived and approveCashPayout
    // then zeroed the wallet with zero evidence on file.
    if (typeof dto.proofImageUrl !== 'string' || !dto.proofImageUrl.trim()) {
      throw new BadRequestException('صورة إثبات الدفع النقدي إجبارية — ارفق صورة التسليم النقدي.');
    }
    if (!isOwnSensitivePhotoUrl(dto.proofImageUrl, user.id)) {
      throw new BadRequestException(SENSITIVE_PHOTO_NOT_OWN_ERROR_AR);
    }
    if (Number(r.amount) <= 0) {
      throw new BadRequestException('طلب الاسترداد ده مفيهوش مبلغ يتدفع كاش.');
    }
    // Phase4 money: cash proof photo is evidence money left the
    // vendor — the same photo must not settle two refunds (the
    // transfer-proof path already deduped by SHA-256; the cash path
    // stored no hash at all, so one photo could zero many wallets
    // on admin approval). Hash when readable (data URL always is);
    // an unfetchable upload URL stays fail-open with the audit row
    // payoutProofPhotoHash already writes, never blocking a legit
    // cash handover on a fetch failure.
    const photoSha = await this.payoutProofPhotoHash(dto.proofImageUrl, user.id, r);
    if (photoSha) {
      const others = await this.refunds.find({ where: { proofImageSha: photoSha } });
      if (others.some((x) => x.id !== r.id)) {
        throw new ConflictException('صورة إثبات الكاش دي مستخدمة قبل كده في استرداد تاني — كل عملية دفع ليها إثباتها الخاص');
      }
      // Prio-money: nor may it reuse a customer/dues receipt photo.
      await this.assertPayoutProofFreeCrossTable('', null, photoSha, user.id);
    }
    await this.mutateApprovedRefund(r,
      'إثبات الدفع النقدي لطلب استرداد معتمد بس — الطلب ده لسه مش معتمد.',
      (fresh) => {
        fresh.status = 'cash_pending_admin';
        fresh.proofImageUrl = dto.proofImageUrl;
        fresh.proofImageSha = photoSha;
        fresh.proofNote = dto.proofNote ?? null;
        return true;
      },
      photoSha ? async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`refund-proof-photo:${photoSha}`]);
        const clash = await tx.find(RefundRequest, { where: { proofImageSha: photoSha } });
        if (clash.some((x) => x.id !== r.id)) {
          throw new ConflictException('صورة إثبات الكاش دي مستخدمة قبل كده في استرداد تاني — كل عملية دفع ليها إثباتها الخاص');
        }
        await this.assertPayoutProofFreeCrossTable('', null, photoSha, user.id, tx);
      } : undefined);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'refund.cash_proof_submitted', resourceType: 'refund_request',
      resourceId: r.id, details: { requestNumber: r.requestNumber, proofImageUrl: dto.proofImageUrl },
    }));
    // R35 (S11-D-07) — same fix as the refund-request notify above:
    // every active admin (not just the first admin row), with the
    // 'refund_review' bell action.
    const _r15cn4P = await this.customerPersonOf(r.userId);
    const _r15cn4 = _r15cn4P.name;
    const _r15mn4 = await this.merchantNameOf(r.vendorId);
    await this.notifyAdmins('refund', 'إثبات استرداد نقدي بانتظار الاعتماد',
      `النشاط «${_r15mn4 ?? ''}» أرفق إثبات دفع نقدي للاسترداد ${r.requestNumber} لـ«${titledCustomerNameStandalone(_r15cn4P.gender, _r15cn4)}» بقيمة ${Number(r.amount)} جنيه`, { refundRequestId: r.id, actionKind: 'refund_review', customerId: r.userId, customerName: _r15cn4, customerTitle: titledCustomerName(_r15cn4P.gender, _r15cn4) || null, merchantName: _r15mn4, vendorId: r.vendorId });
    await this.notifyVendorOwnerOfSettlement(v, user, 'أُرفق إثبات استرداد نقدي', `أرفق موظفك إثبات دفع نقدي للاسترداد ${r.requestNumber} بقيمة ${Number(r.amount)} جنيه — بانتظار اعتماد الإدارة`, { refundRequestId: r.id });
    return this.presentRefund(r);
  }

  /** R35 (refunds D7 / D-04) — the vendor RESERVES an approved refund
   *  for cash payout BEFORE handing the cash over. While held,
   *  applyWalletCreditTx skips the request, so the customer cannot
   *  spend the same money on a later order between the handover and
   *  the photo proof — the double-payment window the audit found.
   *  Intended vendor flow: hold → hand the cash over → submit the
   *  photo proof → owner approves. The hold changes no money: it only
   *  marks the request unspendable until the proof lands (or the hold
   *  is released). */
  async holdRefundForCash(id: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const r = await this.refunds.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الاسترداد غير موجود');
    const v = await this.assertRefundSettlementActor(r, user, 'صاحب النشاط بس هو اللي يقدر يحجز الاسترداد للدفع النقدي.');
    if (r.status !== 'approved') {
      throw new BadRequestException('حجز الاسترداد للدفع النقدي لطلب معتمد بس — الطلب ده لسه مش معتمد.');
    }
    const holdChanged = await this.mutateApprovedRefund(r,
      'حجز الاسترداد للدفع النقدي لطلب معتمد بس — الطلب ده لسه مش معتمد.',
      (fresh) => {
        if (fresh.cashHold) return false;
        fresh.cashHold = true;
        return true;
      });
    if (!holdChanged) return this.presentRefund(r);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'refund.cash_hold_set', resourceType: 'refund_request',
      resourceId: r.id, details: { requestNumber: r.requestNumber, amount: Number(r.amount) },
    }));
    const _r15mn6 = await this.merchantNameOf(r.vendorId);
    await this.notify(r.userId, 'refund', 'هندفع الاسترداد نقدًا',
      `النشاط «${_r15mn6 ?? ''}» حجز الاسترداد ${r.requestNumber} بقيمة ${Number(r.amount)} جنيه للدفع النقدي — لن يُخصم من فاتورتك التالية`, { refundRequestId: r.id, merchantName: _r15mn6, vendorId: r.vendorId });
    await this.notifyVendorOwnerOfSettlement(v, user, 'حُجز استرداد للدفع النقدي', `حجز موظفك الاسترداد ${r.requestNumber} بقيمة ${Number(r.amount)} جنيه للدفع النقدي`, { refundRequestId: r.id });
    return this.presentRefund(r);
  }

  /** Release a cash hold (vendor or owner): the approved balance
   *  becomes spendable on the customer's next order from this
   *  business again. Only an approved + held request can be
   *  released — a request already in cash_pending_admin is past the
   *  point where a hold matters. */
  async releaseRefundCashHold(id: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const r = await this.refunds.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الاسترداد غير موجود');
    const v = await this.assertRefundSettlementActor(r, user, 'صاحب النشاط بس هو اللي يقدر يفك حجز الدفع النقدي.');
    if (r.status !== 'approved') {
      throw new BadRequestException('فك حجز الدفع النقدي لطلب استرداد معتمد بس — الطلب ده لسه مش معتمد.');
    }
    const releaseChanged = await this.mutateApprovedRefund(r,
      'فك حجز الدفع النقدي لطلب استرداد معتمد بس — الطلب ده لسه مش معتمد.',
      (fresh) => {
        if (!fresh.cashHold) return false;
        // Finance audit #13: once payout proof is submitted the
        // transfer may already have landed — releasing the hold
        // would let the customer spend the balance AND keep it.
        if (fresh.proofSubmittedAt) {
          throw new BadRequestException('إثبات التحويل اترفع خلاص — الحجز مايتفكش لحد ما العميل يؤكد الاستلام أو المالك يحسم النزاع');
        }
        fresh.cashHold = false;
        return true;
      });
    if (!releaseChanged) return this.presentRefund(r);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'refund.cash_hold_released', resourceType: 'refund_request',
      resourceId: r.id, details: { requestNumber: r.requestNumber, amount: Number(r.amount) },
    }));
    const _r15mn7 = await this.merchantNameOf(r.vendorId);
    await this.notify(r.userId, 'refund', 'أُلغي حجز الدفع النقدي',
      `أُلغي حجز الدفع النقدي للاسترداد ${r.requestNumber} من «${_r15mn7 ?? 'النشاط'}» — رصيدك متاح للخصم من فاتورتك التالية كالمعتاد`, { refundRequestId: r.id, merchantName: _r15mn7, vendorId: r.vendorId });
    await this.notifyVendorOwnerOfSettlement(v, user, 'أُلغي حجز دفع نقدي', `ألغى موظفك حجز الدفع النقدي للاسترداد ${r.requestNumber} بقيمة ${Number(r.amount)} جنيه`, { refundRequestId: r.id });
    return this.presentRefund(r);
  }

  /** Admin approves the cash proof (note 6 decision: «موافقة الادارة
   *  افضل»). The wallet debit zeroes the balance for this request —
   *  the business is NOT deducted a second time: the cash payment IS
   *  the deduction (either wallet-spend on a later order OR cash
   *  payout, never both).
   *  R35 (refunds D5) — atomic like approveRefund: the status flip
   *  and the cash_payout debit commit or roll back together, claimed
   *  by a conditional UPDATE (… WHERE status='cash_pending_admin'),
   *  so two concurrent approvals cannot write two debits. R35
   *  (sections item 10) — the ledger note stores the request number
   *  only, never the proof data URL (the old note embedded the full
   *  60–200 KB base64 URL and Postgres rejected it). */
  async approveCashPayout(id: string, admin: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const pre = await this.refunds.findOne({ where: { id } });
    if (pre) {
      await this.assertRefundNotSelf(admin, pre);
      await assertOwnerOrGrantedForVendor(this.ds, admin, pre.vendorId, ['refunds.execute']);
    }
    const qr = this.ds.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    let r: RefundRequest;
    let remaining = 0;
    try {
      const claimed = await qr.manager.createQueryBuilder()
        .update(RefundRequest)
        .set({ status: 'settled_cash', settledAt: new Date(), reviewedBy: admin.id, reviewedAt: new Date() })
        .where('id = :id AND status = :st', { id, st: 'cash_pending_admin' })
        .execute();
      if ((claimed.affected ?? 0) === 0) {
        const cur = await qr.manager.findOne(RefundRequest, { where: { id } });
        await qr.rollbackTransaction();
        if (!cur) throw new NotFoundException('طلب الاسترداد غير موجود');
        if (cur.status === 'settled_cash') return this.presentRefund(cur);
        throw new BadRequestException('مفيش إثبات دفع نقدي معلّق على طلب الاسترداد ده.');
      }
      r = (await qr.manager.findOne(RefundRequest, { where: { id } }))!;
      await this.lockWallet(qr.manager, r.userId, r.vendorId);
      remaining = await this.remainingForRequest(r.id, qr.manager);
      if (remaining <= 0) {
        throw new BadRequestException('مفيش مبلغ متبقي يتدفع على طلب الاسترداد ده.');
      }
      const rawBalance = await this.walletBalancePiasters(r.userId, r.vendorId, qr.manager);
      await qr.manager.save(WalletLedgerEntry, qr.manager.create(WalletLedgerEntry, {
        userId: r.userId, vendorId: r.vendorId, refundRequestId: r.id,
        // Fix round 21 (Z4): snapshot the vendor name — the history
        // must keep it after the business is deleted.
        vendorName: await this.merchantNameOf(r.vendorId),
        // Fix round 25 (Z4): snapshot the request number too.
        requestNumber: r.requestNumber,
        kind: 'cash_payout', amount: -remaining,
        // D-3: RAW sum minus payout, clamped only for the CHECK.
        balanceAfter: this.balanceAfterOf(rawBalance - toPiasters(remaining)),
        note: `استرداد نقدي ${r.requestNumber} — بإثبات صورة مرفقة`,
      }));
      await qr.commitTransaction();
    } catch (e) {
      if (qr.isTransactionActive) await qr.rollbackTransaction().catch(() => undefined);
      throw e;
    } finally {
      await qr.release();
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'refund.cash_payout_approved', resourceType: 'refund_request',
      resourceId: r.id, details: {
        requestNumber: r.requestNumber, amount: remaining,
        // G4 (fix-s4-n1) — the payout is recorded against the PINNED
        // destination (same method + reference as the original
        // payment), so the owner can verify the cash went back on the
        // original payment, not somewhere else.
        originalMethod: r.originalMethod ?? null, originalReference: r.originalReference ?? null,
      },
    }));
    const _r15mn5 = await this.merchantNameOf(r.vendorId);
    await this.notify(r.userId, 'refund', 'تم الاسترداد نقدًا',
      `تم تأكيد استلامك ${remaining} جنيه نقدًا للاسترداد ${r.requestNumber} من «${_r15mn5 ?? 'النشاط'}» — رصيدك من هذا النشاط عاد إلى صفر`, { refundRequestId: r.id, merchantName: _r15mn5, vendorId: r.vendorId });
    // FINISH-LINE (notifications-audit): the cash settlement told the
    // vendor nothing, although he paid the cash and the customer's
    // balance zeroed — the proof he submitted was approved with no
    // confirmation back to him.
    const _cpV = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (_cpV) {
      const _cpCn = await this.customerNameOf(r.userId);
      await this.notify(_cpV.ownerId, 'refund', 'تم الاسترداد النقدي', `تم تأكيد استلام العميل ${remaining} جنيه نقدًا للاسترداد ${r.requestNumber} — رصيد العميل من نشاطك عاد إلى صفر`, { refundRequestId: r.id, customerId: r.userId, customerName: _cpCn, merchantName: _r15mn5, vendorId: r.vendorId });
      await this.notifyRefundTeam(_cpV.id, 'تم الاسترداد النقدي',
        `تم الاسترداد النقدي ${remaining} جنيه للاسترداد ${r.requestNumber} في نشاط «${_cpV.nameAr}»`,
        { refundRequestId: r.id, customerId: r.userId }, admin.id);
    }
    return this.presentRefund(r);
  }

  /** Finance audit #19: owner REJECTS a cash proof — without this
   *  path a bad proof froze the balance in cash_pending_admin
   *  forever. CAS back to approved, proof cleared, hold released so
   *  the vendor can redo it or the customer can spend. */
  async rejectCashProof(id: string, admin: AuthedUser, reason?: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const r = await this.refunds.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الاسترداد غير موجود');
    await this.assertRefundNotSelf(admin, r);
    await assertOwnerOrGrantedForVendor(this.ds, admin, r.vendorId, ['refunds.execute']);
    const claim = await this.refunds.update(
      { id: r.id, status: 'cash_pending_admin' },
      { status: 'approved', proofImageUrl: null, proofNote: null, proofImageSha: null, cashHold: false });
    if (!claim.affected) {
      throw new BadRequestException('مفيش إثبات دفع نقدي معلّق على طلب الاسترداد ده.');
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'refund.cash_proof_rejected', resourceType: 'refund_request',
      resourceId: r.id, details: { requestNumber: r.requestNumber, reason: reason ?? null },
    }));
    const mn = await this.merchantNameOf(r.vendorId);
    await this.notify(r.userId, 'refund', 'إثبات الدفع النقدي لم يُعتمد',
      `إثبات الدفع النقدي للاسترداد ${r.requestNumber} من «${mn ?? 'النشاط'}» لم يُعتمد${reason ? ' — ' + reason : ''} — رصيدك لسه في محفظتك`, { refundRequestId: r.id, merchantName: mn, vendorId: r.vendorId });
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (v) await this.notify(v.ownerId, 'refund', 'إثبات الدفع النقدي اترفض',
      `المالك رفض إثبات الدفع النقدي للاسترداد ${r.requestNumber}${reason ? ' — ' + reason : ''} — ادفع وارفق إثبات صحيح`, { refundRequestId: r.id, merchantName: mn, vendorId: r.vendorId });
    return this.presentRefund((await this.refunds.findOne({ where: { id: r.id } }))!);
  }

  /** Refund loop (2026-12-08) — التاجر دفع الاسترداد للعميل خارج
   *  السيستم ويرفق الإثبات: رقم الإيصال و/أو صورة التحويل، على نفس
   *  الوسيلة الأصلية (S4: الاسترداد يرجع على نفس الوسيلة والمرجع).
   *  واحد من الرقم/الصورة إجباري. رقم الإيصال لا يتكرر لنفس الوسيلة
   *  بين طلبات الاسترداد (قاعدة S4)، وصورة الإثبات لا تتكرر بـ SHA-256
   *  (نفس قاعدة صور الإيصالات — الجلب يفشل مفتوحًا). الإثبات يحجز
   *  الرصيد تلقائيًا (cashHold) حتى يؤكد العميل — نفس نافذة الدفع
   *  المزدوج R35 D7: العميل لا يصرف الرصيد بين التحويل والتأكيد.
   *  الحالة تبقى approved (المال لسه في المحفظة حتى تأكيد العميل). */
  /** Prio-money (2026-12-15) — payout-proof evidence must be a NEW
   *  transfer: its reference/photo may not already prove a customer
   *  payment (payment_receipts) or a dues payment
   *  (subscription_payment_receipts). Before this, dedup ran only
   *  between refund requests, so the customer's OWN original receipt
   *  photo/number could be re-attached as the vendor's payout proof
   *  and settle the refund with no money moving back. Same S4
   *  semantics: a live compatible-method reference blocks; a
   *  rejected row frees the evidence for its own submitter only;
   *  the photo blocks across all methods. `em` = the caller's
   *  transaction manager (guard re-check under the proof locks). */
  private async assertPayoutProofFreeCrossTable(
    method: string, receiptNumber: string | null, photoSha: string | null,
    actorId: string, em?: EntityManager,
  ): Promise<void> {
    const mgr: any = em ?? (this.ds as any)?.manager;
    if (!mgr?.getRepository) return;
    const norm = receiptNumber ? normalizeReceiptRef(receiptNumber) : null;
    const tables: { entity: any; submitter: (row: any) => string }[] = [
      { entity: PaymentReceipt, submitter: (row) => row.userId },
      { entity: SubscriptionPaymentReceipt, submitter: (row) => row.submittedBy },
    ];
    for (const t of tables) {
      const repo = mgr.getRepository(t.entity);
      if (norm) {
        const rows = await repo.find({ where: { receiptNumberNorm: norm } });
        const clash = rows.find((row: any) => paymentMethodsCompatible(method, row.method)
          && (row.status !== 'rejected' || t.submitter(row) !== actorId));
        if (clash) {
          throw new ConflictException('رقم الإيصال دا مستخدم قبل كده في عملية دفع تانية على نفس وسيلة الدفع — كل عملية دفع ليها إيصالها الخاص');
        }
      }
      if (photoSha) {
        const rows = await repo.find({ where: { receiptPhotoHash: photoSha } });
        const clash = rows.find((row: any) => row.status !== 'rejected'
          || t.submitter(row) !== actorId);
        if (clash) {
          throw new ConflictException('صورة الإثبات دي مستخدمة قبل كده في عملية دفع تانية — كل عملية دفع ليها إيصالها الخاص');
        }
      }
    }
  }

  async submitPayoutProof(id: string, user: AuthedUser, dto: PayoutProofDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const r = await this.refunds.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الاسترداد غير موجود');
    const v = await this.assertRefundSettlementActor(r, user, 'صاحب النشاط بس هو اللي يقدر يرفع إثبات دفع الاسترداد.');
    if (r.status !== 'approved') {
      throw new BadRequestException('إثبات دفع الاسترداد لطلب معتمد بس — الطلب ده لسه مش معتمد.');
    }
    if (Number(r.amount) <= 0) {
      throw new BadRequestException('طلب الاسترداد ده مفيهوش مبلغ يتدفع.');
    }
    const receiptNumber = (dto.receiptNumber ?? '').trim() || null;
    const proofImageUrl = (dto.proofImageUrl ?? '').trim() || null;
    if (proofImageUrl && !isOwnSensitivePhotoUrl(proofImageUrl, user.id)) {
      throw new BadRequestException(SENSITIVE_PHOTO_NOT_OWN_ERROR_AR);
    }
    if (!receiptNumber && !proofImageUrl) {
      throw new BadRequestException('رقم الإيصال أو صورة الإثبات إجباري — أرفق واحدًا على الأقل');
    }
    if (receiptNumber && !isValidReceiptRef(receiptNumber)) {
      throw new BadRequestException(RECEIPT_REF_INVALID_AR);
    }
    // S4 — نفس الوسيلة الأصلية: لو الاسترداد مثبّت على وسيلة دفع
    // أصلية، التاجر يدفع عليها هي؛ بلا وسيلة أصلية (كاش أصلًا) أي
    // وسيلة من الأربع مقبولة.
    const resolved = resolveRefundPayoutMethod(r.originalMethod, dto.payoutMethod);
    if ('error' in resolved) throw new BadRequestException(resolved.error);
    const method = resolved.method;
    // S4 — رقم المرجع لا يتكرر نهائيًا في وسيلة الدفع (بين طلبات
    // الاسترداد كلها؛ نفس الطلب نفسه مستثنًى — إعادة الإرفاق).
    if (receiptNumber) {
      const norm = normalizeReceiptRef(receiptNumber);
      const others = await this.refunds.find({ where: { payoutMethod: method } });
      const clash = others.find((x) => x.id !== r.id && x.receiptNumber && normalizeReceiptRef(x.receiptNumber) === norm);
      if (clash) {
        throw new ConflictException('رقم الإيصال دا مستخدم قبل كده في استرداد تاني على نفس وسيلة الدفع — كل عملية دفع ليها إيصالها الخاص');
      }
    }
    // S4 — صورة الإثبات لا تتكرر (SHA-256)؛ الجلب يفشل مفتوحًا.
    const photoSha = proofImageUrl ? await this.payoutProofPhotoHash(proofImageUrl, user.id, r) : null;
    if (proofImageUrl && !photoSha && !receiptNumber) {
      throw new BadRequestException('صورة الإثبات مش بتفتح — ارفعها تاني أو اكتب رقم التحويل');
    }
    if (photoSha) {
      const others = await this.refunds.find({ where: { proofImageSha: photoSha } });
      if (others.some((x) => x.id !== r.id)) {
        throw new ConflictException('صورة الإثبات دي مستخدمة قبل كده في استرداد تاني — كل عملية دفع ليها إيصالها الخاص');
      }
    }
    // Prio-money: the proof must not reuse evidence from the
    // customer/dues receipt tables (see helper above).
    await this.assertPayoutProofFreeCrossTable(method, receiptNumber, photoSha, user.id);
    await this.mutateApprovedRefund(r,
      'إثبات دفع الاسترداد لطلب معتمد بس — الطلب ده لسه مش معتمد.',
      (fresh) => {
        fresh.receiptNumber = receiptNumber;
        fresh.payoutMethod = method;
        fresh.proofImageUrl = proofImageUrl;
        fresh.proofImageSha = photoSha;
        fresh.proofNote = (dto.proofNote ?? '').trim() || null;
        fresh.proofSubmittedAt = new Date();
        fresh.cashHold = true;
        return true;
      },
      async (tx) => {
        // Phase4 money: re-check receipt/photo dedup INSIDE the
        // transaction under per-proof advisory locks — two
        // concurrent submissions for different refunds (different
        // wallets, so the wallet lock does not serialise them)
        // could both pass the pre-check above and settle two
        // refunds with one transfer receipt/photo.
        if (receiptNumber) {
          const norm = normalizeReceiptRef(receiptNumber);
          await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [`refund-payout-receipt:${method}:${norm}`]);
          const others = await tx.find(RefundRequest, { where: { payoutMethod: method } });
          if (others.some((x) => x.id !== r.id && x.receiptNumber
            && normalizeReceiptRef(x.receiptNumber) === norm)) {
            throw new ConflictException('رقم الإيصال دا مستخدم قبل كده في استرداد تاني على نفس وسيلة الدفع — كل عملية دفع ليها إيصالها الخاص');
          }
        }
        if (photoSha) {
          await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [`refund-proof-photo:${photoSha}`]);
          const others = await tx.find(RefundRequest, { where: { proofImageSha: photoSha } });
          if (others.some((x) => x.id !== r.id)) {
            throw new ConflictException('صورة الإثبات دي مستخدمة قبل كده في استرداد تاني — كل عملية دفع ليها إيصالها الخاص');
          }
        }
        // Prio-money: cross-table re-check inside the same locks.
        await this.assertPayoutProofFreeCrossTable(method, receiptNumber, photoSha, user.id, tx);
      });
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'refund.payout_proof_submitted', resourceType: 'refund_request',
      resourceId: r.id, details: { requestNumber: r.requestNumber, amount: Number(r.amount), method, receiptNumber: receiptNumber ?? null },
    }));
    const _ppMn = await this.merchantNameOf(r.vendorId);
    await this.notify(r.userId, 'refund', 'التاجر أرفق إثبات تحويل الاسترداد',
      `النشاط «${_ppMn ?? ''}» أرفق إثبات تحويل ${Number(r.amount)} جنيه للاسترداد ${r.requestNumber}${receiptNumber ? ` — رقم الإيصال: ${receiptNumber}` : ''} — شيّك إن الفلوس وصلتك واضغط «تم الاستلام»، أو «مستلمتش» لو موصلتش`, { refundRequestId: r.id, merchantName: _ppMn, vendorId: r.vendorId });
    await this.notifyVendorOwnerOfSettlement(v, user, 'أُرفق إثبات تحويل استرداد', `أرفق موظفك إثبات تحويل ${Number(r.amount)} جنيه للاسترداد ${r.requestNumber} — بانتظار تأكيد العميل الاستلام`, { refundRequestId: r.id });
    return this.presentRefund(r);
  }

  /** Refund loop — SHA-256 لصورة إثبات التحويل: data URL تُفكّ
   *  مباشرة؛ http(s) تُجلب عبر fetchReceiptPhotoBytes (نفس قاعدة
   *  صور الإيصالات). الجلب يفشل مفتوحًا: null = تخطَّى فحص التكرار
   *  (يُسجَّل في التدقيق — نفس نمط receipt.photo_unfetchable). */
  private async payoutProofPhotoHash(photoUrl: string, actorId: string, r: RefundRequest): Promise<string | null> {
    let bytes: Buffer | null = null;
    const dataMatch = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(photoUrl.trim());
    if (dataMatch) {
      try { bytes = Buffer.from(dataMatch[1], 'base64'); } catch { bytes = null; }
    } else {
      bytes = await fetchReceiptPhotoBytes(photoUrl);
    }
    if (!bytes) {
      let host = 'unparseable-url';
      try { host = new URL(photoUrl).host || 'unparseable-url'; } catch { /* keep */ }
      console.warn('[refund-payout-proof] unfetchable payout proof photo — image dedup skipped (fail-open)', redactLogString(JSON.stringify({ requestId: r.id, host }), 2000));
      await this.audit.save(this.audit.create({
        actorId, action: 'refund.payout_photo_unfetchable', resourceType: 'refund_request',
        resourceId: r.id, details: { requestNumber: r.requestNumber, host },
      })).catch(() => undefined);
      return null;
    }
    return sha256Hex(bytes);
  }

  /** Refund loop — العميل شيّك إن الفلوس وصلته وضغط «تم الاستلام»:
   *  الاسترداد يُسوَّى (settled_customer) وقيد دفتر vendor_payout
   *  بقيمة المتبقي يصفّر رصيد هذا الاسترداد في محفظته. المطالبة
   *  ذرّية (UPDATE مشروط approved+proof → settled_customer) فتأكيدان
   *  متزامنان لا يخصمان مرتين. */
  async confirmRefundReceived(id: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const qr = this.ds.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    let r: RefundRequest;
    let remaining = 0;
    try {
      const claimed = await qr.manager.createQueryBuilder()
        .update(RefundRequest)
        .set({ status: 'settled_customer', settledAt: new Date(), cashHold: false })
        .where('id = :id AND status = :st AND "proofSubmittedAt" IS NOT NULL', { id, st: 'approved' })
        .execute();
      if ((claimed.affected ?? 0) === 0) {
        const cur = await qr.manager.findOne(RefundRequest, { where: { id } });
        await qr.rollbackTransaction();
        if (!cur) throw new NotFoundException('طلب الاسترداد غير موجود');
        if (cur.userId !== user.id) throw new ForbiddenException('طلب الاسترداد ده مش طلبك.');
        if (cur.status === 'settled_customer') return this.presentRefund(cur);
        if (cur.status !== 'approved') {
          throw new BadRequestException('مفيش حاجة تتأكد على طلب الاسترداد ده دلوقتي.');
        }
        throw new BadRequestException('التاجر لسه مأرفقش إثبات التحويل — استنى إثبات الدفع الأول');
      }
      r = (await qr.manager.findOne(RefundRequest, { where: { id } }))!;
      if (r.userId !== user.id) {
        await qr.rollbackTransaction();
        throw new ForbiddenException('طلب الاسترداد ده مش طلبك.');
      }
      await this.lockWallet(qr.manager, r.userId, r.vendorId);
      remaining = await this.remainingForRequest(r.id, qr.manager);
      if (remaining <= 0) {
        throw new BadRequestException('مفيش مبلغ متبقي يتسوى على طلب الاسترداد ده.');
      }
      const rawBalance = await this.walletBalancePiasters(r.userId, r.vendorId, qr.manager);
      await qr.manager.save(WalletLedgerEntry, qr.manager.create(WalletLedgerEntry, {
        userId: r.userId, vendorId: r.vendorId, refundRequestId: r.id,
        vendorName: await this.merchantNameOf(r.vendorId),
        requestNumber: r.requestNumber,
        kind: 'vendor_payout', amount: -remaining,
        // D-3: RAW sum minus payout, clamped only for the CHECK.
        balanceAfter: this.balanceAfterOf(rawBalance - toPiasters(remaining)),
        note: `استرداد مدفوع من النشاط ${r.requestNumber} — أكّد العميل الاستلام`,
      }));
      await qr.commitTransaction();
    } catch (e) {
      if (qr.isTransactionActive) await qr.rollbackTransaction().catch(() => undefined);
      throw e;
    } finally {
      await qr.release();
    }
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'refund.customer_confirmed', resourceType: 'refund_request',
      resourceId: r.id, details: { requestNumber: r.requestNumber, amount: remaining },
    }));
    const _cfMn = await this.merchantNameOf(r.vendorId);
    await this.notify(r.userId, 'refund', 'تمت تسوية الاسترداد',
      `أكّدت استلام ${remaining} جنيه للاسترداد ${r.requestNumber} من «${_cfMn ?? 'النشاط'}» — رصيدك من هذا النشاط عاد إلى صفر`, { refundRequestId: r.id, merchantName: _cfMn, vendorId: r.vendorId });
    const _cfV = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (_cfV) {
      const _cfCn = await this.customerNameOf(r.userId);
      await this.notifyRefundTeam(_cfV.id, 'العميل أكّد استلام الاسترداد',
        `أكّد العميل استلام ${remaining} جنيه للاسترداد ${r.requestNumber} في نشاط «${_cfV.nameAr}»`,
        { refundRequestId: r.id, customerId: r.userId }, user.id);
      await this.notify(_cfV.ownerId, 'refund', 'العميل أكّد استلام الاسترداد',
        `أكّد العميل استلام ${remaining} جنيه للاسترداد ${r.requestNumber} — رصيد العميل من نشاطك عاد إلى صفر`, { refundRequestId: r.id, customerId: r.userId, customerName: _cfCn, merchantName: _cfMn, vendorId: r.vendorId });
    }
    return this.presentRefund(r);
  }

  /** Refund loop — العميل قال «مستلمتش»: الاسترداد يبقى disputed
   *  والرصيد يفضل معلّقًا (لا يُصرف ولا يُسوَّى حتى يحسم المالك)،
   *  وتتفتح تذكرة نزاع دفع (مسار S4) للمالك فيها المبلغ والوسيلة
   *  والمرجع والإثبات. */
  async disputeRefundNotReceived(id: string, user: AuthedUser, reason?: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const r = await this.refunds.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الاسترداد غير موجود');
    if (r.userId !== user.id) throw new ForbiddenException('طلب الاسترداد ده مش طلبك.');
    if (r.status !== 'approved') {
      throw new BadRequestException('الاعتراض على طلب استرداد معتمد بس — الطلب ده لسه مش معتمد.');
    }
    // Finance audit #19: no dispute before any payout proof exists
    // (nothing to dispute yet; it froze spendable balance).
    if (!r.proofSubmittedAt) {
      throw new BadRequestException('التاجر لسه مأرفقش إثبات تحويل — الاعتراض بعد إرفاق الإثبات بس');
    }
    if (r.disputeTicketId) {
      const existing = await this.tickets.findOne({ where: { id: r.disputeTicketId } });
      if (existing && ['new', 'under_review', 'in_progress', 'waiting_customer'].includes(existing.status)) {
        throw new ConflictException('فيه اعتراض مفتوح على الاسترداد ده بالفعل — استنى حسمه.');
      }
    }
    const customer = await this.users.findOne({ where: { id: user.id } });
    const customerLabel = customer
      ? `${customer.fullName ?? 'عميل'} (${customer.phone ?? 'بدون رقم'})`
      : user.id;
    const vendor = await this.vendors.findOne({ where: { id: r.vendorId } });
    const num = `TKT-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const ticket = await this.tickets.save(this.tickets.create({
      ticketNumber: num, createdById: user.id, type: 'payment', category: 'complaint',
      orderId: r.kind === 'order' ? r.orderId ?? undefined : undefined,
      bookingId: r.kind === 'booking' ? r.bookingId ?? undefined : undefined,
      subject: `نزاع على استرداد — ${r.requestNumber}`,
      description: [
        reason ? `سبب النزاع: ${reason}` : null,
        `المبلغ: ${Number(r.amount)} جنيه — وسيلة الدفع الأصلية: ${r.originalMethod ?? '—'} — رقم المرجع الأصلي: ${r.originalReference ?? 'بدون رقم'}`,
        `إثبات التاجر: ${r.receiptNumber ? `رقم الإيصال ${r.receiptNumber}` : 'بدون رقم'}${r.proofImageUrl ? ' — صورة مرفقة' : ' — بلا صورة'} — وسيلة دفع التاجر: ${r.payoutMethod ?? '—'}`,
        `النشاط: ${vendor?.nameAr ?? r.vendorId} — العميل: ${customerLabel}`,
      ].filter(Boolean).join('\n'),
      priority: 'high', status: 'new',
    }));
    const disputeClaim = await this.refunds.update(
      { id: r.id, status: 'approved' },
      { status: 'disputed', disputeTicketId: ticket.id,
        disputeReason: (reason ?? '').trim() || null });
    if (!disputeClaim.affected) {
      await this.tickets.remove(ticket).catch(() => undefined);
      throw new ConflictException('طلب الاسترداد ده اتحسم قبل كده.');
    }
    r.status = 'disputed';
    r.disputeTicketId = ticket.id;
    r.disputeReason = (reason ?? '').trim() || null;
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'refund.dispute_opened', resourceType: 'refund_request',
      resourceId: r.id, details: { requestNumber: r.requestNumber, ticketId: ticket.id, ticketNumber: num, amount: Number(r.amount), reason: reason ?? null },
    }));
    await this.notifyAdmins('payment', 'نزاع جديد على استرداد',
      `عميل قال إنه مستلمش استرداد ${r.requestNumber} بقيمة ${Number(r.amount)} جنيه من النشاط «${vendor?.nameAr ?? ''}» — راجع التذكرة ${num}`,
      { ticketId: ticket.id, ticketNumber: num, refundRequestId: r.id, actionKind: 'refund_dispute' });
    if (vendor) {
      await this.notifyRefundTeam(vendor.id, 'نزاع على استرداد من نشاطك',
          `العميل قال إنه مستلمش الاسترداد ${r.requestNumber} بقيمة ${Number(r.amount)} جنيه في نشاط «${vendor.nameAr}»`,
          { refundRequestId: r.id, ticketId: ticket.id }, user.id);
        await this.notify(vendor.ownerId, 'refund', 'نزاع على استرداد من نشاطك',
        `العميل قال إنه مستلمش الاسترداد ${r.requestNumber} بقيمة ${Number(r.amount)} جنيه — راجع التذكرة ${num} ورد على المالك`, { refundRequestId: r.id, ticketId: ticket.id, ticketNumber: num, merchantName: vendor.nameAr, vendorId: vendor.id });
    }
    // قاعدة الإشعارات (2026-12-08): النزاع يُنبّه المالك والطرفين —
    // المالك أُشعِر فوق، والتاجر أُشعِر فوق، والعميل (صاحب النزاع)
    // يأخذ صف جرس تأكيدًا أن النزاع اتفتح والمالك هيراجعه.
    await this.notify(r.userId, 'refund', 'تم فتح نزاع على الاسترداد',
      `فتحنا نزاع على الاسترداد ${r.requestNumber} بقيمة ${Number(r.amount)} جنيه — المالك هيراجع التذكرة ${num} ويحسمه، والفلوس لسه في محفظتك لحد الحسم`, { refundRequestId: r.id, ticketId: ticket.id, ticketNumber: num, merchantName: vendor?.nameAr ?? null, vendorId: r.vendorId });
    return this.presentRefund(r);
  }

  /** Refund loop — المالك يحسم نزاع الاسترداد (مسار S4). لصالح
   *  العميل: يرجع approved وتتفسخ حقول الإثبات ويتحرر الحجز — على
   *  التاجر يدفع تاني، والعميل يقدر يصرف الرصيد بدل كده. لصالح
   *  التاجر: يُسوَّى كأن العميل أكّد (settled_customer + قيد
   *  vendor_payout بالمتبقي) — ذرّي بشرط disputed. رابط التذكرة
   *  يبقى على الصف للتاريخ (لا يُمسح). */
  async resolveRefundDispute(ticketId: string, user: AuthedUser, upheld: boolean, note?: string) {
    // Route code refunds.execute, held by an unscoped custom role
    // (platform delegate) or the DB owner — never DB-admin only.
    const isOwner = await this.assertPlatformDelegate(user,
      ['refunds.execute'],
      'مالك المنصة بس هو اللي يقدر يحسم اعتراض الاسترداد.');
    const ticket = await this.tickets.findOne({ where: { id: ticketId } });
    if (!ticket) throw new NotFoundException('تذكرة الدعم غير موجودة');
    if (ticket.type !== 'payment') throw new BadRequestException('التذكرة دي مش اعتراض دفع.');
    if (!['new', 'under_review', 'in_progress', 'waiting_customer'].includes(ticket.status)) {
      throw new BadRequestException('الاعتراض ده اتقفل قبل كده.');
    }
    const r = await this.refunds.findOne({ where: { disputeTicketId: ticket.id } });
    if (!r) throw new BadRequestException('التذكرة دي مش اعتراض استرداد.');
    if (r.status !== 'disputed') {
      throw new BadRequestException('اعتراض الاسترداد ده اتحسم قبل كده.');
    }
    await this.assertDelegateNotParty(user, isOwner,
      [ticket.createdById, r.userId], r.vendorId);
    const _rdMn = await this.merchantNameOf(r.vendorId);
    if (upheld) {
      const upheldClaim = await this.refunds.update(
        { id: r.id, status: 'disputed' },
        { status: 'approved', receiptNumber: null, payoutMethod: null,
          proofImageUrl: null, proofImageSha: null, proofNote: null,
          proofSubmittedAt: null, cashHold: false });
      if (!upheldClaim.affected) {
        throw new BadRequestException('اعتراض الاسترداد ده اتحسم قبل كده.');
      }
      r.status = 'approved';
      r.receiptNumber = null;
      r.payoutMethod = null;
      r.proofImageUrl = null;
      r.proofImageSha = null;
      r.proofNote = null;
      r.proofSubmittedAt = null;
      r.cashHold = false;
      await this.tickets.update({ id: ticket.id, status: ticket.status as never }, { status: 'resolved', resolvedAt: new Date() } as never);
      await this.audit.save(this.audit.create({
        actorId: user.id, action: 'refund.dispute_upheld', resourceType: 'refund_request',
        resourceId: r.id, details: { requestNumber: r.requestNumber, ticketId: ticket.id, ticketNumber: ticket.ticketNumber, note: note ?? null },
      }));
      await this.notify(r.userId, 'refund', 'النزاع اتحسم لصالحك',
        `المالك راجع نزاعك على الاسترداد ${r.requestNumber} وقرر إنك مستلمتش — على النشاط «${_rdMn ?? ''}» يدفع ${Number(r.amount)} جنيه تاني بنفس الوسيلة الأصلية، أو تقدر تصرف الرصيد من فاتورتك التالية`, { refundRequestId: r.id, ticketId: ticket.id, merchantName: _rdMn, vendorId: r.vendorId });
      const _ruV = await this.vendors.findOne({ where: { id: r.vendorId } });
      if (_ruV) {
        await this.notifyRefundTeam(_ruV.id, 'نزاع الاسترداد اتحسم لصالح العميل',
          `نزاع الاسترداد ${r.requestNumber} اتحسم لصالح العميل في نشاط «${_ruV.nameAr}»`,
          { refundRequestId: r.id, ticketId: ticket.id }, user.id);
        await this.notify(_ruV.ownerId, 'refund', 'نزاع الاسترداد اتحسم لصالح العميل',
          `المالك قرر إن العميل مستلمش الاسترداد ${r.requestNumber} — ادفع ${Number(r.amount)} جنيه تاني بنفس الوسيلة الأصلية وأرفق إثبات جديد`, { refundRequestId: r.id, ticketId: ticket.id, merchantName: _rdMn, vendorId: r.vendorId });
      }
      return this.presentRefund(r);
    }
    // لصالح التاجر — يُسوَّى كتأكيد العميل، ذرّي بشرط disputed.
    const qr = this.ds.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    let remaining = 0;
    try {
      const claimed = await qr.manager.createQueryBuilder()
        .update(RefundRequest)
        .set({ status: 'settled_customer', settledAt: new Date(), cashHold: false })
        .where('id = :id AND status = :st', { id: r.id, st: 'disputed' })
        .execute();
      if ((claimed.affected ?? 0) === 0) {
        await qr.rollbackTransaction();
        throw new BadRequestException('طلب الاسترداد ده مش معترض عليه دلوقتي.');
      }
      await this.lockWallet(qr.manager, r.userId, r.vendorId);
      remaining = await this.remainingForRequest(r.id, qr.manager);
      if (remaining <= 0) {
        throw new BadRequestException('مفيش مبلغ متبقي يتسوى على طلب الاسترداد ده.');
      }
      const rawBalance = await this.walletBalancePiasters(r.userId, r.vendorId, qr.manager);
      await qr.manager.save(WalletLedgerEntry, qr.manager.create(WalletLedgerEntry, {
        userId: r.userId, vendorId: r.vendorId, refundRequestId: r.id,
        vendorName: await this.merchantNameOf(r.vendorId),
        requestNumber: r.requestNumber,
        kind: 'vendor_payout', amount: -remaining,
        // D-3: RAW sum minus payout, clamped only for the CHECK.
        balanceAfter: this.balanceAfterOf(rawBalance - toPiasters(remaining)),
        note: `استرداد مدفوع من النشاط ${r.requestNumber} — حسم المالك النزاع لصالح التاجر`,
      }));
      await qr.commitTransaction();
    } catch (e) {
      if (qr.isTransactionActive) await qr.rollbackTransaction().catch(() => undefined);
      throw e;
    } finally {
      await qr.release();
    }
    await this.tickets.update({ id: ticket.id }, { status: 'resolved', resolvedAt: new Date() } as never);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'refund.dispute_rejected', resourceType: 'refund_request',
      resourceId: r.id, details: { requestNumber: r.requestNumber, ticketId: ticket.id, ticketNumber: ticket.ticketNumber, amount: remaining, note: note ?? null },
    }));
    await this.notify(r.userId, 'refund', 'النزاع اتقفل',
      `المالك راجع نزاعك على الاسترداد ${r.requestNumber} وقرر إن التاجر دفع — اتسوّى الاسترداد ورصيدك من هذا النشاط عاد إلى صفر${note ? ` — ${note}` : ''}`, { refundRequestId: r.id, ticketId: ticket.id, merchantName: _rdMn, vendorId: r.vendorId });
    const _rrV = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (_rrV) {
      await this.notifyRefundTeam(_rrV.id, 'نزاع الاسترداد اتحسم لصالح النشاط',
        `نزاع الاسترداد ${r.requestNumber} اتحسم لصالح نشاط «${_rrV.nameAr}» — اتسوّى الاسترداد`,
        { refundRequestId: r.id, ticketId: ticket.id }, user.id);
      await this.notify(_rrV.ownerId, 'refund', 'نزاع الاسترداد اتحسم لصالحك',
        `المالك حسم نزاع الاسترداد ${r.requestNumber} لصالحك — اتسوّى الاسترداد`, { refundRequestId: r.id, ticketId: ticket.id, merchantName: _rdMn, vendorId: r.vendorId });
    }
    return this.presentRefund((await this.refunds.findOne({ where: { id: r.id } }))!);
  }

  /** التوفير الجزئي §7 — التاجر يبلّغ العميل قبل التجهيز: أصناف
   *  موجودة وأصناف مش متوفرة + المبلغ المسترد المقترح لقيمة غير
   *  المتوفر. عرض واحد معلّق بس لكل طلب؛ الطلب لازم يكون new أو
   *  confirmed (قبل التجهيز). الإشعار للعميل يحمل المتوفر وغير
   *  المتوفر والمبلغ المقترح — مينفعش يجهز من غير ما يبلّغ. */
  async proposePartialOffer(orderId: string, user: AuthedUser, dto: PartialOfferDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const v = await this.vendors.findOne({ where: { id: o.vendorId! } });
    if (!v || (v.ownerId !== user.id && user.role !== 'admin')) {
      throw new ForbiddenException('اقتراح عرض جزئي لصاحب النشاط بس');
    }
    // تجميد النشاط: عرض جزئي كتابة جانب تاجر — قراءة فقط وقت التجميد.
    assertActivityNotFrozen(v, user.role === 'admin');
    if (!['new', 'confirmed'].includes(o.status)) {
      throw new BadRequestException('العرض الجزئي قبل التجهيز بس — الطلب اتجهز فعلًا أو انتهى');
    }
    if (!Array.isArray(dto.items) || !dto.items.length) {
      throw new BadRequestException('حدد صنف واحد على الأقل مش متوفر');
    }
    const existing = await this.partialOffers.findOne({ where: { orderId: o.id, status: 'pending' } });
    if (existing) throw new ConflictException('في عرض جزئي معلّق على الطلب ده — استنى قرار العميل الأول');
    const orderItems = await this.orderItems.find({ where: { orderId: o.id } });
    const unavailable: Array<{ productId: string; name: string; quantity: number; unitPrice: number; lineTotal: number }> = [];
    // Finance audit #11: duplicate productId lines each passed the
    // per-line qty check, so proposedRefund could reach 2x the line
    // (refund > paid, negative order total). Merge per product and
    // cap the merged quantity at the ordered quantity.
    const qtyByProduct = new Map<string, number>();
    for (const it of dto.items) {
      const row = orderItems.find((x) => x.productId === it.productId);
      if (!row) throw new BadRequestException(`الصنف ${it.productId} مش في الطلب`);
      const qty = it.quantity ?? row.quantity;
      if (!Number.isInteger(qty) || qty <= 0) {
        throw new BadRequestException(`كمية الصنف «${row.nameSnapshot}» لازم تكون بين 1 و ${row.quantity}`);
      }
      qtyByProduct.set(it.productId, (qtyByProduct.get(it.productId) ?? 0) + qty);
    }
    for (const [productId, qty] of qtyByProduct) {
      const row = orderItems.find((x) => x.productId === productId)!;
      if (qty > row.quantity) {
        throw new BadRequestException(`كمية الصنف «${row.nameSnapshot}» لازم تكون بين 1 و ${row.quantity}`);
      }
      unavailable.push({
        productId: row.productId, name: row.nameSnapshot, quantity: qty,
        unitPrice: Number(row.priceSnapshot), lineTotal: round2(Number(row.priceSnapshot) * qty),
      });
    }
    const proposedRefund = round2(Math.min(
      unavailable.reduce((s, x) => s + x.lineTotal, 0), Number(o.total)));
    const offer = await this.partialOffers.save(this.partialOffers.create({
      orderId: o.id, vendorId: o.vendorId!, userId: o.userId,
      items: unavailable, proposedRefund, status: 'pending',
      note: (dto.note ?? '').trim() || null,
    }));
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'order.partial_offered', resourceType: 'order',
      resourceId: o.id, details: { orderNumber: o.orderNumber, offerId: offer.id, proposedRefund, items: unavailable.map((x) => ({ name: x.name, quantity: x.quantity })) },
    }));
    const available = orderItems.filter((x) => !unavailable.some((u) => u.productId === x.productId))
      .map((x) => `«${x.nameSnapshot}» × ${x.quantity}`).join('، ');
    const _poMn = await this.merchantNameOf(o.vendorId);
    {
      const _poV = o.vendorId ? await this.vendors.findOne({ where: { id: o.vendorId } }) : null;
      if (_poV) await this.notifyOwnerAndTeam(_poV, 'orders.view', 'order', 'اتعرض عرض جزئي على العميل',
        `اتعرض عرض جزئي على عميل الطلب ${o.orderNumber} — بانتظار قراره`,
        { orderId: o.id, partialOfferId: offer.id, customerId: o.userId }, user.id);
    }
    await this.notify(o.userId, 'order', 'أصناف غير متوفرة في طلبك',
      `النشاط «${_poMn ?? ''}» بلّغك إن في أصناف مش متوفرة في طلبك ${o.orderNumber}: ${unavailable.map((x) => `«${x.name}» × ${x.quantity}`).join('، ')} — والمبلغ المسترد المقترح ${proposedRefund} جنيه${available ? ` — والمتوفر: ${available}` : ''} — اقبل الجزئي أو ارفض والطلب كله يتلغي`, { orderId: o.id, partialOfferId: offer.id, merchantName: _poMn, vendorId: o.vendorId });
    return this.presentPartialOffer(offer, o);
  }

  private async presentPartialOffer(offer: PartialOffer, o?: Order) {
    const order = o ?? await this.orders.findOne({ where: { id: offer.orderId } });
    return {
      ...offer,
      proposedRefund: Number(offer.proposedRefund),
      orderNumber: order?.orderNumber ?? null,
      vendorName: await this.merchantNameOf(offer.vendorId),
    };
  }

  /** التوفير الجزئي §7 — العميل يقرر: قبول → تُلغى الأصناف غير
   *  المتوفرة بس (تتخصم من الطلب بلا استرجاع مخزون — هي أصلًا مش
   *  موجودة)، ومبلغها يمشي في دورة الاسترداد (معتمد فورًا — إلغاء
   *  من التاجر). رفض → يتلغي الطلب كله بدورة الاسترداد الكاملة. */
  async respondPartialOffer(offerId: string, user: AuthedUser, accept: boolean) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(offerId)) throw new NotFoundException('العرض الجزئي غير موجود');
    const offer = await this.partialOffers.findOne({ where: { id: offerId } });
    if (!offer) throw new NotFoundException('العرض الجزئي غير موجود');
    if (offer.userId !== user.id) throw new ForbiddenException('الرد على العرض ده للعميل بس');
    if (offer.status !== 'pending') {
      throw new BadRequestException(`العرض ده حالته «${offer.status}» — اتحسم أصلًا`);
    }
    const o = await this.orders.findOne({ where: { id: offer.orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    if (!['new', 'confirmed'].includes(o.status)) {
      throw new BadRequestException('الطلب اتجهز فعلًا — العرض انتهى');
    }
    const v = await this.vendors.findOne({ where: { id: o.vendorId! } });
    if (accept) {
      // المرتجع السالب (2026-12-08): كتابات القبول كلها — حفظ العرض
      // + خصم الأصناف + تقليل الإجمالي + إنشاء الاسترداد + الخصم من
      // المبيعات + إضافة المحفظة — في معاملة واحدة؛ لو فشل أي جزء
      // تراجع الكل فلا عرض مقبول بلا استرداد ولا استرداد بلا خصم.
      // القفل على صف العرض يمنع قبولًا مزدوجًا متزامنًا. الإشعارات
      // (قاعدة الإشعارات 22:26) بعد التثبيت فقط.
      const accepted = await this.ds.transaction(async (tx) => {
        const offerTx = await tx.findOne(PartialOffer, { where: { id: offer.id }, lock: { mode: 'pessimistic_write' } });
        if (!offerTx || offerTx.status !== 'pending') {
          throw new ConflictException('العرض ده اتحسم أصلًا');
        }
        const oTx = await tx.findOne(Order, { where: { id: o.id }, lock: { mode: 'pessimistic_write' } });
        if (!oTx) throw new NotFoundException('الطلب غير موجود');
        if (!['new', 'confirmed'].includes(oTx.status)) {
          throw new BadRequestException('الطلب اتجهز فعلًا — العرض انتهى');
        }
        // طلب استرداد حي على الطلب يمنع قبولًا جزئيًا ثانيًا (لا
        // استردادان على نفس الطلب).
        // Finance audit #19: check ALL refund rows, not only latest.
        const allRefunds = await tx.find(RefundRequest, { where: { orderId: oTx.id } });
        const live = allRefunds.find((x) => ['pending', 'approved', 'cash_pending_admin', 'disputed'].includes(x.status));
        if (live) {
          throw new ConflictException('في طلب استرداد حي على الطلب ده — مينفعش قبول جزئي');
        }
        offerTx.status = 'accepted';
        offerTx.decidedAt = new Date();
        await tx.save(offerTx);
        // خصم الأصناف غير المتوفرة من الطلب: حذف كامل أو تقليل كمية.
        // بلا استرجاع مخزون — الأصناف دي مش موجودة أصلًا.
        let removedTotal = 0;
        for (const u of offerTx.items) {
          const row = await tx.findOne(OrderItem, { where: { orderId: oTx.id, productId: u.productId } });
          if (!row) continue;
          if (u.quantity >= row.quantity) {
            removedTotal = round2(removedTotal + Number(row.total));
            await tx.remove(row);
          } else {
            const cut = round2(Number(row.priceSnapshot) * u.quantity);
            row.quantity -= u.quantity;
            row.total = round2(Number(row.total) - cut);
            removedTotal = round2(removedTotal + cut);
            await tx.save(row);
          }
        }
        // تدقيق فلوس 2026-12-15: قيمة الأصناف غير المتوفرة تخصم
        // من الباقي غير المحصّل أولًا (balanceDue) — الاسترداد
        // النقدي للمحفظة هو الفائض فوق الباقي بس. قبل الإصلاح كان
        // طلب جزئي (عربون 50، باقي 150) يسترد قيمة الصنف كاملة
        // (150) في المحفظة والباقي لسه مستحقًا كاملًا عند التسليم.
        const removedCapped = round2(Math.max(0, Math.min(removedTotal, Number(offerTx.proposedRefund), Number(oTx.total))));
        const balanceBefore = Math.max(0, round2(Number(oTx.balanceDue ?? 0)));
        const refundAmount = round2(Math.max(0, removedCapped - balanceBefore));
        const totalBefore = Number(oTx.total);
        oTx.total = round2(Number(oTx.total) - removedCapped);
        oTx.subtotal = round2(Number(oTx.subtotal) - removedCapped);
        oTx.balanceDue = round2(Math.max(0, balanceBefore - removedCapped));
        await tx.save(oTx);
        let refundRequest: RefundRequest | null = null;
        let refundCreated = false;
        // Split orders sit at 'partially_paid' after the deposit
        // confirms (never 'paid' until the balance collects) — the
        // excess-over-balance refund is still collected money owed
        // back, so both statuses must create it (gate 2026-12-16:
        // deposit 50, removed 180, balance 150 -> 30 never refunded).
        if ((oTx.paymentStatus === 'paid' || oTx.paymentStatus === 'partially_paid') && refundAmount > 0) {
          // دورة الاسترداد: معتمد فورًا (إلغاء من التاجر) وينزل المحفظة؛
          // markRefunded=false — الطلب يبقى مدفوعًا ويكمل تجهيزه.
          const comp: RefundComputation = {
            amount: refundAmount, rule: 'partial_items_unavailable',
            ruleLabelAr: REFUND_RULE_LABELS.partial_items_unavailable,
            deliveryFeeIncluded: false, hoursUntilAppointment: null,
          };
          const created = await this.createCancelRefundTx(tx, {
            userId: oTx.userId, vendorId: oTx.vendorId!, kind: 'order', orderId: oTx.id,
            comp, reason: 'أصناف غير متوفرة — قبول جزئي', actorId: v?.ownerId ?? user.id,
            autoApprove: true, partialOfferId: offerTx.id, markRefunded: false,
            originalTotalOverride: totalBefore, allowAdditionalRefund: true,
          });
          refundRequest = created.request;
          refundCreated = created.created;
        }
        await tx.save(AuditLog, tx.create(AuditLog, {
          actorId: user.id, action: 'order.partial_accepted', resourceType: 'order',
          resourceId: oTx.id, details: { orderNumber: oTx.orderNumber, offerId: offerTx.id, removedTotal: removedCapped, refundAmount, balanceDueAfter: oTx.balanceDue, refundRequestId: refundRequest?.id ?? null },
        }));
        return { offer: offerTx, order: oTx, refundRequest, refundCreated, refundAmount };
      });
      offer.status = accepted.offer.status;
      offer.decidedAt = accepted.offer.decidedAt;
      const refundRequest = accepted.refundRequest;
      // إشعار إنشاء الاسترداد (تاجر + مالك) بعد التثبيت.
      if (accepted.refundCreated && refundRequest) {
        await this.notifyRefundCreated(refundRequest, {
          userId: o.userId, vendorId: o.vendorId!,
          comp: { amount: Number(refundRequest.amount), rule: 'partial_items_unavailable', ruleLabelAr: REFUND_RULE_LABELS.partial_items_unavailable, deliveryFeeIncluded: false, hoursUntilAppointment: null },
          forceStatus: 'approved', actorId: user.id,
        });
      }
      if (v) {
        await this.notifyVendorTeamWithPerm(v, 'orders.view', 'order', 'العميل قبل العرض الجزئي',
          `العميل قبل العرض الجزئي للطلب ${o.orderNumber} في نشاط «${v.nameAr}»`,
          { orderId: o.id, customerId: o.userId, realActorId: user.id }, user.id);
        await this.notify(v.ownerId, 'order', 'العميل قبل العرض الجزئي',
          `العميل قبل العرض الجزئي على الطلب ${o.orderNumber} — الأصناف غير المتوفرة اتشالت${refundRequest ? ` والاسترداد ${refundRequest.requestNumber} بقيمة ${Number(refundRequest.amount)} جنيه نزل محفظته` : ''} — جهّز باقي الطلب`, { orderId: o.id, partialOfferId: offer.id, merchantName: v.nameAr, vendorId: v.id });
      }
      await this.notify(o.userId, 'order', 'تم قبول العرض الجزئي',
        `قبلت العرض الجزئي على طلبك ${o.orderNumber} — الأصناف غير المتوفرة اتشالت${refundRequest ? ` ومبلغ ${Number(refundRequest.amount)} جنيه نزل في محفظتك (استرداد ${refundRequest.requestNumber})` : ''}`, { orderId: o.id, partialOfferId: offer.id, merchantName: v?.nameAr ?? null, vendorId: o.vendorId });
      const fresh = await this.orders.findOne({ where: { id: o.id } });
      return {
        ...(await this.presentOrderLoaded(fresh ?? o)),
        partialOffer: await this.presentPartialOffer(offer, fresh ?? o),
        refund: refundRequest ? await this.presentRefund(refundRequest) : null,
      };
    }
    // رفض → إلغاء الطلب كله بدورة الاسترداد الكاملة (معتمد فورًا —
    // إلغاء من التاجر، بنفس منطق doCancelOrder).
    // Phase4 workflow2 (HIGH): the accept path claims under a row
    // lock, but reject was a plain save — an accept committing first
    // (partial refund already credited) was overwritten to
    // 'rejected' and the whole order then cancelled for a second,
    // full refund. Claim pending->rejected atomically; the loser
    // of accept-vs-reject gets a 409 and cancels nothing.
    const claim = await this.partialOffers.update(
      { id: offer.id, status: 'pending' },
      { status: 'rejected', decidedAt: new Date() });
    if (!claim.affected) {
      throw new ConflictException('العرض ده اتحسم أصلًا');
    }
    offer.status = 'rejected';
    offer.decidedAt = new Date();
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'order.partial_rejected', resourceType: 'order',
      resourceId: o.id, details: { orderNumber: o.orderNumber, offerId: offer.id },
    }));
    const cancelled = await this.doCancelOrder(o, { id: v?.ownerId ?? user.id } as AuthedUser, 'رفض العميل العرض الجزئي — أُلغي الطلب كله', { autoApprove: true });
    return { ...cancelled, partialOffer: await this.presentPartialOffer(offer, o) };
  }

  /** العرض الجزئي (المعلّق أو الأخير) على طلب — للعميل والتاجر
   *  والمالك وموظف بصلاحية قراءة الطلبات. */
  async getPartialOfferForOrder(orderId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('الطلب غير موجود');
    const v = await this.vendors.findOne({ where: { id: o.vendorId! } });
    const isVendor = !!(v && v.ownerId === user.id);
    const isEmployee = await this.employeeMayReadVendor(user, o.vendorId, 'orders.view');
    if (user.role !== 'admin' && user.id !== o.userId && !isVendor && !isEmployee) {
      throw new ForbiddenException('الطلب ده مش بتاعك');
    }
    const offer = await this.partialOffers.findOne({ where: { orderId: o.id }, order: { createdAt: 'DESC' } });
    if (!offer) return { offer: null };
    return { offer: await this.presentPartialOffer(offer, o) };
  }

  /** إلغاء الطلب يُبطل أي عرض جزئي معلّق عليه (بلا قرار عميل —
   *  إشعار الإلغاء نفسه يبلّغه). */
  private async voidPendingPartialOffer(orderId: string): Promise<void> {
    const pending = await this.partialOffers.find({ where: { orderId, status: 'pending' } });
    for (const offer of pending) {
      // Phase4 workflow2: conditional — never overwrite an offer a
      // concurrent accept/reject just decided.
      await this.partialOffers.update(
        { id: offer.id, status: 'pending' },
        { status: 'void', decidedAt: new Date() });
    }
  }

  /** The business's refund settlement (note 5 — auto-deduct): every
   *  APPROVED refund is a pending deduction on the business's next
   *  settlement, until it is settled exactly once — by the customer
   *  spending it on a later order from this business (wallet_spend)
   *  or by the business paying it in cash (cash_payout). The list
   *  shows what is still owed, to whom, and what already settled.
   *  NOTE: the deduction is against the BUSINESS (it owes the
   *  customer), not against the owner's subscription money — the
   *  subscription the business owes the owner is a separate line and
   *  is never reduced by customer refunds. */
  async vendorRefundSettlement(vendorId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (user.role !== 'admin' && v.ownerId !== user.id
      && !(await this.employeeMayReadVendor(user, vendorId, 'refunds.view'))) {
      throw new ForbiddenException('النشاط ده مش بتاعك');
    }
    const requests = await this.refunds.find({ where: { vendorId }, order: { createdAt: 'DESC' } });
    const entries = await this.ledger.find({ where: { vendorId } });
    const remainingById = new Map<string, number>();
    for (const r of requests) {
      const remP = entries.filter((e) => e.refundRequestId === r.id)
        .reduce((s, e) => s + toPiasters(e.amount), 0n);
      // D-3: negative per-request remainder alarms, reads 0 (as before).
      await this.alarmNegativeLedger(
        { kind: 'request', refundRequestId: r.id, userId: r.userId, vendorId }, remP);
      remainingById.set(r.id, remP > 0n ? fromPiasters(remP) : 0);
    }
    const pendingItems = await Promise.all(
      requests
        // Refund loop — النزاع مال معلّق لسه مدين به التاجر، فيبقى
        // في قائمة الخصم المعلق حتى يُحسم (لصالح العميل → يرجع
        // approved، لصالح التاجر → يُسوَّى).
        .filter((r) => ['approved', 'cash_pending_admin', 'disputed'].includes(r.status))
        .filter((r) => (remainingById.get(r.id) ?? 0) > 0)
        .map(async (r) => ({ ...(await this.presentRefund(r)), remainingBalance: remainingById.get(r.id) ?? 0 })),
    );
    const owedByUserP = new Map<string, bigint>();
    for (const e of entries) {
      owedByUserP.set(e.userId, (owedByUserP.get(e.userId) ?? 0n) + toPiasters(e.amount));
    }
    for (const [uid, piasters] of owedByUserP) {
      await this.alarmNegativeLedger({ kind: 'wallet', userId: uid, vendorId }, piasters);
    }
    const owedByUser = new Map([...owedByUserP].map(([k, v]) => [k, fromPiasters(v)]));
    const owedUsers = [...owedByUser.entries()].filter(([, b]) => b > 0);
    const customers = owedUsers.length
      ? await this.users.find({ where: owedUsers.map(([id]) => ({ id })) })
      : [];
    const cById = new Map(customers.map((u) => [u.id, u]));
    return {
      vendorId: v.id,
      vendorName: v.nameAr,
      pendingRefundDeductions: {
        count: pendingItems.length,
        total: round2(pendingItems.reduce((s, p) => s + p.remainingBalance, 0)),
        items: pendingItems,
      },
      walletBalancesOwed: owedUsers.map(([userId, balance]) => ({
        userId, customerName: cById.get(userId)?.fullName ?? null, balance,
      })),
      totals: {
        approvedTotal: round2(requests.filter((r) => ['approved', 'cash_pending_admin', 'settled_cash', 'settled_wallet', 'settled_customer'].includes(r.status)).reduce((s, r) => s + Number(r.amount), 0)),
        settledCashTotal: round2(requests.filter((r) => r.status === 'settled_cash').reduce((s, r) => s + Number(r.amount), 0)),
        settledWalletTotal: round2(requests.filter((r) => r.status === 'settled_wallet').reduce((s, r) => s + Number(r.amount), 0)),
        // Refund loop — ما سوّاه التاجر بتحويل خارجي وأكّده العميل.
        settledCustomerTotal: round2(requests.filter((r) => r.status === 'settled_customer').reduce((s, r) => s + Number(r.amount), 0)),
      },
      noteAr: 'كل استرداد معتمد يُخصم تلقائيًا من تسوية النشاط القادمة: إما بخصمه من فاتورة العميل التالية من نفس النشاط، أو بدفعه نقدًا للعميل بإثبات وموافقة الإدارة، أو بتحويله للعميل بنفس وسيلة الدفع الأصلية وتأكيد العميل الاستلام — مرة واحدة فقط، بلا خصم مزدوج.',
    };
  }

  // ---------------- RESOURCES & BOOKINGS ----------------
  async createResource(vendorId: string, user: AuthedUser, rawDto: CreateResourceDto) {
    // R4-D460: whitelist (vendorId comes from the route, never body).
    const dto = { ...pickAllowed(rawDto, ['categoryId', 'subtype', 'maxBookingsPerHalfHour', 'maxBookingsPerHour', 'nameAr', 'pricePerUnit', 'dayPricePerUnit', 'nightPricePerUnit', 'nightFromHour', 'depositAmount', 'disabledSlots', 'depositRefundPolicy', 'workingHours', 'workingDays', 'daysOff', 'followUpCount', 'followUpPrices', 'followupCount', 'followupPrices', 'doctorSettings', 'isActive', 'assignedUserId']), type: rawDto?.type } as CreateResourceDto;
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const createIsOwner = v.ownerId === user.id || user.role === 'admin';
    if (!createIsOwner
      && !(await this.teamMemberHasPermForResource(user.id, vendorId, 'resources.create', null))) {
      throw new ForbiddenException('إنشاء مورد لصاحب النشاط أو موظف مخوّل بكل الموارد بس');
    }
    if (!createIsOwner && dto.assignedUserId !== undefined) {
      throw new ForbiddenException('ربط المورد بموظف لصاحب النشاط بس');
    }
    // تجميد النشاط (أحمد 2026-12-11): لا رفع موارد جديدة وقت التجميد.
    if (user.role !== 'admin' && isActivityFrozen(v)) throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر
    // الجديد لا ينشئ موردًا قابلًا للحجز قبل تأكيد دفع أول اشتراك —
    // المالك مستثنى.
    if (user.role !== 'admin') await this.people.assertFirstSubscriptionPaid(vendorId);
    // أحمد 2026-12-09 (3 تعديلات — أقسام بلا دفع + تقسيم
    // السيارات): تاجر في قسم بلا دفع مبيعملش مورد قابل للحجز
    // (الحجز مدفوع). **استثناء واحد: تأجير السيارات** — التاجر
    // بتاع التأجير بيعمل مورد تأجير ('rental') بس، وممنوع عليه
    // أي نوع تاني؛ وتاجر سيارات غير تأجير مبيعملش مورد أصلًا.
    // نوع 'rental' نفسه محجوز لتاجر تأجير سيارات بس.
    // بوابات الأقسام: لا مورد قابل للحجز جديد في قسم معطّل.
    const vendorSlug = (await assertVendorCategoryActive(v, this.categories)).slug;
    if (dto.type === 'rental') {
      if (vendorSlug !== 'cars' || !isRentalCarsKind(v.carsKind)) {
        throw new BadRequestException('مورد التأجير لتاجر تأجير سيارات بس');
      }
    } else if (isNoPaymentCategorySlug(vendorSlug)) {
      throw new BadRequestException('هذا القسم بلا حجز داخل التطبيق — تواصل مباشرة مع صاحب النشاط');
    }
    // أحمد 2026-12-09 (قسم واحد لكل تاجر): المورد القابل للحجز في
    // قسم نشاطه بس.
    if (dto.categoryId !== v.categoryId) {
      throw new BadRequestException('المورد لازم يكون في قسم نشاطك — التاجر قسم واحد بس');
    }
    const { dayPricePerUnit, followupCount: _lcCount, followupPrices: _lcPrices, doctorSettings: _nestedSettings, ...rest } = dto as CreateResourceDto & { dayPricePerUnit?: number; doctorSettings?: Record<string, unknown> };
    // dayPricePerUnit is an alias for pricePerUnit (the day rate) — the
    // resource stores ONE day price, never two.
    const pricePerUnit = dayPricePerUnit ?? dto.pricePerUnit;
    // Fix round 14 — doctor profile fields (working days/days off/
    // follow-up count + per-follow-up prices); rejected on non-doctor
    // resources, normalized (prices padded/truncated to the count).
    // Fix round 15 (R-07) — validateDoctorSettings merges the
    // lowercase aliases too, and the response is presented (both
    // casings) so the caller can confirm the save landed.
    // قسم الخروجات والألعاب (2026-12-09): نوع المكان (subtype) على
    // مورد outings بس — مفتاح معروف أو نص حر؛ غيرها 400.
    const doctor = validateDoctorSettings(dto, dto.type === 'doctor', null, null, null);
    const outingsSubtype = dto.type === 'outings' && dto.subtype !== undefined
      ? validateOutingsSubtype(dto, true)
      : dto.subtype !== undefined
        ? validateOutingsSubtype(dto, false)
        : undefined;
    // سعة الحجوزات (أحمد 2026-12-09): 1–50؛ الملاعب دايمًا null
    // (= 1 عبر resourceCapacity — المنع للملاعب بس)؛ التأجير
    // دايمًا null برضه (= 1 حجز في اليوم — عربية واحدة).
    const capHalf = dto.type === 'field' || dto.type === 'rental' ? null : coerceBookingCapacity(dto.maxBookingsPerHalfHour, 'maxBookingsPerHalfHour');
    const capHour = dto.type === 'field' || dto.type === 'rental' ? null : coerceBookingCapacity(dto.maxBookingsPerHour, 'maxBookingsPerHour');
    // تأجير السيارات (أحمد 2026-12-09): السعر اليومي إجباري
    // (> 0) — هو اللي بيتحجز بيه اليوم كامل.
    // R4-D462: decimal(10,2) ceilings on every resource money field.
    assertMoneyCap(pricePerUnit, 'السعر');
    assertMoneyCap(dto.nightPricePerUnit ?? 0, 'سعر الليل');
    assertMoneyCap(dto.depositAmount ?? 0, 'العربون');
    if (dto.type === 'rental' && !(Number(pricePerUnit) > 0)) {
      throw new BadRequestException('سعر إيجار اليوم إجباري وأكبر من صفر');
    }
    // R4-D461: negative money rejected Arabic 400 on CREATE too (the
    // old code only checked price on update, deposit never). Price
    // must be > 0 (Ahmed's price rule) EXCEPT table/lesson, whose
    // established model is price 0 + deposit (seed rows + booking
    // flow charge the deposit, not a unit price).
    if (dto.type === 'table' || dto.type === 'lesson') {
      assertMoneyNotNegative(pricePerUnit, 'سعر المورد');
    } else if (dto.type !== 'rental') {
      assertMoneyPositive(pricePerUnit, 'سعر المورد');
    }
    if (dto.depositAmount !== undefined) assertMoneyNotNegative(dto.depositAmount, 'مبلغ العربون');
    if (dto.nightPricePerUnit !== undefined) assertMoneyNotNegative(dto.nightPricePerUnit, 'سعر الليل');
    if (dto.assignedUserId) {
      if (!UUID_RE.test(dto.assignedUserId)) throw new BadRequestException('الموظف المرتبط بالمورد غير موجود');
      const member = await this.ds.getRepository(VendorTeamMember).findOne({
        where: { vendorId, userId: dto.assignedUserId },
      });
      if (dto.assignedUserId !== v.ownerId && !teamMembershipActive(member)) {
        throw new BadRequestException('الموظف المرتبط بالمورد لازم يكون عضوًا نشطًا في فريق النشاط');
      }
    }
    const saved = await this.resources.save(this.resources.create({ ...rest, pricePerUnit, vendorId, subtype: outingsSubtype ?? null, maxBookingsPerHalfHour: capHalf, maxBookingsPerHour: capHour, ...doctor }));
    return presentResource(saved);
  }
  /** Owner (or the vendor himself) updates a resource — price, day/night
   *  rates, hours, active flag. This is how a wrong live price (e.g. the
   *  field's 200 vs the 150 daytime product) is corrected without a
   *  re-seed: the resource price is the single source of truth for the
   *  booking charge. */
  async updateResource(id: string, user: AuthedUser, rawDto: UpdateResourceDto) {
    // R4-D460: whitelist before Object.assign(r, rest, doctor) —
    // vendorId/id/type can never be mass-assigned.
    const dto = pickAllowed(rawDto, ['categoryId', 'subtype', 'maxBookingsPerHalfHour', 'maxBookingsPerHour', 'nameAr', 'pricePerUnit', 'dayPricePerUnit', 'nightPricePerUnit', 'nightFromHour', 'depositAmount', 'disabledSlots', 'depositRefundPolicy', 'workingHours', 'workingDays', 'daysOff', 'followUpCount', 'followUpPrices', 'followupCount', 'followupPrices', 'doctorSettings', 'isActive', 'assignedUserId']);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المورد غير موجود');
    const r = await this.resources.findOne({ where: { id } });
    if (!r) throw new NotFoundException('المورد غير موجود');
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (!v) throw new ForbiddenException('المورد ده مش بتاعك');
    const updateIsOwner = v.ownerId === user.id || user.role === 'admin';
    if (!updateIsOwner) {
      // Secretary/doctor schedule management within granted scope:
      // hours/days-off/disabled slots only. Price, identity, capacity,
      // follow-up fees and assignment stay with the activity owner.
      const scheduleKeys = new Set(['workingHours', 'workingDays', 'daysOff', 'disabledSlots', 'doctorSettings']);
      const keys = Object.keys(dto).filter((k) => (dto as Record<string, unknown>)[k] !== undefined);
      const nested = (dto as { doctorSettings?: Record<string, unknown> }).doctorSettings;
      const nestedOk = !nested || Object.keys(nested).every((k) =>
        ['workingHours', 'workingDays', 'daysOff', 'disabledSlots'].includes(k));
      if (!keys.length || keys.some((k) => !scheduleKeys.has(k)) || !nestedOk
        || !(await this.teamMemberHasPermForResource(user.id, r.vendorId, 'resources.create', r.id))) {
        throw new ForbiddenException('تعديل مواعيد المورد ده لصاحب النشاط أو موظف مخوّل ضمن نطاقه بس');
      }
    }
    // تجميد النشاط (أحمد 2026-12-11): لا تعديل مورد ولا سعره وقت التجميد.
    if (user.role !== 'admin' && isActivityFrozen(v)) throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
    // أحمد 2026-12-09 (قسم واحد لكل تاجر): نقل مورد لقسم تاني مرفوض.
    if (dto.categoryId !== undefined && dto.categoryId !== v.categoryId) {
      throw new BadRequestException('المورد لازم يفضل في قسم نشاطك — التاجر قسم واحد بس');
    }
    // R4-D461: negative money on update too, Arabic 400 (deposit was
    // unchecked even here). Delta (coordinator decision, review §6.1):
    // a price UPDATE aligns with CREATE — pricePerUnit/dayPricePerUnit
    // must be > 0, except table/lesson whose established model is
    // price 0 (deposit / lesson-product price is the real charge), so
    // those stay >= 0. Night price and deposit stay >= 0 exactly as on
    // create; a table deposit of 0 is explicitly accepted (free table
    // booking is the merchant's choice — review §6.2, no change).
    // Only fields actually being written are checked: an unrelated
    // PATCH on a legacy 0-price row is not rejected.
    const zeroPriceOk = r.type === 'table' || r.type === 'lesson';
    const assertResourcePrice = (value: unknown) => {
      if (zeroPriceOk) assertMoneyNotNegative(value, 'سعر المورد');
      else assertMoneyPositive(value, 'سعر المورد');
    };
    if (dto.pricePerUnit !== undefined) assertResourcePrice(dto.pricePerUnit);
    if (dto.dayPricePerUnit !== undefined && dto.dayPricePerUnit !== null) assertResourcePrice(dto.dayPricePerUnit);
    if (dto.nightPricePerUnit !== undefined && dto.nightPricePerUnit !== null) assertMoneyNotNegative(dto.nightPricePerUnit, 'سعر الليل');
    if (dto.depositAmount !== undefined) assertMoneyNotNegative(dto.depositAmount, 'مبلغ العربون');
    // R4-D462 (train 19): decimal(10,2) ceilings on UPDATE too, service
    // level (direct callers bypass the DTO @Max) — Min + cap together.
    if (dto.pricePerUnit !== undefined) assertMoneyCap(dto.pricePerUnit, 'سعر المورد');
    if (dto.dayPricePerUnit !== undefined && dto.dayPricePerUnit !== null) assertMoneyCap(dto.dayPricePerUnit, 'سعر المورد');
    if (dto.nightPricePerUnit !== undefined && dto.nightPricePerUnit !== null) assertMoneyCap(dto.nightPricePerUnit, 'سعر الليل');
    if (dto.depositAmount !== undefined) assertMoneyCap(dto.depositAmount, 'مبلغ العربون');
    // F1 root cause (live, 2026-11-28): the price-edit UI sends
    // `dayPricePerUnit` (the name the availability endpoint returns), but
    // this endpoint only persisted `pricePerUnit` — so a day price saved
    // as 150 never landed and the resource kept charging its old flat
    // 200. dayPricePerUnit is now accepted as an alias for pricePerUnit.
    // Fix round 15 (R-07) — the lowercase follow-up aliases are
    // stripped from `rest` here (they are merged by
    // validateDoctorSettings below); leaving them in would attach a
    // non-column property to the entity.
    const { dayPricePerUnit, followupCount: _lcCount, followupPrices: _lcPrices, doctorSettings: _nestedSettings, ...rest } = dto as Partial<CreateResourceDto> & { dayPricePerUnit?: number | null; followupCount?: unknown; followupPrices?: unknown; doctorSettings?: Record<string, unknown> };
    if (dayPricePerUnit !== undefined && dayPricePerUnit !== null) {
      (rest as Partial<CreateResourceDto>).pricePerUnit = dayPricePerUnit;
    }
    // R36 (decision 13): nested `doctorSettings.consultationPrice` is
    // the read shape's price — honor it as a pricePerUnit alias when
    // no flat price is sent (a full round-trip already carries flat
    // pricePerUnit, which wins). A present-but-invalid nested price
    // is a 400, never silently dropped.
    const nestedPrice = _nestedSettings?.consultationPrice;
    if (nestedPrice !== undefined) {
      // Same delta rule as the flat price fields: > 0 (table/lesson
      // >= 0) — a nested consultationPrice of 0 must not slip a zero
      // price past the flat-field guard.
      if (zeroPriceOk) assertMoneyNotNegative(nestedPrice, 'سعر الكشف');
      else assertMoneyPositive(nestedPrice, 'سعر الكشف');
      assertMoneyCap(nestedPrice, 'سعر الكشف'); // R4-D462 ceiling too
      if (dto.pricePerUnit === undefined && dayPricePerUnit === undefined) {
        (rest as Partial<CreateResourceDto>).pricePerUnit = nestedPrice;
      }
    }
    // R35 fix (Fields D4) — disabledSlots are validated + normalised
    // here (HH:MM, deduped, at most 24), never stored raw: a bad
    // entry is a 400, not a silently unmatchable slot. Doctors are
    // EXEMPT: the doctor panel sends slot start-HOURS as numbers
    // (D6, toggleDocSlot/saveDoctorHours) and validateDoctorSettings
    // below validates those — normalising them as HH:MM would 400
    // every doctor slot toggle.
    if (r.type !== 'doctor' && (rest as Partial<CreateResourceDto>).disabledSlots !== undefined) {
      const raw = (rest as Partial<CreateResourceDto>).disabledSlots;
      if (!Array.isArray(raw)) throw new BadRequestException('المواعيد المعطّلة لازم تكون قائمة أوقات بصيغة HH:MM');
      const norm: string[] = [];
      for (const x of raw) {
        const n = normalizeHHMM(x);
        if (!n) throw new BadRequestException(`الموعد المعطّل ${JSON.stringify(x)} مش وقت صحيح بصيغة HH:MM`);
        if (!norm.includes(n)) norm.push(n);
      }
      if (norm.length > 24) throw new BadRequestException('المواعيد المعطّلة أقصاها 24 ساعة');
      (rest as Partial<CreateResourceDto>).disabledSlots = norm;
    }
    // Fix round 14 — doctor profile fields on the doctor's own resource
    // (or the owner's): validated + normalized against the STORED
    // follow-up count, so a prices-only PATCH cannot shrink the count.
    // Fix round 15 (R-07) — the response is presented (both casings)
    // so the doctor/owner panel can confirm the save landed instead of
    // silently re-reading 0 / [].
    // قسم الخروجات والألعاب (2026-12-09): نوع المكان (subtype) على
    // مورد outings بس — مفتاح معروف أو نص حر؛ غيرها 400. القيمة
    // المُطَبَّعة هي اللي تتخزن (rest بيحمل الخام).
    if ((rest as Partial<CreateResourceDto>).subtype !== undefined) {
      (rest as Partial<CreateResourceDto>).subtype = validateOutingsSubtype(
        rest as Partial<CreateResourceDto>, r.type === 'outings',
      );
    }
    // سعة الحجوزات (أحمد 2026-12-09): 1–50؛ null تمسح للافتراضي
    // (1). الملاعب دايمًا null (= 1 عبر resourceCapacity) مهما اتبعت؛
    // التأجير زيها (عربية واحدة في اليوم).
    // كل حقل لوحده: PATCH بحقل واحد لا يمسح التاني (كان إرسال
    // maxBookingsPerHalfHour بس يصفّر maxBookingsPerHour لـnull=1).
    if ((rest as Partial<CreateResourceDto>).maxBookingsPerHalfHour !== undefined) {
      (rest as Partial<CreateResourceDto>).maxBookingsPerHalfHour = r.type === 'field' || r.type === 'rental'
        ? null
        : coerceBookingCapacity((rest as Partial<CreateResourceDto>).maxBookingsPerHalfHour, 'maxBookingsPerHalfHour');
    }
    if ((rest as Partial<CreateResourceDto>).maxBookingsPerHour !== undefined) {
      (rest as Partial<CreateResourceDto>).maxBookingsPerHour = r.type === 'field' || r.type === 'rental'
        ? null
        : coerceBookingCapacity((rest as Partial<CreateResourceDto>).maxBookingsPerHour, 'maxBookingsPerHour');
    }
    if (dto.assignedUserId) {
      if (!UUID_RE.test(dto.assignedUserId)) throw new BadRequestException('الموظف المرتبط بالمورد غير موجود');
      const member = await this.ds.getRepository(VendorTeamMember).findOne({
        where: { vendorId: r.vendorId, userId: dto.assignedUserId },
      });
      if (dto.assignedUserId !== v.ownerId && !teamMembershipActive(member)) {
        throw new BadRequestException('الموظف المرتبط بالمورد لازم يكون عضوًا نشطًا في فريق النشاط');
      }
    }
    const doctor = validateDoctorSettings(dto, r.type === 'doctor', r.followUpCount, r.followUpPrices, r.workingHours);
    Object.assign(r, rest, doctor);
    return presentResource(await this.resources.save(r));
  }
  /** بوابات الأقسام/الاعتماد: المورد يظهر للعامة بس ونشاطه معتمد
   *  وقسمه مفعّل — موارد الأنشطة غير المعتمدة كانت بتتسرب من
   *  GET /resources العامة. صاحب النشاط والمالك يشوفوا مواردهم
   *  دايمًا (لوحاتهم). */
  private async resourceVisibleTo(r: BookableResource, requester?: AuthedUser): Promise<boolean> {
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (!v) return false;
    if (requester && (requester.id === v.ownerId || requester.role === 'admin')) return true;
    const cat = v.categoryId ? await this.categories.findOne({ where: { id: v.categoryId } }) : null;
    return resourcePubliclyVisible(v.status, cat);
  }
  async listResources(vendorId?: string, type?: string, requester?: AuthedUser, page?: { limit?: unknown; offset?: unknown; page?: unknown }) {
    // Fix round 8 — deterministic order (createdAt ASC): the E2E suite
    // takes resources[0] by type and the doctor[0] MUST be the kids
    // clinic (150 / 09:00–17:00, created first). Without an order the
    // DB may return any doctor resource first.
    // Fix round 15 (R-07) — presented (both follow-up casings).
    const rows = await this.resources.find({
      where: { ...(vendorId ? { vendorId } : {}), ...(type ? { type } : {}) },
      order: { createdAt: 'ASC' },
    });
    if (!rows.length) return [];
    // Visibility in bulk: vendor + category maps, no N+1.
    const vids = [...new Set(rows.map((r) => r.vendorId))];
    const vs = await this.vendors.find({ where: vids.map((id) => ({ id })) });
    const vendorById = new Map(vs.map((v) => [v.id, v]));
    const catIds = [...new Set(vs.map((v) => v.categoryId).filter(Boolean))];
    const cats = catIds.length ? await this.categories.find({ where: catIds.map((id) => ({ id })) }) : [];
    const catById = new Map(cats.map((c) => [c.id, c]));
    const visible = rows.filter((r) => {
      const v = vendorById.get(r.vendorId);
      if (!v) return false;
      if (requester && (requester.id === v.ownerId || requester.role === 'admin')) return true;
      return resourcePubliclyVisible(v.status, catById.get(v.categoryId) ?? null);
    });
    // ترقيم صفحات بعد مرشح الظهور (الافتراضي 100، سقف 500).
    return paginateArray(visible, parsePagination(page)).map((r) => presentResource(r));
  }
  /** Ungated read for INTERNAL flows (createBooking re-checks vendor
   *  status/category itself and must keep its precise Arabic errors;
   *  setHallPricing checks ownership right after). Public reads go
   *  through getResource below. */
  private async getResourceRaw(id: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المورد غير موجود');
    const r = await this.resources.findOne({ where: { id } });
    if (!r) throw new NotFoundException('المورد غير موجود');
    // Fix round 15 (R-07) — presented (both follow-up casings).
    return presentResource(r);
  }
  async getResource(id: string, requester?: AuthedUser) {
    const r = await this.getResourceRaw(id);
    // مورد نشاط غير معتمد/قسم معطّل = 404 للعامة (وجوده نفسه مخفي).
    if (!(await this.resourceVisibleTo(r as BookableResource, requester))) {
      throw new NotFoundException('المورد غير موجود');
    }
    return r;
  }
  /** Fix round 15 (R-07) — `GET /resources/:id/followups`: the
   *  doctor's follow-up configuration, in one call, under BOTH
   *  casings — the endpoint the UI used to call and get a 404 for
   *  (so it fell back to a local mirror that always read 0). Public
   *  (like availability): the patient needs the terms before booking.
   *  With `?patientName=<الاسم الرباعي>` the response also carries
   *  that patient's live state — used / allowed / remaining, the next
   *  follow-up's ordinal + price, and whether the allowance is
   *  exhausted («الإعادات خلصت ولازم كشف جديد»). Without a patient
   *  name, `patient` is null and only the configuration is returned.
   *  بوابات الأقسام: حالة المريض بالاسم لا تُقرأ إلا للمريض نفسه/
   *  الحساب الحاجز له/صاحب النشاط/المالك — الضيف ياخد الإعدادات بس.
   *  Non-doctor resources are a 400. */
  async getDoctorFollowUps(resourceId: string, patientNameRaw?: string, requester?: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(resourceId)) throw new NotFoundException('المورد غير موجود');
    const row = await this.resources.findOne({ where: { id: resourceId } });
    if (!row) throw new NotFoundException('المورد غير موجود');
    // مورد طبيب نشاطه غير معتمد/قسمه معطّل لا يُقرأ علنًا (نفس
    // بوابة GET /resources) — صاحب النشاط والمالك بس.
    if (!(await this.resourceVisibleTo(row, requester))) {
      throw new NotFoundException('المورد غير موجود');
    }
    if (row.type !== 'doctor') {
      throw new BadRequestException('المتابعات لموارد الأطباء بس');
    }
    const settings = doctorSettingsOf(row);
    const patientName = patientNameRaw ? normalizePatientName(patientNameRaw) : '';
    let patient: Record<string, unknown> | null = null;
    // حالة متابعات مريض بالاسم ليست للضيف ولا لأي حساب غريب يكتب
    // الاسم: المريض نفسه، أو الحساب اللي حجز له عند الطبيب ده، أو
    // صاحب النشاط/المالك. غير كده الإعدادات بس وpatient=null.
    let maySeePatient = false;
    if (patientName && requester) {
      const vendor = await this.vendors.findOne({ where: { id: row.vendorId } });
      const account = await this.users.findOne({ where: { id: requester.id } });
      let bookedForPatient = false;
      if (account && normalizePatientName(account.fullName ?? '') !== patientName
        && requester.id !== vendor?.ownerId && account.role !== 'admin') {
        const mine = await this.bookings.find({ where: { resourceId: row.id, userId: requester.id } });
        bookedForPatient = mine.some((b) => normalizePatientName(b.patientName ?? '') === patientName);
      }
      maySeePatient = canSeePatientFollowUpState({
        requesterId: requester.id,
        isAdmin: account?.role === 'admin',
        vendorOwnerId: vendor?.ownerId ?? null,
        patientName,
        accountName: account ? normalizePatientName(account.fullName ?? '') : null,
        bookedForPatient,
      });
    }
    if (patientName && maySeePatient) {
      const st = await this.followUpState(this.bookings, row.id, patientName, settings);
      const remaining = Math.max(0, st.allowed - st.used);
      patient = {
        patientName,
        followUpsUsed: st.used,
        followUpsAllowed: st.allowed,
        followUpsRemaining: remaining,
        nextFollowUpOrdinal: st.exhausted ? null : st.ordinal,
        nextFollowUpPrice: st.exhausted ? null : st.price,
        exhausted: st.exhausted,
        /* R35 (D1) — no prior consultation: a follow-up is not
           bookable at all until the patient has a كشف جديد here. */
        hasPriorConsultation: st.hasPriorConsultation,
        requiresConsultation: !st.hasPriorConsultation,
        messageAr: st.exhausted ? 'الإعادات خلصت ولازم كشف جديد'
          : (!st.hasPriorConsultation ? 'الإعادة تتطلب كشفًا جديدًا أولًا عند هذا الطبيب' : null),
      };
    }
    const followUps = settings.followUpPrices.map((price, i) => ({
      ordinal: i + 1,
      price,
      used: patient ? i < (patient.followUpsUsed as number) : false,
    }));
    return {
      resourceId: row.id,
      resourceName: row.nameAr,
      vendorId: row.vendorId,
      consultationPrice: settings.consultationPrice,
      workingDays: settings.workingDays,
      daysOff: settings.daysOff,
      followUpCount: settings.followUpCount,
      followupCount: settings.followupCount,
      followUpPrices: [...settings.followUpPrices],
      followupPrices: [...settings.followupPrices],
      followUps,
      patient,
    };
  }
  /** Public slot info — the slot length is the resource's canonical
   *  slotMinutes (doctor: 60 min since fix round 10 — the UI books
   *  doctor slots by the hour, e.g. 21:00–22:00, and a booking for a
   *  slot labelled by the hour records exactly slotMinutes; D8d/D-DOC-1).
   *  Field day/night prices are exposed here too so the listing and
   *  the booking charge agree. */
  async availability(resourceId: string, date: string, requester?: AuthedUser) {
    // Fix round 6, I3 — a missing/malformed date used to query with
    // `date: undefined` (TypeORM drops it, so the booked list silently
    // covered ALL dates) instead of failing. The widget always sends a
    // date; a bad one is a 400 with a clear message, never a wrong list.
    if (!isRealDateStr(date)) {
      throw new BadRequestException('التاريخ غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD');
    }
    const r = await this.getResource(resourceId, requester);
    const booked = await this.bookings.find({
      where: { resourceId, date, status: In(['confirmed', 'awaiting_payment_confirmation']) },
    });
    // امتداد عابر منتصف الليل من اليوم السابق (23:00 ساعتين
    // يقفل 00:00–01:00 هنا) — بنفس إزاحة فحص الإنشاء.
    const bookedPrev = await this.bookings.find({
      where: { resourceId, date: shiftDateStr(date, -1), status: In(['confirmed', 'awaiting_payment_confirmation']) },
    });
    // F1 — ONE price source: every price below comes from the resource's
    // pricePerUnit (day) / nightPricePerUnit (night) / nightFromHour, the
    // same values createBooking() charges from. priceByHour spells the
    // charge out for every hour so the booking widget never computes a
    // price from a second source (e.g. a product price).
    const priceByHour: Record<string, number> = {};
    // Fix round 14 (B4) — a hall WITH an owner-set pricing matrix
    // quotes the matrix per hour (season + day/night + Thursday
    // premium), so the widget and the booking charge agree exactly.
    // Fix round 15 (R-24) — a hall WITHOUT a matrix quotes the same
    // way from the fallback matrix (resource rates + default 20%
    // Thursday premium), never the flat day/night rate.
    const hallMatrix = r.type === 'hall'
      ? await this.hallPricing.findOne({ where: { resourceId: r.id } })
      : null;
    for (let h = 0; h < 24; h++) {
      const hh = `${String(h).padStart(2, '0')}:00`;
      priceByHour[String(h).padStart(2, '0')] = r.type === 'hall'
        ? hallPriceFor(hallMatrix ?? hallFallbackPricing(r), date, timeOfDayFor(hh, r.nightFromHour)).price
        : this.unitPriceFor(r, hh);
    }
    // Fix round 14 — doctor profile on the availability read, so the
    // booking widget can show consultation + per-follow-up prices,
    // working days and days off without a second call — and whether
    // THIS date is bookable at all (a day off / non-working weekday
    // is rejected by POST /bookings too; this is only the display).
    const doctorSettings = r.type === 'doctor' ? doctorSettingsOf(r) : null;
    // إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
    // التاجر نفسه مقفول في اليوم ده (إجازة أو مش يوم شغل) أو ساعات
    // عمله بتحدد الساعات المتاحة: الواجهة بتقفل كل الأوقات لما
    // vendorClosed=true، وcreateBooking بيقفلها على الخادم برضه.
    const _availVendor = await this.vendors.findOne({ where: { id: r.vendorId } });
    const _vendorDayClosed = _availVendor ? vendorClosedOnDate(_availVendor, date) : { closed: false, reasonAr: null };
    // سعة الحجوزات (أحمد 2026-12-09): الساعة «محجوزة» في الواجهة
    // لما حجز ساعة يبدأ فيها يخالف السعة (مش لما يكون فيها أي حجز
    // — ده كان المنع القديم للكل، وبقى للملاعب بس بسعة 1).
    const cap = resourceCapacity(r);
    const liveToday = booked.filter((b) => !isStaleAwaitingBooking(b));
    const liveBooked = [
      ...liveToday.map((b) => ({ ...b, ...bookingInterval(b, 0) })),
      ...bookedPrev.filter((b) => !isStaleAwaitingBooking(b))
        .map((b) => ({ ...b, ...bookingInterval(b, -1) })),
    ];
    const bookedCountsByHour: Record<string, number> = {};
    for (let h = 0; h < 24; h++) {
      let n = 0;
      for (const b of liveBooked) {
        if (b.startMin < (h + 1) * 60 && h * 60 < b.endMin) n++;
      }
      bookedCountsByHour[String(h).padStart(2, '0')] = n;
    }
    return {
      resourceId, date, workingHours: r.workingHours ?? null,
      slotMinutes: r.workingHours?.slotMinutes ?? 60,
      pricePerUnit: Number(r.pricePerUnit), depositAmount: Number(r.depositAmount),
      dayPricePerUnit: Number(r.pricePerUnit),
      nightPricePerUnit: r.nightPricePerUnit != null ? Number(r.nightPricePerUnit) : null,
      nightFromHour: r.nightFromHour ?? 18,
      // سعة الحجوزات الفعالة (أحمد 2026-12-09): الملاعب 1/1 دايمًا.
      maxBookingsPerHalfHour: cap.half,
      maxBookingsPerHour: cap.hour,
      bookedCountsByHour,
      // Fix round 6, I3 — tells the widget whether a night rate is
      // CONFIGURED at all: null nightPricePerUnit means "no night rate",
      // not "prices failed to load" (doctor/table resources have none
      // by design; the widget must not block a day booking on it).
      hasNightRate: r.nightPricePerUnit != null,
      priceByHour,
      // R35 fix (S1-D2) — bookedStartTimes now expands every live
      // booking to EVERY hour it covers (a 20:00 2h booking blocks
      // 20:00 AND 21:00), so a second client never sees an occupied
      // hour as free. Derived from startTime + endTime (healed to
      // hoursCount when endTime is missing); end <= start wraps past
      // midnight and is treated as next-day.
      // أحمد 2026-12-09: الساعة «محجوزة» لما حجز ساعة يبدأ فيها
      // يخالف السعة (capacityAllows) — للملاعب (سعة 1) ده نفس
      // التوسيع القديم؛ لغيرها الساعة تفضل متاحة لحد ما تتملي.
      bookedStartTimes: (() => {
        // تأجير السيارات (أحمد 2026-12-09): العربية بتتأجر يوم
        // كامل — أي حجز حي في اليوم ده بيقفل اليوم كله (كل الساعات
        // الـ 24) في الواجهة، مش ساعة الاستلام بس.
        if (r.type === 'rental' && liveToday.length > 0) {
          return Array.from({ length: 24 }, (_, h) => hhmmOf(h * 60));
        }
        const out: string[] = [];
        for (let h = 0; h < 24; h++) {
          if (!capacityAllows(liveBooked, h * 60, h * 60 + 60, cap.half, cap.hour)) out.push(hhmmOf(h * 60));
        }
        return out;
      })(),
      /* R35 (D6) — hours the doctor switched off in his panel: the
         booking widget must not offer them, and createBooking rejects
         them server-side too. R35 fix (Fields D4) — hours the owner
         closed on the resource itself (disabledSlots); the widget
         greys them out and createBooking rejects them. */
      disabledStartTimes: [...new Set([
        // R35 merge: the column holds numbers (doctor hours) or
        // "HH:MM" strings (field hours) — normalize to "HH:MM".
        ...(r.disabledSlots ?? []).map((x) => (typeof x === 'number' ? `${String(x).padStart(2, '0')}:00` : String(x))),
        ...(r.type === 'doctor' && doctorSettings ? doctorSettings.disabledSlots.map((hh) => `${String(hh).padStart(2, '0')}:00`) : []),
      ])],
      // R35 fix (Fields D6 / D-19) — an unpaid booking holds its slot
      // this long (hours) before the hold releases.
      paymentHoldHours: 24,      doctorSettings,
      dayOff: doctorSettings ? doctorSettings.daysOff.includes(date) : false,
      workingDay: doctorSettings
        ? (doctorSettings.workingDays === null || doctorSettings.workingDays.includes(weekdayOf(date)))
        : true,
      // إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
      // إغلاق التاجر نفسه في اليوم ده + ساعات عمله (الواجهة بتقفل كل
      // الأوقات لما vendorClosed=true).
      vendorClosed: _vendorDayClosed.closed,
      vendorClosedMessageAr: _vendorDayClosed.reasonAr,
      vendorWorkingHours: _availVendor?.workingHours ?? null,
      resourceAbsenceWindows: normalizeAbsenceWindows(r.absenceWindows),
      resourceClosed: !!absenceOverlapsBooking(r.absenceWindows, date, '00:00', 24 * 60),
      resourceClosedMessageAr: absenceOverlapsBooking(r.absenceWindows, date, '00:00', 24 * 60)
        ? `«${r.nameAr}» غير متاح في الفترة دي لظرف طارئ — اختر وقتًا آخر`
        : null,
    };
  }

  /** Price for one booking unit. THE single source of truth for the
   *  booking charge: the resource's day rate (pricePerUnit) and, when
   *  set, its night rate (nightPricePerUnit from nightFromHour, default
   *  18:00) — applied to ANY resource type that carries a night rate,
   *  not only fields. Doctor/table/hall resources have no night rate,
   *  so they always charge pricePerUnit. The booking endpoint ignores
   *  any client-supplied price (CreateBookingDto has no price field;
   *  the validation whitelist strips one if sent). */
  private unitPriceFor(r: BookableResource, startTime: string): number {
    if (r.nightPricePerUnit != null) {
      const hour = Number(String(startTime).split(':')[0]);
      if (hour >= (r.nightFromHour ?? 18)) return Number(r.nightPricePerUnit);
    }
    return Number(r.pricePerUnit);
  }

  // ---------------- HALL PRICING (fix round 14, B4 — note 22) ----------------
  /** R35-HALLS (D-03): the activity OWNER sets his own prices (never
   *  the admin). The caller must own the vendor that owns the hall
   *  resource. The old admin early-return is REMOVED: the sole-owner
   *  rule does not extend to overwriting a vendor's own prices. The
   *  resource must be a hall. */
  private async assertHallOwner(user: AuthedUser, r: BookableResource) {
    if (r.type !== 'hall') throw new BadRequestException('تسعير القاعات لموارد القاعات بس');
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (!v || v.ownerId !== user.id) {
      throw new ForbiddenException('تحديد أسعار القاعة لصاحبها بس');
    }
    return v;
  }
  /** The activity OWNER sets his viewing hours / viewing requests
   *  (notes 23 + 25): the caller must own the vendor, or be admin. */
  private async assertVendorOwner(user: AuthedUser, vendorId: string) {
    if (user.role === 'admin') return;
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v || v.ownerId !== user.id) {
      throw new ForbiddenException('الإجراء ده لصاحب النشاط بس');
    }
  }
  private validateHallPricingDto(dto: HallPricingDto) {
    const nums = [
      dto.dayPrice, dto.nightPrice,
      dto.winterDayPrice, dto.winterNightPrice, dto.springDayPrice, dto.springNightPrice,
      dto.summerDayPrice, dto.summerNightPrice, dto.autumnDayPrice, dto.autumnNightPrice,
    ];
    for (const n of nums) {
      if (n != null && (!Number.isFinite(n) || n < 0)) {
        throw new BadRequestException('أسعار القاعة لازم تكون أرقام صفر أو أكتر');
      }
      if (n != null) assertMoneyCap(n, 'سعر القاعة'); // R4-D462
    }
    if (dto.dayPrice == null || dto.nightPrice == null) {
      throw new BadRequestException('سعر النهاري وسعر الليلي إجباريين');
    }
    // Thursday costs MORE than any other day, every week — the premium
    // must stay positive; the default (20%) applies when unset.
    if (dto.thursdayPremiumPercent != null &&
      (!Number.isFinite(dto.thursdayPremiumPercent) || dto.thursdayPremiumPercent <= 0 || dto.thursdayPremiumPercent > 200)) {
      throw new BadRequestException('نسبة زيادة الخميس لازم تكون أكبر من صفر وأقصاها 200٪');
    }
  }
  async getHallPricing(resourceId: string, requester?: AuthedUser) {
    const r = await this.getResource(resourceId, requester);
    if (r.type !== 'hall') throw new BadRequestException('تسعير القاعات لموارد القاعات بس');
    const p = await this.hallPricing.findOne({ where: { resourceId } });
    return presentHallPricing(r, p);
  }
  async setHallPricing(user: AuthedUser, resourceId: string, dto: HallPricingDto) {
    const r = await this.getResourceRaw(resourceId);
    const hallVendor = await this.assertHallOwner(user, r);
    // تجميد النشاط: أسعار القاعة تغيير سعر — ممنوع وقت التجميد.
    assertActivityNotFrozen(hallVendor);
    this.validateHallPricingDto(dto);
    const existing = await this.hallPricing.findOne({ where: { resourceId } });
    const row = existing ?? this.hallPricing.create({ resourceId });
    row.dayPrice = dto.dayPrice;
    row.nightPrice = dto.nightPrice;
    row.winterDayPrice = dto.winterDayPrice ?? null;
    row.winterNightPrice = dto.winterNightPrice ?? null;
    row.springDayPrice = dto.springDayPrice ?? null;
    row.springNightPrice = dto.springNightPrice ?? null;
    row.summerDayPrice = dto.summerDayPrice ?? null;
    row.summerNightPrice = dto.summerNightPrice ?? null;
    row.autumnDayPrice = dto.autumnDayPrice ?? null;
    row.autumnNightPrice = dto.autumnNightPrice ?? null;
    row.thursdayPremiumPercent = dto.thursdayPremiumPercent ?? 20;
    const saved = await this.hallPricing.save(row);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'hall-pricing.set', resourceType: 'hall_pricing',
      resourceId: saved.id, details: { resourceId, vendorId: r.vendorId },
    }));
    return presentHallPricing(r, saved);
  }
  /** Price quote: given a hall + date + day/night, the correct price
   *  (seasonal price when the owner set one, Thursday premium applied
   *  automatically). timeOfDay may be given directly, or derived from
   *  startTime ("HH:MM"). Without a matrix, the quote falls back to
   *  the resource's own day/night rates with the default 20% Thursday
   *  premium. */
  async hallPrice(resourceId: string, date: string, timeOfDay?: string, startTime?: string, requester?: AuthedUser) {
    if (!isRealDateStr(date)) {
      throw new BadRequestException('التاريخ غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD');
    }
    const r = await this.getResource(resourceId, requester);
    if (r.type !== 'hall') throw new BadRequestException('تسعير القاعات لموارد القاعات بس');
    let tod: 'day' | 'night';
    if (timeOfDay === 'day' || timeOfDay === 'night') tod = timeOfDay;
    else if (startTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) tod = timeOfDayFor(startTime, r.nightFromHour);
    else throw new BadRequestException('حدّد الفترة (نهاري/ليلي) أو وقت البدء بصيغة HH:MM');
    const p = await this.hallPricing.findOne({ where: { resourceId } });
    const season = seasonForDate(date);
    const thursday = isThursday(date);
    if (!p) {
      // No owner matrix yet: quote from the resource's own rates via
      // the SAME fallback matrix createBooking charges from (fix
      // round 15, R-24) — base day/night rate + default 20% Thursday
      // premium, so quote and booking can never disagree.
      const q = hallPriceFor(hallFallbackPricing(r), date, tod);
      return {
        resourceId, resourceName: r.nameAr, vendorId: r.vendorId, date,
        dayOfWeek: weekdayOf(date), dayNameAr: WEEKDAY_AR[weekdayOf(date)],
        season, seasonAr: SEASON_AR[season], timeOfDay: tod, isThursday: thursday,
        basePrice: q.basePrice, thursdayPremiumPercent: q.thursdayPremiumPercent,
        price: q.price,
        depositAmount: Number(r.depositAmount), customized: false, currency: 'EGP',
      };
    }
    const q = hallPriceFor(p, date, tod);
    return {
      resourceId, resourceName: r.nameAr, vendorId: r.vendorId, date,
      dayOfWeek: weekdayOf(date), dayNameAr: WEEKDAY_AR[weekdayOf(date)],
      season: q.season, seasonAr: SEASON_AR[q.season], timeOfDay: tod, isThursday: q.isThursday,
      basePrice: q.basePrice, thursdayPremiumPercent: q.thursdayPremiumPercent,
      price: q.price, depositAmount: Number(r.depositAmount), customized: true, currency: 'EGP',
    };
  }

  // ---------------- VIEWING HOURS (fix round 14, B4 — note 23) ----------------
  async getViewingHours(vendorId: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const h = await this.viewingHours.findOne({ where: { vendorId } });
    return h ?? { vendorId, vendorName: v.nameAr, fromTime: null, toTime: null, slotMinutes: 60, days: [0, 1, 2, 3, 4, 5, 6], notes: null, set: false };
  }
  async setViewingHours(user: AuthedUser, vendorId: string, dto: ViewingHoursDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    await this.assertVendorOwner(user, vendorId);
    // تجميد النشاط: مواعيد معاينة كتابة جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, user.role === 'admin');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dto.fromTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(dto.toTime)) {
      throw new BadRequestException('وقت البدء ووقت النهاية إجباريين بصيغة HH:MM');
    }
    if (dto.fromTime >= dto.toTime) throw new BadRequestException('وقت البدء لازم يكون قبل وقت النهاية');
    const slot = dto.slotMinutes ?? 60;
    if (!Number.isInteger(slot) || slot < 15 || slot > 240) {
      throw new BadRequestException('مدة الموعد لازم تكون عددًا صحيحًا بين 15 و240 دقيقة');
    }
    const days = dto.days ?? [0, 1, 2, 3, 4, 5, 6];
    if (!Array.isArray(days) || !days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
      throw new BadRequestException('الأيام لازم تكون أرقام أيام الأسبوع من 0 (الأحد) لـ6 (السبت)');
    }
    const existing = await this.viewingHours.findOne({ where: { vendorId } });
    const row = existing ?? this.viewingHours.create({ vendorId });
    row.fromTime = dto.fromTime;
    row.toTime = dto.toTime;
    row.slotMinutes = slot;
    row.days = [...new Set(days)].sort();
    row.notes = dto.notes ?? undefined;
    return this.viewingHours.save(row);
  }

  /** Final-audit W5 (§10 item 5) — CLEAR (unset) a vendor's viewing
   *  hours. There was no unset path: test hours left on a vendor could
   *  only be overwritten, never removed. Deleting the row returns the
   *  vendor to «no hours», which means NO viewing at all (D-20), and
   *  GET answers set:false afterwards. Same guards as set: the vendor
   *  owner or the platform owner. Clearing an already-unset vendor is
   *  a no-op success (idempotent). */
  async clearViewingHours(user: AuthedUser, vendorId: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    await this.assertVendorOwner(user, vendorId);
    // تجميد النشاط: مواعيد معاينة كتابة جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, user.role === 'admin');
    await this.viewingHours.delete({ vendorId });
    return { vendorId, vendorName: v.nameAr, fromTime: null, toTime: null, slotMinutes: 60, days: [0, 1, 2, 3, 4, 5, 6], notes: null, set: false };
  }

  /** Fix round 15 follow-up (BD-V1) — public booked viewing slots:
   *  the startTimes other customers already booked for this vendor
   *  on this Cairo date, so the frontend can mark them «محجوزة».
   *  A slot is booked iff a viewing request exists for the same
   *  vendor + date + startTime with status pending or confirmed;
   *  cancelled / rejected rows free the slot (the same rule the
   *  409 guard in createViewingRequest enforces). Unknown vendor —
   *  or a non-UUID id such as a legacy `b-…` key — is a 404, never
   *  a 500 (same family as the R-38 viewing 500). */
  async getViewingBooked(vendorId: string, date?: string) {
    if (!UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (!isRealDateStr(date)) {
      throw new BadRequestException('التاريخ غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD');
    }
    const rows = await this.viewingRequests.find({
      where: [
        { vendorId, date, status: 'pending' },
        { vendorId, date, status: 'confirmed' },
      ],
      order: { startTime: 'ASC' },
    });
    return {
      vendorId, vendorName: v.nameAr, date,
      bookedStartTimes: rows.map((r) => r.startTime),
    };
  }

  // ---------------- VIEWING REQUESTS (fix round 14, B4 — notes 25 + 26) ----------------
  private presentViewingRequest(vr: ViewingRequest, vendorName?: string | null, resourceName?: string | null) {
    return {
      ...vr,
      kind: 'viewing',
      number: vr.requestNumber,
      vendorName: vendorName ?? null,
      resourceName: resourceName ?? null,
    };
  }
  private async enrichViewingRequests(list: ViewingRequest[]) {
    if (!list.length) return [];
    const vIds = [...new Set(list.map((v) => v.vendorId))];
    const vs = await this.vendors.find({ where: vIds.map((id) => ({ id })) });
    const vById = new Map(vs.map((v) => [v.id, v.nameAr]));
    const rIds = [...new Set(list.map((v) => v.resourceId).filter((x): x is string => !!x))];
    const rs = rIds.length ? await this.resources.find({ where: rIds.map((id) => ({ id })) }) : [];
    const rById = new Map(rs.map((r) => [r.id, r.nameAr]));
    return list.map((vr) => this.presentViewingRequest(
      vr, vById.get(vr.vendorId) ?? null,
      vr.resourceId ? (rById.get(vr.resourceId) ?? null) : null,
    ));
  }
  /** A viewing request at a time slot — a second customer CANNOT take
   *  the same slot (note 25). R35-HALLS: the guard is now an OVERLAP
   *  check on [startTime, endTime) (D-06: the old exact-startTime
   *  check let an off-grid 17:30 request through against a 17:00–
   *  18:00 booking), plus SLOT-GRID alignment when viewing hours are
   *  set (start must be fromTime + k × slotMinutes). Viewing hours
   *  UNSET means NO viewing at all (D-20 — the old code allowed any
   *  slot when no hours row existed). Range checks compare minutes-
   *  since-midnight numerically (D-10: the wrapped "00:30" endTime
   *  string used to pass "22:00"). The vendor-status check matches
   *  createBooking (D-11: suspended/pending vendors take no viewing
   *  requests). D-42: purpose='meeting' reuses these slot mechanics
   *  for the hall-owner meeting appointment — same overlap guard, but
   *  no viewing-hours window (the owner agrees the time directly).
   *  The DB partial unique index on (vendorId, date, startTime) for
   *  pending/confirmed rows stays the backstop (23505 -> 409). */
  async createViewingRequest(user: AuthedUser, dto: CreateViewingRequestDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(dto.vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: dto.vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // R35-HALLS (D-11): same vendor-status gate as createBooking —
    // a suspended or not-yet-approved vendor takes no viewing
    // requests (and no meeting appointments) either.
    if (v.status === 'suspended') throw new BadRequestException('النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي');
    // تجميد النشاط (أحمد 2026-12-11): لا استقبال طلبات/حجوزات جديدة.
    if (isActivityFrozen(v)) throw new BadRequestException(ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR);
    if (v.status !== 'approved') throw new BadRequestException('النشاط لسه مش معتمد');
    let resource: BookableResource | null = null;
    if (dto.resourceId) {
      // R55: a non-UUID resourceId must 400 like an unknown resource UUID here, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.resourceId)) throw new BadRequestException('المورد غير موجود عند النشاط ده');
      resource = await this.resources.findOne({ where: { id: dto.resourceId } });
      if (!resource || resource.vendorId !== v.id) {
        throw new BadRequestException('المورد غير موجود عند النشاط ده');
      }
    }
    if (!isRealDateStr(dto.date)) {
      throw new BadRequestException('تاريخ الحجز لازم يكون تاريخًا حقيقيًا بصيغة YYYY-MM-DD');
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dto.startTime)) {
      throw new BadRequestException('وقت البدء إجباري بصيغة HH:MM');
    }
    // R3-D401: المعاينة/المقابلة مسار حجز — الماضي مرفوض عربيًا.
    const vwPastErr = bookingPastError(dto.date, dto.startTime, cairoTodayStr(), cairoNowMinutes());
    if (vwPastErr) throw new BadRequestException(vwPastErr);
    const purpose = dto.purpose ?? 'viewing';
    const hours = await this.viewingHours.findOne({ where: { vendorId: v.id } });
    const slotMinutes = hours?.slotMinutes ?? 60;
    const endTime = addMinutes(dto.startTime, slotMinutes);
    // R35-HALLS (D-10): unwrapped end for every range comparison —
    // addMinutes wraps past midnight ("23:30"+60 -> "00:30"), so the
    // stored endTime string must never be compared as a string.
    const startMin = toMinutes(dto.startTime);
    const endMin = startMin + slotMinutes;
    // إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
    // طلب المعاينة برضه مسار حجز: لازم يبقى برّه أي إجازة وجوه دوام
    // التاجر (تاجر مظبطش دوام/إجازات خالص بيعدّي زي قبل كده).
    const _vwSlotOk = vendorSlotAvailable(v, dto.date, dto.startTime, endTime);
    if (!_vwSlotOk.ok) throw new BadRequestException(_vwSlotOk.reasonAr ?? 'الموعد خارج مواعيد عمل المحل');
    if (purpose === 'viewing') {
      // R35-HALLS (D-20): no viewing hours set = NO viewing. The
      // frontend already shows "no hours = no slots"; the backend
      // used to accept any slot in that case.
      if (!hours) {
        throw new BadRequestException('مواعيد المعاينة مش متحددة للنشاط ده — مفيش مواعيد معاينة متاحة');
      }
      if (!hours.days.includes(weekdayOf(dto.date))) {
        throw new BadRequestException(`مفيش معاينة يوم ${WEEKDAY_AR[weekdayOf(dto.date)]} — أيام المعاينة: ${hours.days.map((d) => WEEKDAY_AR[d]).join('، ')}`);
      }
      if (startMin < toMinutes(hours.fromTime) || endMin > toMinutes(hours.toTime)) {
        throw new BadRequestException(`مواعيد المعاينة من ${hours.fromTime} لـ${hours.toTime}`);
      }
      // R35-HALLS (D-06): grid alignment — a viewing starts on the
      // vendor's slot grid (fromTime + k x slotMinutes), so two
      // requests can never half-overlap by construction.
      if ((startMin - toMinutes(hours.fromTime)) % slotMinutes !== 0) {
        throw new BadRequestException(`مواعيد المعاينة بتبدأ كل ${slotMinutes} دقيقة من ${hours.fromTime}`);
      }
    }
    try {
      const created = await this.ds.transaction(async (tx) => {
        // R35-HALLS (D-06): overlap guard on [start, end) against
        // every pending/confirmed request for this vendor + date
        // (viewings AND meetings share the owner's time). Each stored
        // row's length comes from its own start/end (wrap-aware), so
        // a row written under an older slot length still guards.
        const existing = await tx.find(ViewingRequest, {
          where: [
            { vendorId: v.id, date: dto.date, status: 'pending' },
            { vendorId: v.id, date: dto.date, status: 'confirmed' },
          ],
        });
        for (const row of existing) {
          const rowStart = toMinutes(row.startTime);
          let rowLen = (toMinutes(row.endTime) - rowStart + 1440) % 1440;
          if (rowLen === 0) rowLen = slotMinutes;
          if (intervalsOverlap(startMin, endMin, rowStart, rowStart + rowLen)) {
            throw new ConflictException('موعد المعاينة ده محجوز أصلًا — اختر موعد تاني');
          }
        }
        const vr = tx.create(ViewingRequest, {
          requestNumber: orderNumber('VW'),
          userId: user.id, vendorId: v.id, resourceId: resource?.id ?? null,
          date: dto.date, startTime: dto.startTime, endTime,
          status: 'pending', notes: dto.notes ?? undefined,
          purpose,
        });
        await tx.save(vr);
        return vr;
      });
      const _r15vcnP = await this.customerPersonOf(user.id);
      const _r15vcn = _r15vcnP.name;
      const _r35vBody = purpose === 'meeting'
        ? `طلب موعد مقابلة جديد من «${titledCustomerNameStandalone(_r15vcnP.gender, _r15vcn)}» لـ«${v.nameAr}» — ${dto.date} الساعة ${dto.startTime}`
        : `طلب معاينة جديد من «${titledCustomerNameStandalone(_r15vcnP.gender, _r15vcn)}» لـ«${v.nameAr}» — ${dto.date} الساعة ${dto.startTime}`;
      const _r35vTitle = purpose === 'meeting' ? 'طلب موعد مقابلة جديد' : 'طلب معاينة جديد';
      await this.notify(v.ownerId, 'viewing', _r35vTitle, _r35vBody,
        { viewingRequestId: created.id, actionKind: 'viewing_review', customerId: user.id, customerName: _r15vcn, customerTitle: titledCustomerName(_r15vcnP.gender, _r15vcn) || null, merchantName: v.nameAr, vendorId: v.id });
      // R4-D412: موظف viewing.view يعرف طلب معاينة نشاطه.
      await this.notifyVendorTeamWithPerm(v, 'viewing.view', 'viewing', _r35vTitle, _r35vBody,
        { viewingRequestId: created.id, actionKind: 'viewing_review', customerId: user.id, realActorId: user.id }, user.id);
      // R35 (S11-D-08) — the owner heard nothing: only the vendor owner
      // was notified. The platform owner is notified too (same action).
      await this.notifyAdmins('viewing', _r35vTitle,
        `${_r35vBody} — النشاط: «${v.nameAr}»`,
        { viewingRequestId: created.id, actionKind: 'viewing_review', customerId: user.id, customerName: _r15vcn, customerTitle: titledCustomerName(_r15vcnP.gender, _r15vcn) || null, merchantName: v.nameAr, vendorId: v.id }, [v.ownerId]);
      return this.presentViewingRequest(created, v.nameAr, resource?.nameAr ?? null);
    } catch (e) {
      if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
        throw new ConflictException('موعد المعاينة ده محجوز أصلًا — اختر موعد تاني');
      }
      throw e;
    }
  }
  async listMyViewingRequests(user: AuthedUser) {
    const list = await this.viewingRequests.find({ where: { userId: user.id }, order: { createdAt: 'DESC' } });
    return this.enrichViewingRequests(list);
  }
  async listVendorViewingRequests(user: AuthedUser, vendorId: string) {
    // Fix round 15 (R-38): a legacy/non-UUID vendor id (the export
    // still calls /viewing-requests/vendor/b-food1 on every signed-in
    // session) must 404, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Phase4 perm/reports: viewing.view is grantable to vendor team
    // members and scoped merchant employees and the frontend loads
    // this list for both panels, but the service locked it to the
    // activity owner — the granted permission was unusable. Same
    // actor rule as orders/bookings reads (employeeMayReadVendor:
    // team row or explicit custom-role code, scope-confined).
    if (v.ownerId !== user.id && user.role !== 'admin'
      && !(await this.employeeMayReadVendor(user, vendorId, 'viewing.view'))) {
      throw new ForbiddenException('الإجراء ده لصاحب النشاط بس');
    }
    const list = await this.viewingRequests.find({ where: { vendorId }, order: { createdAt: 'DESC' } });
    const users = list.length
      ? await this.users.find({ where: [...new Set(list.map((x) => x.userId))].map((id) => ({ id })) })
      : [];
    const uById = new Map(users.map((u) => [u.id, u.fullName]));
    const enriched = await this.enrichViewingRequests(list);
    return enriched.map((vr) => ({ ...vr, customerName: uById.get(vr.userId) ?? null }));
  }
  async getViewingRequest(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب المعاينة غير موجود');
    const vr = await this.viewingRequests.findOne({ where: { id } });
    if (!vr) throw new NotFoundException('طلب المعاينة غير موجود');
    const isOwner = vr.userId === user.id;
    const isVendor = user.role === 'admin' || await this.vendors.findOne({ where: { id: vr.vendorId, ownerId: user.id } }).then(Boolean)
      || await this.employeeMayReadVendor(user, vr.vendorId, 'viewing.view');
    if (!isOwner && !isVendor) throw new ForbiddenException('طلب المعاينة ده مش بتاعك');
    const [enriched] = await this.enrichViewingRequests([vr]);
    return enriched;
  }
  /** Owner/admin: pending -> confirmed/rejected/cancelled,
   *  confirmed -> cancelled. The requesting customer may cancel his
   *  own request (pending/confirmed -> cancelled) — nothing else.
   *  Cancelled/rejected rows free the slot (the unique index only
   *  covers pending/confirmed). */
  async setViewingRequestStatus(user: AuthedUser, id: string, status: ViewingStatus) {
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب المعاينة غير موجود');
    const vr = await this.viewingRequests.findOne({ where: { id } });
    if (!vr) throw new NotFoundException('طلب المعاينة غير موجود');
    const vrVendor = await this.vendors.findOne({ where: { id: vr.vendorId } });
    // Phase4 perm/reports: a viewing.view team member / scoped
    // employee decides his activity's viewing requests (the route
    // permission), confined to that vendor by employeeMayActOnVendor.
    // Owner/admin already qualify — only consult team/scope grants
    // for other actors (avoids needless permission DB reads).
    const empAct = vrVendor && user.role !== 'admin' && vrVendor.ownerId !== user.id
      ? await this.employeeMayActOnVendor(user, vr.vendorId, 'viewing.view') : false;
    const isVendor = user.role === 'admin' || vrVendor?.ownerId === user.id || empAct;
    // تجميد النشاط: قرار صاحب النشاط على طلب معاينة كتابة نشاط؛
    // إلغاء العميل لطلبه والمالك يفضلوا شغالين. موظف جانب النشاط
    // (فريق/مقيّد بنطاقه) زي صاحبه وقت التجميد؛ موظف المنصة
    // الشامل مستثنى.
    if (user.role !== 'admin' && vrVendor && (vrVendor.ownerId === user.id
      || await this.teamMemberHasPerm(user.id, vr.vendorId, 'viewing.view')
      || (await effectivePermissions(this.ds, user)).scopeVendorId === vr.vendorId)) {
      assertActivityNotFrozen(vrVendor);
    }
    if (isVendor) {
      const ok: Record<string, ViewingStatus[]> = {
        pending: ['confirmed', 'rejected', 'cancelled'],
        confirmed: ['cancelled'],
        cancelled: [], rejected: [],
      };
      if (!ok[vr.status].includes(status)) {
        throw new BadRequestException(`ماينفعش تنقل طلب معاينة حالته «${vr.status}» لحالة «${status}»`);
      }
    } else if (vr.userId === user.id && status === 'cancelled' && (vr.status === 'pending' || vr.status === 'confirmed')) {
      // customer cancelling his own request — allowed
    } else {
      throw new ForbiddenException('تغيير حالة طلب المعاينة لصاحب النشاط بس (والعميل يقدر يلغي طلبه)');
    }
    // Workflows rerun (2026-12-14): plain save(vr) let concurrent
    // confirm-vs-cancel both pass the transition map on the stale
    // status — last writer won and both sides got contradictory
    // notifications. Conditional claim: one winner, Arabic 409
    // for the loser, no notifications from the loser.
    const vrStatusBefore = vr.status;
    const vrClaim = await this.viewingRequests.update(
      { id: vr.id, status: vrStatusBefore }, { status });
    if (!vrClaim.affected) {
      const fresh = await this.viewingRequests.findOne({ where: { id: vr.id } });
      throw new ConflictException(
        `تغيّرت حالة طلب المعاينة — حالته دلوقتي «${fresh?.status ?? vrStatusBefore}»، حدّث الصفحة وحاول مرة أخرى`);
    }
    vr.status = status;
    const saved = vr;
    if (status === 'confirmed' || status === 'rejected' || status === 'cancelled') {
      const v = await this.vendors.findOne({ where: { id: vr.vendorId } });
      const _vwTitle = status === 'confirmed' ? 'تم تأكيد طلب المعاينة' : status === 'rejected' ? 'تم الاعتذار عن طلب المعاينة' : 'تم إلغاء طلب المعاينة';
      const _vwBody = `طلب المعاينة لـ«${v?.nameAr ?? ''}» — ${vr.date} الساعة ${vr.startTime} — أصبح: ${status === 'confirmed' ? 'مؤكد' : status === 'rejected' ? 'مرفوض' : 'ملغى'}`;
      if (vr.userId !== user.id) {
        await this.notify(vr.userId, 'viewing', _vwTitle, _vwBody,
          { viewingRequestId: vr.id, merchantName: v?.nameAr ?? null, vendorId: vr.vendorId });
      }
      // R4-D412: الصاحب لو الفاعل عميل/أدمن، وموظف viewing.view دايمًا (بلا الفاعل).
      if (v) {
        await this.notifyOwnerAndTeam(v, 'viewing.view', 'viewing', _vwTitle, _vwBody,
          { viewingRequestId: vr.id, customerId: vr.userId }, user.id);
      }
    }
    const [enriched] = await this.enrichViewingRequests([saved]);
    return enriched;
  }

  /** R46 (owner-options) — reschedule a viewing request's date/time
   *  (B §7 MEDIUM: status control existed, but no route could change
   *  the date/time). Admin (platform owner) or the vendor who owns the
   *  activity; the requesting customer may NOT move it himself — he
   *  cancels and re-requests. Only pending/confirmed rows move
   *  (cancelled/rejected are terminal). A new date/time re-runs the
   *  SAME slot rules as creation: date/startTime formats, the viewing
   *  window + day + slot-grid alignment for purpose 'viewing'
   *  ('meeting' skips the window, as in creation), and the overlap
   *  guard against every other pending/confirmed request for the
   *  vendor on the new date (the row itself excluded). endTime is
   *  recomputed from the vendor's slot length. The requester and the
   *  activity owner are both notified of the new slot. */
  async rescheduleViewingRequest(user: AuthedUser, id: string, dto: RescheduleViewingRequestDto) {
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب المعاينة غير موجود');
    const vr = await this.viewingRequests.findOne({ where: { id } });
    if (!vr) throw new NotFoundException('طلب المعاينة غير موجود');
    const vrVendor = await this.vendors.findOne({ where: { id: vr.vendorId } });
    const isVendor = user.role === 'admin' || vrVendor?.ownerId === user.id
      || (vrVendor ? await this.employeeMayActOnVendor(user, vr.vendorId, 'viewing.view') : false);
    if (!isVendor) throw new ForbiddenException('إعادة جدولة طلب المعاينة لمالك المنصة أو صاحب النشاط بس');
    // تجميد النشاط: إعادة جدولة معاينة كتابة جانب تاجر وقت التجميد
    // (المالك وموظف المنصة الشامل مستثنيان؛ فريق النشاط والمقيّد
    // بنطاقه زي صاحب النشاط).
    if (vrVendor && user.role !== 'admin' && (vrVendor.ownerId === user.id
      || await this.teamMemberHasPerm(user.id, vr.vendorId, 'viewing.view')
      || (await effectivePermissions(this.ds, user)).scopeVendorId === vr.vendorId)) {
      assertActivityNotFrozen(vrVendor);
    }
    if (vr.status !== 'pending' && vr.status !== 'confirmed') {
      throw new BadRequestException(`ماينفعش تعيد جدولة طلب معاينة حالته «${vr.status}»`);
    }
    if (dto.date === undefined && dto.startTime === undefined && dto.notes === undefined) {
      throw new BadRequestException('مفيش حاجة تتغيّر — ابعت تاريخ أو وقت بدء أو ملاحظات جديدة');
    }
    const newDate = dto.date ?? vr.date;
    const newStart = dto.startTime ?? vr.startTime;
    if (dto.date !== undefined && !isRealDateStr(dto.date)) {
      throw new BadRequestException('تاريخ الحجز لازم يكون تاريخًا حقيقيًا بصيغة YYYY-MM-DD');
    }
    // R3-D401: نقل المعاينة للماضي مرفوض عربيًا كإنشائها.
    if (dto.date !== undefined || dto.startTime !== undefined) {
      const vrPastErr = bookingPastError(newDate, newStart, cairoTodayStr(), cairoNowMinutes());
      if (vrPastErr) throw new BadRequestException(vrPastErr);
    }
    if (dto.startTime !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(dto.startTime)) {
      throw new BadRequestException('وقت البدء إجباري بصيغة HH:MM');
    }
    const dateChanged = newDate !== vr.date;
    const timeChanged = newStart !== vr.startTime;
    let newEnd = vr.endTime;
    if (dateChanged || timeChanged) {
      const v = await this.vendors.findOne({ where: { id: vr.vendorId } });
      if (!v) throw new NotFoundException('النشاط غير موجود');
      const hours = await this.viewingHours.findOne({ where: { vendorId: v.id } });
      const slotMinutes = hours?.slotMinutes ?? 60;
      newEnd = addMinutes(newStart, slotMinutes);
      const startMin = toMinutes(newStart);
      const endMin = startMin + slotMinutes;
      if (vr.purpose !== 'meeting') {
        if (!hours) {
          throw new BadRequestException('مواعيد المعاينة مش متحددة للنشاط ده — مفيش مواعيد معاينة متاحة');
        }
        if (!hours.days.includes(weekdayOf(newDate))) {
          throw new BadRequestException(`مفيش معاينة يوم ${WEEKDAY_AR[weekdayOf(newDate)]} — أيام المعاينة: ${hours.days.map((d) => WEEKDAY_AR[d]).join('، ')}`);
        }
        if (startMin < toMinutes(hours.fromTime) || endMin > toMinutes(hours.toTime)) {
          throw new BadRequestException(`مواعيد المعاينة من ${hours.fromTime} لـ${hours.toTime}`);
        }
        if ((startMin - toMinutes(hours.fromTime)) % slotMinutes !== 0) {
          throw new BadRequestException(`مواعيد المعاينة بتبدأ كل ${slotMinutes} دقيقة من ${hours.fromTime}`);
        }
      }
      // إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
      // المعاينة المنقولة لازم تبقى برّه أي إجازة وجوه دوام التاجر.
      const _vrSlotOk = vendorSlotAvailable(v, newDate, newStart, newEnd);
      if (!_vrSlotOk.ok) throw new BadRequestException(_vrSlotOk.reasonAr ?? 'الموعد خارج مواعيد عمل المحل');
      try {
        await this.ds.transaction(async (tx) => {
          const existing = await tx.find(ViewingRequest, {
            where: [
              { vendorId: v.id, date: newDate, status: 'pending' },
              { vendorId: v.id, date: newDate, status: 'confirmed' },
            ],
          });
          for (const row of existing) {
            if (row.id === vr.id) continue;
            const rowStart = toMinutes(row.startTime);
            let rowLen = (toMinutes(row.endTime) - rowStart + 1440) % 1440;
            if (rowLen === 0) rowLen = slotMinutes;
            if (intervalsOverlap(startMin, endMin, rowStart, rowStart + rowLen)) {
              throw new ConflictException('موعد المعاينة ده محجوز أصلًا — اختر موعد تاني');
            }
          }
        });
      } catch (e) {
        if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
          throw new ConflictException('موعد المعاينة ده محجوز أصلًا — اختر موعد تاني');
        }
        throw e;
      }
    }
    vr.date = newDate;
    vr.startTime = newStart;
    vr.endTime = newEnd;
    if (dto.notes !== undefined) vr.notes = dto.notes;
    const saved = await this.viewingRequests.save(vr);
    const v = await this.vendors.findOne({ where: { id: vr.vendorId } });
    await this.notify(vr.userId, 'viewing', 'تم تغيير موعد المعاينة',
      `تغيّر موعد معاينتك لـ«${v?.nameAr ?? ''}» إلى ${newDate} الساعة ${newStart}.`,
      { viewingRequestId: vr.id, merchantName: v?.nameAr ?? null, vendorId: vr.vendorId });
    if (v && v.ownerId !== user.id) {
      await this.notify(v.ownerId, 'viewing', 'تم تغيير موعد معاينة',
        `تغيّر موعد معاينة لـ«${v.nameAr}» إلى ${newDate} الساعة ${newStart}.`,
        { viewingRequestId: vr.id, merchantName: v.nameAr, vendorId: vr.vendorId });
    }
    if (v) {
      await this.notifyVendorTeamWithPerm(v, 'viewing.view', 'viewing', 'تم تغيير موعد معاينة',
        `تغيّر موعد معاينة لـ«${v.nameAr}» إلى ${newDate} الساعة ${newStart}.`,
        { viewingRequestId: vr.id, customerId: vr.userId, realActorId: user.id }, user.id);
    }
    const [enriched] = await this.enrichViewingRequests([saved]);
    return enriched;
  }

  /** R45 (owner-options F4) — the OWNER's list of EVERY viewing
   *  request on the platform (the owner never saw them: the dashboard
   *  showed hall requests only, and no admin list existed). Admin-only;
   *  enriched like the vendor list, plus customer + vendor names. */
  async listAllViewingRequests(user: AuthedUser) {
    // Owner, or a platform employee Ahmed explicitly granted
    // viewing.view/viewing.manage in an UNSCOPED custom role
    // (delegation must work — the route code alone is also in the
    // customer base, so staffMayReadAll's custom-role provenance
    // is the check; a scoped holder reads his vendor's list via
    // /viewing-requests/vendor/:vendorId, never the platform list).
    const me = await this.users.findOne({ where: { id: user.id } });
    if (!me || me.role !== 'admin') {
      const eff = await effectivePermissions(this.ds, user);
      if (!staffMayReadAll(eff, 'viewing.view')
        && !staffMayReadAll(eff, 'viewing.manage')) {
        throw new ForbiddenException('عرض كل طلبات المعاينة لمالك المنصة أو موظف ممنوح صلاحية المعاينات بس');
      }
    }
    const list = await this.viewingRequests.find({ order: { createdAt: 'DESC' } });
    const users = list.length
      ? await this.users.find({ where: [...new Set(list.map((x) => x.userId))].map((id) => ({ id })) })
      : [];
    const uById = new Map(users.map((u) => [u.id, u.fullName]));
    const enriched = await this.enrichViewingRequests(list);
    return enriched.map((vr) => ({ ...vr, customerName: uById.get(vr.userId) ?? null }));
  }
  /** R45 (owner-options F4) — hard-delete a viewing request.
   *  R64 (D4): للمالك وحده الآن (DB role أول سطر) — لم يعد صاحب
   *  النشاط يحذف طلبات المعاينة (D13 يستثني المنتج/المورد/الوظيفة
   *  فقط). Deleting frees the slot (the unique index covers
   *  pending/confirmed rows only); the requester is notified. */
  async deleteViewingRequest(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب المعاينة غير موجود');
    const vr = await this.viewingRequests.findOne({ where: { id } });
    // Route code == service code (viewing.delete): owner, platform
    // delegate, scoped holder on his vendor, or a team member the
    // activity owner explicitly granted viewing.delete for THIS
    // activity (own-activity delegation, sensitive/explicit only).
    // A missing row asserts against no vendor, so only owner/
    // platform delegate reach the 404 — no existence leak.
    await assertOwnerOrGrantedForVendor(this.ds, user, vr?.vendorId ?? null, ['viewing.delete']);
    if (!vr) throw new NotFoundException('طلب المعاينة غير موجود');
    await this.viewingRequests.remove(vr);
    await this.notify(vr.userId, 'viewing', 'تم حذف طلب المعاينة',
      `حذف مالك المنصة طلب معاينتك بتاريخ ${vr.date} الساعة ${vr.startTime}.`,
      { viewingRequestId: vr.id, vendorId: vr.vendorId });
    {
      const _dv = await this.vendors.findOne({ where: { id: vr.vendorId } });
      if (_dv) {
        await this.notifyOwnerAndTeam(_dv, 'viewing.view', 'viewing', 'تم حذف طلب معاينة',
          `اتحذف طلب معاينة بتاريخ ${vr.date} الساعة ${vr.startTime} في نشاط «${_dv.nameAr}»`,
          { viewingRequestId: vr.id, customerId: vr.userId }, user.id);
      }
    }
    // R64 (D5) — صف تدقيق بعد الحذف (الأسماء فقط).
    const actor = await this.users.findOne({ where: { id: user.id } });
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: actor?.fullName ?? null,
      action: 'viewing_request.deleted', resourceType: 'viewing_request', resourceId: id,
      resourceName: null, details: { vendorId: vr.vendorId, date: vr.date, startTime: vr.startTime },
    }));
    return { deleted: true };
  }
  /** R45 (owner-options F4) — hard-delete a resource (doctor profile,
   *  field, table, hall, lesson). No DELETE route existed (GET/POST/
   *  PATCH only). Admin, or the vendor who owns the activity. A
   *  resource with a live (non-cancelled) booking is refused with 409
   *  — cancel the bookings first, never orphan them. */

  /** Clinic sequence (Ahmed 2026-12-16): emergency absence for ONE
   *  doctor/resource. Sequence: declare window -> new bookings into it
   *  are blocked server-side -> affected live bookings are returned
   *  with sequential proposed slots around existing patients ->
   *  authorized human confirms via reschedule-batch -> customers,
   *  activity owner and scoped team are notified. Nothing is moved
   *  silently here. Clear with {clearWindowId}. */
  async setResourceEmergencyAbsence(
    user: AuthedUser, id: string,
    body: { startsAt?: unknown; endsAt?: unknown; reason?: unknown; clearWindowId?: unknown },
  ) {
    if (!UUID_RE.test(id)) throw new NotFoundException('المورد غير موجود');
    const r0 = await this.resources.findOne({ where: { id } });
    if (!r0) throw new NotFoundException('المورد غير موجود');
    const v = await this.vendors.findOne({ where: { id: r0.vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const isOwner = v.ownerId === user.id || user.role === 'admin';
    if (!isOwner
      && !(await this.teamMemberHasPermForResource(user.id, v.id, 'bookings.reschedule', r0.id))
      && !(await this.teamMemberHasPermForResource(user.id, v.id, 'resources.create', r0.id))) {
      throw new ForbiddenException('غياب المورد الطارئ لصاحب النشاط أو موظف مخوّل ضمن نطاقه بس');
    }
    assertActivityNotFrozen(v, user.role === 'admin');
    const clearId = typeof body?.clearWindowId === 'string' ? body.clearWindowId : null;
    let window: ReturnType<typeof validateAbsenceWindow> | null = null;
    if (!clearId) {
      try {
        window = validateAbsenceWindow(body ?? {}, user.id, randomBytes(16).toString('hex'));
      } catch (e) { throw new BadRequestException((e as Error).message); }
    }
    const saved = await this.ds.transaction(async (tx) => {
      const r = await tx.findOne(BookableResource, {
        where: { id }, lock: { mode: 'pessimistic_write' },
      });
      if (!r) throw new NotFoundException('المورد غير موجود');
      const windows = normalizeAbsenceWindows(r.absenceWindows);
      if (clearId) {
        if (!windows.some((w) => w.id === clearId)) {
          throw new NotFoundException('فترة الغياب دي مش موجودة');
        }
        r.absenceWindows = windows.filter((w) => w.id !== clearId);
      } else {
        r.absenceWindows = [...windows, window!]
          .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
      }
      return tx.save(r);
    });
    await this.audit.save(this.audit.create({
      actorId: user.id,
      action: clearId ? 'resource.emergency_absence_cleared' : 'resource.emergency_absence_set',
      resourceType: 'resource', resourceId: saved.id, resourceName: saved.nameAr,
      details: { vendorId: v.id, window: clearId ? { id: clearId } : window },
    }));
    if (clearId) {
      if (v.ownerId !== user.id) {
        await this.notify(v.ownerId, 'booking', 'انتهى غياب طارئ',
          `انتهت فترة الغياب الطارئ عن «${saved.nameAr}» في نشاط «${v.nameAr}».`,
          { vendorId: v.id, resourceId: saved.id, merchantName: v.nameAr, actionKind: 'resource_absence_cleared' });
      }
      await this.notifyVendorTeamWithPerm(v, ['bookings.view', 'bookings.reschedule'],
        'booking', 'انتهى غياب طارئ',
        `انتهت فترة الغياب الطارئ عن «${saved.nameAr}» في نشاط «${v.nameAr}».`,
        { vendorId: v.id, resourceId: saved.id, actionKind: 'resource_absence_cleared' }, user.id);
      return { resource: presentResource(saved), clearedWindowId: clearId, affected: [], proposedMoves: [] };
    }
    const slotMins = saved.workingHours?.slotMinutes ?? 60;
    const durationOf = (b: Booking) => saved.type === 'doctor'
      ? slotMins : Math.max(30, (b.hoursCount || 1) * 60);
    const live = await this.bookings.find({
      where: {
        resourceId: saved.id,
        status: In(['confirmed', 'awaiting_payment_confirmation']),
      },
      order: { date: 'ASC', startTime: 'ASC' },
    });
    const affectedRows = live.filter((b) =>
      absenceOverlapsBooking([window!], b.date, b.startTime, durationOf(b)));
    const affectedIds = new Set(affectedRows.map((b) => b.id));
    const wh = workingHoursWindow(saved);
    const ds = saved.type === 'doctor' ? doctorSettingsOf(saved) : null;
    const proposedMoves = proposeSequentialMoves({
      affected: affectedRows.map((b) => ({
        id: b.id, date: b.date, startTime: b.startTime, durationMins: durationOf(b),
      })),
      existing: live.filter((b) => !affectedIds.has(b.id)).map((b) => ({
        id: b.id, date: b.date, startTime: b.startTime, durationMins: durationOf(b),
      })),
      absence: window!,
      workingFrom: wh?.from ?? v.workingHours?.from ?? '09:00',
      workingTo: wh?.to ?? v.workingHours?.to ?? '17:00',
      slotMinutes: slotMins,
      workingDays: ds?.workingDays ?? v.workingDays ?? null,
      daysOff: ds?.daysOff ?? [],
      disabledStartHours: ds?.disabledSlots ?? [],
      capacityPerSlot: resourceCapacity(saved).half,
    });
    const customers = new Map((affectedRows.length
      ? await this.users.find({ where: [...new Set(affectedRows.map((b) => b.userId))].map((uid) => ({ id: uid })) })
      : []).map((u) => [u.id, u]));
    const reasonText = window!.reason ? ` (${window!.reason})` : '';
    // Emergency recovery (Ahmed 2026-12-16): the patient chooses —
    // substitute doctor (hidden for a single-doctor clinic), earliest
    // slot, voluntary extra slot, priority waitlist, or cancel with a
    // full refund. Nothing moves without his choice, and another
    // patient's confirmed slot is never taken.
    const sameType = await this.resources.find({
      where: { vendorId: v.id, type: saved.type, isActive: true },
    });
    const proposedById = new Map(proposedMoves.filter(Boolean)
      .map((m) => [m!.bookingId, m!]));
    const recoveryByBooking = new Map<string, EmergencyRecoveryState>();
    for (const b of affectedRows) {
      const freeIds = new Set<string>();
      for (const cand of sameType) {
        if (cand.id === saved.id) continue;
        if (absenceOverlapsBooking(cand.absenceWindows, b.date, b.startTime, durationOf(b))) continue;
        const cds = cand.type === 'doctor' ? doctorSettingsOf(cand) : null;
        if (cds && (cds.daysOff.includes(b.date)
          || (cds.workingDays !== null && !cds.workingDays.includes(weekdayOf(b.date)))
          || cds.disabledSlots.includes(hourNum(b.startTime) ?? -1))) continue;
        const cwh = workingHoursWindow(cand);
        if (cwh && (minutesOf(b.startTime) < minutesOf(cwh.from)
          || minutesOf(b.startTime) + durationOf(b) > minutesOf(cwh.to))) continue;
        if (await this.recoverySlotFree(cand, b.date, b.startTime, durationOf(b), b.id)) {
          freeIds.add(cand.id);
        }
      }
      const pm = proposedById.get(b.id);
      const state = buildRecoveryState({
        windowId: window!.id, vendorId: v.id, resourceId: saved.id,
        resourceNameAr: saved.nameAr, originalDate: b.date,
        originalStartTime: b.startTime,
        substitutes: substituteOptions({
          sameTypeActive: sameType, originalResourceId: saved.id,
          freeIds, date: b.date, startTime: b.startTime,
        }),
        earliest: pm ? {
          resourceId: saved.id, resourceNameAr: saved.nameAr,
          date: pm.date, startTime: pm.startTime,
        } : null,
        extraSlots: (saved.emergencyExtraSlots ?? [])
          .filter((x) => !x.usedByBookingId
            && !bookingPastError(x.date, x.startTime, cairoTodayStr(), cairoNowMinutes())
            && !absenceOverlapsBooking([window!], x.date, x.startTime, durationOf(b)))
          .map((x) => ({
            resourceId: saved.id, resourceNameAr: saved.nameAr,
            date: x.date, startTime: x.startTime,
            durationMins: x.durationMins, insertBetween: x.insertBetween,
          })),
        refundAmount: bookingConfirmedPaidAmount(b),
      });
      recoveryByBooking.set(b.id, state);
      await this.bookings.update({ id: b.id },
        { emergencyRecovery: state });
      const optsAr = [
        state.substitutes.length
          ? `دكتور بديل في نفس المعاد (${state.substitutes.map((x) => x.resourceNameAr).join('، ')})` : '',
        state.extraSlots.length ? 'موعد إضافي فتحه الدكتور' : '',
        'أولوية أول موعد يتلغي',
        state.earliest ? `أقرب موعد فاضي ${state.earliest.date} الساعة ${state.earliest.startTime}` : '',
        state.refundAmount > 0
          ? `إلغاء واسترداد كامل ${state.refundAmount} جنيه` : 'إلغاء من غير ما تدفع حاجة',
      ].filter(Boolean).join('، أو ');
      await this.notify(b.userId, 'booking', 'ظرف طارئ — اختر اللي يناسبك',
        `حصل ظرف طارئ عند «${saved.nameAr}»${reasonText}، وموعد حجزك ${b.bookingNumber} بتاريخ ${b.date} الساعة ${b.startTime} مش هيتم في معاده. موعدك محفوظ ومش هيتنقل من غير موافقتك. اختر من حجوزاتك: ${optsAr}.`,
        { bookingId: b.id, vendorId: v.id, resourceId: saved.id, merchantName: v.nameAr, actionKind: 'resource_emergency_absence' });
    }
    if (v.ownerId !== user.id) {
      await this.notify(v.ownerId, 'booking', 'غياب طارئ ومواعيد متأثرة',
        `اتسجل غياب طارئ عن «${saved.nameAr}»${reasonText}، وفيه ${affectedRows.length} موعد متأثر محتاج إعادة جدولة في نشاط «${v.nameAr}».`,
        { vendorId: v.id, resourceId: saved.id, merchantName: v.nameAr, actionKind: 'resource_emergency_absence' });
    }
    if (saved.assignedUserId && saved.assignedUserId !== user.id
      && saved.assignedUserId !== v.ownerId) {
      await this.notify(saved.assignedUserId, 'booking', 'غياب طارئ ومواعيد متأثرة',
        `اتسجل غياب طارئ عن «${saved.nameAr}»${reasonText}، وفيه ${affectedRows.length} موعد متأثر محتاج إعادة جدولة.`,
        { vendorId: v.id, resourceId: saved.id, merchantName: v.nameAr, actionKind: 'resource_emergency_absence' });
    }
    await this.notifyVendorTeamWithPerm(v, ['bookings.view', 'bookings.reschedule'],
      'booking', 'غياب طارئ ومواعيد متأثرة',
      `اتسجل غياب طارئ عن «${saved.nameAr}»${reasonText}، وفيه ${affectedRows.length} موعد متأثر محتاج إعادة جدولة في نشاط «${v.nameAr}».`,
      { vendorId: v.id, resourceId: saved.id, actionKind: 'resource_emergency_absence' }, user.id);
    return {
      resource: presentResource(saved), window,
      affected: affectedRows.map((b) => ({
        id: b.id, bookingNumber: b.bookingNumber, date: b.date,
        startTime: b.startTime, endTime: b.endTime ?? null,
        customerId: b.userId,
        customerName: customers.get(b.userId)?.fullName ?? null,
        customerPhone: customers.get(b.userId)?.phone ?? null,
        status: b.status, paymentStatus: b.paymentStatus,
        totalPrice: Number(b.totalPrice), resourceId: saved.id, vendorId: v.id,
        emergencyRecovery: recoveryByBooking.get(b.id) ?? null,
      })),
      proposedMoves,
    };
  }


  /** Capacity-aware free check for a recovery slot (substitute /
   *  extra / waitlist offer). Another patient's confirmed slot is
   *  never free — capacity counts every live booking. */
  private async recoverySlotFree(
    r: BookableResource, date: string, startTime: string,
    durationMins: number, excludeBookingId?: string,
    tx?: EntityManager,
  ): Promise<boolean> {
    const repo = tx ? tx.getRepository(Booking) : this.bookings;
    const live = await repo.find({
      where: {
        resourceId: r.id, date,
        status: In(['confirmed', 'awaiting_payment_confirmation']),
      },
    });
    const cap = resourceCapacity(r);
    return capacityAllows(
      live.filter((x) => x.id !== excludeBookingId),
      minutesOf(startTime), minutesOf(startTime) + durationMins,
      cap.half, cap.hour);
  }

  /** Voluntary extra slot (Ahmed 2026-12-16): the doctor/secretary
   *  opens an extra time — same day after the emergency or around
   *  other days — offered FIRST to emergency-affected patients so
   *  nobody waits a week. Outside normal hours is allowed; inside
   *  the absence window is not. One patient per slot capacity. */
  async openEmergencyExtraSlot(
    user: AuthedUser, id: string,
    body: { date?: unknown; startTime?: unknown; durationMins?: unknown; preview?: unknown; notifyPatients?: unknown },
  ) {
    if (!UUID_RE.test(id)) throw new NotFoundException('المورد غير موجود');
    const r0 = await this.resources.findOne({ where: { id } });
    if (!r0) throw new NotFoundException('المورد غير موجود');
    const v = await this.vendors.findOne({ where: { id: r0.vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const isOwner = v.ownerId === user.id || user.role === 'admin';
    if (!isOwner
      && !(await this.teamMemberHasPermForResource(user.id, v.id, 'bookings.reschedule', r0.id))
      && !(await this.teamMemberHasPermForResource(user.id, v.id, 'resources.create', r0.id))) {
      throw new ForbiddenException('فتح موعد إضافي لصاحب النشاط أو موظف مخوّل ضمن نطاقه بس');
    }
    assertActivityNotFrozen(v, user.role === 'admin');
    const date = typeof body?.date === 'string' ? body.date : '';
    const startTime = typeof body?.startTime === 'string' ? body.startTime : '';
    if (!isRealDateStr(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) {
      throw new BadRequestException('حدد تاريخ ووقت الموعد الإضافي بصيغة صحيحة');
    }
    const pastErr = bookingPastError(date, startTime, cairoTodayStr(), cairoNowMinutes());
    if (pastErr) throw new BadRequestException(pastErr);
    const slotMins = r0.workingHours?.slotMinutes ?? 60;
    // Insert-between (Ahmed 2026-12-16 + clarification): the doctor
    // may insert the emergency patient BETWEEN appointments even
    // when NO free time exists. The app warns him first (preview):
    // how many patients are booked in that hour and the likely
    // delay; affected patients are notified of the likely delay.
    // Nobody's booked time is moved or cancelled by the insertion.
    const rawDur = typeof body?.durationMins === 'number'
      ? body.durationMins : Number(body?.durationMins);
    const durationMins = Number.isFinite(rawDur) && rawDur > 0
      ? Math.max(5, Math.min(240, Math.round(rawDur))) : slotMins;
    if (absenceOverlapsBooking(r0.absenceWindows, date, startTime, durationMins)) {
      throw new BadRequestException('الموعد الإضافي جوه فترة الغياب الطارئ — اختر وقتًا بعد انتهائها');
    }
    const dayLive = await this.bookings.find({
      where: {
        resourceId: r0.id, date,
        status: In(['confirmed', 'awaiting_payment_confirmation']),
      },
      order: { startTime: 'ASC' },
    });
    const startMin = minutesOf(startTime);
    const prevBooking = [...dayLive].reverse()
      .find((x) => minutesOf(x.startTime) < startMin) ?? null;
    const nextBooking = dayLive
      .find((x) => minutesOf(x.startTime) >= startMin + durationMins) ?? null;
    const insertBetween = !!(prevBooking && nextBooking);
    const impact = insertImpact(dayLive, startTime, durationMins, slotMins);
    if (body?.preview === true) {
      return {
        preview: true, resourceId: r0.id, date, startTime, durationMins,
        insertBetween, ...impact,
        warning: impact.overlapping
          ? `تنبيه: في ${impact.patientsInHour} مريض محجوز في الساعة دي، والإدخال هيأخر اللي بعده حوالي ${impact.likelyDelayMins} دقيقة. تقدر تختار تبعت إشعار للمتأثرين بالتأخير المتوقع أو لا.`
          : 'الوقت ده فاضي — مفيش تأخير على حد.',
      };
    }
    const slotRow = {
      id: randomBytes(16).toString('hex'), date, startTime,
      durationMins, insertBetween,
      createdBy: user.id, usedByBookingId: null as string | null,
    };
    const saved = await this.ds.transaction(async (tx) => {
      const r = await tx.findOne(BookableResource, {
        where: { id }, lock: { mode: 'pessimistic_write' },
      });
      if (!r) throw new NotFoundException('المورد غير موجود');
      const existing = r.emergencyExtraSlots ?? [];
      if (existing.some((x) => !x.usedByBookingId
        && x.date === date && x.startTime === startTime)) {
        throw new ConflictException('الموعد الإضافي ده مفتوح أصلًا');
      }
      r.emergencyExtraSlots = [...existing, slotRow];
      return tx.save(r);
    });
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'resource.emergency_extra_slot_opened',
      resourceType: 'resource', resourceId: saved.id,
      resourceName: saved.nameAr,
      details: { vendorId: v.id, date, startTime, durationMins, insertBetween, ...impact },
    }));
    // Offer it to every still-affected patient of this resource.
    const affected = await this.bookings.find({
      where: {
        resourceId: saved.id,
        status: In(['confirmed', 'awaiting_payment_confirmation']),
      },
    });
    let offered = 0;
    for (const b of affected) {
      const st = b.emergencyRecovery as unknown as EmergencyRecoveryState | null;
      if (!isRecoveryOpen(st) || st.resourceId !== saved.id) continue;
      if (!st.extraSlots.some((x) => x.date === date && x.startTime === startTime)) {
        st.extraSlots = [...st.extraSlots, {
          resourceId: saved.id, resourceNameAr: saved.nameAr, date, startTime,
          durationMins, insertBetween,
        }];
        await this.bookings.update({ id: b.id },
          { emergencyRecovery: st });
      }
      offered++;
      await this.notify(b.userId, 'booking', 'اتفتح موعد إضافي — اختره لو يناسبك',
        `«${saved.nameAr}» فتح موعدًا إضافيًا يوم ${date} الساعة ${startTime} للمرضى المتأثرين بالطارئ. اختره من حجوزاتك لو يناسبك، أو اختر بديلًا تاني — موعدك مش هيتنقل من غير موافقتك.`,
        { bookingId: b.id, vendorId: v.id, resourceId: saved.id, merchantName: v.nameAr, actionKind: 'emergency_extra_slot' });
    }
    // Ahmed 2026-12-16: do NOT notify patients unless the doctor
    // explicitly chooses to notify (notifyPatients === true).
    const notifyPatients = body?.notifyPatients === true;
    if (impact.overlapping && notifyPatients) {
      for (const x of dayLive.filter(
        (b) => impact.affectedStartTimes.includes(b.startTime))) {
        await this.notify(x.userId, 'booking',
          'تأخير متوقع بسبب حالة طارئة',
          `الدكتور هيدخل مريض حالة طارئة بين المواعيد يوم ${date} الساعة ${startTime}، فموعدك الساعة ${x.startTime} ممكن يتأخر حوالي ${impact.likelyDelayMins} دقيقة. موعدك نفسه مش هيتلغي ولا هيتنقل — التأخير بس. بنعتذر لك.`,
          { bookingId: x.id, vendorId: v.id, resourceId: saved.id, merchantName: v.nameAr, actionKind: 'emergency_insert_delay' });
      }
    } else if (insertBetween && nextBooking && notifyPatients) {
      await this.notify(nextBooking.userId, 'booking',
        'مريض طارئ هيتدخل قبلك — موعدك زي ما هو',
        `الدكتور هيستقبل مريضًا متأثرًا بظرف طارئ في وقت متحرر قبل موعدك يوم ${date}، وموعدك الساعة ${nextBooking.startTime} زي ما هو ومش هيتأخر ولا هيتنقل.`,
        { bookingId: nextBooking.id, vendorId: v.id, resourceId: saved.id, merchantName: v.nameAr, actionKind: 'emergency_insert_between' });
    }
    return {
      resourceId: saved.id, date, startTime, durationMins, insertBetween,
      ...impact, notifiedPatients: notifyPatients,
      offeredTo: offered,
      extraSlots: (saved.emergencyExtraSlots ?? [])
        .filter((x) => !x.usedByBookingId)
        .map((x) => ({
          date: x.date, startTime: x.startTime,
          durationMins: x.durationMins, insertBetween: x.insertBetween,
        })),
    };
  }

  /** The customer's own choice (Ahmed 2026-12-16). Only a slot the
   *  system offered him can be taken; the move is atomic under the
   *  resource+date advisory lock with a capacity re-check, so two
   *  patients can never land in one slot and nobody is displaced. */
  async chooseEmergencyRecovery(
    user: AuthedUser, bookingId: string,
    body: { choice?: unknown; resourceId?: unknown; date?: unknown; startTime?: unknown },
  ) {
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const b0 = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b0) throw new NotFoundException('الحجز غير موجود');
    if (b0.userId !== user.id) {
      throw new ForbiddenException('اختيار بديل الطارئ لصاحب الحجز بس');
    }
    const state = b0.emergencyRecovery as unknown as EmergencyRecoveryState | null;
    if (!isRecoveryOpen(state)) {
      throw new BadRequestException('مفيش ظرف طارئ مفتوح على الحجز ده');
    }
    const choice = typeof body?.choice === 'string' ? body.choice : '';
    const vendor = await this.vendors.findOne({ where: { id: state.vendorId } });
    if (choice === 'waitlist') {
      state.status = 'waitlisted';
      state.choice = 'waitlist';
      await this.bookings.update({ id: b0.id },
        { emergencyRecovery: state });
      await this.audit.save(this.audit.create({
        actorId: user.id, action: 'booking.emergency_waitlisted',
        resourceType: 'booking', resourceId: b0.id,
        details: { bookingNumber: b0.bookingNumber, vendorId: state.vendorId, resourceId: state.resourceId },
      }));
      if (vendor && vendor.ownerId !== user.id) {
        await this.notify(vendor.ownerId, 'booking', 'عميل اختار أولوية الانتظار',
          `العميل صاحب الحجز ${b0.bookingNumber} المتأثر بالطارئ اختار يبقى أول واحد يتعرض عليه أول موعد يتلغي عند «${state.resourceNameAr}».`,
          { bookingId: b0.id, vendorId: state.vendorId, resourceId: state.resourceId, actionKind: 'emergency_waitlisted' });
      }
      return { booking: await this.presentBookingLoaded(b0), emergencyRecovery: state };
    }
    if (choice === 'cancel_refund') {
      // Vendor-caused: full refund of confirmed-paid money, auto-
      // approved (bookingRefundComputation + cancel path honour the
      // open recovery state). Mark resolved first so a retry cannot
      // double-cancel; cancelBooking itself is once-only.
      state.status = 'resolved';
      state.choice = 'cancel_refund';
      state.resolvedAt = new Date().toISOString();
      await this.bookings.update({ id: b0.id },
        { emergencyRecovery: state });
      const cancelled = await this.cancelBooking(
        b0.id, user, 'ظرف طارئ عند مقدم الخدمة — إلغاء واسترداد كامل باختيار العميل');
      return { booking: cancelled, emergencyRecovery: state };
    }
    const pick = {
      resourceId: typeof body?.resourceId === 'string' ? body.resourceId : undefined,
      date: typeof body?.date === 'string' ? body.date : undefined,
      startTime: typeof body?.startTime === 'string' ? body.startTime : undefined,
    };
    const offered = offeredSlotFor(state, choice, pick);
    if (!offered) {
      throw new BadRequestException(
        choice === 'waitlist_offer'
          ? 'عرض الموعد اللي اتلغى انتهى أو مش متاح — اختر بديلًا تاني أو استنى الإلغاء اللي بعده'
          : 'الاختيار ده مش من البدائل المعروضة عليك — اختر من اللي ظاهر في حجزك');
    }
    const target = await this.resources.findOne({ where: { id: offered.resourceId } });
    if (!target || target.vendorId !== state.vendorId || !target.isActive) {
      throw new ConflictException('البديل ده مش متاح دلوقتي — اختر بديلًا تاني');
    }
    const slotMins = target.workingHours?.slotMinutes ?? 60;
    const durationMins = choice === 'extra' && offered.durationMins
      ? offered.durationMins
      : target.type === 'doctor'
        ? slotMins : Math.max(30, (b0.hoursCount || 1) * 60);
    if (absenceOverlapsBooking(target.absenceWindows, offered.date, offered.startTime, durationMins)) {
      throw new ConflictException('البديل ده بقى جوه فترة غياب — اختر بديلًا تاني');
    }
    const updated = await this.ds.transaction(async (tx) => {
      const fresh = await tx.findOne(Booking, {
        where: { id: b0.id }, lock: { mode: 'pessimistic_write' },
      });
      if (!fresh) throw new NotFoundException('الحجز غير موجود');
      const freshState = fresh.emergencyRecovery as unknown as EmergencyRecoveryState | null;
      if (!isRecoveryOpen(freshState)) {
        throw new ConflictException('الطارئ على الحجز ده اتحسم خلاص');
      }
      if (!['confirmed', 'awaiting_payment_confirmation'].includes(fresh.status)) {
        throw new ConflictException('الحجز ده مش نشط — مفيش نقل');
      }
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',
        [`booking:${target.id}:${offered.date}`]);
      // Extra/insert-between slots are doctor-authorized insertions
      // and may overlap existing appointments (doctor was warned of
      // patients-in-hour + likely delay); capacity blocks only the
      // genuinely-free choices.
      if (choice !== 'extra' && !(await this.recoverySlotFree(
        target, offered.date, offered.startTime, durationMins, fresh.id, tx))) {
        throw new ConflictException('الموعد ده اتحجز خلاص — اختر بديلًا تاني');
      }
      fresh.resourceId = target.id;
      fresh.resourceType = target.type;
      fresh.date = offered.date;
      fresh.startTime = offered.startTime;
      fresh.endTime = addMinutes(offered.startTime, durationMins);
      freshState.status = 'resolved';
      freshState.choice = choice;
      freshState.resolvedAt = new Date().toISOString();
      fresh.emergencyRecovery = freshState;
      const savedBooking = await tx.save(fresh);
      if (choice === 'extra') {
        const r = await tx.findOne(BookableResource, {
          where: { id: target.id }, lock: { mode: 'pessimistic_write' },
        });
        if (r) {
          r.emergencyExtraSlots = (r.emergencyExtraSlots ?? []).map((x) =>
            x.date === offered.date && x.startTime === offered.startTime
              && !x.usedByBookingId
              ? { ...x, usedByBookingId: fresh.id } : x);
          await tx.save(r);
        }
      }
      return savedBooking;
    });
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'booking.emergency_choice',
      resourceType: 'booking', resourceId: b0.id,
      details: {
        bookingNumber: b0.bookingNumber, vendorId: state.vendorId,
        choice, resourceId: offered.resourceId,
        date: offered.date, startTime: offered.startTime,
        originalDate: state.originalDate,
        originalStartTime: state.originalStartTime,
      },
    }));
    const choiceAr = choice === 'substitute'
      ? `دكتور بديل «${offered.resourceNameAr}» في نفس المعاد`
      : choice === 'extra' ? 'الموعد الإضافي'
        : choice === 'waitlist_offer' ? 'الموعد اللي اتلغى واتعرض عليه بأولوية'
          : 'أقرب موعد فاضي';
    if (vendor && vendor.ownerId !== user.id) {
      await this.notify(vendor.ownerId, 'booking', 'العميل اختار بديل الطارئ',
        `العميل صاحب الحجز ${b0.bookingNumber} اختار ${choiceAr}: ${offered.date} الساعة ${offered.startTime} عند «${offered.resourceNameAr}».`,
        { bookingId: b0.id, vendorId: state.vendorId, resourceId: offered.resourceId, actionKind: 'emergency_choice' });
    }
    if (vendor) {
      await this.notifyVendorTeamWithPerm(vendor, ['bookings.view', 'bookings.reschedule'],
        'booking', 'العميل اختار بديل الطارئ',
        `الحجز ${b0.bookingNumber} اتنقل بموافقة العميل إلى ${offered.date} الساعة ${offered.startTime} عند «${offered.resourceNameAr}».`,
        { bookingId: b0.id, vendorId: state.vendorId, resourceId: offered.resourceId, actionKind: 'emergency_choice' }, user.id);
    }
    if (target.assignedUserId && target.assignedUserId !== user.id
      && target.assignedUserId !== vendor?.ownerId) {
      await this.notify(target.assignedUserId, 'booking', 'موعد جديد من بدائل الطارئ',
        `الحجز ${b0.bookingNumber} بقى عندك يوم ${offered.date} الساعة ${offered.startTime} بموافقة العميل.`,
        { bookingId: b0.id, vendorId: state.vendorId, resourceId: target.id, actionKind: 'emergency_choice' });
    }
    return {
      booking: await this.presentBookingLoaded(updated),
      emergencyRecovery: updated.emergencyRecovery,
    };
  }

  /** First-cancellation priority: a freed slot is offered to the
   *  first waitlisted emergency patient (earliest original
   *  appointment) before it returns to the public pool. */
  private async offerFreedSlotToWaitlist(cancelled: Booking) {
    if (!cancelled.resourceId) return;
    if (bookingPastError(cancelled.date, cancelled.startTime,
      cairoTodayStr(), cairoNowMinutes())) return;
    const r = await this.resources.findOne({ where: { id: cancelled.resourceId } });
    if (!r) return;
    const slotMins = r.workingHours?.slotMinutes ?? 60;
    const durationMins = r.type === 'doctor'
      ? slotMins : Math.max(30, (cancelled.hoursCount || 1) * 60);
    if (absenceOverlapsBooking(r.absenceWindows, cancelled.date, cancelled.startTime, durationMins)) return;
    const live = await this.bookings.find({
      where: {
        resourceId: r.id,
        status: In(['confirmed', 'awaiting_payment_confirmation']),
      },
    });
    const waiting = live
      .filter((b) => {
        const st = b.emergencyRecovery as unknown as EmergencyRecoveryState | null;
        return st?.status === 'waitlisted' && st.resourceId === r.id
          && !st.waitlistOffer;
      })
      .map((b) => ({
        booking: b,
        originalDate: (b.emergencyRecovery as unknown as EmergencyRecoveryState).originalDate,
        originalStartTime: (b.emergencyRecovery as unknown as EmergencyRecoveryState).originalStartTime,
        createdAt: (b.emergencyRecovery as unknown as EmergencyRecoveryState).createdAt,
      }));
    const first = waitlistOrder(waiting)[0];
    if (!first) return;
    const st = first.booking.emergencyRecovery as unknown as EmergencyRecoveryState;
    st.waitlistOffer = {
      resourceId: r.id, resourceNameAr: r.nameAr,
      date: cancelled.date, startTime: cancelled.startTime,
      expiresAt: new Date(Date.now() + 2 * 3600000).toISOString(),
    };
    await this.bookings.update({ id: first.booking.id },
      { emergencyRecovery: st });
    await this.notify(first.booking.userId, 'booking',
      'اتلغى موعد — وانت الأول في الأولوية',
      `اتلغى موعد عند «${r.nameAr}» يوم ${cancelled.date} الساعة ${cancelled.startTime}، وانت أول واحد يتعرض عليه عشان الطارئ. اختره من حجوزاتك خلال ساعتين لو يناسبك، أو سيبه وهيتعرض على اللي بعدك.`,
      { bookingId: first.booking.id, vendorId: st.vendorId, resourceId: r.id, actionKind: 'emergency_waitlist_offer' });
  }

  async deleteResource(user: AuthedUser, id: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المورد غير موجود');
    const r = await this.resources.findOne({ where: { id } });
    if (!r) throw new NotFoundException('المورد غير موجود');
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (!v || (v.ownerId !== user.id && user.role !== 'admin'))
      throw new ForbiddenException('المورد ده مش بتاعك');
    // تجميد النشاط: حذف مورد كتابة جانب تاجر — قراءة فقط وقت التجميد.
    assertActivityNotFrozen(v, user.role === 'admin');
    const liveNonCancelled = await this.bookings
      .createQueryBuilder('b')
      .where('b.resourceId = :id', { id })
      .andWhere("b.status <> 'cancelled'")
      .getCount();
    if (liveNonCancelled > 0)
      throw new ConflictException('المورد ده لسه عنده حجوزات نشطة — ألغِها الأول');
    await this.resources.remove(r);
    // R64 (D5) — صف تدقيق بعد الحذف (الأسماء فقط).
    const actor = await this.users.findOne({ where: { id: user.id } });
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: actor?.fullName ?? null,
      action: 'resource.deleted', resourceType: 'resource', resourceId: id,
      resourceName: r.nameAr,
      details: { nameAr: r.nameAr, vendorId: r.vendorId, editedBy: actor?.role === 'admin' ? 'owner' : 'vendor' },
    }));
    return { deleted: true };
  }

  /** Fix round 5, H7 — every booking object the API returns carries
   *  its end time in EVERY form a renderer could need, so no view can
   *  compute it from a missing field and render «NaN مساءً»:
   *  `endTime` ("HH:MM", stored on the row — it was always there),
   *  `durationMinutes` (doctor = slotMinutes, else hoursCount × 60),
   *  `slotMinutes` (the resource's canonical slot length), and
   *  `startHour`/`endHour` (numeric hours, e.g. 16 / 17 — safe to add
   *  to). The stored data was fine (endTime is computed by addMinutes
   *  at creation); what was missing was `durationMinutes`/`slotMinutes`
   *  on LIST and single reads — the frontend mirror reads
   *  `b.slotMinutes || b.durationMinutes`, got 0/undefined there, and
   *  its end-time arithmetic produced NaN. Verified by E2E on create,
   *  GET /bookings/:id and GET /bookings. */
  private presentBooking(b: Booking, r?: BookableResource | null, product?: Product | null, customerName?: string | null, customerPhone?: string | null, customerAddressPhone?: string | null, customerAddress?: string | null, titles?: { customerTitle?: string | null; merchantTitle?: string | null } | null, vendor?: Vendor | null) {
    const slotMinutes = r?.workingHours?.slotMinutes ?? 60;
    const durationMinutes = r?.type === 'doctor' ? slotMinutes : (b.hoursCount || 1) * 60;
    // Fix round 6, I3 — HEAL: rows written before endTime was always
    // computed (or written by any path that skipped it) carry a null or
    // blank endTime, and the list rendered «—». Derive it from startTime +
    // duration whenever the stored value is missing — never a different
    // duration. endHour follows the healed value.
    const endTime = b.endTime || (b.startTime ? addMinutes(b.startTime, durationMinutes) : null);
    // R47 (f4): the contact pair — account phone wins, else the
    // default-address phone; the default-address text rides along.
    // (Pure helper in ../booking-contact, unit-tested; the presenter
    // itself is pinned end-to-end in test-e2e.py.)
    const contact = resolveBookingContact(customerPhone, customerAddressPhone, customerAddress);
    return {
      ...b,
      // Audit R1-A (F-A1): normalize a legacy stored vendorPaymentDetail
      // (nested `value` object) on read into flat bank fields.
      vendorPaymentDetail: this.normalizeStoredPaymentDetail((b as any).vendorPaymentDetail),
      endTime,
      durationMinutes,
      slotMinutes,
      startHour: hourNum(b.startTime),
      endHour: hourNum(endTime),
      // Fix round 8 — the driving product, when one was chosen.
      productName: product?.nameAr ?? null,
      // Fix round 9 — the customer's REAL name (resolved from the user
      // record, bulk-loaded by presentBookings). The owner/vendor list
      // rendered a generic «صاحب الحجز» because no name was returned.
      customerName: customerName ?? null,
      // Vendor titles / customer honorifics — see presentOrder.
      customerTitle: titles?.customerTitle ?? null,
      merchantTitle: titles?.merchantTitle ?? null,
      // Fix round 14 (receipt flow, note 1) — the vendor's view of the
      // booking («العميل (الاسم + الرقم) ... دفع بإيصال رقم كذا»):
      // customer phone + the receipt snapshot ride on the row, and the
      // online payable (bookings are prepaid-only, no delivery fee).
      // R45 (follow-up 2): a booking carries no address of its own,
      // so an email-only customer (account phone NULL) falls back to
      // the phone of his default address on file — the same rule as
      // presentOrder's address-phone fallback (R44 phone-lines). The
      // account phone still wins when present.
      customerPhone: contact.customerPhone,
      // R47 (f4): the customer's default-address TEXT (formatAddressAr
      // — street/building/floor/apartment/area/city/governorate, the
      // same renderer presentOrder's deliveryAddress uses). A booking
      // carries no address of its own, so without this field no
      // booking surface could ever show an address — R45 returned the
      // fallback phone but no address text, and no booking surface
      // rendered even the phone. The phone rides separately in
      // customerPhone above; the UI renders «العنوان: … — هاتف: …»
      // exactly like the order card (live check 6).
      customerAddress: contact.customerAddress,
      cashOnDeliveryFee: 0,
      onlinePayableTotal: Number(b.totalPrice),
      // R35-HALLS (D-02): the hall deposit terms ride on every
      // booking read, so the UI prices the staged receipts without a
      // second call — depositAmount (the resource's), depositPaid and
      // paidAmount (already on the row via ...b), balanceDue.
      // سياسة دفع التاجر (Ahmed 2026-12-08 20:29): العربون الفعلي —
      // القاعة من المورد، والتقسيم من لقطة التاجر
      // (vendorDepositAmount)، وغيره من المورد (0 للملعب/مكان الألعاب/الكشف).
      // اللقطة وباقي حقول السياسة (paymentMode / balanceMethod /
      // balancePaidMethod / paidOnlineAmount / paidCashAmount) بتيجي
      // من ...b فوق.
      // R3-D206: العربون المعروض والمستحق أونلاين مسقوفان
      // بالإجمالي — لا سطح يطلب من العميل فوق إجمالي حجزه.
      depositAmount: (() => {
        // اللقطة أولًا (قاعة/طاولة/تقسيم) — تعديل المورد بعد
        // الحجز لا يغيّر المعروض على حجز قائم؛ القديم بلا لقطة
        // يرجع للحي.
        const raw = b.vendorDepositAmount != null
          ? Number(b.vendorDepositAmount)
          : (r ? Number(r.depositAmount ?? 0) : null);
        return raw == null ? null : cappedDepositAmount(raw, b.totalPrice);
      })(),
      vendorDepositAmount: b.vendorDepositAmount != null
        ? cappedDepositAmount(b.vendorDepositAmount, b.totalPrice) : b.vendorDepositAmount,
      amountDueOnline: (() => {
        const total = Number(b.totalPrice);
        const paid = Number(b.paidAmount ?? 0);
        if (!(total > 0) || paid >= total - 0.005) return 0;
        const mode = this.bookingPaymentMode(b, vendor);
        if (mode === 'cash_full') return 0;
        const depRaw = b.vendorDepositAmount != null ? Number(b.vendorDepositAmount)
          : (r?.type === 'hall' ? Number(r.depositAmount ?? 0) : 0);
        const dep = cappedDepositAmount(depRaw, total);
        // الباقي كاش: بعد تحصيل العربون مفيش مستحق أونلاين —
        // حتى لو إيصال لاحق اترفض فرجعت paymentStatus لـ
        // awaiting (الشرط القديم partially_paid بس كان يعرض
        // الباقي الكاش كمستحق أونلاين).
        if (b.balanceMethod === 'cash_on_delivery'
          && (b.paymentStatus === 'partially_paid'
            || (dep > 0 && Number(b.depositPaid ?? 0) >= dep - 0.005))) return 0;
        if (mode !== 'online_full' && dep > 0 && dep < total - 0.005
          && Number(b.depositPaid ?? 0) < dep - 0.005) return round2(dep);
        return Math.max(0, round2(total - paid));
      })(),
      balanceDue: Math.max(0, round2(Number(b.totalPrice) - Number(b.paidAmount ?? 0))),
      // S4b — same snapshot / changed-warning / 1-hour deadline as
      // presentOrder (private names stripped; bank holder shown).
      payDetailsSnapshot: this.stripPaymentDetailNames(b.payDetailsSnapshot?.details, b.paymentMethod),
      payDetailsChanged: this.payDetailsChanged(b.payDetailsSnapshot, vendor),
      ...this.receiptDeadlineFields(b),
    };
  }
  private async presentBookings(list: Booking[]) {
    if (!list.length) return [];
    // Fix round 8 — service bookings have resourceId NULL; filter them
    // out of the resource batch (a {id: null} lookup is meaningless).
    const ids = [...new Set(list.map((b) => b.resourceId).filter((x): x is string => !!x))];
    const res = ids.length ? await this.resources.find({ where: ids.map((id) => ({ id })) }) : [];
    const byId = new Map(res.map((r) => [r.id, r]));
    const pids = [...new Set(list.map((b) => b.productId).filter((x): x is string => !!x))];
    const prods = pids.length ? await this.products.find({ where: pids.map((id) => ({ id })) }) : [];
    const byPid = new Map(prods.map((p) => [p.id, p]));
    // Fix round 9 — bulk-load the customers' names (one query, no N+1).
    const uids = [...new Set(list.map((b) => b.userId).filter((x): x is string => !!x))];
    const users = uids.length ? await this.users.find({ where: uids.map((id) => ({ id })) }) : [];
    const byUid = new Map(users.map((u) => [u.id, u]));
    // R45 (follow-up 2) — bulk-load the customers' default-address
    // phones (one query, no N+1): a booking has no address of its
    // own, so this is the fallback phone for email-only customers.
    // R47 (f4): the map keeps the whole Address record, so the same
    // query also supplies the default-address TEXT (formatAddressAr)
    // for customerAddress — no second query.
    const custAddrs = uids.length ? await this.addresses.find({ where: uids.map((id) => ({ userId: id })) }) : [];
    const defaultAddrByUid = new Map<string, Address>();
    for (const a of custAddrs) {
      const prev = defaultAddrByUid.get(a.userId);
      if (!prev || a.isDefault) defaultAddrByUid.set(a.userId, a);
    }
    const _mt = await this.vendorTitlesById(list.map((b) => b.vendorId ?? byId.get(b.resourceId ?? '')?.vendorId ?? '').filter(Boolean));
    // S4b — bulk-load the vendors for the payDetailsChanged flag.
    const bvIds = [...new Set(list.map((b) => b.vendorId ?? byId.get(b.resourceId ?? '')?.vendorId ?? '').filter(Boolean))];
    const bvs = bvIds.length ? await this.vendors.find({ where: bvIds.map((id) => ({ id })) }) : [];
    const bvById = new Map(bvs.map((v) => [v.id, v]));
    return list.map((b) => {
      const _cu = byUid.get(b.userId);
      const _vid = b.vendorId ?? byId.get(b.resourceId ?? '')?.vendorId ?? '';
      // صورة إيصال الحجز base64 خارج القائمة (علم وجود بس) —
      // تُجلب مفردة من قراءة الحجز نفسه عند الحاجة.
      return slimHeavyFields(this.presentBooking(b, b.resourceId ? byId.get(b.resourceId) ?? null : null, b.productId ? byPid.get(b.productId) ?? null : null, _cu?.fullName ?? null, _cu?.phone ?? null, defaultAddrByUid.get(b.userId)?.phone ?? null, formatAddressAr(defaultAddrByUid.get(b.userId) ?? null), {
        customerTitle: _cu ? titledCustomerName(normalizeGender(_cu.gender), _cu.fullName) : null,
        merchantTitle: _mt.get(_vid) ?? null,
      }, bvById.get(_vid) ?? null), { receiptPhotoUrl: 'hasReceiptPhoto' });
    });
  }
  /** Single-booking presenter (fix round 8): the list path batch-loads
   *  products, but the single reads (get / mark-paid / confirm / cancel)
   *  called presentBooking(b, r) with no product — so a booking created
   *  WITH a productId read back productName: null. Every single read
   *  goes through here. */
  private async presentBookingLoaded(b: Booking) {
    const r = b.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
    const product = b.productId ? await this.products.findOne({ where: { id: b.productId } }) : null;
    // Fix round 9 — the single-read path carries the customer name too.
    const customer = await this.users.findOne({ where: { id: b.userId } });
    // R45 (follow-up 2) — same default-address fallback as the list
    // path: the customer's default address phone when his account
    // has none (email-only accounts carry phone NULL).
    const defaultAddr = await this.addresses.findOne({ where: { userId: b.userId, isDefault: true } })
      ?? await this.addresses.findOne({ where: { userId: b.userId } });
    // R47 (f4): same default-address text as the list path, so the
    // single read carries customerAddress too.
    const _mt = await this.vendorTitlesById([b.vendorId ?? r?.vendorId ?? ''].filter(Boolean));
    const bVendor = b.vendorId || r?.vendorId ? await this.vendors.findOne({ where: { id: b.vendorId ?? r?.vendorId ?? '' } }) : null;
    return {
      ...(await this.presentBooking(b, r, product ?? null, customer?.fullName ?? null, customer?.phone ?? null, defaultAddr?.phone ?? null, formatAddressAr(defaultAddr ?? null), {
        customerTitle: customer ? titledCustomerName(normalizeGender(customer.gender), customer.fullName) : null,
        merchantTitle: _mt.get(b.vendorId ?? r?.vendorId ?? '') ?? null,
      }, bVendor ?? null)),
      // Part-B (بند 3): receipt warning flags for the detail dialog.
      ...(await this.receiptWarningFlags('booking', b.id)),
    };
  }

  /** Fix round 14 — follow-up state for one patient at one doctor.
   *  Follow-ups are counted BY THE FOUR-PART NAME (note 19) since the
   *  patient's most recent «كشف جديد» at this doctor — a new
   *  consultation resets the allowance. Cancelled bookings never count
   *  (a cancelled follow-up is not a used one). Pre-round-14 doctor
   *  rows carry visitReason NULL and were all consultations (the only
   *  kind that existed) — they reset the count too. `repo` is the
   *  transaction's repository when called in-transaction, so two
   *  concurrent «إعادة» bookings cannot both slip under the limit.
   *  R35 (D1) — an إعادة is a return visit AFTER a كشف (notes 19/20):
   *  with NO prior live consultation `hasPriorConsultation` is false
   *  and no follow-up may be booked at all (previously the allowance
   *  counted from zero and ordinal 1 was allowed). R35 (D8) — an
   *  ordinal past the priced ordinals has `price: null` + `unpriced:
   *  true` (never silently 0 = free); the caller rejects it. */
  private async followUpState(
    repo: Repository<Booking>,
    resourceId: string,
    patientName: string,
    settings: DoctorSettingsResolved,
  ) {
    const rows = await repo.find({ where: { resourceId, patientName }, order: { createdAt: 'DESC' } });
    const live = rows.filter((b) => b.status !== 'cancelled');
    // Latest consultation = first 'new'/NULL row in DESC order; only
    // follow-ups more recent than it (earlier in this list) count.
    const lastNewIdx = live.findIndex((b) => b.visitReason === 'new' || b.visitReason === null);
    const hasPriorConsultation = lastNewIdx !== -1;
    const recent = lastNewIdx === -1 ? [] : live.slice(0, lastNewIdx);
    const used = recent.filter((b) => b.visitReason === 'followup').length;
    const allowed = settings.followUpCount;
    const ordinal = used + 1;
    const rawPrice = settings.followUpPrices[ordinal - 1];
    const unpriced = rawPrice === undefined;
    const price = unpriced ? null : rawPrice;
    return { used, allowed, ordinal, price, unpriced, hasPriorConsultation, exhausted: used >= allowed };
  }

  async createBooking(user: AuthedUser, dto: CreateBookingDto) {
    // Offline replay FIRST: the original may have landed while the
    // response was lost — every later validation (slot clash with
    // ITSELF, past-time, vendor state) would wrongly reject it.
    const bkIdemKey = this.normalizeIdempotencyKey(dto.idempotencyKey);
    if (bkIdemKey) {
      const priorBk = await this.priorBookingByIdempotencyKey(user.id, bkIdemKey, (b) =>
        b.resourceId === dto.resourceId && String(b.date).slice(0, 10) === dto.date
        && (normalizeHHMM(dto.startTime) === b.startTime)
        && ((b.productId ?? null) === (dto.productId ?? null)));
      if (priorBk) return this.presentPriorBooking(priorBk);
    }
    await assertOwnerOptionEnabled(this.config, 'bookings_new');
    const r = await this.getResourceRaw(dto.resourceId);
    if (!r.isActive) throw new BadRequestException('المورد ده مش نشط دلوقتي');
    // R35 fix (Fields D5, Doctors D10/D11) — server-side date/time
    // validation for EVERY booking type (it used to exist only for
    // doctors, and only partially): date must be YYYY-MM-DD, never in
    // the past; startTime must be HH:MM (normalised — "9:00" becomes
    // "09:00" before anything compares it) and never in the past when
    // the date is today.
    if (!isRealDateStr(dto.date)) {
      throw new BadRequestException('تاريخ الحجز لازم يكون تاريخًا حقيقيًا بصيغة YYYY-MM-DD');
    }
    // R35 (D5) — normalize the start time first: a non-padded "9:00"
    // used to defeat the lexicographic working-hours comparison, and
    // an invalid time reached the clash check / stored row.
    const startTime = normalizeHHMM(dto.startTime);
    if (!startTime) throw new BadRequestException('وقت البدء لازم يكون بصيغة HH:MM (من 00:00 لـ23:59)');
    dto.startTime = startTime;
    const pastErr = bookingPastError(dto.date, startTime, cairoTodayStr(), cairoNowMinutes());
    if (pastErr) throw new BadRequestException(pastErr);    await assertCreationMethod(this.config, dto.paymentMethod);
    await assertPaymentMethodOptionEnabled(this.config, dto.paymentMethod);
    const vendor = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    // سياسة دفع التاجر (Ahmed 2026-12-08 20:24 + 20:29): التاجر هو
    // اللي يحدد — كله أونلاين (الافتراضي) يرفض الكاش؛ كله كاش يرفض
    // الأونلاين؛ التقسيم عربونه أونلاين دائمًا فالكاش مرفوض عند الإنشاء.
    const bkMode = vendorPaymentMode(vendor);
    if (bkMode === 'cash_full') {
      if (dto.paymentMethod !== 'cash_on_delivery') {
        throw new BadRequestException('التاجر ده بيقبل الكاش بس — الدفع كاش عند الحضور');
      }
    } else if (dto.paymentMethod === 'cash_on_delivery' || dto.paymentMethod === 'cash_on_site') {
      throw new BadRequestException('الحجوزات دفع مقدّم بس — اختر طريقة دفع مباشرة');
    }
    // Fix round 23 (X3): createBooking checked NO vendor status at
    // all — a pending (or suspended) vendor's resource could be
    // booked. Checkout is approved-vendors only.
    if (vendor.status === 'suspended') throw new BadRequestException('النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي');
    // تجميد النشاط (أحمد 2026-12-11): لا استقبال طلبات/حجوزات جديدة.
    if (isActivityFrozen(vendor)) throw new BadRequestException(ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR);
    if (vendor.status !== 'approved') throw new BadRequestException('النشاط لسه مش معتمد');
    // بوابات الأقسام: (أ) لا حجز في قسم معطّل. (ب) لا حجز مدفوع في
    // قسم «بلا دفع» حتى لو وُجد مورد (قديم/منقول/تغيّر نوع السيارات)
    // — createResource وcreateServiceBooking كانا مقفولين وده كان
    // الباب المفتوح. استثناء واحد: تأجير سيارات على مورد تأجير.
    const _bkCat = await assertVendorCategoryActive(vendor, this.categories);
    if (!resourceBookingAllowedInCategory(_bkCat.slug, vendor.carsKind, r.type)) {
      throw new BadRequestException('هذا القسم بلا دفع داخل التطبيق — تواصل مباشرة مع صاحب النشاط');
    }
    // S4b — online-pay lock (3 fake-receipt strikes): a locked customer
    // cannot pay ONLINE, so he cannot book a vendor whose policy needs
    // online payment (online_full / split_*). A vendor whose policy is
    // cash_full takes NO online money at all — the lock is irrelevant
    // there, and the cash booking path stays open (the old comment
    // claimed there was no cash booking path; cash_full IS that path).
    const bkAccount = await this.users.findOne({ where: { id: user.id } });
    if (bkAccount?.onlinePayLocked && bkMode !== 'cash_full') {
      throw new ForbiddenException('الدفع أونلاين مقفول مؤقتًا على حسابك — الحجوزات دفع مسبق أونلاين بس، فمش هتقدر تحجز لحد ما الإدارة تراجع حسابك');
    }
    // R35 (D2) — a FREE follow-up owes nothing, so no vendor payment
    // detail can be required for it: the detail check is skipped when
    // the provisional follow-up price is 0. The method itself must
    // still be a supported one (assertSupportedMethod above); the
    // in-transaction followUpState stays authoritative for exhaustion
    // and pricing, and a zero total auto-confirms after creation.
    let zeroTotalFollowup = false;
    if (r.type === 'doctor' && dto.visitReason === 'followup') {
      const _acct = await this.users.findOne({ where: { id: user.id } });
      const _pname = normalizePatientName(dto.patientName ?? _acct?.fullName ?? '');
      if (isFourPartName(_pname)) {
        const _st = await this.followUpState(this.bookings, r.id, _pname, doctorSettingsOf(r));
        if (!_st.exhausted && _st.hasPriorConsultation && _st.price === 0) zeroTotalFollowup = true;
      }
    }
    // الكاش بلا رقم: تفاصيل الدفع تُفحص للطرق الأونلاين بس؛ الكاش
    // يُفحص تفعيله في القائمة (نمط createOrder نفسه).
    const isCashBooking = dto.paymentMethod === 'cash_on_delivery';
    const detail = zeroTotalFollowup || isCashBooking || dto.paymentMethod === 'card_gateway' ? null : paymentDetailForMethod(dto.paymentMethod, vendor.paymentDetails, vendor.enabledPaymentMethods);
    if (!zeroTotalFollowup && dto.paymentMethod === 'card_gateway' && !vendor.enabledPaymentMethods?.includes('card_gateway')) throw new BadRequestException('النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية');
    if (!zeroTotalFollowup && !isCashBooking && dto.paymentMethod !== 'card_gateway' && !detail) throw new BadRequestException('النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية');
    if (!zeroTotalFollowup && isCashBooking && !availablePaymentMethods(vendor.paymentDetails, vendor.enabledPaymentMethods).includes('cash_on_delivery')) {
      throw new BadRequestException('النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية');
    }

    // Fix round 8 — optional productId: the product must belong to the
    // resource's vendor, and when present the price comes from it (the
    // per-service price for home services, the field-hour product for
    // fields). Table bookings keep their deposit rule (the total IS the
    // deposit) even with a product attached.
    let product: Product | null = null;
    if (dto.productId) {
      // R55: a non-UUID productId must 400 like an unknown product UUID
      // here, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.productId)) throw new BadRequestException('المنتج غير موجود عند النشاط ده');
      product = await this.products.findOne({ where: { id: dto.productId } });
      if (!product || product.vendorId !== r.vendorId) {
        throw new BadRequestException('المنتج غير موجود عند النشاط ده');
      }
    }

    // R35-HALLS (D-04): a hall is sold per day/night PERIOD, not per
    // hour — the matrix price is ONE period price, so hoursCount is
    // forced to 1 for halls (a client-sent 3 used to charge 3x the
    // quoted period price). Rental cars (أحمد 2026-12-09) are the
    // same shape: ONE day at the daily rate, never hours — a
    // client-sent hoursCount is ignored, and the vendor behind the
    // resource MUST be a rental cars vendor (a stale/changed row
    // must never take a rental booking).
    if (r.type === 'rental') {
      if (isNoPaymentCarsVendor(vendor)) {
        throw new BadRequestException('مورد التأجير ده لتاجر تأجير سيارات بس — نوع نشاط التاجر اتغيّر');
      }
      if (!isRealDateStr(dto.date)) {
        throw new BadRequestException('التاريخ غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD');
      }
    }
    const hours = r.type === 'hall' || r.type === 'rental' ? 1 : (dto.hoursCount ?? 1);
    // R35 fix (Fields D5) — hoursCount has a ceiling: the field UI
    // offers 1–3 hours, and an unbounded count could book a whole day.
    if (hours < 1) throw new BadRequestException('عدد الساعات لازم يكون ساعة واحدة على الأقل');
    if (hours > 24) throw new BadRequestException('عدد الساعات كبير أوي — الحد الأقصى 24 ساعة'); // R4-D462
    if ((r.type === 'field' || r.type === 'outings') && hours > 3) {
      throw new BadRequestException(
        r.type === 'outings'
          ? 'حجوزات أماكن الخروجات أقصاها 3 ساعات'
          : 'حجوزات الملاعب أقصاها 3 ساعات',
      );
    }
    const wh = workingHoursWindow(r);
    const slotMins = r.type === 'doctor' ? (wh?.slotMinutes ?? 60) : (r.workingHours?.slotMinutes ?? 60);    const durationMins = r.type === 'doctor' ? slotMins : hours * 60;
    const endTime = addMinutes(startTime, durationMins);
    // إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
    // الموعد لازم يبقى جوه دوام التاجر وبرّه أي إجازة: التاجر اللي
    // مظبطش دوام/إجازات خالص بيعدّي زي قبل كده، وأي موعد خارج دوامه
    // أو في إجازته بيتقفل هنا على الخادم (مش في الواجهة بس).
    const _slotOk = vendorSlotAvailable(vendor, dto.date, startTime, endTime);
    if (!_slotOk.ok) throw new BadRequestException(_slotOk.reasonAr ?? 'الموعد خارج مواعيد عمل المحل');
    const _absence = absenceOverlapsBooking(r.absenceWindows, dto.date, startTime, durationMins);
    if (_absence) {
      throw new BadRequestException({
        statusCode: 400,
        message: `«${r.nameAr}» غير متاح في الموعد ده لظرف طارئ — اختر وقتًا آخر`,
        error: 'Bad Request', reason: 'resource_emergency_absence',
        absenceEndsAt: _absence.endsAt,
      });
    }
    // R35 (D5) — a doctor with no (or malformed) working hours takes no
    // bookings at all (the hours check used to be skipped entirely when
    // null); other resources keep the old leniency (no hours set = no
    // window check). R35 (D6) — a slot the doctor switched off never
    // books, whatever the availability widget showed. R35-HALLS (D-10)
    // — numeric minutes with the UNWRAPPED end: the old string compare
    // let a wrapped "00:30" endTime pass a "22:00" close.
    if (r.type === 'doctor') {
      if (!wh) {
        throw new BadRequestException('مواعيد عمل الطبيب مش متحددة — لازم الطبيب يحدد مواعيده قبل ما يقبل حجوزات');
      }
      if (toMinutes(startTime) < toMinutes(wh.from) || toMinutes(startTime) + durationMins > toMinutes(wh.to)) {
        throw new BadRequestException(`خارج مواعيد العمل (${wh.from}–${wh.to})`);
      }
      const _startHour = hourNum(startTime);
      if (_startHour !== null && doctorSettingsOf(r).disabledSlots.includes(_startHour)) {
        throw new BadRequestException({
          statusCode: 400, message: 'هذه الفترة معطّلة من الطبيب — اختر وقتًا آخر',
          error: 'Bad Request', reason: 'doctor_slot_disabled', startTime,
        });
      }
    } else if (wh) {
      if (toMinutes(startTime) < toMinutes(wh.from) || toMinutes(startTime) + durationMins > toMinutes(wh.to)) {
        throw new BadRequestException(`خارج مواعيد العمل (${wh.from}–${wh.to})`);
      }
    }
    // R35 fix (Fields D4) — hours the owner closed (disabledSlots on
    // the resource) cannot be booked, via API or UI. Every requested
    // hour is checked, not just the start.
    if (r.disabledSlots?.length) {
      const nHours = r.type === 'doctor' ? 1 : hours;
      for (let k = 0; k < nHours; k++) {
        if (r.disabledSlots.includes(addMinutes(dto.startTime, k * 60))) {
          throw new BadRequestException('الموعد ده مقفول من النشاط — اختر وقت تاني');
        }
      }
    }
    // Fix round 14 — doctor bookings (Ahmed notes 19/20/37): days off
    // and non-working weekdays are rejected server-side; the patient's
    // FOUR-PART name is captured (from the booking, or the account's
    // fullName when it is itself four-part) and the visit reason
    // («كشف جديد» / «إعادة») defaults to 'new'. The reason + name
    // travel on the stored row; the follow-up limit + price are
    // enforced inside the transaction below.
    let visitReason: VisitReason | null = null;
    let patientName: string | null = null;
    let followUpOrdinal: number | null = null;
    let doctorSettings: DoctorSettingsResolved | null = null;
    if (r.type === 'doctor') {
      if (!isRealDateStr(dto.date)) {
        throw new BadRequestException('التاريخ غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD');
      }
      doctorSettings = doctorSettingsOf(r);
      if (doctorSettings.daysOff.includes(dto.date)) {
        throw new BadRequestException({
          statusCode: 400, message: 'هذا اليوم إجازة للطبيب — لا يمكن الحجز فيه',
          error: 'Bad Request', reason: 'doctor_day_off', date: dto.date,
        });
      }
      if (doctorSettings.workingDays !== null && !doctorSettings.workingDays.includes(weekdayOf(dto.date))) {
        throw new BadRequestException({
          statusCode: 400, message: 'الطبيب لا يعمل في هذا اليوم من الأسبوع',
          error: 'Bad Request', reason: 'doctor_not_working_day', date: dto.date,
        });
      }
      visitReason = dto.visitReason ?? 'new';
      const account = await this.users.findOne({ where: { id: user.id } });
      patientName = normalizePatientName(dto.patientName ?? account?.fullName ?? '');
      if (!isFourPartName(patientName)) {
        throw new BadRequestException({
          statusCode: 400, message: 'حجز الطبيب يتطلب الاسم الرباعي للمريض (أربعة أجزاء على الأقل)',
          error: 'Bad Request', reason: 'patient_name_four_parts_required',
        });
      }
    }
    // R35 fix (S1-D1, P0 — Ahmed note 16, still open): the charge is
    // now the PER-HOUR SUM, hour by hour, exactly as the frontend
    // quote (priceByHour) and the availability table spell it out.
    // The old code charged unitPriceFor(startTime) x hours, so a
    // 17:00 2h field booking quoted 150 + 200 = 350 but was charged
    // 150 x 2 = 300. The SERVER was wrong, not the quote: note 16
    // says the correct total is 350. Doctor stays 1 unit (follow-up
    // pricing overrides it in-transaction below); a hall sums the
    // matrix price per hour (day/night per hour, same as hall-price).
    const hallMatrix = (!product && r.type === 'hall')
      ? await this.hallPricing.findOne({ where: { resourceId: r.id } }) : null;
    const hourPrice = (hh: string): number => {
      if (product) return Number(product.price);
      if (r.type === 'hall') {
        return hallPriceFor(hallMatrix ?? hallFallbackPricing(r), dto.date, timeOfDayFor(hh, r.nightFromHour)).price;
      }
      return this.unitPriceFor(r, hh);
    };
    let unitPrice = hourPrice(dto.startTime);
    // R35 fix (Fields D7) — a field-hour product is only a valid price
    // source when its price IS the slot's day/night rate: a crafted
    // request used to attach ANY vendor product (e.g. a 10 EGP item)
    // as the booking price, or the day product (150) to a night slot
    // (200). The product's price x hours must equal the resource's
    // per-hour sum for the requested hours — so a day product books
    // day hours, a night product books night hours, and a straddling
    // booking (17:00 2h = 350) cannot ride on any single product.
    // أماكن الألعاب (2026-12-09): نفس فحص مطابقة المنتج — حجز بالساعة.
    if (product && (r.type === 'field' || r.type === 'outings')) {
      let perHourSum = 0;
      for (let k = 0; k < hours; k++) perHourSum += this.unitPriceFor(r, addMinutes(dto.startTime, k * 60));
      if (round2(Number(product.price) * hours) !== round2(perHourSum)) {
        throw new BadRequestException('سعر ساعة الملعب مش مطابق لتعريفة النهاري/الليلي للساعات المطلوبة');
      }    }
    let totalPrice: number;
    if (r.type === 'table') {
      totalPrice = Number(r.depositAmount);
    } else if (r.type === 'doctor') {
      totalPrice = unitPrice;
    } else {
      totalPrice = 0;
      for (let k = 0; k < hours; k++) totalPrice += hourPrice(addMinutes(dto.startTime, k * 60));
      totalPrice = round2(totalPrice);
    }
    // R35 (D-02, staged hall deposit) — the deposit flow belongs to
    // F-Halls: this branch charges the FULL matrix price, exactly as
    // before R35, and must NOT assume amount == totalPrice for halls
    // (the staged deposit + remaining balance land in F-Halls' diff;
    // the merge reconciles). totalPrice above is the per-hour matrix
    // sum; depositPaid stays 0 here until that diff lands.

    // قرار منتج 3 — لقطة شروط عمولة التاجر وقت إنشاء الحجز (النسبة
    // الفعالة + هل تستحق): تغيير النموذج/النسبة لاحقًا لا يرجّع على
    // الحجوزات القديمة — كل حجز يفضل على لقطته (أحمد 2026-12-09 —
    // تأجير السيارات باشتراك وعمولة).
    const bkGlobalPctRow = await this.config.findOne({ where: { key: GLOBAL_COMMISSION_RATE_KEY } })
      ?? await this.config.findOne({ where: { key: 'commission_global' } });
    // R1-D203/D301: عمولة الحجوزات لتأجير السيارات بس — طبيب/ملعب/
    // قاعة/غيرها لقطتها 0/لا تستحق مهما كان النموذج أو النسبة.
    const _bkSnap = commissionSnapshotFor({
      eligible: bookingCommissionEligible(r.type),
      model: vendor.revenueModel ?? 'subscription',
      storedPercent: Number(vendor.commissionPercent ?? 0),
      commissionExplicit: vendor.commissionExplicit,
      globalPct: parseGlobalCommissionRate(bkGlobalPctRow?.value),
      trialActive: (vendor as any).activationState === 'trial' && (!(vendor as any).trialEndsAt || String((vendor as any).trialEndsAt).slice(0, 10) >= dayStr(new Date())!),
    });
    const bkSnapRate = _bkSnap.rate;
    const bkSnapAccrues = _bkSnap.accrues;

    try {
      const created = await this.ds.transaction(async (tx) => {
        // R35-HALLS (D-03) + تدقيق الحجوزات الأخير: قاعدة فترة
        // القاعة تُفحص تحت القفل الاستشاري مع باقي الفحوصات تحت
        // (hallPeriodClash على live) — كانت قبل القفل فحجزين
        // متزامنين في نفس الفترة بأوقات مختلفة يعدّوا مع بعض،
        // وكانت تعدّ الحجز البايت (>24h بلا دفع) فتقفل الفترة.
        // R35 fix (S1-D2 / S9-D1, P0) — INTERVAL overlap, not
        // exact-startTime: a 20:00 2h booking blocks 21:00 too. The
        // advisory lock serialises concurrent creates for the same
        // resource+date inside the transaction, so two overlapping
        // creates racing each other cannot both pass the check (the
        // pre-existing partial unique index on (resourceId, date,
        // startTime) stays as the same-start backstop; a true DB
        // exclusion constraint would need a range column + migration,
        // so the lock + check is the backstop that ships here).
        // أحمد 2026-12-09 (3 تعديلات): المنع ده للملاعب بس —
        // «الملاعب فقط هي اللي ممنوع حجز مزدوج لنفس الوقت». باقي
        // الأنواع بفحص السعة (resourceCapacity): صاحب النشاط بيحدد
        // عدد الحجوزات لكل نص ساعة ولكل ساعة. قاعدة فترة القاعة
        // (hall period) فوق فضلت زي ما هي — هي بتمنع حجزين في نفس
        // الفترة حتى لو في أوقات مختلفة، مش حجز مزدوج لنفس الوقت.
        // عابر منتصف الليل (تدقيق الحجوزات الأخير): حجز 23:00
        // ساعتين يقفل 00:30 اليوم التالي والعكس — الأقفال
        // والقراءة على اليوم السابق والحالي والتالي (مرتبة
        // لمنع الجمود)، والفترات مزاحة بالدقائق. القاعة/التأجير
        // قاعدتهما يومية فتظل على حجوزات اليوم الحالي بس.
        for (const d of [shiftDateStr(dto.date, -1), dto.date, shiftDateStr(dto.date, 1)]) {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`booking:${r.id}:${d}`]);
        }
        const live = await tx.find(Booking, {
          where: { resourceId: r.id, date: dto.date, status: In(['confirmed', 'awaiting_payment_confirmation']) },        });
        const liveShifted = [...live.map((b) => ({ ...b, ...bookingInterval(b, 0) }))];
        for (const off of [-1, 1]) {
          const rows = await tx.find(Booking, {
            where: { resourceId: r.id, date: shiftDateStr(dto.date, off), status: In(['confirmed', 'awaiting_payment_confirmation']) },
          });
          liveShifted.push(...rows.map((b) => ({ ...b, ...bookingInterval(b, off) })));
        }
        const startMin = minutesOf(dto.startTime);
        const endMinRaw = startMin + durationMins;
        const endMin = endMinRaw <= startMin ? endMinRaw + 1440 : endMinRaw;
        if (r.type === 'hall' && hallPeriodClash(live, dto.startTime, r.nightFromHour)) {
          throw new ConflictException('فترة القاعة دي محجوزة أصلًا في التاريخ ده');
        }
        if (r.type === 'rental') {
          // تأجير السيارات (أحمد 2026-12-09): العربية بتتأجر يوم
          // كامل — أي حجز حي (مؤكد أو في انتظار تأكيد الدفع، غير
          // بايت) في نفس اليوم بيمنع حجز تاني لنفس العربية في نفس
          // اليوم، بأي وقت استلام. القراءة دي تحت القفل الاستشاري
          // (booking:<resource>:<date>) فحجزين متزامنين لنفس اليوم
          // مبيعدّوش مع بعض.
          if (live.some((b) => !isStaleAwaitingBooking(b))) {
            throw new ConflictException('هذه السيارة محجوزة بالفعل في هذا اليوم — اختر يومًا آخر');
          }
        } else if (r.type === 'field') {
          for (const ex of liveShifted) {
            // R35 fix (Fields D6 / D-19) — a stale (>24h) unpaid hold
            // does not block the slot.
            if (isStaleAwaitingBooking(ex)) continue;
            if (startMin < ex.endMin && ex.startMin < endMin) {
              throw new ConflictException('الموعد ده محجوز أصلًا — اختر وقت تاني');
            }
          }
        } else {
          const cap = resourceCapacity(r);
          if (!capacityAllows(liveShifted, startMin, endMin, cap.half, cap.hour)) {
            throw new ConflictException({
              statusCode: 409,
              message: 'هذه الفترة مكتملة — وصلت للعدد المسموح من الحجوزات، اختر وقتًا آخر',
              error: 'Conflict',
              reason: 'resource_capacity_reached',
              maxBookingsPerHalfHour: cap.half,
              maxBookingsPerHour: cap.hour,
            });
          }
        }
        // Fix round 14 — a follow-up booking is priced at THIS
        // ordinal's per-follow-up price (0 when that follow-up is
        // free) and is rejected once the patient used all follow-ups
        // since his last consultation — with the machine-readable
        // reason the frontend shows («الإعادات خلصت ولازم كشف جديد»).
        // Checked here, in-transaction, so the count cannot race.
        // A follow-up is prepaid online exactly like a consultation.
        if (r.type === 'doctor' && visitReason === 'followup' && doctorSettings && patientName) {
          const st = await this.followUpState(tx.getRepository(Booking), r.id, patientName, doctorSettings);
          // R35 (D1) — no prior consultation: a follow-up is not
          // bookable at all (notes 19/20: an إعادة follows a كشف).
          if (!st.hasPriorConsultation) {
            throw new ConflictException({
              statusCode: 409, message: 'الإعادة تتطلب كشفًا جديدًا أولًا عند هذا الطبيب',
              error: 'Conflict', reason: 'followup_requires_consultation',
            });
          }
          if (st.exhausted) {
            throw new ConflictException({
              statusCode: 409, message: 'الإعادات خلصت ولازم كشف جديد',
              error: 'Conflict', reason: 'followups_exhausted',
              followUpsUsed: st.used, followUpsAllowed: st.allowed,
            });
          }
          // R35 (D8) — an ordinal past the priced ordinals is never
          // free by default: the doctor must price each follow-up.
          if (st.unpriced || st.price === null) {
            throw new BadRequestException({
              statusCode: 400, message: 'سعر هذه الإعادة غير محدد من الطبيب — لا يمكن حجزها',
              error: 'Bad Request', reason: 'followup_price_missing',
            });
          }
          followUpOrdinal = st.ordinal;
          unitPrice = st.price;
          totalPrice = st.price;
        }
        const b = tx.create(Booking, {
          bookingNumber: orderNumber('BK'),
          userId: user.id, resourceId: r.id,
          // لقطة نوع المورد (أحمد 2026-12-09): القيد الفريد
          // الجزئي للملاعب بس بيعتمد عليها.
          resourceType: r.type,
          // Finish-line DATA (orphan bookings) — a resource booking
          // used to be created with vendorId NULL (the vendor was
          // only derivable from the resource), so every resource
          // booking was unowned in its own row: the vendor's bookings
          // list, the finance by-vendor split and the «unknown»
          // category all had to re-derive it, and a booking whose
          // resource was deleted lost its vendor entirely. The vendor
          // is loaded + verified above, so stamp it here like the
          // service-booking path already does. Reads keep the
          // resource-derivation as a fallback for legacy rows.
          vendorId: r.vendorId,
          productId: product?.id ?? null,
          date: dto.date, startTime: startTime, endTime,
          hoursCount: hours, totalPrice,
          depositPaid: r.type === 'table' ? Number(r.depositAmount) : 0,
          // سياسة الدفع (لقطة من التاجر وقت الإنشاء): الوضع + طريقة
          // تحصيل الباقي + مبلغ العربون (للتقسيم في الأنواع اللي ملهاش
          // عربون من نوعها — القاعة من المورد، والطاولة إجماليها هو
          // العربون). كله-كاش: الحجز مؤكد من إنشائه والدفع معلّق كاش
          // عند الحضور (pending_cod) — مفيش إيصال أونلاين أصلًا.
          // لقطة عمولة التاجر وقت الحجز (أحمد 2026-12-09 — تأجير
          // السيارات باشتراك وعمولة): نفس قرار منتج 3 بتاع الطلبات —
          // تغيير النموذج/النسبة بعد الحجز مبيغيّرش عمولة الحجز ده.
          commissionRateSnapshot: bkSnapRate,
          commissionAccruesSnapshot: bkSnapAccrues,
          paymentMode: bkMode,
          balanceMethod: balanceMethodForMode(bkMode),
          // تدقيق الحجوزات الأخير — اللقطة مجمدة: عربون القاعة/
          // الطاولة من المورد وقت الإنشاء يتجمّد في نفس العمود،
          // وإلا تعديل التاجر لعربون المورد بعد الحجز يغيّر
          // المستحق على حجز قائم (staged/presenter/finance كانوا
          // يقرؤوا r.depositAmount الحي). قديم بلا لقطة يرجع للحي.
          vendorDepositAmount: r.type === 'hall' || r.type === 'table'
            ? cappedDepositAmount(r.depositAmount ?? 0, totalPrice)
            : isSplitPaymentMode(bkMode)
              ? cappedDepositAmount(vendor.depositAmount ?? 0, totalPrice) || null
              : null,
          status: bkMode === 'cash_full' ? 'confirmed' : 'awaiting_payment_confirmation',
          paymentMethod: dto.paymentMethod,
          paymentStatus: bkMode === 'cash_full' ? 'pending_cod' : 'awaiting_payment_confirmation',
          vendorPaymentDetail: detail,
          // S4b — payment-setup snapshot at BOOKING time (same purpose
          // as the order snapshot; names stripped by the presenter).
          payDetailsSnapshot: { details: vendor.paymentDetails ?? {}, enabled: vendor.enabledPaymentMethods ?? null },
          visitReason, patientName, followUpOrdinal,
        });
        await tx.save(b);
        if (bkIdemKey) {
          await tx.save(tx.create(PaymentConfirmation, {
            kind: 'booking_create', orderId: b.id,
            idempotencyKey: bkIdemKey, actorId: user.id, amount: totalPrice,
          }));
        }
        return b;
      });
      // R35 (D2) — a zero-total booking (a free follow-up) owes nothing:
      // there is no transfer and no receipt that could ever confirm it,
      // so it auto-confirms at creation, mirroring
      // autoConfirmZeroAmountOrder. Without this it sat in
      // awaiting_payment_confirmation forever with its slot blocked.
      let presented = created;
      if (Number(created.totalPrice) === 0) {
        presented = await this.autoConfirmZeroAmountBooking(created, vendor, user);
      }
      // D8d: the recorded booking states its exact duration (doctor =
      // slotMinutes; field/table = hours*60) so the label and the record
      // can never disagree silently. H7: the create response carries
      // the same enriched end-time fields as every read.
      // Fix round 16 (R-33): booking creation notified NOBODY — not the
      // vendor, not the owner — so 3 bookings created zero bell rows.
      // Both get the named notification (B-03 style: name in body + data).
      const _r16bcnP = await this.customerPersonOf(user.id);
      const _r16bcn = _r16bcnP.name;
      const _r16bkData = { bookingId: presented.id, customerId: user.id, customerName: _r16bcn, customerTitle: titledCustomerName(_r16bcnP.gender, _r16bcn) || null, merchantName: vendor.nameAr, vendorId: vendor.id, actionKind: 'booking_review' };
      await this.notify(vendor.ownerId, 'booking', 'حجز جديد', `حجز جديد من «${titledCustomerNameStandalone(_r16bcnP.gender, _r16bcn)}» ${presented.bookingNumber} — ${r.nameAr} بتاريخ ${presented.date} الساعة ${presented.startTime} بقيمة ${Number(presented.totalPrice)} جنيه`, _r16bkData);
      await this.notifyVendorTeamWithPerm(vendor, 'bookings.view', 'booking', 'حجز جديد', `حجز جديد من «${titledCustomerNameStandalone(_r16bcnP.gender, _r16bcn)}» ${presented.bookingNumber} — ${r.nameAr} بتاريخ ${presented.date} الساعة ${presented.startTime} في نشاط «${vendor.nameAr}» بقيمة ${Number(presented.totalPrice)} جنيه`, { bookingId: presented.id, customerId: user.id, customerName: _r16bcn, actionKind: 'booking_review' });
      await this.notifyAdmins('booking', 'حجز جديد', `حجز جديد من «${titledCustomerNameStandalone(_r16bcnP.gender, _r16bcn)}» ${presented.bookingNumber} — ${r.nameAr} بتاريخ ${presented.date} الساعة ${presented.startTime} بقيمة ${Number(presented.totalPrice)} جنيه — النشاط: «${vendor.nameAr}»`, _r16bkData, [vendor.ownerId]);
      // جولة إصلاح تدقيق الأدوار (F24): إنشاء الحجز حدثٌ للعميل أيضًا —
      // كان الإشعار يذهب للتاجر والمالك فقط (سبب فراغ مركز إشعارات
      // العميل بعد إنشاء حجزه). التأكيد التلقائي للحجز المجاني
      // (autoConfirmZeroAmountBooking) يُشعِر تأكيدًا مستقلًا — لا ازدواج.
      await this.notify(user.id, 'booking', 'تم استلام حجزك', `استلمنا حجزك ${presented.bookingNumber} — ${r.nameAr} بتاريخ ${presented.date} الساعة ${presented.startTime} بقيمة ${Number(presented.totalPrice)} جنيه`, { bookingId: presented.id, merchantName: vendor.nameAr, vendorId: vendor.id });
      return { ...this.presentBooking(presented, r, product), unitPrice };    } catch (e) {
      // MoneyWF audit (2026-12-14): a concurrent same-key replay
      // usually loses on the in-transaction slot-clash check (the
      // advisory lock serialised it after the winner committed),
      // not on the unique index — it was told «slot taken» about
      // its OWN booking. On ANY conflict with a key, the winner
      // (same content fingerprint as the entry replay check) IS
      // this intent's booking: return it.
      if (bkIdemKey && (e instanceof ConflictException
        || (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505'))) {
        const winner = await this.priorBookingByIdempotencyKey(user.id, bkIdemKey, (b) =>
          b.resourceId === dto.resourceId && String(b.date).slice(0, 10) === dto.date
          && (normalizeHHMM(dto.startTime) === b.startTime)
          && ((b.productId ?? null) === (dto.productId ?? null)))
          .catch(() => null);
        if (winner) return this.presentPriorBooking(winner);
      }
      if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
        throw new ConflictException('الموعد ده محجوز أصلًا — اختر وقت تاني');
      }
      throw e;
    }
  }

  /** Fix round 8 (service bookings) — POST /bookings/service. A priced
   *  service booked directly from a vendor's service product: the
   *  frontend's createSvcBooking was LOCAL-ONLY (no server endpoint at
   *  all — confirms went through a ticket to the vendor as a stopgap).
   *  This is a REAL Booking row (resourceId NULL, vendorId + productId
   *  set), so the existing prepaid flow applies unchanged: paymentStatus
   *  starts 'awaiting_payment_confirmation', the customer declares the
   *  transfer via POST /bookings/:id/mark-paid, the vendor confirms
   *  receipt via POST /bookings/:id/confirm-payment — and the row is
   *  visible in the customer's GET /bookings, the vendor's GET /bookings
   *  (vendorId path), GET /my-orders and GET /payments/mine. One hour
   *  per service (startTime + 60 min); no slot-conflict check — a
   *  service vendor takes several jobs a day and the product, not a
   *  room, is the scarce item. The studio meeting-appointment stays a
   *  ticket (no priced endpoint); the hall already has its priced
   *  resource. */
  /** R35 fix (D-43) — a service booking is a LESSON when its vendor
   *  is an education-category vendor. Only lessons get the conflict
   *  check + hours enforcement in createServiceBooking. */
  private async isLessonBooking(vendor: Vendor): Promise<boolean> {
    if (!vendor.categoryId) return false;
    const cat = await this.categories.findOne({ where: { id: vendor.categoryId } });
    return cat?.slug === 'education';
  }

  async createServiceBooking(user: AuthedUser, dto: CreateServiceBookingDto) {
    // Offline replay FIRST (same rule as createBooking): a landed
    // original already spent its quote — re-validating would 400.
    const svcIdemKey = this.normalizeIdempotencyKey(dto.idempotencyKey);
    if (svcIdemKey) {
      const slotStart = SERVICE_TIME_SLOTS[dto.timeSlot] ?? dto.timeSlot;
      const priorSvc = await this.priorBookingByIdempotencyKey(user.id, svcIdemKey, (b) =>
        b.vendorId === dto.vendorId && b.productId === dto.productId
        && String(b.date).slice(0, 10) === dto.date && b.startTime === slotStart);
      if (priorSvc) {
        return { ...(await this.presentPriorBooking(priorSvc)), vendorName: undefined, timeSlot: dto.timeSlot, quoteId: dto.quoteId ?? null };
      }
    }
    // Owner options (roles/permissions audit + verify 2026-12-15):
    // service bookings are bookings — bookings_new / pay_* gate them
    // exactly like createBooking, not only resource bookings.
    // Idempotent replay above is never gated.
    await assertOwnerOptionEnabled(this.config, 'bookings_new');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(dto.vendorId)) throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: dto.vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    if (vendor.status === 'suspended') throw new BadRequestException('النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي');
    // تجميد النشاط (أحمد 2026-12-11): لا استقبال طلبات/حجوزات جديدة.
    if (isActivityFrozen(vendor)) throw new BadRequestException(ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR);
    // Fix round 23 (X3): a PENDING vendor takes no service bookings
    // either — checkout is approved-vendors only.
    if (vendor.status !== 'approved') throw new BadRequestException('النشاط لسه مش معتمد');
    // أحمد 2026-12-09 (3 تعديلات + تعديل الصيانة — أقسام بلا دفع):
    // حجز خدمة لتاجر في قسم بلا دفع مرفوض (عقارات/وظائف/حكومية/
    // مبوبة/أخبار/سيارات بيعًا وصيانةً — «حتى الصيانة زيها برده»).
    // صيانة المنازل (home-services) مش في القايمة — حجزها مدفوع مقصود.
    // بوابات الأقسام: لا حجز خدمة في قسم معطّل برضه.
    const _svcCat = await assertVendorCategoryActive(vendor, this.categories);
    if (isNoPaymentCategorySlug(_svcCat.slug)) {
      throw new BadRequestException('هذا القسم بلا دفع داخل التطبيق — تواصل مباشرة مع صاحب النشاط');
    }
    // S4b — online-pay lock (3 fake-receipt strikes): a locked customer
    // cannot pay ONLINE, so he cannot book a vendor whose policy needs
    // online payment. A cash_full vendor takes NO online money — the
    // lock is irrelevant there (same exception as createBooking).
    const svcAccount = await this.users.findOne({ where: { id: user.id } });
    if (svcAccount?.onlinePayLocked && vendorPaymentMode(vendor) !== 'cash_full') {
      throw new ForbiddenException('الدفع أونلاين مقفول مؤقتًا على حسابك — الحجوزات دفع مسبق أونلاين بس، فمش هتقدر تحجز لحد ما الإدارة تراجع حسابك');
    }
    if (!dto.productId) throw new BadRequestException('اختر الخدمة اللي عاوز تحجزها');
    // R55: a non-UUID productId must 400 like an unknown product UUID here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(dto.productId)) throw new BadRequestException('المنتج غير موجود عند النشاط ده');
    const product = await this.products.findOne({ where: { id: dto.productId } });
    if (!product || product.vendorId !== vendor.id) {
      throw new BadRequestException('المنتج غير موجود عند النشاط ده');
    }
    // R35 (D-46): choosing a vendor quote — validate the quote and
    // price the booking at the QUOTED price, not the catalog price.
    // The request must still be quotable and belong to the chooser.
    let quote: ServiceRequestQuote | null = null;
    let quoteRequest: ServiceRequest | null = null;
    let quotedPrice: number | null = null;
    if (dto.quoteId) {
      // R55: a non-UUID quoteId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.quoteId)) throw new NotFoundException('عرض السعر غير موجود');
      quote = await this.svcQuotes.findOne({ where: { id: dto.quoteId } });
      if (!quote) throw new NotFoundException('عرض السعر غير موجود');
      if (quote.vendorId !== vendor.id || quote.productId !== product.id) {
        throw new BadRequestException('عرض السعر مش مطابق للنشاط والمنتج دول');
      }
      if (quote.status !== 'open') throw new BadRequestException('عرض السعر ده لم يعد مفتوحًا');
      quoteRequest = await this.svcRequests.findOne({ where: { id: quote.requestId } });
      if (!quoteRequest) throw new NotFoundException('طلب الخدمة غير موجود');
      if (quoteRequest.userId !== user.id) {
        throw new ForbiddenException('اختيار عرض السعر لصاحب الطلب بس');
      }
      if (!['open', 'accepted', 'assigned'].includes(quoteRequest.status)) {
        throw new BadRequestException(`ماينفعش تختار عرض سعر وطلبك حالته «${quoteRequest.status}»`);
      }
      quotedPrice = Number(quote.price);
    }
    await assertCreationMethod(this.config, dto.paymentMethod);
    // Owner options: pay_* pauses cover new service bookings too.
    await assertPaymentMethodOptionEnabled(this.config, dto.paymentMethod);
    // سياسة دفع التاجر (Ahmed 2026-12-08 20:24 + 20:29 — نفس قاعدة
    // createBooking): كله-كاش يرفض الأونلاين، وغيره يرفض الكاش.
    const svcMode = vendorPaymentMode(vendor);
    if (svcMode === 'cash_full') {
      if (dto.paymentMethod !== 'cash_on_delivery') {
        throw new BadRequestException('التاجر ده بيقبل الكاش بس — الدفع كاش عند الحضور');
      }
    } else if (dto.paymentMethod === 'cash_on_delivery' || dto.paymentMethod === 'cash_on_site') {
      throw new BadRequestException('الحجوزات دفع مقدّم بس — اختر طريقة دفع مباشرة');
    }
    if (!isRealDateStr(dto.date)) {
      throw new BadRequestException('تاريخ الحجز لازم يكون تاريخًا حقيقيًا بصيغة YYYY-MM-DD');
    }
    const startTime = SERVICE_TIME_SLOTS[dto.timeSlot]
      ?? (/^([01]\d|2[0-3]):[0-5]\d$/.test(dto.timeSlot) ? dto.timeSlot : null);
    if (!startTime) {
      throw new BadRequestException('الفترة لازم تكون صباحي أو بعد الظهر أو مسائي أو وقت بصيغة HH:MM');
    }
    // R3-D401: حجز الخدمة في الماضي كان يقبل 201 — نفس حارس
    // حجز المورد بتوقيت القاهرة (أمس وحتى 2020 يرفضان عربيًا).
    const svcPastErr = bookingPastError(dto.date, startTime, cairoTodayStr(), cairoNowMinutes());
    if (svcPastErr) throw new BadRequestException(svcPastErr);
    // R35 (D2) — a free service (price 0) owes nothing: no vendor
    // payment detail can be required for it. الكاش بلا رقم: تفاصيل
    // الدفع تُفحص للطرق الأونلاين بس (نمط createBooking نفسه).
    // Workflows audit (2026-12-14): zero-total must follow the price
    // actually charged — a chosen quote (>0) on a free catalog
    // service previously bypassed the vendor payment-detail check.
    const zeroTotalService = (quotedPrice ?? Number(product.price)) === 0;
    const isCashService = dto.paymentMethod === 'cash_on_delivery';
    const detail = zeroTotalService || isCashService || dto.paymentMethod === 'card_gateway' ? null : paymentDetailForMethod(dto.paymentMethod, vendor.paymentDetails, vendor.enabledPaymentMethods);
    if (!zeroTotalService && dto.paymentMethod === 'card_gateway' && !vendor.enabledPaymentMethods?.includes('card_gateway')) throw new BadRequestException('النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية');
    if (!zeroTotalService && !isCashService && dto.paymentMethod !== 'card_gateway' && !detail) throw new BadRequestException('النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية');
    if (!zeroTotalService && isCashService && !availablePaymentMethods(vendor.paymentDetails, vendor.enabledPaymentMethods).includes('cash_on_delivery')) {
      throw new BadRequestException('النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية');
    }
    const endTime = addMinutes(startTime, 60);
    // إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
    // موعد الخدمة/الدرس لازم يبقى جوه دوام التاجر وبرّه أي إجازة
    // (تاجر مظبطش دوام/إجازات خالص بيعدّي زي قبل كده).
    const _svcSlotOk = vendorSlotAvailable(vendor, dto.date, startTime, endTime);
    if (!_svcSlotOk.ok) throw new BadRequestException(_svcSlotOk.reasonAr ?? 'الموعد خارج مواعيد عمل المحل');
    // R35 fix (Sections item 24 / D-43) — LESSON bookings (education-
    // category vendors) DO get a conflict check + hours enforcement,
    // scoped to lessons only: other service bookings sharing this
    // endpoint (home services, car maintenance) keep the documented
    // no-conflict behaviour — a service vendor takes several jobs a
    // day. A teacher cannot be double-booked for the same hour.
    const isLesson = await this.isLessonBooking(vendor);
    if (isLesson) {
      const lessonRes = await this.resources.findOne({ where: { vendorId: vendor.id, type: 'lesson' } });
      if (lessonRes?.workingHours) {
        if (startTime < lessonRes.workingHours.from || endTime > lessonRes.workingHours.to) {
          throw new BadRequestException(`خارج مواعيد الدرس (${lessonRes.workingHours.from}–${lessonRes.workingHours.to})`);
        }
      }
    }
    // قرار منتج 3 — لقطة شروط عمولة التاجر وقت إنشاء حجز الخدمة
    // (نفس createBooking): تغيير النموذج/النسبة لاحقًا لا يرجّع
    // على الحجوزات القديمة.
    const svcGlobalPctRow = await this.config.findOne({ where: { key: GLOBAL_COMMISSION_RATE_KEY } })
      ?? await this.config.findOne({ where: { key: 'commission_global' } });
    // R1-D203/D301: حجز خدمة (بلا مورد تأجير) لا يستحق عمولة أبدًا
    // — منزلية/تعليم/صيانة وغيرها 0 مهما كانت النسبة المضبوطة.
    const _svcSnap = commissionSnapshotFor({
      eligible: false,
      model: vendor.revenueModel ?? 'subscription',
      storedPercent: Number(vendor.commissionPercent ?? 0),
      commissionExplicit: vendor.commissionExplicit,
      globalPct: parseGlobalCommissionRate(svcGlobalPctRow?.value),
      trialActive: (vendor as any).activationState === 'trial' && (!(vendor as any).trialEndsAt || String((vendor as any).trialEndsAt).slice(0, 10) >= dayStr(new Date())!),
    });
    const svcSnapRate = _svcSnap.rate;
    const svcSnapAccrues = _svcSnap.accrues;
    const row = {
      bookingNumber: orderNumber('BK'),
      userId: user.id, resourceId: null, vendorId: vendor.id,
      productId: product.id, date: dto.date, startTime, endTime,
      hoursCount: 1, totalPrice: quotedPrice ?? Number(product.price), depositPaid: 0,
      // سياسة الدفع (لقطة — نفس createBooking): حجوزات الخدمة بلا
      // مورد، فعربون التاجر يسري عليها في التقسيم.
      paymentMode: svcMode,
      commissionRateSnapshot: svcSnapRate,
      commissionAccruesSnapshot: svcSnapAccrues,
      balanceMethod: balanceMethodForMode(svcMode),
      vendorDepositAmount: isSplitPaymentMode(svcMode) ? cappedDepositAmount(vendor.depositAmount ?? 0, quotedPrice ?? Number(product.price)) || null : null,
      status: (svcMode === 'cash_full' ? 'confirmed' : 'awaiting_payment_confirmation') as 'confirmed' | 'awaiting_payment_confirmation',
      paymentMethod: dto.paymentMethod,
      paymentStatus: (svcMode === 'cash_full' ? 'pending_cod' : 'awaiting_payment_confirmation') as 'pending_cod' | 'awaiting_payment_confirmation',
      vendorPaymentDetail: detail,
      // S4b — snapshot the vendor's payment details at booking creation
      // (same as createOrder/createBooking): if the vendor changes his
      // numbers afterwards, the customer sees a clear warning.
      payDetailsSnapshot: { details: vendor.paymentDetails ?? {}, enabled: vendor.enabledPaymentMethods ?? null },
      notes: dto.notes,
    };
    // أحمد 2026-12-09 (3 تعديلات): قفل المعلم الصلب بقى فحص سعة —
    // المعلم (كمورّد دروس) يقدر يحدد عدد الحجوزات لكل نص ساعة
    // ولكل ساعة (مثال: درس جماعي)؛ الافتراضي 1 زي قبل.
    const lessonResForCap = isLesson
      ? await this.resources.findOne({ where: { vendorId: vendor.id, type: 'lesson' } })
      : null;
    const lessonCap = lessonResForCap ? resourceCapacity(lessonResForCap) : { half: 1, hour: 1 };
    let created: Booking;
    try {
    // Workflows rerun (2026-12-14): a chosen quote also rides the
    // transaction — its claim must commit atomically with the
    // booking (see below), never as a plain save afterwards.
    created = (isLesson || svcIdemKey || quote)
      ? await this.ds.transaction(async (tx) => {
          // Serialise concurrent lesson bookings for this vendor+date.
          // Concurrency audit 2026-12-15: lock/read the neighbouring
          // days too (ordered, like resource bookings) — a 23:30
          // lesson spills past midnight and must clash with a 00:00
          // lesson next day, which a same-date-only check missed.
          for (const d of [shiftDateStr(dto.date, -1), dto.date, shiftDateStr(dto.date, 1)]) {
            await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`lesson:${vendor.id}:${d}`]);
          }
          const live: Array<Booking & { startMin: number; endMin: number }> = [];
          for (const off of [-1, 0, 1]) {
            const rows = await tx.find(Booking, {
              where: { vendorId: vendor.id, date: shiftDateStr(dto.date, off), status: In(['confirmed', 'awaiting_payment_confirmation']) },
            });
            live.push(...rows.map((b) => ({ ...b, ...bookingInterval(b, off) })));
          }
          const sMin = minutesOf(startTime);
          const eMinRaw = minutesOf(endTime);
          const eMin = eMinRaw <= sMin ? eMinRaw + 1440 : eMinRaw;
          // Capacity is a LESSON rule only — a keyed non-lesson
          // service booking rides this transaction solely so the
          // booking + idempotency record commit atomically.
          if (isLesson && !capacityAllows(live, sMin, eMin, lessonCap.half, lessonCap.hour)) {
            throw new ConflictException(
              lessonCap.half === 1 && lessonCap.hour === 1
                ? 'وقت الدرس ده محجوز أصلًا عند المدرّس ده — اختر وقت تاني'
                : {
                    statusCode: 409,
                    message: 'وقت الدرس ده مكتمل — وصل للعدد المسموح من الحجوزات، اختر وقتًا آخر',
                    error: 'Conflict',
                    reason: 'lesson_capacity_reached',
                    maxBookingsPerHalfHour: lessonCap.half,
                    maxBookingsPerHour: lessonCap.hour,
                  },
            );
          }
          // Workflows rerun (2026-12-14): claim the quote and its
          // request conditionally INSIDE this transaction. Before,
          // both were plain-saved after the booking landed: two
          // concurrent chooses (different/no idempotency keys) both
          // read the quote 'open', both created bookings at the
          // quoted price, and the request's bookingId was
          // last-writer-wins; a request cancelled meanwhile was
          // silently resurrected to 'confirmed' by the full-entity
          // save. Now exactly one choose commits; the loser rolls
          // back its booking and gets an Arabic 409.
          if (quote && quoteRequest) {
            const qClaim = await tx.update(ServiceRequestQuote,
              { id: quote.id, status: 'open' }, { status: 'chosen' });
            if (!qClaim.affected) {
              throw new ConflictException('عرض السعر ده اتختار أو اتقفل خلاص — حدّث الصفحة وحاول مرة أخرى');
            }
            const rClaim = await tx.update(ServiceRequest,
              { id: quoteRequest.id, status: In(['open', 'accepted', 'assigned']) },
              { status: 'confirmed' });
            if (!rClaim.affected) {
              throw new ConflictException('طلب الخدمة ده اتحسم خلاص — حدّث الصفحة وحاول مرة أخرى');
            }
          }
          const b = tx.create(Booking, isLesson ? { ...row, resourceType: 'lesson' } : row);
          await tx.save(b);
          if (quote && quoteRequest) {
            await tx.update(ServiceRequest, { id: quoteRequest.id }, { bookingId: b.id });
          }
          if (svcIdemKey) {
            await tx.save(tx.create(PaymentConfirmation, {
              kind: 'booking_create', orderId: b.id,
              idempotencyKey: svcIdemKey, actorId: user.id, amount: Number(b.totalPrice),
            }));
          }
          return b;
        })
      : await this.bookings.save(this.bookings.create(row));
    } catch (e) {
      // MoneyWF audit: same-key concurrent replay can lose on the
      // lesson-capacity / quote-claim ConflictException, not only
      // on 23505 — return the winner booking either way (content
      // fingerprint: same vendor/product/date/start).
      if (svcIdemKey && (e instanceof ConflictException
        || (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505'))) {
        const winner = await this.priorBookingByIdempotencyKey(user.id, svcIdemKey, (b) =>
          b.vendorId === vendor.id && b.productId === product.id
          && String(b.date).slice(0, 10) === dto.date && b.startTime === startTime)
          .catch(() => null);
        if (winner) {
          return { ...(await this.presentPriorBooking(winner)), timeSlot: dto.timeSlot, quoteId: dto.quoteId ?? null };
        }
      }
      throw e;
    }
    // R35 (D2) — a free service owes nothing: auto-confirm at creation,
    // mirroring the order path, instead of leaving it awaiting a
    // receipt that can never exist.
    if (Number(created.totalPrice) === 0) {
      created = await this.autoConfirmZeroAmountBooking(created, vendor, user);
    }    // Fix round 16 (R-33): service bookings notified nobody either.
    const _r16sbcnP = await this.customerPersonOf(user.id);
    const _r16sbcn = _r16sbcnP.name;
    const _r16sbData = { bookingId: created.id, customerId: user.id, customerName: _r16sbcn, customerTitle: titledCustomerName(_r16sbcnP.gender, _r16sbcn) || null, merchantName: vendor.nameAr, vendorId: vendor.id, actionKind: 'booking_review' };
    await this.notify(vendor.ownerId, 'booking', 'حجز خدمة جديد', `حجز خدمة جديد من «${titledCustomerNameStandalone(_r16sbcnP.gender, _r16sbcn)}» ${created.bookingNumber} — ${product.nameAr} بتاريخ ${created.date} الساعة ${created.startTime} بقيمة ${Number(created.totalPrice)} جنيه`, _r16sbData);
    await this.notifyVendorTeamWithPerm(vendor, 'bookings.view', 'booking', 'حجز خدمة جديد', `حجز خدمة جديد من «${titledCustomerNameStandalone(_r16sbcnP.gender, _r16sbcn)}» ${created.bookingNumber} — ${product.nameAr} بتاريخ ${created.date} الساعة ${created.startTime} في نشاط «${vendor.nameAr}» بقيمة ${Number(created.totalPrice)} جنيه`, { bookingId: created.id, customerId: user.id, customerName: _r16sbcn, actionKind: 'booking_review' });
    await this.notifyAdmins('booking', 'حجز خدمة جديد', `حجز خدمة جديد من «${titledCustomerNameStandalone(_r16sbcnP.gender, _r16sbcn)}» ${created.bookingNumber} — ${product.nameAr} بتاريخ ${created.date} الساعة ${created.startTime} بقيمة ${Number(created.totalPrice)} جنيه — النشاط: «${vendor.nameAr}»`, _r16sbData, [vendor.ownerId]);
    // جولة إصلاح تدقيق الأدوار (F24): إنشاء حجز الخدمة حدثٌ للعميل أيضًا.
    await this.notify(user.id, 'booking', 'تم استلام حجزك', `استلمنا حجزك ${created.bookingNumber} — ${product.nameAr} بتاريخ ${created.date} الساعة ${created.startTime} بقيمة ${Number(created.totalPrice)} جنيه`, { bookingId: created.id, merchantName: vendor.nameAr, vendorId: vendor.id });
    // R35 (D-46): a chosen quote closes the loop — claimed
    // atomically inside the booking transaction above (workflows
    // rerun 2026-12-14); nothing left to save here.
    return {
      ...this.presentBooking(created, null, product),
      unitPrice: quotedPrice ?? Number(product.price),
      vendorName: vendor.nameAr,
      timeSlot: dto.timeSlot,
      quoteId: quote?.id ?? null,
    };
  }

  async listBookings(user: AuthedUser, page?: { limit?: unknown; offset?: unknown }) {
    const { take, skip } = this.listPage(page?.limit, page?.offset);
    if (user.role === 'admin') {
      return this.presentBookings(await this.bookings.find({ order: { createdAt: 'DESC' }, take, skip }));
    }
    // F16: موظف منصة بلا نطاق يحمل bookings.view يقرأ حجوزات المنصة
    // كلها (انظر unscopedStaffMayReadAll) — نفس قاعدة listOrders أعلاه.
    if (await this.unscopedStaffMayReadAll(user, 'bookings.view')) {
      return this.presentBookings(await this.bookings.find({ order: { createdAt: 'DESC' }, take, skip }));
    }
    // R35 — role-column free: a courier-role user who owns a business
    // sees that business's bookings (and a scoped employee sees his
    // scope vendor's). The vendor's OWN customer bookings ride along
    // too — roles are NOT exclusive.
    const vIds = await this.readableVendorIds(user, 'bookings.view');
    const res = vIds.length
      ? await this.resources.find({ where: vIds.map((id) => ({ vendorId: id })) })
      : [];
    const ids = res.map((r) => r.id);
    // F32-bookings — orphan leg: a booking whose resource was deleted
    // (vendorId NULL on a legacy row) still names its vendor through
    // its product, so the vendor's list must include it.
    const prodIds = vIds.length
      ? (await this.products.find({ where: vIds.map((id) => ({ vendorId: id })) })).map((p) => p.id)
      : [];
    // Fix round 8 — service bookings have no resource: the vendor sees
    // them through the booking's vendorId (his own businesses), not
    // through a resource id.
    const where: Record<string, unknown>[] = [
      ...ids.map((id) => ({ resourceId: id })),
      ...vIds.map((id) => ({ vendorId: id })),
      ...(prodIds.length ? [{ productId: In(prodIds) }] : []),
      { userId: user.id },
    ];
    const rows = await this.bookings.find({ where, order: { createdAt: 'DESC' }, take, skip });
    const visible: Booking[] = [];
    for (const b of rows) {
      if (b.userId === user.id) { visible.push(b); continue; }
      const bVendorId = b.vendorId
        ?? res.find((r) => r.id === b.resourceId)?.vendorId ?? null;
      if (bVendorId && await this.teamScopeDeniesResource(
        user.id, bVendorId, 'bookings.view', b.resourceId)) continue;
      visible.push(b);
    }
    return this.presentBookings(visible);
  }

  /** Fix round 10 (W20-B2) — GET /bookings/mine: the caller's OWN
   *  bookings as a customer, for EVERY role. */
  async listMyBookings(user: AuthedUser, page?: { limit?: unknown; offset?: unknown }) {
    const { take, skip } = this.listPage(page?.limit, page?.offset);
    return this.presentBookings(await this.bookings.find({ where: { userId: user.id }, order: { createdAt: 'DESC' }, take, skip }));
  }

  /** Fix round 8 (D3/N8) — the customer's «مدفوعاتي» tab reads THIS.
   *  Payment operations derived from the customer's own PAID bookings
   *  (amount, method, vendor, date, booking code) + PAID orders. A
   *  booking counts once its paymentStatus is 'paid' — i.e. the vendor
   *  confirmed receipt (R35 fix S9-D12: a customer declaration via
   *  mark-paid now leaves 'receipt_submitted' and is NOT paid); the
   *  date is paidAt (stamped by the vendor confirm), falling back to
   *  updatedAt for rows paid before round 8 added the column. An order
   *  counts once its paymentStatus is 'paid' (vendor confirm-payment).
   *  Refunded rows are excluded (paymentStatus 'refunded'). Sorted
   *  newest first. */
  async listMyPayments(user: AuthedUser) {
    const [bookings, orders] = await Promise.all([
      this.bookings.find({ where: { userId: user.id, paymentStatus: 'paid' }, order: { createdAt: 'DESC' } }),
      this.orders.find({ where: { userId: user.id, paymentStatus: 'paid' }, order: { createdAt: 'DESC' } }),
    ]);
    return this.paymentRows(bookings, orders, false);
  }

  /** Fix round 18 (B-02) — the VENDOR's received payments: paid orders
   *  + paid bookings of ONE vendor, newest first, in the exact
   *  listMyPayments row shape plus `customerName` (the buyer's full
   *  name — the vendor tab renders «المستخدم: …» from it).
   *  400 vendorId missing · 404 unknown vendor · 403 not your vendor
   *  (a caller who owns no vendor at all is 403 too). The owner reads
   *  any vendor. A vendor with no paid rows gets [] (not 404). */
  async listVendorPayments(user: AuthedUser, vendorId?: string) {
    if (!vendorId || !vendorId.trim()) throw new BadRequestException('حدّد النشاط الأول');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (user.role !== 'admin') {
      const mine = await this.vendors.find({ where: { ownerId: user.id } });
      // فكرة 1: موظف بصلاحية payments.view الصريحة عند النشاط ده.
      if (!mine.some((x) => x.id === vendorId)
        && !(await this.teamMemberHasPerm(user.id, vendorId, 'payments.view'))
        && !(await this.employeeMayReadVendor(user, vendorId, 'payments.view'))) {
        throw new ForbiddenException('النشاط ده مش بتاعك');
      }
    }
    // Resource bookings carry vendorId NULL — their vendor is the
    // resource's vendor. Both legs are paid-only, same as listMyPayments.
    // F32-bookings — orphan leg: a paid booking whose resource was
    // deleted (vendorId NULL on a legacy row) still names its vendor
    // through its product.
    const vendorResources = await this.resources.find({ where: { vendorId } });
    const resIds = vendorResources.map((r) => r.id);
    const vendorProducts = await this.products.find({ where: { vendorId } });
    const prodIds = vendorProducts.map((p) => p.id);
    const [bookings, orders] = await Promise.all([
      this.bookings.find({
        where: [
          { vendorId, paymentStatus: 'paid' },
          ...(resIds.length ? [{ resourceId: In(resIds), paymentStatus: 'paid' as const }] : []),
          ...(prodIds.length ? [{ productId: In(prodIds), paymentStatus: 'paid' as const }] : []),
        ],
        order: { createdAt: 'DESC' },
      }),
      this.orders.find({ where: { vendorId, paymentStatus: 'paid' }, order: { createdAt: 'DESC' } }),
    ]);
    const seen = new Set<string>();
    let uniqBookings = bookings.filter((b) => (seen.has(b.id) ? false : (seen.add(b.id), true)));
    let visibleOrders = orders;
    // Clinic scope: payments.view scoped to named doctors narrows
    // booking payments to those doctors; order payments (no
    // resource) are excluded for a named-scope secretary.
    const narrowScopes = await this.teamScopeNarrows(user, v, 'payments.view');
    if (narrowScopes) {
      uniqBookings = uniqBookings.filter((b) =>
        resourceScopeAllows(narrowScopes, 'payments.view', b.resourceId));
      visibleOrders = [];
    }
    return this.paymentRows(uniqBookings, visibleOrders, true);
  }

  /** Shared row builder for listMyPayments / listVendorPayments — one
   *  shape, one amount semantics (order `amount` = online total
   *  excluding the delivery fee, which is cash on delivery; booking
   *  `amount` = totalPrice). `withCustomer` adds `customerName` (the
   *  buyer's full name, null when the user row is gone); /payments/mine
   *  rows do NOT carry it, so the join is part of the vendor endpoint
   *  only — listMyPayments output is byte-identical to before. */
  private async paymentRows(bookings: Booking[], orders: Order[], withCustomer: boolean) {
    // Fix round 8 — service bookings have resourceId NULL: filter them
    // out of the resource batch and resolve their vendor/title from the
    // booking's own vendorId / product instead.
    const resIds = [...new Set(bookings.map((b) => b.resourceId).filter((x): x is string => !!x))];
    const resources = resIds.length
      ? await this.resources.find({ where: resIds.map((id) => ({ id })) })
      : [];
    const resById = new Map(resources.map((r) => [r.id, r]));
    const pIds = [...new Set(bookings.map((b) => b.productId).filter((x): x is string => !!x))];
    const prodRows = pIds.length ? await this.products.find({ where: pIds.map((id) => ({ id })) }) : [];
    const prodById = new Map(prodRows.map((p) => [p.id, p]));
    const vIds = [...new Set([
      ...orders.map((o) => o.vendorId).filter((x): x is string => !!x),
      ...resources.map((r) => r.vendorId),
      ...bookings.map((b) => b.vendorId).filter((x): x is string => !!x),
    ])];
    const vendorRows = vIds.length ? await this.vendors.find({ where: vIds.map((id) => ({ id })) }) : [];
    const vById = new Map(vendorRows.map((v) => [v.id, v]));
    // Fix round 18 (B-02) — the buyer behind each row, only when the
    // caller asked for it (the vendor endpoint). One batch lookup.
    const uIds = withCustomer
      ? [...new Set([...bookings.map((b) => b.userId), ...orders.map((o) => o.userId)])]
      : [];
    const buyerRows = uIds.length ? await this.users.find({ where: uIds.map((id) => ({ id })) }) : [];
    const buyerById = new Map(buyerRows.map((u) => [u.id, u.fullName ?? null]));
    const rows: Record<string, unknown>[] = [];
    for (const b of bookings) {
      const r = b.resourceId ? resById.get(b.resourceId) : undefined;
      const p = b.productId ? prodById.get(b.productId) : undefined;
      const vId = b.vendorId ?? r?.vendorId ?? null;
      const v = vId ? vById.get(vId) : undefined;
      rows.push({
        kind: 'booking', id: b.id, code: b.bookingNumber,
        title: r?.nameAr ?? p?.nameAr ?? 'حجز',
        amount: Number(b.totalPrice), method: b.paymentMethod,
        vendorId: vId, vendorName: v?.nameAr ?? null,
        ...(withCustomer ? { customerName: buyerById.get(b.userId) ?? null } : {}),
        date: (b.paidAt ?? b.updatedAt)?.toISOString?.() ?? b.updatedAt,
        paidAt: b.paidAt ?? null,
        // Fix round 14 — the receipt behind this payment (null when the
        // payment was confirmed without a receipt, e.g. legacy paths).
        receiptNumber: b.receiptNumber ?? null,
        receiptMethod: b.receiptMethod ?? null,
        receiptStatus: b.receiptStatus ?? null,
      });
    }
    for (const o of orders) {
      const v = vById.get(o.vendorId ?? '');
      const cashFee = Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0);
      rows.push({
        kind: 'order', id: o.id, code: o.orderNumber,
        title: `طلب ${o.orderNumber}`,
        // Fix round 14: `amount` is the merchant money paid online
        // (total excludes the delivery fee); the fee is cash on
        // delivery and never appears in the online amount.
        amount: Number(o.total), method: o.paymentMethod,
        deliveryFee: Number(o.deliveryFee), cashOnDeliveryFee: cashFee,
        cashOnDeliveryMessageAr: cashFee > 0
          ? `ادفع للمندوب ${cashFee} جنيه عند الاستلام`
          : null,
        vendorId: o.vendorId, vendorName: v?.nameAr ?? null,
        ...(withCustomer ? { customerName: buyerById.get(o.userId) ?? null } : {}),
        date: (o.paidAt ?? o.updatedAt)?.toISOString?.() ?? o.updatedAt,
        paidAt: o.paidAt ?? null,
        // Fix round 14 — the receipt behind this payment (null when the
        // payment was confirmed without a receipt, e.g. legacy paths).
        receiptNumber: o.receiptNumber ?? null,
        receiptMethod: o.receiptMethod ?? null,
        receiptStatus: o.receiptStatus ?? null,
      });
    }
    rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return rows;
  }

  /** Single booking read — same scoping as listBookings. R35: the
   *  blanket employee bypass is gone (see getOrder); an employee reads
   *  a booking only when his effective permissions include
   *  bookings.view AND his scopeVendorId is the booking's vendor. The
   *  vendor-owner check is role-column free (roles are non-exclusive):
   *  a courier-role user who owns the business reads its bookings. */
  async getBooking(id: string, user: AuthedUser) {
    // Fix round 10 (W20-B2): same UUID guard as getOrder — GET
    // /bookings/mine was swallowed by the :id route and 500'd on the
    // uuid cast for every customer.
    if (!UUID_RE.test(id)) throw new NotFoundException('الحجز غير موجود');
    const b = await this.bookings.findOne({ where: { id } });
    if (!b) throw new NotFoundException('الحجز غير موجود');
    if (user.role === 'admin') return this.presentBookingLoaded(b);
    // Fix round 10 — roles are NOT exclusive: the booking's owner may
    // read his own booking whatever his current role is (a customer
    // promoted to vendor must not lose his own bookings — same as
    // getOrder above, which already allowed the owner for every role).
    if (b.userId === user.id) return this.presentBookingLoaded(b);
    const vendorId = await this.vendorIdForBooking(b);
    if (vendorId) {
      const mine = await this.vendors.findOne({ where: { id: vendorId } });
      if (mine && mine.ownerId === user.id) return this.presentBookingLoaded(b);
      if (await this.employeeMayReadVendor(user, vendorId, 'bookings.view')
        && !(await this.teamScopeDeniesResource(user.id, vendorId, 'bookings.view', b.resourceId))) {
        return this.presentBookingLoaded(b);
      }
    }
    throw new ForbiddenException('الحجز ده مش بتاعك');
  }

  /** Fix round 8 (service bookings) — the booked vendor of ANY booking:
   *  the row's vendorId when set (service bookings), else the resource's
   *  vendor (resource bookings). Null when neither resolves.
   *  F32-bookings — orphan fallback: the resource is gone (deleted
   *  after its bookings were cancelled) but a booked product survives
   *  (field-hour product, service product) and names its vendor. */
  private async vendorIdForBooking(b: Booking): Promise<string | null> {
    if (b.vendorId) return b.vendorId;
    if (b.resourceId) {
      const r = await this.resources.findOne({ where: { id: b.resourceId } });
      if (r?.vendorId) return r.vendorId;
    }
    if (b.productId) {
      const p = await this.products.findOne({ where: { id: b.productId } });
      if (p?.vendorId) return p.vendorId;
    }
    return null;
  }

  // ---------------- EMERGENCY RESCHEDULE (Ahmed 2026-12-09) ----------------
  /** إعادة جدولة مواعيد العملاء عند إجازة طارئة: التاجر يحدد إغلاق
   *  طارئ (POST /vendors/:id/emergency-closure)، وبعدين بيشوف هنا
   *  كل المواعيد المتأثرة في الفترة وينقلها لمواعيد جديدة، والعميل
   *  بيتبلغ بالموعد الجديد. الصلاحية: المالك أي تاجر؛ التاجر تاجره
   *  هو بس؛ الموظف حسب صلاحية 'bookings.reschedule' الممنوحة من
   *  المالك (القايمة نفسها بصلاحية القراءة 'bookings.view'). */
  private async assertRescheduleScope(user: AuthedUser, vendorId: string, resourceId?: string | null): Promise<void> {
    if (!UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (user.role === 'admin') return;
    // تجميد النشاط: إعادة جدولة التاجر/فريقه كتابة نشاط؛ موظف
    // المنصة المخوّل مستثنى.
    if (v.ownerId === user.id
      || await this.teamMemberHasPermForResource(user.id, vendorId, 'bookings.reschedule', resourceId)) {
      assertActivityNotFrozen(v);
      return;
    }
    // A scoped team row narrows even the platform-employee fallback:
    // secretary scoped to doctor A never reaches doctor B via any path.
    if (await this.teamScopeDeniesResource(user.id, vendorId, 'bookings.reschedule', resourceId)) {
      throw new ForbiddenException('الحجز ده خارج نطاق الأطباء/الموارد المخوّل لك');
    }
    if (await this.employeeMayActOnVendor(user, vendorId, 'bookings.reschedule')) return;
    throw new ForbiddenException('إعادة جدولة المواعيد لصاحب النشاط أو موظف مخوّل بس');
  }

  /** قايمة المواعيد المتأثرة بإغلاق طارئ في [from, to] (شامل
   *  الطرفين): حجوزات حيّة (confirmed / awaiting_payment_confirmation
   *  — دكتور، ملعب، درس، خدمة، قاعة، طاولة، أماكن ألعاب) + طلبات
   *  معاينة حيّة (pending / confirmed). مرتبة بالتاريخ ثم الوقت.
   *  كل سطر فيه نوع الحجز واسمه ورقمه وبيانات العميل وموعدها القديم
   *  — عشان التاجر يختار الموعد الجديد لكل واحد. */
  async listAffectedAppointments(user: AuthedUser, vendorId: string, from: string, to: string, resourceId?: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
      throw new BadRequestException('تاريخ البدء والنهاية إجباريين بصيغة YYYY-MM-DD والبدء قبل النهاية أو يساويها');
    }
    if (!UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const allowed = user.role === 'admin' || v.ownerId === user.id
      || (await this.employeeMayReadVendor(user, vendorId, 'bookings.view'));
    if (!allowed) throw new ForbiddenException('عرض المواعيد المتأثرة لصاحب النشاط أو موظف مخوّل بس');
    if (resourceId && !UUID_RE.test(resourceId)) throw new NotFoundException('المورد غير موجود');
    const liveStatuses = ['confirmed', 'awaiting_payment_confirmation'] as const;
    const live = await this.bookings.find({
      where: { vendorId, date: Between(from, to), status: In([...liveStatuses]) },
      order: { date: 'ASC', startTime: 'ASC' },
    });
    // حجوزات الموارد: vendorId بتاع الصف قد يكون فاضي لصفوف قديمة
    // (orphan) — المورد بتاعها هو اللي يربطها بالتاجر.
    const vendorResources = await this.resources.find({ where: { vendorId } });
    if (resourceId && !vendorResources.some((r) => r.id === resourceId)) {
      throw new NotFoundException('المورد غير موجود عند النشاط ده');
    }
    const resourceIds = vendorResources
      .filter((r) => !resourceId || r.id === resourceId).map((r) => r.id);
    const resourceBookings = resourceIds.length ? await this.bookings.find({
      where: { resourceId: In(resourceIds), date: Between(from, to), status: In([...liveStatuses]) },
      order: { date: 'ASC', startTime: 'ASC' },
    }) : [];
    const seen = new Set(live.map((b) => b.id));
    const all = [...live, ...resourceBookings.filter((b) => !seen.has(b.id))];
    all.sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
    const scopedAll: Booking[] = [];
    for (const b of all) {
      if (resourceId && b.resourceId !== resourceId) continue;
      if (v.ownerId !== user.id && user.role !== 'admin'
        && await this.teamScopeDeniesResource(user.id, vendorId, 'bookings.view', b.resourceId)) continue;
      scopedAll.push(b);
    }
    const resourcesById = new Map(vendorResources.map((r) => [r.id, r]));
    const customerIds = [...new Set(scopedAll.map((b) => b.userId))];
    const customers = new Map((customerIds.length
      ? await this.users.find({ where: customerIds.map((id) => ({ id })) })
      : []).map((u) => [u.id, u]));
    const viewing = await this.viewingRequests.find({
      where: { vendorId, date: Between(from, to), status: In(['pending', 'confirmed']) },
      order: { date: 'ASC', startTime: 'ASC' },
    });
    const viewingResourceIds = [...new Set(viewing.map((x) => x.resourceId).filter((x): x is string => !!x))];
    const viewingResources = new Map((viewingResourceIds.length
      ? await this.resources.find({ where: { id: In(viewingResourceIds) } })
      : []).map((r) => [r.id, r]));
    const viewingCustomerIds = [...new Set(viewing.map((x) => x.userId))];
    const viewingCustomers = new Map((viewingCustomerIds.length
      ? await this.users.find({ where: viewingCustomerIds.map((id) => ({ id })) })
      : []).map((u) => [u.id, u]));
    const isLessonVendor = await this.isLessonBooking(v);
    const kindAr = (r: BookableResource | undefined, b: Booking): string => {
      if (b.resourceId) return { field: 'ملعب', doctor: 'كشف طبيب', hall: 'قاعة', table: 'طاولة', lesson: 'درس', outings: 'مكان ألعاب' }[r?.type ?? ''] ?? 'حجز';
      return isLessonVendor ? 'درس' : 'خدمة';
    };
    const bookings = scopedAll.map((b) => {
      const r = b.resourceId ? resourcesById.get(b.resourceId) : undefined;
      const c = customers.get(b.userId);
      return {
        kind: 'booking' as const, id: b.id, bookingNumber: b.bookingNumber,
        kindAr: kindAr(r, b), resourceName: r?.nameAr ?? null,
        date: b.date, startTime: b.startTime, endTime: b.endTime ?? null,
        hoursCount: b.hoursCount ?? null,
        customerId: b.userId, customerName: c?.fullName ?? null,
        customerPhone: c?.phone ?? null,
        status: b.status, paymentStatus: b.paymentStatus,
        totalPrice: Number(b.totalPrice), vendorId, resourceId: b.resourceId ?? null,
      };
    });
    const viewings = viewing.filter((x) => !resourceId || x.resourceId === resourceId).map((x) => {
      const c = viewingCustomers.get(x.userId);
      const r = x.resourceId ? viewingResources.get(x.resourceId) : undefined;
      return {
        kind: 'viewing' as const, id: x.id, requestNumber: x.requestNumber,
        kindAr: x.purpose === 'meeting' ? 'اجتماع' : 'معاينة',
        resourceName: r?.nameAr ?? null,
        date: x.date, startTime: x.startTime, endTime: x.endTime,
        hoursCount: null as number | null,
        customerId: x.userId, customerName: c?.fullName ?? null,
        customerPhone: c?.phone ?? null,
        status: x.status, paymentStatus: null as string | null,
        totalPrice: null as number | null, vendorId,
      };
    });
    const items = [...bookings, ...viewings];
    items.sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
    return { vendorId, vendorName: v.nameAr, from, to, count: items.length, items };
  }

  /** نقل حجز واحد لموعد جديد (تاريخ + وقت بداية). السعر الإجمالي
   *  وعدد الساعات مبيتغيروش أبدًا عند النقل: السعر اتفق عليه وقت
   *  الحجز، وأي إيصال معلّق مربوط بالمبلغ القديم (قاعدة المبلغ
   *  المطابق S4) — لو السعر لازم يتغير، التاجر يلغي ويحجز من جديد.
   *  الفحص: الموعد الجديد لازم يبقى في المستقبل، وجوه دوام التاجر
   *  وبرّه إجازاته، وجوه ساعات المورد/الطبيب، ومش متعارض مع حجز
   *  تاني (منع الحجز المزدوج للملاعب والقاعات والدروس؛ وسعة التاجر
   *  لباقي الأنواع — لما تتوفر). بعد الحفظ: تدقيق + إشعار للعميل
   *  (قديم ← جديد) وللتاجر لو الناقل مش هو. */
  async rescheduleBooking(id: string, user: AuthedUser, body: { date?: string; startTime?: string; timeSlot?: string; reason?: string }) {
    if (!UUID_RE.test(id)) throw new NotFoundException('الحجز غير موجود');
    const b = await this.bookings.findOne({ where: { id } });
    if (!b) throw new NotFoundException('الحجز غير موجود');
    const vendorId = await this.vendorIdForBooking(b);
    if (!vendorId) throw new BadRequestException('الحجز ده ملوش نشاط يعيد جدولته');
    await this.assertRescheduleScope(user, vendorId, b.resourceId);
    if (!['confirmed', 'awaiting_payment_confirmation'].includes(b.status)) {
      throw new BadRequestException('إعادة الجدولة لحجز نشط بس (مؤكد أو مستني الدفع)');
    }
    if (isRecoveryOpen(b.emergencyRecovery)) {
      throw new ConflictException(
        `الحجز ${b.bookingNumber} متأثر بطارئ ومستني اختيار العميل — مايتنقلش من غير موافقته`);
    }
    const newDate = body.date ?? b.date;
    const newStart = body.startTime
      ?? (body.timeSlot
        ? (SERVICE_TIME_SLOTS[body.timeSlot] ?? (/^([01]\d|2[0-3]):[0-5]\d$/.test(body.timeSlot) ? body.timeSlot : null))
        : null)
      ?? b.startTime;
    if (!newStart) throw new BadRequestException('الفترة لازم تكون صباحي أو بعد الظهر أو مسائي أو وقت بصيغة HH:MM');
    const prepared = await this.prepareReschedule(b, vendorId, newDate, newStart);
    const updated = await this.ds.transaction(async (tx) =>
      this.applyRescheduleInTx(tx, prepared.b, prepared.vendor, prepared.r, prepared.lessonRes, prepared.newDate, prepared.newStart, prepared.newEnd, prepared.durationMins, prepared.isLesson));
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'booking.rescheduled', resourceType: 'booking',
      resourceId: b.id, details: { bookingNumber: b.bookingNumber, vendorId, resourceId: b.resourceId ?? null, reason: body.reason?.slice(0, 500) ?? null, oldDate: prepared.oldDate, oldStartTime: prepared.oldStart, newDate: prepared.newDate, newStartTime: prepared.newStart },
    }));
    await this.notifyRescheduled(prepared, user, vendorId, body.reason);
    return this.presentBookingLoaded(updated);
  }

  /** نقل جماعي لنفس التاجر في طلب واحد — كل النقلات بتنجح مع بعض
   *  أو بتفشل كلها (معاملة واحدة)، وكل عميل اتنقل بيتبلغ بموعدها
   *  الجديد. أي نقلة فاشلة بترجع 409/400 باسم رقم الحجز بتاعها،
   *  ومفيش حاجة بتتحفظ. */
  async rescheduleBatch(user: AuthedUser, body: { vendorId?: string; reason?: string; moves?: Array<{ bookingId: string; date?: string; startTime?: string; timeSlot?: string }> }) {
    const vendorId = body.vendorId;
    if (!vendorId || !UUID_RE.test(vendorId)) throw new NotFoundException('النشاط غير موجود');
    const moves = body.moves ?? [];
    if (!Array.isArray(moves) || !moves.length) throw new BadRequestException('حدّد حجزًا واحدًا على الأقل لإعادة جدولته');
    if (moves.length > 50) throw new BadRequestException('أقصى عدد حجوزات في الدفعة الواحدة 50 حجزًا');
    if (new Set(moves.map((m) => m.bookingId)).size !== moves.length) {
      throw new BadRequestException('في حجز مكرر في دفعة إعادة الجدولة — كل حجز مرة واحدة بس');
    }
    // No vendor-wide pre-check: scope is per booking below, so a
    // secretary scoped to named doctors can batch exactly those.
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    // تحقق مسبق لكل نقلة (برّه المعاملة) عشان الرسالة تبقى واضحة
    // باسم رقم الحجز، وبعدين معاملة واحدة بتنفذ الكل.
    const prepared: Awaited<ReturnType<CommerceService['prepareReschedule']>>[] = [];
    for (const m of moves) {
      if (!m.bookingId || !UUID_RE.test(m.bookingId)) throw new BadRequestException('كل إعادة جدولة محتاجة معرّف الحجز');
      const b = await this.bookings.findOne({ where: { id: m.bookingId } });
      if (!b) throw new NotFoundException(`الحجز غير موجود`);
      const bVendorId = await this.vendorIdForBooking(b);
      if (bVendorId !== vendorId) throw new BadRequestException(`الحجز ${b.bookingNumber} مش تابع للنشاط ده`);
      await this.assertRescheduleScope(user, vendorId, b.resourceId);
      if (!['confirmed', 'awaiting_payment_confirmation'].includes(b.status)) {
        throw new BadRequestException(`الحجز ${b.bookingNumber} مش نشط — إعادة الجدولة للحجوزات المؤكدة أو المستنية الدفع بس`);
      }
    if (isRecoveryOpen(b.emergencyRecovery)) {
      throw new ConflictException(
        `الحجز ${b.bookingNumber} متأثر بطارئ ومستني اختيار العميل — مايتنقلش من غير موافقته`);
    }
      const newDate = m.date ?? b.date;
      const newStart = m.startTime
        ?? (m.timeSlot
          ? (SERVICE_TIME_SLOTS[m.timeSlot] ?? (/^([01]\d|2[0-3]):[0-5]\d$/.test(m.timeSlot) ? m.timeSlot : null))
          : null)
        ?? b.startTime;
      if (!newStart) throw new BadRequestException(`الحجز ${b.bookingNumber}: الفترة لازم تكون صباحي أو بعد الظهر أو مسائي أو وقت بصيغة HH:MM`);
      prepared.push(await this.prepareReschedule(b, vendorId, newDate, newStart, vendor));
    }
    // معاملة واحدة: النقلات مرتبة حسب (المورد + التاريخ) عشان
    // القفل الاستشاري يتاخد بترتيب ثابت وميحصلش deadlock.
    const sorted = [...prepared].sort((a, c) =>
      `${a.r?.id ?? 'svc'}:${a.newDate}`.localeCompare(`${c.r?.id ?? 'svc'}:${c.newDate}`));
    const updated = await this.ds.transaction(async (tx) => {
      // R1-team15: أقفال صفوف الحجوزات أولًا بترتيب المعرّف الثابت
      // (applyRescheduleInTx يعيد أخذها داخل نفس المعاملة)، ثم
      // الأقفال الاستشارية بترتيب (المورد + التاريخ) — ترتيبان
      // ثابتان فلا deadlock بين دفعتين متعاكستين.
      for (const p of [...prepared].sort((a, c) => a.b.id.localeCompare(c.b.id))) {
        await tx.findOne(Booking, {
          where: { id: p.b.id }, lock: { mode: 'pessimistic_write' },
        });
      }
      const out: Booking[] = [];
      for (const p of sorted) {
        out.push(await this.applyRescheduleInTx(tx, p.b, p.vendor, p.r, p.lessonRes, p.newDate, p.newStart, p.newEnd, p.durationMins, p.isLesson));
      }
      return out;
    });
    for (const p of prepared) {
      await this.audit.save(this.audit.create({
        actorId: user.id, action: 'booking.rescheduled', resourceType: 'booking',
        resourceId: p.b.id, details: { bookingNumber: p.b.bookingNumber, vendorId, resourceId: p.b.resourceId ?? null, reason: body.reason?.slice(0, 500) ?? null, oldDate: p.oldDate, oldStartTime: p.oldStart, newDate: p.newDate, newStartTime: p.newStart, batch: true },
      }));
      await this.notifyRescheduled(p, user, vendorId, body.reason);
    }
    return Promise.all(updated.map((b) => this.presentBookingLoaded(b)));
  }

  /** تحقق مشترك (فردي + جماعي) قبل النقل: الصيغ، المستقبل، دوام
   *  التاجر/إجازاته. فحص التعارض وساعات المورد بيحصل جوه المعاملة
   *  (applyRescheduleInTx) عشان ميتسابقش. */
  private async prepareReschedule(b: Booking, vendorId: string, newDate: string, newStart: string, vendorPre?: Vendor) {
    if (!isRealDateStr(newDate)) {
      throw new BadRequestException(`حجز ${b.bookingNumber}: التاريخ لازم يكون تاريخًا حقيقيًا بصيغة YYYY-MM-DD`);
    }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(newStart)) {
      throw new BadRequestException(`الحجز ${b.bookingNumber}: وقت البدء إجباري بصيغة HH:MM`);
    }
    if (newDate === b.date && newStart === b.startTime) {
      throw new BadRequestException(`الحجز ${b.bookingNumber}: مفيش حاجة تتغيّر — ابعت تاريخ أو وقت بدء جديد`);
    }
    const reschedPastErr = bookingPastError(newDate, newStart, cairoTodayStr(), cairoNowMinutes());
    if (reschedPastErr) {
      throw new BadRequestException(`حجز ${b.bookingNumber}: ${reschedPastErr}`);
    }
    const vendor = vendorPre ?? await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    const r = b.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
    // مدة الحجز زي ما هي (ساعات الحجز × 60 للموارد، slotMinutes
    // للطبيب، 60 دقيقة للخدمة).
    const durationMins = r
      ? (r.type === 'doctor' ? (workingHoursWindow(r)?.slotMinutes ?? 60) : (b.hoursCount || 1) * 60)
      : 60;
    const newEnd = addMinutes(newStart, durationMins);
    const slotOk = vendorSlotAvailable(vendor, newDate, newStart, newEnd);
    if (!slotOk.ok) throw new BadRequestException(`الحجز ${b.bookingNumber}: ${slotOk.reasonAr ?? 'الموعد خارج مواعيد عمل المحل'}`);
    // Concurrency audit 2026-12-15: carry isLesson separately — an
    // education vendor with NO lesson resource still gets capacity 1
    // at create, but reschedule keyed the whole check on lessonRes
    // and skipped it when the resource was absent (double-book by
    // moving a lesson onto an occupied slot).
    const isLesson = !r && (await this.isLessonBooking(vendor));
    const lessonRes = isLesson
      ? await this.resources.findOne({ where: { vendorId: vendor.id, type: 'lesson' } })
      : null;
    return { b, vendor, r, lessonRes, isLesson, newDate, newStart, newEnd, durationMins, oldDate: b.date, oldStart: b.startTime };
  }

  /** قلب إعادة الجدولة جوه معاملة: ساعات المورد + الفترة المعطّلة
   *  (نفس فحص createBooking)، قاعدة فترة القاعة الواحدة في اليوم،
   *  منع الحجز المزدوج بتداخل الفترات مع قفل استشاري على
   *  (المورد + التاريخ) — وفحص تعارض الدرس لحجوزات الخدمة التعليمية
   *  (نفس فحص createServiceBooking). السعر وعدد الساعات مبيتغيروش. */
  private async applyRescheduleInTx(tx: EntityManager, b: Booking, vendor: Vendor, r: BookableResource | null, lessonRes: BookableResource | null, newDate: string, newStart: string, newEnd: string, durationMins: number, isLesson = false): Promise<Booking> {
    // R1-team15 — قفل صف الحجز وإعادة قراءته جوه المعاملة قبل أي
    // فحص/حفظ: `b` قُرئ برّه المعاملة، وحفظه كما هو كان يكتب فوق
    // إلغاء/إكمال تزامن مع النقل (إثبات: إلغاء أثناء انتظار قفل
    // المورد الاستشاري ثم تحريره أعاد الحجز الملغي حيًّا بموعد
    // جديد). الصف الطازج تحت القفل هو ما يُفحص ويُحفظ؛ حالة لم
    // تعد نشطة = 409 عربي، لا إحياء صامت.
    const fresh = await tx.findOne(Booking, {
      where: { id: b.id }, lock: { mode: 'pessimistic_write' },
    });
    if (!fresh) throw new NotFoundException('الحجز غير موجود');
    if (!['confirmed', 'awaiting_payment_confirmation'].includes(fresh.status)) {
      throw new ConflictException(
        fresh.status === 'cancelled'
          ? 'الحجز ده اتلغى خلاص — مفيش إعادة جدولة لحجز ملغي'
          : `الحجز ده حالته «${fresh.status}» — إعادة الجدولة لحجز نشط بس`);
    }
    b = fresh;
    if (r) {
      const freshResource = await tx.findOne(BookableResource, { where: { id: r.id } });
      const absence = absenceOverlapsBooking(
        freshResource?.absenceWindows ?? r.absenceWindows, newDate, newStart, durationMins);
      if (absence) {
        throw new BadRequestException(
          `«${r.nameAr}» غير متاح في الموعد الجديد لظرف طارئ — اختر وقتًا بعد انتهاء الغياب`);
      }
      if (r.type === 'doctor') {
        const wh = workingHoursWindow(r);
        if (!wh) throw new BadRequestException('مواعيد عمل الطبيب مش متحددة — لازم الطبيب يحدد مواعيده قبل ما يقبل حجوزات');
        if (toMinutes(newStart) < toMinutes(wh.from) || toMinutes(newStart) + durationMins > toMinutes(wh.to)) {
          throw new BadRequestException(`خارج مواعيد العمل (${wh.from}–${wh.to})`);
        }
        const _sh = hourNum(newStart);
        if (_sh !== null && doctorSettingsOf(r).disabledSlots.includes(_sh)) {
          throw new BadRequestException({
            statusCode: 400, message: 'هذه الفترة معطّلة من الطبيب — اختر وقتًا آخر',
            error: 'Bad Request', reason: 'doctor_slot_disabled', startTime: newStart,
          });
        }
        const ds = doctorSettingsOf(r);
        if (ds.daysOff.includes(newDate)) throw new BadRequestException('الطبيب إجازة في التاريخ ده');
        if (ds.workingDays !== null && !ds.workingDays.includes(weekdayOf(newDate))) {
          throw new BadRequestException(`الطبيب مش بيشتغل يوم ${WEEKDAY_AR[weekdayOf(newDate)]}`);
        }
      } else {
        const wh = workingHoursWindow(r);
        if (wh && (toMinutes(newStart) < toMinutes(wh.from) || toMinutes(newStart) + durationMins > toMinutes(wh.to))) {
          throw new BadRequestException(`خارج مواعيد العمل (${wh.from}–${wh.to})`);
        }
        const _ds = (r.disabledSlots ?? []).map((x) => (typeof x === 'number' ? `${String(x).padStart(2, '0')}:00` : String(x)));
        if (_ds.includes(newStart)) throw new BadRequestException('الموعد ده معطّل للنشاط ده');
      }
      // نفس قواعد الإنشاء بالظبط تحت القفل (تدقيق الحجوزات
      // الأخير): القاعة فترة واحدة (بلا عدّ البايت)، التأجير
      // يوم كامل، الملعب منع مزدوج، وغيرها سعة التاجر — كان
      // الفحص هنا تداخلًا صلبًا للكل: يرفض نقلًا داخل سعة
      // مسموحة (>1)، ويعدّي نقل تأجير ليوم محجوز بوقت مختلف.
      for (const d of [shiftDateStr(newDate, -1), newDate, shiftDateStr(newDate, 1)]) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`booking:${r.id}:${d}`]);
      }
      const liveAll = await tx.find(Booking, {
        where: { resourceId: r.id, date: newDate, status: In(['confirmed', 'awaiting_payment_confirmation']) },
      });
      const live = liveAll.filter((x) => x.id !== b.id);
      const liveShifted = live.map((x) => ({ ...x, ...bookingInterval(x, 0) }));
      for (const off of [-1, 1]) {
        const rows = await tx.find(Booking, {
          where: { resourceId: r.id, date: shiftDateStr(newDate, off), status: In(['confirmed', 'awaiting_payment_confirmation']) },
        });
        liveShifted.push(...rows.filter((x) => x.id !== b.id).map((x) => ({ ...x, ...bookingInterval(x, off) })));
      }
      const startMin = minutesOf(newStart);
      let endMin = startMin + durationMins;
      if (endMin <= startMin) endMin += 1440;
      if (r.type === 'hall' && hallPeriodClash(live, newStart, r.nightFromHour)) {
        throw new ConflictException('فترة القاعة دي محجوزة أصلًا في التاريخ ده');
      }
      if (r.type === 'rental') {
        if (live.some((x) => !isStaleAwaitingBooking(x))) {
          throw new ConflictException('هذه السيارة محجوزة بالفعل في هذا اليوم — اختر يومًا آخر');
        }
      } else if (r.type === 'field') {
        for (const ex of liveShifted) {
          if (isStaleAwaitingBooking(ex)) continue;
          if (startMin < ex.endMin && ex.startMin < endMin) {
            throw new ConflictException('الموعد ده محجوز أصلًا — اختر وقت تاني');
          }
        }
      } else {
        const cap = resourceCapacity(r);
        if (!capacityAllows(liveShifted, startMin, endMin, cap.half, cap.hour)) {
          throw new ConflictException({
            statusCode: 409,
            message: 'هذه الفترة مكتملة — وصلت للعدد المسموح من الحجوزات، اختر وقتًا آخر',
            error: 'Conflict',
            reason: 'resource_capacity_reached',
            maxBookingsPerHalfHour: cap.half,
            maxBookingsPerHour: cap.hour,
          });
        }
      }
    } else if (isLesson || lessonRes) {
      // حجز خدمة تعليمي (درس): فحص ساعات الدرس + تعارض الساعة.
      // بلا مورد درس: السعة الافتراضية 1 زي الإنشاء بالظبط
      // (تدقيق التزامن 2026-12-15 — كان الفحص يتخطى كله).
      if (lessonRes?.workingHours) {
        if (newStart < lessonRes.workingHours.from || newEnd > lessonRes.workingHours.to) {
          throw new BadRequestException(`خارج مواعيد الدرس (${lessonRes.workingHours.from}–${lessonRes.workingHours.to})`);
        }
      }
      // أقفال/قراءة الأيام المجاورة لعابر منتصف الليل (نفس الإنشاء).
      for (const d of [shiftDateStr(newDate, -1), newDate, shiftDateStr(newDate, 1)]) {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`lesson:${vendor.id}:${d}`]);
      }
      const live: Array<Booking & { startMin: number; endMin: number }> = [];
      for (const off of [-1, 0, 1]) {
        const rows = await tx.find(Booking, {
          where: { vendorId: vendor.id, resourceId: IsNull(), date: shiftDateStr(newDate, off), status: In(['confirmed', 'awaiting_payment_confirmation']) },
        });
        live.push(...rows.filter((x) => x.id !== b.id).map((x) => ({ ...x, ...bookingInterval(x, off) })));
      }
      const startMin = minutesOf(newStart);
      const endMin = startMin + 60;
      // سعة الدرس من إعداد المعلم (نفس createServiceBooking) —
      // كان النقل بمنع صلب 1 حتى لو السعة أكبر.
      const cap = lessonRes ? resourceCapacity(lessonRes) : { half: 1, hour: 1 };
      if (!capacityAllows(live, startMin, endMin, cap.half, cap.hour)) {
        throw new ConflictException(
          cap.half === 1 && cap.hour === 1
            ? 'وقت الدرس ده محجوز أصلًا عند المدرّس ده — اختر وقت تاني'
            : {
                statusCode: 409,
                message: 'وقت الدرس ده مكتمل — وصل للعدد المسموح من الحجوزات، اختر وقتًا آخر',
                error: 'Conflict',
                reason: 'lesson_capacity_reached',
                maxBookingsPerHalfHour: cap.half,
                maxBookingsPerHour: cap.hour,
              },
        );
      }
    }
    b.date = newDate;
    b.startTime = newStart;
    b.endTime = newEnd;
    return tx.save(b);
  }

  /** إشعار إعادة الجدولة (قاعدة الإشعارات: كل طرف يُشعَر بكل ما
   *  يخصه): العميل بالموعد الجديد والقديم، والتاجر لو الناقل مش
   *  هو. push + إشعار داخل التطبيق (نفس قناة notify). */
  private async notifyRescheduled(p: { b: Booking; vendor: Vendor; r: BookableResource | null; oldDate: string; oldStart: string; newDate: string; newStart: string }, user: AuthedUser, vendorId: string, reason?: string) {
    const label = p.r?.nameAr ?? 'الحجز';
    const reasonText = reason?.trim() ? ` بسبب ${reason.trim().slice(0, 500)}` : '';
    await this.notify(p.b.userId, 'booking', 'تم تغيير موعد حجزك',
      `تغيّر موعد حجزك ${p.b.bookingNumber} — «${label}»${reasonText} من ${p.oldDate} الساعة ${p.oldStart} إلى ${p.newDate} الساعة ${p.newStart}. لو الموعد الجديد مش مناسبك تواصل مع «${p.vendor.nameAr}» أو اطلب إلغاء واسترداد حسب سياسة الحجز.`,
      { bookingId: p.b.id, merchantName: p.vendor.nameAr, vendorId, resourceId: p.b.resourceId ?? null, actionKind: 'booking_rescheduled' });
    if (p.vendor.ownerId !== user.id) {
      await this.notify(p.vendor.ownerId, 'booking', 'تمت إعادة جدولة حجز',
        `تم نقل الحجز ${p.b.bookingNumber} — «${label}» من ${p.oldDate} الساعة ${p.oldStart} إلى ${p.newDate} الساعة ${p.newStart}${user.role === 'admin' ? ' بواسطة المالك' : ' بواسطة موظف'}`,
        { bookingId: p.b.id, merchantName: p.vendor.nameAr, vendorId, resourceId: p.b.resourceId ?? null, actionKind: 'booking_rescheduled' });
    }
    // R4-D412: موظف bookings.view يعرف إعادة جدولة حجز نشاطه.
    await this.notifyVendorTeamWithPerm(p.vendor, 'bookings.view', 'booking', 'تمت إعادة جدولة حجز',
      `تم نقل الحجز ${p.b.bookingNumber} — «${label}» من ${p.oldDate} الساعة ${p.oldStart} إلى ${p.newDate} الساعة ${p.newStart} في نشاط «${p.vendor.nameAr}»`,
      { bookingId: p.b.id, customerId: p.b.userId, resourceId: p.b.resourceId ?? null, actionKind: 'booking_rescheduled', realActorId: user.id }, user.id);
  }

  /** Fix round 7, N8 — the CUSTOMER declares the direct transfer is
   *  done ("أكدت التحويل"). Bookings are prepaid-only and there is no
   *  payment gateway: the customer transfers the money himself to the
   *  vendor's wallet/bank/InstaPay details shown after booking, and
   *  until now he had NO way to record that — the booking stayed
   *  `paymentStatus: 'awaiting_payment_confirmation'` (receipt: «غير
   *  مدفوع — ادفع من حجوزاتي») until the vendor confirmed receipt,
   *  even though the confirm dialog had just told him the booking is
   *  prepaid-only. This endpoint closes that gap:
   *  - caller must own the booking (or be the owner/admin);
   *  - only from `awaiting_payment_confirmation` (cancelled/confirmed
   *    bookings are 400; already-paid returns the booking as-is, so a
   *    double tap is harmless);
   *  - sets `paymentStatus = 'paid'` (money SENT by the customer) and
   *    leaves `status = 'awaiting_payment_confirmation'` — the slot is
   *    still only CONFIRMED when the vendor confirms receipt via the
   *    existing POST /bookings/:id/confirm-payment (which sets
   *    status='confirmed' and keeps paymentStatus='paid').
   *  The receipt reads `paymentStatus`, so after this call it reads
   *  «مدفوع» and agrees with the dialog. */
  /** Fix round 15 (R-30) — the customer's «أكدت التحويل» declaration,
   *  wired to the receipt flow (R14 spec B1-B1): the call MUST carry
   *  the transfer receipt number {receiptNumber, amount?} and the
   *  number is SAVED as the booking's pending receipt evidence —
   *  before this fix the endpoint set paymentStatus='paid' and threw
   *  the number away silently, so a booking could read "paid" with
   *  no receipt for the vendor to check. The vendor still confirms
   *  the booking (confirm-payment / confirm-receipt) against that
   *  pending receipt; this endpoint never confirms a receipt itself
   *  (the old code did — which then left the vendor's confirm with
   *  no pending receipt to act on). A booking that already has a
   *  pending receipt keeps it (no duplicate row). Amount, when
   *  given, must equal the booking total. */
  async markBookingPaid(bookingId: string, user: AuthedUser, b?: { receiptNumber?: unknown; amount?: unknown }) {
    const norm = typeof b?.receiptNumber === 'string' ? normalizeReceiptRef(b.receiptNumber) : null;
    const keys = [`booking:${bookingId}`];
    if (norm) keys.push(receiptRefLockKey(norm));
    return runReceiptSerialized(keys,
      (contended) => this.markBookingPaidLocked(contended, bookingId, user, b));
  }
  private async markBookingPaidLocked(contended: boolean, bookingId: string, user: AuthedUser, b?: { receiptNumber?: unknown; amount?: unknown }) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const bk = await this.bookings.findOne({ where: { id: bookingId } });
    if (!bk) throw new NotFoundException('الحجز غير موجود');
    if (bk.userId !== user.id && user.role !== 'admin') {
      throw new ForbiddenException('صاحب الحجز بس هو اللي يقدر يعلّم حجزه مدفوعًا ويرفع إيصاله.');
    }
    const vendorId = await this.vendorIdForBooking(bk);
    // R35 fix (S9-D12, P2) — the customer DECLARING a transfer is not
    // payment: 'paid' (and paidAt) now wait for the VENDOR to confirm
    // the receipt (confirmBookingPayment / confirm-receipt), exactly
    // like submitBookingReceipt, which already used
    // paymentStatus='receipt_submitted'. Before this fix a mere
    // declaration made cancelBooking create a PAID refund request for
    // money nobody confirmed, and /payments/mine counted it as paid.
    // Idempotent re-declare of the SAME pending receipt returns the
    // booking as-is; a DIFFERENT number while one waits is a 409.
    if (bk.paymentStatus === 'paid') return this.presentBookingLoaded(bk);
    if ((bk.paymentStatus === 'receipt_submitted' || bk.paymentStatus === 'partially_paid')
      && bk.receiptStatus === 'pending') {
      const rn = typeof b?.receiptNumber === 'string' ? b.receiptNumber.trim() : '';
      if (rn && rn !== bk.receiptNumber) {
        throw new ConflictException('فيه إيصال مستني تأكيد صاحب النشاط للحجز ده بالفعل — استنى رده قبل ما تبعت إيصال تاني.');
      }
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.receiptAlreadySubmitted);
      return this.presentBookingLoaded(bk);
    }
    if (bk.status === 'cancelled') throw new BadRequestException('الحجز ده ملغي — مفيش إيصال يتبعت له.');
    // R35-HALLS (D-02): staged deposit — the declared amount is the
    // DEPOSIT (or the remaining balance), not the full total; and a
    // hall booking already CONFIRMED on its deposit still accepts a
    // mark-paid declaration for the balance (the receipt endpoint is
    // the canonical path; this legacy endpoint must not 400 it as
    // "already confirmed"). Non-staged bookings keep the old gate.
    const mpResource = bk.resourceId ? await this.resources.findOne({ where: { id: bk.resourceId } }) : null;
    const mpVendorId = await this.vendorIdForBooking(bk);
    const mpVendor = mpVendorId ? await this.vendors.findOne({ where: { id: mpVendorId } }) : null;
    const mpStaged = this.stagedReceiptExpectation(bk, mpResource, mpVendor);
    if (!mpStaged) return this.presentBookingLoaded(bk);
    if (bk.status !== 'awaiting_payment_confirmation' && !(bk.status === 'confirmed' && mpStaged.stage !== 'full')) {
      throw new BadRequestException('الحجز ده مش بانتظار الدفع دلوقتي — راجع حالة الحجز.');
    }
    const receiptNumber = typeof b?.receiptNumber === 'string' ? b.receiptNumber.trim() : '';
    if (!receiptNumber || receiptNumber.length > 64 || !isValidReceiptRef(receiptNumber)) {
      throw new BadRequestException(RECEIPT_REF_INVALID_AR);
    }
    const mpExpected = mpStaged.expected;
    let declaredAmount = mpExpected;
    if (b?.amount !== undefined && b?.amount !== null) {
      const mpAlsoOk = typeof b.amount === 'number' && mpStaged.alsoAccepts != null && Math.abs(b.amount - mpStaged.alsoAccepts) <= 0.005;
      if (typeof b.amount !== 'number' || !Number.isFinite(b.amount)
        || (Math.abs(b.amount - mpExpected) > 0.005 && !mpAlsoOk)) {
        throw new BadRequestException(`مبلغ الإيصال لازم يساوي المستحق دلوقتي بالظبط (${mpExpected} جنيه).`);
      }
      declaredAmount = b.amount;
    }
    bk.paymentStatus = Number(bk.paidAmount ?? 0) > 0 ? 'partially_paid' : 'receipt_submitted';
    // R35 fix (S9-D12) — paidAt is NOT stamped here: it is the
    // vendor-confirmed payment date (confirmBookingPayment stamps it).
    // Stamping it on a mere declaration made /payments/mine count
    // unconfirmed money as paid.
    if (bk.receiptStatus !== 'pending') {
      // No receipt waiting yet: record this declaration's number as
      // the pending evidence for the vendor to confirm (or reject).
      // S4 — per-method normalised uniqueness (rejected frees the
      // number for the SAME customer only); the soft cross-method
      // warning rides on the row like the receipt endpoint's.
      const { crossMethod } = await this.assertReceiptNumberFree('booking', bk.id, receiptNumber, bk.paymentMethod, bk.userId);
      const markPaidRefClaim = await claimPaymentReference(this.ds.manager, {
        method: bk.paymentMethod, receiptNumber,
        ownerId: bk.userId, kind: 'booking', recordId: bk.id,
      });
      try {
      await this.saveReceiptRow(this.receipts.create({
        kind: 'booking', bookingId: bk.id, userId: bk.userId, vendorId: vendorId ?? '',
        method: bk.paymentMethod, receiptNumber, receiptNumberNorm: normalizeReceiptRef(receiptNumber),
        crossMethodDuplicate: crossMethod, amount: declaredAmount, status: 'pending',
      }));
      } catch (e) { await markPaidRefClaim.release(); throw e; }
      bk.receiptNumber = receiptNumber;
      bk.receiptMethod = bk.paymentMethod;
      bk.receiptAmount = declaredAmount;
      bk.receiptStatus = 'pending';
      bk.receiptSubmittedAt = new Date();
    }
    await this.bookings.save(bk);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'booking.receipt_submitted', resourceType: 'booking',
      resourceId: bk.id, details: { bookingNumber: bk.bookingNumber, amount: Number(bk.totalPrice), paymentMethod: bk.paymentMethod, receiptNumber: bk.receiptNumber ?? receiptNumber },    }));
    const v = vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null;
    if (v) {
      const _r15bcnP = await this.customerPersonOf(bk.userId);
      const _r15bcn = _r15bcnP.name;
      await this.notify(v.ownerId, 'booking', 'أكّد العميل تحويل مبلغ الحجز',
        `أكّد «${titledCustomerNameStandalone(_r15bcnP.gender, _r15bcn)}» تحويل ${declaredAmount} جنيه لحجز ${bk.bookingNumber} بإيصال رقم ${bk.receiptNumber ?? receiptNumber} — راجع استلام الدفع وأكّد الحجز من لوحتك`,
        { bookingId: bk.id, customerId: bk.userId, customerName: _r15bcn, customerTitle: titledCustomerName(_r15bcnP.gender, _r15bcn) || null, merchantName: v.nameAr, vendorId: v.id, actionKind: 'receipt_review' });
      // Fix round 16 (R-33): mark-paid is a receipt declaration too —
      // the owner never saw it. Same named notification to the admins.
      await this.notifyAdmins('payment', 'إيصال دفع جديد لحجز',
        `«${titledCustomerNameStandalone(_r15bcnP.gender, _r15bcn)}» أكّد تحويل مبلغ الحجز ${bk.bookingNumber} بقيمة ${declaredAmount} جنيه (إيصال رقم ${bk.receiptNumber ?? receiptNumber}) — النشاط: «${v.nameAr}»`,
        { bookingId: bk.id, customerId: bk.userId, customerName: _r15bcn, customerTitle: titledCustomerName(_r15bcnP.gender, _r15bcn) || null, merchantName: v.nameAr, vendorId: v.id, receiptNumber: bk.receiptNumber ?? receiptNumber, amount: declaredAmount, actionKind: 'receipt_review' }, [v.ownerId]);
      // R4-D417: المسار القديم كان بلا موظف bookings.confirm_payment
      // خلاف submitBookingReceipt — نفس نسخته هنا.
      await this.notifyVendorTeamWithPerm(v, 'bookings.confirm_payment', 'payment', 'إيصال دفع جديد لحجز',
        `إيصال دفع جديد للحجز ${bk.bookingNumber} بقيمة ${declaredAmount} جنيه في نشاط «${v.nameAr}» — راجع الإيصال وأكّد الاستلام`,
        { bookingId: bk.id, amount: declaredAmount, actionKind: 'receipt_review', realActorId: user.id }, user.id);
    }
    return this.presentBookingLoaded(bk);
  }

  /** Vendor confirms he RECEIVED the customer's transfer for a
   *  booking. Fix round 15 (R-30) — same rule as confirmPayment: it
   *  confirms the PENDING receipt the customer submitted (via
   *  POST /bookings/:id/receipt or via mark-paid, which now records
   *  the receipt number). A confirm with no receipt waiting is
   *  rejected with 400 — a vendor could previously confirm any
   *  awaiting booking with no evidence at all. The canonical path
   *  stays POST /bookings/:id/confirm-receipt; this endpoint is its
   *  alias for old callers, with the same receipt requirement. */
  async confirmBookingPayment(bookingId: string, user: AuthedUser) {
    return runReceiptSerialized([`booking:${bookingId}`],
      (contended) => this.confirmBookingPaymentLocked(contended, bookingId, user));
  }
  private async confirmBookingPaymentLocked(contended: boolean, bookingId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('الحجز غير موجود');
    const vendorId = await this.vendorIdForBooking(b);
    const v = vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null;
    const actorKind = await this.receiptActorKind(v, user, 'bookings.confirm_payment');
    await this.assertTeamResourceScope(user, v, 'bookings.confirm_payment', b.resourceId);
    if (!v || !actorKind) {
      throw new ForbiddenException('صاحب النشاط بس هو اللي يقدر يأكد استلام الدفع.');
    }
    if (actorKind !== 'admin' && b.userId === user.id) {
      throw new ForbiddenException('مينفعش تأكد إيصال دفعك انت — لازم صاحب النشاط أو موظف تاني يراجعه');
    }
    // تجميد النشاط: تأكيد/رفض دفع جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, actorKind === 'admin');
    if (b.status === 'cancelled' && b.receiptStatus === 'pending') {
      await this.settleCancelledBookingReceipt(b, user, v);
      const freshCancelled = await this.bookings.findOne({ where: { id: b.id } });
      return this.presentBookingLoaded(freshCancelled ?? b);
    }
    // نفس بوابة confirmBookingReceipt: مؤكد ولسه عليه باقي
    // (split_online) يتأكد من هنا كمان، لا awaiting بس.
    if (!(b.status === 'awaiting_payment_confirmation' ||
      (b.status === 'confirmed' &&
        (b.paymentStatus === 'receipt_submitted' || b.paymentStatus === 'partially_paid')))) {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
      throw new BadRequestException('الحجز ده مش بانتظار تأكيد الدفع دلوقتي — راجع حالة الحجز.');
    }
    // Fix round 15 (R-30) — no receipt, no confirm.
    if (b.receiptStatus !== 'pending') {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
      throw new BadRequestException('مفيش إيصال معلّق للحجز ده — العميل لازم يبعت إيصال الدفع الأول.');
    }
    // R35-HALLS (D-02): same staged-deposit tail as confirm-receipt
    // (this endpoint is its alias) — a deposit confirmation confirms
    // the booking with paymentStatus 'partially_paid'. The helper
    // already flipped receiptStatus to 'confirmed', so the receipts
    // table is updated unconditionally below (the gate above proved
    // a pending receipt existed).
    const cbResource = b.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
    this.stageConfirmedReceipt(b, cbResource, v);
    // Fix round 14 — a direct confirm also confirms a pending receipt
    // (same rule as confirmPayment: the receipt path is canonical,
    // this endpoint is its alias with the same receipt requirement —
    // fix round 15, R-30).
    // R3 F1a — conditional claim before any side effect.
    const claim = await this.bookings.update(
      { id: b.id, receiptStatus: 'pending' },
      { status: b.status, paymentStatus: b.paymentStatus, receiptStatus: b.receiptStatus,
        receiptConfirmedAt: b.receiptConfirmedAt ?? undefined, paidAt: b.paidAt ?? undefined,
        paidAmount: b.paidAmount, paidOnlineAmount: b.paidOnlineAmount, depositPaid: b.depositPaid,
        ...(b.balancePaidMethod ? { balancePaidMethod: b.balancePaidMethod } : {}),
        ...(b.balancePaidAt ? { balancePaidAt: b.balancePaidAt } : {}) });
    if (!claim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
    await this.receipts.update(
      { kind: 'booking', bookingId: b.id, status: 'pending' },
      { status: 'confirmed', confirmedBy: user.id, confirmedAt: new Date() },
    );
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'booking.payment_confirmed', resourceType: 'booking',
      resourceId: b.id, resourceName: b.bookingNumber,
      details: { bookingNumber: b.bookingNumber, amount: Number(b.totalPrice), viaTeamMember: actorKind === 'team' },
    }));
    // R60 (D2) — bookings are neutral (same wording as
    // confirmBookingReceipt above): no «التجهيز والتوصيل».
    await this.notify(b.userId, 'booking', 'تم تأكيد الحجز', `${(await this.vendorTitleOf(v)) ?? 'صاحب النشاط'} «${v.nameAr}» استلم المبلغ — حجزك ${b.bookingNumber} مؤكد`, { bookingId: b.id, merchantName: v.nameAr, merchantTitle: await this.vendorTitleOf(v), vendorId: vendorId ?? null });
    // F32 (notifs-matrix): legacy booking payment confirmation — the
    // owner hears the confirmation itself (see confirmBookingReceipt).
    await this.notifyAdmins('booking', 'تم تأكيد دفع حجز', `تم تأكيد دفع الحجز ${b.bookingNumber} — العميل: «${(await this.customerNameOf(b.userId)) ?? ''}» — النشاط: «${v.nameAr}» — ${Number(b.totalPrice)} جنيه`, { bookingId: b.id, customerId: b.userId, customerName: await this.customerNameOf(b.userId), merchantName: v.nameAr, vendorId: vendorId ?? null, amount: Number(b.totalPrice) }, [v.ownerId]);
    await this.notifyReceiptDecisionDual(v, user, actorKind, 'تم تأكيد إيصال دفع حجز',
      `أكّد إيصال دفع الحجز ${b.bookingNumber} بقيمة ${Number(b.totalPrice)} جنيه`, { bookingId: b.id, amount: Number(b.totalPrice) });
    // Fix round 6, I3 — the confirm response used to return the RAW row
    // (no endTime enrichment: no durationMinutes/slotMinutes/endHour),
    // while create/list/single all return the enriched shape.
    return this.presentBookingLoaded(b);
  }

  /** تأكيد التاجر لاستلام الكاش (Ahmed 2026-12-08 20:26 + 20:29) —
   *  POST /bookings/:id/confirm-cash. بلا إيصال (الكاش بلا إيصال):
   *  التاجر هو اللي بيأكد إنه استلم الكاش عند الحضور. حالتان:
   *  - كله-كاش (cash_full): الحجز مؤكد + pending_cod → paid كاملًا
   *    كاش (paidCashAmount = الإجمالي).
   *  - تقسيم والباقي كاش (split_cash): الحجز مؤكد + partially_paid
   *    → paid؛ الباقي (الإجمالي − المدفوع أونلاين) بيتسجّل كاش
   *    (paidCashAmount) + balancePaidMethod = 'cash_on_delivery' +
   *    balancePaidAt (لعمولة الموظف على كل دفعة).
   *  الباقي الأونلاين (split_online) مبيعديش من هنا أبدًا — ليه
   *  مسار الإيصال (confirm-receipt). الملغي/المدفوع أصلًا 400،
   *  وغير التاجر/المالك 403. */
  async confirmCashBooking(bookingId: string, user: AuthedUser) {
    return runReceiptSerialized([`booking:${bookingId}`],
      (contended) => this.confirmCashBookingLocked(contended, bookingId, user));
  }
  private async confirmCashBookingLocked(contended: boolean, bookingId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('الحجز غير موجود');
    const vendorId = await this.vendorIdForBooking(b);
    const v = vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null;
    const actorKind = await this.receiptActorKind(v, user, 'bookings.confirm_payment');
    await this.assertTeamResourceScope(user, v, 'bookings.confirm_payment', b.resourceId);
    if (!v || !actorKind) {
      throw new ForbiddenException('صاحب النشاط بس هو اللي يقدر يأكد استلام الكاش.');
    }
    // تعارض مصالح: موظف يحجز كاش عند نشاطه ويأكد استلام كاشه بنفسه
    // = حجز مدفوع بلا دفع (نفس قاعدة تأكيد الإيصال). المالك مستثنى.
    if (actorKind !== 'admin' && b.userId === user.id) {
      throw new ForbiddenException('مينفعش تأكد استلام كاش حجزك انت — لازم صاحب النشاط أو موظف تاني يراجعه');
    }
    // تجميد النشاط: تأكيد/رفض دفع جانب تاجر — قراءة فقط وقت التجميد؛ المالك مستثنى.
    assertActivityNotFrozen(v, actorKind === 'admin');
    if (b.status === 'cancelled') {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
      throw new BadRequestException('الحجز ده ملغي — مفيش إيصال يتبعت له.');
    }
    if (b.paymentStatus === 'paid') {
      if (contended) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyConfirmed);
      throw new BadRequestException('الحجز ده مدفوع بالفعل — مفيش إيصال تاني يتبعت.');
    }
    const mode = this.bookingPaymentMode(b, v);
    const total = Number(b.totalPrice);
    const paidSoFar = Number(b.paidAmount ?? 0);
    if (mode === 'cash_full') {
      if (b.paymentStatus !== 'pending_cod') {
        throw new BadRequestException('تأكيد الكاش لحجز كاش بس — الحجز ده مش مستني دفع كاش.');
      }
      b.paidAmount = total;
      b.paidCashAmount = total;
      b.paymentStatus = 'paid';
    } else if (mode === 'split_cash') {
      if (b.paymentStatus !== 'partially_paid' || b.balanceMethod !== 'cash_on_delivery') {
        throw new BadRequestException('الباقي الكاش يُؤكَّد بعد دفع العربون أونلاين — الحجز ده لسه مدفعش العربون');
      }
      const balance = round2(total - paidSoFar);
      b.paidAmount = total;
      b.paidCashAmount = round2(Number(b.paidCashAmount ?? 0) + balance);
      b.paymentStatus = 'paid';
      b.balancePaidMethod = 'cash_on_delivery';
      b.balancePaidAt = new Date();
    } else {
      throw new BadRequestException('الحجز ده مش كاش — الباقي الأونلاين بيتأكد بالإيصال (confirm-receipt)');
    }
    if (!b.paidAt) b.paidAt = new Date();
    await this.bookings.save(b);
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'booking.cash_confirmed', resourceType: 'booking',
      resourceId: b.id, resourceName: b.bookingNumber,
      details: { bookingNumber: b.bookingNumber, amount: total, cashAmount: Number(b.paidCashAmount ?? 0), mode, viaTeamMember: actorKind === 'team' },
    }));
    await this.notify(b.userId, 'booking', 'تم تأكيد الدفع نقدًا', `${(await this.vendorTitleOf(v)) ?? 'صاحب النشاط'} «${v.nameAr}» أكّد استلام المبلغ نقدًا — حجزك ${b.bookingNumber} مدفوع بالكامل`, { bookingId: b.id, merchantName: v.nameAr, merchantTitle: await this.vendorTitleOf(v), vendorId: vendorId ?? null });
    await this.notifyReceiptDecisionDual(v, user, actorKind, 'تم تأكيد استلام كاش حجز',
      `أكّد استلام كاش الحجز ${b.bookingNumber} بقيمة ${total} جنيه`, { bookingId: b.id, amount: total });
    return this.presentBookingLoaded(b);
  }

  async cancelBooking(bookingId: string, user: AuthedUser, reason?: string) {
    return runReceiptSerialized([`booking:${bookingId}`],
      (contended) => this.cancelBookingLocked(contended, bookingId, user, reason));
  }
  private async cancelBookingLocked(contended: boolean, bookingId: string, user: AuthedUser, reason?: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('الحجز غير موجود');
    const vendorId = await this.vendorIdForBooking(b);
    const v = vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null;
    const isVendor = !!(v && v.ownerId === user.id);
    // Refund loop — موظف مخوّل (صلاحية bookings.cancel + النطاق) يلغي.
    const isEmployee = await this.employeeMayActOnVendor(user, vendorId, 'bookings.cancel');
    const allowed = user.role === 'admin' || user.id === b.userId || isVendor || isEmployee;
    if (!allowed) throw new ForbiddenException('ماينفعش تلغي الحجز ده');
    if (isEmployee && !isVendor && user.id !== b.userId) {
      await this.assertTeamResourceScope(user, v, 'bookings.cancel', b.resourceId);
    }
    // تجميد النشاط: إلغاء التاجر/فريقه كتابة نشاط؛ العميل والمالك
    // وموظف المنصة المخوّل يفضلوا شغالين.
    if (user.role !== 'admin' && v && (isVendor
      || await this.teamMemberHasPerm(user.id, v.id, 'bookings.cancel'))
      && !(b.userId === user.id && !isVendor)) {
      assertActivityNotFrozen(v);
    }
    if (b.status === 'cancelled') {
      if (contended) throw new ConflictException('الحجز ده ملغي خلاص — الإلغاء بيحصل مرة واحدة بس');
      throw new BadRequestException('الحجز ملغي أصلًا');
    }
    // Audit finance-deep (H1) — a completed (or no-show) booking is
    // terminal, as completeBooking's contract already states («a
    // completed booking is never re-cancelled»): cancelling it here
    // erased a collected sale from the reports with a 0 refund (the
    // appointment is in the past, so the refund bands pay nothing).
    if (b.status === 'completed' || b.status === 'no_show') {
      throw new BadRequestException('الحجز اكتمل خلاص — حالته نهائية وماينفعش يتلغي، أي استرداد من مسار الاستردادات بمراجعة المالك');
    }
    // Refund loop §1 — سبب إجباري لإلغاء حجز مدفوع من التاجر/المالك/
    // الموظف؛ إلغاء العميل يبقى السبب اختياريًا.
    // تعارض مصالح: موظف يلغي حجزه هو = إلغاء عميل بلا اعتماد تلقائي.
    const isStaffCancel = (user.role === 'admin' || isVendor || isEmployee)
      && !(b.userId === user.id && !isVendor && user.role !== 'admin');
    if (isStaffCancel && (bookingConfirmedPaidAmount(b) > 0 || b.receiptStatus === 'pending')
      && !(reason ?? '').trim()) {
      throw new BadRequestException('السبب إجباري عند إلغاء حجز مدفوع — اكتب ليه الحجز اتلغى');
    }
    // Fix round 14 (notes 7/15/18) — compute the refund BEFORE the
    // status flips (the engine needs the appointment + resource type),
    // and ALWAYS create a refund request for a paid booking: cancelling
    // a paid booking can never silently drop the money. The response
    // carries the refund (amount + rule + request).
    const comp = await this.bookingRefundComputation(b);
    const bookingStatusBefore = b.status;
    b.status = 'cancelled';
    let refundRequest = null as RefundRequest | null;
    let refundCreated = false;
    // Finance audit #17: claim + refund in one transaction.
    await this.ds.transaction(async (tx) => {
      const cancelClaim = await tx.update(Booking,
        { id: b.id, status: bookingStatusBefore }, { status: 'cancelled' });
      if (!cancelClaim.affected) throw new ConflictException(RECEIPT_CONFLICT_AR.bookingAlreadyDecided);
      if (vendorId) {
        const res = await this.createCancelRefundTx(tx, {
          userId: b.userId, vendorId, kind: 'booking', bookingId: b.id,
          comp, actorId: user.id,
          autoApprove: isStaffCancel
            || comp.rule === 'emergency_vendor_full', reason,
        });
        refundRequest = res.request; refundCreated = res.created;
      }
    });
    if (refundCreated && refundRequest && vendorId) {
      await this.notifyRefundCreated(refundRequest, {
        userId: b.userId, vendorId, comp,
        forceStatus: isStaffCancel ? 'approved' : undefined, actorId: user.id,
      });
    }
    // F32-bookings — a PAID booking whose business cannot be resolved
    // (legacy row: vendorId NULL and its resource deleted, no product
    // to fall back on) used to cancel with refund.status 'rejected'
    // and NO request: the money silently vanished. The refund still
    // cannot be auto-credited — the refunds wallet is per-business —
    // so the cancel now says so explicitly (status
    // 'needs_manual_review' + the computed amount) and raises an
    // audit row + owner notice for manual settlement.
    let refundUnresolvable = false;
    if (bookingConfirmedPaidAmount(b) > 0 && !vendorId && comp.amount > 0) {
      refundUnresolvable = true;
      await this.audit.save(this.audit.create({
        actorId: user.id, action: 'booking.refund_unresolvable', resourceType: 'booking',
        resourceId: b.id, details: { bookingNumber: b.bookingNumber, amount: comp.amount, rule: comp.rule },
      }));
      await this.notifyAdmins('refund', 'استرداد حجز بلا نشاط — يحتاج تسوية يدوية',
        `أُلغي الحجز المدفوع ${b.bookingNumber} بقيمة ${comp.amount} جنيه (${comp.ruleLabelAr}) ولا يمكن تحديد نشاطه تلقائيًا — سوِّ الاسترداد يدويًا للعميل.`,
        { bookingId: b.id, actionKind: 'refund_review' }, []);
    }
    // (refund created atomically with the cancel claim above)
    // FINISH-LINE (notifications-audit): cancelling a booking told
    // NOBODY — the customer never learned his booking was gone (the
    // vendor/admin who cancelled it just saw the API response). The
    // refund-request bell does not say the booking was cancelled
    // either. Dedicated cancel notices: customer (unless he cancelled
    // it), vendor owner (unless he cancelled it), every active admin
    // (unless an admin cancelled it).
    const _cbCustomer = await this.customerNameOf(b.userId);
    const _cbData = { bookingId: b.id, customerId: b.userId, customerName: _cbCustomer, merchantName: v?.nameAr ?? null, vendorId: vendorId ?? null };
    const _cbRefund = refundRequest ? ` — طلب الاسترداد ${refundRequest.requestNumber} بقيمة ${Number(refundRequest.amount)} جنيه` : '';
    if (user.id !== b.userId) {
      await this.notify(b.userId, 'booking', 'تم إلغاء الحجز', `أُلغي حجزك ${b.bookingNumber}${_cbRefund}`, _cbData);
    }
    if (v && user.id !== v.ownerId) {
      await this.notify(v.ownerId, 'booking', 'تم إلغاء حجز', `أُلغي الحجز ${b.bookingNumber}${_cbRefund}`, _cbData);
    }
    await this.notifyAdmins('booking', 'تم إلغاء حجز', `أُلغي الحجز ${b.bookingNumber} — العميل: «${_cbCustomer ?? ''}» — النشاط: «${v?.nameAr ?? ''}»`, _cbData, [
      ...(v ? [v.ownerId] : []),
      ...(user.role === 'admin' ? [user.id] : []),
    ]);
    // R4-D406 — موظف الحجوزات (bookings.view) يعرف إلغاء حجز نشاطه
    // زي ما عرف الحجز الجديد؛ الفاعل نفسه والصاحب مستبعدان هنا
    // (الصاحب أخذ نسخته فوق، وطلب الاسترداد نسخته التانية).
    if (v) {
      await this.notifyVendorTeamWithPerm(v, 'bookings.view', 'booking', 'تم إلغاء حجز',
        `أُلغي الحجز ${b.bookingNumber} في نشاط «${v.nameAr}»${_cbRefund}`,
        { ..._cbData, actorId: user.id }, user.id);
    }
    // Emergency waitlist priority: the freed slot goes to the first
    // emergency-affected patient before the public pool.
    try { await this.offerFreedSlotToWaitlist(b); } catch { /* never fail the cancel */ }
    const presented = await this.presentBookingLoaded(b);
    return {
      ...presented,
      refund: {
        amount: comp.amount, rule: comp.rule, ruleLabelAr: comp.ruleLabelAr,
        deliveryFeeIncluded: comp.deliveryFeeIncluded,
        hoursUntilAppointment: comp.hoursUntilAppointment,
        refundRequestId: refundRequest?.id ?? null,
        requestNumber: refundRequest?.requestNumber ?? null,
        status: refundRequest?.status
          ?? (refundUnresolvable ? 'needs_manual_review' : (b.paymentStatus === 'paid' ? 'rejected' : 'not_paid')),
        request: refundRequest ? await this.presentRefund(refundRequest) : null,
      },
    };
  }

  /** R35 fix (D-77) — POST /bookings/:id/complete: the vendor-side
   *  terminal mark the frontend used to keep local-only:
   *  setTableStatus 'attended' (the customer showed up; the deposit
   *  is deducted from his bill) and setSvcStatus 'done' (the job was
   *  carried out). The server has no 'attended'/'done' values — its
   *  canonical terminal state is 'completed' (already used by the
   *  cancel/refund paths: a completed booking is never re-cancelled,
   *  and refunding one keeps it 'completed'), so both marks land
   *  here as status='completed'; the frontend mirrors translate it
   *  back to the vendor's words ('attended' for tables, 'done' for
   *  services). Rules, mirroring confirmBookingPayment: ONLY the
   *  booking's vendor owner (or admin/owner) may complete it — never
   *  the customer (attendance/completion is the vendor's attestation);
   *  only a 'confirmed' (paid) booking can complete; completing an
   *  already-'completed' booking is idempotent (200, no duplicate
   *  audit row). No money moves here: the booking is already paid;
   *  completion just closes its lifecycle. */
  async completeBooking(bookingId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('الحجز غير موجود');
    const vendorId = await this.vendorIdForBooking(b);
    const v = vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null;
    // تدقيق الأدوار (2026-12-14): زر «تأكيد الحضور/تم التنفيذ» في
    // الواجهة يظهر لموظف bookings.confirm_payment، والخادم كان
    // يرفضه (صاحب النشاط/المالك بس) — الاستقبال ما يقدرش يقفل
    // حجز ملعب/طاولة/خدمة. نفس فاعل تأكيد دفع الحجز بالظبط.
    const actorKind = await this.receiptActorKind(v, user, 'bookings.confirm_payment');
    await this.assertTeamResourceScope(user, v, 'bookings.confirm_payment', b.resourceId);
    if (!v || !actorKind) {
      throw new ForbiddenException('تعليم الحجز كمكتمل لصاحب النشاط أو موظف مخوّل بس');
    }
    // تجميد النشاط: إكمال حجز كتابة جانب تاجر — قراءة فقط وقت التجميد.
    assertActivityNotFrozen(v, actorKind === 'admin');
    if (b.status === 'completed') return this.presentBookingLoaded(b);
    if (b.status !== 'confirmed') {
      throw new BadRequestException(`التعليم كمكتمل لحجز مؤكد بس (حالة الحجز دلوقتي «${b.status}»)`);
    }
    // R1-team15 — انتقال شرطي ذرّي: الحفظ الكامل لصف قُرئ قبل
    // إلغاء متزامن كان يكتب فوق الإلغاء (مكتمل + استرداد معًا).
    // فائز واحد فقط يدقّق ويُشعر؛ إكمال متزامن ثانٍ يرجع كما هو
    // (idempotent)، وإلغاء سبق = 400 بالحالة الحالية.
    const claim = await this.bookings.update(
      { id: b.id, status: 'confirmed' }, { status: 'completed' });
    if (!claim.affected) {
      const now = await this.bookings.findOne({ where: { id: b.id } });
      if (now?.status === 'completed') return this.presentBookingLoaded(now);
      throw new BadRequestException(
        `التعليم كمكتمل لحجز مؤكد بس (حالة الحجز دلوقتي «${now?.status ?? b.status}»)`);
    }
    b.status = 'completed';
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'booking.completed', resourceType: 'booking',
      resourceId: b.id, details: { bookingNumber: b.bookingNumber, vendorId, viaTeamMember: actorKind === 'team' },
    }));
    const r = b.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
    const _cmpltTitle = (await this.vendorTitleForVendorId(vendorId)) ?? 'صاحب النشاط';
    if (r?.type === 'table') {
      await this.notify(b.userId, 'booking', 'تم تأكيد حضورك',
        `أكّد ${_cmpltTitle} حضورك لحجز الطاولة ${b.bookingNumber} — يُخصم العربون ${Number(b.totalPrice)} جنيه من فاتورتك.`,
        { bookingId: b.id, vendorId, merchantName: v.nameAr, merchantTitle: _cmpltTitle });
    } else if (!b.resourceId) {
      await this.notify(b.userId, 'booking', 'تم تنفيذ حجز الخدمة',
        `أكّد ${_cmpltTitle} تنفيذ حجز الخدمة ${b.bookingNumber} — شكرًا لثقتك.`,
        { bookingId: b.id, vendorId, merchantName: v.nameAr, merchantTitle: _cmpltTitle });
    } else {
      await this.notify(b.userId, 'booking', 'اكتمل حجزك',
        `أكّد ${_cmpltTitle} اكتمال حجزك ${b.bookingNumber}.`,
        { bookingId: b.id, vendorId, merchantName: v.nameAr, merchantTitle: _cmpltTitle });
    }
    // R4-D412: الصاحب لو الأدمن أكمل، وموظف bookings.view دايمًا.
    await this.notifyOwnerAndTeam(v, 'bookings.view', 'booking', 'اكتمل حجز',
      `اكتمل الحجز ${b.bookingNumber} في نشاط «${v.nameAr}»`,
      { bookingId: b.id, customerId: b.userId }, user.id);
    return this.presentBookingLoaded(b);
  }

  /** R35 fix (Fields D6 / D-19) — the 24h unpaid-booking expiry RULE.
   *  An awaiting_payment_confirmation booking that is still UNPAID
   *  (paymentStatus still 'awaiting_payment_confirmation' — no receipt
   *  submitted) 24h after creation releases its slot: status flips
   *  to 'cancelled', the customer is notified why, and the flip is
   *  audit-logged. The 24h window is BOOKING_HOLD_MS — the ONE place
   *  that owns the rule (the clash check + availability already treat
   *  such a stale hold as free; this is the durable flip).
   *
   *  Deliberately NOT expired: a booking whose receipt is pending
   *  (paymentStatus 'receipt_submitted' / receiptStatus 'pending') —
   *  the customer HAS paid and the vendor may still confirm it; it
   *  needs a human look (ops-centre ">24h needs intervention"), not
   *  an automatic release. No refund request is created: nothing was
   *  paid, so there is nothing to refund (the not_paid request rows
   *  belong to customer-initiated cancels).
   *
   *  MERGE (D-S8): this does NOT run on its own timer. F-Subs' daily
   *  scheduler (SubscriptionSchedulerService, branch r35-fix-subs)
   *  hosts it — ONE daily job, not a second scheduler. At merge,
   *  register it on the hook (CommerceModule already imports
   *  PeopleModule, which exports SubscriptionSchedulerService):
   *    scheduler.registerDailyTask('expire-stale-bookings',
   *      () => commerce.expireStaleAwaitingBookings());
   *  before the scheduler starts (main.ts). The method takes no user
   *  and matches the hook's DailyTask shape `() => Promise<unknown>`;
   *  it is idempotent and safe to run daily (the UPDATE claims each
   *  stale row once — a concurrent run finds nothing left to claim).
   *  POST /bookings/expire-stale below is the owner-only manual
   *  trigger (same rule, same method) for tests and the owner panel.
   */
  async expireStaleAwaitingBookings(): Promise<{ expired: number; bookingIds: string[]; expiredAt: string }> {
    const cutoff = new Date(Date.now() - BOOKING_HOLD_MS);
    // TypeORM quirk: ds.query() for UPDATE/DELETE returns
    // [rows, affectedCount], NOT the rows array — destructuring [0]
    // is what makes `claimed` the RETURNING rows (an earlier version
    // iterated the tuple itself, so row.userId was undefined and the
    // notify insert blew up on notifications.userId NOT NULL — while
    // the UPDATE had already committed and the booking read cancelled).
    const [claimedRows]: [{ id: string; bookingNumber: string; userId: string; vendorId: string | null }[], number] =
      await this.ds.query(
        `UPDATE bookings SET status = 'cancelled'
         WHERE status = 'awaiting_payment_confirmation'
           AND "paymentStatus" = 'awaiting_payment_confirmation'
           AND ("receiptStatus" IS NULL OR "receiptStatus" <> 'pending')
           AND "createdAt" < $1
         RETURNING id, "bookingNumber", "userId", "vendorId"`,
        [cutoff],
      );
    const claimed = claimedRows ?? [];
    for (const row of claimed) {
      await this.audit.save(this.audit.create({
        // No actorId: this is a SYSTEM action (the daily expiry), not
        // a user action — the column stays NULL; 'system' in details
        // marks the origin.
        action: 'booking.expired_unpaid', resourceType: 'booking',
        resourceId: row.id,
        details: { bookingNumber: row.bookingNumber, vendorId: row.vendorId, holdHours: 24, actor: 'system' },
      }));
      await this.notify(row.userId, 'booking', 'انتهت مهلة الدفع لحجزك',
        `انتهت مهلة الـ 24 ساعة لدفع حجزك ${row.bookingNumber} دون تأكيد الدفع، فأُلغي الحجز وتحرّرت فترته — تقدر تحجز من جديد في أي وقت.`,
        { bookingId: row.id, merchantName: (await this.merchantNameOf(row.vendorId)), vendorId: row.vendorId });
      // FINISH-LINE (notifications-audit): the expiry freed the
      // vendor's slot but told him nothing — and the owner never saw
      // the auto-cancel either.
      const _exV = row.vendorId ? await this.vendors.findOne({ where: { id: row.vendorId } }) : null;
      const _exData = { bookingId: row.id, merchantName: _exV?.nameAr ?? null, vendorId: row.vendorId };
      if (_exV) {
        await this.notify(_exV.ownerId, 'booking', 'أُلغي حجز منتهي المهلة', `انتهت مهلة الدفع للحجز ${row.bookingNumber} دون تأكيد، فأُلغي الحجز وتحرّرت فترته`, _exData);
      }
      await this.notifyAdmins('booking', 'أُلغي حجز منتهي المهلة', `انتهت مهلة الدفع للحجز ${row.bookingNumber} دون تأكيد، فأُلغي وتحرّرت فترته — النشاط: «${_exV?.nameAr ?? ''}»`, _exData, _exV ? [_exV.ownerId] : []);
      if (_exV) {
        await this.notifyVendorTeamWithPerm(_exV, 'bookings.view', 'booking', 'أُلغي حجز منتهي المهلة',
          `انتهت مهلة الدفع للحجز ${row.bookingNumber} دون تأكيد، فأُلغي الحجز وتحرّرت فترته في نشاط «${_exV.nameAr}»`,
          { ..._exData, customerId: row.userId });
      }
    }
    return { expired: claimed.length, bookingIds: claimed.map((r) => r.id), expiredAt: new Date().toISOString() };
  }

  /** Owner-only manual trigger for the expiry rule above (tests +
   *  owner panel). Same rule, same method — the scheduler path calls
   *  expireStaleAwaitingBookings() directly, without a user. */
  async runStaleBookingExpiry(user: AuthedUser) {
    await this.assertOwner(user, 'stale_orders.manage');
    return this.expireStaleAwaitingBookings();
  }

  /** Fix round 14 — direct admin refund of a paid BOOKING (the order
   *  endpoint POST /orders/:id/refund had no booking twin). Same
   *  contract: admin only, idempotent on idempotencyKey, approves/
   *  creates the refund request and credits the customer's
   *  refunds-only wallet.
   *  R2-D101 — نفس قاعدة الطلب: الجزئي لا يلغي الحجز ولا يصفّر
   *  عمولة التأجير (على الصافي المحصّل)، والمتكرر مسموح حتى
   *  التراكمي = المحصّل، وعندها فقط 'refunded' + إلغاء غير
   *  المكتمل. معاملة واحدة تحت قفل كتابة على الحجز. */
  async refundBooking(bookingId: string, user: AuthedUser, amount?: number, reason?: string, idempotencyKey?: string) {
    if (idempotencyKey) {
      const prior = await this.idem.findOne({ where: { kind: 'refund', idempotencyKey } });
      if (prior) {
        if (prior.orderId !== bookingId) throw new ConflictException('مفتاح عدم التكرار ده اتستخدم قبل كده لحجز تاني — ابدأ عملية جديدة.');
        return this.presentBookingLoaded((await this.bookings.findOne({ where: { id: bookingId } }))!);
      }
    }
    // R55: a non-UUID bookingId must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const APPROVED = ['approved', 'cash_pending_admin', 'settled_cash', 'settled_wallet', 'settled_customer', 'disputed'];
    let b!: Booking;
    let refundAmount = 0;
    let cumulative = 0;
    let partial = false;
    let vendorId: string | null = null;
    let createdRequest: RefundRequest | null = null;
    let createdInput: { userId: string; vendorId: string; comp: RefundComputation; forceStatus: 'approved' } | null = null;
    try {
      await this.ds.transaction(async (em) => {
        const locked = await em.findOne(Booking, {
          where: { id: bookingId }, lock: { mode: 'pessimistic_write' },
        });
        if (!locked) throw new NotFoundException('الحجز غير موجود');
        b = locked;
        // Phase4 money: a partially-paid booking (hall deposit /
        // split mode) HAS collected money — the cap below is the
        // collected paidAmount, so a direct admin refund of the
        // deposit must work like the cancel path does. The old
        // paid-only gate forced a full cancel to return a deposit.
        if (b.paymentStatus !== 'paid' && b.paymentStatus !== 'partially_paid') {
          throw new BadRequestException('الحجز ده مفيهوش مبلغ محصّل يتسترد — الاسترداد بعد تحصيل الدفع بس.');
        }
        const collectedPaymentStatus = b.paymentStatus;
        // السقف هو المحصّل فعلًا لا إجمالي الحجز — نفس الدالة
        // القانونية لمسار الإلغاء (bookingConfirmedPaidAmount):
        // جزئي بلا paidAmount متتبع أو إيصال لسه معلّق = صفر مؤكد،
        // فلا يُسترد مال لم يُدفع (النسخة القديمة كانت تسقط على
        // totalPrice كاملًا في الحالتين). القديم المدفوع كاملًا بلا
        // paidAmount يبقى بإجماليه كما كان.
        const collected = bookingConfirmedPaidAmount(b);
        const priorRows = await em.find(RefundRequest, { where: { bookingId: b.id } });
        const priorApproved = round2(priorRows
          .filter((r) => APPROVED.includes(r.status))
          .reduce((sum, r) => sum + Number(r.amount ?? 0), 0));
        const remaining = round2(collected - priorApproved);
        // MoneyWF audit: explicit raw-body amount is piastre-exact
        // or rejected (same policy as commission cash-paid) —
        // 10.005 silently rounding to a 10.01 wallet credit pays
        // money nobody authorised. Omitted amount = full remaining.
        if (amount !== undefined && amount !== null
          && (!Number.isFinite(Number(amount))
            || fromPiasters(toPiasters(Number(amount))) !== Number(amount))) {
          throw new BadRequestException('مبلغ الاسترداد لازم يكون بالقرش (خانتين عشريتين كحد أقصى)');
        }
        refundAmount = round2(amount ?? remaining);
        if (!(refundAmount > 0) || refundAmount > remaining) {
          throw new BadRequestException(`مبلغ الاسترداد لازم يكون أكبر من صفر وما يزيدش عن الباقي القابل للاسترداد من المحصّل فعلًا (${remaining} جنيه) — راجع المبلغ وحاول تاني.`);
        }
        cumulative = round2(priorApproved + refundAmount);
        partial = cumulative < collected;
        if (!partial) {
          b.paymentStatus = 'refunded';
          if (b.status !== 'completed') b.status = 'cancelled';
        }
        await em.save(Booking, b);
        if (idempotencyKey) {
          await em.save(PaymentConfirmation, em.create(PaymentConfirmation, {
            kind: 'refund', orderId: b.id, idempotencyKey, actorId: user.id, amount: refundAmount,
          }));
        }
        await em.save(AuditLog, em.create(AuditLog, {
          actorId: user.id, action: 'booking.refunded', resourceType: 'booking',
          resourceId: b.id,
          details: { amount: refundAmount, cumulative, partial, reason: reason ?? null },
        }));
        vendorId = await this.vendorIdForBooking(b);
        if (vendorId) {
          const pending = priorRows
            .filter((r) => r.status === 'pending')
            .sort((x, y) => +new Date(y.createdAt) - +new Date(x.createdAt))[0];
          if (pending) {
            pending.status = 'approved';
            pending.amount = refundAmount;
            pending.reviewedBy = user.id;
            pending.reviewedAt = new Date();
            await em.save(RefundRequest, pending);
            await this.creditWalletForApproved(pending, user, em, { markRefunded: !partial });
          } else {
            const comp: RefundComputation = {
              amount: refundAmount, rule: 'admin_direct',
              ruleLabelAr: partial ? 'استرداد جزئي مباشر معتمد من الإدارة' : 'استرداد مباشر معتمد من الإدارة',
              deliveryFeeIncluded: false, hoursUntilAppointment: null,
            };
            const { request, created } = await this.createRefundRequestTx(em, {
              userId: b.userId, vendorId, kind: 'booking', bookingId: b.id,
              comp, reason, actorId: user.id, forceStatus: 'approved',
              allowAdditionalRefund: true,
            });
            if (!created) {
              throw new ConflictException('يوجد طلب استرداد حي على هذا الحجز — حسمه أولًا قبل استرداد إضافي');
            }
            createdRequest = request;
            createdInput = { userId: b.userId, vendorId, comp, forceStatus: 'approved' };
            await this.creditWalletForApproved(request, user, em, { markRefunded: !partial });
          }
          if (partial) {
            // Preserve the ORIGINAL collection state: a partial
            // refund of a partially-paid booking must not flip it
            // to fully 'paid' — the balance is still owed.
            const fresh = await em.findOne(Booking, { where: { id: b.id } });
            if (fresh && fresh.paymentStatus !== collectedPaymentStatus) {
              fresh.paymentStatus = collectedPaymentStatus;
              await em.save(Booking, fresh);
              b = fresh;
            }
          }
        }
      });
    } catch (e) {
      if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505' && idempotencyKey) {
        return this.presentBookingLoaded(b);
      }
      throw e;
    }
    if (createdRequest && createdInput) {
      await this.notifyRefundCreated(createdRequest, createdInput);
    }
    const _r15bmn = await this.merchantNameOf(vendorId);
    await this.notify(b.userId, 'refund', 'تم اعتماد الاسترداد', `اعتُمد استرداد ${partial ? 'جزئي ' : ''}${refundAmount} جنيه للحجز ${b.bookingNumber} من «${_r15bmn ?? 'النشاط'}» — راجعه في «محفظتي»`, { bookingId: b.id, merchantName: _r15bmn, vendorId: vendorId ?? null });
    if (vendorId) {
      const _rbV = await this.vendors.findOne({ where: { id: vendorId } });
      if (_rbV) {
        const _rbCn = await this.customerNameOf(b.userId);
        await this.notify(_rbV.ownerId, 'refund', 'استرداد مباشر من نشاطك', `اعتُمد استرداد ${partial ? 'جزئي ' : ''}مباشر ${refundAmount} جنيه للحجز ${b.bookingNumber} لـ«${_rbCn ?? 'عميل'}» — سيُخصم من تسويتك القادمة${partial ? ' والحجز باقٍ كما هو' : ''}`, { bookingId: b.id, customerId: b.userId, customerName: _rbCn, merchantName: _r15bmn, vendorId });
        await this.notifyRefundTeam(_rbV.id, 'استرداد مباشر من نشاطك',
          `اعتُمد استرداد مباشر ${refundAmount} جنيه للحجز ${b.bookingNumber} في نشاط «${_rbV.nameAr}»`,
          { bookingId: b.id, customerId: b.userId }, user.id);
      }
    }
    const presented = await this.presentBookingLoaded(b);
    return { ...presented, refund: { amount: refundAmount, cumulative, partial, rule: 'admin_direct', ruleLabelAr: partial ? 'استرداد جزئي مباشر معتمد من الإدارة' : 'استرداد مباشر معتمد من الإدارة', deliveryFeeIncluded: false } };
  }

  /** Owner hard-delete of a booking (fix round 3, 2026-11-28, F6). The
   *  row is removed entirely, so its slot is free again by definition
   *  (the availability query only counts confirmed/awaiting rows, and
   *  the partial UNIQUE index only blocks those states). Audit-log
   *  entries are kept. */
  async deleteBooking(bookingId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(bookingId)) throw new NotFoundException('الحجز غير موجود');
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('الحجز غير موجود');
    // Own-activity delegation (bookings.delete team grant at the
    // booking's vendor — resource/product vendor when the row
    // itself carries none); owner / platform delegate unchanged.
    const deleteVendorId = await this.vendorIdForBooking(b);
    await assertOwnerOrGrantedForVendor(
      this.ds, user, deleteVendorId, ['bookings.delete']);
    const deleteVendor = deleteVendorId
      ? await this.vendors.findOne({ where: { id: deleteVendorId } }) : null;
    await this.assertTeamResourceScope(user, deleteVendor, 'bookings.delete', b.resourceId);
    await this.bookings.remove(b);
    // Fix round 14 — the booking's receipt rows go with it (same rule
    // as deleteOrder: receipt rows are the booking's, not history).
    await this.receipts.delete({ bookingId });
    // جولة إصلاح تدقيق الأدوار (F18) — طلبات الاسترداد المرتبطة
    // بالحجز تبقى بعد حذفه (مثل الطلب): رقم الحجز في لقطة
    // RefundRequest.bookingNumber مع علامة bookingDeleted في العرض.
    // إشعارات الجرس التي تشير إليه تُحذف (رابط ميت).
    await this.notifications.createQueryBuilder().delete()
      .where("data ->> 'bookingId' = :id", { id: bookingId }).execute();
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'booking.deleted', resourceType: 'booking',
      resourceId: bookingId, details: { bookingNumber: b.bookingNumber, resourceId: b.resourceId, date: b.date, startTime: b.startTime },
    }));
    return { deleted: true, bookingId, bookingNumber: b.bookingNumber };
  }

  /** R64 (D1-3) — حذف مهمة توصيل واحدة (مالك فقط، نمط F6). 409 في
   *  حالتين: المهمة في الطريق (accepted/picked_up/on_way — مسؤول
   *  التوصيل يحملها الآن)، أو مهمة جماعية لأكثر من طلب (احذف الطلبات
   *  أولًا حتى لا تنفك طلبات أخرى بصمت). المهمة المعلّقة أو المنتهية
   *  أو الملغاة لطلب واحد تُحذف مباشرة. لا حاجة لتحرير مسؤول: المعلّقة
   *  لم يُسند إليها أحد بعد (العرض لا يقلب التوافر)، والمنتهية
   *  حرّرته أصلًا. */
  async deleteDelivery(id: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('مهمة التوصيل غير موجودة');
    const d = await this.deliveries.findOne({ where: { id } });
    if (!d) throw new NotFoundException('مهمة التوصيل غير موجودة');
    // Own-activity delegation: the delivery's vendor is its anchor
    // order's vendor; explicit deliveries.delete team grant there
    // passes, other activity = 403 (group jobs still 409 below).
    const anchor = await this.orders.findOne({ where: { id: d.orderId } });
    await assertOwnerOrGrantedForVendor(this.ds, user, anchor?.vendorId ?? null, ['deliveries.delete']);
    if (['accepted', 'picked_up', 'on_way'].includes(d.status)) {
      throw new ConflictException('ماينفعش تمسح مهمة التوصيل دي: مندوب شايلها دلوقتي — استنى لما تتسلّم أو تتلغي');
    }
    const members = d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId];
    if (members.length > 1) {
      throw new ConflictException('ماينفعش تمسح مهمة التوصيل دي: شايلة طلبات متعددة — امسح الطلبات الأول');
    }
    await this.deliveries.remove(d);
    const actor = await this.users.findOne({ where: { id: user.id } });
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: actor?.fullName ?? null,
      action: 'delivery.deleted', resourceType: 'delivery', resourceId: id,
      resourceName: null, details: { orderId: d.orderId, status: d.status },
    }));
    return { deleted: true, deliveryId: id, orderId: d.orderId };
  }

  /** R64 (D1-4) — حذف طلب استرداد واحد (مالك فقط، نمط F6). 409 ما دام
   *  القرار المالي مفتوحًا (pending / cash_pending_admin) — يُسوَّى
   *  أو يُرفض أولًا، لا يُحذف. الحالات النهائية (approved / rejected /
   *  settled_cash / settled_wallet) تُحذف مباشرة؛ سطور سجل المحفظة
   *  تبقى (المال الذي تحرك فعلًا يظل مسجلًا — مبدأ D5). */
  async deleteRefund(id: string, user: AuthedUser) {
    await this.assertOwner(user, 'refunds.delete');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الاسترداد غير موجود');
    const r = await this.refunds.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الاسترداد غير موجود');
    if (['pending', 'cash_pending_admin', 'disputed'].includes(r.status)) {
      throw new ConflictException('مينفعش حذف طلب الاسترداد ده وهو لسه ما اتسوّاش — اعتمده أو ارفضه أو سوّيه الأول.');
    }
    // Finance audit #18: deleting an approved/settled refund erased
    // it from the cumulative cap, reopening a second full refund.
    // Only rejected / zero rows are deletable; money rows are ledger
    // history and stay.
    if (r.status !== 'rejected' && Number(r.amount) > 0) {
      throw new ConflictException('مينفعش حذف استرداد معتمد أو مسوّى — ده سجل مال وسقفه بيتحسب منه');
    }
    await this.refunds.remove(r);
    const actor = await this.users.findOne({ where: { id: user.id } });
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: actor?.fullName ?? null,
      action: 'refund.deleted', resourceType: 'refund_request', resourceId: id,
      resourceName: r.requestNumber,
      details: { requestNumber: r.requestNumber, kind: r.kind, status: r.status, vendorId: r.vendorId },
    }));
    return { deleted: true, refundId: id, requestNumber: r.requestNumber };
  }

  /** R64 (D1-5) — حذف إيصال دفع واحد (مالك فقط، نمط F6). الإيصال
   *  دليل حي على دفع جارٍ: 409 ما دام الأب حيًا (طلب غير ملغًى/مسلَّم،
   *  حجز مؤكد أو بانتظار تأكيد الدفع، إعلان معتمد أو قيد المراجعة) أو
   *  ما دام الإيصال نفسه هو الدليل الحي على دفع بانتظار التأكيد
   *  (paymentStatus = receipt_submitted). يُسمح بالحذف حين يكون
   *  الإيصال مرفوضًا، أو حين يكون الأب منتهيًا (أو محذوفًا أصلًا —
   *  تنظيف إيصال يتيم). التدقيق لا يحمل أرقام إيصالات ولا مبالغ أبدًا
   *  (D12) — النوع والحالة والروابط فقط. */
  async deleteReceipt(id: string, user: AuthedUser) {
    await this.assertOwner(user, 'receipts.delete');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('إيصال الدفع غير موجود');
    const r = await this.receipts.findOne({ where: { id } });
    if (!r) throw new NotFoundException('إيصال الدفع غير موجود');
    if (r.status !== 'rejected') {
      if (r.orderId) {
        const o = await this.orders.findOne({ where: { id: r.orderId } });
        // الأب النهائي (ملغى/مسلَّم) يُحرَّر إيصاله؛ شرط «إيصال
        // قيد المراجعة» ينطبق فقط ما دام الطلب حيًا — بعد الإلغاء
        // تبقى paymentStatus على receipt_submitted فلا يجوز أن
        // تمنع الحذف إلى الأبد (وجدها اختبار R64).
        const orderLive = o && !['cancelled', 'delivered'].includes(o.status);
        if (orderLive) {
          throw new ConflictException('ماينفعش تمسح الإيصال ده: طلبه لسه نشط — ألغِ الطلب أو كمّله الأول');
        }
        if (orderLive && o.paymentStatus === 'receipt_submitted') {
          throw new ConflictException('ماينفعش تمسح الإيصال ده: هو دليل دفع مستني التأكيد');
        }
      }
      if (r.bookingId) {
        const b = await this.bookings.findOne({ where: { id: r.bookingId } });
        const bookingLive = b && ['confirmed', 'awaiting_payment_confirmation'].includes(b.status);
        if (bookingLive) {
          throw new ConflictException('ماينفعش تمسح الإيصال ده: حجزه لسه نشط — ألغِ الحجز أو كمّله الأول');
        }
        if (bookingLive && b.paymentStatus === 'receipt_submitted') {
          throw new ConflictException('ماينفعش تمسح الإيصال ده: هو دليل دفع مستني التأكيد');
        }
      }
      if (r.adId) {
        const a = await this.ds.getRepository(AdCampaign).findOne({ where: { id: r.adId } });
        if (a && !['rejected', 'stopped', 'banned'].includes(a.status)) {
          throw new ConflictException('ماينفعش تمسح الإيصال ده: إعلانه لسه نشط');
        }
      }
    }
    await this.receipts.remove(r);
    // R64 Path A (D19) — صورة الإيصال في الدلو تُحذف مع الإيصال
    // (best-effort: فشل التخزين لا يمنع حذف الصف).
    const receiptPhotoPath = extractStoragePath(r.receiptPhotoUrl, [r.userId, user.id]);
    if (receiptPhotoPath) {
      try { await this.uploads.removeObject(receiptPhotoPath); } catch { /* best effort — لا يمنع الحذف */ }
    }
    const actor = await this.users.findOne({ where: { id: user.id } });
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: actor?.fullName ?? null,
      action: 'receipt.deleted', resourceType: 'payment_receipt', resourceId: id,
      resourceName: null,
      details: { kind: r.kind, status: r.status, orderId: r.orderId ?? null, bookingId: r.bookingId ?? null, adId: r.adId ?? null, vendorId: r.vendorId },
    }));
    return { deleted: true, receiptId: id };
  }

  // ---------------- DELIVERIES (courier pool) ----------------
  async pool(user: AuthedUser) {
    // Fix round 10 (D-02): the owner used to 403 here on EVERY boot —
    // pool() demanded an approved Courier record, which the owner
    // never has. The owner sees the whole pending pool (same shape as
    // a courier's pool, unfiltered); couriers keep the approved-only
    // path below.
    if (user.role === 'admin') {
      const all = await this.enrichDeliveries(await this.deliveries.find({
        where: [{ status: 'pending' }],
        order: { createdAt: 'ASC' },
      }));
      // Finish-line DATA (F17 legacy rows) — a pickup order needs no
      // courier, so its leftover 0-fee task never belongs in the pool
      // (new pickup orders create no task at all since F17; this
      // covers the pre-fix rows still stored). Owner/vendor lists
      // keep them, flagged isPickup.
      return all.filter((d) => !d.isPickup);
    }
    const c = await this.couriers.findOne({ where: { userId: user.id } });
    if (!c || c.status !== 'approved') throw new ForbiddenException('المندوب لسه مش معتمد');
    // Finish-line onboarding: an approved courier with no delivery
    // profile yet (no vehicle / no coverage areas) sees no pool —
    // the join page promises tasks appear only after he completes
    // «بيانات التوصيل».
    if (courierProfileIncomplete(c)) throw new ForbiddenException(COURIER_PROFILE_INCOMPLETE_MSG);
    // R35 courier fix (S10-D6) + W-GPS unified pool: the pool is scoped
    // to the requesting courier — unassigned jobs plus jobs offered to
    // ME only, from ALL sections. Jobs offered to another courier must
    // not leak to me (the frontend hid them, the API returned them).
    // R35 courier fix (S10-D2) / W-GPS (D2): jobs I refused are
    // excluded too — I am never re-offered them.
    const list = await this.deliveries.find({
      where: [{ status: 'pending' }],
      order: { createdAt: 'ASC' },
    });
    const mine = list.filter((d) => (!d.courierId || d.courierId === c.id) && !(d.declinedCourierIds ?? []).includes(c.id));
    // Finish-line DATA (F17 legacy rows) — same pickup exclusion as
    // the owner branch above: a courier is never offered a pickup
    // job, new or legacy.
    return (await this.enrichDeliveries(mine)).filter((d) => !d.isPickup);
  }

  /** Deliveries of the vendor's own orders (for his panel: assign a free
   *  courier, follow the task). Admin sees everything. */
  async vendorDeliveries(user: AuthedUser) {
    if (user.role === 'admin') {
      return this.enrichDeliveries(await this.deliveries.find({ order: { createdAt: 'DESC' } }));
    }
    // R35 — role-column free + scoped: a vendor reads his businesses'
    // deliveries; a scoped employee reads his scope vendor's. The route
    // guard requires `deliveries.assign` (not `.view`), so the scoping
    // check uses the same perm the guard already enforced.
    const ids = await this.readableVendorIds(user, 'deliveries.assign');
    if (!ids.length) throw new ForbiddenException('حسابك مش حساب تاجر');
    const orders = await this.orders.find({ where: ids.map((id) => ({ vendorId: id })) });
    const orderIds = orders.map((o) => o.id);
    if (!orderIds.length) return [];
    return this.enrichDeliveries(await this.deliveries.find({
      where: orderIds.map((id) => ({ orderId: id })), order: { createdAt: 'DESC' },
    }));
  }

  /** Fix round 18 (B-08, A-03) — the OWNER's delivery tab: every
   *  delivery, newest first, in the SAME row shape as
   *  GET /deliveries/vendor (enrichDelivery: order number, vendor,
   *  courier id/name or null, status, fee, addresses). Owner-only —
   *  the DB role is checked here, not just the JWT (same pattern as
   *  assertOwner); a vendor caller gets 403 (he has /deliveries/vendor
   *  for his own rows). Optional filters: ?status= (e.g. pending),
   *  ?vendorId= (anchor order's vendor), ?courierId=.
   *
   *  Implementer check (spec B-08): GET /ops/center does NOT cover
   *  this — it returns lateOrders (>1h old, confirmed/preparing/
   *  on_way), openIssues, courierStatus counts and stale bookings, and
   *  carries NO delivery rows at all (no pending/unassigned jobs, no
   *  fee, no courier link). The endpoint is therefore needed, and the
   *  frontend reads it (P18-19), not W4.ops. */
  async ownerDeliveries(user: AuthedUser, q: { status?: string; vendorId?: string; courierId?: string } = {}) {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser) throw new ForbiddenException('عرض كل مهام التوصيل لمالك المنصة بس');
    // R35 (D-57): staff employees (customRoleId) holding
    // `deliveries.view` get the same server-backed delivery list as
    // the owner — the controller guard already enforces that
    // permission; this resolves the effective permissions from the DB
    // (never the JWT claim alone). Base-role vendors/couriers/
    // customers are NOT admitted here even though they hold
    // `deliveries.view` — they have /deliveries/vendor and
    // /deliveries/pool for their own rows. A scoped employee
    // (scopeVendorId) sees only his vendor's deliveries.
    // F32: the custom role must be the ACTIVE one from
    // effectivePermissions — a suspended employee keeps the raw column
    // value but his role is frozen, so he falls back to a plain
    // customer here (403) instead of reading all deliveries.
    let scopeVendorId: string | null = null;
    if (dbUser.role !== 'admin') {
      const eff = await effectivePermissions(this.ds, user);
      if (!eff.customRoleId) throw new ForbiddenException('عرض كل مهام التوصيل لمالك المنصة بس');
      if (!eff.permissions.includes('*') && !eff.permissions.includes('deliveries.view')) {
        throw new ForbiddenException('عرض كل مهام التوصيل لمالك المنصة بس');
      }
      scopeVendorId = eff.scopeVendorId;
    }
    const where: Record<string, unknown> = {};
    if (q.status) where.status = q.status;
    // R55: a non-UUID courierId can match no delivery (unknown UUIDs return
    // []) — never let it reach Postgres as a uuid cast and 500.
    if (q.courierId) {
      if (!UUID_RE.test(q.courierId)) return [];
      where.courierId = q.courierId;
    }
    let list = await this.deliveries.find({ where, order: { createdAt: 'DESC' } });
    if (scopeVendorId) {
      const vOrders = await this.orders.find({ where: { vendorId: scopeVendorId } });
      const ids = new Set(vOrders.map((o) => o.id));
      list = list.filter((d) => ids.has(d.orderId) || (d.groupOrderIds ?? []).some((id) => ids.has(id)));
    }
    if (q.vendorId) {
      // A delivery carries no vendor column — its vendor is the anchor
      // order's vendor (group jobs anchor at one order).
      const vOrders = await this.orders.find({ where: { vendorId: q.vendorId } });
      const ids = new Set(vOrders.map((o) => o.id));
      list = list.filter((d) => ids.has(d.orderId));
    }
    return this.enrichDeliveries(list);
  }

  async availableCouriers(user: AuthedUser, q: { vendorId?: string; deliveryId?: string } = {}) {
    // Vendor sees all FREE (available + approved) couriers to tap one.
    // Availability is the EFFECTIVE value (single truth shared with the
    // owner team list — see PeopleService.effectiveAvailability), and
    // live location is included so the vendor sees the nearest courier.
    // R35 — role-column free + scoped: a scoped employee acting for his
    // vendor reads the same list (he assigns on the vendor's behalf).
    // The route guard requires `deliveries.assign`, so the scoping
    // check uses the same perm the guard already enforced.
    // Platform delegate (unscoped custom role carrying the route
    // code deliveries.assign) staffs any vendor's delivery like
    // the owner; a scoped holder stays confined to his vendor via
    // readableVendorIds, and a plain vendor to his own businesses
    // (deliveries.assign in the vendor base is not a platform grant).
    let platform = false;
    try {
      await this.assertPlatformDelegate(user, ['deliveries.assign'], 'حسابك مش حساب تاجر');
      platform = true;
    } catch { platform = false; }
    const ids = await this.readableVendorIds(user, 'deliveries.assign');
    if (!ids.length && !platform) throw new ForbiddenException('حسابك مش حساب تاجر');
    // F17 — ordering prefers FRESH locations: a courier whose position
    // was reported in the last 10 minutes sorts first, then couriers
    // with any (stale) location, then couriers with no location at all.
    // R35 — ?vendorId= orders by TRUE distance (haversine over the
    // vendor's registered place coordinates and each courier's live
    // position) inside the fresh set; see sortCouriersForVendor in
    // delivery-math.ts. Without a vendorId, or when the vendor has no
    // coordinates, every distanceKm is null and the order is exactly
    // the old F17 fresh-first order. A vendorId that is not one of the
    // caller's own vendors (and the caller is not the owner) is 403.
    const mine = ids.length
      ? await this.vendors.find({ where: ids.map((id) => ({ id })) })
      : [];
    if (!mine.length && !platform) throw new ForbiddenException('حسابك مش حساب تاجر');
    let vendor: { lat?: number | null; lng?: number | null } | null = null;
    if (q.vendorId) {
      vendor = mine.find((v) => v.id === q.vendorId) ?? null;
      // R54 (500 fix): a non-UUID vendorId must never reach Postgres
      // as a uuid cast (QueryFailedError → 500). Only look it up when
      // it is a UUID; otherwise it is simply "not your vendor" (403),
      // exactly like a well-formed but unknown vendorId.
      if (!vendor && platform && UUID_RE.test(q.vendorId)) {
        vendor = await this.vendors.findOne({ where: { id: q.vendorId } });
      }
      if (!vendor) throw new ForbiddenException('النشاط ده مش بتاعك');
    }
    // R35 (D2): when the vendor is staffing ONE delivery, couriers
    // who refused that job are not offered again for it.
    let declinedForDelivery: Set<string> | null = null;
    let deliveryRow: Delivery | null = null;
    if (q.deliveryId) {
      // R54 (500 fix): Delivery.id is a uuid column — a non-UUID
      // deliveryId (e.g. an ORDER code like DN-MX26V1VD-OKN8, the live
      // 2026-12-05 repro) used to reach Postgres as a uuid cast and
      // 500 (QueryFailedError "invalid input syntax for type uuid").
      // Only look it up when it is a UUID; a non-UUID id is treated
      // exactly like a well-formed but unknown deliveryId — no
      // declined-filter, no vendor resolution, 200 with the full list
      // (the deliveryId here is an optional filter hint on a list
      // endpoint, not the resource being fetched).
      if (UUID_RE.test(q.deliveryId)) {
        deliveryRow = await this.deliveries.findOne({ where: { id: q.deliveryId } });
        if (deliveryRow) declinedForDelivery = new Set(deliveryRow.declinedCourierIds ?? []);
      }
    }
    // R53: the assign dialog used to drop deliveryId along with an
    // unresolvable vendorId, so the whole query went out bare and
    // every distanceKm was null. When the caller passed a deliveryId
    // but no vendorId, resolve the vendor from the delivery's anchor
    // order instead — the distance is measured from the business the
    // DELIVERY belongs to. The resolved vendor must still be one of
    // the caller's readable vendors (or any vendor for the owner),
    // else 403 exactly like the ?vendorId= path.
    if (!vendor && deliveryRow) {
      const anchor = await this.orders.findOne({ where: { id: deliveryRow.orderId } });
      if (anchor) {
        const dv = mine.find((v) => v.id === anchor.vendorId) ?? null;
        if (dv) vendor = dv;
        else if (platform) {
          vendor = await this.vendors.findOne({ where: { id: anchor.vendorId ?? IsNull() } });
        } else {
          throw new ForbiddenException('النشاط ده مش بتاعك');
        }
      }
    }    const all = await this.couriers.find({ where: { status: 'approved' } });
    const eff = await this.people.effectiveAvailability(all);
    const users = all.length
      ? await this.users.find({ where: all.map((c) => ({ id: c.userId })) })
      : [];
    const byId: Record<string, (typeof users)[number]> = {};
    users.forEach((u) => { byId[u.id] = u; });
    const freshCutoff = Date.now() - FRESH_LOCATION_MINUTES * 60 * 1000;
    // Fix round 4: strip a leading «شركة» before labelling (a name
    // typed as «شركة X» used to render «شركة شركة X»).
    const affiliationLabel = (c: Courier) => {
      const name = c.company?.trim().replace(/^شركة\s+/, '').trim();
      return name ? `شركة ${name}` : 'حر';
    };
    const rows = all
      .filter((c) => eff.get(c.id)?.availability === 'available')
      // Finish-line onboarding: a courier whose delivery profile is
      // still empty (no vehicle / no coverage areas) cannot take a job
      // yet — never offer him to a vendor.
      .filter((c) => !courierProfileIncomplete(c))
      .filter((c) => !declinedForDelivery || !declinedForDelivery.has(c.id))
      .map((c) => ({
        ...c,
        availability: 'available',
        hasActiveDelivery: false,
        name: byId[c.userId]?.fullName ?? '', phone: byId[c.userId]?.phone ?? null,
        company: c.company ?? null,
        affiliationLabel: affiliationLabel(c),
        hasFreshLocation: !!(c.lat != null && c.lng != null && c.lastLocationAt && new Date(c.lastLocationAt).getTime() >= freshCutoff),
        hasLocation: c.lat != null && c.lng != null,
      }));
    return sortCouriersForVendor(
      vendor ? { lat: vendor.lat ?? null, lng: vendor.lng ?? null } : null,
      rows,
    );
  }

  /** Vendor taps a specific courier: the task is offered to him; he accepts/rejects online.
   *  R35 courier fix (S9-D7): the whole offer runs in ONE transaction
   *  with the courier row locked FIRST (then the delivery row), so two
   *  vendors offering the same courier at the same instant serialise
   *  on the courier lock — the loser sees the winner's pending offer
   *  and is refused instead of both succeeding.
   *  R35 courier fix (S10-D3): the check is the EFFECTIVE availability
   *  (same definition as the free list): a stale delivery-driven
   *  'busy' flag with no active delivery is healed in-transaction
   *  and the offer proceeds — the vendor no longer gets a 400 for a
   *  courier his own free list shows. A manual off-duty 'busy' is
   *  never healed and still refuses.
   *  R35 courier fix (S10-D2): a courier who declined this job can
   *  never be re-offered it. */
  async assign(deliveryId: string, user: AuthedUser, courierId: string) {
    // R36 (REPORT-3X D-V3-1, decision 7): a null / missing / non-UUID
    // courierId must 400, never reach TypeORM as a where-condition
    // value and 500 ("Null value encountered in property
    // 'Courier.id'"). A well-formed but unknown UUID still takes the
    // existing 'المندوب غير متاح دلوقتي' 400 below.
    if (typeof courierId !== 'string' || !UUID_RE.test(courierId)) {
      throw new BadRequestException('معرّف المندوب غير صحيح');
    }
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(deliveryId)) throw new NotFoundException('مهمة التوصيل غير موجودة');
    const d0 = await this.deliveries.findOne({ where: { id: deliveryId } });
    if (!d0) throw new NotFoundException('مهمة التوصيل غير موجودة');
    const o = await this.orders.findOne({ where: { id: d0.orderId } });
    // Fix round 14: a group job belongs to every merchant in it — any
    // of them (or the owner) may offer it to a courier.
    const groupIds = d0.groupOrderIds?.length ? d0.groupOrderIds : [d0.orderId];
    const groupOrders = groupIds.length > 1
      ? await this.orders.find({ where: groupIds.map((id) => ({ id })) })
      : (o ? [o] : []);
    const groupVendors = groupOrders.length
      ? await this.vendors.find({ where: [...new Set(groupOrders.map((g) => g.vendorId).filter((x): x is string => !!x))].map((id) => ({ id })) })
      : [];
    const v = o ? groupVendors.find((x) => x.id === o.vendorId) ?? null : null;
    // فريق ٤ جولة ١ (2026-12-12): موظف فريق أي تاجر في المهمة
    // المجمّعة بصلاحية deliveries.assign الممنوحة صراحةً يسند زي
    // صاحب النشاط (أحمد: أي صلاحية تاجر يقدر يديها لموظفيه) —
    // قبل كده الصلاحية قابلة للمنح لكن الإسناد صاحب-بس فميتة.
    // Platform delegate: unscoped custom role carrying the route
    // code deliveries.assign assigns any vendor's task (the vendor
    // base code alone is NOT a platform grant). A scoped holder
    // assigns only his scoped vendor's tasks, like a team member.
    let platform = false;
    try {
      await this.assertPlatformDelegate(user, ['deliveries.assign'],
        'إسناد المندوب لصاحب النشاط أو موظفه بصلاحية إسناد التوصيل بس');
      platform = true;
    } catch { platform = false; }
    let teamVendorIds: string[] = [];
    if (!platform && !groupVendors.some((x) => x.ownerId === user.id)) {
      const teamRows = await this.ds.getRepository(VendorTeamMember).find({
        where: { userId: user.id },
      });
      teamVendorIds = [];
      for (const r of teamRows) {
        if (groupVendors.some((x) => x.id === r.vendorId)
          && await teamRowGrantsWithToggles(this.ds, r, 'deliveries.assign')) {
          teamVendorIds.push(r.vendorId);
        }
      }
      if (!teamVendorIds.length) {
        const eff = await effectivePermissions(this.ds, user);
        if (eff.scopeVendorId
          && (eff.customRolePermissions ?? []).includes('deliveries.assign')
          && groupVendors.some((x) => x.id === eff.scopeVendorId)) {
          teamVendorIds = [eff.scopeVendorId];
        }
      }
      if (!teamVendorIds.length) {
        throw new ForbiddenException('إسناد المندوب لصاحب النشاط أو موظفه بصلاحية إسناد التوصيل بس');
      }
    }
    // تجميد النشاط: إسناد توصيل كتابة جانب تاجر — نشاط مجمّد يملكه
    // الفاعل ما يسندش؛ المالك/موظف المنصة المخوّل مستثنى (إلا على
    // نشاطه هو، فالتجميد يقفله كتاجر).
    for (const gv of groupVendors) {
      if (platform && gv.ownerId !== user.id) continue;
      if (gv.ownerId === user.id || teamVendorIds.includes(gv.id)) assertActivityNotFrozen(gv);
    }
    const d = await this.ds.transaction(async (tx) => {
      // Courier row locked FIRST: concurrent assigns of the same
      // courier serialise here (lock ordering courier -> delivery
      // avoids the delivery-then-courier deadlock).
      const c = await tx.findOne(Courier, {
        where: { id: courierId, status: 'approved' },
        lock: { mode: 'pessimistic_write' },
      });
      if (!c) throw new BadRequestException('المندوب غير متاح دلوقتي');
      // Finish-line onboarding: never offer a job to a courier whose
      // delivery profile is still empty — he cannot take it yet.
      if (courierProfileIncomplete(c)) throw new BadRequestException(COURIER_PROFILE_INCOMPLETE_MSG);
      const row = await tx.findOne(Delivery, { where: { id: deliveryId }, lock: { mode: 'pessimistic_write' } });
      if (!row) throw new NotFoundException('مهمة التوصيل غير موجودة');
      // R3-D113: أول إسناد يكسب — أي إسناد قائم (حتى لنفس المندوب)
      // يجعل أي assign آخر 409 عربيًا واضحًا، تحت قفل صف المهمة
      // فالسباق يتسلسل ولا إسناد صامت فوق إسناد ولا إشعار مكرر.
      // (قبل كده تكرار نفس المندوب كان يرجع 201 «idempotent» لكن
      // الإشعار بعد المعاملة كان يُرسل ثانية — نجاحان وإشعاران.
      // تغيير الإسناد المقصود له مساره الصريح: reassign للإدارة
      // بعد القبول، ورفض المندوب يعيد المهمة للمجمّع قبل القبول.)
      if (row.status === 'pending' && row.courierId) {
        throw new ConflictException(row.courierId === courierId
          ? 'المهمة مسندة بالفعل إلى هذا المندوب'
          : 'المهمة مسندة بالفعل إلى مندوب آخر — لا يمكن إسنادها مرة أخرى');
      }
      // مهمة مقبولة/قيد التنفيذ: قفل القبول كما هو (400) — تغييرها
      // للإدارة فقط عبر reassign الصريح، لا عبر assign.
      if (row.status !== 'pending') throw new BadRequestException(`مهمة التوصيل حالتها «${row.status}»`);
      if ((row.declinedCourierIds ?? []).includes(courierId)) throw new BadRequestException('المندوب رفض مهمة التوصيل دي');
      // Effective availability, in-transaction (same rule as
      // PeopleService.effectiveAvailability): an active delivery
      // means busy; a stale delivery-driven 'busy' with no active
      // delivery is healed; a manual 'busy' stays busy.
      const active = await tx.findOne(Delivery, {
        where: [
          { courierId: c.id, status: 'accepted' },
          { courierId: c.id, status: 'picked_up' },
          { courierId: c.id, status: 'on_way' },
        ],
      });
      if (active) throw new BadRequestException('المندوب غير متاح دلوقتي');
      if (c.availability === 'busy' && c.availabilitySource !== 'manual') {
        c.availability = 'available';
        await tx.save(c);
      } else if (c.availability !== 'available') {
        throw new BadRequestException('المندوب غير متاح دلوقتي');
      }
      // No double-offer: he already holds a pending offer elsewhere.
      const offered = await tx.findOne(Delivery, { where: [{ courierId: c.id, status: 'pending' }] });
      if (offered) throw new ConflictException('هذا المندوب معروضة عليه مهمة توصيل أخرى بالفعل');
      row.courierId = courierId;
      await tx.save(row);
      return row;
    });
    // Notify AFTER the transaction commits (a rollback must not leave
    // a bell behind for an offer that never happened).
    const _r15dcnP = await this.customerPersonOf(o?.userId);
    const _r15dcn = _r15dcnP.name;
    const cu = await this.couriers.findOne({ where: { id: courierId } });
    if (cu) {
      await this.notify(cu.userId, 'delivery', 'مهمة توصيل جديدة', `مهمة توصيل معروضة عليك للطلب ${o?.orderNumber ?? 'غير محدد'} — «${titledCustomerNameStandalone(_r15dcnP.gender, _r15dcn)}» من «${v?.nameAr ?? 'نشاط'}»`, { deliveryId: d.id, orderId: d.orderId, customerId: o?.userId ?? null, customerName: _r15dcn, customerTitle: titledCustomerName(_r15dcnP.gender, _r15dcn) || null, merchantName: v?.nameAr ?? null, vendorId: v?.id ?? null, senderName: v?.nameAr ?? null, actorId: user.id });
    }
    if (v) {
      await this.notifyOwnerAndTeam(v, 'deliveries.view', 'delivery', 'اتعرضت مهمة توصيل على مندوب',
        `اتعرضت مهمة توصيل الطلب ${o?.orderNumber ?? ''} على مندوب — بانتظار قبوله`,
        { deliveryId: d.id, orderId: d.orderId, customerId: o?.userId ?? null, actionKind: 'delivery_review' }, user.id);
    }
    // S1: لا صف خام أبدًا — enrich يخفي قيمة كود التسليم عن غير العميل.
    return this.enrichDelivery(d);
  }

  /** R35 (D-58): the vendors of a delivery job — anchor order's vendor
   *  plus every group member's vendor. Shared by accept()/reject()
   *  notifications so the vendor(s) + owner learn of every refusal
   *  and acceptance. */
  private async deliveryVendors(d: Delivery) {
    const o = await this.orders.findOne({ where: { id: d.orderId } });
    const groupIds = d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId];
    const groupOrders = groupIds.length > 1
      ? await this.orders.find({ where: groupIds.map((id) => ({ id })) })
      : (o ? [o] : []);
    const groupVendors = groupOrders.length
      ? await this.vendors.find({ where: [...new Set(groupOrders.map((g) => g.vendorId).filter((x): x is string => !!x))].map((id) => ({ id })) })
      : [];
    const v = o ? groupVendors.find((x) => x.id === o.vendorId) ?? null : null;
    return { order: o, groupOrders, groupVendors, vendor: v };
  }

  /** R35 (D-58): courier accept/reject notifies the VENDOR(S) + the
   *  admins, mirroring assign() (which notifies the courier). The
   *  vendor must know his order is on its way — or back in the pool
   *  because the courier declined. Notifications go out AFTER the
   *  transaction commits, never inside it. Reuses deliveryVendors so
   *  there is ONE vendor-lookup path for accept/reject.
   *  بطاقة مهمة المندوب (أحمد 2026-12-08): عند القبول يعرف العميل
   *  والتاجر اسم المندوب ورقمه («هيروح يجيب الطلب» / «جاي يستلم») —
   *  الرقم يظهر في سياق الطلب فقط. 'apologized' = اعتذار المندوب بعد
   *  قبوله (المهمة ترجع للمجمّع)؛ نصوصها تختلف عن رفض العرض. */
  private async notifyDeliveryAcceptReject(d: Delivery, verb: 'accepted' | 'rejected' | 'apologized') {
    const { order: o, groupVendors } = await this.deliveryVendors(d);
    const courier = d.courierId ? await this.couriers.findOne({ where: { id: d.courierId } }) : null;
    const courierName = courier ? await this.customerNameOf(courier.userId) : null;
    // رقم المندوب من حسابه — يُذكر في نص الإشعار للعميل والتاجر فقط
    // (سياق الطلب)، ويُحمل في data ليظهر في صف المهمة عند الطرفين.
    const courierUser = courier ? await this.users.findOne({ where: { id: courier.userId } }) : null;
    const courierPhone = realPhone(courierUser?.phone) ?? null;
    const courierLabel = courierName ?? 'مسؤول التوصيل';
    const courierWithPhone = courierPhone ? `«${courierLabel}» (هاتف: ${courierPhone})` : `«${courierLabel}»`;
    const merchantName = groupVendors[0]?.nameAr ?? null;
    const _custP = o ? await this.customerPersonOf(o.userId) : { name: null, gender: null };
    const customerName = _custP.name;
    const data = {
      deliveryId: d.id, orderId: d.orderId, courierId: d.courierId,
      courierName, courierPhone, customerId: o?.userId ?? null, customerName,
      customerTitle: titledCustomerName(_custP.gender, _custP.name) || null,
      merchantName, vendorId: groupVendors[0]?.id ?? null,
      actionKind: 'delivery_review',
      // FINISH-LINE: the actor here is the courier, not the customer —
      // say so explicitly so the bell's «من:» line names him.
      senderName: courierName,
    };
    const title = verb === 'accepted' ? 'قَبِل مسؤول التوصيل مهمة التوصيل'
      : verb === 'apologized' ? 'اعتذر مسؤول التوصيل عن مهمة قبلها'
      : 'اعتذر مسؤول التوصيل عن مهمة التوصيل';
    const body = verb === 'accepted'
      ? `قَبِل مسؤول التوصيل ${courierWithPhone} مهمة توصيل الطلب ${o?.orderNumber ?? ''} — جاي يستلم الطلب من «${merchantName ?? 'النشاط'}»`
      : verb === 'apologized'
      ? `اعتذر مسؤول التوصيل ${courierWithPhone} عن مهمة توصيل الطلب ${o?.orderNumber ?? ''} بعد قبوله — عادت المهمة إلى قائمة المهام، اختر مسؤولًا آخر`
      : `اعتذر مسؤول التوصيل «${courierName ?? 'مسؤول التوصيل'}» عن مهمة توصيل الطلب ${o?.orderNumber ?? ''} — عادت المهمة إلى قائمة المهام، اختر مسؤولًا آخر`;
    const ownerIds = [...new Set(groupVendors.map((x) => x.ownerId))];
    for (const ownerId of ownerIds) {
      await this.notify(ownerId, 'delivery', title, body, data);
    }
    // R4-D412: موظف deliveries.view عند كل تاجر في المهمة.
    for (const gv of groupVendors) {
      await this.notifyVendorTeamWithPerm(gv, 'deliveries.view', 'delivery', title, body,
        { ...data, realActorId: courier?.userId ?? null }, courier?.userId);
    }
    // R4-D413: شركة المندوب عند الرفض/الاعتذار (القبول نسخته
    // الصريحة في accept() بعنوان «تم قبول الطلب»).
    if (verb !== 'accepted' && d.courierId) {
      await this.notifyCourierCompany(d.courierId,
        verb === 'apologized' ? 'اعتذر مندوبك عن مهمة قبلها' : 'رفض مندوبك مهمة توصيل',
        body, data, [...ownerIds, ...(o ? [o.userId] : [])]);
    }
    await this.notifyAdmins('delivery', title, `${body} — النشاط: «${merchantName ?? ''}»`, data, ownerIds);
    // FINISH-LINE (notifications-audit): the customer never learned
    // his order was on its way (or back in the pool) — the shared body
    // even says «الطلب في طريقه إليك», but only the vendor/owner
    // received it. The customer gets his own wording (the rejected
    // body tells the vendor to pick another courier — not the customer).
    if (o) {
      const customerBody = verb === 'accepted'
        ? `قَبِل مسؤول التوصيل ${courierWithPhone} مهمة توصيل طلبك ${o.orderNumber} — هيروح يجيب الطلب من «${merchantName ?? 'النشاط'}» والطلب في طريقه إليك`
        : verb === 'apologized'
        ? `اعتذر مسؤول التوصيل ${courierWithPhone} عن توصيل طلبك ${o.orderNumber} بعد قبوله — سنسند طلبك إلى مسؤول توصيل آخر`
        : `اعتذر مسؤول التوصيل «${courierName ?? 'مسؤول التوصيل'}» عن توصيل طلبك ${o.orderNumber} — سنسند طلبك إلى مسؤول توصيل آخر`;
      await this.notify(o.userId, 'delivery', title, customerBody, data);
    }
  }

  async accept(deliveryId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(deliveryId)) throw new NotFoundException('مهمة التوصيل غير موجودة');

    const accepted = await this.ds.transaction(async (tx) => {
      const c = await tx.findOne(Courier, { where: { userId: user.id, status: 'approved' }, lock: { mode: 'pessimistic_write' } });
      if (!c) throw new ForbiddenException('المندوب لسه مش معتمد');
      // Finish-line onboarding: no accepting a job before the delivery
      // profile (vehicle + coverage areas) is complete.
      if (courierProfileIncomplete(c)) throw new ForbiddenException(COURIER_PROFILE_INCOMPLETE_MSG);
      // R35 courier fix (S10-D3): effective availability, healed
      // in-transaction — a stale delivery-driven 'busy' with no
      // active delivery no longer 409s an accept. Manual off-duty
      // 'busy' is never healed.
      const active0 = await tx.findOne(Delivery, {
        where: [
          { courierId: c.id, status: 'accepted' },
          { courierId: c.id, status: 'picked_up' },
          { courierId: c.id, status: 'on_way' },
        ],
      });
      if (active0) throw new ConflictException('المندوب عنده مهمة توصيل نشطة أصلًا');
      if (c.availability === 'busy' && c.availabilitySource !== 'manual') {
        c.availability = 'available'; // healed below by the accept save
      } else if (c.availability !== 'available') {
        throw new ConflictException('المندوب مشغول دلوقتي');
      }      const d = await tx.findOne(Delivery, { where: { id: deliveryId }, lock: { mode: 'pessimistic_write' } });
      if (!d) throw new NotFoundException('مهمة التوصيل غير موجودة');
      if (d.status !== 'pending') throw new ConflictException(`مهمة التوصيل حالتها «${d.status}» أصلًا`);
      if (d.courierId && d.courierId !== c.id) throw new ConflictException('مهمة التوصيل دي معروضة على مندوب تاني');
      if ((d.declinedCourierIds ?? []).includes(c.id)) throw new ConflictException('إنت رفضت مهمة التوصيل دي قبل كده');      const active = await tx.findOne(Delivery, {
        where: [
          { courierId: c.id, status: 'accepted' },
          { courierId: c.id, status: 'picked_up' },
          { courierId: c.id, status: 'on_way' },
        ],
      });
      if (active) throw new ConflictException('المندوب عنده مهمة توصيل نشطة أصلًا');
      // R35 (D3): effective availability is enforced in the accept head
      // above (stale delivery-driven 'busy' healed, manual off-duty
      // still 409s) — by here c.availability is 'available'. (The
      // frontend pre-repair in w3CourierAccept stays as belt-and-braces.)
      d.courierId = c.id; d.status = 'accepted';
      c.availability = 'busy';
      c.availabilitySource = 'delivery';
      await tx.save(d); await tx.save(c);
      return { d, courierId: c.id, courierUserId: c.userId };
    });
    // R35 (D-58): acceptance notifies the vendor(s) + owner — mirror
    // of the reject notification. AFTER the transaction commits.
    await this.notifyDeliveryAcceptReject(accepted.d, 'accepted');
    // R4-D404 — لا نسخة مرآة للمندوب الفاعل عن قبوله هو؛ شركة
    // التوصيل التابع لها تأخذ نسخة «تم قبول الطلب» مباشرة (كانت
    // تصلها مرآةً من نسخة المندوب). المندوب الحر بلا شركة = بلا
    // نسخة إضافية. كود التسليم يُولد للعميل من لحظة القبول،
    // والقبول قبل وقت الجاهزية مسموح تمامًا — لا قيد على readyAt.
    const { order: _accO, groupVendors: _accV } = await this.deliveryVendors(accepted.d);
    try {
      const _accCourier = await this.couriers.findOne({ where: { id: accepted.courierId } });
      const _accCompany = _accCourier?.companyId
        ? await this.ds.getRepository(DeliveryCompany).findOne({ where: { id: _accCourier.companyId } })
        : null;
      const _accCompanyOwner = _accCompany?.ownerUserId ?? null;
      if (_accCompanyOwner && _accCompanyOwner !== accepted.courierUserId
        && !_accV.some((x) => x.ownerId === _accCompanyOwner)) {
        const _accCourierName = await this.customerNameOf(accepted.courierUserId);
        await this.notify(_accCompanyOwner, 'delivery', 'تم قبول الطلب',
          `قبل مندوبك «${_accCourierName ?? 'مسؤول التوصيل'}» مهمة توصيل الطلب ${_accO?.orderNumber ?? ''} من «${_accV[0]?.nameAr ?? 'النشاط'}»`,
          { deliveryId: accepted.d.id, orderId: accepted.d.orderId, courierId: accepted.courierId, courierName: _accCourierName, merchantName: _accV[0]?.nameAr ?? null, vendorId: _accV[0]?.id ?? null, actionKind: 'delivery_review', actorId: accepted.courierUserId });
      }
    } catch { /* نسخة الشركة جهد إضافي — فشلها ما يكسرش القبول */ }
    await this.issueDeliveryCode(accepted.d);
    // «اطلب أي حاجة»: قبول المندوب ينقل الطلب المفتوح من 'new'
    // (مفتوح بلا مندوب) إلى 'with_courier' — الطلب كده محجوز له
    // ومينفعش مندوب تاني ياخده (القبول نفسه قفل المهمة بقفل كتابة
    // في الترانزاكشن فوق: التاني يلاقيها 'accepted' وياخد 409).
    const _oaOrder = await this.orders.findOne({ where: { id: accepted.d.orderId } });
    if (_oaOrder?.isOpenRequest && _oaOrder.status === 'new') {
      _oaOrder.status = 'with_courier';
      await this.orders.save(_oaOrder);
      await this.orders.manager.save(OrderStatusHistory, {
        orderId: _oaOrder.id, status: 'with_courier', changedBy: user.id,
        note: 'المندوب قبل الطلب المفتوح — هيشتري من المحل ويوصّل',
      });
    }
    // S1: الكود وُلد على هذا الكائن للتو — الرد للمندوب عبر enrich
    // (deliveryCodeSet فقط، القيمة للعميل وحده في my-orders).
    return this.enrichDelivery(accepted.d);
  }

  /** كود تأكيد التسليم (منقول من F32-delivery — انظر delivery-code.ts):
   *  يُولد عند قبول المندوب (لا عند التسليم) ليراه العميل في طلبه من
   *  بدري. Idempotent: كود فعّال موجود يُعاد كما هو ولا يُعاد إصداره —
   *  حتى لا يُبطل الكود الذي رآه العميل في إشعاره. مهمة الاستلام
   *  (pickup) لا كود لها أبدًا — العميل يستلم بنفسه. الكود يسافر في
   *  نص الإشعار فقط — أبدًا في `data` (تغذي رابط الجرس لا نصه). */
  private async issueDeliveryCode(d: Delivery): Promise<{ code: string; fresh: boolean } | null> {
    const anchor = await this.orders.findOne({ where: { id: d.orderId } });
    if (anchor?.deliveryType === 'pickup') return null;
    // تدقيق أخير (المندوب): كود مقفل إداريًا لا يُعاد إصداره من أي
    // مسار جانبي — ضغطة المندوب «تم التسليم» مرة تانية بعد القفل
    // كانت تصدر كودًا جديدًا وتمسح القفل والعدّاد، فيضيع تصعيد
    // الإدارة كله. فك القفل وحده (unlockDeliveryCode) يصفّر
    // deliveryCodeLockedAt أولًا ثم يستدعي الإصدار هنا.
    if (d.deliveryCodeLockedAt) return null;
    if (deliveryCodeActive(d)) return { code: d.deliveryCode as string, fresh: false };
    const now = new Date();
    const code = makeDeliveryCode();
    // مطالبة ذرية على قيمة الكود السابقة + غياب القفل: إصداران
    // متزامنان (ضغطة مندوب + تأكيد عميل بلا كود فعّال) لا يصدران
    // كودين يبطل الثاني أولهما بعد وصوله للعميل، وقفلٌ يقع بين
    // القراءة والكتابة لا يُمسح. الخاسر يعيد قراءة الكود الفعّال.
    const prevCode = d.deliveryCode ?? null;
    const claim = await this.deliveries.update(
      { id: d.id, deliveryCode: prevCode ?? IsNull(), deliveryCodeLockedAt: IsNull() },
      {
        deliveryCode: code,
        deliveryCodeIssuedAt: now,
        deliveryCodeExpiresAt: deliveryCodeExpiryFrom(now),
        deliveryCodeAttempts: 0,
        deliveryCodeUsedAt: null,
        deliveryCodeLockedAt: null,
      },
    );
    if (!claim.affected) {
      const fresh = await this.deliveries.findOne({ where: { id: d.id } });
      if (fresh && deliveryCodeActive(fresh)) {
        return { code: fresh.deliveryCode as string, fresh: false };
      }
      return null;
    }
    d.deliveryCode = code;
    d.deliveryCodeIssuedAt = now;
    d.deliveryCodeExpiresAt = deliveryCodeExpiryFrom(now);
    d.deliveryCodeAttempts = 0;
    d.deliveryCodeUsedAt = null;
    d.deliveryCodeLockedAt = null;
    const { groupOrders } = await this.deliveryVendors(d);
    const customerIds = [...new Set(groupOrders.map((g) => g.userId))];
    for (const userId of customerIds) {
      const numbers = groupOrders.filter((g) => g.userId === userId).map((g) => g.orderNumber).join('، ');
      await this.notify(userId, 'delivery', 'كود استلام طلبك',
        `كود تسليم الطلب ${numbers} هو ${code} — أدخل الكود في تطبيقك عندما يطلب منك المندوب تأكيد التسليم، ولا تشاركه مع أي شخص آخر`,
        { orderId: d.orderId, deliveryId: d.id });
    }
    return { code, fresh: true };
  }

  /** إبطال الكود (إلغاء / قفل): تُمسح حقوله ويبقى الصف؛ إرسال لاحق
   *  يُصدر كودًا جديدًا ببساطة. لا يُستدعى عند القفل الإداري وحده —
   *  القفل يحتفظ بعدّاد المحاولات كدليل (انظر confirmDeliveryCode). */
  private async voidDeliveryCode(d: Delivery): Promise<void> {
    if (!d.deliveryCode && !d.deliveryCodeIssuedAt) return;
    d.deliveryCode = null;
    d.deliveryCodeIssuedAt = null;
    d.deliveryCodeExpiresAt = null;
    d.deliveryCodeAttempts = 0;
    d.deliveryCodeUsedAt = null;
    await this.deliveries.save(d);
  }

  async reject(deliveryId: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(deliveryId)) throw new NotFoundException('مهمة التوصيل غير موجودة');

    const c = await this.couriers.findOne({ where: { userId: user.id } });
    if (!c) throw new ForbiddenException('المندوب غير موجود');
    const d = await this.ds.transaction(async (tx) => {
      const row = await tx.findOne(Delivery, { where: { id: deliveryId }, lock: { mode: 'pessimistic_write' } });
      if (!row) throw new NotFoundException('مهمة التوصيل غير موجودة');
      if (row.courierId !== c.id) throw new ForbiddenException('مهمة التوصيل دي مش معروضة عليك');
      if (row.status !== 'pending') throw new BadRequestException(`مهمة التوصيل حالتها «${row.status}»`);
      // R35 courier fix (S10-D2): record the refusal — the refuser
      // is excluded from this job's pool view and from re-assignment
      // (the legacy local flow had this; the server migration lost it).
      const declined = [...(row.declinedCourierIds ?? [])];
      if (!declined.includes(c.id)) declined.push(c.id);
      row.declinedCourierIds = declined;
      row.courierId = null; // back to the pool — vendor picks another courier
      // NOTE: must be null, not undefined — TypeORM save() skips undefined
      // properties, so `undefined` left the old courierId in the row
      // (found by Phase 3 wiring probe, 2026-11-27: reject returned 201
      // but the delivery stayed assigned to the rejecting courier).
      await tx.save(row);
      return row;
    });
    // R35 courier fix (S10-D1) + R35 (D-58): refusal notifies the
    // vendor(s) of the job AND the owner — mirror of assign(). Notify
    // AFTER the transaction commits, so a rollback leaves no bell
    // behind. The courier id is passed explicitly — the row above
    // already nulled it.
    await this.notifyDeliveryAcceptReject({ ...d, courierId: c.id }, 'rejected');
    // S1: enrich — الكود قد يكون مولّدًا من دورة قبول سابقة.
    return this.enrichDelivery(d);
  }

  /** بطاقة مهمة المندوب (أحمد 2026-12-08 §4أ): اعتذار المندوب عن
   *  مشوار قبله — يلغي قبوله من السيستم ويرجع الطلب للمجمّع فورًا.
   *  يختلف عن reject() (رفض عرض قبل القبول): هنا الحالة 'accepted'
   *  فقط؛ بعد الاستلام لا اعتذار (400 — يتواصل مع الإدارة). المعتذر
   *  لا يُضاف إلى declinedCourierIds — رفض العرض فقط هو ما يمنع
   *  إعادة العرض؛ المعتذر بعد القبول قد يقبل المهمة نفسها مجددًا.
   *  يُشعر التاجر والمالك والعميل (verb 'apologized') + تدقيق. */
  async apologize(deliveryId: string, user: AuthedUser, reason?: string) {
    if (!UUID_RE.test(deliveryId)) throw new NotFoundException('مهمة التوصيل غير موجودة');
    const c = await this.couriers.findOne({ where: { userId: user.id } });
    if (!c) throw new ForbiddenException('المندوب غير موجود');
    const d = await this.ds.transaction(async (tx) => {
      const row = await tx.findOne(Delivery, { where: { id: deliveryId }, lock: { mode: 'pessimistic_write' } });
      if (!row) throw new NotFoundException('مهمة التوصيل غير موجودة');
      if (row.courierId !== c.id) throw new ForbiddenException('مهمة التوصيل دي مش بتاعتك');
      if (row.status !== 'accepted') {
        throw new BadRequestException(row.status === 'pending'
          ? 'المهمة لم تُقبل بعد — استخدم «رفض» من المجمّع'
          : `لا يمكن الاعتذار عن مهمة ${row.status === 'picked_up' || row.status === 'on_way' ? 'قيد التنفيذ' : row.status} — تواصل مع الإدارة`);
      }
      row.status = 'pending';
      row.courierId = null; // back to the pool — must be null, not undefined (see reject())
      row.handoverRequestedAt = null;
      await tx.save(row);
      return row;
    });
    await this.freeCourierIfIdle(c.id);
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'delivery.apologized', resourceType: 'delivery', resourceId: d.id,
      details: { orderId: d.orderId, courierId: c.id, reason: reason ?? null },
    }));
    await this.notifyDeliveryAcceptReject({ ...d, courierId: c.id }, 'apologized');
    // S1: enrich — المعتذر لا يرى قيمة كود العميل.
    return this.enrichDelivery(d);
  }

  /** بطاقة مهمة المندوب (أحمد 2026-12-08 §4ب): إعادة إسناد مهمة
   *  مقبولة — الطريقة الوحيدة لفك القفل بعد القبول غير اعتذار
   *  المندوب نفسه. المالك أو موظف عنده صلاحية إدارة المناديب فقط
   *  (التاجر مرفوض هنا صراحة — القفل يمنعه من تبديل المندوب؛
   *  وroute guard هو 'deliveries.assign' والخدمة تستبعد التاجر من
   *  قاعدة بياناته). تسمح فقط والمهمة 'accepted' (بعد الاستلام لا
   *  إعادة إسناد — الطلب مع المندوب). المندوب الجديد يُعرض عليه
   *  (pending — يقبل أونلاين كما في assign)، والقديم يُفرَّغ ويُشعَر،
   *  والتاجر يُشعَر بالتبديل، وكل شيء يُسجل في التدقيق. */
  async reassign(deliveryId: string, user: AuthedUser, courierId: string, reason?: string) {
    if (!UUID_RE.test(deliveryId)) throw new NotFoundException('مهمة التوصيل غير موجودة');
    if (typeof courierId !== 'string' || !UUID_RE.test(courierId)) {
      throw new BadRequestException('معرّف المندوب غير صحيح');
    }
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser) throw new ForbiddenException('إعادة إسناد التوصيل لمالك المنصة بس');
    // المالك أو موظف مخوّل — التاجر (role 'vendor') مرفوض حتى لو
    // يحمل 'deliveries.assign' (به يسنِد مهامه غير المقبولة فقط).
    let allowed = dbUser.role === 'admin';
    if (!allowed) {
      // F32: الدور النشط فقط — موظف موقوف دوره مجمّد ولو العمود باقٍ.
      const eff = await effectivePermissions(this.ds, user);
      allowed = !!eff.customRoleId
        && (eff.permissions.includes('*') || eff.permissions.includes('deliveries.assign'));
      // Phase1A.2: scoped holder reassigns ONLY his vendor's tasks.
      if (allowed && eff.scopeVendorId) {
        const dScope = await this.deliveries.findOne({ where: { id: deliveryId } });
        const anchor = dScope?.orderId
          ? await this.orders.findOne({ where: { id: dScope.orderId } }) : null;
        const groupIds = dScope?.groupOrderIds?.length ? dScope.groupOrderIds : [];
        const group = groupIds.length
          ? await this.orders.find({ where: groupIds.map((gid) => ({ id: gid })) }) : [];
        allowed = anchor?.vendorId === eff.scopeVendorId
          || group.some((g) => g.vendorId === eff.scopeVendorId);
      }
    }
    if (!allowed) throw new ForbiddenException('إعادة إسناد التوصيل للمالك أو موظف مخوّل بس');
    const d0 = await this.deliveries.findOne({ where: { id: deliveryId } });
    if (!d0) throw new NotFoundException('مهمة التوصيل غير موجودة');
    if (d0.status !== 'accepted') {
      // R3-D113: pending هنا تعارض حالة (409) لا طلب مشوّه — وهي
      // أيضًا حالة خاسر سباق إعادة إسناد متزامنة (الفائز أعادها
      // pending معروضة على مندوب جديد)، فيأخذ 409 عربيًا واضحًا
      // بدل 400. قيد التنفيذ تبقى 400 كما هي.
      if (d0.status === 'pending') {
        throw new ConflictException('المهمة لم تُقبل بعد أو أُعيد إسنادها بالفعل — حدّث الصفحة وحاول مرة أخرى');
      }
      throw new BadRequestException('لا يمكن إعادة إسناد مهمة قيد التنفيذ — تواصل مع المندوب الحالي');
    }
    if (d0.courierId === courierId) throw new ConflictException('المهمة مسندة بالفعل إلى هذا المندوب');
    const oldCourierId = d0.courierId;
    const result = await this.ds.transaction(async (tx) => {
      // ترتيب القفل مندوب -> مهمة (كما في assign) حتى لا يتعارض
      // مع قبول/إسناد متزامن على نفس المندوب.
      const nc = await tx.findOne(Courier, { where: { id: courierId, status: 'approved' }, lock: { mode: 'pessimistic_write' } });
      if (!nc) throw new BadRequestException('المندوب غير متاح دلوقتي');
      if (courierProfileIncomplete(nc)) throw new BadRequestException(COURIER_PROFILE_INCOMPLETE_MSG);
      const row = await tx.findOne(Delivery, { where: { id: deliveryId }, lock: { mode: 'pessimistic_write' } });
      if (!row) throw new NotFoundException('مهمة التوصيل غير موجودة');
      // R3-D113: إعادة فحص تحت القفل — إعادة إسناد متزامنة سبقتنا
      // غيّرت الحالة/المندوب بعد فحص d0 خارج المعاملة؛ الخاسر 409
      // عربي واضح، لا كتابة صامتة فوق قرار الإدارة الأول.
      if (row.status !== 'accepted') {
        throw new ConflictException('تغيّرت حالة المهمة — أُعيد إسنادها أو تغيّرت بالفعل، حدّث الصفحة وحاول مرة أخرى');
      }
      if (row.courierId === courierId) {
        throw new ConflictException('المهمة مسندة بالفعل إلى هذا المندوب');
      }
      if ((row.declinedCourierIds ?? []).includes(courierId)) throw new BadRequestException('المندوب رفض مهمة التوصيل دي');
      const active = await tx.findOne(Delivery, {
        where: [
          { courierId: nc.id, status: 'accepted' },
          { courierId: nc.id, status: 'picked_up' },
          { courierId: nc.id, status: 'on_way' },
        ],
      });
      if (active) throw new BadRequestException('المندوب غير متاح دلوقتي');
      if (nc.availability === 'busy' && nc.availabilitySource !== 'manual') {
        nc.availability = 'available';
        await tx.save(nc);
      } else if (nc.availability !== 'available') {
        throw new BadRequestException('المندوب غير متاح دلوقتي');
      }
      const offered = await tx.findOne(Delivery, { where: [{ courierId: nc.id, status: 'pending' }] });
      if (offered) throw new ConflictException('هذا المندوب معروضة عليه مهمة توصيل أخرى بالفعل');
      row.courierId = courierId;
      row.status = 'pending'; // عرض على المندوب الجديد — يقبل أونلاين
      row.handoverRequestedAt = null;
      await tx.save(row);
      return row;
    });
    // AFTER commit: فرّغ القديم، وأشعر الأطراف، وسجّل التدقيق.
    if (oldCourierId) await this.freeCourierIfIdle(oldCourierId);
    const { order: o, groupVendors } = await this.deliveryVendors(result);
    const oldC = oldCourierId ? await this.couriers.findOne({ where: { id: oldCourierId } }) : null;
    const newC = await this.couriers.findOne({ where: { id: courierId } });
    const oldName = oldC ? await this.customerNameOf(oldC.userId) : null;
    const newName = newC ? await this.customerNameOf(newC.userId) : null;
    const newUser = newC ? await this.users.findOne({ where: { id: newC.userId } }) : null;
    const newPhone = realPhone(newUser?.phone) ?? null;
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'delivery.reassigned', resourceType: 'delivery', resourceId: result.id,
      details: { orderId: result.orderId, oldCourierId: oldCourierId ?? null, newCourierId: courierId, reason: reason ?? null },
    }));
    if (oldC) {
      await this.notify(oldC.userId, 'delivery', 'أُلغي إسناد مهمة إليك',
        `ألغت الإدارة إسناد مهمة توصيل الطلب ${o?.orderNumber ?? ''} إليك — أُسندت إلى مسؤول توصيل آخر`,
        { deliveryId: result.id, orderId: result.orderId, actionKind: 'delivery_review' });
    }
    if (newC) {
      await this.notify(newC.userId, 'delivery', 'مهمة توصيل جديدة',
        `مهمة توصيل معروضة عليك للطلب ${o?.orderNumber ?? ''} من «${groupVendors[0]?.nameAr ?? 'نشاط'}» (أُعيد إسنادها إليك من الإدارة)`,
        { deliveryId: result.id, orderId: result.orderId, customerId: o?.userId ?? null, merchantName: groupVendors[0]?.nameAr ?? null, vendorId: groupVendors[0]?.id ?? null, senderName: groupVendors[0]?.nameAr ?? null });
    }
    const merchantName = groupVendors[0]?.nameAr ?? null;
    for (const gv of groupVendors) {
      await this.notifyVendorTeamWithPerm(gv, 'deliveries.view', 'delivery', 'تم تغيير مسؤول التوصيل',
        `غيّرت الإدارة مسؤول توصيل الطلب ${o?.orderNumber ?? ''} في نشاط «${gv.nameAr}» — بانتظار قبوله`,
        { deliveryId: result.id, orderId: result.orderId, customerId: o?.userId ?? null, realActorId: user.id }, user.id);
    }
    for (const ownerId of [...new Set(groupVendors.map((x) => x.ownerId))]) {
      await this.notify(ownerId, 'delivery', 'تم تغيير مسؤول التوصيل',
        `غيّرت الإدارة مسؤول توصيل الطلب ${o?.orderNumber ?? ''} من «${oldName ?? 'مسؤول التوصيل'}» إلى ${newPhone ? `«${newName ?? 'مسؤول التوصيل'}» (هاتف: ${newPhone})` : `«${newName ?? 'مسؤول التوصيل'}»`} — بانتظار قبوله`,
        { deliveryId: result.id, orderId: result.orderId, courierId, courierName: newName, courierPhone: newPhone, merchantName, vendorId: groupVendors[0]?.id ?? null, actionKind: 'delivery_review' });
    }
    // Workflows rerun (2026-12-14): reassign told the old courier,
    // the new courier and the vendor — but not the customer, whose
    // tracking/chat counterparty just changed. Tell him too (name
    // only, no phone — same privacy rule as order chat).
    if (o) {
      await this.notify(o.userId, 'delivery', 'تم تغيير مسؤول توصيل طلبك',
        `غيّرت الإدارة مسؤول توصيل طلبك ${o.orderNumber} — المسؤول الجديد «${newName ?? 'مسؤول التوصيل'}» بانتظار قبوله المهمة`,
        { deliveryId: result.id, orderId: result.orderId, courierId, courierName: newName, merchantName, vendorId: groupVendors[0]?.id ?? null });
    }
    return this.enrichDelivery(result);
  }

  /** بطاقة مهمة المندوب (أحمد 2026-12-08 §5): العميل يدخل كود
   *  التسليم في تطبيقه بعد ضغطة المندوب «تم التسليم» — الكود الصح
   *  يؤكد التسليم والمندوب يراه قدامه على السيستم. الفارق عن تصميم
   *  F32-delivery: الكود هناك كان يدخله المندوب؛ هنا يدخله العميل.
   *  - بلا handover مطلوب (المندوب لم يضغط «تم التسليم» بعد): 400.
   *  - كود مقفل إداريًا: 403 (يفكه المالك فقط — unlockDeliveryCode).
   *  - بلا كود فعّال: يُصدر كود جديد للعميل وتُرفض المحاولة (400).
   *  - صيغة غلط: 400 بلا استهلاك محاولة.
   *  - كود غلط: تُحسب محاولة؛ عند الخامسة يُقفل الكود ويُصعَّد
   *    للإدارة (إشعار + تدقيق) — ولا كود جديد تلقائيًا (أمر أحمد:
   *    «يتقفل ويتصعّد للإدارة»، لا إعادة إصدار صامتة).
   *  - كود صح: يُستهلك (مرة واحدة) ويُتم التسليم. */
  async confirmDeliveryCode(deliveryId: string, user: AuthedUser, code: unknown) {
    if (!UUID_RE.test(deliveryId)) throw new NotFoundException('مهمة التوصيل غير موجودة');
    const d0 = await this.deliveries.findOne({ where: { id: deliveryId } });
    if (!d0) throw new NotFoundException('مهمة التوصيل غير موجودة');
    if (d0.status === 'delivered') throw new BadRequestException('التوصيل مؤكد أصلًا');
    if (d0.status !== 'on_way' || !d0.handoverRequestedAt) {
      throw new BadRequestException('المندوب لم يطلب تأكيد التسليم بعد — انتظر وصوله وضغطته «تم التسليم»');
    }
    const { groupOrders } = await this.deliveryVendors(d0);
    const ownerIds = new Set(groupOrders.map((g) => g.userId));
    if (!ownerIds.has(user.id)) throw new ForbiddenException('الطلب ده مش بتاعك');
    // S3 (DEL-05/06): كل قرارات الكود تحت قفل كتابة على صف المهمة —
    // محاولات غلط متزامنة كانت تضيع زيادات العدّاد فلا يقفل الكود،
    // وتأكيدات صحيحة متزامنة كانت تُتم التسليم مرات. المعاملة تحسم
    // الحالة والعدّاد وقلب الطلبات فقط؛ الإشعارات والتدقيق وإصدار
    // كود جديد بعد التثبيت (لا أجراس على rollback، ولا حفظ عبر
    // اتصال ثانٍ والصف مقفل).
    type Outcome =
      | { kind: 'wrong'; attempts: number }
      | { kind: 'locked'; d: Delivery; attempts: number }
      | { kind: 'issue' }
      | { kind: 'correct'; d: Delivery; justDelivered: Order[] };
    const outcome: Outcome = await this.ds.transaction(async (tx): Promise<Outcome> => {
      // ترتيب قفل ثابت: طلبات المجموعة (مرتبة) ثم المهمة — نفس اتجاه
      // مسارات الطلب التي تلمس المهمة بعدها، فلا deadlock مع إلغاء متزامن.
      const groupIds = [...(d0.groupOrderIds?.length ? d0.groupOrderIds : [d0.orderId])].sort();
      const lockedOrders: Order[] = [];
      for (const oid of groupIds) {
        const o = await tx.findOne(Order, { where: { id: oid }, lock: { mode: 'pessimistic_write' } });
        if (o) lockedOrders.push(o);
      }
      const d = await tx.findOne(Delivery, { where: { id: deliveryId }, lock: { mode: 'pessimistic_write' } });
      if (!d) throw new NotFoundException('مهمة التوصيل غير موجودة');
      // الخاسر في سباق تأكيد صحيح يرى الحالة النهائية هنا.
      if (d.status === 'delivered') throw new BadRequestException('التوصيل مؤكد أصلًا');
      if (d.status !== 'on_way' || !d.handoverRequestedAt) {
        throw new BadRequestException('المندوب لم يطلب تأكيد التسليم بعد — انتظر وصوله وضغطته «تم التسليم»');
      }
      if (d.deliveryCodeLockedAt) {
        throw new ForbiddenException('كود التسليم مقفل بعد محاولات خاطئة — تواصل مع إدارة المنصة');
      }
      if (!deliveryCodeActive(d)) return { kind: 'issue' };
      if (!isDeliveryCodeFormat(code)) {
        throw new BadRequestException('كود التسليم مكوّن من 6 أرقام — أدخل الكود كما وصلك');
      }
      if (code !== d.deliveryCode) {
        const attempts = (d.deliveryCodeAttempts ?? 0) + 1;
        d.deliveryCodeAttempts = attempts;
        if (attempts >= DELIVERY_CODE_MAX_ATTEMPTS) {
          // القفل: الكود يُمسح قيمته ويبقى العدّاد دليلًا؛ لا كود
          // جديد تلقائيًا — المالك يفك القفل ويرسل كودًا جديدًا.
          d.deliveryCode = null;
          d.deliveryCodeLockedAt = new Date();
          await tx.save(d);
          return { kind: 'locked', d, attempts };
        }
        await tx.save(d);
        return { kind: 'wrong', attempts };
      }
      // كود صح — يُستهلك مرة واحدة ويُتم التسليم في نفس المعاملة.
      d.deliveryCodeUsedAt = new Date();
      d.deliveryCode = null;
      d.deliveryCodeLockedAt = null;
      d.status = 'delivered';
      d.deliveredAt = new Date();
      d.handoverRequestedAt = null;
      await tx.save(d);
      const justDelivered: Order[] = [];
      for (const o of lockedOrders) {
        // عضو مجموعة ملغي/مستني دفع لا يُحييه تأكيد كود التسليم.
        if (groupOrderDeliveredEligible(o.status)) {
          o.status = 'delivered';
          await tx.save(o);
          justDelivered.push(o);
        }
      }
      return { kind: 'correct', d, justDelivered };
    });
    if (outcome.kind === 'issue') {
      // إعادة قراءة طازجة: متزامن آخر قد يكون أصدر كودًا للتو —
      // issueDeliveryCode idempotent على الكود الفعّال.
      const fresh = await this.deliveries.findOne({ where: { id: deliveryId } });
      if (fresh) await this.issueDeliveryCode(fresh);
      throw new BadRequestException('لا يوجد كود تسليم فعّال — أُرسل كود جديد إليك، أدخله');
    }
    if (outcome.kind === 'wrong') {
      const left = DELIVERY_CODE_MAX_ATTEMPTS - outcome.attempts;
      throw new BadRequestException(`كود التسليم غير صحيح — تبقى ${left} ${left === 1 ? 'محاولة' : 'محاولات'}`);
    }
    if (outcome.kind === 'locked') {
      const d = outcome.d;
      const { order: o, groupVendors } = await this.deliveryVendors(d);
      await this.audit.save(this.audit.create({
        actorId: user.id, actorName: await this.auditActorName(user.id),
        action: 'delivery.code_locked', resourceType: 'delivery', resourceId: d.id,
        details: { orderId: d.orderId, attempts: outcome.attempts, orderNumber: o?.orderNumber ?? null },
      }));
      await this.notifyAdmins('delivery', 'كود تسليم اتقفل بعد محاولات خاطئة',
        `استُنفدت محاولات كود تسليم الطلب ${o?.orderNumber ?? ''} (5 محاولات خاطئة) — الكود مقفل ويحتاج تدخل الإدارة — النشاط: «${groupVendors[0]?.nameAr ?? ''}»`,
        { deliveryId: d.id, orderId: d.orderId, actionKind: 'delivery_review' });
      // R4-D412/D413: تاجر الطلب وفريقه وشركة المندوب يعرفون القفل.
      for (const gv of groupVendors) {
        await this.notifyOwnerAndTeam(gv, 'deliveries.view', 'delivery',
          'كود تسليم اتقفل بعد محاولات خاطئة',
          `استُنفدت محاولات كود تسليم الطلب ${o?.orderNumber ?? ''} في نشاط «${gv.nameAr}» — الكود مقفل ويحتاج تدخل الإدارة`,
          { deliveryId: d.id, orderId: d.orderId, customerId: o?.userId ?? null, actionKind: 'delivery_review' }, user.id);
      }
      if (d.courierId) {
        await this.notifyCourierCompany(d.courierId, 'كود تسليم اتقفل بعد محاولات خاطئة',
          `استُنفدت محاولات كود تسليم الطلب ${o?.orderNumber ?? ''} — الكود مقفل ويحتاج تدخل الإدارة`,
          { deliveryId: d.id, orderId: d.orderId, vendorId: groupVendors[0]?.id ?? null },
          [...groupVendors.map((x) => x.ownerId), user.id]);
      }
      throw new ForbiddenException('كود التسليم غير صحيح — استُنفدت المحاولات واتقفل الكود، تواصل مع إدارة المنصة');
    }
    // correct: التسليم ثبت في المعاملة — الإشعارات وتفريغ المندوب الآن.
    const { d, justDelivered } = outcome;
    if (d.courierId) await this.freeCourierIfIdle(d.courierId);
    for (const o of justDelivered) await this.notifyOrderDelivered(o, user);
    // R4-D413: شركة المندوب تعرف اكتمال التسليم مرة للمهمة.
    if (d.courierId && justDelivered.length) {
      const { groupVendors } = await this.deliveryVendors(d);
      await this.notifyCourierCompany(d.courierId, 'اكتمل تسليم طلب',
        `اكتمل تسليم الطلب ${justDelivered[0].orderNumber} من «${groupVendors[0]?.nameAr ?? 'النشاط'}»`,
        { deliveryId: d.id, orderId: d.orderId, vendorId: groupVendors[0]?.id ?? null, merchantName: groupVendors[0]?.nameAr ?? null },
        [...groupVendors.map((x) => x.ownerId), ...justDelivered.map((x) => x.userId), user.id]);
    }
    return this.enrichDelivery(d, true);
  }

  /** فك قفل كود التسليم — المالك فقط (أو موظف مخوّل بصلاحية
   *  deliveries.delete). يصفّر العدّاد ويرسل كودًا جديدًا للعميل. */
  async unlockDeliveryCode(deliveryId: string, user: AuthedUser) {
    if (!UUID_RE.test(deliveryId)) throw new NotFoundException('مهمة التوصيل غير موجودة');
    const d = await this.deliveries.findOne({ where: { id: deliveryId } });
    if (!d) throw new NotFoundException('مهمة التوصيل غير موجودة');
    // Route code deliveries.delete, service-enforced per row vendor:
    // owner / platform delegate unchanged, explicit team grant at
    // the delivery's vendor(s) passes (a group job spanning several
    // vendors needs the grant at EVERY one — unlocking re-issues
    // the code for all of them), other activity = 403.
    const { groupOrders } = await this.deliveryVendors(d);
    const unlockVendorIds = [...new Set(
      groupOrders.map((g) => g.vendorId).filter((x): x is string => !!x))];
    if (!unlockVendorIds.length) {
      await assertOwnerOrGrantedForVendor(this.ds, user, null, ['deliveries.delete']);
    }
    for (const vid of unlockVendorIds) {
      await assertOwnerOrGrantedForVendor(this.ds, user, vid, ['deliveries.delete']);
    }
    if (!d.deliveryCodeLockedAt) throw new BadRequestException('كود التوصيل مش مقفول أصلًا');
    d.deliveryCodeLockedAt = null;
    d.deliveryCodeAttempts = 0;
    await this.deliveries.save(d);
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: await this.auditActorName(user.id),
      action: 'delivery.code_unlocked', resourceType: 'delivery', resourceId: d.id,
      details: { orderId: d.orderId },
    }));
    await this.issueDeliveryCode(d);
    {
      const { order: _ulO, groupVendors: _ulV } = await this.deliveryVendors(d);
      for (const gv of _ulV) {
        await this.notifyOwnerAndTeam(gv, 'deliveries.view', 'delivery', 'اتفتح قفل كود التسليم',
          `فكّت الإدارة قفل كود تسليم الطلب ${_ulO?.orderNumber ?? ''} في نشاط «${gv.nameAr}» وأُرسل كود جديد للعميل`,
          { deliveryId: d.id, orderId: d.orderId, customerId: _ulO?.userId ?? null }, user.id);
      }
      if (d.courierId) {
        await this.notifyCourierCompany(d.courierId, 'اتفتح قفل كود التسليم',
          `فكّت الإدارة قفل كود تسليم الطلب ${_ulO?.orderNumber ?? ''} وأُرسل كود جديد للعميل`,
          { deliveryId: d.id, orderId: d.orderId, vendorId: _ulV[0]?.id ?? null },
          [..._ulV.map((x) => x.ownerId), user.id]);
      }
    }
    return this.enrichDelivery(d);
  }

  async setDeliveryStatus(deliveryId: string, user: AuthedUser, status: string, proofImageUrl?: string) {
    if (proofImageUrl && !isOwnSensitivePhotoUrl(proofImageUrl, user.id)) {
      throw new BadRequestException(SENSITIVE_PHOTO_NOT_OWN_ERROR_AR);
    }
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(deliveryId)) throw new NotFoundException('مهمة التوصيل غير موجودة');

    const c = await this.couriers.findOne({ where: { userId: user.id } });
    const d = await this.deliveries.findOne({ where: { id: deliveryId } });
    if (!d) throw new NotFoundException('مهمة التوصيل غير موجودة');
    if (!c || d.courierId !== c.id) throw new ForbiddenException('مهمة التوصيل دي مش بتاعتك');
    if (!['picked_up', 'on_way', 'delivered'].includes(status)) {
      throw new BadRequestException('حالة توصيل غير صحيحة');
    }
    // بطاقة مهمة المندوب (أحمد 2026-12-08 §5): مراحل المشوار بالترتيب
    // ولا تخطي — accepted -> picked_up -> on_way -> delivered.
    // القبول قبل الجاهزية مسموح تمامًا (لا قيد على accept)؛ الممنوع
    // هو «تم الاستلام» فقط قبل وقت الجاهزية (مفيش حاجة يستلمها أصلًا).
    // و«تم التسليم» لا تُتم التسليم مباشرة — تطلب كود العميل
    // (handoverPending) والتأكيد يأتي من confirmDeliveryCode.
    const stageFrom: Record<string, string> = { picked_up: 'accepted', on_way: 'picked_up', delivered: 'on_way' };
    if (d.status !== stageFrom[status]) {
      throw new BadRequestException(`لا يمكن نقل المهمة إلى «${status}» من حالتها الحالية «${d.status}» — المراحل بالترتيب: قبول ثم استلام ثم على الطريق ثم تسليم`);
    }
    if (status === 'picked_up' && d.readyAt && new Date() < new Date(d.readyAt)) {
      const ready = new Date(d.readyAt);
      const hh = String(ready.getHours()).padStart(2, '0');
      const mm = String(ready.getMinutes()).padStart(2, '0');
      const wait = Math.max(0, Math.ceil((ready.getTime() - Date.now()) / 60000));
      throw new BadRequestException(`الطلب ليس جاهزًا بعد — جاهز الساعة ${hh}:${mm} (بعد ${wait} دقيقة)`);
    }
    // «اطلب أي حاجة»: تأكيد الاستلام (picked_up) معناه إن المندوب
    // اشترى بالفعل — بلا مبلغ شراء مسجل مينفعش يأكد الاستلام (وإلا
    // العميل ميشوفش ثمن الحاجة قبل التسليم). المبلغ يتسجل أولًا من
    // POST /deliveries/:id/record-purchase.
    const _oaOrder = await this.orders.findOne({ where: { id: d.orderId } });
    if (_oaOrder?.isOpenRequest && status === 'picked_up' && _oaOrder.purchaseAmount == null) {
      throw new BadRequestException('سجّل مبلغ الشراء أولًا — الاستلام يعني إنك اشتريت بالفعل');
    }
    if (status === 'delivered') {
      // تدقيق أخير (المندوب): كود مقفل = لا طلب تسليم جديد ولا كود
      // جديد من ضغطة المندوب — الفك للإدارة وحدها (انظر
      // issueDeliveryCode). وضغطة مكررة بعد طلب تسليم قائم
      // idempotent: لا إشعارات مكررة للعميل/التاجر/الشركة.
      if (d.deliveryCodeLockedAt) {
        throw new ForbiddenException('كود التسليم مقفل بعد محاولات خاطئة — تواصل مع إدارة المنصة');
      }
      if (d.handoverRequestedAt) return this.enrichDelivery(d);
      // طلب تسليم: يطلب من العميل إدخال كود التسليم في تطبيقه.
      // لا يُتم التسليم هنا — ولا يُفرَّغ المندوب ولا تُقلب الطلبات.
      // مطالبة ذرية (on_way + لا طلب قائم): ضغطتان متزامنتان أو
      // ضغطة تتسابق مع تأكيد العميل لا تُحيي مهمة مُسلَّمة ولا
      // تكرر الإشعارات — الخاسر يرى الحالة النهائية.
      const handoverAt = new Date();
      const claim = await this.deliveries.update(
        // Concurrency audit 2026-12-15: courierId in the CAS — a job
        // apologized/reassigned and re-accepted by another courier
        // back into the same status must not be advanced by the old
        // courier's in-flight request.
        { id: d.id, courierId: c.id, status: 'on_way', handoverRequestedAt: IsNull() },
        { handoverRequestedAt: handoverAt, ...(proofImageUrl ? { proofImageUrl } : {}) },
      );
      if (!claim.affected) {
        const fresh = await this.deliveries.findOne({ where: { id: d.id } });
        if (fresh && fresh.courierId === c.id && fresh.status === 'on_way' && fresh.handoverRequestedAt) {
          return this.enrichDelivery(fresh);
        }
        throw new BadRequestException(`لا يمكن نقل المهمة إلى «delivered» من حالتها الحالية «${fresh?.status ?? d.status}» — المراحل بالترتيب: قبول ثم استلام ثم على الطريق ثم تسليم`);
      }
      d.handoverRequestedAt = handoverAt;
      if (proofImageUrl) d.proofImageUrl = proofImageUrl;
      await this.issueDeliveryCode(d); // كود فعّال موجود يُعاد كما هو
      const { order: o, groupVendors } = await this.deliveryVendors(d);
      const courierName = await this.customerNameOf(c.userId);
      if (o) {
        await this.notify(o.userId, 'delivery', 'المندوب وصل — أكّد الاستلام بالكود',
          `وصل مسؤول التوصيل «${courierName ?? 'مسؤول التوصيل'}» لتسليم طلبك ${o.orderNumber} — أدخل كود التسليم في تطبيقك لتأكيد الاستلام`,
          { deliveryId: d.id, orderId: d.orderId, courierId: c.id, courierName, merchantName: groupVendors[0]?.nameAr ?? null, vendorId: groupVendors[0]?.id ?? null, actionKind: 'delivery_review' });
      }
      for (const gv of groupVendors) {
        await this.notifyOwnerAndTeam(gv, 'deliveries.view', 'delivery', 'المندوب وصل للعميل',
          `وصل مسؤول التوصيل «${courierName ?? 'مسؤول التوصيل'}» لتسليم الطلب ${o?.orderNumber ?? ''} — بانتظار كود العميل`,
          { deliveryId: d.id, orderId: d.orderId, customerId: o?.userId ?? null, actionKind: 'delivery_review' }, user.id);
      }
      await this.notifyCourierCompany(c.id, 'المندوب وصل للعميل',
        `وصل لتسليم الطلب ${o?.orderNumber ?? ''} — بانتظار كود العميل`,
        { deliveryId: d.id, orderId: d.orderId, vendorId: groupVendors[0]?.id ?? null },
        [...groupVendors.map((x) => x.ownerId), ...(o ? [o.userId] : [])]);
      return this.enrichDelivery(d);
    }
    // تدقيق أخير (المندوب): مطالبة ذرية على الحالة السابقة بدل
    // حفظ الكيان كاملًا من قراءة قديمة — ضغطة مكررة/متزامنة أو
    // سباق مع اعتذار/إلغاء كان آخر كاتب يكسب ويُحيي حالة ملغاة
    // (ويكتب فوق حقول الكود القديمة). الخاسر 400 واضح بلا إشعارات.
    const stageClaim = await this.deliveries.update(
      // courierId in the CAS (see handover claim above): status alone
      // let the previous courier advance a reassigned job once the
      // new courier had accepted it back into the same status.
      { id: d.id, courierId: c.id, status: stageFrom[status] as Delivery['status'] },
      { status: status as Delivery['status'], ...(proofImageUrl ? { proofImageUrl } : {}) },
    );
    if (!stageClaim.affected) {
      const fresh = await this.deliveries.findOne({ where: { id: d.id } });
      throw new BadRequestException(`لا يمكن نقل المهمة إلى «${status}» من حالتها الحالية «${fresh?.status ?? d.status}» — المراحل بالترتيب: قبول ثم استلام ثم على الطريق ثم تسليم`);
    }
    d.status = status as Delivery['status'];
    if (proofImageUrl) d.proofImageUrl = proofImageUrl;
    // «اطلب أي حاجة»: بلا تاجر يقلب حالة الطلب — «في الطريق» على
    // المهمة تقلب الطلب نفسه 'on_way' عشان تتبع العميل يتحرك زي أي
    // طلب (picked_up يسيب الطلب 'with_courier' — المندوب لسه عند
    // المحل بيستلم).
    if (_oaOrder?.isOpenRequest && status === 'on_way' && _oaOrder.status !== 'delivered') {
      _oaOrder.status = 'on_way';
      await this.orders.save(_oaOrder);
    }
    // F32 (notifs-matrix): picked_up / on_way used to flip the status
    // silently — the customer tracking his order learned nothing until
    // delivery, and the vendor learned nothing either. Tell the
    // customer (his wording) and every vendor on the job (theirs),
    // FROM the courier who moved it.
    const _f32dv = await this.deliveryVendors(d);
    const _f32o = _f32dv.order;
    const _f32cn = c ? await this.customerNameOf(c.userId) : null;
    const _f32merchant = _f32dv.groupVendors[0]?.nameAr ?? null;
    const _f32data = {
      deliveryId: d.id, orderId: d.orderId, courierId: d.courierId,
      courierName: _f32cn, customerId: _f32o?.userId ?? null,
      customerName: _f32o ? await this.customerNameOf(_f32o.userId) : null,
      merchantName: _f32merchant, vendorId: _f32dv.groupVendors[0]?.id ?? null,
      senderName: _f32cn,
    };
    if (status === 'picked_up') {
      if (_f32o) await this.notify(_f32o.userId, 'delivery', 'استلم مسؤول التوصيل طلبك',
        `استلم مسؤول التوصيل «${_f32cn ?? 'مسؤول التوصيل'}» طلبك ${_f32o.orderNumber} من «${_f32merchant ?? 'النشاط'}» — في الطريق إليك`, _f32data);
      for (const _f32v of _f32dv.groupVendors) {
        await this.notify(_f32v.ownerId, 'delivery', 'استلم مسؤول التوصيل الطلب',
          `استلم مسؤول التوصيل «${_f32cn ?? 'مسؤول التوصيل'}» الطلب ${_f32o?.orderNumber ?? ''} من نشاطك — في الطريق إلى العميل`, _f32data);
      }
    } else if (status === 'on_way') {
      if (_f32o) await this.notify(_f32o.userId, 'delivery', 'طلبك في الطريق إليك',
        `طلبك ${_f32o.orderNumber} في الطريق إليك مع مسؤول التوصيل «${_f32cn ?? 'مسؤول التوصيل'}»`, _f32data);
      for (const _f32v of _f32dv.groupVendors) {
        await this.notify(_f32v.ownerId, 'delivery', 'الطلب في الطريق إلى العميل',
          `الطلب ${_f32o?.orderNumber ?? ''} في الطريق إلى العميل مع مسؤول التوصيل «${_f32cn ?? 'مسؤول التوصيل'}»`, _f32data);
      }
    }
    // R4-D412/D413: فريق deliveries.view وشركة المندوب في كل خطوة.
    {
      const _stepTitle = status === 'picked_up' ? 'استلم مسؤول التوصيل الطلب' : 'الطلب في الطريق إلى العميل';
      const _stepBody = status === 'picked_up'
        ? `استلم مسؤول التوصيل «${_f32cn ?? 'مسؤول التوصيل'}» الطلب ${_f32o?.orderNumber ?? ''} — في الطريق إلى العميل`
        : `الطلب ${_f32o?.orderNumber ?? ''} في الطريق إلى العميل مع مسؤول التوصيل «${_f32cn ?? 'مسؤول التوصيل'}»`;
      for (const _f32v of _f32dv.groupVendors) {
        await this.notifyVendorTeamWithPerm(_f32v, 'deliveries.view', 'delivery', _stepTitle, _stepBody,
          { ..._f32data, realActorId: user.id }, user.id);
      }
      await this.notifyCourierCompany(c.id, _stepTitle, _stepBody, _f32data,
        [..._f32dv.groupVendors.map((x) => x.ownerId), ...(_f32o ? [_f32o.userId] : [])]);
    }
    // S1: enrich مثل مرحلة طلب التسليم — لا قيمة كود للمندوب.
    return this.enrichDelivery(d);
  }

  async myDeliveries(user: AuthedUser) {
    const c = await this.couriers.findOne({ where: { userId: user.id } });
    if (!c) return [];
    return this.enrichDeliveries(await this.deliveries.find({ where: { courierId: c.id }, order: { createdAt: 'DESC' } }));
  }

  // R35 (S5-D6, spec §14 «تتبع على الخريطة»): the CUSTOMER's own
  // orders' deliveries, so the «تتبع طلباتي» tab can show the courier's
  // live position (courierLat/courierLng from enrichDelivery) — the
  // tab used to read local mirrors only and never saw a server delivery
  // row. Scoped strictly to the caller's own orders (anchor orderId or
  // any id in groupOrderIds); another customer's deliveries are never
  // returned. Transport deliveries flow through the same Delivery rows
  // once F-Transport wires the request flow (D-22), so this endpoint
  // serves them too without further change.
  async myOrderDeliveries(user: AuthedUser) {
    const myOrders = await this.orders.find({ where: { userId: user.id }, order: { createdAt: 'DESC' } });
    const myIds = new Set(myOrders.map((o) => o.id));
    if (!myIds.size) return [];
    const all = await this.deliveries.find({ order: { createdAt: 'DESC' } });
    const mine = all.filter((d) => myIds.has(d.orderId) || (d.groupOrderIds ?? []).some((id) => myIds.has(id)));
    // كود تأكيد التسليم يُكشف هنا فقط: هذه طلبات العميل نفسه — هو
    // الوحيد الذي يرى قيمة الكود (ليدخلها عند التسليم).
    return this.enrichDeliveries(mine, true);
  }

  // ================= شات الطلب (فكرة 2 — القسم (ب)) =================
  // محادثة قصيرة مربوطة بالطلب النشط بين العميل والمندوب المكلَّف،
  // تحل «مش لاقي العنوان» من غير تبادل أرقام برّه التطبيق. القواعد:
  // - الطرفان فقط: عميل الطلب نفسه + المندوب المكلَّف بالطلب نفسه.
  //   المالك يقرأ للمتابعة/الدعم ولا يرسل. التاجر (حتى صاحب نشاط
  //   الطلب) ممنوع — ليس طرفًا في المحادثة.
  // - الطلب النشط فقط يقبل رسائل؛ بعد التسليم/الإلغاء قراءة فقط.
  // - بلا مندوب مكلَّف بعد: لا إرسال (لا طرف تانٍ يقرأ) — 409.
  // - كل رسالة جديدة تُشعِر الطرف التاني (جرس + push عبر notify)
  //   بنص ثابت بلا نص الرسالة وبلا أي رقم تليفون.
  /** مهمة التوصيل الخاصة بالطلب — المباشرة (orderId) أو عبر مجموعة
   *  الطلبات متعددة التجار (groupOrderIds: الطلب غير المثبّت). */
  private async deliveryForOrder(orderId: string): Promise<Delivery | null> {
    const direct = await this.deliveries.findOne({ where: { orderId } });
    if (direct) return direct;
    const grouped = await this.deliveries.createQueryBuilder('d')
      .where('d."groupOrderIds" @> :gid::jsonb', { gid: JSON.stringify([orderId]) })
      .getOne();
    return grouped ?? null;
  }
  /** userId المندوب المكلَّف بالطلب، أو null إن لم يُسند بعد. */
  private async assignedCourierUserIdFor(orderId: string): Promise<string | null> {
    const d = await this.deliveryForOrder(orderId);
    if (!d || !d.courierId) return null;
    const c = await this.couriers.findOne({ where: { id: d.courierId } });
    return c?.userId ?? null;
  }
  /** تحقق الطلب + سكوب الطرفين؛ 404 لمعرّف غير UUID أو طلب غائب،
   *  و403 لأي طرف خارج المحادثة. */
  private async resolveOrderChat(orderId: string, user: AuthedUser) {
    if (!UUID_RE.test(orderId)) throw new NotFoundException('الطلب غير موجود');
    const order = await this.orders.findOne({ where: { id: orderId } });
    if (!order) throw new NotFoundException('الطلب غير موجود');
    const courierUserId = await this.assignedCourierUserIdFor(orderId);
    const access = resolveChatAccess({
      orderUserId: order.userId, assignedCourierUserId: courierUserId,
      userId: user.id, userRole: user.role,
    });
    if (!access.allowed) throw new ForbiddenException('هذه المحادثة بين عميل الطلب والمندوب المكلَّف به فقط');
    return { order, courierUserId, role: access.role };
  }
  /** قراءة محادثة الطلب: الرسائل بالترتيب + هل هي للقراءة فقط +
   *  هل يقدر القارئ يرسل. الأسماء المعروضة أسماء فقط — لا أرقام. */
  async listOrderChat(orderId: string, user: AuthedUser) {
    const { order, courierUserId, role } = await this.resolveOrderChat(orderId, user);
    const rows = await this.orderMessages.find({ where: { orderId }, order: { createdAt: 'ASC' } });
    const names = new Map<string, string>();
    const customer = await this.users.findOne({ where: { id: order.userId } });
    if (customer) names.set(customer.id, customer.fullName);
    if (courierUserId) {
      const courierUser = await this.users.findOne({ where: { id: courierUserId } });
      if (courierUser) names.set(courierUser.id, courierUser.fullName);
    }
    const active = isOrderChatActive(order.status);
    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      readOnly: !active,
      hasCourier: courierUserId != null,
      canSend: role !== 'owner' && active && courierUserId != null,
      messages: rows.map((m) => ({
        id: m.id,
        senderRole: m.senderRole,
        senderName: names.get(m.senderId) ?? (m.senderRole === 'customer' ? 'العميل' : 'مسؤول التوصيل'),
        mine: m.senderId === user.id,
        body: m.body,
        createdAt: m.createdAt,
      })),
    };
  }
  /** إرسال رسالة في محادثة الطلب النشط، ثم إشعار الطرف التاني. */
  async sendOrderChat(orderId: string, user: AuthedUser, body: unknown) {
    const { order, courierUserId, role } = await this.resolveOrderChat(orderId, user);
    // المالك يقرأ للمتابعة/الدعم فقط — لا يرسل رسائل في الشات.
    if (role === 'owner') throw new ForbiddenException('المالك يقرأ المحادثة للمتابعة فقط — الإرسال للعميل والمندوب');
    if (!isOrderChatActive(order.status)) throw new ConflictException('انتهى الطلب — المحادثة للقراءة فقط');
    if (!courierUserId) throw new ConflictException('لم يُسند مسؤول توصيل للطلب بعد — يظهر الشات فور الإسناد');
    const checked = validateChatBody(body);
    if (!checked.ok) throw new BadRequestException(checked.error);
    const row = this.orderMessages.create({
      orderId: order.id, senderId: user.id, senderRole: role, body: checked.text,
    });
    await this.orderMessages.save(row);
    const otherId = role === 'customer' ? courierUserId : order.userId;
    const senderName = (await this.users.findOne({ where: { id: user.id } }))?.fullName ?? '';
    const titleAr = role === 'customer' ? 'رسالة جديدة من العميل' : 'رسالة جديدة من مسؤول التوصيل';
    await this.notify(otherId, 'order_chat', titleAr,
      `وصلتك رسالة جديدة بخصوص الطلب ${order.orderNumber} — افتح تتبع الطلب لقراءتها.`,
      { orderId: order.id, orderNumber: order.orderNumber, senderName, senderRole: role });
    return { id: row.id, orderId: order.id, senderRole: role, body: row.body, createdAt: row.createdAt };
  }
}

@Controller('delivery-fees')
export class PublicFeesController {
  constructor(
    @InjectRepository(DeliveryFee) private fees: Repository<DeliveryFee>,
    private svc: CommerceService,
  ) {}
  /** Public read of the fixed per-place fees (Phase 3): the checkout shows
   *  them and sends the chosen place name — the server charges the same
   *  row, so admin-set values flow through without hardcoding. No auth:
   *  fees are public price-list data, not a secret. Fix round 14: this
   *  list IS the per-village table — one active row per village (exact
   *  name match wins over the grouped tier rows). */
  @Get() list() {
    return this.fees.find({ where: { isActive: true }, order: { fee: 'ASC' } });
  }
  /** Zone-to-zone (2026-12-08): the active fee matrix + the same-zone
   *  rate + the four zone labels. Public for the same reason as the
   *  fee list above — prices, not secrets. The owner panel's matrix
   *  editor reads this; the checkout's /calculate already carries it. */
  // المصفوفة النشطة ورسم المنطقة نفسها (قراءة عامة — أسعار لا أسرار).
  @Get('matrix') matrix() {
    return this.svc.listFeeMatrix();
  }
}

/** Fix round 14 (note 27) — the checkout calls POST /delivery-fees/quote
 *  BEFORE the customer pays: fee per merchant + total + one-trip or
 *  separate legs. Any authenticated customer may quote (orders.create);
 *  the quote never charges anything — it only prices the checkout. */
@Controller('delivery-fees')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class DeliveryFeeQuoteController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('orders.create')
  @Post('quote') quote(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: DeliveryFeeQuoteDto) {
    return this.svc.quoteDeliveryFees(u, dto);
  }
  /** Fix round 15 (R-38, BD-4): POST /delivery-fees/calculate — the
   *  checkout's {vendorIds, place} call. Same quote as /quote, plus a
   *  per-leg reason and the active fee table (see service). */
  @RequirePermissions('orders.create')
  @Post('calculate') calculate(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: DeliveryFeeQuoteDto) {
    return this.svc.calculateDeliveryFees(u, dto);
  }
}

@Controller('orders')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OrdersController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('orders.create')
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateOrderDto) {
    return this.svc.createOrder(u, dto);
  }
  /** «اطلب أي حاجة» — طلب مفتوح من محل مش مسجل (مقترح المميزات
   *  (ب) فكرة 1): نص الطلب + اسم المحل/المكان؛ كاش عند التسليم بس
   *  (ثمن الحاجة + الأجرة الثابتة حسب المنطقة — بلا مزاد وبلا
   *  تفاوض). نفس إذن إنشاء الطلبات (orders.create). */
  @RequirePermissions('orders.create')
  @Post('open-request') createOpenRequest(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateOpenRequestDto) {
    return this.svc.createOpenRequest(u, dto);
  }
  @RequirePermissions('orders.view')
  @Get() list(@CurrentUser() u: AuthedUser, @Query('limit') limit?: string, @Query('offset') offset?: string) { return this.svc.listOrders(u, { limit, offset }); }
  /** Fix round 10 (W20-B2) — GET /orders/mine NEVER existed: the call
   *  fell through to @Get(':id') with id='mine', Postgres rejected the
   *  uuid cast, and every customer got a persistent 500. This static
   *  route is registered BEFORE :id (same pattern as /jobs/seekers),
   *  and returns the caller's own orders as a customer
   *  (listMyOrders scopes by userId for EVERY role — a vendor
   *  promoted from customer still sees his own orders here). */
  /** قرار منتج 6 (S4 G5) — قائمة مراجعة المالك للتجار اللي معدل
   *  رفضهم للإيصالات أعلى من ضعف وسيط المنصة (≥ 5 قرارات). */
  @RequirePermissions('admin.reports')
  @Get('receipt-reject-review') receiptRejectReview(@CurrentUser() u: AuthedUser) { return this.svc.receiptRejectReview(u); }
  @RequirePermissions('orders.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser, @Query('limit') limit?: string, @Query('offset') offset?: string) { return this.svc.listMyOrders(u, { limit, offset }); }
  @RequirePermissions('orders.view')
  @Get(':id/private-image') privateImage(@Param('id') id: string, @Query('kind') kind: string, @CurrentUser() u: AuthedUser) { return this.svc.getOrderPrivateImage(id, u, kind); }
  /** الطلبات المتأخرة بدون دفع (Ahmed 2026-12-09): قائمة المالك +
   *  الموظفين المخوّلين + صاحب النشاط (نشاطه بس). تُسجَّل قبل :id
   *  (نفس فخ /orders/mine — لو سقطت بعده، id='stale' يضرب الـ uuid
   *  ويرجع 500). الخدمة تفرض النطاق. */
  @RequirePermissions('orders.view')
  @Get('stale') listStale(@CurrentUser() u: AuthedUser) { return this.svc.listStaleOrders(u); }
  @RequirePermissions('orders.view')
  @Get(':id') get(@Param('id') id: string, @CurrentUser() u: AuthedUser) { return this.svc.getOrder(id, u); }
  @RequirePermissions('orders.confirm_payment')
  @Post(':id/confirm-payment') confirm(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { idempotencyKey?: string }) {
    return this.svc.confirmPayment(id, u, b?.idempotencyKey);
  }
  /** Fix round 14 (receipt flow, notes 1 + 21) — the customer submits
   *  his payment receipt {method, receiptNumber, amount}; the vendor
   *  confirms (or rejects) it. This is the ONLY customer
   *  payment-confirmation path the frontend uses. */
  @RequirePermissions('orders.create')
  @Post(':id/receipt') submitReceipt(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { method?: unknown; receiptNumber?: unknown; amount?: unknown; receiptPhotoUrl?: unknown; ocrText?: unknown; ocrPayeeName?: unknown; ocrPayeeNumber?: unknown }) {
    return this.svc.submitOrderReceipt(id, u, b ?? {});
  }
  @RequirePermissions('orders.confirm_payment')
  @Post(':id/confirm-receipt') confirmReceipt(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.confirmOrderReceipt(id, u);
  }
  @RequirePermissions('orders.confirm_payment')
  @Post(':id/reject-receipt') rejectReceipt(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string; reasonCode?: string }) {
    return this.svc.rejectOrderReceipt(id, u, b?.reason, b?.reasonCode);
  }
  /** S4b — the customer opens a «نزاع» (dispute) on a payment
   *  confirmation: a ticket for the owner with all the evidence. */
  @RequirePermissions('orders.create')
  @Post(':id/receipt/dispute') disputeReceipt(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string }) {
    return this.svc.openReceiptDispute('order', id, u, b?.reason);
  }
  @RequirePermissions('orders.cancel')
  @Post(':id/cancel') cancel(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string }) {
    return this.svc.cancelOrder(id, u, b?.reason);
  }
  /** إلغاء طلب متأخر بدون دفع — المالك أو موظف يحمل صلاحية
   *  stale_orders.cancel فقط (العميل والتاجر يلغون من /cancel
   *  بالقواعد الموجودة). السبب إجباري، والإلغاء يوقف التذكيرات. */
  @RequirePermissions('stale_orders.cancel')
  @Post(':id/cancel-stale') cancelStale(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string }) {
    return this.svc.cancelStaleOrder(id, u, b?.reason);
  }
  /** تشغيل يدوي لفحص الطلبات المتأخرة — المالك أو ممنوح
   *  stale_orders.manage (نفس كود الخدمة؛ كان orders.cancel فالمنح
   *  وحده ميت عند الحارس). */
  @RequirePermissions('stale_orders.manage')
  @Post('admin/run-stale-order-sweep') runStaleSweep(@CurrentUser() u: AuthedUser) {
    return this.svc.runStaleOrderSweep(u);
  }
  /** R35 fix (S1-D3) — POST /orders/:id/exchange {itemId, size}: swap
   *  one item to another size of the same product. Customer-owned (or
   *  owner/admin); same permission family as cancel. */
  @RequirePermissions('orders.cancel')
  @Post(':id/exchange') exchange(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: ExchangeOrderItemDto) {
    return this.svc.exchangeOrderItem(id, u, dto);
  }

  /** تعديل الطلب بعد الإرسال (فكرة 7): عميل الطلب نفسه يعدّل بنوده
   *  قبل تأكيد التاجر — بعد التأكيد 409، وطلب مدفوع بإيصال 409. */
  @Post(':id/edit') edit(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: EditOrderDto) {
    return this.svc.editOrder(id, u, dto);
  }
  /** Fix round 14 (note 8) — the business refuses a paid order:
   *  full refund incl. delivery fee (when paid online), after admin
   *  approval of the request this creates. */
  @RequirePermissions('orders.update_status')
  @Post(':id/reject') reject(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string }) {
    return this.svc.rejectOrder(id, u, b?.reason);
  }
  @RequirePermissions('refunds.execute')
  @Post(':id/refund') refund(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body() b: { amount?: number; reason?: string; idempotencyKey?: string }) {
    return this.svc.refundOrder(id, u, b?.amount, b?.reason, b?.idempotencyKey);
  }
  /** R35 (D-RX-1) — pharmacist prices a prescription (Rx) order:
   *  POST /orders/:id/price {price, itemsText?}. Vendor-only (the
   *  service enforces vendor-or-owner + the unpriced-Rx shape). */
  @RequirePermissions('orders.update_status')
  @Post(':id/price') price(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { price?: unknown; itemsText?: unknown }) {
    return this.svc.priceOrder(id, u, b ?? {});
  }
  /** R35 (D-RX-1) — the customer chooses the direct-payment method for
   *  his prescription order: POST /orders/:id/payment-method
   *  {paymentMethod}. Rx orders are created with no method; without
   *  this step the receipt flow (which needs a method) could never run
   *  for them. Customer-only (or owner); once, while awaiting payment. */
  @RequirePermissions('orders.create')
  @Post(':id/payment-method') setPaymentMethod(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { paymentMethod?: unknown }) {
    return this.svc.setOrderPaymentMethod(id, u, b?.paymentMethod);
  }
  @RequirePermissions('orders.update_status')
  @Patch(':id/status') setStatus(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { status?: string; force?: boolean; prepMinutes?: unknown; reason?: string }) {
    // Fix round 15 follow-up (PATCH-status bypass) — the owner-only
    // {force: true} override rides in the same body; the service
    // enforces it (a vendor's force flag is ignored).
    // بطاقة مهمة المندوب: {prepMinutes} اختياري — تجاوز وقت تجهيز
    // هذا الطلب عند التأكيد/التجهيز (يسري والمهمة لسه pending).
    // Refund loop §1 — سبب الإلغاء يمر من هنا لإلغاء PATCH.
    return this.svc.setOrderStatus(id, u, b?.status ?? '', { force: b?.force === true, prepMinutes: b?.prepMinutes, reason: b?.reason });
  }
  /** التوفير الجزئي §7 — التاجر يبلّغ العميل بأصناف غير متوفرة قبل
   *  التجهيز (المتوفر + غير المتوفر + المبلغ المسترد المقترح). */
  @RequirePermissions('orders.update_status')
  @Post(':id/partial-offer') partialOffer(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: PartialOfferDto) {
    return this.svc.proposePartialOffer(id, u, dto);
  }
  /** التوفير الجزئي §7 — العرض الجزئي (المعلّق أو الأخير) على طلب. */
  @RequirePermissions('orders.view')
  @Get(':id/partial-offer') getPartialOffer(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.getPartialOfferForOrder(id, u);
  }
  /** F6 — owner-only hard delete (403 for everyone else, incl. vendors
   *  and staff). The service also checks the DB role = admin. */
  @RequirePermissions('orders.delete')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteOrder(id, u);
  }
}

/** شات الطلب (فكرة 2 — القسم (ب)): قراءة المحادثة + إرسال رسالة
 *  جوه الطلب النشط. الحارس يطلب orders.view (عند العميل والتاجر
 *  والمندوب والمالك)؛ الخدمة تفرض سكوب الطرفين (عميل الطلب +
 *  المندوب المكلَّف) والقراءة-فقط بعد انتهاء الطلب. */
@Controller('orders/:id/chat')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OrderChatController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('orders.view')
  @Get() list(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.listOrderChat(id, u);
  }
  @RequirePermissions('orders.view')
  @Post() send(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { body?: unknown }) {
    return this.svc.sendOrderChat(id, u, b?.body);
  }
}

@Controller('resources')
export class ResourcesController {
  constructor(private svc: CommerceService) {}
  // OptionalJwtGuard: الضيف يشوف موارد المعتمدين في أقسام مفعّلة
  // بس؛ صاحب النشاط/المالك يشوفوا مواردهم دايمًا.
  @UseGuards(OptionalJwtGuard)
  @Get() list(@Query('vendorId') vendorId?: string, @Query('type') type?: string, @Query('limit') limit?: string, @Query('offset') offset?: string, @Query('page') page?: string, @CurrentUser() u?: AuthedUser) {
    return this.svc.listResources(vendorId, type, u, { limit, offset, page });
  }
  @UseGuards(OptionalJwtGuard)
  @Get(':id') get(@Param('id') id: string, @CurrentUser() u?: AuthedUser) { return this.svc.getResource(id, u); }
  @UseGuards(OptionalJwtGuard)
  @Get(':id/availability') availability(@Param('id') id: string, @Query('date') date: string, @CurrentUser() u?: AuthedUser) {
    return this.svc.availability(id, date, u);
  }
  /** Fix round 15 (R-07) — the follow-up endpoint the UI was 404ing
   *  on: the doctor's follow-up config + (with ?patientName=) that
   *  patient's used/remaining state. Public, like availability. */
  @UseGuards(OptionalJwtGuard)
  @Get(':id/followups') followups(@Param('id') id: string, @Query('patientName') patientName?: string, @CurrentUser() u?: AuthedUser) {
    return this.svc.getDoctorFollowUps(id, patientName, u);
  }
  /** Fix round 14 (B4 — note 22): the hall's pricing matrix (public
   *  read) and the owner's set endpoint (hall-pricing.manage — the
   *  hall OWNER, never the admin, sets his prices). */
  @UseGuards(OptionalJwtGuard)
  @Get(':id/hall-pricing') hallPricing(@Param('id') id: string, @CurrentUser() u?: AuthedUser) { return this.svc.getHallPricing(id, u); }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('hall-pricing.manage')
  @Patch(':id/hall-pricing') setHallPricing(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: HallPricingDto) {
    return this.svc.setHallPricing(u, id, dto);
  }
  /** Fix round 14 (B4 — note 22): price quote — given a hall + date +
   *  day/night (or startTime), the correct price (Thursday premium
   *  applied automatically). Public: the customer picks the time and
   *  the system gives the price, before any booking. */
  @UseGuards(OptionalJwtGuard)
  @Get(':id/hall-price') hallPrice(
    @Param('id') id: string, @Query('date') date: string,
    @Query('timeOfDay') timeOfDay?: string, @Query('startTime') startTime?: string,
    @CurrentUser() u?: AuthedUser) {
    return this.svc.hallPrice(id, date, timeOfDay, startTime, u);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('resources.create')
  @Post('vendor/:vendorId') create(
    @Param('vendorId') vendorId: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateResourceDto) {
    return this.svc.createResource(vendorId, u, dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('resources.create')
  @Patch(':id') update(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body() dto: UpdateResourceDto) {
    return this.svc.updateResource(id, u, dto);
  }
  /** R45 (owner-options F4) — hard-delete a resource (doctor profile,
   *  field, table, hall, lesson). No DELETE route existed before
   *  (GET/POST/PATCH only); refused with 409 while live bookings
   *  reference it. */
  /** Emergency absence for one doctor/resource. No route permission:
   *  service enforces owner/admin or scoped bookings.reschedule /
   *  resources.create (a secretary may hold either). */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @Post(':id/emergency-absence') emergencyAbsence(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body() b: { startsAt?: unknown; endsAt?: unknown; reason?: unknown; clearWindowId?: unknown }) {
    return this.svc.setResourceEmergencyAbsence(u, id, b ?? {});
  }
  /** Voluntary extra slot for emergency-affected patients. Same
   *  service-side scope as emergency-absence. */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @Post(':id/emergency-extra-slot') emergencyExtraSlot(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body() b: { date?: unknown; startTime?: unknown; durationMins?: unknown }) {
    return this.svc.openEmergencyExtraSlot(u, id, b ?? {});
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('resources.create')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteResource(u, id);
  }
}

/** Fix round 14 (B4 — note 23): the activity OWNER sets his
 *  viewing/inspection hours. Read is public (the customer needs the
 *  hours before requesting a viewing); write is the owner or admin. */
@Controller('vendors/:vendorId/viewing-hours')
export class ViewingHoursController {
  constructor(private svc: CommerceService) {}
  @Get() get(@Param('vendorId') vendorId: string) { return this.svc.getViewingHours(vendorId); }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('viewing.manage')
  @Patch() set(
    @Param('vendorId') vendorId: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: ViewingHoursDto) {
    return this.svc.setViewingHours(u, vendorId, dto);
  }
  /** Final-audit W5 (§10 item 5) — clear (unset) the vendor's viewing
   *  hours. After this, GET answers set:false and no viewing slot is
   *  offered (D-20). Same permission as set. */
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('viewing.manage')
  @Delete() clear(@Param('vendorId') vendorId: string, @CurrentUser() u: AuthedUser) {
    return this.svc.clearViewingHours(u, vendorId);
  }
}

/** Fix round 15 follow-up (BD-V1): public booked viewing slots.
 *  Read is public (the customer needs the booked set before
 *  requesting a viewing); there is no write here. */
@Controller('vendors/:vendorId/viewing-booked')
export class ViewingBookedController {
  constructor(private svc: CommerceService) {}
  @Get() get(@Param('vendorId') vendorId: string, @Query('date') date?: string) {
    return this.svc.getViewingBooked(vendorId, date);
  }
}

/** Fix round 14 (B4 — notes 25 + 26): viewing requests. A request is
 *  a separate kind from support tickets — it lives under the
 *  customer's «طلباتي» (GET /my-orders, kind='viewing') and here,
 *  never under complaints/help. */
@Controller('viewing-requests')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ViewingRequestsController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('viewing.create')
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateViewingRequestDto) {
    return this.svc.createViewingRequest(u, dto);
  }
  @RequirePermissions('viewing.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) { return this.svc.listMyViewingRequests(u); }
  /** R45 (owner-options F4) — the owner's list of ALL viewing
   *  requests (admin-only inside the service). */
  @RequirePermissions('viewing.view')
  @Get() all(@CurrentUser() u: AuthedUser) { return this.svc.listAllViewingRequests(u); }
  @RequirePermissions('viewing.view')
  @Get('vendor/:vendorId') byVendor(@Param('vendorId') vendorId: string, @CurrentUser() u: AuthedUser) {
    return this.svc.listVendorViewingRequests(u, vendorId);
  }
  @RequirePermissions('viewing.view')
  @Get(':id') get(@Param('id') id: string, @CurrentUser() u: AuthedUser) { return this.svc.getViewingRequest(u, id); }
  @RequirePermissions('viewing.view')
  @Patch(':id/status') setStatus(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: ViewingRequestStatusDto) {
    return this.svc.setViewingRequestStatus(u, id, dto.status);
  }
  /** R46 (owner-options) — reschedule a viewing request's date/time.
   *  Same permission as the status route (the service itself enforces
   *  admin-or-activity-owner); the customer never reaches it. */
  @RequirePermissions('viewing.view')
  @Patch(':id') reschedule(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: RescheduleViewingRequestDto) {
    return this.svc.rescheduleViewingRequest(u, id, dto);
  }
  /** R45 (owner-options F4) — hard-delete a viewing request. No
   *  DELETE route existed before (POST/GET/PATCH only). */
  @RequirePermissions('viewing.delete')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteViewingRequest(u, id);
  }
}

@Controller('bookings')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class BookingsController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('bookings.create')
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateBookingDto) {
    return this.svc.createBooking(u, dto);
  }
  /** Fix round 8 — service booking (priced product, no resource):
   *  POST /bookings/service {vendorId, productId, date, timeSlot, paymentMethod, notes?}.
   *  A real Booking row, so mark-paid / confirm-payment / lists apply unchanged. */
  @RequirePermissions('bookings.create')
  @Post('service') createService(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateServiceBookingDto) {
    return this.svc.createServiceBooking(u, dto);
  }
  @RequirePermissions('bookings.view')
  @Get() list(@CurrentUser() u: AuthedUser, @Query('limit') limit?: string, @Query('offset') offset?: string) { return this.svc.listBookings(u, { limit, offset }); }
  /** Fix round 10 (W20-B2) — GET /bookings/mine NEVER existed: the
   *  call fell through to @Get(':id') with id='mine' and 500'd on the
   *  uuid cast for every customer. Static route before :id; returns
   *  the caller's own bookings as a customer (listMyBookings scopes
   *  by userId for EVERY role — a vendor promoted from customer
   *  still sees his own bookings here). */
  @RequirePermissions('bookings.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser, @Query('limit') limit?: string, @Query('offset') offset?: string) { return this.svc.listMyBookings(u, { limit, offset }); }
  /** إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
   *  قايمة المواعيد المتأثرة بإغلاق طارئ في فترة [from, to].
   *  Static route قبل :id (نفس قاعدة mine — W20-B2). */
  @RequirePermissions('bookings.view')
  @Get('affected') affected(@CurrentUser() u: AuthedUser, @Query('vendorId') vendorId: string, @Query('from') from: string, @Query('to') to: string, @Query('resourceId') resourceId?: string) {
    return this.svc.listAffectedAppointments(u, vendorId, from, to, resourceId);
  }
  @RequirePermissions('bookings.view')
  @Get(':id') get(@Param('id') id: string, @CurrentUser() u: AuthedUser) { return this.svc.getBooking(id, u); }
  @RequirePermissions('bookings.confirm_payment')
  @Post(':id/confirm-payment') confirm(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.confirmBookingPayment(id, u);
  }
  /** Fix round 7, N8 — the booking owner declares the direct transfer
   *  is done (prepaid at confirmation). Guarded by `bookings.create`
   *  (every customer who can create a booking holds it); the service
   *  additionally enforces ownership. Sets paymentStatus='paid' while
   *  the booking stays awaiting the vendor's receipt confirmation.
   *  Fix round 15 (R-30) — wired to the receipt flow: the call must
   *  carry {receiptNumber, amount?} and the number is saved as the
   *  booking's pending receipt (a body-less call is 400); the receipt
   *  flow (POST /bookings/:id/receipt -> confirm-receipt) stays the
   *  canonical customer payment-confirmation path. */
  @RequirePermissions('bookings.create')
  @Post(':id/mark-paid') markPaid(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { receiptNumber?: unknown; amount?: unknown }) {
    return this.svc.markBookingPaid(id, u, b ?? {});
  }
  /** Fix round 14 (receipt flow, notes 1 + 21) — the customer submits
   *  his payment receipt {method, receiptNumber, amount}; the vendor
   *  confirms (or rejects) it. This is the ONLY customer
   *  payment-confirmation path the frontend uses. */
  @RequirePermissions('bookings.create')
  @Post(':id/receipt') submitReceipt(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { method?: unknown; receiptNumber?: unknown; amount?: unknown; receiptPhotoUrl?: unknown; ocrText?: unknown; ocrPayeeName?: unknown; ocrPayeeNumber?: unknown }) {
    return this.svc.submitBookingReceipt(id, u, b ?? {});
  }
  @RequirePermissions('bookings.confirm_payment')
  @Post(':id/confirm-receipt') confirmReceipt(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.confirmBookingReceipt(id, u);
  }
  /** سياسة دفع التاجر (Ahmed 2026-12-08 20:26 + 20:29) — التاجر
   *  بيأكد استلام الكاش عند الحضور: حجز كله-كاش كاملًا، أو باقي
   *  التقسيم الكاش. بلا إيصال. */
  @RequirePermissions('bookings.confirm_payment')
  @Post(':id/confirm-cash') confirmCash(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.confirmCashBooking(id, u);
  }
  @RequirePermissions('bookings.confirm_payment')
  @Post(':id/reject-receipt') rejectReceipt(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string; reasonCode?: string }) {
    return this.svc.rejectBookingReceipt(id, u, b?.reason, b?.reasonCode);
  }
  /** S4b — the customer opens a «نزاع» (dispute) on a booking
   *  payment confirmation (same rule as orders). */
  @RequirePermissions('bookings.create')
  @Post(':id/receipt/dispute') disputeReceipt(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string }) {
    return this.svc.openReceiptDispute('booking', id, u, b?.reason);
  }
  /** Emergency recovery: the customer picks substitute / earliest /
   *  extra slot / priority waitlist / cancel+full refund. */
  @RequirePermissions('bookings.create')
  @Post(':id/emergency-choice') emergencyChoice(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body() b: { choice?: unknown; resourceId?: unknown; date?: unknown; startTime?: unknown }) {
    return this.svc.chooseEmergencyRecovery(u, id, b ?? {});
  }
  @RequirePermissions('bookings.cancel')
  @Post(':id/cancel') cancel(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string }) {
    // Refund loop §1 — سبب الإلغاء (إجباري للتاجر/المالك/الموظف).
    return this.svc.cancelBooking(id, u, b?.reason);
  }
  /** إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
   *  نقل حجز واحد لموعد جديد {date?, startTime?, timeSlot?}، ونقل
   *  جماعي لنفس التاجر {vendorId, moves: [{bookingId, date?,
   *  startTime?, timeSlot?}]}. بلا @RequirePermissions — الخدمة
   *  نفسها بتفرض النطاق (المالك أي تاجر، التاجر تاجره هو بس،
   *  الموظف حسب 'bookings.reschedule')، زي PATCH /vendors/:id.
   *  Static route 'reschedule-batch' قبل ':id/reschedule'. */
  @Post('reschedule-batch') rescheduleBatch(@CurrentUser() u: AuthedUser, @Body() b: { vendorId?: string; reason?: string; moves?: Array<{ bookingId: string; date?: string; startTime?: string; timeSlot?: string }> }) {
    return this.svc.rescheduleBatch(u, b ?? {});
  }
  @Post(':id/reschedule') reschedule(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { date?: string; startTime?: string; timeSlot?: string; reason?: string }) {
    return this.svc.rescheduleBooking(id, u, b ?? {});
  }
  /** R35 fix (D-77) — vendor/owner marks a confirmed booking
   *  completed (table 'attended' / service 'done'). Guarded by
   *  `bookings.confirm_payment`, the vendor-side confirmation
   *  permission (same family as confirm-receipt); the service
   *  additionally enforces vendor ownership, so a customer can
   *  never complete his own booking. */
  @RequirePermissions('bookings.confirm_payment')
  @Post(':id/complete') complete(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.completeBooking(id, u);
  }
  /** R35 fix (D-19/D-S8) — owner-only manual trigger for the 24h
   *  unpaid-booking expiry (same rule the daily scheduler runs).
   *  The service enforces owner-only via assertOwner (F6 pattern);
   *  the permission gate keeps the route authenticated. */
  @RequirePermissions('stale_orders.manage')
  @Post('expire-stale') expireStale(@CurrentUser() u: AuthedUser) {
    return this.svc.runStaleBookingExpiry(u);
  }
  /** Fix round 14 — direct admin refund of a paid booking (the order
   *  endpoint had no booking twin): credits the refunds-only wallet. */
  @RequirePermissions('refunds.execute')
  @Post(':id/refund') refund(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body() b: { amount?: number; reason?: string; idempotencyKey?: string }) {
    return this.svc.refundBooking(id, u, b?.amount, b?.reason, b?.idempotencyKey);
  }
  /** F6 — owner-only hard delete (403 for everyone else). The service
   *  also checks the DB role = admin. Deleting frees the slot. */
  @RequirePermissions('bookings.delete')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteBooking(id, u);
  }
}

@Controller('payments')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class PaymentsController {
  constructor(private svc: CommerceService) {}
  /** Fix round 8 (D3/N8) — the customer's «مدفوعاتي»: his paid bookings
   *  + paid orders (amount, method, vendor, date, code). Guarded by
   *  `bookings.view` — every customer who can book holds it; the service
   *  scopes strictly to the caller's own userId. */
  @RequirePermissions('bookings.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) { return this.svc.listMyPayments(u); }
  /** Fix round 18 (B-02) — the vendor's «مدفوعات نشاطي»: his paid
   *  orders + bookings with the buyer's name. Same permission as
   *  /payments/mine; the service scopes strictly to vendors the caller
   *  owns (owner reads any vendor). */
  @RequirePermissions('bookings.view')
  @Get('vendor') vendorPayments(@CurrentUser() u: AuthedUser, @Query('vendorId') vendorId?: string) {
    return this.svc.listVendorPayments(u, vendorId);
  }
  /** Fix round 14 (receipt flow, notes 1 + 21) — the vendor's pending
   *  receipts (orders + bookings of his own businesses, oldest first),
   *  each with customer name + phone + amount + receipt number +
   *  method. Admin sees all pending receipts. Requires BOTH confirm
   *  permissions (the vendor role holds both; customers 403). */
  // فكرة 1: الحارس كان بيطلب صلاحيتي تأكيد الطلبات والحجوزات معًا،
  // فموظف بصلاحية واحدة بس اترفض. الخدمة هي اللي بتفلتر حسب
  // الملكية/صلاحية الفريق لكل نوع — الحارس يكفيه bookings.view
  // (عند كل حساب مسجّل) والفلترة الحقيقية في listPendingReceipts.
  @RequirePermissions('bookings.view')
  @Get('pending-receipts') pendingReceipts(@CurrentUser() u: AuthedUser) { return this.svc.listPendingReceipts(u); }
  /** S4b — owner-only manual sweep of the 1-hour escalation: escalate
   *  every still-pending receipt older than `olderThanHours` (default
   *  1) that the owner has not been notified about yet. The daily
   *  task runs the same sweep automatically; this endpoint exists so
   *  the owner can force it (and so the e2e test can prove the
   *  escalation with olderThanHours: 0 instead of waiting an hour). */
  @RequirePermissions('orders.confirm_payment', 'bookings.confirm_payment')
  @Post('admin/escalate-stale-receipts') escalateStale(@CurrentUser() u: AuthedUser, @Body() b: { olderThanHours?: number }) {
    return this.svc.escalateStaleReceipts(b?.olderThanHours ?? undefined, u);
  }
  /** S4b — the OWNER resolves a receipt dispute (upheld = the
   *  customer was right: payment confirmed, wrongful-reject strike
   *  when the vendor had rejected it). Owner-only (the service
   *  enforces the admin role — a vendor must never resolve a dispute
   *  about his own receipts). */
  @RequirePermissions('orders.confirm_payment', 'bookings.confirm_payment')
  @Post('admin/disputes/:ticketId/resolve') resolveDispute(@Param('ticketId') ticketId: string, @CurrentUser() u: AuthedUser, @Body() b: { upheld?: boolean; note?: string }) {
    return this.svc.resolveReceiptDispute(ticketId, u, b?.upheld === true, b?.note);
  }
}

@Controller('deliveries')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class DeliveriesController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('deliveries.view')
  @Get('pool') pool(@CurrentUser() u: AuthedUser) { return this.svc.pool(u); }
  /** Fix round 18 (B-08) — the owner's delivery tab list. Plain GET
   *  (static sub-routes above take precedence); the service enforces
   *  owner-only. GET /deliveries/available-couriers already exists and
   *  already serves the owner too (P18-19's assign-dropdown source). */
  @RequirePermissions('deliveries.view')
  @Get() all(@CurrentUser() u: AuthedUser, @Query('status') status?: string,
    @Query('vendorId') vendorId?: string, @Query('courierId') courierId?: string) {
    return this.svc.ownerDeliveries(u, { status, vendorId, courierId });
  }
  @RequirePermissions('deliveries.assign')
  @Get('vendor') vendor(@CurrentUser() u: AuthedUser) { return this.svc.vendorDeliveries(u); }
  @RequirePermissions('deliveries.assign')
  @Get('available-couriers') free(@CurrentUser() u: AuthedUser, @Query('vendorId') vendorId?: string, @Query('deliveryId') deliveryId?: string) { return this.svc.availableCouriers(u, { vendorId, deliveryId }); }
  @RequirePermissions('deliveries.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) { return this.svc.myDeliveries(u); }
  // R35 (S5-D6): the customer's own deliveries for the tracking tab.
  @RequirePermissions('deliveries.view')
  @Get('my-orders') myOrders(@CurrentUser() u: AuthedUser) { return this.svc.myOrderDeliveries(u); }
  @RequirePermissions('deliveries.accept')
  @Post(':id/accept') accept(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.accept(id, u);
  }
  @RequirePermissions('deliveries.accept')
  @Post(':id/reject') reject(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.reject(id, u);
  }
  // بطاقة مهمة المندوب (أحمد 2026-12-08 §4أ): اعتذار المندوب عن
  // مشوار قبله — المهمة ترجع للمجمّع فورًا. نفس صلاحية القبول
  // (مندوب فقط)، والخدمة تتحقق أن المهمة مسندة إليه و'accepted'.
  @RequirePermissions('deliveries.accept')
  @Post(':id/apologize') apologize(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string }) {
    return this.svc.apologize(id, u, b?.reason);
  }
  // بطاقة مهمة المندوب (§4ب): إعادة إسناد مهمة مقبولة — المالك أو
  // موظف مخوّل فقط؛ الخدمة تستبعد التاجر صراحة (القفل يمنعه).
  @RequirePermissions('deliveries.assign')
  @Post(':id/reassign') reassign(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { courierId?: string; reason?: string }) {
    return this.svc.reassign(id, u, b?.courierId ?? '', b?.reason);
  }
  // بطاقة مهمة المندوب (§5): العميل يدخل كود التسليم في تطبيقه بعد
  // ضغطة المندوب «تم التسليم» — الكود الصح يؤكد التسليم. الخدمة
  // تتحقق أن الطلب طلبه.
  @RequirePermissions('deliveries.view')
  @Post(':id/confirm-code') confirmCode(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { code?: unknown }) {
    return this.svc.confirmDeliveryCode(id, u, b?.code);
  }
  // بطاقة مهمة المندوب (§5): فك قفل كود التسليم بعد استنفاد
  // المحاولات — المالك فقط (أو موظف مخوّل)، ويرسل كودًا جديدًا.
  @RequirePermissions('deliveries.delete')
  @Post(':id/unlock-code') unlockCode(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.unlockDeliveryCode(id, u);
  }
  /** «اطلب أي حاجة» — المندوب المسند إليه المهمة يسجّل المبلغ اللي
   *  دفعه فعلًا من جيبه عند الشراء (+ صورة إيصال المحل اختياريًا).
   *  نفس إذن تحديث حالة التوصيل (deliveries.update_status) — فعل
   *  مندوب على مهمته، والخدمة تتحقق من الملكية والحالة. */
  @RequirePermissions('deliveries.update_status')
  @Post(':id/record-purchase') recordPurchase(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: RecordPurchaseDto) {
    return this.svc.recordPurchase(id, u, dto);
  }
  @RequirePermissions('deliveries.assign')
  @Post(':id/assign') assign(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body('courierId') courierId: string) {
    return this.svc.assign(id, u, courierId);
  }
  @RequirePermissions('deliveries.update_status')
  @Patch(':id/status') setStatus(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body() b: { status: string; proofImageUrl?: string }) {
    return this.svc.setDeliveryStatus(id, u, b.status, b.proofImageUrl);
  }
  /** R64 (D1-3) — owner-only hard delete of one delivery job.
   *  409 while the job is in flight or carries multiple orders. */
  @RequirePermissions('deliveries.delete')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteDelivery(id, u);
  }
}

@Controller('refunds')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class RefundsController {
  constructor(private svc: CommerceService) {}
  /** The published refund policy (rules + corrected wording) — any
   *  signed-in user; shown before payment. */
  @RequirePermissions('refunds.view')
  @Get('policy') policy() { return this.svc.refundPolicy(); }
  @RequirePermissions('refunds.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) { return this.svc.listMyRefunds(u); }
  @RequirePermissions('refunds.view')
  @Get() list(@CurrentUser() u: AuthedUser, @Query('status') status?: string, @Query('vendorId') vendorId?: string) {
    return this.svc.listRefunds(u, { status, vendorId });
  }
  @RequirePermissions('refunds.view')
  @Get('settlement/:vendorId') settlement(@Param('vendorId') vendorId: string, @CurrentUser() u: AuthedUser) {
    return this.svc.vendorRefundSettlement(vendorId, u);
  }
  @RequirePermissions('refunds.view')
  @Get(':id') get(@Param('id') id: string, @CurrentUser() u: AuthedUser) { return this.svc.getRefund(id, u); }
  @RequirePermissions('refunds.create')
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateRefundDto) {
    return this.svc.requestRefund(u, dto);
  }
  @RequirePermissions('refunds.execute')
  @Post(':id/approve') approve(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.approveRefund(id, u);
  }
  @RequirePermissions('refunds.execute')
  @Post(':id/reject') reject(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: RejectRefundDto) {
    return this.svc.rejectRefund(id, u, b?.reason);
  }
  @RequirePermissions('refunds.cash_proof')
  @Post(':id/cash-proof') cashProof(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CashProofDto) {
    return this.svc.submitCashProof(id, u, dto);
  }
  // R35 (refunds D7 / D-04) — vendor reserves an approved refund for
  // cash payout BEFORE handing the cash over; release undoes it.
  @RequirePermissions('refunds.cash_proof')
  @Post(':id/cash-hold') holdCash(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.holdRefundForCash(id, u);
  }
  @RequirePermissions('refunds.cash_proof')
  @Post(':id/cash-hold/release') releaseCashHold(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.releaseRefundCashHold(id, u);
  }
  @RequirePermissions('refunds.execute')
  @Post(':id/approve-cash') approveCash(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.approveCashPayout(id, u);
  }
  @RequirePermissions('refunds.execute')
  @Post(':id/reject-cash') rejectCash(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string }) {
    return this.svc.rejectCashProof(id, u, b?.reason);
  }
  /** Refund loop — التاجر يرفق إثبات تحويل الاسترداد للعميل (رقم
   *  إيصال و/أو صورة، على نفس الوسيلة الأصلية). */
  @RequirePermissions('refunds.cash_proof')
  @Post(':id/payout-proof') payoutProof(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: PayoutProofDto) {
    return this.svc.submitPayoutProof(id, u, dto);
  }
  /** Refund loop — العميل أكّد استلام الاسترداد («تم الاستلام») —
   *  المحفظة تتصفّر والاسترداد يُسوَّى. */
  @RequirePermissions('refunds.view')
  @Post(':id/confirm-received') confirmReceived(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.confirmRefundReceived(id, u);
  }
  /** Refund loop — العميل قال «مستلمتش» — نزاع (مسار S4) للمالك. */
  @RequirePermissions('refunds.view')
  @Post(':id/dispute-not-received') disputeNotReceived(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string }) {
    return this.svc.disputeRefundNotReceived(id, u, b?.reason);
  }
  /** Refund loop — المالك يحسم نزاع الاسترداد (لصالح العميل/التاجر). */
  @RequirePermissions('refunds.execute')
  @Post('disputes/:ticketId/resolve') resolveDispute(@Param('ticketId') ticketId: string, @CurrentUser() u: AuthedUser, @Body() b: { upheld?: boolean; note?: string }) {
    return this.svc.resolveRefundDispute(ticketId, u, b?.upheld === true, b?.note);
  }
  /** R64 (D1-4) — owner-only hard delete of one refund request.
   *  409 while the request is unsettled; wallet ledger rows survive. */
  @RequirePermissions('refunds.delete')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteRefund(id, u);
  }
}

/** التوفير الجزئي §7 — العميل يرد على عرض الأصناف غير المتوفرة:
 *  قبول جزئي (تُلغى الأصناف دي بس) أو رفض (يتلغي الطلب كله). */
@Controller('partial-offers')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class PartialOffersController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('orders.view')
  @Post(':offerId/respond') respond(@Param('offerId') offerId: string, @CurrentUser() u: AuthedUser, @Body() b: { accept?: boolean }) {
    return this.svc.respondPartialOffer(offerId, u, b?.accept === true);
  }
}

/** R64 (D1-5) — payment receipts had no delete route (they only went
 *  as cascade side effects of order/booking deletes). Owner-only hard
 *  delete of one receipt; 409 while it is the live evidence of a
 *  payment in progress (see the service). */
@Controller('receipts')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ReceiptsController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('receipts.delete')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteReceipt(id, u);
  }
}

@Controller('wallet')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class WalletController {
  constructor(private svc: CommerceService) {}
  /** «محفظتي» — refunds-only wallet: total + per-business balances +
   *  ledger + pending requests. There is NO top-up endpoint: no route
   *  in this controller (or anywhere in the backend) can increase a
   *  balance — POST /wallet/topup does not exist (404). */
  @RequirePermissions('wallet.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) { return this.svc.getWallet(u); }
}

@Module({
  imports: [PeopleModule, PushModule, WhatsappModule, UploadsModule, CouponsModule, StockWatchModule, TypeOrmModule.forFeature([
    Order, OrderItem, OrderStatusHistory, OrderMessage, BookableResource, Booking, Delivery,
    Courier, Vendor, Product, Address, DeliveryFee, DeliveryFeeMatrix, Notification, AppConfig,
    PaymentConfirmation, PaymentReceipt, RefundRequest, WalletLedgerEntry, AuditLog, User, HallPricing, ViewingHours, ViewingRequest, Category,
    ServiceRequest, ServiceRequestQuote, SupportTicket, PartialOffer, ])],
  providers: [CommerceService],
  controllers: [PublicFeesController, DeliveryFeeQuoteController, OrdersController, OrderChatController, ResourcesController, ViewingHoursController, ViewingBookedController, ViewingRequestsController, BookingsController, PaymentsController, DeliveriesController, RefundsController, PartialOffersController, ReceiptsController, WalletController],
  exports: [CommerceService],
})
export class CommerceModule {}
