// ترميم لافتات AI التاريخية — dry-run synthetic (2026-12-22).
// مجموعة synthetic كاملة التصنيفات: مؤكد/محتمل/غير قابل للحسم/
// بلا دليل/غير مرشح. صفر كتابة، حتمية، دفعات، وحراس apply لاحق
// غير مفعّل. بلا DB/HTTP هنا؛ مطابقة SQL على PG synthetic في
// تحقق Actions الخارجي المؤقت.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  AI_FLAG_REPAIR_DRYRUN_SQL,
  AI_FLAG_REPAIR_LOCK_KEY,
  AI_FLAG_REPAIR_MAX_BATCH,
  buildAiFlagRepairDryRunReport,
  classifyAiFlagProduct,
  planAiFlagRepairApply,
  type AiFlagProductRow,
  type AiFlagVariantRow,
} from './ai-image-flag-repair-dryrun';

const V1 = '11111111-1111-4111-8111-111111111111';
const V2 = '22222222-2222-4222-8222-222222222222';
const pid = (n: number) =>
  `44444444-4444-4444-8444-${String(n).padStart(12, '0')}`;
const vid = (n: number) =>
  `55555555-5555-4555-8555-${String(n).padStart(12, '0')}`;
const url = (n: number) => `https://cdn.example/product/ai-${n}.png`;

function product(
  n: number,
  over: Partial<AiFlagProductRow> = {},
): AiFlagProductRow {
  return {
    id: pid(n),
    vendorId: V1,
    imageUrl: url(n),
    imageAiGenerated: false,
    ...over,
  };
}
function variant(
  n: number,
  over: Partial<AiFlagVariantRow> = {},
): AiFlagVariantRow {
  return {
    id: vid(n),
    vendorId: V1,
    productId: pid(n),
    state: 'approved',
    publishedUrl: url(n),
    ...over,
  };
}

// 18 منتجًا synthetic — نفس المجموعة تُزرع في PG بالتحقق الخارجي.
const products: AiFlagProductRow[] = [
  product(1), // confirmed: معتمد مرتبط مطابق
  product(2, { imageUrl: `  ${url(2)}  ` }), // confirmed: قصّ + بلا ربط
  product(3), // probable: معتمد لنشاط آخر
  product(4), // probable: معتمد لمنتج آخر بنفس النشاط
  product(5), // probable: منتهٍ وبقي الرابط
  product(6, { imageUrl: 'HTTPS://CDN.EXAMPLE/product/ai-6.png/?v=9' }), // probable: تطبيع فقط
  product(7), // unresolvable: معاينة برابط منشور (غير متسق)
  product(8, { imageUrl: 'https://example.com/plain-8.jpg' }), // unresolvable: مرتبط معتمد رابطه مصفّر
  product(9, { imageUrl: 'https://example.com/plain-9.jpg' }), // unresolvable: مرتبط معتمد رابطه مختلف
  product(10, { imageUrl: 'https://example.com/plain-10.jpg' }), // no_evidence
  product(11, { imageAiGenerated: true }), // not_candidate: لافتة موجودة
  product(12, { imageUrl: null }), // not_candidate: بلا صورة
  product(13, { imageUrl: '   ' }), // not_candidate: رابط فارغ
  product(14), // confirmed رغم صف منتهٍ إضافي بنفس الرابط
  product(15), // probable: دليل مؤكد + تعارض عبر الأنشطة
  product(16, { imageUrl: 'https://example.com/plain-16.jpg' }), // no_evidence: معاينة مرتبطة فقط
  product(17), // unresolvable: مرفوض برابط منشور
  product(18, { imageAiGenerated: null }), // confirmed: لافتة null تاريخية
];
const variants: AiFlagVariantRow[] = [
  variant(1),
  variant(2, { productId: null }),
  variant(3, { vendorId: V2, productId: null }),
  variant(4, { productId: pid(99) }),
  variant(5, { state: 'expired' }),
  variant(6),
  variant(7, { state: 'preview' }),
  variant(8, { publishedUrl: null }),
  variant(9, { publishedUrl: url(90) }),
  variant(11),
  variant(14),
  variant(41, { productId: null, state: 'expired', publishedUrl: url(14) }),
  variant(15),
  variant(42, { vendorId: V2, productId: null, publishedUrl: url(15) }),
  variant(16, { state: 'preview', publishedUrl: null }),
  variant(17, { state: 'rejected' }),
  variant(18),
];

