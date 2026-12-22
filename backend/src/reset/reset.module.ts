// R64 Path A (D16–D21) — إعادة تعيين المنصة + بذرة الديمو، للمالك وحده.
// POST /admin/reset (+ GET /admin/reset-preview) و POST /admin/seed-demo
// و DELETE /admin/storage/* و DELETE /admin/company-tasks/:id و
// DELETE /admin/user-reports/:id — كلها في AdminController (هذا الملف
// يملك الخدمة فقط). لا يمس seed.ts ولا بوابته (D22): البذرة العادية
// تعمل على جدول مستخدمين فارغ فقط، وإعادة التعيين تُبقي المستخدمين
// فلا تُطلقها أبدًا — بالتصميم.
import {
  Module,
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { redactLogString } from '../observability';
import { InjectDataSource } from '@nestjs/typeorm';
import { arabicDiagnosticError } from '../http-exception-filter';
import { DataSource, In } from 'typeorm';
import type { ObjectLiteral } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import {
  User,
  Vendor,
  Product,
  Order,
  OrderItem,
  OrderStatusHistory,
  Booking,
  BookableResource,
  Delivery,
  Courier,
  Notification,
  PaymentReceipt,
  PaymentReferenceClaim,
  PaymentConfirmation,
  RefundRequest,
  WalletLedgerEntry,
  Review,
  CompanyTask,
  PushSubscription,
  Subscription,
  SubscriptionPayment,
  SubscriptionPaymentReceipt,
  PlanPriceHistory,
  Report,
  AdCampaign,
  AdPayment,
  SupportTicket,
  TicketReply,
  TicketInternalNote,
  Job,
  JobApplication,
  SeekerProfile,
  ServiceRequest,
  ServiceRequestQuote,
  ViewingRequest,
  ViewingHours,
  HallPricing,
  VendorTeamMember,
  VendorVerification,
  VerificationDocument,
  VendorViolation,
  Employee,
  EmployeeActivity,
  Address,
  OtpCode,
  AuditLog,
  Category,
  NewsItem,
  Banner,
  Settlement,
  DeliveryFee,
  CommissionStatement,
  SettlementLine,
  EmployeeCommissionPayment,
  EmployeeCommissionRate,
  DeliveryCompany,
  DeliveryCompanyRateHistory,
  DeliveryCompanyPayment,
  PlatformCost,
  Budget,
  RecurringExpenseRule,
  RecurringExpenseGeneration,
  BudgetAlert,
  RecurringReminderAlert,
  ReceivableAlert,
  PointsLedgerEntry,
  CardGatewayCheckoutSession,
  CardGatewayWebhookEvent,
  CardGatewayRefund,
  CardGatewayDispute,
  RecurringOrder,
  RecurringOrderDraft,
  BookingWaitlist,
  OrderMessage,
  Favorite,
  StockWatcher,
  VendorTeamInvitation,
  PhoneClaim,
  Coupon,
  ContentTranslation,
  AiProductImageVariant,
  AuthSession,
  AuthRefreshToken,
  LogoutNonce,
  AuthLockoutCounter,
  PartialOffer,
  ExpenseCategory,
  VendorTermsHistory,
  PlatformBackup,
} from '../entities';
import type { AuthedUser } from '../common';
import { assertStepUpFor } from '../auth/session-revoke';
import {
  assertOwnerOrGranted,
  assertDestructiveOwnerOnly,
  assertExplicitPrepare,
} from '../rbac';
import {
  LEGACY_DESTRUCTIVE_PHRASES,
  assertLegacyPreviewToken,
  assertLegacyTypedPhrase,
  issueLegacyPreviewToken,
} from '../legacy-destructive-confirm';
import {
  isSparedUserRow,
  RESET_SPARE,
  demoPhone,
  DEMO_PHONE_FIRST,
  DEMO_PHONE_LAST,
} from '../reset-spare';
import { healMergedAdsActivity, CATEGORIES_19 } from '../seed';
import {
  inflightUserDeletes,
  resetFlight,
  tryPlatformDestructiveLock,
} from '../single-flight';
import { CatalogService, CatalogModule } from '../catalog/catalog.module';
import { CommerceService, CommerceModule } from '../commerce/commerce.module';
import { JobsService, JobsModule } from '../jobs/jobs.module';
import { OpsService, OpsModule } from '../ops/ops.module';
import {
  UploadsService,
  UploadsModule,
  extractStoragePath,
  STORAGE_KIND_PREFIXES,
} from '../uploads/uploads.module';
import { AuthService, AuthModule } from '../auth/auth.module';
import { HttpException, HttpStatus } from '@nestjs/common';
import { testAffordancesAllowed, isProductionLike } from '../prod-env';
import { isPlatformOwnerIdentity } from '../platform-owner';
import {
  beginRestoreWriteGate,
  endRestoreWriteGate,
  restoreWriteGateActive,
} from '../backup/restore-write-gate';

/** R64 (D25) — وضعا إعادة التعيين: `demo` يمسح حسب D16 ثم يبذر
 *  ديمو؛ `factory` يمسح كل شيء تجاري وكل الحسابات إلا المالك
 *  والبنية، بلا بذرة. */
export type ResetMode = 'demo' | 'factory';
/** عنصر مسمى في شاشة التأكيد (D26): المالك يختار إبقاءه عبر
 *  keepIds. المعرف `kind:value` (رقم طلب/حجز، uuid نشاط، هاتف/
 *  بريد مستخدم) — يُبنى من البيانات الحية، فلا يُدرج إلا الموجود. */
export interface SpareCandidate {
  id: string;
  kind: 'order' | 'booking' | 'vendor' | 'user';
  label: string;
  checkedByDefault: boolean;
}

/** D29 — نتائج إعادة التعيين حسب requestId: مفتاح مكرر يعيد
 *  النتيجة المخزنة ولا يعيد التنفيذ أبدًا. تُحفظ النجاحات فقط؛
 *  الفشل لا يُحفظ أبدًا (تعديل الدمج): رفض كلمة المرور (401/
 *  429) أو فشل الدلو (502) أو فشل قاعدة البيانات (500) لم ينفّذ
 *  شيئًا دائمًا (أو رُجع كل شيء)، فإعادة المحاولة بنفس المفتاح
 *  — والواجهة تُبقي مفتاح النافذة المفتوحة بعد الرفض — يجب أن
 *  تعيد التنفيذ لا أن تعيد الرفض المخزن. أخطاء التحقق (400)
 *  و403 لا تُحفظ لأنها ليست تنفيذًا. تُمسح الإدخالات الأقدم من
 *  24 ساعة عند كل إعادة تعيين جديدة. */
interface ResetReplayBinding {
  actorId: string;
  mode: ResetMode;
  keepIds: string[] | null;
}
const resetResults = new Map<
  string,
  {
    status: HttpStatus;
    body: Record<string, unknown>;
    storedAt: number;
    binding: ResetReplayBinding;
  }
>();
/** Normalised keepIds for hash/replay binding: sorted, deduped;
 *  undefined (legacy default selection) stays null — a different
 *  selection than an explicit empty list, and bound differently. */
export function normalizeKeepIds(
  keepIds: string[] | undefined,
): string[] | null {
  if (keepIds === undefined) return null;
  if (!Array.isArray(keepIds) || keepIds.some((k) => typeof k !== 'string'))
    throw new BadRequestException('قائمة العناصر المستبقاة شكلها مش مظبوط');
  return [...new Set(keepIds.map((k) => k.trim()).filter(Boolean))].sort();
}
const RESET_RESULT_TTL_MS = 24 * 60 * 60 * 1000;
function pruneResetResults() {
  const now = Date.now();
  for (const [k, v] of resetResults)
    if (now - v.storedAt > RESET_RESULT_TTL_MS) resetResults.delete(k);
}
function storeResetResult(
  requestId: string,
  status: HttpStatus,
  body: Record<string, unknown>,
  binding: ResetReplayBinding,
) {
  resetResults.set(requestId, {
    status,
    body,
    storedAt: Date.now(),
    binding,
  });
}

/** WGF2 — failure-injection harness (TEST ONLY, env-gated, never
 *  active in production): `WIPE_TEST_PAUSE_<PHASE>_MS` sleeps at a
 *  kill point so a test driver can SIGKILL the API there. Phases:
 *  BEFORE_TX (after storage paths collected, before the delete tx),
 *  IN_TX (inside the delete tx, after order/booking deletes),
 *  BEFORE_STORAGE (after the delete commit + checkpoint, before
 *  storage objects are deleted), BEFORE_SEED (delete committed,
 *  before demoSeed), IN_SEED (inside demoSeed, after N sections —
 *  see WIPE_TEST_PAUSE_IN_SEED_AFTER, default 1), BEFORE_AUDIT
 *  (after the seed attempt, before the completion audit row). No
 *  variable set → every call is an immediate no-op. */
function testPause(phase: string): Promise<void> {
  // Test-only failure injection: inert unless explicit local
  // dev/test on a non-production-like env (prod-env.ts) — a stray
  // WIPE_TEST_PAUSE_* on Railway can never stall a live reset.
  if (!testAffordancesAllowed()) return Promise.resolve();
  const ms = Number(process.env[`WIPE_TEST_PAUSE_${phase}_MS`] ?? 0);
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}
/** WGF2 — after how many seeded sections IN_SEED pauses (default 1). */
function testPauseInSeedAfter(): number {
  const n = Number(process.env.WIPE_TEST_PAUSE_IN_SEED_AFTER ?? 1);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}
/** WGF2 — demoSeed single-flight (in-process): two concurrent seeds
 *  could delete each other's just-created sections (per-section
 *  cleanup below), so the second is refused 409. Reset in
 *  finally; a crash clears it with the process. */
let demoSeedRunning = false;
let demoSeedStartedAt = 0;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** رقم محفظة فودافون كاش التجريبي الذي تسجله أنشطة الديمو (صيغة
 *  موبايل مصري صالحة؛ رقم واحد لكل الأنشطة — أرقام الدفع لا يشترط
 *  تفردها). */
const DEMO_VODAFONE_NUMBER = '01500000100';
// gap-security: table identifiers are quoted, never raw-interpolated.
const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

export interface ResetPlan {
  deletedUserIds: string[];
  deletedVendorIds: string[];
  deletedProductIds: string[];
  deletedOrderIds: string[];
  deletedOrderItemIds: string[];
  deletedOrderHistoryIds: string[];
  deletedBookingIds: string[];
  deletedDeliveryIds: string[];
  deletedNotificationIds: string[];
  deletedReceiptIds: string[];
  deletedPaymentConfirmationIds: string[];
  deletedRefundIds: string[];
  deletedReviewIds: string[];
  deletedTaskIds: string[];
  deletedPushIds: string[];
  deletedSubReceiptIds: string[];
  deletedSubscriptionIds: string[];
  deletedSubPaymentIds: string[];
  deletedPlanHistoryIds: string[];
  deletedReportIds: string[];
  deletedAddressIds: string[];
  deletedJobIds: string[];
  deletedApplicationIds: string[];
  deletedSeekerIds: string[];
  deletedServiceRequestIds: string[];
  deletedQuoteIds: string[];
  deletedTicketIds: string[];
  deletedTicketReplyIds: string[];
  deletedTicketNoteIds: string[];
  deletedViewingRequestIds: string[];
  deletedViewingHourIds: string[];
  deletedHallPricingIds: string[];
  deletedTeamMemberIds: string[];
  deletedVerificationIds: string[];
  deletedVerificationDocIds: string[];
  deletedViolationIds: string[];
  deletedEmployeeIds: string[];
  deletedEmployeeActivityIds: string[];
  deletedOtpIds: string[];
  deletedAdIds: string[];
  deletedAdPaymentIds: string[];
  deletedSettlementIds: string[];
  deletedNewsIds: string[];
  deletedBannerIds: string[];
  deletedCourierIds: string[];
  deletedResourceIds: string[];
  deletedWalletIds: string[];
  /** Coverage-seed R3: every remaining money/personal family. */
  extraDeleted: { family: string; ids: string[] }[];
  deleted: Record<string, number>;
  sparedUsers: { id: string; fullName: string }[];
  sparedVendors: { id: string; nameAr: string }[];
  sparedOrders: string[];
  sparedBookings: string[];
  sparedMissing: string[];
  mode: ResetMode;
  spareCandidates: SpareCandidate[];
  standingAccountsRule: 'kept' | 'deleted';
  standingAccountsCount: number;
}

/** R64 Path A (D20) — خريطة القسم ← نوع الديمو. تُقرأ من قائمة
 *  الأقسام الحية (19 في النطاق، 18 ظاهرًا للضيف، news مخفية بقرار مالك — عقد #34): أقسام البيع ← طلبان؛ أقسام الحجز
 *  (ملعب/طاولة/طبيب/قاعة/حصة) ← حجزان على مورد؛ خدمات (منزلية/نقل)
 *  ← حجزا خدمة على منتج خدمة؛ وظائف/عقارات/بيع سيارات/مبوبة/أخبار/
 *  حكومة ← سجل تمثيلي (لا مسار طلب/حجز لها — بيع السيارات إعلان
 *  تواصل مباشرة مثل العقارات). */
type DemoKind =
  | 'order'
  | 'booking'
  | 'service_booking'
  | 'job'
  | 'listing'
  | 'vendor'
  | 'news';
interface DemoSection {
  slug: string;
  kind: DemoKind;
  vendorName?: string;
  products?: { nameAr: string; price: number; kind?: 'product' | 'service' }[];
  resource?: { type: string; nameAr: string; pricePerUnit: number };
  jobs?: { title: string }[];
  listing?: { titleAr: string; adType: string; itemPrice: number };
  news?: { title: string; body: string }[];
}
const DEMO_SECTIONS: DemoSection[] = [
  {
    slug: 'sports',
    kind: 'booking',
    vendorName: 'ملعب تجريبي — ديرب نجم',
    resource: { type: 'field', nameAr: 'ملعب تجريبي خماسي', pricePerUnit: 150 },
  },
  {
    slug: 'restaurants',
    kind: 'order',
    vendorName: 'مطعم تجريبي — ديرب نجم',
    products: [
      { nameAr: 'وجبة تجريبية', price: 120 },
      { nameAr: 'مشروب تجريبي', price: 30 },
    ],
  },
  {
    slug: 'fashion',
    kind: 'order',
    vendorName: 'محل تجريبي للملابس',
    products: [
      { nameAr: 'تيشيرت تجريبي', price: 250 },
      { nameAr: 'بنطلون تجريبي', price: 400 },
    ],
  },
  {
    slug: 'mobiles',
    kind: 'order',
    vendorName: 'محل تجريبي للموبايلات',
    products: [
      { nameAr: 'جراب تجريبي', price: 150 },
      { nameAr: 'شاحن تجريبي', price: 200 },
    ],
  },
  {
    slug: 'doctors',
    kind: 'booking',
    vendorName: 'عيادة تجريبية — ديرب نجم',
    resource: {
      type: 'doctor',
      nameAr: 'دكتور تجريبي — باطنة',
      pricePerUnit: 200,
    },
  },
  {
    slug: 'pharmacies',
    kind: 'order',
    vendorName: 'صيدلية تجريبية',
    products: [
      { nameAr: 'فيتامين تجريبي', price: 85 },
      { nameAr: 'مسكن تجريبي', price: 45 },
    ],
  },
  {
    slug: 'supermarkets',
    kind: 'order',
    vendorName: 'سوبر ماركت تجريبي',
    products: [
      { nameAr: 'أرز تجريبي (1 كجم)', price: 35 },
      { nameAr: 'سكر تجريبي (1 كجم)', price: 30 },
    ],
  },
  {
    slug: 'real-estate',
    kind: 'listing',
    vendorName: 'مكتب تجريبي للعقارات',
    listing: {
      titleAr: 'شقة تجريبية للبيع — ديرب نجم',
      adType: 'شقة للبيع',
      itemPrice: 150000,
    },
  },
  // بيع السيارات بلا دفع داخل التطبيق (تواصل مباشرة مثل العقارات —
  // قرار 2026-12-09) — فالديمو يعرضها إعلانًا لا طلبين.
  {
    slug: 'cars',
    kind: 'listing',
    vendorName: 'معرض تجريبي للسيارات',
    listing: {
      titleAr: 'سيارة تجريبية مستعملة — ديرب نجم',
      adType: 'سيارات ومركبات',
      itemPrice: 150000,
    },
  },
  {
    slug: 'jobs',
    kind: 'job',
    vendorName: 'شركة تجريبية للتوظيف',
    jobs: [{ title: 'مندوب مبيعات تجريبي' }, { title: 'محاسب تجريبي' }],
  },
  {
    slug: 'education',
    kind: 'booking',
    vendorName: 'مركز تجريبي للتعليم',
    resource: {
      type: 'lesson',
      nameAr: 'حصة تجريبية — رياضيات',
      pricePerUnit: 100,
    },
  },
  {
    slug: 'home-services',
    kind: 'service_booking',
    vendorName: 'شركة تجريبية للخدمات المنزلية',
    products: [{ nameAr: 'تنظيف تجريبي', price: 300, kind: 'service' }],
  },
  {
    slug: 'events',
    kind: 'booking',
    vendorName: 'قاعة تجريبية للأفراح',
    resource: { type: 'hall', nameAr: 'قاعة تجريبية', pricePerUnit: 5000 },
  },
  {
    slug: 'transport',
    kind: 'service_booking',
    vendorName: 'شركة تجريبية للنقل',
    products: [{ nameAr: 'نقل تجريبي', price: 150, kind: 'service' }],
  },
  {
    slug: 'shops',
    kind: 'order',
    vendorName: 'مول تجريبي',
    products: [
      { nameAr: 'حقيبة تجريبية', price: 350 },
      { nameAr: 'ساعة تجريبية', price: 500 },
    ],
  },
  { slug: 'government', kind: 'vendor', vendorName: 'مكتب تجريبي حكومي' },
  {
    slug: 'classifieds',
    kind: 'listing',
    listing: {
      titleAr: 'إعلان تجريبي — دراجة',
      adType: 'بيع',
      itemPrice: 3000,
    },
  },
  {
    slug: 'news',
    kind: 'news',
    news: [
      {
        title: 'خبر تجريبي — افتتاح سوق ديرب نجم',
        body: 'خبر تجريبي من بذرة الديمو: افتتاح سوق جديد في ديرب نجم.',
      },
      {
        title: 'خبر تجريبي — حملة نظافة',
        body: 'خبر تجريبي من بذرة الديمو: حملة نظافة في شوارع المدينة.',
      },
    ],
  },
];

@Injectable()
export class ResetService {
  private readonly logger = new Logger(ResetService.name);

  constructor(
    @InjectDataSource() private ds: DataSource,
    private catalog: CatalogService,
    private commerce: CommerceService,
    private jobs: JobsService,
    private ops: OpsService,
    private uploads: UploadsService,
    private auth: AuthService,
  ) {}

  /** DB-role check — نفس قاعدة AdminService.assertOwner: الدور في
   *  قاعدة البيانات admin، لا ادعاء الـ JWT ولا صلاحية دور مخصص. */
  private async assertOwner(admin: AuthedUser, ...granted: string[]) {
    await assertOwnerOrGranted(this.ds, admin, granted);
  }

  /** Fingerprint state for the reset preview: exactly what the
   *  owner saw (counts, spared, named candidates, standing rule).
   *  keepIds are not in it — they are chosen from these previewed
   *  candidates and computeResetPlan refuses any other id. */
  private resetPreviewState(plan: ResetPlan) {
    // IDs, not only counters (2026-12-21): every deleted-id family
    // the plan carries is fingerprinted, so swapping one row for
    // another at the same count still invalidates the preview.
    const ids = (xs: string[]) => [...xs].sort();
    return {
      deleted: plan.deleted,
      deletedIds: {
        users: ids(plan.deletedUserIds),
        vendors: ids(plan.deletedVendorIds),
        products: ids(plan.deletedProductIds),
        orders: ids(plan.deletedOrderIds),
        orderItems: ids(plan.deletedOrderItemIds),
        orderStatusHistory: ids(plan.deletedOrderHistoryIds),
        bookings: ids(plan.deletedBookingIds),
        deliveries: ids(plan.deletedDeliveryIds),
        notifications: ids(plan.deletedNotificationIds),
        paymentReceipts: ids(plan.deletedReceiptIds),
        paymentConfirmations: ids(plan.deletedPaymentConfirmationIds),
        refunds: ids(plan.deletedRefundIds),
        reviews: ids(plan.deletedReviewIds),
        companyTasks: ids(plan.deletedTaskIds),
        pushSubscriptions: ids(plan.deletedPushIds),
        subscriptionPaymentReceipts: ids(plan.deletedSubReceiptIds),
        subscriptions: ids(plan.deletedSubscriptionIds),
        subscriptionPayments: ids(plan.deletedSubPaymentIds),
        planPriceHistory: ids(plan.deletedPlanHistoryIds),
        userReports: ids(plan.deletedReportIds),
        addresses: ids(plan.deletedAddressIds),
        jobs: ids(plan.deletedJobIds),
        jobApplications: ids(plan.deletedApplicationIds),
        seekerProfiles: ids(plan.deletedSeekerIds),
        serviceRequests: ids(plan.deletedServiceRequestIds),
        serviceRequestQuotes: ids(plan.deletedQuoteIds),
        tickets: ids(plan.deletedTicketIds),
        ticketReplies: ids(plan.deletedTicketReplyIds),
        ticketInternalNotes: ids(plan.deletedTicketNoteIds),
        viewingRequests: ids(plan.deletedViewingRequestIds),
        viewingHours: ids(plan.deletedViewingHourIds),
        hallPricing: ids(plan.deletedHallPricingIds),
        teamMembers: ids(plan.deletedTeamMemberIds),
        verifications: ids(plan.deletedVerificationIds),
        verificationDocuments: ids(plan.deletedVerificationDocIds),
        violations: ids(plan.deletedViolationIds),
        employees: ids(plan.deletedEmployeeIds),
        employeeActivity: ids(plan.deletedEmployeeActivityIds),
        otpCodes: ids(plan.deletedOtpIds),
        ads: ids(plan.deletedAdIds),
        adPayments: ids(plan.deletedAdPaymentIds),
        settlements: ids(plan.deletedSettlementIds),
        newsItems: ids(plan.deletedNewsIds),
        banners: ids(plan.deletedBannerIds),
        couriers: ids(plan.deletedCourierIds),
        resources: ids(plan.deletedResourceIds),
        walletLedger: ids(plan.deletedWalletIds),
        // Older plan shapes may lack extraDeleted (execute path
        // already guards with ?? []); preview must not crash on it.
        extra: Object.fromEntries(
          (plan.extraDeleted ?? []).map((e) => [e.family, ids(e.ids)]),
        ),
      },
      sparedUserIds: plan.sparedUsers.map((u) => u.id).sort(),
      sparedVendorIds: plan.sparedVendors.map((v) => v.id).sort(),
      sparedOrders: [...plan.sparedOrders].sort(),
      sparedBookings: [...plan.sparedBookings].sort(),
      sparedMissing: [...plan.sparedMissing].sort(),
      spareCandidateIds: plan.spareCandidates.map((c) => c.id).sort(),
      standingAccountsRule: plan.standingAccountsRule,
      standingAccountsCount: plan.standingAccountsCount,
    };
  }

  /** Live state of one storage object, for the bound preview:
   *  every bucket copy with size/etag/mimetype/lastModified where
   *  the listing provides them — richer than {exists}, so replacing
   *  the object at the same path invalidates the preview. Listing
   *  failure / unconfigured storage throws — preview and execute
   *  both fail closed, never a silent "unknown". */
  private async storageObjectState(clean: string) {
    const parent = clean.split('/').slice(0, -1).join('/');
    // Folder prefix MUST end in '/': the bucket walk concatenates
    // prefix+row.name, so a slash-less parent ('receipt/u1') yielded
    // 'receipt/u1a.jpg', never matched `clean`, and the preview lied
    // exists:false for a real object (adversarial audit 2026-12-21).
    // A root-level object lists the bucket root ('').
    const listed = await this.uploads.listObjectsDetailed(
      parent ? `${parent}/` : '',
    );
    const entries = listed
      .filter((e) => e.path === clean)
      .map((e) => ({
        bucket: e.bucket,
        path: e.path,
        sizeBytes: e.sizeBytes,
        etag: e.etag ?? null,
        mimetype: e.mimetype ?? null,
        lastModified: e.lastModified ?? null,
      }))
      .sort((a, b) => a.bucket.localeCompare(b.bucket));
    return { exists: entries.length > 0, entries };
  }

  private async audit(
    admin: AuthedUser,
    action: string,
    resourceType: string,
    resourceId: string | null,
    resourceName: string | null,
    details: Record<string, unknown>,
  ) {
    const actor = await this.ds
      .getRepository(User)
      .findOne({ where: { id: admin.id } });
    await this.ds.getRepository(AuditLog).save(
      this.ds.getRepository(AuditLog).create({
        actorId: admin.id,
        actorName: actor?.fullName ?? null,
        action,
        resourceType,
        resourceId: resourceId ?? undefined,
        resourceName,
        details,
      }),
    );
  }

  // ---------- خطة إعادة التعيين (D17: عدّ مشترك للمعاينة والحذف) ----------
  /** يحسب بالضبط ما ستحذفه إعادة التعيين — نفس مجموعات الـ ids
   *  تستخدمها المعاينة (بلا حذف) والحذف الفعلي، فلا يكذب الحوار
   *  على المالك أبدًا. وضع `demo`: الاستثناء حسب D16 (حسابات
   *  محمية + بيانات أحمد + حسابات قائمة + بنية) — ما لم تُرسَل
   *  keepIds صراحةً، فعندها تحكم العناصر المسماة وحدها (تعديل
   *  الدمج على D26: إلغاء تحديد عنصر مسمى في demo يجب أن يحذفه،
   *  لا أن يُبقيه صامتًا)، بينما الحسابات القائمة والبنية تتبع
   *  افتراضي demo. غياب keepIds تمامًا (undefined) يعني الافتراضي
   *  الكامل D16. وضع `factory`:
   *  لا يستثني إلا المالك + البنية + ما ورد في keepIds صراحةً
   *  (D25–D26)؛ إبقاء طلب/حجز يستثني نشاطه كاملًا (قاعدة D16(ب)
   *  نفسها)، وإبقاء حساب يستثني صفوف محفظته. keepIds يُقبل فقط
   *  إن كان من قائمة المرشحين (العناصر المسماة الموجودة فعلًا) —
   *  غير ذلك 400، فلا يُستثنى شيء صامتًا أبدًا. */
  async computeResetPlan(opts: {
    mode: ResetMode;
    keepIds?: string[];
  }): Promise<ResetPlan> {
    const mode = opts.mode;
    const keepIds = [
      ...new Set(
        (opts.keepIds ?? []).map((s) => String(s).trim()).filter(Boolean),
      ),
    ];
    const R = <T extends ObjectLiteral>(c: new (...a: never[]) => T) =>
      this.ds.getRepository<T>(c);
    const users = await R(User).find();
    const vendors = await R(Vendor).find();
    const orders = await R(Order).find();
    const bookings = await R(Booking).find();
    const vendorById = new Map(vendors.map((v) => [v.id, v]));
    // R64-followup-2 — موارد الحجز تُقرأ هنا (لا عند العدّ أدناه):
    // حجوزات الموارد (ملعب/طاولة/طبيب/قاعة/حصة) تُنشأ بلا vendorId
    // إطلاقًا — النشاط يُشتق من المورد (انظر تعليق Booking.vendorId
    // في entities.ts) — فأي قراءة لـ vendorById وحدها على حجز مورد
    // تُرجع فراغًا. حيّ: كل حجوزات الموارد التسع على الخادم
    // vendorId=null (منها BK-MX24JDYP-7ZVQ)، وظهر اسم الملعب «—»
    // فارغًا في شاشة تأكيد إعادة التعيين (الخطوتان، الوضعان).
    const resourcesEarly = await R(BookableResource).find();
    const resourceById = new Map(resourcesEarly.map((r) => [r.id, r]));
    /** اسم العرض لحجز: اسم المورد نفسه (ملعب النجوم الخماسي / د.
     *  أحمد — أطفال / …) أولًا؛ فإن لم يكن له مورد (حجز خدمة)
     *  فاسم نشاطه المباشر. AF1-W2 — حجز يتيم (resourceId يشير إلى
     *  مورد حُذف بعد إلغاء الحجز، كما في تنظيف التدقيق): لا مورد
     *  ولا نشاط مباشر، فلا يصح فراغ («حجز BK-… — — تاريخ») في شاشة
     *  التأكيد — يُسمّى «مورد محذوف» صراحةً. */
    const bookingDisplayName = (b: Booking): string => {
      const r = b.resourceId ? resourceById.get(b.resourceId) : undefined;
      if (r) return r.nameAr;
      const v = vendorById.get(b.vendorId ?? '')?.nameAr;
      if (v) return v;
      return b.resourceId ? 'مورد محذوف' : '';
    };
    /** نشاط الحجز: vendorId المباشر (حجز خدمة)، وإلا نشاط مورده. */
    const bookingVendorId = (b: Booking): string | undefined => {
      if (b.vendorId) return b.vendorId;
      const r = b.resourceId ? resourceById.get(b.resourceId) : undefined;
      return r?.vendorId;
    };

    // D26 — المرشحون المسمون (الموجودون فعلًا فقط): الطلب، الحجز،
    // نشاط «عربيات»، والحسابان المحميان. نشاطا الطلب/الحجز
    // (سوبر ماركت الخير / ملعب النجوم الخماسي) ليسا مرشحين منفصلين
    // لأنهما يُستثنيان ضمنًا مع الطلب/الحجز (النشاط كاملًا).
    const normPhone = (p?: string | null) => (p ?? '').replace(/\s+/g, '');
    const normEmail = (e?: string | null) => (e ?? '').trim().toLowerCase();
    const checkedByDefault = mode === 'demo';
    const spareCandidates: SpareCandidate[] = [];
    for (const num of RESET_SPARE.orderNumbers) {
      const o = orders.find((x) => x.orderNumber === num);
      if (o)
        spareCandidates.push({
          id: `order:${num}`,
          kind: 'order',
          label: `طلب ${num} — ${vendorById.get(o.vendorId ?? '')?.nameAr ?? ''}`,
          checkedByDefault,
        });
    }
    for (const num of RESET_SPARE.bookingNumbers) {
      const b = bookings.find((x) => x.bookingNumber === num);
      if (b)
        spareCandidates.push({
          id: `booking:${num}`,
          kind: 'booking',
          label: `حجز ${num} — ${bookingDisplayName(b)} — ${b.date ?? ''}`,
          checkedByDefault,
        });
    }
    const arabiyat = vendors.find((v) => v.nameAr === 'عربيات');
    if (arabiyat)
      spareCandidates.push({
        id: `vendor:${arabiyat.id}`,
        kind: 'vendor',
        label: 'نشاط عربيات',
        checkedByDefault,
      });
    for (const phone of RESET_SPARE.protectedPhones) {
      const u = users.find((x) => normPhone(x.phone) === phone);
      if (u)
        spareCandidates.push({
          id: `user:${phone}`,
          kind: 'user',
          label: `${u.fullName} — ${phone}`,
          checkedByDefault,
        });
    }
    for (const email of RESET_SPARE.protectedEmails) {
      const u = users.find((x) => normEmail(x.email) === email);
      if (u)
        spareCandidates.push({
          id: `user:${email}`,
          kind: 'user',
          label: `${u.fullName} — ${email}`,
          checkedByDefault,
        });
    }
    const candidateIds = new Set(spareCandidates.map((c) => c.id));
    for (const k of keepIds) {
      if (!candidateIds.has(k))
        throw new BadRequestException(`المعرّف ده مش مرشح احتياطي: ${k}`);
    }

    // مجموعات keepIds المحلَّلة مرة واحدة (للوضعين): في factory
    // تحكم كل الاستثناء؛ وفي demo — عند إرسالها صراحةً — تحكم
    // العناصر المسماة فقط (تعديل الدمج على D26). غياب keepIds
    // تمامًا (undefined) يعني الافتراضي الكامل D16.
    const keepIdsProvided = opts.keepIds !== undefined;
    const keepOrderNums = new Set(
      keepIds
        .filter((k) => k.startsWith('order:'))
        .map((k) => k.slice('order:'.length)),
    );
    const keepBookingNums = new Set(
      keepIds
        .filter((k) => k.startsWith('booking:'))
        .map((k) => k.slice('booking:'.length)),
    );
    const keepVendorIds = new Set(
      keepIds
        .filter((k) => k.startsWith('vendor:'))
        .map((k) => k.slice('vendor:'.length)),
    );
    const keepUserPhones = new Set(
      keepIds
        .filter((k) => k.startsWith('user:'))
        .map((k) => normPhone(k.slice('user:'.length)))
        .filter((p) => p && /^\d+$/.test(p)),
    );
    const keepUserEmails = new Set(
      keepIds
        .filter((k) => k.startsWith('user:'))
        .map((k) => normEmail(k.slice('user:'.length)))
        .filter((e) => e.includes('@')),
    );

    // الحسابات القائمة (بذرة/اختبار/موظفة) تتبع الوضع بلا واجهة
    // عناصر (D26): تُحفظ في demo وتُحذف في factory. العدد لسطر
    // المعاينة «حسابات الاختبار: تُحفظ / تُحذف حسب الوضع».
    const isNamedProtected = (u: User) =>
      (RESET_SPARE.protectedPhones as readonly string[]).includes(
        normPhone(u.phone),
      ) ||
      (RESET_SPARE.protectedEmails as readonly string[]).includes(
        normEmail(u.email),
      );
    const standingUsers = users.filter(
      (u) =>
        u.role !== 'admin' &&
        !isNamedProtected(u) &&
        ((RESET_SPARE.seedPhones as readonly string[]).includes(
          normPhone(u.phone),
        ) ||
          (RESET_SPARE.fixtureEmails as readonly string[]).includes(
            normEmail(u.email),
          ) ||
          normPhone(u.phone) === RESET_SPARE.employeePhone),
    );

    let sparedUsers: User[];
    let sparedVendors: Vendor[];
    let sparedOrders: Order[];
    let sparedBookings: Booking[];
    if (mode === 'demo') {
      if (!keepIdsProvided) {
        // D16 كما هي: محمي + بيانات أحمد + حسابات قائمة + بنية.
        sparedUsers = users.filter(isSparedUserRow);
        sparedVendors = vendors.filter((v) =>
          (RESET_SPARE.vendorNames as readonly string[]).includes(v.nameAr),
        );
        sparedOrders = orders.filter((o) =>
          (RESET_SPARE.orderNumbers as readonly string[]).includes(
            o.orderNumber,
          ),
        );
        sparedBookings = bookings.filter((b) =>
          (RESET_SPARE.bookingNumbers as readonly string[]).includes(
            b.bookingNumber,
          ),
        );
      } else {
        // تعديل الدمج (D26): keepIds المرسَلة تحكم العناصر المسماة
        // — إلغاء تحديد عنصر يحذفه (اختيار صريح من المالك)، ولا
        // يُبقيه الافتراضي صامتًا. الحسابات القائمة (بذرة/اختبار/
        // موظفة) ونشاط «الإعلانات المبوبة» (بنية) تتبع افتراضي
        // demo؛ نشاطا الطلب/الحجز يركبان مع سجلهما كالعادة.
        sparedOrders = orders.filter((o) => keepOrderNums.has(o.orderNumber));
        sparedBookings = bookings.filter((b) =>
          keepBookingNums.has(b.bookingNumber),
        );
        const keptVendorIds = new Set<string>(keepVendorIds);
        for (const o of sparedOrders)
          if (o.vendorId) keptVendorIds.add(o.vendorId);
        for (const b of sparedBookings) {
          const vid = bookingVendorId(b);
          if (vid) keptVendorIds.add(vid);
        }
        sparedVendors = vendors.filter(
          (v) => v.nameAr === 'الإعلانات المبوبة' || keptVendorIds.has(v.id),
        );
        sparedUsers = users.filter((u) => {
          if (u.role === 'admin') return true;
          // حساب محمي مسمى (مرشح في الشاشة): يُستثنى فقط إن بقي
          // محددًا في keepIds — حتى 01000000004 (بذرة ومحمي معًا).
          if (isNamedProtected(u))
            return (
              keepUserPhones.has(normPhone(u.phone)) ||
              keepUserEmails.has(normEmail(u.email))
            );
          return isSparedUserRow(u);
        });
      }
    } else {
      // factory: المالك دائمًا + ما في keepIds فقط. إبقاء طلب/حجز
      // يستثني نشاطه كاملًا؛ إبقاء نشاط يستثنيه كاملًا.
      sparedOrders = orders.filter((o) => keepOrderNums.has(o.orderNumber));
      sparedBookings = bookings.filter((b) =>
        keepBookingNums.has(b.bookingNumber),
      );
      const keptVendorIds = new Set<string>(keepVendorIds);
      for (const o of sparedOrders)
        if (o.vendorId) keptVendorIds.add(o.vendorId);
      for (const b of sparedBookings) {
        const vid = bookingVendorId(b);
        if (vid) keptVendorIds.add(vid);
      }
      sparedVendors = vendors.filter((v) => keptVendorIds.has(v.id));
      // Coverage-seed R5: factory keeps the Platform Owner alone,
      // not every admin account.
      sparedUsers = users.filter(
        (u) =>
          isPlatformOwnerIdentity(u) ||
          keepUserPhones.has(normPhone(u.phone)) ||
          keepUserEmails.has(normEmail(u.email)),
      );
    }
    // استكمال الاستثناء بالضرورة المرجعية (وجدها اختبار factory
    // مع keepIds: نشاط مستثنًى مالكه محذوف كسر مفتاح vendors
    // الخارجي ownerId→users): نشاط مستثنًى لا يقوم بلا مالكه،
    // وطلب/حجز مستثنًى لا يقوم بلا عميله، وتوصيلة طلب مستثنًى
    // لا تقوم بلا مندوبها — فيُستثنى هؤلاء المستخدمون أيضًا.
    // (هذا استكمال سلامة، لا تغيير سياسة: بيانات المعاملات لعميل
    // قائم ما زالت تُمسح ما لم يطابق رقم الطلب/الحجز نفسه D16(ج).)
    const deliveriesEarly = await R(Delivery).find();
    const couriersEarly = await R(Courier).find();
    const courierById = new Map(couriersEarly.map((c) => [c.id, c]));
    const sparedUserIdSetEarly = new Set(sparedUsers.map((u) => u.id));
    const spareUser = (id?: string | null) => {
      if (!id || sparedUserIdSetEarly.has(id)) return;
      const u = users.find((x) => x.id === id);
      if (u) {
        sparedUsers.push(u);
        sparedUserIdSetEarly.add(id);
      }
    };
    for (const v of sparedVendors) spareUser(v.ownerId);
    for (const o of sparedOrders) spareUser(o.userId);
    for (const b of sparedBookings) spareUser(b.userId);
    for (const o of sparedOrders) {
      for (const d of deliveriesEarly.filter((x) => x.orderId === o.id)) {
        const c = d.courierId ? courierById.get(d.courierId) : undefined;
        if (c) spareUser(c.userId);
      }
    }
    const sparedUserIds = new Set(sparedUsers.map((u) => u.id));
    const deletedUserIds = users
      .filter((u) => !sparedUserIds.has(u.id))
      .map((u) => u.id);
    const sparedVendorIds = new Set(sparedVendors.map((v) => v.id));
    const deletedVendorIds = vendors
      .filter((v) => !sparedVendorIds.has(v.id))
      .map((v) => v.id);
    const sparedOrderIds = new Set(sparedOrders.map((o) => o.id));
    const deletedOrderIds = orders
      .filter((o) => !sparedOrderIds.has(o.id))
      .map((o) => o.id);
    const sparedBookingIds = new Set(sparedBookings.map((b) => b.id));
    const deletedBookingIds = bookings
      .filter((b) => !sparedBookingIds.has(b.id))
      .map((b) => b.id);
    const deletedOrderIdSet = new Set(deletedOrderIds);
    const deletedBookingIdSet = new Set(deletedBookingIds);
    const deletedVendorIdSet = new Set(deletedVendorIds);
    const deletedUserIdSet = new Set(deletedUserIds);
    // Finish-line DATA (orphan subscriptions) — the full vendor set:
    // a subscription/payment/receipt whose vendorId points at NO
    // vendor at all (orphaned by an earlier delete) matches neither
    // the spared nor the deleted set, so the filters below would
    // leave it behind in BOTH wipe modes. The WGF1 orphan rule
    // (same pattern as payment receipts / ad payments above) deletes
    // it too. A spared vendor's rows are safe: their vendorId IS in
    // this set, so the orphan clause never fires for them.
    const allVendorIdSet = new Set(vendors.map((v) => v.id));

    const products = await R(Product).find();
    const deletedProductIds = products
      .filter((p) => deletedVendorIdSet.has(p.vendorId))
      .map((p) => p.id);
    const resources = resourcesEarly;
    const deletedResourceIds = resources
      .filter((r) => deletedVendorIdSet.has(r.vendorId))
      .map((r) => r.id);
    const deletedResourceIdSet = new Set(deletedResourceIds);
    const orderItems = await R(OrderItem).find();
    const deletedOrderItemIds = orderItems
      .filter((i) => deletedOrderIdSet.has(i.orderId))
      .map((i) => i.id);
    const histories = await R(OrderStatusHistory).find();
    const deletedOrderHistoryIds = histories
      .filter((h) => deletedOrderIdSet.has(h.orderId))
      .map((h) => h.id);
    const confirmations = await R(PaymentConfirmation).find();
    const deletedPaymentConfirmationIds = confirmations
      .filter((c) => deletedOrderIdSet.has(c.orderId))
      .map((c) => c.id);
    const deliveries = deliveriesEarly;
    const deletedDeliveryIds = deliveries
      .filter((d) => deletedOrderIdSet.has(d.orderId))
      .map((d) => d.id);
    const receipts = await R(PaymentReceipt).find();
    // الإعلانات تُحسم أولًا: إيصال إعلان مستثنًى يبقى، وإلا يُحذف.
    const adsEarly = await R(AdCampaign).find();
    const deletedAdIdSetEarly = new Set(
      adsEarly
        .filter(
          (a) =>
            deletedVendorIdSet.has(a.vendorId) ||
            (a.createdById != null && deletedUserIdSet.has(a.createdById)),
        )
        .map((a) => a.id),
    );
    // WGF1 — مجموعات الوجود الكاملة: إيصال يشير إلى طلب/حجز/إعلان
    // لم يعد موجودًا إطلاقًا (يتيم من حذف سابق) يُحذف هو الآخر،
    // لا الذي في مجموعة الحذف الحالية فقط. إيصال يشير إلى سجل
    // موجود ومستثنًى يبقى (الوجود وحده لا يحذف).
    const allOrderIdSet = new Set(orders.map((o) => o.id));
    const allBookingIdSet = new Set(bookings.map((b) => b.id));
    const allAdIdSet = new Set(adsEarly.map((a) => a.id));
    const deletedReceiptIds = receipts
      .filter(
        (r) =>
          (r.orderId &&
            (deletedOrderIdSet.has(r.orderId) ||
              !allOrderIdSet.has(r.orderId))) ||
          (r.bookingId &&
            (deletedBookingIdSet.has(r.bookingId) ||
              !allBookingIdSet.has(r.bookingId))) ||
          (r.adId &&
            (deletedAdIdSetEarly.has(r.adId) || !allAdIdSet.has(r.adId))) ||
          (!r.orderId && !r.bookingId && !r.adId),
      )
      .map((r) => r.id);
    const refunds = await R(RefundRequest).find();
    const deletedRefundIds = refunds
      .filter(
        (r) =>
          !(r.orderId && sparedOrderIds.has(r.orderId)) &&
          !(r.bookingId && sparedBookingIds.has(r.bookingId)) &&
          !(
            r.vendorId &&
            sparedVendorIds.has(r.vendorId) &&
            (!r.userId || sparedUserIds.has(r.userId))
          ),
      )
      .map((r) => r.id);
    const reviews = await R(Review).find();
    const deletedReviewIds = reviews
      .filter(
        (r) =>
          !(
            (r.vendorId ? sparedVendorIds.has(r.vendorId) : false) &&
            sparedUserIds.has(r.userId)
          ),
      )
      .map((r) => r.id);
    const tasks = await R(CompanyTask).find();
    const push = await R(PushSubscription).find();
    const subReceipts = await R(SubscriptionPaymentReceipt).find();
    // Finish-line DATA (WGF1 orphan rule — see allVendorIdSet above):
    // a receipt whose vendor is already gone is orphaned and goes in
    // both wipe modes, like the payment receipts / ad payments above.
    const deletedSubReceiptIds = subReceipts
      .filter(
        (r) =>
          deletedVendorIdSet.has(r.vendorId) ||
          deletedUserIdSet.has(r.submittedBy) ||
          !allVendorIdSet.has(r.vendorId),
      )
      .map((r) => r.id);
    const subs = await R(Subscription).find();
    // Finish-line DATA (WGF1 orphan rule — the known gap): a
    // subscription whose vendor is already gone survived BOTH wipe
    // modes, because the old filter only matched vendors deleted in
    // THIS wipe. An already-orphaned row matches no vendor at all,
    // so it is deleted too; a spared vendor's subscription keeps its
    // vendorId in allVendorIdSet and is untouched.
    const deletedSubscriptionIds = subs
      .filter(
        (s) =>
          deletedVendorIdSet.has(s.vendorId) || !allVendorIdSet.has(s.vendorId),
      )
      .map((s) => s.id);
    const subPayments = await R(SubscriptionPayment).find();
    // Finish-line DATA (WGF1 orphan rule, same gap as subscriptions):
    // a payment row for a vendor that no longer exists is orphaned
    // and goes in both wipe modes.
    const deletedSubPaymentIds = subPayments
      .filter(
        (s) =>
          deletedVendorIdSet.has(s.vendorId) || !allVendorIdSet.has(s.vendorId),
      )
      .map((s) => s.id);
    const planHistory = await R(PlanPriceHistory).find();
    const reports = await R(Report).find();
    const addresses = await R(Address).find();
    const deletedAddressIds = addresses
      .filter((a) => deletedUserIdSet.has(a.userId))
      .map((a) => a.id);
    const jobs = await R(Job).find();
    const deletedJobIds = jobs
      .filter((j) => deletedVendorIdSet.has(j.vendorId))
      .map((j) => j.id);
    const deletedJobIdSet = new Set(deletedJobIds);
    const apps = await R(JobApplication).find();
    const deletedApplicationIds = apps
      .filter(
        (a) => deletedJobIdSet.has(a.jobId) || deletedUserIdSet.has(a.userId),
      )
      .map((a) => a.id);
    const seekers = await R(SeekerProfile).find();
    const deletedSeekerIds = seekers
      .filter((s) => deletedUserIdSet.has(s.userId))
      .map((s) => s.id);
    const svcReqs = await R(ServiceRequest).find();
    const deletedServiceRequestIds = svcReqs
      .filter((s) => deletedUserIdSet.has(s.userId))
      .map((s) => s.id);
    const deletedServiceRequestIdSet = new Set(deletedServiceRequestIds);
    const quotes = await R(ServiceRequestQuote).find();
    const deletedQuoteIds = quotes
      .filter(
        (q) =>
          deletedServiceRequestIdSet.has(q.requestId) ||
          deletedVendorIdSet.has(q.vendorId),
      )
      .map((q) => q.id);
    const tickets = await R(SupportTicket).find();
    const deletedTicketIds = tickets
      .filter(
        (t) =>
          deletedUserIdSet.has(t.createdById) ||
          (t.orderId && deletedOrderIdSet.has(t.orderId)) ||
          (t.bookingId && deletedBookingIdSet.has(t.bookingId)),
      )
      .map((t) => t.id);
    const deletedTicketIdSet = new Set(deletedTicketIds);
    const replies = await R(TicketReply).find();
    const deletedTicketReplyIds = replies
      .filter((r) => deletedTicketIdSet.has(r.ticketId))
      .map((r) => r.id);
    const notes = await R(TicketInternalNote).find();
    const deletedTicketNoteIds = notes
      .filter((n) => deletedTicketIdSet.has(n.ticketId))
      .map((n) => n.id);
    const viewingReqs = await R(ViewingRequest).find();
    const deletedViewingRequestIds = viewingReqs
      .filter(
        (v) =>
          deletedVendorIdSet.has(v.vendorId) || deletedUserIdSet.has(v.userId),
      )
      .map((v) => v.id);
    const viewingHours = await R(ViewingHours).find();
    const deletedViewingHourIds = viewingHours
      .filter((v) => deletedVendorIdSet.has(v.vendorId))
      .map((v) => v.id);
    const hallPricing = await R(HallPricing).find();
    const deletedHallPricingIds = hallPricing
      .filter((h) => deletedResourceIdSet.has(h.resourceId))
      .map((h) => h.id);
    const team = await R(VendorTeamMember).find();
    const deletedTeamMemberIds = team
      .filter(
        (m) =>
          deletedVendorIdSet.has(m.vendorId) || deletedUserIdSet.has(m.userId),
      )
      .map((m) => m.id);
    const verifs = await R(VendorVerification).find();
    const deletedVerificationIds = verifs
      .filter((v) => deletedVendorIdSet.has(v.vendorId))
      .map((v) => v.id);
    const verifDocs = await R(VerificationDocument).find();
    const deletedVerificationDocIds = verifDocs
      .filter((v) => deletedVendorIdSet.has(v.vendorId))
      .map((v) => v.id);
    const violations = await R(VendorViolation).find();
    const deletedViolationIds = violations
      .filter((v) => deletedVendorIdSet.has(v.vendorId))
      .map((v) => v.id);
    const employees = await R(Employee).find();
    const deletedEmployeeIds = employees
      .filter((e) => deletedUserIdSet.has(e.userId))
      .map((e) => e.id);
    const deletedEmployeeIdSet = new Set(deletedEmployeeIds);
    const empActivity = await R(EmployeeActivity).find();
    const deletedEmployeeActivityIds = empActivity
      .filter((a) => deletedEmployeeIdSet.has(a.employeeId))
      .map((a) => a.id);
    const otp = await R(OtpCode).find();
    const deletedAdIds = [...deletedAdIdSetEarly];
    const deletedAdIdSet = deletedAdIdSetEarly;
    const adPayments = await R(AdPayment).find();
    // WGF1 — دفعة إعلان تشير إلى إعلان لم يعد موجودًا إطلاقًا
    // (يتيم من حذف سابق) تُحذف هي الأخرى، لا التي في مجموعة الحذف
    // الحالية فقط. ودفعة بلا adId أصلًا (null) يتيمة هي الأخرى:
    // سجل الدفع لا يوجد إلا ما دام إعلانه موجودًا (قاعدة السجل في
    // entities.ts)، ولا إعلان مستثنًى يحميها — فلا شيء تُنسب إليه
    // أصلًا — فتُحذف في الوضعين.
    const deletedAdPaymentIds = adPayments
      .filter(
        (a) => !a.adId || deletedAdIdSet.has(a.adId) || !allAdIdSet.has(a.adId),
      )
      .map((a) => a.id);
    // WGF1 — التسويات (settlements) لم تكن في خطة المسح إطلاقًا:
    // factory يحذفها كلها (لا يبقى إلا المالك + البنية، والتسوية
    // سجل مالي لتاجر)؛ demo يحذف تسوية تاجرها أو منشئها/دافعها
    // في مجموعة الحذف، وتسوية التاجر المستثنًى تبقى. ملاحظة:
    // createdBy/paidBy هما عمليًا معرّف المالك (وحده ينشئ
    // التسويات ويدفعها) فلا يطلقان الحذف إلا إن حُذف منشئ غير
    // المالك. حذف التسوية هنا يتجاوز قاعدة الحذف المفرد (409
    // للتسوية المدفوعة في settlements.module.ts) قصدًا: إعادة
    // تعيين المنصة تمسح السجل المالي كاملًا، وصف التدقيق
    // admin.reset يوثق المسح.
    const settlements = await R(Settlement).find();
    const deletedSettlementIds =
      mode === 'factory'
        ? settlements.map((s) => s.id)
        : settlements
            .filter(
              (s) =>
                deletedVendorIdSet.has(s.vendorId) ||
                (s.createdBy != null && deletedUserIdSet.has(s.createdBy)) ||
                (s.paidBy != null && deletedUserIdSet.has(s.paidBy)),
            )
            .map((s) => s.id);
    const news = await R(NewsItem).find();
    const banners = await R(Banner).find();
    const couriers = couriersEarly;
    const deletedCourierIds = couriers
      .filter((c) => deletedUserIdSet.has(c.userId))
      .map((c) => c.id);
    const wallet = await R(WalletLedgerEntry).find();
    const deletedWalletIds = wallet
      .filter((w) => deletedUserIdSet.has(w.userId))
      .map((w) => w.id);
    const notifications = await R(Notification).find();
    // WGF1 — في factory تُحذف كل الإشعارات: المالك هو المستخدم
    // المستثنًى الوحيد، و«فارغ تمامًا» يشمل صندوق بريده — لا صف
    // إشعار يجب أن يبقى في factory (الإشعار صف صندوق بريد لا
    // يشير إليه شيء، وحذفه لا يكسر أي مرجع). في demo تبقى القاعدة
    // الحالية: إشعارات المستخدمين المستثنين تبقى.
    const deletedNotificationIds =
      mode === 'factory'
        ? notifications.map((n) => n.id)
        : notifications
            .filter((n) => {
              const d = n.data ?? {};
              if (deletedUserIdSet.has(n.userId)) return true;
              if (
                typeof d.orderId === 'string' &&
                deletedOrderIdSet.has(d.orderId)
              )
                return true;
              if (
                typeof d.bookingId === 'string' &&
                deletedBookingIdSet.has(d.bookingId)
              )
                return true;
              if (
                typeof d.vendorId === 'string' &&
                deletedVendorIdSet.has(d.vendorId)
              )
                return true;
              return false;
            })
            .map((n) => n.id);

    // Coverage-seed R3: complete wipe plan. Every money/personal
    // family that used to survive factory (orphaned, pointing at
    // deleted users/vendors/orders) is now planned, previewed
    // (counts + fingerprinted ids) and deleted in the same tx.
    // Factory deletes each family whole (except expense-category
    // defaults = structure, and auth lockout counters whole);
    // demo deletes rows referencing a deleted user/vendor/order/
    // booking/employee/product/resource or an orphaned parent.
    const extraDeleted: { family: string; ids: string[] }[] = [];
    {
      const U = deletedUserIdSet,
        V = deletedVendorIdSet,
        O = deletedOrderIdSet,
        B = deletedBookingIdSet;
      const anyRef = (
        row: Record<string, unknown>,
        fields: string[],
        set: Set<string>,
      ) => fields.some((f) => typeof row[f] === 'string' && set.has(row[f]));
      const planExtra = async (
        family: string,
        cls: new (...a: never[]) => ObjectLiteral,
        demoPred: (row: Record<string, unknown>) => boolean,
        idField = 'id',
        factoryPred?: (row: Record<string, unknown>) => boolean,
      ) => {
        const rows = (await R(cls).find()) as unknown as Record<
          string,
          unknown
        >[];
        const chosen = rows.filter((r) =>
          mode === 'factory'
            ? factoryPred
              ? factoryPred(r)
              : true
            : demoPred(r),
        );
        const ids = chosen.map((r) => String(r[idField]));
        extraDeleted.push({ family, ids });
        return new Set(ids);
      };
      const userRef = (fields: string[]) => (r: Record<string, unknown>) =>
        anyRef(r, fields, U);
      const vendorRef = (fields: string[]) => (r: Record<string, unknown>) =>
        anyRef(r, fields, V);
      const either =
        (...ps: ((r: Record<string, unknown>) => boolean)[]) =>
        (r: Record<string, unknown>) =>
          ps.some((p) => p(r));
      await planExtra(
        'commissionStatements',
        CommissionStatement,
        vendorRef(['vendorId', 'extendedById']),
      );
      const deletedSettlementSet = new Set(deletedSettlementIds);
      await planExtra(
        'settlementLines',
        SettlementLine,
        (r) =>
          anyRef(r, ['settlementId'], deletedSettlementSet) ||
          anyRef(r, ['sourceId'], O) ||
          anyRef(r, ['sourceId'], B),
      );
      await planExtra(
        'employeeCommissionPayments',
        EmployeeCommissionPayment,
        either(userRef(['paidById']), (r) =>
          anyRef(r, ['employeeId'], deletedEmployeeIdSet),
        ),
      );
      await planExtra(
        'employeeCommissionRates',
        EmployeeCommissionRate,
        either(userRef(['createdById']), (r) =>
          anyRef(r, ['employeeId'], deletedEmployeeIdSet),
        ),
      );
      const deletedCompanyIds = await planExtra(
        'deliveryCompanies',
        DeliveryCompany,
        either(vendorRef(['vendorId']), userRef(['ownerUserId'])),
      );
      await planExtra(
        'deliveryCompanyRateHistory',
        DeliveryCompanyRateHistory,
        (r) => anyRef(r, ['companyId'], deletedCompanyIds),
      );
      await planExtra('deliveryCompanyPayments', DeliveryCompanyPayment, (r) =>
        anyRef(r, ['companyId'], deletedCompanyIds),
      );
      await planExtra('platformCosts', PlatformCost, userRef(['createdById']));
      await planExtra('budgets', Budget, userRef(['setById']));
      const deletedRuleIds = await planExtra(
        'recurringExpenseRules',
        RecurringExpenseRule,
        userRef(['createdById']),
      );
      await planExtra(
        'recurringExpenseGenerations',
        RecurringExpenseGeneration,
        either(userRef(['generatedById']), (r) =>
          anyRef(r, ['ruleId'], deletedRuleIds),
        ),
      );
      await planExtra('budgetAlerts', BudgetAlert, () => false);
      await planExtra('recurringReminderAlerts', RecurringReminderAlert, (r) =>
        anyRef(r, ['ruleId'], deletedRuleIds),
      );
      await planExtra('receivableAlerts', ReceivableAlert, () => false);
      await planExtra(
        'pointsLedger',
        PointsLedgerEntry,
        either(
          userRef(['userId']),
          (r) => anyRef(r, ['sourceId'], O) || anyRef(r, ['sourceId'], B),
        ),
      );
      const deletedCheckoutIds = await planExtra(
        'cardGatewayCheckoutSessions',
        CardGatewayCheckoutSession,
        either(
          userRef(['userId']),
          (r) => anyRef(r, ['referenceId'], O) || anyRef(r, ['referenceId'], B),
        ),
      );
      await planExtra(
        'cardGatewayWebhookEvents',
        CardGatewayWebhookEvent,
        (r) => anyRef(r, ['checkoutSessionId'], deletedCheckoutIds),
      );
      await planExtra(
        'cardGatewayRefunds',
        CardGatewayRefund,
        either(userRef(['requestedBy']), (r) =>
          anyRef(r, ['checkoutSessionId'], deletedCheckoutIds),
        ),
      );
      await planExtra('cardGatewayDisputes', CardGatewayDispute, (r) =>
        anyRef(r, ['checkoutSessionId'], deletedCheckoutIds),
      );
      const deletedRecurringIds = await planExtra(
        'recurringOrders',
        RecurringOrder,
        either(userRef(['userId']), vendorRef(['vendorId'])),
      );
      await planExtra(
        'recurringOrderDrafts',
        RecurringOrderDraft,
        either(
          userRef(['userId']),
          vendorRef(['vendorId']),
          (r) =>
            anyRef(r, ['recurringOrderId'], deletedRecurringIds) ||
            anyRef(r, ['confirmedOrderId'], O),
        ),
      );
      await planExtra(
        'bookingWaitlist',
        BookingWaitlist,
        either(
          userRef(['userId']),
          vendorRef(['vendorId']),
          (r) =>
            anyRef(r, ['resourceId'], deletedResourceIdSet) ||
            anyRef(r, ['productId'], new Set(deletedProductIds)),
        ),
      );
      await planExtra(
        'orderMessages',
        OrderMessage,
        either(userRef(['senderId']), (r) => anyRef(r, ['orderId'], O)),
      );
      await planExtra(
        'favorites',
        Favorite,
        either(
          userRef(['userId']),
          (r) =>
            anyRef(r, ['targetId'], V) ||
            anyRef(r, ['targetId'], new Set(deletedProductIds)),
        ),
      );
      await planExtra(
        'stockWatchers',
        StockWatcher,
        either(userRef(['userId']), (r) =>
          anyRef(r, ['productId'], new Set(deletedProductIds)),
        ),
      );
      await planExtra(
        'vendorTeamInvitations',
        VendorTeamInvitation,
        either(
          vendorRef(['vendorId']),
          userRef(['inviteeUserId', 'invitedBy']),
        ),
      );
      await planExtra(
        'phoneClaims',
        PhoneClaim,
        userRef(['claimantId', 'holderId']),
      );
      await planExtra('coupons', Coupon, vendorRef(['vendorId']));
      const allDeletedIds = new Set([
        ...U,
        ...V,
        ...O,
        ...B,
        ...deletedProductIds,
        ...deletedResourceIds,
      ]);
      await planExtra(
        'contentTranslations',
        ContentTranslation,
        either(userRef(['reviewedBy']), (r) =>
          anyRef(r, ['entityId'], allDeletedIds),
        ),
      );
      await planExtra(
        'aiProductImageVariants',
        AiProductImageVariant,
        either(
          vendorRef(['vendorId']),
          userRef(['requestedBy', 'decidedBy']),
          (r) => anyRef(r, ['productId'], new Set(deletedProductIds)),
        ),
      );
      const deletedSessionIds = await planExtra(
        'authSessions',
        AuthSession,
        userRef(['userId']),
      );
      await planExtra(
        'authRefreshTokens',
        AuthRefreshToken,
        either(userRef(['userId']), (r) =>
          anyRef(r, ['sessionId'], deletedSessionIds),
        ),
      );
      await planExtra(
        'logoutNonces',
        LogoutNonce,
        either(userRef(['userId']), (r) =>
          anyRef(r, ['sessionId'], deletedSessionIds),
        ),
      );
      await planExtra(
        'authLockoutCounters',
        AuthLockoutCounter,
        () => false,
        'keyHash',
      );
      await planExtra(
        'partialOffers',
        PartialOffer,
        either(userRef(['userId']), vendorRef(['vendorId']), (r) =>
          anyRef(r, ['orderId'], O),
        ),
      );
      await planExtra(
        'expenseCategories',
        ExpenseCategory,
        userRef(['createdById']),
        'id',
        (r) => r.isDefault !== true,
      );
      await planExtra(
        'vendorTermsHistory',
        VendorTermsHistory,
        vendorRef(['vendorId']),
      );
    }

    // D18 — مستثنًى مفقود: يُبلَّغ ولا يُفترض. في demo: عناصر D16
    // غير الموجودة. في factory: عناصر keepIds التي اختفت بين
    // المعاينة والتنفيذ فقط (عناصر D16 تُحذف قصدًا فغيابها ليس
    // فقدًا).
    const sparedMissing: string[] = [];
    if (mode === 'demo') {
      // تعديل الدمج (D26): عند إرسال keepIds صراحةً يُتوقَّع فقط ما
      // أُبقي منها + الحسابات القائمة — عنصر ألغى المالك تحديده
      // حُذف قصدًا فغيابه ليس فقدًا (keepIds صُدّقت قبلًا مقابل
      // المرشحين الموجودين، فالمُبقَى موجود بالبناء).
      const expectedOrderNums = keepIdsProvided
        ? [...keepOrderNums]
        : [...RESET_SPARE.orderNumbers];
      const expectedBookingNums = keepIdsProvided
        ? [...keepBookingNums]
        : [...RESET_SPARE.bookingNumbers];
      const expectedVendorNames = keepIdsProvided
        ? [
            'الإعلانات المبوبة',
            ...vendors
              .filter((v) => keepVendorIds.has(v.id))
              .map((v) => v.nameAr),
            ...sparedOrders
              .map((o) => vendorById.get(o.vendorId ?? '')?.nameAr)
              .filter((n): n is string => !!n),
            ...sparedBookings
              .map((b) => vendorById.get(bookingVendorId(b) ?? '')?.nameAr)
              .filter((n): n is string => !!n),
          ]
        : [...RESET_SPARE.vendorNames];
      // الهواتف/البريدات المتوقعة: القائمة دائمًا؛ المحمية فقط إن
      // لم تُحكم بـ keepIds (عندها المُبقَى منها موجود بالبناء).
      const expectedPhones = keepIdsProvided
        ? [...RESET_SPARE.seedPhones].filter(
            (p) =>
              !(RESET_SPARE.protectedPhones as readonly string[]).includes(p),
          )
        : [...RESET_SPARE.seedPhones, ...RESET_SPARE.protectedPhones];
      const expectedEmails = keepIdsProvided
        ? [...RESET_SPARE.fixtureEmails]
        : [...RESET_SPARE.protectedEmails, ...RESET_SPARE.fixtureEmails];
      for (const num of expectedOrderNums)
        if (!sparedOrders.some((o) => o.orderNumber === num))
          sparedMissing.push(`order:${num}`);
      for (const num of expectedBookingNums)
        if (!sparedBookings.some((b) => b.bookingNumber === num))
          sparedMissing.push(`booking:${num}`);
      for (const name of [...new Set(expectedVendorNames)])
        if (!sparedVendors.some((v) => v.nameAr === name))
          sparedMissing.push(`vendor:${name}`);
      for (const phone of expectedPhones) {
        if (
          !users.some((u) => u.phone && u.phone.replace(/\s+/g, '') === phone)
        )
          sparedMissing.push(`user:${phone}`);
      }
      for (const email of expectedEmails) {
        if (
          !users.some((u) => u.email && u.email.trim().toLowerCase() === email)
        )
          sparedMissing.push(`user:${email}`);
      }
      if (
        !users.some(
          (u) =>
            u.phone &&
            u.phone.replace(/\s+/g, '') === RESET_SPARE.employeePhone,
        )
      )
        sparedMissing.push(`user:${RESET_SPARE.employeePhone}`);
    }
    // factory: keepIds صُدّقت قبلًا مقابل المرشحين الموجودين،
    // فلا مفقود هنا — عناصر D16 تُحذف قصدًا فغيابها ليس فقدًا.

    const deleted: Record<string, number> = {
      users: deletedUserIds.length,
      vendors: deletedVendorIds.length,
      products: deletedProductIds.length,
      orders: deletedOrderIds.length,
      orderItems: deletedOrderItemIds.length,
      orderStatusHistory: deletedOrderHistoryIds.length,
      bookings: deletedBookingIds.length,
      deliveries: deletedDeliveryIds.length,
      notifications: deletedNotificationIds.length,
      paymentReceipts: deletedReceiptIds.length,
      paymentConfirmations: deletedPaymentConfirmationIds.length,
      refunds: deletedRefundIds.length,
      reviews: deletedReviewIds.length,
      companyTasks: tasks.length,
      pushSubscriptions: push.length,
      subscriptionPaymentReceipts: deletedSubReceiptIds.length,
      subscriptions: deletedSubscriptionIds.length,
      subscriptionPayments: deletedSubPaymentIds.length,
      planPriceHistory: planHistory.length,
      userReports: reports.length,
      addresses: deletedAddressIds.length,
      jobs: deletedJobIds.length,
      jobApplications: deletedApplicationIds.length,
      seekerProfiles: deletedSeekerIds.length,
      serviceRequests: deletedServiceRequestIds.length,
      serviceRequestQuotes: deletedQuoteIds.length,
      tickets: deletedTicketIds.length,
      ticketReplies: deletedTicketReplyIds.length,
      ticketInternalNotes: deletedTicketNoteIds.length,
      viewingRequests: deletedViewingRequestIds.length,
      viewingHours: deletedViewingHourIds.length,
      hallPricing: deletedHallPricingIds.length,
      teamMembers: deletedTeamMemberIds.length,
      verifications: deletedVerificationIds.length,
      verificationDocuments: deletedVerificationDocIds.length,
      violations: deletedViolationIds.length,
      employees: deletedEmployeeIds.length,
      employeeActivity: deletedEmployeeActivityIds.length,
      otpCodes: otp.length,
      ads: deletedAdIds.length,
      adPayments: deletedAdPaymentIds.length,
      settlements: deletedSettlementIds.length,
      newsItems: news.length,
      banners: banners.length,
      couriers: deletedCourierIds.length,
      resources: deletedResourceIds.length,
      walletLedger: deletedWalletIds.length,
      ...Object.fromEntries(extraDeleted.map((e) => [e.family, e.ids.length])),
    };
    return {
      deletedUserIds,
      deletedVendorIds,
      deletedProductIds,
      deletedOrderIds,
      deletedOrderItemIds,
      deletedOrderHistoryIds,
      deletedBookingIds,
      deletedDeliveryIds,
      deletedNotificationIds,
      deletedReceiptIds,
      deletedPaymentConfirmationIds,
      deletedRefundIds,
      deletedReviewIds,
      deletedTaskIds: tasks.map((t) => t.id),
      deletedPushIds: push.map((p) => p.id),
      deletedSubReceiptIds,
      deletedSubscriptionIds,
      deletedSubPaymentIds,
      deletedPlanHistoryIds: planHistory.map((p) => p.id),
      deletedReportIds: reports.map((r) => r.id),
      deletedAddressIds,
      deletedJobIds,
      deletedApplicationIds,
      deletedSeekerIds,
      deletedServiceRequestIds,
      deletedQuoteIds,
      deletedTicketIds,
      deletedTicketReplyIds,
      deletedTicketNoteIds,
      deletedViewingRequestIds,
      deletedViewingHourIds,
      deletedHallPricingIds,
      deletedTeamMemberIds,
      deletedVerificationIds,
      deletedVerificationDocIds,
      deletedViolationIds,
      deletedEmployeeIds,
      deletedEmployeeActivityIds,
      deletedOtpIds: otp.map((o) => o.id),
      deletedAdIds,
      deletedAdPaymentIds,
      deletedSettlementIds,
      deletedNewsIds: news.map((n) => n.id),
      deletedBannerIds: banners.map((b) => b.id),
      deletedCourierIds,
      deletedResourceIds,
      deletedWalletIds,
      extraDeleted,
      deleted,
      sparedUsers: sparedUsers.map((u) => ({ id: u.id, fullName: u.fullName })),
      sparedVendors: sparedVendors.map((v) => ({ id: v.id, nameAr: v.nameAr })),
      sparedOrders: sparedOrders.map((o) => o.orderNumber),
      sparedBookings: sparedBookings.map((b) => b.bookingNumber),
      sparedMissing,
      mode,
      spareCandidates,
      standingAccountsRule: mode === 'demo' ? 'kept' : 'deleted',
      standingAccountsCount: standingUsers.length,
    };
  }

  // ---------- المعاينة (D17 + D26: نفس العدّ، بلا حذف) ----------
  /** عدّ للوضع المختار + قائمة المرشحين المسمين للشاشة (مع
   *  التحديد الافتراضي حسب الوضع) + قاعدة الحسابات القائمة في
   *  سطر واحد. بلا كلمة مرور (قراءة فقط). */
  /** Coverage-seed R2: fresh-backup gate before any wipe. In
   *  production-like envs (or RESET_REQUIRE_FRESH_BACKUP=true) a
   *  ready backup finished within RESET_BACKUP_MAX_AGE_HOURS
   *  (default 24) must exist; otherwise the wipe refuses 409 and
   *  nothing is deleted. Preview reports the same state honestly. */
  async backupGateState(): Promise<{
    required: boolean;
    ok: boolean;
    latestReadyAt: string | null;
    maxAgeHours: number;
  }> {
    const required =
      isProductionLike() || process.env.RESET_REQUIRE_FRESH_BACKUP === 'true';
    const maxAgeHours = Math.min(
      168,
      Math.max(1, Number(process.env.RESET_BACKUP_MAX_AGE_HOURS ?? 24) || 24),
    );
    let latest: Date | null = null;
    try {
      const rows = await this.ds.getRepository(PlatformBackup).find({
        where: [{ status: 'ready' }, { status: 'local-only' }],
        order: { createdAt: 'DESC' },
        take: 5,
      });
      for (const r of rows) {
        const t = r.finishedAt ?? r.createdAt;
        if (t && (!latest || new Date(t) > latest)) latest = new Date(t);
      }
    } catch {
      latest = null;
    }
    const ok =
      !required ||
      (!!latest && Date.now() - latest.getTime() <= maxAgeHours * 3600_000);
    return {
      required,
      ok,
      latestReadyAt: latest ? latest.toISOString() : null,
      maxAgeHours,
    };
  }

  async preview(
    admin: AuthedUser,
    mode: ResetMode = 'demo',
    keepIds?: string[],
  ) {
    // Preparation is an explicit admin.reset grant (or the owner);
    // wildcard / another admin never prepares (2026-12-21).
    const actorKind = await assertExplicitPrepare(
      this.ds,
      admin,
      'admin.reset',
    );
    if (mode !== 'demo' && mode !== 'factory')
      throw new BadRequestException('الوضع لازم يكون تجريبي أو مصنع');
    const boundKeepIds = normalizeKeepIds(keepIds);
    const plan = await this.computeResetPlan({
      mode,
      ...(boundKeepIds === null ? {} : { keepIds: boundKeepIds }),
    });
    return {
      mode,
      keepIds: boundKeepIds,
      // Actor-bound expiring token over mode + keepIds + ID-level
      // plan state: execute must echo it + the typed phrase; drift,
      // another actor, or expiry rejects 409.
      previewHash: issueLegacyPreviewToken(
        'legacy.admin.reset',
        { mode, keepIds: boundKeepIds },
        this.resetPreviewState(plan),
        admin.id,
      ),
      confirmPhrases: [...LEGACY_DESTRUCTIVE_PHRASES],
      deleted: plan.deleted,
      // Coverage-seed R7: a delegated preparer sees counts only —
      // names / order & booking numbers / candidate labels are
      // owner-only detail.
      spared:
        actorKind === 'owner'
          ? {
              users: plan.sparedUsers.map((u) => u.fullName),
              vendors: plan.sparedVendors.map((v) => v.nameAr),
              orders: plan.sparedOrders,
              bookings: plan.sparedBookings,
            }
          : { users: [], vendors: [], orders: [], bookings: [] },
      sparedMissing: actorKind === 'owner' ? plan.sparedMissing : [],
      spareCandidates:
        actorKind === 'owner'
          ? plan.spareCandidates
          : plan.spareCandidates.map((c) => ({ ...c, label: c.kind })),
      backupGate: await this.backupGateState(),
      standingAccounts: {
        rule: plan.standingAccountsRule,
        count: plan.standingAccountsCount,
      },
    };
  }

  // ---------- إعادة التعيين (D17 + D25–D29 + WGF2) ----------
  /** وضعان، كلمة مرور، مفتاح عدم تكرار، ذرية.
   *  الترتيب: مالك (403) ← تحقق الحقول (400) ← مفتاح مكرر يعيد
   *  النتيجة المخزنة ← تشغيل واحد (409) ← كلمة المرور (401/429
   *  + صف تدقيق admin.reset_password_failed، بلا قيمة كلمة
   *  المرور أبدًا) ← خطة ← سجل بدء `admin.reset_started` (التزام
   *  مستقل ينجو من قتل العملية) ← جمع مسارات الدلو ← معاملة مسح
   *  واحدة (أي فشل يرجع كل شيء) ← سجل تثبيت `admin.reset_deleted`
   *  ← حذف كائنات الدلو (بعد التثبيت، ففشله لا يلغي مسحًا مثبتًا
   *  ولا يترك صفوفًا مشيرة إلى كائنات محذوفة) ← بذرة الديمو في
   *  وضع demo فقط ← سجل إتمام `admin.reset`.
   *  هيكل الذرية (WGF2 — بديل D28 الموثَّق، محدَّث): المسح معاملة
   *  واحدة فعلًا، والبذرة طور ثانٍ مسجَّل لا معاملة واحدة مع
   *  المسح — لأن أساليب خدمات الإنشاء تستعمل مستودعاتها الخاصة
   *  (نحو 230 استدعاء مستودع في 14 أسلوبًا عبر 4 خدمات، وثلاثة
   *  منها تفتح معاملتها الداخلية الخاصة) فلا تستطيع العمل داخل
   *  معاملة خارجية. بدلًا من ذلك البذرة idempotent لكل قسم
   *  (تنظيف القسم قبل إعادة إنشائه)، وحالتها غير المكتملة مسجَّلة
   *  في التدقيق (started/deleted بلا completion) وقابلة للاسترداد
   *  الآمن عبر POST /admin/seed-demo الذي يتقارب إلى خط الأساس
   *  نفسه مهما أُعيد تشغيله. */
  /** Password re-proof shared by fresh execution and replay: a
   *  stored result is never returned to a request that cannot
   *  re-prove the owner password now (2026-12-21). */
  private async verifyResetPassword(
    admin: AuthedUser,
    password: string,
    requestId: string,
    mode: ResetMode,
  ): Promise<void> {
    try {
      await this.auth.verifyPasswordForReset(
        admin.id,
        password,
        admin.sid ?? null,
      );
    } catch (e) {
      const reason =
        e instanceof HttpException &&
        e.getStatus() === Number(HttpStatus.TOO_MANY_REQUESTS)
          ? 'locked-out'
          : 'invalid-password';
      await this.audit(
        admin,
        'admin.reset_password_failed',
        'platform',
        null,
        null,
        { requestId, mode, reason },
      );
      throw e;
    }
  }

  /** Replay is bound to actor + mode + keepIds: the same requestId
   *  with a different binding is a conflict, never the stored
   *  result (and never a fresh wipe under a recycled key). */
  private async assertResetReplayBinding(
    admin: AuthedUser,
    requestId: string,
    binding: ResetReplayBinding,
    stored: ResetReplayBinding,
  ): Promise<void> {
    const same =
      stored.actorId === binding.actorId &&
      stored.mode === binding.mode &&
      JSON.stringify(stored.keepIds) === JSON.stringify(binding.keepIds);
    if (same) return;
    await this.audit(
      admin,
      'legacy.high_risk_refused',
      'legacy_route',
      'POST /admin/reset',
      null,
      {
        risk: 'destructive',
        reason: 'reset_replay_binding_mismatch',
        requestId,
      },
    ).catch(() => undefined);
    throw new ConflictException({
      code: 'RESET_REPLAY_BINDING_MISMATCH',
      message:
        'معرّف الطلب ده مستخدم قبل كده بوضع أو عناصر مستبقاة مختلفة — اعمل معاينة جديدة بمعرّف جديد',
    });
  }

  async reset(
    admin: AuthedUser,
    dto: {
      mode: ResetMode;
      password: string;
      keepIds?: string[];
      requestId: string;
      confirmText?: string;
      previewHash?: string;
    },
  ) {
    // P0: destructive execution is the Platform Owner alone, checked
    // BEFORE validation/replay — a granted admin.reset (or '*') can
    // preview (prepare) but never execute or replay a reset.
    await assertDestructiveOwnerOnly(this.ds, admin);
    const mode = dto.mode;
    if (mode !== 'demo' && mode !== 'factory')
      throw new BadRequestException('الوضع لازم يكون تجريبي أو مصنع');
    const requestId = String(dto.requestId ?? '').trim();
    if (!requestId) throw new BadRequestException('معرّف الطلب إجباري');
    if (!dto.password) throw new BadRequestException('كلمة المرور إجبارية');
    // Typed phrase re-proven BEFORE idempotent replay is returned —
    // a stored result is never handed to a request that could not
    // execute now. (previewHash is checked only on fresh execution
    // below: after a wipe the live state has legitimately drifted.)
    assertLegacyTypedPhrase(dto.confirmText);
    const boundKeepIds = normalizeKeepIds(dto.keepIds);
    const binding: ResetReplayBinding = {
      actorId: admin.id,
      mode,
      keepIds: boundKeepIds,
    };
    pruneResetResults();
    // D29 — مفتاح مكرر: النتيجة المخزنة نفسها، بلا إعادة تنفيذ —
    // مربوطة بالفاعل والوضع وkeepIds، وبعد إعادة إثبات كلمة السر.
    const replay = resetResults.get(requestId);
    if (replay) {
      await this.assertResetReplayBinding(
        admin,
        requestId,
        binding,
        replay.binding,
      );
      await this.verifyResetPassword(admin, dto.password, requestId, mode);
      if (replay.status === HttpStatus.OK)
        return { ...replay.body, idempotentReplay: true };
      throw new HttpException(
        { ...replay.body, idempotentReplay: true },
        replay.status,
      );
    }
    // Phase6 Team C: resetResults is per-process — a replay landing
    // on another replica (or after a restart) re-executed the wipe.
    // The completion audit row carries the result body + binding, so
    // consult it before executing. Best-effort read: a lookup
    // failure must not block a legitimate first reset (the advisory
    // lock below still serialises execution). A FOUND row with a
    // mismatched binding refuses even if the read of its body
    // shape is unexpected — never fall through to a fresh wipe
    // under a recycled key.
    let priorRow:
      | {
          actorId: string | null;
          details: {
            resultBody?: unknown;
            mode?: unknown;
            keepIds?: unknown;
          } | null;
        }
      | undefined;
    try {
      const rows = await this.ds.query<
        Array<{
          actorId: string | null;
          details: {
            resultBody?: unknown;
            mode?: unknown;
            keepIds?: unknown;
          } | null;
        }>
      >(
        `SELECT "actorId", details FROM audit_logs
          WHERE action = 'admin.reset' AND details->>'requestId' = $1
          ORDER BY "createdAt" DESC LIMIT 1`,
        [requestId],
      );
      priorRow = Array.isArray(rows) ? rows[0] : undefined;
    } catch {
      // Coverage-seed R6: audit lookup failure fails CLOSED — a
      // recycled requestId must never re-execute a wipe because the
      // replay record could not be read.
      throw new ConflictException({
        code: 'RESET_REPLAY_UNVERIFIABLE',
        message:
          'تعذّر التحقق إن إعادة الضبط دي اتنفذت قبل كده — مش هنعيد التنفيذ، جرّب بمعرّف طلب جديد بعد التأكد',
      });
    }
    if (priorRow) {
      const storedKeepIds =
        priorRow.details?.keepIds === null ||
        priorRow.details?.keepIds === undefined
          ? null
          : normalizeKeepIds(priorRow.details.keepIds as string[]);
      await this.assertResetReplayBinding(admin, requestId, binding, {
        actorId: priorRow.actorId ?? '',
        mode: (priorRow.details?.mode as ResetMode) ?? mode,
        keepIds: storedKeepIds,
      });
      const prior = priorRow.details?.resultBody;
      if (prior && typeof prior === 'object') {
        await this.verifyResetPassword(admin, dto.password, requestId, mode);
        return { ...prior, idempotentReplay: true };
      }
      // Coverage-seed R6: a completion row exists for this requestId
      // but its result body is unreadable — refuse, never re-wipe.
      throw new ConflictException({
        code: 'RESET_REPLAY_UNVERIFIABLE',
        message:
          'إعادة الضبط دي اتنفذت قبل كده ونتيجتها مش مقروءة — مش هنعيد التنفيذ بنفس المعرّف',
      });
    }
    // تشغيل واحد: إعادة ثانية أو حذف مستخدم جارٍ يرفض 409.
    if (resetFlight.running) {
      throw new ConflictException({
        code: 'RESET_IN_PROGRESS',
        message: 'في إعادة ضبط للمنصة شغالة دلوقتي — استنى لما تخلص',
      });
    }
    if (inflightUserDeletes.size > 0) {
      const [inFlightUserId, inflight] = [...inflightUserDeletes.entries()][0];
      throw new ConflictException({
        code: 'DELETE_IN_PROGRESS',
        message: `في مسح مستخدم شغال دلوقتي («${inflight.fullName}») — استنى لما يخلص قبل إعادة الضبط`,
        inFlightUserId,
        inFlightName: inflight.fullName,
      });
    }
    // Phase6 Team C: cross-instance single-runner (reset / seed /
    // user-delete serialise on one pg advisory lock). Held by
    // another replica = same 409 as a local in-flight reset.
    resetFlight.running = true;
    resetFlight.startedAt = Date.now();
    const releasePlatformLock = await tryPlatformDestructiveLock(this.ds).catch(
      () => {
        resetFlight.running = false;
        throw new ConflictException({
          code: 'RESET_LOCK_UNAVAILABLE',
          message:
            'تعذّر التأكد إن مفيش إعادة ضبط شغالة على نسخة تانية — حاول مرة أخرى',
        });
      },
    );
    if (releasePlatformLock === null) {
      resetFlight.running = false;
      throw new ConflictException({
        code: 'RESET_IN_PROGRESS',
        message: 'في إعادة ضبط للمنصة شغالة دلوقتي — استنى لما تخلص',
      });
    }
    try {
      // D27 — بوابة كلمة المرور قبل لمس أي بيانات (نفس مسار
      // إعادة الإثبات في الـreplay).
      await this.verifyResetPassword(admin, dto.password, requestId, mode);
      // Bound preview: keepIds are INSIDE the actor-bound expiring
      // token and the plan is computed WITH them, so the executed
      // selection is exactly the previewed one; drift / another
      // actor / expiry refuses 409 before any deletion.
      const plan = await this.computeResetPlan({
        mode,
        ...(boundKeepIds === null ? {} : { keepIds: boundKeepIds }),
      });
      assertLegacyPreviewToken(
        'legacy.admin.reset',
        { mode, keepIds: boundKeepIds },
        this.resetPreviewState(plan),
        admin.id,
        dto.previewHash,
      );
      // Coverage-seed R2: fresh-backup gate BEFORE any deletion.
      const backupGate = await this.backupGateState();
      if (!backupGate.ok) {
        throw new ConflictException({
          code: 'RESET_BACKUP_REQUIRED',
          message: `لازم نسخة احتياطية ناجحة حديثة (خلال ${backupGate.maxAgeHours} ساعة) قبل المسح — آخر نسخة جاهزة: ${backupGate.latestReadyAt ?? 'لا يوجد'}`,
          backupGate,
        });
      }
      // Coverage-seed R4: freeze HTTP writes + scheduler for the
      // whole wipe/seed window (same gate as restore; reads stay).
      if (restoreWriteGateActive())
        throw new ConflictException({
          code: 'WRITE_GATE_ACTIVE',
          message: 'في استعادة/مسح شغال دلوقتي — استنى لما يخلص',
        });
      beginRestoreWriteGate();
      try {
        // WGF2 (GAP-2) — سجل البدء قبل أي حذف: التزام مستقل ينجو
        // حتى من قتل العملية منتصف المسح؛ القارئ اللاحق يربطه بسجل
        // الإتمام (أو غيابه) عبر requestId نفسه، فيُثبت أن مسحًا بدأ
        // وما إن اكتمل أم لا.
        await this.audit(admin, 'admin.reset_started', 'platform', null, null, {
          requestId,
          mode,
          deleted: plan.deleted,
          sparedMissing: plan.sparedMissing,
          keepIds: boundKeepIds,
        });
        // D19 + WGF2 (GAP-3) — مسارات الدلو تُجمع قبل الحذف (الصفوف
        // لا تزال موجودة)، لكن حذف الكائنات نفسه يأتي بعد تثبيت
        // معاملة قاعدة البيانات: فشل أو قتل قبل التثبيت لا يمس الدلو
        // أبدًا، فلا صفوف مشيرة إلى كائنات محذوفة.
        const storagePaths = await this.collectStoragePaths(plan);
        await testPause('BEFORE_TX');
        // D28 — المسح في معاملة واحدة: أي فشل يرجع كل شيء.
        try {
          await this.runDeleteTransaction(plan);
        } catch (e) {
          const reason =
            e instanceof Error ? e.message : 'database reset failed';
          await this.audit(
            admin,
            'admin.reset_failed',
            'platform',
            null,
            null,
            {
              requestId,
              mode,
              reason,
              storageDeleted: 0,
            },
          );
          const body = {
            reset: false,
            mode,
            error: reason,
            dbRolledBack: true,
            storage: {
              deleted: 0,
              failed: [],
              affectedPhotoPaths: storagePaths,
            },
          };
          // تعديل الدمج (D29): الفشل لا يُحفظ — إعادة المحاولة بنفس
          // المفتاح تعيد التنفيذ بدل إعادة 500 المخزنة.
          throw new HttpException(body, HttpStatus.INTERNAL_SERVER_ERROR);
        }
        // WGF2 (GAP-2) — نقطة تفتيش التثبيت: الحذف تم فعلًا؛ سجل
        // مستقل قبل البذرة والتخزين، فالقتل بعده يترك أثرًا يثبت
        // المسح حتى لو لم يصل سجل الإتمام أبدًا.
        await this.audit(admin, 'admin.reset_deleted', 'platform', null, null, {
          requestId,
          mode,
          deleted: plan.deleted,
        });
        await testPause('BEFORE_STORAGE');
        // WGF2 (GAP-3) — حذف التخزين بعد التثبيت: فشله لا يلغي مسحًا
        // مثبتًا؛ الصفوف ذهبت فلا مرجع معلّق — والكائنات الباقية
        // يتيمة غير مرئية للمستخدم، ومساراتها الفاشلة تُسجَّل في صف
        // تدقيق الإتمام (سجل معلقات دائم) ليُسوَّى لاحقًا.
        let storageReport: {
          deleted: number;
          failed: { path: string; reason: string }[];
        };
        try {
          storageReport = await this.uploads.removeObjects(storagePaths);
        } catch (e) {
          // R4-D502: raw cause to the server log only; the body
          // carries the Arabic diagnostic below.
          this.logger.error(
            `Storage delete after reset threw: ${redactLogString(e instanceof Error ? e.message : String(e))}`,
          );
          storageReport = {
            deleted: 0,
            failed: storagePaths.map((p) => ({
              path: p,
              reason: arabicDiagnosticError('حذف ملف من التخزين'),
            })),
          };
        }
        if (storageReport.failed.length > 0) {
          this.logger.error(
            `Storage delete after reset left ${storageReport.failed.length} object(s): ${redactLogString(storageReport.failed.map((f) => f.path).join(', '))}`,
          );
        }
        // D20 + D25 — البذرة بعد تثبيت المسح، في وضع demo فقط،
        // idempotent لكل قسم (WGF2): فشلها أو قتلها منتصفها يترك
        // حالة غير مكتملة مسجَّلة، قابلة للاسترداد الآمن عبر
        // POST /admin/seed-demo — لا يرجع المسح.
        let seeded: Record<string, unknown> | null = null;
        let seedError: string | null = null;
        if (mode === 'demo') {
          await testPause('BEFORE_SEED');
          try {
            seeded = await this.demoSeed(admin, true);
          } catch (e) {
            const seedErrorRaw =
              e instanceof Error ? e.message : 'demo seed failed';
            this.logger.error(
              `Demo seed after reset failed: ${redactLogString(seedErrorRaw)}`,
            );
            seedError = arabicDiagnosticError(
              'بذر البيانات التجريبية بعد إعادة التعيين',
            );
          }
        }
        const body = {
          reset: true,
          mode,
          deleted: plan.deleted,
          spared: {
            users: plan.sparedUsers.map((u) => u.fullName),
            vendors: plan.sparedVendors.map((v) => v.nameAr),
            orders: plan.sparedOrders,
            bookings: plan.sparedBookings,
          },
          sparedMissing: plan.sparedMissing,
          storage: storageReport,
          seeded,
          seedError,
          seedFallback:
            mode === 'demo'
              ? 'المسح أولًا ثم البذر على مرحلتين: الحذف يُثبَّت أولًا ثم يُعاد بذر كل قسم بأمان؛ لو توقفت العملية منتصف البذر تبقى حالة غير مكتملة مسجلة وتُستكمل من زر بذر البيانات التجريبية'
              : null,
        };
        await testPause('BEFORE_AUDIT');
        await this.audit(admin, 'admin.reset', 'platform', null, null, {
          requestId,
          mode,
          deleted: plan.deleted,
          sparedUsers: plan.sparedUsers.map((u) => u.fullName),
          sparedVendors: plan.sparedVendors.map((v) => v.nameAr),
          sparedOrders: plan.sparedOrders,
          sparedBookings: plan.sparedBookings,
          sparedMissing: plan.sparedMissing,
          storageDeleted: storageReport.deleted,
          storageFailed: storageReport.failed.length,
          storageFailedPaths: storageReport.failed.map((f) => f.path),
          seeded: seeded != null,
          seedError,
          keepIds: boundKeepIds,
          // Phase6 Team C: exact result for cross-instance replay.
          resultBody: body,
        });
        storeResetResult(requestId, HttpStatus.OK, body, binding);
        return body;
      } finally {
        endRestoreWriteGate();
      }
    } finally {
      resetFlight.running = false;
      await releasePlatformLock?.();
    }
  }

  /** حذف مجموعات الـ ids في معاملة واحدة، أبناء قبل آباء. */
  private async runDeleteTransaction(plan: ResetPlan): Promise<void> {
    const R = <T extends ObjectLiteral>(c: new (...a: never[]) => T) =>
      this.ds.getRepository<T>(c);
    await this.ds.transaction(async (tx) => {
      const del = async <T extends ObjectLiteral>(
        c: new (...a: never[]) => T,
        ids: string[],
      ) => {
        if (!ids.length) return;
        const repo = tx.getRepository<T>(c);
        for (let i = 0; i < ids.length; i += 500) {
          await repo.delete({ id: In(ids.slice(i, i + 500)) } as never);
        }
      };
      // Coverage-seed R3: extra money/personal families first
      // (children before parents in plan order is not guaranteed,
      // so delete in reverse family order and rely on plain-id
      // columns; lockout counters key on keyHash).
      const extraCls: Record<string, new (...a: never[]) => ObjectLiteral> = {
        commissionStatements: CommissionStatement,
        settlementLines: SettlementLine,
        employeeCommissionPayments: EmployeeCommissionPayment,
        employeeCommissionRates: EmployeeCommissionRate,
        deliveryCompanies: DeliveryCompany,
        deliveryCompanyRateHistory: DeliveryCompanyRateHistory,
        deliveryCompanyPayments: DeliveryCompanyPayment,
        platformCosts: PlatformCost,
        budgets: Budget,
        recurringExpenseRules: RecurringExpenseRule,
        recurringExpenseGenerations: RecurringExpenseGeneration,
        budgetAlerts: BudgetAlert,
        recurringReminderAlerts: RecurringReminderAlert,
        receivableAlerts: ReceivableAlert,
        pointsLedger: PointsLedgerEntry,
        cardGatewayCheckoutSessions: CardGatewayCheckoutSession,
        cardGatewayWebhookEvents: CardGatewayWebhookEvent,
        cardGatewayRefunds: CardGatewayRefund,
        cardGatewayDisputes: CardGatewayDispute,
        recurringOrders: RecurringOrder,
        recurringOrderDrafts: RecurringOrderDraft,
        bookingWaitlist: BookingWaitlist,
        orderMessages: OrderMessage,
        favorites: Favorite,
        stockWatchers: StockWatcher,
        vendorTeamInvitations: VendorTeamInvitation,
        phoneClaims: PhoneClaim,
        coupons: Coupon,
        contentTranslations: ContentTranslation,
        aiProductImageVariants: AiProductImageVariant,
        authSessions: AuthSession,
        authRefreshTokens: AuthRefreshToken,
        logoutNonces: LogoutNonce,
        authLockoutCounters: AuthLockoutCounter,
        partialOffers: PartialOffer,
        expenseCategories: ExpenseCategory,
        vendorTermsHistory: VendorTermsHistory,
      };
      for (const fam of [...(plan.extraDeleted ?? [])].reverse()) {
        const cls = extraCls[fam.family];
        if (!cls || !fam.ids.length) continue;
        const key = fam.family === 'authLockoutCounters' ? 'keyHash' : 'id';
        const repo = tx.getRepository(cls);
        for (let i = 0; i < fam.ids.length; i += 500)
          await repo.delete({ [key]: In(fam.ids.slice(i, i + 500)) });
      }
      // مستقلة أولًا (لا مفاتيح أجنبية إليها من المحذوفات).
      await del(Notification, plan.deletedNotificationIds);
      await del(PushSubscription, plan.deletedPushIds);
      await del(CompanyTask, plan.deletedTaskIds);
      await del(Report, plan.deletedReportIds);
      await del(OtpCode, plan.deletedOtpIds);
      await del(PlanPriceHistory, plan.deletedPlanHistoryIds);
      await del(NewsItem, plan.deletedNewsIds);
      await del(Banner, plan.deletedBannerIds);
      // أبناء الطلبات/الحجوزات.
      await del(OrderItem, plan.deletedOrderItemIds);
      await del(OrderStatusHistory, plan.deletedOrderHistoryIds);
      await del(PaymentConfirmation, plan.deletedPaymentConfirmationIds);
      await del(PaymentReceipt, plan.deletedReceiptIds);
      // R4-D409 — مطالبات مرجع الدفع لأصحاب محذوفين تتمسح معاهم،
      // وإلا حجزت المرجع للأبد بعد مسح إيصالاته.
      if (plan.deletedUserIds.length) {
        await tx
          .getRepository(PaymentReferenceClaim)
          .delete({ ownerId: In(plan.deletedUserIds) });
      }
      await del(RefundRequest, plan.deletedRefundIds);
      await del(Delivery, plan.deletedDeliveryIds);
      await del(Order, plan.deletedOrderIds);
      await del(Booking, plan.deletedBookingIds);
      // WGF2 — نقطة حقن قتل داخل المعاملة (اختبار فقط).
      await testPause('IN_TX');
      // أبناء الأنشطة/المستخدمين.
      await del(Review, plan.deletedReviewIds);
      await del(SubscriptionPaymentReceipt, plan.deletedSubReceiptIds);
      await del(SubscriptionPayment, plan.deletedSubPaymentIds);
      await del(Subscription, plan.deletedSubscriptionIds);
      await del(WalletLedgerEntry, plan.deletedWalletIds);
      await del(Address, plan.deletedAddressIds);
      await del(JobApplication, plan.deletedApplicationIds);
      await del(Job, plan.deletedJobIds);
      await del(SeekerProfile, plan.deletedSeekerIds);
      await del(ServiceRequestQuote, plan.deletedQuoteIds);
      await del(ServiceRequest, plan.deletedServiceRequestIds);
      await del(TicketReply, plan.deletedTicketReplyIds);
      await del(TicketInternalNote, plan.deletedTicketNoteIds);
      await del(SupportTicket, plan.deletedTicketIds);
      await del(ViewingRequest, plan.deletedViewingRequestIds);
      await del(ViewingHours, plan.deletedViewingHourIds);
      await del(HallPricing, plan.deletedHallPricingIds);
      await del(VendorTeamMember, plan.deletedTeamMemberIds);
      await del(VerificationDocument, plan.deletedVerificationDocIds);
      await del(VendorVerification, plan.deletedVerificationIds);
      await del(VendorViolation, plan.deletedViolationIds);
      await del(EmployeeActivity, plan.deletedEmployeeActivityIds);
      await del(Employee, plan.deletedEmployeeIds);
      await del(Settlement, plan.deletedSettlementIds);
      await del(AdPayment, plan.deletedAdPaymentIds);
      await del(AdCampaign, plan.deletedAdIds);
      await del(Product, plan.deletedProductIds);
      await del(BookableResource, plan.deletedResourceIds);
      await del(Courier, plan.deletedCourierIds);
      await del(Vendor, plan.deletedVendorIds);
      // مستخدم مستثنًى يشير scopeVendorId إلى نشاط محذوف (مثلًا
      // المالك بعد حذف نشاط «الإعلانات المبوبة» في factory): يُفرَّغ
      // الإشارة قبل حذف المستخدمين حتى لا يبقى معلّقًا (D2).
      const sparedUserIds = plan.sparedUsers.map((u) => u.id);
      if (sparedUserIds.length && plan.deletedVendorIds.length) {
        await tx
          .getRepository(User)
          .update(
            { id: In(sparedUserIds), scopeVendorId: In(plan.deletedVendorIds) },
            { scopeVendorId: null },
          );
      }
      await del(User, plan.deletedUserIds);
      // Factory = clean platform: owner-created/test categories
      // (e.g. «اختبار قسم جديد» cat-*) are not core structure and
      // must not survive the wipe. Core 19 slugs stay; a category
      // still holding a spared vendor is kept (keepIds wins).
      if (plan.mode === 'factory') {
        const coreSlugs = new Set(CATEGORIES_19.map(([slug]) => slug));
        const remainingVendorCatIds = new Set(
          (await tx.getRepository(Vendor).find()).map((v) => v.categoryId),
        );
        const extraCats = (await tx.getRepository(Category).find()).filter(
          (c) => !coreSlugs.has(c.slug) && !remainingVendorCatIds.has(c.id),
        );
        for (const c of extraCats)
          await tx.getRepository(Category).delete({ id: c.id });
        // Leftover test delivery zones («اختبار منطقة جديدة» live
        // 2026-12-12) are not core structure either.
        const testZones = (await tx.getRepository(DeliveryFee).find()).filter(
          (z) => (z.placeName ?? '').trim().startsWith('اختبار'),
        );
        for (const z of testZones)
          await tx.getRepository(DeliveryFee).delete({ id: z.id });
      }
      // تقييمات الأنشطة المستثناة: إن حُذف تقييم لمستخدم محذوف على
      // نشاط مستثنًى، أعد حساب المتوسط من الباقي فقط (إن وُجد باقٍ؛
      // وإلا يُترك العرض كما هو — البذرة نفسها تعرض متوسطًا بعدد 0).
      void R;
      const sparedVendorIds = plan.sparedVendors.map((v) => v.id);
      for (const vid of sparedVendorIds) {
        const remaining = await tx
          .getRepository(Review)
          .find({ where: { vendorId: vid } });
        if (remaining.length) {
          const avg =
            remaining.reduce((s, r) => s + Number(r.stars ?? 0), 0) /
            remaining.length;
          await tx.getRepository(Vendor).update(
            { id: vid },
            {
              ratingAvg: Math.round(avg * 10) / 10,
              ratingCount: remaining.length,
            },
          );
        }
      }
    });
  }

  /** D19 — اجمع مسارات الدلو للصفوف المحذوفة: روابط الصور في
   *  الإيصالات/المنتجات/الأنشطة/الإعلانات + سرد كل بادئة وحذف
   *  كائنات المستخدمين المحذوفين (المقطع `<kind>/<userId>/`). */
  private async collectStoragePaths(plan: ResetPlan): Promise<string[]> {
    const paths = new Set<string>();
    const R = <T extends ObjectLiteral>(c: new (...a: never[]) => T) =>
      this.ds.getRepository<T>(c);
    const deletedReceipts = await R(PaymentReceipt).find({
      where: {
        id: In(
          plan.deletedReceiptIds.length
            ? plan.deletedReceiptIds
            : ['00000000-0000-0000-0000-000000000000'],
        ),
      },
    });
    for (const r of deletedReceipts) {
      const p = extractStoragePath(r.receiptPhotoUrl);
      if (p) paths.add(p);
    }
    const deletedProducts = await R(Product).find({
      where: {
        id: In(
          plan.deletedProductIds.length
            ? plan.deletedProductIds
            : ['00000000-0000-0000-0000-000000000000'],
        ),
      },
    });
    for (const p of deletedProducts) {
      const path = extractStoragePath(p.imageUrl);
      if (path) paths.add(path);
    }
    const deletedVendors = await R(Vendor).find({
      where: {
        id: In(
          plan.deletedVendorIds.length
            ? plan.deletedVendorIds
            : ['00000000-0000-0000-0000-000000000000'],
        ),
      },
    });
    for (const v of deletedVendors) {
      const path = extractStoragePath(v.imageUrl);
      if (path) paths.add(path);
    }
    const deletedAds = await R(AdCampaign).find({
      where: {
        id: In(
          plan.deletedAdIds.length
            ? plan.deletedAdIds
            : ['00000000-0000-0000-0000-000000000000'],
        ),
      },
    });
    for (const a of deletedAds) {
      const path = extractStoragePath(a.imageUrl);
      if (path) paths.add(path);
    }
    // Blocker-documents: a deleted verification document's private
    // object must not survive the wipe even when the uploader (e.g.
    // an admin) is not among the deleted users — row-derived path,
    // on top of the document/ prefix listing below.
    const deletedDocs = await R(VerificationDocument).find({
      where: {
        id: In(
          plan.deletedVerificationDocIds.length
            ? plan.deletedVerificationDocIds
            : ['00000000-0000-0000-0000-000000000000'],
        ),
      },
    });
    for (const d of deletedDocs) {
      const path = extractStoragePath(d.fileUrl);
      if (path) paths.add(path);
    }
    // سرد البادئات: كائن مستخدم محذوف يُحذف حتى بلا رابط محفوظ.
    // (WGF2 GAP-3: تُجمع المسارات هنا فقط؛ حذفها في reset() يأتي
    // بعد تثبيت معاملة قاعدة البيانات، ففشل الدلو لا يلغي مسحًا
    // مثبتًا ولا يترك صفوفًا مشيرة إلى كائنات محذوفة — والمسارات
    // الفاشلة تُسجَّل في صف تدقيق الإتمام.)
    if (!this.uploads.configured()) {
      this.logger.warn(
        'Photo storage is not configured — bucket listing skipped; row-derived paths (if any) will be recorded as failed storage deletes after the reset (WGF2 GAP-3), not abort it.',
      );
      return [...paths];
    }
    const deletedUserIdSet = new Set(plan.deletedUserIds);
    for (const prefix of STORAGE_KIND_PREFIXES) {
      let listed: string[] = [];
      try {
        listed = await this.uploads.listObjects(prefix);
      } catch (e) {
        this.logger.error(
          `Bucket list failed for prefix ${prefix}: ${redactLogString(e instanceof Error ? e.message : e)}`,
        );
        continue;
      }
      for (const full of listed) {
        const seg = full.split('/');
        if (seg.length >= 2 && deletedUserIdSet.has(seg[1])) paths.add(full);
      }
    }
    return [...paths];
  }

  // ---------- حذف كائن تخزين واحد (D19) ----------
  /** Bound preview (explicit admin.storage preparation, or the
   *  owner): the object's live state — bucket copies with
   *  size/etag/mimetype/lastModified where available — fingerprinted
   *  in an actor-bound expiring token for the execute call. */
  async previewStorageObject(path: string, admin: AuthedUser) {
    await assertExplicitPrepare(this.ds, admin, 'admin.storage');
    const clean = (path ?? '').trim().replace(/^\/+/, '');
    if (!clean || clean.includes('..')) {
      throw new BadRequestException('مسار التخزين غير صحيح');
    }
    const state = await this.storageObjectState(clean);
    return {
      path: clean,
      exists: state.exists,
      entries: state.entries,
      previewHash: issueLegacyPreviewToken(
        'legacy.admin.storage_delete',
        { path: clean },
        state,
        admin.id,
      ),
      confirmPhrases: [...LEGACY_DESTRUCTIVE_PHRASES],
    };
  }

  async deleteStorageObject(
    path: string,
    admin: AuthedUser,
    confirm?: { confirmText?: unknown; previewHash?: unknown },
  ) {
    // P0: owner-only execution (granted admin.storage/'*' refused),
    // fresh step-up proof, typed phrase, actor-bound expiring
    // preview token re-verified UNDER the platform destructive lock
    // (no race with reset/user/vendor delete or a registry
    // mutation), and a fail-closed pre-audit BEFORE the delete.
    // Still legacy: not enabled through the Action Registry.
    await assertDestructiveOwnerOnly(this.ds, admin);
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null);
    assertLegacyTypedPhrase(confirm?.confirmText);
    const clean = (path ?? '').trim().replace(/^\/+/, '');
    if (!clean || clean.includes('..')) {
      throw new BadRequestException('مسار التخزين غير صحيح');
    }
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
          'في عملية مسح أو إعادة ضبط شغالة دلوقتي — استنى لما تخلص قبل ما تمسح الملف',
      });
    }
    try {
      const state = await this.storageObjectState(clean);
      assertLegacyPreviewToken(
        'legacy.admin.storage_delete',
        { path: clean },
        state,
        admin.id,
        confirm?.previewHash,
      );
      await this.audit(
        admin,
        'admin.storage_delete_started',
        'storage_object',
        null,
        clean,
        { path: clean, entries: state.entries },
      );
      await this.uploads.removeObject(clean);
      await this.audit(
        admin,
        'admin.storage_deleted',
        'storage_object',
        null,
        clean,
        { path: clean },
      );
      return { deleted: true, path: clean };
    } finally {
      await releasePlatformLock?.();
    }
  }

  // ---------- حذف مهمة شركة (D21-B7، D1 #9) ----------
  async deleteCompanyTask(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'company_tasks.delete');
    if (!UUID_RE.test(id))
      throw new NotFoundException('مهمة الشركة غير موجودة');
    const t = await this.ds
      .getRepository(CompanyTask)
      .findOne({ where: { id } });
    if (!t) throw new NotFoundException('مهمة الشركة غير موجودة');
    await this.ds.getRepository(CompanyTask).remove(t);
    await this.audit(
      admin,
      'company_task.deleted',
      'company_task',
      id,
      t.titleAr,
      { titleAr: t.titleAr },
    );
    return { deleted: true, taskId: id };
  }

  // ---------- حذف بلاغ مستخدم (D21-B7، D1 #10) ----------
  async deleteUserReport(id: string, admin: AuthedUser) {
    await this.assertOwner(admin, 'user_reports.delete');
    if (!UUID_RE.test(id))
      throw new NotFoundException('بلاغ المستخدم غير موجود');
    const r = await this.ds.getRepository(Report).findOne({ where: { id } });
    if (!r) throw new NotFoundException('بلاغ المستخدم غير موجود');
    await this.ds.getRepository(Report).remove(r);
    await this.audit(admin, 'user_report.deleted', 'user_report', id, r.no, {
      no: r.no,
      kind: r.kind,
    });
    return { deleted: true, reportId: id };
  }

  // ---------- بذرة الديمو (D20) ----------
  /** تاريخ القاهرة بعد n يوم بصيغة YYYY-MM-DD (حجوزات الديمو
   *  دائمًا الغد — لا حجز في الماضي أبدًا). */
  private cairoDatePlus(days: number): string {
    const d = new Date(Date.now() + days * 86400000);
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  }

  /** عميل ديمو جديد مفعّل (D20): هاتف من النطاق المحجوز مع فحص
   *  تصادم، اسم رباعي (حجوزات الأطباء تشترط الاسم الرباعي)،
   *  كلمة مرور عشوائية لا تُسجَّل في أي مكان. */
  private async createDemoCustomer(): Promise<AuthedUser> {
    const users = this.ds.getRepository(User);
    for (let n = DEMO_PHONE_FIRST; n <= DEMO_PHONE_LAST; n++) {
      const phone = demoPhone(n);
      const taken = await users.findOne({ where: { phone } });
      if (taken) continue;
      const saved = await users.save(
        users.create({
          phone,
          fullName: 'عميل تجريبي ديرب نجم',
          passwordHash: await bcrypt.hash(randomUUID(), 10),
          role: 'customer',
          status: 'active',
          phoneVerified: true,
          emailVerified: true,
          // Role-audit fix round (F27): demo-seed customers are
          // platform-created (owner-vouched), never code-activated.
          activationMethod: 'manual',
          isDemo: true,
        }),
      );
      return { id: saved.id, sub: saved.id, role: 'customer', phone };
    }
    throw new Error(
      'Demo phone range exhausted (01500000001–01500000099) — free the range or widen it',
    );
  }

  /** إنشاء نشاط ديمو معتمد مع شروط اشتراك (عبر createVendorByOwner
   *  الحقيقية). عند إعادة التشغيل بلا مسح، الاسم المكرر يُعاد
   *  بمحاولة بلاحقة رقمية (حارس التوأم يرفض الاسم نفسه في القسم). */
  private async createDemoVendor(
    admin: AuthedUser,
    categoryId: string,
    baseName: string,
  ) {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const nameAr = attempt === 0 ? baseName : `${baseName} ${attempt + 1}`;
      try {
        const v = await this.catalog.createVendorByOwner(admin, {
          ownerId: admin.id,
          nameAr,
          categoryId,
          city: 'ديرب نجم',
          area: 'وسط البلد',
        } as never);
        return v as { id: string; nameAr: string };
      } catch (e) {
        lastErr = e;
        if (
          e instanceof ConflictException &&
          /نشاط آخر معتمد بالاسم نفسه/.test(e.message)
        )
          continue;
        throw e;
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new Error('Could not create demo vendor');
  }

  /** WGF2 (GAP-1) — كنس يتامى الديمو: مستخدم في النطاق المحجوز
   *  (01500000001–01500000099، مولَّد بـ demoPhone) بلا أي طلب أو
   *  حجز هو بقايا قسم فشل بعد إنشاء عميله وقبل معاملته — يُحذف
   *  (مع محفظته وإشعاراته) في معاملة واحدة قبل حلقة الأقسام، حتى
   *  لا يتسرب عميل زائد عند إعادة البذر. النطاق محجوز للبذرة
   *  (createDemoCustomer يفحص التصادم فيه) فلا حساب حقيقي
   *  يُفترض فيه؛ وعميل مكتمل القسم له طلب/حجز فلا يُمس أبدًا. */
  private async clearOrphanDemoCustomers(): Promise<number> {
    const demoPhones: string[] = [];
    for (let n = DEMO_PHONE_FIRST; n <= DEMO_PHONE_LAST; n++)
      demoPhones.push(demoPhone(n));
    const orphans = await this.ds.query<{ id: string }[]>(
      `SELECT id FROM users WHERE phone = ANY($1) AND "isDemo" = true
       AND NOT EXISTS (SELECT 1 FROM orders WHERE "userId"::text = users.id::text)
       AND NOT EXISTS (SELECT 1 FROM bookings WHERE "userId"::text = users.id::text)`,
      [demoPhones],
    );
    if (!orphans.length) return 0;
    const ids = orphans.map((o) => o.id);
    await this.ds.transaction(async (tx) => {
      await tx.getRepository(WalletLedgerEntry).delete({ userId: In(ids) });
      await tx.getRepository(Notification).delete({ userId: In(ids) });
      await tx.getRepository(User).delete({ id: In(ids) });
    });
    return ids.length;
  }

  /** WGF2 (GAP-1) — تنظيف قسم ديمو واحد قبل إعادة إنشائه، في
   *  معاملة واحدة: إن وُجد نشاط القسم (بالاسم الدقيق في قسمه)
   *  حُذف هو وكل ما أنشأته البذرة له — طلبات/حجوزات (+ إيصالاتها
   *  وتأكيداتها وتوصيلاتها)، منتجات/موارد، وظائف، إعلانات
   *  (+ مدفوعاتها)، اشتراكات، وإشعاراتها — ثم عميل القسم إن لم
   *  يبقَ له أي طلب/حجز. أقسام بلا نشاط تُمسح بعناوينها الثابتة
   *  (خبر/إعلان مبوب). قتل منتصف التنظيف يرجع المعاملة فيُعاد
   *  التنظيف في المحاولة التالية؛ فإعادة البذر تتقارب دائمًا إلى
   *  خط الأساس نفسه. صفوف التدقيق append-only فلا تُمس أبدًا.
   *  الاسم بعد إعادة التشغيل: شفاء الإقلاع (cleanTrialWording،
   *  main.ts) يجرد «تجريبي» من كل اسم نشاط عند كل boot، فنشاط
   *  بُذر قبل إعادة التشغيل يجيب باسمه المجرد («ملعب تجريبي —
   *  ديرب نجم» → «ملعب — ديرب نجم») — يُطابَق أي الصيغتين؛
   *  والصيغة المجردة تُطابَق فقط على صف مملوك للمالك (أنشطة
   *  الديمو مملوكة له دائمًا) حتى لا يُخلَط نشاط تاجر حقيقي
   *  يحمل الاسم نفسه ببقايا الديمو. */
  private async clearDemoSection(
    section: DemoSection,
    categoryId: string,
    ownerId: string,
  ): Promise<boolean> {
    // أخبار: بلا نشاط — تُمسح بعناوينها الثابتة.
    if (section.kind === 'news') {
      const titles = (section.news ?? []).map((n) => n.title);
      if (!titles.length) return false;
      const gone = await this.ds
        .getRepository(NewsItem)
        .delete({ title: In(titles), isDemo: true });
      return (gone.affected ?? 0) > 0;
    }
    // إعلان مبوب بلا نشاط: يُمسح بعنوانه الثابت (+ مدفوعته وإشعاره).
    if (section.kind === 'listing' && !section.vendorName) {
      const title = section.listing?.titleAr;
      if (!title) return false;
      let cleared = false;
      await this.ds.transaction(async (tx) => {
        const ads = await tx.getRepository(AdCampaign).find({
          where: {
            titleAr: title,
            isDemo: true,
            createdById: ownerId,
          } as never,
        });
        if (!ads.length) return;
        const adIds = ads.map((a) => a.id);
        await tx.getRepository(AdPayment).delete({ adId: In(adIds) });
        await tx.query(
          `DELETE FROM notifications WHERE data ->> 'adId' = ANY($1)`,
          [adIds],
        );
        const creatorIds = [
          ...new Set(ads.map((a) => a.createdById).filter(Boolean)),
        ] as string[];
        await tx.getRepository(AdCampaign).delete({ id: In(adIds) });
        if (creatorIds.length) {
          await tx
            .getRepository(PaymentReferenceClaim)
            .delete({ ownerId: In(creatorIds), kind: 'ad' });
        }
        cleared = true;
      });
      return cleared;
    }
    if (!section.vendorName) return false;
    const vendorRepo = this.ds.getRepository(Vendor);
    // Coverage-seed P0: ONLY an explicitly demo-flagged vendor owned
    // by the platform owner may be cleared — name alone never
    // identifies demo data (a real vendor may share the name).
    let vendor = await vendorRepo.findOne({
      where: { nameAr: section.vendorName, categoryId, ownerId, isDemo: true },
    });
    if (!vendor) {
      // الاسم المجرد بعد شفاء الإقلاع (انظر التعليق أعلاه).
      const cleaned = this.catalog.cleanTrialText(section.vendorName);
      if (
        typeof cleaned === 'string' &&
        cleaned &&
        cleaned !== section.vendorName
      ) {
        vendor = await vendorRepo.findOne({
          where: { nameAr: cleaned, categoryId, ownerId, isDemo: true },
        });
      }
    }
    if (!vendor) return false;
    const vendorId = vendor.id;
    await this.ds.transaction(async (tx) => {
      const delIn = async <T extends ObjectLiteral>(
        c: new (...a: never[]) => T,
        key: string,
        ids: string[],
      ) => {
        if (!ids.length) return;
        await tx.getRepository<T>(c).delete({ [key]: In(ids) } as never);
      };
      const resIds = (
        await tx.getRepository(BookableResource).find({ where: { vendorId } })
      ).map((r) => r.id);
      const orders = await tx
        .getRepository(Order)
        .find({ where: { vendorId } });
      const orderIds = orders.map((o) => o.id);
      const bookingRows = await tx.getRepository(Booking).find({
        where: [
          { vendorId },
          ...(resIds.length ? [{ resourceId: In(resIds) }] : []),
        ],
      });
      const bookingIds = bookingRows.map((b) => b.id);
      const jobIds = (
        await tx.getRepository(Job).find({ where: { vendorId } })
      ).map((j) => j.id);
      const adIds = (
        await tx.getRepository(AdCampaign).find({ where: { vendorId } })
      ).map((a) => a.id);
      const customerIds = [
        ...new Set(
          [
            ...orders.map((o) => o.userId),
            ...bookingRows.map((b) => b.userId),
          ].filter((x): x is string => !!x),
        ),
      ];
      const demoCustomerIds = customerIds.length
        ? (
            await tx
              .getRepository(User)
              .find({ where: { id: In(customerIds), isDemo: true } })
          ).map((u) => u.id)
        : [];
      // الإشعارات أولًا (لعملاء الديمو فقط أو مشيرة إلى صفوف القسم).
      if (demoCustomerIds.length)
        await tx
          .getRepository(Notification)
          .delete({ userId: In(demoCustomerIds) });
      await tx.query(
        `DELETE FROM notifications WHERE data ->> 'vendorId' = $1`,
        [vendorId],
      );
      if (orderIds.length)
        await tx.query(
          `DELETE FROM notifications WHERE data ->> 'orderId' = ANY($1)`,
          [orderIds],
        );
      if (bookingIds.length)
        await tx.query(
          `DELETE FROM notifications WHERE data ->> 'bookingId' = ANY($1)`,
          [bookingIds],
        );
      if (jobIds.length)
        await tx.query(
          `DELETE FROM notifications WHERE data ->> 'jobId' = ANY($1)`,
          [jobIds],
        );
      if (adIds.length)
        await tx.query(
          `DELETE FROM notifications WHERE data ->> 'adId' = ANY($1)`,
          [adIds],
        );
      // أبناء الطلبات/الحجوزات، ثم الطلبات/الحجوزات نفسها.
      await delIn(PaymentReceipt, 'orderId', orderIds);
      await delIn(PaymentReceipt, 'bookingId', bookingIds);
      await delIn(PaymentReceipt, 'adId', adIds);
      await delIn(PaymentReceipt, 'vendorId', [vendorId]);
      await delIn(PaymentConfirmation, 'orderId', orderIds);
      await delIn(OrderStatusHistory, 'orderId', orderIds);
      await delIn(Delivery, 'orderId', orderIds);
      await delIn(OrderItem, 'orderId', orderIds);
      await delIn(RefundRequest, 'orderId', orderIds);
      await delIn(RefundRequest, 'bookingId', bookingIds);
      await delIn(Order, 'id', orderIds);
      await delIn(Booking, 'id', bookingIds);
      // أبناء النشاط.
      await delIn(JobApplication, 'jobId', jobIds);
      await delIn(Job, 'id', jobIds);
      await delIn(AdPayment, 'adId', adIds);
      await delIn(AdCampaign, 'id', adIds);
      await delIn(SubscriptionPaymentReceipt, 'vendorId', [vendorId]);
      // R4-D409 — مطالبات مراجع قسم الديمو (عملاؤه وصاحب نشاطه).
      await delIn(PaymentReferenceClaim, 'ownerId', [
        ...demoCustomerIds,
        ownerId,
      ]);
      await delIn(SubscriptionPayment, 'vendorId', [vendorId]);
      await delIn(Subscription, 'vendorId', [vendorId]);
      await delIn(Review, 'vendorId', [vendorId]);
      await delIn(HallPricing, 'resourceId', resIds);
      await delIn(ViewingRequest, 'vendorId', [vendorId]);
      await delIn(ViewingHours, 'vendorId', [vendorId]);
      await delIn(VendorTeamMember, 'vendorId', [vendorId]);
      await delIn(VerificationDocument, 'vendorId', [vendorId]);
      await delIn(VendorVerification, 'vendorId', [vendorId]);
      await delIn(VendorViolation, 'vendorId', [vendorId]);
      await delIn(Product, 'vendorId', [vendorId]);
      await delIn(BookableResource, 'vendorId', [vendorId]);
      // عميل القسم: يُحذف إن لم يبقَ له أي طلب/حجز (عميل الديمو
      // يُنشأ لكل قسم وحده، فهذا فحص أمان لا افتراض).
      for (const uid of customerIds) {
        // Coverage-seed P0: a real customer who ordered from a demo
        // vendor keeps account + wallet + notifications. Only
        // demo-flagged customers are removed.
        const cust = await tx
          .getRepository(User)
          .findOne({ where: { id: uid } });
        if (!cust?.isDemo) continue;
        const hasOrder = await tx
          .getRepository(Order)
          .count({ where: { userId: uid } });
        if (hasOrder) continue;
        const hasBooking = await tx
          .getRepository(Booking)
          .count({ where: { userId: uid } });
        if (hasBooking) continue;
        await tx.getRepository(WalletLedgerEntry).delete({ userId: uid });
        await tx.getRepository(Notification).delete({ userId: uid });
        await tx.getRepository(User).delete({ id: uid });
      }
      await tx.getRepository(Vendor).delete({ id: vendorId });
    });
    return true;
  }

  /** بذرة الديمو (D20) — idempotent لكل قسم (WGF2 GAP-1): كل قسم
   *  يُنظَّف أولًا (clearDemoSection) ثم يُعاد إنشاؤه، فإعادة
   *  التشغيل فوق بذرة كاملة أو جزئية تتقارب إلى خط الأساس نفسه
   *  (16 نشاطًا / 16 منتجًا / 14 طلبًا / 12 حجزًا / 13 عميلًا)
   *  بدل تكرار الأقسام. تشغيل واحد فقط في العملية (409 إن كان
   *  آخر جاريًا) لأن بذرتين متزامنتين قد تمسح إحداهما أقسام
   *  الأخرى المنشأة للتو. */
  async demoSeed(admin: AuthedUser, platformLockHeld = false) {
    // Coverage-seed P0: demo seed deletes+recreates data — Platform Owner personally, never a delegated grant.
    await assertDestructiveOwnerOnly(this.ds, admin);
    // Tier-1 step-up (auth/stepup-coverage): standalone seed-demo
    // creates approved vendors + payment details through tier-1
    // paths; the reset flow reaches here only after its tier-2
    // password proof stamped this session (verifyPasswordForReset).
    await assertStepUpFor(this.ds, admin.id, admin.sid ?? null);
    if (demoSeedRunning) {
      // Dynamic-API audit P2-12: say how long it has been running
      // so a stuck-looking 409 is diagnosable, not a mystery.
      const mins = Math.max(
        0,
        Math.round((Date.now() - demoSeedStartedAt) / 60000),
      );
      throw new ConflictException(
        `في بذر تجريبي شغال دلوقتي من ${mins} دقيقة — استنى لما يخلص`,
      );
    }
    // Phase6 Team C: standalone seed takes the same cross-instance
    // destructive lock as reset/user-delete; the reset flow already
    // holds it and passes platformLockHeld.
    demoSeedRunning = true;
    demoSeedStartedAt = Date.now();
    const releasePlatformLock = platformLockHeld
      ? undefined
      : await tryPlatformDestructiveLock(this.ds).catch(() => {
          demoSeedRunning = false;
          throw new ConflictException(
            'تعذّر التأكد إن مفيش عملية شغالة على نسخة تانية — حاول مرة أخرى',
          );
        });
    if (releasePlatformLock === null) {
      demoSeedRunning = false;
      throw new ConflictException('في بذر تجريبي شغال دلوقتي — استنى لما يخلص');
    }
    const frozeHere = !restoreWriteGateActive();
    if (frozeHere) beginRestoreWriteGate();
    try {
      return await this.demoSeedInner(admin);
    } finally {
      if (frozeHere) endRestoreWriteGate();
      demoSeedRunning = false;
      await releasePlatformLock?.();
    }
  }

  private async demoSeedInner(admin: AuthedUser) {
    // WGF2 — بعد مسح factory لا يوجد نشاط «الإعلانات المبوبة»
    // (حذفه المسح) ولا boot/list أعاد إنشاءه بعد؛ قسم classifieds
    // يحتاجه (createAd يرفض بدونه) — الشفاء هنا يجعل seed-demo
    // مكتفيًا بذاته كمسار استرداد. لا-عملية إن وُجد أصلًا، ولا
    // يمس أي نشاط حقيقي (اسمان قديمان دقيقان فقط).
    await healMergedAdsActivity(this.ds, { force: true }).catch(
      () => undefined,
    );
    // WGF2 — كنس يتامى الديمو: عميل في النطاق المحجوز بلا أي
    // طلب/حجز هو بقايا قسم فشل بعد إنشاء عميله — يُحذف قبل الحلقة
    // حتى لا يتسرب عميل زائد عند إعادة البذر.
    await this.clearOrphanDemoCustomers();
    // Coverage-seed P0: flag every row this seed creates (snapshot
    // diff per section, so even a partial seed is flagged and the
    // next clear can identify it without touching real data).
    const demoTables = [
      'users',
      'vendors',
      'products',
      'bookable_resources',
      'orders',
      'bookings',
      'news_items',
      'ad_campaigns',
      'jobs',
    ] as const;
    const demoBefore = new Map<string, Set<string>>();
    const snapshotDemo = async () => {
      for (const t of demoTables) {
        const rows = await this.ds
          .query<{ id: string }[]>(`SELECT id FROM ${quoteIdent(t)}`)
          .catch((): { id: string }[] => []);
        demoBefore.set(t, new Set(rows.map((r) => r.id)));
      }
    };
    const flagDemoCreated = async () => {
      for (const t of demoTables) {
        const before = [...(demoBefore.get(t) ?? [])];
        if (t === 'users') {
          if (before.length)
            await this.ds
              .query(
                `UPDATE users SET "isDemo"=true WHERE id <> ALL($1::uuid[]) AND id <> $2`,
                [before, admin.id],
              )
              .catch(() => undefined);
        } else if (before.length) {
          await this.ds
            .query(
              `UPDATE ${quoteIdent(t)} SET "isDemo"=true WHERE id <> ALL($1::uuid[])`,
              [before],
            )
            .catch(() => undefined);
        } else {
          await this.ds
            .query(`UPDATE ${quoteIdent(t)} SET "isDemo"=true`)
            .catch(() => undefined);
        }
      }
      await snapshotDemo();
    };
    await snapshotDemo();
    const runId = Date.now().toString(36);
    let receiptSeq = 0;
    const receiptNo = () => `DEMO-${runId}-${++receiptSeq}`;
    const categories = await this.ds.getRepository(Category).find();
    const catBySlug = new Map(categories.map((c) => [c.slug, c.id]));
    const counts = {
      vendors: 0,
      products: 0,
      orders: 0,
      bookings: 0,
      customers: 0,
      jobs: 0,
      ads: 0,
      news: 0,
    };
    const bySection: Record<string, Record<string, unknown>> = {};
    const errors: { slug: string; error: string }[] = [];

    for (const section of DEMO_SECTIONS) {
      const entry: Record<string, unknown> = { kind: section.kind };
      try {
        const categoryId = catBySlug.get(section.slug);
        if (!categoryId)
          throw new Error(
            `Category '${section.slug}' not found in the database`,
          );
        // WGF2 (GAP-1) — تنظيف القسم قبل إعادة إنشائه: بذرة سابقة
        // (كاملة أو جزئية) تُزال أولًا، فلا تكرار ولا بقايا.
        await this.clearDemoSection(section, categoryId, admin.id);
        let vendor: { id: string; nameAr: string } | null = null;
        if (section.vendorName) {
          vendor = await this.createDemoVendor(
            admin,
            categoryId,
            section.vendorName,
          );
          counts.vendors++;
          entry.vendor = vendor.nameAr;
        }
        // تفاصيل الدفع للأنشطة التي تأخذ طلبات/حجوزات مدفوعة مسبقًا.
        const needsPayment =
          section.kind === 'order' ||
          section.kind === 'booking' ||
          section.kind === 'service_booking';
        if (vendor && needsPayment) {
          await this.catalog.updatePaymentDetails(vendor.id, admin, {
            paymentDetails: {
              wallets: { vodafone: DEMO_VODAFONE_NUMBER },
              walletNames: { vodafone: 'تاجر تجريبي' },
            },
            enabledPaymentMethods: ['vodafone_cash', 'cash_on_delivery'],
          } as never);
        }
        if (section.kind === 'order' && vendor) {
          const customer = await this.createDemoCustomer();
          counts.customers++;
          const createdProducts: { id: string }[] = [];
          for (const p of section.products ?? []) {
            // «ادفع الاشتراك الأول» (أحمد 2026-12-09): بذرة العرض
            // تُنشئ المنتجات نيابةً عن المالك — والمالك مستثنى من
            // البوابة أصلًا (P7: المالك ينشر لصالح التاجر) — فيُمرَّر
            // isAdmin=true صراحةً (النداء كان يمرّر admin.id كمتصل
            // بلا العلم فكانت البوابة تقفل منتجات العرض كلها).
            const prod = (await this.catalog.createProduct(
              vendor.id,
              admin.id,
              {
                nameAr: p.nameAr,
                description: `${p.nameAr} — منتج عرض تجريبي.`,
                categoryId,
                price: p.price,
                stock: 20,
                unit: 'piece', // unit codes are piece/kilo/liter/pack (catalog validator); Arabic 'قطعة' failed every order section
              },
              true,
            )) as { id: string };
            createdProducts.push({ id: prod.id });
            counts.products++;
          }
          const orderNumbers: string[] = [];
          // طلب أول يُترك بانتظار تأكيد الدفع.
          const orderA = (await this.commerce.createOrder(customer, {
            vendorId: vendor.id,
            items: [{ productId: createdProducts[0].id, quantity: 1 }],
            paymentMethod: 'vodafone_cash',
            deliveryType: 'pickup',
          } as never)) as { id: string; orderNumber: string };
          counts.orders++;
          orderNumbers.push(orderA.orderNumber);
          // طلب ثانٍ يُؤكَّد عبر المسار الحقيقي: إيصال ثم تأكيد التاجر.
          // جولة إصلاح تدقيق الأدوار (F17): الطلب المؤكد هنا طلب
          // توصيل (لا استلام) — داخل مدينة ديرب نجم فأجرته 15 (صف
          // «ديرب نجم» في جدول رسوم التوصيل)، فينشئ تأكيده مهمة
          // توصيل بأجرة 15 في المجمّع بدل مهمة استلام بأجرة 0 (طلب
          // الاستلام لا ينشئ مهمة أصلًا بعد إصلاح F17).
          const orderB = (await this.commerce.createOrder(customer, {
            vendorId: vendor.id,
            items: [
              {
                productId: createdProducts[createdProducts.length - 1].id,
                quantity: 1,
              },
            ],
            paymentMethod: 'vodafone_cash',
            deliveryType: 'delivery',
            place: 'ديرب نجم',
          } as never)) as { id: string; orderNumber: string };
          const freshB = await this.ds
            .getRepository(Order)
            .findOne({ where: { id: orderB.id } });
          await this.commerce.submitOrderReceipt(orderB.id, customer, {
            method: 'vodafone_cash',
            receiptNumber: receiptNo(),
            amount: Number(freshB?.total ?? 0),
          });
          await this.commerce.confirmPayment(orderB.id, admin);
          counts.orders++;
          orderNumbers.push(orderB.orderNumber);
          entry.orders = orderNumbers;
          entry.customerPhone = customer.phone;
        } else if (section.kind === 'booking' && vendor && section.resource) {
          const customer = await this.createDemoCustomer();
          counts.customers++;
          const resource = (await this.commerce.createResource(
            vendor.id,
            admin,
            {
              categoryId,
              type: section.resource.type,
              nameAr: section.resource.nameAr,
              pricePerUnit: section.resource.pricePerUnit,
              ...(section.resource.type === 'doctor'
                ? {
                    workingDays: [0, 1, 2, 3, 4, 5, 6],
                    workingHours: {
                      from: '09:00',
                      to: '17:00',
                      slotMinutes: 60,
                    },
                  }
                : {
                    workingHours: {
                      from: '09:00',
                      to: '23:00',
                      slotMinutes: 60,
                    },
                  }),
            },
          )) as { id: string };
          const date = this.cairoDatePlus(1);
          const bookingNumbers: string[] = [];
          const bookingA = (await this.commerce.createBooking(customer, {
            resourceId: resource.id,
            date,
            startTime: '10:00',
            hoursCount: 1,
            paymentMethod: 'vodafone_cash',
          } as never)) as { id: string; bookingNumber: string };
          counts.bookings++;
          bookingNumbers.push(bookingA.bookingNumber);
          // القاعة تُحجز باليوم كاملًا (حجز ثانٍ في اليوم نفسه يرفض
          // «already booked for this date») — الحجز الثاني بعد غد.
          const dateB =
            section.resource.type === 'hall' ? this.cairoDatePlus(2) : date;
          const bookingB = (await this.commerce.createBooking(customer, {
            resourceId: resource.id,
            date: dateB,
            startTime: '12:00',
            hoursCount: 1,
            paymentMethod: 'vodafone_cash',
          } as never)) as { id: string; bookingNumber: string };
          const freshB = await this.ds
            .getRepository(Booking)
            .findOne({ where: { id: bookingB.id } });
          await this.commerce.markBookingPaid(bookingB.id, customer, {
            receiptNumber: receiptNo(),
            amount: Number(freshB?.totalPrice ?? 0),
          });
          await this.commerce.confirmBookingReceipt(bookingB.id, admin);
          counts.bookings++;
          bookingNumbers.push(bookingB.bookingNumber);
          entry.bookings = bookingNumbers;
          entry.customerPhone = customer.phone;
        } else if (section.kind === 'service_booking' && vendor) {
          const customer = await this.createDemoCustomer();
          counts.customers++;
          // بذرة العرض نيابةً عن المالك (isAdmin=true — نفس استثناء P7
          // أعلاه: البوابة لا تسري على ما ينشئه المالك لصالح التاجر).
          const prod = (await this.catalog.createProduct(
            vendor.id,
            admin.id,
            {
              nameAr: section.products![0].nameAr,
              description: `${section.products![0].nameAr} — خدمة عرض تجريبية.`,
              categoryId,
              price: section.products![0].price,
              stock: 20,
              unit: 'piece',
              kind: 'service', // see unit-code note above ('خدمة' is not a unit code)
            } as never,
            true,
          )) as { id: string };
          counts.products++;
          const date = this.cairoDatePlus(1);
          const bookingNumbers: string[] = [];
          const sbA = (await this.commerce.createServiceBooking(customer, {
            vendorId: vendor.id,
            productId: prod.id,
            date,
            timeSlot: 'morning',
            paymentMethod: 'vodafone_cash',
          } as never)) as { id: string; bookingNumber: string };
          counts.bookings++;
          bookingNumbers.push(sbA.bookingNumber);
          const sbB = (await this.commerce.createServiceBooking(customer, {
            vendorId: vendor.id,
            productId: prod.id,
            date,
            timeSlot: 'afternoon',
            paymentMethod: 'vodafone_cash',
          } as never)) as { id: string; bookingNumber: string };
          const freshB = await this.ds
            .getRepository(Booking)
            .findOne({ where: { id: sbB.id } });
          await this.commerce.markBookingPaid(sbB.id, customer, {
            receiptNumber: receiptNo(),
            amount: Number(freshB?.totalPrice ?? 0),
          });
          await this.commerce.confirmBookingReceipt(sbB.id, admin);
          counts.bookings++;
          bookingNumbers.push(sbB.bookingNumber);
          entry.bookings = bookingNumbers;
          entry.customerPhone = customer.phone;
        } else if (section.kind === 'job' && vendor) {
          const titles: string[] = [];
          for (const j of section.jobs ?? []) {
            const job = (await this.jobs.createJob(admin, {
              vendorId: vendor.id,
              title: j.title,
              location: 'ديرب نجم',
              type: 'دوام كامل',
              salaryText: '5000 جنيه',
              description: 'وظيفة تجريبية من بذرة الديمو.',
            })) as { title: string };
            counts.jobs++;
            titles.push(job.title);
          }
          entry.jobs = titles;
        } else if (section.kind === 'listing' && section.listing) {
          // D-05: الإعلان غير العقاري مدفوع أثناء الإنشاء — المبلغ +
          // رقم الإيصال + الطريقة (الوصلات العقارية معفاة D-80).
          const isEstate = section.slug === 'real-estate';
          const ad = (await this.ops.createAd(admin, {
            kind: 'listing',
            package: 'monthly',
            titleAr: section.listing.titleAr,
            price: 200,
            adType: section.listing.adType,
            area: 'الكل',
            itemPrice: section.listing.itemPrice,
            ...(isEstate
              ? {}
              : {
                  paidAmount: 200,
                  receiptNumber: receiptNo(),
                  paymentMethod: 'vodafone_cash',
                }),
            ...(vendor ? { vendorId: vendor.id } : {}),
          } as never)) as { id: string; titleAr: string };
          counts.ads++;
          entry.ads = [ad.titleAr];
        } else if (section.kind === 'news') {
          const titles: string[] = [];
          for (const n of section.news ?? []) {
            const item = (await this.ops.createNews(admin, {
              title: n.title,
              body: n.body,
              source: 'إدارة المنصة',
            })) as { title: string };
            counts.news++;
            titles.push(item.title);
          }
          entry.news = titles;
        } else if (section.kind === 'vendor') {
          // دليل حكومي: النشاط نفسه هو السجل التمثيلي — لا معاملة له.
          entry.note = 'قسم دليل فقط — لا مسار طلبات أو حجوزات لهذا القسم';
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : 'unknown error';
        const messageAr = arabicDiagnosticError(`بذر قسم ${section.slug}`);
        errors.push({ slug: section.slug, error: messageAr });
        entry.error = messageAr;
        this.logger.error(
          `Demo seed failed for section ${section.slug}: ${redactLogString(message)}`,
        );
      }
      bySection[section.slug] = entry;
      await flagDemoCreated();
      // WGF2 — نقطة حقن قتل داخل البذرة (اختبار فقط): بعد N أقسام.
      if (Object.keys(bySection).length === testPauseInSeedAfter())
        await testPause('IN_SEED');
    }
    if (counts.vendors === 0 && counts.orders === 0 && counts.bookings === 0) {
      throw new Error(
        `Demo seed created nothing — first error: ${errors[0]?.error ?? 'unknown'}`,
      );
    }
    const summary = { seeded: true, ...counts, bySection, errors };
    await this.audit(admin, 'admin.seed_demo', 'platform', null, null, {
      vendors: counts.vendors,
      products: counts.products,
      orders: counts.orders,
      bookings: counts.bookings,
      customers: counts.customers,
      jobs: counts.jobs,
      ads: counts.ads,
      news: counts.news,
      sectionsFailed: errors.map((e) => e.slug),
    });
    return summary;
  }
}

@Module({
  // AuthModule لبوابة كلمة المرور (D27): AuthService يحمل عداد
  // قفل الدخول المشترك — لا دورة هنا (AuthModule لا يستورد
  // ResetModule ولا AdminModule).
  imports: [
    CatalogModule,
    CommerceModule,
    JobsModule,
    OpsModule,
    UploadsModule,
    AuthModule,
  ],
  providers: [ResetService],
  exports: [ResetService],
})
export class ResetModule {}
