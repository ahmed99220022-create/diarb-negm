// «جرّب كمان» — وحدة المنطق الخالص (العدّ المشترك، «طلبته قبل كده»،
// الحالات الفاضية). المنطق هنا pure — بلا DB — فالوحدة سريعة ولا
// تحتاج خادمًا شغالًا.
import {
  countCoOccurrences,
  rankBoughtTogether,
  pickPreviouslyOrdered,
  isSuggestibleProduct,
  TRY_ALSO_LIMIT,
  TryAlsoService,
} from './try-also';
import { NotFoundException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { Order, OrderItem, Product, Vendor } from './entities';

function prod(partial: Partial<Product>): Product {
  return Object.assign(
    {
      id: 'p-x',
      vendorId: 'v-1',
      categoryId: 'c-1',
      nameAr: 'منتج',
      price: 10,
      isAvailable: true,
      stock: 5,
      kind: 'product',
      unit: 'piece',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as Product,
    partial,
  );
}

describe('try-also — countCoOccurrences (العدّ المشترك)', () => {
  it('يعدّ كل زوج مرة واحدة لكل طلب (كمية > 1 لا تضاعف العدّ)', () => {
    const counts = countCoOccurrences([
      { orderId: 'o1', productId: 'a' },
      { orderId: 'o1', productId: 'b' },
      { orderId: 'o1', productId: 'a' }, // تكرار نفس المنتج في نفس الطلب
      { orderId: 'o2', productId: 'a' },
      { orderId: 'o2', productId: 'b' },
      { orderId: 'o3', productId: 'a' },
    ]);
    expect(counts.get('a\nb')).toBe(2);
    expect(counts.size).toBe(1);
  });

  it('(أ،ب) و(ب،أ) زوج واحد مهما اختلف الترتيب', () => {
    const counts = countCoOccurrences([
      { orderId: 'o1', productId: 'b' },
      { orderId: 'o1', productId: 'a' },
      { orderId: 'o2', productId: 'a' },
      { orderId: 'o2', productId: 'b' },
    ]);
    expect(counts.get('a\nb')).toBe(2);
    expect(counts.size).toBe(1);
  });

  it('طلب فيه 3 منتجات ينتج 3 أزواج', () => {
    const counts = countCoOccurrences([
      { orderId: 'o1', productId: 'a' },
      { orderId: 'o1', productId: 'b' },
      { orderId: 'o1', productId: 'c' },
    ]);
    expect(counts.size).toBe(3);
    expect(counts.get('a\nb')).toBe(1);
    expect(counts.get('a\nc')).toBe(1);
    expect(counts.get('b\nc')).toBe(1);
  });

  it('فاضي يدخل فاضي يطلع', () => {
    expect(countCoOccurrences([]).size).toBe(0);
    expect(countCoOccurrences([{ orderId: 'o1', productId: 'a' }]).size).toBe(
      0,
    );
  });

  it('يتجاهل السطور الناقصة من غير ما يرمي خطأ', () => {
    const counts = countCoOccurrences([
      { orderId: '', productId: 'a' },
      { orderId: 'o1', productId: '' },
      { orderId: 'o1', productId: 'a' },
      { orderId: 'o1', productId: 'b' },
    ] as never);
    expect(counts.get('a\nb')).toBe(1);
  });
});

describe('try-also — rankBoughtTogether (اللي اشتروا ده اشتروا كمان)', () => {
  it('يرتّب بالأعلى عدًا أولًا ويجمع العدّ عبر مراسي متعددة', () => {
    const counts = countCoOccurrences([
      { orderId: 'o1', productId: 'cart1' },
      { orderId: 'o1', productId: 'x' },
      { orderId: 'o2', productId: 'cart1' },
      { orderId: 'o2', productId: 'x' },
      { orderId: 'o3', productId: 'cart2' },
      { orderId: 'o3', productId: 'x' },
      { orderId: 'o4', productId: 'cart1' },
      { orderId: 'o4', productId: 'y' },
    ]);
    const ranked = rankBoughtTogether(['cart1', 'cart2'], counts, [], 10);
    expect(ranked).toEqual([
      { productId: 'x', times: 3 },
      { productId: 'y', times: 1 },
    ]);
  });

  it('يستبعد المراسي والمستبعدين — والمقترح في «طلبته قبل كده» لا يتكرر', () => {
    const counts = countCoOccurrences([
      { orderId: 'o1', productId: 'cart1' },
      { orderId: 'o1', productId: 'prev1' },
      { orderId: 'o1', productId: 'x' },
    ]);
    const ranked = rankBoughtTogether(
      ['cart1', 'prev1'],
      counts,
      ['cart1', 'prev1'],
      10,
    );
    // x اتطلب مع مرساتين (cart1 وprev1) في نفس الطلب — العدّ يتجمع = 2،
    // والمراسي نفسها لا تظهر كمرشحين.
    expect(ranked).toEqual([{ productId: 'x', times: 2 }]);
  });

  it('التعادل في العدّ يُحسم بـ id تصاعديًا (ترتيب حتمي)', () => {
    const counts = countCoOccurrences([
      { orderId: 'o1', productId: 'cart1' },
      { orderId: 'o1', productId: 'b-prod' },
      { orderId: 'o2', productId: 'cart1' },
      { orderId: 'o2', productId: 'a-prod' },
    ]);
    expect(rankBoughtTogether(['cart1'], counts, [], 10)).toEqual([
      { productId: 'a-prod', times: 1 },
      { productId: 'b-prod', times: 1 },
    ]);
  });

  it('فاضي: بلا مراسي أو بلا أزواج يطلع فاضي', () => {
    const counts = countCoOccurrences([
      { orderId: 'o1', productId: 'a' },
      { orderId: 'o1', productId: 'b' },
    ]);
    expect(rankBoughtTogether([], counts, [], 10)).toEqual([]);
    expect(rankBoughtTogether(['a'], new Map(), [], 10)).toEqual([]);
  });

  it('يحترم الحد الأقصى', () => {
    const counts = countCoOccurrences([
      { orderId: 'o1', productId: 'cart1' },
      { orderId: 'o1', productId: 'x' },
      { orderId: 'o1', productId: 'y' },
      { orderId: 'o1', productId: 'z' },
    ]);
    expect(rankBoughtTogether(['cart1'], counts, [], 2).length).toBe(2);
    expect(
      rankBoughtTogether(['cart1'], counts, [], TRY_ALSO_LIMIT).length,
    ).toBe(3);
  });
});

describe('try-also — pickPreviouslyOrdered (طلبته قبل كده)', () => {
  it('الأحدث أولًا، ومن غير تكرار', () => {
    const out = pickPreviouslyOrdered(
      [
        { productId: 'old', orderedAt: 100 },
        { productId: 'new', orderedAt: 300 },
        { productId: 'old', orderedAt: 200 },
        { productId: 'mid', orderedAt: 250 },
      ],
      [],
      10,
    );
    expect(out).toEqual(['new', 'mid', 'old']);
  });

  it('يستبعد اللي في السلة حاليًا', () => {
    const out = pickPreviouslyOrdered(
      [
        { productId: 'in-cart', orderedAt: 300 },
        { productId: 'free', orderedAt: 200 },
      ],
      ['in-cart'],
      10,
    );
    expect(out).toEqual(['free']);
  });

  it('فاضي يدخل فاضي يطلع، والحد يُحترم', () => {
    expect(pickPreviouslyOrdered([], [], 10)).toEqual([]);
    expect(
      pickPreviouslyOrdered(
        [
          { productId: 'a', orderedAt: 1 },
          { productId: 'b', orderedAt: 2 },
          { productId: 'c', orderedAt: 3 },
        ],
        [],
        2,
      ),
    ).toEqual(['c', 'b']);
  });
});

describe('try-also — TryAlsoService (مسارات فاضية، مستودعات وهمية)', () => {
  function stubService(over: {
    vendor?: unknown;
    orders?: unknown[];
    items?: unknown[];
    products?: unknown[];
  }) {
    const repo = (rows: unknown, one: unknown = null) => ({
      find: jest.fn(() => Promise.resolve(rows)),
      findOne: jest.fn(() => Promise.resolve(one)),
    });
    // 'vendor' in over — مش ?? — عشان null الصريح (تاجر مش موجود) يفضل null.
    const vendorOne = 'vendor' in over ? over.vendor : { id: 'v-1' };
    return new TryAlsoService(
      repo(over.orders ?? [], null) as unknown as Repository<Order>,
      repo(over.items ?? [], null) as unknown as Repository<OrderItem>,
      repo(over.products ?? [], null) as unknown as Repository<Product>,
      repo([], vendorOne) as unknown as Repository<Vendor>,
    );
  }

  const VENDOR_UUID = '11111111-1111-1111-1111-111111111111';

  it('تاجر جديد بلا طلبات -> رد فاضي من غير خطأ', async () => {
    const svc = stubService({ orders: [], items: [] });
    await expect(svc.getSuggestions('u-1', VENDOR_UUID, [])).resolves.toEqual({
      vendorId: VENDOR_UUID,
      previouslyOrdered: [],
      boughtTogether: [],
    });
  });

  it('طلبات بلا بنود -> رد فاضي من غير خطأ', async () => {
    const svc = stubService({
      orders: [{ id: 'o1', userId: 'u-1', createdAt: new Date() }],
      items: [],
    });
    await expect(svc.getSuggestions('u-1', VENDOR_UUID, [])).resolves.toEqual({
      vendorId: VENDOR_UUID,
      previouslyOrdered: [],
      boughtTogether: [],
    });
  });

  it('تاجر مش موجود -> 404', async () => {
    const svc = stubService({ vendor: null });
    await expect(
      svc.getSuggestions('u-1', VENDOR_UUID, []),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('vendorId مش uuid -> 404 (مش 500 من Postgres)', async () => {
    const svc = stubService({});
    await expect(
      svc.getSuggestions('u-1', 'not-a-uuid', []),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('try-also — isSuggestibleProduct (صلاحية الاقتراح)', () => {
  it('سلعة متاحة بمخزون > 0 تصلح', () => {
    expect(isSuggestibleProduct(prod({}))).toBe(true);
  });

  it('سلعة مخزونها صفر لا تُقترح', () => {
    expect(isSuggestibleProduct(prod({ stock: 0 }))).toBe(false);
  });

  it('منتج غير متاح لا يُقترح', () => {
    expect(isSuggestibleProduct(prod({ isAvailable: false }))).toBe(false);
  });

  it('خدمة (kind=service) تُقترح ولو مخزونها صفر — ملهاش مخزون', () => {
    expect(isSuggestibleProduct(prod({ kind: 'service', stock: 0 }))).toBe(
      true,
    );
  });
});
