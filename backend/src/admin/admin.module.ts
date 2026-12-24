// Admin module: the owner's control panel API.
// Ahmed (super_admin) manages roles/permissions here — the `roles` table is
// the single source of truth the PermissionsGuard enforces (see rbac.ts).
// Also: users, delivery fees, app config, audit log, reports.
import { AdminUserProfileBodyDto, ConfirmTextBodyDto } from '../body-dtos';
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Put,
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
  ServiceUnavailableException,
  ValidationPipe,
  Header,
  StreamableFile,
  Optional,
} from '@nestjs/common';
import { prepareNotification } from '../notification-copy';
import { fillRowsWithStaleMask } from '../content-i18n';
import {
  redactLogString,
  redactAuditDetails,
  redactAuditText,
} from '../observability';
import { exportRowsToXlsx } from '../finance/budget-export';
import { XLSX_CONTENT_TYPE } from '../xlsx';
import { TypeOrmModule } from '@nestjs/typeorm';
import * as crypto from 'crypto';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import {
  Repository,
  DataSource,
  In,
  Not,
  QueryFailedError,
  Brackets,
} from 'typeorm';
import type { FindOptionsWhere } from 'typeorm';
import {
  IsString,
  IsOptional,
  IsNumber,
  IsArray,
  IsObject,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  Min,
  ArrayMaxSize,
  Max,
  MaxLength,
} from 'class-validator';
import {
  vendorTitleFor,
  normalizeGender,
  isValidGender,
} from '../vendor-titles';
import { suspensionNoticeFor } from '../account-suspension';
import { parseGrantExpiry, grantExpiryLabelAr } from '../grant-duration';
import { revokeAllUserSessions, assertStepUpFor } from '../auth/session-revoke';
import { returningRows } from '../returning-rows';
import {
  sessionPolicyExpired,
  refreshIdleMs,
  absoluteSessionCapMs,
  ACCESS_TOKEN_TTL_SECONDS,
  STEP_UP_FRESH_MS,
} from '../auth/session-policy';
import {
  assertMoneyCap,
  assertNumericCap,
  clampOffset,
  isRealDateStr,
} from '../input-limits';
import { parsePagination } from '../pagination';
import { pickFields } from '../presenter-allowlist';
import {
  RoleEntity,
  User,
  DeliveryFee,
  DeliveryFeeMatrix,
  AppConfig,
  AuditLog,
  Booking,
  BookableResource,
  Category,
  Order,
  Employee,
  Vendor,
  Subscription,
  SubscriptionPlan,
  SupportTicket,
  AdCampaign,
  Courier,
  Department,
  Address,
  OrderItem,
  OrderStatusHistory,
  Delivery,
  PaymentConfirmation,
  Product,
  EmployeeActivity,
  VendorTeamMember,
  TicketReply,
  TicketInternalNote,
  SubscriptionPayment,
  OtpCode,
  CompanyTask,
  VendorVerification,
  VerificationDocument,
  VendorViolation,
  Notification,
  JobApplication,
  SeekerProfile,
  Job,
  AdPayment,
  HallPricing,
  ViewingHours,
  ViewingRequest,
  ServiceRequest,
  PaymentReceipt,
  RefundRequest,
  WalletLedgerEntry,
  Review,
  Settlement,
  PushSubscription,
  SubscriptionPaymentReceipt,
  DeliveryCompany,
  DeliveryCompanyRateHistory,
  DeliveryCompanyPayment,
  Favorite,
  StockWatcher,
  VendorTeamInvitation,
  OrderMessage,
  RecurringOrder,
  RecurringOrderDraft,
  Coupon,
  PartialOffer,
  ServiceRequestQuote,
  CardGatewayCheckoutSession,
} from '../entities';
import { PushModule, PushService, RealtimeService } from '../push/push.module';
import { MailModule } from '../mail/mail.module';
import { MailerService } from '../mail/mailer.service';
import {
  JwtAuthGuard,
  CurrentUser,
  dayStr,
  addCalendarDays,
  cairoDayStartInstant,
  isProtectedUser,
  PROTECTED_ACCOUNT_MESSAGE,
  escapeLikePattern,
} from '../common';
import { zoneIdFromPlaceType, DELIVERY_ZONE_IDS } from '../delivery-math';
import { autoPlaceNameEn } from '../place-name-en';
import { OWNER_OPTIONS_KEY, syncNewsSectionBase } from '../owner-options';
import { effectiveCommissionPercentForModel } from '../commission';
import { round2, formatMoney } from '../money';
import {
  BOOKING_COMMISSION_SQL,
  ORDER_COMMISSION_SQL,
  refundJoinSql,
} from './report-money-sql';
import { pickAllowed, assertMoneyNotNegative } from '../update-whitelist';
import { freeTwoAuditRow, mayConsumeFreeTwo } from '../free-listings';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  effectivePermissions,
  assertOwnerOrGranted,
  assertPlatformOwnerOnly,
  assertDestructiveOwnerOnly,
  assertExplicitPrepare,
  isManagerOf,
  assertCanActOnUser,
  isAdminOnlyPermission,
  assertNotSelfDealing,
  KNOWN_OPTION_KEYS,
  TEAM_GRANTABLE_PERMISSIONS,
  platformOptionVeto,
  platformOwnerEmail,
  isPlatformOwnerRow,
  teamMembershipActive,
} from '../rbac';
import { canReadAuditTrail } from '../audit-sensitive';
import {
  LEGACY_DESTRUCTIVE_PHRASES,
  assertLegacyPreviewToken,
  assertLegacyTypedPhrase,
  issueLegacyPreviewToken,
} from '../legacy-destructive-confirm';
import { PeopleModule, PeopleService } from '../people/people.module';
import { CatalogModule, CatalogService } from '../catalog/catalog.module';
import {
  StockWatchModule,
  StockWatchService,
} from '../stock-watch/stock-watch.module';
import { ResetModule, ResetService } from '../reset/reset.module';
// Fix round 15 follow-up (B15-6) — the permission map/array
// conversion lives in a dependency-free module so the jest unit
// suite can cover it (see src/role-permissions.ts).
import {
  normalizeRolePermissions,
  rolePermissionsToMap,
  roleMatrixTickCount,
  isGrantablePermission,
  mergeRolePermissionsFromMap,
  dashboardCounterVisibility,
  STAFF_ROLE_DEFS,
  VENDOR_RECEPTIONIST_PERMISSIONS,
  PRINCIPAL_ROLES,
  EMPLOYEE_ROLE_TEMPLATES,
  employeeTemplatePermissions,
} from '../role-permissions';
// جولة إصلاح الأدوار (F12) — تنسيق وقت القاهرة وحلّ دور الفاعل.
import { formatCairoDateTime, actorRoleLabel } from '../audit-format';
import { userActivationStatus, ownerActivationFlags } from './activation';
// D-BK1: admin.backup لا تُكتب على دور أساسي أبدًا (إضافاته تصل
// كل حامل للقدرة) — دور مخصص غير مقيد بنطاق تاجر فقط.
import { BACKUP_PERMISSION, isBaseRoleName } from '../backup/backup-math';
// R64 Path A (D17) — سجل التشغيل الواحد المشترك مع ResetService.
import {
  inflightUserDeletes,
  resetFlight,
  tryPlatformDestructiveLock,
} from '../single-flight';
import { shouldSuppressFrozenNotification } from '../commission-freeze';
import {
  resolveReportFilters,
  reportFiltersEcho,
  resolveCategoryId,
  assertScalarReportFilters,
  normName,
  nameMatches,
} from '../report-filters';
import type {
  ReportFilterOpts,
  ResolvedReportFilters,
} from '../report-filters';
import {
  setOptionToggle,
  clearOptionToggle,
  listOptionToggles,
} from '../option-toggle-store';

// Quality batch 4: raw-query rows arrive as unknown; read the COUNT(*)
// cell through a guard instead of any-indexing (same Number(...)||0
// outcome for missing/malformed rows).
const firstCount = (rows: unknown): number => {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const row: unknown = rows[0];
  if (!row || typeof row !== 'object' || !('c' in row)) return 0;
  const c: unknown = row.c;
  return typeof c === 'number' || typeof c === 'string' ? Number(c) || 0 : 0;
};
// Audit details name fallback: first present name-ish field, unknown-safe.
const detailName = (details: unknown): unknown => {
  if (!details || typeof details !== 'object') return null;
  const d = details as Record<string, unknown>;
  return d.nameAr ?? d.titleAr ?? d.vendorName ?? d.userName ?? d.name ?? null;
};

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RoleDto {
  @IsString() @MaxLength(255) name!: string;
  /** Fix round 15 follow-up (B15-6) — the permission list, in EITHER
   *  shape: an array of codes (`['orders.view', ...]`, what the
   *  server stores) or the frontend editor's map
   *  (`{orders: {r: 1, w: 0, a: 0, d: 0, m: 0}}`, what the panel
   *  sends — see rolePermissionsFromMap). Validated + normalised in
   *  the service, never trusted raw. */
  @IsOptional() permissions?: unknown;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
}
export class GrantDto {
  /** 'sell' = sell on the platform (approved business in a publishing
   *  section); 'deliver' = deliver orders (approved courier). */
  @IsString() @IsIn(['sell', 'deliver']) kind!: 'sell' | 'deliver';
  /** Publishing sections for a 'sell' grant (category UUIDs). Required
   *  for 'sell'; ignored for 'deliver'. `categoryId` (singular) is
   *  accepted as a one-element alias. أحمد 2026-12-09 (قسم واحد لكل
   *  تاجر): المنح قسم واحد بس — أكتر من قسم يترفض 400. */
  @IsOptional() @IsArray() @ArrayMaxSize(100) categoryIds?: string[];
  @IsOptional() @IsString() @MaxLength(128) categoryId?: string;
}
export class AssignRoleDto {
  @IsOptional() @IsString() @MaxLength(128) customRoleId?: string | null;
  /** P2 mutations run2: wrong-field trap — `roleId` used to be
   *  silently whitelisted away and the call "succeeded" assigning
   *  nothing. Declared only so the service can reject it loudly. */
  @IsOptional() roleId?: unknown;
  @IsOptional() @IsString() @MaxLength(128) scopeVendorId?: string | null;
  /** مدة المنح (أحمد 2026-12-15): تاريخ انتهاء إسناد الدور
   *  (ISO) — بعده الدور يقف لوحده. فاضي/غائب = دائم. مع سحب
   *  الدور (customRoleId فاضي) أي تاريخ مرفوض. */
  @IsOptional() @IsString() @MaxLength(64) expiresAt?: string | null;
}
export class DeliveryFeeDto {
  @IsString() @IsNotEmpty() @MaxLength(255) placeName!: string;
  /** اختياري: فاضي = يتولّد تلقائيًا من العربي عند الحفظ. */
  @IsOptional() @IsString() @MaxLength(255) placeNameEn?: string | null;
  @IsString()
  @IsIn(['center', 'near', 'far', 'hamlet', 'village'])
  placeType!: string;
  // R4-D461+D462: a delivery fee is money — never negative (0 = free),
  // never above the decimal(10,2) ceiling.
  @IsNumber(
    {},
    {
      message:
        'رسم التوصيل لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر',
    },
  )
  @Min(0, {
    message:
      'رسم التوصيل لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر',
  })
  @Max(99999999.99)
  fee!: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
  /** R35 (F-D6): explicit zone link for tier rows (e.g. 'z-far'). */
  @IsOptional() @IsString() @MaxLength(128) zoneId?: string | null;
  /** R35 (F-D7): expected delivery time in minutes for this place. */
  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'وقت التوصيل المتوقع لا يمكن أن يكون سالبًا' })
  @Max(10080)
  etaMin?: number | null;
}
/** R4-D460: PATCH bodies get REAL DTOs (all-optional) so the global
 *  ValidationPipe whitelists + type-checks them — `Partial<Dto>`
 *  reflected as Object and bypassed the pipe into Object.assign.
 *  R4-D462 (train 19): update DTOs carry the SAME caps as create —
 *  they were written from pre-cap create DTOs, so a clean merge would
 *  silently leave PATCH uncapped (the silent-clean-merge trap). */
export class UpdateRoleDto {
  @IsOptional() @IsString() @MaxLength(255) name?: string;
  @IsOptional() permissions?: unknown;
  @IsOptional() @IsString() @MaxLength(5000) description?: string | null;
}
export class UpdateDeliveryFeeDto {
  @IsOptional() @IsString() @MaxLength(255) placeName?: string;
  /** المالك يعدّل الإنجليزي بنفسه؛ مسحه (فاضي) يعيد توليده. */
  @IsOptional() @IsString() @MaxLength(255) placeNameEn?: string | null;
  @IsOptional() @IsString() @MaxLength(255) placeType?: string;
  @IsOptional()
  @IsNumber(
    {},
    {
      message:
        'رسم التوصيل لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر',
    },
  )
  @Min(0, {
    message:
      'رسم التوصيل لا يمكن أن يكون سالبًا — اكتب مبلغًا صحيحًا صفرًا أو أكثر',
  })
  @Max(99999999.99)
  fee?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
  @IsOptional() @IsString() @MaxLength(128) zoneId?: string | null;
  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'وقت التوصيل المتوقع لا يمكن أن يكون سالبًا' })
  @Max(10080)
  etaMin?: number | null;
}
/** Zone-to-zone delivery fee matrix (2026-12-08 — Ahmed: «مفيش من
 *  منطقة لمنطقة»): one cell = the price of one trip from an origin
 *  zone to a destination zone. Both ids must be one of the four known
 *  tiers; fee 0 is a real price (free delivery for that pair). */
// خلية مصفوفة رسوم التوصيل (من منطقة لمنطقة).
export class DeliveryFeeMatrixDto {
  @IsIn(DELIVERY_ZONE_IDS) originZoneId!: string;
  @IsIn(DELIVERY_ZONE_IDS) destinationZoneId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(99999999.99) fee!: number;
}
export const CONFIG_SECRET_MASK = '••••••••';
export function maskConfigSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskConfigSecrets);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] =
      /token|secret|password|api[_-]?key|private|credential|auth|bearer|iban/i.test(
        k,
      ) &&
      v !== null &&
      v !== undefined &&
      v !== '' &&
      typeof v !== 'boolean'
        ? CONFIG_SECRET_MASK
        : maskConfigSecrets(v);
  }
  return out;
}
/** adv-extra-admin P2-1 (2026-12-21): مفاتيح app_config اللي
 *  قراءتها/كتابتها لمالك المنصة بهويته وحده — مركز التوسع محصور
 *  بالمالك أصلًا لكن GET /admin/config كان يسرّب صفه كاملًا
 *  (حسابات الخدمات الـ22 وروابط المزودين) لمفوَّض admin.config،
 *  وكذلك بوابة البطاقة وطلبات الاستضافة ومفوَّض تصعيد العمولة.
 *  الكتابة العامة عليها ممنوعة على غير المالك أيضًا (المالك نفسه
 *  يكتبها من أسطحها المدققة؛ expansion/card محظورتان على الكل في
 *  validateConfigValue). */
export function isOwnerOnlyConfigKey(key: string): boolean {
  return (
    key === 'expansion_center_v1' ||
    key === 'card_gateway' ||
    key === 'commission_escalation_delegate' ||
    // Coverage-mail P1-3 + Dynamic-API P1-2/P1-3: WhatsApp settings
    // (verify token inside), per-user mute preferences, WhatsApp
    // rate/dedupe internals and the owner-hidden news visibility
    // are never readable/writable by a delegated admin.config.
    key === 'news_visible' ||
    key === 'whatsapp' ||
    key.startsWith('notif-pref:') ||
    key.startsWith('wa-rate:') ||
    key.startsWith('wa-claim:') ||
    // Notify7 P2-4/P2-10/P2-3: Excel import batch/idempotency/
    // preview records, WhatsApp durable metrics and mail rate
    // counters are server internals — a delegated admin.config
    // must not read product names/ids from them nor poison an
    // idempotency record to block a vendor's import.
    key.startsWith('product-import-') ||
    key.startsWith('wa-metrics:') ||
    key.startsWith('mail-rate:') ||
    key.startsWith('hosting.')
  );
}
export class ConfigDto {
  @IsString() @MaxLength(128) key!: string;
  @IsObject() value!: unknown;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  // B04 ADM-026 concurrent-edit guard: ISO updatedAt the editor saw.
  @IsOptional() @IsString() @MaxLength(64) expectedUpdatedAt?: string;
}
/** ADM-040 broadcast (2026-12-16): owner announcement to an audience.
 *  In-app bell notification for every active account in the audience
 *  (+ best-effort web push). Audience is by primary role. */
export class BroadcastDto {
  @IsString() @MaxLength(200) titleAr!: string;
  @IsString() @MaxLength(2000) bodyAr!: string;
  @IsIn(['all', 'customers', 'vendors', 'couriers']) audience!:
    'all' | 'customers' | 'vendors' | 'couriers';
  /** Notify-extra P2-1: client-generated key for THIS compose/
   *  confirm — a double-click or a retry after a partial failure
   *  resumes the same broadcast instead of duplicating it. */
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
/** Timed option toggle (Ahmed 2026-12-15): enable/disable an
 *  option (permission code), permanently or for a duration
 *  (durationMinutes XOR expiresAt), at global/vendor/user/
 *  employee scope. Semantics in option-toggles.ts. */
export class OptionToggleDto {
  @IsString() @MaxLength(128) optionKey!: string;
  @IsIn(['global', 'vendor', 'user', 'employee']) scope!: string;
  @IsOptional() @IsString() @MaxLength(128) vendorId?: string | null;
  @IsOptional() @IsString() @MaxLength(128) userId?: string | null;
  @IsBoolean() enabled!: boolean;
  @IsOptional() @IsNumber() durationMinutes?: number | null;
  @IsOptional() @IsString() @MaxLength(64) expiresAt?: string | null;
}
/** R64 (D25–D27) — جسم POST /admin/reset: الوضع إجباري بلا
 *  افتراضي (demo يمسح حسب D16 ثم يبذر؛ factory يمسح كل شيء إلا
 *  المالك والبنية بلا بذرة)، كلمة مرور المالك إجبارية (تُتحقق
 *  server-side بمسار الدخول نفسه)، keepIds قائمة الاستثناء
 *  الصريحة من شاشة التأكيد، requestId مفتاح عدم التكرار. */
export class ResetDto {
  @IsIn(['demo', 'factory']) mode!: 'demo' | 'factory';
  @IsString() @IsNotEmpty() @MaxLength(256) password!: string;
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  @ArrayMaxSize(50000)
  keepIds?: string[];
  @IsString() @IsNotEmpty() @MaxLength(128) requestId!: string;
  // Bound preview: typed phrase + fingerprint from reset-preview.
  @IsString() @IsNotEmpty() @MaxLength(32) confirmText!: string;
  @IsString() @IsNotEmpty() @MaxLength(128) previewHash!: string;
}

// Fix round 22 (W2) — server-side in-flight delete registry. The
// frontend delete queue is gated on one in-memory flag whose lifetime
// is exactly one DELETE HTTP request as the browser sees it (set on
// confirm, cleared when apiDelete settles), capped by a 15 s
// AbortController timeout with 2 retries. A slow delete therefore
// fired a DUPLICATE concurrent cascade — the 15 s abort cancels only
// the client; the retry starts a second full deleteUser transaction
// for the same user — and a delete started in a second tab never saw
// the flag at all. This registry is the server-side backstop: at most
// one user delete runs at a time. The endpoint is owner-only, so a
// single process-global entry is enough (one Railway instance);
// the Map shape keeps the in-flight user's id + full name so the 409
// body can carry them for the frontend's named queue toast.
// R64 Path A (D17) — الخريطة + علم إعادة التعيين يعيشان في
// single-flight.ts لأن ResetService يشاركهما (إعادة تعيين جارية
// تمنع حذف مستخدم، وحذف مستخدم جارٍ يمنع إعادة التعيين).

@Injectable()
export class AdminService {
  constructor(
    private push: PushService,
    @InjectRepository(RoleEntity) private roles: Repository<RoleEntity>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(DeliveryFee) private fees: Repository<DeliveryFee>,
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(Booking) private bookings: Repository<Booking>,
    @InjectRepository(BookableResource)
    private resources: Repository<BookableResource>,
    @InjectRepository(Category) private categories: Repository<Category>,
    @InjectRepository(Order) private orders: Repository<Order>,
    // Directory/search reads entities owned by other modules (Employee,
    // Vendor, Subscription, tickets, ads, courier) via the shared DataSource
    // so this module needs no new forFeature registrations.
    @InjectDataSource() private ds: DataSource,
    // Fix round 7, N2 — the ledger-derived subscription standing for the
    // directory detail (PeopleService owns the ONE subscription truth).
    private people: PeopleService,
    // Fix round 15 follow-up (B15-2) — grant/revoke reuses the catalog's
    // approve/suspend paths (setVendorStatus / createVendorByOwner) so a
    // grant is exactly an approval, never a parallel re-implementation.
    private catalog: CatalogService,
    private realtime?: RealtimeService,
    // adv-extra-admin P1-1: contact-change notice to old/new email.
    // Optional so manual spec constructions keep working; Nest
    // injects it via MailModule in AdminModule imports.
    @Optional() private mailer?: MailerService,
    // W2 (stock verify2): deleteUser returns the deleted user's
    // reserved stock — that restock must notify other watchers via
    // the same noteStockChange path as cancel/delete-order. Optional
    // so manual spec constructions keep working; Nest injects it via
    // StockWatchModule in AdminModule imports.
    @Optional() private stockWatch?: StockWatchService,
  ) {}

  /** Fix round 15 follow-up (B15-2/B15-6) — these powers are the
   *  OWNER's alone: the DB role must be admin, not merely a JWT claim
   *  or a custom role holding an admin.* permission. (The same
   *  DB-role check createVendorByOwner already uses.) */
  private async assertOwner(admin: AuthedUser, ...granted: string[]) {
    await assertOwnerOrGranted(this.ds, admin, granted);
  }
  /** قاعدة أحمد (2026-12-11 19:37): منح/تعديل/سحب صلاحيات موظفي
   *  المنصة لمالك المنصة بس — موظف المنصة ما يمنحش ولا يعدّل
   *  صلاحيات حد خالص مهما كانت صلاحياته (حتى admin.roles). ده
   *  بيلغي عمليًا «سقف منح = صلاحيات المانح» القديم: الموظف لا
   *  يمنح أصلًا، فمفيش سقف يتحسب. */
  private async assertGrantOwnerOnly(admin: AuthedUser) {
    await assertPlatformOwnerOnly(this.ds, admin);
  }
  /** F32 (notifs-matrix): AdminService has no notify() helper (house
   *  pattern here: directory reads go through the shared DataSource).
   *  One place that writes the bell row AND best-efforts a web push,
   *  so owner-driven account events also wake the user's device.
   *  A push failure must never fail the admin action. */
  private async notifyUser(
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
    const d: Record<string, unknown> = { ...data };
    if (d.senderName == null) {
      if (
        typeof d.customerId === 'string' &&
        d.customerId === userId &&
        d.merchantName
      )
        d.senderName = d.merchantName;
      else if (d.customerName) d.senderName = d.customerName;
    }
    const _prep = prepareNotification(userId, type, titleAr, bodyAr, d);
    titleAr = _prep.titleAr;
    bodyAr = _prep.bodyAr;
    await this.ds
      .getRepository(Notification)
      .save(
        this.ds
          .getRepository(Notification)
          .create({ userId, type, titleAr, bodyAr, data: _prep.data }),
      );
    const oid = typeof data.orderId === 'string' ? data.orderId : '';
    const bid = typeof data.bookingId === 'string' ? data.bookingId : '';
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
  }
  /** One role shape for every role read: the stored code array plus
   *  the editor's map view of it (additive — the array stays the
   *  truth the guard enforces). matrixTickCount is the number of
   *  ticked cells the roles screen shows for this role (F13a) —
   *  the dropdown must display THIS, not permissions.length: the
   *  stored array also holds codes the eight-domain matrix cannot
   *  show (admin.reports, tickets.*, …), so the raw length (7/15/
   *  14/14) never equals the tick count (4/8/4/3). */
  private presentRole(r: RoleEntity) {
    return {
      // Depths P2-3: explicit allowlist, no entity spread.
      ...pickFields(r, [
        'id',
        'name',
        'nameEn',
        'nameAr',
        'permissions',
        'description',
        'descriptionEn',
        'descriptionAr',
        'createdAt',
        'updatedAt',
      ]),
      ...((r as unknown as Record<string, unknown>).translationStaleFields
        ? {
            translationStaleFields: (r as unknown as Record<string, unknown>)
              .translationStaleFields,
          }
        : {}),
      permissionsMap: rolePermissionsToMap(r.permissions ?? []),
      matrixTickCount: roleMatrixTickCount(r.permissions ?? []),
    };
  }
  /** Normalise a role's permissions (array or editor map) — a bad
   *  shape is a 400, never a silent drop. */
  private permsOf(input: unknown): string[] {
    // R4-D462 (train 19): cap the permissions payload size in BOTH
    // shapes (array of codes / editor map) without breaking either —
    // normalizeRolePermissions then bounds codes to the grantable set.
    const n = Array.isArray(input)
      ? input.length
      : input && typeof input === 'object'
        ? Object.keys(input).length
        : 0;
    if (n > 200)
      throw new BadRequestException(
        'الصلاحيات كتيرة أوي — الحد الأقصى 200، راجع القائمة',
      );
    try {
      return normalizeRolePermissions(input);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
  /** ادمج خريطة محرر مع أكواد الدور الحالية (انظر
   *  mergeRolePermissionsFromMap) — خطأ في الشكل 400، لا حذف صامت. */
  private permsMergeOf(existing: string[], input: unknown): string[] {
    const n = Array.isArray(input)
      ? input.length
      : input && typeof input === 'object'
        ? Object.keys(input).length
        : 0;
    if (n > 200)
      throw new BadRequestException(
        'الصلاحيات كتيرة أوي — الحد الأقصى 200، راجع القائمة',
      );
    try {
      return mergeRolePermissionsFromMap(existing, input);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  // ---- roles (single source of truth for permissions) ----
  /** The canonical «موظف استقبال» (vendor receptionist) permission
   *  set — 7 read-only permissions, no payment confirmation, no
   *  revenue. Lives in role-permissions.ts (single source of truth
   *  shared with the seed and the unit tests); this static is only
   *  the historic access path. */
  static readonly VENDOR_RECEPTIONIST_PERMISSIONS =
    VENDOR_RECEPTIONIST_PERMISSIONS;
  /** Fix round 5 — the `vendor_receptionist` role was added to the
   *  seed AFTER the live DB was first seeded, and the seed never
   *  re-runs on a non-empty DB, so the live roles table has no such
   *  row: the roles table cannot render its card from server data
   *  and the employee-assign combobox falls back to a fabricated
   *  0-permission entry. This heal creates the row — ONLY when no
   *  row with that name exists. An existing row (possibly edited by
   *  the owner) is never touched. Runs at boot and lazily on every
   *  roles read, like the subscriptions heal. */
  async ensureVendorReceptionistRole() {
    const existing = await this.roles.findOne({
      where: { name: 'vendor_receptionist' },
    });
    if (existing) return { ensured: false, roleId: existing.id };
    try {
      const created = await this.roles.save(
        this.roles.create({
          name: 'vendor_receptionist',
          permissions: [...AdminService.VENDOR_RECEPTIONIST_PERMISSIONS],
          description:
            'موظف استقبال: رؤية الطلبات والحجوزات فقط — بلا تأكيد دفع وبلا إيرادات',
        }),
      );
      return { ensured: true, roleId: created.id };
    } catch (e) {
      // Race: two concurrent heals both passed the findOne — the
      // unique index on roles.name rejects the second insert. The
      // row exists now either way; return it instead of failing.
      if (
        e instanceof QueryFailedError &&
        (e as QueryFailedError & { code?: string }).code === '23505'
      ) {
        const raced = await this.roles.findOne({
          where: { name: 'vendor_receptionist' },
        });
        return { ensured: false, roleId: raced?.id ?? null };
      }
      throw e;
    }
  }
  /** Fix round 15 (R-10 / D-ROL-3) — the canonical staff roles the
   *  owner's employee form sends by NAME (`role-content`,
   *  `role-accountant`, `role-support` — the values of the `emp-f-role`
   *  select). Those names never existed in the `roles` table, and
   *  `assignRole` looked the value up as a UUID primary key, so
   *  Postgres threw `invalid input syntax for type uuid` → 500, the
   *  role stayed `null`, and every employee logged in with the identical
   *  default customer permission set while the UI showed success.
   *  These three rows are now seeded AND healed on read (same pattern
   *  as `vendor_receptionist`), so the frontend's identifiers resolve.
   *  The sets are deliberately DISTINCT and owner-only powers are in
   *  none of them: no `admin.*`, no `subscriptions.manage`, no
   *  `refunds.execute`, no `vendors.approve` / `couriers.approve`, no
   *  `employees.manage`, no `categories.manage`, no payment
   *  confirmation (`orders.confirm_payment` /
   *  `bookings.confirm_payment`), no product writes. The sets live
   *  in role-permissions.ts (single source of truth shared with the
   *  seed and the unit tests); this static is only the historic
   *  access path. */
  static readonly STAFF_ROLE_DEFS: {
    name: string;
    description: string;
    permissions: string[];
  }[] = STAFF_ROLE_DEFS;
  /** Fix round 15 (R-10) — ensure the three staff roles exist (see
   *  STAFF_ROLE_DEFS). Idempotent: an existing row — possibly edited
   *  by the owner — is never touched. Same race-safe pattern as
   *  `ensureVendorReceptionistRole` (unique index on `roles.name`). */
  async ensureStaffRoles() {
    const out: { name: string; ensured: boolean; roleId: string | null }[] = [];
    for (const def of AdminService.STAFF_ROLE_DEFS) {
      const existing = await this.roles.findOne({ where: { name: def.name } });
      if (existing) {
        out.push({ name: def.name, ensured: false, roleId: existing.id });
        continue;
      }
      try {
        const created = await this.roles.save(
          this.roles.create({
            name: def.name,
            permissions: [...def.permissions],
            description: def.description,
          }),
        );
        out.push({ name: def.name, ensured: true, roleId: created.id });
      } catch (e) {
        if (
          e instanceof QueryFailedError &&
          (e as QueryFailedError & { code?: string }).code === '23505'
        ) {
          const raced = await this.roles.findOne({ where: { name: def.name } });
          out.push({
            name: def.name,
            ensured: false,
            roleId: raced?.id ?? null,
          });
        } else {
          throw e;
        }
      }
    }
    return out;
  }
  async listRoles() {
    await this.ensureVendorReceptionistRole();
    await this.ensureStaffRoles();
    const rows = await this.roles.find({ order: { createdAt: 'ASC' } });
    // i18n8 stale-rest: roles are read only by admin.roles full
    // readers — manual text kept + stale marker, never masked
    // away from the manager who must fix it.
    const filled = await fillRowsWithStaleMask(this.ds, 'roles', rows, true);
    return filled.map((r) => this.presentRole(r));
  }
  /** ChatGPT roles plan (2026-12-15): the 8 principal roles + every
   *  template (platform presets and vendor-team employee templates)
   *  in one read, so the panel renders the matrix from server truth. */
  roleTemplates() {
    return {
      principalRoles: PRINCIPAL_ROLES,
      platformTemplates: STAFF_ROLE_DEFS,
      // Default grant shape: sensitive codes stripped (explicit-only,
      // OPEN POLICY) — a consumer applying a template as-is can never
      // default an employee into money/destructive permissions.
      employeeTemplates: Object.fromEntries(
        Object.entries(EMPLOYEE_ROLE_TEMPLATES).map(([role, t]) => [
          role,
          { ...t, permissions: employeeTemplatePermissions(role) ?? [] },
        ]),
      ),
    };
  }
  /** منح/سحب صلاحية النسخ الاحتياطي (admin.backup) عبر دور — حدث
   *  تدقيق باسمه فوق حدث الدور العام، بلا أي بيانات مستخدمين. */
  private async auditBackupPermissionChange(
    admin: AuthedUser,
    before: string[],
    after: string[],
    roleId: string,
    userId: string | null,
  ): Promise<void> {
    const had = before.includes('admin.backup');
    const has = after.includes('admin.backup');
    if (had === has) return;
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: has ? 'backup.permission_granted' : 'backup.permission_revoked',
        resourceType: 'platform_backup',
        resourceId: undefined,
        details: { roleId, userId },
      }),
    );
  }
  /** D-BK1 + Team L (base-role least privilege): NO admin-only code
   *  (wildcard, admin.*, refunds.execute, vendors.approve, …) may be
   *  written on a base role row — base-row extras union into every
   *  holder of the capacity, so one such code would reach every
   *  customer/vendor/courier. Explicit custom roles only. The seeded
   *  admin base row keeps its '*' (owner identity, never assigned as
   *  a custom role — assignRole refuses base roles). */
  private assertBackupNotOnBaseRole(name: string, permissions: string[]): void {
    if (!isBaseRoleName(name) || name.trim().toLowerCase() === 'admin') return;
    const bad = permissions.filter((c) => isAdminOnlyPermission(c));
    if (bad.length) {
      throw new BadRequestException(
        `الصلاحيات دي ما تتكتبش على دور أساسي (عميل/تاجر/مندوب): ${bad.join(', ')} — اعمل دورًا مخصصًا وامنحها له صراحةً`,
      );
    }
  }
  async createRole(dto: RoleDto, admin: AuthedUser) {
    await this.assertGrantOwnerOnly(admin);
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    const name = (dto.name ?? '').trim();
    if (!name) throw new BadRequestException('اسم الدور إجباري');
    // Adv5 P2-10c: base rows are seeded and edited, never created —
    // a second 'customer'/'admin' row would shadow the real one.
    if (isBaseRoleName(name))
      throw new BadRequestException(
        'الدور الأساسي موجود أصلًا ويتعدّل ولا يُنشأ من جديد — اختر اسمًا مخصصًا',
      );
    const permissions = this.permsOf(dto.permissions);
    this.assertBackupNotOnBaseRole(name, permissions);
    const existing = await this.roles.findOne({ where: { name } });
    if (existing)
      throw new ConflictException(`في دور اسمه «${name}» أصلًا — اختر اسم تاني`);
    const saved = await this.roles.save(
      this.roles.create({
        name,
        permissions,
        description: dto.description ?? undefined,
      }),
    );
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'role.created',
        resourceType: 'role',
        resourceId: saved.id,
        resourceName: name,
        details: { permissions },
      }),
    );
    await this.auditBackupPermissionChange(
      admin,
      [],
      permissions,
      saved.id,
      null,
    );
    return this.presentRole(saved);
  }
  async updateRole(id: string, rawDto: UpdateRoleDto, admin: AuthedUser) {
    await this.assertGrantOwnerOnly(admin);
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R4-D460: only these fields are writable — id/createdAt/etc. never.
    const dto = pickAllowed(rawDto, ['name', 'permissions', 'description']);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الدور غير موجود');
    const r = await this.roles.findOne({ where: { id } });
    if (!r) throw new NotFoundException('الدور غير موجود');
    // adv5 P2-4: a base role row is never renamed (renaming it
    // detaches the capacity's seeded extras and let admin codes
    // ride a renamed row); its non-admin permissions stay editable.
    if (
      isBaseRoleName(r.name) &&
      dto.name !== undefined &&
      (dto.name ?? '').trim() !== r.name
    ) {
      throw new BadRequestException(
        'الدور الأساسي ما يتسماش اسم تاني — عدّل صلاحياته أو اعمل دورًا مخصصًا',
      );
    }
    const nameBefore = r.name;
    const permsBefore = [...(r.permissions ?? [])];
    if (dto.name !== undefined) {
      const name = (dto.name ?? '').trim();
      if (!name) throw new BadRequestException('اسم الدور إجباري');
      if (name !== r.name) {
        // Adv5 P2-10c: no renaming a custom role INTO a base name,
        // and no renaming a base row AWAY (holders would silently
        // lose the capacity union and the row becomes ambiguous).
        if (isBaseRoleName(name) || isBaseRoleName(r.name))
          throw new BadRequestException(
            'اسم الدور الأساسي ثابت — الأدوار الأساسية تتعدّل صلاحياتها ولا تُعاد تسميتها، والدور المخصص ما يبقاش باسم أساسي',
          );
        const clash = await this.roles.findOne({ where: { name } });
        if (clash)
          throw new ConflictException(
            `في دور اسمه «${name}» أصلًا — اختر اسم تاني`,
          );
        r.name = name;
      }
    }
    // The permissions map form is normalised here (see createRole).
    // An ARRAY replaces the role wholesale (explicit full truth).
    // A MAP only expresses the eight matrix domains — merging it
    // preserves the codes the matrix cannot show (F13: a matrix
    // save used to silently strip admin.reports / tickets.* / …).
    // An explicit empty array/map clears the role's permissions.
    if (dto.permissions !== undefined) {
      const next = Array.isArray(dto.permissions)
        ? this.permsOf(dto.permissions)
        : this.permsMergeOf(r.permissions ?? [], dto.permissions);
      r.permissions = next;
    }
    if (dto.description !== undefined)
      r.description = dto.description ?? undefined;
    // D-BK1: الحكم على الاسم والصلاحيات النهائيين معًا (خريطة
    // المحرر قد تُبقي admin.backup مزروعة سابقًا على دور أساسي).
    this.assertBackupNotOnBaseRole(r.name, r.permissions ?? []);
    const saved = await this.roles.save(r);
    // Fix D (session-revocation FAIL §7): rewriting a role's
    // permission set must force every holder's open SSE stream to
    // reconnect+resync under the new set, exactly as assignRole
    // does for one user. Holders are customRoleId = id (current
    // storage) or the role NAME (legacy rows), plus — for a base
    // role row, whose extras union into every holder of the
    // capacity — everyone whose DB role is that name. Best-effort
    // like assignRole's close: API authorization already re-reads
    // the DB per request, so a close failure never fails the save.
    try {
      const where: Array<Record<string, unknown>> = [
        { customRoleId: id },
        { customRoleId: nameBefore },
        { customRoleId: saved.name },
      ];
      if (isBaseRoleName(nameBefore) || isBaseRoleName(saved.name)) {
        where.push({ role: nameBefore }, { role: saved.name });
      }
      const holders = await this.users.find({
        where: where as never,
        select: { id: true },
      });
      for (const holderId of new Set(holders.map((h) => h.id))) {
        try {
          this.realtime?.closeUser(holderId, 'permissions-changed');
        } catch {
          /* */
        }
      }
    } catch (e) {
      console.error(
        '[admin] updateRole stream resync failed:',
        redactLogString((e as Error).message),
      );
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'role.updated',
        resourceType: 'role',
        resourceId: id,
        resourceName: saved.name,
        details: { permissions: saved.permissions },
      }),
    );
    await this.auditBackupPermissionChange(
      admin,
      permsBefore,
      saved.permissions ?? [],
      id,
      null,
    );
    return this.presentRole(saved);
  }
  /** Fix round 15 follow-up (B15-6) — delete was owner-only in the
   *  guard but had no audit row and deleted a role still assigned to
   *  users, leaving their customRoleId dangling (they would then get
   *  an empty permission set on next login). Now: owner-only (DB
   *  role), a role assigned to ANY user is refused with 409 (unassign
   *  first — POST /admin/users/:id/assign-role {customRoleId: null}),
   *  and the deletion is audit-logged. */
  async deleteRole(id: string, admin: AuthedUser) {
    await this.assertGrantOwnerOnly(admin);
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الدور غير موجود');
    const r = await this.roles.findOne({ where: { id } });
    if (!r) throw new NotFoundException('الدور غير موجود');
    // adv5 P2-4: base roles are undeletable — deleting one silently
    // strips every holder of the capacity's seeded permissions.
    if (isBaseRoleName(r.name)) {
      throw new BadRequestException(
        'الدور الأساسي ما يتحذفش — عدّل صلاحياته بدل الحذف',
      );
    }
    const holders = await this.users.count({
      where: [{ customRoleId: id }, { customRoleId: r.name }],
    });
    if (holders > 0) {
      throw new ConflictException(
        `الدور «${r.name}» مُسند لـ${holders} مستخدم — اسحبه منهم الأول`,
      );
    }
    await this.roles.remove(r);
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'role.deleted',
        resourceType: 'role',
        resourceId: id,
        resourceName: r.name,
        details: { permissions: r.permissions },
      }),
    );
    return { deleted: true };
  }
  /** Fix round 15 (R-10 / D-ROL-3) — resolve a role identifier by
   *  UUID id OR by name. The owner's employee form sends the role NAME
   *  (`role-content` / `role-accountant` / `role-support`), and the
   *  old code did `findOne({ where: { id: <name> } })` on the uuid PK,
   *  which Postgres rejects with `invalid input syntax for type uuid`
   *  → 500, silently (the UI showed success). A value that matches
   *  neither an id nor a name is now a clean 404, never a 500. The
   *  RESOLVED role's UUID is what gets stored in `customRoleId`, so
   *  `effectivePermissions()` (which reads by id) returns that role's
   *  permissions on the user's very next login — no re-login dance,
   *  no stale JWT role (the JWT only identifies the user; the role
   *  always comes from the DB). */
  private async resolveRole(identifier: string) {
    const uuidRe =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (uuidRe.test(identifier)) {
      const byId = await this.roles.findOne({ where: { id: identifier } });
      if (byId) return byId;
    }
    return this.roles.findOne({ where: { name: identifier } });
  }
  async assignRole(userId: string, dto: AssignRoleDto, admin: AuthedUser) {
    if (dto.roleId !== undefined)
      throw new BadRequestException(
        'الحقل الصحيح لإسناد الدور هو customRoleId مش roleId — الطلب اترفض ومفيش حاجة اتسندت',
      );
    // Tier-1 step-up (Phase2 track B): fresh password proof required.
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null);
    // R35 (D-66) — assigning/revoking a staff role is Ahmed-alone:
    // a custom role holding admin.*-adjacent powers must never be
    // handed out by anyone but the DB-role owner.
    await this.assertGrantOwnerOnly(admin);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(userId))
      throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    let role: RoleEntity | null = null;
    if (dto.customRoleId) {
      role = await this.resolveRole(dto.customRoleId);
      if (!role) throw new NotFoundException('الدور غير موجود');
    }
    // Team L (staff provenance): a BASE role row is not a staff grant
    // (the seeded admin row carries '*'), and a vendor scope without
    // a custom role is meaningless — refuse both explicitly instead
    // of storing a silent privilege.
    if (role && isBaseRoleName(role.name)) {
      throw new BadRequestException(
        'الدور الأساسي ما يتسندش كدور موظفين — اعمل دورًا مخصصًا وامنحه صراحةً',
      );
    }
    if (dto.scopeVendorId && !role) {
      throw new BadRequestException(
        'نطاق النشاط لازم يكون مع دور موظفين مخصص — النطاق لوحده ما يمنحش أي صلاحية',
      );
    }
    if (dto.scopeVendorId) {
      // R55: a non-UUID scopeVendorId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.scopeVendorId))
        throw new NotFoundException('نشاط النطاق غير موجود');
      const scope = await this.ds
        .getRepository(Vendor)
        .findOne({ where: { id: dto.scopeVendorId } });
      if (!scope) throw new NotFoundException('نشاط النطاق غير موجود');
    }
    // D-BK1: منح admin.backup لا يسري إلا بدور مخصص غير أساسي
    // وبلا نطاق تاجر — الرفض هنا صريح بدل منح صامت لا يعمل.
    if (
      role &&
      (role.permissions ?? []).includes(BACKUP_PERMISSION) &&
      (isBaseRoleName(role.name) || dto.scopeVendorId)
    ) {
      throw new BadRequestException(
        'صلاحية النسخ الاحتياطي تُمنح بدور مخصص غير مقيد بنطاق تاجر بس',
      );
    }
    // مدة المنح: تاريخ انتهاء اختياري مع الدور بس — سحب الدور
    // بتاريخ مرفوض صراحةً بدل تخزين صامت بلا معنى.
    let roleExpiresAt: Date | null = null;
    try {
      roleExpiresAt = parseGrantExpiry(dto.expiresAt);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    if (roleExpiresAt && !role) {
      throw new BadRequestException(
        'تاريخ انتهاء الصلاحية لازم يكون مع دور ممنوح — من غير دور مفيش مدة',
      );
    }
    // DESIGN AGREED batch1: إيقاف الخادم لا ينعكس بتعديل صلاحيات —
    // منح دور لحساب موقوف/محظور مرفوض صراحةً (السحب مسموح دائمًا).
    if (role && (u.status === 'suspended' || u.status === 'banned')) {
      throw new ConflictException(
        'الحساب موقوف من المنصة — ماينفعش منح دور قبل إعادة تفعيل الحساب صراحةً',
      );
    }
    const prevRole = u.customRoleId
      ? await this.resolveRole(u.customRoleId)
      : null;
    // Explicit null (not undefined): revoking must CLEAR the column.
    // `?? undefined` used to leave the old role in place on revoke.
    // Adv5 P2-10e: field-scoped update — a stale full-entity save
    // could resurrect tokenVersion/status changed meanwhile.
    const fields = {
      customRoleId: role ? role.id : null,
      scopeVendorId: dto.scopeVendorId ?? null,
      customRoleExpiresAt: role ? roleExpiresAt : null,
    };
    await this.users.update({ id: u.id }, fields);
    const saved = { ...u, ...fields };
    // Role assign/revoke: force open streams to reconnect+resync
    // under the new permission set (retryable, not dead-token).
    try {
      this.realtime?.closeUser(userId, 'permissions-changed');
    } catch {
      /* */
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: role ? 'user.role_assigned' : 'user.role_revoked',
        resourceType: 'user',
        resourceId: userId,
        details: {
          customRoleId: saved.customRoleId,
          customRoleName: role?.name ?? null,
          scopeVendorId: dto.scopeVendorId,
          expiresAt: saved.customRoleExpiresAt ?? null,
        },
      }),
    );
    // النسخ الاحتياطي: إسناد/سحب دور يحمل admin.backup حدث منح/سحب
    // للصلاحية نفسها يُدقَّق باسمه (backup.permission_granted/_revoked).
    if (role && (role.permissions ?? []).includes('admin.backup')) {
      await this.audit.save(
        this.audit.create({
          actorId: admin.id,
          action: 'backup.permission_granted',
          resourceType: 'platform_backup',
          resourceId: undefined,
          details: { roleId: role.id, userId },
        }),
      );
    } else if (
      prevRole &&
      (prevRole.permissions ?? []).includes('admin.backup')
    ) {
      await this.audit.save(
        this.audit.create({
          actorId: admin.id,
          action: 'backup.permission_revoked',
          resourceType: 'platform_backup',
          resourceId: undefined,
          details: { roleId: prevRole.id, userId, via: 'role-unassigned' },
        }),
      );
    }
    // FINISH-LINE (notifications-audit): granting/revoking a staff
    // role was audit-log-only — the employee never learned his powers
    // changed (or were taken away).
    const _roleNotifs = this.ds.getRepository(Notification);
    await _roleNotifs.save(
      _roleNotifs.create({
        userId,
        type: 'role',
        titleAr: role ? 'تم منحك دورًا وظيفيًا' : 'تم سحب دورك الوظيفي',
        bodyAr: role
          ? `منحك مالك المنصة الدور «${role.name}» (${grantExpiryLabelAr(saved.customRoleExpiresAt)}) — صلاحياتك في اللوحة تغيّرت وفق هذا الدور`
          : 'سحب مالك المنصة دورك الوظيفي — عادت صلاحياتك إلى حساب عميل عادي',
        data: {
          customRoleId: saved.customRoleId,
          customRoleName: role?.name ?? null,
          expiresAt: saved.customRoleExpiresAt ?? null,
          senderName: 'مالك المنصة',
        },
      }),
    );
    try {
      this.realtime?.emit(userId, {
        kind: 'notification',
        tag: 'role',
        at: Date.now(),
      });
    } catch {
      /* */
    }
    return {
      id: saved.id,
      phone: saved.phone,
      role: saved.role,
      customRoleId: saved.customRoleId,
      customRoleName: role?.name ?? null,
      scopeVendorId: saved.scopeVendorId,
      customRoleExpiresAt: saved.customRoleExpiresAt ?? null,
    };
  }

  // ---- grants (B15-2) ----
  /** Fix round 15 follow-up (B15-2) — the owner's grant/revoke
   *  endpoint the «منح الصلاحيات» tab needs (ADMIN spec P10-2,
   *  option (a)). One call grants/revokes a sell or deliver
   *  capability for a user id, with an optional publishing-section
   *  list for 'sell'. It is NOT a parallel permission system: a
   *  grant IS the existing approval, so the effect is exactly what
   *  the approval paths already do — and the user's EFFECTIVE
   *  permissions change with it (the role promotion the approval
   *  performs), verifiable on GET /auth/permissions:
   *  - 'sell': the requested (single) section approves the user's
   *    business in that section (an existing pending row is approved
   *    in place; when the user has NO business in that section the
   *    owner creates one for him, named after him — the grants tab
   *    lists ALL users, most with no join request). Approving
   *    promotes customer -> vendor (products.create/update/delete,
   *    vendors.update_own for his business only). أحمد 2026-12-09
   *    (قسم واحد لكل تاجر): المنح قسم واحد بس.
   *  - 'deliver': the user's courier record is approved (an existing
   *    pending/rejected row, or a fresh one the owner creates when
   *    none exists — with no vehicle yet; the vehicle/coverage are
   *    set from the courier profile afterwards, and
   *    gpsAcknowledged is true because the grant itself is the
   *    owner's assertion of the standing location rule). Approving
   *    promotes customer -> courier (deliveries.accept/update_status).
   *  Revoke suspends the business(es)/courier record(s) and demotes
   *  the role back to customer when nothing approved remains.
   *  Owner-only (DB role), audit-logged, idempotent (granting an
   *  already-granted capability is a no-op success). */
  async grantUser(userId: string, dto: GrantDto, admin: AuthedUser) {
    await this.assertGrantOwnerOnly(admin);
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(userId))
      throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    if (u.role === 'admin')
      throw new BadRequestException('حساب المالك عنده كل الصلاحيات أصلًا');
    if (dto.kind === 'sell') return this.grantSell(u, dto, admin);
    if (dto.kind === 'deliver') return this.grantDeliver(u, admin);
    throw new BadRequestException('نوع المنح لازم يكون بيع أو توصيل');
  }
  async revokeUser(userId: string, dto: GrantDto, admin: AuthedUser) {
    await this.assertGrantOwnerOnly(admin);
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(userId))
      throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id: userId } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    if (u.role === 'admin')
      throw new BadRequestException('صلاحيات حساب المالك ماينفعش تتسحب');
    if (dto.kind === 'sell') return this.revokeSell(u, dto, admin);
    if (dto.kind === 'deliver') return this.revokeDeliver(u, admin);
    throw new BadRequestException('نوع المنح لازم يكون بيع أو توصيل');
  }
  private grantCategoryIds(dto: GrantDto): string[] {
    const ids = [...(dto.categoryIds ?? [])];
    if (dto.categoryId) ids.push(dto.categoryId);
    return [...new Set(ids.map((c) => (c ?? '').trim()).filter(Boolean))];
  }
  private async grantSell(u: User, dto: GrantDto, admin: AuthedUser) {
    const categoryIds = this.grantCategoryIds(dto);
    if (!categoryIds.length) {
      throw new BadRequestException(
        'اختر قسم النشر أولًا — منح البيع محتاج قسم نشر واحد',
      );
    }
    // أحمد 2026-12-09 (قسم واحد لكل تاجر): المنح قسم واحد بس.
    if (categoryIds.length > 1) {
      throw new BadRequestException(
        'التاجر قسم واحد بس — اختر قسم نشر واحد للمنح',
      );
    }
    const vendorsRepo = this.ds.getRepository(Vendor);
    const catsRepo = this.ds.getRepository(Category);
    const vendorIds: string[] = [];
    for (const categoryId of categoryIds) {
      // R55: a non-UUID categoryId must 404 (same message as an unknown
      // category UUID), never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(categoryId))
        throw new NotFoundException(`القسم غير موجود`);
      const cat = await catsRepo.findOne({ where: { id: categoryId } });
      if (!cat) throw new NotFoundException(`القسم غير موجود`);
      const rows = await vendorsRepo.find({
        where: { ownerId: u.id, categoryId },
      });
      if (rows.length) {
        for (const v of rows) {
          if (v.status !== 'approved') {
            await this.catalog.setVendorStatus(
              v.id,
              'approved',
              admin.id,
              undefined,
              categoryId,
              { sid: admin.sid ?? null },
            );
          }
          vendorIds.push(v.id);
        }
      } else {
        // No business in this section yet: the owner creates one for
        // him (approved, with real subscription terms — the same call
        // the owner panel's «إضافة نشاط» flow uses).
        // R35 (S12/F-D9): the city comes from the owner-set config,
        // not a hardcoded string — a renamed/cloned city flows through.
        const cityRow = await this.config.findOne({
          where: { key: 'city.nameAr' },
        });
        const cityName = (cityRow?.value as { nameAr?: unknown } | null)
          ?.nameAr;
        // Zone-to-zone (2026-12-08): an auto-created vendor has no
        // registered place yet — no area, no pin (the `as never` is
        // the same partial-DTO cast the demo-vendor path uses). He
        // starts location-incomplete and the vendor panel prompts him
        // to pin his exact place; his listings are never blocked.
        const created = await this.catalog.createVendorByOwner(admin, {
          ownerId: u.id,
          nameAr: u.fullName,
          categoryId,
          phone: u.phone ?? undefined,
          city:
            typeof cityName === 'string' && cityName.trim()
              ? cityName
              : 'ديرب نجم',
        } as never);
        vendorIds.push(created.id);
      }
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'user.granted',
        resourceType: 'user',
        resourceId: u.id,
        resourceName: u.fullName,
        details: { kind: 'sell', categoryIds, vendorIds },
      }),
    );
    const fresh = await this.users.findOne({ where: { id: u.id } });
    return {
      userId: u.id,
      kind: 'sell',
      categoryIds,
      vendorIds,
      role: fresh?.role ?? u.role,
    };
  }
  private async grantDeliver(u: User, admin: AuthedUser) {
    const couriersRepo = this.ds.getRepository(Courier);
    const courierIds: string[] = [];
    const rows = await couriersRepo.find({ where: { userId: u.id } });
    if (rows.length) {
      for (const c of rows) {
        if (c.status !== 'approved')
          await this.people.setCourierStatus(
            c.id,
            'approved',
            admin.id,
            admin.sid ?? null,
          );
        courierIds.push(c.id);
      }
    } else {
      const created = await couriersRepo.save(
        couriersRepo.create({
          userId: u.id,
          status: 'pending_approval',
          vehicleType: undefined,
          coverageAreas: [],
          gpsAcknowledged: true,
          gpsAckAt: new Date(),
        }),
      );
      await this.people.setCourierStatus(
        created.id,
        'approved',
        admin.id,
        admin.sid ?? null,
      );
      courierIds.push(created.id);
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'user.granted',
        resourceType: 'user',
        resourceId: u.id,
        resourceName: u.fullName,
        details: { kind: 'deliver', courierIds },
      }),
    );
    const fresh = await this.users.findOne({ where: { id: u.id } });
    return {
      userId: u.id,
      kind: 'deliver',
      courierIds,
      role: fresh?.role ?? u.role,
    };
  }
  private async revokeSell(u: User, dto: GrantDto, admin: AuthedUser) {
    const categoryIds = this.grantCategoryIds(dto);
    const vendorsRepo = this.ds.getRepository(Vendor);
    const rows = categoryIds.length
      ? await vendorsRepo.find({
          where: { ownerId: u.id, categoryId: In(categoryIds) },
        })
      : await vendorsRepo.find({ where: { ownerId: u.id } });
    const vendorIds: string[] = [];
    for (const v of rows) {
      if (v.status === 'approved') {
        await this.catalog.setVendorStatus(
          v.id,
          'suspended',
          admin.id,
          undefined,
          undefined,
          { sid: admin.sid ?? null },
        );
      }
      vendorIds.push(v.id);
    }
    await this.demoteIfNothingApproved(u, 'vendor');
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'user.grant_revoked',
        resourceType: 'user',
        resourceId: u.id,
        resourceName: u.fullName,
        details: { kind: 'sell', categoryIds, vendorIds },
      }),
    );
    const fresh = await this.users.findOne({ where: { id: u.id } });
    return {
      userId: u.id,
      kind: 'sell',
      categoryIds,
      vendorIds,
      role: fresh?.role ?? u.role,
    };
  }
  private async revokeDeliver(u: User, admin: AuthedUser) {
    const couriersRepo = this.ds.getRepository(Courier);
    const rows = await couriersRepo.find({ where: { userId: u.id } });
    const courierIds: string[] = [];
    for (const c of rows) {
      if (c.status === 'approved')
        await this.people.setCourierStatus(
          c.id,
          'suspended',
          admin.id,
          admin.sid ?? null,
        );
      courierIds.push(c.id);
    }
    await this.demoteIfNothingApproved(u, 'courier');
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'user.grant_revoked',
        resourceType: 'user',
        resourceId: u.id,
        resourceName: u.fullName,
        details: { kind: 'deliver', courierIds },
      }),
    );
    const fresh = await this.users.findOne({ where: { id: u.id } });
    return {
      userId: u.id,
      kind: 'deliver',
      courierIds,
      role: fresh?.role ?? u.role,
    };
  }
  /** A promotion granted by a single business/courier record is
   *  undone when that was the user's ONLY approved record: the role
   *  falls back to customer. Staff with a custom role are never
   *  touched, and an admin never demotes. */
  private async demoteIfNothingApproved(u: User, role: 'vendor' | 'courier') {
    const fresh = await this.users.findOne({ where: { id: u.id } });
    if (!fresh || fresh.role !== role || fresh.customRoleId) return;
    if (role === 'vendor') {
      const remaining = await this.ds.getRepository(Vendor).count({
        where: { ownerId: u.id, status: 'approved' },
      });
      if (remaining === 0) {
        fresh.role = 'customer';
        await this.users.save(fresh);
      }
    } else {
      const remaining = await this.ds.getRepository(Courier).count({
        where: { userId: u.id, status: 'approved' },
      });
      if (remaining === 0) {
        fresh.role = 'customer';
        await this.users.save(fresh);
      }
    }
  }

  // ---- users ----
  /** Fix round 10 (D-08): pending (not-yet-activated) accounts are
   *  part of this list — the endpoint never filtered them out, but
   *  the panel had no way to tell a pending account from an active
   *  one or to filter for them. Every row now carries
   *  `activationStatus`: 'pending' when the account completed NEITHER
   *  activation path (not emailVerified and not phoneVerified), else
   *  'active'. R41: the old rule (`email && !emailVerified`) reported
   *  every phone-only account as 'active' even when it was refused at
   *  the login gate — which hid the pre-R35 seeded vendor's pending
   *  state from the owner entirely.
   *  Filters: ?status=active|blocked|suspended (account status),
   *  ?pending=true|false (activation only). Default (no query): ALL
   *  users, pending included, newest first — so the owner can always
   *  find and delete a pending account from the panel. */
  /** adv5 P2-3: directory rows are an allowlist — tokenVersion,
   *  fraud strikes, pay-lock internals and prefs belong to the
   *  single-user detail, never the whole-table list. */
  private presentDirectoryUser(u: Record<string, unknown>) {
    const pick = [
      'id',
      'fullName',
      'email',
      'phone',
      'gender',
      'city',
      'role',
      'status',
      'statusExpiresAt',
      'canReview',
      'canReviewExpiresAt',
      'canAds',
      'canAdsExpiresAt',
      'emailVerified',
      'phoneVerified',
      'activationMethod',
      'customRoleId',
      'customRoleExpiresAt',
      'scopeVendorId',
      'createdAt',
      'updatedAt',
    ] as const;
    const out: Record<string, unknown> = {};
    for (const k of pick) out[k] = u[k] ?? null;
    out.activationStatus = userActivationStatus(u);
    return out;
  }

  async listUsers(
    admin: AuthedUser,
    opts: {
      status?: string;
      pending?: string;
      limit?: unknown;
      offset?: unknown;
      page?: unknown;
    } = {},
  ) {
    // Directory = platform owner OR an explicit admin.users grant
    // (Ahmed may grant his powers); the guard's veto still applies.
    await this.assertOwner(admin, 'admin.users');
    // Coverage-API P2-4: filters + bounded page in SQL (default/max
    // 500, array shape unchanged) instead of loading every user.
    // pending = neither verified flag (userActivationStatus), pushed
    // into the query so the cap cannot crowd out pending rows.
    const pg = parsePagination(opts, 500, 500);
    const qb = this.users.createQueryBuilder('u');
    if (opts.status) qb.andWhere('u.status = :status', { status: opts.status });
    if (opts.pending === 'true')
      qb.andWhere(
        'u."emailVerified" IS NOT TRUE AND u."phoneVerified" IS NOT TRUE',
      );
    if (opts.pending === 'false')
      qb.andWhere('(u."emailVerified" IS TRUE OR u."phoneVerified" IS TRUE)');
    const list = await qb
      .orderBy('u.createdAt', 'DESC')
      .take(pg.take)
      .skip(pg.skip)
      .getMany();
    return list.map((u) =>
      this.presentDirectoryUser(u as unknown as Record<string, unknown>),
    );
  }

  /** Owner directory search (Ahmed 2026-11-27): find people by name, email
   *  or phone (partial, case-insensitive). The phone also matches a
   *  merchant's BUSINESS contact number (vendors.phone), because that is
   *  often the only number Ahmed knows for a merchant. Returns the same
   *  safe user rows as listUsers, plus the custom-role name. Minimum 2
   *  characters. */
  async searchUsers(
    admin: AuthedUser,
    q: string,
    from?: string,
    to?: string,
    opts: { limit?: string; offset?: string } = {},
  ) {
    // R35 (S7-D8): owner-only, like listUsers.
    await this.assertOwner(admin, 'admin.users');
    const term = (q ?? '').trim().slice(0, 200); // R4-D463: search-term ceiling (LIKE cost)
    if (term.length < 2) return [];
    const like = `%${escapeLikePattern(term)}%`;
    // F32 (search-export): Arabic spelling tolerance — أ/إ/آ→ا، ة→ه،
    // ى→ي on BOTH sides, so «احمد» finds «أحمد» (same normAr rule the
    // frontend global search uses). translate() is a plain function
    // call, so the pattern parameter stays a bound value.
    const norm = (col: string) => `translate(${col},'أإآةى','ااهي')`;
    const normLike = `translate(:q,'أإآةى','ااهي')`;
    // GEO-EXTRA P2-6: business-phone match as an EXISTS subquery —
    // the old path loaded every matching vendor owner into JS and
    // built an unbounded IN (:...ownerIds) before the 100-row cap.
    // W3 audit (note 47): optional registration-date window (YYYY-MM-DD,
    // inclusive both ends). The date filter ANDs with the whole text
    // match, so it narrows instead of widening it — the text OR-group
    // is bracketed first, then the range applies.
    // R4-D464: impossible days are ignored as a filter, never rolled.
    const fromDay =
      typeof from === 'string' && isRealDateStr(from) ? from : null;
    const toDay = typeof to === 'string' && isRealDateStr(to) ? to : null;
    const qb = this.users.createQueryBuilder('u').where(
      new Brackets((b) => {
        b.where(`${norm('u.fullName')} ILIKE ${normLike}`, { q: like })
          .orWhere(`${norm('u.email')} ILIKE ${normLike}`, { q: like })
          .orWhere(`${norm('u.phone')} ILIKE ${normLike}`, { q: like })
          .orWhere(
            `EXISTS (SELECT 1 FROM vendors v WHERE v."ownerId" = u.id AND ${norm('v.phone')} ILIKE ${normLike})`,
            { q: like },
          );
      }),
    );
    // R4-D426: حدود يوم القاهرة لا UTC — تسجيل 00:30 قاهرة ينتمي
    // ليومه القاهري في نافذة البحث (كان يُنسب لليوم السابق).
    if (fromDay)
      qb.andWhere('u.createdAt >= :from', {
        from: cairoDayStartInstant(fromDay),
      });
    // W3 audit (note 47): `to` is inclusive — compare against the start
    // of the following Cairo day instead of the day itself.
    if (toDay) {
      qb.andWhere('u.createdAt < :to', {
        to: cairoDayStartInstant(addCalendarDays(toDay, 1)),
      });
    }
    // F32 (search-export): pagination — the old hard `.limit(50)` cut
    // every search at 50 rows with no way to see the rest and no signal
    // that more matched. `limit` (default 50, clamped [1, 100]) +
    // `offset`; the array shape is unchanged (app.e2e-spec asserts it).
    let limit = parseInt(opts.limit ?? '', 10);
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.min(100, Math.max(1, limit));
    const offset = clampOffset(opts.offset); // R4-D463
    const list = await qb
      .orderBy('u.createdAt', 'DESC')
      .limit(limit)
      .offset(offset)
      .getMany();
    const roles = await this.roles.find();
    const rById = new Map(roles.map((r) => [r.id, r.name]));
    return list.map((u) => ({
      ...this.presentDirectoryUser(u as unknown as Record<string, unknown>),
      customRoleName: u.customRoleId
        ? (rById.get(u.customRoleId) ?? null)
        : null,
    }));
  }

  /** Full person details for the owner directory (Ahmed 2026-11-27): profile
   *  + role/permissions + employee record + owned vendors (with subscription
   *  + commission) + courier record + activity (orders, bookings, tickets,
   *  ads). Payment details are reduced to method NAMES only — the owner
   *  already sees full details via GET /vendors/:id when he needs them. */
  async userDetails(admin: AuthedUser, id: string) {
    // R35 (S7-D8): owner-only, like listUsers.
    await this.assertOwner(admin, 'admin.users');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    const { passwordHash: _h, logoutNonceHash: _lo, ...user } = u;
    void _h;
    void _lo;
    // R44: the detail view renders a «التفعيل» line from this field — the
    // same derivation listUsers returns, so the profile no longer shows
    // only the account status ('active' by default) for a pending account.
    const customRole = u.customRoleId
      ? await this.roles.findOne({ where: { id: u.customRoleId } })
      : null;
    const employees = this.ds.getRepository(Employee);
    const vendorsRepo = this.ds.getRepository(Vendor);
    const subsRepo = this.ds.getRepository(Subscription);
    const plansRepo = this.ds.getRepository(SubscriptionPlan);
    const ticketsRepo = this.ds.getRepository(SupportTicket);
    const adsRepo = this.ds.getRepository(AdCampaign);
    const couriersRepo = this.ds.getRepository(Courier);
    const departmentsRepo = this.ds.getRepository(Department);

    const emp = await employees.findOne({ where: { userId: id } });
    const empDept = emp?.departmentId
      ? await departmentsRepo.findOne({ where: { id: emp.departmentId } })
      : null;
    const myVendors = await vendorsRepo.find({
      where: { ownerId: id },
      order: { createdAt: 'DESC' },
    });
    // Fix round 7, N2 — the directory detail's subscription line used
    // to carry the RAW subscription-row status (`sub.status`, e.g.
    // 'suspended' after a toggle-off), so after a re-activation it
    // kept reading «موقوف» while every ledger-derived surface said
    // «مستحق»: the row status is a stale stored value, not the
    // standing. The line now reads the ledger-derived standing from
    // the ONE subscription truth (PeopleService), with the raw row
    // status kept only as `subscriptionRowStatus`.
    const subSummaries = await this.people.subscriptionSummariesFor(
      myVendors.map((v) => v.id),
    );
    // Vendor titles in the user file: category slug per vendor, so
    // each owned vendor carries its computed ownerTitle.
    const detailCats = myVendors.length
      ? await this.ds
          .getRepository(Category)
          .find({ where: myVendors.map((v) => ({ id: v.categoryId })) })
      : [];
    const detailSlugByCat = new Map(detailCats.map((c) => [c.id, c.slug]));
    const vendorDetails: Array<Record<string, unknown>> = [];
    for (const v of myVendors) {
      const sub = await subsRepo.findOne({
        where: { vendorId: v.id },
        order: { createdAt: 'DESC' },
      });
      const plan = sub
        ? await plansRepo.findOne({ where: { id: sub.planId } })
        : null;
      const pd = v.paymentDetails as {
        bankAccount?: string;
        wallets?: Record<string, string>;
        instapay?: string;
      } | null;
      const methods: string[] = [];
      if (pd?.bankAccount) methods.push('bank');
      if (pd?.wallets) methods.push(...Object.keys(pd.wallets));
      if (pd?.instapay) methods.push('instapay');
      const rawStanding: unknown = (
        subSummaries as Record<string, { status?: unknown } | undefined>
      )[v.id]?.status;
      const standing = typeof rawStanding === 'string' ? rawStanding : null;
      vendorDetails.push({
        id: v.id,
        nameAr: v.nameAr,
        status: v.status,
        categoryId: v.categoryId,
        categorySlug: detailSlugByCat.get(v.categoryId) ?? null,
        ownerTitle: vendorTitleFor(
          detailSlugByCat.get(v.categoryId) ?? null,
          normalizeGender(u.gender),
        ),
        phone: v.phone ?? null,
        commissionPercent: Number(v.commissionPercent),
        // R65 — the per-vendor revenue model.
        revenueModel: v.revenueModel ?? 'subscription',
        // S4b — wrongful-rejection strikes (the owner overturned this
        // many of the vendor's receipt rejections as wrong; 2 =
        // flagged for the owner).
        wrongfulRejectStrikes: v.wrongfulRejectStrikes ?? 0,
        paymentMethods: methods,
        subscription: sub
          ? {
              id: sub.id,
              planId: sub.planId,
              planName: plan?.nameAr ?? null,
              amountMonthly: plan ? Number(plan.priceMonthly) : null,
              status: standing,
              standing,
              subscriptionStatus: standing,
              subscriptionRowStatus: sub.status,
              startsAt: sub.startsAt,
              endsAt: sub.endsAt,
              graceUntil: sub.graceUntil ?? null,
            }
          : null,
      });
    }
    const courier = await couriersRepo.findOne({ where: { userId: id } });
    const ordersCount = await this.orders.count({ where: { userId: id } });
    const recentOrders = (
      await this.orders.find({
        where: { userId: id },
        order: { createdAt: 'DESC' },
        take: 10,
      })
    ).map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      vendorId: o.vendorId,
      status: o.status,
      total: Number(o.total),
      paymentStatus: o.paymentStatus,
      createdAt: o.createdAt,
    }));
    const bookingsCount = await this.bookings.count({ where: { userId: id } });
    const recentBookingsRaw = await this.bookings.find({
      where: { userId: id },
      order: { createdAt: 'DESC' },
      take: 10,
    });
    const recentBookings: Array<Record<string, unknown>> = [];
    for (const b of recentBookingsRaw) {
      // Fix round 8 — service bookings have resourceId NULL.
      const r = b.resourceId
        ? await this.resources.findOne({ where: { id: b.resourceId } })
        : null;
      // Fix round 6, I3 — the directory's recent bookings carried no
      // end time at all (and no duration): same healed endTime +
      // durationMinutes/slotMinutes as every other booking read.
      const slotMinutes = r?.workingHours?.slotMinutes ?? 60;
      const durationMinutes =
        r?.type === 'doctor' ? slotMinutes : (b.hoursCount || 1) * 60;
      let endTime: string | null = b.endTime ?? null;
      if (!endTime && b.startTime) {
        const [h, m] = b.startTime.split(':').map(Number);
        const d = new Date(2000, 0, 1, h, m + durationMinutes);
        endTime = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      }
      recentBookings.push({
        id: b.id,
        bookingNumber: b.bookingNumber,
        resourceId: b.resourceId,
        resourceName: r?.nameAr ?? null,
        resourceType: r?.type ?? null,
        date: b.date,
        startTime: b.startTime,
        endTime,
        durationMinutes,
        slotMinutes,
        totalPrice: Number(b.totalPrice),
        status: b.status,
        paymentStatus: b.paymentStatus,
        createdAt: b.createdAt,
      });
    }
    const ticketsCount = await ticketsRepo.count({
      where: { createdById: id },
    });
    const recentTickets = (
      await ticketsRepo.find({
        where: { createdById: id },
        order: { createdAt: 'DESC' },
        take: 10,
      })
    ).map((t) => ({
      id: t.id,
      ticketNumber: t.ticketNumber,
      subject: t.subject,
      subjectEn: t.subjectEn ?? null,
      subjectAr: t.subjectAr ?? null,
      type: t.type,
      priority: t.priority,
      status: t.status,
      createdAt: t.createdAt,
    }));
    const vendorIds = myVendors.map((v) => v.id);
    const adsCount = vendorIds.length
      ? await adsRepo.count({ where: { vendorId: In(vendorIds) } })
      : 0;
    const recentAds = vendorIds.length
      ? (
          await adsRepo.find({
            where: { vendorId: In(vendorIds) },
            order: { createdAt: 'DESC' },
            take: 10,
          })
        ).map((a) => ({
          id: a.id,
          vendorId: a.vendorId,
          titleAr: a.titleAr,
          package: a.package,
          price: Number(a.price),
          paidAmount: a.paidAmount ? Number(a.paidAmount) : null,
          status: a.status,
          startsAt: a.startsAt,
          endsAt: a.endsAt,
          impressions: a.impressions,
          clicks: a.clicks,
          createdAt: a.createdAt,
        }))
      : [];

    return {
      user: { ...user, activationStatus: userActivationStatus(u) },
      role: {
        base: u.role,
        customRole: customRole
          ? {
              id: customRole.id,
              name: customRole.name,
              permissions: customRole.permissions,
              description: customRole.description ?? null,
            }
          : null,
        scopeVendorId: u.scopeVendorId ?? null,
      },
      employee: emp
        ? {
            id: emp.id,
            jobTitle: emp.jobTitle,
            departmentId: emp.departmentId ?? null,
            departmentName: empDept?.nameAr ?? null,
            accountStatus: emp.accountStatus,
            hireDate: emp.hireDate ?? null,
            createdAt: emp.createdAt,
          }
        : null,
      vendors: vendorDetails,
      courier: courier
        ? {
            id: courier.id,
            status: courier.status,
            availability: courier.availability,
            vehicleType: courier.vehicleType ?? null,
            coverageAreas: courier.coverageAreas ?? [],
            coverageAreasEn: courier.coverageAreasEn ?? null,
            gpsAcknowledged: courier.gpsAcknowledged,
            ratingAvg: Number(courier.ratingAvg),
          }
        : null,
      activity: {
        orders: { count: ordersCount, recent: recentOrders },
        bookings: { count: bookingsCount, recent: recentBookings },
        tickets: { count: ticketsCount, recent: recentTickets },
        ads: { count: adsCount, recent: recentAds },
      },
    };
  }
  /** Fix round 16 (grants suspend) — PATCH /admin/users/:id/status
   *  existed since round 3 but was an unguarded pass-through: it
   *  accepted ANY status string (e.g. 'banned', garbage) straight
   *  into the varchar column, let the owner suspend himself (and
   *  lock himself out — auth rejects every non-'active' login), and
   *  trusted the permission guard alone for owner-onlyness. The
   *  frontend's `ownerToggleCustomer` never called it at all — it
   *  flipped the local S.customers mirror, which holds only the
   *  owner on a fresh session, so suspending a server-only user
   *  failed with «تعذّر العثور على هذا الحساب» (R15 re-test N49).
   *  Now: owner-only (DB role, like grant/revoke), status must be
   *  exactly 'suspended' | 'active' (400 otherwise), 403 for the
   *  owner account itself or the signed-in account (mirrors
   *  deleteUser), audit-logged (`user.suspended` / `user.active`,
   *  with from/to + the user's name). A suspended user's login is
   *  rejected by auth with a generic Arabic message; re-activating
   *  restores it. R4-D421: a real transition into suspended/banned
   *  also writes one generic Arabic bell record for the user
   *  (no reason/duration/appeal — Ahmed's policy decision). */
  async setUserStatus(
    id: string,
    status: User['status'],
    admin: AuthedUser,
    expiresAtInput?: unknown,
  ) {
    await this.assertOwner(admin, 'admin.users');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1: disable AND reactivation
    if (status !== 'active' && status !== 'suspended' && status !== 'banned')
      throw new BadRequestException('الحالة لازم تكون نشط أو موقوف أو محظور');
    // إيقاف لمدة (أحمد 2026-12-15): تاريخ الانتهاء للإيقاف بس —
    // الحظر ما بينتهيش من نفسه، والتفعيل بيمسح أي مدة قديمة.
    let statusExpiresAt: Date | null = null;
    try {
      statusExpiresAt = parseGrantExpiry(expiresAtInput);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    if (statusExpiresAt && status !== 'suspended') {
      throw new BadRequestException(
        'مدة الإيقاف للإيقاف المؤقت بس — الحظر دائم لحد ما تفكّه بنفسك',
      );
    }
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    if (u.role === 'admin')
      throw new ForbiddenException('حساب المالك ماينفعش يتوقف');
    if (u.id === admin.id)
      throw new ForbiddenException('ماينفعش توقف حسابك بنفسك');
    // سقف التسلسل (2026-12-11): الممنوح admin.users ما يعلّقش مديره
    // ولا موظف صلاحياته أعلى منه.
    await assertCanActOnUser(this.ds, admin, u.id);
    const from = u.status;
    u.status = status;
    u.statusExpiresAt = status === 'suspended' ? statusExpiresAt : null;
    await this.users.save(u);
    // Continuous sessions: disabling an account centrally revokes
    // every device session at once (guard + refresh both die now,
    // not at some token expiry). Re-activation does not resurrect
    // old sessions — the user signs in fresh.
    // Realtime: close open SSE streams now too (before the bell
    // notice below can emit a signal to them); reactivation does
    // not reopen anything — the next connect re-runs the guard.
    if (status !== 'active') {
      if (from !== status) {
        await revokeAllUserSessions(this.ds, u.id, `admin-${status}`);
      }
      try {
        this.realtime?.closeUser(id, status);
      } catch {
        /* */
      }
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: `user.${status}`,
        resourceType: 'user',
        resourceId: id,
        resourceName: u.fullName,
        details: {
          from,
          to: status,
          statusExpiresAt: u.statusExpiresAt ?? null,
        },
      }),
    );
    // R4-D421: التعليق/الحظر ما يبقاش صامت — إشعار عربي عام
    // واحد في سجل/جرس صاحب الحساب نفسه عند الانتقال الفعلي
    // بس (المكرر بلا تغيير صفر، وفك التعليق لا يولّد نسخة
    // تعليق). الصف يفضل ظاهرًا عند عودة الحساب؛ لا سبب/مدة/
    // طريق اعتراض (قرار أحمد) ولا نسخة لغير صاحبه (صف مباشر
    // بلا مرآة شغل — نوع account خارج أنواع المرآة أصلًا).
    const notice = suspensionNoticeFor(from, status);
    if (notice) {
      await this.notifyUser(id, 'account', notice.titleAr, notice.bodyAr, {
        actionKind: notice.actionKind,
        senderName: 'مالك المنصة',
      });
    }
    return {
      id: u.id,
      fullName: u.fullName,
      phone: u.phone,
      status: u.status,
      statusExpiresAt: u.statusExpiresAt ?? null,
      previousStatus: from,
    };
  }
  /** R45 (owner-options G2-1/G9-1) — PATCH /admin/users/:id
   *  {fullName?, phone?, email?, city?}: the owner edits a member's
   *  identity in place (directory full profile, or his own profile in
   *  «حسابي»). Owner-only (DB role, like setUserStatus). Role, status
   *  and passwords are NOT touchable here (their own endpoints). The
   *  owner account itself may only be edited by the signed-in owner
   *  (self-edit); no one may rewrite another admin's identity. Phone
   *  reuses the Egyptian-mobile rule; email must look like an email;
   *  fullName must be non-empty when sent. Uniqueness is enforced:
   *  a phone/email already held by another account is a 409. */
  async updateUserProfile(
    id: string,
    dto: AdminUserProfileBodyDto,
    admin: AuthedUser,
  ) {
    await this.assertOwner(admin, 'admin.users');
    // Tier-1 step-up (auth/stepup-coverage): rewriting a member's
    // email/phone is an account-takeover lever; name/city edits stay tier-0.
    if (dto?.email !== undefined || dto?.phone !== undefined) {
      await assertStepUpFor(this.ds, admin.id, admin.sid ?? null);
    }
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    if (u.role === 'admin' && u.id !== admin.id)
      throw new ForbiddenException('حساب مدير تاني ماينفعش يتعدّل من هنا');
    // سقف التسلسل (2026-12-11): تعديل هاتف/بريد المدير أو الأعلى
    // صلاحية ممنوع على الممنوح (تغيير الهاتف = الاستيلاء على الحساب).
    await assertCanActOnUser(this.ds, admin, u.id);
    const asText = (key: string, val: unknown): string | null => {
      if (val === null) return null;
      if (typeof val !== 'string')
        throw new BadRequestException(`قيمة «${key}» لازم تكون نصًا`);
      return val.trim();
    };
    // adv-extra-admin P1-1 (2026-12-21): تغيير بريد/هاتف حساب غير
    // الذات يهزم إعادة ضبط كلمة المرور (high مالك فقط) — مفوَّض
    // admin.users أو أدمن تاني كان يحوّل بريد تاجر لبريد يسيطر عليه
    // ثم يستعيد كلمة المرور ويدخل بصفته. التغيير الفعلي لغير الذات
    // تنفيذ مالك المنصة بهويته وحده؛ إعادة إرسال نفس القيمة (نموذج
    // كامل) ليست تغييرًا فتبقى للمفوَّض مع الاسم/المدينة/النوع.
    const oldEmail = u.email ?? null;
    const oldPhone = u.phone ?? null;
    let nextPhone: string | null | undefined;
    if (dto.phone !== undefined) {
      const phone = asText('phone', dto.phone);
      if (phone && !/^01[0-9]{9}$/.test(phone))
        throw new BadRequestException(
          'رقم الموبايل لازم يكون مصري (01 وبعده 9 أرقام)',
        );
      nextPhone = phone || null;
    }
    let nextEmail: string | null | undefined;
    if (dto.email !== undefined) {
      // Product-rules audit 2026-12-15: one email = one account —
      // canonicalise case/empty exactly like registration, else
      // «A@x.com» bypasses the unique index beside «a@x.com».
      const rawEmail = asText('email', dto.email);
      const email = rawEmail ? rawEmail.toLowerCase() : null;
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        throw new BadRequestException('اكتب بريد إلكتروني صحيح');
      nextEmail = email;
    }
    const phoneChanged = nextPhone !== undefined && nextPhone !== oldPhone;
    const emailChanged = nextEmail !== undefined && nextEmail !== oldEmail;
    if ((phoneChanged || emailChanged) && u.id !== admin.id) {
      await assertPlatformOwnerOnly(this.ds, admin);
    }
    const changes: Record<string, unknown> = {};
    if (dto.fullName !== undefined) {
      const name = asText('fullName', dto.fullName);
      if (!name)
        throw new BadRequestException('الاسم الكامل ماينفعش يكون فاضي');
      if (name !== u.fullName) {
        u.fullName = name;
        changes.fullName = name;
      }
    }
    if (phoneChanged) {
      if (nextPhone) {
        const clash = await this.users.findOne({
          where: { phone: nextPhone },
        });
        if (clash && clash.id !== u.id)
          throw new ConflictException('رقم الموبايل ده مستخدم في حساب تاني');
      }
      u.phone = nextPhone ?? null;
      // الرقم الجديد غير موثّق حتى يثبته صاحبه — العلم القديم كان
      // يبقى فيُعامل الرقم المحوَّل كأنه موثّق.
      u.phoneVerified = false;
      changes.phone = nextPhone ?? null;
    }
    if (emailChanged) {
      if (nextEmail) {
        const clash = await this.users.findOne({
          where: { email: nextEmail },
        });
        if (clash && clash.id !== u.id)
          throw new ConflictException('البريد ده مستخدم في حساب تاني');
      }
      u.email = nextEmail ?? null;
      u.emailVerified = false;
      changes.email = nextEmail ?? null;
    }
    if (dto.city !== undefined) {
      const city = asText('city', dto.city);
      if (city !== u.city) {
        u.city = city ?? undefined;
        changes.city = city;
      }
    }
    // Vendor titles / customer honorifics: the owner sets a user's
    // recorded gender (the backfill path for existing users). 'male' |
    // 'female' only; null clears it back to unknown. Anything else
    // is a 400 — gender is never inferred.
    if (dto.gender !== undefined) {
      if (!isValidGender(dto.gender)) {
        throw new BadRequestException('النوع لازم يكون ذكر أو أنثى');
      }
      const gender = normalizeGender(dto.gender);
      if (gender !== (u.gender ?? null)) {
        u.gender = gender;
        changes.gender = gender;
      }
    }
    const saved = await this.users.save(u);
    const contactChanged = phoneChanged || emailChanged;
    // جلسات الهدف تموت مع تغيير وسيلة الاتصال (غير الذات): أي جلسة
    // قائمة على الحساب المحوَّل لا تبقى صالحة. تعديل الذات بعد
    // step-up يبقي جلسة صاحب الحساب نفسه.
    if (contactChanged && saved.id !== admin.id) {
      await revokeAllUserSessions(this.ds, saved.id, 'admin-contact-change');
      try {
        this.realtime?.closeUser(saved.id, 'contact-changed');
      } catch {
        /* */
      }
    }
    // إشعار وسيلة الاتصال القديمة والجديدة + جرس الحساب نفسه
    // (best-effort: فشل البريد لا يلغي التغيير المحفوظ، ويُسجَّل في
    // التدقيق). الهاتف لا قناة SMS له — الجرس هو إشعاره.
    const notice: Record<string, boolean> = {};
    if (contactChanged) {
      const what = [
        emailChanged ? 'البريد الإلكتروني' : null,
        phoneChanged ? 'رقم الموبايل' : null,
      ]
        .filter(Boolean)
        .join(' و');
      const body =
        `إدارة منصة ديرب نجم غيّرت ${what} المرتبط بحسابك. ` +
        'لو التغيير ده مش بطلبك، كلّم إدارة المنصة فورًا — ' +
        'جلسات حسابك القديمة اتقفلت وعلامة توثيق وسيلة الاتصال الجديدة اتصفّرت لحد ما توثّقها.';
      const targets = new Set<string>();
      if (oldEmail) targets.add(oldEmail);
      if (emailChanged && nextEmail) targets.add(nextEmail);
      if (!emailChanged && saved.email) targets.add(saved.email);
      for (const to of targets) {
        try {
          await this.mailer?.sendNoticeEmail(
            to,
            'تنبيه: اتغيّرت وسيلة اتصال حسابك في منصة ديرب نجم',
            body,
            saved.fullName,
          );
          notice[to === oldEmail ? 'oldEmail' : 'newEmail'] = !!this.mailer;
        } catch {
          notice[to === oldEmail ? 'oldEmail' : 'newEmail'] = false;
        }
      }
      try {
        await this.notifyUser(
          saved.id,
          'account',
          'اتغيّرت وسيلة اتصال حسابك',
          body,
          { actionKind: 'contact_changed', senderName: 'مالك المنصة' },
        );
        notice.bell = true;
      } catch {
        notice.bell = false;
      }
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'user.profile_updated',
        resourceType: 'user',
        resourceId: id,
        resourceName: saved.fullName,
        details: contactChanged
          ? {
              ...changes,
              contactChange: {
                oldEmail,
                oldPhone,
                sessionsRevoked: saved.id !== admin.id,
                notice,
              },
            }
          : changes,
      }),
    );
    return {
      id: saved.id,
      fullName: saved.fullName,
      phone: saved.phone,
      email: saved.email,
      city: saved.city,
      status: saved.status,
      gender: saved.gender ?? null,
    };
  }
  /** R35 (D-23) — owner toggle for one user's right to write reviews:
   *  PATCH /admin/users/:id/can-review {canReview: boolean}. Owner-only
   *  (DB role, like setUserStatus), 403 for the owner account itself or
   *  the signed-in account, audit-logged. The frontend's
   *  `saveCustomerPerms` must call this instead of flipping its local
   *  S.customers mirror (which cannot see server-only users and never
   *  reached any other browser). POST /reviews reads this flag
   *  server-side on every submit. */
  async setUserCanReview(
    id: string,
    canReview: boolean,
    admin: AuthedUser,
    expiresAtInput?: unknown,
  ) {
    await this.assertGrantOwnerOnly(admin);
    if (typeof canReview !== 'boolean')
      throw new BadRequestException('صلاحية التقييم لازم تكون نعم أو لا');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    if (u.role === 'admin')
      throw new ForbiddenException('حساب المالك دايمًا عنده صلاحية التقييم');
    if (u.id === admin.id)
      throw new ForbiddenException('ماينفعش تغيّر صلاحية التقييم بتاعتك بنفسك');
    // إيقاف لمدة: التاريخ مع الإيقاف بس، والتفعيل يمسحه.
    let offExpiresAt: Date | null = null;
    try {
      offExpiresAt = parseGrantExpiry(expiresAtInput);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    if (offExpiresAt && canReview) {
      throw new BadRequestException(
        'مدة الإيقاف مع إيقاف الصلاحية بس — التفعيل دائم',
      );
    }
    const from = u.canReview ?? true;
    u.canReview = canReview;
    u.canReviewExpiresAt = canReview ? null : offExpiresAt;
    await this.users.save(u);
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: `user.canReview.${canReview ? 'allow' : 'deny'}`,
        resourceType: 'user',
        resourceId: id,
        resourceName: u.fullName,
        details: {
          from,
          to: canReview,
          expiresAt: u.canReviewExpiresAt ?? null,
        },
      }),
    );
    // Sections audit: losing/gaining review rights was silent.
    if (from !== canReview) {
      await this.notifyUser(
        id,
        'account',
        canReview ? 'رجعتلك صلاحية التقييم' : 'اتوقفت صلاحية التقييم عندك',
        canReview
          ? 'تقدر تقيّم الأنشطة تاني'
          : `مالك المنصة وقف صلاحية التقييم على حسابك (${grantExpiryLabelAr(u.canReviewExpiresAt)})`,
        { senderName: 'مالك المنصة' },
      );
    }
    return {
      id: u.id,
      fullName: u.fullName,
      canReview: u.canReview,
      canReviewExpiresAt: u.canReviewExpiresAt ?? null,
    };
  }
  /** R35 F-Ads — owner toggle for one user's right to post ads:
   *  PATCH /admin/users/:id/can-ads {canAds: boolean}. Owner-only
   *  (DB role, like setUserStatus), 403 for the owner account itself or
   *  the signed-in account, audit-logged. Mirrors F-Reviews'
   *  setUserCanReview exactly (same guards, same audit shape).
   *  POST /ads reads this flag server-side on every create. */
  async setUserCanAds(
    id: string,
    canAds: boolean,
    admin: AuthedUser,
    expiresAtInput?: unknown,
  ) {
    await this.assertGrantOwnerOnly(admin);
    if (typeof canAds !== 'boolean')
      throw new BadRequestException('صلاحية الإعلانات لازم تكون نعم أو لا');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    if (u.role === 'admin')
      throw new ForbiddenException('حساب المالك دايمًا عنده صلاحية الإعلانات');
    if (u.id === admin.id)
      throw new ForbiddenException(
        'ماينفعش تغيّر صلاحية الإعلانات بتاعتك بنفسك',
      );
    let offExpiresAt: Date | null = null;
    try {
      offExpiresAt = parseGrantExpiry(expiresAtInput);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    if (offExpiresAt && canAds) {
      throw new BadRequestException(
        'مدة الإيقاف مع إيقاف الصلاحية بس — التفعيل دائم',
      );
    }
    const from = u.canAds ?? true;
    u.canAds = canAds;
    u.canAdsExpiresAt = canAds ? null : offExpiresAt;
    await this.users.save(u);
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: `user.canAds.${canAds ? 'allow' : 'deny'}`,
        resourceType: 'user',
        resourceId: id,
        resourceName: u.fullName,
        details: { from, to: canAds, expiresAt: u.canAdsExpiresAt ?? null },
      }),
    );
    if (from !== canAds) {
      await this.notifyUser(
        id,
        'account',
        canAds
          ? 'رجعتلك صلاحية نشر الإعلانات'
          : 'اتوقفت صلاحية نشر الإعلانات عندك',
        canAds
          ? 'تقدر تنشر إعلانات تاني'
          : `مالك المنصة وقف صلاحية نشر الإعلانات على حسابك (${grantExpiryLabelAr(u.canAdsExpiresAt)})`,
        { senderName: 'مالك المنصة' },
      );
    }
    return {
      id: u.id,
      fullName: u.fullName,
      canAds: u.canAds,
      canAdsExpiresAt: u.canAdsExpiresAt ?? null,
    };
  }

  /** S4b — owner unlocks a customer's online payment after the
   *  automatic 3-strike lock (POST /admin/users/:id/unlock-online-pay).
   *  Owner-only (DB role), 403 for the owner account itself. Clears
   *  the lock AND resets the strike count to 0 (the owner reviewed
   *  the file — the customer starts clean), audit-logged, and the
   *  customer is notified that online payment works again. A customer
   *  who was never locked gets a harmless no-op success. */
  async unlockOnlinePay(id: string, admin: AuthedUser) {
    await this.assertGrantOwnerOnly(admin);
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    if (u.role === 'admin')
      throw new ForbiddenException('حساب المالك عمره ما بيتقفل');
    const wasLocked = u.onlinePayLocked ?? false;
    const strikes = u.receiptFraudStrikes ?? 0;
    u.onlinePayLocked = false;
    u.onlinePayLockedAt = null;
    u.onlinePayLockReason = null;
    u.receiptFraudStrikes = 0;
    await this.users.save(u);
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'customer.online_pay_unlocked',
        resourceType: 'user',
        resourceId: id,
        resourceName: u.fullName,
        details: { wasLocked, strikesCleared: strikes },
      }),
    );
    if (wasLocked) {
      await this.notifyUser(
        id,
        'payment',
        'الدفع أونلاين اتفتح تاني',
        'الإدارة راجعت حسابك وفتحت الدفع أونلاين تاني — تقدر تدفع أونلاين عادي',
        { actionKind: 'online_pay_unlocked', senderName: 'مالك المنصة' },
      );
    }
    return {
      id: u.id,
      fullName: u.fullName,
      onlinePayLocked: false,
      receiptFraudStrikes: 0,
    };
  }

  /** Owner hard-delete of a USER account (fix round 3, 2026-11-28, F6).
   *  Fix round 14, B6 (note 45) — refuses 403 for the owner admin account
   *  itself and for the currently signed-in account (the owner cannot
   *  delete himself). (Was 400 before round 14; a forbidden action is a
   *  403, and the frontend shows the right message for it.)
   *  Fix round 17 — owner-only hardening + the live-cleanup contract:
   *  (1) the DB-role assertOwner FIRST (the route guard alone is not
   *  enough: a custom role could hold `admin.users` — the same hole
   *  setUserStatus closed in round 16); (2) a merchant whose business
   *  has LIVE orders or UNSETTLED refunds from OTHER customers is
   *  refused with 409 — deleting the business would destroy other
   *  people's data (the live re-check's test accounts are plain
   *  customers/couriers, so the cleanup is unaffected); the 409 check
   *  runs INSIDE the transaction, before anything is deleted, so a
   *  refused delete changes nothing; (3) the cascade now covers every
   *  user-referencing row the earlier rounds missed (wallet ledger,
   *  refund requests, payment receipts, viewing/service requests, jobs
   *  posted by an owned business + their applications, ad payments,
   *  hall pricing, viewing hours, service bookings by vendorId), and
   *  the response returns the deleted summary + per-entity counts.
   *  Cascade (one transaction): addresses, courier record (deliveries
   *  unlinked), employee record + activity, team memberships, the
   *  user's own orders (items/history/delivery/payment confirmations,
   *  stock restored) and bookings, businesses he owns (full vendor
   *  cascade: products, resources + bookings, subscriptions + ledger
   *  payments, ads, team, verifications), his support tickets
   *  (replies + internal notes), his notifications, his OTP codes;
   *  tickets/tasks assigned to him are unlinked (assignee → null), not
   *  deleted. Audit-log entries are NEVER deleted — they are the
   *  owner's permanent record. Fix round 10: job applications +
   *  seeker profiles go with the account too (they used to orphan).
   *  Deletion semantics (§13.44): a user is deleted with ALL of his own
   *  data; another customer's data is NEVER deleted with him — a live
   *  order or an unsettled refund from another customer on one of his
   *  businesses blocks the delete (409). Completed history attached to
   *  a deleted business (delivered/cancelled orders, settled/rejected
   *  refunds, past bookings) goes with the business, because the
   *  business itself ceases to exist and keeping those rows would orphan
   *  them (the same rule as DELETE /vendors/:id, round 2 R11). Company
   *  tasks CREATED by the user are KEPT (deleting them would remove
   *  another assignee's work) but their createdById is NULLED (R35,
   *  S11-D-14 — the column is nullable since R35, so no creator id
   *  dangles at a deleted user). */
  /** Fingerprint state for the user-delete preview: who this is
   *  plus the headline cascade counts the owner saw. */
  private async deleteUserPreviewState(u: User) {
    // Hardened fingerprint (2026-12-21): not just the three headline
    // counts — every own-data family the cascade destroys, the owned
    // vendor ids, and the wallet balance, so any material change
    // after the preview (new order/refund/receipt/activity, money
    // moving) invalidates the approval instead of executing blind.
    const count = (
      entity: Parameters<DataSource['getRepository']>[0],
      where: Record<string, unknown>,
    ) => this.ds.getRepository(entity).count({ where: where as never });
    const vendorRows = await this.ds
      .getRepository(Vendor)
      .find({ where: { ownerId: u.id }, select: { id: true } });
    const [
      orders,
      bookings,
      refunds,
      walletEntries,
      paymentReceipts,
      favorites,
      reviews,
      addresses,
      notifications,
      jobApplications,
      seekerProfiles,
      recurringOrders,
      serviceRequests,
      viewingRequests,
      supportTickets,
      employees,
      couriers,
      teamMemberships,
      pushSubscriptions,
      adCampaignsCreated,
    ] = await Promise.all([
      this.orders.count({ where: { userId: u.id } }),
      this.bookings.count({ where: { userId: u.id } }),
      count(RefundRequest, { userId: u.id }),
      count(WalletLedgerEntry, { userId: u.id }),
      count(PaymentReceipt, { userId: u.id }),
      count(Favorite, { userId: u.id }),
      count(Review, { userId: u.id }),
      count(Address, { userId: u.id }),
      count(Notification, { userId: u.id }),
      count(JobApplication, { userId: u.id }),
      count(SeekerProfile, { userId: u.id }),
      count(RecurringOrder, { userId: u.id }),
      count(ServiceRequest, { userId: u.id }),
      count(ViewingRequest, { userId: u.id }),
      count(SupportTicket, { createdById: u.id }),
      count(Employee, { userId: u.id }),
      count(Courier, { userId: u.id }),
      count(VendorTeamMember, { userId: u.id }),
      count(PushSubscription, { userId: u.id }),
      count(AdCampaign, { createdById: u.id }),
    ]);
    // Wallet-extra P2-5: per-(user,vendor) absolute balances — a
    // +100 at one vendor and -100 (broken ledger) at another used
    // to net to zero and pass the delete guard, erasing both debts.
    const walletRow = await this.ds.query<Array<{ bal: string | number }>>(
      `SELECT COALESCE(SUM(ABS(bal)),0) AS bal FROM (
         SELECT SUM(amount) AS bal FROM wallet_ledger
          WHERE "userId" = $1 GROUP BY "vendorId") t`,
      [u.id],
    );
    return {
      userId: u.id,
      fullName: u.fullName,
      role: u.role,
      status: u.status,
      email: u.email ?? null,
      phone: u.phone ?? null,
      vendorIds: vendorRows.map((v) => v.id).sort(),
      walletBalance: Math.round(Number(walletRow?.[0]?.bal ?? 0) * 100),
      counts: {
        vendors: vendorRows.length,
        orders,
        bookings,
        refunds,
        walletEntries,
        paymentReceipts,
        favorites,
        reviews,
        addresses,
        notifications,
        jobApplications,
        seekerProfiles,
        recurringOrders,
        serviceRequests,
        viewingRequests,
        supportTickets,
        employees,
        couriers,
        teamMemberships,
        pushSubscriptions,
        adCampaignsCreated,
      },
    };
  }

  /** Bound preview (grantable preparation): identity + counts,
   *  fingerprinted for the execute call. */
  async deleteUserPreview(id: string, admin: AuthedUser) {
    // Explicit admin.users preparation (or owner); wildcard /
    // another admin never prepares (2026-12-21).
    await assertExplicitPrepare(this.ds, admin, 'admin.users');
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    const state = await this.deleteUserPreviewState(u);
    return {
      user: {
        id: u.id,
        fullName: u.fullName,
        role: u.role,
        status: u.status,
      },
      counts: state.counts,
      // Actor-bound, expiring token: only the actor who saw this
      // preview can execute it, within the TTL.
      previewHash: issueLegacyPreviewToken(
        'legacy.admin.user_delete',
        { userId: id },
        state,
        admin.id,
      ),
      confirmPhrases: [...LEGACY_DESTRUCTIVE_PHRASES],
    };
  }

  async deleteUser(
    id: string,
    admin: AuthedUser,
    confirm?: { confirmText?: unknown; previewHash?: unknown },
  ) {
    // P0: destructive execution is the Platform Owner alone — a
    // granted admin.users (or '*') prepares, never executes.
    await assertDestructiveOwnerOnly(this.ds, admin);
    // Tier-1 step-up (Phase2 track B): fresh password proof required.
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null);
    // Typed phrase before any lookup/effect; the bound previewHash
    // is recomputed below once the account is loaded and cleared
    // the protection checks — drift rejects 409, nothing deleted.
    assertLegacyTypedPhrase(confirm?.confirmText);

    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    // R64 (D0) — الحسابات المحمية (المالك نفسه، وحسابات أحمد
    // 01000000004 / aaa@aaa.com) لا تُحذف أبدًا — لا بالخطأ ولا
    // عمدًا. حارس واحد مشترك (common.ts).
    if (isProtectedUser(u, admin.id))
      throw new ForbiddenException(PROTECTED_ACCOUNT_MESSAGE);
    // حماية التسلسل (2026-12-10): موظف ما يمسحش مديره (تاجر/منصة/مالك).
    if (await isManagerOf(this.ds, admin.id, u.id)) {
      throw new ForbiddenException('ممنوع تمسح حساب مديرك — حماية التسلسل');
    }
    await assertCanActOnUser(this.ds, admin, u.id);
    assertLegacyPreviewToken(
      'legacy.admin.user_delete',
      { userId: id },
      await this.deleteUserPreviewState(u),
      admin.id,
      confirm?.previewHash,
    );
    const fullName = u.fullName;
    const role = u.role;
    const email = u.email;
    const phone = u.phone;
    // Fix round 22 (W2) — refuse a concurrent delete while another is
    // in flight (see the registry above). The 409 body carries the
    // in-flight user's id + full name so the frontend can queue the
    // second delete and show the named toast without a second read.
    // NOTE the object form: ConflictException's 2nd constructor arg is
    // options (cause / description), NOT body fields — the fields must
    // be in the response object itself (same shape as the
    // DUPLICATE_RECEIPT_NUMBER 409 in commerce.module.ts; Nest's
    // BaseExceptionFilter sends an object response through as the JSON
    // body, with the HTTP status from getStatus()).
    if (inflightUserDeletes.size > 0) {
      const [inFlightUserId, inflight] = [...inflightUserDeletes.entries()][0];
      throw new ConflictException({
        code: 'DELETE_IN_PROGRESS',
        message: `في مسح مستخدم شغال دلوقتي («${inflight.fullName}») — استنى لما يخلص قبل ما تمسح مستخدم تاني`,
        inFlightUserId,
        inFlightName: inflight.fullName,
      });
    }
    // R64 Path A (D17) — إعادة تعيين جارية تمنع حذف مستخدم (والعكس
    // في ResetService): الحذف أثناء مسح جماعي قد يلغي صفًا تحسبه
    // إعادة التعيين أو يعيد إنشاء يتيم.
    if (resetFlight.running) {
      throw new ConflictException({
        code: 'RESET_IN_PROGRESS',
        message:
          'في إعادة ضبط للمنصة شغالة دلوقتي — استنى لما تخلص قبل ما تمسح مستخدم',
      });
    }
    // Phase6 Team C: same cross-instance destructive lock as
    // reset/demo-seed — a delete on replica B must not race a reset
    // (or another delete) on replica A.
    inflightUserDeletes.set(id, { fullName, startedAt: Date.now() });
    const releasePlatformLock = await tryPlatformDestructiveLock(this.ds).catch(
      () => {
        inflightUserDeletes.delete(id);
        throw new ConflictException({
          code: 'DELETE_LOCK_UNAVAILABLE',
          message:
            'تعذّر التأكد إن مفيش عملية مسح شغالة على نسخة تانية — حاول مرة أخرى',
        });
      },
    );
    if (releasePlatformLock === null) {
      inflightUserDeletes.delete(id);
      throw new ConflictException({
        code: 'DELETE_IN_PROGRESS',
        message:
          'في عملية مسح أو إعادة ضبط شغالة دلوقتي — استنى لما تخلص قبل ما تمسح مستخدم',
      });
    }
    try {
      // Hardened (2026-12-21): re-verify the bound preview UNDER the
      // platform destructive lock (the pre-lock check above is only a
      // fast fail — state could drift while waiting for the lock),
      // then write the fail-closed pre-audit BEFORE any deletion: if
      // the started row cannot be persisted, nothing is deleted. A
      // later cascade refusal leaves the started row standing without
      // a completion row — the truthful record of the attempt.
      const fresh = await this.users.findOne({ where: { id } });
      if (!fresh) throw new NotFoundException('المستخدم غير موجود');
      const previewState = await this.deleteUserPreviewState(fresh);
      assertLegacyPreviewToken(
        'legacy.admin.user_delete',
        { userId: id },
        previewState,
        admin.id,
        confirm?.previewHash,
      );
      const actorRow = await this.users.findOne({ where: { id: admin.id } });
      await this.audit.save(
        this.audit.create({
          actorId: admin.id,
          actorName: actorRow?.fullName ?? null,
          action: 'admin.user_delete_started',
          resourceType: 'user',
          resourceId: id,
          resourceName: fullName,
          details: {
            fullName,
            email,
            role,
            counts: previewState.counts,
            vendorIds: previewState.vendorIds,
          },
        }),
      );
      // Fix round 17 — per-entity cascaded-row counts for the response
      // (and the audit details), plus the order/booking ids whose
      // notifications must not survive them.
      const counts: Record<string, number> = {};
      const bump = (key: string, n: number | null | undefined) => {
        counts[key] = (counts[key] ?? 0) + (n ?? 0);
      };
      const allOrderIds: string[] = [];
      const allBookingIds: string[] = [];
      const allViewingIds: string[] = [];
      // W2 — stock this delete returns to other vendors' products,
      // captured inside the transaction (RETURNING), notified
      // post-commit below like restoreOrderStock does.
      const restocked: Array<{
        id: string;
        oldStock: number;
        available: boolean;
      }> = [];
      await this.ds.transaction(async (tx) => {
        // Fix round 17 — the 409 guard, first inside the transaction:
        // another customer's LIVE order (any status except cancelled /
        // delivered) or UNSETTLED refund on a business this user owns
        // blocks the delete. Fix round 19 (B-02, X9): 'approved' is NO
        // longer unsettled — approveRefund credits the customer's
        // refunds-only wallet IMMEDIATELY, so the money is already with
        // the customer; deleting the merchant cannot take it back
        // (wallet rows belong to the customer) and the pending
        // deduction from the next settlement dies with the business.
        // Only refunds whose money has NOT moved yet block: 'pending'
        // (not reviewed) and 'cash_pending_admin' (cash proof
        // outstanding). His OWN orders/refunds on his own business are
        // his data and never block.
        const myVendorsPre = await tx
          .getRepository(Vendor)
          .find({ where: { ownerId: id } });
        for (const v of myVendorsPre) {
          const liveOther = await tx.getRepository(Order).count({
            where: {
              vendorId: v.id,
              userId: Not(id),
              status: Not(In(['cancelled', 'delivered'])),
            },
          });
          if (liveOther > 0) {
            throw new ConflictException(
              `ماينفعش تمسح المستخدم ده: نشاطه «${v.nameAr}» عنده ${liveOther} طلب نشط من عملاء تانيين — ألغِ الطلبات دي أو كمّلها الأول`,
            );
          }
          const unsettledOther = await tx.getRepository(RefundRequest).count({
            where: {
              vendorId: v.id,
              userId: Not(id),
              status: In(['pending', 'cash_pending_admin']),
            },
          });
          if (unsettledOther > 0) {
            throw new ConflictException(
              `ماينفعش تمسح المستخدم ده: نشاطه «${v.nameAr}» عنده ${unsettledOther} طلب استرداد لم يُحسم من عملاء تانيين — احسم الاستردادات دي الأول`,
            );
          }
          // Wallet-extra P2-3 (mirror of vendor delete): approved/
          // disputed refunds and non-zero wallet balances of OTHER
          // customers at his vendor would be stranded unspendable
          // by deleting the owner/vendor — settle first.
          const approvedOther = await tx.getRepository(RefundRequest).count({
            where: {
              vendorId: v.id,
              userId: Not(id),
              status: In(['approved', 'disputed']),
            },
          });
          const vendorWalletRows = await tx.query<Array<{ bal: string }>>(
            `SELECT SUM(amount) AS bal FROM wallet_ledger
              WHERE "vendorId" = $1 AND "userId" <> $2
              GROUP BY "userId" HAVING ABS(SUM(amount)) > 0.004`,
            [v.id, id],
          );
          if (approvedOther > 0 || vendorWalletRows.length > 0) {
            throw new ConflictException(
              `ماينفعش تمسح المستخدم ده: نشاطه «${v.nameAr}» عنده عملاء برصيد محفظة/استرداد معتمد (${vendorWalletRows.length} عميل برصيد) — سوّي الأرصدة دي الأول وبعدين امسح`,
            );
          }
          // R64 (D3) — القاعدة المتماثلة للحجوزات: حجز مؤكد أو بانتظار
          // تأكيد الدفع لعميل آخر على هذا النشاط يمنع الحذف (حجوزاته
          // هو لا تمنع أبدًا — مثل طلباته). التعريف الحي هو تعريف
          // الكود نفسه (الفهرس الجزئي + عدّ التوافر: confirmed و
          // awaiting_payment_confirmation فقط؛ completed و cancelled
          // و no_show نهائية). حجز المورد يصل عبر vendorId مباشرة
          // (حجز خدمة) أو عبر resourceId (حجز مورد من موارد النشاط).
          const resIds = (
            await tx.getRepository(BookableResource).find({
              where: { vendorId: v.id },
              select: { id: true },
            })
          ).map((r) => r.id);
          const liveBookingWhere: FindOptionsWhere<Booking>[] = [
            {
              vendorId: v.id,
              userId: Not(id),
              status: In(['confirmed', 'awaiting_payment_confirmation']),
            },
          ];
          if (resIds.length) {
            liveBookingWhere.push({
              resourceId: In(resIds),
              userId: Not(id),
              status: In(['confirmed', 'awaiting_payment_confirmation']),
            });
          }
          const liveBookingOther = await tx
            .getRepository(Booking)
            .count({ where: liveBookingWhere });
          if (liveBookingOther > 0) {
            throw new ConflictException(
              `ماينفعش تمسح المستخدم ده: نشاطه «${v.nameAr}» عنده ${liveBookingOther} حجز مؤكد من عملاء تانيين — ألغِ الحجوزات دي أو كمّلها الأول`,
            );
          }
        }
        // Gap 2026-12-17 — money-linked account guard: deleting a
        // user used to silently destroy his non-zero wallet
        // balance (ledger rows deleted below), his unsettled own
        // refund, and then 500 on the card-session RESTRICT FK.
        // Refuse 409 BEFORE anything is deleted; settle first.
        // Wallet-extra P2-5: absolute per-vendor balances, never a
        // cross-vendor net (see preview state).
        const walletRow = await tx.query<Array<{ bal: string | number }>>(
          `SELECT COALESCE(SUM(ABS(bal)),0) AS bal FROM (
             SELECT SUM(amount) AS bal FROM wallet_ledger
              WHERE "userId" = $1 GROUP BY "vendorId") t`,
          [id],
        );
        const walletBal = Number(walletRow?.[0]?.bal ?? 0);
        if (Math.abs(walletBal) > 0.004) {
          throw new ConflictException({
            code: 'WALLET_BALANCE_NOT_ZERO',
            message: `ماينفعش تمسح المستخدم ده: محفظته فيها رصيد ${walletBal.toFixed(2)} جنيه — صفّي الرصيد الأول (صرف/استخدام) وبعدين امسح`,
          });
        }
        const ownUnsettled = await tx.getRepository(RefundRequest).count({
          where: { userId: id, status: In(['pending', 'cash_pending_admin']) },
        });
        if (ownUnsettled > 0) {
          throw new ConflictException({
            code: 'UNSETTLED_OWN_REFUND',
            message: `ماينفعش تمسح المستخدم ده: عنده ${ownUnsettled} طلب استرداد لم يُحسم — احسمه الأول وبعدين امسح`,
          });
        }
        const cardMoney = await tx
          .getRepository(CardGatewayCheckoutSession)
          .count({
            where: {
              userId: id,
              status: In([
                'pending',
                'paid',
                'partially_refunded',
                'refunded',
                'disputed',
              ]),
            },
          });
        if (cardMoney > 0) {
          throw new ConflictException({
            code: 'CARD_SESSION_MONEY_HISTORY',
            message:
              'ماينفعش تمسح المستخدم ده: عنده عمليات دفع بالبطاقة لها أثر مالي — دي سجلات مال لا تُحذف',
          });
        }
        // Non-money card sessions (never paid) go with the account;
        // otherwise the RESTRICT FK turned the delete into a 500.
        bump(
          'cardGatewaySessions',
          (
            await tx
              .getRepository(CardGatewayCheckoutSession)
              .delete({ userId: id })
          ).affected,
        );
        // Own orders (same cascade as the order hard-delete).
        const myOrders = await tx
          .getRepository(Order)
          .find({ where: { userId: id } });
        for (const o of myOrders) allOrderIds.push(o.id);
        if (myOrders.length) {
          const myOrderIds = myOrders.map((o) => o.id);
          // Fix round 22 (W2) — batch the stock restore: the old per-item
          // Product.findOne + save was the only per-row N+1 loop in the
          // cascade (3,000 own orders ≈ 9.4 s, 6,000 ≈ 25 s server-side).
          // One grouped UPDATE per productId now, plus one batched delete
          // per child table instead of four per order. Same rows, same
          // counts, same transaction — only the round-trips go away.
          // Semantics unchanged: stock is restored for EVERY own order's
          // items, exactly as the old loop did (including orders already
          // cancelled — their stock was already restored once at cancel
          // time by the Z3 guard; that pre-existing double-restore is
          // out of scope here, and the grouped UPDATE preserves it
          // rather than silently changing it).
          const grouped = await tx.query<{ productId: string; qty: string }[]>(
            'SELECT "productId", SUM(quantity) AS qty FROM order_items WHERE "orderId" = ANY($1) AND COALESCE("quantityType", \'limited\') <> \'open\' GROUP BY "productId" ORDER BY "productId"',
            [myOrderIds],
          );
          for (const row of grouped) {
            const qty = Number(row.qty);
            const rows = returningRows<{
              stock: number;
              isAvailable: boolean;
            }>(
              await tx.query(
                'UPDATE products SET stock = stock + $1 WHERE id = $2 RETURNING stock, "isAvailable"',
                [qty, row.productId],
              ),
            );
            if (rows.length) {
              restocked.push({
                id: row.productId,
                oldStock: Number(rows[0].stock) - qty,
                available: rows[0].isAvailable,
              });
            }
          }
          bump(
            'orderItems',
            (
              await tx
                .getRepository(OrderItem)
                .delete({ orderId: In(myOrderIds) })
            ).affected,
          );
          bump(
            'orderStatusHistory',
            (
              await tx
                .getRepository(OrderStatusHistory)
                .delete({ orderId: In(myOrderIds) })
            ).affected,
          );
          bump(
            'deliveries',
            (
              await tx
                .getRepository(Delivery)
                .delete({ orderId: In(myOrderIds) })
            ).affected,
          );
          bump(
            'paymentConfirmations',
            (
              await tx
                .getRepository(PaymentConfirmation)
                .delete({ orderId: In(myOrderIds) })
            ).affected,
          );
        }
        bump(
          'orders',
          (await tx.getRepository(Order).delete({ userId: id })).affected,
        );
        const myBookings = await tx
          .getRepository(Booking)
          .find({ where: { userId: id } });
        allBookingIds.push(...myBookings.map((b) => b.id));
        bump(
          'bookings',
          (await tx.getRepository(Booking).delete({ userId: id })).affected,
        );
        // Fix round 10 — jobs rows were NEVER in this cascade: deleting
        // an account left his job applications + seeker profile orphaned
        // (verified live 2026-11-29: seeker dce4e5e8… still listed after
        // its owner 9520ff30… was deleted, with no delete route to
        // remove it). Both go with the account now.
        bump(
          'jobApplications',
          (await tx.getRepository(JobApplication).delete({ userId: id }))
            .affected,
        );
        bump(
          'seekerProfiles',
          (await tx.getRepository(SeekerProfile).delete({ userId: id }))
            .affected,
        );
        // Fix round 17 — the user's own money / request rows: the wallet
        // ledger (refunds-only balance), refund requests, payment
        // receipts, viewing requests and home-service requests all carry
        // his userId and orphaned on delete before this round.
        // Audit-followup-4 (W1) — the viewing cascade covers ALL states
        // (pending/confirmed/cancelled/rejected), like his own orders
        // and bookings in this same cascade: a cancelled/rejected row is
        // terminal history OF THIS USER, and keeping it would orphan it
        // (its userId dangles; the owner list shows a nameless row —
        // the live Phase C symptom). The ids are collected first so
        // their notifications can go with them below.
        bump(
          'walletLedger',
          (await tx.getRepository(WalletLedgerEntry).delete({ userId: id }))
            .affected,
        );
        bump(
          'refundRequests',
          (await tx.getRepository(RefundRequest).delete({ userId: id }))
            .affected,
        );
        bump(
          'paymentReceipts',
          (await tx.getRepository(PaymentReceipt).delete({ userId: id }))
            .affected,
        );
        // R64 Path A (D21-B7) — اشتراكات الدفع (Web Push) تموت مع
        // حساب صاحبها: متصفح محذوف لا يجب أن يستقبل إشعارات أبدًا.
        // وإيصالات دفع الاشتراك التي قدّمها هو (submittedBy) تذهب
        // معه؛ إيصالات أنشطته تأتي في حلقة النشاط أدناه.
        bump(
          'pushSubscriptions',
          (await tx.getRepository(PushSubscription).delete({ userId: id }))
            .affected,
        );
        // Gap 2026-12-17 — orphan rows that survived the account:
        // favorites, stock watchers, team invitations (either
        // side), recurring orders/drafts, partial offers.
        bump(
          'favorites',
          (await tx.getRepository(Favorite).delete({ userId: id })).affected,
        );
        bump(
          'stockWatchers',
          (await tx.getRepository(StockWatcher).delete({ userId: id }))
            .affected,
        );
        bump(
          'vendorTeamInvitations',
          (
            await tx
              .getRepository(VendorTeamInvitation)
              .delete({ inviteeUserId: id })
          ).affected,
        );
        bump(
          'vendorTeamInvitations',
          (
            await tx
              .getRepository(VendorTeamInvitation)
              .delete({ invitedBy: id })
          ).affected,
        );
        const myRecurring = await tx.getRepository(RecurringOrder).find({
          where: { userId: id },
          select: { id: true },
        });
        if (myRecurring.length) {
          bump(
            'recurringOrderDrafts',
            (
              await tx
                .getRepository(RecurringOrderDraft)
                .delete({ recurringOrderId: In(myRecurring.map((r) => r.id)) })
            ).affected,
          );
        }
        bump(
          'recurringOrders',
          (await tx.getRepository(RecurringOrder).delete({ userId: id }))
            .affected,
        );
        bump(
          'partialOffers',
          (await tx.getRepository(PartialOffer).delete({ userId: id }))
            .affected,
        );
        bump(
          'subscriptionPaymentReceipts',
          (
            await tx
              .getRepository(SubscriptionPaymentReceipt)
              .delete({ submittedBy: id })
          ).affected,
        );
        const myViewing = await tx
          .getRepository(ViewingRequest)
          .find({ where: { userId: id }, select: { id: true } });
        allViewingIds.push(...myViewing.map((v) => v.id));
        bump(
          'viewingRequests',
          (await tx.getRepository(ViewingRequest).delete({ userId: id }))
            .affected,
        );
        bump(
          'serviceRequests',
          (await tx.getRepository(ServiceRequest).delete({ userId: id }))
            .affected,
        );
        // R64 (D2) — تقييماته هو تذهب مع حسابه (صف Review يحمل userId
        // مباشرة؛ وإلا بقي يشير إلى مستخدم محذوف).
        bump(
          'reviews',
          (await tx.getRepository(Review).delete({ userId: id })).affected,
        );
        // Businesses he owns — full vendor cascade (mirrors deleteVendor).
        const myVendors = await tx
          .getRepository(Vendor)
          .find({ where: { ownerId: id } });
        for (const v of myVendors) {
          const resources = await tx
            .getRepository(BookableResource)
            .find({ where: { vendorId: v.id } });
          const resIds = resources.map((r) => r.id);
          if (resIds.length) {
            const resBookings = await tx
              .getRepository(Booking)
              .find({ where: { resourceId: In(resIds) } });
            allBookingIds.push(...resBookings.map((b) => b.id));
            bump(
              'bookings',
              (
                await tx
                  .getRepository(Booking)
                  .delete({ resourceId: In(resIds) })
              ).affected,
            );
            bump(
              'hallPricing',
              (
                await tx
                  .getRepository(HallPricing)
                  .delete({ resourceId: In(resIds) })
              ).affected,
            );
          }
          // Fix round 17 — service bookings carry vendorId but no
          // resourceId: deleteVendor already deletes them by vendorId,
          // but the old user-delete loop only deleted by resourceId, so
          // a service booking on a deleted business orphaned here.
          const svcBookings = await tx
            .getRepository(Booking)
            .find({ where: { vendorId: v.id } });
          allBookingIds.push(...svcBookings.map((b) => b.id));
          bump(
            'bookings',
            (await tx.getRepository(Booking).delete({ vendorId: v.id }))
              .affected,
          );
          const vOrders = await tx
            .getRepository(Order)
            .find({ where: { vendorId: v.id } });
          const vOrderIds = vOrders.map((o) => o.id);
          allOrderIds.push(...vOrderIds);
          if (vOrderIds.length) {
            bump(
              'orderItems',
              (
                await tx
                  .getRepository(OrderItem)
                  .delete({ orderId: In(vOrderIds) })
              ).affected,
            );
            bump(
              'orderStatusHistory',
              (
                await tx
                  .getRepository(OrderStatusHistory)
                  .delete({ orderId: In(vOrderIds) })
              ).affected,
            );
            bump(
              'deliveries',
              (
                await tx
                  .getRepository(Delivery)
                  .delete({ orderId: In(vOrderIds) })
              ).affected,
            );
            bump(
              'paymentConfirmations',
              (
                await tx
                  .getRepository(PaymentConfirmation)
                  .delete({ orderId: In(vOrderIds) })
              ).affected,
            );
            bump(
              'orders',
              (await tx.getRepository(Order).delete({ vendorId: v.id }))
                .affected,
            );
          }
          // Gap 2026-12-17 — vendor orphans: coupons, service
          // quotes, team invitations, favorites pointing at this
          // business or its products, watchers on its products.
          const vProductIds = (
            await tx.getRepository(Product).find({
              where: { vendorId: v.id },
              select: { id: true },
            })
          ).map((p) => p.id);
          if (vProductIds.length) {
            bump(
              'stockWatchers',
              (
                await tx
                  .getRepository(StockWatcher)
                  .delete({ productId: In(vProductIds) })
              ).affected,
            );
            bump(
              'favorites',
              (
                await tx
                  .getRepository(Favorite)
                  .delete({ targetType: 'product', targetId: In(vProductIds) })
              ).affected,
            );
          }
          bump(
            'favorites',
            (
              await tx
                .getRepository(Favorite)
                .delete({ targetType: 'vendor', targetId: v.id })
            ).affected,
          );
          bump(
            'coupons',
            (await tx.getRepository(Coupon).delete({ vendorId: v.id }))
              .affected,
          );
          bump(
            'serviceRequestQuotes',
            (
              await tx
                .getRepository(ServiceRequestQuote)
                .delete({ vendorId: v.id })
            ).affected,
          );
          bump(
            'vendorTeamInvitations',
            (
              await tx
                .getRepository(VendorTeamInvitation)
                .delete({ vendorId: v.id })
            ).affected,
          );
          bump(
            'partialOffers',
            (await tx.getRepository(PartialOffer).delete({ vendorId: v.id }))
              .affected,
          );
          bump(
            'recurringOrders',
            (await tx.getRepository(RecurringOrder).delete({ vendorId: v.id }))
              .affected,
          );
          bump(
            'products',
            (await tx.getRepository(Product).delete({ vendorId: v.id }))
              .affected,
          );
          bump(
            'bookableResources',
            (
              await tx
                .getRepository(BookableResource)
                .delete({ vendorId: v.id })
            ).affected,
          );
          bump(
            'subscriptionPayments',
            (
              await tx
                .getRepository(SubscriptionPayment)
                .delete({ vendorId: v.id })
            ).affected,
          );
          bump(
            'subscriptions',
            (await tx.getRepository(Subscription).delete({ vendorId: v.id }))
              .affected,
          );
          // R64 Path A (D21-B7) — إيصالات دفع اشتراك النشاط تذهب معه
          // (نفس قاعدة D1-2: إيصال الاشتراك يموت مع اشتراكه).
          bump(
            'subscriptionPaymentReceipts',
            (
              await tx
                .getRepository(SubscriptionPaymentReceipt)
                .delete({ vendorId: v.id })
            ).affected,
          );
          // Free-two tombstones before the cascade delete: other
          // creators' ads under this vendor keep consuming their
          // slots (kind=null witnesses included); scope re-decided
          // at count time from stored details.
          {
            const doomedAds = await tx
              .getRepository(AdCampaign)
              .find({ where: { vendorId: v.id } });
            const auditRepo = tx.getRepository(AuditLog);
            for (const doomed of doomedAds) {
              if (mayConsumeFreeTwo(doomed))
                await auditRepo.save(
                  auditRepo.create(
                    freeTwoAuditRow(admin.id, doomed, 'ad.deleted'),
                  ),
                );
            }
          }
          bump(
            'adCampaigns',
            (await tx.getRepository(AdCampaign).delete({ vendorId: v.id }))
              .affected,
          );
          bump(
            'adPayments',
            (await tx.getRepository(AdPayment).delete({ vendorId: v.id }))
              .affected,
          );
          bump(
            'vendorTeamMembers',
            (
              await tx
                .getRepository(VendorTeamMember)
                .delete({ vendorId: v.id })
            ).affected,
          );
          bump(
            'vendorVerifications',
            (
              await tx
                .getRepository(VendorVerification)
                .delete({ vendorId: v.id })
            ).affected,
          );
          bump(
            'verificationDocuments',
            (
              await tx
                .getRepository(VerificationDocument)
                .delete({ vendorId: v.id })
            ).affected,
          );
          bump(
            'vendorViolations',
            (await tx.getRepository(VendorViolation).delete({ vendorId: v.id }))
              .affected,
          );
          // Fix round 17 — vendor-owned rows the old cascade missed: the
          // refund requests of OTHER customers on this business (only
          // reachable here because the 409 guard above already refused
          // live orders and unsettled refunds — what remains is
          // settled/rejected history), payment receipts, viewing
          // requests/hours, and jobs posted by the business with their
          // applications. Fix round 19 (B-02, X9): the WALLET LEDGER is
          // NOT in that list any more. An approved refund's credit is
          // already in the customer's refunds-only wallet, and deleting
          // the merchant must not take it back — the vendor-delete path
          // (deleteVendor) never touched ledger rows either. Only the
          // deleted user's OWN ledger rows go, and those were already
          // deleted by userId above; other customers' credits survive
          // the business (spendable nowhere now, but still theirs —
          // the balance read shows the vendor as gone, never 0 by
          // confiscation). The refund-request ROWS still go with the
          // business: the pending deduction from the next settlement
          // dies with it, exactly as the guard comment states.
          bump(
            'refundRequests',
            (await tx.getRepository(RefundRequest).delete({ vendorId: v.id }))
              .affected,
          );
          bump(
            'paymentReceipts',
            (await tx.getRepository(PaymentReceipt).delete({ vendorId: v.id }))
              .affected,
          );
          // R64 (D2) — تقييمات النشاط وتسوياته «قيد المراجعة» تذهب معه.
          // التسوية المدفوعة (paid) سجل دفع مكتمل فتبقى — نفس مبدأ سجل
          // المحفظة: تاريخ المال لا يُحذف (انظر D1-7 في REPORT).
          bump(
            'reviews',
            (await tx.getRepository(Review).delete({ vendorId: v.id }))
              .affected,
          );
          bump(
            'settlements',
            (
              await tx
                .getRepository(Settlement)
                .delete({ vendorId: v.id, status: 'review' })
            ).affected,
          );
          // R64 (D2) — موظفون كان نطاقهم هذا النشاط (scopeVendorId)
          // لا يبقى نطاقهم معلقًا على نشاط محذوف.
          bump(
            'scopeVendorCleared',
            (
              await tx
                .getRepository(User)
                .createQueryBuilder()
                .update()
                .set({ scopeVendorId: () => 'NULL' })
                .where('scopeVendorId = :id', { id: v.id })
                .execute()
            ).affected ?? 0,
          );
          bump(
            'viewingRequests',
            (await tx.getRepository(ViewingRequest).delete({ vendorId: v.id }))
              .affected,
          );
          bump(
            'viewingHours',
            (await tx.getRepository(ViewingHours).delete({ vendorId: v.id }))
              .affected,
          );
          const vJobs = await tx
            .getRepository(Job)
            .find({ where: { vendorId: v.id } });
          if (vJobs.length) {
            bump(
              'jobApplications',
              (
                await tx
                  .getRepository(JobApplication)
                  .delete({ jobId: In(vJobs.map((j) => j.id)) })
              ).affected,
            );
            bump(
              'jobs',
              (await tx.getRepository(Job).delete({ vendorId: v.id })).affected,
            );
          }
          bump(
            'vendors',
            (await tx.getRepository(Vendor).delete({ id: v.id })).affected,
          );
          // Fix round 14, B6 (note 39) — a deleted vendor's join-approval
          // notifications must not survive as orphans: the owner's bell
          // would otherwise open an empty page («الفيندور غير موجود»).
          bump(
            'notifications',
            firstCount(
              await tx.query(
                "SELECT COUNT(*) AS c FROM notifications WHERE data ->> 'vendorId' = $1",
                [v.id],
              ),
            ),
          );
          await tx.query(
            "DELETE FROM notifications WHERE data ->> 'vendorId' = $1",
            [v.id],
          );
        }
        // Classifieds-extra P2-8: إعلاناته كمقيم (createdById تحت
        // النشاط المدمج أو أي نشاط) تذهب معه بدفترها وإيصالاتها
        // وإشعاراتها — كانت تبقى معتمَدة برقم تواصل ظاهر وردودها
        // تذهب لحساب محذوف. (إعلانات أنشطته حُذفت في حلقة الأنشطة.)
        const myAds = await tx
          .getRepository(AdCampaign)
          .find({ where: { createdById: id } });
        if (myAds.length) {
          const myAdIds = myAds.map((a) => a.id);
          bump(
            'adPayments',
            (await tx.getRepository(AdPayment).delete({ adId: In(myAdIds) }))
              .affected,
          );
          bump(
            'paymentReceipts',
            (
              await tx
                .getRepository(PaymentReceipt)
                .delete({ kind: 'ad', adId: In(myAdIds) })
            ).affected,
          );
          // Tombstones keyed by the deleted creator id: they bind
          // if the same id is ever restored; a brand-new account is
          // a new identity the free-two rule cannot see (explicit
          // limit, not a silent reopen for surviving creators).
          {
            const auditRepo = tx.getRepository(AuditLog);
            for (const doomed of myAds) {
              if (mayConsumeFreeTwo(doomed))
                await auditRepo.save(
                  auditRepo.create(
                    freeTwoAuditRow(admin.id, doomed, 'ad.deleted'),
                  ),
                );
            }
          }
          bump(
            'adCampaigns',
            (await tx.getRepository(AdCampaign).delete({ createdById: id }))
              .affected,
          );
          bump(
            'notifications',
            firstCount(
              await tx.query(
                "SELECT COUNT(*) AS c FROM notifications WHERE data ->> 'adId' = ANY($1)",
                [myAdIds],
              ),
            ),
          );
          await tx.query(
            "DELETE FROM notifications WHERE data ->> 'adId' = ANY($1)",
            [myAdIds],
          );
        }
        // Courier record (his deliveries lose the link, history kept).
        // Fix round 4, G2: delete ALL courier rows for this user, not
        // just the first one found — the old findOne left orphans when
        // a user somehow held more than one courier record.
        const couriers = await tx
          .getRepository(Courier)
          .find({ where: { userId: id } });
        for (const courier of couriers) {
          bump(
            'deliveriesUnlinked',
            (
              await tx
                .getRepository(Delivery)
                .update(
                  { courierId: courier.id },
                  { courierId: null, courierAssignedAt: null },
                )
            ).affected,
          );
        }
        if (couriers.length)
          bump(
            'couriers',
            (await tx.getRepository(Courier).delete({ userId: id })).affected,
          );
        // Employee record + activity.
        // Fix round 4, G2: delete ALL employee rows for this user (the
        // old code used findOne + deleted one row, so a second employee
        // record for the same user survived as an orphan) and ALL of
        // their activity rows.
        const emps = await tx
          .getRepository(Employee)
          .find({ where: { userId: id } });
        if (emps.length) {
          bump(
            'employeeActivity',
            (
              await tx
                .getRepository(EmployeeActivity)
                .delete({ employeeId: In(emps.map((e) => e.id)) })
            ).affected,
          );
          bump(
            'employees',
            (await tx.getRepository(Employee).delete({ userId: id })).affected,
          );
        }
        bump(
          'vendorTeamMembers',
          (await tx.getRepository(VendorTeamMember).delete({ userId: id }))
            .affected,
        );
        // His support tickets (replies + internal notes go with them).
        const myTickets = await tx
          .getRepository(SupportTicket)
          .find({ where: { createdById: id } });
        for (const t of myTickets) {
          bump(
            'ticketReplies',
            (await tx.getRepository(TicketReply).delete({ ticketId: t.id }))
              .affected,
          );
          bump(
            'ticketInternalNotes',
            (
              await tx
                .getRepository(TicketInternalNote)
                .delete({ ticketId: t.id })
            ).affected,
          );
        }
        bump(
          'supportTickets',
          (await tx.getRepository(SupportTicket).delete({ createdById: id }))
            .affected,
        );
        // Fix round 14, B6 (note 39) — notifications that pointed at the
        // deleted tickets must not survive as orphans either.
        if (myTickets.length) {
          bump(
            'notifications',
            firstCount(
              await tx.query(
                "SELECT COUNT(*) AS c FROM notifications WHERE data ->> 'ticketId' = ANY($1)",
                [myTickets.map((t) => t.id)],
              ),
            ),
          );
          await tx.query(
            "DELETE FROM notifications WHERE data ->> 'ticketId' = ANY($1)",
            [myTickets.map((t) => t.id)],
          );
        }
        // Fix round 17 — notifications that pointed at the deleted orders
        // / bookings (e.g. the vendor's «new order» notice) would
        // otherwise open an empty page for their recipient.
        if (allOrderIds.length) {
          bump(
            'notifications',
            firstCount(
              await tx.query(
                "SELECT COUNT(*) AS c FROM notifications WHERE data ->> 'orderId' = ANY($1)",
                [allOrderIds],
              ),
            ),
          );
          await tx.query(
            "DELETE FROM notifications WHERE data ->> 'orderId' = ANY($1)",
            [allOrderIds],
          );
        }
        if (allBookingIds.length) {
          bump(
            'notifications',
            firstCount(
              await tx.query(
                "SELECT COUNT(*) AS c FROM notifications WHERE data ->> 'bookingId' = ANY($1)",
                [allBookingIds],
              ),
            ),
          );
          await tx.query(
            "DELETE FROM notifications WHERE data ->> 'bookingId' = ANY($1)",
            [allBookingIds],
          );
        }
        // Audit-followup-4 (W1) — same rule for his viewing requests:
        // a status/creation notice pointing at a deleted viewing row
        // would otherwise open an empty page for its recipient.
        if (allViewingIds.length) {
          bump(
            'notifications',
            firstCount(
              await tx.query(
                "SELECT COUNT(*) AS c FROM notifications WHERE data ->> 'viewingRequestId' = ANY($1)",
                [allViewingIds],
              ),
            ),
          );
          await tx.query(
            "DELETE FROM notifications WHERE data ->> 'viewingRequestId' = ANY($1)",
            [allViewingIds],
          );
        }
        // Unlink (do not delete) tickets/tasks assigned to him.
        // (QueryBuilder: a plain .update() set of { assigneeId: null }
        // is not assignable to the entity's string type.)
        await tx
          .getRepository(SupportTicket)
          .createQueryBuilder()
          .update()
          .set({ assigneeId: () => 'NULL' })
          .where('assigneeId = :id', { id })
          .execute();
        await tx
          .getRepository(CompanyTask)
          .createQueryBuilder()
          .update()
          .set({ assigneeId: () => 'NULL' })
          .where('assigneeId = :id', { id })
          .execute();
        // R35 (S11-D-14) — tasks he CREATED are kept (another assignee's
        // work) but the creator link is nulled so it never dangles at a
        // deleted user id. createdById is nullable since R35.
        bump(
          'companyTasksCreatorNulled',
          (
            await tx
              .getRepository(CompanyTask)
              .createQueryBuilder()
              .update()
              .set({ createdById: () => 'NULL' })
              .where('createdById = :id', { id })
              .execute()
          ).affected ?? 0,
        );
        // Gap 2026-12-17 — order chat messages orphaned when
        // their order (or their sender) was deleted.
        if (allOrderIds.length) {
          bump(
            'orderMessages',
            (
              await tx
                .getRepository(OrderMessage)
                .delete({ orderId: In(allOrderIds) })
            ).affected,
          );
        }
        bump(
          'orderMessages',
          (await tx.getRepository(OrderMessage).delete({ senderId: id }))
            .affected,
        );
        bump(
          'addresses',
          (await tx.getRepository(Address).delete({ userId: id })).affected,
        );
        bump(
          'notifications',
          (await tx.getRepository(Notification).delete({ userId: id }))
            .affected,
        );
        if (email)
          bump(
            'otpCodes',
            (await tx.getRepository(OtpCode).delete({ email })).affected,
          );
        if (phone)
          bump(
            'otpCodes',
            (await tx.getRepository(OtpCode).delete({ phone })).affected,
          );
        bump('users', (await tx.getRepository(User).delete({ id })).affected);
      });
      // W2 — post-commit restock hook: watchers of a sold-out product
      // whose stock this delete returned get their one notification
      // (products deleted with his own vendors resolve to no row and
      // no-op inside noteStockChange). Best-effort, never breaks the
      // delete that already committed.
      if (this.stockWatch) {
        for (const r of restocked) {
          try {
            await this.stockWatch.noteStockChange(
              r.id,
              r.oldStock,
              r.available,
            );
          } catch {
            /* best effort */
          }
        }
      }
      const actor = await this.users.findOne({ where: { id: admin.id } });
      await this.audit.save(
        this.audit.create({
          actorId: admin.id,
          actorName: actor?.fullName ?? null,
          action: 'user.deleted',
          resourceType: 'user',
          resourceId: id,
          resourceName: fullName,
          details: { fullName, email, role, counts },
        }),
      );
      return { deleted: true, userId: id, fullName, email, counts };
    } finally {
      // Fix round 22 (W2) — always release the registry entry, on
      // success AND on any refusal/error inside the transaction, so a
      // failed delete never blocks the next one.
      inflightUserDeletes.delete(id);
      await releasePlatformLock?.();
    }
  }

  /** R64 (D1-8) — حذف «شركة توصيل» بالاسم: لا يوجد كيان
   *  DeliveryCompany — الانتماء عمود nullable `Courier.company`
   *  (null = حرّ). الحذف = تصفير company لكل مسؤول يحمل هذا الاسم في
   *  معاملة واحدة فيصبحون أحرارًا (قابل للعكس بإعادة إسناد الشركة).
   *  الاسم يصل URL-encoded من المسار. التفاصيل تحمل الاسم + العدد فقط
   *  — لا هواتف مسؤولين أبدًا.
   *  Courier-affiliation billing (2026-12-08): the registered
   *  DeliveryCompany row with this name (if any) is deleted too, with
   *  its rate history and payment ledger — and the couriers' companyId
   *  link is cleared alongside the name, so no courier keeps pointing
   *  at a deleted company. */
  async deleteCourierCompany(company: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'couriers.delete');
    const name = (company ?? '').trim();
    if (!name) throw new NotFoundException('شركة التوصيل غير موجودة');
    const companyRows = await this.ds.getRepository(DeliveryCompany).find();
    const entity = companyRows.find(
      (c) => c.name.trim().toLowerCase() === name.toLowerCase(),
    );
    const all = await this.ds.getRepository(Courier).find();
    // P1-5: المطابقة بالـcompanyId أو الاسم بلا حساسية حالة —
    // من يحمل companyId بنص مختلف كان يفضل مشيرًا لشركة محذوفة،
    // وaffiliationSource ما كانش بيتصفّر.
    const mine = all.filter(
      (c) =>
        (entity && c.companyId === entity.id) ||
        (c.company ?? '').trim().toLowerCase() === name.toLowerCase(),
    );
    if (!mine.length && !entity)
      throw new NotFoundException('شركة التوصيل غير موجودة');
    if (entity) {
      // P1-5: سجل مال مدفوع أو توصيلات بلقطة الشركة أو شروط
      // اشتراك مستحقة = لا حذف (كان يمحو الدفعات نفسها). الشركة
      // تتوقف وسجلها يفضل؛ الحذف لهيكل بلا مال بس.
      const [paymentCount, snapshotCount] = await Promise.all([
        this.ds
          .getRepository(DeliveryCompanyPayment)
          .count({ where: { companyId: entity.id } }),
        this.ds
          .getRepository(Delivery)
          .count({ where: { companyIdSnapshot: entity.id } }),
      ]);
      const hasSubscriptionTerms =
        entity.revenueModel != null &&
        entity.revenueModel !== 'commission' &&
        Number(entity.subscriptionAmountMonthly) > 0;
      if (paymentCount > 0 || snapshotCount > 0 || hasSubscriptionTerms) {
        throw new ConflictException(
          'ماينفعش تمسح شركة توصيل عليها مستحقات أو سجل دفعات/توصيلات — سوّي مستحقاتها ووقّفها بدل الحذف عشان سجل المال يفضل',
        );
      }
    }
    const ids = mine.map((c) => c.id);
    await this.ds.transaction(async (tx) => {
      if (ids.length) {
        await tx
          .getRepository(Courier)
          .createQueryBuilder()
          .update()
          .set({
            company: () => 'NULL',
            companyId: () => 'NULL',
            affiliationSource: () => 'NULL',
          })
          .where('id IN (:...ids)', { ids })
          .execute();
      }
      if (entity) {
        await tx
          .getRepository(DeliveryCompanyRateHistory)
          .delete({ companyId: entity.id });
        // الدفعات لا تُحذف أبدًا — الحارس فوق يرفض لو فيه أي دفعة.
        await tx.getRepository(DeliveryCompany).remove(entity);
      }
    });
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: actor?.fullName ?? null,
        action: 'courier_company.deleted',
        resourceType: 'courier_company',
        resourceName: name,
        details: { company: name, count: mine.length },
      }),
    );
    return { deleted: true, company: name, count: mine.length };
  }

  // ---- delivery fees (fixed per place) ----
  async listFees() {
    const rows = await this.fees.find({ order: { placeName: 'ASC' } });
    // Admin/full reader keeps manual placeNameEn + stale marker
    // (public/checkout reads mask it in commerce).
    return fillRowsWithStaleMask(this.ds, 'delivery_fees', rows, true);
  }
  /** Fee/matrix writes are money config a delegate
   *  (admin.delivery_fees) may now exercise — every write leaves an
   *  audit row naming the actor, before/after included. Reuses the
   *  existing labelled `admin.config_changed` code (resourceType
   *  distinguishes delivery_fee / delivery_fee_matrix) so no new
   *  unlabelled audit code is minted. */
  private async auditFeeWrite(
    admin: AuthedUser,
    resourceType: string,
    resourceId: string,
    resourceName: string,
    details: Record<string, unknown>,
  ) {
    // DI always injects the audit repo in production (boot fails
    // without it); `?.` only keeps bare unit fakes that construct
    // the service by hand from crashing on the new row.
    await this.audit?.save(
      this.audit.create({
        actorId: admin.id,
        action: 'admin.config_changed',
        resourceType,
        resourceId,
        resourceName,
        details,
      }),
    );
  }
  private feeSnapshot(r: DeliveryFee | null | undefined) {
    return r
      ? {
          placeName: r.placeName,
          placeNameEn: r.placeNameEn ?? null,
          placeType: r.placeType,
          fee: Number(r.fee),
          isActive: r.isActive,
          zoneId: r.zoneId ?? null,
          etaMin: r.etaMin ?? null,
        }
      : null;
  }
  /** Fix round 32 (orders-deep, D5) — same-zone tier rows are ONE tier:
   *  the seed carries two z-city rows («داخل مدينة ديرب نجم» and
   *  «ديرب نجم») and the owner's zone UI edits the one named by the
   *  zone (zoneName('z-city') = «داخل مدينة ديرب نجم»), while quotes
   *  and orders for the plain city name match the OTHER row — so a fee
   *  the owner just raised stayed 15 on the confirmation dialog while
   *  the cart fee table showed 20. A fee write to any tier row now
   *  moves every row sharing its effective zone to the same fee, so
   *  the tier can never diverge again. Village rows carry no zone link
   *  (each village prices alone) and are never synced; legacy tier rows
   *  whose zoneId was never stamped match by their placeType-derived
   *  zone instead. */
  private async syncTierFee(row: DeliveryFee): Promise<void> {
    // P2-10: المزامنة بين صفوف الشريحة بس — صف قرية يحمل zoneId
    // (اتكتب صريحًا) كان يُعاد تسعيره صامتًا مع كل تعديل شريحة.
    if (!AdminService.TIER_PLACE_TYPES.includes(row.placeType)) return;
    const zone = row.zoneId ?? zoneIdFromPlaceType(row.placeType);
    if (!zone) return;
    const all = await this.fees.find();
    for (const p of all) {
      if (p.id === row.id) continue;
      if (!AdminService.TIER_PLACE_TYPES.includes(p.placeType)) continue;
      const pz = p.zoneId ?? zoneIdFromPlaceType(p.placeType);
      if (pz === zone && Number(p.fee) !== Number(row.fee)) {
        p.fee = row.fee;
        await this.fees.save(p);
      }
    }
  }
  /** P2-10: zoneId الصريح لازم منطقة معروفة، وصف القرية بلا رابط
   *  منطقة أصلًا (تسعيره باسمه) — أي قيمة غير كده 400 أو تصفير. */
  /** adv5 P2-5: one canonical place name (trim + collapse spaces)
   *  so «ديرب  نجم» and «ديرب نجم» are one row, not two prices. */
  private normalizePlaceName(name: string): string {
    return (name ?? '').trim().replace(/\s+/g, ' ');
  }
  private assertFeeZoneId(
    zoneId: string | null | undefined,
    placeType: string | null | undefined,
  ): string | null | undefined {
    if (zoneId === undefined) return undefined;
    if (zoneId === null || zoneId === '') return null;
    if (!(DELIVERY_ZONE_IDS as readonly string[]).includes(zoneId)) {
      throw new BadRequestException('منطقة التوصيل غير معروفة');
    }
    if (!AdminService.TIER_PLACE_TYPES.includes(placeType ?? '')) {
      // A village row has no zone link — an explicit zoneId used to
      // be silently dropped on create yet moved a tier on update.
      throw new BadRequestException(
        'صف القرية مالوش منطقة توصيل — شيل zoneId أو غيّر نوع المكان',
      );
    }
    // The zone is DERIVED from placeType; an explicit different
    // zoneId must say so, never silently win or vanish.
    const derived = zoneIdFromPlaceType(placeType);
    if (derived && derived !== zoneId) {
      throw new BadRequestException(
        'منطقة التوصيل مش مطابقة لنوع المكان — عدّل النوع أو المنطقة',
      );
    }
    return zoneId;
  }
  /** Fix round 14 (note 10): the per-village table is set by PLACE NAME
   *  — creating a row for a village that already has one UPDATES its fee
   *  instead of exploding on the unique index (the owner edits one
   *  village's price by posting the same name again). */
  async createFee(dto: DeliveryFeeDto, admin: AuthedUser) {
    // Authz/step-up BEFORE validation (stepup-coverage): a stale
    // session must get STEP_UP_REQUIRED, not a validation oracle.
    await this.assertOwner(admin, 'admin.delivery_fees');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // ADV5-GEO P2-9: direct service calls bypass the DTO pipe.
    dto.placeName = (dto.placeName ?? '').trim();
    if (!dto.placeName) throw new BadRequestException('اسم المكان مطلوب');
    if (!['center', 'near', 'far', 'hamlet', 'village'].includes(dto.placeType))
      throw new BadRequestException('نوع المكان غير معروف');
    assertMoneyCap(dto.fee, 'رسم التوصيل'); // R4-D462 decimal(10,2) ceiling
    if (dto.etaMin != null)
      assertNumericCap(dto.etaMin, 10080, 'وقت التوصيل المتوقع');
    // R35 (D-65) owner+step-up asserted at entry above.
    // R4-D461: negative fee rejected on create too (incl. the
    // same-place-name update path below), Arabic 400.
    assertMoneyNotNegative(dto.fee, 'رسم التوصيل');
    if (dto.etaMin !== undefined && dto.etaMin !== null)
      assertMoneyNotNegative(dto.etaMin, 'وقت التوصيل المتوقع');
    dto.placeName = this.normalizePlaceName(dto.placeName);
    if (!dto.placeName) throw new BadRequestException('اسم المكان إجباري');
    const existing = await this.fees.findOne({
      where: { placeName: dto.placeName },
    });
    // adv5 P2-5: zone validated against the EFFECTIVE type before
    // the same-name update path — a mismatched zoneId used to move
    // the tier through it.
    this.assertFeeZoneId(dto.zoneId, dto.placeType ?? existing?.placeType);
    if (existing) {
      const before = this.feeSnapshot(existing);
      existing.fee = dto.fee;
      // الإنجليزي: تعديل المالك الصريح يكسب، وغيابه يبقي المحفوظ،
      // والصف القديم بلا إنجليزي يتعبّى تلقائيًا أول حفظ.
      if (dto.placeNameEn !== undefined) {
        existing.placeNameEn =
          dto.placeNameEn?.trim() || autoPlaceNameEn(existing.placeName);
      } else if (!existing.placeNameEn) {
        existing.placeNameEn = autoPlaceNameEn(existing.placeName);
      }
      if (dto.placeType !== undefined) {
        existing.placeType = dto.placeType;
        // R35 (S12/F-D6): keep the explicit zone link in step with the type.
        existing.zoneId = zoneIdFromPlaceType(dto.placeType);
      }
      if (dto.isActive !== undefined) existing.isActive = dto.isActive;
      if (dto.zoneId !== undefined)
        existing.zoneId =
          this.assertFeeZoneId(
            dto.zoneId,
            dto.placeType ?? existing.placeType,
          ) ?? null;
      if (dto.etaMin !== undefined) existing.etaMin = dto.etaMin;
      const saved = await this.fees.save(existing);
      // Fix round 32 (D5): a tier fee write moves the whole tier.
      await this.syncTierFee(saved);
      // Zone-to-zone (2026-12-08): a tier-row edit is a city → zone
      // price edit — the (z-city → zone) matrix cell follows it.
      await this.syncTierToCityCell(saved);
      await this.auditFeeWrite(
        admin,
        'delivery_fee',
        saved.id,
        saved.placeName,
        {
          kind: 'delivery_fee.updated',
          before,
          after: this.feeSnapshot(saved),
        },
      );
      return saved;
    }
    const explicitZone = this.assertFeeZoneId(dto.zoneId, dto.placeType);
    const row = this.fees.create(dto);
    // أحمد 2026-12-15: يكتب المنطقة بالعربي بس، والإنجليزي يتولّد.
    row.placeNameEn = dto.placeNameEn?.trim() || autoPlaceNameEn(dto.placeName);
    // ADV5-GEO P2-9: an explicit zoneId wins; the type-derived
    // link is only the fallback (it used to silently overwrite).
    row.zoneId = explicitZone ?? zoneIdFromPlaceType(dto.placeType);
    const savedRow = await this.fees.save(row);
    // Fix round 32 (D5): a tier fee write moves the whole tier.
    await this.syncTierFee(savedRow);
    await this.syncTierToCityCell(savedRow);
    await this.auditFeeWrite(
      admin,
      'delivery_fee',
      savedRow.id,
      savedRow.placeName,
      {
        kind: 'delivery_fee.created',
        before: null,
        after: this.feeSnapshot(savedRow),
      },
    );
    return savedRow;
  }
  async updateFee(id: string, rawDto: UpdateDeliveryFeeDto, admin: AuthedUser) {
    // R35 (D-65) — see createFee.
    await this.assertOwner(admin, 'admin.delivery_fees');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R4-D460/D461: whitelist the writable columns (id/createdAt can
    // never be mass-assigned) and reject a negative fee Arabic 400.
    const dto = pickAllowed(rawDto, [
      'placeName',
      'placeNameEn',
      'placeType',
      'fee',
      'isActive',
      'zoneId',
      'etaMin',
    ]);
    if (dto.fee !== undefined) assertMoneyNotNegative(dto.fee, 'رسم التوصيل');
    if (dto.fee !== undefined) assertMoneyCap(dto.fee, 'رسم التوصيل'); // R4-D462 ceiling on update too
    if (dto.etaMin !== undefined && dto.etaMin !== null)
      assertMoneyNotNegative(dto.etaMin, 'وقت التوصيل المتوقع');
    if (dto.etaMin !== undefined && dto.etaMin !== null)
      assertNumericCap(dto.etaMin, 10080, 'وقت التوصيل المتوقع');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id))
      throw new NotFoundException('رسوم التوصيل غير موجودة');
    const f = await this.fees.findOne({ where: { id } });
    if (!f) throw new NotFoundException('رسوم التوصيل غير موجودة');
    if (dto.placeName !== undefined) {
      dto.placeName = this.normalizePlaceName(dto.placeName);
      if (!dto.placeName) throw new BadRequestException('اسم المكان إجباري');
      const clash = await this.fees.findOne({
        where: { placeName: dto.placeName },
      });
      if (clash && clash.id !== f.id)
        throw new ConflictException(
          `في صف رسوم باسم «${dto.placeName}» أصلًا — عدّله هو بدل التكرار`,
        );
    }
    const before = this.feeSnapshot(f);
    if (dto.placeName !== undefined) {
      dto.placeName = dto.placeName.trim();
      if (!dto.placeName) throw new BadRequestException('اسم المكان مطلوب');
      // ADV5-GEO P2-9: renaming onto an existing place collided
      // with the unique index as a bare 500.
      if (dto.placeName !== f.placeName) {
        const clash = await this.fees.findOne({
          where: { placeName: dto.placeName },
        });
        if (clash && clash.id !== f.id) {
          throw new ConflictException(
            'فيه مكان بنفس الاسم أصلًا — عدّل سعره من صفه بدل إعادة التسمية',
          );
        }
      }
    }
    if (
      dto.placeType !== undefined &&
      !['center', 'near', 'far', 'hamlet', 'village'].includes(dto.placeType)
    )
      throw new BadRequestException('نوع المكان غير معروف');
    const nameChanged =
      dto.placeName !== undefined && dto.placeName !== f.placeName;
    if (dto.zoneId !== undefined) {
      dto.zoneId =
        this.assertFeeZoneId(dto.zoneId, dto.placeType ?? f.placeType) ?? null;
    }
    Object.assign(f, dto);
    // الإنجليزي يتبع العربي: تعديل صريح يكسب، تغيير العربي بلا
    // إنجليزي يعيد التوليد، ومسح الإنجليزي يعيد توليده — وتعديل
    // السعر وحده لا يمسّ إنجليزي عدّله المالك.
    if (dto.placeNameEn !== undefined) {
      f.placeNameEn = dto.placeNameEn?.trim() || autoPlaceNameEn(f.placeName);
    } else if (nameChanged || !f.placeNameEn) {
      f.placeNameEn = autoPlaceNameEn(f.placeName);
    }
    // R35 (S12/F-D6): a type change re-derives the zone link —
    // unless the caller sent an explicit zoneId in the same patch
    // (ADV5-GEO P2-9: explicit wins, derivation is the fallback).
    if (dto.placeType !== undefined && dto.zoneId === undefined)
      f.zoneId = zoneIdFromPlaceType(dto.placeType);
    const savedFee = await this.fees.save(f);
    // Fix round 32 (D5): a tier fee write moves the whole tier — the
    // owner's zone edit must reach every same-zone row, or quotes for
    // the plain city name keep the stale fee.
    if (dto.fee !== undefined) await this.syncTierFee(savedFee);
    // Zone-to-zone (2026-12-08): see createFee — a tier-row edit moves
    // the (z-city → zone) matrix cell with it.
    await this.syncTierToCityCell(savedFee);
    await this.auditFeeWrite(
      admin,
      'delivery_fee',
      savedFee.id,
      savedFee.placeName,
      {
        kind: 'delivery_fee.updated',
        before,
        after: this.feeSnapshot(savedFee),
      },
    );
    return savedFee;
  }
  async deleteFee(id: string, admin: AuthedUser) {
    // R35 (D-65) — see createFee.
    await this.assertOwner(admin, 'admin.delivery_fees');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id))
      throw new NotFoundException('رسوم التوصيل غير موجودة');
    const f = await this.fees.findOne({ where: { id } });
    if (!f) throw new NotFoundException('رسوم التوصيل غير موجودة');
    const before = this.feeSnapshot(f);
    await this.fees.remove(f);
    await this.auditFeeWrite(admin, 'delivery_fee', f.id, f.placeName, {
      kind: 'delivery_fee.deleted',
      before,
      after: null,
    });
    return { deleted: true };
  }

  // ---- zone-to-zone delivery fee matrix (2026-12-08) ----
  private matrixRepo() {
    return this.ds.getRepository(DeliveryFeeMatrix);
  }
  listMatrix() {
    return this.matrixRepo().find({
      order: { originZoneId: 'ASC', destinationZoneId: 'ASC' },
    });
  }
  /** The four place types that ARE tier rows (a tier row's meaning is
   *  «the fee from the city to this zone» — a per-village row is a
   *  place of its own, never a tier). */
  private static readonly TIER_PLACE_TYPES = [
    'center',
    'near',
    'far',
    'hamlet',
  ];
  /** Keep the (z-city → zone) matrix cell and the tier row for that
   *  zone ONE number (S3 single-source-of-truth): writing either one
   *  writes both. Called after a tier-row save (zones UI) and after a
   *  city-row cell save (matrix editor). A missing tier row (deleted
   *  by the owner) is simply skipped — the cell stays the price. */
  // مزامنة رسم الشريحة مع خلية (المدينة → المنطقة) — رقم واحد في المكانين.
  private async syncCityCellToTier(
    destZoneId: string,
    fee: number,
  ): Promise<void> {
    const rows = await this.fees.find({
      where: { zoneId: destZoneId, isActive: true },
    });
    for (const r of rows) {
      if (!AdminService.TIER_PLACE_TYPES.includes(r.placeType)) continue;
      if (Number(r.fee) === Number(fee)) continue;
      r.fee = fee;
      await this.fees.save(r);
    }
  }
  private async syncTierToCityCell(row: DeliveryFee): Promise<void> {
    if (!AdminService.TIER_PLACE_TYPES.includes(row.placeType)) return;
    const destZoneId = row.zoneId ?? zoneIdFromPlaceType(row.placeType);
    if (!destZoneId) return;
    const repo = this.matrixRepo();
    const existing = await repo.findOne({
      where: { originZoneId: 'z-city', destinationZoneId: destZoneId },
    });
    if (existing) {
      if (Number(existing.fee) !== Number(row.fee)) {
        existing.fee = Number(row.fee);
        await repo.save(existing);
      }
    } else {
      await repo.save(
        repo.create({
          originZoneId: 'z-city',
          destinationZoneId: destZoneId,
          fee: Number(row.fee),
        }),
      );
    }
  }
  /** Upsert one matrix cell (owner or admin.delivery_fees delegate).
   *  An explicit cell always wins
   *  over the fallback chain; deleting a cell (DELETE below) returns
   *  the pair to the fallback. Writing a city-row cell also writes the
   *  tier row for that zone (see syncCityCellToTier) — one number. */
  // حفظ خلية مصفوفة (إنشاء أو تحديث) — للمالك فقط.
  async setMatrixCell(dto: DeliveryFeeMatrixDto, admin: AuthedUser) {
    await this.assertOwner(admin, 'admin.delivery_fees');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    if (
      !DELIVERY_ZONE_IDS.includes(dto.originZoneId as never) ||
      !DELIVERY_ZONE_IDS.includes(dto.destinationZoneId as never)
    ) {
      throw new BadRequestException(
        'منطقة الانطلاق ومنطقة الوصول لازم تكونا من المناطق المعروفة',
      );
    }
    if (
      typeof dto.fee !== 'number' ||
      !Number.isFinite(dto.fee) ||
      dto.fee < 0
    ) {
      throw new BadRequestException('الرسوم لازم تكون رقم صفر أو أكتر');
    }
    assertMoneyCap(dto.fee, 'رسم التوصيل'); // R4-D462
    const repo = this.matrixRepo();
    const existing = await repo.findOne({
      where: {
        originZoneId: dto.originZoneId,
        destinationZoneId: dto.destinationZoneId,
      },
    });
    const before = existing
      ? {
          originZoneId: existing.originZoneId,
          destinationZoneId: existing.destinationZoneId,
          fee: Number(existing.fee),
          isActive: existing.isActive,
        }
      : null;
    const saved = existing
      ? await repo.save(
          Object.assign(existing, { fee: dto.fee, isActive: true }),
        )
      : await repo.save(repo.create({ ...dto, isActive: true }));
    if (dto.originZoneId === 'z-city')
      await this.syncCityCellToTier(dto.destinationZoneId, dto.fee);
    await this.auditFeeWrite(
      admin,
      'delivery_fee_matrix',
      saved.id,
      `${dto.originZoneId}->${dto.destinationZoneId}`,
      {
        kind: before
          ? 'delivery_fee_matrix.updated'
          : 'delivery_fee_matrix.created',
        before,
        after: {
          originZoneId: saved.originZoneId,
          destinationZoneId: saved.destinationZoneId,
          fee: Number(saved.fee),
          isActive: saved.isActive,
        },
      },
    );
    return saved;
  }
  /** Delete one matrix cell (owner or admin.delivery_fees delegate):
   *  the pair returns to the
   *  fallback chain (same-zone rate / reverse pair / city → destination
   *  fee) — never to a silent 0. */
  // حذف خلية مصفوفة — يعود الزوج للقاعدة الاحتياطية.
  async deleteMatrixCell(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'admin.delivery_fees');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id))
      throw new NotFoundException('خلية مصفوفة رسوم التوصيل غير موجودة');
    const repo = this.matrixRepo();
    const cell = await repo.findOne({ where: { id } });
    if (!cell)
      throw new NotFoundException('خلية مصفوفة رسوم التوصيل غير موجودة');
    const before = {
      originZoneId: cell.originZoneId,
      destinationZoneId: cell.destinationZoneId,
      fee: Number(cell.fee),
      isActive: cell.isActive,
    };
    await repo.remove(cell);
    await this.auditFeeWrite(
      admin,
      'delivery_fee_matrix',
      cell.id,
      `${cell.originZoneId}->${cell.destinationZoneId}`,
      {
        kind: 'delivery_fee_matrix.deleted',
        before,
        after: null,
      },
    );
    return { deleted: true };
  }

  // ---- app config (owner-changeable settings) ----
  /** ADM-042 session policy (display only): the EFFECTIVE policy from
   *  env — Ahmed's rule is continuous login, so idle/cap default to
   *  0 = disabled/unset for every role including the owner. This
   *  endpoint only reports; nothing here can enable a cap. */
  sessionPolicy() {
    const days = (ms: number) => (ms > 0 ? Math.round(ms / 86400000) : 0);
    return {
      accessTokenTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
      stepUpFreshMinutes: Math.round(STEP_UP_FRESH_MS / 60000),
      idleDaysAdmin: days(refreshIdleMs('admin')),
      idleDaysCustomer: days(refreshIdleMs('customer')),
      absoluteCapDaysAdmin: days(absoluteSessionCapMs('admin')),
      absoluteCapDaysCustomer: days(absoluteSessionCapMs('customer')),
      continuousLogin:
        refreshIdleMs('admin') === 0 &&
        refreshIdleMs('customer') === 0 &&
        absoluteSessionCapMs('admin') === 0 &&
        absoluteSessionCapMs('customer') === 0,
    };
  }

  /** ADM-040 broadcast: one bell row per active account in the
   *  audience (primary role; 'all' = customers+vendors+couriers,
   *  never admin accounts), best-effort push, audit-logged with the
   *  recipient count. Frozen-vendor suppression does not apply: an
   *  owner announcement is platform news, not activity traffic. */
  async broadcast(dto: BroadcastDto, admin: AuthedUser) {
    const titleAr = String(dto.titleAr ?? '').trim();
    const bodyAr = String(dto.bodyAr ?? '').trim();
    if (!titleAr || !bodyAr)
      throw new BadRequestException('اكتب عنوان الإعلان ونصه الأول');
    // D24-01: object-literal lookup inherits Object.prototype, so
    // '__proto__'/'constructor'/'toString' resolved truthy and
    // slipped past fail-closed. Whitelist by equality only; an
    // unknown audience is a 400 before any query/send.
    const audienceRole =
      dto.audience === 'customers'
        ? 'customer'
        : dto.audience === 'vendors'
          ? 'vendor'
          : dto.audience === 'couriers'
            ? 'courier'
            : null;
    const roles = (
      dto.audience === 'all'
        ? ['customer', 'vendor', 'courier']
        : [audienceRole]
    ).filter(Boolean);
    if (!roles.length)
      throw new BadRequestException(
        'حدّد الجمهور: الكل أو العملاء أو أصحاب الأنشطة أو مسؤولو التوصيل',
      );
    // Notify-extra P2-1: idempotency + cooldown + paging. The key
    // rides in every bell row's data.broadcastKey. An explicit key
    // (one per compose/confirm in the UI) resumes a partial send:
    // recipients who already have a row for the key are skipped, so
    // a double-click/retry never duplicates bell or push. Without
    // a key, the content hash is the key and an identical broadcast
    // inside 10 minutes is refused as a duplicate (cooldown).
    const explicitKey = String(dto.idempotencyKey ?? '').trim();
    const broadcastKey = explicitKey
      ? `bc-${crypto.createHash('sha256').update(explicitKey).digest('hex').slice(0, 32)}`
      : `bc-${crypto
          .createHash('sha256')
          .update(`${dto.audience}\n${titleAr}\n${bodyAr}`)
          .digest('hex')
          .slice(0, 32)}`;
    const repo = this.ds.getRepository(Notification);
    // V4 (2026-12-23): content fingerprint bound to the explicit
    // key. Computed over the CLEANED title/body (what bell rows
    // actually store) + audience, and stamped into every new row's
    // data, so reusing the same explicit key for DIFFERENT content
    // is an explicit 409 below instead of a silent suppression (or
    // a partial send of the new content to whoever was missing).
    const probe = prepareNotification(
      admin.id,
      'broadcast',
      titleAr,
      bodyAr,
      {},
    );
    const broadcastFingerprint = crypto
      .createHash('sha256')
      .update(`${dto.audience}\n${probe.titleAr}\n${probe.bodyAr}`)
      .digest('hex')
      .slice(0, 32);
    const already = new Set<string>();
    if (typeof this.ds.query === 'function') {
      try {
        if (explicitKey) {
          const rows = await this.ds.query<
            Array<{
              userId: string;
              titleAr?: string;
              bodyAr?: string;
              fingerprint?: string | null;
              audience?: string | null;
            }>
          >(
            `SELECT "userId", "titleAr", "bodyAr",
                    data->>'broadcastFingerprint' AS fingerprint,
                    data->>'audience' AS audience
               FROM notifications
              WHERE type = 'broadcast' AND data->>'broadcastKey' = $1`,
            [broadcastKey],
          );
          // V4: any prior row for this key whose fingerprint (new
          // rows) or stored title/body/audience (legacy rows with
          // no fingerprint) disagrees with this content means the
          // key was reused for a different announcement — refuse
          // loudly BEFORE sending anything. A row carrying neither
          // fingerprint nor title cannot prove a mismatch and does
          // not block a legitimate resume.
          const mismatch = rows.some((r) =>
            r.fingerprint
              ? r.fingerprint !== broadcastFingerprint
              : r.titleAr != null &&
                (r.titleAr !== probe.titleAr ||
                  r.bodyAr !== probe.bodyAr ||
                  (r.audience != null && r.audience !== dto.audience)),
          );
          if (mismatch)
            throw new ConflictException(
              'مفتاح الإعلان ده مستخدم أصلًا لإعلان بمحتوى مختلف — ابدأ إعلان جديد بمفتاح جديد',
            );
          for (const r of rows) already.add(String(r.userId));
        } else {
          const rows = await this.ds.query<unknown[]>(
            `SELECT 1 FROM notifications
              WHERE type = 'broadcast' AND data->>'broadcastKey' = $1
                AND "createdAt" > now() - interval '10 minutes' LIMIT 1`,
            [broadcastKey],
          );
          if (rows.length) {
            return {
              sent: 0,
              audience: dto.audience,
              duplicate: true,
              broadcastKey,
            };
          }
        }
      } catch (e) {
        // V4: the content-mismatch 409 is a verdict, not a read
        // failure — never mask it as a retryable 503.
        if (e instanceof ConflictException) throw e;
        // Coverage-mail P2-6: dedupe read failure fails CLOSED —
        // a duplicate broadcast to everyone is worse than a retry.
        throw new ServiceUnavailableException(
          'تعذّر التحقق من عدم تكرار الإعلان — حاول مرة أخرى بعد شوية',
        );
      }
      // Distinct-content rate limit: max 5 broadcasts/hour and
      // 20/day platform-wide (counted from audit rows), so a
      // delegated admin.config cannot flood every bell/push.
      try {
        const recent = await this.ds.query<Array<{ h: string; d: string }>>(
          `SELECT
             count(*) FILTER (WHERE "createdAt" > now() - interval '1 hour') AS h,
             count(*) FILTER (WHERE "createdAt" > now() - interval '1 day') AS d
           FROM audit_log
           WHERE action = 'admin.broadcast'
             AND "createdAt" > now() - interval '1 day'`,
          [],
        );
        if (Number(recent[0]?.h ?? 0) >= 5 || Number(recent[0]?.d ?? 0) >= 20) {
          throw new HttpException(
            'وصلت لحد الإعلانات المسموح (5 في الساعة / 20 في اليوم) — استنى شوية',
            429,
          );
        }
      } catch (e) {
        if (e instanceof HttpException) throw e;
        throw new ServiceUnavailableException(
          'تعذّر التحقق من حد الإعلانات — حاول مرة أخرى بعد شوية',
        );
      }
    } else {
      // V12 (2026-12-23): no ds.query means no dedupe/cooldown/
      // rate-limit truth — fail CLOSED with a loud log instead of
      // the old silent legacy send to the whole audience.
      // Production DataSource always has query; a missing one is a
      // wiring defect, never a reason to broadcast unchecked.
      console.error(
        '[admin] broadcast refused: ds.query unavailable (fail-closed)',
      );
      throw new ServiceUnavailableException(
        'تعذّر التحقق من عدم تكرار الإعلان — حاول مرة أخرى بعد شوية',
      );
    }
    // Paged recipients (500/page, stable id order): the whole
    // audience is never loaded into memory at once, and each page's
    // bell rows + pushes complete before the next page loads.
    const PAGE = 500;
    let sent = 0;
    // V1 (2026-12-23): one bell + one push per recipient per call,
    // even if the audience query returns a user twice inside one
    // page (join fan-out) or across overlapping pages. `seen`
    // starts from the already-sent set and grows with every fresh
    // recipient; `already` itself stays untouched for the audit /
    // duplicate reporting below.
    const seen = new Set(already);
    for (let skip = 0; ; skip += PAGE) {
      const recipients = await this.users.find({
        where: roles.map((role) => ({
          role: role as User['role'],
          status: 'active',
        })),
        select: { id: true },
        order: { id: 'ASC' },
        skip,
        take: PAGE,
      });
      const fresh = recipients.filter((u) => {
        const id = String(u.id);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      if (fresh.length) {
        const rows = fresh.map((u) => {
          const prep = prepareNotification(u.id, 'broadcast', titleAr, bodyAr, {
            senderName: 'مالك المنصة',
            audience: dto.audience,
            broadcastKey,
            broadcastFingerprint,
          });
          return repo.create({
            userId: u.id,
            type: 'broadcast',
            titleAr: prep.titleAr,
            bodyAr: prep.bodyAr,
            data: prep.data,
          });
        });
        await repo.save(rows);
        sent += fresh.length;
        // Best-effort push in small parallel chunks; a push failure
        // never fails the broadcast (the bell row is the record).
        // Same tag per broadcast: a resumed send replaces, never
        // stacks, on the device.
        for (let i = 0; i < fresh.length; i += 50) {
          await Promise.all(
            fresh.slice(i, i + 50).map((u) =>
              this.push
                .sendToUser(
                  u.id,
                  {
                    // Cleaned copy (prepareNotification), not raw.
                    title: prepareNotification(
                      u.id,
                      'broadcast',
                      titleAr,
                      bodyAr,
                    ).titleAr,
                    body: prepareNotification(
                      u.id,
                      'broadcast',
                      titleAr,
                      bodyAr,
                    ).bodyAr,
                    tag: broadcastKey,
                  },
                  // Broadcast announcements are not utility
                  // transactions — never WhatsApp (Meta policy +
                  // cost); bell + push only, disclosed in UI.
                  { skipWhatsapp: true },
                )
                .catch(() => undefined),
            ),
          );
        }
      }
      if (recipients.length < PAGE) break;
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'admin.broadcast',
        resourceType: 'notification',
        details: {
          audience: dto.audience,
          recipients: sent,
          alreadySent: already.size,
          broadcastKey,
          broadcastFingerprint,
          titleAr,
        },
      }),
    );
    return {
      sent,
      audience: dto.audience,
      duplicate: sent === 0 && already.size > 0,
      broadcastKey,
    };
  }

  /** ADM-040 preview count: how many active accounts an audience
   *  holds right now, so the owner sees the reach before sending. */
  async broadcastAudienceCount(audience: string) {
    const audienceRole =
      audience === 'customers'
        ? 'customer'
        : audience === 'vendors'
          ? 'vendor'
          : audience === 'couriers'
            ? 'courier'
            : null;
    const roles = (
      audience === 'all' ? ['customer', 'vendor', 'courier'] : [audienceRole]
    ).filter(Boolean);
    if (!roles.length)
      throw new BadRequestException(
        'حدّد الجمهور: الكل أو العملاء أو أصحاب الأنشطة أو مسؤولو التوصيل',
      );
    const count = await this.users.count({
      where: roles.map((role) => ({
        role: role as User['role'],
        status: 'active',
      })),
    });
    return { audience, count };
  }

  async listConfig(admin?: AuthedUser) {
    const rows = await this.config.find();
    // adv-extra-admin P2-1: غير مالك المنصة (مفوَّض admin.config أو
    // أدمن تاني) لا يرى صفوف المفاتيح المحصورة بالمالك أصلًا،
    // وقائمة جمهور الولاء المحدد (audienceIds) تُقنَّع له.
    const actor = admin?.id
      ? await this.users.findOne({ where: { id: admin.id } })
      : null;
    const owner = isPlatformOwnerRow(actor);
    return rows
      .filter((r) => owner || !isOwnerOnlyConfigKey(r.key))
      .map((r) => {
        let value = maskConfigSecrets(r.value);
        if (
          !owner &&
          r.key === 'loyalty' &&
          value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          Array.isArray((value as Record<string, unknown>).audienceIds)
        ) {
          value = {
            ...(value as Record<string, unknown>),
            audienceIds: CONFIG_SECRET_MASK,
          };
        }
        // B04 ADM-026: secrets never displayed — mask secret-shaped fields.
        return { ...r, value };
      });
  }
  async setConfig(dto: ConfigDto, admin: AuthedUser) {
    // Owner control (Ahmed 2026-12-15): app config is delegable —
    // the owner, or a platform employee he granted `admin.config`
    // explicitly (assertOwnerOrGranted re-checks the DB/effective
    // set, toggle veto included; a vendor-scoped holder's admin.*
    // code is not exercisable). Step-up + audit row below stay.
    // Granting permissions itself stays owner-only
    // (assertGrantOwnerOnly, 2026-12-11 rule) — untouched here.
    await this.assertOwner(admin, 'admin.config');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // Owner options registry is written only through its own audited
    // endpoint — never as a raw config blob.
    if (dto.key === OWNER_OPTIONS_KEY) {
      throw new BadRequestException(
        'خيارات المالك بتتعدّل من قسم «خيارات المالك» بس',
      );
    }
    // Legacy timed-options registry was removed in unification
    // (option_toggles is the one timed-toggle engine); its old
    // AppConfig key must never be resurrected via generic config.
    if (dto.key === 'timed_option_overrides') {
      throw new ForbiddenException(
        'الخيارات المؤقتة بتتعدّل من قسم «الخيارات المؤقتة» بس',
      );
    }
    // adv-extra-admin P2-1: مفاتيح المالك وحدها لا تُكتب من الإعداد
    // العام بيد مفوَّض/أدمن تاني (hosting.* وcommission delegate
    // كانت قابلة للكتابة العامة رغم حصر أسطحها).
    if (isOwnerOnlyConfigKey(dto.key)) {
      const actor = await this.users.findOne({ where: { id: admin.id } });
      if (!isPlatformOwnerRow(actor)) {
        throw new ForbiddenException(
          'الإعداد ده لمالك المنصة بس — بيتعدّل من قسمه المخصص',
        );
      }
    }
    const existing = await this.config.findOne({ where: { key: dto.key } });
    // B04 ADM-026: concurrent edit — stale editor gets 409 + current
    // (masked) value so the UI can show a draft diff, never silent overwrite.
    if (
      dto.expectedUpdatedAt &&
      existing &&
      new Date(dto.expectedUpdatedAt).getTime() !==
        new Date(existing.updatedAt).getTime()
    ) {
      throw new ConflictException(
        'الإعداد ده اتعدّل من حد تاني وانت بتعدّل — راجع الفرق قبل الحفظ. القيمة الحالية: ' +
          JSON.stringify(maskConfigSecrets(existing.value)),
      );
    }
    // Masked secret round-trip keeps the stored secret.
    if (
      existing &&
      dto.value &&
      typeof dto.value === 'object' &&
      !Array.isArray(dto.value) &&
      existing.value &&
      typeof existing.value === 'object' &&
      !Array.isArray(existing.value)
    ) {
      const incoming = { ...(dto.value as Record<string, unknown>) };
      const stored = existing.value as Record<string, unknown>;
      for (const k of Object.keys(incoming)) {
        if (incoming[k] === CONFIG_SECRET_MASK && typeof stored[k] === 'string')
          incoming[k] = stored[k];
      }
      dto = { ...dto, value: incoming };
    }
    this.validateConfigValue(dto.key, dto.value);
    const saved = existing
      ? await this.config.save(Object.assign(existing, { value: dto.value }))
      : await this.config.save(this.config.create(dto));
    // F21 (role-audit): news_visible and the news category's isActive
    // are ONE key — writing the config must move the category too.
    // (The reverse direction lives in CatalogService.updateCategory.)
    const newsVisible: unknown =
      dto.value && typeof dto.value === 'object'
        ? (dto.value as Record<string, unknown>).visible
        : undefined;
    if (dto.key === 'news_visible' && typeof newsVisible === 'boolean') {
      const news = await this.categories.findOne({ where: { slug: 'news' } });
      if (news && news.isActive !== newsVisible) {
        news.isActive = newsVisible;
        await this.categories.save(news);
      }
      await syncNewsSectionBase(this.config, newsVisible, admin.id);
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'admin.config_changed',
        resourceType: 'app_config',
        resourceId: saved.id,
        resourceName: dto.key,
        details: {
          key: dto.key,
          before: maskConfigSecrets(existing?.value ?? null),
          after: maskConfigSecrets(dto.value),
        },
      }),
    );
    return { ...saved, value: maskConfigSecrets(saved.value) };
  }

  // ---- timed option toggles (Ahmed 2026-12-15) ----
  /** Every option is the owner's to enable, disable, enable for a
   *  duration or disable for a duration (auto-revert on expiry),
   *  at global / vendor / user / employee scope — hierarchy
   *  global > vendor > employee/user, veto semantics
   *  (option-toggles.ts). Writes are delegable like app config
   *  (owner or explicit admin.config grant via assertOwner,
   *  Tier-1 step-up, audit row in the toggle store); the guard
   *  enforces the result on every request.
   *  Vendor/employee scope keys stay team-grantable codes only —
   *  even the owner cannot mint an admin.* team grant through a
   *  toggle (that path is a custom role, deliberately). */
  private assertToggleKeyAllowed(
    optionKey: string | undefined,
    scope: string | undefined,
  ): void {
    if (
      !optionKey ||
      optionKey === '*' ||
      (!KNOWN_OPTION_KEYS.has(optionKey) && !isGrantablePermission(optionKey))
    ) {
      throw new BadRequestException(
        `الخيار «${optionKey}» مش كود صلاحية معروف في المنصة`,
      );
    }
    if (
      (scope === 'vendor' || scope === 'employee') &&
      !TEAM_GRANTABLE_PERMISSIONS.has(optionKey)
    ) {
      throw new BadRequestException(
        `الخيار «${optionKey}» مش من صلاحيات جانب التاجر — ما يتظبطش على مستوى نشاط/موظف`,
      );
    }
  }
  async listOptionToggles(
    admin: AuthedUser,
    q: {
      scope?: string;
      vendorId?: string;
      userId?: string;
      optionKey?: string;
    },
  ) {
    await this.assertOwner(admin, 'admin.config');
    try {
      return await listOptionToggles(this.ds, q);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
  async setOptionToggle(dto: OptionToggleDto, admin: AuthedUser) {
    // Owner control (Ahmed 2026-12-15): set/clear delegable via
    // admin.config (owner or explicit grant). Step-up stays, and
    // the toggle store writes the option_toggle.set audit row.
    // This is exercising a granted power, not granting permissions
    // to platform employees — that stays owner-only
    // (assertGrantOwnerOnly, 2026-12-11 rule).
    await this.assertOwner(admin, 'admin.config');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null);
    this.assertToggleKeyAllowed(dto.optionKey?.trim(), dto.scope);
    // adv-extra-admin P2-3 (2026-12-21): التفعيل على نطاق
    // vendor/employee منح فعلي لصلاحية فريق (option-toggles.ts)،
    // ومنح صلاحيات فريق نشاط لصاحب النشاط وحده — مفوَّض
    // admin.config كان يمنح نفسه/متواطئًا أكوادًا حساسة على نشاط
    // لا يملكه. التفعيل على النطاقين تنفيذ مالك المنصة وحده؛
    // التعطيل (فيتو) والنطاق العام/المستخدم يبقيان للمفوَّض.
    if (
      dto.enabled === true &&
      (dto.scope === 'vendor' || dto.scope === 'employee')
    ) {
      await assertPlatformOwnerOnly(this.ds, admin);
    }
    try {
      return await setOptionToggle(this.ds, {
        optionKey: dto.optionKey,
        scope: dto.scope,
        vendorId: dto.vendorId ?? null,
        userId: dto.userId ?? null,
        enabled: dto.enabled,
        durationMinutes: dto.durationMinutes ?? undefined,
        expiresAt: dto.expiresAt ?? undefined,
        actorId: admin.id,
      });
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }
  async clearOptionToggle(
    q: {
      optionKey?: string;
      scope?: string;
      vendorId?: string;
      userId?: string;
    },
    admin: AuthedUser,
  ) {
    // Delegable via admin.config like set (see above); step-up
    // stays, toggle store writes the option_toggle.clear audit row.
    await this.assertOwner(admin, 'admin.config');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null);
    this.assertToggleKeyAllowed(q.optionKey?.trim(), q.scope);
    try {
      return await clearOptionToggle(this.ds, {
        optionKey: q.optionKey,
        scope: q.scope,
        vendorId: q.vendorId ?? null,
        userId: q.userId ?? null,
        actorId: admin.id,
      });
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
  }

  /** R35 (S12-D-03/D-04/D-05) — shape validation for the structured
   *  owner settings that the frontend round-trips through /admin/config.
   *  A corrupt value here would break every boot (public-settings) or
   *  every report (global commission), so bad shapes are rejected 400
   *  instead of stored. Unknown keys keep the old behaviour (any
   *  object value) — city.*, table_deposit, news_visible are
   *  unaffected. S3: `default_delivery_fee` is validated too ({fee}
   *  number >= 0) — it prices every unmatched place. */
  private validateConfigValue(key: string, value: unknown): void {
    const bad = (msg: string): never => {
      throw new BadRequestException(`إعداد غير صحيح (${key}): ${msg}`);
    };
    const asObj = (v: unknown, what: string): Record<string, unknown> => {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) bad(what);
      return v as Record<string, unknown>;
    };
    const numIn = (v: unknown, min: number, max: number) =>
      typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
    if (key === 'commission_global' || key === 'global_commission_rate') {
      const o = asObj(value, 'النسبة لازم تكون رقمًا من 0 لـ100');
      if (!numIn(o.percent, 0, 100)) bad('النسبة لازم تكون رقمًا من 0 لـ100');
    } else if (key === 'default_delivery_fee') {
      // S3 (2026-12-07) — the owner-set default delivery fee ({fee}):
      // the value every unmatched place quotes, so a corrupt row
      // (string, negative, missing fee) is rejected 400 instead of
      // stored and pricing quotes NaN. 0 is a real price (free
      // delivery for unmatched places); the ceiling is a sanity cap.
      const o = asObj(value, 'الرسوم لازم تكون رقمًا صفر أو أكتر');
      if (!numIn(o.fee, 0, 1e6)) bad('الرسوم لازم تكون رقمًا صفر أو أكتر');
    } else if (key === 'same_zone_delivery_fee') {
      // Zone-to-zone (2026-12-08) — the owner-set same-zone fee
      // ({fee}): what a vendor charges delivering inside his own zone
      // when no matrix cell prices that pair. Same shape rules as
      // default_delivery_fee; 0 is a real price (free same-zone
      // delivery); the ceiling is a sanity cap.
      const o = asObj(value, 'الرسوم لازم تكون رقمًا صفر أو أكتر');
      if (!numIn(o.fee, 0, 1e6)) bad('الرسوم لازم تكون رقمًا صفر أو أكتر');
    } else if (key === 'subscription_grace_days') {
      // Owner-configurable subscription grace period (2026-12-08):
      // days after the 1st before a vendor owing only the current
      // month is suspended. 0 = suspend from day 1; 60 = effectively
      // never on the current month alone. Integer 0..60; a missing
      // row means the 7-day default, so only the shape is validated.
      const o = asObj(value, 'الأيام لازم تكون عددًا صحيحًا من 0 لـ60');
      if (
        !Number.isInteger(o.days) ||
        (o.days as number) < 0 ||
        (o.days as number) > 60
      )
        bad('الأيام لازم تكون عددًا صحيحًا من 0 لـ60');
    } else if (
      key === 'whatsapp' ||
      key.startsWith('notif-pref:') ||
      key.startsWith('wa-rate:') ||
      key.startsWith('wa-claim:')
    ) {
      // Coverage-mail P1-3: generic config must never bypass the
      // owner-only WhatsApp activation gate (connected + app
      // secret) or rewrite another user's mute preference. Even
      // the owner uses the dedicated audited surfaces.
      bad('الإعداد ده بيتعدّل من قسمه المخصص بس، مش من الإعداد العام');
    } else if (key === 'expansion_center_v1') {
      bad('مركز تحكم التوسع من خانات المالك بس');
    } else if (key === 'card_gateway') {
      // بوابة البطاقة للمالك نفسه بزر التفعيل بس — ممنوع أي كتابة
      // مباشرة من /admin/config حتى لا يتجاوز موظف ممنوح التفعيل
      // والتدقيق وخطوة التحقق. الخدمة الداخلية تكتب في المستودع مباشرة.
      bad('تفعيل بوابة الدفع بالبطاقة من زر المالك بس');
    } else if (key === 'ad_packages') {
      const o = asObj(value, 'لازم باقة إعلان واحدة على الأقل');
      if (!Array.isArray(o.packages) || !o.packages.length)
        bad('لازم باقة إعلان واحدة على الأقل');
      const ids = new Set<string>();
      for (const p of o.packages as unknown[]) {
        const pkg = asObj(p, 'كل باقة لازم تكون بيانات صحيحة');
        if (
          typeof pkg.id !== 'string' ||
          !pkg.id.trim() ||
          typeof pkg.name !== 'string' ||
          !pkg.name.trim()
        )
          bad('كل باقة محتاجة معرّف واسم غير فاضيين');
        if (!Number.isInteger(pkg.days) || (pkg.days as number) < 1)
          bad('أيام كل باقة لازم تكون يومًا واحدًا على الأقل');
        if (!numIn(pkg.price, 0, 1e9)) bad('سعر كل باقة لازم يكون صفر أو أكتر');
        if (ids.has(pkg.id as string)) bad('معرّف باقة مكرر');
        ids.add(pkg.id as string);
      }
    } else if (key === 'loyalty') {
      const o = asObj(value, 'القيمة لازم تكون بيانات صحيحة');
      // Wallet-extra P1-5: points stay OFF/hidden owner-only until a
      // real server ledger writer + spend path exist. Turning the
      // old local-only UI on promised unspendable points (infinite
      // referral, promo balance nothing reads) — refuse it here so
      // no client can enable it; rates may still be prepared.
      if (
        o.visible === true ||
        (o.audience !== undefined && o.audience !== 'none')
      )
        bad(
          'برنامج النقاط مقفل ومخفي دلوقتي — لا يظهر لأحد لحد ما يتوصل دفتر نقاط خادمي حقيقي بقرار مالك المنصة',
        );
      if (o.visible !== undefined && typeof o.visible !== 'boolean')
        bad('حالة الظهور لازم تكون نعم أو لا');
      if (
        o.audience !== undefined &&
        !(
          typeof o.audience === 'string' &&
          ['all', 'specific', 'none'].includes(o.audience)
        )
      )
        bad('الجمهور لازم يكون الكل أو محددين أو لا أحد');
      // Wallet-extra P2-7: sane ceilings (was 1e9) + integer points.
      const caps = {
        earnPer100: 1000,
        redeemRate: 10000,
        redeemMin: 1000000,
      } as const;
      for (const f of ['earnPer100', 'redeemRate', 'redeemMin'] as const) {
        if (o[f] !== undefined && !numIn(o[f], 0, caps[f]))
          bad(`قيمة ${f} لازم تكون رقمًا بين صفر و${caps[f]}`);
        if (o[f] !== undefined && f !== 'redeemRate' && !Number.isInteger(o[f]))
          bad(`قيمة ${f} لازم تكون عددًا صحيحًا`);
      }
      if (
        o.audienceIds !== undefined &&
        (!Array.isArray(o.audienceIds) ||
          (o.audienceIds as unknown[]).some((x) => typeof x !== 'string'))
      ) {
        bad('قائمة الجمهور المحدد لازم تكون قائمة معرّفات');
      }
    } else if (
      [
        'city.nameAr',
        'city.nameEn',
        'city.slogan',
        'city.governorate',
        'city.coverage',
      ].includes(key)
    ) {
      // تدقيق أمني 2026-12-12 — XSS مخزّن: قيم المدينة بتتعرض لكل
      // زائر في الترويسة وشاشة البداية، وكانت بتتقبل بأي نص (بما
      // فيه HTML/سكربت) وتتحقن innerHTML. الواجهة بقت بتهرّبها،
      // وهنا الجذر: نص عادي قصير بلا وسوم ولا علامات اقتباس.
      const field = key.split('.')[1];
      const o = asObj(value, 'قيمة المدينة لازم تكون نصًا');
      const v = o[field];
      if (
        typeof v !== 'string' ||
        !v.trim() ||
        v.trim().length > 120 ||
        /[<>&"'`\\]/.test(v) ||
        /\p{Cc}/u.test(v)
      ) {
        bad('قيمة المدينة لازم تكون نصًا عاديًا قصيرًا بلا رموز HTML');
      }
    } else if (key === 'city.mapCenter') {
      // R35 (S12/F-D8): the map centre the admin sets in the panel.
      const o = asObj(value, 'حدّد مركز الخريطة بخط عرض وخط طول');
      if (!numIn(o.lat, -90, 90) || !numIn(o.lng, -180, 180))
        bad('خط العرض بين -90 و90 وخط الطول بين -180 و180');
    } else if (key === 'city.zoneKeywords') {
      // R35 (S12/F-D8): the one server-owned zone-keyword table.
      const o = asObj(value, 'كلمات المناطق لازم تكون قوائم لكل منطقة');
      // ADV5-GEO P2-8: caps + no cross-zone duplicates — an
      // unbounded list inflated the nearest-order CASE (2 params
      // per keyword ×2), and a 1-letter keyword re-priced every
      // address. Max 50 keywords/zone, 2..60 chars each, unique
      // across zones.
      const seenKeywords = new Set<string>();
      for (const z of ['z-city', 'z-near', 'z-far', 'z-hamlet'] as const) {
        const list = o[z];
        if (
          !Array.isArray(list) ||
          list.length > 50 ||
          (list as unknown[]).some(
            (x) =>
              typeof x !== 'string' ||
              x.trim().length < 2 ||
              x.trim().length > 60,
          )
        )
          bad(
            `كلمات منطقة ${z} لازم تكون قائمة بحد أقصى 50 كلمة، كل كلمة من حرفين لـ60 حرفًا`,
          );
        for (const kw of list as string[]) {
          const k = kw.trim();
          if (seenKeywords.has(k)) bad(`كلمة «${k}» مكررة في أكتر من منطقة`);
          seenKeywords.add(k);
        }
      }
    } else if (key === 'refund_policy') {
      // R35 (S12/T-D3, D-08): owner-editable refund bands + canonical texts.
      const o = asObj(value, 'سياسة الاسترداد ناقصة أو غير صحيحة');
      if (o.bands !== undefined) {
        const b = asObj(o.bands, 'شرائح الاسترداد غير صحيحة');
        for (const f of [
          'fieldFullHours',
          'fieldHalfHours',
          'generalFullHours',
        ] as const) {
          if (
            b[f] !== undefined &&
            (!Number.isInteger(b[f]) ||
              (b[f] as number) < 0 ||
              (b[f] as number) > 720)
          )
            bad(`قيمة ${f} لازم تكون عددًا صحيحًا من 0 لـ720`);
        }
        if (
          b.fieldHalfPercent !== undefined &&
          !numIn(b.fieldHalfPercent, 0, 100)
        )
          bad('نسبة نصف استرداد الملعب لازم تكون من 0 لـ100');
      }
      if (o.texts !== undefined) {
        const t = asObj(o.texts, 'نصوص السياسة غير صحيحة');
        for (const k of Object.keys(t)) {
          if (typeof t[k] !== 'string' || !t[k].trim())
            bad(`نص ${k} ماينفعش يكون فاضي`);
        }
      }
    } else if (key === 'policy_texts') {
      // R35 (S12/T-D3): the three booking-notice policy texts (were local-only).
      const o = asObj(value, 'نصوص السياسات ناقصة أو غير صحيحة');
      for (const f of ['fieldCancel', 'tableCancel', 'orderRefund'] as const) {
        if (o[f] !== undefined && (typeof o[f] !== 'string' || !o[f].trim()))
          bad(`نص ${f} ماينفعش يكون فاضي`);
      }
    } else if (key === 'owner_payment_details') {
      // R35 (S12/T-D6, D-61): Ahmed's receiving details for
      // subscription/commission payments (bank/wallet/InstaPay).
      const o = asObj(value, 'بيانات دفع المالك غير صحيحة');
      if (o.bankAccount !== undefined && typeof o.bankAccount !== 'string')
        bad('رقم الحساب البنكي لازم يكون نصًا');
      if (o.instapay !== undefined && typeof o.instapay !== 'string')
        bad('حساب إنستاباي لازم يكون نصًا');
      if (o.wallets !== undefined) {
        const w = asObj(o.wallets, 'بيانات المحافظ غير صحيحة');
        for (const f of ['vodafone', 'etisalat', 'orange'] as const) {
          if (w[f] !== undefined && typeof w[f] !== 'string')
            bad(`محفظة ${f} لازم تكون رقمًا نصيًا`);
        }
      }
    }
  }

  /** R35 (S12-D-03) — the owner-set global commission % (app_config
   *  `global_commission_rate`, {percent}); absent/invalid => the 10% the
   *  panel has always displayed as the default. MERGE (R35): the two
   *  R35 branches wrote this rate under two keys — F-Settings'
   *  `commission_global` and F-Money's seeded `global_commission_rate`
   *  (commission.ts GLOBAL_COMMISSION_RATE_KEY, the one the approval
   *  flow and the seed use). ONE canonical key now:
   *  `global_commission_rate`; the old key is read only as a legacy
   *  fallback so a row written under it during testing still counts. */
  async globalCommissionPercent(): Promise<number> {
    const row =
      (await this.config.findOne({
        where: { key: 'global_commission_rate' },
      })) ??
      (await this.config.findOne({ where: { key: 'commission_global' } }));
    const p = (row?.value as { percent?: unknown } | null)?.percent;
    return typeof p === 'number' && p >= 0 && p <= 100 ? p : 10;
  }

  /** R35 (S12-D-03) — COMPOSITION RULE (stated): the owner's explicit
   *  per-vendor rate wins (any value incl. 0%, once set via
   *  setVendorTerms — see `commissionExplicit`); a vendor with no
   *  explicit rate falls back to the global %. Legacy rows: a
   *  commissionPercent > 0 also counts as explicit, because the
   *  seed/column default is 0, so a nonzero rate could only have come
   *  from an explicit owner terms-set. No vendor => global %.
   *  R65 — the model gate, via the shared pure helper: a
   *  subscription-only vendor never accrues commission (effective
   *  % 0), whatever % is stored. */
  effectiveCommissionPercent(
    v: Vendor | null | undefined,
    globalPct: number,
  ): number {
    if (!v) return globalPct;
    return effectiveCommissionPercentForModel(
      v.revenueModel ?? 'subscription',
      Number(v.commissionPercent ?? 0),
      v.commissionExplicit,
      globalPct,
    );
  }

  // ---- audit log (read-only, never editable) ----
  /** D8a: every entry carries the actor's NAME (stored at write time when
   *  known; resolved here for older rows that predate the column).
   *  Fix round 14, B6 (note 49) — the same for the RESOURCE name: every
   *  row also carries `resourceName` (stored at write time when known;
   *  resolved here from details, then from a vendor/user lookup) so the
   *  audit list shows «subscriber name + title» instead of a bare code.
   *  Roles fix round (F12b/F12c): every row also carries the actor's
   *  ROLE (`actorRole`: job title, then custom role name, then base
   *  role — resolved here for rows that predate the snapshot column,
   *  same pattern as actorName) and `createdAtCairo` — the instant
   *  formatted server-side in Africa/Cairo — so the owner sees WHO
   *  approved WHAT and WHEN in wall-clock Cairo time, whatever the
   *  viewer's browser timezone is. No audit action name is renamed
   *  here: GET /finance/approvals reads these rows by action. */
  async listAudit(
    q: {
      q?: string;
      action?: string;
      limit?: string;
      before?: string;
      beforeId?: string;
    } = {},
    actor?: AuthedUser,
  ) {
    // Hassan batch 2: the route guard's 'admin.audit' is satisfied
    // by ANY admin via the '*' wildcard. The audit trail itself is
    // narrower — Platform Owner (DB admin + owner email, re-read
    // here, never a JWT claim) or an explicit admin.audit grant.
    // Fail closed when no actor is supplied.
    const dbActor = actor
      ? await this.users.findOne({ where: { id: actor.id } })
      : null;
    const eff = actor
      ? await effectivePermissions(this.ds, actor)
      : { permissions: [] as string[] };
    if (
      !canReadAuditTrail(
        {
          role: dbActor?.role,
          email: dbActor?.email,
          permissions: eff.permissions,
        },
        platformOwnerEmail(),
      )
    ) {
      throw new ForbiddenException(
        'سجل التدقيق لمالك المنصة أو صاحب صلاحية admin.audit الصريحة بس',
      );
    }
    // F32 (search-export): the audit log had NO search, NO filter and
    // NO pagination — a hard `take: 200` silently dropped every older
    // row. Now: `q` (text over action / actor name / resource name,
    // Arabic-normalised like searchUsers), `action` (exact action
    // filter), `limit` (default 200, clamped [1, 500]) and a keyset
    // cursor `before` (ISO instant) + `beforeId` — rows are ordered
    // createdAt DESC, id DESC, and the cursor keeps rows that share
    // the boundary timestamp (the notifications `LessThan(before)`
    // bug: equal-timestamp rows were skipped between pages). The
    // array shape is unchanged (app.e2e-spec + the frontend read it
    // as an array).
    // ADV5-GEO P2-11: same 200-char cap as every other search.
    const term = (q.q ?? '').trim().slice(0, 200);
    const qb = this.audit.createQueryBuilder('a');
    if (term) {
      const like = `%${escapeLikePattern(term)}%`;
      const norm = (col: string) => `translate(${col},'أإآةى','ااهي')`;
      const normLike = `translate(:aq,'أإآةى','ااهي')`;
      qb.andWhere(
        new Brackets((b) => {
          b.where(`${norm('a.action')} ILIKE ${normLike}`, { aq: like })
            .orWhere(`${norm('a.actorName')} ILIKE ${normLike}`, { aq: like })
            .orWhere(`${norm('a.resourceName')} ILIKE ${normLike}`, {
              aq: like,
            });
        }),
      );
    }
    if (q.action) qb.andWhere('a.action = :action', { action: q.action });
    if (q.before !== undefined && q.before !== '') {
      const d = new Date(q.before);
      if (!Number.isNaN(d.getTime())) {
        if (q.beforeId && UUID_RE.test(q.beforeId)) {
          qb.andWhere(
            new Brackets((b) => {
              b.where('a.createdAt < :before', { before: d }).orWhere(
                '(a.createdAt = :before AND a.id < :beforeId)',
                { before: d, beforeId: q.beforeId },
              );
            }),
          );
        } else {
          qb.andWhere('a.createdAt < :before', { before: d });
        }
      }
    }
    let limit = parseInt(q.limit ?? '', 10);
    if (!Number.isFinite(limit)) limit = 200;
    limit = Math.min(500, Math.max(1, limit));
    const rows = await qb
      .orderBy('a.createdAt', 'DESC')
      .addOrderBy('a.id', 'DESC')
      .take(limit)
      .getMany();
    const missing = rows.filter(
      (r) => (!r.actorName || !r.actorRole) && r.actorId,
    );
    const byId = new Map<
      string,
      {
        name: string;
        role: string;
        customRoleName: string | null;
        jobTitle: string | null;
      }
    >();
    if (missing.length) {
      const users = await this.users.find({
        where: missing.map((r) => ({ id: r.actorId! })),
      });
      // Custom role ids are UUIDs — except legacy rows that stored the
      // role NAME (see effectivePermissions). Only UUIDs may reach the
      // uuid PK lookup; a name resolves as itself.
      const customIds = [
        ...new Set(
          users
            .map((u) => u.customRoleId)
            .filter((x): x is string => !!x && UUID_RE.test(x)),
        ),
      ];
      const roleById = new Map<string, string>();
      if (customIds.length) {
        for (const role of await this.roles.findBy({ id: In(customIds) }))
          roleById.set(role.id, role.name);
      }
      const empByUser = new Map<string, string>();
      if (users.length) {
        for (const e of await this.ds.getRepository(Employee).findBy({
          userId: In(users.map((u) => u.id)),
        })) {
          if (e.accountStatus === 'active') empByUser.set(e.userId, e.jobTitle);
        }
      }
      for (const u of users) {
        byId.set(u.id, {
          name: u.fullName,
          role: u.role,
          customRoleName: u.customRoleId
            ? (roleById.get(u.customRoleId) ?? u.customRoleId)
            : null,
          jobTitle: empByUser.get(u.id) ?? null,
        });
      }
    }
    // Fix round 14, B6 (note 49) — resolve resource names for rows that
    // predate the resourceName column: details first, then a batched
    // vendor/user lookup by resourceId.
    const needRes = rows.filter(
      (r) =>
        !r.resourceName &&
        r.resourceId &&
        (r.resourceType === 'vendor' || r.resourceType === 'user'),
    );
    const resById = new Map<string, string>();
    if (needRes.length) {
      const vIds = [
        ...new Set(
          needRes
            .filter((r) => r.resourceType === 'vendor')
            .map((r) => r.resourceId!),
        ),
      ];
      const uIds = [
        ...new Set(
          needRes
            .filter((r) => r.resourceType === 'user')
            .map((r) => r.resourceId!),
        ),
      ];
      if (vIds.length)
        for (const v of await this.ds
          .getRepository(Vendor)
          .findBy({ id: In(vIds) }))
          resById.set(v.id, v.nameAr);
      if (uIds.length)
        for (const u of await this.users.findBy({ id: In(uIds) }))
          resById.set(u.id, u.fullName);
    }
    return rows.map((r) => {
      const actor = r.actorId ? byId.get(r.actorId) : undefined;
      return {
        ...r,
        // Gap audit 2026-12-15: details were returned raw — any
        // writer (or legacy row) carrying a secret/phone/payment
        // detail leaked it to every admin.audit holder. Recursive
        // redaction on read; stored row untouched (idempotency).
        details: redactAuditDetails(r.details ?? {}),
        actorName: redactAuditText(
          r.actorName ?? (r.actorId ? (actor?.name ?? null) : null),
        ),
        actorRole:
          r.actorRole ??
          (actor
            ? actorRoleLabel({
                role: actor.role,
                customRoleName: actor.customRoleName,
                jobTitle: actor.jobTitle,
              })
            : null),
        // Wall-clock Cairo time of the instant (F12c) — the display
        // value; createdAt itself stays the UTC ISO instant.
        createdAtCairo: formatCairoDateTime(r.createdAt),
        resourceName: redactAuditText(
          r.resourceName ??
            detailName(r.details) ??
            (r.resourceId ? (resById.get(r.resourceId) ?? null) : null),
        ),
      };
    });
  }

  /** D8b — owner resets ANY user's password (vendor, customer, courier,
   *  employee — not only employees). A temporary password is generated
   *  and returned ONCE; the user must change it on next login. Owner-only.
   *  The temp password value is never written to the audit log. */
  /** Security finish-line (2026-12-07): the old `Diarb-Temp-####` was
   *  4 decimal digits from Math.random — 9,000 combinations, no expiry.
   *  Now 8 chars from crypto.randomBytes (48 bits). Same shape as the
   *  employee temp password in ops.module.ts. */
  private makeTempPassword() {
    return `Diarb-Temp-${crypto.randomBytes(6).toString('base64url')}`;
  }
  async resetUserPassword(id: string, admin: AuthedUser) {
    // R35 (D-66): resetting ANY user's password is Ahmed-alone, like
    // grant/revoke — the "Owner-only" comment always said so, but the
    // check was missing; a staff account with 'admin.users' could reset
    // any password (including the owner's) and take the account.
    // fix-temppass: the call above used to trail on the comment line,
    // so it never executed — it now stands on its own line.
    // temppass-idor (2026-12-22): credential issuance is platform-
    // owner ONLY in the service itself, exactly like the ops
    // temp/reset handlers — assertOwnerOrGranted(['admin.users'])
    // let a granted delegate / second admin pass this layer and
    // relied solely on LegacyHighOwnerInterceptor inventory
    // matching to refuse them. Defence in depth: the handler now
    // refuses on its own; the interceptor stays as the HTTP layer.
    // (م4 unchanged: owner-only as the current code/design states;
    // making issuance grantable remains Ahmed/Hassan's decision.)
    await assertPlatformOwnerOnly(this.ds, admin);
    // Tier-1 step-up (Phase2 track B): fresh password proof required.
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    // سقف التسلسل (2026-12-11) — حرجة: الممنوح admin.users كان يقدر
    // يعيد ضبط كلمة مرور مالك المنصة نفسه ويسجل دخول كمالك، أو
    // مديره، أو موظف أعلى صلاحية. المالك نفسه بس فوق السقف.
    await assertCanActOnUser(this.ds, admin, u.id);
    await assertNotSelfDealing(this.ds, admin, u.id);
    const tempPassword = this.makeTempPassword();
    const bcrypt = await import('bcrypt');
    u.passwordHash = await bcrypt.hash(tempPassword, 10);
    u.mustChangePassword = true;
    // R41 (activate): a phone-only account (no email) can never complete
    // the R35 activation-code flow — there is no address to send the code
    // to — so an owner-issued password reset also activates it. The reset
    // is an explicit, audit-logged, owner-only vouch for the account,
    // exactly like owner-seeded / owner-created employee accounts, which
    // are created with phoneVerified: true (entities.ts, ops.module.ts).
    // R48 (parity): the same vouch now activates EMAIL accounts too.
    // The R41 carve-out («email accounts still need the real-email code
    // even after a reset») left new email customers completely locked
    // out while outbound mail was suspended (Mailjet ticket 4366017,
    // found live 2026-12-04): no code can be delivered at all, the
    // owner panel had no activate control, and the reset — the owner's
    // only lever — did not flip the flag. A reset already hands the
    // owner a one-time temp password on screen, so the vouch is the
    // same either way; the email-code flow stays the normal path when
    // mail works, and genuinely unverified self-registered accounts
    // the owner never touched are still refused at the login gate.
    // This is what unblocks the pre-R35 seeded vendor 01000000001,
    // whose row carries emailVerified: false AND phoneVerified: false
    // (live-era seed never set phoneVerified; the column defaulted to
    // false under R35).
    const flags = ownerActivationFlags(u);
    // Role-audit fix round (F27): capture pending BEFORE the flags
    // flip — userActivationStatus after the flip is 'active' by
    // construction, so a post-flip check would never record the vouch.
    const wasPendingReset = userActivationStatus(u) === 'pending';
    u.emailVerified = u.emailVerified || flags.emailVerified;
    u.phoneVerified = u.phoneVerified || flags.phoneVerified;
    // Role-audit fix round (F27): an owner password reset that newly
    // activates a pending account is a manual (owner) vouch — record
    // it, so the UI never claims «مفعّل بكود التفعيل» for it. First
    // activation wins: never overwrite a method already recorded.
    if (
      wasPendingReset &&
      (u.emailVerified || u.phoneVerified) &&
      !u.activationMethod
    )
      u.activationMethod = 'manual';
    await this.users.save(u);
    // Security finish-line (2026-12-07): a forced password reset must
    // kill every already-issued token for the account at once — the
    // mustChangePassword gate alone still left /auth/me, /auth/permissions
    // and /auth/change-password reachable on a stolen token. (The owner
    // resetting his own password logs himself out; that is intended.)
    // revokeAllUserSessions also bumps tokenVersion (no double bump).
    await revokeAllUserSessions(this.ds, u.id, 'admin-password-reset');
    try {
      this.realtime?.closeUser(u.id, 'password-reset');
    } catch {
      /* */
    }
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: actor?.fullName ?? null,
        action: 'user.password_reset',
        resourceType: 'user',
        resourceId: id,
        details: { targetRole: u.role },
      }),
    );
    // F32 (notifs-matrix): a password reset is a security event the
    // account holder must hear about — the temp password reaches him
    // out of band, but the bell must record that the owner reset it.
    await this.notifyUser(
      id,
      'account',
      'تمت إعادة تعيين كلمة المرور الخاصة بك',
      'أعاد مالك المنصة تعيين كلمة المرور الخاصة بحسابك — استخدم كلمة المرور المؤقتة التي سلّمها لك ثم غيّرها فور تسجيل الدخول',
      { senderName: 'مالك المنصة' },
    );
    // R44 (observability only — activation semantics unchanged): tell the
    // caller whether this reset also activated the account, so the reset
    // dialog can state it. R48: true for every account that has a
    // contact to verify (email and/or phone); false only for a contact-
    // less row, which no vouch can activate.
    return {
      userId: u.id,
      fullName: u.fullName,
      tempPassword,
      mustChangePassword: true,
      activated: u.emailVerified || u.phoneVerified,
    };
  }

  /** Device/session registry (admin): list a user's live sessions
   *  and revoke one or all. Owner-only + hierarchy ceiling, audited;
   *  hashes/fingerprints never leave the server. */
  async listUserSessions(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'admin.users');
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    await assertCanActOnUser(this.ds, admin, u.id);
    const rows: Array<
      Record<string, unknown> & {
        createdAt?: string | Date | null;
        lastUsedAt?: string | Date | null;
        expiresAt?: string | Date | null;
      }
    > = await this.ds
      .query<
        Array<
          Record<string, unknown> & {
            createdAt?: string | Date | null;
            lastUsedAt?: string | Date | null;
            expiresAt?: string | Date | null;
          }
        >
      >(
        `SELECT id, client, "deviceLabel", "createdAt", "lastUsedAt", "expiresAt", "stepUpRequired"
         FROM auth_sessions
        WHERE "userId" = $1 AND "revokedAt" IS NULL
        ORDER BY "lastUsedAt" DESC NULLS LAST`,
        [id],
      )
      .catch(() => []);
    // Policy expiry (idle+cap unset = never expires by inactivity),
    // not the stored column alone — legacy rows stay listed/live.
    const sessions = (Array.isArray(rows) ? rows : []).filter(
      (r) => !sessionPolicyExpired(u.role, r),
    );
    return { userId: id, sessions };
  }
  async revokeUserSessions(
    id: string,
    admin: AuthedUser,
    sessionId?: string | null,
  ) {
    await this.assertOwner(admin, 'admin.users');
    // Tier-1 step-up (Phase2 track B): fresh password proof required.
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null);

    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    await assertCanActOnUser(this.ds, admin, u.id);
    // Audit exactly one row per real transition: a repeat revoke of
    // an already-dead session (or revoke-all with nothing live) is
    // idempotent and must not duplicate the audit row.
    let transitioned = false;
    if (sessionId) {
      if (!UUID_RE.test(sessionId))
        throw new NotFoundException('الجلسة غير موجودة');
      const rows = returningRows<{ id: string }>(
        await this.ds.query(
          `UPDATE auth_sessions SET "revokedAt" = now(), "revokeReason" = 'admin-revoke', "updatedAt" = now()
          WHERE id = $1 AND "userId" = $2 AND "revokedAt" IS NULL
          RETURNING id`,
          [sessionId, id],
        ),
      );
      transitioned = rows.length === 1;
      try {
        this.realtime?.closeSession(id, sessionId, 'admin-revoke');
      } catch {
        /* */
      }
    } else {
      const live = await this.ds
        .query<Array<{ c: number }>>(
          `SELECT count(*)::int AS c FROM auth_sessions
            WHERE "userId" = $1 AND "revokedAt" IS NULL`,
          [id],
        )
        .catch(() => null);
      transitioned = !live || (live[0]?.c ?? 0) > 0;
      await revokeAllUserSessions(this.ds, id, 'admin-revoke-all');
      try {
        this.realtime?.closeUser(id, 'admin-revoke-all');
      } catch {
        /* */
      }
    }
    if (transitioned) {
      await this.audit.save(
        this.audit.create({
          actorId: admin.id,
          action: 'user.sessions_revoked',
          resourceType: 'user',
          resourceId: id,
          resourceName: u.fullName,
          details: {
            sessionId: sessionId ?? null,
            scope: sessionId ? 'device' : 'all',
            outcome: 'succeeded',
            reason: sessionId ? 'admin-revoke' : 'admin-revoke-all',
          },
        }),
      );
    }
    return { revoked: true, scope: sessionId ? 'device' : 'all' };
  }

  /** R48 — owner activates a pending account by hand (POST
   *  /admin/users/:id/activate). The missing control behind the
   *  2026-12-04 live blocker: with outbound mail suspended no
   *  activation code can reach a new email customer, so the owner
   *  vouches for the account directly from the member card or the
   *  full profile. Owner-only (assertOwner, like resetUserPassword),
   *  audit-logged as 'user.activated', and flips the activation flag
   *  ONLY — it sets no password, changes no status, and bypasses
   *  nothing else. The email-code flow stays the normal path when
   *  mail works; this is the manual override for when it does not
   *  (or the customer lost access to the inbox). Idempotent: an
   *  already-active account returns activated: true, wasPending:
   *  false, and still writes the audit row so the vouch is on record.
   *  A suspended/banned account stays suspended/banned — activation
   *  is independent of status, and the login gate still refuses it. */
  async activateUser(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'admin.users');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المستخدم غير موجود');
    const u = await this.users.findOne({ where: { id } });
    if (!u) throw new NotFoundException('المستخدم غير موجود');
    await assertCanActOnUser(this.ds, admin, u.id);
    const wasPending = userActivationStatus(u) === 'pending';
    const flags = ownerActivationFlags(u);
    u.emailVerified = u.emailVerified || flags.emailVerified;
    u.phoneVerified = u.phoneVerified || flags.phoneVerified;
    // Role-audit fix round (F27): a manual activation that newly
    // activates a pending account is an owner vouch — record it, so
    // the UI says «مفعّل من الإدارة» instead of claiming the code
    // flow. First activation wins: never overwrite a method already
    // recorded (e.g. 'code' from an earlier code verification).
    if (
      wasPending &&
      (u.emailVerified || u.phoneVerified) &&
      !u.activationMethod
    )
      u.activationMethod = 'manual';
    await this.users.save(u);
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: actor?.fullName ?? null,
        action: 'user.activated',
        resourceType: 'user',
        resourceId: id,
        details: { targetRole: u.role, wasPending },
      }),
    );
    // F32 (notifs-matrix): a manual (owner) activation told the user
    // nothing — he only learned by retrying login. Tell him.
    if (wasPending) {
      await this.notifyUser(
        id,
        'account',
        'تم تفعيل حسابك',
        'فعّل مالك المنصة حسابك — تقدر تسجّل الدخول دلوقتي وتستخدم المنصة',
        { senderName: 'مالك المنصة' },
      );
    }
    return {
      userId: u.id,
      fullName: u.fullName,
      activated: u.emailVerified || u.phoneVerified,
      wasPending,
      activationStatus: userActivationStatus(u),
    };
  }

  // ---- reports: bookings counters per section + total ----
  // One counting rule for dashboard AND reports (fixes the prototype scope
  // difference): bySection counts ALL bookings grouped by the resource's
  // category; byType breaks the same total down by resource type
  // (field/table/doctor/hall/lesson) so the dashboard card (fields+tables)
  // and the report total can both be derived from the same numbers.
  // Fix round 23 (X2) — `windows` adds the same filtered rows bucketed
  // by Cairo calendar day ({today, week, all} x {orders, bookings,
  // sections {fields, tables, svc, med, rx, halls, lessons}, refunds}) so the
  // accountant's stats tab stops hard-coding '…' for today/week.
  /** R35 (D-3) — the ONE definition of «money already refunded»,
   *  used by BOTH admin reports (bookingsCounts rows/windows and
   *  revenueReport byVendor rows): a non-cancelled order whose
   *  paymentStatus is 'refunded' contributes its refundAmount (falling
   *  back to the order total). Anything else contributes 0. The same
   *  function — not two copies of the rule — so the two reports can
   *  never drift apart again. */
  /** Finish-line perf slice (2026-12-07) — the report aggregates, computed
   *  in SQL instead of by loading every order/booking/vendor/product/user
   *  row into JS and looping over them four times. The old implementation
   *  issued ~15 full-table scans per call (bookings-counts + revenue ran
   *  the same scans twice, once each), and under 20 parallel users the
   *  JS aggregation + JSON serialisation of ~1 MB payloads blocked the
   *  event loop (p95 7–12 s). The new loader runs 6 small GROUP BY
   *  queries and returns only aggregate rows; every number below is
   *  defined by the SAME rules the old loops used (the comments cite
   *  them), so the response shape and every pinned total are unchanged:
   *  - bookings gate by SLOT date, orders by Cairo CREATION day
   *    (dayStr, Africa/Cairo — `(createdAt AT TIME ZONE 'Africa/Cairo')::date`);
   *  - windows bucket by CREATION day for both (fix round 24, Y1);
   *  - cancelled rows excluded everywhere except refunds, which count a
   *    refunded order's refundAmount ?? total even when cancelled
   *    (R35 D-3); refundsOwed = per-request max(0, wallet-ledger sum)
   *    for approved / cash_pending_admin requests (same definition);
   *  - pendingRefunds (F-A3, audit-decisions-6) = Σ amount of
   *    UNDECIDED refund requests (status 'pending') — shown as its own
   *    «مستحق معلّق» line, NEVER inside refunds or refundsOwed;
   *  - commission = COLLECTED amount x the effective % (explicit
   *    per-vendor % wins, else the global %; subscription-only vendors
   *    0 — R35 S12-D-03, R65 model gate; a missing vendor row falls
   *    back to the global %, exactly like
   *    effectiveCommissionPercent(null)). Collected = paid orders at
   *    total, COD orders at delivery, everything else 0
   *    (audit-decisions-6 — Ahmed: commission accrues with each
   *    collected payment, never on an unpaid total);
   *  - a booking's vendor is its vendorId, else its resource's vendor;
   *    its category is the resource's, else the vendor's, else the
   *    product's vendor's (bySection), else 'unknown' / 'غير مصنّف'.
   *  Filters are shared by both reports: `categoryId` is the resolved
   *  UUID (null = no filter); `unresolvable` empties every filtered
   *  aggregate INCLUDING the headline counters; `vendorIds` is the
   *  allowed set (empty = no restriction). */
  private async reportAggregates(f: {
    categoryId: string | null;
    unresolvable: boolean;
    vendorIds: string[];
    vendorFilterActive?: boolean;
    from: string | null;
    to: string | null;
    globalPct: number;
    pharmCatId: string | null;
    headlineVendorId?: string | null;
    customerIds?: string[] | null;
    courierIds?: string[] | null;
    timeFrom?: string | null;
    timeTo?: string | null;
  }): Promise<{
    headline: {
      total: number;
      bySection: { cat: string | null; rtype: string | null; n: number }[];
      ordersTotal: number;
      ordersCancelled: number;
    };
    ordersByVendor: {
      vid: string;
      cat: string;
      orders: number;
      revenue: number;
      commissions: number;
      refunds: number;
    }[];
    bookingsByVendor: {
      vid: string;
      cat: string;
      bookings: number;
      revenue: number;
      commissions: number;
      refunds: number;
    }[];
    ordersByDay: { d: string; orders: number; refunds: number; rx: number }[];
    bookingsByDay: {
      d: string;
      rtype: string | null;
      bookings: number;
      refunds: number;
    }[];
    refundsOwed: { vid: string; d: string; remaining: number }[];
    pendingRefunds: { vid: string; d: string; pending: number }[];
    paidByDay: {
      d: string;
      kind: 'orders' | 'bookings';
      n: number;
      revenue: number;
    }[];
  }> {
    const hasVendorFilter = f.vendorFilterActive ?? f.vendorIds.length > 0;
    const cat = f.categoryId;
    // بند 7 (2026-12-21): سجل الشروط التاريخي كالمستحقات حرفيًا
    // تصفّر حتى مع لقطة قديمة، وبلا لقطة شروط وقت المعاملة لا
    // الحالية، ولقطة جزئية (نسبة بلا علم) استحقاقها من وقتها.
    // th = صف السجل الساري لحظة الإنشاء (vendorTermsRowAtDate:
    // المغطي الأحدث، أو الأقدم قبل أول سجل، أو لا صف بعد نهاية
    // آخر صف منتهٍ فالحالية تحكم).
    const termsJoinSql = (vendorExpr: string, atExpr: string) =>
      `LEFT JOIN LATERAL (SELECT h.kind, h."revenueModel", h."commissionPercent" FROM vendor_terms_history h WHERE h."vendorId" = ${vendorExpr} AND ((h."validFrom" <= ${atExpr} AND (h."validTo" IS NULL OR h."validTo" > ${atExpr})) OR NOT EXISTS (SELECT 1 FROM vendor_terms_history e WHERE e."vendorId" = ${vendorExpr} AND e."validTo" IS NOT NULL AND e."validTo" <= ${atExpr})) ORDER BY (h."validFrom" <= ${atExpr} AND (h."validTo" IS NULL OR h."validTo" > ${atExpr})) DESC, CASE WHEN h."validFrom" <= ${atExpr} AND (h."validTo" IS NULL OR h."validTo" > ${atExpr}) THEN h."validFrom" END DESC, h."validFrom" ASC LIMIT 1) th ON TRUE`;
    const orderTermsJoinSql = termsJoinSql('o."vendorId"', 'o."createdAt"');
    const bookingTermsJoinSql = termsJoinSql(
      'COALESCE(b."vendorId", r."vendorId")',
      'b."createdAt"',
    );
    // SQL money fragments + TS mirrors: report-money-sql.ts
    // (equivalence-proven in report-headline-equivalence.spec.ts).
    // $7 = globalPct. th (terms history) joins above feed the
    // fragments' trial/historical-terms branches.
    const bookingCommissionSql = BOOKING_COMMISSION_SQL;
    // One shared WHERE tail for the filtered aggregates: the creation-day
    // (orders) or slot-date (bookings) range, the vendor allow-list, the
    // category filter, and the unresolvable-category short-circuit.
    // vendorExpr is the row's resolved vendor: orders carry it directly,
    // bookings resolve it through their resource (fix round 8).
    const orderDay = `(o."createdAt" AT TIME ZONE 'Africa/Cairo')::date`;
    // Phase8-A narrow filters (customer/courier/company/time). Each
    // fragment appends its params to the query's own array, so the
    // positional $n always matches that query. Courier/company gate
    // ORDERS through their delivery (group members included);
    // bookings carry no courier, so a courier/company filter
    // excludes bookings outright. Time = Cairo creation clock time.
    const narrow = (
      params: unknown[],
      kind: 'order' | 'booking' | 'refund',
    ): string => {
      let sql = '';
      const userExpr =
        kind === 'order'
          ? 'o."userId"'
          : kind === 'booking'
            ? 'b."userId"'
            : 'rr."userId"';
      const createdExpr =
        kind === 'order'
          ? 'o."createdAt"'
          : kind === 'booking'
            ? 'b."createdAt"'
            : 'rr."createdAt"';
      if (f.customerIds) {
        params.push(f.customerIds);
        sql += ` AND ${userExpr} = ANY($${params.length}::text[])`;
      }
      if (f.courierIds) {
        if (kind === 'booking') sql += ' AND FALSE';
        else {
          params.push(f.courierIds);
          const orderIdExpr =
            kind === 'order' ? 'o.id::text' : 'rr."orderId"::text';
          // adv-extra P1-2: a cancelled delivery never attributes —
          // reassignment (cancelled A, delivered B) is B's order,
          // matching finance courierByOrderId.
          sql += ` AND EXISTS (SELECT 1 FROM deliveries d8 WHERE d8.status <> 'cancelled' AND d8."courierId"::text = ANY($${params.length}::text[]) AND (d8."orderId"::text = ${orderIdExpr} OR d8."groupOrderIds" @> jsonb_build_array(${orderIdExpr})))`;
        }
      }
      if (f.timeFrom) {
        params.push(f.timeFrom);
        sql += ` AND (${createdExpr} AT TIME ZONE 'Africa/Cairo')::time >= $${params.length}::time`;
      }
      if (f.timeTo) {
        params.push(f.timeTo);
        // adv5 P2-6: whole-minute inclusive end, same as finance's
        // HH:MM string compare — 10:00 includes 10:00:59.
        sql += ` AND ($${params.length} = '23:59' OR (${createdExpr} AT TIME ZONE 'Africa/Cairo')::time < $${params.length}::time + interval '1 minute')`;
      }
      return sql;
    };
    const rangeTail = (dayExpr: string, vendorExpr: string) => `
      AND ($1::date IS NULL OR ${dayExpr} >= $1::date)
      AND ($2::date IS NULL OR ${dayExpr} <= $2::date)
      AND (NOT $3::boolean OR ${vendorExpr} = ANY($4::text[]))
      AND NOT $5::boolean`;
    // Headline counters (total/bySection/byType/ordersTotal/
    // ordersCancelled) use the EXACT same filter intersection as the
    // detail rows (audit 2026-12-15 finding 1: they used to ignore
    // every filter except a scoped employee's vendor, so an owner
    // filtering by customer/courier/company/time/date/vendor read a
    // platform-wide headline). Same category gate, same date gate
    // (bookings slot date, orders Cairo creation day), same vendor
    // allow-list, same narrow customer/courier/company/time gate,
    // same unresolvable short-circuit, plus the scoped-employee
    // vendor as an extra intersection. No match = zero/empty, never
    // unfiltered. Hence total == totals.bookings and
    // ordersTotal == totals.orders under every filter combination.
    const pHeadBook: unknown[] = [
      f.from,
      f.to,
      hasVendorFilter,
      f.vendorIds,
      f.unresolvable,
      cat,
      f.headlineVendorId ?? null,
    ];
    const nHeadBook = narrow(pHeadBook, 'booking');
    const pHeadOrd: unknown[] = [
      f.from,
      f.to,
      hasVendorFilter,
      f.vendorIds,
      f.unresolvable,
      cat,
      f.headlineVendorId ?? null,
    ];
    const nHeadOrd = narrow(pHeadOrd, 'order');
    const [headSections, headOrders] = await Promise.all([
      this.ds.query<{ cat: string | null; rtype: string | null; n: number }[]>(
        `SELECT COALESCE(r."categoryId", v."categoryId", pv."categoryId") AS cat, r."type" AS rtype, COUNT(*)::int AS n
         FROM bookings b
         LEFT JOIN bookable_resources r ON r.id::text = b."resourceId"::text
         LEFT JOIN vendors v ON v.id::text = COALESCE(b."vendorId", r."vendorId")
         LEFT JOIN products p ON p.id::text = b."productId"::text
         LEFT JOIN vendors pv ON pv.id = p."vendorId"
         WHERE b.status <> 'cancelled' AND COALESCE(b."vendorId", r."vendorId") IS NOT NULL
           AND ($6::text IS NULL OR COALESCE(r."categoryId"::text, v."categoryId"::text, pv."categoryId"::text, 'unknown') = $6::text)
           AND ($7::text IS NULL OR COALESCE(b."vendorId", r."vendorId") = $7::text)
           ${rangeTail('b."date"', 'COALESCE(b."vendorId", r."vendorId")')}${nHeadBook}
         GROUP BY cat, rtype`,
        pHeadBook,
      ),
      this.ds.query<{ orders_total: number; orders_cancelled: number }[]>(
        `SELECT COUNT(*) FILTER (WHERE o.status <> 'cancelled')::int AS orders_total,
                COUNT(*) FILTER (WHERE o.status = 'cancelled')::int AS orders_cancelled
         FROM orders o LEFT JOIN vendors v ON v.id::text = o."vendorId"::text
         WHERE ($6::text IS NULL OR COALESCE(v."categoryId"::text, 'unknown') = $6::text)
           AND ($7::text IS NULL OR o."vendorId" = $7::text)
           ${rangeTail(orderDay, 'o."vendorId"')}${nHeadOrd}`,
        pHeadOrd,
      ),
    ]);
    const pOrdVend: unknown[] = [
      f.from,
      f.to,
      hasVendorFilter,
      f.vendorIds,
      f.unresolvable,
      cat,
      f.globalPct,
    ];
    const nOrdVend = narrow(pOrdVend, 'order');
    const pBookVend: unknown[] = [
      f.from,
      f.to,
      hasVendorFilter,
      f.vendorIds,
      f.unresolvable,
      cat,
      f.globalPct,
    ];
    const nBookVend = narrow(pBookVend, 'booking');
    const pOrdDay: unknown[] = [
      f.from,
      f.to,
      hasVendorFilter,
      f.vendorIds,
      f.unresolvable,
      cat,
      f.pharmCatId,
    ];
    const nOrdDay = narrow(pOrdDay, 'order');
    const pBookDay: unknown[] = [
      f.from,
      f.to,
      hasVendorFilter,
      f.vendorIds,
      f.unresolvable,
      cat,
    ];
    const nBookDay = narrow(pBookDay, 'booking');
    const pRefOwed: unknown[] = [];
    const nRefOwed = narrow(pRefOwed, 'refund');
    const pRefPend: unknown[] = [];
    const nRefPend = narrow(pRefPend, 'refund');
    const pPaid: unknown[] = [
      f.from,
      f.to,
      hasVendorFilter,
      f.vendorIds,
      f.unresolvable,
      cat,
    ];
    const nPaidOrd = narrow(pPaid, 'order');
    const nPaidOrdDep = narrow(pPaid, 'order');
    const nPaidOrdBal = narrow(pPaid, 'order');
    const nPaidBook = narrow(pPaid, 'booking');
    const nPaidBookRest = narrow(pPaid, 'booking');
    const [
      ordersByVendor,
      bookingsByVendor,
      ordersByDay,
      bookingsByDay,
      refundsOwed,
      pendingRefunds,
      paidByDay,
    ] = await Promise.all([
      this.ds.query<
        {
          vid: string;
          cat: string;
          orders: number;
          revenue: number;
          commissions: number;
          refunds: number;
        }[]
      >(
        `SELECT o."vendorId" AS vid, COALESCE(v."categoryId"::text, 'unknown') AS cat,
                COUNT(*) FILTER (WHERE o.status <> 'cancelled')::int AS orders,
                COALESCE(SUM(o.total) FILTER (WHERE o.status <> 'cancelled'), 0)::float AS revenue,
                COALESCE(SUM(${ORDER_COMMISSION_SQL}) FILTER (WHERE o.status IN ('confirmed','preparing','with_courier','on_way','delivered')), 0)::float AS commissions,
                COALESCE(SUM(COALESCE(rf.amt, CASE WHEN o."paymentStatus" = 'refunded' THEN COALESCE(o."refundAmount", o.total, 0) ELSE 0 END)), 0)::float AS refunds
         FROM orders o LEFT JOIN vendors v ON v.id::text = o."vendorId"::text
         LEFT JOIN categories oc ON oc.id::text = v."categoryId"::text
         ${orderTermsJoinSql}
         ${refundJoinSql('"orderId"::text = o.id::text')}
         WHERE ($6::text IS NULL OR COALESCE(v."categoryId"::text, 'unknown') = $6::text)
         ${rangeTail(orderDay, 'o."vendorId"')}${nOrdVend}
         GROUP BY o."vendorId", cat`,
        pOrdVend,
      ),
      // Priorities audit 2026-12-15: booking refunds were invisible
      // in every report total — this query filtered cancelled rows
      // out (a refunded booking IS cancelled) and had no refunds
      // column, so totals.refunds/windows.refunds counted orders
      // only while refundsOwed (refund_requests) included bookings.
      // Now bookings/revenue count non-cancelled rows (FILTER, same
      // numbers as before) and refunds sums the approved refund
      // amount over ALL rows, mirroring ordersByVendor; HAVING
      // keeps cancelled-without-refund vendors from sprouting
      // zero rows under a date/narrow filter.
      this.ds.query<
        {
          vid: string;
          cat: string;
          bookings: number;
          revenue: number;
          commissions: number;
          refunds: number;
        }[]
      >(
        // adv5 P2-7: vendor rows carry the VENDOR's category first
        // (like revenueReport/refundsOwed) — resource-first split
        // one activity into several rows and stranded refundsOwed
        // on a third. Headline bySection keeps resource category.
        `SELECT COALESCE(b."vendorId", r."vendorId") AS vid, COALESCE(v."categoryId"::text, r."categoryId"::text, pv."categoryId"::text, 'unknown') AS cat,
                COUNT(*) FILTER (WHERE b.status <> 'cancelled')::int AS bookings,
                COALESCE(SUM(b."totalPrice") FILTER (WHERE b.status <> 'cancelled'), 0)::float AS revenue,
                COALESCE(SUM(${bookingCommissionSql}), 0)::float AS commissions,
                COALESCE(SUM(COALESCE(rf.amt, CASE WHEN b."paymentStatus" = 'refunded' THEN COALESCE(NULLIF(b."paidAmount", 0), b."totalPrice", 0) ELSE 0 END)), 0)::float AS refunds
         FROM bookings b
         LEFT JOIN bookable_resources r ON r.id::text = b."resourceId"::text
         LEFT JOIN vendors v ON v.id::text = COALESCE(b."vendorId", r."vendorId")
         LEFT JOIN products p ON p.id::text = b."productId"::text
         LEFT JOIN vendors pv ON pv.id = p."vendorId"
         ${bookingTermsJoinSql}
         ${refundJoinSql('"bookingId"::text = b.id::text')}
         WHERE COALESCE(b."vendorId", r."vendorId") IS NOT NULL
           AND ($6::text IS NULL OR COALESCE(v."categoryId"::text, r."categoryId"::text, pv."categoryId"::text, 'unknown') = $6::text)
           ${rangeTail('b."date"', 'COALESCE(b."vendorId", r."vendorId")')}${nBookVend}
         GROUP BY vid, cat
         HAVING COUNT(*) FILTER (WHERE b.status <> 'cancelled') > 0
             OR COALESCE(SUM(COALESCE(rf.amt, CASE WHEN b."paymentStatus" = 'refunded' THEN COALESCE(NULLIF(b."paidAmount", 0), b."totalPrice", 0) ELSE 0 END)), 0) > 0`,
        pBookVend,
      ),
      this.ds.query<
        { d: string; orders: number; refunds: number; rx: number }[]
      >(
        `SELECT ${orderDay}::text AS d,
                COUNT(*) FILTER (WHERE o.status <> 'cancelled')::int AS orders,
                COALESCE(SUM(COALESCE(rf.amt, CASE WHEN o."paymentStatus" = 'refunded' THEN COALESCE(o."refundAmount", o.total, 0) ELSE 0 END)), 0)::float AS refunds,
                COUNT(*) FILTER (WHERE o.status <> 'cancelled' AND v."categoryId" = $7::text)::int AS rx
         FROM orders o LEFT JOIN vendors v ON v.id::text = o."vendorId"::text
         ${refundJoinSql('"orderId"::text = o.id::text')}
         WHERE ($6::text IS NULL OR COALESCE(v."categoryId"::text, 'unknown') = $6::text)
         ${rangeTail(orderDay, 'o."vendorId"')}${nOrdDay}
         GROUP BY d ORDER BY d`,
        pOrdDay,
      ),
      // Same booking-refund fix for the windows: refunds bucket by
      // the booking's Cairo creation day (like orders), bookings
      // still count non-cancelled only.
      this.ds.query<
        { d: string; rtype: string | null; bookings: number; refunds: number }[]
      >(
        `SELECT (b."createdAt" AT TIME ZONE 'Africa/Cairo')::date::text AS d, r."type" AS rtype,
                COUNT(*) FILTER (WHERE b.status <> 'cancelled')::int AS bookings,
                COALESCE(SUM(COALESCE(rf.amt, CASE WHEN b."paymentStatus" = 'refunded' THEN COALESCE(NULLIF(b."paidAmount", 0), b."totalPrice", 0) ELSE 0 END)), 0)::float AS refunds
         FROM bookings b
         LEFT JOIN bookable_resources r ON r.id::text = b."resourceId"::text
         LEFT JOIN vendors v ON v.id::text = COALESCE(b."vendorId", r."vendorId")
         LEFT JOIN products p ON p.id::text = b."productId"::text
         LEFT JOIN vendors pv ON pv.id = p."vendorId"
         ${refundJoinSql('"bookingId"::text = b.id::text')}
         WHERE COALESCE(b."vendorId", r."vendorId") IS NOT NULL
           AND ($6::text IS NULL OR COALESCE(r."categoryId"::text, v."categoryId"::text, pv."categoryId"::text, 'unknown') = $6::text)
           ${rangeTail('b."date"', 'COALESCE(b."vendorId", r."vendorId")')}${nBookDay}
         GROUP BY d, rtype ORDER BY d`,
        pBookDay,
      ),
      this.ds.query<{ vid: string; d: string; remaining: number }[]>(
        `SELECT rr."vendorId" AS vid, (rr."createdAt" AT TIME ZONE 'Africa/Cairo')::date::text AS d,
                SUM(GREATEST(0, COALESCE(ls.s, 0)))::float AS remaining
         FROM refund_requests rr
         LEFT JOIN (SELECT "refundRequestId", SUM(amount) AS s FROM wallet_ledger WHERE "refundRequestId" IS NOT NULL GROUP BY "refundRequestId") ls
           ON ls."refundRequestId"::text = rr.id::text
         WHERE rr.status IN ('approved', 'cash_pending_admin', 'disputed')${nRefOwed}
         GROUP BY rr."vendorId", d`,
        pRefOwed,
      ),
      // F-A3 (audit-decisions-6) — طلبات الاسترداد الـ pending
      // (لسه بلا قرار): مجموع مبالغها لكل تاجر/يوم، سطر مستقل
      // «مستحق معلّق» — لا تدخل refunds ولا refundsOwed ولا netDue.
      this.ds.query<{ vid: string; d: string; pending: number }[]>(
        `SELECT rr."vendorId" AS vid, (rr."createdAt" AT TIME ZONE 'Africa/Cairo')::date::text AS d,
                COALESCE(SUM(rr.amount), 0)::float AS pending
         FROM refund_requests rr
         WHERE rr.status = 'pending'${nRefPend}
         GROUP BY rr."vendorId", d`,
        pRefPend,
      ),
      this.ds.query<
        { d: string; kind: 'orders' | 'bookings'; n: number; revenue: number }[]
      >(
        // Priorities audit 2026-12-15 — the paid cards are COLLECTED
        // money, and two collected streams were invisible: (1) a
        // delivered COD order (cash collected, paymentStatus stays
        // 'pending_cod' by design — commission and vendorAccount
        // already count it), bucketed by delivery day; (2) a
        // partially_paid booking's confirmed deposit (and a split
        // booking's balance on ITS day, mirroring
        // finance bookingPaymentParts: online part at paidAt, rest
        // at balancePaidAt; legacy paid rows with paidAmount=0 fall
        // back to totalPrice). Adv4 P2-11: split deposit is NET of
        // approved refunds (capped at the deposit) and the balance
        // segment counts the balance actually collected (original
        // pre-acceptance balance when the refund came after
        // collection), not the shrunk current balanceDue. Refunds stay their own line (gross
        // collected here, refunds separate — same split as
        // vendorAccount sales/returns). Booking count n counts the
        // booking once, on its first part.
        `SELECT d, kind, SUM(n)::int AS n, SUM(revenue)::float AS revenue FROM (
           SELECT ((COALESCE(o."paidAt", (SELECT MAX(dv."deliveredAt") FROM deliveries dv WHERE dv."orderId"::text = o.id::text OR dv."groupOrderIds" @> jsonb_build_array(o.id::text)), o."createdAt") AT TIME ZONE 'Africa/Cairo')::date)::text AS d, 'orders' AS kind, COUNT(*)::int AS n, COALESCE(SUM(o.total), 0)::float AS revenue
           FROM orders o LEFT JOIN vendors v ON v.id::text = o."vendorId"::text
           WHERE (o."paymentStatus" = 'paid' OR (o."paymentStatus" = 'pending_cod' AND o.status = 'delivered'))
             AND COALESCE(o."paymentModeSnapshot", '') NOT IN ('split_cash', 'split_online')
             AND o.status NOT IN ('cancelled', 'refunded')
             AND ($6::text IS NULL OR COALESCE(v."categoryId"::text, 'unknown') = $6::text)
             AND ($1::date IS NULL OR (COALESCE(o."paidAt", (SELECT MAX(dv."deliveredAt") FROM deliveries dv WHERE dv."orderId"::text = o.id::text OR dv."groupOrderIds" @> jsonb_build_array(o.id::text)), o."createdAt") AT TIME ZONE 'Africa/Cairo')::date >= $1::date)
             AND ($2::date IS NULL OR (COALESCE(o."paidAt", (SELECT MAX(dv."deliveredAt") FROM deliveries dv WHERE dv."orderId"::text = o.id::text OR dv."groupOrderIds" @> jsonb_build_array(o.id::text)), o."createdAt") AT TIME ZONE 'Africa/Cairo')::date <= $2::date)
             AND (NOT $3::boolean OR o."vendorId" = ANY($4::text[])) AND NOT $5::boolean${nPaidOrd}
           GROUP BY d
           UNION ALL
           SELECT ((COALESCE(o."paidAt", o."createdAt") AT TIME ZONE 'Africa/Cairo')::date)::text AS d, 'orders' AS kind, COUNT(*)::int AS n, COALESCE(SUM(GREATEST(0, (o."amountDueNow" - COALESCE(o."walletCreditApplied", 0)) - LEAST(o."amountDueNow" - COALESCE(o."walletCreditApplied", 0), COALESCE((SELECT SUM(rr.amount) FROM refund_requests rr WHERE rr."orderId"::text = o.id::text AND rr.status IN ('approved','cash_pending_admin','settled_cash','settled_wallet','settled_customer','disputed')), 0)))), 0)::float AS revenue
           FROM orders o LEFT JOIN vendors v ON v.id::text = o."vendorId"::text
           WHERE o."paymentModeSnapshot" IN ('split_cash', 'split_online')
             AND o."paymentStatus" IN ('paid', 'partially_paid')
             AND COALESCE(o."amountDueNow", 0) > 0
             AND o.status NOT IN ('cancelled', 'refunded')
             AND ($6::text IS NULL OR COALESCE(v."categoryId"::text, 'unknown') = $6::text)
             AND ($1::date IS NULL OR (COALESCE(o."paidAt", o."createdAt") AT TIME ZONE 'Africa/Cairo')::date >= $1::date)
             AND ($2::date IS NULL OR (COALESCE(o."paidAt", o."createdAt") AT TIME ZONE 'Africa/Cairo')::date <= $2::date)
             AND (NOT $3::boolean OR o."vendorId" = ANY($4::text[])) AND NOT $5::boolean${nPaidOrdDep}
           GROUP BY d
           UNION ALL
           SELECT ((COALESCE(o."balancePaidAt", (SELECT MAX(dv."deliveredAt") FROM deliveries dv WHERE dv."orderId"::text = o.id::text OR dv."groupOrderIds" @> jsonb_build_array(o.id::text)), o."paidAt", o."createdAt") AT TIME ZONE 'Africa/Cairo')::date)::text AS d, 'orders' AS kind, 0::int AS n, COALESCE(SUM(GREATEST(COALESCE(o."balanceDue", 0), COALESCE((SELECT MAX(rr."originalTotal") FROM refund_requests rr WHERE rr."orderId"::text = o.id::text AND rr."createdAt" >= COALESCE(o."balancePaidAt", (SELECT MAX(dv."deliveredAt") FROM deliveries dv WHERE dv."orderId"::text = o.id::text OR dv."groupOrderIds" @> jsonb_build_array(o.id::text)), o."paidAt", o."createdAt")), 0) - o."amountDueNow", 0)), 0)::float AS revenue
           FROM orders o LEFT JOIN vendors v ON v.id::text = o."vendorId"::text
           WHERE o."paymentModeSnapshot" IN ('split_cash', 'split_online')
             AND o."paymentStatus" IN ('paid', 'partially_paid')
             AND ((o."paymentModeSnapshot" = 'split_cash' AND o.status = 'delivered') OR o."balancePaidAt" IS NOT NULL)
             AND o.status NOT IN ('cancelled', 'refunded')
             AND ($6::text IS NULL OR COALESCE(v."categoryId"::text, 'unknown') = $6::text)
             AND ($1::date IS NULL OR (COALESCE(o."balancePaidAt", (SELECT MAX(dv."deliveredAt") FROM deliveries dv WHERE dv."orderId"::text = o.id::text OR dv."groupOrderIds" @> jsonb_build_array(o.id::text)), o."paidAt", o."createdAt") AT TIME ZONE 'Africa/Cairo')::date >= $1::date)
             AND ($2::date IS NULL OR (COALESCE(o."balancePaidAt", (SELECT MAX(dv."deliveredAt") FROM deliveries dv WHERE dv."orderId"::text = o.id::text OR dv."groupOrderIds" @> jsonb_build_array(o.id::text)), o."paidAt", o."createdAt") AT TIME ZONE 'Africa/Cairo')::date <= $2::date)
             AND (NOT $3::boolean OR o."vendorId" = ANY($4::text[])) AND NOT $5::boolean${nPaidOrdBal}
           GROUP BY d
           UNION ALL
           SELECT ((COALESCE(CASE WHEN COALESCE(b."paidOnlineAmount", 0) > 0 THEN b."paidAt" WHEN COALESCE(b."paidAmount", 0) > 0 THEN COALESCE(b."balancePaidAt", b."paidAt") ELSE b."paidAt" END, b."createdAt") AT TIME ZONE 'Africa/Cairo')::date)::text AS d, 'bookings' AS kind, COUNT(*)::int AS n,
                  COALESCE(SUM(CASE WHEN COALESCE(b."paidOnlineAmount", 0) > 0 THEN b."paidOnlineAmount" WHEN COALESCE(b."paidAmount", 0) > 0 THEN b."paidAmount" ELSE b."totalPrice" END), 0)::float AS revenue
           FROM bookings b
           LEFT JOIN bookable_resources r ON r.id::text = b."resourceId"::text
           LEFT JOIN vendors v ON v.id::text = COALESCE(b."vendorId", r."vendorId")
           LEFT JOIN products p ON p.id::text = b."productId"::text
           LEFT JOIN vendors pv ON pv.id = p."vendorId"
           WHERE b."paymentStatus" IN ('paid', 'partially_paid') AND b.status NOT IN ('cancelled', 'refunded')
             AND ($6::text IS NULL OR COALESCE(r."categoryId"::text, v."categoryId"::text, pv."categoryId"::text, 'unknown') = $6::text)
             AND ($1::date IS NULL OR (COALESCE(CASE WHEN COALESCE(b."paidOnlineAmount", 0) > 0 THEN b."paidAt" WHEN COALESCE(b."paidAmount", 0) > 0 THEN COALESCE(b."balancePaidAt", b."paidAt") ELSE b."paidAt" END, b."createdAt") AT TIME ZONE 'Africa/Cairo')::date >= $1::date)
             AND ($2::date IS NULL OR (COALESCE(CASE WHEN COALESCE(b."paidOnlineAmount", 0) > 0 THEN b."paidAt" WHEN COALESCE(b."paidAmount", 0) > 0 THEN COALESCE(b."balancePaidAt", b."paidAt") ELSE b."paidAt" END, b."createdAt") AT TIME ZONE 'Africa/Cairo')::date <= $2::date)
             AND (NOT $3::boolean OR COALESCE(b."vendorId", r."vendorId") = ANY($4::text[])) AND NOT $5::boolean${nPaidBook}
           GROUP BY d
           UNION ALL
           SELECT ((COALESCE(b."balancePaidAt", b."paidAt", b."createdAt") AT TIME ZONE 'Africa/Cairo')::date)::text AS d, 'bookings' AS kind, 0::int AS n,
                  COALESCE(SUM(b."paidAmount" - b."paidOnlineAmount"), 0)::float AS revenue
           FROM bookings b
           LEFT JOIN bookable_resources r ON r.id::text = b."resourceId"::text
           LEFT JOIN vendors v ON v.id::text = COALESCE(b."vendorId", r."vendorId")
           LEFT JOIN products p ON p.id::text = b."productId"::text
           LEFT JOIN vendors pv ON pv.id = p."vendorId"
           WHERE b."paymentStatus" IN ('paid', 'partially_paid') AND b.status NOT IN ('cancelled', 'refunded')
             AND COALESCE(b."paidOnlineAmount", 0) > 0 AND COALESCE(b."paidAmount", 0) > COALESCE(b."paidOnlineAmount", 0)
             AND ($6::text IS NULL OR COALESCE(r."categoryId"::text, v."categoryId"::text, pv."categoryId"::text, 'unknown') = $6::text)
             AND ($1::date IS NULL OR (COALESCE(b."balancePaidAt", b."paidAt", b."createdAt") AT TIME ZONE 'Africa/Cairo')::date >= $1::date)
             AND ($2::date IS NULL OR (COALESCE(b."balancePaidAt", b."paidAt", b."createdAt") AT TIME ZONE 'Africa/Cairo')::date <= $2::date)
             AND (NOT $3::boolean OR COALESCE(b."vendorId", r."vendorId") = ANY($4::text[])) AND NOT $5::boolean${nPaidBookRest}
           GROUP BY d
         ) u GROUP BY d, kind ORDER BY d, kind`,
        pPaid,
      ),
    ]);
    return {
      headline: {
        total: headSections.reduce((sum, r) => sum + r.n, 0),
        bySection: headSections,
        ordersTotal: headOrders[0]?.orders_total ?? 0,
        ordersCancelled: headOrders[0]?.orders_cancelled ?? 0,
      },
      ordersByVendor,
      bookingsByVendor,
      ordersByDay,
      bookingsByDay,
      refundsOwed,
      pendingRefunds,
      paidByDay,
    };
  }

  /** Shared filter resolution for the two admin reports (bookingsCounts /
   *  revenueReport): the category slug/name/UUID → UUID (fix round 15,
   *  R-16), the vendor allow-list (a vendor row id, or an owning user's
   *  id — both his activities match), and the small lookup maps the row
   *  builders need. The heavy tables (orders/bookings) are never loaded
   *  here — reportAggregates above aggregates them in SQL. */
  private async reportFilterContext(opts: ReportFilterOpts) {
    // adv-extra P2-3: repeated/bracket filter param (?vendorId=a&
    // vendorId=b) arrives as array/object — Arabic 400, never a
    // TypeError 500 from .trim() deeper in.
    try {
      assertScalarReportFilters(opts);
    } catch {
      throw new BadRequestException(
        'فلتر التقرير لازم يكون قيمة واحدة — شيل التكرار وحاول تاني',
      );
    }
    // Ultimate-business audit: invalid dates reached SQL ::date casts
    // (500); validate like finance.parseRange.
    if (
      (opts.from && !isRealDateStr(opts.from)) ||
      (opts.to && !isRealDateStr(opts.to))
    ) {
      throw new BadRequestException(
        'التاريخ غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD',
      );
    }
    if (opts.from && opts.to && opts.from > opts.to) {
      throw new BadRequestException(
        'تاريخ البدء لازم يكون قبل تاريخ النهاية أو يساويها',
      );
    }
    // Capacity P1-4: lookup maps need id/name/slug only — full rows
    // (vendor payment details, user password hashes) crossed the
    // pooler on every report request.
    const cats = await this.categories.find({
      select: { id: true, nameAr: true, slug: true },
    });
    const categoryId = this.resolveCategoryId(opts.category, cats);
    const categoryUnresolvable = !!opts.category?.trim() && !categoryId;
    const vendors = await this.ds.getRepository(Vendor).find({
      select: {
        id: true,
        ownerId: true,
        categoryId: true,
        nameAr: true,
        nameEn: true,
        revenueModel: true,
      },
    });
    const venById = new Map(vendors.map((v) => [v.id, v]));
    const catName = new Map(cats.map((c) => [c.id, c.nameAr]));
    const catSlug = new Map(cats.map((c) => [c.id, c.slug]));
    const globalPct = await this.globalCommissionPercent();
    // Ultimate-business audit: an unknown vendorId/ownerId used to
    // leave the set empty = "no restriction", returning EVERY vendor;
    // vendorId+ownerId unioned instead of intersecting. A supplied
    // filter that matches nothing must match nothing.
    // Phase8-A: vendorName/activity/customer/courier/company/time.
    // DB loads OUTSIDE the parse-error catch (audit finding 3): a DB
    // failure must surface as 500, not a misleading 400 "invalid time".
    // adv7 P2-6: couriers/companies/users were loaded WHOLE on
    // every report + export. Now: couriers/companies only when a
    // courier/company filter is active; users only vendor owners
    // (row titles + vendorName search) plus the exact customer /
    // courier-name / customer-name candidates the filters need.
    const courierFilterActive = !!(
      opts.courierId?.trim() ||
      opts.courierName?.trim() ||
      opts.companyId?.trim() ||
      opts.companyName?.trim() ||
      opts.company?.trim()
    );
    const companyFilterActive = !!(
      opts.companyId?.trim() ||
      opts.companyName?.trim() ||
      opts.company?.trim()
    );
    const [couriers, companies] = await Promise.all([
      courierFilterActive
        ? this.ds.getRepository(Courier).find({
            select: { id: true, userId: true, company: true, companyId: true },
          })
        : Promise.resolve([] as Courier[]),
      companyFilterActive
        ? this.ds.getRepository(DeliveryCompany).find({
            select: { id: true, name: true },
          })
        : Promise.resolve([] as DeliveryCompany[]),
    ]);
    const wantedUserIds = new Set<string>(
      vendors.map((v) => v.ownerId).filter(Boolean),
    );
    if (opts.customerId?.trim()) wantedUserIds.add(opts.customerId.trim());
    if (opts.courierName?.trim())
      for (const c of couriers) if (c.userId) wantedUserIds.add(c.userId);
    let users = wantedUserIds.size
      ? await this.users.find({
          where: [...wantedUserIds].map((id) => ({ id })),
          select: { id: true, fullName: true, gender: true },
        })
      : [];
    if (opts.customerName?.trim()) {
      // Folded-name candidates in SQL (same folding as normName),
      // exact match re-verified by resolveReportFilters.
      // adv8 P2-4: SQL now also collapses whitespace runs like
      // normName (a stored double-space name was unfindable), and
      // candidates are scanned in ordered batches keeping only
      // exact JS matches — the old unordered take(5000) silently
      // dropped the intended customer behind a common name.
      const needle = normName(opts.customerName);
      if (needle && typeof this.users.createQueryBuilder === 'function') {
        const seen = new Set(users.map((u) => u.id));
        const BATCH = 5000;
        for (let offset = 0; ; offset += BATCH) {
          const cands = await this.users
            .createQueryBuilder('u')
            .select(['u.id', 'u.fullName', 'u.gender'])
            .where(
              `translate(lower(regexp_replace(regexp_replace(COALESCE(u."fullName", ''), '[ً-ٰٟـ]', '', 'g'), '\\s+', ' ', 'g')), 'إأآةىؤئ', 'اااهيوي') LIKE :needle`,
              { needle: `%${needle.replace(/[%_\\]/g, '\\$&')}%` },
            )
            .orderBy('u.id', 'ASC')
            .take(BATCH)
            .skip(offset)
            .getMany();
          for (const c of cands) {
            if (!seen.has(c.id) && nameMatches(c.fullName, opts.customerName)) {
              seen.add(c.id);
              users.push(c);
            }
          }
          if (cands.length < BATCH) break;
        }
      } else if (needle) {
        const all = await this.users.find({
          select: { id: true, fullName: true, gender: true },
        });
        const seen = new Set(users.map((u) => u.id));
        users = [...users, ...all.filter((u) => !seen.has(u.id))];
      }
    }
    const userById = new Map(users.map((u) => [u.id, u]));
    let narrow: ResolvedReportFilters;
    try {
      narrow = resolveReportFilters(opts, {
        vendors,
        users,
        couriers,
        companies,
        categories: cats,
      });
    } catch (e) {
      if (
        e instanceof Error &&
        e.message.startsWith('INVALID_REPORT_FILTER_PARAM')
      ) {
        throw new BadRequestException(
          'فلتر التقرير لازم يكون قيمة واحدة — شيل التكرار وحاول تاني',
        );
      }
      if (e instanceof Error && e.message.startsWith('INVALID_CLOCK')) {
        throw new BadRequestException(
          'الوقت غير صحيح — اكتب وقتًا بصيغة HH:MM والبداية قبل النهاية أو تساويها',
        );
      }
      throw e;
    }
    const vendorFilterActive = !!(
      opts.vendorId ||
      opts.ownerId ||
      narrow.vendorNameIds
    );
    let allowedVendorIds: Set<string> | null = null;
    if (opts.vendorId) {
      allowedVendorIds = new Set<string>();
      if (venById.has(opts.vendorId)) allowedVendorIds.add(opts.vendorId);
      else
        for (const v of vendors)
          if (v.ownerId === opts.vendorId) allowedVendorIds.add(v.id);
    }
    if (opts.ownerId) {
      const byOwner = new Set(
        vendors.filter((v) => v.ownerId === opts.ownerId).map((v) => v.id),
      );
      allowedVendorIds = allowedVendorIds
        ? new Set([...allowedVendorIds].filter((id) => byOwner.has(id)))
        : byOwner;
    }
    if (narrow.vendorNameIds) {
      allowedVendorIds = allowedVendorIds
        ? new Set(
            [...allowedVendorIds].filter((id) => narrow.vendorNameIds!.has(id)),
          )
        : narrow.vendorNameIds;
    }
    const allowed = allowedVendorIds ?? new Set<string>();
    const matchVendor = (vendorId: string | null | undefined) => {
      if (!vendorId) return false;
      if (vendorFilterActive && !allowed.has(vendorId)) return false;
      return true;
    };
    return {
      cats,
      categoryId,
      categoryUnresolvable,
      vendors,
      users,
      venById,
      userById,
      catName,
      catSlug,
      globalPct,
      allowedVendorIds: allowed,
      vendorFilterActive,
      matchVendor,
      pharmCatId: this.resolveCategoryId('pharmacies', cats),
      narrow,
    };
  }

  /** عزل التقارير (تدقيق 2026-12-14): موظف مقيّد بنطاق نشاط
   *  يحمل admin.reports كان يقرأ تقرير المنصة كله بلا فلتر —
   *  الحارس لا يجد vendorId فيمرّر، والخدمة لا تعرف النطاق.
   *  النطاق يُفرض هنا: فلتر نشاط آخر 403، وفلتر مالك آخر يطابق
   *  لا شيء، وبلا فلتر يصبح النطاق هو الفلتر. */
  private async scopedReportOpts(opts: ReportFilterOpts, caller?: AuthedUser) {
    try {
      assertScalarReportFilters(opts);
    } catch {
      throw new BadRequestException(
        'فلتر التقرير لازم يكون قيمة واحدة — شيل التكرار وحاول تاني',
      );
    }
    // Never trust a client-supplied scope marker.
    opts = { ...opts, __scopeVendorId: undefined };
    if (!caller) return opts;
    const eff = await effectivePermissions(this.ds, caller);
    const scope = eff.scopeVendorId;
    if (!scope) return opts;
    if (
      (opts.vendorId && opts.vendorId !== scope) ||
      (opts.activityId && opts.activityId !== scope)
    ) {
      throw new ForbiddenException(
        'صلاحياتك مقصورة على نشاطك المسند إليك — النشاط ده بره نطاقك',
      );
    }
    if (opts.ownerId) {
      const v = await this.ds
        .getRepository(Vendor)
        .findOne({ where: { id: scope } });
      if (!v || v.ownerId !== opts.ownerId) {
        return {
          ...opts,
          vendorId: '00000000-0000-4000-8000-000000000000',
          ownerId: undefined,
          __scopeVendorId: scope,
        };
      }
    }
    return {
      ...opts,
      vendorId: scope,
      ownerId: undefined,
      __scopeVendorId: scope,
    };
  }

  async bookingsCounts(opts: ReportFilterOpts = {}, caller?: AuthedUser) {
    opts = await this.scopedReportOpts(opts, caller);
    const ctx = await this.reportFilterContext(opts);
    const {
      categoryId,
      categoryUnresolvable,
      vendors,
      venById,
      userById,
      catName,
      catSlug,
      globalPct,
    } = ctx;
    const agg = await this.reportAggregates({
      categoryId,
      unresolvable: categoryUnresolvable,
      vendorIds: [...ctx.allowedVendorIds],
      vendorFilterActive: ctx.vendorFilterActive,
      from: opts.from ?? null,
      to: opts.to ?? null,
      globalPct,
      pharmCatId: ctx.pharmCatId,
      headlineVendorId: opts.__scopeVendorId ?? null,
      customerIds: ctx.narrow?.customerIds ?? null,
      courierIds: ctx.narrow?.courierIds ?? null,
      timeFrom: ctx.narrow?.timeFrom ?? null,
      timeTo: ctx.narrow?.timeTo ?? null,
    });
    // Headline counts over the SAME filtered set as rows/totals
    // (category/vendor/date/customer/courier/company/time + scope).
    let total = 0;
    const bySection: Record<string, number> = {};
    const byType: Record<string, number> = {};
    for (const row of agg.headline.bySection) {
      total += row.n;
      // Fix round 2 (D9d) — the section resolves resource, then vendor,
      // then the booking product's vendor; unresolvable → «غير مصنّف».
      const section = row.cat ? (catName.get(row.cat) ?? row.cat) : 'غير مصنّف';
      bySection[section] = (bySection[section] ?? 0) + row.n;
      if (row.rtype) byType[row.rtype] = (byType[row.rtype] ?? 0) + row.n;
    }
    const ordersTotal = agg.headline.ordersTotal;
    const ordersCancelled = agg.headline.ordersCancelled;
    const inRange = (day: string | null | undefined) => {
      if (!day) return false;
      const d = day.slice(0, 10);
      if (opts.from && d < opts.from) return false;
      if (opts.to && d > opts.to) return false;
      return true;
    };
    type Row = {
      vendorId: string;
      vendorName: string;
      ownerName: string | null;
      ownerTitle: string | null;
      category: string;
      categoryName: string;
      revenueModel: string;
      bookings: number;
      orders: number;
      revenue: number;
      commissions: number;
      refunds: number;
      refundsOwed: number;
      pendingOwed: number;
    };
    const rows = new Map<string, Row>();
    const ensure = (vendorId: string, category: string): Row => {
      const key = `${vendorId}::${category}`;
      let row = rows.get(key);
      if (!row) {
        const v = venById.get(vendorId);
        const _rowOwner = v ? userById.get(v.ownerId) : null;
        row = {
          vendorId,
          vendorName: v?.nameAr ?? '—',
          ownerName: _rowOwner?.fullName ?? null,
          ownerTitle: vendorTitleFor(
            catSlug.get(category) ?? null,
            normalizeGender(_rowOwner?.gender),
          ),
          category,
          categoryName: catName.get(category) ?? category,
          revenueModel: (v as Vendor)?.revenueModel ?? 'subscription',
          bookings: 0,
          orders: 0,
          revenue: 0,
          commissions: 0,
          refunds: 0,
          refundsOwed: 0,
          pendingOwed: 0,
        };
        rows.set(key, row);
      }
      return row;
    };
    for (const b of agg.bookingsByVendor) {
      const row = ensure(b.vid, b.cat);
      row.bookings += b.bookings;
      row.revenue += Number(b.revenue ?? 0);
      row.commissions += Number(b.commissions ?? 0);
      row.refunds += Number(b.refunds ?? 0);
    }
    for (const o of agg.ordersByVendor) {
      const row = ensure(o.vid, o.cat);
      row.refunds += Number(o.refunds ?? 0);
      row.orders += o.orders;
      row.revenue += Number(o.revenue ?? 0);
      row.commissions += Number(o.commissions ?? 0);
    }
    // R35 (D-3) — refundsOwed, gated like the rows above (request
    // creation day + vendor + category).
    for (const rr of agg.refundsOwed) {
      if (!inRange(rr.d)) continue;
      if (!ctx.matchVendor(rr.vid)) continue;
      const v = venById.get(rr.vid);
      const category = v?.categoryId ?? 'unknown';
      if (categoryUnresolvable || (categoryId && category !== categoryId))
        continue;
      ensure(rr.vid, category).refundsOwed += Number(rr.remaining ?? 0);
    }
    // F-A3 (audit-decisions-6) — pendingOwed «مستحق معلّق»: طلبات
    // استرداد لسه بلا قرار (status 'pending')، بنفس بوابات
    // refundsOwed (يوم الإنشاء + التاجر + القسم) — سطر مستقل، لا
    // تدخل refunds (المرتجع فعلًا) ولا refundsOwed (المعتمد لسه
    // ما اتدفعش) ولا netDue.
    for (const pr of agg.pendingRefunds) {
      if (!inRange(pr.d)) continue;
      if (!ctx.matchVendor(pr.vid)) continue;
      const v = venById.get(pr.vid);
      const category = v?.categoryId ?? 'unknown';
      if (categoryUnresolvable || (categoryId && category !== categoryId))
        continue;
      ensure(pr.vid, category).pendingOwed += Number(pr.pending ?? 0);
    }
    // Fix round 14, B6 — with NO date filter, a matching merchant
    // appears even with zero bookings/orders (a zero row per activity).
    if (!opts.from && !opts.to && !ctx.narrow?.narrowActive) {
      const candidates = vendors.filter((v) => {
        if (categoryUnresolvable) return false;
        if (ctx.vendorFilterActive && !ctx.allowedVendorIds.has(v.id))
          return false;
        if (categoryId && v.categoryId !== categoryId) return false;
        return true;
      });
      for (const v of candidates) ensure(v.id, v.categoryId);
    }
    const byVendorArr = [...rows.values()].sort((a, b) =>
      (a.vendorName + a.categoryName).localeCompare(
        b.vendorName + b.categoryName,
        'ar',
      ),
    );
    // R2-D102: مجاميع المال للقرش — جمع float لقروش مقرَّبة لا
    // يطبع 15.000000001 في JSON/CSV.
    for (const r of byVendorArr) {
      r.revenue = round2(r.revenue);
      r.commissions = round2(r.commissions);
      r.refunds = round2(r.refunds);
      r.refundsOwed = round2(r.refundsOwed);
      r.pendingOwed = round2(r.pendingOwed);
    }
    // R35 (D-3) — `totals` is the exact sum of the byVendor rows.
    const totals = byVendorArr.reduce(
      (t, r) => ({
        bookings: t.bookings + r.bookings,
        orders: t.orders + r.orders,
        revenue: t.revenue + r.revenue,
        commissions: t.commissions + r.commissions,
        refunds: t.refunds + r.refunds,
        refundsOwed: t.refundsOwed + r.refundsOwed,
        pendingOwed: t.pendingOwed + r.pendingOwed,
      }),
      {
        bookings: 0,
        orders: 0,
        revenue: 0,
        commissions: 0,
        refunds: 0,
        refundsOwed: 0,
        pendingOwed: 0,
      },
    );
    totals.revenue = round2(totals.revenue);
    totals.commissions = round2(totals.commissions);
    totals.refunds = round2(totals.refunds);
    totals.refundsOwed = round2(totals.refundsOwed);
    totals.pendingOwed = round2(totals.pendingOwed);
    // Fix round 23 (X2) / fix round 24 (Y1) — windowed aggregates over
    // the SAME filtered rows as `rows` above, bucketed by CREATION day
    // (dayStr(createdAt), Africa/Cairo) for both orders and bookings.
    // Sections audit: outings (section 19, Ahmed 2026-12-09 — «عدّاد
    // حجوزات القسم منفصل في التقارير زي باقي الأقسام») and car
    // rental bookings counted in w.bookings but in NO section
    // bucket, so the per-section table never summed to the headline.
    type WindowAgg = {
      orders: number;
      bookings: number;
      sections: {
        fields: number;
        tables: number;
        svc: number;
        med: number;
        rx: number;
        halls: number;
        lessons: number;
        outings: number;
        rental: number;
      };
      refunds: number;
    };
    const blankWindow = (): WindowAgg => ({
      orders: 0,
      bookings: 0,
      sections: {
        fields: 0,
        tables: 0,
        svc: 0,
        med: 0,
        rx: 0,
        halls: 0,
        lessons: 0,
        outings: 0,
        rental: 0,
      },
      refunds: 0,
    });
    const windows = {
      today: blankWindow(),
      week: blankWindow(),
      all: blankWindow(),
    };
    const winTodayStr = dayStr(new Date()) ?? '';
    const winWeekStartDay = addCalendarDays(winTodayStr, -6); // R4-D426: أسبوع تقويمي عبر DST
    const bucket = (
      day: string | null | undefined,
      fn: (w: WindowAgg) => void,
    ) => {
      if (!day) return;
      const d = day.slice(0, 10);
      fn(windows.all);
      if (d === winTodayStr) fn(windows.today);
      if (d >= winWeekStartDay && d <= winTodayStr) fn(windows.week);
    };
    for (const o of agg.ordersByDay) {
      bucket(o.d, (w) => {
        w.orders += o.orders;
        w.sections.rx += o.rx;
        w.refunds += Number(o.refunds ?? 0);
      });
    }
    for (const b of agg.bookingsByDay) {
      bucket(b.d, (w) => {
        w.bookings += b.bookings;
        w.refunds += Number(b.refunds ?? 0);
        if (!b.rtype) w.sections.svc += b.bookings;
        else if (b.rtype === 'field') w.sections.fields += b.bookings;
        else if (b.rtype === 'table') w.sections.tables += b.bookings;
        else if (b.rtype === 'doctor') w.sections.med += b.bookings;
        else if (b.rtype === 'hall') w.sections.halls += b.bookings;
        else if (b.rtype === 'lesson') w.sections.lessons += b.bookings;
        else if (b.rtype === 'outings') w.sections.outings += b.bookings;
        else if (b.rtype === 'rental') w.sections.rental += b.bookings;
      });
    }
    for (const w of [windows.today, windows.week, windows.all])
      w.refunds = round2(w.refunds);
    return {
      total,
      bySection,
      byType,
      ordersTotal,
      ordersCancelled,
      windows,
      note: "total = sum of bySection = totals.bookings and ordersTotal = totals.orders under the SAME filters (category/vendor/activity/date/time/customer/courier/company, incl. «حر»); ordersCancelled counts cancelled orders under those same filters; cancelled bookings excluded from total/bySection/byType. Filtered rows: bookings by booking date, orders by creation date (YYYY-MM-DD inclusive); revenue = إجمالي قيمة الطلبات والحجوزات غير الملغاة (بما فيها غير المدفوعة) — هذا الرقم ليس الإيراد المحصّل؛ الإيراد القانوني = المدفوع فقط (المحصّل فعلًا) (بطاقات today/week/all في revenueReport: مدفوع أونلاين + COD مسلّم + عربون/باقي حجز مؤكد) — C2-DEF-01، الأرقام لم تتغير، التسمية فقط؛ commissions = المحصّل من الطلبات x effective commission % (المدفوع بإجماليه + COD عند التسليم، وغير المدفوع صفر — audit-decisions-6: العمولة تتراكم مع كل دفعة محصّلة)؛ refunds = money ALREADY refunded (refunded orders: refundAmount ?? total) — the same definition revenueReport uses; refundsOwed = money STILL OWED on approved / cash-pending refund requests (wallet-ledger remaining), same definition in both reports; pendingOwed (F-A3) = طلبات استرداد pending لسه بلا قرار — «مستحق معلّق»، سطر مستقل لا يدخل refunds ولا refundsOwed. windows: {today, week, all} x {orders, bookings, sections {fields, tables, svc, med, rx, halls, lessons, outings, rental}, refunds} over the same filtered rows; today = current Cairo calendar day, week = last 7 Cairo calendar days incl. today, all = whole filtered set (incl. future-dated bookings); windows bucket by CREATION day (dayStr(createdAt), Africa/Cairo) for both orders and bookings — a booking made today for a future slot is today's activity — while the from/to filter still gates bookings by slot date, so windows.all === totals; booking sections field→fields, table→tables, doctor→med, hall→halls, lesson→lessons, outings→outings, rental→rental, resource-less service bookings→svc; order sections pharmacy-category vendors→rx; refunds bucketed by the order's Cairo creation day.",
      rows: byVendorArr,
      totals,
      filters: reportFiltersEcho(opts, categoryId),
    };
  }

  async revenueReport(opts: ReportFilterOpts = {}, caller?: AuthedUser) {
    opts = await this.scopedReportOpts(opts, caller);
    const ctx = await this.reportFilterContext(opts);
    const {
      categoryId,
      categoryUnresolvable,
      vendors,
      venById,
      userById,
      catName,
      catSlug,
      globalPct,
    } = ctx;
    const agg = await this.reportAggregates({
      categoryId,
      unresolvable: categoryUnresolvable,
      vendorIds: [...ctx.allowedVendorIds],
      vendorFilterActive: ctx.vendorFilterActive,
      from: opts.from ?? null,
      to: opts.to ?? null,
      globalPct,
      pharmCatId: ctx.pharmCatId,
      customerIds: ctx.narrow?.customerIds ?? null,
      courierIds: ctx.narrow?.courierIds ?? null,
      timeFrom: ctx.narrow?.timeFrom ?? null,
      timeTo: ctx.narrow?.timeTo ?? null,
    });
    const inRange = (day: string | null | undefined) => {
      if (!day) return false;
      const d = day.slice(0, 10);
      if (opts.from && d < opts.from) return false;
      if (opts.to && d > opts.to) return false;
      return true;
    };
    const todayStr = dayStr(new Date()) ?? '';
    const weekStartDay = addCalendarDays(todayStr, -6); // R4-D426: أسبوع تقويمي عبر DST
    const acc = {
      today: { revenue: 0, orders: 0, bookings: 0 },
      week: { revenue: 0, orders: 0, bookings: 0 },
      all: { revenue: 0, orders: 0, bookings: 0 },
    };
    // Fix round 24 (Y1) — one shared week rule with bookingsCounts.
    // The `acc` cards stay COLLECTED-ONLY (paid online + delivered
    // COD + confirmed booking deposit/balance parts — see paidByDay).
    for (const p of agg.paidByDay) {
      const day = p.d;
      if (!inRange(day)) continue;
      acc.all.revenue += Number(p.revenue ?? 0);
      acc.all[p.kind] += p.n;
      if (day === todayStr) {
        acc.today.revenue += Number(p.revenue ?? 0);
        acc.today[p.kind] += p.n;
      }
      if (day && day >= weekStartDay && day <= todayStr) {
        acc.week.revenue += Number(p.revenue ?? 0);
        acc.week[p.kind] += p.n;
      }
    }
    type VendorRow = {
      vendorId: string;
      vendorName: string;
      ownerName: string | null;
      ownerTitle: string | null;
      category: string;
      categoryName: string;
      revenueModel: string;
      revenue: number;
      orders: number;
      bookings: number;
      ordersAll: number;
      bookingsAll: number;
      commissions: number;
      refunds: number;
      refundsOwed: number;
      pendingOwed: number;
      netDue: number;
    };
    const byVendor = new Map<string, VendorRow>();
    const ensureVendor = (vendorId: string): VendorRow => {
      let row = byVendor.get(vendorId);
      if (!row) {
        const v = venById.get(vendorId);
        const category = v?.categoryId ?? 'unknown';
        const _revOwner = v ? userById.get(v.ownerId) : null;
        row = {
          vendorId,
          vendorName: v?.nameAr ?? '—',
          ownerName: _revOwner?.fullName ?? null,
          ownerTitle: vendorTitleFor(
            catSlug.get(category) ?? null,
            normalizeGender(_revOwner?.gender),
          ),
          category,
          categoryName: catName.get(category) ?? category,
          revenueModel: (v as Vendor)?.revenueModel ?? 'subscription',
          revenue: 0,
          orders: 0,
          bookings: 0,
          ordersAll: 0,
          bookingsAll: 0,
          commissions: 0,
          refunds: 0,
          refundsOwed: 0,
          pendingOwed: 0,
          netDue: 0,
        };
        byVendor.set(vendorId, row);
      }
      return row;
    };
    // Fix round 23 (X1) — byVendor counts ALL non-cancelled rows in
    // range (same rule as bookingsCounts), NOT the paid-only `acc`.
    for (const o of agg.ordersByVendor) {
      const row = ensureVendor(o.vid);
      // R35 (D-3) — a refunded order is CANCELLED by refundOrder, so the
      // refund counts here even though revenue/orders skip it.
      row.refunds += Number(o.refunds ?? 0);
      row.revenue += Number(o.revenue ?? 0);
      row.orders += o.orders;
      row.ordersAll += o.orders;
      row.commissions += Number(o.commissions ?? 0);
    }
    for (const b of agg.bookingsByVendor) {
      const row = ensureVendor(b.vid);
      row.revenue += Number(b.revenue ?? 0);
      row.bookings += b.bookings;
      row.bookingsAll += b.bookings;
      row.commissions += Number(b.commissions ?? 0);
      row.refunds += Number(b.refunds ?? 0);
    }
    // R35 (D-3) — `refundsOwed`, same definition as bookingsCounts.
    for (const rr of agg.refundsOwed) {
      if (!inRange(rr.d)) continue;
      if (!ctx.matchVendor(rr.vid)) continue;
      const v = venById.get(rr.vid);
      const category = v?.categoryId ?? 'unknown';
      if (categoryUnresolvable || (categoryId && category !== categoryId))
        continue;
      ensureVendor(rr.vid).refundsOwed += Number(rr.remaining ?? 0);
    }
    // F-A3 (audit-decisions-6) — pendingOwed «مستحق معلّق»، نفس
    // بوابات refundsOwed — سطر مستقل، لا يدخل refunds ولا
    // refundsOwed ولا netDue.
    for (const pr of agg.pendingRefunds) {
      if (!inRange(pr.d)) continue;
      if (!ctx.matchVendor(pr.vid)) continue;
      const v = venById.get(pr.vid);
      const category = v?.categoryId ?? 'unknown';
      if (categoryUnresolvable || (categoryId && category !== categoryId))
        continue;
      ensureVendor(pr.vid).pendingOwed += Number(pr.pending ?? 0);
    }
    // Fix round 14, B6 — with NO date filter, a matching merchant
    // appears even with zero bookings/orders (a zero row per activity).
    if (!opts.from && !opts.to && !ctx.narrow?.narrowActive) {
      const candidates = vendors.filter((v) => {
        if (categoryUnresolvable) return false;
        if (ctx.vendorFilterActive && !ctx.allowedVendorIds.has(v.id))
          return false;
        if (categoryId && v.categoryId !== categoryId) return false;
        return true;
      });
      for (const v of candidates) ensureVendor(v.id);
    }
    for (const row of byVendor.values()) {
      row.revenue = round2(row.revenue);
      row.commissions = round2(row.commissions);
      row.refunds = round2(row.refunds);
      row.refundsOwed = round2(row.refundsOwed);
      row.pendingOwed = round2(row.pendingOwed);
      row.netDue = round2(row.revenue - row.refundsOwed);
    }
    const byVendorArr = [...byVendor.values()].sort((a, b) =>
      (a.vendorName + a.categoryName).localeCompare(
        b.vendorName + b.categoryName,
        'ar',
      ),
    );
    // R35 (D-3) — `totals` is the exact sum of the byVendor rows.
    const totals = byVendorArr.reduce(
      (t, r) => ({
        revenue: t.revenue + r.revenue,
        orders: t.orders + r.orders,
        bookings: t.bookings + r.bookings,
        commissions: t.commissions + r.commissions,
        refunds: t.refunds + r.refunds,
        refundsOwed: t.refundsOwed + r.refundsOwed,
        pendingOwed: t.pendingOwed + r.pendingOwed,
        netDue: t.netDue + r.netDue,
      }),
      {
        revenue: 0,
        orders: 0,
        bookings: 0,
        commissions: 0,
        refunds: 0,
        refundsOwed: 0,
        pendingOwed: 0,
        netDue: 0,
      },
    );
    totals.revenue = round2(totals.revenue);
    totals.commissions = round2(totals.commissions);
    totals.refunds = round2(totals.refunds);
    totals.refundsOwed = round2(totals.refundsOwed);
    totals.pendingOwed = round2(totals.pendingOwed);
    totals.netDue = round2(totals.netDue);
    // R65 — the same sums broken down per revenue model.
    const byModel: Record<
      string,
      {
        vendorCount: number;
        revenue: number;
        orders: number;
        bookings: number;
        commissions: number;
        refunds: number;
        refundsOwed: number;
        pendingOwed: number;
        netDue: number;
      }
    > = {
      subscription: {
        vendorCount: 0,
        revenue: 0,
        orders: 0,
        bookings: 0,
        commissions: 0,
        refunds: 0,
        refundsOwed: 0,
        pendingOwed: 0,
        netDue: 0,
      },
      commission: {
        vendorCount: 0,
        revenue: 0,
        orders: 0,
        bookings: 0,
        commissions: 0,
        refunds: 0,
        refundsOwed: 0,
        pendingOwed: 0,
        netDue: 0,
      },
      both: {
        vendorCount: 0,
        revenue: 0,
        orders: 0,
        bookings: 0,
        commissions: 0,
        refunds: 0,
        refundsOwed: 0,
        pendingOwed: 0,
        netDue: 0,
      },
    };
    for (const r of byVendorArr) {
      const b =
        byModel[r.revenueModel] ??
        (byModel[r.revenueModel] = {
          vendorCount: 0,
          revenue: 0,
          orders: 0,
          bookings: 0,
          commissions: 0,
          refunds: 0,
          refundsOwed: 0,
          pendingOwed: 0,
          netDue: 0,
        });
      b.vendorCount += 1;
      b.revenue += r.revenue;
      b.orders += r.orders;
      b.bookings += r.bookings;
      b.commissions += r.commissions;
      b.refunds += r.refunds;
      b.refundsOwed += r.refundsOwed;
      b.pendingOwed += r.pendingOwed;
      b.netDue += r.netDue;
    }
    // C2-DEF-01 (audit-decisions-6): byVendor/totals revenue هنا هو
    // إجمالي قيمة الطلبات والحجوزات غير الملغاة (بما فيها غير
    // المدفوعة) — أما الإيراد القانوني (المدفوع فقط) فهو بطاقات
    // today/week/all أعلاه (المحصّل فعلًا).
    return {
      ...acc,
      byVendor: byVendorArr,
      totals,
      byModel,
      filters: reportFiltersEcho(opts, categoryId),
      note: 'byVendor/totals revenue = إجمالي قيمة الطلبات والحجوزات غير الملغاة (بما فيها غير المدفوعة)؛ الإيراد القانوني = المدفوع فقط (المحصّل فعلًا) (بطاقات today/week/all: مدفوع أونلاين + COD مسلّم + عربون/باقي حجز مؤكد، والمستردات سطر مستقل). commissions = المحصّل من الطلبات × النسبة الفعالة (غير المدفوع صفر). refunds = المرتجع فعلًا؛ refundsOwed = المعتمد لسه ما اتدفعش؛ pendingOwed (F-A3) = طلبات استرداد pending لسه بلا قرار — «مستحق معلّق»، سطر مستقل.',
    };
  }

  /** جولة إصلاح الأدوار (F16) — عدّادات لوحة المعلومات الحقيقية
   *  لكل من يحق له رؤيتها. المشكلة: العدّاد كان يعيد المستخدمين
   *  فقط (ولحاملي admin.reports)، فكانت لوحة الموظف بلا
   *  admin.reports تقرأ الطلبات/الحجوزات من مرآة محلية فارغة
   *  فتعرض 0 كاذبًا بينما المحاسب يرى 17 / 13 في نفس الساق. الآن:
   *  كل عدّاد يُحسب من قاعدة البيانات نفسها لمن يحمل صلاحية
   *  قراءته، ويُحجب null لمن لا يحملها — لا 0 كاذبًا أبدًا.
   *  users يبقى لحاملي admin.reports (كما قبل)؛ orders لكل حاملي
   *  orders.view (الكل، والملغاة منفصلة مثل bookingsCounts)؛
   *  bookings غير الملغاة لحاملي bookings.view. دور محدد بنطاق
   *  نشاط (scopeVendorId) يُحسب داخل نطاقه فقط.
   *  قرار R22 (W3) — العدّادات سطح موظفين: المالك وحاملو الأدوار
   *  المخصصة فقط. التاجر والعميل بلا دور مخصّص يأخذان 403 (توقع
   *  اختبار R22)؛ الموظف بلا admin.reports يأخذ 200 مع null لما
   *  لا يحق له رؤيته. */
  async dashboardCounters(caller: AuthedUser) {
    const u = await this.users.findOne({ where: { id: caller.id } });
    const eff = await effectivePermissions(this.ds, caller);
    // F32: the gate is the ACTIVE custom role from effectivePermissions —
    // the raw column still holds the role of a suspended employee, whose
    // role is frozen (staffInactive) and who must 403 here like any
    // plain customer instead of reading platform-wide counts.
    if (!u || (u.role !== 'admin' && !eff.customRoleId)) {
      throw new ForbiddenException('عدّادات لوحة التحكم لفريق المنصة بس');
    }
    // Team L (provenance): counter visibility for staff comes from
    // the custom role's own codes, not the customer/vendor base union
    // (a vendor who is also staff must not unlock platform counts
    // with his vendor-base orders.view).
    const vis = dashboardCounterVisibility(
      u.role === 'admin' ? eff.permissions : (eff.customRolePermissions ?? []),
    );
    // Gap audit 2026-12-15: this route carries no
    // @RequirePermissions, so the PermissionsGuard's timed
    // option-toggle veto never ran here — a global/user disable of
    // admin.reports/orders.view/bookings.view still leaked the
    // counter. Apply the same veto per counter; a vetoed counter
    // reads null. adv5 P1-1: only the platform-owner IDENTITY is
    // exempt — a second admin's '*' is vetoed like the guard.
    if (!isPlatformOwnerRow(u)) {
      const codes: Array<[keyof typeof vis, string]> = [
        ['users', 'admin.reports'],
        ['orders', 'orders.view'],
        ['bookings', 'bookings.view'],
      ];
      for (const [key, code] of codes) {
        if (
          vis[key] &&
          (await platformOptionVeto(this.ds, caller.id, [code]))
        ) {
          vis[key] = false;
        }
      }
    }
    // Dynamic-API audit P2-6 (2026-12-21): a vendor-team employee
    // whose custom role carries no scopeVendorId (team membership
    // is his only confinement) read PLATFORM-WIDE counters. His
    // counters now scope to his active team activities, exactly
    // like a scopeVendorId employee; unscoped platform staff (no
    // team rows) keep the platform counters their grant implies.
    let scope: string[] | null = eff.scopeVendorId ? [eff.scopeVendorId] : null;
    if (!scope && u.role !== 'admin') {
      // adv8 P2-3: confinement fails CLOSED — a team-query error
      // used to read as "no team rows" = platform-wide counters.
      const team = await this.ds
        .getRepository(VendorTeamMember)
        .find({ where: { userId: caller.id } });
      const active = team
        .filter((m) => teamMembershipActive(m))
        .map((m) => m.vendorId);
      if (team.length) scope = [...new Set(active)];
    }
    if (scope && !scope.length) {
      return {
        users: null,
        orders: vis.orders ? 0 : null,
        ordersCancelled: vis.orders ? 0 : null,
        bookings: vis.bookings ? 0 : null,
      };
    }
    const [users, orders, ordersCancelled, bookings] = await Promise.all([
      vis.users && !scope ? this.users.count() : Promise.resolve(null),
      vis.orders
        ? this.orders.count({ where: scope ? { vendorId: In(scope) } : {} })
        : Promise.resolve(null),
      vis.orders
        ? this.orders.count({
            where: scope
              ? { vendorId: In(scope), status: 'cancelled' }
              : { status: 'cancelled' },
          })
        : Promise.resolve(null),
      vis.bookings
        ? scope
          ? // adv-extra P2-6: reports resolve a booking's vendor as
            // COALESCE(b.vendorId, r.vendorId) — a scoped employee's
            // counter must see his resource bookings whose vendorId
            // is null, not read 0 while the report reads 5.
            this.ds
              .query<{ n: number }[]>(
                `SELECT COUNT(*)::int AS n FROM bookings b
                 LEFT JOIN bookable_resources r ON r.id::text = b."resourceId"::text
                 WHERE b.status <> 'cancelled'
                   AND COALESCE(b."vendorId", r."vendorId") = ANY($1::text[])`,
                [scope],
              )
              .then((rows) => rows[0]?.n ?? 0)
          : this.bookings.count({ where: { status: Not('cancelled') } })
        : Promise.resolve(null),
    ]);
    return { users, orders, ordersCancelled, bookings };
  }

  /** Fix round 22 (W3) — GET /admin/reports/dues: the exact
   *  PeopleService.duesSummary() the dashboard subscription cards
   *  read, exposed under the admin.reports permission (see the
   *  controller comment). Thin alias — no second implementation. */
  async duesSummaryViaPeople(caller?: AuthedUser) {
    if (!caller) return this.people.duesSummary();
    const eff = await effectivePermissions(this.ds, caller);
    if (eff.scopeVendorId) return this.people.duesSummary(eff.scopeVendorId);
    // adv7 P2-7 — documented decision (same rule dashboardCounters
    // already applies): a non-admin whose confinement is vendor-
    // team membership reads dues for HIS activities only; an
    // unscoped platform delegate (no team rows) keeps the
    // platform summary his admin.reports grant implies, and the
    // platform admin always reads all.
    const me = await this.users.findOne({ where: { id: caller.id } });
    // adv8 P2-3: unknown caller / team-query failure must never
    // fall through to the platform-wide dues summary.
    if (!me)
      throw new ForbiddenException('المستخدم غير معروف — سجّل دخولك مرة أخرى');
    if (me.role !== 'admin') {
      const team = await this.ds
        .getRepository(VendorTeamMember)
        .find({ where: { userId: caller.id } });
      const active = [
        ...new Set(
          team.filter((m) => teamMembershipActive(m)).map((m) => m.vendorId),
        ),
      ];
      if (team.length) return this.people.duesSummary(active);
    }
    return this.people.duesSummary(null);
  }

  /** Fix round 15 (R-16) — resolve a `category` filter value to a
   *  category UUID (id / slug / Arabic name / singular-plural /
   *  frontend local key). RC fix 2026-12-17: delegates to the shared
   *  resolver in report-filters.ts — resolveReportFilters uses the
   *  same one, so a value this resolves can never be intersected
   *  down to zero rows by the narrow filter (Python R15). */
  private resolveCategoryId(
    raw: string | undefined,
    cats: Category[],
  ): string | null {
    return resolveCategoryId(raw, cats);
  }

  /** Fix round 15 (R-22) — server-side CSV export of the SAME report the
   *  screen shows. The old export was built client-side from a different
   *  aggregation: it dropped hall bookings (only 4 types counted),
   *  reported every vendor's revenue as 0 (it summed «successful
   *  payments», of which none exist), included cancelled rows, and
   *  computed «اليوم» a third way. This endpoint serialises the exact
   *  `rows` + `totals` of `bookingsCounts()` for the same query, so CSV
   *  totals == on-screen totals by construction — halls included,
   *  revenue = booking + order totals of non-cancelled rows, cancelled
   *  rows excluded everywhere. The «اليوم» summary is the same
   *  aggregation run with from=to=today (Africa/Cairo via `dayStr`),
   *  so there is exactly one today count. The frontend's export button
   *  should download this endpoint instead of building CSV locally.
   *  Columns match the on-screen details table + TOTAL row. R35
   *  (S12-D-08): the same file also carries the per-section table
   *  (fields/tables/svc/med/rx, today/week/all) and the filtered-set
   *  revenue/commissions/refunds summary, so the export covers the
   *  whole reports screen, not just the details table. */
  async bookingsCountsRows(
    opts: ReportFilterOpts = {},
    caller?: AuthedUser,
  ): Promise<unknown[][]> {
    const rep = await this.bookingsCounts(opts, caller);
    const today = dayStr(new Date()) ?? '';
    // Filter intersection (verify 2026-12-15): the «today» summary is
    // today INTERSECTED with the caller's date range, never today
    // overriding it — a past-range export used to report today's
    // orders/revenue in the summary while every other CSV block (and
    // the screen) showed the empty filtered set. Intersection of a
    // range with {today} is {today} or empty.
    const todayInRange =
      (!opts.from || opts.from <= today) && (!opts.to || opts.to >= today);
    const todayRep = todayInRange
      ? await this.bookingsCounts({ ...opts, from: today, to: today }, caller)
      : {
          totals: {
            bookings: 0,
            orders: 0,
            revenue: 0,
            commissions: 0,
            refunds: 0,
            refundsOwed: 0,
            pendingOwed: 0,
          },
        };
    const out: unknown[][] = [];
    const line = (vals: unknown[]): unknown[] => vals;
    // Summary block — the single consistent «today» count.
    out.push(line(['البيان', 'القيمة']));
    out.push(line(['اليوم', today]));
    out.push(line(['حجوزات اليوم', todayRep.totals.bookings]));
    out.push(line(['طلبات اليوم', todayRep.totals.orders]));
    // C2-DEF-01 (audit-decisions-6): ده إجمالي قيمة طلبات/حجوزات
    // اليوم بما فيها غير المدفوع — مش الإيراد المحصّل (المدفوع
    // فقط). التسمية بس اتغيرت؛ الرقم زي ما هو.
    out.push(
      line([
        'إجمالي قيمة طلبات/حجوزات اليوم (ج.م) — تشمل غير المدفوع',
        formatMoney(todayRep.totals.revenue),
      ]),
    );
    out.push([]);
    // Detail rows — identical to the JSON report's rows for this query.
    // Vendor titles: the old first header 'التاجر' mislabelled a
    // BUSINESS-name column as a person title. Split into two columns:
    // «اللقب» (per-row computed title, neutral fallback when unknown)
    // + «النشاط» (the business name).
    // C2-DEF-01: عمود «الإيرادات» اتسمى «إجمالي قيمة الطلبات» —
    // هو إجمالي قيمة الطلبات والحجوزات غير الملغاة بما فيها غير
    // المدفوع، مش الإيراد المحصّل. الرقم زي ما هو.
    // Priorities audit 2026-12-15: the CSV detail now carries the
    // SAME columns as the on-screen table (owner name + revenue
    // model + pendingOwed were missing) plus refundsOwed, and every
    // money cell is fixed 2dp (formatMoney — piastre-exact, never
    // "15.1" for 15.10) so CSV == screen to the piastre.
    out.push(
      line([
        'اللقب',
        'صاحب النشاط',
        'النشاط',
        'القسم',
        'نموذج الإيراد',
        'الحجوزات',
        'الطلبات',
        'إجمالي قيمة الطلبات (ج.م)',
        'العمولات (ج.م)',
        'المستردات (ج.م)',
        'مستردات معتمدة لسه ما اتدفعتش (ج.م)',
        'مستحق معلّق (ج.م)',
      ]),
    );
    for (const r of rep.rows) {
      out.push(
        line([
          r.ownerTitle ?? 'صاحب النشاط',
          r.ownerName ?? '',
          r.vendorName,
          r.categoryName,
          r.revenueModel,
          r.bookings,
          r.orders,
          formatMoney(r.revenue),
          formatMoney(r.commissions),
          formatMoney(r.refunds),
          formatMoney(r.refundsOwed),
          formatMoney(r.pendingOwed),
        ]),
      );
    }
    out.push(
      line([
        'الإجمالي',
        '',
        '',
        '',
        '',
        rep.totals.bookings,
        rep.totals.orders,
        formatMoney(rep.totals.revenue),
        formatMoney(rep.totals.commissions),
        formatMoney(rep.totals.refunds),
        formatMoney(rep.totals.refundsOwed),
        formatMoney(rep.totals.pendingOwed),
      ]),
    );
    out.push([]);
    // R35 (S12-D-08) — the per-section table of the same reports screen
    // (fields/tables/svc/med + rx) for the same filtered set, from the
    // same windows aggregation the screen's table reads. Columns match
    // the on-screen table (اليوم / آخر 7 أيام / كل الفترة); the TOTAL
    // row sums the five section rows shown here (the screen's total
    // sums four — pharmacy has no row on screen, D-07, owned by
    // F-Booking — so the CSV total can exceed the screen total by the
    // pharmacy row; the rx row itself is labelled).
    // Priorities audit 2026-12-15: halls/lessons/outings/rental
    // were missing from this table, so its TOTAL could never
    // reconcile with windows.all.bookings + rx. All nine section
    // buckets the windows aggregation produces are listed now.
    const sec = (w: typeof rep.windows.today) => w.sections;
    out.push(line(['حجوزات كل قسم', 'اليوم', 'آخر 7 أيام', 'كل الفترة']));
    out.push(
      line([
        'ملاعب',
        sec(rep.windows.today).fields,
        sec(rep.windows.week).fields,
        sec(rep.windows.all).fields,
      ]),
    );
    out.push(
      line([
        'طاولات مطاعم',
        sec(rep.windows.today).tables,
        sec(rep.windows.week).tables,
        sec(rep.windows.all).tables,
      ]),
    );
    out.push(
      line([
        'خدمات منزلية وعامة',
        sec(rep.windows.today).svc,
        sec(rep.windows.week).svc,
        sec(rep.windows.all).svc,
      ]),
    );
    out.push(
      line([
        'أطباء',
        sec(rep.windows.today).med,
        sec(rep.windows.week).med,
        sec(rep.windows.all).med,
      ]),
    );
    out.push(
      line([
        'قاعات',
        sec(rep.windows.today).halls,
        sec(rep.windows.week).halls,
        sec(rep.windows.all).halls,
      ]),
    );
    out.push(
      line([
        'دروس',
        sec(rep.windows.today).lessons,
        sec(rep.windows.week).lessons,
        sec(rep.windows.all).lessons,
      ]),
    );
    out.push(
      line([
        'خروجات وألعاب',
        sec(rep.windows.today).outings,
        sec(rep.windows.week).outings,
        sec(rep.windows.all).outings,
      ]),
    );
    out.push(
      line([
        'تأجير سيارات',
        sec(rep.windows.today).rental,
        sec(rep.windows.week).rental,
        sec(rep.windows.all).rental,
      ]),
    );
    out.push(
      line([
        'صيدلية (طلبات أدوية)',
        sec(rep.windows.today).rx,
        sec(rep.windows.week).rx,
        sec(rep.windows.all).rx,
      ]),
    );
    const secSum = (w: typeof rep.windows.today) =>
      sec(w).fields +
      sec(w).tables +
      sec(w).svc +
      sec(w).med +
      sec(w).halls +
      sec(w).lessons +
      sec(w).outings +
      sec(w).rental +
      sec(w).rx;
    out.push(
      line([
        'الإجمالي (مجموع الأقسام الظاهرة)',
        secSum(rep.windows.today),
        secSum(rep.windows.week),
        secSum(rep.windows.all),
      ]),
    );
    out.push([]);
    // R35 (S12-D-08) — the filtered-set summary behind the screen's
    // summary cards (same totals object as the details table above).
    out.push(line(['ملخص المجموعة المفلترة', 'القيمة (ج.م)']));
    out.push(
      line([
        'إجمالي قيمة الطلبات والحجوزات — تشمل غير المدفوع (ليست الإيراد المحصّل)',
        formatMoney(rep.totals.revenue),
      ]),
    );
    out.push(line(['إجمالي العمولات', formatMoney(rep.totals.commissions)]));
    out.push(line(['إجمالي المستردات', formatMoney(rep.totals.refunds)]));
    out.push(
      line([
        'مستردات معتمدة لسه ما اتدفعتش (مستحقة على الأنشطة)',
        formatMoney(rep.totals.refundsOwed),
      ]),
    );
    // F-A3 (audit-decisions-6): طلبات الاسترداد الـ pending سطر
    // مستقل «مستحق معلّق» — غير محسوبة في المستردات أعلاه.
    out.push(
      line([
        'طلبات استرداد معلّقة — بانتظار القرار (مستحق معلّق)',
        formatMoney(rep.totals.pendingOwed),
      ]),
    );
    out.push(line(['إجمالي الحجوزات', rep.totals.bookings]));
    out.push(line(['إجمالي الطلبات', rep.totals.orders]));
    return out;
  }

  async bookingsCountsCsv(
    opts: ReportFilterOpts = {},
    caller?: AuthedUser,
  ): Promise<string> {
    const rows = await this.bookingsCountsRows(opts, caller);
    const cell = (val: unknown): string => {
      let s =
        typeof val === 'string' ||
        typeof val === 'number' ||
        typeof val === 'boolean'
          ? String(val)
          : '';
      if (
        typeof val === 'string' &&
        !/^[+-]?\d+(\.\d+)?$/.test(s) &&
        /^[\t\r\n \uFEFF\u00A0]*[=+\-@|%]/.test(s)
      )
        s = `'${s}`;
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    // BOM so Excel opens the Arabic text as UTF-8.
    return (
      '\uFEFF' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n'
    );
  }

  /** .xlsx حرفي (batch gaps): نفس صفوف CSV/الشاشة بالحرف. */
  async bookingsCountsXlsx(
    opts: ReportFilterOpts = {},
    caller?: AuthedUser,
  ): Promise<Buffer> {
    return exportRowsToXlsx(
      'تقرير الحجوزات',
      await this.bookingsCountsRows(opts, caller),
    );
  }

  /** Gap audit 2026-12-15 (money/reports): the revenue report had
   *  NO export — bookings-counts exported CSV/XLSX from the screen
   *  object, revenue (the collected-money headline + by-vendor
   *  detail + by-model) could not leave the screen at all, so any
   *  spreadsheet copy was hand-typed and could drift. These build
   *  from the SAME revenueReport() object (same filters, same
   *  scoped-caller intersection, no-match = zero rows/totals). */
  async revenueReportCsv(
    opts: ReportFilterOpts = {},
    caller?: AuthedUser,
  ): Promise<string> {
    return reportRowsToCsv(
      revenueReportRows(await this.revenueReport(opts, caller)),
    );
  }
  async revenueReportXlsx(
    opts: ReportFilterOpts = {},
    caller?: AuthedUser,
  ): Promise<Buffer> {
    return exportRowsToXlsx(
      'تقرير الإيرادات',
      revenueReportRows(await this.revenueReport(opts, caller)),
    );
  }
}

/** CSV cell escaping shared by the report exports (formula-injection
 *  prefix + quoting + BOM for Excel Arabic), identical to the
 *  bookings-counts export. */
export function reportRowsToCsv(rows: unknown[][]): string {
  const cell = (val: unknown): string => {
    let s =
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'boolean'
        ? String(val)
        : '';
    if (
      typeof val === 'string' &&
      !/^[+-]?\d+(\.\d+)?$/.test(s) &&
      /^[\t\r\n \uFEFF\u00A0]*[=+\-@|%]/.test(s)
    )
      s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return (
    '\uFEFF' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n'
  );
}

/** Revenue report rows: collected headline cards (today/week/all,
 *  Cairo days inside revenueReport), then by-vendor detail, its
 *  exact totals row, then the by-revenue-model breakdown — every
 *  money cell formatMoney 2dp so file == screen to the piastre.
 *  Labels keep the C2-DEF-01 distinction: headline = collected
 *  only; detail revenue = gross non-cancelled value. */
export function revenueReportRows(rep: {
  today: { revenue: number; orders: number; bookings: number };
  week: { revenue: number; orders: number; bookings: number };
  all: { revenue: number; orders: number; bookings: number };
  byVendor: Array<{
    vendorName: string;
    ownerName: string | null;
    ownerTitle: string | null;
    categoryName: string;
    revenueModel: string;
    revenue: number;
    orders: number;
    bookings: number;
    commissions: number;
    refunds: number;
    refundsOwed: number;
    pendingOwed: number;
    netDue: number;
  }>;
  totals: {
    revenue: number;
    orders: number;
    bookings: number;
    commissions: number;
    refunds: number;
    refundsOwed: number;
    pendingOwed: number;
    netDue: number;
  };
  byModel: Record<
    string,
    {
      vendorCount: number;
      revenue: number;
      orders: number;
      bookings: number;
      commissions: number;
      refunds: number;
      refundsOwed: number;
      pendingOwed: number;
      netDue: number;
    }
  >;
}): unknown[][] {
  const out: unknown[][] = [];
  out.push([
    'الإيراد المحصّل فعلًا (المدفوع فقط)',
    'الإيراد (ج.م)',
    'الطلبات',
    'الحجوزات',
  ]);
  out.push([
    'اليوم (القاهرة)',
    formatMoney(rep.today.revenue),
    rep.today.orders,
    rep.today.bookings,
  ]);
  out.push([
    'آخر 7 أيام (القاهرة)',
    formatMoney(rep.week.revenue),
    rep.week.orders,
    rep.week.bookings,
  ]);
  out.push([
    'كل الفترة المفلترة',
    formatMoney(rep.all.revenue),
    rep.all.orders,
    rep.all.bookings,
  ]);
  out.push([]);
  out.push([
    'اللقب',
    'صاحب النشاط',
    'النشاط',
    'القسم',
    'نموذج الإيراد',
    'الحجوزات',
    'الطلبات',
    'إجمالي قيمة الطلبات (ج.م) — تشمل غير المدفوع',
    'العمولات (ج.م)',
    'المستردات (ج.م)',
    'مستردات معتمدة لسه ما اتدفعتش (ج.م)',
    'مستحق معلّق (ج.م)',
    'الصافي المستحق (ج.م)',
  ]);
  for (const r of rep.byVendor) {
    out.push([
      r.ownerTitle ?? 'صاحب النشاط',
      r.ownerName ?? '',
      r.vendorName,
      r.categoryName,
      r.revenueModel,
      r.bookings,
      r.orders,
      formatMoney(r.revenue),
      formatMoney(r.commissions),
      formatMoney(r.refunds),
      formatMoney(r.refundsOwed),
      formatMoney(r.pendingOwed),
      formatMoney(r.netDue),
    ]);
  }
  const t = rep.totals;
  out.push([
    'الإجمالي',
    '',
    '',
    '',
    '',
    t.bookings,
    t.orders,
    formatMoney(t.revenue),
    formatMoney(t.commissions),
    formatMoney(t.refunds),
    formatMoney(t.refundsOwed),
    formatMoney(t.pendingOwed),
    formatMoney(t.netDue),
  ]);
  out.push([]);
  out.push([
    'نموذج الإيراد',
    'عدد الأنشطة',
    'الحجوزات',
    'الطلبات',
    'إجمالي قيمة الطلبات (ج.م) — تشمل غير المدفوع',
    'العمولات (ج.م)',
    'المستردات (ج.م)',
    'مستردات معتمدة لسه ما اتدفعتش (ج.م)',
    'مستحق معلّق (ج.م)',
    'الصافي المستحق (ج.م)',
  ]);
  const modelAr: Record<string, string> = {
    subscription: 'اشتراك بس',
    commission: 'عمولة بس',
    both: 'اشتراك وعمولة',
  };
  for (const [model, b] of Object.entries(rep.byModel)) {
    out.push([
      modelAr[model] ?? model,
      b.vendorCount,
      b.bookings,
      b.orders,
      formatMoney(b.revenue),
      formatMoney(b.commissions),
      formatMoney(b.refunds),
      formatMoney(b.refundsOwed),
      formatMoney(b.pendingOwed),
      formatMoney(b.netDue),
    ]);
  }
  return out;
}

const ADMIN = [JwtAuthGuard, PermissionsGuard];

@Controller('admin')
@UseGuards(...ADMIN)
export class AdminController {
  constructor(
    private svc: AdminService,
    private resetSvc: ResetService,
  ) {}

  // roles
  @RequirePermissions('admin.roles') @Get('roles') roles() {
    return this.svc.listRoles();
  }
  @RequirePermissions('admin.roles')
  @Post('roles')
  createRole(
    @Body(new ValidationPipe({ whitelist: true })) dto: RoleDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.createRole(dto, u);
  }
  @RequirePermissions('admin.roles')
  @Patch('roles/:id')
  updateRole(
    @Param('id') id: string,
    @Body() dto: UpdateRoleDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.updateRole(id, dto, u);
  }
  @RequirePermissions('admin.roles')
  @Delete('roles/:id')
  deleteRole(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteRole(id, u);
  }
  @RequirePermissions('admin.roles')
  @Post('users/:id/assign-role')
  assignRole(
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: AssignRoleDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.assignRole(id, dto, u);
  }
  @RequirePermissions('admin.roles')
  @Get('role-templates')
  roleTemplates() {
    return this.svc.roleTemplates();
  }

  // users
  @RequirePermissions('admin.users') @Get('users') users(
    @CurrentUser() u: AuthedUser,
    @Query('status') status?: string,
    @Query('pending') pending?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    return this.svc.listUsers(u, { status, pending, limit, offset, page });
  }
  /** Fix round 15 follow-up (B15-2) — grant/revoke a sell or deliver
   *  capability for one user (ADMIN spec P10-2, option (a)). Owner-only
   *  (DB role, enforced in the service); the grant IS the approval, so
   *  the user's effective permissions change with it. */
  @RequirePermissions('admin.users')
  @Post('users/:id/grant')
  grantUser(
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: GrantDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.grantUser(id, dto, u);
  }
  @RequirePermissions('admin.users')
  @Post('users/:id/revoke')
  revokeUser(
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: GrantDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.revokeUser(id, dto, u);
  }
  @RequirePermissions('admin.users') @Get('users/search') searchUsers(
    @CurrentUser() u: AuthedUser,
    @Query('q') q?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.searchUsers(u, q ?? '', from, to, { limit, offset });
  }
  @RequirePermissions('admin.users') @Get('users/:id/details') userDetails(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.userDetails(u, id);
  }
  /** R45 (owner-options G2-1/G9-1) — edit a member's identity
   *  (name/phone/email/city). Owner-only (DB role); see service. */
  @RequirePermissions('admin.users')
  @Patch('users/:id')
  updateUserProfile(
    @Param('id') id: string,
    @Body()
    dto: AdminUserProfileBodyDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.updateUserProfile(id, dto ?? {}, u);
  }
  /** Fix round 16 (grants suspend) — suspend / re-activate a user
   *  account: PATCH /admin/users/:id/status {status: 'suspended' |
   *  'active' | 'banned'}. Owner-only (DB role), 403 for the owner account or
   *  the signed-in account, 400 for any other status value,
   *  audit-logged. This is the endpoint the frontend's
   *  `ownerToggleCustomer` must call instead of flipping its local
   *  S.customers mirror (which cannot see server-only users). */
  @RequirePermissions('admin.users')
  @Patch('users/:id/status')
  setUserStatus(
    @Param('id') id: string,
    @Body('status') status: User['status'],
    @Body('expiresAt') expiresAt: string | null,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.setUserStatus(id, status, u, expiresAt);
  } /** R35 (D-23) — owner toggle for review permission (see service). */
  @RequirePermissions('admin.users')
  @Patch('users/:id/can-review')
  setUserCanReview(
    @Param('id') id: string,
    @Body('canReview') canReview: boolean,
    @Body('expiresAt') expiresAt: string | null,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.setUserCanReview(id, canReview, u, expiresAt);
  }
  /** R35 F-Ads — owner toggle for ads permission (see service). */
  @RequirePermissions('admin.users')
  @Patch('users/:id/can-ads')
  setUserCanAds(
    @Param('id') id: string,
    @Body('canAds') canAds: boolean,
    @Body('expiresAt') expiresAt: string | null,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.setUserCanAds(id, canAds, u, expiresAt);
  }
  /** S4b — owner unlocks a customer's online payment after the
   *  automatic 3-strike lock (clears the lock + resets strikes). */
  @RequirePermissions('admin.users')
  @Post('users/:id/unlock-online-pay')
  unlockOnlinePay(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.unlockOnlinePay(id, u);
  }
  @RequirePermissions('admin.users')
  @Post('users/:id/reset-password')
  resetUserPassword(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.resetUserPassword(id, u);
  }
  @RequirePermissions('admin.users')
  @Get('users/:id/sessions')
  listUserSessions(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.listUserSessions(id, u);
  }
  @RequirePermissions('admin.users')
  @Post('users/:id/sessions/revoke-all')
  revokeUserSessions(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.revokeUserSessions(id, u);
  }
  @RequirePermissions('admin.users')
  @Delete('users/:id/sessions/:sessionId')
  revokeUserSession(
    @Param('id') id: string,
    @Param('sessionId') sessionId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.revokeUserSessions(id, u, sessionId);
  }
  /** R48 — owner activates a pending account by hand (see service):
   *  POST /admin/users/:id/activate. Owner-only (DB role), audit-logged,
   *  flips the activation flag only. */
  @RequirePermissions('admin.users')
  @Post('users/:id/activate')
  activateUser(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.activateUser(id, u);
  }
  /** Bound preview for the user hard-delete (preparation only). */
  @RequirePermissions('admin.users')
  @Get('users/:id/delete-preview')
  deleteUserPreview(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteUserPreview(id, u);
  }
  /** F6 — owner-only hard delete of a user account (403 for non-owners;
   *  403 for the owner account itself or the signed-in account).
   *  Body: {confirmText, previewHash} from delete-preview. */
  @RequirePermissions('admin.users')
  @Delete('users/:id')
  deleteUser(
    @Param('id') id: string,
    @Body() body: ConfirmTextBodyDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.deleteUser(id, u, body ?? {});
  }
  /** R64 (D1-8) — owner-only delete of a delivery company by name:
   *  every courier carrying that company becomes freelance («حر»).
   *  The name is URL-encoded in the path. */
  @RequirePermissions('couriers.delete')
  @Delete('courier-companies/:company')
  deleteCourierCompany(
    @Param('company') company: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.deleteCourierCompany(company, u);
  }

  // ---- R64 Path A (D17/D19/D20/D21) + وضعان/بوابة (D25–D29) ----
  /** معاينة إعادة التعيين: نفس العدّ بلا حذف (حوار التأكيد) —
   *  ?mode=demo (افتراضي) أو factory، مع قائمة المرشحين المسمين
   *  وقاعدة الحسابات القائمة. بلا كلمة مرور (قراءة فقط). */
  @RequirePermissions('admin.reset')
  @Get('reset-preview')
  resetPreview(
    @Query('mode') mode: string,
    @Query('keepIds') keepIds: string | undefined,
    @CurrentUser() u: AuthedUser,
  ) {
    // keepIds travel inside the bound preview token: the frontend
    // re-previews whenever the keep selection changes.
    const parsed =
      keepIds === undefined
        ? undefined
        : keepIds
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean);
    return this.resetSvc.preview(u, mode as 'demo' | 'factory', parsed);
  }
  /** إعادة تعيين بيانات المنصة (مالك فقط؛ 409 أثناء تشغيل آخر؛
   *  كلمة مرور إجبارية؛ requestId يعيد النتيجة المخزنة). */
  @RequirePermissions('admin.reset')
  @Post('reset')
  resetPlatform(
    @Body(new ValidationPipe({ whitelist: true })) dto: ResetDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.resetSvc.reset(u, dto);
  }
  /** بذرة ديمو مستقلة (مالك فقط) — نفس الروتين الذي تستدعيه
   *  إعادة التعيين داخليًا. */
  @RequirePermissions('admin.seed_demo')
  @Post('seed-demo')
  seedDemo(@CurrentUser() u: AuthedUser) {
    return this.resetSvc.demoSeed(u);
  }
  /** حذف كائن تخزين واحد (مالك فقط): المسار بعد `storage/` مثل
   *  `receipt/<userId>/<file>.jpg` — بادئة معروفة فقط، بلا `..`.
   *  ملاحظة Nest 11 / Express 5: معامل البدل `*path` يصل مقاطعه
   *  مفصولة بفواصل (مصفوفة تُحوَّل إلى «a,b,c») لا بشرطات — يُعاد
   *  وصلها هنا (مسارات الدلو مولّدة بصيغة uuid فلا فاصلة فيها
   *  أصلًا). */
  /** Bound preview for the storage-object delete (preparation). */
  @RequirePermissions('admin.storage')
  @Get('storage-preview')
  previewStorageObject(
    @Query('path') path: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.resetSvc.previewStorageObject(path ?? '', u);
  }
  @RequirePermissions('admin.storage')
  @Delete('storage/*path')
  deleteStorageObject(
    @Param('path') path: unknown,
    @Body() body: ConfirmTextBodyDto,
    @CurrentUser() u: AuthedUser,
  ) {
    const raw = Array.isArray(path)
      ? path.join('/')
      : typeof path === 'string'
        ? path.split(',').join('/')
        : '';
    return this.resetSvc.deleteStorageObject(raw, u, body ?? {});
  }
  /** حذف مهمة شركة (D21-B7، D1 #9 — مالك فقط). */
  @RequirePermissions('company_tasks.delete')
  @Delete('company-tasks/:id')
  deleteCompanyTask(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.resetSvc.deleteCompanyTask(id, u);
  }
  /** حذف بلاغ مستخدم (D21-B7، D1 #10 — مالك فقط). */
  @RequirePermissions('user_reports.delete')
  @Delete('user-reports/:id')
  deleteUserReport(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.resetSvc.deleteUserReport(id, u);
  }

  // delivery fees
  @RequirePermissions('admin.delivery_fees') @Get('delivery-fees') fees() {
    return this.svc.listFees();
  }
  @RequirePermissions('admin.delivery_fees')
  @Post('delivery-fees')
  createFee(
    @Body(new ValidationPipe({ whitelist: true })) dto: DeliveryFeeDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.createFee(dto, u);
  }
  @RequirePermissions('admin.delivery_fees')
  @Patch('delivery-fees/:id')
  updateFee(
    @Param('id') id: string,
    @Body() dto: UpdateDeliveryFeeDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.updateFee(id, dto, u);
  }
  @RequirePermissions('admin.delivery_fees')
  @Delete('delivery-fees/:id')
  deleteFee(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteFee(id, u);
  }

  // zone-to-zone delivery fee matrix (2026-12-08): the owner sets any
  // origin → destination pair; unset pairs fall back (same-zone rate,
  // reverse pair, city → destination fee) — never a silent 0.
  @RequirePermissions('admin.delivery_fees')
  @Get('delivery-fee-matrix')
  matrix() {
    return this.svc.listMatrix();
  }
  @RequirePermissions('admin.delivery_fees')
  @Post('delivery-fee-matrix')
  setMatrixCell(
    @Body(new ValidationPipe({ whitelist: true })) dto: DeliveryFeeMatrixDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.setMatrixCell(dto, u);
  }
  @RequirePermissions('admin.delivery_fees')
  @Delete('delivery-fee-matrix/:id')
  deleteMatrixCell(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteMatrixCell(id, u);
  }

  // config
  @RequirePermissions('admin.config') @Get('config') config(
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.listConfig(u);
  }
  @RequirePermissions('admin.config')
  @Post('config')
  setConfig(
    @Body(new ValidationPipe({ whitelist: true })) dto: ConfigDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.setConfig(dto, u);
  }

  // ADM-042 session policy (display only — continuous login default)
  @RequirePermissions('admin.config')
  @Get('session-policy')
  sessionPolicy() {
    return this.svc.sessionPolicy();
  }

  // ADM-040 broadcast announcement + audience preview count
  @RequirePermissions('admin.config')
  @Get('broadcast/audience')
  broadcastAudience(@Query('audience') audience: string) {
    return this.svc.broadcastAudienceCount(audience ?? 'all');
  }
  @RequirePermissions('admin.config')
  @Post('broadcast')
  broadcast(
    @Body(new ValidationPipe({ whitelist: true })) dto: BroadcastDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.broadcast(dto, u);
  }

  // timed option toggles (Ahmed 2026-12-15): enable/disable an
  // option permanently or for a duration, global/vendor/user/
  // employee scope; DELETE clears a scope back to inherit.
  @RequirePermissions('admin.config')
  @Get('option-toggles')
  optionToggles(
    @CurrentUser() u: AuthedUser,
    @Query()
    q: {
      scope?: string;
      vendorId?: string;
      userId?: string;
      optionKey?: string;
    },
  ) {
    return this.svc.listOptionToggles(u, q ?? {});
  }
  @RequirePermissions('admin.config')
  @Put('option-toggles')
  setOptionToggle(
    @Body(new ValidationPipe({ whitelist: true })) dto: OptionToggleDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.setOptionToggle(dto, u);
  }
  @RequirePermissions('admin.config')
  @Delete('option-toggles')
  clearOptionToggle(
    @CurrentUser() u: AuthedUser,
    @Query()
    q: {
      optionKey?: string;
      scope?: string;
      vendorId?: string;
      userId?: string;
    },
  ) {
    return this.svc.clearOptionToggle(q ?? {}, u);
  }

  // audit
  @RequirePermissions('admin.audit') @Get('audit-log') audit(
    @CurrentUser() u: AuthedUser,
    @Query('q') q?: string,
    @Query('action') action?: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
    @Query('beforeId') beforeId?: string,
  ) {
    // Service re-checks owner-or-explicit-grant (canReadAuditTrail):
    // the guard alone lets any admin in via '*'.
    return this.svc.listAudit({ q, action, limit, before, beforeId }, u);
  }

  // reports
  @RequirePermissions('admin.reports') @Get('reports/bookings-counts') counts(
    @Query() q: ReportFilterOpts,
    @CurrentUser() u?: AuthedUser,
  ) {
    return this.svc.bookingsCounts(q ?? {}, u);
  }
  /** Fix round 22 (W3) — count-only dashboard counters. Same
   *  permission as the other report endpoints (admin.reports), so the
   *  accountant — who holds admin.reports but not admin.users — can
   *  read the users counter the dashboard card needs.
   *  Roles fix round (F16): NO @RequirePermissions here on purpose —
   *  the endpoint also serves roles WITHOUT admin.reports (the
   *  receptionist holds orders/bookings.view) and the service itself
   *  hides every counter the caller may not see (null, never a false
   *  0). The class-level guard still requires a valid signed-in
   *  session; the counters are aggregates only, no rows, no PII. */
  @Get('reports/dashboard-counters')
  dashboardCounters(@CurrentUser() u: AuthedUser) {
    return this.svc.dashboardCounters(u);
  }
  /** Fix round 22 (W3) — the dues summary behind the dashboard
   *  subscription cards, for admin.reports holders. The frontend's
   *  cards read GET /subscriptions/admin/dues, which is (and stays)
   *  subscriptions.manage — so for the accountant it 403'd and the
   *  cards stayed «…» forever. Widening that endpoint to
   *  subscriptions.view is NOT safe: vendors hold subscriptions.view
   *  too (their own vendor/:id view), and this summary is
   *  platform-wide. This alias is gated on admin.reports instead,
   *  which vendors do not hold; it returns the exact same summary. */
  @RequirePermissions('admin.reports')
  @Get('reports/dues')
  reportsDues(@CurrentUser() u: AuthedUser) {
    return this.svc.duesSummaryViaPeople(u);
  }
  /** Fix round 18 (B-06) — owner revenue (paid orders + bookings).
   *  Same filters and permission as bookings-counts. */
  @RequirePermissions('admin.reports') @Get('reports/revenue') revenue(
    @Query() q: ReportFilterOpts,
    @CurrentUser() u?: AuthedUser,
  ) {
    return this.svc.revenueReport(q ?? {}, u);
  }
  /** Fix round 15 (R-22) — CSV export from the SAME aggregation as the
   *  on-screen report (see bookingsCountsCsv). Same filters, same
   *  permission; the UI's export button should download this. */
  @RequirePermissions('admin.reports')
  @Get('reports/bookings-counts.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="diarb-negm-report.csv"')
  csvCounts(@Query() q: ReportFilterOpts, @CurrentUser() u?: AuthedUser) {
    return this.svc.bookingsCountsCsv(q ?? {}, u);
  }
  @RequirePermissions('admin.reports')
  @Get('reports/bookings-counts.xlsx')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  @Header(
    'Content-Disposition',
    'attachment; filename="diarb-negm-report.xlsx"',
  )
  async xlsxCounts(
    @Query() q: ReportFilterOpts,
    @CurrentUser() u?: AuthedUser,
  ) {
    // Gap audit 2026-12-15: a bare Buffer return is JSON-serialised
    // by Nest ({"type":"Buffer","data":[...]}) — the downloaded
    // .xlsx was JSON text Excel cannot open. StreamableFile sends
    // the real zip bytes.
    return new StreamableFile(await this.svc.bookingsCountsXlsx(q ?? {}, u));
  }
  /** Gap audit 2026-12-15: revenue export, same filters/permission
   *  as reports/revenue and the bookings export. */
  @RequirePermissions('admin.reports')
  @Get('reports/revenue.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header(
    'Content-Disposition',
    'attachment; filename="diarb-negm-revenue-report.csv"',
  )
  csvRevenue(@Query() q: ReportFilterOpts, @CurrentUser() u?: AuthedUser) {
    return this.svc.revenueReportCsv(q ?? {}, u);
  }
  @RequirePermissions('admin.reports')
  @Get('reports/revenue.xlsx')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  @Header(
    'Content-Disposition',
    'attachment; filename="diarb-negm-revenue-report.xlsx"',
  )
  async xlsxRevenue(
    @Query() q: ReportFilterOpts,
    @CurrentUser() u?: AuthedUser,
  ) {
    return new StreamableFile(await this.svc.revenueReportXlsx(q ?? {}, u));
  }
}

@Module({
  imports: [
    PushModule,
    MailModule,
    PeopleModule,
    CatalogModule,
    StockWatchModule,
    ResetModule,
    TypeOrmModule.forFeature([
      RoleEntity,
      User,
      DeliveryFee,
      AppConfig,
      AuditLog,
      Booking,
      BookableResource,
      Category,
      Order,
    ]),
  ],
  providers: [AdminService],
  controllers: [AdminController],
  exports: [AdminService],
})
export class AdminModule {}
