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
  Module, Injectable, Controller, Get, Post, Patch, Param, Body,
  UseGuards, NotFoundException, ForbiddenException, BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsString, IsOptional, IsInt, IsArray, IsIn, Min, Max, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import {
  RecurringOrder, RecurringOrderDraft, Vendor, Product, Address,
  Notification, User, PaymentMethod,
} from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';
import { CommerceService } from '../commerce/commerce.module';
import {
  checkRecurringInput, nextWeeklyRun, draftExpiresAt, isDraftExpired,
  RECURRING_DRAFT_CONFIRM_HOURS, WEEKDAY_AR,
} from './recurring-schedule';

/** R55 — نفس قاعدة باقي الوحدات: معرّف غير UUID يأخذ إجابة «غير
 *  موجود» الصادقة (404)، ولا يصل إلى Postgres فينفجر 500. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** طرق الدفع المدعومة (نفس اتحاد PaymentMethod في entities.ts). */
const PAYMENT_METHODS: PaymentMethod[] = [
  'vodafone_cash', 'etisalat_cash', 'orange_cash',
  'instapay', 'bank_transfer', 'cash_on_delivery', 'cash_on_site',
];

export class RecurringItemDto {
  @IsString() productId!: string;
  @IsInt() @Min(1) @Max(99) quantity!: number;
  @IsOptional() @IsString() size?: string;
}
export class CreateRecurringOrderDto {
  @IsString() @MaxLength(60) name!: string;
  @IsString() vendorId!: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => RecurringItemDto) items!: RecurringItemDto[];
  @IsInt() @Min(0) @Max(6) dayOfWeek!: number;
  @IsString() timeOfDay!: string;
  @IsOptional() @IsString() addressId?: string;
  @IsOptional() @IsIn(['delivery', 'pickup']) deliveryType?: string;
  @IsOptional() @IsString() paymentMethod?: string;
}
export class ConfirmDraftDto {
  /** طريقة الدفع لهذا الطلب — إن غابت تُستخدم طريقة الاشتراك
   *  المفضلة، وإن غابت هي الأخرى فالتأكيد 400. */
  @IsOptional() @IsString() paymentMethod?: string;
}

type SweepReport = {
  date: string;
  generated: { draftId: string; subscriptionId: string; userId: string }[];
  expired: { draftId: string; subscriptionId: string }[];
  skipped: { subscriptionId: string; reason: string }[];
  errors: string[];
};

function presentSubscription(
  s: RecurringOrder, vendorName: string | null, pendingDrafts: number,
) {
  return {
    id: s.id, name: s.name, vendorId: s.vendorId, vendorName,
    items: s.items, dayOfWeek: s.dayOfWeek,
    dayNameAr: WEEKDAY_AR[s.dayOfWeek] ?? null, timeOfDay: s.timeOfDay,
    addressId: s.addressId ?? null, deliveryType: s.deliveryType,
    paymentMethod: s.paymentMethod ?? null, status: s.status,
    nextRunAt: s.nextRunAt, lastDraftAt: s.lastDraftAt ?? null,
    pendingDrafts, createdAt: s.createdAt,
  };
}
function presentDraft(d: RecurringOrderDraft, vendorName: string | null) {
  return {
    id: d.id, recurringOrderId: d.recurringOrderId, vendorId: d.vendorId,
    vendorName, items: d.items, subtotal: Number(d.subtotal),
    deliveryFee: Number(d.deliveryFee), total: Number(d.total),
    status: d.status, scheduledFor: d.scheduledFor, expiresAt: d.expiresAt,
    confirmedOrderId: d.confirmedOrderId ?? null, createdAt: d.createdAt,
  };
}

@Injectable()
export class RecurringService {
  constructor(
    @InjectRepository(RecurringOrder) private subs: Repository<RecurringOrder>,
    @InjectRepository(RecurringOrderDraft) private drafts: Repository<RecurringOrderDraft>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(Address) private addresses: Repository<Address>,
    @InjectRepository(Notification) private notifications: Repository<Notification>,
    @InjectRepository(User) private users: Repository<User>,
    private commerce: CommerceService,
  ) {}

  // إشعار جرس للعميل (نفس نمط commerce/jobs: صف Notification — بلا دفع وبلا طلب).
  private async notify(userId: string, type: string, titleAr: string, bodyAr: string, data: Record<string, unknown> = {}) {
    await this.notifications.save(this.notifications.create({ userId, type, titleAr, bodyAr, data }));
  }

