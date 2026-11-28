// People module: customer addresses, courier self-registration + admin
// approval, vendor subscriptions (plans, cash-paid marking, grace extension,
// suspension), notifications.
import {
  Module, Injectable, Controller, Get, Post, Patch, Delete, Param, Body,
  UseGuards, NotFoundException, ForbiddenException, BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsString, IsOptional, IsNumber, IsBoolean, IsArray, Min, Max } from 'class-validator';
import {
  Address, Courier, Subscription, SubscriptionPlan, Notification, Vendor,
  AuditLog, User, Delivery,
} from '../entities';
import { JwtAuthGuard, RolesGuard, Roles, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';

export class AddressDto {
  @IsOptional() @IsString() label?: string;
  @IsOptional() @IsString() governorate?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() area?: string;
  @IsString() street!: string;
  @IsOptional() @IsString() building?: string;
  @IsOptional() @IsString() floor?: string;
  @IsOptional() @IsString() apartment?: string;
  @IsOptional() @IsString() phone?: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
}
export class CourierRegisterDto {
  @IsOptional() @IsString() vehicleType?: string;
  @IsOptional() @IsString() licenseNo?: string;
  @IsOptional() @IsArray() coverageAreas?: string[];
  /** Mandatory (Ahmed 2026-11-26): the courier must keep location ON at
   *  all times so the merchant sees the nearest courier. Registration is
   *  rejected when this is missing or false. */
  @IsBoolean() gpsAcknowledged!: boolean;
}
export class CourierLocationDto {
  @IsNumber() @Min(-90) @Max(90) lat!: number;
  @IsNumber() @Min(-180) @Max(180) lng!: number;
}
export class PlanDto {
  @IsString() nameAr!: string;
  @IsOptional() @IsString() categoryId?: string;
  @IsNumber() priceMonthly!: number;
  @IsOptional() features?: Record<string, unknown>;
}

@Injectable()
export class PeopleService {
  constructor(
    @InjectRepository(Address) private addresses: Repository<Address>,
    @InjectRepository(Courier) private couriers: Repository<Courier>,
    @InjectRepository(Subscription) private subs: Repository<Subscription>,
    @InjectRepository(SubscriptionPlan) private plans: Repository<SubscriptionPlan>,
    @InjectRepository(Notification) private notifications: Repository<Notification>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Delivery) private deliveries: Repository<Delivery>,
  ) {}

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
        .getRawMany();
      rows.forEach((r) => activeIds.add(r.courierId));
    }
    const out = new Map<string, { availability: 'available' | 'busy'; hasActiveDelivery: boolean }>();
    for (const c of couriers) {
      const busy = activeIds.has(c.id);
      let effective: 'available' | 'busy';
      if (busy) effective = 'busy';
      else if (c.availability === 'busy' && c.availabilitySource !== 'manual') effective = 'available';
      else effective = c.availability;
      out.set(c.id, { availability: effective, hasActiveDelivery: busy });
      if (effective !== c.availability) {
        c.availability = effective;
        await this.couriers.save(c);
      }
    }
    return out;
  }

  // ---- addresses ----
  async listAddresses(userId: string) {
    return this.addresses.find({ where: { userId }, order: { isDefault: 'DESC', createdAt: 'DESC' } });
  }
  async createAddress(userId: string, dto: AddressDto) {
    if (dto.isDefault) {
      await this.addresses.update({ userId, isDefault: true }, { isDefault: false });
    }
    const count = await this.addresses.count({ where: { userId } });
    return this.addresses.save(this.addresses.create({
      ...dto, userId, isDefault: dto.isDefault ?? count === 0,
    }));
  }
  async updateAddress(userId: string, id: string, dto: Partial<AddressDto>) {
    const a = await this.addresses.findOne({ where: { id, userId } });
    if (!a) throw new NotFoundException('Address not found');
    if (dto.isDefault) {
      await this.addresses.update({ userId, isDefault: true }, { isDefault: false });
    }
    Object.assign(a, dto); return this.addresses.save(a);
  }
  async deleteAddress(userId: string, id: string) {
    const a = await this.addresses.findOne({ where: { id, userId } });
    if (!a) throw new NotFoundException('Address not found');
    await this.addresses.remove(a); return { deleted: true };
  }

  // ---- couriers ----
  async registerCourier(userId: string, dto: CourierRegisterDto) {
    if (!dto.gpsAcknowledged) {
      throw new BadRequestException('GPS acknowledgement is required — the courier must keep location ON at all times');
    }
    const existing = await this.couriers.findOne({ where: { userId } });
    if (existing) throw new BadRequestException('Courier profile already exists');
    const saved = await this.couriers.save(this.couriers.create({
      userId, vehicleType: dto.vehicleType, licenseNo: dto.licenseNo,
      coverageAreas: dto.coverageAreas ?? [], status: 'pending_approval',
      gpsAcknowledged: true, gpsAckAt: new Date(),
    }));
    // Owner must act: a courier request lands in his bell with an action.
    const admins = await this.users.find({ where: { role: 'admin', status: 'active' } });
    for (const a of admins) {
      await this.notifications.save(this.notifications.create({
        userId: a.id, type: 'courier', titleAr: 'طلب انضمام مسؤول توصيل جديد',
        bodyAr: 'مسؤول توصيل جديد طلب الانضمام — راجع طلبه وفعّل حسابه',
        data: { courierId: saved.id, actionKind: 'courier_approval' },
      }));
    }
    return saved;
  }
  listCouriers(status?: string) {
    return this.couriers.find({ where: status ? { status: status as Courier['status'] } : {}, order: { createdAt: 'DESC' } });
  }
  /** Admin list enriched with the courier's account name/phone (couriers
   *  have no name column of their own — the name lives on the User).
   *  Availability here is the EFFECTIVE value (see effectiveAvailability)
   *  — the same single truth the vendor's free-courier list uses — and
   *  live location (lat/lng/lastLocationAt) is included when known. */
  async listCouriersEnriched(status?: string) {
    const list = await this.listCouriers(status);
    const eff = await this.effectiveAvailability(list);
    const users = list.length
      ? await this.users.find({ where: list.map((c) => ({ id: c.userId })) })
      : [];
    const byId: Record<string, (typeof users)[number]> = {};
    users.forEach((u) => { byId[u.id] = u; });
    return list.map((c) => ({
      ...c,
      availability: eff.get(c.id)?.availability ?? c.availability,
      hasActiveDelivery: eff.get(c.id)?.hasActiveDelivery ?? false,
      name: byId[c.userId]?.fullName ?? '',
      email: byId[c.userId]?.email ?? null,
      phone: byId[c.userId]?.phone ?? null,
    }));
  }
  async setCourierStatus(id: string, status: Courier['status'], adminId: string) {
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('Courier not found');
    c.status = status;
    await this.couriers.save(c);
    await this.audit.save(this.audit.create({
      actorId: adminId, action: `courier.${status}`, resourceType: 'courier', resourceId: id,
    }));
    // Phase 3 (mirrors the vendor promotion in Phase 2): approving a courier
    // promotes his account from customer to courier so he gains
    // deliveries.accept / deliveries.update_status. Admins, vendors and
    // custom-role staff are never touched.
    if (status === 'approved') {
      const u = await this.users.findOne({ where: { id: c.userId } });
      if (u && u.role === 'customer' && !u.customRoleId) {
        u.role = 'courier';
        await this.users.save(u);
        await this.audit.save(this.audit.create({
          actorId: adminId, action: 'user.promoted_to_courier', resourceType: 'user',
          resourceId: u.id, details: { courierId: c.id },
        }));
      }
      await this.notifications.save(this.notifications.create({
        userId: c.userId, type: 'courier', titleAr: 'تم اعتماد حساب التوصيل',
        bodyAr: 'اعتمد مالك المنصة حساب التوصيل الخاص بك — مهام التوصيل مفتوحة لك الآن.',
        data: { courierId: c.id },
      }));
    }
    return c;
  }
  /** Owner hard-delete of a courier (Ahmed 2026-11-28: the owner can
   *  delete ANYTHING). Removes the courier record; his past deliveries
   *  keep their history but lose the courier link (courierId → null)
   *  so no delivery points at a deleted courier. The USER account
   *  stays (roles are not exclusive: the person remains a customer);
   *  if the user was promoted to role 'courier' by this record alone,
   *  the role falls back to 'customer'. */
  async deleteCourier(id: string, admin: AuthedUser) {
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('Courier not found');
    const userId = c.userId;
    await this.deliveries.update({ courierId: id }, { courierId: null });
    await this.couriers.remove(c);
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'courier.deleted', resourceType: 'courier', resourceId: id,
    }));
    const u = await this.users.findOne({ where: { id: userId } });
    if (u && u.role === 'courier' && !u.customRoleId) {
      const remaining = await this.couriers.count({ where: { userId } });
      if (remaining === 0) {
        u.role = 'customer';
        await this.users.save(u);
      }
    }
    await this.notifications.save(this.notifications.create({
      userId, type: 'courier', titleAr: 'تم حذف حساب التوصيل',
      bodyAr: 'حذف مالك المنصة حساب التوصيل الخاص بك نهائيًا.', data: { courierId: id },
    }));
    return { deleted: true, courierId: id };
  }
  async setAvailability(userId: string, availability: 'available' | 'busy') {
    const c = await this.couriers.findOne({ where: { userId } });
    if (!c) throw new NotFoundException('Courier profile not found');
    // Manual toggle (courier going off duty) — never auto-healed by the
    // effective-availability read (see effectiveAvailability).
    c.availability = availability; c.availabilitySource = 'manual';
    return this.couriers.save(c);
  }
  /** D7 — courier posts his live position (free browser geolocation API:
   *  no key, no card). Auth: the courier himself (userId from the JWT).
   *  Stored on the courier row and surfaced in the available-couriers
   *  and team lists so the vendor sees the nearest courier. */
  async updateLocation(userId: string, lat: number, lng: number) {
    const c = await this.couriers.findOne({ where: { userId } });
    if (!c) throw new NotFoundException('Courier profile not found');
    if (c.status !== 'approved') throw new ForbiddenException('Courier not approved');
    c.lat = lat; c.lng = lng; c.lastLocationAt = new Date();
    return this.couriers.save(c);
  }
  async myCourier(userId: string) {
    return this.couriers.findOne({ where: { userId } });
  }

  // ---- subscriptions ----
  listPlans() { return this.plans.find({ where: { isActive: true } }); }
  createPlan(dto: PlanDto) { return this.plans.save(this.plans.create(dto)); }

  async vendorSubscription(vendorId: string) {
    const s = await this.subs.findOne({ where: { vendorId }, order: { createdAt: 'DESC' } });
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
  async listDue(days = 7) {
    const until = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    return this.subs.createQueryBuilder('s')
      .where('s.endsAt <= :until', { until })
      .andWhere('s.status IN (:...st)', { st: ['active', 'grace'] })
      .orderBy('s.endsAt', 'ASC').getMany();
  }
  async createSubscription(vendorId: string, planId: string) {
    const plan = await this.plans.findOne({ where: { id: planId } });
    if (!plan) throw new NotFoundException('Plan not found');
    const now = new Date();
    const ends = new Date(now); ends.setMonth(ends.getMonth() + 1);
    return this.subs.save(this.subs.create({
      vendorId, planId,
      startsAt: now.toISOString().slice(0, 10),
      endsAt: ends.toISOString().slice(0, 10),
      status: 'active',
    }));
  }
  /** Admin marks a subscription paid in CASH — one of the four real
   *  payment methods (cash, wallet, InstaPay, bank account). Cash is a
   *  first-class method, not a temporary path: marking cash-paid FULLY
   *  re-activates the vendor (D3 fix, 2026-11-28) — a suspended vendor
   *  used to stay suspended here because only the subscription row was
   *  cleared while vendors.status stayed 'suspended', so ordering stayed
   *  blocked with no way to clear it. */
  async markCashPaid(id: string, admin: AuthedUser) {
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Subscription not found');
    s.status = 'active'; s.paymentMethod = 'cash'; s.paidAt = new Date();
    s.graceUntil = null;
    await this.subs.save(s);
    // Clear the vendor-side suspension too — ordering is gated on
    // vendors.status, so leaving it 'suspended' kept the store blocked.
    const v = await this.vendors.findOne({ where: { id: s.vendorId } });
    if (v && v.status === 'suspended') {
      v.status = 'approved';
      await this.vendors.save(v);
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'subscription.cash_paid', resourceType: 'subscription',
      resourceId: id, details: { vendorId: s.vendorId },
    }));
    return s;
  }
  /** Merchant -> Ahmed COMMISSION paid in CASH (D8c). There is no
   *  gateway and no separate commission ledger table — the payment is
   *  recorded as an audit entry (the owner's record of receipt) plus a
   *  notification to the vendor. Method is always cash; wallet/InstaPay/
   *  bank transfers are recorded the same way by the owner with the
   *  matching method name. */
  async markCommissionCashPaid(vendorId: string, admin: AuthedUser, amount: number, method = 'cash') {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    if (!amount || amount <= 0) throw new BadRequestException('Amount must be > 0');
    const allowed = ['cash', 'wallet', 'instapay', 'bank_transfer'];
    if (!allowed.includes(method)) throw new BadRequestException('Method must be one of: cash, wallet, instapay, bank_transfer');
    const paidAt = new Date();
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'commission.cash_paid', resourceType: 'vendor',
      resourceId: vendorId, details: {
        vendorId, amount, method, paidAt: paidAt.toISOString(),
        commissionPercent: Number(v.commissionPercent),
      },
    }));
    await this.notifications.save(this.notifications.create({
      userId: v.ownerId, type: 'commission', titleAr: 'تم تسجيل دفعة العمولة',
      bodyAr: `سجّل المالك استلام عمولة ${amount} جنيه (${method}) من نشاط «${v.nameAr}»`,
      data: { vendorId, amount, method },
    }));
    return { vendorId, amount, method, paidAt, commissionPercent: Number(v.commissionPercent) };
  }
  /** Single owner endpoint that FULLY re-activates a vendor (D3):
   *  clears the vendor suspension AND the subscription suspension AND
   *  any grace flag, so ordering works again immediately. If the
   *  subscription period already ended, it restarts from today (+1 month).
   *  Idempotent — calling it on an already-active vendor is a no-op. */
  async reactivateVendor(vendorId: string, admin: AuthedUser) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    if (v.status === 'suspended') {
      v.status = 'approved';
      await this.vendors.save(v);
    }
    let s = await this.vendorSubscription(vendorId);
    if (s) {
      const today = new Date().toISOString().slice(0, 10);
      if (s.status === 'suspended' || s.status === 'past_due' || s.status === 'grace') {
        s.status = 'active';
      }
      s.graceUntil = null;
      if (s.endsAt < today) {
        const now = new Date();
        const ends = new Date(now); ends.setMonth(ends.getMonth() + 1);
        s.startsAt = today;
        s.endsAt = ends.toISOString().slice(0, 10);
      }
      await this.subs.save(s);
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'vendor.reactivated', resourceType: 'vendor',
      resourceId: vendorId, details: { subscriptionId: s?.id ?? null },
    }));
    return { vendor: v, subscription: s };
  }
  /** Admin extends the grace period (delays suspension). A vendor that
   *  was already suspended is re-activated by the extension — grace means
   *  the store keeps operating (D3: ordering must not stay blocked). */
  async extendGrace(id: string, admin: AuthedUser, days: number) {
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Subscription not found');
    const base = s.graceUntil ? new Date(s.graceUntil) : new Date(s.endsAt);
    base.setDate(base.getDate() + days);
    s.graceUntil = base.toISOString().slice(0, 10);
    s.status = 'grace';
    await this.subs.save(s);
    const v = await this.vendors.findOne({ where: { id: s.vendorId } });
    if (v && v.status === 'suspended') {
      v.status = 'approved';
      await this.vendors.save(v);
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'subscription.grace_extended', resourceType: 'subscription',
      resourceId: id, details: { days, graceUntil: s.graceUntil },
    }));
    return s;
  }
  /** Admin suspends a vendor for non-payment (temporary, not delete). */
  async suspendVendor(vendorId: string, admin: AuthedUser) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    v.status = 'suspended'; await this.vendors.save(v);
    const s = await this.vendorSubscription(vendorId);
    if (s) { s.status = 'suspended'; await this.subs.save(s); }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'vendor.suspended', resourceType: 'vendor', resourceId: vendorId,
    }));
    return v;
  }

  // ---- notifications ----
  listNotifications(userId: string) {
    return this.notifications.find({ where: { userId }, order: { createdAt: 'DESC' }, take: 50 });
  }
  async unreadCount(userId: string) {
    return { unread: await this.notifications.count({ where: { userId, isRead: false } }) };
  }
  async markRead(userId: string, id: string) {
    const n = await this.notifications.findOne({ where: { id, userId } });
    if (!n) throw new NotFoundException('Notification not found');
    n.isRead = true; return this.notifications.save(n);
  }
}

