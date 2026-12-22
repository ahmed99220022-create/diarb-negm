// ترميم لافتات صورة AI التاريخية المفقودة — DRY-RUN فقط (2026-12-22).
//
// الخلفية: قبل إصلاح fail-open (b9728260) كان خطأ DB أثناء إنشاء/
// استيراد/تعديل منتج بصورة AI معتمدة ينشر المنتج بـ
// imageAiGenerated=false، وتبديل الصورة لصورة AI كان يبقي اللافتة
// القديمة. إعادة حفظ نفس الرابط لا ترمّم اللافتة، فالمنتجات المتأثرة
// تاريخيًا تحتاج فحصًا منفصلًا. هذه الوحدة هي ذلك الفحص — قراءة
// وتصنيف وتقرير عددي فقط:
//
//   - صفر كتابة: لا DB ولا شبكة ولا منفّذ apply في هذه الوحدة
//     أصلًا (مثبّت باختبار يقرأ المصدر). التفعيل قرار أحمد/حسن
//     بعد رؤية أعداد dry-run حقيقية، ولم يُحسم هنا.
//   - مصدر الحقيقة الوحيد المعروف: صفوف ai_product_image_variants
//     بحالة approved وpublishedUrl مطابق. لا استدلال من اسم ملف
//     أو شكل رابط أو محتوى صورة — لافتة على صورة عادية تزوير،
//     وهو أسوأ من لافتة مفقودة لأنه يكذب على العميل بصوت المنصة.
//   - النتيجة حد أدنى (lower bound) لا جرد كامل: متغير انتهى
//     (expired) صُفّر publishedUrl في كنس الأيتام/الإلغاء، ومتغير
//     حُذف أو سبق الجدول، كلها أدلة ضائعة لا يراها الفحص. منتج
//     no_evidence ليس مثبتًا أنه صورة عادية.
//   - confirmed وحدها قابلة نظريًا لترميم لاحق معتمد؛ probable
//     وunresolvable قائمة مراجعة بشرية، لا تُلمس آليًا أبدًا.

export type AiFlagRepairClass =
  | 'confirmed' // دليل معتمد مطابق تمامًا لنفس النشاط — لافتة مفقودة مؤكدة
  | 'probable' // دليل قوي لكن فيه تعارض/تطبيع — مراجعة بشرية
  | 'unresolvable' // دليل موجود لكنه لا يحسم مصدر الصورة الحالية
  | 'no_evidence' // لا دليل مصدر إطلاقًا — ليس إثبات أنها عادية
  | 'not_candidate'; // اللافتة موجودة أو لا صورة أصلًا

export interface AiFlagProductRow {
  id: string;
  vendorId: string;
  imageUrl: string | null | undefined;
  /** null تاريخي يُعامل كـfalse (العمود default false). */
  imageAiGenerated: boolean | null | undefined;
}

export interface AiFlagVariantRow {
  id: string;
  vendorId: string;
  productId: string | null | undefined;
  state: string;
  publishedUrl: string | null | undefined;
}

export interface AiFlagFinding {
  productId: string;
  vendorId: string;
  classification: AiFlagRepairClass;
  reasons: string[];
  variantIds: string[];
}

export interface AiFlagDryRunReport {
  mode: 'dry-run';
  /** دائمًا صفر: هذه الوحدة لا تكتب، والتقرير يصرّح بذلك. */
  writes: 0;
  totalProducts: number;
  /** confirmed + probable + unresolvable. */
  candidates: number;
  counts: Record<AiFlagRepairClass, number>;
  /** المرشحون فقط، مرتبون حتميًا (تصنيف ثم productId). */
  findings: AiFlagFinding[];
  /** دفعات confirmed فقط، بحد أقصى batchSize لكل دفعة. */
  confirmedBatches: string[][];
  batchSize: number;
  /**
   * بصمة حتمية لمجموعة confirmed (id|vendorId مرتبة): إعادة
   * التشغيل على نفس البيانات تعطي نفس البصمة والدفعات، وأي
   * تغيّر في المجموعة يغيّرها — مفتاح idempotency لأي apply
   * لاحق معتمد حتى لا يُطبَّق نفس التقرير مرتين بصمت.
   */
  fingerprint: string;
}

