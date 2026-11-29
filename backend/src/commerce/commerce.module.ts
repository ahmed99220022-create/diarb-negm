// Commerce module: orders, bookings, deliveries (courier task pool).
// Key rules (Ahmed's decisions):
// - Direct payment: customer transfers to the VENDOR's own details; the
//   vendor confirms receipt in his panel -> order becomes confirmed.
//   The order response carries ONLY the chosen method's detail.
// - Payment methods are exactly four, in BOTH directions (customer ->
//   merchant and merchant -> Ahmed): cash, wallet (Vodafone/Etisalat/
//   Orange Cash), InstaPay, bank account. There is NO gateway and NO
//   other method — a paymentMethod outside this set is rejected with 400.
// - Prepaid only: field/doctor bookings (and pharmacy orders) cannot be
//   confirmed before payment. COD is allowed only for product orders
//   (restaurants/shops) where it fits real local practice.
// - Double-booking is prevented in a DB transaction AND by a partial
//   UNIQUE index on bookings (see entities.ts).
// - No admin review for paid product orders: a paid order goes straight
//   to the vendor and into the courier pool.
import {
  Module, Injectable, Controller, Get, Post, Patch, Delete, Param, Body, Query,
  UseGuards, NotFoundException, ForbiddenException, BadRequestException,
  ConflictException, ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, QueryFailedError, In } from 'typeorm';
