// People module: customer addresses, courier self-registration + admin
// approval, vendor subscriptions (plans, cash-paid marking, grace extension,
// suspension), notifications.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  ValidationPipe,
  Optional,
  Inject,
  Res,
} from '@nestjs/common';
import { redactLogString } from '../observability';
import {
  prepareNotification,
  paymentMethodAr,
  roleAr,
  permissionsAr,
  walletProviderAr,
  nameOrAr,
  suspensionReasonAr,
} from '../notification-copy';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import {
  Repository,
  DataSource,
  EntityManager,
  In,
  IsNull,
  Not,
  Brackets,
  QueryFailedError,
} from 'typeorm';
import type { EntityTarget, ObjectLiteral } from 'typeorm';
import {
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsArray,
  Min,
  Max,
  IsNotEmpty,
  IsIn,
  ArrayMaxSize,
  MaxLength,
} from 'class-validator';
import { vendorTitleFor, normalizeGender } from '../vendor-titles';
import { pickAllowed, assertMoneyNotNegative } from '../update-whitelist';
import { assertMoneyCap, isRealDateStr } from '../input-limits';
import {
  Address,
  Courier,
  Subscription,
  SubscriptionPlan,
  SubscriptionPayment,
  PlanPriceHistory,
  SubscriptionPaymentReceipt,
  VendorTermsHistory,
  AppConfig,
  Notification,
  Vendor,
  Category,
  Order,
  Booking,
  AuditLog,
  User,
  Delivery,
  RefundRequest,
  WalletLedgerEntry,
  SupportTicket,
  PaymentReceipt,
  DeliveryFee,
  DeliveryCompany,
  DeliveryCompanyRateHistory,
  DeliveryCompanyPayment,
  CommissionStatement,
  VendorTeamMember,
  VendorTeamInvitation,
  BookableResource,
  RoleEntity,
  Employee,
  OptionToggle,
} from '../entities';
import {
  ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR,
  assertActivityNotFrozen,
  COMMISSION_CONTACT_PERMISSION,
  commissionStatementDueOn,
  isCommissionStatementLate,
  extendedDueOn,
  shouldSuppressFrozenNotification,
} from '../commission-freeze';
import { PushModule, PushService, RealtimeService } from '../push/push.module';
import {
  zoneIdFromPlaceType,
  AREA_ZONE_KEYWORDS,
  areaZoneId,
  normalizeArea,
  effectiveDeliveryFee,
  numCoord,
  courierNearDestination,
  etaMinutesAr,
  haversineKm,
} from '../delivery-math';
import {
  normalizeReceiptRef,
  isValidReceiptRef,
  RECEIPT_REF_INVALID_AR,
  fetchReceiptPhotoBytes,
  sha256Hex,
} from '../receipt-antifraud';
import {
  isOwnSensitivePhotoUrl,
  SENSITIVE_PHOTO_NOT_OWN_ERROR_AR,
} from '../product-contract';
import {
  runReceiptSerialized,
  RECEIPT_CONFLICT_AR,
} from '../receipt-atomicity';
import {
  joinMoneyTx,
  withAdvisoryMoneyLock,
  afterMoneyCommit,
  auditMarkerExists,
  auditRowsByDetail,
  type AuditLike,
  currentMoneyEm,
} from '../money-locks';
import {
  assertPaymentReferenceFree,
  claimPaymentReference,
  paymentMethodsCompatible,
  receiptRefLockKey,
} from '../payment-reference';
import {
  JwtAuthGuard,
  CurrentUser,
  dayStr,
  dayStrInTz,
  dayStart,
  dayEnd,
  monthKey,
  monthBoundsOf,
  endOfCalendarMonth,
  shiftMonthKey,
  addCalendarMonth,
  addCalendarDays,
  calendarDayDiff,
  isProtectedUser,
  PROTECTED_ACCOUNT_MESSAGE,
  escapeLikePattern,
} from '../common';
import type { AuthedUser } from '../common';
import { assertStepUpFor } from '../auth/session-revoke';
import { employeeTemplatePermissions } from '../role-permissions';
import {
  PermissionsGuard,
  RequirePermissions,
  validateTeamPermissions,
  assertOwnerOrGranted,
  assertOwnerOrGrantedForVendor,
  assertActivityOwnerOnly,
  effectivePermissions,
  staffMayAccessVendor,
  isManagerOf,
  assertNotSelfDealing,
  teamRowEffectiveActive,
  buildTeamPermissionWindows,
  visibleTeamWindows,
  effectiveTeamPermissions,
  invitationPermissionWindowsView,
  materializeInvitationPermissionWindows,
  teamPermissionLabelAr,
  teamMembershipActive,
  teamRowGrantsWithToggles,
  isTeamSensitivePermission,
} from '../rbac';
import { listOptionToggles } from '../option-toggle-store';
import {
  parseGrantExpiry,
  isGrantExpired,
  grantExpiryLabelAr,
} from '../grant-duration';
import { normalizeResourceScopes } from '../clinic-scheduling';
import {
  normalizePendingTerms,
  termsAreZero,
  initialActivationState,
  activationPowersOn,
  dueActivationTransition,
  stateAfterAgreement,
  termsDetailsAr,
  PendingTerms,
  feeEffectiveDateError,
  mergeFeeChangeTerms,
  feeChangeNoopError,
} from '../vendor-activation';
import {
  dispatchWorkMirror,
  stampNotificationEventKey,
} from '../company-notify';
import { randomUUID } from 'crypto';
import { teamNameMatches } from '../team-candidate-match';
import { duesContext } from '../dues-context';
import { cardGatewayEffectivelyActive } from '../card-gateway/card-gateway-state';
import {
  unpaidMonths,
  priceAtMonth,
  seedTermsStartsAt,
  SEED_ARREARS_RESET_STARTS_AT,
  SUBSCRIPTION_GRACE_DAYS_KEY,
  DEFAULT_SUBSCRIPTION_GRACE_DAYS,
  subscriptionGraceDaysOf,
  rollingWindowStart,
  rollingWindowEnd,
  shouldSuspendVendorRolling,
  shouldSuspendVendorDaily,
  oldestUnpaidMonth,
  paidWithinDays,
  commissionSettlementDuePeriod,
  subscriptionMonthAccrues,
} from './subscription-math';
import { computeCompanyBilling } from './delivery-company-math';
import {
  vendorSubscriptionDueForMonth,
  transactionCommissionTerms,
  owedSubscriptionMonths,
  commissionStatementAmountForPeriod,
  reconcileOpenStatements,
  type VendorTermsRow,
} from './vendor-terms-math';
import {
  computeCourierStatement,
  courierCashHeldForOrder,
} from './courier-statement';
import { SubscriptionSchedulerService } from './subscription-scheduler.service';
import { publishInvalidation, INVALIDATE_TIERS } from '../scale/pubsub';
import {
  GLOBAL_COMMISSION_RATE_KEY,
  parseGlobalCommissionRate,
  commissionAccrues,
  subscriptionAccrues,
  isRevenueModel,
  effectiveCommissionPercentForModel,
  isOrderCategorySlug,
  bookingCommissionEligible,
} from '../commission';
import { orderMoney, bookingMoney, round2 } from '../finance/finance-buckets';
import { toPiasters, fromPiasters, sumMoney, compareMoney } from '../money';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Team-extra P1-3: a pending team invitation must be accepted
 *  within 14 days of being sent — a forgotten invitation carrying
 *  sensitive permissions used to stay acceptable for months/years
 *  (expiresAt was only the grant duration AFTER acceptance). */
export const TEAM_INVITATION_TTL_MS = 14 * 24 * 3600000;
export function teamInvitationAcceptExpired(
  inv: { status?: string; createdAt?: Date | string | null },
  now: number = Date.now(),
): boolean {
  if (inv.status !== 'pending') return false;
  const created =
    inv.createdAt instanceof Date
      ? inv.createdAt.getTime()
      : typeof inv.createdAt === 'string'
        ? Date.parse(inv.createdAt)
        : NaN;
  return Number.isFinite(created) && now >= created + TEAM_INVITATION_TTL_MS;
}

/** R4-D440 — سياق معاملة موافقة الشروط: كل عمل الانتقال (قراءة/
 *  كتابة/إشعار جرس/تدقيق) على مدير معاملة الـadvisory نفسه، فلا
 *  تحتجز الموافقة اتصالين من الـpool (المحتجَز + عامل) ولا تجمد
 *  دفعة موافقات لأنشطة مختلفة ذاتيًا. afterCommit: آثار جانبية لا
 *  تصلح داخل المعاملة (push شبكي + نسخ مرآة تقرأ صفوفًا ملتزمة)
 *  تُنفَّذ بعد الالتزام وتحرير الاتصال، وبجهد إضافي لا يفشل الرد. */
type TermsTx = { mgr: EntityManager; afterCommit: Array<() => Promise<void>> };

/** Quality (unsafe/base-to-string): explicit shapes for the JSON /
 *  raw-query / summary values this module used to read through `any`.
 *  Runtime behaviour is unchanged — these only name what the code
 *  already assumed, and unknown JSON is narrowed by the guards below
 *  instead of being stringified blindly ('[object Object]'). */
type SubscriptionSummary = Awaited<
  ReturnType<PeopleService['subscriptionSummary']>
>;
type SubscriberRow = SubscriptionSummary & { ownerActivityCount?: number };
/** suspendVendorInternal outcome: the suspended vendor, or the
 *  recheck skip verdict (no write happened). */
type SuspendVendorOutcome =
  Vendor | { skipped: true; vendorId: string; reason: string };
/** Company-payment row plus the notify-after-commit fields the locked
 *  writer attaches and the outer door strips before returning. */
type CompanyPaymentWithNotify = DeliveryCompanyPayment & {
  _notifyOwnerId?: string | null;
  _notifyAmount?: number;
  _notifyCompanyName?: string;
  _notifyVendorId?: string | null;
};
interface SeedArrearsCandidate {
  subId: string;
  vendorId: string;
  oldStartsAt: string | Date;
  vendorName: string;
}
interface GraceHealCandidate {
  subId: string;
  vendorId: string;
  oldGraceUntil: string | Date;
  vendorName: string;
}
interface HealProbeRow {
  missingTermSlugs?: string | null;
  needBackfill?: boolean;
  needCleanup?: boolean;
  needSeedArrearsReset?: boolean;
  needGraceUntilHeal?: boolean;
}
/** pg DELETE through TypeORM query(): [rows, affectedCount]. */
type DeleteQueryResult = [unknown[], number];
interface OwnerPaymentDetailsValue {
  bankAccount?: unknown;
  bankName?: unknown;
  bankAccountName?: unknown;
  instapay?: unknown;
  wallets?: Record<string, unknown>;
}
interface LedgerPaymentItem {
  id: string;
  vendorId: string;
  vendorName: string | null;
  ownerName: string | null;
  kind: string;
  amount: number;
  method: string | null;
  paidAt: Date;
  periodStart: string | null;
  periodEnd: string | null;
  source: string;
}
interface VendorJoinRequestRow {
  kind: 'vendor';
  id: string;
  refId: string;
  vendorId: string;
  ownerId: string;
  userId: string;
  name: string;
  businessName: string;
  ownerName: string | null;
  ownerTitle: string | null;
  phone: string | null;
  email: string | null;
  categoryId: string;
  categorySlug: string | null;
  categoryName: string | null;
  detail: string | null;
  status: Vendor['status'];
  subscriptionAmount: number | null;
  subscriptionStanding: string | null;
  commissionPercent: number;
  revenueModel: string;
  createdAt: Date;
}
interface CourierJoinRequestRow {
  kind: 'courier';
  id: string;
  refId: string;
  courierId: string;
  name: string;
  ownerName: string | null;
  phone: string | null;
  email: string | null;
  detail: string | null;
  status: Courier['status'];
  vehicleType: string | null;
  coverageAreas: string[];
  company: string | null;
  affiliationLabel: string;
  gpsAcknowledged: boolean;
  createdAt: Date;
}
type JoinRequestRow = VendorJoinRequestRow | CourierJoinRequestRow;
/** Heterogeneous loads of loadSubscriptionContext, in array order. */
type LoadFns<T extends readonly unknown[]> = {
  [K in keyof T]: () => Promise<T[K]>;
};
type SubscriptionLoads = [
  User[],
  Category[],
  Subscription[],
  SubscriptionPlan[],
  SubscriptionPayment[],
  RefundRequest[],
  WalletLedgerEntry[],
  PlanPriceHistory[],
  Order[],
  Booking[],
  AppConfig | null,
  VendorTermsHistory[],
];
/** Unknown JSON value -> plain record, else undefined (never throws). */
function recordOf(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}
/** Scalar text of an unknown JSON value: strings pass through,
 *  numbers/booleans stringify, objects/arrays/null become '' instead
 *  of '[object Object]'. */
function scalarString(v: unknown): string {
  return typeof v === 'string'
    ? v
    : typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean'
      ? String(v)
      : '';
}

/** R35 (D-56/D9) — an address MUST carry a non-empty street and a
 *  delivery contact phone: the spec requires a phone to reach the
 *  customer at delivery, and a street-less address can never be
 *  delivered or priced. Empty strings are rejected, not just missing
 *  values. */
export class AddressDto {
  @IsOptional() @IsString() @MaxLength(255) label?: string;
  @IsOptional() @IsString() @MaxLength(255) governorate?: string;
  @IsOptional() @IsString() @MaxLength(255) city?: string;
  @IsOptional() @IsString() @MaxLength(255) area?: string;
  @IsString() @IsNotEmpty() @MaxLength(500) street!: string;
  @IsOptional() @IsString() @MaxLength(255) building?: string;
  @IsOptional() @IsString() @MaxLength(255) floor?: string;
  @IsOptional() @IsString() @MaxLength(255) apartment?: string;
  @IsString() @IsNotEmpty() @MaxLength(32) phone!: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
  /** Fix round 2 (D6) — the zone/place the customer chose in the
   *  address form (built from the LIVE fee table). `placeName` is the
   *  exact fee-table place; `zoneId` is its tier (z-city / z-near /
   *  z-far / z-hamlet). Both optional; the service resolves them
   *  against the live fee table (see resolveAddressPlace) and stores
   *  the resolved pair — never a stale/hardcoded tier. */
  @IsOptional() @IsString() @MaxLength(128) zoneId?: string;
  @IsOptional() @IsString() @MaxLength(255) placeName?: string;
}
/** R35 (D-56/D9) — PATCH /addresses/:id. Every field optional (a patch
 *  touches only what it sends), but any street/phone it DOES send must
 *  be non-empty, and — with the whitelisting ValidationPipe on the
 *  controller — anything not declared here (userId, id, timestamps)
 *  is stripped before the service ever sees it, so an address can no
 *  longer be reassigned to another user. */
export class UpdateAddressDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(255) label?: string;
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(255) governorate?: string;
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(255) city?: string;
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(255) area?: string;
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(500) street?: string;
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(255) building?: string;
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(255) floor?: string;
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(255) apartment?: string;
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(32) phone?: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
  /** Fix round 2 (D6) — same chosen zone/place as AddressDto; an
   *  empty string clears the stored place (falls back to the zone /
   *  keyword derivation). */
  @IsOptional() @IsString() @MaxLength(128) zoneId?: string;
  @IsOptional() @IsString() @MaxLength(255) placeName?: string;
}
/** Fix round 14 (note 10) — delivery vehicles. Tuk-tuk joins motorcycle /
 *  bicycle / car / on foot. Stored values are the codes; the frontend
 *  shows the Arabic label. 'توكتوك' (and 'tuk-tuk') are accepted as
 *  aliases of 'tuk_tuk'. Anything else is a 400 — the vehicle list is
 *  closed, so a typo can never silently become a vehicle. */
export const COURIER_VEHICLE_TYPES = [
  'motorcycle',
  'bicycle',
  'car',
  'on_foot',
  'tuk_tuk',
] as const;
export type CourierVehicleType = (typeof COURIER_VEHICLE_TYPES)[number];
export const COURIER_VEHICLE_LABELS_AR: Record<string, string> = {
  motorcycle: 'موتوسيكل',
  bicycle: 'دراجة',
  car: 'سيارة',
  on_foot: 'على الأقدام',
  tuk_tuk: 'توكتوك',
};
export function normalizeVehicleType(v?: string | null): string | undefined {
  if (v === undefined || v === null || String(v).trim() === '')
    return undefined;
  const t = String(v).trim();
  if (t === 'توكتوك' || t === 'tuk-tuk' || t === 'tuktuk') return 'tuk_tuk';
  if ((COURIER_VEHICLE_TYPES as readonly string[]).includes(t)) return t;
  throw new BadRequestException(
    `نوع المركبة غير مدعوم — اختر واحدًا من: ${COURIER_VEHICLE_TYPES.join('، ')} (توكتوك = tuk_tuk)`,
  );
}
/** Fix round 14 (note 10) — coverage areas are a free list of place names
 *  the courier writes himself (villages / hamlets / cities where he is
 *  usually present). Cleaned: trimmed, empties dropped, duplicates
 *  removed, at most 50 names. */
export function cleanCoverageAreas(a?: string[] | null): string[] | undefined {
  if (a === undefined || a === null) return undefined;
  if (!Array.isArray(a))
    throw new BadRequestException('مناطق التغطية لازم تكون قائمة أسماء أماكن');
  const out: string[] = [];
  for (const x of a) {
    const t = String(x ?? '').trim();
    if (t && !out.includes(t)) out.push(t);
  }
  if (out.length > 50)
    throw new BadRequestException('أقصى عدد مناطق تغطية 50 منطقة');
  return out;
}
/** Finish-line onboarding — a courier's delivery profile is COMPLETE
 *  only when he recorded HOW he delivers (vehicleType) and WHERE (at
 *  least one coverage area). The join form collects neither (only an
 *  optional note + the mandatory GPS ack); they are completed in
 *  «بيانات التوصيل» after approval. Until then the courier sees no
 *  pool tasks, accepts none, and never appears in a vendor's
 *  free-courier list — the join page already promises exactly that
 *  («تُكمل بيانات التوصيل الخاصة بك فتظهر لك المهام»). Shared by the
 *  people service (approval notification) and the commerce service
 *  (pool / accept / available-couriers / assign gates). */
export const COURIER_PROFILE_INCOMPLETE_MSG =
  'أكمل بيانات التوصيل أولًا — وسيلة النقل ومناطق التغطية — من صفحة «بيانات التوصيل» لتظهر لك مهام التوصيل.';
export function courierProfileIncomplete(c: {
  vehicleType?: string | null;
  coverageAreas?: string[] | null;
}): boolean {
  return !c.vehicleType || !(c.coverageAreas ?? []).length;
}
export class CourierRegisterDto {
  @IsOptional() @IsString() @MaxLength(255) vehicleType?: string;
  @IsOptional() @IsString() @MaxLength(64) licenseNo?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(50) coverageAreas?: string[];
  /** Delivery company the courier belongs to (F16). Optional; null/empty
   *  = freelance («حر»). Visible attribute only — couriers stay pooled. */
  @IsOptional() @IsString() @MaxLength(255) company?: string;
  /** Registered delivery company picked from the dropdown (courier-
   *  affiliation billing, 2026-12-08): the id of a company the owner
   *  registered, or null = freelance («حر»). Wins over `company` when
   *  both are sent; an unknown id is a 400. */
  @IsOptional() @IsString() @MaxLength(128) companyId?: string | null;
  /** Mandatory (Ahmed 2026-11-26): the courier must keep location ON at
   *  all times so the merchant sees the nearest courier. Registration is
   *  rejected when this is missing or false. */
  @IsBoolean() gpsAcknowledged!: boolean;
}
export class CourierJoinRequestDto {
  /** Minimal join-request payload from the «عايز توصّل طلبات؟» form (fix
   *  round 4, G7): the form has no vehicle/coverage fields — only an
   *  optional detail note. All fields optional except the GPS ack. */
  @IsOptional() @IsString() @MaxLength(255) vehicleType?: string;
  @IsOptional() @IsString() @MaxLength(64) licenseNo?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(50) coverageAreas?: string[];
  @IsOptional() @IsString() @MaxLength(255) company?: string;
  /** Registered delivery company id (see CourierRegisterDto). */
  @IsOptional() @IsString() @MaxLength(128) companyId?: string | null;
  @IsOptional() @IsString() @MaxLength(1000) detail?: string;
  /** Mandatory (Ahmed 2026-11-26): the courier must keep location ON at
   *  all times. The join form shows the GPS warning; the request is
   *  rejected without the acknowledgement — same rule as register. */
  @IsBoolean() gpsAcknowledged!: boolean;
}
export class CourierUpdateDto {
  /** Owner sets/changes the courier's company (F16). Empty string or
   *  null clears it → freelance («حر»). */
  @IsOptional() @IsString() @MaxLength(255) company?: string | null;
  /** Registered delivery company id (see CourierRegisterDto) — wins
   *  over `company` when both are sent. */
  @IsOptional() @IsString() @MaxLength(128) companyId?: string | null;
  /** Fix round 14 (note 10): the owner may also correct the vehicle
   *  (tuk-tuk included) and the coverage-area list. */
  @IsOptional() @IsString() @MaxLength(255) vehicleType?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(50) coverageAreas?: string[];
}
/** Fix round 14 (note 10): the courier updates his OWN profile —
 *  vehicle (tuk-tuk included), the villages/hamlets/cities he covers,
 *  and his company affiliation. Only his own record (userId from JWT). */
export class CourierSelfUpdateDto {
  @IsOptional() @IsString() @MaxLength(255) vehicleType?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(50) coverageAreas?: string[];
  /** فكرة 2: مندوب أنشأته شركته يقرّ GPS بنفسه من تعديل ملفه —
   *  الإقرار شخصي، الشركة ما تقرّش نيابة عنه. true بس اللي تتسجل؛
   *  false ما تلغيش إقرار قائم. */
  @IsOptional() @IsBoolean() gpsAcknowledged?: boolean;
  @IsOptional() @IsString() @MaxLength(255) company?: string | null;
  /** Registered delivery company id (see CourierRegisterDto) — wins
   *  over `company` when both are sent. */
  @IsOptional() @IsString() @MaxLength(128) companyId?: string | null;
}
/** Delivery-company registration (owner only, 2026-12-08): a company
 *  is created by the OWNER — couriers only pick from the registered
 *  list. Billing model is required (subscription / commission / both,
 *  like a vendor's); amounts default to 0 — a 0-EGP company is
 *  registered but not billable until the owner sets real terms. */
export class DeliveryCompanyCreateDto {
  @IsString() @IsNotEmpty() @MaxLength(255) name!: string;
  @IsOptional() @IsString() @MaxLength(32) phone?: string;
  @IsOptional() @IsString() @MaxLength(254) email?: string;
  @IsOptional() @IsString() @MaxLength(1000) address?: string;
  @IsString() @IsIn(['subscription', 'commission', 'both']) revenueModel!:
    'subscription' | 'commission' | 'both';
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  subscriptionAmountMonthly?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) commissionPercent?: number;
}
/** Owner edits a delivery company: contact fields any time; terms
 *  (model/amounts) through the same call — a terms change closes the
 *  open rate-history row and opens a new one (forward-only). */
export class DeliveryCompanyUpdateDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(255) name?: string;
  @IsOptional() @IsString() @MaxLength(32) phone?: string | null;
  @IsOptional() @IsString() @MaxLength(254) email?: string | null;
  @IsOptional() @IsString() @MaxLength(1000) address?: string | null;
  @IsOptional()
  @IsString()
  @IsIn(['subscription', 'commission', 'both'])
  revenueModel?: 'subscription' | 'commission' | 'both';
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  subscriptionAmountMonthly?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) commissionPercent?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}
/** Owner records a payment received from a delivery company (same four
 *  real methods as vendor payments). A subscription payment must name
 *  its month (periodStart YYYY-MM-DD); paying an already-paid month
 *  again is a 409. */
export class DeliveryCompanyPaymentDto {
  @IsString() @IsIn(['subscription', 'commission']) kind!:
    'subscription' | 'commission';
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99999999.99)
  amount!: number;
  @IsString()
  @IsIn(['cash', 'wallet', 'instapay', 'bank_transfer'])
  method!: string;
  @IsOptional() @IsString() @MaxLength(64) periodStart?: string;
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
/** فكرة 2 (أحمد 2026-12-10) — الشركة (تاجر النقل والتوصيل) تضيف
 *  مندوبها بنفسها: العميل المسجّل عادي يُعرَّف بـuserId أو برقم
 *  موبايله المسجّل. واحد من الاتنين إجباري (الخدمة تتحقق). */
export class CompanyAddCourierDto {
  /** الاسم الكامل + رقم الموبايل معًا بالظبط (أحمد 2026-12-10):
   *  الاتنين إجباري والمطابقة للاتنين معًا — مفيش بحث بواحد لوحده. */
  @IsString() @IsNotEmpty() @MaxLength(255) name!: string;
  @IsString() @IsNotEmpty() @MaxLength(32) phone!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(200) permissions?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(100) permissionWindows?: unknown[];
  /** مدة المنح (أحمد 2026-12-15): تاريخ انتهاء العضوية/الصلاحيات (ISO) أو فاضي للدائم. */
  @IsOptional() @IsString() @MaxLength(64) expiresAt?: string | null;
}
/** دعوة فريق نشاط عامة (كل التجار): اسم كامل + موبايل بالظبط، دور،
 *  وصلاحيات جانب التاجر المعروضة مع الدعوة. */
export class TeamInvitationDto {
  @IsString() @IsNotEmpty() @MaxLength(255) name!: string;
  @IsString() @IsNotEmpty() @MaxLength(32) phone!: string;
  @IsOptional() @IsString() @MaxLength(255) role?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(200) permissions?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(100) permissionWindows?: unknown[];
  /** مدة المنح (أحمد 2026-12-15): تاريخ انتهاء العضوية/الصلاحيات (ISO) أو فاضي للدائم. */
  @IsOptional() @IsString() @MaxLength(64) expiresAt?: string | null;
}
export class CourierLocationDto {
  @IsNumber() @Min(-90) @Max(90) lat!: number;
  @IsNumber() @Min(-180) @Max(180) lng!: number;
  /** GEO-EXTRA P2-1: browser-reported accuracy (metres), optional
   *  for older clients; a fix worse than the service threshold is
   *  refused server-side instead of pinning a fake nearest spot. */
  @IsOptional() @IsNumber() @Min(0) @Max(100000) accuracy?: number;
}
export class PlanDto {
  @IsString() @MaxLength(255) nameAr!: string;
  @IsOptional() @IsString() @MaxLength(128) categoryId?: string;
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0, {
    message:
      'سعر الباقة الشهري لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر',
  })
  @Max(99999999.99)
  priceMonthly!: number;
  @IsOptional() features?: Record<string, unknown>;
}
/** R4-D460: real all-optional DTO for PATCH plans/:id (was Partial<>).
 *  R4-D462 (train 19): same caps as create (silent-clean-merge trap). */
export class UpdatePlanDto {
  @IsOptional() @IsString() @MaxLength(255) nameAr?: string;
  @IsOptional() @IsString() @MaxLength(128) categoryId?: string;
  @IsOptional()
  @IsNumber(
    {},
    {
      message:
        'سعر الباقة الشهري لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر',
    },
  )
  @Min(0, {
    message:
      'سعر الباقة الشهري لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر',
  })
  @Max(99999999.99)
  priceMonthly?: number;
  @IsOptional() features?: Record<string, unknown>;
}

/** R35 (D-1) — the FOUR real subscription-payment methods, both
 *  directions (merchant -> Ahmed, same as customer -> merchant).
 *  Anything else is rejected with 400. */
export const SUBSCRIPTION_PAYMENT_METHODS = [
  'cash',
  'wallet',
  'instapay',
  'bank_transfer',
  'card_gateway',
] as const;

/** R35 (D-1) — a merchant submits the evidence of a subscription
 *  payment he made OUTSIDE the app: the method he used, the amount
 *  (must equal the plan price exactly) and, for non-cash methods, the
 *  transfer receipt number. Cash has no receipt number. */
export class SubmitSubscriptionReceiptDto {
  @IsString() @MaxLength(255) method!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) amount!: number;
  @IsOptional() @IsString() @MaxLength(64) receiptNumber?: string;
  /** دفع المستحقات (أحمد 2026-12-08): صورة الإيصال — بديل لرقم
   *  الإيصال (واحد من الاتنين يكفي لغير الكاش). رابط عام مرفوع عبر
   *  POST /uploads/photo (kind 'receipt'). */
  @IsOptional() @IsString() @MaxLength(200000) receiptPhotoUrl?: string;
  // R65 reconciliation: the frontend's vendor commission card posts its
  // receipts to this same endpoint with kind 'commission' — without
  // this field the whitelist silently dropped it and every commission
  // receipt was recorded as a SUBSCRIPTION receipt (wrong ledger
  // kind, wrong owner queue). 'subscription' is the default.
  @IsOptional() @IsIn(['subscription', 'commission']) kind?: string;
}

/** R35 (D-1) — the owner records a subscription payment directly
 *  (he received it: cash in hand, or a transfer he verified himself).
 *  Mirrors markCommissionCashPaid. */
export class RecordSubscriptionPaymentDto {
  @IsOptional() @IsString() @MaxLength(255) method?: string;
  @IsOptional() @IsString() @MaxLength(64) receiptNumber?: string;
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}

/** R35 (D-1) — Ahmed's registered payment details, shown to a merchant
 *  so he can pay his subscription to the right place. Same shape as a
 *  vendor's PaymentDetails (bank + 3 wallets + InstaPay); blanks are
 *  dropped on save, never stored. Seeded empty — Ahmed fills it in
 *  from the owner panel; no value is ever invented. */
export class OwnerPaymentDetailsDto {
  @IsOptional() @IsString() @MaxLength(64) bankAccount?: string;
  @IsOptional() @IsString() @MaxLength(255) bankName?: string;
  @IsOptional() @IsString() @MaxLength(255) bankAccountName?: string;
  @IsOptional() @IsString() @MaxLength(128) instapay?: string;
  @IsOptional() wallets?: {
    vodafone?: string;
    etisalat?: string;
    orange?: string;
  };
}

/** Fix round 6, I8 — preloaded inputs for buildSubscriptionSummary:
 *  one bulk query per table for a whole vendor list, instead of ~5
 *  queries per vendor. */
export type SubscriptionContext = {
  owners: Map<string, User>;
  catNames: Map<string, string | null>;
  /** Vendor titles: category slug by category id (the title needs
   *  the slug; the vendor row carries only the UUID). */
  catSlugs: Map<string, string | null>;
  subsByVendor: Map<string, Subscription[]>;
  plansById: Map<string, SubscriptionPlan>;
  paymentsByVendor: Map<string, SubscriptionPayment[]>;
  /** Fix round 14 (note 5 — auto-deduct): approved refunds still owed
   *  by each business (count + remaining EGP). The subscription the
   *  business owes the owner is NEVER reduced by these — they are a
   *  separate obligation line (business → customer), shown so the
   *  merchant settlement reflects approved refunds. */
  pendingRefundsByVendor: Map<string, { count: number; total: number }>;
  /** R35 (D-17) — plan price-history rows by plan id, so each unpaid
   *  month is priced from the price in effect during that month. */
  priceHistoryByPlan: Map<string, PlanPriceHistory[]>;
  /** R35 (settings C-D1) — accrued commission per vendor (EGP): Σ
   *  COLLECTED amounts of non-cancelled orders × the vendor's STORED
   *  commission % — the SAME definition the admin reports use (admin
   *  module bookingsCounts / revenueReport), so the subscribers/dues
   *  figures and the reports can never disagree. Collected = paid
   *  orders at total, COD orders at delivery, everything else 0
   *  (audit-decisions-6 — Ahmed: commission accrues with each
   *  collected payment, never on an unpaid total). Commission PAID
   *  is already in paymentsByVendor (ledger kind='commission');
   *  owed = accrued − paid, computed in buildSubscriptionSummary. */
  commissionAccruedByVendor: Map<string, number>;
  /** عمولة متراكمة لكل تاجر مقسومة بشهر الطلب/الحجز — كشف فترة
   *  بعينها بيتحسب من المتراكم حتى نهاية فترته بس، لا من كسب
   *  الشهر الحالي (إصلاح فلوس 2026-12-11). */
  commissionAccruedByVendorMonth: Map<string, Map<string, number>>;
  /** سجل شروط كل تاجر التاريخي (تجربة/تغيير رسوم/تبديل نموذج) —
   *  تسعير الشهور والعمولة بلا لقطة من الصف الساري وقتها. */
  termsHistoryByVendor: Map<string, VendorTermsRow[]>;
  /** النسبة العامة للعمولة — للنسبة الفعالة المعروضة (تاجر بلا نسبة صريحة). */
  globalCommissionPercent: number;
};