export const AI_FLAG_REPAIR_DEFAULT_BATCH = 100;
export const AI_FLAG_REPAIR_MAX_BATCH = 500;
/** مفتاح قفل التزامن لأي apply لاحق (advisory xact lock). */
export const AI_FLAG_REPAIR_LOCK_KEY = 'ai-image-flag-repair';

const CLASS_ORDER: AiFlagRepairClass[] = [
  'confirmed',
  'probable',
  'unresolvable',
  'no_evidence',
  'not_candidate',
];

/** قصّ فقط — المطابقة المؤكدة حرفية بعد القص كما في مسار الكتابة. */
export function aiFlagExactUrl(url: string | null | undefined): string {
  return typeof url === 'string' ? url.trim() : '';
}

/**
 * تطبيع للمقارنة الاحتمالية فقط: قصّ، حذف query/fragment، حذف
 * شرطة أخيرة، حروف صغيرة كاملة. أي فرق يختفي هنا ولا يختفي في
 * المطابقة الحرفية = probable لا confirmed، لأن مسار التخزين
 * حساس لحالة الحروف وقد يكون كائنًا آخر. ترميز %XX المختلف لا
 * يُطبَّع عمدًا (اتجاه آمن: تفويت probable خير من لافتة مزوّرة).
 */
export function aiFlagNormalizedUrl(
  url: string | null | undefined,
): string {
  const trimmed = aiFlagExactUrl(url);
  if (!trimmed) return '';
  const noQuery = trimmed.split('?')[0].split('#')[0];
  return noQuery.replace(/\/+$/, '').toLowerCase();
}

interface Evidence {
  variant: AiFlagVariantRow;
  exact: boolean;
  normalized: boolean;
  linked: boolean;
}

function evidenceFor(
  product: AiFlagProductRow,
  variants: AiFlagVariantRow[],
): Evidence[] {
  const exact = aiFlagExactUrl(product.imageUrl);
  const normalized = aiFlagNormalizedUrl(product.imageUrl);
  const out: Evidence[] = [];
  for (const variant of variants) {
    const vExact = aiFlagExactUrl(variant.publishedUrl);
    const isExact = exact !== '' && vExact === exact;
    const isNormalized =
      normalized !== '' &&
      aiFlagNormalizedUrl(variant.publishedUrl) === normalized;
    const linked = variant.productId === product.id;
    if (isExact || isNormalized || linked) {
      out.push({ variant, exact: isExact, normalized: isNormalized, linked });
    }
  }
  return out;
}

/**
 * تصنيف منتج واحد. الترتيب مقصود ومتحفظ: أي تعارض عبر الأنشطة
 * ينزّل confirmed إلى probable، وprobable تتقدم على
 * unresolvable، ولا شيء يصعد بلا دليل approved مطابق حرفيًا.
 */
