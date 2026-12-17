// «جرّب كمان» — اقتراحات من سجل الطلبات الحقيقية (مقترح better-features
// فكرة 6، القسم (ب): «اللي اشتروا ده اشتروا كمان…» و«طلبته قبل كده» من
// بيانات الطلبات الحقيقية — من غير ذكاء اصطناعي معقد، عدّ بسيط بس).
//
// نوعا اقتراحات، والاتنين من طلبات حقيقية لنفس التاجر:
//   (أ) «طلبته قبل كده» — منتجات العميل الحالي طلبها قبل كده من نفس
//       التاجر، ومش في السلة حاليًا.
//   (ب) «اللي اشتروا ده اشتروا كمان» — منتجات اتطلبت مع بعض كتير في
//       طلبات حقيقية (عدّ أزواج بسيط من سجل الطلبات، مفيش تعلم آلي).
//       المرساة: اللي في سلة العميل حاليًا + اللي طلبها قبل كده؛ العدّ
//       نفسه على كل طلبات التاجر (تجميعي).
//
// الخصوصية: الرد فيه عدّاد تجميعي بس (مرات اتطلب المنتج مع المرساة) —
// مفيش أي هوية عميل تاني (لا اسم ولا موبايل ولا رقم طلب) في الاقتراحات
// أو الردود، والطلبات الملغاة مستبعدة من العدّ أصلًا.
//
// لو مفيش سجل كافي (عميل جديد أو تاجر جديد) الرد يبقى فاضي من غير خطأ
// ({previouslyOrdered: [], boughtTogether: []}) والصف يتخفي من الواجهة.
import {
  Module,
  Injectable,
  Controller,
  Get,
  Query,
  UseGuards,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, Not } from 'typeorm';
import { Order, OrderItem, Product, Vendor } from './entities';
import { JwtAuthGuard, CurrentUser } from './common';
import type { AuthedUser } from './common';
import { PermissionsGuard, RequirePermissions } from './rbac';
import { presentProductImage } from './product-contract';

/** R55 — الـ ids دي uuids: أي id مش uuid ياخد 404، ومايوصلش Postgres
 *  كـ uuid cast و500 (نفس قاعدة commerce و reviews). */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** أقصى عدد اقتراحات في كل نوع — صف أفقي واحد، مش قائمة طويلة. */
export const TRY_ALSO_LIMIT = 8;

// ---------------------------------------------------------------------------
// المنطق الخالص (pure — من غير DB، عشان الوحدة تتختبر لوحدها)
// ---------------------------------------------------------------------------

/** سطر واحد من سجل الطلبات: أي منتج اتطلب في أي طلب. */
export interface TryAlsoOrderLine {
  orderId: string;
  productId: string;
}

/** منتج طلبه العميل قبل كده، مع وقت الطلب (للترتيب: الأحدث أولًا). */
export interface TryAlsoHistoryEntry {
  productId: string;
  orderedAt: number;
}

/** مفتاح زوج منتجات — مرتب أبجديًا عشان (أ،ب) و(ب،أ) يبقوا زوج واحد. */
function pairKey(a: string, b: string): string {
  return a < b ? a + '\n' + b : b + '\n' + a;
}

/** عدّ أزواج المنتجات اللي اتطلبت مع بعض في نفس الطلب: كل طلب يساهم
 *  بزوج واحد لكل منتجين مختلفين فيه (تكرار نفس المنتج في طلب واحد
 *  — كمية > 1 — لا يضاعف العدّ). المفتاح «a\nb» والقيمة عدد الطلبات
 *  اللي جمعت الزوج ده. */
// عدّ أزواج المنتجات اللي اتطلبت مع بعض في نفس الطلب (مرة واحدة لكل طلب).
export function countCoOccurrences(
  lines: TryAlsoOrderLine[],
): Map<string, number> {
  const byOrder = new Map<string, Set<string>>();
  for (const l of lines) {
    if (!l || !l.orderId || !l.productId) continue;
    let set = byOrder.get(l.orderId);
    if (!set) {
      set = new Set<string>();
      byOrder.set(l.orderId, set);
    }
    set.add(l.productId);
  }
  const counts = new Map<string, number>();
  for (const set of byOrder.values()) {
    const ids = [...set];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const k = pairKey(ids[i], ids[j]);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
  }
  return counts;
}

/** رتّب «اللي اشتروا ده اشتروا كمان»: لكل زوج فيه طرف مرساة (من سلة
 *  العميل أو اللي طلبها قبل كده) الطرف التاني مرشح بعدد مرات ظهور
 *  الزوج. المرشح المستبعد (مرساة نفسها أو في السلة أو اتقترح قبل كده)
 *  لا يظهر. الترتيب: الأعلى عدًا أولًا، والتعادل يُحسم بـ id تصاعديًا
 *  (ترتيب حتمي — نفس المدخلات تدي نفس المخرجات دايمًا). */