@Controller('addresses')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('addresses.manage')
export class AddressesController {
  constructor(private svc: PeopleService) {}
  @Get() list(@CurrentUser() u: AuthedUser) { return this.svc.listAddresses(u.id); }
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: AddressDto) {
    return this.svc.createAddress(u.id, dto);
  }
  @Patch(':id') update(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() dto: Partial<AddressDto>) {
    return this.svc.updateAddress(u.id, id, dto);
  }
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteAddress(u.id, id);
  }
}

@Controller('couriers')
@UseGuards(JwtAuthGuard)
export class CouriersController {
  constructor(private svc: PeopleService) {}
  @Post('register') register(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CourierRegisterDto) {
    return this.svc.registerCourier(u.id, dto);
  }
  @Get('me') me(@CurrentUser() u: AuthedUser) { return this.svc.myCourier(u.id); }
  @Patch('me/availability') availability(@CurrentUser() u: AuthedUser, @Body('availability') a: 'available' | 'busy') {
    return this.svc.setAvailability(u.id, a);
  }
  /** D7 — live position from the courier's own device (free browser
   *  geolocation API). Body: { lat, lng }. */
  @Post('me/location') location(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CourierLocationDto) {
    return this.svc.updateLocation(u.id, dto.lat, dto.lng);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.manage')
  @Get() list() { return this.svc.listCouriersEnriched(); }
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.approve')
  @Patch(':id/approve') approve(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.setCourierStatus(id, 'approved', u.id);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.approve')
  @Patch(':id/reject') reject(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.setCourierStatus(id, 'rejected', u.id);
  }
  /** Owner-only hard delete: the courier record is removed and his past
   *  deliveries lose the courier link (history kept). The user account stays. */
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.manage')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteCourier(id, u);
  }
}

@Controller('subscriptions')
@UseGuards(JwtAuthGuard)
export class SubscriptionsController {
  constructor(private svc: PeopleService) {}
  @Get('plans') plans() { return this.svc.listPlans(); }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('plans') createPlan(@Body(new ValidationPipe({ whitelist: true })) dto: PlanDto) {
    return this.svc.createPlan(dto);
  }
  @RequirePermissions('subscriptions.view')
  @Get('vendor/:vendorId') vendorSub(@Param('vendorId') id: string) {
    return this.svc.vendorSubscription(id);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId') createSub(@Param('vendorId') id: string, @Body('planId') planId: string) {
    return this.svc.createSubscription(id, planId);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Get('due/list') due() { return this.svc.listDue(7); }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post(':id/mark-cash-paid') cashPaid(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.markCashPaid(id, u);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post(':id/extend-grace') extend(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body('days') days: number) {
    return this.svc.extendGrace(id, u, Number(days) || 7);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/suspend') suspend(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.suspendVendor(id, u);
  }
  /** D3 — single owner endpoint that FULLY re-activates a vendor:
   *  clears the vendor suspension + the subscription suspension + any
   *  grace flag, so ordering works again immediately. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/reactivate') reactivate(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.reactivateVendor(id, u);
  }
  /** D8c — merchant -> Ahmed commission paid (cash / wallet / InstaPay /
   *  bank). Body: { amount, method? } — method defaults to 'cash'. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/commission-cash-paid') commissionCashPaid(
    @Param('vendorId') id: string, @CurrentUser() u: AuthedUser,
    @Body() b: { amount?: number; method?: string }) {
    return this.svc.markCommissionCashPaid(id, u, Number(b?.amount), b?.method ?? 'cash');
  }
}

@Controller('notifications')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('notifications.view')
export class NotificationsController {
  constructor(private svc: PeopleService) {}
  @Get() list(@CurrentUser() u: AuthedUser) { return this.svc.listNotifications(u.id); }
  @Get('unread-count') unread(@CurrentUser() u: AuthedUser) { return this.svc.unreadCount(u.id); }
  @Post(':id/read') read(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.markRead(u.id, id);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([
    Address, Courier, Subscription, SubscriptionPlan, Notification, Vendor, AuditLog, User,
    Delivery,
  ])],
  providers: [PeopleService],
  controllers: [AddressesController, CouriersController, SubscriptionsController, NotificationsController],
  exports: [PeopleService],
})
export class PeopleModule {}