export function classifyAiFlagProduct(
  product: AiFlagProductRow,
  variants: AiFlagVariantRow[],
): AiFlagFinding {
  const base = { productId: product.id, vendorId: product.vendorId };
  if (product.imageAiGenerated === true) {
    // لافتة موجودة: خارج النطاق. احتمال أنها مزوّرة تاريخيًا
    // فحص منفصل، ولا تُنزع لافتة آليًا أبدًا.
    return {
      ...base,
      classification: 'not_candidate',
      reasons: ['flag_already_true'],
      variantIds: [],
    };
  }
  if (aiFlagExactUrl(product.imageUrl) === '') {
    return {
      ...base,
      classification: 'not_candidate',
      reasons: ['no_image_url'],
      variantIds: [],
    };
  }
  const ev = evidenceFor(product, variants);
  const ids = (list: Evidence[]) =>
    list.map((e) => e.variant.id).sort();
  const sameVendor = (e: Evidence) => e.variant.vendorId === product.vendorId;

  const confirmedEv = ev.filter(
    (e) =>
      e.exact &&
      e.variant.state === 'approved' &&
      sameVendor(e) &&
      (e.variant.productId == null || e.variant.productId === product.id),
  );
  const crossVendorApproved = ev.filter(
    (e) => e.exact && e.variant.state === 'approved' && !sameVendor(e),
  );
  if (confirmedEv.length > 0 && crossVendorApproved.length === 0) {
    return {
      ...base,
      classification: 'confirmed',
      reasons: ['approved_variant_exact_url_same_vendor'],
      variantIds: ids(confirmedEv),
    };
  }

  const probable: { e: Evidence; reason: string }[] = [];
  for (const e of ev) {
    if (e.exact && e.variant.state === 'approved' && !sameVendor(e)) {
      // نفس الرابط معتمد لنشاط آخر: المحتوى غالبًا AI لكن سجل
      // الملكية متعارض (نسخ عبر الأنشطة/إعادة استخدام مسار).
      probable.push({ e, reason: 'approved_exact_url_other_vendor' });
    } else if (
      e.exact &&
      e.variant.state === 'approved' &&
      e.variant.productId != null &&
      e.variant.productId !== product.id
    ) {
      // معتمد لمنتج آخر في نفس النشاط: نسخ منتج مشروع غالبًا،
      // لكن الربط الرسمي لغيره — بشر يحسم.
      probable.push({ e, reason: 'approved_exact_url_other_product' });
    } else if (e.exact && e.variant.state === 'expired') {
      // منتهٍ وبقي publishedUrl: كان معتمدًا ثم انتهى/أُلغي دون
      // تصفير الرابط (الكنس يصفّره عادة) — مصدر قوي، دورة حياة
      // منتهية، لا ترميم آلي.
      probable.push({ e, reason: 'expired_variant_exact_url_retained' });
    } else if (
      !e.exact &&
      e.normalized &&
      e.variant.state === 'approved' &&
      sameVendor(e)
    ) {
      probable.push({ e, reason: 'approved_url_normalized_match_only' });
    }
  }
  if (probable.length > 0) {
    return {
      ...base,
      classification: 'probable',
      reasons: [...new Set(probable.map((p) => p.reason))].sort(),
      variantIds: ids(probable.map((p) => p.e)),
    };
  }

  const unresolvable: { e: Evidence; reason: string }[] = [];
  for (const e of ev) {
    if (
      e.exact &&
      ['preview', 'generating', 'failed', 'rejected'].includes(
        e.variant.state,
      )
    ) {
      // publishedUrl يُكتب عند الموافقة فقط، فوجوده على حالة غير
      // معتمدة سجل غير متسق لا يثبت نشرًا ولا مصدرًا.
      unresolvable.push({ e, reason: 'exact_url_non_approved_state' });
    } else if (
      e.linked &&
      !e.exact &&
      (e.variant.state === 'approved' || e.variant.state === 'expired')
    ) {
      // متغير معتمد لهذا المنتج لكن رابطه مختلف/مصفّر: الصورة
      // الحالية قد تكون بديلًا عاديًا لاحقًا ولافتتها false صحيحة.
      // الترميم هنا هو خطر التزوير بعينه — لا يُحسم آليًا.
      unresolvable.push({
        e,
        reason: 'linked_variant_published_url_differs_or_null',
      });
    }
  }
  if (unresolvable.length > 0) {
    return {
      ...base,
      classification: 'unresolvable',
      reasons: [...new Set(unresolvable.map((p) => p.reason))].sort(),
      variantIds: ids(unresolvable.map((p) => p.e)),
    };
  }

  // لا دليل: يشمل صورة عادية فعلًا، وصورة AI ضاع دليلها
  // (انتهاء صفّر الرابط/حذف/ما قبل الجدول). حد أدنى فقط.
  return {
    ...base,
    classification: 'no_evidence',
    reasons: ['no_provenance_evidence'],
    variantIds: [],
  };
}

function clampBatchSize(raw: number | undefined): number {
  if (raw == null || !Number.isInteger(raw) || raw <= 0) {
    return AI_FLAG_REPAIR_DEFAULT_BATCH;
  }
  return Math.min(raw, AI_FLAG_REPAIR_MAX_BATCH);
}

/** FNV-1a حتمية — بصمة تقرير لا سرّ، فلا حاجة لتجزئة تشفيرية. */
function fingerprintOf(confirmed: AiFlagFinding[]): string {
  const text = confirmed
    .map((f) => `${f.productId}|${f.vendorId}`)
    .sort()
    .join('\n');
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `aiflag-${hash.toString(16).padStart(8, '0')}-${confirmed.length}`;
}

