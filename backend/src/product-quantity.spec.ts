import { readFileSync } from 'fs';
import { join } from 'path';
import {
  normalizeQuantityType,
  canFulfillQuantity,
  applyStockDelta,
  isQuantityOut,
} from './product-quantity';
import { isOutOfStock } from './stock-watch/stock-watch.module';
import { isSuggestibleProduct } from './try-also';

const src = (p: string) => readFileSync(join(__dirname, p), 'utf8');
const frontend = () =>
  readFileSync(join(__dirname, '..', '..', 'frontend', 'index.html'), 'utf8');

describe('نوع كمية المنتج — محدودة/مفتوحة (مرحلة أ-2)', () => {
  it('الافتراضي الآمن للقديم/الغياب = limited، والخدمة = open دائمًا', () => {
    expect(normalizeQuantityType(undefined)).toBe('limited');
    expect(normalizeQuantityType(null)).toBe('limited');
    expect(normalizeQuantityType('garbage')).toBe('limited');
    expect(normalizeQuantityType('open')).toBe('open');
    expect(normalizeQuantityType('limited', 'service')).toBe('open');
    expect(normalizeQuantityType(undefined, 'service')).toBe('open');
  });

  it('المحدودة تنقص مع الطلب وتقف عند الصفر ولا بيع زائد', () => {
    const p = { quantityType: 'limited', stock: 3 };
    expect(canFulfillQuantity(p, 3)).toBe(true);
    expect(canFulfillQuantity(p, 4)).toBe(false);
    expect(applyStockDelta(p, 3)).toBe(0);
    expect(applyStockDelta(p, 4)).toBeNull();
    expect(isQuantityOut({ ...p, stock: 0, isAvailable: true })).toBe(true);
  });

  it('المفتوحة لا تنقص ولا تُحجب بالمخزون، والإيقاف وحده يحجبها', () => {
    const p = { quantityType: 'open', stock: 0 };
    expect(canFulfillQuantity(p, 999)).toBe(true);
    expect(applyStockDelta(p, 999)).toBe(0);
    expect(applyStockDelta({ quantityType: 'open', stock: 7 }, -5)).toBe(7);
    expect(isQuantityOut({ ...p, isAvailable: true })).toBe(false);
    expect(isQuantityOut({ ...p, isAvailable: false })).toBe(true);
    expect(isOutOfStock({ ...p, isAvailable: true })).toBe(false);
  });

  it('لقطة البند تحكم الإرجاع: مفتوح وقت الطلب لا يرجّع، ومحدود يرجّع حتى لو بقى مفتوح', () => {
    // اتطلب مفتوحًا ثم بقى محدودًا: الإلغاء لا يضخّم المخزون
    expect(
      applyStockDelta({ quantityType: 'limited', stock: 5 }, -2, 'open'),
    ).toBe(5);
    // اتطلب محدودًا ثم بقى مفتوحًا: الإلغاء يرجّع الحجز
    expect(
      applyStockDelta({ quantityType: 'open', stock: 5 }, -2, 'limited'),
    ).toBe(7);
  });

  it('«جرّب كمان» يقترح المفتوح بمخزون صفر ولا يقترح المحدود النافد', () => {
    const base = { isAvailable: true, kind: 'product', stock: 0 } as never;
    expect(
      isSuggestibleProduct({
        ...(base as object),
        quantityType: 'open',
      } as never),
    ).toBe(true);
    expect(
      isSuggestibleProduct({
        ...(base as object),
        quantityType: 'limited',
      } as never),
    ).toBe(false);
  });

  it('إنشاء الطلب يقفل صف المنتج (سباق آخر قطعة) ويسجّل لقطة النوع', () => {
    const commerce = src('commerce/commerce.module.ts');
    expect(commerce).toContain("lock: { mode: 'pessimistic_write' }");
    expect(commerce).toContain('canFulfillQuantity(p, it.quantity)');
    expect(commerce).toContain("quantityType: p.quantityType ?? 'limited'");
    expect(commerce).toContain("if (it.quantityType === 'open') continue;");
  });

  it('الكتالوج: DTO يقبل النوعين ويرفض غيرهما، والمخزون رقم >= 0 (كسور الكيلو/اللتر F-14)، والوصف محدود الطول', () => {
    const catalog = src('catalog/catalog.module.ts');
    expect(catalog).toContain('@IsIn(QUANTITY_TYPES) quantityType');
    expect(catalog).toMatch(
      /@IsNumber\(\{ maxDecimalPlaces: 3 \}\)\s*@Min\(0\)\s*@Max\(MAX_QUANTITY/,
    );
    expect(catalog).toContain(
      '@MaxLength(PRODUCT_DESCRIPTION_MAX) description',
    );
    // صلاحيات الموظف: نفس بوابتي products.create/update القائمتين
    expect(catalog).toContain(
      "teamHasProductPerm(ownerId, vendorId, 'products.create')",
    );
    expect(catalog).toContain(
      "teamHasProductPerm(ownerId, v.id, 'products.update')",
    );
  });

  it('الواجهة: اختيار النوع في نموذج التاجر والإعداد والمالك، والبطاقة تعرض الوصف والكمية/النفاد', () => {
    const html = frontend();
    for (const id of [
      'pf-quantity-type',
      'obp-quantity-type',
      'w45-p-quantity-type',
    ]) {
      expect(html).toContain(id);
    }
    expect(html).toContain(
      'وصف المنتج (اختياري — يظهر للعميل وتقدر تكمّله بعدين)',
    ); // Ahmed ease: description optional
    expect(html).toContain('كمية مفتوحة — يُجهَّز عند الطلب');
    expect(html).toContain('المخزون المتاح: ');
    expect(html).toContain('نفد المخزون');
    expect(html).toContain('quantityType: quantityType');
    expect(html).toContain(
      "quantityType: (p.quantityType==='open'?'open':'limited')",
    );
  });
});
