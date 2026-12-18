// F32 DISCOVERY — customer favorites (pin/star) for vendors + products.
//
// WHY SERVER-SIDE: category favorites already exist as a frontend-only
// mechanism (S.favCats star + «أقسامك المفضلة» home section in
// index.html) — this extends THAT SAME mechanism to vendors and
// products instead of duplicating it: the same star toggle, the same
// «first on the home view» placement, the same «my favorites» list.
// The only difference is persistence: a vendor/product pin is stored
// here (one row per customer+target) so it survives reinstall and
// another device, while the frontend keeps the same S.favVendors /
// S.favProducts arrays as its local mirror. Guests (no account) keep
// using the local arrays only — the API requires auth.
//
// Ordering: pinned vendors sort first on the home view and inside
// their category (listVendors ?favoritesFirst=1, implemented in
// CatalogService); pinned products sort first in their lists. The
// flags ride on the list rows (isFavorite) so the frontend renders
// the star state without a second call; GET /favorites is the
// customer's «مفضلتي» list.
//
// EXCLUDED (task scope): vendor payout/withdrawal — nothing here
// touches it.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Body,
  UseGuards,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IsIn, IsString, MaxLength } from 'class-validator';
import { Favorite, Vendor, Product, VendorStatus } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { presentProductImage } from '../product-contract';

export const FAVORITE_TARGET_TYPES = ['vendor', 'product'] as const;
export type FavoriteTargetType = (typeof FAVORITE_TARGET_TYPES)[number];

export class PinFavoriteDto {
  @IsIn(FAVORITE_TARGET_TYPES) targetType!: FavoriteTargetType;
  @IsString() @MaxLength(128) targetId!: string;
}

@Injectable()
export class FavoritesService {
  constructor(
    @InjectRepository(Favorite) private favs: Repository<Favorite>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    @InjectRepository(Product) private products: Repository<Product>,
  ) {}

  /** The target must exist and be visible to this caller: a vendor
   *  row (any status — a pending vendor can be pinned before approval
   *  and surfaces once approved); a product only when its vendor is
   *  approved, or the caller owns the vendor / is the platform owner
   *  (the same visibility rule as getProduct — a pending vendor's
   *  products stay hidden from other customers). */
  private async assertVisibleTarget(
    targetType: FavoriteTargetType,
    targetId: string,
    caller: AuthedUser,
  ): Promise<{ vendorId?: string }> {
    if (targetType === 'vendor') {
      const v = await this.vendors.findOne({ where: { id: targetId } });
      if (!v) throw new NotFoundException('النشاط غير موجود');
      return { vendorId: v.id };
    }
    const p = await this.products.findOne({ where: { id: targetId } });
    if (!p) throw new NotFoundException('المنتج غير موجود');
    const v = await this.vendors.findOne({ where: { id: p.vendorId } });
    const privileged =
      !!v && (v.ownerId === caller.id || caller.role === 'admin');
    if (v && v.status !== 'approved' && !privileged)
      throw new NotFoundException('المنتج غير موجود');
    return { vendorId: p.vendorId };
  }

  /** Pin (star) a vendor or product. Idempotent: pinning twice keeps
   *  the one row and reports already:true. */
  async pin(userId: string, dto: PinFavoriteDto, caller: AuthedUser) {
    if (!FAVORITE_TARGET_TYPES.includes(dto.targetType)) {
      throw new BadRequestException('نوع الهدف لازم يكون نشاط أو منتج');
    }
    if (!dto.targetId || typeof dto.targetId !== 'string') {
      throw new BadRequestException('حدّد الهدف الأول');
    }
    await this.assertVisibleTarget(dto.targetType, dto.targetId, caller);
    const existing = await this.favs.findOne({
      where: { userId, targetType: dto.targetType, targetId: dto.targetId },
    });
    if (existing)
      return {
        pinned: true,
        already: true,
        targetType: dto.targetType,
        targetId: dto.targetId,
      };
    try {
      await this.favs.save(
        this.favs.create({
          userId,
          targetType: dto.targetType,
          targetId: dto.targetId,
        }),
      );
    } catch (e) {
      // ultimate-db: سباق تثبيت متزامن — الفائز أنشأ الصف والفهرس
      // الفريد صدّ الخاسر بـ23505. التثبيت idempotent بوعد الواجهة،
      // فالخاسر already:true لا 500 (كان 2×500 من 40 طلبًا متزامنًا).
      if ((e as { code?: string })?.code === '23505') {
        return {
          pinned: true,
          already: true,
          targetType: dto.targetType,
          targetId: dto.targetId,
        };
      }
      throw e;
    }
    return {
      pinned: true,
      already: false,
      targetType: dto.targetType,
      targetId: dto.targetId,
    };
  }

