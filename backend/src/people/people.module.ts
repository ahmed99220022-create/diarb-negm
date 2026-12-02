// People module: customer addresses, courier self-registration + admin
// approval, vendor subscriptions (plans, cash-paid marking, grace extension,
// suspension), notifications.
import {
  Module, Injectable, Controller, Get, Post, Patch, Delete, Param, Body, Query,
  UseGuards, NotFoundException, ForbiddenException, BadRequestException,
  ConflictException, ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, LessThan } from 'typeorm';
import { IsString, IsOptional, IsNumber, IsBoolean, IsArray, Min, Max } from 'class-validator';
import {
  Address, Courier, Subscription, SubscriptionPlan, SubscriptionPayment,
  SubscriptionPaymentReceipt, AppConfig,
  Notification, Vendor, Category, Order,
  AuditLog, User, Delivery, RefundRequest, WalletLedgerEntry, SupportTicket,
} from '../entities';
import { JwtAuthGuard, RolesGuard, Roles, CurrentUser, dayStr, dayStart, dayEnd } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';
import { GLOBAL_COMMISSION_RATE_KEY, parseGlobalCommissionRate } from '../commission';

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
/** Fix round 14 (note 10) — delivery vehicles. Tuk-tuk joins motorcycle /
 *  bicycle / car / on foot. Stored values are the codes; the frontend
 *  shows the Arabic label. 'توكتوك' (and 'tuk-tuk') are accepted as
 *  aliases of 'tuk_tuk'. Anything else is a 400 — the vehicle list is
 *  closed, so a typo can never silently become a vehicle. */
export const COURIER_VEHICLE_TYPES = ['motorcycle', 'bicycle', 'car', 'on_foot', 'tuk_tuk'] as const;
export type CourierVehicleType = (typeof COURIER_VEHICLE_TYPES)[number];
export const COURIER_VEHICLE_LABELS_AR: Record<string, string> = {
  motorcycle: 'موتوسيكل',
  bicycle: 'دراجة',
  car: 'سيارة',
  on_foot: 'على الأقدام',
  tuk_tuk: 'توكتوك',
};
export function normalizeVehicleType(v?: string | null): string | undefined {
  if (v === undefined || v === null || String(v).trim() === '') return undefined;
  const t = String(v).trim();
  if (t === 'توكتوك' || t === 'tuk-tuk' || t === 'tuktuk') return 'tuk_tuk';
  if ((COURIER_VEHICLE_TYPES as readonly string[]).includes(t)) return t;
  throw new BadRequestException(
    `Unsupported vehicleType — allowed: ${COURIER_VEHICLE_TYPES.join(', ')} (توكتوك = tuk_tuk)`,
  );
}
/** Fix round 14 (note 10) — coverage areas are a free list of place names
 *  the courier writes himself (villages / hamlets / cities where he is
 *  usually present). Cleaned: trimmed, empties dropped, duplicates
 *  removed, at most 50 names. */
