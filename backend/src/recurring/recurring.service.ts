// الطلب الدوري المتكرر — «اشتراك الطلب الأسبوعي» (فكرة 4 من القسم (ب)
// في better-features-PROPOSAL.md، شريحة 6 — فرع feat-bf-recurring-order).
// يعيش جوه «سلاتي المحفوظة» في الواجهة (تبويب في «حسابي»)، مش قسم
// جديد على الرئيسية.
//
// قواعد الفلوس الصارمة (مثبتة بالاختبارات):
//  - لا خصم تلقائي أبدًا: المسودة ليست طلبًا ولا دفعًا — التأكيد
//    الصريح في كل مرة هو وحده ما ينشئ الطلب، عبر createOrder العادي
//    (فينتظر تأكيد الدفع بالإيصال كأي طلب عادي، ولا يتحرك أي مبلغ
//    عند التجهيز أو عند التأكيد نفسه).
//  - مهلة التأكيد 12 ساعة (RECURRING_DRAFT_CONFIRM_HOURS): بعدها
//    المسودة تنتهي ولا يتنفذ أي حاجة.
//  - الإلغاء يوقف المسودات الجاية فورًا.
//  - التوليد يركب على مؤقّت المهمة اليومية الموجود (R45): مهمة فاصلة
//    كل 15 دقيقة في SubscriptionSchedulerService — لا نظام جدولة جديد.
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { redactLogString } from '../observability';
import type { FencingContext } from '../reliability';
import { prepareNotification } from '../notification-copy';
import { RealtimeService } from '../push/push.module';
import { Optional } from '@nestjs/common';
import {
  ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR,
  isActivityFrozen,
} from '../commission-freeze';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { assertOwnerOrGranted } from '../rbac';
import {
  CATEGORY_DISABLED_MESSAGE_AR,
  isCategoryActive,
} from '../category-gates';
import { arabicDiagnosticError } from '../http-exception-filter';
import { Repository, Not, IsNull, DataSource } from 'typeorm';
import {
  IsString,
  IsOptional,
  IsInt,
  IsArray,
  IsIn,
  Min,
  Max,
  MaxLength,
  ValidateNested,
  ArrayMaxSize,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  RecurringOrder,
  RecurringOrderDraft,
  Vendor,
  Category,
  Product,
  Address,
  Notification,
  User,
  PaymentMethod,
  Order,
  availablePaymentMethods,
  paymentDetailForMethod,
  DIRECT_PAYMENT_METHODS,
} from '../entities';

/** Coverage1 P2-7/P2-10 bounds. */
export const MAX_ACTIVE_RECURRING_PER_USER = 50;
export const RECURRING_SWEEP_MAX_DRAFTS = 500;
export const RECURRING_SWEEP_MAX_DUE = 200;
import type { AuthedUser } from '../common';
import { CommerceService } from '../commerce/commerce.module';
import {
  checkRecurringInput,
  nextWeeklyRun,
  draftExpiresAt,
  isDraftExpired,
  RECURRING_DRAFT_CONFIRM_HOURS,
  WEEKDAY_AR,
} from './recurring-schedule';

/** R55 — نفس قاعدة باقي الوحدات: معرّف غير UUID يأخذ إجابة «غير
 *  موجود» الصادقة (404)، ولا يصل إلى Postgres فينفجر 500. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** طرق الدفع المدعومة (نفس اتحاد PaymentMethod في entities.ts). */
const PAYMENT_METHODS: PaymentMethod[] = [
  'vodafone_cash',
  'etisalat_cash',
  'orange_cash',
  'instapay',
  'bank_transfer',
  'cash_on_delivery',
  'cash_on_site',
];

export class RecurringItemDto {
  @IsString() @MaxLength(128) productId!: string;
  @IsInt() @Min(1) @Max(99) quantity!: number;
  @IsOptional() @IsString() @MaxLength(64) size?: string;
}
export class CreateRecurringOrderDto {
  @IsString() @MaxLength(60) name!: string;
  @IsString() @MaxLength(128) vendorId!: string;
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RecurringItemDto)
  @ArrayMaxSize(200)
  items!: RecurringItemDto[];
  @IsInt() @Min(0) @Max(6) dayOfWeek!: number;
  @IsString() @MaxLength(16) timeOfDay!: string;
  @IsOptional() @IsString() @MaxLength(128) addressId?: string;
  @IsOptional() @IsIn(['delivery', 'pickup']) deliveryType?: string;
  @IsOptional() @IsString() @MaxLength(255) paymentMethod?: string;
  /** Coverage1 P2-7: double-submit key — one subscription per key. */
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
export class ConfirmDraftDto {
  /** طريقة الدفع لهذا الطلب — إن غابت تُستخدم طريقة الاشتراك
   *  المفضلة، وإن غابت هي الأخرى فالتأكيد 400. */
  @IsOptional() @IsString() @MaxLength(255) paymentMethod?: string;
}

