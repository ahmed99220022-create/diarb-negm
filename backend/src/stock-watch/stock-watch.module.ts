// F32 DISCOVERY — back-in-stock notify-me («نبّهني عند التوفر»).
//
// FLOW: on an out-of-stock product the customer taps «notify me»
// (POST /products/:id/notify-me). When the vendor restocks it —
// stock 0 → >0, or isAvailable false → true — every watcher gets
// ONE in-app notification (type 'back_in_stock', visible in the bell)
// plus a web push when subscribed (best-effort: VAPID not configured
// or a dead endpoint never blocks the in-app row).
//
// NO-SPAM RULE: one notification per restock EVENT. A watcher is
// notified only when the product's lastStockoutAt differs from the
// event it was already notified for (StockWatcher.
// lastNotifiedStockoutAt). Restocking twice without a new
// out-of-stock period in between notifies nobody the second time;
// a new sell-out starts a new event and re-arms every watcher.
//
// HOOK POINTS (all stock transitions, not just the vendor edit):
//   - CatalogService.updateProduct — vendor/owner restock or sell-out.
//   - CommerceService order create — a sell-out by purchase sets
//     lastStockoutAt (so the next restock is a real event).
//   - CommerceService restoreOrderStock + deleteOrder — a cancel /
//     hard-delete returning reserved stock is a restock too.
//   A notification failure never breaks the stock write itself
//   (noteStockChange catches push errors; callers wrap it).
import {
  Module,
  Injectable,
  Controller,
  Get,
  Post,
  Delete,
  Param,
  UseGuards,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { prepareNotification } from '../notification-copy';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { StockWatcher, Product, Notification, Vendor } from '../entities';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PushService, PushModule } from '../push/push.module';
import { isQuantityOut } from '../product-quantity';

export function isOutOfStock(p: {
  stock: number;
  isAvailable: boolean;
  quantityType?: string | null;
}): boolean {
  // الكمية المفتوحة لا تنفد بالمخزون أبدًا — النفاد لها هو الإيقاف بس.
  return isQuantityOut(p);
}

@Injectable()
export class StockWatchService {
  constructor(
    @InjectRepository(StockWatcher) private watchers: Repository<StockWatcher>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(Notification)
    private notifications: Repository<Notification>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
    private push: PushService,
  ) {}

  /** A product is watchable only when visible to this caller (same
   *  rule as favorites: approved vendor, or the caller owns the
   *  vendor / is the platform owner — a pending vendor's products
   *  stay hidden from other customers). */
  private async visibleProduct(
    productId: string,
    caller: AuthedUser,
  ): Promise<Product> {
    const p = await this.products.findOne({ where: { id: productId } });
    if (!p) throw new NotFoundException('المنتج غير موجود');
    const v = await this.vendors.findOne({ where: { id: p.vendorId } });
    const privileged =
      !!v && (v.ownerId === caller.id || caller.role === 'admin');
    if (v && v.status !== 'approved' && !privileged)
      throw new NotFoundException('المنتج غير موجود');
    return p;
  }

