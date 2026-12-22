// Ops module — friend-prompt expansion (2026-11-25).
// Trusted merchant badges (§12), support tickets (§17), vendor team (§27.8),
// internal company tasks (§27.9), operations center (§27.11), ads &
// sponsorship (§14), unified «طلباتي وحجوزاتي» (§10), employee records
// & departments (§4). Every endpoint is server-enforced (PermissionsGuard
// and/or service-level scope checks); sensitive ops write audit_log rows.
// Points & rewards stay HIDDEN — no loyalty endpoints exist anywhere.
import {
  AdReviewBodyDto,
  FingerprintBodyDto,
  AdUpdateBodyDto,
  DocumentReviewBodyDto,
  MessageBodyDto,
  ReasonBodyDto,
} from '../body-dtos';
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Param,
  Body,
  UseGuards,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  ValidationPipe,
  Query,
  Req,
  HttpException,
  UseInterceptors,
  UploadedFile,
  Res,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { PermissionsImportRateGuard } from '../import-rate.guard';
import type { Response } from 'express';
import {
  parseProductImportFile,
  ProductImportFileError,
  PRODUCT_IMPORT_MAX_FILE_BYTES,
  PRODUCT_IMPORT_TOO_LARGE_MESSAGE_AR,
} from '../catalog/product-excel';
import {
  planPermissionsImport,
  buildPermissionsTemplateXlsx,
  PermissionImportFileError,
} from '../permissions-excel';
import { SENSITIVE_TEAM_PERMISSIONS } from '../role-permissions';
import { XLSX_CONTENT_TYPE } from '../xlsx';
import { redactLogString } from '../observability';
import { arabicDiagnosticError } from '../http-exception-filter';
import { prepareNotification, roleAr } from '../notification-copy';
import {
  fetchStaleTranslationFields,
  fillContentI18nOnRead,
  fillRowsWithStaleMask,
  staleFieldsMatchingRow,
} from '../content-i18n';
import { revokeAllUserSessions, assertStepUpFor } from '../auth/session-revoke';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import {
  Repository,
  DataSource,
  QueryFailedError,
  In,
  Between,
  IsNull,
  LessThan,
  LessThanOrEqual,
  MoreThan,
  MoreThanOrEqual,
  Not,
} from 'typeorm';
import type { FindOptionsWhere, QueryDeepPartialEntity } from 'typeorm';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  IsInt,
  IsArray,
  IsIn,
  IsDateString,
  IsBoolean,
  Min,
  Max,
  ArrayMaxSize,
  MaxLength,
} from 'class-validator';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { paymentProof } from '../payment-proof';
import {
  Vendor,
  User,
  Order,
  OrderStatusHistory,
  Booking,
  BookableResource,
  Delivery,
  Courier,
  AuditLog,
  VendorVerification,
  VerificationDocument,
  VendorViolation,
  SupportTicket,
  TicketReply,
  TicketInternalNote,
  VendorTeamMember,
  VendorTeamInvitation,
  DeliveryCompany,
  CompanyTask,
  AdCampaign,
  Department,
  Employee,
  EmployeeActivity,
  Subscription,
  Notification,
  AdPayment,
  Address,
  Product,
  AppConfig,
  ViewingRequest,
  DeliveryFee,
  AD_TYPES,
  Category,
  PaymentReceipt,
  ESTATE_AD_TYPES,
  NewsItem,
  // عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01).
  RefundRequest,
  EmployeeCommissionRate,
  EmployeeCommissionPayment,
  OptionToggle,
} from '../entities';
import { PushModule, PushService, RealtimeService } from '../push/push.module';
import { recordRecruiterChange, recruiterAt } from '../recruiter-history';
import { VendorRecruiterHistory } from '../entities';
import { PeopleModule, PeopleService } from '../people/people.module';
import type {
  BadgeStatus,
  TicketStatus,
  TaskStatus,
  TicketPriority,
  PaymentMethod,
} from '../entities';
import {
  normalizeReceiptRef,
  isValidReceiptRef,
  RECEIPT_REF_INVALID_AR,
} from '../receipt-antifraud';
import {
  runReceiptSerialized,
  RECEIPT_CONFLICT_AR,
} from '../receipt-atomicity';
import {
  assertPaymentReferenceFree,
  claimPaymentReference,
  paymentMethodsCompatible,
  receiptRefLockKey,
} from '../payment-reference';
import type { EntityManager } from 'typeorm';
import {
  JwtAuthGuard,
  OptionalJwtGuard,
  CurrentUser,
  dayStr,
  isEgyptianMobile,
  normalizeEgyptianPhone,
  cairoDayStartInstant,
  addCalendarDays,
  calendarDayDiff,
  escapeLikePattern,
} from '../common';
import type { AuthedUser } from '../common';
import { formatAddressAr, resolveBookingContact } from '../booking-contact';
import {
  PermissionsGuard,
  RequirePermissions,
  effectivePermissions,
  validateTeamPermissions,
  assertOwnerOrGranted,
  assertOwnerOrGrantedForVendor,
  assertActivityOwnerOnly,
  isManagerOf,
  assertCanActOnUser,
  assertNotSelfDealing,
  teamRowGrants,
  teamRowEffectiveActive,
  effectiveTeamPermissions,
  visibleTeamWindows,
  buildTeamPermissionWindow,
  buildTeamPermissionWindows,
  mergeTeamPermissionWindow,
  teamPermissionOptionsForActivity,
  teamPermissionLabelAr,
  teamRowDenies,
  teamRowGrantsWithToggles,
  scopedStaffMayAccessVendor,
  TEAM_GRANTABLE_PERMISSIONS,
  teamOptionEnabled,
  teamMembershipActive,
  isTeamSensitivePermission,
  effectiveResourceScopes,
  effectiveTeamPermissionsWithToggles,
  delegatedTeamGrantError,
  assertPlatformOwnerOnly,
  platformAuthorityLevel,
  platformOptionVeto,
  platformVetoBlocksAll,
} from '../rbac';
import {
  parseGrantExpiry,
  grantExpiryLabelAr,
  userToggleAllowed,
} from '../grant-duration';
import { normalizeResourceScopes } from '../clinic-scheduling';
import {
  buildEmergencyDelegation,
  normalizeEmergencyDelegation,
  emergencyDelegationState,
  delegatedSchedulingGrantError,
  DELEGATED_SCHEDULING_PERMISSIONS,
  type EmergencyDelegation,
} from '../emergency-delegation';
import {
  dispatchWorkMirror,
  stampNotificationEventKey,
} from '../company-notify';
import {
  setOptionToggle,
  clearOptionToggle,
  listOptionToggles,
} from '../option-toggle-store';
/** S3 — the owner-set default delivery fee, shared with the quote
 *  funnel (delivery-math): public price info, like the ad packages. */
import { defaultDeliveryFeeOf } from '../delivery-math';
import {
  assertOwnerOptionEnabled,
  effectiveOption,
  loadOwnerOptionsStore,
  OWNER_OPTION_DEFS,
} from '../owner-options';
import { cardGatewayEffectivelyActive } from '../card-gateway/card-gateway-state';
import { expansionPublicLinks } from '../expansion-center/expansion-center.module';
import { pickAllowed } from '../update-whitelist';
import {
  NEWS_CATEGORIES,
  isNewsCategory,
  GOV_DIRECTORY_DEFAULTS,
  cleanGovDirectory,
  parseGovDirectory,
} from '../news-events-extra';
import { sharedLimiter, type SharedLimiter } from '../scale/shared-limiter';
import { applyAdReview } from '../ad-review-tx';
import {
  isSafePublicImageUrl,
  PUBLIC_IMAGE_URL_ERROR_AR,
} from '../product-contract';
import {
  assertMoneyCap,
  assertNumericCap,
  assertPasswordStrength,
  isRealDateStr,
} from '../input-limits';
import { parsePagination, paginateArray, slimHeavyFields } from '../pagination';
import {
  activationPowersOn,
  normalizePendingTerms,
} from '../vendor-activation';
import {
  FREE_LISTINGS_LIMIT,
  FREE_LISTINGS_LIMIT_MESSAGE_AR,
  FREE_LISTINGS_LIMIT_STEPS_AR,
  isFreeTwoScope,
  countFreeListingsUsed,
  NEW_CAR_AD_TYPE,
  USED_CAR_AD_TYPE,
} from '../free-listings';
/** عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01) —
 *  الحساب النقي (دوال بلا قاعدة بيانات) من employee-commission. */
import {
  computeEmployeeCommission,
  rateAt,
  employeeOrderCollected,
} from '../employee-commission';
import {
  bookingPaymentParts,
  isSoldBookingStatus,
  isSoldOrderStatus,
} from '../finance/finance-buckets';
import { sumMoney } from '../money';
import type { CommissionRateRow } from '../employee-commission';
import {
  ACTIVITY_FROZEN_MESSAGE_AR,
  assertActivityNotFrozen,
  isActivityFrozen,
  shouldSuppressFrozenNotification,
} from '../commission-freeze';
import { parseVerificationDocumentRef } from '../uploads/uploads.module';
/** حالات الاسترداد المعتمدة — نفس قائمة finance.module.ts
 *  (APPROVED_REFUND_STATUSES، غير مصدَّرة): المال خرج فعلًا من ذمة
 *  النشاط. أي تغيير هناك يجب أن ينعكس هنا. */
const APPROVED_REFUND_STATUSES = [
  'approved',
  'cash_pending_admin',
  'settled_cash',
  'settled_wallet',
  'settled_customer',
  'disputed',
] as const;

function ref(prefix: string) {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}
/** Fix round 6, I4 — ticket type synonyms the Help Center forms send. */
const TICKET_TYPE_ALIASES: Record<string, SupportTicket['type']> = {
  order_issue: 'order_issue',
  order: 'order_issue',
  booking_issue: 'booking_issue',
  booking: 'booking_issue',
  payment: 'payment',
  delivery: 'delivery',
  account: 'account',
  other: 'other',
  general: 'other',
  support: 'other',
  technical: 'other',
  complaint: 'other',
  suggestion: 'other',
  inquiry: 'other',
};
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** نهاية نافذة مؤقتة كما يقرأها الموظف: تاريخ ووقت بتوقيت القاهرة
 *  صراحةً (لا ISO خام بتوقيت UTC في نص الإشعار — تدقيق العقد §6). */
function teamWindowEndCairoAr(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const got: Record<string, string> = {};
  for (const x of parts) got[x.type] = x.value;
  const hour = got.hour === '24' ? '00' : got.hour;
  return `${got.year}-${got.month}-${got.day} ${hour}:${got.minute} بتوقيت القاهرة`;
}

/** F32 api-contract (F3) — the PUBLIC ad shape. A paid campaign's
 *  receipt evidence (reference number, method, amount, status,
 *  timestamps) and the internal fields (idempotency key, creator,
 *  reviewer, review note) are never public: /ads/active, /ads/unified
 *  and a non-owner/non-creator GET /ads/:id all serve this shape.
 *  Kept on purpose: paidAmount / paymentStatus / paidAt — the coarse
 *  «مدفوع» fact the frontend labels from (not receipt evidence).
 *  The owner and the ad's own creator/vendor still read the full row
 *  (their own receipt flow screens need it). */
function publicAd(
  a: AdCampaign,
  contactVisible = false,
  staleFields: string[] = [],
): Record<string, unknown> {
  const {
    receiptNumber: _rn,
    receiptNumberNorm: _rnn,
    paymentMethod: _pm,
    receiptMethod: _rm,
    receiptAmount: _ra,
    receiptStatus: _rs,
    receiptSubmittedAt: _rsa,
    receiptConfirmedAt: _rca,
    idempotencyKey: _ik,
    createdById: _cb,
    reviewedBy: _rb,
    reviewNote: _rnote,
    contactPhone: _cp,
    // Privacy audit 2026-12-15: what the advertiser paid the
    // platform (amount/when/status) is internal money — the public
    // shape keeps only the package price + sponsored/isFree flags.
    paidAmount: _pa,
    paidAt: _pat,
    paymentStatus: _ps,
    ...rest
  } = a as AdCampaign & Record<string, unknown>;
  void _rn;
  void _rnn;
  void _pm;
  void _rm;
  void _ra;
  void _rs;
  void _rsa;
  void _rca;
  void _ik;
  void _cb;
  void _rb;
  void _rnote;
  void _cp;
  void _pa;
  void _pat;
  void _ps;
  // أحمد 2026-12-09 (3 تعديلات — أرقام للمسجلين بس): رقم التواصل
  // في الإعلان لا يظهر للضيف أبدًا — null + contactVisible: false؛
  // أي مسجَّل يشوفه زي قبل كده.
  // R3 EN residue: fill titleEn/descriptionEn/featuresEn/typeEn on
  // read for legacy listings (stored row + original untouched).
  return {
    // i18n8 P1-1: stale manual ad twins masked (original + label).
    ...fillContentI18nOnRead(rest as Record<string, unknown>, staleFields),
    contactPhone: contactVisible ? a.contactPhone : null,
    contactVisible,
  };
}
/** Fix round 6, I3 — same end-time math as CommerceService
 *  (presentBooking): duration + healed endTime for the unified
 *  «طلباتي وحجوزاتي» items, so no view renders «—»/NaN. */
function addMinutes(t: string, mins: number) {
  const [h, m] = t.split(':').map(Number);
  const d = new Date(2000, 0, 1, h, m + mins);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function hourNum(t: string | null | undefined): number | null {
  if (!t) return null;
  const [h, m] = String(t).split(':').map(Number);
  if (Number.isNaN(h)) return null;
  return h + (Number.isNaN(m) ? 0 : m) / 60;
} // ---------------- DTOs ----------------
export class CreateDocDto {
  @IsString() @MaxLength(255) docType!: string;
  // Blocker-documents: column widened to text (migration
  // blocker-verification-document-fileurl.sql) so this 2048 cap no
  // longer exceeds varchar(255). The value itself is validated in
  // submitDocument: only an app-issued private 'document' upload ref
  // (photos-private/document/<uploader>/<uuid>.<ext>) is accepted —
  // arbitrary external URLs are rejected, never stored.
  @IsOptional() @IsString() @MaxLength(2048) fileUrl?: string;
}
export class GrantBadgeDto {
  @IsString()
  @IsIn(['verified', 'trusted', 'premium_partner'])
  status!: BadgeStatus;
  // Any payment-related flag in the body is REJECTED (see grantBadge).
  @IsOptional() subscriptionPaid?: unknown;
  @IsOptional() adPaid?: unknown;
  @IsOptional() paidForBadge?: unknown;
}
/** عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01). */
export class SetRecruiterDto {
  /** Employee.id أو null/غياب = «مباشر / مفيش موظف». */
  @IsOptional() @IsString() @MaxLength(128) employeeId?: string | null;
}
export class SetCommissionRateDto {
  @IsNumber() @Min(0) @Max(100) ratePercent!: number;
}
export class MarkCommissionPaidDto {
  @IsString() @MaxLength(64) from!: string;
  @IsString() @MaxLength(64) to!: string;
}
export class ViolationDto {
  @IsString() @MaxLength(2000) reason!: string;
  @IsOptional() @IsIn(['minor', 'major', 'critical']) severity?:
    'minor' | 'major' | 'critical';
  @IsOptional() @IsString() @MaxLength(128) ticketId?: string;
}
export class CreateTicketDto {
  /** Fix round 6, I4 — the Help Center form sends aliases the old DTO
   *  rejected: `title` for subject, `message`/`details` for
   *  description, type synonyms ('general', 'technical', 'complaint',
   *  'suggestion', 'inquiry'), and booking/order CODES (BK-... /
   *  DN-...) the user typed in. All are accepted and normalised in
   *  createTicket; `type` defaults to 'other' when omitted. */
  @IsOptional() @IsString() @MaxLength(255) type?: string;
  /** R47 (a) — the user's own category: 'complaint' | 'suggestion' |
   *  'inquiry'. Persisted on the ticket so the creator's «تذاكري» and the
   *  admin «الدعم» list agree. When omitted, a type synonym that IS a
   *  category word ('complaint'/'suggestion'/'inquiry') is used as the
   *  category (see createTicket); anything else leaves it null. */
  @IsOptional() @IsIn(['complaint', 'suggestion', 'inquiry']) category?: string;
  @IsOptional() @IsString() @MaxLength(128) orderId?: string;
  @IsOptional() @IsString() @MaxLength(64) orderNumber?: string;
  @IsOptional() @IsString() @MaxLength(128) bookingId?: string;
  @IsOptional() @IsString() @MaxLength(64) bookingCode?: string;
  @IsOptional() @IsString() @MaxLength(255) subject?: string;
  @IsOptional() @IsString() @MaxLength(255) title?: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsString() @MaxLength(5000) message?: string;
  @IsOptional() @IsString() @MaxLength(5000) details?: string;
  @IsOptional()
  @IsIn(['low', 'medium', 'high', 'urgent'])
  priority?: TicketPriority;
  /** Gap ops G (2026-12-17): one key per complaint intent, re-sent
   *  verbatim on double-click/retry (orders contract) — same
   *  creator + same key replays the original ticket. */
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
export class TicketReplyDto {
  @IsString() @IsNotEmpty() @MaxLength(10000) body!: string;
  // Subs-wallet adv5 P2-1: a string "false" is truthy — without
  // @IsBoolean a staff reply meant to be hidden was shown.
  @IsOptional() @IsBoolean() visibleToCustomer?: boolean;
}
export class TeamMemberDto {
  // فكرة 1 (تحقق مالي 2026-12-10): الدعوة بالاسم + الموبايل بس
  // (موبايل 100٪ + اسم ≥70٪) — userId ما عادش مدخلًا مقبولًا،
  // والـ whitelist بيسقطه فطلب بيه لوحده يرجع 400.
  @IsString() @IsNotEmpty() @MaxLength(255) name!: string;
  @IsString() @IsNotEmpty() @MaxLength(32) phone!: string;
  @IsOptional() @IsString() @MaxLength(255) role?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(200) permissions?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(100) permissionWindows?: unknown[];
  /** مدة المنح (أحمد 2026-12-15): تاريخ انتهاء العضوية/الصلاحيات (ISO) أو فاضي للدائم. */
  @IsOptional() @IsString() @MaxLength(64) expiresAt?: string | null;
  @IsOptional() resourceScopes?: Record<string, string[]>;
}
export class CreateTaskDto {
  @IsString()
  @IsIn(['complaint', 'order', 'booking', 'ops_issue'])
  sourceType!: string;
  @IsOptional() @IsString() @MaxLength(128) sourceId?: string;
  @IsString() @MaxLength(255) titleAr!: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsString() @MaxLength(128) assigneeId?: string;
  @IsOptional()
  @IsIn(['low', 'medium', 'high', 'urgent'])
  priority?: TicketPriority;
  @IsOptional() @IsDateString() dueDate?: string;
}
export class CreateAdDto {
  /** Optional for a resident listing (kind 'listing'): the server
   *  files it under the shared merged-ads activity. Required for a
   *  sponsored campaign. */
  @IsOptional() @IsString() @MaxLength(128) vendorId?: string;
  @IsString() @IsIn(['weekly', 'monthly']) package!: 'weekly' | 'monthly';
  @IsString() @MaxLength(255) titleAr!: string;
  @IsOptional() @IsString() @MaxLength(2048) imageUrl?: string;
  @IsOptional() @IsString() @MaxLength(128) targetSectionId?: string;
  @IsOptional() @IsString() @MaxLength(255) targetZone?: string;
  /** Fix round 14 (B4 — note 36): the ad's «النوع» in the ONE merged
   *  ads section — must be one of AD_TYPES (GET /ads/types). */
  @IsOptional() @IsString() @MaxLength(255) adType?: string;
  /** Fix round 14 (B4 — note 12): target area — one of GET /ads/areas
   *  ('الكل' or a village/city name). */
  @IsOptional() @IsString() @MaxLength(255) area?: string;
  /** R35 F-Ads (D9): the package price the client sends is NOT
   *  trusted — the server re-prices from its own package store and
   *  rejects a mismatch (400). Kept in the DTO so older callers'
   *  payloads still validate; the value is checked, never used. */
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(99999999.99) price!: number;
  /** Amount the customer paid while creating the ad (the app's single
   *  ad package is 200 EGP for 30 days — Ahmed 2026-12-09). Recorded
   *  with the payment time; the ad still stays hidden until the owner
   *  approves it. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  paidAmount?: number;
  @IsOptional() @IsDateString() startsAt?: string;
  @IsOptional() @IsDateString() endsAt?: string;
  /** R35 F-Ads (D2-D5, D15): 'listing' = a market listing (free,
   *  item price in itemPrice); 'campaign' = a sponsored campaign. */
  @IsOptional() @IsIn(['campaign', 'listing']) kind?: 'campaign' | 'listing';
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  itemPrice?: number;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsString() @MaxLength(32) contactPhone?: string;
  @IsOptional() @IsInt() @Min(1) @Max(1000000) sizeSqm?: number;
  @IsOptional() @IsString() @MaxLength(5000) features?: string;
  /** R35 F-Ads (D8): receipt evidence for a paid campaign — a
   *  paidAmount > 0 without receiptNumber + paymentMethod is 400. */
  @IsOptional() @IsString() @MaxLength(64) receiptNumber?: string;
  @IsOptional() @IsString() @MaxLength(255) paymentMethod?: string;
  /** R35 F-Ads (R35-SCOPE): idempotency key — re-sending the same
   *  key returns the original campaign instead of a duplicate. */
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
export class NewsDto {
  @IsString() @MaxLength(255) title!: string;
  @IsString() @MaxLength(10000) body!: string;
  @IsString() @MaxLength(255) source!: string;
  @IsOptional() @IsString() @MaxLength(255) cat?: string;
  /** فعالية (P2-3): تاريخها ومكانها ووقت انتهاء عرضها. */
  @IsOptional() @IsDateString() eventDate?: string | null;
  @IsOptional() @IsString() @MaxLength(255) location?: string | null;
  @IsOptional() @IsDateString() expiresAt?: string | null;
}
/** R35 F-Ads (suite fix): PATCH /news/:id is a PARTIAL update — the
 *  E2E (and any editor) may send only the changed field. The create
 *  DTO above still requires title/body/source; the update DTO makes
 *  every field optional and updateNews merges only what is present
 *  (source stays mandatory at CREATE, never re-demanded on edit). */
export class UpdateNewsDto {
  @IsOptional() @IsString() @MaxLength(255) title?: string;
  @IsOptional() @IsString() @MaxLength(10000) body?: string;
  @IsOptional() @IsString() @MaxLength(255) source?: string;
  @IsOptional() @IsString() @MaxLength(255) cat?: string;
  @IsOptional() @IsDateString() eventDate?: string | null;
  @IsOptional() @IsString() @MaxLength(255) location?: string | null;
  @IsOptional() @IsDateString() expiresAt?: string | null;
}
/** دليل الحكومة (P1-1): حفظ القائمة كاملة ذريًا في app_config. */
export class GovDirectoryDto {
  @IsArray() @ArrayMaxSize(200) entries!: unknown[];
}
export class AdPackagesDto {
  @IsArray() @ArrayMaxSize(10) packages!: {
    id: string;
    name: string;
    days: number;
    price: number;
  }[];
}
export class DepartmentDto {
  @IsString() @MaxLength(255) nameAr!: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
}
export class EmployeeDto {
  @IsString() @MaxLength(128) userId!: string;
  @IsString() @MaxLength(255) jobTitle!: string;
  @IsOptional() @IsString() @MaxLength(128) departmentId?: string;
  @IsOptional() @IsString() @MaxLength(128) managerId?: string;
  @IsOptional() @IsDateString() hireDate?: string;
}
/** R4-D460: real all-optional DTOs for the four PATCH routes below
 *  (were Partial<> = bypassed the ValidationPipe; department/employee
 *  ended in Object.assign). Identity fields are NOT writable:
 *  team member userId/vendorId/name/phone, task sourceType/sourceId/
 *  createdById, employee userId. */
/** نافذة خيار مؤقت لموظف: التحقق الكامل (كود قابل للمنح/تواريخ/
 *  مدة/تقاطع/حقول هوية مرفوضة) في rbac.buildTeamPermissionWindow
 *  برسائل عربية — بلا ValidationPipe عشان حقول الهوية تترفض صراحة
 *  مش تتسقط بصمت. */
export class TeamWindowDto {
  @IsOptional() code?: string | null;
  @IsOptional() @IsString() @MaxLength(16) effect?: string;
  @IsOptional() @IsString() @MaxLength(64) startsAt?: string;
  @IsOptional() @IsString() @MaxLength(64) endsAt?: string;
}
export class UpdateTeamMemberDto {
  // R4-D462 (train 19): same caps as TeamMemberDto.
  // R1of3: الدور من قائمة الدعوة نفسها — قيمة حرة كانت تتخزن كما هي.
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @IsIn([
    'manager',
    'supervisor',
    'sales',
    'cashier',
    'accountant',
    'receptionist',
    'staff',
    'courier',
  ])
  role?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(200) permissions?: string[];
  @IsOptional() @IsIn(['active', 'inactive']) status?: 'active' | 'inactive';
  /** مدد مؤقتة: قائمة كاملة تحل محل الحالية ([] = إلغاء كل المدد). */
  @IsOptional() @IsArray() @ArrayMaxSize(50) permissionWindows?: unknown[];
  /** مدة المنح: غائبة = زي ما هي، فاضية = دائمة، تاريخ = لمدة. */
  @IsOptional() @IsString() @MaxLength(64) expiresAt?: string | null;
  @IsOptional() resourceScopes?: Record<string, string[]>;
  /** Emergency delegation (R6): owner-only grant/revoke —
   *  {resourceIds: string[], durationHours?: number} to grant
   *  (max 72h), null to revoke immediately. A delegate can never
   *  set this (self or others). */
  @IsOptional() emergencyDelegation?: unknown;
}
/** Vendor employee option (Ahmed 2026-12-15): the activity owner
 *  enables/disables one team-grantable option for his whole team
 *  (no memberId) or one of his own employees (memberId), permanently
 *  or for a duration (durationMinutes XOR expiresAt). */
export class EmployeeOptionDto {
  @IsString() @MaxLength(128) optionKey!: string;
  @IsOptional() @IsString() @MaxLength(128) memberId?: string | null;
  @IsBoolean() enabled!: boolean;
  @IsOptional() @IsNumber() durationMinutes?: number | null;
  @IsOptional() @IsString() @MaxLength(64) expiresAt?: string | null;
  /** Sensitive (money) codes are default OFF: enabling one needs an
   *  explicit owner confirmation flag (reserved policy, Ahmed). */
  @IsOptional() @IsBoolean() confirmSensitive?: boolean;
}
export class UpdateTaskDto {
  // R4-D462 (train 19): same caps as CreateTaskDto.
  @IsOptional() @IsString() @MaxLength(255) titleAr?: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsString() @MaxLength(128) assigneeId?: string | null;
  @IsOptional()
  @IsIn(['low', 'medium', 'high', 'urgent'])
  priority?: TicketPriority;
  @IsOptional() @IsDateString() dueDate?: string | null;
  @IsOptional()
  @IsIn(['open', 'in_progress', 'blocked', 'done', 'cancelled'])
  status?: CompanyTask['status'];
}
export class UpdateDepartmentDto {
  // R4-D462 (train 19): same caps as DepartmentDto.
  @IsOptional() @IsString() @MaxLength(255) nameAr?: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}
export class UpdateEmployeeDto {
  // R4-D462 (train 19): same caps as EmployeeDto.
  @IsOptional() @IsString() @MaxLength(255) jobTitle?: string;
  @IsOptional() @IsString() @MaxLength(128) departmentId?: string | null;
  @IsOptional() @IsString() @MaxLength(128) managerId?: string | null;
  @IsOptional() @IsDateString() hireDate?: string | null;
  @IsOptional()
  @IsIn(['active', 'suspended', 'on_leave', 'terminated'])
  accountStatus?: Employee['accountStatus'];
}
/** Owner creates an employee WITH the login account in one call (the app's
 *  employee form: name + phone + job). A temporary password is generated
 *  and returned ONCE — the employee must change it on first login.
 *  Fix round 5, H9 — the same form is also how the owner assigns an
 *  EXISTING user as an employee: pass `userId` (or just the phone of
 *  an existing account) and the employee row is created for THAT user
 *  instead of 409ing on «Phone already registered» and creating
 *  nothing — which is exactly why «تعيين مستخدم مسجل كموظف» silently
 *  did nothing. No temp password is issued for an existing user (he
 *  already has credentials) and his password is never touched. */
export class EmployeeWithUserDto {
  @IsString() @MaxLength(255) fullName!: string;
  @IsString() @MaxLength(32) phone!: string;
  @IsOptional() @IsString() @MaxLength(254) email?: string;
  @IsString() @MaxLength(255) jobTitle!: string;
  @IsOptional() @IsString() @MaxLength(128) departmentId?: string;
  @IsOptional() @IsString() @MaxLength(128) managerId?: string;
  @IsOptional() @IsDateString() hireDate?: string;
  @IsOptional() @IsString() @MaxLength(128) userId?: string;
}

const TICKET_TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
  new: ['under_review', 'in_progress', 'closed'],
  under_review: ['in_progress', 'waiting_customer', 'resolved', 'closed'],
  in_progress: ['waiting_customer', 'resolved', 'closed'],
  waiting_customer: ['in_progress', 'resolved', 'closed'],
  resolved: ['closed', 'in_progress'],
  closed: [],
};

/** Gap ops C (2026-12-17) — internal-task lifecycle. updateTask
 *  stored any status string and any jump (the assignee could
 *  reverse done/cancelled back to work). Forward moves between the
 *  live states are the assignee's/staff's; done/cancelled are
 *  terminal — the only way back is a staff (tasks.manage) reopen
 *  to 'open', never a direct jump to in_progress/done. Same-status
 *  writes stay idempotent (handled in updateTask). */
const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  open: ['in_progress', 'blocked', 'done', 'cancelled'],
  in_progress: ['open', 'blocked', 'done', 'cancelled'],
  blocked: ['open', 'in_progress', 'done', 'cancelled'],
  done: [],
  cancelled: [],
};

/** Scalar id text: strings pass, numbers stringify, objects never
 *  become '[object Object]' in a comparison or a push tag. */
function scalarIdText(x: unknown): string {
  return typeof x === 'string'
    ? x
    : typeof x === 'number' || typeof x === 'bigint'
      ? String(x)
      : '';
}
/** Scalar text incl. booleans (stored package name / error message). */
function scalarText(x: unknown): string {
  return typeof x === 'boolean' ? String(x) : scalarIdText(x);
}

@Injectable()
export class OpsService {
  constructor(
    private push: PushService,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Order) private orders: Repository<Order>,
    @InjectRepository(OrderStatusHistory)
    private history: Repository<OrderStatusHistory>,
    @InjectRepository(Booking) private bookings: Repository<Booking>,
    @InjectRepository(BookableResource)
    private resources: Repository<BookableResource>,
    @InjectRepository(Delivery) private deliveries: Repository<Delivery>,
    @InjectRepository(Courier) private couriers: Repository<Courier>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(VendorVerification)
    private verifs: Repository<VendorVerification>,
    @InjectRepository(VerificationDocument)
    private docs: Repository<VerificationDocument>,
    @InjectRepository(VendorViolation)
    private violations: Repository<VendorViolation>,
    @InjectRepository(SupportTicket) private tickets: Repository<SupportTicket>,
    @InjectRepository(TicketReply) private replies: Repository<TicketReply>,
    @InjectRepository(TicketInternalNote)
    private notes: Repository<TicketInternalNote>,
    @InjectRepository(VendorTeamMember)
    private team: Repository<VendorTeamMember>,
    @InjectRepository(CompanyTask) private tasks: Repository<CompanyTask>,
    @InjectRepository(AdCampaign) private ads: Repository<AdCampaign>,
    @InjectRepository(AdPayment) private adPayments: Repository<AdPayment>,
    @InjectRepository(Department) private departments: Repository<Department>,
    @InjectRepository(Employee) private employees: Repository<Employee>,
    @InjectRepository(EmployeeActivity)
    private empActivity: Repository<EmployeeActivity>,
    @InjectRepository(Subscription) private subs: Repository<Subscription>,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
    @InjectRepository(Product) private products: Repository<Product>,
    // R47 (f4) — the caller's default address, for the contact fallback
    // on his own booking rows in GET /my-orders (see myOrders()).
    @InjectRepository(Address) private addresses: Repository<Address>,
    // Fix round 14 (B4) — viewing requests under «طلباتي» + the ad
    // target-area list (derived from the delivery-fee zones).
    @InjectRepository(ViewingRequest)
    private viewingRequests: Repository<ViewingRequest>,
    @InjectRepository(DeliveryFee) private fees: Repository<DeliveryFee>, // R35 (S12-D-09 + D-01): AppConfig holds the owner-set city name
    // and the estate listing fee; Category resolves the real-estate
    // section; PaymentReceipt holds the listing-fee receipt rows (kind='ad').
    // R35 F-Ads: NewsItem is the news module's table.
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(Category) private categories: Repository<Category>,
    @InjectRepository(PaymentReceipt)
    private adReceipts: Repository<PaymentReceipt>,
    @InjectRepository(NewsItem) private news: Repository<NewsItem>,
    // عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01).
    @InjectRepository(RefundRequest) private refunds: Repository<RefundRequest>,
    @InjectRepository(EmployeeCommissionRate)
    private empCommRates: Repository<EmployeeCommissionRate>,
    @InjectRepository(EmployeeCommissionPayment)
    private empCommPayments: Repository<EmployeeCommissionPayment>,
    @InjectDataSource() private ds: DataSource,
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): حارس النشر
    // في createAd — الحكم من دفتر PeopleService، لا من حقل يدوي.
    private people: PeopleService,
    // Revoke-closes-open-stream (employee password resets below).
    private realtime?: RealtimeService,
  ) {}

  private async notify(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    // Coverage P1-11: bell/audit after a landed mutation are
    // best-effort — failure never 500s a succeeded write (retry
    // would duplicate bells or collide with duplicate/404).
    try {
      await this.notifyInner(userId, type, titleAr, bodyAr, data);
    } catch {
      /* best effort */
    }
  }
  private async notifyInner(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    // تجميد النشاط (أحمد 2026-12-11): إشعارات النشاط تتكتم عن
    // التاجر المجمّد وفريقه — المستحقات والتجميد/فكه بس اللي توصل.
    if (await shouldSuppressFrozenNotification(this.ds, userId, type, data))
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
        scalarIdText(d.customerId) === userId &&
        d.merchantName
      )
        d.senderName = d.merchantName;
      else if (d.customerName) d.senderName = d.customerName;
    }
    const _prep = prepareNotification(userId, type, titleAr, bodyAr, d);
    titleAr = _prep.titleAr;
    bodyAr = _prep.bodyAr;
    // R4-D454 + notification-copy (train 14): prepare first, then stamp
    // the event identity on the PREPARED data, and save that stamped
    // data — neither side alone (copy-only loses dedup, stamp-only
    // loses sender/destination cleaning).
    await stampNotificationEventKey(this.ds, type, _prep.data);
    await this.notifications.save(
      this.notifications.create({
        userId,
        type,
        titleAr,
        bodyAr,
        data: _prep.data,
      }),
    );
    // F32 (notifs-matrix) — every bell row ALSO gets a best-effort web
    // push (commerce had this since R60; the other modules only wrote
    // the in-app row, so ticket replies, vendor approvals, job and
    // subscription notices never woke a device). Failure isolation is
    // MANDATORY: a push failure — including unconfigured VAPID
    // (sendToUser throws 503 push-not-configured) — must NEVER fail
    // the transition that called notify. Swallow everything.
    const oid = scalarIdText(data.orderId);
    const bid = scalarIdText(data.bookingId);
    const tag = oid ? `order-${oid}` : bid ? `booking-${bid}` : undefined;
    try {
      await this.push.sendToUser(userId, {
        title: titleAr,
        body: bodyAr,
        url: _prep.url,
        tag,
      });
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
  }
  private async notifyAdmins(
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    const admins = await this.users.find({
      where: { role: 'admin', status: 'active' },
    });
    for (const a of admins)
      await this.notify(a.id, type, titleAr, bodyAr, data).catch(
        () => undefined,
      );
  }

  private async log(
    actorId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    details: Record<string, unknown> = {},
  ) {
    try {
      await this.logInner(actorId, action, resourceType, resourceId, details);
    } catch {
      /* Coverage P1-11: best-effort audit — see notify(). */
    }
  }
  private async logInner(
    actorId: string,
    action: string,
    resourceType: string,
    resourceId: string,
    details: Record<string, unknown> = {},
  ) {
    // D8a: store the actor's NAME at write time so the audit list never
    // shows a bare id (older rows are resolved by name at read time in
    // AdminService.listAudit).
    const actor = actorId
      ? await this.users.findOne({ where: { id: actorId } })
      : null;
    await this.audit.save(
      this.audit.create({
        actorId,
        actorName: actor?.fullName ?? null,
        action,
        resourceType,
        resourceId,
        details,
        // Fix round 14, B6 (note 49) — same rule for the resource's name:
        // store it when the details carry it (vendor/plan/ad name), so the
        // audit list shows «name + title» instead of a bare code.
        resourceName:
          (details.nameAr as string) ??
          (details.titleAr as string) ??
          (details.name as string) ??
          null,
      }),
    );
  }
  private async hasPerm(user: AuthedUser, perm: string) {
    const eff = await effectivePermissions(this.ds, user);
    // Phase1A.2: platform-staff powers (tickets/tasks/ads manage)
    // do NOT ride along with a merchant scope — a scoped employee
    // is confined to his vendor's activity, not the whole platform.
    if (eff.scopeVendorId) return false;
    if (eff.permissions.includes('*')) {
      // Coverage-API P1-1: a second admin's '*' is kill-switch
      // vetoed on service-checked paths too; owner identity only
      // is exempt.
      if (eff.authorityLevel === 'platform-owner') return true;
      return !(await platformVetoBlocksAll(this.ds, user.id, [perm]));
    }
    return eff.permissions.includes(perm);
  }

  /** Reviews-extra P2-4: per-user ticket budgets (create/reply/
   *  reopen) — the global flood cap alone let one account mint
   *  hundreds of tickets, each bell-ing every admin with push. */
  private async reserveTicketBudget(
    key: string,
    limit: number,
    messageAr: string,
  ) {
    this.limiter ??= sharedLimiter();
    if (!(await this.limiter.reserve(key, limit, 60 * 60 * 1000))) {
      throw new HttpException(messageAr, 429);
    }
  }

  /** Reviews-extra P1-1/P1-2: is this a FINANCIAL dispute ticket
   *  (receipt/refund), as opposed to an ordinary support ticket
   *  that merely has type='payment'? The disputeKind marker is
   *  authoritative for new rows; legacy rows are recognised only
   *  through unforgeable links — refund_requests.disputeTicketId
   *  and the dispute-opened audit rows — never subject text. */
  private async financialDispute(t: SupportTicket): Promise<{
    kind: 'receipt' | 'refund';
    refundDisputed: boolean;
  } | null> {
    if (t.disputeKind === 'receipt' || t.disputeKind === 'refund') {
      let refundDisputed = false;
      if (t.disputeKind === 'refund') {
        const r = t.disputeRefId
          ? await this.refunds
              .findOne({ where: { id: t.disputeRefId } })
              .catch(() => null)
          : await this.refunds
              .findOne({ where: { disputeTicketId: t.id } })
              .catch(() => null);
        refundDisputed = r?.status === 'disputed';
      }
      return { kind: t.disputeKind, refundDisputed };
    }
    if (t.type !== 'payment') return null;
    const linked = await this.refunds
      .findOne({ where: { disputeTicketId: t.id } })
      .catch(() => null);
    if (linked)
      return {
        kind: 'refund',
        refundDisputed: linked.status === 'disputed',
      };
    if (typeof this.ds?.query === 'function') {
      const rows = await this.ds
        .query<Array<{ action: string }>>(
          `SELECT action FROM audit_log
            WHERE action IN ('receipt.dispute_opened', 'refund.dispute_opened')
              AND details->>'ticketId' = $1
            LIMIT 1`,
          [t.id],
        )
        .catch(() => []);
      if (rows?.length)
        return {
          kind: rows[0].action.startsWith('refund') ? 'refund' : 'receipt',
          refundDisputed: false,
        };
    }
    return null;
  }

  private static readonly OPEN_TICKET_STATUSES = [
    'new',
    'under_review',
    'in_progress',
    'waiting_customer',
  ];

  /** Reviews-extra P1-3: who may be assigned a ticket — active
   *  platform support staff only (DB admin, or an unscoped custom
   *  role holding tickets.manage). Assignment used to accept ANY
   *  existing user, and assignee status alone granted read/reply/
   *  close — a tickets.assign-only holder could assign a dispute
   *  to himself/a second account/the opposing vendor and read the
   *  customer's name+phone, reply as support, and close it. */
  private async assertEligibleAssignee(
    t: SupportTicket,
    assigner: AuthedUser,
    emp: User,
  ) {
    if ((emp as { status?: string }).status === 'suspended') {
      throw new ForbiddenException('الحساب ده موقوف — ماينفعش يتسند له تذكرة');
    }
    if (emp.id === t.createdById) {
      throw new ForbiddenException(
        'ماينفعش تسند التذكرة لصاحبها — الإسناد لفريق دعم المنصة بس',
      );
    }
    if (
      emp.id === assigner.id &&
      !(await this.hasPerm(assigner, 'tickets.manage'))
    ) {
      throw new ForbiddenException(
        'ماينفعش تسند التذكرة لنفسك بصلاحية الإسناد بس — لازم صلاحية إدارة التذاكر',
      );
    }
    let staff = emp.role === 'admin';
    if (!staff && typeof this.ds?.getRepository === 'function') {
      const eff = await effectivePermissions(this.ds, {
        id: emp.id,
        role: emp.role,
      } as AuthedUser).catch(() => null);
      staff =
        !!eff &&
        !eff.scopeVendorId &&
        (eff.permissions.includes('*') ||
          eff.permissions.includes('tickets.manage'));
    }
    if (!staff) {
      throw new ForbiddenException(
        'الإسناد لموظفي دعم المنصة بس (مالك المنصة أو حامل صلاحية إدارة التذاكر)',
      );
    }
    // A party to the underlying order/booking/refund/receipt never
    // handles its own ticket, even if he also holds a staff role.
    const vendorIds = new Set<string>();
    const partyIds = new Set<string>([t.createdById]);
    if (t.orderId) {
      const o = await this.orders
        .findOne({ where: { id: t.orderId } })
        .catch(() => null);
      if (o) {
        partyIds.add(o.userId);
        if (o.vendorId) vendorIds.add(o.vendorId);
      }
    }
    if (t.bookingId) {
      const b = await this.bookings
        .findOne({ where: { id: t.bookingId } })
        .catch(() => null);
      if (b) {
        partyIds.add(b.userId);
        if (b.vendorId) vendorIds.add(b.vendorId);
        if (b.resourceId) {
          const r = await this.resources
            .findOne({ where: { id: b.resourceId } })
            .catch(() => null);
          if (r?.vendorId) vendorIds.add(r.vendorId);
        }
      }
    }
    if (t.disputeKind === 'refund' && t.disputeRefId) {
      const r = await this.refunds
        .findOne({ where: { id: t.disputeRefId } })
        .catch(() => null);
      if (r) {
        partyIds.add(r.userId);
        if (r.vendorId) vendorIds.add(r.vendorId);
      }
    }
    if (partyIds.has(emp.id)) {
      throw new ForbiddenException(
        'ماينفعش تسند التذكرة لطرف فيها — الإسناد لفريق دعم محايد بس',
      );
    }
    for (const vendorId of vendorIds) {
      const v = await this.vendors
        .findOne({ where: { id: vendorId } })
        .catch(() => null);
      if (v?.ownerId === emp.id) {
        throw new ForbiddenException(
          'ماينفعش تسند التذكرة لصاحب النشاط الطرف فيها',
        );
      }
      const teamRow = await this.team
        ?.findOne({ where: { vendorId, userId: emp.id } })
        .catch(() => null);
      if (teamRowEffectiveActive(teamRow)) {
        throw new ForbiddenException(
          'ماينفعش تسند التذكرة لموظف في النشاط الطرف فيها',
        );
      }
    }
  }

  /** Security review 2026-12-21 (badge conflict of interest): a
   *  delegated badges.manage holder must never decide his OWN
   *  activity's badge — review its documents, verify its phone,
   *  grant/revoke its badge, or record violations on it. "Own" =
   *  activity owner OR active team member of that activity. The
   *  platform admin (DB role, via assertNotSelfDealing) is exempt,
   *  matching every other self-dealing rule in the app. */
  private async assertBadgeNotSelf(vendorId: string, user: AuthedUser) {
    // Dynamic-API audit P2-5 (2026-12-21): revoke/verify-phone on a
    // nonexistent vendor answered 201 and verificationFor minted a
    // verification row for the phantom activity. Every badge
    // decision now 404s on a missing/non-UUID vendor first.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const teamRow =
      v.ownerId === user.id
        ? null
        : await this.team?.findOne({ where: { vendorId, userId: user.id } });
    if (v.ownerId === user.id || teamRowEffectiveActive(teamRow)) {
      await assertNotSelfDealing(this.ds, user, user.id);
    }
  }
  private async vendorOrAdmin(
    vendorId: string,
    user: AuthedUser,
    teamPerm?: string,
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (v.ownerId === user.id || user.role === 'admin') return v;
    // Team-extra P1-4: vendor_team.manage ALONE opens nothing here
    // any more — it is only the key an ACTIVE emergency delegation
    // (owner-granted, named resources, <=72h) turns. A plain holder
    // used to pass this gate into document submission / paid ads /
    // team reads far beyond the label the owner saw. The delegate
    // passes for his scoped team work; a caller that needs a team
    // member for a SPECIFIC action names that exact code
    // (submitDocument: vendors.update_own at THIS activity,
    // createAd: ads.create at THIS activity) — a code held at
    // another activity never counts.
    // A delegate passes only the team-work callers (no teamPerm);
    // for a named action he needs that exact code like anyone else
    // — scheduling delegation alone never submits documents/ads.
    if (!teamPerm && (await this.activeEmergencyDelegate(vendorId, user)))
      return v;
    if (teamPerm) {
      const team = await this.ds.getRepository(VendorTeamMember).findOne({
        where: { vendorId: v.id, userId: user.id },
      });
      if (
        team &&
        teamMembershipActive(team) &&
        !teamRowDenies(team, teamPerm) &&
        !teamRowDenies(team, null) &&
        (await teamOptionEnabled(
          this.ds,
          v.id,
          user.id,
          teamPerm,
          teamRowGrants(team, teamPerm),
        ))
      )
        return v;
    }
    // Phase1A.2: scoped vendors.manage holder — his vendor only
    // (was: any vendor's team/documents by direct ID).
    try {
      await assertOwnerOrGrantedForVendor(this.ds, user, v.id, [
        'vendors.manage',
      ]);
      return v;
    } catch {
      /* fall through to the 403 below */
    }
    throw new ForbiddenException('النشاط ده مش بتاعك');
  }
  /** Coverage P1-7: badge paths 404 on a nonexistent vendor
   *  instead of minting orphan verification/violation rows. */
  private async assertBadgeVendorExists(vendorId: string): Promise<Vendor> {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    return v;
  }
  private async verificationFor(vendorId: string) {
    await this.assertBadgeVendorExists(vendorId);
    let v = await this.verifs.findOne({ where: { vendorId } });
    if (!v) v = await this.verifs.save(this.verifs.create({ vendorId }));
    return v;
  }
  /** Required verification documents (canonical types; Arabic
   *  aliases from older rows/forms normalise onto them). */
  private static readonly REQUIRED_DOC_TYPES = [
    'national_id',
    'trade_license',
    'tax_card',
  ];
  private canonicalDocType(raw: string): string | null {
    const t = (raw ?? '').trim();
    const aliases: Record<string, string> = {
      national_id: 'national_id',
      'بطاقة الرقم القومي': 'national_id',
      'بطاقة': 'national_id',
      trade_license: 'trade_license',
      'السجل التجاري': 'trade_license',
      'سجل تجاري': 'trade_license',
      tax_card: 'tax_card',
      'البطاقة الضريبية': 'tax_card',
      shop_photo: 'shop_photo',
      'صورة النشاط': 'shop_photo',
      other: 'other',
      'مستند آخر': 'other',
    };
    return aliases[t] ?? null;
  }
  /** documentsComplete = every required type has an APPROVED
   *  document WITH a file; superseded rejected rows do not block
   *  forever, and one arbitrary document never completes it. */
  private computeDocumentsComplete(
    docs: Array<{ docType: string; status: string; fileUrl?: string | null }>,
  ): boolean {
    return OpsService.REQUIRED_DOC_TYPES.every((req) =>
      docs.some(
        (d) =>
          this.canonicalDocType(d.docType) === req &&
          d.status === 'approved' &&
          !!d.fileUrl,
      ),
    );
  }
  /** Recompute completeness; a live badge whose documents stop
   *  being complete is revoked in the same write. */
  private async refreshDocumentsComplete(vendorId: string): Promise<boolean> {
    const all = await this.docs.find({ where: { vendorId } });
    if (!all.length) {
      const cur = await this.verifs.findOne({ where: { vendorId } });
      return cur?.documentsComplete ?? false;
    }
    const complete = this.computeDocumentsComplete(all);
    const v = await this.verifs.findOne({ where: { vendorId } });
    if (!v) return complete;
    const patch: Record<string, unknown> = { documentsComplete: complete };
    if (
      !complete &&
      ['verified', 'trusted', 'premium_partner'].includes(v.status)
    ) {
      patch.status = 'unverified';
      patch.revokedAt = new Date();
      patch.revokeReason = 'مستندات التوثيق لم تعد كاملة';
    }
    await this.verifs.update(
      { vendorId },
      patch as QueryDeepPartialEntity<VendorVerification>,
    );
    return complete;
  }
  private async refreshCompletedOrders(v: VendorVerification) {
    // R55: vendorId is a uuid column; a non-UUID one must flow through the
    // same criteria check below (and 400) as an unknown UUID — never reach
    // Postgres as a uuid cast and 500.
    const vendorIsUuid = UUID_RE.test(v.vendorId);
    const n = vendorIsUuid
      ? await this.orders.count({
          where: { vendorId: v.vendorId, status: 'delivered' },
        })
      : 0;
    v.completedOrders = n;
    const vendor = vendorIsUuid
      ? await this.vendors.findOne({ where: { id: v.vendorId } })
      : null;
    // Fix round 8 (ratings honesty) — a vendor with zero reviews has NO
    // average (null), never a 4.x copied from the seed. The premium-partner
    // check (avgRating >= 4.5) treats null as 0 via Number(null), so a
    // review-less vendor still cannot qualify.
    if (vendor)
      v.avgRating = vendor.ratingCount > 0 ? Number(vendor.ratingAvg) : null;
    // Open complaints ABOUT THIS VENDOR only (tickets linked to its orders).
    const vendorOrderIds = vendorIsUuid
      ? (
          await this.orders.find({
            where: { vendorId: v.vendorId },
            select: { id: true },
          })
        ).map((o) => o.id)
      : [];
    v.openComplaints = vendorOrderIds.length
      ? await this.tickets.count({
          where: {
            orderId: In(vendorOrderIds),
            status: In([
              'new',
              'under_review',
              'in_progress',
              'waiting_customer',
            ]),
          },
        })
      : 0;
    return v;
  }

  // ---------------- TRUSTED BADGES (§12) ----------------
  async getBadge(vendorId: string, user: AuthedUser) {
    // Security review 2026-12-21 (high): badges.view is a base
    // permission for every customer/vendor/courier, so this read must
    // NOT hand verification documents (national_id / trade_license /
    // tax_card fileUrls, signed by the uploads interceptor) or the
    // violation log to any signed-in stranger who knows a vendorId
    // from the public listings. A stranger sees the public badge
    // STATUS only; documents/violations/full criteria go to the
    // activity owner, the platform admin, or a badges.manage holder.
    // The read also never CREATES a verification row (an arbitrary id
    // used to mint one): unknown/non-UUID vendor = 404, a vendor with
    // no row yet reads as a synthetic 'unverified'.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    const v =
      (await this.verifs.findOne({ where: { vendorId } })) ??
      ({
        vendorId,
        status: 'unverified',
        documentsComplete: false,
        phoneVerified: false,
        completedOrders: 0,
        avgRating: null,
        openComplaints: 0,
        violationsCount: 0,
      } as VendorVerification);
    const privileged =
      vendor.ownerId === user.id ||
      user.role === 'admin' ||
      (await this.hasPerm(user, 'badges.manage'));
    if (!privileged) {
      return {
        verification: { vendorId, status: v.status },
        documents: [],
        violations: [],
      };
    }
    const docs = await this.docs.find({
      where: { vendorId },
      order: { createdAt: 'DESC' },
    });
    const viols = await this.violations.find({
      where: { vendorId },
      order: { createdAt: 'DESC' },
    });
    return { verification: v, documents: docs, violations: viols };
  }
  async submitDocument(vendorId: string, user: AuthedUser, dto: CreateDocDto) {
    const docVendor = await this.vendorOrAdmin(
      vendorId,
      user,
      'vendors.update_own',
    );
    // تجميد النشاط: رفع مستندات توثيق كتابة جانب تاجر؛ المالك وموظف
    // المنصة المخوّل مستثنيان.
    const _docTeam = await this.team.findOne({
      where: { vendorId, userId: user.id },
    });
    if (docVendor.ownerId === user.id || teamRowEffectiveActive(_docTeam)) {
      assertActivityNotFrozen(docVendor, user.role === 'admin');
    }
    // Blocker-documents: a present fileUrl must be a private
    // 'document' upload this app issued to the submitter or to the
    // vendor owner. Anything else (external URL, public bucket,
    // another person's document) is a 400 and nothing is stored.
    // Omitting fileUrl keeps the previous behaviour (docType-only
    // record); existing rows are untouched.
    let fileUrl: string | undefined;
    if (dto.fileUrl != null && String(dto.fileUrl).trim() !== '') {
      const parsed = parseVerificationDocumentRef(dto.fileUrl, [
        user.id,
        docVendor.ownerId,
      ]);
      if (!parsed) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'document-bad-file-url',
          message:
            'رابط المستند غير صالح — المستند لازم يترفع من التطبيق نفسه، ومش بنقبل روابط خارجية',
        });
      }
      fileUrl = parsed;
    }
    // Coverage P1-7: known doc types only, required types must
    // carry a real file, bounded count, no duplicate pending of
    // the same type.
    const canonical = this.canonicalDocType(dto.docType);
    if (!canonical) {
      throw new BadRequestException(
        'نوع المستند غير معروف — اختر بطاقة الرقم القومي أو السجل التجاري أو البطاقة الضريبية أو صورة النشاط',
      );
    }
    if (
      OpsService.REQUIRED_DOC_TYPES.includes(canonical) &&
      !fileUrl
    ) {
      throw new BadRequestException(
        'المستند لازم يترفع كملف من التطبيق — نوع المستند لوحده مش كفاية للتوثيق',
      );
    }
    const existingDocs = await this.docs.find({ where: { vendorId } });
    if (existingDocs.length >= 30) {
      throw new BadRequestException(
        'وصلت لحد مستندات التوثيق — كلّم إدارة المنصة لمراجعة القديم',
      );
    }
    if (
      existingDocs.some(
        (x) =>
          x.status === 'pending' &&
          this.canonicalDocType(x.docType) === canonical,
      )
    ) {
      throw new ConflictException(
        'فيه مستند من نفس النوع بانتظار المراجعة أصلًا',
      );
    }
    const d = await this.docs.save(
      this.docs.create({
        vendorId,
        docType: canonical,
        fileUrl,
        status: 'pending',
      }),
    );
    const v = await this.verificationFor(vendorId);
    if (v.status === 'unverified') {
      v.status = 'docs_pending';
      await this.verifs.save(v);
    }
    // A new required document after a badge grant reopens
    // completeness (and revokes the badge until re-approved).
    if (OpsService.REQUIRED_DOC_TYPES.includes(canonical)) {
      await this.refreshDocumentsComplete(vendorId);
    }
    // Sections audit: submitting a verification document told the
    // owner NOTHING — the review queue only moved if he happened to
    // open it. Notify admins (skip the submitter himself).
    if (user.role !== 'admin') {
      await this.notifyAdmins(
        'vendor',
        'مستند توثيق جديد بانتظار المراجعة',
        `نشاط «${docVendor.nameAr}» رفع مستند توثيق (${canonical}) — راجعه ووافق عليه أو ارفضه`,
        {
          vendorId,
          merchantName: docVendor.nameAr,
          senderName: docVendor.nameAr,
          actionKind: 'badge_review',
        },
      );
    }
    return d;
  }
  async reviewDocument(
    vendorId: string,
    docId: string,
    user: AuthedUser,
    status: 'approved' | 'rejected',
    note?: string,
  ) {
    // Gap ops G (2026-12-17): the route body is an inline type (no
    // DTO pipe), so an arbitrary status string was stored verbatim.
    if (!['approved', 'rejected'].includes(status)) {
      throw new BadRequestException(
        'قرار مراجعة المستند لازم يكون موافقة أو رفض',
      );
    }
    if (note !== undefined && note !== null && typeof note !== 'string') {
      throw new BadRequestException('ملاحظة المراجعة لازم تكون نصًا');
    }
    // R55: a non-UUID docId (or vendorId) must 404, never reach Postgres
    // as a uuid cast and 500 (both columns are uuid).
    if (!UUID_RE.test(docId)) throw new NotFoundException('المستند غير موجود');
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('المستند غير موجود');
    await this.assertBadgeNotSelf(vendorId, user);
    const d = await this.docs.findOne({ where: { id: docId, vendorId } });
    if (!d) throw new NotFoundException('المستند غير موجود');
    // Gap ops G: re-decision guard. A decided document never flips:
    // repeating the SAME decision is an idempotent no-op (no bell,
    // no audit), the opposite decision 409s — the vendor re-uploads
    // a fresh document instead. The claim is CAS on 'pending', so
    // concurrent approve+reject has exactly one winner.
    if (d.status !== 'pending') {
      if (d.status === status) return d;
      throw new ConflictException(
        'المستند ده اتراجع خلاص — القرار ما بيتغيّرش، والتاجر يرفع مستند جديد لو محتاج',
      );
    }
    const reviewedAt = new Date();
    const claim = await this.docs.update(
      { id: docId, vendorId, status: 'pending' },
      {
        status,
        reviewedBy: user.id,
        reviewedAt,
        reviewNote: note ?? undefined,
      },
    );
    if (!claim.affected) {
      const now = await this.docs.findOne({ where: { id: docId, vendorId } });
      if (now && now.status === status) return now;
      throw new ConflictException(
        'المستند ده اتراجع خلاص — القرار ما بيتغيّرش، والتاجر يرفع مستند جديد لو محتاج',
      );
    }
    d.status = status;
    d.reviewedBy = user.id;
    d.reviewedAt = reviewedAt;
    d.reviewNote = note ?? undefined;
    const v = await this.verificationFor(vendorId);
    v.documentsComplete = await this.refreshDocumentsComplete(vendorId);
    await this.log(
      user.id,
      `verification_document.${status}`,
      'verification_document',
      docId,
      { vendorId },
    );
    // Sections audit: the vendor never learned his document was
    // approved/rejected. 'vendor' type = standing notice (reaches a
    // frozen vendor too, like activation notices).
    const _docVendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (_docVendor && _docVendor.ownerId !== user.id) {
      await this.notify(
        _docVendor.ownerId,
        'vendor',
        status === 'approved'
          ? 'تم قبول مستند التوثيق'
          : 'تم رفض مستند التوثيق',
        status === 'approved'
          ? `مستند التوثيق (${d.docType}) لنشاط «${_docVendor.nameAr}» اتقبل${v.documentsComplete ? ' — مستنداتك بقت كاملة' : ''}`
          : `مستند التوثيق (${d.docType}) لنشاط «${_docVendor.nameAr}» اترفض${note ? ` — ${note}` : ''} — ارفع مستند صحيح`,
        {
          vendorId,
          merchantName: _docVendor.nameAr,
          senderName: 'مالك المنصة',
        },
      );
    }
    return d;
  }
  async verifyPhone(vendorId: string, user: AuthedUser) {
    await this.assertBadgeNotSelf(vendorId, user);
    const v = await this.verificationFor(vendorId);
    // Gap ops G: already verified = idempotent no-op (no repeat
    // bell/audit); the claim is CAS so concurrent verifies notify
    // exactly once and never stomp a concurrent grant/revoke.
    if (v.phoneVerified) return v;
    const claim = await this.verifs.update(
      { vendorId, phoneVerified: false },
      { phoneVerified: true },
    );
    if (!claim.affected) return this.verificationFor(vendorId);
    v.phoneVerified = true;
    await this.log(user.id, 'vendor.phone_verified', 'vendor', vendorId);
    const _pv = await this.vendors.findOne({ where: { id: vendorId } });
    if (_pv && _pv.ownerId !== user.id) {
      await this.notify(
        _pv.ownerId,
        'vendor',
        'تم توثيق رقم هاتف نشاطك',
        `رقم هاتف نشاط «${_pv.nameAr}» اتوثّق — خطوة من شروط شارة الثقة خلصت`,
        { vendorId, merchantName: _pv.nameAr, senderName: 'مالك المنصة' },
      );
    }
    return v;
  }
  /** Grant a badge. HARD RULE: a badge is NEVER granted for paying a
   *  subscription or an ad — any payment flag in the request is rejected
   *  outright, and the grant requires the verification criteria. */
  async grantBadge(vendorId: string, user: AuthedUser, dto: GrantBadgeDto) {
    await this.assertBadgeNotSelf(vendorId, user);
    if (dto.subscriptionPaid || dto.adPaid || dto.paidForBadge) {
      throw new BadRequestException({
        error: 'BADGE_NOT_FOR_PAYMENT',
        message:
          'شارة الثقة عمرها ما بتتاخد مقابل دفع اشتراك أو إعلان — بمعايير التوثيق بس',
      });
    }
    const v = await this.refreshCompletedOrders(
      await this.verificationFor(vendorId),
    );
    v.documentsComplete = await this.refreshDocumentsComplete(vendorId);
    const missing: string[] = [];
    if (!v.documentsComplete) missing.push('documentsComplete');
    if (!v.phoneVerified) missing.push('phoneVerified');
    if (dto.status !== 'verified') {
      if (v.violationsCount > 0) missing.push('noViolations');
      if (v.openComplaints > 0) missing.push('noOpenComplaints');
      if (v.completedOrders < 10) missing.push('completedOrders>=10');
    }
    if (dto.status === 'premium_partner') {
      if (Number(v.avgRating) < 4.5) missing.push('avgRating>=4.5');
      if (v.completedOrders < 50) missing.push('completedOrders>=50');
    }
    if (missing.length) {
      throw new BadRequestException(
        `شروط الشارة لسه مش مكتملة: ${missing.join('، ')}`,
      );
    }
    // Gap ops G: re-granting the SAME badge is an idempotent no-op;
    // a level change claims CAS on the status read above, so a
    // concurrent revoke/grant has one winner and the loser 409s
    // instead of resurrecting its decision with a full-row save.
    if (v.status === dto.status) return v;
    const prevStatus = v.status;
    const grantedAt = new Date();
    const claim = await this.verifs.update({ vendorId, status: prevStatus }, {
      status: dto.status,
      grantedBy: user.id,
      grantedAt,
      revokedAt: null,
      revokeReason: null,
      documentsComplete: v.documentsComplete,
      phoneVerified: v.phoneVerified,
      completedOrders: v.completedOrders,
      avgRating: v.avgRating ?? null,
      openComplaints: v.openComplaints,
    } as unknown as QueryDeepPartialEntity<VendorVerification>);
    if (!claim.affected) {
      const now = await this.verificationFor(vendorId);
      if (now.status === dto.status) return now;
      throw new ConflictException(
        'حالة الشارة اتغيرت في نفس اللحظة — حدّث الصفحة وراجع الحالة الحالية قبل ما تقرر',
      );
    }
    v.status = dto.status;
    v.grantedBy = user.id;
    v.grantedAt = grantedAt;
    v.revokedAt = undefined;
    v.revokeReason = undefined;
    await this.log(user.id, 'badge.granted', 'vendor', vendorId, {
      badge: dto.status,
    });
    const _gv = await this.vendors.findOne({ where: { id: vendorId } });
    if (_gv && _gv.ownerId !== user.id) {
      await this.notify(
        _gv.ownerId,
        'vendor',
        'مبروك — نشاطك خد شارة الثقة',
        `نشاط «${_gv.nameAr}» حصل على شارة الثقة — هتظهر للعملاء على صفحته`,
        { vendorId, merchantName: _gv.nameAr, senderName: 'مالك المنصة' },
      );
    }
    return v;
  }
  async revokeBadge(vendorId: string, user: AuthedUser, reason?: string) {
    await this.assertBadgeNotSelf(vendorId, user);
    const v = await this.verificationFor(vendorId);
    // Gap ops G: no badge to revoke (unverified/docs_pending) =
    // idempotent no-op, never a repeat «اتشالت» bell. A real revoke
    // claims CAS on the badge status read, racing grant safely.
    if (!['verified', 'trusted', 'premium_partner'].includes(v.status))
      return v;
    const revokedAt = new Date();
    const claim = await this.verifs.update({ vendorId, status: v.status }, {
      status: 'unverified',
      revokedAt,
      revokeReason: reason ?? null,
    } as QueryDeepPartialEntity<VendorVerification>);
    if (!claim.affected) {
      const now = await this.verificationFor(vendorId);
      if (!['verified', 'trusted', 'premium_partner'].includes(now.status))
        return now;
      throw new ConflictException(
        'حالة الشارة اتغيرت في نفس اللحظة — حدّث الصفحة وراجع الحالة الحالية قبل ما تقرر',
      );
    }
    v.status = 'unverified';
    v.revokedAt = revokedAt;
    v.revokeReason = reason ?? undefined;
    await this.log(user.id, 'badge.revoked', 'vendor', vendorId, {
      reason: reason ?? null,
    });
    const _rv = await this.vendors.findOne({ where: { id: vendorId } });
    if (_rv && _rv.ownerId !== user.id) {
      await this.notify(
        _rv.ownerId,
        'vendor',
        'اتشالت شارة الثقة من نشاطك',
        `شارة الثقة اتشالت من نشاط «${_rv.nameAr}»${reason ? ` — ${reason}` : ''}`,
        { vendorId, merchantName: _rv.nameAr, senderName: 'مالك المنصة' },
      );
    }
    return v;
  }
  async addViolation(vendorId: string, user: AuthedUser, dto: ViolationDto) {
    await this.assertBadgeVendorExists(vendorId);
    await this.assertBadgeNotSelf(vendorId, user);
    const viol = await this.violations.save(
      this.violations.create({
        vendorId,
        reason: dto.reason,
        severity: dto.severity ?? 'minor',
        reportedBy: user.id,
        ticketId: dto.ticketId,
      }),
    );
    const v = await this.verificationFor(vendorId);
    // Gap ops G: atomic increment (concurrent violations lost counts
    // in the read-modify-save) + CAS auto-revoke on a live badge
    // only (never stomps a concurrent grant decision either way).
    await this.verifs.increment({ vendorId }, 'violationsCount', 1);
    v.violationsCount += 1;
    let autoRevoked = false;
    if (
      (dto.severity === 'major' || dto.severity === 'critical') &&
      ['verified', 'trusted', 'premium_partner'].includes(v.status)
    ) {
      const revokedAt = new Date();
      const claim = await this.verifs.update(
        { vendorId, status: v.status },
        {
          status: 'unverified',
          revokedAt,
          revokeReason: `Auto-revoked: ${dto.severity} violation`,
        },
      );
      if (claim.affected) {
        autoRevoked = true;
        v.status = 'unverified';
        v.revokedAt = revokedAt;
        v.revokeReason = `Auto-revoked: ${dto.severity} violation`;
      }
    }
    await this.log(user.id, 'vendor.violation', 'vendor', vendorId, {
      severity: dto.severity ?? 'minor',
      reason: dto.reason,
    });
    // Sections audit: a recorded violation (which can auto-revoke
    // the badge) was silent — the vendor only found out by opening
    // his badge page, if ever.
    const _vv = await this.vendors.findOne({ where: { id: vendorId } });
    if (_vv && _vv.ownerId !== user.id) {
      await this.notify(
        _vv.ownerId,
        'vendor',
        'اتسجلت مخالفة على نشاطك',
        `اتسجلت مخالفة على نشاط «${_vv.nameAr}»: ${dto.reason}${autoRevoked ? ' — وشارة الثقة اتشالت بسببها' : ''}`,
        { vendorId, merchantName: _vv.nameAr, senderName: 'مالك المنصة' },
      );
    }
    return viol;
  }

  // ---------------- SUPPORT TICKETS (§17) ----------------
  /** Resolve an order reference: a UUID id, or an order NUMBER
   *  (DN-... — the platform's own format — or the legacy ORD-...).
   *  Anything else is a clear 400 — a BK- code or a random
   *  string used to reach Postgres as a uuid parameter and blow up with
   *  a 500 (the live "submits and nothing happens"). Codes are matched
   *  case-insensitively and normalised to upper case before lookup, so
   *  a lower-case dn-... typed by the user still resolves. */
  private async resolveOrderRef(ref: string): Promise<string> {
    const v = ref.trim();
    if (UUID_RE.test(v)) return v;
    const code = v.toUpperCase();
    if (/^(DN|ORD)-/.test(code)) {
      const o = await this.orders.findOne({ where: { orderNumber: code } });
      if (!o)
        throw new NotFoundException(
          `الطلب ${code} غير موجود — اتأكد من رقم الطلب`,
        );
      return o.id;
    }
    throw new BadRequestException(
      'معرّف الطلب لازم يكون معرّفًا صحيحًا أو رقم طلب يبدأ بـDN-',
    );
  }
  private async resolveBookingRef(ref: string): Promise<string> {
    const v = ref.trim();
    if (UUID_RE.test(v)) return v;
    // Fix round 2 (D4): a BK- code typed in lower case must resolve too.
    const code = v.toUpperCase();
    if (/^BK-/.test(code)) {
      const b = await this.bookings.findOne({ where: { bookingNumber: code } });
      if (!b)
        throw new NotFoundException(
          `الحجز ${code} غير موجود — اتأكد من رقم الحجز`,
        );
      return b.id;
    }
    throw new BadRequestException(
      'معرّف الحجز لازم يكون معرّفًا صحيحًا أو رقم حجز يبدأ بـBK-',
    );
  }
  /** Gap ops G: same key shape rule as orders (commerce
   *  normalizeIdempotencyKey) — blank/absent = no key, malformed =
   *  explicit Arabic 400 instead of storing an untrustworthy key. */
  private normalizeTicketIdempotencyKey(raw: unknown): string | null {
    if (raw === undefined || raw === null) return null;
    const key = scalarText(raw).trim();
    if (key === '' && typeof raw === 'string') return null;
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) {
      throw new BadRequestException(
        'مفتاح عدم التكرار (idempotencyKey) غير صالح — أعد المحاولة من التطبيق',
      );
    }
    return key;
  }
  private async ownsVendor(userId: string, vendorId: string): Promise<boolean> {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    return !!v && v.ownerId === userId;
  }
  async createTicket(user: AuthedUser, dto: CreateTicketDto) {
    // Fix round 6, I4 — normalise everything the Help Center forms
    // actually send (see CreateTicketDto): type synonyms, title/message
    // aliases, BK-/DN- codes (ORD- legacy). The old endpoint 400'd on synonyms and
    // 500'd on a BK- code passed as bookingId — the vendor submitted,
    // nothing was created, and no usable error surfaced. Every bad
    // reference here is a clear 4xx. Sender identity is always the JWT
    // (createdById = user.id) — never a body field.
    const rawType =
      String(dto.type ?? '')
        .trim()
        .toLowerCase() || 'other';
    const type = TICKET_TYPE_ALIASES[rawType];
    if (!type) {
      throw new BadRequestException(
        'نوع التذكرة لازم يكون واحدًا من الأنواع المعروفة (مشكلة طلب أو حجز أو دفع أو توصيل أو حساب أو غيرها)',
      );
    }
    // R47 (a) — the display category is a separate fact from the problem
    // kind: an explicit `category` wins; otherwise a type synonym that
    // IS a category word ('complaint'/'suggestion'/'inquiry', the old
    // Help Center aliases) is read as the category, so older callers
    // that sent only type:'suggestion' still file under «اقتراح».
    const category =
      (dto.category as SupportTicket['category'] | undefined) ??
      (['complaint', 'suggestion', 'inquiry'].includes(rawType)
        ? (rawType as SupportTicket['category'])
        : undefined);
    const subject = (dto.subject ?? dto.title ?? '').trim();
    if (!subject)
      throw new BadRequestException('الموضوع مطلوب (أرسل الموضوع أو العنوان)');
    const description =
      dto.description ?? dto.message ?? dto.details ?? undefined;
    let orderId: string | undefined;
    let bookingId: string | undefined;
    if (dto.orderId || dto.orderNumber)
      orderId = await this.resolveOrderRef(
        String(dto.orderId ?? dto.orderNumber),
      );
    if (dto.bookingId || dto.bookingCode)
      bookingId = await this.resolveBookingRef(
        String(dto.bookingId ?? dto.bookingCode),
      );
    // Coverage P2-10: one ticket, one linked record — an order
    // AND an unrelated booking together muddle dispute handling.
    if (orderId && bookingId) {
      throw new BadRequestException(
        'التذكرة ترتبط بطلب أو حجز واحد بس — افتح تذكرة منفصلة لكل واحد',
      );
    }
    if (orderId) {
      const o = await this.orders.findOne({ where: { id: orderId } });
      if (!o) throw new NotFoundException('الطلب غير موجود');
      // Fix round 6, I4 — a VENDOR may open a ticket about an order at
      // HIS business (the old check only allowed the customer who placed
      // it, so a vendor ticket about a customer's order 403'd silently).
      if (
        o.userId !== user.id &&
        user.role !== 'admin' &&
        !(o.vendorId && (await this.ownsVendor(user.id, o.vendorId)))
      ) {
        throw new ForbiddenException('الطلب ده مش بتاعك');
      }
    }
    if (bookingId) {
      const b = await this.bookings.findOne({ where: { id: bookingId } });
      if (!b) throw new NotFoundException('الحجز غير موجود');
      let mine = b.userId === user.id || user.role === 'admin';
      if (!mine) {
        // Fix round 8 — service bookings have no resource; the vendor is
        // on the booking row itself.
        const r = b.resourceId
          ? await this.resources.findOne({ where: { id: b.resourceId } })
          : null;
        mine =
          (!!r && (await this.ownsVendor(user.id, r.vendorId))) ||
          (!!b.vendorId && (await this.ownsVendor(user.id, b.vendorId)));
      }
      if (!mine) throw new ForbiddenException('الحجز ده مش بتاعك');
    }
    // Gap ops G (2026-12-17): create idempotency (orders contract).
    // Same creator + same key replays the original complaint — no
    // duplicate ticket, no duplicate owner bell. Same key with
    // different content is a 409, never a silent replay of the
    // wrong complaint. The unique (createdById, idempotencyKey)
    // index is the concurrent-submit backstop.
    const idempotencyKey = this.normalizeTicketIdempotencyKey(
      dto.idempotencyKey,
    );
    const priorTicket = async () =>
      idempotencyKey
        ? this.tickets.findOne({
            where: { createdById: user.id, idempotencyKey },
          })
        : null;
    const replayOrConflict = (prior: SupportTicket) => {
      // P2-8: type/priority/category are part of the complaint's
      // identity — same key with any of them different is a 409,
      // never a silent replay of the old ticket.
      if (
        prior.subject !== subject ||
        (prior.description ?? undefined) !== (description ?? undefined) ||
        (prior.orderId ?? undefined) !== (orderId ?? undefined) ||
        (prior.bookingId ?? undefined) !== (bookingId ?? undefined) ||
        prior.type !== type ||
        prior.priority !== (dto.priority ?? 'medium') ||
        (prior.category ?? undefined) !== (category ?? undefined)
      ) {
        throw new ConflictException(
          'نفس مفتاح عدم التكرار بمحتوى شكوى مختلف — أعد المحاولة من التطبيق',
        );
      }
      return prior;
    };
    const prior = await priorTicket();
    if (prior) return replayOrConflict(prior);
    // P2-4: per-user create budget + an urgent-priority budget —
    // 'urgent' was free for any creator to stamp on every ticket.
    await this.reserveTicketBudget(
      `ticket-create:${user.id}`,
      30,
      'تذاكر كتير في وقت قصير — حاول مرة أخرى بعد ساعة',
    );
    const priority = dto.priority ?? 'medium';
    if (priority === 'urgent') {
      this.limiter ??= sharedLimiter();
      if (
        !(await this.limiter.reserve(
          `ticket-urgent:${user.id}`,
          3,
          60 * 60 * 1000,
        ))
      ) {
        throw new HttpException(
          'وصلت لحد التذاكر العاجلة في الساعة دي — ابعتها بأولوية عالية أو حاول بعد ساعة',
          429,
        );
      }
    }
    let t: SupportTicket | undefined;
    // P2-8: a ticketNumber collision retries with a fresh number
    // instead of surfacing as a 500 (or masquerading as an
    // idempotency conflict); only the idempotency unique index
    // replays/conflicts.
    for (let attempt = 0; attempt < 5 && !t; attempt++) {
      try {
        t = await this.tickets.save(
          this.tickets.create({
            ticketNumber: ref('TK'),
            createdById: user.id,
            type,
            category,
            orderId,
            bookingId,
            subject,
            description,
            priority,
            status: 'new',
            idempotencyKey,
            // P1-1: public create NEVER mints a dispute ticket.
            disputeKind: null,
            disputeRefId: null,
          }),
        );
      } catch (e) {
        const code =
          (e as { code?: string; driverError?: { code?: string } }).driverError
            ?.code ?? (e as { code?: string }).code;
        if (e instanceof QueryFailedError && code === '23505') {
          const detail = String(
            (e as { detail?: string; driverError?: { detail?: string } })
              .driverError?.detail ??
              (e as { detail?: string }).detail ??
              '',
          );
          const constraint = String(
            (
              e as {
                constraint?: string;
                driverError?: { constraint?: string };
              }
            ).driverError?.constraint ??
              (e as { constraint?: string }).constraint ??
              '',
          );
          if (
            detail.includes('ticketNumber') ||
            constraint.includes('ticketNumber')
          ) {
            continue; // fresh number, next attempt
          }
          if (idempotencyKey) {
            const raced = await priorTicket();
            if (raced) return replayOrConflict(raced);
          }
        }
        throw e;
      }
    }
    if (!t) {
      throw new ConflictException('تعذّر إنشاء التذكرة دلوقتي — حاول مرة أخرى');
    }
    // Owner must act: a new ticket lands in his bell with an action.
    // Fix round 14, B6 (note 39) — the notification carries the SENDER's
    // name + the subject (in the body AND in data), so the owner sees
    // who wrote it and what it is about without opening an empty page.
    const sender = await this.users.findOne({ where: { id: user.id } });
    await this.notifyAdmins(
      'ticket',
      'تذكرة دعم جديدة',
      `تذكرة جديدة من «${sender?.fullName ?? 'مستخدم'}»: «${subject}» — راجعها ورد عليها`,
      {
        ticketId: t.id,
        actionKind: 'ticket_review',
        senderName: sender?.fullName ?? null,
        subject,
      },
    );
    return t;
  }
  async listTickets(
    user: AuthedUser,
    page?: { limit?: unknown; offset?: unknown; page?: unknown },
  ) {
    // P2-6: bounded list (default 100, max 500) for staff and
    // customers alike — never the whole tickets table in one reply.
    const { take, skip } = parsePagination(page, 100, 500);
    if (await this.hasPerm(user, 'tickets.manage')) {
      return this.enrichTickets(
        await this.tickets.find({
          order: { createdAt: 'DESC' },
          take,
          skip,
        }),
        true,
      );
    }
    return this.enrichTickets(
      await this.tickets.find({
        where: { createdById: user.id },
        order: { createdAt: 'DESC' },
        take,
        skip,
      }),
      false,
    );
  }
  /** F12 — ticket list/detail carry the REAL sender name (from the
   *  user account, never a generic «مستخدم») and the booking CODE
   *  (BK-..., never a UUID), alongside the ids. Bulk-loaded so the
   *  list does not N+1 per ticket. */
  private async enrichTickets(
    list: SupportTicket[],
    includeSenderEmail = false,
  ) {
    const senderIds = [...new Set(list.map((t) => t.createdById))];
    const bookingIds = [
      ...new Set(list.map((t) => t.bookingId).filter((x): x is string => !!x)),
    ];
    const orderIds = [
      ...new Set(list.map((t) => t.orderId).filter((x): x is string => !!x)),
    ];
    const senders = senderIds.length
      ? await this.users.find({ where: senderIds.map((id) => ({ id })) })
      : [];
    const bookings = bookingIds.length
      ? await this.bookings.find({ where: bookingIds.map((id) => ({ id })) })
      : [];
    const orders = orderIds.length
      ? await this.orders.find({ where: orderIds.map((id) => ({ id })) })
      : [];
    const sById = new Map(senders.map((u) => [u.id, u]));
    const bById = new Map(bookings.map((b) => [b.id, b]));
    const oById = new Map(orders.map((o) => [o.id, o]));
    // i18n8 stale-rest: ticket readers are the author or tickets
    // staff (full reader) — manual text kept + stale marker.
    const filled = await fillRowsWithStaleMask(
      this.ds,
      'support_tickets',
      list,
      true,
    );
    return filled.map((t) => ({
      ...t,
      senderName: sById.get(t.createdById)?.fullName ?? null,
      // P2-7: the creator's email is staff-only data — it used to
      // ride every enriched ticket, including to a non-staff
      // assignee and in the customer's own list payload.
      senderEmail: includeSenderEmail
        ? (sById.get(t.createdById)?.email ?? null)
        : null,
      bookingCode: t.bookingId
        ? (bById.get(t.bookingId)?.bookingNumber ?? null)
        : null,
      orderNumber: t.orderId
        ? (oById.get(t.orderId)?.orderNumber ?? null)
        : null,
    }));
  }
  private async ticketOr404(id: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id))
      throw new NotFoundException('تذكرة الدعم غير موجودة');
    const t = await this.tickets.findOne({ where: { id } });
    if (!t) throw new NotFoundException('تذكرة الدعم غير موجودة');
    return t;
  }
  /** Customer view: replies + public fields only — internal notes are NEVER
   *  included (they live in a separate table/endpoint). */
  async getTicket(id: string, user: AuthedUser) {
    const t = await this.ticketOr404(id);
    const staff = await this.hasPerm(user, 'tickets.manage');
    // P1-3: assignee status alone grants nothing — a legacy
    // assignment to a non-staff user must not keep reading the
    // ticket. Creator or tickets.manage staff only.
    if (t.createdById !== user.id && !staff) {
      throw new ForbiddenException('التذكرة دي مش بتاعتك');
    }
    // P2-6 + subs-wallet adv5 P2-2: latest 500 VISIBLE replies
    // for a customer (filter in the query, not after the cap —
    // 500 hidden staff replies used to crowd out every visible
    // one), presented oldest-first, with a truncation marker.
    const where = staff
      ? { ticketId: id }
      : { ticketId: id, visibleToCustomer: true };
    const recent = await this.replies.find({
      where,
      order: { createdAt: 'DESC' },
      take: 501,
    });
    const repliesTruncated = recent.length > 500;
    // i18n8 stale-rest: a stale manual reply twin is masked for
    // the counterpart (original + label); its author keeps text
    // + stale marker.
    const replies = await fillRowsWithStaleMask(
      this.ds,
      'ticket_replies',
      recent.slice(0, 500).reverse(),
      (r) => r.authorId === user.id,
    );
    const repliesTotal = await this.replies
      .count({ where })
      .catch(() => replies.length);
    const [enriched] = await this.enrichTickets([t], staff);
    return {
      ...enriched,
      replies,
      repliesTotal,
      repliesHasMore: repliesTotal > replies.length,
      repliesTruncated,
    };
  }
  async listInternalNotes(id: string, user: AuthedUser) {
    await this.ticketOr404(id);
    if (!(await this.hasPerm(user, 'tickets.manage'))) {
      throw new ForbiddenException('الملاحظات الداخلية لفريق المنصة بس');
    }
    const notes = await this.notes.find({
      where: { ticketId: id },
      order: { createdAt: 'DESC' },
      take: 501,
    });
    return notes.slice(0, 500).reverse();
  }
  async addInternalNote(id: string, user: AuthedUser, body: string) {
    if (typeof body !== 'string' || !body.trim())
      throw new BadRequestException('نص الملاحظة مطلوب');
    if (body.length > 5000)
      throw new BadRequestException(
        'نص الملاحظة طويل أوي — الحد الأقصى 5000 حرف',
      ); // R4-D463 scalar body cap
    await this.ticketOr404(id);
    if (!(await this.hasPerm(user, 'tickets.manage'))) {
      throw new ForbiddenException('الملاحظات الداخلية لفريق المنصة بس');
    }
    return this.notes.save(
      this.notes.create({ ticketId: id, authorId: user.id, body }),
    );
  }
  async addReply(id: string, user: AuthedUser, dto: TicketReplyDto) {
    const pre = await this.ticketOr404(id);
    const staff = await this.hasPerm(user, 'tickets.manage');
    // P1-3: creator or staff only — assignee status alone is not
    // a reply credential (legacy non-staff assignments included).
    if (pre.createdById !== user.id && !staff) {
      throw new ForbiddenException('التذكرة دي مش بتاعتك');
    }
    if (pre.status === 'closed')
      throw new BadRequestException('التذكرة مقفولة — افتحها الأول');
    // Subs-wallet adv5 P2-1: whitespace-only body is no reply.
    const body = String(dto?.body ?? '').trim();
    if (!body) throw new BadRequestException('نص الرد مطلوب');
    // P2-4: per-user reply budget.
    await this.reserveTicketBudget(
      `ticket-reply:${user.id}`,
      120,
      'ردود كتير في وقت قصير — حاول مرة أخرى بعد ساعة',
    );
    // P2-5: only staff may hide a reply from the customer; a
    // customer's own reply is always visible to himself.
    const visibleToCustomer = staff ? dto.visibleToCustomer !== false : true;
    // Subs-wallet adv5 P1-1: a creator reply must not auto-reopen
    // a DECIDED financial-dispute ticket (that reopened the door
    // to a second, contradictory verdict). The reply still lands;
    // the ticket stays resolved.
    const dispute = await this.financialDispute(pre).catch(() => null);
    const mayAutoReopen = !dispute || dispute.refundDisputed;
    // Gap ops G (2026-12-17): reply under the ticket row lock.
    // Before, the closed-check was check-then-insert (a reply could
    // land after a concurrent close) and the staff first-response
    // stamp was a full-row save from the stale read (stomping a
    // concurrent assign/status change, regressing status). Now the
    // row is locked, state re-checked inside, the reply inserted,
    // and firstResponse/status written targeted — a concurrent
    // setTicketStatus CAS waits on the lock, then sees the truth.
    const { t, r } = await this.ds.transaction(async (tx) => {
      const locked = await tx.findOne(SupportTicket, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException('تذكرة الدعم غير موجودة');
      if (locked.createdById !== user.id && !staff) {
        throw new ForbiddenException('التذكرة دي مش بتاعتك');
      }
      if (locked.status === 'closed')
        throw new BadRequestException('التذكرة مقفولة — افتحها الأول');
      const reply = await tx.save(
        tx.create(TicketReply, {
          ticketId: id,
          authorId: user.id,
          body,
          visibleToCustomer,
        }),
      );
      // P2-5: a staff reply the customer cannot see is an internal
      // note in effect — it must not stamp firstResponseAt or move
      // new -> under_review (KPI credit for an invisible answer).
      if (staff && visibleToCustomer && !locked.firstResponseAt) {
        const firstResponseAt = new Date();
        const status = locked.status === 'new' ? 'under_review' : locked.status;
        await tx.update(SupportTicket, { id }, { firstResponseAt, status });
        locked.firstResponseAt = firstResponseAt;
        locked.status = status;
      }
      // P2-5: the creator answering a RESOLVED ticket («لم تُحل»)
      // reopens it — otherwise the reply sat in a resolved ticket
      // outside every open KPI/escalation and was lost in practice.
      if (!staff && locked.status === 'resolved' && mayAutoReopen) {
        await tx.update(SupportTicket, { id }, {
          status: 'in_progress',
          resolvedAt: null,
          pendingEscalatedAt: null,
        } as never);
        locked.status = 'in_progress';
        (locked as { resolvedAt: Date | null }).resolvedAt = null;
        locked.pendingEscalatedAt = null;
      }
      return { t: locked, r: reply };
    });
    await this.log(user.id, 'ticket.replied', 'support_ticket', id, {
      replyId: r.id,
      staff,
    });
    // FINISH-LINE (notifications-audit): a reply told the other side
    // nothing — the customer never learned support answered, and the
    // assignee never learned the customer wrote back. Staff replies
    // the customer cannot see (visibleToCustomer=false) stay silent.
    const _rpAuthor = await this.users.findOne({ where: { id: user.id } });
    if (staff) {
      if (r.visibleToCustomer && user.id !== t.createdById) {
        await this.notify(
          t.createdById,
          'ticket',
          'رد جديد على تذكرتك',
          `ردّ فريق الدعم على تذكرتك ${t.ticketNumber} «${t.subject}»`,
          {
            ticketId: t.id,
            ticketNumber: t.ticketNumber,
            senderName: 'فريق الدعم',
          },
        );
      }
    } else if (t.assigneeId && t.assigneeId !== user.id) {
      await this.notify(
        t.assigneeId,
        'ticket',
        'رد جديد على تذكرة مسندة إليك',
        `ردّ «${_rpAuthor?.fullName ?? 'صاحب التذكرة'}» على التذكرة ${t.ticketNumber} «${t.subject}»`,
        {
          ticketId: t.id,
          ticketNumber: t.ticketNumber,
          senderName: _rpAuthor?.fullName ?? null,
        },
      );
    } else if (!t.assigneeId) {
      await this.notifyAdmins(
        'ticket',
        'رد جديد على تذكرة',
        `ردّ «${_rpAuthor?.fullName ?? 'صاحب التذكرة'}» على التذكرة ${t.ticketNumber} «${t.subject}»`,
        {
          ticketId: t.id,
          ticketNumber: t.ticketNumber,
          senderName: _rpAuthor?.fullName ?? null,
        },
      );
    }
    return r;
  }
  async assignTicket(id: string, user: AuthedUser, assigneeId: string) {
    const t = await this.ticketOr404(id);
    // Gap ops C (2026-12-17): a resolved/closed ticket must be
    // reopened first — assigning it silently parked finished work
    // on someone (and notified him about a dead ticket).
    if (t.status === 'closed' || t.status === 'resolved') {
      throw new ConflictException(
        'التذكرة دي محلولة أو مقفولة — افتحها الأول قبل ما تسندها لحد',
      );
    }
    // R55: a non-UUID assigneeId must 404, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(assigneeId))
      throw new NotFoundException('المستخدم المُسند إليه غير موجود');
    const emp = await this.users.findOne({ where: { id: assigneeId } });
    if (!emp) throw new NotFoundException('المستخدم المُسند إليه غير موجود');
    // P1-3: platform support staff only, never a party, never
    // self-assignment on tickets.assign alone.
    await this.assertEligibleAssignee(t, user, emp);
    // Gap ops C: re-assigning the SAME person is a no-op — no save,
    // no audit row, and above all no duplicate «أُسندت إليك» bell.
    if (t.assigneeId === assigneeId) return t;
    // Gap ops G (2026-12-17): CAS claim on (status, assignee) as
    // read — the old full-row save stomped a concurrent
    // close/reassign/first-response and notified anyway. One
    // winner assigns + bells; the loser re-reads: same assignee =
    // idempotent return, anything else = honest 409.
    const status = t.status === 'new' ? 'under_review' : t.status;
    const claim = await this.tickets.update(
      {
        id,
        status: t.status,
        assigneeId: t.assigneeId ?? IsNull(),
      },
      { assigneeId, status },
    );
    if (!claim.affected) {
      const now = await this.ticketOr404(id);
      if (
        now.assigneeId === assigneeId &&
        now.status !== 'closed' &&
        now.status !== 'resolved'
      )
        return now;
      throw new ConflictException(
        'حالة التذكرة أو المُسند إليه اتغير في نفس اللحظة — حدّث الصفحة وراجع قبل ما تسند',
      );
    }
    t.assigneeId = assigneeId;
    t.status = status;
    await this.log(user.id, 'ticket.assigned', 'support_ticket', id, {
      assigneeId,
    });
    // FINISH-LINE (notifications-audit): assigning a ticket was
    // audit-log-only — the assignee never learned he owns it now.
    // (Self-assignment by staff bells too: it is his work record.)
    {
      const _asAssigner = await this.users.findOne({ where: { id: user.id } });
      await this.notify(
        assigneeId,
        'ticket',
        'أُسندت إليك تذكرة دعم',
        `أُسندت إليك التذكرة ${t.ticketNumber} «${t.subject}» — راجعها ورد عليها`,
        {
          ticketId: t.id,
          ticketNumber: t.ticketNumber,
          senderName: _asAssigner?.fullName ?? null,
        },
      );
    }
    return t;
  }
  async setTicketStatus(id: string, user: AuthedUser, status: TicketStatus) {
    const t = await this.ticketOr404(id);
    const staff = await this.hasPerm(user, 'tickets.manage');
    // P1-3: status changes are staff work; assignee status alone
    // (legacy non-staff assignment) no longer closes tickets.
    if (!staff)
      throw new ForbiddenException('تغيير حالة التذكرة لفريق الدعم بس');
    // P1-2: a financial-dispute ticket cannot be resolved/closed
    // through the generic path while its dispute is undecided —
    // that froze refunds in 'disputed' with no exit. The verdict
    // endpoints (receipt/refund dispute resolve) close it.
    if (status === 'resolved' || status === 'closed') {
      const dispute = await this.financialDispute(t);
      if (
        dispute &&
        (OpsService.OPEN_TICKET_STATUSES.includes(t.status) ||
          dispute.refundDisputed)
      ) {
        throw new ConflictException(
          'دي تذكرة نزاع مالي — حسمها من مسار حسم النزاع بس، ماينفعش تتقفل أو تتحل من هنا',
        );
      }
    }
    if (status === 'closed' && t.status === 'closed')
      throw new BadRequestException('التذكرة مقفولة أصلًا');
    if (!TICKET_TRANSITIONS[t.status].includes(status)) {
      throw new BadRequestException(
        `ماينفعش تنقل التذكرة من «${t.status}» لـ«${status}»`,
      );
    }
    // Phase4 workflow2: conditional claim from the read status —
    // plain save let concurrent resolved-vs-closed both pass the
    // transition map, last writer won, and the creator got both
    // contradictory notifications.
    const from = t.status;
    const claim = await this.tickets.update(
      { id: t.id, status: from },
      {
        status,
        ...(status === 'resolved' ? { resolvedAt: new Date() } : {}),
        ...(status === 'closed' ? { closedAt: new Date() } : {}),
        // Coverage P2-10: leaving resolved/closed clears the
        // stamps (and the escalation stamp) in the same write.
        ...(!['resolved', 'closed'].includes(status)
          ? { resolvedAt: null, closedAt: null, pendingEscalatedAt: null }
          : {}),
      } as QueryDeepPartialEntity<SupportTicket>,
    );
    if (!claim.affected) {
      throw new BadRequestException('حالة التذكرة اتغيرت أصلًا — حدّث الصفحة');
    }
    t.status = status;
    if (status === 'resolved') t.resolvedAt = new Date();
    if (status === 'closed') t.closedAt = new Date();
    if (!['resolved', 'closed'].includes(status)) {
      (t as { resolvedAt: Date | null }).resolvedAt = null;
      (t as { closedAt: Date | null }).closedAt = null;
      t.pendingEscalatedAt = null;
    }
    await this.log(user.id, 'ticket.status_changed', 'support_ticket', id, {
      from,
      to: status,
    });
    // FINISH-LINE (notifications-audit): resolving/closing a ticket
    // told its creator nothing — he kept waiting for an answer that
    // had already been given (or a closure he never saw).
    if (
      (status === 'resolved' || status === 'closed') &&
      user.id !== t.createdById
    ) {
      await this.notify(
        t.createdById,
        'ticket',
        status === 'resolved' ? 'تم حل تذكرتك' : 'تم إغلاق تذكرتك',
        status === 'resolved'
          ? `تم حل تذكرتك ${t.ticketNumber} «${t.subject}» — ولو مشكلتك ماتحلّتش فعلًا تقدر تفتحها تاني`
          : `تم إغلاق تذكرتك ${t.ticketNumber} «${t.subject}» — تقدر تفتحها تاني خلال 7 أيام لو لزم`,
        {
          ticketId: t.id,
          ticketNumber: t.ticketNumber,
          senderName: 'فريق الدعم',
        },
      );
    }
    return t;
  }
  async reopenTicket(id: string, user: AuthedUser) {
    const t = await this.ticketOr404(id);
    const staff = await this.hasPerm(user, 'tickets.manage');
    if (t.createdById !== user.id && !staff)
      throw new ForbiddenException(
        'إعادة فتح التذكرة لصاحبها أو فريق الدعم بس',
      );
    if (!['resolved', 'closed'].includes(t.status)) {
      throw new BadRequestException(
        `التذكرة حالتها «${t.status}» — إعادة الفتح للتذاكر المحلولة أو المقفولة بس`,
      );
    }
    // Subs-wallet adv5 P1-1: a decided financial-dispute ticket
    // cannot be reopened generically — reopening let a second
    // verdict contradict the first (money moved twice). The one
    // exception is a refund still 'disputed' (recovery path for
    // a ticket closed generically before the guards existed).
    const dispute0 = await this.financialDispute(t).catch(() => null);
    if (dispute0 && !dispute0.refundDisputed) {
      throw new ConflictException(
        'دي تذكرة نزاع مالي اتحسمت — ماينفعش تتفتح تاني، افتح تذكرة جديدة لو فيه مشكلة جديدة',
      );
    }
    if (t.status === 'closed' && t.closedAt) {
      const days = (Date.now() - new Date(t.closedAt).getTime()) / 86400000;
      // P1-2: a still-disputed refund's ticket is exempt from the
      // 7-day limit — reopening is the recovery path for a dispute
      // ticket closed generically before this guard existed.
      const dispute = days > 7 ? await this.financialDispute(t) : null;
      if (days > 7 && !dispute?.refundDisputed)
        throw new BadRequestException(
          'التذكرة المقفولة تتفتح تاني خلال 7 أيام من قفلها بس — افتح تذكرة جديدة',
        );
    }
    // Coverage P2-10: budget is consumed only by a reopen that
    // actually passes the 7-day gate.
    await this.reserveTicketBudget(
      `ticket-reopen:${user.id}`,
      30,
      'إعادة فتح كتير في وقت قصير — حاول مرة أخرى بعد ساعة',
    );
    // Phase4 workflow2: conditional claim (resolved|closed ->
    // in_progress) with the stamps nulled in the same write —
    // plain save raced a concurrent close (resurrected ticket,
    // both sides notified) and needed a second QB write to null
    // resolvedAt/closedAt (F32-SUP: save(undefined) is skipped).
    const claim = await this.tickets.update(
      { id: t.id, status: t.status },
      // Gap ops G: clear the escalation stamp too — a reopened
      // ticket is a new pending episode and may escalate again.
      {
        status: 'in_progress',
        resolvedAt: null,
        closedAt: null,
        pendingEscalatedAt: null,
      } as unknown as QueryDeepPartialEntity<SupportTicket>,
    );
    if (!claim.affected) {
      throw new BadRequestException('حالة التذكرة اتغيرت أصلًا — حدّث الصفحة');
    }
    t.status = 'in_progress';
    (t as { resolvedAt: Date | null }).resolvedAt = null;
    (t as { closedAt: Date | null }).closedAt = null;
    t.pendingEscalatedAt = null;
    await this.log(user.id, 'ticket.reopened', 'support_ticket', id, {});
    // Sections audit: reopening told the other side nothing — the
    // assignee/admins never saw the ticket come back, and a staff
    // reopen never reached the creator.
    if (user.id === t.createdById) {
      if (t.assigneeId && t.assigneeId !== user.id) {
        await this.notify(
          t.assigneeId,
          'ticket',
          'اتفتحت تذكرة مسندة إليك تاني',
          `صاحب التذكرة ${t.ticketNumber} «${t.subject}» فتحها تاني — راجعها ورد عليه`,
          { ticketId: t.id, ticketNumber: t.ticketNumber },
        );
      } else {
        await this.notifyAdmins(
          'ticket',
          'اتفتحت تذكرة دعم تاني',
          `التذكرة ${t.ticketNumber} «${t.subject}» اتفتحت تاني من صاحبها — راجعها ورد عليه`,
          {
            ticketId: t.id,
            ticketNumber: t.ticketNumber,
            actionKind: 'ticket_review',
          },
        );
      }
    } else {
      await this.notify(
        t.createdById,
        'ticket',
        'اتفتحت تذكرتك تاني',
        `فريق الدعم فتح تذكرتك ${t.ticketNumber} «${t.subject}» تاني وبيتابعها`,
        {
          ticketId: t.id,
          ticketNumber: t.ticketNumber,
          senderName: 'فريق الدعم',
        },
      );
    }
    return { ...t, resolvedAt: null, closedAt: null };
  }
  async ticketKpis() {
    // P2-6: aggregate in SQL — the old find() loaded the whole
    // tickets table and computed KPIs in memory on every call.
    const rows = await this.ds.query<
      Array<{
        total: string;
        open: string;
        resolved: string;
        closed: string;
        avgFirst: string | null;
        avgRes: string | null;
      }>
    >(
      `SELECT COUNT(*)::text AS total,
              COUNT(*) FILTER (WHERE status NOT IN ('resolved','closed'))::text AS open,
              COUNT(*) FILTER (WHERE status = 'resolved')::text AS resolved,
              COUNT(*) FILTER (WHERE status = 'closed')::text AS closed,
              AVG(EXTRACT(EPOCH FROM ("firstResponseAt" - "createdAt")) / 60)
                FILTER (WHERE "firstResponseAt" IS NOT NULL)::text AS "avgFirst",
              AVG(EXTRACT(EPOCH FROM ("resolvedAt" - "createdAt")) / 60)
                FILTER (WHERE "resolvedAt" IS NOT NULL)::text AS "avgRes"
         FROM support_tickets`,
    );
    const r = rows?.[0];
    const avg = (v: string | null | undefined) =>
      v == null ? null : Math.round(Number(v));
    return {
      total: Number(r?.total ?? 0),
      open: Number(r?.open ?? 0),
      resolved: Number(r?.resolved ?? 0),
      closed: Number(r?.closed ?? 0),
      avgFirstResponseMinutes: avg(r?.avgFirst),
      avgResolutionMinutes: avg(r?.avgRes),
    };
  }

  // ---------------- VENDOR TEAM (§27.8) ----------------

  /** Emergency delegation (R6): the caller's ACTIVE delegation at
   *  this vendor, re-read fresh from the DB on every request — so
   *  owner revocation, deactivation, a deny window, grant expiry or
   *  the delegation's own 72h expiry all bite immediately on the
   *  same token/session. An expired delegation writes its expiry
   *  audit row exactly once (first denied attempt). */
  private async activeEmergencyDelegate(
    vendorId: string,
    user: AuthedUser,
  ): Promise<{
    row: VendorTeamMember;
    delegation: EmergencyDelegation;
  } | null> {
    const row = await this.ds.getRepository(VendorTeamMember).findOne({
      where: { vendorId, userId: user.id },
    });
    if (!row) return null;
    const state = emergencyDelegationState(row.emergencyDelegation);
    if (state === 'expired') {
      const d = normalizeEmergencyDelegation(row.emergencyDelegation);
      if (d?.id) {
        try {
          const seen = await this.ds.query<Array<{ '?column?': number }>>(
            `SELECT 1 FROM audit_log WHERE action = 'emergency_delegation.expired'
              AND details->>'delegationId' = $1 LIMIT 1`,
            [d.id],
          );
          if (!seen?.length) {
            await this.audit.save(
              this.audit.create({
                actorId: user.id,
                action: 'emergency_delegation.expired',
                resourceType: 'vendor_team_member',
                resourceId: row.id,
                details: {
                  vendorId,
                  memberUserId: row.userId,
                  delegationId: d.id,
                  grantedBy: d.grantedBy,
                  grantedAt: d.grantedAt,
                  expiresAt: d.expiresAt,
                  resourceIds: d.resourceIds,
                },
              }),
            );
          }
        } catch {
          /* audit best-effort; the 403 below still stands */
        }
      }
      return null;
    }
    if (state !== 'active') return null;
    // Team-extra P1-3: a delegation granted by a PREVIOUS owner of
    // the activity dies with the transfer — only the current
    // owner's grant counts.
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    const delegation = normalizeEmergencyDelegation(row.emergencyDelegation);
    if (!vendor || !delegation || delegation.grantedBy !== vendor.ownerId)
      return null;
    if (
      !teamMembershipActive(row) ||
      teamRowDenies(row, 'vendor_team.manage') ||
      teamRowDenies(row, null) ||
      !(await teamOptionEnabled(
        this.ds,
        vendorId,
        user.id,
        'vendor_team.manage',
        teamRowGrants(row, 'vendor_team.manage'),
      ))
    ) {
      return null;
    }
    return { row, delegation };
  }
  /** Authz decision 4 (2026-12-22): who is acting on THIS vendor's
   *  team — activity owner, platform admin, active emergency
   *  delegate, or a team member holding manage/grant/view at THIS
   *  vendor (toggles + deny windows + grant expiry all honoured via
   *  effectiveTeamPermissionsWithToggles). Manage includes read;
   *  granting needs the explicit grant ceiling code. A grant at
   *  another vendor says nothing here. */
  private async teamActor(vendorId: string, user: AuthedUser) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    if (vendor.ownerId === user.id)
      return { vendor, kind: 'owner' as const, row: null, codes: [] as string[] };
    const me = await this.users.findOne({ where: { id: user.id } });
    if (me?.role === 'admin')
      return { vendor, kind: 'admin' as const, row: null, codes: [] as string[] };
    const row = await this.team.findOne({
      where: { vendorId, userId: user.id },
    });
    if (!row || !teamMembershipActive(row))
      return { vendor, kind: null, row: null, codes: [] as string[] };
    const codes = await effectiveTeamPermissionsWithToggles(this.ds, row);
    const kind = codes.includes('vendor_team.grant')
      ? ('granter' as const)
      : codes.includes('vendor_team.manage')
        ? ('manager' as const)
        : codes.includes('vendor_team.view')
          ? ('viewer' as const)
          : null;
    return { vendor, kind, row, codes };
  }
  /** Minimal team row for manage/view/grant holders: name, role,
   *  status, granted codes — no phone, no windows, no scopes, no
   *  delegation records, no money fields. */
  private teamMemberMinimalView(
    r: VendorTeamMember,
    name?: string | null,
  ) {
    return {
      id: r.id,
      vendorId: r.vendorId,
      userId: r.userId,
      role: r.role,
      name: name ?? null,
      fullName: name ?? null,
      phone: null,
      permissions: [...(r.permissions ?? [])],
      effectivePermissions: effectiveTeamPermissions(r),
      status: r.status,
      effectiveStatus: teamRowEffectiveActive(r) ? 'active' : 'inactive',
      minimalView: true,
    };
  }
  async listTeam(vendorId: string, user: AuthedUser) {
    // Authz decision 4: manage/view/grant holders at THIS vendor
    // read the team (minimal fields below); everyone else keeps the
    // old gate (owner/admin/delegate/vendors.manage-scoped).
    const actor = await this.teamActor(vendorId, user);
    const vendor =
      actor.kind === 'manager' ||
      actor.kind === 'viewer' ||
      actor.kind === 'granter'
        ? actor.vendor
        : await this.vendorOrAdmin(vendorId, user);
    let rows = await this.team.find({
      where: { vendorId },
      order: { createdAt: 'ASC' },
    });
    // B05: employee views never reveal colleagues — a team member
    // (not activity owner / platform admin) sees only his own row.
    // R6 exception: an ACTIVE emergency delegate sees the team list
    // he must manage, but redacted to his scope — scheduling codes +
    // their resource scopes only, no phone, no money/admin grants,
    // no permission windows, no delegation records of others.
    const me = await this.users.findOne({ where: { id: user.id } });
    let delegateView = false;
    if (
      me?.role !== 'admin' &&
      vendor.ownerId !== user.id &&
      actor.kind !== 'manager' &&
      actor.kind !== 'viewer' &&
      actor.kind !== 'granter'
    ) {
      const delegate = await this.activeEmergencyDelegate(vendorId, user);
      if (delegate) delegateView = true;
      else rows = rows.filter((r) => r.userId === user.id);
    }
    // فكرة 1: اسم الموظف يتحل ويظهر في قائمة الفريق — مش UUID.
    const users = rows.length
      ? await this.users.find({ where: rows.map((r) => ({ id: r.userId })) })
      : [];
    const byId = new Map(users.map((u) => [u.id, u]));
    if (delegateView) {
      return rows.map((r) => {
        const scopes: Record<string, string[]> = {};
        const effScopes = effectiveResourceScopes(r);
        for (const code of DELEGATED_SCHEDULING_PERMISSIONS) {
          const entry = effScopes[code];
          if (entry) scopes[code] = entry;
        }
        return {
          id: r.id,
          vendorId: r.vendorId,
          userId: r.userId,
          role: r.role,
          name: byId.get(r.userId)?.fullName ?? null,
          fullName: byId.get(r.userId)?.fullName ?? null,
          phone: null,
          permissions: (r.permissions ?? []).filter((c) =>
            DELEGATED_SCHEDULING_PERMISSIONS.includes(c),
          ),
          effectivePermissions: effectiveTeamPermissions(r).filter((c) =>
            DELEGATED_SCHEDULING_PERMISSIONS.includes(c),
          ),
          resourceScopes: scopes,
          status: r.status,
          effectiveStatus: teamRowEffectiveActive(r) ? 'active' : 'inactive',
          emergencyDelegation:
            r.userId === user.id
              ? normalizeEmergencyDelegation(r.emergencyDelegation)
              : null,
          delegateScopeView: true,
        };
      });
    }
    if (
      actor.kind === 'manager' ||
      actor.kind === 'viewer' ||
      actor.kind === 'granter'
    ) {
      return rows.map((r) =>
        this.teamMemberMinimalView(r, byId.get(r.userId)?.fullName ?? null),
      );
    }
    return rows.map((r) =>
      this.teamMemberView(
        r,
        byId.get(r.userId)?.fullName ?? null,
        byId.get(r.userId)?.phone ?? null,
      ),
    );
  }
  /** عرض عضو فريق مع خياراته المؤقتة وحالته/صلاحياته الفعّالة. */
  private teamMemberView(
    r: VendorTeamMember,
    name?: string | null,
    phone?: string | null,
  ) {
    return {
      ...r,
      permissionWindows: visibleTeamWindows(r),
      effectivePermissions: effectiveTeamPermissions(r),
      effectiveResourceScopes: effectiveResourceScopes(r),
      effectiveStatus: teamRowEffectiveActive(r) ? 'active' : 'inactive',
      name: name ?? null,
      fullName: name ?? null,
      phone: phone ?? null,
    };
  }
  /** كتالوج خيارات الموظفين الخاصة بنشاط التاجر نفسه (قسمه ونوع
   *  سياراته) — قراءة لصاحب النشاط/المخوّل بعرض الفريق. */
  async teamPermissionOptions(vendorId: string, user: AuthedUser) {
    const actor = await this.teamActor(vendorId, user);
    const vendor =
      actor.kind === 'manager' || actor.kind === 'granter'
        ? actor.vendor
        : await this.vendorOrAdmin(vendorId, user);
    const cat = await this.categories.findOne({
      where: { id: vendor.categoryId },
    });
    const allResources = (
      await this.resources.find({ where: { vendorId } })
    ).map((r) => ({
      id: r.id,
      nameAr: r.nameAr,
      type: r.type,
      assignedUserId: r.assignedUserId ?? null,
    }));
    // R6: a team member who is not the owner gets this catalogue
    // only as an ACTIVE emergency delegate, and then only the
    // scheduling options + his delegation's named resources. Direct
    // API calls outside that are 403 even if the UI hides them.
    if (vendor.ownerId !== user.id && user.role !== 'admin') {
      // Team-extra P2-6: a scoped platform employee (vendors.manage,
      // no team row) used to fall through to the FULL catalogue +
      // every resource's assignedUserId, while a plain team member
      // was refused. Grants are the activity owner's alone, so the
      // catalogue is owner/admin/active-delegate only.
      {
        const delegate = await this.activeEmergencyDelegate(vendorId, user);
        if (!delegate) {
          // Authz decision 4: delegated manager/granter sees only
          // the catalogue inside his ceiling, no resources.
          if (actor.kind === 'manager' || actor.kind === 'granter') {
            return {
              vendorId: vendor.id,
              categorySlug: cat?.slug ?? null,
              categoryNameAr: cat?.nameAr ?? null,
              carsKind: vendor.carsKind ?? null,
              options: teamPermissionOptionsForActivity(
                cat?.slug ?? null,
                vendor.carsKind ?? null,
              ).filter((o) => actor.codes.includes(o.code)),
              resources: [],
              ceilingCodes: actor.codes,
            };
          }
          throw new ForbiddenException(
            'كتالوج صلاحيات الفريق لصاحب النشاط أو مفوَّض طوارئ ساري بس',
          );
        }
        return {
          vendorId: vendor.id,
          categorySlug: cat?.slug ?? null,
          categoryNameAr: cat?.nameAr ?? null,
          carsKind: vendor.carsKind ?? null,
          options: teamPermissionOptionsForActivity(
            cat?.slug ?? null,
            vendor.carsKind ?? null,
          ).filter((o) => DELEGATED_SCHEDULING_PERMISSIONS.includes(o.code)),
          resources: allResources.filter((r) =>
            delegate.delegation.resourceIds.includes(r.id),
          ),
          emergencyDelegation: delegate.delegation,
        };
      }
    }
    return {
      vendorId: vendor.id,
      categorySlug: cat?.slug ?? null,
      categoryNameAr: cat?.nameAr ?? null,
      carsKind: vendor.carsKind ?? null,
      options: teamPermissionOptionsForActivity(
        cat?.slug ?? null,
        vendor.carsKind ?? null,
      ),
      resources: allResources,
    };
  }
  /** إشعار نافذة مؤقتة للموظف وصاحب النشاط معًا (نفس هوية الحدث
   *  فلا تتكرر نسخة المرآة على الصاحب). */
  private async notifyTeamWindow(
    vendor: Vendor,
    member: VendorTeamMember,
    actorId: string,
    titleAr: string,
    bodyAr: string,
    eventId: string,
  ) {
    const data = {
      vendorId: vendor.id,
      merchantName: vendor.nameAr,
      teamMemberId: member.id,
      actorId,
      eventId,
    };
    await this.notify(member.userId, 'team', titleAr, bodyAr, data);
    if (vendor.ownerId !== member.userId) {
      await this.notify(
        vendor.ownerId,
        'team',
        titleAr,
        `${bodyAr} (عند نشاط «${vendor.nameAr}»)`,
        { ...data, senderName: vendor.nameAr },
      );
    }
  }
  /** صاحب النشاط بس يضبط خيارًا مؤقتًا لموظفه: سماح/منع بمدة
   *  لصلاحية واحدة أو للعضوية كلها. Step-up + تجميد النشاط يقفل،
   *  والقفل على صف العضو يمنع ضياع تحديث متزامن. */
  async createTeamWindow(
    vendorId: string,
    memberId: string,
    user: AuthedUser,
    dto: unknown,
  ) {
    const teamVendor = await this.vendorOrAdmin(vendorId, user);
    assertActivityOwnerOnly(teamVendor, user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1: timed permission grant
    assertActivityNotFrozen(teamVendor);
    if (!UUID_RE.test(memberId))
      throw new NotFoundException('عضو الفريق غير موجود');
    let window: ReturnType<typeof buildTeamPermissionWindow>;
    try {
      window = buildTeamPermissionWindow(dto, {
        createdBy: user.id,
        id: crypto.randomUUID(),
      });
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    const actor = await this.users.findOne({ where: { id: user.id } });
    const saved = await this.ds.transaction(async (tx) => {
      const m = await tx.findOne(VendorTeamMember, {
        where: { id: memberId, vendorId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!m) throw new NotFoundException('عضو الفريق غير موجود');
      const before = visibleTeamWindows(m);
      try {
        m.permissionWindows = mergeTeamPermissionWindow(m, window);
      } catch (e) {
        throw new BadRequestException((e as Error).message);
      }
      const row = await tx.save(m);
      await tx.save(
        tx.create(AuditLog, {
          actorId: user.id,
          actorName: actor?.fullName ?? null,
          action: 'vendor_team.window_created',
          resourceType: 'vendor_team_member',
          resourceId: row.id,
          resourceName: teamVendor.nameAr,
          details: {
            vendorId,
            memberUserId: row.userId,
            window,
            before: { permissionWindows: before },
            after: { permissionWindows: visibleTeamWindows(row) },
          },
        }),
      );
      return row;
    });
    try {
      this.realtime?.closeUser(saved.userId, 'permissions-changed');
    } catch {
      /* */
    }
    const memberUser = await this.users.findOne({
      where: { id: saved.userId },
    });
    const what =
      window.code === null
        ? 'عضويتك في فريق النشاط كلها'
        : `صلاحية «${teamPermissionLabelAr(window.code)}»`;
    await this.notifyTeamWindow(
      teamVendor,
      saved,
      user.id,
      window.effect === 'allow' ? 'اتفعّل لك خيار مؤقت' : 'اتعطّل عندك خيار مؤقت',
      window.effect === 'allow'
        ? `فعّل صاحب نشاط «${teamVendor.nameAr}» ${what} مؤقتًا لحد ${teamWindowEndCairoAr(window.endsAt)}.`
        : `عطّل صاحب نشاط «${teamVendor.nameAr}» ${what} مؤقتًا لحد ${teamWindowEndCairoAr(window.endsAt)}، وبعدها يرجع زي ما كان.`,
      `team-window-${window.id}`,
    );
    return {
      ...this.teamMemberView(
        saved,
        memberUser?.fullName ?? null,
        memberUser?.phone ?? null,
      ),
      window,
    };
  }
  /** صاحب النشاط بس يحذف نافذة مؤقتة (الخيار يرجع لحالته
   *  الأساسية فورًا) — نفس بوابات الإنشاء وقفل الصف. */
  async deleteTeamWindow(
    vendorId: string,
    memberId: string,
    windowId: string,
    user: AuthedUser,
  ) {
    const teamVendor = await this.vendorOrAdmin(vendorId, user);
    assertActivityOwnerOnly(teamVendor, user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1: timed permission revoke
    assertActivityNotFrozen(teamVendor);
    if (!UUID_RE.test(memberId))
      throw new NotFoundException('عضو الفريق غير موجود');
    const actor = await this.users.findOne({ where: { id: user.id } });
    const { saved, removed } = await this.ds.transaction(async (tx) => {
      const m = await tx.findOne(VendorTeamMember, {
        where: { id: memberId, vendorId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!m) throw new NotFoundException('عضو الفريق غير موجود');
      const stored = Array.isArray(m.permissionWindows)
        ? m.permissionWindows
        : [];
      const removedWindow = stored.find(
        (w) =>
          w && typeof w === 'object' && (w as { id?: unknown }).id === windowId,
      );
      if (!removedWindow)
        throw new NotFoundException('النافذة المؤقتة غير موجودة');
      const before = visibleTeamWindows(m);
      m.permissionWindows = stored.filter((w) => w !== removedWindow);
      const row = await tx.save(m);
      await tx.save(
        tx.create(AuditLog, {
          actorId: user.id,
          actorName: actor?.fullName ?? null,
          action: 'vendor_team.window_deleted',
          resourceType: 'vendor_team_member',
          resourceId: row.id,
          resourceName: teamVendor.nameAr,
          details: {
            vendorId,
            memberUserId: row.userId,
            window: removedWindow,
            before: { permissionWindows: before },
            after: { permissionWindows: visibleTeamWindows(row) },
          },
        }),
      );
      return { saved: row, removed: removedWindow };
    });
    try {
      this.realtime?.closeUser(saved.userId, 'permissions-changed');
    } catch {
      /* */
    }
    const memberUser = await this.users.findOne({
      where: { id: saved.userId },
    });
    const removedCode = (removed as { code?: unknown })?.code;
    const removedWhat =
      removedCode === null || removedCode === undefined
        ? 'عضويتك في فريق النشاط كلها'
        : `صلاحية «${teamPermissionLabelAr(scalarIdText(removedCode))}»`;
    await this.notifyTeamWindow(
      teamVendor,
      saved,
      user.id,
      'اتشالت نافذة مؤقتة من خياراتك',
      `شال صاحب نشاط «${teamVendor.nameAr}» النافذة المؤقتة عن ${removedWhat} — رجع لحالته الأساسية فورًا.`,
      `team-window-delete-${windowId}-${crypto.randomUUID()}`,
    );
    return {
      ...this.teamMemberView(
        saved,
        memberUser?.fullName ?? null,
        memberUser?.phone ?? null,
      ),
      deletedWindowId: windowId,
      window: removed,
    };
  }

  /** استيراد صلاحيات الفريق من Excel (batch gaps): معاينة غير
   *  منفذة وتطبيق الكل-أو-لا-شيء لصاحب النشاط وحده. أي رفض —
   *  وبالذات محاولة تصعيد — يُسجَّل في التدقيق والملف كله يقف. */
  /** Authz decision 1 (2026-12-22): permissions-import is a bulk
   *  grant — activity owner, or a delegated granter inside his
   *  ceiling. Checked BEFORE any payload validation (fingerprint,
   *  file shape) so out-of-scope actors always get 403 and only an
   *  authorized actor with an invalid payload gets 400. */
  private async assertPermissionsImportActor(
    vendorId: string,
    user: AuthedUser,
  ) {
    const actor = await this.teamActor(vendorId, user);
    if (actor.kind === 'owner' || actor.kind === 'granter') return actor;
    throw new ForbiddenException(
      'استيراد صلاحيات الفريق لصاحب النشاط أو مفوَّض بسقف منح صريح بس',
    );
  }
  private async permissionsImportPlan(
    vendorId: string,
    user: AuthedUser,
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
    members?: VendorTeamMember[],
    opts: { preview?: boolean } = {},
  ) {
    const importActor = await this.assertPermissionsImportActor(
      vendorId,
      user,
    );
    const teamVendor = importActor.vendor;
    if (!file?.buffer?.length) {
      throw new BadRequestException(
        'اختر ملف Excel ‏(.xlsx) أو CSV فيه تعديلات الصلاحيات الأول.',
      );
    }
    if (file.size > PRODUCT_IMPORT_MAX_FILE_BYTES) {
      throw new BadRequestException(PRODUCT_IMPORT_TOO_LARGE_MESSAGE_AR);
    }
    // P1-1: same per-user import cap as product import — parsing
    // is the expensive part and this path had no rate cap at all.
    this.limiter ??= sharedLimiter();
    // Coverage P2-10: preview has its own budget (it never
    // writes team data) and preview rejections are not audited;
    // only an apply rejection is. Preview is rate-limited because
    // parsing is expensive — it is not literally zero-write.
    if (
      !(await this.limiter.reserve(
        opts.preview
          ? `permissions-import-preview:${user.id}`
          : `permissions-import:${user.id}`,
        20,
        60 * 60 * 1000,
      ))
    ) {
      throw new BadRequestException(
        'استوردت ملفات كتير في وقت قصير — استنى شوية وحاول تاني',
      );
    }
    const rows = members ?? (await this.team.find({ where: { vendorId } }));
    const users = rows.length
      ? await this.users.find({ where: rows.map((r) => ({ id: r.userId })) })
      : [];
    const nameById = new Map(users.map((u) => [u.id, u.fullName]));
    try {
      const grid = parseProductImportFile(file.buffer, file.originalname ?? '');
      const vendorResources = await this.resources.find({
        where: { vendorId },
        select: { id: true },
      });
      const plan = planPermissionsImport(grid, {
        vendorId,
        resourceIds: new Set(vendorResources.map((r) => r.id)),
        members: rows.map((r) => ({
          id: r.id,
          userId: r.userId,
          name: nameById.get(r.userId) ?? null,
          permissions: [...(r.permissions ?? [])],
          permissionWindows: r.permissionWindows ?? [],
          resourceScopes: r.resourceScopes ?? {},
        })),
        grantable: TEAM_GRANTABLE_PERMISSIONS,
        sensitive: SENSITIVE_TEAM_PERMISSIONS,
      });
      if (importActor.kind === 'granter') {
        // Ceiling: every changed code inside his own effective set,
        // never vendor_team.* propagation, never himself, and no
        // timed deny windows (owner-only timed edits).
        const changed: string[] = [];
        for (const r of plan.rows) {
          const member = rows.find((m) => m.id === r.memberId);
          if (member?.userId === user.id)
            throw new ForbiddenException(
              'ما تعدّلش صلاحياتك أنت بالاستيراد — التفويض الذاتي ممنوع',
            );
          if (r.effect === 'deny')
            throw new ForbiddenException(
              'المنع المؤقت من ملف الصلاحيات لصاحب النشاط بس',
            );
          if (r.changes || r.resourceScope !== undefined)
            changed.push(r.code);
        }
        const ceilingError = delegatedTeamGrantError(
          importActor.codes,
          changed,
        );
        if (ceilingError) throw new ForbiddenException(ceilingError);
      }
      return { teamVendor, plan };
    } catch (e) {
      if (
        e instanceof PermissionImportFileError ||
        e instanceof ProductImportFileError
      ) {
        const escalation =
          e instanceof PermissionImportFileError && e.escalation;
        // R4-D502: audit reason must stay Arabic even if a future
        // import error carries raw English — keep the specific
        // Arabic message, else the generic Arabic diagnostic.
        const reasonAr = /[\u0600-\u06FF]/.test(e.message)
          ? e.message
          : arabicDiagnosticError('رفض استيراد صلاحيات الفريق');
        const actor = opts.preview
          ? null
          : await this.users.findOne({ where: { id: user.id } });
        if (!opts.preview) await this.audit
          .save(
            this.audit.create({
              actorId: user.id,
              actorName: actor?.fullName ?? null,
              action: escalation
                ? 'vendor_team.permissions_import_escalation_rejected'
                : 'vendor_team.permissions_import_rejected',
              resourceType: 'vendor',
              resourceId: vendorId,
              resourceName: teamVendor.nameAr,
              details: {
                vendorId,
                fileName: String(file.originalname ?? '').slice(0, 200),
                reason: reasonAr,
              },
            }),
          )
          .catch(() => undefined);
        throw new BadRequestException(e.message);
      }
      throw e;
    }
  }

  /** Coverage EX-P2-7: preview fingerprint binds file bytes +
   *  vendor + the exact planned rows; apply must echo it, so what
   *  was previewed is what executes (no direct apply). */
  private permissionsImportFingerprint(
    vendorId: string,
    file: { buffer: Buffer } | undefined,
    plan: { rows: unknown[] },
  ): string {
    return crypto
      .createHash('sha256')
      .update(file?.buffer ?? Buffer.alloc(0))
      .update('|')
      .update(vendorId)
      .update('|')
      .update(JSON.stringify(plan.rows))
      .digest('hex');
  }
  async previewPermissionsImport(
    vendorId: string,
    user: AuthedUser,
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
  ) {
    const { plan } = await this.permissionsImportPlan(
      vendorId,
      user,
      file,
      undefined,
      { preview: true },
    );
    return {
      executed: false,
      fingerprint: this.permissionsImportFingerprint(vendorId, file, plan),
      ...plan,
    };
  }

  async permissionsImportTemplate(vendorId: string, user: AuthedUser) {
    await this.assertPermissionsImportActor(vendorId, user);
    return buildPermissionsTemplateXlsx();
  }

  async applyPermissionsImport(
    vendorId: string,
    user: AuthedUser,
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
    fingerprint?: string,
  ) {
    // Authz FIRST (decision 1): out-of-scope/no-ceiling = 403
    // whatever the payload; only then payload validation = 400.
    const importActor = await this.assertPermissionsImportActor(
      vendorId,
      user,
    );
    const teamVendor = importActor.vendor;
    if (!fingerprint || !/^[0-9a-f]{64}$/.test(fingerprint)) {
      throw new BadRequestException(
        'اعمل معاينة لملف الصلاحيات الأول وراجع كل تغيير، وبعدين طبّق من شاشة المعاينة.',
      );
    }
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1: bulk permission grant
    assertActivityNotFrozen(teamVendor);
    const actor = await this.users.findOne({ where: { id: user.id } });
    const result = await this.ds.transaction(async (tx) => {
      // قفل كل أعضاء الفريق بترتيب ثابت ثم إعادة التخطيط على
      // الصفوف المقفلة — الكل أو لا شيء حتى ضد تعديل متزامن.
      const members = await tx.find(VendorTeamMember, {
        where: { vendorId },
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      const { plan } = await this.permissionsImportPlan(
        vendorId,
        user,
        file,
        members,
      );
      if (
        this.permissionsImportFingerprint(vendorId, file, plan) !== fingerprint
      ) {
        throw new BadRequestException(
          'الملف أو حالة الفريق اتغيّرت بعد المعاينة — اعمل معاينة جديدة وراجع التغييرات قبل التطبيق.',
        );
      }
      const byId = new Map(members.map((m) => [m.id, m]));
      const touched = new Set<string>();
      for (const r of plan.rows) {
        const m = byId.get(r.memberId)!;
        if (
          r.effect === 'grant' &&
          (r.changes || r.resourceScope !== undefined)
        ) {
          if (r.changes) {
            m.permissions = validateTeamPermissions([
              ...(m.permissions ?? []),
              r.code,
            ]);
            // Explicit owner re-grant clears a dead delegation
            // record so the standing code is not shadowed by it
            // (effectiveTeamPermissions legacy-plant guard).
            if (
              emergencyDelegationState(m.emergencyDelegation) !== 'active' &&
              normalizeEmergencyDelegation(m.emergencyDelegation)
            ) {
              m.emergencyDelegation = null;
            }
          }
          if (r.resourceScope !== undefined) {
            m.resourceScopes = {
              ...(m.resourceScopes ?? {}),
              [r.code]: r.resourceScope,
            };
          }
          touched.add(m.id);
        } else if (r.effect === 'revoke' && r.changes) {
          m.permissions = validateTeamPermissions(
            (m.permissions ?? []).filter((c) => c !== r.code),
          );
          touched.add(m.id);
        } else if (r.effect === 'deny') {
          // Team-extra P2-3: window validation failures are a 400
          // Arabic file rejection, never a raw 500 mid-transaction.
          try {
            const window = buildTeamPermissionWindow(
              {
                code: r.code,
                effect: 'deny',
                startsAt: r.startsAt,
                endsAt: r.endsAt,
              },
              { createdBy: user.id, id: crypto.randomUUID() },
            );
            m.permissionWindows = mergeTeamPermissionWindow(m, window);
          } catch (e) {
            throw new BadRequestException((e as Error).message);
          }
          touched.add(m.id);
        }
      }
      for (const id of touched) await tx.save(byId.get(id)!);
      await tx.save(
        tx.create(AuditLog, {
          actorId: user.id,
          actorName: actor?.fullName ?? null,
          action: 'vendor_team.permissions_imported',
          resourceType: 'vendor',
          resourceId: vendorId,
          resourceName: teamVendor.nameAr,
          details: {
            vendorId,
            actorKind: importActor.kind,
            fileName: String(file?.originalname ?? '').slice(0, 200),
            totalRows: plan.totalRows,
            summary: plan.summary,
            rows: plan.rows.map((r) => ({
              memberId: r.memberId,
              code: r.code,
              effect: r.effect,
              sensitive: r.sensitive,
              startsAt: r.startsAt,
              endsAt: r.endsAt,
              resourceScope: r.resourceScope ?? null,
              changes: r.changes,
            })),
          },
        }),
      );
      return {
        plan,
        touchedUserIds: [...touched].map((id) => byId.get(id)!.userId),
      };
    });
    for (const uid of result.touchedUserIds) {
      try {
        this.realtime?.closeUser(uid, 'permissions-changed');
      } catch {
        /* */
      }
      await this.notify(
        uid,
        'team',
        'اتحدّثت صلاحياتك عند النشاط',
        `حدّث صاحب نشاط «${teamVendor.nameAr}» صلاحيات فريقه من ملف Excel — راجع صلاحياتك الحالية في لوحة النشاط.`,
        {
          vendorId,
          teamMemberId: null,
          actorId: user.id,
          eventId: `team-perm-import-${crypto.randomUUID()}`,
        },
      );
    }
    if (importActor.kind === 'granter' && teamVendor.ownerId !== user.id) {
      await this.notify(
        teamVendor.ownerId,
        'team',
        'مفوَّض استورد صلاحيات فريق',
        `مفوَّض بسقف منح استورد تعديلات صلاحيات فريق نشاط «${teamVendor.nameAr}» ضمن سقفه — راجع سجل التدقيق.`,
        {
          vendorId,
          actorId: user.id,
          eventId: `team-perm-import-owner-${crypto.randomUUID()}`,
        },
      );
    }
    return { executed: true, ...result.plan };
  }

  private async validateResourceScopes(vendorId: string, raw: unknown) {
    if (raw === undefined) return undefined;
    let scopes: Record<string, string[]>;
    try {
      scopes = normalizeResourceScopes(raw);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    const ids = [
      ...new Set(
        Object.values(scopes)
          .flat()
          .filter((x) => x !== '*'),
      ),
    ];
    if (ids.length) {
      const rows = await this.resources.find({
        where: ids.map((id) => ({ id })),
      });
      if (
        rows.length !== ids.length ||
        rows.some((r) => r.vendorId !== vendorId)
      ) {
        throw new BadRequestException(
          'نطاق الموارد فيه مورد مش تابع للنشاط ده',
        );
      }
    }
    return scopes;
  }
  async addTeamMember(vendorId: string, user: AuthedUser, dto: TeamMemberDto) {
    // Authz decision 4: owner, or delegated manager/granter at
    // THIS vendor — people.inviteTeamMember re-checks the ceiling
    // (manager invites with no codes; granter inside his codes).
    const actor = await this.teamActor(vendorId, user);
    const teamVendor = actor.vendor;
    if (
      actor.kind !== 'owner' &&
      actor.kind !== 'manager' &&
      actor.kind !== 'granter'
    )
      assertActivityOwnerOnly(teamVendor, user);
    // تجميد النشاط: إدارة فريق وصلاحياته كتابة نشاط — قراءة فقط وقت التجميد.
    assertActivityNotFrozen(teamVendor);
    // فكرة 2 (توضيحات أحمد 2026-12-10): مفيش إضافة لفريق نشاط من
    // غير قبول العميل — الإضافة المباشرة بقت دعوة معلّقة، والقبول
    // وحده ينشئ صف الفريق بالدور والصلاحيات المعروضة. البحث الآمن
    // بالاسم + الموبايل معًا (موبايل 100٪ + اسم ≥70٪) — نفس عقد
    // مسار الدعوات، ومفيش طريق مختصر بـuserId.
    return this.people.inviteTeamMember(vendorId, user, {
      name: dto.name,
      phone: dto.phone,
      role: dto.role ?? 'staff',
      permissions: dto.permissions ?? [],
      permissionWindows: dto.permissionWindows,
      resourceScopes: dto.resourceScopes,
      expiresAt: dto.expiresAt,
    });
  }
  async updateTeamMember(
    vendorId: string,
    memberId: string,
    user: AuthedUser,
    rawDto: UpdateTeamMemberDto,
  ) {
    // Authz decision 4: owner, emergency delegate, or a delegated
    // manager/granter at THIS vendor (ceiling enforced in the tx).
    const teamActor = await this.teamActor(vendorId, user);
    const teamVendor = teamActor.vendor;
    const delegatedManager =
      teamActor.kind === 'manager' || teamActor.kind === 'granter'
        ? teamActor
        : null;
    // Emergency delegation (R6): a non-owner may edit a member ONLY
    // as an ACTIVE emergency delegate (owner-granted, named
    // resources, <=72h, vendor_team.manage effective) and then only
    // OTHER members' scheduling codes/scopes inside his scope —
    // re-checked inside the transaction below. Everyone else keeps
    // the owner-only rule; a plain employee editing his own (or any)
    // permissions is 403 here even by direct API call. The platform
    // owner is NOT exempt: granting/revoking an activity's team
    // permissions (incl. the delegation itself) is the activity
    // owner's alone (Ahmed 2026-12-11) — admin has no team row, so
    // no delegation, and falls into the same 403.
    let delegate: {
      row: VendorTeamMember;
      delegation: EmergencyDelegation;
    } | null = null;
    if (teamVendor.ownerId !== user.id) {
      delegate = await this.activeEmergencyDelegate(vendorId, user);
      if (!delegate && !delegatedManager)
        assertActivityOwnerOnly(teamVendor, user);
    }
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1: team permission grant
    // تجميد النشاط: إدارة فريق وصلاحياته كتابة نشاط — قراءة فقط وقت التجميد.
    assertActivityNotFrozen(teamVendor);
    const dto = pickAllowed(rawDto, [
      'role',
      'permissions',
      'status',
      'permissionWindows',
      'resourceScopes',
      'expiresAt',
      'emergencyDelegation',
    ]);
    if (delegatedManager && !delegate) {
      // Delegated management = role/status (+ permission changes
      // only inside the grant ceiling, checked in the tx). Timed
      // windows, resource scopes, grant expiry and the emergency
      // delegation itself stay the activity owner's alone.
      if (
        dto.permissionWindows !== undefined ||
        dto.resourceScopes !== undefined ||
        dto.expiresAt !== undefined ||
        dto.emergencyDelegation !== undefined
      ) {
        throw new ForbiddenException(
          'المدد المؤقتة ونطاق الموارد ومدة المنح وتفويض الطوارئ لصاحب النشاط بس',
        );
      }
    }
    // Owner grant/revoke of the delegation itself. Validate shape +
    // resource ownership up front; the record is built inside the
    // transaction so grantedAt is the commit-time truth.
    let delegationGrant: EmergencyDelegation | null | undefined;
    if (dto.emergencyDelegation !== undefined) {
      if (delegate) {
        throw new ForbiddenException(
          'المفوَّض مايقدرش يمنح أو يلغي تفويض — ده لصاحب النشاط بس',
        );
      }
      if (dto.emergencyDelegation === null) {
        delegationGrant = null; // revoke marker
      } else {
        const raw = dto.emergencyDelegation as Record<string, unknown>;
        try {
          delegationGrant = buildEmergencyDelegation({
            id: crypto.randomUUID(),
            grantedBy: user.id,
            resourceIds: raw?.resourceIds,
            durationHours: raw?.durationHours,
          });
        } catch (e) {
          throw new BadRequestException((e as Error).message);
        }
        const rows = await this.resources.find({
          where: delegationGrant.resourceIds.map((id) => ({ id })),
        });
        if (
          rows.length !== delegationGrant.resourceIds.length ||
          rows.some((r) => r.vendorId !== vendorId)
        ) {
          throw new BadRequestException(
            'نطاق التفويض فيه مورد مش تابع للنشاط ده',
          );
        }
      }
    }
    const newResourceScopes =
      dto.resourceScopes !== undefined
        ? await this.validateResourceScopes(vendorId, dto.resourceScopes)
        : undefined;
    if (!UUID_RE.test(memberId))
      throw new NotFoundException('عضو الفريق غير موجود');
    // تدقيق العقد 2026-12-15 §10 (عالي): التعديل كان يقرأ الصف بلا
    // قفل ويحفظ الكيان كله — نافذة منع تُنشأ متزامنة بين القراءة
    // والحفظ كانت تُمسح بصمت (fail-open). دلوقتي نفس قفل إنشاء/
    // حذف النافذة (pessimistic_write داخل معاملة، إعادة قراءة داخل
    // القفل، والتدقيق داخل نفس المعاملة) فالتعديل والنافذة
    // يتسلسلوا وكلاهما يعيش، وbefore/after في التدقيق حقيقيان.
    const actor = await this.users.findOne({ where: { id: user.id } });
    const saved = await this.ds.transaction(async (tx) => {
      // Team-extra P2-2: lock BOTH the target and the delegate's own
      // row (id order, so two delegates editing each other cannot
      // deadlock) — a concurrent revoke/deactivate of the delegate
      // now serialises with this write instead of committing
      // underneath it ("revocation is immediate" was racy).
      const lockIds = delegate
        ? [...new Set([memberId, delegate.row.id])]
        : delegatedManager?.row
          ? [...new Set([memberId, delegatedManager.row.id])]
          : [memberId];
      const locked = await tx.find(VendorTeamMember, {
        where: lockIds.map((id) => ({ id, vendorId })),
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      const m = locked.find((r) => r.id === memberId);
      if (!m) throw new NotFoundException('عضو الفريق غير موجود');
      const lockedDelegate = delegate
        ? (locked.find((r) => r.id === delegate.row.id) ?? null)
        : null;
      const before = {
        role: m.role,
        permissions: [...(m.permissions ?? [])],
        status: m.status,
        permissionWindows: visibleTeamWindows(m),
        resourceScopes: m.resourceScopes ?? {},
        emergencyDelegation: normalizeEmergencyDelegation(
          m.emergencyDelegation,
        ),
      };
      if (delegate) {
        // Re-read the delegate INSIDE the transaction: revocation /
        // deactivation / deny / expiry landing after the pre-check
        // must stop this write (immediate revocation, same token).
        const fresh = lockedDelegate;
        const freshDelegation = fresh
          ? normalizeEmergencyDelegation(fresh.emergencyDelegation)
          : null;
        if (
          !fresh ||
          fresh.userId !== user.id ||
          !teamMembershipActive(fresh) ||
          teamRowDenies(fresh, 'vendor_team.manage') ||
          teamRowDenies(fresh, null) ||
          !teamRowGrants(fresh, 'vendor_team.manage') ||
          emergencyDelegationState(fresh.emergencyDelegation) !== 'active' ||
          !freshDelegation ||
          freshDelegation.grantedBy !== teamVendor.ownerId ||
          freshDelegation.id !== delegate.delegation.id
        ) {
          throw new ForbiddenException(
            'تفويض إدارة جدولة الطوارئ مش ساري دلوقتي',
          );
        }
        if (m.userId === user.id) {
          throw new ForbiddenException(
            'ماينفعش تعدّل صلاحياتك أنت بالتفويض — التفويض الذاتي ممنوع',
          );
        }
        if (
          dto.role !== undefined ||
          dto.status !== undefined ||
          dto.permissionWindows !== undefined ||
          dto.expiresAt !== undefined ||
          dto.emergencyDelegation !== undefined
        ) {
          throw new ForbiddenException(
            'التفويض ده لصلاحيات الجدولة ونطاق مواردها بس — الدور والحالة والمدد والتفويض لصاحب النشاط',
          );
        }
        let resulting: string[];
        try {
          if (dto.permissions !== undefined) {
            const asked = validateTeamPermissions(dto.permissions);
            // The delegate's view hides owner-set non-scheduling
            // grants, so his payload cannot carry them: preserve
            // them server-side instead of letting the save wipe or
            // block on them. Adding a NEW non-scheduling code is
            // still refused by the grant check below.
            const preserved = (m.permissions ?? []).filter(
              (c) => !DELEGATED_SCHEDULING_PERMISSIONS.includes(c),
            );
            resulting = [...new Set([...asked, ...preserved])];
            dto.permissions = resulting;
          } else resulting = [...(m.permissions ?? [])];
        } catch (e) {
          throw new BadRequestException((e as Error).message);
        }
        if (newResourceScopes !== undefined) {
          for (const [code, entry] of Object.entries(m.resourceScopes ?? {})) {
            if (
              !DELEGATED_SCHEDULING_PERMISSIONS.includes(code) &&
              newResourceScopes[code] === undefined
            ) {
              newResourceScopes[code] = entry;
            }
          }
        }
        const grantError = delegatedSchedulingGrantError({
          actorPermissions: effectiveTeamPermissions(fresh),
          actorScopes: effectiveResourceScopes(fresh),
          delegationResourceIds: freshDelegation.resourceIds,
          targetPermissions: resulting,
          targetScopes: newResourceScopes ?? m.resourceScopes ?? {},
          existingTargetPermissions: m.permissions ?? [],
          existingTargetScopes: m.resourceScopes ?? {},
        });
        if (grantError) throw new ForbiddenException(grantError);
      }
      if (delegatedManager && !delegate) {
        // Fresh actor row inside the lock: revocation/deactivation/
        // toggle-off landing after the pre-check stops this write.
        const freshActor = locked.find(
          (r) => r.id === delegatedManager.row?.id,
        );
        if (!freshActor || freshActor.userId !== user.id)
          throw new ForbiddenException('عضوية إدارة الفريق مش سارية دلوقتي');
        if (m.userId === user.id)
          throw new ForbiddenException(
            'ما تعدّلش دورك أو صلاحياتك أنت — ده لصاحب النشاط بس',
          );
        if (dto.permissions !== undefined) {
          let asked: string[];
          try {
            asked = validateTeamPermissions(dto.permissions);
          } catch (e) {
            throw new BadRequestException((e as Error).message);
          }
          const beforeSet = new Set(before.permissions);
          const askedSet = new Set(asked);
          const changed = [
            ...asked.filter((c) => !beforeSet.has(c)),
            ...before.permissions.filter((c) => !askedSet.has(c)),
          ];
          const freshCodes = await effectiveTeamPermissionsWithToggles(
            tx,
            freshActor,
          );
          const ceilingError = delegatedTeamGrantError(freshCodes, changed);
          if (ceilingError) throw new ForbiddenException(ceilingError);
        }
      }
      if (delegationGrant !== undefined && m.userId === user.id) {
        // No self-delegation, even for the owner granting himself.
        throw new ForbiddenException(
          'التفويض الذاتي ممنوع — التفويض لعضو فريق غيرك',
        );
      }
      // R1of3 (جولة موظفي التاجر): الدور كان نصًا حرًا عند التعديل —
      // «garbage»/«owner» تتخزن، و«courier» عند نشاط غير شركة توصيل
      // تتخزن بلا بوابة الشركة ولا فحص انتماء/إيقاف الدعوة. الدور من
      // قائمة الدعوة نفسها، والتحول من/إلى مندوب من مسار دعوة الشركة
      // بس (القبول وحده يربط الانتماء) — لا من تعديل عضو قائم.
      if (dto.role !== undefined) {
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
          ].includes(dto.role)
        ) {
          throw new BadRequestException(
            'الدور لازم يكون مدير أو مشرف أو مبيعات أو كاشير أو محاسب أو موظف استقبال أو موظف أو مندوب',
          );
        }
        if ((dto.role === 'courier') !== (m.role === 'courier')) {
          throw new BadRequestException(
            'تحويل العضو من/إلى مندوب توصيل من دعوة شركة التوصيل وقبول المندوب بس — مش من تعديل الدور',
          );
        }
      }
      // التاجر له كامل الصلاحية على صلاحيات موظفينه ضمن جانب التاجر —
      // admin-only مرفوضة عند الكتابة، وحقول الهوية (userId/vendorId)
      // ما تتعدلش من هنا أبدًا.
      if (dto.permissions !== undefined) {
        try {
          m.permissions = validateTeamPermissions(dto.permissions);
        } catch (e) {
          throw new BadRequestException((e as Error).message);
        }
      }
      if (
        dto.status !== undefined &&
        dto.status !== 'active' &&
        dto.status !== 'inactive'
      ) {
        throw new BadRequestException('حالة العضو لازم تكون نشط أو غير نشط بس');
      }
      if (newResourceScopes !== undefined) m.resourceScopes = newResourceScopes;
      if (dto.role !== undefined) m.role = dto.role;
      if (dto.status !== undefined) m.status = dto.status;
      if (dto.permissionWindows !== undefined) {
        try {
          m.permissionWindows = buildTeamPermissionWindows(
            dto.permissionWindows,
            { createdBy: user.id, newId: () => crypto.randomUUID() },
          );
        } catch (e) {
          throw new BadRequestException((e as Error).message);
        }
      }
      if (dto.expiresAt !== undefined) {
        try {
          m.expiresAt = parseGrantExpiry(dto.expiresAt);
        } catch (e) {
          throw new BadRequestException((e as Error).message);
        }
      }
      // Explicit owner permission write (no new delegation in the
      // same call) clears a DEAD delegation record, so a standing
      // re-grant of the scheduling codes is not shadowed by the
      // legacy-plant guard in effectiveTeamPermissions.
      if (
        !delegate &&
        dto.permissions !== undefined &&
        delegationGrant === undefined &&
        normalizeEmergencyDelegation(m.emergencyDelegation) &&
        emergencyDelegationState(m.emergencyDelegation) !== 'active'
      ) {
        m.emergencyDelegation = null;
      }
      // Delegation grant/revoke (owner only, checked above). Revoke
      // stamps the record instead of erasing it, so the audit trail
      // and the expiry-once check keep the delegation id.
      let delegationAction: string | null = null;
      if (delegationGrant !== undefined) {
        if (delegationGrant === null) {
          const prev = normalizeEmergencyDelegation(m.emergencyDelegation);
          if (prev && !prev.revokedAt) {
            m.emergencyDelegation = {
              ...prev,
              revokedAt: new Date().toISOString(),
              revokedBy: user.id,
            };
            delegationAction = 'emergency_delegation.revoked';
          }
        } else {
          // Team-extra P1-1: grant only to an effectively ACTIVE
          // member (status/window/grant-expiry as just applied) —
          // planting authority on an inactive/expired row used to
          // wake up on a later reactivation. And nothing is planted
          // in permissions/resourceScopes any more: the record
          // itself is the grant (effectiveTeamPermissions /
          // effectiveResourceScopes), so expiry/revoke ends it
          // exactly and a standing '*' scope is never narrowed.
          if (
            !teamMembershipActive(m) ||
            teamRowDenies(m, 'vendor_team.manage') ||
            teamRowDenies(m, null)
          ) {
            throw new BadRequestException(
              'تفويض الطوارئ لعضو فريق نشط بس — فعّل العضو واتأكد إن مدة منحه سارية الأول',
            );
          }
          m.emergencyDelegation = delegationGrant as unknown as Record<
            string,
            unknown
          >;
          delegationAction = 'emergency_delegation.granted';
        }
      }
      const row = await tx.save(m);
      await tx.save(
        tx.create(AuditLog, {
          actorId: user.id,
          actorName: actor?.fullName ?? null,
          action: delegate
            ? 'emergency_delegation.applied'
            : 'vendor_team.member_updated',
          resourceType: 'vendor_team_member',
          resourceId: row.id,
          resourceName: teamVendor.nameAr,
          details: {
            vendorId,
            actorKind: delegate
              ? 'emergency_delegate'
              : (delegatedManager?.kind ??
                (teamVendor.ownerId === user.id ? 'owner' : 'admin')),
            memberUserId: row.userId,
            nameAr: teamVendor.nameAr,
            before,
            ...(delegate
              ? {
                  delegationId: delegate.delegation.id,
                  delegationResourceIds: delegate.delegation.resourceIds,
                  delegationExpiresAt: delegate.delegation.expiresAt,
                }
              : {}),
            after: {
              role: row.role,
              permissions: [...(row.permissions ?? [])],
              status: row.status,
              permissionWindows: visibleTeamWindows(row),
              resourceScopes: row.resourceScopes ?? {},
              expiresAt: row.expiresAt ?? null,
              emergencyDelegation: normalizeEmergencyDelegation(
                row.emergencyDelegation,
              ),
            },
          },
        }),
      );
      if (delegationAction) {
        const d = normalizeEmergencyDelegation(row.emergencyDelegation);
        await tx.save(
          tx.create(AuditLog, {
            actorId: user.id,
            actorName: actor?.fullName ?? null,
            action: delegationAction,
            resourceType: 'vendor_team_member',
            resourceId: row.id,
            resourceName: teamVendor.nameAr,
            details: {
              vendorId,
              memberUserId: row.userId,
              delegationId: d?.id ?? null,
              grantedBy: d?.grantedBy ?? null,
              grantedAt: d?.grantedAt ?? null,
              expiresAt: d?.expiresAt ?? null,
              resourceIds: d?.resourceIds ?? [],
              revokedAt: d?.revokedAt ?? null,
              revokedBy: d?.revokedBy ?? null,
            },
          }),
        );
      }
      return row;
    });
    // Permission/role/status change: force the member's open
    // streams to reconnect+resync (retryable reason — the token
    // stays valid as a plain customer) BEFORE the notify signal,
    // so no vendor signal reaches the pre-change subscription.
    try {
      this.realtime?.closeUser(saved.userId, 'permissions-changed');
    } catch {
      /* */
    }
    const memberUser = await this.users.findOne({
      where: { id: saved.userId },
    });
    await this.notify(
      saved.userId,
      'team',
      'اتحدّثت صلاحياتك عند النشاط',
      delegate
        ? 'حدّث مفوَّض إدارة جدولة الطوارئ صلاحيات الجدولة ونطاق مواردك في النشاط.'
        : `حدّث صاحب النشاط دورك/صلاحياتك في فريقه (الدور: ${roleAr(saved.role)}، ${grantExpiryLabelAr(saved.expiresAt)}).`,
      {
        vendorId,
        teamMemberId: saved.id,
        actorId: user.id,
        eventId: `team-update-${crypto.randomUUID()}`,
      },
    );
    if ((delegate || delegatedManager) && teamVendor.ownerId !== user.id) {
      await this.notify(
        teamVendor.ownerId,
        'team',
        delegate ? 'المفوَّض عدّل صلاحيات جدولة' : 'مدير الفريق عدّل عضوًا',
        delegate
          ? `مفوَّض إدارة جدولة الطوارئ عدّل صلاحيات جدولة عضو في نشاط «${teamVendor.nameAr}» ضمن نطاق تفويضه.`
          : `مدير فريق مفوَّض عدّل دور/حالة/صلاحيات عضو في نشاط «${teamVendor.nameAr}» ضمن سقفه — راجع سجل التدقيق.`,
        {
          vendorId,
          teamMemberId: saved.id,
          actorId: user.id,
          eventId: `team-delegate-${crypto.randomUUID()}`,
        },
      );
    }
    if (delegatedManager && !delegate) {
      return this.teamMemberMinimalView(
        saved,
        memberUser?.fullName ?? null,
      );
    }
    const view = this.teamMemberView(
      saved,
      memberUser?.fullName ?? null,
      delegate ? null : (memberUser?.phone ?? null),
    );
    return delegate
      ? {
          ...view,
          permissions: view.permissions.filter((c: string) =>
            DELEGATED_SCHEDULING_PERMISSIONS.includes(c),
          ),
          effectivePermissions: view.effectivePermissions.filter((c: string) =>
            DELEGATED_SCHEDULING_PERMISSIONS.includes(c),
          ),
          // Coverage P2-10: scopes/windows of owner-set
          // non-scheduling grants stay hidden from the delegate.
          resourceScopes: Object.fromEntries(
            Object.entries(view.resourceScopes ?? {}).filter(([code]) =>
              DELEGATED_SCHEDULING_PERMISSIONS.includes(code),
            ),
          ),
          permissionWindows: (view.permissionWindows ?? []).filter(
            (w) =>
              ((w as { permissions?: string[] }).permissions ?? []).every(
                (c) => DELEGATED_SCHEDULING_PERMISSIONS.includes(c),
              ),
          ),
          emergencyDelegation: null,
        }
      : view;
  }
  async removeTeamMember(vendorId: string, memberId: string, user: AuthedUser) {
    // Authz decision 4: owner or delegated manager/granter at THIS
    // vendor; never himself (checked on the locked row below) and
    // never the activity owner (he has no team row).
    const removeActor = await this.teamActor(vendorId, user);
    const teamVendor = removeActor.vendor;
    if (
      removeActor.kind !== 'owner' &&
      removeActor.kind !== 'manager' &&
      removeActor.kind !== 'granter'
    )
      assertActivityOwnerOnly(teamVendor, user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1: team member removal (permission revoke)
    // Coverage P2-10: removal is a security-reducing revoke —
    // allowed during a freeze so a compromised member can be cut
    // off; grants/additions stay frozen.
    // R55: a non-UUID memberId must 404, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(memberId))
      throw new NotFoundException('عضو الفريق غير موجود');
    // نفس قفل النوافذ/التعديل: حذف متزامن مع إنشاء نافذة أو تعديل
    // صلاحيات يتسلسل معهما بدل سباق حفظ كيان كامل (§10).
    const actor = await this.users.findOne({ where: { id: user.id } });
    const m = await this.ds.transaction(async (tx) => {
      const row = await tx.findOne(VendorTeamMember, {
        where: { id: memberId, vendorId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row) throw new NotFoundException('عضو الفريق غير موجود');
      if (
        (removeActor.kind === 'manager' || removeActor.kind === 'granter') &&
        row.userId === user.id
      )
        throw new ForbiddenException(
          'ما تشيلش نفسك من الفريق بالإدارة المفوَّضة — ده لصاحب النشاط',
        );
      const beforeRemove = {
        role: row.role,
        permissions: [...(row.permissions ?? [])],
        status: row.status,
        permissionWindows: visibleTeamWindows(row),
      };
      // Team-extra P1-2: employee-scope option toggles die with the
      // membership — they used to survive removal and silently
      // re-grant (incl. sensitive codes) on a later re-invite.
      await tx.delete(OptionToggle, {
        scope: 'employee',
        vendorId,
        userId: row.userId,
      });
      // Courier affiliation unlink in the SAME transaction (was a
      // post-commit step a crash/race could skip or interleave).
      if (row.role === 'courier') {
        const courier = await tx.findOne(Courier, {
          where: { userId: row.userId },
          lock: { mode: 'pessimistic_write' },
        });
        if (courier?.companyId) {
          const company = await tx.findOne(DeliveryCompany, {
            where: { id: courier.companyId },
          });
          if (company?.vendorId === vendorId) {
            courier.companyId = null;
            courier.company = null;
            courier.affiliationSource = null;
            await tx.save(courier);
          }
        }
      }
      await tx.remove(row);
      await tx.save(
        tx.create(AuditLog, {
          actorId: user.id,
          actorName: actor?.fullName ?? null,
          action: 'vendor_team.member_removed',
          resourceType: 'vendor_team_member',
          resourceId: memberId,
          resourceName: teamVendor.nameAr,
          details: {
            vendorId,
            actorKind: removeActor.kind,
            memberUserId: row.userId,
            nameAr: teamVendor.nameAr,
            before: beforeRemove,
            after: null,
          },
        }),
      );
      return row;
    });
    try {
      this.realtime?.closeUser(m.userId, 'permissions-changed');
    } catch {
      /* */
    }
    // F32 (notifs-matrix): being removed from a vendor's team told the
    // member NOTHING — mirror of the add notification above.
    const _f32v = await this.vendors.findOne({ where: { id: vendorId } });
    // R4-D454 (train 22): removal is one event instance shared by the
    // member row, its mirror and the explicit owner row below.
    const removeEventId = `team-remove-${crypto.randomUUID()}`;
    await this.notify(
      m.userId,
      'team',
      'تمت إزالتك من فريق نشاط',
      `أزالك «${_f32v?.nameAr ?? 'صاحب النشاط'}» من فريق نشاطه`,
      {
        vendorId,
        merchantName: _f32v?.nameAr ?? null,
        teamMemberId: memberId,
        senderName: _f32v?.nameAr ?? 'صاحب النشاط',
        actorId: user.id,
        eventId: removeEventId,
      },
    );
    // R4-D418: الحذف قبل الإشعار قطع المرآة — صاحب النشاط يعرف
    // إزالة عضو فريقه صراحةً لو الفاعل أدمن/مدير موظف مش هو.
    if (
      _f32v?.ownerId &&
      _f32v.ownerId !== user.id &&
      _f32v.ownerId !== m.userId
    ) {
      const _rmUser = await this.users.findOne({ where: { id: m.userId } });
      await this.notify(
        _f32v.ownerId,
        'team',
        'اتشال عضو من فريق نشاطك',
        `اتشال «${_rmUser?.fullName ?? 'عضو الفريق'}» من فريق نشاط «${_f32v.nameAr}»`,
        {
          vendorId,
          merchantName: _f32v.nameAr,
          teamMemberId: memberId,
          actorId: user.id,
          eventId: removeEventId,
        },
      );
    }
    return { deleted: true };
  }

  // ---- vendor employee options (Ahmed 2026-12-15) ----
  /** Each vendor has his own options over his employees, scoped to
   *  his own work only: enable/disable a team-grantable option for
   *  his whole team (vendor scope) or one of his own employees
   *  (employee scope), permanently or for a duration with
   *  auto-revert. Same locks as team permission grants: activity
   *  owner only (an employee never grants, even with
   *  vendor_team.manage — Ahmed 2026-12-11), Tier-1 step-up on
   *  writes, frozen activity is read-only, team-grantable codes
   *  only. The platform owner's global/user toggles still veto
   *  above these (hierarchy global > vendor > employee). */
  private async employeeOptionTarget(
    vendorId: string,
    user: AuthedUser,
    memberId?: string | null,
  ) {
    const vendor = await this.vendorOrAdmin(vendorId, user);
    assertActivityOwnerOnly(vendor, user);
    if (!memberId) return { vendor, member: null as VendorTeamMember | null };
    if (!UUID_RE.test(memberId))
      throw new NotFoundException('عضو الفريق غير موجود');
    const member = await this.team.findOne({
      where: { id: memberId, vendorId },
    });
    if (!member) throw new NotFoundException('عضو الفريق غير موجود');
    return { vendor, member };
  }
  async listEmployeeOptions(vendorId: string, user: AuthedUser) {
    const vendor = await this.vendorOrAdmin(vendorId, user);
    assertActivityOwnerOnly(vendor, user);
    const rows = await listOptionToggles(this.ds, { vendorId });
    return rows.filter((r) => r.scope === 'vendor' || r.scope === 'employee');
  }
  async setEmployeeOption(
    vendorId: string,
    user: AuthedUser,
    dto: EmployeeOptionDto,
  ) {
    const { vendor, member } = await this.employeeOptionTarget(
      vendorId,
      user,
      dto.memberId,
    );
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    // Coverage P2-10: disabling an option is a revoke — allowed
    // during a freeze; enabling stays frozen.
    if (dto.enabled) assertActivityNotFrozen(vendor);
    const optionKey = dto.optionKey?.trim();
    if (!TEAM_GRANTABLE_PERMISSIONS.has(optionKey)) {
      throw new BadRequestException(
        `الخيار «${optionKey}» مش من صلاحيات جانب التاجر القابلة للمنح للموظفين`,
      );
    }
    // Sensitive money codes default OFF (reserved Ahmed policy):
    // enabling needs the owner's explicit confirmation flag, so a
    // stray/default UI state can never switch one on.
    // Team-extra P1-2: sensitive codes enable per-employee only —
    // a whole-team (vendor-scope) enable would reach future
    // joiners with no per-member confirmation. The read guard
    // (teamOptionEnabled) also ignores such rows if any exist.
    if (dto.enabled && !member && isTeamSensitivePermission(optionKey)) {
      throw new BadRequestException(
        `«${optionKey}» صلاحية حساسة — تفعيلها لكل موظف لوحده بتأكيد صريح، مش للفريق كله مرة واحدة`,
      );
    }
    if (
      dto.enabled &&
      isTeamSensitivePermission(optionKey) &&
      dto.confirmSensitive !== true
    ) {
      throw new BadRequestException(
        `«${optionKey}» صلاحية حساسة وموقوفة افتراضيًا — فعّلها بس بتأكيد صريح من صاحب النشاط`,
      );
    }
    let saved: Awaited<ReturnType<typeof setOptionToggle>>;
    try {
      saved = await setOptionToggle(this.ds, {
        optionKey,
        scope: member ? 'employee' : 'vendor',
        vendorId,
        userId: member?.userId ?? null,
        enabled: dto.enabled,
        durationMinutes: dto.durationMinutes ?? undefined,
        expiresAt: dto.expiresAt ?? undefined,
        actorId: user.id,
      });
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    if (member) {
      try {
        this.realtime?.closeUser(member.userId, 'permissions-changed');
      } catch {
        /* */
      }
      await this.notify(
        member.userId,
        'team',
        dto.enabled ? 'اتفعّل خيار عند النشاط' : 'اتعطّل خيار عند النشاط',
        `${dto.enabled ? 'فعّل' : 'عطّل'} صاحب النشاط خيار «${optionKey}» لحسابك في فريقه${saved.expiresAt ? ' لفترة مؤقتة' : ''}.`,
        {
          vendorId,
          teamMemberId: member.id,
          actorId: user.id,
          eventId: `employee-option-${crypto.randomUUID()}`,
        },
      );
    }
    return saved;
  }
  async clearEmployeeOption(
    vendorId: string,
    user: AuthedUser,
    q: { optionKey?: string; memberId?: string },
  ) {
    const { vendor, member } = await this.employeeOptionTarget(
      vendorId,
      user,
      q.memberId,
    );
    await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    // Clearing is a revoke — allowed during a freeze (P2-10).
    let cleared: Awaited<ReturnType<typeof clearOptionToggle>>;
    try {
      cleared = await clearOptionToggle(this.ds, {
        optionKey: q.optionKey,
        scope: member ? 'employee' : 'vendor',
        vendorId,
        userId: member?.userId ?? null,
        actorId: user.id,
      });
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    if (member && cleared.cleared) {
      try {
        this.realtime?.closeUser(member.userId, 'permissions-changed');
      } catch {
        /* */
      }
    }
    return cleared;
  }

  // ---------------- INTERNAL COMPANY TASKS (§27.9) ----------------
  /** Coverage P2-10: internal tasks go to platform staff only. */
  private async assertTaskAssignee(userId: string) {
    if (!UUID_RE.test(userId))
      throw new NotFoundException('المستخدم المُسند إليه غير موجود');
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) throw new NotFoundException('المستخدم المُسند إليه غير موجود');
    const staff =
      u.role === 'admin' ||
      (await this.hasPerm(
        { id: userId, role: u.role } as AuthedUser,
        'tasks.manage',
      )) ||
      !!(await this.employees.findOne({
        where: { userId, accountStatus: 'active' },
      }));
    if (!staff) {
      throw new BadRequestException(
        'المهمة الداخلية تُسند لفريق المنصة بس — المستخدم ده مش من الفريق',
      );
    }
  }
  async createTask(user: AuthedUser, dto: CreateTaskDto) {
    if (dto.assigneeId) await this.assertTaskAssignee(dto.assigneeId);
    if (dto.sourceId) {
      if (!UUID_RE.test(dto.sourceId))
        throw new NotFoundException('سجل المصدر غير موجود');
      const sourceRepo =
        dto.sourceType === 'complaint'
          ? this.tickets
          : dto.sourceType === 'order'
            ? this.orders
            : dto.sourceType === 'booking'
              ? this.bookings
              : null;
      if (sourceRepo) {
        const found = await sourceRepo.findOne({
          where: { id: dto.sourceId } as never,
        });
        if (!found) throw new NotFoundException('سجل المصدر غير موجود');
      }
    }
    const task = await this.tasks.save(
      this.tasks.create({
        sourceType: dto.sourceType as CompanyTask['sourceType'],
        sourceId: dto.sourceId,
        titleAr: dto.titleAr,
        description: dto.description,
        assigneeId: dto.assigneeId,
        priority: dto.priority ?? 'medium',
        dueDate: dto.dueDate ?? null,
        status: 'open',
        createdById: user.id,
      }),
    );
    if (dto.assigneeId) {
      await this.log(user.id, 'task.assigned', 'company_task', task.id, {
        assigneeId: dto.assigneeId,
      });
      // FINISH-LINE (notifications-audit): assigning an internal task
      // was audit-log-only — the assignee never learned he has a task.
      if (dto.assigneeId !== user.id) {
        const _tkCreator = await this.users.findOne({ where: { id: user.id } });
        await this.notify(
          dto.assigneeId,
          'task',
          'مهمة جديدة مسندة إليك',
          `أُسندت إليك مهمة «${dto.titleAr}»${dto.dueDate ? ` — مستحقة ${dto.dueDate}` : ''}`,
          { taskId: task.id, senderName: _tkCreator?.fullName ?? null },
        );
      }
    }
    return task;
  }
  async listTasks(user: AuthedUser) {
    if (await this.hasPerm(user, 'tasks.manage')) {
      const rows = await this.tasks.find({
        order: { createdAt: 'DESC' },
        take: 500,
      });
      // Full manager keeps manual text + stale marker.
      return fillRowsWithStaleMask(this.ds, 'company_tasks', rows, true);
    }
    const mine = await this.tasks.find({
      where: { assigneeId: user.id },
      order: { createdAt: 'DESC' },
      take: 500,
    });
    // i18n8 stale-rest: stale task twins masked for the assignee
    // (original + label) unless he authored the task himself.
    if (mine.length)
      return fillRowsWithStaleMask(
        this.ds,
        'company_tasks',
        mine,
        (t) => t.createdById === user.id,
      );
    throw new ForbiddenException('مفيش مهام مُسندة ليك');
  }
  async updateTask(id: string, user: AuthedUser, rawDto: UpdateTaskDto) {
    const dto = pickAllowed(rawDto, [
      'titleAr',
      'description',
      'assigneeId',
      'priority',
      'dueDate',
      'status',
    ]);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المهمة غير موجودة');
    const t = await this.tasks.findOne({ where: { id } });
    if (!t) throw new NotFoundException('المهمة غير موجودة');
    const staff = await this.hasPerm(user, 'tasks.manage');
    if (t.assigneeId !== user.id && !staff)
      throw new ForbiddenException(
        'تحديث المهمة دي للمُسند إليه أو فريق العمليات بس',
      );
    // Coverage P2-10: the assignee moves status (and notes);
    // title/priority/due date are staff fields.
    if (!staff) {
      for (const f of ['titleAr', 'priority', 'dueDate'] as const) {
        if (dto[f] !== undefined && dto[f] !== t[f]) {
          throw new ForbiddenException(
            'تعديل عنوان المهمة وأولويتها وموعدها لفريق العمليات بس — المُسند إليه يحدّث الحالة والملاحظات',
          );
        }
      }
    }
    // Gap ops C (2026-12-17): validate BEFORE mutating — the DTO's
    // @IsIn only guards HTTP callers; direct service callers stored
    // any status/priority string, reversed done/cancelled tasks,
    // and parked tasks on non-UUID / nonexistent assignees.
    if (dto.status) {
      if (!Object.prototype.hasOwnProperty.call(TASK_TRANSITIONS, dto.status)) {
        throw new BadRequestException(
          'حالة المهمة لازم تكون: مفتوحة، أو قيد التنفيذ، أو متوقفة، أو منجزة، أو ملغاة',
        );
      }
      if (dto.status !== t.status) {
        const terminal = t.status === 'done' || t.status === 'cancelled';
        const knownCurrent = Object.hasOwn(TASK_TRANSITIONS, t.status);
        // Terminal (or legacy-garbage) states come back only via a
        // staff reopen to 'open' — never by the assignee, and never
        // straight into another working/final state.
        const staffReopen =
          staff && dto.status === 'open' && (terminal || !knownCurrent);
        if (
          !staffReopen &&
          !(knownCurrent && TASK_TRANSITIONS[t.status].includes(dto.status))
        ) {
          throw new ConflictException(
            terminal
              ? 'المهمة دي منجزة أو ملغاة — إعادة فتحها لفريق العمليات بس، وترجع مفتوحة الأول'
              : `ماينفعش تنقل المهمة من «${t.status}» لـ«${dto.status}»`,
          );
        }
      }
    }
    if (
      dto.priority &&
      !['low', 'medium', 'high', 'urgent'].includes(dto.priority)
    ) {
      throw new BadRequestException(
        'أولوية المهمة لازم تكون: منخفضة، أو متوسطة، أو عالية، أو عاجلة',
      );
    }
    if (dto.assigneeId !== undefined) {
      if (!staff)
        throw new ForbiddenException('إعادة إسناد المهمة لفريق العمليات بس');
      if (dto.assigneeId !== null) {
        await this.assertTaskAssignee(dto.assigneeId);
      }
    }
    const oldAssignee = t.assigneeId;
    const beforeUpdatedAt = t.updatedAt;
    // Gap ops G: a moved due date / reopened task is a new overdue
    // episode — clear the escalation stamp so it can escalate again
    // (and a task pushed into the future never carries a stale one).
    if (
      (dto.dueDate !== undefined && dto.dueDate !== t.dueDate) ||
      (dto.status && dto.status !== t.status)
    ) {
      t.pendingEscalatedAt = null;
    }
    if (dto.status) t.status = dto.status;
    if (dto.priority) t.priority = dto.priority;
    if (dto.dueDate !== undefined) t.dueDate = dto.dueDate;
    if (dto.titleAr) t.titleAr = dto.titleAr;
    if (dto.description !== undefined) t.description = dto.description;
    if (dto.assigneeId !== undefined) {
      // null = unassign (column is nullable; entity type omits null).
      t.assigneeId = dto.assigneeId as string | undefined;
    }
    // Coverage P2-10: CAS on updatedAt — a concurrent edit wins
    // loudly instead of being silently overwritten.
    const cas = await this.tasks.update(
      { id: t.id, updatedAt: beforeUpdatedAt } as never,
      {
        status: t.status,
        priority: t.priority,
        dueDate: t.dueDate,
        titleAr: t.titleAr,
        description: t.description,
        assigneeId: t.assigneeId ?? null,
        pendingEscalatedAt: t.pendingEscalatedAt,
      } as QueryDeepPartialEntity<CompanyTask>,
    );
    if (!cas.affected) {
      throw new ConflictException(
        'المهمة اتعدّلت في نفس اللحظة — حدّث الصفحة وراجع أحدث نسخة',
      );
    }
    const saved = (await this.tasks.findOne({ where: { id: t.id } })) ?? t;
    if (dto.assigneeId !== undefined && dto.assigneeId !== oldAssignee) {
      await this.log(user.id, 'task.assigned', 'company_task', id, {
        assigneeId: dto.assigneeId,
      });
      // FINISH-LINE (notifications-audit): re-assigning a task was
      // audit-log-only too — the new assignee never learned it is his.
      if (dto.assigneeId && dto.assigneeId !== user.id) {
        const _tkReassigner = await this.users.findOne({
          where: { id: user.id },
        });
        await this.notify(
          dto.assigneeId,
          'task',
          'مهمة مسندة إليك',
          `أُسندت إليك مهمة «${t.titleAr}»${t.dueDate ? ` — مستحقة ${t.dueDate}` : ''}`,
          { taskId: t.id, senderName: _tkReassigner?.fullName ?? null },
        );
      }
    }
    return saved;
  }

  // ---------------- PENDING ESCALATION (gap ops G, 2026-12-17) ----------------
  /** Pending items used to sit forever with only their creation
   *  bell: a vendor join, a free ad, a ticket, a team invitation
   *  and an overdue task had no escalation/reminder at all. This
   *  sweep (interval task in main.ts, 6h; manual POST
   *  /ops/escalate-pending) reminds the actor who can move each
   *  stale pending row, exactly once per pending episode:
   *   - vendor join 'pending' ≥24h            -> admins
   *   - free ad 'pending' ≥24h (paid ads already escalate via the
   *     receipt sweep)                        -> admins
   *   - ticket 'new' ≥24h, or any open ticket untouched ≥48h
   *                                           -> assignee, else admins
   *   - team invitation 'pending' ≥72h        -> invitee
   *   - task dueDate before today, still open -> assignee, else admins
   *  Exactly-once = the receipt-escalation pattern: CAS claim
   *  (still-pending + pendingEscalatedAt IS NULL) BEFORE any bell,
   *  stamp released on notify failure so the next run retries, one
   *  poison row never silences the rest, bounded oldest-first
   *  batches. Concurrent runs (timer + manual + replicas) claim
   *  disjoint rows. Re-entry into pending clears the stamp at the
   *  transition (ticket reopen, task re-date/reopen). */
  async escalatePendingOps(now: Date = new Date()): Promise<{
    escalated: number;
    errors: number;
    byKind: Record<string, number>;
  }> {
    const H = 3600_000;
    const cutoff24 = new Date(now.getTime() - 24 * H);
    const cutoff48 = new Date(now.getTime() - 48 * H);
    const cutoff72 = new Date(now.getTime() - 72 * H);
    const today = dayStr(now)!;
    let escalated = 0;
    let errors = 0;
    const byKind: Record<string, number> = {};
    const claimAndNotify = async <T extends { id: string }>(
      kind: string,
      repo: Repository<T>,
      row: T,
      criteria: Record<string, unknown>,
      notify: () => Promise<void>,
      auditDetails: Record<string, unknown> = {},
    ) => {
      const claimAt = new Date();
      const claim = await repo.update(
        {
          id: row.id,
          ...criteria,
          pendingEscalatedAt: IsNull(),
        } as unknown as FindOptionsWhere<T>,
        { pendingEscalatedAt: claimAt } as unknown as QueryDeepPartialEntity<T>,
      );
      if (!claim.affected) return;
      try {
        await notify();
        // System action: no actorId (same rule as receipt.escalated).
        await this.audit.save(
          this.audit.create({
            action: 'pending.escalated',
            resourceType: kind,
            resourceId: row.id,
            details: auditDetails,
          }),
        );
        escalated++;
        byKind[kind] = (byKind[kind] ?? 0) + 1;
      } catch (e) {
        errors++;
        console.error(
          `[pending-escalation] ${kind} ${row.id} failed:`,
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
        // Coverage P2-11: do NOT release the stamp — recipients
        // already notified would get duplicate bells on retry.
        // A missed reminder beats duplicate escalation bells;
        // the failure is logged above for ops.
      }
    };
    const section = async (fn: () => Promise<void>) => {
      try {
        await fn();
      } catch (e) {
        errors++;
        console.error(
          '[pending-escalation] section failed:',
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
      }
    };

    // 1) Vendor join requests waiting on the owner.
    await section(async () => {
      const rows = await this.vendors.find({
        where: {
          status: 'pending',
          pendingEscalatedAt: IsNull(),
          createdAt: LessThan(cutoff24),
        },
        order: { createdAt: 'ASC' },
        take: 200,
      });
      for (const v of rows) {
        await claimAndNotify(
          'vendor_join',
          this.vendors,
          v,
          { status: 'pending' },
          () =>
            this.notifyAdmins(
              'vendor',
              'طلب انضمام نشاط متأخر — تصعيد',
              `طلب انضمام نشاط «${v.nameAr}» بقاله أكتر من يوم بانتظار الاعتماد — راجعه ووافق عليه أو ارفضه`,
              {
                vendorId: v.id,
                merchantName: v.nameAr,
                actionKind: 'vendor_approval',
              },
            ),
          { vendorId: v.id, nameAr: v.nameAr },
        );
      }
    });

    // 2) Free ads waiting on review (price 0: estate/cars listings;
    //    paid ads carry a receipt and escalate through that sweep).
    // Coverage P2-11: price filter in the query, not after take —
    // 200 paid ads used to starve every free ad behind them.
    await section(async () => {
      const rows = await this.ads.find({
        where: {
          status: 'pending',
          price: 0,
          pendingEscalatedAt: IsNull(),
          createdAt: LessThan(cutoff24),
        } as never,
        order: { createdAt: 'ASC' },
        take: 200,
      });
      for (const a of rows) {
        await claimAndNotify(
          'free_ad',
          this.ads,
          a,
          { status: 'pending' },
          () =>
            this.notifyAdmins(
              'ad',
              'إعلان مجاني متأخر — تصعيد',
              `الإعلان المجاني «${a.titleAr}» بقاله أكتر من يوم بانتظار الموافقة — راجعه ووافق عليه أو ارفضه`,
              { adId: a.id, vendorId: a.vendorId, actionKind: 'ad_review' },
            ),
          { adId: a.id, vendorId: a.vendorId, titleAr: a.titleAr },
        );
      }
    });

    // 3) Tickets: unanswered 'new' ≥24h, or open + untouched ≥48h.
    // Coverage P2-11: stale criteria in the query (two bounded
    // queries), not filter-after-take starvation.
    await section(async () => {
      const fresh = await this.tickets.find({
        where: {
          status: 'new',
          pendingEscalatedAt: IsNull(),
          createdAt: LessThan(cutoff24),
        },
        order: { createdAt: 'ASC' },
        take: 200,
      });
      const untouched = await this.tickets.find({
        where: {
          status: In(['under_review', 'in_progress', 'waiting_customer']),
          pendingEscalatedAt: IsNull(),
          updatedAt: LessThan(cutoff48),
        } as never,
        order: { updatedAt: 'ASC' } as never,
        take: 200,
      });
      const rows = [...fresh, ...untouched];
      for (const t of rows) {
        await claimAndNotify(
          'ticket',
          this.tickets,
          t,
          { status: t.status },
          async () => {
            const body = `التذكرة ${t.ticketNumber} «${t.subject}» معلّقة من غير حركة — راجعها ورد عليها`;
            if (t.assigneeId) {
              await this.notify(
                t.assigneeId,
                'ticket',
                'تذكرة معلّقة — تذكير',
                body,
                {
                  ticketId: t.id,
                  ticketNumber: t.ticketNumber,
                  actionKind: 'ticket_review',
                },
              );
            } else {
              await this.notifyAdmins('ticket', 'تذكرة معلّقة — تصعيد', body, {
                ticketId: t.id,
                ticketNumber: t.ticketNumber,
                actionKind: 'ticket_review',
              });
            }
          },
          {
            ticketId: t.id,
            ticketNumber: t.ticketNumber,
            status: t.status,
            assigneeId: t.assigneeId ?? null,
          },
        );
      }
    });

    // 4) Team invitations waiting on the invitee.
    await section(async () => {
      const invitations = this.ds.getRepository(VendorTeamInvitation);
      const rows = await invitations.find({
        where: {
          status: 'pending',
          pendingEscalatedAt: IsNull(),
          createdAt: LessThan(cutoff72),
        },
        order: { createdAt: 'ASC' },
        take: 200,
      });
      for (const inv of rows) {
        const vendor = await this.vendors.findOne({
          where: { id: inv.vendorId },
        });
        await claimAndNotify(
          'team_invitation',
          invitations,
          inv,
          { status: 'pending' },
          () =>
            this.notify(
              inv.inviteeUserId,
              'team_invitation',
              'دعوة انضمام لسه معلّقة — تذكير',
              `دعوة نشاط «${vendor?.nameAr ?? 'نشاط'}» للانضمام لفريقه لسه مستنية ردك — اقبلها أو ارفضها من حسابك`,
              {
                invitationId: inv.id,
                vendorId: inv.vendorId,
                merchantName: vendor?.nameAr ?? null,
                senderName: vendor?.nameAr ?? null,
              },
            ),
          {
            invitationId: inv.id,
            vendorId: inv.vendorId,
            inviteeUserId: inv.inviteeUserId,
          },
        );
      }
    });

    // 5) Overdue internal tasks.
    await section(async () => {
      const rows = await this.tasks.find({
        where: {
          status: In(['open', 'in_progress', 'blocked']),
          pendingEscalatedAt: IsNull(),
          dueDate: LessThan(today),
        },
        order: { createdAt: 'ASC' },
        take: 200,
      });
      for (const task of rows) {
        await claimAndNotify(
          'company_task',
          this.tasks,
          task,
          { status: task.status, dueDate: task.dueDate },
          async () => {
            const body = `المهمة «${task.titleAr}» كان موعدها ${task.dueDate} ولسه ما خلصتش — كمّلها أو حدّث حالتها`;
            if (task.assigneeId) {
              await this.notify(
                task.assigneeId,
                'task',
                'مهمة فات موعدها — تذكير',
                body,
                { taskId: task.id },
              );
            } else {
              await this.notifyAdmins(
                'task',
                'مهمة فات موعدها من غير مُسند — تصعيد',
                body,
                { taskId: task.id },
              );
            }
          },
          {
            taskId: task.id,
            titleAr: task.titleAr,
            dueDate: task.dueDate,
            assigneeId: task.assigneeId ?? null,
          },
        );
      }
    });

    return { escalated, errors, byKind };
  }

  // ---------------- OPERATIONS CENTER (§27.11) ----------------
  async opsCenter() {
    const lateCutoff = new Date(Date.now() - 60 * 60 * 1000);
    // Coverage P2-11: bounded queries with the stale criteria in
    // SQL; counts come from count() so bounding the lists does
    // not shrink the reported totals.
    const lateWhere = {
      status: In(['confirmed', 'preparing', 'on_way']),
      createdAt: LessThan(lateCutoff),
    };
    const late = await this.orders.find({
      where: lateWhere as never,
      order: { createdAt: 'ASC' },
      take: 200,
    });
    const lateCount = await this.orders.count({ where: lateWhere as never });
    const openTicketWhere = {
      status: In(['new', 'under_review', 'in_progress', 'waiting_customer']),
    };
    const openTicketsAll = await this.tickets.find({
      where: openTicketWhere,
      order: { createdAt: 'ASC' },
      take: 500,
    });
    const openTicketCount = await this.tickets.count({
      where: openTicketWhere,
    });
    // Priority is a word, not a number — DESC sorted 'urgent'
    // below 'medium' alphabetically. Order explicitly.
    const PRIO: Record<string, number> = {
      urgent: 0,
      high: 1,
      medium: 2,
      low: 3,
    };
    const openTickets = [...openTicketsAll].sort(
      (a, b) =>
        (PRIO[a.priority] ?? 2) - (PRIO[b.priority] ?? 2) ||
        +new Date(a.createdAt) - +new Date(b.createdAt),
    );
    const couriers = await this.couriers.find({ take: 2000 });
    const activeDeliveries = await this.deliveries.find({
      where: { status: In(['accepted', 'picked_up', 'on_way']) },
      take: 2000,
    });
    const busyCourierIds = new Set(activeDeliveries.map((d) => d.courierId));
    const courierStatus = {
      total: couriers.length,
      approved: couriers.filter((c) => c.status === 'approved').length,
      // D5: same single truth as the team list — a courier with an active
      // delivery is busy; a delivery-driven stale 'busy' flag with no
      // active delivery counts as available (manual off-duty never heals).
      available: couriers.filter(
        (c) =>
          c.status === 'approved' &&
          !busyCourierIds.has(c.id) &&
          (c.availability === 'available' ||
            (c.availability === 'busy' && c.availabilitySource !== 'manual')),
      ).length,
      busy: couriers.filter((c) => busyCourierIds.has(c.id)).length,
      pendingApproval: couriers.filter((c) => c.status === 'pending_approval')
        .length,
      busyCouriers: couriers
        .filter((c) => busyCourierIds.has(c.id))
        .map((c) => ({
          courierId: c.id,
          userId: c.userId,
          activeDeliveryIds: activeDeliveries
            .filter((d) => d.courierId === c.id)
            .map((d) => d.id),
        })),
    };
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const staleWhere = {
      status: 'awaiting_payment_confirmation',
      createdAt: LessThan(dayAgo),
    };
    const staleBookings = await this.bookings.find({
      where: staleWhere as never,
      order: { createdAt: 'ASC' },
      take: 200,
    });
    const staleCount = await this.bookings.count({
      where: staleWhere as never,
    });
    // Fix round 6, I3 — heal a blank stored endTime here too (same rule as
    // presentBooking: startTime + duration), so the ops-center list never
    // renders «—».
    const staleRes = staleBookings.length
      ? await this.resources.find({
          where: [
            ...new Set(
              staleBookings
                .map((b) => b.resourceId)
                .filter((x): x is string => !!x),
            ),
          ].map((id) => ({ id })),
        })
      : [];
    const staleResById = new Map(staleRes.map((r) => [r.id, r]));
    // Fix round 15 (B-01 — same pattern as the round-14 B6 audit
    // resourceName fix): the center returns ENRICHED shapes, not bare
    // ids — the customer/merchant/activity names resolved server-side
    // from the related rows, so the frontend never needs a mirror
    // lookup (or a «غير معروف» fallback) to render a person line.
    const orderUserIds = [...new Set(late.map((o) => o.userId))];
    const orderVendorIds = [...new Set(late.map((o) => o.vendorId))];
    const ticketUserIds = [...new Set(openTickets.map((t) => t.createdById))];
    const staleUserIds = [...new Set(staleBookings.map((b) => b.userId))];
    const staleVendorIds = [...new Set(staleRes.map((r) => r.vendorId))];
    const busyCourierUserIds = [
      ...new Set(
        couriers.filter((c) => busyCourierIds.has(c.id)).map((c) => c.userId),
      ),
    ];
    const allUserIds = [
      ...new Set([
        ...orderUserIds,
        ...ticketUserIds,
        ...staleUserIds,
        ...busyCourierUserIds,
      ]),
    ];
    const allVendorIds = [...new Set([...orderVendorIds, ...staleVendorIds])];
    const ocUsers = allUserIds.length
      ? await this.users.find({ where: allUserIds.map((id) => ({ id })) })
      : [];
    const ocVendors = allVendorIds.length
      ? await this.vendors.find({
          where: allVendorIds
            .filter((x): x is string => !!x)
            .map((id) => ({ id })),
        })
      : [];
    const ocUserName = new Map(ocUsers.map((u) => [u.id, u.fullName]));
    const ocVendorName = new Map(ocVendors.map((v) => [v.id, v.nameAr]));
    return {
      generatedAt: new Date().toISOString(),
      lateOrders: {
        count: lateCount,
        orders: late.map((o) => ({
          id: o.id,
          orderNumber: o.orderNumber,
          status: o.status,
          createdAt: o.createdAt,
          customerId: o.userId,
          customerName: ocUserName.get(o.userId) ?? null,
          merchantName: ocVendorName.get(o.vendorId ?? '') ?? null,
          vendorId: o.vendorId,
        })),
      },
      openIssues: {
        count: openTicketCount,
        tickets: openTickets.slice(0, 10).map((t) => ({
          id: t.id,
          ticketNumber: t.ticketNumber,
          priority: t.priority,
          status: t.status,
          subject: t.subject,
          customerId: t.createdById,
          customerName: ocUserName.get(t.createdById) ?? null,
        })),
      },
      courierStatus: {
        ...courierStatus,
        busyCouriers: courierStatus.busyCouriers.map((bc) => ({
          ...bc,
          courierName: ocUserName.get(bc.userId) ?? null,
        })),
      },
      bookingsNeedingIntervention: {
        count: staleCount,
        bookings: staleBookings.map((b) => {
          const r = b.resourceId ? staleResById.get(b.resourceId) : undefined;
          const dur =
            r?.type === 'doctor'
              ? (r?.workingHours?.slotMinutes ?? 30)
              : (b.hoursCount || 1) * 60;
          return {
            id: b.id,
            bookingNumber: b.bookingNumber,
            date: b.date,
            startTime: b.startTime,
            endTime:
              b.endTime || (b.startTime ? addMinutes(b.startTime, dur) : null),
            createdAt: b.createdAt,
            customerId: b.userId,
            customerName: ocUserName.get(b.userId) ?? null,
            merchantName: r ? (ocVendorName.get(r.vendorId) ?? null) : null,
            vendorId: r?.vendorId ?? null,
            activityName: r?.nameAr ?? null,
            resourceId: b.resourceId ?? null,
          };
        }),
      },
    };
  }

  // ---------------- ADS & SPONSORSHIP (§14) ----------------
  // ملاحظة (أحمد 2026-12-09 «شيلها من الكود»): رسم نشر إعلان العقارات
  // (AppConfig `estate_listing_fee`) اتشال خالص من الكود — إعلانات
  // العقارات بتنشر تحت نموذج اشتراك/عمولة التاجر العادي، من غير أي رسم
  // لكل إعلان. اللي فضل زي ما هو: باقة الإعلانات D-05 (200 جنيه شهري —
  // باقة واحدة، أحمد 2026-12-09) للإعلانات غير العقارية، والحملات
  // المموّلة (باقة + مدة + اعتماد المالك)، وبوابة الدفع D-05 في reviewAd
  // (معفية منها العقارات).
  /** True iff this ad is a real-estate listing: its section is the
   *  real-estate category, or its type is one of the estate form's
   *  five types. */
  private async isEstateListing(dto: {
    targetSectionId?: string | null;
    adType?: string | null;
  }): Promise<boolean> {
    if (dto.adType && ESTATE_AD_TYPES.includes(dto.adType)) return true;
    if (dto.targetSectionId) {
      const cat = await this.categories.findOne({
        where: { slug: 'real-estate' },
      });
      if (cat && dto.targetSectionId === cat.id) return true;
    }
    return false;
  }
  /** إعلان بيع بلا رسم نشر (أحمد 2026-12-09 — تقسيم السيارات):
   *  عقارات (isEstateListing) + بيع سيارات مستعملة/جديدة — تواصل
   *  بس، بلا رسم لكل إعلان زي العقارات (معفية من باقة D-05) تحت
   *  اشتراك التاجر — التواصل مجاني للعميل. القاعدة: بتاجر — نوع
   *  نشاطه مستعملة/جديدة (وقسم الإعلان السيارات أو بلا قسم)؛ بلا
   *  تاجر (إعلان مقيم) — نوع بيع سيارات أو قسم السيارات. تاجر
   *  تأجير/ورشة أو قسم تاني = مش معفي (D-05 عادي). */
  private async isFreeListing(dto: {
    targetSectionId?: string | null;
    adType?: string | null;
    vendorId?: string | null;
    kind?: string | null;
  }): Promise<boolean> {
    // adv5 classifieds P1-1: the exemption is for LISTINGS only. A
    // sponsored campaign that named itself «شقة للبيع» / «سيارات
    // ومركبات» used to get the 200 EGP package free. And the type
    // alone is not enough: it must be bound to the estate/cars/
    // classifieds section or to a vendor of that section (or the
    // merged resident activity) — a restaurant listing typed
    // «شقة للبيع» into the restaurants section pays like any ad.
    if (dto.kind != null && dto.kind !== 'listing') return false;
    if (await this.isEstateListing(dto)) {
      const cats = await this.categories.find({});
      const bySlug = new Map(cats.map((c) => [c.slug, c.id]));
      const estateIds = new Set(
        [bySlug.get('real-estate'), bySlug.get('classifieds')].filter(Boolean),
      );
      if (dto.targetSectionId && estateIds.has(dto.targetSectionId))
        return true;
      if (!dto.vendorId) return !dto.targetSectionId;
      const v = await this.vendors.findOne({ where: { id: dto.vendorId } });
      if (!v) return false;
      if (v.nameAr === 'الإعلانات المبوبة') return true;
      return !!v.categoryId && estateIds.has(v.categoryId);
    }
    const carsCat = await this.categories.findOne({ where: { slug: 'cars' } });
    if (dto.vendorId) {
      const v = await this.vendors.findOne({ where: { id: dto.vendorId } });
      if (v && carsCat && v.categoryId === carsCat.id) {
        // تاجر قسم سيارات فعلًا: نوعه هو اللي يقرر — مستعملة/جديدة
        // بلا رسم (بلا نوع قديم = مستعملة)، تأجير/ورشة مش معفية.
        const kind = v.carsKind ?? 'used';
        if (kind !== 'used' && kind !== 'new') return false;
        if (dto.adType === NEW_CAR_AD_TYPE && kind !== 'new') return false;
        return !dto.targetSectionId || dto.targetSectionId === carsCat.id;
      }
      // تاجر قسم تاني — منهم نشاط «الإعلانات المبوبة» المشترك اللي
      // بتتسجّل تحته قوائم الأهالي بلا تاجر (carsKind null): نوعه مش
      // سيارات أصلًا، فبنقع على إشارتي النوع/القسم تحت بدل ما نرجّع
      // false على طول (كان بيكسّر اعتماد إعلانات المستعملة/الجديدة
      // في reviewAd رغم إن إنشاءها اتعامل مجاني).
      // صف التاجر مش موجود (اتمسح): نفس الوقوع تحت.
    }
    // Classifieds-extra P1-1+P1-2 (معًا): الوقوع على النوع/القسم
    // للمقيم/النشاط المدمج/تاجر قسم آخر يشمل المستعملة فقط —
    // «سيارات جديدة» مجانية فقط تحت نشاط سيارات جديدة مفعَّل
    // (الفرع فوق)، وإلا فهي مدفوعة/ممنوعة عند الإنشاء، فلا يفتح
    // إصلاح الظهور نشرًا مجانيًا غير محدود للجديدة.
    if (dto.adType === USED_CAR_AD_TYPE) {
      // Same binding as estate: target cars/classifieds, a cars
      // vendor (handled above), the merged activity, or no vendor.
      const classifiedsCat = await this.categories.findOne({
        where: { slug: 'classifieds' },
      });
      if (
        dto.targetSectionId &&
        dto.targetSectionId !== carsCat?.id &&
        dto.targetSectionId !== classifiedsCat?.id
      ) {
        // Target is another section: only a cars/merged vendor saves it.
        if (!dto.vendorId) return false;
        const v = await this.vendors.findOne({
          where: { id: dto.vendorId },
        });
        if (!v) return false;
        if (v.nameAr === 'الإعلانات المبوبة') return true;
        return !!carsCat && v.categoryId === carsCat.id;
      }
      if (dto.vendorId) {
        const v = await this.vendors.findOne({
          where: { id: dto.vendorId },
        });
        if (
          v &&
          v.nameAr !== 'الإعلانات المبوبة' &&
          carsCat &&
          v.categoryId !== carsCat.id &&
          dto.targetSectionId !== carsCat.id &&
          dto.targetSectionId !== classifiedsCat?.id
        )
          return false;
      }
      return true;
    }
    if (
      dto.targetSectionId &&
      carsCat &&
      dto.targetSectionId === carsCat.id &&
      dto.adType !== NEW_CAR_AD_TYPE
    )
      return true;
    return false;
  }
  /** Coverage P1-6: merged classifieds identity is name AND the
   *  classifieds category — a same-named vendor in another
   *  section inherits no exemption. */
  private async isMergedAdsActivity(
    v: Vendor | null | undefined,
  ): Promise<boolean> {
    if (!v || (v.nameAr ?? '').trim() !== 'الإعلانات المبوبة') return false;
    const cat = await this.categories.findOne({
      where: { slug: 'classifieds' },
    });
    return !!cat && v.categoryId === cat.id;
  }
  /** هل صلاحيات هذا النشاط مفعّلة الآن (معتمَد + تفعيل شغال)؟ */
  private vendorPowersOn(v: Vendor): boolean {
    return (
      v.status === 'approved' &&
      activationPowersOn(
        v.activationState,
        v.trialEndsAt,
        dayStr(new Date())!,
        v.status,
        normalizePendingTerms(v.pendingTerms),
      )
    );
  }
  /** Classifieds-extra P1-1: نفس منطق «مجاني» في الإنشاء/الاعتماد/
   *  التقديم — دالة واحدة على صف النشاط المحمَّل: تاجر سيارات
   *  مستعملة/جديدة يقرر بنوعه، وغيره (المدمج/قسم آخر/مفقود) يقع
   *  على إشارتي النوع/القسم للمستعملة والعقارات. */
  private isFreeAdWithVendor(
    a: {
      adType?: string | null;
      targetSectionId?: string | null;
      price?: number | string | null;
      kind?: string | null;
    },
    v: Vendor | null | undefined,
    estateCatId?: string | null,
    carsCatId?: string | null,
    classifiedsCatId?: string | null,
  ): boolean {
    // adv5 P1-1: campaigns never ride the listing exemption, in
    // serving either — a legacy free campaign stops serving until
    // paid/approved as a campaign.
    if (a.kind != null && a.kind !== 'listing') return false;
    const estateBound =
      (estateCatId != null && a.targetSectionId === estateCatId) ||
      (classifiedsCatId != null && a.targetSectionId === classifiedsCatId) ||
      (v != null &&
        (v.nameAr === 'الإعلانات المبوبة' ||
          (estateCatId != null && v.categoryId === estateCatId) ||
          (classifiedsCatId != null && v.categoryId === classifiedsCatId)));
    if (
      a.adType != null &&
      ESTATE_AD_TYPES.includes(a.adType) &&
      (estateBound || (!a.targetSectionId && !v))
    )
      return true;
    if (estateCatId != null && a.targetSectionId === estateCatId) return true;
    if (v && carsCatId && v.categoryId === carsCatId) {
      const kind = v.carsKind ?? 'used';
      if (kind !== 'used' && kind !== 'new') return false;
      // نشاط مستعملة لا يمنح إعفاء «جديدة» والعكس مسموح تاريخيًا
      // لنشاط الجديدة (يبيع مستعملة أيضًا) — الجديد لغير نشاط
      // الجديدة ليس مجانيًا.
      if (a.adType === NEW_CAR_AD_TYPE && kind !== 'new') return false;
      return !a.targetSectionId || a.targetSectionId === carsCatId;
    }
    if (a.adType === USED_CAR_AD_TYPE) {
      const bound =
        (carsCatId != null && a.targetSectionId === carsCatId) ||
        (classifiedsCatId != null && a.targetSectionId === classifiedsCatId) ||
        !a.targetSectionId ||
        (v != null &&
          (v.nameAr === 'الإعلانات المبوبة' ||
            (carsCatId != null && v.categoryId === carsCatId)));
      // A non-cars vendor targeting his own section with a used-car
      // type name is not a car listing.
      if (
        v &&
        v.nameAr !== 'الإعلانات المبوبة' &&
        carsCatId &&
        v.categoryId !== carsCatId &&
        a.targetSectionId &&
        a.targetSectionId !== carsCatId &&
        a.targetSectionId !== classifiedsCatId
      )
        return false;
      return bound;
    }
    if (
      carsCatId != null &&
      a.targetSectionId === carsCatId &&
      a.adType !== NEW_CAR_AD_TYPE
    )
      return true;
    return false;
  }
  /** شرط «منشور الآن» الواحد (P1-6 + P2-3): معتمَد + فترة حالية
   *  محدودة + مجاني/مدفوع مؤكد + نشاطه (غير المدمج) معتمَد غير
   *  مجمّد + قسم الهدف وقسم النشاط مفعّلان (لا حكومي/أخبار) +
   *  canAds للمعلن شغالة والمعلن موجود. القوائم تستخدم نسخة
   *  مجمّعة بنفس القواعد؛ والمفرد/الرد/النقر يستخدمون هذه. */
  private async isAdCurrentlyServing(a: AdCampaign): Promise<boolean> {
    const today = dayStr(new Date())!;
    const start = a.startsAt ? dayStr(a.startsAt) : null;
    const end = a.endsAt ? dayStr(a.endsAt) : null;
    if (a.status !== 'approved' || !start || !end) return false;
    if (start > today || end < today) return false;
    const v = a.vendorId
      ? await this.vendors?.findOne({ where: { id: a.vendorId } })
      : null;
    if (a.vendorId && !v) return false;
    const cats = this.categories?.find ? await this.categories.find({}) : [];
    const catById = new Map(cats.map((c) => [c.id, c]));
    const estateCat = cats.find((c) => c.slug === 'real-estate');
    const carsCat = cats.find((c) => c.slug === 'cars');
    const classifiedsCat = cats.find((c) => c.slug === 'classifieds');
    const paidConfirmed =
      a.paidAmount != null &&
      Number(a.paidAmount) > 0 &&
      (a.paymentStatus === 'verified' || a.paymentStatus === 'paid');
    const free =
      this.isFreeAdWithVendor(
        a,
        v,
        estateCat?.id,
        carsCat?.id,
        classifiedsCat?.id,
      ) ||
      // adv5 P1-1: price 0 alone never frees a campaign.
      (a.kind === 'listing' &&
        Number(a.price) === 0 &&
        a.adType !== NEW_CAR_AD_TYPE);
    if (!free && !paidConfirmed) return false;
    // Coverage P2-12: fail closed when categories cannot be read
    // (empty table = broken seed, not "everything active").
    if (!cats.length) return false;
    {
      const target = a.targetSectionId
        ? catById.get(a.targetSectionId)
        : undefined;
      if (a.targetSectionId && (!target || target.isActive === false))
        return false;
      if (target && ['government', 'news'].includes(target.slug)) return false;
      const vendorCat = v?.categoryId ? catById.get(v.categoryId) : undefined;
      if (v?.categoryId && (!vendorCat || vendorCat.isActive === false))
        return false;
      if (vendorCat && ['government', 'news'].includes(vendorCat.slug))
        return false;
    }
    const merged =
      !!v &&
      (v.nameAr ?? '').trim() === 'الإعلانات المبوبة' &&
      catById.get(v.categoryId ?? '')?.slug === 'classifieds';
    if (v && !merged) {
      if (v.status !== 'approved' || isActivityFrozen(v)) return false;
      if (!this.vendorPowersOn(v)) return false;
    }
    if (a.createdById && this.users?.findOne) {
      const creator = await this.users.findOne({
        where: { id: a.createdById },
      });
      if (!creator) return false;
      if (!userToggleAllowed(creator.canAds, creator.canAdsExpiresAt))
        return false;
    }
    return true;
  }
  /** Classifieds-extra P1-2: إعلان «سيارات جديدة» (قائمة) لا
   *  يُنشأ إلا تحت نشاط سيارات جديدة مفعَّل يملكه المعلن أو
   *  فريقه بمنح ads.create — المقيم يُوجَّه لطلب تاجر بالخطوات. */
  private async assertNewCarListingAllowed(
    user: AuthedUser,
    vendorId?: string | null,
  ): Promise<void> {
    if (user.role === 'admin') return;
    const carsCat = await this.categories.findOne({
      where: { slug: 'cars' },
    });
    const v =
      vendorId && UUID_RE.test(vendorId)
        ? await this.vendors.findOne({ where: { id: vendorId } })
        : null;
    let allowed = false;
    if (
      v &&
      carsCat &&
      !(await this.isMergedAdsActivity(v)) &&
      v.categoryId === carsCat.id &&
      v.carsKind === 'new' &&
      this.vendorPowersOn(v) &&
      !isActivityFrozen(v)
    ) {
      if (v.ownerId === user.id) allowed = true;
      else {
        const teamRow = await this.team.findOne({
          where: { vendorId: v.id, userId: user.id },
        });
        allowed =
          (await teamRowGrantsWithToggles(this.ds, teamRow, 'ads.create')) ||
          (await scopedStaffMayAccessVendor(this.ds, user, v.id, 'ads.create'));
      }
    }
    if (!allowed) {
      throw new ForbiddenException({
        error: 'NEW_CAR_VENDOR_REQUIRED',
        message:
          'إعلانات السيارات الجديدة للتجار أصحاب نشاط سيارات جديدة مفعَّل بس — فعّل صلاحيات التاجر الأول. الخطوات: ' +
          FREE_LISTINGS_LIMIT_STEPS_AR.map((x, i) => `${i + 1}) ${x}`).join(
            ' ',
          ),
        steps: FREE_LISTINGS_LIMIT_STEPS_AR,
      });
    }
  }
  /** قاعدة أحمد 2026-12-11 — هل صلاحيات التاجر مفعّلة للمعلن؟
   *  نشاط معتمَد يملكه (أو النشاط المستهدف نفسه لو هو صاحبه/من فريقه)
   *  وصلاحياته شغالة دلوقتي (activationPowersOn). التاجر المفعّل
   *  خارج حد المرتين تمامًا. */
  private async hasActivatedVendorPowers(
    user: AuthedUser,
    targetVendorId?: string | null,
  ): Promise<boolean> {
    const today = dayStr(new Date())!;
    const powers = (v: Vendor) =>
      v.status === 'approved' &&
      activationPowersOn(
        v.activationState,
        v.trialEndsAt,
        today,
        v.status,
        normalizePendingTerms(v.pendingTerms),
      );
    // adv5 P2-8: ANY activated vendor (even a restaurant) used to
    // lift the estate/used-car free-two cap, and mere team
    // membership at the target counted without an ads grant. The
    // exemption now needs an activated estate/cars/classifieds
    // activity of his own, or an ads.create team grant at the
    // (activated, in-scope) target.
    const cats = await this.categories.find({});
    const scopeCatIds = new Set(
      cats
        .filter((c) => ['real-estate', 'cars', 'classifieds'].includes(c.slug))
        .map((c) => c.id),
    );
    const inScope = (v: Vendor) =>
      v.nameAr !== 'الإعلانات المبوبة' &&
      !!v.categoryId &&
      scopeCatIds.has(v.categoryId);
    const mine = await this.vendors.find({ where: { ownerId: user.id } });
    if (mine.some((v) => powers(v) && inScope(v))) return true;
    if (targetVendorId && UUID_RE.test(targetVendorId)) {
      const v = await this.vendors.findOne({ where: { id: targetVendorId } });
      if (v && !(await this.isMergedAdsActivity(v)) && powers(v)) {
        if (v.ownerId === user.id) return true;
        const team = await this.ds.getRepository(VendorTeamMember).findOne({
          where: { vendorId: v.id, userId: user.id },
        });
        if (await teamRowGrantsWithToggles(this.ds, team, 'ads.create'))
          return true;
      }
    }
    return false;
  }
  /** عدّاد المرتين: يرمي 403 عربي بالشرح خطوة خطوة لو العميل غير
   *  التاجر استهلك مرتيه في نطاق العقارات/السيارات المستعملة. */
  private async assertFreeListingsLimit(
    user: AuthedUser,
    mgr?: EntityManager,
  ): Promise<number> {
    const estateCat = await this.categories.findOne({
      where: { slug: 'real-estate' },
    });
    const carsCat = await this.categories.findOne({ where: { slug: 'cars' } });
    const repo = mgr ? mgr.getRepository(AdCampaign) : this.ads;
    const mine = await repo.find({
      where: { createdById: user.id, kind: 'listing' },
    });
    const used = countFreeListingsUsed(mine, estateCat?.id, carsCat?.id);
    if (used >= FREE_LISTINGS_LIMIT) {
      throw new ForbiddenException({
        error: 'FREE_LISTINGS_LIMIT',
        message: FREE_LISTINGS_LIMIT_MESSAGE_AR,
        steps: FREE_LISTINGS_LIMIT_STEPS_AR,
        used,
        limit: FREE_LISTINGS_LIMIT,
      });
    }
    return used;
  }
  /** رد عميل على إعلان منشور (أحمد 2026-12-11: «يعلن بس ويجيله
   *  إشعارات لو حد رد عليه») — الإشعار يوصل للمعلن نفسه
   *  (createdById) مش لصاحب النشاط المدمج، ولو الإعلان بتاجر
   *  يوصل لصاحب النشاط كمان لو مختلف. */
  async replyAd(id: string, user: AuthedUser, message?: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('الإعلان غير موجود');
    const a = await this.ads.findOne({ where: { id } });
    if (!a) throw new NotFoundException('الإعلان غير موجود');
    if (!(await this.isAdCurrentlyServing(a))) {
      throw new BadRequestException(
        'الإعلان ده مش منشور دلوقتي — الرد بيكون على الإعلانات المنشورة بس',
      );
    }
    // adv7 P2-8: text validation and the self-reply refusal run
    // BEFORE the rate limiter — junk replies no longer consume
    // the sender's hourly quota.
    const text = (message ?? '').trim();
    if (!text) throw new BadRequestException('اكتب ردك الأول');
    if (text.length > 1000)
      throw new BadRequestException('الرد طويل أوي — الحد الأقصى 1000 حرف');
    const advertiserId = a.createdById ?? null;
    const v = await this.vendors.findOne({ where: { id: a.vendorId } });
    const vendorOwnerId =
      v && !(await this.isMergedAdsActivity(v)) ? v.ownerId : null;
    if (user.id === advertiserId || user.id === vendorOwnerId) {
      throw new BadRequestException(
        'ده إعلانك أنت — الردود بتجيلك من العملاء المهتمين',
      );
    }
    // Classifieds-extra P2-1: حد معدل للرد: 10/ساعة على الإعلان
    // الواحد و30/ساعة إجمالًا.
    this.limiter ??= sharedLimiter();
    if (
      !(await this.limiter.reserve(
        `ad-reply:${user.id}:${a.id}`,
        10,
        60 * 60 * 1000,
      )) ||
      !(await this.limiter.reserve(`ad-reply:${user.id}`, 30, 60 * 60 * 1000))
    ) {
      throw new HttpException(
        'ردود كتير في وقت قصير — حاول مرة أخرى بعد ساعة',
        429,
      );
    }
    const sender = await this.users.findOne({ where: { id: user.id } });
    const senderName = sender?.fullName ?? 'عميل';
    // adv5 P2-3: the reply notification carried no way to answer.
    // The replier is signed in; his account phone goes to the
    // advertiser only (same registered-only contact rule).
    const senderPhone = sender?.phone ?? null;
    const targets = [
      ...new Set([advertiserId, vendorOwnerId].filter((x): x is string => !!x)),
    ];
    if (!targets.length)
      throw new BadRequestException(
        'ماقدرناش نوصل لصاحب الإعلان — جرّب رقم التواصل في الإعلان',
      );
    for (const targetId of targets) {
      await this.notify(
        targetId,
        'ad',
        'رد جديد على إعلانك',
        `ردّ «${senderName}» على إعلانك «${a.titleAr}»: ${text}${senderPhone ? ` — رقمه: ${senderPhone}` : ''}`,
        {
          adId: a.id,
          customerId: user.id,
          customerName: senderName,
          customerPhone: senderPhone,
          vendorId: a.vendorId,
        },
      );
    }
    return { ok: true, adId: a.id };
  }
  /** S4 — per-method NORMALISED receipt-number uniqueness (replaces
   *  the R35 global check), same rule as
   *  CommerceService.assertReceiptNumberFree: the key is (method,
   *  normalised reference); a live row under the same method is a 409
   *  «رقم المرجع ده مستخدم قبل كده»; a rejected row frees the number
   *  for the SAME customer only; the same number under a DIFFERENT
   *  method does not reject — it returns { crossMethod: true } and
   *  the row carries the soft warning flag for the owner. */
  private async assertAdReceiptNumberFree(
    adId: string,
    receiptNumber: string,
    method: PaymentMethod,
    customerId: string,
    mgr?: EntityManager,
  ): Promise<{ crossMethod: boolean }> {
    const norm = normalizeReceiptRef(receiptNumber);
    if (!norm) return { crossMethod: false };
    const rows = await (
      mgr ? mgr.getRepository(PaymentReceipt) : this.adReceipts
    ).find({ where: { receiptNumberNorm: norm } });
    const clash = rows.find(
      (r) =>
        paymentMethodsCompatible(method, r.method) &&
        r.status !== 'rejected' &&
        r.adId !== adId,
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
        r.adId !== adId,
    );
    if (rejectedSameMethod && rejectedSameMethod.userId !== customerId) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_NUMBER',
        message:
          'رقم المرجع ده مستخدم قبل كده — كل عملية دفع ليها رقم مرجعي واحد مبيتكررش',
      });
    }
    const crossMethod = rows.some(
      (r) => !paymentMethodsCompatible(method, r.method) && r.adId !== adId,
    );
    // R4-D409 — ولا يثبت دفع اشتراك/عمولة تاجر كمان (الاتجاه ده كان
    // ناقص: اشتراك أولًا ثم إعلان بنفس المرجع كان بيعدي).
    const cross = await assertPaymentReferenceFree(mgr ?? this.ds.manager, {
      method,
      receiptNumber,
      submitterId: customerId,
      tables: ['subscription'],
    });
    return { crossMethod: crossMethod || cross.crossMethod };
  }
  /** F32-ADS — campaign-side half of the duplicate-receipt rule (see
   *  createAd): campaign receipts live on the ad row (no ad_receipts
   *  row is written at creation), so a second campaign re-using the
   *  same transfer reference under the same method must 409 here, or
   *  one transfer would pay for two campaigns and double-count ad
   *  revenue. Same S4 semantics as assertAdReceiptNumberFree: a live
   *  (non-rejected) row under the same method clashes; a rejected
   *  row frees the number for ITS owner only; another method never
   *  clashes. */
  private async assertAdCampaignReceiptFree(
    receiptNumber: string,
    method: PaymentMethod,
    userId: string,
    mgr?: EntityManager,
  ): Promise<void> {
    const norm = normalizeReceiptRef(receiptNumber);
    if (!norm) return;
    // adv8 P1-1: candidates come from the stored normalised column
    // (written at creation with the full JS folding — every Unicode
    // Nd block + NFKC), NOT a SQL translate() that folded only
    // Arabic/fullwidth digits and let exotic-digit receipts evade
    // same-owner dedup. Legacy rows with receiptNumberNorm NULL are
    // still scanned and JS-verified below, so no pre-column row is
    // ever skipped; that set only shrinks.
    const repo = mgr ? mgr.getRepository(AdCampaign) : this.ads;
    const rows =
      typeof repo.createQueryBuilder === 'function'
        ? await repo
            .createQueryBuilder('a')
            .select([
              'a.id',
              'a.receiptNumber',
              'a.receiptNumberNorm',
              'a.paymentMethod',
              'a.status',
              'a.createdById',
            ])
            .where(
              '(a."receiptNumberNorm" = :norm OR (a."receiptNumberNorm" IS NULL AND a."receiptNumber" IS NOT NULL))',
              { norm },
            )
            .getMany()
        : await repo.find({
            where: { receiptNumber: Not(IsNull()) },
            select: {
              id: true,
              receiptNumber: true,
              receiptNumberNorm: true,
              paymentMethod: true,
              status: true,
              createdById: true,
            },
          });
    const same = rows.filter(
      (a) =>
        !!a.paymentMethod &&
        paymentMethodsCompatible(method, a.paymentMethod) &&
        normalizeReceiptRef(a.receiptNumber ?? '') === norm,
    );
    if (same.some((a) => a.status !== 'rejected')) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_NUMBER',
        message:
          'رقم المرجع ده مستخدم قبل كده — كل عملية دفع ليها رقم مرجعي واحد مبيتكررش',
      });
    }
    if (same.some((a) => a.status === 'rejected' && a.createdById !== userId)) {
      throw new ConflictException({
        error: 'DUPLICATE_RECEIPT_NUMBER',
        message:
          'رقم المرجع ده مستخدم قبل كده — كل عملية دفع ليها رقم مرجعي واحد مبيتكررش',
      });
    }
  }
  private async assertOwner(user: AuthedUser, ...granted: string[]) {
    await assertOwnerOrGranted(this.ds, user, granted);
  }
  /** R35 F-Ads (D9): the server's ad-package store — AppConfig key
   *  'ad_packages'. Ahmed 2026-12-09 («رسوم باقة الاعلانات خليها
   *  ٢٠٠ جنية»): ONE package only — monthly, 30 days, 200 EGP. The
   *  owner edits the amount from the admin panel (PUT /ads/packages);
   *  the frontend reads it from GET /ads/packages on every sync, so an
   *  edit survives reloads and constrains every new request.
   *  NOTE (coordination): F-Settings (r35-fix-settings) also touches
   *  package edits server-side only insofar as this store — this is
   *  the single store; keep changes here minimal and shared. */
  static readonly DEFAULT_AD_PACKAGES = [
    { id: 'mo', name: 'شهري', days: 30, price: 200 },
  ];
  async adPackages(): Promise<{
    packages: { id: string; name: string; days: number; price: number }[];
  }> {
    const row = await this.config.findOne({ where: { key: 'ad_packages' } });
    const v = row?.value as { packages?: unknown } | null | undefined;
    const pkgs: unknown[] | null = Array.isArray(v?.packages)
      ? v.packages
      : null;
    const isPkg = (
      x: unknown,
    ): x is {
      id: string;
      name?: unknown;
      days: unknown;
      price: unknown;
    } =>
      !!x &&
      typeof x === 'object' &&
      typeof (x as { id?: unknown }).id === 'string' &&
      Number((x as { days?: unknown }).days) >= 1 &&
      Number((x as { price?: unknown }).price) >= 0;
    if (pkgs && pkgs.length === 1 && pkgs.every(isPkg)) {
      return {
        packages: pkgs.map((x) => ({
          id: x.id,
          name: scalarText(x.name ?? x.id),
          days: Number(x.days),
          price: Number(x.price),
        })),
      };
    }
    return { packages: OpsService.DEFAULT_AD_PACKAGES.map((x) => ({ ...x })) };
  }
  private async adPackage(
    _pkg: 'weekly' | 'monthly',
  ): Promise<{ price: number; days: number }> {
    void _pkg; // one package whatever old clients send
    // Ahmed 2026-12-09: ONE package (monthly 200 EGP / 30 days) —
    // whatever the caller sends ('weekly' or 'monthly', old clients
    // included), it prices as the single package. No 150/500 fallback.
    const { packages } = await this.adPackages();
    const found = packages[0];
    if (found) return { price: Number(found.price), days: Number(found.days) };
    return { price: 200, days: 30 };
  }
  private async adPackagePrice(pkg: 'weekly' | 'monthly'): Promise<number> {
    return (await this.adPackage(pkg)).price;
  }
  /** R35 F-Ads (D-05/D3): every ad carries a duration — a date-less
   *  ad would live forever. Defaults: starts today, ends after the
   *  package's days.
   *  Team11 R1 (2026-12-12): the client-supplied window was trusted
   *  verbatim, so one 200 EGP / 30-day package bought a 365-day ad
   *  (startsAt=today, endsAt=+365 — created, approved and served),
   *  a past-start window, or an endsAt before startsAt that could
   *  never serve. On CREATE (enforce=true, non-admin) the window is
   *  now server-checked: start is a real day not in the past, and
   *  endsAt — when sent — is exactly start + package days (the
   *  frontend already sends today..today+days). A future start is
   *  still allowed (scheduled ad, ADS-07). The owner is exempt so
   *  he can still mint an already-expired row (ADS-07 simulation);
   *  reviewAd's dateless-legacy backfill stays unenforced. */
  private adDates(
    pkgDays: number,
    startsAt?: string | null,
    endsAt?: string | null,
    enforce = false,
  ): { startsAt: string; endsAt: string } {
    const start = startsAt ? dayStr(startsAt)! : dayStr(new Date())!;
    const end = endsAt ? dayStr(endsAt)! : addCalendarDays(start, pkgDays);
    if (enforce) {
      if (!isRealDateStr(start) || !isRealDateStr(end)) {
        throw new BadRequestException(
          'تاريخ بداية أو نهاية الإعلان غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD',
        );
      }
      if (start < dayStr(new Date())!) {
        throw new BadRequestException(
          'تاريخ بداية الإعلان ماينفعش يكون في الماضي — الإعلان يبدأ من النهاردة أو بعده',
        );
      }
      // Classifieds-extra P2-4: أفق جدولة — بداية بعد 90 يومًا
      // (إعلان سنة 9999 معلّق للأبد) مرفوضة.
      if (start > addCalendarDays(dayStr(new Date())!, 90)) {
        throw new BadRequestException(
          'تاريخ بداية الإعلان ماينفعش يكون بعد أكتر من 90 يوم من النهاردة',
        );
      }
      if (end !== addCalendarDays(start, pkgDays)) {
        throw new BadRequestException(
          `مدة الإعلان لازم تكون مدة الباقة بالضبط (${pkgDays} يوم من تاريخ البداية) — ماينفعش تمديدها من تاريخ النهاية`,
        );
      }
    }
    return { startsAt: start, endsAt: end };
  }
  async saveAdPackages(
    pkgs: { id: string; name: string; days: number; price: number }[],
    actor?: AuthedUser,
  ) {
    // Ahmed 2026-12-09: ONE package only ({id:'mo', days:30,
    // price:200} by default) — the owner changes the AMOUNT later
    // via this same endpoint; a two-package payload is rejected.
    if (!Array.isArray(pkgs) || pkgs.length !== 1) {
      throw new BadRequestException(
        'باقات الإعلان لازم تكون الباقة الشهرية الواحدة بس',
      );
    }
    if (pkgs[0].id !== 'mo')
      throw new BadRequestException(
        'باقات الإعلان لازم تحوي الباقة الشهرية الواحدة',
      );
    for (const x of pkgs) {
      if (
        !x ||
        !Number.isInteger(Number(x.days)) ||
        Number(x.days) < 1 ||
        Number(x.price) < 0 ||
        Number.isNaN(Number(x.price))
      ) {
        throw new BadRequestException(
          'كل باقة محتاجة أيام يوم واحد على الأقل وسعر صفر أو أكتر',
        );
      }
      // R4-D462: package price/days ceilings (stored config feeds ad
      // pricing decimal columns downstream).
      assertMoneyCap(Number(x.price), 'سعر الباقة');
      assertNumericCap(Number(x.days), 3650, 'أيام الباقة');
      if (typeof x.name === 'string' && x.name.length > 255) {
        throw new BadRequestException(
          'اسم الباقة طويل أوي — الحد الأقصى 255 حرفًا',
        );
      }
    }
    // R35 F-Ads: the name is display-only — default it when a caller
    // sends only id/days/price.
    const clean = pkgs.map((x) => ({
      id: x.id,
      name:
        typeof x.name === 'string' && x.name.trim() ? x.name.trim() : 'شهري',
      days: Number(x.days),
      price: Number(x.price),
    }));
    const row = await this.config.findOne({ where: { key: 'ad_packages' } });
    const beforePackages = row?.value ?? null;
    if (row) {
      row.value = { packages: clean };
      await this.config.save(row);
    } else
      await this.config.save(
        this.config.create({ key: 'ad_packages', value: { packages: clean } }),
      );
    // Coverage-API P2-3: ad package PRICE changes are money writes.
    if (actor?.id) {
      await this.log(actor.id, 'ads.packages_updated', 'ad_packages', 'mo', {
        name: clean[0]?.name,
        before: beforePackages,
        after: { packages: clean },
      });
    }
    return { packages: clean };
  }
  /** adv5 P2-9: idempotency replay must be the SAME ad by the SAME
   *  owner. A legacy row with createdById NULL used to return to any
   *  key holder, and a reused key with a different body silently
   *  returned the original. */
  private async assertAdReplay(
    prior: AdCampaign,
    user: AuthedUser,
    dto: {
      titleAr?: string;
      kind?: string;
      adType?: string | null;
      vendorId?: string;
      itemPrice?: number | null;
      contactPhone?: string | null;
    },
  ): Promise<void> {
    if (user.role !== 'admin') {
      let owns = prior.createdById != null && prior.createdById === user.id;
      if (!owns && prior.createdById == null && prior.vendorId) {
        const v = await this.vendors.findOne({
          where: { id: prior.vendorId },
        });
        owns = !!v && v.nameAr !== 'الإعلانات المبوبة' && v.ownerId === user.id;
      }
      if (!owns)
        throw new ForbiddenException(
          'مفتاح عدم التكرار ده بتاع مستخدم تاني — ابدأ عملية جديدة',
        );
    }
    const mismatch =
      (dto.titleAr != null &&
        dto.titleAr.trim() !== (prior.titleAr ?? '').trim()) ||
      (dto.kind != null && dto.kind !== prior.kind) ||
      (dto.adType != null && dto.adType !== (prior.adType ?? null)) ||
      (dto.vendorId != null && dto.vendorId !== prior.vendorId) ||
      (dto.itemPrice != null &&
        Number(dto.itemPrice) !== Number(prior.itemPrice ?? NaN));
    if (mismatch)
      throw new ConflictException(
        'مفتاح عدم التكرار ده مستخدم قبل كده لإعلان مختلف — ابدأ عملية جديدة',
      );
  }
  async createAd(user: AuthedUser, dto: CreateAdDto) {
    // Coverage P2-12: idempotent replay FIRST (before the rate
    // limiter and gates), scoped to the caller — another user's
    // key (admin included) never replays their ad, and a changed
    // payload under the same key is a conflict.
    if (dto.idempotencyKey) {
      const prior = await this.ads.findOne({
        where: { idempotencyKey: dto.idempotencyKey },
      });
      if (prior) {
        if (prior.createdById !== user.id) {
          throw new ForbiddenException(
            'مفتاح عدم التكرار ده بتاع مستخدم تاني — ابدأ عملية جديدة',
          );
        }
        if (
          (dto.titleAr ?? '').trim() !== (prior.titleAr ?? '').trim() ||
          (dto.kind ?? 'campaign') !== (prior.kind ?? 'campaign') ||
          (dto.vendorId !== undefined &&
            (prior.vendorId ?? null) !== dto.vendorId) ||
          (dto.price !== undefined &&
            Number(prior.price) !== Number(dto.price)) ||
          (dto.itemPrice !== undefined &&
            Number(prior.itemPrice ?? 0) !== Number(dto.itemPrice))
        ) {
          throw new ConflictException(
            'مفتاح عدم التكرار ده اتستخدم لإعلان مختلف — ابدأ عملية جديدة بمفتاح جديد',
          );
        }
        return prior;
      }
    }
    // Team Q: per-user ad-creation cap (spam guard; bump cap exists).
    // Phase6: shared across replicas when SCALE_RATE_LIMIT_REDIS on.
    const caller = await this.users.findOne({ where: { id: user.id } });
    this.limiter ??= sharedLimiter();
    if (
      !(await this.limiter.reserve(`ad-create:${user.id}`, 30, 60 * 60 * 1000))
    ) {
      throw new HttpException(
        'إعلانات كتير في وقت قصير — حاول مرة أخرى بعد ساعة',
        429,
      );
    }
    // Audit-api-edge H1: ad imageUrl was arbitrary text (signer
    // oracle planting vector) — same public-image rule as products.
    if (!isSafePublicImageUrl(dto.imageUrl)) {
      throw new BadRequestException(PUBLIC_IMAGE_URL_ERROR_AR);
    }
    // R35 F-Ads (canAds): the owner's per-user ads toggle is enforced
    // HERE, server-side, on every create — the frontend's local
    // `cu.canAds` mirror alone could never stop another device.
    if (caller && !userToggleAllowed(caller.canAds, caller.canAdsExpiresAt)) {
      throw new ForbiddenException('الإعلانات موقوفة لحسابك من مالك المنصة');
    }
    // Owner options: pausing new ads applies to everyone but the owner.
    if (caller?.role !== 'admin')
      await assertOwnerOptionEnabled(this.config, 'ads_new');
    // (Idempotent replay handled at the top — Coverage P2-12.)
    // R35 F-Ads: a malformed vendorId (not a UUID) must be a 400,
    // never a Postgres uuid-syntax 500 from vendorOrAdmin's findOne.
    if (
      dto.vendorId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        dto.vendorId,
      )
    ) {
      throw new BadRequestException('معرّف النشاط غير صحيح');
    }
    // تجميد النشاط (أحمد 2026-12-11): لا رفع إعلانات لنشاط مجمّد
    // من التاجر وفريقه — قراءة فقط لحد سداد المستحقات؛ المالك مستثنى.
    if (dto.vendorId && user.role !== 'admin') {
      const frozenVendor = await this.vendors.findOne({
        where: { id: dto.vendorId },
      });
      if (
        frozenVendor &&
        isActivityFrozen(frozenVendor) &&
        (frozenVendor.ownerId === user.id ||
          teamRowEffectiveActive(
            await this.team.findOne({
              where: { vendorId: frozenVendor.id, userId: user.id },
            }),
          ))
      ) {
        throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
      }
    }
    const kind: 'campaign' | 'listing' = dto.kind ?? 'campaign';
    // Fix round 14 (B4 — notes 36 + 12): the «النوع» must be one of
    // AD_TYPES (GET /ads/types) and the target area one of GET
    // /ads/areas. Both are optional (older callers send neither) but
    // never free text outside the lists. R35 (D-01): the estate form's
    // five types (ESTATE_AD_TYPES — 'شقة للبيع' …) are valid ad types
    // too — before this, every estate listing the frontend submitted
    // 400d here, so no estate listing could ever reach the server.
    if (
      dto.adType != null &&
      !AD_TYPES.includes(dto.adType) &&
      !ESTATE_AD_TYPES.includes(dto.adType)
    ) {
      throw new BadRequestException(
        `نوع الإعلان لازم يكون واحد من: ${AD_TYPES.join('، ')}`,
      );
    }
    if (dto.area != null) {
      const { areas } = await this.adAreas();
      if (!areas.includes(dto.area)) {
        throw new BadRequestException(
          `المنطقة لازم تكون واحدة من: ${areas.join('، ')}`,
        );
      }
    }
    // Classifieds-extra P2-4: عنوان مقصوص غير فارغ، رقم تواصل
    // موبايل مصري صحيح (يُنشر للمسجلين)، وقسم هدف موجود فعلًا.
    dto.titleAr = dto.titleAr?.trim() ?? dto.titleAr;
    if (!dto.titleAr) {
      throw new BadRequestException('عنوان الإعلان إجباري');
    }
    if (dto.contactPhone?.trim()) {
      if (!isEgyptianMobile(dto.contactPhone)) {
        throw new BadRequestException(
          'رقم التواصل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)',
        );
      }
      dto.contactPhone = normalizeEgyptianPhone(dto.contactPhone);
    }
    if (dto.targetSectionId) {
      if (!UUID_RE.test(dto.targetSectionId)) {
        throw new BadRequestException('قسم الإعلان غير موجود');
      }
      const targetCat = await this.categories.findOne({
        where: { id: dto.targetSectionId },
      });
      if (!targetCat) {
        throw new BadRequestException('قسم الإعلان غير موجود');
      }
      if (targetCat.isActive === false && user.role !== 'admin') {
        throw new BadRequestException(
          'القسم ده معطّل حاليًا — ماينفعش تنشر إعلان فيه دلوقتي',
        );
      }
    }
    // Classifieds-extra P1-2: «سيارات جديدة» قائمةً تحت نشاط
    // سيارات جديدة مفعَّل فقط (قبل حساب المجانية/الباقة).
    if (
      (dto.kind ?? 'campaign') === 'listing' &&
      dto.adType === NEW_CAR_AD_TYPE
    ) {
      await this.assertNewCarListingAllowed(user, dto.vendorId);
    }
    // أحمد 2026-12-09 («شيلها من الكود»): رسم نشر إعلان العقارات
    // اتشال — إعلان العقارات مفيهوش أي رسم لكل إعلان، وبينشر تحت نموذج
    // اشتراك/عمولة التاجر العادي. الباقة هنا {سعر 0، مدة 30 يوم} للإعلانات
    // المجانية (عقارات + بيع سيارات مستعملة/جديدة — أحمد 2026-12-09)
    // بس (بلا دفع عند الإنشاء)؛ غيرها ياخد باقة D-05 عادي.
    // D-80: بوابة D-05 (كل الإعلانات مدفوعة عند الإنشاء) تحت ما زالت
    // تستثني الإعلانات المجانية — الإعفاء ده هو اللي بيخليها مجانية.
    const _r35estate = await this.isFreeListing({ ...dto, kind });
    // R35 F-Ads (D-05, BINDING): ALL non-estate ads are PAID while
    // creating — including community/classified listings. There are NO
    // free ads. Every ad carries a duration (package days) and a price
    // (the package price); the item's sale price is separate
    // (itemPrice). This overrides the old activeAds comment
    // ("approval is the ONLY gate — payment is never a filter"):
    // the spec wins. Estate listings are exempt from the payment
    // enforcement below (D-80) — their D-01 receipt flow decides.
    // (2026-12-09: بيع السيارات المستعملة/الجديدة معفي زي العقارات.)
    const pkg = _r35estate
      ? { price: 0, days: 30 }
      : await this.adPackage(dto.package);
    const serverPrice = pkg.price;
    // الإعلانات المجانية: paid = 0 دايمًا — أي paidAmount مبعوت
    // لإعلان مجاني يتجاهل (مفيش رسم لكل إعلان) فلا سطر دفتر ولا حالة دفع.
    const paid = _r35estate
      ? 0
      : dto.paidAmount != null
        ? Number(dto.paidAmount)
        : 0;
    let vendorId = dto.vendorId;
    let itemPrice: number | null = null;
    if (kind === 'listing') {
      // R35 F-Ads (D2/D6 + D-05): a resident listing needs NO
      // approved business of its own — it is filed under the shared
      // merged-ads activity. A non-estate listing is NOT free: it pays
      // the package price while creating, like every other ad (D-05).
      // The item's own price is mandatory and lives in itemPrice,
      // never in `price` (the package price).
      if (dto.itemPrice == null || Number(dto.itemPrice) <= 0) {
        throw new BadRequestException(
          'سعر بيع السلعة إجباري للإعلان المبوب — اكتب سعر السلعة نفسها (مش سعر باقة الإعلان)',
        );
      }
      itemPrice = Number(dto.itemPrice);
      if (!vendorId) {
        const classifiedsCat = await this.categories.findOne({
          where: { slug: 'classifieds' },
        });
        const merged = classifiedsCat
          ? await this.vendors.findOne({
              where: {
                nameAr: 'الإعلانات المبوبة',
                categoryId: classifiedsCat.id,
              },
            })
          : null;
        if (!merged)
          throw new BadRequestException(
            'نشاط الإعلانات المبوبة غير موجود على المنصة — كلّم إدارة المنصة',
          );
        vendorId = merged.id;
      } else {
        const v = await this.vendors.findOne({ where: { id: vendorId } });
        if (!v) throw new NotFoundException('النشاط غير موجود');
        // A listing may be filed under the shared activity by any
        // signed-in user, or under the caller's OWN vendor; never
        // under someone else's business.
        if (
          !(await this.isMergedAdsActivity(v)) &&
          v.ownerId !== user.id &&
          user.role !== 'admin'
        ) {
          // Classifieds-extra P2-8: موظف فريق بمنح ads.create
          // الصريح (أو مقيّد بنطاق النشاط) ينشر قائمة باسم نشاطه —
          // المنح كان ميتًا في هذا الاتجاه.
          const teamRow = await this.team.findOne({
            where: { vendorId: v.id, userId: user.id },
          });
          const may =
            (await teamRowGrantsWithToggles(this.ds, teamRow, 'ads.create')) ||
            (await scopedStaffMayAccessVendor(
              this.ds,
              user,
              v.id,
              'ads.create',
            ));
          if (!may) throw new ForbiddenException('النشاط ده مش بتاعك');
        }
      }
    } else {
      // Sponsored campaign: the caller must own the vendor (or be
      // the owner), and the package price is enforced server-side.
      if (!vendorId)
        throw new BadRequestException(
          'الحملة الممولة لازم تكون لنشاط — اختر النشاط الأول',
        );
      await this.vendorOrAdmin(vendorId, user, 'ads.create');
    }
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): إعلان
    // التاجر الجديد لا يُنشأ قبل تأكيد دفع أول اشتراك — المالك
    // مستثنى، وإعلانات السكان تحت النشاط المدمج «الإعلانات المبوبة»
    // (بلا تاجر خاص) مستثناة.
    if (user.role !== 'admin' && vendorId) {
      const _gv = await this.vendors.findOne({ where: { id: vendorId } });
      if (_gv && !(await this.isMergedAdsActivity(_gv))) {
        await this.people.assertFirstSubscriptionPaid(vendorId);
      }
    }
    // أحمد 2026-12-09 (قسم واحد لكل تاجر): حملة التاجر الممولة تظهر
    // في قسمه بس — لا تستهدف قسمًا آخر. إعلانات القوائم (listings)
    // مستثناة: قسمها قسم الفورم نفسه، والتاجر فيها نسبة عرضية (أو
    // النشاط المدمج «الإعلانات المبوبة» للسكان).
    if (kind === 'campaign' && dto.targetSectionId) {
      const _av = await this.vendors.findOne({ where: { id: vendorId } });
      if (_av && _av.categoryId !== dto.targetSectionId) {
        throw new BadRequestException(
          'الحملة الممولة تظهر في قسم نشاطك بس — التاجر قسم واحد',
        );
      }
    }
    // Team11 R1: حظر النشر في الحكومي والأخبار يشمل الإعلانات
    // المدفوعة والمبوبة زي المنتجات بالضبط (D-16-01: دليل وقراءة
    // فقط) — قبل الإصلاح حملة نشاط حكومي/أخبار أو إعلان مستهدف
    // القسمين كان بيتنشأ ويتعتمد ويظهر في /ads/active. ينطبق على
    // المالك كمان زي حظر المنتجات.
    {
      const noPublishCats = await this.categories.find({
        where: [{ slug: 'government' }, { slug: 'news' }],
      });
      const noPublishIds = new Set(noPublishCats.map((c) => c.id));
      const adVendor = vendorId
        ? await this.vendors.findOne({ where: { id: vendorId } })
        : null;
      if (
        (dto.targetSectionId && noPublishIds.has(dto.targetSectionId)) ||
        (adVendor?.categoryId && noPublishIds.has(adVendor.categoryId))
      ) {
        throw new BadRequestException(
          'لا يمكن نشر إعلانات في هذا القسم — القسم الحكومي والأخبار دليل وقراءة فقط',
        );
      }
    }
    // قاعدة أحمد 2026-12-11 (المرتين): إعلان عقار/سيارة مستعملة من
    // عميل صلاحيات التاجر مش مفعّلة عنده يستهلك من عدّاد مرتين
    // مشترك؛ التالتة تتمنع خادميًا بشرح خطوات طلب التاجر. التاجر
    // المفعّل والمالك خارج الحد، وفئات خارج النطاق لا تتأثر.
    let freeTwoGuard = false;
    if (kind === 'listing' && user.role !== 'admin') {
      const estateCat = await this.categories.findOne({
        where: { slug: 'real-estate' },
      });
      const carsCat = await this.categories.findOne({
        where: { slug: 'cars' },
      });
      if (
        isFreeTwoScope({ ...dto, kind }, estateCat?.id, carsCat?.id) &&
        !(await this.hasActivatedVendorPowers(user, dto.vendorId))
      ) {
        freeTwoGuard = true;
        await this.assertFreeListingsLimit(user);
      }
    }
    // D-05, enforced for BOTH kinds — EXCEPT estate listings (D-80):
    // the ad price IS the package price (no free ads), the customer
    // pays it while creating, and the payment is receipt-backed — a
    // claim without a receipt number + method is rejected, so no
    // unverified payment may reach the ledger. Owner approval is
    // still required before the ad appears publicly (reviewAd gates
    // on payment too). Estate listings are exempt: they publish free
    // under the vendor's subscription/commission (no per-ad fee).
    if (!_r35estate) {
      if (Number(dto.price) !== serverPrice) {
        throw new BadRequestException(
          `سعر الإعلان لازم يكون سعر الباقة (${serverPrice} جنيه)`,
        );
      }
      const cardAd = dto.paymentMethod?.trim() === 'card_gateway';
      if (cardAd && !(await cardGatewayEffectivelyActive(this.config))) {
        throw new BadRequestException(
          'طريقة الدفع لازم تكون واحدة من الطرق الحقيقية (كاش / محفظة / إنستاباي / تحويل بنكي)',
        );
      }
      if (!cardAd && paid !== serverPrice) {
        throw new BadRequestException(
          `المبلغ المدفوع لازم يساوي سعر الباقة (${serverPrice} جنيه) — كل إعلان بيتدفع وقت إنشائه`,
        );
      }
      if (
        !cardAd &&
        (!dto.receiptNumber?.trim() || !dto.paymentMethod?.trim())
      ) {
        throw new BadRequestException(
          'الإعلان المدفوع محتاج رقم إيصال وطريقة دفع',
        );
      }
      if (!cardAd && !isValidReceiptRef(dto.receiptNumber)) {
        throw new BadRequestException(RECEIPT_REF_INVALID_AR);
      }
      if (!cardAd) {
        const allowed = [
          'cash',
          'wallet',
          'instapay',
          'bank',
          'bank_transfer',
          'vodafone_cash',
          'etisalat_cash',
          'orange_cash',
          'cash_on_site',
        ];
        if (!allowed.includes(dto.paymentMethod!.trim()))
          throw new BadRequestException(
            'طريقة الدفع لازم تكون واحدة من الطرق الحقيقية (كاش / محفظة / إنستاباي / تحويل بنكي)',
          );
      }
    }
    const dates = this.adDates(
      pkg.days,
      dto.startsAt ?? null,
      dto.endsAt ?? null,
      user.role !== 'admin',
    );
    // F32-ADS — duplicate receipt at creation: a paid campaign is
    // receipt-backed, so the SAME transfer reference (same method,
    // normalised) must not pay for two campaigns. assertAdReceiptNumberFree
    // checks the shared receipts table (order/booking receipts);
    // campaign ads carry their receipt on the ad row itself, so the ad
    // table is checked too (assertAdCampaignReceiptFree). A deleted
    // campaign is gone from the table, so its number is free again; a
    // rejected campaign frees its number for ITS owner only.
    // R3-D130 — the duplicate-reference check + insert used to be
    // check-then-act with NO index on the normalised reference:
    // two concurrent paid-ad creates with the same transfer
    // reference both passed the check and both inserted (one
    // transfer paying for two campaigns). Same two-layer pattern
    // as F1a/F1b: (1) in-process serialisation on the shared
    // `receipt-ref:<norm>` key (R4-D409, the same key order/booking
    // receipt submits take, so an ad create also serialises
    // against those), (2) a pg advisory xact lock inside the
    // create transaction (multi-instance backstop) with the
    // checks re-run on the transaction manager before the insert
    // and the ledger row — one winner, every loser the same
    // Arabic 409, never a 500. The idempotency replay is re-checked
    // inside the lock so a concurrent retry with the same key
    // still returns the original campaign instead of a duplicate
    // 409.
    const paidReceipt =
      paid > 0 &&
      dto.paymentMethod?.trim() !== 'card_gateway' &&
      !!dto.receiptNumber?.trim() &&
      !!dto.paymentMethod?.trim();
    const createLocked = async (
      mgr?: EntityManager,
    ): Promise<{ ad: AdCampaign; isNew: boolean }> => {
      if (paidReceipt) {
        await this.assertAdReceiptNumberFree(
          '',
          dto.receiptNumber!.trim(),
          dto.paymentMethod!.trim() as PaymentMethod,
          user.id,
          mgr,
        );
        await this.assertAdCampaignReceiptFree(
          dto.receiptNumber!.trim(),
          dto.paymentMethod!.trim() as PaymentMethod,
          user.id,
          mgr,
        );
      }
      const adsRepo = mgr ? mgr.getRepository(AdCampaign) : this.ads;
      // R4-D409 — atomic cross-type claim in the same transaction as
      // the campaign insert (a rollback frees it; the idempotent
      // replay was already re-checked inside the lock above, and a
      // same-owner claim is held, never double-claimed).
      if (paidReceipt) {
        await claimPaymentReference(mgr ?? this.ds.manager, {
          method: dto.paymentMethod!.trim(),
          receiptNumber: dto.receiptNumber!.trim(),
          ownerId: user.id,
          kind: 'ad',
          recordId: null,
        });
      }
      let replayed = false;
      const ad = await adsRepo
        .save(
          adsRepo.create({
            vendorId: vendorId,
            package: dto.package,
            titleAr: dto.titleAr,
            imageUrl: dto.imageUrl,
            targetSectionId: dto.targetSectionId,
            targetZone: dto.targetZone,
            price: serverPrice,
            adType: dto.adType ?? null,
            area: dto.area ?? null,
            startsAt: dates.startsAt,
            endsAt: dates.endsAt,
            status: 'pending',
            kind,
            itemPrice,
            description: dto.description?.trim() || null,
            contactPhone: dto.contactPhone?.trim() || null,
            sizeSqm: dto.sizeSqm != null ? Number(dto.sizeSqm) : null,
            features: dto.features?.trim() || null,
            createdById: user.id,
            // Ultimate-business audit: a FREE listing's client-sent
            // paidAmount/receipt are ignored (paid=0 above) and must not be
            // stored either — adReport backfills a ledger row from any
            // paidAmount>0, so a stored claim invented ad revenue.
            receiptNumber:
              dto.paymentMethod?.trim() === 'card_gateway'
                ? null
                : paid > 0
                  ? dto.receiptNumber?.trim() || null
                  : null,
            // adv8 P1-1: stored dedup key, full JS folding.
            receiptNumberNorm:
              dto.paymentMethod?.trim() === 'card_gateway' || paid <= 0
                ? null
                : normalizeReceiptRef(dto.receiptNumber?.trim() || null),
            paymentMethod:
              dto.paymentMethod?.trim() === 'card_gateway'
                ? 'card_gateway'
                : paid > 0
                  ? dto.paymentMethod?.trim() || null
                  : null,
            paymentStatus:
              dto.paymentMethod?.trim() === 'card_gateway'
                ? 'unpaid'
                : paid > 0
                  ? 'receipt_submitted'
                  : 'unpaid',
            idempotencyKey: dto.idempotencyKey?.trim() || null,
            // Paid at creation (the customer pays while creating the ad).
            paidAmount:
              dto.paymentMethod?.trim() === 'card_gateway'
                ? null
                : paid > 0
                  ? paid
                  : null,
            paidAt:
              dto.paymentMethod?.trim() === 'card_gateway'
                ? null
                : paid > 0
                  ? new Date()
                  : null,
          }),
        )
        .catch(async (e: unknown) => {
          const errCode =
            e && typeof e === 'object'
              ? (e as { code?: unknown }).code
              : undefined;
          const errMessage =
            e && typeof e === 'object'
              ? scalarText((e as { message?: unknown }).message)
              : '';
          // Unique-key race: two concurrent posts with the same key —
          // return the winner instead of a 500.
          if (errCode === '23505' || /duplicate key/i.test(errMessage)) {
            if (dto.idempotencyKey) {
              const prior = await (
                mgr ? mgr.getRepository(AdCampaign) : this.ads
              ).findOne({ where: { idempotencyKey: dto.idempotencyKey } });
              if (prior) {
                /* OFF-14: same createdBy guard as the pre-check — the
                 race path must not leak another account's ad. */
                await this.assertAdReplay(prior, user, dto);
                replayed = true;
                return prior;
              }
            }
            // R3-D130 — any other unique clash on a receipt-backed
            // create is the duplicate-reference rule: Arabic 409,
            // never a bare 500.
            if (paidReceipt) {
              throw new ConflictException({
                error: 'DUPLICATE_RECEIPT_NUMBER',
                message: RECEIPT_CONFLICT_AR.duplicateReference,
              });
            }
          }
          throw e;
        });
      // Fix round 7, N7 — the payment is REAL money received at creation,
      // so it goes to the ads ledger (ad_payments) at once — R35 F-Ads
      // (D8): ONLY when receipt-backed (paidAmount > 0 + receiptNumber).
      // An unverified claim never reaches the ledger (createAd already
      // 400s on paid-without-receipt above). Inside the same
      // transaction as the insert (R3-D130) so a losing racer can
      // never leave a ledger row behind.
      const isNew = !replayed;
      // Finance audit #4: NO ledger row at submit — revenue is
      // recognised only when the owner verifies (reviewAd approved).
      // A fake receipt used to book revenue instantly, and
      // reject+resubmit double-counted one (or zero) transfers.
      return { ad, isNew };
    };
    let created: { ad: AdCampaign; isNew: boolean };
    if (!paidReceipt && freeTwoGuard) {
      // عدّاد المرتين check-then-act: قفل لكل عميل + إعادة العدّ جوه
      // المعاملة، عشان إعلانين متزامنين ما يعدّوش الحد معًا.
      created = await runReceiptSerialized(
        [`free-listings:${user.id}`],
        async () => {
          if (dto.idempotencyKey) {
            const prior = await this.ads.findOne({
              where: { idempotencyKey: dto.idempotencyKey },
            });
            if (prior) {
              await this.assertAdReplay(prior, user, dto);
              return { ad: prior, isNew: false };
            }
          }
          return this.ds.transaction(async (mgr) => {
            await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
              `free-listings:${user.id}`,
            ]);
            await this.assertFreeListingsLimit(user, mgr);
            return createLocked(mgr);
          });
        },
      );
    } else if (!paidReceipt) {
      created = await createLocked();
    } else {
      dto.paymentMethod!.trim(); // presence asserted; value validated upstream
      const norm = normalizeReceiptRef(dto.receiptNumber!.trim());
      created = await runReceiptSerialized(
        freeTwoGuard
          ? [`free-listings:${user.id}`, receiptRefLockKey(norm!)]
          : [receiptRefLockKey(norm!)],
        async () => {
          // Idempotent replay re-check INSIDE the lock (R3-D130): a
          // concurrent retry with the same key returns the original
          // campaign — it must not fall into the duplicate-reference
          // 409 against its own first attempt.
          if (dto.idempotencyKey) {
            const prior = await this.ads.findOne({
              where: { idempotencyKey: dto.idempotencyKey },
            });
            if (prior) {
              await this.assertAdReplay(prior, user, dto);
              return { ad: prior, isNew: false };
            }
          }
          return this.ds.transaction(async (mgr) => {
            await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
              receiptRefLockKey(norm!),
            ]);
            if (freeTwoGuard) {
              await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
                `free-listings:${user.id}`,
              ]);
              await this.assertFreeListingsLimit(user, mgr);
            }
            return createLocked(mgr);
          });
        },
      );
    }
    const ad = created.ad;
    if (created.isNew) {
      await this.log(user.id, 'ad.created', 'ad_campaign', ad.id, {
        titleAr: ad.titleAr,
        vendorId: ad.vendorId ?? null,
        kind: ad.kind,
        price: Number(ad.price ?? 0),
        paidAmount: ad.paidAmount != null ? Number(ad.paidAmount) : null,
        status: ad.status,
      });
      // Owner must act: a new ad lands in his bell with an action.
      // Fix round 15 (B-03): the notification names the submitter and
      // the business in the body AND in `data` (same pattern as B6).
      const _r15submitter = await this.users.findOne({
        where: { id: user.id },
      });
      const _r15adv = await this.vendors.findOne({ where: { id: vendorId } });
      await this.notifyAdmins(
        'ad',
        kind === 'listing'
          ? 'إعلان مبوب جديد بانتظار الموافقة'
          : 'إعلان جديد بانتظار الموافقة',
        `إعلان جديد من «${_r15submitter?.fullName ?? 'عميل'}» — «${_r15adv?.nameAr ?? ''}»: «${dto.titleAr}»${kind === 'listing' && itemPrice ? ` — السعر: ${itemPrice} جنيه` : ''} — راجعه ووافق عليه ليظهر`,
        {
          adId: ad.id,
          actionKind: 'ad_review',
          customerId: user.id,
          customerName: _r15submitter?.fullName ?? null,
          merchantName: _r15adv?.nameAr ?? null,
          vendorId: vendorId,
        },
      );
    }
    return ad;
  }

  async listAds(
    user: AuthedUser,
    page?: { limit?: unknown; offset?: unknown; page?: unknown },
  ) {
    const pg = parsePagination(page, 200);
    if (user.role === 'admin' || (await this.hasPerm(user, 'ads.manage'))) {
      return this.ads.find({
        order: { createdAt: 'DESC' },
        take: pg.take,
        skip: pg.skip,
      });
    }
    const mine = await this.vendors.find({ where: { ownerId: user.id } });
    const ownIds = new Set(mine.map((v) => v.id));
    const ids = [...ownIds];
    // Phase1A.2: scoped employee lists HIS vendor's ads.
    const effAds = await effectivePermissions(this.ds, user);
    if (
      effAds.scopeVendorId &&
      (effAds.customRolePermissions ?? []).some(
        (p) => p === 'ads.view' || p === 'ads.manage',
      ) &&
      !ids.includes(effAds.scopeVendorId)
    )
      ids.push(effAds.scopeVendorId);
    // adv7 P2-4: a team member granted ads.view/ads.manage at an
    // activity could edit/delete its ads but never saw them in
    // his list — the grant was dead here (jobs P1-7 pattern).
    if (this.team?.find) {
      const teamRows = await this.team
        .find({ where: { userId: user.id } })
        .catch(() => []);
      for (const row of teamRows) {
        if (ids.includes(row.vendorId)) continue;
        if (
          (await teamRowGrantsWithToggles(this.ds, row, 'ads.view')) ||
          (await teamRowGrantsWithToggles(this.ds, row, 'ads.manage'))
        ) {
          ids.push(row.vendorId);
        }
      }
    }
    const where: Record<string, unknown>[] = ids.map((id) => ({
      vendorId: id,
    }));
    // R35 F-Ads (D6): a resident's own listings are filed under the
    // shared merged-ads activity, so vendor ownership alone would
    // hide them from him — include ads he submitted himself.
    where.push({ createdById: user.id });
    const rows = await this.ads.find({
      where,
      order: { createdAt: 'DESC' },
      take: pg.take,
      skip: pg.skip,
    });
    // adv8 P2-10: the list returned raw rows to team ads.view
    // holders and scoped employees — receipt evidence, review
    // notes and idempotency keys included — while getAd hides
    // exactly that from non-owners. Full row only for the ad's
    // creator or the owning vendor (the getAd rule); a team/scoped
    // reader of someone else's ad gets the operational shape
    // without payment evidence or internal review fields.
    return rows.map((a) => {
      if (a.createdById === user.id || ownIds.has(a.vendorId)) return a;
      const {
        receiptNumber: _rn,
        receiptNumberNorm: _rnn,
        idempotencyKey: _ik,
        reviewNote: _note,
        reviewedBy: _rb,
        createdById: _cb,
        paidAmount: _pa,
        paidAt: _pat,
        ...rest
      } = a as AdCampaign & Record<string, unknown>;
      void _rn;
      void _rnn;
      void _ik;
      void _note;
      void _rb;
      void _cb;
      void _pa;
      void _pat;
      return rest;
    });
  }

  // ---------------- NEWS (§18) — R35 F-Ads (D1) ----------------
  /** Public list of published news (newest first). The section itself
   *  stays hidden unless the owner toggled news_visible — that gate
   *  is enforced HERE, server-side (audit-exec GAP-1, final-audit
   *  3.20/4.16: GET /news used to return every row even while the
   *  section was hidden, so a guest could read hidden-section
   *  content straight from the API). Managers keep the full list
   *  through GET /news/admin below. */
  /** P2-2: public/admin news shape — never publishedBy or raw rows. */
  private presentNews(n: NewsItem, staleFields: string[] = []) {
    const f = fillContentI18nOnRead(
      n as unknown as Record<string, unknown>,
      staleFields,
    ) as unknown as NewsItem;
    return {
      id: f.id,
      title: f.title,
      titleAr: f.titleAr ?? null,
      titleEn: f.titleEn ?? null,
      body: f.body,
      bodyAr: f.bodyAr ?? null,
      bodyEn: f.bodyEn ?? null,
      source: f.source,
      sourceAr: f.sourceAr ?? null,
      sourceEn: f.sourceEn ?? null,
      cat: f.cat ?? null,
      catAr: f.catAr ?? null,
      catEn: f.catEn ?? null,
      eventDate: f.eventDate ?? null,
      location: f.location ?? null,
      locationAr: f.locationAr ?? null,
      locationEn: f.locationEn ?? null,
      expiresAt: f.expiresAt ?? null,
      createdAt: f.createdAt,
      updatedAt: f.updatedAt,
    };
  }
  private cleanNewsFields(dto: NewsDto | UpdateNewsDto) {
    if (dto.cat !== undefined && dto.cat !== null && dto.cat.trim()) {
      if (!isNewsCategory(dto.cat))
        throw new BadRequestException(
          `تصنيف الخبر لازم يكون واحد من: ${NEWS_CATEGORIES.join('، ')}`,
        );
    }
    const eventDate =
      dto.eventDate === undefined
        ? undefined
        : dto.eventDate
          ? new Date(dto.eventDate)
          : null;
    const expiresAt =
      dto.expiresAt === undefined
        ? undefined
        : dto.expiresAt
          ? new Date(dto.expiresAt)
          : null;
    if (eventDate && Number.isNaN(eventDate.getTime()))
      throw new BadRequestException('تاريخ الفعالية غير صحيح');
    if (expiresAt && Number.isNaN(expiresAt.getTime()))
      throw new BadRequestException('تاريخ انتهاء العرض غير صحيح');
    if (eventDate && expiresAt && expiresAt < eventDate)
      throw new BadRequestException(
        'انتهاء عرض الفعالية ماينفعش يكون قبل تاريخها',
      );
    // فعالية بلا انتهاء صريح: تنتهي بعد يوم من تاريخها تلقائيًا.
    const autoExpiry =
      eventDate && expiresAt === undefined
        ? new Date(eventDate.getTime() + 24 * 3600 * 1000)
        : expiresAt;
    return { eventDate, expiresAt: autoExpiry };
  }
  async listNews(page?: { limit?: unknown; offset?: unknown; page?: unknown }) {
    const store = await loadOwnerOptionsStore(this.config);
    let visible: boolean;
    if (store.news_section)
      visible = effectiveOption('news_section', store).enabled;
    else {
      const row = await this.config.findOne({ where: { key: 'news_visible' } });
      visible =
        (row?.value as { visible?: unknown } | undefined)?.visible === true;
    }
    if (!visible) return [];
    const pg = parsePagination(page);
    // Coverage P2-12: expiry filter in the query — expired rows
    // no longer eat page slots.
    const rows = await this.news.find({
      where: [{ expiresAt: IsNull() }, { expiresAt: MoreThan(new Date()) }],
      order: { createdAt: 'DESC' },
      take: pg.take,
      skip: pg.skip,
    } as never);
    const staleNews = await fetchStaleTranslationFields(
      this.ds,
      'news_items',
      rows.map((n) => n.id),
    );
    return rows.map((n) =>
      this.presentNews(
        n,
        staleFieldsMatchingRow(
          n as unknown as Record<string, unknown>,
          staleNews.get(n.id),
        ),
      ),
    );
  }
  /** Manager read (GET /news/admin, categories.manage): the full list
   *  regardless of the visibility toggle, so the owner can manage
   *  news while the section is hidden. */
  async listNewsAdmin(page?: {
    limit?: unknown;
    offset?: unknown;
    page?: unknown;
  }) {
    const pg = parsePagination(page, 200);
    const rows = await this.news.find({
      order: { createdAt: 'DESC' },
      take: pg.take,
      skip: pg.skip,
    });
    return rows.map((n) => this.presentNews(n));
  }
  async createNews(user: AuthedUser, dto: NewsDto) {
    if (!dto.title?.trim() || !dto.body?.trim())
      throw new BadRequestException('العنوان والنص إجباريين');
    if (!dto.source?.trim())
      throw new BadRequestException(
        'المصدر إجباري — مفيش خبر من غير مصدر موثوق',
      );
    const clean = this.cleanNewsFields(dto);
    const saved = await this.news.save(
      this.news.create({
        title: dto.title.trim(),
        body: dto.body.trim(),
        source: dto.source.trim(),
        cat: dto.cat?.trim() || undefined,
        eventDate: clean.eventDate ?? null,
        location: dto.location?.trim() || null,
        expiresAt: clean.expiresAt ?? null,
        publishedBy: user.id,
      }),
    );
    // P2-1: نشر الخبر صف تدقيق (كان الحذف بس).
    await this.log(user.id, 'news.created', 'news', saved.id, {
      titleAr: saved.title,
      source: saved.source,
      cat: saved.cat ?? null,
    });
    return this.presentNews(saved);
  }
  async updateNews(id: string, dto: UpdateNewsDto, user?: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الخبر غير موجود');
    // ADV7 P2-N3: whitespace-only title/body/source is a 400, never
    // a silent no-op edit.
    for (const [key, val, label] of [
      ['title', dto.title, 'العنوان'],
      ['body', dto.body, 'النص'],
      ['source', dto.source, 'المصدر'],
    ] as const) {
      if (val !== undefined && !val?.trim())
        throw new BadRequestException(`${label} ماينفعش يكون فاضي`);
      void key;
    }
    const clean = this.cleanNewsFields(dto);
    // ADV7 P2-N3: locked-row read-modify-write — concurrent edits
    // serialise (no blind full-entity overwrite, no resurrection
    // after a concurrent delete), and date validation runs on the
    // MERGED final pair, not only the DTO pair.
    const { saved, before } = await this.ds.transaction(async (tx) => {
      const n = await tx.findOne(NewsItem, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!n) throw new NotFoundException('الخبر غير موجود');
      const beforeRow = {
        title: n.title,
        body: n.body,
        source: n.source,
        cat: n.cat ?? null,
      };
      const finalEvent =
        clean.eventDate !== undefined ? clean.eventDate : (n.eventDate ?? null);
      let finalExpiry =
        clean.expiresAt !== undefined
          ? clean.expiresAt
          : (n.expiresAt ?? null);
      // cleanNewsFields auto-derives +24h when eventDate rides
      // alone; against a STORED explicit expiry that would silently
      // extend it — refuse and make the editor move expiry too.
      if (
        dto.eventDate !== undefined &&
        dto.expiresAt === undefined &&
        n.expiresAt &&
        finalEvent &&
        new Date(n.expiresAt).getTime() < finalEvent.getTime()
      ) {
        throw new BadRequestException(
          'تاريخ الفعالية الجديد بعد انتهاء العرض المخزن — عدّل تاريخ انتهاء العرض معاه',
        );
      }
      if (
        dto.eventDate !== undefined &&
        dto.expiresAt === undefined &&
        n.expiresAt
      ) {
        finalExpiry = n.expiresAt;
      }
      if (
        finalEvent &&
        finalExpiry &&
        new Date(finalExpiry).getTime() < new Date(finalEvent).getTime()
      ) {
        throw new BadRequestException(
          'انتهاء عرض الفعالية ماينفعش يكون قبل تاريخها',
        );
      }
      if (dto.title?.trim()) n.title = dto.title.trim();
      if (dto.body?.trim()) n.body = dto.body.trim();
      if (dto.source?.trim()) n.source = dto.source.trim();
      // ADV7 P2-N3: cat:''/null actually clears the category.
      if (dto.cat !== undefined)
        n.cat = (dto.cat?.trim() || null) as never;
      n.eventDate = finalEvent;
      if (dto.location !== undefined)
        n.location = dto.location?.trim() || null;
      n.expiresAt = finalExpiry;
      const savedRow = await tx.save(n);
      return { saved: savedRow, before: beforeRow };
    });
    // P2-1: تعديل الخبر صف تدقيق بالنص قبل/بعد.
    if (user)
      await this.log(user.id, 'news.updated', 'news', id, {
        titleAr: saved.title,
        before,
        after: {
          title: saved.title,
          body: saved.body,
          source: saved.source,
          cat: saved.cat ?? null,
        },
      });
    return this.presentNews(saved);
  }
  async deleteNews(id: string, user: AuthedUser) {
    // حذف الخبر بكود المسار categories.manage (كان news.delete
    // فممنوح كود المسار يترفض في الخدمة وممنوح news.delete يترفض
    // عند الحارس — المنح ميت في الحالتين).
    await assertOwnerOrGranted(this.ds, user, ['categories.manage']);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الخبر غير موجود');
    // ADV7 P2-N3: delete under the same row lock updateNews takes.
    const n = await this.ds.transaction(async (tx) => {
      const row = await tx.findOne(NewsItem, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row) throw new NotFoundException('الخبر غير موجود');
      await tx.remove(row);
      return row;
    });
    // R64 (D5) — صف تدقيق بعد الحذف (الأسماء فقط).
    await this.log(user.id, 'news.deleted', 'news', id, { titleAr: n.title });
    return { deleted: true, id };
  }
  // ---------------- GOV DIRECTORY (P1-1) ----------------
  /** Server-stored directory: defaults only until first owner save;
   *  a saved empty list stays empty (deletions never resurrect). */
  async getGovDirectory() {
    const row = await this.config.findOne({
      where: { key: 'gov_directory' },
    });
    const parsed = parseGovDirectory(row?.value);
    return { entries: parsed ?? GOV_DIRECTORY_DEFAULTS, saved: !!parsed };
  }
  async saveGovDirectory(user: AuthedUser, dto: GovDirectoryDto) {
    await assertOwnerOrGranted(this.ds, user, ['categories.manage']);
    const entries = cleanGovDirectory(dto.entries);
    if (!entries)
      throw new BadRequestException(
        'بيانات الدليل الحكومي غير صحيحة — راجع أسماء الجهات ومجموعاتها',
      );
    // ADV7 P2-N4: advisory lock serialises the FIRST save too —
    // two concurrent first saves can no longer insert two
    // gov_directory rows (no unique key on app_config.key) or 500
    // on a migration index. CAS stays for the existing-row path.
    await this.ds.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        'gov_directory',
      ]);
      const repo = tx.getRepository(AppConfig);
      const row = await repo.findOne({ where: { key: 'gov_directory' } });
      if (row) {
        const claim = await repo.update(
          { key: 'gov_directory', value: row.value } as never,
          { value: { entries } } as never,
        );
        if (!claim.affected) {
          throw new ConflictException(
            'الدليل الحكومي اتعدّل في نفس اللحظة — حدّث الصفحة وراجع أحدث نسخة قبل الحفظ',
          );
        }
      } else {
        await repo.save(
          repo.create({
            key: 'gov_directory',
            value: { entries },
            description: 'Government directory (owner-managed)',
          }),
        );
      }
    });
    await this.log(
      user.id,
      'gov_directory.updated',
      'gov_directory',
      'gov_directory',
      {
        count: entries.length,
        names: entries.map((e) => e.name),
      },
    );
    return { entries, saved: true };
  }
  /** Public active ads — only approved, PAID campaigns inside
   *  their date window are served. R35 F-Ads (D-05, BINDING): the old
   *  comment ("owner APPROVAL is the ONLY gate — payment is never a
   *  filter, so an approved FREE ad is served exactly like a paid
   *  one") is OVERRIDDEN by the spec — every ad is paid while
   *  creating, and an unpaid ad never serves, approved or not. The
   *  response marks each ad `sponsored` (paid campaign) or `isFree`
   *  so the frontend never labels a free ad «ممول» (legacy rows
   *  only — no free ads are created any more). The date comparison
   *  is type-safe: Postgres `date` columns can arrive as JS Date
   *  objects, and `Date <= 'YYYY-MM-DD'` coerces to NaN (always
   *  false) — which used to hide every approved ad that had dates
   *  set. Dates are normalised to 'YYYY-MM-DD' strings before
   *  comparing. */
  async activeAds(
    sectionId?: string,
    zone?: string,
    type?: string,
    area?: string,
    requester?: AuthedUser,
    page?: { limit?: unknown; offset?: unknown; page?: unknown },
  ) {
    const today = dayStr(new Date())!;
    const toDay = (v: unknown): string | null =>
      dayStr(v as Date | string | null);
    const pg = parsePagination(page);
    // Classifieds-extra P2-5: قراءة محدودة — الحالة والفترة
    // الحالية في الاستعلام نفسه وسقف صلب للصفوف المحمّلة (كان
    // يحمّل كل المعتمَدة في كل طلب عام)، أحدث أولًا.
    // adv5 P2-6: section/type/area/zone filter in SQL, not after
    // truncating to the newest 2000 — an older matching ad was
    // invisible behind newer non-matching ones. NULL-target rows
    // still match every section/zone/area (existing semantics).
    // adv7 P2-3: candidate batches keep scanning until the page
    // is filled with SERVING ads or candidates run out — >2000
    // newer non-serving approved ads no longer starve older
    // serving ones off page one. Bounded: 500/batch; the SQL
    // prefilter below is a strict superset of "serving"
    // (paid-confirmed or listing), finishActiveAds still makes the
    // exact decision per row.
    // adv8 P2-9: the old flat 20k candidate cap truncated silently
    // (bare array, no signal). The cap now scales with the page
    // (need + 20k candidates) and hitting it with the page unfilled
    // is EXPLICIT: `scanTruncated` on the returned array (read by
    // unifiedAds into its body) and the X-Ads-Scan-Truncated header
    // on GET /ads/active. A filled page or exhausted candidates
    // report scanTruncated=false.
    const need = pg.skip + pg.take;
    const BATCH = 500;
    const MAX_CANDIDATES = need + 20000;
    const MAX_BATCHES = Math.ceil(MAX_CANDIDATES / BATCH);
    const collect = async (
      fetchBatch: (offset: number, take: number) => Promise<AdCampaign[]>,
    ) => {
      const collected: ReturnType<typeof publicAd>[] = [];
      let scanned = 0;
      let exhausted = false;
      for (let b = 0; b < MAX_BATCHES && collected.length < need; b++) {
        // classifieds8-proof: the last batch is clipped to the
        // remaining cap — ceil(MAX/BATCH) full batches overshot
        // candidateScanCap by up to BATCH-1 rows, so a scan that
        // stopped at cap+400 reported scanTruncated=false and a
        // cap it had not honoured.
        const take = Math.min(BATCH, MAX_CANDIDATES - scanned);
        if (take <= 0) break;
        const rows = await fetchBatch(scanned, take);
        if (!rows.length) {
          exhausted = true;
          break;
        }
        scanned += rows.length;
        const serving = await this.finishActiveAds(rows, {
          sectionId,
          zone,
          type,
          area,
          requester,
          pg: { take: rows.length, skip: 0 },
          today,
          toDay,
          collectAll: true,
        });
        collected.push(...(serving as typeof collected));
        if (rows.length < take) {
          exhausted = true;
          break;
        }
      }
      const scanTruncated = !exhausted && collected.length < need;
      return Object.assign(collected.slice(pg.skip, pg.skip + pg.take), {
        scanTruncated,
        candidateScanCap: MAX_CANDIDATES,
        candidatesScanned: scanned,
      });
    };
    if (typeof this.ads.createQueryBuilder !== 'function') {
      // Unit-fake path: same batching over find().
      return collect((offset, take) =>
        this.ads.find({
          where: { status: 'approved' },
          order: { createdAt: 'DESC' },
          take,
          skip: offset,
        } as never),
      );
    }
    const baseQb = () => {
      const qb = this.ads
        .createQueryBuilder('a')
        .where('a.status = :st', { st: 'approved' })
        .andWhere('a."startsAt" <= :today', { today })
        .andWhere('a."endsAt" >= :today', { today })
        // Superset of serving: paid-confirmed, or a listing (every
        // free exemption is a listing), or legacy kind-less rows.
        .andWhere(
          `((a."paidAmount" > 0 AND a."paymentStatus" IN ('verified', 'paid'))
            OR a.kind IS NULL OR a.kind = 'listing')`,
        )
        // Vendor gate superset: merged activity, or approved +
        // unfrozen (activation powers stay an in-memory decision).
        .andWhere(
          `EXISTS (SELECT 1 FROM vendors v WHERE v.id::text = a."vendorId"
             AND ((btrim(v."nameAr") = 'الإعلانات المبوبة'
                    AND EXISTS (SELECT 1 FROM categories mc
                      WHERE mc.id::text = v."categoryId"
                        AND mc.slug = 'classifieds'))
                  OR (v.status = 'approved'
                      AND v."activityFrozen" IS NOT TRUE)))`,
        )
        // Target section, when set, must exist, be active, and not
        // be government/news (exact rule in finishActiveAds).
        .andWhere(
          `(a."targetSectionId" IS NULL OR EXISTS (
             SELECT 1 FROM categories tc
             WHERE tc.id::text = a."targetSectionId"
               AND tc."isActive" IS NOT FALSE
               AND COALESCE(tc.slug, '') NOT IN ('government', 'news')))`,
        )
        // Creator canAds gate superset: no creator, creator row
        // exists with canAds not-off, or the off-toggle expired.
        .andWhere(
          `(a."createdById" IS NULL OR EXISTS (
             SELECT 1 FROM users u WHERE u.id::text = a."createdById"
               AND (u."canAds" IS NOT FALSE
                    OR (u."canAdsExpiresAt" IS NOT NULL
                        AND u."canAdsExpiresAt" <= now()))))`,
        );
      if (sectionId)
        qb.andWhere(
          '(a."targetSectionId" IS NULL OR a."targetSectionId" = :sectionId)',
          { sectionId },
        );
      if (type) qb.andWhere('a."adType" = :type', { type });
      if (zone)
        qb.andWhere('(a."targetZone" IS NULL OR a."targetZone" = :zone)', {
          zone,
        });
      if (area && area !== 'الكل')
        qb.andWhere("(a.area IS NULL OR a.area = 'الكل' OR a.area = :area)", {
          area,
        });
      return qb
        .orderBy('a."createdAt"', 'DESC')
        .addOrderBy('a.id', 'DESC');
    };
    return collect((offset, take) =>
      baseQb().take(take).skip(offset).getMany(),
    );
  }
  private async finishActiveAds(
    allIn: AdCampaign[],
    ctx: {
      sectionId?: string;
      zone?: string;
      type?: string;
      area?: string;
      requester?: AuthedUser;
      pg: { take: number; skip: number };
      rawServing?: boolean;
      today: string;
      toDay: (v: unknown) => string | null;
      collectAll?: boolean;
    },
  ) {
    const { sectionId, zone, type, area, requester, pg, today, toDay, rawServing } = ctx;
    const all = allIn.filter(
      (a) =>
        a.status === 'approved' &&
        (!sectionId || !a.targetSectionId || a.targetSectionId === sectionId) &&
        (!type || a.adType === type) &&
        (!zone || !a.targetZone || a.targetZone === zone) &&
        (!area ||
          area === 'الكل' ||
          !a.area ||
          a.area === 'الكل' ||
          a.area === area),
    );
    // D-05 + free listings (عقارات/مستعملة للمقيم، وجديدة تحت
    // نشاطها): شرط «منشور الآن» الواحد — نفس isAdCurrentlyServing
    // لكن مجمّعًا بلا استعلام لكل صف (P1-1/P1-6/P2-3).
    const cats = this.categories?.find ? await this.categories.find({}) : [];
    const catById = new Map(cats.map((c) => [c.id, c]));
    const realEstateCat = cats.find((c) => c.slug === 'real-estate');
    const carsCat = cats.find((c) => c.slug === 'cars');
    const classifiedsCat = cats.find((c) => c.slug === 'classifieds');
    const adVendorIds = [
      ...new Set(all.filter((a) => !!a.vendorId).map((a) => a.vendorId)),
    ];
    const adVendors = adVendorIds.length
      ? await this.vendors.find({ where: adVendorIds.map((id) => ({ id })) })
      : [];
    const adVendorById = new Map(adVendors.map((v) => [v.id, v]));
    const creatorIds = [
      ...new Set(all.map((a) => a.createdById).filter((x): x is string => !!x)),
    ];
    const creators =
      creatorIds.length && this.users?.find
        ? await this.users.find({
            where: creatorIds.map((id) => ({ id })),
            select: { id: true, canAds: true, canAdsExpiresAt: true },
          })
        : null;
    const creatorById = creators
      ? new Map(creators.map((u) => [u.id, u]))
      : null;
    const serving = (a: AdCampaign): boolean => {
      const start = toDay(a.startsAt);
      const end = toDay(a.endsAt);
      if (!start || start > today || !end || end < today) return false;
      const v = a.vendorId ? adVendorById.get(a.vendorId) : undefined;
      if (a.vendorId && !v) return false;
      const paidConfirmed =
        a.paidAmount != null &&
        Number(a.paidAmount) > 0 &&
        (a.paymentStatus === 'verified' || a.paymentStatus === 'paid');
      const free =
        this.isFreeAdWithVendor(
          a,
          v,
          realEstateCat?.id,
          carsCat?.id,
          classifiedsCat?.id,
        ) ||
        (a.kind === 'listing' &&
          Number(a.price) === 0 &&
          a.adType !== NEW_CAR_AD_TYPE);
      if (!free && !paidConfirmed) return false;
      // Coverage P2-12: fail closed on unreadable categories.
      if (!cats.length) return false;
      {
        const target = a.targetSectionId
          ? catById.get(a.targetSectionId)
          : undefined;
        if (a.targetSectionId && (!target || target.isActive === false))
          return false;
        if (target && ['government', 'news'].includes(target.slug))
          return false;
        const vendorCat = v?.categoryId ? catById.get(v.categoryId) : undefined;
        if (v?.categoryId && (!vendorCat || vendorCat.isActive === false))
          return false;
        if (vendorCat && ['government', 'news'].includes(vendorCat.slug))
          return false;
      }
      // P1-6 + Coverage P1-6: merged = name AND classifieds
      // category; every other vendor must be approved, unfrozen
      // and activation-powered.
      const merged =
        !!v &&
        (v.nameAr ?? '').trim() === 'الإعلانات المبوبة' &&
        catById.get(v.categoryId ?? '')?.slug === 'classifieds';
      if (v && !merged) {
        if (v.status !== 'approved' || isActivityFrozen(v)) return false;
        if (!this.vendorPowersOn(v)) return false;
      }
      // P1-6/P2-8: canAds موقوفة أو معلن محذوف = لا ظهور.
      if (a.createdById && creatorById) {
        const creator = creatorById.get(a.createdById);
        if (!creator) return false;
        if (!userToggleAllowed(creator.canAds, creator.canAdsExpiresAt))
          return false;
      }
      return true;
    };
    // i18n8 P1-1: stale manual ad twins masked in the public list.
    const staleAds = await fetchStaleTranslationFields(
      this.ds,
      'ad_campaigns',
      all.map((a) => a.id),
    );
    const servingRows = all
        .filter(serving)
        .filter(
          (a) =>
            (!sectionId ||
              !a.targetSectionId ||
              a.targetSectionId === sectionId) &&
            (!zone || !a.targetZone || a.targetZone === zone) &&
            (!type || a.adType === type) &&
            (!area ||
              area === 'الكل' ||
              !a.area ||
              a.area === 'الكل' ||
              a.area === area),
        )
        .map((a) => {
          const isFree =
            Number(a.price) === 0 &&
            (a.paidAmount == null || Number(a.paidAmount) === 0);
          return slimHeavyFields(
            {
              ...publicAd(
                a,
                !!requester,
                staleFieldsMatchingRow(
                  a as unknown as Record<string, unknown>,
                  staleAds.get(a.id),
                ),
              ),
              sponsored: !isFree,
              isFree,
            },
            { imageUrl: 'hasImage' },
          );
        });
    return ctx.collectAll || rawServing
      ? servingRows
      : paginateArray(servingRows, pg);
  }
  // ---------------- ADS MERGE (fix round 14, B4 — notes 36 + 12) ----------------
  /** The «النوع» list for the ONE merged ads section (AD_TYPES in
   *  entities.ts — ~26 general types, so ANY ad can pick a suitable
   *  type title). Public: the ad form reads it before creating. */
  adTypes() {
    return { types: [...AD_TYPES], count: AD_TYPES.length };
  }
  /** The target-area list (note 12): «الكل» FIRST, then every village
   *  name and every city name. Derived from the config ALREADY in the
   *  system — the delivery-fee zone names (the CITY_CONFIG zones:
   *  city / near villages / far villages) parsed into individual
   *  names, plus the bare place names vendors registered under their
   *  own `area` — NOT a new hardcoded list. The frontend reads this
   *  endpoint; if the zones or vendor areas change, the list follows
   *  without a code change. */
  // adv5 P2-7: adAreas loaded every vendor's area on every public
  // request and every ad create. 60s in-process cache; fee/vendor
  // edits show within a minute.
  private adAreasCache: {
    at: number;
    value: { areas: string[]; city: string; villages: string[] };
  } | null = null;
  async adAreas() {
    if (this.adAreasCache && Date.now() - this.adAreasCache.at < 60_000)
      return this.adAreasCache.value;
    const fees = await this.fees.find({
      where: { isActive: true },
      order: { createdAt: 'ASC' },
    });
    // R35 (S12-D-09): the city name is the owner-set config value, not a
    // hardcoded string — a renamed/cloned city flows through here.
    const cityRow = await this.config.findOne({
      where: { key: 'city.nameAr' },
    });
    const city = (cityRow?.value as { nameAr?: unknown } | null)?.nameAr;
    const cityName =
      typeof city === 'string' && city.trim() ? city : 'ديرب نجم';
    const villages: string[] = [];
    const push = (name: string) => {
      const n = name.trim();
      if (n && n !== cityName && !villages.includes(n)) villages.push(n);
    };
    for (const f of fees) {
      // R35 (F-D6): tier/group rows carry zoneId — they are not places
      // and never enter the area list. Per-village rows (zoneId null)
      // ARE the village names; no string-parsing of tier labels.
      if (f.zoneId) continue;
      push(f.placeName);
    }
    // Bare vendor area names (a vendor registers his own place): only
    // a bare place name counts — street/mall/road/«يغطي»/neighbourhood
    // labels are NOT village names and are skipped.
    // ADV5-GEO P2-7: approved vendors only (pending/rejected area
    // names leaked into the public targeting list), distinct areas
    // bounded in SQL instead of loading every vendor row.
    const vendors = await this.vendors
      .createQueryBuilder('v')
      .select('DISTINCT v.area', 'area')
      .where("v.status = 'approved'")
      .andWhere('v.area IS NOT NULL')
      .take(500)
      .getRawMany<{ area: string }>();
    for (const v of vendors) {
      const area = (v.area ?? '').trim();
      if (!area) continue;
      if (
        [
          '—',
          '/',
          'شارع',
          'مول',
          'طريق',
          'سوق',
          'برج',
          'حي ',
          'أونلاين',
          'يغطي',
          'وسط البلد',
          'أطراف المدينة',
        ].some((p) => area.includes(p))
      )
        continue;
      if (area.length > 30) continue;
      push(area);
    }
    const value = {
      areas: ['الكل', cityName, ...villages],
      city: cityName,
      villages,
    };
    this.adAreasCache = { at: Date.now(), value };
    return value;
  }
  /** THE single ads source (note 36, merged in fix round 15, R-18):
   *  the classifieds section is ONE activity — «الإعلانات المبوبة» —
   *  which replaced the two legacy activities «إعلانات أهالي ديرب» and
   *  «سوق ديرب المستعمل» (seed + boot heal in seed.ts). Every approved
   *  campaign (paid/promotional AND general community ads) comes from
   *  the single ad_campaigns table; the «النوع» field is what
   *  distinguishes a market ad (بيع/شراء/…) from a general ad. No ad
   *  record is lost in the merge — the table is unchanged, only the
   *  section is unified. The frontend renders ONE section from this
   *  endpoint (or GET /ads/active with the same filters) instead of
   *  two. */
  async unifiedAds(
    type?: string,
    area?: string,
    requester?: AuthedUser,
    page?: { limit?: unknown; offset?: unknown; page?: unknown },
  ) {
    const ads = await this.activeAds(
      undefined,
      undefined,
      type,
      area,
      requester,
      page,
    );
    return {
      section: 'unified',
      sectionNameAr: 'الإعلانات المبوبة',
      mergedFrom: ['إعلانات أهالي ديرب', 'سوق ديرب المستعمل'],
      count: ads.length,
      // adv8 P2-9: explicit truncation signal in the body.
      scanTruncated:
        (ads as { scanTruncated?: boolean }).scanTruncated ?? false,
      candidateScanCap:
        (ads as { candidateScanCap?: number }).candidateScanCap ?? null,
      ads,
    };
  }
  async reviewAd(
    id: string,
    user: AuthedUser,
    status: 'approved' | 'rejected' | 'stopped' | 'banned',
    note?: string,
    banOwner = false,
  ) {
    // Ultimate-business audit: the route body is an inline type (no
    // DTO pipe), so an arbitrary status string was stored verbatim.
    if (!['approved', 'rejected', 'stopped', 'banned'].includes(status)) {
      throw new BadRequestException(
        'حالة مراجعة الإعلان لازم تكون: موافقة أو رفض أو إيقاف أو حظر',
      );
    }
    if (note !== undefined && note !== null && typeof note !== 'string') {
      throw new BadRequestException('ملاحظة المراجعة لازم تكون نصًا');
    }
    if (typeof note === 'string' && note.length > 2000) {
      throw new BadRequestException(
        'ملاحظة المراجعة طويلة أوي — الحد الأقصى 2000 حرف',
      );
    }
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الإعلان غير موجود');
    const a = await this.ads.findOne({ where: { id } });
    if (!a) throw new NotFoundException('الإعلان غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    // A delegated ads.manage holder may not review his OWN ad (his
    // listing, or his activity's campaign) — approval is the owner's
    // gate, and a free listing has no payment gate behind it.
    await assertNotSelfDealing(this.ds, user, a.createdById);
    const _adVendor = a.vendorId
      ? await this.vendors.findOne({ where: { id: a.vendorId } })
      : null;
    if (_adVendor) await assertNotSelfDealing(this.ds, user, _adVendor.ownerId);
    // Route code ads.manage, service-enforced per row vendor (same
    // as updateAd/deleteAd): owner / platform delegate unchanged,
    // explicit ads.manage team grant at THIS ad's vendor passes,
    // other activity / vendor-less ad = 403 on a team grant.
    await assertOwnerOrGrantedForVendor(this.ds, user, a.vendorId, [
      'ads.manage',
    ]);
    // Coverage P2-12 + adv7 P1-3: same-status re-review is
    // idempotent (no repeat log/bell, no duration shift) but no
    // longer a blind no-op — it HEALS ledger/paymentStatus left
    // inconsistent by a half-landed earlier attempt, in one tx.
    if (a.status === status && !banOwner) {
      const healedRes = await applyAdReview(
        this.ds,
        {
          ads: this.ads,
          adPayments: this.adPayments,
          vendors: this.vendors,
          categories: this.categories,
        },
        { adId: id, status, reviewerId: user.id, expectedPrevStatus: a.status },
      );
      return {
        ...healedRes.ad,
        bannedSiblingIds: [],
        deduped: true,
        healed: healedRes.healed,
      };
    }
    // Coverage P2-12: approving into a dead section / frozen or
    // unactivated vendor / canAds-off advertiser burns the paid
    // window on an ad that can never serve — refuse up front.
    if (status === 'approved') {
      const cats = await this.categories.find({});
      const catById = new Map(cats.map((c) => [c.id, c]));
      const target = a.targetSectionId
        ? catById.get(a.targetSectionId)
        : undefined;
      if (a.targetSectionId && (!target || target.isActive === false)) {
        throw new BadRequestException(
          'قسم الإعلان معطّل حاليًا — الاعتماد دلوقتي هيحرق مدة الإعلان من غير ظهور؛ فعّل القسم الأول',
        );
      }
      if (_adVendor && !(await this.isMergedAdsActivity(_adVendor))) {
        if (_adVendor.status !== 'approved' || isActivityFrozen(_adVendor)) {
          throw new BadRequestException(
            'نشاط الإعلان مش معتمد أو مجمّد — الاعتماد دلوقتي هيحرق مدة الإعلان من غير ظهور',
          );
        }
        if (!this.vendorPowersOn(_adVendor)) {
          throw new BadRequestException(
            'صلاحيات نشاط الإعلان مش مفعّلة — الاعتماد دلوقتي هيحرق مدة الإعلان من غير ظهور',
          );
        }
      }
      if (a.createdById) {
        const creator = await this.users.findOne({
          where: { id: a.createdById },
        });
        if (
          creator &&
          !userToggleAllowed(creator.canAds, creator.canAdsExpiresAt)
        ) {
          throw new BadRequestException(
            'إعلانات المعلن موقوفة من مالك المنصة — الاعتماد دلوقتي هيحرق مدة الإعلان من غير ظهور',
          );
        }
      }
    }
    // أحمد 2026-12-09 («شيلها من الكود»): رسم نشر العقارات اتشال —
    // مفيش بوابة رسم هنا بعد كده؛ اعتماد إعلان عقاري زي أي إعلان
    // (المالك يعتمد/يرفض). الإعفاء بالنوع/القسم/التاجر
    // (isFreeListing — عقارات + بيع سيارات مستعملة/جديدة) — إعلان
    // مجاني لازم ميدخلش بوابة D-05 تحت.
    const _r35isEstate = await this.isFreeListing(a);
    // Classifieds-extra P1-2: صف «سيارات جديدة» قديم/محوَّل تحت
    // غير نشاط سيارات جديدة لا يُعتمد مجانًا أبدًا.
    if (
      status === 'approved' &&
      a.kind === 'listing' &&
      a.adType === NEW_CAR_AD_TYPE &&
      !_r35isEstate &&
      !(
        a.paidAmount != null &&
        Number(a.paidAmount) > 0 &&
        a.paymentStatus === 'verified'
      )
    ) {
      throw new BadRequestException(
        'إعلان السيارات الجديدة لازم يكون تحت نشاط سيارات جديدة مفعَّل — ماينفعش يتعتمد كإعلان مقيم مجاني',
      );
    }
    // R35 F-Ads (D-05/D2): payment is enforced BEFORE approval —
    // an unpaid ad (or one with no receipt) can never be approved
    // into public visibility, even a legacy pre-R35 row. Free
    // listings are exempt (D-80) — their D-01 gate above decides.
    // A2-05 (2026-12-17): banned is terminal for approval — a banned
    // ad used to resurrect to approved+verified with a fresh ledger
    // row. (Reject/stop remain owner corrections; approval does not.)
    if (status === 'approved' && a.status === 'banned') {
      throw new BadRequestException(
        'الإعلان ده محظور — الحظر نهائي وماينفعش يتعتمد بعده',
      );
    }
    // A2-05: period sanity for EVERY approval (free listings too).
    if (status === 'approved') {
      const _today = dayStr(new Date())!;
      const _start = a.startsAt ? dayStr(a.startsAt) : null;
      const _end = a.endsAt ? dayStr(a.endsAt) : null;
      if (_start && _end && _end < _start) {
        throw new BadRequestException(
          'الإعلان ده ماينفعش يتعتمد: تاريخ نهايته قبل تاريخ بدايته',
        );
      }
      if (_end && _end < _today) {
        throw new BadRequestException(
          'الإعلان ده ماينفعش يتعتمد: فترته انتهت خلاص — اعمل إعلان جديد بفترة جديدة',
        );
      }
    }
    if (status === 'approved' && !_r35isEstate) {
      // Classifieds-extra P1-4: إعلان بطاقة مسوّى (verified بلا
      // رقم إيصال يدوي) بديل كامل عن الإيصال — كان يُرفض دائمًا
      // رغم تحصيل المال.
      const cardVerified =
        a.paymentMethod === 'card_gateway' && a.paymentStatus === 'verified';
      if (
        a.paidAmount == null ||
        Number(a.paidAmount) <= 0 ||
        (!a.receiptNumber && !cardVerified) ||
        a.paymentStatus === 'unpaid'
      ) {
        throw new BadRequestException(
          'الإعلان ده ماينفعش يتعتمد: ما اتدفعش وقت إنشائه (محتاج إيصال دفع)',
        );
      }
      // A2-05: partial payment is not the package price — approving
      // 1 EGP against a 200 EGP package verified it and booked
      // revenue. The confirmed amount must cover the price.
      if (Number(a.paidAmount) < Number(a.price)) {
        throw new BadRequestException(
          `الإعلان ده ماينفعش يتعتمد: المدفوع (${Number(a.paidAmount)} جنيه) أقل من سعر الباقة (${Number(a.price)} جنيه)`,
        );
      }
      // D3 backstop: an approved ad without dates would live forever.
      // Gap ops C: the backfilled window also starts at approval
      // (a past stored start must not eat the package days) — only
      // a future-scheduled start is kept.
      if (!a.startsAt || !a.endsAt) {
        const pkg = await this.adPackage(a.package);
        const todayD = dayStr(new Date())!;
        const storedStart = a.startsAt ? dayStr(a.startsAt) : null;
        const storedEnd = a.endsAt ? dayStr(a.endsAt) : null;
        const start =
          storedStart && isRealDateStr(storedStart) && storedStart > todayD
            ? storedStart
            : todayD;
        a.startsAt = start;
        a.endsAt =
          storedEnd && isRealDateStr(storedEnd) && storedEnd >= start
            ? storedEnd
            : addCalendarDays(start, pkg.days);
      }
    }
    // Gap ops C (2026-12-17): the window was minted at creation
    // (pending), so every day the ad waited for approval was eaten
    // from the paid duration — a 30-day ad approved after 20 days
    // served only 10. On approval from pending, shift the whole
    // window so it starts today with its full stored duration.
    // A future-scheduled start is the advertiser's choice and is
    // kept; re-approving an already-approved/stopped/rejected ad
    // never extends it.
    if (status === 'approved' && a.status === 'pending') {
      const todayD = dayStr(new Date())!;
      const start = a.startsAt ? dayStr(a.startsAt) : null;
      const end = a.endsAt ? dayStr(a.endsAt) : null;
      if (
        start &&
        end &&
        isRealDateStr(start) &&
        isRealDateStr(end) &&
        end >= start &&
        start < todayD
      ) {
        a.startsAt = todayD;
        a.endsAt = addCalendarDays(todayD, calendarDayDiff(start, end));
      }
    }
    // adv7 P1-1/P1-2/P1-3: status claim + ledger insert/remove +
    // paymentStatus + banOwner siblings move in ONE transaction
    // (shared core with the reports ban path, ad-review-tx.ts).
    // banOwner on a legacy resident ad (createdById NULL) under
    // the shared merged activity bans NO siblings — the vendorId
    // key there is every resident at once.
    const prevStatus = a.status;
    const applied = await applyAdReview(
      this.ds,
      {
        ads: this.ads,
        adPayments: this.adPayments,
        vendors: this.vendors,
        categories: this.categories,
      },
      {
        adId: id,
        status,
        reviewerId: user.id,
        note,
        banOwner,
        startsAt: a.startsAt ?? null,
        endsAt: a.endsAt ?? null,
        expectedPrevStatus: prevStatus,
      },
    );
    Object.assign(a, applied.ad);
    const bannedSiblingIds = applied.bannedSiblingIds;
    for (const sib of applied.bannedSiblings) {
      await this.log(user.id, 'ad.banned', 'ad_campaign', sib.id, {
        vendorId: sib.vendorId,
        bannedWithAdvertiser: id,
      });
    }
    await this.log(user.id, `ad.${status}`, 'ad_campaign', id, {
      vendorId: a.vendorId,
      price: Number(a.price),
    });
    const v = await this.vendors.findOne({ where: { id: a.vendorId } });
    // adv5 P2-5: approval of an ad that still cannot serve (vendor
    // suspended / section disabled / future start / canAds off)
    // must not claim it is visible now.
    const nowServing =
      status === 'approved' ? await this.isAdCurrentlyServing(a) : false;
    const approvedText = (who: string) =>
      nowServing
        ? who + ' أصبح ظاهرًا الآن — الردود هتوصلك إشعارات هنا'
        : who +
          ' اتوافق عليه، وهيظهر أول ما تتوفر شروط النشر (فترة الإعلان وحالة النشاط والقسم)';
    // أحمد 2026-12-11: المعلن العميل (تحت النشاط المدمج) لازم يوصله
    // إشعار نتيجة المراجعة هو نفسه، مش صاحب النشاط المدمج بس.
    if (a.createdById && (!v || a.createdById !== v.ownerId)) {
      await this.notify(
        a.createdById,
        'ad',
        status === 'approved'
          ? 'تمت الموافقة على إعلانك'
          : status === 'rejected'
            ? 'تم رفض إعلانك'
            : 'تم إيقاف إعلانك',
        status === 'approved'
          ? approvedText('إعلانك «' + a.titleAr + '»')
          : `إعلانك «${a.titleAr}» — ${note ?? 'راجعه المالك'}`,
        { adId: id, vendorId: a.vendorId },
      );
    }
    if (v) {
      await this.notify(
        v.ownerId,
        'ad',
        status === 'approved'
          ? 'تمت الموافقة على إعلانك'
          : status === 'rejected'
            ? 'تم رفض إعلانك'
            : 'تم إيقاف إعلانك',
        status === 'approved'
          ? approvedText('إعلان «' + a.titleAr + '» من «' + v.nameAr + '»')
          : `إعلان «${a.titleAr}» من «${v.nameAr}» — ${note ?? 'راجعه المالك'}`,
        // F3 — the vendor's own notification carries NO action metadata.
        // Fix round 15 (B-03): it also carries the merchant name.
        { adId: id, merchantName: v.nameAr, vendorId: a.vendorId },
      );
    }
    return {
      ...a,
      bannedSiblingIds,
      healed: applied.healed,
      banOwnerSkippedNoIdentity: applied.banOwnerSkippedNoIdentity,
    };
  }
  /** F32 api-contract (F3): a single-ad read serves the PUBLIC shape
   *  unless the reader is the owner, the ad's creator, or the owning
   *  vendor — anyone else (another customer/vendor/courier with
   *  ads.view) must never see the receipt evidence or internal fields. */
  async getAd(id: string, requester?: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الإعلان غير موجود');
    const a = await this.ads.findOne({ where: { id } });
    if (!a) throw new NotFoundException('الإعلان غير موجود');
    // Security review 2026-12-21: an UNPUBLISHED ad (pending /
    // rejected / stopped / banned — anything not approved) must not
    // be readable by UUID guessing. Only its creator, the owning
    // vendor, or the platform admin may read it; everyone else
    // (guest included) gets the same 404 as a nonexistent ad.
    // Classifieds-extra P2-3: القراءة المفردة بنفس شرط «منشور
    // الآن» كالقائمة — منتهي/لم يبدأ/غير مؤكد الدفع/نشاط موقوف
    // لا يُقرأ برقمه ولا يسرّب رقم التواصل. المالك/المنشئ/صاحب
    // النشاط يقرؤون صفهم دائمًا.
    if (!requester) {
      if (!(await this.isAdCurrentlyServing(a)))
        throw new NotFoundException('الإعلان غير موجود');
      return publicAd(
        a,
        false,
        staleFieldsMatchingRow(
          a as unknown as Record<string, unknown>,
          (
            await fetchStaleTranslationFields(this.ds, 'ad_campaigns', [a.id])
          ).get(a.id),
        ),
      );
    }
    const me = await this.users.findOne({ where: { id: requester.id } });
    if (me?.role === 'admin') return a;
    if (a.createdById && a.createdById === requester.id) return a;
    const v = await this.vendors.findOne({ where: { id: a.vendorId } });
    if (v && v.ownerId === requester.id) return a;
    if (!(await this.isAdCurrentlyServing(a)))
      throw new NotFoundException('الإعلان غير موجود');
    // القارئ مسجَّل بس مش صاحب الإعلان — الشكل العام مع رقم
    // التواصل ظاهر (أحمد 2026-12-09: أرقام للمسجلين بس).
    return publicAd(
      a,
      true,
      staleFieldsMatchingRow(
        a as unknown as Record<string, unknown>,
        (
          await fetchStaleTranslationFields(this.ds, 'ad_campaigns', [a.id])
        ).get(a.id),
      ),
    );
  }
  /** Owner hard-delete of an ad campaign (Ahmed 2026-11-28: the owner
   *  can delete ANYTHING). Removes the campaign row entirely — it
   *  disappears from the public lists, the review queue and the
   *  «كل الإعلانات» list. Fix round 9, N7 — POLICY REVERSED (round 7
   *  said deletion is not a refund and the ledger survived; the round-8
   *  live re-check reversed it): deleting an approved paid campaign
   *  REVERSES its ledger entry, so the campaign's ad_payments rows go
   *  with it and revenuePaidTotal / paidCampaignsEver drop back.
   *  Audit-logged, including the reversal. */
  /** R45 (owner-options C8) — owner edit of an ad / listing (title,
   *  description, item price, area, type, contact phone, size,
   *  features, image). No PATCH route existed: review only took a
   *  status, so a listing with a wrong price or title could only be
   *  banned or deleted. Admin-only (DB role, like deleteTicket);
   *  the campaign package `price` is NOT editable here (server
   *  re-prices packages from its own store). */
  async updateAd(
    id: string,
    user: AuthedUser,
    dto: AdUpdateBodyDto,
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الإعلان غير موجود');
    const a = await this.ads.findOne({ where: { id } });
    if (!a) throw new NotFoundException('الإعلان غير موجود');
    const _updVendor = a.vendorId
      ? await this.vendors.findOne({ where: { id: a.vendorId } })
      : null;
    // adv5 P2-2: the advertiser himself could neither edit nor
    // delete his own ad (ads.manage only) — no self-removal of his
    // contact number, no renewal fix. Creator / owning vendor is
    // the self path; everyone else keeps the ads.manage gate +
    // self-dealing rules exactly as before.
    const isSelfAd =
      (a.createdById != null && a.createdById === user.id) ||
      (_updVendor != null &&
        _updVendor.nameAr !== 'الإعلانات المبوبة' &&
        _updVendor.ownerId === user.id);
    if (!isSelfAd) {
      // Route guard is Jwt-only now (self path); the ads.manage
      // option veto the guard used to apply is enforced here for
      // the delegated path (platform owner exempt, as in guard).
      const actor = await this.users.findOne({ where: { id: user.id } });
      if (
        platformAuthorityLevel(actor) !== 'platform-owner' &&
        (await platformOptionVeto(this.ds, user.id, ['ads.manage']))
      )
        throw new ForbiddenException('الخيار ده معطّل حاليًا (ads.manage)');
      await assertOwnerOrGrantedForVendor(this.ds, user, a.vendorId, [
        'ads.manage',
      ]);
      await assertNotSelfDealing(this.ds, user, a.createdById);
      if (_updVendor)
        await assertNotSelfDealing(this.ds, user, _updVendor.ownerId);
    }
    const asText = (key: string, val: unknown): string | null => {
      if (val === null) return null;
      if (typeof val !== 'string')
        throw new BadRequestException(`قيمة «${key}» لازم تكون نصًا`);
      return val.trim();
    };
    // Gap ops F (2026-12-17): collect ONLY the edited fields and
    // write them with a CAS on the status read above. The old
    // full-row save overwrote a concurrent review decision
    // (status/paymentStatus/window) with the stale snapshot — an
    // ad banned/rejected a moment earlier came back pending with
    // its old payment state. A status change now 409s for re-read.
    const patch: Record<string, unknown> = {};
    // Classifieds-extra P2-2: حدود طول + قوائم بيضاء كالإنشاء.
    const capped = (key: string, val: unknown, max: number): string | null => {
      const t = asText(key, val);
      if (t != null && t.length > max)
        throw new BadRequestException(
          `قيمة «${key}» طويلة أوي — الحد الأقصى ${max} حرف`,
        );
      return t;
    };
    if (dto.titleAr !== undefined) {
      const t = capped('titleAr', dto.titleAr, 255);
      if (!t)
        throw new BadRequestException('العنوان بالعربية ماينفعش يكون فاضي');
      patch.titleAr = t;
    }
    if (dto.description !== undefined)
      patch.description = capped('description', dto.description, 5000);
    if (dto.area !== undefined) {
      const area = capped('area', dto.area, 255);
      if (area != null) {
        const { areas } = await this.adAreas();
        if (!areas.includes(area))
          throw new BadRequestException(
            `المنطقة لازم تكون واحدة من: ${areas.join('، ')}`,
          );
      }
      patch.area = area;
    }
    if (dto.adType !== undefined) {
      const adType = capped('adType', dto.adType, 255);
      if (
        adType != null &&
        !AD_TYPES.includes(adType) &&
        !ESTATE_AD_TYPES.includes(adType)
      )
        throw new BadRequestException(
          `نوع الإعلان لازم يكون واحد من: ${AD_TYPES.join('، ')}`,
        );
      // تحويل النوع لا يفتح إعفاءً: إعلان مدفوع غير مدفوع يتحوّل
      // لنوع مجاني (عقاري/مستعملة) أو «جديدة» يُرفض — التصنيف
      // المدفوع/المجاني ثابت بعد الإنشاء إلا باعتماد مدفوع مؤكد.
      if (adType != null && adType !== a.adType) {
        const wasFree = await this.isFreeListing(a);
        const becomesFree = await this.isFreeListing({
          ...a,
          adType,
        });
        const paidConfirmed =
          a.paidAmount != null &&
          Number(a.paidAmount) > 0 &&
          (a.paymentStatus === 'verified' || a.paymentStatus === 'paid');
        if (!wasFree && becomesFree && !paidConfirmed)
          throw new BadRequestException(
            'ماينفعش تحوّل إعلان مدفوع غير مدفوع لنوع مجاني — اعمل إعلان جديد بالنوع الصح',
          );
        if (adType === NEW_CAR_AD_TYPE && a.kind === 'listing') {
          const carsCat = await this.categories.findOne({
            where: { slug: 'cars' },
          });
          const v = _updVendor;
          if (
            !v ||
            !carsCat ||
            v.categoryId !== carsCat.id ||
            v.carsKind !== 'new' ||
            !this.vendorPowersOn(v)
          )
            throw new BadRequestException(
              'إعلان السيارات الجديدة لازم يكون تحت نشاط سيارات جديدة مفعَّل',
            );
        }
      }
      // Coverage P1-10: adType cannot be nulled out (that erased
      // the paid/free classification).
      if (adType == null && a.adType != null) {
        throw new BadRequestException(
          'نوع الإعلان ماينفعش يتمسح — اختر النوع الصح بدل حذفه',
        );
      }
      patch.adType = adType;
    }
    if (dto.contactPhone !== undefined) {
      const phone = capped('contactPhone', dto.contactPhone, 32);
      if (phone) {
        if (!isEgyptianMobile(phone))
          throw new BadRequestException(
            'رقم التواصل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)',
          );
        patch.contactPhone = normalizeEgyptianPhone(phone);
      } else patch.contactPhone = phone;
    }
    if (dto.features !== undefined)
      patch.features = capped('features', dto.features, 5000);
    if (dto.imageUrl !== undefined) {
      const img = asText('imageUrl', dto.imageUrl);
      if (!isSafePublicImageUrl(img)) {
        throw new BadRequestException(PUBLIC_IMAGE_URL_ERROR_AR);
      }
      patch.imageUrl = img;
    }
    if (dto.itemPrice !== undefined) {
      // adv5 P2-4: creation requires itemPrice > 0 for a listing;
      // update accepted 0/null and blanked the sale price.
      if (
        a.kind === 'listing' &&
        (dto.itemPrice === null ||
          typeof dto.itemPrice !== 'number' ||
          !Number.isFinite(dto.itemPrice) ||
          dto.itemPrice <= 0)
      )
        throw new BadRequestException(
          'سعر بيع السلعة إجباري وأكبر من صفر للإعلان المبوب',
        );
      if (
        dto.itemPrice === null ||
        typeof dto.itemPrice !== 'number' ||
        !Number.isFinite(dto.itemPrice) ||
        dto.itemPrice <= 0 ||
        dto.itemPrice > 9999999999.99
      )
        throw new BadRequestException(
          'سعر السلعة لازم يكون أكبر من صفر وبحد أقصى معقول — وماينفعش يتمسح',
        );
      patch.itemPrice = dto.itemPrice;
    }
    if (dto.sizeSqm !== undefined) {
      if (
        dto.sizeSqm !== null &&
        (!Number.isInteger(dto.sizeSqm) ||
          (dto.sizeSqm as number) < 1 ||
          (dto.sizeSqm as number) > 1000000)
      )
        throw new BadRequestException(
          'المساحة بالمتر لازم تكون عددًا صحيحًا من 1 إلى 1000000',
        );
      patch.sizeSqm = dto.sizeSqm;
    }
    // Coverage P1-10 + adv5 P2-4: empty/no-change patch is a
    // no-op; content edits to an APPROVED ad return it to pending
    // re-review, except platform-owner identity edits in place.
    const changed = Object.entries(patch).some(
      ([k, v]) => (a as unknown as Record<string, unknown>)[k] !== v,
    );
    if (!changed) return a;
    if (a.status === 'approved') {
      const actor = await this.users.findOne({ where: { id: user.id } });
      if (platformAuthorityLevel(actor) !== 'platform-owner') {
        patch.status = 'pending';
        (patch as Record<string, unknown>).pendingEscalatedAt = null;
      }
    }
    {
      const claim = await this.ads.update({ id, status: a.status }, patch);
      if (!claim.affected) {
        throw new ConflictException(
          'حالة الإعلان اتغيرت في نفس اللحظة — حدّث الصفحة وراجع الحالة الحالية قبل ما تعدّل',
        );
      }
      Object.assign(a, patch);
    }
    const saved = a;
    await this.log(user.id, 'ad.updated', 'ad_campaign', id, {
      vendorId: a.vendorId,
      titleAr: a.titleAr,
    });
    // Sections audit: an owner edit to someone's ad was silent.
    const _adTarget =
      a.createdById ??
      (await this.vendors.findOne({ where: { id: a.vendorId } }))?.ownerId;
    if (_adTarget && _adTarget !== user.id) {
      await this.notify(
        _adTarget,
        'ad',
        'اتعدّل إعلانك',
        `مالك المنصة عدّل إعلانك «${a.titleAr}»${a.status === 'pending' ? ' — ورجع لمراجعة الاعتماد قبل ما يظهر تاني' : ' — راجعه من لوحتك'}`,
        { adId: a.id, vendorId: a.vendorId, senderName: 'مالك المنصة' },
      );
    }
    return saved;
  }
  async deleteAd(id: string, user: AuthedUser) {
    // حذف الإعلان بكود المسار ads.manage (كان ads.delete في
    // الخدمة فالمنح ميت من الطرفين): موظف منصة ممنوح، أو موظف
    // فريق نشاط الإعلان بمنح صريح لنطاقه فقط.
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الإعلان غير موجود');
    const a = await this.ads.findOne({ where: { id } });
    if (!a) throw new NotFoundException('الإعلان غير موجود');
    const _delVendor = a.vendorId
      ? await this.vendors.findOne({ where: { id: a.vendorId } })
      : null;
    const isSelfAd =
      (a.createdById != null && a.createdById === user.id) ||
      (_delVendor != null &&
        _delVendor.nameAr !== 'الإعلانات المبوبة' &&
        _delVendor.ownerId === user.id);
    if (!isSelfAd) {
      // Route guard is Jwt-only now (self path); the ads.manage
      // option veto the guard used to apply is enforced here for
      // the delegated path (platform owner exempt, as in guard).
      const actor = await this.users.findOne({ where: { id: user.id } });
      if (
        platformAuthorityLevel(actor) !== 'platform-owner' &&
        (await platformOptionVeto(this.ds, user.id, ['ads.manage']))
      )
        throw new ForbiddenException('الخيار ده معطّل حاليًا (ads.manage)');
      await assertOwnerOrGrantedForVendor(this.ds, user, a.vendorId, [
        'ads.manage',
      ]);
      await assertNotSelfDealing(this.ds, user, a.createdById);
      if (_delVendor)
        await assertNotSelfDealing(this.ds, user, _delVendor.ownerId);
    }
    // Gap ops F (2026-12-17): the delete used to read the ad, strip
    // its ledger/receipts, then remove the stale row — a review
    // decision landing in between was silently overwritten (an
    // approved ad deleted with its fresh ledger row orphaned, or
    // the decision reversed without trace). Now the row is locked
    // and re-read inside one transaction with the ledger/receipt
    // reversal; if the status moved since the read above, 409 for
    // re-read and nothing is touched. reviewAd's CAS blocks on the
    // row lock, then fails its status claim once the row is gone.
    const prevStatus = a.status;
    let ledgerRows: AdPayment[] = [];
    if (typeof this.ds?.transaction === 'function') {
      await this.ds.transaction(async (mgr: EntityManager) => {
        const locked = await mgr.findOne(AdCampaign, {
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!locked || locked.status !== prevStatus) {
          throw new ConflictException(
            'حالة الإعلان اتغيرت في نفس اللحظة — حدّث الصفحة وراجع الحالة الحالية قبل ما تحذف',
          );
        }
        ledgerRows = await mgr
          .getRepository(AdPayment)
          .find({ where: { adId: id } });
        if (ledgerRows.length)
          await mgr.getRepository(AdPayment).remove(ledgerRows);
        // R35 (D-01) — the listing-fee receipt rows go with the
        // campaign (same reversal policy as the ledger).
        await mgr
          .getRepository(PaymentReceipt)
          .delete({ kind: 'ad', adId: id });
        await mgr.getRepository(AdCampaign).remove(locked);
      });
    } else {
      // Unit fakes without a DataSource transaction: CAS claim on
      // the status read above before touching ledger/receipts.
      const claim = await this.ads.update(
        { id, status: prevStatus },
        { status: prevStatus },
      );
      if (!claim.affected) {
        throw new ConflictException(
          'حالة الإعلان اتغيرت في نفس اللحظة — حدّث الصفحة وراجع الحالة الحالية قبل ما تحذف',
        );
      }
      ledgerRows = await this.adPayments.find({ where: { adId: id } });
      if (ledgerRows.length) await this.adPayments.remove(ledgerRows);
      await this.adReceipts.delete({ kind: 'ad', adId: id });
      await this.ads.remove(a);
    }
    const reversedAmount = ledgerRows.reduce((s, p) => s + Number(p.amount), 0);
    const _delTarget =
      a.createdById ??
      (await this.vendors.findOne({ where: { id: a.vendorId } }))?.ownerId;
    const _delTitle = a.titleAr;
    // Sections audit: deleting someone's ad (and reversing its
    // ledger) told the advertiser nothing.
    if (_delTarget && _delTarget !== user.id) {
      await this.notify(
        _delTarget,
        'ad',
        'اتحذف إعلانك',
        `مالك المنصة حذف إعلانك «${_delTitle}»${ledgerRows.length ? ` — واتعكس مبلغ ${reversedAmount} جنيه من دفتر الإعلان` : ''}`,
        { vendorId: a.vendorId, senderName: 'مالك المنصة' },
      );
    }
    await this.log(user.id, 'ad.deleted', 'ad_campaign', id, {
      vendorId: a.vendorId,
      titleAr: a.titleAr,
    });
    if (ledgerRows.length) {
      await this.log(user.id, 'ad.ledger_reversed', 'ad_campaign', id, {
        vendorId: a.vendorId,
        titleAr: a.titleAr,
        amount: reversedAmount,
        rows: ledgerRows.length,
      });
    }
    return {
      deleted: true,
      adId: id,
      ledgerReversed: ledgerRows.length,
      reversedAmount,
    };
  }
  /** Owner hard-delete of a support ticket (fix round 4, G2 — contract
   *  pin: DELETE /tickets/:id, owner-only, same pattern as
   *  DELETE /orders/:id and DELETE /bookings/:id). Deletes the ticket
   *  row plus its replies and internal notes; writes one audit entry
   *  (`ticket.deleted`); the audit log itself is NEVER deleted. The
   *  DB role is checked here (not just the JWT claim) so no custom
   *  role that somehow holds the permission can delete. */
  async deleteTicket(id: string, user: AuthedUser) {
    await assertOwnerOrGranted(this.ds, user, ['tickets.delete']);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id))
      throw new NotFoundException('تذكرة الدعم غير موجودة');
    const t = await this.ticketOr404(id);
    // P1-2: an undecided financial-dispute ticket cannot be
    // deleted — deleting a refund-dispute ticket left the refund
    // 'disputed' forever pointing at a missing row.
    const dispute = await this.financialDispute(t);
    if (
      dispute &&
      (OpsService.OPEN_TICKET_STATUSES.includes(t.status) ||
        dispute.refundDisputed)
    ) {
      throw new ConflictException(
        'دي تذكرة نزاع مالي لسه ما اتحسمش — ماينفعش تتمسح قبل حسم النزاع',
      );
    }
    const ticketNumber = t.ticketNumber;
    const actor = await this.users.findOne({ where: { id: user.id } });
    // P1-2: one transaction for replies/notes/ticket/notifications/
    // audit — the old step-by-step delete left orphan replies when
    // a reply landed concurrently (row lock serialises against
    // addReply, which locks the same ticket row).
    await this.ds.transaction(async (tx) => {
      const locked = await tx.findOne(SupportTicket, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException('تذكرة الدعم غير موجودة');
      // Subs-wallet adv5 P2-3: re-check the dispute guard INSIDE
      // the transaction on the locked row (the pre-check raced a
      // dispute opening between check and delete), then null the
      // dangling links instead of leaving them pointing at a
      // deleted ticket.
      const linkedRefund = await tx
        .findOne(RefundRequest, { where: { disputeTicketId: id } })
        .catch(() => null);
      const refRefund =
        locked.disputeKind === 'refund' && locked.disputeRefId
          ? await tx
              .findOne(RefundRequest, {
                where: { id: locked.disputeRefId },
              })
              .catch(() => null)
          : null;
      const refundDisputed =
        linkedRefund?.status === 'disputed' || refRefund?.status === 'disputed';
      const isDispute =
        locked.disputeKind === 'receipt' ||
        locked.disputeKind === 'refund' ||
        !!linkedRefund;
      const lockedDispute = await this.financialDispute(locked).catch(
        () => null,
      );
      if (
        (isDispute || lockedDispute) &&
        (OpsService.OPEN_TICKET_STATUSES.includes(locked.status) ||
          refundDisputed ||
          lockedDispute?.refundDisputed)
      ) {
        throw new ConflictException(
          'دي تذكرة نزاع مالي لسه ما اتحسمش — ماينفعش تتمسح قبل حسم النزاع',
        );
      }
      await tx.update(
        RefundRequest,
        { disputeTicketId: id },
        { disputeTicketId: null },
      );
      await tx.update(VendorViolation, { ticketId: id }, {
        ticketId: null,
      } as never);
      await tx.delete(TicketReply, { ticketId: id });
      await tx.delete(TicketInternalNote, { ticketId: id });
      await tx
        .createQueryBuilder()
        .delete()
        .from(Notification)
        .where("data ->> 'ticketId' = :id", { id })
        .execute();
      await tx.delete(SupportTicket, { id });
      await tx.save(
        tx.create(AuditLog, {
          actorId: user.id,
          actorName: actor?.fullName ?? null,
          action: 'ticket.deleted',
          resourceType: 'support_ticket',
          resourceId: id,
          details: { ticketNumber },
        }),
      );
    });
    return { deleted: true, ticketId: id, ticketNumber };
  }
  // Ultimate-security: impression/click are unauthenticated (guests
  // see ads), so an unbounded counter let anyone inflate a paid
  // campaign's metrics (or a rival's) with a loop, and the
  // read-modify-write lost concurrent bumps. Cap per IP+ad+field
  // (60/min — far above human viewing, incl. shared NAT) and
  // increment atomically in one UPDATE.
  // Phase6 Team C: shared 30/min budget across replicas (flag-gated).
  private limiter?: SharedLimiter;
  async bumpAd(
    id: string,
    field: 'impressions' | 'clicks',
    ip = 'unknown',
    userAgent = '',
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الإعلان غير موجود');
    const a = await this.ads.findOne({ where: { id } });
    if (!a) throw new NotFoundException('الإعلان غير موجود');
    // Classifieds-extra P2-3: نفس شرط «منشور الآن» كالقائمة/المفرد.
    if (!(await this.isAdCurrentlyServing(a))) {
      throw new BadRequestException('الإعلان ده مش منشور دلوقتي');
    }
    this.limiter ??= sharedLimiter();
    // Coverage-API P2-5: visitor dedupe — one counted impression
    // per visitor (IP+UA hash) per ad per hour and one counted
    // click per visitor per ad per day; repeats return the current
    // counters uncounted (no error: a re-render is not abuse). The
    // per-IP ceiling behind it bounds UA rotation from one address
    // (impressions 60/h, clicks 10/h per ad) — the old 30/min alone
    // allowed ~43,200 clicks/day from a single IP.
    const visitor = crypto
      .createHash('sha256')
      .update(`${ip}|${String(userAgent ?? '').slice(0, 512)}`)
      .digest('hex')
      .slice(0, 32);
    const dedupeWindowMs =
      field === 'impressions' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    const counted = await this.limiter.reserve(
      `ad-bump-visitor:${visitor}:${id}:${field}`,
      1,
      dedupeWindowMs,
    );
    if (!counted) {
      const cur = await this.ads.findOne({
        where: { id },
        select: { id: true, impressions: true, clicks: true },
      });
      return { id, [field]: cur ? cur[field] : a[field], deduped: true };
    }
    const ipCeiling = field === 'impressions' ? 60 : 10;
    if (
      !(await this.limiter.reserve(
        `ad-bump-ip:${ip}:${id}:${field}`,
        ipCeiling,
        60 * 60 * 1000,
      ))
    ) {
      throw new HttpException('طلبات كثيرة جدًا — حاول مرة أخرى بعد دقيقة', 429);
    }
    const r = await this.ads.increment({ id }, field, 1);
    if (r && !r.affected) throw new NotFoundException('الإعلان غير موجود');
    const fresh = await this.ads.findOne({
      where: { id },
      select: { id: true, impressions: true, clicks: true },
    });
    return { id, [field]: fresh ? fresh[field] : a[field] + 1 };
  }
  /** Fix round 9, N7 — one-time ad-ledger heal. The round-8 live
   *  re-check found the ledger at 300 / 2 (two 150 EGP rows) because
   *  re-check test campaigns were deleted under round 7's
   *  "survives deletion" policy; the correct value is 150 / 1 (the
   *  genuine round-6 H6-chain receipt). This heal deletes every orphan
   *  ledger row (adId whose campaign no longer exists) EXCEPT the
   *  earliest one by paidAt (then createdAt) — that earliest row is the
   *  genuine receipt and is kept. Idempotent: after the first run only
   *  one orphan remains, so later runs delete nothing. Runs at boot
   *  (main.ts) and lazily at the top of adReport(), like
   *  cleanupOrphanSubscriptions on the subscribers reads. A failure
   *  must never fail the boot (callers wrap it in try/catch). */
  async healAdLedger() {
    // Coverage P2-12: bounded batches (was: whole ledger + whole
    // ads table at boot/report). Orphan check per batch against
    // only that batch's campaign ids.
    let checked = 0;
    let deleted = 0;
    let deletedAmount = 0;
    for (let round = 0; round < 20; round++) {
      const batch = await this.adPayments.find({
        order: { paidAt: 'ASC', createdAt: 'ASC' },
        take: 1000,
        skip: round * 1000 - deleted,
      });
      if (!batch.length) break;
      checked += batch.length;
      const ids = [
        ...new Set(
          batch.map((r) => r.adId).filter((x): x is string => !!x),
        ),
      ];
      const existing = ids.length
        ? new Set(
            (
              await this.ads.find({
                where: ids.map((id) => ({ id })),
                select: { id: true },
              })
            ).map((a) => a.id),
          )
        : new Set<string>();
      const orphans = batch.filter((r) => r.adId && !existing.has(r.adId));
      if (orphans.length) {
        deletedAmount += orphans.reduce((sum, r) => sum + Number(r.amount), 0);
        deleted += orphans.length;
        await this.adPayments.remove(orphans);
        // Coverage P2-12: orphan deletions are audited (system
        // action, no actor) — money rows never vanish silently.
        await this.audit
          .save(
            this.audit.create({
              action: 'ad.ledger_orphans_healed',
              resourceType: 'ad_campaign',
              resourceId: orphans[0].adId ?? 'unknown',
              details: {
                rows: orphans.length,
                amount: orphans.reduce((sum, r) => sum + Number(r.amount), 0),
                adIds: orphans.map((r) => r.adId),
              },
            }),
          )
          .catch(() => undefined);
      }
      if (batch.length < 1000) break;
    }
    const out = {
      checked,
      orphans: deleted,
      kept: 0,
      deleted,
      deletedAmount,
      keptAdId: null,
      keptAmount: 0,
    };
    if (deleted) {
      console.log(
        '[ad-ledger-heal]',
        redactLogString(JSON.stringify(out), 2000),
      );
    }
    return out;
  }

  /** Ads revenue (fix round 4, G10; fix round 7, N7; policy REVERSED
   *  in fix round 9): revenue is the REAL money PAID, not the package
   *  list price. The old code summed `price` for approved ads — a paid
   *  campaign whose price was 0 (or whose package price changed after
   *  creation) showed 0 revenue while the owner had actually received
   *  the payment.
   *  TWO truths, kept separate on purpose (N7):
   *  - LEDGER (money actually received for campaigns that still exist):
   *    `revenuePaidTotal` sums the ad_payments ledger, and
   *    `paidCampaignsEver` counts its rows. Deleting a campaign
   *    REVERSES its payment — the ledger rows go with the campaign
   *    (DELETE /ads/:id), so these totals drop back. Round 7's
   *    "deleting a campaign is NOT a refund, so these stay" policy was
   *    reversed by the round-8 live re-check.
   *  - LIVE (campaigns that still exist): `revenueAds` sums
   *    `paidAmount ?? price` over campaigns that went live (approved +
   *    stopped); `approvedCampaignsRevenue` sums the same over
   *    APPROVED campaigns only (the "sum of approved campaigns" card —
   *    0 when there are 0 campaigns); `livePaidCampaigns` counts live
   *    campaigns with paidAmount > 0; `paidCampaigns` is the same live
   *    count (kept for backwards compatibility).
   *  `revenuePending` sums paidAmount of pending campaigns (money
   *  received for not-yet-approved campaigns). Backfill: campaigns
   *  created before the ledger existed get one ledger row each (deduped
   *  by adId), so old paid campaigns are not lost from the totals.
   *  The backfill only touches campaigns that still exist, so it can
   *  never resurrect a reversed row (the campaign row is gone). */
  async adReport() {
    // A2 reverify: READ never writes ledger (see history). Classifieds-
    // extra P2-5: aggregates in SQL — no full ads+ledger load per read.
    if (typeof this.ds?.query === 'function') {
      const [agg] = await this.ds.query<Array<Record<string, unknown>>>(
        `SELECT
           (SELECT COUNT(*) FROM ad_campaigns) AS total,
           (SELECT COUNT(*) FROM ad_campaigns WHERE status='approved') AS approved,
           (SELECT COUNT(*) FROM ad_campaigns WHERE status='pending') AS pending,
           (SELECT COALESCE(SUM(impressions),0) FROM ad_campaigns) AS impressions,
           (SELECT COALESCE(SUM(clicks),0) FROM ad_campaigns) AS clicks,
           (SELECT COUNT(*) FROM ad_campaigns
             WHERE status IN ('approved','stopped')
               AND "paidAmount" IS NOT NULL AND "paidAmount" > 0) AS live_paid,
           (SELECT COALESCE(SUM("paidAmount"),0) FROM ad_campaigns
             WHERE status='pending') AS revenue_pending,
           (SELECT COALESCE(SUM(p.amount),0) FROM ad_payments p
             JOIN ad_campaigns a ON a.id::text = p."adId"::text
             WHERE a.status IN ('approved','stopped')) AS revenue_paid,
           (SELECT COUNT(*) FROM ad_payments p
             JOIN ad_campaigns a ON a.id::text = p."adId"::text
             WHERE a.status IN ('approved','stopped')) AS ledger_rows,
           (SELECT COALESCE(SUM(p.amount),0) FROM ad_payments p
             JOIN ad_campaigns a ON a.id::text = p."adId"::text
             WHERE a.status='approved'
               AND (a."endsAt" IS NULL OR a."endsAt" >= CURRENT_DATE)
               AND (a."startsAt" IS NULL OR a."startsAt" <= CURRENT_DATE)) AS approved_revenue`,
      );
      const n = (x: unknown) => Number(x ?? 0);
      return {
        total: n(agg?.total),
        approved: n(agg?.approved),
        pending: n(agg?.pending),
        totalImpressions: n(agg?.impressions),
        totalClicks: n(agg?.clicks),
        revenueAds: n(agg?.revenue_paid),
        revenuePaidTotal: n(agg?.revenue_paid),
        paidCampaignsEver: n(agg?.ledger_rows),
        approvedCampaignsRevenue: n(agg?.approved_revenue),
        livePaidCampaigns: n(agg?.live_paid),
        revenuePending: n(agg?.revenue_pending),
        paidCampaigns: n(agg?.live_paid),
      };
    }
    // Unit fakes without a DataSource: selected columns only.
    const all = await this.ads.find({
      select: {
        id: true,
        status: true,
        impressions: true,
        clicks: true,
        paidAmount: true,
        startsAt: true,
        endsAt: true,
      },
    });
    const live = all.filter(
      (a) => a.status === 'approved' || a.status === 'stopped',
    );
    const liveIds = new Set(live.map((a) => a.id));
    const existingLedger = await this.adPayments.find({
      select: { adId: true, amount: true },
    });
    const ledger = existingLedger.filter((p) => p.adId && liveIds.has(p.adId));
    const revenuePaidTotal = ledger.reduce(
      (sum, p) => sum + Number(p.amount),
      0,
    );
    const byId = new Map(all.map((a) => [a.id, a]));
    return {
      total: all.length,
      approved: all.filter((a) => a.status === 'approved').length,
      pending: all.filter((a) => a.status === 'pending').length,
      totalImpressions: all.reduce((sum, a) => sum + a.impressions, 0),
      totalClicks: all.reduce((sum, a) => sum + a.clicks, 0),
      revenueAds: revenuePaidTotal,
      revenuePaidTotal,
      paidCampaignsEver: ledger.length,
      approvedCampaignsRevenue: ledger
        .filter((p) => {
          const a = p.adId ? byId.get(p.adId) : undefined;
          return (
            a?.status === 'approved' &&
            !(a.endsAt && new Date(a.endsAt).getTime() < Date.now()) &&
            !(a.startsAt && new Date(a.startsAt).getTime() > Date.now())
          );
        })
        .reduce((sum, p) => sum + Number(p.amount), 0),
      livePaidCampaigns: live.filter(
        (a) => a.paidAmount != null && Number(a.paidAmount) > 0,
      ).length,
      revenuePending: all
        .filter((a) => a.status === 'pending')
        .reduce(
          (sum, a) => sum + (a.paidAmount != null ? Number(a.paidAmount) : 0),
          0,
        ),
      paidCampaigns: live.filter(
        (a) => a.paidAmount != null && Number(a.paidAmount) > 0,
      ).length,
    };
  }

  // ---------------- UNIFIED «طلباتي وحجوزاتي» (§10) ----------------
  async myOrders(user: AuthedUser) {
    // Capacity P1-5: unbounded history + one history query PER order
    // (sequential N+1 on a 120s-polled path). Cap each kind at the
    // newest 500 rows and batch-load all status history in chunked
    // In(...) queries below.
    const MY_ORDERS_CAP = 500;
    const orders = await this.orders.find({
      where: { userId: user.id },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: MY_ORDERS_CAP,
    });
    const bookings = await this.bookings.find({
      where: { userId: user.id },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: MY_ORDERS_CAP,
    });
    // Fix round 14 (B4 — note 26): viewing requests are the customer's
    // OWN requests — they belong in «طلباتي» (kind='viewing'), NOT
    // under complaints/help. Loaded here alongside orders/bookings;
    // the support-ticket flow is untouched and separate.
    const viewings = await this.viewingRequests.find({
      where: { userId: user.id },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: MY_ORDERS_CAP,
    });
    const vendorNames = new Map<string, string>();
    // Fix round 8 — service bookings have resourceId NULL: filter them
    // out of the resource batch and resolve vendor/title from the
    // booking's own vendorId / product instead.
    // Fix round 14 (B4) — viewing requests carry a resourceId too
    // (the place being viewed); include it so their resourceName
    // resolves in «طلباتي» instead of reading null.
    const resIds = [
      ...new Set([
        ...bookings.map((b) => b.resourceId).filter((x): x is string => !!x),
        ...viewings.map((v) => v.resourceId).filter((x): x is string => !!x),
      ]),
    ];
    const resources = resIds.length
      ? await this.resources.find({ where: resIds.map((id) => ({ id })) })
      : [];
    const resVendorIds = [...new Set(resources.map((r) => r.vendorId))];
    const pIds = [
      ...new Set(
        bookings.map((b) => b.productId).filter((x): x is string => !!x),
      ),
    ];
    const prodRows = pIds.length
      ? await this.products.find({ where: pIds.map((id) => ({ id })) })
      : [];
    const prodById = new Map(prodRows.map((p) => [p.id, p]));
    const allVendorIds = [
      ...new Set([
        ...orders.map((o) => o.vendorId),
        ...resVendorIds,
        ...bookings.map((b) => b.vendorId).filter((x): x is string => !!x),
        ...viewings.map((v) => v.vendorId),
      ]),
    ];
    if (allVendorIds.length) {
      const vs = await this.vendors.find({
        where: allVendorIds
          .filter((x): x is string => !!x)
          .map((id) => ({ id })),
      });
      vs.forEach((v) => vendorNames.set(v.id, v.nameAr));
    }
    const resById = new Map(resources.map((r) => [r.id, r]));
    // Fix round 9 — the customer's name on booking rows (the
    // owner/vendor views rendered «صاحب الحجز» without it). These rows
    // are the caller's own, so one lookup of the caller suffices.
    const me = await this.users.findOne({ where: { id: user.id } });
    const customerName = me?.fullName ?? null;
    // R47 (f4) — the caller's own contact for his booking rows: the
    // account phone wins, else his default-address phone, plus the
    // default-address text — the SAME fallback presentBooking applies
    // on GET /bookings. Without these fields the W4 unified list
    // (which builds «طلباتي» / tracking / timeline from GET
    // /my-orders, not from the mirrors) could never show an address
    // or a phone on a booking — the customer surfaces stayed blank
    // even after the GET /bookings fix.
    const defaultAddr =
      (await this.addresses.findOne({
        where: { userId: user.id, isDefault: true },
      })) ?? (await this.addresses.findOne({ where: { userId: user.id } }));
    const myContact = resolveBookingContact(
      me?.phone ?? null,
      defaultAddr?.phone ?? null,
      formatAddressAr(defaultAddr ?? null),
    );
    // Ahmed 2026-12-09 — «مين اللي لغاه»: أسماء الملغين دفعة واحدة
    // (استعلام واحد) بدل N+1 داخل الحلقة. المالك يظهر «المالك».
    const cancellerIds = [
      ...new Set(
        orders
          .filter((o) => o.status === 'cancelled' && o.cancelledBy)
          .map((o) => o.cancelledBy as string),
      ),
    ];
    const cancellerRows = cancellerIds.length
      ? await this.users.find({ where: cancellerIds.map((id) => ({ id })) })
      : [];
    const cancellerName = new Map(
      cancellerRows.map((u) => [
        u.id,
        u.role === 'admin' ? 'المالك' : (u.fullName ?? null),
      ]),
    );
    const historyByOrder = new Map<
      string,
      Array<{ status: string; createdAt: Date; note?: string | null }>
    >();
    for (let i = 0; i < orders.length; i += 500) {
      const chunk = orders.slice(i, i + 500).map((o) => o.id);
      const rows = await this.history.find({
        where: { orderId: In(chunk) },
        order: { createdAt: 'ASC', id: 'ASC' },
      });
      for (const h of rows) {
        const arr = historyByOrder.get(h.orderId) ?? [];
        arr.push(h);
        historyByOrder.set(h.orderId, arr);
      }
    }
    const items: Record<string, unknown>[] = [];
    for (const o of orders) {
      const hist = historyByOrder.get(o.id) ?? [];
      const cashFee = Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0);
      items.push({
        kind: 'order',
        id: o.id,
        number: o.orderNumber,
        status: o.status,
        vendorId: o.vendorId,
        vendorName: vendorNames.get(o.vendorId ?? '') ?? null,
        // Fix round 14 (note 31): `amount` is the merchant money paid
        // online — the delivery fee is NEVER inside it. The fee is cash
        // on delivery (cashOnDeliveryFee + message), 0 for pickup or for
        // a later order in a NEAR multi-merchant group (one trip = one
        // fee, carried by the anchor order).
        amount: Number(o.total),
        deliveryFee: Number(o.deliveryFee),
        cashOnDeliveryFee: cashFee,
        onlinePayableTotal: Number(o.total),
        cashOnDeliveryMessageAr:
          cashFee > 0 ? `ادفع للمندوب ${cashFee} جنيه عند الاستلام` : null,
        deliveryGroupId: o.deliveryGroupId ?? null,
        // Fix round 14 — the receipt snapshot (what the customer
        // submitted and where it stands).
        receiptNumber: o.receiptNumber ?? null,
        receiptMethod: o.receiptMethod ?? null,
        receiptStatus: o.receiptStatus ?? null,
        paymentMethod: o.paymentMethod,
        paymentStatus: o.paymentStatus,
        paymentMode: o.paymentModeSnapshot ?? null,
        paymentModeSnapshot: o.paymentModeSnapshot ?? null,
        amountDueNow: Number(o.amountDueNow ?? 0),
        balanceDue: Number(o.balanceDue ?? 0),
        balanceMethod: o.balanceMethod ?? null,
        paidAmount:
          o.paymentStatus === 'paid' &&
          o.receiptStatus !== 'pending' &&
          o.receiptStatus !== 'rejected'
            ? Number(o.total)
            : o.paymentStatus === 'partially_paid'
              ? Math.max(0, Number(o.total) - Number(o.balanceDue ?? 0))
              : 0,
        depositPaid:
          o.paymentStatus === 'partially_paid'
            ? Math.max(0, Number(o.total) - Number(o.balanceDue ?? 0))
            : 0,
        walletCreditApplied: Number(o.walletCreditApplied ?? 0),
        receiptConfirmedAt: o.receiptConfirmedAt ?? null,
        paymentProof: paymentProof(o),
        createdAt: o.createdAt,
        timeline: hist.map((h) => ({
          status: h.status,
          at: h.createdAt,
          note: h.note ?? null,
        })),
        // Ahmed 2026-12-09 — الإلغاء يلغي الطلب كامل، ويتكتب جنبه
        // مين اللي لغاه (by/byId) والسبب (reason) ووقته (at).
        cancel:
          o.status === 'cancelled'
            ? {
                reason: o.cancelReason ?? null,
                at: o.cancelledAt ?? null,
                by: o.cancelledBy
                  ? (cancellerName.get(o.cancelledBy) ?? null)
                  : null,
                byId: o.cancelledBy ?? null,
              }
            : null,
        refund:
          o.paymentStatus === 'refunded' || Number(o.refundAmount ?? 0) > 0
            ? {
                amount: o.refundAmount != null ? Number(o.refundAmount) : null,
                reason: o.refundReason ?? null,
                at: o.refundedAt ?? null,
              }
            : null,
      });
    }
    for (const b of bookings) {
      const r = b.resourceId ? resById.get(b.resourceId) : undefined;
      const p = b.productId ? prodById.get(b.productId) : undefined;
      const vendorId = b.vendorId ?? r?.vendorId ?? null;
      // Fix round 6, I3 — same end-time fields as GET /bookings
      // (durationMinutes/slotMinutes/startHour/endHour + healed endTime),
      // so the unified list never renders «—»/NaN for a booking whose
      // stored endTime is null.
      const slotMinutes = r?.workingHours?.slotMinutes ?? 60;
      const durationMinutes =
        r?.type === 'doctor' ? slotMinutes : (b.hoursCount || 1) * 60;
      const endTime =
        b.endTime ||
        (b.startTime ? addMinutes(b.startTime, durationMinutes) : null);
      items.push({
        kind: 'booking',
        id: b.id,
        number: b.bookingNumber,
        status: b.status,
        vendorId,
        vendorName: vendorId ? (vendorNames.get(vendorId) ?? null) : null,
        customerName,
        // R47 (f4) — the requester's contact, same fallback as
        // GET /bookings (account phone, else default-address phone;
        // default-address text). The unified list / tracking /
        // timeline read these rows, not the mirrors.
        customerPhone: myContact.customerPhone,
        customerAddress: myContact.customerAddress,
        resourceName: r?.nameAr ?? p?.nameAr ?? null,
        resourceType: r?.type ?? (b.vendorId ? 'service' : null),
        productId: b.productId ?? null,
        productName: p?.nameAr ?? null,
        amount: Number(b.totalPrice),
        deliveryFee: 0,
        // Fix round 14 — receipt snapshot + online payable (bookings
        // are prepaid-only, no delivery fee).
        onlinePayableTotal: Number(b.totalPrice),
        receiptNumber: b.receiptNumber ?? null,
        receiptMethod: b.receiptMethod ?? null,
        receiptStatus: b.receiptStatus ?? null,
        paymentMethod: b.paymentMethod,
        paymentStatus: b.paymentStatus,
        paymentMode: b.paymentMode ?? null,
        paymentModeSnapshot: b.paymentMode ?? null,
        amountDueNow: Math.max(
          0,
          Number(b.totalPrice) - Number(b.paidAmount ?? 0),
        ),
        balanceDue: Math.max(
          0,
          Number(b.totalPrice) - Number(b.paidAmount ?? 0),
        ),
        balanceMethod: b.balanceMethod ?? null,
        paidAmount: Number(b.paidAmount ?? 0),
        depositPaid: Number(b.depositPaid ?? 0),
        vendorDepositAmount:
          b.vendorDepositAmount != null ? Number(b.vendorDepositAmount) : null,
        paidOnlineAmount: Number(b.paidOnlineAmount ?? 0),
        paidCashAmount: Number(b.paidCashAmount ?? 0),
        receiptConfirmedAt: b.receiptConfirmedAt ?? null,
        paymentProof: paymentProof(b),
        date: b.date,
        startTime: b.startTime,
        endTime,
        emergencyRecovery: b.emergencyRecovery ?? null,
        durationMinutes,
        slotMinutes,
        startHour: hourNum(b.startTime),
        endHour: hourNum(endTime),
        createdAt: b.createdAt,
        timeline: [
          {
            status: 'awaiting_payment_confirmation',
            at: b.createdAt,
            note: 'تم إنشاء الحجز',
          },
          ...(b.status !== 'awaiting_payment_confirmation'
            ? [{ status: b.status, at: b.updatedAt, note: null }]
            : []),
        ],
        cancel:
          b.status === 'cancelled'
            ? {
                reason:
                  (b as { cancelReason?: string | null }).cancelReason ??
                  null,
                at: b.updatedAt,
              }
            : null,
        // Coverage P2-12: refund from the booking's own payment
        // state instead of a hardcoded null.
        refund:
          b.paymentStatus === 'refunded'
            ? {
                amount: Number(b.paidAmount ?? b.totalPrice ?? 0),
                reason:
                  (b as { refundReason?: string | null }).refundReason ??
                  null,
                at: b.updatedAt,
              }
            : null,
      });
    }
    // Fix round 14 (B4 — note 26): viewing requests in «طلباتي» —
    // same list as orders/bookings, kind='viewing', with the place
    // name, date and slot. No money moves on a viewing (amount 0).
    for (const vr of viewings) {
      const r = vr.resourceId ? resById.get(vr.resourceId) : undefined;
      items.push({
        kind: 'viewing',
        id: vr.id,
        number: vr.requestNumber,
        status: vr.status,
        vendorId: vr.vendorId,
        vendorName: vendorNames.get(vr.vendorId) ?? null,
        customerName,
        resourceName: r?.nameAr ?? null,
        resourceType: r?.type ?? null,
        amount: 0,
        deliveryFee: 0,
        paymentMethod: null,
        paymentStatus: null,
        date: vr.date,
        startTime: vr.startTime,
        endTime: vr.endTime,
        startHour: hourNum(vr.startTime),
        endHour: hourNum(vr.endTime),
        createdAt: vr.createdAt,
        timeline: [
          { status: 'pending', at: vr.createdAt, note: 'تم طلب المعاينة' },
          ...(vr.status !== 'pending'
            ? [{ status: vr.status, at: vr.updatedAt, note: null }]
            : []),
        ],
        cancel:
          vr.status === 'cancelled' ? { reason: null, at: vr.updatedAt } : null,
        refund: null,
      });
    }
    items.sort(
      (a, b) =>
        new Date(b.createdAt as string).getTime() -
        new Date(a.createdAt as string).getTime(),
    );
    // Coverage P2-12: truncation is explicit, never silent.
    const truncated =
      orders.length >= MY_ORDERS_CAP ||
      bookings.length >= MY_ORDERS_CAP ||
      viewings.length >= MY_ORDERS_CAP;
    return Object.assign(items, { truncated });
  }

  // ---------------- DEPARTMENTS & EMPLOYEES (§4) ----------------
  listDepartments() {
    return this.departments.find({ order: { nameAr: 'ASC' } });
  }
  async createDepartment(dto: DepartmentDto, user: AuthedUser) {
    // adv-extra-admin P2-5 (2026-12-21): إنشاء/تعديل الإدارات كانا
    // بلا فاعل وبلا صف تدقيق (الحذف وحده مدقّق) — فحص خدمة مثل
    // الحذف + تدقيق قبل/بعد.
    await assertOwnerOrGranted(this.ds, user, ['departments.manage']);
    dto.nameAr = (dto.nameAr ?? '').trim();
    if (!dto.nameAr)
      throw new BadRequestException('اسم الإدارة مطلوب — ماينفعش يكون فاضي');
    try {
      const saved = await this.departments.save(this.departments.create(dto));
      await this.log(user.id, 'department.created', 'department', saved.id, {
        nameAr: saved.nameAr,
        after: {
          nameAr: saved.nameAr,
          description: saved.description ?? null,
          isActive: saved.isActive ?? null,
        },
      });
      return saved;
    } catch (e) {
      if (
        e instanceof QueryFailedError &&
        (e as QueryFailedError & { code?: string }).code === '23505'
      ) {
        throw new ConflictException('الإدارة دي موجودة أصلًا');
      }
      throw e;
    }
  }
  async updateDepartment(
    id: string,
    rawDto: UpdateDepartmentDto,
    user: AuthedUser,
  ) {
    await assertOwnerOrGranted(this.ds, user, ['departments.manage']);
    const dto = pickAllowed(rawDto, ['nameAr', 'description', 'isActive']);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الإدارة غير موجودة');
    const d = await this.departments.findOne({ where: { id } });
    if (!d) throw new NotFoundException('الإدارة غير موجودة');
    const before = {
      nameAr: d.nameAr,
      description: d.description ?? null,
      isActive: d.isActive ?? null,
    };
    if (dto.nameAr !== undefined) {
      dto.nameAr = (dto.nameAr ?? '').trim();
      if (!dto.nameAr)
        throw new BadRequestException('اسم الإدارة ماينفعش يكون فاضي');
    }
    Object.assign(d, dto);
    let saved: typeof d;
    try {
      saved = await this.departments.save(d);
    } catch (e) {
      if (
        e instanceof QueryFailedError &&
        (e as QueryFailedError & { code?: string }).code === '23505'
      ) {
        throw new ConflictException('الإدارة دي موجودة أصلًا');
      }
      throw e;
    }
    await this.log(user.id, 'department.updated', 'department', id, {
      nameAr: saved.nameAr,
      before,
      after: {
        nameAr: saved.nameAr,
        description: saved.description ?? null,
        isActive: saved.isActive ?? null,
      },
    });
    return saved;
  }
  async deleteDepartment(id: string, user: AuthedUser) {
    // حذف القسم بكود المسار departments.manage (كان
    // departments.delete فالمنح ميت من الطرفين).
    await assertOwnerOrGranted(this.ds, user, ['departments.manage']);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الإدارة غير موجودة');
    const d = await this.departments.findOne({ where: { id } });
    if (!d) throw new NotFoundException('الإدارة غير موجودة');
    // Coverage P2-13: recount under lock inside one transaction —
    // an employee created concurrently must not land in a
    // deleted department.
    if (typeof this.ds?.transaction === 'function') {
      await this.ds.transaction(async (tx) => {
        const locked = await tx.findOne(
          this.departments.target as never,
          { where: { id }, lock: { mode: 'pessimistic_write' } } as never,
        );
        if (!locked) throw new NotFoundException('الإدارة غير موجودة');
        const used = await tx.count(Employee, {
          where: { departmentId: id },
        });
        if (used > 0)
          throw new BadRequestException(
            `الإدارة دي فيها ${used} موظف — انقلهم الأول`,
          );
        await tx.remove(locked as never);
      });
    } else {
      const used = await this.employees.count({
        where: { departmentId: id },
      });
      if (used > 0)
        throw new BadRequestException(
          `الإدارة دي فيها ${used} موظف — انقلهم الأول`,
        );
      await this.departments.remove(d);
    }
    // R64 (D5) — صف تدقيق بعد الحذف (الأسماء فقط).
    await this.log(user.id, 'department.deleted', 'department', id, {
      nameAr: d.nameAr,
    });
    return { deleted: true };
  }

  /** سقف التسلسل على إدارة الموظفين المفوَّضة (employees.manage):
   *  الممنوح ما يتصرفش في نفسه ولا في مالك المنصة ولا في مديره
   *  ولا في موظف صلاحياته أعلى منه (assertCanActOnUser). منح
   *  الصلاحيات نفسه (إسناد دور/تعديل صلاحيات) يفضل لمالك المنصة
   *  بس في مساراته — إنشاء سجل موظف لا يمنح أي صلاحية. */
  private async assertEmployeeDelegateTarget(
    user: AuthedUser,
    targetUserId: string,
  ) {
    const me = await this.users.findOne({ where: { id: user.id } });
    if (me?.role === 'admin') return;
    if (targetUserId === user.id) {
      throw new ForbiddenException(
        'ممنوع تتصرف في سجل موظفك أنت بصلاحية مفوَّضة — حماية التسلسل',
      );
    }
    const target = await this.users.findOne({ where: { id: targetUserId } });
    if (target?.role === 'admin') {
      throw new ForbiddenException(
        'ممنوع تتصرف في حساب مالك المنصة — حماية التسلسل',
      );
    }
    if (await isManagerOf(this.ds, user.id, targetUserId)) {
      throw new ForbiddenException('ممنوع تتصرف في حساب مديرك — حماية التسلسل');
    }
    await assertCanActOnUser(this.ds, user, targetUserId);
  }

  /** Adv5 P1-2: an ACTIVE employee record vouches an unverified
   *  account past every activation gate. A delegate holding
   *  employees.manage could pre-register a victim's email with his
   *  own password, link an active record, and log in without ever
   *  proving the inbox/phone. Linking/creating/reactivating an
   *  active record for a fully unverified account is therefore
   *  platform-owner only (the owner vouches in person). */
  private async assertLinkableEmployeeAccount(
    user: AuthedUser,
    target: User,
  ): Promise<void> {
    if (!target.emailVerified && !target.phoneVerified)
      await assertPlatformOwnerOnly(this.ds, user);
  }

  async createEmployee(user: AuthedUser, dto: EmployeeDto) {
    // إنشاء سجل موظف بكود المسار employees.manage (المالك أو
    // ممنوحه) — السجل وحده لا يمنح صلاحيات؛ إسناد الدور لمالك
    // المنصة بس في مساره.
    await assertOwnerOrGranted(this.ds, user, ['employees.manage']);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: non-UUID user/department/manager ids must 404, never reach Postgres as uuid casts and 500.
    if (!UUID_RE.test(dto.userId))
      throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id: dto.userId } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    await this.assertLinkableEmployeeAccount(user, u);
    await this.assertEmployeeDelegateTarget(user, u.id);
    // Fix round 4, G2: one employee record per user, enforced here —
    // the entity carries no DB unique index on userId, so a second
    // create used to slip through and leave an orphan behind on
    // user-delete (which removed only the first row found).
    const dup = await this.employees.findOne({ where: { userId: dto.userId } });
    if (dup) throw new ConflictException('المستخدم ده عنده سجل موظف أصلًا');
    if (dto.departmentId) {
      // R55: a non-UUID departmentId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.departmentId))
        throw new NotFoundException('الإدارة غير موجودة');
      const d = await this.departments.findOne({
        where: { id: dto.departmentId },
      });
      if (!d) throw new NotFoundException('الإدارة غير موجودة');
      if (d.isActive === false)
        throw new BadRequestException(
          'الإدارة دي معطّلة — فعّلها الأول أو اختر إدارة تانية',
        );
    }
    if (dto.managerId) {
      // R55: a non-UUID managerId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.managerId))
        throw new NotFoundException('سجل موظف المدير غير موجود');
      const m = await this.employees.findOne({ where: { id: dto.managerId } });
      if (!m) throw new NotFoundException('سجل موظف المدير غير موجود');
      // Team-extra P2-5: the manager must be an ACTIVE employee —
      // assigning under a suspended/terminated manager left a dead
      // account shielded as a live manager in the hierarchy.
      if (m.accountStatus !== 'active')
        throw new BadRequestException(
          'المدير لازم يكون موظفًا نشطًا — الموظف الموقوف أو المنتهية خدمته ما يبقاش مدير',
        );
    }
    try {
      const e = await this.employees.save(
        this.employees.create({
          userId: dto.userId,
          jobTitle: dto.jobTitle,
          departmentId: dto.departmentId,
          managerId: dto.managerId,
          hireDate: dto.hireDate ?? null,
          accountStatus: 'active',
        }),
      );
      await this.empActivity.save(
        this.empActivity.create({
          employeeId: e.id,
          action: 'employee.created',
          details: { by: user.id, jobTitle: dto.jobTitle },
        }),
      );
      await this.log(user.id, 'employee.created', 'employee', e.id, {
        userId: dto.userId,
        jobTitle: dto.jobTitle,
      });
      // R35 (S11-D-06) — employee creation was audit-only; the owner
      // is now notified too.
      await this.notifyAdmins(
        'employee',
        'موظف جديد',
        `موظف جديد: «${u.fullName}» — ${dto.jobTitle}`,
        { employeeId: e.id, userId: dto.userId, customerName: u.fullName },
      );
      return e;
    } catch (e) {
      if (
        e instanceof QueryFailedError &&
        (e as QueryFailedError & { code?: string }).code === '23505'
      ) {
        throw new ConflictException('المستخدم ده عنده سجل موظف أصلًا');
      }
      throw e;
    }
  }
  /** Fix round 14, B6 (note 47) — employee search: `q` matches the
   *  employee's name, phone, or job title; `from`/`to` (YYYY-MM-DD,
   *  inclusive) filter by hire date. */
  async listEmployees(
    opts: {
      q?: string;
      from?: string;
      to?: string;
      limit?: unknown;
      offset?: unknown;
    } = {},
  ) {
    // GEO-EXTRA P2-6: filter + page in SQL — the old path loaded
    // EVERY employee and EVERY user row into memory and filtered
    // in JS, scaling inversely with platform growth. Default page
    // stays generous (500) so the panel list shape is unchanged.
    const pg = parsePagination(opts, 500, 500);
    const qb = this.employees
      .createQueryBuilder('e')
      .leftJoin('users', 'u', 'u.id::text = e."userId"::text');
    if (opts.q?.trim()) {
      const like = `%${escapeLikePattern(opts.q.trim().slice(0, 200))}%`; // R4-D463 search ceiling
      qb.andWhere(
        '(u."fullName" ILIKE :like OR u.phone ILIKE :like OR e."jobTitle" ILIKE :like)',
        { like },
      );
    }
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    if (opts.from && DATE_RE.test(opts.from))
      qb.andWhere('e."hireDate" >= :fromDay', { fromDay: opts.from });
    if (opts.to && DATE_RE.test(opts.to))
      qb.andWhere('e."hireDate" <= :toDay', { toDay: opts.to });
    const list = await qb
      .orderBy('e.createdAt', 'DESC')
      .addOrderBy('e.id', 'DESC')
      .take(pg.take)
      .skip(pg.skip)
      .getMany();
    const users = list.length
      ? await this.users.find({
          where: list.map((e) => ({ id: e.userId })),
          select: {
            id: true,
            phone: true,
            fullName: true,
            role: true,
            status: true,
            customRoleId: true,
            customRoleExpiresAt: true,
          },
        })
      : [];
    const uById = new Map(
      users.map((u) => [
        u.id,
        {
          phone: u.phone,
          fullName: u.fullName,
          role: u.role,
          status: u.status,
          customRoleId: u.customRoleId ?? null,
          customRoleExpiresAt: u.customRoleExpiresAt ?? null,
        },
      ]),
    );
    const depIds = [
      ...new Set(list.map((e) => e.departmentId).filter(Boolean)),
    ] as string[];
    const deps = depIds.length
      ? await this.departments.find({
          where: depIds.map((id) => ({ id })),
        })
      : [];
    const dById = new Map(deps.map((d) => [d.id, d.nameAr]));
    return list.map((e) => ({
      ...e,
      customRoleId: uById.get(e.userId)?.customRoleId ?? null,
      customRoleExpiresAt: uById.get(e.userId)?.customRoleExpiresAt ?? null,
      user: uById.get(e.userId) ?? null,
      departmentName: e.departmentId
        ? (dById.get(e.departmentId) ?? null)
        : null,
    }));
  }
  async getEmployee(id: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الموظف غير موجود');
    const e = await this.employees.findOne({ where: { id } });
    if (!e) throw new NotFoundException('الموظف غير موجود');
    return e;
  }
  async updateEmployee(
    id: string,
    user: AuthedUser,
    rawDto: UpdateEmployeeDto,
  ) {
    // R4-D460: userId/id are NOT writable — Object.assign below only
    // ever sees this whitelist.
    const dto = pickAllowed(rawDto, [
      'jobTitle',
      'departmentId',
      'managerId',
      'hireDate',
      'accountStatus',
    ]);
    // تغيير حالة حساب الموظف (تفعيل/إيقاف/إنهاء) أو مديره بكود
    // المسار employees.manage (المالك أو ممنوحه) — بسقف التسلسل
    // تحت: لا نفسه ولا المالك ولا مديره ولا الأعلى صلاحية.
    if (dto.accountStatus !== undefined || dto.managerId !== undefined) {
      await assertOwnerOrGranted(this.ds, user, ['employees.manage']);
    }
    if (dto.accountStatus !== undefined) {
      // Tier-1 step-up (auth/stepup-coverage): suspend/terminate/
      // reactivate an employee here must not bypass admin disable.
      await assertStepUpFor(this.ds, user.id, user.sid ?? null);
    }
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الموظف غير موجود');
    const e = await this.employees.findOne({ where: { id } });
    if (!e) throw new NotFoundException('الموظف غير موجود');
    // Adv5 P2-2: accountStatus is an enum, never free text saved
    // verbatim through Object.assign.
    if (
      dto.accountStatus !== undefined &&
      !['active', 'suspended', 'terminated'].includes(dto.accountStatus)
    )
      throw new BadRequestException(
        'حالة حساب الموظف لازم تكون نشط أو موقوف أو منتهي',
      );
    // Adv5 P1-2: reactivating a record re-vouches the account —
    // same owner-only rule for a fully unverified account.
    if (dto.accountStatus === 'active' && e.accountStatus !== 'active') {
      const linked = await this.users.findOne({ where: { id: e.userId } });
      if (linked) await this.assertLinkableEmployeeAccount(user, linked);
    }
    // دورة حياة الموظف (2026-12-15): إنهاء الخدمة نهائي — الرجوع
    // للعمل إعادة تعيين صريحة (سجل/دعوة جديدة + إسناد دور)، مش قلب
    // الحالة لـ active في صمت بعد ما الإنهاء سحب الدور. تكرار
    // terminated نفسه مسموح (idempotent، بيفرض سحب الدور كل مرة).
    if (
      e.accountStatus === 'terminated' &&
      dto.accountStatus !== undefined &&
      dto.accountStatus !== 'terminated'
    ) {
      throw new ConflictException(
        'خدمة الموظف منتهية — الرجوع للعمل يكون بتعيين جديد صريح، مش بتفعيل السجل القديم',
      );
    }
    // سقف التسلسل: تغيير managerId إعادة رسم للتسلسل نفسه — الممنوح
    // ما يمسحش مديره من سجله هو (managerId: null على نفسه) ففحص
    // isManagerOf يبقى false وبعدين يستولي على مديره السابق، ولا
    // يحرّك سجل مديره/المالك/الأعلى صلاحية. على مرؤوسه يقدر يعيد
    // رسم مديره بكود employees.manage (فحص الدورات تحت زي ما هو).
    if (dto.accountStatus !== undefined || dto.managerId !== undefined) {
      await this.assertEmployeeDelegateTarget(user, e.userId);
    }
    await assertCanActOnUser(this.ds, user, e.userId);
    // Fix round 14, B6 (note 45) — the platform owner can never be
    // terminated through the employee panel, even if an employee row
    // was linked to his account.
    if (dto.accountStatus === 'terminated') {
      const linked = await this.users.findOne({ where: { id: e.userId } });
      if (linked?.role === 'admin')
        throw new ForbiddenException('ماينفعش إنهاء خدمة مالك المنصة');
      if (await isManagerOf(this.ds, user.id, e.userId)) {
        throw new ForbiddenException('ممنوع تنهي خدمة مديرك — حماية التسلسل');
      }
    }
    if (dto.departmentId) {
      // R55: a non-UUID departmentId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.departmentId))
        throw new NotFoundException('الإدارة غير موجودة');
      const d = await this.departments.findOne({
        where: { id: dto.departmentId },
      });
      if (!d) throw new NotFoundException('الإدارة غير موجودة');
      if (d.isActive === false)
        throw new BadRequestException(
          'الإدارة دي معطّلة — فعّلها الأول أو اختر إدارة تانية',
        );
    }
    if (dto.managerId) {
      // R55: a non-UUID managerId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.managerId))
        throw new NotFoundException('سجل موظف المدير غير موجود');
      const m = await this.employees.findOne({ where: { id: dto.managerId } });
      if (!m) throw new NotFoundException('سجل موظف المدير غير موجود');
      // Team-extra P2-5: the manager must be an ACTIVE employee —
      // assigning under a suspended/terminated manager left a dead
      // account shielded as a live manager in the hierarchy.
      if (m.accountStatus !== 'active')
        throw new BadRequestException(
          'المدير لازم يكون موظفًا نشطًا — الموظف الموقوف أو المنتهية خدمته ما يبقاش مدير',
        );
      if (dto.managerId === id)
        throw new BadRequestException('الموظف ماينفعش يكون مدير نفسه');
      // منع دورات التسلسل (A مدير B وB مدير A): فحص المدير بيمشي
      // السلسلة لفوق، والدورة بتكسر معنى التسلسل كله.
      let cursor: Employee | null = m;
      const seenMgr = new Set<string>();
      while (cursor?.managerId && !seenMgr.has(cursor.managerId)) {
        if (cursor.managerId === id)
          throw new BadRequestException('ماينفعش تعمل دورة في تسلسل المديرين');
        seenMgr.add(cursor.managerId);
        cursor = await this.employees.findOne({
          where: { id: cursor.managerId },
        });
      }
    }
    const prevAccountStatus = e.accountStatus;
    let saved: Employee;
    if (dto.managerId !== undefined) {
      // Team-extra P2-5: manager-chain validation + write under one
      // advisory lock with all employee rows locked in id order —
      // two concurrent edits (A under B, B under A) used to both
      // pass the read-then-save cycle check.
      saved = await this.ds.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          'employee-manager-hierarchy',
        ]);
        const rows = await tx.find(Employee, {
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
        const byId = new Map(rows.map((r) => [r.id, r]));
        const meRow = byId.get(id);
        if (!meRow) throw new NotFoundException('الموظف غير موجود');
        if (dto.managerId) {
          const mgr = byId.get(dto.managerId);
          if (!mgr) throw new NotFoundException('سجل موظف المدير غير موجود');
          if (mgr.accountStatus !== 'active')
            throw new BadRequestException(
              'المدير لازم يكون موظفًا نشطًا — الموظف الموقوف أو المنتهية خدمته ما يبقاش مدير',
            );
          let cursor: Employee | undefined = mgr;
          const seen = new Set<string>();
          while (cursor?.managerId && !seen.has(cursor.managerId)) {
            if (cursor.managerId === id)
              throw new BadRequestException(
                'ماينفعش تعمل دورة في تسلسل المديرين',
              );
            seen.add(cursor.managerId);
            cursor = byId.get(cursor.managerId);
          }
        }
        Object.assign(meRow, dto);
        return tx.save(meRow);
      });
      Object.assign(e, saved);
    } else {
      Object.assign(e, dto);
      saved = await this.employees.save(e);
    }
    // Hard rule (ChatGPT roles plan, Ahmed approved 2026-12-15):
    // suspending/terminating an employee revokes ALL his sessions at
    // once — like account suspension — not only his staff powers on
    // the next request. Reactivation never resurrects old sessions.
    // Adv5 P2-2: re-suspending/re-terminating also revokes — the
    // person may hold live customer sessions minted meanwhile.
    void prevAccountStatus;
    if (
      dto.accountStatus === 'suspended' ||
      dto.accountStatus === 'terminated' ||
      dto.accountStatus === 'on_leave'
    ) {
      await revokeAllUserSessions(
        this.ds,
        e.userId,
        `employee-${dto.accountStatus}`,
      );
    }
    // Role-audit fix round (terminated-employee customRoleId) — a
    // terminated employee kept his directly assigned custom role
    // until the owner revoked it by hand: effectivePermissions()
    // grants customRoleId powers with no look at the employee record,
    // so the "terminated" person kept the staff role's permissions
    // on every request (the record-delete path already cleared it —
    // R26 W7 — but the terminate path did not). Termination now
    // revokes the role automatically, clearing customRoleId AND its
    // vendor scope together (the same pair assignRole revokes
    // together). Enforced on EVERY terminate save, not only the first
    // transition, so a role assigned before this fix (or re-assigned
    // to a terminated record) is revoked too. The user account itself
    // is untouched (password, base role, vendor/courier capacities
    // stay) — the person simply continues as a plain customer/vendor,
    // and a later re-hire needs an explicit new assignment.
    // Permissions resolve from the DB on every request, and the
    // suspend/terminate transition above also revokes all sessions.
    let roleCleared = false;
    if (dto.accountStatus === 'terminated') {
      const linked = await this.users.findOne({ where: { id: e.userId } });
      if (linked && linked.customRoleId) {
        roleCleared = true;
        // Adv5 P2-10e: field-scoped update, never a stale full save.
        await this.users.update(
          { id: linked.id },
          {
            customRoleId: null,
            scopeVendorId: null,
            customRoleExpiresAt: null,
          },
        );
      }
    }
    // Employee record/permission change: force reconnect+resync.
    try {
      this.realtime?.closeUser(e.userId, 'permissions-changed');
    } catch {
      /* */
    }
    await this.empActivity.save(
      this.empActivity.create({
        employeeId: id,
        action: 'employee.updated',
        details: {
          by: user.id,
          changes: dto,
          ...(roleCleared ? { roleCleared: true } : {}),
        },
      }),
    );
    await this.log(user.id, 'employee.updated', 'employee', id, {
      changes: dto,
      ...(roleCleared ? { roleCleared: true } : {}),
    });
    return saved;
  }
  /** Fix round 23 (X4) — owner-only hard delete of a TERMINATED
   *  employee record (DELETE /admin/employees/:id). Only the employee
   *  row and its activity log go — the linked user account is NOT
   *  deleted (that is DELETE /admin/users/:id, which already purges
   *  the employee record + activity with the account). Guards: the DB
   *  role must be admin (not just the JWT claim — same rule as
   *  deleteTicket/deleteUser, so no custom role that somehow holds
   *  employees.manage can delete), 404 for a missing record, 409
   *  unless the record is terminated, 403 if the linked user is the
   *  platform owner (he can never be terminated, so such a row must
   *  never be deletable through this path either). Writes one audit
   *  entry (`employee.deleted`); the audit log itself is NEVER deleted. */
  async deleteEmployee(id: string, user: AuthedUser) {
    // مسح سجل موظف منتهي بكود المسار employees.manage (المالك أو
    // ممنوحه) — بسقف التسلسل: لا نفسه ولا المالك ولا مديره.
    await assertOwnerOrGranted(this.ds, user, ['employees.manage']);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الموظف غير موجود');
    const e = await this.employees.findOne({ where: { id } });
    if (!e) throw new NotFoundException('الموظف غير موجود');
    await this.assertEmployeeDelegateTarget(user, e.userId);
    if (e.accountStatus !== 'terminated')
      throw new ConflictException('مسح سجل الموظف للمنتهية خدمته بس');
    const linked = await this.users.findOne({ where: { id: e.userId } });
    if (linked?.role === 'admin')
      throw new ForbiddenException('ماينفعش مسح مالك المنصة');
    if (await isManagerOf(this.ds, user.id, e.userId)) {
      throw new ForbiddenException('ممنوع تمسح سجل مديرك — حماية التسلسل');
    }
    // Coverage P2-13: one transaction — activity, commission
    // rates/payments, recruiter references, manager children,
    // role clearing and the record itself land or none do.
    let activity: { affected?: number | null } = { affected: 0 };
    const cleanup = async (tx: EntityManager | null) => {
      const empRepo = tx ? tx.getRepository(Employee) : this.employees;
      const actRepo = tx
        ? tx.getRepository(EmployeeActivity)
        : this.empActivity;
      activity = await actRepo.delete({
        employeeId: id,
      });
      const rateRepo = tx
        ? tx.getRepository(EmployeeCommissionRate)
        : this.empCommRates;
      const payRepo = tx
        ? tx.getRepository(EmployeeCommissionPayment)
        : this.empCommPayments;
      await rateRepo.delete({ employeeId: id } as never);
      await payRepo.delete({ employeeId: id } as never);
      // Vendors recruited by this employee become direct; history
      // rows keep the (now dangling) employeeId for past reports.
      await (tx ? tx.getRepository(Vendor) : this.vendors).update(
        { recruitedByEmployeeId: id } as never,
        { recruitedByEmployeeId: null } as never,
      );
      await empRepo.update(
        { managerId: id } as never,
        { managerId: null } as never,
      );
      await empRepo.remove(e as never);
    };
    if (typeof this.ds?.transaction === 'function') {
      await this.ds.transaction(async (tx) => cleanup(tx));
    } else {
      await cleanup(null);
    }
    // Fix round 26 (W7) — the deleted record was the ONLY thing that
    // made this user "an employee": leaving users.customRoleId set
    // left the directory badge (which reads the live customRoleId
    // from GET /admin/users, resolved against the server roles)
    // showing the role while the Roles section (which counts employee
    // records only) said "assigned to nobody". Live case: «مستخدم»
    // 01000000003 lost his employee record in R23 X4 but kept the
    // dangling role. Clear the role AND its vendor scope — the same
    // pair assignRole revokes together — so no dangling assignment
    // survives a record-delete. The user account itself is untouched
    // (password, base role and all data stay); a role assigned
    // directly to a plain user with no employee record (the R19
    // accountant pattern) is unaffected, since there is no record
    // to delete. The other paths need no change: deleteUser removes
    // the user row itself, and deleteRole already 409s while any
    // user holds the role.
    let roleCleared = false;
    if (linked && linked.customRoleId) {
      roleCleared = true;
      await this.users.update(
        { id: linked.id },
        { customRoleId: null, scopeVendorId: null, customRoleExpiresAt: null },
      );
    }
    try {
      this.realtime?.closeUser(e.userId, 'permissions-changed');
    } catch {
      /* */
    }
    await this.log(user.id, 'employee.deleted', 'employee', id, {
      userId: e.userId,
      jobTitle: e.jobTitle,
      roleCleared,
    });
    return {
      deleted: true,
      employeeId: id,
      userId: e.userId,
      jobTitle: e.jobTitle,
      activityDeleted: activity.affected ?? 0,
      roleCleared,
    };
  }
  /** Owner creates an employee + login account in one call. The temporary
   *  password is returned ONCE — the owner shows it to the employee, who
   *  must change it on first login. Security finish-line (2026-12-07):
   *  the old `Diarb-Temp-####` was 4 decimal digits from Math.random —
   *  9,000 combinations, no expiry, guessable in days at the login
   *  lockout rate and in minutes through the unmetered change-password
   *  path. Now 8 chars from crypto.randomBytes (48 bits). */
  private makeTempPassword() {
    return `Diarb-Temp-${crypto.randomBytes(6).toString('base64url')}`;
  }
  async createEmployeeWithUser(user: AuthedUser, dto: EmployeeWithUserDto) {
    // إنشاء موظف (سجل + حساب عند الحاجة) بكود المسار
    // employees.manage — بلا منح صلاحيات؛ إسناد الدور للمالك بس.
    await assertOwnerOrGranted(this.ds, user, ['employees.manage']);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // Fix round 5, H9 — resolve the person FIRST. The old code looked
    // the phone up and 409'd («Phone already registered») whenever the
    // phone belonged to an existing account — so assigning an existing
    // user as an employee could never succeed, and the frontend (which
    // swallows the 409) showed nothing at all. Now: an explicit
    // userId, or a phone that already belongs to an account, LINKS the
    // employee row to that existing user (no new account, no temp
    // password, password untouched). Only a genuinely new phone
    // creates a new login account with a temp password.
    // Coverage P1-9: validate/normalise identity BEFORE lookup —
    // a malformed phone/email must never mint an account.
    const rawPhone = (dto.phone ?? '').trim();
    if (rawPhone && !isEgyptianMobile(rawPhone)) {
      throw new BadRequestException(
        'رقم الموبايل غير صحيح — أدخل رقم موبايل مصري صحيح (11 رقمًا يبدأ بـ 01)',
      );
    }
    const phone = rawPhone ? normalizeEgyptianPhone(rawPhone) : rawPhone;
    if (dto.email?.trim()) {
      const em = dto.email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) {
        throw new BadRequestException('البريد الإلكتروني غير صحيح');
      }
    }
    let target: User | null = null;
    let existingUser = false;
    if (dto.userId) {
      // R55: a non-UUID userId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.userId))
        throw new NotFoundException('المستخدم غير موجود');
      target = await this.users.findOne({ where: { id: dto.userId } });
      if (!target) throw new NotFoundException('المستخدم غير موجود');
      if (
        dto.phone &&
        target.phone &&
        phone !== normalizeEgyptianPhone(target.phone)
      ) {
        throw new BadRequestException('رقم الموبايل مش مطابق للمستخدم');
      }
      existingUser = true;
    } else {
      target = await this.users.findOne({ where: { phone } });
      if (target) existingUser = true;
    }
    if (dto.departmentId) {
      // R55: a non-UUID departmentId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.departmentId))
        throw new NotFoundException('الإدارة غير موجودة');
      const d = await this.departments.findOne({
        where: { id: dto.departmentId },
      });
      if (!d) throw new NotFoundException('الإدارة غير موجودة');
      if (d.isActive === false)
        throw new BadRequestException(
          'الإدارة دي معطّلة — فعّلها الأول أو اختر إدارة تانية',
        );
    }
    if (dto.managerId) {
      // R55: a non-UUID managerId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.managerId))
        throw new NotFoundException('سجل موظف المدير غير موجود');
      const m = await this.employees.findOne({ where: { id: dto.managerId } });
      if (!m) throw new NotFoundException('سجل موظف المدير غير موجود');
      // Team-extra P2-5: the manager must be an ACTIVE employee —
      // assigning under a suspended/terminated manager left a dead
      // account shielded as a live manager in the hierarchy.
      if (m.accountStatus !== 'active')
        throw new BadRequestException(
          'المدير لازم يكون موظفًا نشطًا — الموظف الموقوف أو المنتهية خدمته ما يبقاش مدير',
        );
    }
    // Team-extra P2-4: an email held by ANOTHER account must not
    // mint a second account with the same email (email login then
    // resolves ambiguously). Clash = 409, never a silent link by
    // email alone either (phone/userId is the identity here).
    const email = dto.email?.trim().toLowerCase() || null;
    if (email) {
      const byEmail = await this.users.findOne({ where: { email } });
      if (byEmail && byEmail.id !== target?.id) {
        throw new ConflictException(
          'البريد ده مسجّل على حساب تاني — استخدم حسابه الموجود أو بريدًا مختلفًا',
        );
      }
    }
    if (target) {
      await this.assertLinkableEmployeeAccount(user, target);
      // ربط حساب موجود: لا نفسه ولا المالك ولا مديره ولا الأعلى.
      await this.assertEmployeeDelegateTarget(user, target.id);
      const dup = await this.employees.findOne({
        where: { userId: target.id },
      });
      if (dup) throw new ConflictException('المستخدم ده عنده سجل موظف أصلًا');
    }
    if (existingUser && target) {
      try {
        const e = await this.employees.save(
          this.employees.create({
            userId: target.id,
            jobTitle: dto.jobTitle,
            departmentId: dto.departmentId,
            managerId: dto.managerId,
            hireDate: dto.hireDate ?? null,
            accountStatus: 'active',
          }),
        );
        await this.empActivity.save(
          this.empActivity.create({
            employeeId: e.id,
            action: 'employee.created',
            details: {
              by: user.id,
              jobTitle: dto.jobTitle,
              existingUser: true,
            },
          }),
        );
        await this.log(user.id, 'employee.created', 'employee', e.id, {
          userId: target.id,
          jobTitle: dto.jobTitle,
          existingUser: true,
        });
        await this.notifyAdmins(
          'employee',
          'موظف جديد',
          `موظف جديد: «${target.fullName}» — ${dto.jobTitle}`,
          {
            employeeId: e.id,
            userId: target.id,
            customerName: target.fullName,
          },
        );
        return {
          employee: e,
          userId: target.id,
          tempPassword: null,
          existingUser: true,
        };
      } catch (e) {
        if (
          e instanceof QueryFailedError &&
          (e as QueryFailedError & { code?: string }).code === '23505'
        ) {
          throw new ConflictException('المستخدم ده عنده سجل موظف أصلًا');
        }
        throw e;
      }
    }
    // Team-extra P2-4: creating a NEW login account (temp password
    // returned to the caller, phone pre-verified by vouch) is the
    // platform owner's alone — an employees.manage delegate could
    // otherwise mint a verified account in an unregistered
    // person's name/phone, log in as them, and block their own
    // registration. Delegates link EXISTING accounts only.
    await assertPlatformOwnerOnly(this.ds, user);
    const tempPassword = this.makeTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    let u: User;
    let e: Employee;
    try {
      // Coverage P1-9: user + employee + activity + audit in ONE
      // transaction — a failure never leaves a login account with
      // a temp password nobody received.
      const run = async (tx: EntityManager | null) => {
        const usersRepo = tx ? tx.getRepository(User) : this.users;
        const empRepo = tx ? tx.getRepository(Employee) : this.employees;
        const actRepo = tx
          ? tx.getRepository(EmployeeActivity)
          : this.empActivity;
        const createdUser = await usersRepo.save(
          usersRepo.create({
            phone,
            email,
            passwordHash,
            fullName: dto.fullName,
            role: 'customer',
            mustChangePassword: true,
          // R35 (S11-D-01): owner-created employee accounts are owner-vouched
          // — the owner created them in person and hands over the temp
          // password, so they count as activated (they must still change
          // the temp password on first use; the guard enforces that).
          // Role-audit fix round (F27): record the vouch as the activation
          // method, so the UI says «مفعّل من الإدارة», never «بكود التفعيل».
            phoneVerified: true,
            activationMethod: 'manual',
          }),
        );
        const createdEmp = await empRepo.save(
          empRepo.create({
            userId: createdUser.id,
            jobTitle: dto.jobTitle,
            departmentId: dto.departmentId,
            managerId: dto.managerId,
            hireDate: dto.hireDate ?? null,
            accountStatus: 'active',
          }),
        );
        await actRepo.save(
          actRepo.create({
            employeeId: createdEmp.id,
            action: 'employee.created',
            details: { by: user.id, jobTitle: dto.jobTitle },
          }),
        );
        if (tx) {
          const actor = await tx
            .getRepository(User)
            .findOne({ where: { id: user.id } });
          await tx.save(
            tx.create(AuditLog, {
              actorId: user.id,
              actorName: actor?.fullName ?? null,
              action: 'employee.created',
              resourceType: 'employee',
              resourceId: createdEmp.id,
              details: { userId: createdUser.id, jobTitle: dto.jobTitle },
            }),
          );
        }
        return { createdUser, createdEmp };
      };
      const out =
        typeof this.ds?.transaction === 'function'
          ? await this.ds.transaction(async (tx) => run(tx))
          : await run(null);
      u = out.createdUser;
      e = out.createdEmp;
    } catch (err) {
      // Unique phone / lower(email) index race -> honest 409.
      if (
        err instanceof QueryFailedError &&
        (err as QueryFailedError & { code?: string }).code === '23505'
      ) {
        throw new ConflictException(
          'رقم الموبايل أو البريد مسجّل على حساب موجود أصلًا',
        );
      }
      throw err;
    }
    if (typeof this.ds?.transaction !== 'function') {
      await this.log(user.id, 'employee.created', 'employee', e.id, {
        userId: u.id,
        jobTitle: dto.jobTitle,
      });
    }
    await this.notifyAdmins(
      'employee',
      'موظف جديد',
      `موظف جديد: «${u.fullName}» — ${dto.jobTitle}`,
      { employeeId: e.id, userId: u.id, customerName: u.fullName },
    );
    return { employee: e, tempPassword };
  }
  /** Owner re-issues a temporary password any time (old one stops working).
   *  Returned ONCE; the employee must change it on next login.
   *  Security finish-line (2026-12-07): resetting ANY user's password is
   *  Ahmed-alone — the same rule R35 (D-66) enforced on
   *  POST /admin/users/:id/reset-password. The old code gated this only
   *  on the grantable `employees.manage` permission, so a staff member
   *  holding it could reset any employee's password — including an
   *  employee row linked to the owner's own account (such rows exist;
   *  B6 only guards terminate/delete) — and take the account over.
   *  The DB-role owner check closes that chain; the tokenVersion bump
   *  kills every already-issued token for the account at once. */
  async tempPasswordForEmployee(id: string, user: AuthedUser) {
    // Team-extra P2-4: the temp password is RETURNED to the caller,
    // so issuing one is credential issuance — platform owner only,
    // never an employees.manage delegate (account takeover shape).
    await assertPlatformOwnerOnly(this.ds, user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الموظف غير موجود');
    const e = await this.employees.findOne({ where: { id } });
    if (!e) throw new NotFoundException('الموظف غير موجود');
    const u = await this.users.findOne({ where: { id: e.userId } });
    if (!u) throw new NotFoundException('حساب الموظف غير موجود');
    // سقف التسلسل (2026-12-11): المالك/المدير/الأعلى صلاحية بره
    // سلطة الممنوح employees.manage (كان يقدر يستولي على حساب
    // موظف بصلاحيات أعلى منه مش مديره المباشر).
    await assertCanActOnUser(this.ds, user, u.id);
    await assertNotSelfDealing(this.ds, user, u.id);
    const tempPassword = this.makeTempPassword();
    // Adv5 P2-10e: field-scoped update only.
    await this.users.update(
      { id: u.id },
      {
        passwordHash: await bcrypt.hash(tempPassword, 10),
        mustChangePassword: true,
      },
    );
    // Revoke every already-issued token: the old password's sessions
    // must die with it, not linger behind the mustChangePassword gate.
    // revokeAllUserSessions also bumps tokenVersion (no double bump).
    await revokeAllUserSessions(this.ds, u.id, 'employee-password-reset');
    try {
      this.realtime?.closeUser(u.id, 'password-reset');
    } catch {
      /* */
    }
    await this.empActivity.save(
      this.empActivity.create({
        employeeId: id,
        action: 'employee.password_reset',
        details: { by: user.id },
      }),
    );
    await this.log(user.id, 'employee.password_reset', 'employee', id, {});
    // F32 (notifs-matrix): a password reset is a security event the
    // account holder must hear about — the temp password reaches him
    // out of band, but the bell must record that the owner reset it.
    await this.notify(
      u.id,
      'account',
      'تمت إعادة تعيين كلمة المرور الخاصة بك',
      'أعاد مالك المنصة تعيين كلمة المرور الخاصة بحسابك — استخدم كلمة المرور المؤقتة التي سلّمها لك ثم غيّرها فور تسجيل الدخول',
      { senderName: 'مالك المنصة' },
    );
    return { tempPassword };
  }
  async resetEmployeePassword(
    id: string,
    user: AuthedUser,
    newPassword: string,
  ) {
    // Set-only strength policy (min/common + 72-byte cap), same as
    // self-service set points; existing passwords are untouched.
    assertPasswordStrength(newPassword);
    // Security finish-line (2026-12-07): owner-only, like
    // tempPasswordForEmployee above — a grantable `employees.manage`
    // must never be enough to set another person's password.
    // Team-extra P2-4: enforce the platform-owner identity the
    // comment always promised (was employees.manage delegate).
    await assertPlatformOwnerOnly(this.ds, user);
    await assertStepUpFor(this.ds, user.id, user.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الموظف غير موجود');
    const e = await this.employees.findOne({ where: { id } });
    if (!e) throw new NotFoundException('الموظف غير موجود');
    const u = await this.users.findOne({ where: { id: e.userId } });
    if (!u) throw new NotFoundException('حساب الموظف غير موجود');
    // سقف التسلسل (2026-12-11): المالك/المدير/الأعلى صلاحية بره
    // سلطة الممنوح employees.manage (كان يقدر يستولي على حساب
    // موظف بصلاحيات أعلى منه مش مديره المباشر).
    await assertCanActOnUser(this.ds, user, u.id);
    await assertNotSelfDealing(this.ds, user, u.id);
    await this.users.update(
      { id: u.id },
      {
        passwordHash: await bcrypt.hash(newPassword, 10),
        mustChangePassword: true,
      },
    );
    // Revoke every already-issued token (see tempPasswordForEmployee).
    // revokeAllUserSessions also bumps tokenVersion (no double bump).
    await revokeAllUserSessions(this.ds, u.id, 'employee-password-reset');
    try {
      this.realtime?.closeUser(u.id, 'password-reset');
    } catch {
      /* */
    }
    await this.empActivity.save(
      this.empActivity.create({
        employeeId: id,
        action: 'employee.password_reset',
        details: { by: user.id },
      }),
    );
    await this.log(user.id, 'employee.password_reset', 'employee', id, {});
    // F32 (notifs-matrix): same security notice as tempPasswordForEmployee above.
    await this.notify(
      u.id,
      'account',
      'تمت إعادة تعيين كلمة المرور الخاصة بك',
      'أعاد مالك المنصة تعيين كلمة المرور الخاصة بحسابك — استخدم كلمة المرور الجديدة التي سلّمها لك ثم غيّرها فور تسجيل الدخول',
      { senderName: 'مالك المنصة' },
    );
    return { reset: true };
  }
  async employeeActivity(id: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الموظف غير موجود');
    const e = await this.employees.findOne({ where: { id } });
    if (!e) throw new NotFoundException('الموظف غير موجود');
    return this.empActivity.find({
      where: { employeeId: id },
      order: { createdAt: 'DESC' },
      take: 200,
    });
  }

  // ---------------- عمولة الموظف على التجار اللي جابهم ----------------
  // (Ahmed 2026-12-08 19:01 — «الموظف اللي جاب التاجر» + نسبة لكل
  // موظف + تقرير «عمولات الموظفين» + تعليم «اتدفعت».)

  /** موظف نشط موجود وإلا 404/400 — نفس قاعدة التحقق في catalog. */
  private async requireEmployeeAnyStatus(id: string): Promise<Employee> {
    if (!UUID_RE.test(id)) throw new NotFoundException('الموظف غير موجود');
    const e = await this.employees.findOne({ where: { id } });
    if (!e) throw new NotFoundException('الموظف غير موجود');
    return e;
  }
  private async requireActiveEmployee(id: string): Promise<Employee> {
    if (!UUID_RE.test(id)) throw new NotFoundException('الموظف غير موجود');
    const e = await this.employees.findOne({ where: { id } });
    if (!e) throw new NotFoundException('الموظف غير موجود');
    if (e.accountStatus !== 'active')
      throw new BadRequestException(
        'الموظف النشط بس هو اللي يقدر يجلب أنشطة ويكسب عمولة',
      );
    return e;
  }

  /** اسم الموظف للعرض من حسابه المرتبط. */
  private async employeeDisplayName(e: Employee): Promise<string> {
    const u = await this.users.findOne({ where: { id: e.userId } });
    return (u?.fullName ?? '').trim() || e.jobTitle || e.id.slice(0, 8);
  }

  /** المالك بس: تعيين/تغيير الموظف اللي جاب التاجر (تصحيح بعد
   *  الاعتماد). employeeId null = «مباشر / مفيش موظف». تدقيق. */
  async setVendorRecruiter(
    vendorId: string,
    employeeId: string | null | undefined,
    admin: AuthedUser,
  ) {
    await this.assertOwner(admin, 'employee_commissions.manage');
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const emp = employeeId
      ? await this.requireActiveEmployee(employeeId)
      : null;
    await assertNotSelfDealing(this.ds, admin, emp?.userId);
    const prev = v.recruitedByEmployeeId ?? null;
    v.recruitedByEmployeeId = emp ? emp.id : null;
    await this.vendors.save(v);
    // Coverage P1-8: history row in the same breath — past sales
    // stay credited to the previous recruiter.
    await recordRecruiterChange(this.ds, vendorId, v.recruitedByEmployeeId, admin.id);
    await this.log(admin.id, 'vendor.recruiter_changed', 'vendor', vendorId, {
      nameAr: v.nameAr,
      fromEmployeeId: prev,
      toEmployeeId: v.recruitedByEmployeeId,
    });
    return { vendorId, recruitedByEmployeeId: v.recruitedByEmployeeId };
  }

  /** المالك بس: نسبة عمولة موظف (0–100). سطر تاريخ جديد يسري من
   *  الآن لقدام؛ السطور القديمة تبقى لتاريخها (مش بأثر رجعي). تدقيق. */
  async setEmployeeCommissionRate(
    employeeId: string,
    ratePercent: number,
    admin: AuthedUser,
  ) {
    await this.assertOwner(admin, 'employee_commissions.manage');
    // Coverage P1-8: a suspended/terminated employee's already-
    // earned commission rate can still be set (settlement).
    const emp = await this.requireEmployeeAnyStatus(employeeId);
    await assertNotSelfDealing(this.ds, admin, emp.userId);
    const rate = Number(ratePercent);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      throw new BadRequestException('نسبة العمولة لازم تكون رقمًا بين 0 و100');
    }
    const row = await this.empCommRates.save(
      this.empCommRates.create({
        employeeId: emp.id,
        ratePercent: rate,
        effectiveFrom: new Date(),
        createdById: admin.id,
      }),
    );
    await this.log(
      admin.id,
      'employee.commission_rate_set',
      'employee',
      emp.id,
      {
        name: await this.employeeDisplayName(emp),
        ratePercent: rate,
      },
    );
    // Sections audit: the employee's own commission rate changed
    // silently — money terms must reach the person they bind.
    if (emp.userId && emp.userId !== admin.id) {
      await this.notify(
        emp.userId,
        'employee',
        'اتحدّثت نسبة عمولتك',
        `نسبة عمولتك بقت ${rate}% من دلوقتي`,
        { employeeId: emp.id, senderName: 'مالك المنصة' },
      );
    }
    return {
      employeeId: emp.id,
      ratePercent: rate,
      effectiveFrom: row.effectiveFrom,
      id: row.id,
    };
  }

  /** النسبة الحالية لموظف + تاريخ نسبه (لملف الموظف). المالك أو
   *  الموظف نفسه؛ غيرهما 403. */
  async getEmployeeCommissionRate(employeeId: string, user: AuthedUser) {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    const own = await this.employees.findOne({
      where: { userId: user.id, accountStatus: 'active' },
    });
    const viewAll =
      dbUser?.role !== 'admin' &&
      (await this.hasPerm(user, 'employee_commissions.view_all'));
    if (
      dbUser?.role !== 'admin' &&
      !viewAll &&
      (!own || own.id !== employeeId)
    ) {
      throw new ForbiddenException('نسبة العمولة دي مش بتاعتك');
    }
    if (!UUID_RE.test(employeeId))
      throw new NotFoundException('الموظف غير موجود');
    const emp = await this.employees.findOne({ where: { id: employeeId } });
    if (!emp) throw new NotFoundException('الموظف غير موجود');
    const rows = await this.empCommRates.find({
      where: { employeeId },
      order: { effectiveFrom: 'DESC', createdAt: 'DESC' },
    });
    const current = rows.length ? Number(rows[0].ratePercent) : 0;
    return {
      employeeId,
      employeeName: await this.employeeDisplayName(emp),
      currentRate: current,
      effectiveFrom: rows[0]?.effectiveFrom ?? null,
      history: rows.map((r) => ({
        id: r.id,
        ratePercent: Number(r.ratePercent),
        effectiveFrom: r.effectiveFrom,
      })),
    };
  }

  /** تقرير «عمولات الموظفين»: إجمالي المنفذ/المعلّق/المسترد والصافي
   *  والعمولة المستحقة + تفصيلة كل تاجر + فترات «اتدفعت».
   *  - المالك: الكل، مع فلاتر الموظف/التاجر/الفترة.
   *  - الموظف: تقريره هو بس — employeeId آخر يرفض 403، وفلاتر
   *  التاجر تقتصر على تجاره هو.
   *  - الفترة حسب تاريخ إنشاء الطلب (نفس قاعدة التقارير المالية)،
   *    والاسترداد حسب وقت اعتماده (reviewedAt وإلا createdAt).
   *  - الحجوزات: عمولتها تتراكم مع كل دفعة فعلية (bookingPaymentParts:
   *    دفعة أولى بتاريخ paidAt + باقي بتاريخ balancePaidAt) — النسبة
   *    السارية وقت كل دفعة، والفترة حسب تاريخ الدفع لا إنشاء الحجز.
   *  - المنفذ = حالة مباعة (isSoldOrderStatus)؛ المعلّق = بانتظار
   *    تأكيد الدفع/جديد؛ الملغي لا يُحسب في أي عمود. */
  async employeeCommissionsReport(
    user: AuthedUser,
    q: { employeeId?: string; vendorId?: string; from?: string; to?: string },
  ) {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser)
      throw new ForbiddenException('المستخدم غير معروف — سجّل دخولك مرة أخرى');
    const isOwner = dbUser.role === 'admin';
    // Authz decision 2 (2026-12-22): self scope is the default
    // (employee_commissions.view); whole-team read is the SEPARATE
    // employee_commissions.view_all grant. view_all holders read
    // like the owner for scope (never mark-paid/rate writes).
    const viewAll =
      !isOwner &&
      (await this.hasPerm(user, 'employee_commissions.view_all'));
    const wholeTeam = isOwner || viewAll;
    let ownEmployeeId: string | null = null;
    let scopedEmployeeIds: string[] | null = null; // null = الكل
    if (!wholeTeam) {
      // Coverage P2-13: a granted employee_commissions.view holder
      // sees his own record's report even when not currently
      // active (settlement); no record = no report.
      const own = await this.employees.findOne({
        where: { userId: user.id },
      });
      if (!own)
        throw new ForbiddenException(
          'عرض تقارير العمولة للمالك أو صاحب سجل الموظف بس',
        );
      if (q.employeeId && q.employeeId !== own.id)
        throw new ForbiddenException('الموظف يقدر يعرض تقرير عمولته هو بس');
      ownEmployeeId = own.id;
      scopedEmployeeIds = [own.id];
    } else if (q.employeeId) {
      if (!UUID_RE.test(q.employeeId))
        throw new NotFoundException('الموظف غير موجود');
      const emp = await this.employees.findOne({ where: { id: q.employeeId } });
      if (!emp) throw new NotFoundException('الموظف غير موجود');
      scopedEmployeeIds = [emp.id];
    }
    // Authz decision 2: an explicit vendorId outside the caller's
    // scope is a hard 403 — never a silent zero (a silent zero in a
    // money report reads as "no commission due"). Checked before
    // payload (date) validation, authz-first. Scope follows
    // recruiter history (P1-8): a vendor he recruited earlier is
    // still his, even if reassigned since.
    let vendorFilter: Vendor | null = null;
    if (q.vendorId) {
      if (!UUID_RE.test(q.vendorId))
        throw new NotFoundException('النشاط غير موجود');
      vendorFilter = await this.vendors.findOne({ where: { id: q.vendorId } });
      if (!vendorFilter) throw new NotFoundException('النشاط غير موجود');
      if (!wholeTeam && ownEmployeeId) {
        let inScope =
          vendorFilter.recruitedByEmployeeId === ownEmployeeId;
        if (!inScope) {
          try {
            const hist = await this.ds
              .getRepository(VendorRecruiterHistory)
              .findOne({
                where: {
                  vendorId: vendorFilter.id,
                  employeeId: ownEmployeeId,
                },
              });
            inScope = !!hist;
          } catch {
            inScope = false; // pre-migration: current recruiter only
          }
        }
        if (!inScope)
          throw new ForbiddenException(
            'النشاط ده مش من التجار اللي جبتّهم — تقرير عمولتك لنشاطاتك أنت بس',
          );
      }
      if (!scopedEmployeeIds && vendorFilter.recruitedByEmployeeId)
        scopedEmployeeIds = [vendorFilter.recruitedByEmployeeId];
    }
    // حدود اليوم بتوقيت القاهرة لا UTC: طلب 01:00 القاهرة أول
    // الشهر كان يقع في الشهر السابق بحدود UTC (00:00Z = 02:00
    // القاهرة شتاءً) فتضيع عمولته من فترة شهره.
    if (q.from && !isRealDateStr(q.from))
      throw new BadRequestException('تاريخ البدء لازم يكون بصيغة YYYY-MM-DD');
    if (q.to && !isRealDateStr(q.to))
      throw new BadRequestException('تاريخ النهاية لازم يكون بصيغة YYYY-MM-DD');
    const from = q.from ? cairoDayStartInstant(q.from) : null;
    const to = q.to
      ? new Date(cairoDayStartInstant(addCalendarDays(q.to, 1)).getTime() - 1)
      : null;
    if (from && to && from > to)
      throw new BadRequestException(
        'تاريخ البدء لازم يكون قبل تاريخ النهاية أو يساويها',
      );
    // Coverage P1-8: scope follows recruiter HISTORY, not only
    // the vendor row's current recruiter — a vendor reassigned
    // away still credits his earlier recruiter for earlier sales.
    const historyRepo = this.ds.getRepository(VendorRecruiterHistory);
    let historyRows: VendorRecruiterHistory[] = [];
    try {
      historyRows = scopedEmployeeIds?.length
        ? await historyRepo.find({
            where: scopedEmployeeIds.map((employeeId) => ({ employeeId })),
            order: { effectiveFrom: 'ASC' },
          })
        : vendorFilter
          ? await historyRepo.find({
              where: { vendorId: vendorFilter.id },
              order: { effectiveFrom: 'ASC' },
            })
          : await historyRepo.find({ order: { effectiveFrom: 'ASC' } });
    } catch {
      historyRows = []; // pre-migration: current-recruiter fallback
    }
    const historyByVendor = new Map<string, VendorRecruiterHistory[]>();
    for (const h of historyRows) {
      const list = historyByVendor.get(h.vendorId) ?? [];
      list.push(h);
      historyByVendor.set(h.vendorId, list);
    }
    const historyVendorIds = [...historyByVendor.keys()];
    const vendorWhere: FindOptionsWhere<Vendor>[] = [];
    if (scopedEmployeeIds?.length)
      vendorWhere.push({
        recruitedByEmployeeId: In(scopedEmployeeIds),
      });
    if (historyVendorIds.length)
      vendorWhere.push({ id: In(historyVendorIds) });
    if (vendorFilter) vendorWhere.push({ id: vendorFilter.id });
    let vendors =
      scopedEmployeeIds && scopedEmployeeIds.length === 0 && !vendorFilter
        ? []
        : await this.vendors.find({
            where: vendorWhere.length ? vendorWhere : {},
          });
    if (vendorFilter) vendors = vendors.filter((v) => v.id === vendorFilter.id);
    // Full history for the vendors in scope (all recruiters).
    try {
      const full = vendors.length
        ? await historyRepo.find({
            where: vendors.map((v) => ({ vendorId: v.id })),
            order: { effectiveFrom: 'ASC' },
          })
        : [];
      historyByVendor.clear();
      for (const h of full) {
        const list = historyByVendor.get(h.vendorId) ?? [];
        list.push(h);
        historyByVendor.set(h.vendorId, list);
      }
    } catch {
      /* keep scoped history */
    }
    const vendorIds = vendors.map((v) => v.id);
    const employeeIds = scopedEmployeeIds ?? [
      ...new Set([
        ...vendors
          .map((v) => v.recruitedByEmployeeId)
          .filter((x): x is string => !!x),
        ...[...historyByVendor.values()]
          .flat()
          .map((h) => h.employeeId)
          .filter((x): x is string => !!x),
      ]),
    ];
    const emps = employeeIds.length
      ? await this.employees.find({ where: employeeIds.map((id) => ({ id })) })
      : [];
    const ratesByEmp = new Map<string, CommissionRateRow[]>();
    if (employeeIds.length) {
      const rateRows = await this.empCommRates.find({
        where: employeeIds.map((id) => ({ employeeId: id })),
        order: { effectiveFrom: 'ASC' },
      });
      for (const r of rateRows) {
        const list = ratesByEmp.get(r.employeeId) ?? [];
        list.push({
          ratePercent: Number(r.ratePercent),
          effectiveFrom: r.effectiveFrom,
        });
        ratesByEmp.set(r.employeeId, list);
      }
    }
    // الطلبات: حسب تاريخ الإنشاء في الفترة.
    const orders = vendorIds.length
      ? await this.orders.find({
          where: {
            vendorId: In(vendorIds),
            ...(from || to
              ? {
                  createdAt: Between(
                    from ?? new Date(0),
                    to ?? new Date(8640000000000000),
                  ),
                }
              : {}),
          },
          order: { createdAt: 'ASC' },
        })
      : [];
    // الاستردادات المعتمدة: حسب وقت الاعتماد (reviewedAt وإلا createdAt).
    const refundRows = vendorIds.length
      ? await this.refunds
          .createQueryBuilder('r')
          .where('r.kind IN (:...kinds)', { kinds: ['order', 'booking'] })
          .andWhere('r."vendorId" IN (:...vids)', { vids: vendorIds })
          .andWhere('r.status IN (:...st)', {
            st: [...APPROVED_REFUND_STATUSES],
          })
          .getMany()
      : [];
    const refundsInRange = refundRows.filter((r) => {
      const at = r.reviewedAt ?? r.createdAt;
      if (from && at < from) return false;
      if (to && at > to) return false;
      return true;
    });
    // فترات «اتدفعت» المتداخلة مع الفترة المطلوبة.
    const paidRows = employeeIds.length
      ? await this.empCommPayments.find({
          where: employeeIds.map((id) => ({ employeeId: id })),
          order: { fromDate: 'DESC' },
        })
      : [];
    const paidByEmp = new Map<
      string,
      { fromDate: string; toDate: string; paidAt: Date }[]
    >();
    for (const p of paidRows) {
      if (from && p.toDate < (q.from as string)) continue;
      if (to && p.fromDate > (q.to as string)) continue;
      const list = paidByEmp.get(p.employeeId) ?? [];
      list.push({ fromDate: p.fromDate, toDate: p.toDate, paidAt: p.paidAt });
      paidByEmp.set(p.employeeId, list);
    }
    // الحجوزات: تُحمّل كلها (بلا فلتر تاريخ إنشاء — تاريخ الدفع
    // الفعلي هو ما يحكم)، ويُؤخذ منها المباع فقط.
    const bookings = vendorIds.length
      ? await this.bookings.find({
          where: { vendorId: In(vendorIds) },
          order: { createdAt: 'ASC' },
        })
      : [];
    // Money-adversarial-2 P2: orphan bookings (vendorId null)
    // resolve through their resource's vendor, like every other
    // report — employee commission dropped them entirely.
    if (vendorIds.length) {
      const resRows = await this.resources.find({
        where: { vendorId: In(vendorIds) },
      });
      const orphans = resRows.length
        ? await this.bookings.find({
            where: {
              vendorId: IsNull(),
              resourceId: In(resRows.map((r) => r.id)),
            },
            order: { createdAt: 'ASC' },
          })
        : [];
      const resVendor = new Map(resRows.map((r) => [r.id, r.vendorId]));
      for (const b of orphans) {
        const vId = b.resourceId ? resVendor.get(b.resourceId) : null;
        if (vId && vendorIds.includes(vId)) {
          b.vendorId = vId;
          bookings.push(b);
        }
      }
    }
    const bookingsByVendor = new Map<string, typeof bookings>();
    for (const b of bookings) {
      if (!b.vendorId || !isSoldBookingStatus(b.status)) continue;
      const list = bookingsByVendor.get(b.vendorId) ?? [];
      list.push(b);
      bookingsByVendor.set(b.vendorId, list);
    }
    // Coverage P2-13: refund lookup map (was O(orders x refunds)).
    const refundByOrderId = new Map(
      refundRows.filter((r) => r.orderId).map((r) => [r.orderId, r]),
    );
    const ordersByVendor = new Map<string, typeof orders>();
    for (const o of orders) {
      if (!o.vendorId) continue; // طلب مفتوح بلا تاجر: لا عمولة موظف عليه.
      const list = ordersByVendor.get(o.vendorId) ?? [];
      list.push(o);
      ordersByVendor.set(o.vendorId, list);
    }
    const refundsByVendor = new Map<string, typeof refundsInRange>();
    for (const r of refundsInRange) {
      if (!r.orderId && !r.bookingId) continue;
      const list = refundsByVendor.get(r.vendorId) ?? [];
      list.push(r);
      refundsByVendor.set(r.vendorId, list);
    }
    type EmployeeCommissionOut = {
      employeeId: string;
      employeeName: string;
      currentRate: number;
      executedCount: number;
      executedTotal: number;
      pendingCount: number;
      pendingTotal: number;
      refundedCount: number;
      refundedTotal: number;
      net: number;
      commission: number;
      ratesUsed: number[];
      paidPeriods: { fromDate: string; toDate: string; paidAt: Date }[];
      vendors: {
        vendorId: string;
        vendorName: string;
        executedCount: number;
        executedTotal: number;
        pendingCount: number;
        pendingTotal: number;
        refundedCount: number;
        refundedTotal: number;
        net: number;
        commission: number;
        ratesUsed: number[];
      }[];
    };
    const employeesOut: EmployeeCommissionOut[] = [];
    let grand = {
      executedCount: 0,
      executedTotal: 0,
      pendingCount: 0,
      pendingTotal: 0,
      refundedCount: 0,
      refundedTotal: 0,
      net: 0,
      commission: 0,
    };
    for (const emp of emps) {
      const rates = ratesByEmp.get(emp.id) ?? [];
      const empVendors = vendors.filter(
        (v) =>
          v.recruitedByEmployeeId === emp.id ||
          (historyByVendor.get(v.id) ?? []).some(
            (h) => h.employeeId === emp.id,
          ),
      );
      const perVendor: Array<{
        vendorId: string;
        vendorName: string;
        executedCount: number;
        executedTotal: number;
        pendingCount: number;
        pendingTotal: number;
        refundedCount: number;
        refundedTotal: number;
        net: number;
        commission: number;
        ratesUsed: number[];
      }> = [];
      for (const v of empVendors) {
        // أجزاء دفع الحجوزات المباعة: كل دفعة فعلية صف مستقل بتاريخ
        // دفعها (النسبة السارية وقت الدفعة، والفترة حسب تاريخ الدفع).
        const bookingRows = (bookingsByVendor.get(v.id) ?? []).flatMap((b) =>
          bookingPaymentParts({
            paidAmount: Number(b.paidAmount ?? 0),
            paidOnlineAmount: Number(b.paidOnlineAmount ?? 0),
            paidCashAmount: Number(b.paidCashAmount ?? 0),
            paidAt: b.paidAt ?? null,
            balancePaidAt: b.balancePaidAt ?? null,
          }).flatMap((part) => {
            const at = part.at ?? b.paidAt ?? b.createdAt;
            if (from && at < from) return [];
            if (to && at > to) return [];
            // Coverage P1-8: credit whoever recruited at pay time.
            if (
              recruiterAt(
                historyByVendor.get(v.id) ?? [],
                v.recruitedByEmployeeId,
                at,
              ) !== emp.id
            )
              return [];
            return [
              {
                vendorId: v.id,
                total: part.amount,
                status: 'delivered',
                createdAt: at,
              },
            ];
          }),
        );
        const c = computeEmployeeCommission(
          [
            // تدقيق 2026-12-10: المنفذ بمبلغ المحصّل فعلًا —
            // المؤكد غير المدفوع وCOD قبل التسليم صفر، والجزئي
            // المسترد بلقطة الأصلي ثم يُخصم المسترد مرة واحدة.
            ...(ordersByVendor.get(v.id) ?? [])
              .filter(
                (o) =>
                  recruiterAt(
                    historyByVendor.get(v.id) ?? [],
                    v.recruitedByEmployeeId,
                    o.createdAt,
                  ) === emp.id,
              )
              .map((o) => ({
              vendorId: v.id,
              status: o.status,
              createdAt: o.createdAt,
              total: isSoldOrderStatus(o.status)
                ? employeeOrderCollected({
                    status: o.status,
                    paymentMethod: o.paymentMethod ?? null,
                    paymentStatus: o.paymentStatus,
                    total: Number(o.total),
                    subtotal: Number(o.subtotal),
                    cashOnDeliveryFee: Number(
                      o.cashOnDeliveryFee ?? o.deliveryFee ?? 0,
                    ),
                    originalTotal:
                      refundByOrderId.get(o.id)?.originalTotal != null
                        ? Number(refundByOrderId.get(o.id)!.originalTotal)
                        : null,
                    paymentModeSnapshot: o.paymentModeSnapshot ?? null,
                    amountDueNow: o.amountDueNow ?? null,
                    balanceDue: o.balanceDue ?? null,
                    // Adv4 P2-7: a delivered split_online order
                    // whose balance WAS paid online collects the
                    // balance too — omitting balancePaidAt priced
                    // employee commission on the deposit only.
                    balancePaidAt: o.balancePaidAt ?? null,
                  })
                : Number(o.total),
              })),
            ...bookingRows,
          ],
          (refundsByVendor.get(v.id) ?? [])
            .filter(
              (r) =>
                recruiterAt(
                  historyByVendor.get(v.id) ?? [],
                  v.recruitedByEmployeeId,
                  r.reviewedAt ?? r.createdAt,
                ) === emp.id,
            )
            .map((r) => ({
              vendorId: v.id,
              amount: Number(r.amount),
              at: r.reviewedAt ?? r.createdAt,
            })),
          rates,
        );
        perVendor.push({
          vendorId: v.id,
          vendorName: v.nameAr,
          executedCount: c.executedCount,
          executedTotal: c.executedTotal,
          pendingCount: c.pendingCount,
          pendingTotal: c.pendingTotal,
          refundedCount: c.refundedCount,
          refundedTotal: c.refundedTotal,
          net: c.net,
          commission: c.commission,
          ratesUsed: c.ratesUsed,
        });
      }
      // Prio-reports (2026-12-15): money columns sum in exact
      // piastres (sumMoney) — plain float addition of round2 values
      // printed e.g. 0.30000000000000004 in employee/grand totals.
      const tot = {
        executedCount: perVendor.reduce((a, v) => a + v.executedCount, 0),
        executedTotal: sumMoney(perVendor.map((v) => v.executedTotal)),
        pendingCount: perVendor.reduce((a, v) => a + v.pendingCount, 0),
        pendingTotal: sumMoney(perVendor.map((v) => v.pendingTotal)),
        refundedCount: perVendor.reduce((a, v) => a + v.refundedCount, 0),
        refundedTotal: sumMoney(perVendor.map((v) => v.refundedTotal)),
        net: sumMoney(perVendor.map((v) => v.net)),
        commission: sumMoney(perVendor.map((v) => v.commission)),
      };
      grand = {
        executedCount: grand.executedCount + tot.executedCount,
        executedTotal: sumMoney([grand.executedTotal, tot.executedTotal]),
        pendingCount: grand.pendingCount + tot.pendingCount,
        pendingTotal: sumMoney([grand.pendingTotal, tot.pendingTotal]),
        refundedCount: grand.refundedCount + tot.refundedCount,
        refundedTotal: sumMoney([grand.refundedTotal, tot.refundedTotal]),
        net: sumMoney([grand.net, tot.net]),
        commission: sumMoney([grand.commission, tot.commission]),
      };
      employeesOut.push({
        employeeId: emp.id,
        employeeName: await this.employeeDisplayName(emp),
        currentRate: rates.length ? rateAt(rates, new Date()) : 0,
        ...tot,
        ratesUsed: [...new Set(perVendor.flatMap((v) => v.ratesUsed))].sort(
          (a, b) => a - b,
        ),
        paidPeriods: paidByEmp.get(emp.id) ?? [],
        vendors: perVendor,
      });
    }
    return {
      from: q.from ?? null,
      to: q.to ?? null,
      scope: isOwner ? 'owner' : viewAll ? 'team' : 'employee',
      employeeId: scopedEmployeeIds?.length === 1 ? scopedEmployeeIds[0] : null,
      vendorId: vendorFilter?.id ?? null,
      totals: grand,
      employees: employeesOut,
    };
  }

  /** المالك بس: تعليم فترة موظف «اتدفعت» (من-إلى). الدفع نفسه برّه
   *  التطبيق — هذا سجل إثبات فقط. تكرار نفس الفترة بالضبط 409. */
  async markEmployeeCommissionPaid(
    employeeId: string,
    from: string,
    to: string,
    admin: AuthedUser,
  ) {
    // Audit finance-deep (H3) — overlap check + insert were
    // check-then-act: 8 concurrent identical mark-paid calls wrote
    // 2 paid-period rows for the same days. One advisory xact lock
    // per employee serialises check+insert across processes; losers
    // re-read after the winner commits and take the overlap 409.
    const result =
      typeof this.ds?.transaction !== 'function'
        ? await this.markEmployeeCommissionPaidLocked(
            employeeId,
            from,
            to,
            admin,
          )
        : await this.ds.transaction(async (tx) => {
            await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
              `employee-commission-paid:${employeeId}`,
            ]);
            return this.markEmployeeCommissionPaidLocked(
              employeeId,
              from,
              to,
              admin,
            );
          });
    // Notify after commit — never hold the advisory lock across a
    // push send.
    const { _notifyUserId, ...pub } = result as typeof result & {
      _notifyUserId?: string | null;
    };
    if (_notifyUserId && _notifyUserId !== admin.id) {
      await this.notify(
        _notifyUserId,
        'employee',
        'اتعلّمت عمولتك مدفوعة',
        `عمولتك عن الفترة من ${from} لحد ${to} اتعلّمت مدفوعة`,
        { employeeId, senderName: 'مالك المنصة' },
      );
    }
    return pub;
  }
  private async markEmployeeCommissionPaidLocked(
    employeeId: string,
    from: string,
    to: string,
    admin: AuthedUser,
  ) {
    await this.assertOwner(admin, 'employee_commissions.manage');
    // Coverage P1-8: marking already-earned commission paid must
    // work after suspension/termination too.
    const emp = await this.requireEmployeeAnyStatus(employeeId);
    await assertNotSelfDealing(this.ds, admin, emp.userId);
    if (!isRealDateStr(from) || !isRealDateStr(to)) {
      throw new BadRequestException(
        'تاريخ البدء والنهاية لازم يكونا تاريخين حقيقيين بصيغة YYYY-MM-DD',
      );
    }
    if (from > to)
      throw new BadRequestException(
        'تاريخ البدء لازم يكون قبل تاريخ النهاية أو يساويها',
      );
    // Ultimate-business audit: an OVERLAPPING paid period double-marks
    // the same days as paid (exact-duplicate was already 409).
    const prior = await this.empCommPayments.find({
      where: { employeeId: emp.id },
    });
    if (prior.some((p) => from <= p.toDate && to >= p.fromDate)) {
      throw new ConflictException(
        'الفترة دي متداخلة مع فترة متعلمة مدفوعة للموظف ده أصلًا',
      );
    }
    const row = await this.empCommPayments.save(
      this.empCommPayments.create({
        employeeId: emp.id,
        fromDate: from,
        toDate: to,
        paidAt: new Date(),
        paidById: admin.id,
      }),
    );
    await this.log(
      admin.id,
      'employee.commission_marked_paid',
      'employee',
      emp.id,
      {
        name: await this.employeeDisplayName(emp),
        fromDate: from,
        toDate: to,
      },
    );
    return {
      employeeId: emp.id,
      fromDate: row.fromDate,
      toDate: row.toDate,
      paidAt: row.paidAt,
      _notifyUserId: emp.userId ?? null,
    };
  }
}

// ---------------- Controllers ----------------
@Controller('badges')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class BadgesController {
  constructor(private svc: OpsService) {}
  @RequirePermissions('badges.view')
  @Get('vendors/:vendorId')
  get(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.getBadge(id, u);
  }
  @RequirePermissions('vendors.update_own')
  @Post('vendors/:vendorId/documents')
  submitDoc(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateDocDto,
  ) {
    return this.svc.submitDocument(id, u, dto);
  }
  @RequirePermissions('badges.manage')
  @Post('vendors/:vendorId/documents/:docId/review')
  reviewDoc(
    @Param('vendorId') vid: string,
    @Param('docId') did: string,
    @CurrentUser() u: AuthedUser,
    @Body() b: DocumentReviewBodyDto,
  ) {
    return this.svc.reviewDocument(vid, did, u, b.status, b.note);
  }
  @RequirePermissions('badges.manage')
  @Post('vendors/:vendorId/verify-phone')
  verifyPhone(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.verifyPhone(id, u);
  }
  @RequirePermissions('badges.manage')
  @Post('vendors/:vendorId/grant')
  grant(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: GrantBadgeDto,
  ) {
    return this.svc.grantBadge(id, u, dto);
  }
  @RequirePermissions('badges.manage')
  @Post('vendors/:vendorId/revoke')
  revoke(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() b: ReasonBodyDto,
  ) {
    return this.svc.revokeBadge(id, u, b?.reason);
  }
  @RequirePermissions('badges.manage')
  @Post('vendors/:vendorId/violations')
  violation(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: ViolationDto,
  ) {
    return this.svc.addViolation(id, u, dto);
  }
}

@Controller('tickets')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class TicketsController {
  constructor(private svc: OpsService) {}
  @RequirePermissions('tickets.create')
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateTicketDto,
  ) {
    return this.svc.createTicket(u, dto);
  }
  @RequirePermissions('tickets.view')
  @Get()
  list(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    return this.svc.listTickets(u, { limit, offset, page });
  }
  @RequirePermissions('tickets.manage')
  @Get('kpis')
  kpis() {
    return this.svc.ticketKpis();
  }
  @RequirePermissions('tickets.view')
  @Get(':id')
  get(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.getTicket(id, u);
  }
  @RequirePermissions('tickets.manage')
  @Get(':id/internal-notes')
  notes(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.listInternalNotes(id, u);
  }
  @RequirePermissions('tickets.manage')
  @Post(':id/internal-notes')
  addNote(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body('body') body: string,
  ) {
    return this.svc.addInternalNote(id, u, body);
  }
  @RequirePermissions('tickets.view')
  @Post(':id/replies')
  reply(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: TicketReplyDto,
  ) {
    return this.svc.addReply(id, u, dto);
  }
  @RequirePermissions('tickets.assign')
  @Post(':id/assign')
  assign(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body('assigneeId') assigneeId: string,
  ) {
    return this.svc.assignTicket(id, u, assigneeId);
  }
  @RequirePermissions('tickets.view')
  @Patch(':id/status')
  setStatus(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body('status') status: TicketStatus,
  ) {
    return this.svc.setTicketStatus(id, u, status);
  }
  @RequirePermissions('tickets.view')
  @Post(':id/reopen')
  reopen(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.reopenTicket(id, u);
  }
  /** G2 — owner-only hard delete of a support ticket (contract pin:
   *  DELETE /tickets/:id -> {deleted: true, ticketId, ticketNumber}).
   *  Same pattern as DELETE /orders/:id and DELETE /bookings/:id:
   *  permission guard + DB role check in the service, audit-logged,
   *  audit log never deleted. */
  @RequirePermissions('tickets.delete')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteTicket(id, u);
  }
}

@Controller('vendors/:vendorId/team')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('vendor_team.manage')
export class VendorTeamController {
  constructor(private svc: OpsService) {}
  // Authz decision 4: read needs vendor_team.view; manage implies
  // it (PERMISSION_IMPLIES in the guard + teamGrantsAll).
  @RequirePermissions('vendor_team.view')
  @Get() list(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.listTeam(id, u);
  }
  @Get('permission-options') permissionOptions(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.teamPermissionOptions(id, u);
  }
  @Post(':memberId/windows') createWindow(
    @Param('vendorId') id: string,
    @Param('memberId') mid: string,
    @CurrentUser() u: AuthedUser,
    @Body() _dto: TeamWindowDto,
    @Req() req: { body?: unknown },
  ) {
    // الجسم الخام: الـwhitelist العالمي كان هيسقط حقول الهوية بصمت،
    // والمطلوب رفضها صراحة في buildTeamPermissionWindow.
    return this.svc.createTeamWindow(id, mid, u, req?.body);
  }
  @Delete(':memberId/windows/:windowId') deleteWindow(
    @Param('vendorId') id: string,
    @Param('memberId') mid: string,
    @Param('windowId') wid: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.deleteTeamWindow(id, mid, wid, u);
  }
  @Get('permissions-import/template')
  async permissionsTemplate(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Res() res: Response,
  ) {
    const buf = await this.svc.permissionsImportTemplate(id, u);
    res.setHeader('Content-Type', XLSX_CONTENT_TYPE);
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="diarb-negm-team-permissions-template.xlsx"',
    );
    res.send(buf);
  }
  @UseGuards(PermissionsImportRateGuard)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: PRODUCT_IMPORT_MAX_FILE_BYTES,
        files: 1,
        fields: 3,
        parts: 4,
        fieldSize: 1024,
      },
    }),
  )
  @Post('permissions-import/preview')
  previewPermissionsImport(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @UploadedFile()
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
  ) {
    return this.svc.previewPermissionsImport(id, u, file);
  }
  @UseGuards(PermissionsImportRateGuard)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: PRODUCT_IMPORT_MAX_FILE_BYTES,
        files: 1,
        fields: 3,
        parts: 4,
        fieldSize: 1024,
      },
    }),
  )
  @Post('permissions-import')
  applyPermissionsImport(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @UploadedFile()
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
    @Body() body?: FingerprintBodyDto,
  ) {
    return this.svc.applyPermissionsImport(
      id,
      u,
      file,
      typeof body?.fingerprint === 'string' ? body.fingerprint : undefined,
    );
  }
  @Post() add(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: TeamMemberDto,
  ) {
    return this.svc.addTeamMember(id, u, dto);
  }
  @Patch(':memberId') update(
    @Param('vendorId') id: string,
    @Param('memberId') mid: string,
    @CurrentUser() u: AuthedUser,
    @Body() dto: UpdateTeamMemberDto,
  ) {
    return this.svc.updateTeamMember(id, mid, u, dto);
  }
  @Delete(':memberId') remove(
    @Param('vendorId') id: string,
    @Param('memberId') mid: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.removeTeamMember(id, mid, u);
  }
}

/** Vendor employee options (Ahmed 2026-12-15): the activity owner's
 *  timed/permanent switches over his own team/employees. Guard is
 *  the same vendor_team.manage as team management; the service
 *  additionally requires the activity owner himself. */
@Controller('vendors/:vendorId/employee-options')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('vendor_team.manage')
export class VendorEmployeeOptionsController {
  constructor(private svc: OpsService) {}
  @Get() list(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.listEmployeeOptions(id, u);
  }
  @Put() set(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: EmployeeOptionDto,
  ) {
    return this.svc.setEmployeeOption(id, u, dto);
  }
  @Delete() clear(
    @Param('vendorId') id: string,
    @CurrentUser() u: AuthedUser,
    @Query() q: { optionKey?: string; memberId?: string },
  ) {
    return this.svc.clearEmployeeOption(id, u, q ?? {});
  }
}

@Controller('tasks')
@UseGuards(JwtAuthGuard)
export class TasksController {
  constructor(private svc: OpsService) {}
  @UseGuards(PermissionsGuard)
  @RequirePermissions('tasks.manage')
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateTaskDto,
  ) {
    return this.svc.createTask(u, dto);
  }
  @Get() list(@CurrentUser() u: AuthedUser) {
    return this.svc.listTasks(u);
  }
  @Patch(':id') update(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() dto: UpdateTaskDto,
  ) {
    return this.svc.updateTask(id, u, dto);
  }
}

@Controller('ops')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OpsCenterController {
  constructor(private svc: OpsService) {}
  @RequirePermissions('ops.view')
  @Get('center')
  center() {
    return this.svc.opsCenter();
  }
  /** Gap ops G: manual trigger for the pending-escalation sweep
   *  (the 6h interval task in main.ts is the normal path; this is
   *  the owner/staff force-run, same pattern as
   *  POST /payments/admin/escalate-stale-receipts). Idempotent:
   *  already-escalated rows claim nothing. */
  @RequirePermissions('tasks.manage')
  @Post('escalate-pending')
  escalatePending() {
    return this.svc.escalatePendingOps();
  }
}

// ---------------- Public settings ----------------
// Fix round 11 — GET /public-settings: the ONE settings read the
// frontend needs on every boot, BEFORE any login. Deliberately NO
// guards and NO token: guests must be able to call it.
// R35 (S12-D-01/D-05/D-09): besides the news flag it now also exposes
// the owner-set city values (city.* keys) and the owner-set ad
// packages (ad_packages key) — both are public-facing by nature (the
// city name/slogan is rendered to every visitor; package prices are
// shown in the public ad form), so guests must receive them on boot.
// R35 (S7-D6): vendor tab visibility rides the same public boot read
// — the vendor panel needs it before any owner sync runs. A
// UI-visibility choice, not a secret.
// What is deliberately NOT exposed here: loyalty (owner-only control,
// hidden from users by design — read via /admin/config only) and the
// global commission % (owner-only — read via /admin/config only).// Writes stay owner-only: POST /admin/config (admin.config).
/** R35 (S12-D-05) — the spec default ad package (Ahmed 2026-12-09:
 *  ONE package: monthly 200 EGP / 30 days), used when the owner has
 *  not set a package yet.
 *  THE store F-Ads's D9 enforcement reads is the app_config key
 *  `ad_packages` ({packages: [{id, name, days, price}]}), written by
 *  the owner via POST /admin/config and read here + via /admin/config. */
export const DEFAULT_AD_PACKAGES = [
  { id: 'mo', name: 'شهري', days: 30, price: 200 },
];
@Controller('public-settings')
export class PublicSettingsController {
  constructor(
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
  ) {}

  @Get()
  async get() {
    // Coverage P2-12: fetch only the public keys, never the whole
    // config table (secrets-adjacent rows stay unread here).
    const PUBLIC_KEYS = [
      'news_visible',
      'city.nameAr',
      'city.nameEn',
      'city.slogan',
      'city.governorate',
      'city.coverage',
      'city.mapCenter',
      'city.zoneKeywords',
      'ad_packages',
      'policy_texts',
      'vendor_visibility',
      'default_delivery_fee',
    ];
    const rows = await this.config.find({
      where: PUBLIC_KEYS.map((key) => ({ key })),
    });
    const byKey = new Map<string, unknown>(rows.map((r) => [r.key, r.value]));
    const news = byKey.get('news_visible') as { visible?: unknown } | undefined;
    const cityStr = (key: string, field: string): string | null => {
      const v = byKey.get(key) as Record<string, unknown> | undefined;
      const s = v?.[field];
      return typeof s === 'string' && s.trim() ? s : null;
    };
    const pkgsRaw = byKey.get('ad_packages') as
      { packages?: unknown } | undefined;
    const pkgs = Array.isArray(pkgsRaw?.packages)
      ? (pkgsRaw.packages as Array<Record<string, unknown>>)
          .filter(
            (p) =>
              p &&
              typeof p.id === 'string' &&
              typeof p.name === 'string' &&
              Number.isInteger(p.days) &&
              (p.days as number) >= 1 &&
              typeof p.price === 'number' &&
              p.price >= 0,
          )
          .map((p) => ({
            id: p.id as string,
            name: p.name as string,
            days: p.days as number,
            price: p.price as number,
          }))
      : [];
    // R35 (S12/F-D8): the map centre + zone keywords the UI consumes
    // on boot (validated shapes only; invalid/missing => null, and
    // the frontend keeps its compiled defaults).
    const mapCenterRaw = byKey.get('city.mapCenter') as
      { lat?: unknown; lng?: unknown } | undefined;
    const mapCenter =
      typeof mapCenterRaw?.lat === 'number' &&
      Number.isFinite(mapCenterRaw.lat) &&
      Math.abs(mapCenterRaw.lat) <= 90 &&
      typeof mapCenterRaw?.lng === 'number' &&
      Number.isFinite(mapCenterRaw.lng) &&
      Math.abs(mapCenterRaw.lng) <= 180
        ? { lat: mapCenterRaw.lat, lng: mapCenterRaw.lng }
        : null;
    const kwRaw = byKey.get('city.zoneKeywords') as
      Record<string, unknown> | undefined;
    let zoneKeywords: Record<string, string[]> | null = null;
    if (kwRaw && typeof kwRaw === 'object') {
      const out: Record<string, string[]> = {};
      let ok = true;
      for (const z of ['z-city', 'z-near', 'z-far', 'z-hamlet']) {
        const list = kwRaw[z];
        if (
          !Array.isArray(list) ||
          (list as unknown[]).some((x) => typeof x !== 'string')
        ) {
          ok = false;
          break;
        }
        out[z] = (list as string[]).map((s) => s.trim()).filter(Boolean);
      }
      if (ok) zoneKeywords = out;
    }
    // R35 (S12/T-D3): the three booking-notice policy texts — public
    // (they are shown on booking screens), so guests get them on boot.
    const ptRaw = byKey.get('policy_texts') as
      Record<string, unknown> | undefined;
    const policyTexts =
      ptRaw && typeof ptRaw === 'object'
        ? {
            fieldCancel:
              typeof ptRaw.fieldCancel === 'string' ? ptRaw.fieldCancel : null,
            tableCancel:
              typeof ptRaw.tableCancel === 'string' ? ptRaw.tableCancel : null,
            orderRefund:
              typeof ptRaw.orderRefund === 'string' ? ptRaw.orderRefund : null,
          }
        : { fieldCancel: null, tableCancel: null, orderRefund: null };
    // R35 (S7-D6): vendor tab visibility rides the same public boot
    // read — the vendor panel needs it before any owner sync runs.
    const visRaw = byKey.get('vendor_visibility');
    const vis =
      visRaw && typeof visRaw === 'object' && !Array.isArray(visRaw)
        ? Object.fromEntries(
            Object.entries(visRaw as Record<string, unknown>).filter(
              ([, v]) => typeof v === 'boolean',
            ),
          )
        : null;
    // S3 (2026-12-07) — the owner-set default delivery fee: a public
    // price (every unmatched place quotes it), so guests get it on
    // boot and the UI never falls back to a hardcoded 15.
    const defaultDeliveryFee = defaultDeliveryFeeOf(
      byKey.get('default_delivery_fee'),
    );
    // Owner options: public effective states so the UI can hide/disable
    // paused features; enforcement is server-side regardless.
    const ooStore = await loadOwnerOptionsStore(this.config);
    const ownerOptions: Record<string, boolean> = {};
    for (const def of OWNER_OPTION_DEFS) {
      if (def.public)
        ownerOptions[def.key] = effectiveOption(def.key, ooStore).enabled;
    }
    const newsVisible = ooStore.news_section
      ? ownerOptions.news_section
      : news?.visible === true;
    const cardPaymentAvailable = await cardGatewayEffectivelyActive(
      this.config,
    );
    const expansionLinks = await expansionPublicLinks(this.config);
    return {
      ...(cardPaymentAvailable ? { cardPaymentAvailable: true } : {}),
      expansionLinks,
      newsVisible,
      ownerOptions,
      defaultDeliveryFee,
      vendorVisibility: vis,
      city: {
        nameAr: cityStr('city.nameAr', 'nameAr'),
        nameEn: cityStr('city.nameEn', 'nameEn'),
        slogan: cityStr('city.slogan', 'slogan'),
        governorate: cityStr('city.governorate', 'governorate'),
        coverage: cityStr('city.coverage', 'coverage'),
        mapCenter,
        zoneKeywords,
      },
      // Ahmed 2026-12-09: ONE ad package only — a stored row with
      // anything but exactly one valid package falls back to the
      // single default, same rule as OpsService.adPackages().
      adPackages: pkgs.length === 1 ? pkgs : DEFAULT_AD_PACKAGES,
      policyTexts,
    };
  }
}

@Controller('ads')
export class AdsController {
  constructor(private svc: OpsService) {}
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.create')
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateAdDto,
  ) {
    return this.svc.createAd(u, dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.view')
  @Get()
  list(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    return this.svc.listAds(u, { limit, offset, page });
  }
  /** Fix round 14 (B4 — note 36): the «النوع» list for the ONE merged
   *  ads section (~26 general types). Public: the ad form reads it. */
  @Get('types') types() {
    return this.svc.adTypes();
  }
  /** Fix round 14 (B4 — note 12): the target-area list — «الكل»
   *  first, then every village and city name. Public: the ad form
   *  reads it. */
  @Get('areas') areas() {
    return this.svc.adAreas();
  }
  /** Fix round 14 (B4 — note 36): THE single ads source — the two
   *  sections merged into one. Public: the frontend renders ONE
   *  section from here. أحمد 2026-12-09 (أرقام للمسجلين بس):
   *  OptionalJwtGuard يمرّر المسجَّل عشان رقم التواصل يظهر له،
   *  والضيف ياخد الإعلانات بلا رقم. */
  @UseGuards(OptionalJwtGuard)
  @Get('unified')
  unified(
    @CurrentUser() u: AuthedUser,
    @Query('type') type?: string,
    @Query('area') area?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    return this.svc.unifiedAds(type, area, u, { limit, offset, page });
  }
  @UseGuards(OptionalJwtGuard)
  @Get('active')
  async active(
    @CurrentUser() u: AuthedUser,
    @Query('sectionId') sectionId?: string,
    @Query('zone') zone?: string,
    @Query('type') type?: string,
    @Query('area') area?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const ads = await this.svc.activeAds(sectionId, zone, type, area, u, {
      limit,
      offset,
      page,
    });
    // adv8 P2-9: array body shape is the frontend contract, so the
    // truncation signal travels in a header (unified carries it in
    // the body too).
    res?.setHeader(
      'X-Ads-Scan-Truncated',
      String(
        (ads as { scanTruncated?: boolean }).scanTruncated ?? false,
      ),
    );
    return ads;
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.manage')
  @Get('report')
  report() {
    return this.svc.adReport();
  } /** R35 F-Ads (D9): the server package store — public read, owner
   *  write. The frontend syncs prices from here on every boot. */
  @Get('packages') packages() {
    return this.svc.adPackages();
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.manage')
  @Put('packages')
  savePackages(
    @Body(new ValidationPipe({ whitelist: true })) dto: AdPackagesDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.saveAdPackages(dto.packages, u);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.view')
  @Get(':id')
  get(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.getAd(id, u);
  }
  @UseGuards(JwtAuthGuard)
  @Post(':id/reply')
  reply(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() b: MessageBodyDto,
  ) {
    return this.svc.replyAd(id, u, b?.message);
  }
  @Post(':id/impression') impression(
    @Param('id') id: string,
    @Req() req: { ip?: string; headers?: Record<string, string | string[] | undefined> },
  ) {
    return this.svc.bumpAd(
      id,
      'impressions',
      req?.ip ?? 'unknown',
      [req?.headers?.['user-agent']].flat().filter(Boolean).join(' '),
    );
  }
  @Post(':id/click') click(
    @Param('id') id: string,
    @Req() req: { ip?: string; headers?: Record<string, string | string[] | undefined> },
  ) {
    return this.svc.bumpAd(
      id,
      'clicks',
      req?.ip ?? 'unknown',
      [req?.headers?.['user-agent']].flat().filter(Boolean).join(' '),
    );
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.manage')
  @Post(':id/review')
  review(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body()
    b: AdReviewBodyDto,
  ) {
    return this.svc.reviewAd(id, u, b.status, b.note, !!b.banOwner);
  }
  /** Hard delete: platform ads.manage, or the advertiser himself
   *  (service-enforced — adv5 P2-2). */
  @UseGuards(JwtAuthGuard)
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteAd(id, u);
  }
  /** R45 (owner-options C8) — edit of an ad / listing: platform
   *  ads.manage, or the advertiser himself (service-enforced). */
  @UseGuards(JwtAuthGuard)
  @Patch(':id')
  update(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body()
    dto: AdUpdateBodyDto,
  ) {
    return this.svc.updateAd(id, u, dto ?? {});
  }
}

@Controller('news')
export class NewsController {
  constructor(private svc: OpsService) {}
  @Get() list(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    return this.svc.listNews({ limit, offset, page });
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('categories.manage')
  @Get('admin')
  listAdmin(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    return this.svc.listNewsAdmin({ limit, offset, page });
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('categories.manage')
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: NewsDto,
  ) {
    return this.svc.createNews(u, dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('categories.manage')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateNewsDto,
  ) {
    return this.svc.updateNews(id, dto, u);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('categories.manage')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteNews(id, u);
  }
}

@Controller('gov-directory')
export class GovDirectoryController {
  constructor(private svc: OpsService) {}
  @Get() list() {
    return this.svc.getGovDirectory();
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('categories.manage')
  @Put()
  save(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: GovDirectoryDto,
  ) {
    return this.svc.saveGovDirectory(u, dto);
  }
}

@Controller('my-orders')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('myorders.view')
export class MyOrdersController {
  constructor(private svc: OpsService) {}
  @Get() list(@CurrentUser() u: AuthedUser) {
    return this.svc.myOrders(u);
  }
}

@Controller('admin')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OpsAdminController {
  constructor(private svc: OpsService) {}
  @RequirePermissions('departments.manage') @Get('departments') deps() {
    return this.svc.listDepartments();
  }
  @RequirePermissions('departments.manage')
  @Post('departments')
  createDep(
    @Body(new ValidationPipe({ whitelist: true })) dto: DepartmentDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.createDepartment(dto, u);
  }
  @RequirePermissions('departments.manage')
  @Patch('departments/:id')
  updateDep(
    @Param('id') id: string,
    @Body() dto: UpdateDepartmentDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.updateDepartment(id, dto, u);
  }
  @RequirePermissions('departments.manage')
  @Delete('departments/:id')
  deleteDep(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteDepartment(id, u);
  }

  @RequirePermissions('employees.manage')
  @Get('employees')
  emps(
    @Query('q') q?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listEmployees({ q, from, to, limit, offset });
  }
  @RequirePermissions('employees.manage')
  @Post('employees')
  createEmp(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: EmployeeDto,
  ) {
    return this.svc.createEmployee(u, dto);
  }
  @RequirePermissions('employees.manage')
  @Post('employees/with-user')
  createEmpWithUser(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: EmployeeWithUserDto,
  ) {
    return this.svc.createEmployeeWithUser(u, dto);
  }
  @RequirePermissions('employees.manage')
  @Get('employees/:id')
  getEmp(@Param('id') id: string) {
    return this.svc.getEmployee(id);
  }
  @RequirePermissions('employees.manage')
  @Patch('employees/:id')
  updateEmp(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() dto: UpdateEmployeeDto,
  ) {
    return this.svc.updateEmployee(id, u, dto);
  }
  /** Fix round 23 (X4) — owner-only delete of a terminated employee
   *  record. The service enforces the DB-role owner check plus the
   *  terminated-only 409; the permission gate keeps non-staff out. */
  @RequirePermissions('employees.manage')
  @Delete('employees/:id')
  deleteEmp(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteEmployee(id, u);
  }
  @RequirePermissions('employees.manage')
  @Post('employees/:id/reset-password')
  resetPw(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body('newPassword') pw: string,
  ) {
    return this.svc.resetEmployeePassword(id, u, pw);
  }
  @RequirePermissions('employees.manage')
  @Post('employees/:id/temp-password')
  tempPw(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.tempPasswordForEmployee(id, u);
  }
  @RequirePermissions('employees.manage')
  @Get('employees/:id/activity')
  activity(@Param('id') id: string) {
    return this.svc.employeeActivity(id);
  }

  // ---- عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01) ----
  /** المالك بس: تعيين/تغيير الموظف اللي جاب التاجر. */
  @RequirePermissions('employee_commissions.manage')
  @Patch('vendors/:id/recruiter')
  setRecruiter(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: SetRecruiterDto,
  ) {
    return this.svc.setVendorRecruiter(id, dto.employeeId ?? null, u);
  }
  /** نسبة عمولة موظف: قراءة (مالك أو الموظف نفسه) وضبط (مالك بس). */
  @RequirePermissions('employee_commissions.view')
  @Get('employees/:id/commission-rate')
  getCommRate(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.getEmployeeCommissionRate(id, u);
  }
  @RequirePermissions('employee_commissions.manage')
  @Patch('employees/:id/commission-rate')
  setCommRate(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: SetCommissionRateDto,
  ) {
    return this.svc.setEmployeeCommissionRate(id, dto.ratePercent, u);
  }
  /** تقرير «عمولات الموظفين»: المالك الكل، والموظف بتاعه بس (الخدمة
   *  تفرض النطاق). فلاتر: employeeId / vendorId / from / to. */
  @RequirePermissions('employee_commissions.view')
  @Get('employee-commissions')
  empCommissions(
    @CurrentUser() u: AuthedUser,
    @Query('employeeId') employeeId?: string,
    @Query('vendorId') vendorId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.svc.employeeCommissionsReport(u, {
      employeeId,
      vendorId,
      from,
      to,
    });
  }
  /** المالك بس: تعليم فترة موظف «اتدفعت». */
  @RequirePermissions('employee_commissions.manage')
  @Post('employee-commissions/:employeeId/mark-paid')
  markCommPaid(
    @Param('employeeId') employeeId: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: MarkCommissionPaidDto,
  ) {
    return this.svc.markEmployeeCommissionPaid(employeeId, dto.from, dto.to, u);
  }
}

@Module({
  imports: [
    PushModule,
    PeopleModule,
    TypeOrmModule.forFeature([
      Vendor,
      User,
      Order,
      OrderStatusHistory,
      Booking,
      BookableResource,
      Delivery,
      Courier,
      AuditLog,
      VendorVerification,
      VerificationDocument,
      VendorViolation,
      SupportTicket,
      TicketReply,
      TicketInternalNote,
      VendorTeamMember,
      CompanyTask,
      AdCampaign,
      Department,
      Employee,
      EmployeeActivity,
      Subscription,
      Notification,
      AdPayment,
      Address,
      Product,
      AppConfig,
      ViewingRequest,
      DeliveryFee,
      Category,
      PaymentReceipt,
      NewsItem,
      // عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01).
      RefundRequest,
      EmployeeCommissionRate,
      EmployeeCommissionPayment,
    ]),
  ],
  providers: [OpsService],
  controllers: [
    BadgesController,
    TicketsController,
    VendorTeamController,
    VendorEmployeeOptionsController,
    TasksController,
    OpsCenterController,
    AdsController,
    NewsController,
    GovDirectoryController,
    MyOrdersController,
    OpsAdminController,
    PublicSettingsController,
  ],
  exports: [OpsService],
})
export class OpsModule {}