type SweepReport = {
  date: string;
  generated: { draftId: string; subscriptionId: string; userId: string }[];
  expired: { draftId: string; subscriptionId: string }[];
  skipped: { subscriptionId: string; reason: string }[];
  errors: string[];
  truncated?: boolean;
};

function presentSubscription(
  s: RecurringOrder,
  vendorName: string | null,
  pendingDrafts: number,
) {
  return {
    id: s.id,
    name: s.name,
    vendorId: s.vendorId,
    vendorName,
    items: s.items,
    dayOfWeek: s.dayOfWeek,
    dayNameAr: WEEKDAY_AR[s.dayOfWeek] ?? null,
    timeOfDay: s.timeOfDay,
    addressId: s.addressId ?? null,
    deliveryType: s.deliveryType,
    paymentMethod: s.paymentMethod ?? null,
    status: s.status,
    nextRunAt: s.nextRunAt,
    lastDraftAt: s.lastDraftAt ?? null,
    pendingDrafts,
    createdAt: s.createdAt,
  };
}
function presentDraft(d: RecurringOrderDraft, vendorName: string | null) {
  return {
    id: d.id,
    recurringOrderId: d.recurringOrderId,
    vendorId: d.vendorId,
    vendorName,
    items: d.items,
    subtotal: Number(d.subtotal),
    deliveryFee: Number(d.deliveryFee),
    total: Number(d.total),
    status: d.status,
    scheduledFor: d.scheduledFor,
    expiresAt: d.expiresAt,
    confirmedOrderId: d.confirmedOrderId ?? null,
    createdAt: d.createdAt,
  };
}

@Injectable()
export class RecurringService {
  constructor(
    @InjectRepository(RecurringOrder) private subs: Repository<RecurringOrder>,
    @InjectRepository(RecurringOrderDraft)
    private drafts: Repository<RecurringOrderDraft>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(Address) private addresses: Repository<Address>,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
    @InjectRepository(User) private users: Repository<User>,
    private commerce: CommerceService,
    @Optional() private realtime?: RealtimeService,
    @Optional() @InjectDataSource() private ds?: DataSource,
    // Coverage1 category gate; optional only for unit construction,
    // Nest injects it (module registers Category). Missing repo =
    // fail closed for create/generate.
    @Optional()
    @InjectRepository(Category)
    private cats?: Repository<Category>,
  ) {}

  private async vendorCategory(vendor: Vendor) {
    if (!this.cats || !vendor.categoryId) return null;
    return this.cats.findOne({ where: { id: vendor.categoryId } });
  }
  /** The vendor must actually offer the chosen method (same rule
   *  createOrder enforces at confirm — checked at subscribe time so
   *  a weekly draft is never born unconfirmable). */
  private assertVendorOffersMethod(
    vendor: Vendor,
    method: string | null,
    categorySlug: string | null,
  ) {
    if (!method) return;
    if (
      (method === 'cash_on_delivery' || method === 'cash_on_site') &&
      categorySlug === 'pharmacies'
    )
      throw new BadRequestException(
        'طلبات الصيدليات دفع مقدّم كامل بس — الدفع عند الاستلام مش متاح للصيدليات',
      );
    if ((DIRECT_PAYMENT_METHODS as string[]).includes(method)) {
      if (
        !paymentDetailForMethod(
          method as PaymentMethod,
          vendor.paymentDetails,
          vendor.enabledPaymentMethods,
        )
      )
        throw new BadRequestException(
          'النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية',
        );
      return;
    }
    if (
      (method === 'cash_on_delivery' || method === 'cash_on_site') &&
      !availablePaymentMethods(
        vendor.paymentDetails,
        vendor.enabledPaymentMethods,
      ).includes(method)
    )
      throw new BadRequestException(
        'النشاط ده مش بيوفّر طريقة الدفع دي — اختر طريقة تانية',
      );
  }

  // إشعار جرس للعميل (نفس نمط commerce/jobs: صف Notification — بلا دفع وبلا طلب).
  private async notify(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    // R4-D448/D446: نص نظيف + مرسل + وجهة في data — القناة كما هي
    // (جرس فقط؛ إضافة push قرار منتج لا يُنفَّذ صامتًا).
    const _prep = prepareNotification(userId, type, titleAr, bodyAr, data);
    await this.notifications.save(
      this.notifications.create({
        userId,
        type,
        titleAr: _prep.titleAr,
        bodyAr: _prep.bodyAr,
        data: _prep.data,
      }),
    );
    try {
      this.realtime?.emit(userId, {
        kind: 'notification',
        tag: type,
        at: Date.now(),
      });
    } catch {
      /* */
    }
  }