/**
 * تقرير dry-run كامل من صفوف مقروءة سلفًا. نقي وحتمي: نفس
 * المدخلات = نفس التقرير والبصمة والدفعات، وصفر كتابة دائمًا.
 * بعد ترميم افتراضي للـconfirmed تصبح not_candidate، فإعادة
 * التشغيل تعطي confirmed=0 — idempotency بالمحمول نفسه.
 */
export function buildAiFlagRepairDryRunReport(
  products: AiFlagProductRow[],
  variants: AiFlagVariantRow[],
  opts: { batchSize?: number } = {},
): AiFlagDryRunReport {
  const batchSize = clampBatchSize(opts.batchSize);
  const counts: Record<AiFlagRepairClass, number> = {
    confirmed: 0,
    probable: 0,
    unresolvable: 0,
    no_evidence: 0,
    not_candidate: 0,
  };
  const findings: AiFlagFinding[] = [];
  for (const product of products) {
    const finding = classifyAiFlagProduct(product, variants);
    counts[finding.classification]++;
    if (
      finding.classification === 'confirmed' ||
      finding.classification === 'probable' ||
      finding.classification === 'unresolvable'
    ) {
      findings.push(finding);
    }
  }
  findings.sort(
    (a, b) =>
      CLASS_ORDER.indexOf(a.classification) -
        CLASS_ORDER.indexOf(b.classification) ||
      a.productId.localeCompare(b.productId),
  );
  const confirmed = findings.filter((f) => f.classification === 'confirmed');
  const confirmedBatches: string[][] = [];
  for (let i = 0; i < confirmed.length; i += batchSize) {
    confirmedBatches.push(
      confirmed.slice(i, i + batchSize).map((f) => f.productId),
    );
  }
  return {
    mode: 'dry-run',
    writes: 0,
    totalProducts: products.length,
    candidates: counts.confirmed + counts.probable + counts.unresolvable,
    counts,
    findings,
    confirmedBatches,
    batchSize,
    fingerprint: fingerprintOf(confirmed),
  };
}

export interface AiFlagRepairApplyPlan {
  /** خطة فقط — لا منفّذ في هذه الوحدة ولا تفعيل ضمني. */
  execution: 'plan_only_no_executor';
  fingerprint: string;
  lockKey: string;
  batchSize: number;
  /** دفعات confirmed وحدها، بنفس ترتيب التقرير. */
  batches: string[][];
  /** probable + unresolvable: مراجعة بشرية، لا تدخل أي دفعة. */
  manualReviewProductIds: string[];
  guards: string[];
}

/**
 * تصميم apply لاحق — يُبنى فقط بموافقة صريحة مُمرَّرة، ويرجع
 * خطة لا تنفيذًا. المنفّذ نفسه غير موجود عمدًا حتى يحسم
 * أحمد/حسن التفعيل بعد أعداد dry-run حقيقية. الحراس التي يجب
 * أن يفرضها أي منفّذ مستقبلي مذكورة في guards ومفصّلة في
 * تقرير 2026-12-22 (قفل تزامن، CAS على الرابط واللافتة، إعادة
 * تحقق الدليل داخل نفس المعاملة، سقف دفعات، تدقيق، تراجع).
 */
export function planAiFlagRepairApply(
  report: AiFlagDryRunReport,
  opts: { approvedByOwner: boolean },
): AiFlagRepairApplyPlan {
  if (!opts.approvedByOwner) {
    throw new Error(
      'ترميم لافتات AI التاريخية غير معتمد: dry-run فقط حتى قرار صريح من المالك بعد مراجعة حسن.',
    );
  }
  return {
    execution: 'plan_only_no_executor',
    fingerprint: report.fingerprint,
    lockKey: AI_FLAG_REPAIR_LOCK_KEY,
    batchSize: report.batchSize,
    batches: report.confirmedBatches.map((b) => [...b]),
    manualReviewProductIds: report.findings
      .filter((f) => f.classification !== 'confirmed')
      .map((f) => f.productId),
    guards: [
      'confirmed_only_never_probable_or_unresolvable',
      'advisory_xact_lock_single_flight',
      'per_batch_transaction_with_cas_on_flag_and_exact_image_url',
      'reverify_approved_evidence_inside_same_transaction',
      'affected_count_must_equal_batch_size_or_rollback',
      'batch_cap_and_statement_and_lock_timeouts',
      'audit_row_per_batch_with_dryrun_fingerprint',
      'idempotent_rerun_confirmed_becomes_zero',
      'owner_only_never_on_boot_or_sweep',
    ],
  };
}