import { IsString, IsOptional, IsNumber, IsArray, IsIn, ValidateNested, IsInt, Min } from 'class-validator';
import { Type } from 'class-transformer';
import {
  Order, OrderItem, OrderStatusHistory, BookableResource, Booking,
  Delivery, Courier, Vendor, Product, Address, DeliveryFee, Notification,
  DIRECT_PAYMENT_METHODS, paymentDetailForMethod, PaymentConfirmation, AuditLog,
  User,
} from '../entities';
import type { PaymentMethod } from '../entities';
import { JwtAuthGuard, RolesGuard, Roles, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';
import { AppConfig } from '../entities';
import { PeopleModule, PeopleService } from '../people/people.module';
import {
  NEAR_MERCHANT_KM, allMerchantsNear, maxPairwiseKm,
} from '../delivery-math';
import type { MerchantPoint } from '../delivery-math';

/** The four real payment methods (cash, wallet, InstaPay, bank account).
 *  Anything else (card, gateway, or any other string) is rejected. */
export const SUPPORTED_PAYMENT_METHODS: PaymentMethod[] = [
  ...DIRECT_PAYMENT_METHODS, 'cash_on_delivery', 'cash_on_site',
];
const UNSUPPORTED_METHOD = {
  error: 'UNSUPPORTED_PAYMENT_METHOD',
  message: 'Payment methods are exactly: cash, wallet (Vodafone / Etisalat / Orange Cash), InstaPay, bank account. Card and gateway payments are not offered.',
};

function assertSupportedMethod(method: PaymentMethod) {
  if (!SUPPORTED_PAYMENT_METHODS.includes(method)) {
    throw new BadRequestException(UNSUPPORTED_METHOD);
  }
}

function orderNumber(prefix: string) {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}
/** Fix round 10 (W20-B2): ids are uuids — a non-uuid id (e.g. the
 *  literal 'mine' hitting a :id route) must 404, never reach Postgres
 *  as a uuid cast and 500. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function addMinutes(t: string, mins: number) {
  const [h, m] = t.split(':').map(Number);
  const d = new Date(2000, 0, 1, h, m + mins);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
/** "HH:MM" -> numeric hour (16:30 -> 16.5) for renderers that add hours. */
function hourNum(t: string | null | undefined): number | null {
  if (!t) return null;
  const [h, m] = String(t).split(':').map(Number);
  if (Number.isNaN(h)) return null;
  return h + (Number.isNaN(m) ? 0 : m) / 60;
}

export class OrderItemDto {
  @IsString() productId!: string;
  @IsInt() @Min(1) quantity!: number;
}
/** Fix round 14 (note 27) — multi-merchant delivery-fee quote, called by
 *  the checkout BEFORE the customer pays: the customer sees the fee per
 *  merchant + the total, and whether it is one trip or separate legs. */
export class DeliveryFeeQuoteDto {
  @IsArray() @IsString({ each: true }) vendorIds!: string[];
  @IsOptional() @IsString() place?: string;
  @IsOptional() @IsString() addressId?: string;
}
export class CreateOrderDto {
  @IsString() vendorId!: string;
  @IsArray() @ValidateNested({ each: true }) @Type(() => OrderItemDto) items!: OrderItemDto[];
  @IsOptional() @IsString() addressId?: string;
  @IsOptional() @IsIn(['delivery', 'pickup']) deliveryType?: string;
  /** Fix round 10 follow-up (2026-11-29) — Rx prescription orders send
   *  EMPTY items and NO paymentMethod (the pharmacist prices the
   *  prescription later); paymentMethod is required only when items
   *  are present (enforced in createOrder). */
  @IsOptional() @IsString() paymentMethod?: PaymentMethod;
  @IsOptional() @IsString() place?: string;
  @IsOptional() @IsString() notes?: string;
  /** Fix round 14 (notes 27 + 31): client-generated checkout-group id
   *  (one UUID per multi-merchant checkout). Orders sharing it are one
   *  checkout; near merchants share ONE delivery job and ONE courier. */
  @IsOptional() @IsString() deliveryGroupId?: string;
}
export class CreateBookingDto {
  @IsString() resourceId!: string;
  @IsString() date!: string; // YYYY-MM-DD
  @IsString() startTime!: string; // HH:MM
  @IsOptional() @IsInt() @Min(1) hoursCount?: number;
  @IsString() paymentMethod!: PaymentMethod;
  /** Fix round 8 — optional product driving the price (per-service
   *  home-services pricing): must belong to the resource's vendor; when
   *  present, price/deposit come from the product, not the resource. */
  @IsOptional() @IsString() productId?: string;
}
/** Fix round 8 (service bookings) — a priced service booked directly
 *  from a vendor's service product (home services, courses, car
 *  maintenance, events services): no bookable resource exists for these
 *  in the frontend's local arrays, and createSvcBooking was local-only.
 *  productId is REQUIRED here (the price comes from the product — a
 *  service booking without a priced service is meaningless); timeSlot is
 *  a day-part label or an HH:MM time. */
export class CreateServiceBookingDto {
  @IsString() vendorId!: string;
  @IsString() productId!: string;
  @IsString() date!: string; // YYYY-MM-DD
  @IsString() timeSlot!: string; // morning | afternoon | evening | HH:MM
  @IsString() paymentMethod!: PaymentMethod;
  @IsOptional() @IsString() notes?: string;
}
/** Day-part labels for service bookings (the frontend's createSvcBooking
 *  offers morning/afternoon/evening slots). HH:MM passes through. */
export const SERVICE_TIME_SLOTS: Record<string, string> = {
  morning: '09:00', afternoon: '15:00', evening: '19:00',
};
export class CreateResourceDto {
  @IsString() categoryId!: string;
  @IsString() type!: string; // field | table | doctor | hall | lesson
  @IsString() nameAr!: string;
  @IsNumber() pricePerUnit!: number;
  /** Alias for pricePerUnit (the daytime rate) — the booking UI sends
   *  `dayPricePerUnit` (the name the availability endpoint returns), so
   *  the write path accepts it too. ONE price source: pricePerUnit IS the
   *  day rate; there is no second day-price column anywhere. */
  @IsOptional() @IsNumber() dayPricePerUnit?: number;
  @IsOptional() @IsNumber() nightPricePerUnit?: number;
  @IsOptional() @IsNumber() nightFromHour?: number;
  @IsOptional() @IsNumber() depositAmount?: number;
  @IsOptional() @IsString() depositRefundPolicy?: string;
  @IsOptional() workingHours?: { from: string; to: string; slotMinutes: number };
}

@Injectable()
export class CommerceService {
  constructor(
    @InjectRepository(Order) private orders: Repository<Order>,
    @InjectRepository(OrderItem) private orderItems: Repository<OrderItem>,
    @InjectRepository(BookableResource) private resources: Repository<BookableResource>,
    @InjectRepository(Booking) private bookings: Repository<Booking>,
    @InjectRepository(Delivery) private deliveries: Repository<Delivery>,
    @InjectRepository(Courier) private couriers: Repository<Courier>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(Address) private addresses: Repository<Address>,
    @InjectRepository(DeliveryFee) private fees: Repository<DeliveryFee>,
    @InjectRepository(Notification) private notifications: Repository<Notification>,
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(PaymentConfirmation) private idem: Repository<PaymentConfirmation>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectDataSource() private ds: DataSource,
    // Single availability truth lives in PeopleService (D5).
    private people: PeopleService,
  ) {}

  /** Owner-only hard delete (fix round 3, 2026-11-28, F6): the owner can
   *  delete ANYTHING, even a confirmed order. The DB role is checked
   *  here (not just the JWT claim, which can be stale) so no custom role
   *  that somehow holds the permission can delete. */
  private async assertOwner(user: AuthedUser) {
    const u = await this.users.findOne({ where: { id: user.id } });
    if (!u || u.role !== 'admin') throw new ForbiddenException('Only the owner can delete');
  }

  /** Attach order/vendor/courier display fields to a delivery — the pool,
   *  vendor and courier screens need the order number, vendor name and
   *  total without a second round-trip (and the courier may NOT read the
   *  order itself: GET /orders/:id is scoped to customer/vendor/admin).
   *  Fix round 14: a NEAR group job also carries every member order
   *  (groupOrderIds / groupOrderNumbers / groupVendorNames) and
   *  isMultiMerchant, so the pool shows ONE job for the whole checkout. */
  private async enrichDelivery(d: Delivery) {
    const groupIds = d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId];
    const o = d.orderId ? await this.orders.findOne({ where: { id: d.orderId } }) : null;
    const groupOrders = groupIds.length > 1
      ? await this.orders.find({ where: groupIds.map((id) => ({ id })) })
      : (o ? [o] : []);
    const groupVendors = groupOrders.length
      ? await this.vendors.find({ where: [...new Set(groupOrders.map((g) => g.vendorId))].map((id) => ({ id })) })
      : [];
    const vById = new Map(groupVendors.map((v) => [v.id, v]));
    const v = o ? vById.get(o.vendorId) ?? await this.vendors.findOne({ where: { id: o.vendorId } }) : null;
    const c = d.courierId ? await this.couriers.findOne({ where: { id: d.courierId } }) : null;
    const cu = c ? await this.users.findOne({ where: { id: c.userId } }) : null;
    return {
      ...d,
      orderNumber: o?.orderNumber ?? null,
      vendorName: v?.nameAr ?? null,
      vendorId: o?.vendorId ?? null,
      total: o ? Number(o.total) : null,
      paymentMethod: o?.paymentMethod ?? null,
      courierName: cu?.fullName ?? null,
      groupOrderIds: groupIds,
      groupOrderNumbers: groupOrders.map((g) => g.orderNumber),
      groupVendorNames: [...new Set(groupOrders.map((g) => vById.get(g.vendorId)?.nameAr).filter(Boolean))],
      isMultiMerchant: groupOrders.length > 1,
    };
  }
  private async enrichDeliveries(list: Delivery[]) {
    return Promise.all(list.map((d) => this.enrichDelivery(d)));
  }

  private async notify(userId: string, type: string, titleAr: string, bodyAr: string, data: Record<string, unknown> = {}) {
    await this.notifications.save(this.notifications.create({ userId, type, titleAr, bodyAr, data }));
  }

  /** D5 — free a courier when he has no other active delivery (used by
   *  every path that finishes a delivery: courier marks delivered, the
   *  vendor marks the order delivered, the order is cancelled). The
   *  stored flag used to stay 'busy' when a delivery ended through the
   *  ORDER path, because only the courier's own status endpoint cleared
   *  it. */
  private async freeCourierIfIdle(courierId: string) {
    const c = await this.couriers.findOne({ where: { id: courierId } });
    if (!c) return;
    const stillActive = await this.deliveries.findOne({
      where: [
        { courierId, status: 'accepted' },
        { courierId, status: 'picked_up' },
        { courierId, status: 'on_way' },
      ],
    });
    if (!stillActive && c.availability !== 'available') {
      c.availability = 'available';
      c.availabilitySource = 'delivery';
      await this.couriers.save(c);
    }
  }

  // ---- Fix round 14 (notes 27 + 31): ONE courier for a NEAR group ----
  private vendorPoint(v: Vendor): MerchantPoint {
    return {
      lat: v.lat != null ? Number(v.lat) : null,
      lng: v.lng != null ? Number(v.lng) : null,
      area: v.area ?? v.city ?? null,
    };
  }
  /** The delivery job an order rides on: its own row (orderId = itself)
   *  or, for a non-anchor member of a NEAR group, the group job anchored
   *  at a sibling order. Null when no job exists yet. */
  private async findDeliveryForOrder(o: Order): Promise<Delivery | null> {
    const direct = await this.deliveries.findOne({ where: { orderId: o.id } });
    if (direct) return direct;
    if (!o.deliveryGroupId) return null;
    const siblings = await this.orders.find({
      where: { deliveryGroupId: o.deliveryGroupId, userId: o.userId },
    });
    const sibIds = siblings.filter((s) => s.id !== o.id).map((s) => s.id);
    if (!sibIds.length) return null;
    const ds = await this.deliveries.find({ where: sibIds.map((id) => ({ orderId: id })) });
    return ds.find((d) => (d.groupOrderIds ?? []).includes(o.id)) ?? null;
  }
  /** Fix round 14 (note 27) — FAR-group leg repricing. When a second
   *  merchant confirms into a group that turns out FAR, every member
   *  order's cash fee becomes its own merchant-area leg fee (per-village
   *  table / fixed tiers) — including members confirmed earlier, whose
   *  fee was only the customer-area fee at creation. The job fee follows
   *  the order fee. NEAR groups return early: one trip = one fee, and
   *  the attach logic below owns it. */
  private async repriceGroupLegs(o: Order): Promise<void> {
    if (!o.deliveryGroupId) return;
    const siblings = await this.orders.find({
      where: { deliveryGroupId: o.deliveryGroupId, userId: o.userId },
    });
    const active = siblings.filter((s) => s.status !== 'cancelled');
    if (active.length < 2) return;
    const vendors = await this.vendors.find({
      where: [...new Set(active.map((s) => s.vendorId))].map((id) => ({ id })),
    });
    const vById = new Map(vendors.map((v) => [v.id, v]));
    const points = active.map((s) => this.vendorPoint(vById.get(s.vendorId)!));
    if (allMerchantsNear(points)) return;
    for (const s of active) {
      const v = vById.get(s.vendorId)!;
      const leg = await this.deliveryFeeForPlace(v.area ?? v.city ?? s.place ?? o.place);
      if (Number(s.cashOnDeliveryFee ?? 0) !== leg.fee || Number(s.deliveryFee ?? 0) !== leg.fee) {
        s.cashOnDeliveryFee = leg.fee;
        s.deliveryFee = leg.fee;
        await this.orders.save(s);
      }
      const d = await this.deliveries.findOne({ where: { orderId: s.id } });
      if (d && Number(d.fee) !== leg.fee) {
        d.fee = leg.fee;
        await this.deliveries.save(d);
      }
    }
  }
  /** Create the delivery job for a confirmed/accepted order. A NEAR
   *  multi-merchant group joins the job that already exists for the
   *  group (ONE courier, ONE trip, ONE cash fee — the anchor order
   *  already carries it, so this order's cash fee drops to 0); a FAR
   *  merchant, or a first order, gets its own job with its own leg fee. */
  private async createDeliveryForOrder(o: Order, vendor: Vendor): Promise<Delivery> {
    await this.repriceGroupLegs(o);
    const addr = o.addressId ? await this.addresses.findOne({ where: { id: o.addressId } }) : null;
    const deliveryAddress = addr ? `${addr.street}, ${addr.area ?? ''}` : undefined;
    if (o.deliveryGroupId) {
      const siblings = await this.orders.find({
        where: { deliveryGroupId: o.deliveryGroupId, userId: o.userId },
      });
      const sibIds = siblings.filter((s) => s.id !== o.id).map((s) => s.id);
      if (sibIds.length) {
        const candidates = await this.deliveries.find({ where: sibIds.map((id) => ({ orderId: id })) });
        for (const d of candidates) {
          if (!['pending', 'accepted', 'picked_up', 'on_way'].includes(d.status)) continue;
          const groupIds = d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId];
          if (groupIds.includes(o.id)) return d; // already riding this job
          const groupOrders = await this.orders.find({ where: groupIds.map((id) => ({ id })) });
          const groupVendors = await this.vendors.find({ where: groupOrders.map((g) => ({ id: g.vendorId })) });
          const points = [...groupVendors.map((v) => this.vendorPoint(v)), this.vendorPoint(vendor)];
          if (allMerchantsNear(points)) {
            d.groupOrderIds = [...new Set([...groupIds, o.id])];
            await this.deliveries.save(d);
            o.cashOnDeliveryFee = 0;
            await this.orders.save(o);
            return d;
          }
        }
      }
    }
    return this.deliveries.save(this.deliveries.create({
      orderId: o.id, status: 'pending',
      fee: Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0),
      groupOrderIds: [o.id],
      pickupAddress: vendor.nameAr, deliveryAddress,
    }));
  }
  /** Detach one order from its group job (cancel/delete). The job itself
   *  survives while any member order still rides it (re-anchored when the
   *  anchor leaves); it is cancelled only when the last member leaves.
   *  When the leaving order carried the group's single cash fee, the fee
   *  moves to the next remaining order so the courier is still paid once. */
  private async detachFromGroupDelivery(d: Delivery, orderId: string): Promise<void> {
    const members = (d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId])
      .filter((id) => id !== orderId);
    if (!members.length) {
      const courierId = d.courierId;
      d.status = 'cancelled';
      d.courierId = null;
      d.groupOrderIds = [];
      await this.deliveries.save(d);
      if (courierId) await this.freeCourierIfIdle(courierId);
      return;
    }
    const leaving = await this.orders.findOne({ where: { id: orderId } });
    if (leaving && Number(leaving.cashOnDeliveryFee ?? 0) > 0) {
      const next = await this.orders.findOne({ where: { id: members[0] } });
      if (next) {
        next.cashOnDeliveryFee = Number(d.fee);
        await this.orders.save(next);
      }
    }
    d.groupOrderIds = members;
    if (d.orderId === orderId) d.orderId = members[0];
    await this.deliveries.save(d);
  }

  /** Fix round 14 (note 10) — per-village delivery fees. Resolution
   *  order for a place name:
   *  1. `village`: an exact active row for that village (the admin-set
   *     per-village table — `GET /delivery-fees` lists it, the owner
   *     sets it via `POST /admin/delivery-fees`).
   *  2. `tier`: the place name appears inside a grouped tier row
   *     (e.g. 'بهنيا' inside 'القرى البعيدة (بهنيا — المناحريت — …)'),
   *     i.e. one of Ahmed's fixed tiers — city 15 / near villages 25 /
   *     far villages 35 / hamlet 45 EGP.
   *  3. `default`: the `default_delivery_fee` config (city rate, 15).
   *  A village with its own row always beats its tier group. */
  private async deliveryFeeForPlace(place?: string): Promise<{
    fee: number; source: 'village' | 'tier' | 'default'; matchedPlace: string | null;
  }> {
    const def = async () => {
      const cfg = await this.config.findOne({ where: { key: 'default_delivery_fee' } });
      return Number((cfg?.value as { fee?: number })?.fee ?? 10);
    };
    if (place) {
      const exact = await this.fees.findOne({ where: { placeName: place, isActive: true } });
      if (exact) return { fee: Number(exact.fee), source: 'village', matchedPlace: exact.placeName };
      const rows = await this.fees.find({ where: { isActive: true }, order: { fee: 'ASC' } });
      const p = place.trim();
      const tier = rows.find((r) => r.placeName.includes(p) || p.includes(r.placeName));
      if (tier) return { fee: Number(tier.fee), source: 'tier', matchedPlace: tier.placeName };
    }
    return { fee: await def(), source: 'default', matchedPlace: null };
  }

  private async deliveryFeeFor(place?: string): Promise<number> {
    return (await this.deliveryFeeForPlace(place)).fee;
  }

  /** Fix round 14 (note 27) — multi-merchant delivery-fee quote. The
   *  frontend calls this at checkout, BEFORE the customer pays, and
   *  shows the breakdown (fee per merchant + total). Rules:
   *  - Merchants NEAR each other (< 1 km apart, or same registered area
   *    when coordinates are missing) = ONE trip: one courier, ONE fee —
   *    the customer's area fee. `courierCount: 1`.
   *  - Merchants FAR apart = one leg per merchant: each leg's fee comes
   *    from that merchant's own area (per-village table / fixed tiers);
   *    the total is the sum of the legs. Any of the couriers may take
   *    the legs (`courierCount` = number of legs).
   *  - The fee is ALWAYS cash on delivery (note 31): it is never added
   *    to any online total — `cashOnDelivery: true` on every quote. */
  async quoteDeliveryFees(user: AuthedUser, dto: DeliveryFeeQuoteDto) {
    if (!dto.vendorIds?.length) {
      throw new BadRequestException('vendorIds must list at least one vendor');
    }
    if (dto.vendorIds.length > 20) {
      throw new BadRequestException('At most 20 vendors per quote');
    }
    const vendors = await this.vendors.find({
      where: dto.vendorIds.map((id) => ({ id })),
    });
    if (vendors.length !== new Set(dto.vendorIds).size) {
      const found = new Set(vendors.map((v) => v.id));
      const missing = dto.vendorIds.find((id) => !found.has(id));
      throw new NotFoundException(`Vendor not found: ${missing}`);
    }
    const byId = new Map(vendors.map((v) => [v.id, v]));
    let place = dto.place?.trim() || undefined;
    if (dto.addressId) {
      const address = await this.addresses.findOne({ where: { id: dto.addressId, userId: user.id } });
      if (!address) throw new NotFoundException('Address not found');
      place = place ?? address.area ?? address.city ?? undefined;
    }
    const customerFee = await this.deliveryFeeForPlace(place);
    const legs: Array<{
      vendorId: string; vendorName: string; area: string | null;
      lat: number | null; lng: number | null; fee: number; feeSource: string;
    }> = [];
    for (const id of dto.vendorIds) {
      const v = byId.get(id)!;
      const legFee = await this.deliveryFeeForPlace(v.area ?? v.city ?? place);
      legs.push({
        vendorId: v.id, vendorName: v.nameAr,
        area: v.area ?? v.city ?? null,
        lat: v.lat != null ? Number(v.lat) : null,
        lng: v.lng != null ? Number(v.lng) : null,
        fee: legFee.fee, feeSource: legFee.source,
      });
    }
    const points = vendors.map((v) => this.vendorPoint(v));
    const singleTrip = allMerchantsNear(points);
    const totalFee = singleTrip ? customerFee.fee : legs.reduce((s, l) => s + l.fee, 0);
    return {
      place: place ?? null,
      customerFee: customerFee.fee,
      customerFeeSource: customerFee.source,
      legs,
      singleTrip,
      courierCount: singleTrip ? 1 : legs.length,
      nearThresholdKm: NEAR_MERCHANT_KM,
      maxDistanceKm: maxPairwiseKm(points),
      totalFee,
      cashOnDelivery: true,
      messageAr: singleTrip
        ? `مشوار واحد بمندوب واحد — رسوم التوصيل ${totalFee} جنيه تدفع كاش للمندوب عند الاستلام`
        : `مشاوير منفصلة (${legs.length}) — رسوم التوصيل ${totalFee} جنيه تدفع كاش للمندوب عند الاستلام`,
    };
  }

  /** Fix round 14 (note 31) — ONE order shape for every order response.
   *  `total` is merchant money ONLY (what the customer pays ONLINE to
   *  the merchant); the delivery fee is NEVER inside it. `cashOnDeliveryFee`
   *  is the cash the customer hands the courier on delivery, and
   *  `cashOnDeliveryMessageAr` says exactly that in Arabic so the
   *  checkout can show «ادفع للمندوب كذا عند الاستلام» without guessing. */
  private presentOrder(o: Order) {
    const fee = Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0);
    return {
      ...o,
      subtotal: Number(o.subtotal),
      deliveryFee: Number(o.deliveryFee),
      cashOnDeliveryFee: fee,
      total: Number(o.total),
      onlinePayableTotal: Number(o.total),
      cashOnDeliveryMessageAr: fee > 0
        ? `ادفع للمندوب ${fee} جنيه عند الاستلام`
        : null,
    };
  }

  // ---------------- ORDERS ----------------
  async createOrder(user: AuthedUser, dto: CreateOrderDto) {
    const vendor = await this.vendors.findOne({ where: { id: dto.vendorId } });
    if (!vendor) throw new NotFoundException('Vendor not found');
    if (vendor.status === 'suspended') throw new BadRequestException('Vendor is suspended');
    /** Fix round 10 follow-up (2026-11-29) — Rx prescription order:
     *  empty items + no paymentMethod yet (pharmacist prices it later).
     *  A normal order (items present) without a paymentMethod is still
     *  a 400 — the method is what the prepaid gate and the vendor's
     *  payment confirmation run on. */
    const isRx = !dto.items || dto.items.length === 0;
    if (!isRx && !dto.paymentMethod) {
      throw new BadRequestException('paymentMethod is required for orders with items');
    }
    if (dto.paymentMethod) assertSupportedMethod(dto.paymentMethod);
    const isDirect = !!dto.paymentMethod && DIRECT_PAYMENT_METHODS.includes(dto.paymentMethod);
    const detail = isDirect ? paymentDetailForMethod(dto.paymentMethod!, vendor.paymentDetails) : null;
    if (isDirect && !detail) {
      throw new BadRequestException('Vendor does not offer this payment method');
    }
    let address: Address | null = null;
    if (dto.addressId) {
      address = await this.addresses.findOne({ where: { id: dto.addressId, userId: user.id } });
      if (!address) throw new NotFoundException('Address not found');
    }
    const deliveryFee = dto.deliveryType === 'pickup' ? 0
      : await this.deliveryFeeFor(dto.place ?? address?.area);
    // Fix round 14 (note 27): a LATER order joining a group that is
    // already FAR pays its own merchant-area leg fee from creation (the
    // quote the customer saw). A NEAR group keeps the customer-area fee
    // (it drops to 0 at confirm when it joins the one shared job).
    let groupLegFee: number | null = null;
    if (dto.deliveryGroupId?.trim() && dto.deliveryType !== 'pickup') {
      const sibs = await this.orders.find({
        where: { deliveryGroupId: dto.deliveryGroupId.trim(), userId: user.id },
      });
      const activeSibs = sibs.filter((s) => s.status !== 'cancelled');
      if (activeSibs.length) {
        const sibVendors = await this.vendors.find({
          where: [...new Set(activeSibs.map((s) => s.vendorId))].map((id) => ({ id })),
        });
        const points = [...sibVendors.map((v) => this.vendorPoint(v)), this.vendorPoint(vendor)];
        if (!allMerchantsNear(points)) {
          groupLegFee = (await this.deliveryFeeForPlace(
            vendor.area ?? vendor.city ?? dto.place ?? address?.area,
          )).fee;
        }
      }
    }
    const finalDeliveryFee = groupLegFee ?? deliveryFee;

    const order = await this.ds.transaction(async (tx) => {
      let subtotal = 0;
      const items: OrderItem[] = [];
      for (const it of dto.items) {
        const p = await tx.findOne(Product, { where: { id: it.productId, vendorId: vendor.id } });
        if (!p) throw new NotFoundException(`Product ${it.productId} not found for this vendor`);
        if (p.stock < it.quantity) throw new BadRequestException(`Not enough stock for ${p.nameAr}`);
        p.stock -= it.quantity;
        await tx.save(p);
        const total = Number(p.price) * it.quantity;
        subtotal += total;
        items.push(tx.create(OrderItem, {
          productId: p.id, nameSnapshot: p.nameAr,
          priceSnapshot: Number(p.price), quantity: it.quantity, total,
        }));
      }
      const o = tx.create(Order, {
        orderNumber: orderNumber('DN'),
        userId: user.id, vendorId: vendor.id,
        addressId: address?.id,
        deliveryType: dto.deliveryType ?? 'delivery',
        paymentMethod: dto.paymentMethod ?? null,
        // Rx orders wait on the pharmacist to price the prescription
        // first, so they sit in awaiting_payment_confirmation like a
        // direct-payment order — never 'new'/'pending_cod', no method
        // was chosen yet.
        status: isDirect || isRx ? 'awaiting_payment_confirmation' : 'new',
        paymentStatus: isDirect || isRx ? 'awaiting_payment_confirmation' : 'pending_cod',
        vendorPaymentDetail: detail,
        subtotal, deliveryFee: finalDeliveryFee,
        // Fix round 14 (note 31): the delivery fee is CASH on delivery
        // — it is NEVER inside `total`. `total` is merchant money ONLY
        // (what the customer transfers online); `cashOnDeliveryFee` is
        // the cash handed to the courier on delivery (0 for pickup).
        cashOnDeliveryFee: finalDeliveryFee,
        total: subtotal,
        deliveryGroupId: dto.deliveryGroupId?.trim() ? dto.deliveryGroupId.trim() : null,
        notes: dto.notes, place: dto.place ?? address?.area,
        items,
      });
      await tx.save(o);
      await tx.save(tx.create(OrderStatusHistory, {
        orderId: o.id, status: o.status, changedBy: user.id,
        note: isRx ? 'Rx order created — pharmacist prices the prescription'
          : isDirect ? 'Order created — awaiting vendor payment confirmation' : 'Order created (cash on delivery)',
      }));
      return o;
    });

    await this.notify(vendor.ownerId, 'order', 'طلب جديد', `طلب جديد ${order.orderNumber} بقيمة ${order.total} جنيه`, { orderId: order.id });
    return this.getOrder(order.id, user);
  }

  /** Only the vendor detail for the CHOSEN method is ever exposed, and only
   *  to: the ordering customer, the vendor owner, or an admin. */
  async getOrder(id: string, user?: AuthedUser) {
    // Fix round 10 (W20-B2): a non-UUID id used to reach Postgres as a
    // uuid cast and explode into a 500 — GET /orders/mine was swallowed
    // by the :id route below and 500'd for every customer. Unknown ids
    // are a 404, never a 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('Order not found');
    const o = await this.orders.findOne({ where: { id }, relations: { items: true, history: true } });
    if (!o) throw new NotFoundException('Order not found');
    // Employees on duty (JWT carries employeeId) may open ANY order
    // read-only — the ops center's «فتح الطلب» needs it, and the local
    // mirrors only hold the signed-in user's own orders (fix round 2,
    // 2026-11-28). The controller guard still requires 'orders.view'.
    if (user && user.role !== 'admin' && user.id !== o.userId && !user.employeeId) {
      const v = await this.vendors.findOne({ where: { id: o.vendorId } });
      if (!v || v.ownerId !== user.id) throw new ForbiddenException('Not your order');
    }
    return this.presentOrder(o);
  }

  async listOrders(user: AuthedUser) {
    if (user.role === 'admin') {
      const all = await this.orders.find({ relations: { items: true }, order: { createdAt: 'DESC' } });
      return all.map((o) => this.presentOrder(o));
    }
    if (user.role === 'vendor') {
      const mine = await this.vendors.find({ where: { ownerId: user.id } });
      const ids = mine.map((v) => v.id);
      // Fix round 10 — roles are NOT exclusive (see common.ts): a
      // vendor is also a customer, so his own customer orders ride
      // along with his businesses' orders. Without this a vendor with
      // no (or no approved) businesses saw [] here even with his own
      // orders in the table — and the E2E seed customer, promoted to
      // vendor by the suite's own join test, lost his order list on
      // every second run against the same DB.
      const where: Record<string, unknown>[] = [
        ...ids.map((id) => ({ vendorId: id })),
        { userId: user.id },
      ];
      const rows = await this.orders.find({ where, relations: { items: true }, order: { createdAt: 'DESC' } });
      return rows.map((o) => this.presentOrder(o));
    }
    const rows = await this.orders.find({ where: { userId: user.id }, relations: { items: true }, order: { createdAt: 'DESC' } });
    return rows.map((o) => this.presentOrder(o));
  }

  /** Fix round 10 (W20-B2) — GET /orders/mine: the caller's OWN
   *  orders as a customer, for EVERY role (a vendor's business
   *  orders are not "mine" — they are his businesses'; listOrders
   *  above is the business view). */
  async listMyOrders(user: AuthedUser) {
    const rows = await this.orders.find({ where: { userId: user.id }, relations: { items: true }, order: { createdAt: 'DESC' } });
    return rows.map((o) => this.presentOrder(o));
  }

  /** Vendor confirms he RECEIVED the customer's direct transfer.
   *  Idempotency (friend prompt §22 rule 3): the same idempotencyKey can
   *  never confirm twice — a replay returns the same order instead of
   *  creating a second delivery task. A key already used for a DIFFERENT
   *  order is rejected with 409. */
  async confirmPayment(orderId: string, user: AuthedUser, idempotencyKey?: string) {
    if (idempotencyKey) {
      const prior = await this.idem.findOne({ where: { kind: 'payment_confirmation', idempotencyKey } });
      if (prior) {
        if (prior.orderId !== orderId) throw new ConflictException('Idempotency key already used for another order');
        return this.getOrder(orderId, user); // replay: same result, no side effects
      }
    }
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('Order not found');
    const v = await this.vendors.findOne({ where: { id: o.vendorId } });
    if (!v || (v.ownerId !== user.id && user.role !== 'admin')) {
      throw new ForbiddenException('Only the vendor can confirm receipt');
    }
    if (o.status !== 'awaiting_payment_confirmation') {
      throw new BadRequestException(`Order is ${o.status}, not awaiting payment confirmation`);
    }
    o.status = 'confirmed'; o.paymentStatus = 'paid';
    // Fix round 8 (D3/N8) — stamp the payment date for /payments/mine.
    if (!o.paidAt) o.paidAt = new Date();
    await this.orders.save(o);
    if (idempotencyKey) {
      try {
        await this.idem.save(this.idem.create({
          kind: 'payment_confirmation', orderId: o.id, idempotencyKey,
          actorId: user.id, amount: Number(o.total),
        }));
      } catch (e) {
        // Race: another request already recorded this key — treat as replay.
        if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
          return this.getOrder(orderId, user);
        }
        throw e;
      }
    }
    await this.orders.manager.save(OrderStatusHistory, {
      orderId: o.id, status: 'confirmed', changedBy: user.id, note: 'Vendor confirmed payment receipt',
    });
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'order.payment_confirmed', resourceType: 'order',
      resourceId: o.id, details: { orderNumber: o.orderNumber, amount: Number(o.total) },
    }));
    // Paid order goes straight to the vendor + courier pool — NO admin review.
    // Fix round 14: a NEAR multi-merchant group joins ONE job (one
    // courier, one cash fee) instead of spawning a job per merchant.
    await this.createDeliveryForOrder(o, v);
    await this.notify(o.userId, 'payment', 'تم تأكيد الدفع', `صاحب النشاط أكد استلام دفعة الطلب ${o.orderNumber}`, { orderId: o.id });
    const fresh = await this.orders.findOne({ where: { id: o.id } });
    return this.presentOrder(fresh ?? o);
  }

  async setOrderStatus(orderId: string, user: AuthedUser, status: string) {
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('Order not found');
    const v = await this.vendors.findOne({ where: { id: o.vendorId } });
    if (!v || (v.ownerId !== user.id && user.role !== 'admin')) {
      throw new ForbiddenException('Only the vendor can update this order');
    }
    o.status = status as Order['status'];
    await this.orders.save(o);
    await this.orders.manager.save(OrderStatusHistory, { orderId: o.id, status, changedBy: user.id });
    // D5: the vendor marking the order delivered also completes the
    // delivery task and frees the courier — this path used to leave the
    // courier 'busy' forever (only the courier's own status endpoint
    // cleared the flag). Fix round 14: a group job delivers ALL its
    // orders together (one courier, one trip).
    if (status === 'delivered') {
      const d = await this.findDeliveryForOrder(o);
      if (d && d.status !== 'delivered' && d.status !== 'cancelled') {
        d.status = 'delivered';
        d.deliveredAt = new Date();
        await this.deliveries.save(d);
      }
      if (d) {
        const ids = d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId];
        const groupOrders = await this.orders.find({ where: ids.map((id) => ({ id })) });
        for (const go of groupOrders) {
          if (go.status !== 'delivered') {
            go.status = 'delivered';
            await this.orders.save(go);
          }
        }
      }
      if (d?.courierId) await this.freeCourierIfIdle(d.courierId);
    }
    // COD orders have no payment-confirmation step, so no delivery exists
    // yet: the vendor accepting the order (confirmed/preparing) is what
    // puts it into the courier pool — exactly once, never duplicated.
    // Fix round 14: a NEAR group joins the one shared job.
    if ((status === 'confirmed' || status === 'preparing') && o.paymentStatus === 'pending_cod') {
      const existing = await this.findDeliveryForOrder(o);
      if (!existing) await this.createDeliveryForOrder(o, v);
    }
    const fresh = await this.orders.findOne({ where: { id: o.id } });
    return this.presentOrder(fresh ?? o);
  }

  async cancelOrder(orderId: string, user: AuthedUser, reason?: string) {
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('Order not found');
    const v = await this.vendors.findOne({ where: { id: o.vendorId } });
    const allowed = user.role === 'admin' || user.id === o.userId || (v && v.ownerId === user.id);
    if (!allowed) throw new ForbiddenException('Cannot cancel this order');
    if (['delivered', 'cancelled'].includes(o.status)) throw new BadRequestException(`Order already ${o.status}`);
    o.status = 'cancelled';
    o.cancelReason = reason ?? undefined;
    o.cancelledAt = new Date();
    await this.orders.save(o);
    // D5: cancelling frees the courier and returns the delivery to the
    // pool (cancelled) — a cancelled order used to leave the courier
    // 'busy' with a dangling active delivery. Fix round 14: a member
    // leaving a NEAR group detaches from the shared job — the job
    // survives for the remaining members (and the single cash fee moves
    // to the next member when the carrier leaves).
    const d = await this.findDeliveryForOrder(o);
    if (d && ['pending', 'accepted', 'picked_up', 'on_way'].includes(d.status)) {
      await this.detachFromGroupDelivery(d, o.id);
    }
    await this.orders.manager.save(OrderStatusHistory, {
      orderId: o.id, status: 'cancelled', changedBy: user.id, note: reason ?? 'Order cancelled',
    });
    const fresh = await this.orders.findOne({ where: { id: o.id } });
    return this.presentOrder(fresh ?? o);
  }

  /** Owner hard-delete of an order (fix round 3, 2026-11-28, F6 — the
   *  owner can delete ANYTHING, even a confirmed purchase). One
   *  transaction: order items + status history + delivery task +
   *  payment-confirmation records go with it; reserved stock is
   *  returned; a courier on the delivery is freed if idle. Audit-log
   *  entries are NEVER deleted (they are the owner's permanent record).
   *  Notifications are left alone (historical inbox). */
  async deleteOrder(orderId: string, user: AuthedUser) {
    await this.assertOwner(user);
    const o = await this.orders.findOne({ where: { id: orderId }, relations: { items: true } });
    if (!o) throw new NotFoundException('Order not found');
    const orderNumber = o.orderNumber;
    const vendorId = o.vendorId;
    let courierId: string | null = null;
    await this.ds.transaction(async (tx) => {
      const items = await tx.find(OrderItem, { where: { orderId } });
      for (const it of items) {
        const p = await tx.findOne(Product, { where: { id: it.productId } });
        if (p) { p.stock += it.quantity; await tx.save(p); }
      }
      const d = await tx.findOne(Delivery, { where: { orderId } });
      if (d) {
        // Fix round 14: a NEAR group shares ONE job — deleting one member
        // must not delete the job the other members still ride on.
        const members = (d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId])
          .filter((id) => id !== orderId);
        if (members.length) {
          d.groupOrderIds = members;
          d.orderId = members[0];
          await tx.save(d);
        } else {
          courierId = d?.courierId ?? null;
          await tx.delete(Delivery, { orderId });
        }
      } else if (o.deliveryGroupId) {
        // Non-anchor member: the job is anchored at a sibling order.
        const sibs = await tx.find(Order, { where: { deliveryGroupId: o.deliveryGroupId } });
        const sibIds = sibs.map((s) => s.id).filter((id) => id !== orderId);
        if (sibIds.length) {
          const ds = await tx.find(Delivery, { where: sibIds.map((id) => ({ orderId: id })) });
          const gd = ds.find((x) => (x.groupOrderIds ?? []).includes(orderId));
          if (gd) {
            gd.groupOrderIds = (gd.groupOrderIds ?? []).filter((id) => id !== orderId);
            await tx.save(gd);
          }
        }
      }
      await tx.delete(OrderItem, { orderId });
      await tx.delete(OrderStatusHistory, { orderId });
      await tx.delete(PaymentConfirmation, { orderId });
      await tx.delete(Order, { id: orderId });
    });
    // After commit (the delivery row is gone): free the courier if idle.
    // Must run outside the transaction — inside it the delivery row is
    // still visible to the non-transactional repository.
    if (courierId) await this.freeCourierIfIdle(courierId);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'order.deleted', resourceType: 'order',
      resourceId: orderId, details: { orderNumber, vendorId },
    }));
    return { deleted: true, orderId, orderNumber };
  }

  /** Refund a paid order (admin only, `refunds.execute`).
   *  A refund is NEVER recorded before it is executed: this endpoint is the
   *  execution record itself (direct-payment refunds are manual transfers
   *  back to the customer, confirmed by the admin here). Idempotent on
   *  idempotencyKey — a replay returns the same refunded order. */
  async refundOrder(orderId: string, user: AuthedUser, amount?: number, reason?: string, idempotencyKey?: string) {
    if (idempotencyKey) {
      const prior = await this.idem.findOne({ where: { kind: 'refund', idempotencyKey } });
      if (prior) {
        if (prior.orderId !== orderId) throw new ConflictException('Idempotency key already used for another order');
        return this.getOrder(orderId, user);
      }
    }
    const o = await this.orders.findOne({ where: { id: orderId } });
    if (!o) throw new NotFoundException('Order not found');
    if (o.paymentStatus !== 'paid') {
      throw new BadRequestException(`Order payment is ${o.paymentStatus} — only paid orders can be refunded`);
    }
    const refundAmount = amount ?? Number(o.total);
    if (refundAmount <= 0 || refundAmount > Number(o.total)) {
      throw new BadRequestException('Refund amount must be > 0 and <= order total');
    }
    o.paymentStatus = 'refunded';
    o.refundAmount = refundAmount;
    o.refundReason = reason ?? undefined;
    o.refundedAt = new Date();
    if (!['delivered'].includes(o.status)) {
      o.status = 'cancelled';
      o.cancelReason = reason ?? 'Refunded';
      o.cancelledAt = new Date();
    }
    await this.orders.save(o);
    if (idempotencyKey) {
      try {
        await this.idem.save(this.idem.create({
          kind: 'refund', orderId: o.id, idempotencyKey, actorId: user.id, amount: refundAmount,
        }));
      } catch (e) {
        if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
          return this.getOrder(orderId, user);
        }
        throw e;
      }
    }
    await this.orders.manager.save(OrderStatusHistory, {
      orderId: o.id, status: o.status, changedBy: user.id,
      note: `Refunded ${refundAmount} EGP${reason ? ` — ${reason}` : ''}`,
    });
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'order.refunded', resourceType: 'order',
      resourceId: o.id, details: { amount: refundAmount, reason: reason ?? null },
    }));
    return this.presentOrder(o);
  }

  // ---------------- RESOURCES & BOOKINGS ----------------
  async createResource(vendorId: string, user: AuthedUser, dto: CreateResourceDto) {
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('Vendor not found');
    if (v.ownerId !== user.id && user.role !== 'admin') throw new ForbiddenException('Not your vendor');
    const { dayPricePerUnit, ...rest } = dto as CreateResourceDto & { dayPricePerUnit?: number };
    // dayPricePerUnit is an alias for pricePerUnit (the day rate) — the
    // resource stores ONE day price, never two.
    const pricePerUnit = dayPricePerUnit ?? dto.pricePerUnit;
    return this.resources.save(this.resources.create({ ...rest, pricePerUnit, vendorId }));
  }
  /** Owner (or the vendor himself) updates a resource — price, day/night
   *  rates, hours, active flag. This is how a wrong live price (e.g. the
   *  field's 200 vs the 150 daytime product) is corrected without a
   *  re-seed: the resource price is the single source of truth for the
   *  booking charge. */
  async updateResource(id: string, user: AuthedUser, dto: Partial<CreateResourceDto> & { isActive?: boolean; nightPricePerUnit?: number | null; nightFromHour?: number | null; dayPricePerUnit?: number | null }) {
    const r = await this.resources.findOne({ where: { id } });
    if (!r) throw new NotFoundException('Resource not found');
    const v = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (!v || (v.ownerId !== user.id && user.role !== 'admin')) throw new ForbiddenException('Not your resource');
    if (dto.pricePerUnit !== undefined && dto.pricePerUnit < 0) throw new BadRequestException('Price must be >= 0');
    if (dto.dayPricePerUnit !== undefined && dto.dayPricePerUnit !== null && dto.dayPricePerUnit < 0) {
      throw new BadRequestException('Day price must be >= 0');
    }
    if (dto.nightPricePerUnit !== undefined && dto.nightPricePerUnit !== null && dto.nightPricePerUnit < 0) {
      throw new BadRequestException('Night price must be >= 0');
    }
    // F1 root cause (live, 2026-11-28): the price-edit UI sends
    // `dayPricePerUnit` (the name the availability endpoint returns), but
    // this endpoint only persisted `pricePerUnit` — so a day price saved
    // as 150 never landed and the resource kept charging its old flat
    // 200. dayPricePerUnit is now accepted as an alias for pricePerUnit.
    const { dayPricePerUnit, ...rest } = dto;
    if (dayPricePerUnit !== undefined && dayPricePerUnit !== null) {
      (rest as Partial<CreateResourceDto>).pricePerUnit = dayPricePerUnit;
    }
    Object.assign(r, rest);
    return this.resources.save(r);
  }
  listResources(vendorId?: string, type?: string) {
    // Fix round 8 — deterministic order (createdAt ASC): the E2E suite
    // takes resources[0] by type and the doctor[0] MUST be the kids
    // clinic (150 / 09:00–17:00, created first). Without an order the
    // DB may return any doctor resource first.
    return this.resources.find({
      where: { ...(vendorId ? { vendorId } : {}), ...(type ? { type } : {}) },
      order: { createdAt: 'ASC' },
    });
  }
  async getResource(id: string) {
    const r = await this.resources.findOne({ where: { id } });
    if (!r) throw new NotFoundException('Resource not found');
    return r;
  }
  /** Public slot info — the slot length is the resource's canonical
   *  slotMinutes (doctor: 60 min since fix round 10 — the UI books
   *  doctor slots by the hour, e.g. 21:00–22:00, and a booking for a
   *  slot labelled by the hour records exactly slotMinutes; D8d/D-DOC-1).
   *  Field day/night prices are exposed here too so the listing and
   *  the booking charge agree. */
  async availability(resourceId: string, date: string) {
    // Fix round 6, I3 — a missing/malformed date used to query with
    // `date: undefined` (TypeORM drops it, so the booked list silently
    // covered ALL dates) instead of failing. The widget always sends a
    // date; a bad one is a 400 with a clear message, never a wrong list.
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
      throw new BadRequestException('date query is required as YYYY-MM-DD');
    }
    const r = await this.getResource(resourceId);
    const booked = await this.bookings.find({
      where: { resourceId, date, status: In(['confirmed', 'awaiting_payment_confirmation']) },
    });
    // F1 — ONE price source: every price below comes from the resource's
    // pricePerUnit (day) / nightPricePerUnit (night) / nightFromHour, the
    // same values createBooking() charges from. priceByHour spells the
    // charge out for every hour so the booking widget never computes a
    // price from a second source (e.g. a product price).
    const priceByHour: Record<string, number> = {};
    for (let h = 0; h < 24; h++) {
      priceByHour[String(h).padStart(2, '0')] = this.unitPriceFor(r, `${String(h).padStart(2, '0')}:00`);
    }
    return {
      resourceId, date, workingHours: r.workingHours ?? null,
      slotMinutes: r.workingHours?.slotMinutes ?? 60,
      pricePerUnit: Number(r.pricePerUnit), depositAmount: Number(r.depositAmount),
      dayPricePerUnit: Number(r.pricePerUnit),
      nightPricePerUnit: r.nightPricePerUnit != null ? Number(r.nightPricePerUnit) : null,
      nightFromHour: r.nightFromHour ?? 18,
      // Fix round 6, I3 — tells the widget whether a night rate is
      // CONFIGURED at all: null nightPricePerUnit means "no night rate",
      // not "prices failed to load" (doctor/table resources have none
      // by design; the widget must not block a day booking on it).
      hasNightRate: r.nightPricePerUnit != null,
      priceByHour,
      bookedStartTimes: booked.map((b) => b.startTime),
    };
  }

  /** Price for one booking unit. THE single source of truth for the
   *  booking charge: the resource's day rate (pricePerUnit) and, when
   *  set, its night rate (nightPricePerUnit from nightFromHour, default
   *  18:00) — applied to ANY resource type that carries a night rate,
   *  not only fields. Doctor/table/hall resources have no night rate,
   *  so they always charge pricePerUnit. The booking endpoint ignores
   *  any client-supplied price (CreateBookingDto has no price field;
   *  the validation whitelist strips one if sent). */
  private unitPriceFor(r: BookableResource, startTime: string): number {
    if (r.nightPricePerUnit != null) {
      const hour = Number(String(startTime).split(':')[0]);
      if (hour >= (r.nightFromHour ?? 18)) return Number(r.nightPricePerUnit);
    }
    return Number(r.pricePerUnit);
  }

  /** Fix round 5, H7 — every booking object the API returns carries
   *  its end time in EVERY form a renderer could need, so no view can
   *  compute it from a missing field and render «NaN مساءً»:
   *  `endTime` ("HH:MM", stored on the row — it was always there),
   *  `durationMinutes` (doctor = slotMinutes, else hoursCount × 60),
   *  `slotMinutes` (the resource's canonical slot length), and
   *  `startHour`/`endHour` (numeric hours, e.g. 16 / 17 — safe to add
   *  to). The stored data was fine (endTime is computed by addMinutes
   *  at creation); what was missing was `durationMinutes`/`slotMinutes`
   *  on LIST and single reads — the frontend mirror reads
   *  `b.slotMinutes || b.durationMinutes`, got 0/undefined there, and
   *  its end-time arithmetic produced NaN. Verified by E2E on create,
   *  GET /bookings/:id and GET /bookings. */
  private presentBooking(b: Booking, r?: BookableResource | null, product?: Product | null, customerName?: string | null) {
    const slotMinutes = r?.workingHours?.slotMinutes ?? 60;
    const durationMinutes = r?.type === 'doctor' ? slotMinutes : (b.hoursCount || 1) * 60;
    // Fix round 6, I3 — HEAL: rows written before endTime was always
    // computed (or written by any path that skipped it) carry a null or
    // blank endTime, and the list rendered «—». Derive it from startTime +
    // duration whenever the stored value is missing — never a different
    // duration. endHour follows the healed value.
    const endTime = b.endTime || (b.startTime ? addMinutes(b.startTime, durationMinutes) : null);
    return {
      ...b,
      endTime,
      durationMinutes,
      slotMinutes,
      startHour: hourNum(b.startTime),
      endHour: hourNum(endTime),
      // Fix round 8 — the driving product, when one was chosen.
      productName: product?.nameAr ?? null,
      // Fix round 9 — the customer's REAL name (resolved from the user
      // record, bulk-loaded by presentBookings). The owner/vendor list
      // rendered a generic «صاحب الحجز» because no name was returned.
      customerName: customerName ?? null,
    };
  }
  private async presentBookings(list: Booking[]) {
    if (!list.length) return [];
    // Fix round 8 — service bookings have resourceId NULL; filter them
    // out of the resource batch (a {id: null} lookup is meaningless).
    const ids = [...new Set(list.map((b) => b.resourceId).filter((x): x is string => !!x))];
    const res = ids.length ? await this.resources.find({ where: ids.map((id) => ({ id })) }) : [];
    const byId = new Map(res.map((r) => [r.id, r]));
    const pids = [...new Set(list.map((b) => b.productId).filter((x): x is string => !!x))];
    const prods = pids.length ? await this.products.find({ where: pids.map((id) => ({ id })) }) : [];
    const byPid = new Map(prods.map((p) => [p.id, p]));
    // Fix round 9 — bulk-load the customers' names (one query, no N+1).
    const uids = [...new Set(list.map((b) => b.userId).filter((x): x is string => !!x))];
    const users = uids.length ? await this.users.find({ where: uids.map((id) => ({ id })) }) : [];
    const byUid = new Map(users.map((u) => [u.id, u.fullName]));
    return list.map((b) => this.presentBooking(b, b.resourceId ? byId.get(b.resourceId) ?? null : null, b.productId ? byPid.get(b.productId) ?? null : null, byUid.get(b.userId) ?? null));
  }
  /** Single-booking presenter (fix round 8): the list path batch-loads
   *  products, but the single reads (get / mark-paid / confirm / cancel)
   *  called presentBooking(b, r) with no product — so a booking created
   *  WITH a productId read back productName: null. Every single read
   *  goes through here. */
  private async presentBookingLoaded(b: Booking) {
    const r = b.resourceId ? await this.resources.findOne({ where: { id: b.resourceId } }) : null;
    const product = b.productId ? await this.products.findOne({ where: { id: b.productId } }) : null;
    // Fix round 9 — the single-read path carries the customer name too.
    const customer = await this.users.findOne({ where: { id: b.userId } });
    return this.presentBooking(b, r, product ?? null, customer?.fullName ?? null);
  }

  async createBooking(user: AuthedUser, dto: CreateBookingDto) {
    const r = await this.getResource(dto.resourceId);
    if (!r.isActive) throw new BadRequestException('Resource is not active');
    assertSupportedMethod(dto.paymentMethod);
    if (dto.paymentMethod === 'cash_on_delivery' || dto.paymentMethod === 'cash_on_site') {
      throw new BadRequestException('Bookings are prepaid only — choose a direct payment method');
    }
    const vendor = await this.vendors.findOne({ where: { id: r.vendorId } });
    if (!vendor) throw new NotFoundException('Vendor not found');
    const detail = paymentDetailForMethod(dto.paymentMethod, vendor.paymentDetails);
    if (!detail) throw new BadRequestException('Vendor does not offer this payment method');

    // Fix round 8 — optional productId: the product must belong to the
    // resource's vendor, and when present the price comes from it (the
    // per-service price for home services, the field-hour product for
    // fields). Table bookings keep their deposit rule (the total IS the
    // deposit) even with a product attached.
    let product: Product | null = null;
    if (dto.productId) {
      product = await this.products.findOne({ where: { id: dto.productId } });
      if (!product || product.vendorId !== r.vendorId) {
        throw new BadRequestException('Product not found for this vendor');
      }
    }

    const hours = dto.hoursCount ?? 1;
    const slotMins = r.workingHours?.slotMinutes ?? 60;
    const durationMins = r.type === 'doctor' ? slotMins : hours * 60;
    const endTime = addMinutes(dto.startTime, durationMins);
    if (r.workingHours) {
      if (dto.startTime < r.workingHours.from || endTime > r.workingHours.to) {
        throw new BadRequestException(`Outside working hours ${r.workingHours.from}–${r.workingHours.to}`);
      }
    }
    const unitPrice = product ? Number(product.price) : this.unitPriceFor(r, dto.startTime);
    const totalPrice = r.type === 'table'
      ? Number(r.depositAmount)
      : unitPrice * (r.type === 'doctor' ? 1 : hours);

    try {
      const created = await this.ds.transaction(async (tx) => {
        const clash = await tx.findOne(Booking, {
          where: [
            { resourceId: r.id, date: dto.date, startTime: dto.startTime, status: 'confirmed' },
            { resourceId: r.id, date: dto.date, startTime: dto.startTime, status: 'awaiting_payment_confirmation' },
          ],
        });
        if (clash) throw new ConflictException('This time slot is already booked');
        const b = tx.create(Booking, {
          bookingNumber: orderNumber('BK'),
          userId: user.id, resourceId: r.id,
          productId: product?.id ?? null,
          date: dto.date, startTime: dto.startTime, endTime,
          hoursCount: hours, totalPrice,
          depositPaid: r.type === 'table' ? Number(r.depositAmount) : 0,
          status: 'awaiting_payment_confirmation',
          paymentMethod: dto.paymentMethod,
          paymentStatus: 'awaiting_payment_confirmation',
          vendorPaymentDetail: detail,
        });
        await tx.save(b);
        return b;
      });
      // D8d: the recorded booking states its exact duration (doctor =
      // slotMinutes; field/table = hours*60) so the label and the record
      // can never disagree silently. H7: the create response carries
      // the same enriched end-time fields as every read.
      return { ...this.presentBooking(created, r, product), unitPrice };
    } catch (e) {
      if (e instanceof QueryFailedError && (e as QueryFailedError & { code?: string }).code === '23505') {
        throw new ConflictException('This time slot is already booked (DB constraint)');
      }
      throw e;
    }
  }

  /** Fix round 8 (service bookings) — POST /bookings/service. A priced
   *  service booked directly from a vendor's service product: the
   *  frontend's createSvcBooking was LOCAL-ONLY (no server endpoint at
   *  all — confirms went through a ticket to the vendor as a stopgap).
   *  This is a REAL Booking row (resourceId NULL, vendorId + productId
   *  set), so the existing prepaid flow applies unchanged: paymentStatus
   *  starts 'awaiting_payment_confirmation', the customer declares the
   *  transfer via POST /bookings/:id/mark-paid, the vendor confirms
   *  receipt via POST /bookings/:id/confirm-payment — and the row is
   *  visible in the customer's GET /bookings, the vendor's GET /bookings
   *  (vendorId path), GET /my-orders and GET /payments/mine. One hour
   *  per service (startTime + 60 min); no slot-conflict check — a
   *  service vendor takes several jobs a day and the product, not a
   *  room, is the scarce item. The studio meeting-appointment stays a
   *  ticket (no priced endpoint); the hall already has its priced
   *  resource. */
  async createServiceBooking(user: AuthedUser, dto: CreateServiceBookingDto) {
    const vendor = await this.vendors.findOne({ where: { id: dto.vendorId } });
    if (!vendor) throw new NotFoundException('Vendor not found');
    if (vendor.status === 'suspended') throw new BadRequestException('Vendor is suspended');
    if (!dto.productId) throw new BadRequestException('productId is required for a service booking');
    const product = await this.products.findOne({ where: { id: dto.productId } });
    if (!product || product.vendorId !== vendor.id) {
      throw new BadRequestException('Product not found for this vendor');
    }
    assertSupportedMethod(dto.paymentMethod);
    if (dto.paymentMethod === 'cash_on_delivery' || dto.paymentMethod === 'cash_on_site') {
      throw new BadRequestException('Bookings are prepaid only — choose a direct payment method');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dto.date) || Number.isNaN(Date.parse(dto.date))) {
      throw new BadRequestException('date is required as YYYY-MM-DD');
    }
    const startTime = SERVICE_TIME_SLOTS[dto.timeSlot]
      ?? (/^([01]\d|2[0-3]):[0-5]\d$/.test(dto.timeSlot) ? dto.timeSlot : null);
    if (!startTime) {
      throw new BadRequestException('timeSlot must be morning, afternoon, evening or HH:MM');
    }
    const detail = paymentDetailForMethod(dto.paymentMethod, vendor.paymentDetails);
    if (!detail) throw new BadRequestException('Vendor does not offer this payment method');
    const endTime = addMinutes(startTime, 60);
    const created = await this.bookings.save(this.bookings.create({
      bookingNumber: orderNumber('BK'),
      userId: user.id, resourceId: null, vendorId: vendor.id,
      productId: product.id, date: dto.date, startTime, endTime,
      hoursCount: 1, totalPrice: Number(product.price), depositPaid: 0,
      status: 'awaiting_payment_confirmation',
      paymentMethod: dto.paymentMethod,
      paymentStatus: 'awaiting_payment_confirmation',
      vendorPaymentDetail: detail,
      notes: dto.notes,
    }));
    return {
      ...this.presentBooking(created, null, product),
      unitPrice: Number(product.price),
      vendorName: vendor.nameAr,
      timeSlot: dto.timeSlot,
    };
  }

  async listBookings(user: AuthedUser) {
    if (user.role === 'admin') {
      return this.presentBookings(await this.bookings.find({ order: { createdAt: 'DESC' } }));
    }
    if (user.role === 'vendor') {
      const mine = await this.vendors.find({ where: { ownerId: user.id } });
      const vIds = mine.map((v) => v.id);
      const res = await this.resources.find({ where: vIds.map((id) => ({ vendorId: id })) });
      const ids = res.map((r) => r.id);
      // Fix round 8 — service bookings have no resource: the vendor sees
      // them through the booking's vendorId (his own businesses), not
      // through a resource id.
      // Fix round 10 — roles are NOT exclusive: the vendor's OWN
      // customer bookings ride along too (same reason as listOrders).
      const where: Record<string, unknown>[] = [
        ...ids.map((id) => ({ resourceId: id })),
        ...vIds.map((id) => ({ vendorId: id })),
        { userId: user.id },
      ];
      return this.presentBookings(await this.bookings.find({ where, order: { createdAt: 'DESC' } }));
    }
    return this.presentBookings(await this.bookings.find({ where: { userId: user.id }, order: { createdAt: 'DESC' } }));
  }

  /** Fix round 10 (W20-B2) — GET /bookings/mine: the caller's OWN
   *  bookings as a customer, for EVERY role. */
  async listMyBookings(user: AuthedUser) {
    return this.presentBookings(await this.bookings.find({ where: { userId: user.id }, order: { createdAt: 'DESC' } }));
  }

  /** Fix round 8 (D3/N8) — the customer's «مدفوعاتي» tab reads THIS.
   *  Payment operations derived from the customer's own PAID bookings
   *  (amount, method, vendor, date, booking code) + PAID orders. A
   *  booking counts once its paymentStatus is 'paid' (customer declared
   *  the transfer via mark-paid, or the vendor confirmed receipt); the
   *  date is paidAt (stamped by those endpoints), falling back to
   *  updatedAt for rows paid before round 8 added the column. An order
   *  counts once its paymentStatus is 'paid' (vendor confirm-payment).
   *  Refunded rows are excluded (paymentStatus 'refunded'). Sorted
   *  newest first. */
  async listMyPayments(user: AuthedUser) {
    const [bookings, orders] = await Promise.all([
      this.bookings.find({ where: { userId: user.id, paymentStatus: 'paid' }, order: { createdAt: 'DESC' } }),
      this.orders.find({ where: { userId: user.id, paymentStatus: 'paid' }, order: { createdAt: 'DESC' } }),
    ]);
    // Fix round 8 — service bookings have resourceId NULL: filter them
    // out of the resource batch and resolve their vendor/title from the
    // booking's own vendorId / product instead.
    const resIds = [...new Set(bookings.map((b) => b.resourceId).filter((x): x is string => !!x))];
    const resources = resIds.length
      ? await this.resources.find({ where: resIds.map((id) => ({ id })) })
      : [];
    const resById = new Map(resources.map((r) => [r.id, r]));
    const pIds = [...new Set(bookings.map((b) => b.productId).filter((x): x is string => !!x))];
    const prodRows = pIds.length ? await this.products.find({ where: pIds.map((id) => ({ id })) }) : [];
    const prodById = new Map(prodRows.map((p) => [p.id, p]));
    const vIds = [...new Set([
      ...orders.map((o) => o.vendorId),
      ...resources.map((r) => r.vendorId),
      ...bookings.map((b) => b.vendorId).filter((x): x is string => !!x),
    ])];
    const vendorRows = vIds.length ? await this.vendors.find({ where: vIds.map((id) => ({ id })) }) : [];
    const vById = new Map(vendorRows.map((v) => [v.id, v]));
    const rows: Record<string, unknown>[] = [];
    for (const b of bookings) {
      const r = b.resourceId ? resById.get(b.resourceId) : undefined;
      const p = b.productId ? prodById.get(b.productId) : undefined;
      const vId = b.vendorId ?? r?.vendorId ?? null;
      const v = vId ? vById.get(vId) : undefined;
      rows.push({
        kind: 'booking', id: b.id, code: b.bookingNumber,
        title: r?.nameAr ?? p?.nameAr ?? 'حجز',
        amount: Number(b.totalPrice), method: b.paymentMethod,
        vendorId: vId, vendorName: v?.nameAr ?? null,
        date: (b.paidAt ?? b.updatedAt)?.toISOString?.() ?? b.updatedAt,
        paidAt: b.paidAt ?? null,
      });
    }
    for (const o of orders) {
      const v = vById.get(o.vendorId);
      const cashFee = Number(o.cashOnDeliveryFee ?? o.deliveryFee ?? 0);
      rows.push({
        kind: 'order', id: o.id, code: o.orderNumber,
        title: `طلب ${o.orderNumber}`,
        // Fix round 14: `amount` is the merchant money paid online
        // (total excludes the delivery fee); the fee is cash on
        // delivery and never appears in the online amount.
        amount: Number(o.total), method: o.paymentMethod,
        deliveryFee: Number(o.deliveryFee), cashOnDeliveryFee: cashFee,
        cashOnDeliveryMessageAr: cashFee > 0
          ? `ادفع للمندوب ${cashFee} جنيه عند الاستلام`
          : null,
        vendorId: o.vendorId, vendorName: v?.nameAr ?? null,
        date: (o.paidAt ?? o.updatedAt)?.toISOString?.() ?? o.updatedAt,
        paidAt: o.paidAt ?? null,
      });
    }
    rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return rows;
  }

  /** Single booking read — same scoping as listBookings, plus employees
   *  on duty (JWT carries employeeId) may open ANY booking read-only,
   *  mirroring getOrder (fix round 2, 2026-11-28: the ops center's
   *  «فتح الحجز» failed on the local mirrors). */
  async getBooking(id: string, user: AuthedUser) {
    // Fix round 10 (W20-B2): same UUID guard as getOrder — GET
    // /bookings/mine was swallowed by the :id route and 500'd on the
    // uuid cast for every customer.
    if (!UUID_RE.test(id)) throw new NotFoundException('Booking not found');
    const b = await this.bookings.findOne({ where: { id } });
    if (!b) throw new NotFoundException('Booking not found');
    if (user.role === 'admin' || user.employeeId) return this.presentBookingLoaded(b);
    // Fix round 10 — roles are NOT exclusive: the booking's owner may
    // read his own booking whatever his current role is (a customer
    // promoted to vendor must not lose his own bookings — same as
    // getOrder above, which already allowed the owner for every role).
    if (b.userId === user.id) return this.presentBookingLoaded(b);
    if (user.role === 'vendor') {
      const mine = await this.vendors.find({ where: { ownerId: user.id } });
      const res = await this.resources.find({ where: mine.map((v) => ({ vendorId: v.id })) });
      // Fix round 8 — a service booking has no resource: the vendor owns
      // it through the booking's vendorId.
      if (res.some((x) => x.id === b.resourceId) || mine.some((v) => v.id === b.vendorId)) {
        return this.presentBookingLoaded(b);
      }
      throw new ForbiddenException('Not your booking');
    }
    if (b.userId !== user.id) throw new ForbiddenException('Not your booking');
    return this.presentBookingLoaded(b);
  }

  /** Fix round 8 (service bookings) — the booked vendor of ANY booking:
   *  the row's vendorId when set (service bookings), else the resource's
   *  vendor (resource bookings). Null when neither resolves. */
  private async vendorIdForBooking(b: Booking): Promise<string | null> {
    if (b.vendorId) return b.vendorId;
    if (!b.resourceId) return null;
    const r = await this.resources.findOne({ where: { id: b.resourceId } });
    return r?.vendorId ?? null;
  }

  /** Fix round 7, N8 — the CUSTOMER declares the direct transfer is
   *  done ("أكدت التحويل"). Bookings are prepaid-only and there is no
   *  payment gateway: the customer transfers the money himself to the
   *  vendor's wallet/bank/InstaPay details shown after booking, and
   *  until now he had NO way to record that — the booking stayed
   *  `paymentStatus: 'awaiting_payment_confirmation'` (receipt: «غير
   *  مدفوع — ادفع من حجوزاتي») until the vendor confirmed receipt,
   *  even though the confirm dialog had just told him the booking is
   *  prepaid-only. This endpoint closes that gap:
   *  - caller must own the booking (or be the owner/admin);
   *  - only from `awaiting_payment_confirmation` (cancelled/confirmed
   *    bookings are 400; already-paid returns the booking as-is, so a
   *    double tap is harmless);
   *  - sets `paymentStatus = 'paid'` (money SENT by the customer) and
   *    leaves `status = 'awaiting_payment_confirmation'` — the slot is
   *    still only CONFIRMED when the vendor confirms receipt via the
   *    existing POST /bookings/:id/confirm-payment (which sets
   *    status='confirmed' and keeps paymentStatus='paid').
   *  The receipt reads `paymentStatus`, so after this call it reads
   *  «مدفوع» and agrees with the dialog. */
  async markBookingPaid(bookingId: string, user: AuthedUser) {
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('Booking not found');
    if (b.userId !== user.id && user.role !== 'admin') {
      throw new ForbiddenException('Only the booking owner can mark it paid');
    }
    const vendorId = await this.vendorIdForBooking(b);
    if (b.paymentStatus === 'paid') return this.presentBookingLoaded(b);
    if (b.status === 'cancelled') throw new BadRequestException('Booking is cancelled');
    if (b.status !== 'awaiting_payment_confirmation') {
      throw new BadRequestException(`Booking is ${b.status}`);
    }
    b.paymentStatus = 'paid';
    // Fix round 8 (D3/N8) — stamp WHEN the customer declared the transfer
    // and keep the method snapshot (paymentMethod, chosen at booking):
    // GET /payments/mine reads paidAt as the payment date. The audit row
    // already recorded the amount + method; the row now does too.
    b.paidAt = new Date();
    await this.bookings.save(b);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'booking.payment_marked_paid', resourceType: 'booking',
      resourceId: b.id, details: { bookingNumber: b.bookingNumber, amount: Number(b.totalPrice), paymentMethod: b.paymentMethod },
    }));
    const v = vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null;
    if (v) {
      await this.notify(v.ownerId, 'booking', 'أكّد العميل تحويل مبلغ الحجز',
        `أكّد العميل تحويل ${Number(b.totalPrice)} جنيه لحجز ${b.bookingNumber} — راجع استلام الدفع وأكّد الحجز من لوحتك`,
        { bookingId: b.id });
    }
    return this.presentBookingLoaded(b);
  }

  async confirmBookingPayment(bookingId: string, user: AuthedUser) {
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('Booking not found');
    const vendorId = await this.vendorIdForBooking(b);
    const v = vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null;
    if (!v || (v.ownerId !== user.id && user.role !== 'admin')) {
      throw new ForbiddenException('Only the vendor can confirm receipt');
    }
    if (b.status !== 'awaiting_payment_confirmation') {
      throw new BadRequestException(`Booking is ${b.status}`);
    }
    b.status = 'confirmed'; b.paymentStatus = 'paid';
    // Fix round 8 (D3/N8) — a vendor-confirmed receipt is also a payment
    // date (a booking confirmed before any mark-paid still needs one).
    if (!b.paidAt) b.paidAt = new Date();
    await this.bookings.save(b);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'booking.payment_confirmed', resourceType: 'booking',
      resourceId: b.id, details: { bookingNumber: b.bookingNumber, amount: Number(b.totalPrice) },
    }));
    await this.notify(b.userId, 'booking', 'تم تأكيد الحجز', `تم تأكيد حجزك ${b.bookingNumber}`, { bookingId: b.id });
    // Fix round 6, I3 — the confirm response used to return the RAW row
    // (no endTime enrichment: no durationMinutes/slotMinutes/endHour),
    // while create/list/single all return the enriched shape.
    return this.presentBookingLoaded(b);
  }

  async cancelBooking(bookingId: string, user: AuthedUser) {
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('Booking not found');
    const vendorId = await this.vendorIdForBooking(b);
    const v = vendorId ? await this.vendors.findOne({ where: { id: vendorId } }) : null;
    const allowed = user.role === 'admin' || user.id === b.userId || (v && v.ownerId === user.id);
    if (!allowed) throw new ForbiddenException('Cannot cancel this booking');
    if (b.status === 'cancelled') throw new BadRequestException('Booking already cancelled');
    b.status = 'cancelled';
    await this.bookings.save(b);
    return this.presentBookingLoaded(b);
  }

  /** Owner hard-delete of a booking (fix round 3, 2026-11-28, F6). The
   *  row is removed entirely, so its slot is free again by definition
   *  (the availability query only counts confirmed/awaiting rows, and
   *  the partial UNIQUE index only blocks those states). Audit-log
   *  entries are kept. */
  async deleteBooking(bookingId: string, user: AuthedUser) {
    await this.assertOwner(user);
    const b = await this.bookings.findOne({ where: { id: bookingId } });
    if (!b) throw new NotFoundException('Booking not found');
    await this.bookings.remove(b);
    await this.audit.save(this.audit.create({
      actorId: user.id, action: 'booking.deleted', resourceType: 'booking',
      resourceId: bookingId, details: { bookingNumber: b.bookingNumber, resourceId: b.resourceId, date: b.date, startTime: b.startTime },
    }));
    return { deleted: true, bookingId, bookingNumber: b.bookingNumber };
  }

  // ---------------- DELIVERIES (courier pool) ----------------
  async pool(user: AuthedUser) {
    // Fix round 10 (D-02): the owner used to 403 here on EVERY boot —
    // pool() demanded an approved Courier record, which the owner
    // never has. The owner sees the whole pending pool (same shape as
    // a courier's pool, unfiltered); couriers keep the approved-only
    // path below.
    if (user.role === 'admin') {
      return this.enrichDeliveries(await this.deliveries.find({
        where: [{ status: 'pending' }],
        order: { createdAt: 'ASC' },
      }));
    }
    const c = await this.couriers.findOne({ where: { userId: user.id } });
    if (!c || c.status !== 'approved') throw new ForbiddenException('Courier not approved');
    // Unified pool: tasks from ALL sections, pending or offered to me.
    const list = await this.deliveries.find({
      where: [{ status: 'pending' }],
      order: { createdAt: 'ASC' },
    });
    return this.enrichDeliveries(list);
  }

  /** Deliveries of the vendor's own orders (for his panel: assign a free
   *  courier, follow the task). Admin sees everything. */
  async vendorDeliveries(user: AuthedUser) {
    if (user.role === 'admin') {
      return this.enrichDeliveries(await this.deliveries.find({ order: { createdAt: 'DESC' } }));
    }
    const mine = await this.vendors.find({ where: { ownerId: user.id } });
    if (!mine.length) throw new ForbiddenException('Not a vendor');
    const orders = await this.orders.find({ where: mine.map((v) => ({ vendorId: v.id })) });
    const ids = orders.map((o) => o.id);
    if (!ids.length) return [];
    return this.enrichDeliveries(await this.deliveries.find({
      where: ids.map((id) => ({ orderId: id })), order: { createdAt: 'DESC' },
    }));
  }

  async availableCouriers(user: AuthedUser) {
    // Vendor sees all FREE (available + approved) couriers to tap one.
    // Availability is the EFFECTIVE value (single truth shared with the
    // owner team list — see PeopleService.effectiveAvailability), and
    // live location is included so the vendor sees the nearest courier.
    // F17 — ordering prefers FRESH locations: a courier whose position
    // was reported in the last 10 minutes sorts first, then couriers
    // with any (stale) location, then couriers with no location at all.
    const mine = await this.vendors.find({ where: { ownerId: user.id } });
    if (!mine.length && user.role !== 'admin') throw new ForbiddenException('Not a vendor');
    const all = await this.couriers.find({ where: { status: 'approved' } });
    const eff = await this.people.effectiveAvailability(all);
    const users = all.length
      ? await this.users.find({ where: all.map((c) => ({ id: c.userId })) })
      : [];
    const byId: Record<string, (typeof users)[number]> = {};
    users.forEach((u) => { byId[u.id] = u; });
    const freshCutoff = Date.now() - 10 * 60 * 1000;
    // Fix round 4: strip a leading «شركة» before labelling (a name
    // typed as «شركة X» used to render «شركة شركة X»).
    const affiliationLabel = (c: Courier) => {
      const name = c.company?.trim().replace(/^شركة\s+/, '').trim();
      return name ? `شركة ${name}` : 'حر';
    };
    const rows = all
      .filter((c) => eff.get(c.id)?.availability === 'available')
      .map((c) => ({
        ...c,
        availability: 'available',
        hasActiveDelivery: false,
        name: byId[c.userId]?.fullName ?? '', phone: byId[c.userId]?.phone ?? null,
        company: c.company ?? null,
        affiliationLabel: affiliationLabel(c),
        hasFreshLocation: !!(c.lat != null && c.lng != null && c.lastLocationAt && new Date(c.lastLocationAt).getTime() >= freshCutoff),
        hasLocation: c.lat != null && c.lng != null,
      }));
    rows.sort((a, b) => {
      if (a.hasFreshLocation !== b.hasFreshLocation) return a.hasFreshLocation ? -1 : 1;
      if (a.hasLocation !== b.hasLocation) return a.hasLocation ? -1 : 1;
      const at = a.lastLocationAt ? new Date(a.lastLocationAt).getTime() : 0;
      const bt = b.lastLocationAt ? new Date(b.lastLocationAt).getTime() : 0;
      if (at !== bt) return bt - at;
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });
    return rows;
  }

  /** Vendor taps a specific courier: the task is offered to him; he accepts/rejects online. */
  async assign(deliveryId: string, user: AuthedUser, courierId: string) {
    const d = await this.deliveries.findOne({ where: { id: deliveryId } });
    if (!d) throw new NotFoundException('Delivery not found');
    const o = await this.orders.findOne({ where: { id: d.orderId } });
    // Fix round 14: a group job belongs to every merchant in it — any
    // of them (or the owner) may offer it to a courier.
    const groupIds = d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId];
    const groupOrders = groupIds.length > 1
      ? await this.orders.find({ where: groupIds.map((id) => ({ id })) })
      : (o ? [o] : []);
    const groupVendors = groupOrders.length
      ? await this.vendors.find({ where: [...new Set(groupOrders.map((g) => g.vendorId))].map((id) => ({ id })) })
      : [];
    if (!groupVendors.some((x) => x.ownerId === user.id) && user.role !== 'admin') {
      throw new ForbiddenException('Only the vendor can assign a courier');
    }
    if (d.status !== 'pending') throw new BadRequestException(`Delivery is ${d.status}`);
    const c = await this.couriers.findOne({ where: { id: courierId, status: 'approved', availability: 'available' } });
    if (!c) throw new BadRequestException('Courier not available');
    d.courierId = courierId;
    await this.deliveries.save(d);
    await this.notify(c.userId, 'delivery', 'مهمة توصيل جديدة', `مهمة توصيل معروضة عليك للطلب ${o?.orderNumber}`, { deliveryId: d.id });
    return d;
  }

  async accept(deliveryId: string, user: AuthedUser) {
    return this.ds.transaction(async (tx) => {
      const c = await tx.findOne(Courier, { where: { userId: user.id, status: 'approved' } });
      if (!c) throw new ForbiddenException('Courier not approved');
      if (c.availability !== 'available') throw new ConflictException('Courier is busy');
      const d = await tx.findOne(Delivery, { where: { id: deliveryId }, lock: { mode: 'pessimistic_write' } });
      if (!d) throw new NotFoundException('Delivery not found');
      if (d.status !== 'pending') throw new ConflictException(`Delivery already ${d.status}`);
      if (d.courierId && d.courierId !== c.id) throw new ConflictException('Delivery offered to another courier');
      const active = await tx.findOne(Delivery, {
        where: [
          { courierId: c.id, status: 'accepted' },
          { courierId: c.id, status: 'picked_up' },
          { courierId: c.id, status: 'on_way' },
        ],
      });
      if (active) throw new ConflictException('Courier already has an active delivery');
      d.courierId = c.id; d.status = 'accepted';
      c.availability = 'busy';
      c.availabilitySource = 'delivery';
      await tx.save(d); await tx.save(c);
      return d;
    });
  }

  async reject(deliveryId: string, user: AuthedUser) {
    const c = await this.couriers.findOne({ where: { userId: user.id } });
    if (!c) throw new ForbiddenException('Courier not found');
    const d = await this.deliveries.findOne({ where: { id: deliveryId } });
    if (!d) throw new NotFoundException('Delivery not found');
    if (d.courierId !== c.id) throw new ForbiddenException('Not offered to you');
    if (d.status !== 'pending') throw new BadRequestException(`Delivery is ${d.status}`);
    d.courierId = null; // back to the pool — vendor picks another courier
    // NOTE: must be null, not undefined — TypeORM save() skips undefined
    // properties, so `undefined` left the old courierId in the row
    // (found by Phase 3 wiring probe, 2026-11-27: reject returned 201
    // but the delivery stayed assigned to the rejecting courier).
    await this.deliveries.save(d);
    return d;
  }

  async setDeliveryStatus(deliveryId: string, user: AuthedUser, status: string, proofImageUrl?: string) {
    const c = await this.couriers.findOne({ where: { userId: user.id } });
    const d = await this.deliveries.findOne({ where: { id: deliveryId } });
    if (!d) throw new NotFoundException('Delivery not found');
    if (!c || d.courierId !== c.id) throw new ForbiddenException('Not your delivery');
    if (!['picked_up', 'on_way', 'delivered'].includes(status)) {
      throw new BadRequestException('Invalid delivery status');
    }
    d.status = status as Delivery['status'];
    if (proofImageUrl) d.proofImageUrl = proofImageUrl;
    if (status === 'delivered') {
      d.deliveredAt = new Date();
      // D5: free the courier — but only if he has no OTHER active
      // delivery (accept() normally prevents multiples; this is the
      // safety net). freeCourierIfIdle also heals a stale flag.
      await this.deliveries.save(d);
      await this.freeCourierIfIdle(c.id);
      // Fix round 14: delivering a group job delivers ALL its orders.
      const ids = d.groupOrderIds?.length ? d.groupOrderIds : [d.orderId];
      const groupOrders = await this.orders.find({ where: ids.map((id) => ({ id })) });
      for (const o of groupOrders) {
        if (o.status !== 'delivered') {
          o.status = 'delivered';
          await this.orders.save(o);
        }
      }
      return d;
    }
    await this.deliveries.save(d);
    return d;
  }

  async myDeliveries(user: AuthedUser) {
    const c = await this.couriers.findOne({ where: { userId: user.id } });
    if (!c) return [];
    return this.enrichDeliveries(await this.deliveries.find({ where: { courierId: c.id }, order: { createdAt: 'DESC' } }));
  }
}

