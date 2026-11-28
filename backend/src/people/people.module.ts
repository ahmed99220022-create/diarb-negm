// People module: customer addresses, courier self-registration + admin
// approval, vendor subscriptions (plans, cash-paid marking, grace extension,
// suspension), notifications.
import {
  Module, Injectable, Controller, Get, Post, Patch, Delete, Param, Body, Query,
  UseGuards, NotFoundException, ForbiddenException, BadRequestException,
  ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsString, IsOptional, IsNumber, IsBoolean, IsArray, Min, Max } from 'class-validator';
import {
  Address, Courier, Subscription, SubscriptionPlan, SubscriptionPayment,
  Notification, Vendor,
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
  /** Delivery company the courier belongs to (F16). Optional; null/empty
   *  = freelance («حر»). Visible attribute only — couriers stay pooled. */
  @IsOptional() @IsString() company?: string;
  /** Mandatory (Ahmed 2026-11-26): the courier must keep location ON at
   *  all times so the merchant sees the nearest courier. Registration is
   *  rejected when this is missing or false. */
  @IsBoolean() gpsAcknowledged!: boolean;
}
export class CourierUpdateDto {
  /** Owner sets/changes the courier's company (F16). Empty string or
   *  null clears it → freelance («حر»). */
  @IsOptional() @IsString() company?: string | null;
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
    @InjectRepository(SubscriptionPayment) private payments: Repository<SubscriptionPayment>,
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
  /** F16 — one view shape for every courier response: the stored
   *  `company` (null = freelance) plus the derived `affiliationLabel`
   *  («شركة X» or «حر»). */
  private courierView(c: Courier) {
    const company = c.company?.trim() ? c.company.trim() : null;
    return { ...c, company, affiliationLabel: company ? `شركة ${company}` : 'حر' };
  }
  /** Owner-only guard (F6/F16): the DB role must be admin — a JWT claim
   *  alone is not trusted, and no custom role may hold these powers. */
  private async assertOwner(user: AuthedUser) {
    const u = await this.users.findOne({ where: { id: user.id } });
    if (!u || u.role !== 'admin') throw new ForbiddenException('Only the owner can do this');
  }
  async registerCourier(userId: string, dto: CourierRegisterDto) {
    if (!dto.gpsAcknowledged) {
      throw new BadRequestException('GPS acknowledgement is required — the courier must keep location ON at all times');
    }
    const existing = await this.couriers.findOne({ where: { userId } });
    if (existing) throw new BadRequestException('Courier profile already exists');
    const saved = await this.couriers.save(this.couriers.create({
      userId, vehicleType: dto.vehicleType, licenseNo: dto.licenseNo,
      coverageAreas: dto.coverageAreas ?? [], status: 'pending_approval',
      company: dto.company?.trim() ? dto.company.trim() : null,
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
    return this.courierView(saved);
  }
  /** Owner sets/changes a courier's company (F16, PATCH /couriers/:id).
   *  Empty/null clears it → freelance («حر»). Owner-only (DB role check). */
  async updateCourier(id: string, admin: AuthedUser, dto: CourierUpdateDto) {
    await this.assertOwner(admin);
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('Courier not found');
    c.company = dto.company?.trim() ? dto.company.trim() : null;
    const saved = await this.couriers.save(c);
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'courier.company_set', resourceType: 'courier',
      resourceId: id, details: { company: saved.company ?? null },
    }));
    return this.courierView(saved);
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
      ...this.courierView(c),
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
    return this.courierView(c);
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
    return this.courierView(await this.couriers.save(c));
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
    return this.courierView(await this.couriers.save(c));
  }
  async myCourier(userId: string) {
    const c = await this.couriers.findOne({ where: { userId } });
    return c ? this.courierView(c) : null;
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
  // ---- R18 «المشتركين» — subscription / commission payment ledger ----
  /** Calendar month of a date as 'YYYY-MM'; period bounds of that month. */
  private monthOf(d: Date) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }
  private monthBounds(d: Date) {
    const y = d.getFullYear(), m = d.getMonth();
    const first = new Date(y, m, 1).toISOString().slice(0, 10);
    const last = new Date(y, m + 1, 0).toISOString().slice(0, 10);
    return { first, last };
  }
  /** Write one ledger row. Amounts are never invented: callers pass the
   *  real amount (plan price for a subscription month, the recorded
   *  amount for a commission). Rows with amount <= 0 are skipped. */
  private async recordPayment(p: {
    vendorId: string; subscriptionId?: string | null; kind: 'subscription' | 'commission';
    amount: number; method?: string | null; paidAt: Date; source?: 'live' | 'backfill';
  }) {
    if (!p.amount || Number(p.amount) <= 0) return null;
    const b = p.kind === 'subscription' ? this.monthBounds(p.paidAt) : null;
    return this.payments.save(this.payments.create({
      vendorId: p.vendorId, subscriptionId: p.subscriptionId ?? null,
      kind: p.kind, amount: Number(p.amount), method: p.method ?? null,
      paidAt: p.paidAt,
      periodStart: b ? b.first : null, periodEnd: b ? b.last : null,
      source: p.source ?? 'live',
    }));
  }
  /** One-time reconstruction of payments made BEFORE the ledger table
   *  existed (fix round 2, 2026-11-28). Sources, in order:
   *  (1) audit-log lines 'subscription.cash_paid' (date + vendor; amount
   *  = the vendor's plan price — the audit line carried no amount) and
   *  'commission.cash_paid' (amount + method are in the audit details);
   *  (2) subscription rows whose paidAt is set (covers seed rows that
   *  never wrote an audit line). Deduped per vendor + kind + calendar
   *  day, and guarded by «any backfill row exists» so it runs once. */
  async backfillSubscriptionPayments() {
    const already = await this.payments.count({ where: { source: 'backfill' } });
    if (already > 0) return { backfilled: 0, skipped: true };
    const seen = new Set<string>();
    const key = (vendorId: string, kind: string, d: Date) =>
      vendorId + '|' + kind + '|' + d.toISOString().slice(0, 10);
    for (const p of await this.payments.find()) seen.add(key(p.vendorId, p.kind, new Date(p.paidAt)));
    let inserted = 0;
    const entries = await this.audit.find({
      where: { action: 'subscription.cash_paid' },
      order: { createdAt: 'ASC' },
    });
    const commEntries = await this.audit.find({
      where: { action: 'commission.cash_paid' },
      order: { createdAt: 'ASC' },
    });
    for (const e of [...entries, ...commEntries]) {
      const det: any = (e.details ?? {}) as any;
      const vendorId = String(det.vendorId ?? e.resourceId ?? '');
      if (!vendorId) continue;
      const kind = e.action === 'commission.cash_paid' ? 'commission' : 'subscription';
      const paidAt = new Date(e.createdAt);
      if (seen.has(key(vendorId, kind, paidAt))) continue;
      let amount = 0; let method = 'cash'; let subscriptionId: string | null = null;
      if (kind === 'commission') {
        amount = Number(det.amount ?? 0); method = String(det.method ?? 'cash');
      } else {
        // F2 — the amount of a pre-ledger subscription payment is the
        // plan price of THE subscription row this audit line was written
        // for (resourceId = the subscription id at write time), NOT the
        // vendor's CURRENT plan price: terms can change (e.g. 350 → 500)
        // and backfilling old payments at the new price both inflates
        // lifetime paid and makes the subscriber row disagree with the
        // business-management view, which shows the same plan price.
        // Fallback to the current plan only when that row is gone.
        const rowId = String(e.resourceId ?? '');
        const rowSub = rowId ? await this.subs.findOne({ where: { id: rowId } }) : null;
        if (rowSub) {
          subscriptionId = rowSub.id;
          const rowPlan = await this.plans.findOne({ where: { id: rowSub.planId } });
          amount = Number(rowPlan?.priceMonthly ?? 0);
        } else {
          const sub = await this.vendorSubscription(vendorId);
          amount = Number(sub?.amountMonthly ?? 0); subscriptionId = sub?.id ?? null;
        }
      }
      if (!amount || amount <= 0) continue;
      await this.recordPayment({ vendorId, subscriptionId, kind: kind as any, amount, method, paidAt, source: 'backfill' });
      seen.add(key(vendorId, kind, paidAt)); inserted++;
    }
    const paidSubs = await this.subs.createQueryBuilder('s')
      .where('s."paidAt" IS NOT NULL').getMany();
    for (const s of paidSubs) {
      const paidAt = new Date(s.paidAt!);
      if (seen.has(key(s.vendorId, 'subscription', paidAt))) continue;
      const plan = await this.plans.findOne({ where: { id: s.planId } });
      const amount = Number(plan?.priceMonthly ?? 0);
      if (!amount || amount <= 0) continue;
      await this.recordPayment({ vendorId: s.vendorId, subscriptionId: s.id, kind: 'subscription', amount, method: s.paymentMethod ?? 'cash', paidAt, source: 'backfill' });
      seen.add(key(s.vendorId, 'subscription', paidAt)); inserted++;
    }
    return { backfilled: inserted, skipped: false };
  }
  /** «المشتركين» (R18): one row per vendor with everything the owner
   *  needs — identity, current subscription, payment pattern, lifetime
   *  totals, and what he owes. RULES (documented, no hidden math):
   *  - pattern is computed from the MONTHS with a subscription payment,
   *    from the earliest subscription start month through the current
   *    month: every month paid = «مستمر»; paid months with no gaps but
   *    the last paid month before the current one = «اشترك ثم توقف»;
   *    gaps in the middle = «متقطع»; no payment at all = «لم يدفع بعد».
   *  - owed = unpaid months in that same range × the CURRENT monthly
   *    amount. Suspension does not cancel the debt (it is the consequence
   *    of non-payment); only deletion ends it.
   *  - totalMonthly sums the current amount of subscribers whose
   *    subscription is active or in grace. totalPaidInRange sums
   *    subscription payments whose paidAt falls in [from, to] (all time
   *    when the range is omitted); totalPaidLifetime ignores the range.
   *  - q matches business name, owner name/email, or category name. */
  async listSubscribers(opts: { from?: string; to?: string; q?: string }) {
    await this.backfillSubscriptionPayments();
    const from = opts.from && !isNaN(Date.parse(opts.from)) ? new Date(opts.from + 'T00:00:00.000Z') : null;
    const to = opts.to && !isNaN(Date.parse(opts.to)) ? new Date(opts.to + 'T23:59:59.999Z') : null;
    const q = (opts.q || '').trim().toLowerCase();
    const vendors = await this.vendors.find({ order: { createdAt: 'ASC' } });
    const now = new Date();
    const curMonth = this.monthOf(now);
    const rows: any[] = [];
    for (const v of vendors) {
      const owner = await this.users.findOne({ where: { id: v.ownerId } });
      const cat = v.categoryId
        ? await this.vendors.manager.getRepository('Category' as any).findOne({ where: { id: v.categoryId } }).catch(() => null)
        : null;
      const catName = (cat as any)?.nameAr ?? (cat as any)?.name ?? null;
      const subs = await this.subs.find({ where: { vendorId: v.id }, order: { createdAt: 'ASC' } });
      const latest = subs.length ? subs[subs.length - 1] : null;
      const sub = latest ? await this.vendorSubscription(v.id) : null;
      const amountMonthly = sub ? Number(sub.amountMonthly ?? 0) : null;
      const allPayments = await this.payments.find({ where: { vendorId: v.id }, order: { paidAt: 'ASC' } });
      const subPayments = allPayments.filter((p) => p.kind === 'subscription');
      const commPayments = allPayments.filter((p) => p.kind === 'commission');
      const paidMonths = [...new Set(subPayments.map((p) => this.monthOf(new Date(p.paidAt))))].sort();
      // First month of the obligation: earliest subscription start (or first payment month).
      let firstMonth: string | null = null;
      if (subs.length && subs[0].startsAt) {
        const s0: any = subs[0].startsAt;
        firstMonth = (s0 instanceof Date ? s0.toISOString() : String(s0)).slice(0, 7);
      }
      if (paidMonths.length && (!firstMonth || paidMonths[0] < firstMonth)) firstMonth = paidMonths[0];
      // Months in [firstMonth .. current] with no subscription payment.
      let owedMonths = 0;
      if (firstMonth) {
        let [y, m] = firstMonth.split('-').map(Number);
        const [cy, cm] = curMonth.split('-').map(Number);
        while (y < cy || (y === cy && m <= cm)) {
          const mm = y + '-' + String(m).padStart(2, '0');
          if (!paidMonths.includes(mm)) owedMonths++;
          m++; if (m > 12) { m = 1; y++; }
        }
      }
      let pattern: 'continuous' | 'stopped' | 'intermittent' | 'none';
      let patternLabel: string;
      if (!paidMonths.length) { pattern = 'none'; patternLabel = 'لم يدفع أي اشتراك بعد'; }
      else if (paidMonths[paidMonths.length - 1] === curMonth && owedMonths === 0) { pattern = 'continuous'; patternLabel = 'مستمر'; }
      else if (owedMonths > 0 && paidMonths[paidMonths.length - 1] !== curMonth && this.monthsHaveGap(paidMonths)) { pattern = 'intermittent'; patternLabel = 'متقطع — شهر وشهر'; }
      else if (paidMonths[paidMonths.length - 1] !== curMonth) { pattern = 'stopped'; patternLabel = 'اشترك ثم توقف'; }
      else { pattern = 'intermittent'; patternLabel = 'متقطع — شهر وشهر'; }
      const inRange = (p: SubscriptionPayment) => {
        const t = new Date(p.paidAt).getTime();
        if (from && t < from.getTime()) return false;
        if (to && t > to.getTime()) return false;
        return true;
      };
      const rangeSub = subPayments.filter(inRange);
      const rangeComm = commPayments.filter(inRange);
      const totalPaidLifetime = subPayments.reduce((a, p) => a + Number(p.amount), 0);
      const totalCommissionLifetime = commPayments.reduce((a, p) => a + Number(p.amount), 0);
      // F2 — startsAt is the FIRST subscription date, never null when a
      // subscription exists: the earliest subscription row's startsAt
      // (terms changes and reactivations must NOT move it — see
      // setVendorTerms/createSubscription/reactivateVendor below). Legacy
      // fallbacks: earliest payment date, then earliest row's createdAt.
      // Previously startsAt came from the LATEST subscription row, and
      // reactivateVendor reset it to "today" whenever a period ended —
      // so the live tab showed «—»/a fresh date instead of the real start.
      const toDayStr = (d: unknown): string | null => {
        if (d == null) return null;
        if (d instanceof Date) return d.toISOString().slice(0, 10);
        return String(d).slice(0, 10);
      };
      let startsAt: string | null = subs.length ? toDayStr(subs[0].startsAt) : null;
      if (!startsAt && subPayments.length) startsAt = toDayStr(subPayments[0].paidAt);
      if (!startsAt && subs.length) startsAt = toDayStr(subs[0].createdAt);
      const endsAt: string | null = sub ? toDayStr(sub.endsAt) : null;
      // F2 — status is the LEDGER-derived payment standing
      // (paid/owed/grace/suspended), not the subscription row's status:
      // the live tab showed «مدفوع» from the row status while the ledger
      // said nothing was paid. The raw subscription status stays visible
      // as subscriptionStatus. A vendor with no subscription owes nothing
      // (standing 'paid') but pattern 'none' says he never subscribed.
      let status: 'paid' | 'owed' | 'grace' | 'suspended';
      if (v.status === 'suspended' || sub?.status === 'suspended') status = 'suspended';
      else if (sub?.status === 'grace') status = 'grace';
      else if (owedMonths > 0) status = 'owed';
      else if (amountMonthly != null && !paidMonths.includes(curMonth)) status = 'owed';
      else status = 'paid';
      const row = {
        vendorId: v.id, businessName: v.nameAr, categoryId: v.categoryId, categoryName: catName,
        // Contract aliases: `category` (= category name) and `amount`
        // (= the approved monthly amount) are the field names the
        // subscribers tab reads; amountMonthly/categoryName stay for
        // backwards compatibility.
        category: catName, amount: amountMonthly,
        ownerName: owner?.fullName ?? null, ownerEmail: owner?.email ?? null, ownerPhone: owner?.phone ?? null,
        vendorStatus: v.status,
        subscriptionId: sub?.id ?? null, planName: sub?.planName ?? null,
        amountMonthly, status, subscriptionStatus: sub?.status ?? null,
        startsAt, endsAt,
        lastPaidAt: subPayments.length ? subPayments[subPayments.length - 1].paidAt : null,
        lastPaymentMethod: subPayments.length ? subPayments[subPayments.length - 1].method : null,
        pattern, patternLabel, paidMonths,
        totalPaidLifetime, totalCommissionLifetime,
        totalPaidInRange: rangeSub.reduce((a, p) => a + Number(p.amount), 0),
        totalCommissionInRange: rangeComm.reduce((a, p) => a + Number(p.amount), 0),
        owedMonths, owedAmount: owedMonths * (amountMonthly ?? 0),
        paymentsInRange: rangeSub.map((p) => ({ id: p.id, kind: p.kind, amount: Number(p.amount), method: p.method, paidAt: p.paidAt, periodStart: p.periodStart, periodEnd: p.periodEnd })),
        // Contract alias: `payments` = the in-range subscription payments.
        payments: rangeSub.map((p) => ({ id: p.id, kind: p.kind, amount: Number(p.amount), method: p.method, paidAt: p.paidAt, periodStart: p.periodStart, periodEnd: p.periodEnd })),
        commissionInRange: rangeComm.map((p) => ({ id: p.id, kind: p.kind, amount: Number(p.amount), method: p.method, paidAt: p.paidAt })),
      };
      if (q) {
        const hay = [row.businessName, row.ownerName, row.ownerEmail, row.categoryName].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(q)) continue;
      }
      rows.push(row);
    }
    const totals = {
      count: rows.length,
      totalMonthly: rows.filter((r) => r.amountMonthly && (r.subscriptionStatus === 'active' || r.subscriptionStatus === 'grace'))
        .reduce((a, r) => a + Number(r.amountMonthly), 0),
      totalPaidInRange: rows.reduce((a, r) => a + r.totalPaidInRange, 0),
      totalCommissionInRange: rows.reduce((a, r) => a + r.totalCommissionInRange, 0),
      totalPaidLifetime: rows.reduce((a, r) => a + r.totalPaidLifetime, 0),
      totalOwed: rows.reduce((a, r) => a + r.owedAmount, 0),
    };
    return { subscribers: rows, totals, from: opts.from ?? null, to: opts.to ?? null, q: opts.q ?? null };
  }
  /** True when the paid months contain a gap in the middle (a missed
   *  month followed later by another paid month). */
  private monthsHaveGap(paidMonths: string[]) {
    if (paidMonths.length < 2) return false;
    const idx = (mm: string) => { const [y, m] = mm.split('-').map(Number); return y * 12 + m; };
    for (let i = 1; i < paidMonths.length; i++) {
      if (idx(paidMonths[i]) - idx(paidMonths[i - 1]) > 1) return true;
    }
    return false;
  }

  async listDue(days = 7) {
    const until = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
    return this.subs.createQueryBuilder('s')
      .where('s.endsAt <= :until', { until })
      .andWhere('s.status IN (:...st)', { st: ['active', 'grace'] })
      .orderBy('s.endsAt', 'ASC').getMany();
  }
  /** Create (or re-point) a vendor's subscription. F2 — ONE current
   *  subscription row per vendor: if the vendor already has one, its
   *  plan is updated IN PLACE instead of inserting a second row.
   *  Creating a fresh row on every terms change was the disagreement
   *  engine behind the live «350 مدفوع vs 500 لم يدفع بعد»: two rows
   *  with two plan prices, and every view picked "latest by createdAt"
   *  — a tie away from picking a different row. startsAt (the FIRST
   *  subscription date) is preserved on the existing row. */
  async createSubscription(vendorId: string, planId: string) {
    const plan = await this.plans.findOne({ where: { id: planId } });
    if (!plan) throw new NotFoundException('Plan not found');
    const existing = await this.subs.findOne({ where: { vendorId }, order: { createdAt: 'DESC' } });
    const now = new Date();
    const ends = new Date(now); ends.setMonth(ends.getMonth() + 1);
    if (existing) {
      existing.planId = planId;
      existing.status = 'active';
      existing.graceUntil = null;
      if (existing.endsAt < now.toISOString().slice(0, 10)) {
        existing.endsAt = ends.toISOString().slice(0, 10);
      }
      return this.subs.save(existing);
    }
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
    // R18: write the payment to the ledger (amount = the plan price).
    const plan = await this.plans.findOne({ where: { id: s.planId } });
    await this.recordPayment({
      vendorId: s.vendorId, subscriptionId: s.id, kind: 'subscription',
      amount: Number(plan?.priceMonthly ?? 0), method: 'cash', paidAt: new Date(s.paidAt),
    });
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
    // R18: the commission payment ALSO goes to the ledger (it used to
    // exist only as an audit line).
    await this.recordPayment({
      vendorId, kind: 'commission', amount, method, paidAt,
    });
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
        // F2 — startsAt is the FIRST subscription date and is NEVER
        // moved by a reactivation (the old code set startsAt = today
        // here, erasing the vendor's real start date).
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
  /** F3 — the bell is scoped to the EFFECTIVE identity, server-side:
   *  the caller only ever sees notifications addressed to his own user
   *  id. An impersonated employee session (POST /auth/impersonate)
   *  carries the EMPLOYEE's own token, so the owner's notifications are
   *  unreachable from it — the old failure was the owner token being
   *  reused client-side for the "act as employee" view, which returned
   *  all 13 owner notifications. Action metadata (data.actionKind —
   *  the approve/reject actions) is present ONLY when the effective
   *  identity is the owner: a vendor's own approval notification and
   *  any employee's notifications carry no actions, even if an old
   *  stored row still has an actionKind in its data. */
  async listNotifications(user: AuthedUser) {
    const rows = await this.notifications.find({ where: { userId: user.id }, order: { createdAt: 'DESC' }, take: 50 });
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    const isOwner = dbUser?.role === 'admin';
    if (isOwner) return rows;
    return rows.map((n) => {
      const { actionKind: _ak, actions: _ac, ...rest } = (n.data ?? {}) as Record<string, unknown>;
      return { ...n, data: rest };
    });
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
  /** F16 — owner sets/changes the courier's company (affiliation).
   *  Body: { company?: string | null } — empty/null clears it (freelance). */
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.manage')
  @Patch(':id') update(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CourierUpdateDto) {
    return this.svc.updateCourier(id, u, dto);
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
  /** R18 «المشتركين»: per-subscriber subscription view + totals.
   *  Query: ?from=YYYY-MM-DD&to=YYYY-MM-DD&q=text. Owner-only in
   *  practice (subscriptions.manage); the frontend tab is owner-only. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Get('admin/subscribers') subscribers(
    @Query('from') from?: string, @Query('to') to?: string, @Query('q') q?: string,
  ) { return this.svc.listSubscribers({ from, to, q }); }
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
  @Get() list(@CurrentUser() u: AuthedUser) { return this.svc.listNotifications(u); }
  @Get('unread-count') unread(@CurrentUser() u: AuthedUser) { return this.svc.unreadCount(u.id); }
  @Post(':id/read') read(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.markRead(u.id, id);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([
    Address, Courier, Subscription, SubscriptionPlan, SubscriptionPayment,
    Notification, Vendor, AuditLog, User,
    Delivery,
  ])],
  providers: [PeopleService],
  controllers: [AddressesController, CouriersController, SubscriptionsController, NotificationsController],
  exports: [PeopleService],
})
export class PeopleModule {}
