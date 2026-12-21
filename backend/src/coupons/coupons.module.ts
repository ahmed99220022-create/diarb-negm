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
  ValidationPipe,
} from '@nestjs/common';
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
  MinLength,
  MaxLength,
  Max,
} from 'class-validator';
import { Coupon, Vendor, User, AuditLog } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  assertOwnerOrGrantedForVendor,
  effectivePermissions,
} from '../rbac';
import { assertMoneyCap, isRealDateStr } from '../input-limits';
import { percentOfWholeEgp, toPiasters, fromPiasters } from '../money';
import { fillContentI18nOnRead } from '../content-i18n';
import { assertActivityNotFrozen } from '../commission-freeze';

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
}

// شكل الكوبون كما يُرسل للواجهة (بلا حقول داخلية).
function presentCoupon(c: Coupon) {
  // R3 EN residue: legacy coupons without descriptionEn are filled
  // on read so the EN offers screen never shows raw Arabic.
  c = fillContentI18nOnRead(
    c as unknown as Record<string, unknown>,
  ) as unknown as Coupon;
  return {
    id: c.id,
    code: c.code,
    type: c.type,
    value: Number(c.value),
    description: c.description ?? null,
    desc: c.description ?? null,
    descriptionEn: c.descriptionEn ?? null,
    active: c.active,
    vendorId: c.vendorId ?? null,
    expiresAt: c.expiresAt ? new Date(c.expiresAt).toISOString() : null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

@Injectable()
export class CouponsService {
  constructor(
    @InjectRepository(Coupon) private coupons: Repository<Coupon>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectDataSource() private ds: DataSource,
  ) {}

  /** D7 seed: DIARB10 (10% off, platform-wide, active) must keep
   *  working — the old local demo coupon customers already know.
   *  Idempotent (creates it only when no coupon with that code
   *  exists); also runs lazily at the top of the public list, so the
   *  live DB gets it even if a boot heal was skipped. */
  // بذرة الإصلاح: تأكد من وجود كوبون DIARB10 الافتراضي (10%) دون تكراره إن وُجد.
  async healCouponsSeed() {
    const existing = await this.coupons.findOne({ where: { code: 'DIARB10' } });
    if (existing) return { seeded: false, reason: 'DIARB10 already exists' };
    await this.coupons.save(
      this.coupons.create({
        code: 'DIARB10',
        type: 'pct',
        value: 10,
        description: 'خصم 10% على أول طلب',
        active: true,
      }),
    );
    return { seeded: true, code: 'DIARB10' };
  }

  private isExpired(c: Coupon): boolean {
    return !!c.expiresAt && new Date(c.expiresAt).getTime() <= Date.now();
  }

  /** Public read: active, unexpired coupons only, in creation order.
   *  The home / loyalty tab shows these; inactive or expired coupons
   *  never leak to customers. */
  // الكوبونات المفعّلة فقط — هي ما يراه العميل.
  async listActive() {
    await this.healCouponsSeed();
    const rows = await this.coupons.find({
      where: { active: true },
      order: { createdAt: 'ASC' },
    });
    return rows.filter((c) => !this.isExpired(c)).map(presentCoupon);
  }

  /** Owner admin list: everything, including inactive/expired. */
  // كل الكوبونات (للمالك في لوحة الإدارة)، مفعّلة وموقوفة.
  async listAll(user?: AuthedUser) {
    const rows = await this.coupons.find({ order: { createdAt: 'DESC' } });
    // Phase1A.2: scoped coupons.manage holder lists ONLY his
    // vendor's coupons (platform coupons are not his activity).
    if (user) {
      const eff = await effectivePermissions(this.ds, user);
      if (eff.scopeVendorId) {
        return rows
          .filter((r) => r.vendorId === eff.scopeVendorId)
          .map(presentCoupon);
      }
    }
    return rows.map(presentCoupon);
  }
  /** Own-activity delegation (coupons.manage): the platform owner and
   *  an unscoped platform delegate act on any coupon (incl. the
   *  platform-wide vendor-less one); a scoped holder only on his
   *  vendor's; a team employee ONLY on an explicit coupons.manage
   *  grant at that coupon's vendor — platform/other-activity = 403. */
  private async assertCouponScope(
    user: AuthedUser | undefined,
    vendorId: string | null | undefined,
  ) {
    if (!user) return;
    await assertOwnerOrGrantedForVendor(this.ds, user, vendorId ?? null, [
      'coupons.manage',
    ]);
  }

  /** Reassigning a coupon's vendorId (to the platform or another
   *  activity) is a platform act: owner / UNSCOPED coupons.manage
   *  delegate only. A team grant or a scoped role manages his own
   *  activity's coupons in place — he never moves one out of (or
   *  into) his activity. */
  private async assertCouponReassign(user: AuthedUser | undefined) {
    if (!user) return;
    const db = await this.users.findOne({ where: { id: user.id } });
    if (db?.role === 'admin') return;
    const eff = await effectivePermissions(this.ds, user);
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
  ) {
    if (!user || !vendorId) return;
    const v = await this.vendors.findOne({ where: { id: vendorId } });
    if (!v || !v.activityFrozen) return;
    const db = await this.users.findOne({ where: { id: user.id } });
    if (db?.role === 'admin') return;
    if (v.ownerId !== user.id) {
      const eff = await effectivePermissions(this.ds, user);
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
    const d = new Date(expiresAt);
    if (Number.isNaN(d.getTime()))
      throw new BadRequestException('تاريخ انتهاء الصلاحية غير صحيح');
    return d;
  }

  // أنشئ كوبونًا جديدًا (المالك فقط)؛ الكود المكرر مرفوض.
  async create(dto: CreateCouponDto, user?: AuthedUser) {
    const code = normalizeCouponCode(dto.code);
    if (!code) throw new BadRequestException('كود الكوبون مطلوب');
    this.validateValue(dto.type, dto.value);
    const vendorId = await this.assertVendorScope(dto.vendorId);
    await this.assertCouponScope(user, vendorId);
    await this.assertCouponVendorNotFrozen(user, vendorId);
    const expiry = this.parseExpiry(dto.expiresAt);
    try {
      const saved = await this.coupons.save(
        this.coupons.create({
          code,
          type: dto.type,
          value: dto.value,
          description: dto.description?.trim() || undefined,
          active: dto.active !== false,
          vendorId: vendorId ?? null,
          expiresAt: expiry ?? null,
        }),
      );
      if (user) {
        const dbUser = await this.users.findOne({ where: { id: user.id } });
        await this.audit.save(
          this.audit.create({
            actorId: user.id,
            actorName: dbUser?.fullName ?? null,
            action: 'coupon.created',
            resourceType: 'coupon',
            resourceId: saved.id,
            resourceName: saved.code,
            details: {
              code: saved.code,
              type: saved.type,
              value: Number(saved.value),
            },
          }),
        );
      }
      return presentCoupon(saved);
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
    const c = await this.coupons.findOne({ where: { id } });
    if (!c) throw new NotFoundException('الكوبون غير موجود');
    await this.assertCouponScope(user, c.vendorId);
    if (
      dto.vendorId !== undefined &&
      (dto.vendorId || null) !== (c.vendorId ?? null)
    ) {
      // No vendorId reassignment to platform/other on a team grant
      // (or scoped role) — platform actor only (see helper).
      await this.assertCouponReassign(user);
    }
    await this.assertCouponVendorNotFrozen(user, c.vendorId);
    if (dto.vendorId)
      await this.assertCouponVendorNotFrozen(user, dto.vendorId);
    if (dto.code !== undefined) {
      const code = normalizeCouponCode(dto.code);
      if (!code) throw new BadRequestException('كود الكوبون مطلوب');
      if (code !== c.code) {
        const clash = await this.coupons.findOne({ where: { code } });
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
    if (dto.type !== undefined) c.type = dto.type;
    if (dto.value !== undefined) c.value = dto.value;
    if (dto.description !== undefined)
      c.description = dto.description?.trim() || undefined;
    if (dto.vendorId !== undefined)
      c.vendorId = await this.assertVendorScope(dto.vendorId);
    if (dto.expiresAt !== undefined)
      c.expiresAt = this.parseExpiry(dto.expiresAt) ?? null;
    if (dto.active !== undefined) c.active = dto.active;
    try {
      return presentCoupon(await this.coupons.save(c));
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
    const c = await this.coupons.findOne({ where: { id } });
    if (!c) throw new NotFoundException('الكوبون غير موجود');
    // R1-D401 + own-activity delegation: owner / platform delegate
    // unchanged; explicit coupons.manage team grant at THIS
    // coupon's vendor passes — platform coupon / other activity 403.
    await this.assertCouponScope(user, c.vendorId);
    await this.assertCouponVendorNotFrozen(user, c.vendorId);
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    await this.coupons.remove(c);
    await this.audit.save(
      this.audit.create({
        actorId: user.id,
        actorName: dbUser?.fullName ?? null,
        action: 'coupon.deleted',
        resourceType: 'coupon',
        resourceId: id,
        resourceName: c.code,
        details: { code: c.code },
      }),
    );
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
    // this read sees it and rejects.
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
    // Scope is enforced only when the caller knows the vendor (order
    // creation always does); a vendor-less preview skips it — the
    // checkout re-validates per vendor before any discount lands.
    if (c.vendorId && vendorId && c.vendorId !== vendorId) {
      throw new BadRequestException(
        'كوبون «' + c.code + '» لا يسري على هذا النشاط',
      );
    }
    return { coupon: c, discount: computeCouponDiscount(c, subtotal) };
  }

  /** Cart preview: the discount this code would give on a subtotal.
   *  UX only — the discount that actually lands is recomputed at
   *  order creation from the order's own subtotal. */
  // معاينة تحقق سريعة للكوبون قبل تأكيد الطلب: صالح أم لا، وكم الخصم.
  async validatePreview(code: string, subtotal: number, vendorId?: string) {
    const { coupon, discount } = await this.resolveForOrder(
      code,
      subtotal,
      vendorId,
    );
    return {
      code: coupon.code,
      type: coupon.type,
      value: Number(coupon.value),
      description: coupon.description ?? null,
      vendorId: coupon.vendorId ?? null,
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

  @Get() list() {
    return this.svc.listActive();
  }

  /** Cart preview (any signed-in user): ?code=DIARB10&subtotal=240
   *  — 400 with an Arabic message when the code is unusable.
   *  Registered BEFORE any :id route. */
  @UseGuards(JwtAuthGuard)
  @Get('validate')
  validate(
    @Query('code') code?: string,
    @Query('subtotal') subtotal?: string,
    @Query('vendorId') vendorId?: string,
  ) {
    const st = Number(subtotal);
    if (!code) throw new BadRequestException('كود الكوبون مطلوب');
    if (!Number.isFinite(st) || st < 0)
      throw new BadRequestException('المجموع الفرعي لازم يكون رقم صفر أو أكتر');
    return this.svc.validatePreview(code, st, vendorId || undefined);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('coupons.manage')
  @Get('admin')
  listAdmin(@CurrentUser() u: AuthedUser) {
    return this.svc.listAll(u);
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
  imports: [TypeOrmModule.forFeature([Coupon, Vendor, User, AuditLog])],
  providers: [CouponsService],
  controllers: [CouponsController],
  exports: [CouponsService],
})
export class CouponsModule {}