  /** تحقق من بنود سلة ضد تاجر: المنتج موجود، لنفس التاجر، ومتاح. */
  private async validateItems(
    vendorId: string,
    items: { productId: string; quantity: number; size?: string | null }[],
  ) {
    for (const it of items) {
      if (!UUID_RE.test(it.productId))
        throw new NotFoundException(`المنتج غير موجود عند النشاط ده`);
      const p = await this.products.findOne({
        where: { id: it.productId, vendorId },
      });
      if (!p) throw new NotFoundException(`المنتج غير موجود عند النشاط ده`);
      if (!p.isAvailable)
        throw new BadRequestException(`«${p.nameAr}» غير متوفر حاليًا`);
      // Coverage1 P2-7: a limited-stock item below the subscribed
      // quantity can never confirm — say so at subscribe time.
      if (
        (p.quantityType ?? 'limited') === 'limited' &&
        Number(p.stock) < it.quantity
      )
        throw new BadRequestException(
          `«${p.nameAr}» المتاح منه ${Number(p.stock)} بس — قلّل الكمية`,
        );
      const size = typeof it.size === 'string' ? it.size.trim() : '';
      if (
        size &&
        Array.isArray((p as Product & { sizes?: string[] }).sizes) &&
        (p as Product & { sizes?: string[] }).sizes!.length &&
        !(p as Product & { sizes?: string[] }).sizes!.includes(size)
      ) {
        throw new BadRequestException(
          `المقاس ${size} غير متوفر في «${p.nameAr}»`,
        );
      }
    }
  }