export function cleanCoverageAreas(a?: string[] | null): string[] | undefined {
  if (a === undefined || a === null) return undefined;
  if (!Array.isArray(a)) throw new BadRequestException('coverageAreas must be an array of place names');
  const out: string[] = [];
  for (const x of a) {
    const t = String(x ?? '').trim();
    if (t && !out.includes(t)) out.push(t);
  }
  if (out.length > 50) throw new BadRequestException('At most 50 coverage areas');
  return out;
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
export class CourierJoinRequestDto {
  /** Minimal join-request payload from the «عايز توصّل طلبات؟» form (fix
   *  round 4, G7): the form has no vehicle/coverage fields — only an
   *  optional detail note. All fields optional except the GPS ack. */
  @IsOptional() @IsString() vehicleType?: string;
  @IsOptional() @IsString() licenseNo?: string;
  @IsOptional() @IsArray() coverageAreas?: string[];
  @IsOptional() @IsString() company?: string;
  @IsOptional() @IsString() detail?: string;
  /** Mandatory (Ahmed 2026-11-26): the courier must keep location ON at
   *  all times. The join form shows the GPS warning; the request is
   *  rejected without the acknowledgement — same rule as register. */
  @IsBoolean() gpsAcknowledged!: boolean;
}
export class CourierUpdateDto {
  /** Owner sets/changes the courier's company (F16). Empty string or
   *  null clears it → freelance («حر»). */
  @IsOptional() @IsString() company?: string | null;
  /** Fix round 14 (note 10): the owner may also correct the vehicle
   *  (tuk-tuk included) and the coverage-area list. */
  @IsOptional() @IsString() vehicleType?: string;
  @IsOptional() @IsArray() coverageAreas?: string[];
}
/** Fix round 14 (note 10): the courier updates his OWN profile —
 *  vehicle (tuk-tuk included), the villages/hamlets/cities he covers,
 *  and his company affiliation. Only his own record (userId from JWT). */
export class CourierSelfUpdateDto {
  @IsOptional() @IsString() vehicleType?: string;
  @IsOptional() @IsArray() coverageAreas?: string[];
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

/** R35 (D-1) — the FOUR real subscription-payment methods, both
 *  directions (merchant -> Ahmed, same as customer -> merchant).
 *  Anything else is rejected with 400. */
export const SUBSCRIPTION_PAYMENT_METHODS = ['cash', 'wallet', 'instapay', 'bank_transfer'] as const;

/** R35 (D-1) — a merchant submits the evidence of a subscription
 *  payment he made OUTSIDE the app: the method he used, the amount
 *  (must equal the plan price exactly) and, for non-cash methods, the
 *  transfer receipt number. Cash has no receipt number. */
export class SubmitSubscriptionReceiptDto {
  @IsString() method!: string;
  @IsNumber() amount!: number;
  @IsOptional() @IsString() receiptNumber?: string;
}

/** R35 (D-1) — the owner records a subscription payment directly
 *  (he received it: cash in hand, or a transfer he verified himself).
 *  Mirrors markCommissionCashPaid. */
export class RecordSubscriptionPaymentDto {
  @IsOptional() @IsString() method?: string;
  @IsOptional() @IsString() receiptNumber?: string;
}

/** R35 (D-1) — Ahmed's registered payment details, shown to a merchant
 *  so he can pay his subscription to the right place. Same shape as a
 *  vendor's PaymentDetails (bank + 3 wallets + InstaPay); blanks are
 *  dropped on save, never stored. Seeded empty — Ahmed fills it in
 *  from the owner panel; no value is ever invented. */
export class OwnerPaymentDetailsDto {
  @IsOptional() @IsString() bankAccount?: string;
  @IsOptional() @IsString() bankName?: string;
  @IsOptional() @IsString() instapay?: string;
  @IsOptional() wallets?: { vodafone?: string; etisalat?: string; orange?: string };
}

/** Fix round 6, I8 — preloaded inputs for buildSubscriptionSummary:
 *  one bulk query per table for a whole vendor list, instead of ~5
 *  queries per vendor. */
export type SubscriptionContext = {
  owners: Map<string, User>;
  catNames: Map<string, string | null>;
  subsByVendor: Map<string, Subscription[]>;
  plansById: Map<string, SubscriptionPlan>;
  paymentsByVendor: Map<string, SubscriptionPayment[]>;
  /** Fix round 14 (note 5 — auto-deduct): approved refunds still owed
   *  by each business (count + remaining EGP). The subscription the
   *  business owes the owner is NEVER reduced by these — they are a
   *  separate obligation line (business → customer), shown so the
   *  merchant settlement reflects approved refunds. */
  pendingRefundsByVendor: Map<string, { count: number; total: number }>;
  /** R35 (settings C-D1) — accrued commission per vendor (EGP): Σ
   *  non-cancelled order totals × the vendor's STORED commission % —
   *  the SAME definition the admin reports use (admin.module
   *  bookingsCounts / revenueReport), so the subscribers/dues figures
   *  and the reports can never disagree. Commission PAID is already
   *  in paymentsByVendor (ledger kind='commission'); owed = accrued
   *  − paid, computed in buildSubscriptionSummary. */
  commissionAccruedByVendor: Map<string, number>;
};

@Injectable()
export class PeopleService {
  constructor(
    @InjectRepository(Address) private addresses: Repository<Address>,
    @InjectRepository(Courier) private couriers: Repository<Courier>,
    @InjectRepository(Subscription) private subs: Repository<Subscription>,
    @InjectRepository(SubscriptionPlan) private plans: Repository<SubscriptionPlan>,
    @InjectRepository(SubscriptionPayment) private payments: Repository<SubscriptionPayment>,
    @InjectRepository(SubscriptionPaymentReceipt) private subReceipts: Repository<SubscriptionPaymentReceipt>,
    @InjectRepository(AppConfig) private appConfig: Repository<AppConfig>,
    @InjectRepository(Notification) private notifications: Repository<Notification>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Delivery) private deliveries: Repository<Delivery>,
    @InjectRepository(RefundRequest) private refunds: Repository<RefundRequest>,
    @InjectRepository(WalletLedgerEntry) private walletLedger: Repository<WalletLedgerEntry>,
    @InjectRepository(SupportTicket) private tickets: Repository<SupportTicket>,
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
  async deleteAddress(user: AuthedUser, id: string) {
    // Fix round 10 — the owner (platform owner, DB role admin) may
    // delete ANY address; the address owner may delete his own. The
    // old code only matched the caller's own id, so the owner got a
    // 404 deleting a customer's address and the shops address-delete
    // button was dead for him. Strangers still get a 404 (no leak).
    const a = await this.addresses.findOne({ where: { id } });
    if (!a) throw new NotFoundException('Address not found');
    if (a.userId !== user.id) {
      const dbUser = await this.users.findOne({ where: { id: user.id } });
      if (!dbUser || dbUser.role !== 'admin') throw new NotFoundException('Address not found');
    }
    await this.addresses.remove(a); return { deleted: true };
  }

  // ---- couriers ----
  /** Strip a leading «شركة» from a company name before labelling (fix
   *  round 4: typing a name that already starts with «شركة» used to
   *  render «شركة شركة …»). The STORED value is untouched — only the
   *  derived label normalises. */
  private companyLabelName(company: string | null | undefined): string | null {
    const c = company?.trim() ? company.trim() : null;
    if (!c) return null;
    return c.replace(/^شركة\s+/, '').trim() || null;
  }
  /** F16 — one view shape for every courier response: the stored
   *  `company` (null = freelance) plus the derived `affiliationLabel`
   *  («شركة X» or «حر»). Fix round 14: also the Arabic vehicle label
   *  and a guaranteed-array coverage list (the courier writes the
   *  villages/hamlets/cities he covers himself). */
  private courierView(c: Courier) {
    const company = c.company?.trim() ? c.company.trim() : null;
    const labelName = this.companyLabelName(company);
    return {
      ...c,
      company,
      affiliationLabel: labelName ? `شركة ${labelName}` : 'حر',
      coverageAreas: c.coverageAreas ?? [],
      vehicleTypeLabelAr: c.vehicleType
        ? (COURIER_VEHICLE_LABELS_AR[c.vehicleType] ?? c.vehicleType)
        : null,
    };
  }
  /** Owner-only guard (F6/F16): the DB role must be admin — a JWT claim
   *  alone is not trusted, and no custom role may hold these powers. */
  private async assertOwner(user: AuthedUser) {
    const u = await this.users.findOne({ where: { id: user.id } });
    if (!u || u.role !== 'admin') throw new ForbiddenException('Only the owner can do this');
  }
  /** Shared create/re-open for a courier join request (fix round 4, G7).
   *  A REJECTED courier may register again — the old row is re-opened as
   *  `pending_approval` with the new details instead of a 400 (the old
   *  code rejected every re-registration, so a refused courier could
   *  never come back). A pending/approved/suspended row still 400s. */
  private async upsertCourierRequest(userId: string, dto: {
    vehicleType?: string; licenseNo?: string; coverageAreas?: string[];
    company?: string; note?: string | null;
  }) {
    const existing = await this.couriers.findOne({ where: { userId } });
    if (existing && existing.status !== 'rejected') {
      throw new BadRequestException('Courier profile already exists');
    }
    // Fix round 14: tuk-tuk is a vehicle now (and 'توكتوك' is its alias);
    // an unknown vehicle is a 400, never stored silently.
    const vehicleType = normalizeVehicleType(dto.vehicleType) ?? dto.vehicleType;
    const coverageAreas = cleanCoverageAreas(dto.coverageAreas) ?? dto.coverageAreas;
    const company = dto.company?.trim() ? dto.company.trim() : null;
    let saved: Courier;
    if (existing) {
      existing.vehicleType = vehicleType ?? existing.vehicleType;
      existing.licenseNo = dto.licenseNo ?? existing.licenseNo;
      existing.coverageAreas = coverageAreas ?? existing.coverageAreas;
      existing.company = company;
      existing.note = dto.note ?? existing.note ?? null;
      existing.status = 'pending_approval';
      existing.gpsAcknowledged = true;
      existing.gpsAckAt = new Date();
      saved = await this.couriers.save(existing);
    } else {
      saved = await this.couriers.save(this.couriers.create({
        userId, vehicleType, licenseNo: dto.licenseNo,
        coverageAreas: coverageAreas ?? [], status: 'pending_approval',
        company, note: dto.note ?? null,
        gpsAcknowledged: true, gpsAckAt: new Date(),
      }));
    }
    // Owner must act: a courier request lands in his bell with an action.
    // Fix round 16 (R-33): the notification carried only {courierId,
    // actionKind} — no name anywhere — so the bell showed the generic
    // label «مسؤول توصيل» AS the person. B-03 style: the applicant's
    // real name + userId in the body AND in `data`.
    const _r16applicant = await this.users.findOne({ where: { id: userId } });
    const _r16applicantName = _r16applicant?.fullName ?? null;
    const admins = await this.users.find({ where: { role: 'admin', status: 'active' } });
    for (const a of admins) {
      await this.notifications.save(this.notifications.create({
        userId: a.id, type: 'courier', titleAr: 'طلب انضمام مسؤول توصيل جديد',
        bodyAr: `طلب انضمام مسؤول توصيل جديد من «${_r16applicantName ?? 'مستخدم'}» — راجع طلبه وفعّل حسابه`,
        data: { courierId: saved.id, actionKind: 'courier_approval', customerId: userId, customerName: _r16applicantName, userId },
      }));
    }
    return this.courierView(saved);
  }
  async registerCourier(userId: string, dto: CourierRegisterDto) {
    if (!dto.gpsAcknowledged) {
      throw new BadRequestException('GPS acknowledgement is required — the courier must keep location ON at all times');
    }
    return this.upsertCourierRequest(userId, dto);
  }
  /** G7 — the join page's «عايز توصّل طلبات؟» form posts HERE (the old
   *  form was local-only: it wrote to localStorage and the owner never
   *  saw it — the courier request never reached the delivery section or
   *  the join-requests list). Same server record as a full registration
   *  (`pending_approval` + owner bell notification), so it appears in
   *  GET /couriers, GET /join-requests and the owner's delivery section,
   *  and the owner approves it with PATCH /couriers/:id/approve. */
  async joinRequestCourier(userId: string, dto: CourierJoinRequestDto) {
    if (!dto.gpsAcknowledged) {
      throw new BadRequestException('GPS acknowledgement is required — the courier must keep location ON at all times');
    }
    return this.upsertCourierRequest(userId, {
      vehicleType: dto.vehicleType, licenseNo: dto.licenseNo,
      coverageAreas: dto.coverageAreas, company: dto.company,
      note: dto.detail?.trim() ? dto.detail.trim() : null,
    });
  }
  /** Owner sets/changes a courier's company (F16, PATCH /couriers/:id).
   *  Empty/null clears it → freelance («حر»). Owner-only (DB role check).
   *  Fix round 14: the owner may also correct the vehicle (tuk-tuk
   *  included) and the coverage-area list. */
  async updateCourier(id: string, admin: AuthedUser, dto: CourierUpdateDto) {
    await this.assertOwner(admin);
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('Courier not found');
    c.company = dto.company?.trim() ? dto.company.trim() : null;
    const vehicleType = normalizeVehicleType(dto.vehicleType);
    if (vehicleType !== undefined) c.vehicleType = vehicleType;
    const coverageAreas = cleanCoverageAreas(dto.coverageAreas);
    if (coverageAreas !== undefined) c.coverageAreas = coverageAreas;
    const saved = await this.couriers.save(c);
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'courier.company_set', resourceType: 'courier',
      resourceId: id, details: { company: saved.company ?? null },
    }));
    return this.courierView(saved);
  }
  /** Fix round 14 (note 10): the courier updates his OWN profile —
   *  vehicle, coverage areas (the villages/hamlets/cities he writes
   *  himself), company. Only his own record; a stranger's record is
   *  never touched (userId comes from the JWT, not the body). */
  async updateMyCourier(userId: string, dto: CourierSelfUpdateDto) {
    const c = await this.couriers.findOne({ where: { userId } });
    if (!c) throw new NotFoundException('Courier profile not found');
    const vehicleType = normalizeVehicleType(dto.vehicleType);
    if (vehicleType !== undefined) c.vehicleType = vehicleType;
    const coverageAreas = cleanCoverageAreas(dto.coverageAreas);
    if (coverageAreas !== undefined) c.coverageAreas = coverageAreas;
    if (dto.company !== undefined) {
      c.company = dto.company?.trim() ? dto.company.trim() : null;
    }
    const saved = await this.couriers.save(c);
    await this.audit.save(this.audit.create({
      actorId: userId, action: 'courier.profile_updated', resourceType: 'courier',
      resourceId: saved.id,
      details: { vehicleType: saved.vehicleType ?? null, coverageAreas: saved.coverageAreas ?? [] },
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
    // Fix round 18 (B-03): the transition matters, not just the target.
    // An unsuspend (suspended -> approved) is a RESUMPTION, not a new
    // approval — it must not re-send «تم اعتماد حساب التوصيل» nor
    // re-promote the role (the courier was already approved once).
    const prevStatus = c.status;
    c.status = status;
    await this.couriers.save(c);
    await this.audit.save(this.audit.create({
      actorId: adminId, action: `courier.${status}`, resourceType: 'courier', resourceId: id,
    }));
    // Phase 3 (mirrors the vendor promotion in Phase 2): approving a courier
    // promotes his account from customer to courier so he gains
    // deliveries.accept / deliveries.update_status. Admins, vendors and
    // custom-role staff are never touched.
    if (status === 'approved' && prevStatus !== 'suspended') {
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
    // Fix round 18 (B-03): suspending notifies the courier (mirrors the
    // approve notification; same type/data shape). The status alone
    // gates everything — availableCouriers excludes non-approved and
    // updateLocation 403s non-approved — so the role is NOT demoted.
    if (status === 'suspended') {
      await this.notifications.save(this.notifications.create({
        userId: c.userId, type: 'courier', titleAr: 'تم إيقاف حساب التوصيل مؤقتًا',
        bodyAr: 'أوقف مالك المنصة حساب التوصيل الخاص بك مؤقتًا — لن تصلك مهام جديدة حتى يعيد تفعيله.',
        data: { courierId: c.id },
      }));
    }
    return this.courierView(c);
  }
  /** Fix round 18 (B-03, D-ROL-8) — suspend a courier. 409 when already
   *  suspended, or when never approved (pending/rejected: the correct
   *  action there is reject, not suspend). The HTTP route is the only
   *  caller of the 409 checks; the grants user-suspend path keeps
   *  calling setCourierStatus directly (no 409 there). */
  async suspendCourier(id: string, adminId: string) {
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('Courier not found');
    if (c.status === 'suspended') throw new ConflictException('Courier already suspended');
    if (c.status === 'pending_approval' || c.status === 'rejected') throw new ConflictException('Courier was never approved');
    return this.setCourierStatus(id, 'suspended', adminId);
  }
  /** Fix round 18 (B-03, D-ROL-8) — resume a suspended courier. 409
   *  when not currently suspended. The approval notification is NOT
   *  re-sent (see setCourierStatus: suspended -> approved skips it). */
  async unsuspendCourier(id: string, adminId: string) {
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('Courier not found');
    if (c.status !== 'suspended') throw new ConflictException('Courier is not suspended');
    return this.setCourierStatus(id, 'approved', adminId);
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
  /** Fix round 18 (B-07, A-05) — the OWNER sets a courier's availability
   *  by courier id (the only route before this was the courier's own
   *  PATCH /couriers/me/availability). Same manual semantics as
   *  setAvailability (never auto-healed), audited with the admin id. */
  async setAvailabilityByCourierId(id: string, availability: 'available' | 'busy', adminId: string) {
    const c = await this.couriers.findOne({ where: { id } });
    if (!c) throw new NotFoundException('Courier not found');
    c.availability = availability; c.availabilitySource = 'manual';
    const saved = await this.couriers.save(c);
    await this.audit.save(this.audit.create({
      actorId: adminId, action: 'courier.availability_changed', resourceType: 'courier', resourceId: id,
      details: { availability },
    }));
    return this.courierView(saved);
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
  /** Fix round 15 (R-38, BD-4): GET /couriers/me/location — the read
   *  twin of POST /couriers/me/location (which was the only half
   *  shipped: the UI polled the GET and got 404). Returns the
   *  courier's last reported position, or a documented EMPTY state
   *  (hasLocation: false, nulls) when he never reported one or has no
   *  courier profile at all — the UI renders «no location yet»
   *  instead of an error. Never 404s. */
  async myLocation(userId: string) {
    const c = await this.couriers.findOne({ where: { userId } });
    if (!c) return { courierId: null, lat: null, lng: null, lastLocationAt: null, hasLocation: false };
    const has = c.lat != null && c.lng != null;
    return {
      courierId: c.id,
      lat: has ? Number(c.lat) : null,
      lng: has ? Number(c.lng) : null,
      lastLocationAt: c.lastLocationAt ?? null,
      hasLocation: has,
    };
  }

  // ---- subscriptions ----
  /** Category default monthly subscription (fix round 4, G1 — ONE truth).
   *  The SAME schedule the app's frontend has always used as the category
   *  default (CATS_SEED `tier`): sports 600, restaurants 500, doctors
   *  400, mobiles/pharmacy 350, fashion/grocery/edu/transport/shops 300,
   *  estate 450, cars 400, jobs 200, home-services 250, events 500,
   *  classifieds 100, government/news 0 (informational sections — no
   *  subscription). This is ONLY the default used to materialise terms
   *  for an approved vendor that has none; owner-set terms (PATCH
   *  /vendors/:id/terms) always win and are never overwritten. */
  static readonly CATEGORY_TIERS: Record<string, number> = {
    sports: 600, restaurants: 500, fashion: 300, mobiles: 350, doctors: 400,
    pharmacies: 350, supermarkets: 300, 'real-estate': 450, cars: 400,
    jobs: 200, education: 300, 'home-services': 250, events: 500,
    transport: 300, shops: 300, government: 0, classifieds: 100, news: 0,
  };
  /** The plan row for a category tier: the plan whose features.category
   *  is the category slug AND whose priceMonthly is the tier amount.
   *  (The seed's old plans — e.g. «باقة مطعم» 300 — carry the same
   *  category with a DIFFERENT price and must NOT be reused: matching
   *  on category alone would attach the wrong amount.) Created on
   *  demand when missing. */
  private async tierPlanFor(slug: string, tier: number, preloaded?: SubscriptionPlan[]): Promise<SubscriptionPlan> {
    // Fix round 6, I8 — the batch caller passes the plans table ONCE;
    // the single-vendor path still loads it (one small query).
    const plans = preloaded ?? await this.plans.find();
    const hit = plans.find((p) => {
      const f: any = (p.features ?? {}) as any;
      return f?.category === slug && Number(p.priceMonthly) === tier;
    });
    if (hit) return hit;
    const cat = await this.vendors.manager.getRepository(Category).findOne({ where: { slug } }).catch(() => null);
    const nameAr = cat ? `باقة ${cat.nameAr}` : `باقة ${slug}`;
    const created = await this.plans.save(this.plans.create({
      nameAr, priceMonthly: tier, features: { category: slug, defaultTier: true },
    }));
    // The batch reuses this list for the next vendor — keep it current.
    if (preloaded) preloaded.push(created);
    return created;
  }
  /** Fix round 15 (R-31b) — the ONE category-aware plan resolver for
   *  an owner-set monthly amount. The old `setVendorTerms` did
   *  `findOne({ priceMonthly: amount })` with NO category filter, so
   *  when two category plans share a price (mobiles 350 and pharmacies
   *  350) whichever row the DB returned first won — a pharmacy ended
   *  up bound to «باقة الموبايلات والإلكترونيات» and editing the
   *  pharmacy plan's price could never move that vendor's amount.
   *  Resolution order: (1) an ACTIVE plan with this price whose
   *  `categoryId` is the vendor's category; (2) one whose
   *  `features.category` is the vendor's category slug (the seed and
   *  `tierPlanFor` store the category there — `categoryId` is null on
   *  those rows); (3) otherwise CREATE a plan scoped to this category
   *  (same price, `categoryId` + `features.category` both set) —
   *  deliberately never reusing another category's plan as a
   *  fallback, because that reuse IS the bug. */
  async planForCategoryAmount(categoryId: string, amount: number): Promise<SubscriptionPlan> {
    const catRepo = this.vendors.manager.getRepository(Category);
    const cat = await catRepo.findOne({ where: { id: categoryId } }).catch(() => null);
    const slug = (cat as any)?.slug as string | undefined;
    const plans = await this.plans.find({ where: { priceMonthly: amount, isActive: true } });
    const byCategoryId = plans.find((p) => p.categoryId === categoryId);
    if (byCategoryId) return byCategoryId;
    if (slug) {
      const byFeature = plans.find((p) => (p.features as any)?.category === slug);
      if (byFeature) return byFeature;
    }
    const nameAr = cat ? `باقة ${cat.nameAr}` : `باقة ${amount} جنيه`;
    return this.plans.save(this.plans.create({
      nameAr, priceMonthly: amount, categoryId,
      features: slug ? { category: slug } : {},
    }));
  }
  /** Fix round 15 (R-31b) — heal for wrongly-bound subscriptions.
   *  For every vendor's CURRENT (latest) subscription, the plan must
   *  belong to the vendor's own publishing section: a plan whose
   *  category (via `categoryId`, else `features.category`) differs
   *  from the vendor's category — or carries no category at all
   *  (legacy custom-amount rows like «باقة 350 جنيه») — is rebound
   *  to the same-price plan of the vendor's category (found or
   *  created by `planForCategoryAmount`). Also backfills a plan's
   *  `categoryId` when `features.category` resolves to a category
   *  but the column is null, so future lookups match on the column
   *  too. Idempotent: a second run corrects 0. Owner-only
   *  (`subscriptions.manage`); one audit row summarises the run. */
  async healPlanBindings(admin: AuthedUser) {
    const catRepo = this.vendors.manager.getRepository(Category);
    const cats = await catRepo.find();
    const catById = new Map(cats.map((c: any) => [c.id, c]));
    const catBySlug = new Map(cats.map((c: any) => [c.slug, c]));
    const plans = await this.plans.find();
    const planById = new Map(plans.map((p) => [p.id, p]));
    const planCategorySlug = (p: SubscriptionPlan): string | null => {
      if (p.categoryId && catById.get(p.categoryId)) return (catById.get(p.categoryId) as any).slug;
      return (p.features as any)?.category ?? null;
    };
    let backfilled = 0;
    for (const p of plans) {
      const fslug = (p.features as any)?.category as string | undefined;
      if (!p.categoryId && fslug && catBySlug.get(fslug)) {
        p.categoryId = (catBySlug.get(fslug) as any).id;
        await this.plans.save(p);
        backfilled++;
      }
    }
    const subs = await this.subs.find({ order: { createdAt: 'DESC' } });
    const latestByVendor = new Map<string, Subscription>();
    for (const s of subs) if (!latestByVendor.has(s.vendorId)) latestByVendor.set(s.vendorId, s);
    const corrected: { vendorId: string; vendorName: string; subscriptionId: string; fromPlanId: string; fromPlanName: string; toPlanId: string; toPlanName: string; amountMonthly: number }[] = [];
    for (const [vendorId, sub] of latestByVendor) {
      const v = await this.vendors.findOne({ where: { id: vendorId } });
      if (!v) continue;
      const vendorSlug = (catById.get(v.categoryId) as any)?.slug as string | undefined;
      if (!vendorSlug) continue;
      const plan = planById.get(sub.planId);
      if (!plan) continue;
      if (planCategorySlug(plan) === vendorSlug) continue;
      const right = await this.planForCategoryAmount(v.categoryId, Number(plan.priceMonthly));
      if (right.id === plan.id) continue;
      corrected.push({
        vendorId, vendorName: v.nameAr, subscriptionId: sub.id,
        fromPlanId: plan.id, fromPlanName: plan.nameAr,
        toPlanId: right.id, toPlanName: right.nameAr,
        amountMonthly: Number(plan.priceMonthly),
      });
      sub.planId = right.id;
      await this.subs.save(sub);
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'subscription.plan_bindings_healed', resourceType: 'subscription',
      details: { checked: latestByVendor.size, corrected: corrected.length, plansBackfilled: backfilled },
    }));
    return { checked: latestByVendor.size, corrected: corrected.length, plansBackfilled: backfilled, corrections: corrected };
  }
  /** Materialise subscription TERMS for one approved vendor that has no
   *  subscription row (fix round 4, G1). Root cause of the live F2
   *  failure: the seed approves 41 demo vendors but never creates a
   *  subscription for any of them, so the subscribers endpoint had
   *  nothing to derive from (startsAt «—», monthly 0) while the
   *  frontend's local tier data said «مدفوع 600/400/350/500». The row
   *  is created from the category tier, with startsAt = the vendor's
   *  real creation date (the first subscription date) and the period
   *  rolled forward by whole months until it ends in the future.
   *  NO payment is invented here — the ledger only ever holds real
   *  payments (audit lines, paidAt rows, live marks); a vendor with
   *  terms but no payments shows pattern «لم يدفع بعد» and standing
   *  «owed» until the owner marks a payment. Idempotent: vendors that
   *  already have a subscription row, tier-0 categories, and
   *  non-approved vendors are skipped. */
  async ensureTermsForVendor(vendorId: string) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v || v.status !== 'approved') return { created: false, reason: 'not approved' };
    const existing = await this.subs.findOne({ where: { vendorId } });
    if (existing) return { created: false, reason: 'has subscription' };
    const cat = v.categoryId
      ? await this.vendors.manager.getRepository(Category).findOne({ where: { id: v.categoryId } }).catch(() => null)
      : null;
    const slug = (cat as any)?.slug as string | undefined;
    const tier = slug ? (PeopleService.CATEGORY_TIERS[slug] ?? 0) : 0;
    if (!tier || tier <= 0) return { created: false, reason: 'tier 0 (no subscription)' };
    const plan = await this.tierPlanFor(slug!, tier);
    const start = new Date(v.createdAt);
    const startsAt = dayStr(start)!;
    const ends = new Date(start); ends.setMonth(ends.getMonth() + 1);
    const today = new Date();
    let guard = 0;
    while (ends < today && guard++ < 120) ends.setMonth(ends.getMonth() + 1);
    await this.subs.save(this.subs.create({
      vendorId, planId: plan.id,
      startsAt, endsAt: dayStr(ends)!,
      status: 'active',
    }));
    return { created: true, vendorId, planId: plan.id, amountMonthly: tier, startsAt };
  }
  /** Ensure terms for EVERY approved vendor missing them (boot + lazy).
   *  Safe to run repeatedly — only vendors without a subscription row
   *  are touched, and only at their category tier.
   *  Fix round 6, I8 — BATCHED: the old version called
   *  ensureTermsForVendor per vendor, and that did a full plans-table
   *  scan + a category read + a subscription read per vendor (~4N
   *  queries on every subscribers/dues read). Now: 4 queries total
   *  (vendors, existing subs, categories, plans) + one insert per
   *  vendor that actually needs terms. */
  async ensureSubscriptionTerms() {
    const vendors = await this.vendors.find({ where: { status: 'approved' } });
    if (!vendors.length) return { checked: 0, created: 0 };
    const ids = vendors.map((v) => v.id);
    const existing = await this.subs.find({ where: ids.map((id) => ({ vendorId: id })) });
    const hasSub = new Set(existing.map((s) => s.vendorId));
    const catIds = [...new Set(vendors.map((v) => v.categoryId).filter(Boolean))];
    const cats = catIds.length
      ? await this.vendors.manager.getRepository(Category).find({ where: catIds.map((id) => ({ id })) })
      : [];
    const catById = new Map<string, any>(cats.map((c: any) => [c.id, c]));
    const plans = await this.plans.find();
    const today = new Date();
    let created = 0;
    for (const v of vendors) {
      if (hasSub.has(v.id)) continue;
      const slug = (catById.get(v.categoryId) as any)?.slug as string | undefined;
      const tier = slug ? (PeopleService.CATEGORY_TIERS[slug] ?? 0) : 0;
      if (!tier || tier <= 0) continue;
      const plan = await this.tierPlanFor(slug!, tier, plans);
      const start = new Date(v.createdAt);
      const startsAt = dayStr(start)!;
      const ends = new Date(start); ends.setMonth(ends.getMonth() + 1);
      let guard = 0;
      while (ends < today && guard++ < 120) ends.setMonth(ends.getMonth() + 1);
      await this.subs.save(this.subs.create({
        vendorId: v.id, planId: plan.id,
        startsAt, endsAt: dayStr(ends)!,
        status: 'active',
      }));
      created++;
    }
    return { checked: vendors.length, created };
  }
  /** Fix round 6, I1(c) — BOOT HEAL for orphan subscription data.
   *  Deletes, idempotently: (1) subscription rows whose vendorId has no
   *  matching vendor, (2) ledger payment rows whose vendorId has no
   *  matching vendor, (3) ledger rows pointing at a subscription that no
   *  longer exists (commission rows carry subscriptionId NULL by design
   *  and are never touched). The live orphan left by the round-5 test
   *  business («مطعم اختبار ر5»: vendor deleted, subscription row
   *  survived) is removed by this heal on deploy; vendor deletion itself
   *  now cascades to both tables, so no new orphans can be created.
   *  Runs at boot (main.ts) and lazily on every subscribers/dues read —
   *  three indexed DELETEs, no-op when there is nothing to clean. */
  /** Round-8c user-names heal (2026-11-28): the seed gave 5 demo user
   *  accounts display names containing «تجريبي» («مستخدم تجريبي»,
   *  «مسؤول توصيل تجريبي», «صاحب نشاط تجريبي 2/3/4») and those names
   *  render in the owner panel (directory, delete dialogs). Pure text
   *  rewrite of user fullName only — passwords, roles, emails, phones
   *  and row counts are never touched, nothing is deleted. Idempotent:
   *  only rows matching LIKE '%تجريبي%' are rewritten (a second run
   *  changes 0). The mapping mirrors the fixed seed: the « تجريبي»
   *  token is dropped, so «صاحب نشاط تجريبي 2» -> «صاحب نشاط 2»
   *  («صاحب نشاط» itself is an established UI label, not a role word).
   *  A name that would become empty keeps its old value. Runs at boot
   *  (main.ts) and lazily on every subscribers/dues read, next to the
   *  orphan-subscription heal. */
  async cleanTrialUserNames() {
    const dirty = await this.users
      .createQueryBuilder('u')
      .where('u."fullName" LIKE :like', { like: '%تجريبي%' })
      .getMany();
    let renamed = 0;
    for (const u of dirty) {
      const cleaned = u.fullName.replace(/ ?تجريبي[ة]?/g, '').replace(/\s{2,}/g, ' ').trim();
      if (cleaned && cleaned !== u.fullName) {
        u.fullName = cleaned;
        await this.users.save(u);
        renamed++;
      }
    }
    return { usersRenamed: renamed };
  }

  async cleanupOrphanSubscriptions() {
    const subRes: any = await this.subs.query(
      `DELETE FROM subscriptions WHERE "vendorId" NOT IN (SELECT id::text FROM vendors)`,
    );
    const payVendorRes: any = await this.payments.query(
      `DELETE FROM subscription_payments WHERE "vendorId" NOT IN (SELECT id::text FROM vendors)`,
    );
    const paySubRes: any = await this.payments.query(
      `DELETE FROM subscription_payments WHERE "subscriptionId" IS NOT NULL AND "subscriptionId" NOT IN (SELECT id::text FROM subscriptions)`,
    );
    const out = {
      deletedSubscriptions: Number(subRes?.[1] ?? 0),
      deletedPayments: Number(payVendorRes?.[1] ?? 0) + Number(paySubRes?.[1] ?? 0),
    };
    if (out.deletedSubscriptions || out.deletedPayments) {
      console.log('[orphan-subscriptions]', JSON.stringify(out));
    }
    return out;
  }
  listPlans() { return this.plans.find({ where: { isActive: true } }); }
  createPlan(dto: PlanDto) { return this.plans.save(this.plans.create(dto)); }

  /** Fix round 14, B6 (note 40) — the owner edits a subscription package's
   *  value (price and/or name) after it was created; the change is
   *  audit-logged. The price is re-read live from the plan everywhere
   *  (subscription summaries derive amountMonthly from priceMonthly),
   *  so editing a plan re-prices every existing subscription on it
   *  immediately — the owner sees the new amount in the subscribers
   *  list without touching each vendor. */
  async updatePlan(id: string, dto: Partial<PlanDto>, admin: AuthedUser) {
    const plan = await this.plans.findOne({ where: { id } });
    if (!plan) throw new NotFoundException('Plan not found');
    if (dto.priceMonthly !== undefined && (typeof dto.priceMonthly !== 'number' || !Number.isFinite(dto.priceMonthly) || dto.priceMonthly < 0)) {
      throw new BadRequestException('priceMonthly must be a non-negative number');
    }
    const before = Number(plan.priceMonthly);
    if (dto.nameAr !== undefined) plan.nameAr = dto.nameAr;
    if (dto.categoryId !== undefined) plan.categoryId = dto.categoryId;
    if (dto.priceMonthly !== undefined) plan.priceMonthly = dto.priceMonthly;
    if (dto.features !== undefined) plan.features = dto.features;
    const saved = await this.plans.save(plan);
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(this.audit.create({
      actorId: admin.id, actorName: actor?.fullName ?? null,
      action: 'plan.price_updated', resourceType: 'subscription_plan', resourceId: plan.id,
      resourceName: plan.nameAr,
      details: { nameAr: plan.nameAr, priceMonthlyBefore: before, priceMonthlyAfter: Number(plan.priceMonthly) },
    }));
    return saved;
  }

  /** Fix round 17 — owner hard-delete of a subscription plan
   *  (DELETE /subscriptions/plans/:id, the same base path the panel
   *  already uses for GET/POST/PATCH plans). The live re-check's stray
   *  row «باقة الملاعب والرياضة — 601 ج.م» had no delete control
   *  anywhere; this is it. Owner-only (the module's DB-role
   *  assertOwner + the route's `subscriptions.manage` guard, like the
   *  sibling plan routes), audit-logged (`plan.deleted`).
   *  Rules: 404 for an unknown plan; 409 while ANY subscription —
   *  active or historical — references the plan (a plan in use can
   *  never be deleted out from under its subscribers; the owner
   *  removes the subscriptions first, or moves the vendors to another
   *  plan). A plan with zero references is hard-deleted — no
   *  `isActive=false` soft state, so the row disappears from the
   *  panel list entirely. `planId` is referenced ONLY by the
   *  subscriptions table (entities.ts), so the subscription count is
   *  the complete reference check. */
  async deletePlan(id: string, admin: AuthedUser) {
    await this.assertOwner(admin);
    const plan = await this.plans.findOne({ where: { id } });
    if (!plan) throw new NotFoundException('Plan not found');
    const refs = await this.subs.count({ where: { planId: id } });
    if (refs > 0) {
      throw new ConflictException(
        `Plan «${plan.nameAr}» is used by ${refs} subscription(s) — move or remove those subscriptions first`,
      );
    }
    await this.plans.remove(plan);
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(this.audit.create({
      actorId: admin.id, actorName: actor?.fullName ?? null,
      action: 'plan.deleted', resourceType: 'subscription_plan', resourceId: id,
      resourceName: plan.nameAr,
      details: { nameAr: plan.nameAr, priceMonthly: Number(plan.priceMonthly), categoryId: plan.categoryId ?? null },
    }));
    return { deleted: true, planId: id, nameAr: plan.nameAr, priceMonthly: Number(plan.priceMonthly) };
  }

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
  /** Single-vendor subscription view (fix round 4, G1): the raw
   *  subscription row PLUS the ledger-derived fields from
   *  subscriptionSummary — the same function the subscribers list,
   *  the dues alert and the join requests read. (Kept separate from
   *  vendorSubscription because the summary itself reads the raw row;
   *  merging them would recurse.) */
  async vendorSubscriptionView(vendorId: string) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    const raw = await this.vendorSubscription(vendorId);
    if (!raw) {
      return {
        vendorId, subscription: null, amountMonthly: null, planName: null,
        standing: 'none', status: 'none', subscriptionStatus: 'none', subscriptionRowStatus: null, startsAt: null, endsAt: null,
        pattern: 'none', patternLabel: 'لم يدفع أي اشتراك بعد', paidMonths: [],
        totalPaidLifetime: 0, totalCommissionLifetime: 0, paidThisMonth: 0,
        owedMonths: 0, owedAmount: 0, pendingRefundDeductions: 0, pendingRefundDeductionCount: 0, lastPaidAt: null, lastPaymentMethod: null,
        // R35 (settings C-D1) — no subscription, no orders: nothing accrued.
        commissionPercent: Number(v.commissionPercent ?? 0),
        commissionAccrued: 0, commissionPaid: 0, commissionOwed: 0,
      };
    }
    const s = await this.subscriptionSummary(v, null, null);
    return {
      ...raw,
      // Fix round 5, H1 — `status` here is the LEDGER-derived standing
      // (paid/owed/grace/suspended/none), NOT the raw subscription-row
      // status: the spread above carries the row's `status: 'active'`
      // ("terms are active"), and the frontend mapped 'active' → 'paid'
      // for vendors that never paid. The raw row status survives only
      // as `subscriptionRowStatus`; `subscriptionStatus` is the standing.
      status: s.status, standing: s.status, subscriptionStatus: s.status,
      subscriptionRowStatus: raw.status,
      startsAt: s.startsAt, endsAt: s.endsAt,
      pattern: s.pattern, patternLabel: s.patternLabel, paidMonths: s.paidMonths,
      totalPaidLifetime: s.totalPaidLifetime, totalCommissionLifetime: s.totalCommissionLifetime,
      paidThisMonth: s.paidThisMonth ?? 0,
      owedMonths: s.owedMonths, owedAmount: s.owedAmount,
      pendingRefundDeductions: s.pendingRefundDeductions, pendingRefundDeductionCount: s.pendingRefundDeductionCount,
      lastPaidAt: s.lastPaidAt, lastPaymentMethod: s.lastPaymentMethod,
      // R35 (settings C-D1) — accrued commission owed, same row as the
      // subscribers list (the vendor's own payments tab reads these).
      commissionPercent: s.commissionPercent,
      commissionAccrued: s.commissionAccrued,
      commissionPaid: s.commissionPaid,
      commissionOwed: s.commissionOwed,
    };
  }

  /** Fix round 10 (board D-01 / pool exhaustion) — BATCHED
   *  subscription views for many vendors in ONE call. The owner panel
   *  used to fire one GET /subscriptions/vendor/:id per vendor in
   *  parallel (42 at once): with the pg pool at 20 against the
   *  Supabase session pooler's 15-client ceiling, the 16th+ connection
   *  was refused and the panel got 500s (measured live 2026-11-29:
   *  20 parallel calls -> 15x200 + 5x500). One call now serves the
   *  whole list on ONE connection: the ledger summaries come from the
   *  already-batched subscriptionSummariesFor, the raw rows + plans
   *  are bulk-loaded. The returned objects are shaped EXACTLY like
   *  vendorSubscriptionView (same fields, same 'none' shape for a
   *  vendor with no subscription) so the panel can swap the loop for
   *  this call with no other change. Capped at 100 ids per call. */
  async vendorSubscriptionViews(vendorIds: string[]) {
    const ids = [...new Set((vendorIds ?? []).map((s) => String(s).trim()).filter(Boolean))].slice(0, 100);
    if (!ids.length) return [];
    const [vendors, summaries] = await Promise.all([
      this.vendors.find({ where: ids.map((id) => ({ id })) }),
      this.subscriptionSummariesFor(ids),
    ]);
    const subs = await this.subs.find({ where: ids.map((id) => ({ vendorId: id })), order: { createdAt: 'ASC' } });
    const latestByVendor = new Map<string, Subscription>();
    for (const s of subs) latestByVendor.set(s.vendorId, s);
    const planIds = [...new Set(subs.map((s) => s.planId))];
    const plans = planIds.length ? await this.plans.find({ where: planIds.map((id) => ({ id })) }) : [];
    const planById = new Map(plans.map((p) => [p.id, p]));
    return vendors.map((v) => {
      const raw = latestByVendor.get(v.id);
      if (!raw) {
        return {
          vendorId: v.id, subscription: null, amountMonthly: null, planName: null,
          standing: 'none', status: 'none', subscriptionStatus: 'none', subscriptionRowStatus: null, startsAt: null, endsAt: null,
          pattern: 'none', patternLabel: 'لم يدفع أي اشتراك بعد', paidMonths: [],
          totalPaidLifetime: 0, totalCommissionLifetime: 0, paidThisMonth: 0,
          owedMonths: 0, owedAmount: 0, pendingRefundDeductions: 0, pendingRefundDeductionCount: 0, lastPaidAt: null, lastPaymentMethod: null,
        };
      }
      const plan = planById.get(raw.planId);
      const s = summaries[v.id];
      return {
        ...raw,
        amountMonthly: plan ? Number(plan.priceMonthly) : null,
        planName: plan?.nameAr ?? null,
        status: s.status, standing: s.status, subscriptionStatus: s.status,
        subscriptionRowStatus: raw.status,
        startsAt: s.startsAt, endsAt: s.endsAt,
        pattern: s.pattern, patternLabel: s.patternLabel, paidMonths: s.paidMonths,
        totalPaidLifetime: s.totalPaidLifetime, totalCommissionLifetime: s.totalCommissionLifetime,
        paidThisMonth: s.paidThisMonth ?? 0,
        owedMonths: s.owedMonths, owedAmount: s.owedAmount,
      pendingRefundDeductions: s.pendingRefundDeductions, pendingRefundDeductionCount: s.pendingRefundDeductionCount,
        lastPaidAt: s.lastPaidAt, lastPaymentMethod: s.lastPaymentMethod,
      };
    });
  }
  // ---- R18 «المشتركين» — subscription / commission payment ledger ----
  /** Calendar month of a date as 'YYYY-MM'; period bounds of that month. */
  private monthOf(d: Date) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }
  private monthBounds(d: Date) {
    const y = d.getFullYear(), m = d.getMonth();
    const first = dayStr(new Date(y, m, 1));
    const last = dayStr(new Date(y, m + 1, 0));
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
   *  day against ALL existing rows (live + backfill), so re-running is
   *  safe and only genuinely new history is inserted.
   *  Fix round 4, G1: the old «any backfill row exists → skip forever»
   *  guard is REMOVED — it fired after the first call backfilled
   *  unrelated vendors and then never ran again, so subscription rows
   *  created later (and the live seeded rows) were never backfilled.
   *  The backfill now runs at server boot AND lazily on every
   *  subscribers-endpoint call. It NEVER invents a payment: a vendor
   *  whose subscription has no audit line and no paidAt gets no ledger
   *  row (his terms come from ensureSubscriptionTerms; his standing is
   *  «owed» until the owner marks a payment). */
  async backfillSubscriptionPayments() {
    const seen = new Set<string>();
    const key = (vendorId: string, kind: string, d: Date) =>
      vendorId + '|' + kind + '|' + dayStr(d);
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
    // Fix round 6, I8 — the per-entry lookups below used to hit the DB
    // twice per audit line (subscription row + its plan). Preload both
    // tables once; the audit history is small and the maps are exact.
    const allSubs = await this.subs.find({ order: { createdAt: 'ASC' } });
    const subById = new Map(allSubs.map((s) => [s.id, s]));
    const latestSubByVendor = new Map<string, Subscription>();
    for (const s of allSubs) latestSubByVendor.set(s.vendorId, s);
    const allPlans = await this.plans.find();
    const planById = new Map(allPlans.map((p) => [p.id, p]));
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
        const rowSub = rowId ? (subById.get(rowId) ?? null) : null;
        if (rowSub) {
          subscriptionId = rowSub.id;
          const rowPlan = planById.get(rowSub.planId);
          amount = Number(rowPlan?.priceMonthly ?? 0);
        } else {
          const sub = latestSubByVendor.get(vendorId);
          amount = Number(sub ? (planById.get(sub.planId)?.priceMonthly ?? 0) : 0);
          subscriptionId = sub?.id ?? null;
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
      const plan = planById.get(s.planId);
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
  /** ONE subscription truth (fix round 4, G1): the per-vendor
   *  subscription summary — identity, current amount (the approved
   *  monthly amount from the subscription row's plan), ledger-derived
   *  standing, pattern, lifetime totals, owed months/amount. EVERY
   *  surface reads this one function: the subscribers list
   *  (listSubscribers), the dashboard dues alert (duesSummary), the
   *  single-vendor view (vendorSubscription), the unified join
   *  requests (listJoinRequests) and the vendor objects (via
   *  subscriptionSummariesFor). No other code computes subscription
   *  amounts or standings — a category default is never returned as
   *  an amount; a vendor with no subscription row has amount null
   *  and standing 'none'. */
  /** Fix round 6, I8 — ONE batched load for many vendors (was 5 queries
   *  PER vendor: owner, category, subscriptions, latest plan, payments).
   *  `subscriptionSummary` (single) and `subscriptionSummariesBatch`
   *  (lists) share `buildSubscriptionSummary` — the computation below
   *  is unchanged, only its inputs are preloaded. */
  async subscriptionSummary(v: Vendor, from: Date | null, to: Date | null) {
    const ctx = await this.loadSubscriptionContext([v]);
    return this.buildSubscriptionSummary(v, ctx, from, to);
  }
  async subscriptionSummariesBatch(vendors: Vendor[], from: Date | null, to: Date | null) {
    const ctx = await this.loadSubscriptionContext(vendors);
    return vendors.map((v) => this.buildSubscriptionSummary(v, ctx, from, to));
  }
  private async loadSubscriptionContext(vendors: Vendor[]): Promise<SubscriptionContext> {
    const owners = new Map<string, User>();
    const catNames = new Map<string, string | null>();
    const subsByVendor = new Map<string, Subscription[]>();
    const plansById = new Map<string, SubscriptionPlan>();
    const paymentsByVendor = new Map<string, SubscriptionPayment[]>();
    const pendingRefundsByVendor = new Map<string, { count: number; total: number }>();
    const commissionAccruedByVendor = new Map<string, number>();
    if (!vendors.length) return { owners, catNames, subsByVendor, plansById, paymentsByVendor, pendingRefundsByVendor, commissionAccruedByVendor };
    const vendorIds = [...new Set(vendors.map((v) => v.id))];
    const ownerIds = [...new Set(vendors.map((v) => v.ownerId).filter(Boolean))];
    const catIds = [...new Set(vendors.map((v) => v.categoryId).filter(Boolean))];
    const [users, cats, subs, plans, payments, refundReqs, walletEntries, accruedRows] = await Promise.all([
      ownerIds.length ? this.users.find({ where: ownerIds.map((id) => ({ id })) }) : Promise.resolve([] as User[]),
      catIds.length
        ? this.vendors.manager.getRepository(Category).find({ where: catIds.map((id) => ({ id })) })
        : Promise.resolve([] as Category[]),
      this.subs.find({ where: vendorIds.map((id) => ({ vendorId: id })), order: { createdAt: 'ASC' } }),
      this.plans.find(),
      this.payments.find({ where: vendorIds.map((id) => ({ vendorId: id })), order: { paidAt: 'ASC' } }),
      // Fix round 14 (note 5): approved refunds still owed per business
      // (approved + cash-proof-pending). Remaining = ledger sum per
      // request (credit minus its spend/cash debits) — a settled request
      // contributes 0 by construction.
      this.refunds.find({ where: vendorIds.map((id) => ({ vendorId: id })) }),
      this.walletLedger.find({ where: vendorIds.map((id) => ({ vendorId: id })) }),
      // R35 (settings C-D1) — accrued commission, ONE aggregate query
      // for the whole list (see the SubscriptionContext comment).
      this.vendors.manager.getRepository(Order).createQueryBuilder('o')
        // R35 fix: Order.vendorId is varchar while Vendor.id is uuid —
        // Postgres refuses `uuid = varchar`, so compare as text.
        .innerJoin(Vendor, 'v', 'v.id::text = o.vendorId')
        .select('o.vendorId', 'vendorId')
        .addSelect('SUM(o.total * v.commissionPercent / 100)', 'accrued')
        .where('o.vendorId IN (:...ids)', { ids: vendorIds })
        .andWhere("o.status <> 'cancelled'")
        .groupBy('o.vendorId')
        .getRawMany(),
    ]);
    users.forEach((u) => owners.set(u.id, u));
    (cats as any[]).forEach((c: any) => catNames.set(c.id, c?.nameAr ?? c?.name ?? null));
    plans.forEach((p) => plansById.set(p.id, p));
    for (const s of subs) {
      const arr = subsByVendor.get(s.vendorId) ?? [];
      arr.push(s); subsByVendor.set(s.vendorId, arr);
    }
    for (const p of payments) {
      const arr = paymentsByVendor.get(p.vendorId) ?? [];
      arr.push(p); paymentsByVendor.set(p.vendorId, arr);
    }
    for (const r of refundReqs) {
      if (r.status !== 'approved' && r.status !== 'cash_pending_admin') continue;
      const remaining = Math.max(0, Math.round(
        walletEntries.filter((e) => e.refundRequestId === r.id)
          .reduce((s, e) => s + Number(e.amount), 0) * 100,
      ) / 100);
      if (remaining <= 0) continue;
      const agg = pendingRefundsByVendor.get(r.vendorId) ?? { count: 0, total: 0 };
      agg.count += 1;
      agg.total = Math.round((agg.total + remaining) * 100) / 100;
      pendingRefundsByVendor.set(r.vendorId, agg);
    }
    for (const row of accruedRows as { vendorId: string; accrued: string }[]) {
      commissionAccruedByVendor.set(row.vendorId, Math.round(Number(row.accrued ?? 0) * 100) / 100);
    }
    return { owners, catNames, subsByVendor, plansById, paymentsByVendor, pendingRefundsByVendor, commissionAccruedByVendor };
  }
  /** Pure per-vendor computation — the SAME math every surface reads
   *  (subscribers list, dues alert, single-vendor view, join requests,
   *  vendor objects). Inputs come from loadSubscriptionContext; this
   *  function itself issues NO queries. */
  private buildSubscriptionSummary(v: Vendor, ctx: SubscriptionContext, from: Date | null, to: Date | null) {
    const now = new Date();
    const curMonth = this.monthOf(now);

    const owner = ctx.owners.get(v.ownerId) ?? null;
    const catName = ctx.catNames.get(v.categoryId) ?? null;
    const subs = ctx.subsByVendor.get(v.id) ?? [];
    const latest = subs.length ? subs[subs.length - 1] : null;
    const latestPlan = latest ? ctx.plansById.get(latest.planId) : null;
    const sub = latest
      ? { ...latest, amountMonthly: latestPlan ? Number(latestPlan.priceMonthly) : null, planName: latestPlan?.nameAr ?? null }
      : null;
    const amountMonthly = sub ? Number(sub.amountMonthly ?? 0) : null;
    const allPayments = ctx.paymentsByVendor.get(v.id) ?? [];
    const subPayments = allPayments.filter((p) => p.kind === 'subscription');
    const commPayments = allPayments.filter((p) => p.kind === 'commission');
    const paidMonths = [...new Set(subPayments.map((p) => this.monthOf(new Date(p.paidAt))))].sort();
    // First month of the obligation: earliest subscription start (or first payment month).
    let firstMonth: string | null = null;
    if (subs.length && subs[0].startsAt) {
      const s0: any = subs[0].startsAt;
      firstMonth = dayStr(s0)?.slice(0, 7) ?? null;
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
    // Fix round 5, H1 — real money received THIS month (ledger rows
    // whose paidAt falls in the current calendar month). The dashboard
    // revenue card must read this, not a sum of monthly amounts for
    // vendors "in paid standing": the old dues figure added the full
    // amountMonthly for every vendor with a payment this month, which
    // is the same number only when every payment equals the plan
    // price — the ledger sum is the truth either way.
    // F2 — startsAt is the FIRST subscription date, never null when a
    // subscription exists: the earliest subscription row's startsAt
    // (terms changes and reactivations must NOT move it — see
    // setVendorTerms/createSubscription/reactivateVendor below). Legacy
    // fallbacks: earliest payment date, then earliest row's createdAt.
    // Previously startsAt came from the LATEST subscription row, and
    // reactivateVendor reset it to "today" whenever a period ended —
    // so the live tab showed «—»/a fresh date instead of the real start.
    const toDayStr = (d: unknown): string | null => dayStr(d as Date | string | null);
    let startsAt: string | null = subs.length ? toDayStr(subs[0].startsAt) : null;
    if (!startsAt && subPayments.length) startsAt = toDayStr(subPayments[0].paidAt);
    if (!startsAt && subs.length) startsAt = toDayStr(subs[0].createdAt);
    const endsAt: string | null = sub ? toDayStr(sub.endsAt) : null;
    // F2 — status is the LEDGER-derived payment standing
    // (paid/owed/grace/suspended/none), not the subscription row's status:
    // the live tab showed «مدفوع» from the row status while the ledger
    // said nothing was paid. The raw subscription status stays visible
    // as subscriptionStatus. Fix round 4, G1: a vendor with NO
    // subscription row is 'none' («لا يوجد اشتراك») — NEVER 'paid':
    // the old 'paid' here is what made one card say «الحالة: مدفوع»
    // while its pattern badge said «لم يدفع بعد».
    let status: 'paid' | 'owed' | 'grace' | 'suspended' | 'none';
    if (v.status === 'suspended' || sub?.status === 'suspended') status = 'suspended';
    else if (!sub) status = 'none';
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
      amountMonthly, status,
      // Fix round 5, H1 — `subscriptionStatus` is the LEDGER-derived
      // standing, exactly like `status` (they are the same value on
      // purpose: two names for the one truth, because different
      // frontend surfaces read different names). It used to be the raw
      // subscription-row status ('active'), which every surface read
      // as «paid». The raw row status now lives ONLY in
      // `subscriptionRowStatus` — it means "terms are active", never
      // "this vendor paid". A vendor with standing 'none'/'owed' is
      // therefore never reported as paid by any endpoint.
      subscriptionStatus: status, subscriptionRowStatus: sub?.status ?? null,
      startsAt, endsAt,
      lastPaidAt: subPayments.length ? subPayments[subPayments.length - 1].paidAt : null,
      lastPaymentMethod: subPayments.length ? subPayments[subPayments.length - 1].method : null,
      pattern, patternLabel, paidMonths,
      totalPaidLifetime, totalCommissionLifetime,
      // R35 (settings C-D1) — accrued commission owed, on every row so
      // the subscribers/dues views show it without a second call:
      // accrued (Σ non-cancelled orders × the vendor's STORED %,
      // loadSubscriptionContext) minus commission actually paid
      // (ledger kind='commission' = totalCommissionLifetime above).
      // Floored at 0 — an overpaid vendor owes nothing; the surplus
      // is not a credit. The stored % itself rides along so the views
      // never fall back to a hardcoded 10%.
      commissionPercent: Number(v.commissionPercent ?? 0),
      commissionAccrued: ctx.commissionAccruedByVendor.get(v.id) ?? 0,
      commissionPaid: totalCommissionLifetime,
      commissionOwed: Math.max(0, Math.round(((ctx.commissionAccruedByVendor.get(v.id) ?? 0) - totalCommissionLifetime) * 100) / 100),
      paidThisMonth: subPayments
        .filter((p) => this.monthOf(new Date(p.paidAt)) === curMonth)
        .reduce((a, p) => a + Number(p.amount), 0),
      totalPaidInRange: rangeSub.reduce((a, p) => a + Number(p.amount), 0),
      totalCommissionInRange: rangeComm.reduce((a, p) => a + Number(p.amount), 0),
      owedMonths, owedAmount: owedMonths * (amountMonthly ?? 0),
      // Fix round 14 (note 5 — auto-deduct): approved refunds this
      // business still owes its customers (remaining EGP + count).
      // A separate obligation line — owedAmount (subscription to the
      // owner) is NEVER reduced by customer refunds.
      pendingRefundDeductions: ctx.pendingRefundsByVendor.get(v.id)?.total ?? 0,
      pendingRefundDeductionCount: ctx.pendingRefundsByVendor.get(v.id)?.count ?? 0,
      paymentsInRange: rangeSub.map((p) => ({ id: p.id, kind: p.kind, amount: Number(p.amount), method: p.method, paidAt: p.paidAt, periodStart: p.periodStart, periodEnd: p.periodEnd })),
      // Contract alias: `payments` = the in-range subscription payments.
      payments: rangeSub.map((p) => ({ id: p.id, kind: p.kind, amount: Number(p.amount), method: p.method, paidAt: p.paidAt, periodStart: p.periodStart, periodEnd: p.periodEnd })),
      commissionInRange: rangeComm.map((p) => ({ id: p.id, kind: p.kind, amount: Number(p.amount), method: p.method, paidAt: p.paidAt })),
    };
    return row;
  }
  /** Round 32 (U1) — the dues/subscribers reads are the dashboard's
   *  hot path, and the lazy subscription heals ran IN FULL on every
   *  single read: ensureSubscriptionTerms (vendors + subs + categories
   *  + plans), backfillSubscriptionPayments (ALL payments + ALL
   *  cash-paid audit lines + ALL subs + ALL plans + paid-subs) and
   *  cleanupOrphanSubscriptions (3 DELETEs) — ~13 sequential DB
   *  round trips before the read itself even starts. Locally that is
   *  ~25 ms, but Railway -> Supabase pooler round trips cost
   *  ~0.2-1 s each (measured live 2026-12-02: GET /categories
   *  0.5-1.5 s, GET /vendors?withSubs=1 1.4-1.9 s vs /health 0.34 s),
   *  so one dues read cost ~15 s live, and the post-mutation burst
   *  (dues + subscribers + vendors + join-requests, each re-running
   *  the chain against a 10-connection pool) stretched it to
   *  ~15-30 s — the R30/R31 live lag the frontend refresh alone
   *  could never fix (the vendors list, which never ran the chain,
   *  updated "at once" live while dues lagged).
   *  The heals are still needed — but only when something is actually
   *  missing. This ONE cheap probe (a single round trip of EXISTS
   *  checks) decides whether any of them has work to do; the full
   *  heal runs only then, in the same order as before. The checks
   *  mirror the heal logic exactly (the probe only DECIDES; the full
   *  heal stays the authority, so a false positive costs one wasted
   *  run and never a wrong result):
   *  - terms: an approved vendor with no subscription row (approve /
   *    status / terms paths already create terms synchronously, and
   *    boot heals the seed — so this is normally false). The probe
   *    returns the DISTINCT category slugs of such vendors and the
   *    check runs against CATEGORY_TIERS in code: tier-0 categories
   *    (government, news) NEVER get terms by design, so a bare
   *    "approved vendor without a row" EXISTS would fire on every
   *    read forever for their seed vendors; and the TS map stays the
   *    single source of truth for which slugs carry a tier;
   *  - backfill: a cash-paid audit line, or a subscription row with
   *    paidAt, that has NO ledger row for the same vendor + kind +
   *    Cairo calendar day (the backfill dedup key — dayStr runs in
   *    Africa/Cairo, hence AT TIME ZONE 'Africa/Cairo') AND would
   *    actually insert (amount > 0: the plan price for subscription
   *    lines, the recorded amount for commission lines). Lines the
   *    backfill would skip (plan price 0, or a deleted vendor's row)
   *    do NOT trigger a run — otherwise every read would re-run the
   *    full backfill forever;
   *  - orphans: the same three NOT IN predicates the DELETEs use.
   *  Boot (main.ts) still runs the full heals unconditionally, and
   *  every mutation that creates terms/payments (approve, setVendor
   *  Terms, markCashPaid, delete cascade) maintains the data, so a
   *  steady-state read does no heal work at all.
   *  Round 33 (U1b) — single-flight: the probe above is one cheap
   *  round trip, but when it fires, EVERY concurrent read ran the
   *  full heal chain (~13 round trips each) — the post-mutation burst
   *  (dues + subscribers + join-requests firing at once) ran up to
   *  ~7 duplicate chains against a 10-connection pool, amplifying
   *  the burst that already makes the dues read the slowest. One
   *  shared promise now covers the probe + heal as ONE unit: a caller
   *  arriving while a unit is in flight awaits it instead of probing
   *  again. Covering the probe too (not just the heal) closes the
   *  probe-then-claim race of a probe-per-read design, where a caller
   *  whose probe returned "need heal" just before another caller's
   *  heal cleared the slot would start a duplicate full chain.
   *  The shared promise never rejects to callers (caught + logged
   *  inside) — heals are idempotent and the next read re-probes, so
   *  a failed heal must never fail the read itself. It clears on
   *  settle so a later genuine need re-runs. PeopleService is a
   *  default singleton @Injectable, so this field is shared across
   *  concurrent requests in the one backend process. Boot heals
   *  (main.ts) call the heal functions directly and are unaffected;
   *  the heal logic, probe predicates and dues math are untouched. */
  private healInFlight: Promise<void> | null = null;

  private async runSubscriptionHealsIfNeeded(): Promise<void> {
    if (this.healInFlight) {
      await this.healInFlight;
      return;
    }
    const p = this.runSubscriptionHealsOnce().catch((e: unknown) => {
      console.warn(
        '[subscription-heals] heal run failed, continuing to read:',
        e instanceof Error ? e.message : String(e),
      );
    });
    this.healInFlight = p;
    try {
      await p;
    } finally {
      if (this.healInFlight === p) this.healInFlight = null;
    }
  }

  private async runSubscriptionHealsOnce(): Promise<void> {
    const rows: any[] = await this.subs.query(
      `SELECT
        (SELECT string_agg(DISTINCT c.slug, ',') FROM vendors v LEFT JOIN categories c ON c.id::text = v."categoryId" WHERE v.status = 'approved'
          AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s."vendorId" = v.id::text)) AS "missingTermSlugs",
        (EXISTS (SELECT 1 FROM audit_log a
          WHERE a.action IN ('subscription.cash_paid', 'commission.cash_paid')
          AND NOT EXISTS (SELECT 1 FROM subscription_payments p
            WHERE p."vendorId" = COALESCE(a.details ->> 'vendorId', a."resourceId")
              AND p.kind = CASE WHEN a.action = 'commission.cash_paid' THEN 'commission' ELSE 'subscription' END
              AND DATE(p."paidAt" AT TIME ZONE 'Africa/Cairo') = DATE(a."createdAt" AT TIME ZONE 'Africa/Cairo'))
          AND CASE WHEN a.action = 'commission.cash_paid'
            THEN CASE WHEN a.details ->> 'amount' ~ '^[0-9]+(\\.[0-9]+)?$' THEN (a.details ->> 'amount')::numeric ELSE 0 END
            ELSE COALESCE(
              (SELECT sp."priceMonthly" FROM subscriptions s JOIN subscription_plans sp ON sp.id::text = s."planId" WHERE s.id::text = a."resourceId"),
              (SELECT sp."priceMonthly" FROM subscriptions s JOIN subscription_plans sp ON sp.id::text = s."planId" WHERE s."vendorId" = COALESCE(a.details ->> 'vendorId', a."resourceId") ORDER BY s."createdAt" DESC LIMIT 1),
              0) END > 0)
        OR EXISTS (SELECT 1 FROM subscriptions s JOIN subscription_plans sp ON sp.id::text = s."planId"
          WHERE s."paidAt" IS NOT NULL AND sp."priceMonthly" > 0
          AND NOT EXISTS (SELECT 1 FROM subscription_payments p
            WHERE p."vendorId" = s."vendorId" AND p.kind = 'subscription'
            AND DATE(p."paidAt" AT TIME ZONE 'Africa/Cairo') = DATE(s."paidAt" AT TIME ZONE 'Africa/Cairo')))) AS "needBackfill",
        (EXISTS (SELECT 1 FROM subscriptions s WHERE s."vendorId" NOT IN (SELECT id::text FROM vendors))
          OR EXISTS (SELECT 1 FROM subscription_payments p WHERE p."vendorId" NOT IN (SELECT id::text FROM vendors))
          OR EXISTS (SELECT 1 FROM subscription_payments p WHERE p."subscriptionId" IS NOT NULL AND p."subscriptionId" NOT IN (SELECT id::text FROM subscriptions))) AS "needCleanup"`,
    );
    const r = rows?.[0] ?? {};
    const missingTermSlugs = String(r.missingTermSlugs ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const needTerms = missingTermSlugs.some((s) => (PeopleService.CATEGORY_TIERS[s] ?? 0) > 0);
    if (needTerms) await this.ensureSubscriptionTerms();
    if (r.needBackfill) await this.backfillSubscriptionPayments();
    if (r.needCleanup) await this.cleanupOrphanSubscriptions();
  }
  async listSubscribers(opts: { from?: string; to?: string; q?: string }) {
    // G1 — heal before reading: materialise missing tier terms, then
    // rebuild any pre-ledger history (both idempotent). Round 32 (U1):
    // the probe above runs the full heals only when something is
    // actually missing — a steady-state read used to pay ~13 round
    // trips here before returning anything. The rows below come from
    // subscriptionSummary — the same function every other surface reads.
    await this.runSubscriptionHealsIfNeeded();
    // Round 8c — lazy user-names heal (boot runs it too): owner names
    // render in this tab, so no «تجريبي» may survive in a fullName.
    await this.cleanTrialUserNames();
    // R35 (D-2) — the due-sweep rides the owner-load cycle: reminders
    // + auto-suspension are evaluated on this read (throttled to one
    // full sweep per hour per process; best-effort, never blocks the
    // read itself).
    try { await this.runDueSubscriptionSweep(); } catch { /* best effort — never block the read */ }
    const from = opts.from && !isNaN(Date.parse(opts.from)) ? dayStart(opts.from) : null;
    const to = opts.to && !isNaN(Date.parse(opts.to)) ? dayEnd(opts.to) : null;
    const q = (opts.q || '').trim().toLowerCase();
    const vendors = await this.vendors.find({ order: { createdAt: 'ASC' } });
    // Fix round 6, I8 — ONE batched summary load for the whole list
    // (was one subscriptionSummary call = ~5 queries PER vendor).
    const allRows = await this.subscriptionSummariesBatch(vendors, from, to);
    const rows: any[] = [];
    for (const row of allRows) {
      if (q) {
        const hay = [row.businessName, row.ownerName, row.ownerEmail, row.categoryName].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(q)) continue;
      }
      rows.push(row);
    }
    const totals = {
      count: rows.length,
      // Fix round 5, H1 — totalMonthly counts vendors whose TERMS are
      // live (raw row status active/grace), not vendors in 'paid'
      // standing: `subscriptionStatus` is now the ledger standing, so
      // the terms filter must read `subscriptionRowStatus`.
      totalMonthly: rows.filter((r) => r.amountMonthly && (r.subscriptionRowStatus === 'active' || r.subscriptionRowStatus === 'grace'))
        .reduce((a, r) => a + Number(r.amountMonthly), 0),
      totalPaidInRange: rows.reduce((a, r) => a + r.totalPaidInRange, 0),
      totalCommissionInRange: rows.reduce((a, r) => a + r.totalCommissionInRange, 0),
      totalPaidLifetime: rows.reduce((a, r) => a + r.totalPaidLifetime, 0),
      totalPaidThisMonth: rows.reduce((a, r) => a + Number(r.paidThisMonth ?? 0), 0),
      totalOwed: rows.reduce((a, r) => a + r.owedAmount, 0),
      // R35 (settings C-D1) — accrued commission still owed, summed
      // over the same rows (subscription owed is totalOwed above;
      // this is the separate commission line).
      totalCommissionOwed: rows.reduce((a, r) => a + Number(r.commissionOwed ?? 0), 0),
    };
    return { subscribers: rows, totals, from: opts.from ?? null, to: opts.to ?? null, q: opts.q ?? null };
  }
  /** Dashboard dues alert (fix round 4, G1/F10): the SAME summary
   *  rows as listSubscribers, aggregated. totalOwed is the sum of
   *  owedAmount over all vendors; overdue lists every vendor with
   *  owedAmount > 0 (or suspended with debt). allSettled is true only
   *  when nobody owes anything AND nobody is without terms — the old
   *  alert flipped to «جميع أصحاب الأنشطة مسددون» while subscribers
   *  still showed unpaid, because it read a different source (local
   *  tier data / a totals field that ignored term-less vendors). */
  async duesSummary() {
    // Round 32 (U1): probe-first heals — see runSubscriptionHealsIfNeeded.
    // The old code ran the full heal chain (~13 sequential round trips)
    // on EVERY dues read, which cost ~15 s live per read and ~15-30 s
    // under the post-mutation burst.
    await this.runSubscriptionHealsIfNeeded();
    // R35 (D-2) — the due-sweep rides the owner-load cycle (see
    // runDueSubscriptionSweep): reminders + auto-suspension, throttled
    // to one full sweep per hour per process, best-effort.
    try { await this.runDueSubscriptionSweep(); } catch { /* best effort — never block the read */ }
    const vendors = await this.vendors.find({ order: { createdAt: 'ASC' } });
    // Fix round 6, I8 — batched (was ~5 queries per vendor).
    const rows = await this.subscriptionSummariesBatch(vendors, null, null);
    // Fix round 5, H1 — totalPaidThisMonth is the LEDGER sum of
    // subscription payments actually received this month (per-row
    // paidThisMonth), NOT the old estimate (amountMonthly for every
    // vendor with a payment this month). On live data right now that
    // is 0: the 13,250 is OWED, not revenue, and the dashboard
    // revenue card must render `subscriptionRevenueThisMonth` (0)
    // with the label "paid this month" — it must never render the
    // owed total as revenue "from vendors in paid standing".
    const totalPaidThisMonth = rows.reduce((a, r) => a + Number(r.paidThisMonth ?? 0), 0);
    const overdue = rows
      .filter((r) => Number(r.owedAmount) > 0 || r.status === 'suspended')
      .map((r) => ({
        vendorId: r.vendorId, businessName: r.businessName, ownerName: r.ownerName,
        amount: r.amountMonthly, status: r.status, pattern: r.pattern,
        owedMonths: r.owedMonths, owedAmount: r.owedAmount,
        totalPaidLifetime: r.totalPaidLifetime, startsAt: r.startsAt,
        // R35 (settings C-D1) — commission still owed, beside the
        // subscription debt (a separate line, never mixed into it).
        commissionOwed: r.commissionOwed ?? 0,
      }));
    return {
      totalOwed: rows.reduce((a, r) => a + Number(r.owedAmount), 0),
      // R35 (settings C-D1) — platform-wide accrued commission still
      // owed (Σ per-vendor commissionOwed).
      totalCommissionOwed: rows.reduce((a, r) => a + Number(r.commissionOwed ?? 0), 0),
      overdueCount: overdue.length,
      overdue,
      noSubscriptionCount: rows.filter((r) => r.status === 'none').length,
      totalMonthly: rows.filter((r) => r.amountMonthly && (r.subscriptionRowStatus === 'active' || r.subscriptionRowStatus === 'grace'))
        .reduce((a, r) => a + Number(r.amountMonthly), 0),
      totalPaidLifetime: rows.reduce((a, r) => a + Number(r.totalPaidLifetime), 0),
      totalPaidThisMonth,
      subscriptionRevenueThisMonth: totalPaidThisMonth,
      // Fix round 5 — `totalPaidInPeriod`: the dashboard revenue card's
      // one source for "actually paid this month". Trivial from the
      // ledger (it IS totalPaidThisMonth): the "period" of this
      // endpoint is the current calendar month — the endpoint takes no
      // from/to range. Same value under the name the frontend reads,
      // so the card never has to fall back to subscribers totals.
      totalPaidInPeriod: totalPaidThisMonth,
      count: rows.length,
      allSettled: overdue.length === 0,
    };
  }
  /** Batched summaries for vendor objects (business management):
   *  vendorId -> the same ledger-derived fields listSubscribers
   *  returns. The catalog module attaches these to GET /vendors rows
   *  so business management agrees with the subscribers tab. */
  async subscriptionSummariesFor(vendorIds: string[]) {
    const out: Record<string, any> = {};
    if (!vendorIds.length) return out;
    const vendors = await this.vendors.find({ where: vendorIds.map((id) => ({ id })) });
    // Fix round 6, I8 — batched (was one subscriptionSummary call =
    // ~5 queries PER vendor in the list).
    const rows = await this.subscriptionSummariesBatch(vendors, null, null);
    vendors.forEach((v, i) => { out[v.id] = rows[i]; });
    return out;
  }
  /** R35 (Ordering D5 / settings C-D2 / sections 21) — the persisted
   *  global commission rate: AppConfig key `global_commission_rate`
   *  ({ percent }), seeded at 10, editable by the owner via
   *  POST /admin/config. This is the server-side DEFAULT applied to a
   *  buy-online vendor when the owner approves him without typing a
   *  % (CatalogService.applyCommissionDefault) — it is NOT resolved at
   *  accrual time: the vendor's STORED commissionPercent is the truth
   *  everywhere (reports, owed, frontend), so changing the global
   *  rate affects future approvals only, never a vendor whose % the
   *  owner already set (including an explicit 0). */
  async globalCommissionRate(): Promise<number> {
    const row = await this.appConfig.findOne({ where: { key: GLOBAL_COMMISSION_RATE_KEY } });
    return parseGlobalCommissionRate(row?.value);
  }
  /** R35 (settings C-D1) — the accrued-commission-owed figure for ONE
   *  vendor, in the ONE place F-Subs' subscribers/dues views call:
   *  accrued (Σ non-cancelled orders × the vendor's stored %) minus
   *  commission actually paid (ledger kind='commission'). Computed
   *  from the SAME buildSubscriptionSummary row the list endpoints
   *  return, so the single-vendor figure and the lists can never
   *  disagree. */
  async commissionOwedFor(vendorId: string) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    const ctx = await this.loadSubscriptionContext([v]);
    const row = this.buildSubscriptionSummary(v, ctx, null, null);
    return {
      vendorId: v.id, businessName: v.nameAr,
      commissionPercent: Number(v.commissionPercent ?? 0),
      commissionAccrued: row.commissionAccrued,
      commissionPaid: row.commissionPaid,
      commissionOwed: row.commissionOwed,
    };
  }
  /** Unified join requests (fix round 4, G7): vendor requests AND
   *  courier requests in ONE owner list. The old owner join-requests
   *  tab was built only from GET /vendors (sell requests) — a courier
   *  «deliver» request never appeared in it, and the local-only join
   *  form never created a server record at all. Vendor rows carry the
   *  subscription amount from subscriptionSummary (the ONE truth —
   *  null while terms are not set yet, i.e. before approval); courier
   *  rows carry company/affiliation/gpsAck/note. Ordered newest first. */
  async listJoinRequests() {
    // Round 32 (U1): probe-first heals (was ensureSubscriptionTerms
    // alone, 4 round trips per read). The probe also fires the
    // backfill/orphan heals when — and only when — they have work.
    await this.runSubscriptionHealsIfNeeded();
    const vendors = await this.vendors.find({ order: { createdAt: 'DESC' } });
    const couriers = await this.couriers.find({ order: { createdAt: 'DESC' } });
    const summaries = await this.subscriptionSummariesFor(vendors.map((v) => v.id));
    const users = await this.users.find();
    const byId = new Map(users.map((u) => [u.id, u]));
    const out: any[] = [];
    for (const v of vendors) {
      const s = summaries[v.id];
      const owner = byId.get(v.ownerId);
      out.push({
        kind: 'vendor', id: v.id, refId: v.id,
        // Fix round 14, B6 (note 39) — the explicit vendor id the
        // approval endpoint takes (POST /vendors/:id/approve). The old
        // shape carried only `id`/`refId`, so a frontend that resolved
        // the vendor from a stale local copy could approve a row the
        // server no longer knew («الفيندور غير موجود»).
        vendorId: v.id,
        // Fix round 5, H6 — the requester's user id, so the owner
        // approves with the TRUE owner (POST /vendors/:id/approve
        // {ownerId}) and the frontend never has to guess it from a
        // locally resolved name. The missing ownerId here is what let
        // the approval land on a row whose owner was someone else.
        ownerId: v.ownerId, userId: v.ownerId,
        name: v.nameAr, businessName: v.nameAr, ownerName: owner?.fullName ?? null,
        phone: v.phone ?? owner?.phone ?? null, email: owner?.email ?? null,
        categoryId: v.categoryId, categoryName: s?.categoryName ?? null,
        detail: v.description ?? null,
        status: v.status,
        subscriptionAmount: s?.amountMonthly ?? null,
        subscriptionStanding: s?.status ?? null,
        commissionPercent: Number(v.commissionPercent),
        createdAt: v.createdAt,
      });
    }
    for (const c of couriers) {
      const u = byId.get(c.userId);
      const labelName = this.companyLabelName(c.company);
      out.push({
        kind: 'courier', id: c.id, refId: c.id,
        // Fix round 14, B6 (note 39) — same explicit id as the vendor
        // rows above, for the courier-approval path.
        courierId: c.id,
        name: u?.fullName ?? '', ownerName: u?.fullName ?? null,
        phone: u?.phone ?? null, email: u?.email ?? null,
        detail: c.note ?? null,
        status: c.status,
        vehicleType: c.vehicleType ?? null,
        coverageAreas: c.coverageAreas ?? [],
        company: c.company ?? null,
        affiliationLabel: labelName ? `شركة ${labelName}` : 'حر',
        gpsAcknowledged: !!c.gpsAcknowledged,
        createdAt: c.createdAt,
      });
    }
    out.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return {
      requests: out,
      pendingVendorCount: out.filter((r) => r.kind === 'vendor' && r.status === 'pending').length,
      pendingCourierCount: out.filter((r) => r.kind === 'courier' && r.status === 'pending_approval').length,
    };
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
    // R35 (D-2) — the due list is one of the owner-load reads the
    // sweep rides on (throttled; best-effort, never blocks the read).
    try { await this.runDueSubscriptionSweep(); } catch { /* best effort — never block the read */ }
    const until = dayStr(new Date(Date.now() + days * 86400000));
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
      if (existing.endsAt < dayStr(now)!) {
        existing.endsAt = dayStr(ends)!;
      }
      return this.subs.save(existing);
    }
    return this.subs.save(this.subs.create({
      vendorId, planId,
      startsAt: dayStr(now)!,
      endsAt: dayStr(ends)!,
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
    return this.finalizeSubscriptionPayment(s, {
      method: 'cash', admin, auditAction: 'subscription.cash_paid', auditDetails: { vendorId: s.vendorId },
    });
  }
  /** R35 (D-1) — ONE place that turns a subscription payment into
   *  money on the books: marks the subscription row paid, writes the
   *  ledger row (amount = the plan price), clears a payment suspension
   *  (unless the owner toggled the business off himself), writes the
   *  audit line and notifies the vendor. Used by markCashPaid (cash),
   *  recordSubscriptionPayment (owner records any of the four methods)
   *  and confirmSubscriptionReceipt (owner confirms a merchant's
   *  submitted receipt). The caller passes the audit action so the
   *  R18 backfill keeps reading 'subscription.cash_paid' for cash. */
  private async finalizeSubscriptionPayment(s: Subscription, opts: {
    method: string; admin: AuthedUser; auditAction: string; auditDetails?: Record<string, unknown>;
  }) {
    s.status = 'active'; s.paymentMethod = opts.method; s.paidAt = new Date();
    s.graceUntil = null;
    await this.subs.save(s);
    // R18: write the payment to the ledger (amount = the plan price).
    const plan = await this.plans.findOne({ where: { id: s.planId } });
    await this.recordPayment({
      vendorId: s.vendorId, subscriptionId: s.id, kind: 'subscription',
      amount: Number(plan?.priceMonthly ?? 0), method: opts.method, paidAt: new Date(s.paidAt),
    });
    // Clear the vendor-side suspension too — ordering is gated on
    // vendors.status, so leaving it 'suspended' kept the store blocked.
    // Fix round 6, I2 — EXCEPT when the owner switched the business off
    // himself (manuallySuspended): a payment records the money, but it
    // must NOT flip the activation toggle back on. The owner turns it
    // back on with PATCH /vendors/:id/active {active:true}.
    const v = await this.vendors.findOne({ where: { id: s.vendorId } });
    if (v && v.status === 'suspended' && !v.manuallySuspended) {
      v.status = 'approved';
      await this.vendors.save(v);
    }
    await this.audit.save(this.audit.create({
      actorId: opts.admin.id, action: opts.auditAction, resourceType: 'subscription',
      resourceId: s.id, details: { vendorId: s.vendorId, method: opts.method, ...(opts.auditDetails ?? {}) },
    }));
    if (v) {
      await this.notifications.save(this.notifications.create({
        userId: v.ownerId, type: 'subscription', titleAr: 'تم تسجيل دفعة اشتراكك',
        bodyAr: `سجّل المالك استلام اشتراك «${v.nameAr}» (${opts.method}) — حسابك مفعّل.`,
        data: { vendorId: v.id, subscriptionId: s.id, method: opts.method },
      }));
    }
    return s;
  }
  /** R35 (D-1) — the owner records a subscription payment himself in
   *  ANY of the four methods (he received it: cash in hand, or a wallet
   *  / InstaPay / bank transfer he verified). Mirrors
   *  markCommissionCashPaid: same allow-list, same ledger + audit +
   *  vendor notification. Amount is always the plan price — never a
   *  typed amount — so the ledger can never disagree with the plan. */
  async recordSubscriptionPayment(id: string, admin: AuthedUser, dto: RecordSubscriptionPaymentDto) {
    const method = dto?.method ?? 'cash';
    if (!SUBSCRIPTION_PAYMENT_METHODS.includes(method as any)) {
      throw new BadRequestException('Method must be one of: cash, wallet, instapay, bank_transfer');
    }
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Subscription not found');
    const plan = await this.plans.findOne({ where: { id: s.planId } });
    const amountMonthly = Number(plan?.priceMonthly ?? 0);
    if (!amountMonthly || amountMonthly <= 0) {
      throw new BadRequestException('This subscription has no monthly amount to record a payment for');
    }
    // A month already paid in the ledger cannot be paid twice — the
    // confirm path checks the same condition (see below).
    const paidMonths = new Set((await this.payments.find({
      where: { vendorId: s.vendorId },
    })).filter((p) => p.kind === 'subscription').map((p) => this.monthOf(new Date(p.paidAt))));
    if (paidMonths.has(this.monthOf(new Date()))) {
      throw new ConflictException('This month is already paid for this vendor');
    }
    return this.finalizeSubscriptionPayment(s, {
      method, admin, auditAction: 'subscription.paid',
      auditDetails: { receiptNumber: dto?.receiptNumber ?? null },
    });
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
  // ---- R35 (D-1) — subscription payment: merchant -> Ahmed, real path ----
  /** Ahmed's registered payment details (AppConfig key
   *  `owner_payment_details`): the bank account / wallets / InstaPay a
   *  merchant pays his subscription TO. Only filled fields are
   *  returned; an empty object means Ahmed has not registered his
   *  details yet and the merchant must coordinate with him. */
  async getOwnerPaymentDetails() {
    const row = await this.appConfig.findOne({ where: { key: 'owner_payment_details' } });
    const v = (row?.value ?? {}) as Record<string, any>;
    const wallets: Record<string, string> = {};
    for (const k of ['vodafone', 'etisalat', 'orange']) {
      const n = String(v?.wallets?.[k] ?? '').trim();
      if (n) wallets[k] = n;
    }
    return {
      bankAccount: String(v?.bankAccount ?? '').trim() || null,
      bankName: String(v?.bankName ?? '').trim() || null,
      instapay: String(v?.instapay ?? '').trim() || null,
      wallets,
      configured: !!(String(v?.bankAccount ?? '').trim() || String(v?.instapay ?? '').trim() || Object.keys(wallets).length),
    };
  }
  /** Owner-only: register / replace Ahmed's payment details. Blanks
   *  are dropped (never stored); unknown keys are ignored. */
  async setOwnerPaymentDetails(admin: AuthedUser, dto: OwnerPaymentDetailsDto) {
    await this.assertOwner(admin);
    const clean = (x: unknown) => { const s = String(x ?? '').trim(); return s || undefined; };
    const wallets: Record<string, string> = {};
    for (const k of ['vodafone', 'etisalat', 'orange'] as const) {
      const n = clean((dto?.wallets as any)?.[k]);
      if (n) wallets[k] = n;
    }
    const value: Record<string, unknown> = {};
    const bankAccount = clean(dto?.bankAccount);
    const bankName = clean(dto?.bankName);
    const instapay = clean(dto?.instapay);
    if (bankAccount) value.bankAccount = bankAccount;
    if (bankName) value.bankName = bankName;
    if (instapay) value.instapay = instapay;
    if (Object.keys(wallets).length) value.wallets = wallets;
    const existing = await this.appConfig.findOne({ where: { key: 'owner_payment_details' } });
    if (existing) { existing.value = value; await this.appConfig.save(existing); }
    else await this.appConfig.save(this.appConfig.create({
      key: 'owner_payment_details', value,
      description: 'Ahmed’s registered payment details — where merchants pay subscription/commission (bank, wallets, InstaPay)',
    }));
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'owner_payment_details.updated', resourceType: 'app_config',
      resourceId: 'owner_payment_details', details: { configured: Object.keys(value).length > 0 },
    }));
    return this.getOwnerPaymentDetails();
  }
  /** R35 (D-1) — the merchant submits the evidence of a subscription
   *  payment he made outside the app. NOTHING is written to the money
   *  ledger here: the row stays 'pending' until the owner confirms it
   *  (confirmSubscriptionReceipt is the only writer). Amount must equal
   *  the plan price exactly (±0.005); a non-cash method needs a receipt
   *  number; one pending receipt per vendor at a time. */
  async submitSubscriptionReceipt(user: AuthedUser, vendorId: string, dto: SubmitSubscriptionReceiptDto) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    if (user.role !== 'admin' && v.ownerId !== user.id) {
      throw new ForbiddenException('Not your vendor');
    }
    const method = String(dto?.method ?? '');
    if (!SUBSCRIPTION_PAYMENT_METHODS.includes(method as any)) {
      throw new BadRequestException('Method must be one of: cash, wallet, instapay, bank_transfer');
    }
    const s = await this.vendorSubscription(vendorId);
    if (!s) throw new BadRequestException('This vendor has no subscription to pay for');
    const amountMonthly = Number((s as any).amountMonthly ?? 0);
    if (!amountMonthly || amountMonthly <= 0) {
      throw new BadRequestException('This subscription has no monthly amount to pay');
    }
    const amount = Number(dto?.amount);
    if (!Number.isFinite(amount) || Math.abs(amount - amountMonthly) > 0.005) {
      throw new BadRequestException(`Amount must equal the monthly subscription (${amountMonthly})`);
    }
    const receiptNumber = String(dto?.receiptNumber ?? '').trim();
    if (method !== 'cash' && !receiptNumber) {
      throw new BadRequestException('A receipt number is required for wallet / InstaPay / bank transfer');
    }
    const pending = await this.subReceipts.findOne({ where: { vendorId, status: 'pending' } });
    if (pending) throw new ConflictException('A subscription payment receipt is already pending confirmation for this vendor');
    const paidMonths = new Set((await this.payments.find({ where: { vendorId } }))
      .filter((p) => p.kind === 'subscription').map((p) => this.monthOf(new Date(p.paidAt))));
    if (paidMonths.has(this.monthOf(new Date()))) {
      throw new ConflictException('This month is already paid for this vendor');
    }
    const saved = await this.subReceipts.save(this.subReceipts.create({
      vendorId, subscriptionId: (s as any).id ?? null, amount: amountMonthly, method,
      receiptNumber: receiptNumber || null, status: 'pending', submittedBy: user.id,
    }));
    // Notify the owner (every active admin) — he must confirm it.
    const admins = await this.users.find({ where: { role: 'admin', status: 'active' } });
    for (const a of admins) {
      await this.notifications.save(this.notifications.create({
        userId: a.id, type: 'subscription', titleAr: 'إيصال اشتراك جديد بانتظار تأكيدك',
        bodyAr: `أرسل صاحب نشاط «${v.nameAr}» إيصال دفع اشتراك ${amountMonthly} جنيه (${method}${receiptNumber ? ' — إيصال ' + receiptNumber : ''}) — أكّد الاستلام من لوحة الاشتراكات.`,
        data: { vendorId, subscriptionReceiptId: saved.id, amount: amountMonthly, method, receiptNumber: receiptNumber || null },
      }));
    }
    return { ...saved, vendorName: v.nameAr };
  }
  /** Owner-only: pending subscription receipts, newest first, with the
   *  vendor + owner names the owner needs to act. */
  async listPendingSubscriptionReceipts() {
    const rows = await this.subReceipts.find({ where: { status: 'pending' }, order: { createdAt: 'DESC' } });
    if (!rows.length) return [];
    const vendors = await this.vendors.find({ where: rows.map((r) => ({ id: r.vendorId })) });
    const venById = new Map(vendors.map((x) => [x.id, x]));
    const users = await this.users.find();
    const userById = new Map(users.map((u) => [u.id, u]));
    return rows.map((r) => ({
      ...r,
      vendorName: venById.get(r.vendorId)?.nameAr ?? null,
      ownerName: userById.get(venById.get(r.vendorId)?.ownerId ?? '')?.fullName ?? null,
      ownerPhone: userById.get(venById.get(r.vendorId)?.ownerId ?? '')?.phone ?? null,
    }));
  }
  /** Owner-only: confirm a pending receipt — THIS is the only step
   *  that writes money: the ledger row + paid subscription + vendor
   *  reactivation, all via finalizeSubscriptionPayment. Refuses when
   *  the month is already paid (double-submit / double-confirm). */
  async confirmSubscriptionReceipt(admin: AuthedUser, id: string) {
    const r = await this.subReceipts.findOne({ where: { id } });
    if (!r) throw new NotFoundException('Subscription receipt not found');
    if (r.status !== 'pending') throw new ConflictException(`Receipt is already ${r.status}`);
    const paidMonths = new Set((await this.payments.find({ where: { vendorId: r.vendorId } }))
      .filter((p) => p.kind === 'subscription').map((p) => this.monthOf(new Date(p.paidAt))));
    if (paidMonths.has(this.monthOf(new Date()))) {
      throw new ConflictException('This month is already paid for this vendor');
    }
    const s = r.subscriptionId
      ? await this.subs.findOne({ where: { id: r.subscriptionId } })
      : await this.vendorSubscription(r.vendorId).then((x: any) => (x ? this.subs.findOne({ where: { id: x.id } }) : null));
    if (!s) throw new NotFoundException('Subscription not found');
    r.status = 'confirmed'; r.confirmedBy = admin.id; r.confirmedAt = new Date();
    await this.subReceipts.save(r);
    await this.finalizeSubscriptionPayment(s, {
      method: r.method, admin, auditAction: 'subscription.receipt_confirmed',
      auditDetails: { receiptId: r.id, receiptNumber: r.receiptNumber ?? null },
    });
    return { ...r };
  }
  /** Owner-only: reject a pending receipt (money never moved — no
   *  ledger write, no status change). The vendor is told why. */
  async rejectSubscriptionReceipt(admin: AuthedUser, id: string, reason?: string) {
    const r = await this.subReceipts.findOne({ where: { id } });
    if (!r) throw new NotFoundException('Subscription receipt not found');
    if (r.status !== 'pending') throw new ConflictException(`Receipt is already ${r.status}`);
    r.status = 'rejected'; r.rejectReason = String(reason ?? '').trim() || null;
    await this.subReceipts.save(r);
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (v) {
      await this.notifications.save(this.notifications.create({
        userId: v.ownerId, type: 'subscription', titleAr: 'إيصال اشتراكك لم يُعتمد',
        bodyAr: `لم يعتمد المالك إيصال دفع اشتراك «${v.nameAr}» (${r.method})${r.rejectReason ? ' — السبب: ' + r.rejectReason : ''} — راجع بيانات التحويل وأعد الإرسال.`,
        data: { vendorId: v.id, subscriptionReceiptId: r.id },
      }));
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'subscription.receipt_rejected', resourceType: 'subscription_payment_receipt',
      resourceId: r.id, details: { vendorId: r.vendorId, reason: r.rejectReason },
    }));
    return { ...r };
  }
  /** Single owner endpoint that FULLY re-activates a vendor (D3):
   *  clears the vendor suspension AND the subscription suspension AND
   *  any grace flag, so ordering works again immediately. If the
   *  subscription period already ended, it restarts from today (+1 month).
   *  Idempotent — calling it on an already-active vendor is a no-op. */
  async reactivateVendor(vendorId: string, admin: AuthedUser) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    // Fix round 6, I2 — a business the owner switched OFF with the
    // activation toggle stays off: reactivation clears the payment
    // blocks, but only the toggle (or an approval) turns it back on.
    const manualOff = v.manuallySuspended === true;
    if (v.status === 'suspended' && !manualOff) {
      v.status = 'approved';
      await this.vendors.save(v);
    }
    let s = await this.vendorSubscription(vendorId);
    if (s) {
      const today = dayStr(new Date())!;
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
        s.endsAt = dayStr(ends)!;
      }
      await this.subs.save(s);
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'vendor.reactivated', resourceType: 'vendor',
      resourceId: vendorId, details: { subscriptionId: s?.id ?? null, manuallySuspended: manualOff },
    }));
    // Fix round 6, I2 — the caller can tell the toggle is still off.
    // Fix round 8 (ratings honesty) — the raw vendor row carries
    // ratingAvg 4.x with ratingCount 0; the returned copy nulls it.
    return {
      vendor: { ...v, ratingAvg: v.ratingCount === 0 ? null : Number(v.ratingAvg) },
      subscription: s, manuallySuspended: manualOff,
      vendorStillSuspended: manualOff && v.status === 'suspended',
    };
  }
  /** Admin extends the grace period (delays suspension). A vendor that
   *  was already suspended is re-activated by the extension — grace means
   *  the store keeps operating (D3: ordering must not stay blocked). */
  async extendGrace(id: string, admin: AuthedUser, days: number) {
    const s = await this.subs.findOne({ where: { id } });
    if (!s) throw new NotFoundException('Subscription not found');
    const base = s.graceUntil ? new Date(s.graceUntil) : new Date(s.endsAt);
    base.setDate(base.getDate() + days);
    s.graceUntil = dayStr(base);
    s.status = 'grace';
    await this.subs.save(s);
    const v = await this.vendors.findOne({ where: { id: s.vendorId } });
    // Fix round 6, I2 — a grace extension records more time to pay; it
    // must NOT flip an owner toggle-off back on (same rule as
    // markCashPaid/reactivateVendor).
    if (v && v.status === 'suspended' && !v.manuallySuspended) {
      v.status = 'approved';
      await this.vendors.save(v);
    }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'subscription.grace_extended', resourceType: 'subscription',
      resourceId: id, details: { days, graceUntil: s.graceUntil },
    }));
    return s;
  }
  /** Admin suspends a vendor for non-payment (temporary, not delete).
   *  Fix round 6, I2 — this is a PAYMENT suspension, not an owner
   *  toggle-off: manuallySuspended is cleared so a later payment
   *  (mark-cash-paid / grace / reactivate) can bring the store back. */
  async suspendVendor(vendorId: string, admin: AuthedUser) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    v.status = 'suspended'; v.manuallySuspended = false; await this.vendors.save(v);
    const s = await this.vendorSubscription(vendorId);
    if (s) { s.status = 'suspended'; await this.subs.save(s); }
    await this.audit.save(this.audit.create({
      actorId: admin.id, action: 'vendor.suspended', resourceType: 'vendor', resourceId: vendorId,
    }));
    return v;
  }

  // ---- R35 (D-2) — subscription reminders + auto-suspension ----
  /** In-process throttle for the owner-load sweep: at most one
   *  full sweep per hour per process (manual / single-vendor calls
   *  bypass it). The per-vendor once-a-day reminder dedupe below is
   *  the real guard; the throttle only keeps the owner poll cycle
   *  from re-running the sweep queries on every dues read. */
  private lastDueSweepAt = 0;
  /** R35 (D-2) — the «week of reminders, then temporary suspension»
   *  rule, run on the existing owner-load cycle (duesSummary /
   *  listSubscribers / listDue — the reads the owner panel already
   *  polls) plus a manual POST /subscriptions/admin/due-sweep.
   *  There is NO cron/scheduler in this backend (@nestjs/schedule is
   *  not installed and no setInterval exists anywhere in src/) — the
   *  sweep-on-owner-load is the smallest safe mechanism, and it is
   *  what the task asked for when a real cron cannot be done safely
   *  in this round; a true time-based job remains open (see report).
   *  Rules, from the ONE subscription truth (buildSubscriptionSummary):
   *  - REMIND: a vendor who owes subscription money (owedAmount > 0)
   *    gets a notification to his owner, at most once per day per
   *    vendor (Subscription.lastReminderAt; also written to the audit
   *    log as 'subscription.reminder_sent').
   *  - SUSPEND (temporary, never delete): the OLDEST unpaid month
   *    ended more than 7 days ago, the owner has not extended grace
   *    past today, the vendor has NOT paid in the last 7 days, and
   *    the vendor is not already suspended and was not toggled off by
   *    the owner himself. The suspension is the same payment
   *    suspension as suspendVendor (manuallySuspended stays false, so
   *    a later payment re-activates the store).
   *  A zero-amount subscription (owner approved 0) never reminds
   *  and never suspends. A vendor with no subscription row is
   *  untouched. `vendorId` limits the sweep to one vendor (the
   *  vendor panel's manual «أرسل تنبيه» button). */
  async runDueSubscriptionSweep(opts: { vendorId?: string; force?: boolean } = {}) {
    const nowMs = Date.now();
    const single = !!opts.vendorId;
    if (!opts.force && !single && nowMs - this.lastDueSweepAt < 3600_000) {
      return { skipped: true, reason: 'throttled (full sweep runs at most once per hour; use force=true or a single vendorId)', reminded: 0, suspended: 0 };
    }
    this.lastDueSweepAt = nowMs;
    const today = dayStr(new Date())!;
    const vendors = single
      ? await this.vendors.find({ where: { id: opts.vendorId } })
      : await this.vendors.find();
    if (!vendors.length) return { skipped: false, reminded: 0, suspended: 0, remindedVendors: [], suspendedVendors: [] };
    const rows = await this.subscriptionSummariesBatch(vendors, null, null);
    const summaryById = new Map(rows.map((r) => [r.vendorId, r]));
    const subs = await this.subs.find({ where: vendors.map((v) => ({ vendorId: v.id })), order: { createdAt: 'ASC' } });
    const latestSub = new Map<string, Subscription>();
    for (const s of subs) latestSub.set(s.vendorId, s);
    const ownerAdmin = await this.users.findOne({ where: { role: 'admin' } });
    let reminded = 0; let suspended = 0;
    const remindedVendors: string[] = []; const suspendedVendors: string[] = [];
    const lastDayOfMonth = (ym: string) => {
      const [y, m] = ym.split('-').map(Number);
      return dayStr(new Date(y, m, 0))!;
    };
    const addDays = (day: string, n: number) => {
      const d = new Date(day + 'T00:00:00');
      d.setDate(d.getDate() + n);
      return dayStr(d)!;
    };
    for (const v of vendors) {
      const s = summaryById.get(v.id);
      const sub = latestSub.get(v.id);
      if (!s || !sub) continue;
      const owedAmount = Number(s.owedAmount ?? 0);
      if (owedAmount <= 0) continue;
      // Oldest unpaid month in [firstMonth .. current month].
      const paid = new Set<string>((s.paidMonths ?? []) as string[]);
      const firstMonth = (s.startsAt ?? '').slice(0, 7) || null;
      let oldestUnpaid: string | null = null;
      if (firstMonth) {
        let [y, m] = firstMonth.split('-').map(Number);
        const [cy, cm] = today.slice(0, 7).split('-').map(Number);
        while (y < cy || (y === cy && m <= cm)) {
          const mm = y + '-' + String(m).padStart(2, '0');
          if (!paid.has(mm)) { oldestUnpaid = mm; break; }
          m++; if (m > 12) { m = 1; y++; }
        }
      }
      // --- REMIND (at most once per day) ---
      const lastRem = sub.lastReminderAt ? dayStr(new Date(sub.lastReminderAt)) : null;
      if (lastRem !== today) {
        await this.notifications.save(this.notifications.create({
          userId: v.ownerId, type: 'subscription', titleAr: 'تذكير بدفع الاشتراك',
          bodyAr: `اشتراك نشاط «${v.nameAr}» مستحق: ${owedAmount} جنيه (${s.owedMonths} شهر) — ادفع بإحدى الطرق الأربع (نقدي، محفظة، إنستاباي، حساب بنكي) قبل التعطيل المؤقت.`,
          data: { vendorId: v.id, owedAmount, owedMonths: s.owedMonths },
        }));
        sub.lastReminderAt = new Date();
        await this.subs.save(sub);
        await this.audit.save(this.audit.create({
          actorId: ownerAdmin?.id ?? v.ownerId, action: 'subscription.reminder_sent', resourceType: 'subscription',
          resourceId: sub.id, details: { vendorId: v.id, owedAmount, owedMonths: s.owedMonths, source: 'due-sweep' },
        }));
        reminded++; remindedVendors.push(v.id);
      }
      // --- SUSPEND (oldest unpaid month ended > 7 days ago) ---
      const graceRunning = !!(sub.graceUntil && sub.graceUntil >= today);
      const pastGraceWeek = !!oldestUnpaid && addDays(lastDayOfMonth(oldestUnpaid), 7) < today;
      // R35 — a payment in the last 7 days buys a fresh week: the
      // ledger attributes every payment to its CURRENT month (paidAt),
      // so a vendor behind on OLD months can never clear them by
      // paying (each payment covers the current month only) — without
      // this guard the sweep would re-suspend him the hour after he
      // paid. Paying vendors therefore stay active while they keep
      // paying; the old months stay visible as owed debt for the owner
      // (a payment-month-attribution fix — letting a payment cover the
      // oldest unpaid month — is a separate, larger change).
      const lastPaidDay = s.lastPaidAt ? dayStr(new Date(s.lastPaidAt)) : null;
      const paidRecently = !!lastPaidDay && (new Date(today + 'T00:00:00').getTime() - new Date(lastPaidDay + 'T00:00:00').getTime()) <= 7 * 86400000;
      if (pastGraceWeek && !graceRunning && !paidRecently && v.status !== 'suspended' && sub.status !== 'suspended') {
        v.status = 'suspended'; v.manuallySuspended = false;
        await this.vendors.save(v);
        sub.status = 'suspended';
        await this.subs.save(sub);
        await this.audit.save(this.audit.create({
          actorId: ownerAdmin?.id ?? v.ownerId, action: 'vendor.suspended', resourceType: 'vendor',
          resourceId: v.id, details: { vendorId: v.id, source: 'due-sweep', oldestUnpaidMonth: oldestUnpaid, owedAmount },
        }));
        await this.notifications.save(this.notifications.create({
          userId: v.ownerId, type: 'subscription', titleAr: 'تم تعطيل نشاطك مؤقتًا لعدم دفع الاشتراك',
          bodyAr: `عُطّل نشاط «${v.nameAr}» مؤقتًا لأن اشتراك ${owedAmount} جنيه لم يُدفع بعد مرور أسبوع على استحقاقه — ادفع الاشتراك بأي من الطرق الأربع ليُعاد تفعيل حسابك فورًا.`,
          data: { vendorId: v.id, owedAmount, oldestUnpaidMonth: oldestUnpaid },
        }));
        suspended++; suspendedVendors.push(v.id);
      }
    }
    return { skipped: false, reminded, suspended, remindedVendors, suspendedVendors };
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
  /** Fix round 14, B6 (note 39) — delete every notification whose target
   *  no longer exists (vendor approval for a deleted vendor, ticket for a
   *  deleted ticket). A notification that opens an empty page is worse
   *  than no notification: it reads as a broken approval. Returns the
   *  counts so the owner panel can show what was cleaned. Only the
   *  owner runs this (the bell's lazy sweep below calls the same code
   *  for the owner's own list). */
  async cleanupOrphanNotifications(admin: AuthedUser) {
    const dbUser = await this.users.findOne({ where: { id: admin.id } });
    if (!dbUser || dbUser.role !== 'admin') throw new ForbiddenException('Only the owner can clean notifications');
    const all = await this.notifications.find();
    const vendorRefs = [...new Set(all.map((n) => (n.data as any)?.vendorId).filter((x): x is string => !!x))];
    const ticketRefs = [...new Set(all.map((n) => (n.data as any)?.ticketId).filter((x): x is string => !!x))];
    const liveVendors = vendorRefs.length ? await this.vendors.findBy({ id: In(vendorRefs) }) : [];
    const liveTickets = ticketRefs.length ? await this.tickets.findBy({ id: In(ticketRefs) }) : [];
    const liveV = new Set(liveVendors.map((v) => v.id));
    const liveT = new Set(liveTickets.map((t) => t.id));
    const orphanV = all.filter((n) => (n.data as any)?.vendorId && !liveV.has((n.data as any).vendorId));
    const orphanT = all.filter((n) => (n.data as any)?.ticketId && !liveT.has((n.data as any).ticketId));
    const ids = [...new Set([...orphanV, ...orphanT].map((n) => n.id))];
    if (ids.length) await this.notifications.delete({ id: In(ids) });
    return { deleted: ids.length, deletedVendors: orphanV.length, deletedTickets: orphanT.length };
  }

  async listNotifications(user: AuthedUser, q: { limit?: string; before?: string } = {}) {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    const isOwner = dbUser?.role === 'admin';
    // Fix round 14, B6 (note 39) — the owner's bell never self-cleaned:
    // stale join-approval notifications for deleted vendors stayed
    // listed and opened empty pages. Sweep orphans before returning the
    // list so the bell only ever shows resolvable notifications.
    if (isOwner) {
      try { await this.cleanupOrphanNotifications(user); } catch { /* best effort — never block the bell */ }
    }
    // Fix round 18 (B-04) — pagination: `limit` (default 50, clamped
    // [1, 100]) and `before` (ISO-8601; rows with createdAt < before,
    // still DESC). The response stays a plain array; the frontend
    // infers "more pages" as returned.length === limit.
    let limit = parseInt(q.limit ?? '', 10);
    if (!Number.isFinite(limit)) limit = 50;
    limit = Math.min(100, Math.max(1, limit));
    let before: Date | null = null;
    if (q.before !== undefined && q.before !== '') {
      const d = new Date(q.before);
      if (Number.isNaN(d.getTime())) throw new BadRequestException('before must be an ISO-8601 timestamp');
      before = d;
    }
    const rows = await this.notifications.find({
      where: before ? { userId: user.id, createdAt: LessThan(before) } : { userId: user.id },
      order: { createdAt: 'DESC' }, take: limit,
    });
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
    return this.svc.deleteAddress(u, id);
  }
}

