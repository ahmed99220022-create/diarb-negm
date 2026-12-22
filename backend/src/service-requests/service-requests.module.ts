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
//   DELETE/PATCH /service-requests/:id/quotes/:quoteId  withdraw/edit quote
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
  HttpException,
  ValidationPipe,
} from '@nestjs/common';
import { prepareNotification, statusAr } from '../notification-copy';
import { fillRowsWithStaleMask } from '../content-i18n';
import {
  pickFields,
  SERVICE_REQUEST_PRE_ASSIGN_FIELDS,
  SERVICE_REQUEST_FULL_FIELDS,
} from '../presenter-allowlist';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import {
  Repository,
  DataSource,
  QueryFailedError,
  In,
  IsNull,
  LessThan,
  LessThanOrEqual,
  MoreThanOrEqual,
  ILike,
} from 'typeorm';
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
  VendorTeamMember,
  AuditLog,
  AppConfig,
} from '../entities';
import { assertOwnerOptionEnabled } from '../owner-options';
import { redactLogString } from '../observability';
import { PushModule, PushService } from '../push/push.module';
import {
  dispatchWorkMirror,
  notifyVendorTeamWithPermShared,
  stampNotificationEventKey,
} from '../company-notify';
import type { ServiceRequestStatus } from '../entities';
import { JwtAuthGuard, CurrentUser, dayStr } from '../common';
import {
  activationPowersOn,
  normalizePendingTerms,
} from '../vendor-activation';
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
  teamRowGrantsWithToggles,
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
  /** P2-3: replay of the same create intent returns the original. */
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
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
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
/** P2-2: edit an open quote's price/note (withdraw is DELETE). */
export class UpdateQuoteDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Max(99999999.99)
  price?: number;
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

/** P1-10: every list is paged — default 50, hard cap 100. */
export function serviceRequestPage(limit?: unknown, offset?: unknown) {
  const l = Number(limit);
  const o = Number(offset);
  return {
    take: Number.isFinite(l) && l > 0 ? Math.min(Math.floor(l), 100) : 50,
    skip: Number.isFinite(o) && o > 0 ? Math.floor(o) : 0,
  };
}
function normalizeIdemKey(k?: string | null): string | null {
  const t = (k ?? '').trim();
  return t ? t.slice(0, 128) : null;
}
/** Cairo "now" pieces for expiry checks (P2-2). */
function cairoNowParts(): { today: string; hour: number } {
  const today = cairoDayStr(new Date())!;
  const hour =
    Number(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Cairo',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(new Date()),
    ) % 24;
  return { today, hour };
}
export function serviceRequestExpired(r: {
  date: string;
  timeHour: number;
}): boolean {
  const { today, hour } = cairoNowParts();
  const d = String(r.date).slice(0, 10);
  return d < today || (d === today && r.timeHour <= hour);
}
/** ADV8 P2-S3b: one quote-expiry truth (7 days from creation) for
 *  presentation, update and idempotent replay — an expired quote
 *  can neither be chosen nor edited nor replayed as live. */
export function serviceQuoteExpired(
  q: { createdAt: Date | string },
  now: number = Date.now(),
): boolean {
  return now > new Date(q.createdAt).getTime() + 7 * 86400000;
}
/** ADV8 P2-S1b: the status every list SHOWS — a stale open request
 *  reads 'expired' everywhere, not only after its owner creates
 *  another request (the lazy flip in create). */
export function presentedServiceRequestStatus(r: {
  status: string;
  date: string;
  timeHour: number;
}): string {
  return r.status === 'open' && serviceRequestExpired(r) ? 'expired' : r.status;
}
/** Who is looking at a presented request (P1-6): a vendor sees only
 *  his own offers/quotes and no customer name until the job is his. */