  /** Notify that can never fail the sweep/generation around it
   *  (Coverage1 P2-10: a bell failure after the draft saved used to
   *  be recorded as a generation error). */
  private async notifySafe(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    try {
      await this.notify(userId, type, titleAr, bodyAr, data);
    } catch (e) {
      console.error(
        '[recurring] notify failed:',
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
    }
  }

  // أنشئ اشتراكًا دوريًا أسبوعيًا (العميل نفسه — من «سلاتي المحفوظة»).
  async create(user: AuthedUser, dto: CreateRecurringOrderDto) {
    const checked = checkRecurringInput(dto);
    if (!checked.ok) throw new BadRequestException(checked.message);
    const v = checked.value;
    if (
      v.paymentMethod &&
      !(PAYMENT_METHODS as string[]).includes(v.paymentMethod)
    ) {
      throw new BadRequestException('طريقة الدفع غير مدعومة');
    }
    if (!UUID_RE.test(v.vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: v.vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    if (vendor.status === 'suspended')
      throw new BadRequestException(
        'النشاط موقوف مؤقتًا — صلاحيات التاجر واقفة دلوقتي',
      );
    // تجميد النشاط (أحمد 2026-12-11): لا طلبات دورية جديدة لنشاط مجمّد.
    if (isActivityFrozen(vendor))
      throw new BadRequestException(ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR);
    if (vendor.status !== 'approved')
      throw new BadRequestException('النشاط لسه مش معتمد');
    const cat = await this.vendorCategory(vendor);
    if (!isCategoryActive(cat))
      throw new BadRequestException(
        'القسم ده معطّل حاليًا — مش متاح للطلب الدوري دلوقتي',
      );
    this.assertVendorOffersMethod(
      vendor,
      v.paymentMethod ?? null,
      cat?.slug ?? null,
    );
    if (v.addressId) {
      if (!UUID_RE.test(v.addressId))
        throw new NotFoundException('العنوان غير موجود');
      const addr = await this.addresses.findOne({
        where: { id: v.addressId, userId: user.id },
      });
      if (!addr) throw new NotFoundException('العنوان غير موجود');
    }
    await this.validateItems(v.vendorId, v.items);
    const idempotencyKey = dto.idempotencyKey?.trim() || null;
    if (idempotencyKey) {
      const existing = await this.subs.findOne({
        where: { userId: user.id, idempotencyKey },
      });
      if (existing)
        return {
          ...presentSubscription(existing, vendor.nameAr, 0),
          already: true,
        };
    }
    // Coverage1 P2-7 cap: active subscriptions per customer.
    if (typeof this.subs.count === 'function') {
      const active = await this.subs.count({
        where: { userId: user.id, status: 'active' },
      });
      if (active >= MAX_ACTIVE_RECURRING_PER_USER)
        throw new BadRequestException(
          `وصلت لأقصى عدد طلبات دورية نشطة (${MAX_ACTIVE_RECURRING_PER_USER}) — ألغِ واحد الأول`,
        );
    }
    let saved: RecurringOrder;
    try {
      saved = await this.subs.save(
        this.subs.create({
          userId: user.id,
          vendorId: v.vendorId,
          name: v.name,
          items: v.items,
          dayOfWeek: v.dayOfWeek,
          timeOfDay: v.timeOfDay,
          addressId: v.addressId,
          deliveryType: v.deliveryType,
          paymentMethod: (v.paymentMethod as PaymentMethod | null) ?? null,
          status: 'active',
          nextRunAt: nextWeeklyRun(v.dayOfWeek, v.timeOfDay),
          idempotencyKey,
        }),
      );
    } catch (e) {
      if (idempotencyKey && (e as { code?: string })?.code === '23505') {
        const existing = await this.subs.findOne({
          where: { userId: user.id, idempotencyKey },
        });
        if (existing)
          return {
            ...presentSubscription(existing, vendor.nameAr, 0),
            already: true,
          };
      }
      throw e;
    }
    return presentSubscription(saved, vendor.nameAr, 0);
  }

  // اشتراكات العميل الدورية (مع اسم التاجر وعدد مسوداته المعلقة).
  async listMine(user: AuthedUser) {
    const list = await this.subs.find({
      where: { userId: user.id },
      order: { createdAt: 'DESC' },
      take: 100,
    });
    if (!list.length) return [];
    const vendors = await this.vendors.find({
      where: [...new Set(list.map((s) => s.vendorId))].map((id) => ({ id })),
    });
    const byId = new Map(vendors.map((v) => [v.id, v.nameAr]));
    const pending = await this.drafts.find({
      where: list.map((s) => ({
        recurringOrderId: s.id,
        status: 'pending' as const,
      })),
    });
    const counts = new Map<string, number>();
    for (const d of pending)
      counts.set(d.recurringOrderId, (counts.get(d.recurringOrderId) ?? 0) + 1);
    return list.map((s) =>
      presentSubscription(
        s,
        byId.get(s.vendorId) ?? null,
        counts.get(s.id) ?? 0,
      ),
    );
  }

  // اشتراك واحد (صاحبه أو المالك فقط).
  async getOne(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id))
      throw new NotFoundException('الطلب المتكرر غير موجود');
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('الطلب المتكرر غير موجود');
    // Coverage1 P2-9: a stranger gets the same 404 as a missing id
    // (403 confirmed the subscription exists — enumeration).
    if (user.role !== 'admin' && s.userId !== user.id)
      throw new NotFoundException('الطلب المتكرر غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: s.vendorId } });
    const pending = await this.drafts.count({
      where: { recurringOrderId: s.id, status: 'pending' },
    });
    return presentSubscription(s, vendor?.nameAr ?? null, pending);
  }

  // مسودات العميل بانتظار التأكيد (المعلقة التي لم تنتهِ مهلتها بعد).
  async listMyDrafts(user: AuthedUser) {
    const list = await this.drafts.find({
      where: { userId: user.id, status: 'pending' },
      order: { expiresAt: 'ASC' },
      take: 100,
    });
    const live = list.filter((d) => !isDraftExpired(d.expiresAt));
    if (!live.length) return [];
    const vendors = await this.vendors.find({
      where: [...new Set(live.map((d) => d.vendorId))].map((id) => ({ id })),
    });
    const byId = new Map(vendors.map((v) => [v.id, v.nameAr]));
    return live.map((d) => presentDraft(d, byId.get(d.vendorId) ?? null));
  }

  /** ألغِ اشتراكًا دوريًا (صاحبه أو المالك): يوقف المسودات الجاية
   *  فورًا — والمسودات المعلقة تُلغى معه، فلا تأكيد متأخر ينفذ طلبًا
   *  من اشتراك ملغى. */
  async cancel(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id))
      throw new NotFoundException('الطلب المتكرر غير موجود');
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('الطلب المتكرر غير موجود');
    if (user.role !== 'admin' && s.userId !== user.id)
      throw new NotFoundException('الطلب المتكرر غير موجود');
    if (s.status === 'cancelled') return presentSubscription(s, null, 0);
    // Phase4 workflow2: conditional claim — a plain save raced a
    // concurrent confirmDraft (its save resurrected the cancelled
    // draft to 'confirmed' after an order was created from a
    // cancelled subscription) and a double-cancel re-notified.
    const claimed = await this.subs.update(
      { id: s.id, status: Not('cancelled' as const) },
      { status: 'cancelled' },
    );
    if (!claimed.affected) return presentSubscription(s, null, 0);
    s.status = 'cancelled';
    const pending = await this.drafts.find({
      where: { recurringOrderId: s.id, status: 'pending' },
    });
    for (const d of pending) {
      // Only a still-pending draft cancels; one claimed by a
      // concurrent confirm (status 'confirmed') is that confirm's.
      await this.drafts.update(
        { id: d.id, status: 'pending' },
        { status: 'cancelled' },
      );
    }
    const vendor = await this.vendors.findOne({ where: { id: s.vendorId } });
    return presentSubscription(s, vendor?.nameAr ?? null, 0);
  }