@Controller('delivery-fees')
export class PublicFeesController {
  constructor(@InjectRepository(DeliveryFee) private fees: Repository<DeliveryFee>) {}
  /** Public read of the fixed per-place fees (Phase 3): the checkout shows
   *  them and sends the chosen place name — the server charges the same
   *  row, so admin-set values flow through without hardcoding. No auth:
   *  fees are public price-list data, not a secret. Fix round 14: this
   *  list IS the per-village table — one active row per village (exact
   *  name match wins over the grouped tier rows). */
  @Get() list() {
    return this.fees.find({ where: { isActive: true }, order: { fee: 'ASC' } });
  }
}

/** Fix round 14 (note 27) — the checkout calls POST /delivery-fees/quote
 *  BEFORE the customer pays: fee per merchant + total + one-trip or
 *  separate legs. Any authenticated customer may quote (orders.create);
 *  the quote never charges anything — it only prices the checkout. */
@Controller('delivery-fees')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class DeliveryFeeQuoteController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('orders.create')
  @Post('quote') quote(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: DeliveryFeeQuoteDto) {
    return this.svc.quoteDeliveryFees(u, dto);
  }
}

@Controller('orders')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class OrdersController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('orders.create')
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateOrderDto) {
    return this.svc.createOrder(u, dto);
  }
  @RequirePermissions('orders.view')
  @Get() list(@CurrentUser() u: AuthedUser) { return this.svc.listOrders(u); }
  /** Fix round 10 (W20-B2) — GET /orders/mine NEVER existed: the call
   *  fell through to @Get(':id') with id='mine', Postgres rejected the
   *  uuid cast, and every customer got a persistent 500. This static
   *  route is registered BEFORE :id (same pattern as /jobs/seekers),
   *  and returns the caller's own orders as a customer
   *  (listMyOrders scopes by userId for EVERY role — a vendor
   *  promoted from customer still sees his own orders here). */
  @RequirePermissions('orders.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) { return this.svc.listMyOrders(u); }
  @RequirePermissions('orders.view')
  @Get(':id') get(@Param('id') id: string, @CurrentUser() u: AuthedUser) { return this.svc.getOrder(id, u); }
  @RequirePermissions('orders.confirm_payment')
  @Post(':id/confirm-payment') confirm(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { idempotencyKey?: string }) {
    return this.svc.confirmPayment(id, u, b?.idempotencyKey);
  }
  @RequirePermissions('orders.cancel')
  @Post(':id/cancel') cancel(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body() b: { reason?: string }) {
    return this.svc.cancelOrder(id, u, b?.reason);
  }
  @RequirePermissions('refunds.execute')
  @Post(':id/refund') refund(@Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body() b: { amount?: number; reason?: string; idempotencyKey?: string }) {
    return this.svc.refundOrder(id, u, b?.amount, b?.reason, b?.idempotencyKey);
  }
  @RequirePermissions('orders.update_status')
  @Patch(':id/status') setStatus(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body('status') status: string) {
    return this.svc.setOrderStatus(id, u, status);
  }
  /** F6 — owner-only hard delete (403 for everyone else, incl. vendors
   *  and staff). The service also checks the DB role = admin. */
  @RequirePermissions('orders.delete')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteOrder(id, u);
  }
}

