// اختبارات ترقيم الصفحات + DTO النحيف (perf-pagination-dto).
import {
  parsePagination,
  paginateArray,
  isHeavyDataUrl,
  slimHeavyFields,
  slimProductForList,
} from './pagination';
import { defaultProductImage } from './product-contract';

describe('parsePagination', () => {
  it('الافتراضي 100 من البداية', () => {
    expect(parsePagination()).toEqual({ take: 100, skip: 0 });
    expect(parsePagination({})).toEqual({ take: 100, skip: 0 });
  });
  it('limit/offset صريحان', () => {
    expect(parsePagination({ limit: '20', offset: '40' })).toEqual({
      take: 20,
      skip: 40,
    });
  });
  it('page تُترجم لإزاحة', () => {
    expect(parsePagination({ limit: '25', page: '3' })).toEqual({
      take: 25,
      skip: 50,
    });
    expect(parsePagination({ page: '1' })).toEqual({ take: 100, skip: 0 });
  });
  it('السقف 500 والقيم الفاسدة لا تكسر القائمة', () => {
    expect(parsePagination({ limit: '99999' }).take).toBe(500);
    expect(parsePagination({ limit: 'abc' }).take).toBe(100);
    expect(parsePagination({ limit: '-5' }).take).toBe(100);
    expect(parsePagination({ offset: '-10' }).skip).toBe(0);
    expect(parsePagination({ offset: '1e30' }).skip).toBeLessThanOrEqual(
      1000000,
    );
  });
});

describe('paginateArray', () => {
  it('صفحات متتالية بلا تداخل ولا فقد', () => {
    const rows = Array.from({ length: 250 }, (_, i) => i);
    const p1 = paginateArray(
      rows,
      parsePagination({ limit: '100', offset: '0' }),
    );
    const p2 = paginateArray(
      rows,
      parsePagination({ limit: '100', offset: '100' }),
    );
    const p3 = paginateArray(
      rows,
      parsePagination({ limit: '100', offset: '200' }),
    );
    expect([...p1, ...p2, ...p3]).toEqual(rows);
    expect(p3).toHaveLength(50);
  });
});

describe('slimHeavyFields — base64 خارج القوائم', () => {
  const rx = `data:image/jpeg;base64,${'A'.repeat(150000)}`;
  it('روشتة base64 تخرج ويبقى علم الوجود', () => {
    const out = slimHeavyFields(
      { id: '1', rxImageDataUrl: rx, receiptPhotoUrl: rx },
      { rxImageDataUrl: 'hasRxImage', receiptPhotoUrl: 'hasReceiptPhoto' },
    );
    expect(out.rxImageDataUrl).toBeNull();
    expect(out.receiptPhotoUrl).toBeNull();
    expect(out.hasRxImage).toBe(true);
    expect(out.hasReceiptPhoto).toBe(true);
    expect(JSON.stringify(out).length).toBeLessThan(500);
  });
  it('رابط https لصورة خاصة يُحجب أيضًا (depths P2-2)', () => {
    // A directly-openable https receipt/proof URL in a list read
    // bypasses the private-image guard — slim it like base64 and
    // keep only the existence flag.
    const url =
      'https://example.supabase.co/storage/v1/object/public/photos/x.jpg';
    const out = slimHeavyFields(
      { proofImageUrl: url },
      { proofImageUrl: 'hasProofImage' },
    );
    expect(out.proofImageUrl).toBeNull();
    expect(out.hasProofImage).toBe(true);
  });
  it('الفارغ علمه false', () => {
    const out = slimHeavyFields({ cvData: null }, { cvData: 'hasCvFile' });
    expect(out.hasCvFile).toBe(false);
    expect(isHeavyDataUrl('data:image/png;base64,AAAA')).toBe(false);
  });
});

describe('slimProductForList — SVG الافتراضي خارج القائمة', () => {
  it('الصورة الافتراضية المولّدة تخرج بعلم', () => {
    const img = defaultProductImage({
      nameAr: 'فراخ مشوية',
      categorySlug: 'restaurants',
    });
    expect(img.length).toBeGreaterThan(512);
    const out = slimProductForList({ id: 'p1', imageUrl: img });
    expect(out.imageUrl).toBeNull();
    expect(out.imageIsDefault).toBe(true);
  });
  it('صورة صاحبها تبقى', () => {
    const out = slimProductForList({
      id: 'p2',
      imageUrl: 'https://cdn.example.com/a.jpg',
    });
    expect(out.imageUrl).toBe('https://cdn.example.com/a.jpg');
    expect(out.imageIsDefault).toBe(false);
  });
});