@Injectable()
export class PeopleService {
  constructor(
    @InjectRepository(Address) private addresses: Repository<Address>,
    @InjectRepository(DeliveryFee)
    private deliveryFees: Repository<DeliveryFee>,
    @InjectRepository(Courier) private couriers: Repository<Courier>,
    @InjectRepository(Subscription) private subs: Repository<Subscription>,
    @InjectRepository(SubscriptionPlan)
    private plans: Repository<SubscriptionPlan>,
    @InjectRepository(SubscriptionPayment)
    private payments: Repository<SubscriptionPayment>,
    @InjectRepository(SubscriptionPaymentReceipt)
    private subReceipts: Repository<SubscriptionPaymentReceipt>,
    // كشف العمولة الشهري (أحمد 2026-12-09): كشف واحد لكل تاجر عن كل
    // شهر محاسبي — يُنشأ آخر الشهر ويُسدَّد من دفعات العمولة المؤكدة.
    @InjectRepository(CommissionStatement)
    private commissionStatements: Repository<CommissionStatement>,
    // S4 — cross-table receipt-number check: a subscription/commission
    // receipt number must not already evidence a customer payment.
    @InjectRepository(PaymentReceipt)
    private paymentReceipts: Repository<PaymentReceipt>,
    @InjectRepository(AppConfig) private appConfig: Repository<AppConfig>,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Delivery) private deliveries: Repository<Delivery>,
    @InjectRepository(RefundRequest) private refunds: Repository<RefundRequest>,
    @InjectRepository(WalletLedgerEntry)
    private walletLedger: Repository<WalletLedgerEntry>,
    @InjectRepository(SupportTicket) private tickets: Repository<SupportTicket>,
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(PlanPriceHistory)
    private priceHistory: Repository<PlanPriceHistory>,
    @InjectRepository(VendorTermsHistory)
    private vendorTermsHistory: Repository<VendorTermsHistory>,
    // Delivery-company billing (2026-12-08): registered companies,
    // their forward-only terms history, and their payment ledger.
    @InjectRepository(DeliveryCompany)
    private companies: Repository<DeliveryCompany>,
    @InjectRepository(DeliveryCompanyRateHistory)
    private companyRateHistory: Repository<DeliveryCompanyRateHistory>,
    @InjectRepository(DeliveryCompanyPayment)
    private companyPayments: Repository<DeliveryCompanyPayment>,
    // فكرة 2: مندوب الشركة موظف في فريق نشاطها (صف فريق بلا صلاحيات
    // لوحة — الانتماء والشغل من سجل المندوب نفسه، والفريق للظهور
    // كموظف تابع بس؛ صلاحيات admin-only عمرها ما تعدّي من الفريق).
    @InjectRepository(VendorTeamMember)
    private team: Repository<VendorTeamMember>,
    @InjectRepository(VendorTeamInvitation)
    private invitations: Repository<VendorTeamInvitation>,
    // R64 (D1-2) — deleteSubscription runs its cascade in one transaction.
    @InjectDataSource() private ds: DataSource,
    // تنبيه «المندوب قرب منك» (فكرة 8) + دفع المستحقات (أحمد 2026-12-08 22:26) —
    // PushService لإرسال الإشعار push + صف جرس؛ @Optional() حتى لا يكسر أي
    // وحدة اختبار تُنشئ PeopleService من غير PushModule — والجرس هو السجل
    // الدائم، والـ push جهد إضافي.
    @Optional() @Inject(PushService) private push?: PushService,
    // Fix D (session-revocation FAIL §7): company-courier
    // permission changes/removal must force the courier's open
    // SSE stream to reconnect+resync, as ops team update/remove
    // already do. Optional for positional unit construction.
    @Optional() @Inject(RealtimeService) private realtime?: RealtimeService,
  ) {}

  /** Fix round 2 (D9c) — نفس نمط commerce: صفوف تأكيد إيصالات
   *  الاشتراكات/العمولات تُخزَّن بالاسم ورقم المورد وقت الكتابة. */
  private async auditActorName(userId: string): Promise<string | null> {
    const u = await this.users.findOne({ where: { id: userId } });
    return u?.fullName ?? null;
  }

  /** R35 (D-56/D8) — the backend read of the city.* settings keys: the
   *  city name / governorate an address is stored with come from the
   *  owner's city settings (POST /admin/config city.nameAr /
   *  city.governorate) when the client sends none, so an admin city
   *  edit flows into new addresses server-side instead of living only
   *  in one browser's local state. Falls back to the CITY_CONFIG
   *  defaults when no key is set yet. */
  private async configuredCityName(): Promise<string> {
    const cfg = await this.config.findOne({ where: { key: 'city.nameAr' } });
    const v = (cfg?.value as { nameAr?: string } | null)?.nameAr?.trim();
    return v || 'ديرب نجم';
  }
  private async configuredGovernorate(): Promise<string> {
    const cfg = await this.config.findOne({
      where: { key: 'city.governorate' },
    });
    const v = (
      cfg?.value as { governorate?: string } | null
    )?.governorate?.trim();
    return v || 'الشرقية';
  }

  /** D5 — ONE server-side availability truth. A courier is effectively
   *  available iff he has no active delivery (accepted/picked_up/on_way)
   *  AND his stored flag says 'available'. The stored flag used to
   *  diverge from reality (e.g. a delivery completed/cancelled through
   *  the ORDER path left him 'busy' forever in the team list and out of
   *  the vendor's free-courier list, while his own tasks page — which
   *  reads deliveries — showed him free). The read heals a
   *  delivery-driven stale 'busy' flag when no active delivery exists;
   *  a manual off-duty flag is never healed. Every list (team,
   *  available-couriers, ops center) goes through this one function. */
  async effectiveAvailability(couriers: Courier[]) {
    const ids = couriers.map((c) => c.id);
    const activeIds = new Set<string>();
    if (ids.length) {
      const rows = await this.deliveries
        .createQueryBuilder('d')
        .select('d.courierId', 'courierId')
        .where('d.courierId IN (:...ids)', { ids })
        .andWhere(`d.status IN ('accepted','picked_up','on_way')`)
        .getRawMany<{ courierId: string }>();
      rows.forEach((r) => activeIds.add(r.courierId));
    }
    const out = new Map<
      string,
      { availability: 'available' | 'busy'; hasActiveDelivery: boolean }
    >();
    for (const c of couriers) {
      const busy = activeIds.has(c.id);
      let effective: 'available' | 'busy';
      if (busy) effective = 'busy';
      else if (c.availability === 'busy' && c.availabilitySource !== 'manual')
        effective = 'available';
      else effective = c.availability;
      out.set(c.id, { availability: effective, hasActiveDelivery: busy });
      if (effective !== c.availability) {
        // P2-11: تحديث عمود واحد مشروط بالقيمة المقروءة — save(c)
        // كاملًا من قراءة قديمة كان يكتب فوق قبول/موقع/انتماء أحدث
        // (آخر كاتب يكسب). الخاسر في السباق يسيب الأحدث زي ما هو.
        const prev = c.availability;
        const claim = await this.couriers.update(
          { id: c.id, availability: prev },
          { availability: effective },
        );
        if (claim.affected) c.availability = effective;
      }
    }
    return out;
  }

  /** Fix round 2 (D6) — resolve the zone/place a client sends with an
   *  address against the LIVE fee table, so what is stored is always a
   *  real place (or a real tier), never a stale label:
   *  - placeName matches an ACTIVE fee row (exact name) -> the row's
   *    place is stored, and zoneId is the row's own link (zoneId, else
   *    placeType mapping), else the sent zoneId when it is a known tier.
   *  - placeName matches NO active row (renamed/deleted mid-session,
   *    stale client) -> the place is DROPPED (null), not stored as a
   *    dead string: pricing falls back to the tier / keyword chain
   *    instead of exact-matching nothing forever. The address save
   *    itself never fails for fee-table drift.
   *  - no placeName -> the sent zoneId is kept only when it is one of
   *    the four known tiers; anything else is dropped.
   *  An empty-string placeName clears a previously stored place. */
  private async resolveAddressPlace(
    placeName?: string | null,
    zoneId?: string | null,
  ): Promise<{ placeName: string | null; zoneId: string | null }> {
    const knownZone = (z?: string | null): string | null =>
      z && Object.keys(AREA_ZONE_KEYWORDS).includes(z) ? z : null;
    const sentZone = knownZone(zoneId?.trim());
    const name = placeName?.trim() ? placeName.trim() : null;
    if (!name) return { placeName: null, zoneId: sentZone };
    const row = await this.deliveryFees.findOne({
      where: { placeName: name, isActive: true },
    });
    if (!row) return { placeName: null, zoneId: sentZone };
    return {
      placeName: row.placeName,
      zoneId: row.zoneId ?? zoneIdFromPlaceType(row.placeType) ?? sentZone,
    };
  }

  /** P2-9: مكان التسعير لازم يطابق العنوان الفعلي — منطقة العنوان
   *  (area) لو معروفة بمنطقة توصيل مختلفة عن منطقة المكان المختار،
   *  أو الـarea نفسه مكان مسعّر بصف مختلف عن المختار، فالعنوان
   *  الفعلي في قرية والمكان المختار مدينة أرخص = تهرب أجرة. */
  private async assertAddressPlaceMatchesArea(
    area: string | null | undefined,
    place: { placeName: string | null; zoneId: string | null },
  ): Promise<void> {
    const areaText = area?.trim();
    if (!areaText || (!place.placeName && !place.zoneId)) return;
    const areaZone = areaZoneId(areaText);
    if (areaZone && place.zoneId && areaZone !== place.zoneId) {
      throw new BadRequestException(
        'مكان التسعير مش مطابق لمنطقة العنوان — اختر مكان التوصيل الصحيح لعنوانك',
      );
    }
    if (place.placeName && normalizeArea(areaText) !== place.placeName) {
      const areaRow = await this.deliveryFees.findOne({
        where: { placeName: normalizeArea(areaText), isActive: true },
      });
      if (areaRow && areaRow.placeName !== place.placeName) {
        throw new BadRequestException(
          'مكان التسعير مش مطابق لمنطقة العنوان — اختر مكان التوصيل الصحيح لعنوانك',
        );
      }
    }
  }

  // ---- addresses ----
  async listAddresses(userId: string) {
    return this.addresses.find({
      where: { userId },
      order: { isDefault: 'DESC', createdAt: 'DESC' },
    });
  }
  async createAddress(userId: string, dto: AddressDto) {
    const count = await this.addresses.count({ where: { userId } });
    // R35 (D-56/D10): the FIRST address is always the default — an
    // explicit isDefault:false on it used to leave the customer with
    // no default at all. A later address is default only when asked.
    const isDefault = count === 0 ? true : !!dto.isDefault;
    if (isDefault) {
      await this.addresses.update(
        { userId, isDefault: true },
        { isDefault: false },
      );
    }
    // R35 (D-56/D8): city/governorate default from the owner's city
    // settings when the client sends none (see configuredCityName).
    const city = dto.city?.trim()
      ? dto.city.trim()
      : await this.configuredCityName();
    const governorate = dto.governorate?.trim()
      ? dto.governorate.trim()
      : await this.configuredGovernorate();
    // Fix round 2 (D6): the chosen zone/place is resolved against the
    // live fee table and stored — it is what the checkout prices from.
    const place = await this.resolveAddressPlace(dto.placeName, dto.zoneId);
    await this.assertAddressPlaceMatchesArea(dto.area, place);
    return this.addresses.save(
      this.addresses.create({
        ...dto,
        userId,
        city,
        governorate,
        isDefault,
        zoneId: place.zoneId,
        placeName: place.placeName,
      }),
    );
  }
  /** R35 (D-56/D9+D10) — only the whitelisted address fields are ever
   *  assigned (userId/id/timestamps can no longer be smuggled in even
   *  if a caller bypasses the controller pipe), and unsetting the SOLE
   *  default is refused — set another address default first. */
  async updateAddress(userId: string, id: string, dto: UpdateAddressDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('العنوان غير موجود');
    const a = await this.addresses.findOne({ where: { id, userId } });
    if (!a) throw new NotFoundException('العنوان غير موجود');
    const patch: UpdateAddressDto = {};
    (
      [
        'label',
        'governorate',
        'city',
        'area',
        'street',
        'building',
        'floor',
        'apartment',
        'phone',
        'isDefault',
        'zoneId',
        'placeName',
      ] as const
    ).forEach((k) => {
      if ((dto as Record<string, unknown>)[k] !== undefined)
        (patch as Record<string, unknown>)[k] = (
          dto as Record<string, unknown>
        )[k];
    });
    /* Fix round 2 (D6): when the zone/place is touched, resolve it
       against the live fee table (same rule as create) and write the
       resolved pair straight onto the entity — a sent placeName that
       no longer exists is dropped to NULL, never stored dead.
       Untouched rows keep exactly what they had (an unrelated phone
       edit must not re-resolve — and drop — a stored place). */
    if (patch.zoneId !== undefined || patch.placeName !== undefined) {
      const place = await this.resolveAddressPlace(
        patch.placeName !== undefined
          ? patch.placeName
          : (a.placeName ?? undefined),
        patch.zoneId !== undefined ? patch.zoneId : (a.zoneId ?? undefined),
      );
      a.zoneId = place.zoneId;
      a.placeName = place.placeName;
      delete (patch as Record<string, unknown>).zoneId;
      delete (patch as Record<string, unknown>).placeName;
    }
    if (patch.isDefault === false && a.isDefault) {
      const defaults = await this.addresses.count({
        where: { userId, isDefault: true },
      });
      if (defaults <= 1)
        throw new BadRequestException(
          'ماينفعش تلغي العنوان الافتراضي الوحيد — حدّد عنوان تاني افتراضي الأول',
        );
    }
    if (patch.isDefault) {
      await this.addresses.update(
        { userId, isDefault: true },
        { isDefault: false },
      );
    }
    const placeTouched =
      dto.area !== undefined ||
      dto.zoneId !== undefined ||
      dto.placeName !== undefined;
    Object.assign(a, patch);
    // التحقق لما المنطقة/المكان يتلمسوا بس — تعديل هاتف على عنوان
    // قديم ما يتحبسش بخلاف تسعير قديم ما عملوش التعديل ده.
    if (placeTouched) {
      await this.assertAddressPlaceMatchesArea(a.area, {
        placeName: a.placeName ?? null,
        zoneId: a.zoneId ?? null,
      });
    }
    return this.addresses.save(a);
  }
  async deleteAddress(user: AuthedUser, id: string) {
    // Fix round 10 — the owner (platform owner, DB role admin) may
    // delete ANY address; the address owner may delete his own. The
    // old code only matched the caller's own id, so the owner got a
    // 404 deleting a customer's address and the shops address-delete
    // button was dead for him. Strangers still get a 404 (no leak).
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('العنوان غير موجود');
    const a = await this.addresses.findOne({ where: { id } });
    if (!a) throw new NotFoundException('العنوان غير موجود');
    if (a.userId !== user.id) {
      const dbUser = await this.users.findOne({ where: { id: user.id } });
      if (!dbUser || dbUser.role !== 'admin')
        throw new NotFoundException('العنوان غير موجود');
    }
    await this.addresses.remove(a);
    // R35 (D-56/D10): deleting the default promotes the OLDEST
    // remaining address of the same owner, so exactly one default
    // always survives (promotion is by the address owner's id, not
    // the caller's — the owner may delete someone else's address).
    if (a.isDefault) {
      const next = await this.addresses.find({
        where: { userId: a.userId },
        order: { createdAt: 'ASC' },
        take: 1,
      });
      if (next.length && !next[0].isDefault) {
        next[0].isDefault = true;
        await this.addresses.save(next[0]);
      }
    }
    return { deleted: true };
  }

  // ---- couriers ----
  /** Strip a leading «شركة» from a company name before labelling (fix
   *  round 4: typing a name that already starts with «شركة» used to
   *  render «شركة شركة …»). The STORED value is untouched — only the
   *  derived label normalises. */
  private companyLabelName(company: string | null | undefined): string | null {
    const c = company?.trim() ? company.trim() : null;
    if (!c) return null;
    return c.replace(/^شركة\s+/, '').trim() || null;
  }
  /** F16 — one view shape for every courier response: the stored
   *  `company` (null = freelance) plus the derived `affiliationLabel`
   *  («شركة X» or «حر»). Fix round 14: also the Arabic vehicle label
   *  and a guaranteed-array coverage list (the courier writes the
   *  villages/hamlets/cities he covers himself). */
  private courierView(c: Courier) {
    const company = c.company?.trim() ? c.company.trim() : null;
    const labelName = this.companyLabelName(company);
    return {
      ...c,
      /* R56 (NEW-2): pg returns decimal lat/lng as strings — normalise
         to numbers (or null) so GET /couriers/me carries the last known
         position in the same shape as GET /couriers/me/location. */
      lat: c.lat != null ? Number(c.lat) : null,
      lng: c.lng != null ? Number(c.lng) : null,
      company,
      // الاسم تحت الاسمين اللذين تقرأهما الواجهة (companyName ثم company).
      companyName: company,
      affiliationLabel: labelName ? `شركة ${labelName}` : 'حر',
      coverageAreas: c.coverageAreas ?? [],
      vehicleTypeLabelAr: c.vehicleType
        ? (COURIER_VEHICLE_LABELS_AR[c.vehicleType] ?? c.vehicleType)
        : null,
    };
  }
  /** تفويض كامل (أحمد 2026-12-10): المالك، أو موظف منصة ممنوح
   *  الصلاحية المسماة صراحةً — قيد F32 (admin بس) اتشال من كل
   *  مسار له كود منح. بلا كود = مالك بس. */
  private async assertOwner(user: AuthedUser, ...granted: string[]) {
    await assertOwnerOrGranted(this.ds, user, granted);
  }
  /** Phase2 track C (multi-instance money race): the vendor-money
   *  doors (markCashPaid / recordSubscriptionPayment /
   *  markCommissionCashPaid / confirmSubscriptionReceipt) were
   *  serialised only by the in-process runReceiptSerialized mutex.
   *  Their guards are check-then-write (paid-month set, owed cap,
   *  idempotency audit, already-settled coverage) with no DB
   *  unique/CAS backstop on subscription_payments, so two
   *  instances racing the same vendor could both pass and both
   *  write ledger rows (double month bought / commission recorded
   *  twice / cap exceeded). Same pattern as
   *  recordDeliveryCompanyPayment: hold a pg advisory xact lock
   *  for the whole door — inner writes run on their own
   *  connections and commit before the lock releases, so the next
   *  racer re-reads settled state. Keys mirror the in-process
   *  mutex keys (`sub-pay:<vendorId>` / `commission-pay:<vendorId>`)
   *  so every door for the same money serialises against the
   *  others, in any process. Unit fakes without ds.transaction
   *  run unlocked, exactly like the company-payment door. */
  private async withVendorMoneyLock<T>(
    key: string | null,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!key) return fn();
    // Money-adversarial-4 P1-1: join the ambient money
    // transaction when there is one (card webhook) — the lock
    // then holds to the OUTER commit and the joined writes are
    // atomic with the marker/session save. Standalone, this
    // opens the one transaction for the door as before, and
    // moneyTx inside joins it.
    return withAdvisoryMoneyLock(this.ds, [key], () => fn());
  }
  /** Prio-money (2026-12-15) — atomic money tails. The vendor-money
   *  doors wrote ledger + subscription/vendor rows + audit (the
   *  idempotency record) as separate commits: a crash between them
   *  left e.g. a ledger row with no audit (same-key retry could
   *  record twice) or an extended subscription with no ledger row
   *  (finalizeSubscriptionPayment saved the row BEFORE the ledger).
   *  moneyTx runs the critical writes in ONE transaction; callers
   *  notify only after it commits. Unit fakes without ds.transaction
   *  get em=null and the injected repositories — identical legacy
   *  behaviour, exactly like withVendorMoneyLock above. */
  private async moneyTx<T>(
    fn: (em: EntityManager | null) => Promise<T>,
  ): Promise<T> {
    // Joins the ambient money transaction (adv4 P1-1) instead of
    // opening a sibling one whose commit could strand the
    // caller's marker/session save.
    return joinMoneyTx(this.ds, fn);
  }
  /** Repository bound to the money transaction when present. */
  private moneyRepo<E extends ObjectLiteral>(
    em: EntityManager | null,
    entity: EntityTarget<E>,
    fallback: Repository<E>,
  ): Repository<E> {
    return em ? em.getRepository(entity) : fallback;
  }
  /** R4-D440 — نفس assertOwner لكن على اتصال معاملة قائمة. */
  private async assertOwnerTx(
    tx: TermsTx | undefined,
    user: AuthedUser,
    ...granted: string[]
  ) {
    await assertOwnerOrGranted(tx ? tx.mgr : this.ds, user, granted);
  }
  /** R4-D440 — قراءة/كتابة جانبية «جهد إضافي» داخل معاملة الموافقة:
   *  على اتصالات منفصلة كان فشلها يُبتلع ويكمل الانتقال؛ داخل
   *  المعاملة أي خطأ SQL يُجهضها كلها (25P02 لاحقًا). SAVEPOINT
   *  يعيد دلالة «الفشل يُبتلع» من غير اتصال ثانٍ. آثار afterCommit
   *  تُدمج عند النجاح فقط حتى لا يُدفع push لجرس تراجع. */
  private async termsSavepoint<T>(
    tx: TermsTx,
    fn: (tx: TermsTx) => Promise<T>,
  ): Promise<T> {
    const buffered: Array<() => Promise<void>> = [];
    const out = await tx.mgr.transaction((mgr) =>
      fn({ mgr, afterCommit: buffered }),
    );
    tx.afterCommit.push(...buffered);
    return out;
  }
  /** Resolve a courier affiliation input to the stored pair
   *  (companyId, company name) — courier-affiliation billing,
   *  2026-12-08. A `companyId` wins over a free-text `company` when
   *  both are sent; an unknown or inactive company id is a 400 (the
   *  courier must pick from the registered list, never invent one).
   *  A legacy free-text name links to the registered company with
   *  that name when one exists (case-insensitive); otherwise it stays
   *  a free-text affiliation with no id — visible, but not billable
   *  until the owner registers the company. Empty/absent = freelance. */
  private async resolveCompanyAffiliation(input: {
    companyId?: string | null;
    company?: string | null;
  }): Promise<{
    companyId: string | null;
    company: string | null;
    vendorId: string | null;
    ownerUserId: string | null;
  }> {
    const id =
      typeof input.companyId === 'string' ? input.companyId.trim() : null;
    if (id) {
      if (!UUID_RE.test(id))
        throw new BadRequestException('شركة التوصيل غير معروفة');
      const row = await this.companies.findOne({ where: { id } });
      if (!row) throw new BadRequestException('شركة التوصيل غير معروفة');
      if (!row.isActive)
        throw new BadRequestException('شركة التوصيل دي غير نشطة دلوقتي');
      return {
        companyId: row.id,
        company: row.name,
        vendorId: row.vendorId ?? null,
        ownerUserId: row.ownerUserId ?? null,
      };
    }
    const name =
      typeof input.company === 'string' ? input.company.trim() : null;
    if (!name)
      return {
        companyId: null,
        company: null,
        vendorId: null,
        ownerUserId: null,
      };
    const all = await this.companies.find();
    const hit = all.find(
      (c) => c.name.trim().toLowerCase() === name.toLowerCase(),
    );
    // P2-6: الربط بالاسم لشركة غير نشطة كان يمرّ بينما بالـid
    // مرفوض — نفس الحكم في الطريقين.
    if (hit && !hit.isActive)
      throw new BadRequestException('شركة التوصيل دي غير نشطة دلوقتي');
    if (hit)
      return {
        companyId: hit.id,
        company: hit.name,
        vendorId: hit.vendorId ?? null,
        ownerUserId: hit.ownerUserId ?? null,
      };
    return {
      companyId: null,
      company: name,
      vendorId: null,
      ownerUserId: null,
    };
  }
  /** تجميد النشاط: شركة توصيل مجمّدة ما تستقبلش مناديب جدد
   *  بانتماء ذاتي (تسجيل/تعديل ملف) — زي ما ما بتستقبلش طلبات. */
  private async assertCompanyNotFrozen(companyId: string | null | undefined) {
    if (!companyId) return;
    const company = await this.companies.findOne({ where: { id: companyId } });
    if (!company?.vendorId) return;
    const vendor = await this.vendors.findOne({
      where: { id: company.vendorId },
    });
    if (vendor?.activityFrozen)
      throw new BadRequestException(ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR);
  }
  /** P2-6: شركة مربوطة بنشاط نقل (لها حساب وصاحب) لا ينضم لها
   *  مندوب بنفسه — الشركة تضيفه بدعوتها (موافقتها) أو المالك
   *  يضبطه. شركات المالك المسجلة بلا نشاط تفضل قابلة للاختيار من
   *  القائمة (تسجيلها في القائمة هو موافقة المالك على الاختيار).
   *  إعادة إرسال نفس الانتماء القائم بلا تغيير مسموحة. */
  private assertSelfAffiliationAllowed(
    aff: { companyId: string | null; vendorId: string | null },
    currentCompanyId: string | null | undefined,
  ): void {
    if (
      aff.companyId &&
      aff.vendorId &&
      aff.companyId !== (currentCompanyId ?? null)
    ) {
      throw new BadRequestException(
        'الشركة دي لها حساب نشاط — الانضمام لها بدعوة منها هي، ما تقدرش تربط نفسك بها. سجّل حر والشركة تضيفك، أو تواصل معها',
      );
    }
  }
  /** Shared create/re-open for a courier join request (fix round 4, G7).
   *  A REJECTED courier may register again — the old row is re-opened as
   *  `pending_approval` with the new details instead of a 400 (the old
   *  code rejected every re-registration, so a refused courier could
   *  never come back). A pending/approved/suspended row still 400s. */
  private async upsertCourierRequest(
    userId: string,
    dto: {
      vehicleType?: string;
      licenseNo?: string;
      coverageAreas?: string[];
      company?: string;
      companyId?: string | null;
      note?: string | null;
    },
  ) {
    // Fix round 14: tuk-tuk is a vehicle now (and 'توكتوك' is its alias);
    // an unknown vehicle is a 400, never stored silently.
    const vehicleType =
      normalizeVehicleType(dto.vehicleType) ?? dto.vehicleType;
    const coverageAreas =
      cleanCoverageAreas(dto.coverageAreas) ?? dto.coverageAreas;
    const aff = await this.resolveCompanyAffiliation(dto);
    await this.assertCompanyNotFrozen(aff.companyId);
    {
      const prior = await this.couriers.findOne({ where: { userId } });
      this.assertSelfAffiliationAllowed(aff, prior?.companyId ?? null);
    }
    // ultimate-db: «ملف مندوب واحد لكل مستخدم» كان فحصًا ثم إنشاءً بلا
    // قفل ولا فهرس فريد — 40 طلب تسجيل متزامن أنشأوا صفّين لنفس
    // userId (مُثبت محليًا). الآن الفحص والحفظ داخل معاملة واحدة تحت
    // قفل استشاري بمفتاح المستخدم (نفس نمط التسويات R3-D120، ونفس
    // المفتاح في قبول دعوة الفريق حتى لا يتسابق المساران). الفهرس
    // الفريد نفسه في هجرة ultimate-db-courier-unique.sql المشروطة —
    // لا في الكيان، حتى لا يفشل synchronize عند الإقلاع فوق أي
    // تكرارات قديمة؛ و23505 إن وُجد الفهرس يُترجم لنفس الـ400.
    let saved: Courier;
    try {
      saved = await this.ds.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `courier:${userId}`,
        ]);
        const repo = tx.getRepository(Courier);
        const existing = await repo.findOne({ where: { userId } });
        if (existing && existing.status !== 'rejected') {
          throw new BadRequestException('ملف المندوب موجود أصلًا');
        }
        if (existing) {
          existing.vehicleType = vehicleType ?? existing.vehicleType;
          existing.licenseNo = dto.licenseNo ?? existing.licenseNo;
          existing.coverageAreas = coverageAreas ?? existing.coverageAreas;
          // F32 (courier-deep) + affiliation billing: a re-registration
          // re-opens with the NEW details — but only the fields the new
          // form actually carries. The affiliation is touched only when
          // the caller sends company/companyId; a join form with no
          // company field must NOT wipe it (old bug: unconditional
          // overwrite with null).
          if (dto.company !== undefined || dto.companyId !== undefined) {
            // فكرة 2: انتماء قرّرته الشركة ما يتفكّش ولا يتبدّل من
            // تسجيل المندوب نفسه — الشركة بس اللي تشيله.
            if (
              existing.affiliationSource === 'company' &&
              (aff.companyId !== existing.companyId ||
                aff.company !== existing.company)
            ) {
              throw new BadRequestException(
                'انتماؤك لشركة التوصيل بيد الشركة نفسها — اطلب منها إزالتك أولًا لو عايز تشتغل حر',
              );
            }
            existing.company = aff.company;
            existing.companyId = aff.companyId;
            existing.affiliationSource =
              aff.companyId || aff.company ? 'self' : null;
          }
          existing.note = dto.note ?? existing.note ?? null;
          existing.status = 'pending_approval';
          existing.gpsAcknowledged = true;
          existing.gpsAckAt = new Date();
          return repo.save(existing);
        }
        return repo.save(
          repo.create({
            userId,
            vehicleType,
            licenseNo: dto.licenseNo,
            coverageAreas: coverageAreas ?? [],
            status: 'pending_approval',
            company: aff.company,
            companyId: aff.companyId,
            affiliationSource: aff.companyId || aff.company ? 'self' : null,
            note: dto.note ?? null,
            gpsAcknowledged: true,
            gpsAckAt: new Date(),
          }),
        );
      });
    } catch (e) {
      if ((e as { code?: string })?.code === '23505') {
        throw new BadRequestException('ملف المندوب موجود أصلًا');
      }
      throw e;
    }
    // Owner must act: a courier request lands in his bell with an action.
    // Fix round 16 (R-33): the notification carried only {courierId,
    // actionKind} — no name anywhere — so the bell showed the generic
    // label «مسؤول توصيل» AS the person. B-03 style: the applicant's
    // real name + userId in the body AND in `data`.
    const _r16applicant = await this.users.findOne({ where: { id: userId } });
    const _r16applicantName = _r16applicant?.fullName ?? null;
    // F32 (notifs-matrix): same notice via notifyAdmins — adds the
    // best-effort push (the direct save never woke a device).
    await this.notifyAdmins(
      'courier',
      'طلب انضمام مسؤول توصيل جديد',
      `طلب انضمام مسؤول توصيل جديد من «${_r16applicantName ?? 'مستخدم'}» — راجع طلبه وفعّل حسابه`,
      {
        courierId: saved.id,
        actionKind: 'courier_approval',
        customerId: userId,
        customerName: _r16applicantName,
        userId,
      },
    );
    return this.courierView(saved);
  }
  async registerCourier(userId: string, dto: CourierRegisterDto) {
    if (!dto.gpsAcknowledged) {
      throw new BadRequestException(
        'إقرار الموقع إجباري — المندوب لازم يخلّي الموقع شغال طول الوقت',
      );
    }
    return this.upsertCourierRequest(userId, dto);
  }
  /** G7 — the join page's «عايز توصّل طلبات؟» form posts HERE (the old
   *  form was local-only: it wrote to localStorage and the owner never
   *  saw it — the courier request never reached the delivery section or
   *  the join-requests list). Same server record as a full registration
   *  (`pending_approval` + owner bell notification), so it appears in
   *  GET /couriers, GET /join-requests and the owner's delivery section,
   *  and the owner approves it with PATCH /couriers/:id/approve. */
  async joinRequestCourier(userId: string, dto: CourierJoinRequestDto) {
    if (!dto.gpsAcknowledged) {
      throw new BadRequestException(
        'إقرار الموقع إجباري — المندوب لازم يخلّي الموقع شغال طول الوقت',
      );
    }
    return this.upsertCourierRequest(userId, {
      vehicleType: dto.vehicleType,
      licenseNo: dto.licenseNo,
      coverageAreas: dto.coverageAreas,
      company: dto.company,
      companyId: dto.companyId,
      note: dto.detail?.trim() ? dto.detail.trim() : null,
    });
  }
  /** Owner sets/changes a courier's company (F16, PATCH /couriers/:id).
   *  Empty/null clears it → freelance («حر»). Owner-only (DB role check).
   *  Fix round 14: the owner may also correct the vehicle (tuk-tuk
   *  included) and the coverage-area list. */
  async updateCourier(id: string, admin: AuthedUser, dto: CourierUpdateDto) {
    await this.assertOwner(admin, 'couriers.manage');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المندوب غير موجود');
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('المندوب غير موجود');
    // Affiliation (courier-deep + affiliation billing): only touched
    // when the caller sends companyId/company — a PATCH without them
    // leaves the affiliation alone (a vehicle/coverage-only correction
    // must NOT wipe it). companyId wins over the free text. Explicit
    // '' / null still clears it → freelance («حر»).
    if (dto.companyId !== undefined || dto.company !== undefined) {
      const aff = await this.resolveCompanyAffiliation(dto);
      c.company = aff.company;
      c.companyId = aff.companyId;
      c.affiliationSource = aff.companyId || aff.company ? 'owner' : null;
    }
    const vehicleType = normalizeVehicleType(dto.vehicleType);
    if (vehicleType !== undefined) c.vehicleType = vehicleType;
    const coverageAreas = cleanCoverageAreas(dto.coverageAreas);
    if (coverageAreas !== undefined) c.coverageAreas = coverageAreas;
    const saved = await this.couriers.save(c);
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'courier.company_set',
        resourceType: 'courier',
        resourceId: id,
        details: {
          company: saved.company ?? null,
          companyId: saved.companyId ?? null,
        },
      }),
    );
    return this.courierView(saved);
  }
  /** Fix round 14 (note 10): the courier updates his OWN profile —
   *  vehicle, coverage areas (the villages/hamlets/cities he writes
   *  himself), company. Only his own record; a stranger's record is
   *  never touched (userId comes from the JWT, not the body). */
  async updateMyCourier(userId: string, dto: CourierSelfUpdateDto) {
    const c = await this.couriers.findOne({ where: { userId } });
    if (!c) throw new NotFoundException('ملف المندوب غير موجود');
    if (dto.gpsAcknowledged === true && !c.gpsAcknowledged) {
      c.gpsAcknowledged = true;
      c.gpsAckAt = new Date();
    }
    const vehicleType = normalizeVehicleType(dto.vehicleType);
    if (vehicleType !== undefined) c.vehicleType = vehicleType;
    const coverageAreas = cleanCoverageAreas(dto.coverageAreas);
    if (coverageAreas !== undefined) c.coverageAreas = coverageAreas;
    if (dto.companyId !== undefined || dto.company !== undefined) {
      const aff = await this.resolveCompanyAffiliation(dto);
      // الانضمام الذاتي لشركة مجمّدة ممنوع؛ إعادة إرسال نفس الشركة
      // الحالية بلا تغيير انتماء تفضل شغالة.
      if (aff.companyId !== c.companyId)
        await this.assertCompanyNotFrozen(aff.companyId);
      this.assertSelfAffiliationAllowed(aff, c.companyId);
      // فكرة 2: مندوب ضافته الشركة كموظف تابع لها ما يغيّرش انتماءه
      // بنفسه (لا يفكّه ولا ينقل لشركة تانية) — الشركة تضيف وتشيل.
      // إعادة إرسال نفس الشركة كما هي مسموحة (حفظ ملف بلا تغيير).
      if (
        c.affiliationSource === 'company' &&
        (aff.companyId !== c.companyId || aff.company !== c.company)
      ) {
        throw new BadRequestException(
          'انتماؤك لشركة التوصيل بيد الشركة نفسها — اطلب منها إزالتك أولًا لو عايز تشتغل حر',
        );
      }
      c.company = aff.company;
      c.companyId = aff.companyId;
      if (c.affiliationSource !== 'company') {
        c.affiliationSource = aff.companyId || aff.company ? 'self' : null;
      }
    }
    const saved = await this.couriers.save(c);
    await this.audit.save(
      this.audit.create({
        actorId: userId,
        action: 'courier.profile_updated',
        resourceType: 'courier',
        resourceId: saved.id,
        details: {
          vehicleType: saved.vehicleType ?? null,
          coverageAreas: saved.coverageAreas ?? [],
          company: saved.company ?? null,
          companyId: saved.companyId ?? null,
        },
      }),
    );
    return this.courierView(saved);
  }
  // ---------- شركات التوصيل: التسجيل + المحاسبة (2026-12-08) ----------
  // الشركة كيان يسجله المالك فقط؛ المندوب يختار منها في التسجيل
  // (أو «حر»). محاسبتها زي التاجر بالظبط: اشتراك شهري و/أو عمولة %
  // من أجرة طلبات مناديبها المنفذة فعلًا، بتاريخ سريان يمنع الرجعية.
  private companyView(c: DeliveryCompany) {
    return {
      ...c,
      vendorId: c.vendorId ?? null,
      ownerUserId: c.ownerUserId ?? null,
      subscriptionAmountMonthly: Number(c.subscriptionAmountMonthly),
      commissionPercent: Number(c.commissionPercent),
    };
  }
  /** القائمة العامة للتسجيل: الاسم والمعرّف فقط، للشركات النشطة —
   *  بلا أي بيانات محاسبة (الأسعار والنسب للمالك وحده). */
  async listDeliveryCompanies() {
    const rows = await this.companies.find({
      where: { isActive: true },
      order: { name: 'ASC' },
    });
    return rows.map((c) => ({
      id: c.id,
      name: c.name,
      nameEn: c.nameEn ?? null,
    }));
  }
  /** قائمة المالك: كل شركة + عدد مناديبها + مستحقاتها الحالية. */
  async listDeliveryCompaniesAdmin(admin: AuthedUser) {
    // Readable by the owner, a couriers.manage delegate, OR a
    // subscriptions.manage holder (company billing is subscription
    // money). A vendor-scoped holder is confined to his own
    // activity's company — the billing read inside the loop already
    // enforces that per row, and the filter keeps other companies'
    // terms out of his list entirely.
    await this.assertOwner(admin, 'couriers.manage', 'subscriptions.manage');
    const effCompanies = await effectivePermissions(this.ds, admin);
    const allRows = await this.companies.find({ order: { createdAt: 'DESC' } });
    const rows = effCompanies.scopeVendorId
      ? allRows.filter((c) => c.vendorId === effCompanies.scopeVendorId)
      : allRows;
    const out: Array<
      ReturnType<PeopleService['companyView']> & {
        courierCount: number;
        billable: boolean;
        totalDue: number;
        totalPaid: number;
      }
    > = [];
    for (const c of rows) {
      const billing = await this.getDeliveryCompanyBilling(
        c.id,
        admin,
        null,
        null,
      );
      const courierCount = await this.couriers.count({
        where: { companyId: c.id },
      });
      out.push({
        ...this.companyView(c),
        courierCount,
        billable: billing.billable,
        totalDue: billing.totals.balance,
        totalPaid: billing.totals.paid,
      });
    }
    return out;
  }
  /** المالك يسجّل شركة توصيل جديدة (الاسم فريد؛ النموذج إجباري).
   *  يُفتح صف شروط أول (validFrom = الآن). مناديب قدامى يحملون
   *  الاسم نفسه كنص حر يُربطون تلقائيًا بالشركة الجديدة. */
  async createDeliveryCompany(
    admin: AuthedUser,
    dto: DeliveryCompanyCreateDto,
  ) {
    await this.assertOwner(admin, 'couriers.manage');
    const name = (dto.name ?? '').trim();
    if (!name) throw new BadRequestException('اسم الشركة إجباري');
    if (!isRevenueModel(dto.revenueModel))
      throw new BadRequestException(
        'نموذج الإيراد لازم يكون واحد من: اشتراك بس، أو عمولة بس، أو الاتنين',
      );
    const amount = Number(dto.subscriptionAmountMonthly ?? 0);
    const rate = Number(dto.commissionPercent ?? 0);
    if (!Number.isFinite(amount) || amount < 0)
      throw new BadRequestException(
        'مبلغ الاشتراك الشهري لازم يكون صفر أو أكتر',
      );
    assertMoneyCap(amount, 'الاشتراك الشهري'); // R4-D462
    if (!Number.isFinite(rate) || rate < 0 || rate > 100)
      throw new BadRequestException('نسبة العمولة لازم تكون من 0 لـ100');
    const all = await this.companies.find();
    if (all.some((c) => c.name.trim().toLowerCase() === name.toLowerCase())) {
      throw new ConflictException('في شركة توصيل بالاسم ده أصلًا');
    }
    const saved = await this.companies.save(
      this.companies.create({
        name,
        phone: dto.phone?.trim() || null,
        email: dto.email?.trim() || null,
        address: dto.address?.trim() || null,
        revenueModel: dto.revenueModel,
        subscriptionAmountMonthly: amount,
        commissionPercent: rate,
        isActive: true,
      }),
    );
    await this.companyRateHistory.save(
      this.companyRateHistory.create({
        companyId: saved.id,
        revenueModel: dto.revenueModel,
        subscriptionAmountMonthly: amount,
        commissionPercent: rate,
        validFrom: new Date(),
        validTo: null,
      }),
    );
    // ربط المناديب القدامى: من يحمل الاسم نفسه كنص حر يُربط بالشركة.
    const couriers = await this.couriers.find();
    const mine = couriers.filter(
      (c) =>
        !c.companyId &&
        (c.company ?? '').trim().toLowerCase() === name.toLowerCase(),
    );
    for (const c of mine) {
      c.companyId = saved.id;
      c.company = name;
      await this.couriers.save(c);
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: await this.auditActorName(admin.id),
        action: 'delivery_company.created',
        resourceType: 'delivery_company',
        resourceId: saved.id,
        resourceName: name,
        details: {
          revenueModel: dto.revenueModel,
          subscriptionAmountMonthly: amount,
          commissionPercent: rate,
          linkedCouriers: mine.length,
        },
      }),
    );
    return { ...this.companyView(saved), linkedCouriers: mine.length };
  }
  /** المالك يعدّل شركة: بيانات التواصل في أي وقت؛ تغيير الشروط
   *  (نموذج/مبالغ) يغلق صف الشروط المفتوح ويفتح صفًا جديدًا —
   *  الشهور والطلبات القديمة تحتفظ بسعرها (لا رجعية). تغيير الاسم
   *  يزامن نص الانتماء عند مناديب الشركة. */
  async updateDeliveryCompany(
    id: string,
    admin: AuthedUser,
    dto: DeliveryCompanyUpdateDto,
  ) {
    await this.assertOwner(admin, 'couriers.manage');
    if (!UUID_RE.test(id))
      throw new NotFoundException('شركة التوصيل غير موجودة');
    const c = await this.companies.findOne({ where: { id } });
    if (!c) throw new NotFoundException('شركة التوصيل غير موجودة');
    if (
      c.ownerUserId &&
      (await isManagerOf(this.ds, admin.id, c.ownerUserId))
    ) {
      throw new ForbiddenException('ممنوع تعدّل شركة مديرك — حماية التسلسل');
    }
    if (dto.name !== undefined) {
      const name = (dto.name ?? '').trim();
      if (!name) throw new BadRequestException('اسم الشركة إجباري');
      const all = await this.companies.find();
      if (
        all.some(
          (x) =>
            x.id !== id && x.name.trim().toLowerCase() === name.toLowerCase(),
        )
      ) {
        throw new ConflictException('في شركة توصيل بالاسم ده أصلًا');
      }
      if (name !== c.name) {
        const mine = await this.couriers.find({ where: { companyId: id } });
        for (const cur of mine) {
          cur.company = name;
          await this.couriers.save(cur);
        }
        c.name = name;
      }
    }
    if (dto.phone !== undefined)
      c.phone = dto.phone?.trim() ? dto.phone.trim() : null;
    if (dto.email !== undefined)
      c.email = dto.email?.trim() ? dto.email.trim() : null;
    if (dto.address !== undefined)
      c.address = dto.address?.trim() ? dto.address.trim() : null;
    if (dto.isActive !== undefined) c.isActive = !!dto.isActive;
    const newModel = dto.revenueModel ?? c.revenueModel;
    const newAmount =
      dto.subscriptionAmountMonthly !== undefined
        ? Number(dto.subscriptionAmountMonthly)
        : Number(c.subscriptionAmountMonthly);
    const newRate =
      dto.commissionPercent !== undefined
        ? Number(dto.commissionPercent)
        : Number(c.commissionPercent);
    if (!isRevenueModel(newModel))
      throw new BadRequestException(
        'نموذج الإيراد لازم يكون واحد من: اشتراك بس، أو عمولة بس، أو الاتنين',
      );
    if (!Number.isFinite(newAmount) || newAmount < 0)
      throw new BadRequestException(
        'مبلغ الاشتراك الشهري لازم يكون صفر أو أكتر',
      );
    assertMoneyCap(newAmount, 'الاشتراك الشهري'); // R4-D462
    if (!Number.isFinite(newRate) || newRate < 0 || newRate > 100)
      throw new BadRequestException('نسبة العمولة لازم تكون من 0 لـ100');
    // R1-D302 — عقد فوترة الشركة المرتبطة بنشاط نقل معتمد: مساران
    // منفصلان بلا ازدواج. (1) شروط النشاط كما اتفق عند الاعتماد:
    // اشتراك النشاط (وعمولته إن وجدت تستحق على معاملات مستحقة
    // بس — النقل ليس منها، R1-D301). (2) عمولة أجرة التوصيل:
    // شروط الشركة هنا (نموذج فيه عمولة + نسبة %) تستحق على أجرة
    // كل توصيلة منفذة لمناديبها وتُسوّى بدفعات الشركة. الاشتراك
    // الشهري للشركة المرتبطة ممنوع (>0 مرفوض) حتى لا يُدفع اشتراك
    // مرتين على نفس الشغل — اشتراكها هو اشتراك النشاط.
    if (c.vendorId && newAmount > 0) {
      throw new BadRequestException(
        'الشركة دي مربوطة بنشاط نقل — اشتراكها هو اشتراك النشاط نفسه، فاشتراك الشركة لازم يبقى صفر؛ هنا تتظبط عمولة أجرة التوصيل بس',
      );
    }
    const termsChanged =
      newModel !== c.revenueModel ||
      newAmount !== Number(c.subscriptionAmountMonthly) ||
      newRate !== Number(c.commissionPercent);
    if (termsChanged) {
      const now = new Date();
      const history = await this.companyRateHistory.find({
        where: { companyId: id },
        order: { validFrom: 'DESC' },
      });
      const open = history.find((h) => !h.validTo);
      if (open) {
        open.validTo = now;
        await this.companyRateHistory.save(open);
      }
      await this.companyRateHistory.save(
        this.companyRateHistory.create({
          companyId: id,
          revenueModel: newModel,
          subscriptionAmountMonthly: newAmount,
          commissionPercent: newRate,
          validFrom: now,
          validTo: null,
        }),
      );
      c.revenueModel = newModel;
      c.subscriptionAmountMonthly = newAmount;
      c.commissionPercent = newRate;
    }
    const saved = await this.companies.save(c);
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: await this.auditActorName(admin.id),
        action: 'delivery_company.updated',
        resourceType: 'delivery_company',
        resourceId: saved.id,
        resourceName: saved.name,
        details: {
          revenueModel: saved.revenueModel,
          subscriptionAmountMonthly: Number(saved.subscriptionAmountMonthly),
          commissionPercent: Number(saved.commissionPercent),
          termsChanged,
        },
      }),
    );
    return this.companyView(saved);
  }
  /** المالك يحذف شركة: مناديبها يصبحون «حر» (بلا انتماء وبلا رابط)،
   *  وتُحذف شروطها ودفعاتها معها. حسابات المناديب نفسها لا تُحذف. */
  async deleteDeliveryCompany(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'couriers.manage');
    if (!UUID_RE.test(id))
      throw new NotFoundException('شركة التوصيل غير موجودة');
    const c = await this.companies.findOne({ where: { id } });
    if (!c) throw new NotFoundException('شركة التوصيل غير موجودة');
    if (
      c.ownerUserId &&
      (await isManagerOf(this.ds, admin.id, c.ownerUserId))
    ) {
      throw new ForbiddenException('ممنوع تمسح شركة مديرك — حماية التسلسل');
    }
    // P1-5: حذف شركة عليها مستحق أو سجل مال يمحو مستحقاتها من كل
    // سطح فوترة (الدفعات يتيمة ولقطات التوصيلات بلا كشف). شركة
    // بسجل دفعات أو توصيلات منفذة بلقطتها أو رصيد مستحق ما تتمسحش
    // — تتوقف (isActive=false) وسجلها يفضل. الحذف لشركة بلا مال.
    {
      // فشل قراءة الرصيد يوقف الحذف (fail-closed) — لا ابتلاع.
      const billing = await this.getDeliveryCompanyBilling(
        id,
        admin,
        null,
        null,
      );
      const paymentsCount = await this.companyPayments.count({
        where: { companyId: id },
      });
      const snapshotCount = await this.deliveries.count({
        where: { companyIdSnapshot: id },
      });
      if (
        paymentsCount > 0 ||
        snapshotCount > 0 ||
        billing.totals.balance > 0.009
      ) {
        throw new ConflictException(
          'ماينفعش تمسح شركة توصيل عليها مستحقات أو سجل دفعات/توصيلات — سوّي مستحقاتها ووقّفها بدل الحذف عشان سجل المال يفضل',
        );
      }
    }
    const allCouriers = await this.couriers.find();
    const mine = allCouriers.filter(
      (cur) =>
        cur.companyId === id ||
        (cur.company ?? '').trim().toLowerCase() ===
          c.name.trim().toLowerCase(),
    );
    for (const cur of mine) {
      cur.companyId = null;
      cur.company = null;
      cur.affiliationSource = null;
      await this.couriers.save(cur);
    }
    // فكرة 2: صفوف فريق «موظف توصيل» عند نشاط الشركة تتشال معها —
    // المندوب بقى حر، فما يفضلش ظاهر كموظف عند نشاط ما عادش شركته.
    if (c.vendorId && mine.length) {
      await this.team.delete({
        vendorId: c.vendorId,
        userId: In(mine.map((x) => x.userId)),
        role: 'courier',
      });
    }
    await this.companyRateHistory.delete({ companyId: id });
    // Finance audit #24: payment ledger rows survive company
    // deletion (money history must not vanish with the company).
    await this.companies.remove(c);
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: await this.auditActorName(admin.id),
        action: 'delivery_company.deleted',
        resourceType: 'delivery_company',
        resourceId: id,
        resourceName: c.name,
        details: { company: c.name, count: mine.length },
      }),
    );
    return { deleted: true, company: c.name, count: mine.length };
  }
  /** كشف حساب شركة: اشتراكات الشهور + عمولة الطلبات المنفذة −
   *  الدفعات. `from`/`to` بصيغة YYYY-MM-DD تضيّق النطاق. المالك فقط. */
  async getDeliveryCompanyBilling(
    companyId: string,
    admin: AuthedUser,
    from: string | null,
    to: string | null,
  ) {
    if (!UUID_RE.test(companyId))
      throw new NotFoundException('شركة التوصيل غير موجودة');
    const c = await this.companies.findOne({ where: { id: companyId } });
    if (!c) throw new NotFoundException('شركة التوصيل غير موجودة');
    // R1-D302: كشف الشركة لمالك المنصة ولصاحب الشركة المرتبطة
    // نفسه (قراءة بس — ضبط الشروط وتسجيل الدفعات للمالك وحده).
    if (c.ownerUserId !== admin.id) {
      // موظف مقيّد بنطاق نشاط يقرأ كشف شركة نشاطه وحده — لا كشف
      // أي شركة أخرى بصلاحية subscriptions.manage العامة.
      await assertOwnerOrGrantedForVendor(this.ds, admin, c.vendorId ?? null, [
        'subscriptions.manage',
      ]);
    }
    if (
      (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) ||
      (to && !/^\d{4}-\d{2}-\d{2}$/.test(to))
    ) {
      throw new BadRequestException(
        'تاريخ البدء والنهاية لازم يكونا بصيغة YYYY-MM-DD',
      );
    }
    if (from && to && from > to)
      throw new BadRequestException(
        'تاريخ البدء لازم يكون قبل تاريخ النهاية أو يساويها',
      );
    const history = await this.companyRateHistory.find({
      where: { companyId },
      order: { validFrom: 'ASC' },
    });
    const couriers = await this.couriers.find({ where: { companyId } });
    const courierIds = couriers.map((x) => x.id);
    const userIds = [...new Set(couriers.map((x) => x.userId))];
    const users = userIds.length
      ? await this.users.find({ where: userIds.map((id) => ({ id })) })
      : [];
    const nameByUserId = new Map(users.map((u) => [u.id, u.fullName ?? '']));
    const courierNameById = new Map(
      couriers.map((x) => [x.id, nameByUserId.get(x.userId) ?? '']),
    );
    // Gap-ops D: billing follows the accept-time snapshot, not the
    // courier's CURRENT affiliation — switching companies (or being
    // deleted) used to move past commissions to the new company /
    // erase them. Legacy rows without a snapshot fall back to the
    // current affiliation (their only record).
    const deliveries = (
      await this.deliveries.find({
        where: [
          { companyIdSnapshot: companyId, status: 'delivered' },
          ...(courierIds.length
            ? [
                {
                  courierId: In(courierIds),
                  companyIdSnapshot: IsNull(),
                  status: 'delivered' as const,
                },
              ]
            : []),
        ],
      })
    ).filter((d) => !!d.deliveredAt);
    const orderIds = [...new Set(deliveries.map((d) => d.orderId))];
    const orders = orderIds.length
      ? await this.ds
          .getRepository(Order)
          .find({ where: orderIds.map((id) => ({ id })) })
      : [];
    const orderNoById = new Map(
      orders.map((o) => [o.id, o.orderNumber ?? null]),
    );
    const orderById = new Map(orders.map((o) => [o.id, o]));
    const payments = await this.companyPayments.find({
      where: { companyId },
      order: { paidAt: 'ASC' },
    });
    const billing = computeCompanyBilling({
      companyId: c.id,
      createdAt: c.createdAt,
      revenueModel: c.revenueModel ?? null,
      subscriptionAmountMonthly: Number(c.subscriptionAmountMonthly),
      commissionPercent: Number(c.commissionPercent),
      history: history.map((h) => ({
        revenueModel: h.revenueModel ?? null,
        subscriptionAmountMonthly: Number(h.subscriptionAmountMonthly),
        commissionPercent: Number(h.commissionPercent),
        validFrom: h.validFrom,
        validTo: h.validTo ?? null,
      })),
      deliveries: deliveries.map((d) => ({
        id: d.id,
        orderId: d.orderId,
        orderNumber: orderNoById.get(d.orderId) ?? null,
        courierId: d.courierId ?? '',
        courierName:
          d.courierNameSnapshot ??
          courierNameById.get(d.courierId ?? '') ??
          null,
        // P2-5: أجرة مخزنة صفر (صف قديم) ترجع لأجرة الطلب زي العرض.
        fee: effectiveDeliveryFee(
          d.fee,
          orderById.get(d.orderId)?.cashOnDeliveryFee,
          orderById.get(d.orderId)?.deliveryFee,
        ),
        deliveredAt: d.deliveredAt!,
      })),
      payments: payments.map((p) => ({
        kind: p.kind,
        amount: Number(p.amount),
        paidAt: p.paidAt,
        periodStart: p.periodStart ?? null,
        periodEnd: p.periodEnd ?? null,
      })),
      from,
      to,
    });
    return {
      ...billing,
      vendorId: c.vendorId ?? null,
      linkedToActivity: !!c.vendorId,
    };
  }
  /** المالك يسجّل دفعة استلمها من شركة (نفس طرق الدفع الأربع).
   *  شركة بلا نموذج محاسبة (أو بمبالغ صفر) لا تُحاسَب — 400.
   *  دفع اشتراك يسمّي شهره (periodStart)؛ الشهر المسدد بالكامل
   *  409، والدفعة الجزئية مسموحة وتقبل التكملة لحد مستحق
   *  الشهر بس — وأي دفعة (اشتراك/عمولة) أكبر من المستحق
   *  مرفوضة (إصلاح فلوس 2026-12-11: الجزئي كان بيصفّر الشهر
   *  ومفيش سقف فالزيادة كانت بتختفي من كل الكشوف). */
  async recordDeliveryCompanyPayment(
    companyId: string,
    admin: AuthedUser,
    dto: DeliveryCompanyPaymentDto,
    viaCardGateway = false,
  ) {
    // Finance audit #21 + audit finance-deep (H3): serialised per
    // company — in-process mutex plus a cross-process advisory xact
    // lock, so concurrent records cannot both pass the due cap.
    const saved: CompanyPaymentWithNotify = await runReceiptSerialized(
      [`dcp-pay:${companyId}`],
      () =>
        // Adv4 P1-1: join the ambient money transaction (card
        // settle) so ledger + audit + session save are atomic;
        // standalone, open the one lock transaction as before.
        withAdvisoryMoneyLock(this.ds, [`company-payment:${companyId}`], () =>
          this.recordDeliveryCompanyPaymentLocked(
            companyId,
            admin,
            dto,
            viaCardGateway,
          ),
        ),
    );
    // Notify after commit — never hold the advisory lock across a
    // push send / pool reads (R4-D440 pattern).
    if (saved?._notifyOwnerId && saved._notifyOwnerId !== admin.id) {
      await this.notify(
        saved._notifyOwnerId,
        dto.kind === 'commission' ? 'commission' : 'subscription',
        dto.kind === 'commission'
          ? 'اتسجل دفع عمولة شركتك'
          : 'اتسجل دفع اشتراك شركتك',
        `اتسجل دفع ${saved._notifyAmount} جنيه (${dto.kind === 'commission' ? 'عمولة' : 'اشتراك'}) لشركة «${saved._notifyCompanyName}»`,
        {
          companyId,
          vendorId: saved._notifyVendorId ?? undefined,
          amount: saved._notifyAmount,
          senderName: 'مالك المنصة',
        },
      );
    }
    if (saved && typeof saved === 'object') {
      delete saved._notifyOwnerId;
      delete saved._notifyAmount;
      delete saved._notifyCompanyName;
      delete saved._notifyVendorId;
    }
    return saved;
  }
  private async recordDeliveryCompanyPaymentLocked(
    companyId: string,
    admin: AuthedUser,
    dto: DeliveryCompanyPaymentDto,
    viaCardGateway = false,
  ): Promise<CompanyPaymentWithNotify> {
    if (!viaCardGateway) await this.assertOwner(admin, 'subscriptions.manage');
    if (!UUID_RE.test(companyId))
      throw new NotFoundException('شركة التوصيل غير موجودة');
    const c = await this.companies.findOne({ where: { id: companyId } });
    if (!c) throw new NotFoundException('شركة التوصيل غير موجودة');
    const billing = await this.getDeliveryCompanyBilling(
      companyId,
      admin,
      null,
      null,
    );
    if (!billing.billable) {
      throw new BadRequestException(
        'الشركة ملهاش نموذج فوترة — حدّد شروط الاشتراك/العمولة الأول',
      );
    }
    if (dto.kind !== 'subscription' && dto.kind !== 'commission') {
      throw new BadRequestException('النوع لازم يكون اشتراك أو عمولة');
    }
    // Phase4 money2: piastre-exact like commission cash — round2
    // silently turned 10.005 into a 10.01 ledger row the owner
    // never typed (DTO maxDecimalPlaces is bypassed by direct
    // callers / offline replay).
    const amount = Number(dto.amount);
    if (
      !Number.isFinite(amount) ||
      amount <= 0 ||
      fromPiasters(toPiasters(amount)) !== amount ||
      amount > 99999999.99
    ) {
      throw new BadRequestException(
        'المبلغ لازم يكون أكبر من صفر وبالقرش (خانتين عشريتين كحد أقصى)',
      );
    }
    if (
      !(SUBSCRIPTION_PAYMENT_METHODS as readonly string[]).includes(dto.method)
    ) {
      throw new BadRequestException(
        'طريقة الدفع لازم تكون كاش أو محفظة أو إنستاباي أو تحويل بنكي',
      );
    }
    let period: { first: string; last: string } | null = null;
    if (dto.kind === 'subscription') {
      if (!dto.periodStart || !/^\d{4}-\d{2}-\d{2}$/.test(dto.periodStart)) {
        throw new BadRequestException(
          'تاريخ بدء الفترة إجباري لدفع الاشتراك بصيغة YYYY-MM-DD',
        );
      }
      if (!isRealDateStr(dto.periodStart))
        throw new BadRequestException(
          'تاريخ بدء الفترة لازم يكون تاريخًا صحيحًا',
        );
      const d = new Date(dto.periodStart + 'T00:00:00');
      if (isNaN(d.getTime()))
        throw new BadRequestException(
          'تاريخ بدء الفترة لازم يكون تاريخًا صحيحًا',
        );
      const b = this.monthBounds(d);
      if (!b.first || !b.last)
        throw new BadRequestException(
          'تاريخ بدء الفترة لازم يكون تاريخًا صحيحًا',
        );
      period = { first: b.first, last: b.last };
    }
    // Phase4 money2: idempotent replay BEFORE the due caps below.
    // The caps ran first, so retrying (same key) a payment that had
    // filled the month/commission due got 409/400 "already paid /
    // over due" instead of the replayed row — the client could not
    // distinguish "my payment landed" from a real rejection and a
    // manual re-entry without the key was the only path left.
    const priorDcp = await this.priorIdempotentAudit(
      'delivery_company.payment_recorded',
      dto.idempotencyKey,
      {
        companyId,
        amount,
        method: dto.method,
        kind: dto.kind,
        periodStart: period?.first ?? null,
      },
    );
    if (priorDcp && priorDcp.details?.companyId === companyId) {
      const pid =
        typeof priorDcp.details?.paymentId === 'string'
          ? priorDcp.details.paymentId
          : null;
      const existing = pid
        ? await this.companyPayments.findOne({ where: { id: pid } })
        : null;
      if (existing) return existing;
    }
    // R1-D302: شركة مرتبطة اشتراكها من اشتراك النشاط — دفعة اشتراك
    // شركة مرفوضة ما لم يوجد مستحق اشتراك تاريخي (شركة مستقلة
    // اتبنّاها نشاط بعد ما تراكم عليها اشتراك؛ تسويته مسموحة).
    if (
      c.vendorId &&
      dto.kind === 'subscription' &&
      billing.subscription.totalDue <= 0
    ) {
      throw new BadRequestException(
        'الشركة دي مربوطة بنشاط نقل — اشتراكها يُدفع من اشتراك النشاط، وهنا عمولة أجرة التوصيل بس',
      );
    }
    if (dto.kind === 'subscription') {
      const monthRow = billing.subscription.months.find(
        (m) => m.month === period!.first.slice(0, 7),
      );
      if (monthRow) {
        if (monthRow.due <= 0.009) {
          throw new ConflictException('الشهر ده مدفوع للشركة دي أصلًا');
        }
        if (amount > monthRow.due + 0.009) {
          throw new BadRequestException(
            `المبلغ ${amount} أكبر من مستحق اشتراك شهر ${monthRow.month} (${monthRow.due})`,
          );
        }
      } else {
        // شهر برّه نطاق الكشف (قبل إنشاء الشركة أو مستقبلي):
        // سقفه مبلغ الاشتراك الشهري الحالي — لا دفعة بلا سقف.
        const cap = Number(c.subscriptionAmountMonthly) || 0;
        if (cap <= 0 || amount > cap + 0.009) {
          throw new BadRequestException(
            `المبلغ ${amount} أكبر من اشتراك الشركة الشهري (${cap})`,
          );
        }
      }
    } else {
      const due = Math.max(0, round2(billing.commission.balance));
      if (amount > due + 0.009) {
        throw new BadRequestException(
          `المبلغ ${amount} أكبر من عمولة الشركة المستحقة (${due})`,
        );
      }
    }
    const companyPaymentsRepo = this.moneyRepo(
      currentMoneyEm(),
      DeliveryCompanyPayment,
      this.companyPayments,
    );
    const saved = await companyPaymentsRepo.save(
      companyPaymentsRepo.create({
        companyId,
        kind: dto.kind,
        amount,
        method: dto.method,
        paidAt: new Date(),
        periodStart: period?.first ?? null,
        periodEnd: period?.last ?? null,
        source: 'live',
      }),
    );
    const auditRepo = this.moneyRepo(currentMoneyEm(), AuditLog, this.audit);
    await auditRepo.save(
      auditRepo.create({
        actorId: admin.id,
        actorName: await this.auditActorName(admin.id),
        action: 'delivery_company.payment_recorded',
        resourceType: 'delivery_company',
        resourceId: companyId,
        resourceName: c.name,
        details: {
          kind: dto.kind,
          amount,
          method: dto.method,
          periodStart: period?.first ?? null,
          companyId,
          paymentId: saved.id,
          idempotencyKey: dto.idempotencyKey ?? null,
        },
      }),
    );
    // Sections audit: recording a delivery company's subscription/
    // commission payment told the company owner nothing (the vendor
    // equivalent paths all notify). Idempotent replay returns above
    // before this point, so no duplicate notice.
    const _dcOwnerId =
      c.ownerUserId ??
      (c.vendorId
        ? (await this.vendors.findOne({ where: { id: c.vendorId } }))?.ownerId
        : null);
    return Object.assign(saved, {
      _notifyOwnerId: _dcOwnerId ?? null,
      _notifyAmount: amount,
      _notifyCompanyName: c.name,
      _notifyVendorId: c.vendorId ?? null,
    });
  }
  // ---------- فكرة 2 (أحمد 2026-12-10): الشركة تاجر، والمندوب موظفها ----------
  // «الشركة هتسجل كعميل وتطلب تكون تاجر والمندوب هيسجل كعميل عادي
  // والشركة تضيفه لها جوه التطبيق انه موظف تابع لها ويعمل نفس
  // المطلوب ونفس الاشعارات .. لكن لو عميل طلب يكون مندوب بس هو مش
  // تابع لشركة فدا يكون مندوب حر ... له كشفه المنفصل وذمة مالية
  // منفصلة».
  // التنفيذ: نشاط قسم «النقل والتوصيل» المعتمَد هو الشركة (صف
  // DeliveryCompany مربوط بالنشاط وصاحبه)، وصاحب النشاط يضيف
  // مناديبه ويشيلهم بنفسه. المندوب المضاف يشتغل زي أي مندوب بالظبط:
  // نفس مجمّع المهام، نفس المراحل الصارمة، نفس كود التسليم، ونفس
  // الإشعارات (الإشعارات بتروح لحسابه هو، فمفيش مسار إشعارات خاص).
  // الحر ما يدخلش كشف أي شركة، وله كشفه المنفصل (courierStatement).

  /** يضمن صف شركة مربوط بنشاط نقل وتوصيل: موجود → يرجع (مع مزامنة
   *  الاسم/الصاحب)؛ شركة قديمة بنفس الاسم بلا نشاط → تتربط بالنشاط
   *  (تبنّي، مناديبها القدامى يفضلوا تابعين لها)؛ غير كده صف جديد
   *  بلا نموذج فوترة (محاسبته محاسبة النشاط). المناديب اللي شايلين
   *  اسم الشركة كنص حر بيتربطوا بيها زي إنشاء المالك بالظبط. */
  /** P1-2: الشركة القابلة للتبنّي بالاسم هي شركة نفس الصاحب
   *  (سجلّت ثم نشاطها اعتُمد بنفس الحساب — فكرة 2) أو هيكل فارغ
   *  سجّله المالك بلا صاحب/مناديب/مال. غير كده التبنّي استيلاء. */
  private async adoptableCompanyByName(
    all: DeliveryCompany[],
    vendor: Vendor,
  ): Promise<DeliveryCompany | undefined> {
    const candidate = all.find(
      (c) =>
        !c.vendorId &&
        c.name.trim().toLowerCase() === vendor.nameAr.trim().toLowerCase(),
    );
    if (!candidate) return undefined;
    if (candidate.ownerUserId === vendor.ownerId) return candidate;
    if (candidate.ownerUserId) return undefined;
    const [courierCount, paymentCount, snapshotCount] = await Promise.all([
      this.couriers.count({ where: { companyId: candidate.id } }),
      this.companyPayments.count({ where: { companyId: candidate.id } }),
      this.deliveries.count({
        where: { companyIdSnapshot: candidate.id },
      }),
    ]);
    return !courierCount && !paymentCount && !snapshotCount
      ? candidate
      : undefined;
  }

  /** P1-2: فحص مبكر قبل اعتماد نشاط نقل — تعارض اسم شركة قائمة
   *  يوقف الاعتماد قبل أي آثار، بدل اعتماد ناجح ثم 409 في الربط. */
  async assertDeliveryCompanyLinkable(vendor: Vendor): Promise<void> {
    const linked = await this.companies.findOne({
      where: { vendorId: vendor.id },
    });
    if (linked) return;
    const all = await this.companies.find();
    const adoptable = await this.adoptableCompanyByName(all, vendor);
    const nameTaken = all.some(
      (c) => c.name.trim().toLowerCase() === vendor.nameAr.trim().toLowerCase(),
    );
    if (!adoptable && nameTaken) {
      throw new ConflictException(
        'في شركة توصيل مسجلة بالاسم ده لصاحب تاني — غيّر اسم النشاط أو تواصل مع مالك المنصة لربط الشركة الصحيحة',
      );
    }
  }

  async ensureDeliveryCompanyForVendor(
    vendor: Vendor,
  ): Promise<DeliveryCompany> {
    let row = await this.companies.findOne({ where: { vendorId: vendor.id } });
    if (!row) {
      const all = await this.companies.find();
      // P1-2: التبنّي بمطابقة الاسم وحده كان استيلاءً — نشاط نقل
      // يتعاد تسميته لاسم شركة مستقلة قائمة فينقل ملكيتها ومناديبها
      // ويوقف اشتراكها بلا موافقة صاحبها. التبنّي لنفس الصاحب بس
      // (الشركة سجلّت ثم نشاطها اعتُمد بنفس الحساب — فكرة 2).
      const byName = await this.adoptableCompanyByName(all, vendor);
      const nameTaken = all.some(
        (c) =>
          c.name.trim().toLowerCase() === vendor.nameAr.trim().toLowerCase(),
      );
      if (!byName && nameTaken) {
        throw new ConflictException(
          'في شركة توصيل مسجلة بالاسم ده لصاحب تاني — غيّر اسم النشاط أو تواصل مع مالك المنصة لربط الشركة الصحيحة',
        );
      }
      if (byName) {
        byName.vendorId = vendor.id;
        byName.ownerUserId = vendor.ownerId;
        // R1-D302: شركة مستقلة اتبنّاها نشاط — اشتراك الشركة يقف
        // من لحظة الربط (اشتراكها بقى اشتراك النشاط، بلا ازدواج)،
        // ونسبة عمولة الأجرة تفضل كما هي. للأمام بس: الشهور
        // القديمة تحتفظ بسعرها في سجل الشروط، والمستحق التاريخي
        // يفضل قابلًا للتسوية.
        if (
          Number(byName.subscriptionAmountMonthly) > 0 &&
          subscriptionAccrues(byName.revenueModel)
        ) {
          const now = new Date();
          const history = await this.companyRateHistory.find({
            where: { companyId: byName.id },
            order: { validFrom: 'DESC' },
          });
          const open = history.find((h) => !h.validTo);
          if (open) {
            open.validTo = now;
            await this.companyRateHistory.save(open);
          }
          await this.companyRateHistory.save(
            this.companyRateHistory.create({
              companyId: byName.id,
              revenueModel: 'commission',
              subscriptionAmountMonthly: 0,
              commissionPercent: Number(byName.commissionPercent),
              validFrom: now,
              validTo: null,
            }),
          );
          byName.revenueModel = 'commission';
          byName.subscriptionAmountMonthly = 0;
        }
        row = await this.companies.save(byName);
      } else {
        row = await this.companies.save(
          this.companies.create({
            name: vendor.nameAr,
            phone: vendor.phone ?? null,
            revenueModel: null,
            subscriptionAmountMonthly: 0,
            commissionPercent: 0,
            isActive: true,
            vendorId: vendor.id,
            ownerUserId: vendor.ownerId,
          }),
        );
      }
      // ربط المناديب القدامى بالاسم (نفس قاعدة إنشاء المالك).
      const couriers = await this.couriers.find();
      for (const c of couriers) {
        if (
          !c.companyId &&
          (c.company ?? '').trim().toLowerCase() ===
            row.name.trim().toLowerCase()
        ) {
          c.companyId = row.id;
          c.company = row.name;
          await this.couriers.save(c);
        }
      }
      await this.audit.save(
        this.audit.create({
          actorId: vendor.ownerId,
          action: 'delivery_company.linked_to_vendor',
          resourceType: 'delivery_company',
          resourceId: row.id,
          resourceName: row.name,
          details: { vendorId: vendor.id },
        }),
      );
    } else if (
      row.ownerUserId !== vendor.ownerId ||
      row.name !== vendor.nameAr
    ) {
      // مزامنة الاسم/الصاحب مع النشاط (تغيير اسم النشاط ينعكس على
      // انتماء المناديب الظاهر) — إلا لو الاسم الجديد محجوز لشركة
      // تانية، ساعتها الاسم القديم يفضل (لا كسر ولا خطأ صامت).
      const all = await this.companies.find();
      const nameTaken = all.some(
        (c) =>
          c.id !== row!.id &&
          c.name.trim().toLowerCase() === vendor.nameAr.trim().toLowerCase(),
      );
      row.ownerUserId = vendor.ownerId;
      if (!nameTaken && row.name !== vendor.nameAr) {
        row.name = vendor.nameAr;
        const mine = await this.couriers.find({ where: { companyId: row.id } });
        for (const cur of mine) {
          cur.company = row.name;
          await this.couriers.save(cur);
        }
      }
      row = await this.companies.save(row);
    }
    return row;
  }

  /** بوابة صاحب الشركة: النشاط موجود، قسمه «النقل والتوصيل»،
   *  معتمَد، والطالب صاحبه أو مالك المنصة. غير كده 403/404/400
   *  صريحة — الشركة ما تديرش مناديب نشاط غيرها أبدًا. */
  private async vendorCompanyOrThrow(vendorId: string, user: AuthedUser) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    const me = await this.users.findOne({ where: { id: user.id } });
    if (!me || (me.role !== 'admin' && vendor.ownerId !== user.id)) {
      throw new ForbiddenException(
        'صاحب النشاط بس هو اللي يدير مناديب شركته وصلاحياتهم — الموظف ما يمنحش ولا يعدّل صلاحيات حد مهما كانت صلاحياته',
      );
    }
    const cat = await this.ds
      .getRepository(Category)
      .findOne({ where: { id: vendor.categoryId } });
    if (!cat || cat.slug !== 'transport') {
      throw new BadRequestException(
        'النشاط ده مش شركة توصيل — إدارة المناديب لقسم «النقل والتوصيل» بس',
      );
    }
    if (vendor.status !== 'approved') {
      throw new BadRequestException(
        'النشاط لسه مش معتمَد — إدارة المناديب بعد اعتماد النشاط',
      );
    }
    const company = await this.ensureDeliveryCompanyForVendor(vendor);
    return { vendor, company };
  }

  /** عرض الشركة لصاحبها: بياناتها + مناديبها (الانتماء ظاهر، الحالة،
   *  التوفر الفعلي، وعدد توصيلات كل واحد المنفذة وأجورها). */
  async getVendorDeliveryCompany(vendorId: string, user: AuthedUser) {
    const { vendor, company } = await this.vendorCompanyOrThrow(vendorId, user);
    const mine = await this.couriers.find({
      where: { companyId: company.id },
      order: { createdAt: 'ASC' },
    });
    const eff = await this.effectiveAvailability(mine);
    const users = mine.length
      ? await this.users.find({ where: mine.map((c) => ({ id: c.userId })) })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    const delivered = mine.length
      ? await this.deliveries.find({
          where: { courierId: In(mine.map((c) => c.id)), status: 'delivered' },
        })
      : [];
    const stats = new Map<string, { count: number; fees: number }>();
    const deliveredOrders = delivered.length
      ? await this.ds.getRepository(Order).find({
          where: [...new Set(delivered.map((d) => d.orderId))].map((id) => ({
            id,
          })),
        })
      : [];
    const deliveredOrderById = new Map(deliveredOrders.map((o) => [o.id, o]));
    for (const d of delivered) {
      const s = stats.get(d.courierId ?? '') ?? { count: 0, fees: 0 };
      s.count += 1;
      s.fees += effectiveDeliveryFee(
        d.fee,
        deliveredOrderById.get(d.orderId)?.cashOnDeliveryFee,
        deliveredOrderById.get(d.orderId)?.deliveryFee,
      );
      stats.set(d.courierId ?? '', s);
    }
    const teamRows = await this.team.find({ where: { vendorId: vendor.id } });
    const teamByUser = new Map(teamRows.map((r) => [r.userId, r]));
    const pendingInvitations = (
      await this.listVendorInvitations(vendor.id, user)
    ).filter((i) => i.status === 'pending' && i.role === 'courier');
    const billing = await this.getDeliveryCompanyBilling(
      company.id,
      user,
      null,
      null,
    ).catch(() => null);
    return {
      company: this.companyView(company),
      billing: billing
        ? {
            billable: billing.billable,
            subscriptionDue: billing.subscription?.totalDue ?? 0,
            commissionDue: Math.max(0, billing.commission?.balance ?? 0),
          }
        : null,
      pendingInvitations,
      vendor: { id: vendor.id, nameAr: vendor.nameAr, status: vendor.status },
      couriers: mine.map((c) => ({
        ...this.courierView(c),
        availability: eff.get(c.id)?.availability ?? c.availability,
        hasActiveDelivery: eff.get(c.id)?.hasActiveDelivery ?? false,
        name: byId.get(c.userId)?.fullName ?? '',
        phone: byId.get(c.userId)?.phone ?? null,
        teamMemberId: teamByUser.get(c.userId)?.id ?? null,
        permissions: teamByUser.get(c.userId)?.permissions ?? [],
        effectivePermissions: effectiveTeamPermissions(
          teamByUser.get(c.userId),
        ),
        effectiveStatus: teamRowEffectiveActive(teamByUser.get(c.userId))
          ? 'active'
          : 'inactive',
        permissionWindows: visibleTeamWindows(teamByUser.get(c.userId)),
        deliveredCount: stats.get(c.id)?.count ?? 0,
        deliveredFees: round2(stats.get(c.id)?.fees ?? 0),
      })),
    };
  }

  // ---------- دعوات فريق النشاط (توضيحات أحمد 2026-12-10) ----------
  // الموظف/المندوب التابع مسجّل أصلًا كعميل؛ التاجر يبحث عنه بالاسم
  // + رقم الموبايل بالظبط (النتيجة الاسم بس — أقل بيانات للتحقق،
  // مفيش كشف لقايمة العملاء) ويبعت دعوة، والعميل يقبلها فيبقى
  // تابعًا. مفيش إضافة من غير قبول — على كل التجار، والشركة تاجر
  // زي غيرها (دعوتها بدور 'courier'). التاجر له كامل الصلاحية يدي
  // صلاحيات إيه ولمين ضمن جانب التاجر؛ admin-only مرفوضة عند الكتابة.

  private normalizePhoneExact(phone: string): string {
    let d = String(phone ?? '').replace(/[^\d]/g, '');
    if (d.startsWith('0020')) d = '0' + d.slice(4);
    else if (d.startsWith('20') && d.length === 12) d = '0' + d.slice(2);
    return d;
  }
  /** حلّ مرشح لإضافة موظف/مندوب (أحمد 2026-12-10 11:23):
   *  «الاسم يكون مطابق ٧٠٪ بس رقم الموبايل مطابق ١٠٠٪» — الرقم
   *  شرط تام: أي اختلاف فيه = لا نتيجة مهما كان الاسم (البحث
   *  بالرقم نفسه، وصيغتا +20/0020 نفس الرقم). والاسم يكفي
   *  تشابهه مع المسجّل ≥70٪ بعد تطبيع عربي (team-candidate-match).
   *  الاتنين إجباري معًا، ولا قايمة عملاء أبدًا. */
  private async resolveTeamCandidate(
    name?: string,
    phone?: string,
  ): Promise<User | null> {
    if (!name?.trim() || !phone?.trim()) {
      throw new BadRequestException(
        'البحث بالاسم ورقم الموبايل معًا — الاتنين إجباري',
      );
    }
    const wantedPhone = this.normalizePhoneExact(phone);
    const byPhone = await this.users.findOne({ where: { phone: wantedPhone } });
    const target =
      byPhone && teamNameMatches(name, byPhone.fullName) ? byPhone : null;
    return target;
  }
  /** بوابة إدارة فريق النشاط: صاحب النشاط، أو مالك المنصة/ممنوح
   *  vendors.manage، أو موظف فريق ممنوح vendor_team.manage من
   *  التاجر نفسه (تفويض كامل 2026-12-10 — أي صلاحية عند التاجر
   *  يقدر يديها لموظف وتنفذ). حماية التسلسل: الموظف ما يقدرش
   *  يمسح حساب مديره (deleteUser) ولا يشيل صاحب النشاط من فريقه
   *  (صاحب النشاط مش صف فريق أصلًا). */
  private async vendorOwnerOrAdmin(vendorId: string, user: AuthedUser) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    if (vendor.ownerId === user.id) return vendor;
    const me = await this.users.findOne({ where: { id: user.id } });
    if (me?.role === 'admin') return vendor;
    // Team-extra P1-4: vendor_team.manage alone no longer opens the
    // invitation list (every pending/expired invitee + offered
    // permissions) — it is only the emergency-delegation key, and
    // a delegate's redacted team view is in ops.listTeam. Scoped
    // vendors.manage platform staff keep their confined read.
    await assertOwnerOrGrantedForVendor(this.ds, user, vendorId, [
      'vendors.manage',
    ]);
    return vendor;
  }
  /** قاعدة أحمد (2026-12-11 19:37): منح/تعديل/سحب صلاحيات موظفي
   *  النشاط لصاحب النشاط بس — موظف التاجر/الشركة ما يمنحش ولا
   *  يعدّل صلاحيات حد خالص مهما كانت صلاحياته (حتى
   *  vendor_team.manage)، وموظف المنصة/مالكها بره نطاق النشاط.
   *  القراءة (قائمة الفريق/الدعوات) زي ما هي — القفل على المنح. */
  private async vendorGrantOwnerOnly(vendorId: string, user: AuthedUser) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    assertActivityOwnerOnly(vendor, user);
    return vendor;
  }
  /** بحث آمن عن عميل مسجّل بالاسم + الموبايل بالظبط. النتيجة الاسم
   *  بس عند التطابق — لا معرّف ولا رقم ولا أي بيانات تانية. */
  async searchTeamCandidate(
    vendorId: string,
    user: AuthedUser,
    name?: string,
    phone?: string,
  ) {
    // البحث خطوة في منح الصلاحيات (إضافة موظف) — لصاحب النشاط بس.
    await this.vendorGrantOwnerOnly(vendorId, user);
    const target = await this.resolveTeamCandidate(name, phone);
    return target
      ? { found: true, name: target.fullName }
      : { found: false, name: null };
  }
  private invitationView(
    inv: VendorTeamInvitation,
    inviteeName?: string | null,
    vendorName?: string | null,
  ) {
    const acceptExpired = teamInvitationAcceptExpired(inv);
    return {
      id: inv.id,
      vendorId: inv.vendorId,
      role: inv.role,
      permissions: inv.permissions ?? [],
      status: acceptExpired ? 'expired' : inv.status,
      acceptExpiresAt:
        inv.createdAt != null
          ? new Date(
              new Date(inv.createdAt).getTime() + TEAM_INVITATION_TTL_MS,
            ).toISOString()
          : null,
      // دعوة معلّقة: نوافذ «مدة من القبول» تظهر حتى لو نهايتها
      // المخزنة عدّت وهي مستنية — المدعو يشوف اللي هيقبله (§5).
      permissionWindows:
        inv.status === 'pending'
          ? invitationPermissionWindowsView(inv)
          : visibleTeamWindows(inv),
      resourceScopes: inv.resourceScopes ?? {},
      inviteeName: inviteeName ?? null,
      vendorName: vendorName ?? null,
      expiresAt: inv.expiresAt ?? null,
      createdAt: inv.createdAt,
      respondedAt: inv.respondedAt ?? null,
    };
  }
  private cleanTeamWindows(windows: unknown, createdBy: string) {
    try {
      return buildTeamPermissionWindows(windows, {
        createdBy,
        newId: () => randomUUID(),
      });
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
  private cleanTeamPermissions(permissions: unknown): string[] {
    try {
      return validateTeamPermissions(permissions);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
  /** إرسال دعوة انضمام لفريق نشاط (أو مندوب شركة بدور courier).
   *  الدعوة المعلّقة ما تمنحش أي حاجة لحد ما العميل يقبلها. */
  async inviteTeamMember(
    vendorId: string,
    user: AuthedUser,
    dto: {
      name?: string;
      phone?: string;
      role?: string;
      permissions?: string[];
      permissionWindows?: unknown;
      resourceScopes?: unknown;
      expiresAt?: string | null;
    },
  ) {
    // Tier-1 step-up (auth/stepup-coverage): inviting a team member
    // with permissions is a grant — stale vendor session must re-prove.
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    const role = dto.role?.trim() || 'staff';
    if (
      ![
        'manager',
        'supervisor',
        'sales',
        'cashier',
        'accountant',
        'receptionist',
        'staff',
        'courier',
      ].includes(role)
    ) {
      throw new BadRequestException(
        'الدور لازم يكون مدير أو مشرف أو مبيعات أو كاشير أو محاسب أو موظف استقبال أو موظف أو مندوب',
      );
    }
    // دور المندوب لشركة توصيل معتمَدة بس (بوابة القسم والاعتماد).
    const vendor =
      role === 'courier'
        ? (await this.vendorCompanyOrThrow(vendorId, user)).vendor
        : await this.vendorGrantOwnerOnly(vendorId, user);
    // الشركة بس لموظفيها/مناديبها: صاحب نشاط الشركة نفسه، لا موظفها ولا مالك المنصة.
    if (role === 'courier') assertActivityOwnerOnly(vendor, user);
    // Team-extra P2-7: team invitations only for an APPROVED
    // activity (courier invites already required it via the
    // company gate; a plain employee invite to a pending/suspended
    // activity used to activate membership + permissions on it).
    if (vendor.status !== 'approved') {
      throw new BadRequestException(
        'النشاط لسه مش معتمَد — دعوات فريق النشاط بعد اعتماد النشاط',
      );
    }
    // تجميد النشاط: دعوة موظف/مندوب ومنح صلاحيات كتابة نشاط —
    // قراءة فقط وقت التجميد لحد سداد المستحقات.
    assertActivityNotFrozen(vendor);
    // Employee role templates (2026-12-15): omitting permissions
    // applies the role's template; an explicit list (incl. []) is
    // the owner's exact choice and is never widened by a template.
    // Sensitive-off-by-default is enforced HERE on the backend, not
    // just in UI presets: employeeTemplatePermissions strips every
    // SENSITIVE_TEAM_PERMISSIONS code, so an omitted field can never
    // default an employee into money/destructive permissions. An
    // explicit list may still carry sensitive codes (owner's call).
    const permissions =
      dto.permissions === undefined
        ? this.cleanTeamPermissions(employeeTemplatePermissions(role) ?? [])
        : this.cleanTeamPermissions(dto.permissions);
    const permissionWindows = this.cleanTeamWindows(
      dto.permissionWindows,
      user.id,
    );
    let resourceScopes: Record<string, string[]> = {};
    if (dto.resourceScopes !== undefined) {
      try {
        resourceScopes = normalizeResourceScopes(dto.resourceScopes);
      } catch (e) {
        throw new BadRequestException((e as Error).message);
      }
      const ids = [
        ...new Set(
          Object.values(resourceScopes)
            .flat()
            .filter((x) => x !== '*'),
        ),
      ];
      if (ids.length) {
        const rows = await this.ds
          .getRepository(BookableResource)
          .find({ where: ids.map((id) => ({ id })) });
        if (
          rows.length !== ids.length ||
          rows.some((r) => r.vendorId !== vendorId)
        ) {
          throw new BadRequestException(
            'نطاق الموارد فيه مورد مش تابع للنشاط ده',
          );
        }
      }
    }
    // مدة المنح: تاريخ انتهاء اختياري — الغلط/الماضي 400 عربي.
    let grantExpiresAt: Date | null = null;
    try {
      grantExpiresAt = parseGrantExpiry(dto.expiresAt);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    // فكرة 1 (تحقق مالي 2026-12-10): عقد البحث هو الطريق الوحيد —
    // موبايل مطابق 100٪ + اسم بتشابه ≥70٪. مسار userId القديم اتقفل:
    // معرفة UUID العميل ما تعفيش من إثبات الاسم+الرقم.
    const target = await this.resolveTeamCandidate(dto.name, dto.phone);
    if (!target) {
      throw new NotFoundException(
        'مفيش حساب مسجّل برقم الموبايل ده واسم قريب منه — اتأكد من الرقم (لازم يطابق ١٠٠٪) والاسم، والموظف/المندوب يسجّل كعميل الأول',
      );
    }
    if (target.id === vendor.ownerId)
      throw new BadRequestException('صاحب النشاط ما يدعيش نفسه لفريقه');
    if (target.role === 'admin')
      throw new BadRequestException('حساب مالك المنصة ما يبقاش موظف نشاط');
    if (role === 'courier') await this.assertCourierAttachable(vendor, target);
    // Workflows rerun (2026-12-14): member/pending checks were
    // check-then-insert with no lock and no unique index — a
    // double-submit (or two tabs) created two pending invitations
    // for the same person at the same activity, each separately
    // acceptable. Serialise per activity+invitee (advisory xact
    // lock, courier-upsert pattern) and re-check inside.
    const inv = await this.ds.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `team-invite:${vendor.id}:${target.id}`,
      ]);
      const existingMember = await tx.findOne(VendorTeamMember, {
        where: { vendorId: vendor.id, userId: target.id },
      });
      if (teamMembershipActive(existingMember))
        throw new ConflictException('العميل ده عضو نشط في فريق النشاط أصلًا');
      // تدقيق العقد §5: عضو قائم عليه نافذة مؤقتة سارية/قادمة (منع
      // خصوصًا) ما يتعادش دعوته — القبول كان هيكتب فوق الصف ويمسح
      // النافذة بره سجل تدقيقها. عدّل العضو أو انهِ مدته الأول.
      if (existingMember && visibleTeamWindows(existingMember).length) {
        throw new ConflictException(
          'العميل ده عضو في فريق النشاط وعليه مدة مؤقتة شغالة أو جاية — عدّل صلاحياته أو انهِ المدة من بطاقة العضو بدل دعوة جديدة تمسحها',
        );
      }
      const pending = await tx.findOne(VendorTeamInvitation, {
        where: {
          vendorId: vendor.id,
          inviteeUserId: target.id,
          status: 'pending',
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (pending && teamInvitationAcceptExpired(pending)) {
        // Past the 14-day accept window: cancel it so a fresh
        // invitation can be sent instead of 409ing forever.
        pending.status = 'cancelled';
        pending.respondedAt = new Date();
        await tx.save(pending);
      } else if (pending) {
        throw new ConflictException(
          'في دعوة معلّقة للعميل ده عند النشاط أصلًا — مستنية قبوله',
        );
      }
      return tx.save(
        tx.create(VendorTeamInvitation, {
          vendorId: vendor.id,
          inviteeUserId: target.id,
          invitedBy: user.id,
          role,
          permissions,
          permissionWindows,
          resourceScopes,
          status: 'pending',
          expiresAt: grantExpiresAt,
        }),
      );
    });
    const invitePermText = permissions.length
      ? ` الصلاحيات المعروضة عليك: ${permissions.map((c) => teamPermissionLabelAr(c)).join('، ')}.`
      : ' من غير صلاحيات لوحة معروضة.';
    // Team-extra P1-2 disclosure: whole-team (vendor-scope) options
    // the owner enabled apply to a new member too — say so in the
    // invitation instead of a silent grant on acceptance.
    // (Sensitive codes can no longer be vendor-scope enabled.)
    let wholeTeamText = '';
    try {
      const toggles = await listOptionToggles(this.ds, {
        vendorId: vendor.id,
      });
      const whole = toggles
        .filter(
          (t) =>
            t.scope === 'vendor' &&
            t.effectiveEnabled === true &&
            !isTeamSensitivePermission(t.optionKey),
        )
        .map((t) => teamPermissionLabelAr(t.optionKey));
      if (whole.length) {
        wholeTeamText = ` وفي خيارات مفعّلة لفريق النشاط كله هتسري عليك كمان: ${whole.join('، ')}.`;
      }
    } catch {
      /* disclosure best-effort; the grant surface itself is gated */
    }
    const inviteWindowText = permissionWindows.length
      ? ` ومعاها ${permissionWindows.map((w) => `${w.effect === 'deny' ? 'تعطيل' : 'تفعيل'} مؤقت لـ${w.code === null ? 'عضويتك كلها' : `صلاحية «${teamPermissionLabelAr(w.code)}»`} لمدة ${Math.round((Date.parse(w.endsAt) - Date.parse(w.startsAt)) / 3600000)} ساعة من أول ما تقبل الدعوة`).join('، ')}.`
      : '';
    await this.notify(
      target.id,
      'team_invitation',
      role === 'courier'
        ? 'دعوة للانضمام مندوبًا لشركة توصيل'
        : 'دعوة للانضمام لفريق نشاط',
      (role === 'courier'
        ? `دعتك شركة «${vendor.nameAr}» للانضمام مندوبًا تابعًا لها. اقبل الدعوة من حسابك لو موافق — من غير قبولك ما تبقاش تابعًا لها ولا يظهر انتماؤك باسمها.`
        : `دعاك نشاط «${vendor.nameAr}» للانضمام لفريقه بدور «${roleAr(role)}». اقبل الدعوة من حسابك لو موافق — من غير قبولك ما تبقاش عضوًا في الفريق.`) +
        invitePermText +
        wholeTeamText +
        inviteWindowText +
        ' الدعوة صالحة للقبول ١٤ يوم من إرسالها.',
      {
        invitationId: inv.id,
        vendorId: vendor.id,
        merchantName: vendor.nameAr,
        role,
        senderName: vendor.nameAr,
      },
    );
    await this.audit.save(
      this.audit.create({
        actorId: user.id,
        actorName: await this.auditActorName(user.id),
        action: 'vendor_team.invitation_sent',
        resourceType: 'vendor_team_invitation',
        resourceId: inv.id,
        resourceName: vendor.nameAr,
        details: {
          vendorId: vendor.id,
          inviteeUserId: target.id,
          role,
          permissions,
          permissionWindows,
          resourceScopes,
          expiresAt: inv.expiresAt ?? null,
        },
      }),
    );
    return this.invitationView(inv, target.fullName, vendor.nameAr);
  }
  /** فحص قابلية ربط مندوب بشركة قبل الدعوة وعند القبول: تابع لشركة
   *  تانية أو موقوف من المالك = 409 صريح. */
  private async assertCourierAttachable(vendor: Vendor, target: User) {
    const company = await this.ensureDeliveryCompanyForVendor(vendor);
    const courier = await this.couriers.findOne({
      where: { userId: target.id },
    });
    if (!courier) return { company, courier: null };
    if (courier.companyId && courier.companyId !== company.id) {
      throw new ConflictException(
        'المندوب تابع لشركة توصيل تانية — شركته تشيله الأول وبعدين تدعوه',
      );
    }
    if (
      !courier.companyId &&
      courier.company?.trim() &&
      courier.company.trim().toLowerCase() !== company.name.trim().toLowerCase()
    ) {
      throw new ConflictException(
        'المندوب تابع لشركة توصيل تانية — شركته تشيله الأول وبعدين تدعوه',
      );
    }
    if (courier.status === 'suspended') {
      throw new ConflictException(
        'المندوب موقوف من مالك المنصة — الدعوة ما تلغيش الإيقاف',
      );
    }
    return { company, courier };
  }
  /** دعوات النشاط (لصاحبه) — المعلّقة والمنتهية، بالاسم بس. */
  async listVendorInvitations(vendorId: string, user: AuthedUser) {
    const vendor = await this.vendorOwnerOrAdmin(vendorId, user);
    const rows = await this.invitations.find({
      where: { vendorId: vendor.id },
      order: { createdAt: 'DESC' },
    });
    const users = rows.length
      ? await this.users.find({
          where: rows.map((r) => ({ id: r.inviteeUserId })),
        })
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.fullName]));
    return rows.map((r) =>
      this.invitationView(
        r,
        nameById.get(r.inviteeUserId) ?? null,
        vendor.nameAr,
      ),
    );
  }
  /** R2-D201 — اسم حالة الدعوة بالعربي لرسالة التعارض (لا كلمة
   *  إنجليزية خام في وجه المستخدم). */
  private invitationStatusAr(status: string): string {
    return (
      {
        pending: 'معلّقة',
        accepted: 'مقبولة',
        rejected: 'مرفوضة',
        cancelled: 'ملغية',
      }[status] ?? status
    );
  }
  private invitationConflict(inv: VendorTeamInvitation): ConflictException {
    return new ConflictException(
      `الدعوة دي ${this.invitationStatusAr(inv.status)} خلاص — الرد والإلغاء للدعوة المعلّقة بس، ومفيش إجراء تاني عليها`,
    );
  }
  /** صاحب النشاط يلغي دعوة معلّقة، ويوصل المدعو إشعار بالإلغاء.
   *  R2-D201: الانتقال pending→cancelled ذرّي داخل معاملة تقفل صف
   *  الدعوة — إلغاء وقبول متزامنان لا ينجحان معًا أبدًا؛ الخاسر 409
   *  عربي واضح، وإشعار الإلغاء يطلع مرة واحدة من الفائز بعد الالتزام. */
  async cancelInvitation(
    vendorId: string,
    user: AuthedUser,
    invitationId: string,
  ) {
    const vendor = await this.vendorGrantOwnerOnly(vendorId, user);
    // Tier-1 step-up (auth/stepup-coverage): cancelling a pending
    // invitation revokes a permission grant before it lands — same
    // sensitive class as invite/set-permissions/remove, so a stale
    // activity-owner session must re-prove first.
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    // تجميد النشاط: إدارة دعوات الفريق كتابة نشاط وقت التجميد.
    assertActivityNotFrozen(vendor);
    if (!UUID_RE.test(invitationId))
      throw new NotFoundException('الدعوة غير موجودة');
    const inv = await this.ds.transaction(async (tx) => {
      const row = await tx.findOne(VendorTeamInvitation, {
        where: { id: invitationId, vendorId: vendor.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row) throw new NotFoundException('الدعوة غير موجودة');
      if (row.status !== 'pending') throw this.invitationConflict(row);
      const before = {
        status: row.status,
        role: row.role,
        permissions: [...(row.permissions ?? [])],
        permissionWindows: visibleTeamWindows(row),
      };
      row.status = 'cancelled';
      row.respondedAt = new Date();
      const savedInv = await tx.save(row);
      await tx.save(
        tx.create(AuditLog, {
          actorId: user.id,
          action: 'vendor_team.invitation_cancelled',
          resourceType: 'vendor_team_invitation',
          resourceId: savedInv.id,
          resourceName: vendor.nameAr,
          details: {
            vendorId: vendor.id,
            inviteeUserId: savedInv.inviteeUserId,
            before,
            after: {
              status: savedInv.status,
              role: savedInv.role,
              permissions: before.permissions,
              permissionWindows: before.permissionWindows,
            },
          },
        }),
      );
      return savedInv;
    });
    await this.notify(
      inv.inviteeUserId,
      'team_invitation',
      'أُلغيت دعوة انضمام',
      `ألغى نشاط «${vendor.nameAr}» دعوة انضمامك لفريقه.`,
      {
        invitationId: inv.id,
        vendorId: vendor.id,
        merchantName: vendor.nameAr,
        senderName: vendor.nameAr,
      },
    );
    return this.invitationView(inv, null, vendor.nameAr);
  }
  /** دعواتي المعلّقة (للمدعو نفسه). */
  async myInvitations(userId: string) {
    const rows = (
      await this.invitations.find({
        where: { inviteeUserId: userId, status: 'pending' },
        order: { createdAt: 'DESC' },
      })
    ).filter((r) => !teamInvitationAcceptExpired(r));
    const vendors = rows.length
      ? await this.vendors.find({
          where: rows.map((r) => ({ id: r.vendorId })),
        })
      : [];
    const nameById = new Map(vendors.map((v) => [v.id, v.nameAr]));
    return rows.map((r) =>
      this.invitationView(r, null, nameById.get(r.vendorId) ?? null),
    );
  }
  /** المدعو يقبل أو يرفض. القبول وحده هو اللي يفعّل: صف فريق
   *  بالدور والصلاحيات المعروضة، وللمندوب ربط انتمائه بالشركة
   *  (إنشاء سجل بانتظار اعتماد المالك لو بلا سجل — إقرار GPS
   *  إقراره هو). الرفض/القبول يوصلا صاحب النشاط إشعارًا.
   *
   *  R2-D201 (تزامن): الانتقال pending→accepted/rejected ذرّي.
   *  معاملة واحدة تقفل صف الدعوة (FOR UPDATE) وتتحقق من الحالة
   *  داخل القفل، وكل الآثار (صف الفريق، ربط المندوب، سجل
   *  التدقيق) داخل نفس المعاملة — قبولات متزامنة لنفس الدعوة:
   *  واحد بس ينجح، والباقي 409 عربي واضح (لا 500 ولا نجاح
   *  مكرر). قفل استشاري على المدعو يسلّسل قبوله لدعوات مختلفة
   *  في نفس اللحظة فلا يتكرر صف الفريق ولا سجل المندوب. إشعارات
   *  القبول/الرفض تطلع بعد التزام المعاملة ومن الفائز وحده —
   *  إشعار قبول واحد بالظبط مهما تزامنت النقرات. تعارض ربط
   *  المندوب بشركة تانية يفضل 409 والدعوة معلّقة (المعاملة
   *  تتراجع كلها). */
  async respondInvitation(
    invitationId: string,
    user: AuthedUser,
    accept: boolean,
  ) {
    if (!UUID_RE.test(invitationId))
      throw new NotFoundException('الدعوة غير موجودة');
    // قراءة تمهيدية بلا قفل: لمعرفة النشاط والدور وتجهيز سجل
    // الشركة (للمندوب) قبل المعاملة — الحكم النهائي على الحالة
    // والملكية داخل المعاملة على الصف المقفول.
    const pre = await this.invitations.findOne({ where: { id: invitationId } });
    if (!pre) throw new NotFoundException('الدعوة غير موجودة');
    if (pre.inviteeUserId !== user.id)
      throw new ForbiddenException(
        'الدعوة دي مش ليك — المدعو بس هو اللي يرد عليها',
      );
    const vendor = await this.vendors.findOne({ where: { id: pre.vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    // تجميد النشاط: قبول الدعوة يفعّل عضوية وصلاحيات في نشاط
    // مجمّد — ممنوع لحد الفك؛ الرفض حق المدعو ويفضل شغال.
    if (accept) assertActivityNotFrozen(vendor);
    const company =
      accept && pre.role === 'courier'
        ? await this.ensureDeliveryCompanyForVendor(vendor)
        : null;

    const outcome = await this.ds.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `team-invitation-respond:${user.id}`,
      ]);
      // Lock the vendor row before the invitation (same order as
      // the owner-transfer cleanup in catalog) so acceptance and
      // transfer serialise: no accepting into a just-transferred
      // activity on the previous owner's invitation.
      const lockedVendor = await tx.findOne(Vendor, {
        where: { id: vendor.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedVendor) throw new NotFoundException('النشاط غير موجود');
      const inv = await tx.findOne(VendorTeamInvitation, {
        where: { id: invitationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!inv) throw new NotFoundException('الدعوة غير موجودة');
      if (inv.inviteeUserId !== user.id)
        throw new ForbiddenException(
          'الدعوة دي مش ليك — المدعو بس هو اللي يرد عليها',
        );
      if (inv.status !== 'pending') throw this.invitationConflict(inv);
      if (accept) {
        // Team-extra P1-3/P2-7, rechecked on locked rows: accept
        // window (14 days), current owner is the inviter, and the
        // activity is still approved.
        if (teamInvitationAcceptExpired(inv)) {
          throw new ConflictException(
            'الدعوة دي عدّت مدة قبولها (١٤ يوم) — اطلب من صاحب النشاط دعوة جديدة',
          );
        }
        if (inv.invitedBy !== lockedVendor.ownerId) {
          throw new ConflictException(
            'الدعوة دي كانت من صاحب النشاط السابق — صاحب النشاط الحالي يدعوك من جديد لو عاوزك في فريقه',
          );
        }
        if (lockedVendor.status !== 'approved') {
          throw new ConflictException(
            'النشاط مش معتمَد دلوقتي — قبول الدعوة بعد اعتماد النشاط',
          );
        }
      }
      const me = await tx.findOne(User, { where: { id: user.id } });
      if (!accept) {
        inv.status = 'rejected';
        inv.respondedAt = new Date();
        await tx.save(inv);
        await tx.save(
          tx.create(AuditLog, {
            actorId: user.id,
            action: 'vendor_team.invitation_rejected',
            resourceType: 'vendor_team_invitation',
            resourceId: inv.id,
            details: { vendorId: vendor.id, role: inv.role },
          }),
        );
        return {
          inv,
          me,
          courier: null as Courier | null,
          courierCreated: false,
          teamRow: null as VendorTeamMember | null,
          permissions: [] as string[],
        };
      }
      // القبول: للمندوب إعادة فحص الربط لحظة القبول على صف مقفول
      // (ممكن يكون ارتبط بشركة تانية بعد الدعوة) — التعارض 409
      // والمعاملة تتراجع فالدعوة تفضل معلّقة.
      let courier: Courier | null = null;
      let courierCreated = false;
      if (inv.role === 'courier') {
        // ultimate-db: نفس قفل upsertCourierRequest — قفل الصف وحده لا
        // يمنع سباق إنشاء صف جديد ضد تسجيل مندوب متزامن لنفس المستخدم.
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `courier:${user.id}`,
        ]);
        const existing = await tx.findOne(Courier, {
          where: { userId: user.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (existing) {
          if (existing.companyId && existing.companyId !== company!.id) {
            throw new ConflictException(
              'المندوب تابع لشركة توصيل تانية — شركته تشيله الأول وبعدين تدعوه',
            );
          }
          if (
            !existing.companyId &&
            existing.company?.trim() &&
            existing.company.trim().toLowerCase() !==
              company!.name.trim().toLowerCase()
          ) {
            throw new ConflictException(
              'المندوب تابع لشركة توصيل تانية — شركته تشيله الأول وبعدين تدعوه',
            );
          }
          if (existing.status === 'suspended') {
            throw new ConflictException(
              'المندوب موقوف من مالك المنصة — الدعوة ما تلغيش الإيقاف',
            );
          }
          existing.companyId = company!.id;
          existing.company = company!.name;
          existing.affiliationSource = 'company';
          if (existing.status === 'rejected')
            existing.status = 'pending_approval';
          courier = await tx.save(existing);
        } else {
          courier = await tx.save(
            tx.create(Courier, {
              userId: user.id,
              coverageAreas: [],
              status: 'pending_approval',
              company: company!.name,
              companyId: company!.id,
              affiliationSource: 'company',
              gpsAcknowledged: false,
            }),
          );
          courierCreated = true;
        }
      }
      // مدة المنح خلصت قبل القبول: قبولها يولّد عضوية منتهية —
      // رفض عربي واضح وصاحب النشاط يدعو من جديد بمدة جديدة.
      if (isGrantExpired(inv.expiresAt)) {
        throw new ConflictException(
          'مدة صلاحيات الدعوة دي خلصت قبل قبولها — اطلب من صاحب النشاط دعوة جديدة',
        );
      }
      const permissions = this.cleanTeamPermissions(inv.permissions ?? []);
      // نوافذ الدعوة تُفعَّل لحظة القبول بس: «مدة من القبول» تبدأ
      // دلوقتي بطولها الكامل (ساعة اتدعت من يومين تفضل ساعة)،
      // والمستقبلية البداية بتوقيتها المطلق — المشوّهة ما تتنقلش
      // ولا تمنح (تدقيق العقد §5).
      const permissionWindows = materializeInvitationPermissionWindows(inv);
      let teamRow = await tx.findOne(VendorTeamMember, {
        where: { vendorId: vendor.id, userId: user.id },
        lock: { mode: 'pessimistic_write' },
      });
      // صف قائم ظهرت عليه مدة مؤقتة بعد إرسال الدعوة: القبول ما
      // يمسحاش بصمت — الدعوة تفضل معلّقة وصاحب النشاط ينهي المدة
      // أو يعدّل العضو الأول (§5).
      if (teamRow && visibleTeamWindows(teamRow).length) {
        throw new ConflictException(
          'عليك مدة مؤقتة شغالة أو جاية عند النشاط ده — صاحب النشاط ينهيها أو يعدّل عضويتك الأول وبعدين تقبل الدعوة، عشان ما تتمسحش من غير ما حد ياخد باله',
        );
      }
      // Team-extra P1-2/P2-1: a fresh acceptance starts clean —
      // no revived emergency delegation from a previous life of
      // the row, addedBy is the inviter, and stale employee-scope
      // option toggles do not re-grant anything.
      await tx.delete(OptionToggle, {
        scope: 'employee',
        vendorId: vendor.id,
        userId: user.id,
      });
      if (teamRow) {
        teamRow.role = inv.role;
        teamRow.permissions = permissions;
        teamRow.permissionWindows = permissionWindows;
        teamRow.resourceScopes = inv.resourceScopes ?? {};
        teamRow.status = 'active';
        teamRow.expiresAt = inv.expiresAt ?? null;
        teamRow.emergencyDelegation = null;
        teamRow.addedBy = inv.invitedBy;
        teamRow = await tx.save(teamRow);
      } else {
        teamRow = await tx.save(
          tx.create(VendorTeamMember, {
            vendorId: vendor.id,
            userId: user.id,
            role: inv.role,
            permissions,
            permissionWindows,
            resourceScopes: inv.resourceScopes ?? {},
            status: 'active',
            addedBy: inv.invitedBy,
            expiresAt: inv.expiresAt ?? null,
          }),
        );
      }
      inv.status = 'accepted';
      inv.respondedAt = new Date();
      await tx.save(inv);
      await tx.save(
        tx.create(AuditLog, {
          actorId: user.id,
          actorName: me?.fullName ?? null,
          action: 'vendor_team.invitation_accepted',
          resourceType: 'vendor_team_invitation',
          resourceId: inv.id,
          resourceName: vendor.nameAr,
          details: {
            vendorId: vendor.id,
            role: inv.role,
            permissions,
            permissionWindows,
            resourceScopes: inv.resourceScopes ?? {},
            expiresAt: inv.expiresAt ?? null,
            courierId: courier?.id ?? null,
            courierCreated,
          },
        }),
      );
      return { inv, me, courier, courierCreated, teamRow, permissions };
    });

    // الإشعارات بعد الالتزام، من الفائز وحده — مرة واحدة بالظبط.
    const { inv, me, courier, courierCreated } = outcome;
    if (!accept) {
      await this.notify(
        vendor.ownerId,
        'team_invitation',
        'رُفضت دعوة انضمام',
        `رفض «${me?.fullName ?? 'العميل'}» دعوة الانضمام لفريق نشاط «${vendor.nameAr}» بدور «${roleAr(inv.role)}».`,
        {
          invitationId: inv.id,
          vendorId: vendor.id,
          senderName: me?.fullName ?? null,
        },
      );
      return this.invitationView(inv, me?.fullName ?? null, vendor.nameAr);
    }
    // قبول الدعوة غيّر صلاحيات المدعو فورًا: اقفل بثه المفتوح
    // فيعيد الاتصال والمزامنة بنطاقه الجديد (تدقيق العقد §6) —
    // قبل إشعار القبول زي باقي مسارات تغيير الصلاحيات.
    try {
      this.realtime?.closeUser(user.id, 'permissions-changed');
    } catch {
      /* */
    }
    await this.notify(
      vendor.ownerId,
      'team_invitation',
      'قُبلت دعوة انضمام',
      `قبل «${me?.fullName ?? 'العميل'}» دعوة الانضمام لنشاط «${vendor.nameAr}» بدور «${roleAr(inv.role)}» وبقى تابعًا له.`,
      {
        invitationId: inv.id,
        vendorId: vendor.id,
        senderName: me?.fullName ?? null,
      },
    );
    // R4-D407 — لا نسخة مرآة للمدعو الفاعل عن قبوله هو؛ صاحب
    // النشاط أخذ إشعار القبول فوق، والمدعو عرف بالدعوة أصلًا.
    if (
      inv.role === 'courier' &&
      (courierCreated || courier?.status === 'pending_approval')
    ) {
      await this.notifyAdmins(
        'courier',
        'طلب انضمام مسؤول توصيل جديد',
        `قبل «${me?.fullName ?? 'المندوب'}» دعوة شركة «${vendor.nameAr}» مندوبًا تابعًا لها — راجع طلبه وفعّل حسابه`,
        {
          courierId: courier?.id,
          actionKind: 'courier_approval',
          customerId: user.id,
          customerName: me?.fullName ?? null,
          userId: user.id,
        },
      );
    }
    return {
      ...this.invitationView(inv, me?.fullName ?? null, vendor.nameAr),
      courier: courier ? this.courierView(courier) : null,
    };
  }
  /** الشركة تدعو مندوبها بالاسم + الموبايل بالظبط (دعوة معلّقة لحد
   *  قبوله — مفيش إضافة مباشرة). */
  async inviteCompanyCourier(
    vendorId: string,
    user: AuthedUser,
    dto: CompanyAddCourierDto,
  ) {
    return this.inviteTeamMember(vendorId, user, {
      name: dto.name,
      phone: dto.phone,
      role: 'courier',
      permissions: dto.permissions,
      permissionWindows: dto.permissionWindows,
      expiresAt: dto.expiresAt,
    });
  }
  /** الشركة/التاجر يضبط صلاحيات موظفه/مندوبه التابع بكامل حريته
   *  ضمن جانب التاجر — admin-only مرفوضة عند الكتابة. الإشعار
   *  يوصل الموظف، ونسخته للشركة ما تتكررش لصاحبها الفاعل. */
  async setCompanyCourierPermissions(
    vendorId: string,
    user: AuthedUser,
    courierId: string,
    permissions: unknown,
    permissionWindows?: unknown,
    expiresAtInput?: unknown,
  ) {
    const { vendor, company } = await this.vendorCompanyOrThrow(vendorId, user);
    assertActivityOwnerOnly(vendor, user);
    // Tier-1 step-up: company-courier permission grant/revoke is the
    // same sensitive write as updateTeamMember/createTeamWindow —
    // a stale company-owner session must re-prove before it lands.
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    // تجميد النشاط: صلاحيات/إزالة مندوبي الشركة كتابة نشاط وقت التجميد.
    assertActivityNotFrozen(vendor);
    if (!UUID_RE.test(courierId))
      throw new NotFoundException('المندوب غير موجود');
    const courier = await this.couriers.findOne({ where: { id: courierId } });
    if (!courier || courier.companyId !== company.id)
      throw new NotFoundException('المندوب ده مش تابع لشركتك');
    const clean = this.cleanTeamPermissions(permissions);
    // Timed allow/deny windows (same rbac engine as vendor-team —
    // deny wins, [startsAt,endsAt), auto-revert at read time; no
    // second engine). undefined = preserve the courier's existing
    // windows (the company-card PATCH sends permissions only and
    // must never silently wipe a deny); an explicit list replaces
    // them, [] clears them — updateTeamMember semantics exactly.
    const cleanWindows =
      permissionWindows === undefined
        ? undefined
        : this.cleanTeamWindows(permissionWindows, user.id);
    let grantExpiresAt: Date | null | undefined;
    if (expiresAtInput !== undefined) {
      try {
        grantExpiresAt = parseGrantExpiry(expiresAtInput);
      } catch (e) {
        throw new BadRequestException((e as Error).message);
      }
    }
    // تدقيق العقد §10/§6: نفس سباق الحفظ الكامل بلا قفل — نافذة منع
    // متزامنة كانت تُمسح fail-open، والرد/التدقيق كانوا بيخفوا
    // النوافذ والحالة الفعلية. قفل استشاري على النشاط+المندوب
    // (يسلسل الإنشاء مع الدعوة) + قفل صف + تدقيق داخل المعاملة،
    // والرد يحمل permissionWindows/effective* صراحةً. الحالة
    // الدائمة تفضل active كما كانت، بس منع العضوية المؤقت يفضل
    // قافل فعليًا ويظهر في effectiveStatus بدل ما يتخفى.
    const actorName = await this.auditActorName(user.id);
    const row = await this.ds.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `team-invite:${vendor.id}:${courier.userId}`,
      ]);
      // Team-extra P2-2: recheck affiliation on the LOCKED courier
      // row inside the transaction (same advisory lock as
      // removeCompanyCourier) — a concurrent removal can no longer
      // leave/recreate team permissions for a now-free courier.
      const lockedCourier = await tx.findOne(Courier, {
        where: { id: courierId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedCourier || lockedCourier.companyId !== company.id) {
        throw new NotFoundException('المندوب ده مش تابع لشركتك');
      }
      let existing = await tx.findOne(VendorTeamMember, {
        where: { vendorId: vendor.id, userId: courier.userId },
        lock: { mode: 'pessimistic_write' },
      });
      const before = existing
        ? {
            role: existing.role,
            permissions: [...(existing.permissions ?? [])],
            status: existing.status,
            permissionWindows: visibleTeamWindows(existing),
            expiresAt: existing.expiresAt ?? null,
          }
        : null;
      if (existing) {
        // Team-extra P2-1: reactivating a row from a previous life
        // (inactive/expired, or a non-courier role) starts clean —
        // no revived delegation, scopes, windows or option toggles
        // ride along; role is courier, addedBy is the company owner.
        const reactivating =
          existing.role !== 'courier' || !teamMembershipActive(existing);
        existing.role = 'courier';
        existing.permissions = clean;
        existing.status = 'active';
        if (reactivating) {
          existing.emergencyDelegation = null;
          existing.resourceScopes = {};
          existing.addedBy = user.id;
          if (cleanWindows === undefined) existing.permissionWindows = [];
          await tx.delete(OptionToggle, {
            scope: 'employee',
            vendorId: vendor.id,
            userId: courier.userId,
          });
        }
        if (cleanWindows !== undefined)
          existing.permissionWindows = cleanWindows;
        if (grantExpiresAt !== undefined) existing.expiresAt = grantExpiresAt;
        existing = await tx.save(existing);
      } else {
        existing = await tx.save(
          tx.create(VendorTeamMember, {
            vendorId: vendor.id,
            userId: courier.userId,
            role: 'courier',
            permissions: clean,
            permissionWindows: cleanWindows ?? [],
            status: 'active',
            addedBy: user.id,
            expiresAt: grantExpiresAt ?? null,
          }),
        );
      }
      await tx.save(
        tx.create(AuditLog, {
          actorId: user.id,
          actorName,
          action: 'delivery_company.courier_permissions_set',
          resourceType: 'delivery_company',
          resourceId: company.id,
          resourceName: company.name,
          details: {
            vendorId: vendor.id,
            courierId: courier.id,
            permissions: clean,
            before,
            after: {
              role: existing.role,
              permissions: [...(existing.permissions ?? [])],
              status: existing.status,
              permissionWindows: visibleTeamWindows(existing),
              expiresAt: existing.expiresAt ?? null,
              effectivePermissions: effectiveTeamPermissions(existing),
              effectiveStatus: teamMembershipActive(existing)
                ? 'active'
                : 'inactive',
            },
          },
        }),
      );
      return existing;
    });
    try {
      this.realtime?.closeUser(courier.userId, 'permissions-changed');
    } catch {
      /* */
    }
    const windowNote =
      cleanWindows !== undefined
        ? cleanWindows.length
          ? ` ومعاها ${cleanWindows.map((w) => `${w.effect === 'deny' ? 'تعطيل' : 'تفعيل'} مؤقت لـ${w.code === null ? 'عضويتك كلها' : `صلاحية «${teamPermissionLabelAr(w.code)}»`} لحد ${w.endsAt} وبعدها يرجع زي ما كان`).join('، ')}.`
          : ' واتشالت أي مدد مؤقتة كانت عليك — رجعت للوضع الدائم.'
        : '';
    await this.notify(
      courier.userId,
      'team',
      'اتحدّثت صلاحياتك عند الشركة',
      `حدّثت شركة «${company.name}» صلاحياتك عندها: ${permissionsAr(clean)} (${grantExpiryLabelAr(row.expiresAt)}).${windowNote}`,
      {
        vendorId: vendor.id,
        merchantName: company.name,
        courierId: courier.id,
        senderName: company.name,
        actorId: user.id,
      },
    );
    return {
      courierId: courier.id,
      teamMemberId: row.id,
      permissions: clean,
      status: row.status,
      permissionWindows: visibleTeamWindows(row),
      effectivePermissions: effectiveTeamPermissions(row),
      effectiveStatus: teamMembershipActive(row) ? 'active' : 'inactive',
      expiresAt: row.expiresAt ?? null,
    };
  }
  /** الشركة تشيل مندوبها: يرجع «حر» فورًا (انتماء فاضي ظاهر)، صف
   *  فريقه عند النشاط يتشال، ويوصله إشعار. مهمة شغالة في إيده تفضل
   *  بتاعته لحد ما يخلّصها بنفس المراحل — الإزالة تسري لقدام بس،
   *  وتوصيلاته اللي فاتت تفضل في سجله وكشفه هو. */
  async removeCompanyCourier(
    vendorId: string,
    user: AuthedUser,
    courierId: string,
  ) {
    const { vendor, company } = await this.vendorCompanyOrThrow(vendorId, user);
    assertActivityOwnerOnly(vendor, user);
    // Tier-1 step-up: removal revokes affiliation + every company
    // permission/window at once — same sensitive class as setting
    // them, so a stale company-owner session must re-prove first.
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    // تجميد النشاط: صلاحيات/إزالة مندوبي الشركة كتابة نشاط وقت التجميد.
    assertActivityNotFrozen(vendor);
    if (!UUID_RE.test(courierId))
      throw new NotFoundException('المندوب غير موجود');
    const courierPre = await this.couriers.findOne({
      where: { id: courierId },
    });
    if (!courierPre || courierPre.companyId !== company.id) {
      throw new NotFoundException('المندوب ده مش تابع لشركتك');
    }
    // Team-extra P1-2/P2-2: ONE transaction under the same advisory
    // lock as setCompanyCourierPermissions/invite — affiliation
    // unlink + team row + employee option toggles + audit commit
    // together; a concurrent permission-set serialises instead of
    // recreating team permissions for a now-free courier, and a
    // crash cannot leave team permissions without affiliation.
    const actorName = await this.auditActorName(user.id);
    const { saved, courier, teamRowBefore } = await this.ds.transaction(
      async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `team-invite:${vendor.id}:${courierPre.userId}`,
        ]);
        const locked = await tx.findOne(Courier, {
          where: { id: courierId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!locked || locked.companyId !== company.id) {
          throw new NotFoundException('المندوب ده مش تابع لشركتك');
        }
        const before = await tx.findOne(VendorTeamMember, {
          where: {
            vendorId: vendor.id,
            userId: locked.userId,
            role: 'courier',
          },
          lock: { mode: 'pessimistic_write' },
        });
        locked.companyId = null;
        locked.company = null;
        locked.affiliationSource = null;
        const savedCourier = await tx.save(locked);
        await tx.delete(VendorTeamMember, {
          vendorId: vendor.id,
          userId: locked.userId,
          role: 'courier',
        });
        await tx.delete(OptionToggle, {
          scope: 'employee',
          vendorId: vendor.id,
          userId: locked.userId,
        });
        await tx.save(
          tx.create(AuditLog, {
            actorId: user.id,
            actorName,
            action: 'delivery_company.courier_removed',
            resourceType: 'delivery_company',
            resourceId: company.id,
            resourceName: company.name,
            details: {
              vendorId: vendor.id,
              courierId: locked.id,
              courierUserId: locked.userId,
              before: before
                ? {
                    role: before.role,
                    permissions: [...(before.permissions ?? [])],
                    status: before.status,
                    permissionWindows: visibleTeamWindows(before),
                    expiresAt: before.expiresAt ?? null,
                  }
                : null,
              after: null,
            },
          }),
        );
        return {
          saved: savedCourier,
          courier: locked,
          teamRowBefore: before,
        };
      },
    );
    void teamRowBefore;
    try {
      this.realtime?.closeUser(courier.userId, 'permissions-changed');
    } catch {
      /* */
    }
    await this.notify(
      courier.userId,
      'courier_company',
      'تمت إزالتك من شركة توصيل',
      `شالتك شركة «${company.name}» من مناديبها — بقيت مندوبًا حرًا، ومهامك وإشعاراتك وكشفك المنفصل زي ما هم.`,
      {
        courierId: courier.id,
        companyId: company.id,
        companyName: company.name,
        vendorId: vendor.id,
        senderName: company.name,
        actorId: user.id,
      },
    );
    // R4-D418: الإزالة قطعت الانتماء قبل الإشعار فلا مرآة — صاحب
    // الشركة يأخذ نسخته صراحةً لو الفاعل أدمن/غيره.
    if (
      company.ownerUserId &&
      company.ownerUserId !== user.id &&
      company.ownerUserId !== courier.userId
    ) {
      const _rmName = await this.auditActorName(courier.userId);
      await this.notify(
        company.ownerUserId,
        'courier_company',
        'أُزيل مندوب من شركتك',
        `أُزيل المندوب «${_rmName ?? 'مسؤول التوصيل'}» من شركة «${company.name}» — بقى مندوبًا حرًا`,
        {
          courierId: courier.id,
          companyId: company.id,
          companyName: company.name,
          vendorId: vendor.id,
          actorId: user.id,
        },
      );
    }
    return { ...this.courierView(saved), removed: true };
  }

  /** كشف حساب المندوب المنفصل وذمته (فكرة 2): توصيلاته المنفذة هو
   *  بس — أجورها مستحقاته، ونقدية COD اللي لسه بحوزته ذمته للتجار.
   *  الحر كشفه لوحده تمامًا (ما يدخلش كشف شركة، ولا كشف تاجر)؛
   *  ومندوب الشركة كشفه الشخصي نفس الشكل بانتمائه ظاهر. القراءة:
   *  المندوب نفسه، أو مالك المنصة، أو صاحب شركته، أو موظف منصة
   *  منحه المالك couriers.manage أو subscriptions.manage (أحمد
   *  2026-12-15: يقدر يفوّض أي حاجة لموظفينه). المقيّد بنطاق نشاط
   *  لا يقرأ كشف مندوب منصة — الكود لازم يكون بلا نطاق، والفيتو
   *  المؤقت (option toggle) يسري عبر effectivePermissions. */
  async courierStatement(
    courierId: string,
    user: AuthedUser,
    from: string | null,
    to: string | null,
  ) {
    if (!UUID_RE.test(courierId))
      throw new NotFoundException('المندوب غير موجود');
    const courier = await this.couriers.findOne({ where: { id: courierId } });
    if (!courier) throw new NotFoundException('المندوب غير موجود');
    const me = await this.users.findOne({ where: { id: user.id } });
    let allowed = courier.userId === user.id || me?.role === 'admin';
    if (!allowed && courier.companyId) {
      const company = await this.companies.findOne({
        where: { id: courier.companyId },
      });
      allowed = !!company && company.ownerUserId === user.id;
    }
    if (!allowed) {
      // Delegated platform staff (unscoped only): a vendor-scoped
      // holder of subscriptions.manage must not read every
      // courier's cash position. effectivePermissions is already
      // toggle-veto filtered, so a disabled code opens nothing.
      const eff = await effectivePermissions(this.ds, user);
      allowed =
        !eff.scopeVendorId &&
        (eff.permissions.includes('*') ||
          eff.permissions.includes('couriers.manage') ||
          eff.permissions.includes('subscriptions.manage'));
    }
    if (!allowed)
      throw new ForbiddenException(
        'كشف المندوب له ولمالك المنصة وصاحب شركته أو من منحه المالك صلاحية المندوبين/الاشتراكات بس',
      );
    if (
      (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) ||
      (to && !/^\d{4}-\d{2}-\d{2}$/.test(to))
    ) {
      throw new BadRequestException(
        'تاريخ البدء والنهاية لازم يكونا بصيغة YYYY-MM-DD',
      );
    }
    if (from && to && from > to)
      throw new BadRequestException(
        'تاريخ البدء لازم يكون قبل تاريخ النهاية أو يساويها',
      );
    const deliveries = (
      await this.deliveries.find({
        where: { courierId: courier.id, status: 'delivered' },
      })
    ).filter((d) => !!d.deliveredAt);
    const orderIds = [
      ...new Set(
        deliveries.flatMap((d) => [d.orderId, ...(d.groupOrderIds ?? [])]),
      ),
    ];
    const orders = orderIds.length
      ? await this.ds
          .getRepository(Order)
          .find({ where: orderIds.map((id) => ({ id })) })
      : [];
    const orderById = new Map(orders.map((o) => [o.id, o]));
    const vendorIds = [
      ...new Set(orders.map((o) => o.vendorId).filter((x): x is string => !!x)),
    ];
    const vendors = vendorIds.length
      ? await this.vendors.find({
          where: vendorIds.map((id: string) => ({ id })),
        })
      : [];
    const vendorNameById = new Map(vendors.map((v) => [v.id, v.nameAr]));
    const owner = await this.users.findOne({ where: { id: courier.userId } });
    const statement = computeCourierStatement(
      deliveries.map((d) => {
        const anchor = orderById.get(d.orderId);
        // مهمة مجموعة: نقدية COD بحوزته هي مجموع طلبات المجموعة اللي
        // لسه pending_cod (مال كل تاجر فيها)، والأجر أجر المهمة الواحدة.
        const group = (d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId])
          .map((id) => orderById.get(id))
          .filter((o): o is Order => !!o);
        const cashHeldTotal = group.reduce(
          (sum, o) => sum + courierCashHeldForOrder(o),
          0,
        );
        return {
          deliveryId: d.id,
          orderId: d.orderId,
          orderNumber: anchor?.orderNumber ?? null,
          vendorId: anchor?.vendorId ?? null,
          vendorName: anchor?.vendorId
            ? (vendorNameById.get(anchor.vendorId) ?? null)
            : null,
          // P2-5: نفس رجوع الأجرة القديمة الصفر لأجرة الطلب.
          fee: effectiveDeliveryFee(
            d.fee,
            anchor?.cashOnDeliveryFee,
            anchor?.deliveryFee,
          ),
          deliveredAt: d.deliveredAt!,
          orderPaymentStatus:
            cashHeldTotal > 0 ? 'pending_cod' : (anchor?.paymentStatus ?? null),
          orderTotal: cashHeldTotal,
        };
      }),
      { from, to },
    );
    const view = this.courierView(courier);
    return {
      courier: {
        id: courier.id,
        userId: courier.userId,
        name: owner?.fullName ?? '',
        status: courier.status,
        companyId: courier.companyId ?? null,
        company: view.company,
        affiliationLabel: view.affiliationLabel,
        affiliationSource: courier.affiliationSource ?? null,
        freelance: !courier.companyId && !view.company,
      },
      from,
      to,
      rows: statement.rows,
      totals: statement.totals,
    };
  }

  /** كشف المندوب لنفسه (GET /couriers/me/statement). */
  async myCourierStatement(
    userId: string,
    from: string | null,
    to: string | null,
  ) {
    const courier = await this.couriers.findOne({ where: { userId } });
    if (!courier) throw new NotFoundException('ملف المندوب غير موجود');
    return this.courierStatement(
      courier.id,
      { id: userId } as AuthedUser,
      from,
      to,
    );
  }
  listCouriers(status?: string) {
    return this.couriers.find({
      where: status ? { status: status as Courier['status'] } : {},
      order: { createdAt: 'DESC' },
    });
  }
  /** Admin list enriched with the courier's account name/phone (couriers
   *  have no name column of their own — the name lives on the User).
   *  Availability here is the EFFECTIVE value (see effectiveAvailability)
   *  — the same single truth the vendor's free-courier list uses — and
   *  live location (lat/lng/lastLocationAt) is included when known. */
  async listCouriersEnriched(status?: string) {
    const list = await this.listCouriers(status);
    const eff = await this.effectiveAvailability(list);
    const users = list.length
      ? await this.users.find({ where: list.map((c) => ({ id: c.userId })) })
      : [];
    const byId: Record<string, (typeof users)[number]> = {};
    users.forEach((u) => {
      byId[u.id] = u;
    });
    return list.map((c) => ({
      ...this.courierView(c),
      availability: eff.get(c.id)?.availability ?? c.availability,
      hasActiveDelivery: eff.get(c.id)?.hasActiveDelivery ?? false,
      name: byId[c.userId]?.fullName ?? '',
      email: byId[c.userId]?.email ?? null,
      phone: byId[c.userId]?.phone ?? null,
    }));
  }
  async setCourierStatus(
    id: string,
    status: Courier['status'],
    adminId: string,
    sid?: string | null,
  ) {
    await assertStepUpFor(this.ds, adminId, sid ?? null); // Tier-1: courier approve/reject/suspend
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المندوب غير موجود');
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('المندوب غير موجود');
    // حماية التسلسل: موظف ممنوح couriers.approve لا يوقف/يرفض
    // حساب توصيل مديره (نفس قاعدة حذف حساب المدير).
    if (await isManagerOf(this.ds, adminId, c.userId)) {
      throw new ForbiddenException(
        'ممنوع تتصرف في حساب توصيل مديرك — حماية التسلسل',
      );
    }
    await assertNotSelfDealing(
      this.ds,
      { id: adminId } as AuthedUser,
      c.userId,
    );
    // Fix round 18 (B-03): the transition matters, not just the target.
    // An unsuspend (suspended -> approved) is a RESUMPTION, not a new
    // approval — it must not re-send «تم اعتماد حساب التوصيل» nor
    // re-promote the role (the courier was already approved once).
    const prevStatus = c.status;
    // P2-4: رفض مندوب معتمد أثناء مهمة نشطة كان يمرّ بلا حرّاس —
    // يكمل المراحل ويحصّل COD وهو مرفوض وGPS ممنوع عنه. الرفض
    // يستنى إنهاء المهمة أو إعادة إسنادها (زي الحذف). الإيقاف
    // المؤقت يفضل مسموحًا: الموقوف ينهي مهمته النشطة وGPS شغال له.
    if (status === 'rejected' && prevStatus !== 'rejected') {
      const liveJob = await this.deliveries.findOne({
        where: [
          { courierId: id, status: 'accepted' },
          { courierId: id, status: 'picked_up' },
          { courierId: id, status: 'on_way' },
        ],
      });
      if (liveJob) {
        throw new ConflictException(
          'المندوب عنده مهمة توصيل جارية — أعد إسنادها أو استنى تسليمها قبل رفض حسابه، أو أوقفه مؤقتًا',
        );
      }
    }
    c.status = status;
    // R4-D454 (train 22): a courier status transition is a RECURRING
    // stage (approve -> suspend -> unsuspend returns to 'approved'),
    // so entity+stage identity would suppress the company mirror of
    // the unsuspend as a duplicate of the original approval mirror.
    // Each transition instance carries its own eventId; the explicit
    // courier row and its company mirror share it, later cycles differ.
    const courierEventId = `courier-status-${randomUUID()}`;
    await this.couriers.save(c);
    // P1-3/P2-4: عرض قائم على مندوب اترفض/اتوقف يرجع للمجمّع
    // فورًا — ما يفضلش محبوسًا عنده لحد انتهاء المهلة.
    if (status === 'rejected' || status === 'suspended') {
      await this.deliveries.update(
        { courierId: id, status: 'pending' },
        { courierId: null },
      );
    }
    await this.audit.save(
      this.audit.create({
        actorId: adminId,
        action: `courier.${status}`,
        resourceType: 'courier',
        resourceId: id,
      }),
    );
    // Phase 3 (mirrors the vendor promotion in Phase 2): approving a courier
    // promotes his account from customer to courier so he gains
    // deliveries.accept / deliveries.update_status. Admins, vendors and
    // custom-role staff are never touched.
    if (status === 'approved' && prevStatus !== 'suspended') {
      const u = await this.users.findOne({ where: { id: c.userId } });
      if (u && u.role === 'customer' && !u.customRoleId) {
        u.role = 'courier';
        await this.users.save(u);
        await this.audit.save(
          this.audit.create({
            actorId: adminId,
            action: 'user.promoted_to_courier',
            resourceType: 'user',
            resourceId: u.id,
            details: { courierId: c.id },
          }),
        );
      }
      // Finish-line onboarding: the approval note must not promise
      // open tasks to a courier whose delivery profile is still
      // empty (no vehicle / no coverage areas) — his pool stays gated
      // until he completes «بيانات التوصيل»; say so plainly instead.
      // F32: via notify() — adds sender 'مالك المنصة' + best-effort push.
      await this.notify(
        c.userId,
        'courier',
        'تم اعتماد حساب التوصيل',
        courierProfileIncomplete(c)
          ? 'اعتمد مالك المنصة حساب التوصيل الخاص بك — أكمل بيانات التوصيل (وسيلة النقل ومناطق التغطية) من صفحة «بيانات التوصيل» لتظهر لك مهام التوصيل.'
          : 'اعتمد مالك المنصة حساب التوصيل الخاص بك — مهام التوصيل مفتوحة لك الآن.',
        { courierId: c.id, senderName: 'مالك المنصة', eventId: courierEventId },
      );
    }
    // Fix round 18 (B-03): suspending notifies the courier (mirrors the
    // approve notification; same type/data shape). The status alone
    // gates everything — availableCouriers excludes non-approved and
    // updateLocation 403s non-approved — so the role is NOT demoted.
    if (status === 'suspended') {
      // F32: via notify() — adds sender 'مالك المنصة' + best-effort push.
      await this.notify(
        c.userId,
        'courier',
        'تم إيقاف حساب التوصيل مؤقتًا',
        'أوقف مالك المنصة حساب التوصيل الخاص بك مؤقتًا — لن تصلك مهام جديدة حتى يعيد تفعيله.',
        { courierId: c.id, senderName: 'مالك المنصة', eventId: courierEventId },
      );
    }
    // R4-D415: الرفض وفك الإيقاف كانا صامتين — المندوب يعرف،
    // وشركته تأخذ مرآة نوع courier (انتماؤه باقٍ في الحالتين).
    if (status === 'rejected' && prevStatus !== 'rejected') {
      await this.notify(
        c.userId,
        'courier',
        'لم يُعتمد حساب التوصيل',
        'راجع مالك المنصة طلب انضمامك كمسؤول توصيل ولم يعتمده — تواصل مع الإدارة لو عندك استفسار.',
        { courierId: c.id, senderName: 'مالك المنصة', eventId: courierEventId },
      );
    }
    if (status === 'approved' && prevStatus === 'suspended') {
      await this.notify(
        c.userId,
        'courier',
        'اتفعّل حساب التوصيل من جديد',
        'فكّ مالك المنصة إيقاف حساب التوصيل الخاص بك — مهام التوصيل مفتوحة لك من جديد.',
        { courierId: c.id, senderName: 'مالك المنصة', eventId: courierEventId },
      );
    }
    return this.courierView(c);
  }
  /** Fix round 18 (B-03, D-ROL-8) — suspend a courier. 409 when already
   *  suspended, or when never approved (pending/rejected: the correct
   *  action there is reject, not suspend). The HTTP route is the only
   *  caller of the 409 checks; the grants user-suspend path keeps
   *  calling setCourierStatus directly (no 409 there). */
  async suspendCourier(id: string, adminId: string, sid?: string | null) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المندوب غير موجود');
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('المندوب غير موجود');
    await assertNotSelfDealing(
      this.ds,
      { id: adminId } as AuthedUser,
      c.userId,
    );
    if (c.status === 'suspended')
      throw new ConflictException('المندوب موقوف أصلًا');
    if (c.status === 'pending_approval' || c.status === 'rejected')
      throw new ConflictException('المندوب ده عمره ما اتعتمد');
    return this.setCourierStatus(id, 'suspended', adminId, sid);
  }
  /** Fix round 18 (B-03, D-ROL-8) — resume a suspended courier. 409
   *  when not currently suspended. The approval notification is NOT
   *  re-sent (see setCourierStatus: suspended -> approved skips it). */
  async unsuspendCourier(id: string, adminId: string, sid?: string | null) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المندوب غير موجود');
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('المندوب غير موجود');
    await assertNotSelfDealing(
      this.ds,
      { id: adminId } as AuthedUser,
      c.userId,
    );
    if (c.status !== 'suspended')
      throw new ConflictException('المندوب مش موقوف أصلًا');
    return this.setCourierStatus(id, 'approved', adminId, sid);
  }
  /** Owner hard-delete of a courier (Ahmed 2026-11-28: the owner can
   *  delete ANYTHING). Removes the courier record; his past deliveries
   *  keep their history but lose the courier link (courierId → null)
   *  so no delivery points at a deleted courier. The USER account
   *  stays (roles are not exclusive: the person remains a customer);
   *  if the user was promoted to role 'courier' by this record alone,
   *  the role falls back to 'customer'. */
  async deleteCourier(id: string, admin: AuthedUser) {
    // R64 (D4) — حذف مسؤول التوصيل للمالك وحده (DB role أول سطر؛
    // كان يعتمد على إذن المسار فقط).
    await this.assertOwner(admin, 'couriers.delete');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المندوب غير موجود');
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('المندوب غير موجود');
    // R64 (D0) — الحساب المرتبط محمي؟ (حساب أحمد 01000000004
    // مسؤول توصيل — لا يُحذف سجله أبدًا).
    if (await isManagerOf(this.ds, admin.id, c.userId)) {
      throw new ForbiddenException(
        'ممنوع تمسح حساب توصيل مديرك — حماية التسلسل',
      );
    }
    await assertNotSelfDealing(this.ds, admin, c.userId);
    const linkedUser = await this.users.findOne({ where: { id: c.userId } });
    if (linkedUser && isProtectedUser(linkedUser, admin.id)) {
      throw new ForbiddenException(PROTECTED_ACCOUNT_MESSAGE);
    }
    const userId = c.userId;
    const _delCompanyId = c.companyId ?? null;
    // Gap-ops D: deleting a courier mid-job stranded the job
    // (accepted/on_way with courierId null — nobody could advance
    // or apologize it) and nulled his whole delivered history.
    // Refuse while a job is live; the owner reassigns/apologizes
    // first. A pending offer is fine to unlink (back to pool).
    const liveJob = await this.deliveries.findOne({
      where: [
        { courierId: id, status: 'accepted' },
        { courierId: id, status: 'picked_up' },
        { courierId: id, status: 'on_way' },
      ],
    });
    if (liveJob) {
      throw new ConflictException(
        'المندوب عنده مهمة توصيل جارية — أعد إسنادها أو استنى تسليمها قبل حذف حسابه',
      );
    }
    // Preserve history: backfill accept-time snapshots (legacy rows)
    // before unlinking, so delivered rows keep his name + company
    // for billing/display after the record is gone.
    await this.deliveries.update(
      { courierId: id, courierNameSnapshot: IsNull() },
      { courierNameSnapshot: linkedUser?.fullName ?? null },
    );
    await this.deliveries.update(
      { courierId: id, companyIdSnapshot: IsNull(), status: 'delivered' },
      {
        companyIdSnapshot: c.companyId ?? null,
        companyNameSnapshot: c.company ?? null,
      },
    );
    await this.deliveries.update({ courierId: id }, { courierId: null });
    await this.couriers.remove(c);
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'courier.deleted',
        resourceType: 'courier',
        resourceId: id,
      }),
    );
    const u = await this.users.findOne({ where: { id: userId } });
    if (u && u.role === 'courier' && !u.customRoleId) {
      const remaining = await this.couriers.count({ where: { userId } });
      if (remaining === 0) {
        u.role = 'customer';
        await this.users.save(u);
      }
    }
    // F32: via notify() — adds sender 'مالك المنصة' + best-effort push.
    await this.notify(
      userId,
      'courier',
      'تم حذف حساب التوصيل',
      'حذف مالك المنصة حساب التوصيل الخاص بك نهائيًا.',
      { courierId: id, senderName: 'مالك المنصة' },
    );
    // R4-D418: حذف مندوب شركة يقطع المرآة — شركته تُشعَر صراحةً.
    if (_delCompanyId) {
      const _delCompany = await this.companies.findOne({
        where: { id: _delCompanyId },
      });
      if (
        _delCompany?.ownerUserId &&
        _delCompany.ownerUserId !== userId &&
        _delCompany.ownerUserId !== admin.id
      ) {
        await this.notify(
          _delCompany.ownerUserId,
          'courier',
          'اتحذف مندوب من شركتك',
          `حذف مالك المنصة حساب مندوب تابع لشركة «${_delCompany.name}» نهائيًا.`,
          {
            courierId: id,
            companyId: _delCompany.id,
            senderName: 'مالك المنصة',
            actorId: admin.id,
          },
        );
      }
    }
    return { deleted: true, courierId: id };
  }
  async setAvailability(userId: string, availability: 'available' | 'busy') {
    if (availability !== 'available' && availability !== 'busy') {
      throw new BadRequestException('حالة التوفر لازم تكون متاح أو مشغول');
    }
    const c = await this.couriers.findOne({ where: { userId } });
    if (!c) throw new NotFoundException('ملف المندوب غير موجود');
    if (c.status !== 'approved')
      throw new ForbiddenException(
        'حساب التوصيل مش معتمد أو موقوف — ما تقدرش تغيّر حالة التوفر',
      );
    // B03 COU-003: backend authoritative — an active delivery means
    // busy; 'available' is rejected, never queued or stored.
    if (availability === 'available') {
      const eff = await this.effectiveAvailability([c]);
      if (eff.get(c.id)?.hasActiveDelivery) {
        throw new ConflictException(
          'عندك توصيلة شغالة دلوقتي — حالتك مشغول لحد ما تخلّصها',
        );
      }
    }
    c.availability = availability;
    c.availabilitySource = 'manual';
    // GEO-EXTRA P2-1: going off duty clears the live position —
    // last-known (possibly home) must not linger for vendors.
    if (availability === 'busy') {
      c.lat = null;
      c.lng = null;
      c.lastLocationAt = null;
    }
    const saved = await this.couriers.save(c);
    await this.audit.save(
      this.audit.create({
        actorId: userId,
        action: 'courier.availability_changed',
        resourceType: 'courier',
        resourceId: c.id,
        details: { availability, self: true },
      }),
    );
    return this.courierView(saved);
  }
  /** Fix round 18 (B-07, A-05) — the OWNER sets a courier's availability
   *  by courier id (the only route before this was the courier's own
   *  PATCH /couriers/me/availability). Same manual semantics as
   *  setAvailability (never auto-healed), audited with the admin id. */
  async setAvailabilityByCourierId(
    id: string,
    availability: 'available' | 'busy',
    adminId: string,
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المندوب غير موجود');
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('المندوب غير موجود');
    if (availability === 'available') {
      const eff = await this.effectiveAvailability([c]);
      if (eff.get(c.id)?.hasActiveDelivery) {
        throw new ConflictException(
          'المندوب عنده توصيلة شغالة — حالته مشغول لحد ما يخلّصها',
        );
      }
    }
    c.availability = availability;
    c.availabilitySource = 'manual';
    if (availability === 'busy') {
      c.lat = null;
      c.lng = null;
      c.lastLocationAt = null;
    }
    const saved = await this.couriers.save(c);
    await this.audit.save(
      this.audit.create({
        actorId: adminId,
        action: 'courier.availability_changed',
        resourceType: 'courier',
        resourceId: id,
        details: { availability },
      }),
    );
    return this.courierView(saved);
  }
  /** D7 — courier posts his live position (free browser geolocation API:
   *  no key, no card). Auth: the courier himself (userId from the JWT).
   *  Stored on the courier row and surfaced in the available-couriers
   *  and team lists so the vendor sees the nearest courier. */
  async updateLocation(
    userId: string,
    lat: number,
    lng: number,
    accuracy?: number,
  ) {
    const c = await this.couriers.findOne({ where: { userId } });
    if (!c) throw new NotFoundException('ملف المندوب غير موجود');
    if (c.status !== 'approved') {
      // جولة 1 فريق 5 (مندوب حر): الإيقاف يمنع المهام الجديدة، لكن
      // المندوب الموقوف أثناء مهمة جارية يقدر ينهيها (setDeliveryStatus
      // لا يمنعه) — فمنع GPS عنه كان يكسر تتبع العميل وإشعار القرب
      // ويخالف إلزام الموقع طول التوصيل. الموقوف صاحب مهمة نشطة
      // (accepted/picked_up/on_way) يبث موقعه لإنهائها بس؛ بلا مهمة
      // نشطة يفضل 403 زي أي غير معتمد.
      const active =
        c.status === 'suspended'
          ? await this.deliveries.findOne({
              where: [
                { courierId: c.id, status: 'accepted' },
                { courierId: c.id, status: 'picked_up' },
                { courierId: c.id, status: 'on_way' },
              ],
            })
          : null;
      if (!active) throw new ForbiddenException('المندوب لسه مش معتمد');
    }
    // GEO-EXTRA P2-1: broadcast only while on duty — effectively
    // available, or carrying an active delivery. A manually-busy
    // (off-duty) courier with no job may not keep streaming (and
    // may not fake proximity / trigger the nearby notice).
    const eff = await this.effectiveAvailability([c]);
    const effRow = eff.get(c.id);
    if (effRow?.availability !== 'available' && !effRow?.hasActiveDelivery) {
      throw new ForbiddenException(
        'الموقع الحي بيتبعت وانت متاح أو في مهمة توصيل بس — فعّل حالتك «متاح» الأول',
      );
    }
    if (accuracy != null && accuracy > 1000) {
      throw new BadRequestException(
        'دقة الموقع ضعيفة جدًا — فعّل GPS وانتظر إشارة أدق وحاول تاني',
      );
    }
    const nowMs = Date.now();
    const prevAt = c.lastLocationAt
      ? new Date(c.lastLocationAt).getTime()
      : null;
    // Rate bound: the client throttles to 20 s; anything inside
    // 5 s is coalesced (current view returned, no write, no
    // nearby-notice scan) instead of amplifying DB writes.
    if (prevAt !== null && nowMs - prevAt < 5000) {
      return this.courierView(c);
    }
    // Plausibility: an impossible jump from the last accepted fix
    // (>200 km/h sustained, >2 km, inside 10 minutes) is refused —
    // teleporting next to the vendor/customer no longer tops the
    // nearest list or fires «المندوب قرب منك».
    if (
      prevAt !== null &&
      c.lat != null &&
      c.lng != null &&
      nowMs - prevAt < 10 * 60 * 1000
    ) {
      const jumpKm = haversineKm(Number(c.lat), Number(c.lng), lat, lng);
      const hours = Math.max((nowMs - prevAt) / 3600000, 1 / 3600);
      if (jumpKm > 2 && jumpKm / hours > 200) {
        throw new BadRequestException(
          'الموقع الجديد بعيد جدًا عن آخر موقع معروف في وقت قصير — تأكد من GPS وحاول تاني',
        );
      }
    }
    c.lat = lat;
    c.lng = lng;
    c.lastLocationAt = new Date();
    const saved = await this.couriers.save(c);
    // تنبيه «المندوب قرب منك» (فكرة 8) — بعد حفظ الموقع الحي مباشرة.
    // الفحص معزول الفشل تمامًا (انظر maybeNotifyCourierNearby) فلا
    // يُسقِط تحديث الموقع أبدًا مهما حصل في الإشعار.
    await this.maybeNotifyCourierNearby(saved, lat, lng);
    return this.courierView(saved);
  }
  /** تنبيه «المندوب قرب منك» (فكرة 8 من better-features-PROPOSAL.md) —
   *  يُستدعى بعد كل تحديث موقع حي للمندوب، ويُبقي الإشعار مرة واحدة
   *  بس لكل مهمة توصيل:
   *  - النافذة: مهمة بحالة picked_up/on_way فقط — المندوب استلم
   *    الطلب فعلًا وفي طريقه للعميل. مهمة accepted لسه ما اتحركتش
   *    (المندوب قد يكون قريبًا من بيت العميل بالصدفة وهو لسه عند
   *    التاجر)، وpending بلا مندوب أصلًا.
   *  - المسافة: هافرساين بين الموقع الحي المُرسل الآن وبين إحداثيات
   *    التوصيل المخزنة على الطلب؛ الحد COURIER_NEARBY_KM (1 كم ≈
   *    3 دقائق بسرعة المدينة). بلا إحداثيات على الطلب: لا فحص ولا
   *    إشعار — لا يُخترع قرب من عنوان نصي.
   *  - مرة-واحدة: علَم Delivery.courierNearbyNotifiedAt يُحجز ذرّيًا
   *    (UPDATE بشرط IS NULL) قبل الإرسال — تحديثان متزامنان يعبران
   *    الحد لا يرسلان إلا مرة واحدة، وكل تحديث لاحق يرى العلَم
   *    فيتخطى المهمة.
   *  - الإرسال: جرس + push واحد عبر notify (وسم order-<id> ووجهة
   *    الطلب) — R4-D447 حذف الـpush الثاني المكرر بوسم مختلف.
   *  - عزل الفشل: أي استثناء في هذا المسار كله يُبتلع هنا؛ تحديث
   *    الموقع الحي نفسه لا يتأثر أبدًا بالإشعار.
   *  - مهمة المجموعة القريبة (groupOrderIds): مشوار واحد لعنوان
   *    واحد، فإشعار واحد بالطلب الأساسي (anchor) يكفي العميل بدل
   *    إشعار لكل طلب في المجموعة. */
  private async maybeNotifyCourierNearby(
    c: Courier,
    lat: number,
    lng: number,
  ): Promise<void> {
    try {
      const jobs = await this.deliveries.find({
        where: [
          { courierId: c.id, status: 'picked_up' },
          { courierId: c.id, status: 'on_way' },
        ],
      });
      if (!jobs.length) return;
      const ordersRepo = this.ds.getRepository(Order);
      for (const d of jobs) {
        if (d.courierNearbyNotifiedAt) continue; // أُرسل من قبل — مرة واحدة بس
        const order = await ordersRepo.findOne({ where: { id: d.orderId } });
        if (!order) continue;
        const check = courierNearDestination(
          lat,
          lng,
          numCoord(order.deliveryLat),
          numCoord(order.deliveryLng),
        );
        if (!check || !check.near) continue;
        // حجز ذرّي للعلَم قبل الإرسال: الفائز الوحيد يكمل.
        const claimed = await this.deliveries.update(
          { id: d.id, courierNearbyNotifiedAt: IsNull() },
          { courierNearbyNotifiedAt: new Date() },
        );
        if ((claimed.affected ?? 0) !== 1) continue;
        const vendor = order.vendorId
          ? await this.vendors
              .findOne({ where: { id: order.vendorId } })
              .catch(() => null)
          : null;
        const titleAr = 'المندوب قرب منك';
        const bodyAr = `المندوب على بعد حوالي ${etaMinutesAr(check.etaMinutes)} من مكان التوصيل — جهّز نفسك لاستلام طلبك رقم ${order.orderNumber}.`;
        await this.notify(order.userId, 'courier_nearby', titleAr, bodyAr, {
          orderId: order.id,
          orderNumber: order.orderNumber,
          deliveryId: d.id,
          courierId: c.id,
          customerId: order.userId,
          merchantName: vendor?.nameAr ?? null,
          vendorId: order.vendorId,
        });
        // R4-D447: لا push ثانٍ هنا — notify() أعلاه يرسل الـpush
        // أصلًا بوسم order-<id> ووجهة الطلب؛ الثاني بوسم مختلف كان
        // يصل العميل إشعارين متطابقين لا يدمجهما المتصفح. العقد
        // القائم (مرة واحدة لكل مهمة بعلم courierNearbyNotifiedAt)
        // كما هو: مهمة/حالة جديدة بعلم جديد تُشعِر من جديد.
      }
    } catch {
      /* عزل كامل: الإشعار لا يُسقِط تحديث الموقع أبدًا */
    }
  }
  async myCourier(userId: string) {
    const c = await this.couriers.findOne({ where: { userId } });
    if (!c) return null;
    const eff = await this.effectiveAvailability([c]);
    return {
      ...this.courierView(c),
      availability: eff.get(c.id)?.availability ?? c.availability,
      hasActiveDelivery: eff.get(c.id)?.hasActiveDelivery ?? false,
    };
  }
  /** Fix round 15 (R-38, BD-4): GET /couriers/me/location — the read
   *  twin of POST /couriers/me/location (which was the only half
   *  shipped: the UI polled the GET and got 404). Returns the
   *  courier's last reported position, or a documented EMPTY state
   *  (hasLocation: false, nulls) when he never reported one or has no
   *  courier profile at all — the UI renders «no location yet»
   *  instead of an error. Never 404s. */
  async myLocation(userId: string) {
    const c = await this.couriers.findOne({ where: { userId } });
    if (!c)
      return {
        courierId: null,
        lat: null,
        lng: null,
        lastLocationAt: null,
        hasLocation: false,
      };
    const has = c.lat != null && c.lng != null;
    return {
      courierId: c.id,
      lat: has ? Number(c.lat) : null,
      lng: has ? Number(c.lng) : null,
      lastLocationAt: c.lastLocationAt ?? null,
      hasLocation: has,
    };
  }

  // ---- subscriptions ----
  /** R35 (P1-6, D-06) — subscription tiers live in the DB now
   *  (AppConfig key `subscription_tiers`), editable from the owner
   *  panel (GET/PATCH /subscriptions/tiers). This constant is ONLY the
   *  seed used to populate that row on first read — it is NEVER read
   *  as truth afterwards, so an owner price change can no longer be
   *  silently bypassed for the next new vendor (the old static map
   *  was the single source and `tierPlanFor` matched on it).
   *  Shape: one row per (category slug, size); `size` is the D-06
   *  size dimension — optional, default 'standard' (vendors carry no
   *  size; a size variant is an owner-created tier for a category).
   *  Amounts are the values the app has always used as the category
   *  default (CATS_SEED `tier`): sports 600, restaurants 500, doctors
   *  400, mobiles/pharmacy 350, fashion/grocery/edu/transport/shops
   *  300, estate 450, cars 400, jobs 200, home-services 250, events
   *  500, classifieds 100, government/news 0 (informational sections
   *  — no subscription). Owner-set terms (PATCH /vendors/:id/terms)
   *  always win and are never overwritten. */
  static readonly SUBSCRIPTION_TIERS_KEY = 'subscription_tiers';
  static readonly DEFAULT_TIER_SIZE = 'standard';
  /** R35 — the DB tier rows (AppConfig `subscription_tiers` value). */
  static readonly DEFAULT_SUBSCRIPTION_TIERS: {
    category: string;
    size: string;
    amount: number;
  }[] = [
    { category: 'sports', size: 'standard', amount: 600 },
    { category: 'restaurants', size: 'standard', amount: 500 },
    { category: 'fashion', size: 'standard', amount: 300 },
    { category: 'mobiles', size: 'standard', amount: 350 },
    { category: 'doctors', size: 'standard', amount: 400 },
    { category: 'pharmacies', size: 'standard', amount: 350 },
    { category: 'supermarkets', size: 'standard', amount: 300 },
    { category: 'real-estate', size: 'standard', amount: 450 },
    { category: 'cars', size: 'standard', amount: 400 },
    { category: 'jobs', size: 'standard', amount: 200 },
    { category: 'education', size: 'standard', amount: 300 },
    { category: 'home-services', size: 'standard', amount: 250 },
    { category: 'events', size: 'standard', amount: 500 },
    { category: 'transport', size: 'standard', amount: 300 },
    { category: 'shops', size: 'standard', amount: 300 },
    { category: 'government', size: 'standard', amount: 0 },
    { category: 'classifieds', size: 'standard', amount: 100 },
    { category: 'news', size: 'standard', amount: 0 },
  ];
  /** In-process tier cache (5 min TTL, invalidated on PATCH): the
   *  tiers are read on the subscribers hot path (heal probe), so a
   *  short cache keeps that read at one round trip. */
  private tiersCache: {
    at: number;
    tiers: { category: string; size: string; amount: number }[];
  } | null = null;
  /** Phase6 Team C: cross-instance invalidation hook (main.ts bus
   *  subscriber) — next getCategoryTiers re-reads the DB row. */
  clearTiersCache(): void {
    this.tiersCache = null;
  }

  /** R35 (P1-6) — the tier table from the DB, seeded from
   *  DEFAULT_SUBSCRIPTION_TIERS on first read. Never falls back to
   *  the constant except to seed the row. */
  async getCategoryTiers(
    tx?: TermsTx,
  ): Promise<{ category: string; size: string; amount: number }[]> {
    if (this.tiersCache && Date.now() - this.tiersCache.at < 5 * 60 * 1000)
      return this.tiersCache.tiers;
    const config = tx ? tx.mgr.getRepository(AppConfig) : this.config;
    const readRow = (repo: Repository<AppConfig>) =>
      repo
        .findOne({ where: { key: PeopleService.SUBSCRIPTION_TIERS_KEY } })
        .catch(() => null);
    const row = tx
      ? await this.termsSavepoint(tx, (t) =>
          readRow(t.mgr.getRepository(AppConfig)),
        )
      : await readRow(config);
    let tiers: { category: string; size: string; amount: number }[] | null =
      null;
    if (row && Array.isArray(row.value)) {
      tiers = (row.value as unknown[])
        .map((t) => recordOf(t))
        .filter(
          (t): t is Record<string, unknown> =>
            !!t &&
            typeof t.category === 'string' &&
            Number.isFinite(Number(t.amount)),
        )
        .map((t) => ({
          category: t.category as string,
          size: scalarString(t.size || PeopleService.DEFAULT_TIER_SIZE),
          amount: Number(t.amount),
        }));
    }
    if (!tiers) {
      tiers = PeopleService.DEFAULT_SUBSCRIPTION_TIERS.map((t) => ({ ...t }));
      // R4-D440: داخل معاملة قائمة لا نزرع صف الإعدادات — فشل إدراج
      // متزامن كان سيُجهض المعاملة كلها؛ أول نداء بلا معاملة يزرعه.
      if (!tx)
        await config
          .save(
            config.create({
              key: PeopleService.SUBSCRIPTION_TIERS_KEY,
              value: tiers,
              description:
                'Monthly subscription tiers by category + size (EGP/month). Owner-editable; 0 = no subscription.',
            }),
          )
          .catch(() => null);
    }
    this.tiersCache = { at: Date.now(), tiers };
    return tiers;
  }
  /** Owner-configurable subscription grace period (2026-12-08): days
   *  after the 1st before a vendor owing only the current month is
   *  suspended. Reads app_config `subscription_grace_days` ({days});
   *  absent/invalid/unreadable → the 7-day default. Never throws —
   *  the daily job must never die over a settings read. */
  // مهلة دفع الاشتراك التي يحددها المالك (أيام بعد أول الشهر) — الافتراضي 7.
  async subscriptionGraceDays(): Promise<number> {
    try {
      const row = await this.config
        .findOne({ where: { key: SUBSCRIPTION_GRACE_DAYS_KEY } })
        .catch(() => null);
      return subscriptionGraceDaysOf(row?.value);
    } catch {
      return DEFAULT_SUBSCRIPTION_GRACE_DAYS;
    }
  }
  /** R35 (P1-6) — owner replaces the tier table (validated by the
   *  controller + setCategoryTiers below). Existing subscriptions
   *  keep their plans; only NEW vendors resolve against the new
   *  table, and price history (D-17) protects past unpaid months. */
  async setCategoryTiers(
    tiers: { category: string; size?: string; amount: number }[],
    admin: AuthedUser,
  ) {
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    const cats: Category[] = await this.vendors.manager
      .getRepository(Category)
      .find()
      .catch(() => [] as Category[]);
    const knownSlugs = new Set(cats.map((c) => c.slug));
    const clean: { category: string; size: string; amount: number }[] = [];
    const seen = new Set<string>();
    for (const t of tiers ?? []) {
      const category = String(t?.category ?? '').trim();
      const size =
        String(t?.size ?? PeopleService.DEFAULT_TIER_SIZE)
          .trim()
          .slice(0, 40) || PeopleService.DEFAULT_TIER_SIZE;
      const amount = Number(t?.amount);
      if (!category || !Number.isFinite(amount) || amount < 0) {
        throw new BadRequestException('كل شريحة محتاجة قسم ومبلغ صفر أو أكتر');
      }
      if (knownSlugs.size && !knownSlugs.has(category)) {
        throw new BadRequestException(`قسم غير معروف: ${category}`);
      }
      const key = category + '|' + size;
      if (seen.has(key)) continue;
      seen.add(key);
      clean.push({ category, size, amount });
    }
    const existing = await this.config
      .findOne({ where: { key: PeopleService.SUBSCRIPTION_TIERS_KEY } })
      .catch(() => null);
    if (existing) {
      existing.value = clean;
      await this.config.save(existing);
    } else {
      await this.config.save(
        this.config.create({
          key: PeopleService.SUBSCRIPTION_TIERS_KEY,
          value: clean,
          description:
            'Monthly subscription tiers by category + size (EGP/month). Owner-editable; 0 = no subscription.',
        }),
      );
    }
    this.tiersCache = { at: Date.now(), tiers: clean };
    // Phase6 Team C: other replicas drop their 5-min tiers cache now
    // instead of pricing new vendors from the old table until expiry
    // (no-op unless SCALE_SSE_REDIS is on).
    publishInvalidation(INVALIDATE_TIERS);
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'subscription.tiers_updated',
        resourceType: 'subscription_tier',
        details: { tiers: clean },
      }),
    );
    return clean;
  }
  /** R35 (P1-6) — the monthly amount for a category (+ size). Exact
   *  size match first, then the category's 'standard' tier, else 0
   *  (no subscription). */
  async getTierAmount(
    categorySlug: string,
    size: string = PeopleService.DEFAULT_TIER_SIZE,
    tx?: TermsTx,
  ): Promise<number> {
    const tiers = await this.getCategoryTiers(tx);
    const exact = tiers.find(
      (t) => t.category === categorySlug && t.size === size,
    );
    if (exact) return exact.amount;
    const std = tiers.find(
      (t) =>
        t.category === categorySlug &&
        t.size === PeopleService.DEFAULT_TIER_SIZE,
    );
    return std ? std.amount : 0;
  }
  /** The plan row for a category tier: the plan whose features.category
   *  is the category slug AND whose features.size is the size (missing
   *  size on legacy rows counts as 'standard') AND whose priceMonthly
   *  is the tier amount from the DB tier table. (The seed's old plans
   *  — e.g. «باقة مطعم» 300 — carry the same category with a DIFFERENT
   *  price and must NOT be reused: matching on category alone would
   *  attach the wrong amount.) Created on demand when missing. */
  private async tierPlanFor(
    slug: string,
    size: string = PeopleService.DEFAULT_TIER_SIZE,
    preloaded?: SubscriptionPlan[],
  ): Promise<SubscriptionPlan> {
    // Fix round 6, I8 — the batch caller passes the plans table ONCE;
    // the single-vendor path still loads it (one small query).
    const tier = await this.getTierAmount(slug, size);
    const plans = preloaded ?? (await this.plans.find());
    const hit = plans.find((p) => {
      const f = p.features ?? {};
      return (
        f.category === slug &&
        (f.size ?? PeopleService.DEFAULT_TIER_SIZE) === size &&
        Number(p.priceMonthly) === tier
      );
    });
    if (hit) return hit;
    const cat = await this.vendors.manager
      .getRepository(Category)
      .findOne({ where: { slug } })
      .catch(() => null);
    const nameAr = cat ? `باقة ${cat.nameAr}` : `باقة ${slug}`;
    // Finish-line DATA — the computed tier name must not collide with
    // a live plan of the same name at a different price (see
    // collisionFreePlanName); the tier lookup above already excluded
    // that row by price, so without this the create below would add
    // a second «باقة <category>» row.
    const safeName = await this.collisionFreePlanName(nameAr, tier);
    const created = await this.plans.save(
      this.plans.create({
        nameAr: safeName,
        priceMonthly: tier,
        features: { category: slug, size, defaultTier: true },
      }),
    );
    // The batch reuses this list for the next vendor — keep it current.
    if (preloaded) preloaded.push(created);
    return created;
  }
  /** Fix round 15 (R-31b) — the ONE category-aware plan resolver for
   *  an owner-set monthly amount. The old `setVendorTerms` did
   *  `findOne({ priceMonthly: amount })` with NO category filter, so
   *  when two category plans share a price (mobiles 350 and pharmacies
   *  350) whichever row the DB returned first won — a pharmacy ended
   *  up bound to «باقة الموبايلات والإلكترونيات» and editing the
   *  pharmacy plan's price could never move that vendor's amount.
   *  Resolution order: (1) an ACTIVE plan with this price whose
   *  `categoryId` is the vendor's category; (2) one whose
   *  `features.category` is the vendor's category slug (the seed and
   *  `tierPlanFor` store the category there — `categoryId` is null on
   *  those rows); (3) otherwise CREATE a plan scoped to this category
   *  (same price, `categoryId` + `features.category` both set) —
   *  deliberately never reusing another category's plan as a
   *  fallback, because that reuse IS the bug.
   *  R36 (Decision 12) — the created plan's NAME must not collide
   *  with the category's tier plan: an owner-set amount of 0 (S2-B's
   *  atomic approve 0, no planId) used to create a second
   *  «باقة <category>» at 0 next to the seeded tier plan at 300 —
   *  same name, same category, different price — and every
   *  name/category lookup (incl. V1's price-history probe, which
   *  PATCHed the wrong plan) could then pick the wrong one. A
   *  created plan whose price differs from the category tier is
   *  therefore named «باقة <category> — <amount> جنيه»; only a
   *  recreation at exactly the tier amount keeps the plain tier name. */
  async planForCategoryAmount(
    categoryId: string,
    amount: number,
    tx?: TermsTx,
  ): Promise<SubscriptionPlan> {
    assertMoneyCap(amount, 'الاشتراك الشهري'); // R4-D462: never mint a plan above decimal(10,2)
    const mgr = tx ? tx.mgr : this.ds.manager;
    const plansRepo = tx ? tx.mgr.getRepository(SubscriptionPlan) : this.plans;
    const readCat = (m: EntityManager) =>
      m
        .getRepository(Category)
        .findOne({ where: { id: categoryId } })
        .catch(() => null);
    const cat = tx
      ? await this.termsSavepoint(tx, (t) => readCat(t.mgr))
      : await readCat(mgr);
    const slug = cat?.slug;
    const plans = await plansRepo.find({
      where: { priceMonthly: amount, isActive: true },
    });
    const byCategoryId = plans.find((p) => p.categoryId === categoryId);
    if (byCategoryId) return byCategoryId;
    if (slug) {
      const byFeature = plans.find((p) => p.features?.category === slug);
      if (byFeature) return byFeature;
    }
    const tier = slug
      ? await this.getTierAmount(slug, PeopleService.DEFAULT_TIER_SIZE, tx)
      : null;
    const nameAr = cat
      ? tier !== null && Number(amount) === Number(tier)
        ? `باقة ${cat.nameAr}`
        : `باقة ${cat.nameAr} — ${Number(amount)} جنيه`
      : `باقة ${amount} جنيه`;
    // Finish-line DATA — same-name collision guard as tierPlanFor:
    // a live plan already named this at a different price must not
    // gain a twin (the price lookup above already excluded it).
    const safeName = await this.collisionFreePlanName(nameAr, amount, tx);
    return plansRepo.save(
      plansRepo.create({
        nameAr: safeName,
        priceMonthly: amount,
        categoryId,
        features: slug ? { category: slug } : {},
      }),
    );
  }
  /** Fix round 15 (R-31b) — heal for wrongly-bound subscriptions.
   *  For every vendor's CURRENT (latest) subscription, the plan must
   *  belong to the vendor's own publishing section: a plan whose
   *  category (via `categoryId`, else `features.category`) differs
   *  from the vendor's category — or carries no category at all
   *  (legacy custom-amount rows like «باقة 350 جنيه») — is rebound
   *  to the same-price plan of the vendor's category (found or
   *  created by `planForCategoryAmount`). Also backfills a plan's
   *  `categoryId` when `features.category` resolves to a category
   *  but the column is null, so future lookups match on the column
   *  too. Idempotent: a second run corrects 0. Owner-only
   *  (`subscriptions.manage`); one audit row summarises the run. */
  async healPlanBindings(admin: AuthedUser) {
    // R35 (D-65) — see markCashPaid: rewrites subscription bindings.
    await this.assertOwner(admin, 'subscriptions.manage');
    const catRepo = this.vendors.manager.getRepository(Category);
    const cats = await catRepo.find();
    const catById = new Map(cats.map((c) => [c.id, c]));
    const catBySlug = new Map(cats.map((c) => [c.slug, c]));
    const plans = await this.plans.find();
    const planById = new Map(plans.map((p) => [p.id, p]));
    const planCategorySlug = (p: SubscriptionPlan): string | null => {
      if (p.categoryId && catById.get(p.categoryId))
        return catById.get(p.categoryId)!.slug;
      return typeof p.features?.category === 'string'
        ? p.features.category
        : null;
    };
    let backfilled = 0;
    for (const p of plans) {
      const fslug =
        typeof p.features?.category === 'string'
          ? p.features.category
          : undefined;
      if (!p.categoryId && fslug && catBySlug.get(fslug)) {
        p.categoryId = catBySlug.get(fslug)!.id;
        await this.plans.save(p);
        backfilled++;
      }
    }
    const subs = await this.subs.find({ order: { createdAt: 'DESC' } });
    const latestByVendor = new Map<string, Subscription>();
    for (const s of subs)
      if (!latestByVendor.has(s.vendorId)) latestByVendor.set(s.vendorId, s);
    const corrected: {
      vendorId: string;
      vendorName: string;
      subscriptionId: string;
      fromPlanId: string;
      fromPlanName: string;
      toPlanId: string;
      toPlanName: string;
      amountMonthly: number;
    }[] = [];
    for (const [vendorId, sub] of latestByVendor) {
      const v = await this.vendors.findOne({ where: { id: vendorId } });
      if (!v) continue;
      const vendorSlug = catById.get(v.categoryId)?.slug;
      if (!vendorSlug) continue;
      const plan = planById.get(sub.planId);
      if (!plan) continue;
      if (planCategorySlug(plan) === vendorSlug) continue;
      const right = await this.planForCategoryAmount(
        v.categoryId,
        Number(plan.priceMonthly),
      );
      if (right.id === plan.id) continue;
      corrected.push({
        vendorId,
        vendorName: v.nameAr,
        subscriptionId: sub.id,
        fromPlanId: plan.id,
        fromPlanName: plan.nameAr,
        toPlanId: right.id,
        toPlanName: right.nameAr,
        amountMonthly: Number(plan.priceMonthly),
      });
      sub.planId = right.id;
      await this.subs.save(sub);
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'subscription.plan_bindings_healed',
        resourceType: 'subscription',
        details: {
          checked: latestByVendor.size,
          corrected: corrected.length,
          plansBackfilled: backfilled,
        },
      }),
    );
    return {
      checked: latestByVendor.size,
      corrected: corrected.length,
      plansBackfilled: backfilled,
      corrections: corrected,
    };
  }
  /** Materialise subscription TERMS for one approved vendor that has no
   *  subscription row (fix round 4, G1). Root cause of the live F2
   *  failure: the seed approves 41 demo vendors but never creates a
   *  subscription for any of them, so the subscribers endpoint had
   *  nothing to derive from (startsAt «—», monthly 0) while the
   *  frontend's local tier data said «مدفوع 600/400/350/500». The row
   *  is created from the category tier, with startsAt = the vendor's
   *  real creation date (the first subscription date) and the period
   *  rolled forward by whole months until it ends in the future.
   *  NO payment is invented here — the ledger only ever holds real
   *  payments (audit lines, paidAt rows, live marks); a vendor with
   *  terms but no payments shows pattern «لم يدفع بعد» and standing
   *  «owed» until the owner marks a payment. Idempotent: vendors that
   *  already have a subscription row, tier-0 categories, and
   *  non-approved vendors are skipped. */
  async ensureTermsForVendor(vendorId: string) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v || v.status !== 'approved')
      return { created: false, reason: 'not approved' };
    // R65 — a commission-only vendor takes NO subscription terms by
    // design: no row, no dues, no reminders, no suspension. The
    // approve path skips G1 before the model lands (see
    // approveVendorJoin), and this is the backstop for every other
    // caller (boot heal, lazy heal, owner-create).
    if (v.revenueModel === 'commission')
      return {
        created: false,
        reason: 'commission-only (no subscription terms)',
      };
    const existing = await this.subs.findOne({ where: { vendorId } });
    if (existing) return { created: false, reason: 'has subscription' };
    const cat = v.categoryId
      ? await this.vendors.manager
          .getRepository(Category)
          .findOne({ where: { id: v.categoryId } })
          .catch(() => null)
      : null;
    const slug = cat?.slug;
    const tier = slug ? await this.getTierAmount(slug) : 0;
    if (!tier || tier <= 0)
      return { created: false, reason: 'tier 0 (no subscription)' };
    const plan = await this.tierPlanFor(slug!);
    // R44 — seed vendors' terms start December 2026, not their
    // creation date (phantom November arrears — see
    // subscription-math.ts): a fixture-owned vendor created in the
    // November seed window gets startsAt 2026-12-01; every other
    // vendor keeps his real creation date, unchanged.
    const owner = v.ownerId
      ? await this.users.findOne({ where: { id: v.ownerId } }).catch(() => null)
      : null;
    // P1-5: نشاط لسه ما اكتملش تفعيله لا يتراكم عليه استحقاق
    // من تاريخ إنشاء طلب الانضمام — البداية من النهاردة على
    // الأقل، وتُصفَّر لبداية التفعيل الفعلي عند اكتماله.
    const startsAt =
      v.activationState === 'pending_agreement' ||
      v.activationState === 'pending_payment' ||
      v.activationState === 'paused_terms'
        ? dayStr(new Date())!
        : seedTermsStartsAt(v.createdAt, owner?.phone ?? null);
    // R35 (D-06/D-16, D-07): endsAt is the last day of the CURRENT
    // calendar month — the old anniversary roll-forward (setMonth+1
    // until future) is gone. startsAt stays the vendor's creation
    // date and is NEVER moved (D-07: live dues baseline untouched).
    const endsAt = endOfCalendarMonth(new Date());
    await this.subs.save(
      this.subs.create({
        vendorId,
        planId: plan.id,
        startsAt,
        endsAt,
        status: 'active',
      }),
    );
    return {
      created: true,
      vendorId,
      planId: plan.id,
      amountMonthly: tier,
      startsAt,
    };
  }
  /** Ensure terms for EVERY approved vendor missing them (boot + lazy).
   *  Safe to run repeatedly — only vendors without a subscription row
   *  are touched, and only at their category tier.
   *  Fix round 6, I8 — BATCHED: the old version called
   *  ensureTermsForVendor per vendor, and that did a full plans-table
   *  scan + a category read + a subscription read per vendor (~4N
   *  queries on every subscribers/dues read). Now: 4 queries total
   *  (vendors, existing subs, categories, plans) + one insert per
   *  vendor that actually needs terms. */
  async ensureSubscriptionTerms() {
    const vendors = await this.vendors.find({ where: { status: 'approved' } });
    if (!vendors.length) return { checked: 0, created: 0 };
    const ids = vendors.map((v) => v.id);
    const existing = await this.subs.find({
      where: ids.map((id) => ({ vendorId: id })),
    });
    const hasSub = new Set(existing.map((s) => s.vendorId));
    const catIds = [
      ...new Set(vendors.map((v) => v.categoryId).filter(Boolean)),
    ];
    const cats = catIds.length
      ? await this.vendors.manager
          .getRepository(Category)
          .find({ where: catIds.map((id) => ({ id })) })
      : [];
    const catById = new Map<string, Category>(cats.map((c) => [c.id, c]));
    const plans = await this.plans.find();
    // R44 — owners for the seed clamp below (one query, not per vendor):
    // a fixture-owned vendor created in the November seed window gets
    // startsAt 2026-12-01 instead of his creation date.
    const ownerIds = [
      ...new Set(vendors.map((v) => v.ownerId).filter(Boolean)),
    ];
    const owners = ownerIds.length
      ? await this.users.find({ where: ownerIds.map((id) => ({ id })) })
      : [];
    const phoneByOwnerId = new Map<string, string | null>(
      owners.map((u) => [u.id, u.phone ?? null]),
    );
    const today = new Date();
    const endsAt = endOfCalendarMonth(today);
    let created = 0;
    for (const v of vendors) {
      if (hasSub.has(v.id)) continue;
      // R65 — commission-only vendors never get terms (see
      // ensureTermsForVendor above).
      if (v.revenueModel === 'commission') continue;
      const slug = catById.get(v.categoryId)?.slug;
      const tier = slug ? await this.getTierAmount(slug) : 0;
      if (!tier || tier <= 0) continue;
      const plan = await this.tierPlanFor(
        slug!,
        PeopleService.DEFAULT_TIER_SIZE,
        plans,
      );
      const startsAt =
        v.activationState === 'pending_agreement' ||
        v.activationState === 'pending_payment' ||
        v.activationState === 'paused_terms'
          ? dayStr(today)!
          : seedTermsStartsAt(
              v.createdAt,
              phoneByOwnerId.get(v.ownerId) ?? null,
            );
      await this.subs.save(
        this.subs.create({
          vendorId: v.id,
          planId: plan.id,
          startsAt,
          endsAt,
          status: 'active',
        }),
      );
      created++;
    }
    return { checked: vendors.length, created };
  }
  /** R44 — BOOT + LAZY HEAL: reset the PHANTOM seed arrears (binding
   *  parent decision; supersedes the R35/R36 "do NOT alter the live
   *  27,300 EGP dues baseline" decision, which was made when the
   *  baseline was believed to be real vendor debt — R43 proved it is
   *  phantom seed debt: the seed vendors never signed up, never
   *  agreed to pay, and never received the spec's week of reminders).
   *  Rewrites startsAt to 2026-12-01 for subscription rows that match
   *  ALL FOUR seed conjuncts (see subscription-math.ts):
   *  fixture-owner phone (01000000000–06 / 10–12), vendor created
   *  before 2026-12-01, startsAt before 2026-12-01, and NO
   *  subscription payment ever for that vendor. A genuinely
   *  self-registered vendor (real owner phone) never matches; a seed
   *  vendor who actually paid keeps his real history (the payment
   *  conjunct excludes him). ONLY startsAt moves — vendor status,
   *  subscription status/grace, endsAt, plan and the payment ledger
   *  are untouched, so a suspended vendor stays suspended until the
   *  owner reactivates him (the separate live reactivation), and
   *  paying oldest-first (markCashPaid) still works unchanged.
   *  Idempotent: after the move startsAt is 2026-12-01, so a second
   *  run matches 0 rows. One audit row per reset vendor
   *  ('subscription.seed_arrears_reset', actor null — a boot heal, not
   *  a user action) so the live re-check can count the reset.
   *  Runs at boot (main.ts, after ensureSubscriptionTerms) and lazily
   *  on dues/subscribers reads via runSubscriptionHealsOnce. */
  async resetSeedVendorArrears() {
    const candidates = await this.subs.query<SeedArrearsCandidate[]>(
      `SELECT s.id AS "subId", s."vendorId" AS "vendorId",
              s."startsAt" AS "oldStartsAt", v."nameAr" AS "vendorName"
         FROM subscriptions s
         JOIN vendors v ON v.id::text = s."vendorId"
         JOIN users u ON u.id = v."ownerId"
        WHERE s."startsAt" < '2026-12-01'
          AND DATE(v."createdAt" AT TIME ZONE 'Africa/Cairo') < '2026-12-01'
          AND u.phone ~ '^010000000(0[0-6]|1[0-2])$'
          AND NOT EXISTS (SELECT 1 FROM subscription_payments p
                           WHERE p."vendorId" = v.id::text AND p.kind = 'subscription')
        ORDER BY s."createdAt" ASC`,
    );
    let reset = 0;
    const vendorIds: string[] = [];
    for (const c of candidates) {
      await this.subs.update(
        { id: c.subId },
        { startsAt: SEED_ARREARS_RESET_STARTS_AT },
      );
      vendorIds.push(c.vendorId);
      reset++;
    }
    if (reset) {
      try {
        for (const c of candidates) {
          await this.audit.save(
            this.audit.create({
              action: 'subscription.seed_arrears_reset',
              resourceType: 'subscription',
              resourceId: c.subId,
              resourceName: c.vendorName,
              details: {
                vendorId: c.vendorId,
                oldStartsAt: String(c.oldStartsAt).slice(0, 10),
                newStartsAt: SEED_ARREARS_RESET_STARTS_AT,
                reason: 'R44 phantom seed arrears — terms start December 2026',
              },
            }),
          );
        }
      } catch (e: unknown) {
        console.warn(
          '[seed-arrears-reset] audit write failed (reset already applied):',
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
      }
      console.log(
        '[seed-arrears-reset]',
        redactLogString(
          JSON.stringify({ reset, vendors: [...new Set(vendorIds)].length }),
          2000,
        ),
      );
    }
    return {
      examined: candidates.length,
      reset,
      vendors: [...new Set(vendorIds)],
    };
  }
  /** R46 — grace-date heal for the 2026-12-04 00:41–00:53 +03 mass
   *  reactivation (37 activities). The grants stored graceUntil
   *  2026-12-10 because the server counted «today» in Cairo, where the
   *  grant instant (Dec 4 00:41 +03) was still Dec 3 23:41 — while the
   *  owner granted on Dec 4 in his (Kuwait) calendar, so his week ends
   *  2026-12-11 (R43 «today+7», R45 expectation, 7×24h from the grant
   *  instant). The heal rewrites graceUntil 2026-12-10 -> 2026-12-11
   *  ONLY for rows whose `vendor.reactivated` audit row (which records
   *  the granted graceUntil in details) falls in the hour where the
   *  Kuwait day is already ahead of the Cairo day — 2026-12-03
   *  21:00–22:00 UTC (00:00–01:00 +03 on Dec 4) — AND whose
   *  subscription is still in grace with graceUntil 2026-12-10. A
   *  grant made on Dec 3 in Cairo daytime (correct Dec 10) has its
   *  audit row outside that hour and is never touched; a vendor who
   *  already paid (status no longer 'grace') or was re-granted since is
   *  skipped by the row predicate. Idempotent (second run heals 0);
   *  each correction writes an audit row. Runs at boot (main.ts) and
   *  lazily on subscribers/dues reads (same R44 pattern). Only
   *  graceUntil moves: status, endsAt, plans and the ledger are
   *  untouched — the R43 grace-holds-across-restarts semantics are
   *  preserved (the row stays status 'grace' with a date, so the daily
   *  job keeps it live through the corrected day). */
  async healGraceUntilKuwaitMidnight() {
    const candidates = await this.subs.query<GraceHealCandidate[]>(
      `SELECT s.id AS "subId", s."vendorId" AS "vendorId",
              s."graceUntil" AS "oldGraceUntil", v."nameAr" AS "vendorName"
         FROM audit_log a
         JOIN subscriptions s ON s.id::text = a.details ->> 'subscriptionId'
         JOIN vendors v ON v.id::text = s."vendorId"
        WHERE a.action = 'vendor.reactivated'
          AND a.details ->> 'graceUntil' = '2026-12-10'
          AND a."createdAt" >= '2026-12-03T21:00:00Z'
          AND a."createdAt" < '2026-12-03T22:00:00Z'
          AND s.status = 'grace'
          AND s."graceUntil" = '2026-12-10'
        ORDER BY a."createdAt" ASC`,
    );
    let healed = 0;
    const vendorIds: string[] = [];
    for (const c of candidates) {
      await this.subs.update({ id: c.subId }, { graceUntil: '2026-12-11' });
      vendorIds.push(c.vendorId);
      healed++;
    }
    if (healed) {
      try {
        for (const c of candidates) {
          await this.audit.save(
            this.audit.create({
              action: 'subscription.grace_until_healed',
              resourceType: 'subscription',
              resourceId: c.subId,
              resourceName: c.vendorName,
              details: {
                vendorId: c.vendorId,
                oldGraceUntil: String(c.oldGraceUntil).slice(0, 10),
                newGraceUntil: '2026-12-11',
                reason:
                  'R46 grace date — grant was Dec 4 00:41 +03 (Kuwait), Cairo clock read Dec 3; week ends Dec 11',
              },
            }),
          );
        }
      } catch (e: unknown) {
        console.warn(
          '[grace-until-heal] audit write failed (heal already applied):',
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
      }
      console.log(
        '[grace-until-heal]',
        redactLogString(
          JSON.stringify({ healed, vendors: [...new Set(vendorIds)].length }),
          2000,
        ),
      );
    }
    return {
      examined: candidates.length,
      healed,
      vendors: [...new Set(vendorIds)],
    };
  }
  /** Fix round 6, I1(c) — BOOT HEAL for orphan subscription data.
   *  Deletes, idempotently: (1) subscription rows whose vendorId has no
   *  matching vendor, (2) ledger payment rows whose vendorId has no
   *  matching vendor, (3) ledger rows pointing at a subscription that no
   *  longer exists (commission rows carry subscriptionId NULL by design
   *  and are never touched). The live orphan left by the round-5 test
   *  business («مطعم اختبار ر5»: vendor deleted, subscription row
   *  survived) is removed by this heal on deploy; vendor deletion itself
   *  now cascades to both tables, so no new orphans can be created.
   *  Runs at boot (main.ts) and lazily on every subscribers/dues read —
   *  three indexed DELETEs, no-op when there is nothing to clean. */
  /** Round-8c user-names heal (2026-11-28): the seed gave 5 demo user
   *  accounts display names containing «تجريبي» («مستخدم تجريبي»,
   *  «مسؤول توصيل تجريبي», «صاحب نشاط تجريبي 2/3/4») and those names
   *  render in the owner panel (directory, delete dialogs). Pure text
   *  rewrite of user fullName only — passwords, roles, emails, phones
   *  and row counts are never touched, nothing is deleted. Idempotent:
   *  only rows matching LIKE '%تجريبي%' are rewritten (a second run
   *  changes 0). The mapping mirrors the fixed seed: the « تجريبي»
   *  token is dropped, so «صاحب نشاط تجريبي 2» -> «صاحب نشاط 2»
   *  («صاحب نشاط» itself is an established UI label, not a role word).
   *  A name that would become empty keeps its old value. Runs at boot
   *  (main.ts) and lazily on every subscribers/dues read, next to the
   *  orphan-subscription heal. */
  async cleanTrialUserNames() {
    const dirty = await this.users
      .createQueryBuilder('u')
      .where('u."fullName" LIKE :like', { like: '%تجريبي%' })
      .getMany();
    let renamed = 0;
    for (const u of dirty) {
      const cleaned = u.fullName
        .replace(/ ?تجريبي[ة]?/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      if (cleaned && cleaned !== u.fullName) {
        u.fullName = cleaned;
        await this.users.save(u);
        renamed++;
      }
    }
    return { usersRenamed: renamed };
  }

  async cleanupOrphanSubscriptions() {
    const subRes = await this.subs.query<DeleteQueryResult>(
      `DELETE FROM subscriptions WHERE "vendorId" NOT IN (SELECT id::text FROM vendors)`,
    );
    const payVendorRes = await this.payments.query<DeleteQueryResult>(
      `DELETE FROM subscription_payments WHERE "vendorId" NOT IN (SELECT id::text FROM vendors)`,
    );
    const paySubRes = await this.payments.query<DeleteQueryResult>(
      `DELETE FROM subscription_payments WHERE "subscriptionId" IS NOT NULL AND "subscriptionId" NOT IN (SELECT id::text FROM subscriptions)`,
    );
    const out = {
      deletedSubscriptions: Number(subRes?.[1] ?? 0),
      deletedPayments:
        Number(payVendorRes?.[1] ?? 0) + Number(paySubRes?.[1] ?? 0),
    };
    if (out.deletedSubscriptions || out.deletedPayments) {
      console.log(
        '[orphan-subscriptions]',
        redactLogString(JSON.stringify(out), 2000),
      );
    }
    return out;
  }
  listPlans() {
    return this.plans.find({ where: { isActive: true } });
  }
  /** Finish-line DATA (duplicate package names) — active plan names
   *  are UNIQUE (normalised: trimmed, case-insensitive). The live
   *  table held the same «باقة …» name at 0/300/500 EGP, so every
   *  name/category lookup could bind a vendor to the wrong price.
   *  A different price for the same category is a NEW plan with its
   *  own name (planForCategoryAmount suffixes «— N جنيه»); it must
   *  never reuse an existing live name. Inactive plans are retired
   *  rows and do not block the name. */
  private async assertPlanNameFree(
    nameAr: string,
    excludeId?: string,
  ): Promise<void> {
    const norm = (nameAr ?? '').trim().toLowerCase();
    if (!norm) throw new BadRequestException('اسم الباقة إجباري');
    const plans = await this.plans.find({ where: { isActive: true } });
    const clash = plans.find(
      (p) =>
        p.id !== excludeId && (p.nameAr ?? '').trim().toLowerCase() === norm,
    );
    if (clash) {
      throw new ConflictException(
        `في باقة اشتراك اسمها «${clash.nameAr}» بسعر ${Number(clash.priceMonthly)} جنيه أصلًا — اختر اسم تاني أو عدّل سعر الباقة الموجودة بدل ما تعمل نسخة مكررة`,
      );
    }
  }
  /** Finish-line DATA — collision-safe name for a plan the SYSTEM
   *  creates (tierPlanFor / planForCategoryAmount, which bypass
   *  createPlan): if a live plan already carries the computed name
   *  at a DIFFERENT price, the new plan takes the amount-suffixed
   *  name instead of creating a second row under the same name. */
  private async collisionFreePlanName(
    baseName: string,
    amount: number,
    tx?: TermsTx,
  ): Promise<string> {
    const norm = baseName.trim().toLowerCase();
    const plans = await (
      tx ? tx.mgr.getRepository(SubscriptionPlan) : this.plans
    ).find({ where: { isActive: true } });
    const clash = plans.find(
      (p) =>
        (p.nameAr ?? '').trim().toLowerCase() === norm &&
        Number(p.priceMonthly) !== Number(amount),
    );
    return clash
      ? `${baseName.trim()} — ${Number(amount)} جنيه`
      : baseName.trim();
  }
  // R35 (D-65) — plan creation is a money setter (a plan price re-prices
  // every subscription on it): Ahmed-alone, like the sibling deletePlan.
  async createPlan(dto: PlanDto, admin: AuthedUser) {
    assertMoneyCap(dto.priceMonthly, 'الاشتراك الشهري'); // R4-D462
    await this.assertOwner(admin, 'subscriptions.manage');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R4-D461 delta (review §6.3): service-layer negative guard, not
    // DTO-only — a direct caller must not store a negative plan price
    // (0 stays legit: a free plan). Arabic 400, before any save.
    assertMoneyNotNegative(dto.priceMonthly, 'سعر الباقة الشهري');
    // Finish-line DATA — no new duplicate package names (see
    // assertPlanNameFree): the same name at a different price used
    // to be creatable from the owner panel with no check at all.
    await this.assertPlanNameFree(dto.nameAr);
    return this.plans.save(
      this.plans.create({ ...dto, nameAr: dto.nameAr.trim() }),
    );
  }

  /** R35 (D-17) — ensure a plan has at least one price-history row
   *  (seeded from its current price at its creation time), so
   *  priceAtMonth can price past months for legacy plans. */
  private async ensurePlanPriceHistory(plan: SubscriptionPlan) {
    const count = await this.priceHistory.count({ where: { planId: plan.id } });
    if (count > 0) return;
    await this.priceHistory.save(
      this.priceHistory.create({
        planId: plan.id,
        priceMonthly: Number(plan.priceMonthly),
        validFrom: plan.createdAt ?? new Date(),
        validTo: null,
      }),
    );
  }
  /** R35 (D-17) — price in effect during month `yyyyMm` for a plan,
   *  from preloaded history rows (falls back to the current price
   *  when the plan has no history — legacy / seed plans). */
  private priceAtMonthFor(
    planId: string,
    yyyyMm: string,
    currentPrice: number,
    historyByPlan: Map<string, PlanPriceHistory[]>,
  ): number {
    return priceAtMonth(historyByPlan.get(planId) ?? [], currentPrice, yyyyMm);
  }

  /** Fix round 14, B6 (note 39) — delete every notification whose target
   *  no longer exists (vendor approval for a deleted vendor, ticket for a
   *  deleted ticket). A notification that opens an empty page is worse
   *  than no notification: it reads as a broken approval. Returns the
   *  counts so the owner panel can show what was cleaned. Only the
   *  owner runs this, via the explicit cleanup endpoint
   *  (POST /notifications/cleanup-orphans, force=true); a non-forced
   *  call is throttled to once an hour per process (notify-extra
   *  P2-2) and listNotifications never sweeps (capacity P1-2). */
  private lastOrphanSweepAt = 0;
  async cleanupOrphanNotifications(admin: AuthedUser, force = false) {
    await this.assertOwner(admin, 'admin.users');
    const zero = {
      deleted: 0,
      deletedVendors: 0,
      deletedTickets: 0,
      deletedOrders: 0,
      deletedBookings: 0,
      deletedRetention: 0,
      skipped: false,
      truncated: false,
    };
    if (!force && Date.now() - this.lastOrphanSweepAt < 3_600_000) {
      return { ...zero, skipped: true };
    }
    this.lastOrphanSweepAt = Date.now();
    if (!this.ds || typeof this.ds.query !== 'function') return zero;
    // Bounded anti-join batches (capacity P1-2): 5,000/batch, max
    // 20 batches/kind/call; `truncated` says more remain. Only a
    // STRING ref condemns a row (notify-extra: a numeric/object
    // ref never deletes another user's notification).
    const kinds = [
      ['vendorId', 'vendors', 'deletedVendors'],
      ['ticketId', 'support_tickets', 'deletedTickets'],
      ['orderId', 'orders', 'deletedOrders'],
      ['bookingId', 'bookings', 'deletedBookings'],
    ] as const;
    const counts: Record<string, number> = {
      deletedVendors: 0,
      deletedTickets: 0,
      deletedOrders: 0,
      deletedBookings: 0,
    };
    let truncated = false;
    const BATCH = 5000;
    const MAX_BATCHES = 20;
    for (const [key, table, countKey] of kinds) {
      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const rows = (await this.ds.query(
          `DELETE FROM notifications n
            WHERE n.id IN (
              SELECT n2.id FROM notifications n2
               WHERE jsonb_typeof(n2.data->$1) = 'string'
                 AND n2.data->>$1 <> ''
                 AND NOT EXISTS (
                   SELECT 1 FROM ${table} t
                    WHERE t.id::text = n2.data->>$1)
               LIMIT ${BATCH})
            RETURNING n.id`,
          [key],
        )) as unknown[];
        const n = Array.isArray(rows) ? rows.length : 0;
        counts[countKey] += n;
        if (n < BATCH) break;
        if (batch === MAX_BATCHES - 1) truncated = true;
      }
    }
    // Notify-extra P2-8 retention mechanism, OFF by default: the
    // retention period is Ahmed's pending decision, so nothing is
    // deleted until he sets NOTIFICATION_RETENTION_READ_DAYS /
    // NOTIFICATION_RETENTION_UNREAD_DAYS (>0). When set, the same
    // bounded sweep prunes rows older than the period.
    let deletedRetention = 0;
    const retentionDays = (name: string): number => {
      const n = Number(process.env[name] ?? '');
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    for (const [days, isRead] of [
      [retentionDays('NOTIFICATION_RETENTION_READ_DAYS'), true],
      [retentionDays('NOTIFICATION_RETENTION_UNREAD_DAYS'), false],
    ] as Array<[number, boolean]>) {
      if (!days) continue;
      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const rows = (await this.ds.query(
          `DELETE FROM notifications WHERE id IN (
             SELECT id FROM notifications
              WHERE "isRead" = $1
                AND "createdAt" < now() - ($2::int * interval '1 day')
              LIMIT ${BATCH}
           ) RETURNING id`,
          [isRead, days],
        )) as unknown[];
        const n = Array.isArray(rows) ? rows.length : 0;
        deletedRetention += n;
        if (n < BATCH) break;
        if (batch === MAX_BATCHES - 1) truncated = true;
      }
    }
    // A notification orphaned on two refs counts once in `deleted`
    // (deleted by the first kind that matches).
    const deleted =
      counts.deletedVendors +
      counts.deletedTickets +
      counts.deletedOrders +
      counts.deletedBookings +
      deletedRetention;
    return { deleted, ...counts, deletedRetention, skipped: false, truncated };
  }

  async listNotifications(
    user: AuthedUser,
    q: {
      limit?: string;
      before?: string;
      beforeId?: string;
      qtext?: string;
    } = {},
  ) {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    const isOwner = dbUser?.role === 'admin';
    // Capacity P1-2: the bell read no longer sweeps orphans (it was a
    // full-table scan every 120s poll). Orphan cleanup is the
    // explicit owner action POST /notifications/cleanup-orphans.
    // Fix round 18 (B-04) — pagination: `limit` (default 50, clamped
    // [1, 100]) and `before` (ISO-8601; rows with createdAt < before,
    // still DESC). The response stays a plain array; the frontend
    // infers "more pages" as returned.length === limit.
    // F32 (search-export) — restored after a later merge dropped it:
    // (1) the (createdAt, id) keyset cursor (createdAt < before, OR
    // createdAt = before AND id < beforeId, ordered createdAt DESC,
    // id DESC) so rows sharing the boundary timestamp are never
    // skipped between pages; (2) `q` searches title/body server-side
    // (Arabic-normalised like searchUsers) instead of filtering only
    // the rows already loaded in the bell.
    let limit = parseInt(q.limit ?? '', 10);
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.min(100, Math.max(1, limit));
    let before: Date | null = null;
    if (q.before !== undefined && q.before !== '') {
      const d = new Date(q.before);
      if (Number.isNaN(d.getTime()))
        throw new BadRequestException('وقت «قبل» لازم يكون بصيغة ISO-8601');
      before = d;
    }
    const term = (q.qtext ?? '').trim();
    const qb = this.notifications
      .createQueryBuilder('n')
      .where('n.userId = :uid', { uid: user.id });
    if (term) {
      const like = `%${escapeLikePattern(term.slice(0, 200))}%`;
      const norm = (col: string) => `translate(${col},'أإآةى','ااهي')`;
      const normLike = `translate(:nq,'أإآةى','ااهي')`;
      qb.andWhere(
        new Brackets((b) => {
          b.where(`${norm('n.titleAr')} ILIKE ${normLike}`, {
            nq: like,
          }).orWhere(`${norm('n.bodyAr')} ILIKE ${normLike}`, { nq: like });
        }),
      );
    }
    if (before) {
      if (q.beforeId && UUID_RE.test(q.beforeId)) {
        qb.andWhere(
          new Brackets((b) => {
            b.where('n.createdAt < :before', { before }).orWhere(
              '(n.createdAt = :before AND n.id < :beforeId)',
              { before, beforeId: q.beforeId },
            );
          }),
        );
      } else {
        qb.andWhere('n.createdAt < :before', { before });
      }
    }
    const rows = await qb
      .orderBy('n.createdAt', 'DESC')
      .addOrderBy('n.id', 'DESC')
      .take(limit)
      .getMany();
    if (isOwner) return rows;
    // R35 (item 29): the recipient's OWN actions survive the strip —
    // viewing, receipts, orders, bookings and deliveries are the
    // recipient's own records (a vendor confirms his receipts and
    // viewings and opens his orders; the bell button acts on his own
    // data). Owner-only powers (vendor/courier approvals, refunds,
    // tickets, ads) are still stripped for non-owners.
    const OWN_ACTION_KINDS = [
      'viewing_review',
      'receipt_review',
      'order_review',
      'booking_review',
      'delivery_review',
      // R4-D446: زر «فتح» لوجهة الإشعار يخص سجل المستلم نفسه.
      'open_destination',
      // الطلبات المتأخرة بدون دفع (Ahmed 2026-12-09): التذكير يخص
      // طلب المستلم نفسه، مثل order_review — يبقى actionKind في
      // الجرس عشان زر «فتح الطلب» يظهر للعميل والتاجر والموظف.
      'stale_order_reminder',
    ];
    return rows.map((n) => {
      const d = n.data ?? {};
      if (OWN_ACTION_KINDS.includes(d.actionKind as string)) return n;
      const { actionKind: _ak, actions: _ac, ...rest } = d;
      void _ak;
      void _ac; // omission: own-action fields stripped
      return { ...n, data: rest };
    });
  }
  async unreadCount(userId: string) {
    return {
      unread: await this.notifications.count({
        where: { userId, isRead: false },
      }),
    };
  }
  async markRead(userId: string, id: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الإشعار غير موجود');
    const n = await this.notifications.findOne({ where: { id, userId } });
    if (!n) throw new NotFoundException('الإشعار غير موجود');
    n.isRead = true;
    return this.notifications.save(n);
  }
  /** R35 (S11-D-09) — the bell's "mark all as read" button called POST
   *  /notifications/read-all, which did not exist (404). It does now. */
  async markAllRead(userId: string) {
    const r = await this.notifications.update(
      { userId, isRead: false },
      { isRead: true },
    );
    return { updated: r.affected ?? 0 };
  }
  /** R45 (owner-options G6-1) — delete ONE notification of the
   *  caller's own list (a notification addressed to someone else is
   *  a 404, never a delete). */
  async deleteNotification(userId: string, id: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الإشعار غير موجود');
    const n = await this.notifications.findOne({ where: { id, userId } });
    if (!n) throw new NotFoundException('الإشعار غير موجود');
    await this.notifications.remove(n);
    return { deleted: true };
  }
  /** R45 (owner-options G6-1) — clear the caller's whole list. */
  async clearAllNotifications(userId: string) {
    const r = await this.notifications.delete({ userId });
    return { deleted: r.affected ?? 0 };
  }
}

@Controller('addresses')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('addresses.manage')
export class AddressesController {
  constructor(private svc: PeopleService) {}
  @Get() list(@CurrentUser() u: AuthedUser) {
    return this.svc.listAddresses(u.id);
  }
  @Post() create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: AddressDto,
  ) {
    return this.svc.createAddress(u.id, dto);
  }
  @Patch(':id') update(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true, transform: true }))
    dto: UpdateAddressDto,
  ) {
    return this.svc.updateAddress(u.id, id, dto);
  }
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteAddress(u, id);
  }
}

