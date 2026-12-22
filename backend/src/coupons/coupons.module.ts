// Server-side coupons (fix round 2, D7, 2026-12-07).
//
// The offers tab used to be local demo data only: the creation form
// (frontend ~8339) rendered ONLY when !window.__API_BOOT, and in live
// API mode the tab showed «الكوبونات غير مفعّلة على المنصة بعد». The
// coupons themselves (DIARB10, OLD20) were local seeds applied
// client-side only — a customer could claim any discount by editing
// the request. Now: a real table, an owner-only full list + writes,
// a public active-only read (home / loyalty tab), a validate endpoint
// for the cart preview, and — the part that matters — the discount is
// computed AND validated server-side at order creation
// (CommerceService.createOrder via CouponsService.resolveForOrder).
// No payment, no fees; a coupon only ever reduces an order's
// merchant total (subtotal), never the cash delivery fee.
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
  ConflictException,
  BadRequestException,
  HttpException,
  HttpStatus,
  ValidationPipe,
} from '@nestjs/common';
import { seedHealEnabled } from '../env-bool';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import {
  Repository,
  QueryFailedError,
  DataSource,
  EntityManager,
} from 'typeorm';
import {
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  IsIn,
  IsInt,
  Min,
  MinLength,
  MaxLength,
  Max,
} from 'class-validator';
import { Coupon, Vendor, User, AuditLog, AppConfig } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  assertOwnerOrGrantedForVendor,
  effectivePermissions,
} from '../rbac';
import { parsePagination } from '../pagination';
import { assertMoneyCap, isRealDateStr } from '../input-limits';
import { percentOfWholeEgp, toPiasters, fromPiasters } from '../money';
import {
  fetchStaleTranslationFields,
  fillContentI18nOnRead,
  staleFieldsMatchingRow,
} from '../content-i18n';
import { assertActivityNotFrozen } from '../commission-freeze';
import { sharedLimiter } from '../scale/shared-limiter';
import type { SharedLimiter } from '../scale/shared-limiter';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Codes are stored uppercased (trimmed): «diarb10» and «DIARB10» are
 *  the same coupon, and the unique index on `code` is the backstop
 *  against a race. */
// وحّد كود الكوبون قبل التخزين والمقارنة (إزالة المسافات والأحرف الكبيرة) حتى لا يتكرر الكود نفسه بصيغتين.
export function normalizeCouponCode(code: string): string {
  return String(code ?? '')
    .trim()
    .toUpperCase();
}

/** The discount a coupon gives on a merchant subtotal — pure, so the
 *  unit spec can pin it without a DB. A pct coupon takes value% of
 *  the subtotal (rounded to whole EGP, like the old client-side
 *  couponDiscount); a fixed coupon takes value EGP. Either way the
 *  discount never exceeds the subtotal and is never negative — a
 *  coupon can zero an order, never pay the customer. */
// احسب قيمة الخصم: نسبة مئوية أو مبلغ ثابت، وبحد أقصى إجمالي الطلب — الخصم لا يجعل الإجمالي سالبًا أبدًا.
export function computeCouponDiscount(
  coupon: { type: string; value: number | string },
  subtotal: number,
): number {
  // exact بالقروش (ultimate-money): النسبة لجنيه كامل بنفس سياسة
  // المنتج القائمة لكن بلا انزلاق float عند حد النصف
  // (36.8 عند 93.75% = 34.5 → 35، وكان Math.round يعطي 34)،
  // والثابت يُقرَّب لقرشه ويُحبس داخل الإجمالي بالقرش.
  const stP = toPiasters(subtotal);
  const vP = toPiasters(coupon.value);
  if (stP <= 0n || vP <= 0n) return 0;
  if (coupon.type === 'pct') {
    const rawP = BigInt(percentOfWholeEgp(subtotal, coupon.value)) * 100n;
    return fromPiasters(rawP < stP ? rawP : stP);
  }
  return fromPiasters(vP < stP ? vP : stP);
}

export class CreateCouponDto {
  @IsString() @MinLength(1) @MaxLength(32) code!: string;
  @IsIn(['pct', 'fixed']) type!: 'pct' | 'fixed';
  @IsNumber({ maxDecimalPlaces: 2 }) @Max(99999999.99) value!: number;
  @IsOptional() @IsString() @MaxLength(200) description?: string;
  /** Optional scope: a vendor UUID — the coupon then applies to that
   *  vendor's orders only. Null/omitted = platform-wide. */
  @IsOptional() @IsString() @MaxLength(128) vendorId?: string;
  /** Optional expiry (ISO date/datetime). Null/omitted = never expires. */
  @IsOptional() @IsString() @MaxLength(64) expiresAt?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  /** Wallet-extra P1-2 caps: null/omitted = unlimited. */
  @IsOptional() @IsInt() @Min(1) @Max(100000000) maxUses?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(1000000) maxUsesPerUser?: number | null;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  minSubtotal?: number | null;
  @IsOptional() @IsBoolean() firstOrderOnly?: boolean;
}

