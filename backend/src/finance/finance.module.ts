// التقارير المالية (جولة إصلاح تدقيق الأدوار 2026-12-07، S1 / F7 / F8 / F11).
// المصدر الوحيد لإيرادات الواجهة — صفحة «التقارير المالية» للمالك
// و«تقاريري» للعميل/التاجر/المندوب كلها تقرأ من هنا، فلا يمكن أن
// يختلف عنوان الإيرادات عن جدول النشاطات بعد اليوم (F4/F5).
// النطاق يُفرض على الخادم (العقد FINANCE_API_CONTRACT.md):
// المالك كل شيء، والموظف يحتاج admin.reports، والتاجر أنشطته فقط،
// والعميل طلباته/حجوزاته فقط، والمندوب مهام توصيله فقط.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Header,
  UseGuards,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ValidationPipe,
  StreamableFile,
} from '@nestjs/common';
import {
  redactLogString,
  redactAuditDetails,
  redactAuditText,
} from '../observability';
import {
  parseOwnReceiptPhotoRef,
  RECEIPT_PHOTO_NOT_APP_ISSUED_AR,
} from '../uploads/uploads.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import {
  Repository,
  DataSource,
  Between,
  In,
  MoreThan,
  MoreThanOrEqual,
  LessThanOrEqual,
  IsNull,
  QueryFailedError,
} from 'typeorm';
import {
  IsString,
  IsNumber,
  Min,
  Max,
  IsNotEmpty,
  Matches,
  IsOptional,
  IsUUID,
  IsInt,
  IsBoolean,
  MaxLength,
} from 'class-validator';
import {
  Order,
  OrderItem,
  Booking,
  BookableResource,
  Product,
  RefundRequest,
  PaymentReceipt,
  SubscriptionPayment,
  SubscriptionPaymentReceipt,
  Subscription,
  SubscriptionPlan,
  PlanPriceHistory,
  Settlement,
  Employee,
  AdPayment,
  AdCampaign,
  Vendor,
  Category,
  User,
  Courier,
  Delivery,
  AuditLog,
  AppConfig,
  PlatformCost,
  WalletLedgerEntry,
  DeliveryCompany,
  DeliveryCompanyPayment,
  ExpenseCategory,
  ReceivableAlert,
  Notification,
  Budget,
  RecurringExpenseRule,
  RecurringExpenseGeneration,
  RecurringReminderAlert,
  BudgetAlert,
  RoleEntity,
  EmployeeCommissionRate,
  VendorTeamMember,
  VendorTermsHistory,
  OrderStatusHistory,
} from '../entities';
import { PushModule, PushService } from '../push/push.module';
import { platformOwnerEmail } from '../platform-owner';
import type { FencingContext } from '../reliability';
import { orderCollectedAmount } from '../refund-rules';
import { prepareNotification } from '../notification-copy';
import { fillRowsWithStaleMask } from '../content-i18n';
import { isPlatformOwnerIdentity } from '../platform-owner';
import { JwtAuthGuard, CurrentUser, dayStr, dayStart, dayEnd } from '../common';
import type { AuthedUser } from '../common';
import {
  effectivePermissions,
  PermissionsGuard,
  RequirePermissions,
  teamRowGrantsWithToggles,
  platformOptionVeto,
  isPlatformOwnerRow,
  assertNoPlatformVeto,
  platformAuthorityLevel,
} from '../rbac';
import { parsePagination } from '../pagination';
import { assertRealDateStr, clampOffset, isRealDateStr } from '../input-limits';
import {
  computeCourierStatement,
  courierCashHeldForOrder,
} from '../people/courier-statement';
import {
  transactionCommissionTerms,
  type VendorTermsRow,
} from '../people/vendor-terms-math';

import {
  effectiveCommissionPercentForModel,
  commissionAccrues,
  parseGlobalCommissionRate,
  GLOBAL_COMMISSION_RATE_KEY,
  isOrderCategorySlug,
  bookingCommissionEligible,
  isRentalCarsKind,
} from '../commission';
import {
  orderBucket,
  bookingBucket,
  orderMoney,
  bookingMoney,
  computeTotals,
  round2,
  bookingPaymentParts,
  isSoldBookingStatus,
  isSoldOrderStatus,
  isDirectPaymentMethod,
  isCodPaymentMethod,
  orderEverSold,
  bookingEverSold,
  allocateProductAmounts,
} from './finance-buckets';
import { commissionOf } from '../money';
import {
  resolveReportFilters,
  financeRowMatches,
  hasNarrowReportFilters,
  reportFiltersEcho,
  assertScalarReportFilters,
  courierByOrderId,
  pickOrderDelivery,
} from '../report-filters';
import type {
  ReportFilterOpts,
  ResolvedReportFilters,
} from '../report-filters';

/** Slice B (2026-12-15): finance report/ledger narrow filters — the
 *  same vendor/activity/customer/courier/company/time dimensions the
 *  admin reports already honour (Ahmed: reports filter by time, date,
 *  vendor name, activity, customer, courier and company). */
export type FinanceFilterOpts = Pick<
  ReportFilterOpts,
  | 'vendorName'
  | 'activity'
  | 'activityId'
  | 'customerId'
  | 'customerName'
  | 'courierId'
  | 'courierName'
  | 'companyId'
  | 'companyName'
  | 'company'
  | 'vendorId'
  | 'ownerId'
  | 'category'
  | 'timeFrom'
  | 'timeTo'
>;
/** Dues (receivables) filters — the SAME set on the screen
 *  (GET /finance/receivables) and both exports, so headline =
 *  detail = file under any filter; no match = zero, never the
 *  unfiltered list. Date = dueDate; vendorId/ownerId/category
 *  intersect on the item's vendor attribution. */
export type ReceivablesFilterOpts = ReceivableFilterOpts &
  FinanceFilterOpts &
  Pick<ReportFilterOpts, 'vendorId' | 'ownerId' | 'category'>;
import {
  computeEmployeeCommission,
  employeeOrderCollected,
} from '../employee-commission';
import {
  DEFAULT_EXPENSE_CATEGORIES,
  UNCATEGORIZED_EXPENSE_NAME,
  expenseReportRange,
  groupExpensesByCategory,
} from './expenses';
import {
  reportExportCsv,
  ledgerExportCsv,
  costsExportCsv,
  reportExportXlsx,
  ledgerExportXlsx,
  costsExportXlsx,
  receivablesExportCsv,
  receivablesExportXlsx,
} from './budget-export';
import { XLSX_CONTENT_TYPE } from '../xlsx';
import {
  reconcileWalletLedger,
  walletAccountsOverview,
} from './wallet-reconciliation';
import { reportCatalog } from './report-catalog';
import {
  isValidMonth,
  currentBudgetMonth,
  monthRangeOf,
  budgetComparison,
  budgetComparisonRow,
  mergeBudgetRows,
} from './budget-planning';
import {
  monthOf,
  dueDateForMonth,
  planGeneration,
  buildReminders,
  generatedCostLabel,
  REMINDER_WINDOW_DAYS,
} from './recurring-expenses';
import {
  recurringReminderRecipients,
  recurringReminderTitleAr,
  recurringReminderBodyAr,
  recurringReminderDueMonth,
} from './recurring-reminder-notifications';
import type { RecurringReminderLevel } from './recurring-reminder-notifications';
import {
  newlyCrossedLevels,
  budgetCategoryStatus,
  monthOfExpenseDate,
  budgetAlertTitleAr,
  budgetAlertBodyAr,
} from './budget-alerts';
import type { BudgetAlertLevel } from './budget-alerts';
import type { FinanceBucket, LineMoney } from './finance-buckets';
import {
  currentMonthRange,
  previousRange,
  computeBudgetCompare,
  computeBudgetCompareSections,
} from './budget-compare';
// التدفق النقدي — شريحة 4 من 8: السلسلة اليومية/الأسبوعية من الدفتر،
// والمتوقع من الاشتراكات (دوال نقية في budget-cashflow.ts).
import {
  CASHFLOW_GAPS,
  FORECAST_HORIZON_DAYS,
  cashflowDailySeries,
  cashflowTotals,
  cashflowWeeklySeries,
  dueSubscriptions,
} from './budget-cashflow';
import type { DueSubscriptionInput } from './budget-cashflow';
import {
  cairoToday,
  dayKey,
  subscriptionArrears,
  bookingInstallmentBalance,
  codCashHeld,
  pendingRefundItem,
  employeeCommissionDue,
  salaryRentDue,
  receivablesTotals,
  filterReceivableItems,
} from './budget-receivables';
import type {
  ReceivableItem,
  ReceivableFilterOpts,
} from './budget-receivables';
import {
  receivableNotifyLevel,
  receivableNotifyParties,
  receivableAlertTitleAr,
  receivableAlertBodyAr,
} from './budget-receivables-notifications';
import type {
  ReceivableNotifyLevel,
  ReceivablePartyRef,
} from './budget-receivables-notifications';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** حالات الاسترداد المعتمدة — المال خرج فعلًا من ذمة النشاط
 *  (اعتماد ثم تسوية بالمحفظة أو نقدًا). */
const APPROVED_REFUND_STATUSES = [
  'approved',
  'cash_pending_admin',
  'settled_cash',
  'settled_wallet',
  'settled_customer',
  'disputed',
] as const;

/** أفعال الاعتماد في سجل التدقيق (من مفردات الكود الفعلية — انظر
 *  grep على action: في الوحدات): تأكيد/اعتماد/رفض إيصال أو استرداد
 *  أو طلب، منح دور أو صلاحية، تفعيل أو إيقاف، شروط إيراد، دفع نقدي
 *  مسجل. أي فعل آخر لموظف (صاحب customRoleId) يُعد اعتمادًا أيضًا
 *  لأنه تصرف إداري لا يصدر عن عميل أو تاجر بصفته. */
const APPROVAL_ACTION_RE =
  /(confirmed|approve|approved|rejected|assigned|granted|activated|suspended|terms_set|cash_paid|cash_payout|refunded|forced)/;

export class CreateCostDto {
  @IsString() @IsNotEmpty() @Matches(DATE_RE) date!: string;
  @IsString() @IsNotEmpty() @MaxLength(255) label!: string;
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99999999.99)
  amount!: number;
  // مصروفات الشركة: الفئة والإيصال اختياريان (تكاليف قديمة بلا فئة).
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsString() @MaxLength(2000) receiptUrl?: string;
  // Phase4 money2: double-submit/retry of the same intent replays
  // the first row instead of duplicating the cost in P&L.
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}

// ---- مصروفات الشركة (Ahmed 2026-12-08 20:34) ----
export class CreateExpenseDto {
  @IsString() @IsNotEmpty() @Matches(DATE_RE) date!: string;
  @IsString() @IsNotEmpty() @MaxLength(300) label!: string;
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99999999.99)
  amount!: number;
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsString() @MaxLength(2000) receiptUrl?: string;
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}

export class UpdateExpenseDto {
  @IsOptional() @IsString() @Matches(DATE_RE) date?: string;
  @IsOptional() @IsString() @MaxLength(300) label?: string;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99999999.99)
  amount?: number;
  // null صراحةً = إزالة الفئة (يرجع «غير مصنّف»).
  @IsOptional() @IsUUID() categoryId?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) receiptUrl?: string | null;
}

export class CreateExpenseCategoryDto {
  @IsString() @IsNotEmpty() @MaxLength(60) name!: string;
}

export class UpdateExpenseCategoryDto {
  @IsString() @IsNotEmpty() @MaxLength(60) name!: string;
}

// ---- الميزانية التخطيطية (منسق ميزانية الشركة — شريحة 6، 2026-12-08) ----
// الشهر YYYY-MM؛ والمبلغ المخطط لفئة في شهر واحد فقط (قيد فريد).
export class CreateBudgetDto {
  @IsString() @IsNotEmpty() @IsUUID() categoryId!: string;
  @IsString()
  @IsNotEmpty()
  @Matches(/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/)
  month!: string;
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99999999.99)
  amount!: number;
}

export class UpdateBudgetDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99999999.99)
  amount!: number;
}

export class CopyBudgetsDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/)
  fromMonth!: string;
  @IsString()
  @IsNotEmpty()
  @Matches(/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/)
  toMonth!: string;
}

// ---- مصروفات متكررة وتذكيرات (شريحة الميزانية 7/8، Ahmed 2026-12-08) ----
export class CreateRecurringRuleDto {
  @IsUUID() categoryId!: string;
  @IsString() @IsNotEmpty() @MaxLength(300) label!: string;
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99999999.99)
  amount!: number;
  // يوم الشهر للاستحقاق (1–31)؛ إن زاد عن أيام الشهر يستحق آخر يوم فيه.
  @IsInt() @Min(1) @Max(31) dayOfMonth!: number;
}

export class UpdateRecurringRuleDto {
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(300) label?: string;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(99999999.99)
  amount?: number;
  @IsOptional() @IsInt() @Min(1) @Max(31) dayOfMonth?: number;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class GenerateRecurringExpensesDto {
  // شهر التوليد YYYY-MM — افتراضيًا الشهر الحالي (تقويم القاهرة).
  // شهر مستقبلي 400 (لا توليد لما لم يحلّ).
  @IsOptional()
  @IsString()
  @Matches(/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/)
  month?: string;
}

// ---- تنبيهات تجاوز الميزانية (منسق ميزانية الشركة — شريحة 8، 2026-12-08) ----
// الفحص اليدوي: الشهر الحالي افتراضيًا، أو شهر YYYY-MM صريح.
export class CheckBudgetAlertsDto {
  @IsOptional()
  @IsString()
  @Matches(/^(20\d{2}|2100)-(0[1-9]|1[0-2])$/)
  month?: string;
}

/** تسميات الحالات وطرق الدفع بالعربية — نفس ألفاظ الواجهة. */
const ORDER_STATUS_AR: Record<string, string> = {
  awaiting_payment_confirmation: 'بانتظار تأكيد الدفع',
  new: 'جديد',
  confirmed: 'مؤكد',
  preparing: 'قيد التجهيز',
  with_courier: 'مع المندوب',
  on_way: 'في الطريق',
  delivered: 'تم التوصيل',
  cancelled: 'ملغي',
};
const BOOKING_STATUS_AR: Record<string, string> = {
  awaiting_payment_confirmation: 'بانتظار تأكيد الدفع',
  confirmed: 'مؤكد',
  cancelled: 'ملغي',
  completed: 'مكتمل',
  no_show: 'لم يحضر',
};
const DELIVERY_STATUS_AR: Record<string, string> = {
  pending: 'بانتظار مندوب',
  accepted: 'قُبلت',
  picked_up: 'استُلمت',
  on_way: 'في الطريق',
  delivered: 'تم التوصيل',
  cancelled: 'ملغاة',
};
const PAYMENT_METHOD_AR: Record<string, string> = {
  cash_on_delivery: 'الدفع عند الاستلام',
  cash_on_site: 'نقدي في الموقع',
  vodafone_cash: 'فودافون كاش',
  etisalat_cash: 'اتصالات كاش',
  orange_cash: 'أورنج كاش',
  instapay: 'إنستاباي',
  bank_transfer: 'تحويل بنكي',
};

function timeStr(d: Date | string | null | undefined): string {
  if (!d) return '';
  const dt = d instanceof Date ? d : new Date(d);
  if (isNaN(dt.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(dt.getHours())}:${p(dt.getMinutes())}`;
}

interface FinanceScope {
  kind: 'all' | 'vendor' | 'customer' | 'courier';
  /** أنشطة النطاق (null = بلا قيد — المالك/الموظف). */
  vendorIds: string[] | null;
  customerId: string | null;
  courierId: string | null;
  isOwnerLike: boolean;
  /** موظف منصة مقيّد بنشاط واحد منحته المنصة admin.reports صراحةً:
   *  يصدّر نطاق نشاطه المقيد وحده (بلا أعمدة حساسة) — تفويض صريح
   *  من المالك، لا استنتاج من payments.view فريقية. */
  scopedReportsDelegate?: boolean;
}

interface DeliveryCourierRow {
  courierId: string;
  userId: string;
  name: string;
  companyId: string | null;
  companyName: string | null;
  affiliationLabel: string;
  freelance: boolean;
  deliveredCount: number;
  feesEarned: number;
  cashHeldOwed: number;
  netPosition: number;
}
interface DeliveryCompanySection {
  companyId: string | null;
  companyName: string;
  vendorId: string | null;
  ownerUserId: string | null;
  couriers: DeliveryCourierRow[];
  totals: { deliveredCount: number; feesEarned: number; cashHeldOwed: number };
}

export interface ReportLine extends LineMoney {
  kind: 'order' | 'booking' | 'delivery' | 'subscription' | 'commission' | 'ad';
  no: string;
  date: string;
  time: string;
  item: string;
  vendorId: string | null;
  vendorName: string | null;
  customerId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  quantity: number;
  amount: number;
  itemsAmount: number;
  deliveryFee: number;
  /** Fix round 32 (orders-deep, fill-test 35-vs-50 / «no discount
   *  column») — the server-computed coupon discount for this order
   *  (0 when no coupon) and the code itself. The table shows
   *  itemsAmount (before discount) + deliveryFee = amount (after
   *  discount); without this column the two never reconciled and a
   *  discounted order's «المبلغ» looked wrong. Bookings/subscriptions
   *  carry 0 / null. */
  discount: number;
  couponCode: string | null;
  paymentMethod: string;
  status: string;
  bucket: FinanceBucket;
  commissionRate: number;
  commissionModel: string | null;
  /** نوع سطر الاشتراك: 'subscription' (اشتراك شهري) أو 'commission'
   *  (عمولة مسددة للمالك) — null لغير سطور الاشتراكات. يفصل عمود
   *  «اشتراك» في جدول النشاط عن العمولات المسددة (كانت تُجمع فيه
   *  خطأً فتخالف totals.subscription). */
  subKind?: 'subscription' | 'commission' | null;
  /** Slice B: courier/company attribution for the narrow filters
   *  (order lines via their delivery, delivery lines own courier,
   *  company-payment lines own company; null = unattributed). */
  courierId?: string | null;
  companyId?: string | null;
}

@Injectable()
export class FinanceService {
  constructor(
    @InjectDataSource() private ds: DataSource,
    @InjectRepository(Order) private orders: Repository<Order>,
    @InjectRepository(OrderItem) private orderItems: Repository<OrderItem>,
    @InjectRepository(Booking) private bookings: Repository<Booking>,
    @InjectRepository(BookableResource)
    private resources: Repository<BookableResource>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(RefundRequest) private refunds: Repository<RefundRequest>,
    @InjectRepository(PaymentReceipt)
    private receipts: Repository<PaymentReceipt>,
    @InjectRepository(SubscriptionPayment)
    private subPayments: Repository<SubscriptionPayment>,
    @InjectRepository(AdPayment) private adPayments: Repository<AdPayment>,
    @InjectRepository(AdCampaign) private ads: Repository<AdCampaign>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Category) private categories: Repository<Category>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Courier) private couriers: Repository<Courier>,
    @InjectRepository(Delivery) private deliveries: Repository<Delivery>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(PlatformCost) private costs: Repository<PlatformCost>,
    @InjectRepository(DeliveryCompanyPayment)
    private companyPayments: Repository<DeliveryCompanyPayment>,
    @InjectRepository(DeliveryCompany)
    private companies: Repository<DeliveryCompany>,
    @InjectRepository(ExpenseCategory)
    private expenseCats: Repository<ExpenseCategory>,
    @InjectRepository(SubscriptionPlan)
    private plans: Repository<SubscriptionPlan>,
    @InjectRepository(Subscription)
    private subscriptions: Repository<Subscription>,
    @InjectRepository(PlanPriceHistory)
    private priceHistory: Repository<PlanPriceHistory>,
    @InjectRepository(Settlement) private settlements: Repository<Settlement>,
    @InjectRepository(Employee) private employees: Repository<Employee>,
    @InjectRepository(ReceivableAlert)
    private receivableAlerts: Repository<ReceivableAlert>,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
    @InjectRepository(Budget) private budgets: Repository<Budget>,
    @InjectRepository(RecurringExpenseRule)
    private recRules: Repository<RecurringExpenseRule>,
    @InjectRepository(RecurringExpenseGeneration)
    private recGens: Repository<RecurringExpenseGeneration>,
    @InjectRepository(RecurringReminderAlert)
    private recReminderAlerts: Repository<RecurringReminderAlert>,
    // إشعارات المستحقات والتذكيرات (قاعدة الإشعارات العامة Ahmed 2026-12-08 22:26):
    // كل تنبيه يوصل push + صف جرس — PushService هنا لنفس الغرض (نمط commerce.notify()).
    @InjectRepository(BudgetAlert) private alerts: Repository<BudgetAlert>,
    @InjectRepository(RoleEntity) private roleRows: Repository<RoleEntity>,
    @InjectRepository(EmployeeCommissionRate)
    private empCommRates: Repository<EmployeeCommissionRate>,
    private push: PushService,
  ) {}

  /** هل يملك المستخدم صلاحية ميزانية؟ المالك يملك كل شيء؛ وإلا
   *  تُقرأ الصلاحيات الفعالة (الدور المخصص). */
  /** adv5 admin P1-1: the option veto exempts ONLY the platform
   *  owner identity. A second admin's '*' was exempted by every
   *  finance surface that checked role==='admin' before the veto
   *  (no @RequirePermissions here — vendors/customers read their
   *  own scope on the same routes). Returns the vetoed subset. */
  private async vetoedFinanceCodes(
    user: AuthedUser,
    dbUser: { role?: string; email?: string | null } | null,
    codes: string[],
  ): Promise<string[]> {
    if (!dbUser || isPlatformOwnerRow(dbUser) || !this.ds) return [];
    const out: string[] = [];
    for (const code of codes) {
      if (await platformOptionVeto(this.ds, user.id, [code])) out.push(code);
    }
    return out;
  }

  private async hasBudgetPermission(
    user: AuthedUser,
    action: 'view' | 'manage',
  ): Promise<boolean> {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser) return false;
    if (dbUser.role === 'admin') {
      const vetoed = await this.vetoedFinanceCodes(
        user,
        dbUser,
        action === 'view'
          ? ['budget.view', 'budget.manage']
          : ['budget.manage'],
      );
      return vetoed.length === 0;
    }
    const eff = await effectivePermissions(this.ds, user);
    // Finance audit #28: vendor-scoped employee gets no platform budget.
    if (eff.scopeVendorId) return false;
    if (eff.permissions.includes('*')) return true;
    if (eff.permissions.includes(`budget.${action}`)) return true;
    // manage يضمّ view لغرض القراءة (نفس قاعدة الواجهة).
    if (action === 'view' && eff.permissions.includes('budget.manage'))
      return true;
    return false;
  }

  /** اليوم الحالي بتوقيت القاهرة (YYYY-MM-DD) — الفترة الافتراضية
   *  للتدفق النقدي هي الشهر الحالي حتى اليوم. */
  private cairoToday(): string {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Cairo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date());
      const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
      return `${get('year')}-${get('month')}-${get('day')}`;
    } catch {
      return dayStr(new Date()) ?? '';
    }
  }

  // ---- GET /finance/cashflow — التدفق النقدي (شريحة 4 من 8) ----
  // السلسلة اليومية/الأسبوعية داخل مقابل خارج من الدفتر (ledger)
  // وحده — بلا حساب محاسبي جديد — والمتوقع من الاشتراكات.
  // الصلاحية: المالك أو budget.view/budget.manage؛ التاجر/العميل/
  // المندوب والموظف بلا الصلاحية 403 (لا نطاق جزئي هنا — القسم
  // مخفي عنهم تمامًا في الواجهة، والخادم يرفضهم أيضًا).
  async cashflow(user: AuthedUser, q: { from?: string; to?: string }) {
    if (!(await this.hasBudgetPermission(user, 'view'))) {
      throw new ForbiddenException('محتاج صلاحية عرض الميزانية');
    }
    const range = this.parseRange(q);
    const today = this.cairoToday();
    const def = currentMonthRange(today);
    const from = range.from ?? def.from;
    const to = range.to ?? def.to;
    if (from > to)
      throw new BadRequestException(
        'تاريخ البدء لازم يكون قبل تاريخ النهاية أو يساويها',
      );
    // الدفتر بالنطاق الكامل (resolveScope يمنح حامل budget النطاق
    // الكامل) — صفوفه هي مصدر السلسلة الوحيد.
    // F32: ledgerRows بلا سقف صفحة — شهر بأكثر من 500 حركة لا يُقطع صامتًا.
    const { rows, scanTruncated, scanCap } = await this.ledgerRows(user, {
      from,
      to,
    });
    const daily = cashflowDailySeries(rows, from, to);
    const totals = cashflowTotals(daily);
    const weekly = cashflowWeeklySeries(daily);
    // المتوقع: أحدث اشتراك (غير ملغي/موقوف) لكل تاجر — تاريخ
    // الاستحقاق = endsAt، والمبلغ = سعر الباقة الشهري الحالي.
    /* Capacity-debt (capacity-adv5 P1-2): the forecast inputs are
     * SQL aggregates — latest subscription per vendor (DISTINCT
     * ON), per-vendor paid-until + last positive payment (GROUP
     * BY) — instead of loading every subscription/payment row.
     * Tie semantics: latest by createdAt (id breaks ties
     * deterministically; the old ASC scan let DB order decide),
     * last positive payment by paidAt DESC, id ASC. Plans/vendors
     * are fetched only for the vendors/plans actually referenced. */
    const subs = await this.ds
      .getRepository(Subscription)
      .createQueryBuilder('s')
      .distinctOn(['s.vendorId'])
      .select([
        's.vendorId',
        's.planId',
        's.endsAt',
        's.status',
        's.createdAt',
      ])
      .orderBy('s.vendorId', 'ASC')
      .addOrderBy('s.createdAt', 'DESC')
      .addOrderBy('s.id', 'DESC')
      .getMany();
    const payAgg = await this.subPayments
      .createQueryBuilder('p')
      .select('p.vendorId', 'vendorId')
      .addSelect('MAX(p."periodEnd")', 'paidUntil')
      .addSelect(
        `(ARRAY_AGG(p.amount ORDER BY p."paidAt" DESC, p.id ASC) FILTER (WHERE p.amount > 0))[1]`,
        'lastAmount',
      )
      .where(`p.kind = 'subscription'`)
      .groupBy('p.vendorId')
      .getRawMany<{
        vendorId: string;
        paidUntil: string | Date | null;
        lastAmount: string | null;
      }>();
    const paidUntilByVendor = new Map<string, Date>();
    const lastPaidByVendor = new Map<string, { amount: number }>();
    for (const r of payAgg) {
      if (r.paidUntil) {
        const d = new Date(r.paidUntil);
        if (!isNaN(d.getTime())) paidUntilByVendor.set(r.vendorId, d);
      }
      if (r.lastAmount != null)
        lastPaidByVendor.set(r.vendorId, { amount: Number(r.lastAmount) });
    }
    const _planIds = [...new Set(subs.map((x) => x.planId))].filter(Boolean);
    const _vendorIds = [...new Set(subs.map((x) => x.vendorId))].filter(
      Boolean,
    );
    const planById = new Map(
      (_planIds.length
        ? await this.plans.find({
            where: _planIds.map((id) => ({ id })),
            select: { id: true, priceMonthly: true },
          })
        : []
      ).map((x) => [x.id, x]),
    );
    const vendorById = new Map(
      (_vendorIds.length
        ? await this.vendors.find({
            where: _vendorIds.map((id) => ({ id })),
            select: { id: true, nameAr: true, revenueModel: true },
          })
        : []
      ).map((v) => [v.id, v]),
    );
    const inputs: DueSubscriptionInput[] = [];
    for (const s of subs) {
      const plan = planById.get(s.planId);
      const v = vendorById.get(s.vendorId);
      inputs.push({
        vendorId: s.vendorId,
        vendorName: v?.nameAr ?? s.vendorId,
        endsAt: paidUntilByVendor.has(s.vendorId)
          ? (dayStr(paidUntilByVendor.get(s.vendorId)) ?? s.endsAt)
          : s.endsAt,
        status: s.status,
        // Finance audit #32: forecast at the vendor's own last
        // paid subscription amount when known, else plan price.
        priceMonthly: lastPaidByVendor.has(s.vendorId)
          ? lastPaidByVendor.get(s.vendorId)!.amount
          : plan
            ? Number(plan.priceMonthly)
            : null,
        // عمولة-فقط: لا اشتراك مستحق — لا يُخترع له توقع بسعر الباقة.
        revenueModel: v?.revenueModel ?? null,
      });
    }
    const due = dueSubscriptions(inputs, today, FORECAST_HORIZON_DAYS);
    const inTotal = round2(due.reduce((s, r) => s + r.amount, 0));
    return {
      from,
      to,
      series: daily,
      weekly,
      totals,
      forecast: {
        horizonDays: FORECAST_HORIZON_DAYS,
        in: due,
        inTotal,
        // لا مصروفات قادمة مسجلة في النظام اليوم (المصروفات
        // المتكررة — البند 4 — لم تُنفذ بعد) — فالخرج المتوقع 0
        // صراحةً، لا رقم مخترع.
        out: [] as { label: string; dueDate: string; amount: number }[],
        outTotal: 0,
        net: inTotal,
        gaps: CASHFLOW_GAPS,
      },
      source: 'GET /finance/ledger (in/out per day) + subscriptions (forecast)',
      // adv7 P2-6: explicit scan cap, never silent truncation.
      scanTruncated,
      scanCap,
      ...(scanTruncated
        ? {
            truncatedWarningAr:
              'تحذير قطع البيانات: مصدر تجاوز سقف المسح — ضيّق الفترة عشان الأرقام تكتمل',
          }
        : {}),
    };
  }

  // ---- النطاق (يُفرض على الخادم — لا تثق بأي personId من العميل) ----
  private async resolveScope(user: AuthedUser): Promise<FinanceScope> {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser)
      throw new ForbiddenException('المستخدم غير معروف — سجّل دخولك مرة أخرى');
    // المالك: كل شيء — إلا أدمن ثانٍ مفيتو على أكواد التقارير/
    // الميزانية (adv5 P1-1): يسقط لنطاقه الذاتي تحت، ولا يرجع
    // للنطاق الكامل من فرع '*' اللاحق.
    let adminFinanceVetoed = false;
    if (dbUser.role === 'admin') {
      const vetoed = await this.vetoedFinanceCodes(user, dbUser, [
        'admin.reports',
        'budget.view',
        'budget.manage',
      ]);
      if (!vetoed.length) {
        return {
          kind: 'all',
          vendorIds: null,
          customerId: null,
          courierId: null,
          isOwnerLike: true,
        };
      }
      adminFinanceVetoed = true;
    }
    // الموظف: admin.reports فقط (المحاسب يملكها) — وإلا 403.
    // قائمة الدخل (شريحة 1 من 8، 2026-12-08): حامل budget.view أو
    // budget.manage يرى النطاق الكامل نفسه — قائمة الدخل تُبنى من
    // هذا التقرير، فبلا النطاق الكامل لا يرى إلا طلباته هو.
    // مقارنة الفترات (شريحة 2 من 8، 2026-12-08): حامل budget.view أو
    // budget.manage يرى النطاق الكامل نفسه — المقارنة تُبنى من هذا
    // التقرير، فبلا النطاق الكامل لا يرى إلا طلباته هو.
    const eff = await effectivePermissions(this.ds, user);
    // Finance audit #28: a vendor-scoped employee (scopeVendorId)
    // must NEVER get platform-wide finance via admin.reports /
    // budget.* — his scope is that one vendor, full stop.
    if (
      eff.scopeVendorId &&
      (eff.customRolePermissions ?? []).some(
        (p) =>
          p === 'payments.view' ||
          p === 'admin.reports' ||
          p === 'budget.view' ||
          p === 'budget.manage',
      )
    ) {
      return {
        kind: 'vendor',
        vendorIds: [eff.scopeVendorId],
        customerId: null,
        courierId: null,
        isOwnerLike: false,
        scopedReportsDelegate: (eff.customRolePermissions ?? []).includes(
          'admin.reports',
        ),
      };
    }
    // Phase1A.2: scoped WITHOUT a finance code gets no vendor money
    // scope at all (falls through to own/customer scope below) —
    // scope alone never opens the merchant's finances.
    // موظف مقيّد بنطاق نشاط لا يأخذ نطاق المنصة الكامل أبدًا من
    // هذا الفرع (budget.* كانت تتسرب له رغم أنها platform-only).
    if (
      !adminFinanceVetoed &&
      !eff.scopeVendorId &&
      (eff.permissions.includes('*') ||
        eff.permissions.includes('admin.reports') ||
        eff.permissions.includes('budget.view') ||
        eff.permissions.includes('budget.manage'))
    ) {
      return {
        kind: 'all',
        vendorIds: null,
        customerId: null,
        courierId: null,
        isOwnerLike: true,
      };
    }
    // شريحة تصدير التقارير (ميزانية الشركة): حامل budget.view /
    // budget.manage يرى النطاق الكامل مثل حامل admin.reports
    // (المحاسب) — وإلا ما استطاع تصدير تقرير المنصة أصلًا، ولا
    // قراءة التكاليف التي تدخل في ربحه.
    // Priorities audit 2026-12-15 (defence in depth): this branch
    // must carry the same !scopeVendorId guard as the one above —
    // a vendor-scoped employee must never fall through to the
    // platform-wide scope on a budget code, whatever provenance
    // the code arrived by. (Today budget.* only arrives via the
    // custom role, which the scoped branch above already claims;
    // the guard keeps that true by construction, not by luck.)
    if (
      !adminFinanceVetoed &&
      !eff.scopeVendorId &&
      (eff.permissions.includes('budget.view') ||
        eff.permissions.includes('budget.manage'))
    ) {
      // التدفق النقدي (شريحة 4): حامل budget.view/budget.manage يرى
      // التقرير بالنطاق الكامل مثل حامل admin.reports — وإلا ما كان
      // لقسم «التدفق النقدي» بيانات أصلًا (نفس نمط شريحة قائمة الدخل).
      // وحامل budget.view/budget.manage (ميزانية الشركة) يرى النطاق
      // الكامل أيضًا: تقرير الميزانية والدفتر والمستحقات بلا قيود.
      return {
        kind: 'all',
        vendorIds: null,
        customerId: null,
        courierId: null,
        isOwnerLike: true,
      };
    }
    // التاجر: أنشطته هو فقط (أي حالة — حتى الموقوف يرى تقاريره).
    // R1-D201/D303: موظف التاجر صاحب payments.view في صف فريق
    // نشط يرى نطاق النشاط المخوّل نفسه (لا نطاق عميل أصفار) —
    // عند تاجرين يرى المخوّل فقط، والاختيار الآمن عبر
    // personType=vendor&personId= (التقرير/CSV) أو vendorId=
    // (vendor-account) وكلاهما يرفض غير المخوّل 403. بلا
    // payments.view لا أرقام نشاط إطلاقًا (يفضل عميلًا ببياناته).
    // النطاق الواحد هنا يوحد report/vendor-account/ledger/
    // receivables وتصدير CSV المشتق منها.
    const mine = await this.vendors.find({ where: { ownerId: user.id } });
    const teamRows = await this.ds.getRepository(VendorTeamMember).find({
      where: { userId: user.id },
    });
    const teamVendorIds: string[] = [];
    for (const r of teamRows) {
      if (await teamRowGrantsWithToggles(this.ds, r, 'payments.view')) {
        // Clinic scope fail-closed: finance reports/exports aggregate
        // the whole activity, so a payments.view grant scoped to
        // named doctors (or none) must not open activity-wide
        // reports. The scoped secretary still gets his doctors'
        // filtered payments list; activity-wide finance needs a
        // legacy/all-scope grant from the activity owner.
        const entry = r.resourceScopes?.['payments.view'];
        if (entry !== undefined && !entry.includes('*')) continue;
        teamVendorIds.push(r.vendorId);
      }
    }
    const vendorIds = [
      ...new Set([...mine.map((v) => v.id), ...teamVendorIds]),
    ];
    if (vendorIds.length) {
      return {
        kind: 'vendor',
        vendorIds,
        customerId: null,
        courierId: null,
        isOwnerLike: false,
      };
    }
    // المندوب المعتمد: مهام توصيله فقط.
    const courier = await this.couriers.findOne({
      where: { userId: user.id, status: 'approved' },
    });
    if (courier) {
      return {
        kind: 'courier',
        vendorIds: null,
        customerId: null,
        courierId: courier.id,
        isOwnerLike: false,
      };
    }
    // ما عدا ذلك: عميل — طلباته وحجوزاته فقط.
    return {
      kind: 'customer',
      vendorIds: null,
      customerId: user.id,
      courierId: null,
      isOwnerLike: false,
    };
  }

  /** النسبة العامة للعمولة (نفس منطق admin.globalCommissionPercent:
   *  المفتاح الأساسي global_commission_rate، والقديم commission_global
   *  احتياطي؛ الغائب/الفاسد → 10%). */
  private async globalCommissionPercent(): Promise<number> {
    const row =
      (await this.config.findOne({
        where: { key: GLOBAL_COMMISSION_RATE_KEY },
      })) ??
      (await this.config.findOne({ where: { key: 'commission_global' } }));
    return parseGlobalCommissionRate(row?.value);
  }

  private parseRange(q: { from?: string; to?: string }): {
    from: string | null;
    to: string | null;
    start: Date | null;
    end: Date | null;
  } {
    // adv-extra P2-3: ?from=a&from=b arrives as an array — 400, not 500.
    try {
      assertScalarReportFilters(q);
    } catch {
      throw new BadRequestException(
        'فلتر التقرير لازم يكون قيمة واحدة — شيل التكرار وحاول تاني',
      );
    }
    const from = q.from && isRealDateStr(q.from) ? q.from : null;
    const to = q.to && isRealDateStr(q.to) ? q.to : null;
    if ((q.from && !from) || (q.to && !to)) {
      // R4-D464: 2026-02-30 used to roll silently to Mar 2 via
      // dayStart — an impossible date is an Arabic 400 now.
      throw new BadRequestException(
        'التاريخ غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD',
      );
    }
    if (from && to && from > to)
      throw new BadRequestException(
        'تاريخ البدء لازم يكون قبل تاريخ النهاية أو يساويها',
      );
    return {
      from,
      to,
      start: from ? dayStart(from) : null,
      end: to ? dayEnd(to) : null,
    };
  }

  private between(
    start: Date | null,
    end: Date | null,
  ): { start: Date; end: Date } | null {
    if (!start && !end) return null;
    return {
      start: start ?? new Date(0),
      end: end ?? new Date(8640000000000000),
    };
  }

  /** يُكمل خريطة النشاطات/الشروط لأي نشاط ظهر في البيانات المحملة
   *  ولم يكن في vendorRows (نطاق العميل مثلًا) — قبل بناء السطور،
   *  لأن العمولة تُحسب من الشروط أثناء البناء. */
  /** شروط عمولة نشاط + بوابة الاستحقاق (R1-D203/D301): النسبة
   *  المضبوطة محفوظة كشرط مالك، لكن الاستحقاق الفعلي للطلبات
   *  الأونلاين (الأقسام الستة) وحجوزات تأجير السيارات بس — غيرها
   *  0 مهما كان النموذج/النسبة. */
  private vendorTermsFor(
    v: Vendor,
    slug: string | null,
    globalPct: number,
    history: VendorTermsRow[] = [],
  ) {
    const model = v.revenueModel ?? 'subscription';
    const rate = effectiveCommissionPercentForModel(
      model,
      Number(v.commissionPercent ?? 0),
      v.commissionExplicit,
      globalPct,
    );
    const orderEligible = isOrderCategorySlug(slug);
    const rentalEligible = slug === 'cars' && isRentalCarsKind(v.carsKind);
    const accrues =
      commissionAccrues(model) && (orderEligible || rentalEligible);
    return {
      rate,
      model,
      accrues,
      orderEligible,
      rentalEligible,
      // بند 7: سجل الشروط التاريخي (تجربة/تبديل نموذج/نسبة) —
      // عمولة كل معاملة من شروط وقتها كالمستحقات، لا الحالية.
      history,
      reason: !commissionAccrues(model)
        ? 'اشتراك فقط — لا عمولة'
        : orderEligible
          ? `عمولة ${rate}% على الطلبات الأونلاين المباعة`
          : rentalEligible
            ? `عمولة ${rate}% على حجوزات تأجير السيارات المحصّلة`
            : 'قسم لا تستحق عليه عمولة — النسبة محفوظة وتستحق 0',
    };
  }

  private async slugByVendorId(
    vendors: Vendor[],
  ): Promise<Map<string, string | null>> {
    const catIds = [
      ...new Set(vendors.map((v) => v.categoryId).filter(Boolean)),
    ];
    const cats = catIds.length
      ? await this.categories.find({ where: catIds.map((id) => ({ id })) })
      : [];
    const slugByCat = new Map(cats.map((c) => [c.id, c.slug]));
    return new Map(
      vendors.map((v) => [v.id, slugByCat.get(v.categoryId) ?? null]),
    );
  }

  /** بند 7: سجل شروط الأنشطة دفعة واحدة (نفس قراءة receivables). */
  private async loadTermsHistory(
    vendorIds: string[],
  ): Promise<Map<string, VendorTermsRow[]>> {
    const out = new Map<string, VendorTermsRow[]>();
    if (!vendorIds.length) return out;
    const rows = await this.ds
      .getRepository(VendorTermsHistory)
      .find({ where: vendorIds.map((id) => ({ vendorId: id })) })
      .catch(() => [] as VendorTermsHistory[]);
    for (const h of rows) {
      const l = out.get(h.vendorId) ?? [];
      l.push({
        revenueModel: h.revenueModel ?? null,
        amountMonthly: Number(h.amountMonthly),
        commissionPercent: Number(h.commissionPercent),
        kind: h.kind ?? 'terms',
        validFrom: h.validFrom,
        validTo: h.validTo ?? null,
      });
      out.set(h.vendorId, l);
    }
    return out;
  }

  /** بند 7: شروط عمولة معاملة واحدة بالقاعدة الموحدة
   *  (transactionCommissionTerms — نفس المستحقات حرفيًا). */
  private commissionTermsAt(
    terms: ReturnType<FinanceService['vendorTermsFor']>,
    eligible: boolean,
    snapshotRate: number | string | null | undefined,
    snapshotAccrues: boolean | null | undefined,
    at: Date | string | null | undefined,
  ): { rate: number; accrues: boolean } {
    return transactionCommissionTerms({
      eligible,
      snapshotRate,
      snapshotAccrues,
      history: terms.history ?? [],
      fallbackModel: terms.model,
      fallbackPercent: terms.rate,
      at,
    });
  }

  private async ensureVendorTerms(
    vendorIds: (string | null | undefined)[],
    vendorById: Map<string, Vendor>,
    vendorTerms: Map<string, ReturnType<FinanceService['vendorTermsFor']>>,
    globalPct: number,
  ): Promise<void> {
    const missing = [
      ...new Set(
        vendorIds.filter((x): x is string => !!x && !vendorById.has(x)),
      ),
    ];
    if (!missing.length) return;
    const extra = await this.vendors.find({
      where: missing.map((id) => ({ id })),
      select: {
        id: true,
        nameAr: true,
        categoryId: true,
        revenueModel: true,
        commissionPercent: true,
        commissionExplicit: true,
        carsKind: true,
      },
    });
    const slugs = await this.slugByVendorId(extra);
    const histories = await this.loadTermsHistory(extra.map((v) => v.id));
    for (const v of extra) {
      vendorById.set(v.id, v);
      vendorTerms.set(
        v.id,
        this.vendorTermsFor(
          v,
          slugs.get(v.id) ?? null,
          globalPct,
          histories.get(v.id) ?? [],
        ),
      );
    }
  }

  /** مبالغ الاسترداد المعتمدة لكل طلب/حجز (مجموع — وإن كان الطبيعي طلبًا واحدًا).
   *  معها لقطة الإجمالي الأصلي وقت الاسترداد: للاسترداد الجزئي
   *  (تقليل total الطلب) يبقى paid هو المال المستلم فعلًا لا الإجمالي
   *  المقلَّل — وإلا حُسب المرتجع مرتين. القيمة null لغير الجزئي
   *  (أو للصفوف القديمة بلا لقطة) فيُستخدم إجمالي الطلب الحالي.
   *  PERF — نطاق التاريخ يُدفع إلى قاعدة البيانات (COALESCE(reviewedAt,
   *  createdAt)) بدل تحميل كل الاستردادات المعتمدة وتصفيتها في JS. */
  private async approvedRefundMap(
    scope: FinanceScope,
    range: { start: Date | null; end: Date | null },
  ): Promise<
    Map<string, { amount: number; originalTotal: number | null; at: Date }>
  > {
    // Capacity-debt (capacity-adv5 P1-2): the vendor scope filter
    // used to run in JS after loading every approved refund (full
    // entities incl. proof-image data URLs). Push it into SQL and
    // select only the columns the map reads.
    const qb = this.refunds
      .createQueryBuilder('r')
      .select([
        'r.id',
        'r.kind',
        'r.orderId',
        'r.bookingId',
        'r.vendorId',
        'r.userId',
        'r.amount',
        'r.originalTotal',
        'r.reviewedAt',
        'r.createdAt',
      ])
      .where('r.status IN (:...st)', { st: [...APPROVED_REFUND_STATUSES] });
    if (scope.vendorIds && scope.vendorIds.length)
      qb.andWhere('r."vendorId" IN (:...vids)', { vids: scope.vendorIds });
    else if (scope.vendorIds && !scope.vendorIds.length)
      qb.andWhere('1 = 0');
    if (range.start)
      qb.andWhere('COALESCE(r."reviewedAt", r."createdAt") >= :start', {
        start: range.start,
      });
    if (range.end)
      qb.andWhere('COALESCE(r."reviewedAt", r."createdAt") <= :end', {
        end: range.end,
      });
    // adv-extra P2-1: deterministic order + MAX originalTotal below —
    // SQL refundJoinSql uses MAX("originalTotal"); TS kept the first
    // non-null snapshot in unspecified DB order, so two partial
    // refunds (orig 200 then 150) could price commission on 150.
    qb.orderBy({ 'r."createdAt"': 'ASC', 'r.id': 'ASC' });
    const rows = await qb.getMany();
    const out = new Map<
      string,
      { amount: number; originalTotal: number | null; at: Date }
    >();
    for (const r of rows) {
      // فلتر تاجر واحد للمالك (personType=vendor) يضبط scope.vendorIds
      // مع بقاء kind='all' — التصفية بقائمة الأنشطة نفسها لا بنوع
      // النطاق، وإلا تسرّبت سطور استرداد تجار آخرين (عبر الفترات)
      // إلى تقرير التاجر المختار وأرقامه (فريق 12، جولة 1).
      if (scope.vendorIds && !scope.vendorIds.includes(r.vendorId)) continue;
      // customerId null = «كل العملاء» (فلتر personType للمالك بلا
      // personId) — لا يُصفّى أحد حينها.
      if (
        scope.kind === 'customer' &&
        scope.customerId &&
        r.userId !== scope.customerId
      )
        continue;
      if (scope.kind === 'courier') continue;
      // تاريخ الاسترداد = وقت الاعتماد، وإلا وقت الإنشاء.
      const at = r.reviewedAt ?? r.createdAt;
      if (range.start && at < range.start) continue;
      if (range.end && at > range.end) continue;
      const key = r.kind === 'order' ? `o:${r.orderId}` : `b:${r.bookingId}`;
      const prev = out.get(key);
      const snap = r.originalTotal != null ? Number(r.originalTotal) : null;
      out.set(key, {
        amount: round2((prev?.amount ?? 0) + Number(r.amount ?? 0)),
        originalTotal:
          prev?.originalTotal != null && snap != null
            ? Math.max(prev.originalTotal, snap)
            : (prev?.originalTotal ?? snap),
        at: prev && prev.at > at ? prev.at : at,
      });
    }
    return out;
  }

  /** عمولة الموظفين (إحالة) المتراكمة في نطاق التقرير وفترته —
   *  المصروف الوحيد للعمولات في قائمة الدخل. نفس قواعد تقرير
   *  العمولات (ops): الطلب المباع × النسبة السارية وقت إنشائه،
   *  والحجز المباع بأجزاء دفعه (العربون بتاريخ paidAt والباقي
   *  بتاريخ balancePaidAt — النسبة السارية وقت كل دفعة)، ناقص
   *  الاستردادات المعتمدة × النسبة وقت اعتمادها. الفترة للطلبات
   *  بتاريخ الإنشاء (orderList مصفّاة عليها أصلًا) ولأجزاء الحجز
   *  بتاريخ الدفع (الحجوزات تُحمّل هنا بلا فلتر إنشاء). تجار بلا
   *  جالب (recruitedByEmployeeId null) بلا عمولة. نطاق العميل/
   *  المندوب (vendorRows فارغة): تجار سطور التقرير نفسها. */
  private async accruedEmployeeCommission(
    vendorRows: Vendor[],
    orderList: Order[],
    range: { start: Date | null; end: Date | null },
  ): Promise<number> {
    let vendors = vendorRows;
    if (!vendors.length) {
      const ids = [
        ...new Set(
          orderList.map((o) => o.vendorId).filter((x): x is string => !!x),
        ),
      ];
      vendors = ids.length
        ? await this.vendors.find({ where: ids.map((id) => ({ id })) })
        : [];
    }
    const recruited = vendors.filter((v) => !!v.recruitedByEmployeeId);
    if (!recruited.length) return 0;
    const vendorIds = recruited.map((v) => v.id);
    const rateRows = await this.empCommRates.find({
      order: { effectiveFrom: 'ASC' },
    });
    const ratesByEmp = new Map<
      string,
      { ratePercent: number; effectiveFrom: Date | string }[]
    >();
    for (const r of rateRows) {
      const list = ratesByEmp.get(r.employeeId) ?? [];
      list.push({
        ratePercent: Number(r.ratePercent),
        effectiveFrom: r.effectiveFrom,
      });
      ratesByEmp.set(r.employeeId, list);
    }
    const bookings = await this.bookings.find({
      where: vendorIds.map((id) => ({ vendorId: id })),
    });
    // Money-adversarial-2 P2: orphan bookings (vendorId null)
    // belong to their resource's vendor — they fell out of
    // employee commission entirely. Resolve like vendorAccount.
    {
      const resRows = await this.resources.find({
        where: { vendorId: In(vendorIds) },
      });
      const orphans = resRows.length
        ? await this.bookings.find({
            where: {
              vendorId: IsNull(),
              resourceId: In(resRows.map((r) => r.id)),
            },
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
    const refundRows = await this.refunds
      .createQueryBuilder('r')
      .where('r."vendorId" IN (:...vids)', { vids: vendorIds })
      .andWhere('r.status IN (:...st)', { st: [...APPROVED_REFUND_STATUSES] })
      .getMany();
    const refundsInRange = refundRows.filter((r) => {
      const at = r.reviewedAt ?? r.createdAt;
      if (range.start && at < range.start) return false;
      if (range.end && at > range.end) return false;
      return true;
    });
    let total = 0;
    for (const v of recruited) {
      const rates = ratesByEmp.get(v.recruitedByEmployeeId!) ?? [];
      if (!rates.length) continue;
      // تدقيق 2026-12-10: أساس عمولة الموظف المحصّل فعلًا (نفس
      // تقرير العمولات) — غير المدفوع صفر، والجزئي بلقطة الأصلي.
      const origByOrder = new Map<string, number | null>();
      for (const r of refundRows) {
        if (r.orderId && !origByOrder.has(r.orderId)) {
          origByOrder.set(
            r.orderId,
            r.originalTotal != null ? Number(r.originalTotal) : null,
          );
        }
      }
      const orderRows = orderList
        .filter((o) => o.vendorId === v.id && isSoldOrderStatus(o.status))
        .map((o) => ({
          vendorId: v.id,
          status: o.status,
          createdAt: o.createdAt,
          total: employeeOrderCollected({
            status: o.status,
            paymentMethod: o.paymentMethod ?? null,
            paymentStatus: o.paymentStatus,
            total: Number(o.total),
            subtotal: Number(o.subtotal),
            cashOnDeliveryFee: Number(
              o.cashOnDeliveryFee ?? o.deliveryFee ?? 0,
            ),
            originalTotal: origByOrder.get(o.id) ?? null,
            paymentModeSnapshot: o.paymentModeSnapshot ?? null,
            amountDueNow: o.amountDueNow ?? null,
            balanceDue: o.balanceDue ?? null,
            balancePaidAt: o.balancePaidAt ?? null,
          }),
        }));
      const bookingRows = bookings
        .filter((b) => b.vendorId === v.id && isSoldBookingStatus(b.status))
        .flatMap((b) =>
          bookingPaymentParts({
            paidAmount: Number(b.paidAmount ?? 0),
            paidOnlineAmount: Number(b.paidOnlineAmount ?? 0),
            walletCreditApplied: Number(b.walletCreditApplied ?? 0),
            paidCashAmount: Number(b.paidCashAmount ?? 0),
            paidAt: b.paidAt ?? null,
            balancePaidAt: b.balancePaidAt ?? null,
          }).flatMap((part) => {
            const at = part.at ?? b.paidAt ?? b.createdAt;
            if (range.start && at < range.start) return [];
            if (range.end && at > range.end) return [];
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
      const refundPartRows = refundsInRange
        .filter((r) => r.vendorId === v.id)
        .map((r) => ({
          vendorId: v.id,
          amount: Number(r.amount),
          at: r.reviewedAt ?? r.createdAt,
        }));
      total = round2(
        total +
          computeEmployeeCommission(
            [...orderRows, ...bookingRows],
            refundPartRows,
            rates,
          ).commission,
      );
    }
    return total;
  }

  // ---- شغل التوصيل في التقارير المالية (فكرة 2 — أحمد 2026-12-10:
  // «شغل الموظفين بيصب في تقارير التاجر»): توصيلات مناديب الشركة
  // المنفذة تنعكس في تقرير الشركة (التاجر) وفي كشف المندوب نفسه وفي
  // تقرير المالك، والحر في كشفه المنفصل — كلها من صفوف القاعدة
  // نفسها وبنفس حساب كشف المندوب (computeCourierStatement)، فالأرقام
  // تتطابق رقمًا برقم بين التقارير. قسم تفصيلي مستقل: أجر التوصيل
  // موجود أصلًا في سطر الطلب (deliveryFee) فلا يدخل totals مرة
  // تانية — مفيش ازدواج، ومفيش شغل موظف يضيع من تقرير تاجره.
  private async deliveryWorkSection(
    scope: FinanceScope,
    range: { from: string | null; to: string | null },
    // بند 9: الفلاتر الضيقة تسري على قسم شغل التوصيل كالسطور —
    // فلتر بلا مطابقة يعطي قسمًا فارغًا لا ممتلئًا.
    narrow?: ResolvedReportFilters | null,
  ) {
    const empty = {
      companies: [] as DeliveryCompanySection[],
      freelance: [] as DeliveryCourierRow[],
      totals: {
        deliveredCount: 0,
        feesEarned: 0,
        cashHeldOwed: 0,
        companyFees: 0,
        freelanceFees: 0,
      },
    };
    if (scope.kind === 'customer') return empty;
    // نطاق الشركات/المناديب حسب الطالب: المالك الكل، التاجر شركات
    // أنشطته بس، المندوب نفسه بس.
    let companies = await this.companies.find();
    if (scope.vendorIds) {
      companies = companies.filter(
        (c) => c.vendorId && (scope.vendorIds ?? []).includes(c.vendorId),
      );
    }
    const companyIds = new Set(companies.map((c) => c.id));
    // شركة نصية بلا companyId (صفوف قديمة: الاسم في courier.company
    // بس): تُطابَق بالاسم المطبّع مع شركة في النطاق، وإلا قسم
    // شركة مستقل باسمها النصي — أجرتها لا تختفي من الإجماليات
    // (كانت لا شركة ولا حر، فتخرج من companyFees+freelanceFees).
    const normCompany = (n: string | null | undefined) =>
      (n ?? '')
        .trim()
        .replace(/^شركة\s+/, '')
        .trim()
        .toLowerCase();
    const companyByName = new Map(
      companies
        .filter((c) => normCompany(c.name))
        .map((c) => [normCompany(c.name), c]),
    );
    const effectiveCompanyId = (c: {
      companyId?: string | null;
      company?: string | null;
    }) =>
      (c.companyId && companyIds.has(c.companyId) ? c.companyId : null) ??
      (normCompany(c.company)
        ? (companyByName.get(normCompany(c.company))?.id ?? null)
        : null);
    let courierRows = await this.couriers.find();
    if (scope.vendorIds) {
      courierRows = courierRows.filter((c) => effectiveCompanyId(c));
    } else if (scope.kind === 'courier') {
      courierRows = courierRows.filter((c) => c.id === scope.courierId);
      companies = companies.filter((c) =>
        courierRows.some((x) => effectiveCompanyId(x) === c.id),
      );
    }
    if (narrow?.courierIds) {
      const keep = new Set(narrow.courierIds);
      courierRows = courierRows.filter((c) => keep.has(c.id));
      companies = companies.filter((co) =>
        courierRows.some((c) => effectiveCompanyId(c) === co.id),
      );
    }
    if (narrow?.vendorNameIds) {
      // شركة بائع خارج الفلتر لا تظهر؛ مناديبها قد يسلّمون لطلبات
      // البائع المفلتر فتبقى صفوفهم بأرقام التوصيلات المفلترة فقط.
      companies = companies.filter(
        (co) => co.vendorId && narrow.vendorNameIds!.has(co.vendorId),
      );
    }
    if (!courierRows.length && !companies.length) return empty;
    const courierIds = courierRows.map((c) => c.id);
    const deliveries = courierIds.length
      ? (
          await this.deliveries.find({
            where: { courierId: In(courierIds), status: 'delivered' },
          })
        ).filter((d) => !!d.deliveredAt)
      : [];
    const orderIds = [
      ...new Set(
        deliveries.flatMap((d) => [d.orderId, ...(d.groupOrderIds ?? [])]),
      ),
    ];
    const orders = orderIds.length
      ? await this.orders.find({ where: orderIds.map((id) => ({ id })) })
      : [];
    const orderById = new Map(orders.map((o) => [o.id, o]));
    const deliveriesFiltered = narrow
      ? deliveries.filter((d) => {
          const group = (
            d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId]
          )
            .map((id) => orderById.get(id))
            .filter(Boolean) as Order[];
          // adv-extra P2-4: a group delivery belongs to EVERY member
          // order — vendor/customer filters match if ANY member does
          // (admin EXISTS semantics), not only group[0]. The fee is
          // per-job (no per-order split stored), so a matching job
          // keeps its whole fee, exactly like the admin aggregate.
          // Time stays deliveredAt: this is the courier-work
          // statement, earned at delivery (range is deliveredAt too).
          const vendorOk =
            !narrow.vendorNameIds ||
            group.some(
              (o) => o.vendorId && narrow.vendorNameIds!.has(o.vendorId),
            );
          const customerOk =
            !narrow.customerIds ||
            group.some((o) => narrow.customerIds!.includes(o.userId));
          return (
            vendorOk &&
            customerOk &&
            financeRowMatches(
              { ...narrow, vendorNameIds: null, customerIds: null },
              {
                vendorId: null,
                customerId: null,
                courierId: d.courierId ?? null,
                companyId: null,
                time: timeStr(d.deliveredAt),
              },
            )
          );
        })
      : deliveries;
    const users = courierRows.length
      ? await this.users.find({
          where: courierRows.map((c) => ({ id: c.userId })),
        })
      : [];
    const nameByUser = new Map(users.map((u) => [u.id, u.fullName]));
    const companyById = new Map(companies.map((c) => [c.id, c]));
    const perCourier = courierRows.map((c) => {
      const mine = deliveriesFiltered.filter((d) => d.courierId === c.id);
      const st = computeCourierStatement(
        mine.map((d) => {
          const anchor = orderById.get(d.orderId);
          const group = (
            d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId]
          )
            .map((id) => orderById.get(id))
            .filter(Boolean) as Order[];
          const cashHeldTotal = group.reduce(
            (sum, o) => sum + courierCashHeldForOrder(o),
            0,
          );
          return {
            deliveryId: d.id,
            orderId: d.orderId,
            orderNumber: anchor?.orderNumber ?? null,
            vendorId: anchor?.vendorId ?? null,
            vendorName: null,
            fee: Number(d.fee),
            deliveredAt: d.deliveredAt!,
            orderPaymentStatus:
              cashHeldTotal > 0
                ? 'pending_cod'
                : (anchor?.paymentStatus ?? null),
            orderTotal: cashHeldTotal,
          };
        }),
        { from: range.from, to: range.to },
      );
      const effCompanyId = effectiveCompanyId(c);
      const company = effCompanyId ? companyById.get(effCompanyId) : undefined;
      return {
        courierId: c.id,
        userId: c.userId,
        name: nameByUser.get(c.userId) ?? '',
        companyId: effCompanyId,
        companyName: company?.name ?? (c.company?.trim() || null),
        affiliationLabel: company
          ? `شركة ${company.name.replace(/^شركة\s+/, '')}`
          : c.company?.trim()
            ? `شركة ${c.company.trim().replace(/^شركة\s+/, '')}`
            : 'حر',
        freelance: !effCompanyId && !c.company?.trim(),
        deliveredCount: st.totals.deliveredCount,
        feesEarned: st.totals.feesEarned,
        cashHeldOwed: st.totals.cashHeldOwed,
        netPosition: st.totals.netPosition,
      };
    });
    const companySections = companies.map((company) => {
      const mine = perCourier.filter((r) => r.companyId === company.id);
      return {
        companyId: company.id,
        companyName: company.name,
        vendorId: company.vendorId ?? null,
        ownerUserId: company.ownerUserId ?? null,
        couriers: mine,
        totals: {
          deliveredCount: mine.reduce((s, r) => s + r.deliveredCount, 0),
          feesEarned: round2(mine.reduce((s, r) => s + r.feesEarned, 0)),
          cashHeldOwed: round2(mine.reduce((s, r) => s + r.cashHeldOwed, 0)),
        },
      };
    });
    // أقسام شركات نصية بلا صف شركة مطابق (مالك/مندوب): قسم لكل اسم.
    const textOnly = perCourier.filter((r) => !r.companyId && !r.freelance);
    const textSections = [
      ...new Set(textOnly.map((r) => normCompany(r.companyName))),
    ].map((key) => {
      const mine = textOnly.filter((r) => normCompany(r.companyName) === key);
      return {
        companyId: null as string | null,
        companyName: mine[0]?.companyName ?? key,
        vendorId: null as string | null,
        ownerUserId: null as string | null,
        couriers: mine,
        totals: {
          deliveredCount: mine.reduce((s, r) => s + r.deliveredCount, 0),
          feesEarned: round2(mine.reduce((s, r) => s + r.feesEarned, 0)),
          cashHeldOwed: round2(mine.reduce((s, r) => s + r.cashHeldOwed, 0)),
        },
      };
    });
    const allCompanySections = (
      narrow
        ? [...companySections, ...textSections].map((sec) => ({
            ...sec,
            couriers: sec.couriers.filter((r) => r.deliveredCount > 0),
          }))
        : [...companySections, ...textSections]
    ).filter((sec) => !narrow || sec.couriers.length > 0);
    const freelance = perCourier.filter(
      (r) => r.freelance && (!narrow || r.deliveredCount > 0),
    );
    const companyFees = round2(
      allCompanySections.reduce((s, c) => s + c.totals.feesEarned, 0),
    );
    const freelanceFees = round2(
      freelance.reduce((s, r) => s + r.feesEarned, 0),
    );
    return {
      companies: allCompanySections,
      freelance,
      totals: {
        deliveredCount: perCourier.reduce((s, r) => s + r.deliveredCount, 0),
        feesEarned: round2(companyFees + freelanceFees),
        cashHeldOwed: round2(
          perCourier
            .filter((r) => !narrow || r.deliveredCount > 0)
            .reduce((s, r) => s + r.cashHeldOwed, 0),
        ),
        companyFees,
        freelanceFees,
      },
    };
  }

  // ---- GET /finance/vendor-account ----
  /** دفع المستحقات (أحمد 2026-12-08): حساب التاجر على السيستم =
   *  مبيعاته (المدفوع فعلًا من طلبات/حجوزات، بعد المرتجعات المعتمدة)
   *  − اشتراكاته المدفوعة − عمولاته المدفوعة. كل دفعة مستحقات
   *  مؤكدة صف في دفتر المدفوعات، فتُطرح هنا كقيد سالب (مثل
   *  المرتجع). قبل التأكيد لا خصم: الإيصالات المعلقة لا تظهر هنا
   *  إطلاقًا. التاجر يرى أنشطته فقط؛ المالك/الموظف (admin.reports)
   *  يرى الكل أو نشاطًا واحدًا عبر vendorId. العميل/المندوب 403. */
  async vendorAccount(
    user: AuthedUser,
    q: {
      vendorId?: string;
      limit?: unknown;
      offset?: unknown;
      page?: unknown;
    },
  ) {
    const scope = await this.resolveScope(user);
    if (scope.kind === 'customer' || scope.kind === 'courier') {
      throw new ForbiddenException('عرض حساب النشاط للتجار ومالك المنصة بس');
    }
    let vendorIds: string[];
    if (scope.kind === 'vendor') {
      vendorIds = scope.vendorIds ?? [];
      if (q.vendorId && !vendorIds.includes(q.vendorId)) {
        throw new ForbiddenException('النشاط ده مش بتاعك');
      }
      if (q.vendorId) vendorIds = [q.vendorId];
    } else if (q.vendorId) {
      const v = await this.vendors.findOne({ where: { id: q.vendorId } });
      if (!v) throw new NotFoundException('النشاط غير موجود');
      vendorIds = [q.vendorId];
    } else {
      // Coverage-API P2-4: the no-vendorId platform read pages the
      // VENDORS (default 100, max 500) instead of loading every
      // activity plus all its orders/bookings into memory. A named
      // vendorId (the frontend's path) is unchanged.
      const pg = parsePagination(q, 100, 500);
      vendorIds = (
        await this.vendors.find({
          order: { createdAt: 'ASC' },
          take: pg.take,
          skip: pg.skip,
          select: { id: true },
        })
      ).map((v) => v.id);
    }
    if (!vendorIds.length) return { vendors: [] };
    const refunds = await this.approvedRefundMap(
      {
        kind: 'vendor',
        vendorIds,
        customerId: null,
        courierId: null,
        isOwnerLike: false,
      },
      { start: null, end: null },
    );
    /* Capacity-debt (capacity-adv5 P1-2): narrow columns on every
     * read (orders/bookings/vendors carry receipt/photo data URLs),
     * orphan bookings resolved by a SQL JOIN filtered to the
     * scoped vendors (was: every orphan booking + every resource
     * in JS), subscription/commission paid totals as a SQL GROUP
     * BY, and ONE pass over orders/bookings accumulating per
     * vendor (was filter-per-vendor: O(vendors x rows)). The
     * per-vendor round2 accumulation order is unchanged. */
    const orderList = await this.orders.find({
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
        paymentModeSnapshot: true,
        amountDueNow: true,
        balanceDue: true,
        balancePaidAt: true,
      },
    });
    const bookingList = await this.bookings.find({
      where: vendorIds.map((id) => ({ vendorId: id })),
      select: {
        id: true,
        vendorId: true,
        status: true,
        paymentStatus: true,
        totalPrice: true,
        paidAmount: true,
      },
    });
    // الحجوزات اليتيمة (vendorId null — G1) تُنسب عبر المورد، كما
    // يفعل التقرير، حتى لا تضيع مبيعاتها من الحساب.
    const resolvedVendorByBooking = new Map<string, string>();
    const orphanRows = await this.bookings
      .createQueryBuilder('b')
      .innerJoin(
        'bookable_resources',
        'res',
        'res.id::text = b."resourceId"::text',
      )
      .select([
        'b.id AS id',
        'b.status AS status',
        'b."paymentStatus" AS "paymentStatus"',
        'b."totalPrice" AS "totalPrice"',
        'b."paidAmount" AS "paidAmount"',
        'res."vendorId" AS "resolvedVendorId"',
      ])
      .where('b."vendorId" IS NULL')
      .andWhere('res."vendorId" IN (:...vids)', { vids: vendorIds })
      .getRawMany<{
        id: string;
        status: string;
        paymentStatus: string;
        totalPrice: string;
        paidAmount: string | null;
        resolvedVendorId: string;
      }>();
    for (const b of orphanRows) {
      resolvedVendorByBooking.set(b.id, b.resolvedVendorId);
      bookingList.push(b as never);
    }
    const payAgg = await this.subPayments
      .createQueryBuilder('p')
      .select('p.vendorId', 'vendorId')
      .addSelect('p.kind', 'kind')
      .addSelect('COALESCE(SUM(p.amount), 0)', 'total')
      .where('p."vendorId" IN (:...vids)', { vids: vendorIds })
      .groupBy('p.vendorId')
      .addGroupBy('p.kind')
      .getRawMany<{ vendorId: string; kind: string; total: string }>();
    const paidByVendorKind = new Map<string, number>();
    for (const r of payAgg)
      paidByVendorKind.set(`${r.vendorId}|${r.kind}`, Number(r.total ?? 0));
    const vendorRows = await this.vendors.find({
      where: vendorIds.map((id) => ({ id })),
      select: { id: true, nameAr: true },
    });
    const vendorById = new Map(vendorRows.map((v) => [v.id, v]));
    const _dw = await this.deliveryWorkSection(
      {
        kind: 'vendor',
        vendorIds,
        customerId: null,
        courierId: null,
        isOwnerLike: false,
      },
      { from: null, to: null },
    );
    const deliveryWorkByVendor = new Map(
      _dw.companies
        .filter((c) => c.vendorId)
        .map((c) => [c.vendorId as string, c]),
    );
    const accByVendor = new Map<
      string,
      { sales: number; returns: number }
    >();
    const acc = (vid: string) => {
      let a = accByVendor.get(vid);
      if (!a) {
        a = { sales: 0, returns: 0 };
        accByVendor.set(vid, a);
      }
      return a;
    };
    for (const o of orderList) {
      if (!o.vendorId) continue;
      const m = orderMoney({
        status: o.status,
        paymentMethod: o.paymentMethod ?? null,
        paymentStatus: o.paymentStatus,
        total: Number(o.total),
        subtotal: Number(o.subtotal),
        cashOnDeliveryFee: Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0),
        approvedRefundAmount: refunds.get(`o:${o.id}`)?.amount ?? 0,
        // تدقيق 2026-12-10: paid هو المستلم فعلًا (لقطة الأصلي
        // للجزئي) — بلا اللقطة كان المرتجع الجزئي يُخصم مرتين
        // من رصيد حساب التاجر (total مقلَّل + returns).
        paidTotal: refunds.get(`o:${o.id}`)?.originalTotal ?? undefined,
        paymentModeSnapshot: o.paymentModeSnapshot ?? null,
        amountDueNow: o.amountDueNow ?? null,
        balanceDue: o.balanceDue ?? null,
        balancePaidAt: o.balancePaidAt ?? null,
        commissionRate: 0,
        commissionAccrues: false,
      });
      const a = acc(o.vendorId);
      a.sales = round2(a.sales + m.paid);
      a.returns = round2(a.returns + m.refunded);
    }
    for (const b of bookingList) {
      const vid =
        (b.vendorId ?? null) ?? resolvedVendorByBooking.get(b.id) ?? null;
      if (!vid) continue;
      const m = bookingMoney({
        status: b.status,
        paymentStatus: b.paymentStatus,
        totalPrice: Number(b.totalPrice),
        paidAmount: Number(b.paidAmount ?? 0),
        approvedRefundAmount: refunds.get(`b:${b.id}`)?.amount ?? 0,
      });
      const a = acc(vid);
      a.sales = round2(a.sales + m.paid);
      a.returns = round2(a.returns + m.refunded);
    }
    const vendors = vendorIds.map((vid) => {
      const { sales, returns } = accByVendor.get(vid) ?? {
        sales: 0,
        returns: 0,
      };
      const subscriptionPaid = round2(
        paidByVendorKind.get(`${vid}|subscription`) ?? 0,
      );
      const commissionPaid = round2(
        paidByVendorKind.get(`${vid}|commission`) ?? 0,
      );
      const accountBalance = round2(
        sales - returns - subscriptionPaid - commissionPaid,
      );
      return {
        vendorId: vid,
        vendorName: vendorById.get(vid)?.nameAr ?? null,
        sales,
        returns,
        subscriptionPaid,
        commissionPaid,
        accountBalance,
        // شغل مناديب الشركة (إن كان النشاط شركة توصيل) — قسم مستقل
        // بأرقام القاعدة نفسها، لا يدخل accountBalance (أجر التوصيل
        // كاش عند العميل/المندوب، مش مبيعات محتجزة عند المنصة).
        deliveryWork: deliveryWorkByVendor.get(vid) ?? null,
      };
    });
    return { vendors };
  }

  // ---- GET /finance/report ----
  // التقرير المالي الشامل (S1): سطور مباعة/معلّقة/مستردة بتفصيل كل سطر + إجماليات الفترة + الربح؛ النطاق يُفرض من الخادم (المالك الكل، والتاجر/العميل/المندوب بياناته فقط).
  /** Resolve narrow finance filters (null = none supplied). Scope is
   *  already enforced by resolveScope; filters only narrow the
   *  caller's own scoped rows, so a vendor/customer/courier can never
   *  widen into someone else's money by naming them — they just get
   *  an empty slice. Invalid clock values are a 400, never ignored. */
  private async resolveFinanceFilters(
    opts: FinanceFilterOpts,
  ): Promise<ResolvedReportFilters | null> {
    try {
      if (!hasNarrowReportFilters(opts)) return null;
    } catch {
      // adv-extra P2-3: repeated/bracket filter param = Arabic 400.
      throw new BadRequestException(
        'فلتر التقرير لازم يكون قيمة واحدة — شيل التكرار وحاول تاني',
      );
    }
    if (!hasNarrowReportFilters(opts)) return null;
    // Capacity P1-4: any narrow filter used to load 5 FULL tables
    // (incl. password hashes / payment details) to build name maps.
    // Load only the tables the supplied filters actually consult,
    // with only the columns resolveReportFilters reads.
    const needVendors = !!(
      opts.vendorName?.trim() ||
      opts.activity?.trim() ||
      opts.activityId?.trim() ||
      opts.vendorId?.trim() ||
      opts.ownerId?.trim() ||
      opts.category?.trim()
    );
    const needUsers = !!(
      opts.vendorName?.trim() ||
      opts.customerId?.trim() ||
      opts.customerName?.trim() ||
      opts.courierName?.trim()
    );
    const needCouriers = !!(
      opts.courierId?.trim() ||
      opts.courierName?.trim() ||
      opts.companyId?.trim() ||
      opts.companyName?.trim() ||
      opts.company?.trim()
    );
    const needCompanies = !!(
      opts.companyId?.trim() ||
      opts.companyName?.trim() ||
      opts.company?.trim()
    );
    const [vendors, users, couriers, companies, categories] = await Promise.all(
      [
        needVendors
          ? this.vendors.find({
              select: {
                id: true,
                ownerId: true,
                categoryId: true,
                nameAr: true,
                nameEn: true,
              },
            })
          : Promise.resolve([]),
        needUsers
          ? this.users.find({ select: { id: true, fullName: true } })
          : Promise.resolve([]),
        needCouriers
          ? this.couriers.find({
              select: {
                id: true,
                userId: true,
                company: true,
                companyId: true,
              },
            })
          : Promise.resolve([]),
        needCompanies
          ? this.companies.find({ select: { id: true, name: true } })
          : Promise.resolve([]),
        opts.category?.trim()
          ? this.categories.find({
              select: { id: true, slug: true, nameAr: true },
            })
          : Promise.resolve([]),
      ],
    );
    try {
      return resolveReportFilters(opts, {
        vendors,
        users,
        couriers,
        companies,
        categories,
      });
    } catch (e) {
      if ((e as Error).message.startsWith('INVALID_REPORT_FILTER_PARAM'))
        throw new BadRequestException(
          'فلتر التقرير لازم يكون قيمة واحدة — شيل التكرار وحاول تاني',
        );
      throw new BadRequestException(
        (e as Error).message === 'INVALID_CLOCK_RANGE'
          ? 'وقت البدء لازم يكون قبل وقت النهاية أو يساويه (HH:MM)'
          : 'الوقت لازم يكون بصيغة HH:MM (24 ساعة)',
      );
    }
  }

  async report(
    user: AuthedUser,
    q: {
      from?: string;
      to?: string;
      personType?: string;
      personId?: string;
    } & FinanceFilterOpts,
  ) {
    const scope = await this.resolveScope(user);
    const realCustomerScope =
      scope.kind === 'customer' || scope.kind === 'courier';
    const range = this.parseRange(q);

    // فلتر الشخص الذي يطلبه المالك (أو يرفضه لغير المالك).
    let person: {
      type: 'vendor' | 'customer';
      id: string;
      name: string;
    } | null = null;
    if (q.personId || q.personType) {
      if (scope.kind === 'customer' || scope.kind === 'courier') {
        // العميل/المندوب: personType/personId تُتجاهل — نطاقه هو نفسه.
      } else if (scope.kind === 'vendor') {
        if (q.personType === 'customer')
          throw new ForbiddenException('التاجر ماينفعش يعرض تقرير عميل');
        if (q.personId && !scope.vendorIds!.includes(q.personId)) {
          throw new ForbiddenException('النشاط ده مش من أنشطتك');
        }
        if (q.personId) {
          const v = await this.vendors.findOne({ where: { id: q.personId } });
          if (!v) throw new NotFoundException('النشاط غير موجود');
          person = { type: 'vendor', id: v.id, name: v.nameAr };
          scope.vendorIds = [v.id];
        }
      } else {
        // المالك/الموظف: شخص واحد أو كل الأشخاص من ذلك النوع.
        if (q.personId) {
          if (q.personType !== 'vendor' && q.personType !== 'customer') {
            throw new BadRequestException('نوع الشخص لازم يكون تاجر أو عميل');
          }
          if (!UUID_RE.test(q.personId))
            throw new NotFoundException('الشخص غير موجود');
          if (q.personType === 'vendor') {
            const v = await this.vendors.findOne({ where: { id: q.personId } });
            if (!v) throw new NotFoundException('النشاط غير موجود');
            person = { type: 'vendor', id: v.id, name: v.nameAr };
            scope.vendorIds = [v.id];
          } else {
            const u = await this.users.findOne({ where: { id: q.personId } });
            if (!u) throw new NotFoundException('العميل غير موجود');
            person = { type: 'customer', id: u.id, name: u.fullName };
            scope.kind = 'customer';
            scope.customerId = u.id;
          }
        } else if (q.personType === 'vendor' || q.personType === 'customer') {
          // نوع فقط بلا معرّف: لا قيد إضافي على السطور — التقرير
          // يشمل الجميع، والواجهة تبرز التجميع المناسب من
          // byVendor/byCustomer. (لا يُمس scope.kind هنا: تغييره
          // كان يفرغ vendorRows فتضيع أسماء الأنشطة من السطور.)
          person = null;
        }
      }
    }

    const globalPct = await this.globalCommissionPercent();
    const refunds = await this.approvedRefundMap(scope, range);

    // خريطة النشاطات في النطاق: النسبة الفعالة + النموذج (F8).
    // المالك/الموظف: كل الأنشطة. التاجر: أنشطته. العميل/المندوب:
    // بلا قائمة مسبقة — أنشطة سطوره تُحمل بعد بناء السطور أدناه
    // (أسماء فقط، لعرضها في سطوره).
    // Capacity P1-4: terms/name/category columns only — full vendor
    // rows (payment details etc.) never cross the pooler for a report.
    const vendorSelect = {
      id: true,
      nameAr: true,
      categoryId: true,
      revenueModel: true,
      commissionPercent: true,
      commissionExplicit: true,
      carsKind: true,
    } as const;
    const vendorRows = scope.vendorIds
      ? await this.vendors.find({
          where: scope.vendorIds.map((id) => ({ id })),
          select: vendorSelect,
        })
      : scope.isOwnerLike
        ? await this.vendors.find({ select: vendorSelect })
        : [];
    const vendorById = new Map(vendorRows.map((v) => [v.id, v]));
    const vendorSlugs = await this.slugByVendorId(vendorRows);
    const vendorHistories = await this.loadTermsHistory(
      vendorRows.map((v) => v.id),
    );
    const vendorTerms = new Map(
      vendorRows.map((v) => [
        v.id,
        this.vendorTermsFor(
          v,
          vendorSlugs.get(v.id) ?? null,
          globalPct,
          vendorHistories.get(v.id) ?? [],
        ),
      ]),
    );

    const between = this.between(range.start, range.end);
    const lines: ReportLine[] = [];
    // Capacity P1-4: hard scan cap per source table (orders /
    // bookings / subscription payments). A no-date owner report
    // previously loaded every row + item into memory and built an
    // unbounded response. Newest REPORT_SCAN_CAP rows per source
    // are reported; `truncated`/`scanCap` in the response say so
    // explicitly (never a silent partial total) — narrow by date
    // range for an exact slice.
    const REPORT_SCAN_CAP = 20000;
    let reportTruncated = false;

    // ---- الطلبات (ليست للمندوب — المندوب يرى مهام التوصيل فقط) ----
    // PERF — orderList/itemsByOrder مرفوعتان خارج الكتلة حتى يعيد
    // byProduct استخدامها بدل إعادة تحميل الطلبات المباعة وعناصرها.
    let orderList: Order[] = [];
    let itemsByOrder = new Map<string, OrderItem[]>();
    if (scope.kind !== 'courier') {
      const orderWhere: Record<string, unknown>[] = [];
      const createdAt = between
        ? Between(between.start, between.end)
        : undefined;
      if (scope.vendorIds) {
        for (const id of scope.vendorIds)
          orderWhere.push({
            vendorId: id,
            ...(createdAt ? { createdAt } : {}),
          });
      } else if (scope.kind === 'customer' && scope.customerId) {
        orderWhere.push({
          userId: scope.customerId,
          ...(createdAt ? { createdAt } : {}),
        });
      } else if (createdAt) {
        orderWhere.push({ createdAt });
      }
      // personType=customer للمالك بلا personId: كل العملاء = بلا قيد إضافي.
      orderList = orderWhere.length
        ? await this.orders.find({
            where: orderWhere as never,
            order: { createdAt: 'DESC', id: 'DESC' },
            take: REPORT_SCAN_CAP + 1,
          })
        : await this.orders.find({
            order: { createdAt: 'DESC', id: 'DESC' },
            take: REPORT_SCAN_CAP + 1,
          });
      if (orderList.length > REPORT_SCAN_CAP) {
        reportTruncated = true;
        orderList = orderList.slice(0, REPORT_SCAN_CAP);
      }
      const orderIds = orderList.map((o) => o.id);
      const items: OrderItem[] = [];
      for (let i = 0; i < orderIds.length; i += 1000) {
        items.push(
          ...(await this.orderItems.find({
            where: { orderId: In(orderIds.slice(i, i + 1000)) },
          })),
        );
      }
      // شروط أنشطة هذه الطلبات قبل بناء السطور (العمولة تُحسب منها).
      await this.ensureVendorTerms(
        orderList.map((o) => o.vendorId),
        vendorById,
        vendorTerms,
        globalPct,
      );
      itemsByOrder = new Map<string, OrderItem[]>();
      for (const it of items) {
        const arr = itemsByOrder.get(it.orderId) ?? [];
        arr.push(it);
        itemsByOrder.set(it.orderId, arr);
      }
      const userIds = [...new Set(orderList.map((o) => o.userId))];
      const orderUsers = userIds.length
        ? await this.users.find({ where: userIds.map((id) => ({ id })) })
        : [];
      const userById = new Map(orderUsers.map((u) => [u.id, u]));
      for (const o of orderList) {
        const its = itemsByOrder.get(o.id) ?? [];
        const terms =
          o.vendorId && vendorById.has(o.vendorId)
            ? vendorTerms.get(o.vendorId ?? '')!
            : {
                rate: 0,
                model: 'subscription' as const,
                accrues: false,
                orderEligible: false,
                rentalEligible: false,
                history: [],
                reason: 'اشتراك فقط — لا عمولة',
              };
        // قرار منتج 3 — لقطة الطلب تغلب شروط التاجر الحالية: طلب
        // أُنشئ قبل تغيير النموذج/النسبة يفضل على لقطته (لا رجعية).
        // طلب قديم بلا لقطة (null) يُحسب بالشروط الحالية كما كان.
        // R1-D301: بوابة الاستحقاق فوق اللقطة — طلب قسم غير مستحق
        // (لقطة قديمة خاطئة) عمولته 0 ولا يُعاد كتابة صفه.
        const { rate, accrues } = this.commissionTermsAt(
          terms,
          terms.orderEligible,
          o.commissionRateSnapshot,
          o.commissionAccruesSnapshot,
          o.createdAt,
        );
        const refundEntry = refunds.get(`o:${o.id}`);
        const refunded = refundEntry?.amount ?? 0;
        const money = orderMoney({
          status: o.status,
          paymentMethod: o.paymentMethod ?? null,
          paymentStatus: o.paymentStatus,
          total: Number(o.total),
          subtotal: Number(o.subtotal),
          cashOnDeliveryFee: Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0),
          approvedRefundAmount: refunded,
          // المرتجع السالب: paid هو المال المستلم فعلًا (لقطة الإجمالي
          // الأصلي للجزئي) — لا الإجمالي المقلَّل بعد القبول الجزئي.
          paidTotal: refundEntry?.originalTotal ?? undefined,
          paymentModeSnapshot: o.paymentModeSnapshot ?? null,
          amountDueNow: o.amountDueNow ?? null,
          balanceDue: o.balanceDue ?? null,
          balancePaidAt: o.balancePaidAt ?? null,
          commissionRate: rate,
          commissionAccrues: accrues,
        });
        const cu = userById.get(o.userId);
        lines.push({
          ...money,
          kind: 'order',
          no: o.orderNumber,
          date: dayStr(o.createdAt) ?? '',
          time: timeStr(o.createdAt),
          item: its.length ? its.map((i) => i.nameSnapshot).join('، ') : 'طلب',
          vendorId: o.vendorId,
          vendorName: vendorById.get(o.vendorId ?? '')?.nameAr ?? null,
          customerId: o.userId,
          customerName: cu?.fullName ?? null,
          customerPhone: cu?.phone ?? null,
          quantity: its.reduce((s, i) => s + Number(i.quantity ?? 0), 0),
          amount: round2(
            Number(o.total) + Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0),
          ),
          itemsAmount: round2(Number(o.subtotal)),
          deliveryFee: round2(
            Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0),
          ),
          discount: round2(Number(o.discount ?? 0)),
          couponCode: o.couponCode ?? null,
          paymentMethod:
            PAYMENT_METHOD_AR[o.paymentMethod ?? ''] ?? o.paymentMethod ?? '',
          status: ORDER_STATUS_AR[o.status] ?? o.status,
          bucket: orderBucket(o.status, refunded),
          // النسبة المعروضة هي اللي اتحسبت بيها العمولة (اللقطة).
          commissionRate: rate,
          commissionModel: terms.model,
        });
      }
    }

    const bookingIdsInReport = new Set<string>();
    // ---- الحجوزات (ليست للمندوب) ----
    if (scope.kind !== 'courier') {
      const createdAt = between
        ? Between(between.start, between.end)
        : undefined;
      let bookingList: Booking[];
      if (scope.vendorIds) {
        // الحجز يعرف نشاطه مباشرة أو عبر المورد.
        const resList = await this.resources.find({
          where: scope.vendorIds.map((id) => ({ vendorId: id })),
        });
        const resIds = new Set(resList.map((r) => r.id));
        const direct = await this.bookings.find({
          where: scope.vendorIds.map((id) => ({
            vendorId: id,
            ...(createdAt ? { createdAt } : {}),
          })),
          order: { createdAt: 'DESC', id: 'DESC' },
          take: REPORT_SCAN_CAP + 1,
        });
        const viaRes = resIds.size
          ? await this.bookings.find({
              where: [...resIds].map((id) => ({
                resourceId: id,
                ...(createdAt ? { createdAt } : {}),
              })),
              order: { createdAt: 'DESC', id: 'DESC' },
              take: REPORT_SCAN_CAP + 1,
            })
          : [];
        const directIds = new Set(direct.map((d) => d.id));
        bookingList = [
          ...direct,
          ...viaRes.filter((b) => !directIds.has(b.id)),
        ];
        if (bookingList.length > REPORT_SCAN_CAP) {
          reportTruncated = true;
          bookingList = bookingList.slice(0, REPORT_SCAN_CAP);
        }
      } else if (scope.kind === 'customer' && scope.customerId) {
        bookingList = await this.bookings.find({
          where: {
            userId: scope.customerId,
            ...(createdAt ? { createdAt } : {}),
          },
          order: { createdAt: 'DESC', id: 'DESC' },
          take: REPORT_SCAN_CAP + 1,
        });
      } else {
        bookingList = await this.bookings.find({
          where: createdAt ? { createdAt } : {},
          order: { createdAt: 'DESC', id: 'DESC' },
          take: REPORT_SCAN_CAP + 1,
        });
      }
      if (bookingList.length > REPORT_SCAN_CAP) {
        reportTruncated = true;
        bookingList = bookingList.slice(0, REPORT_SCAN_CAP);
      }
      const resIds2 = [
        ...new Set(
          bookingList.map((b) => b.resourceId).filter((x): x is string => !!x),
        ),
      ];
      const resRows = resIds2.length
        ? await this.resources.find({ where: resIds2.map((id) => ({ id })) })
        : [];
      const resById = new Map(resRows.map((r) => [r.id, r]));
      const prodIds = [
        ...new Set(
          bookingList.map((b) => b.productId).filter((x): x is string => !!x),
        ),
      ];
      const prodRows = prodIds.length
        ? await this.products.find({ where: prodIds.map((id) => ({ id })) })
        : [];
      const prodById = new Map(prodRows.map((p) => [p.id, p]));
      // شروط أنشطة هذه الحجوزات قبل بناء السطور.
      await this.ensureVendorTerms(
        bookingList.map(
          (b) =>
            b.vendorId ??
            (b.resourceId ? resById.get(b.resourceId)?.vendorId : null),
        ),
        vendorById,
        vendorTerms,
        globalPct,
      );
      const bUserIds = [...new Set(bookingList.map((b) => b.userId))];
      const bUsers = bUserIds.length
        ? await this.users.find({ where: bUserIds.map((id) => ({ id })) })
        : [];
      const bUserById = new Map(bUsers.map((u) => [u.id, u]));
      for (const b of bookingList) {
        bookingIdsInReport.add(b.id);
        const r = b.resourceId ? resById.get(b.resourceId) : undefined;
        const p = b.productId ? prodById.get(b.productId) : undefined;
        const vId = b.vendorId ?? r?.vendorId ?? null;
        const refunded = refunds.get(`b:${b.id}`)?.amount ?? 0;
        // قرار منتج 3 — لقطة الحجز تغلب شروط التاجر الحالية (نفس
        // الطلبات): حجز أُنشئ قبل تغيير النموذج/النسبة يفضل على
        // لقطته (لا رجعية). حجز قديم بلا لقطة (null) يُحسب بالشروط
        // الحالية كما كان. العمولة أصلًا لتأجير السيارات بس — باقي
        // الحجوزات لقطتها 0/لا تستحق (اشتراك فقط).
        const bTerms =
          vId && vendorById.has(vId)
            ? vendorTerms.get(vId)!
            : {
                rate: 0,
                model: 'subscription' as const,
                accrues: false,
                orderEligible: false,
                rentalEligible: false,
                history: [],
                reason: 'اشتراك فقط — لا عمولة',
              };
        // R1-D203/D301: عمولة الحجز لتأجير السيارات بس (نوع المورد
        // rental — لقطة resourceType أو نوع المورد نفسه للقديم).
        // أي حجز آخر 0 حتى لو لقطته القديمة true.
        const bEligible = bookingCommissionEligible(b.resourceType ?? r?.type);
        const { rate: bRate, accrues: bAccrues } = this.commissionTermsAt(
          bTerms,
          bEligible,
          b.commissionRateSnapshot,
          b.commissionAccruesSnapshot,
          b.createdAt,
        );
        const money = bookingMoney({
          status: b.status,
          paymentStatus: b.paymentStatus,
          totalPrice: Number(b.totalPrice),
          paidAmount: Number(b.paidAmount ?? 0),
          approvedRefundAmount: refunded,
          commissionRate: bRate,
          commissionAccrues: bAccrues,
          // سياسة دفع التاجر — تقسيمة المدفوع/المعلّق حسب طريقة
          // التحصيل (Ahmed 2026-12-08 20:26/20:29/20:30). العربون
          // الفعلي: القاعة من المورد، والتقسيم من لقطة التاجر.
          paymentMethod: b.paymentMethod ?? null,
          balanceMethod: b.balanceMethod ?? null,
          paidOnlineAmount: Number(b.paidOnlineAmount ?? 0),
          walletCreditApplied: Number(b.walletCreditApplied ?? 0),
          paidCashAmount: Number(b.paidCashAmount ?? 0),
          balancePaidMethod: b.balancePaidMethod ?? null,
          // اللقطة أولًا — تعديل عربون المورد بعد الحجز لا
          // يغيّر تقسيمة المعلّق أونلاين/كاش لحجز قائم.
          depositAmount:
            b.vendorDepositAmount != null
              ? Number(b.vendorDepositAmount)
              : r?.type === 'hall'
                ? Number(r.depositAmount ?? 0)
                : 0,
        });
        const cu = bUserById.get(b.userId);
        lines.push({
          ...money,
          kind: 'booking',
          no: b.bookingNumber,
          date: dayStr(b.createdAt) ?? '',
          time: timeStr(b.createdAt),
          item: r?.nameAr ?? p?.nameAr ?? 'حجز',
          vendorId: vId,
          vendorName: vId ? (vendorById.get(vId)?.nameAr ?? null) : null,
          customerId: b.userId,
          customerName: cu?.fullName ?? null,
          customerPhone: cu?.phone ?? null,
          quantity: Number(b.hoursCount ?? 1),
          amount: round2(Number(b.totalPrice)),
          itemsAmount: round2(Number(b.totalPrice)),
          deliveryFee: 0,
          discount: 0,
          couponCode: null,
          paymentMethod:
            PAYMENT_METHOD_AR[b.paymentMethod ?? ''] ?? b.paymentMethod ?? '',
          status: BOOKING_STATUS_AR[b.status] ?? b.status,
          bucket: bookingBucket(b.status, refunded),
          commissionRate: bRate,
          commissionModel: bTerms.model,
        });
      }
    }

    // ---- استرداد عبر فترتين: طلب/حجز أُنشئ في فترة سابقة واستُرد
    // في هذه الفترة كان يختفي (السطر مصفّى بتاريخ الإنشاء والاسترداد
    // بتاريخ الاعتماد فلا يلتقيان). سطر استرداد مستقل بتاريخ الاعتماد:
    // paid صفر (لا إعادة عدّ لبيع الفترة السابقة)، refunded بالمبلغ،
    // netSales سالب، وعمولة سالبة تعكس عمولة الجزء المسترد — فيظهر
    // أثره في صافي المبيعات وربح المنصة في فترة الاسترداد نفسها.
    if (scope.kind !== 'courier' && refunds.size) {
      const orderIdsInReport = new Set(orderList.map((o) => o.id));
      const missingOrderIds = [...refunds.keys()]
        .filter((k) => k.startsWith('o:') && !orderIdsInReport.has(k.slice(2)))
        .map((k) => k.slice(2));
      const missingBookingIds = [...refunds.keys()]
        .filter(
          (k) => k.startsWith('b:') && !bookingIdsInReport.has(k.slice(2)),
        )
        .map((k) => k.slice(2));
      if (missingOrderIds.length) {
        const missOrders = await this.orders.find({
          where: missingOrderIds.map((id) => ({ id })),
        });
        await this.ensureVendorTerms(
          missOrders.map((o) => o.vendorId),
          vendorById,
          vendorTerms,
          globalPct,
        );
        const missUsers = await this.users.find({
          where: [...new Set(missOrders.map((o) => o.userId))].map((id) => ({
            id,
          })),
        });
        // Adv4 P2-6: status history decides whether a cancelled
        // order was EVER sold (commission accrued) — reversing
        // commission for a never-confirmed cancellation invents
        // negative commission.
        const historyByOrder = new Map<string, string[]>();
        try {
          const hist = await this.ds.getRepository(OrderStatusHistory).find({
            where: missOrders.map((o) => ({ orderId: o.id })),
          });
          for (const h of hist) {
            const arr = historyByOrder.get(h.orderId) ?? [];
            arr.push(h.status);
            historyByOrder.set(h.orderId, arr);
          }
        } catch {
          /* legacy fake without the table — receipt fallback */
        }
        const missUserById = new Map(missUsers.map((u) => [u.id, u]));
        for (const o of missOrders) {
          const entry = refunds.get(`o:${o.id}`)!;
          const terms =
            o.vendorId && vendorById.has(o.vendorId)
              ? vendorTerms.get(o.vendorId)!
              : {
                  rate: 0,
                  model: 'subscription' as const,
                  accrues: false,
                  orderEligible: false,
                  rentalEligible: false,
                  history: [],
                  reason: 'اشتراك فقط — لا عمولة',
                };
          const { rate, accrues } = this.commissionTermsAt(
            terms,
            terms.orderEligible,
            o.commissionRateSnapshot,
            o.commissionAccruesSnapshot,
            o.createdAt,
          );
          const cod = isCodPaymentMethod(o.paymentMethod);
          // Money-adversarial-2 P2: a full refund CANCELS a
          // non-delivered order, so isSoldOrderStatus alone made
          // the cross-period reversal 0 while the original
          // period kept the commission. A cancelled order whose
          // money was collected (paid/partially_paid/refunded)
          // reverses too, capped at what was collected.
          // Money-adversarial-3 P2-5: reversal base is what was
          // ACTUALLY collected (deposit only for an unpaid
          // split_online balance), and COD commission only ever
          // accrued on delivery — reversing it on a cancelled
          // COD order invented negative commission.
          const collectedForReversal = Math.min(
            entry.amount,
            orderCollectedAmount(o),
          );
          const reversal =
            collectedForReversal > 0 &&
            accrues &&
            (!cod
              ? isDirectPaymentMethod(o.paymentMethod) &&
                orderEverSold(o, historyByOrder.get(o.id))
              : o.status === 'delivered')
              ? -commissionOf(collectedForReversal, rate)
              : 0;
          const cu = missUserById.get(o.userId);
          lines.push({
            paid: 0,
            supplied: 0,
            hold: 0,
            refunded: entry.amount,
            commission: reversal,
            gross: 0,
            netSales: round2(-entry.amount),
            paidOnline: 0,
            paidCash: 0,
            holdOnline: 0,
            holdCash: 0,
            kind: 'order',
            no: o.orderNumber,
            date: dayStr(entry.at) ?? '',
            time: timeStr(entry.at),
            item: `استرداد — طلب ${o.orderNumber}`,
            vendorId: o.vendorId,
            vendorName: vendorById.get(o.vendorId ?? '')?.nameAr ?? null,
            customerId: o.userId,
            customerName: cu?.fullName ?? null,
            customerPhone: cu?.phone ?? null,
            quantity: 0,
            amount: 0,
            itemsAmount: 0,
            deliveryFee: 0,
            discount: 0,
            couponCode: null,
            paymentMethod:
              PAYMENT_METHOD_AR[o.paymentMethod ?? ''] ?? o.paymentMethod ?? '',
            status: 'مسترد',
            bucket: 'refunded',
            commissionRate: rate,
            commissionModel: terms.model,
          });
        }
      }
      if (missingBookingIds.length) {
        const missBookings = await this.bookings.find({
          where: missingBookingIds.map((id) => ({ id })),
        });
        const missResIds = [
          ...new Set(
            missBookings
              .map((b) => b.resourceId)
              .filter((x): x is string => !!x),
          ),
        ];
        const missRes = missResIds.length
          ? await this.resources.find({
              where: missResIds.map((id) => ({ id })),
            })
          : [];
        const missResById = new Map(missRes.map((r) => [r.id, r]));
        await this.ensureVendorTerms(
          missBookings.map(
            (b) =>
              b.vendorId ??
              (b.resourceId ? missResById.get(b.resourceId)?.vendorId : null),
          ),
          vendorById,
          vendorTerms,
          globalPct,
        );
        const missUsers = await this.users.find({
          where: [...new Set(missBookings.map((b) => b.userId))].map((id) => ({
            id,
          })),
        });
        const missUserById = new Map(missUsers.map((u) => [u.id, u]));
        for (const b of missBookings) {
          const entry = refunds.get(`b:${b.id}`)!;
          const r = b.resourceId ? missResById.get(b.resourceId) : undefined;
          const vId = b.vendorId ?? r?.vendorId ?? null;
          const bTerms =
            vId && vendorById.has(vId)
              ? vendorTerms.get(vId)!
              : {
                  rate: 0,
                  model: 'subscription' as const,
                  accrues: false,
                  orderEligible: false,
                  rentalEligible: false,
                  history: [],
                  reason: 'اشتراك فقط — لا عمولة',
                };
          const bEligible = bookingCommissionEligible(
            b.resourceType ?? r?.type,
          );
          const { rate: bRate, accrues: bAccrues } = this.commissionTermsAt(
            bTerms,
            bEligible,
            b.commissionRateSnapshot,
            b.commissionAccruesSnapshot,
            b.createdAt,
          );
          const cod = isCodPaymentMethod(b.paymentMethod);
          // Same cancelled-after-refund reversal as orders above,
          // capped at the confirmed paid amount.
          const bookingCollected = Math.min(
            entry.amount,
            Number(b.paidAmount ?? 0) > 0
              ? Number(b.paidAmount)
              : b.paymentStatus === 'paid' || b.paymentStatus === 'refunded'
                ? Number(b.totalPrice)
                : 0,
          );
          const reversal =
            bookingCollected > 0 &&
            bAccrues &&
            (!cod
              ? isDirectPaymentMethod(b.paymentMethod) && bookingEverSold(b)
              : b.status === 'completed')
              ? -commissionOf(bookingCollected, bRate)
              : 0;
          const cu = missUserById.get(b.userId);
          lines.push({
            paid: 0,
            supplied: 0,
            hold: 0,
            refunded: entry.amount,
            commission: reversal,
            gross: 0,
            netSales: round2(-entry.amount),
            paidOnline: 0,
            paidCash: 0,
            holdOnline: 0,
            holdCash: 0,
            kind: 'booking',
            no: b.bookingNumber,
            date: dayStr(entry.at) ?? '',
            time: timeStr(entry.at),
            item: `استرداد — حجز ${b.bookingNumber}`,
            vendorId: vId,
            vendorName: vId ? (vendorById.get(vId)?.nameAr ?? null) : null,
            customerId: b.userId,
            customerName: cu?.fullName ?? null,
            customerPhone: cu?.phone ?? null,
            quantity: 0,
            amount: 0,
            itemsAmount: 0,
            deliveryFee: 0,
            discount: 0,
            couponCode: null,
            paymentMethod:
              PAYMENT_METHOD_AR[b.paymentMethod ?? ''] ?? b.paymentMethod ?? '',
            status: 'مسترد',
            bucket: 'refunded',
            commissionRate: bRate,
            commissionModel: bTerms.model,
          });
        }
      }
    }

    // ---- الاشتراكات المؤكدة (F11 — مال التاجر للمنصة؛ ليست للعميل/المندوب) ----
    let subscriptionTotal = 0;
    // عمولات مسددة للمالك في الفترة — رقم إخباري فقط (لا يدخل في
    // معادلة الربح ولا في totals.subscription).
    let commissionSettledTotal = 0;
    if (scope.kind === 'all' || scope.kind === 'vendor') {
      const spWhere: Record<string, unknown>[] = [];
      const paidAt = between ? Between(between.start, between.end) : undefined;
      if (scope.vendorIds) {
        for (const id of scope.vendorIds)
          spWhere.push({ vendorId: id, ...(paidAt ? { paidAt } : {}) });
      } else if (paidAt) {
        spWhere.push({ paidAt });
      }
      let spList = spWhere.length
        ? await this.subPayments.find({
            where: spWhere as never,
            order: { paidAt: 'DESC', id: 'DESC' },
            take: REPORT_SCAN_CAP + 1,
          })
        : await this.subPayments.find({
            order: { paidAt: 'DESC', id: 'DESC' },
            take: REPORT_SCAN_CAP + 1,
          });
      if (spList.length > REPORT_SCAN_CAP) {
        reportTruncated = true;
        spList = spList.slice(0, REPORT_SCAN_CAP);
      }
      for (const sp of spList) {
        // الإجمالي يحسب الاشتراكات فقط — عمولة مسددة للمالك سطر
        // مستقل بذاته ولا تدخل في بند «الاشتراكات».
        if (sp.kind === 'subscription') {
          subscriptionTotal = round2(subscriptionTotal + Number(sp.amount));
        } else {
          commissionSettledTotal = round2(
            commissionSettledTotal + Number(sp.amount),
          );
        }
        lines.push({
          paid: 0,
          supplied: 0,
          hold: 0,
          refunded: 0,
          commission: 0,
          netSales: 0,
          gross: round2(Number(sp.amount)),
          // F32 subs-commission: العمولة المسددة نوعها commission
          // ورقمها COM- واسمها «عمولة مسددة» — مش سطر اشتراك.
          kind: sp.kind === 'commission' ? 'commission' : 'subscription',
          subKind: sp.kind,
          no: `${sp.kind === 'commission' ? 'COM' : 'SUB'}-${sp.id.slice(0, 8)}`,
          date: dayStr(sp.paidAt) ?? '',
          time: timeStr(sp.paidAt),
          item:
            sp.kind === 'commission'
              ? `عمولة مسددة — ${vendorById.get(sp.vendorId)?.nameAr ?? 'نشاط'}`
              : `اشتراك شهري — ${vendorById.get(sp.vendorId)?.nameAr ?? 'نشاط'}`,
          vendorId: sp.vendorId,
          vendorName: vendorById.get(sp.vendorId)?.nameAr ?? null,
          customerId: null,
          customerName: null,
          customerPhone: null,
          quantity: 1,
          amount: round2(Number(sp.amount)),
          itemsAmount: round2(Number(sp.amount)),
          deliveryFee: 0,
          discount: 0,
          couponCode: null,
          paymentMethod: sp.method
            ? (PAYMENT_METHOD_AR[sp.method] ?? sp.method)
            : '',
          status: sp.kind === 'commission' ? 'عمولة مسددة' : 'مدفوع',
          bucket: 'sold',
          commissionRate: 0,
          commissionModel: null,
        });
      }
    }

    // ---- مدفوعات شركات التوصيل (محاسبة الشركات 2026-12-08 — مال
    //  الشركة للمنصة، مثل اشتراكات التجار تمامًا: سطر مستقل لكل دفعة
    //  في gross، والاشتراك فقط يدخل بند «الاشتراكات» في الإجمالي؛
    //  عمولة الشركة المسددة سطر مستقل بذاته ولا تدخل فيه — نفس قاعدة
    //  عمولة التاجر المسددة أعلاه. المالك/الموظف (نطاق all) كل
    //  الشركات؛ ونشاط النقل المرتبط بشركة (R1-D302) يرى دفعات
    //  شركته في تقريره مرة واحدة منسوبة لنشاطه — الشركة المستقلة
    //  بلا نشاط للمالك بس كما كانت. ----
    if (scope.kind === 'all' || scope.kind === 'vendor') {
      const cpWhere: Record<string, unknown> = {};
      if (between) cpWhere.paidAt = Between(between.start, between.end);
      let cpList = await this.companyPayments.find({
        where: cpWhere as never,
        order: { paidAt: 'DESC' },
        take: REPORT_SCAN_CAP + 1,
      });
      if (cpList.length > REPORT_SCAN_CAP) {
        reportTruncated = true;
        cpList = cpList.slice(0, REPORT_SCAN_CAP);
      }
      if (cpList.length) {
        const cpCompanyIds = [...new Set(cpList.map((p) => p.companyId))];
        const cpCompanies = await this.companies.find({
          where: cpCompanyIds.map((id) => ({ id })),
        });
        const cpById = new Map(cpCompanies.map((c) => [c.id, c]));
        const cpNameById = new Map(cpCompanies.map((c) => [c.id, c.name]));
        if (scope.vendorIds) {
          const mine = new Set(scope.vendorIds);
          cpList = cpList.filter((cp) => {
            const vid = cpById.get(cp.companyId)?.vendorId;
            return !!vid && mine.has(vid);
          });
        }
        for (const cp of cpList) {
          if (cp.kind === 'subscription') {
            subscriptionTotal = round2(subscriptionTotal + Number(cp.amount));
          } else {
            // عمولة شركة مسددة تدخل commissionSettled زي عمولة التاجر.
            commissionSettledTotal = round2(
              commissionSettledTotal + Number(cp.amount),
            );
          }
          lines.push({
            paid: 0,
            supplied: 0,
            hold: 0,
            refunded: 0,
            commission: 0,
            gross: round2(Number(cp.amount)),
            netSales: 0,
            // تدقيق 2026-12-10: عمولة الشركة نوعها commission ولها
            // subKind — كانت تُحسب في عمود «اشتراك» بـ byVendor/
            // bySection فتخالف totals.subscription.
            kind: cp.kind === 'commission' ? 'commission' : 'subscription',
            subKind: cp.kind,
            no: `DCP-${cp.id.slice(0, 8)}`,
            date: dayStr(cp.paidAt) ?? '',
            time: timeStr(cp.paidAt),
            item:
              cp.kind === 'commission'
                ? `عمولة شركة توصيل — ${cpNameById.get(cp.companyId) ?? 'شركة توصيل'}`
                : `اشتراك شركة توصيل — ${cpNameById.get(cp.companyId) ?? 'شركة توصيل'}`,
            vendorId: cpById.get(cp.companyId)?.vendorId ?? null,
            vendorName: cpNameById.get(cp.companyId) ?? null,
            companyId: cp.companyId,
            customerId: null,
            customerName: null,
            customerPhone: null,
            quantity: 1,
            amount: round2(Number(cp.amount)),
            itemsAmount: round2(Number(cp.amount)),
            deliveryFee: 0,
            discount: 0,
            couponCode: null,
            paymentMethod: cp.method
              ? (PAYMENT_METHOD_AR[cp.method] ?? cp.method)
              : '',
            status: cp.kind === 'commission' ? 'عمولة مسددة' : 'مدفوع',
            bucket: 'sold',
            commissionRate: 0,
            commissionModel: null,
          });
        }
      }
    }

    // ---- الإعلانات المدفوعة المؤكدة (F11) ----
    let adRevenueTotal = 0;
    if (scope.kind === 'all' || scope.kind === 'vendor') {
      const adWhere: Record<string, unknown>[] = [];
      const paidAt = between ? Between(between.start, between.end) : undefined;
      if (scope.vendorIds) {
        for (const id of scope.vendorIds)
          adWhere.push({ vendorId: id, ...(paidAt ? { paidAt } : {}) });
      } else if (paidAt) {
        adWhere.push({ paidAt });
      }
      let adList = adWhere.length
        ? await this.adPayments.find({
            where: adWhere as never,
            order: { paidAt: 'DESC' },
            take: REPORT_SCAN_CAP + 1,
          })
        : await this.adPayments.find({
            order: { paidAt: 'DESC' },
            take: REPORT_SCAN_CAP + 1,
          });
      if (adList.length > REPORT_SCAN_CAP) {
        reportTruncated = true;
        adList = adList.slice(0, REPORT_SCAN_CAP);
      }
      const campIds = [
        ...new Set(adList.map((a) => a.adId).filter((x): x is string => !!x)),
      ];
      const camps = campIds.length
        ? await this.ads.find({ where: campIds.map((id) => ({ id })) })
        : [];
      const campById = new Map(camps.map((c) => [c.id, c]));
      for (const ap of adList) {
        const camp = ap.adId ? campById.get(ap.adId) : undefined;
        // Finance audit #4: only verified (approved/stopped)
        // campaigns are revenue — pending/rejected/orphan ledger
        // rows never count.
        if (!camp || !['approved', 'stopped'].includes(camp.status)) continue;
        adRevenueTotal = round2(adRevenueTotal + Number(ap.amount));
        lines.push({
          paid: 0,
          supplied: 0,
          hold: 0,
          refunded: 0,
          commission: 0,
          netSales: 0,
          gross: round2(Number(ap.amount)),
          kind: 'ad',
          no: `AD-${ap.id.slice(0, 8)}`,
          date: dayStr(ap.paidAt) ?? '',
          time: timeStr(ap.paidAt),
          item: camp?.titleAr ?? 'إعلان مدفوع',
          vendorId: ap.vendorId,
          vendorName: vendorById.get(ap.vendorId)?.nameAr ?? null,
          customerId: null,
          customerName: null,
          customerPhone: null,
          quantity: 1,
          amount: round2(Number(ap.amount)),
          itemsAmount: round2(Number(ap.amount)),
          deliveryFee: 0,
          discount: 0,
          couponCode: null,
          paymentMethod: '',
          status: 'مدفوع',
          bucket: 'sold',
          commissionRate: 0,
          commissionModel: null,
        });
      }
    }

    // ---- مهام التوصيل (المندوب فقط — سطور أجرته) ----
    if (scope.kind === 'courier' && scope.courierId) {
      const dList = await this.deliveries.find({
        where: {
          courierId: scope.courierId,
          ...(between
            ? { createdAt: Between(between.start, between.end) }
            : {}),
        },
        order: { createdAt: 'DESC' },
      });
      const dOrderIds = [...new Set(dList.map((d) => d.orderId))];
      const dOrders = dOrderIds.length
        ? await this.orders.find({ where: dOrderIds.map((id) => ({ id })) })
        : [];
      const dOrderById = new Map(dOrders.map((o) => [o.id, o]));
      const dUserIds = [...new Set(dOrders.map((o) => o.userId))];
      const dUsers = dUserIds.length
        ? await this.users.find({ where: dUserIds.map((id) => ({ id })) })
        : [];
      const dUserById = new Map(dUsers.map((u) => [u.id, u]));
      // أسماء الأنشطة لمهام المندوب: vendorRows فارغة في نطاق المندوب
      // (لا أنشطة يملكها)، فتُحمل أنشطة طلباته هنا.
      const dVendorIds = [
        ...new Set(
          dOrders.map((o) => o.vendorId).filter((x): x is string => !!x),
        ),
      ];
      const dVendors = dVendorIds.length
        ? await this.vendors.find({ where: dVendorIds.map((id) => ({ id })) })
        : [];
      const dVendorById = new Map(dVendors.map((v) => [v.id, v]));
      for (const d of dList) {
        const o = dOrderById.get(d.orderId);
        // F17 — عرض الأجرة: المخزن صفرًا يُعرض بأجرة الطلب (15 داخل
        // المدينة) بدل تعديل الصف المخزن — انظر enrichDelivery.
        const storedFee = Number(d.fee ?? 0);
        const orderFee = o
          ? Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0)
          : 0;
        const fee = storedFee > 0 ? storedFee : orderFee;
        const delivered = d.status === 'delivered';
        const bucket: FinanceBucket = delivered
          ? 'sold'
          : d.status === 'cancelled'
            ? 'cancelled'
            : 'pending';
        const cu = o ? dUserById.get(o.userId) : undefined;
        lines.push({
          paid: delivered ? fee : 0,
          supplied: 0,
          hold: delivered || d.status === 'cancelled' ? 0 : fee,
          refunded: 0,
          commission: 0,
          gross: fee,
          netSales: delivered ? fee : 0,
          // أجرة التوصيل كاش عند التسليم (Ahmed 2026-12-08 20:30) —
          // تقسيمة المندوب في تقريره: مدفوع كاش بعد التسليم، ومعلّق
          // كاش قبله.
          paidCash: delivered ? fee : 0,
          paidOnline: 0,
          holdCash: delivered || d.status === 'cancelled' ? 0 : fee,
          holdOnline: 0,
          kind: 'delivery',
          no: o?.orderNumber ?? d.id.slice(0, 8),
          date: dayStr(d.createdAt) ?? '',
          time: timeStr(d.createdAt),
          item: `توصيل — ${o ? (dVendorById.get(o.vendorId ?? '')?.nameAr ?? 'طلب') : 'طلب'}`,
          vendorId: o?.vendorId ?? null,
          courierId: scope.courierId,
          vendorName: o
            ? (dVendorById.get(o.vendorId ?? '')?.nameAr ?? null)
            : null,
          customerId: o?.userId ?? null,
          customerName: cu?.fullName ?? null,
          customerPhone: cu?.phone ?? null,
          quantity: 1,
          amount: fee,
          itemsAmount: 0,
          deliveryFee: fee,
          discount: 0,
          couponCode: null,
          paymentMethod: 'نقدي',
          status: DELIVERY_STATUS_AR[d.status] ?? d.status,
          bucket,
          commissionRate: 0,
          commissionModel: null,
        });
      }
    }

    // ---- أسماء الأنشطة للسطور: أي نشاط ظهر في سطور الاشتراكات/
    // الإعلانات ولم يكن في vendorRows يُحمل هنا (أسماء فقط)،
    // وتُملأ vendorName الناقصة في السطور.
    await this.ensureVendorTerms(
      lines.map((l) => l.vendorId),
      vendorById,
      vendorTerms,
      globalPct,
    );
    for (const l of lines) {
      if (!l.vendorName && l.vendorId) {
        l.vendorName = vendorById.get(l.vendorId)?.nameAr ?? null;
      }
    }

    // ---- Slice B: narrow filters intersect BEFORE every total ----
    // Headline totals, byVendor/byCustomer/bySection/byProduct/daily
    // and reconciliation all derive from `lines` below, so filtering
    // here makes every surface agree. Subscription/ad/settled-
    // commission totals are recomputed from the filtered lines (the
    // running sums above counted the unfiltered set). Platform costs
    // and employee commission are not attributable to a narrow slice
    // (same rule as the person filter) and drop to 0 — stated in the
    // filters echo, never silently kept.
    const narrow = await this.resolveFinanceFilters(q);
    if (narrow) {
      if (narrow.courierIds && lines.some((l) => l.kind === 'order')) {
        // adv-extra P1-2: attribution covers group members (anchor
        // orderId alone dropped them), ignores cancelled deliveries
        // (reassignment), and picks deterministically — same rule as
        // admin SQL EXISTS (orderId OR groupOrderIds, non-cancelled).
        // Deliveries load unfiltered and match in JS: groupOrderIds
        // is jsonb, and receivables already loads deliveries this way.
        const dRows = await this.deliveries.find();
        const courierByOrder = courierByOrderId(
          dRows,
          orderList.map((o) => o.id),
        );
        const courierByOrderNo = new Map<string, string>();
        for (const o of orderList) {
          const cid = courierByOrder.get(o.id);
          if (cid) courierByOrderNo.set(o.orderNumber, cid);
        }
        // Cross-period refund lines name orders outside orderList —
        // attribute them too, or they drop under a courier filter
        // while admin keeps refundsOwed under the same filter.
        const uncoveredNos = [
          ...new Set(
            lines
              .filter(
                (l) =>
                  l.kind === 'order' &&
                  !l.courierId &&
                  !courierByOrderNo.has(l.no),
              )
              .map((l) => l.no),
          ),
        ];
        if (uncoveredNos.length) {
          const extraOrders = await this.orders.find({
            where: uncoveredNos.map((orderNumber) => ({ orderNumber })),
          });
          const extraCourier = courierByOrderId(
            dRows,
            extraOrders.map((o) => o.id),
          );
          for (const o of extraOrders) {
            const cid = extraCourier.get(o.id);
            if (cid) courierByOrderNo.set(o.orderNumber, cid);
          }
        }
        for (const l of lines) {
          if (l.kind === 'order' && !l.courierId) {
            l.courierId = courierByOrderNo.get(l.no) ?? null;
          }
        }
      }
      const kept = lines.filter((l) => financeRowMatches(narrow, l));
      lines.length = 0;
      lines.push(...kept);
      subscriptionTotal = round2(
        lines
          .filter(
            (l) =>
              (l.kind === 'subscription' || l.kind === 'commission') &&
              l.subKind !== 'commission',
          )
          .reduce((sum, l) => sum + l.gross, 0),
      );
      commissionSettledTotal = round2(
        lines
          .filter(
            (l) =>
              (l.kind === 'subscription' || l.kind === 'commission') &&
              l.subKind === 'commission',
          )
          .reduce((sum, l) => sum + l.gross, 0),
      );
      adRevenueTotal = round2(
        lines
          .filter((l) => l.kind === 'ad')
          .reduce((sum, l) => sum + l.gross, 0),
      );
    }

    // ---- التكاليف (المالك/الموظف فقط — لا تُعرض لغيرهما) ----
    // PERF — نطاق التاريخ يُدفع إلى قاعدة البيانات بدل تحميل كل الصفوف.
    let costsTotal = 0;
    // تفصيلة التكاليف حسب فئة المصروف (مصروفات الشركة 2026-12-08):
    // الافتراضي أنها تدخل بند «التكاليف» نفسه — التفصيلة عرض فقط،
    // ومعادلة الربح كما هي (أحمد يقدر يغيّر الافتراضي ده لاحقًا).
    let costsByCategory: {
      categoryId: string | null;
      categoryName: string;
      count: number;
      total: number;
    }[] = [];
    // فلتر شخص واحد (تاجر/عميل) للمالك: تكاليف المنصة كلها لا
    // تُنسب لشخص بعينه — كانت تُطرح كاملة في ربح فلتره فيظهر
    // خاسرًا بتكاليف ليست له. التكاليف في تقرير المنصة الكامل بس.
    if (scope.isOwnerLike && !person && !narrow) {
      const costQb = this.costs.createQueryBuilder('c');
      if (range.from) costQb.andWhere('c.date >= :from', { from: range.from });
      if (range.to) costQb.andWhere('c.date <= :to', { to: range.to });
      const costRows = await costQb.getMany();
      for (const c of costRows) {
        costsTotal = round2(costsTotal + Number(c.amount));
      }
      const catNames = new Map(
        (await this.expenseCats.find()).map((c) => [c.id, c.name]),
      );
      costsByCategory = groupExpensesByCategory(
        costRows.map((c) => ({
          categoryId: c.categoryId ?? null,
          categoryName: c.categoryId
            ? (catNames.get(c.categoryId) ?? null)
            : null,
          amount: Number(c.amount),
        })),
      ).byCategory;
    }

    // عمولة الموظفين (إحالة) المتراكمة في الفترة — مصروف قائمة
    // الدخل الوحيد من العمولات (قرار أحمد 2026-12-08 23:09: عمولة
    // التجار دخل لا مصروف). تُحسب بنفس دالة تقرير العمولات على
    // طلبات/حجوزات الفترة في نطاق التقرير.
    // فلتر عميل واحد: عمولة الموظفين المحسوبة من كل التجار
    // المجالَبين لا تُنسب لعميل — صفر في فلتره (فلتر التاجر يبقيها
    // لأنها منسوبة لتجاره هو أصلًا عبر vendorRows المصفّاة).
    // بند 9: فلتر بائع/نشاط وحده منسوب — عمولة موظف تجاره هو فقط
    // (كانت صفرًا مع أي فلتر ضيق، أو كلية في أسطح أخرى). أبعاد
    // عميل/مندوب/شركة/وقت غير منسوبة لعمولة الإحالة فتبقى صفرًا
    // معلنة في filters.note.
    const narrowVendorOnly =
      !!narrow &&
      !!narrow.vendorNameIds &&
      !narrow.customerIds &&
      !narrow.courierIds &&
      !narrow.timeFrom &&
      !narrow.timeTo;
    const employeeCommission =
      (narrow && !narrowVendorOnly) ||
      person?.type === 'customer' ||
      scope.kind === 'customer' ||
      scope.kind === 'courier'
        ? 0
        : await this.accruedEmployeeCommission(
            narrowVendorOnly
              ? vendorRows.filter((v) => narrow.vendorNameIds!.has(v.id))
              : vendorRows,
            narrowVendorOnly
              ? orderList.filter(
                  (o) => o.vendorId && narrow.vendorNameIds!.has(o.vendorId),
                )
              : orderList,
            range,
          );

    // Finance audit #29: a real customer/courier never sees vendor
    // commission amounts/rates/models in his own report lines.
    if (realCustomerScope) {
      for (const l of lines) {
        l.commission = 0;
        l.commissionRate = 0;
        l.commissionModel = null;
      }
    }
    // ترتيب السطور: الأحدث أولًا (بالتاريخ ثم الوقت).
    lines.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));

    const totals = computeTotals({
      lines,
      buckets: lines.map((l) => l.bucket),
      subscription: subscriptionTotal,
      adRevenue: adRevenueTotal,
      costs: costsTotal,
      commissionSettled: commissionSettledTotal,
      employeeCommission,
    });

    // ---- byVendor (F8 — النسبة الفعالة + النموذج في كل صف) ----
    // Fix round 2 (D9b) — قاعدة المطابقة: مجموع counts في byVendor
    // يساوي totals.count دائمًا، ومجموع gross يساوي totals.gross.
    // سطور الاشتراكات/الإعلانات تحمل مالها في gross فقط (paid صفر
    // بالتصميم — المال في totals.subscription/adRevenue لا في paid)،
    // فكانت أعمدة byVendor المالية تُظهر صفرًا لها رغم عدّها؛ الآن
    // لكل صف أعمدة gross + subscription + adRevenue تظهر مالها.
    // وسطر بلا نشاط قابل للحل (vendorId null أو نشاط محذوف) كان
    // يُسقَط صامتًا بـ `if (!t || !v) continue` — الآن يذهب إلى صف
    // «بلا نشاط محدد» الظاهر، فلا سطر يختفي من أي جدول.
    type ByVendorRow = {
      id: string | null;
      name: string;
      count: number;
      paid: number;
      supplied: number;
      hold: number;
      refunded: number;
      commission: number;
      gross: number;
      subscription: number;
      adRevenue: number;
      commissionPaid: number;
      netSales: number;
      commissionRate: number;
      commissionModel: string;
      commissionReason: string;
      /** تقسيمة المدفوع/المعلّق حسب طريقة التحصيل (Ahmed 2026-12-08
       *  20:26/20:29/20:30) — بتتصالح مع paid/hold في كل صف. */
      paidOnline: number;
      paidCash: number;
      holdOnline: number;
      holdCash: number;
      holdUnknownMethod: number;
      depositSurplusLiability: number;
      unbucketedBalance: number;
      excessRefund: number;
      paidUnknownCount: number;
      moneyExceptionCount: number;
    };
    const newByVendorRow = (
      id: string | null,
      name: string,
      rate: number,
      model: string,
      reason: string,
    ): ByVendorRow => ({
      id,
      name,
      count: 0,
      paid: 0,
      supplied: 0,
      hold: 0,
      refunded: 0,
      commission: 0,
      gross: 0,
      netSales: 0,
      subscription: 0,
      adRevenue: 0,
      commissionPaid: 0,
      commissionRate: rate,
      commissionModel: model,
      commissionReason: reason,
      paidOnline: 0,
      paidCash: 0,
      holdOnline: 0,
      holdCash: 0,
      holdUnknownMethod: 0,
      depositSurplusLiability: 0,
      unbucketedBalance: 0,
      excessRefund: 0,
      paidUnknownCount: 0,
      moneyExceptionCount: 0,
    });
    const byVendorMap = new Map<string, ByVendorRow>();
    for (const v of vendorRows) {
      const t = vendorTerms.get(v.id)!;
      byVendorMap.set(
        v.id,
        newByVendorRow(v.id, v.nameAr, t.rate, t.model, t.reason),
      );
    }
    const unattributedVendor = newByVendorRow(
      null,
      'بلا نشاط محدد',
      0,
      'subscription',
      'سطر بلا نشاط قابل للحل — لا عمولة',
    );
    const addToByVendorRow = (row: ByVendorRow, l: ReportLine) => {
      row.count += 1;
      row.paid = round2(row.paid + l.paid);
      row.paidOnline = round2(row.paidOnline + (l.paidOnline ?? 0));
      row.paidCash = round2(row.paidCash + (l.paidCash ?? 0));
      row.holdOnline = round2(row.holdOnline + (l.holdOnline ?? 0));
      row.holdCash = round2(row.holdCash + (l.holdCash ?? 0));
      row.holdUnknownMethod = round2(
        row.holdUnknownMethod + (l.holdUnknownMethod ?? 0),
      );
      row.depositSurplusLiability = round2(
        row.depositSurplusLiability + (l.depositSurplusLiability ?? 0),
      );
      row.unbucketedBalance = round2(
        row.unbucketedBalance + (l.unbucketedBalance ?? 0),
      );
      row.excessRefund = round2(row.excessRefund + (l.excessRefund ?? 0));
      if (l.paidKnown === false) row.paidUnknownCount += 1;
      row.moneyExceptionCount += l.exceptions?.length ?? 0;
      row.supplied = round2(row.supplied + l.supplied);
      row.hold = round2(row.hold + l.hold);
      row.refunded = round2(row.refunded + l.refunded);
      row.commission = round2(row.commission + l.commission);
      row.gross = round2(row.gross + l.gross);
      if (l.kind === 'subscription' || l.kind === 'commission') {
        // عمود «اشتراك» = الاشتراكات الشهرية فقط؛ العمولة المسددة
        // للمالك لها عمودها «عمولة مسددة» — كانت تُجمع هنا خطأً
        // فتخالف totals.subscription.
        if (l.subKind === 'commission')
          row.commissionPaid = round2(row.commissionPaid + l.gross);
        else row.subscription = round2(row.subscription + l.gross);
      }
      row.netSales = round2(row.netSales + l.netSales);

      if (l.kind === 'ad') row.adRevenue = round2(row.adRevenue + l.gross);
    };
    for (const l of lines) {
      if (!l.vendorId) {
        addToByVendorRow(unattributedVendor, l);
        continue;
      }
      let row = byVendorMap.get(l.vendorId);
      if (!row) {
        // نطاق العميل/المندوب: النشاط ظهر في سطوره فقط (ليس في
        // vendorRows) — يُنشأ صفه من شروطه المحملة أعلاه.
        const t = vendorTerms.get(l.vendorId);
        const v = vendorById.get(l.vendorId);
        if (!t || !v) {
          addToByVendorRow(unattributedVendor, l);
          continue;
        }
        row = newByVendorRow(v.id, v.nameAr, t.rate, t.model, t.reason);
        byVendorMap.set(l.vendorId, row);
      }
      addToByVendorRow(row, l);
    }
    const byVendor: ByVendorRow[] = [...byVendorMap.values()];
    if (unattributedVendor.count > 0) byVendor.push(unattributedVendor);

    // ---- byCustomer ----
    // Fix round 2 (D9b) — سطور الاشتراكات/الإعلانات بلا عميل
    // (customerId null) كانت تُستبعد من byCustomer صامتًا، فمجموعه
    // أقل من العنوان. الآن الباقي غير المنسوب يظهر صراحةً في صف
    // «بلا عميل محدد» آخر الجدول: مجموع counts يساوي totals.count.
    const byCustomerMap = new Map<
      string,
      {
        id: string | null;
        name: string | null;
        phone: string | null;
        count: number;
        paid: number;
        supplied: number;
        hold: number;
        refunded: number;
        gross: number;
        netSales: number;
        paidOnline: number;
        paidCash: number;
        holdOnline: number;
        holdCash: number;
        holdUnknownMethod: number;
        depositSurplusLiability: number;
        unbucketedBalance: number;
        excessRefund: number;
        paidUnknownCount: number;
        moneyExceptionCount: number;
      }
    >();
    const unattributedCustomer = {
      id: null as string | null,
      name: 'بلا عميل محدد',
      phone: null as string | null,
      count: 0,
      paid: 0,
      supplied: 0,
      hold: 0,
      refunded: 0,
      gross: 0,
      netSales: 0,
      paidOnline: 0,
      paidCash: 0,
      holdOnline: 0,
      holdCash: 0,
      holdUnknownMethod: 0,
      depositSurplusLiability: 0,
      unbucketedBalance: 0,
      excessRefund: 0,
      paidUnknownCount: 0,
      moneyExceptionCount: 0,
    };
    for (const l of lines) {
      if (!l.customerId) {
        unattributedCustomer.count += 1;
        unattributedCustomer.paid = round2(unattributedCustomer.paid + l.paid);
        unattributedCustomer.paidOnline = round2(
          unattributedCustomer.paidOnline + (l.paidOnline ?? 0),
        );
        unattributedCustomer.paidCash = round2(
          unattributedCustomer.paidCash + (l.paidCash ?? 0),
        );
        unattributedCustomer.holdOnline = round2(
          unattributedCustomer.holdOnline + (l.holdOnline ?? 0),
        );
        unattributedCustomer.holdCash = round2(
          unattributedCustomer.holdCash + (l.holdCash ?? 0),
        );
        unattributedCustomer.holdUnknownMethod = round2(
          unattributedCustomer.holdUnknownMethod +
            (l.holdUnknownMethod ?? 0),
        );
        unattributedCustomer.depositSurplusLiability = round2(
          unattributedCustomer.depositSurplusLiability +
            (l.depositSurplusLiability ?? 0),
        );
        unattributedCustomer.unbucketedBalance = round2(
          unattributedCustomer.unbucketedBalance +
            (l.unbucketedBalance ?? 0),
        );
        unattributedCustomer.excessRefund = round2(
          unattributedCustomer.excessRefund + (l.excessRefund ?? 0),
        );
        if (l.paidKnown === false)
          unattributedCustomer.paidUnknownCount += 1;
        unattributedCustomer.moneyExceptionCount +=
          l.exceptions?.length ?? 0;
        unattributedCustomer.supplied = round2(
          unattributedCustomer.supplied + l.supplied,
        );
        unattributedCustomer.hold = round2(unattributedCustomer.hold + l.hold);
        unattributedCustomer.refunded = round2(
          unattributedCustomer.refunded + l.refunded,
        );
        unattributedCustomer.gross = round2(
          unattributedCustomer.gross + l.gross,
        );
        unattributedCustomer.netSales = round2(
          unattributedCustomer.netSales + l.netSales,
        );
        continue;
      }
      const row = byCustomerMap.get(l.customerId) ?? {
        id: l.customerId,
        name: l.customerName,
        phone: l.customerPhone,
        count: 0,
        paid: 0,
        supplied: 0,
        hold: 0,
        refunded: 0,
        gross: 0,
        netSales: 0,
        paidOnline: 0,
        paidCash: 0,
        holdOnline: 0,
        holdCash: 0,
        holdUnknownMethod: 0,
        depositSurplusLiability: 0,
        unbucketedBalance: 0,
        excessRefund: 0,
        paidUnknownCount: 0,
        moneyExceptionCount: 0,
      };
      row.count += 1;
      row.paid = round2(row.paid + l.paid);
      row.paidOnline = round2(row.paidOnline + (l.paidOnline ?? 0));
      row.paidCash = round2(row.paidCash + (l.paidCash ?? 0));
      row.holdOnline = round2(row.holdOnline + (l.holdOnline ?? 0));
      row.holdCash = round2(row.holdCash + (l.holdCash ?? 0));
      row.holdUnknownMethod = round2(
        row.holdUnknownMethod + (l.holdUnknownMethod ?? 0),
      );
      row.depositSurplusLiability = round2(
        row.depositSurplusLiability + (l.depositSurplusLiability ?? 0),
      );
      row.unbucketedBalance = round2(
        row.unbucketedBalance + (l.unbucketedBalance ?? 0),
      );
      row.excessRefund = round2(row.excessRefund + (l.excessRefund ?? 0));
      if (l.paidKnown === false) row.paidUnknownCount += 1;
      row.moneyExceptionCount += l.exceptions?.length ?? 0;
      row.supplied = round2(row.supplied + l.supplied);
      row.hold = round2(row.hold + l.hold);
      row.refunded = round2(row.refunded + l.refunded);
      row.gross = round2(row.gross + l.gross);
      row.netSales = round2(row.netSales + l.netSales);
      byCustomerMap.set(l.customerId, row);
    }
    const byCustomer = [...byCustomerMap.values()];
    if (unattributedCustomer.count > 0) byCustomer.push(unattributedCustomer);

    // ---- bySection: الإيرادات حسب القسم (الفئة) — شريحة استكمال
    // التقارير المالية («في كل الأقسام»). كل سطر يُنسب إلى قسم
    // نشاطه (vendor.categoryId)؛ سطور الاشتراكات/الإعلانات تُنسب
    // لقسم نشاطها؛ وسطر بلا نشاط قابل للحل يذهب إلى صف «غير مصنّف»
    // الظاهر، فلا سطر يختفي. الأقسام التي لها أنشطة في النطاق تظهر
    // حتى بصفر سطور (نفس قاعدة byVendor). مجموع counts يساوي
    // totals.count ومجموع gross يساوي totals.gross — وتُثبت المطابقة
    // في reconciliation.bySection / bySectionGross.
    type BySectionRow = {
      id: string | null;
      name: string;
      count: number;
      paid: number;
      supplied: number;
      hold: number;
      refunded: number;
      commission: number;
      gross: number;
      subscription: number;
      adRevenue: number;
      commissionPaid: number;
      paidOnline: number;
      paidCash: number;
      holdOnline: number;
      holdCash: number;
      holdUnknownMethod: number;
      depositSurplusLiability: number;
      unbucketedBalance: number;
      excessRefund: number;
      paidUnknownCount: number;
      moneyExceptionCount: number;
    };
    const newBySectionRow = (
      id: string | null,
      name: string,
    ): BySectionRow => ({
      id,
      name,
      count: 0,
      paid: 0,
      supplied: 0,
      hold: 0,
      refunded: 0,
      commission: 0,
      gross: 0,
      subscription: 0,
      adRevenue: 0,
      commissionPaid: 0,
      paidOnline: 0,
      paidCash: 0,
      holdOnline: 0,
      holdCash: 0,
      holdUnknownMethod: 0,
      depositSurplusLiability: 0,
      unbucketedBalance: 0,
      excessRefund: 0,
      paidUnknownCount: 0,
      moneyExceptionCount: 0,
    });
    const catRows = await this.categories.find();
    const catNameById = new Map(catRows.map((c) => [c.id, c.nameAr]));
    const bySectionMap = new Map<string, BySectionRow>();
    for (const v of vendorRows) {
      const catId = v.categoryId;
      if (!catId || bySectionMap.has(catId)) continue;
      bySectionMap.set(
        catId,
        newBySectionRow(catId, catNameById.get(catId) ?? 'قسم'),
      );
    }
    const unattributedSection = newBySectionRow(null, 'غير مصنّف');
    const addToBySectionRow = (row: BySectionRow, l: ReportLine) => {
      row.count += 1;
      row.paid = round2(row.paid + l.paid);
      row.supplied = round2(row.supplied + l.supplied);
      row.hold = round2(row.hold + l.hold);
      row.refunded = round2(row.refunded + l.refunded);
      row.commission = round2(row.commission + l.commission);
      row.gross = round2(row.gross + l.gross);
      row.paidOnline = round2(row.paidOnline + (l.paidOnline ?? 0));
      row.paidCash = round2(row.paidCash + (l.paidCash ?? 0));
      row.holdOnline = round2(row.holdOnline + (l.holdOnline ?? 0));
      row.holdCash = round2(row.holdCash + (l.holdCash ?? 0));
      row.holdUnknownMethod = round2(
        row.holdUnknownMethod + (l.holdUnknownMethod ?? 0),
      );
      row.depositSurplusLiability = round2(
        row.depositSurplusLiability + (l.depositSurplusLiability ?? 0),
      );
      row.unbucketedBalance = round2(
        row.unbucketedBalance + (l.unbucketedBalance ?? 0),
      );
      row.excessRefund = round2(row.excessRefund + (l.excessRefund ?? 0));
      if (l.paidKnown === false) row.paidUnknownCount += 1;
      row.moneyExceptionCount += l.exceptions?.length ?? 0;
      if (l.kind === 'subscription' || l.kind === 'commission') {
        if (l.subKind === 'commission')
          row.commissionPaid = round2(row.commissionPaid + l.gross);
        else row.subscription = round2(row.subscription + l.gross);
      }
      if (l.kind === 'ad') row.adRevenue = round2(row.adRevenue + l.gross);
    };
    for (const l of lines) {
      const catId = l.vendorId
        ? (vendorById.get(l.vendorId)?.categoryId ?? null)
        : null;
      if (!catId) {
        addToBySectionRow(unattributedSection, l);
        continue;
      }
      let row = bySectionMap.get(catId);
      if (!row) {
        // نطاق العميل/المندوب: قسم ظهر في سطوره فقط (ليس في
        // vendorRows) — يُنشأ صفه من اسم الفئة المحمّلة أعلاه.
        row = newBySectionRow(catId, catNameById.get(catId) ?? 'قسم');
        bySectionMap.set(catId, row);
      }
      addToBySectionRow(row, l);
    }
    const bySection: BySectionRow[] = [...bySectionMap.values()];
    if (unattributedSection.count > 0) bySection.push(unattributedSection);

    // ---- byProduct: المباع من كل منتج (F9 — مصدر خادمي لأرقام
    // «متابعة المبيعات» بدل العدّاد المحلي p.orders في الواجهة) ----
    const byProductMap = new Map<
      string,
      {
        id: string;
        name: string;
        vendorName: string | null;
        sold: number;
        amount: number;
      }
    >();
    if (scope.kind !== 'courier') {
      const soldOrderNos = new Set(
        lines
          .filter((l) => l.kind === 'order' && l.bucket === 'sold')
          .map((l) => l.no),
      );
      if (soldOrderNos.size) {
        // PERF — إعادة استخدام الطلبات وعناصرها المحمّلة أعلاه بدل
        // إعادة تحميلها من قاعدة البيانات برقم الطلب.
        const orderByNo = new Map(orderList.map((o) => [o.orderNumber, o]));
        const soldOrders = [...soldOrderNos]
          .map((no) => orderByNo.get(no))
          .filter((o): o is Order => !!o);
        const soldItems = soldOrders.flatMap(
          (o) => itemsByOrder.get(o.id) ?? [],
        );
        const orderById = new Map(soldOrders.map((o) => [o.id, o]));
        // Finance audit #32: allocate each order's paid product
        // total in exact piastres (largest remainder) so byProduct
        // sums to the order lines — no 50.01 vs 50.00 drift.
        const itemsBySoldOrder = new Map<string, typeof soldItems>();
        for (const it of soldItems) {
          const arr = itemsBySoldOrder.get(it.orderId) ?? [];
          arr.push(it);
          itemsBySoldOrder.set(it.orderId, arr);
        }
        for (const [orderId, items] of itemsBySoldOrder) {
          const o = orderById.get(orderId);
          // Phase4 money: exact-piastre largest-remainder allocation
          // (allocateProductAmounts) — byProduct sums to the order
          // total to the piastre, no float netFactor drift.
          const allocated = allocateProductAmounts(
            items.map((it) => Number(it.total ?? 0)),
            Number(o?.total ?? 0),
          );
          items.forEach((it, idx) => {
            const row = byProductMap.get(it.productId) ?? {
              id: it.productId,
              name: it.nameSnapshot,
              vendorName: o
                ? (vendorById.get(o.vendorId ?? '')?.nameAr ?? null)
                : null,
              sold: 0,
              amount: 0,
            };
            row.sold += Number(it.quantity ?? 0);
            row.amount = round2(row.amount + allocated[idx]);
            byProductMap.set(it.productId, row);
          });
        }
      }
    }
    const byProduct = [...byProductMap.values()].sort(
      (a, b) => b.sold - a.sold,
    );

    // ---- daily: صف لكل يوم في الفترة (حدود القاهرة) ----
    const dailyMap = new Map<
      string,
      {
        date: string;
        count: number;
        paid: number;
        supplied: number;
        hold: number;
        refunded: number;
        paidOnline: number;
        paidCash: number;
        holdOnline: number;
        holdCash: number;
        holdUnknownMethod: number;
        depositSurplusLiability: number;
        unbucketedBalance: number;
        excessRefund: number;
        paidUnknownCount: number;
        moneyExceptionCount: number;
      }
    >();
    const ensureDay = (date: string) => {
      if (!dailyMap.has(date)) {
        dailyMap.set(date, {
          date,
          count: 0,
          paid: 0,
          supplied: 0,
          hold: 0,
          refunded: 0,
          paidOnline: 0,
          paidCash: 0,
          holdOnline: 0,
          holdCash: 0,
          holdUnknownMethod: 0,
          depositSurplusLiability: 0,
          unbucketedBalance: 0,
          excessRefund: 0,
          paidUnknownCount: 0,
          moneyExceptionCount: 0,
        });
      }
      return dailyMap.get(date)!;
    };
    if (range.from && range.to) {
      const cur = new Date(range.from + 'T00:00:00');
      const last = new Date(range.to + 'T00:00:00');
      while (cur <= last) {
        ensureDay(dayStr(cur)!);
        cur.setDate(cur.getDate() + 1);
      }
    }
    for (const l of lines) {
      const row = ensureDay(l.date);
      row.count += 1;
      row.paid = round2(row.paid + l.paid);
      row.paidOnline = round2(row.paidOnline + (l.paidOnline ?? 0));
      row.paidCash = round2(row.paidCash + (l.paidCash ?? 0));
      row.holdOnline = round2(row.holdOnline + (l.holdOnline ?? 0));
      row.holdCash = round2(row.holdCash + (l.holdCash ?? 0));
      row.holdUnknownMethod = round2(
        row.holdUnknownMethod + (l.holdUnknownMethod ?? 0),
      );
      row.depositSurplusLiability = round2(
        row.depositSurplusLiability + (l.depositSurplusLiability ?? 0),
      );
      row.unbucketedBalance = round2(
        row.unbucketedBalance + (l.unbucketedBalance ?? 0),
      );
      row.excessRefund = round2(row.excessRefund + (l.excessRefund ?? 0));
      if (l.paidKnown === false) row.paidUnknownCount += 1;
      row.moneyExceptionCount += l.exceptions?.length ?? 0;
      row.supplied = round2(row.supplied + l.supplied);
      row.hold = round2(row.hold + l.hold);
      row.refunded = round2(row.refunded + l.refunded);
    }
    const daily = [...dailyMap.values()].sort((a, b) =>
      a.date.localeCompare(b.date),
    );

    const approvals = await this.listApprovalsInternal(user, {
      from: range.from ?? undefined,
      to: range.to ?? undefined,
      scope,
      narrow,
    });

    // Slice B: under a narrow filter, zero-count vendor/section rows
    // are noise from outside the slice — prune them (counts still
    // reconcile: they contributed 0). Unfiltered reports keep the
    // all-vendors table exactly as before.
    if (narrow) {
      for (let i = byVendor.length - 1; i >= 0; i--) {
        if (byVendor[i].count === 0) byVendor.splice(i, 1);
      }
      for (let i = bySection.length - 1; i >= 0; i--) {
        if (bySection[i].count === 0) bySection.splice(i, 1);
      }
    }

    // Fix round 2 (D9b) — إثبات المطابقة في الرد نفسه: كل جدول
    // مجموعُه يساوي العنوان، وأي باقٍ غير منسوب يظهر صراحةً لا
    // صامتًا. الواجهة تعرض هذه الأرقام تحت الإجماليات.
    const reconciliation = {
      lines: totals.count,
      byVendor: byVendor.reduce((s, r) => s + r.count, 0),
      byCustomer: byCustomer.reduce((s, r) => s + r.count, 0),
      bySection: bySection.reduce((s, r) => s + r.count, 0),
      daily: daily.reduce((s, r) => s + r.count, 0),
      unattributedVendor: unattributedVendor.count,
      unattributedCustomer: unattributedCustomer.count,
      unattributedSection: unattributedSection.count,
      gross: totals.gross,
      byVendorGross: round2(byVendor.reduce((s, r) => s + r.gross, 0)),
      bySectionGross: round2(bySection.reduce((s, r) => s + r.gross, 0)),
      // F32 subs-commission: أعمدة الاشتراك/العمولة المسددة في
      // byVendor تتطابق مع totals (العمولة مش فلوس اشتراك أبدًا).
      byVendorSubscription: round2(
        byVendor.reduce((s, r) => s + r.subscription, 0),
      ),
      byVendorCommissionPaid: round2(
        byVendor.reduce((s, r) => s + r.commissionPaid, 0),
      ),
      // OrderMoney supplement: unknown-method hold reconciles in
      // every aggregation, never dropped from the split.
      hold: totals.hold,
      holdOnline: totals.holdOnline,
      holdCash: totals.holdCash,
      holdUnknownMethod: totals.holdUnknownMethod,
      byVendorHoldUnknownMethod: round2(
        byVendor.reduce((s, r) => s + r.holdUnknownMethod, 0),
      ),
      byCustomerHoldUnknownMethod: round2(
        byCustomer.reduce((s, r) => s + r.holdUnknownMethod, 0),
      ),
      bySectionHoldUnknownMethod: round2(
        bySection.reduce((s, r) => s + r.holdUnknownMethod, 0),
      ),
      dailyHoldUnknownMethod: round2(
        daily.reduce((s, r) => s + r.holdUnknownMethod, 0),
      ),
      depositSurplusLiability: totals.depositSurplusLiability,
      unbucketedBalance: totals.unbucketedBalance,
      excessRefund: totals.excessRefund,
      paidUnknownCount: totals.paidUnknownCount,
      moneyExceptionCount: totals.moneyExceptionCount,
    };
    if (realCustomerScope) {
      for (const r of byVendor) {
        r.commission = 0;
        r.commissionRate = 0;
        r.commissionModel = 'subscription';
        r.commissionReason = '';
        r.commissionPaid = 0;
        r.subscription = 0;
        r.adRevenue = 0;
      }
    }
    return {
      from: range.from,
      to: range.to,
      scope: scope.kind === 'all' ? 'all' : scope.kind,
      person,
      truncated: reportTruncated,
      scanCap: REPORT_SCAN_CAP,
      // adv5 admin P1-2: explicit warning every consumer must show
      // (screen banner, CSV/XLSX header, compare) — totals below
      // are computed from the capped scan, never silently exact.
      truncatedWarningAr: reportTruncated
        ? 'تحذير: البيانات مقطوعة عند ' +
          REPORT_SCAN_CAP +
          ' سطر لكل مصدر — الإجماليات دي مش كاملة للفترة، ضيّق الفترة عشان أرقام دقيقة'
        : null,
      lines,
      totals,
      byVendor,
      byCustomer,
      bySection,
      byProduct,
      daily,
      approvals,
      filters: {
        ...reportFiltersEcho(q, null),
        from: range.from,
        to: range.to,
        narrowActive: !!narrow,
        note: narrow
          ? 'كل الإجماليات والجداول من السطور المصفّاة نفسها؛ تكاليف المنصة وعمولة الموظفين غير منسوبة لشريحة ضيقة فهي صفر هنا'
          : null,
      },
      reconciliation,
      costsByCategory,
      // شغل التوصيل (مناديب الشركات + الحر) في نفس الفترة والنطاق —
      // أرقامه من صفوف التوصيلات المنفذة نفسها وتطابق كشف المندوب.
      deliveryWork: await this.deliveryWorkSection(scope, range, narrow),
    };
  }

  // ---- GET /finance/compare (مقارنة الفترات — شريحة 2 من 8) ----
  // الفترة الحالية (الشهر الحالي افتراضيًا + من–إلى) مقابل الفترة
  // السابقة المساوية في الطول تلقائيًا — من تقريرين قانونيين
  // (GET /finance/report مرتين: الحالية + السابقة)، لا حساب جديد:
  // الفرق والنسبة لكل بند من totals، والمقارنة حسب القسم من
  // bySection في الردين. البوابة: المالك أو حامل budget.view /
  // budget.manage فقط — التاجر/العميل/المندوب والموظف بلا الصلاحية
  // يُرفضون بـ 403 (حتى لو يستطيعون قراءة تقرير نطاقهم هم).
  // من–إلى: الاثنان معًا أو لا شيء (الافتراضي الشهر الحالي)؛ واحد
  // فقط ← 400، لأن السابقة لا تُشتق من نطاق مفتوح الطرف.
  async compare(user: AuthedUser, q: { from?: string; to?: string }) {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser)
      throw new ForbiddenException('المستخدم غير معروف — سجّل دخولك مرة أخرى');
    let allowed =
      dbUser.role === 'admin' &&
      (
        await this.vetoedFinanceCodes(user, dbUser, [
          'budget.view',
          'budget.manage',
        ])
      ).length === 0;
    if (!allowed && dbUser.role !== 'admin') {
      const eff = await effectivePermissions(this.ds, user);
      allowed =
        !eff.scopeVendorId &&
        (eff.permissions.includes('*') ||
          eff.permissions.includes('budget.view') ||
          eff.permissions.includes('budget.manage'));
    }
    if (!allowed) {
      throw new ForbiddenException(
        'مقارنة الفترات للمالك أو صاحب صلاحية عرض الميزانية بس',
      );
    }
    const range = this.parseRange(q); // 400 على تاريخ فاسد أو من > إلى
    if ((range.from && !range.to) || (!range.from && range.to)) {
      throw new BadRequestException(
        'المقارنة محتاجة تاريخ بدء ونهاية معًا، أو ولا واحد (الافتراضي الشهر الحالي)',
      );
    }
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const current =
      range.from && range.to
        ? { from: range.from, to: range.to }
        : currentMonthRange(today);
    const prev = previousRange(current.from, current.to);
    const curRep = await this.report(user, {
      from: current.from,
      to: current.to,
    });
    const prevRep = await this.report(user, { from: prev.from, to: prev.to });
    return {
      current: {
        from: current.from,
        to: current.to,
        totals: curRep.totals,
        bySection: curRep.bySection,
      },
      previous: {
        from: prev.from,
        to: prev.to,
        totals: prevRep.totals,
        bySection: prevRep.bySection,
      },
      truncated: !!(curRep.truncated || prevRep.truncated),
      scanCap: curRep.scanCap,
      truncatedWarningAr:
        curRep.truncatedWarningAr ?? prevRep.truncatedWarningAr ?? null,
      compare: computeBudgetCompare(curRep.totals, prevRep.totals),
      sections: computeBudgetCompareSections(
        curRep.bySection ?? [],
        prevRep.bySection ?? [],
      ),
      scope: curRep.scope,
    };
  }

  // ---- GET /finance/ledger (F7 — دفتر مشتق، لا جدول منفصل) ----
  // شريحة استكمال التقارير المالية: ترقيم حقيقي limit/offset (سقف
  // 500 للصفحة) + الرد {items,total,truncated} — قبلها كان الرد
  // مصفوفة مقطوعة صامتًا عند 500 بلا إجمالي وبلا ترقيم (مقطع
  // scale-check.py كان يتوقع ترقيمًا غير موجود أصلًا).
  // F32 (export-ledger): بناء الصفوف كله في ledgerRows() بلا سقف —
  // ledger() يصفّح فوقها للشاشة، وexportLedger() يصدّرها كاملة
  // (كان ينادي ledger() بلا limit فيرث سقف 500 ويقطع الملف صامتًا).
  async ledger(
    user: AuthedUser,
    q: {
      from?: string;
      to?: string;
      limit?: string;
      offset?: string;
    } & FinanceFilterOpts,
  ) {
    const { rows, scanTruncated, scanCap } = await this.ledgerRows(user, q);
    const limitRaw = Number(q.limit);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(500, Math.max(1, Math.floor(limitRaw)))
      : 500;
    const offset = clampOffset(q.offset); // R4-D463: ?offset=1e30 ceiling
    const items = rows.slice(offset, offset + limit);
    // Batch gaps: ledger screen totals over the WHOLE filtered set
    // (not the page) — same rows the export serialises, so screen
    // totals reconcile with the file to the piastre.
    let inTotal = 0;
    let outTotal = 0;
    for (const r of rows) {
      if (r.direction === 'out')
        outTotal = round2(outTotal + Number(r.amount ?? 0));
      else inTotal = round2(inTotal + Number(r.amount ?? 0));
    }
    return {
      items,
      totals: {
        count: rows.length,
        inTotal,
        outTotal,
        net: round2(inTotal - outTotal),
      },
      total: rows.length,
      truncated: offset + items.length < rows.length,
      scanTruncated,
      scanCap,
      ...(scanTruncated
        ? {
            truncatedWarningAr:
              'تحذير قطع البيانات: مصدر تجاوز سقف المسح — ضيّق الفترة عشان الأرقام تكتمل',
          }
        : {}),
      filters: {
        ...reportFiltersEcho(q, null),
        narrowActive: hasNarrowReportFilters(q),
      },
    };
  }

  // كل حركات الفترة بالنطاق الذي يفرضه resolveScope، مرتبة الأحدث
  // أولًا وبلا أي سقف — المصادر تُجلب كاملة أصلًا (بلا take) ثم
  // تُصفّى بالفترة هنا، فلا تكلفة إضافية على التصدير الكامل.
  private async ledgerRows(
    user: AuthedUser,
    q: { from?: string; to?: string } & FinanceFilterOpts,
  ) {
    const scope = await this.resolveScope(user);
    const range = this.parseRange(q);
    const inRange = (d: Date | string | null | undefined): boolean => {
      if (!d) return false;
      const dt = d instanceof Date ? d : new Date(d);
      if (isNaN(dt.getTime())) return false;
      if (range.start && dt < range.start) return false;
      if (range.end && dt > range.end) return false;
      return true;
    };
    type Row = {
      // Fix round 2 (ledgers) — معرّف ثابت + نشاط الصف، حتى يعرض
      // قسم «المالية والتسويات» الدفتر نفسه (GET /finance/ledger)
      // بأعمدته كاملة (رقم العملية/النشاط) بدل مصدره القديم.
      id: string;
      vendorId: string | null;
      date: string;
      time: string;
      kind:
        | 'receipt'
        | 'subscription'
        | 'commission'
        | 'ad'
        | 'refund'
        | 'cost'
        | 'order';
      label: string;
      amount: number;
      direction: 'in' | 'out';
      ref: string | null;
      actorName: string | null;
      // S4 — the confirmed receipt's reference number + payment
      // method as structured fields (the label already carried the
      // number as text; the owner/vendor reports read these).
      receiptNumber?: string | null;
      method?: string | null;
      // Slice B: narrow-filter attribution (null = unattributed).
      customerId: string | null;
      courierId: string | null;
      companyId: string | null;
      // مصروفات الشركة — فئة التكلفة (لصفوف kind 'cost' فقط).
      category?: string | null;
    };
    const rows: Row[] = [];
    const push = (r: Row) => rows.push(r);
    // adv7 P2-6: every history source is scan-capped (newest
    // first) with an explicit truncation flag on screen, in
    // cashflow and in the export file — the same 20k/source
    // contract the finance report already carries. Date ranges
    // are pushed into the paidAt/date sources below.
    const LEDGER_SCAN_CAP = 20000;
    let scanTruncated = false;
    const cap = <T,>(list: T[]): T[] => {
      if (list.length > LEDGER_SCAN_CAP) {
        scanTruncated = true;
        return list.slice(0, LEDGER_SCAN_CAP);
      }
      return list;
    };
    const paidAtWhere =
      range.start && range.end
        ? { paidAt: Between(range.start, range.end) }
        : range.start
          ? { paidAt: MoreThanOrEqual(range.start) }
          : range.end
            ? { paidAt: LessThanOrEqual(range.end) }
            : {};
    // adv8 P2-5: the range is pushed into EVERY ledger source
    // query, not applied in memory after a newest-20k scan — an old
    // period behind >20k newer movements used to return short even
    // though narrowing the period was the documented remedy.
    // Sources whose row date is a COALESCE (confirmedAt??createdAt
    // etc.) get OR-variants so null-primary rows keep their exact
    // in-memory date semantics.
    const dateCond = () =>
      range.start && range.end
        ? Between(range.start, range.end)
        : range.start
          ? MoreThanOrEqual(range.start)
          : range.end
            ? LessThanOrEqual(range.end)
            : undefined;
    const hasRange = !!(range.start || range.end);
    const coalesceDateWhere = (
      base: Record<string, unknown>,
      fields: string[],
    ): Record<string, unknown>[] => {
      if (!hasRange) return [base];
      return fields.map((f, i) => ({
        ...base,
        ...Object.fromEntries(
          fields.slice(0, i).map((g) => [g, IsNull()]),
        ),
        [f]: dateCond(),
      }));
    };
    // adv-extra P1-2/P2-5 + adv7 P2-6: deliveries only for the
    // orders actually attributed (anchor or group member), never
    // the whole table.
    const deliveriesCache = new Map<string, Delivery[]>();
    const loadDeliveries = async (
      orderIds: string[] = [],
    ): Promise<Delivery[]> => {
      const ids = [...new Set(orderIds.filter(Boolean))];
      if (!ids.length) return [];
      const key = ids.slice().sort().join(',');
      const hit = deliveriesCache.get(key);
      if (hit) return hit;
      let list: Delivery[];
      if (typeof this.deliveries.createQueryBuilder === 'function') {
        list = await this.deliveries
          .createQueryBuilder('d')
          .where(
            `(d."orderId" IN (:...ids) OR EXISTS (
               SELECT 1 FROM jsonb_array_elements_text(
                 COALESCE(d."groupOrderIds", '[]'::jsonb)) g
               WHERE g = ANY(:idsArr)))`,
            { ids, idsArr: ids },
          )
          .getMany();
      } else {
        list = (await this.deliveries.find()).filter((d) =>
          [d.orderId, ...(d.groupOrderIds ?? [])].some((x) =>
            ids.includes(x),
          ),
        );
      }
      deliveriesCache.set(key, list);
      return list;
    };

    // الإيصالات المؤكدة (مال دخل فعلًا — الإيصال المقدَّم وحده لا يدخل).
    const receiptWhere: Record<string, unknown>[] = [];
    if (scope.vendorIds) {
      for (const id of scope.vendorIds)
        receiptWhere.push({ vendorId: id, status: 'confirmed' });
    } else if (scope.kind === 'customer' && scope.customerId) {
      receiptWhere.push({ userId: scope.customerId, status: 'confirmed' });
    } else if (scope.kind !== 'courier') {
      receiptWhere.push({ status: 'confirmed' });
    }
    if (scope.kind !== 'courier' && receiptWhere.length) {
      // adv8 P2-5: confirmedAt??createdAt pushed into the query.
      const list = cap(
        await this.receipts.find({
          where: receiptWhere.flatMap((w) =>
            coalesceDateWhere(w, ['confirmedAt', 'createdAt']),
          ) as never,
          order: { confirmedAt: 'DESC' },
          take: LEDGER_SCAN_CAP + 1,
        }),
      );
      const oIds = [
        ...new Set(list.filter((r) => r.orderId).map((r) => r.orderId!)),
      ];
      const bIds = [
        ...new Set(list.filter((r) => r.bookingId).map((r) => r.bookingId!)),
      ];
      const oRows = oIds.length
        ? await this.orders.find({ where: oIds.map((id) => ({ id })) })
        : [];
      const bRows = bIds.length
        ? await this.bookings.find({ where: bIds.map((id) => ({ id })) })
        : [];
      const oById = new Map(oRows.map((o) => [o.id, o]));
      const bById = new Map(bRows.map((b) => [b.id, b]));
      const confirmerIds = [
        ...new Set(
          list.map((r) => r.confirmedBy).filter((x): x is string => !!x),
        ),
      ];
      const confirmers = confirmerIds.length
        ? await this.users.find({ where: confirmerIds.map((id) => ({ id })) })
        : [];
      const confirmerById = new Map(confirmers.map((u) => [u.id, u]));
      const courierByOrder = courierByOrderId(
        oIds.length ? await loadDeliveries(oIds) : [],
        oIds,
      );
      // adv-extra P2-5: a booking receipt whose booking row carries
      // no vendorId still belongs to its resource's vendor (same
      // COALESCE(b.vendorId, r.vendorId) as the reports) — without
      // it the row dropped under a vendor filter.
      const receiptResIds = [
        ...new Set(
          bRows.map((b) => b.resourceId).filter((x): x is string => !!x),
        ),
      ];
      const receiptRes = receiptResIds.length
        ? await this.resources.find({
            where: receiptResIds.map((id) => ({ id })),
          })
        : [];
      const receiptResById = new Map(receiptRes.map((r) => [r.id, r]));
      for (const r of list) {
        const at = r.confirmedAt ?? r.createdAt;
        if (!inRange(at)) continue;
        const o = r.orderId ? oById.get(r.orderId) : undefined;
        const b = r.bookingId ? bById.get(r.bookingId) : undefined;
        const ref = o?.orderNumber ?? b?.bookingNumber ?? null;
        push({
          id: r.id,
          vendorId:
            o?.vendorId ??
            b?.vendorId ??
            (b?.resourceId
              ? (receiptResById.get(b.resourceId)?.vendorId ?? null)
              : null) ??
            r.vendorId ??
            null,
          date: dayStr(at) ?? '',
          time: timeStr(at),
          kind: 'receipt',
          label: `إيصال مؤكد ${r.receiptNumber ?? 'بدون رقم'} — ${ref ?? ''}`,
          amount: round2(Number(r.amount)),
          direction: 'in',
          ref,
          actorName: r.confirmedBy
            ? (confirmerById.get(r.confirmedBy)?.fullName ?? null)
            : null,
          receiptNumber: r.receiptNumber ?? null,
          method: r.method,
          customerId: r.userId ?? o?.userId ?? b?.userId ?? null,
          courierId: r.orderId ? (courierByOrder.get(r.orderId) ?? null) : null,
          companyId: null,
        });
      }
    }

    // اشتراكات مسددة + عمولات مسددة للمالك (كل صف في subscription_payments مؤكد بطبيعته).
    if (scope.kind === 'all' || scope.kind === 'vendor') {
      const spWhere: Record<string, unknown>[] = [];
      if (scope.vendorIds) {
        for (const id of scope.vendorIds) spWhere.push({ vendorId: id });
      }
      const spList = cap(
        spWhere.length
          ? await this.subPayments.find({
              where: spWhere.map((w) => ({ ...w, ...paidAtWhere })) as never,
              order: { paidAt: 'DESC' },
              take: LEDGER_SCAN_CAP + 1,
            })
          : await this.subPayments.find({
              where: paidAtWhere as never,
              order: { paidAt: 'DESC' },
              take: LEDGER_SCAN_CAP + 1,
            }),
      );
      const vIds = [...new Set(spList.map((s) => s.vendorId))];
      const vRows = vIds.length
        ? await this.vendors.find({ where: vIds.map((id) => ({ id })) })
        : [];
      const vById = new Map(vRows.map((v) => [v.id, v]));
      for (const sp of spList) {
        if (!inRange(sp.paidAt)) continue;
        push({
          id: sp.id,
          vendorId: sp.vendorId,
          date: dayStr(sp.paidAt) ?? '',
          time: timeStr(sp.paidAt),
          kind: sp.kind === 'commission' ? 'commission' : 'subscription',
          label:
            sp.kind === 'commission'
              ? `عمولة مسددة — ${vById.get(sp.vendorId)?.nameAr ?? ''}`
              : `اشتراك شهري مسدد — ${vById.get(sp.vendorId)?.nameAr ?? ''}`,
          amount: round2(Number(sp.amount)),
          direction: 'in',
          ref: vById.get(sp.vendorId)?.nameAr ?? null,
          actorName: null,
          customerId: null,
          courierId: null,
          companyId: null,
        });
      }
      // الإعلانات المدفوعة المؤكدة (F11).
      const adWhere: Record<string, unknown>[] = [];
      if (scope.vendorIds) {
        for (const id of scope.vendorIds) adWhere.push({ vendorId: id });
      }
      const adList = cap(
        adWhere.length
          ? await this.adPayments.find({
              where: adWhere.map((w) => ({ ...w, ...paidAtWhere })) as never,
              order: { paidAt: 'DESC' },
              take: LEDGER_SCAN_CAP + 1,
            })
          : await this.adPayments.find({
              where: paidAtWhere as never,
              order: { paidAt: 'DESC' },
              take: LEDGER_SCAN_CAP + 1,
            }),
      );
      const campIds = [
        ...new Set(adList.map((a) => a.adId).filter((x): x is string => !!x)),
      ];
      const camps = campIds.length
        ? await this.ads.find({ where: campIds.map((id) => ({ id })) })
        : [];
      const campById = new Map(camps.map((c) => [c.id, c]));
      for (const ap of adList) {
        if (!inRange(ap.paidAt)) continue;
        const camp = ap.adId ? campById.get(ap.adId) : undefined;
        // adv8 P1-2: EXACTLY the finance report's rule — revenue
        // only for an EXISTING approved/stopped campaign. A pending
        // campaign's leftover row or an orphan row (campaign gone,
        // no FK on adId) used to count as ledger/cashflow income
        // while the report excluded it: the two screens disagreed.
        if (!camp || !['approved', 'stopped'].includes(camp.status))
          continue;
        push({
          id: ap.id,
          vendorId: ap.vendorId,
          date: dayStr(ap.paidAt) ?? '',
          time: timeStr(ap.paidAt),
          kind: 'ad',
          label: `إعلان مدفوع — ${camp?.titleAr ?? ''}`,
          amount: round2(Number(ap.amount)),
          direction: 'in',
          ref: camp?.titleAr ?? null,
          actorName: null,
          customerId: null,
          courierId: null,
          companyId: null,
        });
      }
    }

    // الاستردادات المعتمدة (مال خارج — اعتماد الاسترداد هو خروج المال من ذمة النشاط).
    if (scope.kind !== 'courier') {
      // adv8 P2-5: reviewedAt??createdAt pushed into the query.
      const rfRows = cap(
        await this.refunds.find({
          where: coalesceDateWhere(
            { status: In([...APPROVED_REFUND_STATUSES]) },
            ['reviewedAt', 'createdAt'],
          ) as never,
          order: { reviewedAt: 'DESC' },
          take: LEDGER_SCAN_CAP + 1,
        }),
      );
      const reviewerIds = [
        ...new Set(
          rfRows.map((r) => r.reviewedBy).filter((x): x is string => !!x),
        ),
      ];
      const reviewers = reviewerIds.length
        ? await this.users.find({ where: reviewerIds.map((id) => ({ id })) })
        : [];
      const reviewerById = new Map(reviewers.map((u) => [u.id, u]));
      // adv-extra P2-5: refund rows carry their order's courier —
      // they used to be courierId:null and vanished under a
      // courier/company filter while admin kept refundsOwed.
      const refundCourierByOrder = courierByOrderId(
        await loadDeliveries(
          rfRows.map((r) => r.orderId).filter((x): x is string => !!x),
        ),
        rfRows.map((r) => r.orderId).filter((x): x is string => !!x),
      );
      for (const r of rfRows) {
        // نفس قاعدة approvedRefundMap: التصفية بقائمة الأنشطة إن وُجدت.
        if (scope.vendorIds && !scope.vendorIds.includes(r.vendorId)) continue;
        if (scope.kind === 'customer' && r.userId !== scope.customerId)
          continue;
        if (Number(r.amount) <= 0) continue;
        const at = r.reviewedAt ?? r.createdAt;
        if (!inRange(at)) continue;
        push({
          id: r.id,
          vendorId: r.vendorId ?? null,
          date: dayStr(at) ?? '',
          time: timeStr(at),
          kind: 'refund',
          label: `استرداد معتمد ${r.requestNumber} — ${r.vendorName ?? ''}`,
          amount: round2(Number(r.amount)),
          direction: 'out',
          ref: r.requestNumber,
          actorName: r.reviewedBy
            ? (reviewerById.get(r.reviewedBy)?.fullName ?? null)
            : null,
          customerId: r.userId ?? null,
          courierId: r.orderId
            ? (refundCourierByOrder.get(r.orderId) ?? null)
            : null,
          companyId: null,
        });
      }
    }

    // التحصيل النقدي عند التسليم (COD الموصَّل — لا إيصال له، فلا يظهر في صفوف الإيصالات).
    if (scope.kind !== 'courier') {
      const codWhere: Record<string, unknown>[] = [];
      // تدقيق 2026-12-10: النقدي في الموقع (cash_on_site) تحصيل
      // كاش زي COD بالظبط — كان غائبًا من الدفتر والتدفق النقدي.
      for (const pm of ['cash_on_delivery', 'cash_on_site']) {
        if (scope.vendorIds) {
          for (const id of scope.vendorIds)
            codWhere.push({
              vendorId: id,
              paymentMethod: pm,
              status: 'delivered',
            });
        } else if (scope.kind === 'customer' && scope.customerId) {
          codWhere.push({
            userId: scope.customerId,
            paymentMethod: pm,
            status: 'delivered',
          });
        } else {
          codWhere.push({ paymentMethod: pm, status: 'delivered' });
        }
      }
      // adv8 P2-5: COD date is delivery.deliveredAt ?? order.updatedAt.
      // Push both legs: orders updated in range, plus orders whose
      // delivery was delivered in range (fetched by id, COD/scope
      // criteria re-checked in memory). No range = previous scan.
      let codList: Order[];
      if (!hasRange) {
        codList = cap(
          await this.orders.find({
            where: codWhere as never,
            order: { updatedAt: 'DESC' },
            take: LEDGER_SCAN_CAP + 1,
          }),
        );
      } else {
        const byUpdated = await this.orders.find({
          where: codWhere.map((w) => ({
            ...w,
            updatedAt: dateCond(),
          })) as never,
          order: { updatedAt: 'DESC' },
          take: LEDGER_SCAN_CAP + 1,
        });
        const deliveredInRange = await this.deliveries.find({
          where: { deliveredAt: dateCond() } as never,
          order: { deliveredAt: 'DESC' },
          take: LEDGER_SCAN_CAP + 1,
        });
        if (
          byUpdated.length > LEDGER_SCAN_CAP ||
          deliveredInRange.length > LEDGER_SCAN_CAP
        )
          scanTruncated = true;
        const deliveredOrderIds = [
          ...new Set(
            deliveredInRange
              .slice(0, LEDGER_SCAN_CAP)
              .flatMap((d) => [d.orderId, ...(d.groupOrderIds ?? [])])
              .filter(Boolean),
          ),
        ];
        const byDelivered = deliveredOrderIds.length
          ? await this.orders.find({
              where: deliveredOrderIds.map((id) => ({ id })) as never,
            })
          : [];
        const codOk = (o: Order) =>
          o.paymentMethod != null &&
          ['cash_on_delivery', 'cash_on_site'].includes(o.paymentMethod) &&
          o.status === 'delivered' &&
          (!scope.vendorIds ||
            (o.vendorId != null && scope.vendorIds.includes(o.vendorId))) &&
          (scope.kind !== 'customer' || o.userId === scope.customerId);
        const merged = new Map<string, Order>();
        for (const o of byUpdated.slice(0, LEDGER_SCAN_CAP))
          merged.set(o.id, o);
        for (const o of byDelivered) if (codOk(o)) merged.set(o.id, o);
        codList = [...merged.values()];
        if (codList.length > LEDGER_SCAN_CAP) {
          scanTruncated = true;
          codList = codList.slice(0, LEDGER_SCAN_CAP);
        }
      }
      const dRows = codList.length
        ? await loadDeliveries(codList.map((o) => o.id))
        : [];
      // adv-extra P1-2: group members + non-cancelled + deterministic
      // (a cancelled delivery's deliveredAt/courier never dates or
      // attributes the COD collection).
      const dByOrder = new Map(
        codList
          .map((o) => [o.id, pickOrderDelivery(dRows, o.id)] as const)
          .filter(([, d]) => !!d),
      );
      for (const o of codList) {
        const at = dByOrder.get(o.id)?.deliveredAt ?? o.updatedAt;
        if (!inRange(at)) continue;
        push({
          id: o.id,
          vendorId: o.vendorId,
          date: dayStr(at) ?? '',
          time: timeStr(at),
          kind: 'order',
          label: `تحصيل نقدي عند التسليم — ${o.orderNumber}`,
          // رصيد محفظة مطبَّق على طلب كاش (صفوف قديمة قبل قصر الصرف
          // على الدفع المباشر) ليس نقدًا استلمه المندوب — النقدي
          // الفعلي = الإجمالي − الرصيد، وإلا اتحسب المال مرتين.
          amount: Math.max(
            0,
            round2(Number(o.total) - Number(o.walletCreditApplied ?? 0)),
          ),
          direction: 'in',
          ref: o.orderNumber,
          actorName: null,
          customerId: o.userId ?? null,
          courierId: dByOrder.get(o.id)?.courierId ?? null,
          companyId: null,
        });
      }
    }

    // تدقيق 2026-12-10: تحصيل كاش الحجوزات (كله-كاش أو باقي كاش
    // عند الحضور) لا إيصال له — confirmCashBooking لا يكتب إيصالًا،
    // فكان غائبًا من الدفتر والتدفق النقدي رغم إنه داخل في paid.
    // المبلغ هو paidCashAmount المتتبع، والتاريخ balancePaidAt
    // (دفع الباقي) وإلا paidAt.
    if (scope.kind !== 'courier') {
      const bkWhere: Record<string, unknown>[] = [];
      if (scope.vendorIds) {
        for (const id of scope.vendorIds) bkWhere.push({ vendorId: id });
      } else if (scope.kind === 'customer' && scope.customerId) {
        bkWhere.push({ userId: scope.customerId });
      } else {
        bkWhere.push({});
      }
      // adv8 P2-5: balancePaidAt??paidAt??createdAt pushed into
      // the query, and only cash-bearing bookings load at all.
      const bkList = cap(
        await this.bookings.find({
          where: bkWhere.flatMap((w) =>
            coalesceDateWhere(
              { ...w, paidCashAmount: MoreThan(0) },
              ['balancePaidAt', 'paidAt', 'createdAt'],
            ),
          ) as never,
          order: { paidAt: 'DESC' },
          take: LEDGER_SCAN_CAP + 1,
        }),
      );
      for (const b of bkList) {
        const cash = round2(Number(b.paidCashAmount ?? 0));
        // حجز اتلغى بعد تحصيل كاش: التحصيل حدث فعلًا ويقابله سطر
        // الاسترداد الخارج — استبعاده كان يخلي الصافي سالبًا وهميًا.
        if (!(cash > 0)) continue;
        const at = b.balancePaidAt ?? b.paidAt ?? b.createdAt;
        if (!inRange(at)) continue;
        push({
          id: b.id,
          vendorId: b.vendorId ?? null,
          date: dayStr(at) ?? '',
          time: timeStr(at),
          kind: 'order',
          label: `تحصيل نقدي حجز — ${b.bookingNumber}`,
          amount: cash,
          direction: 'in',
          ref: b.bookingNumber,
          actorName: null,
          customerId: b.userId ?? null,
          courierId: null,
          companyId: null,
        });
      }
    }

    // تدقيق 2026-12-10: مدفوعات شركات التوصيل (اشتراك/عمولة) مال
    // داخل للمنصة — كانت في تقرير المالك وغائبة من الدفتر والتدفق.
    if (scope.kind === 'all') {
      const cpList = cap(
        await this.companyPayments.find({
          where: paidAtWhere as never,
          order: { paidAt: 'DESC' },
          take: LEDGER_SCAN_CAP + 1,
        }),
      );
      const cpCompanyIds = [...new Set(cpList.map((x) => x.companyId))];
      const cpCompanies = cpCompanyIds.length
        ? await this.companies.find({
            where: cpCompanyIds.map((id) => ({ id })),
          })
        : [];
      const cpNameById = new Map(cpCompanies.map((c) => [c.id, c.name]));
      for (const cp of cpList) {
        if (!inRange(cp.paidAt)) continue;
        push({
          id: cp.id,
          vendorId: null,
          date: dayStr(cp.paidAt) ?? '',
          time: timeStr(cp.paidAt),
          kind: cp.kind === 'commission' ? 'commission' : 'subscription',
          label:
            cp.kind === 'commission'
              ? `عمولة شركة توصيل — ${cpNameById.get(cp.companyId) ?? ''}`
              : `اشتراك شركة توصيل — ${cpNameById.get(cp.companyId) ?? ''}`,
          amount: round2(Number(cp.amount)),
          direction: 'in',
          ref: cpNameById.get(cp.companyId) ?? null,
          actorName: null,
          customerId: null,
          courierId: null,
          companyId: cp.companyId,
        });
      }
    }

    // التكاليف (المالك فقط).
    if (scope.isOwnerLike) {
      const costRows = cap(
        await this.costs.find({
          where: {
            ...(range.from && range.to
              ? { date: Between(range.from, range.to) }
              : range.from
                ? { date: MoreThanOrEqual(range.from) }
                : range.to
                  ? { date: LessThanOrEqual(range.to) }
                  : {}),
          } as never,
          order: { date: 'DESC' },
          take: LEDGER_SCAN_CAP + 1,
        }),
      );
      const catNames = new Map(
        (await this.expenseCats.find()).map((c) => [c.id, c.name]),
      );
      const creatorIds = [
        ...new Set(
          costRows.map((c) => c.createdById).filter((x): x is string => !!x),
        ),
      ];
      const creators = creatorIds.length
        ? await this.users.find({ where: creatorIds.map((id) => ({ id })) })
        : [];
      const creatorById = new Map(creators.map((u) => [u.id, u]));
      for (const c of costRows) {
        if (range.from && c.date < range.from) continue;
        if (range.to && c.date > range.to) continue;
        push({
          id: c.id,
          vendorId: null,
          date: c.date,
          time: '',
          kind: 'cost',
          label: c.label,
          amount: round2(Number(c.amount)),
          direction: 'out',
          ref: null,
          actorName: c.createdById
            ? (creatorById.get(c.createdById)?.fullName ?? null)
            : null,
          category: c.categoryId ? (catNames.get(c.categoryId) ?? null) : null,
          customerId: null,
          courierId: null,
          companyId: null,
        });
      }
    }

    // Slice B: same narrow intersection as the finance report — a
    // supplied filter matches only rows attributed to it; costs and
    // other unattributed rows drop out, never leak unfiltered.
    const narrow = await this.resolveFinanceFilters(q);
    const kept = narrow
      ? rows.filter((r) => financeRowMatches(narrow, r))
      : rows;
    kept.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
    return { rows: kept, scanTruncated, scanCap: LEDGER_SCAN_CAP };
  }

  // ---- GET /finance/costs + POST /finance/costs ----
  // قراءة التكاليف: المالك أو حامل budget.view/budget.manage أو
  // expenses.view/expenses.manage. التاجر/العميل/المندوب والموظف
  // بلا أي منها يرون totals.costs = 0 في تقريرهم أصلًا، فتفصيل
  // التكاليف محجوب عنهم هنا بـ 403.
  private async assertCanViewCosts(user: AuthedUser): Promise<void> {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser)
      throw new ForbiddenException('المستخدم غير معروف — سجّل دخولك مرة أخرى');
    if (dbUser.role === 'admin') {
      const vetoed = await this.vetoedFinanceCodes(user, dbUser, [
        'budget.view',
        'budget.manage',
        'expenses.view',
        'expenses.manage',
      ]);
      if (!vetoed.length) return;
      throw new ForbiddenException(
        'عرض تكاليف المنصة للمالك أو صاحب صلاحية الميزانية/المصروفات بس',
      );
    }
    const eff = await effectivePermissions(this.ds, user);
    if (eff.scopeVendorId)
      throw new ForbiddenException(
        'عرض تكاليف المنصة للمالك أو صاحب صلاحية الميزانية/المصروفات بس',
      );
    const p = eff.permissions;
    if (
      p.includes('*') ||
      p.includes('budget.view') ||
      p.includes('budget.manage') ||
      p.includes('expenses.view') ||
      p.includes('expenses.manage')
    )
      return;
    throw new ForbiddenException(
      'عرض تكاليف المنصة للمالك أو صاحب صلاحية الميزانية/المصروفات بس',
    );
  }

  // تسجيل التكاليف: المالك أو حامل budget.manage فقط.
  // (expenses.manage يكتب في /finance/expenses حين تُدمج مصروفات
  // الشركة، لا في هذه النقطة — انظر تقرير الشريحة.)
  private async assertCanManageCosts(user: AuthedUser): Promise<void> {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser)
      throw new ForbiddenException('المستخدم غير معروف — سجّل دخولك مرة أخرى');
    if (dbUser.role === 'admin') {
      const vetoed = await this.vetoedFinanceCodes(user, dbUser, [
        'budget.manage',
      ]);
      if (!vetoed.length) return;
      throw new ForbiddenException(
        'تسجيل تكاليف المنصة للمالك أو مدير الميزانية بس',
      );
    }
    const eff = await effectivePermissions(this.ds, user);
    if (
      !eff.scopeVendorId &&
      (eff.permissions.includes('*') ||
        eff.permissions.includes('budget.manage'))
    )
      return;
    throw new ForbiddenException(
      'تسجيل تكاليف المنصة للمالك أو مدير الميزانية بس',
    );
  }

  // تكاليف المنصة المسجلة (ما يسجله المالك) — تُطرح من الربح.
  // القراءة: المالك أو حامل budget.view/budget.manage (شريحة
  // التدفق النقدي/قائمة الدخل)؛ التاجر/العميل 403.
  async listCosts(user: AuthedUser) {
    await this.assertCanViewCosts(user);
    const rows = await this.costs.find({
      order: { date: 'DESC', createdAt: 'DESC' },
    });
    const catNames = new Map(
      (await this.expenseCats.find()).map((c) => [c.id, c.name]),
    );
    return rows.map((c) => ({
      id: c.id,
      date: c.date,
      label: c.label,
      amount: round2(Number(c.amount)),
      createdAt: c.createdAt,
      categoryId: c.categoryId ?? null,
      categoryName: c.categoryId ? (catNames.get(c.categoryId) ?? null) : null,
      receiptUrl: c.receiptUrl ?? null,
    }));
  }

  /** Phase4 money2 audit: expense/cost creation had NO idempotency
   *  at all — a double-tap, a retried request after a timeout, or an
   *  offline-queue replay duplicated the salary/rent row and
   *  understated profit twice (the frontend submit lock covers one
   *  tab only; /finance/costs had not even that). Same contract as
   *  the people-module money setters: the key rides in the audit
   *  details, replay is scoped to the full intent (date+label+
   *  amount+category), and check+insert+audit run in one transaction
   *  under an advisory lock so concurrent duplicates serialise.
   *  createCost also wrote NO audit row before — a P&L cost with no
   *  actor trail; it now logs 'cost.created' like expenses do. */
  private async insertCostIdempotent(
    user: AuthedUser,
    action: 'expense.created' | 'cost.created',
    fields: {
      date: string;
      label: string;
      amount: number;
      categoryId: string | null;
      receiptUrl: string | null;
    },
    idempotencyKey?: string,
  ): Promise<{ row: PlatformCost; replayed: boolean }> {
    const key = String(idempotencyKey ?? '').trim() || null;
    const run = async (man: {
      getRepository: (e: never) => Repository<never>;
      query: (q: string, params?: unknown[]) => Promise<unknown>;
    }) => {
      const costs = man.getRepository(
        PlatformCost as never,
      ) as unknown as Repository<PlatformCost>;
      const audit = man.getRepository(
        AuditLog as never,
      ) as unknown as Repository<AuditLog>;
      if (key) {
        await man.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `finance-cost-idem:${action}:${key}`,
        ]);
        const priors = await audit
          .createQueryBuilder('a')
          .where('a.action = :action', { action })
          .andWhere(`a.details ->> 'idempotencyKey' = :k`, { k: key })
          .orderBy('a."createdAt"', 'ASC')
          .getMany();
        for (const prior of priors) {
          const d = prior.details ?? {};
          const sameIntent =
            d.date === fields.date &&
            d.label === fields.label &&
            Math.abs(Number(d.amount) - fields.amount) < 0.005 &&
            (d.categoryId ?? null) === fields.categoryId;
          if (!sameIntent) continue;
          const expenseId =
            typeof d.expenseId === 'string'
              ? d.expenseId
              : typeof d.expenseId === 'number' ||
                  typeof d.expenseId === 'bigint'
                ? String(d.expenseId)
                : '';
          const existing = expenseId
            ? await costs.findOne({ where: { id: expenseId } })
            : null;
          if (existing) return { row: existing, replayed: true };
        }
      }
      const row = await costs.save(
        costs.create({ ...fields, createdById: user.id }),
      );
      const actor = await this.users.findOne({ where: { id: user.id } });
      await audit.save(
        audit.create({
          actorId: user.id,
          actorName: actor?.fullName ?? null,
          action,
          resourceType: 'expense',
          resourceId: row.id,
          resourceName: fields.label,
          details: {
            label: fields.label,
            amount: fields.amount,
            date: fields.date,
            categoryId: fields.categoryId,
            expenseId: row.id,
            idempotencyKey: key,
          },
        }),
      );
      return { row, replayed: false };
    };
    if (typeof this.ds?.transaction === 'function') {
      return this.ds.transaction(async (man) => run(man as never));
    }
    return run({
      getRepository: (e: never) =>
        (e === (PlatformCost as never)
          ? this.costs
          : this.audit) as unknown as Repository<never>,
      query: () => Promise.resolve(undefined),
    });
  }

  // سجّل تكلفة جديدة (المالك أو حامل budget.manage) — تظهر في التقرير وتُطرح من الربح.
  async createCost(user: AuthedUser, dto: CreateCostDto) {
    assertRealDateStr(dto.date, 'تاريخ التكلفة'); // R4-D464: regex-only DTO let 2026-02-30 500 at the date column
    await this.assertCanManageCosts(user);
    if (dto.receiptUrl && !parseOwnReceiptPhotoRef(dto.receiptUrl, user.id)) {
      throw new BadRequestException(RECEIPT_PHOTO_NOT_APP_ISSUED_AR);
    }
    const label = dto.label.trim();
    if (!label) throw new BadRequestException('الاسم إجباري');
    if (dto.categoryId) {
      const cat = await this.expenseCats.findOne({
        where: { id: dto.categoryId },
      });
      if (!cat) throw new NotFoundException('القسم غير موجود');
    }
    const { row, replayed } = await this.insertCostIdempotent(
      user,
      'cost.created',
      {
        date: dto.date,
        label,
        amount: round2(Number(dto.amount)),
        categoryId: dto.categoryId ?? null,
        receiptUrl: dto.receiptUrl?.trim() || null,
      },
      dto.idempotencyKey,
    );
    // تنبيهات الميزانية (شريحة 8): فحص فئة التكلفة الجديدة في شهر
    // تاريخها — التنبيه ثانوي ولا يجب أن يُفشل تسجيل التكلفة نفسه.
    if (row.categoryId && !replayed) {
      try {
        await this.checkBudgetAlertsForCategory(
          user,
          row.categoryId,
          monthOfExpenseDate(row.date),
        );
      } catch (e) {
        console.error(
          'budget alert check failed',
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
      }
    }
    return {
      id: row.id,
      date: row.date,
      label: row.label,
      amount: round2(Number(row.amount)),
      createdAt: row.createdAt,
      categoryId: row.categoryId ?? null,
      receiptUrl: row.receiptUrl ?? null,
    };
  }

  // ---- مصروفات الشركة (Ahmed 2026-12-08 20:34) ----
  // الصلاحية يفرضها الحارس على نقاط النهاية (expenses.view/manage)؛
  // الخدمة نفسها لا تعيد فحصها — القسم كله لموظفي الشركة فقط (بلا
  // نطاق تاجر/عميل: مصروف الشركة يُرى كاملًا لمن يحمل الصلاحية).
  /** Task-B: unique-violation (23505) from a concurrent duplicate
   *  is the same Arabic 400 the sequential dup check returns —
   *  never a bare 500. Rethrows anything else. */
  private rethrowDupAsBadRequest(e: unknown, messageAr: string): never {
    const code =
      (e as { code?: string; driverError?: { code?: string } })?.driverError
        ?.code ?? (e as { code?: string })?.code;
    if (e instanceof QueryFailedError && code === '23505') {
      throw new BadRequestException(messageAr);
    }
    throw e;
  }

  private async logExpense(
    user: AuthedUser,
    action: string,
    resourceType: string,
    resourceId: string,
    details: Record<string, unknown> = {},
  ) {
    const actor = await this.users.findOne({ where: { id: user.id } });
    await this.audit.save(
      this.audit.create({
        actorId: user.id,
        actorName: actor?.fullName ?? null,
        action,
        resourceType,
        resourceId,
        details,
        resourceName:
          (details.name as string) ?? (details.label as string) ?? null,
      }),
    );
  }

  // الفئات الخمس الجاهزة تُزرع عند أول استخدام (مرة واحدة — إن كان
  // الجدول فارغًا). لا زرع في التقرير المالي نفسه حتى لا يكتب التقرير.
  private async ensureDefaultCategories(): Promise<void> {
    const n = await this.expenseCats.count();
    if (n > 0) return;
    try {
      await this.expenseCats.save(
        DEFAULT_EXPENSE_CATEGORIES.map((name) =>
          this.expenseCats.create({ name, isDefault: true }),
        ),
      );
    } catch (e) {
      // Task-B: two first-uses raced the seed; name is unique, so
      // the loser takes 23505 — the defaults exist either way.
      const code =
        (e as { code?: string; driverError?: { code?: string } })?.driverError
          ?.code ?? (e as { code?: string })?.code;
      if (!(e instanceof QueryFailedError && code === '23505')) throw e;
    }
  }

  private async categoryMap(): Promise<Map<string, ExpenseCategory>> {
    const cats = await this.expenseCats.find();
    return new Map(cats.map((c) => [c.id, c]));
  }

  private expenseView(
    c: PlatformCost,
    cats: Map<string, ExpenseCategory>,
    names: Map<string, string | null>,
  ) {
    const cat = c.categoryId ? cats.get(c.categoryId) : undefined;
    return {
      id: c.id,
      date: c.date,
      label: c.label,
      amount: round2(Number(c.amount)),
      categoryId: c.categoryId ?? null,
      categoryName: cat?.name ?? UNCATEGORIZED_EXPENSE_NAME,
      receiptUrl: c.receiptUrl ?? null,
      createdById: c.createdById ?? null,
      createdByName: names.get(c.createdById ?? '') ?? null,
      createdAt: c.createdAt,
    };
  }

  // فئات المصروفات (مع عدّ المصروفات في كل فئة — لحجب مسح المستخدمة).
  async listExpenseCategories(user?: AuthedUser) {
    await this.ensureDefaultCategories();
    const catRows = await this.expenseCats.find({
      order: { createdAt: 'ASC' },
    });
    // i18n8 stale-rest: stale manual category nameEn masked for
    // expenses.view readers; its creator / platform owner keeps
    // text + stale marker.
    const cats = await fillRowsWithStaleMask(
      this.ds,
      'expense_categories',
      catRows,
      (c) => user?.role === 'admin' || (!!user && c.createdById === user.id),
    );
    const counts = new Map<string, number>();
    for (const c of await this.costs.find({ select: { categoryId: true } })) {
      if (c.categoryId)
        counts.set(c.categoryId, (counts.get(c.categoryId) ?? 0) + 1);
    }
    return cats.map((c) => ({
      id: c.id,
      name: c.name,
      nameEn: c.nameEn ?? null,
      ...(Array.isArray(c.translationStaleFields)
        ? {
            translationStaleFields: c.translationStaleFields,
            nameEnTranslationStale: true,
          }
        : {}),
      isDefault: c.isDefault,
      expenseCount: counts.get(c.id) ?? 0,
      createdAt: c.createdAt,
    }));
  }

  async createExpenseCategory(user: AuthedUser, dto: CreateExpenseCategoryDto) {
    await this.ensureDefaultCategories();
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('الاسم إجباري');
    const dup = await this.expenseCats.findOne({ where: { name } });
    if (dup) throw new BadRequestException('التصنيف ده موجود أصلًا');
    let row: ExpenseCategory;
    try {
      row = await this.expenseCats.save(
        this.expenseCats.create({
          name,
          isDefault: false,
          createdById: user.id,
        }),
      );
    } catch (e) {
      this.rethrowDupAsBadRequest(e, 'التصنيف ده موجود أصلًا');
    }
    await this.logExpense(
      user,
      'expense.category_created',
      'expense_category',
      row.id,
      { name },
    );
    return {
      id: row.id,
      name: row.name,
      nameEn: row.nameEn ?? null,
      isDefault: row.isDefault,
      expenseCount: 0,
      createdAt: row.createdAt,
    };
  }

  async updateExpenseCategory(
    user: AuthedUser,
    id: string,
    dto: UpdateExpenseCategoryDto,
  ) {
    if (!UUID_RE.test(id)) throw new NotFoundException('القسم غير موجود');
    const row = await this.expenseCats.findOne({ where: { id } });
    if (!row) throw new NotFoundException('القسم غير موجود');
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('الاسم إجباري');
    const dup = await this.expenseCats.findOne({ where: { name } });
    if (dup && dup.id !== id)
      throw new BadRequestException('التصنيف ده موجود أصلًا');
    row.name = name;
    try {
      await this.expenseCats.save(row);
    } catch (e) {
      this.rethrowDupAsBadRequest(e, 'التصنيف ده موجود أصلًا');
    }
    await this.logExpense(
      user,
      'expense.category_updated',
      'expense_category',
      row.id,
      { name },
    );
    return {
      id: row.id,
      name: row.name,
      nameEn: row.nameEn ?? null,
      isDefault: row.isDefault,
      createdAt: row.createdAt,
    };
  }

  async deleteExpenseCategory(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('القسم غير موجود');
    const row = await this.expenseCats.findOne({ where: { id } });
    if (!row) throw new NotFoundException('القسم غير موجود');
    // الفئة «مستخدمة» إن كان فيها مصروف فعلي أو ميزانية محددة —
    // الميزانية تشير للفئة، فمسحها كان سيترك ميزانية يتيمة بلا اسم.
    // DB hardening: recurring rules also reference the category —
    // deleting it orphaned them (the guard counted costs+budgets only).
    const used =
      (await this.costs.count({ where: { categoryId: id } })) +
      (await this.budgets.count({ where: { categoryId: id } })) +
      (await this.recRules.count({ where: { categoryId: id } }));
    if (used > 0)
      throw new BadRequestException(
        'التصنيف ده مستخدم في مصروفات — ماينفعش يتمسح',
      );
    const delCat = await this.expenseCats.delete({ id });
    if (!delCat.affected) throw new NotFoundException('القسم غير موجود');
    await this.logExpense(
      user,
      'expense.category_deleted',
      'expense_category',
      id,
      { name: row.name },
    );
    return { deleted: true };
  }

  // تقرير المصروفات: شهري افتراضيًا (الشهر الحالي) أو فترة من–إلى
  // + فلتر فئة؛ إجمالي كل فئة + الإجمالي العام + تفصيلة كل مصروف.
  async listExpenses(
    user: AuthedUser,
    q: { from?: string; to?: string; categoryId?: string },
  ) {
    if ((q.from && !isRealDateStr(q.from)) || (q.to && !isRealDateStr(q.to))) {
      throw new BadRequestException(
        'التاريخ غير صحيح — اكتب تاريخًا حقيقيًا بصيغة YYYY-MM-DD',
      );
    }
    if (q.from && q.to && q.from > q.to)
      throw new BadRequestException(
        'تاريخ البدء لازم يكون قبل تاريخ النهاية أو يساويها',
      );
    if (q.categoryId && !UUID_RE.test(q.categoryId))
      throw new BadRequestException('معرّف التصنيف غير صحيح');
    const range = expenseReportRange(q.from, q.to);
    await this.ensureDefaultCategories();
    const cats = await this.categoryMap();
    const qb = this.costs
      .createQueryBuilder('c')
      .where('c.date >= :from', { from: range.from })
      .andWhere('c.date <= :to', { to: range.to });
    if (q.categoryId) qb.andWhere('c.categoryId = :cat', { cat: q.categoryId });
    const rows = await qb
      .orderBy('c.date', 'DESC')
      .addOrderBy('c.createdAt', 'DESC')
      .getMany();
    const creatorIds = [
      ...new Set(
        rows.map((r) => r.createdById).filter((x): x is string => !!x),
      ),
    ];
    const creators = creatorIds.length
      ? await this.users.find({ where: creatorIds.map((id) => ({ id })) })
      : [];
    const names = new Map(creators.map((u) => [u.id, u.fullName]));
    const items = rows.map((r) => this.expenseView(r, cats, names));
    const totals = groupExpensesByCategory(
      rows.map((r) => ({
        categoryId: r.categoryId ?? null,
        categoryName: r.categoryId
          ? (cats.get(r.categoryId)?.name ?? null)
          : null,
        amount: Number(r.amount),
      })),
    );
    return {
      from: range.from,
      to: range.to,
      items,
      totals,
      categories: [...cats.values()].map((c) => ({
        id: c.id,
        name: c.name,
        isDefault: c.isDefault,
      })),
    };
  }

  async createExpense(user: AuthedUser, dto: CreateExpenseDto) {
    assertRealDateStr(dto.date, 'تاريخ المصروف'); // R4-D464
    await this.ensureDefaultCategories();
    const label = dto.label.trim();
    if (!label) throw new BadRequestException('الاسم إجباري');
    if (dto.categoryId) {
      const cat = await this.expenseCats.findOne({
        where: { id: dto.categoryId },
      });
      if (!cat) throw new NotFoundException('القسم غير موجود');
    }
    if (dto.receiptUrl && !parseOwnReceiptPhotoRef(dto.receiptUrl, user.id)) {
      throw new BadRequestException(RECEIPT_PHOTO_NOT_APP_ISSUED_AR);
    }
    const actor = await this.users.findOne({ where: { id: user.id } });
    const { row, replayed } = await this.insertCostIdempotent(
      user,
      'expense.created',
      {
        date: dto.date,
        label,
        amount: round2(Number(dto.amount)),
        categoryId: dto.categoryId ?? null,
        receiptUrl: dto.receiptUrl?.trim() || null,
      },
      dto.idempotencyKey,
    );
    // تنبيهات الميزانية (شريحة 8): فحص فئة المصروف الجديد في شهر
    // تاريخه — التنبيه ثانوي ولا يجب أن يُفشل تسجيل المصروف نفسه.
    if (row.categoryId && !replayed) {
      try {
        await this.checkBudgetAlertsForCategory(
          user,
          row.categoryId,
          monthOfExpenseDate(row.date),
        );
      } catch (e) {
        console.error(
          'budget alert check failed',
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
      }
    }
    const cats = await this.categoryMap();
    return this.expenseView(
      row,
      cats,
      new Map([[user.id, actor?.fullName ?? null]]),
    );
  }

  async updateExpense(user: AuthedUser, id: string, dto: UpdateExpenseDto) {
    if (!UUID_RE.test(id)) throw new NotFoundException('المصروف غير موجود');
    const row = await this.costs.findOne({ where: { id } });
    if (!row) throw new NotFoundException('المصروف غير موجود');
    if (dto.categoryId !== undefined && dto.categoryId !== null) {
      const cat = await this.expenseCats.findOne({
        where: { id: dto.categoryId },
      });
      if (!cat) throw new NotFoundException('القسم غير موجود');
    }
    if (dto.date !== undefined) {
      assertRealDateStr(dto.date, 'تاريخ المصروف');
      row.date = dto.date;
    } // R4-D464
    if (dto.label !== undefined) {
      const label = dto.label.trim();
      if (!label) throw new BadRequestException('الاسم إجباري');
      row.label = label;
    }
    if (dto.amount !== undefined) row.amount = round2(Number(dto.amount));
    if (dto.categoryId !== undefined) row.categoryId = dto.categoryId;
    if (dto.receiptUrl !== undefined) {
      if (dto.receiptUrl && !parseOwnReceiptPhotoRef(dto.receiptUrl, user.id)) {
        throw new BadRequestException(RECEIPT_PHOTO_NOT_APP_ISSUED_AR);
      }
      row.receiptUrl = dto.receiptUrl?.trim() || null;
    }
    // MoneyWF audit: conditional update — a plain save() after a
    // concurrent delete could resurrect the expense (and its audit
    // row claimed an update to a deleted salary). affected=0 = gone.
    const updExp = await this.costs.update(
      { id: row.id },
      {
        date: row.date,
        label: row.label,
        amount: row.amount,
        categoryId: row.categoryId ?? null,
        receiptUrl: row.receiptUrl ?? null,
      },
    );
    if (!updExp.affected) throw new NotFoundException('المصروف غير موجود');
    await this.logExpense(user, 'expense.updated', 'expense', row.id, {
      label: row.label,
      amount: row.amount,
      date: row.date,
    });
    const cats = await this.categoryMap();
    const actor = row.createdById
      ? await this.users.findOne({ where: { id: row.createdById } })
      : null;
    return this.expenseView(
      row,
      cats,
      new Map([[row.createdById ?? '', actor?.fullName ?? null]]),
    );
  }

  async deleteExpense(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('المصروف غير موجود');
    const row = await this.costs.findOne({ where: { id } });
    if (!row) throw new NotFoundException('المصروف غير موجود');
    const delExp = await this.costs.delete({ id });
    if (!delExp.affected) throw new NotFoundException('المصروف غير موجود');
    await this.logExpense(user, 'expense.deleted', 'expense', id, {
      label: row.label,
      amount: row.amount,
      date: row.date,
    });
    return { deleted: true };
  }

  // ---- الميزانية التخطيطية (منسق ميزانية الشركة — شريحة 6، 2026-12-08) ----
  // الصلاحية يفرضها الحارس على نقاط النهاية (budget.view/manage)؛
  // الخدمة نفسها لا تعيد فحصها — القسم كله لموظفي الشركة فقط (بلا
  // نطاق تاجر/عميل: ميزانية الشركة تُرى كاملة لمن يحمل الصلاحية).
  // الفعلي لا يُخزَّن — يُحسب من المصروفات الفعلية (PlatformCost)
  // في نفس الشهر، فالمقارنة لا يمكن أن تختلف عن المصروفات المسجلة.
  private budgetView(
    b: Budget,
    catName: string | null,
    setByName: string | null,
  ) {
    return {
      id: b.id,
      categoryId: b.categoryId,
      categoryName: catName,
      month: b.month,
      amount: round2(Number(b.amount)),
      setById: b.setById ?? null,
      setByName,
      setAt: b.createdAt,
      updatedAt: b.updatedAt,
    };
  }

  // تقرير المقارنة: لكل فئة المخطط والفعلي والمتبقي ونسبة الاستهلاك
  // والتجاوز + الإجمالي العام؛ الشهر الحالي افتراضي (تقويم القاهرة).
  async budgetComparison(user: AuthedUser, month?: string) {
    if (month !== undefined && !isValidMonth(month)) {
      throw new BadRequestException('الشهر لازم يكون بصيغة YYYY-MM');
    }
    const m = month ?? currentBudgetMonth();
    const range = monthRangeOf(m);
    await this.ensureDefaultCategories();
    const cats = await this.categoryMap();
    const budgets = await this.budgets.find({ where: { month: m } });
    const rows = await this.costs
      .createQueryBuilder('c')
      .where('c.date >= :from', { from: range.from })
      .andWhere('c.date <= :to', { to: range.to })
      .getMany();
    const actuals = groupExpensesByCategory(
      rows.map((r) => ({
        categoryId: r.categoryId ?? null,
        categoryName: r.categoryId
          ? (cats.get(r.categoryId)?.name ?? null)
          : null,
        amount: Number(r.amount),
      })),
    ).byCategory.map((c) => ({
      categoryId: c.categoryId,
      categoryName: c.categoryName,
      amount: c.total,
    }));
    const merged = mergeBudgetRows(
      budgets.map((b) => ({
        categoryId: b.categoryId,
        categoryName: cats.get(b.categoryId)?.name ?? null,
        amount: Number(b.amount),
      })),
      actuals,
    );
    const cmp = budgetComparison(merged);
    const setterIds = [
      ...new Set(budgets.map((b) => b.setById).filter((x): x is string => !!x)),
    ];
    const setters = setterIds.length
      ? await this.users.find({ where: setterIds.map((id) => ({ id })) })
      : [];
    const names = new Map(setters.map((u) => [u.id, u.fullName]));
    return {
      month: m,
      from: range.from,
      to: range.to,
      rows: cmp.rows,
      totals: cmp.totals,
      budgets: budgets.map((b) =>
        this.budgetView(
          b,
          cats.get(b.categoryId)?.name ?? null,
          b.setById ? (names.get(b.setById) ?? null) : null,
        ),
      ),
      categories: [...cats.values()].map((c) => ({
        id: c.id,
        name: c.name,
        isDefault: c.isDefault,
      })),
    };
  }

  // تحديد ميزانية فئة لشهر (فئة + شهر = صف واحد؛ المكرر 400).
  async setBudget(user: AuthedUser, dto: CreateBudgetDto) {
    const cat = await this.expenseCats.findOne({
      where: { id: dto.categoryId },
    });
    if (!cat) throw new NotFoundException('القسم غير موجود');
    const dup = await this.budgets.findOne({
      where: { categoryId: dto.categoryId, month: dto.month },
    });
    if (dup)
      throw new BadRequestException('في ميزانية للتصنيف والشهر دول أصلًا');
    let row: Budget;
    try {
      row = await this.budgets.save(
        this.budgets.create({
          categoryId: dto.categoryId,
          month: dto.month,
          amount: round2(Number(dto.amount)),
          setById: user.id,
        }),
      );
    } catch (e) {
      this.rethrowDupAsBadRequest(e, 'في ميزانية للتصنيف والشهر دول أصلًا');
    }
    await this.logExpense(user, 'budget.created', 'budget', row.id, {
      categoryId: row.categoryId,
      categoryName: cat.name,
      month: row.month,
      amount: row.amount,
    });
    const actor = await this.users.findOne({ where: { id: user.id } });
    return this.budgetView(row, cat.name, actor?.fullName ?? null);
  }

  // تعديل مبلغ ميزانية (اللي عدّل يبقى «اللي حددها» + وقت التحديد يتحدث).
  async updateBudget(user: AuthedUser, id: string, dto: UpdateBudgetDto) {
    if (!UUID_RE.test(id)) throw new NotFoundException('الميزانية غير موجودة');
    const row = await this.budgets.findOne({ where: { id } });
    if (!row) throw new NotFoundException('الميزانية غير موجودة');
    row.amount = round2(Number(dto.amount));
    row.setById = user.id;
    // MoneyWF audit: conditional update (no resurrect after delete).
    const updBud = await this.budgets.update(
      { id: row.id },
      { amount: row.amount, setById: row.setById },
    );
    if (!updBud.affected) throw new NotFoundException('الميزانية غير موجودة');
    const cat = await this.expenseCats.findOne({
      where: { id: row.categoryId },
    });
    await this.logExpense(user, 'budget.updated', 'budget', row.id, {
      categoryId: row.categoryId,
      categoryName: cat?.name ?? null,
      month: row.month,
      amount: row.amount,
    });
    const actor = await this.users.findOne({ where: { id: user.id } });
    return this.budgetView(row, cat?.name ?? null, actor?.fullName ?? null);
  }

  async deleteBudget(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('الميزانية غير موجودة');
    const row = await this.budgets.findOne({ where: { id } });
    if (!row) throw new NotFoundException('الميزانية غير موجودة');
    const delBud = await this.budgets.delete({ id });
    if (!delBud.affected) throw new NotFoundException('الميزانية غير موجودة');
    const cat = await this.expenseCats.findOne({
      where: { id: row.categoryId },
    });
    await this.logExpense(user, 'budget.deleted', 'budget', id, {
      categoryId: row.categoryId,
      categoryName: cat?.name ?? null,
      month: row.month,
      amount: row.amount,
    });
    return { deleted: true };
  }

  // ---- مصروفات متكررة وتذكيرات (شريحة الميزانية 7/8، Ahmed 2026-12-08) ----
  // الصلاحية يفرضها الحارس على نقاط النهاية (budget.view/manage)؛
  // الخدمة نفسها لا تعيد فحصها — القسم كله لموظفي الشركة فقط (بلا
  // نطاق تاجر/عميل: قاعدة متكررة تُرى كاملةً لمن يحمل الصلاحية).
  // لا مجدول داخلي في التطبيق: التوليد يدوي من زر «توليد مصروفات
  // الشهر» (أو من نقطة النهاية POST /finance/recurring-expenses/
  // generate تُستدعى خارجيًا) — لا مصروف يتولد لوحده في الخلفية.
  private recurringRuleView(
    r: RecurringExpenseRule,
    cats: Map<string, ExpenseCategory>,
    names: Map<string, string | null>,
    generatedIds: ReadonlySet<string>,
  ) {
    return {
      id: r.id,
      categoryId: r.categoryId,
      categoryName: cats.get(r.categoryId)?.name ?? null,
      label: r.label,
      amount: round2(Number(r.amount)),
      dayOfMonth: r.dayOfMonth,
      isActive: r.isActive,
      generatedThisMonth: generatedIds.has(r.id),
      createdById: r.createdById ?? null,
      createdByName: names.get(r.createdById ?? '') ?? null,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  private async recurringGeneratedIds(month: string): Promise<Set<string>> {
    const gens = await this.recGens.find({ where: { month } });
    return new Set(gens.map((g) => g.ruleId));
  }

  // قواعد المصروفات المتكررة (بيوم الاستحقاق + نشطة/متوقفة).
  async listRecurringRules() {
    await this.ensureDefaultCategories();
    const rules = await this.recRules.find({
      order: { dayOfMonth: 'ASC', createdAt: 'ASC' },
    });
    const cats = await this.categoryMap();
    const today = dayStr(new Date()) ?? '';
    const generatedIds = await this.recurringGeneratedIds(monthOf(today));
    const creatorIds = [
      ...new Set(
        rules.map((r) => r.createdById).filter((x): x is string => !!x),
      ),
    ];
    const creators = creatorIds.length
      ? await this.users.find({ where: creatorIds.map((id) => ({ id })) })
      : [];
    const names = new Map(creators.map((u) => [u.id, u.fullName]));
    return rules.map((r) =>
      this.recurringRuleView(r, cats, names, generatedIds),
    );
  }

  async createRecurringRule(user: AuthedUser, dto: CreateRecurringRuleDto) {
    await this.ensureDefaultCategories();
    const cat = await this.expenseCats.findOne({
      where: { id: dto.categoryId },
    });
    if (!cat) throw new NotFoundException('القسم غير موجود');
    const label = dto.label.trim();
    if (!label) throw new BadRequestException('الاسم إجباري');
    if (
      !Number.isInteger(dto.dayOfMonth) ||
      dto.dayOfMonth < 1 ||
      dto.dayOfMonth > 31
    ) {
      throw new BadRequestException('يوم الشهر لازم يكون من 1 لـ31');
    }
    const row = await this.recRules.save(
      this.recRules.create({
        categoryId: dto.categoryId,
        label,
        amount: round2(Number(dto.amount)),
        dayOfMonth: dto.dayOfMonth,
        isActive: true,
        createdById: user.id,
      }),
    );
    await this.logExpense(
      user,
      'budget.recurring_rule_created',
      'recurring_expense_rule',
      row.id,
      {
        label: row.label,
        amount: row.amount,
        dayOfMonth: row.dayOfMonth,
        categoryName: cat.name,
      },
    );
    const cats = await this.categoryMap();
    const actor = await this.users.findOne({ where: { id: user.id } });
    return this.recurringRuleView(
      row,
      cats,
      new Map([[user.id, actor?.fullName ?? null]]),
      new Set(),
    );
  }

  async updateRecurringRule(
    user: AuthedUser,
    id: string,
    dto: UpdateRecurringRuleDto,
  ) {
    if (!UUID_RE.test(id))
      throw new NotFoundException('قاعدة التكرار غير موجودة');
    const row = await this.recRules.findOne({ where: { id } });
    if (!row) throw new NotFoundException('قاعدة التكرار غير موجودة');
    if (dto.categoryId !== undefined) {
      const cat = await this.expenseCats.findOne({
        where: { id: dto.categoryId },
      });
      if (!cat) throw new NotFoundException('القسم غير موجود');
      row.categoryId = dto.categoryId;
    }
    if (dto.label !== undefined) {
      const label = dto.label.trim();
      if (!label) throw new BadRequestException('الاسم إجباري');
      row.label = label;
    }
    if (dto.amount !== undefined) row.amount = round2(Number(dto.amount));
    if (dto.dayOfMonth !== undefined) {
      if (
        !Number.isInteger(dto.dayOfMonth) ||
        dto.dayOfMonth < 1 ||
        dto.dayOfMonth > 31
      ) {
        throw new BadRequestException('يوم الشهر لازم يكون من 1 لـ31');
      }
      row.dayOfMonth = dto.dayOfMonth;
    }
    if (dto.isActive !== undefined) row.isActive = dto.isActive;
    // MoneyWF audit: conditional update (no resurrect after delete;
    // a deleted salary rule must stay deleted).
    const updRule = await this.recRules.update(
      { id: row.id },
      {
        categoryId: row.categoryId,
        label: row.label,
        amount: row.amount,
        dayOfMonth: row.dayOfMonth,
        isActive: row.isActive,
      },
    );
    if (!updRule.affected)
      throw new NotFoundException('قاعدة التكرار غير موجودة');
    const cats = await this.categoryMap();
    await this.logExpense(
      user,
      'budget.recurring_rule_updated',
      'recurring_expense_rule',
      row.id,
      {
        label: row.label,
        amount: row.amount,
        dayOfMonth: row.dayOfMonth,
        categoryName: cats.get(row.categoryId)?.name ?? null,
        isActive: row.isActive,
      },
    );
    const today = dayStr(new Date()) ?? '';
    const generatedIds = await this.recurringGeneratedIds(monthOf(today));
    const actor = row.createdById
      ? await this.users.findOne({ where: { id: row.createdById } })
      : null;
    return this.recurringRuleView(
      row,
      cats,
      new Map([[row.createdById ?? '', actor?.fullName ?? null]]),
      generatedIds,
    );
  }

  async deleteRecurringRule(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id))
      throw new NotFoundException('قاعدة التكرار غير موجودة');
    const row = await this.recRules.findOne({ where: { id } });
    if (!row) throw new NotFoundException('قاعدة التكرار غير موجودة');
    // MoneyWF audit (2026-12-14): generation marks are KEPT as
    // tombstones (ruleId is a plain uuid column, no FK). Deleting
    // them let delete+recreate of an identical salary rule generate
    // the same month a second time — a duplicate salary expense.
    // The generated costs stay ordinary PlatformCost rows; the
    // orphan mark lets generateRecurringExpenses recognise the
    // month as already generated for this label+category.
    const del = await this.recRules.delete({ id });
    if (!del.affected) throw new NotFoundException('قاعدة التكرار غير موجودة');
    await this.logExpense(
      user,
      'budget.recurring_rule_deleted',
      'recurring_expense_rule',
      id,
      {
        label: row.label,
        amount: row.amount,
        dayOfMonth: row.dayOfMonth,
      },
    );
    return { deleted: true };
  }

  // نسخ ميزانية شهر كامل لشهر جديد بزر واحد: الفئات المحددة أصلًا
  // في الشهر الهدف تُترك كما هي (لا تُستبدل أبدًا) وتُعدّ في skipped؛
  // والباقي يُنسخ كما هو (نفس المبلغ) باسم الناسخ.
  async copyBudgets(user: AuthedUser, dto: CopyBudgetsDto) {
    if (dto.fromMonth === dto.toMonth) {
      throw new BadRequestException(
        'شهر البدء وشهر النهاية لازم يكونا مختلفين',
      );
    }
    const source = await this.budgets.find({ where: { month: dto.fromMonth } });
    const existing = new Set(
      (await this.budgets.find({ where: { month: dto.toMonth } })).map(
        (b) => b.categoryId,
      ),
    );
    let copied = 0;
    let skipped = 0;
    for (const b of source) {
      if (existing.has(b.categoryId)) {
        skipped += 1;
        continue;
      }
      try {
        await this.budgets.save(
          this.budgets.create({
            categoryId: b.categoryId,
            month: dto.toMonth,
            amount: Number(b.amount),
            setById: user.id,
          }),
        );
        copied += 1;
      } catch (e) {
        // Task-B: a concurrent copy/setBudget won this category —
        // it is 'already set in target' = skipped, not a 500 that
        // abandons the rest of the month half-copied.
        const code =
          (e as { code?: string; driverError?: { code?: string } })?.driverError
            ?.code ?? (e as { code?: string })?.code;
        if (!(e instanceof QueryFailedError && code === '23505')) throw e;
        skipped += 1;
      }
    }
    await this.logExpense(
      user,
      'budget.copied',
      'budget',
      `${dto.fromMonth}->${dto.toMonth}`,
      {
        fromMonth: dto.fromMonth,
        toMonth: dto.toMonth,
        copied,
        skipped,
      },
    );
    return { fromMonth: dto.fromMonth, toMonth: dto.toMonth, copied, skipped };
  }

  // توليد مصروفات الشهر: مصروف فعلي (PlatformCost) لكل قاعدة نشطة
  // حلّ يومها في الشهر ولم تُولَّد بعد — بطريقة لا تكرر (قيد فريد
  // قاعدة/شهر + فحص داخل معاملة لكل قاعدة؛ سباق متزامن ينتهي
  // بانتهاك القيد 23505 فيُحسب تخطيًا لا مصروفًا مكررًا).
  async generateRecurringExpenses(
    user: AuthedUser,
    dto?: GenerateRecurringExpensesDto,
  ) {
    const today = dayStr(new Date()) ?? '';
    const month = dto?.month ?? monthOf(today);
    if (!isValidMonth(month))
      throw new BadRequestException('الشهر لازم يكون بصيغة YYYY-MM');
    if (month > monthOf(today))
      throw new BadRequestException('ماينفعش تولّد شهر في المستقبل');
    await this.ensureDefaultCategories();
    const rules = await this.recRules.find({
      order: { dayOfMonth: 'ASC', createdAt: 'ASC' },
    });
    const cats = await this.categoryMap();
    const generatedIds = await this.recurringGeneratedIds(month);
    const plan = planGeneration(
      rules.map((r) => ({
        id: r.id,
        categoryId: r.categoryId,
        categoryName: cats.get(r.categoryId)?.name ?? null,
        label: r.label,
        amount: Number(r.amount),
        dayOfMonth: r.dayOfMonth,
        isActive: r.isActive,
      })),
      month,
      today,
      generatedIds,
    );
    const generated: Record<string, unknown>[] = [];
    const skipped: { ruleId: string; reason: string }[] = [];
    for (const item of plan) {
      if (item.action !== 'generate') {
        skipped.push({ ruleId: item.rule.id, reason: item.action });
        continue;
      }
      try {
        const cost = await this.ds.transaction(async (man) => {
          const genRepo = man.getRepository(RecurringExpenseGeneration);
          const costRepo = man.getRepository(PlatformCost);
          // MoneyWF audit (2026-12-14): the plan snapshot was taken
          // before this transaction — a rule deactivated, repriced
          // or deleted meanwhile still generated at the stale
          // amount. Re-read the rule FOR UPDATE inside the tx and
          // generate from the FRESH row only; the row lock also
          // serialises against a concurrent update/delete.
          const fresh = await man.findOne(RecurringExpenseRule, {
            where: { id: item.rule.id },
            lock: { mode: 'pessimistic_write' },
          });
          if (!fresh || !fresh.isActive) return null;
          const existing = await genRepo.findOne({
            where: { ruleId: fresh.id, month },
          });
          if (existing) return null;
          const genLabel = generatedCostLabel(fresh.label, month);
          // Orphan-mark duplicate guard: an identical rule that was
          // deleted after generating this month left its mark +
          // cost behind. Recreating the rule must not pay the same
          // salary twice. A generation owned by another LIVE rule
          // (twin rules, same label) does not block; a deleted
          // generated cost (admin correction) does not block.
          await man.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            `recurring-gen:${fresh.categoryId}:${genLabel}`,
          ]);
          const monthGens = await genRepo.find({ where: { month } });
          for (const g of monthGens) {
            if (g.ruleId === fresh.id) continue;
            const gCost = await costRepo.findOne({ where: { id: g.costId } });
            if (
              !gCost ||
              gCost.label !== genLabel ||
              (gCost.categoryId ?? null) !== fresh.categoryId
            )
              continue;
            const ownerAlive = await man.findOne(RecurringExpenseRule, {
              where: { id: g.ruleId },
            });
            if (!ownerAlive) return null;
          }
          const c = await costRepo.save(
            costRepo.create({
              date: dueDateForMonth(month, fresh.dayOfMonth),
              label: genLabel,
              amount: round2(Number(fresh.amount)),
              categoryId: fresh.categoryId,
              receiptUrl: null,
              createdById: user.id,
            }),
          );
          await genRepo.save(
            genRepo.create({
              ruleId: fresh.id,
              month,
              costId: c.id,
              generatedById: user.id,
            }),
          );
          return c;
        });
        if (!cost) {
          skipped.push({ ruleId: item.rule.id, reason: 'already_generated' });
          continue;
        }
        generated.push({
          ruleId: item.rule.id,
          costId: cost.id,
          date: cost.date,
          label: cost.label,
          amount: round2(Number(cost.amount)),
          categoryId: cost.categoryId ?? null,
          categoryName: cats.get(cost.categoryId ?? '')?.name ?? null,
        });
      } catch (e) {
        // سباق توليد متزامن: القيد الفريد رفض الثاني — تخطٍ لا خطأ.
        if (
          e instanceof QueryFailedError &&
          (e as unknown as { code?: string }).code === '23505'
        ) {
          skipped.push({ ruleId: item.rule.id, reason: 'already_generated' });
          continue;
        }
        throw e;
      }
    }
    await this.logExpense(
      user,
      'budget.recurring_generated',
      'recurring_expense_generation',
      `generate:${month}`,
      {
        month,
        generated: generated.map((g) => g.ruleId),
        skipped: skipped.length,
      },
    );
    return {
      month,
      generated,
      skipped,
      counts: { generated: generated.length, skipped: skipped.length },
    };
  }

  // قائمة «مستحقات قادمة» الداخلية (يستخدمها العرض والفحص اليدوي
  // معًا — نفس القائمة، بلا حسابين مختلفين).
  private async recurringRemindersInternal() {
    const today = dayStr(new Date()) ?? '';
    const month = monthOf(today);
    await this.ensureDefaultCategories();
    const rules = await this.recRules.find({
      order: { dayOfMonth: 'ASC', createdAt: 'ASC' },
    });
    const cats = await this.categoryMap();
    const generatedIds = await this.recurringGeneratedIds(month);
    const items = buildReminders(
      rules.map((r) => ({
        id: r.id,
        categoryId: r.categoryId,
        categoryName: cats.get(r.categoryId)?.name ?? null,
        label: r.label,
        amount: Number(r.amount),
        dayOfMonth: r.dayOfMonth,
        isActive: r.isActive,
        createdById: r.createdById ?? null,
      })),
      today,
      generatedIds,
    );
    return { today, month, items };
  }

  // قائمة «مستحقات قادمة»: القواعد النشطة اللي موعدها خلال 7 أيام
  // + المتأخرة اللي فات موعدها ولم تُولَّد (تقويم القاهرة).
  async listRecurringReminders() {
    const { today, month, items } = await this.recurringRemindersInternal();
    return { today, month, windowDays: REMINDER_WINDOW_DAYS, items };
  }

  // ---- POST /finance/recurring-reminders/check — إشعارات التذكيرات ----
  // متابعة شريحة المصروفات المتكررة (قاعدة الإشعارات العامة Ahmed
  // 2026-12-08 22:26: كل واحد يتنبّه بكل حاجة تخصه في كل خطوة،
  // push + صف جرس). الفحص يدوي فقط — التطبيق مفيهوش مجدول داخلي،
  // فلا فحص تلقائي عند إنشاء قاعدة ولا عند فتح تبويب التذكيرات
  // (فتح التبويب قراءة — ولو أرسل إشعارات لصار كل فتح إرسالًا بلا
  // فعل صريح، ولرجع 403 لصاحب القراءة فقط وهو يتصفح قسمه)؛
  // المالك/حامل budget.manage يشغّله من نقطة النهاية (أو من زر
  // «فحص إشعارات التذكيرات» في تبويب المصروفات المتكررة).
  // كل فحص يعيد حساب قائمة التذكيرات ويرسل الجديد فقط:
  // - قرب موعد (خلال 7 أيام) → منشئ القاعدة + المالك.
  // - متأخر (فات موعده ولم تُولَّد) → منشئ القاعدة + المالك.
  // - استحقاق راتب/إيجار قادم هو نفسه قرب الموعد أعلاه: المالك +
  //   منشئ القاعدة — لا مستلم ثالث (القاعدة فئة رواتب/إيجارات).
  // - كل قاعدة تُنبَّه مرة واحدة بس لكل حالة ولكل شهر استحقاق (صف
  //   RecurringReminderAlert بقيد فريد قاعدة+حالة+شهر استحقاق؛
  //   وسباق متزامن على نفس القاعدة ينتهي بانتهاك القيد فيُحسب
  //   تخطيًا لا تنبيهًا مكررًا — نفس نمط توليد المتكررة وتنبيهات
  //   الميزانية). انتقال القاعدة من «قادم» إلى «متأخر» حالة جديدة
  //   تُرسَل مرة واحدة أيضًا.
  // - اللي ملوش علاقة بالقاعدة لا يصله شيء أصلًا — لا جرس ولا push
  //   (المستلمون منشئ القاعدة + المالك فقط؛ حامل budget.view الذي
  //   لم ينشئ القاعدة لا يُنبَّه).
  // - الـ push بأفضل جهد: فشله (ومنها VAPID غير مهيأ: 503
  //   push-not-configured) لا يُفشل التنبيه ولا الفحص — والجرس هو
  //   السجل الدائم (نمط commerce.notify()).
  // ملاحظة: مفاتيح بيانات الإشعار (data) لا تحمل orderId /
  // bookingId / vendorId / ticketId عمدًا — كسح أيتام الجرس عند
  // المالك يحذف صفوفًا تحمل تلك المفاتيح لسجلات محذوفة، وإشعار
  // التذكير يبقى صحيحًا حتى لو عُدّلت القاعدة أو مُسحت بعد إرساله.
  private recurringReminderAlertView(a: RecurringReminderAlert) {
    return {
      id: a.id,
      ruleId: a.ruleId,
      level: a.level as RecurringReminderLevel,
      dueMonth: a.dueMonth,
      categoryId: a.categoryId ?? null,
      label: a.label ?? null,
      amount: round2(Number(a.amount)),
      dueDate: a.dueDate ?? null,
      sentAt: a.createdAt,
    };
  }

  /** Coverage-mail P2-14: scheduled finance checks (receivables +
   *  recurring reminders + budget alerts) — previously manual-button
   *  only, so nobody pressing = zero alerts. Runs as the platform
   *  owner identity; each check is already idempotent (unique
   *  alert rows), and one failing check never blocks the others. */
  async runScheduledFinanceChecks(ctx?: FencingContext): Promise<{
    ran: string[];
    failed: string[];
  }> {
    const admins = await this.users.find({
      where: { role: 'admin', status: 'active' },
    });
    const owner =
      admins.find(
        (u) => (u.email ?? '').trim().toLowerCase() === platformOwnerEmail(),
      ) ?? admins[0];
    if (!owner) return { ran: [], failed: ['no-owner'] };
    const actor = { id: owner.id, role: 'admin' } as AuthedUser;
    const ran: string[] = [];
    const failed: string[] = [];
    for (const [name, fn] of [
      ['receivables', () => this.checkReceivables(actor)],
      ['recurring-reminders', () => this.checkRecurringReminders(actor, ctx)],
      ['budget-alerts', () => this.checkBudgetAlerts(actor)],
    ] as Array<[string, () => Promise<unknown>]>) {
      // P1-1: assert before each check's alert commits; a lost
      // lock aborts the run instead of being counted as one
      // failed check while the successor also alerts.
      ctx?.assertCurrent();
      try {
        await fn();
        ran.push(name);
      } catch (e) {
        if (ctx && !ctx.isCurrent()) throw e;
        failed.push(name);
      }
    }
    return { ran, failed };
  }

  // الفحص اليدوي: يعيد حساب التذكيرات ويرسل الجديد فقط.
  // يرجع التنبيهات المنشأة حديثًا مع ملخص push لكل واحد؛ فحص ثانٍ
  // فورًا يرجع createdCount: 0 (الحالة المرسلة محفوظة).
  async checkRecurringReminders(user: AuthedUser, ctx?: FencingContext) {
    const { today, month, items } = await this.recurringRemindersInternal();
    const sent = await this.recReminderAlerts.find();
    const sentKeys = new Set(
      sent.map((s) => `${s.ruleId}:${s.level}:${s.dueMonth}`),
    );
    const admins = await this.users.find({
      where: { role: 'admin', status: 'active' },
    });
    // Coverage1 P2-11: reminders go to the rule creator + the
    // PLATFORM OWNER only — not every active admin.
    const ownerIds = admins
      .filter((u) => isPlatformOwnerIdentity(u))
      .map((u) => u.id);
    const created: Array<
      ReturnType<FinanceService['recurringReminderAlertView']> & {
        push: {
          attempted: boolean;
          reason: string | null;
          subscriptions: number;
          sent: number;
          failed: number;
        };
      }
    > = [];
    for (const item of items) {
      ctx?.assertCurrent();
      const level = item.status;
      const dueMonth = recurringReminderDueMonth(item);
      if (sentKeys.has(`${item.ruleId}:${level}:${dueMonth}`)) continue;
      let alert: RecurringReminderAlert;
      try {
        alert = await this.recReminderAlerts.save(
          this.recReminderAlerts.create({
            ruleId: item.ruleId,
            level,
            dueMonth,
            categoryId: item.categoryId,
            label: item.label,
            amount: item.amount,
            dueDate: item.dueDate.slice(0, 10),
          }),
        );
      } catch (e) {
        // سباق: القاعدة نفسها أُرسلت في هذه الأثناء — تخطٍ لا تكرار.
        if (
          e instanceof QueryFailedError &&
          (e as QueryFailedError & { code?: string }).code === '23505'
        )
          continue;
        throw e;
      }
      const titleAr = recurringReminderTitleAr(level, item);
      const bodyAr = recurringReminderBodyAr(level, item);
      const recipients = recurringReminderRecipients(item, ownerIds);
      const pushSummary = {
        attempted: false,
        reason: null as string | null,
        subscriptions: 0,
        sent: 0,
        failed: 0,
      };
      for (const userId of recipients) {
        const _prep = prepareNotification(
          userId,
          'recurring_reminder',
          titleAr,
          bodyAr,
          {
            alertId: alert.id,
            ruleId: item.ruleId,
            categoryId: item.categoryId,
            categoryName: item.categoryName,
            level,
            amount: round2(item.amount),
            dueDate: item.dueDate,
            label: item.label,
          },
        );
        await this.notifications.save(
          this.notifications.create({
            userId,
            type: 'recurring_reminder',
            titleAr: _prep.titleAr,
            bodyAr: _prep.bodyAr,
            titleEn: _prep.titleEn,
            bodyEn: _prep.bodyEn,
            data: _prep.data,
          }),
        );
        try {
          const res = await this.push.sendToUser(userId, {
            title: _prep.titleAr,
            body: _prep.bodyAr,
            url: _prep.url,
            tag: `recurring-reminder-${alert.id}`,
          });
          pushSummary.attempted = true;
          pushSummary.subscriptions += res.subscriptions;
          pushSummary.sent += res.sent;
          pushSummary.failed += res.failed;
        } catch (e) {
          // VAPID غير مهيأ (503) أو فشل إرسال — الجرس وصل أصلًا.
          if (!pushSummary.attempted && pushSummary.reason === null) {
            pushSummary.reason = this.push.configured()
              ? 'push-send-failed'
              : 'push-not-configured';
          }
          void e;
        }
      }
      await this.logExpense(
        user,
        'budget.recurring_reminder_sent',
        'recurring_reminder_alert',
        alert.id,
        {
          ruleId: item.ruleId,
          categoryId: item.categoryId,
          categoryName: item.categoryName,
          level,
          dueMonth,
          amount: round2(item.amount),
          dueDate: item.dueDate,
          label: item.label,
          recipients: recipients.length,
          pushAttempted: pushSummary.attempted,
          pushSubscriptions: pushSummary.subscriptions,
          pushSent: pushSummary.sent,
          pushFailed: pushSummary.failed,
        },
      );
      created.push({
        ...this.recurringReminderAlertView(alert),
        push: pushSummary,
      });
    }
    await this.logExpense(
      user,
      'budget.recurring_reminders_checked',
      'recurring_reminder_alert',
      today,
      {
        asOf: today,
        month,
        checked: items.length,
        created: created.length,
      },
    );
    return {
      today,
      month,
      checked: items.length,
      createdCount: created.length,
      created,
    };
  }

  /** Coverage1 P2-11: daily scheduled check (registered in main.ts).
   *  Actor = the platform-owner row when present (audit attribution);
   *  the alert unique key dedupes, so daily cadence never spams. */
  async checkRecurringRemindersScheduled(ctx?: FencingContext) {
    const admins = await this.users.find({
      where: { role: 'admin', status: 'active' },
    });
    const owner = admins.find((u) => isPlatformOwnerIdentity(u));
    if (!owner) return { skipped: true, reason: 'no-platform-owner-row' };
    return this.checkRecurringReminders({ id: owner.id } as AuthedUser, ctx);
  }

  // ---- تنبيهات تجاوز الميزانية (منسق ميزانية الشركة — شريحة 8،
  //  الأخيرة، Ahmed 2026-12-08 + قاعدة الإشعارات العامة 22:26) ----
  // الصلاحية يفرضها الحارس على نقاط النهاية (budget.view للقراءة،
  // وbudget.manage للفحص اليدوي وتعليم المقروء)؛ الخدمة نفسها لا
  // تعيد فحصها — القسم كله لموظفي الشركة فقط (بلا نطاق تاجر/عميل).
  // العتبتان 80% (تحذير) و100% (تجاوز) ثابتتان في هذه الشريحة
  // (BUDGET_WARNING_THRESHOLD / BUDGET_OVER_THRESHOLD في
  // budget-alerts.ts) — جعلهما قابلتين للضبط سؤال مفتوح لاحقًا.
  // كل عتبة تُرسَل مرة واحدة بس في الشهر لكل فئة (صف BudgetAlert
  // بقيد فريد فئة+شهر+مستوى)، وكل تنبيه مرسَل يوصل للمستلمين
  // push + صف جرس (Notification) معًا — لا سطر في صفحة فقط.
  private budgetAlertView(a: BudgetAlert, catName: string | null) {
    return {
      id: a.id,
      categoryId: a.categoryId,
      categoryName: catName ?? UNCATEGORIZED_EXPENSE_NAME,
      month: a.month,
      level: a.level as BudgetAlertLevel,
      usedPercent: a.usedPercent == null ? null : round2(Number(a.usedPercent)),
      planned: round2(Number(a.planned)),
      actual: round2(Number(a.actual)),
      isRead: a.isRead,
      sentAt: a.createdAt,
    };
  }

  // مستلمو تنبيهات الميزانية: المالك (كل admin نشط) + كل حساب نشط
  // يحمل budget.view أو budget.manage في دوره المخصص. موظف موقوف/
  // منتهٍ يحتفظ بـ customRoleId لكن صلاحيات دوره لا تسري وهو غير
  // نشط (نفس قاعدة effectivePermissions في rbac.ts) — يُستبعد هنا
  // حتى لا يصله تنبيه بصلاحية موقوفة. اللي معندوش الصلاحية لا
  // يصله شيء أصلًا — لا جرس ولا push.
  private async budgetAlertRecipients(): Promise<string[]> {
    const roles = await this.roleRows.find();
    const budgetRoleIds = new Set<string>();
    const budgetRoleNames = new Set<string>();
    for (const r of roles) {
      const perms = r.permissions ?? [];
      if (perms.includes('budget.view') || perms.includes('budget.manage')) {
        budgetRoleIds.add(r.id);
        budgetRoleNames.add(r.name);
      }
    }
    const admins = await this.users.find({
      where: { role: 'admin', status: 'active' },
    });
    const ids = new Set(admins.map((u) => u.id));
    if (budgetRoleIds.size > 0) {
      const holders = await this.users.find({
        where: [
          ...[...budgetRoleIds].map((id) => ({
            customRoleId: id,
            status: 'active' as const,
          })),
          ...[...budgetRoleNames].map((name) => ({
            customRoleId: name,
            status: 'active' as const,
          })),
        ],
      });
      const empRows = holders.length
        ? await this.employees.find({
            where: holders.map((h) => ({ userId: h.id })),
          })
        : [];
      const inactive = new Set(
        empRows
          .filter((e) => e.accountStatus !== 'active')
          .map((e) => e.userId),
      );
      for (const h of holders) if (!inactive.has(h.id)) ids.add(h.id);
    }
    return [...ids];
  }

  // فحص فئة واحدة في شهر: يحسب المقارنة الحية (الفعلي من مصروفات
  // الشهر نفسه — لا يُخزَّن)، ويُرسل العتبات المتجاوَزة حديثًا فقط.
  // بلا ميزانية محددة للفئة في الشهر لا فحص ولا تنبيه (لا عتبة لها).
  // يُرجع التنبيهات المنشأة حديثًا مع ملخص push لكل واحد — سباق
  // متزامن على نفس العتبة ينتهي بانتهاك القيد الفريد فيُحسب تخطيًا
  // لا تنبيهًا مكررًا (نفس نمط توليد المصروفات المتكررة).
  private async checkBudgetAlertsForCategory(
    user: AuthedUser,
    categoryId: string,
    month: string,
  ): Promise<
    Array<
      ReturnType<FinanceService['budgetAlertView']> & {
        push: {
          attempted: boolean;
          reason: string | null;
          subscriptions: number;
          sent: number;
          failed: number;
        };
      }
    >
  > {
    const budget = await this.budgets.findOne({ where: { categoryId, month } });
    if (!budget) return [];
    const range = monthRangeOf(month);
    const sum = await this.costs
      .createQueryBuilder('c')
      .select('COALESCE(SUM(c.amount), 0)', 'total')
      .where('c.categoryId = :cat', { cat: categoryId })
      .andWhere('c.date >= :from', { from: range.from })
      .andWhere('c.date <= :to', { to: range.to })
      .getRawOne<{ total: string }>();
    const cats = await this.categoryMap();
    const catName = cats.get(categoryId)?.name ?? UNCATEGORIZED_EXPENSE_NAME;
    const row = budgetComparisonRow({
      categoryId,
      categoryName: cats.get(categoryId)?.name ?? null,
      planned: Number(budget.amount),
      actual: Number(sum?.total ?? 0),
    });
    const sent = await this.alerts.find({ where: { categoryId, month } });
    const sentLevels = new Set(sent.map((s) => s.level as BudgetAlertLevel));
    const levels = newlyCrossedLevels(row, sentLevels);
    const created: Array<
      ReturnType<FinanceService['budgetAlertView']> & {
        push: {
          attempted: boolean;
          reason: string | null;
          subscriptions: number;
          sent: number;
          failed: number;
        };
      }
    > = [];
    for (const level of levels) {
      let alert: BudgetAlert;
      try {
        alert = await this.alerts.save(
          this.alerts.create({
            categoryId,
            month,
            level,
            usedPercent: row.usedPercent,
            planned: row.planned,
            actual: row.actual,
          }),
        );
      } catch (e) {
        // سباق: العتبة نفسها أُرسلت في هذه الأثناء — تخطٍ لا تكرار.
        if (
          e instanceof QueryFailedError &&
          (e as QueryFailedError & { code?: string }).code === '23505'
        )
          continue;
        throw e;
      }
      const titleAr = budgetAlertTitleAr(level, catName, month);
      const bodyAr = budgetAlertBodyAr(
        level,
        catName,
        month,
        alert.usedPercent == null ? null : Number(alert.usedPercent),
        Number(alert.planned),
        Number(alert.actual),
      );
      // قاعدة الإشعارات العامة (Ahmed 2026-12-08 22:26): كل تنبيه
      // يوصل push + صف جرس معًا. الجرس سجل دائم (صف Notification
      // لكل مستلم)؛ والـ push بأفضل جهد — فشله (ومنها VAPID غير
      // مهيأ: 503 push-not-configured) لا يُفشل التنبيه ولا المصروف
      // الذي أطلقه (نمط commerce.notify()).
      const recipients = await this.budgetAlertRecipients();
      const pushSummary = {
        attempted: false,
        reason: null as string | null,
        subscriptions: 0,
        sent: 0,
        failed: 0,
      };
      for (const userId of recipients) {
        const _prep = prepareNotification(
          userId,
          'budget_alert',
          titleAr,
          bodyAr,
          {
            alertId: alert.id,
            categoryId,
            categoryName: catName,
            month,
            level,
            usedPercent:
              alert.usedPercent == null ? null : Number(alert.usedPercent),
          },
        );
        await this.notifications.save(
          this.notifications.create({
            userId,
            type: 'budget_alert',
            titleAr: _prep.titleAr,
            bodyAr: _prep.bodyAr,
            data: _prep.data,
          }),
        );
        try {
          const res = await this.push.sendToUser(userId, {
            title: _prep.titleAr,
            body: _prep.bodyAr,
            url: _prep.url,
            tag: `budget-alert-${alert.id}`,
          });
          pushSummary.attempted = true;
          pushSummary.subscriptions += res.subscriptions;
          pushSummary.sent += res.sent;
          pushSummary.failed += res.failed;
        } catch (e) {
          // VAPID غير مهيأ (503) أو فشل إرسال — الجرس وصل أصلًا.
          // السبب يُسجَّل بدقة: مهيأ أم لا، لا تخمين من نوع الخطأ.
          if (!pushSummary.attempted && pushSummary.reason === null) {
            pushSummary.reason = this.push.configured()
              ? 'push-send-failed'
              : 'push-not-configured';
          }
          void e;
        }
      }
      await this.logExpense(
        user,
        'budget.alert_sent',
        'budget_alert',
        alert.id,
        {
          categoryId,
          categoryName: catName,
          month,
          level,
          usedPercent:
            alert.usedPercent == null ? null : Number(alert.usedPercent),
          planned: Number(alert.planned),
          actual: Number(alert.actual),
          pushAttempted: pushSummary.attempted,
          pushSubscriptions: pushSummary.subscriptions,
          pushSent: pushSummary.sent,
          pushFailed: pushSummary.failed,
        },
      );
      created.push({
        ...this.budgetAlertView(alert, catName),
        push: pushSummary,
      });
    }
    return created;
  }

  // قائمة التنبيهات المرسلة في شهر + حالة كل فئة الحالية (أخضر/
  // أصفر 80%+/أحمر متجاوز — من تقرير المقارنة نفسه، فعلي حي).
  // الحالات للفئات التي لها ميزانية في الشهر فقط (بلا ميزانية لا
  // عتبة فلا حالة تنبيه)؛ والشهر الحالي افتراضي (تقويم القاهرة).
  async listBudgetAlerts(user: AuthedUser, month?: string) {
    if (month !== undefined && !isValidMonth(month)) {
      throw new BadRequestException('الشهر لازم يكون بصيغة YYYY-MM');
    }
    const m = month ?? currentBudgetMonth();
    const alerts = await this.alerts.find({
      where: { month: m },
      order: { createdAt: 'DESC' },
    });
    const cats = await this.categoryMap();
    const cmp = await this.budgetComparison(user, m);
    const statuses = cmp.rows
      .filter((r) => r.planned > 0)
      .map((r) => ({
        categoryId: r.categoryId,
        categoryName: r.categoryName,
        planned: r.planned,
        actual: r.actual,
        remaining: r.remaining,
        usedPercent: r.usedPercent,
        overBudget: r.overBudget,
        status: budgetCategoryStatus(r),
      }));
    return {
      month: m,
      alerts: alerts.map((a) =>
        this.budgetAlertView(a, cats.get(a.categoryId)?.name ?? null),
      ),
      statuses,
      unreadCount: alerts.filter((a) => !a.isRead).length,
    };
  }

  // الفحص اليدوي «فحص التنبيهات»: يعيد حساب الشهر الحالي (أو شهر
  // صريح) لكل فئة لها ميزانية، ويُرسل العتبات المتجاوَزة التي لم
  // تُرسَل بعد — منها ميزانية حُددت بعد عبور المصروف لعتبتها.
  // لا يعيد إرسال عتبة مرسلة أبدًا (الحالة محفوظة في budget_alerts).
  async checkBudgetAlerts(user: AuthedUser, month?: string) {
    if (month !== undefined && !isValidMonth(month)) {
      throw new BadRequestException('الشهر لازم يكون بصيغة YYYY-MM');
    }
    const m = month ?? currentBudgetMonth();
    const budgets = await this.budgets.find({ where: { month: m } });
    const created: Array<
      ReturnType<FinanceService['budgetAlertView']> & {
        push: {
          attempted: boolean;
          reason: string | null;
          subscriptions: number;
          sent: number;
          failed: number;
        };
      }
    > = [];
    for (const b of budgets) {
      created.push(
        ...(await this.checkBudgetAlertsForCategory(user, b.categoryId, m)),
      );
    }
    await this.logExpense(user, 'budget.alerts_checked', 'budget_alert', m, {
      month: m,
      checked: budgets.length,
      created: created.length,
    });
    return {
      month: m,
      checked: budgets.length,
      createdCount: created.length,
      created,
    };
  }

  // تعليم تنبيه كمقروء (إدارة فقط — حامل budget.manage).
  async markBudgetAlertRead(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id))
      throw new NotFoundException('تنبيه الميزانية غير موجود');
    const row = await this.alerts.findOne({ where: { id } });
    if (!row) throw new NotFoundException('تنبيه الميزانية غير موجود');
    if (!row.isRead) {
      row.isRead = true;
      await this.alerts.save(row);
    }
    const cats = await this.categoryMap();
    await this.logExpense(user, 'budget.alert_read', 'budget_alert', id, {
      categoryId: row.categoryId,
      categoryName: cats.get(row.categoryId)?.name ?? null,
      month: row.month,
      level: row.level,
    });
    return this.budgetAlertView(row, cats.get(row.categoryId)?.name ?? null);
  }

  // ---- GET /finance/approvals ----
  private async listApprovalsInternal(
    user: AuthedUser,
    opts: {
      from?: string;
      to?: string;
      actorId?: string;
      scope?: FinanceScope;
      limit?: string;
      offset?: string;
      narrow?: ResolvedReportFilters | null;
    },
  ) {
    const scope = opts.scope ?? (await this.resolveScope(user));
    const range = this.parseRange({ from: opts.from, to: opts.to });
    const between = this.between(range.start, range.end);
    if (opts.actorId && !UUID_RE.test(opts.actorId)) return [];
    // F32 (search-export): the old hard `take: 500` cut the approvals
    // list with no way to page. `limit` (default 500, clamped
    // [1, 1000]) + `offset`; array shape unchanged. The finance-report
    // embed calls without limit/offset, so it still gets the first 500.
    let limit = parseInt(opts.limit ?? '', 10);
    if (!Number.isFinite(limit)) limit = 500;
    limit = Math.min(1000, Math.max(1, limit));
    const offset = clampOffset(opts.offset); // R4-D463
    // Phase4 final-gate fix: the approval/staff filter MUST run in the
    // query, before limit/offset — filtering in JS after paging meant
    // any newer non-approval audit rows (e.g. money2's cost.created)
    // filled the page and approvals vanished from it entirely.
    // Global gap P0 (2026-12-15) — approval numbering AFTER scope:
    // limit/offset used to page in SQL before the JS scope filter
    // below, so a scoped vendor/customer got short or empty pages
    // (newer out-of-scope approvals filled the page) and page N
    // never lined up with his own approvals. Scoped callers now
    // scan in batches, scope-filter each batch, and only then take
    // their offset..offset+limit slice. Unscoped (owner/staff)
    // keeps the single SQL-paged query exactly as before.
    const scopedApprovals =
      !!scope.vendorIds ||
      (scope.kind === 'customer' && !!scope.customerId) ||
      scope.kind === 'courier' ||
      // بند 9: فلتر ضيق يصفّي بعد الجلب فيُمسح بدفعات كالنطاق.
      !!opts.narrow;
    if (scope.kind === 'courier') return [];
    const needApprovals = offset + limit;
    const batchSize = scopedApprovals ? Math.max(needApprovals, 500) : limit;
    let scanOffset = scopedApprovals ? 0 : offset;
    const out: {
      id: string;
      action: string;
      actorName: string | null;
      actorRole: string | null;
      time: string;
      resourceName: string | null;
      details: Record<string, unknown>;
    }[] = [];
    for (;;) {
      const qb = this.audit
        .createQueryBuilder('a')
        .leftJoin('users', 'actor', 'actor.id::text = a."actorId"::text')
        .where('(a.action ~ :approvalRe OR actor."customRoleId" IS NOT NULL)', {
          approvalRe: APPROVAL_ACTION_RE.source,
        })
        .orderBy('a.createdAt', 'DESC')
        .take(batchSize)
        .skip(scanOffset);
      if (between) {
        qb.andWhere('a."createdAt" BETWEEN :rangeStart AND :rangeEnd', {
          rangeStart: between.start,
          rangeEnd: between.end,
        });
      }
      if (opts.actorId)
        qb.andWhere('a."actorId" = :actorId', { actorId: opts.actorId });
      const rows = await qb.getMany();
      const actorIds = [
        ...new Set(rows.map((r) => r.actorId).filter((x): x is string => !!x)),
      ];
      const actors = actorIds.length
        ? await this.users.find({ where: actorIds.map((id) => ({ id })) })
        : [];
      const actorById = new Map(actors.map((u) => [u.id, u]));
      // Fix round 2 (D9c) — customRoleId قديمًا كان يحمل اسم الدور لا
      // UUID؛ وصول اسمٍ إلى استعلام uuid كان يكسر القائمة كلها (500).
      // مثل listAudit: الـ UUID فقط يصل إلى الاستعلام.
      const roleIds = [
        ...new Set(
          actors
            .map((u) => u.customRoleId)
            .filter((x): x is string => !!x && UUID_RE.test(x)),
        ),
      ];
      // أسماء الأدوار المخصصة — تُقرأ من جدول الأدوار مباشرة (بلا وحدة
      // أدوار كاملة هنا؛ الاسم فقط للعرض).
      const roleNames = new Map<string, string>();
      if (roleIds.length) {
        const roleRows = await this.ds.query<{ id: string; name: string }[]>(
          'SELECT id, name FROM roles WHERE id::text = ANY($1)',
          [roleIds],
        );
        for (const r of roleRows) roleNames.set(r.id, r.name);
      }
      // Fix round 2 (D9c) — حلّ اسم المورد لكل صف اعتماد: التفاصيل
      // أولًا (رقم الطلب/الحجز/الطلب، ثم العناوين)، ثم بحث مجمّع حسب
      // نوع المورد ومعرّفه — فصفوف تأكيد الإيصالات (order/booking
      // receipt_confirmed و payment_confirmed) وصفوف الاشتراكات/
      // العمولات كانت تُخزَّن بلا resourceName، فظهر «المورد» فارغًا
      // رغم أن الرقم موجود في التفاصيل أو في الصف الأب.
      const detailsOf = (r: (typeof rows)[number]): Record<string, unknown> => {
        const d = r.details as unknown;
        if (d && typeof d === 'object') return d as Record<string, unknown>;
        if (typeof d === 'string') {
          try {
            return JSON.parse(d) as Record<string, unknown>;
          } catch {
            return {};
          }
        }
        return {};
      };
      const resNameById = new Map<string, string>();
      const collectIds = (type: string) => [
        ...new Set(
          rows
            .filter(
              (r) =>
                r.resourceType === type &&
                r.resourceId &&
                UUID_RE.test(r.resourceId),
            )
            .map((r) => r.resourceId!),
        ),
      ];
      // OWNER-24 (2026-12-08): نطاق التاجر في قائمة الاعتمادات — صاحب
      // النشاط يرى اعتمادات أنشطته هو فقط. صفوف تأكيد/رفض إيصالات
      // الطلبات والحجوزات والاستردادات (order/booking.receipt_confirmed،
      // order/booking.payment_confirmed، order/booking.refunded،
      // refund.approved/…) لا تحمل vendorId في التفاصيل، فكان الفلتر
      // القديم يمرّرها لأي تاجر — فيرى رقم طلب تاجر آخر ومبلغه واسم من
      // اعتمده. وصفوف بلا مورد أصلًا (user.granted…) كانت تمرّر أيضًا.
      // الحل: نحلّ التاجر من المورد نفسه بدفعات مجمّعة، وأي صف بلا تاجر
      // معروف لا يظهر للتاجر أبدًا (للمالك/الموظف فقط، كما يقول التعليق
      // القديم دون أن ينفّذه).
      const vendorOfResource = new Map<string, string>();
      const customerOfResource = new Map<string, string>();
      const courierOfResource = new Map<string, string>();
      const orderIds = collectIds('order');
      if (orderIds.length) {
        for (const o of await this.orders.findBy({ id: In(orderIds) })) {
          resNameById.set(o.id, o.orderNumber);
          if (o.vendorId) vendorOfResource.set(o.id, o.vendorId);
          if (o.userId) customerOfResource.set(o.id, o.userId);
        }
      }
      const bookingIds = collectIds('booking');
      if (bookingIds.length) {
        const bookingRows = await this.bookings.findBy({
          id: In(bookingIds),
        });
        // adv5 P2-7: resolve a resource booking's vendor via its
        // resource (COALESCE(b.vendorId, r.vendorId), as reports do)
        // — approvals for vendor-less resource bookings were hidden
        // from the activity owner.
        const resIds = [
          ...new Set(
            bookingRows
              .filter((b) => !b.vendorId && b.resourceId)
              .map((b) => b.resourceId as string),
          ),
        ];
        const resVendor = new Map<string, string>();
        if (resIds.length) {
          for (const r of await this.ds
            .getRepository(BookableResource)
            .findBy({ id: In(resIds) })) {
            if (r.vendorId) resVendor.set(r.id, r.vendorId);
          }
        }
        for (const b of bookingRows) {
          resNameById.set(b.id, b.bookingNumber);
          const vid =
            b.vendorId ?? (b.resourceId ? resVendor.get(b.resourceId) : null);
          if (vid) vendorOfResource.set(b.id, vid);
          if (b.userId) customerOfResource.set(b.id, b.userId);
        }
      }
      const deliveryIds = collectIds('delivery');
      if (deliveryIds.length) {
        for (const d of await this.deliveries.findBy({
          id: In(deliveryIds),
        })) {
          if (d.courierId) courierOfResource.set(d.id, d.courierId);
          const anchor = d.orderId
            ? await this.orders.findOne({ where: { id: d.orderId } })
            : null;
          if (anchor?.vendorId) vendorOfResource.set(d.id, anchor.vendorId);
          if (anchor?.userId) customerOfResource.set(d.id, anchor.userId);
        }
      }
      const vendorResIds = collectIds('vendor');
      if (vendorResIds.length) {
        for (const v of await this.vendors.findBy({ id: In(vendorResIds) })) {
          resNameById.set(v.id, v.nameAr);
          vendorOfResource.set(v.id, v.id);
        }
      }
      const userResIds = collectIds('user');
      if (userResIds.length) {
        for (const u of await this.users.findBy({ id: In(userResIds) }))
          resNameById.set(u.id, u.fullName);
      }
      const adIds = collectIds('ad_campaign');
      if (adIds.length) {
        for (const a of await this.ads.findBy({ id: In(adIds) })) {
          resNameById.set(a.id, a.titleAr);
          if (a.vendorId) vendorOfResource.set(a.id, a.vendorId);
        }
      }
      const subReceiptIds = collectIds('subscription_payment_receipt');
      if (subReceiptIds.length) {
        const recs = await this.ds
          .getRepository(SubscriptionPaymentReceipt)
          .findBy({ id: In(subReceiptIds) });
        const vIds = [...new Set(recs.map((x) => x.vendorId))];
        const vById = new Map(
          (await this.vendors.findBy({ id: In(vIds) })).map((v) => [
            v.id,
            v.nameAr,
          ]),
        );
        for (const x of recs) {
          resNameById.set(
            x.id,
            `إيصال ${x.receiptNumber ?? ''} — ${vById.get(x.vendorId) ?? ''}`.trim(),
          );
          if (x.vendorId) vendorOfResource.set(x.id, x.vendorId);
        }
      }
      const subIds = collectIds('subscription');
      if (subIds.length) {
        const subs = await this.ds
          .getRepository(Subscription)
          .findBy({ id: In(subIds) });
        const vIds = [...new Set(subs.map((x) => x.vendorId))];
        const vById = new Map(
          (await this.vendors.findBy({ id: In(vIds) })).map((v) => [
            v.id,
            v.nameAr,
          ]),
        );
        for (const x of subs) {
          resNameById.set(x.id, vById.get(x.vendorId) ?? x.id);
          if (x.vendorId) vendorOfResource.set(x.id, x.vendorId);
        }
      }
      const refundIds = collectIds('refund_request');
      if (refundIds.length) {
        for (const rf of await this.refunds.findBy({ id: In(refundIds) })) {
          if (rf.vendorId) vendorOfResource.set(rf.id, rf.vendorId);
          if (rf.userId) customerOfResource.set(rf.id, rf.userId);
        }
      }
      // `out` declared before the batch loop (numbering after scope).
      for (const r of rows) {
        const actor = r.actorId ? actorById.get(r.actorId) : undefined;
        const isStaff = !!actor?.customRoleId;
        const isApprovalAction = APPROVAL_ACTION_RE.test(r.action);
        if (!isApprovalAction && !isStaff) continue;
        // نطاق الموظف/التاجر/العميل: الاعتماد يخص نطاقه فقط — الاعتماد
        // بلا مورد معروف (مثل منح دور) يظهر للمالك/الموظف فقط.
        // OWNER-24: التاجر يرى صفًا فقط إذا كان تاجره معروفًا ومن أنشطته
        // — التفاصيل أولًا، ثم التاجر المحلول من المورد؛ بلا تاجر معروف
        // يُحجب الصف عنه (لا يمرّر كما كان يفعل الفلتر القديم).
        // Finance audit #30: owner person-filter (kind 'all' +
        // vendorIds) scopes approvals too, not only vendor scope.
        if (scope.vendorIds) {
          const vId =
            (detailsOf(r)?.vendorId as string | undefined) ||
            (r.resourceId ? vendorOfResource.get(r.resourceId) : undefined);
          if (!vId || !scope.vendorIds.includes(vId)) continue;
        }
        if (scope.kind === 'customer' && scope.customerId) {
          if (r.actorId !== scope.customerId) continue;
        }
        // بند 9: نفس تقاطع الفلاتر الضيقة على الاعتمادات — إسناد
        // الصف من تفاصيله أو موارده المحلولة، وغير المنسوب لا
        // يطابق فلترًا مُمرَّرًا أبدًا.
        if (opts.narrow) {
          const det0 = detailsOf(r);
          const str = (x: unknown) => (typeof x === 'string' && x ? x : null);
          const rowVendorId =
            str(det0.vendorId) ||
            (r.resourceId ? vendorOfResource.get(r.resourceId) : undefined) ||
            null;
          const rowCustomerId =
            str(det0.customerId) ||
            str(det0.userId) ||
            (r.resourceId ? customerOfResource.get(r.resourceId) : undefined) ||
            null;
          const rowCourierId =
            str(det0.courierId) ||
            (r.resourceId ? courierOfResource.get(r.resourceId) : undefined) ||
            null;
          if (
            !financeRowMatches(opts.narrow, {
              vendorId: rowVendorId,
              customerId: rowCustomerId,
              courierId: rowCourierId,
              companyId: str(det0.companyId),
              time: timeStr(r.createdAt),
            })
          )
            continue;
        }
        // courier scope already returned [] above (global-gap early return).
        const det = detailsOf(r);
        const storedActor = (r.actorName ?? '').trim();
        out.push({
          // Stable row id so paged clients can dedupe across pages
          // (search-export paging contract); additive, shape otherwise same.
          id: r.id,
          action: r.action,
          actorName: redactAuditText(
            storedActor ? storedActor : (actor?.fullName ?? null),
          ),
          actorRole: actor
            ? actor.role === 'admin'
              ? 'مالك المنصة'
              : actor.customRoleId
                ? (roleNames.get(actor.customRoleId) ?? 'موظف')
                : actor.role === 'vendor'
                  ? 'صاحب نشاط'
                  : actor.role === 'courier'
                    ? 'مندوب توصيل'
                    : 'عميل'
            : null,
          time: r.createdAt ? new Date(r.createdAt).toISOString() : '',
          resourceName: redactAuditText(
            (r.resourceName ?? '').trim() ||
              det.orderNumber ||
              det.bookingNumber ||
              det.requestNumber ||
              det.titleAr ||
              det.nameAr ||
              det.vendorName ||
              det.userName ||
              det.name ||
              det.receiptNumber ||
              (r.resourceId ? (resNameById.get(r.resourceId) ?? null) : null) ||
              null,
          ),
          // Gap audit 2026-12-15: never hand raw audit details to a
          // scoped vendor/customer (or staff) — recursive redaction.
          details: redactAuditDetails(det) as Record<string, unknown>,
        });
      }
      if (
        !scopedApprovals ||
        out.length >= needApprovals ||
        rows.length < batchSize
      )
        break;
      scanOffset += rows.length;
    }
    return scopedApprovals ? out.slice(offset, offset + limit) : out;
  }

  // ---- GET /finance/receivables — المستحقات (ليه وعليه) ----
  // شريحة 5 من 8 من منسق ميزانية الشركة. قراءة فقط بالكامل: لا
  // تُنشئ ولا تُعدّل أي سجل مالي، وتقرأ من السجلات القائمة فقط.
  // النطاق يُفرض من الخادم (نفس resolveScope): المالك وحامل
  // budget.view/manage أو admin.reports يرى الكل؛ التاجر يرى
  // مستحقات تجاره فقط؛ العميل يرى مسترداته هو فقط؛ المندوب يرى
  // النقدية التي بحوزته هو فقط. لا بند يظهر لمن لا يخصه.
  //
  // فجوات موثقة (ليست تخمينًا): نموذجا عمولة الموظف والرواتب/
  // الإيجارات يعيشان في فرعين غير مندمجين بعد — تُقرأ جداولهما
  // دفاعيًا فقط إن وُجدت (فحص information_schema)، وإلا يُرجع
  // القسم فارغًا مع فجوة موثقة في الرد، ولا يُخترع أي مبلغ.
  private async tableExists(table: string): Promise<boolean> {
    try {
      const rows = await this.ds.query<{ '?column?': number }[]>(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
        [table],
      );
      return rows.length > 0;
    } catch {
      return false;
    }
  }

  private async columnExists(table: string, column: string): Promise<boolean> {
    try {
      const rows = await this.ds.query<{ '?column?': number }[]>(
        `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
        [table, column],
      );
      return rows.length > 0;
    } catch {
      return false;
    }
  }

  async receivables(user: AuthedUser, q: ReceivablesFilterOpts = {}) {
    // فلاتر المستحقات (2026-12-15): تحقق صريح — قيمة فاسدة 400
    // عربي، أبدًا تجاهل صامت يرجّع الكل. التاريخ على dueDate.
    const range = this.parseRange(q);
    if (
      q.kind &&
      ![
        'subscription',
        'installment',
        'delivery_company',
        'employee_commission',
        'refund',
        'salary_rent',
        'settlement',
      ].includes(q.kind)
    ) {
      throw new BadRequestException('نوع المستحق غير صحيح');
    }
    if (q.side && !['due_to_us', 'due_from_us'].includes(q.side)) {
      throw new BadRequestException('اتجاه المستحق لازم يكون ليه أو عليه');
    }
    if (q.status && !['overdue', 'due', 'due_soon'].includes(q.status)) {
      throw new BadRequestException('حالة المستحق غير صحيحة');
    }
    const scope = await this.resolveScope(user);
    const today = cairoToday();
    const gaps: { code: string; message: string }[] = [];
    const notes: { code: string; message: string }[] = [
      {
        code: 'installment_model',
        message:
          'بواقي الأقساط تُقرأ من حالة الدفع الجزئي على main؛ عند الدمج مع فرع سياسة دفع التاجر (fix-vendor-payment-policy) تُؤخذ طريقة تحصيل الباقي (كاش/أونلاين عند الحضور) من لقطة الحجز (bookingPaymentParts).',
      },
      {
        code: 'refund_loop',
        message:
          'الاستردادات المعلّقة تُقرأ من سجلات RF-... الحالية؛ عند الدمج مع فرع دورة الاسترداد الكاملة (fix-refund-loop) تنقسم إلى «بانتظار دفع التاجر» و«بانتظار تأكيد العميل» (بعد تسجيل الإيصال) وتسقط المُسوّاة من القائمة.',
      },
    ];
    const items: ReceivableItem[] = [];
    const isAll = scope.kind === 'all';
    const myVendorIds = scope.vendorIds ?? null;

    // أسماء العملاء (مدينو الأقساط ودائنو الاستردادات).
    const userName = async (ids: string[]): Promise<Map<string, string>> => {
      const uniq = [...new Set(ids.filter(Boolean))];
      if (!uniq.length) return new Map();
      const rows = await this.users.find({ where: uniq.map((id) => ({ id })) });
      return new Map(rows.map((u) => [u.id, u.fullName ?? '']));
    };

    // ---- 1) اشتراكات تجار متأخرة (ليه) ----
    const vendors = isAll
      ? await this.vendors.find()
      : myVendorIds
        ? await this.vendors.find({ where: myVendorIds.map((id) => ({ id })) })
        : [];
    const vendorById = new Map(vendors.map((v) => [v.id, v]));
    if (vendors.length) {
      const vIds = vendors.map((v) => v.id);
      const [subs, pays, plans, termsHist] = await Promise.all([
        this.subscriptions.find({
          where: vIds.map((id) => ({ vendorId: id })),
          order: { startsAt: 'ASC' },
        }),
        this.subPayments.find({
          where: vIds.map((id) => ({ vendorId: id, kind: 'subscription' })),
        }),
        this.plans.find(),
        // سجل شروط التاجر — receivables لازم تطابق duesSummary
        // (تجربة/صفر/تبديل نموذج) لا السعر الحالي وحده.
        this.ds.getRepository(VendorTermsHistory).find({
          where: vIds.map((id) => ({ vendorId: id })),
        }),
      ]);
      // adv7 P2-6: price history only for plans actually in scope.
      const scopedPlanIds = [...new Set(subs.map((x) => x.planId))].filter(
        Boolean,
      );
      const history = scopedPlanIds.length
        ? await this.priceHistory.find({
            where: scopedPlanIds.map((id) => ({ planId: id })),
          })
        : [];
      const planById = new Map(plans.map((p) => [p.id, p]));
      const subsByVendor = new Map<string, Subscription[]>();
      const paysByVendor = new Map<string, SubscriptionPayment[]>();
      const histByPlan = new Map<string, PlanPriceHistory[]>();
      for (const s of subs) {
        const l = subsByVendor.get(s.vendorId) ?? [];
        l.push(s);
        subsByVendor.set(s.vendorId, l);
      }
      for (const p of pays) {
        const l = paysByVendor.get(p.vendorId) ?? [];
        l.push(p);
        paysByVendor.set(p.vendorId, l);
      }
      for (const h of history) {
        const l = histByPlan.get(h.planId) ?? [];
        l.push(h);
        histByPlan.set(h.planId, l);
      }
      const termsByVendor = new Map<string, VendorTermsHistory[]>();
      for (const h of termsHist) {
        const l = termsByVendor.get(h.vendorId) ?? [];
        l.push(h);
        termsByVendor.set(h.vendorId, l);
      }
      for (const v of vendors) {
        // نفس فلتر subscriberRows في تقرير المستحقات (duesSummary):
        // المعلّق/المرفوض لا يدخل في المستحقات — وإلا اختلف السطحان.
        if (v.status === 'pending' || v.status === 'rejected') continue;
        const vSubs = subsByVendor.get(v.id) ?? [];
        if (!vSubs.length) continue;
        const latest = vSubs[vSubs.length - 1];
        const plan = planById.get(latest.planId);
        items.push(
          ...subscriptionArrears({
            vendorId: v.id,
            vendorName: v.nameAr,
            planName: plan?.nameAr ?? null,
            planPrice: plan ? Number(plan.priceMonthly) : null,
            priceHistory: histByPlan.get(latest.planId) ?? [],
            subs: vSubs.map((s) => ({
              startsAt: s.startsAt,
              endsAt: s.endsAt ?? null,
              status: s.status ?? null,
            })),
            payments: (paysByVendor.get(v.id) ?? []).map((p) => ({
              periodStart: p.periodStart,
              paidAt: p.paidAt,
              amount: Number(p.amount ?? 0),
            })),
            revenueModel: v.revenueModel,
            termsHistory: (termsByVendor.get(v.id) ?? []).map((h) => ({
              revenueModel: h.revenueModel ?? null,
              amountMonthly: Number(h.amountMonthly),
              commissionPercent: Number(h.commissionPercent),
              kind: h.kind ?? 'terms',
              validFrom: h.validFrom,
              validTo: h.validTo ?? null,
            })),
            commissionPercent: Number(v.commissionPercent ?? 0),
            today,
          }),
        );
      }
    }

    // ---- 2) بواقي دفعات مقسطة (ليه) ----
    // بواقي الحجوزات: جزئي الدفع + من قدّم إيصال الباقي بعد عربون
    // (receipt_submitted/awaiting) — الباقي مستحق حتى تأكيد الإيصال.
    const partialBookings = await this.bookings.find({
      where: {
        paymentStatus: In([
          'partially_paid',
          'receipt_submitted',
          'awaiting_payment_confirmation',
        ]),
      },
    });
    if (partialBookings.length) {
      const resIds = [
        ...new Set(
          partialBookings
            .map((b) => b.resourceId)
            .filter((x): x is string => !!x),
        ),
      ];
      const resRows = resIds.length
        ? await this.resources.find({ where: resIds.map((id) => ({ id })) })
        : [];
      const resById = new Map(resRows.map((r) => [r.id, r]));
      const custIds = [...new Set(partialBookings.map((b) => b.userId))];
      const names = await userName(custIds);
      for (const b of partialBookings) {
        const vendorId =
          b.vendorId ??
          (b.resourceId ? (resById.get(b.resourceId)?.vendorId ?? null) : null);
        if (!vendorId) continue;
        if (myVendorIds && !myVendorIds.includes(vendorId)) continue;
        if (scope.kind === 'customer' || scope.kind === 'courier') continue;
        const v =
          vendorById.get(vendorId) ??
          (await this.vendors.findOne({ where: { id: vendorId } }));
        if (v) vendorById.set(v.id, v);
        const item = bookingInstallmentBalance({
          id: b.id,
          bookingNumber: b.bookingNumber,
          vendorId,
          vendorName: v?.nameAr ?? null,
          customerId: b.userId,
          customerName: names.get(b.userId) ?? null,
          totalPrice: Number(b.totalPrice),
          paidAmount: Number(b.paidAmount ?? 0),
          date: b.date,
          status: b.status,
          paymentStatus: b.paymentStatus,
          today,
        });
        if (item) items.push(item);
      }
    }

    // ---- 3) نقدية COD بحوزة شركة توصيل (ليه) ----
    const codOrders = await this.orders.find({
      where: [
        { status: 'delivered', paymentStatus: 'pending_cod' },
        // split_cash balance collected in cash at the door is
        // courier-held vendor money too (paymentStatus stays
        // partially_paid — see courierCashHeldForOrder).
        {
          status: 'delivered',
          paymentStatus: 'partially_paid',
          paymentModeSnapshot: 'split_cash',
        },
      ],
    });
    if (codOrders.length && scope.kind !== 'customer') {
      // طلبات المجموعة: التوصيلة الواحدة تحمل groupOrderIds وorderId
      // هو المرساة بس — البحث بـorderId وحده كان يُسقط باقي طلبات
      // المجموعة من مستحقات COD. تُحمَّل التوصيلات المنفذة وتُفهرس
      // بكل طلبات مجموعتها.
      const codOrderIds = new Set(codOrders.map((o) => o.id));
      const dels = (
        await this.deliveries.find({ where: { status: 'delivered' } })
      ).filter((d) =>
        [d.orderId, ...(d.groupOrderIds ?? [])].some((oid) =>
          codOrderIds.has(oid),
        ),
      );
      const delByOrder = new Map<string, (typeof dels)[number]>();
      for (const d of dels) {
        for (const oid of [d.orderId, ...(d.groupOrderIds ?? [])]) {
          if (oid && !delByOrder.has(oid)) delByOrder.set(oid, d);
        }
      }
      const courierIds = [
        ...new Set(
          dels.map((d) => d.courierId).filter((x): x is string => !!x),
        ),
      ];
      const courierRows = courierIds.length
        ? await this.couriers.find({ where: courierIds.map((id) => ({ id })) })
        : [];
      const courierById = new Map(courierRows.map((c) => [c.id, c]));
      const courierUserNames = await userName(courierRows.map((c) => c.userId));
      // فكرة 2: نقدية بحوزة مندوب شركة تظهر لشركته (التاجر) كمان،
      // مش للتاجر صاحب الطلب بس — ذمة مناديبها جزء من تقاريرها.
      const codCompanyIds = [
        ...new Set(
          courierRows.map((c) => c.companyId).filter((x): x is string => !!x),
        ),
      ];
      const codCompanies = codCompanyIds.length
        ? await this.companies.find({
            where: codCompanyIds.map((id) => ({ id })),
          })
        : [];
      const companyVendorById = new Map(
        codCompanies.map((c) => [c.id, c.vendorId ?? null]),
      );
      for (const o of codOrders) {
        const d = delByOrder.get(o.id);
        if (!d || !d.courierId) continue;
        if (scope.kind === 'courier' && scope.courierId !== d.courierId)
          continue;
        if (!o.vendorId) continue; // طلب مفتوح بلا تاجر: لا كاش تاجر معلّق هنا.
        const c = courierById.get(d.courierId);
        const courierCompanyVendorId = c?.companyId
          ? companyVendorById.get(c.companyId)
          : null;
        if (
          myVendorIds &&
          !myVendorIds.includes(o.vendorId) &&
          !(
            courierCompanyVendorId &&
            myVendorIds.includes(courierCompanyVendorId)
          )
        )
          continue;
        const v =
          vendorById.get(o.vendorId) ??
          (await this.vendors.findOne({ where: { id: o.vendorId } }));
        if (v) vendorById.set(v.id, v);
        const item = codCashHeld({
          orderId: o.id,
          orderNumber: o.orderNumber,
          total: Number(o.total),
          walletCreditApplied: Number(o.walletCreditApplied ?? 0),
          vendorId: o.vendorId,
          vendorName: v?.nameAr ?? null,
          orderStatus: o.status,
          paymentStatus: o.paymentStatus,
          paymentMethod: o.paymentMethod ?? null,
          paymentModeSnapshot: o.paymentModeSnapshot ?? null,
          balanceMethod: o.balanceMethod ?? null,
          balanceDue: Number(o.balanceDue ?? 0),
          balancePaidMethod: o.balancePaidMethod ?? null,
          courierCashSettledAt: o.courierCashSettledAt ?? null,
          delivery: {
            courierId: d.courierId,
            deliveredAt: d.deliveredAt ?? null,
          },
          courierName: c ? (courierUserNames.get(c.userId) ?? null) : null,
          companyName: c?.company ?? null,
          today,
        });
        if (item) items.push(item);
      }
    }

    // ---- 4) استردادات معلّقة (وعليه — التاجر مدين للعميل) ----
    const pendingRefunds = await this.refunds.find({
      where: {
        status: In(['pending', 'approved', 'cash_pending_admin', 'disputed']),
      },
      order: { createdAt: 'ASC' },
    });
    // تدقيق 2026-12-10: مبلغ المعتمد هو المتبقي في المحفظة
    // (مجموع wallet_ledger للطلب) لا مبلغ الطلب كله — المسدّد
    // جزئيًا/كليًا كان يظهر بكامل مبلغه في المستحقات.
    const walletSums: { refundRequestId: string; s: string }[] =
      pendingRefunds.length
        ? await this.ds.query(
            `SELECT "refundRequestId", SUM(amount) AS s FROM wallet_ledger WHERE "refundRequestId" = ANY($1) GROUP BY "refundRequestId"`,
            [pendingRefunds.map((r) => r.id)],
          )
        : [];
    const remainingByRefund = new Map(
      walletSums.map((w) => [w.refundRequestId, round2(Number(w.s ?? 0))]),
    );
    if (pendingRefunds.length && scope.kind !== 'courier') {
      const custIds = [...new Set(pendingRefunds.map((r) => r.userId))];
      const names = await userName(custIds);
      for (const r of pendingRefunds) {
        if (myVendorIds && !myVendorIds.includes(r.vendorId)) continue;
        if (scope.kind === 'customer' && scope.customerId !== r.userId)
          continue;
        const v =
          vendorById.get(r.vendorId) ??
          (await this.vendors.findOne({ where: { id: r.vendorId } }));
        if (v) vendorById.set(v.id, v);
        const item = pendingRefundItem({
          id: r.id,
          requestNumber: r.requestNumber,
          vendorId: r.vendorId,
          vendorName: r.vendorName ?? v?.nameAr ?? null,
          customerId: r.userId,
          customerName: names.get(r.userId) ?? null,
          kind: r.kind,
          orderNumber: r.orderNumber ?? null,
          bookingNumber: r.bookingNumber ?? null,
          amount:
            r.status === 'pending'
              ? Number(r.amount)
              : Math.max(0, remainingByRefund.get(r.id) ?? Number(r.amount)),
          status: r.status,
          ruleLabelAr: r.ruleLabelAr ?? null,
          proofImageUrl: r.proofImageUrl ?? null,
          proofNote: r.proofNote ?? null,
          createdAt: r.createdAt,
          today,
        });
        if (item) items.push(item);
      }
    }

    // ---- 5) عمولات موظفين مستحقة (وعليه) — نموذج الفرع الشقيق، دفاعيًا ----
    const empModelPresent =
      (await this.tableExists('employee_commission_rates')) &&
      (await this.tableExists('employee_commission_payments')) &&
      (await this.columnExists('vendors', 'recruitedByEmployeeId'));
    if (!empModelPresent) {
      gaps.push({
        code: 'employee_commission_model',
        message:
          'عمولات الموظفين: نموذج الإحالة (فرع fix-employee-referral-commission) غير مدمج بعد — لا توجد عمولات محسوبة هنا، والأرقام لا تُخترع.',
      });
    } else if (isAll || scope.kind !== 'customer') {
      // الموظف المتصل يرى عمولته هو فقط؛ المالك يرى الكل.
      const meEmployee = await this.employees.findOne({
        where: { userId: user.id },
      });
      const ratesRows: {
        employeeId: string;
        ratePercent: string;
        effectiveFrom: Date;
      }[] = await this.ds.query(
        `SELECT "employeeId", "ratePercent", "effectiveFrom" FROM employee_commission_rates ORDER BY "effectiveFrom" ASC`,
      );
      const paidRows: {
        employeeId: string;
        fromDate: string;
        toDate: string;
      }[] = await this.ds.query(
        `SELECT "employeeId", "fromDate", "toDate" FROM employee_commission_payments`,
      );
      const recruited: { id: string; recruitedByEmployeeId: string }[] =
        await this.ds.query(
          `SELECT id, "recruitedByEmployeeId" FROM vendors WHERE "recruitedByEmployeeId" IS NOT NULL`,
        );
      const employeeIds = [...new Set(ratesRows.map((r) => r.employeeId))];
      const visibleEmployees = isAll
        ? employeeIds
        : meEmployee
          ? employeeIds.filter((id) => id === meEmployee.id)
          : [];
      if (recruited.length && visibleEmployees.length) {
        const vendorIds = recruited.map((v) => v.id);
        // تدقيق 2026-12-10: نفس أساس تقرير العمولات — محصّل
        // الطلبات (بلقطة الجزئي) + أجزاء دفع الحجوزات المباعة،
        // وحالات الاسترداد المعتمدة كاملة زي finance.
        const soldOrderRows = await this.orders.find({
          where: vendorIds.map((id) => ({ vendorId: id })),
        });
        const soldBookingRows = await this.bookings.find({
          where: vendorIds.map((id) => ({ vendorId: id })),
        });
        const approvedRefundRows = await this.refunds
          .createQueryBuilder('r')
          .where('r."vendorId" IN (:...vids)', { vids: vendorIds })
          .andWhere('r.status IN (:...st)', {
            st: [...APPROVED_REFUND_STATUSES],
          })
          .getMany();
        const empRows = await this.employees.find({
          where: visibleEmployees.map((id) => ({ id })),
        });
        const empUserNames = await userName(empRows.map((e) => e.userId));
        const vendorNames = new Map(
          vendorById.size
            ? [...vendorById.values()].map(
                (v) => [v.id, v.nameAr] as [string, string],
              )
            : [],
        );
        if (!vendorNames.size) {
          const vRows = await this.vendors.find({
            where: vendorIds.map((id) => ({ id })),
          });
          for (const v of vRows) vendorNames.set(v.id, v.nameAr);
        }
        for (const empId of visibleEmployees) {
          const myVendors = recruited
            .filter((v) => v.recruitedByEmployeeId === empId)
            .map((v) => v.id);
          if (!myVendors.length) continue;
          const emp = empRows.find((e) => e.id === empId);
          const item = employeeCommissionDue({
            employeeId: empId,
            employeeName: emp
              ? (empUserNames.get(emp.userId) ?? emp.jobTitle)
              : null,
            rates: ratesRows
              .filter((r) => r.employeeId === empId)
              .map((r) => ({
                ratePercent: Number(r.ratePercent),
                effectiveFrom: r.effectiveFrom,
              })),
            orders: [
              ...soldOrderRows
                .filter(
                  (o) =>
                    o.vendorId &&
                    myVendors.includes(o.vendorId) &&
                    isSoldOrderStatus(o.status),
                )
                .map((o) => ({
                  vendorId: o.vendorId!,
                  status: o.status,
                  createdAt: o.createdAt,
                  total: employeeOrderCollected({
                    status: o.status,
                    paymentMethod: o.paymentMethod ?? null,
                    paymentStatus: o.paymentStatus,
                    total: Number(o.total),
                    subtotal: Number(o.subtotal),
                    cashOnDeliveryFee: Number(
                      o.cashOnDeliveryFee ?? o.deliveryFee ?? 0,
                    ),
                    originalTotal:
                      approvedRefundRows.find((r) => r.orderId === o.id)
                        ?.originalTotal != null
                        ? Number(
                            approvedRefundRows.find((r) => r.orderId === o.id)!
                              .originalTotal,
                          )
                        : null,
                    paymentModeSnapshot: o.paymentModeSnapshot ?? null,
                    amountDueNow: o.amountDueNow ?? null,
                    balanceDue: o.balanceDue ?? null,
                    balancePaidAt: o.balancePaidAt ?? null,
                  }),
                })),
              ...soldBookingRows
                .filter(
                  (b) =>
                    b.vendorId &&
                    myVendors.includes(b.vendorId) &&
                    isSoldBookingStatus(b.status),
                )
                .flatMap((b) =>
                  bookingPaymentParts({
                    paidAmount: Number(b.paidAmount ?? 0),
                    paidOnlineAmount: Number(b.paidOnlineAmount ?? 0),
                    walletCreditApplied: Number(b.walletCreditApplied ?? 0),
                    paidCashAmount: Number(b.paidCashAmount ?? 0),
                    paidAt: b.paidAt ?? null,
                    balancePaidAt: b.balancePaidAt ?? null,
                  }).map((part) => ({
                    vendorId: b.vendorId!,
                    total: part.amount,
                    status: 'delivered',
                    createdAt: part.at ?? b.paidAt ?? b.createdAt,
                  })),
                ),
            ],
            refunds: approvedRefundRows
              .filter((r) => myVendors.includes(r.vendorId))
              .map((r) => ({
                vendorId: r.vendorId,
                amount: Number(r.amount),
                at: r.reviewedAt ?? r.createdAt,
              })),
            paidPeriods: paidRows
              .filter((p) => p.employeeId === empId)
              .map((p) => ({ fromDate: p.fromDate, toDate: p.toDate })),
            vendorNames,
            today,
          });
          if (item) items.push(item);
        }
      }
    }

    // ---- 6) رواتب/إيجارات قرب موعدها (وعليه) — نموذج الفرع الشقيق، دفاعيًا ----
    const salaryModelPresent =
      (await this.columnExists('platform_costs', 'categoryId')) &&
      (await this.tableExists('expense_categories'));
    if (!salaryModelPresent) {
      gaps.push({
        code: 'salary_rent_model',
        message:
          'الرواتب/الإيجارات: فئات المصروفات (فرع fix-company-expenses) غير مدمجة بعد — لا توجد مصروفات مجدولة هنا، والأرقام لا تُخترع.',
      });
    } else if (isAll) {
      const horizon = new Date(`${today}T00:00:00`);
      horizon.setDate(horizon.getDate() + 30);
      const horizonKey = dayKey(horizon) ?? today;
      const schedRows: {
        id: string;
        label: string;
        amount: string;
        date: string | Date;
        categoryName: string | null;
      }[] = await this.ds.query(
        `SELECT pc.id, pc.label, pc.amount, pc.date, ec.name AS "categoryName" FROM platform_costs pc LEFT JOIN expense_categories ec ON ec.id = pc."categoryId" WHERE pc.date >= $1 AND pc.date <= $2 ORDER BY pc.date ASC`,
        [today, horizonKey],
      );
      // الاستعلام الخام يعيد عمود date ككائن Date لا كنص (node-postgres)
      // — يُطبَّع إلى YYYY-MM-DD قبل الدخول في البند، وإلا خرج في الرد
      // كنص ISO كامل ('2026-12-12T22:00:00.000Z') وكسر إدخال التنبيه
      // (varchar(10)) عند الفحص.
      items.push(
        ...salaryRentDue(
          schedRows.map((r) => ({
            id: r.id,
            label: r.label,
            amount: Number(r.amount),
            date: dayKey(r.date) ?? today,
            categoryName: r.categoryName,
          })),
          today,
        ),
      );
    }

    // ---- 7) تسويات تجار بانتظار الصرف (وعليه) ----
    if (isAll || myVendorIds) {
      const stRows = await this.settlements.find({
        where: { status: 'review' },
        order: { createdAt: 'ASC' },
      });
      for (const s of stRows) {
        if (myVendorIds && !myVendorIds.includes(s.vendorId)) continue;
        const net = round2(Number(s.net) || 0);
        if (!(net > 0)) continue;
        const v =
          vendorById.get(s.vendorId) ??
          (await this.vendors.findOne({ where: { id: s.vendorId } }));
        if (v) vendorById.set(v.id, v);
        items.push({
          id: `setl:${s.id}`,
          kind: 'settlement',
          side: 'due_from_us',
          amount: net,
          dueDate: dayKey(s.createdAt) ?? today,
          status: 'due',
          debtorName: 'المنصة',
          debtorId: null,
          creditorName: v?.nameAr ?? null,
          creditorId: s.vendorId,
          ref: s.period,
          label: `تسوية ${v?.nameAr ?? 'تاجر'} — فترة ${s.period}`,
          details: {
            period: s.period,
            sales: Number(s.sales),
            refundsAmt: Number(s.refundsAmt),
          },
        });
      }
    }

    // الترتيب: المتأخر أولًا، ثم الأقرب استحقاقًا.
    const rank = (i: ReceivableItem) =>
      i.status === 'overdue' ? 0 : i.status === 'due' ? 1 : 2;
    const sortItems = (list: ReceivableItem[]) =>
      list.sort(
        (a, b) =>
          rank(a) - rank(b) ||
          (a.dueDate ?? '').localeCompare(b.dueDate ?? '') ||
          b.amount - a.amount,
      );
    // نفس الفلاتر على العنوان والتفصيل والتصدير: التضييق هنا
    // مرة واحدة بعد فرض النطاق، والإجماليات من البنود المفلترة
    // نفسها — فلتر بلا مطابقة = بنود فارغة وإجماليات صفر.
    const narrow = await this.resolveFinanceFilters(q);
    let allowedVendorIds: Set<string> | null = null;
    if (q.vendorId?.trim() || q.ownerId?.trim() || q.category?.trim()) {
      const [allVendors, cats] = await Promise.all([
        this.vendors.find(),
        this.categories.find(),
      ]);
      let set: Set<string> | null = null;
      const intersect = (next: Set<string>) => {
        set = set ? new Set([...set].filter((id) => next.has(id))) : next;
      };
      if (q.vendorId?.trim()) {
        const vid = q.vendorId.trim();
        intersect(
          new Set(allVendors.filter((v) => v.id === vid).map((v) => v.id)),
        );
      }
      if (q.ownerId?.trim()) {
        const oid = q.ownerId.trim();
        intersect(
          new Set(allVendors.filter((v) => v.ownerId === oid).map((v) => v.id)),
        );
      }
      if (q.category?.trim()) {
        const raw = q.category.trim();
        const cat = cats.find(
          (c) =>
            c.id === raw ||
            c.slug.toLowerCase() === raw.toLowerCase() ||
            c.nameAr.trim() === raw,
        );
        intersect(
          new Set(
            cat
              ? allVendors
                  .filter((v) => v.categoryId === cat.id)
                  .map((v) => v.id)
              : [],
          ),
        );
      }
      allowedVendorIds = set ?? new Set<string>();
    }
    const filtered = filterReceivableItems(
      items,
      {
        from: range.from ?? undefined,
        to: range.to ?? undefined,
        kind: q.kind,
        side: q.side,
        status: q.status,
        q: q.q,
      },
      narrow,
      allowedVendorIds,
    );
    const dueToUs = sortItems(filtered.filter((i) => i.side === 'due_to_us'));
    const dueFromUs = sortItems(
      filtered.filter((i) => i.side === 'due_from_us'),
    );
    const totals = receivablesTotals(filtered);
    return {
      asOf: today,
      scope: scope.kind,
      dueToUs: {
        total: totals.dueToUs,
        count: totals.countToUs,
        items: dueToUs,
      },
      dueFromUs: {
        total: totals.dueFromUs,
        count: totals.countFromUs,
        items: dueFromUs,
      },
      totals,
      filters: {
        ...reportFiltersEcho(q, null),
        kind: q.kind ?? null,
        side: q.side ?? null,
        status: q.status ?? null,
        q: q.q ?? null,
      },
      gaps,
      notes,
    };
  }

  // ---- POST /finance/receivables/check — إشعارات المستحقات ----
  // متابعة شريحة المستحقات (قاعدة الإشعارات العامة Ahmed 2026-12-08
  // 22:26: كل واحد يتنبّه بكل حاجة تخصه في كل خطوة، push + صف جرس).
  // الفحص يدوي فقط — التطبيق مفيهوش مجدول داخلي، فلا فحص تلقائي
  // عند إنشاء مستحق جديد؛ المالك/حامل budget.manage يشغّله من نقطة
  // النهاية (أو من زر «فحص إشعارات المستحقات» في تبويب المستحقات).
  // كل فحص يعيد حساب كل المستحقات بالنطاق الكامل (المتصل مالك
  // النطاق — النقطة نفسها ترفض غير حامل budget.manage، والخدمة
  // ترفض أي نطاق غير كامل دفاعًا في العمق)، ويرسل الجديد فقط:
  // - متأخر → المدين + الدائن (وإن كان الدائن المنصة فالمالك).
  // - قادم خلال 7 أيام → المالك + الطرف المعني.
  // - كل مستحق يُنبَّه مرة واحدة بس لكل حالة (صف ReceivableAlert
  //   بقيد فريد receivableId+level؛ وسباق متزامن على نفس البند
  //   ينتهي بانتهاك القيد فيُحسب تخطيًا لا تنبيهًا مكررًا — نفس نمط
  //   توليد المصروفات المتكررة وتنبيهات الميزانية).
  // - اللي ملوش علاقة بالمستحق لا يصله شيء أصلًا — لا جرس ولا push
  //   (المستلمون يُحسبون من طرفي البند فقط + المالك للقادم).
  // - الـ push بأفضل جهد: فشله (ومنها VAPID غير مهيأ: 503
  //   push-not-configured) لا يُفشل التنبيه ولا الفحص — والجرس هو
  //   السجل الدائم (نمط commerce.notify()).
  // ملاحظة: مفاتيح بيانات الإشعار (data) لا تحمل orderId /
  // bookingId / vendorId / ticketId عمدًا — كسح أيتام الجرس عند
  // المالك يحذف صفوفًا تحمل تلك المفاتيح لسجلات محذوفة، وإشعار
  // المستحق يبقى صحيحًا حتى لو سُدّد البند أو حُذف أصله.
  private receivableAlertView(a: ReceivableAlert) {
    return {
      id: a.id,
      receivableId: a.receivableId,
      level: a.level as ReceivableNotifyLevel,
      kind: a.kind,
      amount: round2(Number(a.amount)),
      dueDate: a.dueDate ?? null,
      sentAt: a.createdAt,
    };
  }

  // سجل تدقيق محلي لقسم المستحقات (هذا الفرع مبني من main مباشرة،
  // فلا يوجد مساعد logExpense المشترك من فروع الميزانية — نفس الشكل
  // والحقول، باسم مستقل حتى لا يتعارض عند الدمج).
  private async logReceivablesAudit(
    user: AuthedUser,
    action: string,
    resourceType: string,
    resourceId: string,
    details: Record<string, unknown> = {},
  ) {
    const actor = await this.users.findOne({ where: { id: user.id } });
    await this.audit.save(
      this.audit.create({
        actorId: user.id,
        actorName: actor?.fullName ?? null,
        action,
        resourceType,
        resourceId,
        details,
        resourceName: (details.label as string) ?? null,
      }),
    );
  }

  // ترجمة طرف (نطاقه من نوع البند) إلى userId يصله الإشعار —
  // المنصة (id = null) تُترجم إلى null هنا (المتصل يضيف المالك
  // بنفسه حسب المستوى). خرائط التاجر/المندوب/الموظف تُحمَّل مرة
  // واحدة لكل فحص وتُمرَّر — لا استعلام لكل بند.
  private async receivablePartyUserId(
    ref: ReceivablePartyRef,
    maps: {
      vendorOwner: Map<string, string>;
      courierUser: Map<string, string>;
      employeeUser: Map<string, string>;
    },
  ): Promise<string | null> {
    if (ref.domain === 'platform' || !ref.id) return null;
    if (ref.domain === 'customer') return ref.id; // User.id مباشرة.
    if (ref.domain === 'vendor') {
      const ownerId = maps.vendorOwner.get(ref.id);
      return ownerId ?? null;
    }
    if (ref.domain === 'courier') {
      let uid: string | null | undefined = maps.courierUser.get(ref.id);
      if (uid === undefined) {
        const c = await this.couriers.findOne({ where: { id: ref.id } });
        uid = c?.userId ?? null;
        if (uid) maps.courierUser.set(ref.id, uid);
      }
      return uid ?? null;
    }
    // employee
    let uid: string | null | undefined = maps.employeeUser.get(ref.id);
    if (uid === undefined) {
      const e = await this.employees.findOne({ where: { id: ref.id } });
      uid = e?.userId ?? null;
      if (uid) maps.employeeUser.set(ref.id, uid);
    }
    return uid ?? null;
  }

  // مستلمو تنبيه بند واحد في مستوى ما:
  // - متأخر: المدين + الدائن (والمالك بدل الدائن إن كان الدائن المنصة).
  // - قادم: المالك + المدين + الدائن.
  private async receivableAlertRecipients(
    level: ReceivableNotifyLevel,
    item: ReceivableItem,
    ctx: {
      ownerIds: string[];
      vendorOwner: Map<string, string>;
      courierUser: Map<string, string>;
      employeeUser: Map<string, string>;
    },
  ): Promise<string[]> {
    const { debtor, creditor } = receivableNotifyParties(item);
    const ids = new Set<string>();
    const debtorUser = await this.receivablePartyUserId(debtor, ctx);
    const creditorUser = await this.receivablePartyUserId(creditor, ctx);
    if (level === 'overdue') {
      if (debtorUser) ids.add(debtorUser);
      else if (debtor.domain === 'platform')
        for (const o of ctx.ownerIds) ids.add(o);
      if (creditorUser) ids.add(creditorUser);
      else if (creditor.domain === 'platform')
        for (const o of ctx.ownerIds) ids.add(o);
    } else {
      for (const o of ctx.ownerIds) ids.add(o);
      if (debtorUser) ids.add(debtorUser);
      if (creditorUser) ids.add(creditorUser);
    }
    return [...ids];
  }

  // الفحص اليدوي: يعيد حساب كل المستحقات ويرسل الجديد فقط.
  // يرجع التنبيهات المنشأة حديثًا مع ملخص push لكل واحد؛ فحص ثانٍ
  // فورًا يرجع createdCount: 0 (الحالة المرسلة محفوظة).
  async checkReceivables(user: AuthedUser) {
    const scope = await this.resolveScope(user);
    if (scope.kind !== 'all') {
      throw new ForbiddenException('فحص المستحقات محتاج نطاق المالك');
    }
    const today = cairoToday();
    const res = await this.receivables(user);
    const items: ReceivableItem[] = [
      ...res.dueToUs.items,
      ...res.dueFromUs.items,
    ];
    const sent = await this.receivableAlerts.find();
    const sentKeys = new Set(sent.map((s) => `${s.receivableId}:${s.level}`));
    const admins = await this.users.find({
      where: { role: 'admin', status: 'active' },
    });
    const ownerIds = admins.map((u) => u.id);
    const vendorRows = await this.vendors.find();
    const ctx = {
      ownerIds,
      vendorOwner: new Map(
        vendorRows.map((v) => [v.id, v.ownerId] as [string, string]),
      ),
      courierUser: new Map<string, string>(),
      employeeUser: new Map<string, string>(),
    };
    const created: Array<
      ReturnType<FinanceService['receivableAlertView']> & {
        push: {
          attempted: boolean;
          reason: string | null;
          subscriptions: number;
          sent: number;
          failed: number;
        };
      }
    > = [];
    for (const item of items) {
      const level = receivableNotifyLevel(item, today);
      if (!level) continue;
      if (sentKeys.has(`${item.id}:${level}`)) continue;
      let alert: ReceivableAlert;
      try {
        alert = await this.receivableAlerts.save(
          this.receivableAlerts.create({
            receivableId: item.id,
            level,
            kind: item.kind,
            // دفاع: تاريخ الاستحقاق يُحفظ يومًا فقط (YYYY-MM-DD) — أي
            // قيمة ISO كاملة تسرّبت من مصدر خام تُقصّ هنا لا أن تكسر الإدخال.
            amount: item.amount,
            dueDate: item.dueDate ? item.dueDate.slice(0, 10) : null,
          }),
        );
      } catch (e) {
        // سباق: البند نفسه أُرسل في هذه الأثناء — تخطٍ لا تكرار.
        if (
          e instanceof QueryFailedError &&
          (e as QueryFailedError & { code?: string }).code === '23505'
        )
          continue;
        throw e;
      }
      const titleAr = receivableAlertTitleAr(level, item);
      const bodyAr = receivableAlertBodyAr(level, item);
      const recipients = await this.receivableAlertRecipients(level, item, ctx);
      const pushSummary = {
        attempted: false,
        reason: null as string | null,
        subscriptions: 0,
        sent: 0,
        failed: 0,
      };
      for (const userId of recipients) {
        const _prep = prepareNotification(
          userId,
          'receivable_alert',
          titleAr,
          bodyAr,
          {
            alertId: alert.id,
            receivableId: item.id,
            kind: item.kind,
            level,
            amount: round2(item.amount),
            dueDate: item.dueDate ?? null,
            ref: item.ref ?? null,
          },
        );
        await this.notifications.save(
          this.notifications.create({
            userId,
            type: 'receivable_alert',
            titleAr: _prep.titleAr,
            bodyAr: _prep.bodyAr,
            data: _prep.data,
          }),
        );
        try {
          const r = await this.push.sendToUser(userId, {
            title: _prep.titleAr,
            body: _prep.bodyAr,
            url: _prep.url,
            tag: `receivable-alert-${alert.id}`,
          });
          pushSummary.attempted = true;
          pushSummary.subscriptions += r.subscriptions;
          pushSummary.sent += r.sent;
          pushSummary.failed += r.failed;
        } catch (e) {
          // VAPID غير مهيأ (503) أو فشل إرسال — الجرس وصل أصلًا.
          if (!pushSummary.attempted && pushSummary.reason === null) {
            pushSummary.reason = this.push.configured()
              ? 'push-send-failed'
              : 'push-not-configured';
          }
          void e;
        }
      }
      await this.logReceivablesAudit(
        user,
        'receivables.alert_sent',
        'receivable_alert',
        alert.id,
        {
          receivableId: item.id,
          kind: item.kind,
          level,
          amount: round2(item.amount),
          dueDate: item.dueDate ?? null,
          label: item.label,
          recipients: recipients.length,
          pushAttempted: pushSummary.attempted,
          pushSubscriptions: pushSummary.subscriptions,
          pushSent: pushSummary.sent,
          pushFailed: pushSummary.failed,
        },
      );
      created.push({ ...this.receivableAlertView(alert), push: pushSummary });
    }
    await this.logReceivablesAudit(
      user,
      'receivables.alerts_checked',
      'receivable_alert',
      today,
      {
        asOf: today,
        checked: items.length,
        created: created.length,
      },
    );
    return {
      asOf: today,
      checked: items.length,
      createdCount: created.length,
      created,
    };
  }

  // من وافق على ماذا ومتى: سجل الاعتمادات (اسم الموظف ودوره ووقته بتوقيت القاهرة) للفترة.
  async approvals(
    user: AuthedUser,
    q: {
      from?: string;
      to?: string;
      actorId?: string;
      limit?: string;
      offset?: string;
    },
  ) {
    return this.listApprovalsInternal(user, q);
  }

  // ---- كتالوج التقارير + مطابقة دفتر المحفظة (global money 2026-12-15) ----
  /** Server-owned catalog: every money report/export + whether THIS
   *  caller may open/export it. Grants nothing — endpoints enforce. */
  async catalog(user: AuthedUser) {
    const scope = await this.resolveScope(user);
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    const eff = await effectivePermissions(this.ds, user);
    // adv5 P2-1: catalog derives allowed/exportAllowed from the
    // same facts the gates use — ownership of every scoped vendor,
    // scoped-reports delegation, and vetoed codes for a second
    // admin (his '*' must not promise a vetoed button).
    const owned = new Set(
      (await this.vendors.find({ where: { ownerId: user.id } })).map(
        (v) => v.id,
      ),
    );
    const vetoedCodes =
      dbUser?.role === 'admin'
        ? await this.vetoedFinanceCodes(user, dbUser, [
            'admin.reports',
            'budget.view',
            'budget.manage',
            'expenses.view',
            'expenses.manage',
          ])
        : [];
    return {
      scope: scope.kind,
      reports: reportCatalog({
        scopeKind: scope.kind,
        permissions: eff.permissions,
        scopeVendorId: eff.scopeVendorId,
        isAdmin: dbUser?.role === 'admin',
        ownsAllScopedVendors:
          !!scope.vendorIds?.length &&
          scope.vendorIds.every((id) => owned.has(id)),
        scopedReportsDelegate: !!scope.scopedReportsDelegate,
        vetoedCodes,
      }),
    };
  }

  /** Read-only wallet-ledger reconciliation, confined to the same
   *  server scope as report/ledger: owner/admin.reports all, vendor
   *  his activities, customer his own wallet; courier 403 (no
   *  wallet). A vendor-scoped employee is confined to his vendor
   *  even if resolveScope ever widened — defence in depth. */
  async walletReconciliation(user: AuthedUser) {
    const scope = await this.resolveScope(user);
    if (scope.kind === 'courier') {
      throw new ForbiddenException(
        'مطابقة دفتر المحفظة مش متاحة لحساب المندوب',
      );
    }
    const eff = await effectivePermissions(this.ds, user);
    const repo = this.ds.getRepository(WalletLedgerEntry);
    const qb = repo
      .createQueryBuilder('w')
      .select([
        'w.id',
        'w.userId',
        'w.vendorId',
        'w.refundRequestId',
        'w.orderId',
        'w.bookingId',
        'w.kind',
        'w.amount',
        'w.balanceAfter',
        'w.createdAt',
      ])
      .orderBy('w.createdAt', 'ASC')
      .addOrderBy('w.id', 'ASC');
    if (eff.scopeVendorId) {
      qb.where('w.vendorId = :vid', { vid: eff.scopeVendorId });
    } else if (scope.kind === 'vendor') {
      if (!scope.vendorIds?.length)
        return { scope: scope.kind, ...reconcileWalletLedger([]) };
      qb.where('w.vendorId IN (:...vids)', { vids: scope.vendorIds });
    } else if (scope.kind === 'customer') {
      qb.where('w.userId = :uid', { uid: user.id });
    }
    // Wallet-extra P2-6: scan in bounded 1000-row batches (the
    // integrity audit must see the whole scoped ledger, but never
    // as one unbounded query/result).
    const rows: WalletLedgerEntry[] = [];
    for (let skip = 0; ; skip += 1000) {
      const batch = await qb.clone().take(1000).skip(skip).getMany();
      rows.push(...batch);
      if (batch.length < 1000) break;
    }
    return { scope: scope.kind, ...reconcileWalletLedger(rows) };
  }

  /** ADM-018 wallet-accounts overview (batch gaps): accounts are
   *  derived ONLY from real wallet_ledger rows under the same
   *  server scope as walletReconciliation (owner/reports all,
   *  vendor his activities, customer his own, courier 403,
   *  scoped employee confined to his activity). Names only — no
   *  phone/payment details. Totals reconcile with the ledger. */
  async walletAccounts(
    user: AuthedUser,
    page?: { limit?: number; offset?: number },
  ) {
    const scope = await this.resolveScope(user);
    if (scope.kind === 'courier') {
      throw new ForbiddenException('حسابات المحفظة مش متاحة لحساب المندوب');
    }
    const eff = await effectivePermissions(this.ds, user);
    // Wallet-extra P2-6: SQL aggregation per (customer, vendor) +
    // a bounded accounts page; totals still cover the full scope.
    const limit = Math.min(
      1000,
      Math.max(1, Math.floor(Number(page?.limit ?? 500)) || 500),
    );
    // Subs-wallet adv5 wallet P2-6: cap the offset (deep-scan brake).
    const offset = Math.min(
      100000,
      Math.max(0, Math.floor(Number(page?.offset ?? 0)) || 0),
    );
    let where = 'TRUE';
    const params: unknown[] = [];
    if (eff.scopeVendorId) {
      params.push(eff.scopeVendorId);
      where = `"vendorId" = $1`;
    } else if (scope.kind === 'vendor') {
      if (!scope.vendorIds?.length) {
        return {
          scope: scope.kind,
          accounts: [],
          totals: walletAccountsOverview([]).totals,
          accountsTotal: 0,
          limit,
          offset,
          hasMore: false,
        };
      }
      params.push(scope.vendorIds);
      where = `"vendorId" = ANY($1)`;
    } else if (scope.kind === 'customer') {
      params.push(user.id);
      where = `"userId" = $1`;
    }
    const agg = `
      SELECT "userId", "vendorId", SUM(amount) AS balance,
             SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) AS credits,
             SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END) AS debits,
             count(*)::int AS entries, MAX("createdAt") AS "lastEntryAt",
             (ARRAY_AGG("vendorName" ORDER BY "createdAt" DESC)
                FILTER (WHERE "vendorName" IS NOT NULL))[1] AS "vendorName"
        FROM wallet_ledger WHERE ${where}
       GROUP BY "userId", "vendorId"`;
    const totalsRows = await this.ds.query<
      Array<Record<string, string | number>>
    >(
      `SELECT count(*)::int AS accounts,
              COALESCE(SUM(entries),0)::int AS entries,
              COALESCE(SUM(credits),0) AS "totalCredit",
              COALESCE(SUM(debits),0) AS "totalDebit",
              COALESCE(SUM(balance),0) AS "totalBalance",
              count(*) FILTER (WHERE balance < 0)::int AS "negativeAccounts"
         FROM (${agg}) t`,
      params,
    );
    const t = totalsRows?.[0] ?? {};
    const totals = {
      accounts: Number(t.accounts ?? 0),
      entries: Number(t.entries ?? 0),
      totalCredit: round2(Number(t.totalCredit ?? 0)),
      totalDebit: round2(Number(t.totalDebit ?? 0)),
      totalBalance: round2(Number(t.totalBalance ?? 0)),
      negativeAccounts: Number(t.negativeAccounts ?? 0),
    };
    const rows = await this.ds.query<Array<Record<string, unknown>>>(
      `${agg} ORDER BY balance DESC, "userId", "vendorId"
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    const accounts = rows.map((r) => ({
      userId: String(r.userId),
      vendorId: String(r.vendorId),
      balance: round2(Number(r.balance ?? 0)),
      credits: round2(Number(r.credits ?? 0)),
      debits: round2(Number(r.debits ?? 0)),
      entries: Number(r.entries ?? 0),
      lastEntryAt:
        r.lastEntryAt instanceof Date
          ? r.lastEntryAt.toISOString()
          : ((r.lastEntryAt as string | null) ?? null),
      negative: Number(r.balance ?? 0) < 0,
      vendorNameSnapshot: (r.vendorName as string | null) ?? null,
    }));
    const userIds = [...new Set(accounts.map((a) => a.userId))];
    const vendorIds = [...new Set(accounts.map((a) => a.vendorId))];
    const [users, vendors] = await Promise.all([
      userIds.length
        ? this.users.find({ where: userIds.map((id) => ({ id })) })
        : [],
      vendorIds.length
        ? this.vendors.find({ where: vendorIds.map((id) => ({ id })) })
        : [],
    ]);
    const userName = new Map<string, string>(
      users.map((u: User): [string, string] => [u.id, u.fullName]),
    );
    const vendorName = new Map<string, string>(
      vendors.map((v: Vendor): [string, string] => [v.id, v.nameAr]),
    );
    return {
      scope: scope.kind,
      totals,
      accountsTotal: totals.accounts,
      limit,
      offset,
      hasMore: offset + accounts.length < totals.accounts,
      accounts: accounts.map(({ vendorNameSnapshot, ...a }) => ({
        ...a,
        customerName: userName.get(a.userId) ?? null,
        vendorName: vendorName.get(a.vendorId) ?? vendorNameSnapshot ?? null,
      })),
    };
  }

  // ---- .xlsx حرفي (batch gaps): نفس بوابات CSV بالحرف (تصدير
  // حساس منفصل عن العرض، أعمدة حساسة للمالك/تقارير المنصة بس)
  // ونفس الصفوف، فإجماليات الملف = إجماليات الشاشة.
  async exportReportXlsx(
    user: AuthedUser,
    q: {
      from?: string;
      to?: string;
      personType?: string;
      personId?: string;
      bucket?: string;
    } & FinanceFilterOpts,
  ) {
    if (
      q.bucket &&
      !['sold', 'pending', 'refunded', 'cancelled'].includes(q.bucket)
    ) {
      throw new BadRequestException(
        'تصنيف التقرير لازم يكون: مباع أو معلّق أو مسترد أو ملغي',
      );
    }
    const gate = await this.assertCanExport(user, q);
    const rep = await this.report(user, { ...q });
    const filters =
      Object.entries(q)
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}=${v}`)
        .join('؛ ') || undefined;
    return reportExportXlsx(rep, {
      bucket: q.bucket || undefined,
      includeSensitiveColumns: gate.sensitive,
      filters,
    });
  }

  async exportLedgerXlsx(
    user: AuthedUser,
    q: { from?: string; to?: string } & FinanceFilterOpts,
  ) {
    await this.assertCanExport(user);
    const { rows, scanTruncated } = await this.ledgerRows(user, q);
    const filters =
      Object.entries(q)
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}=${v}`)
        .join('؛ ') || undefined;
    return ledgerExportXlsx(rows, {
      from: q.from ?? null,
      to: q.to ?? null,
      filters,
      truncatedWarningAr: scanTruncated
        ? 'تحذير قطع البيانات: مصدر تجاوز سقف المسح — ضيّق الفترة عشان الأرقام تكتمل'
        : undefined,
    });
  }

  // ---- تصدير المستحقات CSV/XLSX (2026-12-15) ----
  // بوابة حساسة منفصلة عن العرض (assertCanExport نفسها): المالك
  // وحاملو تقارير المنصة غير المقيّدين يصدّرون الكل مع العمود
  // الحساس، وصاحب النشاط يصدّر نطاقه بس بلا العمود الحساس،
  // وموظف الفريق/العميل/المندوب — وإن رأوا مستحقاتهم على
  // الشاشة — لا يصدّرون. الملف من receivables() بنفس الفلاتر.
  async exportReceivablesCsv(user: AuthedUser, q: ReceivablesFilterOpts = {}) {
    const gate = await this.assertCanExportReceivables(user);
    const rep = await this.receivables(user, q);
    const filters =
      Object.entries(q)
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}=${v}`)
        .join('؛ ') || undefined;
    return receivablesExportCsv(rep, {
      includeSensitiveColumns: gate.sensitive,
      filters,
    });
  }

  async exportReceivablesXlsx(user: AuthedUser, q: ReceivablesFilterOpts = {}) {
    const gate = await this.assertCanExportReceivables(user);
    const rep = await this.receivables(user, q);
    const filters =
      Object.entries(q)
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}=${v}`)
        .join('؛ ') || undefined;
    return receivablesExportXlsx(rep, {
      includeSensitiveColumns: gate.sensitive,
      filters,
    });
  }

  async exportCostsXlsx(user: AuthedUser, q: { from?: string; to?: string }) {
    await this.assertCanViewCosts(user);
    const range = this.parseRange(q);
    const rows = await this.costs.find({
      order: { date: 'DESC', createdAt: 'DESC' },
    });
    const creatorIds = [
      ...new Set(
        rows.map((c) => c.createdById).filter((x): x is string => !!x),
      ),
    ];
    const creators = creatorIds.length
      ? await this.users.find({ where: creatorIds.map((id) => ({ id })) })
      : [];
    const creatorById = new Map(creators.map((u) => [u.id, u]));
    const inRange = rows.filter((c) => {
      if (range.from && c.date < range.from) return false;
      if (range.to && c.date > range.to) return false;
      return true;
    });
    const catNames = new Map(
      (await this.expenseCats.find()).map((c) => [c.id, c.name]),
    );
    return costsExportXlsx(
      inRange.map((c) => ({
        date: c.date,
        label: c.label,
        amount: round2(Number(c.amount)),
        categoryName: c.categoryId
          ? (catNames.get(c.categoryId) ?? null)
          : null,
        actorName: c.createdById
          ? (creatorById.get(c.createdById)?.fullName ?? null)
          : null,
      })),
      range.from,
      range.to,
    );
  }

  // ---- تصدير CSV (شريحة ميزانية الشركة — تصدير التقارير) ----
  // نفس الردود القانونية بصيغة ملف: التقرير يبنيه report()
  // والدفتر تبنيه ledgerRows() كاملًا بلا سقف صفحة — فلا رقم في الملف إلا من التقرير
  // نفسه، وبنفس النطاق الذي يفرضه report() (المالك/الموظف
  // الكل، والتاجر أنشطته، والعميل طلباته، والمندوب توصيلاته).
  // فلتر المسار يصفّي قسم السطور فقط؛ الإجماليات تبقى إجماليات
  // الفترة — نفس اتفاق فلتر الشاشة (wfinBucketFilter).
  // Batch2 ADM-016 (نطاق التصدير مصحَّحًا 2026-12-15): التصدير
  // الحساس هو تصدير مال الغير — لا تصدير نطاقك أنت. البوابة
  // تقرأ نفس resolveScope الذي يبني التقرير/الدفتر (مصدر حقيقة
  // واحد، لا قائمة صلاحيات موازية تنحرف عنه):
  //  - نطاق المنصة الكامل (المالك أو admin.reports/budget بلا
  //    تقييد نشاط): يصدّر، والأعمدة الحساسة (هاتف العميل) معه.
  //  - نطاق ذاتي (عميل بطلباته — ومنه موظف expenses.view أو بلا
  //    ميزانية أصلًا — أو مندوب بتوصيلاته): يصدّر نطاقه كما قبل
  //    بوابة ADM-016، بلا أعمدة حساسة. حجب هذا كان يكسر
  //    budget-export e2e: JSON بنطاقه 200 والملف نفسه 403.
  //  - نطاق نشاط: صاحب النشاط يصدّر أنشطته هو فقط (تضييق
  //    personId لنشاط يملكه مسموح ولو كان عضو فريق عند غيره).
  //    المخوَّل فريقًا (payments.view في صف فريق) يرى مال النشاط
  //    ولا يصدّره: التصدير للفريق صلاحية منفصلة غير ممنوحة
  //    افتراضيًا (OPEN POLICY default OFF) — لا يوجد كود export
  //    يُمنح بعد، فلا يُستنتج من payments.view أبدًا. الاستثناء
  //    الوحيد: موظف منصة مقيّد بنشاط (scopeVendorId) منحته
  //    المنصة admin.reports صراحةً (تفويض المالك) — يصدّر نطاق
  //    نشاطه المقيد وحده، بلا أعمدة حساسة، وأي تضييق لنشاط آخر
  //    يفضل 403. أكواد المنصة محجوبة عن صفوف الفريق أصلًا فلا
  //    يقدر موظف تاجر يوصل للاستثناء ده من صف فريقه.
  private async assertCanExportReceivables(
    user: AuthedUser,
  ): Promise<{ sensitive: boolean }> {
    const scope = await this.resolveScope(user);
    if (scope.kind === 'customer' || scope.kind === 'courier') {
      throw new ForbiddenException(
        'تصدير المستحقات صلاحية حساسة منفصلة عن العرض',
      );
    }
    return this.assertCanExport(user);
  }

  private async assertCanExport(
    user: AuthedUser,
    q?: { personType?: string; personId?: string },
  ): Promise<{ sensitive: boolean }> {
    const scope = await this.resolveScope(user);
    if (scope.kind === 'all') return { sensitive: true };
    if (scope.kind === 'customer' || scope.kind === 'courier') {
      return { sensitive: false };
    }
    // scope.kind === 'vendor': كل نشاط داخل الملف لازم يكون
    // مملوكًا للمصدِّر نفسه — نشاط واحد مخوَّل فريقًا في النطاق
    // (ولو معه نشاط يملكه، بلا تضييق personId إليه) يقفل الملف.
    const owned = new Set(
      (await this.vendors.find({ where: { ownerId: user.id } })).map(
        (v) => v.id,
      ),
    );
    // تضييق لنشاط برّه النطاق أصلًا = 403 صريح، مش سقوط صامت
    // للنطاق الكامل (الملف كان هيحمل نشاطًا ما طلبوش المصدِّر).
    if (
      q?.personId &&
      q.personType !== 'customer' &&
      !(scope.vendorIds ?? []).includes(q.personId)
    ) {
      throw new ForbiddenException('النشاط ده برّه نطاق تقاريرك');
    }
    const narrowed =
      q?.personId && q.personType !== 'customer'
        ? [q.personId]
        : (scope.vendorIds ?? []);
    if (narrowed.length && narrowed.every((id) => owned.has(id))) {
      return { sensitive: false };
    }
    if (
      scope.scopedReportsDelegate &&
      narrowed.length &&
      narrowed.every((id) => (scope.vendorIds ?? []).includes(id))
    ) {
      return { sensitive: false };
    }
    throw new ForbiddenException(
      'تصدير تقارير النشاط لصاحب النشاط بس — صلاحية العرض المخوَّلة للفريق لا تشمل التصدير',
    );
  }

  async exportReport(
    user: AuthedUser,
    q: {
      from?: string;
      to?: string;
      personType?: string;
      personId?: string;
      bucket?: string;
    } & FinanceFilterOpts,
  ) {
    if (
      q.bucket &&
      !['sold', 'pending', 'refunded', 'cancelled'].includes(q.bucket)
    ) {
      throw new BadRequestException(
        'تصنيف التقرير لازم يكون: مباع أو معلّق أو مسترد أو ملغي',
      );
    }
    const gate = await this.assertCanExport(user, q);
    const rep = await this.report(user, { ...q });
    const filters =
      Object.entries(q)
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}=${v}`)
        .join('؛ ') || undefined;
    return reportExportCsv(rep, {
      bucket: q.bucket || undefined,
      includeSensitiveColumns: gate.sensitive,
      filters,
    });
  }

  async exportLedger(
    user: AuthedUser,
    q: { from?: string; to?: string } & FinanceFilterOpts,
  ) {
    // F32: التصدير كامل دائمًا — ledgerRows بلا سقف صفحة، فلا
    // تختفي الحركات الأقدم من الملف ولا من إجمالياته فوق 500 حركة.
    await this.assertCanExport(user);
    const { rows, scanTruncated } = await this.ledgerRows(user, q);
    const filters =
      Object.entries(q)
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}=${v}`)
        .join('؛ ') || undefined;
    return ledgerExportCsv(rows, {
      from: q.from ?? null,
      to: q.to ?? null,
      filters,
      truncatedWarningAr: scanTruncated
        ? 'تحذير قطع البيانات: مصدر تجاوز سقف المسح — ضيّق الفترة عشان الأرقام تكتمل'
        : undefined,
    });
  }

  // ملخص المصروفات بالفئة: تكاليف الفترة نفسها التي يراها
  // التقرير (totals.costs مجموع الخادم للفترة نفسها) — فالملف
  // وتقرير المالك لا يختلفان أبدًا في بند التكاليف. الوصول
  // هنا هو وصول قراءة التكاليف نفسه (مالك أو budget/expenses).
  async exportCosts(user: AuthedUser, q: { from?: string; to?: string }) {
    await this.assertCanViewCosts(user);
    const range = this.parseRange(q);
    const rows = await this.costs.find({
      order: { date: 'DESC', createdAt: 'DESC' },
    });
    const creatorIds = [
      ...new Set(
        rows.map((c) => c.createdById).filter((x): x is string => !!x),
      ),
    ];
    const creators = creatorIds.length
      ? await this.users.find({ where: creatorIds.map((id) => ({ id })) })
      : [];
    const creatorById = new Map(creators.map((u) => [u.id, u]));
    const inRange = rows.filter((c) => {
      if (range.from && c.date < range.from) return false;
      if (range.to && c.date > range.to) return false;
      return true;
    });
    const catNames = new Map(
      (await this.expenseCats.find()).map((c) => [c.id, c.name]),
    );
    return costsExportCsv(
      inRange.map((c) => ({
        date: c.date,
        label: c.label,
        amount: round2(Number(c.amount)),
        categoryName: c.categoryId
          ? (catNames.get(c.categoryId) ?? null)
          : null,
        actorName: c.createdById
          ? (creatorById.get(c.createdById)?.fullName ?? null)
          : null,
      })),
      range.from,
      range.to,
    );
  }
}

@Controller('finance')
export class FinanceController {
  constructor(private svc: FinanceService) {}

  @UseGuards(JwtAuthGuard)
  @Get('catalog')
  catalog(@CurrentUser() u: AuthedUser) {
    return this.svc.catalog(u);
  }

  @UseGuards(JwtAuthGuard)
  @Get('wallet-accounts')
  walletAccounts(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.walletAccounts(u, {
      limit: limit === undefined ? undefined : Number(limit),
      offset: offset === undefined ? undefined : Number(offset),
    });
  }

  @UseGuards(JwtAuthGuard)
  @Get('wallet-reconciliation')
  walletReconciliation(@CurrentUser() u: AuthedUser) {
    return this.svc.walletReconciliation(u);
  }

  @UseGuards(JwtAuthGuard)
  @Get('report')
  report(@CurrentUser() u: AuthedUser, @Query() q: Record<string, string>) {
    return this.svc.report(u, q ?? {});
  }

  /** دفع المستحقات (أحمد 2026-12-08): حساب التاجر على السيستم —
   *  مبيعاته − اشتراكاته المدفوعة − عمولاته المدفوعة. */
  @UseGuards(JwtAuthGuard)
  @Get('vendor-account')
  vendorAccount(
    @CurrentUser() u: AuthedUser,
    @Query('vendorId') vendorId?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    return this.svc.vendorAccount(u, { vendorId, limit, offset, page });
  }

  @UseGuards(JwtAuthGuard)
  @Get('compare')
  compare(
    @CurrentUser() u: AuthedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.svc.compare(u, { from, to });
  }

  @UseGuards(JwtAuthGuard)
  @Get('cashflow')
  cashflow(
    @CurrentUser() u: AuthedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.svc.cashflow(u, { from, to });
  }

  @UseGuards(JwtAuthGuard)
  @Get('ledger')
  ledger(@CurrentUser() u: AuthedUser, @Query() q: Record<string, string>) {
    return this.svc.ledger(u, q ?? {});
  }

  @UseGuards(JwtAuthGuard)
  @Get('costs')
  costs(@CurrentUser() u: AuthedUser) {
    return this.svc.listCosts(u);
  }

  @UseGuards(JwtAuthGuard)
  @Post('costs')
  createCost(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateCostDto,
  ) {
    return this.svc.createCost(u, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('approvals')
  approvals(
    @CurrentUser() u: AuthedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('actorId') actorId?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.approvals(u, { from, to, actorId, limit, offset });
  }

  // ---- مصروفات الشركة (Ahmed 2026-12-08 20:34) ----
  // الحارس يفرض expenses.view/manage على الخادم؛ المالك '*' يمر دائمًا.
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.view')
  @Get('expenses')
  expenses(
    @CurrentUser() u: AuthedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('categoryId') categoryId?: string,
  ) {
    return this.svc.listExpenses(u, { from, to, categoryId });
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Post('expenses')
  createExpense(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateExpenseDto,
  ) {
    return this.svc.createExpense(u, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Patch('expenses/:id')
  updateExpense(
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateExpenseDto,
  ) {
    return this.svc.updateExpense(u, id, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Delete('expenses/:id')
  deleteExpense(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteExpense(u, id);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.view')
  @Get('expense-categories')
  expenseCategories(@CurrentUser() u: AuthedUser) {
    return this.svc.listExpenseCategories(u);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Post('expense-categories')
  createExpenseCategory(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: CreateExpenseCategoryDto,
  ) {
    return this.svc.createExpenseCategory(u, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Patch('expense-categories/:id')
  updateExpenseCategory(
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: UpdateExpenseCategoryDto,
  ) {
    return this.svc.updateExpenseCategory(u, id, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Delete('expense-categories/:id')
  deleteExpenseCategory(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteExpenseCategory(u, id);
  }

  // تصدير CSV خادمي (شريحة ميزانية الشركة): نفس الردود القانونية
  // بصيغة ملف — سابقة bookings-counts.csv في admin.module.ts
  // (نفس @Header الثابت ونفس النمط: Content-Type نصي + اسم ملف
  // ثابت في Content-Disposition).
  @UseGuards(JwtAuthGuard)
  @Get('export/report.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header(
    'Content-Disposition',
    'attachment; filename="diarb-negm-finance-report.csv"',
  )
  exportReport(
    @CurrentUser() u: AuthedUser,
    @Query() q: Record<string, string>,
  ) {
    return this.svc.exportReport(u, q ?? {});
  }

  @UseGuards(JwtAuthGuard)
  @Get('export/report.xlsx')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  @Header(
    'Content-Disposition',
    'attachment; filename="diarb-negm-finance-report.xlsx"',
  )
  async exportReportXlsx(
    @CurrentUser() u: AuthedUser,
    @Query() q: Record<string, string>,
  ) {
    // StreamableFile: a bare Buffer JSON-serialises (see admin xlsx).
    return new StreamableFile(await this.svc.exportReportXlsx(u, q ?? {}));
  }

  @UseGuards(JwtAuthGuard)
  @Get('export/ledger.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header(
    'Content-Disposition',
    'attachment; filename="diarb-negm-finance-ledger.csv"',
  )
  exportLedger(
    @CurrentUser() u: AuthedUser,
    @Query() q: Record<string, string>,
  ) {
    return this.svc.exportLedger(u, q ?? {});
  }

  @UseGuards(JwtAuthGuard)
  @Get('export/ledger.xlsx')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  @Header(
    'Content-Disposition',
    'attachment; filename="diarb-negm-finance-ledger.xlsx"',
  )
  async exportLedgerXlsx(
    @CurrentUser() u: AuthedUser,
    @Query() q: Record<string, string>,
  ) {
    return new StreamableFile(await this.svc.exportLedgerXlsx(u, q ?? {}));
  }

  @UseGuards(JwtAuthGuard)
  @Get('export/costs.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header(
    'Content-Disposition',
    'attachment; filename="diarb-negm-finance-costs.csv"',
  )
  exportCosts(
    @CurrentUser() u: AuthedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.svc.exportCosts(u, { from, to });
  }

  @UseGuards(JwtAuthGuard)
  @Get('export/costs.xlsx')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  @Header(
    'Content-Disposition',
    'attachment; filename="diarb-negm-finance-costs.xlsx"',
  )
  async exportCostsXlsx(
    @CurrentUser() u: AuthedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return new StreamableFile(await this.svc.exportCostsXlsx(u, { from, to }));
  }

  // المستحقات (ليه وعليه) — قراءة فقط؛ النطاق يُفرض من الخادم،
  // والفلاتر نفسها على الشاشة والتصدير (عنوان=تفصيل=ملف).
  @UseGuards(JwtAuthGuard)
  @Get('receivables')
  receivables(
    @CurrentUser() u: AuthedUser,
    @Query() q: Record<string, string>,
  ) {
    return this.svc.receivables(u, q ?? {});
  }

  // تصدير المستحقات: بوابة حساسة منفصلة عن العرض داخل الخدمة
  // (assertCanExport) — لا يكفي حق رؤية الشاشة.
  @UseGuards(JwtAuthGuard)
  @Get('export/receivables.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="diarb-negm-dues.csv"')
  exportReceivablesCsv(
    @CurrentUser() u: AuthedUser,
    @Query() q: Record<string, string>,
  ) {
    return this.svc.exportReceivablesCsv(u, q ?? {});
  }

  @UseGuards(JwtAuthGuard)
  @Get('export/receivables.xlsx')
  @Header('Content-Type', XLSX_CONTENT_TYPE)
  @Header('Content-Disposition', 'attachment; filename="diarb-negm-dues.xlsx"')
  async exportReceivablesXlsx(
    @CurrentUser() u: AuthedUser,
    @Query() q: Record<string, string>,
  ) {
    // StreamableFile: a bare Buffer JSON-serialises (see admin xlsx).
    return new StreamableFile(await this.svc.exportReceivablesXlsx(u, q ?? {}));
  }

  // إشعارات المستحقات — فحص يدوي (مالك/manage فقط): يعيد حساب كل
  // المستحقات ويرسل الجديد (متأخر/قادم خلال 7 أيام) push + صف جرس
  // للأطراف المعنية فقط. التطبيق مفيهوش مجدول داخلي — لا فحص
  // تلقائي؛ هذه النقطة هي الفحص (موثّق في التقرير).
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Post('receivables/check')
  checkReceivables(@CurrentUser() u: AuthedUser) {
    return this.svc.checkReceivables(u);
  }

  // ---- الميزانية التخطيطية (منسق ميزانية الشركة — شريحة 6، 2026-12-08) ----
  // الحارس يفرض budget.view/manage على الخادم؛ المالك '*' يمر دائمًا.
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.view')
  @Get('budget-comparison')
  budgetComparison(
    @CurrentUser() u: AuthedUser,
    @Query('month') month?: string,
  ) {
    return this.svc.budgetComparison(u, month);
  }

  // ---- مصروفات متكررة وتذكيرات (شريحة الميزانية 7/8، Ahmed 2026-12-08) ----
  // الحارس يفرض budget.view/manage على الخادم؛ المالك '*' يمر دائمًا.
  // التوليد يدوي من الزر/نقطة النهاية — التطبيق مفيهوش مجدول داخلي.
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.view')
  @Get('recurring-rules')
  recurringRules(@CurrentUser() u: AuthedUser) {
    void u;
    return this.svc.listRecurringRules();
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Post('budgets')
  createBudget(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateBudgetDto,
  ) {
    return this.svc.setBudget(u, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Post('recurring-rules')
  createRecurringRule(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateRecurringRuleDto,
  ) {
    return this.svc.createRecurringRule(u, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Patch('budgets/:id')
  updateBudget(
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateBudgetDto,
  ) {
    return this.svc.updateBudget(u, id, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Patch('recurring-rules/:id')
  updateRecurringRule(
    @CurrentUser() u: AuthedUser,
    @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateRecurringRuleDto,
  ) {
    return this.svc.updateRecurringRule(u, id, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Delete('budgets/:id')
  deleteBudget(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteBudget(u, id);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Delete('recurring-rules/:id')
  deleteRecurringRule(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteRecurringRule(u, id);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Post('budgets/copy')
  copyBudgets(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CopyBudgetsDto,
  ) {
    return this.svc.copyBudgets(u, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Post('recurring-expenses/generate')
  generateRecurringExpenses(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true }))
    dto: GenerateRecurringExpensesDto,
  ) {
    return this.svc.generateRecurringExpenses(u, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.view')
  @Get('recurring-reminders')
  recurringReminders(@CurrentUser() u: AuthedUser) {
    void u;
    return this.svc.listRecurringReminders();
  }

  // إشعارات التذكيرات — فحص يدوي (مالك/manage فقط): يعيد حساب
  // التذكيرات ويرسل الجديد (قرب موعد خلال 7 أيام / متأخر) push +
  // صف جرس لمنشئ القاعدة والمالك فقط. التطبيق مفيهوش مجدول
  // داخلي — لا فحص تلقائي؛ هذه النقطة هي الفحص (موثّق في التقرير).
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Post('recurring-reminders/check')
  checkRecurringReminders(@CurrentUser() u: AuthedUser) {
    return this.svc.checkRecurringReminders(u);
  }

  // ---- تنبيهات تجاوز الميزانية (منسق ميزانية الشركة — شريحة 8، 2026-12-08) ----
  // الحارس يفرض budget.view/manage على الخادم؛ المالك '*' يمر دائمًا.
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.view')
  @Get('budget-alerts')
  budgetAlerts(@CurrentUser() u: AuthedUser, @Query('month') month?: string) {
    return this.svc.listBudgetAlerts(u, month);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Post('budget-alerts/check')
  checkBudgetAlerts(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CheckBudgetAlertsDto,
  ) {
    return this.svc.checkBudgetAlerts(u, dto.month);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Patch('budget-alerts/:id/read')
  markBudgetAlertRead(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.markBudgetAlertRead(u, id);
  }
}

@Module({
  imports: [
    PushModule,
    TypeOrmModule.forFeature([
      Order,
      OrderItem,
      Booking,
      BookableResource,
      Product,
      RefundRequest,
      PaymentReceipt,
      SubscriptionPayment,
      AdPayment,
      AdCampaign,
      Vendor,
      Category,
      User,
      Courier,
      Delivery,
      AuditLog,
      AppConfig,
      PlatformCost,
      SubscriptionPlan,
      DeliveryCompany,
      DeliveryCompanyPayment,
      ExpenseCategory,
      Subscription,
      PlanPriceHistory,
      Settlement,
      Employee,
      ReceivableAlert,
      Notification,
      Budget,
      RecurringExpenseRule,
      RecurringExpenseGeneration,
      RecurringReminderAlert,
      BudgetAlert,
      RoleEntity,
      EmployeeCommissionRate,
      VendorTeamMember,
    ]),
  ],
  providers: [FinanceService],
  controllers: [FinanceController],
  exports: [FinanceService],
})
export class FinanceModule {}