@Controller('couriers')
@UseGuards(JwtAuthGuard)
export class CouriersController {
  constructor(private svc: PeopleService) {}
  @Post('register') register(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CourierRegisterDto,
  ) {
    return this.svc.registerCourier(u.id, dto);
  }
  /** G7 — the join page's courier form posts here (the old form was
   *  local-only and never reached the owner). Minimal payload; creates
   *  the same pending_approval record + owner notification as a full
   *  registration, so the request appears in GET /couriers and
   *  GET /join-requests and can be approved from the delivery section. */
  @Post('join-request') joinRequest(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CourierJoinRequestDto,
  ) {
    return this.svc.joinRequestCourier(u.id, dto);
  }
  @Get('me') me(@CurrentUser() u: AuthedUser) {
    return this.svc.myCourier(u.id);
  }
  /** فكرة 2 (أحمد 2026-12-10): كشف المندوب المنفصل وذمته المالية —
   *  الحر كشفه لوحده، ومندوب الشركة كشفه الشخصي بانتمائه ظاهر. */
  @Get('me/statement') myStatement(
    @CurrentUser() u: AuthedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.svc.myCourierStatement(u.id, from ?? null, to ?? null);
  }
  @Get(':id/statement') statement(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.svc.courierStatement(id, u, from ?? null, to ?? null);
  }
  /** Fix round 15 (R-38): GET /couriers/me/location — read the
   *  courier's last reported position (empty state when never
   *  reported). Static route BEFORE ':id' so 'me' is never read as
   *  a courier id. */
  @Get('me/location') myLocation(@CurrentUser() u: AuthedUser) {
    return this.svc.myLocation(u.id);
  }
  /** Fix round 14 (note 10): the vehicle list the courier form offers —
   *  motorcycle / bicycle / car / on foot / tuk-tuk (توكتوك). */
  @Get('vehicle-types') vehicleTypes() {
    return COURIER_VEHICLE_TYPES.map((value) => ({
      value,
      labelAr: COURIER_VEHICLE_LABELS_AR[value],
    }));
  }
  /** Fix round 14 (note 10): the courier updates his OWN profile
   *  (vehicle, coverage areas, company). Static route BEFORE ':id' so
   *  'me' is never read as a courier id. */
  @Patch('me') updateMe(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CourierSelfUpdateDto,
  ) {
    return this.svc.updateMyCourier(u.id, dto);
  }
  @Patch('me/availability') availability(
    @CurrentUser() u: AuthedUser,
    @Body('availability') a: 'available' | 'busy',
  ) {
    return this.svc.setAvailability(u.id, a);
  }
  /** D7 — live position from the courier's own device (free browser
   *  geolocation API). Body: { lat, lng }. */
  @Post('me/location') location(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CourierLocationDto,
  ) {
    return this.svc.updateLocation(u.id, dto.lat, dto.lng, dto.accuracy);
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('couriers.manage')
  @Get()
  list(@Query('status') status?: string) {
    return this.svc.listCouriersEnriched(status);
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('couriers.approve')
  @Patch(':id/approve')
  approve(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.setCourierStatus(id, 'approved', u.id, u.sid ?? null);
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('couriers.approve')
  @Patch(':id/reject')
  reject(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.setCourierStatus(id, 'rejected', u.id, u.sid ?? null);
  }
  /** Fix round 18 (B-03, D-ROL-8) — suspend / resume a courier. Same
   *  guard as approve/reject (couriers.approve); no request body. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('couriers.approve')
  @Patch(':id/suspend')
  suspend(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.suspendCourier(id, u.id, u.sid ?? null);
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('couriers.approve')
  @Patch(':id/unsuspend')
  unsuspend(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.unsuspendCourier(id, u.id, u.sid ?? null);
  }
  /** Fix round 18 (B-07, A-05) — the OWNER sets a courier's
   *  availability by courier id. Body: { availability: 'available' |
   *  'busy' }. Static 'me/availability' above stays the courier's own
   *  path and is matched first. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('couriers.manage')
  @Patch(':id/availability')
  setAvailabilityById(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body('availability') a: 'available' | 'busy',
  ) {
    if (a !== 'available' && a !== 'busy')
      throw new BadRequestException('حالة التوفر لازم تكون متاح أو مشغول');
    return this.svc.setAvailabilityByCourierId(id, a, u.id);
  }
  /** F16 — owner sets/changes the courier's company (affiliation).
   *  Body: { company?: string | null } — empty/null clears it (freelance). */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('couriers.manage')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CourierUpdateDto,
  ) {
    return this.svc.updateCourier(id, u, dto);
  }
  /** Owner-only hard delete: the courier record is removed and his past
   *  deliveries lose the courier link (history kept). The user account stays. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('couriers.manage')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteCourier(id, u);
  }
}

/** فكرة 2 (أحمد 2026-12-10): شركة التوصيل تاجر في قسم «النقل
 *  والتوصيل» وصاحب النشاط يدير مناديبه بنفسه — يضيف العميل المسجّل
 *  كموظف تابع له ويشيله. الخدمة تفرض صاحب النشاط/المالك والقسم
 *  والاعتماد؛ مفيش صلاحية لوحة بتتولد من الإضافة (صف فريق فاضي). */
/** دعوات فريق أي نشاط (توضيحات أحمد 2026-12-10): بحث بالاسم الكامل
 *  + الموبايل معًا بالظبط (النتيجة الاسم بس)، دعوة معلّقة، وقبول
 *  العميل وحده يفعّل العضوية. الشركة هنا تاجر زي غيرها. */
@Controller('vendors/:vendorId/team-invitations')
@UseGuards(JwtAuthGuard)
export class VendorTeamInvitationsController {
  constructor(private svc: PeopleService) {}
  @Get('search') search(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
    @Query('name') name?: string,
    @Query('phone') phone?: string,
  ) {
    return this.svc.searchTeamCandidate(vendorId, u, name, phone);
  }
  @Get() list(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.listVendorInvitations(vendorId, u);
  }
  @Post() invite(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: TeamInvitationDto,
  ) {
    return this.svc.inviteTeamMember(vendorId, u, dto);
  }
  @Delete(':invitationId') cancel(
    @Param('vendorId') vendorId: string,
    @Param('invitationId') invitationId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.cancelInvitation(vendorId, u, invitationId);
  }
}

/** دعواتي أنا: المدعو يشوف المعلّقة ويقبل/يرفض بنفسه. */
@Controller('team-invitations')
@UseGuards(JwtAuthGuard)
export class MyTeamInvitationsController {
  constructor(private svc: PeopleService) {}
  @Get('mine') mine(@CurrentUser() u: AuthedUser) {
    return this.svc.myInvitations(u.id);
  }
  @Post(':id/accept') accept(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.respondInvitation(id, u, true);
  }
  @Post(':id/reject') reject(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.respondInvitation(id, u, false);
  }
}

@Controller('vendors/:vendorId/delivery-company')
@UseGuards(JwtAuthGuard)
export class VendorDeliveryCompanyController {
  constructor(private svc: PeopleService) {}
  @Get() get(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.getVendorDeliveryCompany(vendorId, u);
  }
  /** بحث آمن بالاسم الكامل + الموبايل معًا بالظبط — النتيجة الاسم بس. */
  @Get('search') search(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
    @Query('name') name?: string,
    @Query('phone') phone?: string,
  ) {
    return this.svc.searchTeamCandidate(vendorId, u, name, phone);
  }
  /** دعوة مندوب (معلّقة لحد قبوله — مفيش إضافة مباشرة). */
  @Post('couriers') add(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CompanyAddCourierDto,
  ) {
    return this.svc.inviteCompanyCourier(vendorId, u, dto);
  }
  @Patch('couriers/:courierId/permissions') permissions(
    @Param('vendorId') vendorId: string,
    @Param('courierId') courierId: string,
    @CurrentUser() u: AuthedUser,
    @Body()
    b: {
      permissions?: string[];
      permissionWindows?: unknown;
      expiresAt?: string | null;
    },
  ) {
    return this.svc.setCompanyCourierPermissions(
      vendorId,
      u,
      courierId,
      b?.permissions,
      b?.permissionWindows,
      b?.expiresAt,
    );
  }
  @Delete('couriers/:courierId') remove(
    @Param('vendorId') vendorId: string,
    @Param('courierId') courierId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.removeCompanyCourier(vendorId, u, courierId);
  }
}

/** Public company list for the courier registration dropdown: id +
 *  name of active companies only — no billing terms (owner-only). */
@Controller('delivery-companies')
@UseGuards(JwtAuthGuard)
export class DeliveryCompaniesController {
  constructor(private svc: PeopleService) {}
  @Get() list() {
    return this.svc.listDeliveryCompanies();
  }
}

/** Owner-only delivery-company management + billing (assertOwner in
 *  the service — DB role check, like deleteCourierCompany). */
@Controller('admin/delivery-companies')
@UseGuards(JwtAuthGuard)
export class DeliveryCompanyAdminController {
  constructor(private svc: PeopleService) {}
  @Get() list(@CurrentUser() u: AuthedUser) {
    return this.svc.listDeliveryCompaniesAdmin(u);
  }
  @Post() create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: DeliveryCompanyCreateDto,
  ) {
    return this.svc.createDeliveryCompany(u, dto);
  }
  @Patch(':id') update(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: DeliveryCompanyUpdateDto,
  ) {
    return this.svc.updateDeliveryCompany(id, u, dto);
  }
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteDeliveryCompany(id, u);
  }
  @Get(':id/billing') billing(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.svc.getDeliveryCompanyBilling(id, u, from ?? null, to ?? null);
  }
  @Post(':id/payments') recordPayment(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: DeliveryCompanyPaymentDto,
  ) {
    return this.svc.recordDeliveryCompanyPayment(id, u, dto);
  }
}

@Controller('subscriptions')
@UseGuards(JwtAuthGuard)
export class SubscriptionsController {
  constructor(
    private svc: PeopleService,
    private scheduler: SubscriptionSchedulerService,
  ) {}
  @Get('plans') plans() {
    return this.svc.listPlans();
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('plans')
  createPlan(
    @Body(new ValidationPipe({ whitelist: true })) dto: PlanDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.createPlan(dto, u);
  }
  /** Fix round 14, B6 (note 40) — edit a subscription package's values. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Patch('plans/:id')
  updatePlan(
    @Param('id') id: string,
    @Body() dto: UpdatePlanDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.updatePlan(id, dto, u);
  }
  /** Fix round 17 — owner hard-delete of a subscription plan (§13.44).
   *  Same guard as the sibling plan routes + the service's DB-role
   *  assertOwner; 409 while any subscription references the plan. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Delete('plans/:id')
  deletePlan(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deletePlan(id, u);
  }
  /** R64 (D1-2) — owner hard-delete of ONE subscription (a billing
   *  record): its payments + payment receipts go with it, the vendor
   *  row survives. Same owner-only guard shape as the plan routes. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.delete')
  @Delete(':id')
  deleteSubscription(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteSubscription(id, u);
  }
  /** R35 (P1-6, D-06) — the tier table: monthly amount per category
   *  (+ optional size variant, default 'standard'). Owner-only.
   *  GET returns [{category, size, amount}]; PATCH replaces the whole
   *  table (validated in the service: known slugs, non-negative
   *  amounts, deduped by category+size). */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Get('tiers')
  tiers() {
    return this.svc.getCategoryTiers();
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Patch('tiers')
  updateTiers(
    @Body()
    b: { tiers?: { category: string; size?: string; amount: number }[] },
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.setCategoryTiers(b?.tiers ?? [], u);
  }
  /** R35 (P1-4/P1-5) — run the daily subscription job on demand
   *  (owner panel button + verifiers): grace expiry, past-due
   *  suspension, due reminders, registered daily tasks. Returns the
   *  run report. The job also runs on a 24h timer from boot. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('admin/run-daily-job')
  runDailyJob(@Body() b?: { date?: string }) {
    // P2-2: تاريخ مستقبلي على زر يدوي كان يعلّق تجارًا وينهي
    // تجارب/رسومًا قبل أوانها — السقف النهاردة (القاهرة).
    if (b?.date && !isRealDateStr(b.date)) {
      throw new BadRequestException(
        'تاريخ تشغيل المهمة اليومية لازم يكون تاريخًا حقيقيًا بصيغة YYYY-MM-DD',
      );
    }
    if (b?.date && b.date > dayStr(new Date())!) {
      throw new BadRequestException(
        'تاريخ تشغيل المهمة اليومية ما ينفعش يكون في المستقبل',
      );
    }
    const d = b?.date ? new Date(b.date + 'T12:00:00') : undefined;
    return this.scheduler.runDailyJob(d);
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Get('admin/daily-job')
  dailyJob() {
    return { lastRun: this.scheduler.getLastRun() };
  }
  /** R35 (P1-5) — send one due reminder to a vendor NOW (owner
   *  panel button; same method the daily job calls, forced). */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/send-reminder')
  sendReminder(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.sendDueReminder(id, { force: true, actorId: u.id });
  }
  /** تدفق التفعيل (أحمد 2026-12-10): حالة تفعيل تاجر (لصاحبه/
   *  المالك/موظف payments.view)، ضغطة «موافق» من التاجر، منح
   *  فترة تجربة من المالك، وتغيير الرسوم بتاريخ تنفيذ. زر «سماح
   *  بالنشر الأول» ومساره اتشالوا — التفعيل هو البوابة. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.view')
  @Get('vendor/:vendorId/activation')
  activation(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.vendorActivationView(id, u);
  }
  @Post('vendor/:vendorId/agree-terms') agreeTerms(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.agreeVendorTerms(u, id);
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/grant-trial')
  grantTrial(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() dto: { days?: number },
  ) {
    return this.svc.grantVendorTrial(u, id, dto ?? {});
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/change-fees')
  changeFees(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body()
    dto: {
      amountMonthly?: number;
      commissionPercent?: number;
      revenueModel?: string;
      effectiveDate?: string;
    },
  ) {
    return this.svc.changeVendorFees(u, id, dto ?? {});
  }
  /** كشف العمولة الشهري (أحمد 2026-12-09): تسوية عمولة شهر — كشف
   *  + إشعار لكل تاجر عليه عمولة > 0. {period: 'YYYY-MM'} اختياري
   *  (افتراضيًا الشهر المنتهي). إعادة التشغيل آمنة (كشف موجود
   *  يُتخطى). المهمة اليومية تشغّلها في أول كل شهر تلقائيًا. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('admin/run-commission-settlement')
  runCommissionSettlement(
    @CurrentUser() u: AuthedUser,
    @Body() b: { period?: string },
  ) {
    // P2-2: لا تسوية لفترة مستقبلية من الزر اليدوي.
    if (b?.period && b.period > dayStr(new Date())!.slice(0, 7)) {
      throw new BadRequestException(
        'فترة تسوية العمولة ما ينفعش تكون في المستقبل',
      );
    }
    return this.svc.runMonthlyCommissionSettlement(b?.period, u.id);
  }
  /** سويب تذكيرات/تصعيد تأخير العمولة (الحالة ج): {date} اختياري
   *  (افتراضيًا اليوم) — للتذكير اليومي والتصعيد بعد أسبوع. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('admin/run-commission-reminders')
  runCommissionReminders(
    @CurrentUser() u: AuthedUser,
    @Body() b: { date?: string },
  ) {
    // P2-2: سويب بتاريخ مستقبلي يصعّد كشوفًا قبل مهلتها.
    if (b?.date && !isRealDateStr(b.date)) {
      throw new BadRequestException(
        'تاريخ سويب العمولة لازم يكون تاريخًا حقيقيًا بصيغة YYYY-MM-DD',
      );
    }
    if (b?.date && b.date > dayStr(new Date())!) {
      throw new BadRequestException(
        'تاريخ سويب العمولة ما ينفعش يكون في المستقبل',
      );
    }
    return this.svc.runCommissionReminderSweep(b?.date);
  }
  /** كشوف عمولة تاجر (الأحدث أولًا) — المالك أو صاحب النشاط. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.view')
  @Get('vendor/:vendorId/commission-statements')
  commissionStatements(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.listCommissionStatements(u, id);
  }
  /** المفوَّض لقرارات مدفوعات التجار (تصعيد تأخير العمولة): قراءة
   *  وضبط من المالك. {userId: null} يلغي التفويض (يعود للمالك). */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Get('admin/commission-escalation-delegate')
  commissionDelegate() {
    return this.svc.getCommissionEscalationDelegate();
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Patch('admin/commission-escalation-delegate')
  setCommissionDelegate(
    @CurrentUser() u: AuthedUser,
    @Body() b: { userId?: string | null },
  ) {
    return this.svc.setCommissionEscalationDelegate(u, b ?? {});
  }
  /** تمديد مهلة عمولة تاجر (أحمد 2026-12-11): أحمد أو صاحب
   *  صلاحية التواصل مع التاجر وفريقه (subscriptions.manage).
   *  {days} أو {until}، وstatementId اختياري لكشف بعينه. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/commission-extend')
  commissionExtend(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() b: { days?: unknown; until?: unknown; statementId?: string },
  ) {
    return this.svc.extendCommissionDeadline(u, id, b ?? {});
  }
  /** زر «تجميد النشاط» / فكه (أحمد 2026-12-11): {frozen: boolean,
   *  reason?} — أحمد أو صاحب صلاحية subscriptions.manage. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/freeze')
  vendorFreeze(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() b: { frozen?: unknown; reason?: unknown },
  ) {
    return this.svc.setVendorActivityFrozen(u, id, b ?? {});
  }
  /** Fix round 10 (board D-01) — ONE call for the whole owner panel
   *  instead of 42 parallel per-vendor calls (see
   *  vendorSubscriptionViews): GET /subscriptions/batch?vendorIds=id1,id2,...
   *  Returns the same per-vendor view objects as
   *  GET /subscriptions/vendor/:vendorId, in the order found. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.view')
  @Get('batch')
  batch(@Query('vendorIds') vendorIds?: string, @CurrentUser() u?: AuthedUser) {
    const ids = (vendorIds ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return this.svc.vendorSubscriptionViews(ids, u);
  }
  // Fix round 10 — this route used to carry NO PermissionsGuard, so
  // ANY signed-in user could read ANY vendor's subscription standing
  // (the @RequirePermissions metadata was inert without the guard).
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.view')
  @Get('vendor/:vendorId')
  vendorSub(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.vendorSubscriptionView(id, u);
  }
  /** R35 (settings C-D1) — accrued commission owed for ONE vendor
   *  (accrued − paid). Owner-only (subscriptions.manage): vendors
   *  hold subscriptions.view for their own vendor/:id view, so .view
   *  here would leak every vendor's commission debt. The same
   *  figures already ride on every buildSubscriptionSummary row
   *  (subscribers list, dues summary); this is the single-vendor
   *  call F-Subs' views use. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Get('vendor/:vendorId/commission-owed')
  commissionOwed(@Param('vendorId') id: string) {
    return this.svc.commissionOwedFor(id);
  }
  /** R65 — accrued commission owed for ONE vendor WITH the per-order
   *  breakdown (GET /subscriptions/vendor/:vendorId/commission).
   *  Owner + that vendor only (assertSubscriptionReader inside the
   *  service — subscriptions.view alone would open every vendor's
   *  commission debt, the same reason the subscription view is gated
   *  that way). Response: { vendorId, businessName, revenueModel,
   *  commissionPercent, accrued, paid, owed, orders: [{ orderId,
   *  orderNumber, total, commission }] }. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.view')
  @Get('vendor/:vendorId/commission')
  commissionDetail(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.commissionDetailFor(id, u);
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId')
  createSub(
    @Param('vendorId') id: string,
    @Body('planId') planId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.createSubscription(id, planId, u);
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Get('due/list')
  due() {
    return this.svc.listDue(7);
  }
  /** R18 «المشتركين»: per-subscriber subscription view + totals.
   *  Query: ?from=YYYY-MM-DD&to=YYYY-MM-DD&q=text. Owner-only in
   *  practice (subscriptions.manage); the frontend tab is owner-only.
   *  (Round 22 W3 note: this was briefly widened to
   *  subscriptions.view for the accountant's dashboard cards, then
   *  reverted — VENDORS also hold subscriptions.view (for their own
   *  vendor/:id view), so .view here would leak the whole platform's
   *  subscriber list to every vendor. The accountant reads the dues
   *  summary via GET /admin/reports/dues instead, gated on
   *  admin.reports, which vendors do not hold.) */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Get('admin/subscribers')
  subscribers(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listSubscribers({ from, to, q, limit, offset });
  }
  /** Revenue-followup-1 W2 (D3) — owner-only subscription/commission
   *  ledger for the finance tab's «سجل العمليات المالية» (see
   *  listLedgerPayments). Same guard as the subscribers list: vendors
   *  hold subscriptions.view for their own vendor/:id view, so .view
   *  here would leak the whole platform's payment ledger. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Get('admin/payments')
  async ledgerPayments(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('meta') meta?: string,
    @Res({ passthrough: true })
    res?: { setHeader?: (name: string, value: string) => unknown },
  ) {
    // Page metadata ALWAYS in headers (array body unchanged for
    // existing consumers); ?meta=1 returns {items,page} in body.
    // The 1000-row cap is therefore never a silent truncation.
    const { items, page } = await this.svc.listLedgerPaymentsPage({
      limit,
      offset,
    });
    res?.setHeader?.('X-Total-Count', String(page.totalRows));
    res?.setHeader?.('X-Ledger-Limit', String(page.limit));
    res?.setHeader?.('X-Ledger-Offset', String(page.offset));
    res?.setHeader?.('X-Ledger-Truncated', String(page.truncated));
    if (page.nextOffset !== null) {
      res?.setHeader?.('X-Ledger-Next-Offset', String(page.nextOffset));
    }
    return meta === '1' || meta === 'true' ? { items, page } : items;
  }
  /** G1/F10 — dashboard dues alert: the SAME summary rows as the
   *  subscribers list, aggregated (totalOwed, overdue list,
   *  allSettled). The frontend alert must read this, not local data.
   *  Owner-only (subscriptions.manage); the accountant's dashboard
   *  cards read the same summary via GET /admin/reports/dues. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Get('admin/dues')
  dues() {
    return this.svc.duesSummary();
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post(':id/mark-cash-paid')
  cashPaid(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body()
    b: {
      months?: number;
      periods?: string[];
      amount?: number;
      method?: string;
      idempotencyKey?: string;
    },
  ) {
    return this.svc.markCashPaid(id, u, {
      months: b?.months !== undefined ? Number(b.months) : undefined,
      periods: b?.periods,
      idempotencyKey: b?.idempotencyKey,
      amount: b?.amount !== undefined ? Number(b.amount) : undefined,
      method: b?.method,
    });
  }
  /** R35 (D-1) — the owner records a subscription payment in ANY of
   *  the four methods (cash / wallet / InstaPay / bank transfer).
   *  Body: { method?, receiptNumber? } — amount is always the plan
   *  price. Mirrors the commission endpoint below. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post(':id/record-payment')
  recordPayment(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: RecordSubscriptionPaymentDto,
  ) {
    return this.svc.recordSubscriptionPayment(id, u, dto ?? {});
  }
  /** R35 (D-1) — Ahmed's registered payment details (bank / wallets /
   *  InstaPay) a merchant pays his subscription TO. Any signed-in
   *  vendor can read them (subscriptions.view); the owner or a
   *  subscriptions.manage delegate can change them (step-up +
   *  masked audit row in the service). */
  // بلا RequirePermissions هنا عمدًا: البوابة OR (subscriptions.view
  // أو ads.create) والحارس يفرض AND — الفحص في الخدمة.
  @Get('owner-payment-details') ownerPaymentDetails(
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.getOwnerPaymentDetailsFor(u);
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Patch('owner-payment-details')
  setOwnerPaymentDetails(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: OwnerPaymentDetailsDto,
  ) {
    return this.svc.setOwnerPaymentDetails(u, dto ?? {});
  }
  /** R35 (D-1) — the merchant submits his subscription-payment receipt
   *  (method + amount + receipt number). Creates a PENDING row only —
   *  no ledger write until the owner confirms it. */
  @Post('vendor/:vendorId/submit-receipt') submitReceipt(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: SubmitSubscriptionReceiptDto,
  ) {
    // R65 reconciliation: kind 'commission' is the frontend's alias for
    // the dedicated commission-receipt endpoint — same guards, same
    // owed cap, same one-pending-per-kind rule.
    if (dto.kind === 'commission')
      return this.svc.submitCommissionReceipt(u, vendorId, dto);
    return this.svc.submitSubscriptionReceipt(u, vendorId, dto);
  }
  /** R65 — the merchant submits his COMMISSION-payment receipt
   *  (method + amount + receipt number). Creates a PENDING row only —
   *  no ledger write until the owner confirms it (the confirm/reject
   *  routes below branch on the receipt kind). */
  @Post('vendor/:vendorId/submit-commission-receipt') submitCommissionReceipt(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: SubmitSubscriptionReceiptDto,
  ) {
    return this.svc.submitCommissionReceipt(u, vendorId, dto);
  }
  /** R35 (D-1) — owner-only queue of pending subscription receipts. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Get('receipts/pending')
  pendingReceipts() {
    return this.svc.listPendingSubscriptionReceipts();
  }
  /** دفع المستحقات (أحمد 2026-12-08 22:24): محفظة المالك — الإيصالات
   *  المعلقة بانتظار التأكيد + ما حُصّل فعلًا. المالك فقط. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Get('owner-wallet')
  ownerWallet(@CurrentUser() u: AuthedUser) {
    return this.svc.ownerWallet(u);
  }
  /** دفع المستحقات: إيصالات تاجر واحد — التاجر نفسه أو المالك. */
  @Get('vendor/:vendorId/receipts') vendorReceipts(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.vendorReceipts(u, vendorId);
  }
  /** R35 (D-1) — owner confirms a pending receipt: the ledger row +
   *  paid subscription + reactivation happen here, and only here. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('receipts/:id/confirm')
  confirmReceipt(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body('reason') reason?: string,
  ) {
    return this.svc.confirmSubscriptionReceipt(u, id, reason);
  }
  /** R35 (D-1) — owner rejects a pending receipt (no money moves). */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('receipts/:id/reject')
  rejectReceipt(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body('reason') reason?: string,
  ) {
    return this.svc.rejectSubscriptionReceipt(u, id, reason);
  }
  /** R35 (D-2) — manual trigger for the due-sweep (reminders +
   *  auto-suspension). Body: { vendorId? (one vendor only), force?
   *  (bypass the once-per-hour throttle) }. The sweep also runs on
   *  every owner dues/subscribers/due-list read. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('admin/due-sweep')
  dueSweep(
    @CurrentUser() u: AuthedUser,
    @Body() b: { vendorId?: string; force?: boolean },
  ) {
    return this.svc.runDueSubscriptionSweep({
      vendorId: b?.vendorId,
      force: !!b?.force,
      actor: u,
    });
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post(':id/extend-grace')
  extend(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body('days') days: number,
  ) {
    // R4-D463: omitted days keep the 7-day default; a PROVIDED
    // invalid value reaches the service and is rejected, never
    // silently converted to 7.
    return this.svc.extendGrace(
      id,
      u,
      days === undefined || days === null ? 7 : Number(days),
    );
  }
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/suspend')
  suspend(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.suspendVendor(id, u);
  }
  /** R45 (owner-options G3-1) — terminate a subscription (distinct
   *  from suspend): POST /subscriptions/vendor/:vendorId/cancel. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/cancel')
  cancel(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.cancelVendorSubscription(id, u);
  }
  /** Fix round 15 (R-31b) — rebind wrongly-bound subscriptions to
   *  their vendor's own section plan (see `healPlanBindings`). */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('admin/heal-plan-bindings')
  healPlanBindings(@CurrentUser() u: AuthedUser) {
    return this.svc.healPlanBindings(u);
  }
  /** D3 — single owner endpoint that FULLY re-activates a vendor:
   *  clears the vendor suspension + the subscription suspension + any
   *  grace flag, so ordering works again immediately. R46 — optional
   *  body { tz }: the caller's IANA zone, so the granted grace counts
   *  «today+7» in the grantor's calendar (Asia/Kuwait for the owner);
   *  omitted/invalid keeps the app TZ (Cairo), as before. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/reactivate')
  reactivate(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() body?: { tz?: string },
  ) {
    return this.svc.reactivateVendor(id, u, body?.tz ?? null);
  }
  /** D8c — merchant -> Ahmed commission paid (cash / wallet / InstaPay /
   *  bank). Body: { amount, method? } — method defaults to 'cash'. */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/commission-cash-paid')
  commissionCashPaid(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() b: { amount?: number; method?: string; idempotencyKey?: string },
  ) {
    return this.svc.markCommissionCashPaid(
      id,
      u,
      Number(b?.amount),
      b?.method ?? 'cash',
      b?.idempotencyKey,
    );
  }
}

/** G7 — unified join requests (vendors + couriers, one owner list).
 *  Owner-only: vendors.approve is an admin-only permission. */
@Controller('join-requests')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('vendors.approve')
export class JoinRequestsController {
  constructor(private svc: PeopleService) {}
  @Get() list() {
    return this.svc.listJoinRequests();
  }
}

@Controller('notifications')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('notifications.view')
export class NotificationsController {
  constructor(private svc: PeopleService) {}
  /** Fix round 18 (B-04) — pagination: ?limit= (default 50, clamped
   *  [1, 100]) and ?before= (ISO-8601; older rows). Plain array still.
   *  F32 (search-export): ?beforeId= completes the (createdAt, id)
   *  keyset so equal-timestamp rows are never skipped between pages;
   *  ?q= searches title/body server-side. */
  @Get() list(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
    @Query('beforeId') beforeId?: string,
    @Query('q') q?: string,
  ) {
    return this.svc.listNotifications(u, { limit, before, beforeId, qtext: q });
  }
  @Get('unread-count') unread(@CurrentUser() u: AuthedUser) {
    return this.svc.unreadCount(u.id);
  }
  /** R35 (S11-D-09) — POST /notifications/read-all (registered before
   *  ':id/read' so the literal route can never be read as an id). */
  @Post('read-all') readAll(@CurrentUser() u: AuthedUser) {
    return this.svc.markAllRead(u.id);
  }
  /** Fix round 14, B6 (note 39) — manual trigger for the orphan sweep
   *  (capacity P1-2: the ONLY trigger; bell reads never sweep).
   *  Owner-only inside the service; guard is notifications.view. */
  @Post('cleanup-orphans') cleanup(@CurrentUser() u: AuthedUser) {
    return this.svc.cleanupOrphanNotifications(u, true);
  }
  @Post(':id/read') read(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.markRead(u.id, id);
  }
  /** R45 (owner-options G6-1) — delete one notification / clear all.
   *  The empty-path DELETE is the clear-all; ':id' is one row. */
  @Delete() clearAll(@CurrentUser() u: AuthedUser) {
    return this.svc.clearAllNotifications(u.id);
  }
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteNotification(u.id, id);
  }
}

@Module({
  imports: [
    PushModule,
    TypeOrmModule.forFeature([
      Address,
      Courier,
      Subscription,
      SubscriptionPlan,
      SubscriptionPayment,
      PlanPriceHistory,
      VendorTermsHistory,
      SubscriptionPaymentReceipt,
      AppConfig,
      Notification,
      Vendor,
      AuditLog,
      User,
      Category,
      Delivery,
      RefundRequest,
      WalletLedgerEntry,
      SupportTicket,
      PaymentReceipt,
      DeliveryFee,
      DeliveryCompany,
      DeliveryCompanyRateHistory,
      DeliveryCompanyPayment,
      CommissionStatement,
      VendorTeamMember,
      VendorTeamInvitation,
      RoleEntity,
      Employee,
    ]),
  ],
  providers: [PeopleService, SubscriptionSchedulerService],
  controllers: [
    AddressesController,
    CouriersController,
    VendorTeamInvitationsController,
    MyTeamInvitationsController,
    VendorDeliveryCompanyController,
    DeliveryCompaniesController,
    DeliveryCompanyAdminController,
    SubscriptionsController,
    JoinRequestsController,
    NotificationsController,
  ],
  exports: [PeopleService, SubscriptionSchedulerService],
})
export class PeopleModule {}