  /** تحقق من بنود سلة ضد تاجر: المنتج موجود، لنفس التاجر، ومتاح. */
  private async validateItems(vendorId: string, items: { productId: string; quantity: number; size?: string | null }[]) {
    for (const it of items) {
      if (!UUID_RE.test(it.productId)) throw new NotFoundException(`Product ${it.productId} not found for this vendor`);
      const p = await this.products.findOne({ where: { id: it.productId, vendorId } });
      if (!p) throw new NotFoundException(`Product ${it.productId} not found for this vendor`);
      if (!p.isAvailable) throw new BadRequestException(`«${p.nameAr}» غير متوفر حاليًا`);
      const size = typeof it.size === 'string' ? it.size.trim() : '';
      if (size && Array.isArray((p as Product & { sizes?: string[] }).sizes)
        && (p as Product & { sizes?: string[] }).sizes!.length
        && !(p as Product & { sizes?: string[] }).sizes!.includes(size)) {
        throw new BadRequestException(`Size ${size} is not available for ${p.nameAr}`);
      }
    }
  }

  // أنشئ اشتراكًا دوريًا أسبوعيًا (العميل نفسه — من «سلاتي المحفوظة»).
  async create(user: AuthedUser, dto: CreateRecurringOrderDto) {
    const checked = checkRecurringInput(dto);
    if (!checked.ok) throw new BadRequestException(checked.message);
    const v = checked.value;
    if (v.paymentMethod && !(PAYMENT_METHODS as string[]).includes(v.paymentMethod)) {
      throw new BadRequestException('طريقة الدفع غير مدعومة');
    }
    if (!UUID_RE.test(v.vendorId)) throw new NotFoundException('Vendor not found');
    const vendor = await this.vendors.findOne({ where: { id: v.vendorId } });
    if (!vendor) throw new NotFoundException('Vendor not found');
    if (vendor.status === 'suspended') throw new BadRequestException('Vendor is suspended');
    if (vendor.status !== 'approved') throw new BadRequestException('Vendor is not approved yet');
    if (v.addressId) {
      if (!UUID_RE.test(v.addressId)) throw new NotFoundException('Address not found');
      const addr = await this.addresses.findOne({ where: { id: v.addressId, userId: user.id } });
      if (!addr) throw new NotFoundException('Address not found');
    }
    await this.validateItems(v.vendorId, v.items);
    const saved = await this.subs.save(this.subs.create({
      userId: user.id, vendorId: v.vendorId, name: v.name, items: v.items,
      dayOfWeek: v.dayOfWeek, timeOfDay: v.timeOfDay,
      addressId: v.addressId, deliveryType: v.deliveryType,
      paymentMethod: (v.paymentMethod as PaymentMethod | null) ?? null,
      status: 'active', nextRunAt: nextWeeklyRun(v.dayOfWeek, v.timeOfDay),
    }));
    return presentSubscription(saved, vendor.nameAr, 0);
  }

  // اشتراكات العميل الدورية (مع اسم التاجر وعدد مسوداته المعلقة).
  async listMine(user: AuthedUser) {
    const list = await this.subs.find({ where: { userId: user.id }, order: { createdAt: 'DESC' } });
    if (!list.length) return [];
    const vendors = await this.vendors.find({ where: [...new Set(list.map((s) => s.vendorId))].map((id) => ({ id })) });
    const byId = new Map(vendors.map((v) => [v.id, v.nameAr]));
    const pending = await this.drafts.find({
      where: list.map((s) => ({ recurringOrderId: s.id, status: 'pending' as const })),
    });
    const counts = new Map<string, number>();
    for (const d of pending) counts.set(d.recurringOrderId, (counts.get(d.recurringOrderId) ?? 0) + 1);
    return list.map((s) => presentSubscription(s, byId.get(s.vendorId) ?? null, counts.get(s.id) ?? 0));
  }

  // اشتراك واحد (صاحبه أو المالك فقط).
  async getOne(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('Recurring order not found');
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Recurring order not found');
    if (user.role !== 'admin' && s.userId !== user.id) throw new ForbiddenException('Not your recurring order');
    const vendor = await this.vendors.findOne({ where: { id: s.vendorId } });
    const pending = await this.drafts.count({ where: { recurringOrderId: s.id, status: 'pending' } });
    return presentSubscription(s, vendor?.nameAr ?? null, pending);
  }

