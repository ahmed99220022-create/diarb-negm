// Catalog module: categories (18 sections), vendors (+ payment details),
// products. Vendor payment details are NEVER returned in public reads —
// only the list of available method names; the actual numbers are returned
// only inside an order/booking payment context (see commerce.ts).
import {
  Module, Injectable, Controller, Get, Post, Patch, Delete, Param, Body, Query,
  UseGuards, NotFoundException, ForbiddenException, BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import { IsString, IsOptional, IsNumber, IsObject, IsBoolean, Matches } from 'class-validator';
import {
  Category, Vendor, Product, User, Notification, AuditLog,
  Subscription, SubscriptionPlan, availablePaymentMethods,
  BookableResource, AdCampaign, VendorTeamMember, Order, OrderItem,
  OrderStatusHistory, Booking, Delivery, VendorVerification,
  VerificationDocument, VendorViolation, PaymentConfirmation,
} from '../entities';
import type { PaymentDetails } from '../entities';
import { JwtAuthGuard, OptionalJwtGuard, RolesGuard, Roles, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';
import { PeopleModule, PeopleService } from '../people/people.module';

export class CategoryDto {
  @IsString() nameAr!: string;
  @IsOptional() @IsString() nameEn?: string;
  @IsString() slug!: string;
  @IsOptional() @IsString() icon?: string;
  @IsOptional() @IsNumber() sortOrder?: number;
}
export class VendorDto {
  @IsString() nameAr!: string;
  @IsOptional() @IsString() nameEn?: string;
  @IsString() categoryId!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() hours?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() area?: string;
  /** Business contact mobile — Egyptian mobile, 01 + 9 digits. */
  @IsOptional() @IsString() @Matches(/^01[0-9]{9}$/, { message: 'phone must be an Egyptian mobile (01 + 9 digits)' }) phone?: string;
  @IsOptional() @IsNumber() lat?: number;
  @IsOptional() @IsNumber() lng?: number;
  @IsOptional() @IsObject() paymentDetails?: PaymentDetails;
}
/** Owner-only terms for a vendor (step 2 of the join approval):
 *  commission % on online-buy sections + the monthly subscription.
 *  The owner may pass a planId, or an amountMonthly (a plan with that
 *  monthly price is found or created) — the app's panel sets an amount. */
export class VendorTermsDto {
  @IsOptional() @IsNumber() commissionPercent?: number;
  @IsOptional() @IsString() planId?: string;
  @IsOptional() @IsNumber() amountMonthly?: number;
}
export class PaymentDetailsDto {
  @IsObject() paymentDetails!: PaymentDetails;
}
export class ProductDto {
  @IsString() nameAr!: string;
  @IsOptional() @IsString() description?: string;
  @IsString() categoryId!: string;
  @IsNumber() price!: number;
  @IsOptional() @IsNumber() oldPrice?: number;
  @IsOptional() @IsString() unit?: string;
  @IsOptional() @IsNumber() stock?: number;
  @IsOptional() @IsString() imageUrl?: string;
  @IsOptional() @IsBoolean() isAvailable?: boolean;
}

function publicVendor(v: Vendor) {
  const { paymentDetails: _pd, ...rest } = v as Vendor & { paymentDetails: PaymentDetails };
  return { ...rest, paymentMethods: availablePaymentMethods(v.paymentDetails) };
}

/** D1 — the vendor object carries the APPROVED subscription amount as the
 *  single source of truth: subscriptionAmount = the latest subscription's
 *  plan priceMonthly (what the owner approved, e.g. 500 EGP/mo), plus
 *  commissionPercent (already on the row). No endpoint returns a category
 *  default (e.g. 350) as the vendor's subscription — a vendor with no
 *  subscription yet reports subscriptionAmount: null. */
async function enrichVendor(
  subs: Repository<Subscription>, plans: Repository<SubscriptionPlan>,
  v: Vendor, keepPaymentDetails = false,
  /** Ledger-derived summary from PeopleService.subscriptionSummary (the
   *  ONE truth — attached on owner/single reads so business management
   *  agrees with the subscribers tab; the public list stays light
   *  unless ?withSubs=1 is passed). */
  summary?: any,
) {
  const base = keepPaymentDetails ? { ...v } : publicVendor(v);
  const sub = await subs.findOne({ where: { vendorId: v.id }, order: { createdAt: 'DESC' } });
  const plan = sub ? await plans.findOne({ where: { id: sub.planId } }) : null;
  return {
    ...base,
    commissionPercent: Number(v.commissionPercent),
    subscriptionAmount: plan ? Number(plan.priceMonthly) : null,
    subscriptionStatus: sub?.status ?? null,
    subscriptionEndsAt: sub?.endsAt ?? null,
    subscriptionPlanName: plan?.nameAr ?? null,
    // G1 — ledger-derived standing etc. (only when a summary was loaded).
    ...(summary ? {
      subscriptionStanding: summary.status ?? null,
      subscriptionStartsAt: summary.startsAt ?? null,
      subscriptionPattern: summary.pattern ?? null,
      subscriptionTotalPaid: summary.totalPaidLifetime ?? 0,
      subscriptionOwedMonths: summary.owedMonths ?? 0,
      subscriptionOwedAmount: summary.owedAmount ?? 0,
    } : {}),
  };
}
async function enrichVendors(
  subs: Repository<Subscription>, plans: Repository<SubscriptionPlan>, list: Vendor[],
  summaries?: Record<string, any>,
) {
  return Promise.all(list.map((v) => enrichVendor(subs, plans, v, false, summaries?.[v.id])));
}

@Injectable()
export class CatalogService {
  constructor(
    @InjectRepository(Category) private cats: Repository<Category>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Notification) private notifications: Repository<Notification>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(Subscription) private subs: Repository<Subscription>,
    @InjectRepository(SubscriptionPlan) private plans: Repository<SubscriptionPlan>,
    @InjectDataSource() private ds: DataSource,
    private people: PeopleService,
  ) {}

  /** Ledger-derived summaries for vendor objects (fix round 4, G1):
   *  loaded only when the caller asked for them (owner panel / single
   *  vendor) — the public list stays light. */
  private async summariesFor(ids: string[], withSubs: boolean) {
    if (!withSubs || !ids.length) return undefined;
    return this.people.subscriptionSummariesFor(ids);
  }
  private async summaryFor(id: string) {
    return (await this.people.subscriptionSummariesFor([id]))[id];
  }

  private async notify(userId: string, type: string, titleAr: string, bodyAr: string, data: Record<string, unknown> = {}) {
    await this.notifications.save(this.notifications.create({ userId, type, titleAr, bodyAr, data }));
  }
  /** The owner's bell: every admin user is notified of join requests. */
  private async notifyAdmins(type: string, titleAr: string, bodyAr: string, data: Record<string, unknown> = {}) {
    const admins = await this.users.find({ where: { role: 'admin', status: 'active' } });
    for (const a of admins) await this.notify(a.id, type, titleAr, bodyAr, data);
  }

  // categories
  listCategories() { return this.cats.find({ order: { sortOrder: 'ASC' } }); }
  async createCategory(dto: CategoryDto) {
    return this.cats.save(this.cats.create(dto));
  }
  async updateCategory(id: string, dto: Partial<CategoryDto>) {
    const c = await this.cats.findOne({ where: { id } });
    if (!c) throw new NotFoundException('Category not found');
    Object.assign(c, dto); return this.cats.save(c);
  }
  async deleteCategory(id: string) {
    const c = await this.cats.findOne({ where: { id } });
    if (!c) throw new NotFoundException('Category not found');
    await this.cats.remove(c); return { deleted: true };
  }

  // vendors
  async createVendor(ownerId: string, dto: VendorDto) {
    const v = this.vendors.create({ ...dto, ownerId, paymentDetails: dto.paymentDetails ?? {} });
    const saved = await this.vendors.save(v);
    // Owner must act: a join request lands in his bell with an action.
    await this.notifyAdmins('vendor', 'طلب انضمام نشاط جديد', `طلب انضمام جديد: ${saved.nameAr}`, { vendorId: saved.id, actionKind: 'vendor_approval' });
    return enrichVendor(this.subs, this.plans, saved, false, await this.summaryFor(saved.id));
  }
  async listVendors(categoryId?: string, status?: string, ownerId?: string, withSubs = false) {
    const list = await this.vendors.find({
      where: {
        ...(categoryId ? { categoryId } : {}),
        ...(status ? { status: status as Vendor['status'] } : {}),
        ...(ownerId ? { ownerId } : {}),
      },
      order: { createdAt: 'DESC' },
    });
    return enrichVendors(this.subs, this.plans, list, await this.summariesFor(list.map((v) => v.id), withSubs));
  }
  async getVendor(id: string, requester?: AuthedUser) {
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('Vendor not found');
    // Owner + admin see full payment details; everyone else sees method names only.
    if (requester && (requester.id === v.ownerId || requester.role === 'admin')) {
      return enrichVendor(this.subs, this.plans, v, true, await this.summaryFor(v.id));
    }
    return enrichVendor(this.subs, this.plans, v, false, await this.summaryFor(v.id));
  }
  /** Raw vendor row (with paymentDetails) for internal use — the
   *  payment-methods endpoint must read the real details: getVendor()
   *  without a requester returns the PUBLIC view, whose paymentDetails
   *  are stripped, so availablePaymentMethods() saw nothing and every
   *  vendor looked COD-only (found by Phase 3 wiring, 2026-11-27). */
  async getVendorRaw(id: string) {
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('Vendor not found');
    return v;
  }
  async updatePaymentDetails(vendorId: string, ownerId: string, dto: PaymentDetailsDto) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    if (v.ownerId !== ownerId) throw new ForbiddenException('Not your vendor');
    v.paymentDetails = dto.paymentDetails;
    return enrichVendor(this.subs, this.plans, await this.vendors.save(v), false, await this.summaryFor(vendorId));
  }
  async setVendorStatus(id: string, status: Vendor['status'], adminId?: string) {
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('Vendor not found');
    v.status = status;
    const saved = await this.vendors.save(v);
    // D3: re-approving a suspended vendor also clears the subscription
    // suspension — the store must not stay ordering-blocked through a
    // stale subscription flag (the dedicated endpoint is
    // POST /subscriptions/vendor/:id/reactivate).
    if (status === 'approved') {
      const sub = await this.subs.findOne({ where: { vendorId: id }, order: { createdAt: 'DESC' } });
      if (sub && ['suspended', 'past_due', 'grace'].includes(sub.status)) {
        sub.status = 'active';
        sub.graceUntil = null;
        await this.subs.save(sub);
      }
      // G1 — an approved vendor without ANY subscription terms gets his
      // category-tier terms now (startsAt = vendor creation date), so
      // the join-requests list and business management never show a
      // 0/null amount for an approved business. Owner-set terms
      // (setVendorTerms, step 2) update this row in place afterwards.
      await this.people.ensureTermsForVendor(id);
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
        await this.audit.save(this.audit.create({
          actorId: adminId ?? undefined, action: 'user.promoted_to_vendor',
          resourceType: 'user', resourceId: owner.id,
          details: { vendorId: id, nameAr: v.nameAr },
        }));
      }
    }
    await this.audit.save(this.audit.create({
      actorId: adminId ?? undefined, action: `vendor.${status}`, resourceType: 'vendor',
      resourceId: id, details: { nameAr: v.nameAr },
    }));
    await this.notify(v.ownerId, 'vendor',
      status === 'approved' ? 'تم قبول طلب انضمام نشاطك' : 'تحديث على طلب انضمام نشاطك',
      status === 'approved'
        ? `تمت الموافقة على نشاط «${v.nameAr}» — حدّد المالك شروط الاشتراك والعمولة`
        : `حالة طلب انضمام نشاط «${v.nameAr}» أصبحت: ${status}`,
      // F3 — a vendor's OWN approval notification carries NO action
      // metadata (no actionKind): the approve/reject actions belong to
      // the owner's bell only. The read path also strips them for
      // non-owners; this keeps them out of the stored row too.
      { vendorId: id });
    return enrichVendor(this.subs, this.plans, saved, false, await this.summaryFor(id));
  }

  /** Owner sets subscription + commission for a vendor (step 2 of approval).
   *  Commission is owner-only (even 0% goes through the owner). A planId
   *  subscribes the vendor to that plan; an amountMonthly finds or creates
   *  a plan with that monthly price and subscribes the vendor to it. */
  async setVendorTerms(id: string, dto: VendorTermsDto, admin: AuthedUser) {
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('Vendor not found');
    if (dto.commissionPercent !== undefined) {
      if (dto.commissionPercent < 0 || dto.commissionPercent > 100) {
        throw new BadRequestException('Commission percent must be 0–100');
      }
      v.commissionPercent = dto.commissionPercent;
    }
    await this.vendors.save(v);
    let sub: Subscription | null = null;
    let plan: SubscriptionPlan | null = null;
    if (dto.planId) {
      plan = await this.plans.findOne({ where: { id: dto.planId } });
      if (!plan) throw new NotFoundException('Plan not found');
    } else if (dto.amountMonthly !== undefined) {
      if (dto.amountMonthly < 0) throw new BadRequestException('Monthly amount must be >= 0');
      plan = await this.plans.findOne({ where: { priceMonthly: dto.amountMonthly, isActive: true } });
      if (!plan) {
        plan = await this.plans.save(this.plans.create({
          nameAr: `باقة ${dto.amountMonthly} جنيه`, priceMonthly: dto.amountMonthly,
          features: { custom: true },
        }));
      }
    }
    if (plan) {
      const now = new Date();
      const ends = new Date(now); ends.setMonth(ends.getMonth() + 1);
      // F2 — ONE current subscription row per vendor: if the vendor
      // already has a subscription, its plan is updated IN PLACE instead
      // of inserting a second row with a second plan price. Two rows
      // (e.g. an old 350 plan + a new 500 plan) made every view pick
      // "latest by createdAt" — and the business-management view and the
      // subscribers view could pick different rows, hence the live
      // «350 مدفوع vs 500 لم يدفع بعد». startsAt (first subscription
      // date) is preserved on the existing row.
      const existing = await this.subs.findOne({ where: { vendorId: v.id }, order: { createdAt: 'DESC' } });
      if (existing) {
        existing.planId = plan.id;
        existing.status = 'active';
        existing.graceUntil = null;
        if (existing.endsAt < now.toISOString().slice(0, 10)) {
          existing.endsAt = ends.toISOString().slice(0, 10);
        }
        sub = await this.subs.save(existing);
      } else {
        sub = await this.subs.save(this.subs.create({
          vendorId: v.id, planId: plan.id,
          startsAt: now.toISOString().slice(0, 10),
          endsAt: ends.toISOString().slice(0, 10),
          status: 'active',
        }));
      }
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'vendor.terms_set', resourceType: 'vendor',
      resourceId: id, details: {
        commissionPercent: Number(v.commissionPercent),
        planId: plan?.id ?? null, amountMonthly: plan ? Number(plan.priceMonthly) : null,
      },
    }));
    await this.notify(v.ownerId, 'vendor', 'تم تحديد شروط نشاطك',
      `حدّد المالك شروط نشاط «${v.nameAr}»: عمولة ${Number(v.commissionPercent)}%${plan ? ` + اشتراك شهري ${Number(plan.priceMonthly)} جنيه` : ''}`,
      // F3 — the vendor's own notification carries NO action metadata.
      { vendorId: id });
    return { vendor: await enrichVendor(this.subs, this.plans, v, false, await this.summaryFor(id)), subscription: sub, plan };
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
  async deleteVendor(id: string, admin: AuthedUser) {
    const v = await this.vendors.findOne({ where: { id } });
    if (!v) throw new NotFoundException('Vendor not found');
    const nameAr = v.nameAr;
    const ownerId = v.ownerId;
    await this.ds.transaction(async (tx) => {
      const resources = await tx.find(BookableResource, { where: { vendorId: id } });
      const resIds = resources.map((r) => r.id);
      if (resIds.length) await tx.delete(Booking, { resourceId: In(resIds) });
      const orders = await tx.find(Order, { where: { vendorId: id } });
      const orderIds = orders.map((o) => o.id);
      if (orderIds.length) {
        await tx.delete(OrderItem, { orderId: In(orderIds) });
        await tx.delete(OrderStatusHistory, { orderId: In(orderIds) });
        await tx.delete(Delivery, { orderId: In(orderIds) });
        await tx.delete(PaymentConfirmation, { orderId: In(orderIds) });
        await tx.delete(Order, { vendorId: id });
      }
      await tx.delete(Product, { vendorId: id });
      await tx.delete(BookableResource, { vendorId: id });
      await tx.delete(Subscription, { vendorId: id });
      await tx.delete(AdCampaign, { vendorId: id });
      await tx.delete(VendorTeamMember, { vendorId: id });
      await tx.delete(VendorVerification, { vendorId: id });
      await tx.delete(VerificationDocument, { vendorId: id });
      await tx.delete(VendorViolation, { vendorId: id });
      await tx.delete(Vendor, { id });
    });
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'vendor.deleted', resourceType: 'vendor',
      resourceId: id, details: { nameAr },
    }));
    const owner = await this.users.findOne({ where: { id: ownerId } });
    if (owner && owner.role === 'vendor' && !owner.customRoleId) {
      const remaining = await this.vendors.count({ where: { ownerId } });
      if (remaining === 0) {
        owner.role = 'customer';
        await this.users.save(owner);
      }
    }
    await this.notify(ownerId, 'vendor', 'تم حذف نشاطك من المنصة',
      `حذف مالك المنصة النشاط «${nameAr}» نهائيًا مع كل بياناته.`, { vendorId: id });
    return { deleted: true, vendorId: id, nameAr };
  }

  // products
  async createProduct(vendorId: string, ownerId: string, dto: ProductDto) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    if (v.ownerId !== ownerId) throw new ForbiddenException('Not your vendor');
    return this.products.save(this.products.create({ ...dto, vendorId }));
  }
  listVendorProducts(vendorId: string) {
    return this.products.find({ where: { vendorId }, order: { createdAt: 'DESC' } });
  }
  /** Public product catalog (optional vendor filter) — the app boots its
   *  product lists from here instead of one request per vendor. */
  listProducts(vendorId?: string) {
    return this.products.find({
      where: vendorId ? { vendorId } : {},
      order: { createdAt: 'DESC' },
    });
  }
  async getProduct(id: string) {
    const p = await this.products.findOne({ where: { id } });
    if (!p) throw new NotFoundException('Product not found');
    return p;
  }
  async updateProduct(id: string, ownerId: string, dto: Partial<ProductDto>) {
    const p = await this.products.findOne({ where: { id } });
    if (!p) throw new NotFoundException('Product not found');
    const v = await this.vendors.findOne({ where: { id: p.vendorId } });
    if (!v || v.ownerId !== ownerId) throw new ForbiddenException('Not your product');
    Object.assign(p, dto); return this.products.save(p);
  }
  async deleteProduct(id: string, ownerId: string) {
    const p = await this.products.findOne({ where: { id } });
    if (!p) throw new NotFoundException('Product not found');
    const v = await this.vendors.findOne({ where: { id: p.vendorId } });
    if (!v || v.ownerId !== ownerId) throw new ForbiddenException('Not your product');
    await this.products.remove(p); return { deleted: true };
  }
  async comparePrices(nameAr: string) {
    if (!nameAr) throw new BadRequestException('nameAr query is required');
    const rows = await this.products
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.vendor', 'v')
      .where('p.nameAr ILIKE :n', { n: `%${nameAr}%` })
      .andWhere('p.isAvailable = true')
      .orderBy('p.price', 'ASC')
      .getMany();
    return rows.map((p) => ({
      productId: p.id, nameAr: p.nameAr, price: Number(p.price),
      vendorId: p.vendorId, vendorName: (p as Product & { vendor: Vendor }).vendor?.nameAr,
    }));
  }
}