export class UpdateCouponDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(32) code?: string;
  @IsOptional() @IsIn(['pct', 'fixed']) type?: 'pct' | 'fixed';
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Max(99999999.99)
  value?: number;
  @IsOptional() @IsString() @MaxLength(200) description?: string;
  @IsOptional() @IsString() @MaxLength(128) vendorId?: string | null;
  @IsOptional() @IsString() @MaxLength(64) expiresAt?: string | null;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(100000000) maxUses?: number | null;
  @IsOptional() @IsInt() @Min(1) @Max(1000000) maxUsesPerUser?: number | null;
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(99999999.99)
  minSubtotal?: number | null;
  @IsOptional() @IsBoolean() firstOrderOnly?: boolean;
}

// شكل الكوبون كما يُرسل للواجهة (بلا حقول داخلية).
// Depths P2-6: scope is explicit and fail-closed. 'public' (default)
// is only for active platform coupons (vendorId null) — a vendor /
// inactive coupon presented publicly has its code redacted, so a
// future public caller cannot publish private codes by accident.
// 'admin' callers (owner list, create/update responses) opt in.
function presentCoupon(
  c: Coupon,
  scope: 'public' | 'admin' = 'public',
  staleFields: string[] = [],
) {
  const publicSafe = scope === 'admin' || (!c.vendorId && c.active);
  // R3 EN residue: legacy coupons without descriptionEn are filled
  // on read so the EN offers screen never shows raw Arabic.
  // i18n8 P1-1: stale manual descriptionEn masked for the public.
  c = fillContentI18nOnRead(
    c as unknown as Record<string, unknown>,
    scope === 'public' ? staleFields : [],
  ) as unknown as Coupon;
  return {
    id: c.id,
    code: publicSafe ? c.code : null,
    type: c.type,
    value: Number(c.value),
    description: c.description ?? null,
    desc: c.description ?? null,
    descriptionEn: c.descriptionEn ?? null,
    active: c.active,
    vendorId: c.vendorId ?? null,
    maxUses: scope === 'admin' ? (c.maxUses ?? null) : null,
    maxUsesPerUser: scope === 'admin' ? (c.maxUsesPerUser ?? null) : null,
    minSubtotal: c.minSubtotal == null ? null : Number(c.minSubtotal),
    firstOrderOnly: !!c.firstOrderOnly,
    expiresAt: c.expiresAt ? new Date(c.expiresAt).toISOString() : null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

/** 23:59:59 Africa/Cairo on YYYY-MM-DD as a UTC Date (DST-aware via
 *  Intl offset resolution; two passes settle the offset at that
 *  local time). Pure — unit-pinned. */
export function cairoEndOfDayUtc(day: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Cairo',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const offsetAt = (utcMs: number): number => {
    const parts = Object.fromEntries(
      fmt.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]),
    );
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second),
    );
    return asUtc - utcMs;
  };
  const localAsUtc = Date.UTC(y, mo - 1, d, 23, 59, 59);
  let utc = localAsUtc - offsetAt(localAsUtc);
  utc = localAsUtc - offsetAt(utc);
  return new Date(utc);
}

@Injectable()
export class CouponsService {
  constructor(
    @InjectRepository(Coupon) private coupons: Repository<Coupon>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectDataSource() private ds: DataSource,
  ) {}

  /** D7 seed: DIARB10 (10% off, first order, once per customer).
   *  Wallet-extra P1-1: the seed runs ONCE per database, guarded by
   *  the app_config tombstone `coupons_seed_diarb10_v1` (migration
   *  wallet-extra-coupons-points-booking.sql backfills it on existing
   *  DBs). Deleting or renaming DIARB10 afterwards is FINAL — the
   *  old heal resurrected it on the next public GET /coupons, and
   *  two concurrent first visits raced into a 23505 500. Boot-only
   *  now (main.ts); the public list never writes. */
  // بذرة DIARB10 مرة واحدة بس لكل قاعدة (علامة دائمة) — حذفها أو تغيير كودها نهائي وميرجعش لوحده.
  async healCouponsSeed() {
    if (!seedHealEnabled()) return { seeded: false, reason: 'SEED off' };
    const marker = await this.config.findOne({
      where: { key: 'coupons_seed_diarb10_v1' },
    });
    if (marker)
      return { seeded: false, reason: 'DIARB10 seed already decided' };
    const existing = await this.coupons.findOne({
      where: { code: 'DIARB10' },
    });
    let seeded = false;
    if (!existing) {
      try {
        await this.coupons.save(
          this.coupons.create({
            code: 'DIARB10',
            type: 'pct',
            value: 10,
            description: 'خصم 10% على أول طلب',
            active: true,
            firstOrderOnly: true,
            maxUsesPerUser: 1,
          }),
        );
        seeded = true;
      } catch (e) {
        // Concurrent boot replica won the insert — that is success.
        if (!(
          e instanceof QueryFailedError &&
          (e as QueryFailedError & { code?: string }).code === '23505'
        ))
          throw e;
      }
    }
    try {
      await this.config.save(
        this.config.create({
          key: 'coupons_seed_diarb10_v1',
          value: { seeded: true },
          description:
            'DIARB10 seed already decided — deleting/renaming it is final',
        }),
      );
    } catch (e) {
      if (!(
        e instanceof QueryFailedError &&
        (e as QueryFailedError & { code?: string }).code === '23505'
      ))
        throw e;
    }
    return seeded
      ? { seeded: true, code: 'DIARB10' }
      : { seeded: false, reason: 'DIARB10 already exists' };
  }