  /** Subscribe to «notify me». Only while the product is out of
   *  stock — watching an in-stock product is a 400. Idempotent.
   *  Guarantees the product carries a lastStockoutAt marker, so the
   *  restock comparison always has an event to compare against. */
  async watch(userId: string, productId: string, caller: AuthedUser) {
    const p = await this.visibleProduct(productId, caller);
    if (!isOutOfStock(p))
      throw new BadRequestException('المنتج متوفر أصلًا — التنبيه لما يخلص بس');
    if (!p.lastStockoutAt) {
      p.lastStockoutAt = new Date();
      await this.products.save(p);
    }
    const existing = await this.watchers.findOne({
      where: { userId, productId },
    });
    if (existing) return { watching: true, already: true, productId };
    // Notify-extra P2-6 fan-out caps: one product's restock must
    // not become an unbounded push flood, and one account must not
    // arm thousands of watchers.
    if (typeof this.watchers.count === 'function') {
      const [perProduct, perUser] = await Promise.all([
        this.watchers.count({ where: { productId } }),
        this.watchers.count({ where: { userId } }),
      ]);
      if (perProduct >= 5000)
        throw new BadRequestException(
          'وصل المنتج ده لأقصى عدد تنبيهات توفر — جرّب بعدين',
        );
      if (perUser >= 200)
        throw new BadRequestException(
          'وصلت لأقصى عدد منتجات بتتابع توفرها — شيل منتج الأول',
        );
    }
    try {
      await this.watchers.save(this.watchers.create({ userId, productId }));
    } catch (e) {
      // ultimate-db: نفس سباق favorites — 23505 من الفهرس الفريد
      // (userId, productId) يعني طلبًا متزامنًا سبق، والوعد
      // idempotent فالرد already:true لا 500.
      if ((e as { code?: string })?.code === '23505') {
        return { watching: true, already: true, productId };
      }
      throw e;
    }
    return { watching: true, already: false, productId };
  }

  /** Unwatch. Idempotent. */
  async unwatch(userId: string, productId: string) {
    const res = await this.watchers.delete({ userId, productId });
    return { watching: false, removed: (res.affected ?? 0) > 0, productId };
  }

  async isWatching(userId: string, productId: string): Promise<boolean> {
    const row = await this.watchers.findOne({ where: { userId, productId } });
    return !!row;
  }

  /** Watched product ids for one user (the frontend's per-card bell
   *  state, loaded once at boot). */
  async watchingIds(userId: string): Promise<string[]> {
    const rows = await this.watchers.find({ where: { userId } });
    return rows.map((r) => r.productId);
  }