  /** أكّد مسودة صراحة (العميل نفسه): هذه هي الموافقة الوحيدة التي
   *  تنشئ طلبًا. التأكيد ينشئ طلبًا عاديًا عبر createOrder — فينتظر
   *  تأكيد الدفع بالإيصال كأي طلب، ولا يُخصم أي مبلغ هنا. مسودة
   *  منتهية المهلة أو ملغاة لا تؤكد أبدًا. */
  async confirmDraft(user: AuthedUser, draftId: string, dto: ConfirmDraftDto) {
    if (!UUID_RE.test(draftId))
      throw new NotFoundException('المسودة غير موجودة');
    const d = await this.drafts.findOne({ where: { id: draftId } });
    if (!d) throw new NotFoundException('المسودة غير موجودة');
    // Coverage1 P1-4: confirming is the CUSTOMER's money act — the
    // owner/admin may read/cancel administratively, but may never
    // confirm someone else's draft (that created an order in the
    // admin's name delivered to the customer's address). A stranger
    // (admin included) gets the missing-draft 404.
    if (d.userId !== user.id) throw new NotFoundException('المسودة غير موجودة');
    if (d.status === 'confirmed' && d.confirmedOrderId)
      throw new BadRequestException('المسودة مؤكدة بالفعل');
    if (d.status === 'confirmed' && !d.confirmedOrderId) {
      // Coverage1 P2-9 stuck-draft recovery: a crash between the
      // claim and the link left confirmed-without-order forever.
      // If the order actually landed (same deterministic
      // idempotency key), link it; if it never landed and the
      // draft is still live, release the claim and fall through to
      // a normal confirm; if it expired unlanded, expire it.
      const updatedMs = d.updatedAt ? new Date(d.updatedAt).getTime() : 0;
      if (updatedMs && Date.now() - updatedMs < 2 * 60_000)
        throw new ConflictException('المسودة جاري تأكيدها دلوقتي — استنى لحظة');
      let priorOrder: Order | null = null;
      if (this.ds && typeof this.ds.getRepository === 'function') {
        priorOrder = await this.ds
          .getRepository(Order)
          .findOne({
            where: {
              userId: user.id,
              idempotencyKey: `recurring-draft:${d.id}`,
            },
          })
          .catch(() => null);
      }
      if (priorOrder) {
        await this.drafts.update(
          { id: d.id, status: 'confirmed' },
          { confirmedOrderId: priorOrder.id },
        );
        d.confirmedOrderId = priorOrder.id;
        const vendor = await this.vendors.findOne({
          where: { id: d.vendorId },
        });
        return {
          draft: presentDraft(d, vendor?.nameAr ?? null),
          order: priorOrder,
          recovered: true,
        };
      }
      if (isDraftExpired(d.expiresAt)) {
        await this.drafts.update(
          { id: d.id, status: 'confirmed', confirmedOrderId: IsNull() },
          { status: 'expired' },
        );
        throw new BadRequestException(
          'انتهت مهلة تأكيد المسودة (12 ساعة) — ستتجهز مسودة جديدة في الموعد الجاي',
        );
      }
      const released = await this.drafts.update(
        { id: d.id, status: 'confirmed', confirmedOrderId: IsNull() },
        { status: 'pending' },
      );
      if (!released.affected)
        throw new ConflictException('المسودة اتحسمت أصلًا — أكّدت أو أُلغيت');
      d.status = 'pending';
    }
    if (d.status === 'cancelled')
      throw new BadRequestException('المسودة ملغاة — الاشتراك الدوري أُلغي');
    if (d.status === 'expired' || isDraftExpired(d.expiresAt)) {
      // Gap ops F: CAS, never a full save — a concurrent cancel
      // must not be overwritten back to 'expired' (or vice versa).
      if (d.status === 'pending') {
        await this.drafts.update(
          { id: d.id, status: 'pending' },
          { status: 'expired' },
        );
        d.status = 'expired';
      }
      throw new BadRequestException(
        'انتهت مهلة تأكيد المسودة (12 ساعة) — ستتجهز مسودة جديدة في الموعد الجاي',
      );
    }
    const sub = await this.subs.findOne({ where: { id: d.recurringOrderId } });
    if (!sub || sub.status !== 'active')
      throw new BadRequestException('الاشتراك الدوري غير نشط');
    const method = dto.paymentMethod?.trim() || sub.paymentMethod || null;
    if (!method) throw new BadRequestException('اختر طريقة الدفع لتأكيد الطلب');
    if (!(PAYMENT_METHODS as string[]).includes(method)) {
      throw new BadRequestException('طريقة الدفع غير مدعومة');
    }
    // Phase4 workflow2 (HIGH): claim the draft atomically BEFORE
    // createOrder. The old check-then-create-then-save let a
    // double-tap / offline replay create TWO orders from one draft,
    // and a concurrent cancel was overwritten back to 'confirmed'.
    // The deterministic idempotencyKey is the second line: even a
    // crash between order-create and the link update replays to the
    // same order, never a second one. On createOrder failure the
    // claim reverts (only while still unlinked) so the draft stays
    // confirmable until expiry, as before.
    const claim = await this.drafts.update(
      { id: d.id, status: 'pending' },
      { status: 'confirmed' },
    );
    if (!claim.affected) {
      throw new ConflictException('المسودة اتحسمت أصلًا — أكّدت أو أُلغيت');
    }
    let order: { id: string };
    try {
      // createOrder يعيد التحقق من كل شيء حيًا (التاجر معتمد، المخزون،
      // الأسعار، المقاس) ويعيد التسعير — لقطة المسودة للعرض فقط.
      order = await this.commerce.createOrder(user, {
        vendorId: d.vendorId,
        items: d.items.map((it) => ({
          productId: it.productId,
          quantity: it.quantity,
          size: it.size ?? undefined,
        })),
        addressId: sub.addressId ?? undefined,
        deliveryType: sub.deliveryType,
        paymentMethod: method as PaymentMethod,
        idempotencyKey: `recurring-draft:${d.id}`,
      });
    } catch (e) {
      await this.drafts
        .update(
          { id: d.id, status: 'confirmed', confirmedOrderId: IsNull() },
          { status: 'pending' },
        )
        .catch(() => undefined);
      throw e;
    }
    d.status = 'confirmed';
    d.confirmedOrderId = order.id;
    await this.drafts.update(
      { id: d.id, status: 'confirmed' },
      { confirmedOrderId: order.id },
    );
    const vendor = await this.vendors.findOne({ where: { id: d.vendorId } });
    return { draft: presentDraft(d, vendor?.nameAr ?? null), order };
  }

