// Catalog module: categories (18 sections), vendors (+ payment details),
// products.
// R35 (security): vendor payment VALUES and subscription FINANCES are
// no longer returned in public vendor reads. The round-10 (W20-B3)
// decision to carry the full paymentDetails on every vendor object
// made every vendor's bank/wallet/InstaPay numbers + owed amounts
// public to guests. Now a public read carries method NAMES only
// (paymentMethods); full values go only to the vendor's owner, the
// platform owner, or a customer with a live order/booking with that
// vendor (see canSeeVendorFull). The ordering customer still gets the
// CHOSEN method's detail on the order/booking itself
// (presentOrderLoaded / presentBookingLoaded), and the prepaid gate
// reads method names, so checkout is unaffected.
// S4b (N1/N5, fix-s4-n1): a live customer is NOT the vendor himself —
// the full read gives him the payment NUMBERS (he pays to them) but
// NEVER the wallet/InstaPay holder names (walletNames / instapayName)
// and NEVER the subscription money (commissionPercent /
// subscriptionAmount / owed totals). Wallet/InstaPay names and money
// are for the vendor himself and the platform owner only (see
// seesVendorPrivate). فكرة 3 (أحمد 2026-12-10): the BANK holder name
// (bankAccountName) DOES reach the live customer with the bank name +
// account number — he writes the first two names when transferring.
import {
  AiImageApproveBodyDto,
  AiImageBodyDto,
  TranslationRetryBodyDto,
  TranslationEditBodyDto,
  ConfirmTextBodyDto,
  EmergencyClosureBodyDto,
  ImportOptionsBodyDto,
  ProductIdsBodyDto,
  VendorPrepBodyDto,
  VendorProfileBodyDto,
  VendorStatusBodyDto,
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
  Res,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  ValidationPipe,
  CanActivate,
  ExecutionContext,
  InternalServerErrorException,
  UseInterceptors,
  UseFilters,
  UploadedFile,
  SetMetadata,
  Catch,
  HttpException,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { seedHealEnabled } from '../env-bool';
import { prepareNotification, statusAr } from '../notification-copy';
import { moneyHasValidScale } from '../education-resources';
import type { ExceptionFilter, ArgumentsHost } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ProductImportRateGuard } from '../import-rate.guard';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Reflector } from '@nestjs/core';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, In, Not, Like } from 'typeorm';
import type { FindOptionsWhere } from 'typeorm';
import {
  IsString,
  IsOptional,
  IsNumber,
  IsObject,
  IsBoolean,
  IsIn,
  IsArray,
  Matches,
  IsNotEmpty,
  Min,
  Max,
  IsInt,
  MaxLength,
  ArrayMaxSize,
} from 'class-validator';
import {
  AppConfig,
  Category,
  Vendor,
  Product,
  User,
  Notification,
  Favorite,
  StockWatcher,
  AuditLog,
  Subscription,
  SubscriptionPlan,
  availablePaymentMethods,
  paymentDetailForMethod,
  validateVendorPaymentSave,
  validateVendorPaymentPolicy,
  BookableResource,
  ContentTranslation,
  Order,
  OrderItem,
  Booking,
  RefundRequest,
  Employee,
  VendorTeamMember,
  AdCampaign,
  Review,
  Settlement,
  SubscriptionPayment,
  SubscriptionPaymentReceipt,
  VendorVerification,
  VerificationDocument,
  VendorViolation,
  DOCTOR_FOLLOW_UP_DEFAULT_COUNT,
  DOCTOR_FOLLOW_UP_DEFAULT_PRICES,
  VendorTeamInvitation,
  OptionToggle,
  DeliveryCompany,
  BookingWaitlist,
  ServiceRequestQuote,
} from '../entities';
import { PushModule, PushService } from '../push/push.module';
import {
  dispatchWorkMirror,
  notifyVendorTeamWithPermShared,
  stampNotificationEventKey,
} from '../company-notify';
import type {
  PaymentDetails,
  PaymentMethod,
  VendorPaymentMode,
} from '../entities';
import { recordRecruiterChange } from '../recruiter-history';
import {
  JwtAuthGuard,
  OptionalJwtGuard,
  CurrentUser,
  dayStr,
  cairoDayStr,
  addCalendarMonth,
  isNamedProtectedIdentity,
  PROTECTED_ACCOUNT_MESSAGE,
  escapeLikePattern,
} from '../common';
import type { AuthedUser } from '../common';
import { assertStepUpFor } from '../auth/session-revoke';
import { freeTwoAuditRow, mayConsumeFreeTwo } from '../free-listings';
import type { Response } from 'express';
import {
  PermissionsGuard,
  RequirePermissions,
  effectivePermissions,
  assertOwnerOrGranted,
  assertOwnerOrGrantedForVendor,
  assertDestructiveOwnerOnly,
  assertExplicitPrepare,
  scopedStaffMayAccessVendor,
  isManagerOf,
  assertNotSelfDealing,
  teamRowGrants,
  teamRowDenies,
  teamOptionEnabled,
  platformOptionVeto,
  teamMembershipActive,
  assertPlatformOwnerOnly,
  platformAuthorityLevel,
  isPlatformOwnerRow,
} from '../rbac';
import type { PlatformAuthorityLevel } from '../rbac';
import {
  LEGACY_DESTRUCTIVE_PHRASES,
  assertLegacyPreviewToken,
  assertLegacyTypedPhrase,
  issueLegacyPreviewToken,
} from '../legacy-destructive-confirm';
import { tryPlatformDestructiveLock } from '../single-flight';
import {
  activationPowersOn,
  normalizePendingTerms,
  termsDetailsAr,
} from '../vendor-activation';
import { PeopleModule, PeopleService } from '../people/people.module';
import {
  vendorTitleFor,
  normalizeGender,
  titledCustomerNameStandalone,
  titledCustomerName,
} from '../vendor-titles';
// «فاتح دلوقتي» (better-features فكرة 5) — حالة الفتح/الإغلاق
// بتوقيت القاهرة + تحقق مدخلات مواعيد العمل والإجازة.
import {
  vendorClosedStatus,
  cairoParts,
  validateVendorClosedInput,
  assertWholeVacationRange,
} from '../open-now';
import { assertMoneyCap, scalarQueryParam } from '../input-limits';
export { scalarQueryParam };
import {
  syncNewsSectionBase,
  newsSectionEffectivelyVisible,
} from '../owner-options';
import { cardGatewayEffectivelyActive } from '../card-gateway/card-gateway-state';
import {
  parsePagination,
  paginationQueryError,
  slimProductForList,
} from '../pagination';
import {
  pickFields,
  VENDOR_PUBLIC_FIELDS,
  VENDOR_FULL_FIELDS,
  VENDOR_LIVE_CUSTOMER_FIELDS,
  PRODUCT_PUBLIC_FIELDS,
  PRODUCT_VENDOR_FIELDS,
} from '../presenter-allowlist';
import {
  vendorLocationComplete,
  vendorDirectionsUrl,
  isWithinServiceArea,
  haversineKm,
  SERVICE_CITY_CENTER,
} from '../delivery-math';
import { pickAllowed } from '../update-whitelist';
import {
  normalizeArabicName,
  hasReservedOfficialName,
  isOfficialTrustSlug,
  normalizeVendorPhone,
} from '../news-events-extra';
import {
  bilingualPair,
  fetchStaleTranslationFields,
  fillContentI18nOnRead,
  maskStaleTranslationFields,
  staleFieldsMatchingRow,
  truncateAtWord,
  detectContentLang,
  setTranslationFrozenCache,
  CONTENT_I18N_DICT_VERSION,
} from '../content-i18n';
import { describeContentTranslations } from '../translation-lifecycle';
// R64 Path A (D19) — حذف صورة المنتج من الدلو مع حذف المنتج.
import {
  UploadsModule,
  UploadsService,
  extractStoragePath,
} from '../uploads/uploads.module';
import {
  isNoPaymentCategorySlug,
  isNoProductPublishCategorySlug,
  isRevenueModel,
  REVENUE_MODELS,
  isCarsKind,
  isRentalCarsKind,
  commissionCanAccrueForSection,
} from '../commission';
import {
  ACTIVITY_FROZEN_MESSAGE_AR,
  assertActivityNotFrozen,
  isActivityFrozen,
  shouldSuppressFrozenNotification,
} from '../commission-freeze';
import {
  isCategoryActive,
  categorySlugChangeAllowed,
  CATEGORY_DISABLED_MESSAGE_AR,
  PROTECTED_CATEGORY_SLUG_MESSAGE_AR,
} from '../category-gates';
import { ALL_R8_PRODUCTS } from '../round8-seed-data';
import { healMergedAdsActivity, MERGED_ADS_ACTIVITY_NAME } from '../seed';
import {
  sortVendorsNearest,
  AREA_ZONE_KEYWORDS,
  areaZoneId,
  normalizeArea,
} from '../delivery-math';
import {
  FavoritesService,
  FavoritesModule,
} from '../favorites/favorites.module';
import {
  QUANTITY_TYPES,
  normalizeQuantityType,
  isOpenQuantity,
  PRODUCT_NAME_MAX,
  PRODUCT_DESCRIPTION_MAX,
  MAX_QUANTITY,
  PRODUCT_SIZES_MAX_COUNT,
  isValidProductSize,
  PRODUCT_SIZE_INVALID_MESSAGE_AR,
} from '../product-quantity';
import type { QuantityType } from '../product-quantity';
import {
  StockWatchService,
  StockWatchModule,
} from '../stock-watch/stock-watch.module';
// Phase A-1 — استيراد منتجات التاجر من Excel/CSV (وحدة نقية + قالب).
import {
  buildProductTemplateXlsx,
  parseProductImportFile,
  validateProductImport,
  ProductImportFileError,
  PRODUCT_IMPORT_MAX_FILE_BYTES,
  PRODUCT_IMPORT_TOO_LARGE_MESSAGE_AR,
  normalizeAr,
  PRODUCT_IMPORT_FIELDS,
  type ProductImportField,
} from './product-excel';
// عقد المنتج (جولة ١ F1): سعر>0 + وصف إجباري + oldPrice>السعر +
// صورة https آمنة أو افتراضي داخلي — انظر product-contract.ts.
import {
  productContractError,
  resolveProductImageForWrite,
  presentProductImage,
  roundPrice,
  isSafePublicImageUrl,
  PUBLIC_IMAGE_URL_ERROR_AR,
  isDefaultProductImage,
} from '../product-contract';
import { sharedLimiter, type SharedLimiter } from '../scale/shared-limiter';
// صورة المنتج بالذكاء الاصطناعي: بوابة مقفولة افتراضيًا، معاينة
// معلّقة محفوظة، والنشر بموافقة صريحة بس (أحمد 2026-12-15).
import {
  AI_IMAGE_STATE_AR,
  AI_IMAGE_STATE_EN,
  aiImageAttestationGovernance,
  aiImageModerationMode,
  buildAiImagePrompt,
} from '../ai-product-image';
import {
  expansionAiFrozen,
  expansionTranslationFrozen,
} from '../expansion-center/expansion-center.module';
import {
  AI_IMAGE_LABEL_AR,
  AI_IMAGE_LABEL_EN,
  AI_IMAGE_PUBLISHED_LABEL_AR,
  AiImageQuotaError,
  assertAiImageDataUrl,
  screenAiImageOutput,
  resolveAiImageProvider,
} from '../ai-image-cloudflare';
import { createHash, randomUUID } from 'crypto';
import { computeOnboardingReadiness } from '../workflow/onboarding-readiness';
import { AiProductImageVariant } from '../entities';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Public-catalog liveness gate (SQL form, vendor alias `v`): a
 *  frozen or activation-paused vendor's products never reach the
 *  guest/customer on ANY public read — listProducts, comparePrices
 *  and searchDrugs share this exact predicate (adv5 P2-14; the
 *  compare/drug paths previously checked status only, so a frozen
 *  vendor stayed discoverable there). SQL mirror of
 *  activationPowersOn's state/trial core (pending-terms fee pause
 *  is enforced exactly on getProduct/listVendorProducts). */
const PUBLIC_VENDOR_LIVE_SQL = `COALESCE(v."activityFrozen", false) = false
         AND (v."activationState" IS NULL OR v."activationState" = 'active'
              OR (v."activationState" = 'trial'
                  AND v."trialEndsAt" IS NOT NULL
                  AND v."trialEndsAt" >= CURRENT_DATE))`;

/** Quality batch 6 — typed view of the ledger summary enrichVendor
 *  consumes (PeopleService.buildSubscriptionSummary row, delivered
 *  through subscriptionSummariesFor's Record<string, any>). Only the
 *  fields this module reads; money fields stay private-gated below. */
interface VendorSubscriptionSummary {
  status?: string | null;
  startsAt?: string | null;
  pattern?: string | null;
  firstSubscriptionPaid?: boolean;
  firstListingBlocked?: boolean;
  firstListingAllowed?: boolean;
  subscriptionPaidUntil?: string | null;
  totalPaidLifetime?: number;
  paidThisMonth?: number;
  owedMonths?: number;
  owedAmount?: number;
  amountMonthly?: number;
  commissionPercent?: number;
  revenueModel?: string;
}

/** Legacy nested bank-account shape (Audit R1-A): bankAccount held an
 *  object instead of the flat number string. Unknown-guarded read —
 *  a flat string (canonical) or anything else yields null. */
interface LegacyNestedBankAccount {
  accountNumber?: unknown;
  bankName?: unknown;
  accountHolderName?: unknown;
}
function nestedBankAccount(
  d?: PaymentDetails | null,
): LegacyNestedBankAccount | null {
  const raw: unknown = d?.bankAccount;
  return raw !== null && typeof raw === 'object' ? raw : null;
}

/** Scalar id text: strings pass, numbers stringify, objects never
 *  become '[object Object]' in a comparison or a push tag. */
function scalarIdText(x: unknown): string {
  return typeof x === 'string'
    ? x
    : typeof x === 'number' || typeof x === 'bigint'
      ? String(x)
      : '';
}

export class CategoryDto {
  @IsString() @MaxLength(255) nameAr!: string;
  @IsOptional() @IsString() @MaxLength(255) nameEn?: string;
  @IsString() @MaxLength(128) slug!: string;
  @IsOptional() @IsString() @MaxLength(255) icon?: string;
  @IsOptional() @IsNumber() @Max(1000000) sortOrder?: number;
  // R35 (F-LocalOnly, D-71): the column exists on the entity (isActive,
  // default true) but the DTO never exposed it, so the owner enable/
  // disable toggle (toggleCat) had no server field to write to.
  @IsOptional() @IsBoolean() isActive?: boolean;
}
/** R4-D460: real all-optional DTO for PATCH (was Partial<> = no pipe,
 *  ending in Object.assign — id/parentId/createdAt were writable).
 *  parentId is deliberately NOT writable here. */
export class UpdateCategoryDto {
  // R4-D462 (train 19): same caps as CategoryDto (silent-clean trap).
  @IsOptional() @IsString() @MaxLength(255) nameAr?: string;
  @IsOptional() @IsString() @MaxLength(255) nameEn?: string;
  @IsOptional() @IsString() @MaxLength(128) slug?: string;
  @IsOptional() @IsString() @MaxLength(255) icon?: string;
  @IsOptional() @IsNumber() @Max(1000000) sortOrder?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}
export class VendorDto {
  @IsString() @MaxLength(255) nameAr!: string;
  @IsOptional() @IsString() @MaxLength(255) nameEn?: string;
  @IsString() @MaxLength(128) categoryId!: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsString() @MaxLength(5000) descriptionEn?: string | null;
  @IsOptional() @IsString() @MaxLength(1000) hours?: string;
  @IsOptional() @IsString() @MaxLength(1000) hoursEn?: string | null;
  @IsOptional() @IsString() @MaxLength(255) areaEn?: string | null;
  @IsOptional() @IsString() @MaxLength(255) city?: string;
  /** Vendor location (2026-12-08 — Ahmed: every vendor registers his
   *  EXACT place — GPS pin / map pick + area). Required on BOTH
   *  registration paths (POST /vendors and POST /vendors/owner —
   *  OwnerVendorDto extends this DTO): the pin + area are the
   *  delivery-fee origin and the customer's directions target, so a
   *  registration without them is 400 with a clear Arabic message.
   *  Legacy rows created before this rule keep working (no retroactive
   *  block) and are prompted to add the pin in the panels instead —
   *  see `locationComplete` on the vendor read. The approval path
   *  (approveVendorJoin) does NOT re-check: a pending request filed
   *  before the rule is approved as-is and prompted afterwards. */
  // موقع النشاط إجباري عند التسجيل (دبوس GPS + منطقة) — بلا موقع يرفض الطلب برسالة واضحة.
  @IsString({ message: 'المنطقة مطلوبة — حدّد منطقة النشاط' })
  @IsNotEmpty({ message: 'المنطقة مطلوبة — حدّد منطقة النشاط' })
  @MaxLength(255)
  area!: string;
  /** قسم السيارات — النوع الفرعي (أحمد 2026-12-09): used (مستعملة)
   *  / new (جديدة) / rental (تأجير) / workshop (ورش صيانة). للسيارات
   *  بس؛ قيمة في قسم تاني مرفوضة، وسيارات بلا قيمة = 'used'. */
  @IsOptional() @IsString() @MaxLength(255) carsKind?: string;
  /** Business contact mobile — Egyptian mobile, 01 + 9 digits. */
  @IsOptional()
  @IsString()
  @Matches(/^0[0-9]{8,10}$/, {
    message:
      'رقم الهاتف لازم يكون موبايل مصري (01 وبعده 9 أرقام) — والجهات الحكومية/الإخبارية تقدر تسجل رقمًا أرضيًا',
  })
  phone?: string;
  /** R56 (F8, D-V1b-1): business photo — public URL returned by
   *  POST /uploads/photo (kind 'vendor'), set by the onboarding wizard.
   *  The Vendor entity column already existed (seed heal only); the DTO
   *  never exposed it, so ValidationPipe (whitelist) stripped it and
   *  every picked vendor photo was silently lost. */
  @IsOptional() @IsString() @MaxLength(2048) imageUrl?: string;
  @IsNumber(
    {},
    { message: 'حدّد موقع النشاط على الخريطة — خط العرض (lat) مطلوب' },
  )
  @Min(-90, { message: 'خط العرض (lat) يجب أن يكون بين -90 و 90' })
  @Max(90, { message: 'خط العرض (lat) يجب أن يكون بين -90 و 90' })
  lat!: number;
  @IsNumber(
    {},
    { message: 'حدّد موقع النشاط على الخريطة — خط الطول (lng) مطلوب' },
  )
  @Min(-180, { message: 'خط الطول (lng) يجب أن يكون بين -180 و 180' })
  @Max(180, { message: 'خط الطول (lng) يجب أن يكون بين -180 و 180' })
  lng!: number;
  @IsOptional() @IsObject() paymentDetails?: PaymentDetails;
  /** «فاتح دلوقتي» — مواعيد العمل والإجازة: workingDays [0=الأحد …
   *  6=السبت] (null = كل يوم)، workingHours {from,to} "HH:MM" بتوقيت
   *  القاهرة (null = بلا قيد ساعات)، closedFrom/closedUntil إجازة
   *  YYYY-MM-DD شاملة الطرفين، closedReason يظهر للعميل. التحقق
   *  في updateVendorProfile / createVendor عبر
   *  validateVendorClosedInput — الـ DTO بيبيّضها بس. */
  @IsOptional() @IsArray() @ArrayMaxSize(7) workingDays?: number[] | null;
  @IsOptional() @IsObject() workingHours?: { from: string; to: string } | null;
  @IsOptional() @IsString() @MaxLength(64) closedFrom?: string | null;
  @IsOptional() @IsString() @MaxLength(64) closedUntil?: string | null;
  @IsOptional() @IsString() @MaxLength(500) closedReason?: string | null;
}
/** Fix round 6, I1(a) — owner-created business (POST /vendors/owner).
 *  Same business fields as a join request, PLUS the owner the business
 *  belongs to (required: the owner creates it FOR a merchant) and
 *  optional owner-set terms. The owner IS the approver, so the business
 *  is created approved with REAL subscription terms — never a local
 *  «مدفوع» with no server row. */
export class OwnerVendorDto extends VendorDto {
  @IsString() @MaxLength(128) ownerId!: string;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  amountMonthly?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) commissionPercent?: number;
  /** R65 — the per-vendor revenue model (see VendorTermsDto). */
  @IsOptional() @IsIn(REVENUE_MODELS) revenueModel?: string;
  /** عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01) —
   *  الموظف اللي جاب التاجر (Employee.id)، يُختار من dropdown عند
   *  الاعتماد؛ غيابه = «مباشر / مفيش موظف» (NULL). يُتحقق منه في
   *  approveVendorJoin (موظف نشط موجود). */
  @IsOptional() @IsString() @MaxLength(128) recruitedByEmployeeId?: string;
  /** تدفق التفعيل (أحمد 2026-12-10): اختيار المالك عند الاعتماد —
   *  'terms' «موافق ونطبق عليه الشروط» (الافتراضي) أو 'trial'
   *  «موافق ونديله فترة تجربة» مع trialDays. */
  @IsOptional() @IsIn(['terms', 'trial']) activationMode?: string;
  @IsOptional() @IsNumber() @Min(1) @Max(365) trialDays?: number;
}
/** Owner-only terms for a vendor (step 2 of the join approval):
 *  commission % on online-buy sections + the monthly subscription.
 *  The owner may pass a planId, or an amountMonthly (a plan with that
 *  monthly price is found or created) — the app's panel sets an amount.
 *  Fix round 15 (R-31a): `categoryId` — the owner's publishing-section
 *  choice. The old DTO had no such field, so ValidationPipe
 *  (`whitelist: true`) silently stripped it and the vendor kept the
 *  section he REQUESTED (a restaurant stayed in «الملاعب والرياضة»)
 *  no matter what the owner picked at approval. */
export class VendorTermsDto {
  @IsOptional() @IsNumber() @Min(0) @Max(100) commissionPercent?: number;
  @IsOptional() @IsString() @MaxLength(128) planId?: string;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  amountMonthly?: number;
  @IsOptional() @IsString() @MaxLength(128) categoryId?: string;
  /** R65 — the per-vendor revenue model (Ahmed 2026-12-06): the
   *  owner chooses per vendor 'subscription' | 'commission' | 'both'.
   *  'commission' takes NO subscription terms (amountMonthly/planId
   *  with it is 400). Ahmed 2026-12-09: the model choice is open
   *  for EVERY vendor in EVERY section (subscription / commission /
   *  both, any amount may be 0) — the old booking-section gate is
   *  gone. Commission only ACCRUES where money is collected in-app
   *  (online orders + car-rental bookings); on other sections a %
   *  above 0 is stored as the owner's chosen term but accrues 0.
   *  Default for used/new/workshop cars is 'subscription' with
   *  commission 0. Omitted = keep the vendor's current model. */
  @IsOptional() @IsIn(REVENUE_MODELS) revenueModel?: string;
  /** تغيير الرسوم بتاريخ تنفيذ (أحمد 2026-12-10): لو اتبعت،
   *  التعديل يمشي تدفق الرسوم الجديدة (إشعار -> موافقة -> دفع)
   *  بدل التطبيق الفوري. */
  @IsOptional() @IsString() @MaxLength(64) effectiveDate?: string;
}
/** Fix round 5, H6 — one-call join approval (atomic): approve the
 *  pending vendor AND set its terms in a single owner call, optionally
 *  re-pointing the business to its true requester (ownerId). The old
 *  two-step flow (PATCH status, then PATCH terms) let the frontend
 *  approve the wrong row — or a row whose ownerId was never the
 *  requester — and left the vendor's home stuck on «قيد مراجعة» with
 *  the business owned by someone else.
 *  Fix round 7, N5 — when BOTH amountMonthly and planId are passed,
 *  amountMonthly WINS (the owner's typed amount is the decision; the
 *  planId the frontend sends is only the category-tier default). */
export class VendorApproveDto {
  @IsOptional() @IsString() @MaxLength(128) ownerId?: string;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  amountMonthly?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) commissionPercent?: number;
  @IsOptional() @IsString() @MaxLength(128) planId?: string;
  /** Fix round 15 (R-31a): the owner's publishing-section choice at
   *  approval — applied BEFORE the status flip, so the auto-terms
   *  (G1) are built for the CHOSEN section, not the requested one. */
  @IsOptional() @IsString() @MaxLength(128) categoryId?: string;
  /** R65 — the per-vendor revenue model chosen at approval (same
   *  rules as VendorTermsDto: 'commission' creates NO subscription
   *  row — amountMonthly/planId with it is 400 — and the model is
   *  the owner's free choice for every section, Ahmed 2026-12-09). */
  @IsOptional() @IsIn(REVENUE_MODELS) revenueModel?: string;
  /** قسم السيارات — النوع الفرعي عند الاعتماد (أحمد 2026-12-09):
   *  used / new / rental / workshop. للسيارات بس؛ قيمة غلط أو
   *  في قسم تاني مرفوضة. بلا قيمة: يفضل النوع اللي في الطلب،
   *  وسيارات بلا نوع أصلًا = 'used'. */
  @IsOptional() @IsString() @MaxLength(255) carsKind?: string;
  /** أحمد 2026-12-09 (قسم واحد لكل تاجر): `categoryIds` أُلغي —
   *  التاجر قسم واحد بس (categoryId). أي `categoryIds` غير فاضٍ
   *  يترفض 400 من approveVendorJoin — الحقل متساب في الـ DTO
   *  عشان الرفض يبقى صريح بدل ما الـ whitelist يمسحه في صمت
   *  (كان N46: اعتماد متعدد الأقسام مع صفوف إخوة siblings). */
  @IsOptional() @IsArray() @ArrayMaxSize(100) categoryIds?: string[];
  /** عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01) —
   *  الموظف اللي جاب التاجر (Employee.id)؛ غيابه = «مباشر». */
  @IsOptional() @IsString() @MaxLength(128) recruitedByEmployeeId?: string;
  /** تدفق التفعيل (أحمد 2026-12-10): اختيار المالك عند الاعتماد —
   *  'terms' «موافق ونطبق عليه الشروط» (الافتراضي) أو 'trial'
   *  «موافق ونديله فترة تجربة» مع trialDays. */
  @IsOptional() @IsIn(['terms', 'trial']) activationMode?: string;
  @IsOptional() @IsNumber() @Min(1) @Max(365) trialDays?: number;
}
/** Fix round 5, H6 — the business activation toggle, persisted.
 *  The frontend toggle used to flip a LOCAL `active` flag only, so a
 *  fresh render re-derived it from the server status and the toggle
 *  "flipped back". There was no server endpoint for it at all. */
export class VendorActiveDto {
  @IsBoolean() active!: boolean;
}
export class PaymentDetailsDto {
  @IsObject() paymentDetails!: PaymentDetails;
  /** R63 — the vendor's explicitly enabled methods (server codes).
   *  Optional: omitted = preserve the existing list (or NULL legacy
   *  mode) — this is what keeps the onboarding wizard's merge-not-
   *  wipe rule safe; null = reset to legacy derive mode; an array =
   *  the new explicit list (validated server-side: known enableable
   *  codes only, ≥1 method, every enabled non-cash method needs a
   *  number — see validateVendorPaymentSave). */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(32, { each: true })
  @ArrayMaxSize(20)
  enabledPaymentMethods?: PaymentMethod[] | null;
  /** سياسة دفع التاجر (Ahmed 2026-12-08 20:24 + 20:29): التاجر هو
   *  اللي يختار من الأربع أوضاع — online_full / cash_full /
   *  split_cash / split_online. اختياري: غيابه = السياسة الحالية
   *  زي ما هي. المالك (admin) مبيغيرهاش — قراءة بس (403 لو بعتها).
   *  العربون إجباري مع التقسيم (10–100000 جنيه). */
  @IsOptional() @IsString() @MaxLength(255) paymentMode?: string | null;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Max(99999999.99)
  depositAmount?: number | null;
}
export class ProductDto {
  /** حد الاسم = حد عموده (255) — نفس حد استيراد Excel. */
  @IsString({ message: 'اسم المنتج إجباري — اكتب اسم المنتج قبل الحفظ.' })
  @IsNotEmpty({ message: 'اسم المنتج إجباري — اكتب اسم المنتج قبل الحفظ.' })
  @MaxLength(PRODUCT_NAME_MAX)
  nameAr!: string;
  /** وصف المنتج المعروض للعميل — اختياري (Ahmed 2026-12-15 إضافة سريعة: اسم+سعر بس إجباريان).
   *  حده 2000 = حد عموده بعد التوسيع — نفس حد استيراد Excel.
   *  الخدمة هي الحكم النهائي (تعديل/مسارات بلا ValidationPipe). */
  @IsOptional()
  @IsString({
    message: 'وصف المنتج لازم يكون نصًا — اكتبه أو سيبه فاضي وكمّله بعدين.',
  })
  @MaxLength(PRODUCT_DESCRIPTION_MAX)
  description?: string | null;
  /** ترجمة إنجليزية اختيارية — فاضية تتولد تلقائيًا (أحمد 2026-12-15). */
  @IsOptional() @IsString() @MaxLength(PRODUCT_NAME_MAX) nameEn?: string | null;
  @IsOptional() @IsString() @MaxLength(PRODUCT_DESCRIPTION_MAX) descriptionEn?:
    string | null;
  @IsString() @MaxLength(128) categoryId!: string;
  /** السعر إجباري وأكبر من صفر (الخدمة تفرضه؛ R1-D001). */
  @IsNumber(
    { maxDecimalPlaces: 2 },
    {
      message:
        'سعر المنتج لازم يكون أكبر من صفر وبالقرش (خانتين عشريتين كحد أقصى) — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ.',
    },
  )
  @Max(99999999.99)
  price!: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) oldPrice?:
    number | null;
  @IsOptional() @IsString() @MaxLength(32) unit?: string;
  /** مخزون الكمية المحدودة: عدد صحيح >= 0. عند quantityType='open'
   *  يُحفظ لكنه لا ينقص ولا يحجب الطلب. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(MAX_QUANTITY, {
    message: 'الكمية بالمخزون كبيرة أوي — الحد الأقصى 1000000، راجع الرقم.',
  })
  stock?: number;
  /** نوع الكمية: 'limited' (مخزون ينقص ويقف عند الصفر) أو 'open'
   *  (بلا حد — مطعم). غيابه عند الإنشاء = 'limited' (الافتراضي
   *  الآمن المتوافق مع البيانات القديمة)؛ الخدمات تُخزَّن 'open'. */
  @IsOptional() @IsIn(QUANTITY_TYPES) quantityType?: QuantityType;
  /** الصورة اختيارية إدخالًا: فارغة = افتراضي داخلي مناسب؛ المُدخلة
   *  لازم http(s) آمنة (R1-D402) — الخدمة تفرض وتولّد. */
  @IsOptional() @IsString() @MaxLength(2048) imageUrl?: string | null;
  @IsOptional() @IsBoolean() isAvailable?: boolean;
  /** Fix round 10 follow-up (2026-11-29) — 'service' | 'product'
   *  (default 'product'); settable on product create/update so a
   *  vendor can flag a service explicitly. */
  @IsOptional() @IsIn(['service', 'product']) kind?: 'service' | 'product';
  /** Fix round 15 follow-up (R-26) — clothing sizes from the product's
   *  own data, e.g. ['S','M','L','XL'] or abaya sizes
   *  ['52','54','56','58','60']. Sent as an array, or as one
   *  comma-separated string (the merchant panel's text field) —
   *  normalised server-side (trimmed, de-duplicated, blanks dropped).
   *  Null/empty = the product has no sizes. */
  /** صالونات/مواعيد (2026-12-21): مدة الخدمة بالدقائق (15–480
   *  بخطوات 15) وعربون خاص بها — للخدمات بس عمليًا. */
  @IsOptional() @IsInt() @Min(15) @Max(480) serviceDurationMinutes?:
    number | null;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  depositAmount?: number | null;
  @IsOptional() sizes?: string[] | string | null;
  /** Food-extra F-15: menu section + display order + per-size prices
   *  + vendor extras for this item. */
  @IsOptional() @IsString() @MaxLength(80) menuSection?: string | null;
  @IsOptional() @IsString() @MaxLength(80) menuSectionEn?: string | null;
  @IsOptional() @IsInt() @Min(0) @Max(100000) sortOrder?: number;
  @IsOptional() sizePrices?: { size: string; price: number }[] | null;
  @IsOptional() extras?:
    { code: string; nameAr: string; nameEn?: string; price: number }[] | null;
  /** Food-extra F-14: grocery expiry/batch. */
  @IsOptional() @IsString() @MaxLength(10) expiryDate?: string | null;
  @IsOptional() @IsString() @MaxLength(80) batchCode?: string | null;
}
/** R4-D460: real all-optional DTO for PATCH /products/:id (was
 *  Partial<ProductDto> = no pipe, ending in Object.assign(p, rest) —
 *  vendorId/id/createdAt were writable). Same fields as create;
 *  categoryId stays declared so the service's one-section guard can
 *  400 a move instead of silently ignoring it. Price rules (>0)
 *  remain the service contract's job on the merged state. */
export class UpdateProductDto {
  @IsOptional() @IsString() @MaxLength(PRODUCT_NAME_MAX) nameAr?: string;
  @IsOptional()
  @IsString()
  @MaxLength(PRODUCT_DESCRIPTION_MAX)
  description?: string;
  @IsOptional() @IsString() @MaxLength(PRODUCT_NAME_MAX) nameEn?: string | null;
  @IsOptional() @IsString() @MaxLength(PRODUCT_DESCRIPTION_MAX) descriptionEn?:
    string | null;
  @IsOptional() @IsString() @MaxLength(128) categoryId?: string;
  // R4-D462 (train 19): same money caps as ProductDto (silent trap);
  // the > 0 / oldPrice > price service contract stays as it was.
  @IsOptional()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    {
      message:
        'سعر المنتج لازم يكون أكبر من صفر — اكتب سعرًا صحيحًا بالجنيه قبل الحفظ.',
    },
  )
  @Max(99999999.99)
  price?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) oldPrice?:
    number | null;
  @IsOptional() @IsString() @MaxLength(32) unit?: string;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(MAX_QUANTITY, {
    message: 'الكمية بالمخزون كبيرة أوي — الحد الأقصى 1000000، راجع الرقم.',
  })
  stock?: number;
  @IsOptional() @IsIn(QUANTITY_TYPES) quantityType?: QuantityType;
  @IsOptional() @IsString() @MaxLength(2048) imageUrl?: string | null;
  @IsOptional() @IsBoolean() isAvailable?: boolean;
  @IsOptional() @IsIn(['service', 'product']) kind?: 'service' | 'product';
  /** صالونات/مواعيد (2026-12-21): مدة الخدمة بالدقائق (15–480
   *  بخطوات 15) وعربون خاص بها — للخدمات بس عمليًا. */
  @IsOptional() @IsInt() @Min(15) @Max(480) serviceDurationMinutes?:
    number | null;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  depositAmount?: number | null;
  @IsOptional() sizes?: string[] | string | null;
  /** Food-extra F-15: menu section + display order + per-size prices
   *  + vendor extras for this item. */
  @IsOptional() @IsString() @MaxLength(80) menuSection?: string | null;
  @IsOptional() @IsString() @MaxLength(80) menuSectionEn?: string | null;
  @IsOptional() @IsInt() @Min(0) @Max(100000) sortOrder?: number;
  @IsOptional() sizePrices?: { size: string; price: number }[] | null;
  @IsOptional() extras?:
    { code: string; nameAr: string; nameEn?: string; price: number }[] | null;
  /** Food-extra F-14: grocery expiry/batch. */
  @IsOptional() @IsString() @MaxLength(10) expiryDate?: string | null;
  @IsOptional() @IsString() @MaxLength(80) batchCode?: string | null;
}

/** Fix round 15 follow-up (R-26) — normalise a sizes value from any
 *  product write (array or comma text) into the stored string array. */
export function normalizeSizes(input: unknown): string[] | null {
  if (input == null) return null;
  // Non-scalar entries never stringify to '[object Object]' sizes.
  const scalar = (x: unknown): string =>
    typeof x === 'string'
      ? x
      : typeof x === 'number' || typeof x === 'boolean'
        ? String(x)
        : '';
  const raw: string[] = Array.isArray(input)
    ? input.map(scalar)
    : // Split on the ASCII comma AND the Arabic comma (،) — a vendor
      // typing sizes in Arabic writes «XL، XXL», not «XL, XXL».
      scalar(input).split(/[,،]/);
  const out: string[] = [];
  for (const s of raw) {
    const t = s.trim();
    if (!t || out.includes(t)) continue;
    // ADV3: reject markup-bearing / overlong sizes at write time on
    // every path through here (create, update) — a size is rendered
    // into an <option> for every visitor, so '<'/'"'/'=' etc. must
    // never be stored. The frontend esc()s too (defence in depth
    // for legacy rows).
    if (!isValidProductSize(t))
      throw new BadRequestException(PRODUCT_SIZE_INVALID_MESSAGE_AR);
    out.push(t);
  }
  if (out.length > PRODUCT_SIZES_MAX_COUNT)
    throw new BadRequestException('المقاسات كتيرة أوي — قلّلها.');
  return out.length ? out : null;
}

/** Food-extra F-15: per-size prices [{size, price}] — validated like
 *  sizes (no markup labels), price > 0, no duplicate size. */
export function normalizeSizePrices(
  input: unknown,
): { size: string; price: number }[] | null {
  if (input == null) return null;
  if (!Array.isArray(input))
    throw new BadRequestException('أسعار الأحجام لازم تكون قائمة');
  if (input.length > PRODUCT_SIZES_MAX_COUNT)
    throw new BadRequestException('الأحجام كتيرة أوي — قلّلها.');
  const out: { size: string; price: number }[] = [];
  for (const raw of input) {
    const r = (raw ?? {}) as { size?: unknown; price?: unknown };
    const size = typeof r.size === 'string' ? r.size.trim() : '';
    const price = Number(r.price);
    if (!isValidProductSize(size))
      throw new BadRequestException(PRODUCT_SIZE_INVALID_MESSAGE_AR);
    // Money-adv6 P2-1: 0.004 passed ">0" then rounded to 0.00 in
    // jsonb — a free size. Scale (<=2 decimals) is required.
    if (!Number.isFinite(price) || price <= 0 || !moneyHasValidScale(price)) {
      throw new BadRequestException(
        `سعر حجم «${size}» لازم يكون أكبر من صفر وبحد أقصى قرشين`,
      );
    }
    assertMoneyCap(price, 'سعر الحجم');
    if (out.some((x) => x.size === size))
      throw new BadRequestException(`الحجم «${size}» مكرر`);
    out.push({ size, price: roundPrice(price) });
  }
  return out.length ? out : null;
}
/** Food-extra F-15: vendor extras for one product [{code,nameAr,price}].
 *  [] is meaningful (no extras on this item) and kept; null clears to
 *  the platform catalogue fallback. */
export function normalizeProductExtras(
  input: unknown,
): { code: string; nameAr: string; nameEn: string; price: number }[] | null {
  if (input == null) return null;
  if (!Array.isArray(input))
    throw new BadRequestException('إضافات المنتج لازم تكون قائمة');
  if (input.length > 20)
    throw new BadRequestException('الإضافات كتيرة أوي — أقصاها 20');
  const out: {
    code: string;
    nameAr: string;
    nameEn: string;
    price: number;
  }[] = [];
  for (const raw of input) {
    const r = (raw ?? {}) as {
      code?: unknown;
      nameAr?: unknown;
      nameEn?: unknown;
      price?: unknown;
    };
    const code = typeof r.code === 'string' ? r.code.trim() : '';
    const nameAr = typeof r.nameAr === 'string' ? r.nameAr.trim() : '';
    // ADV6 P2-26: keep vendor-entered English; generate twin otherwise.
    const nameEnIn = typeof r.nameEn === 'string' ? r.nameEn.trim() : '';
    if (nameEnIn.length > 80 || /[<>"'=]/.test(nameEnIn))
      throw new BadRequestException('اسم الإضافة بالإنجليزية غير صحيح');
    const nameEn = nameEnIn || bilingualPair(nameAr, null).en || '';
    const price = Number(r.price);
    if (!/^[a-z0-9_]{1,64}$/.test(code))
      throw new BadRequestException(
        'كود الإضافة لازم يكون حروف إنجليزية صغيرة وأرقام و_ بس',
      );
    if (!nameAr || nameAr.length > 80 || /[<>"'=]/.test(nameAr))
      throw new BadRequestException('اسم الإضافة غير صحيح');
    if (!Number.isFinite(price) || price < 0 || !moneyHasValidScale(price))
      throw new BadRequestException(`سعر إضافة «${nameAr}» غير صحيح`);
    assertMoneyCap(price, 'سعر الإضافة');
    if (out.some((x) => x.code === code))
      throw new BadRequestException(`الإضافة «${nameAr}» مكررة`);
    out.push({ code, nameAr, nameEn, price: roundPrice(price) });
  }
  return out;
}
/** Food-extra F-14: expiry date must be a real YYYY-MM-DD (past is
 *  allowed to record — it then blocks ordering). */
export function normalizeExpiryDate(input: unknown): string | null {
  if (input == null || input === '') return null;
  const t = typeof input === 'string' ? input.trim() : '';
  const d = new Date(`${t}T12:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(t) ||
    Number.isNaN(d.getTime()) ||
    d.toISOString().slice(0, 10) !== t
  ) {
    throw new BadRequestException(
      'تاريخ الصلاحية لازم يكون تاريخًا حقيقيًا بصيغة YYYY-MM-DD',
    );
  }
  return t;
}

/** R35 — the PUBLIC vendor shape: method NAMES only. Full payment
 *  values never leave the server on a public read (see the module
 *  header): `paymentDetails` is always `{}` here and `paymentMethods`
 *  carries the available method names. Callers that may see full
 *  values pass `full: true` to enrichVendor instead. */
export function publicVendor(
  v: Vendor,
  phoneVisible = false,
  cardGatewayActive = false,
) {
  // Depths P1-3: explicit public allowlist, never spread-with-deletions.
  // ownerId / activationState / trial* / pendingEscalatedAt /
  // manuallySuspended / activityFrozen / depositAmount / paymentMode /
  // commissionPercent / revenueModel and any future column are absent
  // for guest and browsing customer. Phone: signed-in only (Ahmed
  // 2026-12-09 «أرقام للمسجلين بس»).
  return {
    ...pickFields(v, VENDOR_PUBLIC_FIELDS),
    id: v.id,
    nameAr: v.nameAr,
    phone: phoneVisible ? v.phone : null,
    phoneVisible,
    paymentDetails: {},
    paymentMethods: availablePaymentMethods(
      v.paymentDetails,
      v.enabledPaymentMethods,
      cardGatewayActive,
    ),
  };
}
/** Fix round 10 (W20-B3): does a PaymentDetails object carry ANY real
 *  detail? An empty {} (the join/owner-create default) counts as none,
 *  so the phone-derived Vodafone Cash default applies instead. */
function hasPaymentDetail(d?: PaymentDetails | null): boolean {
  return (
    !!d &&
    (!!d.bankAccount ||
      !!d.instapay ||
      !!d.wallets?.vodafone ||
      !!d.wallets?.etisalat ||
      !!d.wallets?.orange)
  );
}

/** Audit R1-A (F-A2) — legacy NESTED bank-account shape:
 *  `{bankAccount: {accountNumber, bankName, accountHolderName}}`.
 *  The canonical PaymentDetails shape is FLAT (bankAccount = the
 *  number string, bankAccountName = the holder name — see entities.ts),
 *  and the seed + frontend only ever send flat. But POST /vendors
 *  accepts any object and used to store it raw, so a nested payload
 *  was persisted as-is; sanitizePaymentDetails then dropped it on
 *  the next PATCH (trim(object) === '' -> whole paymentDetails
 *  silently wiped to {}), and stripPaymentDetailNames copied the
 *  nested object whole as the account value. Normalize nested ->
 *  flat FIRST, on every write path
 *  (sanitize + vendor creation), and strip defensively on read. */
export function normalizePaymentDetails(
  d?: PaymentDetails | null,
): PaymentDetails {
  if (!d) return {};
  const out: PaymentDetails = { ...d };
  const nested = nestedBankAccount(d);
  if (nested) {
    if (typeof nested.accountNumber === 'string')
      out.bankAccount = nested.accountNumber;
    else delete out.bankAccount;
    if (typeof nested.bankName === 'string' && !out.bankName)
      out.bankName = nested.bankName;
    if (typeof nested.accountHolderName === 'string' && !out.bankAccountName) {
      out.bankAccountName = nested.accountHolderName;
    }
  }
  return out;
}

/** Fix round 14 — normalize vendor payment details on write: trim
 *  every value, drop blank strings and empty wallet entries, so a
 *  half-filled form can never store « » as a wallet number (which
 *  hasPaymentDetail would then count as a real method). */
function sanitizePaymentDetails(d?: PaymentDetails | null): PaymentDetails {
  const n = normalizePaymentDetails(d);
  const trim = (s?: string | null) => (typeof s === 'string' ? s.trim() : '');
  const wallets: NonNullable<PaymentDetails['wallets']> = {};
  if (trim(n?.wallets?.vodafone)) wallets.vodafone = trim(n?.wallets?.vodafone);
  if (trim(n?.wallets?.etisalat)) wallets.etisalat = trim(n?.wallets?.etisalat);
  if (trim(n?.wallets?.orange)) wallets.orange = trim(n?.wallets?.orange);
  // S4b — the account-holder names ride along with the numbers (same
  // trim/drop-blank rule); dropping them here would silently erase the
  // names the OCR payee check compares against.
  const walletNames: NonNullable<PaymentDetails['walletNames']> = {};
  if (trim(n?.walletNames?.vodafone))
    walletNames.vodafone = trim(n?.walletNames?.vodafone);
  if (trim(n?.walletNames?.etisalat))
    walletNames.etisalat = trim(n?.walletNames?.etisalat);
  if (trim(n?.walletNames?.orange))
    walletNames.orange = trim(n?.walletNames?.orange);
  const out: PaymentDetails = {};
  if (Object.keys(wallets).length) out.wallets = wallets;
  if (Object.keys(walletNames).length) out.walletNames = walletNames;
  if (trim(n?.instapay)) out.instapay = trim(n?.instapay);
  if (trim(n?.instapayName)) out.instapayName = trim(n?.instapayName);
  if (trim(n?.bankAccount)) out.bankAccount = trim(n?.bankAccount);
  // اسم البنك يتحفظ مع الرقم (أحمد 2026-12-08) — إسقاطه هنا كان
  // هيمسح البنك من أي حفظ جديد.
  if (trim(n?.bankName)) out.bankName = trim(n?.bankName);
  if (trim(n?.bankAccountName)) out.bankAccountName = trim(n?.bankAccountName);
  return out;
}

/** S4b (N1, fix-s4-n1) — strip the PRIVATE registered names from a
 *  PaymentDetails object for a live customer, keeping the numbers.
 *  فكرة 3 (أحمد 2026-12-10): «اسم صاحب الحساب لازم يظهر للعميل لان
 *  العميل لما بييجي يدفع بيكتب اول اسمين م اسم صاحب الحساب دا لو
 *  تحويل بنكي» — so the BANK holder name (bankAccountName) stays,
 *  with the bank name + account number. Wallet/InstaPay holder
 *  names (walletNames / instapayName) are still stripped. Returns a
 *  NEW object; the input is never mutated. */
export function stripPaymentDetailNames(
  d?: PaymentDetails | null,
): PaymentDetails {
  if (!d) return {};
  const out: PaymentDetails = {};
  if (d.wallets) out.wallets = d.wallets;
  if (d.instapay) out.instapay = d.instapay;
  // Audit R1-A (F-A1): a LEGACY nested bankAccount object must never
  // pass through whole as the value. Emit the account-number string
  // + bank name + holder name as flat fields (فكرة 3).
  if (typeof d.bankAccount === 'string') out.bankAccount = d.bankAccount;
  else {
    const nested = nestedBankAccount(d);
    if (nested && typeof nested.accountNumber === 'string') {
      out.bankAccount = nested.accountNumber;
      if (typeof nested.bankName === 'string' && !d.bankName) {
        out.bankName = nested.bankName;
      }
      if (typeof nested.accountHolderName === 'string' && !d.bankAccountName) {
        out.bankAccountName = nested.accountHolderName;
      }
    }
  }
  // اسم البنك + اسم صاحب الحساب يفضلوا مع الرقم (أحمد 2026-12-08
  // و2026-12-10 فكرة 3) — العميل محتاج التلاتة عشان يحوّل بنكي.
  if (d.bankName) out.bankName = d.bankName;
  if (d.bankAccountName) out.bankAccountName = d.bankAccountName;
  return out;
}

/** إصلاح مال متوسط 2026-12-21 (بند 5): أرقام طرق الدفع المعطّلة
 *  لا تصل العميل الحي أبدًا — كانت enrichVendor تحذف الأسماء فقط
 *  وتُبقي أرقام المعطّلة فيحوّل العميل لحساب عطّله التاجر، بينما
 *  مسار getVendorPaymentMethods كان مصلحًا وحده. دالة واحدة
 *  للمسارين: تُبقي فقط أرقام الطرق المفعّلة صراحة (enabled=null
 *  وضع قديم مشتق: الكل مفعّل ضمنًا فلا حذف). المالك/التاجر نفسه
 *  (namesVisible) يرى الكل للتحرير — الحذف لقراءة العميل فقط. */
export function filterPaymentDetailsToEnabled(
  visible: PaymentDetails,
  enabled: readonly string[] | null | undefined,
): PaymentDetails {
  if (!enabled) return visible;
  const en = new Set(enabled);
  const wallets: NonNullable<PaymentDetails['wallets']> = {};
  if (en.has('vodafone_cash') && visible.wallets?.vodafone)
    wallets.vodafone = visible.wallets.vodafone;
  if (en.has('etisalat_cash') && visible.wallets?.etisalat)
    wallets.etisalat = visible.wallets.etisalat;
  if (en.has('orange_cash') && visible.wallets?.orange)
    wallets.orange = visible.wallets.orange;
  const out: PaymentDetails = {};
  if (Object.keys(wallets).length) out.wallets = wallets;
  if (en.has('instapay') && visible.instapay) out.instapay = visible.instapay;
  if (en.has('bank_transfer')) {
    if (visible.bankAccount) out.bankAccount = visible.bankAccount;
    if (visible.bankName) out.bankName = visible.bankName;
    if (visible.bankAccountName) out.bankAccountName = visible.bankAccountName;
  }
  return out;
}

/** D1 — the vendor object carries the APPROVED subscription amount as the
 *  single source of truth: subscriptionAmount = the latest subscription's
 *  plan priceMonthly (what the owner approved, e.g. 500 EGP/mo), plus
 *  commissionPercent (already on the row). No endpoint returns a category
 *  default (e.g. 350) as the vendor's subscription — a vendor with no
 *  subscription yet reports subscriptionAmount: null.
 *  Fix round 5, H1/H6 — the vendor object is now the ONE truth the
 *  business-management cards and the vendor's own home can read:
 *  `active` (true exactly when status === 'approved' — the activation
 *  toggle reads and persists this, it is not a local flag), `ownerId`
 *  + `ownerName` (the true owner, from the users table — never a
 *  locally resolved demo name), and the subscription fields from the
 *  ledger-derived summary when one was loaded. `subscriptionStatus`
 *  is the LEDGER-derived standing (paid/owed/grace/suspended/none) —
 *  it used to be the raw subscription-row status ('active'), which
 *  the frontend read as «مدفوع» for vendors that never paid a pound;
 *  the raw row status now lives only in `subscriptionRowStatus`.
 *  Fix round 7, N1 — the light public list used to skip the summary
 *  (no ?withSubs=1), so `subscriptionStatus` fell back to the raw row
 *  status there: the SAME business read «مدفوع» from the plain list
 *  and «متأخر» from ?withSubs=1, and the business-management label
 *  flapped between renders. listVendors now ALWAYS loads the batched
 *  summary (10 queries for 41 vendors after the round-6 I8 batching),
 *  so there is no summary-less fallback left anywhere. */
async function enrichVendor(
  subs: Repository<Subscription>,
  plans: Repository<SubscriptionPlan>,
  v: Vendor,
  full = false,
  /** Ledger-derived summary from PeopleService.subscriptionSummary (the
   *  ONE truth — attached on owner/single reads so business management
   *  agrees with the subscribers tab; the public list stays light
   *  unless ?withSubs=1 is passed). */
  summary?: VendorSubscriptionSummary,
  users?: Repository<User>,
  /** Fix round 6, I8 — preloaded row/plan/owner for list enrichment
   *  (enrichVendors loads all three once for the whole list instead of
   *  3 queries per vendor). Single reads omit it and load as before. */
  preload?: {
    sub?: Subscription | null;
    plan?: SubscriptionPlan | null;
    owner?: User | null;
    categorySlug?: string | null;
  },
  /** S4b (N1/N5, fix-s4-n1) — visibility of the PRIVATE parts of a
   *  full read: the wallet/InstaPay holder names and the
   *  subscription money. Defaults to true (every pre-existing caller
   *  keeps its shape); getVendor / listVendors pass false for a live
   *  customer, who sees the payment numbers (+ bank name + bank
   *  holder name, فكرة 3 أحمد 2026-12-10) only.
   *  أحمد 2026-12-09 (أرقام للمسجلين بس): `phoneVisible` — true
   *  يعني القارئ مسجَّل فيشوف رقم التواصل؛ الضيف ياخد null. */
  visibility?: {
    namesVisible?: boolean;
    moneyVisible?: boolean;
    phoneVisible?: boolean;
    cardGatewayActive?: boolean;
  },
) {
  // R35 — `full` is the ONLY path to payment values and subscription
  // money: the vendor's owner, the platform owner, or a customer with
  // a live order/booking with this vendor (see canSeeVendorFull). A
  // public read gets method names only (publicVendor) and NO money
  // fields: no commissionPercent, no subscriptionAmount, no owed /
  // paid totals. Status words (subscriptionStatus / standing / plan
  // name) and the owner's public name stay — they are storefront data.
  // S4b (N1/N5) — a live customer is full but NOT private: he sees
  // the payment numbers (+ bank name + bank holder name, فكرة 3) but
  // never the wallet/InstaPay names and never the subscription money.
  const namesVisible = visibility?.namesVisible !== false;
  const moneyVisible = visibility?.moneyVisible !== false;
  // Depths P1-3: three explicit shapes. Private (vendor himself /
  // platform owner) = full allowlist; live customer = public +
  // payment numbers only; everyone else = public allowlist.
  const priv = full && namesVisible;
  const base = priv
    ? pickFields(v, VENDOR_FULL_FIELDS)
    : full
      ? pickFields(v, VENDOR_LIVE_CUSTOMER_FIELDS)
      : publicVendor(
          v,
          visibility?.phoneVisible === true,
          visibility?.cardGatewayActive === true,
        );
  // Dynamic keys (paymentMethods / phoneVisible) and private-field
  // deletions ride on a Record view of the same object.
  const baseRec = base as unknown as Record<string, unknown>;
  if (full)
    baseRec.paymentMethods = availablePaymentMethods(
      v.paymentDetails,
      v.enabledPaymentMethods,
      visibility?.cardGatewayActive === true,
    );
  // القراءة الكاملة دايمًا لقارئ مسجَّل (مالك النشاط/المالك/عميل
  // حي) — رقم التواصل ظاهر له، فالعلامة true موحَّدة مع publicVendor.
  if (full) baseRec.phoneVisible = true;
  if (full && !namesVisible && baseRec.paymentDetails) {
    // بند 5: أسماء خاصة محذوفة + أرقام الطرق المعطّلة محذوفة معًا.
    baseRec.paymentDetails = filterPaymentDetailsToEnabled(
      stripPaymentDetailNames(baseRec.paymentDetails),
      v.enabledPaymentMethods,
    );
  }
  // Final-merge follow-up — wrongfulRejectStrikes is an internal trust
  // signal (S4b symmetric flagging): like the registered names above,
  // a live customer must never see it; only the vendor himself and the
  // platform owner do (their reads keep the column via the spread).
  if (full && !namesVisible) {
    delete baseRec.wrongfulRejectStrikes;
    // نفس الحقول الداخلية بتاعة publicVendor: العميل الحي يشوف
    // أرقام الدفع اللي هيحوّل عليها بس، لا شؤون التاجر مع المنصة.
    for (const k of [
      'frozenAt',
      'frozenById',
      'freezeReason',
      'termsAgreedAt',
      'recruitedByEmployeeId',
      'firstListingAllowed',
    ]) {
      delete baseRec[k];
    }
  }
  // S4b (N5) — commissionPercent is a real COLUMN, so the `{ ...v }`
  // spread above carries it: delete it from the base when the money
  // half is private (the block below only re-adds it for private
  // readers). subscriptionAmount is computed, not a column, so the
  // block gate alone covers it.
  if (full && !moneyVisible) {
    delete baseRec.commissionPercent;
  }
  const sub =
    preload?.sub !== undefined
      ? preload.sub
      : await subs.findOne({
          where: { vendorId: v.id },
          order: { createdAt: 'DESC' },
        });
  // Fix round 34 (R34) — the plan needs sub.planId, so it cannot run
  // before the sub read; plan + owner are independent of each other,
  // so they run together instead of as two sequential round trips.
  // Same three lookups, same result — one fewer sequential trip per
  // enrich (the approve path alone enriches three times).
  const [plan, owner] = await Promise.all([
    sub
      ? preload?.plan !== undefined
        ? preload.plan
        : plans.findOne({ where: { id: sub.planId } })
      : null,
    users
      ? preload?.owner !== undefined
        ? preload.owner
        : users.findOne({ where: { id: v.ownerId } })
      : null,
  ]);
  return {
    ...base,
    id: v.id,
    nameAr: v.nameAr,
    ...(priv ? { ownerId: v.ownerId } : {}),
    // Fix round 8 (ratings honesty): the seed writes ratingAvg 4.x with
    // ratingCount 0 — a self-contradiction (an average of no reviews).
    // With zero reviews the average is null, never an invented 4.x.
    // Do NOT invent review counts: ratingCount stays 0.
    ratingAvg: v.ratingCount === 0 ? null : Number(v.ratingAvg),
    ownerName: owner?.fullName ?? null,
    // Vendor titles (Ahmed 2026-12-06): server-computed profession
    // title for this vendor's owner in this category — «دكتور» for a
    // clinic, «التاجر» for a restaurant/shop, «أستاذ» for education.
    // Null when gender is unknown, the slug is unmapped, or the section
    // has no personal title (government/news/home-services): the
    // frontend then renders the neutral «صاحب النشاط». The raw gender
    // is deliberately NOT exposed on this public shape.
    ownerTitle: vendorTitleFor(
      preload?.categorySlug ?? null,
      normalizeGender(owner?.gender),
    ),
    // «فاتح دلوقتي» — حالة الفتح/الإغلاق لحظة القراءة:
    // {closed, reason, reopensAt, messageAr}. بيانات واجهة محل (زي
    // `active`) فبتركب على كل قراءة تاجر — بطاقة التاجر بترسم شارة
    // «فاتح/مغلق» منها، وفلتر ?openNow=1 بيصفّي بيها.
    closedStatus: vendorClosedStatus(v, new Date()),
    // تدفق التفعيل (2026-12-10): نشط = معتمَد وصلاحياته شغالة
    // (مفعّل أو في تجربة) — المعلّق/الواقف مش نشط.
    // R4-D424: pendingTerms تمر هنا عشان رسوم سارية غير مكتملة
    // تخفي النشاط من الجمهور عند منتصف ليل تاريخ التنفيذ، من
    // غير انتظار سويب المهمة اليومية أو انتقال كسول في الكتالوج.
    active:
      v.status === 'approved' &&
      activationPowersOn(
        v.activationState,
        v.trialEndsAt,
        dayStr(new Date())!,
        v.status,
        normalizePendingTerms(v.pendingTerms),
      ),
    // Depths P1-3: trial/activation are the vendor's affairs with
    // the platform — private readers only. `active` above is the
    // public boolean the storefront needs.
    ...(priv
      ? {
          activationState: v.activationState ?? 'active',
          trialEndsAt: v.trialEndsAt
            ? String(v.trialEndsAt).slice(0, 10)
            : null,
          trialDays: v.trialDays ?? null,
        }
      : {}),
    pendingTerms:
      full && moneyVisible ? normalizePendingTerms(v.pendingTerms) : undefined,
    // Zone-to-zone (2026-12-08) — location completeness + directions:
    // the vendor's registered place (GPS pin + area) is the delivery-
    // fee origin and the customer's directions target. `false` for
    // legacy rows that predate the registration requirement — they
    // keep working (the fee falls back to the area) and the owner /
    // vendor panel prompts them to add the pin. `directionsUrl` is a
    // free Google Maps link (no API key), null when there is no pin.
    locationComplete: vendorLocationComplete(v),
    directionsUrl: vendorDirectionsUrl(v),
    // Fix round 6, I2 — the owner's explicit toggle intent, so the
    // panel can show WHY a business is off (owner-switched-off vs
    // suspended for non-payment).
    ...(priv
      ? {
          manuallySuspended: v.manuallySuspended ?? false,
          activityFrozen: !!v.activityFrozen,
        }
      : {}),
    // R35 (S12-D-03): whether the owner explicitly set this vendor's
    // commission (any value incl. 0%) — the frontend's effective-rate
    // fallback needs it to tell an approved 0% from "never set". A
    // boolean flag, not money, so it rides on every read.
    ...(priv ? { commissionExplicit: !!v.commissionExplicit } : {}),
    // R65 — the per-vendor revenue model ('subscription' | 'commission'
    // | 'both'). A model flag, not money, so it rides on every read
    // like commissionExplicit above — the frontend needs it to show
    // the right terms and to know which money accrues. Legacy rows
    // read 'subscription' (the column default).
    ...(priv ? { revenueModel: v.revenueModel ?? 'subscription' } : {}),
    // R35 — money fields only on a full read (see above).
    // S4b (N5) — the money half is private: only the vendor himself
    // and the platform owner see it; a live customer sees the payment
    // numbers only. `enabledPaymentMethods` is NOT money (the pay
    // flow needs the explicit list), so it stays on every full read.
    ...(full
      ? {
          ...(moneyVisible
            ? {
                commissionPercent: Number(v.commissionPercent),
                subscriptionAmount: plan ? Number(plan.priceMonthly) : null,
                // علم صريح يفرّق «لا صف اشتراك أصلًا» (أنشطة الدليل الحكومي/
                // الأخبار) عن «المبلغ لسه بيتحمّل»: بلا العلم كانت الواجهة
                // تعرض «اشتراك …/شهر» وحقلًا فاضيًا للأبد لنشاط بلا اشتراك.
                hasSubscription: !!sub,
              }
            : {}),
          // R63 — the vendor's own full read carries the explicit
          // enabled list (null = legacy derive mode) so the vendor tab /
          // owner modal can prefill its checkboxes. The `{ ...v }`
          // spread above already carries the column; this makes the
          // contract explicit and normalises undefined to null.
          enabledPaymentMethods: v.enabledPaymentMethods ?? null,
        }
      : {}), // Fix round 7, N1 — when no summary was loaded (no caller does
    // that any more — listVendors always loads it), the standing is
    // null ("unknown"), NEVER the raw subscription-row status: the old
    // fallback (`sub?.status`, e.g. 'active') is what the frontend
    // read as «مدفوع» for vendors that never paid.
    ...(priv
      ? {
          subscriptionStatus: summary ? (summary.status ?? null) : null,
          subscriptionRowStatus: sub?.status ?? null,
          subscriptionEndsAt: sub?.endsAt ?? null,
          subscriptionPlanName: plan?.nameAr ?? null,
        }
      : {}),
    // G1 — ledger-derived standing etc. (only when a summary was loaded).
    // R35 — the money half of the summary (totals / owed) is full-read
    // only; the standing words stay public.
    ...(summary && priv
      ? {
          subscriptionStanding: summary.status ?? null,
          subscriptionStartsAt: summary.startsAt ?? null,
          subscriptionPattern: summary.pattern ?? null,
          // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): كلمات
          // حالة عامة (مثل subscriptionStanding) — تقود تنبيه لوحة
          // التاجر وقفل أزرار النشر. أول-اشتراك مدفوع؟ البوابة مقفولة؟
          firstSubscriptionPaid: !!summary.firstSubscriptionPaid,
          firstListingBlocked: !!summary.firstListingBlocked,
          firstListingAllowed: !!summary.firstListingAllowed,
          // النموذج المتدحرج: «شغال لحد» — كانت غايبة من كائن النشاط فلوحة
          // المالك مبتعرضهاش (صف المشتركين وتبويب التاجر بس اللي شايفينها).
          subscriptionPaidUntil: summary.subscriptionPaidUntil ?? null,
          // S4b (N5) — the money half of the summary is private too (see
          // above); the standing words stay public.
          ...(full && moneyVisible
            ? {
                subscriptionTotalPaid: summary.totalPaidLifetime ?? 0,
                subscriptionPaidThisMonth: summary.paidThisMonth ?? 0,
                subscriptionOwedMonths: summary.owedMonths ?? 0,
                subscriptionOwedAmount: summary.owedAmount ?? 0,
              }
            : {}),
        }
      : {}),
  };
}
async function enrichVendors(
  subs: Repository<Subscription>,
  plans: Repository<SubscriptionPlan>,
  list: Vendor[],
  summaries?: Record<string, VendorSubscriptionSummary | undefined>,
  users?: Repository<User>,
  /** R35 — per-row full-read set: null = every row full (owner),
   *  undefined/empty = no row full (guest). */
  fullIds?: Set<string> | null,
  /** Category slug by category UUID — the title needs the slug, and
   *  the vendor row carries only the UUID. */
  slugByCategoryId?: Map<string, string>,
  /** S4b (N1/N5, fix-s4-n1) — per-row PRIVATE visibility (registered
   *  names + subscription money): null = every row private-visible
   *  (platform owner); a set = only the vendor ids in it (the
   *  requester's OWN businesses); undefined = keep the old shape
   *  (every row visible — internal callers only). */
  privateIds?: Set<string> | null,
  /** أحمد 2026-12-09 (أرقام للمسجلين بس): رقم تواصل التاجر ظاهر
   *  للمسجَّل بس — listVendors بيمرّر !!requester. */
  phoneVisible = false,
  /** BLOCKER-PERF — the subscription-summary context already loaded
   *  for these exact rows (owners / subsByVendor ASC / plansById /
   *  catSlugs). When present, enrich reuses it instead of re-querying
   *  subscriptions + plans + users (+ the caller's category-slug
   *  query): 4 fewer round trips per list request, identical rows
   *  (latest sub = last of the ASC list, as before). */
  preloadedCtx?: {
    owners: Map<string, User>;
    subsByVendor: Map<string, Subscription[]>;
    plansById: Map<string, SubscriptionPlan>;
    catSlugs: Map<string, string | null>;
  } | null,
) {
  if (!list.length) return [];
  let latestByVendor: Map<string, Subscription>;
  let planById: Map<string, SubscriptionPlan>;
  let userById: Map<string, User>;
  if (preloadedCtx) {
    latestByVendor = new Map();
    for (const v of list) {
      const arr = preloadedCtx.subsByVendor.get(v.id);
      if (arr?.length) latestByVendor.set(v.id, arr[arr.length - 1]);
    }
    planById = preloadedCtx.plansById;
    userById = preloadedCtx.owners;
  } else {
    // Fix round 6, I8 — bulk-load the three per-vendor lookups ONCE for
    // the whole list (was 3 queries per vendor: subscription, plan,
    // owner). The ledger summaries arrive preloaded via `summaries`.
    const ids = list.map((v) => v.id);
    const ownerIdsEarly = [...new Set(list.map((v) => v.ownerId))];
    // AUDIT-PERF: الاشتراكات والملّاك مستقلين — بالتوازي.
    const [allSubs, allUsersEarly] = await Promise.all([
      subs.find({
        where: ids.map((id) => ({ vendorId: id })),
        order: { createdAt: 'ASC' },
      }),
      users && ownerIdsEarly.length
        ? users.find({ where: ownerIdsEarly.map((id) => ({ id })) })
        : Promise.resolve([] as User[]),
    ]);
    latestByVendor = new Map<string, Subscription>();
    for (const s of allSubs) latestByVendor.set(s.vendorId, s);
    const planIds = [...new Set(allSubs.map((s) => s.planId))];
    const allPlans = planIds.length
      ? await plans.find({ where: planIds.map((id) => ({ id })) })
      : [];
    planById = new Map<string, SubscriptionPlan>(
      allPlans.map((p) => [p.id, p]),
    );
    userById = new Map<string, User>(allUsersEarly.map((u) => [u.id, u]));
  }
  return Promise.all(
    list.map((v) => {
      const sub = latestByVendor.get(v.id) ?? null;
      const full = fullIds === null ? true : !!fullIds?.has(v.id);
      // S4b (N1/N5) — a live customer is full but NOT private: numbers
      // (+ bank holder name, فكرة 3) yes, wallet/InstaPay names and
      // subscription money no.
      const priv =
        privateIds === undefined
          ? true
          : privateIds === null
            ? true
            : privateIds.has(v.id);
      return enrichVendor(
        subs,
        plans,
        v,
        full,
        summaries?.[v.id],
        users,
        {
          sub,
          plan: sub ? (planById.get(sub.planId) ?? null) : null,
          owner: userById.get(v.ownerId) ?? null,
          categorySlug:
            slugByCategoryId?.get(v.categoryId) ??
            preloadedCtx?.catSlugs.get(v.categoryId) ??
            null,
        },
        { namesVisible: priv, moneyVisible: priv, phoneVisible },
      );
    }),
  );
}

@Injectable()
export class CatalogService implements OnModuleInit, OnModuleDestroy {
  private aiSweepTimer?: ReturnType<typeof setInterval>;
  /** Coverage AI-P1-2: expiry is no longer lazy-only. An hourly
   *  in-process sweep (unref'd, no new dependency) expires stale
   *  previews/generating rows and orphan approved images for ALL
   *  vendors, so a vendor who never returns does not keep base64
   *  previews in the DB forever. */
  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    const run = () => {
      void this.aiImageExpireStale().catch(() => undefined);
      void this.translationRetrySweep().catch(() => undefined);
    };
    const first = setTimeout(run, 60_000);
    first.unref?.();
    this.aiSweepTimer = setInterval(run, 60 * 60_000);
    this.aiSweepTimer.unref?.();
  }
  onModuleDestroy(): void {
    if (this.aiSweepTimer) clearInterval(this.aiSweepTimer);
  }
  constructor(
    private push: PushService,
    @InjectRepository(Category) private cats: Repository<Category>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(Subscription) private subs: Repository<Subscription>,
    @InjectRepository(SubscriptionPlan)
    private plans: Repository<SubscriptionPlan>,
    @InjectRepository(BookableResource)
    private resources: Repository<BookableResource>,
    @InjectDataSource() private ds: DataSource,
    private people: PeopleService,
    // R64 Path A (D19) — حذف صورة المنتج من الدلو مع حذف المنتج.
    private uploads: UploadsService,
    // F32 DISCOVERY — favorites flags/ordering + back-in-stock hook.
    private favorites: FavoritesService,
    private stockWatch: StockWatchService,
  ) {}

  /** عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01) —
   *  يتحقق من الموظف الجالب: موجود وسجله نشط، وإلا 400/404. غياب
   *  القيمة = «مباشر / مفيش موظف» (null). */
  private async resolveRecruiterOrThrow(
    recruitedByEmployeeId?: string,
  ): Promise<Employee | null> {
    if (!recruitedByEmployeeId) return null;
    if (!UUID_RE.test(recruitedByEmployeeId))
      throw new BadRequestException('معرّف الموظف الجالب غير صحيح');
    const emp = await this.ds
      .getRepository(Employee)
      .findOne({ where: { id: recruitedByEmployeeId } });
    if (!emp) throw new NotFoundException('الموظف غير موجود');
    if (emp.accountStatus !== 'active')
      throw new BadRequestException(
        'الموظف النشط بس هو اللي يقدر يكون جالب نشاط',
      );
    return emp;
  }

  /** تفويض كامل (أحمد 2026-12-10): المالك أو ممنوح الصلاحية
   *  المسماة — قيد F32 (admin بس) اتشال من مسارات المنح. */
  private async assertOwner(user: AuthedUser, ...granted: string[]) {
    await assertOwnerOrGranted(this.ds, user, granted);
  }
  private async assertOwnerById(adminId?: string, ...granted: string[]) {
    if (!adminId) throw new ForbiddenException('الإجراء ده لمالك المنصة بس');
    await assertOwnerOrGranted(this.ds, { id: adminId } as AuthedUser, granted);
  }

  /** Coverage-API P2-3: one audit-row writer for catalog money/admin
   *  writes that had none (category/vendor/product create+update,
   *  product import). Names/ids/amounts only — never payment values. */
  private async writeAudit(
    actorId: string | null | undefined,
    action: string,
    resourceType: string,
    resourceId: string,
    resourceName: string | null,
    details: Record<string, unknown> = {},
  ) {
    if (!actorId) return;
    const actor = await this.users.findOne({ where: { id: actorId } });
    await this.audit.save(
      this.audit.create({
        actorId,
        actorName: actor?.fullName ?? null,
        action,
        resourceType,
        resourceId,
        resourceName,
        details,
      }),
    );
  }

  /** Vendor titles: category slug by UUID (one query for the set),
   *  then the single-row enrich with the slug preloaded so `ownerTitle`
   *  is computed. Every single-vendor read goes through here. */
  private async categorySlugMap(ids: string[]): Promise<Map<string, string>> {
    const uniq = [...new Set(ids.filter(Boolean))];
    if (!uniq.length) return new Map();
    const cats = await this.cats.find({ where: uniq.map((id) => ({ id })) });
    return new Map(cats.map((c) => [c.id, c.slug]));
  }
  /** بوابات الأقسام: قسم معطّل = لا انضمام/اعتماد/نقل نشاط إليه،
   *  ولا ظهور عام لأنشطته (البحث/الرابط المباشر/المنتجات). المالك
   *  وصاحب النشاط بس يشوفوا النشاط في قسم معطّل (لوحاتهم). */
  private async assertCategoryActiveById(
    categoryId: string,
  ): Promise<Category> {
    const cat = await this.cats.findOne({ where: { id: categoryId } });
    if (!cat) throw new NotFoundException('القسم غير موجود');
    if (!isCategoryActive(cat))
      throw new BadRequestException(CATEGORY_DISABLED_MESSAGE_AR);
    return cat;
  }
  /** adv5-sections P1-3: moving a vendor INTO government/news
   *  (directory/read-only, product publishing banned there) must
   *  not carry its published products/bookable resources along —
   *  they stayed publicly listed and editable after the transfer.
   *  Refuse the move while any exist; the owner deletes/hides them
   *  first, then moves a clean directory entry. */
  private async assertTransferToDirectorySectionClean(
    vendorId: string,
    targetCat: Category,
  ): Promise<void> {
    if (!isNoProductPublishCategorySlug(targetCat.slug)) return;
    const [products, resources] = await Promise.all([
      this.products.count({ where: { vendorId } }),
      this.resources.count({ where: { vendorId } }),
    ]);
    if (products > 0 || resources > 0) {
      throw new BadRequestException(
        `النشاط عنده ${products} منتج و${resources} مورد قابل للحجز — قسم «${targetCat.nameAr}» دليل وقراءة بس ومفيهوش نشر منتجات ولا موارد. احذف المنتجات والموارد الأول وبعدين انقل النشاط`,
      );
    }
  }
  /** adv5-sections P2-1: public visibility of the news category
   *  follows the EFFECTIVE owner option (timed override included),
   *  not just Category.isActive, which only permanent toggles sync. */
  private async categoryPubliclyActive(
    cat: Category | null | undefined,
  ): Promise<boolean> {
    if (!cat) return false;
    if (cat.slug === 'news')
      return newsSectionEffectivelyVisible(this.ds.getRepository(AppConfig));
    return isCategoryActive(cat);
  }
  private async inactiveCategoryIds(ids: string[]): Promise<Set<string>> {
    const uniq = [...new Set(ids.filter(Boolean))];
    if (!uniq.length) return new Set();
    const cats = await this.cats.find({ where: uniq.map((id) => ({ id })) });
    const active = new Set(
      cats.filter((c) => isCategoryActive(c)).map((c) => c.id),
    );
    return new Set(uniq.filter((id) => !active.has(id)));
  }
  private async enrichVendorRow(
    v: Vendor,
    full: boolean,
    summary?: VendorSubscriptionSummary,
    visibility?: {
      namesVisible?: boolean;
      moneyVisible?: boolean;
      phoneVisible?: boolean;
      cardGatewayActive?: boolean;
    },
  ) {
    const slugs = await this.categorySlugMap([v.categoryId]);
    const cardGatewayActive =
      visibility?.cardGatewayActive ??
      (await cardGatewayEffectivelyActive(this.ds.getRepository(AppConfig)));
    return enrichVendor(
      this.subs,
      this.plans,
      v,
      full,
      summary ?? (await this.summaryFor(v.id)),
      this.users,
      {
        categorySlug: slugs.get(v.categoryId) ?? null,
      },
      { ...visibility, cardGatewayActive },
    );
  }

  /** R35 — the vendors this requester may read IN FULL (payment values
   *  + subscription money): his own businesses, plus any vendor he
   *  holds a live (non-cancelled) order/booking with. Returns null
   *  for the platform owner (every row full) and an empty set for a
   *  guest. A scoped employee is deliberately NOT included: his
   *  payment details come from the scoped order/booking reads, which
   *  already carry the chosen method's detail. */
  private async fullVendorIdsFor(
    requester?: AuthedUser,
    mePreloaded?: User | null,
  ): Promise<Set<string> | null> {
    if (!requester) return new Set();
    // BLOCKER-PERF: listVendors loads the requester row once and
    // shares it with maySeeNonApproved (was 2-3 identical loads).
    const me =
      mePreloaded !== undefined
        ? mePreloaded
        : await this.users.findOne({ where: { id: requester.id } });
    if (!me) return new Set();
    if (me.role === 'admin') return null;
    const ids = new Set<string>();
    const mine = await this.vendors.find({
      where: { ownerId: requester.id },
      select: { id: true },
    });
    for (const v of mine) ids.add(v.id);
    for (const id of await this.liveVendorIdsFor(requester.id)) ids.add(id);
    return ids;
  }
  /** Vendors this user holds a live (non-cancelled) order/booking with
   *  — the customer side of the full-read rule. Resource bookings
   *  carry vendorId null; their vendor is the resource's vendor. */
  private async liveVendorIdsFor(userId: string): Promise<Set<string>> {
    // BLOCKER-PERF: one DISTINCT UNION instead of loading every order
    // + booking row of the user (full entities) plus a resource
    // lookup — same set: non-cancelled orders' vendorId, and
    // non-cancelled bookings' vendorId else their resource's vendor.
    // Empty-string vendorId is falsy in the old code, hence NULLIF.
    if (typeof this.ds.query !== 'function') {
      const out = new Set<string>();
      const orders = await this.ds
        .getRepository(Order)
        .find({ where: { userId } });
      const LIVE_ORDER = [
        'awaiting_payment_confirmation',
        'new',
        'confirmed',
        'preparing',
        'with_courier',
        'on_way',
      ];
      for (const o of orders)
        if (
          o.vendorId &&
          (LIVE_ORDER.includes(o.status) || o.receiptStatus === 'pending')
        )
          out.add(o.vendorId);
      const bookings = await this.ds
        .getRepository(Booking)
        .find({ where: { userId } });
      const resIds = [
        ...new Set(
          bookings
            .filter((b) => !b.vendorId && b.resourceId)
            .map((b) => b.resourceId!),
        ),
      ];
      const resById = new Map<string, string>();
      if (resIds.length) {
        const rows = await this.ds
          .getRepository(BookableResource)
          .find({ where: resIds.map((id) => ({ id })) });
        for (const r of rows) resById.set(r.id, r.vendorId);
      }
      for (const b of bookings) {
        if (
          !['awaiting_payment_confirmation', 'confirmed'].includes(b.status) &&
          b.receiptStatus !== 'pending'
        )
          continue;
        if (b.vendorId) out.add(b.vendorId);
        else if (b.resourceId && resById.get(b.resourceId))
          out.add(resById.get(b.resourceId)!);
      }
      return out;
    }
    const rows: Array<{ vendorId: string }> = await this.ds.query(
      `SELECT DISTINCT "vendorId" AS "vendorId" FROM orders
         WHERE "userId" = $1 AND (status IN ('awaiting_payment_confirmation','new','confirmed','preparing','with_courier','on_way') OR "receiptStatus" = 'pending')
           AND "vendorId" IS NOT NULL AND "vendorId" <> ''
       UNION
       SELECT DISTINCT COALESCE(NULLIF(b."vendorId", ''), r."vendorId") AS "vendorId"
         FROM bookings b
         LEFT JOIN bookable_resources r ON r.id::text = b."resourceId"::text
         WHERE b."userId" = $1 AND (b.status IN ('awaiting_payment_confirmation','confirmed') OR b."receiptStatus" = 'pending')
           AND COALESCE(NULLIF(b."vendorId", ''), r."vendorId") IS NOT NULL
           AND COALESCE(NULLIF(b."vendorId", ''), r."vendorId") <> ''`,
      [userId],
    );
    return new Set(rows.map((r) => r.vendorId));
  }
  /** R35 — may this requester see this vendor's FULL values? Owner,
   *  platform owner, or a live order/booking with the vendor.
   *  `fullIds` is the precomputed fullVendorIdsFor result (N4: the
   *  payment-methods path used to compute it twice per call). */
  private async canSeeVendorFull(
    v: Vendor,
    requester?: AuthedUser,
    fullIds?: Set<string> | null,
  ): Promise<boolean> {
    if (!requester) return false;
    if (requester.id === v.ownerId) return true;
    const full =
      fullIds !== undefined ? fullIds : await this.fullVendorIdsFor(requester);
    return full === null || full.has(v.id);
  }
  /** S4b (N1/N5, fix-s4-n1) — may this requester see this vendor's
   *  PRIVATE values: the registered account-holder names and the
   *  subscription money? ONLY the vendor himself and the platform
   *  owner (fullVendorIdsFor === null). A live customer is full but
   *  NOT private: he sees the payment NUMBERS (he pays to them) but
   *  never the names and never the money. */
  private async seesVendorPrivate(
    v: Vendor,
    requester?: AuthedUser,
    fullIds?: Set<string> | null,
  ): Promise<boolean> {
    if (!requester) return false;
    if (requester.id === v.ownerId) return true;
    const full =
      fullIds !== undefined ? fullIds : await this.fullVendorIdsFor(requester);
    return full === null;
  }

  /** Ledger-derived summaries for vendor objects (fix round 4, G1):
   *  loaded only when the caller asked for them (owner panel / single
   *  vendor) — the public list stays light.
   *  Fix round 7, N1 — listVendors ALWAYS passes withSubs=true now
   *  (see below): the ?withSubs flag is kept for compatibility but no
   *  longer gates the standing, because a summary-less vendor object
   *  fell back to the raw row status as `subscriptionStatus` and the
   *  business list flapped «مدفوع»/«متأخر» between renders. */
  private async summariesFor(
    ids: string[],
    withSubs: boolean,
    preloaded?: Vendor[],
  ) {
    if (!ids.length) return { summaries: undefined, ctx: null };
    // Fix round 7, N1 — always load: the batched summary is ~6 extra
    // queries for the whole list (round 6, I8), and it is the only way
    // every vendor object carries the ONE ledger-derived standing.
    // BLOCKER-PERF: return the loaded context too, so enrichVendors
    // reuses owners/subs/plans/slugs instead of re-querying them.
    void withSubs;
    // PHASE4-PERF: the list shape never carries commission accrual
    // (see loadSubscriptionContext) — skip its 4 historical-row loads.
    const res = await this.people.subscriptionSummariesWithContextFor(
      ids,
      preloaded,
      { commission: false },
    );
    return {
      summaries: res.summaries as Record<
        string,
        VendorSubscriptionSummary | undefined
      >,
      ctx: res.ctx,
    };
  }
  private async summaryFor(
    id: string,
  ): Promise<VendorSubscriptionSummary | undefined> {
    const all = await this.people.subscriptionSummariesFor([id]);
    return all[id] as VendorSubscriptionSummary | undefined;
  }

  private async notify(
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
        scalarIdText(d.customerId) !== '' &&
        scalarIdText(d.customerId) === String(userId) &&
        d.merchantName
      )
        d.senderName = d.merchantName;
      else if (d.customerName) d.senderName = d.customerName;
    }
    const _prep = prepareNotification(userId, type, titleAr, bodyAr, d);
    titleAr = _prep.titleAr;
    bodyAr = _prep.bodyAr;
    // R4-D454 (train 22): stamp event identity on the prepared data so
    // an explicit row from this module also suppresses the work mirror.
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
    // R4-D417: مرآة الشغل (موظف→تاجر/مندوب→شركة) — كانت الوحدة بلا مرآة.
    await dispatchWorkMirror(
      this.ds,
      this.notifications,
      (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
      userId,
      type,
      titleAr,
      bodyAr,
      _prep.data,
    );
  }
  /** The owner's bell: every admin user is notified of join requests. */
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
      await this.notify(a.id, type, titleAr, bodyAr, data);
  }

  // categories
  // Product-rules audit 2026-12-15 (19 sections / 18 guest): a guest
  // read returns ACTIVE sections only — the hidden news section (and
  // any owner-disabled section) must not leak through the API while
  // the UI hides it. Signed-in reads keep the full list (owner panel
  // toggles disabled sections; FE filters by isActive for display).
  async listCategories(
    requester?: AuthedUser,
    page?: { limit?: unknown; offset?: unknown; page?: unknown },
  ) {
    const pgErr = paginationQueryError(page);
    if (pgErr) throw new BadRequestException(pgErr);
    // Coverage-API P2-1: disabled/hidden sections were returned to
    // ANY signed-in account (only guests were filtered) — existence
    // and names of owner-disabled sections leaked to every customer.
    // Full list = Platform Owner or an UNSCOPED categories.manage
    // holder (veto-filtered by effectivePermissions; a second
    // admin's '*' is still kill-switch vetoed, P1-1). Everyone else
    // gets active sections only, exactly like a guest.
    let full = false;
    if (requester?.id) {
      const eff = await effectivePermissions(this.ds, requester);
      if (eff.authorityLevel === 'platform-owner') full = true;
      else if (!eff.scopeVendorId && eff.permissions.includes('*'))
        full = !(await platformOptionVeto(this.ds, requester.id, [
          'categories.manage',
        ]));
      else if (!eff.scopeVendorId)
        full = eff.permissions.includes('categories.manage');
    }
    // Coverage-API P2-4: bounded page (default/max 500, array shape
    // unchanged) instead of the whole table on every boot.
    const pg = parsePagination(page, 500, 500);
    const rows = await this.cats.find({
      // Non-full: active sections + the news row (its timed
      // visibility is decided by the filter below, not isActive).
      ...(full ? {} : { where: [{ isActive: true }, { slug: 'news' }] }),
      order: { sortOrder: 'ASC' },
      take: pg.take,
      skip: pg.skip,
    });
    // i18n8 P1-1: stale manual twins never reach the customer as
    // current (original + label); the owner/full reader keeps the
    // text plus the stale marker for review.
    const staleCats = await fetchStaleTranslationFields(
      this.ds,
      'categories',
      rows.map((c) => c.id),
    );
    const filled = rows.map((c) => {
      const row = c as unknown as Record<string, unknown>;
      const stale = staleFieldsMatchingRow(row, staleCats.get(c.id));
      if (!full) return fillContentI18nOnRead(row, stale);
      const filledRow = fillContentI18nOnRead<Record<string, unknown>>(row);
      for (const f of stale) filledRow[`${f}TranslationStale`] = true;
      if (stale.length) filledRow.translationStaleFields = stale;
      return filledRow;
    });
    if (full) return filled;
    const newsVisible = await newsSectionEffectivelyVisible(
      this.ds.getRepository(AppConfig),
    );
    return filled.filter((c) => {
      const row = c as { isActive?: boolean; slug?: string };
      if (row.slug === 'news') return newsVisible;
      return row.isActive !== false;
    });
  }
  /** OWNER-24 (2026-12-08): the panel's add-category form already
   *  refuses a duplicate Arabic name client-side («يوجد قسم بهذا الاسم
   *  بالفعل»), but the API accepted the same name with a different
   *  slug — two identically-named sections confuse the owner, the
   *  vendors and the storefront, and a second tab/race bypassed the
   *  client guard entirely. The server is the authority now: a
   *  duplicate name (trimmed, case-insensitive) or a duplicate slug
   *  is a 409, never a second row and never a 500 from the slug's
   *  unique index. */
  private async categoryNameTaken(
    name: string,
    excludeId?: string,
    repo: Repository<Category> = this.cats,
  ): Promise<boolean> {
    const qb = repo
      .createQueryBuilder('c')
      .where('LOWER(TRIM(c."nameAr")) = LOWER(:n)', { n: name.trim() });
    if (excludeId) qb.andWhere('c.id != :id', { id: excludeId });
    return (await qb.getCount()) > 0;
  }
  private async categorySlugTaken(
    slug: string,
    excludeId?: string,
    repo: Repository<Category> = this.cats,
  ): Promise<boolean> {
    const qb = repo.createQueryBuilder('c').where('c.slug = :s', { s: slug });
    if (excludeId) qb.andWhere('c.id != :id', { id: excludeId });
    return (await qb.getCount()) > 0;
  }
  async createCategory(dto: CategoryDto, actorId?: string | null) {
    const nameAr = (dto.nameAr ?? '').trim();
    if (!nameAr) throw new BadRequestException('الاسم بالعربية إجباري');
    const saved = await (async () => {
      try {
        return await this.ds.transaction(async (tx) => {
          await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            'category-name-slug',
          ]);
          const repo = tx.getRepository(Category);
          if (await this.categoryNameTaken(nameAr, undefined, repo))
            throw new ConflictException('يوجد قسم بهذا الاسم بالفعل.');
          if (await this.categorySlugTaken(dto.slug, undefined, repo))
            throw new ConflictException('يوجد قسم بهذا المعرف (slug) بالفعل.');
          return repo.save(repo.create({ ...dto, nameAr }));
        });
      } catch (e) {
        if ((e as { code?: string })?.code === '23505')
          throw new ConflictException('يوجد قسم بهذا المعرف (slug) بالفعل.');
        throw e;
      }
    })();
    await this.writeAudit(
      actorId,
      'category.created',
      'category',
      saved.id,
      saved.nameAr,
      { slug: saved.slug, isActive: saved.isActive },
    );
    return saved;
  }
  async updateCategory(
    id: string,
    rawDto: UpdateCategoryDto,
    actorId?: string | null,
  ) {
    // R4-D460: whitelist before Object.assign below.
    let dto = pickAllowed(rawDto, [
      'nameAr',
      'nameEn',
      'slug',
      'icon',
      'sortOrder',
      'isActive',
    ]);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('القسم غير موجود');
    // ADV5 catalog P2-12: rename checks + save under the same
    // advisory lock as create — concurrent renames cannot both
    // pass onto one name/slug.
    let c: Category;
    let saved: Category;
    let beforeRow: {
      nameAr: string;
      slug: string;
      isActive: boolean;
      sortOrder: number;
    };
    try {
      ({ c, saved, beforeRow } = await this.ds.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          'category-name-slug',
        ]);
        const repo = tx.getRepository(Category);
        const row = await repo.findOne({ where: { id } });
        if (!row) throw new NotFoundException('القسم غير موجود');
        // Dynamic-API P1-2: enabling/disabling a section is the
        // platform owner's decision alone; echoing current isActive
        // in a form save stays a no-op.
        if (
          typeof dto.isActive === 'boolean' &&
          dto.isActive !== (row.isActive !== false)
        ) {
          await assertPlatformOwnerOnly(
            this.ds,
            { id: actorId ?? '' } as AuthedUser,
            'تفعيل أو تعطيل قسم قرار مالك المنصة بس — الصلاحية الممنوحة تعديل بيانات القسم، مش تشغيله أو إيقافه',
          );
        }
        // OWNER-24: renaming onto another category's name (or slug) is
        // the same duplicate the create path refuses.
        if (dto.nameAr !== undefined) {
          const nameAr = dto.nameAr.trim();
          if (!nameAr) throw new BadRequestException('الاسم بالعربية إجباري');
          if (await this.categoryNameTaken(nameAr, id, repo))
            throw new ConflictException('يوجد قسم بهذا الاسم بالفعل.');
          dto = { ...dto, nameAr };
        }
        // بوابات الأقسام: slug قسم «بلا دفع» ثابت في الاتجاهين — تغييره
        // (ولو بيد المالك) يحوّل قسمًا محظور الدفع لمدفوع أو العكس.
        if (!categorySlugChangeAllowed(row.slug, dto.slug)) {
          throw new BadRequestException(PROTECTED_CATEGORY_SLUG_MESSAGE_AR);
        }
        if (
          dto.slug !== undefined &&
          dto.slug !== row.slug &&
          (await this.categorySlugTaken(dto.slug, id, repo))
        ) {
          throw new ConflictException('يوجد قسم بهذا المعرف (slug) بالفعل.');
        }
        const beforeRow = {
          nameAr: row.nameAr,
          slug: row.slug,
          isActive: row.isActive,
          sortOrder: row.sortOrder,
        };
        Object.assign(row, dto);
        const savedRow = await repo.save(row);
        return { c: row, saved: savedRow, beforeRow };
      }));
    } catch (e) {
      if ((e as { code?: string })?.code === '23505')
        throw new ConflictException('يوجد قسم بهذا المعرف (slug) بالفعل.');
      throw e;
    }
    const beforeCat = beforeRow;
    // F21 (role-audit): the news category's isActive and the
    // news_visible config are ONE key — toggling the category must
    // move the config too, server-side, so they can never diverge
    // whichever client path writes. (The reverse direction lives in
    // AdminService.setConfig.)
    if (c.slug === 'news' && typeof dto.isActive === 'boolean') {
      const cfg = this.ds.getRepository(AppConfig);
      const row = await cfg.findOne({ where: { key: 'news_visible' } });
      const value = { visible: !!dto.isActive };
      if (row) {
        row.value = value;
        await cfg.save(row);
      } else
        await cfg.save(
          cfg.create({
            key: 'news_visible',
            value,
            description:
              'News section visibility (mirrors the news category isActive).',
          }),
        );
      await syncNewsSectionBase(cfg, value.visible, actorId ?? null);
    }
    await this.writeAudit(
      actorId,
      'category.updated',
      'category',
      saved.id,
      saved.nameAr,
      {
        before: beforeCat,
        after: {
          nameAr: saved.nameAr,
          slug: saved.slug,
          isActive: saved.isActive,
          sortOrder: saved.sortOrder,
        },
      },
    );
    return saved;
  }
  /** R64 (D4) — حذف التصنيف للمالك وحده (DB role، لا يكفي إذن
   *  المسار). */
  async deleteCategory(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'categories.manage');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('القسم غير موجود');
    const c = await this.cats.findOne({ where: { id } });
    if (!c) throw new NotFoundException('القسم غير موجود');
    // R35 (F-LocalOnly, D-71): the frontend blocks deleting a category
    // in use, but the server must not trust that — deleting a category
    // vendors point at would orphan them. Same guard, server-side.
    const used = await this.vendors.count({ where: { categoryId: id } });
    if (used > 0)
      throw new ConflictException(
        `القسم ده مستخدم في ${used} نشاط — ماينفعش يتمسح`,
      );
    await this.cats.remove(c);
    // R64 (D5) — صف تدقيق بعد الحذف (الأسماء فقط).
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: actor?.fullName ?? null,
        action: 'category.deleted',
        resourceType: 'category',
        resourceId: id,
        resourceName: c.nameAr,
        details: { nameAr: c.nameAr },
      }),
    );
    return { deleted: true };
  }

  // vendors
  /** R43 — one APPROVED business per (category, name): the vendor order
   *  list is scoped by vendor ROW id (CommerceService.listOrders), while
   *  every human surface identifies a business by NAME — the vendor
   *  panel switcher, the customer pages, and the owner «الطلبات
   *  والحجوزات» list (bizOf(order.vendorId).name). When two APPROVED
   *  rows share (categoryId, nameAr) under different owners, a customer
   *  orders from one row and the other same-named vendor's panel reads
   *  0 while the owner list shows the order under that same name — an
   *  invisible-orders symptom with no code defect in the list path
   *  itself (reproduced by probe3: vendor1 0 / owner 1 / vendor2 1 for
   *  two rows named «مطعم الشيف — ديرب نجم»). The R22 dedup above
   *  only covers the SAME owner, so cross-owner twins could still be
   *  minted and approved. This guard rejects a second APPROVED twin:
   *  same category + same trimmed name, any other owner. Pending rows
   *  are not twins yet — two pending requests for one name are resolved
   *  at approval (first approved wins, the second 409s there). Same
   *  name in a DIFFERENT category stays allowed (different section,
   *  distinguishable — and the approve flow deliberately mints one row
   *  per extra section with the same name). No DB unique index, same
   *  reason as the R22 note: live DBs already hold duplicates. */
  private async assertNoApprovedNameTwin(
    categoryId: string,
    nameAr: string,
    excludeId?: string,
  ): Promise<void> {
    const name = (nameAr ?? '').trim();
    if (!name) return;
    const approved = await this.vendors.find({
      where: { categoryId, status: 'approved' },
    });
    // P1-2: مقارنة مطبّعة (همزة/ة/ه/مسافات/تشكيل) — «مدينه» بمسافة
    // مزدوجة ما تعدّيش كاسم مختلف عن «مدينة».
    const folded = normalizeArabicName(name);
    const twin = approved.find(
      (v) =>
        v.id !== excludeId && normalizeArabicName(v.nameAr ?? '') === folded,
    );
    if (twin) {
      throw new ConflictException(
        `يوجد نشاط آخر معتمد بالاسم نفسه «${name}» في هذا القسم — اختر اسمًا مختلفًا يميّز نشاطك.`,
      );
    }
  }

  /** P1-2: اعتماد اسم جهة رسمية محجوز في قسم حكومي/أخبار لمالك
   *  المنصة (DB admin) بس — مفوّض vendors.approve ما يعتمدش منتحلًا.
   *  برّه القسمين دول الاسم المحجوز مرفوض أصلًا عند الاعتماد. */
  private async assertReservedOfficialApproval(
    categoryId: string,
    nameAr: string,
    adminId?: string,
  ): Promise<void> {
    if (!hasReservedOfficialName(nameAr)) return;
    const cat = await this.cats.findOne({ where: { id: categoryId } });
    if (!isOfficialTrustSlug(cat?.slug)) {
      throw new ConflictException(
        'الاسم ده اسم جهة رسمية — ماينفعش نشاط ياخده برّه قسم الخدمات الحكومية/الأخبار.',
      );
    }
    if (!adminId) return; // system reactivation of an approved row
    const actor = await this.users.findOne({ where: { id: adminId } });
    // Stage5 security audit: owner IDENTITY, not any DB admin —
    // a second admin is not the platform owner (rbac.ts single
    // definition); official-body approval stays Ahmed-only.
    if (!isPlatformOwnerRow(actor)) {
      throw new ForbiddenException(
        'اعتماد جهة رسمية الاسم لمالك المنصة بس — لازم يراجعها بنفسه.',
      );
    }
  }

  /** R1-D202 — قسم الإعلانات المبوبة نشاط مدموج واحد فقط
   *  («الإعلانات المبوبة» مملوك للإدارة) + معلنون أهالي ينشرون
   *  إعلاناتهم تحته (kind='listing') بلا نشاط منفصل لكل معلن.
   *  أي نشاط مبوبة آخر لا يُنشأ/يُعتمد/يُنقل إليه القسم. النشاطات
   *  القديمة المعتمدة أصلًا لا تُحذف ولا تُدمج صامتًا (بياناتها
   *  وإعلاناتها واشتراكاتها سليمة) — الحارس يمنع الجديد وإعادة
   *  تفعيل الموقوف منها فقط، ودمج القديم قرار مالك موثق. */
  private async assertClassifiedsSingleActivity(
    categoryId: string,
    nameAr: string,
    excludeVendorId?: string,
  ): Promise<void> {
    const cat = await this.cats.findOne({ where: { id: categoryId } });
    // Coverage P1-6: the merged name is reserved globally — a
    // same-named vendor in another section must not inherit the
    // merged activity's exemptions (ops checks name+category too).
    if (
      cat?.slug !== 'classifieds' &&
      (nameAr ?? '').trim() === MERGED_ADS_ACTIVITY_NAME
    ) {
      throw new ConflictException(
        'اسم «الإعلانات المبوبة» محجوز للنشاط المدمج في قسم الإعلانات المبوبة — اختر اسمًا تاني لنشاطك',
      );
    }
    if (cat?.slug !== 'classifieds') return;
    // Product-rules audit 2026-12-15: naming a NEW activity exactly
    // «الإعلانات المبوبة» used to bypass the single-activity guard and
    // mint a second merged-named row (free classifieds twice). The
    // merged name is allowed only for the merged row itself
    // (excludeVendorId) or when no merged row exists yet (recreate).
    if ((nameAr ?? '').trim() === MERGED_ADS_ACTIVITY_NAME) {
      const twins = await this.vendors.find({
        where: { categoryId, nameAr: MERGED_ADS_ACTIVITY_NAME },
      });
      if (!twins.some((t) => t.id !== excludeVendorId)) return;
    }
    throw new ConflictException(
      'قسم الإعلانات المبوبة نشاط واحد مدمج «الإعلانات المبوبة» — المعلن من الأهالي ينشر إعلانه تحته مباشرة ولا يحتاج نشاطًا منفصلًا في هذا القسم.',
    );
  }

  /** ADV5-GEO P1-3: pin/area plausibility — a «city» area with a
   *  pin far from the city centre (or a far-village area with a
   *  centre pin) games nearest ordering and same-area fees. */
  private assertVendorPinMatchesArea(
    area: string | null | undefined,
    lat: number,
    lng: number,
  ): void {
    const zone = areaZoneId(area ?? '');
    if (!zone) return;
    const distKm = haversineKm(
      SERVICE_CITY_CENTER.lat,
      SERVICE_CITY_CENTER.lng,
      lat,
      lng,
    );
    if (
      (zone === 'z-city' && distKm > 20) ||
      (zone === 'z-far' && distKm < 3)
    ) {
      throw new BadRequestException(
        'دبوس الموقع مش مطابق لمنطقة النشاط — حدّد موقع النشاط الحقيقي ومنطقته الصحيحة',
      );
    }
  }
  async createVendor(ownerId: string, dto: VendorDto) {
    // ADV5-GEO P1-3: the creation pin bypassed the service-area
    // check that only updateVendorProfile had — a far-village
    // vendor could register a city-centre pin, top «nearest» and
    // take the same-area fee. Same gate at creation.
    if (!isWithinServiceArea(Number(dto.lat), Number(dto.lng))) {
      throw new BadRequestException(
        'الموقع ده برّه نطاق مدينة الخدمة — حدّد دبوس النشاط في مكانه الحقيقي داخل ديرب نجم وقراها',
      );
    }
    this.assertVendorPinMatchesArea(dto.area, Number(dto.lat), Number(dto.lng));
    // Audit-api-edge H1: vendor imageUrl was arbitrary text — a
    // planted sensitive-photo URL fed the signer oracle.
    if (!isSafePublicImageUrl(dto.imageUrl)) {
      throw new BadRequestException(PUBLIC_IMAGE_URL_ERROR_AR);
    }
    // Ultimate-business audit: whitespace-only name passed the DTO and
    // dedup/twin checks compared raw strings — trim once, require real.
    dto.nameAr = (dto.nameAr ?? '').trim();
    if (!dto.nameAr) throw new BadRequestException('اسم النشاط مطلوب');
    // R55: a non-UUID categoryId must 404, never reach Postgres as a uuid
    // cast and 500 — the crash is downstream in the subscription-summary
    // enrichment (loadSubscriptionContext reads the stored categoryId
    // back as a Category uuid), so it must be rejected before the save.
    if (!UUID_RE.test(dto.categoryId))
      throw new NotFoundException('القسم غير موجود');
    // بوابات الأقسام: لا انضمام تاجر لقسم معطّل (قبل الـdedup —
    // طلب قديم في قسم اتعطّل لا يُعاد تقديمه كأنه جديد).
    const joinCat = await this.assertCategoryActiveById(dto.categoryId);
    // «فاتح دلوقتي» — مواعيد العمل/الإجازة في طلب الانضمام نفسه
    // بتتحقق هنا برضه (الـ DTO بيبيّضها بس): قيمة غلط متتخزنش.
    if (
      dto.workingDays !== undefined ||
      dto.workingHours !== undefined ||
      dto.closedFrom !== undefined ||
      dto.closedUntil !== undefined ||
      dto.closedReason !== undefined
    ) {
      try {
        const clean = validateVendorClosedInput({
          workingDays: dto.workingDays,
          workingHours: dto.workingHours,
          closedFrom: dto.closedFrom,
          closedUntil: dto.closedUntil,
          closedReason: dto.closedReason,
        });
        assertWholeVacationRange(
          clean.closedFrom ?? null,
          clean.closedUntil ?? null,
        );
        Object.assign(dto, clean);
      } catch (e) {
        throw new BadRequestException((e as Error).message);
      }
    }
    // R35 (sections item 8 / D-48): no details passed -> {} (offer
    // ONLY explicitly registered details). A phone number is not
    // proof of a Vodafone Cash wallet — the old phone-derived
    // {wallets:{vodafone: phone}} let customers transfer to a wallet
    // that may not exist.
    // Audit R1-A (F-A2): normalize the legacy nested bankAccount
    // shape FIRST — storing it raw left legacy rows the read/write
    // paths could not handle (name leak + PATCH wipe).
    const paymentDetails = hasPaymentDetail(
      normalizePaymentDetails(dto.paymentDetails),
    )
      ? sanitizePaymentDetails(dto.paymentDetails)
      : {};
    // Fix round 22 (W1 / B1): one vendor per merchant per category per NAME.
    // finishOnboarding's else branch used to POST /vendors on every
    // sheet finish while onboardedBiz was empty, minting a duplicate
    // pending row (same owner, same category) and attaching the sheet's
    // product to it — while the join-request vendor kept the address and
    // the product vanished on reload (approved-only GET /products).
    // Return the existing row (any status — pending or approved) instead
    // of inserting a duplicate; the controller maps the __deduped marker
    // to HTTP 200 and strips it before responding. أحمد 2026-12-09
    // (قسم واحد لكل تاجر): التاجر قسم واحد بس — صفوف الإخوة (نفس
    // المالك في أقسام مختلفة) اتلغت للجديد؛ الصفوف القديمة متتلمسش
    // (لا حذف بيانات)، والاعتماد والمنح الجديدان يرفضوا أي قسم
    // تاني 400. والتاجر نفسه يقدر يطلب نشاطًا تانيًا باسم مختلف —
    // كل نشاط صف مستقل بقسمه. نفس (ownerId, categoryId, nameAr)
    // هو اللي يعمل dedup: المكرر من الشيت بيحمل نفس اسم النشاط.
    // No second owner notification:
    // the original row already notified the owner.
    // NOTE: no DB unique index was added — the vendors table has no
    // deleted/soft-delete column for a partial index to condition on,
    // and a plain unique index would fail synchronize on any DB that
    // already holds duplicates from this bug (live + local test DBs do).
    const existing = await this.vendors.findOne({
      where: { ownerId, categoryId: dto.categoryId, nameAr: dto.nameAr },
      order: { createdAt: 'ASC' },
    });
    if (existing) {
      const out: Awaited<ReturnType<typeof enrichVendor>> & {
        __deduped?: boolean;
      } = await this.enrichVendorRow(
        existing,
        true,
        await this.summaryFor(existing.id),
      );
      out.__deduped = true;
      return out;
    }
    // R43 — cross-owner twin: the R22 dedup above only saw this owner's
    // rows. A same-name APPROVED row under another owner makes the two
    // businesses indistinguishable by name while orders stay scoped by
    // row id — the other vendor's panel would read 0 for orders placed
    // on this row. Reject the join request now, with the name to change.
    await this.assertNoApprovedNameTwin(dto.categoryId, dto.nameAr);
    // P2-6: هاتف النشاط — موبايل، وأرضي للجهات الحكومية/الإخبارية بس.
    if (dto.phone) {
      const ph = normalizeVendorPhone(dto.phone, joinCat.slug);
      if (!ph)
        throw new BadRequestException(
          'رقم الهاتف لازم يكون موبايل مصري (01 وبعده 9 أرقام) — والرقم الأرضي للجهات الحكومية/الإخبارية بس',
        );
      dto.phone = ph;
    }
    // قسم السيارات — النوع الفرعي (أحمد 2026-12-09): للسيارات بس،
    // قيمة صحيحة من الأربعة (بلا قيمة = 'used')؛ في قسم تاني
    // carsKind مرفوضة (نشاط واحد = قسم واحد = نوع واحد). القسم
    // بيتجاب هنا عشان سلَجه — و404 للقسم المفقود أحسن من 500
    // لاحقًا في loadSubscriptionContext (R55).
    const cat = joinCat;
    await this.assertClassifiedsSingleActivity(dto.categoryId, dto.nameAr);
    let carsKind: string | null = null;
    if (cat.slug === 'cars') {
      if (dto.carsKind !== undefined && dto.carsKind !== null) {
        if (!isCarsKind(dto.carsKind))
          throw new BadRequestException(
            'نوع نشاط السيارات لازم يكون: مستعملة أو جديدة أو تأجير أو ورشة',
          );
        carsKind = dto.carsKind;
      } else {
        carsKind = 'used';
      }
    } else if (dto.carsKind !== undefined && dto.carsKind !== null) {
      throw new BadRequestException('نوع السيارات لقسم السيارات بس');
    }
    const v = this.vendors.create({
      ...dto,
      ownerId,
      paymentDetails,
      carsKind,
    });
    const saved = await this.vendors.save(v);
    await this.writeAudit(
      ownerId,
      'vendor.created',
      'vendor',
      saved.id,
      saved.nameAr,
      { categoryId: saved.categoryId, status: saved.status },
    );
    // Owner must act: a join request lands in his bell with an action.
    // Fix round 18 (B-01, R-33 pattern): the notification carries the
    // applicant's real name + userId in the body AND in `data`, so the
    // bell renders «من:» without a mirror lookup. customerName is the
    // trimmed account name (null when the user row is gone); ownerId
    // duplicates userId so both frontend lookup paths resolve.
    const _r18applicant = await this.users.findOne({ where: { id: ownerId } });
    const _r18applicantName = _r18applicant?.fullName?.trim() || null;
    const _r18applicantTitle = titledCustomerName(
      normalizeGender(_r18applicant?.gender),
      _r18applicantName,
    );
    await this.notifyAdmins(
      'vendor',
      'طلب انضمام نشاط جديد',
      `طلب انضمام جديد من «${titledCustomerNameStandalone(normalizeGender(_r18applicant?.gender), _r18applicantName)}» — نشاط «${saved.nameAr}» بانتظار الاعتماد`,
      {
        vendorId: saved.id,
        actionKind: 'vendor_approval',
        customerName: _r18applicantName,
        customerTitle: _r18applicantTitle || null,
        userId: ownerId,
        ownerId,
      },
    );
    return this.enrichVendorRow(saved, true, await this.summaryFor(saved.id));
  }
  /** Fix round 6, I1(a) — OWNER creates a business FOR a merchant
   *  (the «إضافة نشاط» flow in the owner panel). The old flow had no
   *  server endpoint for this: the panel created the business locally
   *  (or via POST /vendors as the admin himself, which makes a PENDING
   *  row owned by the admin with NO subscription terms) and rendered a
   *  fake «مدفوع» from local tier data. This endpoint creates the
   *  business APPROVED, owned by the given user, with REAL terms
   *  (category tier, or the owner-set amount when passed) — and the
   *  returned vendor carries the ledger-derived standing (a fresh
   *  business with no payments reads «owed»/«لا يوجد اشتراك», never
   *  «مدفوع»). 404 when the owner user or the category does not exist;
   *  403 for anyone but the owner (DB role check, not just the JWT). */
  async createVendorByOwner(admin: AuthedUser, dto: OwnerVendorDto) {
    // Authz/step-up BEFORE validation (stepup-coverage).
    await this.assertOwner(admin, 'vendors.manage', 'vendors.approve');
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // ADV5-GEO P1-3: same service-area pin gate on owner-create —
    // but only when a pin was actually supplied. The HTTP route's
    // DTO requires lat/lng/area, so an absent pin can only come
    // from the internal location-incomplete callers (owner grant
    // auto-create, demo vendor): those start with no registered
    // place and the vendor panel prompts for the real pin (never a
    // fake centre pin). Gating the absent pin (NaN) broke every
    // fresh-user sell grant with a 400. A HALF pin is still refused.
    const pinSupplied = dto.lat != null || dto.lng != null;
    if (pinSupplied && !isWithinServiceArea(Number(dto.lat), Number(dto.lng))) {
      throw new BadRequestException(
        'الموقع ده برّه نطاق مدينة الخدمة — حدّد دبوس النشاط في مكانه الحقيقي داخل ديرب نجم وقراها',
      );
    }
    if (pinSupplied)
      this.assertVendorPinMatchesArea(
        dto.area,
        Number(dto.lat),
        Number(dto.lng),
      );
    if (!isSafePublicImageUrl(dto.imageUrl)) {
      throw new BadRequestException(PUBLIC_IMAGE_URL_ERROR_AR);
    }
    dto.nameAr = (dto.nameAr ?? '').trim();
    if (!dto.nameAr) throw new BadRequestException('اسم النشاط مطلوب');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    await assertNotSelfDealing(this.ds, admin, dto.ownerId);
    // عمولة الموظف على التجار اللي جابهم — الجالب الممرر مع الإنشاء
    // يُتحقق منه هنا (موظف نشط موجود)؛ غيابه = «مباشر».
    const _recruiter = await this.resolveRecruiterOrThrow(
      dto.recruitedByEmployeeId,
    );
    if (_recruiter)
      await assertNotSelfDealing(this.ds, admin, _recruiter.userId);
    // R55: non-UUID owner/category ids must 404, never reach Postgres as uuid casts and 500.
    if (!UUID_RE.test(dto.ownerId))
      throw new NotFoundException('حساب صاحب النشاط غير موجود');
    if (!UUID_RE.test(dto.categoryId))
      throw new NotFoundException('القسم غير موجود');
    const owner = await this.users.findOne({ where: { id: dto.ownerId } });
    if (!owner) throw new NotFoundException('حساب صاحب النشاط غير موجود');
    // بوابات الأقسام: حتى إنشاء المالك المباشر لا يدخل قسمًا معطّلًا
    // (يفعّل القسم الأول لو قصده يفتحه).
    const cat = await this.assertCategoryActiveById(dto.categoryId);
    // قسم السيارات — النوع الفرعي (أحمد 2026-12-09): نفس قاعدة
    // createVendor — للسيارات بس (بلا قيمة = 'used')؛ في قسم
    // تاني مرفوضة.
    let carsKind: string | null = null;
    if (cat.slug === 'cars') {
      if (dto.carsKind !== undefined && dto.carsKind !== null) {
        if (!isCarsKind(dto.carsKind))
          throw new BadRequestException(
            'نوع نشاط السيارات لازم يكون: مستعملة أو جديدة أو تأجير أو ورشة',
          );
        carsKind = dto.carsKind;
      } else {
        carsKind = 'used';
      }
    } else if (dto.carsKind !== undefined && dto.carsKind !== null) {
      throw new BadRequestException('نوع السيارات لقسم السيارات بس');
    }
    // R1-T02: نفس تحقق الاعتماد قبل إنشاء الصف — مبلغ سالب كان
    // بيخلق نشاطًا معتمدًا مفعّلًا ثم يرجع خطأ.
    await this.assertValidTermsInput(dto);
    const {
      ownerId: _oid,
      amountMonthly,
      commissionPercent,
      revenueModel,
      activationMode,
      trialDays,
      recruitedByEmployeeId: _rec,
      ...business
    } = dto as OwnerVendorDto & { ownerId: string };
    void _oid;
    void _rec; // omission: owner/recruiter never mass-assigned
    await this.assertClassifiedsSingleActivity(dto.categoryId, dto.nameAr);
    // R43 — owner-created rows are approved immediately, so the twin
    // guard belongs here too (same rule as the join-request path).
    await this.assertNoApprovedNameTwin(dto.categoryId, dto.nameAr);
    await this.assertReservedOfficialApproval(
      dto.categoryId,
      dto.nameAr,
      admin.id,
    );
    if (dto.phone) {
      const ph = normalizeVendorPhone(dto.phone, cat.slug);
      if (!ph)
        throw new BadRequestException(
          'رقم الهاتف لازم يكون موبايل مصري (01 وبعده 9 أرقام) — والرقم الأرضي للجهات الحكومية/الإخبارية بس',
        );
      dto.phone = ph;
    }
    const saved = await this.vendors.save(
      this.vendors.create({
        ...business,
        ownerId: dto.ownerId,
        status: 'approved' as Vendor['status'],
        carsKind,
        // R65 — the model rides on the created row (default
        // 'subscription' when omitted); a commission-only row gets NO
        // subscription terms below (ensureTermsForVendor skips it).
        revenueModel: (revenueModel ??
          'subscription') as Vendor['revenueModel'],
        // R35 (sections item 8 / D-48): no details passed -> {} — offer
        // ONLY explicitly registered details (see createVendor above).
        // Audit R1-A (F-A2): normalize the legacy nested bankAccount
        // shape FIRST — see normalizePaymentDetails.
        paymentDetails: hasPaymentDetail(
          normalizePaymentDetails(dto.paymentDetails),
        )
          ? sanitizePaymentDetails(dto.paymentDetails)
          : {},
        // Coverage P1-8: the validated recruiter was resolved but
        // never persisted on owner-create — save it + history.
        recruitedByEmployeeId: _recruiter ? _recruiter.id : null,
      }),
    );
    if (_recruiter) {
      await recordRecruiterChange(this.ds, saved.id, _recruiter.id, admin.id);
    }
    if (owner.role === 'customer' && !owner.customRoleId) {
      owner.role = 'vendor';
      await this.users.save(owner);
    }
    if (
      amountMonthly !== undefined ||
      commissionPercent !== undefined ||
      revenueModel !== undefined
    ) {
      await this.setVendorTerms(
        saved.id,
        { amountMonthly, commissionPercent, revenueModel },
        admin,
        { suppressTermsNotification: !!activationMode },
      );
    } else {
      await this.people.ensureTermsForVendor(saved.id);
      // R35 (Ordering D5) — owner-created with no terms typed: same
      // server-side commission default as the approve path.
      await this.applyCommissionDefault(saved);
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'vendor.owner_created',
        resourceType: 'vendor',
        resourceId: saved.id,
        details: {
          nameAr: saved.nameAr,
          ownerId: dto.ownerId,
          amountMonthly: amountMonthly ?? null,
          revenueModel: revenueModel ?? 'subscription',
        },
      }),
    );
    // تدفق التفعيل: إنشاء المالك المباشر مفعّل افتراضيًا (المالك
    // نفسه أنشأه)؛ لو اختار صراحةً شروط/تجربة يمشي التدفق العادي.
    if (activationMode) {
      const sum = await this.summaryFor(saved.id);
      await this.people.beginVendorActivation(
        saved.id,
        {
          amountMonthly: Number(sum?.amountMonthly ?? 0),
          commissionPercent: Number(sum?.commissionPercent ?? 0),
          revenueModel: sum?.revenueModel ?? revenueModel ?? 'subscription',
        },
        { mode: activationMode, trialDays, actorId: admin.id },
      );
    }
    const fresh = (await this.vendors.findOne({ where: { id: saved.id } }))!;
    return this.enrichVendorRow(fresh, true, await this.summaryFor(saved.id));
  }
  /** Fix round 14, B6 (note 47) — merchant search: `q` matches the
   *  business name, the business phone, or the owner's name/phone;
   *  `from`/`to` (YYYY-MM-DD, inclusive) filter by the business's
   *  creation date. A merchant holding two activities is found by
   *  either activity's name; combine with `ownerId` to list all of one
   *  merchant's activities. */
  /** F32 api-contract (F5): who may see a not-yet-approved business —
   *  the platform owner, or staff holding the vendor-approval /
   *  vendor-management permissions (the approval queue lives in their
   *  panel). Everyone else — guests, customers, other vendors,
   *  couriers — sees approved businesses only. */
  private async maySeeNonApproved(
    requester?: AuthedUser,
    mePreloaded?: User | null,
    // PHASE3-PERF: caller already resolved effectivePermissions this
    // request (listVendors needs it again for the scoped-employee
    // append) — reuse instead of re-running employee+counts+roles.
    effPreloaded?: Awaited<ReturnType<typeof effectivePermissions>>,
  ): Promise<boolean> {
    if (!requester) return false;
    const me =
      mePreloaded !== undefined
        ? mePreloaded
        : await this.users.findOne({ where: { id: requester.id } });
    if (!me) return false;
    if (me.role === 'admin') return true;
    const eff =
      effPreloaded ?? (await effectivePermissions(this.ds, requester, me));
    // Phase1A.2: a scoped merchant employee holding vendors.approve/
    // manage sees non-approved rows ONLY for his scoped vendor —
    // never the whole approval queue (direct-ID/list leak).
    if (eff.scopeVendorId) return false;
    return (
      eff.permissions.includes('*') ||
      eff.permissions.includes('vendors.approve') ||
      eff.permissions.includes('vendors.manage')
    );
  }

  /** F32 DISCOVERY — nearest-first + favorites-first (opt-in query
   *  params; the default list order is unchanged):
   *  - sort=nearest&lat=&lng= : vendors sorted by haversine distance
   *    from the customer's GPS point (real registered lat/lng only);
   *    vendors without coordinates sort last with distanceKm null —
   *    a distance is NEVER invented. Rows carry distanceKm (km, 2
   *    decimals) so the UI can show «على بُعد ~X كم».
   *  - sort=nearest&area= : the no-GPS fallback — same delivery zone
   *    first, then same base area, then the rest (zoneRank in
   *    delivery-math.ts). Rows carry inMyZone so the UI can say
   *    «في منطقتك» and must state the list is zone-ordered because
   *    GPS was unavailable.
   *  - sort=nearest with neither: plain createdAt order.
   *  - favoritesFirst=1 (signed-in caller): pinned vendors first,
   *    keeping the nearest order inside each group.
   *  Every row also carries isFavorite for the signed-in caller
   *  (false for guests) so the frontend renders the star state
   *  without a second call. */
  async listVendors(
    categoryId?: string,
    status?: string,
    ownerId?: string,
    withSubs = false,
    q?: string,
    from?: string,
    to?: string,
    requester?: AuthedUser,
    openNow = false,
    opts?: {
      sort?: string;
      lat?: string;
      lng?: string;
      area?: string;
      favoritesFirst?: boolean;
      limit?: unknown;
      offset?: unknown;
      page?: unknown;
      category?: string;
    },
  ) {
    // ADV5 catalog P1-1: duplicated/bracket query params arrive as
    // array/object — normalise before any .trim()/SQL use.
    categoryId = scalarQueryParam(categoryId, 'القسم');
    status = scalarQueryParam(status, 'الحالة');
    ownerId = scalarQueryParam(ownerId, 'صاحب النشاط');
    q = scalarQueryParam(q);
    from = scalarQueryParam(from, 'تاريخ البداية');
    to = scalarQueryParam(to, 'تاريخ النهاية');
    if (opts) {
      opts = {
        ...opts,
        sort: scalarQueryParam(opts.sort, 'الترتيب'),
        lat: scalarQueryParam(opts.lat, 'خط العرض'),
        lng: scalarQueryParam(opts.lng, 'خط الطول'),
        area: scalarQueryParam(opts.area, 'المنطقة'),
        category: scalarQueryParam(opts.category, 'القسم'),
      };
    }
    const pgErr = paginationQueryError(opts);
    if (pgErr) throw new BadRequestException(pgErr);
    // Dynamic-API P2-11: ?category=outings alias of categoryId,
    // slug/Arabic name accepted; unresolvable matches nothing.
    const rawCategory = categoryId ?? opts?.category;
    if (rawCategory && !UUID_RE.test(rawCategory)) {
      const cat = await this.cats
        .createQueryBuilder('c')
        .where('LOWER(c.slug) = LOWER(:v) OR c."nameAr" = :v', {
          v: rawCategory.trim(),
        })
        .getOne();
      if (!cat) return [];
      categoryId = cat.id;
    }
    // Validate the GPS point BEFORE any DB work (fail fast, honest 400).
    let gps: { lat: number; lng: number } | null = null;
    if (
      opts?.sort === 'nearest' &&
      (opts.lat !== undefined || opts.lng !== undefined)
    ) {
      // GEO-EXTRA P2-9: strict decimal only — Number('')===0 used
      // to accept lat=&lng= as (0,0) in the Gulf of Guinea, and
      // hex/scientific forms slipped through. Empty, missing or
      // non-decimal is the same honest 400 as out-of-range.
      const DECIMAL_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)$/;
      const parseCoord = (raw: string | undefined): number =>
        typeof raw === 'string' && DECIMAL_RE.test(raw.trim())
          ? Number(raw.trim())
          : NaN;
      const lat = parseCoord(opts.lat);
      const lng = parseCoord(opts.lng);
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < -90 ||
        lat > 90 ||
        lng < -180 ||
        lng > 180
      ) {
        throw new BadRequestException(
          'حدّد موقع النشاط على الخريطة بأرقام صحيحة',
        );
      }
      gps = { lat, lng };
    }
    // Fix round 15, R-18 — lazy ads merge: a legacy two-activity
    // classifieds pair created through the API is merged into the single
    // «الإعلانات المبوبة» activity on the next list read (boot runs the
    // same heal; both are idempotent no-ops once converged).
    await healMergedAdsActivity(this.ds).catch(() => undefined);
    // R55: a non-UUID ownerId can match no vendor (unknown UUIDs return
    // [] here) — never let it reach Postgres as a uuid cast and 500.
    if (ownerId && !UUID_RE.test(ownerId)) return [];
    // F32 api-contract (F5): a business is public only while approved.
    // A pending/rejected/suspended row is visible to the owner, to
    // vendor-managing staff, and to its own owner (ownerId = self) —
    // never to guests or other users. An explicit non-approved status
    // filter from a public reader returns [] instead of leaking.
    // BLOCKER-PERF: one requester-row load shared by maySeeNonApproved
    // + effectivePermissions + fullVendorIdsFor (was up to 3).
    // PHASE3-PERF: gate columns only (role/status/customRoleId/
    // scopeVendorId are all the three consumers read — the full row
    // hauled passwordHash over the pooler on every list request),
    // and effectivePermissions resolved ONCE: maySeeNonApproved and
    // the scoped-employee append below each used to run it (employee
    // + capacity counts + role rows, twice per authenticated list).
    const meRow = requester
      ? await this.users.findOne({
          where: { id: requester.id },
          select: {
            id: true,
            role: true,
            status: true,
            customRoleId: true,
            scopeVendorId: true,
          },
        })
      : null;
    const effOnce =
      requester && meRow && meRow.role !== 'admin'
        ? await effectivePermissions(this.ds, requester, meRow)
        : undefined;
    const privileged = await this.maySeeNonApproved(requester, meRow, effOnce);
    const ownScope = !!requester && !!ownerId && ownerId === requester.id;
    const publicOnly = !privileged && !ownScope;
    if (publicOnly && status && status !== 'approved') return [];
    const effectiveStatus = publicOnly ? 'approved' : status;
    // ULTIMATE-PERF (2026-12-12, measured local, 5,000 vendors): the
    // list/search loaded EVERY matching vendor row, filtered and
    // paginated in JS — one ?limit=20 request cost ~200ms alone and
    // the list collapsed to ~4 rps at concurrency 10. When no
    // JS-only filter/reorder is active (date range, openNow,
    // nearest, favoritesFirst), push the category gate + LIMIT/
    // OFFSET into SQL and load one page. Semantics identical: the
    // EXISTS gate is inactiveCategoryIds in SQL (missing category =
    // inactive; isActive NULL counts active, as isCategoryActive).
    const pg = parsePagination(opts);
    /* CATALOG-EXTRA P1-6: EVERY listVendors path now filters/orders/
     * limits in SQL — q, from/to, openNow, nearest (GPS haversine /
     * zone rank) and favoritesFirst used to cancel the SQL page and
     * load the whole matching catalog into JS on every request.
     * Semantics preserved: category gate (missing category inactive,
     * isActive NULL active), createdAt DESC + id DESC total order,
     * favorites partition first, nearest inside it, open-now by
     * Cairo wall clock, date range by Cairo calendar day. */
    // adv5-sections P2-1: news vendors follow the effective
    // (possibly timed) news visibility, not isActive alone.
    const newsVisible = publicOnly
      ? await newsSectionEffectivelyVisible(this.ds.getRepository(AppConfig))
      : false;
    const activeCategoryGate = `EXISTS (SELECT 1 FROM categories c
      WHERE c.id::text = v."categoryId"::text AND ((c.slug = 'news' AND ${newsVisible ? 'TRUE' : 'FALSE'}) OR (c.slug <> 'news' AND c."isActive" IS NOT FALSE)))`;
    const qb = this.vendors.createQueryBuilder('v');
    if (categoryId) qb.andWhere('v."categoryId" = :cat', { cat: categoryId });
    if (effectiveStatus) qb.andWhere('v.status = :st', { st: effectiveStatus });
    if (ownerId) qb.andWhere('v."ownerId" = :oid', { oid: ownerId });
    if (publicOnly) qb.andWhere(activeCategoryGate);
    // Frozen activity (commission freeze): its products/resources/
    // jobs/ads already hide publicly (adv5 P2-14) — the vendor card
    // itself must hide too, or guest/stranger search still leaks the
    // frozen business (name/owner/area/GPS, phone to signed-in) with
    // active=true. Owner-scope and privileged reads keep the row
    // (read-only panel / platform management).
    if (publicOnly) qb.andWhere('COALESCE(v."activityFrozen", false) = false');
    if (q?.trim()) {
      // PERF — the search used to load EVERY vendor AND every user and
      // filter in JS. Push it to the DB: vendor name/phone ILIKE, or the
      // owner's name via EXISTS. Same match semantics
      // (case-insensitive substring on the name fields, plain substring
      // on the BUSINESS phone); % and _ in the query are escaped so
      // they match literally.
      // Arabic search normalization: users type «اعلانات» for
      // «الإعلانات» — fold hamza/alef/ة/ى variants on BOTH sides
      // (SQL translate mirrors the JS fold below).
      const foldAr = (t: string) =>
        t
          .replace(/[إأآٱ]/g, 'ا')
          .replace(/ة/g, 'ه')
          .replace(/ى/g, 'ي')
          .replace(/ؤ/g, 'و')
          .replace(/ئ/g, 'ي');
      const needle = foldAr(q.trim().slice(0, 200).toLowerCase());
      const like = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const nameArFold = `translate(v."nameAr", 'إأآٱةىؤئ', 'ااااهيوي')`;
      const ownerNameFold = `translate(u."fullName", 'إأآٱةىؤئ', 'ااااهيوي')`;
      /* Capacity-adv5 P1-4: no COALESCE(...) wrapper — it hid the
       * raw-column trigram indexes from the planner (NULL ILIKE is
       * simply not-true in this OR chain, same matches), and
       * descriptionAr is folded like nameAr (the needle is folded,
       * so an unfolded column missed hamza/ة/ى variants). Index
       * expressions in capacity-adv5-search-indexes.sql match these
       * expressions verbatim. */
      const i18nLike =
        ` OR v."nameEn" ILIKE :like` +
        ` OR v.description ILIKE :like` +
        ` OR v."descriptionEn" ILIKE :like` +
        ` OR translate(v."descriptionAr", 'إأآٱةىؤئ', 'ااااهيوي') ILIKE :like`;
      /* CATALOG-EXTRA P2-2: owner-phone substring search was a
       * digit-by-digit oracle for any signed-in user. The vendor's
       * own published phone stays substring-searchable for signed-in
       * callers (it is displayed to them); the OWNER's account phone
       * matches only on a full-number query, or for privileged
       * staff / the owner himself. */
      // ADV5 catalog P2-2: no identity oracle — guests cannot
      // search by the account owner's name at all, and a signed-in
      // stranger cannot confirm an owner's full phone number.
      // Owner name stays searchable for signed-in callers; owner
      // phone only for privileged staff / the owner himself.
      const ownerPhoneClause =
        privileged || ownScope ? ' OR u.phone LIKE :like' : '';
      qb.andWhere(
        requester
          ? `(${nameArFold} ILIKE :like${i18nLike} OR v.phone LIKE :like OR EXISTS (
           SELECT 1 FROM users u WHERE u.id = v."ownerId"
             AND (${ownerNameFold} ILIKE :like${ownerPhoneClause})))`
          : `(${nameArFold} ILIKE :like${i18nLike})`,
        { like },
      );
    }
    if (from)
      qb.andWhere(
        `(v."createdAt" AT TIME ZONE 'Africa/Cairo')::date::text >= :fromDay`,
        { fromDay: from },
      );
    if (to)
      qb.andWhere(
        `(v."createdAt" AT TIME ZONE 'Africa/Cairo')::date::text <= :toDay`,
        { toDay: to },
      );
    if (openNow) {
      // vendorClosedStatus in SQL: vacation range, working day,
      // working hours (Cairo). Unconfigured = open, as before.
      const parts = cairoParts(new Date());
      const hhmm = `${String(Math.floor(parts.minutes / 60)).padStart(2, '0')}:${String(parts.minutes % 60).padStart(2, '0')}`;
      qb.andWhere(
        `NOT (
          (v."closedFrom" IS NOT NULL AND v."closedUntil" IS NOT NULL
            AND :cairoDay BETWEEN v."closedFrom" AND v."closedUntil")
          OR (v."workingDays" IS NOT NULL
            AND jsonb_array_length(v."workingDays") > 0
            AND NOT (v."workingDays" @> to_jsonb(:cairoWeekday::int)))
          OR (v."workingHours" IS NOT NULL
            AND v."workingHours"->>'from' IS NOT NULL
            AND v."workingHours"->>'to' IS NOT NULL
            AND (:cairoHhmm < v."workingHours"->>'from'
              OR :cairoHhmm >= v."workingHours"->>'to'))
        )`,
        {
          cairoDay: parts.date,
          cairoWeekday: parts.weekday,
          cairoHhmm: hhmm,
        },
      );
    }
    // Ordering: favorites partition, then nearest (GPS/zone), then
    // the standing createdAt DESC, id DESC total order.
    let orderStarted = false;
    const addOrder = (expr: string, dir: 'ASC' | 'DESC') => {
      if (!orderStarted) {
        qb.orderBy(expr, dir);
        orderStarted = true;
      } else qb.addOrderBy(expr, dir);
    };
    if (opts?.favoritesFirst && requester) {
      addOrder(
        `CASE WHEN EXISTS (SELECT 1 FROM favorites f
          WHERE f."userId" = :favUser AND f."targetType" = 'vendor'
            AND f."targetId"::text = v.id::text) THEN 0 ELSE 1 END`,
        'ASC',
      );
      qb.setParameter('favUser', requester.id);
    }
    const nearestArea =
      opts?.sort === 'nearest' && !gps && opts.area?.trim()
        ? opts.area.trim()
        : null;
    if (opts?.sort === 'nearest' && gps) {
      // Haversine in SQL; coordinate-less vendors sort last.
      addOrder(
        `CASE WHEN v.lat IS NULL OR v.lng IS NULL THEN 1 ELSE 0 END`,
        'ASC',
      );
      addOrder(
        `(6371 * 2 * asin(LEAST(1, sqrt(
          power(sin(radians(v.lat::float8 - :gpsLat) / 2), 2) +
          cos(radians(:gpsLat)) * cos(radians(v.lat::float8)) *
          power(sin(radians(v.lng::float8 - :gpsLng) / 2), 2)))))`,
        'ASC',
      );
      qb.setParameters({ gpsLat: gps.lat, gpsLng: gps.lng });
    } else if (nearestArea) {
      // zoneRank in SQL: same zone keyword = 0, same normalised base
      // area = 1, else 2. Keyword CASE built from the same table
      // areaZoneId reads (longest keyword wins per row, as in JS).
      const zoneOf = areaZoneId(nearestArea);
      const baseOf = normalizeArea(nearestArea);
      const baseExpr = `btrim(regexp_replace(split_part(split_part(split_part(split_part(split_part(
        COALESCE(v.area,''), '—', 1), '–', 1), '-', 1), '،', 1), ',', 1), '\\s+', ' ', 'g'))`;
      if (zoneOf) {
        const kwParams: Record<string, string> = {};
        const entries = Object.entries(AREA_ZONE_KEYWORDS)
          .flatMap(([zone, kws]) => kws.map((kw) => ({ zone, kw })))
          .sort((a, b) => b.kw.length - a.kw.length);
        const caseFor = (expr: string, tag: string) =>
          `(CASE ${entries
            .map(({ zone, kw }, i) => {
              kwParams[`zkw${tag}${i}`] = kw;
              kwParams[`zzone${tag}${i}`] = zone;
              return `WHEN ${expr} LIKE '%' || :zkw${tag}${i} || '%' THEN :zzone${tag}${i}`;
            })
            .join(' ')} ELSE NULL END)`;
        // areaZoneId: normalised base first, full area as fallback.
        const zoneExpr = `COALESCE(${caseFor(baseExpr, 'b')}, ${caseFor("COALESCE(v.area,'')", 'f')})`;
        addOrder(
          `CASE WHEN ${zoneExpr} = :zoneOf THEN 0
                WHEN ${baseExpr} = :baseOf THEN 1 ELSE 2 END`,
          'ASC',
        );
        qb.setParameters({ ...kwParams, zoneOf, baseOf });
      } else if (baseOf) {
        addOrder(`CASE WHEN ${baseExpr} = :baseOf THEN 1 ELSE 2 END`, 'ASC');
        qb.setParameter('baseOf', baseOf);
      }
    }
    addOrder('v."createdAt"', 'DESC');
    addOrder('v.id', 'DESC');
    qb.limit(pg.take).offset(pg.skip);
    let out: Vendor[] = await qb.getMany();
    // Annotations for the returned page only (distance/in-zone/fav).
    let distanceById = new Map<string, number | null>();
    let inZoneById = new Map<string, boolean | null>();
    let favVendorIds = new Set<string>();
    if (requester) {
      const ids = await this.favorites.favoriteIds(requester.id);
      favVendorIds = new Set(ids.vendors);
    }
    if (opts?.sort === 'nearest') {
      const sorted = sortVendorsNearest(
        out,
        gps
          ? { lat: gps.lat, lng: gps.lng }
          : nearestArea
            ? { area: nearestArea }
            : {},
      );
      distanceById = new Map(
        sorted.map((r) => [
          r.id,
          r.distanceKm === null ? null : Math.round(r.distanceKm * 100) / 100,
        ]),
      );
      inZoneById = new Map(sorted.map((r) => [r.id, r.inMyZone]));
    }
    // Phase1A.2: the scoped merchant employee's OWN activity must be
    // in his catalog even while pending/suspended (his panel reads
    // it from here) — appended for him alone, never other vendors.
    if (
      requester &&
      publicOnly &&
      !categoryId &&
      !ownerId &&
      !q?.trim() &&
      pg.skip === 0
    ) {
      // PHASE3-PERF: same resolution maySeeNonApproved already used.
      const effScope =
        effOnce ?? (await effectivePermissions(this.ds, requester, meRow));
      if (
        effScope.scopeVendorId &&
        (effScope.customRolePermissions ?? []).includes('vendors.view') &&
        !out.some((v) => v.id === effScope.scopeVendorId)
      ) {
        const scopeRow = await this.vendors.findOne({
          where: { id: effScope.scopeVendorId },
        });
        // ADV5 catalog P2-3: the appended own-activity row obeys
        // the same filters as the page (openNow, date range) and
        // never pushes the page past its limit.
        const scopeDay = scopeRow
          ? cairoParts(new Date(scopeRow.createdAt)).date
          : '';
        if (
          scopeRow &&
          (!status || scopeRow.status === status) &&
          (!openNow || !vendorClosedStatus(scopeRow, new Date()).closed) &&
          (!from || scopeDay >= from) &&
          (!to || scopeDay <= to)
        )
          out = [scopeRow, ...out].slice(0, pg.take);
      }
    }
    // AUDIT-PERF: التلاتة مستقلين وكانوا تسلسليين (كل واحد round-trips
    // للـpooler) — بالتوازي، وبنمرّر صفوف الأنشطة المحمّلة أصلًا عشان
    // الملخصات متعيدش تحميلها من القاعدة.
    const [fullIds, summariesWithCtx] = await Promise.all([
      this.fullVendorIdsFor(requester, meRow),
      this.summariesFor(
        out.map((v) => v.id),
        withSubs,
        out,
      ),
    ]);
    const privateIds =
      fullIds === null
        ? null
        : new Set(
            out
              .filter((v) => requester && v.ownerId === requester.id)
              .map((v) => v.id),
          );
    const rows = await enrichVendors(
      this.subs,
      this.plans,
      out,
      summariesWithCtx.summaries,
      this.users,
      fullIds,
      undefined,
      privateIds,
      !!requester,
      summariesWithCtx.ctx,
    );
    // i18n8 P1-1: stale manual vendor twins masked for customers;
    // the vendor's own owner / platform owner keep text + marker.
    const staleVendors = await fetchStaleTranslationFields(
      this.ds,
      'vendors',
      rows.map((r) => r.id),
    );
    return rows.map((r) => {
      const row = r as unknown as Record<string, unknown>;
      const stale = staleFieldsMatchingRow(row, staleVendors.get(r.id));
      const own =
        !!requester &&
        (requester.id === (r as { ownerId?: string }).ownerId ||
          requester.role === 'admin');
      const filledRow = own
        ? fillContentI18nOnRead(row)
        : fillContentI18nOnRead(row, stale);
      if (own && stale.length) {
        for (const f of stale) filledRow[`${f}TranslationStale`] = true;
        filledRow.translationStaleFields = stale;
      }
      return {
        // R3 EN residue: fill missing nameEn/descriptionEn/areaEn on read.
        ...filledRow,
        isFavorite: requester ? favVendorIds.has(r.id) : false,
        distanceKm: distanceById.has(r.id) ? distanceById.get(r.id) : null,
        inMyZone: inZoneById.has(r.id) ? inZoneById.get(r.id) : null,
      };
    });
  }
  async getVendor(id: string, requester?: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // PHASE3-PERF: requester gate row loaded once (narrow select) and
    // maySeeNonApproved resolved at most once — the two gates below
    // plus fullVendorIdsFor each used to reload the user, and each
    // maySee call re-ran effectivePermissions.
    const meRow = requester
      ? await this.users.findOne({
          where: { id: requester.id },
          select: {
            id: true,
            role: true,
            status: true,
            customRoleId: true,
            scopeVendorId: true,
          },
        })
      : null;
    let maySeeCache: Promise<boolean> | null = null;
    const maySee = () =>
      (maySeeCache ??= this.maySeeNonApproved(requester, meRow));
    // F32 api-contract (F5): a not-yet-approved business is not public —
    // guests and other users get the same 404 as for a missing vendor.
    // The owner, vendor-managing staff, and the vendor's own owner
    // still read it (maySeeNonApproved covers the first two).
    if (
      v.status !== 'approved' &&
      !(await maySee()) &&
      requester?.id !== v.ownerId &&
      !(
        requester &&
        (await scopedStaffMayAccessVendor(
          this.ds,
          requester,
          v.id,
          'vendors.view',
        ))
      )
    ) {
      throw new NotFoundException('النشاط غير موجود');
    }
    // بوابات الأقسام: الرابط المباشر لنشاط في قسم معطّل = 404 للعامة
    // (نفس معاملة غير المعتمد) — المالك/المخول وصاحب النشاط بس.
    {
      const cat = v.categoryId
        ? await this.cats.findOne({ where: { id: v.categoryId } })
        : null;
      if (
        !(await this.categoryPubliclyActive(cat)) &&
        !(await maySee()) &&
        requester?.id !== v.ownerId &&
        !(
          requester &&
          (await scopedStaffMayAccessVendor(
            this.ds,
            requester,
            v.id,
            'vendors.view',
          ))
        )
      ) {
        throw new NotFoundException('النشاط غير موجود');
      }
    }
    // R35 — full values only to the vendor's owner, the platform owner,
    // or a customer with a live order/booking with this vendor. Every
    // other reader (including guests) gets method names only and no
    // subscription money — the round-10 rule that carried the full
    // paymentDetails on every read is reversed here.
    // S4b (N1/N5) — a live customer is full but NOT private: numbers
    // yes, registered names and subscription money no (one
    // fullVendorIdsFor call serves both checks — N4).
    const fullIds = await this.fullVendorIdsFor(requester, meRow);
    // Frozen activity direct link: same 404 as a missing vendor for
    // guests/strangers (products already 404 frozen, getProduct).
    // Exempt: the activity owner (read-only panel), platform owner /
    // vendor-managing staff (maySee), scoped staff, and a customer
    // with a live order/booking (fullIds) who still needs the
    // payment details for that existing transaction.
    if (
      isActivityFrozen(v) &&
      requester?.id !== v.ownerId &&
      fullIds !== null &&
      !fullIds.has(v.id) &&
      !(await maySee()) &&
      !(
        requester &&
        (await scopedStaffMayAccessVendor(
          this.ds,
          requester,
          v.id,
          'vendors.view',
        ))
      )
    ) {
      throw new NotFoundException('النشاط غير موجود');
    }
    const full = await this.canSeeVendorFull(v, requester, fullIds);
    const priv = await this.seesVendorPrivate(v, requester, fullIds);
    const row = await this.enrichVendorRow(
      v,
      full,
      await this.summaryFor(v.id),
      { namesVisible: priv, moneyVisible: priv, phoneVisible: !!requester },
    );
    // F32 DISCOVERY — star state for the vendor page.
    // i18n8 P1-1: stale manual twins masked for customers.
    const staleVendor = staleFieldsMatchingRow(
      row,
      (await fetchStaleTranslationFields(this.ds, 'vendors', [v.id])).get(v.id),
    );
    const ownVendor =
      !!requester && (requester.id === v.ownerId || requester.role === 'admin');
    const filledVendor = ownVendor
      ? fillContentI18nOnRead(row as unknown as Record<string, unknown>)
      : fillContentI18nOnRead(
          row as unknown as Record<string, unknown>,
          staleVendor,
        );
    if (ownVendor && staleVendor.length) {
      for (const f of staleVendor) filledVendor[`${f}TranslationStale`] = true;
      filledVendor.translationStaleFields = staleVendor;
    }
    return {
      ...filledVendor,
      isFavorite: requester
        ? await this.favorites.isFavorite(requester.id, 'vendor', v.id)
        : false,
    };
  }
  /** Raw vendor row (with paymentDetails) for internal use. */
  async getVendorRaw(id: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    return v;
  }
  /** قائمة جاهزية التاجر (2026-12-15): تسلسل الإعداد مرتبًا من
   *  الحساب للتفعيل، محسوب من الصفوف الحقيقية — إرشادي فقط،
   *  الاعتماد والشروط والصلاحيات زي ما هي بيد المالك. صاحب
   *  النشاط أو مالك المنصة بس (فيها نواقص إعداد مش للعملاء). */
  async vendorReadiness(id: string, requester: AuthedUser) {
    const v = await this.getVendorRaw(id);
    if (!(await this.seesVendorPrivate(v, requester))) {
      throw new ForbiddenException(
        'قائمة الجاهزية لصاحب النشاط أو مالك المنصة بس',
      );
    }
    const [
      owner,
      cat,
      productCount,
      resourceCount,
      teamCount,
      inviteCount,
      verification,
      docsPending,
    ] = await Promise.all([
      this.users.findOne({
        where: { id: v.ownerId },
        select: { id: true, phoneVerified: true, emailVerified: true },
      }),
      v.categoryId
        ? this.cats.findOne({
            where: { id: v.categoryId },
            select: { id: true, slug: true },
          })
        : null,
      this.products.count({ where: { vendorId: v.id, isAvailable: true } }),
      this.resources.count({ where: { vendorId: v.id } }),
      this.ds
        .getRepository(VendorTeamMember)
        .count({ where: { vendorId: v.id, status: 'active' } }),
      this.ds
        .getRepository(VendorTeamInvitation)
        .count({ where: { vendorId: v.id, status: 'pending' } }),
      this.ds.getRepository(VendorVerification).findOne({
        where: { vendorId: v.id },
        select: { id: true, status: true },
      }),
      this.ds
        .getRepository(VerificationDocument)
        .count({ where: { vendorId: v.id, status: 'pending' } }),
    ]);
    const readiness = computeOnboardingReadiness({
      hasOwnerAccount: !!owner,
      ownerPhoneVerified: !!owner?.phoneVerified,
      ownerEmailVerified: !!owner?.emailVerified,
      hasCategory: !!v.categoryId,
      nameAr: v.nameAr,
      description: v.description,
      imageUrl: v.imageUrl,
      phone: v.phone,
      city: v.city,
      area: v.area,
      lat: v.lat != null ? Number(v.lat) : null,
      lng: v.lng != null ? Number(v.lng) : null,
      enabledPaymentMethods: availablePaymentMethods(
        v.paymentDetails ?? {},
        v.enabledPaymentMethods,
      ),
      noPaymentSection: isNoPaymentCategorySlug(cat?.slug),
      paymentMode: v.paymentMode,
      verificationStatus: verification?.status ?? null,
      verificationDocsPending: docsPending,
      offeringCount: productCount + resourceCount,
      noProductSection: isNoProductPublishCategorySlug(cat?.slug),
      workingDays: v.workingDays,
      workingHours: v.workingHours,
      hoursText: v.hours,
      teamMemberCount: teamCount,
      pendingInvitationCount: inviteCount,
      vendorStatus: v.status,
      powersOn: activationPowersOn(
        v.activationState,
        v.trialEndsAt,
        dayStr(new Date())!,
        v.status,
        normalizePendingTerms(v.pendingTerms),
      ),
    });
    return { vendorId: v.id, vendorStatus: v.status, ...readiness };
  }
  /** R63 — vendor / owner payment-methods save (PATCH
   *  /vendors/:id/payment-details). Auth mirrors updateVendorProfile:
   *  the vendor's owner, OR the platform owner (DB role 'admin') —
   *  the old ownerId-only check 403d Ahmed himself. The write stays
   *  a whole-object replace for `paymentDetails` (existing behaviour),
   *  plus the explicit enabled list when supplied: omitted = preserve
   *  the existing list (or NULL), null = reset to legacy derive mode,
   *  an array = the new explicit list. Validation runs on the MERGED
   *  result (saved numbers + resulting list), server-side and
   *  authoritative (see validateVendorPaymentSave): unknown/duplicate
   *  codes, an empty list, an enabled method with no number, and bad
   *  number formats are all 400s naming the method. Disabling a
   *  method NEVER deletes its number (D2) — re-enabling is one tap.
   *  Every save writes an audit row `vendor.payment_methods_updated`
   *  with method NAMES + has-number booleans only — never the
   *  numbers/values themselves (D8: values would leak via the audit
   *  list). Returns the same enriched shape GET /vendors/:id returns. */
  async updatePaymentDetails(
    vendorId: string,
    u: AuthedUser,
    dto: PaymentDetailsDto,
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const me = await this.users.findOne({ where: { id: u.id } });
    const isAdmin = me?.role === 'admin';
    if (v.ownerId !== u.id && !isAdmin)
      throw new ForbiddenException('النشاط ده مش بتاعك');
    // تجميد النشاط: بيانات/سياسة دفع النشاط كتابة جانب تاجر — قراءة
    await assertStepUpFor(this.ds, u.id, u.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // فقط وقت التجميد؛ المالك مستثنى (ودفع المستحقات نفسه شغال).
    assertActivityNotFrozen(v, isAdmin);
    // أحمد 2026-12-09 (تعديل الصيانة — أقسام بلا دفع + تقسيم
    // السيارات): تاجر في قسم بلا دفع مبيسجّلش بيانات دفع ولا سياسة
    // دفع أصلًا — مفيش سياسة دفع لقسم بلا دفع (عقارات/وظائف/
    // حكومية/مبوبة/أخبار/سيارات). العميل بيتواصل معاه مباشرة،
    // وإيراد المنصة من التاجر ده اشتراكه/عمولته حسب تحديد المالك
    // عند الموافقة. **استثناء واحد: تأجير السيارات مدفوع** —
    // حجز بسياسة دفع التاجر، فبيسجّل بيانات دفع وسياسة عادي.
    if (v.categoryId) {
      const _cat = await this.cats.findOne({ where: { id: v.categoryId } });
      if (
        isNoPaymentCategorySlug(_cat?.slug) &&
        !(_cat?.slug === 'cars' && isRentalCarsKind(v.carsKind))
      ) {
        throw new BadRequestException(
          'هذا القسم بلا دفع داخل التطبيق — تواصل مباشرة مع صاحب النشاط',
        );
      }
    }
    // سياسة دفع التاجر (Ahmed 2026-12-08 20:24): القرار للتاجر —
    // المالك يشوفها بس، مبيغيرهاش. لو المالك بعت حقول السياسة
    // بنفسه يترفض بوضوح بدل ما تتسجّل من وراه.
    if (
      isAdmin &&
      (dto.paymentMode !== undefined || dto.depositAmount !== undefined)
    ) {
      throw new ForbiddenException(
        'سياسة الدفع قرار التاجر — المالك يشوفها بس ومبيغيرهاش',
      );
    }
    // Fix round 14 — normalize on write (trim + drop blanks), so no
    // blank string ever counts as a registered method.
    const details = sanitizePaymentDetails(dto.paymentDetails);
    const cardGatewayActive = await cardGatewayEffectivelyActive(
      this.ds.getRepository(AppConfig),
    );
    // Coverage-card P2-15: a card_gateway choice saved before
    // deactivation does not survive a payment-methods save
    // while OFF — reactivation requires a fresh vendor choice.
    const rawEnabled =
      dto.enabledPaymentMethods === undefined
        ? (v.enabledPaymentMethods ?? null)
        : dto.enabledPaymentMethods;
    const enabled =
      !cardGatewayActive && rawEnabled?.includes('card_gateway')
        ? rawEnabled.filter((m) => m !== 'card_gateway')
        : rawEnabled;
    const problem = validateVendorPaymentSave(details, enabled);
    if (problem) throw new BadRequestException(problem);
    // سياسة الدفع: تُدمج مع الحالية (غياب الحقل = زي ما هي) وتتحقق
    // على النتيجة المدموجة — العربون إجباري 10–100000 مع التقسيم،
    // وطريقة التحصيل لازم تكون متاحة (العربون دايمًا أونلاين).
    const mergedMode =
      dto.paymentMode === undefined ? (v.paymentMode ?? null) : dto.paymentMode;
    const mergedDeposit =
      dto.depositAmount === undefined
        ? (v.depositAmount ?? null)
        : dto.depositAmount;
    // Orders-extra P1-4: pharmacies are prepaid-in-full — split /
    // cash_full policies cannot be saved for a pharmacy activity.
    if (v.categoryId && mergedMode && mergedMode !== 'online_full') {
      const _phCat = await this.cats.findOne({ where: { id: v.categoryId } });
      if (_phCat?.slug === 'pharmacies') {
        throw new BadRequestException(
          'الصيدليات دفع مقدّم كامل بس — سياسة التقسيط أو الكاش الكامل مش متاحة للصيدليات',
        );
      }
    }
    try {
      validateVendorPaymentPolicy(
        mergedMode,
        mergedDeposit,
        details,
        enabled,
        cardGatewayActive,
      );
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    const maskDetail = (x: unknown) => {
      const str = scalarIdText(x).trim();
      return str ? `***${str.slice(-4)}` : null;
    };
    const oldDetails = v.paymentDetails ?? {};
    v.paymentDetails = details;
    if (dto.enabledPaymentMethods !== undefined || enabled !== rawEnabled) {
      v.enabledPaymentMethods = enabled;
    }
    if (dto.paymentMode !== undefined) {
      v.paymentMode = dto.paymentMode as VendorPaymentMode | null;
    }
    if (dto.depositAmount !== undefined) {
      v.depositAmount =
        dto.depositAmount == null ? null : Number(dto.depositAmount);
    }
    const saved = await this.vendors.save(v);
    const offered = availablePaymentMethods(
      saved.paymentDetails,
      saved.enabledPaymentMethods,
      cardGatewayActive,
    );
    const hasNumber: Record<string, boolean> = {};
    for (const m of offered) {
      // Cash needs no number, so it is always ready; every direct
      // method in the offered list has a number by construction.
      hasNumber[m] =
        m === 'cash_on_delivery' || m === 'card_gateway'
          ? true
          : !!paymentDetailForMethod(m, saved.paymentDetails);
    }
    await this.audit.save(
      this.audit.create({
        actorId: u.id,
        action: 'vendor.payment_methods_updated',
        resourceType: 'vendor',
        resourceId: vendorId,
        details: {
          enabled: offered,
          hasNumber,
          // Finance audit #9: masked old->new so a number swap is
          // visible in audit without leaking full values.
          maskedOld: {
            bank: maskDetail(
              nestedBankAccount(oldDetails)?.accountNumber ??
                oldDetails.bankAccount,
            ),
            instapay: maskDetail(oldDetails.instapay),
            vodafone: maskDetail(oldDetails.wallets?.vodafone),
            etisalat: maskDetail(oldDetails.wallets?.etisalat),
            orange: maskDetail(oldDetails.wallets?.orange),
          },
          maskedNew: {
            bank: maskDetail(
              nestedBankAccount(details)?.accountNumber ?? details.bankAccount,
            ),
            instapay: maskDetail(details?.instapay),
            vodafone: maskDetail(details?.wallets?.vodafone),
            etisalat: maskDetail(details?.wallets?.etisalat),
            orange: maskDetail(details?.wallets?.orange),
          },
          editedBy: isAdmin ? 'owner' : 'vendor',
          paymentMode: saved.paymentMode ?? null,
          depositAmount:
            saved.depositAmount != null ? Number(saved.depositAmount) : null,
        },
      }),
    );
    // FINISH-LINE (notifications-audit): a vendor changing his own
    // payment details was audit-log-only — the owner (who pays out
    // against those details) never learned they changed. Owner edits
    // need no notice: the owner is the actor.
    if (!isAdmin) {
      await this.notifyAdmins(
        'vendor',
        'تحديث بيانات الدفع لنشاط',
        `حدّث صاحب نشاط «${v.nameAr}» بيانات الدفع الخاصة به — راجعها قبل أي تحويل`,
        { vendorId, merchantName: v.nameAr },
      );
    }
    return this.enrichVendorRow(saved, true, await this.summaryFor(vendorId));
  }
  /** Fix round 19 (B-01, X7) — generic profile update for the
   *  onboarding wizard's APPROVED path: the wizard's step-1 fields
   *  (name/desc/hours/area/city/phone) had NO endpoint to land on —
   *  only payment-details/status/active/terms existed — so the
   *  completion check (desc && hours) could never flip. Partial
   *  update, all fields optional; unknown keys ignored; strings
   *  trimmed; '' is a legitimate clear for the nullable text fields
   *  (never a reject); nameAr, when present, must be non-empty after
   *  trim (400). R56 (F8, D-V1b-1): `imageUrl` joins the same
   *  trimmed-text loop — the wizard's picked business photo (public
   *  URL from POST /uploads/photo, kind 'vendor') lands here on the
   *  approved-vendor finish path; absent means "leave the stored
   *  photo untouched", never a wipe. Phone reuses the VendorDto rule (Egyptian mobile,
   *  01 + 9 digits) — no stricter rule invented. status /
   *  commissionPercent / amountMonthly / paymentDetails /
   *  ownerId are NOT touchable here (their own endpoints / flows).
   *  R45 (owner-options F1): categoryId IS touchable here, but ONLY
   *  by the platform owner (DB role 'admin') — the grants-tab move.
   *  Auth mirrors updatePaymentDetails (vendors.update_own) plus the
   *  platform owner: the vendor's owner, or a DB-role 'admin'.
   *  Returns the same enriched shape GET /vendors/:id returns. */
  async updateVendorProfile(
    id: string,
    u: AuthedUser,
    b: VendorProfileBodyDto,
  ) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // تغيير القسم/نوع السيارات تفويض منصة بكود vendors.manage:
    // المالك أو ممنوحه (بلا نطاق، أو مقيّد بهذا النشاط) يدخل من
    // هنا؛ التاجر وفريقه يدخلون بصلاحياتهم المعتادة لكن فحص
    // القسم/النوع تحت يرفضهم بلا vendors.manage.
    const wantsSectionOrKind =
      b.categoryId !== undefined ||
      (b as { carsKind?: unknown }).carsKind !== undefined;
    let platformDelegate = false;
    if (v.ownerId !== u.id) {
      const me = await this.users.findOne({ where: { id: u.id } });
      if (
        (!me || me.role !== 'admin') &&
        !(await this.teamHasProductPerm(u.id, v.id, 'vendors.update_own'))
      ) {
        if (!wantsSectionOrKind)
          throw new ForbiddenException('النشاط ده مش بتاعك');
        try {
          await assertOwnerOrGrantedForVendor(this.ds, u, v.id, [
            'vendors.manage',
          ]);
          platformDelegate = true;
        } catch {
          throw new ForbiddenException('النشاط ده مش بتاعك');
        }
      }
    }
    // تجميد النشاط: كتابة جانب تاجر (ملف/إغلاق/تجهيز) — قراءة فقط
    // للتاجر وفريقه وقت التجميد؛ مالك المنصة ومخوّله مستثنيان.
    if (isActivityFrozen(v)) {
      const actor = await this.users.findOne({ where: { id: u.id } });
      assertActivityNotFrozen(v, actor?.role === 'admin' || platformDelegate);
    }
    // P1-2: لقطة الهوية قبل التعديل + هل الفاعل منصة (مالك/مفوّض
    // vendors.manage) — تغيير هوية جهة حكومية/إخبارية معتمدة من
    // صاحبها/فريقها يرجّعها لانتظار إعادة اعتماد المالك.
    const _identityBefore = {
      nameAr: v.nameAr,
      description: v.description ?? null,
      phone: v.phone ?? null,
      area: v.area ?? null,
      city: v.city ?? null,
      imageUrl: (v as unknown as Record<string, unknown>).imageUrl ?? null,
      lat: v.lat ?? null,
      lng: v.lng ?? null,
    };
    const _categoryBefore = v.categoryId;
    const _actorRow = await this.users.findOne({ where: { id: u.id } });
    const _isPlatformActor = _actorRow?.role === 'admin' || platformDelegate;
    const asText = (key: string, val: unknown): string | null => {
      if (val === null) return null;
      if (typeof val !== 'string')
        throw new BadRequestException(`قيمة «${key}» لازم تكون نصًا`);
      return val.trim();
    };
    if (b.nameAr !== undefined) {
      const name = asText('nameAr', b.nameAr);
      if (!name)
        throw new BadRequestException('الاسم بالعربية ماينفعش يكون فاضي');
      // R43 — renaming an APPROVED row onto another approved row's name
      // in the same category mints the same invisible-orders twin as a
      // duplicate approval. (A pending row renamed this way is caught
      // at its approval flip instead.)
      // Coverage P1-6: renaming TO the merged name outside
      // classifieds is blocked at any status.
      if (name === MERGED_ADS_ACTIVITY_NAME) {
        const curCat = await this.cats.findOne({
          where: { id: v.categoryId },
        });
        if (curCat?.slug !== 'classifieds') {
          throw new ConflictException(
            'اسم «الإعلانات المبوبة» محجوز للنشاط المدمج في قسم الإعلانات المبوبة — اختر اسمًا تاني لنشاطك',
          );
        }
      }
      if (v.status === 'approved' && name !== v.nameAr) {
        // R1-D202: إعادة تسمية النشاط المدمج بعيدًا عن اسمه تكسر
        // مسار إعلانات الأهالي (يُبحث عنه بالاسم) — ممنوعة.
        if ((v.nameAr ?? '').trim() === MERGED_ADS_ACTIVITY_NAME) {
          const curCat = await this.cats.findOne({
            where: { id: v.categoryId },
          });
          if (curCat?.slug === 'classifieds') {
            throw new ConflictException(
              'اسم النشاط المدمج «الإعلانات المبوبة» ثابت — إعلانات الأهالي تُنشر تحته بهذا الاسم.',
            );
          }
        }
        await this.assertNoApprovedNameTwin(v.categoryId, name, id);
      }
      v.nameAr = name;
    }
    for (const key of ['description', 'hours', 'area', 'city'] as const) {
      if (b[key] !== undefined) {
        const text = asText(key, b[key]);
        // ADV5-GEO P2-13: an approved activity may not blank its
        // area/city (origin zone drives fee + nearest ranking) —
        // same rule as clearing its pin.
        if (
          (key === 'area' || key === 'city') &&
          v.status === 'approved' &&
          !text
        ) {
          throw new BadRequestException(
            'ماينفعش تفرّغ منطقة أو مدينة نشاط معتمد — اكتب المنطقة الصحيحة بدل المسح',
          );
        }
        (v as unknown as Record<string, unknown>)[key] = text;
      }
    }
    if (b.imageUrl !== undefined) {
      const img = asText('imageUrl', b.imageUrl);
      // Audit-api-edge H1: same public-image rule as products.
      if (!isSafePublicImageUrl(img)) {
        throw new BadRequestException(PUBLIC_IMAGE_URL_ERROR_AR);
      }
      (v as unknown as Record<string, unknown>).imageUrl = img;
    }
    if (b.phone !== undefined) {
      const phone = asText('phone', b.phone);
      if (phone) {
        // P2-6: أرضي (055…) للجهات الحكومية/الإخبارية، موبايل لغيرها.
        const cat = await this.cats.findOne({
          where: { id: v.categoryId },
        });
        const ph = normalizeVendorPhone(phone, cat?.slug);
        if (!ph) {
          throw new BadRequestException(
            'رقم الهاتف لازم يكون موبايل مصري (01 وبعده 9 أرقام) — والرقم الأرضي للجهات الحكومية/الإخبارية بس',
          );
        }
        v.phone = ph;
      } else {
        v.phone = phone;
      }
    }
    /* «فاتح دلوقتي» — مواعيد العمل والإجازة (الحد الأدنى من
     *  vendorops): التاجر (أو المالك) بيحفظ أيامه وساعاته ونطاق
     *  إجازته من تبويب «مواعيد العمل والإجازات» في لوحته. الغايب
     *  بيتساب زي ما هو؛ null الصريح بيمسح الحقل. نطاق الإجازة بعد
     *  الدمج مع المخزّن لازم يبقى كامل (الطرفين أو ولا طرف) — مفتاح
     *  واحد لوحده بيحتفظ بالطرف التاني المخزّن. رسالة التحقق عربية
     *  فبترجع زي ما هي (400). */
    if (
      b.workingDays !== undefined ||
      b.workingHours !== undefined ||
      b.closedFrom !== undefined ||
      b.closedUntil !== undefined ||
      b.closedReason !== undefined
    ) {
      let clean: ReturnType<typeof validateVendorClosedInput>;
      try {
        clean = validateVendorClosedInput({
          workingDays: b.workingDays,
          workingHours: b.workingHours,
          closedFrom: b.closedFrom,
          closedUntil: b.closedUntil,
          closedReason: b.closedReason,
        });
        assertWholeVacationRange(
          clean.closedFrom !== undefined
            ? clean.closedFrom
            : (v.closedFrom ?? null),
          clean.closedUntil !== undefined
            ? clean.closedUntil
            : (v.closedUntil ?? null),
        );
      } catch (e) {
        throw new BadRequestException((e as Error).message);
      }
      if (clean.workingDays !== undefined) v.workingDays = clean.workingDays;
      if (clean.workingHours !== undefined) v.workingHours = clean.workingHours;
      if (clean.closedFrom !== undefined) v.closedFrom = clean.closedFrom;
      if (clean.closedUntil !== undefined) v.closedUntil = clean.closedUntil;
      if (clean.closedReason !== undefined) v.closedReason = clean.closedReason;
    }
    /* R35 — place location (real GPS coordinates of the business).
     * lat/lng arrive together or not at all: both numbers (range-checked)
     * to set, both null to clear, both absent to leave untouched. One
     * without the other, a non-number, or an out-of-range value is 400.
     * The coordinates feed the vendor's Google Maps directions link, the
     * schematic-map pin, and the true-distance courier order — never a
     * demo pin: null means «no registered place location». */
    // GEO-EXTRA P2-2: old pin captured for the audit row below.
    let pinAudit: {
      oldLat: number | null;
      oldLng: number | null;
      newLat: number | null;
      newLng: number | null;
    } | null = null;
    if (b.lat !== undefined || b.lng !== undefined) {
      const asCoord = (key: string, val: unknown): number | null => {
        if (val === null) return null;
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          throw new BadRequestException(`قيمة «${key}» لازم تكون رقمًا`);
        }
        return val;
      };
      const lat = asCoord('lat', b.lat);
      const lng = asCoord('lng', b.lng);
      if ((lat === null) !== (lng === null)) {
        throw new BadRequestException('خط العرض وخط الطول لازم يتحددوا مع بعض');
      }
      if (lat !== null && (lat < -90 || lat > 90)) {
        throw new BadRequestException('خط العرض لازم يكون بين -90 و90');
      }
      if (lng !== null && (lng < -180 || lng > 180)) {
        throw new BadRequestException('خط الطول لازم يكون بين -180 و180');
      }
      // GEO-EXTRA P2-2: an APPROVED activity may not clear its pin
      // (location is mandatory at registration and feeds nearest
      // ordering / proximity fees / directions), and any pin must
      // stay inside the service-city plausibility radius — no
      // teleporting the shop to a busier city after approval.
      if (lat === null && v.status === 'approved') {
        throw new BadRequestException(
          'ماينفعش تمسح موقع نشاط معتمد — حدّد الموقع الصح على الخريطة بدل المسح',
        );
      }
      if (lat !== null && lng !== null && !isWithinServiceArea(lat, lng)) {
        throw new BadRequestException(
          'الموقع ده برّه نطاق مدينة الخدمة — حدّد دبوس النشاط في مكانه الحقيقي داخل ديرب نجم وقراها',
        );
      }
      if (lat !== null && lng !== null)
        this.assertVendorPinMatchesArea(v.area, lat, lng);
      pinAudit = {
        oldLat: v.lat != null ? Number(v.lat) : null,
        oldLng: v.lng != null ? Number(v.lng) : null,
        newLat: lat,
        newLng: lng,
      };
      v.lat = lat;
      v.lng = lng;
    }
    /* R45 (owner-options F1): the grants-tab category toggle was
     * local-only because no endpoint moved a vendor between sections.
     * An admin (DB role — never the vendor himself, and never via the
     * vendor's own PATCH body from another caller) may now move the
     * vendor: the target section must exist, and an approved vendor
     * keeps the no-approved-name-twin rule in the new section. */
    if (b.categoryId !== undefined) {
      try {
        await assertOwnerOrGrantedForVendor(this.ds, u, v.id, [
          'vendors.manage',
        ]);
      } catch {
        throw new ForbiddenException('تغيير قسم النشاط لمالك المنصة بس');
      }
      const catId = asText('categoryId', b.categoryId);
      if (!catId) throw new BadRequestException('اختر القسم الأول');
      if (catId !== v.categoryId) {
        // R55: a non-UUID categoryId must 404, never reach Postgres as a uuid cast and 500.
        if (!UUID_RE.test(catId))
          throw new NotFoundException('القسم غير موجود');
        const cat = await this.ds
          .getRepository(Category)
          .findOne({ where: { id: catId } });
        if (!cat) throw new NotFoundException('القسم غير موجود');
        // بوابات الأقسام: نقل نشاط لقسم معطّل مرفوض (يفعّله الأول).
        if (!isCategoryActive(cat))
          throw new BadRequestException(CATEGORY_DISABLED_MESSAGE_AR);
        if (v.status === 'approved') {
          await this.assertClassifiedsSingleActivity(catId, v.nameAr, id);
          await this.assertNoApprovedNameTwin(catId, v.nameAr, id);
        }
        await this.assertTransferToDirectorySectionClean(id, cat);
        v.categoryId = catId;
      }
    }
    /* قسم السيارات — النوع الفرعي (أحمد 2026-12-09): المالك بس
     * (نفس قاعدة تغيير القسم فوق — التاجر مبيغيّرش نوع نشاطه
     * بنفسه). قيمة غلط أو في قسم غير السيارات = 400. نقل قسم
     * للسيارات بلا نوع = 'used'؛ نقل قسم من السيارات لغيرها
     * بيمسح النوع (null). */
    if ((b as { carsKind?: unknown }).carsKind !== undefined) {
      try {
        await assertOwnerOrGrantedForVendor(this.ds, u, v.id, [
          'vendors.manage',
        ]);
      } catch {
        throw new ForbiddenException('تغيير نوع نشاط السيارات لمالك المنصة بس');
      }
      const kind = asText('carsKind', (b as { carsKind?: unknown }).carsKind);
      const cat = await this.ds
        .getRepository(Category)
        .findOne({ where: { id: v.categoryId } });
      if (kind === null) {
        v.carsKind = null;
      } else if (!isCarsKind(kind)) {
        throw new BadRequestException(
          'نوع نشاط السيارات لازم يكون: مستعملة أو جديدة أو تأجير أو ورشة',
        );
      } else if (cat?.slug !== 'cars') {
        throw new BadRequestException('نوع السيارات لقسم السيارات بس');
      } else {
        v.carsKind = kind;
      }
    } else if (b.categoryId !== undefined) {
      const cat = await this.ds
        .getRepository(Category)
        .findOne({ where: { id: v.categoryId } });
      if (cat?.slug === 'cars' && !v.carsKind) v.carsKind = 'used';
      if (cat?.slug !== 'cars') v.carsKind = null;
    }
    // ADV7 P1-N1: a reserved official name can never become live
    // by rename or section transfer. Final-state check on an
    // APPROVED row whose name or section actually changed:
    // outside government/news it is refused outright; inside them
    // only the platform owner (DB admin) may land it live — anyone
    // else (vendor owner/team, vendors.manage delegate) drops the
    // row back to pending re-approval instead of appearing as an
    // approved official body.
    let _reservedReapproval = false;
    if (
      v.status === 'approved' &&
      hasReservedOfficialName(v.nameAr) &&
      (v.nameAr !== _identityBefore.nameAr || v.categoryId !== _categoryBefore)
    ) {
      const finalCat = await this.cats.findOne({
        where: { id: v.categoryId },
      });
      if (!isOfficialTrustSlug(finalCat?.slug)) {
        throw new ConflictException(
          'الاسم ده اسم جهة رسمية — ماينفعش نشاط ياخده برّه قسم الخدمات الحكومية/الأخبار.',
        );
      }
      if (!isPlatformOwnerRow(_actorRow)) _reservedReapproval = true;
    }
    // P1-2: هوية جهة رسمية معتمدة اتغيّرت من غير المنصة => إعادة اعتماد.
    let _needsReapproval = false;
    if (!_isPlatformActor && v.status === 'approved') {
      const cat = await this.cats.findOne({ where: { id: v.categoryId } });
      if (isOfficialTrustSlug(cat?.slug)) {
        const now = {
          nameAr: v.nameAr,
          description: v.description ?? null,
          phone: v.phone ?? null,
          area: v.area ?? null,
          city: v.city ?? null,
          imageUrl: (v as unknown as Record<string, unknown>).imageUrl ?? null,
          lat: v.lat ?? null,
          lng: v.lng ?? null,
        };
        _needsReapproval = (Object.keys(now) as (keyof typeof now)[]).some(
          (k) => now[k] !== _identityBefore[k],
        );
        if (_needsReapproval) v.status = 'pending';
      }
    }
    if (_reservedReapproval) {
      _needsReapproval = true;
      v.status = 'pending';
    }
    const saved = await this.vendors.save(v);
    await this.audit.save(
      this.audit.create({
        actorId: u.id,
        action: _needsReapproval
          ? 'vendor.identity_reapproval_required'
          : 'vendor.profile_updated',
        resourceType: 'vendor',
        resourceId: id,
        // GEO-EXTRA P2-2 + news-events-extra: pin moves and identity
        // before-state/reapproval are both auditable.
        details: pinAudit
          ? {
              nameAr: saved.nameAr,
              before: _identityBefore,
              reapprovalRequired: _needsReapproval,
              pin: pinAudit,
            }
          : {
              nameAr: saved.nameAr,
              before: _identityBefore,
              reapprovalRequired: _needsReapproval,
            },
      }),
    );
    if (_needsReapproval) {
      await this.notifyAdmins(
        'vendor',
        'جهة حكومية/إخبارية غيّرت بياناتها — إعادة اعتماد',
        `«${saved.nameAr}» غيّرت بيانات هويتها ورجعت لانتظار إعادة الاعتماد قبل ما تظهر تاني.`,
        { vendorId: id },
      );
    }
    return this.getVendor(id, u);
  }

  /** إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
   *  إجراء الإغلاق الطارئ المستقل: التاجر (أو المالك) يحدد فترة
   *  إغلاق (من/إلى + سبب) من لوحته — نفس حقول PATCH لكن كإجراء
   *  مستقل بتدقيق خاص ('vendor.emergency_closure_set' عند التحديد،
   *  'vendor.emergency_closure_cleared' عند المسح)، عشان قايمة
   *  المواعيد المتأثرة (GET /bookings/affected) تتفتح بعدها من
   *  الواجهة. الإغلاق نفسه بيمنع الحجز/الطلب الجديد على الخادم
   *  (createBooking / createServiceBooking / createOrder) من لحظة
   *  حفظه. المسح: التلاتة null مع بعض. */
  async setEmergencyClosure(
    id: string,
    u: AuthedUser,
    b: { closedFrom?: unknown; closedUntil?: unknown; closedReason?: unknown },
  ) {
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (v.ownerId !== u.id) {
      const me = await this.users.findOne({ where: { id: u.id } });
      if (
        (!me || me.role !== 'admin') &&
        !(await this.teamHasProductPerm(u.id, v.id, 'vendors.update_own'))
      ) {
        throw new ForbiddenException('النشاط ده مش بتاعك');
      }
    }
    // تجميد النشاط: كتابة جانب تاجر (ملف/إغلاق/تجهيز) — قراءة فقط
    // للتاجر وفريقه وقت التجميد؛ مالك المنصة مستثنى.
    if (isActivityFrozen(v)) {
      const actor = await this.users.findOne({ where: { id: u.id } });
      assertActivityNotFrozen(v, actor?.role === 'admin');
    }
    let clean: ReturnType<typeof validateVendorClosedInput>;
    try {
      clean = validateVendorClosedInput({
        closedFrom: b.closedFrom,
        closedUntil: b.closedUntil,
        closedReason: b.closedReason,
      });
      assertWholeVacationRange(
        clean.closedFrom !== undefined
          ? clean.closedFrom
          : (v.closedFrom ?? null),
        clean.closedUntil !== undefined
          ? clean.closedUntil
          : (v.closedUntil ?? null),
      );
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    if (
      clean.closedFrom === undefined &&
      clean.closedUntil === undefined &&
      clean.closedReason === undefined
    ) {
      throw new BadRequestException(
        'مفيش حاجة تتعدّل — ابعت تاريخ بداية الإجازة ونهايتها وسببها (أو فاضي للإلغاء)',
      );
    }
    const hadClosure = !!(v.closedFrom && v.closedUntil);
    if (clean.closedFrom !== undefined) v.closedFrom = clean.closedFrom;
    if (clean.closedUntil !== undefined) v.closedUntil = clean.closedUntil;
    if (clean.closedReason !== undefined) v.closedReason = clean.closedReason;
    const saved = await this.vendors.save(v);
    const cleared = !(saved.closedFrom && saved.closedUntil);
    await this.audit.save(
      this.audit.create({
        actorId: u.id,
        action: cleared
          ? 'vendor.emergency_closure_cleared'
          : 'vendor.emergency_closure_set',
        resourceType: 'vendor',
        resourceId: id,
        details: {
          closedFrom: saved.closedFrom,
          closedUntil: saved.closedUntil,
          closedReason: saved.closedReason,
          hadClosure,
        },
      }),
    );
    return this.getVendor(id, u);
  }

  /** بطاقة مهمة المندوب (أحمد 2026-12-08 §3): التاجر يحدد وقت
   *  التجهيز الافتراضي لطلباته (prepMinutes 0–480) ونافذة الاستلام
   *  بعد الجاهزية (pickupWindowMinutes 5–240) — يظهرا على بطاقة
   *  المهمة ويمنعا «تم الاستلام» قبل الجاهزية. التاجر نفسه أو
   *  المالك؛ قيمة غير صالحة = 400. الطلبات القائمة لا تتأثر (لقطة
   *  الجاهزية تُؤخذ عند إنشاء المهمة)، والمهام المقبولة لا تتغير
   *  جاهزيتها. */
  async setVendorPrep(
    id: string,
    u: AuthedUser,
    b: { prepMinutes?: unknown; pickupWindowMinutes?: unknown },
  ) {
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (v.ownerId !== u.id) {
      const me = await this.users.findOne({ where: { id: u.id } });
      if (
        (!me || me.role !== 'admin') &&
        !(await this.teamHasProductPerm(u.id, v.id, 'vendors.update_own'))
      ) {
        throw new ForbiddenException('النشاط ده مش بتاعك');
      }
    }
    // تجميد النشاط: كتابة جانب تاجر (ملف/إغلاق/تجهيز) — قراءة فقط
    // للتاجر وفريقه وقت التجميد؛ مالك المنصة مستثنى.
    if (isActivityFrozen(v)) {
      const actor = await this.users.findOne({ where: { id: u.id } });
      assertActivityNotFrozen(v, actor?.role === 'admin');
    }
    const asInt = (
      key: string,
      val: unknown,
      min: number,
      max: number,
    ): number | null => {
      if (val === undefined) return null;
      if (
        typeof val !== 'number' ||
        !Number.isInteger(val) ||
        val < min ||
        val > max
      ) {
        throw new BadRequestException(
          `قيمة «${key}» لازم تكون عددًا صحيحًا بين ${min} و${max}`,
        );
      }
      return val;
    };
    const pm = asInt('prepMinutes', b?.prepMinutes, 0, 480);
    const pw = asInt('pickupWindowMinutes', b?.pickupWindowMinutes, 5, 240);
    if (pm === null && pw === null)
      throw new BadRequestException('مفيش حاجة تتعدّل');
    if (pm !== null) v.prepMinutes = pm;
    if (pw !== null) v.pickupWindowMinutes = pw;
    const saved = await this.vendors.save(v);
    await this.audit.save(
      this.audit.create({
        actorId: u.id,
        action: 'vendor.prep_updated',
        resourceType: 'vendor',
        resourceId: id,
        details: {
          prepMinutes: saved.prepMinutes,
          pickupWindowMinutes: saved.pickupWindowMinutes,
        },
      }),
    );
    return this.getVendor(id, u);
  }
  /** Fix round 14 (notes 1 + 21) — the vendor's FULL payment details
   *  for the payment-details screen: EVERY registered method with its
   *  value (wallet number per provider, InstaPay, bank account), not
   *  just method names and not just the phone-derived Vodafone default
   *  (that default only fills in when the vendor registered nothing —
   *  see createVendor). `paymentMethods` keeps the name list for
   *  callers that only need it; `details` carries one {method, label,
   *  value} per registered method (cash on delivery has no value and
   *  is not listed there).
   *  R35 — full values ONLY to the vendor's owner, the platform owner,
   *  or a customer with a live order/booking with this vendor. Every
   *  other authenticated caller gets the method NAMES only (values
   *  empty) — the old JWT-only check let any signed-in user read any
   *  vendor's bank/wallet/InstaPay numbers. */
  async getVendorPaymentMethods(vendorId: string, requester?: AuthedUser) {
    const v = await this.getVendorRaw(vendorId);
    const d: PaymentDetails = v.paymentDetails ?? {};
    // R63 — the offered list honours the vendor's explicit enabled
    // list (NULL = legacy derive); values stay behind canSeeVendorFull.
    // N4 (fix-s4-n1) — fullVendorIdsFor is computed ONCE and shared by
    // both checks below (it used to run twice per call).
    const cardGatewayActive = await cardGatewayEffectivelyActive(
      this.ds.getRepository(AppConfig),
    );
    const methods = availablePaymentMethods(
      d,
      v.enabledPaymentMethods,
      cardGatewayActive,
    );
    const fullIds = await this.fullVendorIdsFor(requester);
    if (!(await this.canSeeVendorFull(v, requester, fullIds))) {
      return {
        vendorId: v.id,
        vendorName: v.nameAr,
        paymentMethods: methods,
        paymentDetails: {},
        details: [],
        ...(cardGatewayActive ? { cardPaymentAvailable: true } : {}),
      };
    }
    // S4b (privacy) — wallet/InstaPay holder names are for the vendor
    // himself and the platform owner only. A live customer (an order/
    // booking with this vendor) sees the numbers — he pays to them —
    // plus the bank name + BANK holder name (فكرة 3، أحمد 2026-12-10).
    // canSeeVendorFull is true for him, so strip the private name
    // fields from his copy of the details.
    const namesVisible = await this.seesVendorPrivate(v, requester, fullIds);
    let visible: PaymentDetails = namesVisible ? d : stripPaymentDetailNames(d);
    if (!namesVisible) {
      // Finance audit #9 + بند 5: disabled methods' stored numbers
      // never leave in the raw paymentDetails object either — نفس
      // دالة enrichVendor الموحدة.
      visible = filterPaymentDetailsToEnabled(visible, v.enabledPaymentMethods);
    }
    return {
      vendorId: v.id,
      vendorName: v.nameAr,
      paymentMethods: methods,
      paymentDetails: visible,
      // R63 — the vendor's own full read additionally returns the
      // explicit enabled list (null = legacy) for the vendor tab /
      // owner modal prefill.
      enabledPaymentMethods: v.enabledPaymentMethods ?? null,
      ...(cardGatewayActive ? { cardPaymentAvailable: true } : {}),
      details: methods
        .filter((m) => m !== 'cash_on_delivery')
        .map((m) => paymentDetailForMethod(m, visible, v.enabledPaymentMethods))
        .filter((x): x is NonNullable<typeof x> => !!x),
    };
  }
  /** Approve / reject / suspend a vendor (owner-only).
   *  Fix round 5, H6 — the approval path is where the requester link
   *  is made or repaired: `ownerId` (optional, only honoured on
   *  approval) re-points the business to its TRUE requester. The old
   *  flow trusted the vendor row as-is, so a row created under any
   *  other account (stale session, demo account, a wrong row approved
   *  from the list) stayed owned by that account after approval: the
   *  real requester's home kept showing «قيد مراجعة مالك المنصة»,
   *  the business card named the wrong owner, and the sponsored-ad
   *  form refused him («انضم كصاحب نشاط أولًا») because his account
   *  owned no approved business. Re-pointing also repairs the roles:
   *  the previous owner is demoted back to customer when this was his
   *  only business, and the new owner is promoted to vendor.
   *  Approval always leaves the business ACTIVE (status 'approved'
   *  ⇔ active: true on every vendor object); the activation toggle
   *  persists through PATCH /vendors/:id/active (see setVendorActive).
   *  Returns the enriched vendor (ownerId + ownerName + active). */
  async setVendorStatus(
    id: string,
    status: Vendor['status'],
    adminId?: string,
    ownerId?: string,
    categoryId?: string,
    // Fix round 34 (R34) — approve-path only, both default off:
    // skipEnrich: skip the final summaryFor + enrichVendor (the caller
    // re-reads the vendor itself after the terms land — see
    // approveVendorJoin); skipEnsureTerms: skip the G1 auto-terms
    // materialisation (ensureTermsForVendor) because the caller is
    // about to set explicit terms, which create the subscription row
    // directly. Standalone callers (status toggle, reactivate, bulk
    // approve) pass neither, so their behaviour is unchanged.
    opts?: {
      skipEnrich?: boolean;
      skipEnsureTerms?: boolean;
      suppressApprovalNotification?: boolean;
      sid?: string | null;
    },
  ) {
    // R35 (S7-D4) — approving/suspending a vendor is Ahmed-alone: the
    // DB role must be admin (route guard alone is not the check). Every
    // caller passes the owner's id (controller, approveVendorJoin,
    // grant/revoke, setVendorActive).
    await this.assertOwnerById(adminId, 'vendors.approve', 'vendors.manage');
    // Tier-1 step-up (auth/stepup-coverage): status flip IS vendor
    // approval/suspension — every caller must carry the actor sid;
    // a missing sid fails closed, never skips the gate.
    await assertStepUpFor(this.ds, adminId as string, opts?.sid ?? null);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    // (approve/suspend/reject own activity, or repoint it to himself).
    if (adminId) {
      await assertNotSelfDealing(
        this.ds,
        { id: adminId } as AuthedUser,
        v.ownerId,
      );
      if (ownerId)
        await assertNotSelfDealing(
          this.ds,
          { id: adminId } as AuthedUser,
          ownerId,
        );
    }
    // حماية التسلسل: موظف ممنوح vendors.approve/manage لا يوقف
    // ولا يرفض نشاط مديره (الحذف كان محميًا والحالة لا).
    if (
      adminId &&
      status !== 'approved' &&
      (await isManagerOf(this.ds, adminId, v.ownerId))
    ) {
      throw new ForbiddenException(
        'ممنوع توقف أو ترفض نشاط مديرك — حماية التسلسل',
      );
    }
    const prevStatus = v.status;
    // R1-D202: اعتماد جديد/إعادة تفعيل لنشاط مبوبة غير المدمج
    // مرفوض قبل أي نقل قسم/مالك — المعلّق يفضل معلّقًا بلا تغيير.
    // المعتمد أصلًا (قديم) لا يُكسر بإعادة اعتماد صورية.
    if (status === 'approved' && prevStatus !== 'approved') {
      await this.assertClassifiedsSingleActivity(
        categoryId ?? v.categoryId,
        v.nameAr,
        id,
      );
    }
    // بوابات الأقسام: اعتماد جديد (أو نقل لقسم جديد مع الاعتماد) في
    // قسم معطّل مرفوض قبل أي نقل/حفظ — إعادة اعتماد صورية لمعتمد
    // أصلًا لا تُكسر (بوابة البيع/الحجز تقفل قسمه المعطّل أصلًا).
    if (
      status === 'approved' &&
      (prevStatus !== 'approved' || (categoryId && categoryId !== v.categoryId))
    ) {
      await this.assertCategoryActiveById(categoryId ?? v.categoryId);
    }
    // Fix round 15 (R-31a): the owner's publishing-section choice may
    // ride along with the status call (the two-step approve flow is
    // PATCH status + PATCH terms). Apply it FIRST so the G1 auto-terms
    // below — and every read after this call — use the CHOSEN section.
    // Unknown category: 404, never a silent keep of the old section.
    if (categoryId && categoryId !== v.categoryId) {
      // R55: a non-UUID categoryId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(categoryId))
        throw new NotFoundException('القسم غير موجود');
      const cat = await this.cats.findOne({ where: { id: categoryId } });
      if (!cat) throw new NotFoundException('القسم غير موجود');
      await this.assertTransferToDirectorySectionClean(id, cat);
      const prevCategoryId = v.categoryId;
      v.categoryId = categoryId;
      await this.audit.save(
        this.audit.create({
          actorId: adminId ?? undefined,
          action: 'vendor.category_changed',
          resourceType: 'vendor',
          resourceId: id,
          details: {
            nameAr: v.nameAr,
            fromCategoryId: prevCategoryId,
            toCategoryId: categoryId,
          },
        }),
      );
    }
    if (status === 'approved' && ownerId && ownerId !== v.ownerId) {
      // R55: a non-UUID ownerId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(ownerId))
        throw new NotFoundException('حساب صاحب النشاط غير موجود');
      const requester = await this.users.findOne({ where: { id: ownerId } });
      if (!requester) throw new NotFoundException('حساب صاحب النشاط غير موجود');
      const previousOwnerId = v.ownerId;
      v.ownerId = ownerId;
      await this.audit.save(
        this.audit.create({
          actorId: adminId ?? undefined,
          action: 'vendor.owner_repointed',
          resourceType: 'vendor',
          resourceId: id,
          details: {
            nameAr: v.nameAr,
            fromOwnerId: previousOwnerId,
            toOwnerId: ownerId,
          },
        }),
      );
      // The previous owner was promoted by this business alone — undo
      // it once the row is saved (the count below must see the new
      // ownerId on this vendor, or it would count this row itself).
      (v as Vendor & { __prevOwnerId?: string }).__prevOwnerId =
        previousOwnerId;
    }
    // R43 — the approval flip is the gate where a pending twin becomes
    // a harmful APPROVED twin (approve flow, activation toggle, generic
    // status endpoint, extra-section re-approval). The category/owner
    // re-points above already landed on `v`, so the check reads the
    // row's final identity. First approved wins; the second 409s.
    if (status === 'approved') {
      await this.assertNoApprovedNameTwin(v.categoryId, v.nameAr, id);
      await this.assertReservedOfficialApproval(
        v.categoryId,
        v.nameAr,
        adminId,
      );
    }
    // Fix round 6, I2 — the toggle intent lives on the row: an explicit
    // owner suspension (toggle OFF, or the status endpoint) marks it, so
    // payment-driven reactivation (mark-cash-paid / grace / reactivate)
    // can no longer flip the toggle back on. Any approval clears it.
    v.manuallySuspended = status === 'suspended';
    v.status = status;
    const saved = await this.vendors.save(v);
    // Team-extra P1-3: an owner re-point must not carry the previous
    // owner's team authority into the new owner's activity. In one
    // transaction (vendor row locked first, same order as
    // invitation acceptance): team members are deactivated (the new
    // owner reactivates/re-grants explicitly), emergency
    // delegations cleared, pending invitations cancelled,
    // vendor/employee option toggles deleted, and platform staff
    // scoped to this vendor lose the scoped role entirely (clearing
    // scope alone would un-confine the role platform-wide).
    const repointPrevOwnerId = (v as Vendor & { __prevOwnerId?: string })
      .__prevOwnerId;
    if (repointPrevOwnerId) {
      const frozen = await this.ds.transaction(async (tx) => {
        await tx.findOne(Vendor, {
          where: { id },
          lock: { mode: 'pessimistic_write' },
        });
        const members = await tx.find(VendorTeamMember, {
          where: { vendorId: id },
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
        for (const m of members) {
          m.status = 'inactive';
          m.emergencyDelegation = null;
          await tx.save(m);
        }
        const invites = await tx.find(VendorTeamInvitation, {
          where: { vendorId: id, status: 'pending' },
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
        for (const inv of invites) {
          inv.status = 'cancelled';
          inv.respondedAt = new Date();
          await tx.save(inv);
        }
        const toggles = await tx.delete(OptionToggle, { vendorId: id });
        const scoped = await tx.find(User, {
          where: { scopeVendorId: id },
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });
        for (const u of scoped) {
          u.customRoleId = null;
          u.scopeVendorId = null;
          u.customRoleExpiresAt = null;
          await tx.save(u);
        }
        const company = await tx.findOne(DeliveryCompany, {
          where: { vendorId: id },
        });
        if (company && company.ownerUserId !== v.ownerId) {
          company.ownerUserId = v.ownerId;
          await tx.save(company);
        }
        await tx.save(
          tx.create(AuditLog, {
            actorId: adminId ?? undefined,
            action: 'vendor.owner_repointed_team_frozen',
            resourceType: 'vendor',
            resourceId: id,
            details: {
              nameAr: v.nameAr,
              fromOwnerId: repointPrevOwnerId,
              toOwnerId: v.ownerId,
              membersDeactivated: members.length,
              invitationsCancelled: invites.length,
              optionTogglesDeleted: toggles.affected ?? 0,
              scopedStaffRolesCleared: scoped.length,
            },
          }),
        );
        return {
          memberUserIds: members.map((m) => m.userId),
          counts: {
            members: members.length,
            invites: invites.length,
            scoped: scoped.length,
          },
        };
      });
      // Notify the new owner (he must re-grant explicitly) and the
      // deactivated members; best-effort, transfer already landed.
      try {
        await this.notify(
          v.ownerId,
          'vendor',
          'اتنقل النشاط لحسابك',
          `بقى نشاط «${v.nameAr}» بتاعك. فريق صاحب النشاط السابق اتوقّف ودعواته المعلّقة اتلغت — فعّل أو ادعُ فريقك بنفسك وامنح الصلاحيات من جديد.`,
          { vendorId: id, senderName: 'مالك المنصة' },
        );
        for (const uid of frozen.memberUserIds) {
          if (uid === v.ownerId) continue;
          await this.notify(
            uid,
            'team',
            'اتوقّفت عضويتك في فريق نشاط',
            `اتنقل نشاط «${v.nameAr}» لصاحب جديد، فعضويتك في فريقه اتوقّفت لحد ما صاحب النشاط الحالي يفعّلها أو يدعوك من جديد.`,
            { vendorId: id, merchantName: v.nameAr, senderName: v.nameAr },
          );
        }
      } catch {
        /* notification best-effort */
      }
    }
    if ((v as Vendor & { __prevOwnerId?: string }).__prevOwnerId) {
      const previousOwnerId = (v as Vendor & { __prevOwnerId?: string })
        .__prevOwnerId!;
      const prev = await this.users.findOne({ where: { id: previousOwnerId } });
      if (prev && prev.role === 'vendor' && !prev.customRoleId) {
        const remaining = await this.vendors.count({
          where: { ownerId: previousOwnerId },
        });
        if (remaining === 0) {
          prev.role = 'customer';
          await this.users.save(prev);
        }
      }
    }
    // D3: re-approving a suspended vendor also clears the subscription
    // suspension — the store must not stay ordering-blocked through a
    // stale subscription flag (the dedicated endpoint is
    // POST /subscriptions/vendor/:id/reactivate).
    if (status === 'approved') {
      const sub = await this.subs.findOne({
        where: { vendorId: id },
        order: { createdAt: 'DESC' },
      });
      if (sub && ['suspended', 'past_due', 'grace'].includes(sub.status)) {
        sub.status = 'active';
        sub.graceUntil = null;
        await this.subs.save(sub);
      }
      // G1 — an approved vendor without ANY subscription terms gets his
      // category-tier terms now (startsAt = vendor creation date — R44:
      // a seed vendor's startsAt is clamped to 2026-12-01 instead, so
      // the join-requests list and business management never show a
      // 0/null amount for an approved business. Owner-set terms
      // (setVendorTerms, step 2) update this row in place afterwards.
      // Fix round 34 (R34) — skipped when the caller passes
      // skipEnsureTerms (approveVendorJoin with explicit terms): the
      // row would be INSERTed here and immediately UPDATEd in place
      // by setVendorTerms, so setVendorTerms creates it directly
      // instead (with the G1 row's dates — see setVendorTerms).
      if (!opts?.skipEnsureTerms) await this.people.ensureTermsForVendor(id);
    }
    // Approval promotes the owner from customer to vendor (so he gains
    // products.create/update/delete + vendors.update_own for HIS business
    // only — the service still checks ownerId on every write). Never
    // demote an admin and never touch a user with a custom role.
    if (status === 'approved') {
      const owner = await this.users.findOne({ where: { id: v.ownerId } });
      if (owner && owner.role === 'customer' && !owner.customRoleId) {
        owner.role = 'vendor';
        await this.users.save(owner);
        await this.audit.save(
          this.audit.create({
            actorId: adminId ?? undefined,
            action: 'user.promoted_to_vendor',
            resourceType: 'user',
            resourceId: owner.id,
            details: { vendorId: id, nameAr: v.nameAr },
          }),
        );
      }
    }
    await this.audit.save(
      this.audit.create({
        actorId: adminId ?? undefined,
        action: `vendor.${status}`,
        resourceType: 'vendor',
        resourceId: id,
        details: { nameAr: v.nameAr },
      }),
    );
    // R4-D408 — اعتماد 0/0 إشعار واحد بس («تم الموافقة على كونك
    // تاجر» من beginVendorActivation): نسخة قبول الانضمام هنا
    // ونسخة الشروط في setVendorTerms متداخلتان معه فتُكتم في
    // مسار الاعتماد صفر/صفر، وصفر رسوم = صفر إشعار دفع أصلًا.
    // R4-D416: الاعتماد المستقل بيتبعه beginVendorActivation
    // بإشعاره — قبول الانضمام متداخل فوقه في كل الحالات.
    const suppressApprovalNotification =
      !!opts?.suppressApprovalNotification ||
      (prevStatus === 'pending' && status === 'approved' && !opts?.skipEnrich);
    if (!suppressApprovalNotification)
      await this.notify(
        v.ownerId,
        'vendor',
        status === 'approved'
          ? 'تم قبول طلب انضمام نشاطك'
          : 'تحديث على طلب انضمام نشاطك',
        status === 'approved'
          ? `تمت الموافقة على نشاط «${v.nameAr}» — حدّد المالك شروط الاشتراك والعمولة`
          : `حالة طلب انضمام نشاط «${v.nameAr}» أصبحت: ${statusAr(status)}`,
        // F3 — a vendor's OWN approval notification carries NO action
        // metadata (no actionKind): the approve/reject actions belong to
        // the owner's bell only. The read path also strips them for
        // non-owners; this keeps them out of the stored row too.
        { vendorId: id, senderName: 'مالك المنصة' },
      );
    // Fix round 34 (R34) — skipEnrich: the approve path re-reads the
    // vendor after the terms land (R30/N5), so this intermediate
    // summary + enrich is pure waste there. Return the saved row —
    // the approve caller only needs ownerId off it.
    if (opts?.skipEnrich) return saved;
    // اعتماد مستقل (PATCH status من pending): نفس تدفق التفعيل —
    // الشروط من الملخص بعد ensureTerms، وبلا صلاحيات قبل الإكمال.
    if (prevStatus === 'pending' && status === 'approved') {
      const sum = await this.summaryFor(id);
      await this.people.beginVendorActivation(
        id,
        {
          amountMonthly: Number(sum?.amountMonthly ?? 0),
          commissionPercent: Number(sum?.commissionPercent ?? 0),
          revenueModel: sum?.revenueModel ?? 'subscription',
        },
        { actorId: adminId },
      );
      const fresh = await this.vendors.findOne({ where: { id } });
      return this.enrichVendorRow(
        fresh ?? saved,
        true,
        await this.summaryFor(id),
      );
    }
    return this.enrichVendorRow(saved, true, await this.summaryFor(id));
  }

  /** R1-T02 — تحقق شروط الاعتماد/الإنشاء قبل أي كتابة: الاعتماد
   *  كان بيقلب الحالة approved ويرقّي صاحب النشاط الأول، وبعدين
   *  setVendorTerms يرفض مبلغًا سالبًا/عمولة سالبة/باقة غير
   *  موجودة — فيرجع خطأ للمالك والنشاط معتمد ومفعّل بصلاحيات
   *  كاملة بلا أي شروط (تجاوز كامل لنماذج الإيراد). نفس العيب
   *  في إنشاء المالك المباشر. التحقق هنا قبل قلب الحالة/الإنشاء:
   *  مبلغ/عمولة في النطاق، باقة موجودة، نموذج/تجربة صالحان،
   *  و«عمولة بس» بلا شروط اشتراك. */
  private async assertValidTermsInput(dto: {
    amountMonthly?: number;
    commissionPercent?: number;
    planId?: string;
    revenueModel?: string;
    activationMode?: string;
    trialDays?: number;
  }): Promise<void> {
    if (dto.amountMonthly !== undefined) {
      if (!Number.isFinite(dto.amountMonthly) || dto.amountMonthly < 0) {
        throw new BadRequestException(
          'قيمة الاشتراك الشهري لازم تكون رقم صفر أو أكتر',
        );
      }
      assertMoneyCap(dto.amountMonthly, 'الاشتراك الشهري');
    }
    if (
      dto.commissionPercent !== undefined &&
      (!Number.isFinite(dto.commissionPercent) ||
        dto.commissionPercent < 0 ||
        dto.commissionPercent > 100)
    ) {
      throw new BadRequestException('نسبة العمولة لازم تكون من 0 لـ100');
    }
    if (dto.revenueModel !== undefined && !isRevenueModel(dto.revenueModel)) {
      throw new BadRequestException(
        'نموذج الإيراد لازم يكون واحد من: اشتراك بس، أو عمولة بس، أو الاتنين',
      );
    }
    if (
      dto.activationMode !== undefined &&
      !['terms', 'trial'].includes(dto.activationMode)
    ) {
      throw new BadRequestException(
        'طريقة التفعيل لازم تكون بالشروط أو فترة تجربة',
      );
    }
    if (
      dto.activationMode === 'trial' &&
      (!Number.isInteger(Number(dto.trialDays)) ||
        Number(dto.trialDays) < 1 ||
        Number(dto.trialDays) > 365)
    ) {
      throw new BadRequestException(
        'عدد أيام فترة التجربة لازم يكون رقم صحيح من 1 لـ365',
      );
    }
    if (
      dto.revenueModel === 'commission' &&
      (dto.amountMonthly !== undefined || dto.planId)
    ) {
      throw new BadRequestException(
        'نموذج «عمولة بس» لا يقبل أي شروط اشتراك (لا مبلغ شهري ولا باقة) — حدّث الصفحة وحاول مرة أخرى',
      );
    }
    if (dto.planId) {
      if (!UUID_RE.test(dto.planId))
        throw new NotFoundException('الباقة غير موجودة');
      const plan = await this.plans.findOne({ where: { id: dto.planId } });
      if (!plan) throw new NotFoundException('الباقة غير موجودة');
    }
  }

  /** H6 — ONE-CALL join approval (owner-only). Approves the pending
   *  vendor, optionally re-points it to its true requester, and sets
   *  the subscription + commission terms in the same call — so the
   *  frontend never has to run the old two-step flow (PATCH status,
   *  then PATCH terms) and cannot approve a row while losing the
   *  requester link. After this call, and only after it:
   *  - vendor.ownerId === the requester's user id (or the ownerId
   *    passed in, when the row was created under another account),
   *  - vendor.status === 'approved' and vendor.active === true,
   *  - the requester's role is 'vendor' (see GET /auth/me — the
   *    vendor home must read vendorId + role from there, NOT from
   *    the local join-request mirror, which is what kept showing
   *    «قيد مراجعة مالك المنصة» after approval),
   *  - the vendor can create a paid ad (POST /ads with paidAmount)
   *    because vendorOrAdmin matches on ownerId.
   *  Response: { vendor (enriched: ownerId, ownerName, active,
   *  subscriptionAmount, subscriptionStanding, ...), owner: {id,
   *  fullName, email, phone, role}, subscription, plan, approved: true }.
   *  404 when the vendor (or a passed ownerId) does not exist; 409
   *  when the vendor is not pending (already decided). */
  async approveVendorJoin(
    id: string,
    dto: VendorApproveDto,
    admin: AuthedUser,
  ) {
    // R35 (S7-D4) — see setVendorStatus. Phase1A.2: scoped holder
    // only on his scoped vendor.
    await assertOwnerOrGrantedForVendor(this.ds, admin, id, [
      'vendors.approve',
      'vendors.manage',
    ]);
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Self-dealing (roles audit 2026-12-15): a delegated holder may
    // never decide his OWN activity's money/status — owner exempt.
    // Checked BEFORE the recruiter/category/cars pre-mutations below,
    // so a refused self-approval leaves the pending row untouched.
    await assertNotSelfDealing(this.ds, admin, v.ownerId);
    if (dto.ownerId) await assertNotSelfDealing(this.ds, admin, dto.ownerId);
    if (v.status !== 'pending') {
      throw new ConflictException(
        `طلب انضمام النشاط حالته دلوقتي «${v.status}» أصلًا`,
      );
    }
    // أحمد 2026-12-09 (قسم واحد لكل تاجر): لا اعتماد متعدد الأقسام
    // — التاجر قسم واحد بس، وصفوف الإخوة (siblings) من N46 اتلغت.
    // أي categoryIds غير فاضٍ يترفض 400 صراحةً (مش يُمسح في صمت).
    if (dto.categoryIds && dto.categoryIds.length) {
      throw new BadRequestException(
        'التاجر قسم واحد بس — اختر قسم نشر واحد عند القبول',
      );
    }
    // R1-T02: كل الشروط تتحقق قبل أي كتابة (جالب/قسم/حالة) —
    // رفض الاعتماد لازم يسيب الطلب pending كما هو.
    await this.assertValidTermsInput(dto);
    if (dto.categoryId && !UUID_RE.test(dto.categoryId))
      throw new NotFoundException('القسم غير موجود');
    if (dto.ownerId && !UUID_RE.test(dto.ownerId))
      throw new NotFoundException('حساب صاحب النشاط غير موجود');
    // R1-D202: قبل أي تعديل (جالب/قسم) — اعتماد مبوبة غير المدمج مرفوض.
    await this.assertClassifiedsSingleActivity(
      dto.categoryId ?? v.categoryId,
      v.nameAr,
      id,
    );
    // adv5-sections P1-3: approving INTO government/news with
    // products/resources already attached is refused before any
    // write (recruiter/category), leaving the request pending.
    if (dto.categoryId && dto.categoryId !== v.categoryId) {
      const targetCat = await this.cats.findOne({
        where: { id: dto.categoryId },
      });
      if (targetCat)
        await this.assertTransferToDirectorySectionClean(id, targetCat);
    }
    // بوابات الأقسام: لا اعتماد انضمام في قسم معطّل (القسم النهائي
    // بعد اختيار المالك) — قبل أي نقل قسم أو قلب حالة.
    await this.assertCategoryActiveById(dto.categoryId ?? v.categoryId);
    // عمولة الموظف على التجار اللي جابهم (Ahmed 2026-12-08 19:01) —
    // الموظف المختار عند الاعتماد يُسجَّل على التاجر قبل قلب الحالة،
    // فيبقى مع الصف مهما حصل بعدها. غيابه = «مباشر» (NULL).
    const recruiter = await this.resolveRecruiterOrThrow(
      dto.recruitedByEmployeeId,
    );
    // Self-dealing: never assign YOURSELF as the recruiter (commission).
    if (recruiter) await assertNotSelfDealing(this.ds, admin, recruiter.userId);
    if (recruiter || dto.recruitedByEmployeeId === null) {
      const prevRecruiterId = v.recruitedByEmployeeId ?? null;
      v.recruitedByEmployeeId = recruiter ? recruiter.id : null;
      await this.vendors.save(v);
      await recordRecruiterChange(
        this.ds,
        id,
        v.recruitedByEmployeeId,
        admin.id,
      );
      await this.audit.save(
        this.audit.create({
          actorId: admin.id,
          action: 'vendor.recruiter_set',
          resourceType: 'vendor',
          resourceId: id,
          details: {
            nameAr: v.nameAr,
            fromEmployeeId: prevRecruiterId,
            toEmployeeId: v.recruitedByEmployeeId,
          },
        }),
      );
    }
    // Fix round 15 (R-31a) — the owner's publishing-section choice is
    // applied BEFORE the status flip: setVendorStatus builds the G1
    // auto-terms from the vendor's category, so applying the section
    // after approval would leave the terms (and the plan) bound to the
    // section the merchant REQUESTED. Unknown category: 404.
    // Fix round 34 (R34) — remember the fetched category: the tier
    // check below reuses it instead of a second category read.
    let changedCat: Category | null = null;
    if (dto.categoryId && dto.categoryId !== v.categoryId) {
      const cat = await this.cats.findOne({ where: { id: dto.categoryId } });
      if (!cat) throw new NotFoundException('القسم غير موجود');
      changedCat = cat;
      const prevCategoryId = v.categoryId;
      v.categoryId = dto.categoryId;
      await this.vendors.save(v);
      await this.audit.save(
        this.audit.create({
          actorId: admin.id,
          action: 'vendor.category_changed',
          resourceType: 'vendor',
          resourceId: id,
          details: {
            nameAr: v.nameAr,
            fromCategoryId: prevCategoryId,
            toCategoryId: dto.categoryId,
          },
        }),
      );
    }
    // قسم السيارات — النوع الفرعي عند الاعتماد (أحمد 2026-12-09):
    // قيمة غلط مرفوضة؛ في قسم غير السيارات مرفوضة؛ سيارات بلا
    // نوع أصلًا = 'used'. بتتطبق قبل قلب الحالة عشان بوابة
    // نموذج الإيراد تحت (تأجير السيارات بس بيقبل عمولة).
    {
      const finalCatId = dto.categoryId ?? v.categoryId;
      const finalCat =
        changedCat ?? (await this.cats.findOne({ where: { id: finalCatId } }));
      const finalSlug = finalCat?.slug;
      if (dto.carsKind !== undefined && dto.carsKind !== null) {
        if (!isCarsKind(dto.carsKind))
          throw new BadRequestException(
            'نوع نشاط السيارات لازم يكون: مستعملة أو جديدة أو تأجير أو ورشة',
          );
        if (finalSlug !== 'cars')
          throw new BadRequestException('نوع السيارات لقسم السيارات بس');
        v.carsKind = dto.carsKind;
        await this.vendors.save(v);
      } else if (finalSlug === 'cars' && !v.carsKind) {
        v.carsKind = 'used';
        await this.vendors.save(v);
      }
    }
    // P1-2 (delivery-extra 2026-12-21): transport approval links a
    // delivery company by name — a name held by another owner's
    // company must 409 BEFORE the status flip, not after approval.
    {
      const finalCat =
        changedCat ??
        (await this.cats.findOne({
          where: { id: dto.categoryId ?? v.categoryId },
        }));
      if (finalCat?.slug === 'transport') {
        await this.people.assertDeliveryCompanyLinkable(v);
      }
    }
    // R65 — validate the revenue model BEFORE the status flip, so a
    // contradictory approve (commission-only + subscription terms)
    // 400s while the vendor is still pending instead of leaving an
    // approved vendor with no terms. setVendorTerms re-checks the
    // same rules; this is the early gate. Ahmed 2026-12-09: the
    // model itself is the owner's free choice for EVERY section —
    // the old booking-section gate is gone.
    if (dto.revenueModel !== undefined && !isRevenueModel(dto.revenueModel)) {
      throw new BadRequestException(
        `نموذج الإيراد لازم يكون واحد من: اشتراك بس، أو عمولة بس، أو الاتنين`,
      );
    }
    if (
      dto.activationMode !== undefined &&
      !['terms', 'trial'].includes(dto.activationMode)
    ) {
      throw new BadRequestException(
        'طريقة التفعيل لازم تكون بالشروط أو فترة تجربة',
      );
    }
    if (
      dto.activationMode === 'trial' &&
      (!Number.isInteger(Number(dto.trialDays)) ||
        Number(dto.trialDays) < 1 ||
        Number(dto.trialDays) > 365)
    ) {
      throw new BadRequestException(
        'عدد أيام فترة التجربة لازم يكون رقم صحيح من 1 لـ365',
      );
    }
    if (
      dto.revenueModel === 'commission' &&
      (dto.amountMonthly !== undefined || dto.planId)
    ) {
      throw new BadRequestException(
        'نموذج «عمولة بس» لا يقبل أي شروط اشتراك (لا مبلغ شهري ولا باقة) — حدّث الصفحة وحاول مرة أخرى',
      );
    }
    // Fix round 34 (R34) — this path was the live 15–20 s spinner:
    // the ledger summary + vendor enrich were computed THREE times
    // (inside setVendorStatus, inside setVendorTerms, and the final
    // re-read below) and the G1 terms row was INSERTed only to be
    // UPDATEd in place by setVendorTerms. Now: summary + enrich are
    // computed ONCE (the final re-read, per the R30/N5 comment below
    // — the response must carry post-terms truth) and the redundant
    // G1 materialisation is skipped when explicit terms will create
    // the subscription row directly. Audit rows and notifications are
    // untouched — every one is a required record. skipEnsureTerms is
    // only set when the terms call will actually create a row
    // (amountMonthly or planId): a commission-only approve creates no
    // row, so G1 must still run there.
    const willCreateSub =
      (dto.amountMonthly !== undefined || !!dto.planId) &&
      dto.revenueModel !== 'commission';
    // R65 — a commission-only approve creates NO subscription row at
    // all, so G1 must be skipped there too: setVendorStatus runs
    // BEFORE setVendorTerms writes the model onto the row, so the
    // G1 heal cannot see 'commission' yet and would materialise a
    // subscription row for a vendor that must never have one.
    // R4-D416: beginVendorActivation بيبعت إشعار الاعتماد القابل
    // للتنفيذ دايمًا — قبول الانضمام وتحديد الشروط نسختان متداخلتان
    // فوقه (أربع نسخ للمدفوع) فبيتكتموا دايمًا مش صفر/صفر بس.
    const zeroZeroTerms = true;
    const vendor = await this.setVendorStatus(
      id,
      'approved',
      admin.id,
      dto.ownerId,
      undefined,
      {
        skipEnrich: true,
        skipEnsureTerms: willCreateSub || dto.revenueModel === 'commission',
        suppressApprovalNotification: zeroZeroTerms,
        sid: admin.sid ?? null,
      },
    );
    let terms: {
      subscription: Subscription | null;
      plan: SubscriptionPlan | null;
    } = { subscription: null, plan: null };
    if (
      dto.amountMonthly !== undefined ||
      dto.commissionPercent !== undefined ||
      dto.planId ||
      dto.revenueModel !== undefined
    ) {
      // Fix round 34 (R34) — G1 only materialises a row for a tier>0
      // category (government/news are tier 0: G1 creates nothing and
      // setVendorTerms dates the new row from today). The G1-dates flag
      // must stay off for tier-0, or the new row's startsAt would move
      // from today to the vendor's creation date. One category read
      // (reused when the section just changed above).
      let g1WouldCreate = false;
      if (willCreateSub) {
        const cat =
          changedCat ??
          (await this.cats.findOne({ where: { id: v.categoryId } }));
        const slug = cat?.slug;
        g1WouldCreate = slug
          ? (await this.people.getTierAmount(slug)) > 0
          : false;
      }
      const t = await this.setVendorTerms(
        id,
        {
          commissionPercent: dto.commissionPercent,
          amountMonthly: dto.amountMonthly,
          planId: dto.planId,
          revenueModel: dto.revenueModel,
        },
        admin,
        {
          skipEnrich: true,
          useVendorCreatedAtForNewSub: g1WouldCreate,
          suppressTermsNotification: zeroZeroTerms,
        },
      );
      terms = { subscription: t.subscription, plan: t.plan };
    } else {
      await this.people.ensureTermsForVendor(id);
      // R35 (Ordering D5) — approved with NO terms typed at all: the
      // subscription terms above are the category tier, and the
      // commission needs its server-side default too (same rule as
      // setVendorTerms' first-assignment branch).
      await this.applyCommissionDefault(v);
      const sub = await this.subs.findOne({
        where: { vendorId: id },
        order: { createdAt: 'DESC' },
      });
      terms = {
        subscription: sub ?? null,
        plan: sub
          ? await this.plans.findOne({ where: { id: sub.planId } })
          : null,
      };
    }
    // أحمد 2026-12-09 (قسم واحد لكل تاجر): لا أقسام إضافية — بلوك
    // N46 (صف أخ sibling لكل قسم إضافي) اتلغى؛ الاعتماد قسم واحد بس.
    const owner = await this.users.findOne({ where: { id: vendor.ownerId } });
    // Fix round 7, N5 — `vendor` above was enriched BEFORE the terms
    // were applied (setVendorStatus runs first, so it still carried the
    // category-tier amount); the frontend mirrors res.vendor straight
    // into the business card and the vendor home, so a stale 600 there
    // made the approval LOOK ignored even when the terms were right.
    // Re-read the vendor after the terms so the response IS the truth.
    const freshRow = await this.vendors.findOne({ where: { id } });
    const summaryRow = await this.summaryFor(id);
    const freshVendor = freshRow
      ? await this.enrichVendorRow(freshRow, true, summaryRow)
      : vendor;
    // تدفق اعتماد/تفعيل التاجر (أحمد 2026-12-10): اختيار المالك
    // «موافق ونطبق عليه الشروط» (افتراضي) أو «موافق ونديله فترة
    // تجربة» بعدد أيام. صفر/صفر تفعيل فوري؛ عمولة بس موافقة
    // التاجر تفعّل؛ اشتراك > 0 موافقة ثم دفع ثم «تم الاستلام».
    // قبل إكمال التدفق مفيش صلاحيات تاجر (403) — ومفيش سماح نشر.
    const activation = await this.people.beginVendorActivation(
      id,
      {
        amountMonthly: Number(summaryRow?.amountMonthly ?? 0),
        commissionPercent: Number(summaryRow?.commissionPercent ?? 0),
        revenueModel: summaryRow?.revenueModel ?? 'subscription',
      },
      { mode: dto.activationMode, trialDays: dto.trialDays, actorId: admin.id },
    );
    const activatedRow = await this.vendors.findOne({ where: { id } });
    const activatedVendor = activatedRow
      ? await this.enrichVendorRow(
          activatedRow,
          true,
          await this.summaryFor(id),
        )
      : freshVendor;
    // فكرة 2 (أحمد 2026-12-10): الشركة تسجّل كعميل وتطلب تكون تاجر —
    // اعتماد نشاط «النقل والتوصيل» ينشئ/يربط صف شركة التوصيل
    // بالنشاط وصاحبه فورًا، فصاحبها يقدر يضيف مناديبه بنفسه من
    // لوحته. محاسبتها هي محاسبة النشاط (اشتراك/عمولة التاجر) —
    // مفيش فوترة شركة منفصلة فوقها.
    let deliveryCompany: unknown = null;
    {
      const finalCat =
        changedCat ??
        (await this.cats.findOne({ where: { id: v.categoryId } }));
      if (finalCat?.slug === 'transport' && freshRow) {
        deliveryCompany =
          await this.people.ensureDeliveryCompanyForVendor(freshRow);
      }
    }
    return {
      vendor: activatedVendor,
      activation,
      owner: owner
        ? {
            id: owner.id,
            fullName: owner.fullName,
            email: owner.email,
            phone: owner.phone,
            role: owner.role,
          }
        : null,
      subscription: terms.subscription,
      plan: terms.plan,
      approved: true,
      deliveryCompany,
    };
  }

  /** H6 — the business activation toggle, persisted (owner-only).
   *  active=true → status 'approved' (and any subscription suspension
   *  is cleared, so ordering works — the D3 rule); active=false →
   *  status 'suspended' AND the current subscription row is suspended
   *  too, so the store stops taking orders consistently. The toggle
   *  the owner sees in business management must call this endpoint
   *  and read `active` back from the response (or from a fresh
   *  GET /vendors/:id) — flipping a local flag is what made it
   *  "flip back to موقوف" on every fresh render. Returns the enriched
   *  vendor (active + status + ownerName). */
  async setVendorActive(id: string, active: boolean, admin: AuthedUser) {
    // R35 (S7-D4) — see setVendorStatus.
    await assertOwnerOrGrantedForVendor(this.ds, admin, id, ['vendors.manage']);
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Gap ops C (2026-12-17): the toggle is for an already-approved
    // business (approved <-> suspended). Flipping a pending/rejected
    // vendor to 'approved' here bypassed the whole join-approval
    // flow (terms/trial choice, activation state) — and flipping it
    // OFF first parked it in 'suspended', from where ON approved it
    // just the same. Both directions 409; approval goes through
    // approveVendorJoin / the status endpoint.
    if (v.status === 'pending' || v.status === 'rejected') {
      throw new ConflictException(
        v.status === 'pending'
          ? 'النشاط ده لسه قيد مراجعة طلب الانضمام — اعتمده من تدفق الموافقة (موافق + الشروط أو التجربة)، مش من زرار التفعيل'
          : 'النشاط ده مرفوض — إعادة قبوله من تدفق موافقة الانضمام، مش من زرار التفعيل',
      );
    }
    if (active) {
      return this.setVendorStatus(
        id,
        'approved',
        admin.id,
        undefined,
        undefined,
        { sid: admin.sid ?? null },
      );
    }
    await this.setVendorStatus(
      id,
      'suspended',
      admin.id,
      undefined,
      undefined,
      { sid: admin.sid ?? null },
    );
    const sub = await this.subs.findOne({
      where: { vendorId: id },
      order: { createdAt: 'DESC' },
    });
    if (sub && ['active', 'grace'].includes(sub.status)) {
      sub.status = 'suspended';
      await this.subs.save(sub);
    }
    return this.enrichVendorRow(
      (await this.vendors.findOne({ where: { id } }))!,
      true,
      await this.summaryFor(id),
    );
  }

  /** R35 (Ordering D5 / settings C-D2 / sections 21) — the server-side
   *  commission DEFAULT, applied ONCE when a vendor is approved (or
   *  owner-created) without an explicit %: a buy-online vendor gets
   *  the persisted global rate (PeopleService.globalCommissionRate,
   *  10 unless the owner changed it via POST /admin/config); a
   *  vendor on a section with no in-app collections gets an explicit
   *  0 (the DEFAULT — Ahmed 2026-12-09: the owner may set any % on
   *  any section; commission only accrues on online orders +
   *  car-rental bookings, so a % there accrues 0 in practice). The
   *  stored % is then the truth everywhere (reports, owed,
   *  frontend). Callers: setVendorTerms (first assignment only),
   *  approveVendorJoin and createVendorByOwner (their no-terms
   *  branches). NEVER called from the batch/boot heals — vendors
   *  approved before R35 keep their stored 0 (indistinguishable
   *  from an owner-set 0). */
  async applyCommissionDefault(v: Vendor): Promise<number> {
    const cat = await this.cats.findOne({ where: { id: v.categoryId } });
    // قسم السيارات — التأجير بس بياخد النسبة العامة (حجوزات بتجمع
    // فلوس)؛ مستعملة/جديدة/ورشة = 0 صريح.
    const percent = commissionCanAccrueForSection(cat?.slug, v.carsKind)
      ? await this.people.globalCommissionRate()
      : 0;
    // R35 fix — partial update ONLY, never a full-entity save: callers
    // may pass a stale instance (approveVendorJoin passes the `v`
    // fetched BEFORE setVendorStatus flipped it to 'approved'), and
    // saving that whole row would overwrite the status flip back to
    // 'pending'. The in-memory field is updated too so callers reading
    // `v` afterwards see the new %.
    await this.vendors.update(v.id, { commissionPercent: percent });
    v.commissionPercent = percent;
    return percent;
  }

  /** Owner sets subscription + commission for a vendor (step 2 of approval).
   *  Commission is owner-only (even 0% goes through the owner). A planId
   *  subscribes the vendor to that plan; an amountMonthly finds or creates
   *  a plan with that monthly price and subscribes the vendor to it.
   *  Fix round 7, N5 — when BOTH are passed, the explicit amountMonthly
   *  WINS: the frontend's approval form always sends both (the typed
   *  amount + the category-tier planId from w4PlanForCategory), and the
   *  old planId-first order silently discarded the typed amount — the
   *  owner typed 500 for a sports vendor and the approval applied the
   *  600 tier plan. amountMonthly must be a finite number >= 0 (0 is a
   *  legitimate owner decision — "صفر مسموح"; negatives/NaN are 400). */
  async setVendorTerms(
    id: string,
    dto: VendorTermsDto,
    admin: AuthedUser,
    // Fix round 34 (R34) — approve-path only, both default off:
    // skipEnrich: skip the trailing summaryFor + enrichVendor (the
    // approve caller re-reads the vendor itself after the terms
    // land); useVendorCreatedAtForNewSub: when creating a NEW
    // subscription row (no existing row), date it like the G1 row
    // approveVendorJoin skipped — startsAt = vendor creation date,
    // endsAt rolled forward to the future — instead of today. The
    // old flow INSERTed the G1 row then updated it in place, which
    // preserved G1's startsAt; creating with today's dates instead
    // would move firstMonth from the creation month to the approval
    // month and silently shrink the owed-months/dues count.
    // Standalone calls keep today's dates (unchanged).
    opts?: {
      skipEnrich?: boolean;
      useVendorCreatedAtForNewSub?: boolean;
      suppressTermsNotification?: boolean;
    },
  ) {
    // R35 (S7-D4) — setting subscription/commission terms is
    // Ahmed-alone (route guard alone is not the check).
    await assertOwnerOrGrantedForVendor(this.ds, admin, id, [
      'vendors.manage',
      'subscriptions.manage',
    ]);
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    await assertNotSelfDealing(this.ds, admin, v.ownerId);
    // تغيير رسوم بتاريخ تنفيذ: تدفق الرسوم الجديدة، مش تطبيق فوري.
    if (dto.effectiveDate) {
      const sum = await this.summaryFor(id);
      // R3-D202: الغياب يمر كما هو — changeVendorFees يحفظ
      // المكوّن غير المرسل من الشروط القائمة؛ التعويض هنا من
      // ملخص قديم كان يصفّر/يرجّع مكوّنًا لم يقصده المالك.
      const activation = await this.people.changeVendorFees(admin, id, {
        amountMonthly: dto.amountMonthly,
        commissionPercent: dto.commissionPercent,
        revenueModel: dto.revenueModel,
        effectiveDate: dto.effectiveDate,
      });
      return {
        vendor: await this.enrichVendorRow(v, true, sum),
        subscription: null,
        plan: null,
        activation,
      };
    }
    // R35 (Ordering D5) — first-assignment marker for the commission
    // default below: a vendor WITH a subscription row is getting a
    // terms EDIT (an omitted % must leave his stored % alone); a
    // vendor WITHOUT one is getting his FIRST terms (an omitted %
    // means "apply the server-side default").
    const prevSubRow = await this.subs.findOne({
      where: { vendorId: id },
      order: { createdAt: 'ASC' },
    });
    const hadSubscription = !!prevSubRow;
    // P1-6: اشتراك ملغي نهائي — تعديل شروط مباشر لا يُحييه
    // صامتًا (كان يرجع active ويمد endsAt). الرجوع بـ«اشتراك
    // جديد» صريح بس. استثناء: تبديل لعمولة-فقط بلا شروط
    // اشتراك لا يمس الصف الملغي.
    if (
      prevSubRow?.status === 'cancelled' &&
      !(
        dto.revenueModel === 'commission' &&
        dto.amountMonthly === undefined &&
        !dto.planId
      )
    ) {
      throw new ConflictException(
        'الاشتراك ده ملغي — اعمل اشتراك جديد بدل تعديل شروطه',
      );
    }
    // الشروط قبل التعديل — تتجمّد في سجل شروط التاجر عند أي
    // تغيير فعلي (إصلاح فلوس 2026-12-11: تغيير الرسوم/تبديل
    // النموذج كان بيسري على المتأخرات والعمولة الماضية).
    const prevPlanRow = prevSubRow
      ? await this.plans
          .findOne({ where: { id: prevSubRow.planId } })
          .catch(() => null)
      : null;
    const beforeTerms = {
      revenueModel: v.revenueModel ?? 'subscription',
      amountMonthly: prevPlanRow ? Number(prevPlanRow.priceMonthly) : 0,
      commissionPercent: Number(v.commissionPercent ?? 0),
    };
    // Fix round 15 (R-31a): honour the owner's publishing-section
    // choice — applied BEFORE any plan resolution, because the plan
    // is chosen for the vendor's CURRENT section. Unknown category:
    // 404, never a silent keep of the old section.
    let categoryChanged = false;
    if (dto.categoryId !== undefined && dto.categoryId !== v.categoryId) {
      // R55: a non-UUID categoryId must 404, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.categoryId))
        throw new NotFoundException('القسم غير موجود');
      const cat = await this.cats.findOne({ where: { id: dto.categoryId } });
      if (!cat) throw new NotFoundException('القسم غير موجود');
      if (v.status === 'approved') {
        await this.assertClassifiedsSingleActivity(
          dto.categoryId,
          v.nameAr,
          id,
        );
        // ADV7 P1-N1 (terms-transfer twin): moving an approved
        // reserved-name activity is an official-body approval —
        // platform owner only, never a vendors/subscriptions
        // delegate.
        await this.assertReservedOfficialApproval(
          dto.categoryId,
          v.nameAr,
          admin.id,
        );
      }
      await this.assertTransferToDirectorySectionClean(id, cat);
      const prevCategoryId = v.categoryId;
      v.categoryId = dto.categoryId;
      categoryChanged = true;
      await this.audit.save(
        this.audit.create({
          actorId: admin.id,
          action: 'vendor.category_changed',
          resourceType: 'vendor',
          resourceId: id,
          details: {
            nameAr: v.nameAr,
            fromCategoryId: prevCategoryId,
            toCategoryId: dto.categoryId,
          },
        }),
      );
    }
    // R65 — per-vendor revenue model (Ahmed 2026-12-06). The service
    // re-validates here (not just the DTO): setVendorTerms is also
    // called directly by approveVendorJoin / createVendorByOwner,
    // which bypass the controller's ValidationPipe.
    // - 'commission' takes NO subscription terms: an amountMonthly
    //   or planId with it is a contradiction (400).
    // - Ahmed 2026-12-09: the model is the owner's free choice for
    //   EVERY vendor in EVERY section (subscription / commission /
    //   both, any amount may be 0) — the old booking-section gate
    //   is gone. Commission only ACCRUES where money is collected
    //   in-app (online orders + car-rental bookings); on other
    //   sections a % above 0 is stored as the owner's chosen term
    //   but accrues 0 in practice. Default for used/new/workshop
    //   cars (and other no-payment sections) is 'subscription'
    //   with commission 0 (applyCommissionDefault below).
    // - 'subscription' keeps the STORED commission % as-is: the
    //   effective % is 0 via the model gate (reports / owed), so
    //   switching back to 'both' later restores the owner's last %.
    if (dto.revenueModel !== undefined && !isRevenueModel(dto.revenueModel)) {
      throw new BadRequestException(
        `نموذج الإيراد لازم يكون واحد من: اشتراك بس، أو عمولة بس، أو الاتنين`,
      );
    }
    const effectiveModel = dto.revenueModel ?? v.revenueModel ?? 'subscription';
    const modelIncludesCommission =
      effectiveModel === 'commission' || effectiveModel === 'both';
    if (
      effectiveModel === 'commission' &&
      (dto.amountMonthly !== undefined || dto.planId)
    ) {
      throw new BadRequestException(
        'نموذج «عمولة بس» لا يقبل أي شروط اشتراك (لا مبلغ شهري ولا باقة) — حدّث الصفحة وحاول مرة أخرى',
      );
    }
    if (dto.revenueModel !== undefined) {
      v.revenueModel = dto.revenueModel;
    }
    // D24-12: null = omitted (@IsOptional skips null): JSON null
    // passed range checks (null<0/null>100 false), stored null and
    // set commissionExplicit — a no-op body mutating terms.
    if (dto.commissionPercent != null) {
      if (dto.commissionPercent < 0 || dto.commissionPercent > 100) {
        throw new BadRequestException('نسبة العمولة لازم تكون من 0 لـ100');
      }
      // Ahmed 2026-12-09: the D-8 gate is gone — the owner may set
      // any commission % (incl. above 0) on ANY section. Commission
      // accrues ONLY where money is collected in-app (online orders
      // + car-rental bookings); on other sections a % above 0 is
      // stored as the owner's chosen term but accrues 0 in practice
      // (no accruing transactions exist there). Setting 0 anywhere
      // is always allowed (the explicit «no commission» the owner
      // approves).
      v.commissionPercent = dto.commissionPercent;
      // R35 (S12-D-03): the owner has now explicitly set this vendor's
      // rate (any value incl. 0%) — it wins over the global rate. Without
      // this flag a 0% approval would be indistinguishable from "never
      // set" (the column default is 0) and the global rate would apply.
      v.commissionExplicit = true;
    } else if (
      (!hadSubscription && !v.commissionExplicit) ||
      (modelIncludesCommission &&
        !v.commissionExplicit &&
        Number(v.commissionPercent) === 0)
    ) {
      // R35 (Ordering D5 / C-D2 / sections 21) — FIRST terms assignment
      // with no % typed: apply the server-side default instead of
      // leaving the column default (0). A buy-online vendor gets the
      // persisted global rate (10 unless the owner changed it); a
      // booking-only vendor gets an explicit 0 (commission can never
      // accrue there). The `hadSubscription` guard is what makes this
      // a FIRST-assignment default only: a later terms EDIT that omits
      // the % must never overwrite the vendor's stored % (an explicit
      // owner-set 0 included).
      // Final-audit W6 (D-W2-1) — the first arm ALSO needs the
      // `!commissionExplicit` guard: a commission-only vendor NEVER
      // has a subscription row, so `!hadSubscription` fired on EVERY
      // terms edit and reset an explicit 0% (or 15%) to the global
      // default. The default now applies only on a genuine first
      // assignment (no subscription row AND never set explicitly).
      // R65 reconciliation: the same default applies when the owner
      // flips a vendor INTO a commission model without typing a % —
      // a stored 0 that was never set explicitly is "no rate", not
      // "0%". Without this, the flip showed the global rate in
      // reports while the endpoint accrued 0. An explicitly set 0%
      // (commissionExplicit) is a real 0 and is never overwritten.
      await this.applyCommissionDefault(v);
    }
    await this.vendors.save(v);
    let sub: Subscription | null = null;
    let plan: SubscriptionPlan | null = null;
    if (dto.amountMonthly !== undefined) {
      // Fix round 7, N5 — explicit amount wins over planId (see header).
      if (!Number.isFinite(dto.amountMonthly) || dto.amountMonthly < 0) {
        throw new BadRequestException(
          'قيمة الاشتراك الشهري لازم تكون رقم صفر أو أكتر',
        );
      }
      // R4-D462: above decimal(10,2) this exploded later (plan
      // creation / activation) far from its cause — reject here.
      assertMoneyCap(dto.amountMonthly, 'الاشتراك الشهري');
      // Fix round 15 (R-31b): the plan is resolved for THIS vendor's
      // section at this amount — never any same-price plan of another
      // section (see PeopleService.planForCategoryAmount).
      plan = await this.people.planForCategoryAmount(
        v.categoryId,
        dto.amountMonthly,
      );
    } else if (dto.planId) {
      plan = await this.plans.findOne({ where: { id: dto.planId } });
      if (!plan) throw new NotFoundException('الباقة غير موجودة');
    }
    if (plan) {
      const now = new Date();
      // R4-D425: addCalendarMonth المثبتة على آخر يوم — setMonth
      // الخام كان بيعدي 31 يناير لـ3 مارس (تغطية زائدة).
      const endsAtNew = addCalendarMonth(now, 1);
      // F2 — ONE current subscription row per vendor: if the vendor
      // already has a subscription, its plan is updated IN PLACE instead
      // of inserting a second row with a second plan price. Two rows
      // (e.g. an old 350 plan + a new 500 plan) made every view pick
      // "latest by createdAt" — and the business-management view and the
      // subscribers view could pick different rows, hence the live
      // «350 مدفوع vs 500 لم يدفع بعد». startsAt (first subscription
      // date) is preserved on the existing row.
      const existing = await this.subs.findOne({
        where: { vendorId: v.id },
        order: { createdAt: 'DESC' },
      });
      if (existing) {
        existing.planId = plan.id;
        // P1-6: الموقوف لعدم الدفع يفضل موقوفًا — تعديل الشروط
        // مش دفع ولا إعادة تفعيل، ومهلته لا تُصفَّر صامتًا.
        if (
          existing.status !== 'suspended' &&
          existing.status !== 'cancelled'
        ) {
          existing.status = 'active';
          existing.graceUntil = null;
        }
        if (existing.endsAt < dayStr(now)!) {
          existing.endsAt = endsAtNew;
        }
        sub = await this.subs.save(existing);
      } else {
        // Fix round 34 (R34) — see the opts comment above: when the
        // approve path skipped the G1 row, create with G1's dates.
        let startsAt = dayStr(now)!;
        let endsAt = endsAtNew;
        if (opts?.useVendorCreatedAtForNewSub) {
          // P1-5: بداية الاشتراك من يوم الاعتماد لا من إنشاء
          // طلب الانضمام — شهور الانتظار قبل الاعتماد/التفعيل
          // لا تتراكم دينًا على خدمة لم تُمنح.
          startsAt = dayStr(now)!;
          endsAt = endsAtNew;
        }
        sub = await this.subs.save(
          this.subs.create({
            vendorId: v.id,
            planId: plan.id,
            startsAt,
            endsAt,
            status: 'active',
          }),
        );
      }
    }
    // Fix round 15 (R-31a): the section moved but no new terms were
    // passed — the CURRENT subscription must follow the vendor into
    // the new section: rebind it to the same-price plan of the new
    // section (found or created), so it never keeps pointing at the
    // old section's plan. No same-price plan and no rebind needed
    // when the vendor has no subscription yet.
    if (categoryChanged && !plan) {
      const existing = await this.subs.findOne({
        where: { vendorId: v.id },
        order: { createdAt: 'DESC' },
      });
      if (existing) {
        const oldPlan = await this.plans.findOne({
          where: { id: existing.planId },
        });
        if (oldPlan) {
          const right = await this.people.planForCategoryAmount(
            v.categoryId,
            Number(oldPlan.priceMonthly),
          );
          if (right.id !== oldPlan.id) {
            existing.planId = right.id;
            sub = await this.subs.save(existing);
            plan = right;
          }
        }
      }
    }
    // سجل الشروط التاريخي: تعديل على تاجر قائم بس (أول تعيين
    // مفيش ماضي يتجمّد) — الجديد لقدام، والقديم مجمّد على
    // شهوره ومعاملاته. بلا تغيير فعلي الدالة نفسها بتسكت.
    if (hadSubscription) {
      await this.people.recordVendorTermsChange(id, {
        before: beforeTerms,
        after: {
          revenueModel: effectiveModel,
          amountMonthly: plan
            ? Number(plan.priceMonthly)
            : beforeTerms.amountMonthly,
          commissionPercent: Number(v.commissionPercent ?? 0),
        },
        baselineFrom: prevSubRow?.startsAt ?? v.createdAt,
      });
    }
    // تاجر لسه ما فعّلش (pendingTerms أولية/تجربة): تعديل الشروط
    // الفوري لازم يزامن الشروط المعلّقة، وإلا الموافقة/الدفع
    // بيطبّقوا نسخة الاعتماد القديمة فوق تعديل المالك (عمولة 10
    // اتكتبت ثم رجعت 0 عند التفعيل).
    const pending = v.pendingTerms as Record<string, unknown> | null;
    // D24-12: only an explicit, actually-changed terms edit clears
    // a pending fee_change / unpauses paused_terms. Null is not an
    // edit; equal commission/model is not an edit. BOUND, not
    // invented: amountMonthly/planId stay presence-based (equal
    // amount/planId is not a proven no-op upstream; prevSubRow is
    // the FIRST row, ASC, so no reliable latest-plan baseline).
    const explicitTermsEdit =
      dto.amountMonthly != null ||
      !!dto.planId ||
      (dto.commissionPercent != null &&
        Number(dto.commissionPercent) !== beforeTerms.commissionPercent) ||
      (dto.revenueModel != null &&
        dto.revenueModel !== beforeTerms.revenueModel);
    if (pending?.kind === 'fee_change' && explicitTermsEdit) {
      // P1-6: تعديل مباشر يلغي رسومًا مستقبلية معلّقة — كانت
      // تطبّق فوقه عند تاريخها بقيم قديمة وافق عليها التاجر
      // أو لم يوافق. واقف على الرسوم يرجع مفعّلًا بقرار المالك.
      v.pendingTerms = null;
      v.termsAgreedAt = null;
      if (v.activationState === 'paused_terms') v.activationState = 'active';
      await this.vendors.save(v);
    } else if (
      pending &&
      (pending.kind === 'initial' || pending.kind === 'trial')
    ) {
      const nextAmount = plan
        ? Number(plan.priceMonthly)
        : Number(pending.amountMonthly ?? 0);
      const nextCommission = Number(v.commissionPercent ?? 0);
      const valuesChanged =
        Number(pending.amountMonthly ?? 0) !== nextAmount ||
        Number(pending.commissionPercent ?? 0) !== nextCommission ||
        pending.revenueModel !== effectiveModel;
      v.pendingTerms = {
        ...pending,
        amountMonthly: nextAmount,
        commissionPercent: nextCommission,
        revenueModel: effectiveModel,
        // P1-6: قيم اتغيّرت بعد موافقة التاجر = موافقة جديدة
        // لازمة — لا يدفع مبلغًا لم يوافق عليه بـagreedAt قديم.
        ...(valuesChanged ? { agreedAt: null, paidConfirmedAt: null } : {}),
      };
      if (valuesChanged) v.termsAgreedAt = null;
      await this.vendors.save(v);
    }
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'vendor.terms_set',
        resourceType: 'vendor',
        resourceId: id,
        details: {
          commissionPercent: Number(v.commissionPercent),
          revenueModel: v.revenueModel ?? 'subscription',
          planId: plan?.id ?? null,
          amountMonthly: plan ? Number(plan.priceMonthly) : null,
          categoryId: v.categoryId,
          categoryChanged,
        },
      }),
    );
    if (!opts?.suppressTermsNotification) {
      await this.notify(
        v.ownerId,
        'vendor',
        'تم تحديد شروط نشاطك',
        `حدّد المالك شروط نشاط «${v.nameAr}»: ${termsDetailsAr({ amountMonthly: plan ? Number(plan.priceMonthly) : 0, commissionPercent: Number(v.commissionPercent) })}`,
        // F3 — the vendor's own notification carries NO action metadata.
        { vendorId: id, senderName: 'مالك المنصة' },
      );
      await notifyVendorTeamWithPermShared(
        this.ds,
        (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
        v,
        ['payments.view'],
        'vendor',
        'اتحددت شروط نشاطكم',
        `حدّد المالك شروط نشاط «${v.nameAr}»: ${termsDetailsAr({ amountMonthly: plan ? Number(plan.priceMonthly) : 0, commissionPercent: Number(v.commissionPercent) })}`,
        { vendorId: id, senderName: 'مالك المنصة' },
      );
    }
    // Fix round 34 (R34) — skipEnrich: the approve caller re-reads
    // the vendor after the terms land, so this intermediate summary +
    // enrich is pure waste there. Return the saved row (approve
    // discards it — it only needs subscription + plan from here).
    return {
      vendor: opts?.skipEnrich
        ? v
        : await this.enrichVendorRow(v, true, await this.summaryFor(id)),
      subscription: sub,
      plan,
    };
  }

  /** Fingerprint state for the vendor-delete preview: identity plus
   *  every cascade family the hard delete destroys, so any material
   *  change after the preview invalidates the approval. */
  private async deleteVendorPreviewState(v: Vendor) {
    const count = (
      entity: Parameters<DataSource['getRepository']>[0],
      where: Record<string, unknown>,
    ) => this.ds.getRepository(entity).count({ where: where as never });
    const [
      products,
      resources,
      orders,
      bookings,
      subscriptions,
      subscriptionPayments,
      subscriptionReceipts,
      reviews,
      adCampaigns,
      teamMembers,
      verifications,
      verificationDocuments,
      violations,
      settlementsInReview,
      settlementsDebt,
      refunds,
    ] = await Promise.all([
      count(Product, { vendorId: v.id }),
      count(BookableResource, { vendorId: v.id }),
      count(Order, { vendorId: v.id }),
      count(Booking, { vendorId: v.id }),
      count(Subscription, { vendorId: v.id }),
      count(SubscriptionPayment, { vendorId: v.id }),
      count(SubscriptionPaymentReceipt, { vendorId: v.id }),
      count(Review, { vendorId: v.id }),
      count(AdCampaign, { vendorId: v.id }),
      count(VendorTeamMember, { vendorId: v.id }),
      count(VendorVerification, { vendorId: v.id }),
      count(VerificationDocument, { vendorId: v.id }),
      count(VendorViolation, { vendorId: v.id }),
      count(Settlement, { vendorId: v.id, status: 'review' }),
      // Money-adv5 P2-7: clawback debt rows were invisible to the
      // preview fingerprint and orphaned by the cascade.
      count(Settlement, { vendorId: v.id, status: 'debt' }),
      count(RefundRequest, { vendorId: v.id }),
    ]);
    // Wallet-extra P2-3: fingerprint also covers vendor coupons and
    // other customers' approved/disputed refunds + wallet balances,
    // so the preview the owner approved cannot go stale on money.
    const [couponRows, walletRows] = await Promise.all([
      this.ds
        .query<Array<{ n: number }>>(
          'SELECT count(*)::int AS n FROM coupons WHERE "vendorId" = $1',
          [v.id],
        )
        .catch(() => [{ n: 0 }]),
      this.ds
        .query<Array<{ n: number }>>(
          `SELECT count(*)::int AS n FROM (
           SELECT "userId" FROM wallet_ledger
            WHERE "vendorId" = $1 AND "userId" <> $2
            GROUP BY "userId" HAVING ABS(SUM(amount)) > 0.004) t`,
          [v.id, v.ownerId],
        )
        .catch(() => [{ n: 0 }]),
    ]);
    const couponsCount = Number(couponRows?.[0]?.n ?? 0);
    const walletBalancesOther = Number(walletRows?.[0]?.n ?? 0);
    return {
      vendorId: v.id,
      nameAr: v.nameAr,
      ownerId: v.ownerId,
      status: v.status,
      categoryId: v.categoryId,
      counts: {
        products,
        resources,
        orders,
        bookings,
        subscriptions,
        subscriptionPayments,
        subscriptionReceipts,
        reviews,
        adCampaigns,
        teamMembers,
        verifications,
        verificationDocuments,
        violations,
        settlementsInReview,
        settlementsDebt,
        refunds,
        coupons: couponsCount,
        walletBalancesOther,
      },
    };
  }

  /** Bound preview (explicit vendors.manage preparation, or the
   *  owner): identity + cascade counts, fingerprinted with an
   *  actor-bound expiring token for the execute call. */
  async deleteVendorPreview(id: string, admin: AuthedUser) {
    await assertExplicitPrepare(this.ds, admin, 'vendors.manage');
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const state = await this.deleteVendorPreviewState(v);
    return {
      vendor: {
        id: v.id,
        nameAr: v.nameAr,
        ownerId: v.ownerId,
        status: v.status,
      },
      counts: state.counts,
      previewHash: issueLegacyPreviewToken(
        'legacy.vendor_delete',
        { vendorId: id },
        state,
        admin.id,
      ),
      confirmPhrases: [...LEGACY_DESTRUCTIVE_PHRASES],
    };
  }

  /** Owner hard-delete of a business (Ahmed 2026-11-28: the owner can
   *  delete ANYTHING, even a confirmed booking or purchase). Removes the
   *  vendor and everything that belongs to it — products, bookable
   *  resources + their bookings, subscriptions, ads, team members,
   *  verifications/violations, and its orders (with items, history,
   *  deliveries and payment-confirmation records). The USER account
   *  stays (roles are not exclusive: the person remains a customer);
   *  if the user was promoted to role 'vendor' by this business alone,
   *  the role falls back to 'customer'. Audit-logged + the owner
   *  notified. One transaction: nothing is half-deleted. */
  async deleteVendor(
    id: string,
    admin: AuthedUser,
    confirm?: { confirmText?: unknown; previewHash?: unknown },
  ) {
    // P0 (Hassan/Claude review, 2026-12-21) — hard-deleting a
    // business is a destructive legacy execution: Platform Owner
    // alone (DB admin + owner email, re-read every call), checked
    // FIRST, before step-up or any effect. A granted
    // vendors.manage / '*' / another admin / the vendor's own owner
    // never executes it; grants stay preparation-only. Classified
    // destructive, enabled:false in admin-route-classification.
    await assertDestructiveOwnerOnly(this.ds, admin);
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null); // Tier-1 step-up (auth/stepup-coverage)
    // Typed phrase + actor-bound expiring previewHash (2026-12-21,
    // same contract as the user hard-delete): no blind execution.
    assertLegacyTypedPhrase(confirm?.confirmText);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    assertLegacyPreviewToken(
      'legacy.vendor_delete',
      { vendorId: id },
      await this.deleteVendorPreviewState(v),
      admin.id,
      confirm?.previewHash,
    );
    // حماية التسلسل (2026-12-10): موظف ما يمسحش نشاط مديره.
    if (await isManagerOf(this.ds, admin.id, v.ownerId)) {
      throw new ForbiddenException(
        'ممنوع تمسح حساب/نشاط مديرك — حماية التسلسل',
      );
    }
    const nameAr = v.nameAr;
    const ownerId = v.ownerId;
    // R64-followup W1 — حارس الهوية المحمية المسماة فقط: نشاط
    // يملكه أحمد نفسه (هاتف 01000000004 أو بريد aaa@aaa.com) لا
    // يُحذف — حذفه يمحو بيانات أحمد الخاصة. role === 'admin' و
    // self مستثنيان عمدًا: حارسٌ عليهما كان سيمنع حذف أي نشاط
    // يملكه المالك — ومنها نشاط الاختبار الذي ينشئه المالك نفسه
    // ويحذفه في R11. وحذف النشاط نفسه لا يمس صف المستخدم المالك
    // أبدًا (الحذف المتتالي يمسح بيانات النشاط فقط ويُفرغ
    // scopeVendorId) — الحارس هنا يحمي بيانات أحمد لا صف حسابه.
    // نشاط «عربيات» لا يغطيه هذا الحارس: مالكه الحي — بحسب الجرد
    // الحي inventory.md §3 — هو حساب البذرة 01000000001 (بائع
    // البذرة)، لا هوية محمية مسماة ولا `admin`؛ حمايته تبقى
    // بالاسم في مجموعة استثناءات إعادة التعيين (RESET_SPARE) لا
    // بالحذف الفردي. النشاط المملوك للمالك والمحمي بنيويًا
    // («الإعلانات المبوبة») يحميه شفاء الإقلاع/القائمة الكسول
    // الذي يعيد إنشاءه، لا هذا الحارس.
    const ownerUser = ownerId
      ? await this.users.findOne({ where: { id: ownerId } })
      : null;
    if (ownerUser && isNamedProtectedIdentity(ownerUser)) {
      throw new ForbiddenException(PROTECTED_ACCOUNT_MESSAGE);
    }
    // Platform destructive lock: a vendor delete must not race a
    // reset / user delete / registry mutation on another replica.
    // Re-verify the bound preview UNDER the lock, then fail-closed
    // pre-audit before any deletion.
    const releasePlatformLock = await tryPlatformDestructiveLock(this.ds).catch(
      () => {
        throw new ConflictException({
          code: 'DELETE_LOCK_UNAVAILABLE',
          message:
            'تعذّر التأكد إن مفيش عملية مسح شغالة على نسخة تانية — حاول مرة أخرى',
        });
      },
    );
    if (releasePlatformLock === null) {
      throw new ConflictException({
        code: 'DELETE_IN_PROGRESS',
        message:
          'في عملية مسح أو إعادة ضبط شغالة دلوقتي — استنى لما تخلص قبل ما تمسح النشاط',
      });
    }
    try {
      const fresh = await this.vendors.findOne({ where: { id } });
      if (!fresh) throw new NotFoundException('النشاط غير موجود');
      const previewState = await this.deleteVendorPreviewState(fresh);
      assertLegacyPreviewToken(
        'legacy.vendor_delete',
        { vendorId: id },
        previewState,
        admin.id,
        confirm?.previewHash,
      );
      const actorRow = await this.users.findOne({ where: { id: admin.id } });
      await this.audit.save(
        this.audit.create({
          actorId: admin.id,
          actorName: actorRow?.fullName ?? null,
          action: 'vendor.delete_started',
          resourceType: 'vendor',
          resourceId: id,
          resourceName: nameAr,
          details: { nameAr, ownerId, counts: previewState.counts },
        }),
      );
      await this.deleteVendorCascade(id, v, nameAr, ownerId, admin);
    } finally {
      await releasePlatformLock?.();
    }
    return { deleted: true, vendorId: id, nameAr };
  }

  /** The cascade itself, under the platform lock (see deleteVendor). */
  private async deleteVendorCascade(
    id: string,
    v: Vendor,
    nameAr: string,
    ownerId: string,
    admin: AuthedUser,
  ) {
    await this.ds.transaction(async (tx) => {
      // Fix round 26 (W3) — live-order guard, the same rule as the
      // account-delete guard in AdminService.deleteUser (also first
      // inside its transaction): another customer's LIVE order (any
      // status except cancelled/delivered) or UNSETTLED refund
      // (pending / cash_pending_admin — 'approved' is NOT unsettled,
      // R19: the money is already with the customer) on this business
      // blocks the delete. The owner's OWN orders/refunds are his
      // data and never block. Before this fix the business delete had
      // NO such guard: it succeeded with a live unpaid order and
      // cascade-deleted it. That also explains the live "409 toast
      // but the account was deleted anyway": the first account-delete
      // attempt 409'd while the order was live, and a re-confirm
      // after the business delete had already removed the order
      // legitimately passed the guard — the guard transaction itself
      // is atomic; the hole was this unguarded path. (Verified by
      // tracing the frontend delete handler + queue auto-open:
      // w7AskDeleteUser restores the row on a guard 409 and the
      // queue only re-opens the confirm after a delete succeeds, so
      // a 409 alone can never delete the account.)
      const liveOther = await tx.getRepository(Order).count({
        where: {
          vendorId: id,
          userId: Not(ownerId),
          status: Not(In(['cancelled', 'delivered'])),
        },
      });
      if (liveOther > 0) {
        throw new ConflictException(
          `ماينفعش تمسح النشاط «${nameAr}»: عنده ${liveOther} طلب نشط من عملاء تانيين — ألغِ الطلبات دي أو كمّلها الأول`,
        );
      }
      // Money-adv5 P2-7: an open settlement DEBT (clawback) is
      // money the vendor owes the platform — deleting the vendor
      // orphaned the row (no screen, never collected). Settle or
      // write it off first.
      const debtRows = await tx
        .query<Array<{ n: number }>>(
          `SELECT count(*)::int AS n FROM settlements
          WHERE "vendorId" = $1 AND status = 'debt'`,
          [id],
        )
        .catch(() => [{ n: 0 }]);
      if (Number(debtRows?.[0]?.n ?? 0) > 0) {
        throw new ConflictException(
          `ماينفعش تمسح النشاط «${nameAr}»: عليه دين تسوية مفتوح للمنصة (${debtRows[0].n} صف) — حصّل الدين أو سوِّه الأول وبعدين امسح`,
        );
      }
      const unsettledOther = await tx.getRepository(RefundRequest).count({
        where: {
          vendorId: id,
          userId: Not(ownerId),
          status: In(['pending', 'cash_pending_admin']),
        },
      });
      if (unsettledOther > 0) {
        throw new ConflictException(
          `ماينفعش تمسح النشاط «${nameAr}»: عنده ${unsettledOther} طلب استرداد لم يُحسم من عملاء تانيين — احسم الاستردادات دي الأول`,
        );
      }
      // Wallet-extra P2-3: 'approved' is NOT settled money the
      // customer can still use once the vendor is gone — the wallet
      // balance stays visible but can never be spent (no vendor to
      // order from) and never settles. Block the delete while other
      // customers hold approved/disputed refunds or any non-zero
      // per-customer wallet balance at this vendor; settle/cash-pay
      // first. (Owner's own rows are his data, as above.)
      const approvedOther = await tx.getRepository(RefundRequest).count({
        where: {
          vendorId: id,
          userId: Not(ownerId),
          status: In(['approved', 'disputed']),
        },
      });
      const walletRows = await tx.query<Array<{ bal: string }>>(
        `SELECT SUM(amount) AS bal FROM wallet_ledger
          WHERE "vendorId" = $1 AND "userId" <> $2
          GROUP BY "userId" HAVING ABS(SUM(amount)) > 0.004`,
        [id, ownerId],
      );
      if (approvedOther > 0 || walletRows.length > 0) {
        throw new ConflictException(
          `ماينفعش تمسح النشاط «${nameAr}»: في عملاء ليهم رصيد محفظة/استرداد معتمد عنده (${walletRows.length} عميل برصيد) — سوّي الأرصدة دي الأول (دفع نقدي معتمد) وبعدين امسح`,
        );
      }
      // R64 (D3) — القاعدة المتماثلة للحجوزات (نفس تعريف deleteUser):
      // حجز مؤكد أو بانتظار تأكيد الدفع لعميل آخر على هذا النشاط يمنع
      // الحذف؛ حجوزات صاحب النشاط نفسه لا تمنع. حجز المورد يصل عبر
      // vendorId مباشرة (حجز خدمة) أو عبر resourceId (حجز مورد).
      const resIds = (
        await tx.getRepository(BookableResource).find({
          where: { vendorId: id },
          select: { id: true },
        })
      ).map((r) => r.id);
      const liveBookingWhere: FindOptionsWhere<Booking>[] = [
        {
          vendorId: id,
          userId: Not(ownerId),
          status: In(['confirmed', 'awaiting_payment_confirmation']),
        },
      ];
      if (resIds.length) {
        liveBookingWhere.push({
          resourceId: In(resIds),
          userId: Not(ownerId),
          status: In(['confirmed', 'awaiting_payment_confirmation']),
        });
      }
      const liveBookingOther = await tx
        .getRepository(Booking)
        .count({ where: liveBookingWhere });
      if (liveBookingOther > 0) {
        throw new ConflictException(
          `ماينفعش تمسح النشاط «${nameAr}»: عنده ${liveBookingOther} حجز مؤكد من عملاء تانيين — ألغِ الحجوزات دي أو كمّلها الأول`,
        );
      }
      // Round 33 (U1) — the cascade below used to be ~20 sequential
      // statements (two finds + one DELETE per table ≈ 31 SQL for the
      // whole request, measured with DB_LOGGING=true). Locally that is
      // 27 ms, but live each Supabase-pooler round trip costs ~0.2-1 s,
      // so the DELETE request alone took ~6-11 s live — and the frontend
      // can only start its (already-wired) dues refresh after the DELETE
      // resolves, so the dashboard could not show fresh totals any
      // sooner. The whole cascade runs inside the same transaction:
      // same guards above, same statement order
      // (children before parents), same tables, the order-scoped deletes
      // use a subquery instead of a pre-fetched id list. The casts are
      // per-column, not uniform: the FK columns are a mix — resourceId
      // (bookings), orderId (deliveries, payment_confirmations) are
      // varchar holding UUID strings, so their subqueries cast id::text
      // (Postgres has no varchar = uuid operator); orderId on
      // order_items and order_status_history is a real uuid column, so
      // those subqueries use the bare id (id::text there fails the other
      // way: uuid = text). The id is v.id READ BACK from the vendors
      // table (a uuid column), asserted to UUID shape first, and bound
      // as a parameter per statement below.
      // Free-two tombstones: cascade-deleting this vendor's ads
      // must not reopen creators' free slots (resident listings
      // under the merged activity included; kind=null witnesses
      // too). Written inside the cascade transaction before the
      // raw deletes; scope is re-decided at count time from the
      // stored details, so out-of-scope rows consume nothing.
      {
        const doomedAds = await tx
          .getRepository(AdCampaign)
          .find({ where: { vendorId: id } });
        const auditRepo = tx.getRepository(AuditLog);
        for (const doomed of doomedAds) {
          if (mayConsumeFreeTwo(doomed))
            await auditRepo.save(
              auditRepo.create(freeTwoAuditRow(admin.id, doomed, 'ad.deleted')),
            );
        }
      }
      const vid = v.id;
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          vid,
        )
      ) {
        throw new InternalServerErrorException('معرّف النشاط غير صحيح');
      }
      // Gap-security 2026-12-17: one parameterised statement per
      // delete (pg rejects params in multi-statement queries) —
      // the vendor id is bound as $1, never interpolated.
      for (const sql of [
        'DELETE FROM bookings WHERE "resourceId"::text IN (SELECT id::text FROM bookable_resources WHERE "vendorId" = $1)',
        'DELETE FROM bookings WHERE "vendorId" = $1',
        'DELETE FROM order_items WHERE "orderId" IN (SELECT id FROM orders WHERE "vendorId" = $1)',
        'DELETE FROM order_status_history WHERE "orderId" IN (SELECT id FROM orders WHERE "vendorId" = $1)',
        'DELETE FROM deliveries WHERE "orderId"::text IN (SELECT id::text FROM orders WHERE "vendorId" = $1)',
        'DELETE FROM payment_confirmations WHERE "orderId"::text IN (SELECT id::text FROM orders WHERE "vendorId" = $1)',
        'DELETE FROM orders WHERE "vendorId" = $1',
        'DELETE FROM products WHERE "vendorId"::text = $1',
        'DELETE FROM bookable_resources WHERE "vendorId" = $1',
        'DELETE FROM subscription_payments WHERE "vendorId" = $1',
        'DELETE FROM vendor_terms_history WHERE "vendorId" = $1',
        'DELETE FROM subscriptions WHERE "vendorId" = $1',
        'DELETE FROM subscription_payment_receipts WHERE "vendorId" = $1',
        'DELETE FROM reviews WHERE "vendorId" = $1',
        'DELETE FROM settlements WHERE "vendorId" = $1 AND status = \'review\'',
        'DELETE FROM ad_campaigns WHERE "vendorId" = $1',
        'DELETE FROM vendor_team_members WHERE "vendorId" = $1',
        // Team-extra P1-2: option toggles + invitations die with
        // the activity (orphans used to outlive it).
        'DELETE FROM option_toggles WHERE "vendorId"::text = $1',
        'DELETE FROM vendor_team_invitations WHERE "vendorId" = $1',
        'DELETE FROM vendor_verifications WHERE "vendorId" = $1',
        'DELETE FROM verification_documents WHERE "vendorId" = $1',
        'DELETE FROM vendor_violations WHERE "vendorId" = $1',
        'DELETE FROM coupons WHERE "vendorId" = $1',
        'DELETE FROM vendors WHERE id = $1',
        // Clearing scope alone would un-confine the custom role
        // platform-wide — the scoped role goes with its vendor.
        'UPDATE users SET "scopeVendorId" = NULL, "customRoleId" = NULL, "customRoleExpiresAt" = NULL WHERE "scopeVendorId" = $1',
        "DELETE FROM notifications WHERE data ->> 'vendorId' = $1",
      ])
        await tx.query(sql, [vid]);
    });
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        action: 'vendor.deleted',
        resourceType: 'vendor',
        resourceId: id,
        resourceName: nameAr,
        details: { nameAr },
      }),
    );
    const owner = await this.users.findOne({ where: { id: ownerId } });
    if (owner && owner.role === 'vendor' && !owner.customRoleId) {
      const remaining = await this.vendors.count({ where: { ownerId } });
      if (remaining === 0) {
        owner.role = 'customer';
        await this.users.save(owner);
      }
    }
    // Fix round 14, B6 (note 39) — the deletion notice to the vendor
    // must NOT carry data.vendorId: the vendor row no longer exists,
    // so that id would be an orphan link (the bell would open an empty
    // page). The message text already names the business.
    await this.notify(
      ownerId,
      'vendor',
      'تم حذف نشاطك من المنصة',
      `حذف مالك المنصة النشاط «${nameAr}» نهائيًا مع كل بياناته.`,
      { vendorName: nameAr, senderName: 'مالك المنصة' },
    );
  }

  // products
  /** فكرة 1: موظف فريق بصلاحية منتجات صريحة عند النشاط ده. */
  private async teamHasProductPerm(
    userId: string,
    vendorId: string,
    perm: string,
  ): Promise<boolean> {
    const row = await this.ds.getRepository(VendorTeamMember).findOne({
      where: { userId, vendorId },
    });
    if (
      !!row &&
      teamMembershipActive(row) &&
      !teamRowDenies(row, perm) &&
      !teamRowDenies(row, null) &&
      (await teamOptionEnabled(
        this.ds,
        vendorId,
        userId,
        perm,
        teamRowGrants(row, perm),
      ))
    )
      return true;
    // Phase1A.2: scoped merchant employee — same perm, ONLY his
    // scoped vendor (products create/update/delete/import, profile,
    // prep, emergency closure). Other vendor: false -> 403.
    return scopedStaffMayAccessVendor(
      this.ds,
      { id: userId } as AuthedUser,
      vendorId,
      perm,
    );
  }
  /** حدود طول الاسم/الوصف برسالة عربية بدل خطأ DB — نفس حدود
   *  استيراد Excel والعمودين. تُستدعى في الإنشاء والتعديل (مسار
   *  التعديل بلا ValidationPipe فالفحص هنا هو الضمان). */
  private assertProductTextLengths(dto: Partial<ProductDto>) {
    // مدة خدمة صالون/موعد: 15–480 بخطوات 15 (null يمسح للافتراضي 60).
    const dur = (dto as ProductDto).serviceDurationMinutes;
    if (
      dur !== undefined &&
      dur !== null &&
      (!Number.isInteger(dur) || dur < 15 || dur > 480 || dur % 15 !== 0)
    )
      throw new BadRequestException(
        'مدة الخدمة لازم تكون من 15 لـ480 دقيقة وبخطوات 15 دقيقة',
      );
    const dep = (dto as ProductDto).depositAmount;
    if (
      dep !== undefined &&
      dep !== null &&
      (!(dep >= 0) || !Number.isFinite(dep) || !moneyHasValidScale(dep))
    )
      throw new BadRequestException(
        'عربون الخدمة لا يمكن أن يكون سالبًا ولازم بحد أقصى قرشين',
      );
    if (
      typeof dto.nameAr === 'string' &&
      dto.nameAr.trim().length > PRODUCT_NAME_MAX
    ) {
      throw new BadRequestException(
        `اسم المنتج طويل أوي (أكتر من ${PRODUCT_NAME_MAX} حرف) — اختصره.`,
      );
    }
    if (
      typeof dto.description === 'string' &&
      dto.description.trim().length > PRODUCT_DESCRIPTION_MAX
    ) {
      throw new BadRequestException(
        `الوصف طويل أوي (أكتر من ${PRODUCT_DESCRIPTION_MAX} حرف) — اختصره.`,
      );
    }
    // ADV5 catalog P2-11: an over-long GENERATED twin (echoed back
    // by the edit form) is capped, never a reason to refuse the
    // edit; a manual over-long twin is refused in Arabic.
    const capTwin = (
      twin: string | null | undefined,
      source: string | undefined,
      max: number,
      label: string,
    ): string | undefined => {
      if (typeof twin !== 'string' || twin.trim().length <= max)
        return twin ?? undefined;
      if (
        source !== undefined &&
        bilingualPair(source, null).en === twin.trim()
      )
        return truncateAtWord(twin.trim(), max);
      if (source === undefined) return twin; // judged vs stored row
      throw new BadRequestException(
        `${label} طويل أوي (أكتر من ${max} حرف) — اختصره.`,
      );
    };
    dto.nameEn = capTwin(
      dto.nameEn,
      dto.nameAr,
      PRODUCT_NAME_MAX,
      'اسم المنتج بالإنجليزية',
    );
    dto.descriptionEn = capTwin(
      dto.descriptionEn,
      dto.description ?? undefined,
      PRODUCT_DESCRIPTION_MAX,
      'الوصف بالإنجليزية',
    );
    // R1 team7: نفس حدود Excel في اليدوي/التعديل — المقاسات كانت
    // بلا حد يدويًا (200 مقاس دخلت) ووحدة البيع أي نص («parsec»).
    const sizes = normalizeSizes(
      (dto as { sizes?: string[] | string | null }).sizes,
    );
    if (sizes && sizes.join('،').length > 255) {
      throw new BadRequestException('المقاسات طويلة أوي — قلّلها.');
    }
    if (
      dto.unit !== undefined &&
      dto.unit !== null &&
      String(dto.unit).trim() !== '' &&
      !['piece', 'kilo', 'liter', 'pack'].includes(String(dto.unit).trim())
    ) {
      throw new BadRequestException(
        'وحدة البيع مش معروفة — اختر: قطعة أو كيلو أو لتر أو عبوة.',
      );
    }
  }

  // ===== صورة المنتج بالذكاء الاصطناعي (أحمد 2026-12-15) =====
  // بوابة مقفولة افتراضيًا: بلا تفعيل صريح + مزوّد + مفتاح لا شبكة
  // ولا صفوف. إصلاحات فحص المساعد 2026-12-21: حجز generating قبل
  // الشبكة داخل قفل استشاري (المحاولة تُحسب لا النجاح، سقوف نشاط/
  // مالك/عام وتزامن)، تجميد مركز التوسع يُفحص هنا، قرار ذرّي
  // بشرط state='preview'، انتهاء المعاينة، وstatus بلا base64.
  private aiImageRepo() {
    return this.ds.getRepository(AiProductImageVariant);
  }
  private async aiImageFrozen(): Promise<boolean> {
    try {
      return await expansionAiFrozen(this.ds.getRepository(AppConfig));
    } catch {
      return true; // تعذّر قراءة التجميد = مقفول (fail-closed)
    }
  }
  /** Adv8 api-matrix P2-2 — the boolean the controller passes is
   *  only a JWT-role hint (role==='admin'); authority is re-read
   *  from the DB row, never trusted from the token. Policy (rbac
   *  AUTHORITY POLICY): a second admin's '*' covers a NAMED
   *  delegable product code on any activity — CreateProductGuard
   *  has already applied the owner's global/user veto to that
   *  code for him — so the ownership bypass below is documented
   *  intent, not an ungranted reach. What a second admin does
   *  NOT bypass is activity state: suspended / frozen / not-yet-
   *  approved (spend) gates bind him exactly like the vendor;
   *  only the Platform Owner identity (admin + owner email) is
   *  exempt. Fail-closed: no readable DB row = no admin level,
   *  the caller falls back to owner/team checks. */
  private async productActorAuthority(
    userId: string,
    isAdminHint: boolean,
  ): Promise<PlatformAuthorityLevel> {
    if (!isAdminHint) return 'none';
    try {
      const db = await this.users?.findOne({ where: { id: userId } });
      return platformAuthorityLevel(db);
    } catch {
      return 'none';
    }
  }
  private async assertAiImageVendor(
    vendorId: string,
    userId: string,
    isAdmin: boolean,
    perm: string | string[],
    forSpend = false,
  ) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const level = await this.productActorAuthority(userId, isAdmin);
    const mayActOnAnyVendor = level === 'platform-owner' || level === 'admin';
    const ownerExempt = level === 'platform-owner';
    if (v.ownerId !== userId && !mayActOnAnyVendor) {
      const perms = Array.isArray(perm) ? perm : [perm];
      let allowed = false;
      for (const one of perms) {
        if (await this.teamHasProductPerm(userId, vendorId, one)) {
          allowed = true;
          break;
        }
      }
      if (!allowed) throw new ForbiddenException('النشاط ده مش بتاعك');
    }
    if (!ownerExempt && v.status === 'suspended') {
      throw new BadRequestException(
        'النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي',
      );
    }
    if (!ownerExempt && isActivityFrozen(v))
      throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
    // نشاط لسه غير معتمد لا يستهلك حصة توليد (P2-6).
    if (forSpend && !ownerExempt && v.status !== 'approved') {
      throw new BadRequestException(
        'توليد الصور متاح بعد اعتماد النشاط — ارفع صورة أو سيبها وهنحط صورة افتراضية مناسبة.',
      );
    }
    return v;
  }
  private aiImagePresent(
    row: AiProductImageVariant,
    quotaRemaining: number,
    withImage = false,
  ) {
    return {
      variantId: row.id,
      state: row.state,
      publishable: row.state === 'approved',
      labelAr: AI_IMAGE_LABEL_AR,
      labelEn: AI_IMAGE_LABEL_EN,
      publishedLabelAr: AI_IMAGE_PUBLISHED_LABEL_AR,
      messageAr:
        AI_IMAGE_STATE_AR[
          row.state === 'preview'
            ? 'preview'
            : row.state === 'generating'
              ? 'generating'
              : row.state === 'expired'
                ? 'failed'
                : row.state
        ],
      messageEn:
        AI_IMAGE_STATE_EN[
          row.state === 'preview'
            ? 'preview'
            : row.state === 'generating'
              ? 'generating'
              : row.state === 'expired'
                ? 'failed'
                : row.state
        ],
      // status لا يعيد base64 (P1-11)؛ المعاينة الواحدة من endpoint
      // مخصص بعد مطابقة المنتج/النموذج.
      imageUrl:
        row.state === 'approved'
          ? row.publishedUrl
          : withImage
            ? (row.imageData ?? null)
            : null,
      // imageData is not selected on list reads (AI-P1-2 memory);
      // undefined there means "not loaded", not "absent".
      hasPreview:
        row.state === 'preview' &&
        row.imageData !== null &&
        row.imageData !== '',
      productId: row.productId ?? null,
      expiresAt: row.expiresAt ?? null,
      quotaRemaining,
    };
  }
  /** إنهاء المعلّق المنتهي/العالق وحذف صورته من القاعدة.
   *  Coverage AI-P1-2: ONE set-based UPDATE per state, imageData
   *  never loaded into memory; vendorId omitted = global sweep
   *  (hourly timer). Orphan approved images for a never-saved
   *  product (AI-P2-6) are reclaimed after 7 days when no product
   *  references the URL. */
  private async aiImageExpireStale(vendorId?: string) {
    const dsAny = this.ds as unknown as {
      query?: (q: string, p?: unknown[]) => Promise<unknown>;
    };
    if (typeof dsAny.query === 'function') {
      // gap-security: vendor scope is a bound nullable parameter,
      // never an interpolated SQL fragment.
      const params = [vendorId ?? null];
      await dsAny.query(
        `UPDATE ai_product_image_variants
            SET state = 'expired', "imageData" = NULL, "updatedAt" = now()
          WHERE state = 'preview'
            AND (("expiresAt" IS NOT NULL AND "expiresAt" < now())
                 OR "createdAt" < now() - interval '7 days')
            AND ($1::uuid IS NULL OR "vendorId" = $1::uuid)`,
        params,
      );
      await dsAny.query(
        `UPDATE ai_product_image_variants
            SET state = 'failed', "imageData" = NULL, "updatedAt" = now()
          WHERE state = 'generating'
            AND "createdAt" < now() - interval '10 minutes'
            AND ($1::uuid IS NULL OR "vendorId" = $1::uuid)`,
        params,
      );
      if (!vendorId) await this.aiImageReclaimOrphans();
      await this.aiImageRevokePublishedIfGovernanceOff(vendorId);
      return;
    }
    // Test doubles without raw SQL: bounded, imageData-free select.
    const repo = this.aiImageRepo();
    const now = Date.now();
    for (const state of ['preview', 'generating'] as const) {
      const rows = await repo.find({
        where: vendorId ? { vendorId, state } : { state },
        select: { id: true, state: true, createdAt: true, expiresAt: true },
        take: 500,
      });
      for (const r of rows) {
        const created = r.createdAt ? new Date(r.createdAt).getTime() : 0;
        const stale =
          state === 'generating'
            ? created && now - created > 10 * 60_000
            : (r.expiresAt && new Date(r.expiresAt).getTime() < now) ||
              (created && now - created > 7 * 24 * 3600_000);
        if (stale)
          await repo.update(
            { id: r.id, state },
            {
              state: state === 'preview' ? 'expired' : 'failed',
              imageData: null,
            },
          );
      }
    }
  }
  private async aiImageReclaimOrphans(): Promise<void> {
    try {
      const rows = await this.aiImageRepo().find({
        where: { state: 'approved' },
        select: {
          id: true,
          vendorId: true,
          productId: true,
          publishedUrl: true,
          requestedBy: true,
          createdAt: true,
        },
        take: 200,
      });
      const cutoff = Date.now() - 7 * 24 * 3600_000;
      for (const r of rows) {
        if (r.productId || !r.publishedUrl) continue;
        if (!r.createdAt || new Date(r.createdAt).getTime() > cutoff) continue;
        const refs = await this.products.count({
          where: { imageUrl: r.publishedUrl },
        });
        if (refs > 0) continue;
        const res = await this.aiImageRepo().update(
          { id: r.id, state: 'approved' },
          { state: 'expired', publishedUrl: null, imageData: null },
        );
        if (res.affected)
          await this.cleanupProductPhoto(r.publishedUrl, [r.requestedBy]);
      }
    } catch {
      /* sweep is best-effort; next hour retries */
    }
  }
  /** Notify8 P1-1 revocation: when the attestation exception is
   *  off/expired/out-of-scope, already-PUBLISHED AI images are
   *  withdrawn — product image cleared (default resolves at
   *  read), variant expired, stored file cleaned, audit row per
   *  variant. Turning the env off is no longer "no new publishes
   *  only". Bounded sweep, runs from the hourly expire sweep
   *  and vendor-scoped from status. */
  private async aiImageRevokePublishedIfGovernanceOff(
    vendorId?: string,
  ): Promise<number> {
    let revoked = 0;
    try {
      const rows = await this.aiImageRepo().find({
        where: vendorId
          ? { vendorId, state: 'approved' }
          : { state: 'approved' },
        select: {
          id: true,
          vendorId: true,
          productId: true,
          publishedUrl: true,
          requestedBy: true,
        },
        take: 200,
      });
      for (const r of rows) {
        const gov = aiImageAttestationGovernance(process.env, r.vendorId);
        if (gov.publishable) continue;
        if (r.productId && r.publishedUrl) {
          await this.products
            .update(
              {
                id: r.productId,
                vendorId: r.vendorId,
                imageUrl: r.publishedUrl,
              },
              // Product.imageUrl is typed string|undefined but the
              // column is nullable; null is the revoke write.
              {
                imageUrl: null,
                imageAiGenerated: false,
              } as never,
            )
            .catch(() => undefined);
        }
        const res = await this.aiImageRepo().update(
          { id: r.id, state: 'approved' },
          { state: 'expired', publishedUrl: null, imageData: null },
        );
        if (!res.affected) continue;
        revoked++;
        if (r.publishedUrl)
          await this.cleanupProductPhoto(r.publishedUrl, [r.requestedBy]);
        try {
          await this.audit.save(
            this.audit.create({
              actorId: r.requestedBy,
              action: 'ai_image.revoked_governance_off',
              resourceType: 'ai_product_image_variant',
              resourceId: r.id,
              details: {
                vendorId: r.vendorId,
                productId: r.productId ?? null,
                governanceReason: gov.reason,
              },
            }),
          );
        } catch {
          /* revocation itself already landed; audit best-effort here */
        }
      }
    } catch {
      /* sweep is best-effort; next hour/status retries */
    }
    return revoked;
  }
  async aiImageStatus(vendorId: string, userId: string, isAdmin = false) {
    const v = await this.assertAiImageVendor(vendorId, userId, isAdmin, [
      'products.create',
      'products.update',
    ]);
    const { config } = resolveAiImageProvider(process.env, fetch);
    const frozen = await this.aiImageFrozen();
    // Notify8 P1-1: publishability is part of "enabled" — the UI
    // must not offer generation/approval that can never publish.
    const governance = aiImageAttestationGovernance(process.env, vendorId);
    // Assistant-AI adv 2026-12-22: DB authority once, reused below —
    // attestation details must follow it, not the JWT isAdmin hint
    // (a demoted admin token on a vendor-owner account leaked them).
    const level = await this.productActorAuthority(userId, isAdmin);
    const enabled =
      config.enabled &&
      !frozen &&
      governance.publishable &&
      (level === 'platform-owner' || v.status === 'approved');
    await this.aiImageExpireStale(vendorId);
    const dayKey = cairoDayStr(new Date())!;
    const used = await this.aiImageRepo().count({
      where: { vendorId, dayKey },
    });
    const aiSelect = {
      id: true,
      vendorId: true,
      productId: true,
      state: true,
      provider: true,
      requestedBy: true,
      expiresAt: true,
      publishedUrl: true,
      dayKey: true,
      createdAt: true,
      updatedAt: true,
    } as const;
    const pending = await this.aiImageRepo().find({
      where: { vendorId, state: 'preview' },
      order: { createdAt: 'DESC' },
      take: 5,
      select: aiSelect,
    });
    const generating = await this.aiImageRepo().find({
      where: { vendorId, state: 'generating' },
      order: { createdAt: 'DESC' },
      take: 5,
      select: aiSelect,
    });
    const quotaRemaining = Math.max(0, config.dailyLimitPerActivity - used);
    return {
      state: enabled ? 'idle' : 'disabled',
      enabled,
      frozen,
      // Notify8 P1-1 governance visibility (owner/admin sees who
      // approved + scope + expiry; vendors see publishable only).
      publishable: governance.publishable,
      moderationMode: governance.mode,
      governanceReason: governance.reason,
      ...(level === 'platform-owner' || level === 'admin'
        ? {
            attestation: {
              approvedBy: governance.approvedBy,
              approvedAt: governance.approvedAt,
              scope: governance.scope,
              expiresAt: governance.expiresAt,
            },
          }
        : {}),
      messageAr: !governance.publishable
        ? 'نشر الصور المولّدة واقف دلوقتي لحد ما مالك المنصة يعتمد استثناء الإقرار الذاتي رسميًا — ارفع صورة بنفسك أو سيبها وهنحط صورة افتراضية.'
        : AI_IMAGE_STATE_AR[enabled ? 'idle' : 'disabled'],
      messageEn: !governance.publishable
        ? 'Publishing AI images is paused until the platform owner formally approves the self-attestation exception — upload your own photo or leave it for a default.'
        : AI_IMAGE_STATE_EN[enabled ? 'idle' : 'disabled'],
      labelAr: AI_IMAGE_LABEL_AR,
      labelEn: AI_IMAGE_LABEL_EN,
      dailyLimit: config.dailyLimitPerActivity,
      quotaRemaining,
      pending: pending.map((r) => this.aiImagePresent(r, quotaRemaining)),
      generating: generating.map((r) => this.aiImagePresent(r, quotaRemaining)),
    };
  }
  /** معاينة واحدة بعينها (بعد مطابقة النموذج) — لا قائمة base64. */
  async aiImagePreview(
    vendorId: string,
    variantId: string,
    userId: string,
    isAdmin = false,
  ) {
    await this.assertAiImageVendor(vendorId, userId, isAdmin, [
      'products.create',
      'products.update',
    ]);
    if (!UUID_RE.test(variantId))
      throw new NotFoundException('الصورة المعلّقة غير موجودة');
    const row = await this.aiImageRepo().findOne({ where: { id: variantId } });
    if (!row || row.vendorId !== vendorId || row.state !== 'preview')
      throw new NotFoundException('الصورة المعلّقة غير موجودة');
    return this.aiImagePresent(row, 0, true);
  }
  async generateAiProductImage(
    vendorId: string,
    userId: string,
    body: AiImageBodyDto,
    isAdmin = false,
  ) {
    const v = await this.assertAiImageVendor(
      vendorId,
      userId,
      isAdmin,
      ['products.create', 'products.update'],
      true,
    );
    // Coverage AI-P2-4: rejected attempts (disabled/blocked/quota)
    // also cost DB counts — cap attempts per user per hour.
    this.limiter ??= sharedLimiter();
    if (
      !(await this.limiter.reserve(`ai-image-attempt:${userId}`, 30, 3600_000))
    ) {
      throw new BadRequestException(
        'طلبات توليد كتير في وقت قصير — استنى شوية وحاول تاني، أو ارفع صورة بنفسك.',
      );
    }
    const { config, provider } = resolveAiImageProvider(process.env, fetch);
    const dayKey = cairoDayStr(new Date())!;
    const usedBefore = await this.aiImageRepo().count({
      where: { vendorId, dayKey },
    });
    const base = {
      publishable: false,
      labelAr: AI_IMAGE_LABEL_AR,
      labelEn: AI_IMAGE_LABEL_EN,
      imageUrl: null as string | null,
      variantId: null as string | null,
      quotaRemaining: Math.max(0, config.dailyLimitPerActivity - usedBefore),
      messageEn: AI_IMAGE_STATE_EN.disabled,
    };
    const governance = aiImageAttestationGovernance(process.env, vendorId);
    if (
      !config.enabled ||
      provider.name === 'none' ||
      !governance.publishable ||
      (await this.aiImageFrozen())
    ) {
      // Notify8 P1-1: no quota burn / provider cost for an image
      // that could never be published.
      return {
        ...base,
        state: 'disabled',
        publishable: governance.publishable,
        messageAr: !governance.publishable
          ? 'نشر الصور المولّدة واقف دلوقتي لحد ما مالك المنصة يعتمد استثناء الإقرار الذاتي رسميًا — مش هنولّد صورة مش هتتنشر ولا هنحرق حصتك. ارفع صورة بنفسك أو سيبها وهنحط صورة افتراضية.'
          : AI_IMAGE_STATE_AR.disabled,
      };
    }
    const nameAr = typeof body?.nameAr === 'string' ? body.nameAr.trim() : '';
    const description =
      typeof body?.description === 'string' ? body.description : null;
    let productId: string | null = null;
    let boundName = nameAr;
    let boundDescription = description;
    if (typeof body?.productId === 'string' && body.productId) {
      if (!UUID_RE.test(body.productId))
        throw new NotFoundException('المنتج غير موجود');
      const p = await this.products.findOne({ where: { id: body.productId } });
      if (!p || p.vendorId !== vendorId)
        throw new NotFoundException('المنتج غير موجود');
      productId = p.id;
      // Coverage AI-P2-6: an image approved onto an existing product
      // is generated from THAT product's stored name/description —
      // free text cannot describe a different thing onto it.
      boundName = (p.nameAr || '').trim() || nameAr;
      boundDescription = p.description ?? description;
    }
    const cat = v.categoryId
      ? await this.cats.findOne({ where: { id: v.categoryId } })
      : null;
    const prompt = buildAiImagePrompt({
      nameAr: boundName,
      description: boundDescription,
      categoryName: cat?.nameAr ?? null,
    });
    if (!prompt)
      throw new BadRequestException(
        'اكتب اسم المنتج من غير طلب أشخاص أو شعارات أو نصوص في الصورة، عشان نولّد صورة منتج بس.',
      );
    await this.aiImageExpireStale(vendorId);
    // حجز ذرّي قبل الشبكة: قفل استشاري على اليوم يسرّع كل الحجوزات
    // (نشاط/مالك/عام/تزامن) فلا سباق يعدّي السقف، والصف generating
    // نفسه هو عدّاد المحاولة — الفشل يستهلك حصة كمان (P1-1).
    const reserve = async (
      repo: ReturnType<CatalogService['aiImageRepo']>,
    ): Promise<AiProductImageVariant | null> => {
      const usedActivity = await repo.count({ where: { vendorId, dayKey } });
      const usedGlobal = await repo.count({ where: { dayKey } });
      let ownerVendorIds = [vendorId];
      try {
        const mine = await this.vendors.find({
          where: { ownerId: v.ownerId },
          select: { id: true },
        });
        if (mine?.length) ownerVendorIds = mine.map((x) => x.id);
      } catch {
        /* حارس وحدة بلا find: النشاط الحالي بس */
      }
      let usedOwner = 0;
      for (const id of ownerVendorIds)
        usedOwner += await repo.count({ where: { vendorId: id, dayKey } });
      const generating = await repo.count({
        where: { vendorId, state: 'generating' },
      });
      const generatingGlobal = await repo.count({
        where: { state: 'generating' },
      });
      if (
        usedActivity >= config.dailyLimitPerActivity ||
        usedGlobal >= config.dailyLimitGlobal ||
        usedOwner >= config.dailyLimitPerOwner ||
        generating >= 1 ||
        generatingGlobal >= 3
      )
        return null;
      return repo.save(
        repo.create({
          vendorId,
          productId,
          requestedBy: userId,
          state: 'generating',
          provider: provider.name,
          prompt,
          imageData: null,
          expiresAt: new Date(Date.now() + 7 * 24 * 3600_000),
          dayKey,
        }),
      );
    };
    let row: AiProductImageVariant | null = null;
    const dsAny = this.ds as unknown as {
      transaction?: (
        fn: (tx: {
          query: (q: string, p: unknown[]) => Promise<unknown>;
          getRepository: (e: unknown) => unknown;
        }) => Promise<AiProductImageVariant | null>,
      ) => Promise<AiProductImageVariant | null>;
    };
    if (typeof dsAny.transaction === 'function') {
      row = await dsAny.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `ai-image:${dayKey}`,
        ]);
        return reserve(
          tx.getRepository(AiProductImageVariant) as ReturnType<
            CatalogService['aiImageRepo']
          >,
        );
      });
    } else {
      row = await reserve(this.aiImageRepo());
    }
    if (!row) {
      return {
        ...base,
        state: 'quota_exhausted',
        quotaRemaining: 0,
        messageAr: AI_IMAGE_STATE_AR.quota_exhausted,
      };
    }
    const reserved = row;
    // Coverage AI-P2-5: a finish that matches no row (cancelled /
    // expired mid-generation) must not present a phantom preview.
    const finish = async (
      patch: Partial<AiProductImageVariant>,
    ): Promise<boolean> => {
      const repo = this.aiImageRepo() as unknown as {
        update?: (c: unknown, p: unknown) => Promise<{ affected?: number }>;
        save: (r: AiProductImageVariant) => Promise<unknown>;
      };
      if (repo.update) {
        const res = await repo.update(
          { id: reserved.id, state: 'generating' },
          patch,
        );
        if (!res.affected) return false;
      }
      Object.assign(reserved, patch);
      if (!repo.update) await repo.save(reserved);
      return true;
    };
    try {
      const { imageUrl } = await provider.generate(
        prompt,
        AbortSignal.timeout(60_000),
      );
      const checked = assertAiImageDataUrl(imageUrl);
      const bytes = Buffer.from(checked.split(',', 2)[1] ?? '', 'base64');
      if (!screenAiImageOutput(bytes).ok)
        throw new Error('cloudflare-ai-bad-image');
      const landed = await finish({ state: 'preview', imageData: checked });
      if (!landed) {
        return {
          ...base,
          variantId: row.id,
          state: 'cancelled',
          quotaRemaining: Math.max(0, base.quotaRemaining - 1),
          messageAr: AI_IMAGE_STATE_AR.cancelled,
          messageEn: AI_IMAGE_STATE_EN.cancelled,
        };
      }
    } catch (e) {
      const state =
        e instanceof AiImageQuotaError ? 'quota_exhausted' : 'failed';
      await finish({ state: 'failed', imageData: null });
      return {
        ...base,
        variantId: row.id,
        state,
        quotaRemaining: Math.max(0, base.quotaRemaining - 1),
        messageAr: AI_IMAGE_STATE_AR[state],
      };
    }
    if (userId !== v.ownerId) {
      try {
        await this.notify(
          v.ownerId,
          'ai_image',
          'صورة منتج مولّدة بانتظار المراجعة',
          'موظف في نشاطك ولّد صورة منتج بالذكاء الاصطناعي — مش هتتنشر إلا بموافقة صريحة.',
          { vendorId, variantId: row.id },
        );
      } catch {
        /* إشعار اختياري لا يكسر التوليد */
      }
    }
    return this.aiImagePresent(row, Math.max(0, base.quotaRemaining - 1), true);
  }
  private async aiImageVariantForDecision(
    vendorId: string,
    variantId: string,
    userId: string,
    isAdmin: boolean,
  ) {
    const v = await this.assertAiImageVendor(
      vendorId,
      userId,
      isAdmin,
      'products.update',
      true,
    );
    if (!UUID_RE.test(variantId))
      throw new NotFoundException('الصورة المعلّقة غير موجودة');
    const row = await this.aiImageRepo().findOne({ where: { id: variantId } });
    if (!row || row.vendorId !== vendorId)
      throw new NotFoundException('الصورة المعلّقة غير موجودة');
    if (
      row.state === 'preview' &&
      row.expiresAt &&
      new Date(row.expiresAt).getTime() < Date.now()
    ) {
      await this.aiImageExpireStale(vendorId);
      throw new BadRequestException(
        'المعاينة دي انتهت — ولّد غيرها لو عاوز صورة جديدة.',
      );
    }
    if (row.state !== 'preview') {
      throw new BadRequestException(
        'الصورة دي اتاخد قرار فيها قبل كده — ولّد غيرها لو عاوز صورة جديدة.',
      );
    }
    return { row, vendor: v };
  }
  /* CATALOG-EXTRA P1-5: claim the decision with ONE conditional
   * UPDATE (preview -> approved/rejected). A parallel approve+reject
   * (or double approve) now has exactly one winner; the loser gets
   * the already-decided 400 and never uploads/publishes. P2-14:
   * imageData is cleared on decision — the base64 preview is not
   * retained forever beside publishedUrl / after rejection. */
  private async claimAiImageDecision(
    row: AiProductImageVariant,
    state: 'approved' | 'rejected',
    userId: string,
    publishedUrl?: string,
  ): Promise<boolean> {
    const res = await this.aiImageRepo().update(
      { id: row.id, state: 'preview' },
      {
        state,
        imageData: '',
        ...(publishedUrl ? { publishedUrl } : {}),
        decidedBy: userId,
        decidedAt: new Date(),
      },
    );
    return !!res.affected;
  }
  private aiImageAlreadyDecided(): BadRequestException {
    return new BadRequestException(
      'الصورة دي اتاخد قرار فيها قبل كده — ولّد غيرها لو عاوز صورة جديدة.',
    );
  }
  /** الموافقة الصريحة وحدها تنشر: حجز القرار ذريًا أولًا ثم رفع
   *  لتخزين الصور وكتابة الرابط على المنتج (إن وُجد). فشل الرفع
   *  بعد الحجز يرجّعها معلّقة (بلا نشر كاذب) بشرط بقاء الحجز لنا. */
  async approveAiProductImage(
    vendorId: string,
    variantId: string,
    userId: string,
    isAdmin = false,
    attestation?: {
      confirmNoPeopleOrBrands?: unknown;
      confirmMatchesProduct?: unknown;
    },
  ) {
    // Assistant-AI adv 2026-12-22: authorise FIRST — governance /
    // attestation state was revealed to callers with no rights on
    // this vendor/variant (same oracle class as translation freeze).
    const { row, vendor } = await this.aiImageVariantForDecision(
      vendorId,
      variantId,
      userId,
      isAdmin,
    );
    // Notify7 P1-1 explicit limit: no free local vision moderator
    // exists in this stack (output screening sees metadata/
    // dimensions, never pixels), so self-attestation publishing
    // is an exception the platform owner must explicitly approve
    // (AI_IMAGE_OWNER_APPROVED_SELF_ATTESTATION=true). Without
    // that recorded approval, approval is refused — preview and
    // reject still work, nothing publishes on attestation alone.
    const governance = aiImageAttestationGovernance(process.env, vendorId);
    if (
      aiImageModerationMode(process.env, vendorId) !==
      'owner-approved-self-attestation'
    ) {
      throw new BadRequestException(
        'نشر الصور المولّدة واقف دلوقتي: مفيش فحص آلي لمحتوى الصورة نفسها، واعتمادها بإقرار صاحبها بس محتاج موافقة صريحة من مالك المنصة الأول. ارفع صورة بنفسك أو سيبها وهنحط صورة افتراضية.',
      );
    }
    if (
      attestation?.confirmNoPeopleOrBrands !== true ||
      attestation?.confirmMatchesProduct !== true
    ) {
      throw new BadRequestException(
        'راجع الصورة كويس وأكد إنها شبه منتجك فعلًا ومفيهاش أشخاص أو شعارات أو نصوص قبل ما توافق على نشرها.',
      );
    }
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(
      row.imageData ?? '',
    );
    if (!m)
      throw new BadRequestException(
        'الصورة المعلّقة مش صالحة للنشر — ولّد غيرها.',
      );
    const buffer = Buffer.from(m[2], 'base64');
    if (!(await this.claimAiImageDecision(row, 'approved', userId)))
      throw this.aiImageAlreadyDecided();
    let up: { url: string };
    try {
      up = await this.uploads.uploadPhoto(
        userId,
        {
          buffer,
          mimetype: m[1],
          size: buffer.length,
          originalname: 'ai-product-image',
        },
        'product',
      );
    } catch (e) {
      // Roll the claim back to preview (only if still our claim:
      // approved by us with no publishedUrl yet) and restore data.
      await this.aiImageRepo().update(
        { id: row.id, state: 'approved', decidedBy: userId },
        {
          state: 'preview',
          imageData: row.imageData,
          decidedBy: null,
          decidedAt: null,
        },
      );
      throw e;
    }
    // Coverage AI-P1-3: everything after the upload is one
    // all-or-nothing step from the vendor's view — any failure
    // rolls the claim back to preview (imageData restored), removes
    // the orphan upload, and rethrows so approval can be retried.
    let oldImageUrl: string | null | undefined;
    let oldImageAi = false;
    try {
      const linked = await this.aiImageRepo().update(
        { id: row.id, state: 'approved', decidedBy: userId },
        { publishedUrl: up.url },
      );
      if (!linked.affected) throw this.aiImageAlreadyDecided();
      if (row.productId) {
        const p = await this.products.findOne({
          where: { id: row.productId },
        });
        if (!p || p.vendorId !== vendorId)
          throw new NotFoundException('المنتج غير موجود');
        oldImageUrl = p.imageUrl;
        oldImageAi = !!p.imageAiGenerated;
        // Notify7 P2-6: partial UPDATE of the two image fields
        // only — save(p) rewrote the whole stale entity and
        // silently clobbered a concurrent price/name/stock edit.
        const upd = await this.products.update(
          { id: p.id, vendorId },
          { imageUrl: up.url, imageAiGenerated: true },
        );
        if (!upd.affected) throw new NotFoundException('المنتج غير موجود');
      }
      // Notify7 P1-1: the attestation audit row is part of the
      // all-or-nothing publish — if it cannot be written, the
      // publish rolls back (below) instead of the old silent
      // catch that left an unattested publish with no record.
      await this.audit.save(
        this.audit.create({
          actorId: userId,
          action: 'ai_image.approved',
          resourceType: 'ai_product_image_variant',
          resourceId: row.id,
          details: {
            vendorId,
            productId: row.productId ?? null,
            attestedNoPeopleOrBrands: true,
            attestedMatchesProduct: true,
            moderationMode: 'owner-approved-self-attestation',
            // Notify8 P1-1: who approved the exception, when, and
            // under what scope/expiry — recorded on every publish.
            attestationApprovedBy: governance.approvedBy,
            attestationApprovedAt: governance.approvedAt,
            attestationScope: governance.scope,
            attestationExpiresAt: governance.expiresAt,
          },
        }),
      );
    } catch (e) {
      // Restore the product's previous image if we linked ours
      // before a later step (e.g. audit) failed.
      if (row.productId && oldImageUrl !== undefined) {
        await this.products
          .update({ id: row.productId, vendorId, imageUrl: up.url }, {
            imageUrl: oldImageUrl,
            imageAiGenerated: oldImageAi,
          } as never)
          .catch(() => undefined);
      }
      await this.aiImageRepo()
        .update(
          { id: row.id, state: 'approved', decidedBy: userId },
          {
            state: 'preview',
            imageData: row.imageData,
            publishedUrl: null,
            decidedBy: null,
            decidedAt: null,
          },
        )
        .catch(() => undefined);
      await this.cleanupProductPhoto(up.url, [userId]);
      throw e;
    }
    row.state = 'approved';
    row.publishedUrl = up.url;
    row.imageData = '';
    row.decidedBy = userId;
    if (oldImageUrl && oldImageUrl !== up.url)
      await this.cleanupProductPhoto(oldImageUrl, [userId]);
    if (userId !== vendor.ownerId) {
      try {
        await this.notify(
          vendor.ownerId,
          'ai_image',
          'اتنشرت صورة مولّدة بالذكاء الاصطناعي',
          'موظف في نشاطك وافق على صورة منتج مولّدة بالذكاء الاصطناعي واتنشرت بوسمها.',
          { vendorId, variantId: row.id },
        );
      } catch {
        /* إشعار اختياري */
      }
    }
    const dayKey = cairoDayStr(new Date())!;
    const used = await this.aiImageRepo().count({
      where: { vendorId, dayKey },
    });
    const { config } = resolveAiImageProvider(process.env, fetch);
    return this.aiImagePresent(
      row,
      Math.max(0, config.dailyLimitPerActivity - used),
    );
  }
  /** Coverage AI-P2-2: real cancel for generating/preview rows.
   *  Conditional update wins/loses against finish/approve races;
   *  a generating row cancelled here makes finish() affect 0. */
  async cancelAiProductImage(
    vendorId: string,
    variantId: string,
    userId: string,
    isAdmin = false,
  ) {
    await this.assertAiImageVendor(vendorId, userId, isAdmin, [
      'products.create',
      'products.update',
    ]);
    if (!UUID_RE.test(variantId))
      throw new NotFoundException('الصورة المعلّقة غير موجودة');
    const row = await this.aiImageRepo().findOne({
      where: { id: variantId },
      select: { id: true, vendorId: true, state: true },
    });
    if (!row || row.vendorId !== vendorId)
      throw new NotFoundException('الصورة المعلّقة غير موجودة');
    if (row.state !== 'generating' && row.state !== 'preview')
      throw this.aiImageAlreadyDecided();
    const res = await this.aiImageRepo().update(
      { id: row.id, state: row.state },
      {
        state: 'rejected',
        imageData: null,
        decidedBy: userId,
        decidedAt: new Date(),
      },
    );
    if (!res.affected) throw this.aiImageAlreadyDecided();
    return {
      variantId: row.id,
      state: 'cancelled',
      publishable: false,
      imageUrl: null,
      messageAr: AI_IMAGE_STATE_AR.cancelled,
      messageEn: AI_IMAGE_STATE_EN.cancelled,
    };
  }
  async rejectAiProductImage(
    vendorId: string,
    variantId: string,
    userId: string,
    isAdmin = false,
  ) {
    const { row } = await this.aiImageVariantForDecision(
      vendorId,
      variantId,
      userId,
      isAdmin,
    );
    if (!(await this.claimAiImageDecision(row, 'rejected', userId)))
      throw this.aiImageAlreadyDecided();
    row.state = 'rejected';
    row.imageData = '';
    row.decidedBy = userId;
    return {
      ...this.aiImagePresent(row, 0),
      imageUrl: null,
      messageAr: AI_IMAGE_STATE_AR.rejected,
    };
  }
  /** هل الرابط صورة AI معتمدة لهذا النشاط؟ (حفظ منتج جديد بعد موافقة) */
  private async aiImageUrlIsGenerated(
    vendorId: string,
    url: unknown,
  ): Promise<boolean> {
    if (typeof url !== 'string' || !url) return false;
    try {
      const row = await this.aiImageRepo().findOne({
        where: { vendorId, state: 'approved', publishedUrl: url },
      });
      return !!row;
    } catch {
      return false;
    }
  }

  /** Coverage TR-P1-4: translation lifecycle states are visible to
   *  the content owner (pending/failed/stale + reason + manual),
   *  with retry and manual edit — not written-and-forgotten. */
  private async assertTranslationVendor(
    vendorId: string,
    userId: string,
    isAdmin: boolean,
    perm: string | string[],
  ) {
    return this.assertAiImageVendor(vendorId, userId, isAdmin, perm);
  }
  private translationItem(p: Product, stored: ContentTranslation[]) {
    const derived = describeContentTranslations(
      'products',
      p as unknown as Record<string, unknown>,
    );
    const byKey = new Map(stored.map((r) => [`${r.field}|${r.targetLang}`, r]));
    return {
      productId: p.id,
      nameAr: p.nameAr,
      nameEn: p.nameEn ?? null,
      description: p.description ?? null,
      descriptionAr: p.descriptionAr ?? null,
      descriptionEn: p.descriptionEn ?? null,
      translations: derived.map((d) => {
        const row = byKey.get(`${d.field}|${d.targetLang}`);
        return {
          field: d.field,
          sourceLang: d.sourceLang,
          targetLang: d.targetLang,
          status: row?.status ?? d.status,
          manual: row?.manual ?? d.manual,
          failureReason: row?.failureReason ?? d.failureReason,
          attemptAt: row?.attemptAt ?? d.attemptAt,
          dictVersion: row?.dictVersion ?? d.dictVersion ?? null,
          // Notify8 P2-1: a preserved stale manual translation is
          // shown from the lifecycle row (recoverable), not the
          // fresh generation that replaced it in the twin.
          translatedText:
            row?.status === 'stale' && row?.manual && row?.translatedText
              ? row.translatedText
              : d.translatedText,
        };
      }),
    };
  }
  async translationStatus(vendorId: string, userId: string, isAdmin = false) {
    await this.assertTranslationVendor(vendorId, userId, isAdmin, [
      'products.create',
      'products.update',
    ]);
    const frozen = await expansionTranslationFrozen(
      this.ds.getRepository(AppConfig),
    ).catch(() => false);
    setTranslationFrozenCache(frozen);
    const products = await this.products.find({
      where: { vendorId },
      order: { updatedAt: 'DESC' },
      take: 100,
    });
    let stored: ContentTranslation[] = [];
    try {
      stored = products.length
        ? await this.ds.getRepository(ContentTranslation).find({
            where: {
              entityTable: 'products',
              entityId: In(products.map((x) => x.id)),
            },
          })
        : [];
    } catch {
      stored = [];
    }
    let lastFailure: unknown = null;
    try {
      const row = await this.ds
        .getRepository(AppConfig)
        .findOne({ where: { key: 'translation-lifecycle-last-failure' } });
      lastFailure = row?.value ?? null;
    } catch {
      lastFailure = null;
    }
    return {
      frozen,
      dictVersion: CONTENT_I18N_DICT_VERSION,
      lastFailure,
      items: products.map((p) =>
        this.translationItem(
          p,
          stored.filter((r) => r.entityId === p.id),
        ),
      ),
    };
  }
  private async translationProduct(
    vendorId: string,
    productId: string,
    userId: string,
    isAdmin: boolean,
  ): Promise<Product> {
    await this.assertTranslationVendor(
      vendorId,
      userId,
      isAdmin,
      'products.update',
    );
    if (!UUID_RE.test(productId))
      throw new NotFoundException('المنتج غير موجود');
    const p = await this.products.findOne({ where: { id: productId } });
    if (!p || p.vendorId !== vendorId)
      throw new NotFoundException('المنتج غير موجود');
    return p;
  }
  /** Adv7-sec P2-2: one frozen gate for BOTH translation writes.
   *  Retry checked expansionTranslationFrozen, manual edit did
   *  not — the owner's control-centre freeze could be bypassed
   *  by hand-editing the same fields. */
  private async assertTranslationNotFrozen(): Promise<void> {
    const frozen = await expansionTranslationFrozen(
      this.ds.getRepository(AppConfig),
    ).catch(() => false);
    setTranslationFrozenCache(frozen);
    if (frozen)
      throw new BadRequestException(
        'الترجمة متجمدة من مركز التحكم دلوقتي — الأصل ظاهر مع توضيح لغته لحد ما تتفك.',
      );
  }
  /** Adv7-sec P2-2: persist ONLY the translation fields a write
   *  changed (patch update + reload), never a full-entity save —
   *  the old save(p) could resurrect stock/price a concurrent
   *  order/edit had just moved (same F-09 class updateProduct
   *  already avoids), and neither write left an audit row. */
  private async saveTranslationPatch(
    p: Product,
    before: Record<string, unknown>,
    actorId: string,
    action: string,
    details: Record<string, unknown>,
  ): Promise<Product> {
    const fields = [
      'nameAr',
      'nameEn',
      'description',
      'descriptionAr',
      'descriptionEn',
    ] as const;
    const patch: Partial<Pick<Product, (typeof fields)[number]>> = {};
    const changed: string[] = [];
    for (const f of fields) {
      if ((p[f] ?? null) !== (before[f] ?? null)) {
        (patch as Record<string, unknown>)[f] = p[f] ?? null;
        changed.push(f);
      }
    }
    let saved = p;
    if (changed.length) {
      await this.products.update({ id: p.id }, patch);
      saved = (await this.products.findOne({ where: { id: p.id } })) ?? p;
    }
    await this.writeAudit(actorId, action, 'product', saved.id, saved.nameAr, {
      vendorId: saved.vendorId,
      changedFields: changed,
      ...details,
    });
    return saved;
  }
  private translationSnapshot(p: Product): Record<string, unknown> {
    return {
      nameAr: p.nameAr,
      nameEn: p.nameEn ?? null,
      description: p.description ?? null,
      descriptionAr: p.descriptionAr ?? null,
      descriptionEn: p.descriptionEn ?? null,
    };
  }
  async retryProductTranslation(
    vendorId: string,
    productId: string,
    userId: string,
    isAdmin = false,
    field?: unknown,
  ) {
    // Adv8 api-matrix P2-3: authorisation BEFORE the freeze check
    // (same order as edit) — an unauthorised caller must not learn
    // the owner's translation-freeze state from the error.
    const p = await this.translationProduct(
      vendorId,
      productId,
      userId,
      isAdmin,
    );
    await this.assertTranslationNotFrozen();
    const before = this.translationSnapshot(p);
    const regen = (side: string) => {
      if (side === 'nameEn')
        p.nameEn = bilingualPair(p.nameAr, null).en || null;
      else if (side === 'nameAr')
        p.nameAr = bilingualPair(null, p.nameEn).ar || p.nameAr;
      else if (side === 'descriptionEn')
        p.descriptionEn =
          bilingualPair(p.descriptionAr || p.description, null).en || null;
      else if (side === 'descriptionAr')
        p.descriptionAr = bilingualPair(null, p.descriptionEn).ar || null;
    };
    if (typeof field === 'string' && field) {
      if (
        !['nameAr', 'nameEn', 'descriptionAr', 'descriptionEn'].includes(field)
      )
        throw new BadRequestException('حقل الترجمة مش معروف.');
      regen(field);
    } else {
      // Fill only missing / wrong-language sides; manual text stays.
      if (!p.nameEn || detectContentLang(p.nameEn) === 'ar') regen('nameEn');
      if (!p.descriptionEn && (p.description || p.descriptionAr))
        regen('descriptionEn');
      if (!p.descriptionAr && p.descriptionEn) regen('descriptionAr');
    }
    const saved = await this.saveTranslationPatch(
      p,
      before,
      userId,
      'product.translation_retried',
      { requestedField: typeof field === 'string' && field ? field : null },
    );
    return this.translationItem(saved, []);
  }
  async editProductTranslation(
    vendorId: string,
    productId: string,
    userId: string,
    isAdmin = false,
    body?: { field?: unknown; text?: unknown },
  ) {
    const p = await this.translationProduct(
      vendorId,
      productId,
      userId,
      isAdmin,
    );
    // Adv7-sec P2-2: manual edit respects the owner freeze too
    // (checked after authorisation, unlike retry's older order).
    await this.assertTranslationNotFrozen();
    const field = body?.field;
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (
      field !== 'nameAr' &&
      field !== 'nameEn' &&
      field !== 'descriptionAr' &&
      field !== 'descriptionEn'
    )
      throw new BadRequestException('حقل الترجمة مش معروف.');
    if (!text) throw new BadRequestException('اكتب نص الترجمة الأول.');
    // Adv7-sec P2-2: nameAr/descriptionAr are the product's real
    // name/description, not a side channel around updateProduct —
    // same text-length validation (assertProductTextLengths) and
    // the same PRODUCT_*_MAX ceilings for the English twins.
    if (field === 'nameAr') this.assertProductTextLengths({ nameAr: text });
    else if (field === 'descriptionAr')
      this.assertProductTextLengths({ description: text });
    else if (
      text.length >
      (field === 'nameEn' ? PRODUCT_NAME_MAX : PRODUCT_DESCRIPTION_MAX)
    )
      throw new BadRequestException('نص الترجمة طويل أوي — اختصره.');
    const before = this.translationSnapshot(p);
    (p as unknown as Record<string, unknown>)[field] = text;
    if (field === 'descriptionAr' && !p.description) p.description = text;
    const saved = await this.saveTranslationPatch(
      p,
      before,
      userId,
      'product.translation_edited',
      {
        field,
        before:
          typeof before[field] === 'string'
            ? before[field].slice(0, 255)
            : null,
        after: text.slice(0, 255),
      },
    );
    return this.translationItem(saved, []);
  }
  /** Coverage TR-P2-2: hourly retry of failed/stale/pending and
   *  old-dictionary product translations (bounded, frozen-aware). */
  private async translationRetrySweep(): Promise<void> {
    const frozen = await expansionTranslationFrozen(
      this.ds.getRepository(AppConfig),
    ).catch(() => false);
    setTranslationFrozenCache(frozen);
    if (frozen) return;
    const rows = await this.ds
      .getRepository(ContentTranslation)
      .find({
        where: [
          { entityTable: 'products', status: 'failed' },
          { entityTable: 'products', status: 'stale' },
          { entityTable: 'products', status: 'pending' },
        ],
        take: 50,
      })
      .catch(() => [] as ContentTranslation[]);
    const ids = [
      ...new Set(rows.map((r) => r.entityId).filter(Boolean)),
    ] as string[];
    for (const id of ids.slice(0, 20)) {
      const p = await this.products.findOne({ where: { id } });
      if (!p) continue;
      const before = JSON.stringify([
        p.nameAr,
        p.nameEn,
        p.descriptionAr,
        p.descriptionEn,
      ]);
      if (!p.nameEn || detectContentLang(p.nameEn) === 'ar')
        p.nameEn = bilingualPair(p.nameAr, null).en || null;
      if (!p.descriptionEn && (p.description || p.descriptionAr))
        p.descriptionEn =
          bilingualPair(p.descriptionAr || p.description, null).en || null;
      if (!p.descriptionAr && p.descriptionEn)
        p.descriptionAr = bilingualPair(null, p.descriptionEn).ar || null;
      // Stale generated twins regenerate from the current source.
      for (const r of rows.filter((x) => x.entityId === id && !x.manual)) {
        if (r.field === 'nameEn')
          p.nameEn = bilingualPair(p.nameAr, null).en || p.nameEn;
        if (r.field === 'descriptionEn')
          p.descriptionEn =
            bilingualPair(p.descriptionAr || p.description, null).en ||
            p.descriptionEn;
        if (r.field === 'descriptionAr')
          p.descriptionAr =
            bilingualPair(null, p.descriptionEn).ar || p.descriptionAr;
      }
      if (
        JSON.stringify([
          p.nameAr,
          p.nameEn,
          p.descriptionAr,
          p.descriptionEn,
        ]) !== before
      )
        await this.products.save(p).catch(() => undefined);
    }
  }

  async createProduct(
    vendorId: string,
    ownerId: string,
    dto: ProductDto,
    isAdmin = false,
  ) {
    this.assertProductTextLengths(dto);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // F32 api-contract (F7): the platform owner may stock any vendor's
    // shelf — CreateProductGuard already passes admins (permissions
    // '*'), so the service refusing them with 'النشاط ده مش بتاعك' was a
    // guard/service contradiction. The vendor himself still may only
    // stock his own business.
    if (
      v.ownerId !== ownerId &&
      !isAdmin &&
      !(await this.teamHasProductPerm(ownerId, vendorId, 'products.create'))
    ) {
      throw new ForbiddenException('النشاط ده مش بتاعك');
    }
    // Fix round 18 (B-05, OBS-2): a suspended vendor takes no new stock —
    // same 400 as the order path (createOrder). Delete stays allowed.
    // تدفق التفعيل (2026-12-10): قبل الموافقة/الدفع مفيش صلاحيات
    // تاجر (403) — البوابة قبل فحص الإيقاف عشان الرسالة تبقى واضحة.
    if (!isAdmin) await this.people.assertFirstSubscriptionPaid(vendorId);
    if (v.status === 'suspended')
      throw new BadRequestException(
        'النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي',
      );
    // تجميد النشاط (أحمد 2026-12-11): قراءة فقط — لا رفع منتجات
    // (إنشاء/استيراد) للتاجر وفريقه؛ المالك مستثنى.
    if (!isAdmin && isActivityFrozen(v))
      throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
    // أحمد 2026-12-09 (قسم واحد لكل تاجر): منتج التاجر في قسمه بس.
    if (dto.categoryId !== v.categoryId) {
      throw new BadRequestException(
        'المنتج لازم يكون في قسم نشاطك — التاجر قسم واحد بس',
      );
    }
    // D-16-01 (audit-decisions-6): نشر المنتجات محظور في قسمي
    // الحكومي والأخبار بس — دليل/قراءة، مفيش منتجات تُنشر فيهم.
    // الحارس أضيق عمدًا من isNoPaymentCategorySlug: العقارات
    // والوظائف والمبوبة والسيارات بلا دفع لكن النشر فيها مسموح
    // (العقارات بالذات — three-changes T5 بيتعمد 201 لمنتج عقاري).
    const cat = v.categoryId
      ? await this.cats.findOne({ where: { id: v.categoryId } })
      : null;
    if (isNoProductPublishCategorySlug(cat?.slug)) {
      throw new BadRequestException(
        'لا يمكن نشر منتجات في هذا القسم — القسم الحكومي والأخبار دليل وقراءة فقط',
      );
    }
    // عقد المنتج (F1): سعر>0 + وصف اختياري + oldPrice>السعر + صورة
    // آمنة — على التاجر والموظف المخول والمالك والإعداد الأولي كلهم
    // (كلهم يمرون من هنا)، فلا صفر/سالب يصل DB أو التقارير.
    const contractErr = productContractError(dto);
    if (contractErr) throw new BadRequestException(contractErr);
    const { sizes, sizePrices, extras, expiryDate, ...rest } =
      dto as ProductDto & {
        sizes?: string[] | string | null;
      };
    const normSizePrices = normalizeSizePrices(sizePrices);
    // ADV7 P2-F1: sizes and sizePrices can never diverge — every
    // priced size is also a listed size (union), so clearing or
    // trimming `sizes` alone cannot strand a priced size and kill
    // the product at order time. Clearing BOTH still clears all.
    const normSizes = (() => {
      const base = normalizeSizes(sizes) ?? [];
      const union = [
        ...base,
        ...(normSizePrices ?? [])
          .map((x) => x.size)
          .filter((x) => !base.includes(x)),
      ];
      return union.length ? union : null;
    })();
    const description =
      typeof rest.description === 'string' ? rest.description.trim() : '';
    const imageAiGenerated = await this.aiImageUrlIsGenerated(
      vendorId,
      rest.imageUrl,
    );
    const productEntity = this.products.create({
      ...rest,
      menuSection: rest.menuSection?.trim() || null,
      menuSectionEn:
        rest.menuSectionEn?.trim() ||
        (rest.menuSection?.trim()
          ? bilingualPair(rest.menuSection.trim(), null).en
          : null) ||
        null,
      sortOrder: rest.sortOrder ?? 0,
      batchCode: rest.batchCode?.trim() || null,
      vendorId,
      sizes: normSizes,
      sizePrices: normSizePrices,
      extras: normalizeProductExtras(extras),
      expiryDate: normalizeExpiryDate(expiryDate),
      nameAr: rest.nameAr.trim(),
      description,
      price: roundPrice(rest.price),
      oldPrice: rest.oldPrice != null ? roundPrice(rest.oldPrice) : null,
      // بلا صورة يُقبل ويُعيَّن افتراضي مناسب للوصف/القسم/النوع؛
      // صاحب الصورة يحتفظ بها كما هي.
      imageUrl: resolveProductImageForWrite(rest.imageUrl, {
        nameAr: rest.nameAr,
        description,
        categorySlug: cat?.slug ?? null,
        categoryName: cat?.nameAr ?? null,
        kind: rest.kind ?? 'product',
      }),
      quantityType: normalizeQuantityType(rest.quantityType, rest.kind),
      imageAiGenerated,
    });
    // Coverage EX-P1-4: manual create takes the same per-vendor
    // advisory lock as import confirm, so skip_existing cannot be
    // raced by a single create landing mid-import.
    const dsAny = this.ds as unknown as {
      isInitialized?: boolean;
      transaction?: (
        fn: (tx: {
          query: (q: string, p: unknown[]) => Promise<unknown>;
          getRepository: (e: never) => {
            save: (x: Product) => Promise<Product>;
          };
        }) => Promise<Product>,
      ) => Promise<Product>;
    };
    const savedProduct =
      dsAny.isInitialized && typeof dsAny.transaction === 'function'
        ? await dsAny.transaction(async (tx) => {
            await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
              `product-import:${vendorId}`,
            ]);
            return tx.getRepository(Product as never).save(productEntity);
          })
        : await this.products.save(productEntity);
    // Coverage AI-P2-6: link the approved variant to the saved
    // product so the orphan sweep never reclaims a used image.
    if (imageAiGenerated && savedProduct.imageUrl) {
      await this.aiImageRepo()
        .update(
          {
            vendorId,
            state: 'approved',
            publishedUrl: savedProduct.imageUrl,
          },
          { productId: savedProduct.id },
        )
        .catch(() => undefined);
    }
    await this.writeAudit(
      ownerId,
      'product.created',
      'product',
      savedProduct.id,
      savedProduct.nameAr,
      {
        vendorId,
        price: Number(savedProduct.price),
        stock: Number(savedProduct.stock ?? 0),
      },
    );
    return savedProduct;
  }

  /** Ahmed 2026-12-15 — نسخ منتج: نسخة جديدة في نفس النشاط بنفس
   *  البيانات والاسم + «(نسخة)». يمر من createProduct نفسه فكل
   *  بوابات الإنشاء تنطبق حرفيًا (ملكية/صلاحية فريق products.create
   *  لهذا النشاط بس، تفعيل/اشتراك، موقوف/مجمّد، قسم النشاط) —
   *  موظف نشاط تاني أو عميل لا ينسخ منتج مش بتاعه (403)، والمنتج
   *  الأصلي لازم يكون في نفس النشاط المطلوب النسخ إليه وإلا 404
   *  (لا تسريب لوجود منتجات أنشطة تانية). */
  async copyProduct(
    vendorId: string,
    productId: string,
    ownerId: string,
    isAdmin = false,
  ) {
    if (!UUID_RE.test(vendorId) || !UUID_RE.test(productId)) {
      throw new NotFoundException('المنتج غير موجود');
    }
    const src = await this.products.findOne({ where: { id: productId } });
    if (!src || src.vendorId !== vendorId)
      throw new NotFoundException('المنتج غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    const suffix = ' (نسخة)';
    const nameAr = (
      src.nameAr.endsWith(suffix) ? src.nameAr : src.nameAr + suffix
    ).slice(0, PRODUCT_NAME_MAX);
    return this.createProduct(
      vendorId,
      ownerId,
      {
        nameAr,
        nameEn: src.nameEn
          ? `${src.nameEn} (Copy)`.slice(0, PRODUCT_NAME_MAX)
          : null,
        description: src.description ?? '',
        descriptionEn: src.descriptionEn ?? null,
        categoryId: v.categoryId,
        price: Number(src.price),
        oldPrice: src.oldPrice != null ? Number(src.oldPrice) : null,
        unit: src.unit,
        // ADV5 catalog P2-12: a copy starts at zero stock — the
        // source's inventory must not double on paper.
        stock: 0,
        quantityType: src.quantityType,
        // الصورة الافتراضية الداخلية لا تُنسخ كنص — createProduct
        // يعيد توليدها؛ صورة حقيقية https تُنسخ كما هي.
        imageUrl:
          src.imageUrl && !isDefaultProductImage(src.imageUrl)
            ? src.imageUrl
            : '',
        isAvailable: src.isAvailable,
        kind: src.kind ?? 'product',
        // ADV3: a legacy markup-bearing size is dropped on copy,
        // never propagated to the new product.
        sizes: src.sizes?.length
          ? src.sizes.filter((x) => isValidProductSize(x))
          : null,
        menuSection: src.menuSection ?? null,
        menuSectionEn: src.menuSectionEn ?? null,
        sortOrder: src.sortOrder ?? 0,
        sizePrices: src.sizePrices ?? null,
        extras: src.extras ?? null,
        expiryDate: src.expiryDate ? String(src.expiryDate).slice(0, 10) : null,
        batchCode: src.batchCode ?? null,
      },
      isAdmin,
    );
  }

  /** Phase A-1 — قالب Excel جاهز للتنزيل. ملف فاضي لا ينشر شيئًا،
   *  فبوابة التفعيل/الاشتراك لا تنطبق (التاجر يجهّز ملفه وهو
   *  مستني)، لكن الملكية/صلاحية الفريق وقسم منع النشر تنطبق. */
  async productImportTemplate(
    vendorId: string,
    ownerId: string,
    isAdmin = false,
  ): Promise<Buffer> {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (
      v.ownerId !== ownerId &&
      !isAdmin &&
      !(await this.teamHasProductPerm(ownerId, vendorId, 'products.create'))
    ) {
      throw new ForbiddenException('النشاط ده مش بتاعك');
    }
    if (v.categoryId) {
      const cat = await this.cats.findOne({ where: { id: v.categoryId } });
      if (isNoProductPublishCategorySlug(cat?.slug)) {
        throw new BadRequestException(
          'لا يمكن نشر منتجات في هذا القسم — القسم الحكومي والأخبار دليل وقراءة فقط',
        );
      }
    }
    return buildProductTemplateXlsx();
  }

  /** Phase A-1 — استيراد منتجات من Excel/CSV. نفس بوابات إنشاء
   *  المنتج الواحد بالحرف (ملكية/صلاحية فريق products.create،
   *  بوابة التفعيل والاشتراك الأول، الموقوف، قسم منع النشر) —
   *  الاستيراد لا يتجاوز أي بوابة. جزئي التحقق: السليم يدخل
   *  والفاشل يرجع بأخطاء عربية لكل صف؛ الكتابة ذرية (transaction
   *  واحدة للسليم كله). الإضافة على دفعات متكررة مسموحة (قاعدة
   *  أحمد 2026-12-10): الاسم المكرر يُرفض داخل نفس الملف بس، لا
   *  مقابل منتجات التاجر الموجودة ولا بين دفعة ودفعة — فمعامل
   *  allowDuplicates القديم يُقبل ويُتجاهل توافقًا مع عملاء قدامى. */
  // Audit-api-edge H2: per-user import cap (parsing a 2 MB
  // workbook is the expensive part; batches stay generous).
  // Phase6 Team C: sharedLimiter() — one 20/hour budget across
  // replicas when SCALE_RATE_LIMIT_REDIS is on, in-process otherwise.
  private limiter?: SharedLimiter;
  private async assertImportRate(ownerId: string) {
    this.limiter ??= sharedLimiter();
    if (
      !(await this.limiter.reserve(`import:${ownerId}`, 20, 60 * 60 * 1000))
    ) {
      throw new BadRequestException(
        'استوردت ملفات كتير في وقت قصير — استنى شوية وحاول تاني',
      );
    }
  }

  /** Owner/permission gate alone, callable by the controller BEFORE
   *  it validates import options (fingerprint/mapping/onlyRows):
   *  a non-owner gets 403 even with malformed options, never a 400
   *  that leaks the validation order (same rule as the permissions
   *  import apply). */
  async assertImportOwnerGate(
    vendorId: string,
    ownerId: string,
    isAdmin: boolean,
  ) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (
      v.ownerId !== ownerId &&
      !isAdmin &&
      !(await this.teamHasProductPerm(ownerId, vendorId, 'products.create'))
    ) {
      throw new ForbiddenException('النشاط ده مش بتاعك');
    }
    return v;
  }

  /** بوابات الاستيراد المشتركة (معاينة وتأكيد بنفس الحكم). */
  private async assertImportGates(
    vendorId: string,
    ownerId: string,
    isAdmin: boolean,
  ) {
    const v = await this.assertImportOwnerGate(vendorId, ownerId, isAdmin);
    if (!isAdmin) await this.people.assertFirstSubscriptionPaid(vendorId);
    if (v.status === 'suspended')
      throw new BadRequestException(
        'النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي',
      );
    if (!isAdmin && isActivityFrozen(v))
      throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
    const cat = v.categoryId
      ? await this.cats.findOne({ where: { id: v.categoryId } })
      : null;
    if (isNoProductPublishCategorySlug(cat?.slug)) {
      throw new BadRequestException(
        'لا يمكن نشر منتجات في هذا القسم — القسم الحكومي والأخبار دليل وقراءة فقط',
      );
    }
    return { v, cat };
  }

  private parseAndValidateImport(
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
    cat: { nameAr?: string | null; slug?: string | null } | null,
    mapping?: Partial<Record<ProductImportField, number>>,
  ) {
    if (!file || !file.buffer?.length) {
      throw new BadRequestException(
        'اختر ملف Excel ‏(.xlsx) أو CSV الأول — أو نزّل القالب الجاهز واملاه.',
      );
    }
    if (file.size > PRODUCT_IMPORT_MAX_FILE_BYTES) {
      throw new BadRequestException(PRODUCT_IMPORT_TOO_LARGE_MESSAGE_AR);
    }
    try {
      const grid = parseProductImportFile(file.buffer, file.originalname || '');
      return validateProductImport(grid, {
        categoryName: cat?.nameAr ?? null,
        categorySlug: cat?.slug ?? null,
        mapping,
      });
    } catch (e) {
      if (e instanceof ProductImportFileError)
        throw new BadRequestException(e.message);
      throw e;
    }
  }

  /** أسماء منتجات النشاط الحالية (لتنبيه التكرار في المعاينة بس —
   *  قاعدة أحمد: التكرار عبر الدفعات مسموح ما لم يختر التاجر التخطي). */
  private async existingProductNames(
    vendorId: string,
    onlyNames?: string[],
    runner?: {
      query: (q: string, p?: unknown[]) => Promise<Array<{ folded: string }>>;
    },
  ): Promise<Set<string>> {
    /* CATALOG-EXTRA P2-10: never load the vendor's whole catalog to
     * answer "does this name exist" — match only the file's names
     * (≤500) in SQL with the same Arabic fold normalizeAr applies. */
    const wanted = [
      ...new Set((onlyNames ?? []).map((n) => normalizeAr(n)).filter(Boolean)),
    ];
    if (!wanted.length) return new Set();
    // SQL mirror of normalizeAr: lower, fold hamza/ة/ى, strip
    // diacritics/tatweel (extra FROM chars are deleted by translate),
    // collapse whitespace, trim.
    const foldExpr = `btrim(regexp_replace(translate(lower("nameAr"), 'إأآىةؤئًٌٍَُِّْٰٕٖٜٟٓٔٗ٘ٙٚٛٝٞـ', 'ااايهوي'), '\\s+', ' ', 'g'))`;
    const rows: Array<{ folded: string }> = await (runner ?? this.ds).query(
      `SELECT DISTINCT ${foldExpr} AS folded
         FROM products WHERE "vendorId" = $1
          AND ${foldExpr} = ANY($2)`,
      [vendorId, wanted],
    );
    return new Set(rows.map((r) => normalizeAr(r.folded)));
  }

  /* CATALOG-EXTRA P2-11: preview↔confirm binding. The fingerprint
   * covers file bytes + effective mapping; the frontend echoes it on
   * confirm and any change (file or mapping edited after preview)
   * forces a fresh preview instead of importing unpreviewed values. */
  /** ADV7 P2-5: selection fingerprint binds an idempotency key to
   *  the exact confirm choice (onlyRows + duplicate strategy), not
   *  just file+mapping — replaying the same key with a different
   *  selection must conflict, never silently return batch #1. */
  private importSelectionFingerprint(
    fingerprint: string,
    onlyRows?: number[],
    duplicateStrategy?: string,
  ): string {
    const rows = onlyRows?.length
      ? [...new Set(onlyRows)].sort((a, b) => a - b).join(',')
      : 'all';
    return createHash('sha256')
      .update(fingerprint)
      .update('|rows:')
      .update(rows)
      .update('|strategy:')
      .update(duplicateStrategy ?? 'allow')
      .digest('hex');
  }
  private importFingerprint(
    file: { buffer: Buffer } | undefined,
    mapping?: Partial<Record<ProductImportField, number>>,
  ): string {
    const canon = Object.entries(mapping ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v}`)
      .join(',');
    return createHash('sha256')
      .update(file?.buffer ?? Buffer.alloc(0))
      .update('|')
      .update(canon)
      .digest('hex');
  }
  /** خطوة المعاينة (٥): تحقق كامل بلا أي كتابة — مطابقة أعمدة،
   *  صفوف سليمة/فاشلة، تكرار داخل الملف ومقابل الموجود. */
  async previewImportProducts(
    vendorId: string,
    ownerId: string,
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
    mapping?: Partial<Record<ProductImportField, number>>,
    isAdmin = false,
  ) {
    const { cat } = await this.assertImportGates(vendorId, ownerId, isAdmin);
    await this.assertImportRate(ownerId);
    const result = this.parseAndValidateImport(file, cat, mapping);
    const existing = await this.existingProductNames(vendorId, [
      ...result.valid.map(({ data }) => data.nameAr),
      ...result.errors.map((e) => e.name ?? ''),
    ]);
    const warnByRow = new Map(result.warnings.map((w) => [w.row, w.warnings]));
    // Notify7 P2-5: the fingerprint alone is computable by any
    // client (SHA256 of file+mapping) — preview was mandatory in
    // form only. Record the preview server-side (app_config,
    // owner-only key prefix) and require that record at confirm.
    const previewFingerprint = this.importFingerprint(
      file,
      Object.fromEntries(
        Object.entries(result.mapping).map(([f, m]) => [f, m.column]),
      ),
    );
    await this.storeImportPreviewRecord(
      vendorId,
      ownerId,
      previewFingerprint,
      result.valid.map(({ row }) => row),
    );
    return {
      totalRows: result.totalRows,
      validCount: result.valid.length,
      failedCount: result.errors.length,
      fingerprint: previewFingerprint,
      mapping: result.mapping,
      detectedHeaders: result.detectedHeaders,
      unmappedHeaders: result.unmappedHeaders,
      rows: [
        ...result.valid.map(({ row, data }) => ({
          row,
          status: 'valid' as const,
          name: data.nameAr,
          nameEn: data.nameEn,
          price: data.price,
          oldPrice: data.oldPrice,
          description: data.description,
          descriptionEn: data.descriptionEn,
          imageUrl: data.imageUrl || null,
          stock: data.stock,
          quantityType: data.quantityType,
          unit: data.unit,
          sizes: data.sizes,
          kind: data.kind,
          isAvailable: data.isAvailable,
          existingDuplicate: existing.has(normalizeAr(data.nameAr)),
          warnings: warnByRow.get(row) ?? [],
          errors: [] as string[],
        })),
        ...result.errors.map((e) => ({
          row: e.row,
          status: 'error' as const,
          name: e.name,
          price: null,
          existingDuplicate: !!e.name && existing.has(normalizeAr(e.name)),
          warnings: [] as string[],
          errors: e.errors,
        })),
      ].sort((a, b) => a.row - b.row),
      errors: result.errors,
      warnings: result.warnings,
    };
  }

  async importProducts(
    vendorId: string,
    ownerId: string,
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
    _allowDuplicates: boolean,
    isAdmin = false,
    options?: {
      mapping?: Partial<Record<ProductImportField, number>>;
      duplicateStrategy?: 'allow' | 'skip_existing';
      onlyRows?: number[];
      fingerprint?: string;
      idempotencyKey?: string;
    },
  ) {
    const { v, cat } = await this.assertImportGates(vendorId, ownerId, isAdmin);
    await this.assertImportRate(ownerId);
    /* CATALOG-EXTRA P1-3: an explicitly-sent empty onlyRows means
     * "import NOTHING" (vendor unchecked every row) — it used to be
     * treated as "no selection" and imported everything. */
    if (options?.onlyRows !== undefined && options.onlyRows.length === 0) {
      throw new BadRequestException(
        'مفيش صفوف مختارة للاستيراد — اختر صفًا واحدًا على الأقل أو ألغِ الاستيراد.',
      );
    }
    const result = this.parseAndValidateImport(file, cat, options?.mapping);
    /* Coverage EX-P1-1/P1-2: confirm REQUIRES the preview
     * fingerprint and an idempotency key — no preview, no import;
     * a retry with the same key returns the stored batch result
     * instead of creating the batch twice. */
    if (!options?.fingerprint || !/^[0-9a-f]{64}$/.test(options.fingerprint)) {
      throw new BadRequestException(
        'اعمل معاينة للملف الأول وراجع الصفوف، وبعدين أكّد الاستيراد من شاشة المعاينة.',
      );
    }
    if (
      !options.idempotencyKey ||
      !/^[A-Za-z0-9_-]{8,128}$/.test(options.idempotencyKey)
    ) {
      throw new BadRequestException(
        'طلب التأكيد ناقص مفتاح منع التكرار — حدّث الصفحة واعمل معاينة وتأكيد من جديد.',
      );
    }
    {
      const effective = Object.fromEntries(
        Object.entries(result.mapping).map(([f, m]) => [f, m.column]),
      ) as Partial<Record<ProductImportField, number>>;
      if (options.fingerprint !== this.importFingerprint(file, effective)) {
        throw new BadRequestException(
          'الملف أو مطابقة الأعمدة اتغيّرت بعد المعاينة — اعمل معاينة جديدة وراجع الصفوف قبل التأكيد.',
        );
      }
    }
    // Notify7 P2-5 + Notify8 P2-5: confirm requires the
    // server-side preview record for THIS vendor+fingerprint,
    // made by THIS actor (admin excepted), and onlyRows must be
    // a subset of the rows that preview showed as valid — the
    // options chosen after preview cannot widen what was seen.
    const previewRecord = await this.importPreviewRecord(
      vendorId,
      options.fingerprint,
    );
    if (
      !previewRecord ||
      (!isAdmin && previewRecord.actorId !== ownerId) ||
      (options.onlyRows?.length &&
        Array.isArray(previewRecord.validRows) &&
        options.onlyRows.some(
          (r) => !(previewRecord.validRows as number[]).includes(r),
        ))
    ) {
      throw new BadRequestException(
        'اعمل معاينة للملف الأول وراجع الصفوف، وبعدين أكّد الاستيراد من شاشة المعاينة.',
      );
    }
    const selectionFingerprint = this.importSelectionFingerprint(
      options.fingerprint,
      options.onlyRows,
      options.duplicateStrategy,
    );
    const isDefaultSelection =
      !options.onlyRows?.length &&
      (options.duplicateStrategy ?? 'allow') === 'allow';
    const assertSelectionMatch = (prior: { selectionFingerprint?: string }) => {
      if (prior.selectionFingerprint) {
        if (prior.selectionFingerprint !== selectionFingerprint)
          throw new BadRequestException(
            'مفتاح منع التكرار ده اتستخدم قبل كده لاختيار صفوف أو استراتيجية تكرار مختلفة — اعمل معاينة جديدة وابدأ تأكيدًا جديدًا.',
          );
      } else if (!isDefaultSelection) {
        // Legacy record without a selection fingerprint: a
        // non-default selection cannot be verified against it.
        throw new BadRequestException(
          'مفتاح منع التكرار ده اتستخدم قبل كده ومش قادرين نتحقق من اختيار الصفوف الأصلي — اعمل معاينة جديدة وابدأ تأكيدًا جديدًا.',
        );
      }
    };
    const idemKey = `product-import-idem:${vendorId}:${options.idempotencyKey}`;
    const prior = await this.importBatchRecord(idemKey);
    if (prior) {
      if (prior.fingerprint !== options.fingerprint) {
        throw new BadRequestException(
          'مفتاح منع التكرار ده اتستخدم قبل كده لملف مختلف — اعمل معاينة جديدة للملف ده.',
        );
      }
      assertSelectionMatch(prior);
      return { ...this.importReplayResult(prior), idempotentReplay: true };
    }
    // ADV7 P2-5: a file whose rows are ALL invalid (no onlyRows)
    // is an error, not a stored createdCount:0 success. (skip_existing
    // filtering every valid row still succeeds with skipped>0 below.)
    if (!result.valid.length) {
      throw new BadRequestException(
        'كل صفوف الملف فيها أخطاء — راجع المعاينة وصلّح الصفوف قبل التأكيد، مفيش حاجة اتستوردت.',
      );
    }
    let valid = result.valid;
    const skipped: Array<{ row: number; name: string; reason: string }> = [];
    if (options?.onlyRows?.length) {
      const keep = new Set(options.onlyRows);
      valid = valid.filter(({ row }) => keep.has(row));
      // ADV5 catalog P2-9: selecting only failed/unknown rows is
      // an error the vendor must see, not a silent createdCount:0.
      if (!valid.length) {
        throw new BadRequestException(
          'الصفوف المختارة كلها فيها أخطاء أو مش موجودة في الملف — راجع المعاينة واختر صفًا صالحًا على الأقل.',
        );
      }
    }
    const created: Array<{ row: number; id: string; name: string }> = [];
    const batchId = randomUUID();
    // Coverage EX-P2-5: an imported approved-AI image URL keeps its
    // AI label instead of arriving as an ordinary photo.
    const aiUrls = new Set<string>();
    for (const { data } of valid) {
      if (
        data.imageUrl &&
        (await this.aiImageUrlIsGenerated(vendorId, data.imageUrl))
      )
        aiUrls.add(data.imageUrl);
    }
    const outcome = await this.ds.transaction(async (manager) => {
      /* Coverage EX-P1-2/P1-4: one per-vendor advisory lock for the
       * whole confirm (idempotency re-check + skip_existing +
       * writes). createProduct takes the same lock, and the
       * existing-names check runs on the transaction manager — a
       * manual create mid-import can no longer slip a duplicate
       * past skip_existing, and a parallel retry sees the stored
       * batch instead of importing twice. */
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `product-import:${vendorId}`,
      ]);
      const priorInTx = await this.importBatchRecord(idemKey, manager);
      if (priorInTx) {
        if (priorInTx.fingerprint !== options.fingerprint)
          throw new BadRequestException(
            'مفتاح منع التكرار ده اتستخدم قبل كده لملف مختلف — اعمل معاينة جديدة للملف ده.',
          );
        assertSelectionMatch(priorInTx);
        return { replay: this.importReplayResult(priorInTx) };
      }
      if (options?.duplicateStrategy === 'skip_existing' && valid.length) {
        const existing = await this.existingProductNames(
          vendorId,
          valid.map(({ data }) => data.nameAr),
          manager,
        );
        valid = valid.filter(({ row, data }) => {
          if (existing.has(normalizeAr(data.nameAr))) {
            skipped.push({
              row,
              name: data.nameAr,
              reason: 'الاسم موجود عندك من قبل — اتخطى حسب اختيارك.',
            });
            return false;
          }
          return true;
        });
      }
      const repo = manager.getRepository(Product);
      const saved = valid.length
        ? await repo.save(
            valid.map(({ data }) =>
              repo.create({
                ...data,
                vendorId,
                categoryId: v.categoryId,
                imageAiGenerated: !!data.imageUrl && aiUrls.has(data.imageUrl),
                imageUrl: resolveProductImageForWrite(data.imageUrl, {
                  nameAr: data.nameAr,
                  description: data.description,
                  categorySlug: cat?.slug ?? null,
                  categoryName: cat?.nameAr ?? null,
                  kind: data.kind,
                }),
              }),
            ),
          )
        : [];
      saved.forEach((prod, idx) =>
        created.push({
          row: valid[idx].row,
          id: prod.id,
          name: prod.nameAr,
        }),
      );
      const batchResult = {
        batchId,
        totalRows: result.totalRows,
        createdCount: created.length,
        failedCount: result.errors.length,
        skippedCount: skipped.length,
        created,
        skipped,
        errors: result.errors,
        warnings: result.warnings,
        mapping: result.mapping,
        unmappedHeaders: result.unmappedHeaders,
      };
      const record = {
        kind: 'product-import-batch',
        batchId,
        vendorId,
        actorId: ownerId,
        fingerprint: options.fingerprint,
        selectionFingerprint,
        idemKey,
        productIds: created.map((c) => c.id),
        // Notify8 P1-4: snapshot of what the batch created, so
        // undo can tell "untouched import" from "edited since".
        productSnapshots: saved.map((prod) => ({
          id: prod.id,
          nameAr: prod.nameAr,
          price: Number(prod.price),
          stock: Number(prod.stock ?? 0),
          imageUrl: prod.imageUrl ?? null,
          imageAiGenerated: !!prod.imageAiGenerated,
        })),
        createdAt: new Date().toISOString(),
        result: batchResult,
      };
      await this.storeImportBatchRecord(idemKey, record, manager);
      await this.storeImportBatchRecord(
        `product-import-batch:${batchId}`,
        record,
        manager,
      );
      await this.storeImportBatchRecord(
        `product-import-latest:${vendorId}`,
        record,
        manager,
      );
      return { replay: null, result: batchResult };
    });
    if (outcome.replay) return { ...outcome.replay, idempotentReplay: true };
    if (outcome.result.createdCount) {
      await this.writeAudit(
        ownerId,
        'product.imported',
        'vendor',
        vendorId,
        v.nameAr,
        {
          createdCount: outcome.result.createdCount,
          productIds: outcome.result.created.map((c) => c.id).slice(0, 500),
          skippedCount: outcome.result.skippedCount,
          failedCount: outcome.result.failedCount,
        },
      );
    }
    return outcome.result;
  }

  /** Notify7 P2-5 + Notify8 P2-5 server-side preview proof
   *  (2h window), bound to actor + valid rows, fail-closed when
   *  the app_config repo is absent (production always has one;
   *  the old fail-open was an unverified assumption). Expired
   *  preview rows and >31-day batch rows are cleaned up here so
   *  app_config does not grow without bound. */
  private async storeImportPreviewRecord(
    vendorId: string,
    actorId: string,
    fingerprint: string,
    validRows: number[] = [],
  ): Promise<void> {
    const repo = this.ds.getRepository(AppConfig) as unknown as {
      findOne?: (o: unknown) => Promise<Record<string, unknown> | null>;
      create?: (x: Record<string, unknown>) => unknown;
      save?: (x: unknown) => Promise<unknown>;
    };
    if (typeof repo?.findOne !== 'function' || typeof repo?.save !== 'function')
      throw new BadRequestException(
        'مش قادرين نسجل المعاينة دلوقتي — حاول مرة أخرى بعد شوية.',
      );
    const dsAny = this.ds as unknown as {
      query?: (q: string, p?: unknown[]) => Promise<unknown>;
    };
    if (typeof dsAny.query === 'function') {
      // AppConfig retention proof 2026-12-22: a bare
      // (value->>'expiresAt')::timestamptz cast made ONE
      // missing/malformed date poison the whole DELETE (error
      // swallowed below), so no preview/batch/idem/latest row was
      // ever cleaned again, and dateless rows leaked forever.
      // Guard the cast with a strict ISO regex (valid month/day/
      // hour ranges; Feb 29 deliberately excluded so the cast can
      // never throw; year pinned to 19xx-21xx and the UTC offset
      // to real-world displacements, since e.g. +99:99 or year
      // 0000 matched the looser shape and could still poison the
      // cast) and fall back to the updatedAt column age
      // for rows without a usable stored date. Retention windows
      // unchanged: preview at expiry (dateless: 1 day after last
      // write, far past the 2h window), batch/idem/latest 31 days.
      // Those windows are a TEMPORARY decision pending Hassan/Ahmed
      // retention-policy sign-off (deleting latest/idem after 31d
      // ends undo/idempotent-replay for that batch).
      const isoDate =
        "'^(19|20|21)\\d{2}-((0[1-9]|1[0-2])-(0[1-9]|1[0-9]|2[0-8])" +
        '|(0[13-9]|1[0-2])-(29|30)|(0[13578]|1[02])-31)' +
        'T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]+)?' +
        "(Z|[+-]((0[0-9]|1[0-3]):?[0-5][0-9]|14:?00))?$'";
      await dsAny
        .query(
          `DELETE FROM app_config
            WHERE (key LIKE 'product-import-preview:%'
                   AND ((value->>'expiresAt' ~ ${isoDate}
                         AND (value->>'expiresAt')::timestamptz < now())
                        OR (COALESCE(value->>'expiresAt', '') !~ ${isoDate}
                            AND "updatedAt" < now() - interval '1 day')))
               OR ((key LIKE 'product-import-batch:%'
                    OR key LIKE 'product-import-idem:%'
                    OR key LIKE 'product-import-latest:%')
                   AND ((value->>'createdAt' ~ ${isoDate}
                         AND (value->>'createdAt')::timestamptz
                             < now() - interval '31 days')
                        OR (COALESCE(value->>'createdAt', '') !~ ${isoDate}
                            AND "updatedAt"
                                < now() - interval '31 days')))`,
          [],
        )
        .catch(() => undefined);
    }
    const key = `product-import-preview:${vendorId}:${fingerprint}`;
    const value = {
      kind: 'product-import-preview',
      vendorId,
      actorId,
      fingerprint,
      validRows,
      expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
    };
    const existing = await repo.findOne({ where: { key } });
    await repo.save(
      existing
        ? { ...existing, key, value }
        : repo.create
          ? repo.create({ key, value })
          : { key, value },
    );
  }
  private async importPreviewRecord(
    vendorId: string,
    fingerprint: string,
  ): Promise<{
    actorId?: string;
    validRows?: number[];
  } | null> {
    const repo = this.ds.getRepository(AppConfig) as unknown as {
      findOne?: (o: unknown) => Promise<{ value?: unknown } | null>;
    };
    // Notify8 P2-5: fail CLOSED without a repo.
    if (typeof repo?.findOne !== 'function') return null;
    const row = await repo.findOne({
      where: { key: `product-import-preview:${vendorId}:${fingerprint}` },
    });
    const v = row?.value as
      | {
          kind?: string;
          vendorId?: string;
          actorId?: string;
          validRows?: number[];
          expiresAt?: string;
        }
      | undefined;
    if (
      !v ||
      v.kind !== 'product-import-preview' ||
      v.vendorId !== vendorId ||
      !v.expiresAt ||
      new Date(v.expiresAt).getTime() <= Date.now()
    )
      return null;
    return v;
  }
  private async hasImportPreviewRecord(
    vendorId: string,
    fingerprint: string,
  ): Promise<boolean> {
    return !!(await this.importPreviewRecord(vendorId, fingerprint));
  }
  /** Notify8 P2-6: honest replay/latest result after undo. */
  private importReplayResult(rec: {
    result: Record<string, unknown>;
    undoneAt?: string;
    undoneProductIds?: string[];
  }): Record<string, unknown> {
    if (!rec.undoneAt) return rec.result;
    const undone = new Set(rec.undoneProductIds ?? []);
    const created = (
      (rec.result.created as Array<{ id: string }> | undefined) ?? []
    ).filter((c) => !undone.has(c.id));
    return {
      ...rec.result,
      created,
      createdCount: created.length,
      undone: true,
      undoneAt: rec.undoneAt,
    };
  }

  /** Import batch/idempotency records live in app_config (existing
   *  table, RLS already on) keyed by idempotency key and batch id —
   *  written inside the import transaction so a batch and its
   *  record commit or roll back together. */
  private async importBatchRecord(
    key: string,
    manager?: { getRepository: (e: never) => unknown },
  ): Promise<{
    fingerprint: string;
    selectionFingerprint?: string;
    vendorId: string;
    actorId?: string;
    idemKey?: string;
    productIds: string[];
    productSnapshots?: Array<{
      id: string;
      nameAr: string;
      price: number;
      stock: number;
      imageUrl: string | null;
      imageAiGenerated: boolean;
    }>;
    undoneAt?: string;
    undoneProductIds?: string[];
    createdAt: string;
    result: Record<string, unknown>;
  } | null> {
    // Notify7 P2-5: a read failure is NOT "no prior batch" —
    // treating it as null could double-import / lose the undo
    // record. No catch: propagate; callers fail honestly.
    const repo = (
      manager
        ? manager.getRepository(AppConfig as never)
        : this.ds.getRepository(AppConfig)
    ) as {
      findOne?: (o: unknown) => Promise<{ value?: unknown } | null>;
    };
    if (typeof repo?.findOne !== 'function') return null;
    const row = await repo.findOne({ where: { key } });
    const value = row?.value as
      { kind?: string; fingerprint?: string } | undefined;
    if (!value || value.kind !== 'product-import-batch') return null;
    return value as never;
  }
  private async storeImportBatchRecord(
    key: string,
    record: Record<string, unknown>,
    manager: { getRepository: (e: never) => unknown },
  ): Promise<void> {
    const repo = manager.getRepository(AppConfig as never) as {
      findOne?: (o: unknown) => Promise<unknown>;
      create?: (x: Record<string, unknown>) => unknown;
      save?: (x: unknown) => Promise<unknown>;
    };
    // Test doubles without an app_config repo: persistence is a
    // production-DataSource behaviour; the batch still returns.
    if (typeof repo?.findOne !== 'function' || typeof repo?.save !== 'function')
      return;
    const existing = (await repo.findOne({ where: { key } })) as Record<
      string,
      unknown
    > | null;
    await repo.save(
      existing
        ? { ...existing, key, value: record }
        : repo.create
          ? repo.create({ key, value: record })
          : { key, value: record },
    );
  }

  /** آخر دفعة استيراد للنشاط (coverage EX-P2-3): زر التراجع
   *  يفضل موجود بعد تحديث الصفحة، مش في ذاكرة المتصفح بس. */
  async latestImportBatch(vendorId: string, ownerId: string, isAdmin = false) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    // Adv8 P2-2: same DB-re-read authority as assertAiImageVendor
    // (named-code admin documented; a forged/stale hint grants 0).
    const level = await this.productActorAuthority(ownerId, isAdmin);
    if (
      v.ownerId !== ownerId &&
      level !== 'platform-owner' &&
      level !== 'admin' &&
      !(await this.teamHasProductPerm(ownerId, vendorId, 'products.create'))
    )
      throw new ForbiddenException('النشاط ده مش بتاعك');
    const rec = await this.importBatchRecord(
      `product-import-latest:${vendorId}`,
    );
    if (!rec || rec.vendorId !== vendorId) return { batch: null };
    // Notify8 P2-6: an undone batch is not presented as live.
    const result = this.importReplayResult(rec);
    if (result.undone && result.createdCount === 0)
      return { batch: null, undoneBatchId: result.batchId ?? null };
    return { batch: result };
  }

  /** تراجع عن دفعة استيراد (coverage EX-P1-3): مربوط بدفعة
   *  مسجلة خادميًا (batchId من التأكيد) داخل نافذة ٣٠ يوم، وبنفس
   *  حراس حذف المنتج الواحد (موقوف/اشتراك أول/سحب عروض/تنظيف
   *  صورة/تدقيق)، وفحص المراجع والحذف داخل معاملة واحدة تقفل
   *  صفوف المنتجات. معرّفات حرة من العميل لا تُقبل أبدًا. */
  async undoImportProducts(
    vendorId: string,
    ownerId: string,
    batchRef: unknown,
    isAdmin = false,
  ) {
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    if (
      v.ownerId !== ownerId &&
      !isAdmin &&
      !(await this.teamHasProductPerm(ownerId, vendorId, 'products.delete'))
    ) {
      throw new ForbiddenException('النشاط ده مش بتاعك');
    }
    if (!isAdmin && isActivityFrozen(v))
      throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
    if (!isAdmin && v.status === 'suspended')
      throw new BadRequestException(
        'النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي',
      );
    if (!isAdmin) await this.people.assertFirstSubscriptionPaid(vendorId);
    const batchId =
      typeof batchRef === 'string'
        ? batchRef
        : batchRef && typeof batchRef === 'object'
          ? typeof (batchRef as { batchId?: unknown }).batchId === 'string'
            ? (batchRef as { batchId: string }).batchId
            : ''
          : '';
    if (!UUID_RE.test(batchId))
      throw new BadRequestException(
        'التراجع بيكون عن دفعة استيراد مسجلة — افتح نتيجة آخر استيراد واضغط التراجع منها.',
      );
    const rec = await this.importBatchRecord(`product-import-batch:${batchId}`);
    if (!rec || rec.vendorId !== vendorId)
      throw new BadRequestException(
        'الدفعة دي مش مسجلة عندنا لنشاطك — التراجع متاح لدفعات الاستيراد المسجلة بس.',
      );
    if (Date.now() - new Date(rec.createdAt).getTime() > 30 * 24 * 3600_000)
      throw new BadRequestException(
        'عدى أكتر من ٣٠ يوم على الدفعة دي فالتراجع الجماعي وقف — احذف أي منتج لوحده من اللوحة لو محتاج.',
      );
    const ids = [...new Set(rec.productIds ?? [])].filter((x) =>
      UUID_RE.test(x),
    );
    if (!ids.length)
      throw new BadRequestException('مفيش منتجات من الدفعة دي للتراجع عنها.');
    if (ids.length > 500)
      throw new BadRequestException('الدفعة أكبر من حد التراجع — كلمنا للدعم.');
    const deleted: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    const photos: Array<string | null | undefined> = [];
    const batchCreatedAt = new Date(rec.createdAt).getTime();
    const snapshots = new Map(
      (rec.productSnapshots ?? []).map((x) => [x.id, x]),
    );
    await this.ds.transaction(async (manager) => {
      // Notify7 P2-5: locks fail CLOSED. The old .catch(()=>undefined)
      // continued the reference check + delete with no lock at all.
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `product-import:${vendorId}`,
      ]);
      await manager.query(
        'SELECT id FROM products WHERE id = ANY($1::uuid[]) AND "vendorId" = $2::uuid FOR UPDATE',
        [ids, vendorId],
      );
      const prodRepo = manager.getRepository(Product) as unknown as {
        find?: (o: unknown) => Promise<Product[]>;
        remove?: (r: Product) => Promise<unknown>;
      };
      const rows =
        typeof prodRepo.find === 'function'
          ? await prodRepo.find({
              where: ids.map((id) => ({ id, vendorId })),
            })
          : await this.products.find({
              where: ids.map((id) => ({ id, vendorId })),
            });
      const found = new Set(rows.map((r) => r.id));
      for (const id of ids.filter((x) => !found.has(x)))
        skipped.push({
          id,
          reason: 'المنتج مش موجود في نشاطك (اتحذف قبل كده).',
        });
      for (const prod of rows) {
        const prodId = prod.id;
        // Notify8 P1-4: a product edited since import is not an
        // untouched batch row. Snapshot compare when available;
        // legacy batches fall back to updatedAt vs batch time
        // (10-minute grace for the import save itself).
        const snap = snapshots.get(prodId);
        const edited = snap
          ? prod.nameAr !== snap.nameAr ||
            Number(prod.price) !== Number(snap.price) ||
            Number(prod.stock ?? 0) !== Number(snap.stock) ||
            (prod.imageUrl ?? null) !== (snap.imageUrl ?? null) ||
            !!prod.imageAiGenerated !== !!snap.imageAiGenerated
          : !!prod.updatedAt &&
            new Date(prod.updatedAt).getTime() > batchCreatedAt + 10 * 60_000;
        if (edited) {
          skipped.push({
            id: prodId,
            reason:
              'المنتج اتعدل بعد الاستيراد (اسم/سعر/مخزون/صورة) — ما اتحذفش عشان تعديلك ما يضيعش، احذفه لوحده من اللوحة لو متأكد.',
          });
          continue;
        }
        const countRefs = async (
          entity: never,
          where: Record<string, unknown>,
        ) => {
          const repo = manager.getRepository(entity) as unknown as {
            count?: (o: unknown) => Promise<number>;
          };
          if (typeof repo?.count === 'function') return repo.count({ where });
          return this.ds.getRepository(entity).count({ where });
        };
        // Notify8 P1-4: linked beyond orders/bookings — favorites,
        // stock watchers, non-open quotes, and AI variants
        // (preview/approved) all block the blind batch delete.
        // Reviews are vendor-level (no productId column), so they
        // cannot dangle from a product delete.
        const [
          itemRefs,
          bookingRefs,
          favoriteRefs,
          watcherRefs,
          chosenQuotes,
          aiRefs,
        ] = await Promise.all([
          countRefs(OrderItem as never, { productId: prodId }),
          countRefs(Booking as never, { productId: prodId }),
          countRefs(Favorite as never, {
            targetType: 'product',
            targetId: prodId,
          }),
          countRefs(StockWatcher as never, { productId: prodId }),
          countRefs(ServiceRequestQuote as never, {
            productId: prodId,
            status: 'chosen',
          }),
          countRefs(AiProductImageVariant as never, { productId: prodId }),
        ]);
        if (itemRefs > 0 || bookingRefs > 0) {
          skipped.push({
            id: prodId,
            reason:
              'المنتج مرتبط بطلب أو حجز — ما اتحذفش، عطّله من اللوحة لو مش عاوزه يظهر.',
          });
          continue;
        }
        if (favoriteRefs > 0 || watcherRefs > 0 || chosenQuotes > 0) {
          skipped.push({
            id: prodId,
            reason:
              'المنتج مرتبط بمفضلة عملاء أو مراقبي مخزون أو عرض مختار — ما اتحذفش، عطّله من اللوحة لو مش عاوزه يظهر.',
          });
          continue;
        }
        if (aiRefs > 0 || prod.imageAiGenerated) {
          skipped.push({
            id: prodId,
            reason:
              'المنتج له صورة مولّدة بالذكاء الاصطناعي معتمدة أو معلّقة — ما اتحذفش عشان سجل الصورة ما يفضلش معلّق، احذفه لوحده من اللوحة لو متأكد.',
          });
          continue;
        }
        await manager.query(
          `UPDATE service_request_quotes SET status = 'withdrawn'
            WHERE "productId" = $1 AND status = 'open'`,
          [prodId],
        );
        if (typeof prodRepo.remove === 'function') await prodRepo.remove(prod);
        else await this.products.remove(prod);
        deleted.push(prodId);
        photos.push(prod.imageUrl);
      }
      // Notify8 P1-4 + P2-6: audit AND batch-record update are
      // INSIDE the transaction — a bulk delete with no audit row
      // rolls back entirely, and latest/idem records reflect the
      // undo atomically with the delete.
      const actor = await this.users
        .findOne({ where: { id: ownerId } })
        .catch(() => null);
      const auditRepo = manager.getRepository(AuditLog) as unknown as {
        create?: (x: Record<string, unknown>) => unknown;
        save?: (x: unknown) => Promise<unknown>;
      };
      if (typeof auditRepo?.save !== 'function')
        throw new BadRequestException(
          'مش قادرين نسجل التراجع في التدقيق دلوقتي — ما اتحذفش حاجة، حاول مرة أخرى بعد شوية.',
        );
      const auditRow = {
        actorId: ownerId,
        actorName: actor?.fullName ?? null,
        action: 'product.import_undone',
        resourceType: 'vendor',
        resourceId: vendorId,
        details: { batchId, deletedCount: deleted.length, skipped },
      };
      await auditRepo.save(
        auditRepo.create ? auditRepo.create(auditRow) : auditRow,
      );
      const undoneRecord = {
        ...rec,
        undoneAt: new Date().toISOString(),
        undoneProductIds: [
          ...new Set([...(rec.undoneProductIds ?? []), ...deleted]),
        ],
      };
      await this.storeImportBatchRecord(
        `product-import-batch:${batchId}`,
        undoneRecord,
        manager,
      );
      if (rec.idemKey)
        await this.storeImportBatchRecord(rec.idemKey, undoneRecord, manager);
      const latest = await this.importBatchRecord(
        `product-import-latest:${vendorId}`,
        manager,
      );
      if (latest && (latest as { batchId?: string }).batchId === batchId)
        await this.storeImportBatchRecord(
          `product-import-latest:${vendorId}`,
          undoneRecord,
          manager,
        );
    });
    for (const url of photos)
      await this.cleanupProductPhoto(url, [v.ownerId, ownerId]);
    return { batchId, deletedCount: deleted.length, deleted, skipped };
  }
  /** F32 DISCOVERY — star + bell state on product rows: isFavorite
   *  (pinned by this caller) and watchingStock («notify me» active).
   *  One favorites + one watchers query per list call, never per row.
   *  Guests get false/false. */
  /** عرض المنتجات (F1): منتج قديم بلا صورة (أو بصورة غير آمنة
   *  مخزنة قبل R1-D402) يظهر بصورة افتراضية مناسبة عند القراءة —
   *  بلا حذف ولا إيقاف ولا تعديل للصف؛ صاحب الصورة يحتفظ بها. */
  private async presentProductRows<T extends Product>(
    rows: T[],
    privileged = false,
  ): Promise<
    Array<
      { id: string } & Record<string, unknown> & { imageIsDefault: boolean }
    >
  > {
    if (!rows.length) return [];
    // DTO نحيف: أعمدة الأقسام اللازمة للصورة الافتراضية بس.
    const cats = await this.cats.find({
      select: { id: true, slug: true, nameAr: true },
    });
    const byId = new Map(cats.map((c) => [c.id, c]));
    // i18n8 P1-1: stale manual product twins (name/description/
    // menu section) never reach the customer as current — masked
    // to original + label below; privileged rows keep text+marker.
    const staleProducts = await fetchStaleTranslationFields(
      this.ds,
      'products',
      rows.map((p) => p.id),
    );
    return rows.map((p) => {
      const cat = byId.get(p.categoryId);
      // الصورة الافتراضية المضمّنة (SVG ~1.3KB/صف) لا تسافر في
      // القوائم: imageUrl=null + imageIsDefault والواجهة تبني
      // افتراضيها المحلي. صورة صاحبها https تبقى كما هي.
      // صف قديم قبل الترجمة: املأ حقل الترجمة الناقص عند العرض
      // بلا كتابة وبلا مساس بالأصل — الاسم/الوصف كما كتبهما
      // صاحبهما حرفيًا في الرد أيًا كانت لغتهما، والترجمة في
      // حقلها المنفصل (اختيار لغة المشاهد لا يدمر الأصل).
      const nm = bilingualPair(p.nameAr, p.nameEn);
      const ds = bilingualPair(p.description, p.descriptionEn);
      const ms = bilingualPair(p.menuSection ?? '', p.menuSectionEn);
      const presented = slimProductForList({
        // Depths P2-4: explicit allowlist. Public rows carry no
        // batchCode/stock/expiryDate/lastStockoutAt/sortOrder; the
        // storefront quantity cap reads stockAvailable (capped, so
        // exact inventory is not published). Privileged (vendor
        // panel / owner) rows carry the inventory fields.
        ...pickFields(
          p,
          privileged ? PRODUCT_VENDOR_FIELDS : PRODUCT_PUBLIC_FIELDS,
        ),
        id: p.id,
        ...(privileged
          ? {}
          : {
              stockAvailable:
                p.stock == null
                  ? null
                  : Math.min(Math.max(Number(p.stock), 0), 999),
            }),
        nameAr: nm.ar || p.nameAr,
        nameEn: p.nameEn?.trim()
          ? p.nameEn
          : nm.en
            ? truncateAtWord(nm.en, PRODUCT_NAME_MAX)
            : null,
        description: p.description?.trim()
          ? p.description
          : ds.ar || p.description || null,
        descriptionAr: p.descriptionAr?.trim()
          ? p.descriptionAr
          : ds.ar || null,
        descriptionEn: p.descriptionEn?.trim()
          ? p.descriptionEn
          : ds.en
            ? truncateAtWord(ds.en, PRODUCT_DESCRIPTION_MAX)
            : null,
        menuSectionEn: p.menuSectionEn?.trim()
          ? p.menuSectionEn
          : ms.en || null,
        // ADV6 P2-26: legacy extras without nameEn get the generated
        // twin on read (stored row untouched).
        extras: Array.isArray(p.extras)
          ? p.extras.map((x) => ({
              ...x,
              nameEn:
                x.nameEn?.trim() || bilingualPair(x.nameAr, null).en || '',
            }))
          : p.extras,
        imageUrl: presentProductImage({
          ...p,
          categorySlug: cat?.slug ?? null,
          categoryName: cat?.nameAr ?? null,
        }),
      }) as Record<string, unknown> & {
        id: string;
        imageIsDefault: boolean;
      };
      const stale = staleFieldsMatchingRow(presented, staleProducts.get(p.id));
      if (!stale.length) return presented;
      if (privileged) {
        for (const f of stale) presented[`${f}TranslationStale`] = true;
        presented.translationStaleFields = stale;
        return presented;
      }
      return maskStaleTranslationFields(presented, stale);
    });
  }

  private async attachProductFlags<T extends { id: string }>(
    rows: T[],
    caller?: AuthedUser,
  ): Promise<Array<T & { isFavorite: boolean; watchingStock: boolean }>> {
    if (!caller)
      return rows.map((r) => ({
        ...r,
        isFavorite: false,
        watchingStock: false,
      }));
    const [fav, watching] = await Promise.all([
      this.favorites.favoriteIds(caller.id),
      this.stockWatch.watchingIds(caller.id),
    ]);
    const favSet = new Set(fav.products);
    const watchSet = new Set(watching);
    return rows.map((r) => ({
      ...r,
      isFavorite: favSet.has(r.id),
      watchingStock: watchSet.has(r.id),
    }));
  }

  /** ADV5 catalog P2-4: who may read a non-approved vendor's
   *  products — owner, admin, scoped staff (vendors.view) and
   *  team members granted products.view on THIS vendor. */
  private async mayReadVendorProducts(
    caller: AuthedUser | undefined,
    v: Vendor,
  ): Promise<boolean> {
    if (!caller) return false;
    if (caller.id === v.ownerId || caller.role === 'admin') return true;
    if (await scopedStaffMayAccessVendor(this.ds, caller, v.id, 'vendors.view'))
      return true;
    return this.teamHasProductPerm(caller.id, v.id, 'products.view');
  }
  /** Fix round 23 (X3): a PENDING vendor's products leaked publicly
   *  through GET /vendors/:id/products (no auth, no status filter) —
   *  the shared mirror reads it. Owner-or-admin still reads
   *  unfiltered (the vendor owner must see his own pending products
   *  in his panel; R22 W1 relies on this); everyone else gets
   *  approved-only — the same ownVendor rule as listProducts. */
  async listVendorProducts(
    vendorId: string,
    caller?: AuthedUser,
    page?: { limit?: unknown; offset?: unknown; page?: unknown },
  ) {
    const pgErr = paginationQueryError(page);
    if (pgErr) throw new BadRequestException(pgErr);
    // R55: a non-UUID vendorId can match no vendor (unknown UUIDs return
    // [] here) — never let it reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(vendorId)) return [];
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) return [];
    const privileged = await this.mayReadVendorProducts(caller, v);
    if (!privileged && v.status !== 'approved') return [];
    /* CATALOG-EXTRA P1-2: same category gate as getVendor — a
     * disabled/hidden category's products leaked through this public
     * path alone. Owner/admin/scoped staff (vendors.view) exempt. */
    if (!privileged) {
      const cat = v.categoryId
        ? await this.cats.findOne({ where: { id: v.categoryId } })
        : null;
      if (
        (!isCategoryActive(cat) ||
          // adv5-sections P1-3: directory sections publish no products.
          isNoProductPublishCategorySlug(cat?.slug)) &&
        !(
          caller &&
          (await scopedStaffMayAccessVendor(
            this.ds,
            caller,
            v.id,
            'vendors.view',
          ))
        )
      )
        return [];
      // Frozen / activation-paused vendor: products hidden from
      // guest/customer exactly as listProducts/getProduct (this
      // path previously checked status only, so an approved but
      // frozen vendor's shelf stayed public here). Owner/admin/
      // scoped staff/team (privileged) keep reading their panel.
      if (
        isActivityFrozen(v) ||
        !activationPowersOn(
          v.activationState,
          v.trialEndsAt,
          dayStr(new Date())!,
          v.status,
          normalizePendingTerms(v.pendingTerms),
        )
      )
        return [];
    }
    const pg = parsePagination(page);
    const rows = await this.products.find({
      where: { vendorId },
      order: {
        menuSection: 'ASC',
        sortOrder: 'ASC',
        createdAt: 'DESC',
        id: 'DESC',
      },
      take: pg.take,
      skip: pg.skip,
    });
    return this.attachProductFlags(
      await this.presentProductRows(rows, privileged),
      caller,
    );
  }
  /** Public product catalog (optional vendor filter) — the app boots its
   *  product lists from here instead of one request per vendor.
   *  Fix round 21, pass 2 (D1): only APPROVED vendors' products are
   *  public. A pending vendor's products (created by its owner while
   *  awaiting approval, now possible via CreateProductGuard) must not
   *  leak into the store before approval. The owner's own view is
   *  GET /vendors/:id/products, which stays unfiltered.
   *  Fix round 22 (W1 / B2): when the caller is authenticated and OWNS
   *  the vendor in ?vendorId=, the approved-only filter is dropped, so
   *  the merchant's own panel can read his own pending products through
   *  this list too (the reload re-sync path). Any other caller — another
   *  user, or logged out — still sees approved-only rows.
   *  R64f-W2 (issue 3): the platform owner (DB role admin) sees ALL
   *  products here too — the reset preview counts every Product row
   *  (R(Product).find()), so an admin list that hid a rejected /
   *  suspended vendor's rows would disagree with the preview by
   *  exactly those rows (live, 2026-12-06: the one rejected vendor
   *  holds 0 products, so the gap hid 0 rows — but the query
   *  definitions still diverged; getProduct/listVendorProducts
   *  already treat admin as privileged, this list was the outlier). */
  async listProducts(
    vendorId?: string,
    caller?: AuthedUser,
    opts?: {
      favoritesFirst?: boolean;
      limit?: unknown;
      offset?: unknown;
      page?: unknown;
    },
  ) {
    const pgErr = paginationQueryError(opts);
    if (pgErr) throw new BadRequestException(pgErr);
    // R55: a non-UUID vendorId can match no product (unknown UUIDs return
    // [] here) — never let it reach Postgres as a uuid cast and 500.
    if (vendorId && !UUID_RE.test(vendorId)) return [];
    const isAdmin = caller?.role === 'admin';
    let ownVendor = false;
    if (vendorId && caller) {
      const v = await this.vendors.findOne({ where: { id: vendorId } });
      // ADV5 catalog P2-4: scoped staff / products.view team read
      // their vendor's pending products here too (same rule as
      // listVendorProducts/getProduct).
      ownVendor = !!v && (await this.mayReadVendorProducts(caller, v));
    }
    const qb = this.products.createQueryBuilder('p').leftJoin('p.vendor', 'v');
    if (!ownVendor && !isAdmin)
      qb.where('v.status = :approved', { approved: 'approved' });
    if (vendorId) qb.andWhere('p.vendorId = :vendorId', { vendorId });
    // ULTIMATE-PERF + CATALOG-EXTRA P1-6: gate, ordering and
    // LIMIT/OFFSET all run in SQL on every path (see below).
    const pg = parsePagination(opts);
    /* CATALOG-EXTRA P1-6: favoritesFirst no longer cancels the SQL
     * page (it loaded every approved product, flagged and sliced in
     * JS). The favorites partition is an EXISTS order in SQL and
     * LIMIT/OFFSET always apply; the category gate stays in SQL. */
    if (!ownVendor && !isAdmin) {
      // adv5-sections P1-3: government/news publish no products —
      // rows carried there by a transfer leave the public catalog.
      qb.andWhere(`EXISTS (SELECT 1 FROM categories c
        WHERE c.id::text = v."categoryId"::text AND c."isActive" IS NOT FALSE
          AND c.slug NOT IN ('government', 'news'))`);
      // adv5 P2-14: frozen / non-activated vendors' products stayed
      // public while their ads/jobs hid.
      qb.andWhere(PUBLIC_VENDOR_LIVE_SQL);
    }
    if (opts?.favoritesFirst && caller) {
      qb.orderBy(
        `CASE WHEN EXISTS (SELECT 1 FROM favorites f
          WHERE f."userId" = :favUser AND f."targetType" = 'product'
            AND f."targetId"::text = p.id::text) THEN 0 ELSE 1 END`,
        'ASC',
      ).setParameter('favUser', caller.id);
      qb.addOrderBy('p.menuSection', 'ASC')
        .addOrderBy('p.sortOrder', 'ASC')
        .addOrderBy('p.createdAt', 'DESC')
        .addOrderBy('p.id', 'DESC');
    } else {
      // Food menu order + CATALOG-EXTRA P2-5 id tie-breaker.
      qb.orderBy('p.menuSection', 'ASC')
        .addOrderBy('p.sortOrder', 'ASC')
        .addOrderBy('p.createdAt', 'DESC')
        .addOrderBy('p.id', 'DESC');
    }
    qb.limit(pg.take).offset(pg.skip);
    const rows = await qb.getMany();
    return this.attachProductFlags(
      await this.presentProductRows(rows, ownVendor || isAdmin),
      caller,
    );
  }
  /** Fix round 23 (X3): a pending vendor's product was fetchable by
   *  id by anyone. A product whose vendor is not approved is a 404
   *  for the public — unless the caller is the vendor's owner or an
   *  admin. (404, not 403, so the product's existence stays hidden.) */
  async getProduct(id: string, caller?: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المنتج غير موجود');
    const p = await this.products.findOne({ where: { id } });
    if (!p) throw new NotFoundException('المنتج غير موجود');
    const v = await this.vendors.findOne({ where: { id: p.vendorId } });
    const privileged = !!v && (await this.mayReadVendorProducts(caller, v));
    /* CATALOG-EXTRA P2-1: an orphan product (vendor row gone) used to
     * skip both gates and read publicly; listProducts hides it, so
     * the direct link 404s for everyone but the platform owner. */
    if (!v && caller?.role !== 'admin')
      throw new NotFoundException('المنتج غير موجود');
    if (v && v.status !== 'approved' && !privileged)
      throw new NotFoundException('المنتج غير موجود');
    // بوابات الأقسام: منتج نشاط في قسم معطّل = 404 للعامة بالرابط المباشر.
    if (v && !privileged) {
      const cat = v.categoryId
        ? await this.cats.findOne({ where: { id: v.categoryId } })
        : null;
      if (!isCategoryActive(cat) || isNoProductPublishCategorySlug(cat?.slug))
        throw new NotFoundException('المنتج غير موجود');
      if (
        isActivityFrozen(v) ||
        !activationPowersOn(
          v.activationState,
          v.trialEndsAt,
          dayStr(new Date())!,
          v.status,
          normalizePendingTerms(v.pendingTerms),
        )
      )
        throw new NotFoundException('المنتج غير موجود');
    }
    const [flagged] = await this.attachProductFlags(
      await this.presentProductRows(
        [p],
        privileged || caller?.role === 'admin',
      ),
      caller,
    );
    return flagged;
  }
  async updateProduct(id: string, ownerId: string, rawDto: UpdateProductDto) {
    // R4-D460: whitelist before Object.assign(p, rest) below —
    // vendorId/id/createdAt can never be mass-assigned.
    const dto = pickAllowed(rawDto, [
      'nameAr',
      'description',
      'nameEn',
      'descriptionEn',
      'categoryId',
      'price',
      'oldPrice',
      'unit',
      'stock',
      'quantityType',
      'imageUrl',
      'isAvailable',
      'kind',
      'sizes',
      'menuSection',
      'menuSectionEn',
      'sortOrder',
      'sizePrices',
      'extras',
      'expiryDate',
      'batchCode',
      'serviceDurationMinutes',
      'depositAmount',
    ]);
    this.assertProductTextLengths(dto);
    // R4-D462 (train 19): service ceiling too (direct callers bypass DTO).
    if (dto.price !== undefined) assertMoneyCap(dto.price, 'سعر المنتج');
    if (dto.oldPrice !== undefined && dto.oldPrice !== null)
      assertMoneyCap(dto.oldPrice, 'السعر القديم');
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المنتج غير موجود');
    const p = await this.products.findOne({ where: { id } });
    if (!p) throw new NotFoundException('المنتج غير موجود');
    const v = await this.vendors.findOne({ where: { id: p.vendorId } });
    // R35 (F-LocalOnly, D-71): the owner edits vendor prices from the
    // admin «offers» tab (saveAdminPrice) — the old owner-only check
    // 403'd every such edit. Same admin bypass updateVendorProfile
    // already has: the platform owner may edit any vendor's product.
    if (!v) throw new ForbiddenException('المنتج ده مش بتاعك');
    if (v.ownerId !== ownerId) {
      const me = await this.users.findOne({ where: { id: ownerId } });
      if (
        (!me || me.role !== 'admin') &&
        !(await this.teamHasProductPerm(ownerId, v.id, 'products.update'))
      ) {
        throw new ForbiddenException('المنتج ده مش بتاعك');
      }
    }
    // Food-extra F-11: same first-subscription gate as create
    // (platform owner exempt). adv5 P2-14: admin may edit a
    // suspended vendor's product (same as delete); vendor/team may not.
    {
      const actor = await this.users.findOne({ where: { id: ownerId } });
      if (actor?.role !== 'admin') {
        await this.people.assertFirstSubscriptionPaid(v.id);
        if (v.status === 'suspended')
          throw new BadRequestException(
            'النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي',
          );
      }
    }
    // تجميد النشاط (أحمد 2026-12-11): لا تعديل منتج ولا خفض/تغيير
    // سعر للتاجر وفريقه وقت التجميد؛ المالك مستثنى.
    if (isActivityFrozen(v)) {
      const actor = await this.users.findOne({ where: { id: ownerId } });
      if (!actor || actor.role !== 'admin')
        throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
    }
    // أحمد 2026-12-09 (قسم واحد لكل تاجر): نقل منتج لقسم تاني مرفوض.
    if (dto.categoryId !== undefined && dto.categoryId !== v.categoryId) {
      throw new BadRequestException(
        'المنتج لازم يفضل في قسم نشاطك — التاجر قسم واحد بس',
      );
    }
    // ADV5 catalog P2-11 (stored-source arm): the form echoed a
    // generated twin without resending its Arabic source.
    if (
      typeof dto.nameEn === 'string' &&
      dto.nameEn.trim().length > PRODUCT_NAME_MAX
    ) {
      if (bilingualPair(p.nameAr, null).en === dto.nameEn.trim())
        dto.nameEn = truncateAtWord(dto.nameEn.trim(), PRODUCT_NAME_MAX);
      else
        throw new BadRequestException(
          `اسم المنتج بالإنجليزية طويل أوي (أكتر من ${PRODUCT_NAME_MAX} حرف) — اختصره.`,
        );
    }
    if (
      typeof dto.descriptionEn === 'string' &&
      dto.descriptionEn.trim().length > PRODUCT_DESCRIPTION_MAX
    ) {
      if (
        bilingualPair(p.description ?? '', null).en === dto.descriptionEn.trim()
      )
        dto.descriptionEn = truncateAtWord(
          dto.descriptionEn.trim(),
          PRODUCT_DESCRIPTION_MAX,
        );
      else
        throw new BadRequestException(
          `الوصف بالإنجليزية طويل أوي (أكتر من ${PRODUCT_DESCRIPTION_MAX} حرف) — اختصره.`,
        );
    }
    // adv5-sections P1-3: a product carried into government/news
    // by a transfer is not editable there (publishing is banned in
    // directory sections) — hiding it (isAvailable=false alone)
    // stays allowed so the owner can clean up before deleting.
    {
      const vendorCat = v.categoryId
        ? await this.cats.findOne({ where: { id: v.categoryId } })
        : null;
      if (isNoProductPublishCategorySlug(vendorCat?.slug)) {
        const keys = Object.keys(dto).filter(
          (k) => (dto as Record<string, unknown>)[k] !== undefined,
        );
        const hideOnly =
          keys.length === 1 && keys[0] === 'isAvailable' && !dto.isAvailable;
        if (!hideOnly)
          throw new BadRequestException(
            'قسم النشاط ده دليل وقراءة بس ومفيهوش نشر منتجات — المنتج ده مايتعدّلش هنا، اخفيه أو احذفه',
          );
      }
    }
    const oldAvailable = p.isAvailable;
    const oldImageUrl = p.imageUrl;
    const { sizes, sizePrices, extras, expiryDate, ...rest } =
      dto as Partial<ProductDto> & {
        sizes?: string[] | string | null;
      };
    // عقد المنتج (F1) على الحالة النهائية المدمجة: التعديل لا يفرّغ
    // الوصف/السعر، وتعديل منتج قديم ناقص (بلا وصف أو سعر صفر/سالب
    // أو oldPrice وهمي) يلزم إكماله في نفس التعديل — وإلا رفض عربي
    // واضح والصف القديم يبقى حيًا وظاهرًا كما هو. الصورة: مُدخلة
    // غير آمنة مرفوضة (R1-D402)؛ فارغة/محذوفة = افتراضي مناسب؛
    // صاحب الصورة يحتفظ بها لو لم يمسّها التعديل.
    const merged = {
      nameAr: rest.nameAr !== undefined ? rest.nameAr : p.nameAr,
      price: rest.price !== undefined ? rest.price : Number(p.price),
      oldPrice: rest.oldPrice !== undefined ? rest.oldPrice : p.oldPrice,
      description:
        rest.description !== undefined ? rest.description : p.description,
      // صورة قديمة غير آمنة مخزنة قبل الإصلاح لا تحبس التعديل:
      // تُعامل كبلا صورة وتُستبدل بالافتراضي عند الحفظ.
      imageUrl:
        rest.imageUrl !== undefined
          ? rest.imageUrl
          : presentProductImage(p) === p.imageUrl
            ? p.imageUrl
            : '',
    };
    const contractErr = productContractError(merged);
    if (contractErr) throw new BadRequestException(contractErr);
    const cat = v.categoryId
      ? await this.cats.findOne({ where: { id: v.categoryId } })
      : null;
    for (const k of Object.keys(rest)) {
      if ((rest as Record<string, unknown>)[k] === undefined) {
        delete (rest as Record<string, unknown>)[k];
      }
    }
    Object.assign(p, rest);
    p.nameAr = merged.nameAr.trim();
    p.description =
      typeof merged.description === 'string' ? merged.description.trim() : '';
    p.price = roundPrice(merged.price);
    p.oldPrice = merged.oldPrice != null ? roundPrice(merged.oldPrice) : null;
    const _prevImageUrl = p.imageUrl;
    p.imageUrl = resolveProductImageForWrite(merged.imageUrl, {
      nameAr: p.nameAr,
      description: p.description,
      categorySlug: cat?.slug ?? null,
      categoryName: cat?.nameAr ?? null,
      kind: p.kind ?? 'product',
    });
    if (p.imageUrl !== _prevImageUrl)
      p.imageAiGenerated = await this.aiImageUrlIsGenerated(
        p.vendorId,
        p.imageUrl,
      );
    // نوع الكمية النهائي: خدمة = مفتوحة دائمًا؛ منتج بلا قيمة في
    // التعديل يحتفظ بنوعه الحالي (لا يرجع للافتراضي).
    p.quantityType = normalizeQuantityType(
      rest.quantityType !== undefined ? rest.quantityType : p.quantityType,
      p.kind,
    );
    // An explicit sizes value (array, comma text, or null) replaces
    // the stored sizes; omitting the key leaves them untouched.
    if (sizes !== undefined) p.sizes = normalizeSizes(sizes);
    if (sizePrices !== undefined) {
      p.sizePrices = normalizeSizePrices(sizePrices);
    }
    // ADV7 P2-F1: reconcile the FINAL merged pair on every edit that
    // touches either field — clearing `sizes` while priced sizes
    // remain (or listing sizes that omit a priced one) re-derives
    // the union instead of storing a diverged, unorderable product.
    if (sizes !== undefined || sizePrices !== undefined) {
      const base = Array.isArray(p.sizes) ? p.sizes : [];
      const union = [
        ...base,
        ...(Array.isArray(p.sizePrices) ? p.sizePrices : [])
          .map((x) => x.size)
          .filter((x) => !base.includes(x)),
      ];
      p.sizes = union.length ? union : null;
    }
    if (extras !== undefined) p.extras = normalizeProductExtras(extras);
    if (expiryDate !== undefined)
      p.expiryDate = normalizeExpiryDate(expiryDate);
    if (rest.menuSection !== undefined) {
      p.menuSection = rest.menuSection?.trim() || null;
      // ADV6 P2-26: a changed section regenerates its twin unless
      // the vendor sent an explicit English name with it.
      if (rest.menuSectionEn === undefined)
        p.menuSectionEn = p.menuSection
          ? bilingualPair(p.menuSection, null).en
          : null;
    }
    if (rest.menuSectionEn !== undefined)
      p.menuSectionEn = rest.menuSectionEn?.trim() || null;
    if (rest.batchCode !== undefined)
      p.batchCode = rest.batchCode?.trim() || null;
    // Food-extra F-09: save ONLY the fields this edit actually sets,
    // onto a freshly LOCKED row. The old full-entity save resurrected
    // stock an order had just decremented (price edit read before the
    // order, saved after it). Stock moves only when explicitly sent.
    const patch: Partial<Product> = {
      ...rest,
      nameAr: p.nameAr,
      description: p.description,
      price: p.price,
      oldPrice: p.oldPrice,
      imageUrl: p.imageUrl,
      // Stage5 independent audit P2: the AI label recomputed above
      // (image changed to/from an approved AI URL) must ride the
      // patch — without it the locked row kept the stale flag, so
      // an AI image could lose its label (or an own photo keep a
      // false one) on every image-changing edit.
      imageAiGenerated: p.imageAiGenerated,
      quantityType: p.quantityType,
      menuSection: p.menuSection,
      menuSectionEn: p.menuSectionEn,
      batchCode: p.batchCode,
    };
    if (sizes !== undefined || sizePrices !== undefined) {
      patch.sizes = p.sizes;
      patch.sizePrices = p.sizePrices;
    }
    if (extras !== undefined) patch.extras = p.extras;
    if (expiryDate !== undefined) patch.expiryDate = p.expiryDate;
    let oldStock = Number(p.stock);
    let lockedOldImageUrl = oldImageUrl;
    let lockedOldAvailable = oldAvailable;
    const saved = await this.ds.transaction(async (tx) => {
      const locked = await tx.findOne(Product, {
        where: { id: p.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException('المنتج غير موجود');
      oldStock = Number(locked.stock);
      lockedOldImageUrl = locked.imageUrl;
      lockedOldAvailable = locked.isAvailable;
      // ADV8 P2-5: the patch was built from a pre-lock snapshot and
      // always carried name/description/price/image/quantityType/
      // menu/batch — a concurrent edit to any of those was silently
      // overwritten by this edit even though it never sent them.
      // Only fields this edit actually sent (or derives from a sent
      // field) are written, re-derived against the LOCKED row.
      if (rest.nameAr === undefined) delete patch.nameAr;
      if (rest.description === undefined) delete patch.description;
      if (rest.price === undefined) delete patch.price;
      if (rest.oldPrice === undefined) delete patch.oldPrice;
      if (rest.imageUrl === undefined) delete patch.imageUrl;
      else patch.imageAiGenerated = p.imageAiGenerated;
      if (rest.quantityType === undefined && rest.kind === undefined)
        delete patch.quantityType;
      else
        patch.quantityType = normalizeQuantityType(
          rest.quantityType !== undefined
            ? rest.quantityType
            : locked.quantityType,
          rest.kind ?? locked.kind,
        );
      if (rest.menuSection === undefined && rest.menuSectionEn === undefined) {
        delete patch.menuSection;
        delete patch.menuSectionEn;
      }
      if (rest.batchCode === undefined) delete patch.batchCode;
      if (sizes !== undefined || sizePrices !== undefined) {
        const baseSizes =
          sizes !== undefined
            ? (normalizeSizes(sizes) ?? [])
            : Array.isArray(locked.sizes)
              ? locked.sizes
              : [];
        const priced =
          sizePrices !== undefined
            ? (normalizeSizePrices(sizePrices) ?? [])
            : Array.isArray(locked.sizePrices)
              ? locked.sizePrices
              : [];
        const union = [
          ...baseSizes,
          ...priced.map((x) => x.size).filter((x) => !baseSizes.includes(x)),
        ];
        patch.sizes = union.length ? union : null;
        patch.sizePrices = priced.length ? priced : null;
      }
      // Contract on the locked merged state, not the stale snapshot.
      const lockedContractErr = productContractError({
        nameAr: patch.nameAr ?? locked.nameAr,
        price: patch.price ?? Number(locked.price),
        oldPrice:
          patch.oldPrice !== undefined ? patch.oldPrice : locked.oldPrice,
        description: patch.description ?? locked.description,
        imageUrl: patch.imageUrl ?? locked.imageUrl ?? '',
      });
      if (lockedContractErr) throw new BadRequestException(lockedContractErr);
      Object.assign(locked, patch);
      return tx.save(locked);
    });
    if (lockedOldImageUrl && lockedOldImageUrl !== saved.imageUrl)
      await this.cleanupProductPhoto(lockedOldImageUrl, [v.ownerId, ownerId]);
    // F32 DISCOVERY — restock / sell-out hook: a 0 → >0 transition
    // notifies the product's «notify me» watchers (once per stockout
    // event); a >0 → 0 transition arms the next event. Best-effort:
    // a notification failure must never fail the product save itself.
    try {
      await this.stockWatch.noteStockChange(
        saved.id,
        oldStock,
        lockedOldAvailable,
      );
    } catch {
      /* best effort — the stock write already succeeded */
    }
    await this.writeAudit(
      ownerId,
      'product.updated',
      'product',
      saved.id,
      saved.nameAr,
      {
        vendorId: saved.vendorId,
        fields: Object.keys(dto),
        price: Number(saved.price),
        stock: Number(saved.stock ?? 0),
        isAvailable: saved.isAvailable,
      },
    );
    return saved;
  }
  /** P1-2/P2-7: delete a replaced/removed product photo object
   *  only when NO authoritative record still references it — a
   *  copied product shares the same imageUrl, and deleting one
   *  copy used to break the other's image. Reference-check
   *  failure keeps the object (orphan sweep can reclaim it later);
   *  breaking a live image is the worse failure. */
  private async cleanupProductPhoto(
    imageUrl: string | null | undefined,
    ownerIds: readonly (string | null | undefined)[],
  ): Promise<void> {
    const path = extractStoragePath(imageUrl, ownerIds);
    if (!path) return;
    try {
      if (await this.uploads.isPhotoReferenced(path)) return;
      await this.uploads.removeObject(path);
    } catch {
      /* best effort — keep the object rather than break a record */
    }
  }
  async deleteProduct(id: string, ownerId: string) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('المنتج غير موجود');
    const p = await this.products.findOne({ where: { id } });
    if (!p) throw new NotFoundException('المنتج غير موجود');
    const v = await this.vendors.findOne({ where: { id: p.vendorId } });
    // R45 (owner-options F2): same admin bypass updateProduct already
    // has — the platform owner may delete any vendor's product. Without
    // it DELETE /products/:id 403'd the owner ('المنتج ده مش بتاعك') and
    // no owner surface could delete a product at all.
    if (!v) throw new ForbiddenException('المنتج ده مش بتاعك');
    if (v.ownerId !== ownerId) {
      const me = await this.users.findOne({ where: { id: ownerId } });
      if (
        (!me || me.role !== 'admin') &&
        !(await this.teamHasProductPerm(ownerId, v.id, 'products.delete'))
      ) {
        throw new ForbiddenException('المنتج ده مش بتاعك');
      }
    }
    // تجميد النشاط (أحمد 2026-12-11): قراءة فقط — لا حذف منتج
    // للتاجر وفريقه وقت التجميد؛ المالك مستثنى.
    if (isActivityFrozen(v)) {
      const actor = await this.users.findOne({ where: { id: ownerId } });
      if (!actor || actor.role !== 'admin')
        throw new BadRequestException(ACTIVITY_FROZEN_MESSAGE_AR);
    }
    // Food-extra F-11: same first-subscription gate as create.
    {
      const actor = await this.users.findOne({ where: { id: ownerId } });
      if (actor?.role !== 'admin')
        await this.people.assertFirstSubscriptionPaid(v.id);
    }
    // ADV8 P2-4: count + delete in ONE transaction under the
    // product row lock — order/service-booking creation locks the
    // same row, so a concurrent create either commits first (and
    // its reference is counted here) or waits and then 404s.
    // General-waitlist rows on the product are cancelled + their
    // owners notified, never orphaned.
    const { watchers, waitlistRows } = await this.ds.transaction(async (tx) => {
      const locked = await tx.findOne(Product, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException('المنتج غير موجود');
      const [itemRefs, bookingRefs] = await Promise.all([
        tx.getRepository(OrderItem).count({ where: { productId: id } }),
        tx.getRepository(Booking).count({ where: { productId: id } }),
      ]);
      if (itemRefs > 0 || bookingRefs > 0) {
        throw new ConflictException(
          'المنتج ده مرتبط بطلبات أو حجوزات — لا يمكن حذفه، عطّله من اللوحة لو مش عاوزه يظهر',
        );
      }
      await tx.query(
        `UPDATE service_request_quotes SET status = 'withdrawn'
            WHERE "productId" = $1 AND status = 'open'`,
        [id],
      );
      const waitRows = await tx.find(BookingWaitlist, {
        where: { productId: id, status: In(['waiting', 'notified']) },
      });
      for (const w of waitRows)
        await tx.update(BookingWaitlist, { id: w.id }, { status: 'cancelled' });
      const watcherRows = await tx
        .getRepository(StockWatcher)
        .find({ where: { productId: id }, take: 5000 });
      await tx.getRepository(StockWatcher).delete({ productId: id });
      await tx
        .getRepository(Favorite)
        .delete({ targetType: 'product', targetId: id });
      await tx.remove(locked);
      return { watchers: watcherRows, waitlistRows: waitRows };
    });
    for (const w of watchers) {
      const _prep = prepareNotification(
        w.userId,
        'stock_watch_closed',
        'منتج كنت بتراقبه اتشال',
        `«${p.nameAr}» اتشال من المنصة، فمراقبة توفره اتقفلت.`,
        { productId: id },
      );
      await this.notifications
        .save(
          this.notifications.create({
            userId: w.userId,
            type: 'stock_watch_closed',
            titleAr: _prep.titleAr,
            bodyAr: _prep.bodyAr,
            titleEn: _prep.titleEn,
            bodyEn: _prep.bodyEn,
            data: _prep.data,
          }),
        )
        .catch(() => undefined);
    }
    for (const w of waitlistRows) {
      const _prep = prepareNotification(
        w.userId,
        'booking',
        'اتلغى انتظارك لموعد',
        `الخدمة «${p.nameAr}» اللي كنت منتظر موعدها اتشالت، فانتظارك ليوم ${String(w.date).slice(0, 10)} الساعة ${w.startTime} اتلغى — اختر خدمة أو موعدًا تاني.`,
        { productId: id, vendorId: p.vendorId },
      );
      await this.notifications
        .save(
          this.notifications.create({
            userId: w.userId,
            type: 'booking',
            titleAr: _prep.titleAr,
            bodyAr: _prep.bodyAr,
            titleEn: _prep.titleEn,
            bodyEn: _prep.bodyEn,
            data: _prep.data,
          }),
        )
        .catch(() => undefined);
    }
    await this.cleanupProductPhoto(p.imageUrl, [v.ownerId, ownerId]);
    // R64 (D5) — صف تدقيق بعد الحذف. editedBy يفرّق حذف التاجر لمنتجه
    // عن حذف المالك (نمط R63): الدور يُقرأ من قاعدة البيانات لا من
    // الـ JWT. التفاصيل: أسماء فقط.
    const actor = await this.users.findOne({ where: { id: ownerId } });
    await this.audit.save(
      this.audit.create({
        actorId: ownerId,
        actorName: actor?.fullName ?? null,
        action: 'product.deleted',
        resourceType: 'product',
        resourceId: id,
        resourceName: p.nameAr,
        details: {
          nameAr: p.nameAr,
          vendorId: p.vendorId,
          editedBy: actor?.role === 'admin' ? 'owner' : 'vendor',
        },
      }),
    );
    return { deleted: true };
  }
  async comparePrices(
    nameAr: unknown,
    page?: { limit?: unknown; offset?: unknown; page?: unknown },
  ) {
    const pgErr = paginationQueryError(page);
    if (pgErr) throw new BadRequestException(pgErr);
    const name = scalarQueryParam(nameAr) ?? '';
    if (!name.trim())
      throw new BadRequestException('اكتب الاسم اللي بتدوّر عليه');
    /* CATALOG-EXTRA P2-6: bilingual + Arabic-folded like vendor
     * search (nameEn/descriptionEn were invisible; «اعلانات» missed
     * «الإعلانات»), and the category gate is IS NOT FALSE like the
     * rest of the system (NULL isActive = active). */
    const needle = name
      .trim()
      .slice(0, 200)
      .toLowerCase()
      .replace(/[إأآٱ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/ؤ/g, 'و')
      .replace(/ئ/g, 'ي');
    const like = `%${escapeLikePattern(needle)}%`;
    /* Capacity-adv5 P1-4: translate(col) without COALESCE so the
     * folded expression indexes match verbatim (NULL -> not-true). */
    const fold = (col: string) =>
      `translate(${col}, 'إأآٱةىؤئ', 'ااااهيوي') ILIKE :n`;
    const rows = this.products
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.vendor', 'v')
      .where(
        `(${fold('p."nameAr"')} OR ${fold('p."nameEn"')} OR ${fold('p.description')} OR ${fold('p."descriptionEn"')} OR ${fold('p."descriptionAr"')})`,
        { n: like },
      )
      .andWhere('p.isAvailable = true')
      // ADV5 catalog P2-5: an out-of-stock limited product must
      // not headline as «cheapest» — open-quantity always counts.
      .andWhere('(p."quantityType" = :openQty OR p.stock > 0)', {
        openQty: 'open',
      })
      // Fix round 21, pass 2 (D1): no price comparison against a
      // vendor the public cannot buy from yet — pending vendors stay
      // out of public product discovery until approved.
      .andWhere('v.status = :approved', { approved: 'approved' })
      // بوابات الأقسام: مقارنة الأسعار لا تشمل قسمًا معطّلًا.
      // team09-r1 (2026-12-12): categories.id is uuid while
      // vendors."categoryId" is varchar — the uncast comparison
      // 500'd every compare call (uuid = character varying).
      // Cast like admin/people do (c.id::text = v."categoryId"::text).
      .andWhere(
        // adv5-sections P1-3: directory sections publish no products.
        'EXISTS (SELECT 1 FROM categories c WHERE c.id::text = v."categoryId"::text AND c."isActive" IS NOT FALSE AND c.slug NOT IN (\'government\', \'news\'))',
      )
      // Frozen / activation-paused vendors are not discoverable
      // here either (same gate as listProducts).
      .andWhere(PUBLIC_VENDOR_LIVE_SQL)
      .orderBy('p.price', 'ASC')
      .addOrderBy('p.id', 'ASC');
    // ADV5 catalog P2-6: real pagination + truncation signal
    // (hasMore rides the array; the controller mirrors it into
    // the X-Has-More header, body stays a plain array).
    const pg = parsePagination(page, 100, 100);
    const fetched = await rows
      .take(pg.take + 1)
      .skip(pg.skip)
      .getMany();
    const hasMore = fetched.length > pg.take;
    const out = fetched.slice(0, pg.take).map((p) => ({
      productId: p.id,
      nameAr: p.nameAr,
      nameEn: p.nameEn ?? null,
      price: Number(p.price),
      vendorId: p.vendorId,
      vendorName: (p as Product & { vendor: Vendor }).vendor?.nameAr,
      vendorNameEn: (p as Product & { vendor: Vendor }).vendor?.nameEn ?? null,
      inStock: true,
    }));
    return Object.assign(out, { hasMore });
  }

  /** Fix round 8 — drug search (public). Searches the PRODUCTS of
   *  pharmacy-category vendors by name/description (ILIKE). An empty `q`
   *  returns pharmacy products (limit 50) — the «browse the pharmacy»
   *  case. Each drug belongs to exactly ONE pharmacy (see
   *  round8-seed-data.ts), so the pharmacyName honestly says who stocks
   *  it. inStock = stock > 0 AND isAvailable (an unavailable drug is
   *  still listed, with inStock:false — the customer can ask for an
   *  alternative instead of seeing a silent miss). */
  async searchDrugs(
    q?: unknown,
    page?: { limit?: unknown; offset?: unknown; page?: unknown },
  ) {
    const pgErr = paginationQueryError(page);
    if (pgErr) throw new BadRequestException(pgErr);
    const qText = scalarQueryParam(q);
    // Fix round 21, pass 2 (D1): only APPROVED pharmacies are
    // searchable — a pending pharmacy's drugs must not leak publicly.
    const pharmCat = await this.cats.findOne({ where: { slug: 'pharmacies' } });
    // بوابات الأقسام: قسم الصيدليات معطّل = بحث الأدوية فاضي.
    if (!isCategoryActive(pharmCat))
      return Object.assign([], { hasMore: false });
    /* CATALOG-EXTRA P2-6: join vendors in SQL instead of loading
     * every approved pharmacy to build an IN list; whitespace-only q
     * browses (was a literal spaces search); bilingual + folded. */
    const needle = (qText ?? '')
      .trim()
      .slice(0, 200)
      .toLowerCase()
      .replace(/[إأآٱ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/ؤ/g, 'و')
      .replace(/ئ/g, 'ي');
    const like = needle ? `%${escapeLikePattern(needle)}%` : null;
    const fold = (col: string) =>
      `translate(${col}, 'إأآٱةىؤئ', 'ااااهيوي') ILIKE :q`;
    const rowsQb = this.products
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.vendor', 'v')
      .where('v."categoryId" = :pharmCat', { pharmCat: pharmCat!.id })
      .andWhere('v.status = :approved', { approved: 'approved' })
      // Frozen / activation-paused pharmacies are not searchable
      // (same gate as listProducts).
      .andWhere(PUBLIC_VENDOR_LIVE_SQL)
      .andWhere(
        like
          ? `(${fold('p."nameAr"')} OR ${fold('p."nameEn"')} OR ${fold('p.description')} OR ${fold('p."descriptionEn"')} OR ${fold('p."descriptionAr"')})`
          : '1=1',
        like ? { q: like } : {},
      )
      .orderBy('p.nameAr', 'ASC')
      .addOrderBy('p.id', 'ASC');
    const pg = parsePagination(page, 50, 100);
    const fetched = await rowsQb
      .take(pg.take + 1)
      .skip(pg.skip)
      .getMany();
    const hasMore = fetched.length > pg.take;
    const rows = fetched.slice(0, pg.take);
    const byId = new Map(
      rows.map((p) => [p.vendorId, (p as Product & { vendor: Vendor }).vendor]),
    );
    return Object.assign(
      rows.map((p) => ({
        id: p.id,
        name: p.nameAr,
        nameAr: p.nameAr,
        nameEn: p.nameEn ?? null,
        price: Number(p.price),
        oldPrice: p.oldPrice != null ? Number(p.oldPrice) : null,
        pharmacyName: byId.get(p.vendorId)?.nameAr ?? null,
        pharmacyNameEn: byId.get(p.vendorId)?.nameEn ?? null,
        vendorId: p.vendorId,
        inStock: p.isAvailable && (isOpenQuantity(p) || p.stock > 0),
        quantityType: p.quantityType ?? 'limited',
        // GEO-EXTRA P2-5: exact stock is competitive data the public
        // shape does not need beside inStock — removed.
        description: p.description ?? null,
        descriptionAr: p.descriptionAr ?? null,
        descriptionEn: p.descriptionEn ?? null,
        /* R35 (item 51) — drug search results carry the product image
         (the seed carries one per drug); the UI renders it. */
        imageUrl: presentProductImage({
          ...p,
          categorySlug: 'pharmacies',
          categoryName: 'الصيدليات',
        }),
      })),
      { hasMore },
    );
  }

  /** Round-8b trial-wording heal (2026-11-28): the round-8 ported seed
   *  carried user-visible «تجريبي» wording and invented ratings into
   *  live product/vendor fields. Pure text rewrite — prices, stock and
   *  row counts are never touched, nothing is deleted. Idempotent: a
   *  second run finds no dirty row and changes 0.
   *  Rules (mirror the fixed sources in round8-seed-data.ts / seed.ts):
   *  - product names: drop any parenthetical containing «تجريبي»
   *    («(موديل تجريبي)», «(بديل تجريبي)», «(تجريبي)»);
   *  - descriptions: strip the invented-rating segment
   *    « — التقييم: X/5.»; «شهادة حضور تجريبية.» -> «شهادة حضور.»;
   *    drop «نفس الموديل التجريبي — » and any parenthetical with
   *    «تجريبي» («(موديل تجريبي للمقارنة)»);
   *  - vendor descriptions: drop the «هذا هو النشاط التجريبي …» sentence.
   *  A last-resort pass removes any leftover «تجريبي» token so no
   *  user-visible field can still carry it, then tidies spacing. */
  cleanTrialText(text: string | null | undefined): string | null | undefined {
    if (!text) return text;
    let t = text;
    // Invented rating: « — التقييم: 4.6/5.» at the end of a home-service
    // description -> keep the ETA sentence, ending with a single period.
    t = t.replace(/ — التقييم: \d+(?:\.\d+)?\/5\./g, '.');
    t = t.replace(/شهادة حضور تجريبية\./g, 'شهادة حضور.');
    t = t.replace(/نفس الموديل التجريبي — /g, '');
    t = t.replace(/هذا هو النشاط التجريبي[^.]*\./g, '');
    // Any parenthetical carrying «تجريبي» (names + descriptions alike).
    t = t.replace(/\s*\([^)]*تجريبي[^)]*\)/g, '');
    // Last resort: any leftover «تجريبي»/«تجريبية» token (unknown variant).
    t = t.replace(/\s*تجريبي[ة]?\s*/g, ' ');
    t = t.replace(/ — التقييم:[^.]*\.?/g, '');
    t = t
      .replace(/\s+([.,])/g, '$1')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return t;
  }

  async cleanTrialWording() {
    if (!seedHealEnabled())
      return {
        productsRenamed: 0,
        productsRedescribed: 0,
        vendorsRenamed: 0,
        vendorsRedescribed: 0,
      };
    const out: Record<string, number> = {
      productsRenamed: 0,
      productsRedescribed: 0,
      vendorsRenamed: 0,
      vendorsRedescribed: 0,
    };
    // Capacity P2-5: was a full products+vendors load (twice per
    // boot). Only rows that can possibly change are fetched —
    // name/description containing the trial wording or the invented
    // rating marker — with just the columns the heal reads.
    const trialLike = [
      { nameAr: Like('%تجريب%') },
      { description: Like('%تجريب%') },
      { description: Like('%التقييم:%') },
    ];
    for (const p of await this.products.find({
      where: trialLike,
      select: { id: true, nameAr: true, description: true },
    })) {
      let changed = false;
      const name = this.cleanTrialText(p.nameAr);
      if (typeof name === 'string' && name !== p.nameAr) {
        p.nameAr = name;
        out.productsRenamed++;
        changed = true;
      }
      const desc = this.cleanTrialText(p.description);
      if (typeof desc === 'string' && desc !== p.description) {
        p.description = desc;
        out.productsRedescribed++;
        changed = true;
      }
      if (changed)
        await this.products.update(p.id, {
          nameAr: p.nameAr,
          description: p.description,
        });
    }
    for (const v of await this.vendors.find({
      where: trialLike,
      select: { id: true, nameAr: true, description: true },
    })) {
      let changed = false;
      const name = this.cleanTrialText(v.nameAr);
      if (typeof name === 'string' && name !== v.nameAr) {
        v.nameAr = name;
        out.vendorsRenamed++;
        changed = true;
      }
      const desc = this.cleanTrialText(v.description);
      if (typeof desc === 'string' && desc !== v.description) {
        v.description = desc;
        out.vendorsRedescribed++;
        changed = true;
      }
      if (changed)
        await this.vendors.update(v.id, {
          nameAr: v.nameAr,
          description: v.description,
        });
    }
    return out;
  }

  /** Fix round 8 — boot heal for the live DB (idempotent; same pattern
   *  as the round-6 orphan cleanup). The seed only runs on an empty DB,
   *  so every live-data fix below is guarded to apply ONLY when the old
   *  value is still present. Nothing is ever deleted.
   *  - hall total 3000 -> 10000 (deposit stays 3000) — only when the row
   *    still reads pricePerUnit 3000 AND depositAmount 3000;
   *  - doctor resources: b-doc1 fee 200 + hours 17:00–22:00, b-doc2 fee
   *    150 + hours 09:00–23:00 (guarded by vendor nameAr);
   *  - doctor vendors: fill missing description/phone/hours from the
   *    BIZ_SEED values (the kids clinic vendor had none at all);
   *  - round-8 products (drugs, shop, vehicles, maintenance, courses,
   *    home services): insert any missing row, matched by name+vendor.
   *  Returns counts; a failure must never fail the boot (main.ts wraps
   *  the call in try/catch). */
  async healRound8Catalog() {
    if (!seedHealEnabled())
      return {
        hallFixed: 0,
        doctorsFixed: 0,
        doctorVendorsFilled: 0,
        productsInserted: 0,
        skippedSeedOff: 1,
      };
    // Trial wording FIRST: the sources were fixed to clean names, so the
    // insert loop below must see the renamed live rows (else it would
    // insert clean duplicates alongside the dirty originals).
    const trial = await this.cleanTrialWording();
    const out: Record<string, number> = {
      hallFixed: 0,
      doctorsFixed: 0,
      doctorVendorsFilled: 0,
      productsInserted: 0,
      ...trial,
    };
    const vendors = await this.vendors.find();
    const byName = new Map(vendors.map((v) => [v.nameAr, v]));

    // Hall: deposit = total was a contradiction («يُخصم من إجمالي الحجز»
    // cannot hold when the deposit IS the total). Total becomes 10000,
    // deposit stays 3000 (30%).
    const halls = await this.resources.find({ where: { type: 'hall' } });
    for (const h of halls) {
      if (Number(h.pricePerUnit) === 3000 && Number(h.depositAmount) === 3000) {
        h.pricePerUnit = 10000;
        h.depositRefundPolicy =
          'عربون حجز القاعة 3000 جنيه من إجمالي 10000 جنيه — يُخصم من إجمالي الحجز؛ يُسترد كاملًا عند الإلغاء قبل 7 أيام، ويُسترد 50% عند الإلغاء قبل 3 أيام، ولا يُسترد عند الإلغاء بعد ذلك.';
        await this.resources.save(h);
        out.hallFixed++;
      }
    }

    // Doctor resources (guarded by vendor name; the kids clinic resource
    // «د. أحمد — أطفال» stays 150 / 09:00–17:00 — the E2E suite takes
    // resources[0] by type and assumes those values).
    const doctorFix: Record<
      string,
      { price: number; from: string; to: string }
    > = {
      'عيادة د. أحمد سامي — طب الأطفال': {
        price: 200,
        from: '17:00',
        to: '22:00',
      },
      'مركز النور الطبي': { price: 150, from: '09:00', to: '23:00' },
    };
    for (const [name, fix] of Object.entries(doctorFix)) {
      const v = byName.get(name);
      if (!v) continue;
      const res = await this.resources.find({
        where: { vendorId: v.id, type: 'doctor' },
      });
      for (const r of res) {
        const wh = r.workingHours;
        if (
          Number(r.pricePerUnit) !== fix.price ||
          wh?.from !== fix.from ||
          wh?.to !== fix.to
        ) {
          r.pricePerUnit = fix.price;
          r.workingHours = {
            from: fix.from,
            to: fix.to,
            slotMinutes: wh?.slotMinutes ?? 30,
          };
          await this.resources.save(r);
          out.doctorsFixed++;
        }
      }
    }

    // Doctor vendors: fill missing description/phone/hours (BIZ_SEED
    // values; the kids clinic vendor was created without any of them).
    const doctorVendorFill: Record<
      string,
      { description: string; hours: string }
    > = {
      'عيادة د. أحمد — أطفال': {
        description: 'عيادة أطفال — كشف ومتابعة للأطفال وحديثي الولادة.',
        hours: '9 صباحًا — 5 مساءً',
      },
      'عيادة د. أحمد سامي — طب الأطفال': {
        description:
          'استشاري طب الأطفال وحديثي الولادة. الحجز المسبق بالتليفون.',
        hours: '5 مساءً — 10 مساءً',
      },
      'مركز النور الطبي': {
        description: 'عيادات باطنة وأسنان وجلدية ومعمل تحاليل في مكان واحد.',
        hours: '9 صباحًا — 11 مساءً',
      },
    };
    for (const [name, fill] of Object.entries(doctorVendorFill)) {
      const v = byName.get(name);
      if (!v) continue;
      let changed = false;
      if (!v.description) {
        v.description = fill.description;
        changed = true;
      }
      if (!v.hours) {
        v.hours = fill.hours;
        changed = true;
      }
      if (changed) {
        await this.vendors.save(v);
        out.doctorVendorsFilled++;
      }
    }

    // Round-8 products: insert missing ones (match by name + vendor).
    for (const p of ALL_R8_PRODUCTS) {
      const v = byName.get(p.vendorName);
      if (!v) continue;
      const existing = await this.products.findOne({
        where: { vendorId: v.id, nameAr: p.nameAr },
      });
      if (existing) {
        // Fix round 10 follow-up (2026-11-29) — backfill kind on the
        // live rows the seed already created: the 4 seeded car-
        // maintenance services of مركز الأمان (kind: 'service' in
        // round8-seed-data.ts) were inserted before the kind column
        // existed, so they sit at the 'product' default. Fix round 12
        // (2026-11-29) extends the same backfill to the 21 seeded
        // home-service providers (b-hsv1/b-hsv2, incl. «محمود
        // السباك») — same defect, same rows: they were seeded without
        // kind, so the frontend's kind-only service filter hid them
        // from the home-services section. Targeted data fix keyed on
        // the seed list only — nothing is guessed from names at
        // runtime, and a row already flagged is untouched.
        // Idempotent; also runs on boot via main.ts.
        if (p.kind === 'service' && existing.kind !== 'service') {
          existing.kind = 'service';
          await this.products.save(existing);
          out.productsKindFixed = (out.productsKindFixed ?? 0) + 1;
        }
        // Fix round 35 (D-S3-07/S5-D11) — backfill imageUrl for seeded
        // products whose seed gained a photo after they were inserted
        // (vehicles + shops); a row that already has one is untouched.
        if (p.imageUrl && !existing.imageUrl) {
          existing.imageUrl = p.imageUrl;
          await this.products.save(existing);
          out.productsImageFixed = (out.productsImageFixed ?? 0) + 1;
        }
        continue;
      }
      await this.products.save(
        this.products.create({
          vendorId: v.id,
          categoryId: v.categoryId,
          nameAr: p.nameAr,
          description: p.description,
          price: p.price,
          oldPrice: p.oldPrice ?? null,
          unit: 'piece',
          stock: p.stock ?? 0,
          isAvailable: p.isAvailable ?? true,
          imageUrl: p.imageUrl,
          kind: p.kind ?? 'product',
          quantityType: normalizeQuantityType(undefined, p.kind ?? 'product'),
        }),
      );
      out.productsInserted++;
    }

    // Fix round 35 (D-S3-05) — backfill unit for the four seeded grocery
    // products (p7 liter, p8/p9/p10 kilo): rows seeded before the unit
    // was wired sit at the 'piece' default. Guarded: only 'piece'/
    // empty rows, keyed on the seed names — a vendor-set unit is never
    // overwritten. Idempotent; also runs on boot via main.ts.
    const GROCERY_UNITS: [string, string, string][] = [
      ['سوبر ماركت الخير', 'زيت عباد الشمس 1 لتر', 'liter'],
      ['سوبر ماركت الخير', 'أرز مصري 5 كجم', 'kilo'],
      ['سوبر ماركت الخير', 'سكر أبيض 1 كجم', 'kilo'],
      ['خضار وفاكهة البلد', 'طماطم بلدي (1 كجم)', 'kilo'],
    ];
    for (const [vendorName, nameAr, unit] of GROCERY_UNITS) {
      const v = byName.get(vendorName);
      if (!v) continue;
      const existing = await this.products.findOne({
        where: { vendorId: v.id, nameAr },
      });
      if (!existing) continue;
      if ((existing.unit || 'piece') === 'piece') {
        existing.unit = unit;
        await this.products.save(existing);
        out.productsUnitFixed = (out.productsUnitFixed ?? 0) + 1;
      }
    }

    // Fix round 35 (D9) — backfill vendor photos for the seed
    // businesses whose seed gained an imageUrl after they were
    // inserted. Guarded: only empty rows, keyed on the seed names.
    // Idempotent; also runs on boot via main.ts.
    const VENDOR_IMG_HEAL: [string, string][] = [
      [
        'مطعم دار الضيافة',
        'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=640&q=70',
      ],
      [
        'سوبر ماركت الخير',
        'https://images.unsplash.com/photo-1474979266404-7eaacbcd87c5?auto=format&fit=crop&w=640&q=70',
      ],
      [
        'خضار وفاكهة البلد',
        'https://images.unsplash.com/photo-1592924357228-91a4daadcfea?auto=format&fit=crop&w=640&q=70',
      ],
      [
        'أزياء الأميرة',
        'https://images.unsplash.com/photo-1441986300917-64674bd600d8?auto=format&fit=crop&w=640&q=70',
      ],
      [
        'فون ستور',
        'https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=640&q=70',
      ],
      [
        'عالم الموبايلات والصيانة',
        'https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=640&q=70',
      ],
      [
        'صيدلية الشفاء',
        'https://images.unsplash.com/photo-1471864190281-a93a3070b6de?auto=format&fit=crop&w=640&q=70',
      ],
      [
        'ملعب النجوم الخماسي',
        'https://images.unsplash.com/photo-1529900748604-07564a03e7a6?auto=format&fit=crop&w=640&q=70',
      ],
      [
        'مول ديرب التجاري',
        'https://images.pexels.com/photos/26736140/pexels-photo-26736140/free-photo-of-black-elegant-leather-handbag-against-white-background.jpeg?auto=compress&w=1260&h=750&dpr=1',
      ],
      [
        'العطور الملكية',
        'https://upload.wikimedia.org/wikipedia/commons/thumb/b/b3/Bottle_of_L%27Aimant_perfume_-_Coty_-1927-1.jpg/960px-Bottle_of_L%27Aimant_perfume_-_Coty_-1927-1.jpg',
      ],
      [
        'معرض النور للسيارات',
        'https://upload.wikimedia.org/wikipedia/commons/thumb/5/52/2019_Hyundai_Elantra_Sedan.jpg/960px-2019_Hyundai_Elantra_Sedan.jpg',
      ],
    ];
    for (const [vendorName, imageUrl] of VENDOR_IMG_HEAL) {
      const v = byName.get(vendorName);
      if (!v) continue;
      if (!v.imageUrl) {
        v.imageUrl = imageUrl;
        await this.vendors.save(v);
        out.vendorImageFixed = (out.vendorImageFixed ?? 0) + 1;
      }
    }

    // Fix round 35 (S1-D7) — the three E2E seed products (seed.ts) were
    // created without imageUrl even though verified photos exist for
    // them (grilled-chicken spread = PROD_IMG p1, margherita pizza
    // photo viewed 2026-12-02, vitamin-C pills = PROD_IMG p15).
    // Guarded: only empty rows, keyed on (vendor, exact name) so a
    // vendor's own same-named product is never re-photographed.
    // Idempotent; also runs on boot via main.ts.
    const TRIO_IMG_HEAL: [string, string, string][] = [
      [
        'مطعم الشيف — ديرب نجم',
        'وجبة فراخ مشوية',
        'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=640&q=70',
      ],
      [
        'مطعم الشيف — ديرب نجم',
        'بيتزا خضار كبيرة',
        'https://thumb.wikimedia.org/wikipedia/commons/thumb/1/13/Margarita_Pizza.jpg/960px-Margarita_Pizza.jpg',
      ],
      [
        'صيدلية النور',
        'فيتامين سي 1000',
        'https://images.unsplash.com/photo-1471864190281-a93a3070b6de?auto=format&fit=crop&w=640&q=70',
      ],
    ];
    for (const [vendorName, nameAr, imageUrl] of TRIO_IMG_HEAL) {
      const v = byName.get(vendorName);
      if (!v) continue;
      const existing = await this.products.findOne({
        where: { vendorId: v.id, nameAr },
      });
      if (!existing) continue;
      if (!existing.imageUrl) {
        existing.imageUrl = imageUrl;
        await this.products.save(existing);
        out.productsPhotoFixed = (out.productsPhotoFixed ?? 0) + 1;
      }
    }
    return out;
  }

  /** Fix round 10 (D-DOC-1) — doctor slots are ONE HOUR, not 30 min:
   *  the UI books doctor slots by the hour (e.g. 21:00–22:00), but the
   *  seed wrote workingHours.slotMinutes = 30 for every doctor
   *  resource, so createBooking stored durationMinutes 30 and endTime
   *  start+30 for an hour-long booking. The seed now writes 60; this
   *  heal fixes the live rows (guarded: only slotMinutes === 30, the
   *  old seed value — a resource deliberately set to anything else is
   *  untouched). Idempotent; also runs on boot via main.ts. */
  async healDoctorSlotMinutes() {
    const res = await this.resources.find({ where: { type: 'doctor' } });
    let fixed = 0;
    for (const r of res) {
      const wh = r.workingHours;
      if (wh && wh.slotMinutes === 30) {
        r.workingHours = { from: wh.from, to: wh.to, slotMinutes: 60 };
        await this.resources.save(r);
        fixed++;
      }
    }
    return { doctorSlotsFixed: fixed, checked: res.length };
  }

  /** Fix round 14 (Ahmed notes 19/37) — doctor follow-up defaults
   *  (round-10/12 heal pattern): rows that predate round 14 carry
   *  followUpCount/followUpPrices NULL. The read + pricing paths
   *  already default them in memory, but the stored row should say
   *  it too (GET /resources shows the real settings, and a PATCH
   *  that changes only the count must not read a null array). Only
   *  NULLs are filled — a doctor who deliberately set 0 follow-ups
   *  or his own prices is never overwritten. Idempotent; also runs
   *  on boot via main.ts. Defaults: 2 follow-ups; 1st free, 2nd 50. */
  async healDoctorFollowUpDefaults() {
    const res = await this.resources.find({ where: { type: 'doctor' } });
    let fixed = 0;
    for (const r of res) {
      let changed = false;
      if (r.followUpCount === null || r.followUpCount === undefined) {
        r.followUpCount = DOCTOR_FOLLOW_UP_DEFAULT_COUNT;
        changed = true;
      }
      if (r.followUpPrices === null || r.followUpPrices === undefined) {
        r.followUpPrices = [...DOCTOR_FOLLOW_UP_DEFAULT_PRICES];
        changed = true;
      }
      if (changed) {
        await this.resources.save(r);
        fixed++;
      }
    }
    return { doctorFollowUpsFixed: fixed, checked: res.length };
  }

  /** Fix round 10 (W20-B3) — a vendor's Vodafone Cash IS his business
   *  phone unless he registered something else: the seed already
   *  derives exactly this for the demo catalog (paymentDetails =
   *  {wallets:{vodafone: phone}}), but vendors created through the
   *  join/owner-create paths got paymentDetails = {} and therefore
   *  offered NO direct method at all — POST /orders and POST
   *  /bookings with a wallet method 400'd ('Vendor does not offer
   *  this payment method') and the frontend prepaid gate dead-ended.
   *  This heal fills the default ONLY where the store has nothing at
   *  all (no bank account, no wallet, no InstaPay) AND the vendor has
   *  a valid Egyptian mobile on file. Nothing is invented: a vendor
   *  with no phone keeps empty details, and a vendor with ANY stored
   *  detail is never overwritten. Idempotent; also runs on boot.
   *  R35 (sections item 8 / D-48) — REMOVED, do not restore: a phone
   *  number is NOT proof of a Vodafone Cash wallet, and writing
   *  {wallets:{vodafone: <phone>}} into the DB let customers transfer
   *  to a wallet that may not exist. Only explicitly registered
   *  details are ever offered now (see createVendor / owner-create,
   *  which store {} when nothing was passed). Pre-existing rows
   *  written by this heal keep their values — the heal cannot tell a
   *  healed row from one the vendor registered himself — so the
   *  vendor/owner should correct them in the panel if they are wrong. */
}

@Controller('categories')
export class CategoriesController {
  constructor(private svc: CatalogService) {}
  @UseGuards(OptionalJwtGuard)
  @Get()
  list(
    @CurrentUser() u?: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    return this.svc.listCategories(u, { limit, offset, page });
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('categories.manage')
  @Post()
  create(
    @Body(new ValidationPipe({ whitelist: true })) dto: CategoryDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.createCategory(dto, u?.id ?? null);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('categories.manage')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateCategoryDto,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.updateCategory(id, dto, u?.id ?? null);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('categories.manage')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteCategory(id, u);
  }
}

/** Fix round 21, pass 2 (D1) — product creation on a vendor.
 *  The plain `products.create` permission only exists on the vendor
 *  role, but a join requester is still role `customer` until his
 *  vendor is APPROVED — so the onboarding sheet's unapproved branch
 *  (POST /vendors -> 201 pending, then POST /vendors/:id/products)
 *  could never save the entered product (403, product lost).
 *  This guard allows the create when EITHER the caller holds
 *  `products.create` (approved vendor / admin / granted staff — the
 *  old behaviour) OR the caller OWNS the vendor AND the vendor is
 *  still `pending` approval. Nothing else is granted: a different
 *  customer still gets 403, a rejected vendor's owner still gets 403
 *  (suspended is also a 400 in the service), and the exception grants
 *  no other permission — update/delete/publish still go through their
 *  own `products.*` guards. The service re-checks ownership
 *  (`النشاط ده مش بتاعك`) as defence in depth. */
/* CATALOG-EXTRA P2-12: the guard is per-operation. It used to check
 * products.create (+ its veto) for AI approve/reject (needs
 * products.update) and import-undo (needs products.delete) too — an
 * employee with only update/delete was blocked, and a veto on
 * update/delete did not stop the vendor owner. Routes declare their
 * operation with @RequireProductPerm; default stays products.create
 * (create/copy/import/template).
 * Adv8 api-matrix P2-1: a route whose SERVICE accepts create OR
 * update (translation-status, AI status/preview/generate/cancel)
 * declares BOTH codes — any-of, exactly the service's intent, no
 * wider. Each code is judged on its own: a code counts only if it
 * is granted AND not vetoed (global/user kill-switch, team deny);
 * the operation is closed only when every named code is vetoed
 * or ungranted (same OR-list rule as platformVetoBlocksAll). An
 * update-only employee is no longer 403'd at the guard for an
 * operation the service would allow, and a create-only employee
 * gains nothing on update-only routes (retry/edit/approve). */
export const PRODUCT_PERM_KEY = 'productOperationPerm';
export const RequireProductPerm = (...perms: string[]) =>
  SetMetadata(PRODUCT_PERM_KEY, perms);
@Injectable()
export class CreateProductGuard implements CanActivate {
  constructor(
    @InjectDataSource() private ds: DataSource,
    private reflector: Reflector,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const declared = this.reflector.get<string[] | string>(
      PRODUCT_PERM_KEY,
      ctx.getHandler(),
    );
    const perms = [
      ...new Set(
        (Array.isArray(declared)
          ? declared
          : declared
            ? [declared]
            : ['products.create']
        ).filter((x) => typeof x === 'string' && x),
      ),
    ];
    // A declared-but-empty operation fails closed, never defaults.
    if (!perms.length)
      throw new ForbiddenException('ماعندكش صلاحية تنفيذ العملية دي');
    const req = ctx
      .switchToHttp()
      .getRequest<{ user?: AuthedUser; params?: { id?: string } }>();
    const user = req.user;
    if (!user) throw new ForbiddenException('لازم تسجّل دخولك الأول');
    const { permissions, authorityLevel } = await effectivePermissions(
      this.ds,
      user,
    );
    // Timed option toggles: a global/user disable vetoes a code
    // here too (this custom guard bypasses PermissionsGuard).
    // Coverage-API P1-1: only the Platform Owner identity is
    // exempt — a second admin's '*' is vetoed exactly as on a
    // RequirePermissions route. Adv8 P2-1 any-of: a vetoed code
    // simply does not count; the route closes only when EVERY
    // named code is vetoed.
    const candidates: string[] = [];
    for (const perm of perms) {
      if (
        authorityLevel !== 'platform-owner' &&
        (await platformOptionVeto(this.ds, user.id, [perm]))
      )
        continue;
      candidates.push(perm);
    }
    if (!candidates.length) {
      throw new ForbiddenException(
        `الخيار ده معطّل حاليًا (${perms.join(' أو ')})`,
      );
    }
    if (
      permissions.includes('*') ||
      candidates.some((perm) => permissions.includes(perm))
    )
      return true;
    const vendorId = req.params?.id;
    if (vendorId && UUID_RE.test(vendorId)) {
      const v = await this.ds
        .getRepository(Vendor)
        .findOne({ where: { id: vendorId } });
      // Onboarding exception (create only): pending vendor's owner.
      if (
        candidates.includes('products.create') &&
        v &&
        v.ownerId === user.id &&
        v.status === 'pending'
      )
        return true;
      // The vendor's own owner holds every product operation on his
      // activity (the service re-checks ownership + frozen/suspended).
      if (
        candidates.some((perm) => perm !== 'products.create') &&
        v &&
        v.ownerId === user.id
      )
        return true;
      // موظف فريق بصلاحية العملية دي عند النشاط ده — أي كود من
      // المعلنة يكفي بشرط منحه وعدم منعه/تعطيله (P2-1 any-of).
      const row = await this.ds.getRepository(VendorTeamMember).findOne({
        where: { userId: user.id, vendorId },
      });
      if (row && teamMembershipActive(row) && !teamRowDenies(row, null)) {
        for (const perm of candidates) {
          if (
            !teamRowDenies(row, perm) &&
            (await teamOptionEnabled(
              this.ds,
              vendorId,
              user.id,
              perm,
              teamRowGrants(row, perm),
            ))
          )
            return true;
        }
      }
    }
    throw new ForbiddenException(
      `ماعندكش صلاحية تنفيذ العملية دي على المنتجات (الصلاحية المطلوبة: ${perms.join(' أو ')})`,
    );
  }
}

/** Phase A-1 + R3-D303 — ملف أكبر من الحد يرجع رسالة عربية واضحة
 *  تذكر حد 2MB و500 منتج، بدل 413 الإنجليزي الخام. Nest يحوّل
 *  MulterError LIMIT_FILE_SIZE إلى PayloadTooLargeException
 *  («File too large») ويفقد الـ code، فالفحص على الـ code وحده
 *  (الصيغة القديمة) لم يكن يشتغل أبدًا — الفحص هنا على الثلاثة:
 *  code، أو حالة 413، أو رسالة التحويل نفسها. الفلتر مربوط
 *  بنقطة الاستيراد وحدها فلا يبتلع 413 من أي مسار آخر. */
@Catch()
export class ProductImportMulterFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const code = (exception as { code?: string })?.code;
    const status =
      exception instanceof HttpException ? exception.getStatus() : null;
    const rawMessage = exception instanceof Error ? exception.message : '';
    if (
      code === 'LIMIT_FILE_SIZE' ||
      code === 'LIMIT_FIELD_VALUE' ||
      code === 'LIMIT_FIELD_COUNT' ||
      code === 'LIMIT_PART_COUNT' ||
      status === 413 ||
      rawMessage === 'File too large'
    ) {
      res.status(400).json({
        statusCode: 400,
        code: 'import-file-too-large',
        message: PRODUCT_IMPORT_TOO_LARGE_MESSAGE_AR,
      });
      return;
    }
    if (exception instanceof HttpException) {
      const body = exception.getResponse();
      res
        .status(exception.getStatus())
        .json(
          typeof body === 'object' && body !== null
            ? body
            : { statusCode: exception.getStatus(), message: body },
        );
      return;
    }
    res.status(500).json({
      statusCode: 500,
      message: 'حدث خطأ داخلي في الخادم — حاول مرة أخرى',
    });
  }
}

@Controller('vendors')
export class VendorsController {
  constructor(private svc: CatalogService) {}
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('vendors.create')
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: VendorDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    // Fix round 22 (W1 / B1): a deduped create returns the EXISTING
    // vendor with HTTP 200 (not a fresh 201) — the service marks it
    // with __deduped; strip the marker before responding.
    return this.svc.createVendor(u.id, dto).then((v) => {
      const marked = v as typeof v & { __deduped?: boolean };
      if (marked && marked.__deduped) {
        delete marked.__deduped;
        res.status(200);
      }
      return v;
    });
  }
  /** Fix round 6, I1(a) — owner creates a business FOR a merchant
   *  (approved, real terms, ledger-derived standing — never fake paid).
   *  Body: VendorDto fields + ownerId (required) + optional
   *  amountMonthly / commissionPercent. */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('vendors.manage')
  @Post('owner')
  createByOwner(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: OwnerVendorDto,
  ) {
    return this.svc.createVendorByOwner(u, dto);
  }
  @UseGuards(OptionalJwtGuard)
  @Get()
  list(
    @Query('categoryId') categoryId?: string,
    @Query('category') category?: string,
    @Query('status') status?: string,
    @Query('ownerId') ownerId?: string,
    @Query('withSubs') withSubs?: string,
    @Query('q') q?: string,
    @Query('search') search?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('openNow') openNow?: string,
    @Query('sort') sort?: string,
    @Query('lat') lat?: string,
    @Query('lng') lng?: string,
    @Query('area') area?: string,
    @Query('favoritesFirst') favoritesFirst?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
    @CurrentUser() u?: AuthedUser,
  ) {
    // R35 — the requester (when signed in) decides which rows come back
    // in full; guests get method names only on every row.
    // «فاتح دلوقتي» — ?openNow=1 بيرجع الفاتحين بس في لحظة الطلب.
    // F32 DISCOVERY — sort=nearest (+lat/lng, else +area zone
    // fallback) and favoritesFirst=1 are opt-in; default order kept.
    // ADV5 catalog P1-1: scalar-normalise every query param.
    const sp = scalarQueryParam;
    return this.svc.listVendors(
      sp(categoryId, 'القسم'),
      sp(status, 'الحالة'),
      sp(ownerId, 'صاحب النشاط'),
      sp(withSubs) === '1' || sp(withSubs) === 'true',
      sp(q) ?? sp(search),
      sp(from, 'تاريخ البداية'),
      sp(to, 'تاريخ النهاية'),
      u,
      sp(openNow) === '1' || sp(openNow) === 'true',
      {
        sort: sp(sort, 'الترتيب'),
        lat: sp(lat, 'خط العرض'),
        lng: sp(lng, 'خط الطول'),
        area: sp(area, 'المنطقة'),
        favoritesFirst:
          sp(favoritesFirst) === '1' || sp(favoritesFirst) === 'true',
        limit: sp(limit, 'عدد النتائج'),
        offset: sp(offset, 'الإزاحة'),
        page: sp(page, 'الصفحة'),
        category: sp(category, 'القسم'),
      },
    );
  }
  @UseGuards(OptionalJwtGuard)
  @Get(':id')
  get(@Param('id') id: string, @CurrentUser() u?: AuthedUser) {
    // R35 — the vendor object carries payment VALUES only for the
    // owner / platform owner / a live-order customer (see
    // canSeeVendorFull); every other reader gets method names only.
    return this.svc.getVendor(id, u);
  }
  /** Onboarding readiness checklist (ordered, server-computed). */
  @UseGuards(JwtAuthGuard)
  @Get(':id/readiness')
  readiness(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.vendorReadiness(id, u);
  }
  @UseGuards(JwtAuthGuard)
  @Get(':id/payment-methods')
  methods(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    // Fix round 14 — now returns the FULL registered details (values
    // per method), not just method names: the payment-details screen
    // reads `details` / `paymentDetails` from this one call.
    // R35 — full values only to the owner / platform owner / a customer
    // with a live order or booking with this vendor; everyone else gets
    // the method names only.
    return this.svc.getVendorPaymentMethods(id, u);
  }
  /** Fix round 14 — explicit alias for the payment-details screen:
   *  same payload as :id/payment-methods (full details + method list). */
  @UseGuards(JwtAuthGuard)
  @Get(':id/payment-details')
  details(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.getVendorPaymentMethods(id, u);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @Patch(':id/payment-details')
  updatePd(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: PaymentDetailsDto,
  ) {
    // R63 — the service allows the vendor's owner OR the platform
    // owner (DB role 'admin'); the DTO carries the optional explicit
    // enabled list alongside the payment numbers.
    return this.svc.updatePaymentDetails(id, u, dto);
  }
  /** Fix round 19 (B-01, X7) — generic profile update (nameAr /
   *  description / hours / area / city / phone). Same guard as
   *  payment-details (vendors.update_own); the service additionally
   *  allows the platform owner (DB role 'admin').
   *  Fix round 22 (W5 / P22-2-backend): @RequirePermissions removed —
   *  a PENDING vendor is still role customer (promotion to vendor
   *  happens only on approval), so the permission blocked him from
   *  PATCHing his own business address. The service's ownerId (or
   *  DB-role admin) check is the real guard and is unchanged; the
   *  whitelist still excludes status / commissionPercent /
   *  amountMonthly / paymentDetails / categoryId / ownerId, so no
   *  self-approval or term-setting is possible through this route. */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @Patch(':id')
  updateProfile(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body()
    b: VendorProfileBodyDto,
  ) {
    return this.svc.updateVendorProfile(id, u, b ?? {});
  }
  /** إعادة جدولة مواعيد العملاء عند إجازة طارئة (Ahmed 2026-12-09) —
   *  إجراء الإغلاق الطارئ المستقل (بلا @RequirePermissions — نفس
   *  نمط PATCH /vendors/:id: فحص المالك/المالك في الخدمة). */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @Post(':id/emergency-closure')
  setEmergencyClosure(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body()
    b: EmergencyClosureBodyDto,
  ) {
    return this.svc.setEmergencyClosure(id, u, b ?? {});
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @Patch(':id/prep')
  setPrep(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() b: VendorPrepBodyDto,
  ) {
    return this.svc.setVendorPrep(id, u, b ?? {});
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('vendors.approve')
  @Patch(':id/status')
  setStatus(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body()
    b: VendorStatusBodyDto,
  ) {
    return this.svc.setVendorStatus(
      id,
      b?.status,
      u.id,
      b?.ownerId,
      b?.categoryId,
      { sid: u.sid ?? null },
    );
  }
  /** H6 — one-call join approval (approve + terms + owner repair). */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('vendors.approve')
  @Post(':id/approve')
  approve(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: VendorApproveDto,
  ) {
    return this.svc.approveVendorJoin(id, dto, u);
  }
  /** H6 — persisted activation toggle (active=true → approved). */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('vendors.approve')
  @Patch(':id/active')
  setActive(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: VendorActiveDto,
  ) {
    return this.svc.setVendorActive(id, dto.active, u);
  }
  /** Owner-only: subscription + commission terms (step 2 of join approval). */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('subscriptions.manage')
  @Patch(':id/terms')
  setTerms(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: VendorTermsDto,
  ) {
    return this.svc.setVendorTerms(id, dto, u);
  }
  /** Owner-only hard delete: the business and everything under it
   *  (products, resources + bookings, subscriptions, ads, team,
   *  orders). The user account itself stays. No grantable
   *  permission decorator: execution is assertDestructiveOwnerOnly
   *  in the service (Platform Owner alone), so vendors.manage can
   *  never be read as delete authority. */
  /** Bound-preview preparation: explicit vendors.manage (or owner);
   *  preparation only — execution below stays owner-only. */
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('vendors.manage')
  @Get(':id/delete-preview')
  deletePreview(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteVendorPreview(id, u);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @Delete(':id')
  remove(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() body?: ConfirmTextBodyDto,
  ) {
    return this.svc.deleteVendor(id, u, body ?? {});
  }
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @Post(':id/products')
  addProduct(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: ProductDto,
  ) {
    return this.svc.createProduct(id, u.id, dto, u.role === 'admin');
  }
  /** Ahmed 2026-12-15 — نسخ منتج داخل نفس النشاط (نفس حارس الإنشاء). */
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @Post(':id/products/:pid/copy')
  copyProduct(
    @Param('id') id: string,
    @Param('pid') pid: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.copyProduct(id, pid, u.id, u.role === 'admin');
  }
  /** صورة المنتج بالذكاء الاصطناعي: حالة/توليد معلّق/موافقة/رفض —
   *  نفس حارس إنشاء المنتج، والخدمة تعيد فحص الملكية والصلاحية.
   *  البوابة مقفولة افتراضيًا فالحالة disabled بلا شبكة. */
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.create', 'products.update')
  @Get(':id/products/ai-image/status')
  aiImageStatus(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.aiImageStatus(id, u.id, u.role === 'admin');
  }
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.create', 'products.update')
  @Get(':id/products/ai-image/:variantId/preview')
  aiImagePreview(
    @Param('id') id: string,
    @Param('variantId') variantId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.aiImagePreview(id, variantId, u.id, u.role === 'admin');
  }
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.create', 'products.update')
  @Post(':id/products/ai-image/generate')
  generateAiImage(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body()
    body: AiImageBodyDto,
  ) {
    return this.svc.generateAiProductImage(
      id,
      u.id,
      body ?? {},
      u.role === 'admin',
    );
  }
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.update')
  @Post(':id/products/ai-image/:variantId/approve')
  approveAiImage(
    @Param('id') id: string,
    @Param('variantId') variantId: string,
    @CurrentUser() u: AuthedUser,
    @Body() body?: AiImageApproveBodyDto,
  ) {
    return this.svc.approveAiProductImage(
      id,
      variantId,
      u.id,
      u.role === 'admin',
      body ?? {},
    );
  }
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.create', 'products.update')
  @Get(':id/products/translation-status')
  translationStatus(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.translationStatus(id, u.id, u.role === 'admin');
  }
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.update')
  @Post(':id/products/:pid/translation/retry')
  retryTranslation(
    @Param('id') id: string,
    @Param('pid') pid: string,
    @CurrentUser() u: AuthedUser,
    @Body() body?: TranslationRetryBodyDto,
  ) {
    return this.svc.retryProductTranslation(
      id,
      pid,
      u.id,
      u.role === 'admin',
      body?.field,
    );
  }
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.update')
  @Post(':id/products/:pid/translation/edit')
  editTranslation(
    @Param('id') id: string,
    @Param('pid') pid: string,
    @CurrentUser() u: AuthedUser,
    @Body() body?: TranslationEditBodyDto,
  ) {
    return this.svc.editProductTranslation(
      id,
      pid,
      u.id,
      u.role === 'admin',
      body,
    );
  }
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.create', 'products.update')
  @Post(':id/products/ai-image/:variantId/cancel')
  cancelAiImage(
    @Param('id') id: string,
    @Param('variantId') variantId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.cancelAiProductImage(
      id,
      variantId,
      u.id,
      u.role === 'admin',
    );
  }
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.update')
  @Post(':id/products/ai-image/:variantId/reject')
  rejectAiImage(
    @Param('id') id: string,
    @Param('variantId') variantId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.rejectAiProductImage(
      id,
      variantId,
      u.id,
      u.role === 'admin',
    );
  }
  // Fix round 23 (X3): OptionalJwtGuard so the owner/admin read of
  // a pending vendor's own products stays unfiltered while the
  // public sees approved-only (listVendorProducts).
  @UseGuards(OptionalJwtGuard)
  @Get(':id/products')
  listProducts(
    @Param('id') id: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
    @CurrentUser() u?: AuthedUser,
  ) {
    return this.svc.listVendorProducts(id, u, { limit, offset, page });
  }
  /** Phase A-1 — قالب Excel للتنزيل (نفس حارس إنشاء المنتج). */
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @Get(':id/products/import-template')
  async importTemplate(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Res() res: Response,
  ) {
    const buf = await this.svc.productImportTemplate(
      id,
      u.id,
      u.role === 'admin',
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="diarb-negm-products-template.xlsx"',
    );
    res.send(buf);
  }
  /** Phase A-1 — رفع ملف Excel/CSV واستيراد منتجاته (نفس حارس
   *  إنشاء المنتج؛ الخدمة تعيد فحص الملكية والبوابات). */
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @UseFilters(ProductImportMulterFilter)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: PRODUCT_IMPORT_MAX_FILE_BYTES,
        files: 1,
        fields: 7,
        parts: 8,
        // Uploads-extra P2-7: mapping/onlyRows JSON fields are a
        // few KB at most; busboy's 1 MB default field cap
        // buffered giant text fields before any validation.
        fieldSize: 16384,
      },
    }),
  )
  private parseImportOptions(body: Record<string, unknown> | undefined) {
    // Coverage EX-P1-1: malformed options are a 400, never a silent
    // fall-through to the most dangerous default (all rows / auto
    // mapping / allow duplicates).
    const bad = (what: string) =>
      new BadRequestException(
        `خيارات الاستيراد فيها ${what} مش سليم — حدّث الصفحة واعمل معاينة وتأكيد من جديد.`,
      );
    const parseJson = (raw: unknown, what: string): unknown => {
      if (raw === undefined || raw === null || raw === '') return undefined;
      if (typeof raw !== 'string') throw bad(what);
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        throw bad(what);
      }
    };
    const mappingRaw = parseJson(body?.mapping, 'مطابقة أعمدة');
    let mapping: Partial<Record<ProductImportField, number>> | undefined;
    if (mappingRaw !== undefined) {
      if (
        !mappingRaw ||
        typeof mappingRaw !== 'object' ||
        Array.isArray(mappingRaw)
      )
        throw bad('مطابقة أعمدة');
      mapping = {};
      for (const [k, v] of Object.entries(mappingRaw)) {
        if (!(PRODUCT_IMPORT_FIELDS as string[]).includes(k))
          throw bad('مطابقة أعمدة');
        if (!Number.isInteger(v) || (v as number) < -1 || (v as number) > 63)
          throw bad('مطابقة أعمدة');
        mapping[k as ProductImportField] = v as number;
      }
    }
    const onlyRaw = parseJson(body?.onlyRows, 'اختيار صفوف');
    let onlyRows: number[] | undefined;
    if (onlyRaw !== undefined) {
      if (
        !Array.isArray(onlyRaw) ||
        onlyRaw.length > 500 ||
        onlyRaw.some(
          (n) =>
            !Number.isInteger(n) || (n as number) < 1 || (n as number) > 10000,
        )
      )
        throw bad('اختيار صفوف');
      onlyRows = [...new Set(onlyRaw as number[])];
    }
    const strat = body?.duplicateStrategy;
    if (strat !== undefined && strat !== 'allow' && strat !== 'skip_existing')
      throw bad('اختيار تكرار');
    const fingerprint = body?.fingerprint;
    if (
      fingerprint !== undefined &&
      (typeof fingerprint !== 'string' ||
        (fingerprint !== '' && !/^[0-9a-f]{64}$/.test(fingerprint)))
    )
      throw bad('بصمة معاينة');
    const idempotencyKey = body?.idempotencyKey;
    if (
      idempotencyKey !== undefined &&
      (typeof idempotencyKey !== 'string' ||
        !/^[A-Za-z0-9_-]{8,128}$/.test(idempotencyKey))
    )
      throw bad('مفتاح منع تكرار');
    return {
      mapping,
      duplicateStrategy:
        strat === 'skip_existing'
          ? ('skip_existing' as const)
          : ('allow' as const),
      onlyRows,
      fingerprint:
        typeof fingerprint === 'string' && fingerprint
          ? fingerprint
          : undefined,
      idempotencyKey:
        typeof idempotencyKey === 'string' ? idempotencyKey : undefined,
    };
  }
  /** معاينة الاستيراد بلا كتابة (مطابقة + تحقق + تكرار). */
  @UseGuards(JwtAuthGuard, CreateProductGuard, ProductImportRateGuard)
  @UseFilters(ProductImportMulterFilter)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: PRODUCT_IMPORT_MAX_FILE_BYTES,
        files: 1,
        fields: 7,
        parts: 8,
        // Uploads-extra P2-7: mapping/onlyRows JSON fields are a
        // few KB at most; busboy's 1 MB default field cap
        // buffered giant text fields before any validation.
        fieldSize: 16384,
      },
    }),
  )
  @Post(':id/products/import/preview')
  async previewImport(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @UploadedFile()
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
    @Body() body: ImportOptionsBodyDto,
  ) {
    // Owner/permission BEFORE options validation (403, never 400).
    await this.svc.assertImportOwnerGate(id, u.id, u.role === 'admin');
    return this.svc.previewImportProducts(
      id,
      u.id,
      file,
      this.parseImportOptions(body as unknown as Record<string, unknown>)
        .mapping,
      u.role === 'admin',
    );
  }
  @UseGuards(JwtAuthGuard, CreateProductGuard, ProductImportRateGuard)
  @UseFilters(ProductImportMulterFilter)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: {
        fileSize: PRODUCT_IMPORT_MAX_FILE_BYTES,
        files: 1,
        fields: 7,
        parts: 8,
        // Uploads-extra P2-7: mapping/onlyRows JSON fields are a
        // few KB at most; busboy's 1 MB default field cap
        // buffered giant text fields before any validation.
        fieldSize: 16384,
      },
    }),
  )
  @Post(':id/products/import')
  async importProducts(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @UploadedFile()
    file: { buffer: Buffer; originalname: string; size: number } | undefined,
    @Body() body: ImportOptionsBodyDto,
  ) {
    // Owner/permission BEFORE fingerprint/options validation.
    await this.svc.assertImportOwnerGate(id, u.id, u.role === 'admin');
    const allow =
      body?.allowDuplicates === true ||
      body?.allowDuplicates === 'true' ||
      body?.allowDuplicates === '1';
    return this.svc.importProducts(
      id,
      u.id,
      file,
      allow,
      u.role === 'admin',
      this.parseImportOptions(body as unknown as Record<string, unknown>),
    );
  }
  /** آخر دفعة استيراد مسجلة (زر التراجع بعد تحديث الصفحة). */
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.create')
  @Get(':id/products/import/latest')
  latestImport(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.latestImportBatch(id, u.id, u.role === 'admin');
  }
  /** تراجع عن دفعة الاستيراد المسجلة بمعرّف الدفعة. */
  @UseGuards(JwtAuthGuard, CreateProductGuard)
  @RequireProductPerm('products.delete')
  @Post(':id/products/import/undo')
  undoImport(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() body: ProductIdsBodyDto,
  ) {
    return this.svc.undoImportProducts(
      id,
      u.id,
      body?.batchId,
      u.role === 'admin',
    );
  }
}

@Controller('drugs')
export class DrugsController {
  constructor(private svc: CatalogService) {}
  /** Public drug search (fix round 8): GET /drugs?q= — empty q returns
   *  pharmacy products, limit 50. */
  @Get()
  async search(
    @Query('q') q?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const out = await this.svc.searchDrugs(scalarQueryParam(q), {
      limit: scalarQueryParam(limit, 'عدد النتائج'),
      offset: scalarQueryParam(offset, 'الإزاحة'),
      page: scalarQueryParam(page, 'الصفحة'),
    });
    res?.setHeader(
      'X-Has-More',
      String((out as { hasMore?: boolean }).hasMore ?? false),
    );
    return out;
  }
}

@Controller('products')
export class ProductsController {
  constructor(private svc: CatalogService) {}
  // Fix round 22 (W1 / B2): OptionalJwtGuard so an authenticated owner
  // reads his own pending products via ?vendorId= (listProducts drops
  // the approved-only filter for the vendor's owner); guests and other
  // users still get the approved-only public list.
  @UseGuards(OptionalJwtGuard)
  @Get()
  list(
    @Query('vendorId') vendorId?: string,
    @Query('favoritesFirst') favoritesFirst?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
    @CurrentUser() u?: AuthedUser,
  ) {
    const sp = scalarQueryParam;
    return this.svc.listProducts(sp(vendorId, 'النشاط'), u, {
      favoritesFirst:
        sp(favoritesFirst) === '1' || sp(favoritesFirst) === 'true',
      limit: sp(limit, 'عدد النتائج'),
      offset: sp(offset, 'الإزاحة'),
      page: sp(page, 'الصفحة'),
    });
  }
  @Get('compare')
  async compare(
    @Query('nameAr') nameAr: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const out = await this.svc.comparePrices(scalarQueryParam(nameAr) ?? '', {
      limit: scalarQueryParam(limit, 'عدد النتائج'),
      offset: scalarQueryParam(offset, 'الإزاحة'),
      page: scalarQueryParam(page, 'الصفحة'),
    });
    res?.setHeader(
      'X-Has-More',
      String((out as { hasMore?: boolean }).hasMore ?? false),
    );
    return out;
  }
  // Fix round 23 (X3): OptionalJwtGuard so the owner/admin still
  // read a pending vendor's product by id; the public gets a 404.
  @UseGuards(OptionalJwtGuard)
  @Get(':id')
  get(@Param('id') id: string, @CurrentUser() u?: AuthedUser) {
    return this.svc.getProduct(id, u);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('products.update')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body() dto: UpdateProductDto,
  ) {
    return this.svc.updateProduct(id, u.id, dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('products.delete')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteProduct(id, u.id);
  }
}

@Module({
  imports: [
    PushModule,
    PeopleModule,
    UploadsModule,
    FavoritesModule,
    StockWatchModule,
    TypeOrmModule.forFeature([
      Category,
      Vendor,
      Product,
      User,
      Notification,
      AuditLog,
      Subscription,
      SubscriptionPlan,
      BookableResource,
    ]),
  ],
  providers: [CatalogService, CreateProductGuard],
  controllers: [
    CategoriesController,
    VendorsController,
    DrugsController,
    ProductsController,
  ],
  exports: [CatalogService],
})
export class CatalogModule {}
