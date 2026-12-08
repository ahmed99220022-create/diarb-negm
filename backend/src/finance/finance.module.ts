// التقارير المالية (جولة إصلاح تدقيق الأدوار 2026-12-07، S1 / F7 / F8 / F11).
// المصدر الوحيد لإيرادات الواجهة — صفحة «التقارير المالية» للمالك
// و«تقاريري» للعميل/التاجر/المندوب كلها تقرأ من هنا، فلا يمكن أن
// يختلف عنوان الإيرادات عن جدول النشاطات بعد اليوم (F4/F5).
// النطاق يُفرض على الخادم (العقد FINANCE_API_CONTRACT.md):
// المالك كل شيء، والموظف يحتاج admin.reports، والتاجر أنشطته فقط،
// والعميل طلباته/حجوزاته فقط، والمندوب مهام توصيله فقط.
import {
  Module, Injectable, Controller, Get, Post, Patch, Delete, Body, Param, Query,
  UseGuards, NotFoundException, ForbiddenException, BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, Between, In, QueryFailedError } from 'typeorm';
import { IsString, IsNumber, Min, IsNotEmpty, Matches, IsOptional, IsUUID, MaxLength } from 'class-validator';
import {
  Order, OrderItem, Booking, BookableResource, Product, RefundRequest,
  PaymentReceipt, SubscriptionPayment, SubscriptionPaymentReceipt, Subscription,
  AdPayment, AdCampaign, Vendor,
  User, Courier, Delivery, AuditLog, AppConfig, PlatformCost, ExpenseCategory, Budget,
  BudgetAlert, Notification, RoleEntity, Employee,
} from '../entities';
import { JwtAuthGuard, CurrentUser, dayStr, dayStart, dayEnd } from '../common';
import type { AuthedUser } from '../common';
import { effectivePermissions, PermissionsGuard, RequirePermissions } from '../rbac';
import {
  effectiveCommissionPercentForModel, commissionAccrues,
  parseGlobalCommissionRate, GLOBAL_COMMISSION_RATE_KEY,
} from '../commission';
import {
  orderBucket, bookingBucket, orderMoney, bookingMoney, computeTotals, round2,
} from './finance-buckets';
import {
  DEFAULT_EXPENSE_CATEGORIES, UNCATEGORIZED_EXPENSE_NAME,
  expenseReportRange, groupExpensesByCategory,
} from './expenses';
import {
  isValidMonth, currentBudgetMonth, monthRangeOf,
  budgetComparison, budgetComparisonRow, mergeBudgetRows,
} from './budget-planning';
import {
  newlyCrossedLevels, budgetCategoryStatus, monthOfExpenseDate,
  budgetAlertTitleAr, budgetAlertBodyAr,
} from './budget-alerts';
import type { BudgetAlertLevel } from './budget-alerts';
import { PushService, PushModule } from '../push/push.module';
import type { FinanceBucket, LineMoney } from './finance-buckets';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** حالات الاسترداد المعتمدة — المال خرج فعلًا من ذمة النشاط
 *  (اعتماد ثم تسوية بالمحفظة أو نقدًا). */
const APPROVED_REFUND_STATUSES = ['approved', 'cash_pending_admin', 'settled_cash', 'settled_wallet'] as const;

/** أفعال الاعتماد في سجل التدقيق (من مفردات الكود الفعلية — انظر
 *  grep على action: في الوحدات): تأكيد/اعتماد/رفض إيصال أو استرداد
 *  أو طلب، منح دور أو صلاحية، تفعيل أو إيقاف، شروط إيراد، دفع نقدي
 *  مسجل. أي فعل آخر لموظف (صاحب customRoleId) يُعد اعتمادًا أيضًا
 *  لأنه تصرف إداري لا يصدر عن عميل أو تاجر بصفته. */
const APPROVAL_ACTION_RE = /(confirmed|approve|approved|rejected|assigned|granted|activated|suspended|terms_set|cash_paid|cash_payout|refunded|forced)/;

export class CreateCostDto {
  @IsString() @IsNotEmpty() @Matches(DATE_RE) date!: string;
  @IsString() @IsNotEmpty() label!: string;
  @IsNumber() @Min(0.01) amount!: number;
  // مصروفات الشركة: الفئة والإيصال اختياريان (تكاليف قديمة بلا فئة).
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsString() @MaxLength(2000) receiptUrl?: string;
}

// ---- مصروفات الشركة (Ahmed 2026-12-08 20:34) ----
export class CreateExpenseDto {
  @IsString() @IsNotEmpty() @Matches(DATE_RE) date!: string;
  @IsString() @IsNotEmpty() @MaxLength(300) label!: string;
  @IsNumber() @Min(0.01) amount!: number;
  @IsOptional() @IsUUID() categoryId?: string;
  @IsOptional() @IsString() @MaxLength(2000) receiptUrl?: string;
}

export class UpdateExpenseDto {
  @IsOptional() @IsString() @Matches(DATE_RE) date?: string;
  @IsOptional() @IsString() @MaxLength(300) label?: string;
  @IsOptional() @IsNumber() @Min(0.01) amount?: number;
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
  @IsString() @IsNotEmpty() @Matches(/^\d{4}-(0[1-9]|1[0-2])$/) month!: string;
  @IsNumber() @Min(0.01) amount!: number;
}

export class UpdateBudgetDto {
  @IsNumber() @Min(0.01) amount!: number;
}

export class CopyBudgetsDto {
  @IsString() @IsNotEmpty() @Matches(/^\d{4}-(0[1-9]|1[0-2])$/) fromMonth!: string;
  @IsString() @IsNotEmpty() @Matches(/^\d{4}-(0[1-9]|1[0-2])$/) toMonth!: string;
}

// ---- تنبيهات تجاوز الميزانية (منسق ميزانية الشركة — شريحة 8، 2026-12-08) ----
// الفحص اليدوي: الشهر الحالي افتراضيًا، أو شهر YYYY-MM صريح.
export class CheckBudgetAlertsDto {
  @IsOptional() @IsString() @Matches(/^\d{4}-(0[1-9]|1[0-2])$/) month?: string;
}

/** تسميات الحالات وطرق الدفع بالعربية — نفس ألفاظ الواجهة. */
const ORDER_STATUS_AR: Record<string, string> = {
  awaiting_payment_confirmation: 'بانتظار تأكيد الدفع', new: 'جديد',
  confirmed: 'مؤكد', preparing: 'قيد التجهيز', with_courier: 'مع المندوب',
  on_way: 'في الطريق', delivered: 'تم التوصيل', cancelled: 'ملغي',
};
const BOOKING_STATUS_AR: Record<string, string> = {
  awaiting_payment_confirmation: 'بانتظار تأكيد الدفع', confirmed: 'مؤكد',
  cancelled: 'ملغي', completed: 'مكتمل', no_show: 'لم يحضر',
};
const DELIVERY_STATUS_AR: Record<string, string> = {
  pending: 'بانتظار مندوب', accepted: 'قُبلت', picked_up: 'استُلمت',
  on_way: 'في الطريق', delivered: 'تم التوصيل', cancelled: 'ملغاة',
};
const PAYMENT_METHOD_AR: Record<string, string> = {
  cash_on_delivery: 'الدفع عند الاستلام', cash_on_site: 'نقدي في الموقع',
  vodafone_cash: 'فودافون كاش', etisalat_cash: 'اتصالات كاش',
  orange_cash: 'أورنج كاش', instapay: 'إنستاباي', bank_transfer: 'تحويل بنكي',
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
}

export interface ReportLine extends LineMoney {
  kind: 'order' | 'booking' | 'delivery' | 'subscription' | 'ad';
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
  paymentMethod: string;
  status: string;
  bucket: FinanceBucket;
  commissionRate: number;
  commissionModel: string | null;
}

