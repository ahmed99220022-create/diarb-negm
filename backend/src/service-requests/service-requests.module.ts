// Home-service requests (fix round 15 follow-up, BD-NEW-1 — R-20).
// Before this, the request lived only in the customer's localStorage
// (`submitSvcRequest` in the frontend): it vanished on reload and
// never reached the owner or any vendor. The request is the PRE-OFFER
// step — the customer asks for a service type, vendors offering that
// type reply with offers, and choosing one creates the booking
// (POST /bookings) and flips this row to 'confirmed'.
//   POST   /service-requests          any signed-in customer
//   GET    /service-requests/mine     the caller's own, newest first
//   GET    /service-requests          owner only (?status=open default)
//   GET    /service-requests/vendor   the caller's matching requests
//   PATCH  /service-requests/:id      status flow (see entities.ts)
// Offers are matched BY SERVICE TYPE (R-29): a priced service
// product (kind='service') of an APPROVED home-services vendor whose
// name/description names the requested type. The vendor NAME is
// never part of the match — that name match is what returned
// carpentry + plumbing offers for an electricity request.
// R35 (D-22): the same module now serves §14 transport requests —
// a transport request is the same row with a transport type
// ('توصيل طلبات' / 'نقل بضائع' / 'نقل أثاث') plus pickup +
// destination, matched against transport vendors. Which CATEGORY
// the vendors come from is type-driven: transport-only types match
// transport vendors only, 'نقل أثاث' matches home-services +
// transport, every other type matches home-services only — so a
// «توصيل طلبات» request never reaches a home-services vendor.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  ValidationPipe,
} from '@nestjs/common';
import { prepareNotification, statusAr } from '../notification-copy';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, QueryFailedError, In, IsNull } from 'typeorm';
import {
  IsString,
  IsOptional,
  IsNumber,
  IsIn,
  Max,
  MaxLength,
} from 'class-validator';
import {
  ServiceRequest,
  SERVICE_REQUEST_TYPES,
  TRANSPORT_REQUEST_TYPES,
  SERVICE_REQUEST_TRANSITIONS,
  User,
  Vendor,
  Product,
  Category,
  Notification,
  ServiceRequestQuote,
  AuditLog,
} from '../entities';
import { PushModule, PushService } from '../push/push.module';
import {
  dispatchWorkMirror,
  notifyVendorTeamWithPermShared,
  stampNotificationEventKey,
} from '../company-notify';
import type { ServiceRequestStatus } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import {
  vendorTitleFor,
  normalizeGender,
  titledCustomerName,
  titledCustomerNameStandalone,
} from '../vendor-titles';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  assertOwnerOrGrantedForVendor,
  effectivePermissions,
  staffMayReadAll,
} from '../rbac';
import { assertMoneyCap, assertRealDateStr } from '../input-limits';
import { cairoDayStr } from '../calendar';
import {
  ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR,
  assertActivityNotFrozen,
  isActivityFrozen,
  shouldSuppressFrozenNotification,
} from '../commission-freeze';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CreateServiceRequestDto {
  /** One of SERVICE_REQUEST_TYPES (the frontend's SVC_TYPES list, or
   *  the transport form's TRN_TYPES list). */
  @IsString() @IsIn(SERVICE_REQUEST_TYPES) type!: string;
  @IsString() @MaxLength(255) area!: string;
  /** Cairo calendar day, YYYY-MM-DD. */
  @IsString() @MaxLength(64) date!: string;
  /** Preferred hour of day, 0–23 (the frontend's `timeHour`). */
  @IsNumber() @Max(23) timeHour!: number;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  /** §14 transport (R35 D-22): pickup + destination. Optional on the
   *  wire — the transport form requires them, the home-service form
   *  never sends them. */
  @IsOptional() @IsString() @MaxLength(500) pickup?: string;
  @IsOptional() @IsString() @MaxLength(500) destination?: string;
  /** Targeted request (R35 D-22): the id of the ONE approved vendor
   *  this request is addressed to (set by the vendor-page form).
   *  Absent = broadcast to every vendor matching the type. */
  @IsOptional() @IsString() @MaxLength(128) vendorId?: string;
}
export class UpdateServiceRequestDto {
  @IsString()
  @IsIn(['open', 'accepted', 'assigned', 'confirmed', 'done', 'cancelled'])
  status!: ServiceRequestStatus;
  @IsOptional() @IsString() @MaxLength(128) bookingId?: string;
  /** Gap-ops B (2026-12-17): the activity accepting/assigning a
   *  broadcast request — pinned onto the row so no other activity
   *  can finish it. Required only when the caller owns more than
   *  one matching activity (the vendor inbox sends its business). */
  @IsOptional() @IsString() @MaxLength(128) vendorId?: string;
}
/** R35 (D-46): a vendor's price quote on one request — one of his own
 *  kind='service' products + his price for THIS job + an optional
 *  note. The price may differ from the catalog price; choosing the
 *  quote books at the quoted price. */
export class CreateQuoteDto {
  @IsString() @MaxLength(128) productId!: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) price!: number;
  @IsOptional() @IsString() @MaxLength(2000) note?: string;
}

