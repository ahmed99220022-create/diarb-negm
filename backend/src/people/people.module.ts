// People module: customer addresses, courier self-registration + admin
// approval, vendor subscriptions (plans, cash-paid marking, grace extension,
// suspension), notifications.
import {
  CategoryTiersBodyDto,
  CleanupOrphansBodyDto,
  CommissionCashPaidBodyDto,
  CourierPermissionsBodyDto,
  DateBodyDto,
  DaysBodyDto,
  DelegateBodyDto,
  ExtendDeadlineBodyDto,
  FrozenBodyDto,
  MarkCashPaidBodyDto,
  PeriodBodyDto,
  SweepBodyDto,
  TzBodyDto,
  VendorFeesBodyDto,
} from '../body-dtos';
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
  HttpException,
  HttpCode,
  HttpStatus,
  ValidationPipe,
  Optional,
  Inject,
  Res,
} from '@nestjs/common';
import { seedHealEnabled } from '../env-bool';
import { withEnsureAdvisoryLock } from '../ensure-lock';
import { redactLogString } from '../observability';
import { returningRows } from '../returning-rows';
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
  LessThan,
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
  IsObject,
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
  paymentMethodValueValid,
} from '../entities';
import { platformOwnerEmail } from '../platform-owner';
import { fillRowsWithStaleMask } from '../content-i18n';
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
  courierGpsJumpRejected,
  isWithinServiceArea,
} from '../delivery-math';
import {
  normalizeReceiptRef,
  isValidReceiptRef,
  RECEIPT_REF_INVALID_AR,
  sha256Hex,
} from '../receipt-antifraud';
import {
  parseOwnReceiptPhotoRef,
  fetchAppReceiptPhotoBytes,
  RECEIPT_PHOTO_NOT_APP_ISSUED_AR,
} from '../uploads/uploads.module';
import {} from '../product-contract';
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
  isEgyptianMobile,
  normalizeEgyptianPhone,
  realPhone,
} from '../common';
import type { AuthedUser } from '../common';
import { assertStepUpFor } from '../auth/session-revoke';
import { employeeTemplatePermissions } from '../role-permissions';
import {
  PermissionsGuard,
  RequirePermissions,
  isPlatformOwnerRow,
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
  legacyPaidUntil,
  trialEndAfterGrant,
} from './subscription-math';
import { sharedLimiter, type SharedLimiter } from '../scale/shared-limiter';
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
  /** ADV5-GEO P1-4: optional destination pin captured in the
   *  address form («حدّد موقعي») — rides to the order as
   *  deliveryLat/Lng so «المندوب قرب منك» can actually fire. */
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number | null;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number | null;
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
  @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number | null;
  @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number | null;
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
  /** P2 mutations run2: wrong-field trap — `subscriptionAmount`
   *  used to be silently dropped, leaving the company unbillable.
   *  Declared only so the service can reject it loudly. */
  @IsOptional() subscriptionAmount?: unknown;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  commissionPercent?: number;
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
  /** P2 mutations run2: wrong-field trap — `subscriptionAmount`
   *  used to be silently dropped, leaving the company unbillable.
   *  Declared only so the service can reject it loudly. */
  @IsOptional() subscriptionAmount?: unknown;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  commissionPercent?: number;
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
/** بحث مرشح الفريق (2026-12-22): الاسم+الموبايل في جسم POST لا في
 *  الـURL — باراميترات GET قد تصل لسجلات وسيطة وكاش المتصفح بمفتاح
 *  يحمل الاسم والرقم. نفس حدود DTO الدعوة، وقاعدة أحمد كما هي في
 *  الخدمة: الاتنين معًا، موبايل 100٪، اسم ≥70٪، لا دعوة عمياء. */
export class TeamCandidateSearchDto {
  @IsString() @IsNotEmpty() @MaxLength(255) name!: string;
  @IsString() @IsNotEmpty() @MaxLength(32) phone!: string;
}
/** رد GET بحث المرشح القديم: 426 بنفس شكل client-version middleware
 *  (code/message) حتى تفتح الواجهة القديمة تنبيه التحديث. */
export function teamCandidateSearchUpdateRequired(): HttpException {
  return new HttpException(
    {
      statusCode: 426,
      code: 'CLIENT_UPDATE_REQUIRED',
      message:
        'فيه إصدار جديد من المنصة ولازم تحدّث الصفحة قبل ما تكمل — حمّل الصفحة تاني وحاول مرة أخرى.',
    },
    426,
  );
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
  /** GEO-EXTRA P2-1: browser-reported accuracy (metres), required by updateLocation on every fix
   *  for older clients; a fix worse than the service threshold is
   *  refused server-side instead of pinning a fake nearest spot. */
  @IsOptional() @IsNumber() @Min(0) @Max(100000) accuracy?: number;
}
export class PlanDto {
  @IsString() @IsNotEmpty() @MaxLength(255) nameAr!: string;
  @IsOptional() @IsString() @MaxLength(128) categoryId?: string;
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0, {
    message:
      'سعر الباقة الشهري لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر',
  })
  @Max(99999999.99)
  priceMonthly!: number;
  @IsOptional() @IsObject() features?: Record<string, unknown>;
}
/** R4-D460: real all-optional DTO for PATCH plans/:id (was Partial<>).
 *  R4-D462 (train 19): same caps as create (silent-clean-merge trap). */
export class UpdatePlanDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(255) nameAr?: string;
  @IsOptional() @IsString() @MaxLength(128) categoryId?: string;
  @IsOptional()
  @IsNumber(
    // Subs-wallet adv5 P2-8: same 2-decimal cap as create — a
    // 3-decimal price used to round in the DB away from the
    // audit/response value.
    { maxDecimalPlaces: 2 },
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
  @IsOptional() @IsObject() features?: Record<string, unknown>;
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
  /** Coverage1 P2-18: wiping ALL owner payment details needs this
   *  explicit confirmation — an empty PATCH used to clear silently. */
  @IsOptional() @IsBoolean() confirmClear?: boolean;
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

export interface ByModelRow {
  vendorId: string;
  revenueModel?: string | null;
  amountMonthly?: number | string | null;
  totalPaidLifetime?: number | string | null;
  paidThisMonth?: number | string | null;
  owedAmount?: number | string | null;
  commissionOwed?: number | string | null;
  commissionPaid?: number | string | null;
}
export function byModelBreakdownRows(
  rows: ByModelRow[],
  extraCommissionRows: ByModelRow[] = [],
) {
  const blank = () => ({
    vendorCount: 0,
    totalMonthly: 0,
    totalPaidLifetime: 0,
    totalPaidThisMonth: 0,
    totalOwed: 0,
    totalCommissionOwed: 0,
    totalCommissionPaid: 0,
  });
  const out: Record<string, ReturnType<typeof blank>> = {
    subscription: blank(),
    commission: blank(),
    both: blank(),
  };
  for (const r of rows) {
    const m: string = r.revenueModel ?? 'subscription';
    const b = out[m] ?? (out[m] = blank());
    b.vendorCount += 1;
    b.totalMonthly = round2(b.totalMonthly + Number(r.amountMonthly ?? 0));
    b.totalPaidLifetime = round2(
      b.totalPaidLifetime + Number(r.totalPaidLifetime ?? 0),
    );
    b.totalPaidThisMonth = round2(
      b.totalPaidThisMonth + Number(r.paidThisMonth ?? 0),
    );
    b.totalOwed = round2(b.totalOwed + Number(r.owedAmount ?? 0));
    b.totalCommissionOwed = round2(
      b.totalCommissionOwed + Number(r.commissionOwed ?? 0),
    );
    b.totalCommissionPaid = round2(
      b.totalCommissionPaid + Number(r.commissionPaid ?? 0),
    );
  }
  const inRows = new Set(rows.map((r) => r.vendorId));
  for (const r of extraCommissionRows) {
    if (inRows.has(r.vendorId)) continue;
    inRows.add(r.vendorId);
    const m: string = r.revenueModel ?? 'subscription';
    const b = out[m] ?? (out[m] = blank());
    b.totalCommissionOwed += Number(r.commissionOwed ?? 0);
    b.totalCommissionPaid += Number(r.commissionPaid ?? 0);
  }
  // Money-adv7 P2-3: piastre-exact buckets (float sums drifted).
  for (const b of Object.values(out)) {
    b.totalMonthly = round2(b.totalMonthly);
    b.totalPaidLifetime = round2(b.totalPaidLifetime);
    b.totalPaidThisMonth = round2(b.totalPaidThisMonth);
    b.totalOwed = round2(b.totalOwed);
    b.totalCommissionOwed = round2(b.totalCommissionOwed);
    b.totalCommissionPaid = round2(b.totalCommissionPaid);
  }
  return out;
}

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

  /** Coverage-API P2-3: audit rows for money/admin writes that had
   *  none (plan create, subscription/commission receipt submit).
   *  Amounts/method/receipt number only — never payment values. */
  private async writeAudit(
    actorId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    resourceName: string | null,
    details: Record<string, unknown> = {},
  ) {
    await this.audit.save(
      this.audit.create({
        actorId,
        actorName: await this.auditActorName(actorId),
        action,
        resourceType,
        resourceId,
        resourceName,
        details,
      }),
    );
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
    street?: string | null,
  ): Promise<void> {
    const areaText = area?.trim();
    if (!areaText || (!place.placeName && !place.zoneId)) return;
    // ADV5 P2-7 / GEO P1-5: the free-text street is part of the
    // real address — a known far-village name in the street with
    // a city pricing place is fee evasion, even when `area` itself
    // was typed as the city.
    const streetZone = street?.trim() ? areaZoneId(street) : null;
    if (streetZone && place.zoneId && streetZone !== place.zoneId) {
      throw new BadRequestException(
        'مكان التسعير مش مطابق لعنوان الشارع — اختر مكان التوصيل الصحيح لعنوانك',
      );
    }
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
  /** Coverage1 P2-14 bounds. */
  static readonly MAX_ADDRESSES_PER_USER = 30;
  private cleanAddressFields(dto: { street?: string; phone?: string }): {
    street?: string;
    phone?: string;
  } {
    const out: { street?: string; phone?: string } = {};
    if (dto.street !== undefined) {
      const street = typeof dto.street === 'string' ? dto.street.trim() : '';
      if (!street)
        throw new BadRequestException(
          'شارع العنوان إجباري وماينفعش يكون مسافات',
        );
      out.street = street;
    }
    if (dto.phone !== undefined) {
      const phone = realPhone(dto.phone);
      if (!phone || !isEgyptianMobile(phone))
        throw new BadRequestException(
          'رقم موبايل التوصيل لازم يكون رقمًا مصريًا صحيحًا (01 + 9 أرقام)',
        );
      out.phone = normalizeEgyptianPhone(phone);
    }
    return out;
  }
  /** Serialize one user's address writes (default-flag races:
   *  two concurrent first-creates both became default). */
  private async withAddressLock<T>(
    userId: string,
    fn: (addresses: Repository<Address>) => Promise<T>,
  ): Promise<T> {
    if (this.ds && typeof this.ds.transaction === 'function') {
      return this.ds.transaction(async (mgr) => {
        await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `addresses:${userId}`,
        ]);
        return fn(mgr.getRepository(Address));
      });
    }
    return fn(this.addresses);
  }
  async listAddresses(userId: string) {
    const rows = await this.addresses.find({
      where: { userId },
      order: { isDefault: 'DESC', createdAt: 'DESC' },
      take: 100,
    });
    // i18n8 stale-rest: the address owner keeps his manual label
    // text plus the stale marker (counterparts get it masked in
    // the order/delivery presenters).
    return fillRowsWithStaleMask(this.ds, 'addresses', rows, true);
  }
  /** ADV5-GEO P1-4/P1-5: an address pin is a pair inside the
   *  service area, or absent — never half a pin or another city. */
  private assertAddressPin(
    lat: number | null | undefined,
    lng: number | null | undefined,
  ): void {
    if (lat == null && lng == null) return;
    if (
      lat == null ||
      lng == null ||
      !isWithinServiceArea(Number(lat), Number(lng))
    ) {
      throw new BadRequestException(
        'دبوس موقع العنوان لازم يكون كاملًا وداخل نطاق خدمة المدينة',
      );
    }
  }
  async createAddress(userId: string, dto: AddressDto) {
    const clean = this.cleanAddressFields({
      street: dto.street,
      phone: dto.phone,
    });
    // City/place resolution reads stay outside the write lock.
    const city = dto.city?.trim()
      ? dto.city.trim()
      : await this.configuredCityName();
    const governorate = dto.governorate?.trim()
      ? dto.governorate.trim()
      : await this.configuredGovernorate();
    const place = await this.resolveAddressPlace(dto.placeName, dto.zoneId);
    await this.assertAddressPlaceMatchesArea(dto.area, place, dto.street);
    this.assertAddressPin(dto.lat, dto.lng);
    return this.withAddressLock(userId, async (addresses) => {
      const count = await addresses.count({ where: { userId } });
      if (count >= PeopleService.MAX_ADDRESSES_PER_USER)
        throw new BadRequestException(
          `وصلت لأقصى عدد عناوين (${PeopleService.MAX_ADDRESSES_PER_USER}) — امسح عنوان قديم الأول`,
        );
      // R35 (D-56/D10): the FIRST address is always the default — an
      // explicit isDefault:false on it used to leave the customer with
      // no default at all. A later address is default only when asked.
      const isDefault = count === 0 ? true : !!dto.isDefault;
      if (isDefault) {
        await addresses.update(
          { userId, isDefault: true },
          { isDefault: false },
        );
      }
      const { street: _s, phone: _p, ...rest } = dto;
      void _s;
      void _p;
      return addresses.save(
        addresses.create({
          ...rest,
          street: clean.street!,
          phone: clean.phone!,
          userId,
          city,
          governorate,
          isDefault,
          zoneId: place.zoneId,
          placeName: place.placeName,
        }),
      );
    });
  }
  /** R35 (D-56/D9+D10) — only the whitelisted address fields are ever
   *  assigned (userId/id/timestamps can no longer be smuggled in even
   *  if a caller bypasses the controller pipe), and unsetting the SOLE
   *  default is refused — set another address default first. */
  async updateAddress(userId: string, id: string, dto: UpdateAddressDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('العنوان غير موجود');
    return this.withAddressLock(userId, (addresses) =>
      this.updateAddressLocked(addresses, userId, id, dto),
    );
  }
  private async updateAddressLocked(
    addresses: Repository<Address>,
    userId: string,
    id: string,
    dto: UpdateAddressDto,
  ) {
    const a = await addresses.findOne({ where: { id, userId } });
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
        'lat',
        'lng',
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
    const cleanPatch = this.cleanAddressFields({
      street: patch.street,
      phone: patch.phone,
    });
    if (cleanPatch.street !== undefined) patch.street = cleanPatch.street;
    if (cleanPatch.phone !== undefined) patch.phone = cleanPatch.phone;
    if (patch.isDefault === false && a.isDefault) {
      const defaults = await addresses.count({
        where: { userId, isDefault: true },
      });
      if (defaults <= 1)
        throw new BadRequestException(
          'ماينفعش تلغي العنوان الافتراضي الوحيد — حدّد عنوان تاني افتراضي الأول',
        );
    }
    if (patch.isDefault) {
      await addresses.update({ userId, isDefault: true }, { isDefault: false });
    }
    if (dto.lat !== undefined || dto.lng !== undefined) {
      this.assertAddressPin(
        dto.lat !== undefined ? dto.lat : a.lat,
        dto.lng !== undefined ? dto.lng : a.lng,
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
      await this.assertAddressPlaceMatchesArea(
        a.area,
        {
          placeName: a.placeName ?? null,
          zoneId: a.zoneId ?? null,
        },
        a.street,
      );
    }
    return addresses.save(a);
  }
  async deleteAddress(user: AuthedUser, id: string) {
    // Fix round 10 — the owner (platform owner, DB role admin) may
    // delete ANY address; the address owner may delete his own. The
    // old code only matched the caller's own id, so the owner got a
    // 404 deleting a customer's address and the shops address-delete
    // button was dead for him. Strangers still get a 404 (no leak).
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('العنوان غير موجود');
    const probe = await this.addresses.findOne({ where: { id } });
    if (!probe) throw new NotFoundException('العنوان غير موجود');
    if (probe.userId !== user.id) {
      const dbUser = await this.users.findOne({ where: { id: user.id } });
      if (!dbUser || dbUser.role !== 'admin')
        throw new NotFoundException('العنوان غير موجود');
    }
    // Coverage1 P2-14: delete+promote under the owner's address lock
    // so a concurrent create/update cannot leave zero/two defaults.
    return this.withAddressLock(probe.userId, async (addresses) => {
      const a = await addresses.findOne({ where: { id } });
      if (!a) throw new NotFoundException('العنوان غير موجود');
      await addresses.remove(a);
      // R35 (D-56/D10): deleting the default promotes the OLDEST
      // remaining address of the same owner, so exactly one default
      // always survives (promotion is by the address owner's id, not
      // the caller's — the owner may delete someone else's address).
      if (a.isDefault) {
        const next = await addresses.find({
          where: { userId: a.userId },
          order: { createdAt: 'ASC' },
          take: 1,
        });
        if (next.length && !next[0].isDefault) {
          next[0].isDefault = true;
          await addresses.save(next[0]);
        }
      }
      return { deleted: true };
    });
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
  private courierView(c: Courier, self = false) {
    const company = c.company?.trim() ? c.company.trim() : null;
    const labelName = this.companyLabelName(company);
    // ADV5 P2-8 / GEO P2-1: explicit allowlist — the raw row spread
    // published licenseNo, the join note and a never-expiring last
    // position (possibly home) to the admin list and the courier's
    // company, even after suspension. License/note are self-only;
    // another reader sees the position only while it is fresh
    // (<=60 min, same rule as availableCouriers) and approved.
    const fresh =
      !!c.lastLocationAt &&
      new Date(c.lastLocationAt).getTime() >= Date.now() - 60 * 60 * 1000;
    const showPosition = self || (fresh && c.status === 'approved');
    return {
      id: c.id,
      userId: c.userId,
      company,
      companyId: c.companyId ?? null,
      affiliationSource: c.affiliationSource ?? null,
      vehicleType: c.vehicleType ?? null,
      ...(self ? { licenseNo: c.licenseNo ?? null, note: c.note ?? null } : {}),
      coverageAreas: c.coverageAreas ?? [],
      coverageAreasEn: c.coverageAreasEn ?? null,
      status: c.status,
      availability: c.availability,
      availabilitySource: c.availabilitySource ?? null,
      gpsAcknowledged: !!c.gpsAcknowledged,
      lat: showPosition && c.lat != null ? Number(c.lat) : null,
      lng: showPosition && c.lng != null ? Number(c.lng) : null,
      lastLocationAt: showPosition ? (c.lastLocationAt ?? null) : null,
      ratingAvg: Number(c.ratingAvg ?? 0),
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      // الاسم تحت الاسمين اللذين تقرأهما الواجهة (companyName ثم company).
      companyName: company,
      affiliationLabel: labelName ? `شركة ${labelName}` : 'حر',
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
    return this.courierView(saved, true);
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
    // i18n8 stale-rest: stale manual company nameEn masked in the
    // public registration list (original + label).
    const filled = await fillRowsWithStaleMask(
      this.ds,
      'delivery_companies',
      rows,
    );
    return filled.map((c) => ({
      id: c.id,
      name: c.name,
      nameEn: c.nameEn ?? null,
      ...(Array.isArray(c.translationStaleFields)
        ? {
            translationStaleFields: c.translationStaleFields,
            nameEnTranslationStale: true,
          }
        : {}),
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
    const allRowsRaw = await this.companies.find({
      order: { createdAt: 'DESC' },
    });
    // Owner/full reader keeps manual text + stale marker.
    const allRows = await fillRowsWithStaleMask(
      this.ds,
      'delivery_companies',
      allRowsRaw,
      true,
    );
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
   *  يُفتح صف شروط أول (validFrom = الآن). Coverage1 P1-6: مناديب
   *  يحملون الاسم نفسه كنص حر لا يُربطون تلقائيًا أبدًا — النص الحر
   *  ادّعاء ذاتي، والربط صريح فقط (اختيار companyId/تعيين مالك/
   *  إضافة شركة). يُعاد عددهم unlinkedNameMatches للعلم فقط. */
  async createDeliveryCompany(
    admin: AuthedUser,
    dto: DeliveryCompanyCreateDto,
  ) {
    // Semantic-stage4 P2-S4-9a: authz FIRST — a non-owner must get
    // 403, not learn the field shape from the wrong-field trap.
    await this.assertOwner(admin, 'couriers.manage');
    if (dto.subscriptionAmount !== undefined)
      throw new BadRequestException(
        'الحقل الصحيح لمبلغ الاشتراك هو subscriptionAmountMonthly مش subscriptionAmount — الطلب اترفض ومفيش شركة اتعملت',
      );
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
    if (Math.abs(rate * 100 - Math.round(rate * 100)) > 1e-9)
      throw new BadRequestException('نسبة العمولة بحد أقصى رقمين عشريين');
    const actorName = await this.auditActorName(admin.id);
    const run = async (mgr: EntityManager | null) => {
      const companies = mgr
        ? mgr.getRepository(DeliveryCompany)
        : this.companies;
      const history = mgr
        ? mgr.getRepository(DeliveryCompanyRateHistory)
        : this.companyRateHistory;
      const audit = mgr ? mgr.getRepository(AuditLog) : this.audit;
      const couriers = mgr ? mgr.getRepository(Courier) : this.couriers;
      if (mgr)
        await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `delivery-company-name:${name.toLowerCase()}`,
        ]);
      const all = await companies.find();
      if (all.some((c) => c.name.trim().toLowerCase() === name.toLowerCase()))
        throw new ConflictException('في شركة توصيل بالاسم ده أصلًا');
      const saved = await companies.save(
        companies.create({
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
      await history.save(
        history.create({
          companyId: saved.id,
          revenueModel: dto.revenueModel,
          subscriptionAmountMonthly: amount,
          commissionPercent: rate,
          validFrom: new Date(),
          validTo: null,
        }),
      );
      // P1-6: count name matches, never link them.
      const allCouriers = await couriers.find({
        where: { companyId: IsNull() },
        select: { id: true, company: true },
      });
      const unlinkedNameMatches = allCouriers.filter(
        (c) => (c.company ?? '').trim().toLowerCase() === name.toLowerCase(),
      ).length;
      await audit.save(
        audit.create({
          actorId: admin.id,
          actorName,
          action: 'delivery_company.created',
          resourceType: 'delivery_company',
          resourceId: saved.id,
          resourceName: name,
          details: {
            revenueModel: dto.revenueModel,
            subscriptionAmountMonthly: amount,
            commissionPercent: rate,
            linkedCouriers: 0,
            unlinkedNameMatches,
          },
        }),
      );
      return {
        ...this.companyView(saved),
        linkedCouriers: 0,
        unlinkedNameMatches,
      };
    };
    try {
      return this.ds && typeof this.ds.transaction === 'function'
        ? await this.ds.transaction((mgr) => run(mgr))
        : await run(null);
    } catch (e) {
      if ((e as { code?: string })?.code === '23505')
        throw new ConflictException('في شركة توصيل بالاسم ده أصلًا');
      throw e;
    }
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
    // Semantic-stage4 P2-S4-9a: authz FIRST (see create).
    await this.assertOwner(admin, 'couriers.manage');
    if (dto.subscriptionAmount !== undefined)
      throw new BadRequestException(
        'الحقل الصحيح لمبلغ الاشتراك هو subscriptionAmountMonthly مش subscriptionAmount — الطلب اترفض ومفيش حاجة اتعدلت',
      );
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
        // Only couriers linked by companyId get the display-name sync.
        await this.couriers.update({ companyId: id }, { company: name });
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
    if (Math.abs(newRate * 100 - Math.round(newRate * 100)) > 1e-9)
      throw new BadRequestException('نسبة العمولة بحد أقصى رقمين عشريين');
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
    // Coverage1 P1-6: only couriers LINKED by companyId are
    // unlinked. A courier who merely typed this name as free text
    // keeps his own declaration — name equality is not affiliation.
    const mine = await this.couriers.find({ where: { companyId: id } });
    const actorName = await this.auditActorName(admin.id);
    const run = async (mgr: EntityManager | null) => {
      const couriers = mgr ? mgr.getRepository(Courier) : this.couriers;
      const team = mgr ? mgr.getRepository(VendorTeamMember) : this.team;
      const history = mgr
        ? mgr.getRepository(DeliveryCompanyRateHistory)
        : this.companyRateHistory;
      const companies = mgr
        ? mgr.getRepository(DeliveryCompany)
        : this.companies;
      const audit = mgr ? mgr.getRepository(AuditLog) : this.audit;
      if (mine.length)
        await couriers.update(
          { companyId: id },
          { companyId: null, company: null, affiliationSource: null },
        );
      if (c.vendorId && mine.length) {
        await team.delete({
          vendorId: c.vendorId,
          userId: In(mine.map((x) => x.userId)),
          role: 'courier',
        });
      }
      await history.delete({ companyId: id });
      // Finance audit #24: payment ledger rows survive company
      // deletion (money history must not vanish with the company).
      await companies.remove(c);
      await audit.save(
        audit.create({
          actorId: admin.id,
          actorName,
          action: 'delivery_company.deleted',
          resourceType: 'delivery_company',
          resourceId: id,
          resourceName: c.name,
          details: { company: c.name, count: mine.length },
        }),
      );
    };
    if (this.ds && typeof this.ds.transaction === 'function')
      await this.ds.transaction((mgr) => run(mgr));
    else await run(null);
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
      (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) ||
      // Depths people P2-4: impossible dates (2026-02-31) are a
      // 400, never a silent lexicographic filter (same rule as
      // listSubscribers).
      (from && !isRealDateStr(from)) ||
      (to && !isRealDateStr(to))
    ) {
      throw new BadRequestException(
        'تاريخ البدء والنهاية لازم يكونا تاريخين حقيقيين بصيغة YYYY-MM-DD',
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
      admin.id,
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
    // Sweep 2026-12-22: unique vendorId/name made the racing loser
    // die 23505 (500) instead of returning the winner's row.
    return withEnsureAdvisoryLock(
      this.ds,
      `delivery-company.ensure:${vendor.id}`,
      () => this.ensureDeliveryCompanyForVendorInner(vendor),
    );
  }

  private async ensureDeliveryCompanyForVendorInner(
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
      // Coverage1 P1-6: NO courier linking by free-text name here
      // either — count matches for the audit trail only; linking is
      // explicit (courier picks the registered company, owner
      // assignment, or the company adds the courier).
      const nameMatches = (
        await this.couriers.find({
          where: { companyId: IsNull() },
          select: { id: true, company: true },
        })
      ).filter(
        (c) =>
          (c.company ?? '').trim().toLowerCase() ===
          row!.name.trim().toLowerCase(),
      ).length;
      await this.audit.save(
        this.audit.create({
          actorId: vendor.ownerId,
          action: 'delivery_company.linked_to_vendor',
          resourceType: 'delivery_company',
          resourceId: row.id,
          resourceName: row.name,
          details: { vendorId: vendor.id, unlinkedNameMatches: nameMatches },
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
        await this.couriers.update(
          { companyId: row.id },
          { company: row.name },
        );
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
  private candidateLimiter = sharedLimiter();
  private async resolveTeamCandidate(
    name?: string,
    phone?: string,
    actorId?: string,
  ): Promise<User | null> {
    if (!name?.trim() || !phone?.trim()) {
      throw new BadRequestException(
        'البحث بالاسم ورقم الموبايل معًا — الاتنين إجباري',
      );
    }
    const wantedPhone = this.normalizePhoneExact(phone);
    // Adv5 P2-8: name+phone lookup is an identity oracle (try names
    // against a known number until 70% matches). Rate-limit per
    // activity owner and per owner+number.
    if (actorId) {
      const hour = 60 * 60 * 1000;
      const okActor = await this.candidateLimiter.reserve(
        `team-candidate:${actorId}`,
        60,
        hour,
      );
      const okPair =
        okActor &&
        (await this.candidateLimiter.reserve(
          `team-candidate:${actorId}:${wantedPhone}`,
          10,
          hour,
        ));
      if (!okActor || !okPair)
        throw new HttpException(
          'بحثت كتير عن مرشحين — حاول مرة أخرى بعد ساعة',
          HttpStatus.TOO_MANY_REQUESTS,
        );
    }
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
    const target = await this.resolveTeamCandidate(name, phone, user.id);
    // Adv5 P2-8: confirm with a masked name only (first name + first
    // letter of the second), never the full registered name.
    const masked = target
      ? (() => {
          const parts = target.fullName.trim().split(/\s+/);
          return parts.length > 1
            ? `${parts[0]} ${parts[1].slice(0, 1)}…`
            : parts[0];
        })()
      : null;
    return target
      ? { found: true, name: masked }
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
    const target = await this.resolveTeamCandidate(
      dto.name,
      dto.phone,
      user.id,
    );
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
        // Adv5 P2-10b: freeze rechecked on the LOCKED vendor row —
        // the pre-transaction check raced a freeze landing meanwhile.
        assertActivityNotFrozen(lockedVendor);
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
      // Adv5 P2-10b: never overwrite an ACTIVE membership's
      // role/permissions by accepting a stale invitation over it.
      if (teamRow && teamMembershipActive(teamRow)) {
        throw new ConflictException(
          'أنت عضو نشط في فريق النشاط ده أصلًا — صاحب النشاط يعدّل عضويتك الحالية بدل دعوة جديدة',
        );
      }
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
    // Depths people P1-1: chunked — deliveries/orders/vendors are
    // loaded 1000 at a time and folded into the statement, so peak
    // memory is one chunk, never the courier's whole history.
    // Totals/rows are identical to the single-pass computation
    // (computeCourierStatement per chunk, sums merged with round2).
    const owner = await this.users.findOne({ where: { id: courier.userId } });
    const allRows: ReturnType<typeof computeCourierStatement>['rows'] = [];
    let feesEarned = 0;
    let cashHeldOwed = 0;
    const CHUNK = 1000;
    for (let skip = 0; ; skip += CHUNK) {
      const deliveries = (
        await this.deliveries.find({
          where: { courierId: courier.id, status: 'delivered' },
          order: { deliveredAt: 'ASC', id: 'ASC' },
          take: CHUNK,
          skip,
        })
      ).filter((d) => !!d.deliveredAt);
      if (!deliveries.length) break;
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
        ...new Set(
          orders.map((o) => o.vendorId).filter((x): x is string => !!x),
        ),
      ];
      const vendors = vendorIds.length
        ? await this.vendors.find({
            where: vendorIds.map((id: string) => ({ id })),
            select: { id: true, nameAr: true },
          })
        : [];
      const vendorNameById = new Map(vendors.map((v) => [v.id, v.nameAr]));
      const part = computeCourierStatement(
        deliveries.map((d) => {
          const anchor = orderById.get(d.orderId);
          const group = (
            d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId]
          )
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
            // Depths P2-4: full group attribution beside the summed
            // cashHeld — every order/vendor in the group is named.
            groupOrderNumbers: group.map((o) => o.orderNumber ?? null),
            groupVendorNames: group.map((o) =>
              o.vendorId ? (vendorNameById.get(o.vendorId) ?? null) : null,
            ),
            fee: effectiveDeliveryFee(
              d.fee,
              anchor?.cashOnDeliveryFee,
              anchor?.deliveryFee,
            ),
            deliveredAt: d.deliveredAt!,
            orderPaymentStatus:
              cashHeldTotal > 0
                ? 'pending_cod'
                : (anchor?.paymentStatus ?? null),
            orderTotal: cashHeldTotal,
          };
        }),
        { from, to },
      );
      allRows.push(...part.rows);
      feesEarned = round2(feesEarned + part.totals.feesEarned);
      cashHeldOwed = round2(cashHeldOwed + part.totals.cashHeldOwed);
      if (deliveries.length < CHUNK) break;
    }
    allRows.sort((a, b) => a.deliveredAt.localeCompare(b.deliveredAt));
    const statement = {
      rows: allRows,
      totals: {
        deliveredCount: allRows.length,
        feesEarned,
        cashHeldOwed,
        netPosition: round2(feesEarned - cashHeldOwed),
      },
    };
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
  listCouriers(status?: string, limit = 200, offset = 0) {
    const take = Math.min(500, Math.max(1, Math.floor(limit) || 200));
    const skip = Math.max(0, Math.floor(offset) || 0);
    return this.couriers.find({
      where: status ? { status: status as Courier['status'] } : {},
      order: { createdAt: 'DESC' },
      take,
      skip,
    });
  }
  /** Admin list enriched with the courier's account name/phone (couriers
   *  have no name column of their own — the name lives on the User).
   *  Availability here is the EFFECTIVE value (see effectiveAvailability)
   *  — the same single truth the vendor's free-courier list uses — and
   *  live location (lat/lng/lastLocationAt) is included when known. */
  async listCouriersEnriched(
    status?: string,
    opts: { limit?: string; offset?: string } = {},
  ) {
    return (await this.listCouriersEnrichedPage(status, opts)).rows;
  }
  /** Coverage1 P2-15: bounded page (default 200, max 500), users
   *  loaded only for the page with needed fields, licenseNo stripped
   *  from the list surface, location freshness flagged. */
  async listCouriersEnrichedPage(
    status?: string,
    opts: { limit?: string; offset?: string } = {},
  ) {
    const rawLimit = Number(opts.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(500, Math.floor(rawLimit))
        : 200;
    const rawOffset = Number(opts.offset);
    const offset =
      Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    const [list, total] = await this.couriers.findAndCount({
      where: status ? { status: status as Courier['status'] } : {},
      order: { createdAt: 'DESC' },
      take: limit,
      skip: offset,
    });
    const eff = await this.effectiveAvailability(list);
    const users = list.length
      ? await this.users.find({
          where: list.map((c) => ({ id: c.userId })),
          select: { id: true, fullName: true, email: true, phone: true },
        })
      : [];
    const byId: Record<string, (typeof users)[number]> = {};
    users.forEach((u) => {
      byId[u.id] = u;
    });
    const now = Date.now();
    const rows = list.map((c) => {
      const { licenseNo: _license, ...view } = this.courierView(c) as Record<
        string,
        unknown
      >;
      void _license;
      const at = c.lastLocationAt ? new Date(c.lastLocationAt).getTime() : null;
      return {
        ...view,
        availability: eff.get(c.id)?.availability ?? c.availability,
        hasActiveDelivery: eff.get(c.id)?.hasActiveDelivery ?? false,
        name: byId[c.userId]?.fullName ?? '',
        email: byId[c.userId]?.email ?? null,
        phone: byId[c.userId]?.phone ?? null,
        locationAgeSeconds:
          at === null ? null : Math.max(0, Math.round((now - at) / 1000)),
        locationStale: at === null || now - at > 10 * 60 * 1000,
      };
    });
    return {
      rows,
      total,
      limit,
      offset,
      truncated: offset + rows.length < total,
    };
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
    // ADV8 P2-9: status change under the courier row lock with
    // the live-job re-check inside — accept/assign lock the same
    // row, so a concurrent accept either commits first (and the
    // reject below sees the live job) or waits and then sees the
    // rejected/suspended status. Pending offers return to the pool
    // fully cleared (assignedAt + snapshots), in the same tx.
    const { courier: cLocked, prevStatus } = await this.ds.transaction(
      async (tx) => {
        const locked = await tx.findOne(Courier, {
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!locked) throw new NotFoundException('المندوب غير موجود');
        const prev = locked.status;
        const liveJob = await tx.findOne(Delivery, {
          where: [
            { courierId: id, status: 'accepted' },
            { courierId: id, status: 'picked_up' },
            { courierId: id, status: 'on_way' },
          ],
        });
        if (status === 'rejected' && prev !== 'rejected' && liveJob) {
          throw new ConflictException(
            'المندوب عنده مهمة توصيل جارية — أعد إسنادها أو استنى تسليمها قبل رفض حسابه، أو أوقفه مؤقتًا',
          );
        }
        if ((status === 'rejected' || status === 'suspended') && !liveJob) {
          locked.lat = null;
          locked.lng = null;
          locked.lastLocationAt = null;
        }
        locked.status = status;
        const saved = await tx.save(locked);
        if (status === 'rejected' || status === 'suspended') {
          await tx.update(
            Delivery,
            { courierId: id, status: 'pending' },
            {
              courierId: null,
              courierAssignedAt: null,
              companyIdSnapshot: null,
              companyNameSnapshot: null,
              courierNameSnapshot: null,
            },
          );
        }
        return { courier: saved, prevStatus: prev };
      },
    );
    Object.assign(c, cLocked);
    // R4-D454: each transition instance carries its own eventId
    // (approve->suspend->unsuspend cycles must not mirror-dedupe).
    const courierEventId = `courier-status-${randomUUID()}`;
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
    // ADV8 P2-9: delete under the courier row lock with the
    // live-job re-check inside (accept/assign lock the same row) —
    // a concurrent accept can no longer leave an accepted job
    // pointing at a deleted courier. Pending offers are unlinked
    // fully cleared; history snapshots are backfilled first.
    const _delCompanyId = await this.ds.transaction(async (tx) => {
      const locked = await tx.findOne(Courier, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException('المندوب غير موجود');
      const liveJob = await tx.findOne(Delivery, {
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
      await tx.update(
        Delivery,
        { courierId: id, courierNameSnapshot: IsNull() },
        { courierNameSnapshot: linkedUser?.fullName ?? null },
      );
      await tx.update(
        Delivery,
        { courierId: id, companyIdSnapshot: IsNull(), status: 'delivered' },
        {
          companyIdSnapshot: locked.companyId ?? null,
          companyNameSnapshot: locked.company ?? null,
        },
      );
      // Pending offers return to the pool fully cleared.
      await tx.update(
        Delivery,
        { courierId: id, status: 'pending' },
        {
          courierId: null,
          courierAssignedAt: null,
          companyIdSnapshot: null,
          companyNameSnapshot: null,
          courierNameSnapshot: null,
        },
      );
      await tx.update(Delivery, { courierId: id }, { courierId: null });
      const companyId = locked.companyId ?? null;
      await tx.remove(locked);
      return companyId;
    });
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
    const effSelf = await this.effectiveAvailability([c]);
    if (availability === 'available' && effSelf.get(c.id)?.hasActiveDelivery) {
      throw new ConflictException(
        'عندك توصيلة شغالة دلوقتي — حالتك مشغول لحد ما تخلّصها',
      );
    }
    // ADV5-GEO P2-2: manual 'busy' DURING an active delivery used
    // to clear the live position and stop the stream — the courier
    // vanished from customer tracking mid-trip. Refuse it; he goes
    // off duty after the job ends.
    if (availability === 'busy' && effSelf.get(c.id)?.hasActiveDelivery) {
      throw new ConflictException(
        'عندك توصيلة شغالة دلوقتي — ماينفعش توقف بث الموقع أو تتحول لمشغول لحد ما تخلّصها',
      );
    }
    // Conditional write on the availability we read — a concurrent
    // accept/location write is not overwritten by a stale save.
    const prevAvailability = c.availability;
    c.availability = availability;
    c.availabilitySource = 'manual';
    // GEO-EXTRA P2-1: going off duty clears the live position —
    // last-known (possibly home) must not linger for vendors.
    if (availability === 'busy') {
      c.lat = null;
      c.lng = null;
      c.lastLocationAt = null;
    }
    const claim = await this.couriers.update(
      { id: c.id, availability: prevAvailability },
      {
        availability: c.availability,
        availabilitySource: 'manual',
        ...(availability === 'busy'
          ? { lat: null, lng: null, lastLocationAt: null }
          : {}),
      },
    );
    if (!claim.affected) {
      throw new ConflictException(
        'حالتك اتغيّرت في نفس اللحظة — حدّث الصفحة وحاول مرة أخرى',
      );
    }
    const saved = c;
    await this.audit.save(
      this.audit.create({
        actorId: userId,
        action: 'courier.availability_changed',
        resourceType: 'courier',
        resourceId: c.id,
        details: { availability, self: true },
      }),
    );
    return this.courierView(saved, true);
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
    // Coverage1 P2-16: service-level guard too (not controller-only).
    await this.assertOwner({ id: adminId } as AuthedUser, 'couriers.manage');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المندوب غير موجود');
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('المندوب غير موجود');
    if (availability === 'available' && c.status !== 'approved')
      throw new BadRequestException(
        'المندوب لسه مش معتمد — ماينفعش يبقى «متاح» قبل الاعتماد',
      );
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
    // ADV7 P2-10: accuracy is required on EVERY fix — omitting it
    // after the first fix used to bypass the precision gate entirely.
    if (accuracy == null || !Number.isFinite(accuracy) || accuracy < 0) {
      throw new BadRequestException(
        'دقة GPS مطلوبة مع كل موقع — فعّل GPS وانتظر إشارة وحاول تاني',
      );
    }
    if (accuracy > 500) {
      throw new BadRequestException(
        'دقة الموقع ضعيفة جدًا — فعّل GPS وانتظر إشارة أدق وحاول تاني',
      );
    }
    // ADV5-GEO P1-2: a fix outside the service area is refused
    // outright (first fix included — it used to be accepted
    // anywhere on Earth and top the nearest list from a fiction).
    if (!isWithinServiceArea(lat, lng)) {
      throw new BadRequestException(
        'الموقع خارج نطاق خدمة المدينة — تأكد من GPS وحاول تاني',
      );
    }
    // Coverage1 P2-16: the FIRST fix has no predecessor to check a
    // jump against, so it must at least carry a tight accuracy.
    if (
      !c.lastLocationAt &&
      (accuracy == null || !Number.isFinite(accuracy) || accuracy > 100)
    ) {
      throw new BadRequestException(
        'أول موقع لازم يكون بدقة GPS عالية (100 متر أو أقل) — فعّل GPS وانتظر إشارة أدق',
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
      return this.courierView(c, true);
    }
    // ADV5-GEO P1-2 plausibility: implied speed >120 km/h at ANY
    // jump size and ANY elapsed time is refused (courierGpsJump-
    // Rejected) — 1.99km hops and the 10-minute teleport both die.
    if (courierGpsJumpRejected(c.lat, c.lng, prevAt, lat, lng, nowMs)) {
      throw new BadRequestException(
        'الموقع الجديد بعيد جدًا عن آخر موقع معروف في وقت قصير — تأكد من GPS وحاول تاني',
      );
    }
    // Conditional write on the previous fix instant: a concurrent
    // setAvailability('busy') clearing the position is not undone
    // by this stale save resurrecting it after going off duty.
    const locClaim = await this.couriers.update(
      {
        id: c.id,
        lastLocationAt: c.lastLocationAt ?? IsNull(),
      },
      { lat, lng, lastLocationAt: new Date(nowMs) },
    );
    if (!locClaim.affected) {
      const fresh = await this.couriers.findOne({ where: { id: c.id } });
      if (fresh) return this.courierView(fresh, true);
      throw new NotFoundException('ملف المندوب غير موجود');
    }
    c.lat = lat;
    c.lng = lng;
    c.lastLocationAt = new Date(nowMs);
    const saved = c;
    // تنبيه «المندوب قرب منك» (فكرة 8) — بعد حفظ الموقع الحي مباشرة.
    // الفحص معزول الفشل تمامًا (انظر maybeNotifyCourierNearby) فلا
    // يُسقِط تحديث الموقع أبدًا مهما حصل في الإشعار.
    await this.maybeNotifyCourierNearby(saved, lat, lng);
    return this.courierView(saved, true);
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
      ...this.courierView(c, true),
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
        locationAgeSeconds: null,
        locationStale: true,
      };
    const has = c.lat != null && c.lng != null;
    const at = c.lastLocationAt ? new Date(c.lastLocationAt).getTime() : null;
    const ageSeconds =
      at === null ? null : Math.max(0, Math.round((Date.now() - at) / 1000));
    return {
      courierId: c.id,
      lat: has ? Number(c.lat) : null,
      lng: has ? Number(c.lng) : null,
      lastLocationAt: c.lastLocationAt ?? null,
      hasLocation: has,
      locationAgeSeconds: ageSeconds,
      locationStale: !has || ageSeconds === null || ageSeconds > 600,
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
    opts?: { confirmEmpty?: boolean },
  ) {
    // Coverage1 P1-7: owner/delegated guard (same code as createPlan)
    // — step-up alone let any fresh-session admin rewrite all tiers.
    await this.assertOwner(admin, 'subscriptions.manage');
    // Step-up before validation (stepup-coverage).
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // Empty = clear the whole table (every new business free):
    // only with the owner's explicit confirmEmpty, never from a
    // bare/accidental empty PATCH. Message matches the EN
    // dictionary key in http-exception-filter.
    if (!Array.isArray(tiers) || (tiers.length === 0 && !opts?.confirmEmpty))
      throw new BadRequestException(
        'قائمة الشرائح فاضية — ده هيخلي اشتراك كل نشاط جديد مجاني. لو قصدك كده ابعت confirmEmpty: true',
      );
    if (tiers.length > 200)
      throw new BadRequestException('عدد الشرائح أكبر من الحد المسموح (200)');
    // Fail closed: a category-read failure must not accept unknown
    // slugs (the old .catch(() => []) disabled the slug check).
    const cats: Category[] = tiers.length
      ? await this.vendors.manager.getRepository(Category).find()
      : [];
    if (tiers.length && !cats.length)
      throw new BadRequestException(
        'تعذر قراءة الأقسام — الشرائح ما اتحفظتش، حاول تاني',
      );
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
      if (!knownSlugs.has(category)) {
        throw new BadRequestException(`قسم غير معروف: ${category}`);
      }
      assertMoneyCap(amount, 'شريحة الاشتراك');
      if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-9)
        throw new BadRequestException('مبلغ الشريحة بحد أقصى رقمين عشريين');
      const key = category + '|' + size;
      if (seen.has(key))
        throw new BadRequestException(
          `شريحة مكررة للقسم ${category} (${size}) — اكتب كل شريحة مرة واحدة`,
        );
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
    // Sweep 2026-12-22: check-then-insert, subscriptions.vendorId
    // has no unique — concurrent ensures duplicated active terms
    // (double dues). Same lock key as ensureSubscriptionTerms.
    return withEnsureAdvisoryLock(this.ds, 'subscription-terms.ensure', () =>
      this.ensureTermsForVendorInner(vendorId),
    );
  }

  private async ensureTermsForVendorInner(vendorId: string) {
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
    return withEnsureAdvisoryLock(this.ds, 'subscription-terms.ensure', () =>
      this.ensureSubscriptionTermsInner(),
    );
  }

  private async ensureSubscriptionTermsInner() {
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
         JOIN vendors v ON v.id::text = s."vendorId"::text
         JOIN users u ON u.id = v."ownerId"
        WHERE s."startsAt" < '2026-12-01'
          AND DATE(v."createdAt" AT TIME ZONE 'Africa/Cairo') < '2026-12-01'
          AND u.phone ~ '^010000000(0[0-6]|1[0-2])$'
          AND NOT EXISTS (SELECT 1 FROM subscription_payments p
                           WHERE p."vendorId"::text = v.id::text AND p.kind = 'subscription')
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
         JOIN vendors v ON v.id::text = s."vendorId"::text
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
    if (!seedHealEnabled()) return { renamed: 0, skippedSeedOff: true };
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
      `DELETE FROM subscriptions WHERE "vendorId"::text NOT IN (SELECT id::text FROM vendors)`,
    );
    const payVendorRes = await this.payments.query<DeleteQueryResult>(
      `DELETE FROM subscription_payments WHERE "vendorId"::text NOT IN (SELECT id::text FROM vendors)`,
    );
    const paySubRes = await this.payments.query<DeleteQueryResult>(
      `DELETE FROM subscription_payments WHERE "subscriptionId" IS NOT NULL AND "subscriptionId"::text NOT IN (SELECT id::text FROM subscriptions)`,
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
  async listPlans(user?: AuthedUser) {
    const rows = await this.plans.find({ where: { isActive: true } });
    // i18n8 stale-rest: stale manual plan name/features masked for
    // vendors choosing a plan; platform owner keeps text + marker.
    return fillRowsWithStaleMask(
      this.ds,
      'subscription_plans',
      rows,
      user?.role === 'admin',
    );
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
    if (!dto?.nameAr?.trim())
      throw new BadRequestException('اسم الباقة إجباري');
    this.assertPlanFeatures(dto.features);
    if (
      typeof dto.priceMonthly !== 'number' ||
      !Number.isFinite(dto.priceMonthly) ||
      Math.abs(dto.priceMonthly * 100 - Math.round(dto.priceMonthly * 100)) >
        1e-9
    )
      throw new BadRequestException('سعر الباقة بحد أقصى رقمين عشريين');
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
    const savedPlan = await this.plans.save(
      this.plans.create({ ...dto, nameAr: dto.nameAr.trim() }),
    );
    await this.writeAudit(
      admin.id,
      'subscription_plan.created',
      'subscription_plan',
      savedPlan.id,
      savedPlan.nameAr,
      {
        priceMonthly: Number(savedPlan.priceMonthly),
        categoryId: savedPlan.categoryId ?? null,
      },
    );
    return savedPlan;
  }

  /** R35 (D-17) — ensure a plan has at least one price-history row
   *  (seeded from its current price at its creation time), so
   *  priceAtMonth can price past months for legacy plans.
   *  E10: count-then-insert with no unique backstop on
   *  plan_price_history — two concurrent ensures for a history-less
   *  plan both counted 0 and both seeded (proven synthetic on PG
   *  16.4: 2 seed rows). The sole caller today (updatePlan) already
   *  holds the `plan:<id>` advisory lock, but ensure must not rely
   *  on every future caller remembering it: take a seed advisory
   *  xact lock inside the caller's transaction BEFORE the count, so
   *  the loser waits for the winner's commit and then counts the
   *  seeded row. Lock order plan:<id> -> seed key, taken nowhere
   *  else, so no cycle. Unit fakes without em.query keep the
   *  legacy unlocked behaviour (their mutexes serialise). */
  private async ensurePlanPriceHistory(
    plan: SubscriptionPlan,
    em?: EntityManager | null,
  ) {
    if (em && typeof em.query === 'function') {
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `plan-price-history-seed:${plan.id}`,
      ]);
    }
    const repo = this.moneyRepo(
      em ?? null,
      PlanPriceHistory,
      this.priceHistory,
    );
    const count = await repo.count({ where: { planId: plan.id } });
    if (count > 0) return;
    await repo.save(
      repo.create({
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

  /** Fix round 14, B6 (note 40) — the owner edits a subscription package's
   *  value (price and/or name) after it was created; the change is
   *  audit-logged. R35 (D-17): a price change NO LONGER re-prices past
   *  unpaid months — the old price is closed in the price history and
   *  the new price opens a row from now, so arrears accrued before the
   *  change keep the old amount. Only the current and future months
   *  read the new price. */
  private assertPlanFeatures(features: unknown): void {
    if (features === undefined || features === null) return;
    if (typeof features !== 'object' || Array.isArray(features))
      throw new BadRequestException('خصائص الباقة لازم تكون كائنًا');
    if (JSON.stringify(features).length > 10000)
      throw new BadRequestException('خصائص الباقة أكبر من الحد المسموح');
  }
  async updatePlan(id: string, rawDto: UpdatePlanDto, admin: AuthedUser) {
    // Subs-wallet adv5 P2-8/P2-9: plan lock serialises against
    // create/delete/update of the same plan.
    return runReceiptSerialized([`plan:${id}`], () =>
      this.withVendorMoneyLock(`plan:${id}`, () =>
        this.updatePlanLocked(id, rawDto, admin),
      ),
    );
  }
  private async updatePlanLocked(
    id: string,
    rawDto: UpdatePlanDto,
    admin: AuthedUser,
  ) {
    const dto = pickAllowed(rawDto, [
      'nameAr',
      'categoryId',
      'priceMonthly',
      'features',
    ]);
    // R35 (D-65) — see createPlan: a plan price re-prices every
    // subscription on it, so the edit is Ahmed-alone.
    await this.assertOwner(admin, 'subscriptions.manage');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الباقة غير موجودة');
    const plan = await this.plans.findOne({ where: { id } });
    if (!plan) throw new NotFoundException('الباقة غير موجودة');
    if (
      dto.priceMonthly !== undefined &&
      (typeof dto.priceMonthly !== 'number' ||
        !Number.isFinite(dto.priceMonthly) ||
        dto.priceMonthly < 0)
    ) {
      throw new BadRequestException('السعر الشهري لازم يكون رقمًا صفر أو أكتر');
    }
    if (dto.priceMonthly !== undefined) {
      assertMoneyCap(dto.priceMonthly, 'سعر الباقة الشهري'); // R4-D462 ceiling on update too
      // Subs-wallet adv5 P2-8: piastre-exact at the service layer
      // too (direct callers bypass the DTO).
      if (fromPiasters(toPiasters(dto.priceMonthly)) !== dto.priceMonthly)
        throw new BadRequestException(
          'السعر الشهري لازم يكون بالقرش (خانتين عشريتين كحد أقصى)',
        );
    }
    if (dto.nameAr !== undefined && !dto.nameAr.trim())
      throw new BadRequestException('اسم الباقة إجباري');
    this.assertPlanFeatures(dto.features);
    // Finish-line DATA — renaming a package onto a live name is the
    // same duplicate the createPlan guard blocks (see
    // assertPlanNameFree); the plan itself is excluded from the check.
    if (dto.nameAr !== undefined) await this.assertPlanNameFree(dto.nameAr, id);
    const before = Number(plan.priceMonthly);
    const actor = await this.users.findOne({ where: { id: admin.id } });
    // Subs-wallet adv5 P2-8: history + plan + audit in ONE
    // transaction (two concurrent updates used to leave two open
    // history rows; an audit failure left the price changed with
    // a 500). The new price takes effect from the FIRST of next
    // month: a raise on the 31st no longer reprices the whole
    // current month retroactively (priceAtMonth picks the row
    // covering the month, so validFrom=next-month-1st keeps the
    // current month at the old price).
    const priceChanged =
      dto.priceMonthly !== undefined && Number(dto.priceMonthly) !== before;
    const effectiveFrom = priceChanged
      ? new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1)
      : null;
    const saved = await this.moneyTx(async (em) => {
      if (priceChanged && effectiveFrom) {
        // R35 (D-17): seed history from the OLD price first.
        await this.ensurePlanPriceHistory(plan, em);
        const hist = this.moneyRepo(em, PlanPriceHistory, this.priceHistory);
        await hist
          .createQueryBuilder()
          .update(PlanPriceHistory)
          .set({ validTo: effectiveFrom })
          .where('"planId" = :planId', { planId: plan.id })
          .andWhere('"validTo" IS NULL')
          .execute();
        await hist.save(
          hist.create({
            planId: plan.id,
            priceMonthly: Number(dto.priceMonthly),
            validFrom: effectiveFrom,
            validTo: null,
          }),
        );
      }
      if (dto.nameAr !== undefined) plan.nameAr = dto.nameAr.trim();
      if (dto.categoryId !== undefined) plan.categoryId = dto.categoryId;
      if (dto.priceMonthly !== undefined) plan.priceMonthly = dto.priceMonthly;
      if (dto.features !== undefined) plan.features = dto.features;
      const plans = this.moneyRepo(em, SubscriptionPlan, this.plans);
      const out = await plans.save(plan);
      const audit = this.moneyRepo(em, AuditLog, this.audit);
      await audit.save(
        audit.create({
          actorId: admin.id,
          actorName: actor?.fullName ?? null,
          action: 'plan.price_updated',
          resourceType: 'subscription_plan',
          resourceId: plan.id,
          resourceName: plan.nameAr,
          details: {
            nameAr: plan.nameAr,
            priceMonthlyBefore: before,
            priceMonthlyAfter: Number(plan.priceMonthly),
            priceEffectiveFrom: effectiveFrom ? dayStr(effectiveFrom) : null,
          },
        }),
      );
      return out;
    });
    return saved;
  }

  /** Fix round 17 — owner hard-delete of a subscription plan
   *  (DELETE /subscriptions/plans/:id, the same base path the panel
   *  already uses for GET/POST/PATCH plans). The live re-check's stray
   *  row «باقة الملاعب والرياضة — 601 ج.م» had no delete control
   *  anywhere; this is it. Owner-only (the module's DB-role
   *  assertOwner + the route's `subscriptions.manage` guard, like the
   *  sibling plan routes), audit-logged (`plan.deleted`).
   *  Rules: 404 for an unknown plan; 409 while ANY subscription —
   *  active or historical — references the plan (a plan in use can
   *  never be deleted out from under its subscribers; the owner
   *  removes the subscriptions first, or moves the vendors to another
   *  plan). A plan with zero references is hard-deleted — no
   *  `isActive=false` soft state, so the row disappears from the
   *  panel list entirely. `planId` is referenced ONLY by the
   *  subscriptions table (entities.ts), so the subscription count is
   *  the complete reference check. */
  async deletePlan(id: string, admin: AuthedUser) {
    return runReceiptSerialized([`plan:${id}`], () =>
      this.withVendorMoneyLock(`plan:${id}`, () =>
        this.deletePlanLocked(id, admin),
      ),
    );
  }
  private async deletePlanLocked(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'subscriptions.manage');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الباقة غير موجودة');

    const plan = await this.plans.findOne({ where: { id } });
    if (!plan) throw new NotFoundException('الباقة غير موجودة');
    const actor = await this.users.findOne({ where: { id: admin.id } });
    // Subs-wallet adv5 P2-9: ref-count re-checked and the delete
    // + audit committed in ONE transaction under the plan lock
    // (createSubscription takes the same lock, so no subscription
    // can land between the count and the delete; an audit
    // failure no longer reports 500 after a real delete).
    await this.moneyTx(async (em) => {
      const subs = this.moneyRepo(em, Subscription, this.subs);
      const refs = await subs.count({ where: { planId: id } });
      if (refs > 0) {
        throw new ConflictException(
          `الباقة «${plan.nameAr}» مستخدمة في ${refs} اشتراك — انقل الاشتراكات دي أو شيلها الأول`,
        );
      }
      const plans = this.moneyRepo(em, SubscriptionPlan, this.plans);
      await plans.remove(plan);
      const audit = this.moneyRepo(em, AuditLog, this.audit);
      await audit.save(
        audit.create({
          actorId: admin.id,
          actorName: actor?.fullName ?? null,
          action: 'plan.deleted',
          resourceType: 'subscription_plan',
          resourceId: id,
          resourceName: plan.nameAr,
          details: {
            nameAr: plan.nameAr,
            priceMonthly: Number(plan.priceMonthly),
            categoryId: plan.categoryId ?? null,
          },
        }),
      );
    });
    return {
      deleted: true,
      planId: id,
      nameAr: plan.nameAr,
      priceMonthly: Number(plan.priceMonthly),
    };
  }

  /** R64 (D1-2) — حذف اشتراك واحد (مالك فقط، نمط F6). الاشتراك سجل
   *  فوترة: مدفوعاته + إيصالات مدفوعاته تذهب معه أولًا (بواسطة
   *  subscriptionId)، ثم الاشتراك نفسه. بلا حارس حالة — سجل النشاط
   *  (التاجر) يبقى، وحالة الاشتراك تُشتق من السجل فلا يبقى خلفها
   *  شيء معلّق. */
  async deleteSubscription(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'subscriptions.delete');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الاشتراك غير موجود');
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('الاشتراك غير موجود');
    const { vendorId, planId, status } = s;
    const actor = await this.users.findOne({ where: { id: admin.id } });
    const vendorRow = await this.vendors.findOne({ where: { id: vendorId } });
    // Subs-wallet adv5 P2-9: audit inside the delete transaction
    // (no 500-after-delete), and when this was the vendor's LAST
    // subscription row, his orphan subscription-kind ledger rows
    // (subscriptionId NULL — they used to resurrect as paid
    // months on any later subscription) and orphan receipts go
    // with it. Commission rows are never touched. A vendor
    // suspended for this subscription stays suspended (deleting
    // the record is not a payment); reactivateVendor is the
    // explicit path back, and the audit records the state.
    await this.ds.transaction(async (tx) => {
      const others = await tx
        .getRepository(Subscription)
        .count({ where: { vendorId } });
      await tx
        .getRepository(SubscriptionPayment)
        .delete({ subscriptionId: id });
      await tx
        .getRepository(SubscriptionPaymentReceipt)
        .delete({ subscriptionId: id });
      if (others <= 1) {
        await tx
          .createQueryBuilder()
          .delete()
          .from(SubscriptionPayment)
          .where(
            '"vendorId" = :vendorId AND kind = :kind AND "subscriptionId" IS NULL',
            { vendorId, kind: 'subscription' },
          )
          .execute();
        await tx
          .createQueryBuilder()
          .delete()
          .from(SubscriptionPaymentReceipt)
          .where(
            '"vendorId" = :vendorId AND kind = :kind AND "subscriptionId" IS NULL',
            { vendorId, kind: 'subscription' },
          )
          .execute();
      }
      await tx.getRepository(Subscription).delete({ id });
      await tx.save(
        tx.create(AuditLog, {
          actorId: admin.id,
          actorName: actor?.fullName ?? null,
          action: 'subscription.deleted',
          resourceType: 'subscription',
          resourceId: id,
          resourceName: null,
          details: {
            vendorId,
            planId,
            status,
            vendorStatus: vendorRow?.status ?? null,
            lastSubscriptionRow: others <= 1,
          },
        }),
      );
    });
    return { deleted: true, subscriptionId: id, vendorId };
  }

  async vendorSubscription(vendorId: string) {
    const s = await this.subs.findOne({
      where: { vendorId },
      order: { createdAt: 'DESC' },
    });
    if (!s) return null;
    // D1: the subscription payload carries the plan's approved monthly
    // amount (the single source of truth) — never a category default.
    const plan = await this.plans.findOne({ where: { id: s.planId } });
    return {
      ...s,
      amountMonthly: plan ? Number(plan.priceMonthly) : null,
      planName: plan?.nameAr ?? null,
    };
  }
  /** R35 (D-62) — who may read a vendor's subscription standing: the
   *  platform owner (DB role), the vendor's own owner, or a staff user
   *  scoped to that vendor (scopeVendorId). `subscriptions.view` alone
   *  cannot be the check — EVERY vendor holds it for his own standing,
   *  so it used to open every other vendor's standing too. A missing
   *  caller means an internal/service-to-service call, which is trusted. */
  private async assertSubscriptionReader(
    vendorId: string,
    caller?: AuthedUser,
  ) {
    if (!caller) return;
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (v.ownerId === caller.id) return;
    const me = await this.users.findOne({ where: { id: caller.id } });
    if (!me) throw new ForbiddenException('الاشتراك ده مش بتاعك');
    if (me.role === 'admin') return;
    // Team L (scope provenance): raw scopeVendorId alone grants
    // nothing — the view code must come from the explicit custom
    // role and the scope must match (staffMayAccessVendor).
    const eff = await effectivePermissions(this.ds, caller);
    if (
      staffMayAccessVendor(eff, vendorId, 'subscriptions.view') ||
      staffMayAccessVendor(eff, vendorId, 'payments.view')
    )
      return;
    // فكرة 1 (تحقق مالي 2026-12-10): موظف النشاط صاحب payments.view
    // الصريحة يقرأ دفتر نشاطه (عمولة/اشتراك/استردادات معلّقة) —
    // من غيرها 403، وبلا عضوية عند النشاط ده بالذات 403 برضه.
    const teamRow = await this.team.findOne({
      where: { vendorId, userId: caller.id },
    });
    if (
      (await teamRowGrantsWithToggles(this.ds, teamRow, 'payments.view')) ||
      (await teamRowGrantsWithToggles(this.ds, teamRow, 'subscriptions.view'))
    )
      return;
    throw new ForbiddenException('الاشتراك ده مش بتاعك');
  }

  /** Single-vendor subscription view (fix round 4, G1): the raw
   *  subscription row PLUS the ledger-derived fields from
   *  subscriptionSummary — the same function the subscribers list,
   *  the dues alert and the join requests read. (Kept separate from
   *  vendorSubscription because the summary itself reads the raw row;
   *  merging them would recurse.) */
  async vendorSubscriptionView(vendorId: string, caller?: AuthedUser) {
    // R55: guard BEFORE assertSubscriptionReader — it does a vendors
    // lookup on vendorId itself.
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    await this.assertSubscriptionReader(vendorId, caller);
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // F32-VENDOR — the vendor's own subscription view is where his
    // panel reads the grace: the owner-set base grace window
    // (subscription_grace_days, default 7) was never exposed to him,
    // so his «الاشتراك الشهري» tab could not say how long the grace
    // lasts before suspension. One read, shared by both shapes below.
    const graceDays = await this.subscriptionGraceDays();
    const raw = await this.vendorSubscription(vendorId);
    if (!raw) {
      // R65 — no subscription row does NOT mean no commission: a
      // commission-only vendor accrues commission with no row at all.
      // The summary (the same function the subscribers list reads)
      // is the one truth for the commission figures here.
      const s0 = await this.subscriptionSummary(v, null, null);
      return {
        vendorId,
        subscription: null,
        amountMonthly: null,
        planName: null,
        standing: 'none',
        status: 'none',
        subscriptionStatus: 'none',
        subscriptionRowStatus: null,
        startsAt: null,
        endsAt: null,
        graceUntil: null,
        subscriptionGraceDays: graceDays,
        pattern: 'none',
        patternLabel: 'لم يدفع أي اشتراك بعد',
        paidMonths: [],
        totalPaidLifetime: 0,
        totalCommissionLifetime: s0.totalCommissionLifetime,
        paidThisMonth: 0,
        owedMonths: 0,
        owedAmount: 0,
        // Subs-wallet adv5 P2-13: same truth as the batch view —
        // a vendor with no subscription row still owes refunds.
        pendingRefundDeductions: s0.pendingRefundDeductions ?? 0,
        pendingRefundDeductionCount: s0.pendingRefundDeductionCount ?? 0,
        lastPaidAt: null,
        lastPaymentMethod: null,
        revenueModel: s0.revenueModel ?? 'subscription',
        commissionPercent: s0.commissionPercent,
        commissionAccrued: s0.commissionAccrued,
        commissionPaid: s0.commissionPaid,
        commissionOwed: s0.commissionOwed,
        // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): بلا صف
        // اشتراك لا اشتراك مستحق أصلًا → البوابة مفتوحة دائمًا هنا.
        firstSubscriptionPaid: !!s0.firstSubscriptionPaid,
        firstListingAllowed: !!s0.firstListingAllowed,
        firstListingBlocked: !!s0.firstListingBlocked,
        activationState: s0.activationState ?? 'active',
        trialEndsAt: s0.trialEndsAt ?? null,
        trialDays: s0.trialDays ?? null,
        pendingTerms: s0.pendingTerms ?? null,
        activationPowersOn: s0.activationPowersOn ?? true,
        // النموذج المتدحرج: نهاية الشهر المفعّل الحالي (null إن لم
        // يدفع بعد) — يقرؤها تبويب «الاشتراك الشهري» («شغال لحد»).
        subscriptionPaidUntil: s0.subscriptionPaidUntil ?? null,
      };
    }
    const s = await this.subscriptionSummary(v, null, null);
    return {
      ...raw,
      // Fix round 5, H1 — `status` here is the LEDGER-derived standing
      // (paid/owed/grace/suspended/none), NOT the raw subscription-row
      // status: the spread above carries the row's `status: 'active'`
      // ("terms are active"), and the frontend mapped 'active' → 'paid'
      // for vendors that never paid. The raw row status survives only
      // as `subscriptionRowStatus`; `subscriptionStatus` is the standing.
      status: s.status,
      standing: s.status,
      subscriptionStatus: s.status,
      subscriptionRowStatus: raw.status,
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      pattern: s.pattern,
      patternLabel: s.patternLabel,
      paidMonths: s.paidMonths,
      totalPaidLifetime: s.totalPaidLifetime,
      totalCommissionLifetime: s.totalCommissionLifetime,
      paidThisMonth: s.paidThisMonth ?? 0,
      owedMonths: s.owedMonths,
      owedAmount: s.owedAmount,
      pendingRefundDeductions: s.pendingRefundDeductions,
      pendingRefundDeductionCount: s.pendingRefundDeductionCount,
      lastPaidAt: s.lastPaidAt,
      lastPaymentMethod: s.lastPaymentMethod,
      // R35 (settings C-D1) — accrued commission owed, same row as the
      // subscribers list (the vendor's own payments tab reads these).
      revenueModel: s.revenueModel ?? 'subscription',
      commissionPercent: s.commissionPercent,
      commissionAccrued: s.commissionAccrued,
      commissionPaid: s.commissionPaid,
      // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): البوابة
      // مشتقة من الدفتر — تُقرأ من نفس الملخص، لا من حقل يدوي.
      commissionOwed: s.commissionOwed,
      firstSubscriptionPaid: !!s.firstSubscriptionPaid,
      firstListingAllowed: !!s.firstListingAllowed,
      firstListingBlocked: !!s.firstListingBlocked,
      activationState: s.activationState ?? 'active',
      trialEndsAt: s.trialEndsAt ?? null,
      trialDays: s.trialDays ?? null,
      pendingTerms: s.pendingTerms ?? null,
      activationPowersOn: s.activationPowersOn ?? true,
      // النموذج المتدحرج: نهاية الشهر المفعّل الحالي (null إن لم
      // يدفع بعد) — يقرؤها تبويب «الاشتراك الشهري» («شغال لحد»).
      subscriptionPaidUntil: s.subscriptionPaidUntil ?? null,
      // F32-VENDOR — base grace window (see above).
      subscriptionGraceDays: graceDays,
    };
  }

  /** Fix round 10 (board D-01 / pool exhaustion) — BATCHED
   *  subscription views for many vendors in ONE call. The owner panel
   *  used to fire one GET /subscriptions/vendor/:id per vendor in
   *  parallel (42 at once): with the pg pool at 20 against the
   *  Supabase session pooler's 15-client ceiling, the 16th+ connection
   *  was refused and the panel got 500s (measured live 2026-11-29:
   *  20 parallel calls -> 15x200 + 5x500). One call now serves the
   *  whole list on ONE connection: the ledger summaries come from the
   *  already-batched subscriptionSummariesFor, the raw rows + plans
   *  are bulk-loaded. The returned objects are shaped EXACTLY like
   *  vendorSubscriptionView (same fields, same 'none' shape for a
   *  vendor with no subscription) so the panel can swap the loop for
   *  this call with no other change. Capped at 100 ids per call. */
  async vendorSubscriptionViews(vendorIds: string[], caller?: AuthedUser) {
    // R55: non-UUID ids can match no vendor (unknown UUIDs are silently
    // dropped here) — filter them out before any In()/find reaches
    // Postgres as a uuid cast and 500.
    const ids = [
      ...new Set(
        (vendorIds ?? [])
          .map((s) => String(s).trim())
          .filter(Boolean)
          .filter((s) => UUID_RE.test(s)),
      ),
    ].slice(0, 100);
    if (!ids.length) return [];
    // R35 (D-62) — the batch is filtered to the vendors the caller may
    // read (owner / own / scoped); any other id is silently dropped,
    // never leaked. Admins and internal callers see the whole batch.
    let allowed = ids;
    if (caller) {
      const me = await this.users.findOne({ where: { id: caller.id } });
      if (!me || me.role !== 'admin') {
        const found = await this.vendors.find({
          where: ids.map((id) => ({ id })),
        });
        // فكرة 1: عضوية payments.view عند النشاط تفتح صفه في الدفعة
        // زي القراءة المفردة بالظبط.
        const teamRows = await this.team.find({ where: { userId: caller.id } });
        const teamOk = new Set<string>();
        for (const r of teamRows) {
          if (
            (await teamRowGrantsWithToggles(this.ds, r, 'payments.view')) ||
            (await teamRowGrantsWithToggles(this.ds, r, 'subscriptions.view'))
          ) {
            teamOk.add(r.vendorId);
          }
        }
        const eff = await effectivePermissions(this.ds, caller);
        const ok = new Set(
          found
            .filter(
              (v) =>
                v.ownerId === caller.id ||
                staffMayAccessVendor(eff, v.id, 'subscriptions.view') ||
                staffMayAccessVendor(eff, v.id, 'payments.view') ||
                teamOk.has(v.id),
            )
            .map((v) => v.id),
        );
        allowed = ids.filter((id) => ok.has(id));
        if (!allowed.length) return [];
      }
    }
    const [vendors, summaries, graceDays] = await Promise.all([
      this.vendors.find({ where: allowed.map((id) => ({ id })) }),
      this.subscriptionSummariesFor(allowed),
      // Subs-wallet adv5 P2-13: batch shape carries the grace
      // window like the single view (was missing entirely).
      this.subscriptionGraceDays(),
    ]);
    const subs = await this.subs.find({
      where: allowed.map((id) => ({ vendorId: id })),
      order: { createdAt: 'ASC' },
    });
    const latestByVendor = new Map<string, Subscription>();
    for (const s of subs) latestByVendor.set(s.vendorId, s);
    const planIds = [...new Set(subs.map((s) => s.planId))];
    const plans = planIds.length
      ? await this.plans.find({ where: planIds.map((id) => ({ id })) })
      : [];
    const planById = new Map(plans.map((p) => [p.id, p]));
    return vendors.map((v) => {
      const raw = latestByVendor.get(v.id);
      const s = summaries[v.id];
      if (!raw) {
        return {
          vendorId: v.id,
          subscription: null,
          amountMonthly: null,
          planName: null,
          standing: 'none',
          status: 'none',
          subscriptionStatus: 'none',
          subscriptionRowStatus: null,
          startsAt: null,
          endsAt: null,
          graceUntil: null,
          pattern: 'none',
          patternLabel: 'لم يدفع أي اشتراك بعد',
          paidMonths: [],
          totalPaidLifetime: 0,
          totalCommissionLifetime: s.totalCommissionLifetime,
          paidThisMonth: 0,
          owedMonths: 0,
          owedAmount: 0,
          pendingRefundDeductions: s.pendingRefundDeductions,
          pendingRefundDeductionCount: s.pendingRefundDeductionCount,
          lastPaidAt: null,
          lastPaymentMethod: null,
          // R65 — same rule as vendorSubscriptionView: a commission-only
          // vendor accrues commission with no subscription row, so the
          // commission figures come from the summary, never hardcoded 0.
          revenueModel: s.revenueModel ?? 'subscription',
          commissionPercent: s.commissionPercent,
          commissionAccrued: s.commissionAccrued,
          commissionPaid: s.commissionPaid,
          commissionOwed: s.commissionOwed,
          // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): بلا صف
          // اشتراك لا اشتراك مستحق أصلًا → البوابة مفتوحة دائمًا هنا.
          firstSubscriptionPaid: !!s.firstSubscriptionPaid,
          firstListingAllowed: !!s.firstListingAllowed,
          firstListingBlocked: !!s.firstListingBlocked,
          activationState: s.activationState ?? 'active',
          trialEndsAt: s.trialEndsAt ?? null,
          trialDays: s.trialDays ?? null,
          pendingTerms: s.pendingTerms ?? null,
          activationPowersOn: s.activationPowersOn ?? true,
          subscriptionPaidUntil: s.subscriptionPaidUntil ?? null,
          subscriptionGraceDays: graceDays,
        };
      }
      const plan = planById.get(raw.planId);
      return {
        ...raw,
        amountMonthly: plan ? Number(plan.priceMonthly) : null,
        planName: plan?.nameAr ?? null,
        status: s.status,
        standing: s.status,
        subscriptionStatus: s.status,
        subscriptionRowStatus: raw.status,
        startsAt: s.startsAt,
        endsAt: s.endsAt,
        pattern: s.pattern,
        patternLabel: s.patternLabel,
        paidMonths: s.paidMonths,
        totalPaidLifetime: s.totalPaidLifetime,
        totalCommissionLifetime: s.totalCommissionLifetime,
        paidThisMonth: s.paidThisMonth ?? 0,
        owedMonths: s.owedMonths,
        owedAmount: s.owedAmount,
        pendingRefundDeductions: s.pendingRefundDeductions,
        pendingRefundDeductionCount: s.pendingRefundDeductionCount,
        lastPaidAt: s.lastPaidAt,
        lastPaymentMethod: s.lastPaymentMethod,
        // R65 — the model + commission figures ride the batch view too.
        revenueModel: s.revenueModel ?? 'subscription',
        commissionPercent: s.commissionPercent,
        commissionAccrued: s.commissionAccrued,
        commissionPaid: s.commissionPaid,
        commissionOwed: s.commissionOwed,
        // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): البوابة
        // مشتقة من الدفتر — تُقرأ من نفس الملخص، لا من حقل يدوي.
        firstSubscriptionPaid: !!s.firstSubscriptionPaid,
        firstListingAllowed: !!s.firstListingAllowed,
        firstListingBlocked: !!s.firstListingBlocked,
        activationState: s.activationState ?? 'active',
        trialEndsAt: s.trialEndsAt ?? null,
        trialDays: s.trialDays ?? null,
        pendingTerms: s.pendingTerms ?? null,
        activationPowersOn: s.activationPowersOn ?? true,
        subscriptionPaidUntil: s.subscriptionPaidUntil ?? null,
        graceUntil: raw.graceUntil ?? null,
        subscriptionGraceDays: graceDays,
      };
    });
  }
  // ---- R18 «المشتركين» — subscription / commission payment ledger ----
  /** Calendar month of a date as 'YYYY-MM'; period bounds of that month. */
  private monthOf(d: Date) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }
  private monthBounds(d: Date) {
    const y = d.getFullYear(),
      m = d.getMonth();
    const first = dayStr(new Date(y, m, 1));
    const last = dayStr(new Date(y, m + 1, 0));
    return { first, last };
  }
  /** Write one ledger row. Amounts are never invented: callers pass the
   *  real amount (plan price for a subscription month, the recorded
   *  amount for a commission). Rows with amount <= 0 are skipped.
   *  R35: `period` overrides the paidAt-derived month — a payment
   *  settling an OLD month (arrears) or a FUTURE month (prepay) must
   *  carry THAT month's bounds, or the month would be credited to
   *  the wrong period and the arrears would never clear. */
  private async recordPayment(
    p: {
      vendorId: string;
      subscriptionId?: string | null;
      kind: 'subscription' | 'commission';
      amount: number;
      method?: string | null;
      paidAt: Date;
      source?: 'live' | 'backfill';
      period?: { first: string; last: string } | null;
    },
    em?: EntityManager | null,
  ) {
    // Task-B piastre: the ledger is decimal(10,2); a sub-piastre
    // amount (0.001) must never mint a 0.00 ledger row, and every
    // stored amount is the exact rounded piastre value.
    const amount = round2(Number(p.amount));
    // Money-adversarial-3 P1-4: a card-gateway refund reversal is
    // a NEGATIVE ledger row — the old <=0 guard silently dropped
    // it, so subscription/commission refunds never hit the books.
    if (!amount || (amount <= 0 && p.method !== 'card_gateway_refund'))
      return null;
    // P2-5: periodEnd حصري في كل الدفتر (مغطى ما دام اليوم <
    // paidUntil) — الفترة الافتراضية الشهرية كانت تكتب آخر يوم
    // شاملًا فتخسر يوم التغطية الأخير.
    const defaultBounds =
      p.kind === 'subscription' ? this.monthBounds(p.paidAt) : null;
    const b =
      p.period ??
      (defaultBounds?.first && defaultBounds?.last
        ? {
            first: defaultBounds.first,
            last: addCalendarDays(defaultBounds.last, 1),
          }
        : null);
    const payments = this.moneyRepo(
      em ?? null,
      SubscriptionPayment,
      this.payments,
    );
    return payments.save(
      payments.create({
        vendorId: p.vendorId,
        subscriptionId: p.subscriptionId ?? null,
        kind: p.kind,
        amount,
        method: p.method ?? null,
        paidAt: p.paidAt,
        periodStart: b ? b.first : null,
        periodEnd: b ? b.last : null,
        source: p.source ?? 'live',
      }),
    );
  }
  /** Finance audit #21: owner-payment idempotency. The key rides in
   *  the audit details of the original recording; a retry with the
   *  same key replays instead of recording a second month/payment. */
  /** OFF-13/14: replay is scoped to resource + intent, not
   *  action+key alone. `expect` fields must match the prior audit's
   *  details (amount compares numerically against amount/totalAmount);
   *  a reused key for a different legitimate payment returns null so
   *  the payment proceeds instead of being silently suppressed behind
   *  a success response. Same intent + same key still replays. */
  private async priorIdempotentAudit(
    action: string,
    key?: string | null,
    expect?: Record<string, unknown>,
    actorId?: string | null,
  ) {
    const k = String(key ?? '').trim();
    if (!k) return null;
    const rows = await this.audit
      .createQueryBuilder('a')
      .where('a.action = :action', { action })
      .andWhere(`a.details ->> 'idempotencyKey' = :k`, { k })
      .orderBy('a."createdAt"', 'ASC')
      .getMany();
    if (!expect || !Object.keys(expect).length) return rows[0] ?? null;
    const matches = (row: AuditLog) => {
      const d = row?.details ?? {};
      return Object.entries(expect).every(([field, want]) => {
        if (want === undefined) return true;
        if (field === 'amount') {
          const got = d.amount ?? d.totalAmount;
          return got != null && Math.abs(Number(got) - Number(want)) < 0.005;
        }
        if (field === 'periodsCount') {
          return Array.isArray(d.periods) && d.periods.length === Number(want);
        }
        if (field === 'periods') {
          // Coverage-seed O3: period IDENTITY, not just count.
          if (!Array.isArray(d.periods)) return false;
          const got = [...(d.periods as unknown[])].map(String).sort();
          const exp = [...(want as unknown[])].map(String).sort();
          return got.length === exp.length && got.every((x, i) => x === exp[i]);
        }
        if (field === 'resourceId') {
          // Scalar-only compare (resourceIds are uuids): a non-scalar
          // expect value can never match a real resourceId.
          if (want == null) return String(row.resourceId ?? '') === '';
          if (typeof want !== 'string' && typeof want !== 'number')
            return false;
          return String(row.resourceId ?? '') === String(want);
        }
        if (field === 'monthsCount') {
          // Legacy audits (pre Phase4 money2) carry no monthsCount:
          // absent = cannot disprove same intent, replay as before.
          return (
            d.monthsCount == null || Number(d.monthsCount) === Number(want)
          );
        }
        if (want === null) return d[field] == null;
        return scalarString(d[field]) === scalarString(want);
      });
    };
    const scoped = actorId ? rows.filter((r) => r.actorId === actorId) : rows;
    const found = scoped.find(matches);
    if (found) return found;
    // Coverage-seed O3: key exists but content/actor differs — a
    // reused key for a different intent must 409, never silently
    // execute a second money op or replay the wrong one.
    if (rows.length)
      throw new ConflictException(
        'نفس مفتاح عدم التكرار بمحتوى مختلف — ابدأ عملية جديدة بمفتاح جديد',
      );
    return null;
  }

  /** One-time reconstruction of payments made BEFORE the ledger table
   *  existed (fix round 2, 2026-11-28). Sources, in order:
   *  (1) audit-log lines 'subscription.cash_paid' (date + vendor; amount
   *  = the vendor's plan price — the audit line carried no amount) and
   *  'commission.cash_paid' (amount + method are in the audit details);
   *  (2) subscription rows whose paidAt is set (covers seed rows that
   *  never wrote an audit line). Deduped per vendor + kind + calendar
   *  day against ALL existing rows (live + backfill), so re-running is
   *  safe and only genuinely new history is inserted.
   *  Fix round 4, G1: the old «any backfill row exists → skip forever»
   *  guard is REMOVED — it fired after the first call backfilled
   *  unrelated vendors and then never ran again, so subscription rows
   *  created later (and the live seeded rows) were never backfilled.
   *  The backfill now runs at server boot AND lazily on every
   *  subscribers-endpoint call. It NEVER invents a payment: a vendor
   *  whose subscription has no audit line and no paidAt gets no ledger
   *  row (his terms come from ensureSubscriptionTerms; his standing is
   *  «owed» until the owner marks a payment). */
  async backfillSubscriptionPayments() {
    const seen = new Set<string>();
    const key = (vendorId: string, kind: string, d: Date) =>
      vendorId + '|' + kind + '|' + dayStr(d);
    // Capacity-debt: dedupe keys only — narrow columns on every
    // whole-table read in this backfill (rows still unbounded by
    // design: it reconstructs history and must see every key; the
    // fix is column weight, documented in the capacity-debt report).
    for (const p of await this.payments.find({
      select: { vendorId: true, kind: true, paidAt: true },
    }))
      seen.add(key(p.vendorId, p.kind, new Date(p.paidAt)));
    let inserted = 0;
    const entries = await this.audit.find({
      where: { action: 'subscription.cash_paid' },
      order: { createdAt: 'ASC' },
      select: {
        action: true,
        resourceId: true,
        details: true,
        createdAt: true,
      },
    });
    const commEntries = await this.audit.find({
      where: { action: 'commission.cash_paid' },
      order: { createdAt: 'ASC' },
      select: {
        action: true,
        resourceId: true,
        details: true,
        createdAt: true,
      },
    });
    // Fix round 6, I8 — the per-entry lookups below used to hit the DB
    // twice per audit line (subscription row + its plan). Preload both
    // tables once; the audit history is small and the maps are exact.
    const allSubs = await this.subs.find({
      order: { createdAt: 'ASC' },
      select: { id: true, vendorId: true, planId: true, createdAt: true },
    });
    const subById = new Map(allSubs.map((s) => [s.id, s]));
    const latestSubByVendor = new Map<string, Subscription>();
    for (const s of allSubs) latestSubByVendor.set(s.vendorId, s);
    const allPlans = await this.plans.find({
      select: { id: true, priceMonthly: true },
    });
    const planById = new Map(allPlans.map((p) => [p.id, p]));
    for (const e of [...entries, ...commEntries]) {
      const det = e.details ?? {};
      const vendorId = scalarString(det.vendorId ?? e.resourceId ?? '');
      if (!vendorId) continue;
      const kind =
        e.action === 'commission.cash_paid' ? 'commission' : 'subscription';
      const paidAt = new Date(e.createdAt);
      if (seen.has(key(vendorId, kind, paidAt))) continue;
      let amount = 0;
      let method = 'cash';
      let subscriptionId: string | null = null;
      if (kind === 'commission') {
        amount = Number(det.amount ?? 0);
        method = scalarString(det.method ?? 'cash');
      } else {
        // F2 — the amount of a pre-ledger subscription payment is the
        // plan price of THE subscription row this audit line was written
        // for (resourceId = the subscription id at write time), NOT the
        // vendor's CURRENT plan price: terms can change (e.g. 350 → 500)
        // and backfilling old payments at the new price both inflates
        // lifetime paid and makes the subscriber row disagree with the
        // business-management view, which shows the same plan price.
        // Fallback to the current plan only when that row is gone.
        const rowId = String(e.resourceId ?? '');
        const rowSub = rowId ? (subById.get(rowId) ?? null) : null;
        if (rowSub) {
          subscriptionId = rowSub.id;
          const rowPlan = planById.get(rowSub.planId);
          amount = Number(rowPlan?.priceMonthly ?? 0);
        } else {
          const sub = latestSubByVendor.get(vendorId);
          amount = Number(
            sub ? (planById.get(sub.planId)?.priceMonthly ?? 0) : 0,
          );
          subscriptionId = sub?.id ?? null;
        }
      }
      if (!amount || amount <= 0) continue;
      await this.recordPayment({
        vendorId,
        subscriptionId,
        kind,
        amount,
        method,
        paidAt,
        source: 'backfill',
      });
      seen.add(key(vendorId, kind, paidAt));
      inserted++;
    }
    const paidSubs = await this.subs
      .createQueryBuilder('s')
      .select(['s.id', 's.vendorId', 's.planId', 's.paidAt', 's.paymentMethod'])
      .where('s."paidAt" IS NOT NULL')
      .getMany();
    for (const s of paidSubs) {
      const paidAt = new Date(s.paidAt!);
      if (seen.has(key(s.vendorId, 'subscription', paidAt))) continue;
      const plan = planById.get(s.planId);
      const amount = Number(plan?.priceMonthly ?? 0);
      if (!amount || amount <= 0) continue;
      await this.recordPayment({
        vendorId: s.vendorId,
        subscriptionId: s.id,
        kind: 'subscription',
        amount,
        method: s.paymentMethod ?? 'cash',
        paidAt,
        source: 'backfill',
      });
      seen.add(key(s.vendorId, 'subscription', paidAt));
      inserted++;
    }
    return { backfilled: inserted, skipped: false };
  }
  /** «المشتركين» (R18): one row per vendor with everything the owner
   *  needs — identity, current subscription, payment pattern, lifetime
   *  totals, and what he owes. RULES (documented, no hidden math):
   *  - pattern is computed from the MONTHS with a subscription payment,
   *    from the earliest subscription start month through the current
   *    month: every month paid = «مستمر»; paid months with no gaps but
   *    the last paid month before the current one = «اشترك ثم توقف»;
   *    gaps in the middle = «متقطع»; no payment at all = «لم يدفع بعد».
   *  - owed = unpaid months in that same range × the CURRENT monthly
   *    amount. Suspension does not cancel the debt (it is the consequence
   *    of non-payment); only deletion ends it.
   *  - totalMonthly sums the current amount of subscribers whose
   *    subscription is active or in grace. totalPaidInRange sums
   *    subscription payments whose paidAt falls in [from, to] (all time
   *    when the range is omitted); totalPaidLifetime ignores the range.
   *  - q matches business name, owner name/email, or category name. */
  /** ONE subscription truth (fix round 4, G1): the per-vendor
   *  subscription summary — identity, current amount (the approved
   *  monthly amount from the subscription row's plan), ledger-derived
   *  standing, pattern, lifetime totals, owed months/amount. EVERY
   *  surface reads this one function: the subscribers list
   *  (listSubscribers), the dashboard dues alert (duesSummary), the
   *  single-vendor view (vendorSubscription), the unified join
   *  requests (listJoinRequests) and the vendor objects (via
   *  subscriptionSummariesFor). No other code computes subscription
   *  amounts or standings — a category default is never returned as
   *  an amount; a vendor with no subscription row has amount null
   *  and standing 'none'. */
  /** Fix round 6, I8 — ONE batched load for many vendors (was 5 queries
   *  PER vendor: owner, category, subscriptions, latest plan, payments).
   *  `subscriptionSummary` (single) and `subscriptionSummariesBatch`
   *  (lists) share `buildSubscriptionSummary` — the computation below
   *  is unchanged, only its inputs are preloaded. */
  async subscriptionSummary(
    v: Vendor,
    from: Date | null,
    to: Date | null,
    tx?: TermsTx,
  ) {
    const ctx = await this.loadSubscriptionContext([v], tx);
    return this.buildSubscriptionSummary(v, ctx, from, to);
  }
  async subscriptionSummariesBatch(
    vendors: Vendor[],
    from: Date | null,
    to: Date | null,
  ) {
    // Depths people P1-1: chunked — loadSubscriptionContext pulls
    // each vendor's full order/booking/payment/refund/wallet
    // history for the commission math, so peak memory must be one
    // chunk's history, never every vendor's at once (duesSummary /
    // listSubscribers pass ALL vendors). Summary rows themselves
    // are small; the history behind them is discarded per chunk.
    const CHUNK = 100;
    const out: SubscriptionSummary[] = [];
    for (let i = 0; i < vendors.length; i += CHUNK) {
      const slice = vendors.slice(i, i + CHUNK);
      const ctx = await this.loadSubscriptionContext(slice);
      for (const v of slice)
        out.push(this.buildSubscriptionSummary(v, ctx, from, to));
    }
    return out;
  }
  /** BLOCKER-PERF: same batch, but also returns the loaded context so
   *  the catalog list can enrich rows from it (owners / subscriptions /
   *  plans / category slugs) instead of re-querying those four tables
   *  a second time in the same request. Summaries are identical —
   *  same loadSubscriptionContext, same buildSubscriptionSummary. */
  async subscriptionSummariesBatchWithContext(
    vendors: Vendor[],
    from: Date | null,
    to: Date | null,
    opts?: { commission?: boolean },
  ) {
    // Depths people P1-1: same chunking; contexts merged (maps are
    // keyed by vendor/plan id, chunks are disjoint).
    const CHUNK = 100;
    const rows: SubscriptionSummary[] = [];
    let merged: SubscriptionContext | null = null;
    for (let i = 0; i < vendors.length; i += CHUNK) {
      const slice = vendors.slice(i, i + CHUNK);
      const ctx = await this.loadSubscriptionContext(slice, undefined, opts);
      for (const v of slice)
        rows.push(this.buildSubscriptionSummary(v, ctx, from, to));
      if (!merged) merged = ctx;
      else {
        for (const k of [
          'owners',
          'catNames',
          'catSlugs',
          'subsByVendor',
          'plansById',
          'paymentsByVendor',
          'pendingRefundsByVendor',
          'priceHistoryByPlan',
          'commissionAccruedByVendor',
          'commissionAccruedByVendorMonth',
          'termsHistoryByVendor',
        ] as const) {
          for (const [key, val] of ctx[k]) merged[k].set(key, val as never);
        }
      }
    }
    return { rows, ctx: merged as SubscriptionContext };
  }
  private async loadSubscriptionContext(
    vendors: Vendor[],
    tx?: TermsTx,
    opts?: { commission?: boolean },
  ): Promise<SubscriptionContext> {
    // PHASE4-PERF: commission=false skips the Order/Booking/Refund/
    // Wallet loads (every historical row for the page) that exist
    // only to accrue commission. The vendor LIST never emits
    // commissionAccrued/Owed or pendingRefundDeductions (enrichVendor
    // strips money for non-private readers and does not carry those
    // fields even for admin), and standing/status/pattern derive
    // from subs+payments+terms only — so the list was paying the
    // dominant per-request cost for numbers it throws away.
    // Default true: subscribers/dues/single-vendor keep full math.
    const owners = new Map<string, User>();
    const catNames = new Map<string, string | null>();
    const catSlugs = new Map<string, string | null>();
    const subsByVendor = new Map<string, Subscription[]>();
    const plansById = new Map<string, SubscriptionPlan>();
    const paymentsByVendor = new Map<string, SubscriptionPayment[]>();
    const pendingRefundsByVendor = new Map<
      string,
      { count: number; total: number }
    >();
    const priceHistoryByPlan = new Map<string, PlanPriceHistory[]>();
    const commissionAccruedByVendor = new Map<string, number>();
    const commissionAccruedByVendorMonth = new Map<
      string,
      Map<string, number>
    >();
    const termsHistoryByVendor = new Map<string, VendorTermsRow[]>();
    if (!vendors.length)
      return {
        owners,
        catNames,
        catSlugs,
        subsByVendor,
        plansById,
        paymentsByVendor,
        pendingRefundsByVendor,
        priceHistoryByPlan,
        commissionAccruedByVendor,
        commissionAccruedByVendorMonth,
        termsHistoryByVendor,
        globalCommissionPercent: 10,
      };
    const vendorIds = [...new Set(vendors.map((v) => v.id))];
    const ownerIds = [
      ...new Set(vendors.map((v) => v.ownerId).filter(Boolean)),
    ];
    const catIds = [
      ...new Set(vendors.map((v) => v.categoryId).filter(Boolean)),
    ];
    // R4-D452: داخل معاملة شروط النشاط كل القراءات على mgr نفسه
    // (اتصال واحد — درس D440) وبالتسلسل لا بالتوازي على اتصال
    // واحد؛ بلا tx نفس التوازي والمستودعات القائمة حرفيًا.
    const repo = <E extends ObjectLiteral>(
      entity: EntityTarget<E>,
      fallback: () => Repository<E>,
    ): Repository<E> => (tx ? tx.mgr.getRepository(entity) : fallback());
    const loads: LoadFns<SubscriptionLoads> = [
      // Global-scale narrowing: only the columns the summary /
      // enrich actually read (owner name/email/phone/gender,
      // category name/slug) — user rows carry heavy private fields
      // that never belong in a list-load anyway.
      () =>
        ownerIds.length
          ? repo(User, () => this.users).find({
              where: ownerIds.map((id) => ({ id })),
              select: {
                id: true,
                fullName: true,
                email: true,
                phone: true,
                gender: true,
              },
            })
          : Promise.resolve([] as User[]),
      () =>
        catIds.length
          ? repo(Category, () =>
              this.vendors.manager.getRepository(Category),
            ).find({
              where: catIds.map((id) => ({ id })),
              select: { id: true, nameAr: true, slug: true },
            })
          : Promise.resolve([] as Category[]),
      () =>
        repo(Subscription, () => this.subs).find({
          where: vendorIds.map((id) => ({ vendorId: id })),
          order: { createdAt: 'ASC' },
        }),
      // Plans are loaded AFTER subs, scoped to the planIds those
      // subs actually reference (was: whole table every call).
      () => Promise.resolve([] as SubscriptionPlan[]),
      () =>
        repo(SubscriptionPayment, () => this.payments).find({
          where: vendorIds.map((id) => ({ vendorId: id })),
          order: { paidAt: 'ASC' },
        }),
      // Fix round 14 (note 5): approved refunds still owed per business
      // (approved + cash-proof-pending). Remaining = ledger sum per
      // request (credit minus its spend/cash debits) — a settled request
      // contributes 0 by construction.
      // FINAL-GATE-PERF + global-scale narrowing (union of both):
      // only fields the commission/pending-refund math below reads
      // cross the wire (Order 53 cols -> 12, Booking 40 -> 15).
      // Wallet is refundRequestId/amount only (perf grouping; the
      // scale branch's extra id/vendorId are never read downstream,
      // so the narrower perf set wins). Adding a read below
      // without adding the column here breaks the math.
      () =>
        opts?.commission === false
          ? Promise.resolve([] as RefundRequest[])
          : repo(RefundRequest, () => this.refunds).find({
              where: vendorIds.map((id) => ({ vendorId: id })),
              select: {
                id: true,
                vendorId: true,
                status: true,
                kind: true,
                orderId: true,
                bookingId: true,
                amount: true,
                originalTotal: true,
              },
            }),
      // Money-adv8 P1-5: SQL aggregation — one summed row per
      // refund request instead of every wallet-ledger entry of
      // the chunk crossing the wire (downstream reads only
      // refundRequestId + amount, grouped again in JS). Falls
      // back to the entity find when no query runner exists
      // (unit fakes). Chunk bound (100 vendors, see
      // subscriptionSummariesBatch) caps peak history; the
      // commission math itself stays JS orderMoney/bookingMoney
      // — a SQL replica diverged before (snapshot rates), so
      // capacity proof remains a load-test item, not a rewrite.
      async () => {
        if (opts?.commission === false) return [] as WalletLedgerEntry[];
        const r = repo(WalletLedgerEntry, () => this.walletLedger);
        const mgr = (r as { manager?: { query?: unknown } }).manager;
        if (mgr && typeof mgr.query === 'function') {
          const rows = await (
            mgr.query as (
              q: string,
              params: unknown[],
            ) => Promise<Array<{ refundRequestId: string; amount: string }>>
          )(
            `SELECT "refundRequestId", SUM(amount) AS amount
               FROM wallet_ledger
              WHERE "vendorId" = ANY($1)
                AND "refundRequestId" IS NOT NULL
              GROUP BY "refundRequestId"`,
            [vendorIds],
          );
          return rows as unknown as WalletLedgerEntry[];
        }
        return r.find({
          where: vendorIds.map((id) => ({ vendorId: id })),
          select: { refundRequestId: true, amount: true },
        });
      },
      // R35 (D-17): plan price history, so unpaid months are priced
      // from the price in effect when they accrued.
      // Price history likewise scoped to referenced plans below.
      () => Promise.resolve([] as PlanPriceHistory[]),
      // تدقيق التقارير المالية (2026-12-10): العمولة المستحقة بنفس
      // حساب GET /finance/report حرفيًا (orderMoney/bookingMoney):
      // لقطة الطلب/الحجز تغلب النسبة الحالية، والنسبة العامة احتياطي
      // لمن بلا نسبة صريحة، وحجوزات تأجير السيارات داخلة، والأساس
      // المحصّل الصافي (مدفوع − مسترد معتمد) للمباع فقط. الحساب
      // القديم (SQL بنسبة التاجر الحالية على الطلبات بس) كان يخالف
      // التقرير في اللقطة/العام/التأجير فتطلع المستحقات والكشوف غلط.
      // Orders/bookings: only commission-math inputs travel
      // (orderMoney/bookingMoney) — notes/addresses/photos stay
      // in the DB instead of riding every summary load. Field
      // sets identical in final-gate-perf and global-scale.
      () =>
        opts?.commission === false
          ? Promise.resolve([] as Order[])
          : repo(Order, () => this.vendors.manager.getRepository(Order)).find({
              where: vendorIds.map((id) => ({ vendorId: id })),
              select: {
                id: true,
                vendorId: true,
                status: true,
                paymentMethod: true,
                paymentStatus: true,
                total: true,
                subtotal: true,
                cashOnDeliveryFee: true,
                deliveryFee: true,
                commissionRateSnapshot: true,
                commissionAccruesSnapshot: true,
                paymentModeSnapshot: true,
                amountDueNow: true,
                balanceDue: true,
                // Subs-wallet adv5 P1-3: orderMoney reads balancePaidAt
                // (split_online balance actually paid, then refunded);
                // without the column it arrived null and commission
                // accrued on the deposit only.
                balancePaidAt: true,
                createdAt: true,
              },
            }),
      () =>
        opts?.commission === false
          ? Promise.resolve([] as Booking[])
          : repo(Booking, () =>
              this.vendors.manager.getRepository(Booking),
            ).find({
              where: vendorIds.map((id) => ({ vendorId: id })),
              select: {
                id: true,
                vendorId: true,
                status: true,
                paymentStatus: true,
                totalPrice: true,
                paidAmount: true,
                paymentMethod: true,
                balanceMethod: true,
                paidOnlineAmount: true,
                walletCreditApplied: true,
                paidCashAmount: true,
                commissionRateSnapshot: true,
                commissionAccruesSnapshot: true,
                createdAt: true,
                resourceId: true,
                resourceType: true,
              },
            }),
      () =>
        repo(AppConfig, () => this.appConfig)
          .findOne({ where: { key: GLOBAL_COMMISSION_RATE_KEY } })
          .then(
            (r) =>
              r ??
              repo(AppConfig, () => this.appConfig).findOne({
                where: { key: 'commission_global' },
              }),
          ),
      // سجل شروط التجار (تجربة/رسوم/نموذج) — غيابه (جدول لسه
      // ما اتنشأش في بيئة اختبار بمستودعات وهمية) = سلوك قديم
      // بالشروط الحالية، لا انهيار قراءة المستحقات كلها.
      async () => {
        try {
          const r = repo(VendorTermsHistory, () => this.vendorTermsHistory);
          if (!r) return [] as VendorTermsHistory[];
          return await r.find({
            where: vendorIds.map((id) => ({ vendorId: id })),
            order: { validFrom: 'ASC' },
          });
        } catch {
          return [] as VendorTermsHistory[];
        }
      },
    ];
    const loaded: SubscriptionLoads[number][] = [];
    if (tx) {
      for (const load of loads) loaded.push(await load());
    } else {
      // PHASE3-PERF (pool fairness): firing all 12 loads at once let
      // ONE /vendors request check out the whole pool (max 10, less
      // per replica under the D1 budget) and starve every other
      // request behind pool checkout queueing. Bounded to 4 in
      // flight: same queries/results/order, a request can no longer
      // monopolise the pool, and concurrent lists interleave.
      const MAX_IN_FLIGHT = 4;
      const results: SubscriptionLoads[number][] = new Array<
        SubscriptionLoads[number]
      >(loads.length);
      let next = 0;
      await Promise.all(
        Array.from(
          { length: Math.min(MAX_IN_FLIGHT, loads.length) },
          async () => {
            while (next < loads.length) {
              const i = next++;
              results[i] = await loads[i]();
            }
          },
        ),
      );
      loaded.push(...results);
    }
    const [
      users,
      cats,
      subs,
      ,
      payments,
      refundReqs,
      walletEntries,
      ,
      orderRows,
      bookingRows,
      globalCfg,
      termsHist,
    ] = loaded as SubscriptionLoads;
    // Scoped plan + price-history loads (referenced planIds only).
    const planIds = [...new Set(subs.map((x) => x.planId).filter(Boolean))];
    const loadPlans = (): Promise<SubscriptionPlan[]> =>
      planIds.length
        ? repo(SubscriptionPlan, () => this.plans).find({
            where: planIds.map((id) => ({ id })),
          })
        : Promise.resolve([]);
    const loadPriceHist = (): Promise<PlanPriceHistory[]> =>
      planIds.length
        ? repo(PlanPriceHistory, () => this.priceHistory).find({
            where: planIds.map((id) => ({ planId: id })),
          })
        : Promise.resolve([]);
    // Same tx rule as above: sequential on the tx connection,
    // parallel otherwise.
    let plans: SubscriptionPlan[];
    let priceHist: PlanPriceHistory[];
    if (tx) {
      plans = await loadPlans();
      priceHist = await loadPriceHist();
    } else {
      [plans, priceHist] = await Promise.all([loadPlans(), loadPriceHist()]);
    }
    users.forEach((u) => owners.set(u.id, u));
    cats.forEach((c) =>
      catNames.set(
        c.id,
        c?.nameAr ?? (c as Category & { name?: string | null })?.name ?? null,
      ),
    );
    cats.forEach((c) => catSlugs.set(c.id, c?.slug ?? null));
    plans.forEach((p) => plansById.set(p.id, p));
    for (const h of priceHist) {
      const arr = priceHistoryByPlan.get(h.planId) ?? [];
      arr.push(h);
      priceHistoryByPlan.set(h.planId, arr);
    }
    for (const s of subs) {
      const arr = subsByVendor.get(s.vendorId) ?? [];
      arr.push(s);
      subsByVendor.set(s.vendorId, arr);
    }
    for (const p of payments) {
      const arr = paymentsByVendor.get(p.vendorId) ?? [];
      arr.push(p);
      paymentsByVendor.set(p.vendorId, arr);
    }
    for (const h of termsHist ?? []) {
      const arr = termsHistoryByVendor.get(h.vendorId) ?? [];
      arr.push({
        revenueModel: h.revenueModel ?? null,
        amountMonthly: Number(h.amountMonthly),
        commissionPercent: Number(h.commissionPercent),
        kind: h.kind ?? 'terms',
        validFrom: h.validFrom,
        validTo: h.validTo ?? null,
      });
      termsHistoryByVendor.set(h.vendorId, arr);
    }
    // FINAL-GATE-PERF: group wallet sums once — the old per-refund
    // walletEntries.filter was O(refunds x walletEntries) on every
    // vendor-list request. Same per-refund sum order, same rounding.
    const walletSumByRefund = new Map<string, number>();
    for (const e of walletEntries) {
      if (!e.refundRequestId) continue;
      walletSumByRefund.set(
        e.refundRequestId,
        (walletSumByRefund.get(e.refundRequestId) ?? 0) + Number(e.amount),
      );
    }
    for (const r of refundReqs) {
      // Refund loop — النزاع مال معلّق لسه مدين به التاجر، فيُحسب
      // مع المعلّق حتى يُحسم.
      if (
        r.status !== 'approved' &&
        r.status !== 'cash_pending_admin' &&
        r.status !== 'disputed'
      )
        continue;
      const remaining = Math.max(0, round2(walletSumByRefund.get(r.id) ?? 0));
      if (remaining <= 0) continue;
      const agg = pendingRefundsByVendor.get(r.vendorId) ?? {
        count: 0,
        total: 0,
      };
      agg.count += 1;
      agg.total = round2(agg.total + remaining);
      pendingRefundsByVendor.set(r.vendorId, agg);
    }
    const globalCommissionPercent = parseGlobalCommissionRate(globalCfg?.value);
    // خريطة الاسترداد المعتمد (نفس حالات finance) + لقطة الإجمالي الأصلي.
    const APPROVED = [
      'approved',
      'cash_pending_admin',
      'settled_cash',
      'settled_wallet',
      'settled_customer',
      'disputed',
    ];
    const refundByKey = new Map<
      string,
      { amount: number; originalTotal: number | null }
    >();
    for (const r of refundReqs) {
      if (!APPROVED.includes(r.status)) continue;
      const key = r.kind === 'order' ? `o:${r.orderId}` : `b:${r.bookingId}`;
      const prev = refundByKey.get(key);
      refundByKey.set(key, {
        amount: round2((prev?.amount ?? 0) + Number(r.amount ?? 0)),
        originalTotal:
          prev?.originalTotal != null
            ? prev.originalTotal
            : r.originalTotal != null
              ? Number(r.originalTotal)
              : null,
      });
    }
    const vendorById = new Map(vendors.map((v) => [v.id, v]));
    const termsOf = (vid: string) => {
      const v = vendorById.get(vid);
      const model = v?.revenueModel ?? 'subscription';
      return {
        rate: effectiveCommissionPercentForModel(
          model,
          Number(v?.commissionPercent ?? 0),
          v?.commissionExplicit,
          globalCommissionPercent,
        ),
        accrues: commissionAccrues(model),
        // R1-D203/D301: بوابة الاستحقاق — طلبات الأقسام الستة بس.
        orderEligible: isOrderCategorySlug(
          v ? (catSlugs.get(v.categoryId) ?? null) : null,
        ),
      };
    };
    // نوع مورد الحجوزات القديمة بلا لقطة resourceType (تأجير أم لا).
    const bookingResIds = [
      ...new Set(
        bookingRows
          .filter((b) => !b.resourceType && b.resourceId)
          .map((b) => b.resourceId as string),
      ),
    ];
    const bookingResTypeById = new Map<string, string>();
    if (bookingResIds.length) {
      // R4-D452: «جهد إضافي» يبتلع فشله — داخل معاملة تحت
      // SAVEPOINT حتى لا يُجهض خطأ SQL جانبي المعاملة كلها.
      const resRows = tx
        ? await this.termsSavepoint(tx, (t) =>
            t.mgr
              .getRepository(BookableResource)
              .find({ where: bookingResIds.map((id) => ({ id })) }),
          ).catch(() => [] as BookableResource[])
        : await this.vendors.manager
            .getRepository(BookableResource)
            .find({ where: bookingResIds.map((id) => ({ id })) })
            .catch(() => [] as BookableResource[]);
      for (const r of resRows) bookingResTypeById.set(r.id, r.type);
    }
    const addAccrued = (
      vid: string | null | undefined,
      amount: number,
      at?: Date | string | null,
    ) => {
      if (!vid || !amount) return;
      commissionAccruedByVendor.set(
        vid,
        round2((commissionAccruedByVendor.get(vid) ?? 0) + amount),
      );
      // نفس المبلغ في دلو شهر المعاملة — كشف فترة بعينها لا
      // يشمل كسب شهور بعدها (إصلاح فلوس 2026-12-11).
      const mk = at ? dayStr(at)?.slice(0, 7) : null;
      if (mk) {
        const byMonth =
          commissionAccruedByVendorMonth.get(vid) ?? new Map<string, number>();
        byMonth.set(mk, round2((byMonth.get(mk) ?? 0) + amount));
        commissionAccruedByVendorMonth.set(vid, byMonth);
      }
    };
    // شروط عمولة معاملة واحدة (إصلاح فلوس 2026-12-11): اللقطة
    // تغلب دائمًا (تبديل النموذج/النسبة بعدها لا يرجع عليها)؛
    // بلا لقطة تُقرأ شروط سجل التاجر السارية وقت المعاملة لا
    // الحالية؛ ومعاملة داخل فترة تجربة مسجلة عمولتها صفر حتى
    // لو لقطتها القديمة قالت تستحق («من غير رسوم على أيام
    // التجربة» — واللقطات الجديدة بتتصفّر في المنشأ أصلًا).
    const commissionTermsFor = (
      vid: string,
      eligible: boolean,
      snapRate: number | null | undefined,
      snapAccrues: boolean | null | undefined,
      at: Date | string | null | undefined,
    ): { rate: number; accrues: boolean } => {
      const t = termsOf(vid);
      const vRow = vendorById.get(vid);
      return transactionCommissionTerms({
        eligible,
        snapshotRate: snapRate,
        snapshotAccrues: snapAccrues,
        history: termsHistoryByVendor.get(vid) ?? [],
        fallbackModel: vRow?.revenueModel ?? 'subscription',
        fallbackPercent: t.rate,
        at,
      });
    };
    for (const o of orderRows) {
      if (!o.vendorId) continue;
      const t = termsOf(o.vendorId);
      const refundEntry = refundByKey.get(`o:${o.id}`);
      const ct = commissionTermsFor(
        o.vendorId,
        t.orderEligible,
        o.commissionRateSnapshot,
        o.commissionAccruesSnapshot,
        o.createdAt,
      );
      const m = orderMoney({
        status: o.status,
        paymentMethod: o.paymentMethod ?? null,
        paymentStatus: o.paymentStatus,
        total: Number(o.total),
        subtotal: Number(o.subtotal),
        cashOnDeliveryFee: Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0),
        approvedRefundAmount: refundEntry?.amount ?? 0,
        paidTotal: refundEntry?.originalTotal ?? undefined,
        paymentModeSnapshot: o.paymentModeSnapshot ?? null,
        amountDueNow: o.amountDueNow ?? null,
        balanceDue: o.balanceDue ?? null,
        balancePaidAt: o.balancePaidAt ?? null,
        commissionRate: ct.rate,
        commissionAccrues: ct.accrues,
      });
      addAccrued(o.vendorId, m.commission, o.createdAt);
    }
    for (const b of bookingRows) {
      if (!b.vendorId) continue;
      // R1-D203/D301: عمولة الحجز لتأجير السيارات بس — لقطة قديمة
      // true على طبيب/ملعب/خدمة لا تُنتج مستحقًا (بلا إعادة كتابة).
      const bEligible = bookingCommissionEligible(
        b.resourceType ??
          (b.resourceId ? bookingResTypeById.get(b.resourceId) : null),
      );
      const ct = commissionTermsFor(
        b.vendorId,
        bEligible,
        b.commissionRateSnapshot,
        b.commissionAccruesSnapshot,
        b.createdAt,
      );
      const m = bookingMoney({
        status: b.status,
        paymentStatus: b.paymentStatus,
        totalPrice: Number(b.totalPrice),
        paidAmount: Number(b.paidAmount ?? 0),
        approvedRefundAmount: refundByKey.get(`b:${b.id}`)?.amount ?? 0,
        paymentMethod: b.paymentMethod ?? null,
        balanceMethod: b.balanceMethod ?? null,
        paidOnlineAmount: Number(b.paidOnlineAmount ?? 0),
        walletCreditApplied: Number(b.walletCreditApplied ?? 0),
        paidCashAmount: Number(b.paidCashAmount ?? 0),
        commissionRate: ct.rate,
        commissionAccrues: ct.accrues,
      });
      addAccrued(b.vendorId, m.commission, b.createdAt);
    }
    return {
      owners,
      catNames,
      catSlugs,
      subsByVendor,
      plansById,
      paymentsByVendor,
      pendingRefundsByVendor,
      priceHistoryByPlan,
      commissionAccruedByVendor,
      commissionAccruedByVendorMonth,
      termsHistoryByVendor,
      globalCommissionPercent,
    };
  }
  /** Pure per-vendor computation — the SAME math every surface reads
   *  (subscribers list, dues alert, single-vendor view, join requests,
   *  vendor objects). Inputs come from loadSubscriptionContext; this
   *  function itself issues NO queries. */
  private buildSubscriptionSummary(
    v: Vendor,
    ctx: SubscriptionContext,
    from: Date | null,
    to: Date | null,
  ) {
    const now = new Date();
    const curMonth = this.monthOf(now);

    const owner = ctx.owners.get(v.ownerId) ?? null;
    const catName = ctx.catNames.get(v.categoryId) ?? null;
    const subs = ctx.subsByVendor.get(v.id) ?? [];
    const latest = subs.length ? subs[subs.length - 1] : null;
    const latestPlan = latest ? ctx.plansById.get(latest.planId) : null;
    const sub = latest
      ? {
          ...latest,
          amountMonthly: latestPlan ? Number(latestPlan.priceMonthly) : null,
          planName: latestPlan?.nameAr ?? null,
        }
      : null;
    const amountMonthly = sub ? Number(sub.amountMonthly ?? 0) : null;
    const allPayments = ctx.paymentsByVendor.get(v.id) ?? [];
    const subPayments = allPayments.filter((p) => p.kind === 'subscription');
    const commPayments = allPayments.filter((p) => p.kind === 'commission');
    // R35: a payment covers the month in its periodStart (set by
    // recordPayment at payment time); paidAt is only the fallback for
    // legacy rows. Paying December in January must mark December
    // paid, not January.
    const paidMonths = [
      ...new Set(
        subPayments.map((p) => {
          const ps = p.periodStart;
          const key = ps ? dayStr(ps)?.slice(0, 7) : null;
          return key ?? this.monthOf(new Date(p.paidAt));
        }),
      ),
    ].sort();
    // First month of the obligation: earliest subscription start (or first payment month).
    let firstMonth: string | null = null;
    if (subs.length && subs[0].startsAt) {
      const s0 = subs[0].startsAt;
      firstMonth = dayStr(s0)?.slice(0, 7) ?? null;
    }
    if (paidMonths.length && (!firstMonth || paidMonths[0] < firstMonth))
      firstMonth = paidMonths[0];
    // R35 (D-17): months in [firstMonth .. current] with no
    // subscription payment, each priced from the plan price in effect
    // DURING that month — a later plan-price edit can never reprice
    // an already-accrued unpaid month.
    // إصلاح فلوس 2026-12-11: التسعير من سجل شروط التاجر أولًا —
    // تغيير الرسوم (تبديل الخطة في applyPendingTerms) كان بيعيد
    // تسعير كل المتأخرات بالسعر الجديد، وشهر التجربة/العمولة-فقط
    // كان بيتحسب اشتراكًا مستحقًا. دلوقتي كل شهر بمبلغ الصف
    // الساري فيه (تجربة/عمولة-فقط = صفر وبرّه المتأخرات)، وبلا
    // صف يغطيه يرجع لسعر الخطة التاريخي كما كان.
    const termsHist = ctx.termsHistoryByVendor?.get(v.id) ?? [];
    const dueForMonth = (mm: string): number => {
      if (!sub) return 0;
      // P1-5: قبل اكتمال التفعيل الأول (موافقة/دفع) مفيش خدمة
      // اتمنحت فمفيش استحقاق يتراكم — الشهور دي صفر لحد ما
      // التفعيل يكتمل وبداية الاشتراك تتصفّر لوقتها. وقف رسوم
      // جديدة (fee_change) لتاجر قائم لا يصفّر متأخراته.
      const pendingKind = normalizePendingTerms(v.pendingTerms)?.kind;
      if (
        v.activationState === 'pending_agreement' ||
        v.activationState === 'pending_payment' ||
        (v.activationState === 'paused_terms' &&
          (pendingKind === 'initial' || pendingKind === 'trial'))
      )
        return 0;
      // Cancelled subscription: no accrual after the cancellation
      // month (historical due survives). See subscription-math.
      if (!subscriptionMonthAccrues(subs, mm)) return 0;
      const planPriceAt = latestPlan
        ? this.priceAtMonthFor(
            latestPlan.id,
            mm,
            Number(latestPlan.priceMonthly),
            ctx.priceHistoryByPlan,
          )
        : 0;
      return vendorSubscriptionDueForMonth(
        termsHist,
        {
          revenueModel: v.revenueModel ?? 'subscription',
          amountMonthly: planPriceAt,
          commissionPercent: Number(v.commissionPercent ?? 0),
        },
        mm,
      );
    };
    const unpaid = unpaidMonths(firstMonth, paidMonths, curMonth);
    // Finance audit #20/#22: allocate subscription money OLDEST
    // first. A rolling payment made in January while December was
    // owed used to mark January paid and leave December owed
    // forever; a 1-EGP row marked a 500-EGP month fully paid.
    // Now cumulative due through the current month is offset by
    // allocable payments (period starting <= current month; future
    // prepayments stay future), oldest month first, and a month
    // with a partial remainder stays owed for the remainder.
    const dueMonthsAll = owedSubscriptionMonths(
      firstMonth ? unpaidMonths(firstMonth, [], curMonth) : [],
      dueForMonth,
    );
    let allocable = round2(
      subPayments
        .filter((p) => {
          const ps = p.periodStart;
          const key = ps
            ? dayStr(ps)?.slice(0, 7)
            : this.monthOf(new Date(p.paidAt));
          return !key || key <= curMonth;
        })
        .reduce((a, p) => a + Number(p.amount ?? 0), 0),
    );
    const owedByMonth: { month: string; amount: number }[] = [];
    for (const row of dueMonthsAll) {
      const covered = Math.min(allocable, row.amount);
      allocable = round2(allocable - covered);
      const remaining = round2(row.amount - covered);
      if (remaining > 0.005)
        owedByMonth.push({ month: row.month, amount: remaining });
    }
    void unpaid;
    const owedMonths = owedByMonth.length;
    const owedAmount = round2(
      owedByMonth.reduce((sum, r) => sum + r.amount, 0),
    );
    const oldestOwedMonth = owedByMonth.length ? owedByMonth[0].month : null;
    let pattern: 'continuous' | 'stopped' | 'intermittent' | 'none';
    let patternLabel: string;
    if (!paidMonths.length) {
      pattern = 'none';
      patternLabel = 'لم يدفع أي اشتراك بعد';
    } else if (
      paidMonths[paidMonths.length - 1] === curMonth &&
      owedMonths === 0
    ) {
      pattern = 'continuous';
      patternLabel = 'مستمر';
    } else if (
      owedMonths > 0 &&
      paidMonths[paidMonths.length - 1] !== curMonth &&
      this.monthsHaveGap(paidMonths)
    ) {
      pattern = 'intermittent';
      patternLabel = 'متقطع — شهر وشهر';
    } else if (paidMonths[paidMonths.length - 1] !== curMonth) {
      pattern = 'stopped';
      patternLabel = 'اشترك ثم توقف';
    } else {
      pattern = 'intermittent';
      patternLabel = 'متقطع — شهر وشهر';
    }
    const inRange = (p: SubscriptionPayment) => {
      const t = new Date(p.paidAt).getTime();
      if (from && t < from.getTime()) return false;
      if (to && t > to.getTime()) return false;
      return true;
    };
    const rangeSub = subPayments.filter(inRange);
    const rangeComm = commPayments.filter(inRange);
    // Depths people P2-1: money sums are round2 — no float tails
    // (0.30000000004) in financial reports.
    const totalPaidLifetime = round2(
      subPayments.reduce((a, p) => a + Number(p.amount), 0),
    );
    const totalCommissionLifetime = round2(
      commPayments.reduce((a, p) => a + Number(p.amount), 0),
    );
    // Fix round 5, H1 — real money received THIS month (ledger rows
    // whose paidAt falls in the current calendar month). The dashboard
    // revenue card must read this, not a sum of monthly amounts for
    // vendors "in paid standing": the old dues figure added the full
    // amountMonthly for every vendor with a payment this month, which
    // is the same number only when every payment equals the plan
    // price — the ledger sum is the truth either way.
    // F2 — startsAt is the FIRST subscription date, never null when a
    // subscription exists: the earliest subscription row's startsAt
    // (terms changes and reactivations must NOT move it — see
    // setVendorTerms/createSubscription/reactivateVendor below). Legacy
    // fallbacks: earliest payment date, then earliest row's createdAt.
    // Previously startsAt came from the LATEST subscription row, and
    // reactivateVendor reset it to "today" whenever a period ended —
    // so the live tab showed «—»/a fresh date instead of the real start.
    const toDayStr = (d: unknown): string | null =>
      dayStr(d as Date | string | null);
    let startsAt: string | null = subs.length
      ? toDayStr(subs[0].startsAt)
      : null;
    if (!startsAt && subPayments.length)
      startsAt = toDayStr(subPayments[0].paidAt);
    if (!startsAt && subs.length) startsAt = toDayStr(subs[0].createdAt);
    const endsAt: string | null = sub ? toDayStr(sub.endsAt) : null;
    // النموذج المتدحرج (أحمد 2026-12-09): نهاية التغطية المدفوعة —
    // أبعد periodEnd في دفتر الاشتراك (كل دفعة مؤكدة = شهر من لحظة
    // تأكيدها، والدفع المبكر يمدّد بعدها)؛ وإن وُجدت دفعات بلا
    // periodEnd (صفوف قديمة) فـ endsAt الصف هو الاحتياطي. null لمن
    // لم يدفع أي اشتراك بعد — فتبقى له القاعدة التقويمية القديمة.
    // التاجر مغطى ما دام يوم اليوم < paidUntil (أي حتى نهاية اليوم
    // السابق له) — فالدفع 20 ديسمبر يغطي حتى 19 يناير، ويوم 20
    // يناير نفسه أول يوم غير مغطى.
    let paidUntil: string | null = null;
    for (const p of subPayments) {
      const pe = p.periodEnd;
      const d = pe ? dayStr(pe) : null;
      if (d && (!paidUntil || d > paidUntil)) paidUntil = d;
    }
    // Subs-wallet adv5 P1-6: legacy fallback capped by the latest
    // PAID month — a free endsAt extension invents no coverage.
    if (!paidUntil && subPayments.length)
      paidUntil = legacyPaidUntil(paidMonths, endsAt);
    // P2-4: نفس حارس currentPaidUntil — استرداد بطاقة قلّص
    // endsAt، فأبعد periodEnd في الدفتر لا يفضل «مدفوع» بعد
    // رجوع الدين؛ التغطية تقف عند endsAt المقلّص.
    if (
      paidUntil &&
      endsAt &&
      paidUntil > endsAt &&
      subPayments.some((pay) => Number(pay.amount) < 0)
    )
      paidUntil = endsAt;
    // F2 — status is the LEDGER-derived payment standing
    // (paid/owed/grace/suspended/none), not the subscription row's status:
    // the live tab showed «مدفوع» from the row status while the ledger
    // said nothing was paid. The raw subscription status stays visible
    // as subscriptionStatus. Fix round 4, G1: a vendor with NO
    // subscription row is 'none' («لا يوجد اشتراك») — NEVER 'paid':
    // the old 'paid' here is what made one card say «الحالة: مدفوع»
    // while its pattern badge said «لم يدفع بعد».
    let status: 'paid' | 'owed' | 'grace' | 'suspended' | 'none';
    // R35 (S-D7): grace is only live while graceUntil is today or
    // later — an expired grace is 'owed', never 'grace' (the daily
    // job also flips the stored row; this read-side rule is the
    // backstop so a missed job run can never hide arrears).
    const graceActive =
      sub?.status === 'grace' &&
      !!sub?.graceUntil &&
      String(sub.graceUntil) >= dayStr(now)!;
    if (v.status === 'suspended' || sub?.status === 'suspended')
      status = 'suspended';
    else if (!sub) status = 'none';
    else if (graceActive) status = 'grace';
    // النموذج المتدحرج (أحمد 2026-12-09): التاجر الذي شهره المدفوع
    // لسه مخلصش «مدفوع» — حتى لو حسب التقويم عليه الشهر الحالي
    // (دفع 20 ديسمبر يغطيه حتى 19 يناير، ففي يناير التقويم يقول
    // «عليه يناير» بينما شهره المفعّل لم ينتهِ بعد). هذا الفحص قبل
    // فحص owedMonths عمدًا. بلا paidUntil (لم يدفع أبدًا) تبقى
    // القاعدة التقويمية كما كانت.
    else if (paidUntil && paidMonths.length > 0 && dayStr(now)! < paidUntil)
      status = 'paid';
    else if (owedMonths > 0) status = 'owed';
    // الشهر الحالي غير المدفوع «مستحق» بس لو استحقاقه فعلًا > 0 —
    // شهر تجربة/عمولة-فقط/صفر مش دين (كان بيوسم التاجر مدينًا
    // أثناء تجربته ويوقّفه المجدول).
    else if (
      amountMonthly != null &&
      !paidMonths.includes(curMonth) &&
      dueForMonth(curMonth) > 0
    )
      status = 'owed';
    else status = 'paid';
    // R65 + إصلاح فلوس 2026-12-11 — بوابة النموذج بتسري لقدام
    // بس، مش بأثر رجعي: النموذج الحالي بيحدد الشروط المعروضة
    // (المبلغ الشهري/النسبة الفعالة) واستحقاق الشهور/المعاملات
    // الجديدة (عبر سجل الشروط ولقطات الطلبات)، لكنه ما يصفّرش
    // مستحقات الماضي — تاجر بدّل لاشتراك-فقط يفضل مدينًا
    // بعمولة كسبها قبل التبديل، وبدّل لعمولة-فقط تفضل متأخرات
    // اشتراكه قبل التبديل قائمة، وشهور العمولة-فقط نفسها
    // استحقاقها صفر من سجل الشروط فما ترجعش دينًا لو بدّل تاني.
    const revenueModel = v.revenueModel ?? 'subscription';
    const subAccrues = subscriptionAccrues(revenueModel);
    if (!subAccrues && owedMonths === 0) status = 'none';
    const row = {
      vendorId: v.id,
      businessName: v.nameAr,
      categoryId: v.categoryId,
      categoryName: catName,
      // Contract aliases: `category` (= category name) and `amount`
      // (= the approved monthly amount) are the field names the
      // subscribers tab reads; amountMonthly/categoryName stay for
      // backwards compatibility.
      category: catName,
      amount: subAccrues ? amountMonthly : null,
      ownerId: v.ownerId,
      ownerName: owner?.fullName ?? null,
      ownerEmail: owner?.email ?? null,
      ownerPhone: owner?.phone ?? null,
      // Vendor title for the subscribers tab owner cell (null when
      // gender unknown / no personal title — neutral fallback).
      ownerTitle: vendorTitleFor(
        ctx.catSlugs.get(v.categoryId) ?? null,
        normalizeGender(owner?.gender),
      ),
      vendorStatus: v.status,
      // R65 — the per-vendor revenue model, on every row so the
      // subscribers/dues views and the reports can group by it.
      revenueModel,
      subscriptionId: sub?.id ?? null,
      planName: sub?.planName ?? null,
      amountMonthly: subAccrues ? amountMonthly : null,
      status,
      // Fix round 5, H1 — `subscriptionStatus` is the LEDGER-derived
      // standing, exactly like `status` (they are the same value on
      // purpose: two names for the one truth, because different
      // frontend surfaces read different names). It used to be the raw
      // subscription-row status ('active'), which every surface read
      // as «paid». The raw row status now lives ONLY in
      // `subscriptionRowStatus` — it means "terms are active", never
      // "this vendor paid". A vendor with standing 'none'/'owed' is
      // therefore never reported as paid by any endpoint.
      subscriptionStatus: status,
      subscriptionRowStatus: sub?.status ?? null,
      startsAt,
      endsAt,
      // النموذج المتدحرج (أحمد 2026-12-09): نهاية الشهر المفعّل
      // الحالي ('YYYY-MM-DD'، أو null لمن لم يدفع بعد) — الاستحقاق
      // عندها، والتذكيرات قبلها، والإيقاف بعد السماح. يقرأها المجدول
      // والسويب والواجهة (تبويب الاشتراك يعرض «شغال لحد» منها).
      subscriptionPaidUntil: paidUntil,
      // R45 (follow-up 5) — the grace end date rides on EVERY summary
      // row (subscribers list, dues alert, batch views, vendor
      // objects): the owner UI rendered «في مهلة» with the period but
      // no grace date anywhere, because this row never carried it —
      // even though w4SubRow already has a «سماح حتى» slot waiting
      // for it and w15FillSubsByVendor already maps it. Null unless
      // the subscription row is in grace.
      graceUntil: sub?.graceUntil ?? null,
      lastPaidAt: subPayments.length
        ? subPayments[subPayments.length - 1].paidAt
        : null,
      lastPaymentMethod: subPayments.length
        ? subPayments[subPayments.length - 1].method
        : null,
      pattern,
      patternLabel,
      paidMonths,
      totalPaidLifetime,
      totalCommissionLifetime,
      // R35 (settings C-D1) — accrued commission owed, on every row so
      // the subscribers/dues views show it without a second call:
      // accrued (Σ non-cancelled orders × the vendor's STORED %,
      // loadSubscriptionContext) minus commission actually paid
      // (ledger kind='commission' = totalCommissionLifetime above).
      // Floored at 0 — an overpaid vendor owes nothing; the surplus
      // is not a credit. The stored % itself rides along so the views
      // never fall back to a hardcoded 10%.
      // النسبة المعروضة هي فعالة النموذج الحالي؛ المتراكم/
      // المستحق تاريخيان ولا يتصفّران بتبديل النموذج (فوق).
      commissionPercent: effectiveCommissionPercentForModel(
        revenueModel,
        Number(v.commissionPercent ?? 0),
        v.commissionExplicit,
        ctx.globalCommissionPercent,
      ),
      commissionAccrued: ctx.commissionAccruedByVendor.get(v.id) ?? 0,
      commissionPaid: totalCommissionLifetime,
      commissionOwed: Math.max(
        0,
        round2(
          (ctx.commissionAccruedByVendor.get(v.id) ?? 0) -
            totalCommissionLifetime,
        ),
      ),
      // عمولة متراكمة بشهر المعاملة — كشف فترة بعينها بيتحسب
      // منها حتى نهاية فترته بس.
      commissionAccruedByMonth: Object.fromEntries(
        ctx.commissionAccruedByVendorMonth?.get(v.id) ?? [],
      ),
      paidThisMonth: round2(
        subPayments
          .filter((p) => this.monthOf(new Date(p.paidAt)) === curMonth)
          .reduce((a, p) => a + Number(p.amount), 0),
      ),
      totalPaidInRange: round2(
        rangeSub.reduce((a, p) => a + Number(p.amount), 0),
      ),
      totalCommissionInRange: round2(
        rangeComm.reduce((a, p) => a + Number(p.amount), 0),
      ),
      // متأخرات تاريخية مجمّدة الأسعار (شهور التجربة/العمولة-فقط
      // برّه أصلًا) — لا تتصفّر بتبديل النموذج الحالي.
      owedMonths,
      owedAmount,
      owedByMonth,
      oldestOwedMonth,
      // تدفق التفعيل (أحمد 2026-12-10) حل محل بوابة الدفع الأول:
      // الصلاحيات مقفولة ما دام التاجر معلّق موافقة/دفع أو واقف
      // مؤقتًا؛ التجربة والنشط شغالين. firstListingBlocked اسم
      // توافق قديم = نفس قفل التفعيل، وسماح النشر الأول اتلغى.
      firstSubscriptionPaid: paidMonths.length > 0,
      firstListingAllowed: false,
      activationState: v.activationState ?? 'active',
      trialEndsAt: v.trialEndsAt ? String(v.trialEndsAt).slice(0, 10) : null,
      trialDays: v.trialDays ?? null,
      pendingTerms: normalizePendingTerms(v.pendingTerms),
      // R4-D424: رسوم سارية غير مكتملة تقفل الصلاحيات من يوم
      // تنفيذها، لا من سويب المهمة اليومية.
      activationPowersOn: activationPowersOn(
        v.activationState,
        v.trialEndsAt,
        dayStr(now)!,
        v.status,
        normalizePendingTerms(v.pendingTerms),
      ),
      firstListingBlocked: !activationPowersOn(
        v.activationState,
        v.trialEndsAt,
        dayStr(now)!,
        v.status,
        normalizePendingTerms(v.pendingTerms),
      ),
      // Fix round 14 (note 5 — auto-deduct): approved refunds this
      // business still owes its customers (remaining EGP + count).
      // A separate obligation line — owedAmount (subscription to the
      // owner) is NEVER reduced by customer refunds.
      pendingRefundDeductions: ctx.pendingRefundsByVendor.get(v.id)?.total ?? 0,
      pendingRefundDeductionCount:
        ctx.pendingRefundsByVendor.get(v.id)?.count ?? 0,
      // Depths people P2-5: payment arrays are capped at the latest
      // 100 rows (counts + truncated flags say when more exist);
      // lifetime/range TOTALS above always cover the full ledger.
      paymentsInRangeCount: rangeSub.length,
      paymentsInRangeTruncated: rangeSub.length > 100,
      commissionInRangeCount: rangeComm.length,
      commissionInRangeTruncated: rangeComm.length > 100,
      // Depths people P2-5: ONE copy only — `payments` is the
      // in-range subscription payments (frontend contract); the
      // duplicate paymentsInRange array is gone (count/truncated
      // above still describe the full range).
      payments: rangeSub.slice(-100).map((p) => ({
        id: p.id,
        kind: p.kind,
        amount: Number(p.amount),
        method: p.method,
        paidAt: p.paidAt,
        periodStart: p.periodStart,
        periodEnd: p.periodEnd,
      })),
      commissionInRange: rangeComm.slice(-100).map((p) => ({
        id: p.id,
        kind: p.kind,
        amount: Number(p.amount),
        method: p.method,
        paidAt: p.paidAt,
      })),
    };
    return row;
  }
  /** Round 32 (U1) — the dues/subscribers reads are the dashboard's
   *  hot path, and the lazy subscription heals ran IN FULL on every
   *  single read: ensureSubscriptionTerms (vendors + subs + categories
   *  + plans), backfillSubscriptionPayments (ALL payments + ALL
   *  cash-paid audit lines + ALL subs + ALL plans + paid-subs) and
   *  cleanupOrphanSubscriptions (3 DELETEs) — ~13 sequential DB
   *  round trips before the read itself even starts. Locally that is
   *  ~25 ms, but Railway -> Supabase pooler round trips cost
   *  ~0.2-1 s each (measured live 2026-12-02: GET /categories
   *  0.5-1.5 s, GET /vendors?withSubs=1 1.4-1.9 s vs /health 0.34 s),
   *  so one dues read cost ~15 s live, and the post-mutation burst
   *  (dues + subscribers + vendors + join-requests, each re-running
   *  the chain against a 10-connection pool) stretched it to
   *  ~15-30 s — the R30/R31 live lag the frontend refresh alone
   *  could never fix (the vendors list, which never ran the chain,
   *  updated "at once" live while dues lagged).
   *  The heals are still needed — but only when something is actually
   *  missing. This ONE cheap probe (a single round trip of EXISTS
   *  checks) decides whether any of them has work to do; the full
   *  heal runs only then, in the same order as before. The checks
   *  mirror the heal logic exactly (the probe only DECIDES; the full
   *  heal stays the authority, so a false positive costs one wasted
   *  run and never a wrong result):
   *  - terms: an approved vendor with no subscription row (approve /
   *    status / terms paths already create terms synchronously, and
   *    boot heals the seed — so this is normally false). The probe
   *    returns the DISTINCT category slugs of such vendors and the
   *    check runs against the DB tier table in code: tier-0 categories
   *    (government, news) NEVER get terms by design, so a bare
   *    "approved vendor without a row" EXISTS would fire on every
   *    read forever for their seed vendors; and the DB tier table
   *    stays the single source of truth for which slugs carry a tier;
   *  - backfill: a cash-paid audit line, or a subscription row with
   *    paidAt, that has NO ledger row for the same vendor + kind +
   *    Cairo calendar day (the backfill dedup key — dayStr runs in
   *    Africa/Cairo, hence AT TIME ZONE 'Africa/Cairo') AND would
   *    actually insert (amount > 0: the plan price for subscription
   *    lines, the recorded amount for commission lines). Lines the
   *    backfill would skip (plan price 0, or a deleted vendor's row)
   *    do NOT trigger a run — otherwise every read would re-run the
   *    full backfill forever;
   *  - orphans: the same three NOT IN predicates the DELETEs use.
   *  Boot (main.ts) still runs the full heals unconditionally, and
   *  every mutation that creates terms/payments (approve, setVendor
   *  Terms, markCashPaid, delete cascade) maintains the data, so a
   *  steady-state read does no heal work at all.
   *  Round 33 (U1b) — single-flight: the probe above is one cheap
   *  round trip, but when it fires, EVERY concurrent read ran the
   *  full heal chain (~13 round trips each) — the post-mutation burst
   *  (dues + subscribers + join-requests firing at once) ran up to
   *  ~7 duplicate chains against a 10-connection pool, amplifying
   *  the burst that already makes the dues read the slowest. One
   *  shared promise now covers the probe + heal as ONE unit: a caller
   *  arriving while a unit is in flight awaits it instead of probing
   *  again. Covering the probe too (not just the heal) closes the
   *  probe-then-claim race of a probe-per-read design, where a caller
   *  whose probe returned "need heal" just before another caller's
   *  heal cleared the slot would start a duplicate full chain.
   *  The shared promise never rejects to callers (caught + logged
   *  inside) — heals are idempotent and the next read re-probes, so
   *  a failed heal must never fail the read itself. It clears on
   *  settle so a later genuine need re-runs. PeopleService is a
   *  default singleton @Injectable, so this field is shared across
   *  concurrent requests in the one backend process. Boot heals
   *  (main.ts) call the heal functions directly and are unaffected;
   *  the heal logic, probe predicates and dues math are untouched. */
  private healInFlight: Promise<void> | null = null;

  private async runSubscriptionHealsIfNeeded(): Promise<void> {
    if (this.healInFlight) {
      await this.healInFlight;
      return;
    }
    const p = this.runSubscriptionHealsOnce().catch((e: unknown) => {
      console.warn(
        '[subscription-heals] heal run failed, continuing to read:',
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
    });
    this.healInFlight = p;
    try {
      await p;
    } finally {
      if (this.healInFlight === p) this.healInFlight = null;
    }
  }

  private async runSubscriptionHealsOnce(): Promise<void> {
    const rows = await this.subs.query<HealProbeRow[]>(
      `SELECT
        (SELECT string_agg(DISTINCT c.slug, ',') FROM vendors v LEFT JOIN categories c ON c.id::text = v."categoryId"::text WHERE v.status = 'approved'
          AND v."revenueModel" IS DISTINCT FROM 'commission'
          AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s."vendorId"::text = v.id::text)) AS "missingTermSlugs",
        (EXISTS (SELECT 1 FROM audit_log a
          WHERE a.action IN ('subscription.cash_paid', 'commission.cash_paid')
          AND NOT EXISTS (SELECT 1 FROM subscription_payments p
            WHERE p."vendorId" = COALESCE(a.details ->> 'vendorId', a."resourceId")
              AND p.kind = CASE WHEN a.action = 'commission.cash_paid' THEN 'commission' ELSE 'subscription' END
              AND DATE(p."paidAt" AT TIME ZONE 'Africa/Cairo') = DATE(a."createdAt" AT TIME ZONE 'Africa/Cairo'))
          AND CASE WHEN a.action = 'commission.cash_paid'
            THEN CASE WHEN a.details ->> 'amount' ~ '^[0-9]+(\\.[0-9]+)?$' THEN (a.details ->> 'amount')::numeric ELSE 0 END
            ELSE COALESCE(
              (SELECT sp."priceMonthly" FROM subscriptions s JOIN subscription_plans sp ON sp.id::text = s."planId"::text WHERE s.id::text = a."resourceId"::text),
              (SELECT sp."priceMonthly" FROM subscriptions s JOIN subscription_plans sp ON sp.id::text = s."planId"::text WHERE s."vendorId" = COALESCE(a.details ->> 'vendorId', a."resourceId") ORDER BY s."createdAt" DESC LIMIT 1),
              0) END > 0)
        OR EXISTS (SELECT 1 FROM subscriptions s JOIN subscription_plans sp ON sp.id::text = s."planId"::text
          WHERE s."paidAt" IS NOT NULL AND sp."priceMonthly" > 0
          AND NOT EXISTS (SELECT 1 FROM subscription_payments p
            WHERE p."vendorId" = s."vendorId" AND p.kind = 'subscription'
            AND DATE(p."paidAt" AT TIME ZONE 'Africa/Cairo') = DATE(s."paidAt" AT TIME ZONE 'Africa/Cairo')))) AS "needBackfill",
        (EXISTS (SELECT 1 FROM subscriptions s WHERE s."vendorId"::text NOT IN (SELECT id::text FROM vendors))
          OR EXISTS (SELECT 1 FROM subscription_payments p WHERE p."vendorId"::text NOT IN (SELECT id::text FROM vendors))
          OR EXISTS (SELECT 1 FROM subscription_payments p WHERE p."subscriptionId" IS NOT NULL AND p."subscriptionId"::text NOT IN (SELECT id::text FROM subscriptions))) AS "needCleanup",
        (EXISTS (SELECT 1 FROM subscriptions s
                   JOIN vendors v ON v.id::text = s."vendorId"::text
                   JOIN users u ON u.id = v."ownerId"
                  WHERE s."startsAt" < '2026-12-01'
                    AND DATE(v."createdAt" AT TIME ZONE 'Africa/Cairo') < '2026-12-01'
                    AND u.phone ~ '^010000000(0[0-6]|1[0-2])$'
                    AND NOT EXISTS (SELECT 1 FROM subscription_payments p
                                     WHERE p."vendorId"::text = v.id::text AND p.kind = 'subscription'))) AS "needSeedArrearsReset",
        (EXISTS (SELECT 1 FROM audit_log a
                   JOIN subscriptions s ON s.id::text = a.details ->> 'subscriptionId'
                  WHERE a.action = 'vendor.reactivated'
                    AND a.details ->> 'graceUntil' = '2026-12-10'
                    AND a."createdAt" >= '2026-12-03T21:00:00Z'
                    AND a."createdAt" < '2026-12-03T22:00:00Z'
                    AND s.status = 'grace'
                    AND s."graceUntil" = '2026-12-10')) AS "needGraceUntilHeal"`,
    );
    const r: HealProbeRow = rows?.[0] ?? {};
    const missingTermSlugs = String(r.missingTermSlugs ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // R35 (P1-6): the tier truth is the DB table, not the old static
    // map — a tier-0 slug never gets terms by design.
    const tiers = await this.getCategoryTiers();
    const tierBySlug = new Map(
      tiers
        .filter((t) => t.size === PeopleService.DEFAULT_TIER_SIZE)
        .map((t) => [t.category, t.amount]),
    );
    const needTerms = missingTermSlugs.some(
      (s) => (tierBySlug.get(s) ?? 0) > 0,
    );
    if (needTerms) await this.ensureSubscriptionTerms();
    // R44 — lazy seed-arrears reset: a dues/subscribers read also
    // converges any phantom-November seed row the boot heal missed
    // (e.g. a row created after boot by a terms edit), same predicate
    // as the boot heal; idempotent, no-op when nothing matches.
    if (r.needSeedArrearsReset) await this.resetSeedVendorArrears();
    // R46 — lazy grace-date heal: a subscribers/dues read also
    // converges any Dec-10 grace row from the Dec 4 00:41 +03 mass
    // reactivation that the boot heal missed (e.g. a row restored
    // after boot), same predicate as the boot heal; idempotent.
    if (r.needGraceUntilHeal) await this.healGraceUntilKuwaitMidnight();
    if (r.needBackfill) await this.backfillSubscriptionPayments();
    if (r.needCleanup) await this.cleanupOrphanSubscriptions();
  }
  /** R35 (B-D6, D-15) — the subscribers list is subscribers ONLY:
   *  pending / rejected vendors and vendors with no subscription
   *  terms (tier-0, never get terms) are excluded. Suspended vendors
   *  ARE subscribers in arrears and stay, with their status shown.
   *  Shared by listSubscribers and duesSummary so the two surfaces
   *  can never disagree about who counts. */
  private subscriberRows(rows: SubscriptionSummary[]): SubscriberRow[] {
    // Money review 2026-12-21 (high): a commission-only vendor with
    // HISTORICAL subscription arrears (from before the model switch)
    // must stay in dues — excluding the model entirely hid that debt
    // from totalOwed, asymmetric with historical commission owed by
    // a subscription-only vendor. buildSubscriptionSummary already
    // reports status 'none' when a commission-only vendor owes
    // nothing, so the status gate alone excludes the clean ones;
    // commission-only months themselves accrue 0 via terms history.
    return rows.filter(
      (r) =>
        r.subscriptionId &&
        r.status !== 'none' &&
        r.vendorStatus !== 'pending' &&
        r.vendorStatus !== 'rejected',
    );
  }
  /** R65 + money-adv8 P1-4 — THE per-model breakdown semantics,
   *  identical at both call sites (listSubscribers + duesSummary):
   *  `rows` = subscriber rows PLUS commission-only debtors (counted
   *  in vendorCount/monthly/owed, so the commission bucket is real
   *  money owed, never a structural zero hiding debt);
   *  `extraCommissionRows` = every eligible vendor, commission
   *  owed/paid only, deduped by vendorId against `rows` so no
   *  vendor is ever counted twice. Callers set
   *  totalCommissionOwed = Σ bucket totalCommissionOwed, so the
   *  invariant holds in both responses by construction. */
  private byModelBreakdown(
    rows: SubscriptionSummary[],
    extraCommissionRows: SubscriptionSummary[] = [],
  ) {
    return byModelBreakdownRows(rows, extraCommissionRows);
  }
  /** Depths people P1-2: approved vendors who owe COMMISSION but
   *  are not subscriber rows (commission-only, clean subscription
   *  standing). Their debt must surface in overdue/allSettled and
   *  byModel — «الكل مسوّى» beside a commission debt is a lie. */
  private commissionDebtors(
    allRows: SubscriptionSummary[],
    subscriberRows: SubscriptionSummary[],
  ): SubscriptionSummary[] {
    const inRows = new Set(subscriberRows.map((r) => r.vendorId));
    return allRows.filter(
      (r) =>
        !inRows.has(r.vendorId) &&
        r.vendorStatus !== 'pending' &&
        r.vendorStatus !== 'rejected' &&
        Number(r.commissionOwed ?? 0) > 0,
    );
  }
  async listSubscribers(opts: {
    from?: string;
    to?: string;
    q?: string;
    limit?: string;
    offset?: string;
  }) {
    // G1 — heal before reading: materialise missing tier terms, then
    // rebuild any pre-ledger history (both idempotent). Round 32 (U1):
    // the probe above runs the full heals only when something is
    // actually missing — a steady-state read used to pay ~13 round
    // trips here before returning anything. The rows below come from
    // subscriptionSummary — the same function every other surface reads.
    await this.runSubscriptionHealsIfNeeded();
    // Round 8c — lazy user-names heal (boot runs it too): owner names
    // render in this tab, so no «تجريبي» may survive in a fullName.
    await this.cleanTrialUserNames();
    // R35 (D-2) — the due-sweep rides the owner-load cycle: reminders
    // + auto-suspension are evaluated on this read (throttled to one
    // full sweep per hour per process; best-effort, never blocks the
    // read itself).
    this.kickDueSubscriptionSweep();
    // R4-D464: an impossible YYYY-MM-DD (2026-02-30) must not roll
    // silently to Mar 2 in the range filter.
    for (const d of [opts.from, opts.to]) {
      if (d && /^\d{4}-\d{2}-\d{2}$/.test(d) && !isRealDateStr(d)) {
        throw new BadRequestException(
          'التاريخ غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD',
        );
      }
    }
    const from =
      opts.from && !isNaN(Date.parse(opts.from)) ? dayStart(opts.from) : null;
    const to = opts.to && !isNaN(Date.parse(opts.to)) ? dayEnd(opts.to) : null;
    const q = (opts.q || '').trim().slice(0, 200).toLowerCase(); // R4-D463 search ceiling
    const vendors = await this.vendors.find({ order: { createdAt: 'ASC' } });
    // Fix round 6, I8 — ONE batched summary load for the whole list
    // (was one subscriptionSummary call = ~5 queries PER vendor).
    const allRows = await this.subscriptionSummariesBatch(vendors, from, to);
    // R35 (B-D6/D-15): non-subscribers are not subscribers.
    const subscriberRowsAll = this.subscriberRows(allRows);
    let rows = subscriberRowsAll;
    // R35 (B-D5, D-08): from/to filter the ROWS by subscription start
    // (startsAt in [from,to]) — they used to scope only the payment
    // sums, so the date filter changed nothing in the list itself.
    const fromDate =
      opts.from && !isNaN(Date.parse(opts.from))
        ? String(opts.from).slice(0, 10)
        : null;
    const toDate =
      opts.to && !isNaN(Date.parse(opts.to))
        ? String(opts.to).slice(0, 10)
        : null;
    // Money-adv8 P1-4: ONE row predicate for rows, commission
    // debtors and extra commission rows — a filtered response's
    // byModel/totalCommissionOwed cover the same scope as its rows.
    const rowInScope = (r: SubscriptionSummary): boolean => {
      if (fromDate || toDate) {
        if (!r.startsAt) return false;
        const d = String(r.startsAt).slice(0, 10);
        if (fromDate && d < fromDate) return false;
        if (toDate && d > toDate) return false;
      }
      if (q) {
        const hay = [r.businessName, r.ownerName, r.ownerEmail, r.categoryName]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    };
    rows = rows.filter(rowInScope);
    const scopedAllRows = allRows.filter(rowInScope);
    // R35 (B-D10, D-08): the list counts DISTINCT owners; the
    // activity (vendor-row) count rides alongside, and each owner
    // gets a combined dues subtotal (owners[]).
    const ownerIds = [...new Set(rows.map((r) => r.ownerId).filter(Boolean))];
    const activitiesByOwner = new Map<string, number>();
    for (const r of rows)
      activitiesByOwner.set(
        r.ownerId,
        (activitiesByOwner.get(r.ownerId) ?? 0) + 1,
      );
    for (const r of rows)
      r.ownerActivityCount = activitiesByOwner.get(r.ownerId) ?? 1;
    const owners = ownerIds.map((ownerId) => {
      const mine = rows.filter((r) => r.ownerId === ownerId);
      return {
        ownerId,
        ownerName: mine[0]?.ownerName ?? null,
        ownerEmail: mine[0]?.ownerEmail ?? null,
        activities: mine.length,
        totalMonthly: round2(
          mine.reduce((a, r) => a + Number(r.amountMonthly ?? 0), 0),
        ),
        totalPaidLifetime: round2(
          mine.reduce((a, r) => a + Number(r.totalPaidLifetime ?? 0), 0),
        ),
        owedAmount: round2(
          mine.reduce((a, r) => a + Number(r.owedAmount ?? 0), 0),
        ),
      };
    });
    const totals = {
      // R35 (B-D10): `count` is DISTINCT owners now (was vendor rows).
      count: ownerIds.length,
      activityCount: rows.length,
      ownerCount: ownerIds.length,
      // R35 (B-D8): totalMonthly sums the DISPLAYED rows — the old
      // active/grace-only filter made the footer disagree with the
      // sum of the rows shown above it.
      // Money-adv7 P2-3: piastre-exact totals.
      totalMonthly: round2(
        rows.reduce((a, r) => a + Number(r.amountMonthly ?? 0), 0),
      ),
      totalPaidInRange: round2(
        rows.reduce((a, r) => a + r.totalPaidInRange, 0),
      ),
      totalCommissionInRange: round2(
        rows.reduce((a, r) => a + r.totalCommissionInRange, 0),
      ),
      totalPaidLifetime: round2(
        rows.reduce((a, r) => a + r.totalPaidLifetime, 0),
      ),
      totalPaidThisMonth: round2(
        rows.reduce((a, r) => a + Number(r.paidThisMonth ?? 0), 0),
      ),
      totalOwed: round2(rows.reduce((a, r) => a + r.owedAmount, 0)),
      // Money-adv8 P1-4: ONE byModel semantics on both surfaces
      // (list + dues): subscriber rows + commission-only debtors
      // counted in their bucket, every other eligible vendor's
      // commission added via the deduped extra loop — and
      // totalCommissionOwed IS the bucket sum, so the invariant
      // Σ byModel.totalCommissionOwed === totalCommissionOwed
      // holds in this response by construction (it did not: the
      // total read rows only while buckets included debtors).
      ...(() => {
        const byModel = this.byModelBreakdown(rows, [
          ...this.commissionDebtors(scopedAllRows, rows),
          ...scopedAllRows.filter(
            (r) =>
              r.vendorStatus !== 'pending' && r.vendorStatus !== 'rejected',
          ),
        ]);
        return {
          byModel,
          totalCommissionOwed: round2(
            Object.values(byModel).reduce(
              (a, b) => a + b.totalCommissionOwed,
              0,
            ),
          ),
          totalCommissionPaid: round2(
            Object.values(byModel).reduce(
              (a, b) => a + b.totalCommissionPaid,
              0,
            ),
          ),
        };
      })(),
    };
    // Coverage1 P2-15: default page 500 (was the full list when no
    // limit was sent); totals/owners still cover the full filtered
    // set so the footer never disagrees with the data.
    const rawLimit = Number(opts.limit);
    const pageLimit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(500, Math.floor(rawLimit))
        : 500;
    const rawOffset = Number(opts.offset);
    const pageOffset =
      Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    const pageRows = rows.slice(pageOffset, pageOffset + pageLimit);
    return {
      subscribers: pageRows,
      totals,
      owners: owners.slice(0, 500),
      from: opts.from ?? null,
      to: opts.to ?? null,
      q: opts.q ?? null,
      page: {
        limit: pageLimit,
        offset: pageOffset,
        totalRows: rows.length,
        truncated: pageOffset + pageRows.length < rows.length,
      },
    };
  }
  /** Revenue-followup-1 W2 (D3) — owner-only ledger of the
   *  `subscription_payments` table (subscription + commission rows,
   *  newest first, with the vendor/owner names the ledger row needs).
   *  The finance tab's «سجل العمليات المالية» renders local-only
   *  S.payments, so a confirmed commission receipt / manual cash
   *  settlement wrote its ledger row server-side (recordPayment,
   *  kind='commission') and the owner still saw «0 عملية». This is
   *  the read side that surfaces those rows; the write side already
   *  exists (confirmSubscriptionReceipt commission branch +
   *  markCommissionCashPaid both call recordPayment). */
  async listLedgerPayments(opts: { limit?: string; offset?: string } = {}) {
    return (await this.listLedgerPaymentsPage(opts)).items;
  }

  /** Paged ledger with explicit page metadata (integration fix,
   *  final consolidation). The global-scale 1000-row cap must
   *  never truncate SILENTLY: callers always learn totalRows /
   *  truncated / hasMore / nextOffset (controller mirrors them in
   *  X-Total-Count / X-Ledger-* headers and ?meta=1 body), so a
   *  >1000-row ledger is visibly paged, not quietly incomplete.
   *  The array-shaped listLedgerPayments above stays for existing
   *  consumers; the owner UI reads /finance/ledger (which already
   *  carries {items,total,truncated}), not this endpoint. */
  async listLedgerPaymentsPage(opts: { limit?: string; offset?: string } = {}) {
    // Global-scale cap: newest 1000 by default, ?limit= up to
    // 1000/page with ?offset= — was the whole ledger + whole
    // users table on every owner-panel load.
    const rawLimit = Number(opts.limit);
    const take =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(1000, Math.floor(rawLimit))
        : 1000;
    const rawOffset = Number(opts.offset);
    const skip =
      Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    const [rows, totalRows] = await this.payments.findAndCount({
      order: { paidAt: 'DESC' },
      take,
      skip,
    });
    const page = {
      limit: take,
      offset: skip,
      totalRows,
      truncated: skip + rows.length < totalRows,
      hasMore: skip + rows.length < totalRows,
      nextOffset: skip + rows.length < totalRows ? skip + rows.length : null,
    };
    if (!rows.length) return { items: [] as LedgerPaymentItem[], page };
    const vendorIds = [...new Set(rows.map((r) => r.vendorId))];
    const vendors = await this.vendors.find({
      where: vendorIds.map((id) => ({ id })),
      select: { id: true, nameAr: true, ownerId: true },
    });
    const venById = new Map(vendors.map((x) => [x.id, x]));
    const ownerIds = [
      ...new Set(vendors.map((v) => v.ownerId).filter(Boolean)),
    ];
    const users = ownerIds.length
      ? await this.users.find({
          where: ownerIds.map((id) => ({ id })),
          select: { id: true, fullName: true },
        })
      : [];
    const userById = new Map(users.map((u) => [u.id, u]));
    const items = rows.map((r) => ({
      id: r.id,
      vendorId: r.vendorId,
      vendorName: venById.get(r.vendorId)?.nameAr ?? null,
      ownerName:
        userById.get(venById.get(r.vendorId)?.ownerId ?? '')?.fullName ?? null,
      kind: r.kind,
      amount: Number(r.amount),
      method: r.method ?? null,
      paidAt: r.paidAt,
      periodStart: r.periodStart ?? null,
      periodEnd: r.periodEnd ?? null,
      source: r.source,
    }));
    return { items, page };
  }
  /** Dashboard dues alert (fix round 4, G1/F10): the SAME summary
   *  rows as listSubscribers, aggregated. totalOwed is the sum of
   *  owedAmount over all vendors; overdue lists every vendor with
   *  owedAmount > 0 (or suspended with debt). allSettled is true only
   *  when nobody owes anything AND nobody is without terms — the old
   *  alert flipped to «جميع أصحاب الأنشطة مسددون» while subscribers
   *  still showed unpaid, because it read a different source (local
   *  tier data / a totals field that ignored term-less vendors). */
  async duesSummary(scopeVendorId?: string | string[] | null) {
    // Round 32 (U1): probe-first heals — see runSubscriptionHealsIfNeeded.
    // The old code ran the full heal chain (~13 sequential round trips)
    // on EVERY dues read, which cost ~15 s live per read and ~15-30 s
    // under the post-mutation burst.
    await this.runSubscriptionHealsIfNeeded();
    // R35 (D-2) — the due-sweep rides the owner-load cycle (see
    // runDueSubscriptionSweep): reminders + auto-suspension, throttled
    // to one full sweep per hour per process, best-effort.
    this.kickDueSubscriptionSweep();
    // adv7 P2-7: scope may be a team member's activity SET.
    const scopeIds = Array.isArray(scopeVendorId)
      ? scopeVendorId
      : scopeVendorId
        ? [scopeVendorId]
        : null;
    const vendors = scopeIds
      ? scopeIds.length
        ? await this.vendors.find({
            where: scopeIds.map((id) => ({ id })),
            order: { createdAt: 'ASC' },
          })
        : []
      : await this.vendors.find({ order: { createdAt: 'ASC' } });
    // Fix round 6, I8 — batched (was ~5 queries per vendor).
    const allRows = await this.subscriptionSummariesBatch(vendors, null, null);
    // R35 (B-D6/D-15): the dues money math covers subscribers only —
    // the same set the subscribers tab lists — so the two surfaces
    // can never disagree. The no-subscription count is still read
    // from the unfiltered set (it is a coverage signal, not money).
    // R65 — commission-only vendors are excluded from it too: they
    // have no subscription BY DESIGN, so counting them would report
    // a coverage gap that does not exist.
    const noSubscriptionCount = allRows.filter(
      (r) => r.status === 'none' && r.revenueModel !== 'commission',
    ).length;
    const rows = this.subscriberRows(allRows);
    // Fix round 5, H1 — totalPaidThisMonth is the LEDGER sum of
    // subscription payments actually received this month (per-row
    // paidThisMonth), NOT the old estimate (amountMonthly for every
    // vendor with a payment this month). On live data right now that
    // is 0: the 13,250 is OWED, not revenue, and the dashboard
    // revenue card must render `subscriptionRevenueThisMonth` (0)
    // with the label "paid this month" — it must never render the
    // owed total as revenue "from vendors in paid standing".
    const totalPaidThisMonth = round2(
      rows.reduce((a, r) => a + Number(r.paidThisMonth ?? 0), 0),
    );
    // Depths people P1-2: commission-only debtors join overdue —
    // allSettled below can no longer read «الكل مسوّى» while a
    // commission debt stands beside it.
    const commDebtors = this.commissionDebtors(allRows, rows);
    const overdue = [...rows, ...commDebtors]
      .filter(
        (r) =>
          Number(r.owedAmount) > 0 ||
          r.status === 'suspended' ||
          Number(r.commissionOwed ?? 0) > 0,
      )
      .map((r) => ({
        vendorId: r.vendorId,
        businessName: r.businessName,
        ownerName: r.ownerName,
        amount: r.amountMonthly,
        status: r.status,
        pattern: r.pattern,
        owedMonths: r.owedMonths,
        owedAmount: r.owedAmount,
        totalPaidLifetime: r.totalPaidLifetime,
        startsAt: r.startsAt,
        // R65 — the per-vendor revenue model, on every overdue row.
        revenueModel: r.revenueModel ?? 'subscription',
        // R45 grace end date + batch-gaps pending-grace vs due vs
        // suspended context (duesContext carries graceUntil) —
        // amount alone never says whether it is enforceable yet.
        ...duesContext(
          {
            status: r.status,
            owedAmount: r.owedAmount,
            endsAt: r.endsAt ?? null,
            graceUntil: r.graceUntil ?? null,
          },
          dayStr(new Date()) ?? '',
        ),
        // R35 (settings C-D1) — commission still owed, beside the
        // subscription debt (a separate line, never mixed into it).
        commissionOwed: r.commissionOwed ?? 0,
      }));
    const duesOut = {
      totalOwed: round2(rows.reduce((a, r) => a + Number(r.owedAmount), 0)),
      // R35 (settings C-D1) — platform-wide accrued commission still
      // owed (Σ per-vendor commissionOwed). P2 vertical slice
      // (2026-12-17): summed over ALL approved activities, not just
      // subscriber rows — a commission-only vendor's owed commission
      // was invisible here (subscriberRows excludes him by design for
      // subscription money, but his commission debt is real platform
      // money and the dashboard alert reads this total).
      // Money-adv8 P1-4: filled from byModel below (one semantics).
      totalCommissionOwed: 0,
      overdueCount: overdue.length,
      // Batch gaps: phase split of the same overdue rows.
      pendingGraceCount: overdue.filter((r) => r.phase === 'pending_grace')
        .length,
      pendingGraceOwed: round2(
        overdue
          .filter((r) => r.phase === 'pending_grace')
          .reduce((a, r) => a + Number(r.owedAmount ?? 0), 0),
      ),
      dueNowCount: overdue.filter(
        (r) => r.phase === 'due' || r.phase === 'suspended',
      ).length,
      dueNowOwed: round2(
        overdue
          .filter((r) => r.phase === 'due' || r.phase === 'suspended')
          .reduce((a, r) => a + Number(r.owedAmount ?? 0), 0),
      ),
      overdue,
      noSubscriptionCount,
      // R35 (B-D8): totalMonthly sums the included rows — the same
      // rows the subscribers footer sums — not an active/grace subset.
      totalMonthly: round2(
        rows.reduce((a, r) => a + Number(r.amountMonthly ?? 0), 0),
      ),
      totalPaidLifetime: round2(
        rows.reduce((a, r) => a + Number(r.totalPaidLifetime ?? 0), 0),
      ),
      totalPaidThisMonth,
      subscriptionRevenueThisMonth: totalPaidThisMonth,
      // Fix round 5 — `totalPaidInPeriod`: the dashboard revenue card's
      // one source for "actually paid this month". Trivial from the
      // ledger (it IS totalPaidThisMonth): the "period" of this
      // endpoint is the current calendar month — the endpoint takes no
      // from/to range. Same value under the name the frontend reads,
      // so the card never has to fall back to subscribers totals.
      totalPaidInPeriod: totalPaidThisMonth,
      count: rows.length,
      ownerCount: new Set(rows.map((r) => r.ownerId).filter(Boolean)).size,
      // Depths P1-2 (stricter, kept over money7's overdue-only):
      // settled means NO subscription debt AND NO commission debt.
      allSettled:
        overdue.length === 0 &&
        round2(
          allRows
            .filter(
              (r) =>
                r.vendorStatus !== 'pending' && r.vendorStatus !== 'rejected',
            )
            .reduce((a, r) => a + Number(r.commissionOwed ?? 0), 0),
        ) <= 0,
      // Money-adv8 P1-4: same call shape as listSubscribers;
      // totalCommissionOwed is then overwritten with the bucket
      // sum so Σ buckets === total in this response too.
      byModel: this.byModelBreakdown(rows, [
        ...commDebtors,
        ...allRows.filter(
          (r) => r.vendorStatus !== 'pending' && r.vendorStatus !== 'rejected',
        ),
      ]),
    };
    duesOut.totalCommissionOwed = round2(
      Object.values(duesOut.byModel).reduce(
        (a, b) => a + b.totalCommissionOwed,
        0,
      ),
    );
    return duesOut;
  }
  /** Batched summaries for vendor objects (business management):
   *  vendorId -> the same ledger-derived fields listSubscribers
   *  returns. The catalog module attaches these to GET /vendors rows
   *  so business management agrees with the subscribers tab. */
  async subscriptionSummariesFor(vendorIds: string[], preloaded?: Vendor[]) {
    const out: Record<string, SubscriptionSummary> = {};
    if (!vendorIds.length) return out;
    // AUDIT-PERF: اللي محمّل الصفوف أصلًا (قائمة الأنشطة) بيمرّرها —
    // إعادة تحميل نفس الصفوف round-trip وegress على الفاضي.
    const vendors =
      preloaded &&
      preloaded.length === vendorIds.length &&
      preloaded.every((v, i) => v.id === vendorIds[i])
        ? preloaded
        : await this.vendors.find({ where: vendorIds.map((id) => ({ id })) });
    // Fix round 6, I8 — batched (was one subscriptionSummary call =
    // ~5 queries PER vendor in the list).
    const rows = await this.subscriptionSummariesBatch(vendors, null, null);
    vendors.forEach((v, i) => {
      out[v.id] = rows[i];
    });
    return out;
  }
  /** BLOCKER-PERF: subscriptionSummariesFor + the loaded context
   *  (see subscriptionSummariesBatchWithContext). */
  async subscriptionSummariesWithContextFor(
    vendorIds: string[],
    preloaded?: Vendor[],
    opts?: { commission?: boolean },
  ) {
    const out: Record<string, SubscriptionSummary> = {};
    if (!vendorIds.length)
      return { summaries: out, ctx: null as SubscriptionContext | null };
    const vendors =
      preloaded &&
      preloaded.length === vendorIds.length &&
      preloaded.every((v, i) => v.id === vendorIds[i])
        ? preloaded
        : await this.vendors.find({ where: vendorIds.map((id) => ({ id })) });
    const { rows, ctx } = await this.subscriptionSummariesBatchWithContext(
      vendors,
      null,
      null,
      opts,
    );
    vendors.forEach((v, i) => {
      out[v.id] = rows[i];
    });
    return { summaries: out, ctx };
  }
  /** R35 (Ordering D5 / settings C-D2 / sections 21) — the persisted
   *  global commission rate: AppConfig key `global_commission_rate`
   *  ({ percent }), seeded at 10, editable by the owner via
   *  POST /admin/config. This is the server-side DEFAULT applied to a
   *  buy-online vendor when the owner approves him without typing a
   *  % (CatalogService.applyCommissionDefault) — it is NOT resolved at
   *  accrual time: the vendor's STORED commissionPercent is the truth
   *  everywhere (reports, owed, frontend), so changing the global
   *  rate affects future approvals only, never a vendor whose % the
   *  owner already set (including an explicit 0). */
  async globalCommissionRate(): Promise<number> {
    const row = await this.appConfig.findOne({
      where: { key: GLOBAL_COMMISSION_RATE_KEY },
    });
    return parseGlobalCommissionRate(row?.value);
  }
  /** R35 (settings C-D1) — the accrued-commission-owed figure for ONE
   *  vendor, in the ONE place F-Subs' subscribers/dues views call:
   *  accrued (Σ non-cancelled orders × the vendor's stored %) minus
   *  commission actually paid (ledger kind='commission'). Computed
   *  from the SAME buildSubscriptionSummary row the list endpoints
   *  return, so the single-vendor figure and the lists can never
   *  disagree. */
  async commissionOwedFor(vendorId: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const ctx = await this.loadSubscriptionContext([v]);
    const row = this.buildSubscriptionSummary(v, ctx, null, null);
    return {
      vendorId: v.id,
      businessName: v.nameAr,
      revenueModel: v.revenueModel ?? 'subscription',
      // R65 — the EFFECTIVE % from the summary row (0 for a
      // subscription-only vendor), not the raw stored %.
      commissionPercent: row.commissionPercent,
      commissionAccrued: row.commissionAccrued,
      commissionPaid: row.commissionPaid,
      commissionOwed: row.commissionOwed,
    };
  }
  /** R65 — the commission-owed READ (GET /subscriptions/vendor/:id/
   *  commission): the owner + that vendor only (assertSubscription-
   *  Reader — the same gate as the vendor's own subscription view).
   *  Returns the model-gated figures plus the per-order breakdown, so
   *  the owner can see WHICH orders the commission came from:
   *  { vendorId, revenueModel, commissionPercent, accrued, paid,
   *    owed, orders: [{ orderId, orderNumber, total, commission }] }.
   *  - accrued = Σ المحصّل من الطلبات غير الملغاة × the vendor's
   *    STORED % (the SAME aggregate loadSubscriptionContext
   *    computes, so this figure and the subscribers/dues lists can
   *    never disagree) — audit-decisions-6: المحصّل بس، مش إجمالي
   *    الطلبات؛ 0 for a subscription-only vendor (the model gate).
   *  - paid = ledger kind='commission' sum; owed = max(0, accrued −
   *    paid). Orders carry every non-cancelled order (a vendor in an
   *    order section only ever has buy-online orders); each order's
   *    commission is its COLLECTED amount × the effective % rounded
   *    to 2dp for display — the per-order rows are display-rounded,
   *    so their sum can differ from the aggregate `accrued` by a few
   *    piasters; `accrued` is the figure the owner acts on.
   *  - commissionPercent is the EFFECTIVE % used here: 0 for a
   *    subscription-only vendor, the stored % otherwise. */
  async commissionDetailFor(vendorId: string, caller?: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    await this.assertSubscriptionReader(vendorId, caller);
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const model = v.revenueModel ?? 'subscription';
    const ctx = await this.loadSubscriptionContext([v]);
    const row = this.buildSubscriptionSummary(v, ctx, null, null);
    const orders = await this.vendors.manager.getRepository(Order).find({
      where: { vendorId },
      order: { createdAt: 'ASC' },
    });
    // بند 8 (2026-12-21): التفصيلة كانت طلبات فقط بينما accrued
    // يشمل تأجير السيارات، فلا تجمع لإجماليها؛ والنسبة المعروضة
    // كانت المخزنة فقط (بلا افتراضي عام/لقطة/سجل/تجربة). الآن:
    // طلبات + حجوزات تأجير بنفس قاعدة التجميع حرفيًا
    // (transactionCommissionTerms + orderMoney/bookingMoney)،
    // والنسبة الفعالة من صف الملخص نفسه، وdetailTotal يجمع
    // التفصيلة كلها فيطابق accrued.
    const detailCat = v.categoryId
      ? await this.vendors.manager
          .getRepository(Category)
          .findOne({ where: { id: v.categoryId } })
          .catch(() => null)
      : null;
    const orderEligible = isOrderCategorySlug(detailCat?.slug ?? null);
    const refundReqs = await this.refunds.find({ where: { vendorId } });
    const APPROVED = [
      'approved',
      'cash_pending_admin',
      'settled_cash',
      'settled_wallet',
      'settled_customer',
      'disputed',
    ];
    const refundByKey = new Map<
      string,
      { amount: number; originalTotal: number | null }
    >();
    for (const r of refundReqs) {
      if (!APPROVED.includes(r.status)) continue;
      const key = r.kind === 'order' ? `o:${r.orderId}` : `b:${r.bookingId}`;
      const prev = refundByKey.get(key);
      refundByKey.set(key, {
        amount: round2((prev?.amount ?? 0) + Number(r.amount ?? 0)),
        originalTotal:
          prev?.originalTotal != null
            ? prev.originalTotal
            : r.originalTotal != null
              ? Number(r.originalTotal)
              : null,
      });
    }
    const effectivePct = effectiveCommissionPercentForModel(
      model,
      Number(v.commissionPercent ?? 0),
      v.commissionExplicit,
      ctx.globalCommissionPercent,
    );
    const history = ctx.termsHistoryByVendor?.get(v.id) ?? [];
    const termsFor = (
      eligible: boolean,
      snapRate: number | null | undefined,
      snapAccrues: boolean | null | undefined,
      at: Date | string | null | undefined,
    ) =>
      transactionCommissionTerms({
        eligible,
        snapshotRate: snapRate,
        snapshotAccrues: snapAccrues,
        history,
        fallbackModel: model,
        fallbackPercent: effectivePct,
        at,
      });
    const orderRows = orders
      .filter((o) => o.status !== 'cancelled')
      .map((o) => {
        const refundEntry = refundByKey.get(`o:${o.id}`);
        const t = termsFor(
          orderEligible,
          o.commissionRateSnapshot,
          o.commissionAccruesSnapshot,
          o.createdAt,
        );
        const m = orderMoney({
          status: o.status,
          paymentMethod: o.paymentMethod ?? null,
          paymentStatus: o.paymentStatus,
          total: Number(o.total ?? 0),
          subtotal: Number(o.subtotal ?? o.total ?? 0),
          cashOnDeliveryFee: Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0),
          approvedRefundAmount: refundEntry?.amount ?? 0,
          paidTotal: refundEntry?.originalTotal ?? undefined,
          paymentModeSnapshot: o.paymentModeSnapshot ?? null,
          amountDueNow: o.amountDueNow ?? null,
          balanceDue: o.balanceDue ?? null,
          balancePaidAt: o.balancePaidAt ?? null,
          commissionRate: t.rate,
          commissionAccrues: t.accrues,
        });
        return {
          orderId: o.id,
          orderNumber: o.orderNumber,
          total: Number(o.total ?? 0),
          commissionRate: t.rate,
          commission: m.commission,
        };
      });
    const bookings = await this.vendors.manager.getRepository(Booking).find({
      where: { vendorId },
      order: { createdAt: 'ASC' },
    });
    const resIds = [
      ...new Set(
        bookings
          .filter((b) => !b.resourceType && b.resourceId)
          .map((b) => b.resourceId as string),
      ),
    ];
    const resTypeById = new Map<string, string>();
    if (resIds.length) {
      const resRows = await this.vendors.manager
        .getRepository(BookableResource)
        .find({ where: resIds.map((id) => ({ id })) })
        .catch(() => [] as BookableResource[]);
      for (const r of resRows) resTypeById.set(r.id, r.type);
    }
    const bookingRows = bookings
      .filter((b) => b.status !== 'cancelled' && b.status !== 'no_show')
      .map((b) => {
        const eligible = bookingCommissionEligible(
          b.resourceType ??
            (b.resourceId ? resTypeById.get(b.resourceId) : null),
        );
        const t = termsFor(
          eligible,
          b.commissionRateSnapshot,
          b.commissionAccruesSnapshot,
          b.createdAt,
        );
        const m = bookingMoney({
          status: b.status,
          paymentStatus: b.paymentStatus,
          totalPrice: Number(b.totalPrice ?? 0),
          paidAmount: Number(b.paidAmount ?? 0),
          approvedRefundAmount: refundByKey.get(`b:${b.id}`)?.amount ?? 0,
          paymentMethod: b.paymentMethod ?? null,
          balanceMethod: b.balanceMethod ?? null,
          paidOnlineAmount: Number(b.paidOnlineAmount ?? 0),
          walletCreditApplied: Number(b.walletCreditApplied ?? 0),
          paidCashAmount: Number(b.paidCashAmount ?? 0),
          commissionRate: t.rate,
          commissionAccrues: t.accrues,
        });
        return {
          bookingId: b.id,
          bookingNumber: b.bookingNumber,
          total: Number(b.totalPrice ?? 0),
          commissionRate: t.rate,
          commission: m.commission,
        };
      })
      // غير التأجير عمولته صفر بنيويًا — التفصيلة لما كوّن الإجمالي.
      .filter((r) => r.commission !== 0);
    // Depths people P2-3: zero-commission order rows are noise
    // (bookings were already filtered) — detail = what formed the
    // total. detailTotal is computed over the FULL filtered set;
    // the returned arrays are capped at the latest 1000 with
    // explicit counts/truncated (P1-1 bound on response size).
    const orderDetail = orderRows.filter((r) => r.commission !== 0);
    const detailTotal = round2(
      [...orderDetail, ...bookingRows].reduce(
        (sum, r) => sum + r.commission,
        0,
      ),
    );
    return {
      vendorId: v.id,
      businessName: v.nameAr,
      revenueModel: model,
      // النسبة الفعالة من الملخص (افتراضي عام عند غياب ضبط صريح،
      // صفر لاشتراك-فقط) — لا المخزنة الخام.
      commissionPercent: row.commissionPercent,
      accrued: row.commissionAccrued,
      paid: row.commissionPaid,
      owed: row.commissionOwed,
      orders: orderDetail.slice(-1000),
      bookings: bookingRows.slice(-1000),
      ordersCount: orderDetail.length,
      bookingsCount: bookingRows.length,
      truncated: orderDetail.length > 1000 || bookingRows.length > 1000,
      detailTotal,
    };
  }
  /** Unified join requests (fix round 4, G7): vendor requests AND
   *  courier requests in ONE owner list. The old owner join-requests
   *  tab was built only from GET /vendors (sell requests) — a courier
   *  «deliver» request never appeared in it, and the local-only join
   *  form never created a server record at all. Vendor rows carry the
   *  subscription amount from subscriptionSummary (the ONE truth —
   *  null while terms are not set yet, i.e. before approval); courier
   *  rows carry company/affiliation/gpsAck/note. Ordered newest first. */
  async listJoinRequests() {
    // Round 32 (U1): probe-first heals (was ensureSubscriptionTerms
    // alone, 4 round trips per read). The probe also fires the
    // backfill/orphan heals when — and only when — they have work.
    await this.runSubscriptionHealsIfNeeded();
    // Capacity-debt (capacity-adv5 P1-2): narrow columns (vendor/
    // courier rows carry image data URLs) and ONLY the users these
    // rows reference — this used to load EVERY user (incl. password
    // hashes) on every call.
    const vendors = await this.vendors.find({
      order: { createdAt: 'DESC' },
      take: 500,
      select: {
        id: true,
        ownerId: true,
        nameAr: true,
        phone: true,
        categoryId: true,
        description: true,
        status: true,
        commissionPercent: true,
        revenueModel: true,
        createdAt: true,
      },
    });
    const couriers = await this.couriers.find({
      order: { createdAt: 'DESC' },
      take: 500,
      select: {
        id: true,
        userId: true,
        note: true,
        status: true,
        vehicleType: true,
        coverageAreas: true,
        company: true,
        gpsAcknowledged: true,
        createdAt: true,
      },
    });
    const summaries = await this.subscriptionSummariesFor(
      vendors.map((v) => v.id),
    );
    const neededUserIds = [
      ...new Set([
        ...vendors.map((v) => v.ownerId),
        ...couriers.map((c) => c.userId),
      ]),
    ].filter(Boolean);
    const users = neededUserIds.length
      ? await this.users.find({
          where: neededUserIds.map((id) => ({ id })),
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
            gender: true,
          },
        })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    const _jrCats = await this.vendors.manager
      .getRepository(Category)
      .find({ select: { id: true, slug: true } })
      .catch(() => [] as Category[]);
    const _jrSlugById = new Map(_jrCats.map((c) => [c.id, c.slug]));
    const out: JoinRequestRow[] = [];
    for (const v of vendors) {
      const s = summaries[v.id];
      const owner = byId.get(v.ownerId);
      out.push({
        kind: 'vendor',
        id: v.id,
        refId: v.id,
        // Fix round 14, B6 (note 39) — the explicit vendor id the
        // approval endpoint takes (POST /vendors/:id/approve). The old
        // shape carried only `id`/`refId`, so a frontend that resolved
        // the vendor from a stale local copy could approve a row the
        // server no longer knew («الفيندور غير موجود»).
        vendorId: v.id,
        // Fix round 5, H6 — the requester's user id, so the owner
        // approves with the TRUE owner (POST /vendors/:id/approve
        // {ownerId}) and the frontend never has to guess it from a
        // locally resolved name. The missing ownerId here is what let
        // the approval land on a row whose owner was someone else.
        ownerId: v.ownerId,
        userId: v.ownerId,
        name: v.nameAr,
        businessName: v.nameAr,
        ownerName: owner?.fullName ?? null,
        // Vendor title for the join-request card (V4) — the pending
        // vendor's category is known, so the title applies already.
        ownerTitle: vendorTitleFor(
          _jrSlugById.get(v.categoryId) ?? null,
          normalizeGender(owner?.gender),
        ),
        phone: v.phone ?? owner?.phone ?? null,
        email: owner?.email ?? null,
        categoryId: v.categoryId,
        categorySlug: _jrSlugById.get(v.categoryId) ?? null,
        categoryName: s?.categoryName ?? null,
        detail: v.description ?? null,
        status: v.status,
        subscriptionAmount: s?.amountMonthly ?? null,
        subscriptionStanding: s?.status ?? null,
        commissionPercent: Number(v.commissionPercent),
        // R65 — the per-vendor revenue model.
        revenueModel: v.revenueModel ?? 'subscription',
        createdAt: v.createdAt,
      });
    }
    for (const c of couriers) {
      const u = byId.get(c.userId);
      const labelName = this.companyLabelName(c.company);
      out.push({
        kind: 'courier',
        id: c.id,
        refId: c.id,
        // Fix round 14, B6 (note 39) — same explicit id as the vendor
        // rows above, for the courier-approval path.
        courierId: c.id,
        name: u?.fullName ?? '',
        ownerName: u?.fullName ?? null,
        phone: u?.phone ?? null,
        email: u?.email ?? null,
        detail: c.note ?? null,
        status: c.status,
        vehicleType: c.vehicleType ?? null,
        coverageAreas: c.coverageAreas ?? [],
        company: c.company ?? null,
        affiliationLabel: labelName ? `شركة ${labelName}` : 'حر',
        gpsAcknowledged: !!c.gpsAcknowledged,
        createdAt: c.createdAt,
      });
    }
    out.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
    const [pendingVendorCount, pendingCourierCount, vendorTotal, courierTotal] =
      await Promise.all([
        this.vendors.count({ where: { status: 'pending' } }),
        this.couriers.count({ where: { status: 'pending_approval' } }),
        this.vendors.count(),
        this.couriers.count(),
      ]);
    return {
      requests: out,
      pendingVendorCount,
      pendingCourierCount,
      truncated: vendorTotal > vendors.length || courierTotal > couriers.length,
    };
  }
  /** True when the paid months contain a gap in the middle (a missed
   *  month followed later by another paid month). */
  private monthsHaveGap(paidMonths: string[]) {
    if (paidMonths.length < 2) return false;
    const idx = (mm: string) => {
      const [y, m] = mm.split('-').map(Number);
      return y * 12 + m;
    };
    for (let i = 1; i < paidMonths.length; i++) {
      if (idx(paidMonths[i]) - idx(paidMonths[i - 1]) > 1) return true;
    }
    return false;
  }

  /** R35 (S-D10) — the due list returns enriched rows, not raw
   *  Subscription rows: vendor/business + owner names, plan name and
   *  monthly amount, so the panel never has to resolve them (and
   *  never shows a bare id). Raw fields are kept (spread) for
   *  back-compat with the existing due-list render. */
  async listDue(days = 7) {
    // R35 (D-2) — the due list is one of the owner-load reads the
    // sweep rides on (throttled; best-effort, never blocks the read).
    this.kickDueSubscriptionSweep();
    const until = addCalendarDays(dayStr(new Date())!, days); // R4-D426: أيام تقويمية عبر DST
    // Depths people P2-2: «due within N days» needs a lower bound —
    // subscriptions expired years ago are overdue debt (duesSummary),
    // not «due soon». Window: [today-30d grace tail, today+days],
    // capped at 500 rows, one row per vendor (latest endsAt).
    const fromDay = addCalendarDays(dayStr(new Date())!, -30);
    const rawRows = await this.subs
      .createQueryBuilder('s')
      .where('s.endsAt <= :until', { until })
      .andWhere('s.endsAt >= :fromDay', { fromDay })
      .andWhere('s.status IN (:...st)', { st: ['active', 'grace'] })
      .orderBy('s.endsAt', 'ASC')
      .take(500)
      .getMany();
    const byVendor = new Map<string, (typeof rawRows)[number]>();
    for (const r of rawRows) {
      const prev = byVendor.get(r.vendorId);
      if (!prev || String(r.endsAt) > String(prev.endsAt))
        byVendor.set(r.vendorId, r);
    }
    const rows = [...byVendor.values()].sort((a, b) =>
      String(a.endsAt).localeCompare(String(b.endsAt)),
    );
    if (!rows.length) return rows;
    const vendorIds = [...new Set(rows.map((s) => s.vendorId))];
    const planIds = [...new Set(rows.map((s) => s.planId))];
    const [vendors, plans] = await Promise.all([
      this.vendors.find({ where: vendorIds.map((id) => ({ id })) }),
      this.plans.find({ where: planIds.map((id) => ({ id })) }),
    ]);
    const vendorById = new Map(vendors.map((v) => [v.id, v]));
    const planById = new Map(plans.map((p) => [p.id, p]));
    const ownerIds = [
      ...new Set(vendors.map((v) => v.ownerId).filter(Boolean)),
    ];
    const owners = ownerIds.length
      ? await this.users.find({ where: ownerIds.map((id) => ({ id })) })
      : [];
    const ownerById = new Map(owners.map((u) => [u.id, u]));
    // Depths people P2-2: amount from the vendor's current terms
    // snapshot (ledger source), not the plan's current price.
    const termsRows = await this.vendorTermsHistory
      .find({ where: vendorIds.map((vendorId) => ({ vendorId })) })
      .catch(() => [] as VendorTermsHistory[]);
    const termsAmountByVendor = new Map<string, number>();
    for (const t of termsRows) {
      if (t.kind !== 'terms' || t.validTo) continue;
      termsAmountByVendor.set(t.vendorId, Number(t.amountMonthly));
    }
    const _dueCats = await this.vendors.manager
      .getRepository(Category)
      .find()
      .catch(() => [] as Category[]);
    const _dueSlugById = new Map(_dueCats.map((c) => [c.id, c.slug]));
    return rows.map((s) => {
      const v = vendorById.get(s.vendorId);
      const plan = planById.get(s.planId);
      const owner = v ? ownerById.get(v.ownerId) : null;
      return {
        ...s,
        businessName: v?.nameAr ?? null,
        vendorName: v?.nameAr ?? null,
        ownerName: owner?.fullName ?? null,
        ownerTitle: vendorTitleFor(
          _dueSlugById.get(v?.categoryId ?? '') ?? null,
          normalizeGender(owner?.gender),
        ),
        ownerEmail: owner?.email ?? null,
        planName: plan?.nameAr ?? null,
        // Depths people P2-2: the subscription row's own snapshot
        // amount (what the ledger summary charges), not the plan's
        // current price — a plan price edit must not rewrite dues.
        amountMonthly:
          termsAmountByVendor.get(s.vendorId) ??
          (plan ? Number(plan.priceMonthly) : null),
      };
    });
  }
  /** Create (or re-point) a vendor's subscription. F2 — ONE current
   *  subscription row per vendor: if the vendor already has one, its
   *  plan is updated IN PLACE instead of inserting a second row.
   *  Creating a fresh row on every terms change was the disagreement
   *  engine behind the live «350 مدفوع vs 500 لم يدفع بعد»: two rows
   *  with two plan prices, and every view picked "latest by createdAt"
   *  — a tie away from picking a different row. startsAt (the FIRST
   *  subscription date) is preserved on the existing row. */
  async createSubscription(
    vendorId: string,
    planId: string,
    admin: AuthedUser,
  ) {
    // Subs-wallet adv5 P2-9/P2-10: serialise against plan
    // update/delete (plan lock) and every other sub-pay door for
    // this vendor (sub-pay lock) — two concurrent creates used
    // to mint two rows, and a create racing deletePlan orphaned
    // the new row on a deleted plan.
    return runReceiptSerialized([`plan:${planId}`, `sub-pay:${vendorId}`], () =>
      this.withVendorMoneyLock(`plan:${planId}`, () =>
        this.withVendorMoneyLock(`sub-pay:${vendorId}`, () =>
          this.createSubscriptionLocked(vendorId, planId, admin),
        ),
      ),
    );
  }
  private async createSubscriptionLocked(
    vendorId: string,
    planId: string,
    admin: AuthedUser,
  ) {
    // R35 (D-65) — creating a subscription row is a money setter:
    // Ahmed-alone (route guard alone is not the check).
    await this.assertOwner(admin, 'subscriptions.manage');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: vendorId is varchar on the subscription row (an unknown UUID
    // still creates the row, 201) — only the plan lookup below and the
    // v0 lookup on the new-row path cast to uuid; both are guarded.
    if (!UUID_RE.test(planId)) throw new NotFoundException('الباقة غير موجودة');
    const plan = await this.plans.findOne({ where: { id: planId } });
    if (!plan) throw new NotFoundException('الباقة غير موجودة');
    // Finish-line DATA (orphan subscriptions) — the vendor must exist
    // BEFORE any row is created or revived: the old code created the
    // row for ANY uuid (see the R55 comment above), and a subscription
    // whose vendorId points at no vendor survived every wipe (the
    // wipe deletes subscriptions of vendors it deletes — an already
    // orphaned row matches no vendor). 404 here, never a 201.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    await assertNotSelfDealing(this.ds, admin, vendor.ownerId);
    // Subs-wallet adv5 P2-10: a disabled plan, a plan for another
    // category, or a commission-only vendor must not acquire a
    // subscription row through the API (listPlans hides disabled
    // plans, so the panel could never explain the row). A pending
    // vendor may be prepared (activation gate zeroes his dues);
    // a rejected one may not.
    if (plan.isActive === false)
      throw new BadRequestException(
        'الباقة دي معطّلة — فعّلها الأول أو اختر باقة تانية',
      );
    if (
      plan.categoryId &&
      vendor.categoryId &&
      plan.categoryId !== vendor.categoryId
    )
      throw new BadRequestException(
        'الباقة دي لقسم تاني غير قسم النشاط — اختر باقة قسمه',
      );
    if (vendor.revenueModel === 'commission')
      throw new BadRequestException(
        'النشاط ده عمولة بس — غيّر نموذج الإيراد الأول لو عايز اشتراك',
      );
    if (vendor.status === 'rejected')
      throw new BadRequestException('النشاط ده مرفوض — ماينفعش يتعمله اشتراك');
    const existing = await this.subs.findOne({
      where: { vendorId },
      order: { createdAt: 'DESC' },
    });
    const now = new Date();
    // R35 (D-06/D-16): endsAt is the last day of the CURRENT calendar
    // month — never an anniversary date.
    const endsAt = endOfCalendarMonth(now);
    if (existing) {
      // إعادة توجيه لخطة بسعر مختلف = تغيير رسوم: السعر القديم
      // يتجمّد على الشهور اللي فاتت في سجل الشروط، والجديد
      // يسري من دلوقتي بس (إصلاح فلوس 2026-12-11).
      const oldPlan = await this.plans
        .findOne({ where: { id: existing.planId } })
        .catch(() => null);
      // P1-6/P2-3: الملغي لا يُحيا صامتًا بتعديل خطة — ده
      // «اشتراك جديد» صريح من المالك: بداية جديدة من النهاردة،
      // والنشاط الموقوف بسبب الإلغاء يرجع، بتدقيق وإشعار تحت.
      // الموقوف لعدم الدفع يفضل موقوفًا (تغيير الخطة مش دفع).
      const wasCancelled = existing.status === 'cancelled';
      const previousStartsAt = existing.startsAt;
      let savedExisting: Subscription;
      if (wasCancelled) {
        // Subs-wallet adv5 P1-4: a NEW row, the cancelled row
        // stays cancelled history. Reusing the row and resetting
        // startsAt erased every pre-cancel month from owedByMonth
        // (silent arrears waiver, no decision, no audit amount).
        // subscriptionMonthAccrues already prices the gap between
        // cancellation and restart at zero and keeps the old
        // arrears — the vendor restarts, the debt stays visible.
        savedExisting = await this.subs.save(
          this.subs.create({
            vendorId,
            planId,
            startsAt: dayStr(now)!,
            endsAt,
            status: 'active',
          }),
        );
      } else {
        // Subs-wallet adv5 P1-6: reassigning a plan (even the
        // same one) is a price/terms change ONLY. It must not
        // clear an owner-granted grace, flip grace/past_due/
        // suspended standing, or extend endsAt for free.
        existing.planId = planId;
        savedExisting = await this.subs.save(existing);
      }
      // P1-6: الشروط المعلّقة لا تتجاوزها الخطة الجديدة —
      // fee_change معلّقة تُلغى (المباشر هو قصد المالك الأخير)،
      // وأولية/تجربة تُزامَن بالمبلغ الجديد مع تصفير الموافقة
      // والدفع المؤكد حتى لا يدفع التاجر مبلغًا لم يوافق عليه.
      const pending = normalizePendingTerms(vendor.pendingTerms);
      if (pending?.kind === 'fee_change') {
        await this.vendors.update(
          { id: vendorId },
          {
            pendingTerms: null,
            termsAgreedAt: null,
            ...(vendor.activationState === 'paused_terms'
              ? { activationState: 'active' }
              : {}),
          },
        );
      } else if (pending) {
        await this.vendors.update({ id: vendorId }, {
          pendingTerms: {
            ...pending,
            amountMonthly: Number(plan.priceMonthly),
            agreedAt: null,
            paidConfirmedAt: null,
          },
          termsAgreedAt: null,
        } as never);
      }
      if (wasCancelled) {
        if (vendor.status === 'suspended' && !vendor.manuallySuspended) {
          await this.vendors.update({ id: vendorId }, {
            status: 'approved',
            activationState: 'active',
            pendingTerms: null,
          } as never);
        }
        await this.audit.save(
          this.audit.create({
            actorId: admin.id,
            action: 'subscription.recreated_after_cancel',
            resourceType: 'subscription',
            resourceId: savedExisting.id,
            resourceName: vendor.nameAr,
            details: {
              vendorId,
              planId,
              startsAt: savedExisting.startsAt,
              previousSubscriptionId: existing.id,
              previousStartsAt,
              arrearsPreserved: true,
            },
          }),
        );
        await this.notify(
          vendor.ownerId,
          'subscription',
          'اشتراك جديد لنشاطك',
          `عمل مالك المنصة اشتراكًا جديدًا لنشاط «${vendor.nameAr}» بعد إلغاء الاشتراك القديم — النشاط رجع يشتغل، وأي متأخرات قديمة لسه مسجلة في حسابك.`,
          { vendorId, senderName: 'مالك المنصة' },
        );
      }
      await this.recordVendorTermsChange(vendorId, {
        before: {
          revenueModel: vendor.revenueModel ?? 'subscription',
          amountMonthly: oldPlan
            ? Number(oldPlan.priceMonthly)
            : Number(plan.priceMonthly),
          commissionPercent: Number(vendor.commissionPercent ?? 0),
        },
        after: {
          revenueModel: vendor.revenueModel ?? 'subscription',
          amountMonthly: Number(plan.priceMonthly),
          commissionPercent: Number(vendor.commissionPercent ?? 0),
        },
        baselineFrom: previousStartsAt,
      });
      return savedExisting;
    }
    const saved = await this.subs.save(
      this.subs.create({
        vendorId,
        planId,
        startsAt: dayStr(now)!,
        endsAt,
        status: 'active',
      }),
    );
    // R35 (S11-D-06) — a brand-new subscription is owner-notified (the
    // update-in-place path above is a terms change on an existing row,
    // already visible to the owner who made it). The vendor was already
    // loaded + verified above (finish-line DATA orphan guard), so no
    // second lookup is needed here.
    await this.notifyAdmins(
      'subscription',
      'اشتراك جديد',
      `اشتراك جديد لنشاط «${nameOrAr(vendor?.nameAr, 'نشاط غير محدد')}» — خطة ${nameOrAr(plan.nameAr, 'غير محددة')}`,
      {
        subscriptionId: saved.id,
        vendorId,
        merchantName: vendor?.nameAr ?? null,
      },
    );
    return saved;
  }
  // ----------------------------------------------------------------
  // تدفق اعتماد/تفعيل التاجر الجديد + فترة التجربة + تغيير الرسوم
  // (أحمد 2026-12-10) — بيحل محل «ادفع الاشتراك الأول قبل النشر»
  // وزر «سماح بالنشر الأول» (اتشال: التفعيل هو البوابة، مفيش
  // استثناء نشر قبل الموافقة/الدفع). القرارات النقية في
  // vendor-activation.ts؛ هنا الانتقالات والإشعارات والتدقيق.
  // ----------------------------------------------------------------

  /** بيانات دفع المالك كنص عربي للإشعارات (فاضي = تواصل مع المالك). */
  private async ownerPaymentDetailsAr(tx?: TermsTx): Promise<string> {
    const pay = tx
      ? await this.termsSavepoint(tx, (t) =>
          this.getOwnerPaymentDetails(t),
        ).catch(() => null)
      : await this.getOwnerPaymentDetails().catch(() => null);
    const bits: string[] = [];
    if (pay?.bankName || pay?.bankAccount)
      bits.push(
        `حساب بنكي ${[pay.bankName, pay.bankAccount].filter(Boolean).join(' ')}`,
      );
    if (pay?.instapay) bits.push(`إنستاباي ${pay.instapay}`);
    for (const [k, n] of Object.entries(pay?.wallets ?? {}))
      bits.push(`${walletProviderAr(k)} ${n}`);
    return bits.length ? bits.join('، ') : 'تواصل مع المالك لبيانات الدفع';
  }

  /** عرض حالة التفعيل للواجهة والبوابة معًا. بيانات دفع المالك
   *  بتظهر بس بعد ضغطة «موافق» (pending_payment / وقف وافق ولسه
   *  مدفعش) — قبلها التفاصيل بس. */
  async vendorActivationView(
    vendorId: string,
    caller?: AuthedUser,
    tx?: TermsTx,
  ) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendors = tx ? tx.mgr.getRepository(Vendor) : this.vendors;
    const users = tx ? tx.mgr.getRepository(User) : this.users;
    const team = tx ? tx.mgr.getRepository(VendorTeamMember) : this.team;
    let v = await vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (caller) {
      const me = await users.findOne({ where: { id: caller.id } });
      const teamRow = await team.findOne({
        where: { vendorId, userId: caller.id },
      });
      const teamOk =
        (await teamRowGrantsWithToggles(
          tx ? tx.mgr : this.ds,
          teamRow,
          'payments.view',
        )) ||
        (await teamRowGrantsWithToggles(
          tx ? tx.mgr : this.ds,
          teamRow,
          'subscriptions.view',
        ));
      if (me?.role !== 'admin' && v.ownerId !== caller.id && !teamOk) {
        // موظف منصة ممنوح subscriptions.manage يقرأ الحالة برضه.
        await this.assertOwnerTx(tx, caller, 'subscriptions.manage');
      }
    }
    v = await this.applyDueActivationTransition(v, undefined, tx);
    const p = normalizePendingTerms(v.pendingTerms);
    const today = dayStr(new Date())!;
    const powersOn = activationPowersOn(
      v.activationState,
      v.trialEndsAt,
      today,
      v.status,
      p,
    ); // R4-D424
    // R4-D420: رسوم 0/0 المعلّقة لا تحتاج موافقة أبدًا — تسري
    // مباشرة عند تاريخها، فلا زر «موافق» ولا بوابة كامنة.
    const needsAgreement =
      !!p && !p.agreedAt && !termsAreZero(p) && v.activationState !== 'active';
    const needsPayment =
      !!p &&
      p.amountMonthly > 0 &&
      !p.paidConfirmedAt &&
      (v.activationState === 'pending_payment' ||
        v.activationState === 'paused_terms');
    return {
      vendorId: v.id,
      vendorStatus: v.status,
      activationState: v.activationState ?? 'active',
      powersOn,
      blocked: !powersOn,
      trialEndsAt: v.trialEndsAt ? String(v.trialEndsAt).slice(0, 10) : null,
      trialDays: v.trialDays ?? null,
      pendingTerms: p,
      termsDetailsAr: p ? termsDetailsAr(p) : null,
      needsAgreement,
      needsPayment,
      ownerPaymentDetails: needsPayment
        ? await this.getOwnerPaymentDetails(tx)
        : null,
    };
  }

  /** انتقالات مستحقة اليوم: انتهاء تجربة / تاريخ تنفيذ رسوم.
   *  كسول (البوابة والعرض) + المهمة اليومية — الحالة نفسها هي
   *  مانع التكرار، فالإشعار يتبعت مرة واحدة عند الانتقال بس. */
  /** P1-3: حفظ حقول الشروط/التفعيل المعدّلة بس — حفظ صف
   *  التاجر الكامل كان يسحق تجميدًا أو حالة التزمت بالتوازي. */
  private async patchVendorFields(
    vendors: Repository<Vendor>,
    v: Vendor,
    fields: (keyof Vendor)[],
  ): Promise<void> {
    if (typeof vendors.update === 'function') {
      const patch: Record<string, unknown> = {};
      for (const f of fields) patch[f as string] = v[f];
      await vendors.update({ id: v.id }, patch);
    } else {
      await vendors.save(v);
    }
  }

  /** P1-5: عند اكتمال التفعيل الأول (شروط أولية/تجربة) ولسه
   *  مفيش أي دفعة اشتراك، بداية الاشتراك تتصفّر ليوم التفعيل —
   *  شهور الانتظار قبل الموافقة/الدفع لا تفضل دينًا يهدد
   *  بالإيقاف بعد أول شهر مدفوع. تاجر دفع قبل كده لا يُلمس. */
  private async resetSubscriptionStartOnFirstActivation(
    vendorId: string,
    pendingKind: string | null | undefined,
    tx?: TermsTx,
    since?: string | null,
  ): Promise<void> {
    if (pendingKind !== 'initial' && pendingKind !== 'trial') return;
    const subs = tx ? tx.mgr.getRepository(Subscription) : this.subs;
    const payments = tx
      ? tx.mgr.getRepository(SubscriptionPayment)
      : this.payments;
    const sub = await subs
      .findOne({ where: { vendorId }, order: { createdAt: 'ASC' } })
      .catch(() => null);
    if (!sub) return;
    const paid = await payments
      .find({ where: { vendorId, kind: 'subscription' } })
      .catch(() => [] as SubscriptionPayment[]);
    // الدفعة الأولى نفسها بتتسجل قبل نداء التفعيل — اللي يمنع
    // التصفير دفعات أقدم من إنشاء الشروط المعلّقة (تاجر قائم).
    const paidBefore = paid.some(
      (pay) =>
        Number(pay.amount) > 0 && (!since || dayStr(pay.paidAt)! < since),
    );
    if (paidBefore) return;
    const today = dayStr(new Date())!;
    if (String(sub.startsAt).slice(0, 10) < today) {
      await subs.update({ id: sub.id }, { startsAt: today });
    }
  }

  async applyDueActivationTransition(
    v: Vendor,
    todayOverride?: string,
    tx?: TermsTx,
  ): Promise<Vendor> {
    const vendors = tx ? tx.mgr.getRepository(Vendor) : this.vendors;
    const audit = tx ? tx.mgr.getRepository(AuditLog) : this.audit;
    const today = todayOverride || dayStr(new Date())!;
    const p = normalizePendingTerms(v.pendingTerms);
    const t = dueActivationTransition({
      state: v.activationState,
      trialEndsAt: v.trialEndsAt,
      pendingTerms: p,
      today,
    });
    if (!t) return v;
    // Gap ops F (2026-12-17): claim the transition with a partial
    // CAS update on the state read above. The old full-row save
    // resurrected a concurrent suspension/cancellation (and lost
    // newer pendingTerms) whenever the lazy transition raced one,
    // and two concurrent transitions both notified. The loser
    // re-reads and returns the fresh row with no side effects.
    const claimTransition = async (
      patch: Record<string, unknown>,
    ): Promise<boolean> => {
      if (typeof vendors.update !== 'function') {
        Object.assign(v, patch);
        await vendors.save(v);
        return true;
      }
      const claim = await vendors.update(
        { id: v.id, activationState: v.activationState, status: v.status },
        patch,
      );
      if (!claim.affected) return false;
      Object.assign(v, patch);
      return true;
    };
    const freshRow = async (): Promise<Vendor> =>
      (await vendors.findOne({ where: { id: v.id } }).catch(() => null)) ?? v;
    if (t === 'apply_fee_change' && p) {
      if (
        !(await claimTransition({
          activationState: 'active',
          pendingTerms: null,
          trialEndsAt: null,
        }))
      ) {
        return freshRow();
      }
      await this.applyPendingTerms(v, p, tx);
      // R4-D420: صفر/صفر إشعاره الإعلامي الواحد اتبعت عند إنشاء
      // التغيير (zeroFeeNotifiedAt) فالتطبيق صامت — لا إشعار
      // ثانٍ. شروط صفر قديمة من قبل الإصلاح بلا العلامة: صاحبها
      // أخذ طلب موافقة زمان، فيأخذ الإعلامي الصحيح عند التطبيق.
      // (اتحاد دمج payment: كل الحفظ/الإشعارات على tx واحدة.)
      const zeroAlreadyNotified = termsAreZero(p) && !!p.zeroFeeNotifiedAt;
      if (!zeroAlreadyNotified) {
        const zero = termsAreZero(p);
        await this.notify(
          v.ownerId,
          'vendor_terms_applied',
          zero ? 'رسوم نشاطك بقت صفر' : 'اتطبقت الرسوم الجديدة',
          zero
            ? `بدأ تطبيق رسوم صفر على نشاط «${v.nameAr}» من النهاردة — من غير اشتراك ولا عمولة، ومش محتاج توافق ولا تدفع حاجة.`
            : `بدأ تطبيق الرسوم الجديدة على نشاط «${v.nameAr}» من النهاردة: ${termsDetailsAr(p)}.`,
          { vendorId: v.id, senderName: 'مالك المنصة' },
          tx,
        );
        await this.notifyTeamPaymentsView(
          v,
          'vendor_terms_applied',
          zero ? 'رسوم نشاطكم بقت صفر' : 'اتطبقت الرسوم الجديدة',
          zero
            ? `بدأ تطبيق رسوم صفر على نشاط «${v.nameAr}» من النهاردة — من غير اشتراك ولا عمولة.`
            : `بدأ تطبيق رسوم الجديدة على نشاط «${v.nameAr}» من النهاردة: ${termsDetailsAr(p)}.`,
          { vendorId: v.id, senderName: 'مالك المنصة' },
          tx,
        );
      }
      await audit.save(
        audit.create({
          action: 'vendor.fee_change_applied',
          resourceType: 'vendor',
          resourceId: v.id,
          details: { vendorId: v.id, ...p },
        }),
      );
      return v;
    }
    if (t === 'trial_expired_active') {
      // P2-1: رسوم مستقبلية اكتملت أثناء التجربة تفضل معلّقة
      // لتاريخها — تصفيرها هنا كان يضيّع تغيير الرسوم كله.
      const keepFutureFeeChange =
        p?.kind === 'fee_change' &&
        !!p.effectiveDate &&
        today < p.effectiveDate;
      if (
        !(await claimTransition({
          activationState: 'active',
          pendingTerms: keepFutureFeeChange ? v.pendingTerms : null,
          trialEndsAt: null,
        }))
      ) {
        return freshRow();
      }
      await this.resetSubscriptionStartOnFirstActivation(
        v.id,
        p?.kind,
        tx,
        p?.since,
      );
      await this.notify(
        v.ownerId,
        'vendor_activated',
        'تم الموافقة على كونك تاجر',
        `خلصت فترة تجربة نشاط «${v.nameAr}» وحسابك شغال بصلاحيات التاجر كاملة.`,
        { vendorId: v.id, senderName: 'مالك المنصة' },
        tx,
      );
      await this.notifyTeamPaymentsView(
        v,
        'vendor_activated',
        'اتفعّل نشاطكم',
        `خلصت فترة تجربة نشاط «${v.nameAr}» والنشاط شغال بصلاحيات كاملة.`,
        { vendorId: v.id, senderName: 'مالك المنصة' },
        tx,
      );
      return v;
    }
    // وقف مؤقت: تجربة خلصت أو تاريخ رسوم عدى بلا إكمال.
    if (
      !(await claimTransition({
        activationState: 'paused_terms',
        ...(p
          ? {
              pendingTerms: {
                ...p,
                pausedNotifiedAt: new Date().toISOString(),
              },
            }
          : {}),
      }))
    ) {
      return freshRow();
    }
    const why =
      t === 'trial_expired_paused'
        ? `خلصت فترة تجربة نشاط «${v.nameAr}»`
        : `جه تاريخ تنفيذ الرسوم الجديدة على نشاط «${v.nameAr}»`;
    await this.notify(
      v.ownerId,
      'vendor_terms_paused',
      'نشاطك واقف مؤقتًا — كمّل الموافقة على الشروط',
      `${why} — الشروط: ${p ? termsDetailsAr(p) : ''}. اضغط «موافق»${p && p.amountMonthly > 0 ? ' وادفع الاشتراك وأرسل الإيصال، وبعد ما المالك يضغط «تم الاستلام»' : ''} عشان نشاطك يرجع يشتغل على طول.`,
      {
        vendorId: v.id,
        amountMonthly: p?.amountMonthly ?? 0,
        commissionPercent: p?.commissionPercent ?? 0,
        senderName: 'مالك المنصة',
      },
      tx,
    );
    await this.notifyTeamPaymentsView(
      v,
      'vendor_terms_paused',
      'نشاطكم واقف مؤقتًا — مستني موافقة صاحب النشاط على الشروط',
      `${why} — النشاط واقف مؤقتًا لحد ما صاحب النشاط يوافق على الشروط${p && p.amountMonthly > 0 ? ' ويدفع الاشتراك' : ''}.`,
      { vendorId: v.id, senderName: 'مالك المنصة' },
      tx,
    );
    await audit.save(
      audit.create({
        action: 'vendor.activation_paused',
        resourceType: 'vendor',
        resourceId: v.id,
        details: { vendorId: v.id, reason: t, pendingTerms: p },
      }),
    );
    return v;
  }

  /** تسجيل تغيير شروط في سجل التاجر التاريخي (إصلاح فلوس
   *  2026-12-11): بيقفل الصف المفتوح عند لحظة السريان ويفتح
   *  صف الشروط الجديدة — فالشهور/المعاملات قبلها تفضل مجمّدة
   *  بسعرها ونموذجها. أول تغيير على تاجر بلا سجل بيزرع صف
   *  الشروط القديمة (before) من بداية اشتراكه/إنشائه حتى
   *  متأخراته ما تتسعّرش بالجديد؛ وفجوة بعد صف منتهٍ (تجربة
   *  خلصت) بتتسد بصف الشروط اللي كانت سارية فيها (before)
   *  حتى شهور الفجوة ما تتلبسش سعر التغيير اللاحق. تجربة:
   *  kind='trial' بصفر وvalidTo اليوم بعد نهايتها. */
  async recordVendorTermsChange(
    vendorId: string,
    change: {
      before: {
        revenueModel: string | null;
        amountMonthly: number;
        commissionPercent: number;
      } | null;
      after: {
        revenueModel: string | null;
        amountMonthly: number;
        commissionPercent: number;
      };
      kind?: 'terms' | 'trial';
      validFrom?: Date;
      validTo?: Date | null;
      baselineFrom?: Date | string | null;
    },
    tx?: TermsTx,
  ): Promise<void> {
    const repo = tx
      ? tx.mgr.getRepository(VendorTermsHistory)
      : this.vendorTermsHistory;
    if (!repo) return; // بيئة اختبار بمستودعات وهمية — لا سجل
    const validFrom = change.validFrom ?? new Date();
    const history = await repo.find({
      where: { vendorId },
      order: { validFrom: 'ASC' },
    });
    const sameTerms = (
      r: VendorTermsHistory,
      t: {
        revenueModel: string | null;
        amountMonthly: number;
        commissionPercent: number;
      },
    ) =>
      (r.revenueModel ?? null) === (t.revenueModel ?? null) &&
      Number(r.amountMonthly) === Number(t.amountMonthly) &&
      Number(r.commissionPercent) === Number(t.commissionPercent) &&
      (r.kind ?? 'terms') === (change.kind ?? 'terms');
    const open = [...history].reverse().find((r) => !r.validTo);
    if (open && sameTerms(open, change.after) && !change.validTo) return;
    // مفيش ماضي يتجمّد (أول شروط) أو مفيش تغيير فعلي: لا صف —
    // سعر الخطة التاريخي يفضل هو الحاكم لحد أول تغيير حقيقي،
    // وساعتها الأساس بيتزرع بالشروط اللي قبل التغيير.
    if (!history.length && !change.before) return;
    if (
      change.before &&
      (change.kind ?? 'terms') === 'terms' &&
      (change.before.revenueModel ?? null) ===
        (change.after.revenueModel ?? null) &&
      Number(change.before.amountMonthly) ===
        Number(change.after.amountMonthly) &&
      Number(change.before.commissionPercent) ===
        Number(change.after.commissionPercent)
    )
      return;
    if (!history.length && change.before) {
      const base = change.baselineFrom ? new Date(change.baselineFrom) : null;
      const baselineFrom =
        base && !isNaN(base.getTime()) && base < validFrom ? base : validFrom;
      await repo.save(
        repo.create({
          vendorId,
          kind: 'terms',
          revenueModel: (change.before.revenueModel ??
            null) as VendorTermsHistory['revenueModel'],
          amountMonthly: Number(change.before.amountMonthly) || 0,
          commissionPercent: Number(change.before.commissionPercent) || 0,
          validFrom: baselineFrom,
          validTo: validFrom,
        }),
      );
    } else if (!open && history.length && change.before) {
      const last = history[history.length - 1];
      if (last.validTo && new Date(last.validTo) < validFrom) {
        await repo.save(
          repo.create({
            vendorId,
            kind: 'terms',
            revenueModel: (change.before.revenueModel ??
              null) as VendorTermsHistory['revenueModel'],
            amountMonthly: Number(change.before.amountMonthly) || 0,
            commissionPercent: Number(change.before.commissionPercent) || 0,
            validFrom: new Date(last.validTo),
            validTo: validFrom,
          }),
        );
      }
    }
    if (open) {
      open.validTo = validFrom;
      await repo.save(open);
    }
    await repo.save(
      repo.create({
        vendorId,
        kind: change.kind ?? 'terms',
        revenueModel: (change.after.revenueModel ??
          null) as VendorTermsHistory['revenueModel'],
        amountMonthly:
          change.kind === 'trial' ? 0 : Number(change.after.amountMonthly) || 0,
        commissionPercent:
          change.kind === 'trial'
            ? 0
            : Number(change.after.commissionPercent) || 0,
        validFrom,
        validTo: change.validTo ?? null,
      }),
    );
  }

  /** تطبيق الشروط المعلّقة فعليًا: ربط خطة الاشتراك بالمبلغ
   *  الجديد + نسبة العمولة + النموذج. (الرسوم القديمة تفضل شغالة
   *  لحد لحظة التطبيق دي — تاريخ التنفيذ أو إكمال التدفق بعده.) */
  private async applyPendingTerms(
    v: Vendor,
    p: PendingTerms,
    tx?: TermsTx,
  ): Promise<void> {
    const vendors = tx ? tx.mgr.getRepository(Vendor) : this.vendors;
    const subs = tx ? tx.mgr.getRepository(Subscription) : this.subs;
    // الشروط قبل التطبيق — تتجمّد في السجل حتى متأخرات الماضي
    // ما تتسعّرش بالجديد عند تبديل الخطة تحت (إصلاح فلوس).
    const prevSub = await subs.findOne({
      where: { vendorId: v.id },
      order: { createdAt: 'ASC' },
    });
    const prevPlan = prevSub
      ? await (tx ? tx.mgr.getRepository(SubscriptionPlan) : this.plans)
          .findOne({ where: { id: prevSub.planId } })
          .catch(() => null)
      : null;
    const beforeTerms = {
      revenueModel: v.revenueModel ?? 'subscription',
      amountMonthly: prevPlan ? Number(prevPlan.priceMonthly) : 0,
      commissionPercent: Number(v.commissionPercent ?? 0),
    };
    v.revenueModel = isRevenueModel(p.revenueModel)
      ? p.revenueModel
      : v.revenueModel;
    v.commissionPercent = p.commissionPercent;
    v.commissionExplicit = true;
    // Gap ops F: partial write only — a full-row save here would
    // resurrect whatever status/pendingTerms changed concurrently
    // since the caller read the vendor.
    if (typeof vendors.update === 'function') {
      await vendors.update(
        { id: v.id },
        {
          revenueModel: v.revenueModel,
          commissionPercent: v.commissionPercent,
          commissionExplicit: true,
        },
      );
    } else {
      await vendors.save(v);
    }
    if (subscriptionAccrues(v.revenueModel)) {
      const plan = await this.planForCategoryAmount(
        v.categoryId,
        p.amountMonthly,
        tx,
      );
      const existing = await subs.findOne({
        where: { vendorId: v.id },
        order: { createdAt: 'DESC' },
      });
      if (existing) {
        // A subscription cancelled concurrently stays cancelled —
        // repointing its plan must never revive it.
        if (typeof subs.update === 'function') {
          await subs.update(
            { id: existing.id, status: Not('cancelled' as never) },
            { planId: plan.id },
          );
        } else {
          existing.planId = plan.id;
          await subs.save(existing);
        }
      } else {
        const now = new Date();
        // R4-D425: شهر مثبّت على آخر يوم (31 يناير -> 28 فبراير)،
        // لا setMonth الخام اللي بيعدي لـ3 مارس. (الحفظ على tx.)
        await subs.save(
          subs.create({
            vendorId: v.id,
            planId: plan.id,
            startsAt: dayStr(now)!,
            endsAt: addCalendarMonth(now, 1),
            status: 'active',
          }),
        );
      }
    }
    // سجل الشروط: الجديد يسري من لحظة التطبيق بس. بلا اشتراك
    // سابق ولا سجل (تفعيل أول) مفيش ماضي يتجمّد — أول تغيير
    // لاحق بيزرع الأساس وقتها.
    await this.recordVendorTermsChange(
      v.id,
      {
        before: prevSub ? beforeTerms : null,
        after: {
          revenueModel: v.revenueModel,
          amountMonthly: p.amountMonthly,
          commissionPercent: p.commissionPercent,
        },
        baselineFrom: prevSub?.startsAt ?? v.createdAt,
      },
      tx,
    );
  }

  /** بداية التدفق عند اعتماد التاجر (من catalog.approveVendorJoin
   *  بعد ما الشروط اتطبقت على الصفوف): اختيار المالك «شروط» أو
   *  «تجربة N يوم». صفر/صفر = تفعيل فوري + «تم الموافقة على كونك
   *  تاجر». غير كده إشعار بالتفاصيل ومفيش صلاحيات تاجر (403)
   *  لحد الموافقة/الدفع — والتجربة صلاحيات كاملة قبل الدفع. */
  async beginVendorActivation(
    vendorId: string,
    terms: {
      amountMonthly: number;
      commissionPercent: number;
      revenueModel: string;
    },
    opts: { mode?: string; trialDays?: number; actorId?: string } = {},
  ) {
    // R4-D462: amountMonthly is stored in pendingTerms jsonb and only
    // exploded at activation — cap it BEFORE it is ever stored.
    assertMoneyCap(terms.amountMonthly, 'الاشتراك الشهري');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const today = dayStr(new Date())!;
    const mode = opts.mode === 'trial' ? 'trial' : 'terms';
    if (mode === 'trial') {
      const days = Number(opts.trialDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        throw new BadRequestException(
          'عدد أيام فترة التجربة لازم يكون رقم صحيح من 1 لـ365',
        );
      }
      const end = new Date(today + 'T12:00:00Z');
      end.setUTCDate(end.getUTCDate() + days - 1);
      const trialEndsAt = end.toISOString().slice(0, 10);
      const p: PendingTerms = {
        kind: 'trial',
        amountMonthly: terms.amountMonthly,
        commissionPercent: terms.commissionPercent,
        revenueModel: terms.revenueModel,
        effectiveDate: null,
        agreedAt: null,
        paidConfirmedAt: null,
        since: today,
      };
      v.activationState = 'trial';
      v.trialDays = days;
      v.trialEndsAt = trialEndsAt;
      v.pendingTerms = p as unknown as Record<string, unknown>;
      v.termsAgreedAt = null;
      await this.patchVendorFields(this.vendors, v, [
        'activationState',
        'trialDays',
        'trialEndsAt',
        'pendingTerms',
        'termsAgreedAt',
      ]);
      // صف تجربة في سجل الشروط: شهورها لا تستحق اشتراكًا ولا
      // عمولة ولا توقّف النشاط (إصلاح فلوس 2026-12-11) — قبل
      // كده صف الاشتراك من يوم الاعتماد كان بيحسبها دينًا.
      await this.recordVendorTermsChange(v.id, {
        before: {
          revenueModel: terms.revenueModel,
          amountMonthly: terms.amountMonthly,
          commissionPercent: terms.commissionPercent,
        },
        after: {
          revenueModel: terms.revenueModel,
          amountMonthly: 0,
          commissionPercent: 0,
        },
        kind: 'trial',
        validTo: new Date(addCalendarDays(trialEndsAt, 1) + 'T00:00:00'),
        baselineFrom: v.createdAt,
      });
      await this.notify(
        v.ownerId,
        'vendor_trial_started',
        'بدأت فترة تجربتك كتاجر',
        `وافق المالك على كونك تاجر وادّاك فترة تجربة ${days} يوم لنشاط «${v.nameAr}» (لحد ${trialEndsAt}) بصلاحيات كاملة ومن غير رسوم على أيام التجربة. بعدها الشروط: ${termsDetailsAr(terms)} — هنبعتلك التفاصيل وقتها وتضغط «موافق»${terms.amountMonthly > 0 ? ' وتدفع الاشتراك' : ''} عشان تكمل.`,
        {
          vendorId: v.id,
          trialDays: days,
          trialEndsAt,
          amountMonthly: terms.amountMonthly,
          commissionPercent: terms.commissionPercent,
          senderName: 'مالك المنصة',
        },
      );
      await this.notifyTeamPaymentsView(
        v,
        'vendor_trial_started',
        'بدأت فترة تجربة نشاطكم',
        `بدأت فترة تجربة ${days} يوم لنشاط «${v.nameAr}» (لحد ${trialEndsAt}) بصلاحيات كاملة.`,
        {
          vendorId: v.id,
          trialDays: days,
          trialEndsAt,
          senderName: 'مالك المنصة',
        },
      );
      await this.audit.save(
        this.audit.create({
          actorId: opts.actorId,
          action: 'vendor.trial_started',
          resourceType: 'vendor',
          resourceId: v.id,
          details: { vendorId: v.id, trialDays: days, trialEndsAt, ...terms },
        }),
      );
      return this.vendorActivationView(v.id);
    }
    const state = initialActivationState(terms);
    if (state === 'active') {
      v.activationState = 'active';
      v.pendingTerms = null;
      v.trialEndsAt = null;
      v.trialDays = null;
      await this.patchVendorFields(this.vendors, v, [
        'activationState',
        'pendingTerms',
        'trialEndsAt',
        'trialDays',
      ]);
      await this.notify(
        v.ownerId,
        'vendor_activated',
        'تم الموافقة على كونك تاجر',
        `تم الموافقة على كونك تاجر — نشاط «${v.nameAr}» شغال بصلاحيات التاجر كاملة، من غير اشتراك ولا عمولة.`,
        { vendorId: v.id, senderName: 'مالك المنصة' },
      );
      await this.notifyTeamPaymentsView(
        v,
        'vendor_activated',
        'اتفعّل نشاطكم',
        `اتفعّل نشاط «${v.nameAr}» بصلاحيات كاملة.`,
        { vendorId: v.id, senderName: 'مالك المنصة' },
      );
      await this.audit.save(
        this.audit.create({
          actorId: opts.actorId,
          action: 'vendor.activated',
          resourceType: 'vendor',
          resourceId: v.id,
          details: { vendorId: v.id, ...terms },
        }),
      );
      return this.vendorActivationView(v.id);
    }
    const p: PendingTerms = {
      kind: 'initial',
      amountMonthly: terms.amountMonthly,
      commissionPercent: terms.commissionPercent,
      revenueModel: terms.revenueModel,
      effectiveDate: null,
      agreedAt: null,
      paidConfirmedAt: null,
      since: today,
    };
    v.activationState = state;
    v.pendingTerms = p as unknown as Record<string, unknown>;
    v.trialEndsAt = null;
    v.trialDays = null;
    v.termsAgreedAt = null;
    await this.patchVendorFields(this.vendors, v, [
      'activationState',
      'pendingTerms',
      'trialEndsAt',
      'trialDays',
      'termsAgreedAt',
    ]);
    // R4-D416: إشعار اعتماد واحد قابل للتنفيذ — كان «راجع الشروط»
    // و«وافق وادفع اشتراكك الأول» نسختين متداخلتين فوق قبول
    // الانضمام وتحديد الشروط (أربع نسخ للمدفوع). النوع يفضل
    // subscription_first_payment_due عند اشتراك > 0 (عقد الواجهة/
    // الاختبارات) بنفس مضمون الشروط كاملًا؛ عمولة بس يفضل
    // vendor_terms_pending وبلا أي إشعار دفع.
    await this.notify(
      v.ownerId,
      terms.amountMonthly > 0
        ? 'subscription_first_payment_due'
        : 'vendor_terms_pending',
      terms.amountMonthly > 0
        ? 'تمت الموافقة على نشاطك — وافق على الشروط وادفع اشتراكك الأول'
        : 'تمت الموافقة على نشاطك — راجع الشروط واضغط موافق',
      `وافق المالك على كونك تاجر لنشاط «${v.nameAr}». الشروط: ${termsDetailsAr(terms)}. اضغط «موافق»${terms.amountMonthly > 0 ? ' وهتظهرلك بيانات دفع المالك، ادفع وأرسل الإيصال (رقم أو صورة)، وبعد ما المالك يضغط «تم الاستلام» صلاحياتك تتفعّل وشهرك يبتدي من وقتها' : ' وصلاحياتك تتفعّل على طول'}. قبل كده مفيش صلاحيات تاجر.`,
      {
        vendorId: v.id,
        amountMonthly: terms.amountMonthly,
        amount: terms.amountMonthly,
        commissionPercent: terms.commissionPercent,
        senderName: 'مالك المنصة',
      },
    );
    await this.notifyTeamPaymentsView(
      v,
      terms.amountMonthly > 0
        ? 'subscription_first_payment_due'
        : 'vendor_terms_pending',
      'اتعتمد نشاطكم — مستني موافقة صاحب النشاط على الشروط',
      `اتعتمد نشاط «${v.nameAr}» بالشروط: ${termsDetailsAr(terms)} — مستني موافقة صاحب النشاط${terms.amountMonthly > 0 ? ' ودفع الاشتراك' : ''}.`,
      {
        vendorId: v.id,
        amountMonthly: terms.amountMonthly,
        senderName: 'مالك المنصة',
      },
    );
    await this.audit.save(
      this.audit.create({
        actorId: opts.actorId,
        action: 'vendor.terms_pending',
        resourceType: 'vendor',
        resourceId: v.id,
        details: { vendorId: v.id, ...terms },
      }),
    );
    return this.vendorActivationView(v.id);
  }

  /** ضغطة «موافق» من التاجر على الشروط المعلّقة. عمولة بس ->
   *  تفعيل فوري. اشتراك > 0 -> تظهر بيانات دفع المالك ويستنى
   *  الدفع + «تم الاستلام». أثناء التجربة الموافقة بتتسجل
   *  والتجربة تكمل لنهايتها. */
  /** R4-D452 — تسلسل مسارات شروط النشاط الثلاثة (موافقة/تجربة/
   *  تغيير رسوم) عبر العمليات على نفس النشاط: تسلسل in-process
   *  على مفتاح النشاط + قفل advisory بنفس المفتاح
   *  `vendor-terms:<vendorId>` محتفظ به طوال الانتقال وإشعاراته،
   *  وكل العمل على mgr المعاملة (اتصال واحد — درس D440: لا
   *  احتجاز اتصال pool أثناء عمل على اتصالات أخرى). القفل أول
   *  ما يؤخذ داخل المعاملة وقبل أي قفل صف، فلا دورة أقفال بين
   *  المسارات الثلاثة. `contended`: النداء زاحم انتقالًا آخر
   *  لنفس النشاط (in-process عند الوصول، أو try-lock فاشل يعني
   *  عملية أخرى تحمل القفل الآن ثم انتظار حاجب) — الموافقة
   *  وحدها تستعمله لعقد خاسر D410؛ التجربة/الرسوم فعلا مالك
   *  يُطبَّقان تسلسليًا على الحالة الملتزمة بعد الانتظار. */
  private async withVendorTermsTx<T>(
    vendorId: string,
    fn: (tx: TermsTx, contended: boolean) => Promise<T>,
  ): Promise<T> {
    return runReceiptSerialized(
      [`vendor-terms:${vendorId}`],
      async (contended) => {
        // Dynamic-mutations P1 (2026-12-21): when a money door
        // (confirm receipt / record payment) already holds the
        // ambient money transaction, JOIN it instead of opening a
        // sibling transaction. The sibling's audit/notification
        // inserts waited on the audit-chain advisory lock held by
        // the outer uncommitted tx while the outer tx waited for
        // this call — a self-deadlock that surfaced as a 16s
        // lock-timeout 500 on first vendor activation.
        const ambient = currentMoneyEm();
        if (ambient) {
          const key = `vendor-terms:${vendorId}`;
          const rows = await ambient.query<
            Array<{ locked?: boolean | string }>
          >('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', [key]);
          const got = rows?.[0]?.locked === true || rows?.[0]?.locked === 't';
          if (!got) {
            await ambient.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
              key,
            ]);
          }
          const afterCommit: Array<() => Promise<void>> = [];
          const result = await fn(
            { mgr: ambient, afterCommit },
            contended || !got,
          );
          for (const fn2 of afterCommit) await afterMoneyCommit(fn2);
          return result;
        }
        const afterCommit: Array<() => Promise<void>> = [];
        const result = await this.ds.transaction(async (mgr) => {
          const key = `vendor-terms:${vendorId}`;
          const rows = await mgr.query<Array<{ locked?: boolean | string }>>(
            'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked',
            [key],
          );
          const got = rows?.[0]?.locked === true || rows?.[0]?.locked === 't';
          if (!got) {
            await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
              key,
            ]);
          }
          return fn({ mgr, afterCommit }, contended || !got);
        });
        // push/مرآة بعد الالتزام وتحرير الاتصال؛ جهد إضافي لا يفشل
        // ردًا التزم خلاص (وعند إجهاض المعاملة لا تُنفَّذ أصلًا).
        for (const fn2 of afterCommit) {
          try {
            await fn2();
          } catch {
            /* best-effort */
          }
        }
        return result;
      },
    );
  }

  async agreeVendorTerms(user: AuthedUser, vendorId: string) {
    // R4-D410 — موافقة الشروط انتقال مرة واحدة: الفائز وحده
    // يغيّر الحالة ويُشعر؛ المتزامن الخاسر 409 عربي، والتكرار
    // التسلسلي بعد اكتمال الموافقة idempotent بلا إشعار جديد
    // (العقد القائم). التسلسل عبر العمليات في withVendorTermsTx.
    return this.withVendorTermsTx(vendorId, (tx, contended) =>
      this.agreeVendorTermsLocked(contended, user, vendorId, tx),
    );
  }
  private async agreeVendorTermsLocked(
    contended: boolean,
    user: AuthedUser,
    vendorId: string,
    tx: TermsTx,
  ) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendors = tx.mgr.getRepository(Vendor);
    const audit = tx.mgr.getRepository(AuditLog);
    let v = await vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (v.ownerId !== user.id)
      throw new ForbiddenException('صاحب النشاط بس هو اللي يوافق على شروطه');
    const beforeP = normalizePendingTerms(v.pendingTerms);
    v = await this.applyDueActivationTransition(v, undefined, tx);
    const p = normalizePendingTerms(v.pendingTerms);
    // R4-D420: ضغطة «موافق» قديمة/زائدة على رسوم 0/0 لا تصنع
    // بوابة ولا إشعارًا — لو التاريخ وصل اتطبقت خلاص في الفحص
    // الكسول فوق، ولو لسه مستقبلي تسري في تاريخها مباشرة.
    if (
      beforeP?.kind === 'fee_change' &&
      termsAreZero(beforeP) &&
      (!p || termsAreZero(p))
    ) {
      return this.vendorActivationView(v.id, user);
    }
    if (!p) throw new ConflictException('مفيش شروط معلّقة مستنية موافقتك');
    if (p.agreedAt) {
      // R4-D410 — الموافقة اتسجلت خلاص (بما فيها أثناء التجربة،
      // اللي كانت بتعيد الإشعار في كل ضغطة): المتزامن الخاسر 409
      // عربي، والتكرار التسلسلي idempotent بنفس شكل رد الفائز
      // وبلا إشعار أو تغيير إضافي.
      if (contended) {
        throw new ConflictException(
          'وافقت على الشروط خلاص — الموافقة بتتسجل مرة واحدة بس',
        );
      }
      const view = await this.vendorActivationView(v.id, user, tx);
      if (p.amountMonthly > 0 && !p.paidConfirmedAt) {
        return {
          ...view,
          ownerPaymentDetails: await this.getOwnerPaymentDetails(tx),
          needsPayment: true,
        };
      }
      return view;
    }
    const today = dayStr(new Date())!;
    p.agreedAt = new Date().toISOString();
    v.termsAgreedAt = new Date();
    if (v.activationState === 'trial') {
      v.pendingTerms = p as unknown as Record<string, unknown>;
      await this.patchVendorFields(vendors, v, [
        'pendingTerms',
        'termsAgreedAt',
      ]);
      await this.notify(
        v.ownerId,
        'vendor_terms_agreed',
        'وافقت على الشروط',
        p.amountMonthly > 0
          ? `وافقت على شروط نشاط «${v.nameAr}» (${termsDetailsAr(p)}). تجربتك شغالة لحد ${String(v.trialEndsAt).slice(0, 10)} — ادفع الاشتراك وأرسل الإيصال قبل نهايتها عشان تكمل من غير وقف. بيانات الدفع: ${await this.ownerPaymentDetailsAr(tx)}.`
          : `وافقت على شروط نشاط «${v.nameAr}» (${termsDetailsAr(p)}). تجربتك شغالة لحد ${String(v.trialEndsAt).slice(0, 10)} وبعدها حسابك يكمل مفعّل على طول.`,
        { vendorId: v.id, senderName: 'مالك المنصة' },
        tx,
      );
    } else {
      const next = stateAfterAgreement({ pendingTerms: p, today });
      if (
        next === 'active' &&
        p.kind === 'fee_change' &&
        p.effectiveDate &&
        today < p.effectiveDate &&
        p.amountMonthly > 0 &&
        !p.paidConfirmedAt
      ) {
        // وافق على رسوم مستقبلية ولسه هيدفع: شغال بالقديم، والدفع
        // قبل التاريخ يكمّل التدفق (بيانات الدفع تظهر دلوقتي).
        v.activationState = 'active';
        v.pendingTerms = p as unknown as Record<string, unknown>;
        await this.patchVendorFields(vendors, v, [
          'activationState',
          'pendingTerms',
          'termsAgreedAt',
        ]);
        await this.notify(
          v.ownerId,
          'vendor_terms_agreed',
          'وافقت على الرسوم الجديدة',
          `وافقت على رسوم نشاط «${v.nameAr}» الجديدة (${termsDetailsAr(p)}) اللي هتبتدي ${p.effectiveDate}. ادفع الاشتراك وأرسل الإيصال قبل التاريخ ده عشان نشاطك ما يقفش. بيانات الدفع: ${await this.ownerPaymentDetailsAr(tx)}.`,
          {
            vendorId: v.id,
            effectiveDate: p.effectiveDate,
            senderName: 'مالك المنصة',
          },
          tx,
        );
      } else if (next === 'active') {
        // اكتمل التدفق: طبّق الشروط (رسوم جديدة وصل تاريخها أو
        // عمولة بس) وفعّل.
        if (p.kind === 'fee_change') await this.applyPendingTerms(v, p, tx);
        await this.resetSubscriptionStartOnFirstActivation(
          v.id,
          p.kind,
          tx,
          p.since,
        );
        v.activationState = 'active';
        v.pendingTerms = null;
        v.trialEndsAt = null;
        await this.patchVendorFields(vendors, v, [
          'activationState',
          'pendingTerms',
          'trialEndsAt',
          'termsAgreedAt',
          'revenueModel',
          'commissionPercent',
          'commissionExplicit',
        ]);
        await this.notify(
          v.ownerId,
          'vendor_activated',
          'تم الموافقة على كونك تاجر',
          `وافقت على شروط نشاط «${v.nameAr}» (${termsDetailsAr(p)}) وصلاحيات التاجر اتفعّلت كاملة${p.commissionPercent > 0 ? ' — العمولة بتتحسب وتدفع نهاية كل شهر' : ''}.`,
          { vendorId: v.id, senderName: 'مالك المنصة' },
          tx,
        );
        await this.notifyTeamPaymentsView(
          v,
          'vendor_activated',
          'اتفعّل نشاطكم',
          `وافق صاحب نشاط «${v.nameAr}» على الشروط والنشاط بقى شغال بصلاحيات كاملة.`,
          { vendorId: v.id, senderName: 'مالك المنصة' },
          tx,
        );
      } else {
        v.activationState = 'pending_payment';
        v.pendingTerms = p as unknown as Record<string, unknown>;
        await this.patchVendorFields(vendors, v, [
          'activationState',
          'pendingTerms',
          'termsAgreedAt',
        ]);
        await this.notify(
          v.ownerId,
          'vendor_terms_agreed',
          'وافقت على الشروط — ادفع الاشتراك',
          `وافقت على شروط نشاط «${v.nameAr}» (${termsDetailsAr(p)}). ادفع ${p.amountMonthly} جنيه على: ${await this.ownerPaymentDetailsAr(tx)}، وأرسل الإيصال (رقم أو صورة) من تبويب «الاشتراك الشهري» — وبعد ما المالك يضغط «تم الاستلام» صلاحياتك تتفعّل وشهرك يبتدي من وقتها.`,
          {
            vendorId: v.id,
            amountMonthly: p.amountMonthly,
            senderName: 'مالك المنصة',
          },
          tx,
        );
      }
    }
    await audit.save(
      audit.create({
        actorId: user.id,
        action: 'vendor.terms_agreed',
        resourceType: 'vendor',
        resourceId: v.id,
        details: {
          vendorId: v.id,
          pendingTerms: p,
          activationState: v.activationState,
        },
      }),
    );
    const view = await this.vendorActivationView(v.id, user, tx);
    // بيانات الدفع تظهر بعد الموافقة حتى لو لسه في التجربة/قبل
    // تاريخ الرسوم — التاجر يقدر يدفع بدري ويكمّل.
    if (p.amountMonthly > 0 && !p.paidConfirmedAt) {
      return {
        ...view,
        ownerPaymentDetails: await this.getOwnerPaymentDetails(tx),
        needsPayment: true,
      };
    }
    return view;
  }

  /** المالك (أو ممنوح subscriptions.manage) يمنح/يمد فترة تجربة
   *  لتاجر معلّق أو واقف — تدخّل المالك المشروع بدل سماح النشر
   *  الملغي. الشروط المعلّقة تفضل زي ما هي لبعد التجربة. */
  async grantVendorTrial(
    admin: AuthedUser,
    vendorId: string,
    dto: { days?: number },
  ) {
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R4-D452: نفس قفل advisory + معاملة agree (withVendorTermsTx)
    // حتى لا يكتب منح التجربة فوق شروط ملتزمة من موافقة/تغيير
    // رسوم في عملية أخرى (آخر كاتب يفوز على صف النشاط). كل العمل
    // على mgr — بما فيه subscriptionSummary — فلا احتجاز اتصالين.
    return this.withVendorTermsTx(vendorId, (tx) =>
      this.grantVendorTrialLocked(admin, vendorId, dto, tx),
    );
  }
  private async grantVendorTrialLocked(
    admin: AuthedUser,
    vendorId: string,
    dto: { days?: number },
    tx: TermsTx,
  ) {
    await this.assertOwnerTx(tx, admin, 'subscriptions.manage');
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendors = tx.mgr.getRepository(Vendor);
    const audit = tx.mgr.getRepository(AuditLog);
    const v = await vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    await assertNotSelfDealing(this.ds, admin, v.ownerId);
    // R1-T02: التجربة لنشاط معتمد بس — منحها لطلب pending/مرفوض
    // كان بيكتب حالة trial وإشعار «وافق المالك» قبل قرار الاعتماد
    // نفسه، ولو اتقلب approved بعدها من مسار الحالة يكمل بصلاحيات
    // التجربة بلا موافقة شروط/دفع.
    if (v.status === 'pending' || v.status === 'rejected') {
      throw new BadRequestException(
        'فترة التجربة لنشاط معتمد بس — اعتمد طلب الانضمام الأول',
      );
    }
    // P2-9: موقوف/مجمّد صلاحياته مقفولة بحالته — تجربة تبدأ
    // دلوقتي تحرق أيامها بلا انتفاع. فك الإيقاف/التجميد الأول.
    if (v.status === 'suspended') {
      throw new BadRequestException(
        'النشاط موقوف — فك إيقافه الأول وبعدين امنح فترة التجربة عشان أيامها ما تضيعش',
      );
    }
    if (v.activityFrozen) {
      throw new BadRequestException(
        'النشاط مجمّد — فك تجميده الأول وبعدين امنح فترة التجربة عشان أيامها ما تضيعش',
      );
    }
    const days = Number(dto?.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      throw new BadRequestException(
        'عدد أيام فترة التجربة لازم يكون رقم صحيح من 1 لـ365',
      );
    }
    const today = dayStr(new Date())!;
    // Subs-wallet adv5 P2-14: a grant during a running trial
    // extends from its current end — it never shortens it.
    const extending =
      v.activationState === 'trial' &&
      !!v.trialEndsAt &&
      String(v.trialEndsAt).slice(0, 10) >= today;
    const trialEndsAt = trialEndAfterGrant(
      today,
      extending ? v.trialEndsAt : null,
      days,
    );
    let p = normalizePendingTerms(v.pendingTerms);
    if (!p) {
      const s = await this.subscriptionSummary(v, null, null, tx);
      p = {
        kind: 'trial',
        amountMonthly: Number(s.amountMonthly ?? 0),
        commissionPercent: Number(s.commissionPercent ?? 0),
        revenueModel: s.revenueModel ?? v.revenueModel ?? 'subscription',
        effectiveDate: null,
        agreedAt: null,
        paidConfirmedAt: null,
        since: today,
      };
    } else if (p.kind === 'initial') {
      p = { ...p, kind: 'trial' };
    }
    v.activationState = 'trial';
    v.trialDays = extending ? Number(v.trialDays ?? 0) + days : days;
    v.trialEndsAt = trialEndsAt;
    v.pendingTerms = p as unknown as Record<string, unknown>;
    await this.patchVendorFields(vendors, v, [
      'activationState',
      'trialDays',
      'trialEndsAt',
      'pendingTerms',
    ]);
    // صف تجربة في سجل الشروط (نفس beginVendorActivation):
    // أيام التجربة بلا رسوم، ومتأخرات ما قبلها مجمّدة بسعرها.
    await this.recordVendorTermsChange(
      v.id,
      {
        before: {
          revenueModel: p.revenueModel,
          amountMonthly: p.amountMonthly,
          commissionPercent: p.commissionPercent,
        },
        after: {
          revenueModel: p.revenueModel,
          amountMonthly: 0,
          commissionPercent: 0,
        },
        kind: 'trial',
        validTo: new Date(addCalendarDays(trialEndsAt, 1) + 'T00:00:00'),
        baselineFrom: v.createdAt,
      },
      tx,
    );
    await this.notify(
      v.ownerId,
      'vendor_trial_started',
      'بدأت فترة تجربتك كتاجر',
      `ادّاك المالك فترة تجربة ${days} يوم لنشاط «${v.nameAr}» (لحد ${trialEndsAt}) بصلاحيات كاملة ومن غير رسوم على أيام التجربة. بعدها الشروط: ${termsDetailsAr(p)}.`,
      {
        vendorId: v.id,
        trialDays: days,
        trialEndsAt,
        senderName: 'مالك المنصة',
      },
      tx,
    );
    await this.notifyTeamPaymentsView(
      v,
      'vendor_trial_started',
      'بدأت فترة تجربة نشاطكم',
      `بدأت فترة تجربة ${days} يوم لنشاط «${v.nameAr}» (لحد ${trialEndsAt}) بصلاحيات كاملة.`,
      {
        vendorId: v.id,
        trialDays: days,
        trialEndsAt,
        senderName: 'مالك المنصة',
      },
      tx,
    );
    await audit.save(
      audit.create({
        actorId: admin.id,
        action: 'vendor.trial_granted',
        resourceType: 'vendor',
        resourceId: v.id,
        details: { vendorId: v.id, trialDays: days, trialEndsAt },
      }),
    );
    return this.vendorActivationView(v.id, undefined, tx);
  }

  /** تغيير رسوم الاشتراك/العمولة بتاريخ تنفيذ (أحمد 2026-12-10):
   *  إشعار للتاجر بالتفاصيل وامتى هيبتدي التطبيق، ونفس التدفق
   *  (تفاصيل -> «موافق» -> دفع/إيصال/«تم الاستلام» لو اشتراك > 0).
   *  اللي ما يكملش لحد تاريخ التنفيذ نشاطه يقف مؤقتًا (مش يتمسح)
   *  لحد ما يكمل، والمالك يقدر يتدخل (تجربة/تفعيل يدوي).
   *  R4-D420: نتيجة 0/0 استثناء — تطبيق مباشر عند التاريخ
   *  بإشعار إعلامي واحد، بلا موافقة وبلا وقف. */
  async changeVendorFees(
    admin: AuthedUser,
    vendorId: string,
    dto: VendorFeesBodyDto,
  ) {
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R4-D452: نفس قفل advisory + معاملة agree (withVendorTermsTx)
    // حتى لا يستبدل تغيير الرسوم شروطًا وافق عليها التاجر للتو في
    // عملية أخرى ولا العكس. كل العمل على mgr — بما فيه
    // subscriptionSummary والانتقال المستحق — فلا احتجاز اتصالين.
    // رفض D501 (noop/null) داخل المعاملة يتراجع بلا أي أثر.
    return this.withVendorTermsTx(vendorId, (tx) =>
      this.changeVendorFeesLocked(admin, vendorId, dto, tx),
    );
  }
  private async changeVendorFeesLocked(
    admin: AuthedUser,
    vendorId: string,
    dto: VendorFeesBodyDto,
    tx: TermsTx,
  ) {
    await this.assertOwnerTx(
      tx,
      admin,
      'subscriptions.manage',
      'vendors.manage',
    );
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendors = tx.mgr.getRepository(Vendor);
    const audit = tx.mgr.getRepository(AuditLog);
    let v = await vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    await assertNotSelfDealing(this.ds, admin, v.ownerId);
    // R1-T02: تغيير الرسوم لنشاط معتمد بس (نفس سبب التجربة فوق) —
    // رسوم معلّقة على pending/مرفوض كانت بتتسجل وتُشعر قبل الاعتماد.
    if (v.status === 'pending' || v.status === 'rejected') {
      throw new BadRequestException(
        'تغيير الرسوم لنشاط معتمد بس — اعتمد طلب الانضمام الأول',
      );
    }
    // R1-D304: التاريخ يتحقق قبل أي انتقال/تغيير — الماضي مرفوض
    // عربيًا ولا يوقف النشاط ولا يستبدل شروطًا معلقة قائمة.
    const effectiveDate = String(dto?.effectiveDate ?? '').slice(0, 10);
    const dateError = feeEffectiveDateError(effectiveDate, dayStr(new Date())!);
    if (dateError) throw new BadRequestException(dateError);
    v = await this.applyDueActivationTransition(v, undefined, tx);
    const revenueModel = dto.revenueModel ?? v.revenueModel ?? 'subscription';
    if (!isRevenueModel(revenueModel)) {
      throw new BadRequestException(
        'نموذج الإيراد لازم يكون واحد من: اشتراك بس، أو عمولة بس، أو الاتنين',
      );
    }
    // R3-D202: مكوّن غير مرسل يفضل كما هو — الأساس الشروط
    // المعلّقة القائمة إن وجدت (آخر قصد للمالك) وإلا الحالية
    // الفعالة من ملخص الاشتراك (خطة الاشتراك + العمولة الفعالة
    // شاملة الافتراضي العام). التصفير بإرسال 0 صراحة بس.
    const pendingBase = normalizePendingTerms(v.pendingTerms);
    const summaryBase = pendingBase
      ? null
      : await this.subscriptionSummary(v, null, null, tx);
    const baseTerms = pendingBase
      ? {
          amountMonthly: pendingBase.amountMonthly,
          commissionPercent: pendingBase.commissionPercent,
        }
      : {
          amountMonthly: Number(summaryBase?.amountMonthly ?? 0),
          commissionPercent: Number(
            summaryBase?.commissionPercent ?? v.commissionPercent ?? 0,
          ),
        };
    const { amountMonthly, commissionPercent } = mergeFeeChangeTerms({
      base: baseTerms,
      dto,
      subscriptionAccrues: subscriptionAccrues(revenueModel),
      commissionAccrues: commissionAccrues(revenueModel),
    });
    if (!Number.isFinite(amountMonthly) || amountMonthly < 0)
      throw new BadRequestException('قيمة الاشتراك لازم تكون رقم صفر أو أكتر');
    assertMoneyCap(amountMonthly, 'الاشتراك الشهري'); // R4-D462 deferred-overflow guard
    if (
      !Number.isFinite(commissionPercent) ||
      commissionPercent < 0 ||
      commissionPercent > 100
    ) {
      throw new BadRequestException('نسبة العمولة لازم تكون من 0 لـ100');
    }
    // Semantic-stage4 P2-S4-9b: same 2-decimal ceiling as the
    // delivery-company DTO/service — 12.345 was accepted for a
    // vendor activity and rejected for a company. Only a SENT
    // value is checked; a legacy stored rate is not re-judged on
    // an unrelated fee change.
    if (
      dto.commissionPercent !== undefined &&
      Math.abs(commissionPercent * 100 - Math.round(commissionPercent * 100)) >
        1e-9
    ) {
      throw new BadRequestException('نسبة العمولة بحد أقصى رقمين عشريين');
    }
    // R4-D501: لا مكوّن مرسل أو القيم مطابقة للمعلقة/الفعالة =
    // رفض عربي بلا أي أثر — لا pendingTerms جديدة (ولا تصفير
    // agreedAt لمعلقة قائمة) ولا إشعار ولا وقف عند التاريخ.
    const baseRevenueModel =
      pendingBase?.revenueModel ?? v.revenueModel ?? 'subscription';
    const noopError = feeChangeNoopError({
      base: baseTerms,
      baseSubscriptionAccrues: subscriptionAccrues(baseRevenueModel),
      baseCommissionAccrues: commissionAccrues(baseRevenueModel),
      merged: { amountMonthly, commissionPercent },
      explicit: {
        amountMonthly: dto.amountMonthly,
        commissionPercent: dto.commissionPercent,
        revenueModelSent:
          dto.revenueModel !== undefined &&
          dto.revenueModel !== null &&
          String(dto.revenueModel).trim() !== '',
      },
    });
    if (noopError) throw new BadRequestException(noopError);
    // R4-D420: نتيجة 0/0 تسري مباشرة عند تاريخها بلا «موافق»
    // وبلا وقف — الإشعار إعلامي واحد عند الإنشاء (نمط تغييرات
    // الرسوم القائم: الإشعار الأول عند الإنشاء)، والتطبيق عند
    // السريان صامت بعلامة zeroFeeNotifiedAt. فحص D501 فوق يسبق
    // دائمًا: صفر-من-صفر/فارغ/مماثل مرفوض بلا أثر، و"" كالغياب
    // فلا تصفير صامت من حقول فاضية.
    const zeroFees = termsAreZero({ amountMonthly, commissionPercent });
    const p: PendingTerms = {
      kind: 'fee_change',
      amountMonthly,
      commissionPercent,
      revenueModel,
      effectiveDate,
      agreedAt: null,
      paidConfirmedAt: null,
      zeroFeeNotifiedAt: zeroFees ? new Date().toISOString() : null,
    };
    v.pendingTerms = p as unknown as Record<string, unknown>;
    v.termsAgreedAt = null;
    // P2-1: التاجر الشغال يفضل شغال بالرسوم القديمة لحد التاريخ؛
    // المعلّق أو الواقف أصلًا يفضل على حالته، والتجربة السارية
    // تكمل لنهايتها (كانت تنقلب active فورًا فتنتهي صامتًا وصف
    // صفرها في السجل يفضل ساريًا) — الرسوم تسري عند تاريخها أو
    // عند انتهاء التجربة أيهما يكمّل التدفق.
    await this.patchVendorFields(vendors, v, ['pendingTerms', 'termsAgreedAt']);
    if (zeroFees) {
      const today = dayStr(new Date())!;
      const startsToday = effectiveDate <= today;
      await this.notify(
        v.ownerId,
        'vendor_fee_change',
        startsToday ? 'رسوم نشاطك بقت صفر' : 'رسوم نشاطك هتبقى صفر',
        `حدّد المالك رسوم نشاط «${v.nameAr}» صفرًا — من غير اشتراك ولا عمولة — ${startsToday ? 'من النهاردة' : `وهتبتدي من ${effectiveDate}`}. مش محتاج تضغط «موافق» ولا تدفع حاجة، والرسوم دي هتسري مباشرة${v.activationState === 'active' ? ' ونشاطك مش هيقف بسببها' : ' وبوابة موافقة الشروط مش هتقف في طريق نشاطك'}.`,
        {
          vendorId: v.id,
          amountMonthly,
          commissionPercent,
          effectiveDate,
          senderName: 'مالك المنصة',
        },
        tx,
      );
      await this.notifyTeamPaymentsView(
        v,
        'vendor_fee_change',
        startsToday ? 'رسوم نشاطكم بقت صفر' : 'رسوم نشاطكم هتبقى صفر',
        `حدّد المالك رسوم نشاط «${v.nameAr}» صفرًا — من غير اشتراك ولا عمولة — ${startsToday ? 'من النهاردة' : `من ${effectiveDate}`}. هتسري مباشرة من غير موافقة ولا دفع.`,
        { vendorId: v.id, effectiveDate, senderName: 'مالك المنصة' },
        tx,
      );
    } else {
      await this.notify(
        v.ownerId,
        'vendor_fee_change',
        'رسوم جديدة لنشاطك — راجعها واضغط موافق',
        `حدّد المالك رسوم جديدة لنشاط «${v.nameAr}»: ${termsDetailsAr(p)}، وهتبتدي من ${effectiveDate}. اضغط «موافق»${amountMonthly > 0 ? ' وادفع الاشتراك وأرسل الإيصال قبل التاريخ ده' : ''} عشان نشاطك يكمل من غير وقف — لو ما كملتش لحد ${v.activationState === 'trial' ? 'نهاية فترة تجربتك' : effectiveDate} النشاط هيقف مؤقتًا لحد ما تكمل.`,
        {
          vendorId: v.id,
          amountMonthly,
          commissionPercent,
          effectiveDate,
          senderName: 'مالك المنصة',
        },
        tx,
      );
      await this.notifyTeamPaymentsView(
        v,
        'vendor_fee_change',
        'رسوم جديدة لنشاطكم',
        `حدّد المالك رسوم جديدة لنشاط «${v.nameAr}»: ${termsDetailsAr(p)} من ${effectiveDate} — مستنية موافقة صاحب النشاط.`,
        { vendorId: v.id, effectiveDate, senderName: 'مالك المنصة' },
        tx,
      );
    }
    await audit.save(
      audit.create({
        actorId: admin.id,
        action: 'vendor.fee_change_requested',
        resourceType: 'vendor',
        resourceId: v.id,
        details: { vendorId: v.id, ...p },
      }),
    );
    // تاريخ تنفيذ النهاردة: الانتقال الكسول يسري فورًا — وقف لو
    // ما كملش، أو تطبيق مباشر صامت لو الرسوم 0/0 (R4-D420).
    // (اتحاد agree: القراءة والانتقال والعرض على tx نفسها.)
    const fresh = await vendors.findOne({ where: { id: v.id } });
    if (fresh) await this.applyDueActivationTransition(fresh, undefined, tx);
    return this.vendorActivationView(v.id, undefined, tx);
  }

  /** بعد تأكيد دفع اشتراك («تم الاستلام»/كاش/تسجيل يدوي): لو
   *  التاجر كان معلّق/واقف على دفع، يتفعّل دلوقتي (وشهره المتدحرج
   *  اتكتب في الدفتر من مسار الدفع نفسه). رسوم مستقبلية مدفوعة
   *  بدري: تتسجل مدفوعة وتتطبق في تاريخها. */
  async onSubscriptionPaymentConfirmed(
    vendorId: string,
    actorId?: string,
  ): Promise<void> {
    // P1-3: نفس قفل شروط الموافقة/التجربة/تغيير الرسوم — تأكيد
    // دفع متزامن مع منح تجربة أو تغيير رسوم كان يحفظ صف التاجر
    // الكامل القديم فيمحو القرار الملتزم صامتًا.
    if (!UUID_RE.test(vendorId)) return;
    return this.withVendorTermsTx(vendorId, (tx) =>
      this.onSubscriptionPaymentConfirmedLocked(vendorId, actorId, tx),
    );
  }
  private async onSubscriptionPaymentConfirmedLocked(
    vendorId: string,
    actorId: string | undefined,
    tx: TermsTx,
  ): Promise<void> {
    const vendors = tx.mgr.getRepository(Vendor);
    const audit = tx.mgr.getRepository(AuditLog);
    const v = await vendors.findOne({ where: { id: vendorId } });
    if (!v) return;
    const p = normalizePendingTerms(v.pendingTerms);
    if (!p || p.amountMonthly <= 0) return;
    const today = dayStr(new Date())!;
    p.paidConfirmedAt = new Date().toISOString();
    if (!p.agreedAt) {
      p.agreedAt = p.paidConfirmedAt;
      v.termsAgreedAt = new Date();
    }
    // تحديث جزئي بس — لا حفظ صف كامل يسحق تجميدًا/حالة متزامنة.
    const patchVendor = async (patch: Record<string, unknown>) => {
      Object.assign(v, patch);
      if (typeof vendors.update === 'function') {
        await vendors.update({ id: v.id }, patch);
      } else {
        await vendors.save(v);
      }
    };
    if (p.kind === 'fee_change' && p.effectiveDate && today < p.effectiveDate) {
      await patchVendor({
        pendingTerms: { ...p },
        termsAgreedAt: v.termsAgreedAt ?? null,
        ...(v.activationState !== 'trial' ? { activationState: 'active' } : {}),
      });
      await this.notify(
        v.ownerId,
        'vendor_terms_agreed',
        'تم استلام دفع الرسوم الجديدة',
        `استلم المالك دفع اشتراك نشاط «${v.nameAr}» بالرسوم الجديدة (${termsDetailsAr(p)}) — هتبتدي من ${p.effectiveDate} ونشاطك شغال عادي.`,
        {
          vendorId: v.id,
          effectiveDate: p.effectiveDate,
          senderName: 'مالك المنصة',
        },
        tx,
      );
      await this.notifyTeamPaymentsView(
        v,
        'vendor_terms_agreed',
        'تم استلام دفع الرسوم الجديدة',
        `استلم المالك دفع اشتراك نشاط «${v.nameAr}» بالرسوم الجديدة — هتبتدي من ${p.effectiveDate}.`,
        {
          vendorId: v.id,
          effectiveDate: p.effectiveDate,
          senderName: 'مالك المنصة',
        },
        tx,
      );
      return;
    }
    if (p.kind === 'fee_change') await this.applyPendingTerms(v, p, tx);
    await this.resetSubscriptionStartOnFirstActivation(
      v.id,
      p.kind,
      tx,
      p.since,
    );
    const wasBlocked = !activationPowersOn(
      v.activationState,
      v.trialEndsAt,
      today,
    );
    await patchVendor({
      activationState: 'active',
      pendingTerms: null,
      trialEndsAt: null,
      termsAgreedAt: v.termsAgreedAt ?? null,
    });
    if (
      wasBlocked &&
      activationPowersOn(v.activationState, v.trialEndsAt, today, v.status)
    ) {
      await this.notify(
        v.ownerId,
        'vendor_activated',
        'تم الموافقة على كونك تاجر — حسابك اتفعّل',
        `استلم المالك دفع اشتراك نشاط «${v.nameAr}» وصلاحيات التاجر اتفعّلت كاملة.`,
        { vendorId: v.id, senderName: 'مالك المنصة' },
        tx,
      );
      await this.notifyTeamPaymentsView(
        v,
        'vendor_activated',
        'اتفعّل نشاطكم',
        `استلم المالك دفع اشتراك نشاط «${v.nameAr}» والنشاط بقى شغال بصلاحيات كاملة.`,
        { vendorId: v.id, senderName: 'مالك المنصة' },
        tx,
      );
    }
    await audit.save(
      audit.create({
        actorId,
        action: 'vendor.activated_by_payment',
        resourceType: 'vendor',
        resourceId: v.id,
        details: { vendorId: v.id, pendingTerms: p },
      }),
    );
  }

  /** سويب التفعيل اليومي: تجارب خلصت ورسوم جه تاريخها — نفس
   *  الانتقال الكسول، بس استباقيًا عشان الإشعار يوصل في يومه. */
  async runActivationSweep(todayOverride?: string) {
    const vendors = await this.vendors.find();
    let transitioned = 0;
    for (const v of vendors) {
      if (
        v.activationState === 'active' &&
        !normalizePendingTerms(v.pendingTerms)
      )
        continue;
      const before = v.activationState;
      const after = await this.applyDueActivationTransition(v, todayOverride);
      if (
        after.activationState !== before ||
        (before === 'active' && !after.pendingTerms)
      )
        transitioned++;
    }
    return { transitioned };
  }

  /** بوابة صلاحيات التاجر: قبل الموافقة/الدفع (أو بعد وقف
   *  التجربة/الرسوم) مفيش صلاحيات تاجر — 403 برسالة مصرية.
   *  تُستدعى من إنشاء منتج/إعلان/مورد وطلبات العملاء وتأكيد
   *  الدفع. المالك مستثنى عند المستدعي. */
  async assertVendorActivated(vendorId: string): Promise<void> {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    let v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    v = await this.applyDueActivationTransition(v);
    const today = dayStr(new Date())!;
    if (
      activationPowersOn(
        v.activationState,
        v.trialEndsAt,
        today,
        v.status,
        normalizePendingTerms(v.pendingTerms),
      )
    )
      return; // R4-D424
    // R3-D133: الموقوف صلاحياته مقفولة فعلًا — بنفس عقد 400
    // القائم في مسارات الطلب/المنتج (R4-D502: الرسالة عربية).
    if (v.status === 'suspended')
      throw new BadRequestException(
        'النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي',
      );
    if (v.status === 'rejected') {
      throw new ForbiddenException(
        `نشاط «${v.nameAr}» مرفوض — مفيش صلاحيات تاجر لنشاط مرفوض.`,
      );
    }
    // «pending» يعدّي هنا لعقد تجهيز الكتالوج قبل الاعتماد
    // (R21 D1) — بوابة حالة التفعيل تحت هي الحكم له.
    const p = normalizePendingTerms(v.pendingTerms);
    // R4-D420: صفر مستقبلي على نشاط واقف — لا موافقة مطلوبة،
    // التفعيل عند تاريخ السريان مباشرة (المستحق اتطبق فوق).
    const msg =
      p?.kind === 'fee_change' && termsAreZero(p)
        ? `نشاط «${v.nameAr}» واقف مؤقتًا — رسومه هتبقى صفر من ${p.effectiveDate ?? ''} وهيتفعّل وقتها مباشرة من غير موافقة ولا دفع.`
        : v.activationState === 'pending_agreement'
          ? `راجع شروط نشاط «${v.nameAr}» (${p ? termsDetailsAr(p) : ''}) واضغط «موافق» الأول — قبل الموافقة مفيش صلاحيات تاجر.`
          : v.activationState === 'pending_payment'
            ? `وافقت على الشروط — ادفع اشتراك نشاط «${v.nameAr}» (${p?.amountMonthly ?? ''} جنيه) وأرسل الإيصال، وبعد ما المالك يضغط «تم الاستلام» صلاحياتك تتفعّل.`
            : `نشاط «${v.nameAr}» واقف مؤقتًا — كمّل الموافقة على الشروط (${p ? termsDetailsAr(p) : ''})${p && p.amountMonthly > 0 ? ' وادفع الاشتراك' : ''} عشان يرجع يشتغل.`;
    throw new ForbiddenException(msg);
  }

  /** توافق خلفي: نفس بوابة التفعيل (الاسم القديم لبوابة النشر). */
  async assertFirstSubscriptionPaid(vendorId: string): Promise<void> {
    return this.assertVendorActivated(vendorId);
  }

  async firstSubscriptionGate(vendorId: string) {
    const view = await this.vendorActivationView(vendorId);
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    const s = v ? await this.subscriptionSummary(v, null, null) : null;
    return {
      vendorId,
      blocked: view.blocked,
      reason: view.blocked ? view.activationState : null,
      amountMonthly:
        s?.amountMonthly ?? view.pendingTerms?.amountMonthly ?? null,
      revenueModel: s?.revenueModel ?? 'subscription',
      firstSubscriptionPaid: !!s?.firstSubscriptionPaid,
      firstListingAllowed: false,
      activationState: view.activationState,
      trialEndsAt: view.trialEndsAt,
      pendingTerms: view.pendingTerms,
    };
  }

  /** Admin marks a subscription paid in CASH — one of the four real
   *  payment methods (cash, wallet, InstaPay, bank account). Cash is a
   *  first-class method, not a temporary path: marking cash-paid FULLY
   *  re-activates the vendor (D3 fix, 2026-11-28) — a suspended vendor
   *  used to stay suspended here because only the subscription row was
   *  cleared while vendors.status stayed 'suspended', so ordering stayed
   *  blocked with no way to clear it.
   *  R35 (S-D6) — the old version paid exactly ONE month (the current
   *  one, at the current price), was repeatable with no guard (a
   *  double-tap recorded the same month twice), and never advanced
   *  endsAt. Now: `months` (default 1, max 24) settles the EARLIEST
   *  unpaid months first (oldest arrears first, then prepay into
   *  future months); `periods` (explicit ['YYYY-MM', ...]) settles
   *  exactly those months and 409s when one is already paid; each
   *  settled month is priced from the plan price in effect DURING
   *  that month (D-17); `amount`, when given, must equal the settled
   *  months' total exactly (a partial month is not a thing — the
   *  caller passes `months` instead); endsAt advances to the end of
   *  the last settled month (never earlier than the end of the
   *  current calendar month, D-06/D-16). */
  async markCashPaid(
    id: string,
    admin: AuthedUser,
    opts: {
      months?: number;
      periods?: string[];
      amount?: number;
      method?: string;
      idempotencyKey?: string;
    } = {},
  ) {
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R3 F1a — serialised with receipt confirms for the same vendor
    // (a manual cash-paid racing a receipt confirm must not buy the
    // same month twice; the already-settled logic then decides).
    const pre = UUID_RE.test(id)
      ? await this.subs.findOne({ where: { id } })
      : null;
    const keys = pre ? [`sub-pay:${pre.vendorId}`] : [`sub-pay-sub:${id}`];
    return runReceiptSerialized(keys, () =>
      this.withVendorMoneyLock(pre ? `sub-pay:${pre.vendorId}` : null, () =>
        this.markCashPaidLocked(id, admin, opts),
      ),
    );
  }
  private async markCashPaidLocked(
    id: string,
    admin: AuthedUser,
    opts: {
      months?: number;
      periods?: string[];
      amount?: number;
      method?: string;
      idempotencyKey?: string;
    } = {},
  ) {
    // R35 (D-65) — marking a subscription paid is a money setter:
    // only the DB-role owner (Ahmed-alone; route guard alone is not
    // the check).
    await this.assertOwner(admin, 'subscriptions.manage');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الاشتراك غير موجود');
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('الاشتراك غير موجود');
    // R45 (owner-options G3-1): a cancelled (terminated) subscription
    // takes no more payments — the owner creates a NEW subscription
    // instead of reviving a terminated one.
    if (s.status === 'cancelled')
      throw new ConflictException(
        'الاشتراك ده ملغي — اعمل اشتراك جديد بدلًا منه',
      );
    const method = opts.method ?? 'cash';
    if (!['cash', 'wallet', 'instapay', 'bank_transfer'].includes(method)) {
      throw new BadRequestException(
        'طريقة الدفع لازم تكون واحدة من: كاش أو محفظة أو إنستاباي أو تحويل بنكي',
      );
    }
    const v = await this.vendors.findOne({ where: { id: s.vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    await assertNotSelfDealing(this.ds, admin, v.ownerId);
    const priorCash = await this.priorIdempotentAudit(
      'subscription.cash_paid',
      opts.idempotencyKey,
      {
        vendorId: s.vendorId,
        method,
        ...(opts.periods?.length
          ? { periods: [...new Set(opts.periods)] }
          : {}),
        // Phase4 money2: a reused key for a DIFFERENT months/amount
        // intent must not silently replay (OFF-13/14 scope) — the
        // second legitimate payment was suppressed behind success.
        ...(!opts.periods?.length && opts.months !== undefined
          ? { monthsCount: opts.months }
          : {}),
        ...(opts.amount !== undefined ? { amount: Number(opts.amount) } : {}),
      },
      admin.id,
    );
    if (priorCash && priorCash.details?.vendorId === s.vendorId) {
      return { ...s, settled: [], totalAmount: 0, idempotentReplay: true };
    }
    const plan = await this.plans.findOne({ where: { id: s.planId } });
    const planPrice = Number(plan?.priceMonthly ?? 0);
    // Finance audit #22: no subscription payment for commission-only
    // / zero-price vendors (invented money).
    if (v.revenueModel === 'commission' || planPrice <= 0) {
      throw new BadRequestException(
        'النشاط ده مفيش عليه اشتراك يتدفع (عمولة بس أو رسوم صفر)',
      );
    }
    const now = new Date();
    const curMonth = monthKey(now);
    // Ledger truth for this vendor: which months are already paid
    // (periodStart month first — a payment settling an old month
    // credits THAT month — paidAt only as a legacy fallback).
    const summary = await this.subscriptionSummary(v, null, null);
    const paidMonths: string[] = summary.paidMonths ?? [];
    const paidSet = new Set(paidMonths);
    const firstMonth: string | null = summary.startsAt
      ? String(summary.startsAt).slice(0, 7)
      : (paidMonths[0] ?? null);
    const history = plan
      ? await this.priceHistory.find({ where: { planId: plan.id } })
      : [];
    const historyByPlan = new Map<string, PlanPriceHistory[]>(
      plan ? [[plan.id, history]] : [],
    );
    // سعر الشهر الصريح من متأخرات الملخص المجمّدة أولًا (سجل
    // الشروط: تغيير رسوم لا يعيد تسعير شهر قديم، وشهر تجربة/
    // عمولة-فقط صفر) — وسعر الخطة التاريخي للشهور المستقبلية
    // المدفوعة مقدمًا بس.
    const owedByMonthMap = new Map<string, number>(
      (summary.owedByMonth ?? []).map(
        (r) => [r.month, Number(r.amount)] as [string, number],
      ),
    );
    const priceFor = (mm: string) =>
      owedByMonthMap.has(mm)
        ? owedByMonthMap.get(mm)!
        : plan
          ? this.priceAtMonthFor(plan.id, mm, planPrice, historyByPlan)
          : 0;
    // النموذج المتدحرج (أحمد 2026-12-09): المسار الافتراضي (months=N
    // بلا periods صريحة) يشتري N نوافذ متدحرجة متتالية من الآن (أو من
    // نهاية التغطية الحالية إن كانت أبعد — الدفع المبكر يمدّد) — كل
    // نافذة شهر تقويمي بسعر الخطة الحالي (النوافذ ليست شهورًا تقويمية،
    // فأسعارها التاريخية لا تنطبق). أما periods الصريحة (YYYY-MM)
    // فتبقى أداة المالك اليدوية لتسوية شهور تقويمية بعينها (متأخرات
    // قديمة) بأسعارها التاريخية — مع 409 للشهر المدفوع أصلًا.
    // `settled` يبقي شكله {month, amount} للتوافق، ويضيف periodStart/
    // periodEnd (تواريخ النافذة الفعلية).
    let settled: {
      month: string;
      amount: number;
      periodStart: string;
      periodEnd: string;
    }[];
    let explicit = false;
    if (opts.periods && opts.periods.length) {
      explicit = true;
      const months = [...new Set(opts.periods.map((p) => String(p).trim()))];
      for (const mm of months) {
        // Subs-wallet adv5 P2-11: 2026-13 matched the shape regex
        // and monthBoundsOf rolled it into Jan 2027 — a payment
        // tagged to a month that does not exist.
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mm))
          throw new BadRequestException(
            `فترة غير صحيحة: ${mm} (المطلوب بصيغة YYYY-MM)`,
          );
        if (firstMonth && mm < firstMonth)
          throw new BadRequestException(
            `الفترة ${mm} قبل بداية الاشتراك (بيبدأ ${firstMonth})`,
          );
        if (mm > shiftMonthKey(curMonth, 11))
          throw new BadRequestException(`الفترة ${mm} بعيدة أوي في المستقبل`);
      }
      const alreadyPaid = months.filter((mm) => paidSet.has(mm));
      if (alreadyPaid.length) {
        throw new ConflictException(
          `الشهور دي مدفوعة أصلًا: ${alreadyPaid.join('، ')} — ما اتسجلش حاجة`,
        );
      }
      // شهر ماضٍ/حالي استحقاقه صفر (تجربة/عمولة-فقط/رسوم صفر)
      // مش دين يتسدد — تسجيل دفعة له بيخترع مالًا.
      const zeroDue = months.filter(
        (mm) => mm <= curMonth && !owedByMonthMap.has(mm),
      );
      if (zeroDue.length) {
        throw new BadRequestException(
          `الشهور دي مفيش عليها اشتراك مستحق (تجربة أو رسوم صفر): ${zeroDue.join('، ')} — ما اتسجلش حاجة`,
        );
      }
      months.sort();
      settled = months.map((mm) => {
        const b = monthBoundsOf(mm);
        return {
          month: mm,
          amount: priceFor(mm),
          periodStart: b.first,
          // P2-5: حصري كالنوافذ المتدحرجة — آخر يوم في الشهر
          // مغطى، والدفعة التالية تبدأ من أول الشهر اللي بعده.
          periodEnd: addCalendarDays(b.last, 1),
        };
      });
    } else {
      const count = opts.months ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > 24) {
        throw new BadRequestException(
          'عدد الشهور لازم يكون عددًا صحيحًا بين 1 و24',
        );
      }
      const existingEnd = await this.currentPaidUntil(s.vendorId, s);
      // Finance audit #22: paying during trial must not burn free
      // trial days — the paid window starts after the trial ends.
      const trialEnd =
        v.activationState === 'trial' && v.trialEndsAt
          ? addCalendarDays(String(v.trialEndsAt).slice(0, 10), 1)
          : null;
      const base = rollingWindowStart(
        trialEnd && (!existingEnd || trialEnd > existingEnd)
          ? trialEnd
          : existingEnd,
        now,
      );
      settled = [];
      for (let i = 0; i < count; i++) {
        const first = addCalendarMonth(base, i);
        const last = addCalendarMonth(base, i + 1);
        settled.push({
          month: first.slice(0, 7),
          amount: planPrice,
          periodStart: first,
          periodEnd: last,
        });
      }
    }
    // Prio-money: piastre-exact totals (float reduce could drift a
    // piastre over 24 windows and the 0.009 tolerance hid it).
    const totalAmount = sumMoney(settled.map((r) => r.amount));
    if (
      opts.amount !== undefined &&
      compareMoney(opts.amount, totalAmount) !== 0
    ) {
      throw new BadRequestException(
        `المبلغ ${opts.amount} مش مطابق لمجموع الشهور المسددة ${totalAmount} ` +
          `(${settled.map((r) => `${r.month}: ${r.amount}`).join('، ')}). ابعت الشهور بدل مبلغ مخصص، أو ابعت المجموع بالضبط.`,
      );
    }
    // Race guard: a ledger row for the same window may have landed
    // after the summary was read — never record the same window twice.
    // المسار الصريح يُقاس بشهره التقويمي (كما كان)؛ والمتدحرج بتاريخ
    // بداية نافذته بالذات (نافذتان في الشهر التقويمي نفسه مختلفتان).
    const existingRows = await this.payments.find({
      where: { vendorId: s.vendorId, kind: 'subscription' },
    });
    const paidStarts = new Set(
      existingRows
        .map((p) => (p.periodStart ? dayStr(p.periodStart) : null))
        .filter(Boolean),
    );
    const paidPeriodMonths = new Set(
      existingRows
        .map((p) => (p.periodStart ? dayStr(p.periodStart)?.slice(0, 7) : null))
        .filter(Boolean),
    );
    const fresh = settled.filter((r) =>
      explicit
        ? !paidPeriodMonths.has(r.month)
        : !paidStarts.has(r.periodStart),
    );
    // Subs-wallet adv5 P2-11: every window already in the ledger
    // = nothing to record. The old path still flipped the row
    // active, unsuspended the vendor and audited cash_paid 0.
    if (!fresh.length) {
      throw new ConflictException(
        'الشهور دي مسجلة مدفوعة أصلًا في الدفتر — ما اتسجلش حاجة',
      );
    }
    const paidAt = new Date();
    const freshTotal = sumMoney(fresh.map((r) => r.amount));
    s.status = 'active';
    s.paymentMethod = method;
    s.paidAt = paidAt;
    s.graceUntil = null;
    // endsAt: في المسار المتدحرج = نهاية آخر نافذة (بلا حد أدنى
    // «آخر الشهر الحالي» — ذلك كان منطقًا تقويميًا)؛ وفي المسار
    // الصريح = نهاية آخر شهر مسدَّد كما كان (R35 D-06/D-16).
    if (explicit) {
      const lastSettled = fresh.length ? fresh[fresh.length - 1].month : null;
      const endsCandidates = [s.endsAt, endOfCalendarMonth(now)];
      if (lastSettled)
        endsCandidates.push(
          addCalendarDays(monthBoundsOf(lastSettled).last, 1),
        );
      s.endsAt = endsCandidates.sort().reverse()[0];
    } else if (fresh.length) {
      s.endsAt = fresh[fresh.length - 1].periodEnd;
    }
    // Prio-money: every ledger window + subscription row + vendor
    // unsuspend + audit (idempotency record) in ONE transaction —
    // a crash mid-loop previously left some windows paid, the row
    // un-extended and no audit, so a same-key retry re-bought the
    // remaining windows as a second, separate payment.
    await this.moneyTx(async (em) => {
      for (const r of fresh) {
        await this.recordPayment(
          {
            vendorId: s.vendorId,
            subscriptionId: s.id,
            kind: 'subscription',
            amount: r.amount,
            method,
            paidAt,
            period: { first: r.periodStart, last: r.periodEnd },
          },
          em,
        );
      }
      await this.moneyRepo(em, Subscription, this.subs).save(s);
      // Clear the vendor-side suspension too — ordering is gated on
      // vendors.status, so leaving it 'suspended' kept the store blocked.
      // Fix round 6, I2 — EXCEPT when the owner switched the business off
      // himself (manuallySuspended): a payment records the money, but it
      // must NOT flip the activation toggle back on. The owner turns it
      // back on with PATCH /vendors/:id/active {active:true}.
      if (v.status === 'suspended' && !v.manuallySuspended) {
        v.status = 'approved';
        await this.moneyRepo(em, Vendor, this.vendors).save(v);
      }
      const audit = this.moneyRepo(em, AuditLog, this.audit);
      await audit.save(
        audit.create({
          actorId: admin.id,
          action: 'subscription.cash_paid',
          resourceType: 'subscription',
          resourceId: id,
          details: {
            vendorId: s.vendorId,
            periods: fresh.map((r) => r.month),
            monthsCount: explicit ? fresh.length : (opts.months ?? 1),
            totalAmount: freshTotal,
            method,
            idempotencyKey: opts.idempotencyKey ?? null,
          },
        }),
      );
    });
    // R35 (S11-D-06) — subscription payments were audit-only; the owner
    // is now notified too (standing order: owner notified of everything).
    // قاعدة «الصفر = سكوت» (أحمد 2026-12-09): دفعة بمبلغ 0 لا تُشعَر
    // بها أحدًا — إشعار «دُفع 0 جنيه» لا يُرسَل أبدًا.
    if (freshTotal > 0) {
      await this.notifyAdmins(
        'subscription',
        'تم دفع اشتراك نقدًا',
        `تم دفع اشتراك نشاط «${v?.nameAr ?? s.vendorId}» نقدًا — ${freshTotal} جنيه`,
        {
          subscriptionId: s.id,
          vendorId: s.vendorId,
          merchantName: v?.nameAr ?? null,
          amount: freshTotal,
        },
      );
      // R35 (N-D3): the VENDOR OWNER is told his cash payment was
      // recorded — mirroring the commission notice in
      // markCommissionCashPaid below.
      if (v) {
        // F32: via notify() — adds sender 'مالك المنصة' + best-effort push.
        await this.notify(
          v.ownerId,
          'subscription',
          'تم تسجيل دفع الاشتراك نقدًا',
          `سجّل المالك دفع اشتراك نشاط «${v.nameAr}» نقدًا — ${freshTotal} جنيه`,
          {
            subscriptionId: s.id,
            vendorId: s.vendorId,
            amount: freshTotal,
            senderName: 'مالك المنصة',
          },
        );
        await this.notifyTeamPaymentsView(
          v,
          'subscription',
          'تم تسجيل دفع الاشتراك نقدًا',
          `سجّل المالك دفع اشتراك نشاط «${v.nameAr}» نقدًا — ${freshTotal} جنيه`,
          {
            subscriptionId: s.id,
            vendorId: s.vendorId,
            amount: freshTotal,
            senderName: 'مالك المنصة',
          },
        );
      }
    }
    if (freshTotal > 0)
      await this.onSubscriptionPaymentConfirmed(s.vendorId, admin.id);
    return { ...s, settled: fresh, totalAmount: freshTotal };
  }

  /** النموذج المتدحرج (أحمد 2026-12-09): نهاية التغطية المدفوعة
   *  الحالية لتاجر — أبعد periodEnd في دفتر الاشتراك، أو endsAt
   *  الصف احتياطيًا (صفوف قديمة بلا periodEnd). null لمن لم يدفع
   *  أي اشتراك بعد. */
  private async currentPaidUntil(
    vendorId: string,
    sub: Subscription | null,
  ): Promise<string | null> {
    const rows = await this.payments.find({
      where: { vendorId, kind: 'subscription' },
    });
    let paidUntil: string | null = null;
    for (const p of rows) {
      const pe = p.periodEnd;
      const d = pe ? dayStr(pe) : null;
      if (d && (!paidUntil || d > paidUntil)) paidUntil = d;
    }
    if (!paidUntil && rows.length) {
      // Subs-wallet adv5 P1-6: same money-capped legacy fallback
      // as the summary (never endsAt alone).
      const paidMonths = rows.map((p) => {
        const ps = p.periodStart ? dayStr(p.periodStart) : null;
        return ps ? ps.slice(0, 7) : this.monthOf(new Date(p.paidAt));
      });
      paidUntil = legacyPaidUntil(
        paidMonths,
        sub?.endsAt ? dayStr(sub.endsAt) : null,
      );
    }
    // Money-adversarial-3 P1-4: after a card refund shrank
    // endsAt, the ledger's max periodEnd still names the
    // refunded window — stacking the next payment after it
    // would give the refunded coverage back for free.
    const hasRefund = rows.some((p) => Number(p.amount) < 0);
    const ends = sub?.endsAt ? dayStr(sub.endsAt) : null;
    if (hasRefund && ends && paidUntil && paidUntil > ends) paidUntil = ends;
    return paidUntil;
  }

  /** R35 (D-1) — ONE place that turns a subscription payment into
   *  money on the books: marks the subscription row paid, writes the
   *  ledger row (amount = the plan price), clears a payment suspension
   *  (unless the owner toggled the business off himself), writes the
   *  audit line and notifies the vendor. Used by
   *  recordSubscriptionPayment (owner records any of the four methods)
   *  and confirmSubscriptionReceipt (owner confirms a merchant's
   *  submitted receipt). The caller passes the audit action so the
   *  R18 backfill keeps reading 'subscription.cash_paid' for cash.
   *  NOTE (merge): markCashPaid does NOT delegate here — it keeps the
   *  multi-month settlement (explicit periods/months, price-history
   *  pricing, race guard) that this single-month helper cannot do. */
  private async finalizeSubscriptionPayment(
    s: Subscription,
    opts: {
      method: string;
      admin: AuthedUser;
      auditAction: string;
      auditDetails?: Record<string, unknown>;
      /** Finance audit #22: ledger amount = receipt amount when given. */
      amount?: number;
      /** Subs-wallet adv5 P1-7: claim this receipt INSIDE the
       *  finalize transaction (was: claim committed separately,
       *  a crash before finalize left a confirmed receipt with
       *  no ledger row and a 409 on retry). */
      claimReceipt?: SubscriptionPaymentReceipt;
      // دفع المستحقات: معرّف الإيصال المؤكد (إن وُجد) حتى يحمل إشعار
      // التاجر مرجع الإيصال نفسه.
      receiptId?: string;
    },
  ) {
    if (s.status === 'cancelled')
      throw new ConflictException(
        'الاشتراك ده ملغي — اعمل اشتراك جديد بدلًا منه',
      );
    const now = new Date();
    // النموذج المتدحرج (أحمد 2026-12-09): «تم الاستلام» تفعّل شهرًا
    // كاملًا من لحظة الضغطة هذه — لا من أول الشهر. الدفع المبكر
    // (قبل انتهاء الشهر الحالي) يمدّد بعد نهايته، فلا تضيع أيام
    // مدفوعة. النافذة تُكتب في الدفتر (periodStart/periodEnd) وفي
    // endsAt الصف — فهي مصدر paidUntil الوحيد بعدها.
    const existingEnd = await this.currentPaidUntil(s.vendorId, s);
    const vTrial = await this.vendors.findOne({ where: { id: s.vendorId } });
    const trialEnd =
      vTrial && vTrial.activationState === 'trial' && vTrial.trialEndsAt
        ? addCalendarDays(String(vTrial.trialEndsAt).slice(0, 10), 1)
        : null;
    const startDay = rollingWindowStart(
      trialEnd && (!existingEnd || trialEnd > existingEnd)
        ? trialEnd
        : existingEnd,
      now,
    );
    const endDay = rollingWindowEnd(startDay);
    // R18: ledger amount = receipt amount when given, else plan price.
    const plan = await this.plans.findOne({ where: { id: s.planId } });
    const amount =
      opts.amount != null
        ? Number(opts.amount)
        : Number(plan?.priceMonthly ?? 0);
    // Prio-money (zero = silence): a zero/negative amount must never
    // extend the subscription or notify — recordPayment would skip
    // the ledger row while the row still flipped active+extended,
    // inventing a paid month with no money behind it. Both callers
    // already guard > 0; this is the last door.
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException(
        'مفيش مبلغ اشتراك يتدفع — الرسوم صفر أو المبلغ غير صحيح',
      );
    }
    s.status = 'active';
    s.paymentMethod = opts.method;
    s.paidAt = now;
    s.graceUntil = null;
    s.endsAt = endDay;
    const v = await this.vendors.findOne({ where: { id: s.vendorId } });
    const actorName = await this.auditActorName(opts.admin.id);
    // Prio-money: subscription row + ledger + vendor unsuspend +
    // audit in ONE transaction (the row used to save BEFORE the
    // ledger, so a crash extended coverage with no money recorded
    // and the next payment extended again from the phantom end).
    await this.moneyTx(async (em) => {
      if (opts.claimReceipt) {
        await this.claimSubReceipt(
          opts.claimReceipt,
          'confirmed',
          { confirmedBy: opts.admin.id, confirmedAt: now },
          em,
        );
      }
      await this.moneyRepo(em, Subscription, this.subs).save(s);
      await this.recordPayment(
        {
          vendorId: s.vendorId,
          subscriptionId: s.id,
          kind: 'subscription',
          amount,
          method: opts.method,
          paidAt: now,
          period: { first: startDay, last: endDay },
        },
        em,
      );
      // Clear the vendor-side suspension too — ordering is gated on
      // vendors.status, so leaving it 'suspended' kept the store blocked.
      // Fix round 6, I2 — EXCEPT when the owner switched the business off
      // himself (manuallySuspended): a payment records the money, but it
      // must NOT flip the activation toggle back on. The owner turns it
      // back on with PATCH /vendors/:id/active {active:true}.
      if (v && v.status === 'suspended' && !v.manuallySuspended) {
        v.status = 'approved';
        await this.moneyRepo(em, Vendor, this.vendors).save(v);
      }
      const audit = this.moneyRepo(em, AuditLog, this.audit);
      await audit.save(
        audit.create({
          actorId: opts.admin.id,
          actorName,
          action: opts.auditAction,
          resourceType: 'subscription',
          resourceId: s.id,
          resourceName: v?.nameAr ?? null,
          details: {
            vendorId: s.vendorId,
            method: opts.method,
            periodStart: startDay,
            paidUntil: endDay,
            ...(opts.auditDetails ?? {}),
          },
        }),
      );
    });
    if (v) {
      // F32: via notify() — adds sender 'مالك المنصة' + best-effort push.
      await this.notify(
        v.ownerId,
        'subscription',
        'تم تسجيل دفعة اشتراكك',
        `سجّل المالك استلام اشتراك «${v.nameAr}» (${paymentMethodAr(opts.method)}) — حسابك نشط، واشتراكك شغال لحد ${endDay}.`,
        {
          vendorId: v.id,
          subscriptionId: s.id,
          method: opts.method,
          senderName: 'مالك المنصة',
          subscriptionReceiptId: opts.receiptId ?? null,
          paidUntil: endDay,
        },
      );
      await this.notifyTeamPaymentsView(
        v,
        'subscription',
        'تم تسجيل دفعة اشتراك نشاطكم',
        `سجّل المالك استلام اشتراك «${v.nameAr}» (${paymentMethodAr(opts.method)}) — الاشتراك شغال لحد ${endDay}.`,
        {
          vendorId: v.id,
          subscriptionId: s.id,
          method: opts.method,
          senderName: 'مالك المنصة',
          paidUntil: endDay,
        },
      );
    }
    // تدفق التفعيل: «تم الاستلام» دي هي اللي بتفعّل التاجر المعلّق.
    await this.onSubscriptionPaymentConfirmed(s.vendorId, opts.admin.id);
    return s;
  }

  /** R35 (D-1) — the owner records a subscription payment himself in
   *  ANY of the four methods (he received it: cash in hand, or a wallet
   *  / InstaPay / bank transfer he verified). Mirrors
   *  markCommissionCashPaid: same allow-list, same ledger + audit +
   *  vendor notification. Amount is always the plan price — never a
   *  typed amount — so the ledger can never disagree with the plan. */
  async recordSubscriptionPayment(
    id: string,
    admin: AuthedUser,
    dto: RecordSubscriptionPaymentDto,
  ) {
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    const pre = UUID_RE.test(id)
      ? await this.subs.findOne({ where: { id } })
      : null;
    const keys = pre ? [`sub-pay:${pre.vendorId}`] : [`sub-pay-sub:${id}`];
    return runReceiptSerialized(keys, () =>
      this.withVendorMoneyLock(pre ? `sub-pay:${pre.vendorId}` : null, () =>
        this.recordSubscriptionPaymentLocked(id, admin, dto),
      ),
    );
  }
  private async recordSubscriptionPaymentLocked(
    id: string,
    admin: AuthedUser,
    dto: RecordSubscriptionPaymentDto,
  ) {
    // Security finish-32 (2026-12-08) — R35 (D-65): recording a
    // subscription paid is a money setter (ledger row + status active
    // + suspension cleared): only the DB-role owner. The route guard
    // alone (`subscriptions.manage`) is grantable to a staff role, and
    // every sibling money setter in this family (markCashPaid,
    // markCommissionCashPaid, extendGrace, suspendVendor, reactivate)
    // already re-checks the DB role — this one did not.
    await this.assertOwner(admin, 'subscriptions.manage');
    const method = dto?.method ?? 'cash';
    if (!(SUBSCRIPTION_PAYMENT_METHODS as readonly string[]).includes(method)) {
      throw new BadRequestException(
        'طريقة الدفع لازم تكون واحدة من: كاش أو محفظة أو إنستاباي أو تحويل بنكي',
      );
    }
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الاشتراك غير موجود');
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('الاشتراك غير موجود');
    // Ultimate-business audit: cancelled is terminal (markCashPaid /
    // extendGrace already 409) — this door revived it to active.
    if (s.status === 'cancelled')
      throw new ConflictException(
        'الاشتراك ده ملغي — اعمل اشتراك جديد بدلًا منه',
      );
    const priorRec = await this.priorIdempotentAudit(
      'subscription.paid',
      dto?.idempotencyKey,
      {
        vendorId: s.vendorId,
        method,
        resourceId: s.id,
        receiptNumber: dto?.receiptNumber ?? null,
      },
      admin.id,
    );
    if (priorRec && priorRec.details?.vendorId === s.vendorId) return s;
    // Money-adversarial-3 P2-3 / adv4 P2-4: the idempotency key
    // is optional in the DTO, so a double-submit WITHOUT one
    // bought two windows. Without a key, an identical recording
    // (same subscription + method + actor + receipt number)
    // inside 10 minutes is indistinguishable from a double
    // submit — but silently replaying it SWALLOWED a deliberate
    // second window (arrears + renewal, cash in hand). It now
    // refuses explicitly: a deliberate second window sends a
    // fresh idempotency key or a receipt number. Targeted query
    // by vendorId detail, never a full audit scan.
    if (!String(dto?.idempotencyKey ?? '').trim()) {
      const recent: AuditLike[] = await auditRowsByDetail(
        this.audit as never,
        'subscription.paid',
        'vendorId',
        s.vendorId,
      ).catch(() => []);
      const receiptNumber = String(dto?.receiptNumber ?? '').trim();
      const dup = recent.find(
        (a) =>
          a.resourceId === s.id &&
          a.actorId === admin.id &&
          (a.details as { method?: string } | null)?.method === method &&
          String(
            (a.details as { receiptNumber?: string } | null)?.receiptNumber ??
              '',
          ).trim() === receiptNumber &&
          a.createdAt &&
          Date.now() - new Date(a.createdAt).getTime() < 10 * 60 * 1000,
      );
      if (dup)
        throw new ConflictException(
          'اتسجلت دفعة اشتراك لنفس النشاط بنفس الطريقة من دقائق — لو دي دفعة تانية مقصودة (متأخرات أو تجديد) ابعتها بمفتاح منع تكرار جديد أو برقم إيصال، عشان ما تتسجلش مرتين بالغلط ولا تضيع دفعة حقيقية',
        );
    }
    const vElig = await this.vendors.findOne({ where: { id: s.vendorId } });
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    if (vElig) await assertNotSelfDealing(this.ds, admin, vElig.ownerId);
    if (vElig && vElig.revenueModel === 'commission') {
      throw new BadRequestException(
        'النشاط ده عمولة بس — مفيش اشتراك يتسجل له دفع',
      );
    }
    const plan = await this.plans.findOne({ where: { id: s.planId } });
    const amountMonthly = Number(plan?.priceMonthly ?? 0);
    if (!amountMonthly || amountMonthly <= 0) {
      throw new BadRequestException('الاشتراك ده ملوش مبلغ شهري يتسجل له دفع');
    }
    // Money-adversarial-2 P2: NO calendar-month block here. The
    // rolling model buys a window from current coverage end, so
    // paying twice in one calendar month legitimately buys two
    // windows (early renewal / arrears catch-up) — the old
    // paidAt-month check trapped manual recording until next
    // month. Double-submit protection is the idempotency key
    // above + the per-vendor money lock on this path.
    return this.finalizeSubscriptionPayment(s, {
      method,
      admin,
      auditAction: 'subscription.paid',
      auditDetails: {
        receiptNumber: dto?.receiptNumber ?? null,
        idempotencyKey: dto?.idempotencyKey ?? null,
      },
    });
  } /** Merchant -> Ahmed COMMISSION paid in CASH (D8c). There is no
   *  gateway and no separate commission ledger table — the payment is
   *  recorded as an audit entry (the owner's record of receipt) plus a
   *  notification to the vendor. Method is always cash; wallet/InstaPay/
   *  bank transfers are recorded the same way by the owner with the
   *  matching method name. */
  async markCommissionCashPaid(
    vendorId: string,
    admin: AuthedUser,
    amount: number,
    method = 'cash',
    idempotencyKey?: string,
  ) {
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R3-D129 — the owed-cap check + ledger write + statement apply
    // are one serialised unit per vendor (concurrent cash-paid used
    // to pass the cap twice and double-record the payment).
    return runReceiptSerialized([`commission-pay:${vendorId}`], () =>
      this.withVendorMoneyLock(`commission-pay:${vendorId}`, () =>
        this.markCommissionCashPaidLocked(
          vendorId,
          admin,
          amount,
          method,
          idempotencyKey,
        ),
      ),
    );
  }
  private async markCommissionCashPaidLocked(
    vendorId: string,
    admin: AuthedUser,
    rawAmount: number,
    method = 'cash',
    idempotencyKey?: string,
  ) {
    // R35 (D-65) — see markCashPaid.
    await this.assertOwner(admin, 'subscriptions.manage');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    // Phase4 money: piastre-exact validation BEFORE vendor lookup and
    // self-dealing guard (dd3ba84-line 35761ae) — sub-piastre is 400
    // regardless of who asks.
    const amount = Number(rawAmount);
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
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    await assertNotSelfDealing(this.ds, admin, v.ownerId);
    const allowed = ['cash', 'wallet', 'instapay', 'bank_transfer'];
    if (!allowed.includes(method))
      throw new BadRequestException(
        'طريقة الدفع لازم تكون واحدة من: كاش أو محفظة أو إنستاباي أو تحويل بنكي',
      );
    // R65 — cap the recorded payment at what the vendor actually
    // owes: recording more than the accrued commission would invent
    // a negative debt (the summary floors owed at 0, so the surplus
    // would vanish from every view). A subscription-only vendor owes
    // 0 commission, so any amount 400s here. All four methods share
    // this cap — the method only names how the money arrived.
    const priorComm = await this.priorIdempotentAudit(
      'commission.cash_paid',
      idempotencyKey,
      {
        vendorId,
        amount,
        method,
      },
      admin.id,
    );
    if (priorComm && priorComm.details?.vendorId === vendorId) {
      return {
        vendorId,
        amount: Number(priorComm.details?.amount ?? amount),
        method,
        paidAt: priorComm.createdAt,
        commissionPercent: Number(v.commissionPercent),
        revenueModel: v.revenueModel ?? 'subscription',
        idempotentReplay: true,
      };
    }
    const summary = await this.subscriptionSummary(v, null, null);
    const owed = round2(Number(summary.commissionOwed ?? 0));
    if (amount > owed) {
      throw new BadRequestException(
        `المبلغ ${amount} أكبر من العمولة المستحقة (${owed})`,
      );
    }
    const paidAt = new Date();
    // Prio-money: ledger + statement apply + audit (the idempotency
    // record) commit or roll back together — a crash mid-tail can
    // no longer leave a ledger row whose same-key retry records a
    // second payment, nor statements paid with no ledger row.
    await this.moneyTx(async (em) => {
      // R18: the commission payment ALSO goes to the ledger (it used
      // to exist only as an audit line).
      await this.recordPayment(
        {
          vendorId,
          kind: 'commission',
          amount,
          method,
          paidAt,
        },
        em,
      );
      // كشف العمولة الشهري (أحمد 2026-12-09): الدفعة المسجلة تُخصم
      // من أقدم الكشوف المعلّقة أولًا (كما في تأكيد الإيصال أعلاه).
      await this.applyCommissionPaymentToStatements(vendorId, amount, em);
      const audit = this.moneyRepo(em, AuditLog, this.audit);
      await audit.save(
        audit.create({
          actorId: admin.id,
          action: 'commission.cash_paid',
          resourceType: 'vendor',
          resourceId: vendorId,
          details: {
            vendorId,
            amount,
            method,
            paidAt: paidAt.toISOString(),
            commissionPercent: Number(v.commissionPercent),
            idempotencyKey: idempotencyKey ?? null,
          },
        }),
      );
    });
    // Unfreeze reads the committed ledger (deferred from the
    // statement apply when it ran inside the money transaction).
    try {
      await this.maybeUnfreezeAfterCommissionPayment(vendorId);
    } catch {
      /* الدفعة اتسجلت — الفك اليدوي موجود */
    }
    // F32: via notify() — adds sender + best-effort push.
    await this.notify(
      v.ownerId,
      'commission',
      'تم تسجيل دفعة العمولة',
      `سجّل المالك استلام عمولة ${amount} جنيه (${paymentMethodAr(method)}) من نشاط «${v.nameAr}»`,
      { vendorId, amount, method, senderName: 'مالك المنصة' },
    );
    await this.notifyTeamPaymentsView(
      v,
      'commission',
      'تم تسجيل دفعة العمولة',
      `سجّل المالك استلام عمولة ${amount} جنيه (${paymentMethodAr(method)}) من نشاط «${v.nameAr}»`,
      { vendorId, amount, method, senderName: 'مالك المنصة' },
    );
    // R35 (S11-D-06) — commission payments were audit + vendor-notice
    // only; the owner (who records the receipt) gets the bell record too.
    await this.notifyAdmins(
      'subscription',
      'تم دفع عمولة نقدًا',
      `تم دفع عمولة ${amount} جنيه (${paymentMethodAr(method)}) من نشاط «${v.nameAr}»`,
      { vendorId, merchantName: v.nameAr, amount, method },
    );
    return {
      vendorId,
      amount,
      method,
      paidAt,
      commissionPercent: Number(v.commissionPercent),
      revenueModel: v.revenueModel ?? 'subscription',
    };
  }

  // ── كشف العمولة الشهري + التصعيد (أحمد 2026-12-09: توضيح ثانٍ
  // ومصفوفة الدفع الكاملة أ/ب/ج) ──────────────────────────────
  // «العمولة بتكون آخر كل شهر»: في آخر كل شهر (تشغيل المهمة
  // اليومية في أول يوم من الشهر التالي، أو زر المالك اليدوي) يُنشأ
  // لكل تاجر عليه عمولة مستحقة كشفٌ بالشهر المنتهي والمبلغ المستحق
  // لحظتها (الرصيد المستحق كاملًا: المتراكم ناقص المدفوع)، ويُشعَر
  // به التاجر. قاعدة «الصفر = سكوت»: عمولة 0 = لا كشف ولا إشعار.
  // الكشف معلّق حتى يدفع التاجر (إيصال + «تم الاستلام» من المالك،
  // كالاشتراك)؛ كل دفعة عمولة مؤكدة تُخصم من أقدم الكشوف أولًا.
  // تأخير العمولة (الحالة ج): تذكيرات للتاجر لمدة أسبوع بعد الكشف،
  // ثم تصعيد بإشعار للمالك أو المفوَّض (قرار بشري — بلا إيقاف
  // تلقائي أبدًا: العمولة لا توقف ولا تبوّب النشر).
  /** مفتاح إعداد المفوَّض لقرارات مدفوعات التجار (AppConfig). */
  static readonly COMMISSION_DELEGATE_KEY = 'commission_escalation_delegate';
  /** R4-D423 — علامة آخر فترة عمولة اتسوّت (AppConfig {period}):
   *  بيها أي تشغيل يومي بعد فوات يوم 1 يعوّض الفترة السابقة مرة
   *  واحدة، وبعدها يسكت — لا كشف مكرر ولا وسم فترة خاطئ. */
  static readonly COMMISSION_SETTLEMENT_PERIOD_KEY =
    'commission_settlement_last_period';

  /** خصم دفعة عمولة مؤكدة من كشوف التاجر المعلّقة — الأقدم أولًا.
   *  يُستدعى من كل مسار يكتب دفعة عمولة في الدفتر (تأكيد إيصال
   *  عمولة، تسجيل كاش). يرجع ما طُبّق على كل كشف. */
  async applyCommissionPaymentToStatements(
    vendorId: string,
    amount: number,
    em?: EntityManager | null,
  ): Promise<{ statementId: string; applied: number; status: string }[]> {
    // R3-D129 — read-then-save lost updates under concurrency (two
    // commission payments for one vendor both read the same
    // paidAmount; the second save overwrote the first, so a paid
    // statement stayed pending). Serialised per vendor, and each
    // statement move is a conditional claim on the paidAmount it
    // read (retry on a fresh row) as the multi-instance backstop.
    // Prio-money: with `em` the statement moves join the caller's
    // money transaction (ledger + statements + audit commit or roll
    // back together); the unfreeze check then runs after commit in
    // the caller, since it must read the committed ledger.
    return runReceiptSerialized([`commission-apply:${vendorId}`], () =>
      this.applyCommissionPaymentToStatementsLocked(vendorId, amount, em),
    );
  }
  private async applyCommissionPaymentToStatementsLocked(
    vendorId: string,
    amount: number,
    em?: EntityManager | null,
  ): Promise<{ statementId: string; applied: number; status: string }[]> {
    if (!amount || amount <= 0) return [];
    const statements = this.moneyRepo(
      em ?? null,
      CommissionStatement,
      this.commissionStatements,
    );
    const open = await statements.find({
      where: { vendorId, status: In(['pending', 'partial']) },
      order: { createdAt: 'ASC' },
    });
    let remaining = round2(amount);
    const applied: { statementId: string; applied: number; status: string }[] =
      [];
    for (const initial of open) {
      if (remaining <= 0.009) break;
      let st = initial;
      for (let attempt = 0; attempt < 5 && remaining > 0.009; attempt++) {
        const due = round2(Number(st.amount) - Number(st.paidAmount));
        if (due <= 0.009) break;
        const take = Math.min(due, remaining);
        const newPaid = round2(Number(st.paidAmount) + take);
        const newStatus =
          newPaid + 0.009 >= Number(st.amount) ? 'paid' : 'partial';
        const claim = await statements.update(
          {
            id: st.id,
            paidAmount: st.paidAmount,
            status: In(['pending', 'partial']),
          },
          { paidAmount: newPaid, status: newStatus },
        );
        if (claim.affected) {
          applied.push({
            statementId: st.id,
            applied: round2(take),
            status: newStatus,
          });
          remaining = round2(remaining - take);
          break;
        }
        const fresh = await statements.findOne({ where: { id: st.id } });
        if (!fresh || fresh.status === 'paid') break;
        st = fresh;
      }
    }
    // فك التجميد عند الدفع (أحمد 2026-12-11): كل مسارات دفع
    // العمولة المؤكدة (إيصال/كاش) تعدي من هنا، فالفك التلقائي
    // هنا يغطيها كلها. فشله لا يلغي الدفعة المسجلة خلاص.
    // Inside a caller money transaction the ledger row is not yet
    // committed, so the unfreeze read would see stale owed — the
    // caller runs it after commit instead.
    if (!em) {
      try {
        await this.maybeUnfreezeAfterCommissionPayment(vendorId);
      } catch (e) {
        console.error(
          '[commission-unfreeze] auto-unfreeze failed after statement apply',
          vendorId,
          e,
        );
      }
    }
    return applied;
  }

  /** R4-D423 — تقدّم علامة آخر فترة مسوّاة (لا ترجع لورا أبدًا:
   *  تشغيل يدوي لفترة أقدم لا يلغي تسوية فترة أحدث). فشل الكتابة
   *  لا يُبتلع: بيرمي، فالتشغيل يبان فاشلًا في تقرير المهمة
   *  اليومية (أو للمالك في الزر اليدوي) والتشغيل اللي بعده
   *  يعيد المرور بأمان — الموجود يُتخطى بالفحص الفريد
   *  (vendorId, period) والعلامة تُكتب عند الاكتمال. الاستثناء
   *  الوحيد: سباق تشغيلين متزامنين على إنشاء صف العلامة (قيد
   *  key الفريد) — لو الفائز كتب فترة >= المطلوبة فده نجاح. */
  private async markCommissionPeriodSettled(period: string): Promise<void> {
    const row = await this.config.findOne({
      where: { key: PeopleService.COMMISSION_SETTLEMENT_PERIOD_KEY },
    });
    const cur = (row?.value as { period?: unknown } | null)?.period;
    if (typeof cur === 'string' && cur >= period) return;
    try {
      // نسخة لا تعديل الصف نفسه: لو الحفظ فشل، إعادة القراءة في
      // catch لازم تشوف القيمة القديمة لا المعدّلة في الذاكرة.
      if (row) {
        await this.config.save({ ...row, value: { period } });
      } else {
        await this.config.save(
          this.config.create({
            key: PeopleService.COMMISSION_SETTLEMENT_PERIOD_KEY,
            value: { period },
          }),
        );
      }
    } catch (e) {
      const fresh = await this.config
        .findOne({
          where: { key: PeopleService.COMMISSION_SETTLEMENT_PERIOD_KEY },
        })
        .catch(() => null);
      const freshPeriod = (fresh?.value as { period?: unknown } | null)?.period;
      if (typeof freshPeriod === 'string' && freshPeriod >= period) return;
      throw e;
    }
  }

  /** تسوية الكشوف المفتوحة على المستحق الحقيقي (إصلاح فلوس
   *  2026-12-11): استرداد معتمد بعد إنشاء الكشف بيقلّل العمولة
   *  المتراكمة، فمتبقي الكشف كان يفضل رصيدًا وهميًا أكبر من
   *  المستحق — ما يقدرش التاجر يسدده (سقف الدفع عند المستحق)
   *  ويفضل مطاردًا بالتذكير/التصعيد/التجميد. هنا متبقي الكشوف
   *  المفتوحة يُخفَّض لحد المستحق الحالي (من أحدث كشف أولًا —
   *  reconcileOpenStatements). تُستدعى: أول كل تسوية شهرية
   *  (حتى لو الفترة مسوّاة)، وعند اعتماد استرداد، وعند قراءة
   *  كشوف تاجر. بلا vendorId = كل تاجر له كشف مفتوح. */
  async reconcileCommissionStatements(
    vendorId?: string,
  ): Promise<{ vendors: number; adjusted: number }> {
    const open = await this.commissionStatements.find({
      where: vendorId
        ? { vendorId, status: In(['pending', 'partial']) }
        : { status: In(['pending', 'partial']) },
    });
    if (!open.length) return { vendors: 0, adjusted: 0 };
    const vendorIds = [...new Set(open.map((st) => st.vendorId))];
    const vendors = await this.vendors.find({
      where: vendorIds.map((id) => ({ id })),
    });
    const rows = await this.subscriptionSummariesBatch(vendors, null, null);
    const owedByVendor = new Map(
      rows.map((r) => [r.vendorId, round2(Number(r.commissionOwed ?? 0))]),
    );
    let adjusted = 0;
    for (const vid of vendorIds) {
      if (!owedByVendor.has(vid)) continue; // نشاط محذوف — كشفه يتيم لا يُلمس
      const mine = open.filter((st) => st.vendorId === vid);
      const changes = reconcileOpenStatements(
        mine.map((st) => ({
          id: st.id,
          period: st.period,
          amount: Number(st.amount),
          paidAmount: Number(st.paidAmount),
          status: st.status,
        })),
        owedByVendor.get(vid)!,
      );
      for (const ch of changes) {
        // مطالبة مشروطة بالمبلغ المقروء — دفعة متزامنة غيّرت
        // الكشف تُلغي التسوية دي والتشغيل اللي بعده يعيدها.
        const before = mine.find((st) => st.id === ch.id)!;
        const claim = await this.commissionStatements.update(
          { id: ch.id, amount: before.amount, paidAmount: before.paidAmount },
          {
            amount: ch.amount,
            status: ch.status as CommissionStatement['status'],
          },
        );
        if (claim.affected) {
          adjusted++;
          await this.audit
            .save(
              this.audit.create({
                action: 'commission.statement_reconciled',
                resourceType: 'commission_statement',
                resourceId: ch.id,
                details: {
                  vendorId: vid,
                  period: before.period,
                  fromAmount: Number(before.amount),
                  toAmount: ch.amount,
                  paidAmount: ch.paidAmount,
                  status: ch.status,
                  reason:
                    'المستحق الحقيقي قلّ بعد الكشف (استرداد معتمد) — المتبقي الوهمي اتشال',
                },
              }),
            )
            .catch(() => undefined);
        }
      }
      if (changes.length) {
        try {
          await this.maybeUnfreezeAfterCommissionPayment(vid);
        } catch {
          /* الفك اليدوي موجود */
        }
      }
    }
    return { vendors: vendorIds.length, adjusted };
  }

  /** تسوية عمولة شهر واحد ('YYYY-MM' — افتراضيًا الشهر المنتهي):
   *  كشف + إشعار لكل تاجر عليه عمولة مستحقة > 0. كشف موجود لنفس
   *  التاجر والشهر يُتخطى (إعادة التشغيل آمنة). عمولة 0 = سكوت
   *  (لا كشف ولا إشعار). تُستدعى من المهمة اليومية كل يوم
   *  (R4-D423: بلا فترة صريحة تسوّي الفترة السابقة إن لم تُسوَّ
   *  بعد — تعويض فوات يوم 1 واستئناف فشل منتصف التسوية — وإلا
   *  ترجع alreadySettled بلا أي أثر) ومن زر المالك اليدوي (فترة
   *  صريحة = تشغيل مقصود دايمًا، حتى قبل تهيئة العلامة). */
  async runMonthlyCommissionSettlement(
    periodYm?: string,
    actorId?: string | null,
  ) {
    // P2-2: فترة صريحة لازم تكون شهرًا حقيقيًا — '2026-13' كانت
    // تعدي بالـregex وتتكشف كشوف بفترة مستحيلة.
    if (periodYm && !/^\d{4}-(0[1-9]|1[0-2])$/.test(periodYm)) {
      throw new BadRequestException(
        'فترة تسوية العمولة لازم تكون شهرًا حقيقيًا بصيغة YYYY-MM',
      );
    }
    const explicitPeriod = !!periodYm;
    const period = explicitPeriod
      ? periodYm
      : shiftMonthKey(monthKey(new Date()), -1);
    // تسوية الكشوف المفتوحة أولًا دائمًا — حتى لو الفترة مسوّاة
    // أصلًا، استرداد بعد الكشف ما يسيبش رصيدًا وهميًا لليوم اللي
    // بعده (المهمة اليومية بتنادي التسوية كل يوم).
    await this.reconcileCommissionStatements().catch(() => undefined);
    if (!explicitPeriod) {
      // قراءة العلامة لو فشلت ترمي (لا تتحول لـ«مفيش علامة»):
      // اعتبار فشل قراءة عابر تهيئةً كان هيعلّم الفترة مسوّاة
      // ويضيّع تسوية مستحقة. المهمة اليومية تسجل الخطأ وتعوّض
      // التشغيل اللي بعده.
      const markerRow = await this.config.findOne({
        where: { key: PeopleService.COMMISSION_SETTLEMENT_PERIOD_KEY },
      });
      const lastSettled = (markerRow?.value as { period?: unknown } | null)
        ?.period;
      if (typeof lastSettled !== 'string' || !lastSettled) {
        // أول تشغيل قبل العلامة (نشر منتصف الشهر، أو علامة
        // تالفة): هيّئ العلامة = الفترة السابقة واتخطى التعويض
        // المرة دي — سواء وُجدت كشوف للفترة (تسوية يوم 1 بالكود
        // القديم، قد تكون جزئية ولا يمكن تمييزها) أو لا. المستحق
        // التراكمي لحظتها قد يشمل كسب الشهر الحالي غير المستحق
        // بعد؛ كشفه موسومًا بالفترة السابقة يوسم فترة خاطئة
        // ويبدأ ساعة تذكير/تصعيد الـ7 أيام قبل الاستحقاق. اللي
        // يضيع تعويض شهر النشر بس (سلوك الكود القديم) وزر
        // المالك اليدوي بفترة صريحة موجود له. من الشهر اللي
        // بعده العلامة موجودة فالتعويض/الاستئناف يشتغل طبيعي.
        await this.markCommissionPeriodSettled(period);
        return {
          period,
          created: 0,
          notified: 0,
          skippedZero: 0,
          skippedExisting: 0,
          statements: [] as Record<string, unknown>[],
          alreadySettled: true,
          markerInitialized: true,
        };
      }
      const due = commissionSettlementDuePeriod(
        dayStr(new Date())!,
        lastSettled,
      );
      if (!due) {
        return {
          period,
          created: 0,
          notified: 0,
          skippedZero: 0,
          skippedExisting: 0,
          statements: [] as Record<string, unknown>[],
          alreadySettled: true,
        };
      }
      // علامة أقدم من الفترة السابقة = تسوية مستحقة لم تكتمل
      // (فات يوم 1، أو فشل/انهيار منتصف حلقة تشغيل سابق بعد
      // كشف تاجر أو أكثر وقبل كتابة العلامة): كمّل الحلقة
      // كلها — لا اختصار «أي كشف موجود = الفترة مسوّاة» (كان
      // بيعلّم ويسكت فباقي التجار ما ياخدوش كشف الفترة أبدًا).
      // الموجود يُتخطى بالفحص الفريد (vendorId, period) جوه
      // معاملة القفل الاستشاري، والعلامة تُكتب بعد اكتمال
      // الحلقة بس (أسفل).
    }
    const vendors = await this.vendors.find({ order: { createdAt: 'ASC' } });
    const rows = await this.subscriptionSummariesBatch(vendors, null, null);
    let created = 0;
    let notified = 0;
    let skippedZero = 0;
    let skippedExisting = 0;
    const statements: Record<string, unknown>[] = [];
    for (let i = 0; i < vendors.length; i++) {
      const v = vendors[i];
      const row = rows[i];
      if (!row) continue;
      if (v.status === 'pending' || v.status === 'rejected') continue;
      // لا بوابة نموذج حالي: عمولة كسبها قبل تبديله لاشتراك-فقط
      // لسه مستحقة وتتكشف (إصلاح فلوس — التبديل للأمام بس).
      const owedTotal = round2(Number(row.commissionOwed ?? 0));
      // المتراكم حتى نهاية فترة الكشف بس — كسب شهور بعدها
      // (الشهر الحالي عند تعويض/تشغيل متأخر) مش من الكشف ده.
      const byMonth: Record<string, number> =
        row.commissionAccruedByMonth ?? {};
      const monthKeys = Object.keys(byMonth);
      const accruedThroughPeriod = monthKeys.length
        ? round2(
            monthKeys
              .filter((mk) => mk <= period)
              .reduce((sum, mk) => sum + Number(byMonth[mk] || 0), 0),
          )
        : round2(
            Number(
              row.commissionAccrued ??
                owedTotal + Number(row.commissionPaid ?? 0),
            ),
          );
      const commissionPaidTotal = round2(Number(row.commissionPaid ?? 0));
      // R3-D122/D205: تشغيلان متزامنان (زر المالك + المهمة اليومية،
      // أو نقرتان) كانا يمرّان معًا من فحص «موجود؟» فيصطدم الخاسر
      // بقيد (vendorId, period) الفريد ويرجع 500 duplicate-key —
      // وتشغيلان لفترتين مختلفتين كانا سيكشفان نفس المستحق مرتين
      // لأن كلًّا منهما حسب «غير المُكشَّف» قبل إدراج الآخر. الآن
      // حساب غير-المُكشَّف + فحص الموجود + الإدراج داخل معاملة
      // واحدة تحت قفل استشاري لكل تاجر: المتزامنون يتسلسلون،
      // والخاسر يرى كشف الفائز فيُتخطى بنفس دلالة إعادة التشغيل
      // المتتالية الموثقة («كشف موجود يُتخطى»): لا كشف ثانٍ، لا
      // إشعار ثانٍ، لا تدقيق ثانٍ، ولا 500 — الفائز وحده يُشعِر
      // (الإشعار بعد commit). و23505 حزام أخير يُترجم لتخطٍّ أيضًا.
      let outcome:
        | { kind: 'created'; st: CommissionStatement; owed: number }
        | { kind: 'zero' }
        | { kind: 'existing' };
      try {
        outcome = await this.ds.transaction(async (tx) => {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            `commission-statement:${v.id}`,
          ]);
          // تدقيق التقارير المالية (2026-12-10): الكشف الجديد بالمبلغ
          // غير المُكشَّف بعد بس — المستحق الكلي ناقص متبقي الكشوف
          // المفتوحة. قبل كده كل شهر كان بيكشف الرصيد كله من جديد،
          // فمجموع متبقي الكشوف يبقى ضعف المستحق لو شهر اتأخر دفعه.
          const openSt = await tx.find(CommissionStatement, {
            where: { vendorId: v.id, status: In(['pending', 'partial']) },
          });
          // تسوية داخل نفس القفل: متبقي الكشوف لا يتجاوز
          // المستحق الحقيقي (استرداد بعد كشف سابق).
          const adjustments = reconcileOpenStatements(
            openSt.map((s2) => ({
              id: s2.id,
              period: s2.period,
              amount: Number(s2.amount),
              paidAmount: Number(s2.paidAmount),
              status: s2.status,
            })),
            owedTotal,
          );
          for (const adj of adjustments) {
            await tx.update(
              CommissionStatement,
              { id: adj.id },
              {
                amount: adj.amount,
                status: adj.status as CommissionStatement['status'],
              },
            );
            const local = openSt.find((s2) => s2.id === adj.id);
            if (local) {
              local.amount = adj.amount;
              local.status = adj.status as CommissionStatement['status'];
            }
          }
          const alreadyStatemented = round2(
            openSt
              .filter(
                (s2) => s2.status === 'pending' || s2.status === 'partial',
              )
              .reduce(
                (a, s2) =>
                  a + Math.max(0, Number(s2.amount) - Number(s2.paidAmount)),
                0,
              ),
          );
          // مبلغ الكشف مربوط بفترته: متراكم حتى نهايتها ناقص
          // المدفوع ومتبقي الكشوف المفتوحة — لا كسب شهر لاحق.
          const owed = commissionStatementAmountForPeriod({
            accruedThroughPeriod,
            commissionPaidTotal,
            openStatementRemaining: alreadyStatemented,
          });
          // قاعدة «الصفر = سكوت»: عمولة صفر = لا كشف ولا إشعار خالص.
          if (owed <= 0) return { kind: 'zero' as const };
          const existing = await tx.findOne(CommissionStatement, {
            where: { vendorId: v.id, period },
          });
          if (existing) return { kind: 'existing' as const };
          const st = await tx.save(
            tx.create(CommissionStatement, {
              vendorId: v.id,
              period,
              amount: owed,
              paidAmount: 0,
              status: 'pending',
            }),
          );
          return { kind: 'created' as const, st, owed };
        });
      } catch (e) {
        if ((e as { code?: string })?.code === '23505') {
          skippedExisting++;
          continue;
        }
        throw e;
      }
      if (outcome.kind === 'zero') {
        skippedZero++;
        continue;
      }
      if (outcome.kind === 'existing') {
        skippedExisting++;
        continue;
      }
      const { st, owed } = outcome;
      created++;
      statements.push({
        id: st.id,
        vendorId: v.id,
        period,
        amount: owed,
        status: 'pending',
      });
      await this.audit.save(
        this.audit.create({
          actorId: actorId ?? undefined,
          action: 'commission.statement_created',
          resourceType: 'commission_statement',
          resourceId: st.id,
          resourceName: v.nameAr,
          details: { vendorId: v.id, period, amount: owed },
        }),
      );
      // F32: via notify() — adds sender 'مالك المنصة' + best-effort push.
      await this.notify(
        v.ownerId,
        'commission_monthly_due',
        `كشف عمولة شهر ${period}`,
        `عمولتك عن شهر ${period} مستحقة: ${owed} جنيه لنشاط «${v.nameAr}» — ادفعها بأي من الطرق الأربع وأرسل الإيصال (رقم أو صورة) من تبويب «العمولة»، وسيؤكد المالك الاستلام.`,
        {
          vendorId: v.id,
          statementId: st.id,
          period,
          amount: owed,
          senderName: 'مالك المنصة',
        },
      );
      await this.notifyTeamPaymentsView(
        v,
        'commission_monthly_due',
        `كشف عمولة شهر ${period}`,
        `عمولة شهر ${period} مستحقة: ${owed} جنيه لنشاط «${v.nameAr}».`,
        {
          vendorId: v.id,
          statementId: st.id,
          period,
          amount: owed,
          senderName: 'مالك المنصة',
        },
      );
      notified++;
    }
    // R4-D423: علّم الفترة مسوّاة بعد اكتمال الحلقة بس (حتى لو
    // الكل صفر — الصفر سكوت، والتعويض ما يعيدش المحاولة كل يوم
    // فيوسّم أرباح الشهر الحالي بالفترة السابقة). فشل قبل هنا
    // (أو في كتابة العلامة نفسها، وهي لا تُبتلع) يسيب العلامة
    // قديمة فالتشغيل اليومي اللي بعده يستأنف الحلقة كلها:
    // الموجود يُتخطى بالفحص الفريد (vendorId, period) والباقي
    // يُكشَف، بلا ازدواج.
    // تشغيل يدوي لفترة الشهر الحالي/المستقبل لا يقدّم العلامة:
    // تعويض الفترة السابقة يفضل مستحقًا لتشغيله هو.
    if (period <= shiftMonthKey(monthKey(new Date()), -1)) {
      await this.markCommissionPeriodSettled(period);
    }
    return {
      period,
      created,
      notified,
      skippedZero,
      skippedExisting,
      statements,
      alreadySettled: false,
    };
  }

  /** قائمة كشوف عمولة تاجر (الأحدث أولًا) — المالك أو صاحب النشاط. */
  async listCommissionStatements(user: AuthedUser, vendorId: string) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const me = await this.users.findOne({ where: { id: user.id } });
    if (me?.role !== 'admin' && v.ownerId !== user.id) {
      // فكرة 1: موظف payments.view يقرأ كشوف عمولة نشاطه (إشعاراتها
      // بتوصله أصلًا) — نفس قاعدة دفتر الاشتراك، وبوابات المدد
      // والخيارات المؤقتة سارية (منع/تعطيل يكسب). وموظف المنصة
      // الممنوح subscriptions.manage صراحةً يقرأها تفويضًا.
      const teamRow = await this.team.findOne({
        where: { vendorId, userId: user.id },
      });
      const teamOk =
        (await teamRowGrantsWithToggles(this.ds, teamRow, 'payments.view')) ||
        (await teamRowGrantsWithToggles(
          this.ds,
          teamRow,
          'subscriptions.view',
        ));
      if (!teamOk) {
        await assertOwnerOrGrantedForVendor(this.ds, user, vendorId, [
          'subscriptions.manage',
        ]);
      }
    }
    // تسوية قبل العرض: استرداد بعد الكشف ما يسيبش متبقيًا
    // وهميًا قدام التاجر/المالك (إصلاح فلوس 2026-12-11).
    await this.reconcileCommissionStatements(vendorId).catch(() => undefined);
    const rows = await this.commissionStatements.find({
      where: { vendorId },
      order: { createdAt: 'DESC' },
    });
    // مهلة كل كشف وحالة تأخره (أحمد 2026-12-11) — الواجهة تعرض
    // «المهلة لحد كذا» وزر التمديد/التجميد على أساسها.
    const today = dayStr(new Date())!;
    return rows.map((st) => ({
      ...st,
      dueOn: commissionStatementDueOn(dayStr(st.createdAt)!, st.extendedUntil),
      late:
        st.status !== 'paid' &&
        isCommissionStatementLate(
          today,
          dayStr(st.createdAt)!,
          st.extendedUntil,
        ),
      activityFrozen: !!v.activityFrozen,
    }));
  }

  /** المفوَّض لقرارات مدفوعات التجار (تصعيد تأخير العمولة): يحدده
   *  المالك من لوحته (إعداد صغير في AppConfig). بلا مفوَّض — أو إن
   *  كان المفوَّض محذوفًا/موقوفًا — يعود التصعيد للمالك نفسه. */
  async getCommissionEscalationDelegate() {
    const row = await this.config.findOne({
      where: { key: PeopleService.COMMISSION_DELEGATE_KEY },
    });
    const userId = (row?.value as { userId?: unknown } | null)?.userId;
    if (typeof userId !== 'string' || !userId)
      return { userId: null, user: null };
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) return { userId, user: null };
    return {
      userId,
      user: { id: u.id, fullName: u.fullName, phone: u.phone, role: u.role },
    };
  }
  async setCommissionEscalationDelegate(
    admin: AuthedUser,
    dto: { userId?: string | null },
  ) {
    await this.assertOwner(admin, 'subscriptions.manage');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    const userId = typeof dto?.userId === 'string' ? dto.userId.trim() : '';
    await assertNotSelfDealing(this.ds, admin, userId || null);
    if (userId) {
      if (!UUID_RE.test(userId))
        throw new BadRequestException('معرّف المستخدم غير صحيح');
      const u = await this.users.findOne({ where: { id: userId } });
      if (!u) throw new BadRequestException('المستخدم غير موجود');
    }
    const row = await this.config.findOne({
      where: { key: PeopleService.COMMISSION_DELEGATE_KEY },
    });
    const value = userId ? { userId } : {};
    if (row) {
      row.value = value;
      await this.config.save(row);
    } else
      await this.config.save(
        this.config.create({
          key: PeopleService.COMMISSION_DELEGATE_KEY,
          value,
        }),
      );
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'commission.escalation_delegate_set',
        resourceType: 'app_config',
        resourceId: PeopleService.COMMISSION_DELEGATE_KEY,
        details: { userId: userId || null },
      }),
    );
    return this.getCommissionEscalationDelegate();
  }
  /** هدف إشعار التصعيد: المفوَّض إن وُجد وكان نشطًا، وإلا null
   *  فيُشعَر المالكون (notifyAdmins) — «لأحمد أو للمفوَّض له». */
  private async commissionEscalationTarget(): Promise<string | null> {
    const d = await this.getCommissionEscalationDelegate();
    if (!d.userId || !d.user) return null;
    const u = await this.users.findOne({ where: { id: d.userId } });
    if (!u || u.status !== 'active') return null;
    return d.userId;
  }

  /** الموظفون أصحاب صلاحية التواصل مع التاجر وفريقه لمطالبتهم
   *  بالعمولة (أحمد 2026-12-11): كل مستخدم نشط دوره المخصص يحمل
   *  subscriptions.manage (وسجل موظفه نشط إن وُجد — نفس قاعدة
   *  effectivePermissions: الموقوف/المنتهي صلاحياته واقفة)، زائد
   *  المفوَّض المضبوط من اللوحة. المالكون برّه القائمة (بيوصلهم
   *  إشعارهم بصفتهم أحمد)، وصاحب النشاط نفسه برّه (مايطالبش نفسه). */
  private async commissionContactEmployeeIds(
    excludeUserId?: string,
  ): Promise<string[]> {
    const ids = new Set<string>();
    const roles = await this.ds.getRepository(RoleEntity).find();
    const roleIds = roles
      .filter(
        (r) =>
          Array.isArray(r.permissions) &&
          r.permissions.includes(COMMISSION_CONTACT_PERMISSION),
      )
      .map((r) => r.id);
    if (roleIds.length) {
      const holders = await this.users.find({
        where: { customRoleId: In(roleIds), status: 'active' },
      });
      for (const u of holders) {
        if (u.role === 'admin') continue;
        const emp = await this.ds
          .getRepository(Employee)
          .findOne({ where: { userId: u.id } });
        if (emp && emp.accountStatus !== 'active') continue;
        ids.add(u.id);
      }
    }
    const delegate = await this.commissionEscalationTarget();
    if (delegate) {
      const du = await this.users.findOne({ where: { id: delegate } });
      if (du && du.role !== 'admin') ids.add(delegate);
    }
    if (excludeUserId) ids.delete(excludeUserId);
    return [...ids];
  }

  /** سويب تذكيرات/تصعيد تأخير العمولة (الحالة ج + قاعدة أحمد
   *  2026-12-11): يُستدعى من المهمة اليومية كل يوم، ومن زر المالك
   *  اليدوي (يقبل تاريخًا صريحًا للاختبار والتشغيل اليدوي —
   *  افتراضيًا اليوم). لكل كشف معلّق:
   *  - لسه في المهلة (أسبوع بعد الكشف، أو لحد extendedUntil بعد
   *    تمديد): تذكير يومي واحد للتاجر (بلا تكرار في اليوم).
   *  - عدّى المهلة ولم يُصعَّد بعد: إشعار تأخر لأحمد (المالكون)
   *    وللموظف صاحب صلاحية التواصل مع التاجر وفريقه معًا
   *    لمطالبتهم بالعمولة، ويُعلَّم escalatedAt. لا تجميد تلقائي —
   *    التجميد بزر أحمد/صاحب الصلاحية بس.
   *  الكشف «المعلّق» هنا = المتبقي منه > 0 (pending أو partial). */
  async runCommissionReminderSweep(todayStr?: string) {
    // R3-D129 — concurrent sweeps (daily job + owner button) both
    // passed the check-then-notify gates and duplicated reminders /
    // escalations. One sweep at a time in-process; the per-statement
    // claims below are the multi-instance backstop.
    return runReceiptSerialized(['commission-reminder-sweep'], () =>
      this.runCommissionReminderSweepLocked(todayStr),
    );
  }
  private async runCommissionReminderSweepLocked(todayStr?: string) {
    const today =
      todayStr && /^\d{4}-\d{2}-\d{2}$/.test(todayStr)
        ? todayStr
        : dayStr(new Date())!;
    // تسوية قبل أي تذكير/تصعيد: رصيد وهمي بعد استرداد ما
    // يطاردش التاجر (إصلاح فلوس 2026-12-11).
    await this.reconcileCommissionStatements().catch(() => undefined);
    const open = await this.commissionStatements.find({
      where: { status: In(['pending', 'partial']) },
      order: { createdAt: 'ASC' },
    });
    let reminded = 0;
    let escalated = 0;
    let skipped = 0;
    const remindedStatements: string[] = [];
    const escalatedStatements: string[] = [];
    const startOfDay = new Date(today + 'T00:00:00');
    for (const st of open) {
      const remaining = round2(Number(st.amount) - Number(st.paidAmount));
      if (remaining <= 0.009) {
        skipped++;
        continue;
      }
      const v = await this.vendors.findOne({ where: { id: st.vendorId } });
      if (!v) {
        skipped++;
        continue;
      }
      const createdDay = dayStr(st.createdAt)!;
      // مهلة الكشف: أسبوع بعد الإنشاء، أو المهلة الممدودة
      // (extendedUntil) لو أحمد/صاحب الصلاحية مدّد — التأخر يبدأ
      // من اليوم اللي بعد آخر يوم مهلة (أحمد 2026-12-11).
      const dueOn = commissionStatementDueOn(createdDay, st.extendedUntil);
      const late = isCommissionStatementLate(
        today,
        createdDay,
        st.extendedUntil,
      );
      if (!late) {
        // تذكير يومي واحد لكل كشف (بلا تكرار في اليوم نفسه).
        const recent = await this.notifications
          .createQueryBuilder('n')
          .where('n."userId" = :userId', { userId: v.ownerId })
          .andWhere('n.type = :type', { type: 'commission_due_reminder' })
          .andWhere('n."createdAt" >= :since', { since: startOfDay })
          .getMany();
        if (recent.some((n) => n.data?.statementId === st.id)) {
          skipped++;
          continue;
        }
        // R3-D129 — claim today's reminder slot on the statement row
        // itself (only while money is still due): one winner notifies.
        const [claimedRows]: [{ id: string }[], number] = await this.ds.query(
          `UPDATE commission_statements SET "lastRemindedOn" = $2
           WHERE id = $1 AND status IN ('pending', 'partial')
             AND "paidAmount" < amount
             AND ("lastRemindedOn" IS NULL OR "lastRemindedOn" < $2)
           RETURNING id`,
          [st.id, today],
        );
        if (!claimedRows?.length) {
          skipped++;
          continue;
        }
        await this.notify(
          v.ownerId,
          'commission_due_reminder',
          `تذكير: عمولة شهر ${st.period} مستحقة`,
          `عمولة نشاط «${v.nameAr}» عن شهر ${st.period} لسه مستحقة: ${remaining} جنيه — ادفعها وأرسل الإيصال من تبويب «العمولة» قبل انتهاء مهلتك (${dueOn}).`,
          {
            vendorId: v.id,
            statementId: st.id,
            period: st.period,
            amount: remaining,
            dueOn,
            senderName: 'مالك المنصة',
          },
        );
        await this.notifyTeamPaymentsView(
          v,
          'commission_due_reminder',
          `تذكير: عمولة شهر ${st.period} مستحقة`,
          `عمولة نشاط «${v.nameAr}» عن شهر ${st.period} لسه مستحقة: ${remaining} جنيه.`,
          {
            vendorId: v.id,
            statementId: st.id,
            period: st.period,
            amount: remaining,
            senderName: 'مالك المنصة',
          },
        );
        reminded++;
        remindedStatements.push(st.id);
      } else if (!st.escalatedAt) {
        // R3-D129 — claim the escalation BEFORE notifying (only
        // while money is still due): exactly one escalation notice.
        const [escRows]: [{ id: string }[], number] = await this.ds.query(
          `UPDATE commission_statements SET "escalatedAt" = now()
           WHERE id = $1 AND "escalatedAt" IS NULL
             AND status IN ('pending', 'partial') AND "paidAmount" < amount
           RETURNING id`,
          [st.id],
        );
        if (!escRows?.length) {
          skipped++;
          continue;
        }
        st.escalatedAt = new Date();
        // تأخر العمولة (أحمد 2026-12-11): إشعار لأحمد (المالكون)
        // وللموظف صاحب صلاحية التواصل مع التاجر وفريقه معًا
        // لمطالبتهم بالعمولة — مش واحد بدل التاني. الموظف يقدر
        // يمدد المهلة أو يجمّد النشاط من لوحته؛ لا تجميد تلقائي.
        const employeeIds = await this.commissionContactEmployeeIds(v.ownerId);
        const daysLate = calendarDayDiff(dueOn, today);
        const lateBody = `تاجر نشاط «${v.nameAr}» تأخر ${daysLate} ${daysLate === 1 ? 'يوم' : 'أيام'} عن دفع عمولة شهر ${st.period} (${remaining} جنيه) بعد انتهاء مهلته (${dueOn}) — تواصل مع التاجر وفريقه وطالبه بالعمولة، أو مدّد مهلته، أو جمّد النشاط من زر «تجميد النشاط».`;
        const lateData = {
          vendorId: v.id,
          statementId: st.id,
          period: st.period,
          amount: remaining,
          daysLate,
          dueOn,
          senderName: 'مالك المنصة',
        };
        await this.notifyAdmins(
          'commission_late_escalation',
          `تأخير عمولة — مطالبة مطلوبة`,
          lateBody,
          lateData,
        );
        for (const employeeId of employeeIds) {
          await this.notify(
            employeeId,
            'commission_late_escalation',
            `تأخير عمولة — طالب التاجر وفريقه`,
            lateBody,
            lateData,
          );
        }
        await this.audit.save(
          this.audit.create({
            action: 'commission.late_escalated',
            resourceType: 'commission_statement',
            resourceId: st.id,
            resourceName: v.nameAr,
            details: {
              vendorId: v.id,
              period: st.period,
              amount: remaining,
              daysLate,
              dueOn,
              escalatedTo: 'owner+commission-contact-employees',
              employeeIds,
            },
          }),
        );
        escalated++;
        escalatedStatements.push(st.id);
      } else {
        skipped++;
      }
    }
    return {
      date: today,
      reminded,
      escalated,
      skipped,
      remindedStatements,
      escalatedStatements,
    };
  }

  /** تمديد مهلة تاجر متأخر/مستحق العمولة (أحمد 2026-12-11): أحمد
   *  أو الموظف صاحب صلاحية التواصل (subscriptions.manage) يمدد —
   *  {days: 1..90} تُضاف لآخر مهلة قائمة (أو لليوم لو عدّت)، أو
   *  {until: 'YYYY-MM-DD'} تاريخ صريح بعد المهلة الحالية. التمديد
   *  يسري على كل كشوف التاجر المفتوحة (أو كشف بعينه بـstatementId)،
   *  ويصفّر escalatedAt فيتصعّد التأخر من جديد لو عدّت المهلة
   *  الجديدة بلا دفع. التاجر وفريقه المالي يصلهم إشعار بالمهلة
   *  الجديدة. التمديد لا يفك تجميدًا قائمًا — الفك بالدفع أو يدويًا. */
  async extendCommissionDeadline(
    actor: AuthedUser,
    vendorId: string,
    dto: { days?: unknown; until?: unknown; statementId?: string },
  ) {
    await this.assertOwner(actor, COMMISSION_CONTACT_PERMISSION);
    await assertStepUpFor(this.ds, actor.id, actor.sid ?? null); // P2-6: زي أخواته من أزرار المال
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    await assertNotSelfDealing(this.ds, actor, v.ownerId);
    const today = dayStr(new Date())!;
    let open = await this.commissionStatements.find({
      where: { vendorId, status: In(['pending', 'partial']) },
      order: { createdAt: 'ASC' },
    });
    open = open.filter(
      (st) => round2(Number(st.amount) - Number(st.paidAmount)) > 0.009,
    );
    if (dto?.statementId) {
      if (!UUID_RE.test(dto.statementId))
        throw new NotFoundException('كشف العمولة غير موجود');
      open = open.filter((st) => st.id === dto.statementId);
      if (!open.length)
        throw new NotFoundException('كشف العمولة غير موجود أو مسدد خلاص');
    }
    if (!open.length) {
      throw new BadRequestException(
        'مفيش عمولة مفتوحة على النشاط ده عشان تتمدد مهلتها',
      );
    }
    // P2-6: تحقق من كل الكشوف الأول — خطأ عند كشف لاحق كان
    // يسيب تمديدًا جزئيًا بلا تدقيق/إشعار. وبعدين معاملة واحدة
    // بتحديثات مشروطة بالمبلغ/المدفوع المقروءين: دفعة عمولة
    // متزامنة لا تُسحق (paidAmount/status ما يرجعوش لورا).
    const plan: { st: CommissionStatement; dueOn: string }[] = [];
    for (const st of open) {
      const currentDueOn = commissionStatementDueOn(
        dayStr(st.createdAt)!,
        st.extendedUntil,
      );
      const dueOn = extendedDueOn({
        today,
        currentDueOn,
        days: dto?.days,
        until: dto?.until,
      });
      if (!dueOn) {
        throw new BadRequestException(
          'حدد التمديد بأيام (من 1 لـ90) أو بتاريخ مهلة جديد بعد المهلة الحالية',
        );
      }
      plan.push({ st, dueOn });
    }
    const extended = plan.map(({ st, dueOn }) => ({
      statementId: st.id,
      period: st.period,
      dueOn,
    }));
    const lastDueOn = extended
      .map((e) => e.dueOn)
      .sort()
      .slice(-1)[0];
    await this.ds.transaction(async (mgr) => {
      for (const { st, dueOn } of plan) {
        const claim = await mgr.update(
          CommissionStatement,
          { id: st.id, amount: st.amount, paidAmount: st.paidAmount },
          {
            extendedUntil: dueOn,
            extendedById: actor.id,
            escalatedAt: null,
          },
        );
        if (!claim.affected) {
          throw new ConflictException(
            'كشف عمولة اتغيّر أثناء التمديد (دفعة متزامنة) — حدّث الصفحة وحاول مرة أخرى، ما اتمددش حاجة',
          );
        }
      }
      const audit = mgr.getRepository(AuditLog);
      await audit.save(
        audit.create({
          actorId: actor.id,
          action: 'commission.deadline_extended',
          resourceType: 'vendor',
          resourceId: v.id,
          resourceName: v.nameAr,
          details: { vendorId: v.id, extended, dueOn: lastDueOn },
        }),
      );
    });
    await this.notify(
      v.ownerId,
      'commission_extension',
      'اتمددت مهلة دفع العمولة',
      `اتمددت مهلة دفع عمولة نشاط «${v.nameAr}» لحد ${lastDueOn} — ادفع المستحقات وأرسل الإيصال من تبويب «العمولة» قبل التاريخ ده.`,
      { vendorId: v.id, dueOn: lastDueOn, senderName: 'مالك المنصة' },
    );
    await this.notifyTeamPaymentsView(
      v,
      'commission_extension',
      'اتمددت مهلة دفع عمولة نشاطكم',
      `اتمددت مهلة دفع عمولة نشاط «${v.nameAr}» لحد ${lastDueOn}.`,
      { vendorId: v.id, dueOn: lastDueOn, senderName: 'مالك المنصة' },
    );
    return { vendorId: v.id, dueOn: lastDueOn, extended };
  }

  /** إشعار التاجر وفريقه كله (مش المالي بس) بالتجميد/فكه — الفريق
   *  كله قراءة فقط وقت التجميد فلازم الكل يعرف. */
  private async notifyVendorAndTeam(
    v: Vendor,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await this.notify(v.ownerId, type, titleAr, bodyAr, {
      ...data,
      vendorId: v.id,
      senderName: 'مالك المنصة',
    });
    const rows = (await this.team.find({ where: { vendorId: v.id } })).filter(
      (r) => teamRowEffectiveActive(r),
    );
    for (const row of rows) {
      if (row.userId === v.ownerId) continue;
      await this.notify(row.userId, type, titleAr, bodyAr, {
        ...data,
        vendorId: v.id,
        senderName: 'مالك المنصة',
      });
    }
  }

  /** زر «تجميد النشاط» / فكه (أحمد 2026-12-11): أحمد أو صاحب
   *  صلاحية subscriptions.manage. التجميد: التاجر وفريقه قراءة فقط
   *  (تقارير ومنتجات) — لا رفع ولا تغيير سعر ولا استقبال طلبات ولا
   *  إشعارات نشاط؛ يدفعوا المستحقات ويتمتعوا بصلاحيات العميل
   *  العادي بس (الحارس في catalog/commerce/ops + كتم الإشعارات في
   *  notify كل وحدة). الفك اليدوي بنفس الزر، والتلقائي عند سداد
   *  كل الكشوف المفتوحة (maybeUnfreezeAfterCommissionPayment). */
  async setVendorActivityFrozen(
    actor: AuthedUser,
    vendorId: string,
    dto: { frozen?: unknown; reason?: unknown },
  ) {
    await this.assertOwner(actor, COMMISSION_CONTACT_PERMISSION);
    await assertStepUpFor(this.ds, actor.id, actor.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    await assertNotSelfDealing(this.ds, actor, v.ownerId);
    if (typeof dto?.frozen !== 'boolean') {
      throw new BadRequestException('حدد: تجميد النشاط ولا فك تجميده؟');
    }
    return this.applyActivityFrozen(
      v,
      dto.frozen,
      actor.id,
      typeof dto.reason === 'string' ? dto.reason.trim().slice(0, 255) : null,
    );
  }

  /** تطبيق التجميد/الفك نفسه (يدوي من الزر أو تلقائي عند الدفع):
   *  حالة واحدة على صف التاجر + تدقيق + إشعار للتاجر وفريقه.
   *  تكرار نفس الحالة بلا أثر (idempotent) وبلا إشعار مكرر. */
  private async applyActivityFrozen(
    v: Vendor,
    frozen: boolean,
    actorId: string | null,
    reason: string | null,
  ) {
    if (!!v.activityFrozen === frozen) {
      return { vendorId: v.id, activityFrozen: frozen, changed: false };
    }
    const patch = {
      activityFrozen: frozen,
      frozenAt: frozen ? new Date() : null,
      frozenById: frozen ? actorId : null,
      freezeReason: frozen ? reason : null,
    };
    // P1-3: تحديث جزئي مشروط بالحالة المقروءة — حفظ الصف
    // الكامل كان يسحق pendingTerms/تجربة/رسومًا التزمت بالتوازي،
    // وخاسر السباق لا يُشعر ولا يدقّق تغييرًا ما عملوش.
    if (typeof this.vendors.update === 'function') {
      const claim = await this.vendors.update(
        { id: v.id, activityFrozen: !!v.activityFrozen },
        patch,
      );
      if (!claim.affected) {
        const fresh = await this.vendors.findOne({ where: { id: v.id } });
        return {
          vendorId: v.id,
          activityFrozen: !!fresh?.activityFrozen,
          changed: false,
        };
      }
      Object.assign(v, patch);
    } else {
      Object.assign(v, patch);
      await this.vendors.save(v);
    }
    await this.audit.save(
      this.audit.create({
        actorId: actorId ?? undefined,
        action: frozen ? 'vendor.activity_frozen' : 'vendor.activity_unfrozen',
        resourceType: 'vendor',
        resourceId: v.id,
        resourceName: v.nameAr,
        details: {
          vendorId: v.id,
          reason: reason ?? null,
          automatic: actorId === null,
        },
      }),
    );
    if (frozen) {
      await this.notifyVendorAndTeam(
        v,
        'activity_frozen',
        'اتجمّد نشاطك مؤقتًا',
        `نشاط «${v.nameAr}» اتجمّد مؤقتًا لتأخر سداد العمولة — تقدر تشوف تقاريرك ومنتجاتك وتدفع المستحقات بس، ومفيش رفع منتجات ولا تغيير أسعار ولا استقبال طلبات لحد ما تسدد. بعد السداد يرجع النشاط يشتغل على طول.`,
        { reason: reason ?? null },
      );
    } else {
      await this.notifyVendorAndTeam(
        v,
        'activity_unfrozen',
        'اتفك تجميد نشاطك',
        `اتفك تجميد نشاط «${v.nameAr}» ورجع يشتغل بصلاحياته كاملة — تقدر ترفع منتجات وتغيّر أسعار وتستقبل طلبات من جديد.`,
        {},
      );
    }
    return { vendorId: v.id, activityFrozen: frozen, changed: true };
  }

  /** المتبقي على كشوف العمولة المفتوحة (pending/partial) لنشاط —
   *  يُعاد حسابه قبل أي فك تجميد، بما فيه إعادة المحاولة بعد
   *  خسارة claim، عشان كشف جديد فتح في النص ما يتفكش فوقه. */
  private async openCommissionRemaining(vendorId: string): Promise<number> {
    const open = await this.commissionStatements.find({
      where: { vendorId, status: In(['pending', 'partial']) },
    });
    return open.reduce(
      (a, st) =>
        a + Math.max(0, round2(Number(st.amount) - Number(st.paidAmount))),
      0,
    );
  }

  /** فك التجميد عند الدفع (أحمد 2026-12-11): بعد كل دفعة عمولة
   *  مؤكدة، لو النشاط مجمّد ومفيش كشف عمولة مفتوح عليه متبقي،
   *  يتفك التجميد تلقائيًا ويصل التاجر وفريقه إشعار الفك. */
  async maybeUnfreezeAfterCommissionPayment(
    vendorId: string,
  ): Promise<boolean> {
    // Inside an ambient money transaction (vendor-money lock door)
    // the statement apply has not committed yet, so reads on other
    // connections still see the pre-payment remaining and the
    // unfreeze silently never fires. Defer to after the outermost
    // commit, where the paid statement is visible.
    if (currentMoneyEm()) {
      await afterMoneyCommit(async () => {
        try {
          await this.maybeUnfreezeAfterCommissionPayment(vendorId);
        } catch (e) {
          console.error(
            '[commission-unfreeze] deferred auto-unfreeze failed',
            vendorId,
            e,
          );
        }
      });
      return false;
    }
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v || !v.activityFrozen) return false;
    const remaining = await this.openCommissionRemaining(vendorId);
    if (remaining > 0.009) {
      console.error(
        '[commission-unfreeze] frozen vendor still has open commission remaining',
        vendorId,
        remaining,
      );
      return false;
    }
    const r = await this.applyActivityFrozen(v, false, null, null);
    if (!r.changed) {
      // Claim lost / state already flipped under us: re-read once —
      // if still frozen, RECOMPUTE the open-statement remaining
      // before retrying: a new statement may have opened between
      // the first check and this retry, and unfreezing over a live
      // due would silently waive the freeze that due relies on.
      const fresh = await this.vendors.findOne({ where: { id: vendorId } });
      if (fresh?.activityFrozen) {
        if ((await this.openCommissionRemaining(vendorId)) > 0.009)
          return false;
        const retry = await this.applyActivityFrozen(fresh, false, null, null);
        return retry.changed;
      }
    }
    return r.changed;
  }

  // ---- R35 (D-1) — subscription payment: merchant -> Ahmed, real path ----
  /** Ahmed's registered payment details (AppConfig key
   *  `owner_payment_details`): the bank account / wallets / InstaPay a
   *  merchant pays his subscription TO. Only filled fields are
   *  returned; an empty object means Ahmed has not registered his
   *  details yet and the merchant must coordinate with him. */
  /** قراءة بيانات دفع المالك لمن سيدفع له فعلًا بس (انظر الفحص
   *  داخل الدالة). الكتابة للمالك أو من منحه subscriptions.manage. */
  async getOwnerPaymentDetailsFor(user: AuthedUser) {
    // تدقيق أمني 2026-12-12 — ads.create عند كل عميل مسجل، فكانت
    // بيانات دفع المالك (بنك/محافظ/إنستاباي) مكشوفة لأي حساب.
    // دلوقتي لمن سيدفع فعلًا بس: المالك، صاحب نشاط، عضو فريق نشاط
    // بصلاحية مدفوعات/اشتراكات، أو موظف منصة بصلاحية اشتراكات.
    const { permissions } = await effectivePermissions(this.ds, user);
    let ok =
      permissions.includes('*') || permissions.includes('subscriptions.manage');
    if (!ok) {
      // Coverage1 P2-18: a REJECTED vendor no longer reads the
      // owner's bank/wallet details; pending (must pay to activate)
      // and approved/suspended (dues) still can.
      const own = await this.vendors.find({ where: { ownerId: user.id } });
      ok = own.some((v) => v.status !== 'rejected');
    }
    if (!ok) {
      const rows = await this.team.find({ where: { userId: user.id } });
      for (const r of rows) {
        if (
          (await teamRowGrantsWithToggles(this.ds, r, 'payments.view')) ||
          (await teamRowGrantsWithToggles(this.ds, r, 'subscriptions.view'))
        ) {
          ok = true;
          break;
        }
      }
    }
    if (!ok && permissions.includes('subscriptions.view')) {
      // صلاحية اشتراكات بلا نشاط ولا فريق = موظف منصة مخوّل من المالك.
      const me = await this.users.findOne({ where: { id: user.id } });
      ok = !!me && me.role !== 'customer';
    }
    if (!ok)
      throw new ForbiddenException(
        'بيانات دفع المالك تظهر لمن سيدفع اشتراكًا أو عمولة بس',
      );
    return this.getOwnerPaymentDetails();
  }

  async getOwnerPaymentDetails(tx?: TermsTx) {
    const row = await (
      tx ? tx.mgr.getRepository(AppConfig) : this.appConfig
    ).findOne({ where: { key: 'owner_payment_details' } });
    const v = (recordOf(row?.value) ?? {}) as OwnerPaymentDetailsValue;
    const wallets: Record<string, string> = {};
    for (const k of ['vodafone', 'etisalat', 'orange']) {
      const n = scalarString(v.wallets?.[k]).trim();
      if (n) wallets[k] = n;
    }
    return {
      bankAccount: scalarString(v.bankAccount).trim() || null,
      bankName: scalarString(v.bankName).trim() || null,
      bankAccountName: scalarString(v.bankAccountName).trim() || null,
      instapay: scalarString(v.instapay).trim() || null,
      wallets,
      configured: !!(
        scalarString(v.bankAccount).trim() ||
        scalarString(v.instapay).trim() ||
        Object.keys(wallets).length
      ),
    };
  }
  /** Register / replace Ahmed's payment details. Blanks are
   *  dropped (never stored); unknown keys are ignored. */
  async setOwnerPaymentDetails(admin: AuthedUser, dto: OwnerPaymentDetailsDto) {
    // Owner control (Ahmed 2026-12-15): delegable via
    // subscriptions.manage — Ahmed may grant any of his powers to
    // his employees. Replacing where ALL future dues land keeps
    // Tier-1 step-up and the masked before/after audit row below,
    // so a delegate's redirect is always attributable. Granting
    // permissions itself stays owner-only (2026-12-11 rule).
    await this.assertOwner(admin, 'subscriptions.manage');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    const clean = (x: unknown) => {
      const s = scalarString(x).trim();
      return s || undefined;
    };
    const wallets: Record<string, string> = {};
    for (const k of ['vodafone', 'etisalat', 'orange'] as const) {
      const n = clean(dto?.wallets?.[k]);
      if (n) {
        const canon = normalizeEgyptianPhone(n);
        if (!paymentMethodValueValid('vodafone_cash', canon))
          throw new BadRequestException(
            'رقم المحفظة لازم يكون موبايل مصري صحيح (01 + 9 أرقام)',
          );
        wallets[k] = canon;
      }
    }
    const value: Record<string, unknown> = {};
    const bankAccount = clean(dto?.bankAccount);
    const bankName = clean(dto?.bankName);
    const bankAccountName = clean(dto?.bankAccountName);
    const instapay = clean(dto?.instapay);
    if (bankAccount && !paymentMethodValueValid('bank_transfer', bankAccount))
      throw new BadRequestException('رقم الحساب البنكي غير صحيح الشكل');
    if (instapay && !paymentMethodValueValid('instapay', instapay))
      throw new BadRequestException('معرّف إنستاباي غير صحيح الشكل');
    if (bankAccount) value.bankAccount = bankAccount;
    if (bankName) value.bankName = bankName;
    if (bankAccountName) value.bankAccountName = bankAccountName;
    if (instapay) value.instapay = instapay;
    if (Object.keys(wallets).length) value.wallets = wallets;
    const existing = await this.appConfig.findOne({
      where: { key: 'owner_payment_details' },
    });
    // Snapshot BEFORE the save mutates `existing` in place — the
    // audit row's maskedOld must be the previous details, not a
    // copy of the new ones.
    const oldV = {
      ...((recordOf(existing?.value) ?? {}) as OwnerPaymentDetailsValue),
    };
    // Coverage1 P2-18: clearing ALL details needs explicit confirm.
    const wasConfigured = !!(
      scalarString(oldV.bankAccount).trim() ||
      scalarString(oldV.instapay).trim() ||
      Object.keys(oldV.wallets ?? {}).length
    );
    if (
      Object.keys(value).length === 0 &&
      wasConfigured &&
      dto?.confirmClear !== true
    )
      throw new BadRequestException(
        'الطلب ده هيمسح كل بيانات دفع المالك — أكّد المسح صراحة (confirmClear) لو ده قصدك',
      );
    if (existing) {
      existing.value = value;
      await this.appConfig.save(existing);
    } else
      await this.appConfig.save(
        this.appConfig.create({
          key: 'owner_payment_details',
          value,
          description:
            'Ahmed’s registered payment details — where merchants pay subscription/commission (bank, wallets, InstaPay)',
        }),
      );
    const mask = (x: unknown) => {
      const str = scalarString(x).trim();
      return str ? `***${str.slice(-4)}` : null;
    };
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'owner_payment_details.updated',
        resourceType: 'app_config',
        resourceId: 'owner_payment_details',
        details: {
          configured: Object.keys(value).length > 0,
          maskedOld: {
            bank: mask(oldV.bankAccount),
            instapay: mask(oldV.instapay),
            vodafone: mask(oldV.wallets?.vodafone),
            etisalat: mask(oldV.wallets?.etisalat),
            orange: mask(oldV.wallets?.orange),
          },
          maskedNew: {
            bank: mask(value.bankAccount),
            instapay: mask(value.instapay),
            vodafone: mask(wallets.vodafone),
            etisalat: mask(wallets.etisalat),
            orange: mask(wallets.orange),
          },
        },
      }),
    );
    return this.getOwnerPaymentDetails();
  }
  /** S4 — subscription/commission receipt-number uniqueness (these
   *  two submit paths had NO check at all). The key is (method,
   *  normalised reference) within the subscription-receipts table,
   *  PLUS a cross-table check against customer payment receipts
   *  (payment_receipts): a number that already evidences a customer
   *  payment cannot re-prove a subscription/commission payment.
   *  Method codes differ between the tables ('wallet' here vs
   *  'vodafone_cash'/'etisalat_cash'/'orange_cash' there), so the
   *  cross-table match is by COMPATIBLE method. Same rules as the
   *  customer flow: live row = 409 «رقم المرجع ده مستخدم قبل كده»;
   *  rejected row frees the number for the SAME submitter only. */
  private async assertSubReceiptNumberFree(
    kind: 'subscription' | 'commission',
    vendorId: string,
    receiptNumber: string,
    method: string,
    submittedBy: string,
  ) {
    const norm = normalizeReceiptRef(receiptNumber);
    if (!norm) return;
    const rows = await this.subReceipts.find({
      where: { receiptNumberNorm: norm },
    });
    const clash = rows.find(
      (r) =>
        paymentMethodsCompatible(method, r.method) &&
        r.status !== 'rejected' &&
        !(r.kind === kind && r.vendorId === vendorId),
    );
    if (clash) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_NUMBER',
        message:
          'رقم المرجع ده مستخدم قبل كده — كل عملية دفع ليها رقم مرجعي واحد مبيتكررش',
      });
    }
    const rejectedSameMethod = rows.find(
      (r) =>
        paymentMethodsCompatible(method, r.method) &&
        r.status === 'rejected' &&
        !(r.kind === kind && r.vendorId === vendorId),
    );
    if (rejectedSameMethod && rejectedSameMethod.submittedBy !== submittedBy) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_NUMBER',
        message:
          'رقم المرجع ده مستخدم قبل كده — كل عملية دفع ليها رقم مرجعي واحد مبيتكررش',
      });
    }
    // R4-D409 — cross-table: the same number must not already prove
    // a customer payment (order/booking) OR a paid ad. Compatibility
    // (wallet↔cash wallets, bank↔bank_transfer) lives in
    // payment-reference.ts and is symmetric with the other surfaces.
    await assertPaymentReferenceFree(this.ds.manager, {
      method,
      receiptNumber,
      submitterId: submittedBy,
      tables: ['payment', 'ad'],
    });
  }

  /** دفع المستحقات (أحمد 2026-12-08): تدقيق صورة إيصال المستحقات
   *  S4.3 — نفس قواعد commerce.checkReceiptPhotoHashFree: رابط
   *  https? ≤ 2048 حرف، بصمة SHA-256، والصورة الحية لا تثبت دفعتين
   *  (داخل المستحقات أو عبر جدول إيصالات العملاء). إخفاق الجلب
   *  fail-open (null + audit) حتى لا يمنع دفعًا حقيقيًا. */
  private async checkDuesReceiptPhotoHash(
    photoUrl: string,
    vendorId: string,
    submittedBy: string,
    hasValidNumber = false,
  ): Promise<{ hash: string | null; unfetchable: boolean }> {
    if (!photoUrl) return { hash: null, unfetchable: false };
    if (!parseOwnReceiptPhotoRef(photoUrl, submittedBy)) {
      throw new BadRequestException(RECEIPT_PHOTO_NOT_APP_ISSUED_AR);
    }
    let bytes: Buffer | null = null;
    try {
      bytes = await fetchAppReceiptPhotoBytes(photoUrl, submittedBy);
    } catch (e) {
      const host = (() => {
        try {
          return new URL(photoUrl).host;
        } catch {
          return null;
        }
      })();
      console.warn('[dues-receipt-photo] could not fetch receipt photo', {
        host,
        message: redactLogString(
          e instanceof Error ? e.message : scalarString(recordOf(e)?.message),
        ),
      });
      await this.audit
        .save(
          this.audit.create({
            actorId: submittedBy,
            action: 'receipt.photo_unfetchable',
            resourceType: 'subscription_payment_receipt',
            resourceId: vendorId,
            details: { photoHost: host },
          }),
        )
        .catch(() => undefined);
      return { hash: null, unfetchable: true };
    }
    if (!bytes) {
      // Finance audit #3: this branch was silent (fetch returns null,
      // never throws). Audit it, and fail closed when the photo is
      // the ONLY evidence (no valid receipt number).
      const host = (() => {
        try {
          return new URL(photoUrl).host;
        } catch {
          return null;
        }
      })();
      await this.audit
        .save(
          this.audit.create({
            actorId: submittedBy,
            action: 'receipt.photo_unfetchable',
            resourceType: 'subscription_payment_receipt',
            resourceId: vendorId,
            details: { photoHost: host },
          }),
        )
        .catch(() => undefined);
      if (!hasValidNumber) {
        throw new BadRequestException(
          'صورة الإيصال مش بتفتح — ارفع الصورة تاني أو اكتب رقم التحويل',
        );
      }
      // بند 11: العلم يُحفظ على الصف ويظهر للمراجع.
      return { hash: null, unfetchable: true };
    }
    const hash = sha256Hex(bytes);
    const liveSame = await this.subReceipts.find({
      where: { receiptPhotoHash: hash },
    });
    if (liveSame.some((r) => r.status !== 'rejected')) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_PHOTO',
        message: 'صورة الإيصال دي مستخدمة قبل كده — صورة واحدة مبتثبتش دفعتين',
      });
    }
    if (
      liveSame.some(
        (r) => r.status === 'rejected' && r.submittedBy !== submittedBy,
      )
    ) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_PHOTO',
        message: 'صورة الإيصال دي مستخدمة قبل كده — صورة واحدة مبتثبتش دفعتين',
      });
    }
    const customerLive = await this.paymentReceipts.find({
      where: { receiptPhotoHash: hash },
    });
    if (customerLive.some((r) => r.status !== 'rejected')) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_PHOTO',
        message: 'صورة الإيصال دي مستخدمة قبل كده — صورة واحدة مبتثبتش دفعتين',
      });
    }
    // منخفضة: صورة عميل مرفوضة لا تثبت مستحقات لغير صاحبها —
    // نفس قاعدة الرقم/الصورة في commerce (المرفوض يحرر لصاحبه فقط).
    if (
      customerLive.some(
        (r) => r.status === 'rejected' && r.userId !== submittedBy,
      )
    ) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_PHOTO',
        message: 'صورة الإيصال دي مستخدمة قبل كده — صورة واحدة مبتثبتش دفعتين',
      });
    }
    return { hash, unfetchable: false };
  }

  /** Gap ops F (2026-12-17) — already-settled allocation. The
   *  post-submit manual-payment pool was never consumed: one manual
   *  payment closed EVERY pending receipt submitted before it as
   *  already-settled (a second pending receipt can exist via a
   *  multi-instance submit race or legacy rows — the one-pending
   *  guard is check-then-insert with no DB unique). Each
   *  already-settled confirm now records WHICH payment rows it
   *  consumed (audit details.consumedAllocations, FIFO); a later
   *  receipt's pool is reduced by those allocations. Legacy
   *  already-settled audits without allocations consume their
   *  amount from the pool only when they were decided after this
   *  receipt was submitted (an earlier decision consumed money
   *  that predates this receipt's pool). Returns the amount still
   *  available to settle THIS receipt plus the FIFO allocation
   *  that would consume it. Callers hold the sub-pay /
   *  commission-pay lock, so allocation is serialised per vendor. */
  private async alreadySettledPool(
    r: SubscriptionPaymentReceipt,
    poolPayments: { id: string; amount: number; paidAt: Date | string }[],
  ): Promise<{
    available: number;
    allocations: { paymentId: string; amount: number }[];
  }> {
    const kind = r.kind === 'commission' ? 'commission' : 'subscription';
    const pool = [...poolPayments]
      .sort(
        (a, b) => new Date(a.paidAt).getTime() - new Date(b.paidAt).getTime(),
      )
      .map((p) => ({ id: p.id, left: round2(Number(p.amount)) }));
    let legacyConsumed = 0;
    if (
      typeof this.audit?.find === 'function' &&
      typeof this.subReceipts?.find === 'function'
    ) {
      const others = (
        await this.subReceipts.find({
          where: { vendorId: r.vendorId, kind, status: 'confirmed' },
        })
      ).filter((o) => o.id !== r.id);
      if (others.length) {
        const audits = await this.audit.find({
          where: others.map((o) => ({
            action: `${kind}.receipt_already_settled`,
            resourceId: o.id,
          })),
        });
        for (const a of audits) {
          const allocs: unknown = a.details?.consumedAllocations;
          if (Array.isArray(allocs) && allocs.length) {
            for (const al of allocs as unknown[]) {
              const alloc = (al ?? {}) as {
                paymentId?: unknown;
                amount?: unknown;
              };
              const row = pool.find((p) => p.id === alloc.paymentId);
              if (row) row.left = round2(row.left - Number(alloc.amount ?? 0));
            }
          } else if (new Date(a.createdAt) >= new Date(r.createdAt)) {
            legacyConsumed = round2(
              legacyConsumed + Number(a.details?.amount ?? 0),
            );
          }
        }
      }
    }
    // Legacy consumption has no payment identity: take it FIFO.
    for (const row of pool) {
      if (legacyConsumed <= 0.009) break;
      const take = Math.min(Math.max(row.left, 0), legacyConsumed);
      row.left = round2(row.left - take);
      legacyConsumed = round2(legacyConsumed - take);
    }
    const available = round2(pool.reduce((a, p) => a + p.left, 0));
    const allocations: { paymentId: string; amount: number }[] = [];
    let need = round2(Number(r.amount));
    for (const row of pool) {
      if (need <= 0.009) break;
      const take = Math.min(Math.max(row.left, 0), need);
      if (take > 0.009) {
        allocations.push({ paymentId: row.id, amount: round2(take) });
        need = round2(need - take);
      }
    }
    return { available, allocations };
  }

  /** R3 F1a (D117/D204) — conditional claim on a pending
   *  subscription/commission receipt: exactly one confirm/reject
   *  flips pending → decided; every concurrent loser gets a clear
   *  Arabic 409 BEFORE any ledger/paidUntil side effect. */
  private async claimSubReceipt(
    r: SubscriptionPaymentReceipt,
    status: 'confirmed' | 'rejected',
    extra: {
      confirmedBy?: string;
      confirmedAt?: Date;
      rejectReason?: string | null;
    } = {},
    em?: EntityManager | null,
  ): Promise<void> {
    // Subs-wallet adv5 P1-7: with em the claim joins the caller's
    // money transaction — claim + ledger + statements + audit
    // commit or roll back together.
    const repo = this.moneyRepo(
      em ?? null,
      SubscriptionPaymentReceipt,
      this.subReceipts,
    );
    const claim = await repo.update(
      { id: r.id, status: 'pending' },
      { status, ...extra },
    );
    if (!claim.affected) {
      const fresh = await repo.findOne({ where: { id: r.id } });
      const statusAr =
        fresh?.status === 'confirmed'
          ? 'مؤكد'
          : fresh?.status === 'rejected'
            ? 'مرفوض'
            : 'اتاخد فيه قرار';
      throw new ConflictException(
        RECEIPT_CONFLICT_AR.subscriptionReceiptDecided(statusAr),
      );
    }
    r.status = status;
    if (extra.confirmedBy !== undefined) r.confirmedBy = extra.confirmedBy;
    if (extra.confirmedAt !== undefined) r.confirmedAt = extra.confirmedAt;
    if (extra.rejectReason !== undefined) r.rejectReason = extra.rejectReason;
  }
  /** Finance audit #7: if the money write after a confirm claim
   *  fails, revert the claim to pending so the owner can retry —
   *  never a confirmed receipt with no ledger row. */
  // (revertSubReceiptClaim removed in subs-wallet adv5 P1-7:
  // claims now ride inside the money transaction, so a failure
  // rolls the claim back — no manual revert path remains.)

  /** R3-D126 — the live-reference partial unique index is the DB
   *  backstop for duplicate submits; its 23505 maps to the same
   *  clear Arabic 409 as the service check, never a bare 500. */
  private async saveSubReceiptRow(
    row: SubscriptionPaymentReceipt,
  ): Promise<SubscriptionPaymentReceipt> {
    try {
      return await this.subReceipts.save(row);
    } catch (e) {
      const code =
        (e as { code?: string; driverError?: { code?: string } }).driverError
          ?.code ?? (e as { code?: string }).code;
      if (e instanceof QueryFailedError && code === '23505') {
        // Phase2 track C: the live photo-hash index is a second
        // 23505 source — name it honestly instead of blaming the
        // receipt number the submitter may not even have sent.
        const constraint =
          (e as { driverError?: { constraint?: string } }).driverError
            ?.constraint ??
          (e as { constraint?: string }).constraint ??
          '';
        if (String(constraint).includes('photo_hash')) {
          throw new ConflictException({
            error: 'DUPLICATE_RECEIPT_PHOTO',
            message:
              'صورة الإيصال دي مستخدمة قبل كده — صورة واحدة مبتثبتش دفعتين',
          });
        }
        throw new ConflictException({
          error: 'DUPLICATE_RECEIPT_NUMBER',
          message: RECEIPT_CONFLICT_AR.duplicateReference,
        });
      }
      throw e;
    }
  }

  /** R35 (D-1) — the merchant submits the evidence of a subscription
   *  payment he made outside the app. NOTHING is written to the money
   *  ledger here: the row stays 'pending' until the owner confirms it
   *  (confirmSubscriptionReceipt is the only writer). Amount must equal
   *  the plan price exactly (±0.005); a non-cash method needs a receipt
   *  number; one pending receipt per vendor at a time. */
  /** Subs-wallet adv5 P2-12: who may submit a dues receipt —
   *  admin, the vendor owner, or an activity team member /
   *  scoped staff holding payments.view (the same grant that
   *  already lets them READ the dues ledger and receive its
   *  notifications; before, they could read but never submit). */
  private async assertCanSubmitDuesReceipt(
    user: AuthedUser,
    v: Vendor,
  ): Promise<void> {
    if (user.role === 'admin' || v.ownerId === user.id) return;
    const eff = await effectivePermissions(this.ds, user).catch(() => null);
    if (eff && staffMayAccessVendor(eff, v.id, 'payments.view')) return;
    const teamRow = await this.team
      .findOne({ where: { vendorId: v.id, userId: user.id } })
      .catch(() => null);
    if (await teamRowGrantsWithToggles(this.ds, teamRow, 'payments.view'))
      return;
    throw new ForbiddenException('النشاط ده مش بتاعك');
  }
  /** Subs-wallet adv5 P2-12: receipt-submit spam brake — 10
   *  submits/hour per user+vendor+kind (each submit notifies
   *  every admin; reject/resubmit loops were unbounded). */
  private receiptSubmitLimiter?: SharedLimiter;
  private async assertReceiptSubmitRate(
    user: AuthedUser,
    vendorId: string,
    kind: string,
  ): Promise<void> {
    this.receiptSubmitLimiter ??= sharedLimiter();
    const ok = await this.receiptSubmitLimiter
      .reserve(
        `sub-receipt-submit:${user.id}:${vendorId}:${kind}`,
        10,
        60 * 60 * 1000,
      )
      .catch(() => true);
    if (!ok)
      throw new HttpException(
        'أرسلت إيصالات كتير في وقت قصير — استنى شوية وحاول تاني',
        HttpStatus.TOO_MANY_REQUESTS,
      );
  }
  async submitSubscriptionReceipt(
    user: AuthedUser,
    vendorId: string,
    dto: SubmitSubscriptionReceiptDto,
  ) {
    // R3 F1a (D126) — serialised per vendor+kind and per reference.
    const norm = dto?.receiptNumber
      ? normalizeReceiptRef(String(dto.receiptNumber))
      : null;
    const keys = [`sub-submit:${vendorId}:subscription`];
    if (norm) keys.push(receiptRefLockKey(norm));
    return runReceiptSerialized(keys, () =>
      this.submitSubscriptionReceiptLocked(user, vendorId, dto),
    );
  }
  private async submitSubscriptionReceiptLocked(
    user: AuthedUser,
    vendorId: string,
    dto: SubmitSubscriptionReceiptDto,
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    await this.assertCanSubmitDuesReceipt(user, v);
    await this.assertReceiptSubmitRate(user, vendorId, 'subscription');
    const method = String(dto?.method ?? '');
    if (
      !(SUBSCRIPTION_PAYMENT_METHODS as readonly string[]).includes(method) ||
      (method === 'card_gateway' &&
        !(await cardGatewayEffectivelyActive(this.config)))
    ) {
      throw new BadRequestException(
        'طريقة الدفع لازم تكون واحدة من: كاش أو محفظة أو إنستاباي أو تحويل بنكي',
      );
    }
    const s = await this.vendorSubscription(vendorId);
    if (s && s.status === 'cancelled')
      throw new ConflictException(
        'الاشتراك ده ملغي — اعمل اشتراك جديد بدلًا منه',
      );
    // تدفق التفعيل/الرسوم: المبلغ المطلوب هو مبلغ الشروط المعلّقة
    // لو فيه (رسوم جديدة لسه ما اتطبقتش على الخطة)، وإلا سعر الخطة.
    const pendingTerms = normalizePendingTerms(v.pendingTerms);
    // Subs-wallet adv5 P2-12: a commission-only vendor has no
    // subscription to pay — a legacy subscription row must not
    // let him submit (and the owner confirm) subscription money
    // the model does not charge. Transitional pending terms for
    // a subscription stay submittable (activation flow).
    if (
      !subscriptionAccrues(v.revenueModel ?? 'subscription') &&
      !(pendingTerms && pendingTerms.amountMonthly > 0)
    ) {
      throw new BadRequestException(
        'النشاط ده عمولة بس — مفيش اشتراك شهري يتدفع',
      );
    }
    const planAmount = Number(s?.amountMonthly ?? 0);
    const amountMonthly =
      pendingTerms && pendingTerms.amountMonthly > 0
        ? pendingTerms.amountMonthly
        : planAmount;
    if (!s && !(pendingTerms && pendingTerms.amountMonthly > 0)) {
      throw new BadRequestException('النشاط ده ملوش اشتراك يتدفع');
    }
    if (!amountMonthly || amountMonthly <= 0) {
      throw new BadRequestException('الاشتراك ده ملوش مبلغ شهري يتدفع');
    }
    const amount = Number(dto?.amount);
    if (!Number.isFinite(amount) || Math.abs(amount - amountMonthly) > 0.005) {
      throw new BadRequestException(
        `المبلغ لازم يساوي الاشتراك الشهري (${amountMonthly} جنيه)`,
      );
    }
    const receiptNumber = String(dto?.receiptNumber ?? '').trim();
    // دفع المستحقات (أحمد 2026-12-08): رقم الإيصال أو صورته — واحد
    // من الاتنين يكفي لغير الكاش.
    const receiptPhotoUrl = String(dto?.receiptPhotoUrl ?? '').trim();
    if (receiptPhotoUrl && !parseOwnReceiptPhotoRef(receiptPhotoUrl, user.id)) {
      throw new BadRequestException(RECEIPT_PHOTO_NOT_APP_ISSUED_AR);
    }
    if (
      method !== 'cash' &&
      method !== 'card_gateway' &&
      !receiptNumber &&
      !receiptPhotoUrl
    ) {
      throw new BadRequestException(
        'رقم الإيصال أو صورة الإيصال إجباري للمحفظة وإنستاباي والتحويل البنكي',
      );
    }
    if (receiptNumber && !isValidReceiptRef(receiptNumber)) {
      throw new BadRequestException(RECEIPT_REF_INVALID_AR);
    }
    const pending = await this.subReceipts.findOne({
      where: { vendorId, status: 'pending', kind: 'subscription' },
    });
    if (pending)
      throw new ConflictException(
        RECEIPT_CONFLICT_AR.subscriptionReceiptPending,
      );
    // النموذج المتدحرج (أحمد 2026-12-09): لا حارس «الشهر الحالي
    // مدفوع أصلًا» هنا بعد اليوم — كل إيصال مؤكد يشتري شهرًا جديدًا
    // يبدأ من لحظة التأكيد (أو بعد نهاية التغطية الحالية)، فالدفع
    // المبكر للشهر القادم في الشهر نفسه مشروع، لا ازدواج. الازدواج
    // الحقيقي يمنعه: إيصال معلّق واحد لكل نوع + فرادة رقم الإيصال
    // (S4) + فرادة بصمة الصورة — أعلاه. أما record-payment اليدوي
    // فيبقي حارسه التقويمي (revenue-followup-2).
    // S4 — the number must not already evidence another payment
    // (same method, normalised; rejected frees it for the same
    // submitter only; cross-table check against customer receipts).
    if (receiptNumber)
      await this.assertSubReceiptNumberFree(
        'subscription',
        vendorId,
        receiptNumber,
        method,
        user.id,
      );
    const { hash: receiptPhotoHash, unfetchable: receiptPhotoUnfetchable } =
      receiptPhotoUrl
        ? await this.checkDuesReceiptPhotoHash(
            receiptPhotoUrl,
            vendorId,
            user.id,
            !!receiptNumber,
          )
        : { hash: null, unfetchable: false };
    const subRefClaim = receiptNumber
      ? await claimPaymentReference(this.ds.manager, {
          method,
          receiptNumber,
          ownerId: user.id,
          kind: 'subscription',
          recordId: vendorId,
        })
      : null;
    let saved: SubscriptionPaymentReceipt;
    try {
      saved = await this.saveSubReceiptRow(
        this.subReceipts.create({
          vendorId,
          subscriptionId: s?.id ?? null,
          kind: 'subscription',
          amount: amountMonthly,
          method,
          receiptNumber: receiptNumber || null,
          receiptNumberNorm: normalizeReceiptRef(receiptNumber || null),
          receiptPhotoUrl: receiptPhotoUrl || null,
          receiptPhotoHash,
          receiptPhotoUnfetchable,
          status: 'pending',
          submittedBy: user.id,
        }),
      );
    } catch (e) {
      await subRefClaim?.release();
      throw e;
    }
    await this.writeAudit(
      user.id,
      'subscription_receipt.submitted',
      'subscription_payment_receipt',
      saved.id,
      v.nameAr,
      {
        vendorId,
        kind: 'subscription',
        amount: amountMonthly,
        method,
        receiptNumber: receiptNumber || null,
      },
    );
    // Notify the owner (every active admin) — he must confirm it.
    // F32: via notifyAdmins — adds the best-effort push; the vendor is
    // the sender (merchantName + vendorId feed the derivation).
    await this.notifyAdmins(
      'subscription',
      'إيصال اشتراك جديد بانتظار تأكيدك',
      `أرسل صاحب نشاط «${v.nameAr}» إيصال دفع اشتراك ${amountMonthly} جنيه (${paymentMethodAr(method)}${receiptNumber ? ' — إيصال ' + receiptNumber : ''}) — أكّد الاستلام من لوحة الاشتراكات.${receiptPhotoUnfetchable ? ' ⚠️ تنبيه: صورة الإيصال مش بتفتح عند النظام ففحص تكرار الصورة اتخطّى — راجع الرقم والصورة بنفسك قبل ما تأكد' : ''}`,
      {
        vendorId,
        merchantName: v.nameAr,
        subscriptionReceiptId: saved.id,
        amount: amountMonthly,
        method,
        receiptNumber: receiptNumber || null,
        receiptPhotoUnfetchable,
      },
    );
    return { ...saved, vendorName: v.nameAr };
  }
  /** R65 — the merchant submits the evidence of a COMMISSION payment
   *  he made outside the app (the same real path as the subscription
   *  receipt above, but for commission money). NOTHING is written to
   *  the money ledger here: the row stays 'pending' until the owner
   *  confirms it (confirmSubscriptionReceipt branches on kind — the
   *  confirm step is the only writer). Amount must be > 0 and at most
   *  the commission currently owed (else 400); a non-cash method needs
   *  a receipt number; cash has none. One pending receipt per vendor
   *  PER KIND (a pending subscription receipt never blocks this, and
   *  vice versa). A subscription-only vendor has no commission to pay
   *  (400). */
  async submitCommissionReceipt(
    user: AuthedUser,
    vendorId: string,
    dto: SubmitSubscriptionReceiptDto,
  ) {
    const norm = dto?.receiptNumber
      ? normalizeReceiptRef(String(dto.receiptNumber))
      : null;
    const keys = [`sub-submit:${vendorId}:commission`];
    if (norm) keys.push(receiptRefLockKey(norm));
    return runReceiptSerialized(keys, () =>
      this.submitCommissionReceiptLocked(user, vendorId, dto),
    );
  }
  private async submitCommissionReceiptLocked(
    user: AuthedUser,
    vendorId: string,
    dto: SubmitSubscriptionReceiptDto,
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    await this.assertCanSubmitDuesReceipt(user, v);
    await this.assertReceiptSubmitRate(user, vendorId, 'commission');
    const method = String(dto?.method ?? '');
    if (
      !(SUBSCRIPTION_PAYMENT_METHODS as readonly string[]).includes(method) ||
      (method === 'card_gateway' &&
        !(await cardGatewayEffectivelyActive(this.config)))
    ) {
      throw new BadRequestException(
        'طريقة الدفع لازم تكون واحدة من: كاش أو محفظة أو إنستاباي أو تحويل بنكي',
      );
    }
    const amount = Number.isFinite(Number(dto?.amount))
      ? round2(Number(dto?.amount))
      : NaN;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('المبلغ لازم يكون أكبر من صفر');
    }
    const summary = await this.subscriptionSummary(v, null, null);
    const owed = round2(Number(summary.commissionOwed ?? 0));
    // P2-8: اشتراك-فقط حاليًا لكن عليه عمولة تاريخية من قبل
    // التبديل (كشف مفتوح/مستحق قائم) يقدر يسددها بإيصال بنفسه —
    // الرفض المطلق كان يسيب التجميد بلا باب دفع إلا كاش المالك.
    let owedCap = owed;
    if (!commissionAccrues(v.revenueModel ?? 'subscription')) {
      const openStatements = await this.commissionStatements
        .find({ where: { vendorId, status: In(['pending', 'partial']) } })
        .catch(() => [] as CommissionStatement[]);
      const openRemaining = openStatements.reduce(
        (a, st) =>
          a + Math.max(0, round2(Number(st.amount) - Number(st.paidAmount))),
        0,
      );
      if (owed <= 0 && openRemaining <= 0.009) {
        throw new BadRequestException(
          'النشاط ده اشتراك بس — مفيش عمولة مستحقة تتدفع',
        );
      }
      owedCap = Math.max(owed, round2(openRemaining));
    }
    if (amount > owedCap) {
      throw new BadRequestException(
        `المبلغ ${amount} أكبر من العمولة المستحقة (${owedCap})`,
      );
    }
    const receiptNumber = String(dto?.receiptNumber ?? '').trim();
    // دفع المستحقات (أحمد 2026-12-08): رقم الإيصال أو صورته — واحد
    // من الاتنين يكفي لغير الكاش.
    const receiptPhotoUrl = String(dto?.receiptPhotoUrl ?? '').trim();
    if (receiptPhotoUrl && !parseOwnReceiptPhotoRef(receiptPhotoUrl, user.id)) {
      throw new BadRequestException(RECEIPT_PHOTO_NOT_APP_ISSUED_AR);
    }
    if (
      method !== 'cash' &&
      method !== 'card_gateway' &&
      !receiptNumber &&
      !receiptPhotoUrl
    ) {
      throw new BadRequestException(
        'رقم الإيصال أو صورة الإيصال إجباري للمحفظة وإنستاباي والتحويل البنكي',
      );
    }
    if (receiptNumber && !isValidReceiptRef(receiptNumber)) {
      throw new BadRequestException(RECEIPT_REF_INVALID_AR);
    }
    const pending = await this.subReceipts.findOne({
      where: { vendorId, status: 'pending', kind: 'commission' },
    });
    if (pending)
      throw new ConflictException(RECEIPT_CONFLICT_AR.commissionReceiptPending);
    // S4 — same uniqueness rule as the subscription path.
    if (receiptNumber)
      await this.assertSubReceiptNumberFree(
        'commission',
        vendorId,
        receiptNumber,
        method,
        user.id,
      );
    const { hash: receiptPhotoHash, unfetchable: receiptPhotoUnfetchable } =
      receiptPhotoUrl
        ? await this.checkDuesReceiptPhotoHash(
            receiptPhotoUrl,
            vendorId,
            user.id,
            !!receiptNumber,
          )
        : { hash: null, unfetchable: false };
    const commRefClaim = receiptNumber
      ? await claimPaymentReference(this.ds.manager, {
          method,
          receiptNumber,
          ownerId: user.id,
          kind: 'commission',
          recordId: vendorId,
        })
      : null;
    let saved: SubscriptionPaymentReceipt;
    try {
      saved = await this.saveSubReceiptRow(
        this.subReceipts.create({
          vendorId,
          subscriptionId: null,
          kind: 'commission',
          amount,
          method,
          receiptNumber: receiptNumber || null,
          receiptNumberNorm: normalizeReceiptRef(receiptNumber || null),
          receiptPhotoUrl: receiptPhotoUrl || null,
          receiptPhotoHash,
          receiptPhotoUnfetchable,
          status: 'pending',
          submittedBy: user.id,
        }),
      );
    } catch (e) {
      await commRefClaim?.release();
      throw e;
    }
    await this.writeAudit(
      user.id,
      'commission_receipt.submitted',
      'subscription_payment_receipt',
      saved.id,
      v.nameAr,
      {
        vendorId,
        kind: 'commission',
        amount,
        method,
        receiptNumber: receiptNumber || null,
      },
    );
    // Notify the owner (every active admin) — he must confirm it.
    // F32: via notifyAdmins — adds the best-effort push; the vendor is
    // the sender (merchantName + vendorId feed the derivation).
    await this.notifyAdmins(
      'subscription',
      'إيصال عمولة جديد بانتظار تأكيدك',
      `أرسل صاحب نشاط «${v.nameAr}» إيصال دفع عمولة ${amount} جنيه (${paymentMethodAr(method)}${receiptNumber ? ' — إيصال ' + receiptNumber : ''}) — أكّد الاستلام من لوحة الاشتراكات.${receiptPhotoUnfetchable ? ' ⚠️ تنبيه: صورة الإيصال مش بتفتح عند النظام ففحص تكرار الصورة اتخطّى — راجع الرقم والصورة بنفسك قبل ما تأكد' : ''}`,
      {
        vendorId,
        merchantName: v.nameAr,
        subscriptionReceiptId: saved.id,
        amount,
        method,
        receiptNumber: receiptNumber || null,
        receiptPhotoUnfetchable,
        kind: 'commission',
      },
    );
    return { ...saved, vendorName: v.nameAr };
  }
  /** Owner-only: pending subscription receipts, newest first, with the
   *  vendor + owner names the owner needs to act. */
  async listPendingSubscriptionReceipts() {
    const rows = await this.subReceipts.find({
      where: { status: 'pending' },
      order: { createdAt: 'DESC' },
    });
    if (!rows.length) return [];
    // Capacity-debt (capacity-adv5 P1-2): only the referenced
    // vendors/owners, narrow columns — was EVERY user row.
    const vendors = await this.vendors.find({
      where: { id: In([...new Set(rows.map((r) => r.vendorId))]) },
      select: { id: true, nameAr: true, ownerId: true, categoryId: true },
    });
    const venById = new Map(vendors.map((x) => [x.id, x]));
    const ownerIds = [...new Set(vendors.map((x) => x.ownerId))].filter(
      Boolean,
    );
    const users = ownerIds.length
      ? await this.users.find({
          where: { id: In(ownerIds) },
          select: { id: true, fullName: true, phone: true, gender: true },
        })
      : [];
    const userById = new Map(users.map((u) => [u.id, u]));
    const catIds = [
      ...new Set(vendors.map((x) => x.categoryId).filter(Boolean)),
    ] as string[];
    const _rcCats = catIds.length
      ? await this.vendors.manager
          .getRepository(Category)
          .find({
            where: { id: In(catIds) },
            select: { id: true, slug: true },
          })
          .catch(() => [] as Category[])
      : [];
    const _rcSlugById = new Map(_rcCats.map((c) => [c.id, c.slug]));
    return rows.map((r) => {
      const _rv = venById.get(r.vendorId);
      const _ro = userById.get(_rv?.ownerId ?? '');
      return {
        ...r,
        receiptPhotoWarning: r.receiptPhotoUnfetchable
          ? 'صورة الإيصال مش بتفتح عند النظام ففحص تكرار الصورة اتخطّى — راجع الرقم والصورة بنفسك قبل ما تأكد'
          : null,
        vendorName: _rv?.nameAr ?? null,
        ownerName: _ro?.fullName ?? null,
        ownerPhone: _ro?.phone ?? null,
        ownerTitle: vendorTitleFor(
          _rcSlugById.get(_rv?.categoryId ?? '') ?? null,
          normalizeGender(_ro?.gender),
        ),
      };
    });
  }

  /** دفع المستحقات (أحمد 2026-12-08 22:24): محفظة المالك تتبّع
   *  المستحق بانتظار التأكيد — كل إيصال معلّق بند فيها (pending +
   *  pendingTotal)؛ التأكيد يصفّر البند (يختفي من pending) والرفض
   *  يلغيه بلا مال محصّل. collected = ما حُصّل فعلًا من دفتر
   *  المدفوعات (اشتراك/عمولة، كل الوقت والشهر الحالي). المالك فقط. */
  async ownerWallet(user: AuthedUser) {
    await this.assertOwner(user, 'subscriptions.manage');
    const pending = await this.listPendingSubscriptionReceipts();
    const pendingTotal = round2(
      pending.reduce((a, r) => a + Number(r.amount ?? 0), 0),
    );
    // Capacity-debt (capacity-adv5 P1-2): collected totals are one
    // SQL aggregate instead of loading EVERY payment row into JS.
    // Month bounds are the same local-calendar month monthOf()
    // used: [first of month, first of next month) in server time.
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const agg = await this.payments
      .createQueryBuilder('p')
      .select(
        `COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'subscription'), 0)`,
        'subLife',
      )
      .addSelect(
        `COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'commission'), 0)`,
        'commLife',
      )
      .addSelect(
        `COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'subscription' AND p."paidAt" >= :monthStart AND p."paidAt" < :monthEnd), 0)`,
        'subMonth',
      )
      .addSelect(
        `COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'commission' AND p."paidAt" >= :monthStart AND p."paidAt" < :monthEnd), 0)`,
        'commMonth',
      )
      .setParameters({ monthStart, monthEnd })
      .getRawOne<{
        subLife: string;
        commLife: string;
        subMonth: string;
        commMonth: string;
      }>();
    return {
      pending,
      pendingTotal,
      pendingCount: pending.length,
      collected: {
        subscriptionLifetime: round2(Number(agg?.subLife ?? 0)),
        commissionLifetime: round2(Number(agg?.commLife ?? 0)),
        subscriptionThisMonth: round2(Number(agg?.subMonth ?? 0)),
        commissionThisMonth: round2(Number(agg?.commMonth ?? 0)),
      },
    };
  }

  /** دفع المستحقات: إيصالات تاجر واحد (معلّق/مؤكد/مرفوض) — يراها
   *  التاجر نفسه أو المالك؛ تاجر آخر 403. */
  async vendorReceipts(user: AuthedUser, vendorId: string) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    await this.assertCanSubmitDuesReceipt(user, v);
    const rows = await this.subReceipts.find({
      where: { vendorId },
      order: { createdAt: 'DESC' },
      // Subs-wallet adv5 P2-13: bounded read (newest 500).
      take: 500,
    });
    return rows.map((r) => ({ ...r, vendorName: v.nameAr }));
  }
  /** بوابة البطاقة (OFF افتراضيًا): webhook موقّع أكّد الدفع، فالتسوية
   *  تمر بنفس تأكيد الإيصال الأصلي (finalize/كشوف/إشعارات) بلا
   *  خطوة مالك يدوية وبلا step-up — التوقيع هو الإثبات. */
  async settleCardGatewayReceipt(receiptId: string) {
    const pre = UUID_RE.test(receiptId)
      ? await this.subReceipts.findOne({ where: { id: receiptId } })
      : null;
    if (!pre) throw new NotFoundException('إيصال الاشتراك غير موجود');
    if (pre.status === 'confirmed') return { ...pre, alreadySettled: true };
    const v = await this.vendors.findOne({ where: { id: pre.vendorId } });
    const payer = { id: v?.ownerId ?? pre.submittedBy } as AuthedUser;
    const keys = [
      `sub-receipt:${receiptId}`,
      pre.kind === 'commission'
        ? `commission-pay:${pre.vendorId}`
        : `sub-pay:${pre.vendorId}`,
    ];
    return runReceiptSerialized(keys, () =>
      this.withVendorMoneyLock(
        pre.kind === 'commission'
          ? `commission-pay:${pre.vendorId}`
          : `sub-pay:${pre.vendorId}`,
        () =>
          this.confirmSubscriptionReceiptLocked(
            payer,
            receiptId,
            'دفع بالبطاقة مؤكد من بوابة الدفع (webhook موقّع)',
            true,
          ),
      ),
    );
  }
  /** عكس استرداد بطاقة لاشتراك/عمولة: قيد سالب + إعادة فتح كشوف
   *  العمولة من الأحدث، فالمستحق يرجع ظاهرًا ولا يختفي. */
  async reverseCardGatewayReceiptRefund(
    receiptId: string,
    amount: number,
    opts: {
      marker?: string | null;
      full?: boolean;
      cumulativeMinor?: number;
    } = {},
  ) {
    const r = await this.subReceipts.findOne({ where: { id: receiptId } });
    if (!r || !(amount > 0)) return;
    // Money-adversarial-3 P1-4: ledger reversal + commission
    // statement re-open + subscription coverage shrink + the
    // applied-marker commit in ONE transaction. A crash-retry
    // finds the marker and does not reverse twice (the old code
    // had no marker for non-order purposes and the negative
    // ledger row was silently dropped by recordPayment).
    const applied = await this.moneyTx(async (em) => {
      const audit = this.moneyRepo(em, AuditLog, this.audit);
      // Prior reversals of THIS receipt (targeted by receiptId
      // detail; legacy markers without it fall back to the
      // marker scan in auditRowsByDetail's fake path only).
      const priorForReceipt: AuditLike[] = await auditRowsByDetail(
        audit as never,
        'card_gateway.refund_applied',
        'receiptId',
        r.id,
      ).catch(() => []);
      if (
        opts.marker &&
        (priorForReceipt.some(
          (a) =>
            ((a.details ?? {}) as { marker?: string }).marker === opts.marker,
        ) ||
          (await auditMarkerExists(
            audit as never,
            'card_gateway.refund_applied',
            opts.marker,
          ).catch(() => false)))
      )
        return false;
      await this.recordPayment(
        {
          vendorId: r.vendorId,
          subscriptionId: r.subscriptionId ?? null,
          kind: r.kind,
          amount: -amount,
          method: 'card_gateway_refund',
          paidAt: new Date(),
        },
        em,
      );
      if (r.kind === 'commission') {
        let left = amount;
        const stmtRepo = this.moneyRepo(
          em,
          CommissionStatement,
          this.commissionStatements,
        );
        const stmts = await stmtRepo.find({
          where: { vendorId: r.vendorId },
          order: { createdAt: 'DESC' },
        });
        for (const st of stmts) {
          if (left <= 0.009) break;
          const paid = Number(st.paidAmount || 0);
          if (paid <= 0) continue;
          const take = Math.min(paid, left);
          st.paidAmount = round2(paid - take);
          st.status =
            st.paidAmount <= 0.009
              ? 'pending'
              : st.paidAmount + 0.009 >= Number(st.amount)
                ? 'paid'
                : 'partial';
          await stmtRepo.save(st);
          left = round2(left - take);
        }
      }
      let shrinkDaysApplied = 0;
      let shrinkWindowDays: number | null = null;
      let shrinkOriginalEndsAt: string | null = null;
      if (r.kind === 'subscription' && r.subscriptionId) {
        // Coverage follows the money — CUMULATIVELY (adv4 P2-3):
        // target shrink = windowDays x (cumulative refunded /
        // receipt amount); this reversal moves endsAt only by
        // target minus what prior reversals already shrank. The
        // old per-event share of a FULL window double-shrank
        // (partial 30% = 9d, then full remainder = another 30d
        // on a 30d window, eating a stacked renewal).
        const subs = this.moneyRepo(em, Subscription, this.subs);
        const sub = await subs.findOne({ where: { id: r.subscriptionId } });
        if (sub && sub.status !== 'cancelled') {
          const receiptAmount = Math.max(0.01, Number(r.amount ?? amount));
          const priorShrunk = priorForReceipt.reduce(
            (sum: number, a) =>
              sum +
              Number(
                ((a.details ?? {}) as { shrinkDays?: number }).shrinkDays ?? 0,
              ),
            0,
          );
          const priorRefunded = priorForReceipt.reduce(
            (sum: number, a) =>
              sum +
              Number(((a.details ?? {}) as { amount?: number }).amount ?? 0),
            0,
          );
          const cumulative =
            opts.cumulativeMinor != null
              ? opts.cumulativeMinor / 100
              : priorRefunded + amount;
          const priorWindow = priorForReceipt
            .map(
              (a) =>
                (a.details ?? {}) as {
                  windowDays?: number;
                  originalEndsAt?: string;
                },
            )
            .find((d) => d.windowDays);
          const payments = this.moneyRepo(
            em,
            SubscriptionPayment,
            this.payments,
          );
          const rows = await payments.find({
            where: { vendorId: r.vendorId, kind: 'subscription' },
          });
          const windowRow = rows
            .filter(
              (x) =>
                Number(x.amount) > 0 &&
                x.periodStart &&
                x.periodEnd &&
                (dayStr(x.periodEnd) === dayStr(sub.endsAt) ||
                  (priorWindow?.originalEndsAt != null &&
                    dayStr(x.periodEnd) === priorWindow.originalEndsAt)),
            )
            .sort(
              (a, b) => +new Date(b.paidAt ?? 0) - +new Date(a.paidAt ?? 0),
            )[0];
          const windowDays =
            priorWindow?.windowDays ??
            (windowRow
              ? Math.max(
                  1,
                  // Money-adv5 P2-3: periodEnd is EXCLUSIVE since
                  // subs-extra (first day after coverage) — the
                  // old +1 made a 30-day window 31 and over-shrank.
                  Math.round(
                    (new Date(dayStr(windowRow.periodEnd)!).getTime() -
                      new Date(dayStr(windowRow.periodStart)!).getTime()) /
                      86400000,
                  ),
                )
              : 30);
          shrinkWindowDays = windowDays;
          shrinkOriginalEndsAt =
            priorWindow?.originalEndsAt ??
            (windowRow ? dayStr(windowRow.periodEnd) : dayStr(sub.endsAt));
          const share = opts.full ? 1 : Math.min(1, cumulative / receiptAmount);
          const targetShrink = Math.min(
            windowDays,
            Math.round(windowDays * share),
          );
          shrinkDaysApplied = Math.max(0, targetShrink - priorShrunk);
          if (shrinkDaysApplied > 0) {
            sub.endsAt = addCalendarDays(
              String(sub.endsAt).slice(0, 10),
              -shrinkDaysApplied,
            );
            if (sub.endsAt < dayStr(new Date())! && sub.status === 'active')
              sub.status = 'past_due';
            await subs.save(sub);
          }
        }
      }
      if (opts.marker)
        await audit.save(
          audit.create({
            actorId: r.vendorId,
            action: 'card_gateway.refund_applied',
            resourceType: 'subscription_receipt',
            resourceId: r.id,
            details: {
              marker: opts.marker,
              amount,
              kind: r.kind,
              receiptId: r.id,
              sessionId: opts.marker.split(':')[1] ?? null,
              shrinkDays: shrinkDaysApplied,
              windowDays: shrinkWindowDays,
              originalEndsAt: shrinkOriginalEndsAt,
            },
          }),
        );
      return true;
    });
    if (!applied) return;
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (v)
      await this.notify(
        v.ownerId,
        r.kind === 'commission' ? 'commission' : 'subscription',
        'تم استرداد دفعة بطاقة',
        `رجع ${amount} جنيه لبطاقتك من دفعة «${v.nameAr}» — والمستحق اتعدّل على طول.`,
        {
          vendorId: v.id,
          amount,
          method: 'card_gateway_refund',
          senderName: 'مالك المنصة',
        },
      );
  }
  /** تحقق مبلغ دفع شركة بالبطاقة قبل فتح صفحة البوابة: صاحب الشركة
   *  بس، والمبلغ لا يتجاوز المستحق الحالي (اشتراك الشهر/العمولة). */
  async cardGatewayCompanyCheckout(
    companyId: string,
    payerId: string,
    kind: 'subscription' | 'commission',
    amountMinor?: number,
  ): Promise<{ amountMinor: number; stage: string; cardAllowed: boolean }> {
    if (!UUID_RE.test(companyId))
      throw new NotFoundException('شركة التوصيل غير موجودة');
    const c = await this.companies.findOne({ where: { id: companyId } });
    if (!c) throw new NotFoundException('شركة التوصيل غير موجودة');
    const ownerId =
      c.ownerUserId ??
      (c.vendorId
        ? (await this.vendors.findOne({ where: { id: c.vendorId } }))?.ownerId
        : null);
    if (!ownerId || ownerId !== payerId)
      throw new NotFoundException('شركة التوصيل غير موجودة');
    const billing = await this.getDeliveryCompanyBilling(
      companyId,
      { id: payerId } as AuthedUser,
      null,
      null,
    );
    if (!billing.billable)
      throw new BadRequestException(
        'الشركة ملهاش نموذج فوترة — حدّد شروط الاشتراك/العمولة الأول',
      );
    const due =
      kind === 'commission'
        ? Math.max(0, round2(billing.commission.balance))
        : Math.max(0, round2(billing.subscription.totalDue));
    if (due <= 0) throw new BadRequestException('مفيش مستحق على الشركة دلوقتي');
    const amount = amountMinor != null ? amountMinor / 100 : due;
    if (!(amount > 0) || amount > due + 0.009)
      throw new BadRequestException(
        `المبلغ أكبر من المستحق على الشركة (${due})`,
      );
    // Coverage-card P1-6/P2-15: stage identifies THIS obligation
    // (earliest unpaid month + paid-so-far, or cumulative
    // commission accrued/paid/orders) so recurring dues are not
    // blocked by the first settled card session; a linked
    // vendor who excluded card_gateway blocks company card pay.
    const paymentCount = await this.companyPayments
      .find({ where: { companyId } })
      .then((rows) => rows.length)
      .catch(() => 0);
    const stage =
      kind === 'subscription'
        ? (() => {
            const month = billing.subscription.months.find(
              (m) => m.due > 0.009,
            );
            return `sub:${month?.month ?? 'none'}:${Math.round((month?.paid ?? 0) * 100)}:${paymentCount}`;
          })()
        : `comm:${Math.round(billing.commission.totalAccrued * 100)}:${Math.round(billing.commission.totalPaid * 100)}:${billing.commission.orders.length}:${paymentCount}`;
    let cardAllowed = true;
    if (c.vendorId) {
      const v = await this.vendors.findOne({ where: { id: c.vendorId } });
      cardAllowed = !!v?.enabledPaymentMethods?.includes('card_gateway');
    }
    return { amountMinor: Math.round(amount * 100), stage, cardAllowed };
  }
  async settleCardGatewayCompanyPayment(
    companyId: string,
    kind: 'subscription' | 'commission',
    amount: number,
    payerId: string,
    idempotencyKey: string,
  ) {
    const now = new Date();
    const periodStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    return this.recordDeliveryCompanyPayment(
      companyId,
      { id: payerId } as AuthedUser,
      {
        kind,
        amount,
        method: 'card_gateway',
        periodStart: kind === 'subscription' ? periodStart : undefined,
        idempotencyKey,
      },
      true,
    );
  }
  async reverseCardGatewayCompanyPayment(
    companyId: string,
    kind: 'subscription' | 'commission',
    amount: number,
    payerId: string,
    opts: { marker?: string | null; full?: boolean } = {},
  ) {
    if (!(amount > 0)) return;
    const now = new Date();
    const periodStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    // Money-adversarial-3 P1-4: negative row + applied-marker in
    // one transaction; crash-retry finds the marker, no double.
    await this.moneyTx(async (em) => {
      const audit = this.moneyRepo(em, AuditLog, this.audit);
      if (
        opts.marker &&
        (await auditMarkerExists(
          audit as never,
          'card_gateway.refund_applied',
          opts.marker,
        ).catch(() => false))
      )
        return;
      const payments = this.moneyRepo(
        em,
        DeliveryCompanyPayment,
        this.companyPayments,
      );
      await payments.save(
        payments.create({
          companyId,
          kind,
          amount: -amount,
          method: 'card_gateway_refund',
          paidAt: now,
          periodStart: kind === 'subscription' ? periodStart : null,
          periodEnd: null,
          source: 'live',
        }),
      );
      await audit.save(
        audit.create({
          actorId: payerId,
          action: 'delivery_company.payment_recorded',
          resourceType: 'delivery_company',
          resourceId: companyId,
          details: {
            kind,
            amount: -amount,
            method: 'card_gateway_refund',
            companyId,
          },
        }),
      );
      if (opts.marker)
        await audit.save(
          audit.create({
            actorId: payerId,
            action: 'card_gateway.refund_applied',
            resourceType: 'delivery_company',
            resourceId: companyId,
            details: {
              marker: opts.marker,
              amount,
              kind,
              sessionId: opts.marker.split(':')[1] ?? null,
            },
          }),
        );
    });
  }
  /** Owner-only: confirm a pending receipt — THIS is the only step
   *  that writes money: the ledger row + paid subscription + vendor
   *  reactivation, all via finalizeSubscriptionPayment. Refuses when
   *  the month is already paid (double-submit / double-confirm).
   *  R65 — a COMMISSION receipt confirms into the commission ledger
   *  ONLY: a ledger row kind='commission' with NO subscription-month
   *  binding and NO reactivation (finalizeSubscriptionPayment is the
   *  subscription path and must never run here). The amount is
   *  re-checked against the CURRENT owed at confirm time: a cash
   *  payment recorded after the submit could have shrunk the owed
   *  below the receipt amount — confirming it would overpay.
   *  Revenue-followup-2 W1 — ALREADY-SETTLED confirm: when the
   *  shrinkage IS the receipt itself (the manual path settled the
   *  very obligation the receipt evidences after the vendor
   *  submitted it), the receipt is confirmed WITHOUT a second ledger
   *  row — no double-count — audited under its own distinct action
   *  ('commission.receipt_already_settled' /
   *  'subscription.receipt_already_settled': no money moves at this
   *  confirm, so it must NOT write '*.receipt_confirmed', and a
   *  genuinely-paid receipt must NOT be '*.receipt_rejected').
   *  Only a receipt whose amount is NOT covered by post-submit
   *  payments is still refused (genuine over-owed: the owner rejects
   *  it or records the remainder first). The subscription branch has
   *  the same shape: a receipt whose month was settled manually after
   *  submission confirms without re-running
   *  finalizeSubscriptionPayment. */
  async confirmSubscriptionReceipt(
    admin: AuthedUser,
    id: string,
    reason?: string,
  ) {
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // Batch2 ADM-010: confirm/reject both require a reason (audit).
    if (!String(reason ?? '').trim())
      throw new BadRequestException(
        'اكتب سبب التأكيد — السبب إلزامي ويتسجّل في سجل التدقيق',
      );
    // R3 F1a (D117/D204) — serialised per receipt; one winner
    // extends paidUntil by exactly one month, losers Arabic 409.
    // Also serialised per vendor against manual cash-paid /
    // commission cash-paid (same money, other door).
    const pre = UUID_RE.test(id)
      ? await this.subReceipts.findOne({ where: { id } })
      : null;
    const keys = [`sub-receipt:${id}`];
    if (pre) {
      keys.push(
        pre.kind === 'commission'
          ? `commission-pay:${pre.vendorId}`
          : `sub-pay:${pre.vendorId}`,
      );
    }
    return runReceiptSerialized(keys, () =>
      this.withVendorMoneyLock(
        pre
          ? pre.kind === 'commission'
            ? `commission-pay:${pre.vendorId}`
            : `sub-pay:${pre.vendorId}`
          : null,
        () =>
          this.confirmSubscriptionReceiptLocked(
            admin,
            id,
            String(reason).trim(),
          ),
      ),
    );
  }
  private async confirmSubscriptionReceiptLocked(
    admin: AuthedUser,
    id: string,
    reason?: string,
    viaCardGateway = false,
  ) {
    // Security finish-32 (2026-12-08) — R35 (D-65): confirming a
    // receipt writes money to the ledger (finalizeSubscriptionPayment)
    // and re-activates the vendor: owner-only, like markCashPaid.
    // The route guard (`subscriptions.manage`) is grantable to staff.
    if (!viaCardGateway) await this.assertOwner(admin, 'subscriptions.manage');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id))
      throw new NotFoundException('إيصال الاشتراك غير موجود');
    const r = await this.subReceipts.findOne({ where: { id } });
    if (!r) throw new NotFoundException('إيصال الاشتراك غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    const _rv = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (_rv && !viaCardGateway)
      await assertNotSelfDealing(this.ds, admin, _rv.ownerId);
    if (r.status !== 'pending') {
      throw new ConflictException(
        RECEIPT_CONFLICT_AR.subscriptionReceiptDecided(
          r.status === 'confirmed' ? 'مؤكد' : 'مرفوض',
        ),
      );
    }
    // No self-approval (2026-12-15): a delegated holder never
    // confirms his own activity's subscription/commission receipt.
    const receiptVendor = await this.vendors.findOne({
      where: { id: r.vendorId },
    });
    if (!viaCardGateway)
      await assertNotSelfDealing(this.ds, admin, receiptVendor?.ownerId);
    if (r.kind === 'commission') {
      const v = await this.vendors.findOne({ where: { id: r.vendorId } });
      if (!v) throw new NotFoundException('النشاط غير موجود');
      const summary = await this.subscriptionSummary(v, null, null);
      const owed = Number(summary.commissionOwed ?? 0);
      // Subs-wallet adv5 P1-2: the confirm cap is the SAME cap
      // submit used — max(summary owed, open-statement remaining).
      // A subscription-only vendor with a historical open
      // statement could submit but never confirm (owed=0), so
      // the receipt stranded pending although money arrived.
      const openStatements = await this.commissionStatements
        .find({
          where: { vendorId: r.vendorId, status: In(['pending', 'partial']) },
        })
        .catch(() => [] as CommissionStatement[]);
      const openRemaining = round2(
        openStatements.reduce(
          (a, st) =>
            a + Math.max(0, round2(Number(st.amount) - Number(st.paidAmount))),
          0,
        ),
      );
      const owedCap = Math.max(owed, openRemaining);
      if (Number(r.amount) > owedCap + 0.009) {
        // Revenue-followup-2 W1 — ALREADY-SETTLED confirm: the
        // receipt's money may already have arrived through the MANUAL
        // path (markCommissionCashPaid) after the vendor submitted
        // it. The manual settlement writes the ledger row and drops
        // the owed below the receipt amount, so the plain re-check
        // above would strand the receipt pending forever with no
        // owner action that clears it (live vendor B: 1 EGP receipt,
        // owed 0 after a manual settle — confirm failed with the red
        // toast below). A receipt is already-settled when the
        // commission paid AFTER it was submitted covers its amount:
        // confirm it WITHOUT a second ledger row (that would
        // double-count the money), audit it under its own distinct
        // action ('commission.receipt_already_settled'), and tell the
        // vendor. Only when the
        // post-submit payments do NOT cover the amount is the receipt
        // genuinely over-owed — the owner rejects it or records the
        // remainder first. Note the check is money-arrived, not
        // owed-is-0: an owed of 0 caused by a model switch (or a
        // cancelled order) settles nothing and must still refuse.
        const poolPayments = (
          await this.payments.find({ where: { vendorId: r.vendorId } })
        ).filter(
          (p) =>
            p.kind === 'commission' &&
            new Date(p.paidAt) >= new Date(r.createdAt),
        );
        const paidSinceSubmit = poolPayments.reduce(
          (a, p) => a + Number(p.amount),
          0,
        );
        // Gap ops F: money already allocated to an earlier
        // already-settled receipt cannot settle this one too.
        const pool = await this.alreadySettledPool(r, poolPayments);
        if (Number(r.amount) > pool.available + 0.009) {
          throw new ConflictException(
            `مبلغ الإيصال ${Number(r.amount)} أكبر من العمولة المستحقة (${owedCap}) — يمكن جزء منها اتدفع أصلًا`,
          );
        }
        const actorName = await this.auditActorName(admin.id);
        await this.moneyTx(async (em) => {
          await this.claimSubReceipt(
            r,
            'confirmed',
            { confirmedBy: admin.id, confirmedAt: new Date() },
            em,
          );
          const audit = this.moneyRepo(em, AuditLog, this.audit);
          await audit.save(
            audit.create({
              actorId: admin.id,
              actorName,
              action: 'commission.receipt_already_settled',
              resourceType: 'subscription_payment_receipt',
              resourceId: r.id,
              resourceName: v?.nameAr ?? null,
              details: {
                vendorId: r.vendorId,
                reason: reason ?? null,
                amount: Number(r.amount),
                method: r.method,
                receiptNumber: r.receiptNumber ?? null,
                settledVia: 'commission.cash_paid',
                paidSinceSubmit: round2(paidSinceSubmit),
                consumedAllocations: pool.allocations,
              },
            }),
          );
        });
        // Money already arrived via the manual path: if that path
        // left the vendor frozen, settling this receipt must still
        // unfreeze when no open statement remains.
        try {
          await this.maybeUnfreezeAfterCommissionPayment(r.vendorId);
        } catch (e) {
          console.error(
            '[commission-unfreeze] auto-unfreeze failed after already-settled confirm',
            r.vendorId,
            e,
          );
        }
        // F32: via notify() — adds sender + best-effort push.
        await this.notify(
          v.ownerId,
          'commission',
          'تم تأكيد إيصال عمولتك',
          `أكّد المالك استلام عمولة ${Number(r.amount)} جنيه (${paymentMethodAr(r.method)}) من نشاط «${v.nameAr}».`,
          {
            vendorId: v.id,
            subscriptionReceiptId: r.id,
            amount: Number(r.amount),
            method: r.method,
            alreadySettled: true,
            senderName: 'مالك المنصة',
          },
        );
        await this.notifyTeamPaymentsView(
          v,
          'commission',
          'تم تأكيد إيصال عمولة نشاطكم',
          `أكّد المالك استلام عمولة ${Number(r.amount)} جنيه (${paymentMethodAr(r.method)}) من نشاط «${v.nameAr}».`,
          {
            vendorId: v.id,
            subscriptionReceiptId: r.id,
            amount: Number(r.amount),
            method: r.method,
            senderName: 'مالك المنصة',
          },
        );
        return { ...r, alreadySettled: true };
      }
      // Subs-wallet adv5 P1-7: claim + ledger + statement apply +
      // audit in ONE money transaction. Before, a statement-apply
      // failure reverted the claim to pending but the ledger row
      // stayed written, and the retry fell into already-settled
      // with the statements never applied.
      const actorName = await this.auditActorName(admin.id);
      try {
        await this.moneyTx(async (em) => {
          await this.claimSubReceipt(
            r,
            'confirmed',
            { confirmedBy: admin.id, confirmedAt: new Date() },
            em,
          );
          await this.recordPayment(
            {
              vendorId: r.vendorId,
              subscriptionId: null,
              kind: 'commission',
              amount: Number(r.amount),
              method: r.method,
              paidAt: new Date(),
            },
            em,
          );
          await this.applyCommissionPaymentToStatements(
            r.vendorId,
            Number(r.amount),
            em,
          );
          const audit = this.moneyRepo(em, AuditLog, this.audit);
          await audit.save(
            audit.create({
              actorId: admin.id,
              actorName,
              action: 'commission.receipt_confirmed',
              resourceType: 'subscription_payment_receipt',
              resourceId: r.id,
              resourceName: v?.nameAr ?? null,
              details: {
                vendorId: r.vendorId,
                amount: Number(r.amount),
                method: r.method,
                receiptNumber: r.receiptNumber ?? null,
                reason: reason ?? null,
              },
            }),
          );
        });
      } catch (e) {
        r.status = 'pending';
        throw e;
      }
      // Unfreeze reads the committed ledger (statement apply
      // inside the tx defers it, same as markCommissionCashPaid).
      try {
        await this.maybeUnfreezeAfterCommissionPayment(r.vendorId);
      } catch (e) {
        // الدفعة اتسجلت — الفك اليدوي موجود، بس الفشل ما يبقاش صامت
        console.error(
          '[commission-unfreeze] auto-unfreeze failed after receipt confirm',
          r.vendorId,
          e,
        );
      }
      // F32: via notify() — adds sender + best-effort push.
      await this.notify(
        v.ownerId,
        'commission',
        'تم تأكيد إيصال عمولتك',
        `أكّد المالك استلام عمولة ${Number(r.amount)} جنيه (${paymentMethodAr(r.method)}) من نشاط «${v.nameAr}».`,
        {
          vendorId: v.id,
          subscriptionReceiptId: r.id,
          amount: Number(r.amount),
          method: r.method,
          senderName: 'مالك المنصة',
        },
      );
      await this.notifyTeamPaymentsView(
        v,
        'commission',
        'تم تأكيد إيصال عمولة نشاطكم',
        `أكّد المالك استلام عمولة ${Number(r.amount)} جنيه (${paymentMethodAr(r.method)}) من نشاط «${v.nameAr}».`,
        {
          vendorId: v.id,
          subscriptionReceiptId: r.id,
          amount: Number(r.amount),
          method: r.method,
          senderName: 'مالك المنصة',
        },
      );
      return { ...r };
    }
    // النموذج المتدحرج (أحمد 2026-12-09) — «تسوية مسبقة» تُقاس
    // بالمال لا بالشهر التقويمي: شهر الإيصال قد يكون سُدّد فعلًا بعد
    // تقديمه عبر مسار يدوي (markCashPaid / recordSubscriptionPayment)
    // — فتأكيد الإيصال عندها لا يكتب صف دفتر ثانيًا (ازدواج) بل
    // يغلقه كـ already-settled. الحارس القديم (paidMonths.has
    // receiptMonth) كان يقيس الشهر نفسه؛ والحارس الجديد يقيس وصول
    // المال: مجموع دفعات الاشتراك المسجلة بعد تقديم الإيصال يغطي
    // مبلغه. ملاحظة: لا حارس «الشهر الحالي مدفوع» بعد اليوم —
    // التأكيد المتأخر لإيصال شهر قديم يشتري شهرًا جديدًا من لحظة
    // التأكيد (متدحرج)، لا 409.
    const _cancelCheck = r.subscriptionId
      ? await this.subs.findOne({ where: { id: r.subscriptionId } })
      : await this.vendorSubscription(r.vendorId);
    if (_cancelCheck && _cancelCheck.status === 'cancelled') {
      throw new ConflictException(
        'الاشتراك ده ملغي — ارفض الإيصال واعمل اشتراك جديد بدلًا منه',
      );
    }
    const subPayments = (
      await this.payments.find({ where: { vendorId: r.vendorId } })
    ).filter((p) => p.kind === 'subscription');
    const poolPayments = subPayments.filter(
      (p) => new Date(p.paidAt) >= new Date(r.createdAt),
    );
    // Gap ops F: only the UNALLOCATED part of the pool can settle
    // this receipt — money an earlier already-settled receipt
    // consumed is spent, so this receipt then confirms normally
    // (its own ledger row) instead of closing free on the same
    // manual payment.
    const pool = await this.alreadySettledPool(r, poolPayments);
    const receiptMonth = this.monthOf(new Date(r.createdAt));
    if (Number(r.amount) <= pool.available + 0.009) {
      const v = await this.vendors.findOne({ where: { id: r.vendorId } });
      const actorName = await this.auditActorName(admin.id);
      await this.moneyTx(async (em) => {
        await this.claimSubReceipt(
          r,
          'confirmed',
          { confirmedBy: admin.id, confirmedAt: new Date() },
          em,
        );
        const audit = this.moneyRepo(em, AuditLog, this.audit);
        await audit.save(
          audit.create({
            actorId: admin.id,
            actorName,
            action: 'subscription.receipt_already_settled',
            resourceType: 'subscription_payment_receipt',
            resourceId: r.id,
            resourceName: v?.nameAr ?? null,
            details: {
              vendorId: r.vendorId,
              amount: Number(r.amount),
              method: r.method,
              receiptNumber: r.receiptNumber ?? null,
              receiptMonth,
              settledVia: 'manual',
              consumedAllocations: pool.allocations,
            },
          }),
        );
      });
      if (v) {
        // F32: via notify() — adds sender + best-effort push.
        await this.notify(
          v.ownerId,
          'subscription',
          'تم تسجيل دفعة اشتراكك',
          `سجّل المالك استلام اشتراك «${v.nameAr}» (${paymentMethodAr(r.method)}) — حسابك نشط.`,
          {
            vendorId: v.id,
            subscriptionId: r.subscriptionId ?? null,
            method: r.method,
            subscriptionReceiptId: r.id,
            alreadySettled: true,
            senderName: 'مالك المنصة',
          },
        );
        await this.notifyTeamPaymentsView(
          v,
          'subscription',
          'تم تسجيل دفعة اشتراك نشاطكم',
          `سجّل المالك استلام اشتراك «${v.nameAr}» (${paymentMethodAr(r.method)}).`,
          {
            vendorId: v.id,
            method: r.method,
            subscriptionReceiptId: r.id,
            senderName: 'مالك المنصة',
          },
        );
      }
      await this.onSubscriptionPaymentConfirmed(r.vendorId, admin.id);
      return { ...r, alreadySettled: true };
    }
    const s = r.subscriptionId
      ? await this.subs.findOne({ where: { id: r.subscriptionId } })
      : await this.vendorSubscription(r.vendorId).then((x) =>
          x ? this.subs.findOne({ where: { id: x.id } }) : null,
        );
    if (!s) throw new NotFoundException('الاشتراك غير موجود');
    // تدفق التفعيل/الرسوم: إيصال بمبلغ الشروط المعلّقة يطبّقها قبل
    // كتابة الدفتر عشان المبلغ المسجل يكون الجديد؛ ورسوم مستقبلية
    // مدفوعة بدري شهرها يبتدي من تاريخ التنفيذ، والقديم شغال لحدّه.
    {
      const vrow = await this.vendors.findOne({ where: { id: r.vendorId } });
      const p = vrow ? normalizePendingTerms(vrow.pendingTerms) : null;
      const today = dayStr(new Date())!;
      if (
        vrow &&
        p &&
        p.amountMonthly > 0 &&
        Math.abs(p.amountMonthly - Number(r.amount)) <= 0.009
      ) {
        if (
          p.kind === 'fee_change' &&
          p.effectiveDate &&
          today < p.effectiveDate
        ) {
          // Subs-wallet adv5 P1-7: claim + ledger + audit atomic
          // (was claim, then ledger, then audit outside — a late
          // failure left a confirmed receipt + 500 + 409 retry).
          const actorName = await this.auditActorName(admin.id);
          try {
            await this.moneyTx(async (em) => {
              await this.claimSubReceipt(
                r,
                'confirmed',
                { confirmedBy: admin.id, confirmedAt: new Date() },
                em,
              );
              await this.recordPayment(
                {
                  vendorId: r.vendorId,
                  subscriptionId: s.id,
                  kind: 'subscription',
                  amount: Number(r.amount),
                  method: r.method,
                  paidAt: new Date(),
                  period: {
                    first: p.effectiveDate!,
                    last: addCalendarMonth(p.effectiveDate!, 1),
                  },
                },
                em,
              );
              const audit = this.moneyRepo(em, AuditLog, this.audit);
              await audit.save(
                audit.create({
                  actorId: admin.id,
                  actorName,
                  action: 'subscription.receipt_confirmed',
                  resourceType: 'subscription_payment_receipt',
                  resourceId: r.id,
                  resourceName: vrow.nameAr,
                  details: {
                    vendorId: r.vendorId,
                    amount: Number(r.amount),
                    method: r.method,
                    receiptNumber: r.receiptNumber ?? null,
                    feeChangeEffectiveDate: p.effectiveDate,
                  },
                }),
              );
            });
          } catch (e) {
            r.status = 'pending';
            throw e;
          }
          await this.onSubscriptionPaymentConfirmed(r.vendorId, admin.id);
          return { ...r };
        }
        await this.applyPendingTerms(vrow, p);
      }
    }
    // Subs-wallet adv5 P1-7: the receipt claim rides INSIDE
    // finalize's money transaction (claimReceipt) — no separate
    // committed claim to strand on a crash.
    try {
      await this.finalizeSubscriptionPayment(s, {
        method: r.method,
        admin,
        auditAction: 'subscription.receipt_confirmed',
        amount: Number(r.amount),
        auditDetails: {
          receiptId: r.id,
          receiptNumber: r.receiptNumber ?? null,
          reason: reason ?? null,
        },
        receiptId: r.id,
        claimReceipt: r,
      });
    } catch (e) {
      r.status = 'pending';
      throw e;
    }
    return { ...r };
  }
  /** Owner-only: reject a pending receipt (money never moved — no
   *  ledger write, no status change). The vendor is told why. */
  async rejectSubscriptionReceipt(
    admin: AuthedUser,
    id: string,
    reason?: string,
  ) {
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    if (!String(reason ?? '').trim())
      throw new BadRequestException(
        'اكتب سبب الرفض — السبب إلزامي ويتسجّل في سجل التدقيق',
      );
    return runReceiptSerialized([`sub-receipt:${id}`], () =>
      this.rejectSubscriptionReceiptLocked(admin, id, reason),
    );
  }
  private async rejectSubscriptionReceiptLocked(
    admin: AuthedUser,
    id: string,
    reason?: string,
  ) {
    // Security finish-32 (2026-12-08) — R35 (D-65): same owner-only
    // rule as confirmSubscriptionReceipt above (the route guard
    // `subscriptions.manage` is grantable to staff).
    await this.assertOwner(admin, 'subscriptions.manage');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id))
      throw new NotFoundException('إيصال الاشتراك غير موجود');
    const r = await this.subReceipts.findOne({ where: { id } });
    if (!r) throw new NotFoundException('إيصال الاشتراك غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    const _rv = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (_rv) await assertNotSelfDealing(this.ds, admin, _rv.ownerId);
    if (r.status !== 'pending') {
      throw new ConflictException(
        RECEIPT_CONFLICT_AR.subscriptionReceiptDecided(
          r.status === 'confirmed' ? 'مؤكد' : 'مرفوض',
        ),
      );
    }
    const rejectVendor = await this.vendors.findOne({
      where: { id: r.vendorId },
    });
    await assertNotSelfDealing(this.ds, admin, rejectVendor?.ownerId);
    await this.claimSubReceipt(r, 'rejected', {
      rejectReason: String(reason ?? '').trim() || null,
    });
    // R65 — a commission receipt is rejected with commission wording
    // and its own audit action (the money never moved either way).
    const isCommission = r.kind === 'commission';
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (v) {
      // F32: via notify() — adds sender + best-effort push.
      await this.notify(
        v.ownerId,
        isCommission ? 'commission' : 'subscription',
        isCommission ? 'إيصال عمولتك لم يُعتمد' : 'إيصال اشتراكك لم يُعتمد',
        isCommission
          ? `لم يعتمد المالك إيصال دفع عمولة «${v.nameAr}» (${paymentMethodAr(r.method)})${r.rejectReason ? ' — السبب: ' + r.rejectReason : ''} — راجع بيانات التحويل وأعد الإرسال.`
          : `لم يعتمد المالك إيصال دفع اشتراك «${v.nameAr}» (${paymentMethodAr(r.method)})${r.rejectReason ? ' — السبب: ' + r.rejectReason : ''} — راجع بيانات التحويل وأعد الإرسال.`,
        {
          vendorId: v.id,
          subscriptionReceiptId: r.id,
          senderName: 'مالك المنصة',
        },
      );
      await this.notifyTeamPaymentsView(
        v,
        isCommission ? 'commission' : 'subscription',
        isCommission
          ? 'إيصال عمولة نشاطكم لم يُعتمد'
          : 'إيصال اشتراك نشاطكم لم يُعتمد',
        `لم يعتمد المالك إيصال دفع ${isCommission ? 'عمولة' : 'اشتراك'} «${v.nameAr}» (${paymentMethodAr(r.method)})${r.rejectReason ? ' — السبب: ' + r.rejectReason : ''}.`,
        {
          vendorId: v.id,
          subscriptionReceiptId: r.id,
          senderName: 'مالك المنصة',
        },
      );
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: isCommission
          ? 'commission.receipt_rejected'
          : 'subscription.receipt_rejected',
        resourceType: 'subscription_payment_receipt',
        resourceId: r.id,
        details: { vendorId: r.vendorId, reason: r.rejectReason },
      }),
    );
    return { ...r };
  }
  /** Single owner endpoint that FULLY re-activates a vendor (D3):
   *  clears the vendor suspension AND the subscription suspension AND
   *  any grace flag, so ordering works again immediately. If the
   *  subscription period already ended, it restarts from today (+1 month).
   *  Idempotent — calling it on an already-active vendor is a no-op. */
  async reactivateVendor(
    vendorId: string,
    admin: AuthedUser,
    tz?: string | null,
  ) {
    // Phase4 workflow2: serialise with the sub-pay doors (same key)
    // — cancel/pay/grace/reactivate/suspend were plain saves racing
    // each other; a cancelled subscription could be resurrected.
    return runReceiptSerialized([`sub-pay:${vendorId}`], () =>
      this.withVendorMoneyLock(`sub-pay:${vendorId}`, () =>
        this.reactivateVendorLocked(vendorId, admin, tz),
      ),
    );
  }
  private async reactivateVendorLocked(
    vendorId: string,
    admin: AuthedUser,
    tz?: string | null,
  ) {
    // R35 (D-65) — see markCashPaid.
    await this.assertOwner(admin, 'subscriptions.manage');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    await assertNotSelfDealing(this.ds, admin, v.ownerId);
    // Fix round 6, I2 — a business the owner switched OFF with the
    // activation toggle stays off: reactivation clears the payment
    // blocks, but only the toggle (or an approval) turns it back on.
    const manualOff = v.manuallySuspended === true;
    const wasVendorSuspended = v.status === 'suspended' && !manualOff;
    const s = await this.vendorSubscription(vendorId);
    // Phase4 workflow2 + P1-4: cancelled is terminal — الفحص
    // قبل أي كتابة: إعادة التفعيل كانت تعيد فتح النشاط أولًا
    // ثم ترمي 409 فيفضل شغالًا باشتراك ملغي بلا تدقيق/إشعار.
    if (s && s.status === 'cancelled') {
      throw new ConflictException(
        'الاشتراك ده ملغي — اعمل اشتراك جديد بدلًا منه',
      );
    }
    if (wasVendorSuspended) {
      v.status = 'approved';
      await this.vendors.save(v);
    }
    let reactivationGraceUntil: string | null = null;
    if (s) {
      // R46 — «today» is the GRANTOR's calendar day, not the server's:
      // the owner UI sends its browser IANA zone (Asia/Kuwait for the
      // owner); without it the app TZ (Cairo) applies, as before. A
      // grant at 00:41 Kuwait on Dec 4 is 23:41 Cairo on Dec 3, so a
      // Cairo «today» stored graceUntil 2026-12-10 for a Dec-4 grant
      // the owner reads as a week ending 2026-12-11 (live R46).
      const today = (tz ? dayStrInTz(new Date(), tz) : dayStr(new Date()))!;
      // R43 — a reactivation that clears a PAYMENT suspension grants
      // a 7-day grace (status 'grace', graceUntil today+7) instead of
      // clearing the grace: the old code set status 'active' with
      // graceUntil null and wrote NO ledger row, so the arrears were
      // untouched and the next daily-job run re-suspended the vendor
      // (live 2026-12-03: reactivation never held across a restart).
      // Grace is the owner's own instrument (spec: «تمديد فترة
      // السماح») — the vendor gets a week to pay while the store
      // stays open. It does NOT settle or forgive the arrears: the
      // ledger is untouched, and markCashPaid (oldest months first)
      // remains the durable cure. A reactivation with no payment
      // suspension behind it (already-active subscription) changes
      // nothing about grace.
      const wasPaymentSuspended =
        wasVendorSuspended ||
        s.status === 'suspended' ||
        s.status === 'past_due' ||
        s.status === 'grace';
      if (
        s.status === 'suspended' ||
        s.status === 'past_due' ||
        s.status === 'grace'
      ) {
        s.status = 'active';
      }
      s.graceUntil = null;
      // Subs-wallet adv5 P1-6: only a payment-suspension
      // reactivation (which grants grace) may roll endsAt to the
      // current month end — reactivating an already-active vendor
      // must not extend endsAt for free.
      if (wasPaymentSuspended && s.endsAt < today) {
        // R35 (D-06/D-16): endsAt is the last day of the CURRENT
        // calendar month. F2 — startsAt is the FIRST subscription
        // date and is NEVER moved by a reactivation (the old code set
        // startsAt = today here, erasing the vendor's real start date).
        s.endsAt = endOfCalendarMonth(new Date());
      }
      let graceUntil: string | null = null;
      if (wasPaymentSuspended) {
        const g = new Date(today + 'T00:00:00');
        g.setDate(g.getDate() + 7);
        graceUntil = dayStr(g);
        s.status = 'grace';
        s.graceUntil = graceUntil;
      }
      await this.subs.save(s);
      reactivationGraceUntil = graceUntil;
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'vendor.reactivated',
        resourceType: 'vendor',
        resourceId: vendorId,
        details: {
          subscriptionId: s?.id ?? null,
          manuallySuspended: manualOff,
          graceUntil: reactivationGraceUntil,
        },
      }),
    );
    // R4-D414: إعادة التفعيل كانت صامتة — التاجر وفريقه المالي
    // يعرفون إن النشاط رجع يشتغل ومهلة السماح لو موجودة. لو
    // الإيقاف يدوي من المالك والنشاط لسه واقف، مفيش «رجع يشتغل».
    if (!(manualOff && v.status === 'suspended')) {
      await this.notify(
        v.ownerId,
        'vendor_reactivated',
        'رجع نشاطك يشتغل',
        `أعاد مالك المنصة تفعيل نشاط «${v.nameAr}»${reactivationGraceUntil ? ` — عندك مهلة سماح لحد ${reactivationGraceUntil} لسداد المستحق` : ''} — النشاط شغال من جديد.`,
        {
          vendorId: v.id,
          graceUntil: reactivationGraceUntil,
          senderName: 'مالك المنصة',
        },
      );
      await this.notifyTeamPaymentsView(
        v,
        'vendor_reactivated',
        'رجع نشاطكم يشتغل',
        `أعاد مالك المنصة تفعيل نشاط «${v.nameAr}»${reactivationGraceUntil ? ` — مهلة سماح لحد ${reactivationGraceUntil}` : ''}.`,
        {
          vendorId: v.id,
          graceUntil: reactivationGraceUntil,
          senderName: 'مالك المنصة',
        },
      );
    }
    // Fix round 6, I2 — the caller can tell the toggle is still off.
    // Fix round 8 (ratings honesty) — the raw vendor row carries
    // ratingAvg 4.x with ratingCount 0; the returned copy nulls it.
    return {
      vendor: {
        ...v,
        ratingAvg: v.ratingCount === 0 ? null : Number(v.ratingAvg),
      },
      subscription: s,
      manuallySuspended: manualOff,
      vendorStillSuspended: manualOff && v.status === 'suspended',
    };
  }
  /** Admin extends the grace period (delays suspension). A vendor that
   *  was already suspended is re-activated by the extension — grace means
   *  the store keeps operating (D3: ordering must not stay blocked). */
  async extendGrace(id: string, admin: AuthedUser, days: number) {
    const pre = UUID_RE.test(id)
      ? await this.subs.findOne({ where: { id } })
      : null;
    const key = pre ? `sub-pay:${pre.vendorId}` : `sub-pay-sub:${id}`;
    return runReceiptSerialized([key], () =>
      this.withVendorMoneyLock(pre ? key : null, () =>
        this.extendGraceLocked(id, admin, days),
      ),
    );
  }
  private async extendGraceLocked(id: string, admin: AuthedUser, days: number) {
    // R35 (D-65) — see markCashPaid.
    await this.assertOwner(admin, 'subscriptions.manage');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الاشتراك غير موجود');
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('الاشتراك غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    const _gv = await this.vendors.findOne({ where: { id: s.vendorId } });
    if (_gv) await assertNotSelfDealing(this.ds, admin, _gv.ownerId);
    if (s.status === 'cancelled')
      throw new ConflictException(
        'الاشتراك ده ملغي — اعمل اشتراك جديد بدلًا منه',
      );
    if (!Number.isInteger(days) || days < 1 || days > 60) {
      throw new BadRequestException(
        'عدد الأيام لازم يكون عددًا صحيحًا بين 1 و60',
      );
    }
    // Gap ops C (2026-12-17): count from max(today, stored grace
    // end) — adding onto a graceUntil that already passed could
    // leave the "extended" deadline still in the past, so the
    // vendor stayed suspended/overdue despite the owner's grant.
    const todayD = dayStr(new Date())!;
    const stored = s.graceUntil
      ? dayStr(s.graceUntil)
      : s.endsAt
        ? dayStr(s.endsAt)
        : null;
    const baseDay = stored && stored > todayD ? stored : todayD;
    s.graceUntil = addCalendarDays(baseDay, days);
    s.status = 'grace';
    await this.subs.save(s);
    const v = await this.vendors.findOne({ where: { id: s.vendorId } });
    // Fix round 6, I2 — a grace extension records more time to pay; it
    // must NOT flip an owner toggle-off back on (same rule as
    // markCashPaid/reactivateVendor).
    if (v && v.status === 'suspended' && !v.manuallySuspended) {
      v.status = 'approved';
      await this.vendors.save(v);
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'subscription.grace_extended',
        resourceType: 'subscription',
        resourceId: id,
        details: { days, graceUntil: s.graceUntil },
      }),
    );
    // R35 (N-D3): the VENDOR OWNER is told his payment deadline moved.
    if (v) {
      // F32: via notify() — adds sender + best-effort push.
      await this.notify(
        v.ownerId,
        'subscription',
        'تم تمديد مهلة السداد',
        `مدّد المالك مهلة سداد اشتراك نشاط «${v.nameAr}» ${days} يوم — حتى ${s.graceUntil}`,
        {
          subscriptionId: s.id,
          vendorId: s.vendorId,
          days,
          graceUntil: s.graceUntil,
          senderName: 'مالك المنصة',
        },
      );
      await this.notifyTeamPaymentsView(
        v,
        'subscription',
        'تم تمديد مهلة السداد',
        `مدّد المالك مهلة سداد اشتراك نشاط «${v.nameAr}» ${days} يوم — حتى ${s.graceUntil}`,
        {
          subscriptionId: s.id,
          vendorId: s.vendorId,
          days,
          graceUntil: s.graceUntil,
          senderName: 'مالك المنصة',
        },
      );
    }
    return s;
  }
  /** Admin suspends a vendor for non-payment (temporary, not delete).
   *  Fix round 6, I2 — this is a PAYMENT suspension, not an owner
   *  toggle-off: manuallySuspended is cleared so a later payment
   *  (mark-cash-paid / grace / reactivate) can bring the store back. */
  async suspendVendor(vendorId: string, admin: AuthedUser) {
    // R35 (D-65) — manual suspension is a money setter: only the
    // DB-role owner. (The daily job calls suspendVendorInternal
    // directly with actorId null and bypasses this check.)
    await this.assertOwner(admin, 'subscriptions.manage');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const _sv = await this.vendors.findOne({ where: { id: vendorId } });
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    if (_sv) await assertNotSelfDealing(this.ds, admin, _sv.ownerId);
    if (_sv && (await isManagerOf(this.ds, admin.id, _sv.ownerId))) {
      throw new ForbiddenException('ممنوع توقف نشاط مديرك — حماية التسلسل');
    }
    return this.suspendVendorInternal(vendorId, 'manual', admin.id);
  }
  /** R45 (owner-options G3-1) — CANCEL / TERMINATE a subscription.
   *  Distinct from suspend (reversible, row + terms stay live):
   *  the row moves to status 'cancelled', endsAt becomes today and
   *  grace is cleared. The row and its ledger history are KEPT (the
   *  owner can still see what was paid/owed); the vendor keeps his
   *  business but has no live subscription until the owner creates a
   *  new one. The due-sweep skips cancelled rows, and markCashPaid /
   *  extendGrace 409 on them, so a termination can never be silently
   *  undone by a payment or a sweep. 409 when already cancelled. */
  async cancelVendorSubscription(vendorId: string, admin: AuthedUser) {
    return runReceiptSerialized([`sub-pay:${vendorId}`], () =>
      this.withVendorMoneyLock(`sub-pay:${vendorId}`, () =>
        this.cancelVendorSubscriptionLocked(vendorId, admin),
      ),
    );
  }
  private async cancelVendorSubscriptionLocked(
    vendorId: string,
    admin: AuthedUser,
  ) {
    await this.assertOwner(admin, 'subscriptions.manage');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    await assertNotSelfDealing(this.ds, admin, v.ownerId);
    const s = await this.vendorSubscription(vendorId);
    if (!s) throw new NotFoundException('الاشتراك غير موجود');
    if (s.status === 'cancelled')
      throw new ConflictException('الاشتراك ملغي أصلًا');
    const today = dayStr(new Date())!;
    const row = await this.subs.findOne({ where: { id: s.id } });
    if (!row) throw new NotFoundException('الاشتراك غير موجود');
    row.status = 'cancelled';
    row.endsAt = today;
    row.graceUntil = null;
    await this.subs.save(row);
    // P2-3: الإلغاء يوقف النشاط نفسه — كان يغيّر صف الاشتراك
    // بس فيفضل النشاط معتمدًا مفعّلًا يستقبل طلبات مجانًا لأجل
    // غير مسمى (المجدول/السويب يتخطيان الملغي). إيقاف غير يدوي
    // حتى «اشتراك جديد» (createSubscription) يرجّعه.
    let vendorSuspended = false;
    if (v.status === 'approved') {
      await this.vendors.update({ id: vendorId }, {
        status: 'suspended',
        manuallySuspended: false,
        activationState: 'paused_terms',
        pendingTerms: null,
        trialEndsAt: null,
      } as never);
      vendorSuspended = true;
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'subscription.cancelled',
        resourceType: 'subscription',
        resourceId: row.id,
        resourceName: v.nameAr,
        details: { vendorId, endsAt: today, vendorSuspended },
      }),
    );
    // F32: via notify() — adds sender + best-effort push.
    await this.notifyTeamPaymentsView(
      v,
      'subscription',
      'تم إنهاء اشتراك نشاطكم',
      `أنهى مالك المنصة اشتراك نشاط «${v.nameAr}».`,
      { vendorId, senderName: 'مالك المنصة' },
    );
    await this.notify(
      v.ownerId,
      'subscription',
      'تم إنهاء اشتراك نشاطك',
      `أنهى مالك المنصة اشتراك نشاط «${v.nameAr}» ووقف النشاط — تواصل مع الإدارة إن أردت اشتراكًا جديدًا يرجّع نشاطك يشتغل.`,
      { vendorId, senderName: 'مالك المنصة' },
    );
    return {
      ...row,
      amountMonthly: s.amountMonthly ?? null,
      planName: s.planName ?? null,
    };
  }
  /** R35 (P1-4) — the shared suspension writer: manual (owner button)
   *  and automatic (daily job) suspensions go through the same path
   *  so they can never diverge. `actorId` is null for the system job.
   *  The vendor AND every active admin are notified. */
  /** Gap ops F (2026-12-17) — fresh past-due re-check, run INSIDE
   *  the sub-pay lock by the automatic suspension paths. The daily
   *  job and the due-sweep both decide from a snapshot taken at the
   *  start of the run; a vendor who paid (or was granted grace, or
   *  was toggled off / cancelled) while the run worked through the
   *  list was suspended anyway from that stale snapshot. This
   *  re-reads vendor + subscription + ledger summary and re-runs
   *  the SAME predicate the caller used ('daily' = scheduler rule,
   *  'due-sweep' = owner-load sweep rule). */
  private async freshPastDue(
    vendorId: string,
    mode: 'daily' | 'due-sweep',
    today: string,
    graceDays: number,
  ): Promise<{
    pastDue: boolean;
    vendor: Vendor | null;
    sub:
      | Subscription
      | Awaited<ReturnType<PeopleService['vendorSubscription']>>
      | null;
    summary: SubscriptionSummary | null;
  }> {
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor)
      return { pastDue: false, vendor: null, sub: null, summary: null };
    const sub =
      (await this.subs
        .findOne({
          where: { vendorId },
          order: { createdAt: 'DESC' },
        })
        .catch(() => null)) ??
      (await this.vendorSubscription(vendorId).catch(() => null));
    const summary = await this.subscriptionSummary(vendor, null, null);
    const base = { vendor, sub, summary };
    if (!sub || sub.status === 'cancelled' || sub.status === 'suspended') {
      return { pastDue: false, ...base };
    }
    if (vendor.status === 'suspended' || vendor.manuallySuspended) {
      return { pastDue: false, ...base };
    }
    // Subs-wallet adv5 P1-5: BOTH modes require approved — the
    // due-sweep used to suspend pending/rejected vendors, and
    // reactivate then flipped them to approved with no approval.
    if (vendor.status !== 'approved') {
      return { pastDue: false, ...base };
    }
    if (vendor.revenueModel === 'commission') {
      return { pastDue: false, ...base };
    }
    if (
      vendor.activationState === 'trial' &&
      !!vendor.trialEndsAt &&
      String(vendor.trialEndsAt).slice(0, 10) >= today
    ) {
      return { pastDue: false, ...base };
    }
    // P1-5: غير مكتمل التفعيل/واقف على شروط لا يُوقف لعدم دفع.
    if (
      vendor.activationState === 'pending_agreement' ||
      vendor.activationState === 'pending_payment' ||
      vendor.activationState === 'paused_terms'
    ) {
      return { pastDue: false, ...base };
    }
    const owedMonths = Number(summary.owedMonths ?? 0);
    const owedAmount = Number(summary.owedAmount ?? 0);
    if (owedAmount <= 0) return { pastDue: false, ...base };
    const graceActive =
      mode === 'daily'
        ? sub.status === 'grace' &&
          !!sub.graceUntil &&
          String(sub.graceUntil) >= today
        : !!(sub.graceUntil && String(sub.graceUntil) >= today);
    const firstMonth = summary.startsAt?.slice(0, 7) ?? null;
    const paidMonths = summary.paidMonths ?? [];
    const oldest =
      summary.oldestOwedMonth ??
      oldestUnpaidMonth(firstMonth, paidMonths, today.slice(0, 7));
    const lastPaidDay = summary.lastPaidAt
      ? dayStr(new Date(summary.lastPaidAt))
      : null;
    const paidUntil = summary.subscriptionPaidUntil ?? null;
    let pastDue: boolean;
    if (paidUntil) {
      pastDue = shouldSuspendVendorRolling({
        paidUntil,
        today,
        graceActive,
        lastPaidDay,
        graceDays,
        owedAmount,
      });
    } else if (mode === 'daily') {
      pastDue = shouldSuspendVendorDaily({
        owedMonths,
        dayOfMonth: Number(today.slice(8, 10)),
        graceActive,
        oldestUnpaidMonth: oldest,
        today,
        lastPaidDay,
        graceDays,
        owedAmount,
        startsAt: summary.startsAt ?? null,
      });
    } else {
      const lastDayOfMonth = (ym: string) => {
        const [y, m] = ym.split('-').map(Number);
        return dayStr(new Date(y, m, 0))!;
      };
      const pastGraceWeek =
        !!oldest && addCalendarDays(lastDayOfMonth(oldest), 7) < today;
      pastDue =
        pastGraceWeek && !graceActive && !paidWithinDays(lastPaidDay, today, 7);
    }
    return { pastDue, ...base };
  }

  async suspendVendorInternal(
    vendorId: string,
    reason: string,
    actorId?: string | null,
    opts: {
      recheck?: {
        mode: 'daily' | 'due-sweep';
        today: string;
        graceDays: number;
      };
      quiet?: boolean;
    } = {},
  ): Promise<SuspendVendorOutcome> {
    // Phase4 workflow2: same sub-pay serialisation — the daily job
    // suspending while a payment/cancel lands must not overwrite a
    // terminal 'cancelled' back to revivable 'suspended' (the old
    // status check was check-then-plain-save).
    return runReceiptSerialized([`sub-pay:${vendorId}`], () =>
      this.withVendorMoneyLock(`sub-pay:${vendorId}`, () =>
        this.suspendVendorInternalLocked(vendorId, reason, actorId, opts),
      ),
    );
  }
  private async suspendVendorInternalLocked(
    vendorId: string,
    reason: string,
    actorId?: string | null,
    opts: {
      recheck?: {
        mode: 'daily' | 'due-sweep';
        today: string;
        graceDays: number;
      };
      quiet?: boolean;
    } = {},
  ): Promise<SuspendVendorOutcome> {
    let v: Vendor | null;
    let s:
      | Subscription
      | Awaited<ReturnType<PeopleService['vendorSubscription']>>
      | null;
    if (opts.recheck) {
      // Gap ops F: the caller's decision came from a run-start
      // snapshot — re-verify against fresh dues inside the lock
      // (every payment door holds this same lock, so the re-check
      // cannot race a payment). No longer past due = no write, no
      // audit, no notification.
      const fresh = await this.freshPastDue(
        vendorId,
        opts.recheck.mode,
        opts.recheck.today,
        opts.recheck.graceDays,
      );
      if (!fresh.vendor) throw new NotFoundException('النشاط غير موجود');
      if (!fresh.pastDue) {
        return { skipped: true, vendorId, reason: 'no_longer_past_due' };
      }
      v = fresh.vendor;
      s = fresh.sub;
    } else {
      v = await this.vendors.findOne({ where: { id: vendorId } });
      if (!v) throw new NotFoundException('النشاط غير موجود');
      s = await this.vendorSubscription(vendorId);
    }
    // Subs-wallet adv5 P1-5: payment suspension applies to an
    // APPROVED vendor only. Suspending a pending/rejected vendor
    // overwrote his approval state, and reactivate then restored
    // him as 'approved' — approval by suspend+reactivate.
    if (v.status === 'pending' || v.status === 'rejected') {
      if (opts.recheck) {
        return { skipped: true, vendorId, reason: 'not_approved' };
      }
      throw new ConflictException(
        'النشاط ده لسه مش معتمد — الإيقاف لعدم الدفع للنشاط المعتمد بس',
      );
    }
    // Partial CAS write: only the suspension fields, only while
    // the vendor still stands in the status just read — a
    // concurrent toggle/cancel is never overwritten wholesale.
    if (typeof this.vendors.update === 'function') {
      const claim = await this.vendors.update(
        { id: vendorId, status: v.status },
        { status: 'suspended', manuallySuspended: false } as never,
      );
      if (!claim.affected) {
        if (opts.recheck) {
          return { skipped: true, vendorId, reason: 'status_changed' };
        }
        throw new ConflictException(
          'حالة النشاط اتغيرت في نفس اللحظة — حدّث الصفحة وحاول تاني',
        );
      }
      v.status = 'suspended';
      v.manuallySuspended = false;
    } else {
      v.status = 'suspended';
      v.manuallySuspended = false;
      await this.vendors.save(v);
    }
    // Ultimate-business audit: suspending must not overwrite a
    // terminal cancelled subscription back into a revivable state.
    if (s && s.status !== 'cancelled') {
      if (typeof this.subs.update === 'function' && s.id) {
        await this.subs.update(
          { id: s.id, status: Not('cancelled' as never) },
          { status: 'suspended' } as never,
        );
        s.status = 'suspended';
      } else {
        s.status = 'suspended';
        await this.subs.save(s);
      }
    }
    // quiet: the due-sweep caller writes its own audit/notification
    // wording (source 'due-sweep') — never both.
    if (opts.quiet) return v;
    await this.audit.save(
      this.audit.create({
        actorId: actorId ?? undefined,
        action: 'vendor.suspended',
        resourceType: 'vendor',
        resourceId: vendorId,
        details: { reason },
      }),
    );
    // F32: via notify()/notifyAdmins — adds sender + best-effort push.
    // R4-D449/D445: التعليق اليدوي لا يُعلَّل بتأخر السداد، والسبب
    // للأدمن بالعربي لا manual/owed … EGP خامًا.
    const manual = reason === 'manual';
    await this.notify(
      v.ownerId,
      'subscription_suspended',
      'تم تعليق نشاطك مؤقتًا',
      manual
        ? `تم تعليق نشاط «${v.nameAr}» مؤقتًا بقرار من إدارة المنصة — تواصل مع الإدارة لمعرفة التفاصيل وإعادة التفعيل.`
        : `تم تعليق نشاط «${v.nameAr}» مؤقتًا بسبب ${suspensionReasonAr(reason)} — سدّد المستحق (نقدي أو محفظة أو إنستاباي أو حساب بنكي) ليعود النشاط للعمل فورًا.`,
      { vendorId, reason, senderName: 'مالك المنصة' },
    );
    await this.notifyTeamPaymentsView(
      v,
      'subscription_suspended',
      'تم تعليق نشاطكم مؤقتًا',
      manual
        ? `تم تعليق نشاط «${v.nameAr}» مؤقتًا بقرار من إدارة المنصة.`
        : `تم تعليق نشاط «${v.nameAr}» مؤقتًا بسبب ${suspensionReasonAr(reason)}.`,
      { vendorId, reason, senderName: 'مالك المنصة' },
    );
    await this.notifyAdmins(
      'subscription_suspended',
      manual ? 'تم تعليق نشاط يدويًا' : 'تم تعليق نشاط بسبب تأخر السداد',
      `تم تعليق نشاط «${v.nameAr}» مؤقتًا — السبب: ${suspensionReasonAr(reason)}.`,
      { vendorId, reason },
      actorId ? [actorId] : [],
    );
    return v;
  }
  /** R35 (P1-5) — ONE real due reminder: a Notification row to the
   *  vendor's owner (type 'subscription_due_reminder'), deduped to
   *  one per vendor per Cairo day unless `force` is set. The daily
   *  job calls this for every vendor due within 7 days (or already
   *  owed); the owner-load / manual due-sweep calls the same method
   *  with no force, so the two paths share one dedup (R36 D-2);
   *  the owner panel's «إرسال تنبيه دفع» button calls the same
   *  method with force=true. The old frontend sendReminder() only
   *  bumped a local counter and never reached the vendor. */
  async sendDueReminder(
    vendorId: string,
    opts: { force?: boolean; actorId?: string | null } = {},
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const sub = await this.subs.findOne({
      where: { vendorId },
      order: { createdAt: 'DESC' },
    });
    if (!sub) return { sent: false, reason: 'no_subscription', vendorId };
    // Subs-wallet adv5 P2-14: never remind a cancelled
    // subscription, a not-yet-approved vendor, a vendor inside
    // his trial, or one still completing activation — force
    // included (the owner button must not dun a trial vendor).
    if (sub.status === 'cancelled')
      return { sent: false, reason: 'cancelled', vendorId };
    if (v.status === 'pending' || v.status === 'rejected')
      return { sent: false, reason: 'not_approved', vendorId };
    const today0 = dayStr(new Date())!;
    if (
      v.activationState === 'trial' &&
      v.trialEndsAt &&
      String(v.trialEndsAt).slice(0, 10) >= today0
    )
      return { sent: false, reason: 'trial', vendorId };
    if (
      v.activationState === 'pending_agreement' ||
      v.activationState === 'pending_payment' ||
      v.activationState === 'paused_terms'
    )
      return { sent: false, reason: 'pending_activation', vendorId };
    // R65 — a commission-only vendor gets no subscription reminders
    // (no dues exist to remind about). A legacy subscription row does
    // not change that — the model, not the row, decides.
    if (v.revenueModel === 'commission')
      return { sent: false, reason: 'commission_only', vendorId };
    const summary = await this.subscriptionSummary(v, null, null);
    const today = dayStr(new Date())!;
    const endsAt = summary.endsAt;
    const paidUntil = summary.subscriptionPaidUntil;
    const amountMonthly = Number(summary.amountMonthly ?? 0);
    // قاعدة «الصفر = سكوت» (أحمد 2026-12-09): اشتراك بمبلغ 0 لا
    // يُذكَّر به أبدًا — إشعار «عليك صفر» لا يُرسَل، لا هنا ولا في
    // السويب ولا في المهمة اليومية (كلها تمر من هنا).
    if (amountMonthly <= 0) {
      return {
        sent: false,
        reason: 'zero_amount',
        vendorId,
        owedMonths: 0,
        owedAmount: 0,
      };
    }
    const dueWithin7 = !!endsAt && endsAt <= addCalendarDays(today, 7); // R4-D426
    const owedMonths = Number(summary.owedMonths ?? 0);
    const owedAmount = Number(summary.owedAmount ?? 0);
    // النموذج المتدحرج: انتهاء التغطية المدفوعة نفسه يستدعي تذكيرًا
    // (حتى لو قال التقويم «لا شيء مستحق» — وهو لا يقوله عمليًا).
    const rollingExpired = !!paidUntil && today >= paidUntil;
    if (!opts.force && owedMonths <= 0 && !dueWithin7 && !rollingExpired) {
      return {
        sent: false,
        reason: 'not_due',
        vendorId,
        owedMonths,
        owedAmount,
      };
    }
    // Subs-wallet adv5 P1-8: claim the daily slot with a CAS on
    // lastReminderAt BEFORE notifying — the old read-then-notify
    // dedupe let the daily job and the sweep both send, and the
    // trailing full-row save(sub) stomped concurrent payment /
    // grace / cancel writes from this stale snapshot.
    {
      const now = new Date();
      if (typeof this.subs.update === 'function') {
        if (!opts.force) {
          const startOfDay = new Date();
          startOfDay.setHours(0, 0, 0, 0);
          const claim = await this.subs.update(
            [
              { id: sub.id, lastReminderAt: IsNull() },
              { id: sub.id, lastReminderAt: LessThan(startOfDay) },
            ] as never,
            { lastReminderAt: now },
          );
          if (!claim.affected) {
            return {
              sent: false,
              reason: 'already_sent_today',
              vendorId,
              owedMonths,
              owedAmount,
            };
          }
        } else {
          await this.subs.update({ id: sub.id }, { lastReminderAt: now });
        }
      } else {
        sub.lastReminderAt = now;
        await this.subs.save(sub);
      }
    }
    const graceUntil = sub.graceUntil ?? null;
    // النموذج المتدحرج: نص التذكير يُقاس بنهاية الشهر المفعّل، لا
    // بالمتأخرات التقويمية — فالتاجر الذي انتهى شهره يُطالَب بشهر
    // تجديد واحد (المبلغ الشهري)، لا بعدة شهور تقويمية قد تشمل شهرًا
    // لم يبدأ بعد؛ والتاجر الذي شهره لسه شغال يُذكَّر بالتجديد قبل
    // انتهائه فقط. بلا paidUntil (لم يدفع أبدًا) يبقى النص التقويمي.
    const covered = !!paidUntil && today < paidUntil;
    const body = covered
      ? `اشتراك نشاط «${v.nameAr}» ينتهي ${paidUntil} — ${amountMonthly} جنيه شهريًا — جدّد قبل انتهاء الفترة.${owedAmount > 0 ? ` ملحوظة: عليك متأخرات سابقة ${owedAmount} جنيه عن ${owedMonths} شهر لسه ما اتسددتش.` : ''}`
      : paidUntil
        ? `اشتراك نشاط «${v.nameAr}» انتهى ${paidUntil} — جدّد شهرًا جديدًا (${amountMonthly} جنيه) قبل التعليق المؤقت — سدّد (نقدي أو محفظة أو إنستاباي أو حساب بنكي).`
        : owedMonths > 0
          ? `اشتراك نشاط «${v.nameAr}» مستحق: ${owedAmount} جنيه عن ${owedMonths} شهر${graceUntil ? ` — فترة السماح تنتهي ${graceUntil}` : ''} — سدّد (نقدي أو محفظة أو إنستاباي أو حساب بنكي) قبل التعليق المؤقت.`
          : `اشتراك نشاط «${v.nameAr}» ينتهي ${endsAt} — ${amountMonthly} جنيه شهريًا — جدّد قبل انتهاء الفترة.`;
    // F32: via notify() — adds sender 'مالك المنصة' + best-effort push.
    await this.notify(
      v.ownerId,
      'subscription_due_reminder',
      'تذكير بدفع الاشتراك الشهري',
      body,
      {
        vendorId,
        subscriptionId: sub.id,
        owedMonths,
        owedAmount,
        endsAt,
        paidUntil,
        senderName: 'مالك المنصة',
      },
    );
    await this.notifyTeamPaymentsView(
      v,
      'subscription_due_reminder',
      'تذكير بدفع الاشتراك الشهري',
      body,
      {
        vendorId,
        subscriptionId: sub.id,
        owedMonths,
        owedAmount,
        endsAt,
        paidUntil,
        senderName: 'مالك المنصة',
      },
    );
    // lastReminderAt was claimed by targeted CAS update above —
    // no full-row save here (adv5 P1-8).
    await this.audit.save(
      this.audit.create({
        actorId: opts.actorId ?? undefined,
        action: 'subscription.reminder_sent',
        resourceType: 'subscription',
        resourceId: sub.id,
        details: {
          vendorId,
          owedMonths,
          owedAmount,
          paidUntil,
          via: opts.actorId ? 'manual' : 'daily_job',
        },
      }),
    );
    return { sent: true, vendorId, owedMonths, owedAmount, endsAt, paidUntil };
  }
  /** R35 (S-D7) — expire one grace row whose graceUntil has passed:
   *  back to 'active' with no grace date, audit-logged. Returns true
   *  only when it actually expired (idempotent). The summary's
   *  standing already treats expired grace as 'owed' — this is the
   *  write side the daily job runs. */
  async expireGrace(subscriptionId: string, today: string): Promise<boolean> {
    const s = await this.subs.findOne({ where: { id: subscriptionId } });
    if (
      !s ||
      s.status !== 'grace' ||
      !s.graceUntil ||
      String(s.graceUntil) >= today
    )
      return false;
    // Gap ops F: CAS on the exact grace row read — a grace
    // extension granted concurrently (new graceUntil, still
    // 'grace') must not be expired away by this stale full save.
    if (typeof this.subs.update === 'function') {
      const claim = await this.subs.update(
        { id: subscriptionId, status: 'grace', graceUntil: s.graceUntil },
        { status: 'active', graceUntil: null } as never,
      );
      if (!claim.affected) return false;
    } else {
      s.status = 'active';
      s.graceUntil = null;
      await this.subs.save(s);
    }
    await this.audit.save(
      this.audit.create({
        action: 'subscription.grace_expired',
        resourceType: 'subscription',
        resourceId: subscriptionId,
        details: { vendorId: s.vendorId },
      }),
    );
    return true;
  }
  /** R35 (P1-4/P1-5/S-D7) — one snapshot for the daily job: every
   *  vendor with his ledger summary + latest raw subscription row
   *  (the summary alone carries no graceUntil). */
  async schedulerSnapshot() {
    // C1: chunked vendor/summary loading (500 at a time) instead of
    // one unbounded load of every vendor + subscription.
    const vendors: Vendor[] = [];
    for (let skip = 0; ; skip += 500) {
      const page = await this.vendors.find({
        order: { createdAt: 'ASC' },
        take: 500,
        skip,
      });
      vendors.push(...page);
      if (page.length < 500) break;
    }
    const rows: Awaited<ReturnType<typeof this.subscriptionSummariesBatch>> =
      [];
    for (let i = 0; i < vendors.length; i += 500)
      rows.push(
        ...(await this.subscriptionSummariesBatch(
          vendors.slice(i, i + 500),
          null,
          null,
        )),
      );
    const subs: Subscription[] = [];
    for (let skip = 0; ; skip += 500) {
      const page = await this.subs.find({
        order: { createdAt: 'ASC' },
        take: 500,
        skip,
      });
      subs.push(...page);
      if (page.length < 500) break;
    }
    const latestSub = new Map<string, Subscription>();
    for (const s of subs) latestSub.set(s.vendorId, s);
    return vendors.map((v, i) => ({
      vendor: v,
      summary: rows[i],
      subscription: latestSub.get(v.id) ?? null,
    }));
  }

  // ---- R35 (D-2) — subscription reminders + auto-suspension ----
  /** In-process throttle for the owner-load sweep: at most one
   *  full sweep per hour per process (manual / single-vendor calls
   *  bypass it). The per-vendor once-a-day reminder dedupe below is
   *  the real guard; the throttle only keeps the owner poll cycle
   *  from re-running the sweep queries on every dues read. */
  private lastDueSweepAt = 0;
  /** فحص حي 2026-12-10 (ب) — «المشتركين» حمّلت في ~50 ثانية. جزء
   *  صحيان Railway، بس فيه مضخّم حقيقي: القراءات التلاتة
   *  (listSubscribers / duesSummary / listDue) كانت `await` للسويب
   *  كله قبل ما تقرأ، رغم تعليق «never blocks the read». السويب
   *  غير المخنوق (أول قراءة بعد صحيان/إعادة تشغيل، وبعدين كل
   *  ساعة) بيكرر subscriptionSummariesBatch كله (11 استعلام
   *  متوازي منها كل الطلبات والحجوزات) وبعدين sendDueReminder
   *  لكل تاجر مدين بالتتابع (~7 مراحل round-trip لكل واحد:
   *  vendor + sub + summary batch + dedupe + notify + save +
   *  audit) — وبعدين القراءة نفسها تعيد الـ batch من الأول.
   *  مع RTT ‏Railway→Supabase pooler ‏0.2–1 ثانية للمرحلة، أول
   *  تحميل بعد الصحيان بيعدّي مهلة الواجهة (15ث × 3 محاولات).
   *  الإصلاح: السويب يشتغل في الخلفية فعلًا زي ما التعليق كان
   *  قاصد — الخنق الساعي بيتحط تزامنيًا أول السويب فمفيش تكدّس
   *  من قراءات متزامنة، والأخطاء تتسجل ولا توقّع القراءة.
   *  التعليق/التذكير بيظهروا في دورة التحديث اللي بعدها،
   *  والمسار اليدوي POST due-sweep لسه awaited ويرجع نتيجته. */
  private kickDueSubscriptionSweep(): void {
    void this.runDueSubscriptionSweep().catch((e: unknown) => {
      console.warn(
        '[due-sweep] background sweep failed:',
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
    });
  }
  /** R35 (D-2) — the «week of reminders, then temporary suspension»
   *  rule, run on the existing owner-load cycle (duesSummary /
   *  listSubscribers / listDue — the reads the owner panel already
   *  polls) plus a manual POST /subscriptions/admin/due-sweep.
   *  There is NO cron/scheduler in this backend (@nestjs/schedule is
   *  not installed and no setInterval exists anywhere in src/) — the
   *  sweep-on-owner-load is the smallest safe mechanism, and it is
   *  what the task asked for when a real cron cannot be done safely
   *  in this round; a true time-based job remains open (see report).
   *  Rules, from the ONE subscription truth (buildSubscriptionSummary):
   *  - REMIND: a vendor who owes subscription money (owedAmount > 0)
   *    gets a notification to his owner, at most once per day per
   *    vendor — via sendDueReminder (type 'subscription_due_reminder'
   *    + its already-sent-today check), the SAME mechanism the daily
   *    job uses (R36 D-2 / Decision 5: one mechanism, one dedup —
   *    the sweep must never write its own reminder type/marker).
   *  - SUSPEND (temporary, never delete): the OLDEST unpaid month
   *    ended more than 7 days ago, the owner has not extended grace
   *    past today, the vendor has NOT paid in the last 7 days, and
   *    the vendor is not already suspended and was not toggled off by
   *    the owner himself. The suspension is the same payment
   *    suspension as suspendVendor (manuallySuspended stays false, so
   *    a later payment re-activates the store).
   *  A zero-amount subscription (owner approved 0) never reminds
   *  and never suspends. A vendor with no subscription row is
   *  untouched. `vendorId` limits the sweep to one vendor (the
   *  vendor panel's manual «أرسل تنبيه» button). */
  async runDueSubscriptionSweep(
    opts: { vendorId?: string; force?: boolean; actor?: AuthedUser } = {},
  ) {
    // Security finish-32 (2026-12-08) — the HTTP trigger is owner-only:
    // a staff member holding `subscriptions.manage` must not
    // force-suspend vendors (force=true bypasses the hourly throttle).
    // Internal callers (owner reads, best-effort) pass no actor and
    // are unaffected.
    if (opts.actor) await this.assertOwner(opts.actor, 'subscriptions.manage');
    const nowMs = Date.now();
    const single = !!opts.vendorId;
    if (!opts.force && !single && nowMs - this.lastDueSweepAt < 3600_000) {
      return {
        skipped: true,
        reason:
          'throttled (full sweep runs at most once per hour; use force=true or a single vendorId)',
        reminded: 0,
        suspended: 0,
        alreadySuspended: [],
        alreadySuspendedVendors: [],
        suspendedTotal: 0,
      };
    }
    this.lastDueSweepAt = nowMs;
    const today = dayStr(new Date())!;
    // النموذج المتدحرج: فترة السماح (يحددها المالك، افتراضي 7 أيام)
    // تُقرأ مرة واحدة للسويب كله — كما في المهمة اليومية.
    let graceDays = DEFAULT_SUBSCRIPTION_GRACE_DAYS;
    try {
      graceDays = await this.subscriptionGraceDays();
    } catch {
      graceDays = DEFAULT_SUBSCRIPTION_GRACE_DAYS;
    }
    const vendors = single
      ? await this.vendors.find({ where: { id: opts.vendorId } })
      : await this.vendors.find();
    if (!vendors.length)
      return {
        skipped: false,
        reminded: 0,
        suspended: 0,
        remindedVendors: [],
        suspendedVendors: [],
        alreadySuspended: [],
        alreadySuspendedVendors: [],
        suspendedTotal: 0,
      };
    const rows = await this.subscriptionSummariesBatch(vendors, null, null);
    const summaryById = new Map(rows.map((r) => [r.vendorId, r]));
    const subs = await this.subs.find({
      where: vendors.map((v) => ({ vendorId: v.id })),
      order: { createdAt: 'ASC' },
    });
    const latestSub = new Map<string, Subscription>();
    for (const s of subs) latestSub.set(s.vendorId, s);
    const ownerAdmin = await this.users.findOne({ where: { role: 'admin' } });
    let reminded = 0;
    let suspended = 0;
    const remindedVendors: string[] = [];
    const suspendedVendors: string[] = [];
    // R45 (follow-up 4) — same under-report as the daily-job response:
    // `suspended` counts only what THIS sweep suspended, so a sweep
    // after an earlier one read «suspended: 0» while vendors stood
    // suspended. Vendors already payment-suspended when the sweep
    // started ride along, and `suspendedTotal` is the true count.
    // Owner-toggled vendors (manuallySuspended) are never counted.
    const alreadySuspendedVendors = vendors
      .filter((v) => v.status === 'suspended' && !v.manuallySuspended)
      .map((v) => v.id);
    const alreadySuspended = vendors
      .filter((v) => v.status === 'suspended' && !v.manuallySuspended)
      .map((v) => ({ vendorId: v.id, businessName: v.nameAr }));
    const lastDayOfMonth = (ym: string) => {
      const [y, m] = ym.split('-').map(Number);
      return dayStr(new Date(y, m, 0))!;
    };
    const addDays = (day: string, n: number) => {
      const d = new Date(day + 'T00:00:00');
      d.setDate(d.getDate() + n);
      return dayStr(d)!;
    };
    for (const v of vendors) {
      const s = summaryById.get(v.id);
      const sub = latestSub.get(v.id);
      // R65 — commission-only vendors are skipped ENTIRELY: no dues,
      // no reminders, no subscription suspension.
      if (v.revenueModel === 'commission') continue;
      // فترة تجربة سارية: لا تذكير ولا إيقاف اشتراك أثناءها
      // (إصلاح فلوس 2026-12-11 — نفس حارس المهمة اليومية).
      if (
        v.activationState === 'trial' &&
        !!v.trialEndsAt &&
        String(v.trialEndsAt).slice(0, 10) >= today
      )
        continue;
      // P1-5: لسه ما اكتملش تفعيله أو واقف على شروط — لا
      // تذكير اشتراك ولا إيقاف قبل ما يبدأ.
      if (
        v.activationState === 'pending_agreement' ||
        v.activationState === 'pending_payment' ||
        v.activationState === 'paused_terms'
      )
        continue;
      if (!s || !sub) continue;
      // R45 (owner-options G3-1): a cancelled subscription is terminal
      // — the sweep never reminds or re-suspends it.
      if (sub.status === 'cancelled') continue;
      const owedAmount = Number(s.owedAmount ?? 0);
      if (owedAmount <= 0) continue;
      // أقدم شهر مستحق فعلًا من الملخص (شهور التجربة/العمولة-فقط
      // صفرية برّه)؛ الحساب القديم احتياطي لملخص بلا الحقل.
      const paid = new Set<string>(s.paidMonths ?? []);
      const firstMonth = (s.startsAt ?? '').slice(0, 7) || null;
      let oldestUnpaid: string | null = s.oldestOwedMonth ?? null;
      if (firstMonth) {
        let [y, m] = firstMonth.split('-').map(Number);
        const [cy, cm] = today.slice(0, 7).split('-').map(Number);
        while (!oldestUnpaid && (y < cy || (y === cy && m <= cm))) {
          const mm = y + '-' + String(m).padStart(2, '0');
          if (!paid.has(mm)) {
            oldestUnpaid = mm;
            break;
          }
          m++;
          if (m > 12) {
            m = 1;
            y++;
          }
        }
      }
      // --- REMIND (at most once per day) ---
      // R36 (D-2 / Decision 5) — ONE shared mechanism: the sweep
      // reminds ONLY through sendDueReminder (type
      // 'subscription_due_reminder' + its already-sent-today check),
      // never its own 'subscription'-type write with a separate
      // lastReminderAt marker. The daily job and this sweep therefore
      // share one dedup and can never both remind the same vendor on
      // the same day. `force` on the sweep bypasses ONLY the hourly
      // throttle above — it is deliberately NOT passed through, so
      // even a manual force sweep never sends a second reminder for
      // a vendor the daily job already reminded today (the explicit
      // per-vendor «إرسال تنبيه» button calls sendDueReminder with
      // force=true directly instead).
      const r = await this.sendDueReminder(v.id);
      if (r.sent) {
        reminded++;
        remindedVendors.push(v.id);
      }
      // --- SUSPEND (oldest unpaid month ended > 7 days ago) ---
      const graceRunning = !!(sub.graceUntil && sub.graceUntil >= today);
      const pastGraceWeek =
        !!oldestUnpaid && addDays(lastDayOfMonth(oldestUnpaid), 7) < today;
      // R35 — a payment in the last 7 days buys a fresh week: the
      // ledger attributes every payment to its CURRENT month (paidAt),
      // so a vendor behind on OLD months can never clear them by
      // paying (each payment covers the current month only) — without
      // this guard the sweep would re-suspend him the hour after he
      // paid. Paying vendors therefore stay active while they keep
      // paying; the old months stay visible as owed debt for the owner
      // (a payment-month-attribution fix — letting a payment cover the
      // oldest unpaid month — is a separate, larger change).
      const lastPaidDay = s.lastPaidAt ? dayStr(new Date(s.lastPaidAt)) : null;
      const paidRecently = paidWithinDays(lastPaidDay, today, 7); // R4-D426: نفس حارس المهمة اليومية التقويمي
      // النموذج المتدحرج (أحمد 2026-12-09): التاجر الذي له شهر
      // مفعّل يُقاس إيقافه بنهاية ذلك الشهر + فترة السماح — لا
      // بانتهاء أقدم شهر تقويمي. بلا paidUntil (لم يدفع أبدًا) تبقى
      // القاعدة التقويمية كما كانت. القرار واحد هنا وفي المهمة
      // اليومية (shouldSuspendVendorRolling).
      const paidUntil = s.subscriptionPaidUntil;
      const suspendNow = paidUntil
        ? shouldSuspendVendorRolling({
            paidUntil,
            today,
            graceActive: graceRunning,
            lastPaidDay,
            graceDays,
            owedAmount,
          })
        : pastGraceWeek && !graceRunning && !paidRecently;
      if (
        suspendNow &&
        v.status !== 'suspended' &&
        sub.status !== 'suspended'
      ) {
        // Gap ops F: this branch used to save the snapshot vendor/
        // subscription rows directly — no lock, no CAS — so a
        // vendor who paid during the sweep (or was granted grace /
        // toggled off) was suspended from stale data and the
        // payment's reactivation overwritten. Delegate to the
        // shared locked writer with a fresh-dues re-check inside
        // the sub-pay lock; quiet keeps this sweep's own audit/
        // notification wording below, written only on a real
        // suspension.
        const out = await this.suspendVendorInternal(
          v.id,
          `owed ${owedAmount} EGP (due-sweep)`,
          null,
          { recheck: { mode: 'due-sweep', today, graceDays }, quiet: true },
        );
        if (out && 'skipped' in out && out.skipped) continue;
        await this.audit.save(
          this.audit.create({
            actorId: ownerAdmin?.id ?? v.ownerId,
            action: 'vendor.suspended',
            resourceType: 'vendor',
            resourceId: v.id,
            details: {
              vendorId: v.id,
              source: 'due-sweep',
              oldestUnpaidMonth: oldestUnpaid,
              owedAmount,
            },
          }),
        );
        // F32: via notify() — adds sender + best-effort push.
        await this.notify(
          v.ownerId,
          'subscription',
          'تم تعطيل نشاطك مؤقتًا لعدم دفع الاشتراك',
          `عُطّل نشاط «${v.nameAr}» مؤقتًا لأن اشتراك ${owedAmount} جنيه لم يُدفع بعد مرور أسبوع على استحقاقه — ادفع الاشتراك بأي من الطرق الأربع ليُعاد تفعيل حسابك فورًا.`,
          {
            vendorId: v.id,
            owedAmount,
            oldestUnpaidMonth: oldestUnpaid,
            senderName: 'مالك المنصة',
          },
        );
        await this.notifyTeamPaymentsView(
          v,
          'subscription',
          'تم تعطيل نشاطكم مؤقتًا لعدم دفع الاشتراك',
          `عُطّل نشاط «${v.nameAr}» مؤقتًا لأن اشتراك ${owedAmount} جنيه لم يُدفع بعد مرور أسبوع على استحقاقه.`,
          {
            vendorId: v.id,
            owedAmount,
            oldestUnpaidMonth: oldestUnpaid,
            senderName: 'مالك المنصة',
          },
        );
        suspended++;
        suspendedVendors.push(v.id);
      }
    }
    // دفع المستحقات (أحمد 2026-12-08 22:26): الاستحقاق المتأخر
    // ينبّه التاجر والمالك — التذكير يصل التاجر من sendDueReminder،
    // وهذا الملخص يصل كل المالكين النشطين كلما ذكّر السويب الكامل
    // تاجرًا جديدًا (مرة/يوم لكل تاجر بالفعل، فلا تكرار ولا إزعاج).
    if (!single && remindedVendors.length) {
      const names = remindedVendors.map((id) => {
        const s = summaryById.get(id);
        const vn = vendors.find((x) => x.id === id);
        return `«${vn?.nameAr ?? id}» — ${Number(s?.owedAmount ?? 0)} جنيه`;
      });
      const commissionTotal = rows.reduce(
        (a, r) => a + Number(r.commissionOwed ?? 0),
        0,
      );
      await this.notifyAdmins(
        'subscription_overdue_digest',
        'مستحقات متأخرة بانتظار التحصيل',
        `${remindedVendors.length} ${remindedVendors.length === 1 ? 'تاجر' : 'تجار'} عليهم مستحقات متأخرة: ${names.join('، ')}. إجمالي العمولة المستحقة على المنصة: ${commissionTotal} جنيه.`,
        { vendorIds: remindedVendors, commissionOwedTotal: commissionTotal },
      );
    }
    return {
      skipped: false,
      reminded,
      suspended,
      remindedVendors,
      suspendedVendors,
      alreadySuspended,
      alreadySuspendedVendors,
      suspendedTotal: suspended + alreadySuspendedVendors.length,
    };
  }

  // ---- notifications ----
  /** F3 — the bell is scoped to the EFFECTIVE identity, server-side:
   *  the caller only ever sees notifications addressed to his own user
   *  id. An impersonated employee session (POST /auth/impersonate)
   *  carries the EMPLOYEE's own token, so the owner's notifications are
   *  unreachable from it — the old failure was the owner token being
   *  reused client-side for the "act as employee" view, which returned
   *  all 13 owner notifications. Action metadata (data.actionKind —
   *  the approve/reject actions) is present ONLY when the effective
   *  identity is the owner: a vendor's own approval notification and
   *  any employee's notifications carry no actions, even if an old
   *  stored row still has an actionKind in its data. R35 (item 29):
   *  exception — the recipient's OWN action kinds (viewing / receipt /
   *  order / booking / delivery review) survive the strip; they act on
   *  the recipient's own records, not on owner powers. */
  /** R35 (S11-D-06) — owner notifications for subscription money
   *  events. Same notify/notifyAdmins pattern as commerce/ops. */
  private async notify(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
    tx?: TermsTx,
  ) {
    // Money-adversarial-4 P1-1: inside an ambient money
    // transaction the bell/push must wait for commit — a rolled
    // back refund/payment must not notify as if it landed.
    if (!tx && currentMoneyEm())
      return afterMoneyCommit(() =>
        this.notifyNow(userId, type, titleAr, bodyAr, data),
      );
    return this.notifyNow(userId, type, titleAr, bodyAr, data, tx);
  }
  private async notifyNow(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
    tx?: TermsTx,
  ) {
    // تجميد النشاط (أحمد 2026-12-11): إشعارات النشاط تتكتم عن
    // التاجر المجمّد وفريقه — المستحقات والتجميد/فكه بس اللي توصل،
    // وإشعاراته كعميل عادي توصل عادي.
    // R4-D440: داخل معاملة الشروط الفحص على mgr المعاملة نفسه —
    // على this.ds كان بيطلب اتصال pool ثانيًا والمعاملة محتفظة
    // باتصالها، فدفعة 12 موافقة تجمد ذاتيًا (pool max 10) واللي
    // في الطابور يرجع 500 بعد connectionTimeout.
    if (
      await shouldSuppressFrozenNotification(
        tx ? tx.mgr : this.ds,
        userId,
        type,
        data,
      )
    )
      return;
    // FINISH-LINE (notifications-audit — fill-test sender labels):
    // derive the bell's «من:» sender once, from data the call sites
    // already carry: a notice TO the customer is FROM the merchant;
    // any other notice carrying a customerName is FROM that customer.
    // An explicit data.senderName always wins.
    const d: Record<string, unknown> = { ...data };
    if (d.senderName == null) {
      if (
        d.customerId != null &&
        scalarString(d.customerId) === String(userId) &&
        d.merchantName
      )
        d.senderName = d.merchantName;
      else if (d.customerName) d.senderName = d.customerName;
    }
    const _prep = prepareNotification(userId, type, titleAr, bodyAr, d);
    titleAr = _prep.titleAr;
    bodyAr = _prep.bodyAr;
    // R4-D454 + notification-copy: stamp event identity on prepared data.
    await stampNotificationEventKey(this.ds, type, _prep.data);
    const notifications = tx
      ? tx.mgr.getRepository(Notification)
      : this.notifications;
    await notifications.save(
      notifications.create({ userId, type, titleAr, bodyAr, data: _prep.data }),
    );
    // R4-D440: الـpush (شبكة) ونسخ المرآة (قراءة صفوف ملتزمة) لا
    // يصلحان داخل معاملة الموافقة — كانا سيحتجزون اتصالها ويرون
    // جرسًا غير ملتزم بعد. مع tx يُرحَّلان لما بعد الالتزام؛ بلا tx
    // نفس السلوك القائم حرفيًا.
    const sideEffects = async () => {
      // F32 (notifs-matrix) — every bell row ALSO gets a best-effort
      // web push; failure isolation is MANDATORY (incl. unconfigured
      // VAPID 503) and must NEVER fail the calling transition.
      const oid = data.orderId != null ? scalarString(data.orderId) : '';
      const bid = data.bookingId != null ? scalarString(data.bookingId) : '';
      const tag = oid ? `order-${oid}` : bid ? `booking-${bid}` : undefined;
      try {
        await this.push?.sendToUser(userId, {
          title: titleAr,
          body: bodyAr,
          url: _prep.url,
          tag,
        });
      } catch {
        // Best-effort only: the bell row above is the durable record.
      }
      // إشعارات مزدوجة (فكرة 2 — أحمد 2026-12-10): نسخة لشركة/
      // تاجر الموظف/المندوب التابع، بلا تكرار لنفس الشخص أو الحدث؛
      // النسخة نفسها ما تتمسّخش وأي فشل يُبتلع.
      try {
        // R4-D454: الحساب والكتم مركزيان في company-notify (دور
        // المستلم + نطاق النشاط + هوية الحدث لا العنوان) — يحل محل
        // المرآة الداخلية القديمة بمفتاح العنوان.
        await dispatchWorkMirror(
          this.ds,
          this.notifications,
          (uid, t, title, body, data) => this.notify(uid, t, title, body, data),
          userId,
          type,
          titleAr,
          bodyAr,
          _prep.data,
        );
      } catch {
        /* best-effort — الأصلي وصل خلاص */
      }
    };
    if (tx) tx.afterCommit.push(sideEffects);
    else await sideEffects();
  }
  /** فكرة 1 — تسويات/عمولة: نسخة إشعار التاجر لموظفينه النشطين
   *  اللي معاهم payments.view صراحةً (إشعار مزدوج موظف+تاجر). */
  private async notifyTeamPaymentsView(
    vendor: Vendor,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown>,
    tx?: TermsTx,
  ): Promise<void> {
    const run = async (t?: TermsTx) => {
      const team = t ? t.mgr.getRepository(VendorTeamMember) : this.team;
      const rows = await team.find({ where: { vendorId: vendor.id } });
      for (const row of rows) {
        if (row.userId === vendor.ownerId) continue;
        if (
          !(await teamRowGrantsWithToggles(
            t ? t.mgr : this.ds,
            row,
            'payments.view',
          ))
        )
          continue;
        await this.notify(
          row.userId,
          type,
          titleAr,
          bodyAr,
          {
            ...data,
            vendorId: vendor.id,
            merchantName: vendor.nameAr,
            actorId: vendor.ownerId,
          },
          t,
        );
      }
    };
    try {
      // R4-D440: داخل معاملة الموافقة تحت SAVEPOINT حتى لا يُجهض
      // فشل نسخة الموظف (جهد إضافي) الانتقال نفسه.
      if (tx) await this.termsSavepoint(tx, run);
      else await run();
    } catch {
      /* نسخة الموظف جهد إضافي */
    }
  }
  private async notifyAdmins(
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
    skip: string[] = [],
  ) {
    const admins = await this.users.find({
      where: { role: 'admin', status: 'active' },
    });
    for (const a of admins) {
      if (skip.includes(a.id)) continue;
      await this.notify(a.id, type, titleAr, bodyAr, data);
    }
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
    // Coverage1 P1-8: destructive bulk delete = platform owner only
    // (no granted codes — a delegate with admin.users could wipe
    // everyone's bell evidence), audited below, and never touches
    // the platform owner's own rows or money-evidence types.
    await this.assertOwner(admin);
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
    const BATCH = 1000;
    const MAX_BATCHES = 5;
    const ownerEmail = platformOwnerEmail();
    const evidenceGuard = `AND n2.type !~* '(payment|receipt|refund|commission|subscription|wallet|settlement)'
                 AND NOT EXISTS (
                   SELECT 1 FROM users ou
                    WHERE ou.id::text = n2."userId"::text AND ou.role = 'admin'
                      AND lower(ou.email) = lower($2))`;
    for (const [key, table, countKey] of kinds) {
      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const rows = await this.ds.query<unknown[]>(
          `DELETE FROM notifications n
            WHERE n.id IN (
              SELECT n2.id FROM notifications n2
               WHERE jsonb_typeof(n2.data->$1) = 'string'
                 AND n2.data->>$1 <> ''
                 ${evidenceGuard}
                 AND NOT EXISTS (
                   SELECT 1 FROM ${table} t
                    WHERE t.id::text = n2.data->>$1)
               LIMIT ${BATCH})
            RETURNING n.id`,
          [key, ownerEmail],
        );
        const n = returningRows(rows).length;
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
        const rows = await this.ds.query<unknown[]>(
          `DELETE FROM notifications n WHERE n.id IN (
             SELECT n2.id FROM notifications n2
              WHERE n2."isRead" = $1
                AND n2."createdAt" < now() - ($2::int * interval '1 day')
                ${evidenceGuard}
              LIMIT ${BATCH}
           ) RETURNING n.id`,
          [isRead, days, ownerEmail],
        );
        const n = returningRows(rows).length;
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
    let auditFailed = false;
    try {
      if (this.audit?.save)
        await this.audit.save(
          this.audit.create({
            actorId: admin.id,
            action: 'notifications.orphans_cleaned',
            resourceType: 'notification',
            details: {
              deleted,
              ...counts,
              deletedRetention,
              truncated,
              force,
            },
          }),
        );
    } catch {
      auditFailed = true;
    }
    return {
      deleted,
      ...counts,
      deletedRetention,
      skipped: false,
      truncated,
      auditFailed,
    };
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
    // Coverage1 P2-19: full actionKinds only for the platform owner
    // identity, not every admin.
    const isOwner = isPlatformOwnerRow(dbUser);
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
    if (q.beforeId !== undefined && q.beforeId !== '') {
      if (!UUID_RE.test(q.beforeId))
        throw new BadRequestException('معرّف مؤشر الصفحة (beforeId) غير صحيح');
      if (!before)
        throw new BadRequestException(
          'beforeId لازم ييجي مع before (مؤشر صفحة كامل)',
        );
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
    const rawRows = await qb
      .orderBy('n.createdAt', 'DESC')
      .addOrderBy('n.id', 'DESC')
      .take(limit)
      .getMany();
    // i18n8 stale-rest: a stale manual notification twin is masked
    // for the recipient (original + label); the platform owner
    // keeps text + marker for review.
    const rows = await fillRowsWithStaleMask(
      this.ds,
      'notifications',
      rawRows,
      isOwner,
    );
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
    // Coverage1 P2-19: conditional UPDATE — a row deleted between
    // read and save must not be resurrected by save().
    const r = await this.notifications.update({ id, userId }, { isRead: true });
    if (!r.affected) throw new NotFoundException('الإشعار غير موجود');
    const n = await this.notifications.findOne({ where: { id, userId } });
    if (!n) throw new NotFoundException('الإشعار غير موجود');
    return n;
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
    const r = await this.notifications.delete({ id, userId });
    if (!r.affected) throw new NotFoundException('الإشعار غير موجود');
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
  async list(
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Res({ passthrough: true })
    res?: { setHeader: (k: string, v: string) => void },
  ) {
    const page = await this.svc.listCouriersEnrichedPage(status, {
      limit,
      offset,
    });
    res?.setHeader('X-Total-Count', String(page.total));
    res?.setHeader('X-Truncated', page.truncated ? '1' : '0');
    return page.rows;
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
  /** بحث المرشح POST بالجسم (2026-12-22) — الاسم/الرقم لا يسافران
   *  في الـURL بعد الآن. */
  @HttpCode(200)
  @Post('search')
  search(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: TeamCandidateSearchDto,
  ) {
    return this.svc.searchTeamCandidate(vendorId, u, dto.name, dto.phone);
  }
  /** GET القديم بباراميترات name/phone: لا بحث ولا حرق ميزانية تعداد
   *  — رد 426 بنفس شكل بوابة إصدار العميل فيفتح تنبيه التحديث عند
   *  صفحة قديمة بدل 404 صامت. */
  @Get('search') searchLegacyGet() {
    throw teamCandidateSearchUpdateRequired();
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
  /** بحث آمن بالاسم الكامل + الموبايل معًا بالظبط — النتيجة الاسم
   *  بس. POST بالجسم (2026-12-22) لا باراميترات URL. */
  @HttpCode(200)
  @Post('search')
  search(
    @Param('vendorId') vendorId: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: TeamCandidateSearchDto,
  ) {
    return this.svc.searchTeamCandidate(vendorId, u, dto.name, dto.phone);
  }
  /** GET القديم: 426 تحديث، بلا بحث ولا حرق ميزانية (انظر
   *  VendorTeamInvitationsController.searchLegacyGet). */
  @Get('search') searchLegacyGet() {
    throw teamCandidateSearchUpdateRequired();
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
    b: CourierPermissionsBodyDto,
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
  @Get('plans') plans(@CurrentUser() u: AuthedUser) {
    return this.svc.listPlans(u);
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
    b: CategoryTiersBodyDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.setCategoryTiers(b?.tiers ?? [], u, {
      confirmEmpty: b?.confirmEmpty === true,
    });
  }
  /** R35 (P1-4/P1-5) — run the daily subscription job on demand
   *  (owner panel button + verifiers): grace expiry, past-due
   *  suspension, due reminders, registered daily tasks. Returns the
   *  run report. The job also runs on a 24h timer from boot.
   *
   *  DECISION (dynamic-API audit P2-7, 2026-12-21): manual sweep
   *  EXECUTION (this job, commission settlement/reminders,
   *  due-sweep, heal-plan-bindings, and the sibling booking/order/
   *  finance/ops/recurring sweeps) stays delegable to an UNSCOPED
   *  holder of the named manage code — Ahmed's full-delegation rule
   *  («كل حاجة متاحة لي واقدر ادي صلاحيات لموظفيني بها», and
   *  security-finish pins granted subscriptions.manage executing
   *  due-sweep). The bounds that make that safe: a vendor-SCOPED
   *  holder is refused on these no-target platform routes
   *  (SCOPED_NO_TARGET_PLATFORM_PERMISSIONS / PLATFORM_ONLY),
   *  future dates/periods are capped at today above, and every
   *  sweep is the same idempotent/throttled routine the scheduler
   *  runs — a delegate can trigger it early, never widen it.
   *  Owner-only execution remains reserved for the legacy
   *  high/destructive inventory (backups, reset, whatsapp
   *  enable/disable, category toggles, …). */
  @UseGuards(PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Post('admin/run-daily-job')
  runDailyJob(@Body() b?: DateBodyDto) {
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
    @Body() dto: DaysBodyDto,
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
    dto: VendorFeesBodyDto,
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
    @Body() b: PeriodBodyDto,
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
  runCommissionReminders(@CurrentUser() u: AuthedUser, @Body() b: DateBodyDto) {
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
    @Body() b: DelegateBodyDto,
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
    @Body() b: ExtendDeadlineBodyDto,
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
    @Body() b: FrozenBodyDto,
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
    b: MarkCashPaidBodyDto,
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
  dueSweep(@CurrentUser() u: AuthedUser, @Body() b: SweepBodyDto) {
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
    @Body() body?: TzBodyDto,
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
    @Body() b: CommissionCashPaidBodyDto,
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
   *  (the owner's bell also sweeps lazily on every list). Owner-only
   *  inside the service; the controller guard is notifications.view. */
  @Post('cleanup-orphans') cleanup(
    @CurrentUser() u: AuthedUser,
    @Body() body?: CleanupOrphansBodyDto,
  ) {
    // Coverage1 P1-8: force (skip the hourly throttle) needs an
    // explicit confirmation token; a bare POST is throttled.
    const force = body?.force === true && body?.confirm === 'cleanup-orphans';
    return this.svc.cleanupOrphanNotifications(u, force);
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