describe('ai-image-flag-repair dry-run (synthetic)', () => {
  it('يصنّف المجموعة كاملة بأعداد حتمية وصفر كتابة', () => {
    const report = buildAiFlagRepairDryRunReport(products, variants);
    expect(report.mode).toBe('dry-run');
    expect(report.writes).toBe(0);
    expect(report.totalProducts).toBe(18);
    expect(report.candidates).toBe(13);
    expect(report.counts).toEqual({
      confirmed: 4,
      probable: 5,
      unresolvable: 4,
      no_evidence: 2,
      not_candidate: 3,
    });
    const byId = new Map(report.findings.map((f) => [f.productId, f]));
    expect(byId.get(pid(1))?.classification).toBe('confirmed');
    expect(byId.get(pid(2))?.classification).toBe('confirmed');
    expect(byId.get(pid(14))?.classification).toBe('confirmed');
    expect(byId.get(pid(18))?.classification).toBe('confirmed');
    expect(byId.get(pid(15))?.classification).toBe('probable');
    expect(byId.get(pid(15))?.reasons).toContain(
      'approved_exact_url_other_vendor',
    );
    expect(byId.get(pid(8))?.reasons).toContain(
      'linked_variant_published_url_differs_or_null',
    );
    // غير المرشح وبلا دليل لا يظهران في قائمة المرشحين.
    expect(byId.has(pid(10))).toBe(false);
    expect(byId.has(pid(11))).toBe(false);
  });

  it('لا يزوّر لافتة: صورة عادية بعد متغير معتمد مختلف الرابط ليست confirmed', () => {
    const finding = classifyAiFlagProduct(products[8], variants);
    expect(finding.classification).toBe('unresolvable');
    const plain = classifyAiFlagProduct(products[9], variants);
    expect(plain.classification).toBe('no_evidence');
  });

  it('حتمي وidempotent: نفس البصمة، وبعد ترميم افتراضي confirmed=0', () => {
    const a = buildAiFlagRepairDryRunReport(products, variants);
    const b = buildAiFlagRepairDryRunReport(
      [...products].reverse(),
      [...variants].reverse(),
    );
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.counts).toEqual(a.counts);
    const confirmedIds = new Set(a.confirmedBatches.flat());
    const repaired = products.map((p) =>
      confirmedIds.has(p.id) ? { ...p, imageAiGenerated: true } : p,
    );
    const rerun = buildAiFlagRepairDryRunReport(repaired, variants);
    expect(rerun.counts.confirmed).toBe(0);
    expect(rerun.counts.probable).toBe(a.counts.probable);
    expect(rerun.counts.unresolvable).toBe(a.counts.unresolvable);
    expect(rerun.fingerprint).not.toBe(a.fingerprint);
  });

  it('حدود الدفعات: تقسيم confirmed فقط وسقف صلب وقيم غريبة للافتراضي', () => {
    const small = buildAiFlagRepairDryRunReport(products, variants, {
      batchSize: 2,
    });
    expect(small.confirmedBatches.map((b) => b.length)).toEqual([2, 2]);
    const huge = buildAiFlagRepairDryRunReport(products, variants, {
      batchSize: 100000,
    });
    expect(huge.batchSize).toBe(AI_FLAG_REPAIR_MAX_BATCH);
    for (const bad of [0, -5, 1.5, Number.NaN]) {
      expect(
        buildAiFlagRepairDryRunReport(products, variants, {
          batchSize: bad,
        }).batchSize,
      ).toBe(100);
    }
    const batched = small.confirmedBatches.flat();
    expect(batched).not.toContain(pid(3)); // probable لا تدخل دفعة
    expect(batched).not.toContain(pid(7)); // unresolvable لا تدخل دفعة
  });

  it('apply غير مفعّل: بلا موافقة يرفض، وبموافقة خطة فقط بلا منفّذ', () => {
    const report = buildAiFlagRepairDryRunReport(products, variants, {
      batchSize: 2,
    });
    expect(() =>
      planAiFlagRepairApply(report, { approvedByOwner: false }),
    ).toThrow(/dry-run فقط/);
    const plan = planAiFlagRepairApply(report, { approvedByOwner: true });
    expect(plan.execution).toBe('plan_only_no_executor');
    expect(plan.lockKey).toBe(AI_FLAG_REPAIR_LOCK_KEY);
    expect(plan.fingerprint).toBe(report.fingerprint);
    expect(plan.batches.flat()).toHaveLength(4);
    expect(plan.manualReviewProductIds).toHaveLength(9);
    expect(plan.guards).toContain(
      'confirmed_only_never_probable_or_unresolvable',
    );
    expect(plan.guards).toContain('advisory_xact_lock_single_flight');
  });

  it('المصدر بلا كتابة ولا DB: SELECT واحدة في SQL ولا عبارات تعديل', () => {
    const src = readFileSync(
      join(__dirname, 'ai-image-flag-repair-dryrun.ts'),
      'utf8',
    );
    expect(src).not.toMatch(/\bUPDATE\s+\w+\s+SET\b/i);
    expect(src).not.toMatch(/\bINSERT\s+INTO\b/i);
    expect(src).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(src).not.toMatch(/from 'typeorm'|DataSource|Repository</);
    expect(AI_FLAG_REPAIR_DRYRUN_SQL.startsWith('WITH')).toBe(true);
    expect(AI_FLAG_REPAIR_DRYRUN_SQL).not.toMatch(
      /\b(UPDATE|INSERT|DELETE|DROP|ALTER|CREATE)\b/i,
    );
  });
});
