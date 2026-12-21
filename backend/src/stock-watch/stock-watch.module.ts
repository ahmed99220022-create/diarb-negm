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
  Optional,
} from '@nestjs/common';
import { prepareNotification } from '../notification-copy';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, IsNull } from 'typeorm';
import {
  StockWatcher,
  Product,
  Notification,
  Vendor,
  Category,
} from '../entities';
import { isCategoryActive } from '../category-gates';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import { PushService, PushModule } from '../push/push.module';
import { isQuantityOut } from '../product-quantity';

export const MAX_WATCHERS_PER_PRODUCT = 5000;
export const MAX_WATCHERS_PER_USER = 200;
/** Coverage1 P1-3: fan-out page size — ALL watchers are paged
 *  through (the old take:1000 silently dropped everyone past the
 *  first thousand for that restock event, forever). */
export const STOCK_WATCH_FANOUT_BATCH = 500;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    // Coverage1 P1-1 category gate. Optional only for direct unit
    // construction; Nest injects it (module registers Category) and
    // a missing repo fails CLOSED for non-privileged callers.
    @Optional()
    @InjectRepository(Category)
    private cats?: Repository<Category>,
    @Optional() @InjectDataSource() private ds?: DataSource,
  ) {}

  private async categoryActive(categoryId: string | null | undefined) {
    if (!categoryId || !this.cats) return false;
    const cat = await this.cats.findOne({ where: { id: categoryId } });
    return isCategoryActive(cat);
  }
  /** Column-only marker write (Coverage1 P2-12): a full-entity save
   *  from a stale read overwrote concurrent stock/price edits. */
  private async setStockoutMarker(
    productId: string,
    at: Date,
    onlyIfNull: boolean,
    fallback?: Product,
  ): Promise<void> {
    if (typeof this.products.update === 'function') {
      await this.products.update(
        onlyIfNull
          ? { id: productId, lastStockoutAt: IsNull() }
          : { id: productId },
        { lastStockoutAt: at },
      );
      return;
    }
    if (fallback) {
      fallback.lastStockoutAt = at;
      await this.products.save(fallback);
    }
  }

  /** A product is watchable only when visible to this caller
   *  (Coverage1 P1-1 — same gate as favorites/catalogue): its
   *  vendor exists, is approved, and sits in an active category;
   *  the vendor owner / platform admin keep panel visibility. */
  private async visibleProduct(
    productId: string,
    caller: AuthedUser,
  ): Promise<Product> {
    if (!UUID_RE.test(productId ?? ''))
      throw new NotFoundException('المنتج غير موجود');
    const p = await this.products.findOne({ where: { id: productId } });
    if (!p) throw new NotFoundException('المنتج غير موجود');
    const v = await this.vendors.findOne({ where: { id: p.vendorId } });
    if (!v) throw new NotFoundException('المنتج غير موجود');
    const privileged = v.ownerId === caller.id || caller.role === 'admin';
    if (!privileged) {
      if (v.status !== 'approved')
        throw new NotFoundException('المنتج غير موجود');
      if (!(await this.categoryActive(v.categoryId)))
        throw new NotFoundException('المنتج غير موجود');
      if (
        p.categoryId &&
        p.categoryId !== v.categoryId &&
        !(await this.categoryActive(p.categoryId))
      )
        throw new NotFoundException('المنتج غير موجود');
    }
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
      const at = new Date();
      await this.setStockoutMarker(p.id, at, true, p);
      p.lastStockoutAt = at;
    }
    const insert = async (
      watchers: Repository<StockWatcher>,
    ): Promise<'inserted' | 'already'> => {
      const existing = await watchers.findOne({
        where: { userId, productId },
      });
      if (existing) return 'already';
      // Fan-out caps, checked inside the advisory locks below so
      // concurrent subscribes cannot race past either ceiling
      // (Coverage1 P2-12).
      if (typeof watchers.count === 'function') {
        const [perProduct, perUser] = await Promise.all([
          watchers.count({ where: { productId } }),
          watchers.count({ where: { userId } }),
        ]);
        if (perProduct >= MAX_WATCHERS_PER_PRODUCT)
          throw new BadRequestException(
            'وصل المنتج ده لأقصى عدد تنبيهات توفر — جرّب بعدين',
          );
        if (perUser >= MAX_WATCHERS_PER_USER)
          throw new BadRequestException(
            'وصلت لأقصى عدد منتجات بتتابع توفرها — شيل منتج الأول',
          );
      }
      try {
        await watchers.save(watchers.create({ userId, productId }));
      } catch (e) {
        // ultimate-db: نفس سباق favorites — 23505 من الفهرس الفريد
        // (userId, productId) يعني طلبًا متزامنًا سبق، والوعد
        // idempotent فالرد already:true لا 500.
        if ((e as { code?: string })?.code === '23505') return 'already';
        throw e;
      }
      return 'inserted';
    };
    let outcome: 'inserted' | 'already';
    if (this.ds && typeof this.ds.transaction === 'function') {
      outcome = await this.ds.transaction(async (mgr: EntityManager) => {
        // Fixed lock order (product, then user) — no deadlock pair.
        await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `stock-watch-product:${productId}`,
        ]);
        await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `stock-watch-user:${userId}`,
        ]);
        return insert(mgr.getRepository(StockWatcher));
      });
    } else {
      outcome = await insert(this.watchers);
    }
    return { watching: true, already: outcome === 'already', productId };
  }

  /** Unwatch. Idempotent. */
  async unwatch(userId: string, productId: string) {
    if (!UUID_RE.test(productId ?? ''))
      return { watching: false, removed: false, productId };
    const res = await this.watchers.delete({ userId, productId });
    return { watching: false, removed: (res.affected ?? 0) > 0, productId };
  }

  async isWatching(userId: string, productId: string): Promise<boolean> {
    if (!UUID_RE.test(productId ?? '')) return false;
    const row = await this.watchers.findOne({ where: { userId, productId } });
    return !!row;
  }

  /** Watched product ids for one user (the frontend's per-card bell
   *  state, loaded once at boot). */
  async watchingIds(userId: string): Promise<string[]> {
    const rows = await this.watchers.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      // Per-user cap is 200 going forward; 1000 leaves legacy rows
      // visible while bounding the response (Coverage1 P2-13).
      take: 1000,
    });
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
  ): Promise<{
    restocked: boolean;
    notified: number;
    stockedOut: boolean;
    suppressed?: boolean;
    truncated?: boolean;
  }> {
    if (!UUID_RE.test(productId ?? ''))
      return { restocked: false, notified: 0, stockedOut: false };
    const p = await this.products.findOne({ where: { id: productId } });
    if (!p) return { restocked: false, notified: 0, stockedOut: false };
    const wasOut = isQuantityOut({
      stock: oldStock,
      isAvailable: oldAvailable,
      quantityType: p.quantityType,
    });
    const isOut = isOutOfStock(p);
    if (!wasOut && isOut) {
      const at = new Date();
      await this.setStockoutMarker(p.id, at, false, p);
      p.lastStockoutAt = at;
      return { restocked: false, notified: 0, stockedOut: true };
    }
    if (!wasOut || isOut)
      return { restocked: false, notified: 0, stockedOut: false };
    // Restock event: out -> in.
    if (!p.lastStockoutAt) {
      const at = new Date();
      await this.setStockoutMarker(p.id, at, true, p);
      p.lastStockoutAt = at;
    }
    const eventAt = p.lastStockoutAt;
    const eventMs = new Date(eventAt).getTime();
    const vendor = await this.vendors.findOne({ where: { id: p.vendorId } });
    // Coverage1 P1-1: a suspended/rejected vendor or a disabled
    // category must not announce itself through the bell. Watchers
    // stay armed (their marker is untouched); nothing is sent.
    if (
      !vendor ||
      vendor.status !== 'approved' ||
      !(await this.categoryActive(vendor.categoryId))
    ) {
      console.error(
        `[stock-watch] restock notification suppressed for product ${p.id}: vendor not approved or category disabled`,
      );
      return {
        restocked: true,
        notified: 0,
        stockedOut: false,
        suppressed: true,
      };
    }
    const vendorName = vendor.nameAr ?? '';
    let notified = 0;
    // P2-6 cooldown: toggling out->in repeatedly re-armed every
    // watcher each cycle. A watcher whose last notified stockout
    // event started <10min before this one is skipped (and re-armed
    // to this event, so continued toggling stays suppressed).
    const COOLDOWN_MS = 10 * 60_000;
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
    // Coverage1 P1-9: claim the watcher atomically BEFORE sending.
    // Two concurrent restock hooks read the same pre-state; only
    // the CAS winner (lastNotifiedStockoutAt still the value read)
    // notifies — the loser sees affected=0 and stays silent.
    const claimWatcher = async (w: StockWatcher): Promise<boolean> => {
      if (typeof this.watchers.update === 'function') {
        const prev = w.lastNotifiedStockoutAt ?? null;
        const res = await this.watchers.update(
          {
            id: w.id,
            lastNotifiedStockoutAt: prev === null ? IsNull() : prev,
          },
          { lastNotifiedStockoutAt: eventAt },
        );
        if ((res.affected ?? 0) !== 1) return false;
        w.lastNotifiedStockoutAt = eventAt;
        return true;
      }
      // Direct unit construction without update(): single-process
      // fallback keeps the old save semantics.
      w.lastNotifiedStockoutAt = eventAt;
      await this.watchers.save(w);
      return true;
    };
    const revertClaim = async (w: StockWatcher, prev: Date | null) => {
      try {
        if (typeof this.watchers.update === 'function') {
          await this.watchers.update(
            { id: w.id, lastNotifiedStockoutAt: eventAt },
            { lastNotifiedStockoutAt: prev },
          );
        } else {
          w.lastNotifiedStockoutAt = prev;
          await this.watchers.save(w);
        }
      } catch {
        /* best effort — the claim stands rather than double-send */
      }
    };
    const notifyOne = async (w: StockWatcher): Promise<void> => {
      const prev = w.lastNotifiedStockoutAt
        ? new Date(w.lastNotifiedStockoutAt)
        : null;
      const lastMs = prev ? prev.getTime() : null;
      if (lastMs !== null && lastMs === eventMs) return;
      const suppressedByCooldown =
        recentlyNotified.has(w.userId) ||
        (lastMs !== null && eventMs - lastMs < COOLDOWN_MS);
      if (!(await claimWatcher(w))) return; // concurrent hook won
      if (suppressedByCooldown) return; // claimed = re-armed, no send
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
      try {
        await this.notifications.save(
          this.notifications.create({
            userId: w.userId,
            type: 'back_in_stock',
            titleAr: _prep.titleAr,
            bodyAr: _prep.bodyAr,
            // Coverage1 P2-13: EN twin rides along (was Arabic-only
            // at this save site).
            titleEn:
              _prep.titleEn ||
              `"${(p as { nameEn?: string }).nameEn || p.nameAr}" is back in stock`,
            bodyEn:
              _prep.bodyEn ||
              `The product "${(p as { nameEn?: string }).nameEn || p.nameAr}" is available again — order it before it sells out.`,
            data: _prep.data,
          }),
        );
      } catch (e) {
        // The bell row is the promise; if it failed, release the
        // claim so a later hook can still deliver this event.
        await revertClaim(w, prev);
        throw e;
      }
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
      notified++;
    };
    // Coverage1 P1-3: page through EVERY watcher (oldest first) in
    // bounded batches instead of dropping everyone past 1000. The
    // seen-set also guards fakes/legacy repos that ignore skip.
    const seen = new Set<string>();
    let truncated = false;
    const MAX_FANOUT = MAX_WATCHERS_PER_PRODUCT * 4;
    for (let skip = 0; ; skip += STOCK_WATCH_FANOUT_BATCH) {
      const rows = await this.watchers.find({
        where: { productId },
        order: { createdAt: 'ASC', id: 'ASC' },
        take: STOCK_WATCH_FANOUT_BATCH,
        skip,
      });
      const fresh = rows.filter((w) => !seen.has(w.id));
      if (!fresh.length) break;
      for (const w of fresh) seen.add(w.id);
      for (let i = 0; i < fresh.length; i += 50) {
        await Promise.all(fresh.slice(i, i + 50).map((w) => notifyOne(w)));
      }
      if (rows.length < STOCK_WATCH_FANOUT_BATCH) break;
      if (seen.size >= MAX_FANOUT) {
        truncated = true;
        console.error(
          `[stock-watch] fan-out truncated at ${seen.size} watchers for product ${p.id}`,
        );
        break;
      }
    }
    return {
      restocked: true,
      notified,
      stockedOut: false,
      ...(truncated ? { truncated: true } : {}),
    };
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
    TypeOrmModule.forFeature([
      StockWatcher,
      Product,
      Notification,
      Vendor,
      Category,
    ]),
    // PushModule: only for the best-effort web push on restock. No
    // import cycle — PushModule imports no catalog/commerce module.
    PushModule,
  ],
  controllers: [StockWatchController],
  providers: [StockWatchService],
  exports: [StockWatchService],
})
export class StockWatchModule {}