  // مسودات العميل بانتظار التأكيد (المعلقة التي لم تنتهِ مهلتها بعد).
  async listMyDrafts(user: AuthedUser) {
    const list = await this.drafts.find({ where: { userId: user.id, status: 'pending' }, order: { expiresAt: 'ASC' } });
    const live = list.filter((d) => !isDraftExpired(d.expiresAt));
    if (!live.length) return [];
    const vendors = await this.vendors.find({ where: [...new Set(live.map((d) => d.vendorId))].map((id) => ({ id })) });
    const byId = new Map(vendors.map((v) => [v.id, v.nameAr]));
    return live.map((d) => presentDraft(d, byId.get(d.vendorId) ?? null));
  }

  /** ألغِ اشتراكًا دوريًا (صاحبه أو المالك): يوقف المسودات الجاية
   *  فورًا — والمسودات المعلقة تُلغى معه، فلا تأكيد متأخر ينفذ طلبًا
   *  من اشتراك ملغى. */
  async cancel(user: AuthedUser, id: string) {
    if (!UUID_RE.test(id)) throw new NotFoundException('Recurring order not found');
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Recurring order not found');
    if (user.role !== 'admin' && s.userId !== user.id) throw new ForbiddenException('Not your recurring order');
    if (s.status === 'cancelled') return presentSubscription(s, null, 0);
    s.status = 'cancelled';
    await this.subs.save(s);
    const pending = await this.drafts.find({ where: { recurringOrderId: s.id, status: 'pending' } });
    for (const d of pending) {
      d.status = 'cancelled';
      await this.drafts.save(d);
    }
    const vendor = await this.vendors.findOne({ where: { id: s.vendorId } });
    return presentSubscription(s, vendor?.nameAr ?? null, 0);
  }

  /** أكّد مسودة صراحة (العميل نفسه): هذه هي الموافقة الوحيدة التي
   *  تنشئ طلبًا. التأكيد ينشئ طلبًا عاديًا عبر createOrder — فينتظر
   *  تأكيد الدفع بالإيصال كأي طلب، ولا يُخصم أي مبلغ هنا. مسودة
   *  منتهية المهلة أو ملغاة لا تؤكد أبدًا. */
  async confirmDraft(user: AuthedUser, draftId: string, dto: ConfirmDraftDto) {
    if (!UUID_RE.test(draftId)) throw new NotFoundException('Draft not found');
    const d = await this.drafts.findOne({ where: { id: draftId } });
    if (!d) throw new NotFoundException('Draft not found');
    if (user.role !== 'admin' && d.userId !== user.id) throw new ForbiddenException('Not your draft');
    if (d.status === 'confirmed') throw new BadRequestException('المسودة مؤكدة بالفعل');
    if (d.status === 'cancelled') throw new BadRequestException('المسودة ملغاة — الاشتراك الدوري أُلغي');
    if (d.status === 'expired' || isDraftExpired(d.expiresAt)) {
      if (d.status === 'pending') { d.status = 'expired'; await this.drafts.save(d); }
      throw new BadRequestException('انتهت مهلة تأكيد المسودة (12 ساعة) — ستتجهز مسودة جديدة في الموعد الجاي');
    }
    const sub = await this.subs.findOne({ where: { id: d.recurringOrderId } });
    if (!sub || sub.status !== 'active') throw new BadRequestException('الاشتراك الدوري غير نشط');
    const method = dto.paymentMethod?.trim() || sub.paymentMethod || null;
    if (!method) throw new BadRequestException('اختر طريقة الدفع لتأكيد الطلب');
    if (!(PAYMENT_METHODS as string[]).includes(method)) {
      throw new BadRequestException('طريقة الدفع غير مدعومة');
    }
    // createOrder يعيد التحقق من كل شيء حيًا (التاجر معتمد، المخزون،
    // الأسعار، المقاس) ويعيد التسعير — لقطة المسودة للعرض فقط. أي
    // فشل هنا يترك المسودة معلقة حتى تنتهي مهلتها، فلا طلب ناقص.
    const order = await this.commerce.createOrder(user, {
      vendorId: d.vendorId,
      items: d.items.map((it) => ({ productId: it.productId, quantity: it.quantity, size: it.size ?? undefined })),
      addressId: sub.addressId ?? undefined,
      deliveryType: sub.deliveryType as 'delivery' | 'pickup',
      paymentMethod: method as PaymentMethod,
    });
    d.status = 'confirmed';
    d.confirmedOrderId = (order as { id: string }).id;
    await this.drafts.save(d);
    const vendor = await this.vendors.findOne({ where: { id: d.vendorId } });
    return { draft: presentDraft(d, vendor?.nameAr ?? null), order };
  }