@Controller('resources')
export class ResourcesController {
  constructor(private svc: CommerceService) {}
  @Get() list(@Query('vendorId') vendorId?: string, @Query('type') type?: string) {
    return this.svc.listResources(vendorId, type);
  }
  @Get(':id') get(@Param('id') id: string) { return this.svc.getResource(id); }
  @Get(':id/availability') availability(@Param('id') id: string, @Query('date') date: string) {
    return this.svc.availability(id, date);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('resources.create')
  @Post('vendor/:vendorId') create(
    @Param('vendorId') vendorId: string, @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateResourceDto) {
    return this.svc.createResource(vendorId, u, dto);
  }
  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('resources.create')
  @Patch(':id') update(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body() dto: Partial<CreateResourceDto> & { isActive?: boolean; nightPricePerUnit?: number | null; nightFromHour?: number | null; dayPricePerUnit?: number | null }) {
    return this.svc.updateResource(id, u, dto);
  }
}

@Controller('bookings')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class BookingsController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('bookings.create')
  @Post() create(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateBookingDto) {
    return this.svc.createBooking(u, dto);
  }
  /** Fix round 8 — service booking (priced product, no resource):
   *  POST /bookings/service {vendorId, productId, date, timeSlot, paymentMethod, notes?}.
   *  A real Booking row, so mark-paid / confirm-payment / lists apply unchanged. */
  @RequirePermissions('bookings.create')
  @Post('service') createService(@CurrentUser() u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateServiceBookingDto) {
    return this.svc.createServiceBooking(u, dto);
  }
  @RequirePermissions('bookings.view')
  @Get() list(@CurrentUser() u: AuthedUser) { return this.svc.listBookings(u); }
  /** Fix round 10 (W20-B2) — GET /bookings/mine NEVER existed: the
   *  call fell through to @Get(':id') with id='mine' and 500'd on the
   *  uuid cast for every customer. Static route before :id; returns
   *  the caller's own bookings as a customer (listMyBookings scopes
   *  by userId for EVERY role — a vendor promoted from customer
   *  still sees his own bookings here). */
  @RequirePermissions('bookings.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) { return this.svc.listMyBookings(u); }
  @RequirePermissions('bookings.view')
  @Get(':id') get(@Param('id') id: string, @CurrentUser() u: AuthedUser) { return this.svc.getBooking(id, u); }
  @RequirePermissions('bookings.confirm_payment')
  @Post(':id/confirm-payment') confirm(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.confirmBookingPayment(id, u);
  }
  /** Fix round 7, N8 — the booking owner declares the direct transfer
   *  is done (prepaid at confirmation). Guarded by `bookings.create`
   *  (every customer who can create a booking holds it); the service
   *  additionally enforces ownership. Sets paymentStatus='paid' while
   *  the booking stays awaiting the vendor's receipt confirmation. */
  @RequirePermissions('bookings.create')
  @Post(':id/mark-paid') markPaid(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.markBookingPaid(id, u);
  }
  @RequirePermissions('bookings.cancel')
  @Post(':id/cancel') cancel(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.cancelBooking(id, u);
  }
  /** F6 — owner-only hard delete (403 for everyone else). The service
   *  also checks the DB role = admin. Deleting frees the slot. */
  @RequirePermissions('bookings.delete')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteBooking(id, u);
  }
}

