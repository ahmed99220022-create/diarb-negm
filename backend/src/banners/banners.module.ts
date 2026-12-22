// Home-page banners (R35 F-LocalOnly, D-71).
//
// The owner banner admin (addBanner/saveBanner/toggleBanner/deleteBanner)
// mutated local-only S.banners + a no-op saveState() — every banner edit
// evaporated on reload and never reached any other device. Banners are
// public home content, so: a real table, a public active-only read for
// guests (the home page), an owner-only full list for the admin tab, and
// owner-only writes. No payment, no fees.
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
  UseGuards,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  ValidationPipe,
  Optional,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager } from 'typeorm';
import {
  IsString,
  IsOptional,
  IsInt,
  IsBoolean,
  MinLength,
  Min,
  Max,
  MaxLength,
  Matches,
} from 'class-validator';
import { Banner, User, AuditLog } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  assertOwnerOrGranted,
} from '../rbac';
import { pickAllowed } from '../update-whitelist';
import { fillRowsWithStaleMask } from '../content-i18n';

/** R55 — ids are uuids (same rule as commerce's W20-B2 / R54 fix): a
 *  non-UUID id must get the endpoint's honest unknown-id answer (404 /
 *  empty list), never reach Postgres as a uuid cast and 500
 *  (QueryFailedError 'invalid input syntax for type uuid'). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CreateBannerDto {
  @IsString() @MinLength(1) @MaxLength(255) title!: string;
  @IsString() @MinLength(1) @MaxLength(2000) text!: string;
  @IsOptional() @IsString() @Matches(/^#[0-9a-fA-F]{6}$/) color?: string; // hex only: rendered into style=
  @IsOptional() @IsInt() @Min(0) @Max(1000000) sortOrder?: number;
  /** Coverage1 P2-4 campaign window + link (https only, checked in
   *  the service too so direct callers cannot smuggle javascript:). */
  @IsOptional() @IsString() @MaxLength(64) startsAt?: string | null;
  @IsOptional() @IsString() @MaxLength(64) endsAt?: string | null;
  @IsOptional() @IsString() @MaxLength(2048) linkUrl?: string | null;
  /** Coverage1 P2-2: one banner per key — a double-click / retry
   *  returns the first banner instead of creating a twin. */
  @IsOptional() @IsString() @MaxLength(128) idempotencyKey?: string;
}
/** R4-D460: real all-optional DTO for PATCH (was Partial<> = no pipe). */
export class UpdateBannerDto {
  // R4-D462 (train 19): same caps as CreateBannerDto — this DTO merged
  // clean (silent trap), so the caps are added semantically here.
  @IsOptional() @IsString() @MinLength(1) @MaxLength(255) title?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(2000) text?: string;
  @IsOptional() @IsString() @Matches(/^#[0-9a-fA-F]{6}$/) color?: string; // hex only: rendered into style=
  @IsOptional() @IsInt() @Min(0) @Max(1000000) sortOrder?: number;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsString() @MaxLength(64) startsAt?: string | null;
  @IsOptional() @IsString() @MaxLength(64) endsAt?: string | null;
  @IsOptional() @IsString() @MaxLength(2048) linkUrl?: string | null;
  /** Coverage1 P2-2 optimistic concurrency: the updatedAt the admin
   *  screen read; a mismatch is a 409, never a silent overwrite. */
  @IsOptional() @IsString() @MaxLength(64) expectedUpdatedAt?: string;
}

function cleanBannerText(v: unknown, label: string, max: number): string {
  if (typeof v !== 'string' || !v.trim())
    throw new BadRequestException(`${label} إجباري وماينفعش يكون فاضي`);
  const t = v.trim();
  if (t.length > max)
    throw new BadRequestException(`${label} طويل أوي — الحد الأقصى ${max} حرف`);
  return t;
}
function cleanBannerDate(
  v: string | null | undefined,
  label: string,
): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime()))
    throw new BadRequestException(`${label} لازم يكون تاريخًا صحيحًا`);
  return d;
}
function cleanBannerLink(
  v: string | null | undefined,
): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || !String(v).trim()) return null;
  const link = String(v).trim();
  if (!/^https:\/\/[^\s"'<>]+$/i.test(link))
    throw new BadRequestException('رابط البانر لازم يبدأ بـ https://');
  return link;
}
function assertBannerWindow(
  startsAt: Date | null | undefined,
  endsAt: Date | null | undefined,
) {
  if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime())
    throw new BadRequestException('نهاية عرض البانر لازم تكون بعد بدايته');
}