export type ServiceRequestViewer =
  { kind: 'full' } | { kind: 'vendor'; vendorIds: Set<string> };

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
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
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
        redactLogString(e instanceof Error ? e.message : 'unknown'),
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

  /** P2-5: audit every lifecycle step, not only delete. Best-effort:
   *  an audit failure never undoes the transition itself. */
  private async auditEvent(
    actor: AuthedUser,
    action: string,
    r: ServiceRequest,
    details: Record<string, unknown> = {},
  ) {
    try {
      const actorRow = await this.users.findOne({ where: { id: actor.id } });
      await this.audit.save(
        this.audit.create({
          actorId: actor.id,
          actorName: actorRow?.fullName ?? null,
          action,
          resourceType: 'service_request',
          resourceId: r.id,
          resourceName: r.requestNumber,
          details: { requestNumber: r.requestNumber, type: r.type, ...details },
        }),
      );
    } catch {
      /* best effort */
    }
  }

  /** The caller's APPROVED vendors that can serve service requests:
   *  home-services + transport (R35 D-22). P1-3: a scoped employee
   *  with only service_requests.view is included for READS; writes
   *  pass needManage=true so a view-only employee's vendor set is
   *  empty and every accept/assign/done/reject 403s. */
  /** ADV9-JS P2-4: activation powers (trial/fee-change pause) gate NEW
   *  service work exactly like jobs/catalog — a powers-off activity
   *  keeps reading/finishing pinned work, but takes no new requests,
   *  offers or quotes while its storefront is inactive. */
  private vendorPowersOn(v: Vendor | null | undefined): boolean {
    if (!v) return false;
    return activationPowersOn(
      v.activationState,
      v.trialEndsAt,
      dayStr(new Date())!,
      v.status,
      normalizePendingTerms(v.pendingTerms),
    );
  }
  /** ADV9-JS P1-2: active team membership of an activity (any grant) —
   *  the self-dealing check jobs.apply already applies to the team. */
  private async isTeamMemberOf(
    userId: string,
    vendorId: string,
  ): Promise<boolean> {
    try {
      const row = await this.ds
        .getRepository(VendorTeamMember)
        .findOne({ where: { vendorId, userId } });
      return !!row && row.status !== 'inactive';
    } catch {
      return false;
    }
  }

  private async myServiceVendors(
    userId: string,
    needManage = false,
  ): Promise<Vendor[]> {
    const cats = await this.categories.find({
      where: [{ slug: 'home-services' }, { slug: 'transport' }],
    });
    const catIds = new Set(cats.map((c) => c.id));
    const mine = await this.vendors.find({
      where: { ownerId: userId, status: 'approved' },
    });
    const eff = await effectivePermissions(this.ds, {
      id: userId,
    } as AuthedUser);
    const perms = eff.customRolePermissions ?? [];
    const scopedOk = needManage
      ? perms.includes('service_requests.manage')
      : perms.some(
          (x) =>
            x === 'service_requests.view' || x === 'service_requests.manage',
        );
    if (
      eff.scopeVendorId &&
      scopedOk &&
      !mine.some((v) => v.id === eff.scopeVendorId)
    ) {
      const scoped = await this.vendors.findOne({
        where: { id: eff.scopeVendorId, status: 'approved' },
      });
      if (scoped) mine.push(scoped);
    }
    // ADV9-JS P1-1: a vendor-team grant was DEAD here — notifications
    // went to team members with service_requests.view/manage and the
    // route guard honoured the team row, but this resolver only knew
    // owners + scoped custom roles, so the granted employee saw an
    // empty inbox and every quote/accept 403'd (Ahmed's rule: a vendor
    // may grant any permission to his employees inside his own work;
    // jobs fixed the same hole in adv5 P1-7). View reads, manage writes.
    try {
      const teamRows = await this.ds
        .getRepository(VendorTeamMember)
        .find({ where: { userId } });
      for (const row of teamRows) {
        if (mine.some((v) => v.id === row.vendorId)) continue;
        const granted = needManage
          ? await teamRowGrantsWithToggles(
              this.ds,
              row,
              'service_requests.manage',
            )
          : (await teamRowGrantsWithToggles(
              this.ds,
              row,
              'service_requests.view',
            )) ||
            (await teamRowGrantsWithToggles(
              this.ds,
              row,
              'service_requests.manage',
            ));
        if (!granted) continue;
        const tv = await this.vendors.findOne({
          where: { id: row.vendorId, status: 'approved' },
        });
        if (tv) mine.push(tv);
      }
    } catch {
      /* team read failure: owner/scoped paths above still stand */
    }
    return mine.filter((v) => catIds.has(v.categoryId));
  }

  /** slug by category id for the two service-request categories. */
  private async serviceCategoryMap(): Promise<Map<string, Category>> {
    if (!this.categories?.find) return new Map();
    const cats = await this.categories.find({
      where: [{ slug: 'home-services' }, { slug: 'transport' }],
    });
    return new Map(cats.map((c) => [c.id, c]));
  }

  /** Offers for one service type, matched BY SERVICE TYPE (R-29):
   *  an AVAILABLE priced service product (kind='service') of an
   *  APPROVED, unfrozen vendor in an ACTIVE category for the type
   *  whose name/description names the type (P2-1). Cheapest first,
   *  capped. Queries are scoped by category/vendor ids (P1-10) —
   *  never "every vendor / every service product in the platform". */
  async offersFor(
    type: string,
    vendorId?: string | null,
    viewerVendorIds?: string[] | null,
  ) {
    const cats = (
      await this.categories.find({
        where: this.categorySlugsForType(type).map((slug) => ({ slug })),
      })
    ).filter((c) => c.isActive);
    if (!cats.length) return [];
    const catIds = cats.map((c) => c.id);
    // ADV9-JS-FU offers-fair: the old scan took 1000 UNORDERED
    // vendors then the 1000 cheapest products of those, so a
    // targeted vendor past row 1000 (or a matching product past
    // 1000 cheaper non-matching ones, or the viewer's own offer
    // past a one-vendor top50 flood) silently vanished. Now the
    // product scan itself is name-matched in the DB, cheapest
    // first, paged until 50 fair offers are collected (scan cap
    // 5000), vendors are resolved by the products' own ids, a
    // targeted request scopes the scan to that vendor, one vendor
    // contributes at most 3 offers, and the viewer's own offers
    // are reserved before the top50 fill.
    const like = `%${type.trim().replace(/[%_\\]/g, '\\$&')}%`;
    const base = {
      kind: 'service',
      isAvailable: true,
      ...(vendorId ? { vendorId } : {}),
    };
    const viewerSet = new Set(viewerVendorIds ?? []);
    const vById = new Map<string, Vendor | null>();
    const collected: Array<{
      name: string;
      price: number;
      vendorId: string;
      vendorName: string;
      productId: string;
    }> = [];
    const seenProducts = new Set<string>();
    const fairCount = () => {
      const perVendor = new Map<string, number>();
      let n = 0;
      for (const o of collected) {
        const c = perVendor.get(o.vendorId) ?? 0;
        if (c >= 3) continue;
        perVendor.set(o.vendorId, c + 1);
        n++;
      }
      return n;
    };
    for (let skip = 0; skip < 5000; skip += 500) {
      const products = await this.products.find({
        where: [
          { ...base, nameAr: ILike(like) },
          { ...base, description: ILike(like) },
        ],
        order: { price: 'ASC', id: 'ASC' },
        skip,
        take: 500,
      });
      if (!products.length) break;
      const fresh = products.filter((p) => !seenProducts.has(p.id));
      for (const p of fresh) seenProducts.add(p.id);
      const needVendorIds = [
        ...new Set(fresh.map((p) => p.vendorId).filter((id) => !vById.has(id))),
      ];
      if (needVendorIds.length) {
        const vendors = await this.vendors.find({
          where: {
            id: In(needVendorIds),
            status: 'approved',
            categoryId: In(catIds),
          },
        });
        for (const id of needVendorIds) vById.set(id, null);
        for (const v of vendors) vById.set(v.id, v);
      }
      for (const p of fresh) {
        const v = vById.get(p.vendorId);
        if (
          !v ||
          isActivityFrozen(v) ||
          !this.vendorPowersOn(v) ||
          (vendorId && v.id !== vendorId) ||
          !this.productNamesType(p, type)
        )
          continue;
        collected.push({
          name: p.nameAr,
          price: Number(p.price),
          vendorId: v.id,
          vendorName: v.nameAr,
          productId: p.id,
        });
      }
      if (products.length < 500 || fairCount() >= 50) break;
    }
    collected.sort((a, b) => a.price - b.price);
    const perVendor = new Map<string, number>();
    const reserved = collected.filter((o) => {
      if (!viewerSet.has(o.vendorId)) return false;
      const c = perVendor.get(o.vendorId) ?? 0;
      if (c >= 3) return false;
      perVendor.set(o.vendorId, c + 1);
      return true;
    });
    const out = [...reserved];
    for (const o of collected) {
      if (out.length >= 50) break;
      if (reserved.includes(o)) continue;
      const c = perVendor.get(o.vendorId) ?? 0;
      if (c >= 3) continue;
      perVendor.set(o.vendorId, c + 1);
      out.push(o);
    }
    return out.sort((a, b) => a.price - b.price);
  }

  /** Does this service product name the request type? «كهرباء
   *  سيارات» is car electrics, not home «كهرباء» (P1-4). */
  private productNamesType(p: Product, type: string): boolean {
    let hay = `${p.nameAr} ${p.description ?? ''}`;
    if (type === 'كهرباء') hay = hay.split('كهرباء سيارات').join(' ');
    return hay.includes(type.trim());
  }

  /** The service types one vendor offers (P1-4/P1-5): ONLY types
   *  named by his own AVAILABLE kind='service' products, and only
   *  when his category may serve that type. Vendor name/description
   *  free text no longer opens anything — stuffing the twelve type
   *  names into a description gains no requests and no customer
   *  data; a real priced service product per type is required. */
  private vendorServiceTypes(
    v: Vendor,
    serviceProducts: Product[],
    categorySlug?: string | null,
  ): string[] {
    const mine = serviceProducts.filter(
      (p) => p.vendorId === v.id && p.kind === 'service' && p.isAvailable,
    );
    return SERVICE_REQUEST_TYPES.filter(
      (t) =>
        (!categorySlug ||
          this.categorySlugsForType(t).includes(categorySlug)) &&
        mine.some((p) => this.productNamesType(p, t)),
    );
  }

  private async present(
    r: ServiceRequest,
    viewer: ServiceRequestViewer = { kind: 'full' },
  ) {
    return (await this.presentMany([r], viewer))[0];
  }

  /** P1-10: batched presentation — one query per relation for the
   *  whole page (customers, targeted vendors + owners, quotes and
   *  their vendors/products, offers per distinct type+target),
   *  never a per-row offersFor/presentQuotes cascade. P1-6: a
   *  vendor viewer gets only his own offers/quotes and no customer
   *  name/title until the request is pinned to his activity. */
  private async presentMany(
    rows: ServiceRequest[],
    viewer: ServiceRequestViewer = { kind: 'full' },
  ) {
    if (!rows.length) return [];
    // i18n8 stale-rest: stale manual twins masked for the vendor
    // counterpart; the customer author / owner full view keeps
    // text + stale marker.
    rows = await fillRowsWithStaleMask(
      this.ds,
      'service_requests',
      rows,
      viewer.kind === 'full',
    );
    const customerIds = [...new Set(rows.map((r) => r.userId))];
    const customers = await this.users.find({
      where: customerIds.map((id) => ({ id })),
    });
    const custById = new Map(customers.map((u) => [u.id, u]));
    const targetIds = [
      ...new Set(rows.map((r) => r.vendorId).filter(Boolean) as string[]),
    ];
    const targets = targetIds.length
      ? await this.vendors.find({ where: targetIds.map((id) => ({ id })) })
      : [];
    const targetById = new Map(targets.map((v) => [v.id, v]));
    // ADV9-JS-FU quotes-cap: quote history (withdraw/resubmit) was
    // loaded unbounded for the whole page — payload/DoS as it
    // accumulates, and one request's history could crowd out the
    // rest. Cap 100 per request in the DB (open first, viewer's
    // own first, newest first); bounded find fallback for fakes /
    // a failed window query. quotesTruncated flags the cap.
    // ADV9-JS-R4 quotes-truncated-truth: fetch CAP+1 as a sentinel
    // so exactly-100 is NOT flagged (nothing was hidden), and the
    // flag is per-viewer — a vendor whose own quotes all fit is
    // not told (nor leaked) that competitors flooded the request.
    const QUOTE_CAP = 100;
    let quoteRows: ServiceRequestQuote[] | null = null;
    if (typeof this.ds?.query === 'function') {
      try {
        const viewerIds = viewer.kind === 'vendor' ? [...viewer.vendorIds] : [];
        const raw: unknown = await this.ds.query(
          `SELECT id, "requestId", "vendorId", "productId", price, note,
                  status, "createdAt", rn, "__totalAll", "__totalOwn"
             FROM (
               SELECT q.*,
                      ROW_NUMBER() OVER (
                        PARTITION BY q."requestId"
                        ORDER BY (q."vendorId" = ANY($2::uuid[])) DESC,
                                 (q.status = 'open') DESC,
                                 q."createdAt" DESC, q.id DESC
                      ) AS rn,
                      COUNT(*) OVER (PARTITION BY q."requestId")
                        AS "__totalAll",
                      SUM(CASE WHEN q."vendorId" = ANY($2::uuid[])
                               THEN 1 ELSE 0 END)
                        OVER (PARTITION BY q."requestId") AS "__totalOwn"
                 FROM service_request_quotes q
                WHERE q."requestId" = ANY($1::uuid[])
             ) capped
            WHERE rn <= $3
            ORDER BY "createdAt" ASC`,
          [rows.map((r) => r.id), viewerIds, QUOTE_CAP + 1],
        );
        if (Array.isArray(raw)) quoteRows = raw as ServiceRequestQuote[];
      } catch {
        quoteRows = null;
      }
    }
    // Option-B delta (2026-12-22): viewer-scoped true total beside
    // the proven CAP+1 sentinel (no second sentinel): a vendor
    // learns only HIS count, never competitor volume.
    const quoteTotalByRequest = new Map<string, number>();
    if (quoteRows) {
      for (const q of quoteRows as Array<Record<string, unknown>>) {
        const total = viewer.kind === 'vendor' ? q.__totalOwn : q.__totalAll;
        if (typeof total === 'number' || typeof total === 'string')
          quoteTotalByRequest.set(q.requestId as string, Number(total));
      }
    } else {
      // Bounded fallback, per request and viewer-scoped: one huge
      // history must not crowd another request out of a global
      // take. Open+any merges keep the sentinel's CAP+1 priority
      // prefix (own, open, newest, id) for the flag below.
      quoteRows = [];
      for (const r of rows) {
        const scoped: Record<string, unknown> =
          viewer.kind === 'vendor'
            ? { requestId: r.id, vendorId: In([...viewer.vendorIds]) }
            : { requestId: r.id };
        const [openRows, anyRows] = await Promise.all([
          this.quotes.find({
            where: { ...scoped, status: 'open' },
            order: { createdAt: 'DESC', id: 'DESC' },
            take: QUOTE_CAP + 1,
          }),
          this.quotes.find({
            where: scoped,
            order: { createdAt: 'DESC', id: 'DESC' },
            take: QUOTE_CAP + 1,
          }),
        ]);
        const byId = new Map<string, ServiceRequestQuote>();
        for (const q of [...openRows, ...anyRows]) byId.set(q.id, q);
        const merged = [...byId.values()].sort((a, b) => {
          const own = (q: ServiceRequestQuote) =>
            viewer.kind === 'vendor' && viewer.vendorIds.has(q.vendorId)
              ? 0
              : 1;
          const open = (q: ServiceRequestQuote) =>
            q.status === 'open' ? 0 : 1;
          return (
            own(a) - own(b) ||
            open(a) - open(b) ||
            new Date(b.createdAt).getTime() -
              new Date(a.createdAt).getTime() ||
            String(b.id).localeCompare(String(a.id))
          );
        });
        const fetched = merged.slice(0, QUOTE_CAP + 1);
        quoteRows.push(...fetched);
        const visibleFetched =
          viewer.kind === 'vendor'
            ? fetched.filter((q) => viewer.vendorIds.has(q.vendorId)).length
            : fetched.length;
        let total = visibleFetched;
        try {
          if (typeof this.quotes.count === 'function')
            total = await this.quotes.count({ where: scoped });
        } catch {
          /* count unreadable: fetched lower bound stands */
        }
        quoteTotalByRequest.set(r.id, total);
      }
      quoteRows.sort(
        (a, b) =>
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
      );
    }
    // Sentinel trim: quoteRows may hold CAP+1 per request (window
    // rn, or priority-sorted fallback order). The flag counts only
    // what THIS viewer may see; display keeps the first CAP in
    // priority order (own, open, newest), then chronological.
    const quotesTruncatedByRequest = new Map<string, boolean>();
    {
      const byRequest = new Map<string, ServiceRequestQuote[]>();
      for (const q of quoteRows) {
        const list = byRequest.get(q.requestId) ?? [];
        list.push(q);
        byRequest.set(q.requestId, list);
      }
      const kept: ServiceRequestQuote[] = [];
      for (const [requestId, list] of byRequest) {
        const visible =
          viewer.kind === 'vendor'
            ? list.filter((q) => viewer.vendorIds.has(q.vendorId))
            : list;
        quotesTruncatedByRequest.set(requestId, visible.length > QUOTE_CAP);
        const ranked = [...list].sort((a, b) => {
          const rnA = Number(
            (a as unknown as Record<string, unknown>).rn ?? NaN,
          );
          const rnB = Number(
            (b as unknown as Record<string, unknown>).rn ?? NaN,
          );
          if (Number.isFinite(rnA) && Number.isFinite(rnB)) return rnA - rnB;
          const own = (q: ServiceRequestQuote) =>
            viewer.kind === 'vendor' && viewer.vendorIds.has(q.vendorId)
              ? 0
              : 1;
          const open = (q: ServiceRequestQuote) =>
            q.status === 'open' ? 0 : 1;
          return (
            own(a) - own(b) ||
            open(a) - open(b) ||
            new Date(b.createdAt).getTime() -
              new Date(a.createdAt).getTime() ||
            String(b.id).localeCompare(String(a.id))
          );
        });
        kept.push(...ranked.slice(0, QUOTE_CAP));
      }
      kept.sort(
        (a, b) =>
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
      );
      quoteRows = kept;
    }
    const qVendorIds = [...new Set(quoteRows.map((q) => q.vendorId))];
    const qProductIds = [...new Set(quoteRows.map((q) => q.productId))];
    const [qVendors, qProducts] = await Promise.all([
      qVendorIds.length
        ? this.vendors.find({ where: qVendorIds.map((id) => ({ id })) })
        : Promise.resolve([] as Vendor[]),
      qProductIds.length
        ? this.products.find({ where: qProductIds.map((id) => ({ id })) })
        : Promise.resolve([] as Product[]),
    ]);
    const qVendorById = new Map(qVendors.map((v) => [v.id, v]));
    const qProductById = new Map(qProducts.map((p) => [p.id, p]));
    const ownerIds = [
      ...new Set([...targets, ...qVendors].map((v) => v.ownerId)),
    ];
    const catIds = [
      ...new Set([...targets, ...qVendors].map((v) => v.categoryId)),
    ];
    const [owners, cats] = await Promise.all([
      ownerIds.length
        ? this.users.find({ where: ownerIds.map((id) => ({ id })) })
        : Promise.resolve([] as User[]),
      catIds.length
        ? this.categories.find({ where: catIds.map((id) => ({ id })) })
        : Promise.resolve([] as Category[]),
    ]);
    const ownerById = new Map(owners.map((u) => [u.id, u]));
    const slugById = new Map(cats.map((c) => [c.id, c.slug]));
    const titleOf = (v: Vendor | undefined) =>
      v
        ? vendorTitleFor(
            slugById.get(v.categoryId) ?? null,
            normalizeGender(ownerById.get(v.ownerId)?.gender),
          )
        : null;
    // Offers once per distinct (type, targeted vendor) on the page.
    const offerKeys = new Map<string, ReturnType<typeof this.offersFor>>();
    const offersOf = (r: ServiceRequest) => {
      const key = `${r.type}|${r.vendorId ?? ''}`;
      if (!offerKeys.has(key))
        offerKeys.set(
          key,
          this.offersFor(
            r.type,
            r.vendorId ?? null,
            viewer.kind === 'vendor' ? [...viewer.vendorIds] : null,
          ),
        );
      return offerKeys.get(key)!;
    };
    const out: Array<Record<string, unknown>> = [];
    for (const r of rows) {
      const customer = custById.get(r.userId);
      const target = r.vendorId ? targetById.get(r.vendorId) : undefined;
      const isVendorViewer = viewer.kind === 'vendor';
      const jobIsHis =
        isVendorViewer &&
        !!r.vendorId &&
        viewer.vendorIds.has(r.vendorId) &&
        r.status !== 'open';
      const hideCustomer = isVendorViewer && !jobIsHis;
      const allOffers = await offersOf(r);
      const offers = isVendorViewer
        ? allOffers.filter((o) => viewer.vendorIds.has(o.vendorId))
        : allOffers;
      const quotes = quoteRows
        .filter((q) => q.requestId === r.id)
        .filter((q) => !isVendorViewer || viewer.vendorIds.has(q.vendorId))
        .map((q) => {
          const qv = qVendorById.get(q.vendorId);
          return {
            id: q.id,
            requestId: q.requestId,
            vendorId: q.vendorId,
            vendorName: qv?.nameAr ?? null,
            merchantTitle: titleOf(qv),
            productId: q.productId,
            productName: qProductById.get(q.productId)?.nameAr ?? null,
            price: Number(q.price),
            note: q.note ?? null,
            status: q.status,
            createdAt: q.createdAt,
            // P2-10: quotes expire after 7 days (choose-quote enforces).
            expiresAt: new Date(
              new Date(q.createdAt).getTime() + 7 * 86400000,
            ).toISOString(),
            expired: serviceQuoteExpired(q),
          };
        });
      // Depths P1-2: before assignment a matching vendor gets the
      // pre-assign allowlist only — no userId, no description (free
      // text may carry phone/address), no pickup/destination exact
      // addresses. Full fields only for customer/owner/assigned.
      const rest = pickFields(
        r,
        hideCustomer
          ? SERVICE_REQUEST_PRE_ASSIGN_FIELDS
          : SERVICE_REQUEST_FULL_FIELDS,
      );
      out.push({
        ...rest,
        ...((r as unknown as Record<string, unknown>).translationStaleFields
          ? {
              translationStaleFields: (r as unknown as Record<string, unknown>)
                .translationStaleFields,
            }
          : {}),
        ...(hideCustomer
          ? { description: null, pickup: null, destination: null }
          : {}),
        // ADV8 P2-S1b: derived expiry in EVERY presentation.
        status: presentedServiceRequestStatus(r),
        no: r.requestNumber,
        customerName: hideCustomer ? null : (customer?.fullName ?? null),
        customerTitle:
          hideCustomer || !customer
            ? null
            : titledCustomerName(
                normalizeGender(customer.gender),
                customer.fullName,
              ),
        providerTitle: titleOf(target),
        offers,
        quotes,
        quotesTotal: quoteTotalByRequest.get(r.id) ?? quotes.length,
        quotesTruncated: quotesTruncatedByRequest.get(r.id) ?? false,
      });
    }
    return out;
  }

  private async presentQuotes(
    requestId: string,
    viewer: ServiceRequestViewer = { kind: 'full' },
  ) {
    const r = await this.requests.findOne({ where: { id: requestId } });
    if (!r) return [];
    const presented = await this.present(r, viewer);
    return (presented.quotes ?? []) as Array<Record<string, unknown>>;
  }


  /** Option-B delta: page through the quotes presentMany capped
   *  at 100, same priority set (own scope, open, newest, id).
   *  Scope is the viewer's own: the request's customer and the
   *  owner/unscoped staff see every quote; a vendor (or scoped
   *  delegate/team) sees only his activities' quotes, and only
   *  on a request targeted to him or one he quoted on — anything
   *  else is the same 404 as a nonexistent request (no probe). */
  async listQuotes(
    user: AuthedUser,
    requestId: string,
    limit?: unknown,
    offset?: unknown,
  ) {
    if (!UUID_RE.test(requestId))
      throw new NotFoundException('طلب الخدمة غير موجود');
    const r = await this.requests.findOne({ where: { id: requestId } });
    if (!r) throw new NotFoundException('طلب الخدمة غير موجود');
    let scopeVendorIds: string[] | null = null;
    if (r.userId !== user.id) {
      const db = await this.users.findOne({ where: { id: user.id } });
      if (!db || db.role !== 'admin') {
        const mine = await this.myServiceVendors(user.id).catch(
          () => [] as Vendor[],
        );
        if (mine.length) {
          const myIds = mine.map((v) => v.id);
          const targeted = !!r.vendorId && myIds.includes(r.vendorId);
          const own = targeted
            ? 1
            : await this.quotes.count({
                where: { requestId, vendorId: In(myIds) },
              });
          if (!targeted && !own)
            throw new NotFoundException('طلب الخدمة غير موجود');
          scopeVendorIds = myIds;
        } else {
          let mayAll = false;
          try {
            const eff = await effectivePermissions(this.ds, user);
            mayAll =
              staffMayReadAll(eff, 'service_requests.view') ||
              staffMayReadAll(eff, 'service_requests.manage');
          } catch {
            mayAll = false;
          }
          if (!mayAll) throw new NotFoundException('طلب الخدمة غير موجود');
        }
      }
    }
    const lim = Number(limit);
    const off = Number(offset);
    const take =
      Number.isFinite(lim) && lim > 0 ? Math.min(Math.floor(lim), 100) : 100;
    const skip =
      Number.isFinite(off) && off > 0
        ? Math.min(Math.floor(off), 1000000)
        : 0;
    const qb = this.quotes
      .createQueryBuilder('q')
      .where('q."requestId" = :rid', { rid: requestId });
    if (scopeVendorIds)
      qb.andWhere('q."vendorId" IN (:...vids)', { vids: scopeVendorIds });
    const [rows, total] = await qb
      .orderBy("CASE WHEN q.status = 'open' THEN 0 ELSE 1 END", 'ASC')
      .addOrderBy('q."createdAt"', 'DESC')
      .addOrderBy('q.id', 'DESC')
      .skip(skip)
      .take(take)
      .getManyAndCount();
    const qVendorIds = [...new Set(rows.map((q) => q.vendorId))];
    const qProductIds = [...new Set(rows.map((q) => q.productId))];
    const [qVendors, qProducts] = await Promise.all([
      qVendorIds.length
        ? this.vendors.find({ where: qVendorIds.map((id) => ({ id })) })
        : Promise.resolve([] as Vendor[]),
      qProductIds.length
        ? this.products.find({ where: qProductIds.map((id) => ({ id })) })
        : Promise.resolve([] as Product[]),
    ]);
    const qVendorById = new Map(qVendors.map((v) => [v.id, v]));
    const qProductById = new Map(qProducts.map((p) => [p.id, p]));
    const ownerIds = [...new Set(qVendors.map((v) => v.ownerId))];
    const catIds = [...new Set(qVendors.map((v) => v.categoryId))];
    const [owners, cats] = await Promise.all([
      ownerIds.length
        ? this.users.find({ where: ownerIds.map((id) => ({ id })) })
        : Promise.resolve([] as User[]),
      catIds.length
        ? this.categories.find({ where: catIds.map((id) => ({ id })) })
        : Promise.resolve([] as Category[]),
    ]);
    const ownerById = new Map(owners.map((u) => [u.id, u]));
    const slugById = new Map(cats.map((c) => [c.id, c.slug]));
    const items = rows.map((q) => {
      const qv = qVendorById.get(q.vendorId);
      return {
        id: q.id,
        requestId: q.requestId,
        vendorId: q.vendorId,
        vendorName: qv?.nameAr ?? null,
        merchantTitle: qv
          ? vendorTitleFor(
              slugById.get(qv.categoryId) ?? null,
              normalizeGender(ownerById.get(qv.ownerId)?.gender),
            )
          : null,
        productId: q.productId,
        productName: qProductById.get(q.productId)?.nameAr ?? null,
        price: Number(q.price),
        note: q.note ?? null,
        status: q.status,
        createdAt: q.createdAt,
        expiresAt: new Date(
          new Date(q.createdAt).getTime() + 7 * 86400000,
        ).toISOString(),
        expired: serviceQuoteExpired(q),
      };
    });
    return {
      items,
      total,
      limit: take,
      offset: skip,
      truncated: skip + items.length < total,
    };
  }

  async create(user: AuthedUser, dto: CreateServiceRequestDto) {
    // P2-3: idempotent replay FIRST — a landed original returns as-is
    // even if the category/option closed since; different content
    // under the same key is a 409, never a silent second broadcast.
    const idemKey = normalizeIdemKey(dto.idempotencyKey);
    if (idemKey) {
      const prior = await this.requests.findOne({
        where: { userId: user.id, idempotencyKey: idemKey },
      });
      if (prior) {
        if (
          prior.type !== dto.type ||
          prior.area !== (dto.area ?? '').trim() ||
          String(prior.date).slice(0, 10) !== dto.date ||
          prior.timeHour !== dto.timeHour ||
          (prior.vendorId ?? null) !== (dto.vendorId ?? null) ||
          (prior.description ?? '') !== (dto.description ?? '').trim() ||
          (prior.pickup ?? null) !== (dto.pickup?.trim() || null) ||
          (prior.destination ?? null) !== (dto.destination?.trim() || null)
        ) {
          throw new ConflictException(
            'مفتاح عدم التكرار ده اتستخدم لطلب خدمة مختلف — ابدأ طلبًا جديدًا',
          );
        }
        return this.present(prior);
      }
    }
    if (!dto.area?.trim()) throw new BadRequestException('المنطقة إجبارية');
    assertRealDateStr(dto.date, 'تاريخ الطلب');
    if (
      !Number.isInteger(dto.timeHour) ||
      dto.timeHour < 0 ||
      dto.timeHour > 23
    ) {
      throw new BadRequestException('الساعة لازم تكون عددًا صحيحًا من 0 لـ23');
    }
    const { today: cairoToday, hour: cairoHour } = cairoNowParts();
    if (dto.date < cairoToday) {
      throw new BadRequestException(
        'تاريخ الطلب فات — اختر تاريخ النهاردة أو بعده',
      );
    }
    if (dto.date === cairoToday && dto.timeHour <= cairoHour) {
      throw new BadRequestException(
        'الساعة دي فاتت النهاردة — اختر ساعة لسه جاية أو يوم تاني',
      );
    }
    // P2-5: 30-day horizon, same as the form (was unbounded).
    const horizon = new Date(`${cairoToday}T00:00:00Z`);
    horizon.setUTCDate(horizon.getUTCDate() + 30);
    if (dto.date > horizon.toISOString().slice(0, 10)) {
      throw new BadRequestException(
        'تاريخ الطلب لازم يكون خلال 30 يوم من النهاردة',
      );
    }
    // P2-5: description is required (the form already demands it);
    // transport requests must carry pickup + destination server-side.
    if (!dto.description?.trim())
      throw new BadRequestException('وصف المشكلة أو المنقول إجباري');
    if (TRANSPORT_REQUEST_TYPES.includes(dto.type)) {
      if (!dto.pickup?.trim() || !dto.destination?.trim())
        throw new BadRequestException(
          'طلب النقل لازم يكون فيه مكان الاستلام ومكان التوصيل',
        );
    }
    // P2-1: owner option + category gate — a request into a disabled
    // section (or while new bookings are paused) is refused up front
    // instead of collecting quotes nobody can choose.
    await assertOwnerOptionEnabled(this.config, 'bookings_new');
    const typeCats = await this.categories.find({
      where: this.categorySlugsForType(dto.type).map((slug) => ({ slug })),
    });
    if (!typeCats.some((c) => c.isActive)) {
      throw new BadRequestException(
        'قسم الخدمة دي موقوف مؤقتًا من إدارة المنصة',
      );
    }
    // ADV7 P2-S1: lazily expire MY open requests whose date/hour
    // passed (scoped to this user, like viewing) — 10 unanswered
    // stale requests no longer lock the customer out forever.
    try {
      if (typeof this.requests.update === 'function') {
        await this.requests.update(
          { userId: user.id, status: 'open', date: LessThan(cairoToday) },
          { status: 'expired' },
        );
        await this.requests.update(
          {
            userId: user.id,
            status: 'open',
            date: cairoToday,
            timeHour: LessThanOrEqual(cairoHour),
          },
          { status: 'expired' },
        );
      }
    } catch {
      /* best-effort flip; the count below excludes expired anyway */
    }
    // P1-10: open-request cap per customer (notification flood guard).
    const openRows = await this.requests.find({
      where: { userId: user.id, status: 'open' },
      select: { id: true, date: true, timeHour: true },
      take: 100,
    });
    const openCount = openRows.filter((r) => !serviceRequestExpired(r)).length;
    if (openCount >= 10) {
      throw new BadRequestException(
        'عندك 10 طلبات خدمة مفتوحة — اقفل أو ألغي طلبًا قبل ما تفتح جديد',
      );
    }
    // Targeted request: approved, unfrozen, ACTIVE category that may
    // serve THIS type, actually offers the type via an available
    // service product, and is not the caller's own activity (P1-5/P1-9).
    let target: Vendor | null = null;
    if (dto.vendorId) {
      if (!UUID_RE.test(dto.vendorId))
        throw new BadRequestException('النشاط لازم يكون معتمدًا');
      target = await this.vendors.findOne({ where: { id: dto.vendorId } });
      if (!target || target.status !== 'approved') {
        throw new BadRequestException('النشاط لازم يكون معتمدًا');
      }
      const targetCat = typeCats.find((c) => c.id === target!.categoryId);
      if (!targetCat) {
        throw new BadRequestException(
          'النشاط ده مش بيقدم نوع الخدمة المطلوب في قسمه',
        );
      }
      if (!targetCat.isActive) {
        throw new BadRequestException(
          'قسم الخدمة دي موقوف مؤقتًا من إدارة المنصة',
        );
      }
      if (isActivityFrozen(target))
        throw new BadRequestException(ACTIVITY_FROZEN_CUSTOMER_MESSAGE_AR);
      if (!this.vendorPowersOn(target)) {
        throw new BadRequestException(
          'النشاط ده صلاحياته مش مفعّلة حاليًا — اختر نشاطًا تاني أو ابعت طلبًا عامًا',
        );
      }
      if (
        target.ownerId === user.id ||
        (await this.isTeamMemberOf(user.id, target.id))
      ) {
        throw new ForbiddenException(
          'ده نشاطك — ماينفعش تطلب خدمة من نشاطك بنفس حسابك',
        );
      }
      const eff = await effectivePermissions(this.ds, user);
      if (eff.scopeVendorId && eff.scopeVendorId === target.id) {
        throw new ForbiddenException(
          'ده نشاطك — ماينفعش تطلب خدمة من نشاطك بنفس حسابك',
        );
      }
      const targetProducts = await this.products.find({
        where: { vendorId: target.id, kind: 'service', isAvailable: true },
      });
      if (
        !this.vendorServiceTypes(
          target,
          targetProducts,
          targetCat.slug,
        ).includes(dto.type)
      ) {
        throw new BadRequestException(
          'النشاط ده مش بيقدم نوع الخدمة المطلوب — اختر نشاطًا بيقدمه أو ابعت طلبًا عامًا',
        );
      }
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
      // Coverage P2-3: the old second open-cap (20) was unreachable
      // behind the 10-cap above — removed, one honest cap.
      const recent =
        typeof this.requests.createQueryBuilder === 'function'
          ? await this.requests
              .createQueryBuilder('sr')
              .where('sr.userId = :uid', { uid: user.id })
              .andWhere('sr.createdAt > :since', {
                since: new Date(Date.now() - 3600000),
              })
              .getCount()
          : 0;
      if (recent >= 10) {
        throw new BadRequestException(
          'أنشأت طلبات كتير في آخر ساعة — استنى شوية وحاول تاني',
        );
      }
    }
    // The request number is random (collision-safe via the unique
    // index + one retry); the frontend keys its local mirror on `no`.
    // ADV9-JS P2-5: caps/dedupe above are check-then-insert — parallel
    // creates each passed the 10-open/10-hourly caps and the identical-
    // request dedupe, flooding up to 100 vendors per extra row. The
    // insert now re-proves open-cap + dedupe under a per-user advisory
    // lock in one transaction (same pattern as job apply).
    const buildRow = (repo: Repository<ServiceRequest>) =>
      repo.create({
        requestNumber: requestNumber(),
        userId: user.id,
        type: dto.type,
        area: dto.area.trim(),
        date: dto.date,
        timeHour: dto.timeHour,
        description: dto.description.trim(),
        pickup: dto.pickup?.trim() || undefined,
        destination: dto.destination?.trim() || undefined,
        vendorId: target ? target.id : undefined,
        status: 'open',
        idempotencyKey: idemKey,
      });
    let saved: ServiceRequest | null = null;
    let savedIsExisting = false;
    const insertWithRetry = async (
      repo: Repository<ServiceRequest>,
    ): Promise<ServiceRequest | null> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await repo.save(buildRow(repo));
        } catch (e) {
          if (
            e instanceof QueryFailedError &&
            (e as QueryFailedError & { code?: string }).code === '23505'
          ) {
            if (idemKey) {
              const winner = await repo.findOne({
                where: { userId: user.id, idempotencyKey: idemKey },
              });
              if (winner) {
                savedIsExisting = true;
                return winner;
              }
            }
            continue;
          }
          throw e;
        }
      }
      return null;
    };
    if (typeof this.ds?.transaction === 'function') {
      saved = await this.ds.transaction(async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `svc-create:${user.id}`,
        ]);
        const repo = tx.getRepository(ServiceRequest);
        const dupLocked = await repo.findOne({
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
          dupLocked &&
          Date.now() - new Date(dupLocked.createdAt).getTime() < 10 * 60000 &&
          (target ? dupLocked.vendorId === target.id : !dupLocked.vendorId)
        ) {
          savedIsExisting = true;
          return dupLocked;
        }
        const openLocked = await repo.find({
          where: { userId: user.id, status: 'open' },
          select: { id: true, date: true, timeHour: true },
          take: 100,
        });
        if (openLocked.filter((r) => !serviceRequestExpired(r)).length >= 10) {
          throw new BadRequestException(
            'عندك 10 طلبات خدمة مفتوحة — اقفل أو ألغي طلبًا قبل ما تفتح جديد',
          );
        }
        return insertWithRetry(repo);
      });
      // A deduped/idempotent winner inside the lock is the answer,
      // un-notified (the original create already broadcast it).
      if (saved && savedIsExisting) return this.present(saved);
    } else {
      saved = await insertWithRetry(this.requests);
      if (saved && savedIsExisting) return this.present(saved);
    }
    if (!saved)
      throw new BadRequestException('ماقدرناش ننشئ طلب الخدمة — حاول مرة أخرى');
    await this.auditEvent(user, 'service_request.created', saved, {
      vendorId: saved.vendorId ?? null,
      status: 'open',
    });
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
    // P1-1: a TARGETED request notifies ONLY its vendor (+ his team);
    // competitors never learn the customer's name/area. Broadcast
    // notifies category-matching vendors whose available service
    // products name the type — scoped queries, capped (P1-10), and
    // never the requester's own activities (P1-9).
    try {
      let recipients: Vendor[] = [];
      if (target) {
        recipients = [target];
      } else {
        const activeCatIds = typeCats
          .filter((c) => c.isActive)
          .map((c) => c.id);
        // ADV7 P2-S2: load is capped IN THE QUERY (the 100-notify
        // cap used to run only after loading every vendor/product
        // in the section). 500 candidate vendors / 2000 service
        // products bound one broadcast.
        // ADV8 P2-S2b: the cap must not starve newer activities —
        // oldest-first meant vendor #501 NEVER got a broadcast.
        // Order is a deterministic per-request rotation
        // (md5(id || requestId)): every request shuffles who is
        // inside the cap, reproducibly for that request. Products
        // are additionally type-matched IN SQL before their cap,
        // so 2000 unrelated services cannot crowd out the match.
        const vs = await this.vendors
          .createQueryBuilder('v')
          .where('v.status = :status', { status: 'approved' })
          .andWhere('v."categoryId" IN (:...activeCatIds)', { activeCatIds })
          .orderBy('md5(v.id::text || :seed)', 'ASC')
          .setParameter('seed', saved.id)
          .take(500)
          .getMany();
        const myTeamVendorIds = new Set<string>();
        try {
          const rows = await this.ds
            .getRepository(VendorTeamMember)
            .find({ where: { userId: user.id } });
          for (const row of rows)
            if (row.status !== 'inactive') myTeamVendorIds.add(row.vendorId);
        } catch {
          /* owner exclusion above still stands */
        }
        const candidates = vs.filter(
          (v) =>
            !isActivityFrozen(v) &&
            this.vendorPowersOn(v) &&
            v.ownerId !== user.id &&
            !myTeamVendorIds.has(v.id),
        );
        if (candidates.length) {
          const typeLike = `%${saved.type.replace(/[%_\\]/g, '\\$&')}%`;
          const serviceProducts = await this.products
            .createQueryBuilder('p')
            .where('p.kind = :kind', { kind: 'service' })
            .andWhere('p."isAvailable" = true')
            .andWhere('p."vendorId" IN (:...candidateIds)', {
              candidateIds: candidates.map((v) => v.id),
            })
            .andWhere(
              '(p."nameAr" ILIKE :typeLike OR p.description ILIKE :typeLike)',
              { typeLike },
            )
            .orderBy('md5(p.id::text || :seed)', 'ASC')
            .setParameter('seed', saved.id)
            .take(2000)
            .getMany();
          const slugById = new Map(typeCats.map((c) => [c.id, c.slug]));
          recipients = candidates.filter((v) =>
            this.vendorServiceTypes(
              v,
              serviceProducts,
              slugById.get(v.categoryId),
            ).includes(saved.type),
          );
        }
      }
      const notified = new Set<string>();
      // ADV9-JS P1-3: pre-assign privacy — presentMany hides the
      // customer name from matching vendors until the job is pinned,
      // but this bell named him to up to 100 activities (body + data).
      // Vendor/team notices carry type/area/number only; admins keep
      // the full reqData above.
      const vendorReqData = {
        ...reqData,
        customerName: null,
        customerTitle: null,
      };
      const notifyOne = async (v: Vendor) => {
        if (!notified.has(v.ownerId)) {
          notified.add(v.ownerId);
          await this.notify(
            v.ownerId,
            'service_request',
            'طلب خدمة جديد في تخصصك',
            `طلب خدمة جديد (${saved.type}) — ${saved.area} — ${saved.requestNumber}`,
            { ...vendorReqData, vendorId: v.id, actorId: user.id },
          );
        }
        await notifyVendorTeamWithPermShared(
          this.ds,
          (uid, t, ti, bo, da) => this.notify(uid, t, ti, bo, da),
          v,
          ['service_requests.view', 'service_requests.manage'],
          'service_request',
          'طلب خدمة جديد في تخصصكم',
          `طلب خدمة جديد (${saved.type}) — ${saved.area} — ${saved.requestNumber}`,
          { ...vendorReqData, vendorId: v.id },
          user.id,
        );
      };
      const capped = recipients.slice(0, 100);
      for (let i = 0; i < capped.length; i += 10) {
        await Promise.allSettled(capped.slice(i, i + 10).map(notifyOne));
      }
    } catch {
      /* best effort — the request itself is already saved */
    }
    return this.present(saved);
  }

  async listMine(user: AuthedUser, limit?: unknown, offset?: unknown) {
    const { take, skip } = serviceRequestPage(limit, offset);
    const rows = await this.requests.find({
      where: { userId: user.id },
      order: { createdAt: 'DESC' },
      take,
      skip,
    });
    return this.presentMany(rows);
  }

  /** Owner list. Default is the open work queue (?status=open);
   *  ?status=all lists every status. P2-5: an unknown status is a
   *  400, not a silently empty list. P1-10: paged. */
  async listAll(
    user: AuthedUser,
    status?: string,
    limit?: unknown,
    offset?: unknown,
  ) {
    const wanted = status ?? 'open';
    const allowed = [
      'all',
      'open',
      'accepted',
      'assigned',
      'confirmed',
      'done',
      'cancelled',
      'expired',
    ];
    if (!allowed.includes(wanted)) {
      throw new BadRequestException('حالة طلب الخدمة غير صحيحة');
    }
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
    const { take, skip } = serviceRequestPage(limit, offset);
    // ADV8 P2-S1b: the open queue excludes stale-open rows and the
    // expired list includes them — expiry is a date/hour fact, not
    // only the lazily-flipped stored status.
    const { today, hour } = cairoNowParts();
    const qb = this.requests
      .createQueryBuilder('r')
      .orderBy('r."createdAt"', 'DESC')
      .take(take)
      .skip(skip);
    if (scopeVendorId)
      qb.andWhere('r."vendorId" = :scopeVendorId', { scopeVendorId });
    if (wanted === 'open') {
      qb.andWhere(
        `r.status = 'open' AND (r.date > :today OR (r.date = :today AND r."timeHour" > :hour))`,
        { today, hour },
      );
    } else if (wanted === 'expired') {
      qb.andWhere(
        `(r.status = 'expired' OR (r.status = 'open' AND (r.date < :today OR (r.date = :today AND r."timeHour" <= :hour))))`,
        { today, hour },
      );
    } else if (wanted !== 'all') {
      qb.andWhere('r.status = :wanted', { wanted });
    }
    const rows = await qb.getMany();
    // P1-6: a scoped delegate reads as that vendor (own quotes only,
    // no customer names on open jobs); owner/unscoped staff full.
    return this.presentMany(
      rows,
      scopeVendorId
        ? { kind: 'vendor', vendorIds: new Set([scopeVendorId]) }
        : { kind: 'full' },
    );
  }

  /** The caller's matching requests (P1-5/P1-10): targeted/pinned to
   *  one of his activities, plus UNEXPIRED broadcast requests whose
   *  type his activities offer via available service products in a
   *  category that may serve that type. One scoped SQL query with
   *  LIMIT — never "every open request in the platform, filtered in
   *  memory". His own customer requests never appear (P1-9). */
  async listVendor(user: AuthedUser, limit?: unknown, offset?: unknown) {
    const db = await this.users.findOne({ where: { id: user.id } });
    if (!db) throw new NotFoundException('المستخدم غير موجود');
    if (db.role === 'admin') return this.listAll(user, 'all', limit, offset);
    const mine = await this.myServiceVendors(user.id);
    if (!mine.length) return [];
    const myIds = mine.map((v) => v.id);
    const catMap = await this.serviceCategoryMap();
    const serviceProducts = await this.products.find({
      where: {
        kind: 'service',
        isAvailable: true,
        vendorId: In(myIds),
      },
    });
    const types = new Set<string>();
    for (const v of mine) {
      const cat = catMap.get(v.categoryId);
      if (!cat?.isActive) continue;
      // ADV9-JS-R3 listvendor-broadcast-powers: a broadcast
      // request is NEW work — a powers-off (or frozen) activity
      // cannot quote/accept it (submitQuote + accept candidates
      // already refuse), so it must not be shown the broadcast
      // inbox either. Targeted/pinned rows below stay readable
      // (myIds unchanged): reading/finishing his own work is
      // exactly what powers-off keeps.
      if (!this.vendorPowersOn(v) || isActivityFrozen(v)) continue;
      for (const t of this.vendorServiceTypes(v, serviceProducts, cat.slug))
        types.add(t);
    }
    const { take, skip } = serviceRequestPage(limit, offset);
    const { today, hour } = cairoNowParts();
    const qb = this.requests
      .createQueryBuilder('r')
      .where('r."userId" <> :uid', { uid: user.id })
      .andWhere(
        `((r."vendorId" IN (:...myIds) AND (r.status IN ('accepted','assigned','confirmed')
              OR (r.status = 'open' AND (r.date > :today OR (r.date = :today AND r."timeHour" > :hour)))))
          OR (r."vendorId" IS NULL AND r.status = 'open' AND r.type IN (:...types)
              AND (r.date > :today OR (r.date = :today AND r."timeHour" > :hour))))`,
        {
          myIds,
          types: types.size ? [...types] : ['__none__'],
          today,
          hour,
        },
      )
      .orderBy('r."createdAt"', 'DESC')
      .take(take)
      .skip(skip);
    const rows = await qb.getMany();
    return this.presentMany(rows, {
      kind: 'vendor',
      vendorIds: new Set(myIds),
    });
  }

  /** R35 (D-46): a matching vendor submits a price quote on one open
   *  request. Services-extra hardening: no self-quoting (P1-9), no
   *  owner quoting in a vendor's name (P2-4), category+type+product
   *  must all match (P1-4/P1-5), product available + section active
   *  (P2-1), request unexpired (P2-2), idempotent replay (P2-3),
   *  view-only scoped employee cannot quote (P1-3, needManage). */
  async submitQuote(user: AuthedUser, requestId: string, dto: CreateQuoteDto) {
    if (!UUID_RE.test(requestId))
      throw new NotFoundException('طلب الخدمة غير موجود');
    const r = await this.requests.findOne({ where: { id: requestId } });
    if (!r) throw new NotFoundException('طلب الخدمة غير موجود');
    if (r.userId === user.id) {
      throw new ForbiddenException(
        'ده طلبك — ماينفعش تقدّم عرض سعر على طلبك بنفسك',
      );
    }
    // Coverage P2-1: idempotent replay BEFORE status/expiry/freeze
    // gates (like create) — a landed quote returns as-is even if
    // the request closed since; different content (note included)
    // under the same key is a 409.
    {
      const earlyKey = normalizeIdemKey(dto.idempotencyKey);
      if (earlyKey && UUID_RE.test(dto.productId)) {
        const earlyProduct = await this.products.findOne({
          where: { id: dto.productId },
        });
        if (earlyProduct) {
          const mineEarly = await this.myServiceVendors(user.id, true);
          if (mineEarly.some((v) => v.id === earlyProduct.vendorId)) {
            const prior = await this.quotes.findOne({
              where: {
                vendorId: earlyProduct.vendorId,
                idempotencyKey: earlyKey,
              },
            });
            if (prior) {
              if (
                prior.requestId !== requestId ||
                prior.productId !== earlyProduct.id ||
                Number(prior.price) !== Number(dto.price) ||
                (prior.note ?? null) !== (dto.note?.trim() || null)
              ) {
                throw new ConflictException(
                  'مفتاح عدم التكرار ده اتستخدم لعرض سعر مختلف',
                );
              }
              // ADV8 P2-S3b: a withdrawn (or expired) quote is never
              // replayed as success — same rule as a cancelled
              // booking (ADV7 P1-E1). Mint a new intent/key.
              if (
                prior.status === 'withdrawn' ||
                (prior.status === 'open' && serviceQuoteExpired(prior))
              ) {
                throw new ConflictException(
                  'عرض السعر الأصلي المرتبط بمفتاح عدم التكرار ده اتسحب أو انتهى — ابعت عرضًا جديدًا',
                );
              }
              return (await this.presentQuotes(requestId)).find(
                (q) => q.id === prior.id,
              );
            }
          }
        }
      }
    }
    if (!(
      r.status === 'open' ||
      ((r.status === 'accepted' || r.status === 'assigned') && !r.vendorId)
    )) {
      throw new BadRequestException(
        `ماينفعش تقدّم عرض سعر وطلبك حالته «${r.status}»`,
      );
    }
    if (serviceRequestExpired(r)) {
      throw new BadRequestException(
        'موعد الطلب ده فات — ماينفعش تقدّم عرض سعر عليه',
      );
    }
    const db = await this.users.findOne({ where: { id: user.id } });
    if (!db) throw new NotFoundException('المستخدم غير موجود');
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
        'منتج عرض السعر لازم يكون خدمة متاحة من منتجات خدماتك',
      );
    }
    if (!this.productNamesType(product, r.type)) {
      throw new BadRequestException(
        'الخدمة المختارة مش من نوع الخدمة المطلوب في الطلب',
      );
    }
    if (r.vendorId && product.vendorId !== r.vendorId) {
      throw new ForbiddenException('الطلب ده موجّه لنشاط تاني');
    }
    // The quoting activity must be the caller's own (owner) or his
    // scoped activity WITH manage — for admins too (P2-4): the owner
    // may quote only for an activity he personally owns, never in
    // another vendor's name.
    const mine = await this.myServiceVendors(user.id, true);
    const quoteVendor = mine.find((v) => v.id === product.vendorId);
    if (!quoteVendor) {
      throw new ForbiddenException(
        'منتج عرض السعر لازم يكون تابع لنشاط من أنشطتك',
      );
    }
    const catMap = await this.serviceCategoryMap();
    const cat = catMap.get(quoteVendor.categoryId);
    if (!cat || !this.categorySlugsForType(r.type).includes(cat.slug)) {
      throw new ForbiddenException('الطلب ده مش لنوع خدمة من خدماتك');
    }
    if (!cat.isActive) {
      throw new BadRequestException(
        'قسم الخدمة دي موقوف مؤقتًا من إدارة المنصة',
      );
    }
    assertActivityNotFrozen(quoteVendor);
    if (!this.vendorPowersOn(quoteVendor)) {
      throw new BadRequestException(
        'صلاحيات نشاطك مش مفعّلة حاليًا — عروض الأسعار بتتقدم بعد تفعيل صلاحيات التاجر',
      );
    }
    if (!(dto.price > 0))
      throw new BadRequestException('سعر العرض لازم يكون أكبر من صفر');
    assertMoneyCap(dto.price, 'سعر العرض');
    const idemKey = normalizeIdemKey(dto.idempotencyKey);
    if (idemKey) {
      const prior = await this.quotes.findOne({
        where: { vendorId: product.vendorId, idempotencyKey: idemKey },
      });
      if (prior) {
        if (
          prior.requestId !== requestId ||
          prior.productId !== product.id ||
          Number(prior.price) !== Number(dto.price) ||
          (prior.note ?? null) !== (dto.note?.trim() || null)
        ) {
          throw new ConflictException(
            'مفتاح عدم التكرار ده اتستخدم لعرض سعر مختلف',
          );
        }
        // ADV8 P2-S3b: withdrawn/expired replay is a 409, not success.
        if (
          prior.status === 'withdrawn' ||
          (prior.status === 'open' && serviceQuoteExpired(prior))
        ) {
          throw new ConflictException(
            'عرض السعر الأصلي المرتبط بمفتاح عدم التكرار ده اتسحب أو انتهى — ابعت عرضًا جديدًا',
          );
        }
        return (await this.presentQuotes(requestId)).find(
          (q) => q.id === prior.id,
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
      // ADV9-JS P2-1: eligibility re-proven INSIDE the insert
      // transaction — suspension/freeze/powers-off/product-off/
      // section-off/expiry between the pre-checks and the insert no
      // longer lands a quote. A null fresh row (deleted meanwhile /
      // fake tx in unit specs) falls back to the pre-check row; a
      // present-but-disqualified row refuses.
      if (fresh.date && serviceRequestExpired(fresh)) {
        throw new BadRequestException(
          'موعد الطلب ده فات — ماينفعش تقدّم عرض سعر عليه',
        );
      }
      const freshVendor = await tx.findOne(Vendor, {
        where: { id: product.vendorId },
      });
      if (
        freshVendor &&
        freshVendor.id === product.vendorId &&
        (freshVendor.status !== 'approved' ||
          isActivityFrozen(freshVendor) ||
          !this.vendorPowersOn(freshVendor))
      ) {
        throw new BadRequestException(
          'النشاط لازم يكون معتمدًا وصلاحياته مفعّلة وغير مجمّد عشان يقدم عرض سعر',
        );
      }
      const freshProduct = await tx.findOne(Product, {
        where: { id: product.id },
      });
      if (
        freshProduct &&
        freshProduct.id === product.id &&
        (freshProduct.kind !== 'service' ||
          !freshProduct.isAvailable ||
          (freshProduct.nameAr &&
            !this.productNamesType(freshProduct, fresh.type ?? r.type)))
      ) {
        throw new BadRequestException(
          'منتج عرض السعر لازم يكون خدمة متاحة من نوع الخدمة المطلوب',
        );
      }
      // ADV9-JS P2-2: withdraw/resubmit flood — quote rows persist
      // (withdrawn included), so 3 submissions per vendor+request per
      // day caps customer/admin bell flooding (jobs apply: same cap).
      if (typeof tx.count === 'function') {
        const recentQuotes = await tx.count(ServiceRequestQuote, {
          where: {
            requestId,
            vendorId: product.vendorId,
            createdAt: MoreThanOrEqual(
              new Date(Date.now() - 24 * 60 * 60 * 1000),
            ),
          },
        });
        if (recentQuotes >= 3) {
          throw new HttpException(
            'قدمت وسحبت عرضك على الطلب ده كتير النهاردة — حاول مرة أخرى بكرة',
            429,
          );
        }
      }
      const existing = await tx.findOne(ServiceRequestQuote, {
        where: { requestId, vendorId: product.vendorId, status: 'open' },
      });
      if (existing) {
        // P2-2: an orphan open quote (product deleted/unavailable)
        // must not block the vendor forever — withdraw it and let
        // the new quote land.
        const existingProduct = await tx.findOne(Product, {
          where: { id: existing.productId },
        });
        if (
          existingProduct &&
          existingProduct.kind === 'service' &&
          existingProduct.isAvailable
        ) {
          throw new ConflictException(
            'عندك عرض سعر مفتوح على الطلب ده أصلًا — عدّله أو اسحبه الأول',
          );
        }
        await tx.update(
          ServiceRequestQuote,
          { id: existing.id, status: 'open' },
          { status: 'withdrawn' },
        );
      }
      return tx.save(
        tx.create(ServiceRequestQuote, {
          requestId,
          vendorId: product.vendorId,
          productId: product.id,
          price: dto.price,
          note: dto.note?.trim() || undefined,
          status: 'open',
          idempotencyKey: idemKey,
        }),
      );
    });
    await this.auditEvent(user, 'service_request.quote_created', r, {
      quoteId: saved.id,
      vendorId: product.vendorId,
      price: Number(dto.price),
    });
    const quoteData = {
      serviceRequestId: requestId,
      requestNumber: r.requestNumber,
      quoteId: saved.id,
      vendorId: product.vendorId,
      merchantName: quoteVendor.nameAr,
      customerId: r.userId,
      type: r.type,
      price: Number(dto.price),
    };
    await this.notify(
      r.userId,
      'service_request',
      'وصل عرض سعر جديد على طلبك',
      `قدّم «${quoteVendor.nameAr}» عرض سعر ${Number(dto.price)} جنيه على طلب الخدمة «${r.type}» (${r.requestNumber}) — افتح الطلب لاختيار العرض المناسب`,
      quoteData,
    );
    await this.notifyAdmins(
      'service_request',
      'عرض سعر جديد على طلب خدمة',
      `قدّم «${quoteVendor.nameAr}» عرض سعر ${Number(dto.price)} جنيه على طلب الخدمة «${r.type}» (${r.requestNumber})`,
      quoteData,
      [user.id],
    );
    return (await this.presentQuotes(requestId)).find((q) => q.id === saved.id);
  }

  /** P2-2: withdraw / edit my own OPEN quote. Manage-scoped like
   *  submit; the customer is told the offer changed/went away. */
  private async myOpenQuote(
    user: AuthedUser,
    requestId: string,
    quoteId: string,
  ) {
    if (!UUID_RE.test(requestId) || !UUID_RE.test(quoteId))
      throw new NotFoundException('عرض السعر غير موجود');
    const quote = await this.quotes.findOne({
      where: { id: quoteId, requestId },
    });
    if (!quote) throw new NotFoundException('عرض السعر غير موجود');
    const mine = await this.myServiceVendors(user.id, true);
    if (!mine.some((v) => v.id === quote.vendorId)) {
      throw new ForbiddenException('عرض السعر ده مش من نشاطك');
    }
    if (quote.status !== 'open') {
      throw new BadRequestException('عرض السعر ده لم يعد مفتوحًا');
    }
    const r = await this.requests.findOne({ where: { id: requestId } });
    if (!r) throw new NotFoundException('طلب الخدمة غير موجود');
    return { quote, r };
  }

  async withdrawQuote(user: AuthedUser, requestId: string, quoteId: string) {
    const { quote, r } = await this.myOpenQuote(user, requestId, quoteId);
    // ADV9-JS-FU update-quote-tx: withdraw takes the same request
    // row lock as confirm/updateQuote, so a chosen quote cannot be
    // withdrawn between confirm's price check and its claim — the
    // confirm tx re-proves the quote under that lock.
    if (typeof this.ds?.transaction === 'function') {
      await this.ds.transaction(async (tx) => {
        await tx.findOne(ServiceRequest, {
          where: { id: requestId },
          lock: { mode: 'pessimistic_write' },
        });
        const claim = await tx.update(
          ServiceRequestQuote,
          { id: quote.id, status: 'open' },
          { status: 'withdrawn' },
        );
        if (!claim.affected)
          throw new ConflictException('عرض السعر ده اتغيّر — حدّث الصفحة');
      });
    } else {
      const claim = await this.quotes.update(
        { id: quote.id, status: 'open' },
        { status: 'withdrawn' },
      );
      if (!claim.affected)
        throw new ConflictException('عرض السعر ده اتغيّر — حدّث الصفحة');
    }
    await this.auditEvent(user, 'service_request.quote_withdrawn', r, {
      quoteId: quote.id,
      vendorId: quote.vendorId,
    });
    await this.notify(
      r.userId,
      'service_request',
      'انسحب عرض سعر من طلبك',
      `انسحب عرض سعر على طلب الخدمة «${r.type}» (${r.requestNumber}) — باقي العروض لسه متاحة`,
      {
        serviceRequestId: r.id,
        requestNumber: r.requestNumber,
        quoteId: quote.id,
        vendorId: quote.vendorId,
        customerId: r.userId,
      },
    ).catch(() => undefined);
    return { withdrawn: true, quoteId: quote.id };
  }

  /** ADV9-JS-FU dead-quote: only a LIVE quote (open + unexpired, or
   *  already chosen) is a price authority at confirm. A withdrawn /
   *  expired quote's price must not confirm a booking — after a
   *  withdrawal the catalog price is the authority. No quote at
   *  all keeps the old behaviour (booking creation priced it). */
  assertConfirmQuotePrice(
    chosenQuote:
      | { status: string; price: number | string; createdAt: Date | string }
      | null
      | undefined,
    bookingPrice: number | null | undefined,
    productPrice: number | string,
  ): void {
    if (!chosenQuote || bookingPrice == null) return;
    const live =
      chosenQuote.status === 'chosen' ||
      (chosenQuote.status === 'open' && !serviceQuoteExpired(chosenQuote));
    if (live) {
      if (Number(bookingPrice) !== Number(chosenQuote.price)) {
        throw new BadRequestException(
          'سعر الحجز لازم يكون سعر عرض السعر المختار بالظبط',
        );
      }
      return;
    }
    if (Number(bookingPrice) !== Number(productPrice)) {
      throw new BadRequestException(
        'عرض السعر ده اتسحب أو انتهت صلاحيته — سعر الحجز لازم يكون سعر الخدمة المعلن، أو اطلب عرض سعر جديد',
      );
    }
  }

  async updateQuote(
    user: AuthedUser,
    requestId: string,
    quoteId: string,
    dto: UpdateQuoteDto,
  ) {
    const { quote, r } = await this.myOpenQuote(user, requestId, quoteId);
    if (serviceRequestExpired(r)) {
      throw new BadRequestException('موعد الطلب ده فات');
    }
    // ADV8 P2-S3b: the QUOTE's own 7-day expiry gates editing too —
    // no price change (and no customer notice) for an offer that
    // can no longer be chosen. Withdraw stays allowed (cleanup).
    if (serviceQuoteExpired(quote)) {
      throw new BadRequestException(
        'عرض السعر ده انتهت صلاحيته (7 أيام) — ابعت عرضًا جديدًا بدل تعديله',
      );
    }
    // ADV6 P2-21: re-pricing carries submitQuote's gates — no quote
    // edits (or customer notices) inside a disabled section or from
    // a frozen activity. Withdraw stays allowed (cleanup).
    {
      const mine = await this.myServiceVendors(user.id, true);
      const quoteVendor = mine.find((v) => v.id === quote.vendorId);
      if (!quoteVendor)
        throw new ForbiddenException('عرض السعر ده مش من نشاطك');
      const catMap = await this.serviceCategoryMap();
      const cat = catMap.get(quoteVendor.categoryId);
      if (!cat || !this.categorySlugsForType(r.type).includes(cat.slug)) {
        throw new ForbiddenException('الطلب ده مش لنوع خدمة من خدماتك');
      }
      if (!cat.isActive) {
        throw new BadRequestException(
          'قسم الخدمة دي موقوف مؤقتًا من إدارة المنصة',
        );
      }
      assertActivityNotFrozen(quoteVendor);
      if (!this.vendorPowersOn(quoteVendor)) {
        throw new BadRequestException(
          'صلاحيات نشاطك مش مفعّلة حاليًا — تعديل عرض السعر بعد تفعيل صلاحيات التاجر',
        );
      }
    }
    const patch: Partial<ServiceRequestQuote> = {};
    if (dto.price !== undefined) {
      if (!(dto.price > 0))
        throw new BadRequestException('سعر العرض لازم يكون أكبر من صفر');
      assertMoneyCap(dto.price, 'سعر العرض');
      patch.price = dto.price;
    }
    // ADV7 P2-S3: an empty note CLEARS it (null), and a patch that
    // changes nothing is refused — no phantom audit/notify.
    if (dto.note !== undefined) patch.note = (dto.note.trim() || null) as never;
    const _changed =
      (patch.price !== undefined &&
        Number(patch.price) !== Number(quote.price)) ||
      (dto.note !== undefined && (patch.note ?? null) !== (quote.note ?? null));
    if (!_changed) throw new BadRequestException('مفيش تعديل تبعته');
    // ADV9-JS-FU update-quote-tx: the old CAS (id + open) raced
    // confirm — a price edit could land between confirm's price
    // check and its quote-withdraw, so the customer confirmed one
    // price while the vendor's live offer said another; and price
    // oscillation flooded the customer bell with no ledger. Now
    // the request row is locked first (confirm's claim tx and
    // submit/withdraw take the same lock), quotability + quote
    // state are re-proven on locked rows, edits are capped at
    // 5/quote/day by the audit ledger written in the SAME tx.
    let auditedInTx = false;
    if (typeof this.ds?.transaction === 'function') {
      await this.ds.transaction(async (tx) => {
        const freshReq = await tx.findOne(ServiceRequest, {
          where: { id: requestId },
          lock: { mode: 'pessimistic_write' },
        });
        if (
          !freshReq ||
          !(
            freshReq.status === 'open' ||
            ((freshReq.status === 'accepted' ||
              freshReq.status === 'assigned') &&
              !freshReq.vendorId)
          ) ||
          (freshReq.vendorId && freshReq.vendorId !== quote.vendorId) ||
          serviceRequestExpired(freshReq)
        ) {
          throw new ConflictException(
            'طلب الخدمة ده لم يعد بيستقبل تعديل عروض — حدّث الصفحة',
          );
        }
        const freshQuote = await tx.findOne(ServiceRequestQuote, {
          where: { id: quote.id, requestId },
          lock: { mode: 'pessimistic_write' },
        });
        if (
          !freshQuote ||
          freshQuote.status !== 'open' ||
          serviceQuoteExpired(freshQuote)
        ) {
          throw new ConflictException('عرض السعر ده اتغيّر — حدّث الصفحة');
        }
        const stillChanged =
          (patch.price !== undefined &&
            Number(patch.price) !== Number(freshQuote.price)) ||
          (dto.note !== undefined &&
            (patch.note ?? null) !== (freshQuote.note ?? null));
        if (!stillChanged) throw new BadRequestException('مفيش تعديل تبعته');
        if (typeof tx.query === 'function') {
          const rows = await tx.query<Array<{ n: number }>>(
            `SELECT count(*)::int AS n FROM audit_log
              WHERE action = 'service_request.quote_updated'
                AND "resourceId" = $1
                AND details->>'quoteId' = $2
                AND "createdAt" >= now() - interval '24 hours'`,
            [requestId, quote.id],
          );
          if (Number(rows?.[0]?.n ?? 0) >= 5) {
            throw new HttpException(
              'عدّلت عرض السعر ده كتير النهاردة — حاول مرة أخرى بكرة',
              429,
            );
          }
        }
        const claim = await tx.update(
          ServiceRequestQuote,
          { id: quote.id, status: 'open' },
          patch,
        );
        if (!claim.affected)
          throw new ConflictException('عرض السعر ده اتغيّر — حدّث الصفحة');
        await tx.save(
          tx.create(AuditLog, {
            actorId: user.id,
            action: 'service_request.quote_updated',
            resourceType: 'service_request',
            resourceId: r.id,
            resourceName: r.requestNumber,
            details: {
              requestNumber: r.requestNumber,
              type: r.type,
              quoteId: quote.id,
              vendorId: quote.vendorId,
              price: patch.price ?? Number(freshQuote.price),
            },
          }),
        );
        auditedInTx = true;
      });
    } else {
      const claim = await this.quotes.update(
        { id: quote.id, status: 'open' },
        patch,
      );
      if (!claim.affected)
        throw new ConflictException('عرض السعر ده اتغيّر — حدّث الصفحة');
    }
    if (!auditedInTx)
      await this.auditEvent(user, 'service_request.quote_updated', r, {
        quoteId: quote.id,
        vendorId: quote.vendorId,
        price: patch.price ?? Number(quote.price),
      });
    await this.notify(
      r.userId,
      'service_request',
      'اتعدّل عرض سعر على طلبك',
      `اتعدّل عرض سعر على طلب الخدمة «${r.type}» (${r.requestNumber}) — افتح الطلب لمراجعته`,
      {
        serviceRequestId: r.id,
        requestNumber: r.requestNumber,
        quoteId: quote.id,
        vendorId: quote.vendorId,
        customerId: r.userId,
      },
    ).catch(() => undefined);
    return (await this.presentQuotes(requestId)).find((q) => q.id === quote.id);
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
      ['accepted', 'assigned', 'done'].includes(dto.status)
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
        if (isActivityFrozen(target) || !this.vendorPowersOn(target)) {
          throw new BadRequestException(
            'النشاط ده مجمّد أو صلاحياته مش مفعّلة — ماينفعش يتثبّت عليه طلب جديد',
          );
        }
        const cats = await this.categories.find({
          where: this.categorySlugsForType(r.type).map((slug) => ({ slug })),
        });
        const serviceProducts = await this.products.find({
          where: { kind: 'service', isAvailable: true, vendorId: target.id },
        });
        const targetCat = cats.find((c) => c.id === target.categoryId);
        if (
          !targetCat ||
          !targetCat.isActive ||
          !this.vendorServiceTypes(
            target,
            serviceProducts,
            targetCat.slug,
          ).includes(r.type)
        ) {
          throw new BadRequestException(
            'النشاط ده مش بيقدم نوع الخدمة المطلوب',
          );
        }
        pinVendorId = target.id;
      }
    }
    // Coverage P1-1: finishing an UNPINNED broadcast request must
    // name the activity that did the work — reports/money never
    // attach to an unconfirmed activity.
    if (
      isOwner &&
      !isMine &&
      dto.status === 'done' &&
      !r.vendorId &&
      !pinVendorId
    ) {
      throw new BadRequestException(
        'حدد النشاط اللي نفّذ الطلب قبل تعليمه منجز — الطلب لسه مش مثبّت على نشاط',
      );
    }
    if (!isOwner) {
      if (!isMine) {
        // تجميد النشاط: تحريك التاجر لطلب خدمة كتابة نشاط؛ العميل
        // يلغي/يؤكد طلبه والمالك يحرّك عادي. الموجّه: نشاطه؛
        // المذاع: لو كل أنشطة خدماته مجمّدة ما يقبلش شغل جديد.
        const mineFrozen = await this.myServiceVendors(user.id, true);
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
        // P1-3: writes need service_requests.manage — a view-only
        // scoped employee's set is empty here and every move 403s.
        const mine = await this.myServiceVendors(user.id, true);
        const myIds = new Set(mine.map((v) => v.id));
        if (r.vendorId) {
          // Targeted request: ONLY its vendor may touch it — a
          // vendor who merely matches the type text may not accept
          // a job addressed to someone else.
          if (!myIds.has(r.vendorId)) {
            throw new ForbiddenException('الطلب ده موجّه لنشاط تاني');
          }
          if (['accepted', 'assigned'].includes(dto.status)) {
            const pinnedVendor = mine.find((v) => v.id === r.vendorId);
            if (pinnedVendor && !this.vendorPowersOn(pinnedVendor)) {
              throw new ForbiddenException(
                'صلاحيات نشاطك مش مفعّلة حاليًا — قبول طلبات جديدة بعد تفعيل صلاحيات التاجر',
              );
            }
            const catMap = await this.serviceCategoryMap();
            const cat = catMap.get(
              mine.find((v) => v.id === r.vendorId)?.categoryId ?? '',
            );
            if (
              cat &&
              (!cat.isActive ||
                !this.categorySlugsForType(r.type).includes(cat.slug))
            ) {
              throw new ForbiddenException(
                'الطلب ده مش لنوع خدمة من قسم نشاطك',
              );
            }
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
          // Coverage P1-1: a matching vendor may not finish a
          // broadcast request that was never pinned to HIS
          // activity (it may have been accepted/executed by
          // someone else) — accept/pin first, then finish.
          if (dto.status === 'done') {
            throw new ForbiddenException(
              'الطلب ده لسه مش مثبّت على نشاطك — اقبله الأول عشان يتثبّت عليك وبعدين علّمه منجز',
            );
          }
          const serviceProducts = await this.products.find({
            where: {
              kind: 'service',
              isAvailable: true,
              vendorId: In(mine.map((v) => v.id)),
            },
          });
          const catMap = await this.serviceCategoryMap();
          const candidates = mine.filter((v) => {
            const cat = catMap.get(v.categoryId);
            return (
              (!catMap.size || !!cat?.isActive) &&
              this.vendorPowersOn(v) &&
              this.vendorServiceTypes(v, serviceProducts, cat?.slug).includes(
                r.type,
              )
            );
          });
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
              // Coverage P1-1: freeze check on the sole candidate too.
              assertActivityNotFrozen(candidates[0]);
              pinVendorId = candidates[0].id;
            } else {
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
    // P1-14 + P1-7: bookingId write-once, customer/owner only,
    // attachable only on confirm, booking must be this request's
    // live service booking (same customer/vendor/date/hour).
    if (dto.bookingId && !isOwner && !isMine) {
      throw new ForbiddenException('ربط الحجز بالطلب للعميل أو مالك المنصة بس');
    }
    if (dto.bookingId !== undefined) {
      if (r.bookingId && dto.bookingId !== r.bookingId) {
        throw new BadRequestException(
          'الحجز المرتبط بالطلب ماينفعش يتغيّر أو يتمسح',
        );
      }
      if (dto.bookingId && !UUID_RE.test(dto.bookingId)) {
        throw new BadRequestException('معرّف الحجز غير صحيح');
      }
      if (!r.bookingId && dto.bookingId && dto.status !== 'confirmed') {
        throw new BadRequestException('ربط الحجز بيتم عند تأكيد الطلب بس');
      }
    }
    let confirmQuoteCheck: {
      vendorId: string;
      productId: string;
      bookingPrice: number | null;
      productPrice: number;
    } | null = null;
    let linkedBooking: {
      userId: string;
      vendorId: string | null;
      productId: string | null;
      resourceId: string | null;
      status: string;
      paymentStatus: string;
      date: string;
      startTime: string;
      totalPrice?: string | number | null;
    } | null = null;
    const effectiveBookingId = dto.bookingId || r.bookingId || null;
    let confirmVendorId: string | null = null;
    if (dto.status === 'confirmed' && !effectiveBookingId) {
      throw new BadRequestException(
        'تأكيد الطلب لازم يكون بحجز خدمة مرتبط — اختر عرضًا الأول',
      );
    }
    if (dto.status === 'cancelled' && r.status === 'confirmed' && r.bookingId) {
      throw new BadRequestException(
        'الطلب ده مؤكد بحجز — ألغي الحجز نفسه من «حجوزاتي» عشان الاسترداد يمشي صح، والطلب هيتحدّث لوحده',
      );
    }
    if (
      ['accepted', 'assigned', 'confirmed'].includes(dto.status) &&
      r.status === 'open' &&
      serviceRequestExpired(r)
    ) {
      throw new BadRequestException(
        'موعد الطلب ده فات — ماينفعش يتقبل أو يتأكد',
      );
    }
    if (effectiveBookingId && UUID_RE.test(effectiveBookingId)) {
      const bkRows = await this.ds.query<
        Array<{
          userId: string;
          vendorId: string | null;
          productId: string | null;
          resourceId: string | null;
          status: string;
          paymentStatus: string;
          date: string;
          startTime: string;
          totalPrice?: string | number | null;
        }>
      >(
        'SELECT "userId", "vendorId", "productId", "resourceId", status, "paymentStatus", date::text AS date, "startTime", "totalPrice" FROM bookings WHERE id = $1',
        [effectiveBookingId],
      );
      if (!bkRows?.length)
        throw new BadRequestException('الحجز المرتبط غير موجود');
      linkedBooking = bkRows[0];
      const bk = linkedBooking;
      if (bk.userId !== r.userId) {
        throw new ForbiddenException(
          'الحجز المرتبط لازم يكون حجز صاحب الطلب نفسه',
        );
      }
      if (dto.bookingId && dto.bookingId !== r.bookingId) {
        if (
          !bk.productId ||
          bk.resourceId ||
          !['awaiting_payment_confirmation', 'confirmed'].includes(bk.status) ||
          String(bk.date).slice(0, 10) !== String(r.date).slice(0, 10) ||
          Number(String(bk.startTime).slice(0, 2)) !== r.timeHour ||
          (r.vendorId && bk.vendorId !== r.vendorId) ||
          (pinVendorId && bk.vendorId !== pinVendorId)
        ) {
          throw new BadRequestException(
            'الحجز المرتبط لازم يكون حجز الخدمة بتاع الطلب ده بنفس الموعد والنشاط',
          );
        }
        const prod = await this.products.findOne({
          where: { id: bk.productId },
        });
        if (!prod || prod.kind !== 'service') {
          throw new BadRequestException('الحجز المرتبط لازم يكون حجز خدمة');
        }
        // Coverage P2-2: the booked product must name THIS request
        // type, its section must be active and the activity not
        // frozen at confirm time, and a chosen quote's price must
        // be the booking price.
        if (!this.productNamesType(prod, r.type)) {
          throw new BadRequestException(
            'الخدمة المحجوزة مش من نوع الخدمة المطلوب في الطلب',
          );
        }
        if (bk.vendorId) {
          const bkVendor = await this.vendors.findOne({
            where: { id: bk.vendorId },
          });
          if (bkVendor) {
            assertActivityNotFrozen(bkVendor, isOwner);
            const catMap = await this.serviceCategoryMap();
            const cat = catMap.get(bkVendor.categoryId);
            if (cat && !cat.isActive) {
              throw new BadRequestException(
                'قسم الخدمة دي موقوف مؤقتًا من إدارة المنصة',
              );
            }
          }
          const chosenQuote = await this.quotes.findOne({
            where: {
              requestId: r.id,
              vendorId: bk.vendorId,
              productId: bk.productId,
            },
            order: { createdAt: 'DESC' },
          });
          // ADV9-JS-FU dead-quote: withdrawn/expired quote is not
          // a price authority (catalog price is); live quote must
          // match exactly. Re-proven in the claim tx below.
          this.assertConfirmQuotePrice(
            chosenQuote,
            bk.totalPrice != null ? Number(bk.totalPrice) : null,
            Number(prod.price),
          );
          confirmQuoteCheck = {
            vendorId: bk.vendorId,
            productId: bk.productId,
            bookingPrice: bk.totalPrice != null ? Number(bk.totalPrice) : null,
            productPrice: Number(prod.price),
          };
        }
        confirmVendorId = bk.vendorId;
        const linked = await this.requests.findOne({
          where: { bookingId: dto.bookingId },
        });
        if (linked && linked.id !== r.id) {
          throw new ConflictException('الحجز ده مرتبط بطلب خدمة تاني خلاص');
        }
        if (!r.vendorId && bk.vendorId && !pinVendorId)
          pinVendorId = bk.vendorId;
      }
    }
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
    if (dto.status === 'done') {
      const today = cairoDayStr(new Date())!;
      if (
        r.status === 'confirmed' &&
        (!linkedBooking ||
          !['confirmed', 'completed'].includes(linkedBooking.status))
      ) {
        throw new BadRequestException(
          'الحجز المرتبط لسه مش مؤكد الدفع — ماينفعش تعلّم الطلب منجز قبل تأكيد الحجز',
        );
      }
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
        if (
          r.status === 'confirmed' &&
          !['confirmed', 'completed'].includes(linkedBooking.status)
        ) {
          throw new BadRequestException(
            'الحجز المرتبط لسه مش مؤكد الدفع — ماينفعش تعلّم الطلب منجز قبل تأكيد الحجز',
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
    let openQuoteVendorIds: string[] = [];
    if (
      pinVendorId ||
      ['confirmed', 'done', 'cancelled'].includes(dto.status)
    ) {
      try {
        const openQuotes = await this.quotes.find({
          where: { requestId: r.id, status: 'open' },
        });
        openQuoteVendorIds = [...new Set(openQuotes.map((q) => q.vendorId))];
      } catch {
        openQuoteVendorIds = [];
      }
    }
    const statusBefore = r.status;
    let claim: { affected?: number | null };
    const claimPatch = {
      status: dto.status,
      ...(pinVendorId
        ? { vendorId: pinVendorId }
        : confirmVendorId && !r.vendorId
          ? { vendorId: confirmVendorId }
          : {}),
      ...(dto.bookingId ? { bookingId: dto.bookingId } : {}),
    };
    const claimCriteria = pinVendorId
      ? { id: r.id, status: statusBefore, vendorId: IsNull() }
      : { id: r.id, status: statusBefore };
    try {
      if (typeof this.ds?.transaction === 'function') {
        // ADV9-JS-FU confirm-tx: lock the request row (the lock
        // submit/updateQuote/withdraw already take), re-prove the
        // chosen quote's liveness + price on locked state, then
        // claim + withdraw competing quotes in ONE transaction —
        // no price edit or withdrawal can slip between the price
        // check and the claim any more.
        claim = await this.ds.transaction(async (tx) => {
          const lockedReq = await tx.findOne(ServiceRequest, {
            where: { id: r.id },
            lock: { mode: 'pessimistic_write' },
          });
          if (
            !lockedReq ||
            lockedReq.status !== statusBefore ||
            (pinVendorId && lockedReq.vendorId)
          ) {
            return { affected: 0 };
          }
          if (confirmQuoteCheck) {
            const freshQuote = await tx.findOne(ServiceRequestQuote, {
              where: {
                requestId: r.id,
                vendorId: confirmQuoteCheck.vendorId,
                productId: confirmQuoteCheck.productId,
              },
              order: { createdAt: 'DESC' },
              lock: { mode: 'pessimistic_write' },
            });
            this.assertConfirmQuotePrice(
              freshQuote,
              confirmQuoteCheck.bookingPrice,
              confirmQuoteCheck.productPrice,
            );
          }
          const inner = await tx.update(
            ServiceRequest,
            claimCriteria,
            claimPatch,
          );
          if (
            inner.affected &&
            (pinVendorId ||
              ['confirmed', 'done', 'cancelled'].includes(dto.status))
          ) {
            await tx.update(
              ServiceRequestQuote,
              { requestId: r.id, status: 'open' },
              { status: 'withdrawn' },
            );
          }
          return inner;
        });
      } else {
        // Pinning claims the still-unpinned row too: two vendors
        // racing to accept/assign an owner-moved (accepted, unpinned)
        // request — exactly one pins it, the loser 409s.
        claim = await this.requests.update(claimCriteria, claimPatch);
      }
    } catch (e) {
      // Coverage P1-3: partial unique index on bookingId is the
      // concurrent-confirm backstop — surface it as a clean 409.
      const code =
        (e as { code?: string; driverError?: { code?: string } }).driverError
          ?.code ?? (e as { code?: string }).code;
      if (e instanceof QueryFailedError && code === '23505') {
        throw new ConflictException('الحجز ده مرتبط بطلب خدمة تاني خلاص');
      }
      throw e;
    }
    if (!claim.affected) {
      const fresh = await this.requests.findOne({ where: { id: r.id } });
      throw new ConflictException(
        `تغيّرت حالة الطلب — حالته دلوقتي «${fresh?.status ?? statusBefore}»، حدّث الصفحة وحاول مرة أخرى`,
      );
    }
    r.status = dto.status;
    if (pinVendorId) r.vendorId = pinVendorId;
    else if (confirmVendorId && !r.vendorId) r.vendorId = confirmVendorId;
    if (dto.bookingId) r.bookingId = dto.bookingId;
    await this.auditEvent(user, 'service_request.status_changed', r, {
      from: statusBefore,
      to: dto.status,
      vendorId: r.vendorId ?? null,
      bookingId: r.bookingId ?? null,
    });
    // Gap-ops B: quote competition ends when the job is pinned to
    // an activity or reaches confirmed/done/cancelled — no quote
    // stays 'open' on a taken/closed request. (Submit/choose also
    // re-check the pinned/closed shape, so a race cannot land a
    // quote or a choose in the window before this update.)
    if (
      typeof this.ds?.transaction !== 'function' &&
      (pinVendorId || ['confirmed', 'done', 'cancelled'].includes(dto.status))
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
    // P2-5: vendors whose open quotes were withdrawn by this move
    // (accept/confirm/cancel) hear that the competition closed —
    // except the winning/pinned activity itself.
    try {
      for (const qvId of openQuoteVendorIds) {
        if (qvId === (r.vendorId ?? null)) continue;
        const qv = await this.vendors.findOne({ where: { id: qvId } });
        if (!qv || qv.ownerId === user.id) continue;
        await this.notify(
          qv.ownerId,
          'service_request',
          'اتقفل طلب خدمة كنت مقدم عليه عرض',
          `طلب الخدمة «${r.type}» (${r.requestNumber}) اتحسم واتسحب عرضك المفتوح عليه`,
          {
            serviceRequestId: r.id,
            requestNumber: r.requestNumber,
            vendorId: qvId,
            status: dto.status,
          },
        );
      }
    } catch {
      /* best effort */
    }
    if (isOwner || isMine) return this.present(saved);
    const mineNow = await this.myServiceVendors(user.id);
    return this.present(saved, {
      kind: 'vendor',
      vendorIds: new Set(mineNow.map((v) => v.id)),
    });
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
    // P2-4: a confirmed request (or a done one with a booking) is a
    // money record — hard delete would orphan the booking/refund
    // trail. Cancel the booking / close the lifecycle instead.
    if (r.status === 'confirmed' || (r.status === 'done' && r.bookingId)) {
      throw new ConflictException(
        'طلب الخدمة المؤكد بحجز ماينفعش يتمسح — ألغي الحجز أو اقفل دورة الطلب الأول',
      );
    }
    const { requestNumber, type } = r;
    const notifyVendorId = r.vendorId ?? null;
    const notifyCustomerId = r.userId;
    const actor = await this.users.findOne({ where: { id: admin.id } });
    // Coverage P1-2: lock the row and RE-CHECK the money guard
    // inside the transaction (a concurrent confirm-with-booking
    // between the pre-check and the delete used to lose its
    // record), and write the audit row in the SAME transaction —
    // no 500-after-delete, no unaudited delete.
    await this.ds.transaction(async (tx) => {
      const reqRepo = tx.getRepository(ServiceRequest);
      const locked =
        typeof reqRepo.findOne === 'function'
          ? await reqRepo.findOne({
              where: { id },
              lock: { mode: 'pessimistic_write' },
            })
          : r;
      if (!locked) throw new NotFoundException('طلب الخدمة غير موجود');
      if (
        locked.status === 'confirmed' ||
        (locked.status === 'done' && locked.bookingId)
      ) {
        throw new ConflictException(
          'طلب الخدمة المؤكد بحجز ماينفعش يتمسح — ألغي الحجز أو اقفل دورة الطلب الأول',
        );
      }
      await tx.getRepository(ServiceRequestQuote).delete({ requestId: id });
      await reqRepo.delete({ id });
      const auditRepo = tx.getRepository(AuditLog);
      if (
        typeof auditRepo.save === 'function' &&
        typeof auditRepo.create === 'function'
      ) {
        await auditRepo.save(
          auditRepo.create({
            actorId: admin.id,
            actorName: actor?.fullName ?? null,
            action: 'service_request.deleted',
            resourceType: 'service_request',
            resourceId: id,
            resourceName: requestNumber,
            details: { requestNumber, type, status: locked.status },
          }),
        );
      }
    });
    // P2-4: the concerned parties hear about the deletion.
    try {
      if (notifyCustomerId !== admin.id) {
        await this.notify(
          notifyCustomerId,
          'service_request',
          'اتمسح طلب خدمة',
          `اتمسح طلب الخدمة «${type}» (${requestNumber}) من إدارة المنصة`,
          { serviceRequestId: id, requestNumber },
        );
      }
      if (notifyVendorId) {
        const v = await this.vendors.findOne({
          where: { id: notifyVendorId },
        });
        if (v && v.ownerId !== admin.id) {
          await this.notify(
            v.ownerId,
            'service_request',
            'اتمسح طلب خدمة',
            `اتمسح طلب الخدمة «${type}» (${requestNumber}) من إدارة المنصة`,
            { serviceRequestId: id, requestNumber, vendorId: notifyVendorId },
          );
        }
      }
    } catch {
      /* best effort — deletion already landed + audited */
    }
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
  mine(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listMine(u, limit, offset);
  }
  /** Static routes before :id (same pattern as /orders/mine): 'mine',
   *  'vendor' and the owner list must not fall through to @Get(':id')
   *  and 500 on a uuid cast. */
  @RequirePermissions('service_requests.view')
  @Get('vendor')
  vendor(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listVendor(u, limit, offset);
  }
  @RequirePermissions('service_requests.view')
  @Get()
  all(
    @CurrentUser() u: AuthedUser,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listAll(u, status, limit, offset);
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
  /** Option-B delta: page the rest of a request's quotes. */
  @RequirePermissions('service_requests.view')
  @Get(':id/quotes')
  listQuotes(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.listQuotes(u, id, limit, offset);
  }
  @RequirePermissions('service_requests.manage')
  @Post(':id/quotes')
  submitQuote(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateQuoteDto,
  ) {
    return this.svc.submitQuote(u, id, dto);
  }
  /** P2-2 — withdraw my own open quote. */
  @RequirePermissions('service_requests.manage')
  @Delete(':id/quotes/:quoteId')
  withdrawQuote(
    @Param('id') id: string,
    @Param('quoteId') quoteId: string,
    @CurrentUser() u: AuthedUser,
  ) {
    return this.svc.withdrawQuote(u, id, quoteId);
  }
  /** P2-2 — edit my own open quote's price/note. */
  @RequirePermissions('service_requests.manage')
  @Patch(':id/quotes/:quoteId')
  updateQuote(
    @Param('id') id: string,
    @Param('quoteId') quoteId: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateQuoteDto,
  ) {
    return this.svc.updateQuote(u, id, quoteId, dto);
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
      AppConfig,
    ]),
  ],
  providers: [ServiceRequestsService],
  controllers: [ServiceRequestsController],
  exports: [ServiceRequestsService],
})
export class ServiceRequestsModule {}