  private isExpired(c: Coupon): boolean {
    return !!c.expiresAt && new Date(c.expiresAt).getTime() <= Date.now();
  }

  /** Public read: active, unexpired PLATFORM coupons only.
   *  Wallet-extra P1-1/P2-1: no heal/write on this unauthenticated
   *  path, and vendor-scoped coupons are private to that activity —
   *  listing them here handed every visitor the merchant's code. */
  // الكوبونات العامة المفعّلة بس — كوبون نشاط معين خاص بيه ومبيظهرش للعامة، والقراءة دي مبتكتبش حاجة.
  async listActive(page?: {
    limit?: unknown;
    offset?: unknown;
    page?: unknown;
  }) {
    // Coverage-API P2-4: platform/active/unexpired in SQL + bounded
    // page (default/max 500) — vendor/expired rows can no longer
    // crowd the public list out of its own cap.
    const pg = parsePagination(page, 500, 500);
    const rows = await this.coupons
      .createQueryBuilder('c')
      .where('c.active = true')
      .andWhere('c."vendorId" IS NULL')
      .andWhere('(c."expiresAt" IS NULL OR c."expiresAt" > :now)', {
        now: new Date(),
      })
      .orderBy('c.createdAt', 'ASC')
      .take(pg.take)
      .skip(pg.skip)
      .getMany();
    const staleCoupons = await fetchStaleTranslationFields(
      this.ds,
      'coupons',
      rows.map((c) => c.id),
    );
    return rows.map((c) =>
      presentCoupon(
        c,
        'public',
        staleFieldsMatchingRow(
          c as unknown as Record<string, unknown>,
          staleCoupons.get(c.id),
        ),
      ),
    );
  }

  /** Owner admin list: everything, including inactive/expired. */
  // كل الكوبونات (للمالك في لوحة الإدارة)، مفعّلة وموقوفة.
  async listAll(
    user?: AuthedUser,
    page?: { limit?: unknown; offset?: unknown; page?: unknown },
  ) {
    // Coverage-API P2-4: bounded page (default/max 500); the scoped
    // holder's vendor filter is a DB condition, not a post-filter.
    const pg = parsePagination(page, 500, 500);
    let scopeVendorId: string | null = null;
    if (user) {
      const eff = await effectivePermissions(this.ds, user);
      scopeVendorId = eff.scopeVendorId ?? null;
    }
    const rows = await this.coupons.find({
      ...(scopeVendorId ? { where: { vendorId: scopeVendorId } } : {}),
      order: { createdAt: 'DESC' },
      take: pg.take,
      skip: pg.skip,
    });
    return rows.map((c) => presentCoupon(c, 'admin'));
  }
  /** Own-activity delegation (coupons.manage): the platform owner and
   *  an unscoped platform delegate act on any coupon (incl. the
   *  platform-wide vendor-less one); a scoped holder only on his
   *  vendor's; a team employee ONLY on an explicit coupons.manage
   *  grant at that coupon's vendor — platform/other-activity = 403. */
  private async assertCouponScope(
    user: AuthedUser | undefined,
    vendorId: string | null | undefined,
    // Money-adv8 P2-5: checks run on the caller's transaction
    // manager when given — a permission revoke / freeze landing
    // concurrently is read inside the same tx that writes, not
    // on a second connection outside the row lock (TOCTOU).
    em?: EntityManager | null,
  ) {
    if (!user) return;
    await assertOwnerOrGrantedForVendor(em ?? this.ds, user, vendorId ?? null, [
      'coupons.manage',
    ]);
  }

  /** Reassigning a coupon's vendorId (to the platform or another
   *  activity) is a platform act: owner / UNSCOPED coupons.manage
   *  delegate only. A team grant or a scoped role manages his own
   *  activity's coupons in place — he never moves one out of (or
   *  into) his activity. */
  private async assertCouponReassign(
    user: AuthedUser | undefined,
    em?: EntityManager | null,
  ) {
    if (!user) return;
    const db = em
      ? await em.findOne(User, { where: { id: user.id } })
      : await this.users.findOne({ where: { id: user.id } });
    if (db?.role === 'admin') return;
    const eff = await effectivePermissions(em ?? this.ds, user);
    if (
      !eff.scopeVendorId &&
      (eff.permissions.includes('*') ||
        eff.permissions.includes('coupons.manage'))
    )
      return;
    throw new ForbiddenException(
      'نقل الكوبون لنشاط تاني أو للمنصة لمالك المنصة أو موظفها المفوَّض بس — موظف النشاط يدير كوبونات نشاطه في مكانها',
    );
  }