@Controller('categories')
export class CategoriesController {
  constructor(private svc: CatalogService) {}
  @Get() list() { return this.svc.listCategories(); }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('categories.manage')
  @Post() create(@Body(new ValidationPipe({ whitelist: true })) dto: CategoryDto) {
    return this.svc.createCategory(dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('categories.manage')
  @Patch(':id') update(@Param('id') id: string, @Body() dto: Partial<CategoryDto>) {
    return this.svc.updateCategory(id, dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('categories.manage')
  @Delete(':id') remove(@Param('id') id: string) { return this.svc.deleteCategory(id); }
}

@Controller('vendors')
export class VendorsController {
  constructor(private svc: CatalogService) {}
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('vendors.create')
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: VendorDto) {
    return this.svc.createVendor(u.id, dto);
  }
  @Get() list(@Query('categoryId') categoryId?: string, @Query('status') status?: string, @Query('ownerId') ownerId?: string, @Query('withSubs') withSubs?: string) {
    return this.svc.listVendors(categoryId, status, ownerId, withSubs === '1' || withSubs === 'true');
  }
  @UseGuards(OptionalJwtGuard)
  @Get(':id') get(@Param('id') id: string, @CurrentUser() u?: AuthedUser) {
    // Public read: payment details hidden (method names only) — except the
    // owner and the admin, who get the full details.
    return this.svc.getVendor(id, u);
  }
  @UseGuards(JwtAuthGuard)
  @Get(':id/payment-methods') methods(@Param('id') id: string) {
    return this.svc.getVendorRaw(id).then((v) => ({
      vendorId: id,
      paymentMethods: availablePaymentMethods((v as Vendor).paymentDetails),
    }));
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('vendors.update_own')
  @Patch(':id/payment-details')
  updatePd(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: PaymentDetailsDto) {
    return this.svc.updatePaymentDetails(id, u.id, dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('vendors.approve')
  @Patch(':id/status') setStatus(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body('status') status: Vendor['status']) {
    return this.svc.setVendorStatus(id, status, u.id);
  }
  /** Owner-only: subscription + commission terms (step 2 of join approval). */
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Patch(':id/terms') setTerms(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: VendorTermsDto) {
    return this.svc.setVendorTerms(id, dto, u);
  }
  /** Owner-only hard delete: the business and everything under it
   *  (products, resources + bookings, subscriptions, ads, team,
   *  orders). The user account itself stays. */
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('vendors.manage')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteVendor(id, u);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('products.create')
  @Post(':id/products') addProduct(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: ProductDto) {
    return this.svc.createProduct(id, u.id, dto);
  }
  @Get(':id/products') listProducts(@Param('id') id: string) {
    return this.svc.listVendorProducts(id);
  }
}

@Controller('products')
export class ProductsController {
  constructor(private svc: CatalogService) {}
  @Get() list(@Query('vendorId') vendorId?: string) { return this.svc.listProducts(vendorId); }
  @Get('compare') compare(@Query('nameAr') nameAr: string) { return this.svc.comparePrices(nameAr ?? ''); }
  @Get(':id') get(@Param('id') id: string) { return this.svc.getProduct(id); }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('products.update')
  @Patch(':id') update(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() dto: Partial<ProductDto>) {
    return this.svc.updateProduct(id, u.id, dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('products.delete')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteProduct(id, u.id);
  }
}

@Module({
  imports: [PeopleModule, TypeOrmModule.forFeature([
    Category, Vendor, Product, User, Notification, AuditLog, Subscription, SubscriptionPlan,
  ])],
  providers: [CatalogService],
  controllers: [CategoriesController, VendorsController, ProductsController],
  exports: [CatalogService],
})
export class CatalogModule {}