  /** تشغيل يدوي لجولة المسودات: المالك أو ممنوح كود المسار
   *  ops.view (تفويض منصة — ops.view كود منصة فالمقيّد بنطاق
   *  نشاط لا يمر). يمرر إلى sweep؛ غيرهما 403. */
  async runSweep(user: AuthedUser, now: Date = new Date()) {
    if (this.ds) {
      try {
        await assertOwnerOrGranted(this.ds, user, ['ops.view']);
      } catch {
        throw new ForbiddenException(
          'تشغيل توليد الطلبات المتكررة لمالك المنصة بس',
        );
      }
    } else if (user.role !== 'admin') {
      // No DataSource only in direct unit construction; Nest always
      // injects it, so production never takes this branch.
      throw new ForbiddenException(
        'تشغيل توليد الطلبات المتكررة لمالك المنصة بس',
      );
    }
    return this.sweep(now);
  }

  /** جولة توليد المسودات + إنهاء المنتهية — تركب على مؤقّت المهمة
   *  اليومية الموجود (مهمة فاصلة كل 15 دقيقة، مثل تصعيد الإيصالات).
   *  لا ترمي أبدًا: خطأ اشتراك واحد يُسجل ويُكمل الباقي. لا تنشئ
   *  طلبًا ولا تخصم شيئًا — المسودة + إشعار فقط. */
  async sweep(
    now: Date = new Date(),
    ctx?: FencingContext,
  ): Promise<SweepReport> {
    const report: SweepReport = {
      date: now.toISOString(),
      generated: [],
      expired: [],
      skipped: [],
      errors: [],
    };
    try {
      // (1) إنهاء المسودات المعلقة التي انتهت مهلتها (12 ساعة).
      // Coverage1 P2-10: bounded batches — a long outage backlog
      // drains over successive 15-minute sweeps, never one giant run.
      const pending = await this.drafts.find({
        where: { status: 'pending' },
        order: { expiresAt: 'ASC' },
        take: RECURRING_SWEEP_MAX_DRAFTS,
      });
      if (pending.length >= RECURRING_SWEEP_MAX_DRAFTS) report.truncated = true;
      for (const d of pending) {
        ctx?.assertCurrent();
        if (isDraftExpired(d.expiresAt, now)) {
          // Gap ops F: claim pending -> expired atomically. The
          // old full-row save resurrected a draft cancelled (or
          // confirmed) during the sweep back to 'expired'.
          const claim = await this.drafts.update(
            { id: d.id, status: 'pending' },
            { status: 'expired' },
          );
          if (claim.affected) {
            d.status = 'expired';
            report.expired.push({
              draftId: d.id,
              subscriptionId: d.recurringOrderId,
            });
          }
        }
      }
      // (2) توليد مسودات الاشتراكات النشطة التي حان موعدها.
      const dueQb = this.subs
        .createQueryBuilder('s')
        .where('s.status = :st', { st: 'active' })
        .andWhere('s.nextRunAt <= :now', { now })
        .orderBy('s.nextRunAt', 'ASC');
      if (typeof dueQb.take === 'function') dueQb.take(RECURRING_SWEEP_MAX_DUE);
      const due = await dueQb.getMany();
      if (due.length >= RECURRING_SWEEP_MAX_DUE) report.truncated = true;
      for (const sub of due) {
        ctx?.assertCurrent();
        try {
          await this.generateOne(sub, now, report, ctx);
        } catch (e: unknown) {
          if (ctx && !ctx.isCurrent()) throw e;
          console.error(
            `[recurring-sweep] subscription ${sub.id} failed:`,
            redactLogString(e instanceof Error ? e.message : String(e)),
          );
          report.errors.push(arabicDiagnosticError(`اشتراك متكرر ${sub.id}`));
        }
      }
    } catch (e: unknown) {
      // P1-2: fencing loss aborts (never swallowed into the report).
      if (ctx && !ctx.isCurrent()) throw e;
      console.error(
        '[recurring-sweep] sweep failed:',
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
      report.errors.push(arabicDiagnosticError('جولة الطلبات المتكررة'));
    }
    return report;
  }

  /** جهّز مسودة واحدة (أو تخطَّ هذا الأسبوع مع تقديم الموعد). تقديم
   *  nextRunAt يحدث في كل مسار — حتى التخطي — حتى لا تعيد الجولة
   *  المحاولة كل 15 دقيقة لنفس الأسبوع. */
  private async generateOne(
    sub: RecurringOrder,
    now: Date,
    report: SweepReport,
    ctx?: FencingContext,
  ) {
    ctx?.assertCurrent();
    // Gap ops F (2026-12-17): advancing nextRunAt is a CAS on the
    // still-active subscription at the run time read by the sweep.
    // The old full-row save resurrected a subscription cancelled
    // during the sweep back to 'active' (and the draft generated
    // below then confirmed into a real order). Returns false when
    // the subscription was cancelled/changed concurrently — the
    // caller must generate nothing and notify nobody.
    const advance = async (
      extra: Record<string, unknown> = {},
    ): Promise<boolean> => {
      ctx?.assertCurrent();
      const nextRunAt = nextWeeklyRun(sub.dayOfWeek, sub.timeOfDay, now);
      const claim = await this.subs.update(
        { id: sub.id, status: 'active', nextRunAt: sub.nextRunAt },
        { nextRunAt, ...extra },
      );
      if (!claim.affected) return false;
      sub.nextRunAt = nextRunAt;
      return true;
    };
    // مسودة معلقة موجودة بالفعل: لا مسودة ثانية لنفس الأسبوع.
    const existing = await this.drafts.findOne({
      where: { recurringOrderId: sub.id, status: 'pending' },
    });
    if (existing && !isDraftExpired(existing.expiresAt, now)) {
      await advance();
      return;
    }
    if (existing) {
      await this.drafts.update(
        { id: existing.id, status: 'pending' },
        { status: 'expired' },
      );
    }
    const vendor = await this.vendors.findOne({ where: { id: sub.vendorId } });
    if (!vendor || vendor.status !== 'approved') {
      if (await advance()) {
        report.skipped.push({
          subscriptionId: sub.id,
          reason: 'vendor-not-approved',
        });
      }
      return;
    }
    // Coverage1 P2-8: frozen vendor / disabled category — no draft
    // that can only fail at confirm; skip the week and say why.
    const genCat = await this.vendorCategory(vendor);
    if (isActivityFrozen(vendor) || !isCategoryActive(genCat)) {
      if (!(await advance())) return;
      report.skipped.push({
        subscriptionId: sub.id,
        reason: isActivityFrozen(vendor)
          ? 'vendor-frozen'
          : 'category-disabled',
      });
      await this.notifySafe(
        sub.userId,
        'recurring-order',
        'تعذّر تجهيز طلبك الأسبوعي',
        `تعذّر تجهيز طلبك الأسبوعي «${sub.name}» من «${vendor.nameAr}» لأن النشاط غير متاح للطلب حاليًا — سيُعاد تجهيزه في الموعد الجاي.`,
        { subscriptionId: sub.id, vendorId: sub.vendorId },
      );
      return;
    }
    if (sub.addressId) {
      // Coverage1 P2-8: the saved address must still belong to the
      // subscriber — an id alone could price/deliver to a stranger.
      const addr = await this.addresses.findOne({
        where: { id: sub.addressId, userId: sub.userId },
      });
      if (!addr) {
        if (!(await advance())) return;
        report.skipped.push({
          subscriptionId: sub.id,
          reason: 'address-missing',
        });
        await this.notifySafe(
          sub.userId,
          'recurring-order',
          'تعذّر تجهيز طلبك الأسبوعي',
          `تعذّر تجهيز طلبك الأسبوعي «${sub.name}» لأن عنوان التوصيل المحفوظ لم يعد موجودًا — حدّث عنوان الاشتراك من «سلاتي المحفوظة».`,
          { subscriptionId: sub.id, vendorId: sub.vendorId },
        );
        return;
      }
    }
    const products = await this.products.find({
      where: sub.items.map((it) => ({
        id: it.productId,
        vendorId: sub.vendorId,
      })),
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    const missing = sub.items.find(
      (it) => !byId.get(it.productId) || !byId.get(it.productId)!.isAvailable,
    );
    if (missing) {
      if (!(await advance())) return;
      report.skipped.push({
        subscriptionId: sub.id,
        reason: 'items-unavailable',
      });
      await this.notifySafe(
        sub.userId,
        'recurring-order',
        'تعذّر تجهيز طلبك الأسبوعي',
        `تعذّر تجهيز طلبك الأسبوعي «${sub.name}» من «${vendor.nameAr}» لأن صنفًا فيه غير متوفر حاليًا — سيُعاد تجهيزه في الموعد الجاي.`,
        { subscriptionId: sub.id, vendorId: sub.vendorId },
      );
      return;
    }
    const items = sub.items.map((it) => {
      const p = byId.get(it.productId)!;
      const price = Number(p.price);
      return {
        productId: p.id,
        nameSnapshot: p.nameAr,
        nameSnapshotEn: p.nameEn ?? null,
        priceSnapshot: price,
        quantity: it.quantity,
        size: it.size ?? null,
        total: price * it.quantity,
      };
    });
    const subtotal =
      Math.round(items.reduce((sum, it) => sum + it.total, 0) * 100) / 100;
    let deliveryFee = 0;
    if (sub.deliveryType !== 'pickup') {
      try {
        // Coverage1 P2-8: quote as the subscriber's REAL account
        // (role read from the DB), never a fabricated customer.
        const owner = await this.users
          .findOne({ where: { id: sub.userId } })
          .catch(() => null);
        const q = await this.commerce.quoteDeliveryFees(
          {
            id: sub.userId,
            sub: sub.userId,
            phone: owner?.phone ?? null,
            role: owner?.role ?? 'customer',
          },
          { vendorIds: [sub.vendorId], addressId: sub.addressId ?? undefined },
        );
        deliveryFee = Number(q.totalFee ?? 0);
        if (!Number.isFinite(deliveryFee) || deliveryFee < 0)
          throw new Error('invalid delivery fee quote');
      } catch (e) {
        // Coverage1 P1-5: a failed quote must never present a
        // fee-less total as the price. Retry on the next sweep
        // (nextRunAt untouched) for up to the 12h confirm window;
        // after that, skip the week honestly with a notice.
        const scheduledMs = new Date(sub.nextRunAt).getTime();
        if (
          now.getTime() - scheduledMs <
          RECURRING_DRAFT_CONFIRM_HOURS * 3600_000
        ) {
          report.skipped.push({
            subscriptionId: sub.id,
            reason: 'delivery-quote-failed-retry',
          });
          console.error(
            `[recurring-sweep] delivery quote failed for ${sub.id}, will retry:`,
            redactLogString(e instanceof Error ? e.message : String(e)),
          );
          return;
        }
        if (!(await advance())) return;
        report.skipped.push({
          subscriptionId: sub.id,
          reason: 'delivery-quote-failed',
        });
        await this.notifySafe(
          sub.userId,
          'recurring-order',
          'تعذّر تجهيز طلبك الأسبوعي',
          `تعذّر تجهيز طلبك الأسبوعي «${sub.name}» من «${vendor.nameAr}» لأن رسوم التوصيل لم تُحسب — سيُعاد تجهيزه في الموعد الجاي من غير أي خصم.`,
          { subscriptionId: sub.id, vendorId: sub.vendorId },
        );
        return;
      }
    }
    deliveryFee = Math.round(deliveryFee * 100) / 100;
    // Coverage1 P1-5: the displayed total INCLUDES delivery.
    const total = Math.round((subtotal + deliveryFee) * 100) / 100;
    // Claim the week first: if the subscription was cancelled
    // while this sweep priced the draft, generate nothing. (A
    // draft-save failure after the claim skips this week — the
    // same advance-on-skip rule every other path here follows.)
    const scheduledFor = sub.nextRunAt;
    // C3: a draft already generated for this exact scheduled run
    // (crash/retry) must not duplicate.
    const sameRun = await this.drafts
      .findOne({
        where: { recurringOrderId: sub.id, scheduledFor },
      })
      .catch(() => null);
    if (sameRun) {
      await advance();
      return;
    }
    await ctx?.verifyCurrent();
    if (!(await advance({ lastDraftAt: now }))) return;
    sub.lastDraftAt = now;
    ctx?.assertCurrent();
    const draft = await this.drafts.save(
      this.drafts.create({
        recurringOrderId: sub.id,
        userId: sub.userId,
        vendorId: sub.vendorId,
        items,
        subtotal,
        deliveryFee,
        total,
        status: 'pending',
        scheduledFor,
        expiresAt: draftExpiresAt(now),
      }),
    );
    ctx?.assertCurrent();
    report.generated.push({
      draftId: draft.id,
      subscriptionId: sub.id,
      userId: sub.userId,
    });
    await this.notifySafe(
      sub.userId,
      'recurring-order',
      'طلبك الأسبوعي جاهز للتأكيد',
      `طلبك الأسبوعي «${sub.name}» من «${vendor.nameAr}» جاهز — أكّده خلال ${RECURRING_DRAFT_CONFIRM_HOURS} ساعة ليتنفذ، وإلا تنتهي المسودة تلقائيًا من غير أي خصم.`,
      {
        draftId: draft.id,
        subscriptionId: sub.id,
        vendorId: sub.vendorId,
        merchantName: vendor.nameAr,
      },
    );
  }
}