  /** إصلاح اشتراكات إضافية P2-7: التاجر المجمّد وفريقه قراءة
   *  فقط — الكوبون تغيير سعر فعلي (خصم) فلا إنشاء/تعديل/حذف
   *  أثناء التجميد. مالك المنصة وموظفها المفوَّض غير المقيّد
   *  بنشاط مستثنيان (مش «التاجر وفريقه»). */
  private async assertCouponVendorNotFrozen(
    user: AuthedUser | undefined,
    vendorId: string | null | undefined,
    em?: EntityManager | null,
  ) {
    if (!user || !vendorId) return;
    const v = em
      ? await em.findOne(Vendor, { where: { id: vendorId } })
      : await this.vendors.findOne({ where: { id: vendorId } });
    if (!v || !v.activityFrozen) return;
    const db = em
      ? await em.findOne(User, { where: { id: user.id } })
      : await this.users.findOne({ where: { id: user.id } });
    if (db?.role === 'admin') return;
    if (v.ownerId !== user.id) {
      const eff = await effectivePermissions(em ?? this.ds, user);
      if (
        !eff.scopeVendorId &&
        (eff.permissions.includes('*') ||
          eff.permissions.includes('coupons.manage'))
      )
        return;
    }
    assertActivityNotFrozen(v);
  }