@Controller('payments')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class PaymentsController {
  constructor(private svc: CommerceService) {}
  /** Fix round 8 (D3/N8) — the customer's «مدفوعاتي»: his paid bookings
   *  + paid orders (amount, method, vendor, date, code). Guarded by
   *  `bookings.view` — every customer who can book holds it; the service
   *  scopes strictly to the caller's own userId. */
  @RequirePermissions('bookings.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) { return this.svc.listMyPayments(u); }
}

@Controller('deliveries')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class DeliveriesController {
  constructor(private svc: CommerceService) {}
  @RequirePermissions('deliveries.view')
  @Get('pool') pool(@CurrentUser() u: AuthedUser) { return this.svc.pool(u); }
  @RequirePermissions('deliveries.assign')
  @Get('vendor') vendor(@CurrentUser() u: AuthedUser) { return this.svc.vendorDeliveries(u); }
  @RequirePermissions('deliveries.assign')
  @Get('available-couriers') free(@CurrentUser() u: AuthedUser) { return this.svc.availableCouriers(u); }
  @RequirePermissions('deliveries.view')
  @Get('mine') mine(@CurrentUser() u: AuthedUser) { return this.svc.myDeliveries(u); }
  @RequirePermissions('deliveries.accept')
  @Post(':id/accept') accept(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.accept(id, u);
  }
  @RequirePermissions('deliveries.accept')
  @Post(':id/reject') reject(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.reject(id, u);
  }
  @RequirePermissions('deliveries.assign')
  @Post(':id/assign') assign(@Param('id') id: string, @CurrentUser() u: AuthedUser, @Body('courierId') courierId: string) {
    return this.svc.assign(id, u, courierId);
  }
  @RequirePermissions('deliveries.update_status')
  @Patch(':id/status') setStatus(
    @Param('id') id: string, @CurrentUser() u: AuthedUser,
    @Body() b: { status: string; proofImageUrl?: string }) {
    return this.svc.setDeliveryStatus(id, u, b.status, b.proofImageUrl);
  }
}

@Module({
  imports: [PeopleModule, TypeOrmModule.forFeature([
    Order, OrderItem, OrderStatusHistory, BookableResource, Booking, Delivery,
    Courier, Vendor, Product, Address, DeliveryFee, Notification, AppConfig,
    PaymentConfirmation, AuditLog, User,
  ])],
  providers: [CommerceService],
  controllers: [PublicFeesController, DeliveryFeeQuoteController, OrdersController, ResourcesController, BookingsController, PaymentsController, DeliveriesController],
  exports: [CommerceService],
})
export class CommerceModule {}