@Injectable()
export class FinanceService {
  constructor(
    @InjectDataSource() private ds: DataSource,
    @InjectRepository(Order) private orders: Repository<Order>,
    @InjectRepository(OrderItem) private orderItems: Repository<OrderItem>,
    @InjectRepository(Booking) private bookings: Repository<Booking>,
    @InjectRepository(BookableResource) private resources: Repository<BookableResource>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(RefundRequest) private refunds: Repository<RefundRequest>,
    @InjectRepository(PaymentReceipt) private receipts: Repository<PaymentReceipt>,
    @InjectRepository(SubscriptionPayment) private subPayments: Repository<SubscriptionPayment>,
    @InjectRepository(AdPayment) private adPayments: Repository<AdPayment>,
    @InjectRepository(AdCampaign) private ads: Repository<AdCampaign>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Courier) private couriers: Repository<Courier>,
    @InjectRepository(Delivery) private deliveries: Repository<Delivery>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(PlatformCost) private costs: Repository<PlatformCost>,
    @InjectRepository(ExpenseCategory) private expenseCats: Repository<ExpenseCategory>,
    @InjectRepository(Budget) private budgets: Repository<Budget>,
    @InjectRepository(BudgetAlert) private alerts: Repository<BudgetAlert>,
    @InjectRepository(Notification) private notifications: Repository<Notification>,
    @InjectRepository(RoleEntity) private roleRows: Repository<RoleEntity>,
    @InjectRepository(Employee) private employees: Repository<Employee>,
    // تنبيهات الميزانية (شريحة 8 + قاعدة الإشعارات العامة Ahmed
    // 2026-12-08 22:26): كل تنبيه يوصل push + صف جرس — PushService
    // هنا لنفس الغرض (نمط commerce.notify()).
    private push: PushService,
  ) {}

  // ---- النطاق (يُفرض على الخادم — لا تثق بأي personId من العميل) ----
  private async resolveScope(user: AuthedUser): Promise<FinanceScope> {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser) throw new ForbiddenException('Unknown user');
    // المالك: كل شيء.
    if (dbUser.role === 'admin') {
      return { kind: 'all', vendorIds: null, customerId: null, courierId: null, isOwnerLike: true };
    }
    // الموظف: admin.reports فقط (المحاسب يملكها) — وإلا 403.
    const eff = await effectivePermissions(this.ds, user);
    if (eff.permissions.includes('*') || eff.permissions.includes('admin.reports')) {
      return { kind: 'all', vendorIds: null, customerId: null, courierId: null, isOwnerLike: true };
    }
    // التاجر: أنشطته هو فقط (أي حالة — حتى الموقوف يرى تقاريره).
    const mine = await this.vendors.find({ where: { ownerId: user.id } });
    if (mine.length) {
      return {
        kind: 'vendor', vendorIds: mine.map((v) => v.id),
        customerId: null, courierId: null, isOwnerLike: false,
      };
    }
    // المندوب المعتمد: مهام توصيله فقط.
    const courier = await this.couriers.findOne({
      where: { userId: user.id, status: 'approved' },
    });
    if (courier) {
      return {
        kind: 'courier', vendorIds: null, customerId: null,
        courierId: courier.id, isOwnerLike: false,
      };
    }
    // ما عدا ذلك: عميل — طلباته وحجوزاته فقط.
    return {
      kind: 'customer', vendorIds: null, customerId: user.id,
      courierId: null, isOwnerLike: false,
    };
  }

  /** النسبة العامة للعمولة (نفس منطق admin.globalCommissionPercent:
   *  المفتاح الأساسي global_commission_rate، والقديم commission_global
   *  احتياطي؛ الغائب/الفاسد → 10%). */
  private async globalCommissionPercent(): Promise<number> {
    const row = await this.config.findOne({ where: { key: GLOBAL_COMMISSION_RATE_KEY } })
      ?? await this.config.findOne({ where: { key: 'commission_global' } });
    return parseGlobalCommissionRate(row?.value);
  }

  private parseRange(q: { from?: string; to?: string }): { from: string | null; to: string | null; start: Date | null; end: Date | null } {
    const from = q.from && DATE_RE.test(q.from) ? q.from : null;
    const to = q.to && DATE_RE.test(q.to) ? q.to : null;
    if ((q.from && !from) || (q.to && !to)) {
      throw new BadRequestException('from/to must be YYYY-MM-DD');
    }
    if (from && to && from > to) throw new BadRequestException('from must be <= to');
    return {
      from, to,
      start: from ? dayStart(from) : null,
      end: to ? dayEnd(to) : null,
    };
  }

  private between(start: Date | null, end: Date | null): { start: Date; end: Date } | null {
    if (!start && !end) return null;
    return {
      start: start ?? new Date(0),
      end: end ?? new Date(8640000000000000),
    };
  }

  /** يُكمل خريطة النشاطات/الشروط لأي نشاط ظهر في البيانات المحملة
   *  ولم يكن في vendorRows (نطاق العميل مثلًا) — قبل بناء السطور،
   *  لأن العمولة تُحسب من الشروط أثناء البناء. */
  private async ensureVendorTerms(
    vendorIds: (string | null | undefined)[],
    vendorById: Map<string, Vendor>,
    vendorTerms: Map<string, { rate: number; model: string; accrues: boolean; reason: string }>,
    globalPct: number,
  ): Promise<void> {
    const missing = [...new Set(vendorIds.filter((x): x is string => !!x && !vendorById.has(x)))];
    if (!missing.length) return;
    const extra = await this.vendors.find({ where: missing.map((id) => ({ id })) });
    for (const v of extra) {
      vendorById.set(v.id, v);
      const rate = effectiveCommissionPercentForModel(
        v.revenueModel ?? 'subscription', Number(v.commissionPercent ?? 0),
        v.commissionExplicit, globalPct,
      );
      vendorTerms.set(v.id, {
        rate,
        model: v.revenueModel ?? 'subscription',
        accrues: commissionAccrues(v.revenueModel ?? 'subscription'),
        reason: commissionAccrues(v.revenueModel ?? 'subscription')
          ? `عمولة ${rate}% على الطلبات الأونلاين المباعة`
          : 'اشتراك فقط — لا عمولة',
      });
    }
  }

  /** مبالغ الاسترداد المعتمدة لكل طلب/حجز (مجموع — وإن كان الطبيعي طلبًا واحدًا).
   *  PERF — نطاق التاريخ يُدفع إلى قاعدة البيانات (COALESCE(reviewedAt,
   *  createdAt)) بدل تحميل كل الاستردادات المعتمدة وتصفيتها في JS. */
  private async approvedRefundMap(scope: FinanceScope, range: { start: Date | null; end: Date | null }): Promise<Map<string, number>> {
    const qb = this.refunds.createQueryBuilder('r')
      .where('r.status IN (:...st)', { st: [...APPROVED_REFUND_STATUSES] });
    if (range.start) qb.andWhere('COALESCE(r."reviewedAt", r."createdAt") >= :start', { start: range.start });
    if (range.end) qb.andWhere('COALESCE(r."reviewedAt", r."createdAt") <= :end', { end: range.end });
    const rows = await qb.getMany();
    const out = new Map<string, number>();
    for (const r of rows) {
      if (scope.kind === 'vendor' && scope.vendorIds && !scope.vendorIds.includes(r.vendorId)) continue;
      // customerId null = «كل العملاء» (فلتر personType للمالك بلا
      // personId) — لا يُصفّى أحد حينها.
      if (scope.kind === 'customer' && scope.customerId && r.userId !== scope.customerId) continue;
      if (scope.kind === 'courier') continue;
      // تاريخ الاسترداد = وقت الاعتماد، وإلا وقت الإنشاء.
      const at = r.reviewedAt ?? r.createdAt;
      if (range.start && at < range.start) continue;
      if (range.end && at > range.end) continue;
      const key = r.kind === 'order' ? `o:${r.orderId}` : `b:${r.bookingId}`;
      out.set(key, round2((out.get(key) ?? 0) + Number(r.amount ?? 0)));
    }
    return out;
  }

  // ---- GET /finance/report ----
  // التقرير المالي الشامل (S1): سطور مباعة/معلّقة/مستردة بتفصيل كل سطر + إجماليات الفترة + الربح؛ النطاق يُفرض من الخادم (المالك الكل، والتاجر/العميل/المندوب بياناته فقط).
  async report(user: AuthedUser, q: { from?: string; to?: string; personType?: string; personId?: string }) {
    const scope = await this.resolveScope(user);
    const range = this.parseRange(q);
    const between = this.between(range.start, range.end);

    // فلتر الشخص الذي يطلبه المالك (أو يرفضه لغير المالك).
    let person: { type: 'vendor' | 'customer'; id: string; name: string } | null = null;
    if (q.personId || q.personType) {
      if (scope.kind === 'customer' || scope.kind === 'courier') {
        // العميل/المندوب: personType/personId تُتجاهل — نطاقه هو نفسه.
      } else if (scope.kind === 'vendor') {
        if (q.personType === 'customer') throw new ForbiddenException('A vendor cannot view a customer report');
        if (q.personId && !scope.vendorIds!.includes(q.personId)) {
          throw new ForbiddenException('Not one of your vendors');
        }
        if (q.personId) {
          const v = await this.vendors.findOne({ where: { id: q.personId } });
          if (!v) throw new NotFoundException('Vendor not found');
          person = { type: 'vendor', id: v.id, name: v.nameAr };
          scope.vendorIds = [v.id];
        }
      } else {
        // المالك/الموظف: شخص واحد أو كل الأشخاص من ذلك النوع.
        if (q.personId) {
          if (q.personType !== 'vendor' && q.personType !== 'customer') {
            throw new BadRequestException('personType must be vendor or customer');
          }
          if (!UUID_RE.test(q.personId)) throw new NotFoundException('Person not found');
          if (q.personType === 'vendor') {
            const v = await this.vendors.findOne({ where: { id: q.personId } });
            if (!v) throw new NotFoundException('Vendor not found');
            person = { type: 'vendor', id: v.id, name: v.nameAr };
            scope.vendorIds = [v.id];
          } else {
            const u = await this.users.findOne({ where: { id: q.personId } });
            if (!u) throw new NotFoundException('Customer not found');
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
    const vendorRows = scope.vendorIds
      ? await this.vendors.find({ where: scope.vendorIds.map((id) => ({ id })) })
      : scope.isOwnerLike
        ? await this.vendors.find()
        : [];
    const vendorById = new Map(vendorRows.map((v) => [v.id, v]));
    const vendorTerms = new Map(vendorRows.map((v) => {
      const rate = effectiveCommissionPercentForModel(
        v.revenueModel ?? 'subscription', Number(v.commissionPercent ?? 0),
        v.commissionExplicit, globalPct,
      );
      return [v.id, {
        rate, model: v.revenueModel ?? 'subscription',
        accrues: commissionAccrues(v.revenueModel ?? 'subscription'),
        reason: commissionAccrues(v.revenueModel ?? 'subscription')
          ? `عمولة ${rate}% على الطلبات الأونلاين المباعة`
          : 'اشتراك فقط — لا عمولة',
      }];
    }));

    const lines: ReportLine[] = [];

    // ---- الطلبات (ليست للمندوب — المندوب يرى مهام التوصيل فقط) ----
    // PERF — orderList/itemsByOrder مرفوعتان خارج الكتلة حتى يعيد
    // byProduct استخدامها بدل إعادة تحميل الطلبات المباعة وعناصرها.
    let orderList: Order[] = [];
    let itemsByOrder = new Map<string, OrderItem[]>();
    if (scope.kind !== 'courier') {
      const orderWhere: Record<string, unknown>[] = [];
      const createdAt = between ? Between(between.start, between.end) : undefined;
      if (scope.vendorIds) {
        for (const id of scope.vendorIds) orderWhere.push({ vendorId: id, ...(createdAt ? { createdAt } : {}) });
      } else if (scope.kind === 'customer' && scope.customerId) {
        orderWhere.push({ userId: scope.customerId, ...(createdAt ? { createdAt } : {}) });
      } else if (createdAt) {
        orderWhere.push({ createdAt });
      }
      // personType=customer للمالك بلا personId: كل العملاء = بلا قيد إضافي.
      orderList = orderWhere.length
        ? await this.orders.find({ where: orderWhere as never, order: { createdAt: 'DESC' } })
        : await this.orders.find({ order: { createdAt: 'DESC' } });
      const orderIds = orderList.map((o) => o.id);
      const items = orderIds.length
        ? await this.orderItems.find({ where: orderIds.map((id) => ({ orderId: id })) })
        : [];
      // شروط أنشطة هذه الطلبات قبل بناء السطور (العمولة تُحسب منها).
      await this.ensureVendorTerms(orderList.map((o) => o.vendorId), vendorById, vendorTerms, globalPct);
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
        const terms = vendorById.has(o.vendorId)
          ? vendorTerms.get(o.vendorId)!
          : {
              rate: effectiveCommissionPercentForModel('subscription', 0, false, globalPct),
              model: 'subscription', accrues: false, reason: 'اشتراك فقط — لا عمولة',
            };
        const refunded = refunds.get(`o:${o.id}`) ?? 0;
        const money = orderMoney({
          status: o.status, paymentMethod: o.paymentMethod ?? null,
          paymentStatus: o.paymentStatus, total: Number(o.total),
          subtotal: Number(o.subtotal),
          cashOnDeliveryFee: Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0),
          approvedRefundAmount: refunded,
          commissionRate: terms.rate, commissionAccrues: terms.accrues,
        });
        const cu = userById.get(o.userId);
        lines.push({
          ...money,
          kind: 'order', no: o.orderNumber,
          date: dayStr(o.createdAt) ?? '', time: timeStr(o.createdAt),
          item: its.length ? its.map((i) => i.nameSnapshot).join('، ') : 'طلب',
          vendorId: o.vendorId, vendorName: vendorById.get(o.vendorId)?.nameAr ?? null,
          customerId: o.userId, customerName: cu?.fullName ?? null,
          customerPhone: cu?.phone ?? null,
          quantity: its.reduce((s, i) => s + Number(i.quantity ?? 0), 0),
          amount: round2(Number(o.total) + Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0)),
          itemsAmount: round2(Number(o.subtotal)),
          deliveryFee: round2(Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0)),
          paymentMethod: PAYMENT_METHOD_AR[o.paymentMethod ?? ''] ?? (o.paymentMethod ?? ''),
          status: ORDER_STATUS_AR[o.status] ?? o.status,
          bucket: orderBucket(o.status, refunded),
          commissionRate: terms.rate, commissionModel: terms.model,
        });
      }
    }

    // ---- الحجوزات (ليست للمندوب) ----
    if (scope.kind !== 'courier') {
      const bookingWhere: Record<string, unknown>[] = [];
      const createdAt = between ? Between(between.start, between.end) : undefined;
      if (scope.vendorIds) {
        // الحجز يعرف نشاطه مباشرة أو عبر المورد.
        const resList = await this.resources.find({ where: scope.vendorIds.map((id) => ({ vendorId: id })) });
        const resIds = new Set(resList.map((r) => r.id));
        const direct = await this.bookings.find({
          where: scope.vendorIds.map((id) => ({ vendorId: id, ...(createdAt ? { createdAt } : {}) })),
          order: { createdAt: 'DESC' },
        });
        const viaRes = resIds.size
          ? await this.bookings.find({
              where: [...resIds].map((id) => ({ resourceId: id, ...(createdAt ? { createdAt } : {}) })),
              order: { createdAt: 'DESC' },
            })
          : [];
        var bookingList = [...direct, ...viaRes.filter((b) => !direct.some((d) => d.id === b.id))];
      } else if (scope.kind === 'customer' && scope.customerId) {
        var bookingList = await this.bookings.find({
          where: { userId: scope.customerId, ...(createdAt ? { createdAt } : {}) },
          order: { createdAt: 'DESC' },
        });
      } else {
        var bookingList = await this.bookings.find({
          where: createdAt ? { createdAt } : {},
          order: { createdAt: 'DESC' },
        });
      }
      const resIds2 = [...new Set(bookingList.map((b) => b.resourceId).filter((x): x is string => !!x))];
      const resRows = resIds2.length
        ? await this.resources.find({ where: resIds2.map((id) => ({ id })) })
        : [];
      const resById = new Map(resRows.map((r) => [r.id, r]));
      const prodIds = [...new Set(bookingList.map((b) => b.productId).filter((x): x is string => !!x))];
      const prodRows = prodIds.length
        ? await this.products.find({ where: prodIds.map((id) => ({ id })) })
        : [];
      const prodById = new Map(prodRows.map((p) => [p.id, p]));
      // شروط أنشطة هذه الحجوزات قبل بناء السطور.
      await this.ensureVendorTerms(
        bookingList.map((b) => b.vendorId ?? (b.resourceId ? resById.get(b.resourceId)?.vendorId : null)),
        vendorById, vendorTerms, globalPct,
      );
      const bUserIds = [...new Set(bookingList.map((b) => b.userId))];
      const bUsers = bUserIds.length
        ? await this.users.find({ where: bUserIds.map((id) => ({ id })) })
        : [];
      const bUserById = new Map(bUsers.map((u) => [u.id, u]));
      for (const b of bookingList) {
        const r = b.resourceId ? resById.get(b.resourceId) : undefined;
        const p = b.productId ? prodById.get(b.productId) : undefined;
        const vId = b.vendorId ?? r?.vendorId ?? null;
        const refunded = refunds.get(`b:${b.id}`) ?? 0;
        const money = bookingMoney({
          status: b.status, paymentStatus: b.paymentStatus,
          totalPrice: Number(b.totalPrice), paidAmount: Number(b.paidAmount ?? 0),
          approvedRefundAmount: refunded,
        });
        const cu = bUserById.get(b.userId);
        lines.push({
          ...money,
          kind: 'booking', no: b.bookingNumber,
          date: dayStr(b.createdAt) ?? '', time: timeStr(b.createdAt),
          item: r?.nameAr ?? p?.nameAr ?? 'حجز',
          vendorId: vId, vendorName: vId ? vendorById.get(vId)?.nameAr ?? null : null,
          customerId: b.userId, customerName: cu?.fullName ?? null,
          customerPhone: cu?.phone ?? null,
          quantity: Number(b.hoursCount ?? 1),
          amount: round2(Number(b.totalPrice)),
          itemsAmount: round2(Number(b.totalPrice)),
          deliveryFee: 0,
          paymentMethod: PAYMENT_METHOD_AR[b.paymentMethod ?? ''] ?? (b.paymentMethod ?? ''),
          status: BOOKING_STATUS_AR[b.status] ?? b.status,
          bucket: bookingBucket(b.status, refunded),
          commissionRate: 0, commissionModel: 'subscription',
        });
      }
    }

    // ---- الاشتراكات المؤكدة (F11 — مال التاجر للمنصة؛ ليست للعميل/المندوب) ----
    let subscriptionTotal = 0;
    if (scope.kind === 'all' || scope.kind === 'vendor') {
      const spWhere: Record<string, unknown>[] = [];
      const paidAt = between ? Between(between.start, between.end) : undefined;
      if (scope.vendorIds) {
        for (const id of scope.vendorIds) spWhere.push({ vendorId: id, ...(paidAt ? { paidAt } : {}) });
      } else if (paidAt) {
        spWhere.push({ paidAt });
      }
      const spList = spWhere.length
        ? await this.subPayments.find({ where: spWhere as never, order: { paidAt: 'DESC' } })
        : await this.subPayments.find({ order: { paidAt: 'DESC' } });
      for (const sp of spList) {
        // الإجمالي يحسب الاشتراكات فقط — عمولة مسددة للمالك سطر
        // مستقل بذاته ولا تدخل في بند «الاشتراكات».
        if (sp.kind === 'subscription') {
          subscriptionTotal = round2(subscriptionTotal + Number(sp.amount));
        }
        lines.push({
          paid: 0, supplied: 0, hold: 0, refunded: 0, commission: 0,
          gross: round2(Number(sp.amount)),
          kind: 'subscription', no: `SUB-${sp.id.slice(0, 8)}`,
          date: dayStr(sp.paidAt) ?? '', time: timeStr(sp.paidAt),
          item: `اشتراك شهري — ${vendorById.get(sp.vendorId)?.nameAr ?? 'نشاط'}`,
          vendorId: sp.vendorId, vendorName: vendorById.get(sp.vendorId)?.nameAr ?? null,
          customerId: null, customerName: null, customerPhone: null,
          quantity: 1, amount: round2(Number(sp.amount)),
          itemsAmount: round2(Number(sp.amount)), deliveryFee: 0,
          paymentMethod: sp.method ? (PAYMENT_METHOD_AR[sp.method] ?? sp.method) : '',
          status: sp.kind === 'commission' ? 'عمولة مسددة' : 'مدفوع',
          bucket: 'sold', commissionRate: 0, commissionModel: null,
        });
      }
    }

    // ---- الإعلانات المدفوعة المؤكدة (F11) ----
    let adRevenueTotal = 0;
    if (scope.kind === 'all' || scope.kind === 'vendor') {
      const adWhere: Record<string, unknown>[] = [];
      const paidAt = between ? Between(between.start, between.end) : undefined;
      if (scope.vendorIds) {
        for (const id of scope.vendorIds) adWhere.push({ vendorId: id, ...(paidAt ? { paidAt } : {}) });
      } else if (paidAt) {
        adWhere.push({ paidAt });
      }
      const adList = adWhere.length
        ? await this.adPayments.find({ where: adWhere as never, order: { paidAt: 'DESC' } })
        : await this.adPayments.find({ order: { paidAt: 'DESC' } });
      const campIds = [...new Set(adList.map((a) => a.adId).filter((x): x is string => !!x))];
      const camps = campIds.length
        ? await this.ads.find({ where: campIds.map((id) => ({ id })) })
        : [];
      const campById = new Map(camps.map((c) => [c.id, c]));
      for (const ap of adList) {
        adRevenueTotal = round2(adRevenueTotal + Number(ap.amount));
        const camp = ap.adId ? campById.get(ap.adId) : undefined;
        lines.push({
          paid: 0, supplied: 0, hold: 0, refunded: 0, commission: 0,
          gross: round2(Number(ap.amount)),
          kind: 'ad', no: `AD-${ap.id.slice(0, 8)}`,
          date: dayStr(ap.paidAt) ?? '', time: timeStr(ap.paidAt),
          item: camp?.titleAr ?? 'إعلان مدفوع',
          vendorId: ap.vendorId, vendorName: vendorById.get(ap.vendorId)?.nameAr ?? null,
          customerId: null, customerName: null, customerPhone: null,
          quantity: 1, amount: round2(Number(ap.amount)),
          itemsAmount: round2(Number(ap.amount)), deliveryFee: 0,
          paymentMethod: '', status: 'مدفوع',
          bucket: 'sold', commissionRate: 0, commissionModel: null,
        });
      }
    }

    // ---- مهام التوصيل (المندوب فقط — سطور أجرته) ----
    if (scope.kind === 'courier' && scope.courierId) {
      const dList = await this.deliveries.find({
        where: {
          courierId: scope.courierId,
          ...(between ? { createdAt: Between(between.start, between.end) } : {}),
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
      const dVendorIds = [...new Set(dOrders.map((o) => o.vendorId))];
      const dVendors = dVendorIds.length
        ? await this.vendors.find({ where: dVendorIds.map((id) => ({ id })) })
        : [];
      const dVendorById = new Map(dVendors.map((v) => [v.id, v]));
      for (const d of dList) {
        const o = dOrderById.get(d.orderId);
        // F17 — عرض الأجرة: المخزن صفرًا يُعرض بأجرة الطلب (15 داخل
        // المدينة) بدل تعديل الصف المخزن — انظر enrichDelivery.
        const storedFee = Number(d.fee ?? 0);
        const orderFee = o ? Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0) : 0;
        const fee = storedFee > 0 ? storedFee : orderFee;
        const delivered = d.status === 'delivered';
        const bucket: FinanceBucket = delivered ? 'sold' : d.status === 'cancelled' ? 'cancelled' : 'pending';
        const cu = o ? dUserById.get(o.userId) : undefined;
        lines.push({
          paid: delivered ? fee : 0, supplied: 0,
          hold: delivered || d.status === 'cancelled' ? 0 : fee,
          refunded: 0, commission: 0, gross: fee,
          kind: 'delivery', no: o?.orderNumber ?? d.id.slice(0, 8),
          date: dayStr(d.createdAt) ?? '', time: timeStr(d.createdAt),
          item: `توصيل — ${o ? dVendorById.get(o.vendorId)?.nameAr ?? 'طلب' : 'طلب'}`,
          vendorId: o?.vendorId ?? null,
          vendorName: o ? dVendorById.get(o.vendorId)?.nameAr ?? null : null,
          customerId: o?.userId ?? null, customerName: cu?.fullName ?? null,
          customerPhone: cu?.phone ?? null,
          quantity: 1, amount: fee, itemsAmount: 0, deliveryFee: fee,
          paymentMethod: 'نقدي', status: DELIVERY_STATUS_AR[d.status] ?? d.status,
          bucket, commissionRate: 0, commissionModel: null,
        });
      }
    }

    // ---- أسماء الأنشطة للسطور: أي نشاط ظهر في سطور الاشتراكات/
    // الإعلانات ولم يكن في vendorRows يُحمل هنا (أسماء فقط)،
    // وتُملأ vendorName الناقصة في السطور.
    await this.ensureVendorTerms(
      lines.map((l) => l.vendorId), vendorById, vendorTerms, globalPct,
    );
    for (const l of lines) {
      if (!l.vendorName && l.vendorId) {
        l.vendorName = vendorById.get(l.vendorId)?.nameAr ?? null;
      }
    }

    // ---- التكاليف (المالك/الموظف فقط — لا تُعرض لغيرهما) ----
    // PERF — نطاق التاريخ يُدفع إلى قاعدة البيانات بدل تحميل كل الصفوف.
    let costsTotal = 0;
    // تفصيلة التكاليف حسب فئة المصروف (مصروفات الشركة 2026-12-08):
    // الافتراضي أنها تدخل بند «التكاليف» نفسه — التفصيلة عرض فقط،
    // ومعادلة الربح كما هي (أحمد يقدر يغيّر الافتراضي ده لاحقًا).
    let costsByCategory: { categoryId: string | null; categoryName: string; count: number; total: number }[] = [];
    if (scope.isOwnerLike) {
      const costQb = this.costs.createQueryBuilder('c');
      if (range.from) costQb.andWhere('c.date >= :from', { from: range.from });
      if (range.to) costQb.andWhere('c.date <= :to', { to: range.to });
      const costRows = await costQb.getMany();
      for (const c of costRows) {
        costsTotal = round2(costsTotal + Number(c.amount));
      }
      const catNames = new Map((await this.expenseCats.find()).map((c) => [c.id, c.name]));
      costsByCategory = groupExpensesByCategory(costRows.map((c) => ({
        categoryId: c.categoryId ?? null,
        categoryName: c.categoryId ? catNames.get(c.categoryId) ?? null : null,
        amount: Number(c.amount),
      }))).byCategory;
    }

    // ترتيب السطور: الأحدث أولًا (بالتاريخ ثم الوقت).
    lines.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));

    const totals = computeTotals({
      lines, buckets: lines.map((l) => l.bucket),
      subscription: subscriptionTotal, adRevenue: adRevenueTotal, costs: costsTotal,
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
      id: string | null; name: string; count: number; paid: number; supplied: number;
      hold: number; refunded: number; commission: number; gross: number;
      subscription: number; adRevenue: number;
      commissionRate: number; commissionModel: string; commissionReason: string;
    };
    const newByVendorRow = (id: string | null, name: string, rate: number, model: string, reason: string): ByVendorRow => ({
      id, name, count: 0, paid: 0, supplied: 0, hold: 0,
      refunded: 0, commission: 0, gross: 0, subscription: 0, adRevenue: 0,
      commissionRate: rate, commissionModel: model, commissionReason: reason,
    });
    const byVendorMap = new Map<string, ByVendorRow>();
    for (const v of vendorRows) {
      const t = vendorTerms.get(v.id)!;
      byVendorMap.set(v.id, newByVendorRow(v.id, v.nameAr, t.rate, t.model, t.reason));
    }
    const unattributedVendor = newByVendorRow(null, 'بلا نشاط محدد', 0, 'subscription', 'سطر بلا نشاط قابل للحل — لا عمولة');
    const addToByVendorRow = (row: ByVendorRow, l: ReportLine) => {
      row.count += 1;
      row.paid = round2(row.paid + l.paid);
      row.supplied = round2(row.supplied + l.supplied);
      row.hold = round2(row.hold + l.hold);
      row.refunded = round2(row.refunded + l.refunded);
      row.commission = round2(row.commission + l.commission);
      row.gross = round2(row.gross + l.gross);
      if (l.kind === 'subscription') row.subscription = round2(row.subscription + l.gross);
      if (l.kind === 'ad') row.adRevenue = round2(row.adRevenue + l.gross);
    };
    for (const l of lines) {
      if (!l.vendorId) { addToByVendorRow(unattributedVendor, l); continue; }
      let row = byVendorMap.get(l.vendorId);
      if (!row) {
        // نطاق العميل/المندوب: النشاط ظهر في سطوره فقط (ليس في
        // vendorRows) — يُنشأ صفه من شروطه المحملة أعلاه.
        const t = vendorTerms.get(l.vendorId);
        const v = vendorById.get(l.vendorId);
        if (!t || !v) { addToByVendorRow(unattributedVendor, l); continue; }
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
    const byCustomerMap = new Map<string, {
      id: string | null; name: string | null; phone: string | null; count: number;
      paid: number; supplied: number; hold: number; refunded: number; gross: number;
    }>();
    const unattributedCustomer = {
      id: null as string | null, name: 'بلا عميل محدد', phone: null as string | null,
      count: 0, paid: 0, supplied: 0, hold: 0, refunded: 0, gross: 0,
    };
    for (const l of lines) {
      if (!l.customerId) {
        unattributedCustomer.count += 1;
        unattributedCustomer.paid = round2(unattributedCustomer.paid + l.paid);
        unattributedCustomer.supplied = round2(unattributedCustomer.supplied + l.supplied);
        unattributedCustomer.hold = round2(unattributedCustomer.hold + l.hold);
        unattributedCustomer.refunded = round2(unattributedCustomer.refunded + l.refunded);
        unattributedCustomer.gross = round2(unattributedCustomer.gross + l.gross);
        continue;
      }
      const row = byCustomerMap.get(l.customerId) ?? {
        id: l.customerId, name: l.customerName, phone: l.customerPhone,
        count: 0, paid: 0, supplied: 0, hold: 0, refunded: 0, gross: 0,
      };
      row.count += 1;
      row.paid = round2(row.paid + l.paid);
      row.supplied = round2(row.supplied + l.supplied);
      row.hold = round2(row.hold + l.hold);
      row.refunded = round2(row.refunded + l.refunded);
      row.gross = round2(row.gross + l.gross);
      byCustomerMap.set(l.customerId, row);
    }
    const byCustomer = [...byCustomerMap.values()];
    if (unattributedCustomer.count > 0) byCustomer.push(unattributedCustomer);

    // ---- byProduct: المباع من كل منتج (F9 — مصدر خادمي لأرقام
    // «متابعة المبيعات» بدل العدّاد المحلي p.orders في الواجهة) ----
    const byProductMap = new Map<string, {
      id: string; name: string; vendorName: string | null; sold: number; amount: number;
    }>();
    if (scope.kind !== 'courier') {
      const soldOrderNos = new Set(
        lines.filter((l) => l.kind === 'order' && l.bucket === 'sold').map((l) => l.no),
      );
      if (soldOrderNos.size) {
        // PERF — إعادة استخدام الطلبات وعناصرها المحمّلة أعلاه بدل
        // إعادة تحميلها من قاعدة البيانات برقم الطلب.
        const orderByNo = new Map(orderList.map((o) => [o.orderNumber, o]));
        const soldOrders = [...soldOrderNos]
          .map((no) => orderByNo.get(no))
          .filter((o): o is Order => !!o);
        const soldItems = soldOrders.flatMap((o) => itemsByOrder.get(o.id) ?? []);
        const orderById = new Map(soldOrders.map((o) => [o.id, o]));
        for (const it of soldItems) {
          const o = orderById.get(it.orderId);
          const row = byProductMap.get(it.productId) ?? {
            id: it.productId, name: it.nameSnapshot,
            vendorName: o ? vendorById.get(o.vendorId)?.nameAr ?? null : null,
            sold: 0, amount: 0,
          };
          row.sold += Number(it.quantity ?? 0);
          row.amount = round2(row.amount + Number(it.total ?? 0));
          byProductMap.set(it.productId, row);
        }
      }
    }
    const byProduct = [...byProductMap.values()].sort((a, b) => b.sold - a.sold);

    // ---- daily: صف لكل يوم في الفترة (حدود القاهرة) ----
    const dailyMap = new Map<string, { date: string; count: number; paid: number; supplied: number; hold: number; refunded: number }>();
    const ensureDay = (date: string) => {
      if (!dailyMap.has(date)) {
        dailyMap.set(date, { date, count: 0, paid: 0, supplied: 0, hold: 0, refunded: 0 });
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
      row.supplied = round2(row.supplied + l.supplied);
      row.hold = round2(row.hold + l.hold);
      row.refunded = round2(row.refunded + l.refunded);
    }
    const daily = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));

    const approvals = await this.listApprovalsInternal(user, {
      from: range.from ?? undefined, to: range.to ?? undefined, scope,
    });

    // Fix round 2 (D9b) — إثبات المطابقة في الرد نفسه: كل جدول
    // مجموعُه يساوي العنوان، وأي باقٍ غير منسوب يظهر صراحةً لا
    // صامتًا. الواجهة تعرض هذه الأرقام تحت الإجماليات.
    const reconciliation = {
      lines: totals.count,
      byVendor: byVendor.reduce((s, r) => s + r.count, 0),
      byCustomer: byCustomer.reduce((s, r) => s + r.count, 0),
      daily: daily.reduce((s, r) => s + r.count, 0),
      unattributedVendor: unattributedVendor.count,
      unattributedCustomer: unattributedCustomer.count,
      gross: totals.gross,
      byVendorGross: round2(byVendor.reduce((s, r) => s + r.gross, 0)),
    };
    return {
      from: range.from, to: range.to,
      scope: scope.kind === 'all' ? 'all' : scope.kind,
      person,
      lines, totals, byVendor, byCustomer, byProduct, daily, approvals,
      reconciliation,
      costsByCategory,
    };
  }

  // ---- GET /finance/ledger (F7 — دفتر مشتق، لا جدول منفصل) ----
  async ledger(user: AuthedUser, q: { from?: string; to?: string }) {
    const scope = await this.resolveScope(user);
    const range = this.parseRange(q);
    const between = this.between(range.start, range.end);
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
      id: string; vendorId: string | null;
      date: string; time: string; kind: 'receipt' | 'subscription' | 'ad' | 'refund' | 'cost' | 'order';
      label: string; amount: number; direction: 'in' | 'out'; ref: string | null; actorName: string | null;
      // S4 — the confirmed receipt's reference number + payment
      // method as structured fields (the label already carried the
      // number as text; the owner/vendor reports read these).
      receiptNumber?: string | null; method?: string | null;
      // مصروفات الشركة — فئة التكلفة (لصفوف kind 'cost' فقط).
      category?: string | null;
    };
    const rows: Row[] = [];
    const push = (r: Row) => rows.push(r);

    // الإيصالات المؤكدة (مال دخل فعلًا — الإيصال المقدَّم وحده لا يدخل).
    const receiptWhere: Record<string, unknown>[] = [];
    if (scope.vendorIds) {
      for (const id of scope.vendorIds) receiptWhere.push({ vendorId: id, status: 'confirmed' });
    } else if (scope.kind === 'customer' && scope.customerId) {
      receiptWhere.push({ userId: scope.customerId, status: 'confirmed' });
    } else if (scope.kind !== 'courier') {
      receiptWhere.push({ status: 'confirmed' });
    }
    if (scope.kind !== 'courier' && receiptWhere.length) {
      const list = await this.receipts.find({ where: receiptWhere as never, order: { confirmedAt: 'DESC' } });
      const oIds = [...new Set(list.filter((r) => r.orderId).map((r) => r.orderId!))];
      const bIds = [...new Set(list.filter((r) => r.bookingId).map((r) => r.bookingId!))];
      const oRows = oIds.length ? await this.orders.find({ where: oIds.map((id) => ({ id })) }) : [];
      const bRows = bIds.length ? await this.bookings.find({ where: bIds.map((id) => ({ id })) }) : [];
      const oById = new Map(oRows.map((o) => [o.id, o]));
      const bById = new Map(bRows.map((b) => [b.id, b]));
      const confirmerIds = [...new Set(list.map((r) => r.confirmedBy).filter((x): x is string => !!x))];
      const confirmers = confirmerIds.length
        ? await this.users.find({ where: confirmerIds.map((id) => ({ id })) })
        : [];
      const confirmerById = new Map(confirmers.map((u) => [u.id, u]));
      for (const r of list) {
        const at = r.confirmedAt ?? r.createdAt;
        if (!inRange(at)) continue;
        const o = r.orderId ? oById.get(r.orderId) : undefined;
        const b = r.bookingId ? bById.get(r.bookingId) : undefined;
        const ref = o?.orderNumber ?? b?.bookingNumber ?? null;
        push({
          id: r.id, vendorId: o?.vendorId ?? b?.vendorId ?? r.vendorId ?? null,
          date: dayStr(at) ?? '', time: timeStr(at), kind: 'receipt',
          label: `إيصال مؤكد ${r.receiptNumber ?? 'بدون رقم'} — ${ref ?? ''}`,
          amount: round2(Number(r.amount)), direction: 'in', ref,
          actorName: r.confirmedBy ? confirmerById.get(r.confirmedBy)?.fullName ?? null : null,
          receiptNumber: r.receiptNumber ?? null, method: r.method,
        });
      }
    }

    // اشتراكات مسددة + عمولات مسددة للمالك (كل صف في subscription_payments مؤكد بطبيعته).
    if (scope.kind === 'all' || scope.kind === 'vendor') {
      const spWhere: Record<string, unknown>[] = [];
      if (scope.vendorIds) {
        for (const id of scope.vendorIds) spWhere.push({ vendorId: id });
      }
      const spList = spWhere.length
        ? await this.subPayments.find({ where: spWhere as never, order: { paidAt: 'DESC' } })
        : await this.subPayments.find({ order: { paidAt: 'DESC' } });
      const vIds = [...new Set(spList.map((s) => s.vendorId))];
      const vRows = vIds.length ? await this.vendors.find({ where: vIds.map((id) => ({ id })) }) : [];
      const vById = new Map(vRows.map((v) => [v.id, v]));
      for (const sp of spList) {
        if (!inRange(sp.paidAt)) continue;
        push({
          id: sp.id, vendorId: sp.vendorId,
          date: dayStr(sp.paidAt) ?? '', time: timeStr(sp.paidAt),
          kind: 'subscription',
          label: sp.kind === 'commission'
            ? `عمولة مسددة — ${vById.get(sp.vendorId)?.nameAr ?? ''}`
            : `اشتراك شهري مسدد — ${vById.get(sp.vendorId)?.nameAr ?? ''}`,
          amount: round2(Number(sp.amount)), direction: 'in',
          ref: vById.get(sp.vendorId)?.nameAr ?? null, actorName: null,
        });
      }
      // الإعلانات المدفوعة المؤكدة (F11).
      const adWhere: Record<string, unknown>[] = [];
      if (scope.vendorIds) {
        for (const id of scope.vendorIds) adWhere.push({ vendorId: id });
      }
      const adList = adWhere.length
        ? await this.adPayments.find({ where: adWhere as never, order: { paidAt: 'DESC' } })
        : await this.adPayments.find({ order: { paidAt: 'DESC' } });
      const campIds = [...new Set(adList.map((a) => a.adId).filter((x): x is string => !!x))];
      const camps = campIds.length ? await this.ads.find({ where: campIds.map((id) => ({ id })) }) : [];
      const campById = new Map(camps.map((c) => [c.id, c]));
      for (const ap of adList) {
        if (!inRange(ap.paidAt)) continue;
        const camp = ap.adId ? campById.get(ap.adId) : undefined;
        push({
          id: ap.id, vendorId: ap.vendorId,
          date: dayStr(ap.paidAt) ?? '', time: timeStr(ap.paidAt), kind: 'ad',
          label: `إعلان مدفوع — ${camp?.titleAr ?? ''}`,
          amount: round2(Number(ap.amount)), direction: 'in',
          ref: camp?.titleAr ?? null, actorName: null,
        });
      }
    }

    // الاستردادات المعتمدة (مال خارج — اعتماد الاسترداد هو خروج المال من ذمة النشاط).
    if (scope.kind !== 'courier') {
      const rfRows = await this.refunds.find({
        where: { status: In([...APPROVED_REFUND_STATUSES]) },
        order: { reviewedAt: 'DESC' },
      });
      const reviewerIds = [...new Set(rfRows.map((r) => r.reviewedBy).filter((x): x is string => !!x))];
      const reviewers = reviewerIds.length
        ? await this.users.find({ where: reviewerIds.map((id) => ({ id })) })
        : [];
      const reviewerById = new Map(reviewers.map((u) => [u.id, u]));
      for (const r of rfRows) {
        if (scope.kind === 'vendor' && scope.vendorIds && !scope.vendorIds.includes(r.vendorId)) continue;
        if (scope.kind === 'customer' && r.userId !== scope.customerId) continue;
        if (Number(r.amount) <= 0) continue;
        const at = r.reviewedAt ?? r.createdAt;
        if (!inRange(at)) continue;
        push({
          id: r.id, vendorId: r.vendorId ?? null,
          date: dayStr(at) ?? '', time: timeStr(at), kind: 'refund',
          label: `استرداد معتمد ${r.requestNumber} — ${r.vendorName ?? ''}`,
          amount: round2(Number(r.amount)), direction: 'out', ref: r.requestNumber,
          actorName: r.reviewedBy ? reviewerById.get(r.reviewedBy)?.fullName ?? null : null,
        });
      }
    }

    // التحصيل النقدي عند التسليم (COD الموصَّل — لا إيصال له، فلا يظهر في صفوف الإيصالات).
    if (scope.kind !== 'courier') {
      const codWhere: Record<string, unknown>[] = [];
      if (scope.vendorIds) {
        for (const id of scope.vendorIds) codWhere.push({ vendorId: id, paymentMethod: 'cash_on_delivery', status: 'delivered' });
      } else if (scope.kind === 'customer' && scope.customerId) {
        codWhere.push({ userId: scope.customerId, paymentMethod: 'cash_on_delivery', status: 'delivered' });
      } else {
        codWhere.push({ paymentMethod: 'cash_on_delivery', status: 'delivered' });
      }
      const codList = await this.orders.find({ where: codWhere as never, order: { updatedAt: 'DESC' } });
      const dIds = codList.map((o) => o.id);
      const dRows = dIds.length
        ? await this.deliveries.find({ where: dIds.map((id) => ({ orderId: id })) })
        : [];
      const dByOrder = new Map(dRows.map((d) => [d.orderId, d]));
      for (const o of codList) {
        const at = dByOrder.get(o.id)?.deliveredAt ?? o.updatedAt;
        if (!inRange(at)) continue;
        push({
          id: o.id, vendorId: o.vendorId,
          date: dayStr(at) ?? '', time: timeStr(at), kind: 'order',
          label: `تحصيل نقدي عند التسليم — ${o.orderNumber}`,
          amount: round2(Number(o.total)), direction: 'in',
          ref: o.orderNumber, actorName: null,
        });
      }
    }

    // التكاليف (المالك فقط).
    if (scope.isOwnerLike) {
      const costRows = await this.costs.find({ order: { date: 'DESC' } });
      const catNames = new Map((await this.expenseCats.find()).map((c) => [c.id, c.name]));
      const creatorIds = [...new Set(costRows.map((c) => c.createdById).filter((x): x is string => !!x))];
      const creators = creatorIds.length
        ? await this.users.find({ where: creatorIds.map((id) => ({ id })) })
        : [];
      const creatorById = new Map(creators.map((u) => [u.id, u]));
      for (const c of costRows) {
        if (range.from && c.date < range.from) continue;
        if (range.to && c.date > range.to) continue;
        push({
          id: c.id, vendorId: null,
          date: c.date, time: '', kind: 'cost', label: c.label,
          amount: round2(Number(c.amount)), direction: 'out', ref: null,
          actorName: c.createdById ? creatorById.get(c.createdById)?.fullName ?? null : null,
          category: c.categoryId ? catNames.get(c.categoryId) ?? null : null,
        });
      }
    }

    rows.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
    return rows.slice(0, 500);
  }

  // ---- GET /finance/costs + POST /finance/costs (مالك فقط) ----
  private async assertOwner(user: AuthedUser): Promise<void> {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (!dbUser || dbUser.role !== 'admin') {
      throw new ForbiddenException('Only the owner can manage platform costs');
    }
  }

  // تكاليف المنصة المسجلة (ما يسجله المالك) — تُطرح من الربح.
  async listCosts(user: AuthedUser) {
    await this.assertOwner(user);
    const rows = await this.costs.find({ order: { date: 'DESC', createdAt: 'DESC' } });
    const catNames = new Map((await this.expenseCats.find()).map((c) => [c.id, c.name]));
    return rows.map((c) => ({
      id: c.id, date: c.date, label: c.label,
      amount: round2(Number(c.amount)), createdAt: c.createdAt,
      categoryId: c.categoryId ?? null,
      categoryName: c.categoryId ? catNames.get(c.categoryId) ?? null : null,
      receiptUrl: c.receiptUrl ?? null,
    }));
  }

  // سجّل تكلفة جديدة (المالك فقط) — تظهر في التقرير وتُطرح من الربح.
  async createCost(user: AuthedUser, dto: CreateCostDto) {
    await this.assertOwner(user);
    const label = dto.label.trim();
    if (!label) throw new BadRequestException('label is required');
    if (dto.categoryId) {
      const cat = await this.expenseCats.findOne({ where: { id: dto.categoryId } });
      if (!cat) throw new NotFoundException('Category not found');
    }
    const row = await this.costs.save(this.costs.create({
      date: dto.date, label, amount: round2(Number(dto.amount)),
      categoryId: dto.categoryId ?? null, receiptUrl: dto.receiptUrl?.trim() || null,
      createdById: user.id,
    }));
    // تنبيهات الميزانية (شريحة 8): فحص فئة التكلفة الجديدة في شهر
    // تاريخها — التنبيه ثانوي ولا يجب أن يُفشل تسجيل التكلفة نفسه.
    if (row.categoryId) {
      try { await this.checkBudgetAlertsForCategory(user, row.categoryId, monthOfExpenseDate(row.date)); }
      catch (e) { console.error('budget alert check failed', e); }
    }
    return {
      id: row.id, date: row.date, label: row.label,
      amount: round2(Number(row.amount)), createdAt: row.createdAt,
      categoryId: row.categoryId ?? null, receiptUrl: row.receiptUrl ?? null,
    };
  }

  // ---- مصروفات الشركة (Ahmed 2026-12-08 20:34) ----
  // الصلاحية يفرضها الحارس على نقاط النهاية (expenses.view/manage)؛
  // الخدمة نفسها لا تعيد فحصها — القسم كله لموظفي الشركة فقط (بلا
  // نطاق تاجر/عميل: مصروف الشركة يُرى كاملًا لمن يحمل الصلاحية).
  private async logExpense(user: AuthedUser, action: string, resourceType: string, resourceId: string, details: Record<string, unknown> = {}) {
    const actor = await this.users.findOne({ where: { id: user.id } });
    await this.audit.save(this.audit.create({
      actorId: user.id, actorName: actor?.fullName ?? null,
      action, resourceType, resourceId, details,
      resourceName: (details.name as string) ?? (details.label as string) ?? null,
    }));
  }

  // الفئات الخمس الجاهزة تُزرع عند أول استخدام (مرة واحدة — إن كان
  // الجدول فارغًا). لا زرع في التقرير المالي نفسه حتى لا يكتب التقرير.
  private async ensureDefaultCategories(): Promise<void> {
    const n = await this.expenseCats.count();
    if (n > 0) return;
    await this.expenseCats.save(
      DEFAULT_EXPENSE_CATEGORIES.map((name) =>
        this.expenseCats.create({ name, isDefault: true }),
      ),
    );
  }

  private async categoryMap(): Promise<Map<string, ExpenseCategory>> {
    const cats = await this.expenseCats.find();
    return new Map(cats.map((c) => [c.id, c]));
  }

  private expenseView(c: PlatformCost, cats: Map<string, ExpenseCategory>, names: Map<string, string | null>) {
    const cat = c.categoryId ? cats.get(c.categoryId) : undefined;
    return {
      id: c.id, date: c.date, label: c.label,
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
  async listExpenseCategories() {
    await this.ensureDefaultCategories();
    const cats = await this.expenseCats.find({ order: { createdAt: 'ASC' } });
    const counts = new Map<string, number>();
    for (const c of await this.costs.find({ select: { categoryId: true } })) {
      if (c.categoryId) counts.set(c.categoryId, (counts.get(c.categoryId) ?? 0) + 1);
    }
    return cats.map((c) => ({
      id: c.id, name: c.name, isDefault: c.isDefault,
      expenseCount: counts.get(c.id) ?? 0, createdAt: c.createdAt,
    }));
  }

  async createExpenseCategory(user: AuthedUser, dto: CreateExpenseCategoryDto) {
    await this.ensureDefaultCategories();
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('name is required');
    const dup = await this.expenseCats.findOne({ where: { name } });
    if (dup) throw new BadRequestException('category already exists');
    const row = await this.expenseCats.save(this.expenseCats.create({ name, isDefault: false, createdById: user.id }));
    await this.logExpense(user, 'expense.category_created', 'expense_category', row.id, { name });
    return { id: row.id, name: row.name, isDefault: row.isDefault, expenseCount: 0, createdAt: row.createdAt };
  }

  async updateExpenseCategory(user: AuthedUser, id: string, dto: UpdateExpenseCategoryDto) {
    if (!UUID_RE.test(id)) throw new NotFoundException('Category not found');
    const row = await this.expenseCats.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Category not found');
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('name is required');
    const dup = await this.expenseCats.findOne({ where: { name } });
    if (dup && dup.id !== id) throw new BadRequestException('category already exists');
    row.name = name;
    await this.expenseCats.save(row);
    await this.logExpense(user, 'expense.category_updated', 'expense_category', row.id, { name });
    return { id: row.id, name: row.name, isDefault: row.isDefault, createdAt: row.createdAt };
  }

  async deleteExpenseCategory(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('Category not found');
    const row = await this.expenseCats.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Category not found');
    // الفئة «مستخدمة» إن كان فيها مصروف فعلي أو ميزانية محددة —
    // الميزانية تشير للفئة، فمسحها كان سيترك ميزانية يتيمة بلا اسم.
    const used = (await this.costs.count({ where: { categoryId: id } }))
      + (await this.budgets.count({ where: { categoryId: id } }));
    if (used > 0) throw new BadRequestException('category is in use by expenses');
    await this.expenseCats.remove(row);
    await this.logExpense(user, 'expense.category_deleted', 'expense_category', id, { name: row.name });
    return { deleted: true };
  }

  // تقرير المصروفات: شهري افتراضيًا (الشهر الحالي) أو فترة من–إلى
  // + فلتر فئة؛ إجمالي كل فئة + الإجمالي العام + تفصيلة كل مصروف.
  async listExpenses(user: AuthedUser, q: { from?: string; to?: string; categoryId?: string }) {
    if ((q.from && !DATE_RE.test(q.from)) || (q.to && !DATE_RE.test(q.to))) {
      throw new BadRequestException('from/to must be YYYY-MM-DD');
    }
    if (q.from && q.to && q.from > q.to) throw new BadRequestException('from must be <= to');
    if (q.categoryId && !UUID_RE.test(q.categoryId)) throw new BadRequestException('categoryId must be a UUID');
    const range = expenseReportRange(q.from, q.to);
    await this.ensureDefaultCategories();
    const cats = await this.categoryMap();
    const qb = this.costs.createQueryBuilder('c')
      .where('c.date >= :from', { from: range.from })
      .andWhere('c.date <= :to', { to: range.to });
    if (q.categoryId) qb.andWhere('c.categoryId = :cat', { cat: q.categoryId });
    const rows = await qb.orderBy('c.date', 'DESC').addOrderBy('c.createdAt', 'DESC').getMany();
    const creatorIds = [...new Set(rows.map((r) => r.createdById).filter((x): x is string => !!x))];
    const creators = creatorIds.length
      ? await this.users.find({ where: creatorIds.map((id) => ({ id })) })
      : [];
    const names = new Map(creators.map((u) => [u.id, u.fullName]));
    const items = rows.map((r) => this.expenseView(r, cats, names));
    const totals = groupExpensesByCategory(rows.map((r) => ({
      categoryId: r.categoryId ?? null,
      categoryName: r.categoryId ? cats.get(r.categoryId)?.name ?? null : null,
      amount: Number(r.amount),
    })));
    return {
      from: range.from, to: range.to, items, totals,
      categories: [...cats.values()].map((c) => ({ id: c.id, name: c.name, isDefault: c.isDefault })),
    };
  }

  async createExpense(user: AuthedUser, dto: CreateExpenseDto) {
    await this.ensureDefaultCategories();
    const label = dto.label.trim();
    if (!label) throw new BadRequestException('label is required');
    if (dto.categoryId) {
      const cat = await this.expenseCats.findOne({ where: { id: dto.categoryId } });
      if (!cat) throw new NotFoundException('Category not found');
    }
    const actor = await this.users.findOne({ where: { id: user.id } });
    const row = await this.costs.save(this.costs.create({
      date: dto.date, label, amount: round2(Number(dto.amount)),
      categoryId: dto.categoryId ?? null, receiptUrl: dto.receiptUrl?.trim() || null,
      createdById: user.id,
    }));
    await this.logExpense(user, 'expense.created', 'expense', row.id, { label: row.label, amount: row.amount, date: row.date });
    // تنبيهات الميزانية (شريحة 8): فحص فئة المصروف الجديد في شهر
    // تاريخه — التنبيه ثانوي ولا يجب أن يُفشل تسجيل المصروف نفسه.
    if (row.categoryId) {
      try { await this.checkBudgetAlertsForCategory(user, row.categoryId, monthOfExpenseDate(row.date)); }
      catch (e) { console.error('budget alert check failed', e); }
    }
    const cats = await this.categoryMap();
    return this.expenseView(row, cats, new Map([[user.id, actor?.fullName ?? null]]));
  }

  async updateExpense(user: AuthedUser, id: string, dto: UpdateExpenseDto) {
    if (!UUID_RE.test(id)) throw new NotFoundException('Expense not found');
    const row = await this.costs.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Expense not found');
    if (dto.categoryId !== undefined && dto.categoryId !== null) {
      const cat = await this.expenseCats.findOne({ where: { id: dto.categoryId } });
      if (!cat) throw new NotFoundException('Category not found');
    }
    if (dto.date !== undefined) row.date = dto.date;
    if (dto.label !== undefined) {
      const label = dto.label.trim();
      if (!label) throw new BadRequestException('label is required');
      row.label = label;
    }
    if (dto.amount !== undefined) row.amount = round2(Number(dto.amount));
    if (dto.categoryId !== undefined) row.categoryId = dto.categoryId;
    if (dto.receiptUrl !== undefined) row.receiptUrl = dto.receiptUrl?.trim() || null;
    await this.costs.save(row);
    await this.logExpense(user, 'expense.updated', 'expense', row.id, { label: row.label, amount: row.amount, date: row.date });
    const cats = await this.categoryMap();
    const actor = row.createdById ? await this.users.findOne({ where: { id: row.createdById } }) : null;
    return this.expenseView(row, cats, new Map([[row.createdById ?? '', actor?.fullName ?? null]]));
  }

  async deleteExpense(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('Expense not found');
    const row = await this.costs.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Expense not found');
    await this.costs.remove(row);
    await this.logExpense(user, 'expense.deleted', 'expense', id, { label: row.label, amount: row.amount, date: row.date });
    return { deleted: true };
  }

  // ---- الميزانية التخطيطية (منسق ميزانية الشركة — شريحة 6، 2026-12-08) ----
  // الصلاحية يفرضها الحارس على نقاط النهاية (budget.view/manage)؛
  // الخدمة نفسها لا تعيد فحصها — القسم كله لموظفي الشركة فقط (بلا
  // نطاق تاجر/عميل: ميزانية الشركة تُرى كاملة لمن يحمل الصلاحية).
  // الفعلي لا يُخزَّن — يُحسب من المصروفات الفعلية (PlatformCost)
  // في نفس الشهر، فالمقارنة لا يمكن أن تختلف عن المصروفات المسجلة.
  private budgetView(b: Budget, catName: string | null, setByName: string | null) {
    return {
      id: b.id, categoryId: b.categoryId, categoryName: catName,
      month: b.month, amount: round2(Number(b.amount)),
      setById: b.setById ?? null, setByName,
      setAt: b.createdAt, updatedAt: b.updatedAt,
    };
  }

  // تقرير المقارنة: لكل فئة المخطط والفعلي والمتبقي ونسبة الاستهلاك
  // والتجاوز + الإجمالي العام؛ الشهر الحالي افتراضي (تقويم القاهرة).
  async budgetComparison(user: AuthedUser, month?: string) {
    if (month !== undefined && !isValidMonth(month)) {
      throw new BadRequestException('month must be YYYY-MM');
    }
    const m = month ?? currentBudgetMonth();
    const range = monthRangeOf(m);
    await this.ensureDefaultCategories();
    const cats = await this.categoryMap();
    const budgets = await this.budgets.find({ where: { month: m } });
    const rows = await this.costs.createQueryBuilder('c')
      .where('c.date >= :from', { from: range.from })
      .andWhere('c.date <= :to', { to: range.to })
      .getMany();
    const actuals = groupExpensesByCategory(rows.map((r) => ({
      categoryId: r.categoryId ?? null,
      categoryName: r.categoryId ? cats.get(r.categoryId)?.name ?? null : null,
      amount: Number(r.amount),
    }))).byCategory.map((c) => ({
      categoryId: c.categoryId, categoryName: c.categoryName, amount: c.total,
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
    const setterIds = [...new Set(budgets.map((b) => b.setById).filter((x): x is string => !!x))];
    const setters = setterIds.length
      ? await this.users.find({ where: setterIds.map((id) => ({ id })) })
      : [];
    const names = new Map(setters.map((u) => [u.id, u.fullName]));
    return {
      month: m, from: range.from, to: range.to,
      rows: cmp.rows, totals: cmp.totals,
      budgets: budgets.map((b) => this.budgetView(
        b, cats.get(b.categoryId)?.name ?? null,
        b.setById ? names.get(b.setById) ?? null : null,
      )),
      categories: [...cats.values()].map((c) => ({ id: c.id, name: c.name, isDefault: c.isDefault })),
    };
  }

  // تحديد ميزانية فئة لشهر (فئة + شهر = صف واحد؛ المكرر 400).
  async setBudget(user: AuthedUser, dto: CreateBudgetDto) {
    const cat = await this.expenseCats.findOne({ where: { id: dto.categoryId } });
    if (!cat) throw new NotFoundException('Category not found');
    const dup = await this.budgets.findOne({ where: { categoryId: dto.categoryId, month: dto.month } });
    if (dup) throw new BadRequestException('budget already exists for this category and month');
    const row = await this.budgets.save(this.budgets.create({
      categoryId: dto.categoryId, month: dto.month,
      amount: round2(Number(dto.amount)), setById: user.id,
    }));
    await this.logExpense(user, 'budget.created', 'budget', row.id, {
      categoryId: row.categoryId, categoryName: cat.name, month: row.month, amount: row.amount,
    });
    const actor = await this.users.findOne({ where: { id: user.id } });
    return this.budgetView(row, cat.name, actor?.fullName ?? null);
  }

  // تعديل مبلغ ميزانية (اللي عدّل يبقى «اللي حددها» + وقت التحديد يتحدث).
  async updateBudget(user: AuthedUser, id: string, dto: UpdateBudgetDto) {
    if (!UUID_RE.test(id)) throw new NotFoundException('Budget not found');
    const row = await this.budgets.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Budget not found');
    row.amount = round2(Number(dto.amount));
    row.setById = user.id;
    await this.budgets.save(row);
    const cat = await this.expenseCats.findOne({ where: { id: row.categoryId } });
    await this.logExpense(user, 'budget.updated', 'budget', row.id, {
      categoryId: row.categoryId, categoryName: cat?.name ?? null, month: row.month, amount: row.amount,
    });
    const actor = await this.users.findOne({ where: { id: user.id } });
    return this.budgetView(row, cat?.name ?? null, actor?.fullName ?? null);
  }

  async deleteBudget(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('Budget not found');
    const row = await this.budgets.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Budget not found');
    await this.budgets.remove(row);
    const cat = await this.expenseCats.findOne({ where: { id: row.categoryId } });
    await this.logExpense(user, 'budget.deleted', 'budget', id, {
      categoryId: row.categoryId, categoryName: cat?.name ?? null, month: row.month, amount: row.amount,
    });
    return { deleted: true };
  }

  // نسخ ميزانية شهر كامل لشهر جديد بزر واحد: الفئات المحددة أصلًا
  // في الشهر الهدف تُترك كما هي (لا تُستبدل أبدًا) وتُعدّ في skipped؛
  // والباقي يُنسخ كما هو (نفس المبلغ) باسم الناسخ.
  async copyBudgets(user: AuthedUser, dto: CopyBudgetsDto) {
    if (dto.fromMonth === dto.toMonth) {
      throw new BadRequestException('fromMonth and toMonth must differ');
    }
    const source = await this.budgets.find({ where: { month: dto.fromMonth } });
    const existing = new Set(
      (await this.budgets.find({ where: { month: dto.toMonth } })).map((b) => b.categoryId),
    );
    let copied = 0;
    let skipped = 0;
    for (const b of source) {
      if (existing.has(b.categoryId)) { skipped += 1; continue; }
      await this.budgets.save(this.budgets.create({
        categoryId: b.categoryId, month: dto.toMonth,
        amount: Number(b.amount), setById: user.id,
      }));
      copied += 1;
    }
    await this.logExpense(user, 'budget.copied', 'budget', `${dto.fromMonth}->${dto.toMonth}`, {
      fromMonth: dto.fromMonth, toMonth: dto.toMonth, copied, skipped,
    });
    return { fromMonth: dto.fromMonth, toMonth: dto.toMonth, copied, skipped };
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
      id: a.id, categoryId: a.categoryId,
      categoryName: catName ?? UNCATEGORIZED_EXPENSE_NAME,
      month: a.month, level: a.level as BudgetAlertLevel,
      usedPercent: a.usedPercent == null ? null : round2(Number(a.usedPercent)),
      planned: round2(Number(a.planned)), actual: round2(Number(a.actual)),
      isRead: a.isRead, sentAt: a.createdAt,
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
    const admins = await this.users.find({ where: { role: 'admin', status: 'active' } });
    const ids = new Set(admins.map((u) => u.id));
    if (budgetRoleIds.size > 0) {
      const holders = await this.users.find({
        where: [
          ...[...budgetRoleIds].map((id) => ({ customRoleId: id, status: 'active' as const })),
          ...[...budgetRoleNames].map((name) => ({ customRoleId: name, status: 'active' as const })),
        ],
      });
      const empRows = holders.length
        ? await this.employees.find({ where: holders.map((h) => ({ userId: h.id })) })
        : [];
      const inactive = new Set(
        empRows.filter((e) => e.accountStatus !== 'active').map((e) => e.userId),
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
    user: AuthedUser, categoryId: string, month: string,
  ): Promise<Array<ReturnType<FinanceService['budgetAlertView']> & {
    push: { attempted: boolean; reason: string | null; subscriptions: number; sent: number; failed: number };
  }>> {
    const budget = await this.budgets.findOne({ where: { categoryId, month } });
    if (!budget) return [];
    const range = monthRangeOf(month);
    const sum = await this.costs.createQueryBuilder('c')
      .select('COALESCE(SUM(c.amount), 0)', 'total')
      .where('c.categoryId = :cat', { cat: categoryId })
      .andWhere('c.date >= :from', { from: range.from })
      .andWhere('c.date <= :to', { to: range.to })
      .getRawOne<{ total: string }>();
    const cats = await this.categoryMap();
    const catName = cats.get(categoryId)?.name ?? UNCATEGORIZED_EXPENSE_NAME;
    const row = budgetComparisonRow({
      categoryId, categoryName: cats.get(categoryId)?.name ?? null,
      planned: Number(budget.amount), actual: Number(sum?.total ?? 0),
    });
    const sent = await this.alerts.find({ where: { categoryId, month } });
    const sentLevels = new Set(sent.map((s) => s.level as BudgetAlertLevel));
    const levels = newlyCrossedLevels(row, sentLevels);
    const created: Array<ReturnType<FinanceService['budgetAlertView']> & {
      push: { attempted: boolean; reason: string | null; subscriptions: number; sent: number; failed: number };
    }> = [];
    for (const level of levels) {
      let alert: BudgetAlert;
      try {
        alert = await this.alerts.save(this.alerts.create({
          categoryId, month, level,
          usedPercent: row.usedPercent, planned: row.planned, actual: row.actual,
        }));
      } catch (e) {
        // سباق: العتبة نفسها أُرسلت في هذه الأثناء — تخطٍ لا تكرار.
        if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') continue;
        throw e;
      }
      const titleAr = budgetAlertTitleAr(level, catName, month);
      const bodyAr = budgetAlertBodyAr(
        level, catName, month,
        alert.usedPercent == null ? null : Number(alert.usedPercent),
        Number(alert.planned), Number(alert.actual),
      );
      // قاعدة الإشعارات العامة (Ahmed 2026-12-08 22:26): كل تنبيه
      // يوصل push + صف جرس معًا. الجرس سجل دائم (صف Notification
      // لكل مستلم)؛ والـ push بأفضل جهد — فشله (ومنها VAPID غير
      // مهيأ: 503 push-not-configured) لا يُفشل التنبيه ولا المصروف
      // الذي أطلقه (نمط commerce.notify()).
      const recipients = await this.budgetAlertRecipients();
      const pushSummary = { attempted: false, reason: null as string | null, subscriptions: 0, sent: 0, failed: 0 };
      for (const userId of recipients) {
        await this.notifications.save(this.notifications.create({
          userId, type: 'budget_alert', titleAr, bodyAr,
          data: {
            alertId: alert.id, categoryId, categoryName: catName,
            month, level, usedPercent: alert.usedPercent == null ? null : Number(alert.usedPercent),
          },
        }));
        try {
          const res = await this.push.sendToUser(userId, {
            title: titleAr, body: bodyAr, url: '/',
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
            pushSummary.reason = this.push.configured() ? 'push-send-failed' : 'push-not-configured';
          }
          void e;
        }
      }
      await this.logExpense(user, 'budget.alert_sent', 'budget_alert', alert.id, {
        categoryId, categoryName: catName, month, level,
        usedPercent: alert.usedPercent == null ? null : Number(alert.usedPercent),
        planned: Number(alert.planned), actual: Number(alert.actual),
        pushAttempted: pushSummary.attempted,
        pushSubscriptions: pushSummary.subscriptions,
        pushSent: pushSummary.sent, pushFailed: pushSummary.failed,
      });
      created.push({ ...this.budgetAlertView(alert, catName), push: pushSummary });
    }
    return created;
  }

  // قائمة التنبيهات المرسلة في شهر + حالة كل فئة الحالية (أخضر/
  // أصفر 80%+/أحمر متجاوز — من تقرير المقارنة نفسه، فعلي حي).
  // الحالات للفئات التي لها ميزانية في الشهر فقط (بلا ميزانية لا
  // عتبة فلا حالة تنبيه)؛ والشهر الحالي افتراضي (تقويم القاهرة).
  async listBudgetAlerts(user: AuthedUser, month?: string) {
    if (month !== undefined && !isValidMonth(month)) {
      throw new BadRequestException('month must be YYYY-MM');
    }
    const m = month ?? currentBudgetMonth();
    const alerts = await this.alerts.find({ where: { month: m }, order: { createdAt: 'DESC' } });
    const cats = await this.categoryMap();
    const cmp = await this.budgetComparison(user, m);
    const statuses = cmp.rows
      .filter((r) => r.planned > 0)
      .map((r) => ({
        categoryId: r.categoryId, categoryName: r.categoryName,
        planned: r.planned, actual: r.actual, remaining: r.remaining,
        usedPercent: r.usedPercent, overBudget: r.overBudget,
        status: budgetCategoryStatus(r),
      }));
    return {
      month: m,
      alerts: alerts.map((a) => this.budgetAlertView(a, cats.get(a.categoryId)?.name ?? null)),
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
      throw new BadRequestException('month must be YYYY-MM');
    }
    const m = month ?? currentBudgetMonth();
    const budgets = await this.budgets.find({ where: { month: m } });
    const created: Array<ReturnType<FinanceService['budgetAlertView']> & {
      push: { attempted: boolean; reason: string | null; subscriptions: number; sent: number; failed: number };
    }> = [];
    for (const b of budgets) {
      created.push(...await this.checkBudgetAlertsForCategory(user, b.categoryId, m));
    }
    await this.logExpense(user, 'budget.alerts_checked', 'budget_alert', m, {
      month: m, checked: budgets.length, created: created.length,
    });
    return { month: m, checked: budgets.length, createdCount: created.length, created };
  }

  // تعليم تنبيه كمقروء (إدارة فقط — حامل budget.manage).
  async markBudgetAlertRead(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('Budget alert not found');
    const row = await this.alerts.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Budget alert not found');
    if (!row.isRead) {
      row.isRead = true;
      await this.alerts.save(row);
    }
    const cats = await this.categoryMap();
    await this.logExpense(user, 'budget.alert_read', 'budget_alert', id, {
      categoryId: row.categoryId, categoryName: cats.get(row.categoryId)?.name ?? null,
      month: row.month, level: row.level,
    });
    return this.budgetAlertView(row, cats.get(row.categoryId)?.name ?? null);
  }

  // ---- GET /finance/approvals ----
  private async listApprovalsInternal(
    user: AuthedUser,
    opts: { from?: string; to?: string; actorId?: string; scope?: FinanceScope },
  ) {
    const scope = opts.scope ?? await this.resolveScope(user);
    const range = this.parseRange({ from: opts.from, to: opts.to });
    const between = this.between(range.start, range.end);
    const where: Record<string, unknown> = {};
    if (between) where.createdAt = Between(between.start, between.end);
    if (opts.actorId) {
      if (!UUID_RE.test(opts.actorId)) return [];
      where.actorId = opts.actorId;
    }
    const rows = await this.audit.find({
      where, order: { createdAt: 'DESC' }, take: 500,
    });
    const actorIds = [...new Set(rows.map((r) => r.actorId).filter((x): x is string => !!x))];
    const actors = actorIds.length
      ? await this.users.find({ where: actorIds.map((id) => ({ id })) })
      : [];
    const actorById = new Map(actors.map((u) => [u.id, u]));
    // Fix round 2 (D9c) — customRoleId قديمًا كان يحمل اسم الدور لا
    // UUID؛ وصول اسمٍ إلى استعلام uuid كان يكسر القائمة كلها (500).
    // مثل listAudit: الـ UUID فقط يصل إلى الاستعلام.
    const roleIds = [...new Set(actors.map((u) => u.customRoleId).filter((x): x is string => !!x && UUID_RE.test(x)))];
    // أسماء الأدوار المخصصة — تُقرأ من جدول الأدوار مباشرة (بلا وحدة
    // أدوار كاملة هنا؛ الاسم فقط للعرض).
    const roleNames = new Map<string, string>();
    if (roleIds.length) {
      const roleRows = await this.ds.query(
        'SELECT id, name FROM roles WHERE id = ANY($1)', [roleIds],
      ) as { id: string; name: string }[];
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
        try { return JSON.parse(d) as Record<string, unknown>; } catch { return {}; }
      }
      return {};
    };
    const resNameById = new Map<string, string>();
    const collectIds = (type: string) => [...new Set(
      rows.filter((r) => r.resourceType === type && r.resourceId && UUID_RE.test(r.resourceId)).map((r) => r.resourceId!),
    )];
    const orderIds = collectIds('order');
    if (orderIds.length) {
      for (const o of await this.orders.findBy({ id: In(orderIds) })) resNameById.set(o.id, o.orderNumber);
    }
    const bookingIds = collectIds('booking');
    if (bookingIds.length) {
      for (const b of await this.bookings.findBy({ id: In(bookingIds) })) resNameById.set(b.id, b.bookingNumber);
    }
    const vendorResIds = collectIds('vendor');
    if (vendorResIds.length) {
      for (const v of await this.vendors.findBy({ id: In(vendorResIds) })) resNameById.set(v.id, v.nameAr);
    }
    const userResIds = collectIds('user');
    if (userResIds.length) {
      for (const u of await this.users.findBy({ id: In(userResIds) })) resNameById.set(u.id, u.fullName);
    }
    const adIds = collectIds('ad_campaign');
    if (adIds.length) {
      for (const a of await this.ads.findBy({ id: In(adIds) })) resNameById.set(a.id, a.titleAr);
    }
    const subReceiptIds = collectIds('subscription_payment_receipt');
    if (subReceiptIds.length) {
      const recs = await this.ds.getRepository(SubscriptionPaymentReceipt).findBy({ id: In(subReceiptIds) });
      const vIds = [...new Set(recs.map((x) => x.vendorId))];
      const vById = new Map((await this.vendors.findBy({ id: In(vIds) })).map((v) => [v.id, v.nameAr]));
      for (const x of recs) {
        resNameById.set(x.id, `إيصال ${x.receiptNumber ?? ''} — ${vById.get(x.vendorId) ?? ''}`.trim());
      }
    }
    const subIds = collectIds('subscription');
    if (subIds.length) {
      const subs = await this.ds.getRepository(Subscription).findBy({ id: In(subIds) });
      const vIds = [...new Set(subs.map((x) => x.vendorId))];
      const vById = new Map((await this.vendors.findBy({ id: In(vIds) })).map((v) => [v.id, v.nameAr]));
      for (const x of subs) resNameById.set(x.id, vById.get(x.vendorId) ?? x.id);
    }
    const out: {
      action: string; actorName: string | null; actorRole: string | null;
      time: string; resourceName: string | null; details: Record<string, unknown>;
    }[] = [];
    for (const r of rows) {
      const actor = r.actorId ? actorById.get(r.actorId) : undefined;
      const isStaff = !!actor?.customRoleId;
      const isApprovalAction = APPROVAL_ACTION_RE.test(r.action);
      if (!isApprovalAction && !isStaff) continue;
      // نطاق الموظف/التاجر/العميل: الاعتماد يخص نطاقه فقط — الاعتماد
      // بلا مورد معروف (مثل منح دور) يظهر للمالك/الموظف فقط.
      if (scope.kind === 'vendor' && scope.vendorIds) {
        const vId = detailsOf(r)?.vendorId as string | undefined;
        if (vId && !scope.vendorIds.includes(vId)) continue;
        if (!vId && r.resourceType === 'vendor' && r.resourceId && !scope.vendorIds.includes(r.resourceId)) continue;
      }
      if (scope.kind === 'customer' && scope.customerId) {
        if (r.actorId !== scope.customerId) continue;
      }
      if (scope.kind === 'courier') continue;
      const det = detailsOf(r);
      const storedActor = (r.actorName ?? '').trim();
      out.push({
        action: r.action,
        actorName: storedActor ? storedActor : (actor?.fullName ?? null),
        actorRole: actor
          ? actor.role === 'admin'
            ? 'مالك المنصة'
            : actor.customRoleId
              ? (roleNames.get(actor.customRoleId) ?? 'موظف')
              : actor.role === 'vendor' ? 'صاحب نشاط' : actor.role === 'courier' ? 'مندوب توصيل' : 'عميل'
          : null,
        time: r.createdAt ? new Date(r.createdAt).toISOString() : '',
        resourceName: (r.resourceName ?? '').trim()
          || (det.orderNumber as string | undefined)
          || (det.bookingNumber as string | undefined)
          || (det.requestNumber as string | undefined)
          || (det.titleAr as string | undefined)
          || (det.nameAr as string | undefined)
          || (det.vendorName as string | undefined)
          || (det.userName as string | undefined)
          || (det.name as string | undefined)
          || (det.receiptNumber as string | undefined)
          || (r.resourceId ? (resNameById.get(r.resourceId) ?? null) : null)
          || null,
        details: r.details ?? {},
      });
    }
    return out;
  }

  // من وافق على ماذا ومتى: سجل الاعتمادات (اسم الموظف ودوره ووقته بتوقيت القاهرة) للفترة.
  async approvals(user: AuthedUser, q: { from?: string; to?: string; actorId?: string }) {
    return this.listApprovalsInternal(user, q);
  }
}

@Controller('finance')
export class FinanceController {
  constructor(private svc: FinanceService) {}

  @UseGuards(JwtAuthGuard)
  @Get('report')
  report(@CurrentUser() u: AuthedUser, @Query('from') from?: string, @Query('to') to?: string,
    @Query('personType') personType?: string, @Query('personId') personId?: string) {
    return this.svc.report(u, { from, to, personType, personId });
  }

  @UseGuards(JwtAuthGuard)
  @Get('ledger')
  ledger(@CurrentUser() u: AuthedUser, @Query('from') from?: string, @Query('to') to?: string) {
    return this.svc.ledger(u, { from, to });
  }

  @UseGuards(JwtAuthGuard)
  @Get('costs')
  costs(@CurrentUser() u: AuthedUser) {
    return this.svc.listCosts(u);
  }

  @UseGuards(JwtAuthGuard)
  @Post('costs')
  createCost(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateCostDto) {
    return this.svc.createCost(u, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('approvals')
  approvals(@CurrentUser() u: AuthedUser, @Query('from') from?: string, @Query('to') to?: string,
    @Query('actorId') actorId?: string) {
    return this.svc.approvals(u, { from, to, actorId });
  }

  // ---- مصروفات الشركة (Ahmed 2026-12-08 20:34) ----
  // الحارس يفرض expenses.view/manage على الخادم؛ المالك '*' يمر دائمًا.
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.view')
  @Get('expenses')
  expenses(@CurrentUser() u: AuthedUser, @Query('from') from?: string, @Query('to') to?: string,
    @Query('categoryId') categoryId?: string) {
    return this.svc.listExpenses(u, { from, to, categoryId });
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Post('expenses')
  createExpense(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateExpenseDto) {
    return this.svc.createExpense(u, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Patch('expenses/:id')
  updateExpense(@CurrentUser() u: AuthedUser, @Param('id') id: string, @Body(new ValidationPipe({ whitelist: true })) dto: UpdateExpenseDto) {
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
    return this.svc.listExpenseCategories();
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Post('expense-categories')
  createExpenseCategory(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateExpenseCategoryDto) {
    return this.svc.createExpenseCategory(u, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Patch('expense-categories/:id')
  updateExpenseCategory(@CurrentUser() u: AuthedUser, @Param('id') id: string, @Body(new ValidationPipe({ whitelist: true })) dto: UpdateExpenseCategoryDto) {
    return this.svc.updateExpenseCategory(u, id, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('expenses.manage')
  @Delete('expense-categories/:id')
  deleteExpenseCategory(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteExpenseCategory(u, id);
  }

  // ---- الميزانية التخطيطية (منسق ميزانية الشركة — شريحة 6، 2026-12-08) ----
  // الحارس يفرض budget.view/manage على الخادم؛ المالك '*' يمر دائمًا.
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.view')
  @Get('budget-comparison')
  budgetComparison(@CurrentUser() u: AuthedUser, @Query('month') month?: string) {
    return this.svc.budgetComparison(u, month);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Post('budgets')
  createBudget(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateBudgetDto) {
    return this.svc.setBudget(u, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Patch('budgets/:id')
  updateBudget(@CurrentUser() u: AuthedUser, @Param('id') id: string, @Body(new ValidationPipe({ whitelist: true })) dto: UpdateBudgetDto) {
    return this.svc.updateBudget(u, id, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Delete('budgets/:id')
  deleteBudget(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.deleteBudget(u, id);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('budget.manage')
  @Post('budgets/copy')
  copyBudgets(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CopyBudgetsDto) {
    return this.svc.copyBudgets(u, dto);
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
  checkBudgetAlerts(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CheckBudgetAlertsDto) {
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
  imports: [PushModule, TypeOrmModule.forFeature([
    Order, OrderItem, Booking, BookableResource, Product, RefundRequest,
    PaymentReceipt, SubscriptionPayment, AdPayment, AdCampaign, Vendor,
    User, Courier, Delivery, AuditLog, AppConfig, PlatformCost, ExpenseCategory, Budget,
    BudgetAlert, Notification, RoleEntity, Employee,
  ])],
  providers: [FinanceService],
  controllers: [FinanceController],
  exports: [FinanceService],
})
export class FinanceModule {}