// رتّب المرشحين اللي اتطلبوا مع منتجات المرساة (الأكثر تكرارًا أولًا).
export function rankBoughtTogether(
  anchorIds: string[],
  pairCounts: Map<string, number>,
  excludedIds: string[],
  limit: number,
): Array<{ productId: string; times: number }> {
  const anchors = new Set(anchorIds);
  const excluded = new Set(excludedIds);
  const totals = new Map<string, number>();
  for (const [key, count] of pairCounts) {
    const [a, b] = key.split('\n');
    if (!a || !b) continue;
    // واحد من الطرفين مرساة والتاني مرشح (مش مرساة ولا مستبعد).
    if (anchors.has(a) && !anchors.has(b) && !excluded.has(b)) {
      totals.set(b, (totals.get(b) ?? 0) + count);
    } else if (anchors.has(b) && !anchors.has(a) && !excluded.has(a)) {
      totals.set(a, (totals.get(a) ?? 0) + count);
    }
  }
  return [...totals.entries()]
    .map(([productId, times]) => ({ productId, times }))
    .sort((x, y) => y.times - x.times || (x.productId < y.productId ? -1 : 1))
    .slice(0, Math.max(0, limit));
}

/** «طلبته قبل كده»: منتجات العميل من سجله، الأحدث أولًا، من غير تكرار
 *  ومن غير اللي في السلة حاليًا. */
