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
  ValidationPipe,
  Optional,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import {
  IsString,
  IsOptional,
  IsNumber,
  IsBoolean,
  MinLength,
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
  @IsOptional() @IsNumber() @Max(1000000) sortOrder?: number;
}
/** R4-D460: real all-optional DTO for PATCH (was Partial<> = no pipe). */
export class UpdateBannerDto {
  // R4-D462 (train 19): same caps as CreateBannerDto — this DTO merged
  // clean (silent trap), so the caps are added semantically here.
  @IsOptional() @IsString() @MinLength(1) @MaxLength(255) title?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(2000) text?: string;
  @IsOptional() @IsString() @Matches(/^#[0-9a-fA-F]{6}$/) color?: string; // hex only: rendered into style=
  @IsOptional() @IsNumber() @Max(1000000) sortOrder?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

function presentBanner(b: Banner) {
  return {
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

  /** Public home read: active banners only, in display order. */
  listActive() {
    return this.banners
      .find({
        where: { active: true },
        order: { sortOrder: 'ASC', createdAt: 'ASC' },
        take: 50, // سقف أمان: بانرات الرئيسية قائمة صغيرة بطبيعتها
      })
      .then((rows) => rows.map(presentBanner));
  }

  /** Owner admin list: everything, including hidden banners. */
  listAll() {
    return this.banners
      .find({ order: { sortOrder: 'ASC', createdAt: 'ASC' }, take: 200 })
      .then((rows) => rows.map(presentBanner));
  }

  private async auditBanner(
    user: AuthedUser | undefined,
    action: string,
    b: Banner,
    details: Record<string, unknown> = {},
  ) {
    if (!user) return;
    const dbUser = await this.users.findOne({ where: { id: user.id } });
    await this.audit.save(
      this.audit.create({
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
  async create(dto: CreateBannerDto, user?: AuthedUser) {
    const b = this.banners.create({
      title: dto.title.trim(),
      text: dto.text.trim(),
      color: /^#[0-9a-fA-F]{6}$/.test(dto.color ?? '') ? dto.color! : '#11603f',
      sortOrder: dto.sortOrder ?? 0,
      active: true,
    });
    const saved = await this.banners.save(b);
    // P2-1: إنشاء البانر صف تدقيق (كان الحذف بس).
    await this.auditBanner(user, 'banner.created', saved);
    return presentBanner(saved);
  }

  async update(id: string, rawDto: UpdateBannerDto, user?: AuthedUser) {
    const dto = pickAllowed(rawDto, [
      'title',
      'text',
      'color',
      'sortOrder',
      'active',
    ]);
    // R55: a non-UUID id must 404 here, never reach Postgres as a uuid cast and 500.
    if (!UUID_RE.test(id)) throw new NotFoundException('البانر غير موجود');
    const b = await this.banners.findOne({ where: { id } });
    if (!b) throw new NotFoundException('البانر غير موجود');
    const before = { title: b.title, text: b.text, active: b.active };
    if (dto.title !== undefined) b.title = dto.title.trim();
    if (dto.text !== undefined) b.text = dto.text.trim();
    if (dto.color !== undefined)
      b.color = /^#[0-9a-fA-F]{6}$/.test(dto.color ?? '')
        ? dto.color
        : '#11603f';
    if (dto.sortOrder !== undefined) b.sortOrder = dto.sortOrder;
    if (dto.active !== undefined) b.active = dto.active;
    const saved = await this.banners.save(b);
    // P2-1: تعديل البانر صف تدقيق بالنص قبل/بعد.
    await this.auditBanner(user, 'banner.updated', saved, { before });
    return presentBanner(saved);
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
    const b = await this.banners.findOne({ where: { id } });
    if (!b) throw new NotFoundException('البانر غير موجود');
    await this.banners.remove(b);
    await this.audit.save(
      this.audit.create({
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
  }
}

@Controller('banners')
export class BannersController {
  constructor(private svc: BannersService) {}

  @Get() list() {
    return this.svc.listActive();
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions('ads.manage')
  @Get('admin')
  listAdmin() {
    return this.svc.listAll();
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
    @Body() dto: UpdateBannerDto,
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