  /** Unpin. Idempotent: unpinning what was never pinned reports
   *  removed:false instead of erroring. */
  async unpin(userId: string, targetType: string, targetId: string) {
    if (!FAVORITE_TARGET_TYPES.includes(targetType as FavoriteTargetType)) {
      throw new BadRequestException('نوع الهدف لازم يكون نشاط أو منتج');
    }
    const res = await this.favs.delete({
      userId,
      targetType: targetType as FavoriteTargetType,
      targetId,
    });
    return { removed: (res.affected ?? 0) > 0, targetType, targetId };
  }

  /** The customer's «مفضلتي» list: pinned vendors + pinned products
   *  with the display fields the list needs. Targets deleted since
   *  pinning are skipped (never a dangling row). Newest pin first. */
  async listMine(userId: string) {
    const rows = await this.favs.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
    const vendorIds = rows
      .filter((r) => r.targetType === 'vendor')
      .map((r) => r.targetId);
    const productIds = rows
      .filter((r) => r.targetType === 'product')
      .map((r) => r.targetId);
    const vendors = vendorIds.length
      ? await this.vendors.find({ where: vendorIds.map((id) => ({ id })) })
      : [];
    const products = productIds.length
      ? await this.products.find({ where: productIds.map((id) => ({ id })) })
      : [];
    // Vendor names for pinned products (their vendors need not be pinned).
    const productVendorIds = [
      ...new Set(products.map((p) => p.vendorId)),
    ].filter((id) => id);
    const productVendors = productVendorIds.length
      ? await this.vendors.find({
          where: productVendorIds.map((id) => ({ id })),
        })
      : [];
    const vendorById = new Map(
      [...vendors, ...productVendors].map((v) => [v.id, v]),
    );
    const productById = new Map(products.map((p) => [p.id, p]));
    const outVendors: Array<{
      id: string;
      nameAr: string;
      categoryId: string;
      area: string | null;
      city: string | null;
      status: VendorStatus;
      imageUrl: string | null;
      pinnedAt: Date;
    }> = [];
    const outProducts: Array<{
      id: string;
      nameAr: string;
      description: string | null;
      price: number;
      stock: number;
      quantityType: string;
      isAvailable: boolean;
      vendorId: string;
      vendorName: string | null;
      imageUrl: string | null;
      pinnedAt: Date;
    }> = [];
    for (const r of rows) {
      if (r.targetType === 'vendor') {
        const v = vendorById.get(r.targetId);
        if (v)
          outVendors.push({
            id: v.id,
            nameAr: v.nameAr,
            categoryId: v.categoryId,
            area: v.area ?? null,
            city: v.city ?? null,
            status: v.status,
            imageUrl: v.imageUrl ?? null,
            pinnedAt: r.createdAt,
          });
      } else {
        const p = productById.get(r.targetId);
        if (!p) continue;
        const v = vendorById.get(p.vendorId);
        outProducts.push({
          id: p.id,
          nameAr: p.nameAr,
          description: p.description ?? null,
          price: Number(p.price),
          stock: p.stock,
          quantityType: p.quantityType ?? 'limited',
          isAvailable: p.isAvailable,
          vendorId: p.vendorId,
          vendorName: v?.nameAr ?? null,
          // منتج قديم بلا صورة يظهر بالافتراضي عند العرض (F1).
          imageUrl: presentProductImage(p),
          pinnedAt: r.createdAt,
        });
      }
    }
    return { vendors: outVendors, products: outProducts };
  }

  /** Favorite id sets for one user — the isFavorite flags on list
   *  rows (one query per caller, not one per row). */
  async favoriteIds(
    userId: string,
  ): Promise<{ vendors: string[]; products: string[] }> {
    const rows = await this.favs.find({
      where: { userId },
      select: { targetType: true, targetId: true },
    });
    return {
      vendors: rows
        .filter((r) => r.targetType === 'vendor')
        .map((r) => r.targetId),
      products: rows
        .filter((r) => r.targetType === 'product')
        .map((r) => r.targetId),
    };
  }

  async isFavorite(
    userId: string,
    targetType: FavoriteTargetType,
    targetId: string,
  ): Promise<boolean> {
    const row = await this.favs.findOne({
      where: { userId, targetType, targetId },
    });
    return !!row;
  }
}

@Controller('favorites')
export class FavoritesController {
  constructor(private svc: FavoritesService) {}

  @UseGuards(JwtAuthGuard)
  @Post()
  pin(@CurrentUser() u: AuthedUser, @Body() dto: PinFavoriteDto) {
    return this.svc.pin(u.id, dto, u);
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':targetType/:targetId')
  unpin(
    @CurrentUser() u: AuthedUser,
    @Param('targetType') targetType: string,
    @Param('targetId') targetId: string,
  ) {
    return this.svc.unpin(u.id, targetType, targetId);
  }

  @UseGuards(JwtAuthGuard)
  @Get()
  listMine(@CurrentUser() u: AuthedUser) {
    return this.svc.listMine(u.id);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([Favorite, Vendor, Product])],
  controllers: [FavoritesController],
  providers: [FavoritesService],
  exports: [FavoritesService],
})
export class FavoritesModule {}