  /** جولة توليد المسودات + إنهاء المنتهية — تركب على مؤقّت المهمة
   *  اليومية الموجود (مهمة فاصلة كل 15 دقيقة، مثل تصعيد الإيصالات).
   *  لا ترمي أبدًا: خطأ اشتراك واحد يُسجل ويُكمل الباقي. لا تنشئ
   *  طلبًا ولا تخصم شيئًا — المسودة + إشعار فقط. */
  async sweep(now: Date = new Date()): Promise<SweepReport> {
    const report: SweepReport = {
      date: now.toISOString(), generated: [], expired: [], skipped: [], errors: [],
    };
    try {
      // (1) إنهاء المسودات المعلقة التي انتهت مهلتها (12 ساعة).
      const pending = await this.drafts.find({ where: { status: 'pending' } });
      for (const d of pending) {
        if (isDraftExpired(d.expiresAt, now)) {
          d.status = 'expired';
          await this.drafts.save(d);
          report.expired.push({ draftId: d.id, subscriptionId: d.recurringOrderId });
        }
      }
      // (2) توليد مسودات الاشتراكات النشطة التي حان موعدها.
      const due = await this.subs
        .createQueryBuilder('s')
        .where('s.status = :st', { st: 'active' })
        .andWhere('s.nextRunAt <= :now', { now })
        .orderBy('s.nextRunAt', 'ASC')
        .getMany();
      for (const sub of due) {
        try {
          await this.generateOne(sub, now, report);
        } catch (e: unknown) {
          report.errors.push(`subscription ${sub.id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } catch (e: unknown) {
      report.errors.push(`sweep: ${e instanceof Error ? e.message : String(e)}`);
    }
    return report;
  }

  /** جهّز مسودة واحدة (أو تخطَّ هذا الأسبوع مع تقديم الموعد). تقديم
   *  nextRunAt يحدث في كل مسار — حتى التخطي — حتى لا تعيد الجولة
   *  المحاولة كل 15 دقيقة لنفس الأسبوع. */
  private async generateOne(sub: RecurringOrder, now: Date, report: SweepReport) {
    const advance = async () => {
      sub.nextRunAt = nextWeeklyRun(sub.dayOfWeek, sub.timeOfDay, now);
      await this.subs.save(sub);
    };
    // مسودة معلقة موجودة بالفعل: لا مسودة ثانية لنفس الأسبوع.
    const existing = await this.drafts.findOne({ where: { recurringOrderId: sub.id, status: 'pending' } });
    if (existing && !isDraftExpired(existing.expiresAt, now)) {
      await advance();
      return;
    }
    if (existing) { existing.status = 'expired'; await this.drafts.save(existing); }
    const vendor = await this.vendors.findOne({ where: { id: sub.vendorId } });
    if (!vendor || vendor.status !== 'approved') {
      await advance();
      report.skipped.push({ subscriptionId: sub.id, reason: 'vendor-not-approved' });
      return;
    }
    if (sub.addressId) {
      const addr = await this.addresses.findOne({ where: { id: sub.addressId } });
      if (!addr) {
        await advance();
        report.skipped.push({ subscriptionId: sub.id, reason: 'address-missing' });
        await this.notify(sub.userId, 'recurring-order', 'تعذّر تجهيز طلبك الأسبوعي',
          `تعذّر تجهيز طلبك الأسبوعي «${sub.name}» لأن عنوان التوصيل المحفوظ لم يعد موجودًا — حدّث عنوان الاشتراك من «سلاتي المحفوظة».`,
          { subscriptionId: sub.id, vendorId: sub.vendorId });
        return;
      }
    }
    const products = await this.products.find({
      where: sub.items.map((it) => ({ id: it.productId, vendorId: sub.vendorId })),
    });
    const byId = new Map(products.map((p) => [p.id, p]));
    const missing = sub.items.find((it) => !byId.get(it.productId) || !byId.get(it.productId)!.isAvailable);
    if (missing) {
      await advance();
      report.skipped.push({ subscriptionId: sub.id, reason: 'items-unavailable' });
      await this.notify(sub.userId, 'recurring-order', 'تعذّر تجهيز طلبك الأسبوعي',
        `تعذّر تجهيز طلبك الأسبوعي «${sub.name}» من «${vendor.nameAr}» لأن صنفًا فيه غير متوفر حاليًا — سيُعاد تجهيزه في الموعد الجاي.`,
        { subscriptionId: sub.id, vendorId: sub.vendorId });
      return;
    }
    const items = sub.items.map((it) => {
      const p = byId.get(it.productId)!;
      const price = Number(p.price);
      return {
        productId: p.id, nameSnapshot: p.nameAr, priceSnapshot: price,
        quantity: it.quantity, size: it.size ?? null, total: price * it.quantity,
      };
    });
    const subtotal = items.reduce((s, it) => s + it.total, 0);
    let deliveryFee = 0;
    if (sub.deliveryType !== 'pickup') {
      try {
        const q = await this.commerce.quoteDeliveryFees(
          { id: sub.userId, sub: sub.userId, phone: null, role: 'customer' } as AuthedUser,
          { vendorIds: [sub.vendorId], addressId: sub.addressId ?? undefined },
        );
        deliveryFee = Number(q.totalFee ?? 0);
      } catch {
        deliveryFee = 0; // لقطة عرض فقط — createOrder يعيد الحساب عند التأكيد.
      }
    }
    const draft = await this.drafts.save(this.drafts.create({
      recurringOrderId: sub.id, userId: sub.userId, vendorId: sub.vendorId,
      items, subtotal, deliveryFee, total: subtotal, status: 'pending',
      scheduledFor: sub.nextRunAt, expiresAt: draftExpiresAt(now),
    }));
    sub.lastDraftAt = now;
    await advance();
    report.generated.push({ draftId: draft.id, subscriptionId: sub.id, userId: sub.userId });
    await this.notify(sub.userId, 'recurring-order', 'طلبك الأسبوعي جاهز للتأكيد',
      `طلبك الأسبوعي «${sub.name}» من «${vendor.nameAr}» جاهز — أكّده خلال ${RECURRING_DRAFT_CONFIRM_HOURS} ساعة ليتنفذ، وإلا تنتهي المسودة تلقائيًا من غير أي خصم.`,
      { draftId: draft.id, subscriptionId: sub.id, vendorId: sub.vendorId, merchantName: vendor.nameAr });
  }
}

@Controller('recurring-orders')
@UseGuards(JwtAuthGuard)
export class RecurringController {
  constructor(private svc: RecurringService) {}

  /** أنشئ اشتراكًا دوريًا أسبوعيًا (من «سلاتي المحفوظة»). */
  @UseGuards(PermissionsGuard) @RequirePermissions('orders.create')
  @Post() create(@CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateRecurringOrderDto) {
    return this.svc.create(u, dto);
  }
  /** اشتراكاتي الدورية. */
  @UseGuards(PermissionsGuard) @RequirePermissions('orders.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) {
    return this.svc.listMine(u);
  }
  /** مسوداتي بانتظار التأكيد. */
  @UseGuards(PermissionsGuard) @RequirePermissions('orders.view')
  @Get('drafts/mine') myDrafts(@CurrentUser() u: AuthedUser) {
    return this.svc.listMyDrafts(u);
  }
  /** اشتراك واحد. */
  @UseGuards(PermissionsGuard) @RequirePermissions('orders.view')
  @Get(':id') getOne(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.getOne(u, id);
  }
  /** ألغِ اشتراكًا دوريًا (يوقف المسودات الجاية فورًا). */
  @Patch(':id/cancel') cancel(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.cancel(u, id);
  }
  /** أكّد مسودة صراحة — الموافقة الوحيدة التي تنشئ طلبًا. */
  @UseGuards(PermissionsGuard) @RequirePermissions('orders.create')
  @Post('drafts/:id/confirm') confirm(@CurrentUser() u: AuthedUser, @Param('id') id: string,
    @Body(new ValidationPipe({ whitelist: true })) dto: ConfirmDraftDto) {
    return this.svc.confirmDraft(u, id, dto);
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([RecurringOrder, RecurringOrderDraft, Vendor, Product, Address, Notification, User]),
    CommerceModule,
  ],
  providers: [RecurringService],
  controllers: [RecurringController],
  exports: [RecurringService],
})
export class RecurringModule {}