  private async assertVendorScope(vendorId?: string | null) {
    if (vendorId === undefined || vendorId === null || vendorId === '')
      return null;
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v) throw new NotFoundException('النشاط غير موجود');
    return v.id;
  }

  private validateValue(type: string, value: number) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new BadRequestException('قيمة الكوبون لازم تبقى رقم أكبر من صفر');
    }
    if (type === 'pct' && value > 100) {
      throw new BadRequestException('النسبة المئوية لا تتجاوز 100%');
    }
    // R4-D462: a fixed coupon above decimal(10,2) overflowed at save
    // (500) — named Arabic 400 instead.
    if (type === 'fixed') assertMoneyCap(value, 'قيمة الكوبون');
  }

  /** Wallet-extra P1-2/P1-3: caps are positive integers / a money
   *  floor, and a 100% coupon (zero-total orders) is a platform-owner
   *  act — a coupons.manage employee may discount, never give the
   *  goods away; every change is audit-logged below either way. */
  private validateCaps(
    dto: {
      maxUses?: number | null;
      maxUsesPerUser?: number | null;
      minSubtotal?: number | null;
    },
    type: string,
    value: number,
    user?: AuthedUser,
  ) {
    for (const [field, v] of [
      ['maxUses', dto.maxUses],
      ['maxUsesPerUser', dto.maxUsesPerUser],
    ] as const) {
      if (v !== undefined && v !== null && (!Number.isInteger(v) || v < 1))
        throw new BadRequestException(
          `حد استخدام الكوبون (${field}) لازم يكون عددًا صحيحًا واحدًا على الأقل أو فاضيًا بلا حد`,
        );
    }
    if (
      dto.minSubtotal !== undefined &&
      dto.minSubtotal !== null &&
      (!(dto.minSubtotal >= 0) || !Number.isFinite(dto.minSubtotal))
    )
      throw new BadRequestException('الحد الأدنى للسلة لازم يكون صفرًا أو أكتر');
    if (dto.minSubtotal != null)
      assertMoneyCap(dto.minSubtotal, 'الحد الأدنى للسلة');
    if (type === 'pct' && value >= 100 && user && user.role !== 'admin')
      throw new ForbiddenException(
        'كوبون 100% (طلب بصفر) لمالك المنصة بس — موظف الكوبونات يقدر يعمل خصم أقل من 100%',
      );
    // Subs-wallet adv5 wallet P1-1: pct 99.99 was the same
    // giveaway through the side door (fixed-amount equivalent
    // was capped in money-adv5). Non-owner pct caps at 90%.
    if (type === 'pct' && value > 90 && user && user.role !== 'admin')
      throw new ForbiddenException(
        'كوبون نسبة أكتر من 90% لمالك المنصة بس — موظف الكوبونات يقدر يعمل خصم لحد 90%',
      );
    // Money-adv5 P1-4: the guard is on the EFFECT, not the type —
    // a fixed coupon zeroes any basket up to its value (discount
    // caps at the subtotal), so fixed 50000 was a 100% coupon by
    // another name. A non-owner fixed coupon must carry a basket
    // floor strictly above its value: every qualifying basket
    // then still pays something. The platform owner is exempt
    // (same rule as pct 100).
    if (type === 'fixed' && user && user.role !== 'admin') {
      const floor = dto.minSubtotal == null ? null : Number(dto.minSubtotal);
      if (floor == null || !(floor > value))
        throw new ForbiddenException(
          'كوبون بمبلغ ثابت يقدر يصفّر الطلب لمالك المنصة بس — حط حدًا أدنى للسلة أكبر من قيمة الكوبون عشان العميل يدفع جزءًا دايمًا',
        );
    }
  }

  private couponSnapshot(c: Coupon) {
    return {
      code: c.code,
      type: c.type,
      value: Number(c.value),
      description: c.description ?? null,
      active: c.active,
      vendorId: c.vendorId ?? null,
      maxUses: c.maxUses ?? null,
      maxUsesPerUser: c.maxUsesPerUser ?? null,
      minSubtotal: c.minSubtotal == null ? null : Number(c.minSubtotal),
      firstOrderOnly: !!c.firstOrderOnly,
      expiresAt: c.expiresAt ? new Date(c.expiresAt).toISOString() : null,
    };
  }

  private parseExpiry(expiresAt?: string | null): Date | null | undefined {
    if (expiresAt === undefined) return undefined;
    if (expiresAt === null || expiresAt === '') return null;
    // R4-D464: `new Date('2026-02-30')` silently rolls to Mar 2 —
    // an impossible calendar day in the date part is a 400, never a
    // shifted expiry.
    const dayPart = expiresAt.trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dayPart) && !isRealDateStr(dayPart)) {
      throw new BadRequestException(
        'تاريخ انتهاء الصلاحية غير صحيح — اكتب تاريخًا حقيقيًا',
      );
    }
    // Wallet-extra P2-7: a date-only expiry means «valid through
    // that day» in Egypt — `new Date('2026-12-31')` is midnight UTC
    // (02:00/03:00 Cairo), killing the coupon at dawn on its last
    // day. Resolve to 23:59:59 Africa/Cairo via Intl (DST-aware).
    const trimmed = expiresAt.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const endUtc = cairoEndOfDayUtc(trimmed);
      if (!endUtc)
        throw new BadRequestException('تاريخ انتهاء الصلاحية غير صحيح');
      return endUtc;
    }
    const d = new Date(expiresAt);
    if (Number.isNaN(d.getTime()))
      throw new BadRequestException('تاريخ انتهاء الصلاحية غير صحيح');
    return d;
  }

  /** Subs-wallet adv5 wallet P2-1: coupon write + audit row in
   *  ONE transaction (a crash between them left an unaudited
   *  coupon change — raise to 90%, use, restore, zero trace).
   *  Fake-DS unit mocks without transaction keep the direct path. */
  private async withCouponTx<T>(
    fn: (tx: EntityManager | null) => Promise<T>,
  ): Promise<T> {
    if (this.ds && typeof this.ds.transaction === 'function') {
      return this.ds.transaction((tx) => fn(tx));
    }
    return fn(null);
  }

  // أنشئ كوبونًا جديدًا (المالك فقط)؛ الكود المكرر مرفوض.
  async create(dto: CreateCouponDto, user?: AuthedUser) {
    const code = normalizeCouponCode(dto.code);
    if (!code) throw new BadRequestException('كود الكوبون مطلوب');
    this.validateValue(dto.type, dto.value);
    this.validateCaps(dto, dto.type, dto.value, user);
    const vendorId = await this.assertVendorScope(dto.vendorId);
    const expiry = this.parseExpiry(dto.expiresAt);
    const actorName = user
      ? ((await this.users.findOne({ where: { id: user.id } }))?.fullName ??
        null)
      : null;
    try {
      const saved = await this.withCouponTx(async (tx) => {
        // Money-adv8 P2-5: scope/freeze re-checked inside the tx.
        await this.assertCouponScope(user, vendorId, tx);
        await this.assertCouponVendorNotFrozen(user, vendorId, tx);
        const coupons = tx ? tx.getRepository(Coupon) : this.coupons;
        const row = await coupons.save(
          coupons.create({
            code,
            type: dto.type,
            value: dto.value,
            description: dto.description?.trim() || undefined,
            active: dto.active !== false,
            vendorId: vendorId ?? null,
            maxUses: dto.maxUses ?? null,
            maxUsesPerUser: dto.maxUsesPerUser ?? null,
            minSubtotal: dto.minSubtotal ?? null,
            firstOrderOnly: !!dto.firstOrderOnly,
            expiresAt: expiry ?? null,
          }),
        );
        if (user) {
          const audit = tx ? tx.getRepository(AuditLog) : this.audit;
          await audit.save(
            audit.create({
              actorId: user.id,
              actorName,
              action: 'coupon.created',
              resourceType: 'coupon',
              resourceId: row.id,
              resourceName: row.code,
              details: { after: this.couponSnapshot(row) },
            }),
          );
        }
        return row;
      });
      return presentCoupon(saved, 'admin');
    } catch (e) {
      if (
        e instanceof QueryFailedError &&
        (e as QueryFailedError & { code?: string }).code === '23505'
      ) {
        throw new ConflictException('هذا الكود مستخدم بالفعل — اختر كودًا آخر');
      }
      throw e;
    }
  }

  // عدّل كوبونًا (نسبة/مبلغ/تفعيل/انتهاء) — المالك فقط.
  async update(id: string, dto: UpdateCouponDto, user?: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الكوبون غير موجود');
    const actorName = user
      ? ((await this.users.findOne({ where: { id: user.id } }))?.fullName ??
        null)
      : null;
    try {
      // Money-adv7 P2-2: read-validate-mutate-save under a row
      // lock in ONE transaction. The old flow read outside the tx
      // and saved the whole entity, so two concurrent updates to
      // different fields lost one of them (lost update).
      const saved = await this.withCouponTx(async (tx) => {
        const coupons = tx ? tx.getRepository(Coupon) : this.coupons;
        const c = tx
          ? await tx.findOne(Coupon, {
              where: { id },
              lock: { mode: 'pessimistic_write' },
            })
          : await coupons.findOne({ where: { id } });
        if (!c) throw new NotFoundException('الكوبون غير موجود');
        await this.assertCouponScope(user, c.vendorId, tx);
        // Wallet-extra P1-3: snapshot BEFORE any mutation.
        const before = this.couponSnapshot(c);
        if (
          dto.vendorId !== undefined &&
          (dto.vendorId || null) !== (c.vendorId ?? null)
        ) {
          await this.assertCouponReassign(user, tx);
        }
        await this.assertCouponVendorNotFrozen(user, c.vendorId, tx);
        if (dto.vendorId)
          await this.assertCouponVendorNotFrozen(user, dto.vendorId, tx);
        if (dto.code !== undefined) {
          const code = normalizeCouponCode(dto.code);
          if (!code) throw new BadRequestException('كود الكوبون مطلوب');
          if (code !== c.code) {
            const clash = await coupons.findOne({ where: { code } });
            if (clash)
              throw new ConflictException(
                'هذا الكود مستخدم بالفعل — اختر كودًا آخر',
              );
          }
          c.code = code;
        }
        const nextType = dto.type ?? c.type;
        const nextValue = dto.value ?? Number(c.value);
        if (dto.type !== undefined || dto.value !== undefined)
          this.validateValue(nextType, nextValue);
        this.validateCaps(
          {
            ...dto,
            minSubtotal:
              dto.minSubtotal !== undefined ? dto.minSubtotal : c.minSubtotal,
          },
          nextType,
          nextValue,
          user,
        );
        if (dto.type !== undefined) c.type = dto.type;
        if (dto.value !== undefined) c.value = dto.value;
        if (dto.description !== undefined)
          c.description = dto.description?.trim() || undefined;
        if (dto.vendorId !== undefined)
          c.vendorId = await this.assertVendorScope(dto.vendorId);
        if (dto.expiresAt !== undefined)
          c.expiresAt = this.parseExpiry(dto.expiresAt) ?? null;
        if (dto.active !== undefined) c.active = dto.active;
        if (dto.maxUses !== undefined) c.maxUses = dto.maxUses;
        if (dto.maxUsesPerUser !== undefined)
          c.maxUsesPerUser = dto.maxUsesPerUser;
        if (dto.minSubtotal !== undefined) c.minSubtotal = dto.minSubtotal;
        if (dto.firstOrderOnly !== undefined)
          c.firstOrderOnly = dto.firstOrderOnly;
        const row = await coupons.save(c);
        if (user) {
          const audit = tx ? tx.getRepository(AuditLog) : this.audit;
          await audit.save(
            audit.create({
              actorId: user.id,
              actorName,
              action: 'coupon.updated',
              resourceType: 'coupon',
              resourceId: row.id,
              resourceName: row.code,
              details: { before, after: this.couponSnapshot(row) },
            }),
          );
        }
        return row;
      });
      return presentCoupon(saved, 'admin');
    } catch (e) {
      if (
        e instanceof QueryFailedError &&
        (e as QueryFailedError & { code?: string }).code === '23505'
      ) {
        throw new ConflictException('هذا الكود مستخدم بالفعل — اختر كودًا آخر');
      }
      throw e;
    }
  }

  /** R64 (D4 + D5) — coupon delete is owner-only (DB role first
   *  line), with an audit row after the delete. */
  // احذف كوبونًا — المالك فقط.
  async remove(id: string, user: AuthedUser) {
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('الكوبون غير موجود');
    const c0 = await this.coupons.findOne({ where: { id } });
    if (!c0) throw new NotFoundException('الكوبون غير موجود');
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    await this.withCouponTx(async (tx) => {
      const coupons = tx ? tx.getRepository(Coupon) : this.coupons;
      const audit = tx ? tx.getRepository(AuditLog) : this.audit;
      // Money-adv8 P2-5: row lock + scope/freeze/usage checks all
      // inside the tx (was: checks on other connections, delete
      // of a stale entity).
      const c = tx
        ? await tx.findOne(Coupon, {
            where: { id },
            lock: { mode: 'pessimistic_write' },
          })
        : c0;
      if (!c) throw new NotFoundException('الكوبون غير موجود');
      // R1-D401 + own-activity delegation (see assertCouponScope).
      await this.assertCouponScope(user, c.vendorId, tx);
      await this.assertCouponVendorNotFrozen(user, c.vendorId, tx);
      // Money-adv5 P2-1: deleting a capped coupon that already has
      // usage and re-creating the same code minted a fresh cap
      // (new identity, zero count). Deactivate instead.
      if (c.maxUses != null || c.maxUsesPerUser != null) {
        const q = (tx ? tx.query.bind(tx) : this.ds.query.bind(this.ds)) as <T>(
          sql: string,
          params?: unknown[],
        ) => Promise<T>;
        const used = await q<Array<{ n: number }>>(
          `SELECT count(*)::int AS n FROM orders
            WHERE "couponId" = $1
               OR ("couponId" IS NULL AND "couponCode" = $2)`,
          [c.id, c.code],
        );
        if (Number(used?.[0]?.n ?? 0) > 0)
          throw new ConflictException(
            'الكوبون ده له حد استخدام واتستخدم قبل كده — ماينفعش يتمسح عشان حدّه ما يتصفّرش بإعادة إنشائه، عطّله بدل الحذف',
          );
      }
      await coupons.remove(c);
      await audit.save(
        audit.create({
          actorId: user.id,
          actorName: dbUser?.fullName ?? null,
          action: 'coupon.deleted',
          resourceType: 'coupon',
          resourceId: id,
          resourceName: c.code,
          details: { code: c.code },
        }),
      );
    });
    return { deleted: true };
  }

  /** The single validation path for a coupon against an order: the
   *  cart preview (GET /coupons/validate) and order creation
   *  (CommerceService) both go through here, so a code the preview
   *  accepted can never be rejected at creation for a different
   *  reason — and a code the preview rejected can never slip through
   *  creation. Returns the coupon + the discount for the given
   *  subtotal; any failure is a 400 with an Arabic message. */
  // تحقق من الكوبون لطلب ما واحسب خصمه (الكود + الإجمالي + التاجر)؛ كود غير صالح أو منتهٍ أو موقوف يرفض.
  async resolveForOrder(
    code: string,
    subtotal: number,
    vendorId?: string,
    manager?: EntityManager,
    opts?: { userId?: string; excludeOrderId?: string },
  ): Promise<{ coupon: Coupon; discount: number }> {
    const normalized = normalizeCouponCode(code);
    if (!normalized) throw new BadRequestException('كود الكوبون مطلوب');
    // Audit-arch: callers inside a transaction pass their manager so
    // the read rides the tx connection instead of starving the pool
    // (max=10) for a second one while holding row locks.
    // Concurrency audit 2026-12-15: the in-tx read takes a write lock
    // on the coupon row, so a concurrent deactivate/value-change
    // cannot commit between validation and the order commit that
    // spends the discount — the update waits, or it landed first and
    // this read sees it and rejects. The same lock serialises the
    // usage-cap counts below against concurrent order creation:
    // the loser blocks here until the winner commits, then counts
    // the winner's order.
    const c = manager
      ? await manager.findOne(Coupon, {
          where: { code: normalized },
          lock: { mode: 'pessimistic_write' },
        })
      : await this.coupons.findOne({ where: { code: normalized } });
    if (!c)
      throw new BadRequestException(
        'كوبون «' + normalized + '» غير موجود في كوبونات المنصة',
      );
    if (!c.active)
      throw new BadRequestException(
        'كوبون «' + c.code + '» معطّل حاليًا من الإدارة',
      );
    if (this.isExpired(c))
      throw new BadRequestException('انتهت صلاحية كوبون «' + c.code + '»');
    // Wallet-extra P2-2: scope is strict — a vendor coupon previewed
    // without its vendor used to pass and only fail at checkout.
    if (c.vendorId && c.vendorId !== vendorId) {
      throw new BadRequestException(
        'كوبون «' + c.code + '» لا يسري على هذا النشاط',
      );
    }
    // Wallet-extra P1-2 caps. minSubtotal is skipped on the pre-tx
    // probe (subtotal 0 = «not priced yet»); the in-tx call and the
    // preview carry the real subtotal and enforce it.
    if (
      c.minSubtotal != null &&
      subtotal > 0 &&
      subtotal < Number(c.minSubtotal)
    )
      throw new BadRequestException(
        'كوبون «' +
          c.code +
          '» يسري على سلة من ' +
          Number(c.minSubtotal) +
          ' جنيه فأكتر',
      );
    const needsUsage =
      c.maxUses != null || c.maxUsesPerUser != null || c.firstOrderOnly;
    if (needsUsage) {
      const q = (
        sql: string,
        params: unknown[],
      ): Promise<Array<{ n: number }>> =>
        manager
          ? manager.query<Array<{ n: number }>>(sql, params)
          : this.ds.query<Array<{ n: number }>>(sql, params);
      const exclude = opts?.excludeOrderId ?? null;
      if (c.maxUses != null) {
        // Money-adv5 P2-1: count by coupon IDENTITY — renaming
        // the code used to reset maxUses to zero. Legacy orders
        // (couponId NULL, pre-stamp) still count by code.
        const rows = await q(
          `SELECT count(*)::int AS n FROM orders
            WHERE ("couponId" = $1
                   OR ("couponId" IS NULL AND "couponCode" = $2))
              AND status <> 'cancelled'
              -- Money-adv5 P2-8: a stale (>24h) unpaid hold no
              -- longer reserves the cap; fresh holds still do.
              AND NOT (status = 'awaiting_payment_confirmation'
                       AND "createdAt" < now() - interval '24 hours')
              AND ($3::uuid IS NULL OR id <> $3::uuid)`,
          [c.id, c.code, exclude],
        );
        if (Number(rows?.[0]?.n ?? 0) >= c.maxUses)
          throw new BadRequestException(
            'كوبون «' + c.code + '» وصل لحد الاستخدام الأقصى وخلص',
          );
      }
      if (c.maxUsesPerUser != null || c.firstOrderOnly) {
        if (!opts?.userId)
          throw new BadRequestException(
            'كوبون «' + c.code + '» محتاج تسجيل دخول للتحقق من حد استخدامه',
          );
        if (c.maxUsesPerUser != null) {
          const rows = await q(
            `SELECT count(*)::int AS n FROM orders
              WHERE ("couponId" = $1
                     OR ("couponId" IS NULL AND "couponCode" = $2))
                AND "userId" = $3
                AND status <> 'cancelled'
              -- Money-adv5 P2-8: a stale (>24h) unpaid hold no
              -- longer reserves the cap; fresh holds still do.
              AND NOT (status = 'awaiting_payment_confirmation'
                       AND "createdAt" < now() - interval '24 hours')
                AND ($4::uuid IS NULL OR id <> $4::uuid)`,
            [c.id, c.code, opts.userId, exclude],
          );
          if (Number(rows?.[0]?.n ?? 0) >= c.maxUsesPerUser)
            throw new BadRequestException(
              'استخدمت كوبون «' + c.code + '» قبل كده — حدّه مرة واحدة لكل عميل',
            );
        }
        if (c.firstOrderOnly) {
          const rows = await q(
            `SELECT count(*)::int AS n FROM orders
              WHERE "userId" = $1
                -- Money-adv6 P2-8: a cancelled order that was PAID
                -- (or refunded) still consumed first-order status;
                -- cancelling it must not re-arm the coupon forever.
                AND (status <> 'cancelled'
                     OR "paymentStatus" IN ('paid','partially_paid','refunded')
                     OR "refundedAt" IS NOT NULL)
              -- Money-adv5 P2-8: a stale (>24h) unpaid hold no
              -- longer reserves the cap; fresh holds still do.
              AND NOT (status = 'awaiting_payment_confirmation'
                       AND "createdAt" < now() - interval '24 hours')
                AND ($2::uuid IS NULL OR id <> $2::uuid)`,
            [opts.userId, exclude],
          );
          if (Number(rows?.[0]?.n ?? 0) > 0)
            throw new BadRequestException(
              'كوبون «' + c.code + '» لأول طلب بس — وعندك طلبات قبل كده',
            );
        }
      }
    }
    return { coupon: c, discount: computeCouponDiscount(c, subtotal) };
  }

  /** Cart preview: the discount this code would give on a subtotal.
   *  UX only — the discount that actually lands is recomputed at
   *  order creation from the order's own subtotal. */
  // معاينة تحقق سريعة للكوبون قبل تأكيد الطلب: صالح أم لا، وكم الخصم.
  private previewLimiter?: SharedLimiter;
  async validatePreview(
    code: string,
    subtotal: number,
    vendorId?: string,
    userId?: string,
  ) {
    // Subs-wallet adv5 wallet P2-3: the preview is a code-guessing
    // oracle (distinct errors per failure) — 60/hour per user,
    // far above human checkout use.
    if (userId) {
      this.previewLimiter ??= sharedLimiter();
      const ok = await this.previewLimiter
        .reserve(`coupon-preview:${userId}`, 60, 60 * 60 * 1000)
        .catch(() => true);
      if (!ok)
        throw new HttpException(
          'محاولات تحقق كتير في وقت قصير — استنى شوية وحاول تاني',
          HttpStatus.TOO_MANY_REQUESTS,
        );
    }
    const { coupon, discount } = await this.resolveForOrder(
      code,
      subtotal,
      vendorId,
      undefined,
      { userId },
    );
    return {
      code: coupon.code,
      type: coupon.type,
      value: Number(coupon.value),
      description: coupon.description ?? null,
      vendorId: coupon.vendorId ?? null,
      maxUses: coupon.maxUses ?? null,
      maxUsesPerUser: coupon.maxUsesPerUser ?? null,
      minSubtotal:
        coupon.minSubtotal == null ? null : Number(coupon.minSubtotal),
      firstOrderOnly: !!coupon.firstOrderOnly,
      expiresAt: coupon.expiresAt
        ? new Date(coupon.expiresAt).toISOString()
        : null,
      discount,
      valid: true,
    };
  }
}

