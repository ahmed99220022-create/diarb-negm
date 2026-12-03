// Home-page banners (R35 F-LocalOnly, D-71).
//
// The owner banner admin (addBanner/saveBanner/toggleBanner/deleteBanner)
// mutated local-only S.banners + a no-op saveState() — every banner edit
// evaporated on reload and never reached any other device. Banners are
// public home content, so: a real table, a public active-only read for
// guests (the home page), an owner-only full list for the admin tab, and
// owner-only writes. No payment, no fees.
import {
  Module, Injectable, Controller, Get, Post, Patch, Delete, Param, Body,
  UseGuards, NotFoundException, ValidationPipe,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsString, IsOptional, IsNumber, IsBoolean, MinLength } from 'class-validator';
import { Banner } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PermissionsGuard, RequirePermissions } from '../rbac';

export class CreateBannerDto {
  @IsString() @MinLength(1) title!: string;
  @IsString() @MinLength(1) text!: string;
  @IsOptional() @IsString() color?: string;
  @IsOptional() @IsNumber() sortOrder?: number;
}

function presentBanner(b: Banner) {
  return {
    id: b.id, title: b.title, text: b.text, color: b.color,
    active: b.active, sortOrder: b.sortOrder,
    createdAt: b.createdAt, updatedAt: b.updatedAt,
  };
}

@Injectable()
export class BannersService {
  constructor(@InjectRepository(Banner) private banners: Repository<Banner>) {}

  /** Public home read: active banners only, in display order. */
  listActive() {
    return this.banners.find({
      where: { active: true },
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    }).then((rows) => rows.map(presentBanner));
  }

  /** Owner admin list: everything, including hidden banners. */
  listAll() {
    return this.banners.find({ order: { sortOrder: 'ASC', createdAt: 'ASC' } })
      .then((rows) => rows.map(presentBanner));
  }

  async create(dto: CreateBannerDto) {
    const b = this.banners.create({
      title: dto.title.trim(),
      text: dto.text.trim(),
      color: dto.color || '#11603f',
      sortOrder: dto.sortOrder ?? 0,
      active: true,
    });
    return presentBanner(await this.banners.save(b));
  }

  async update(id: string, dto: Partial<CreateBannerDto> & { active?: boolean }) {
    const b = await this.banners.findOne({ where: { id } });
    if (!b) throw new NotFoundException('Banner not found');
    if (dto.title !== undefined) b.title = dto.title.trim();
    if (dto.text !== undefined) b.text = dto.text.trim();
    if (dto.color !== undefined) b.color = dto.color;
    if (dto.sortOrder !== undefined) b.sortOrder = dto.sortOrder;
    if (dto.active !== undefined) b.active = dto.active;
    return presentBanner(await this.banners.save(b));
  }

  async remove(id: string) {
    const b = await this.banners.findOne({ where: { id } });
    if (!b) throw new NotFoundException('Banner not found');
    await this.banners.remove(b);
    return { deleted: true };
  }
}

@Controller('banners')
export class BannersController {
  constructor(private svc: BannersService) {}

  @Get() list() { return this.svc.listActive(); }

  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('ads.manage')
  @Get('admin') listAdmin() { return this.svc.listAll(); }

  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('ads.manage')
  @Post() create(@CurrentUser() _u: AuthedUser, @Body(new ValidationPipe({ whitelist: true })) dto: CreateBannerDto) {
    return this.svc.create(dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('ads.manage')
  @Patch(':id') update(@Param('id') id: string, @CurrentUser() _u: AuthedUser, @Body() dto: Partial<CreateBannerDto> & { active?: boolean }) {
    return this.svc.update(id, dto);
  }

  @UseGuards(JwtAuthGuard, PermissionsGuard) @RequirePermissions('ads.manage')
  @Delete(':id') remove(@Param('id') id: string, @CurrentUser() _u: AuthedUser) {
    return this.svc.remove(id);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([Banner])],
  providers: [BannersService],
  controllers: [BannersController],
  exports: [BannersService],
})
export class BannersModule {}