@Controller('couriers')
@UseGuards(JwtAuthGuard)
export class CouriersController {
  constructor(private svc: PeopleService) {}
  @Post('register') register(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CourierRegisterDto) {
    return this.svc.registerCourier(u.id, dto);
  }
  /** G7 — the join page's courier form posts here (the old form was
   *  local-only and never reached the owner). Minimal payload; creates
   *  the same pending_approval record + owner notification as a full
   *  registration, so the request appears in GET /couriers and
   *  GET /join-requests and can be approved from the delivery section. */
  @Post('join-request') joinRequest(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CourierJoinRequestDto) {
    return this.svc.joinRequestCourier(u.id, dto);
  }
  @Get('me') me(@CurrentUser() u: AuthedUser) { return this.svc.myCourier(u.id); }
  /** Fix round 15 (R-38): GET /couriers/me/location — read the
   *  courier's last reported position (empty state when never
   *  reported). Static route BEFORE ':id' so 'me' is never read as
   *  a courier id. */
  @Get('me/location') myLocation(@CurrentUser() u: AuthedUser) { return this.svc.myLocation(u.id); }
  /** Fix round 14 (note 10): the vehicle list the courier form offers —
   *  motorcycle / bicycle / car / on foot / tuk-tuk (توكتوك). */
  @Get('vehicle-types') vehicleTypes() {
    return COURIER_VEHICLE_TYPES.map((value) => ({ value, labelAr: COURIER_VEHICLE_LABELS_AR[value] }));
  }
  /** Fix round 14 (note 10): the courier updates his OWN profile
   *  (vehicle, coverage areas, company). Static route BEFORE ':id' so
   *  'me' is never read as a courier id. */
  @Patch('me') updateMe(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CourierSelfUpdateDto) {
    return this.svc.updateMyCourier(u.id, dto);
  }
  @Patch('me/availability') availability(@CurrentUser() u: AuthedUser, @Body('availability') a: 'available' | 'busy') {
    return this.svc.setAvailability(u.id, a);
  }
  /** D7 — live position from the courier's own device (free browser
   *  geolocation API). Body: { lat, lng }. */
  @Post('me/location') location(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CourierLocationDto) {
    return this.svc.updateLocation(u.id, dto.lat, dto.lng);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.manage')
  @Get() list(@Query('status') status?: string) { return this.svc.listCouriersEnriched(status); }
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.approve')
  @Patch(':id/approve') approve(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.setCourierStatus(id, 'approved', u.id);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.approve')
  @Patch(':id/reject') reject(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.setCourierStatus(id, 'rejected', u.id);
  }
  /** Fix round 18 (B-03, D-ROL-8) — suspend / resume a courier. Same
   *  guard as approve/reject (couriers.approve); no request body. */
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.approve')
  @Patch(':id/suspend') suspend(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.suspendCourier(id, u.id);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.approve')
  @Patch(':id/unsuspend') unsuspend(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.unsuspendCourier(id, u.id);
  }
  /** Fix round 18 (B-07, A-05) — the OWNER sets a courier's
   *  availability by courier id. Body: { availability: 'available' |
   *  'busy' }. Static 'me/availability' above stays the courier's own
   *  path and is matched first. */
  @UseGuards(PermissionsGuard) @RequirePermissions('couriers.manage')
  @Patch(':id/availability') setAvailabilityById(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body('availability') a: 'available' | 'busy') {
    if (a !== 'available' && a !== 'busy') throw new BadRequestException('availability must be available or busy');
    return this.svc.setAvailabilityByCourierId(id, a, u.id);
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
  /** Fix round 14, B6 (note 40) — edit a subscription package's values. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Patch('plans/:id') updatePlan(@Param('id') id: string, @Body() dto: Partial<PlanDto>, @CurrentUser() u: AuthedUser) {
    return this.svc.updatePlan(id, dto, u);
  }
  /** Fix round 17 — owner hard-delete of a subscription plan (§13.44).
   *  Same guard as the sibling plan routes + the service's DB-role
   *  assertOwner; 409 while any subscription references the plan. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Delete('plans/:id') deletePlan(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deletePlan(id, u);
  }
  /** Fix round 10 (board D-01) — ONE call for the whole owner panel
   *  instead of 42 parallel per-vendor calls (see
   *  vendorSubscriptionViews): GET /subscriptions/batch?vendorIds=id1,id2,...
   *  Returns the same per-vendor view objects as
   *  GET /subscriptions/vendor/:vendorId, in the order found. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.view')
  @Get('batch') batch(@Query('vendorIds') vendorIds?: string) {
    const ids = (vendorIds ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return this.svc.vendorSubscriptionViews(ids);
  }
  // Fix round 10 — this route used to carry NO PermissionsGuard, so
  // ANY signed-in user could read ANY vendor's subscription standing
  // (the @RequirePermissions metadata was inert without the guard).
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.view')
  @Get('vendor/:vendorId') vendorSub(@Param('vendorId') id: string) {
    return this.svc.vendorSubscriptionView(id);
  }
  /** R35 (settings C-D1) — accrued commission owed for ONE vendor
   *  (accrued − paid). Owner-only (subscriptions.manage): vendors
   *  hold subscriptions.view for their own vendor/:id view, so .view
   *  here would leak every vendor's commission debt. The same
   *  figures already ride on every buildSubscriptionSummary row
   *  (subscribers list, dues summary); this is the single-vendor
   *  call F-Subs' views use. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Get('vendor/:vendorId/commission-owed') commissionOwed(@Param('vendorId') id: string) {
    return this.svc.commissionOwedFor(id);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId') createSub(@Param('vendorId') id: string, @Body('planId') planId: string) {
    return this.svc.createSubscription(id, planId);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Get('due/list') due() { return this.svc.listDue(7); }
  /** R18 «المشتركين»: per-subscriber subscription view + totals.
   *  Query: ?from=YYYY-MM-DD&to=YYYY-MM-DD&q=text. Owner-only in
   *  practice (subscriptions.manage); the frontend tab is owner-only.
   *  (Round 22 W3 note: this was briefly widened to
   *  subscriptions.view for the accountant's dashboard cards, then
   *  reverted — VENDORS also hold subscriptions.view (for their own
   *  vendor/:id view), so .view here would leak the whole platform's
   *  subscriber list to every vendor. The accountant reads the dues
   *  summary via GET /admin/reports/dues instead, gated on
   *  admin.reports, which vendors do not hold.) */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Get('admin/subscribers') subscribers(
    @Query('from') from?: string, @Query('to') to?: string, @Query('q') q?: string,
  ) { return this.svc.listSubscribers({ from, to, q }); }
  /** G1/F10 — dashboard dues alert: the SAME summary rows as the
   *  subscribers list, aggregated (totalOwed, overdue list,
   *  allSettled). The frontend alert must read this, not local data.
   *  Owner-only (subscriptions.manage); the accountant's dashboard
   *  cards read the same summary via GET /admin/reports/dues. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Get('admin/dues') dues() { return this.svc.duesSummary(); }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post(':id/mark-cash-paid') cashPaid(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.markCashPaid(id, u);
  }
  /** R35 (D-1) — the owner records a subscription payment in ANY of
   *  the four methods (cash / wallet / InstaPay / bank transfer).
   *  Body: { method?, receiptNumber? } — amount is always the plan
   *  price. Mirrors the commission endpoint below. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post(':id/record-payment') recordPayment(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: RecordSubscriptionPaymentDto,
  ) {
    return this.svc.recordSubscriptionPayment(id, u, dto ?? {});
  }
  /** R35 (D-1) — Ahmed's registered payment details (bank / wallets /
   *  InstaPay) a merchant pays his subscription TO. Any signed-in
   *  vendor can read them (subscriptions.view); only the owner can
   *  change them. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.view')
  @Get('owner-payment-details') ownerPaymentDetails() {
    return this.svc.getOwnerPaymentDetails();
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Patch('owner-payment-details') setOwnerPaymentDetails(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: OwnerPaymentDetailsDto,
  ) {
    return this.svc.setOwnerPaymentDetails(u, dto ?? {});
  }
  /** R35 (D-1) — the merchant submits his subscription-payment receipt
   *  (method + amount + receipt number). Creates a PENDING row only —
   *  no ledger write until the owner confirms it. */
  @Post('vendor/:vendorId/submit-receipt') submitReceipt(
    @Param('vendorId') vendorId: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: SubmitSubscriptionReceiptDto,
  ) {
    return this.svc.submitSubscriptionReceipt(u, vendorId, dto);
  }
  /** R35 (D-1) — owner-only queue of pending subscription receipts. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Get('receipts/pending') pendingReceipts() {
    return this.svc.listPendingSubscriptionReceipts();
  }
  /** R35 (D-1) — owner confirms a pending receipt: the ledger row +
   *  paid subscription + reactivation happen here, and only here. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('receipts/:id/confirm') confirmReceipt(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.confirmSubscriptionReceipt(u, id);
  }
  /** R35 (D-1) — owner rejects a pending receipt (no money moves). */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('receipts/:id/reject') rejectReceipt(
    @Param('id') id: string, @CurrentUser() u: AuthedUser, @Body('reason') reason?: string,
  ) {
    return this.svc.rejectSubscriptionReceipt(u, id, reason);
  }
  /** R35 (D-2) — manual trigger for the due-sweep (reminders +
   *  auto-suspension). Body: { vendorId? (one vendor only), force?
   *  (bypass the once-per-hour throttle) }. The sweep also runs on
   *  every owner dues/subscribers/due-list read. */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('admin/due-sweep') dueSweep(
    @CurrentUser() u: AuthedUser, @Body() b: { vendorId?: string; force?: boolean },
  ) {
    return this.svc.runDueSubscriptionSweep({ vendorId: b?.vendorId, force: !!b?.force });
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post(':id/extend-grace') extend(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body('days') days: number) {
    return this.svc.extendGrace(id, u, Number(days) || 7);
  }
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('vendor/:vendorId/suspend') suspend(@Param('vendorId') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.suspendVendor(id, u);
  }
  /** Fix round 15 (R-31b) — rebind wrongly-bound subscriptions to
   *  their vendor's own section plan (see `healPlanBindings`). */
  @UseGuards(PermissionsGuard) @RequirePermissions('subscriptions.manage')
  @Post('admin/heal-plan-bindings') healPlanBindings(@CurrentUser() u: AuthedUser) {
    return this.svc.healPlanBindings(u);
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

/** G7 — unified join requests (vendors + couriers, one owner list).
 *  Owner-only: vendors.approve is an admin-only permission. */
@Controller('join-requests')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('vendors.approve')
export class JoinRequestsController {
  constructor(private svc: PeopleService) {}
  @Get() list() { return this.svc.listJoinRequests(); }
}

@Controller('notifications')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions('notifications.view')
export class NotificationsController {
  constructor(private svc: PeopleService) {}
  /** Fix round 18 (B-04) — pagination: ?limit= (default 50, clamped
   *  [1, 100]) and ?before= (ISO-8601; older rows). Plain array still. */
  @Get() list(@CurrentUser() u: AuthedUser, @Query('limit') limit?: string, @Query('before') before?: string) {
    return this.svc.listNotifications(u, { limit, before });
  }
  @Get('unread-count') unread(@CurrentUser() u: AuthedUser) { return this.svc.unreadCount(u.id); }
  /** Fix round 14, B6 (note 39) — manual trigger for the orphan sweep
   *  (the owner's bell also sweeps lazily on every list). Owner-only
   *  inside the service; the controller guard is notifications.view. */
  @Post('cleanup-orphans') cleanup(@CurrentUser() u: AuthedUser) { return this.svc.cleanupOrphanNotifications(u); }
  @Post(':id/read') read(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.markRead(u.id, id);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([
    Address, Courier, Subscription, SubscriptionPlan, SubscriptionPayment,
    SubscriptionPaymentReceipt, AppConfig,
    Notification, Vendor, AuditLog, User, Category,
    Delivery, RefundRequest, WalletLedgerEntry, SupportTicket,
  ])],
  providers: [PeopleService],
  controllers: [AddressesController, CouriersController, SubscriptionsController, JoinRequestsController, NotificationsController],
  exports: [PeopleService],
})
export class PeopleModule {}