function presentBanner(b: Banner) {
  const rec = b as unknown as Record<string, unknown>;
  return {
    ...(Array.isArray(rec.translationStaleFields)
      ? {
          translationStaleFields: rec.translationStaleFields,
          ...(rec.titleEnTranslationStale
            ? { titleEnTranslationStale: true }
            : {}),
          ...(rec.textEnTranslationStale
            ? { textEnTranslationStale: true }
            : {}),
        }
      : {}),
    id: b.id,
    title: b.title,
    titleAr: b.titleAr ?? null,
    titleEn: b.titleEn ?? null,
    text: b.text,
    textAr: b.textAr ?? null,
    textEn: b.textEn ?? null,
    color: b.color,
    active: b.active,
    sortOrder: b.sortOrder,
    startsAt: b.startsAt ?? null,
    endsAt: b.endsAt ?? null,
    linkUrl: b.linkUrl ?? null,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

@Injectable()
export class BannersService {
  constructor(
    @InjectRepository(Banner) private banners: Repository<Banner>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @Optional() @InjectDataSource() private ds?: DataSource,
  ) {}

  /** Public home read: active banners inside their campaign window
   *  only, in display order. `truncated` is explicit (Coverage1
   *  P2-4) — the controller mirrors it in X-Banners-Truncated. */
  async listActivePage(now: Date = new Date()) {
    // SFB P1-3: the campaign window is a SQL predicate BEFORE
    // LIMIT — filtering after take:201 starved every live banner
    // sorted behind 201 future/expired ones. Total order with an
    // id tie-breaker; take 51 only to report truncation honestly.
    const rows = await this.banners
      .createQueryBuilder('b')
      .where('b.active = true')
      .andWhere('(b."startsAt" IS NULL OR b."startsAt" <= :now)', { now })
      .andWhere('(b."endsAt" IS NULL OR b."endsAt" >= :now)', { now })
      .orderBy('b."sortOrder"', 'ASC')
      .addOrderBy('b."createdAt"', 'ASC')
      .addOrderBy('b.id', 'ASC')
      .take(51)
      .getMany();
    // i18n8 stale-rest: stale manual banner twins masked for the
    // public home read (original + label); stored text untouched.
    const filled = await fillRowsWithStaleMask(
      this.ds,
      'banners',
      rows.slice(0, 50),
    );
    return {
      items: filled.map(presentBanner),
      truncated: rows.length > 50,
    };
  }
  async listActive() {
    return (await this.listActivePage()).items;
  }

  /** Owner admin list: everything, including hidden banners. */
  async listAllPage() {
    const rows = await this.banners.find({
      order: { sortOrder: 'ASC', createdAt: 'ASC', id: 'ASC' },
      take: 501,
    });
    // Owner/full reader keeps the manual text plus the stale marker.
    const filled = await fillRowsWithStaleMask(
      this.ds,
      'banners',
      rows.slice(0, 500),
      true,
    );
    return {
      items: filled.map(presentBanner),
      truncated: rows.length > 500,
    };
  }
  async listAll() {
    return (await this.listAllPage()).items;
  }

  private async auditBanner(
    user: AuthedUser | undefined,
    action: string,
    b: Banner,
    details: Record<string, unknown> = {},
    mgr?: EntityManager,
  ) {
    if (!user) return;
    const users = mgr ? mgr.getRepository(User) : this.users;
    const audit = mgr ? mgr.getRepository(AuditLog) : this.audit;
    const dbUser = await users.findOne({ where: { id: user.id } });
    await audit.save(
      audit.create({
        actorId: user.id,
        actorName: dbUser?.fullName ?? null,
        action,
        resourceType: 'banner',
        resourceId: b.id,
        resourceName: b.title,
        details: { title: b.title, text: b.text, ...details },
      }),
    );
  }
  /** Banner write + its audit row commit together (Coverage1 P2-2):
   *  an audit failure no longer leaves a saved banner behind a 500
   *  that a retry then duplicates. */
  private async withTx<T>(fn: (mgr?: EntityManager) => Promise<T>): Promise<T> {
    if (this.ds && typeof this.ds.transaction === 'function')
      return this.ds.transaction((mgr) => fn(mgr));
    return fn(undefined);
  }
  async create(dto: CreateBannerDto, user?: AuthedUser) {
    const title = cleanBannerText(dto?.title, 'عنوان البانر', 255);
    const text = cleanBannerText(dto?.text, 'نص البانر', 2000);
    const startsAt = cleanBannerDate(dto.startsAt, 'بداية عرض البانر') ?? null;
    const endsAt = cleanBannerDate(dto.endsAt, 'نهاية عرض البانر') ?? null;
    assertBannerWindow(startsAt, endsAt);
    const linkUrl = cleanBannerLink(dto.linkUrl) ?? null;
    if (
      dto.sortOrder !== undefined &&
      (!Number.isInteger(dto.sortOrder) ||
        dto.sortOrder < 0 ||
        dto.sortOrder > 1000000)
    )
      throw new BadRequestException(
        'ترتيب البانر لازم يكون رقمًا صحيحًا صفر أو أكتر',
      );
    const idempotencyKey = dto.idempotencyKey?.trim() || null;
    if (idempotencyKey) {
      const existing = await this.banners.findOne({
        where: { idempotencyKey },
      });
      if (existing) return { ...presentBanner(existing), already: true };
    }
    try {
      const saved = await this.withTx(async (mgr) => {
        const banners = mgr ? mgr.getRepository(Banner) : this.banners;
        const b = banners.create({
          title,
          text,
          color: /^#[0-9a-fA-F]{6}$/.test(dto.color ?? '')
            ? dto.color!
            : '#11603f',
          sortOrder:
            Number.isInteger(dto.sortOrder) && (dto.sortOrder ?? 0) >= 0
              ? dto.sortOrder!
              : 0,
          active: true,
          startsAt,
          endsAt,
          linkUrl,
          idempotencyKey,
        });
        const row = await banners.save(b);
        await this.auditBanner(user, 'banner.created', row, {}, mgr);
        return row;
      });
      return presentBanner(saved);
    } catch (e) {
      // Concurrent double-submit lost the unique-key race: the
      // winner's banner is the answer, not a 500.
      if (idempotencyKey && (e as { code?: string })?.code === '23505') {
        const existing = await this.banners.findOne({
          where: { idempotencyKey },
        });
        if (existing) return { ...presentBanner(existing), already: true };
      }
      throw e;
    }
  }

  async update(id: string, rawDto: UpdateBannerDto, user?: AuthedUser) {
    const dto = pickAllowed(rawDto, [
      'title',
      'text',
      'color',
      'sortOrder',
      'active',
      'startsAt',
      'endsAt',
      'linkUrl',
      'expectedUpdatedAt',
    ]);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('البانر غير موجود');
    return this.withTx(async (mgr) => {
      const banners = mgr ? mgr.getRepository(Banner) : this.banners;
      const b = mgr
        ? await mgr
            .getRepository(Banner)
            .createQueryBuilder('b')
            .setLock('pessimistic_write')
            .where('b.id = :id', { id })
            .getOne()
        : await banners.findOne({ where: { id } });
      if (!b) throw new NotFoundException('البانر غير موجود');
      if (dto.expectedUpdatedAt) {
        const expected = new Date(dto.expectedUpdatedAt).getTime();
        const current = b.updatedAt ? new Date(b.updatedAt).getTime() : NaN;
        if (!Number.isFinite(expected) || expected !== current)
          throw new ConflictException(
            'البانر اتعدّل من شاشة تانية — حدّث القائمة وراجع التعديل قبل الحفظ',
          );
      }
      const before = { title: b.title, text: b.text, active: b.active };
      if (dto.title !== undefined)
        b.title = cleanBannerText(dto.title, 'عنوان البانر', 255);
      if (dto.text !== undefined)
        b.text = cleanBannerText(dto.text, 'نص البانر', 2000);
      if (dto.color !== undefined)
        b.color = /^#[0-9a-fA-F]{6}$/.test(dto.color ?? '')
          ? dto.color
          : '#11603f';
      if (dto.sortOrder !== undefined) {
        if (!Number.isInteger(dto.sortOrder) || dto.sortOrder < 0)
          throw new BadRequestException(
            'ترتيب البانر لازم يكون رقمًا صحيحًا صفر أو أكتر',
          );
        b.sortOrder = dto.sortOrder;
      }
      if (dto.active !== undefined) {
        if (typeof dto.active !== 'boolean')
          throw new BadRequestException('حالة البانر لازم تكون صح أو غلط');
        b.active = dto.active;
      }
      if (dto.startsAt !== undefined)
        b.startsAt = cleanBannerDate(dto.startsAt, 'بداية عرض البانر') ?? null;
      if (dto.endsAt !== undefined)
        b.endsAt = cleanBannerDate(dto.endsAt, 'نهاية عرض البانر') ?? null;
      assertBannerWindow(b.startsAt, b.endsAt);
      if (dto.linkUrl !== undefined)
        b.linkUrl = cleanBannerLink(dto.linkUrl) ?? null;
      const saved = await banners.save(b);
      // P2-1: تعديل البانر صف تدقيق بالنص قبل/بعد.
      await this.auditBanner(user, 'banner.updated', saved, { before }, mgr);
      return presentBanner(saved);
    });
  }

  /** حذف البانر: المالك أو ممنوح كود المسار ads.manage (تفويض
   *  منصة — بانر بلا نشاط، فمنح فريق تاجر ads.manage لنطاقه لا
   *  يفتحه، وassertOwnerOrGranted يحجب المقيّد بنطاق). صف تدقيق
   *  بعد الحذف (الأسماء فقط). */
  async remove(id: string, user: AuthedUser) {
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    if (this.ds) {
      await assertOwnerOrGranted(this.ds, user, ['ads.manage']);
    } else if (!dbUser || dbUser.role !== 'admin') {
      // No DataSource only in direct unit construction; Nest always
      // injects it, so production never takes this branch.
      throw new ForbiddenException('المسح لمالك المنصة بس');
    }
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('البانر غير موجود');
    return this.withTx(async (mgr) => {
      const banners = mgr ? mgr.getRepository(Banner) : this.banners;
      const audit = mgr ? mgr.getRepository(AuditLog) : this.audit;
      const b = await banners.findOne({ where: { id } });
      if (!b) throw new NotFoundException('البانر غير موجود');
      await banners.remove(b);
      await audit.save(
        audit.create({
          actorId: user.id,
          actorName: dbUser?.fullName ?? null,
          action: 'banner.deleted',
          resourceType: 'banner',
          resourceId: id,
          resourceName: b.title,
          details: { title: b.title },
        }),
      );
      return { deleted: true };
    });
  }
}

@Controller('banners')
export class BannersController {
  constructor(private svc: BannersService) {}

  @Get() async list(@Res({ passthrough: true }) res: Response) {
    const page = await this.svc.listActivePage();
    res.setHeader('X-Banners-Truncated', page.truncated ? '1' : '0');
    return page.items;
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.manage')
  @Get('admin')
  async listAdmin(@Res({ passthrough: true }) res: Response) {
    const page = await this.svc.listAllPage();
    res.setHeader('X-Banners-Truncated', page.truncated ? '1' : '0');
    return page.items;
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.manage')
  @Post()
  create(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: CreateBannerDto,
  ) {
    return this.svc.create(dto, u);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.manage')
  @Patch(':id')
  update(
    @Param('id') id: string,
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: UpdateBannerDto,
  ) {
    return this.svc.update(id, dto, u);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.manage')
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() u: AuthedUser) {
    return this.svc.remove(id, u);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([Banner, User, AuditLog])],
  providers: [BannersService],
  controllers: [BannersController],
  exports: [BannersService],
})
export class BannersModule {}
