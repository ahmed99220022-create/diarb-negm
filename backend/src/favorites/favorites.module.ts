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
  ValidationPipe,
  Optional,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager } from 'typeorm';
import { IsIn, IsString, MaxLength } from 'class-validator';
import { Favorite, Vendor, Product, VendorStatus, Category } from '../entities';
import { JwtAuthGuard, CurrentUser, cairoDayStr } from '../common';
import type { AuthedUser } from '../common';
import { presentProductImage } from '../product-contract';
import {
  publicProductVisible,
  publicVendorVisible,
} from '../public-product-visibility';

/** Coverage1 P1-2: hard per-user ceiling (was unbounded — one account
 *  could pin the whole catalogue and every list read paid for it). */
export const MAX_FAVORITES_PER_USER = 500;
/** R55 rule: a non-UUID target id is the honest 404, never a uuid
 *  cast 500 in Postgres. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    // Coverage1 P1-1: the disabled-category gate needs the category
    // row. Optional only for direct unit construction; Nest always
    // injects it (FavoritesModule registers Category below), and a
    // missing repo fails CLOSED for non-privileged callers (see
    // categoryActive) instead of silently reopening the leak.
    @Optional()
    @InjectRepository(Category)
    private cats?: Repository<Category>,
    @Optional() @InjectDataSource() private ds?: DataSource,
  ) {}

  private async categoryRow(categoryId: string | null | undefined) {
    if (!categoryId || !this.cats) return null; // fail closed
    try {
      return await this.cats.findOne({ where: { id: categoryId } });
    } catch (e) {
      // Corrupt non-UUID categoryId: fail closed, never a uuid-cast
      // 500 (VGATE PG proof 2026-12-22). Real DB errors surface.
      if ((e as { code?: string })?.code === '22P02') return null;
      throw e;
    }
  }
  private async categoryById(
    ids: Array<string | null | undefined>,
  ): Promise<Map<string, Category>> {
    const uniq = [...new Set(ids.filter((id): id is string => !!id))];
    if (!uniq.length || !this.cats) return new Map();
    let cats: Category[];
    try {
      cats = await this.cats.find({
        where: uniq.map((id) => ({ id })),
      });
    } catch (e) {
      // One corrupt non-UUID categoryId must not 500 the whole
      // list: retry with UUID-shaped ids only (the corrupt row
      // then simply has no category and fails the gate closed).
      if ((e as { code?: string })?.code !== '22P02') throw e;
      const uuidOnly = uniq.filter((id) => UUID_RE.test(id));
      cats = uuidOnly.length
        ? await this.cats.find({ where: uuidOnly.map((id) => ({ id })) })
        : [];
    }
    return new Map(cats.map((c) => [c.id, c]));
  }

  /** The target must exist and be visible to this caller — SFB
   *  P1-1: the one public gate (public-product-visibility), so a
   *  frozen / non-activated / fee-paused vendor and a product in
   *  a disabled or directory (government/news) section 404 here
   *  exactly as in the catalogue. A pending vendor is NOT
   *  pin-able by strangers (SFB oracle 2026-12-22): success vs
   *  404 distinguished a pending business from a suspended or
   *  nonexistent one. The vendor owner / platform admin keep
   *  their panel visibility (and can pin it). */
  private async assertVisibleTarget(
    targetType: FavoriteTargetType,
    targetId: string,
    caller: AuthedUser,
  ): Promise<{ vendorId?: string }> {
    if (targetType === 'vendor') {
      const v = await this.vendors.findOne({ where: { id: targetId } });
      if (!v) throw new NotFoundException('النشاط غير موجود');
      const privileged = v.ownerId === caller.id || caller.role === 'admin';
      if (
        !privileged &&
        !publicVendorVisible(
          v,
          await this.categoryRow(v.categoryId),
          cairoDayStr(new Date())!,
        )
      )
        throw new NotFoundException('النشاط غير موجود');
      return { vendorId: v.id };
    }
    const p = await this.products.findOne({ where: { id: targetId } });
    if (!p) throw new NotFoundException('المنتج غير موجود');
    const v = await this.vendors.findOne({ where: { id: p.vendorId } });
    if (!v) throw new NotFoundException('المنتج غير موجود');
    const privileged = v.ownerId === caller.id || caller.role === 'admin';
    if (!privileged) {
      const vCat = await this.categoryRow(v.categoryId);
      const pCat =
        p.categoryId && p.categoryId !== v.categoryId
          ? await this.categoryRow(p.categoryId)
          : vCat;
      if (!publicProductVisible(p, v, vCat, pCat, cairoDayStr(new Date())!))
        throw new NotFoundException('المنتج غير موجود');
    }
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
    if (!UUID_RE.test(dto.targetId)) {
      throw new NotFoundException(
        dto.targetType === 'vendor' ? 'النشاط غير موجود' : 'المنتج غير موجود',
      );
    }
    await this.assertVisibleTarget(dto.targetType, dto.targetId, caller);
    const insert = async (
      favs: Repository<Favorite>,
    ): Promise<'inserted' | 'already'> => {
      const existing = await favs.findOne({
        where: { userId, targetType: dto.targetType, targetId: dto.targetId },
      });
      if (existing) return 'already';
      // Coverage1 P1-2 cap, checked inside the per-user advisory
      // lock below so concurrent pins cannot race past it.
      if (typeof favs.count === 'function') {
        const n = await favs.count({ where: { userId } });
        if (n >= MAX_FAVORITES_PER_USER)
          throw new BadRequestException(
            `وصلت لأقصى عدد مفضلة (${MAX_FAVORITES_PER_USER}) — شيل حاجة الأول`,
          );
      }
      try {
        await favs.save(
          favs.create({
            userId,
            targetType: dto.targetType,
            targetId: dto.targetId,
          }),
        );
      } catch (e) {
        // ultimate-db: سباق تثبيت متزامن — الفائز أنشأ الصف والفهرس
        // الفريد صدّ الخاسر بـ23505. التثبيت idempotent بوعد الواجهة،
        // فالخاسر already:true لا 500 (كان 2×500 من 40 طلبًا متزامنًا).
        if ((e as { code?: string })?.code === '23505') return 'already';
        throw e;
      }
      return 'inserted';
    };
    let outcome: 'inserted' | 'already';
    if (this.ds && typeof this.ds.transaction === 'function') {
      outcome = await this.ds.transaction(async (mgr: EntityManager) => {
        await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `favorites-pin:${userId}`,
        ]);
        return insert(mgr.getRepository(Favorite));
      });
    } else {
      outcome = await insert(this.favs);
    }
    return {
      pinned: true,
      already: outcome === 'already',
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
    // Non-UUID can match no row (and must not reach the uuid column).
    if (!UUID_RE.test(targetId ?? ''))
      return { removed: false, targetType, targetId };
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
  async listMine(userId: string, caller?: AuthedUser) {
    const rows = await this.favs.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      take: MAX_FAVORITES_PER_USER,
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
    // SFB P1-1: a pin made before a freeze / activation pause /
    // category disable must not keep leaking the hidden row
    // (status, area, price, stock) — the one public gate decides,
    // incl. the product's own section. Owner/admin keep panel
    // visibility.
    const catById = await this.categoryById([
      ...[...vendorById.values()].map((v) => v.categoryId),
      ...products.map((p) => p.categoryId),
    ]);
    const today = cairoDayStr(new Date())!;
    const privilegedFor = (v: Vendor | undefined): boolean =>
      !!v && !!caller && (caller.role === 'admin' || v.ownerId === caller.id);
    const vendorVisible = (v: Vendor | undefined): boolean => {
      if (!v) return false;
      if (privilegedFor(v)) return true;
      return publicVendorVisible(v, catById.get(v.categoryId), today);
    };
    const productVisible = (p: Product, v: Vendor | undefined): boolean => {
      if (!v) return false;
      if (privilegedFor(v)) return true;
      const vCat = catById.get(v.categoryId);
      const pCat =
        p.categoryId && p.categoryId !== v.categoryId
          ? catById.get(p.categoryId)
          : vCat;
      return publicProductVisible(p, v, vCat, pCat, today);
    };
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
        if (v && vendorVisible(v))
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
        if (!productVisible(p, v)) continue;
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
      order: { createdAt: 'DESC' },
      take: MAX_FAVORITES_PER_USER,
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
    if (!UUID_RE.test(targetId ?? '')) return false;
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
  pin(
    @CurrentUser() u: AuthedUser,
    @Body(new ValidationPipe({ whitelist: true })) dto: PinFavoriteDto,
  ) {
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
    return this.svc.listMine(u.id, u);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([Favorite, Vendor, Product, Category])],
  controllers: [FavoritesController],
  providers: [FavoritesService],
  exports: [FavoritesService],
})
export class FavoritesModule {}