function requestNumber(): string {
  return `SR-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
}

/** Scalar id text: strings pass, numbers stringify, objects never
 *  become '[object Object]' in a comparison or a push tag. */
function scalarIdText(x: unknown): string {
  return typeof x === 'string'
    ? x
    : typeof x === 'number' || typeof x === 'bigint'
      ? String(x)
      : '';
}

@Injectable()
export class ServiceRequestsService {
  constructor(
    private push: PushService,
    @InjectRepository(ServiceRequest)
    private requests: Repository<ServiceRequest>,
    @InjectRepository(ServiceRequestQuote)
    private quotes: Repository<ServiceRequestQuote>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(Category) private categories: Repository<Category>,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectDataSource() private ds: DataSource,
  ) {}

  /** R35 (S11-D-05 / S4-D-13) — service requests had ZERO notify calls.
   *  The owner (all active admins) and every type-matching vendor
   *  owner are now notified on creation. */
  /** P2-12: a notification failure after the transition committed
   *  must never 500 the request. */
  private async notify(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    try {
      await this.notifyInner(userId, type, titleAr, bodyAr, data);
    } catch (e) {
      console.error(
        '[service-requests] notification failed (swallowed):',
        e instanceof Error ? e.message : 'unknown',
      );
    }
  }

  private async notifyInner(
    userId: string,
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
  ) {
    // تجميد النشاط (أحمد 2026-12-11): إشعارات النشاط تتكتم عن
    // التاجر المجمّد وفريقه — المستحقات والتجميد/فكه بس اللي توصل.
    if (await shouldSuppressFrozenNotification(this.ds, userId, type, data))
      return;
    // FINISH-LINE (notifications-audit — fill-test sender labels):
    // derive the bell's «من:» sender once, from data the call sites
    // already carry: a notice TO the customer is FROM the merchant;
    // any other notice carrying a customerName is FROM that customer.
    // An explicit data.senderName always wins.
    const d: Record<string, unknown> = { ...data };
    if (d.senderName == null) {
      if (
        d.customerId != null &&
        scalarIdText(d.customerId) === String(userId) &&
        d.merchantName
      )
        d.senderName = d.merchantName;
      else if (d.customerName) d.senderName = d.customerName;
    }
    const _prep = prepareNotification(userId, type, titleAr, bodyAr, d);
    titleAr = _prep.titleAr;
    bodyAr = _prep.bodyAr;
    // R4-D454 (train 22): stamp event identity on the prepared data so
    // an explicit row from this module also suppresses the work mirror.
    await stampNotificationEventKey(this.ds, type, _prep.data);
    await this.notifications.save(
      this.notifications.create({
        userId,
        type,
        titleAr,
        bodyAr,
        data: _prep.data,
      }),
    );
    // F32 (notifs-matrix) — every bell row ALSO gets a best-effort web
    // push (commerce had this since R60; the other modules only wrote
    // the in-app row, so ticket replies, vendor approvals, job and
    // subscription notices never woke a device). Failure isolation is
    // MANDATORY: a push failure — including unconfigured VAPID
    // (sendToUser throws 503 push-not-configured) — must NEVER fail
    // the transition that called notify. Swallow everything.
    const oid = scalarIdText(data.orderId);
    const bid = scalarIdText(data.bookingId);
    const tag = oid ? `order-${oid}` : bid ? `booking-${bid}` : undefined;
    try {
      await this.push.sendToUser(userId, {
        title: titleAr,
        body: bodyAr,
        url: _prep.url,
        tag,
      });
    } catch {
      // Best-effort only: the bell row above is the durable record.
    }
    // R4-D417: مرآة الشغل — الوحدة كانت بلا مرآة فإشعارات الموظف/
    // المندوب لا تصل تاجره/شركته.
    await dispatchWorkMirror(
      this.ds,
      this.notifications,
      (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
      userId,
      type,
      titleAr,
      bodyAr,
      _prep.data,
    );
  }
  private async notifyAdmins(
    type: string,
    titleAr: string,
    bodyAr: string,
    data: Record<string, unknown> = {},
    skip: string[] = [],
  ) {
    const admins = await this.users.find({
      where: { role: 'admin', status: 'active' },
    });
    for (const a of admins) {
      if (skip.includes(a.id)) continue;
      await this.notify(a.id, type, titleAr, bodyAr, data);
    }
  }

  /** Category slugs whose vendors may offer a request of this type
   *  (R35 D-22). Transport-only types reach transport vendors only;
   *  'نقل أثاث' is shared with home-services (it already lived in
   *  SVC_TYPES there); every other type stays home-services only. */
  private categorySlugsForType(type: string): string[] {
    if (type === 'نقل أثاث') return ['home-services', 'transport'];
    if (TRANSPORT_REQUEST_TYPES.includes(type)) return ['transport'];
    return ['home-services'];
  }

  /** The caller's APPROVED vendors that can serve service requests:
   *  home-services + transport (R35 D-22 — was home-services only,
   *  so a «نقل أثاث» request never reached b-trn2). The type-text
   *  match in vendorServiceTypes is still the real gate — a vendor
   *  whose text names no type sees no requests. */
  private async myServiceVendors(userId: string): Promise<Vendor[]> {
    const cats = await this.categories.find({
      where: [{ slug: 'home-services' }, { slug: 'transport' }],
    });
    const catIds = new Set(cats.map((c) => c.id));
    const mine = await this.vendors.find({
      where: { ownerId: userId, status: 'approved' },
    });
    // Phase1A.2: scoped merchant employee serves his scoped vendor
    // (service_requests.view/manage in his custom role) — included
    // beside owned vendors; no other vendor ever joins this set.
    const eff = await effectivePermissions(this.ds, {
      id: userId,
    } as AuthedUser);
    if (
      eff.scopeVendorId &&
      (eff.customRolePermissions ?? []).some(
        (p) => p === 'service_requests.view' || p === 'service_requests.manage',
      ) &&
      !mine.some((v) => v.id === eff.scopeVendorId)
    ) {
      const scoped = await this.vendors.findOne({
        where: { id: eff.scopeVendorId, status: 'approved' },
      });
      if (scoped) mine.push(scoped);
    }
    return mine.filter((v) => catIds.has(v.categoryId));
  }

  /** Offers for one service type, matched BY SERVICE TYPE (R-29):
   *  a priced service product (kind='service') of an APPROVED vendor
   *  in the type's category (see categorySlugsForType) whose name or
   *  description names the type. The vendor name is never consulted.
   *  Cheapest first. When vendorId is given (targeted request) only
   *  that vendor's offers are returned. */
  async offersFor(type: string, vendorId?: string | null) {
    const cats = await this.categories.find({
      where: this.categorySlugsForType(type).map((slug) => ({ slug })),
    });
    if (!cats.length) return [];
    const catIds = new Set(cats.map((c) => c.id));
    let vendors = await this.vendors.find({ where: { status: 'approved' } });
    vendors = vendors.filter(
      (v) =>
        catIds.has(v.categoryId) &&
        (!vendorId || v.id === vendorId) &&
        !isActivityFrozen(v),
    );
    if (!vendors.length) return [];
    const vById = new Map(vendors.map((v) => [v.id, v]));
    // Only these vendors' AVAILABLE service products (was: every
    // service product on the platform, incl. unavailable ones).
    const products = await this.products.find({
      where: {
        kind: 'service',
        isAvailable: true,
        vendorId: In(vendors.map((v) => v.id)),
      },
    });
    const needle = type.trim();
    const out: Array<{
      name: string;
      price: number;
      vendorId: string;
      vendorName: string;
      productId: string;
    }> = [];
    for (const p of products) {
      const v = vById.get(p.vendorId);
      if (!v) continue;
      const hay = `${p.nameAr} ${p.description ?? ''}`;
      if (!hay.includes(needle)) continue;
      out.push({
        name: p.nameAr,
        price: Number(p.price),
        vendorId: v.id,
        vendorName: v.nameAr,
        productId: p.id,
      });
    }
    return out.sort((a, b) => a.price - b.price);
  }

  /** The service types one vendor offers: the types named by his
   *  service products' name/description, or by his own business
   *  name/description. A vendor with no type mention sees no
   *  requests — the list is type-matched, never «all requests». */
  private vendorServiceTypes(v: Vendor, serviceProducts: Product[]): string[] {
    const hay = [
      v.nameAr,
      v.description ?? '',
      ...serviceProducts
        .filter((p) => p.vendorId === v.id)
        .map((p) => `${p.nameAr} ${p.description ?? ''}`),
    ].join(' ');
    return SERVICE_REQUEST_TYPES.filter((t) => hay.includes(t));
  }

  private async present(r: ServiceRequest) {
    const customer = await this.users.findOne({ where: { id: r.userId } });
    // Vendor title (V18): the targeted vendor's profession title
    // (null for a broadcast request — no single provider — and when
    // the owner's gender is unknown, e.g. home-services falls back
    // to the neutral «مقدم الخدمة» on the frontend).
    let providerTitle: string | null = null;
    if (r.vendorId) {
      const v = await this.vendors.findOne({ where: { id: r.vendorId } });
      if (v) {
        const [owner, cat] = await Promise.all([
          this.users.findOne({ where: { id: v.ownerId } }),
          this.categories.findOne({ where: { id: v.categoryId } }),
        ]);
        providerTitle = vendorTitleFor(
          cat?.slug ?? null,
          normalizeGender(owner?.gender),
        );
      }
    }
    return {
      ...r,
      no: r.requestNumber,
      customerName: customer?.fullName ?? null,
      customerTitle: customer
        ? titledCustomerName(
            normalizeGender(customer.gender),
            customer.fullName,
          )
        : null,
      providerTitle,
      offers: await this.offersFor(r.type, r.vendorId ?? null),
      // R35 (D-46): the vendor quotes on this request (server-side,
      // vendor-submitted — alongside the catalog offers above).
      quotes: await this.presentQuotes(r.id),
    };
  }
  private async presentQuotes(requestId: string) {
    const rows = await this.quotes.find({
      where: { requestId },
      order: { createdAt: 'ASC' },
    });
    if (!rows.length) return [];
    const vendors = await this.vendors.find({
      where: [...new Set(rows.map((q) => q.vendorId))].map((id) => ({ id })),
    });
    const products = await this.products.find({
      where: [...new Set(rows.map((q) => q.productId))].map((id) => ({ id })),
    });
    const vById = new Map(vendors.map((v) => [v.id, v]));
    const pById = new Map(products.map((p) => [p.id, p]));
    const _qOwners = await this.users.find({
      where: [...new Set(vendors.map((v) => v.ownerId))].map((id) => ({ id })),
    });
    const _qOwnerById = new Map(_qOwners.map((u) => [u.id, u]));
    const _qCats = await this.categories.find({
      where: [...new Set(vendors.map((v) => v.categoryId))].map((id) => ({
        id,
      })),
    });
    const _qSlugById = new Map(_qCats.map((c) => [c.id, c.slug]));
    return rows.map((q) => {
      const _qv = vById.get(q.vendorId);
      return {
        id: q.id,
        requestId: q.requestId,
        vendorId: q.vendorId,
        vendorName: _qv?.nameAr ?? null,
        merchantTitle: _qv
          ? vendorTitleFor(
              _qSlugById.get(_qv.categoryId) ?? null,
              normalizeGender(_qOwnerById.get(_qv.ownerId)?.gender),
            )
          : null,
        productId: q.productId,
        productName: pById.get(q.productId)?.nameAr ?? null,
        price: Number(q.price),
        note: q.note ?? null,
        status: q.status,
        createdAt: q.createdAt,
        // P2-10: quotes expire after 7 days (choose-quote enforces).
        expiresAt: new Date(
          new Date(q.createdAt).getTime() + 7 * 86400000,
        ).toISOString(),
        expired: Date.now() > new Date(q.createdAt).getTime() + 7 * 86400000,
      };
    });
  }
  private async presentMany(rows: ServiceRequest[]) {
    // P2-9: batch the per-row lookups — customers preloaded,
    // offers cached per type+vendor (was: full offers scan per row).
    const customers = rows.length
      ? await this.users.find({
          where: [...new Set(rows.map((r) => r.userId))].map((id) => ({
            id,
          })),
        })
      : [];
    const custById = new Map(customers.map((u) => [u.id, u]));
    const offersCache = new Map<
      string,
      Awaited<ReturnType<typeof this.offersFor>>
    >();
    const out: Array<Record<string, unknown>> = [];
    for (const r of rows) {
      const key = `${r.type}|${r.vendorId ?? ''}`;
      if (!offersCache.has(key))
        offersCache.set(key, await this.offersFor(r.type, r.vendorId ?? null));
      const customer = custById.get(r.userId) ?? null;
      let providerTitle: string | null = null;
      if (r.vendorId) {
        const v = await this.vendors.findOne({ where: { id: r.vendorId } });
        if (v) {
          const [owner, cat] = await Promise.all([
            this.users.findOne({ where: { id: v.ownerId } }),
            this.categories.findOne({ where: { id: v.categoryId } }),
          ]);
          providerTitle = vendorTitleFor(
            cat?.slug ?? null,
            normalizeGender(owner?.gender),
          );
        }
      }
      out.push({
        ...r,
        no: r.requestNumber,
        customerName: customer?.fullName ?? null,
        customerTitle: customer
          ? titledCustomerName(
              normalizeGender(customer.gender),
              customer.fullName,
            )
          : null,
        providerTitle,
        offers: offersCache.get(key),
        quotes: await this.presentQuotes(r.id),
      });
    }
    return out;
  }

  async create(user: AuthedUser, dto: CreateServiceRequestDto) {
    if (!dto.area?.trim()) throw new BadRequestException('المنطقة إجبارية');
    // R4-D464: Date.parse('2026-02-30') rolls to Mar 2 and then the
    // date column 500s — reject impossible dates with an Arabic 400.
    assertRealDateStr(dto.date, 'تاريخ الطلب');
    if (
      !Number.isInteger(dto.timeHour) ||
      dto.timeHour < 0 ||
      dto.timeHour > 23
    ) {
      throw new BadRequestException('الساعة لازم تكون عددًا صحيحًا من 0 لـ23');
    }
    // Gap-ops B (2026-12-17): a request for a past Cairo day (or an
    // hour already gone today) could be created and broadcast —
    // vendors were notified about a job whose time had passed.
    const cairoToday = cairoDayStr(new Date())!;
    if (dto.date < cairoToday) {
      throw new BadRequestException(
        'تاريخ الطلب فات — اختر تاريخ النهاردة أو بعده',
      );
    }
    if (dto.date === cairoToday) {
      const cairoHour =
        Number(
          new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Cairo',
            hour: '2-digit',
            hourCycle: 'h23',
          }).format(new Date()),
        ) % 24;
      if (dto.timeHour <= cairoHour) {
        throw new BadRequestException(
          'الساعة دي فاتت النهاردة — اختر ساعة لسه جاية أو يوم تاني',
        );
      }
    }
    // Targeted request (R35 D-22): the vendor must exist, be approved,
    // and belong to a service-request category (home-services or
    // transport) — a request addressed to a restaurant or a pending
    // vendor is a 400, never a silent broadcast.
    let target: Vendor | null = null;
    if (dto.vendorId) {
      // R55: a non-UUID vendorId must 400 like an unknown vendor UUID
      // here, never reach Postgres as a uuid cast and 500.
      if (!UUID_RE.test(dto.vendorId))
        throw new BadRequestException('النشاط لازم يكون معتمدًا');
      target = await this.vendors.findOne({ where: { id: dto.vendorId } });
      if (!target || target.status !== 'approved') {
        throw new BadRequestException('النشاط لازم يكون معتمدًا');
      }
      const cats = await this.categories.find({
        where: [{ slug: 'home-services' }, { slug: 'transport' }],
      });
      if (!cats.some((c) => c.id === target!.categoryId)) {
        throw new BadRequestException('النشاط لازم يكون خدمات منزلية أو نقل');
      }
      // تجميد النشاط: طلب خدمة موجّه لنشاط مجمّد = استقبال طلب جديد.
      if (isActivityFrozen(target))
        throw new BadRequestException(ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR);
    }
    // P2-9: dedupe an identical open request (double-tap / retry)
    // and cap open + hourly creations per customer.
    {
      const dup = await this.requests.findOne({
        where: {
          userId: user.id,
          type: dto.type,
          area: dto.area.trim(),
          date: dto.date,
          timeHour: dto.timeHour,
          status: 'open',
          ...(target ? { vendorId: target.id } : {}),
        },
        order: { createdAt: 'DESC' },
      });
      if (
        dup &&
        Date.now() - new Date(dup.createdAt).getTime() < 10 * 60000 &&
        (target ? dup.vendorId === target.id : !dup.vendorId)
      ) {
        return this.present(dup);
      }
      const openCount = await this.requests.count({
        where: { userId: user.id, status: 'open' },
      });
      if (openCount >= 20) {
        throw new BadRequestException(
          'عندك طلبات خدمة مفتوحة كتير — اقفل أو ألغي منها الأول',
        );
      }
      const recent = await this.requests
        .createQueryBuilder('sr')
        .where('sr.userId = :uid', { uid: user.id })
        .andWhere('sr.createdAt > :since', {
          since: new Date(Date.now() - 3600000),
        })
        .getCount();
      if (recent >= 10) {
        throw new BadRequestException(
          'أنشأت طلبات كتير في آخر ساعة — استنى شوية وحاول تاني',
        );
      }
    }
    // The request number is random (collision-safe via the unique
    // index + one retry); the frontend keys its local mirror on `no`.
    let saved: ServiceRequest | null = null;
    for (let attempt = 0; attempt < 3 && !saved; attempt++) {
      try {
        saved = await this.requests.save(
          this.requests.create({
            requestNumber: requestNumber(),
            userId: user.id,
            type: dto.type,
            area: dto.area.trim(),
            date: dto.date,
            timeHour: dto.timeHour,
            description: dto.description?.trim() ?? '',
            pickup: dto.pickup?.trim() || undefined,
            destination: dto.destination?.trim() || undefined,
            vendorId: target ? target.id : undefined,
            status: 'open',
          }),
        );
      } catch (e) {
        if (
          e instanceof QueryFailedError &&
          (e as QueryFailedError & { code?: string }).code === '23505'
        )
          continue;
        throw e;
      }
    }
    if (!saved)
      throw new BadRequestException('ماقدرناش ننشئ طلب الخدمة — حاول مرة أخرى');
    const customer = await this.users.findOne({ where: { id: user.id } });
    const reqData = {
      serviceRequestId: saved.id,
      requestNumber: saved.requestNumber,
      customerId: user.id,
      customerName: customer?.fullName ?? null,
      customerTitle: customer
        ? titledCustomerName(
            normalizeGender(customer.gender),
            customer.fullName,
          )
        : null,
      type: saved.type,
      area: saved.area,
    };
    await this.notifyAdmins(
      'service_request',
      'طلب خدمة منزلية جديد',
      `طلب خدمة جديد (${saved.type}) من «${titledCustomerNameStandalone(normalizeGender(customer?.gender), customer?.fullName)}» — ${saved.area} — ${saved.requestNumber}`,
      reqData,
    );
    // Type-matching vendors: same match as offersFor/listVendor — an
    // approved vendor in the request type's categories (home-services
    // AND transport — a نقل request notifies transport vendors too)
    // whose service products name the type.
    try {
      const cats = await this.categories.find({
        where: this.categorySlugsForType(saved.type).map((slug) => ({ slug })),
      });
      if (cats.length) {
        const catIds = new Set(cats.map((c) => c.id));
        // P1-13: a TARGETED request notifies only its activity —
        // competitors never learn the customer's name/area/type.
        const vs = target
          ? [target]
          : (await this.vendors.find({ where: { status: 'approved' } })).filter(
              (v) => catIds.has(v.categoryId),
            );
        if (vs.length) {
          const serviceProducts = await this.products.find({
            where: { kind: 'service' },
          });
          const notified = new Set<string>();
          for (const v of vs) {
            if (
              !this.vendorServiceTypes(v, serviceProducts).includes(saved.type)
            )
              continue;
            if (notified.has(v.ownerId)) continue;
            notified.add(v.ownerId);
            await this.notify(
              v.ownerId,
              'service_request',
              'طلب خدمة جديد في تخصصك',
              `طلب خدمة جديد (${saved.type}) من «${titledCustomerNameStandalone(normalizeGender(customer?.gender), customer?.fullName)}» — ${saved.area} — ${saved.requestNumber}`,
              { ...reqData, vendorId: v.id, actorId: user.id },
            );
            await notifyVendorTeamWithPermShared(
              this.ds,
              (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
              v,
              ['service_requests.view', 'service_requests.manage'],
              'service_request',
              'طلب خدمة جديد في تخصصكم',
              `طلب خدمة جديد (${saved.type}) — ${saved.area} — ${saved.requestNumber}`,
              { ...reqData, vendorId: v.id },
              user.id,
            );
          }
        }
      }
    } catch {
      /* best effort — the request itself is already saved */
    }
    return this.present(saved);
  }

  async listMine(user: AuthedUser) {
    const rows = await this.requests.find({
      where: { userId: user.id },
      order: { createdAt: 'DESC' },
      take: 200,
    });
    return this.presentMany(rows);
  }

  /** Owner list. Default is the open work queue (?status=open);
   *  ?status=all lists every status. Any other status value filters
   *  to exactly that status. */
  async listAll(user: AuthedUser, status?: string) {
    // Owner, unscoped platform delegate (explicit custom-role
    // service_requests.view/manage — route code is in the customer
    // base too, so provenance decides), or scoped holder filtered
    // to his vendor only (multi-activity isolation).
    const db = await this.users.findOne({ where: { id: user.id } });
    let scopeVendorId: string | null = null;
    if (!db || db.role !== 'admin') {
      const eff = await effectivePermissions(this.ds, user);
      if (
        staffMayReadAll(eff, 'service_requests.view') ||
        staffMayReadAll(eff, 'service_requests.manage')
      ) {
        scopeVendorId = null;
      } else if (
        eff.scopeVendorId &&
        eff.customRoleId &&
        ((eff.customRolePermissions ?? []).includes('service_requests.view') ||
          (eff.customRolePermissions ?? []).includes('service_requests.manage'))
      ) {
        scopeVendorId = eff.scopeVendorId;
      } else {
        throw new ForbiddenException(
          'عرض كل طلبات الخدمة لمالك المنصة أو موظف ممنوح صلاحية طلبات الخدمة بس',
        );
      }
    }
    const wanted = status ?? 'open';
    const rows = await this.requests.find({
      where: {
        ...(wanted === 'all' ? {} : { status: wanted as ServiceRequestStatus }),
        ...(scopeVendorId ? { vendorId: scopeVendorId } : {}),
      },
      order: { createdAt: 'DESC' },
      take: 200,
    });
    return this.presentMany(rows);
  }

  /** The caller's matching requests: only requests whose type is one
   *  of the service types his APPROVED home-services or transport
   *  vendors offer (R35 D-22 — was home-services only), plus any
   *  request targeted at one of his vendors (targeted requests are
   *  his even when the type text would not otherwise match). The
   *  owner sees everything here too (he owns the queue). */
  async listVendor(user: AuthedUser) {
    const db = await this.users.findOne({ where: { id: user.id } });
    if (!db) throw new NotFoundException('المستخدم غير موجود');
    if (db.role === 'admin') return this.listAll(user, 'all');
    const mine = await this.myServiceVendors(user.id);
    if (!mine.length) return [];
    const myIds = new Set(mine.map((v) => v.id));
    const serviceProducts = await this.products.find({
      where: { kind: 'service' },
    });
    const types = new Set<string>();
    for (const v of mine) {
      for (const t of this.vendorServiceTypes(v, serviceProducts)) types.add(t);
    }
    const open = await this.requests.find({
      where: [
        { status: 'open' },
        { status: In(['accepted', 'assigned', 'confirmed']) },
      ],
      order: { createdAt: 'DESC' },
      take: 500,
    });
    const rows = open.filter(
      (r) =>
        (r.status === 'open' &&
          ((r.vendorId && myIds.has(r.vendorId)) ||
            (!r.vendorId && types.has(r.type)))) ||
        // Gap-ops B: a request pinned to one of my activities stays
        // in my inbox until done/cancelled so I can finish it —
        // and only mine: another activity's pinned job never shows.
        (r.status !== 'open' && !!r.vendorId && myIds.has(r.vendorId)),
    );
    return this.presentMany(rows.slice(0, 200));
  }

  /** R35 (D-46): a matching vendor submits a price quote on one open
   *  request — one of his own kind='service' products + his price for
   *  this job. One open quote per vendor per request (a second quote
   *  is a 409 — edit the product price instead of spamming quotes).
   *  The request must still be quotable (open / accepted / assigned);
   *  a confirmed/done/cancelled request takes no quotes. */
  async submitQuote(user: AuthedUser, requestId: string, dto: CreateQuoteDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(requestId))
      throw new NotFoundException('طلب الخدمة غير موجود');
    const r = await this.requests.findOne({ where: { id: requestId } });
    if (!r) throw new NotFoundException('طلب الخدمة غير موجود');
    // Gap-ops B (2026-12-17): quotes compete only while the request
    // is open. Once a vendor accepted/assigned it, the job is pinned
    // to his activity and quoting closes (open quotes are withdrawn
    // at acceptance). An accepted/assigned row with NO pinned vendor
    // (owner-moved / legacy) stays quotable — nobody holds the job.
    if (!(
      r.status === 'open' ||
      ((r.status === 'accepted' || r.status === 'assigned') && !r.vendorId)
    )) {
      throw new BadRequestException(
        `ماينفعش تقدّم عرض سعر وطلبك حالته «${r.status}»`,
      );
    }
    const db = await this.users.findOne({ where: { id: user.id } });
    if (!db) throw new NotFoundException('المستخدم غير موجود');
    if (db.role !== 'admin') {
      // R35 merge: category-aware matching (F-Transport) — NOT
      // matchingTypesFor (home-services only): a transport / mobile /
      // events vendor quotes on his own category's requests too.
      const mine = await this.myServiceVendors(user.id);
      const serviceProducts = await this.products.find({
        where: { kind: 'service' },
      });
      const types = new Set<string>();
      for (const v of mine) {
        for (const t of this.vendorServiceTypes(v, serviceProducts))
          types.add(t);
      }
      if (!types.has(r.type)) {
        throw new ForbiddenException('الطلب ده مش لنوع خدمة من خدماتك');
      }
    }
    // R55: a non-UUID productId must 400 like an unknown product UUID here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(dto.productId))
      throw new BadRequestException(
        'منتج عرض السعر لازم يكون من منتجات خدماتك',
      );
    if (String(r.date).slice(0, 10) < cairoDayStr(new Date())!) {
      throw new BadRequestException('تاريخ الطلب فات — ماينفعش عرض سعر عليه');
    }
    const product = await this.products.findOne({
      where: { id: dto.productId },
    });
    if (!product || product.kind !== 'service' || !product.isAvailable) {
      throw new BadRequestException(
        'منتج عرض السعر لازم يكون من منتجات خدماتك',
      );
    }
    // A targeted/pinned request takes quotes only from its activity.
    if (r.vendorId && product.vendorId !== r.vendorId) {
      throw new ForbiddenException('الطلب ده موجّه لنشاط تاني');
    }
    if (db.role !== 'admin') {
      const mine = await this.myServiceVendors(user.id);
      if (!mine.some((v) => v.id === product.vendorId)) {
        throw new ForbiddenException(
          'منتج عرض السعر لازم يكون تابع لنشاط من أنشطتك',
        );
      }
    }
    // تجميد النشاط: عرض سعر كتابة جانب تاجر — قراءة فقط وقت التجميد.
    // P2-10: even an admin-submitted quote needs an approved,
    // unfrozen activity behind it.
    {
      const quoteVendor = await this.vendors.findOne({
        where: { id: product.vendorId },
      });
      if (!quoteVendor || quoteVendor.status !== 'approved') {
        throw new BadRequestException('النشاط لازم يكون معتمدًا');
      }
      assertActivityNotFrozen(quoteVendor);
    }
    if (!(dto.price > 0))
      throw new BadRequestException('سعر العرض لازم يكون أكبر من صفر');
    assertMoneyCap(dto.price, 'سعر العرض'); // R4-D462 decimal(10,2) ceiling
    // Workflows rerun (2026-12-14): the duplicate check was
    // check-then-insert with no lock and no unique index — two
    // concurrent submits from the same vendor both passed and left
    // two open quotes on one request. Serialise per request+vendor
    // (advisory xact lock, same pattern as courier upsert) and
    // re-check the request is still quotable under the lock, so a
    // quote cannot land on a request cancelled/confirmed meanwhile.
    const saved = await this.ds.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `svc-quote:${requestId}:${product.vendorId}`,
      ]);
      // Row-lock the request itself: the advisory lock only serialises
      // quote-vs-quote; without FOR UPDATE a concurrent cancel/confirm
      // (conditional update in update()/choose-quote) could commit
      // between this read and the insert, landing a quote on a closed
      // request. With the lock the transition waits, then re-checks.
      const fresh = await tx.findOne(ServiceRequest, {
        where: { id: requestId },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        !fresh ||
        !(
          fresh.status === 'open' ||
          ((fresh.status === 'accepted' || fresh.status === 'assigned') &&
            !fresh.vendorId)
        ) ||
        (fresh.vendorId && fresh.vendorId !== product.vendorId)
      ) {
        throw new BadRequestException(
          `ماينفعش تقدّم عرض سعر وطلبك حالته «${fresh?.status ?? r.status}»`,
        );
      }
      const existing = await tx.findOne(ServiceRequestQuote, {
        where: { requestId, vendorId: product.vendorId, status: 'open' },
      });
      if (existing)
        throw new ConflictException('عندك عرض سعر مفتوح على الطلب ده أصلًا');
      return tx.save(
        tx.create(ServiceRequestQuote, {
          requestId,
          vendorId: product.vendorId,
          productId: product.id,
          price: dto.price,
          note: dto.note?.trim() || undefined,
          status: 'open',
        }),
      );
    });
    // Workflows rerun (2026-12-14): a new quote notified NOBODY
    // (stale R35 HOOK — the notify helper landed long ago), so the
    // customer never learned an offer arrived on his request and
    // no SSE instant update fired either. Tell the customer (the
    // concerned party) and the owner; the quoting vendor is the
    // actor and needs no bell for his own action.
    const quoteVendor = await this.vendors.findOne({
      where: { id: product.vendorId },
    });
    const quoteData = {
      serviceRequestId: requestId,
      requestNumber: r.requestNumber,
      quoteId: saved.id,
      vendorId: product.vendorId,
      merchantName: quoteVendor?.nameAr ?? null,
      customerId: r.userId,
      type: r.type,
      price: Number(dto.price),
    };
    if (r.userId !== user.id) {
      await this.notify(
        r.userId,
        'service_request',
        'وصل عرض سعر جديد على طلبك',
        `قدّم «${quoteVendor?.nameAr ?? 'نشاط'}» عرض سعر ${Number(dto.price)} جنيه على طلب الخدمة «${r.type}» (${r.requestNumber}) — افتح الطلب لاختيار العرض المناسب`,
        quoteData,
      );
    }
    await this.notifyAdmins(
      'service_request',
      'عرض سعر جديد على طلب خدمة',
      `قدّم «${quoteVendor?.nameAr ?? 'نشاط'}» عرض سعر ${Number(dto.price)} جنيه على طلب الخدمة «${r.type}» (${r.requestNumber})`,
      quoteData,
      [user.id],
    );
    return (await this.presentQuotes(requestId)).find((q) => q.id === saved.id);
  }

  async update(user: AuthedUser, id: string, dto: UpdateServiceRequestDto) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الخدمة غير موجود');
    const r = await this.requests.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الخدمة غير موجود');
    const db = await this.users.findOne({ where: { id: user.id } });
    if (!db) throw new NotFoundException('المستخدم غير موجود');
    const isOwner = db.role === 'admin';
    const isMine = r.userId === user.id;
    const allowed = SERVICE_REQUEST_TRANSITIONS[r.status] ?? [];
    if (!allowed.includes(dto.status)) {
      throw new BadRequestException(
        `ماينفعش تنقل طلب حالته «${r.status}» لحالة «${dto.status}»`,
      );
    }
    // Who may move it where: the owner anywhere legal; the customer
    // cancels his own or confirms it (offer chosen, bookingId
    // attached); a matching vendor accepts/assigns it — and marks it
    // done once the work is finished (W4 audit 2026-12-06, 4.11:
    // before this, NOBODY but the owner could set 'done', so a
    // finished job stalled at 'accepted'/'confirmed' unless the
    // owner closed it by hand. The F15 suite pins the rule as
    // 'owner/vendor only' — the customer may NOT mark done — so the
    // vendor, not the customer, closes the job). A vendor confirming
    // or a customer accepting someone else's request is a 403, never
    // a silent no-op. REJECT (R35 D-22): a vendor may cancel — i.e.
    // decline — ONLY a request targeted at him (r.vendorId is one of
    // his vendors). A broadcast request has no per-vendor reject:
    // one vendor cancelling it would close the job for every other
    // matching vendor, so a vendor who will not take a broadcast job
    // simply does not accept it.
    // Gap-ops B (2026-12-17): accepting/assigning a broadcast
    // request PINS it to the accepting activity (vendorId). Before,
    // acceptance wrote no vendorId, so any other matching vendor
    // could assign/finish a job someone else had accepted.
    let pinVendorId: string | null = null;
    if (
      isOwner &&
      dto.vendorId &&
      !isMine &&
      ['accepted', 'assigned'].includes(dto.status)
    ) {
      if (r.vendorId && r.vendorId !== dto.vendorId) {
        throw new BadRequestException('الطلب ده مثبّت على نشاط تاني خلاص');
      }
      if (!r.vendorId) {
        if (!UUID_RE.test(dto.vendorId))
          throw new BadRequestException('النشاط لازم يكون معتمدًا');
        const target = await this.vendors.findOne({
          where: { id: dto.vendorId },
        });
        if (!target || target.status !== 'approved') {
          throw new BadRequestException('النشاط لازم يكون معتمدًا');
        }
        const cats = await this.categories.find({
          where: this.categorySlugsForType(r.type).map((slug) => ({ slug })),
        });
        const serviceProducts = await this.products.find({
          where: { kind: 'service' },
        });
        if (
          !cats.some((c) => c.id === target.categoryId) ||
          !this.vendorServiceTypes(target, serviceProducts).includes(r.type)
        ) {
          throw new BadRequestException(
            'النشاط ده مش بيقدم نوع الخدمة المطلوب',
          );
        }
        pinVendorId = target.id;
      }
    }
    if (!isOwner) {
      if (!isMine) {
        // تجميد النشاط: تحريك التاجر لطلب خدمة كتابة نشاط؛ العميل
        // يلغي/يؤكد طلبه والمالك يحرّك عادي. الموجّه: نشاطه؛
        // المذاع: لو كل أنشطة خدماته مجمّدة ما يقبلش شغل جديد.
        const mineFrozen = await this.myServiceVendors(user.id);
        if (r.vendorId) {
          const targetVendor = mineFrozen.find((v) => v.id === r.vendorId);
          if (targetVendor) assertActivityNotFrozen(targetVendor);
        } else if (
          mineFrozen.length &&
          mineFrozen.every((v) => isActivityFrozen(v))
        ) {
          assertActivityNotFrozen(mineFrozen[0]);
        }
      }
      if (isMine) {
        if (!['cancelled', 'confirmed'].includes(dto.status)) {
          throw new ForbiddenException('العميل يقدر يلغي أو يؤكد طلبه هو بس');
        }
      } else {
        const mine = await this.myServiceVendors(user.id);
        const myIds = new Set(mine.map((v) => v.id));
        if (r.vendorId) {
          // Targeted request: ONLY its vendor may touch it — a
          // vendor who merely matches the type text may not accept
          // a job addressed to someone else.
          if (!myIds.has(r.vendorId)) {
            throw new ForbiddenException('الطلب ده موجّه لنشاط تاني');
          }
          if (
            !['accepted', 'assigned', 'done', 'cancelled'].includes(dto.status)
          ) {
            throw new ForbiddenException(
              'النشاط المستهدف يقدر يقبل الطلب أو يسنده أو يعلّمه منجز أو يرفضه بس',
            );
          }
        } else {
          if (!['accepted', 'assigned', 'done'].includes(dto.status)) {
            throw new ForbiddenException(
              'قبول طلب الخدمة لنشاط مطابق لنوع الخدمة بس',
            );
          }
          const serviceProducts = await this.products.find({
            where: { kind: 'service' },
          });
          const candidates = mine.filter((v) =>
            this.vendorServiceTypes(v, serviceProducts).includes(r.type),
          );
          if (!candidates.length) {
            throw new ForbiddenException('الطلب ده مش لنوع خدمة من خدماتك');
          }
          if (['accepted', 'assigned', 'done'].includes(dto.status)) {
            if (dto.vendorId) {
              const chosen = candidates.find((v) => v.id === dto.vendorId);
              if (!chosen) {
                throw new ForbiddenException(
                  'النشاط المحدد مش من أنشطتك المطابقة لنوع الخدمة',
                );
              }
              assertActivityNotFrozen(chosen);
              pinVendorId = chosen.id;
            } else if (candidates.length === 1) {
              pinVendorId = candidates[0].id;
            } else if (dto.status !== 'done') {
              // Several of his activities match: pinning the wrong
              // one would hand the job (and its reports) to the
              // wrong activity — the inbox sends its business id.
              throw new BadRequestException(
                'عندك أكتر من نشاط مطابق لنوع الخدمة — حدد النشاط اللي هيستلم الطلب',
              );
            }
          }
        }
      }
    }
    // Workflows rerun (2026-12-14): dto.bookingId was attached
    // unchecked — a customer could pin ANOTHER customer's booking
    // on his request (and the vendor notification below then
    // resolved that booking's vendor). A booking may only be
    // attached by its own customer.
    // P1-14: the request<->booking link is validated as a whole:
    // vendor may not set it, it may not change once set, the
    // booking must be the customer's, live, for a service product,
    // of the pinned activity (or it pins it), and unique per
    // request.
    if (dto.bookingId && !isOwner && !isMine) {
      throw new ForbiddenException('ربط الحجز بالطلب للعميل أو مالك المنصة بس');
    }
    if (dto.bookingId && r.bookingId && r.bookingId !== dto.bookingId) {
      throw new BadRequestException(
        'الطلب مربوط بحجز تاني خلاص — ماينفعش تغيير الربط',
      );
    }
    let linkedBooking: {
      userId: string;
      vendorId: string | null;
      productId: string | null;
      status: string;
      paymentStatus: string;
      date: string;
    } | null = null;
    const effectiveBookingId = dto.bookingId || r.bookingId || null;
    if (effectiveBookingId) {
      if (!UUID_RE.test(effectiveBookingId))
        throw new BadRequestException('معرّف الحجز غير صحيح');
      const bkRows = await this.ds.query<
        Array<{
          userId: string;
          vendorId: string | null;
          productId: string | null;
          status: string;
          paymentStatus: string;
          date: string;
        }>
      >(
        'SELECT "userId", "vendorId", "productId", status, "paymentStatus", date::text AS date FROM bookings WHERE id = $1',
        [effectiveBookingId],
      );
      if (!bkRows?.length)
        throw new BadRequestException('الحجز المرتبط غير موجود');
      linkedBooking = bkRows[0];
      if (linkedBooking.userId !== r.userId) {
        throw new ForbiddenException(
          'الحجز المرتبط لازم يكون حجز صاحب الطلب نفسه',
        );
      }
      if (dto.bookingId) {
        if (
          !['confirmed', 'awaiting_payment_confirmation'].includes(
            linkedBooking.status,
          )
        ) {
          throw new BadRequestException(
            'الحجز المرتبط لازم يكون نشطًا (مؤكد أو مستني تأكيد الدفع)',
          );
        }
        if (r.vendorId && linkedBooking.vendorId !== r.vendorId) {
          throw new BadRequestException(
            'الحجز المرتبط مش تابع للنشاط المثبّت على الطلب',
          );
        }
        if (linkedBooking.productId) {
          const prod = await this.products.findOne({
            where: { id: linkedBooking.productId },
          });
          if (!prod || prod.kind !== 'service') {
            throw new BadRequestException('الحجز المرتبط لازم يكون حجز خدمة');
          }
        }
        const other = await this.requests.findOne({
          where: { bookingId: dto.bookingId },
        });
        if (other && other.id !== r.id) {
          throw new BadRequestException('الحجز ده مربوط بطلب خدمة تاني خلاص');
        }
        if (!r.vendorId && linkedBooking.vendorId)
          pinVendorId = linkedBooking.vendorId;
      }
    }
    // Confirming needs a real booking behind it — confirming an
    // open broadcast with no booking withdrew every quote and
    // stranded the customer with no job and no offers.
    if (dto.status === 'confirmed' && !effectiveBookingId) {
      throw new BadRequestException(
        'تأكيد الطلب لازم يكون باختيار عرض وإنشاء حجز — مفيش تأكيد من غير حجز',
      );
    }
    // Cancelling a request whose booking is live must go through
    // the booking (it owns the refund); the booking cancel then
    // flips this request to cancelled.
    if (
      dto.status === 'cancelled' &&
      linkedBooking &&
      ['confirmed', 'awaiting_payment_confirmation'].includes(
        linkedBooking.status,
      )
    ) {
      throw new BadRequestException(
        'الطلب مربوط بحجز نشط — ألغِ الحجز المرتبط الأول (الاسترداد بيتم من هناك) وهيتلغي الطلب معاه',
      );
    }
    // Done only once the job day arrived and its booking is not
    // still awaiting payment (cash pending_cod after the job is
    // fine — paid on site).
    if (dto.status === 'done') {
      const today = cairoDayStr(new Date())!;
      if (String(r.date).slice(0, 10) > today) {
        throw new BadRequestException(
          'ماينفعش تعليم الطلب منجز قبل يوم التنفيذ',
        );
      }
      if (linkedBooking) {
        if (String(linkedBooking.date).slice(0, 10) > today) {
          throw new BadRequestException(
            'ماينفعش تعليم الطلب منجز قبل يوم الحجز المرتبط',
          );
        }
        if (linkedBooking.status === 'awaiting_payment_confirmation') {
          throw new BadRequestException(
            'الحجز المرتبط لسه مستني تأكيد الدفع — ماينفعش تعليم الطلب منجز',
          );
        }
        if (['cancelled', 'no_show'].includes(linkedBooking.status)) {
          throw new BadRequestException(
            'الحجز المرتبط ملغي/عدم حضور — الطلب يتلغي مش يتعلم منجز',
          );
        }
      }
    }
    // Workflows rerun (2026-12-14): plain save(r) let two
    // concurrent transitions both pass the map check on the same
    // stale status — last writer won (e.g. vendor 'done' over a
    // customer 'cancelled', both sides notified contradictory
    // outcomes). Conditional claim on the status read above:
    // exactly one transition lands, the loser gets an Arabic 409
    // and sends no notifications.
    const statusBefore = r.status;
    const claim = await this.requests.update(
      // Pinning claims the still-unpinned row too: two vendors
      // racing to accept/assign an owner-moved (accepted, unpinned)
      // request — exactly one pins it, the loser 409s.
      pinVendorId
        ? { id: r.id, status: statusBefore, vendorId: IsNull() }
        : { id: r.id, status: statusBefore },
      {
        status: dto.status,
        ...(pinVendorId ? { vendorId: pinVendorId } : {}),
        ...(dto.bookingId !== undefined
          ? { bookingId: dto.bookingId || null }
          : {}),
      },
    );
    if (!claim.affected) {
      const fresh = await this.requests.findOne({ where: { id: r.id } });
      throw new ConflictException(
        `تغيّرت حالة الطلب — حالته دلوقتي «${fresh?.status ?? statusBefore}»، حدّث الصفحة وحاول مرة أخرى`,
      );
    }
    r.status = dto.status;
    if (pinVendorId) r.vendorId = pinVendorId;
    if (dto.bookingId !== undefined) r.bookingId = dto.bookingId || null;
    // Gap-ops B: quote competition ends when the job is pinned to
    // an activity or reaches confirmed/done/cancelled — no quote
    // stays 'open' on a taken/closed request. (Submit/choose also
    // re-check the pinned/closed shape, so a race cannot land a
    // quote or a choose in the window before this update.)
    if (
      pinVendorId ||
      ['confirmed', 'done', 'cancelled'].includes(dto.status)
    ) {
      await this.quotes.update(
        { requestId: r.id, status: 'open' },
        { status: 'withdrawn' },
      );
    }
    const saved = r;
    // F32 (notifs-matrix): a status change created NO notification at
    // all — a vendor accepting / finishing a job told the customer
    // nothing, and a customer cancelling told the vendor nothing.
    // Tell the counterparty (and the owner on a customer cancel):
    // vendor/owner-driven change -> the customer; customer-driven
    // change -> the targeted vendor (or the booking's vendor when the
    // request was broadcast and a quote was chosen).
    try {
      const _f32cust = await this.users.findOne({ where: { id: r.userId } });
      const _f32target = r.vendorId
        ? await this.vendors.findOne({ where: { id: r.vendorId } })
        : null;
      const _f32base = {
        requestId: saved.id,
        customerId: r.userId,
        customerName: _f32cust?.fullName ?? null,
        merchantName: _f32target?.nameAr ?? null,
        vendorId: r.vendorId ?? null,
        status: dto.status,
      };
      if (isMine || isOwner) {
        // Customer cancelled / confirmed, or the owner moved it: the
        // vendor on the job hears it; the customer hears owner moves.
        let _f32vid = r.vendorId ?? null;
        let _f32vname = _f32target?.nameAr ?? null;
        if (!_f32vid && dto.bookingId && UUID_RE.test(dto.bookingId)) {
          const _f32bk = await this.ds.query<
            Array<{ vendorId: string | null }>
          >('SELECT "vendorId" FROM bookings WHERE id = $1', [dto.bookingId]);
          _f32vid = _f32bk?.[0]?.vendorId ?? null;
          if (_f32vid)
            _f32vname =
              (await this.vendors.findOne({ where: { id: _f32vid } }))
                ?.nameAr ?? null;
        }
        const _f32vendorRow = _f32vid
          ? await this.vendors.findOne({ where: { id: _f32vid } })
          : null;
        if (isMine && dto.status === 'cancelled') {
          if (_f32vendorRow) {
            await this.notify(
              _f32vendorRow.ownerId,
              'service_request',
              'ألغى العميل طلب خدمة',
              `ألغى العميل «${_f32cust?.fullName ?? 'عميل'}» طلب الخدمة «${r.type}»`,
              {
                ..._f32base,
                vendorId: _f32vid,
                merchantName: _f32vname,
                actorId: user.id,
              },
            );
            await notifyVendorTeamWithPermShared(
              this.ds,
              (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
              _f32vendorRow,
              ['service_requests.view', 'service_requests.manage'],
              'service_request',
              'ألغى العميل طلب خدمة',
              `ألغى العميل «${_f32cust?.fullName ?? 'عميل'}» طلب الخدمة «${r.type}»`,
              { ..._f32base, vendorId: _f32vid, merchantName: _f32vname },
              user.id,
            );
          }
          await this.notifyAdmins(
            'service_request',
            'ألغى عميل طلب خدمة',
            `ألغى العميل «${_f32cust?.fullName ?? 'عميل'}» طلب الخدمة «${r.type}»`,
            _f32base,
          );
        } else if (isMine && dto.status === 'confirmed') {
          if (_f32vendorRow) {
            await this.notify(
              _f32vendorRow.ownerId,
              'service_request',
              'أكّد العميل طلب الخدمة',
              `أكّد العميل «${_f32cust?.fullName ?? 'عميل'}» طلب الخدمة «${r.type}» — تم اختيار عرضك`,
              {
                ..._f32base,
                vendorId: _f32vid,
                merchantName: _f32vname,
                actorId: user.id,
              },
            );
            await notifyVendorTeamWithPermShared(
              this.ds,
              (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
              _f32vendorRow,
              ['service_requests.view', 'service_requests.manage'],
              'service_request',
              'أكّد العميل طلب الخدمة',
              `أكّد العميل «${_f32cust?.fullName ?? 'عميل'}» طلب الخدمة «${r.type}»`,
              { ..._f32base, vendorId: _f32vid, merchantName: _f32vname },
              user.id,
            );
          }
        } else if (isOwner) {
          await this.notify(
            r.userId,
            'service_request',
            'تحديث على طلب الخدمة',
            `حدّث مالك المنصة طلب الخدمة «${r.type}» إلى: ${statusAr(dto.status)}`,
            { ..._f32base, senderName: 'مالك المنصة', actorId: user.id },
          );
          if (_f32vendorRow && _f32vendorRow.ownerId !== user.id) {
            await this.notify(
              _f32vendorRow.ownerId,
              'service_request',
              'تحديث على طلب خدمة',
              `حدّث مالك المنصة طلب الخدمة «${r.type}» إلى: ${statusAr(dto.status)}`,
              {
                ..._f32base,
                vendorId: _f32vid,
                merchantName: _f32vname,
                actorId: user.id,
              },
            );
          }
          if (_f32vendorRow) {
            await notifyVendorTeamWithPermShared(
              this.ds,
              (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
              _f32vendorRow,
              ['service_requests.view', 'service_requests.manage'],
              'service_request',
              'تحديث على طلب خدمة',
              `حدّث مالك المنصة طلب الخدمة «${r.type}» إلى: ${statusAr(dto.status)}`,
              { ..._f32base, vendorId: _f32vid, merchantName: _f32vname },
              user.id,
            );
          }
        }
      } else {
        // A vendor moved it: the customer hears the outcome, FROM the business.
        const _f32mine = await this.myServiceVendors(user.id);
        const _f32actor = _f32target ?? _f32mine[0] ?? null;
        const _f32title =
          dto.status === 'accepted'
            ? 'قبل صاحب النشاط طلب الخدمة'
            : dto.status === 'assigned'
              ? 'تم إسناد طلب الخدمة'
              : dto.status === 'done'
                ? 'تم تنفيذ طلب الخدمة'
                : dto.status === 'cancelled'
                  ? 'اعتذر صاحب النشاط عن طلب الخدمة'
                  : 'تحديث على طلب الخدمة';
        const _f32body =
          dto.status === 'accepted'
            ? `قبل «${_f32actor?.nameAr ?? 'صاحب النشاط'}» طلب الخدمة «${r.type}» — سيتواصل معك`
            : dto.status === 'assigned'
              ? `تم إسناد طلب الخدمة «${r.type}» إلى فني من «${_f32actor?.nameAr ?? 'النشاط'}»`
              : dto.status === 'done'
                ? `أكّد «${_f32actor?.nameAr ?? 'صاحب النشاط'}» تنفيذ طلب الخدمة «${r.type}»`
                : dto.status === 'cancelled'
                  ? `اعتذر «${_f32actor?.nameAr ?? 'صاحب النشاط'}» عن طلب الخدمة «${r.type}» — يمكنك طلب خدمة من نشاط آخر`
                  : `حدّث «${_f32actor?.nameAr ?? 'صاحب النشاط'}» طلب الخدمة «${r.type}» إلى: ${statusAr(dto.status)}`;
        await this.notify(r.userId, 'service_request', _f32title, _f32body, {
          ..._f32base,
          merchantName: _f32actor?.nameAr ?? _f32target?.nameAr ?? null,
          vendorId: _f32actor?.id ?? r.vendorId ?? null,
          actorId: user.id,
        });
        if (_f32actor) {
          if (_f32actor.ownerId !== user.id) {
            await this.notify(
              _f32actor.ownerId,
              'service_request',
              'تحديث على طلب خدمة',
              `اتحدّث طلب الخدمة «${r.type}» إلى: ${statusAr(dto.status)}`,
              {
                ..._f32base,
                vendorId: _f32actor.id,
                merchantName: _f32actor.nameAr,
                actorId: user.id,
              },
            );
          }
          await notifyVendorTeamWithPermShared(
            this.ds,
            (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
            _f32actor,
            ['service_requests.view', 'service_requests.manage'],
            'service_request',
            'تحديث على طلب خدمة',
            `اتحدّث طلب الخدمة «${r.type}» إلى: ${statusAr(dto.status)}`,
            {
              ..._f32base,
              vendorId: _f32actor.id,
              merchantName: _f32actor.nameAr,
            },
            user.id,
          );
        }
      }
    } catch {
      /* best-effort only — the status change already landed */
    }
    return this.present(saved);
  }

  /** R64 (D1-6) — owner-only hard delete of one service request (no
   *  delete route existed). The vendor quotes on it go first (by
   *  requestId — ServiceRequestQuote.requestId, not serviceRequestId),
   *  then the request itself, in one transaction. No status guard:
   *  a chosen quote's booking (if one was created) survives — the
   *  booking is its own record with its own delete. */
  async deleteServiceRequest(id: string, admin: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('طلب الخدمة غير موجود');
    const r = await this.requests.findOne({ where: { id } });
    if (!r) throw new NotFoundException('طلب الخدمة غير موجود');
    // Own-activity delegation: explicit service_requests.delete team
    // grant at THIS request's vendor passes; a broadcast
    // (vendor-less) request or another activity = 403.
    // Owner / platform delegate unchanged.
    await assertOwnerOrGrantedForVendor(this.ds, admin, r.vendorId ?? null, [
      'service_requests.delete',
    ]);
    const { requestNumber, type, status } = r;
    await this.ds.transaction(async (tx) => {
      await tx.getRepository(ServiceRequestQuote).delete({ requestId: id });
      await tx.getRepository(ServiceRequest).delete({ id });
    });
    const actor = await this.users.findOne({ where: { id: admin.id } });
    await this.audit.save(
      this.audit.create({
        actorId: admin.id,
        actorName: actor?.fullName ?? null,
        action: 'service_request.deleted',
        resourceType: 'service_request',
        resourceId: id,
        resourceName: requestNumber,
        details: { requestNumber, type, status },
      }),
    );
    return { deleted: true, serviceRequestId: id, requestNumber };
  }
}

@Controller('service-requests')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ServiceRequestsController {
  constructor(private svc: ServiceRequestsService) {}

  @RequirePermissions('service_requests.create')
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateServiceRequestDto,
  ) {
    return this.svc.create(u, dto);
  }
  @RequirePermissions('service_requests.view')
  @Get('mine')
  mine(@CurrentUser() u: AuthedUser) {
    return this.svc.listMine(u);
  }
  /** Static routes before :id (same pattern as /orders/mine): 'mine',
   *  'vendor' and the owner list must not fall through to @Get(':id')
   *  and 500 on a uuid cast. */
  @RequirePermissions('service_requests.view')
  @Get('vendor')
  vendor(@CurrentUser() u: AuthedUser) {
    return this.svc.listVendor(u);
  }
  @RequirePermissions('service_requests.view')
  @Get()
  all(@CurrentUser() u: AuthedUser, @Query('status') status?: string) {
    return this.svc.listAll(u, status);
  }
  @RequirePermissions('service_requests.view')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateServiceRequestDto,
  ) {
    return this.svc.update(u, id, dto);
  }
  /** R35 (D-46) — a matching vendor submits a price quote on a request. */
  @RequirePermissions('service_requests.manage')
  @Post(':id/quotes')
  submitQuote(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateQuoteDto,
  ) {
    return this.svc.submitQuote(u, id, dto);
  }
  /** R64 (D1-6) — owner-only hard delete of one service request. */
  @RequirePermissions('service_requests.delete')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.deleteServiceRequest(id, u);
  }
}

@Module({
  imports: [
    PushModule,
    TypeOrmModule.forFeature([
      ServiceRequest,
      ServiceRequestQuote,
      User,
      Vendor,
      Product,
      Category,
      Notification,
      AuditLog,
    ]),
  ],
  providers: [ServiceRequestsService],
  controllers: [ServiceRequestsController],
  exports: [ServiceRequestsService],
})
export class ServiceRequestsModule {}