/**
 * استعلام dry-run للقراءة فقط يطابق classifyAiFlagProduct
 * تصنيفًا بتصنيف، ليُشغَّل داخل معاملة READ ONLY على نسخة
 * synthetic/مرآة قراءة — لا على إنتاج بلا قرار. SELECT واحدة:
 * لا كتابة ولا قفل صفوف. الأعمدة camelCase كما في الكيانات.
 */
export const AI_FLAG_REPAIR_DRYRUN_SQL = `
WITH p AS (
  SELECT id, "vendorId" AS vendor_id,
         btrim(coalesce("imageUrl", '')) AS url,
         ("imageAiGenerated" IS TRUE) AS flag_true
    FROM products
),
ev AS (
  SELECT p.id AS pid,
         bool_or(v.id IS NOT NULL AND btrim(coalesce(v."publishedUrl", '')) = p.url
                 AND p.url <> '' AND v.state = 'approved'
                 AND v."vendorId" = p.vendor_id
                 AND (v."productId" IS NULL OR v."productId" = p.id)) AS conf_ev,
         bool_or(v.id IS NOT NULL AND btrim(coalesce(v."publishedUrl", '')) = p.url
                 AND p.url <> '' AND v.state = 'approved'
                 AND v."vendorId" <> p.vendor_id) AS cross_vendor_ev,
         bool_or(v.id IS NOT NULL AND p.url <> '' AND (
                   (btrim(coalesce(v."publishedUrl", '')) = p.url
                    AND v.state = 'approved'
                    AND (v."vendorId" <> p.vendor_id
                         OR (v."productId" IS NOT NULL
                             AND v."productId" <> p.id)))
                   OR (btrim(coalesce(v."publishedUrl", '')) = p.url
                       AND v.state = 'expired')
                   OR (btrim(coalesce(v."publishedUrl", '')) <> p.url
                       AND rtrim(lower(split_part(split_part(
                             btrim(coalesce(v."publishedUrl", '')), '?', 1),
                             '#', 1)), '/')
                           = rtrim(lower(split_part(split_part(
                               p.url, '?', 1), '#', 1)), '/')
                       AND rtrim(lower(split_part(split_part(
                             p.url, '?', 1), '#', 1)), '/') <> ''
                       AND v.state = 'approved'
                       AND v."vendorId" = p.vendor_id)
                 )) AS prob_ev,
         bool_or(v.id IS NOT NULL AND p.url <> '' AND (
                   (btrim(coalesce(v."publishedUrl", '')) = p.url
                    AND v.state IN ('preview', 'generating', 'failed',
                                    'rejected'))
                   OR (v."productId" = p.id
                       AND btrim(coalesce(v."publishedUrl", '')) <> p.url
                       AND v.state IN ('approved', 'expired'))
                 )) AS unres_ev
    FROM p
    LEFT JOIN ai_product_image_variants v
      ON (p.url <> '' AND (
            btrim(coalesce(v."publishedUrl", '')) = p.url
            OR rtrim(lower(split_part(split_part(
                 btrim(coalesce(v."publishedUrl", '')), '?', 1), '#', 1)), '/')
               = rtrim(lower(split_part(split_part(p.url, '?', 1), '#', 1)),
                       '/')
            AND rtrim(lower(split_part(split_part(p.url, '?', 1), '#', 1)),
                      '/') <> ''))
         OR v."productId" = p.id
   GROUP BY p.id
)
SELECT p.id AS product_id, p.vendor_id,
       CASE
         WHEN p.flag_true OR p.url = '' THEN 'not_candidate'
         WHEN coalesce(ev.conf_ev, false)
              AND NOT coalesce(ev.cross_vendor_ev, false) THEN 'confirmed'
         WHEN coalesce(ev.prob_ev, false) THEN 'probable'
         WHEN coalesce(ev.unres_ev, false) THEN 'unresolvable'
         ELSE 'no_evidence'
       END AS classification
  FROM p JOIN ev ON ev.pid = p.id
 ORDER BY classification, p.id
`.trim();