  /** Record a stock transition and fire restock notifications when
   *  the product comes back in stock. Call AFTER the new stock is
   *  saved, with the pre-change stock/availability. Pure decision
   *  except for the notification writes; never throws for push
   *  failures (best-effort) — a push error is swallowed so the stock
   *  write is never held hostage by the push service. */
  async noteStockChange(
    productId: string,
    oldStock: number,
    oldAvailable: boolean,
  ): Promise<{ restocked: boolean; notified: number; stockedOut: boolean }> {
    const p = await this.products.findOne({ where: { id: productId } });
    if (!p) return { restocked: false, notified: 0, stockedOut: false };
    const wasOut = isQuantityOut({
      stock: oldStock,
      isAvailable: oldAvailable,
      quantityType: p.quantityType,
    });
    const isOut = isOutOfStock(p);
    if (!wasOut && isOut) {
      p.lastStockoutAt = new Date();
      await this.products.save(p);
      return { restocked: false, notified: 0, stockedOut: true };
    }
    if (!wasOut || isOut)
      return { restocked: false, notified: 0, stockedOut: false };
    // Restock event: out -> in.
    if (!p.lastStockoutAt) {
      p.lastStockoutAt = new Date();
      await this.products.save(p);
    }
    const eventAt = p.lastStockoutAt;
    const eventMs = new Date(eventAt).getTime();
    // P2-6: bounded fan-out per restock event (oldest watchers
    // first; the rest stay armed for the next event) and parallel
    // batches instead of a sequential await per watcher inside the
    // vendor's product-update request.
    const rows = await this.watchers.find({
      where: { productId },
      order: { createdAt: 'ASC' },
      take: 1000,
    });
    const vendor = await this.vendors.findOne({ where: { id: p.vendorId } });
    const vendorName = vendor?.nameAr ?? '';
    let notified = 0;
    // P2-6 cooldown: toggling out->in repeatedly re-armed every
    // watcher each cycle. A watcher whose last notified stockout
    // event started <10min before this one is skipped (and re-armed
    // to this event, so continued toggling stays suppressed).
    const COOLDOWN_MS = 10 * 60_000;
    // Stronger cooldown when the real repo is wired: anyone who
    // already got a back_in_stock bell for this product in the
    // last 10min is skipped, whatever the stockout timestamps say
    // (the event-diff check alone allows two rapid cycles).
    const recentlyNotified = new Set<string>();
    const qbFactory = (
      this.notifications as unknown as {
        createQueryBuilder?: unknown;
      }
    ).createQueryBuilder;
    if (typeof qbFactory === 'function') {
      try {
        const recent = await this.notifications
          .createQueryBuilder('n')
          .select('n.userId', 'userId')
          .where('n.type = :type', { type: 'back_in_stock' })
          .andWhere("n.data->>'productId' = :pid", { pid: p.id })
          .andWhere('n.createdAt > :since', {
            since: new Date(Date.now() - COOLDOWN_MS),
          })
          .getRawMany<{ userId: string }>();
        for (const r of recent) recentlyNotified.add(String(r.userId));
      } catch {
        /* cooldown read failure: event-diff check still applies */
      }
    }
    const notifyOne = async (w: (typeof rows)[number]): Promise<void> => {
      const lastMs = w.lastNotifiedStockoutAt
        ? new Date(w.lastNotifiedStockoutAt).getTime()
        : null;
      if (lastMs !== null && lastMs === eventMs) return;
      if (recentlyNotified.has(w.userId)) {
        w.lastNotifiedStockoutAt = eventAt;
        await this.watchers.save(w);
        return;
      }
      if (lastMs !== null && eventMs - lastMs < COOLDOWN_MS) {
        w.lastNotifiedStockoutAt = eventAt;
        await this.watchers.save(w);
        return;
      }
      const _prep = prepareNotification(
        w.userId,
        'back_in_stock',
        `«${p.nameAr}» رجع متوفر`,
        vendorName
          ? `المنتج «${p.nameAr}» من «${vendorName}» بقى متوفر تاني — اطلبه قبل ما يخلص.`
          : `المنتج «${p.nameAr}» بقى متوفر تاني — اطلبه قبل ما يخلص.`,
        {
          productId: p.id,
          vendorId: p.vendorId,
          productName: p.nameAr,
          merchantName: vendorName || null,
        },
      );
      await this.notifications.save(
        this.notifications.create({
          userId: w.userId,
          type: 'back_in_stock',
          titleAr: _prep.titleAr,
          bodyAr: _prep.bodyAr,
          data: _prep.data,
        }),
      );
      try {
        await this.push.sendToUser(w.userId, {
          title: _prep.titleAr,
          body: _prep.bodyAr,
          url: _prep.url,
          tag: `back-in-stock-${p.id}-${eventMs}`,
        });
      } catch {
        /* best effort — the in-app notification already exists */
      }
      w.lastNotifiedStockoutAt = eventAt;
      await this.watchers.save(w);
      notified++;
    };
    for (let i = 0; i < rows.length; i += 50) {
      await Promise.all(rows.slice(i, i + 50).map((w) => notifyOne(w)));
    }
    return { restocked: true, notified, stockedOut: false };
  }
}

@Controller()
export class StockWatchController {
  constructor(private svc: StockWatchService) {}

  @UseGuards(JwtAuthGuard)
  @Post('products/:id/notify-me')
  watch(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.watch(u.id, id, u);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('products/:id/notify-me')
  unwatch(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc.unwatch(u.id, id);
  }

  @UseGuards(JwtAuthGuard)
  @Get('products/:id/notify-me')
  status(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    return this.svc
      .isWatching(u.id, id)
      .then((watching) => ({ watching, productId: id }));
  }

  @UseGuards(JwtAuthGuard)
  @Get('stock-watch/mine')
  mine(@CurrentUser() u: AuthedUser) {
    return this.svc.watchingIds(u.id).then((productIds) => ({ productIds }));
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([StockWatcher, Product, Notification, Vendor]),
    // PushModule: only for the best-effort web push on restock. No
    // import cycle — PushModule imports no catalog/commerce module.
    PushModule,
  ],
  controllers: [StockWatchController],
  providers: [StockWatchService],
  exports: [StockWatchService],
})
export class StockWatchModule {}