@Controller('coupons')
export class CouponsController {
  constructor(private svc: CouponsService) {}

  @Get() list(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    return this.svc.listActive({ limit, offset, page });
  }

  /** Cart preview (any signed-in user): ?code=DIARB10&subtotal=240
   *  — 400 with an Arabic message when the code is unusable.
   *  Registered BEFORE any :id route. */
  @UseGuards(JwtAuthGuard)
  @Get('validate')
  validate(
    @CurrentUser() u: AuthedUser,
    @Query('code') code?: string,
    @Query('subtotal') subtotal?: string,
    @Query('vendorId') vendorId?: string,
  ) {
    const st = Number(subtotal);
    if (!code) throw new BadRequestException('كود الكوبون مطلوب');
    if (!Number.isFinite(st) || st < 0)
      throw new BadRequestException('المجموع الفرعي لازم يكون رقم صفر أو أكتر');
    return this.svc.validatePreview(code, st, vendorId || undefined, u?.id);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('coupons.manage')
  @Get('admin')
  listAdmin(
    @CurrentUser() u: AuthedUser,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('page') page?: string,
  ) {
    return this.svc.listAll(u, { limit, offset, page });
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('coupons.manage')
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateCouponDto,
  ) {
    return this.svc.create(dto, u);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('coupons.manage')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateCouponDto,
  ) {
    return this.svc.update(id, dto, u);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('coupons.manage')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.remove(id, u);
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([Coupon, Vendor, User, AuditLog, AppConfig]),
  ],
  providers: [CouponsService],
  controllers: [CouponsController],
  exports: [CouponsService],
})
export class CouponsModule {}