// منتجات العميل السابقة (الأحدث أولًا، بلا تكرار وبلا اللي في السلة).
export function pickPreviouslyOrdered(
  history: TryAlsoHistoryEntry[],
  excludedIds: string[],
  limit: number,
): string[] {
  const excluded = new Set(excludedIds);
  const seen = new Set<string>();
  const out: string[] = [];
  const sorted = [...history].sort((a, b) => b.orderedAt - a.orderedAt);
  for (const h of sorted) {
    if (!h || !h.productId) continue;
    if (excluded.has(h.productId) || seen.has(h.productId)) continue;
    seen.add(h.productId);
    out.push(h.productId);
    if (out.length >= limit) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// الرد (من غير أي بيانات عميل — ملخصات منتجات + عدّاد تجميعي بس)
// ---------------------------------------------------------------------------

export interface TryAlsoProductSummary {
  id: string;
  nameAr: string;
  price: number;
  oldPrice: number | null;
  imageUrl: string | null;
  unit: string;
  stock: number;
  quantityType: string;
  description: string | null;
  kind: string;
}

export interface TryAlsoBoughtTogether extends TryAlsoProductSummary {
  /** عدد الطلبات الحقيقية اللي جمعت المنتج ده مع منتجات المرساة. */
  timesBoughtTogether: number;
}

export interface TryAlsoResponse {
  vendorId: string;
  previouslyOrdered: TryAlsoProductSummary[];
  boughtTogether: TryAlsoBoughtTogether[];
}

function presentProduct(p: Product): TryAlsoProductSummary {
  return {
    id: p.id,
    nameAr: p.nameAr,
    price: Number(p.price),
    oldPrice: p.oldPrice == null ? null : Number(p.oldPrice),
    // منتج قديم بلا صورة يظهر بالافتراضي عند العرض (F1).
    imageUrl: presentProductImage(p),
    unit: p.unit,
    stock: p.stock,
    quantityType: p.quantityType ?? 'limited',
    description: p.description ?? null,
    kind: p.kind,
  };
}

/** المنتج يصلح للاقتراح: متاح للبيع، ولو سلعة (مش خدمة) مخزونه > 0.
 *  الخدمات (kind='service' — زي «محمود السباك») ملهاش مخزون أصلًا
 *  فتتقترح لو متاحة. */
// هل المنتج ده يصلح يظهر في «جرّب كمان» (متاح، ولو سلعة فمخزونه > 0)؟
export function isSuggestibleProduct(p: Product): boolean {
  if (!p || !p.isAvailable) return false;
  if (p.kind === 'service' || p.quantityType === 'open') return true;
  return (p.stock ?? 0) > 0;
}

@Injectable()
export class TryAlsoService {
  constructor(
    @InjectRepository(Order) private orders: Repository<Order>,
    @InjectRepository(OrderItem) private items: Repository<OrderItem>,
    @InjectRepository(Product) private products: Repository<Product>,
    @InjectRepository(Vendor) private vendors: Repository<Vendor>,
  ) {}

  /** اقتراحات «جرّب كمان» لتاجر واحد وعميل واحد. cartProductIds هي
   *  منتجات التاجر ده اللي في سلة العميل حاليًا (من الواجهة) — تُستبعد
   *  من النوعين. الرد فاضي (مش خطأ) لو مفيش سجل كافي. */
  async getSuggestions(
    userId: string,
    vendorId: string,
    cartProductIds: string[],
  ): Promise<TryAlsoResponse> {
    const empty: TryAlsoResponse = {
      vendorId,
      previouslyOrdered: [],
      boughtTogether: [],
    };
    // R55: id مش uuid ياخد 404، مش 500 من Postgres.
    if (!UUID_RE.test(vendorId))
      throw new NotFoundException('النشاط غير موجود');
    const vendor = await this.vendors.findOne({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundException('النشاط غير موجود');
    const cart = new Set((cartProductIds ?? []).filter(Boolean));

    // كل طلبات التاجر غير الملغاة (الملغاة لم تتم — لا تُحسب).
    const orders = await this.orders.find({
      where: { vendorId, status: Not('cancelled') },
      select: { id: true, userId: true, createdAt: true },
    });
    if (!orders.length) return empty;
    const orderIds = orders.map((o) => o.id);
    const orderById = new Map(orders.map((o) => [o.id, o]));
    const lines = await this.items.find({
      where: { orderId: In(orderIds) },
      select: { orderId: true, productId: true },
    });
    if (!lines.length) return empty;

    // (أ) «طلبته قبل كده»: من طلبات العميل الحالي عند التاجر ده.
    const history: TryAlsoHistoryEntry[] = [];
    for (const l of lines) {
      const o = orderById.get(l.orderId);
      if (o && o.userId === userId) {
        history.push({
          productId: l.productId,
          orderedAt: o.createdAt.getTime(),
        });
      }
    }
    const prevIds = pickPreviouslyOrdered(history, [...cart], TRY_ALSO_LIMIT);

    // (ب) «اللي اشتروا ده اشتروا كمان»: عدّ الأزواج على كل طلبات
    // التاجر (تجميعي — بلا هوية أي عميل)، والمرساة هي سلة العميل +
    // اللي طلبها قبل كده. المستبعد: السلة + المقترح في (أ).
    const pairCounts = countCoOccurrences(lines);
    const anchors = [...new Set([...cart, ...prevIds])];
    const excluded = new Set([...cart, ...prevIds]);
    const ranked = rankBoughtTogether(
      anchors,
      pairCounts,
      [...excluded],
      TRY_ALSO_LIMIT,
    );

    // جيب المنتجات المقترحة (من التاجر ده بس) وقدّمها بنفس ترتيب العدّ.
    const wanted = [
      ...new Set([...prevIds, ...ranked.map((r) => r.productId)]),
    ];
    if (!wanted.length) return empty;
    const rows = await this.products.find({
      where: { id: In(wanted), vendorId },
    });
    const byId = new Map(
      rows.filter(isSuggestibleProduct).map((p) => [p.id, p]),
    );
    const previouslyOrdered = prevIds
      .map((id) => byId.get(id))
      .filter((p): p is Product => !!p)
      .map(presentProduct);
    const boughtTogether = ranked
      .map((r) => ({ p: byId.get(r.productId), times: r.times }))
      .filter((x): x is { p: Product; times: number } => !!x.p)
      .map(({ p, times }) => ({
        ...presentProduct(p),
        timesBoughtTogether: times,
      }));
    return { vendorId, previouslyOrdered, boughtTogether };
  }
}

@Controller('try-also')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class TryAlsoController {
  constructor(private svc: TryAlsoService) {}

  /** GET /try-also?vendorId=<uuid>&cart=<id1,id2> — الاقتراحات للعميل
   *  الحالي عند تاجر واحد. الضيف (من غير توكن) ياخد 401 والصف يتخفي
   *  — «طلبته قبل كده» محتاجة حساب أصلًا. */
  @RequirePermissions('orders.view')
  @Get()
  get(
    @CurrentUser() u: AuthedUser,
    @Query('vendorId') vendorId?: string,
    @Query('cart') cart?: string,
  ): Promise<TryAlsoResponse> {
    if (!vendorId) throw new BadRequestException('حدّد النشاط الأول');
    const cartIds = (cart ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50);
    return this.svc.getSuggestions(u.id, vendorId, cartIds);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([Order, OrderItem, Product, Vendor])],
  controllers: [TryAlsoController],
  providers: [TryAlsoService],
  exports: [TryAlsoService],
})
export class TryAlsoModule {}
