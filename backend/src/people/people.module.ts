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
import { IsString, IsOptional, IsNumber, IsBoolean, IsArray } from 'class-validator';
import {
  Address, Courier, Subscription, SubscriptionPlan, Notification, Vendor,
  AuditLog, User,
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
  ) {}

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
   *  have no name column of their own — the name lives on the User). */
  async listCouriersEnriched(status?: string) {
    const list = await this.listCouriers(status);
    const users = list.length
      ? await this.users.find({ where: list.map((c) => ({ id: c.userId })) })
      : [];
    const byId: Record<string, (typeof users)[number]> = {};
    users.forEach((u) => { byId[u.id] = u; });
    return list.map((c) => ({
      ...c,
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
  async setAvailability(userId: string, availability: 'available' | 'busy') {
    const c = await this.couriers.findOne({ where: { userId } });
    if (!c) throw new NotFoundException('Courier profile not found');
    c.availability = availability; return this.couriers.save(c);
  }
  async myCourier(userId: string) {
    return this.couriers.findOne({ where: { userId } });
  }

  // ---- subscriptions ----
  listPlans() { return this.plans.find({ where: { isActive: true } }); }
  createPlan(dto: PlanDto) { return this.plans.save(this.plans.create(dto)); }

  async vendorSubscription(vendorId: string) {
    return this.subs.findOne({ where: { vendorId }, order: { createdAt: 'DESC' } });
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
  /** Admin marks a subscription paid in CASH (temporary path until Fawry). */
  async markCashPaid(id: string, admin: AuthedUser) {
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Subscription not found');
    s.status = 'active'; s.paymentMethod = 'cash'; s.paidAt = new Date();
    await this.subs.save(s);
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'subscription.cash_paid', resourceType: 'subscription',
      resourceId: id, details: { vendorId: s.vendorId },
    }));
    return s;
  }
  /** Admin extends the grace period (delays suspension). */
  async extendGrace(id: string, admin: AuthedUser, days: number) {
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Subscription not found');
    const base = s.graceUntil ? new Date(s.graceUntil) : new Date(s.endsAt);
    base.setDate(base.getDate() + days);
    s.graceUntil = base.toISOString().slice(0, 10);
    s.status = 'grace';
    await this.subs.save(s);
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
  ])],
  providers: [PeopleService],
  controllers: [AddressesController, CouriersController, SubscriptionsController, NotificationsController],
  exports: [PeopleService],
})
export class PeopleModule {}
