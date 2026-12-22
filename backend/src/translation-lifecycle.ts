// دورة حياة ترجمة المحتوى (قرار حسن وسيد المشترك 2026-12-17):
// كل ترجمة لها حالة صريحة لا تُخفى أبدًا:
//   pending   — جارية/لسه متولدتش، لا تُعرض كمكتملة.
//   completed — موجودة وصالحة لنسخة النص الأصلي الحالية.
//   failed    — المحاولة فشلت، والفشل ظاهر بسببُه ووقته.
//   stale     — النص الأصلي اتغير والترجمة مبنية على نسخة أقدم.
// مع كل ترجمة يُحفظ: النص الأصلي حرفيًا زي ما صاحبه دخله، لغة
// المصدر والهدف، نسخة الأصل (بصمة SHA-256 للنص الحرفي) اللي
// اتبنت عليها الترجمة، وقت وحالة المحاولة وسبب الفشل إن وجد،
// وهل التعديل يدوي من صاحب المحتوى المخول (يراجع ويعدل دايمًا
// من مسارات تعديل المحتوى القائمة، وتعديله لا يُمسح تلقائيًا).
//
// سياسة العرض قرار الباشمهندس أحمد 2026-12-17: «اعرض الأصل مع
// توضيح لغته» — الافتراضي 'original': عند pending/failed/stale
// أو غياب الترجمة يُعرض النص الأصلي مع لافتة واضحة بلغته.
// ومع توجيهه «مش عاوزين فشل ف الترجمة» فعرض الأصل شبكة أمان
// أخيرة بس: سلسلة الترجمة المحلية (قاموس + نقل حرفي + إعادة
// محاولة) بتطلع ترجمة لأي نص، وfailed عمليًا صفر. لا مزود
// مدفوع: المترجم هو قاموس content-i18n المحلي.
import { createHash } from 'crypto';
import {
  CONTENT_I18N_DICT_VERSION,
  CONTENT_I18N_PAIRS,
  assessTranslationQuality,
  detectContentLang,
  ensureLocalTranslation,
  translateArToEn,
  translateEnToAr,
} from './content-i18n';

/** Scalar text: strings/numbers/booleans stringify, objects never
 *  become '[object Object]' (quality batch 12). */
function scalarText(v: unknown): string {
  return typeof v === 'string' ||
    typeof v === 'number' ||
    typeof v === 'boolean' ||
    typeof v === 'bigint'
    ? String(v)
    : '';
}

export type TranslationStatus = 'pending' | 'completed' | 'failed' | 'stale';
export type TranslationLang = 'ar' | 'en';

export interface TranslationRecord {
  entityTable: string;
  entityId: string | null;
  field: string;
  /** خاصية المصدر على الكيان (للمطابقة مع الصف الحالي في DB). */
  sourceField?: string;
  sourceText: string;
  sourceLang: TranslationLang;
  targetLang: TranslationLang;
  translatedText: string | null;
  /** بصمة نسخة النص الأصلي اللي اتبنت عليها الترجمة. */
  sourceVersion: string;
  status: TranslationStatus;
  /** يدوي = صاحب المحتوى كتب/عدّل الترجمة بنفسه. */
  manual: boolean;
  attemptAt: Date;
  failureReason: string | null;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  /** P2-5: نسخة القاموس اللي اتبنت عليها الترجمة المولدة. */
  dictVersion?: string | null;
  /** Stage6 proof: the target text itself was edited in this save
   *  (not merely regenerated): it differs from the old twin AND
   *  the regenerated source carries target-script tokens from it
   *  (applyContentI18n back-generates the source from a manual
   *  target edit, which also makes manual detection see a
   *  round-trip-stable generated text). Lets the subscriber tell
   *  a new manual edit apart from a price-only/generated save
   *  when replacing a preserved stale manual twin. */
  targetEdited?: boolean;
}

export function sourceVersionOf(sourceText: string): string {
  return createHash('sha256')
    .update(String(sourceText ?? ''), 'utf8')
    .digest('hex');
}

function base(
  partial: Partial<TranslationRecord> &
    Pick<
      TranslationRecord,
      'entityTable' | 'field' | 'sourceText' | 'sourceLang' | 'targetLang'
    >,
): TranslationRecord {
  return {
    entityId: null,
    translatedText: null,
    status: 'pending',
    manual: false,
    attemptAt: new Date(),
    failureReason: null,
    reviewedBy: null,
    reviewedAt: null,
    dictVersion: CONTENT_I18N_DICT_VERSION,
    ...partial,
    sourceVersion: sourceVersionOf(partial.sourceText),
  };
}

/** بداية محاولة: pending صريحة، لا تُعرض كمكتملة أبدًا. */
export function beginTranslation(
  p: Parameters<typeof base>[0],
): TranslationRecord {
  return base({ ...p, status: 'pending', translatedText: null });
}

export function completeTranslation(
  rec: TranslationRecord,
  translatedText: string,
  at = new Date(),
): TranslationRecord {
  const text = String(translatedText ?? '').trim();
  if (!text && rec.sourceText.trim()) {
    return failTranslation(rec, 'empty_translation_result', at);
  }
  // P1-1: ناتج غير فارغ لا يعني مكتملًا؛ نقل صوتي غالب أو
  // لغة خاطئة = failed صريحة والعرض أصل+لافتة.
  if (
    text &&
    rec.sourceText.trim() &&
    detectContentLang(rec.sourceText) !== rec.targetLang &&
    !rec.manual &&
    !assessTranslationQuality(rec.sourceText, rec.targetLang).complete
  ) {
    return failTranslation(
      { ...rec, translatedText: null },
      'incomplete_translation_unknown_words',
      at,
    );
  }
  if (
    text &&
    detectContentLang(text) !== 'none' &&
    detectContentLang(text) !== rec.targetLang &&
    text !== rec.sourceText.trim()
  ) {
    return failTranslation(
      { ...rec, translatedText: null },
      'translation_wrong_language',
      at,
    );
  }
  return {
    ...rec,
    status: 'completed',
    translatedText: text || null,
    attemptAt: at,
    failureReason: null,
    sourceVersion: sourceVersionOf(rec.sourceText),
  };
}

/** الفشل لا يُخفى: الحالة والسبب والوقت محفوظين ومعروضين لصاحبه. */
export function failTranslation(
  rec: TranslationRecord,
  reason: string,
  at = new Date(),
): TranslationRecord {
  return {
    ...rec,
    status: 'failed',
    attemptAt: at,
    failureReason: String(reason || 'translation_failed').slice(0, 500),
  };
}

/** تعديل الأصل بعد بناء الترجمة => stale (الترجمة لنسخة أقدم). */
export function markStaleIfSourceChanged(
  rec: TranslationRecord,
  currentSourceText: string,
): TranslationRecord {
  if (sourceVersionOf(currentSourceText) === rec.sourceVersion) return rec;
  if (rec.status === 'pending') {
    return {
      ...rec,
      sourceText: currentSourceText,
      sourceVersion: sourceVersionOf(currentSourceText),
    };
  }
  return { ...rec, status: 'stale' };
}

/** صاحب المحتوى المخول يراجع ويعدل: تعديله يدوي ومكتمل لنسخة
 *  الأصل الحالية، ولا يُمسح تلقائيًا بعد كده. غير المخول يُرفض. */
export function applyOwnerTranslationEdit(
  rec: TranslationRecord,
  editorId: string,
  ownerId: string,
  newText: string,
  currentSourceText: string,
  at = new Date(),
): TranslationRecord {
  if (!editorId || editorId !== ownerId) {
    throw new Error('translation_edit_forbidden');
  }
  const text = String(newText ?? '').trim();
  if (!text) throw new Error('translation_edit_empty');
  return {
    ...rec,
    sourceText: currentSourceText,
    sourceVersion: sourceVersionOf(currentSourceText),
    translatedText: text,
    status: 'completed',
    manual: true,
    attemptAt: at,
    failureReason: null,
    reviewedBy: editorId,
    reviewedAt: at,
  };
}

/** محاولة توليد محلية كاملة: pending -> completed | failed. */
export function attemptLocalTranslation(
  p: Parameters<typeof base>[0],
  at = new Date(),
): TranslationRecord {
  const rec = beginTranslation(p);
  // إعادة محاولة تلقائية بسلسلة ensureLocalTranslation: قاموس،
  // نقل حرفي/إبقاء أصل، أصل حرفيًا أخيرًا — أي نص غير فاضي
  // يطلع له ترجمة، وfailed للمستحيل بس (مصدر فاضي).
  try {
    if (!assessTranslationQuality(p.sourceText, p.targetLang).complete) {
      return failTranslation(rec, 'incomplete_translation_unknown_words', at);
    }
    const out = ensureLocalTranslation(p.sourceText, p.targetLang);
    return completeTranslation(rec, out, at);
  } catch (e) {
    try {
      return completeTranslation(rec, p.sourceText, at);
    } catch {
      return failTranslation(
        rec,
        e instanceof Error ? e.message : 'translation_failed',
        at,
      );
    }
  }
}

export type TranslationDisplayPolicy = 'current' | 'original' | 'hide';

export function resolveDisplayPolicy(
  env: NodeJS.ProcessEnv = process.env,
): TranslationDisplayPolicy {
  const v = String(env.TRANSLATION_DISPLAY_POLICY ?? '')
    .trim()
    .toLowerCase();
  // افتراضي الباشمهندس أحمد: الأصل مع توضيح لغته. ضبط صريح بس
  // يقدر يغيره، وأي قيمة غلط ترجع للافتراضي مش لسلوك قديم.
  return v === 'current' || v === 'hide' ? v : 'original';
}

/**
 * ما يُعرض للمشاهد حسب السياسة المضبوطة. الافتراضي 'original'
 * (قرار الباشمهندس أحمد): pending/failed/stale/غايبة => النص
 * الأصلي مع لافتة واضحة بلغته بلغة المشاهد (label)، والحالة
 * الحقيقية راجعة دايمًا — لا تتنكر في صورة completed.
 */
export function originalLanguageLabel(
  sourceLang: TranslationLang,
  viewerLang: TranslationLang,
): string {
  if (sourceLang === 'ar') {
    return viewerLang === 'en' ? '(Original in Arabic)' : '(الأصل بالعربية)';
  }
  return viewerLang === 'en' ? '(Original in English)' : '(الأصل بالإنجليزية)';
}

export function resolveTranslationDisplay(
  rec: TranslationRecord,
  policy: TranslationDisplayPolicy = resolveDisplayPolicy(),
): {
  text: string;
  status: TranslationStatus;
  shownAs: 'translation' | 'original' | 'hidden';
  label: string | null;
  sourceLang: TranslationLang;
  targetLang: TranslationLang;
} {
  const base = {
    status: rec.status,
    sourceLang: rec.sourceLang,
    targetLang: rec.targetLang,
  };
  if (rec.status === 'completed' && rec.translatedText) {
    return {
      ...base,
      text: rec.translatedText,
      shownAs: 'translation',
      label: null,
    };
  }
  if (policy === 'hide' && rec.status !== 'stale') {
    return { ...base, text: '', shownAs: 'hidden', label: null };
  }
  if (policy === 'current' && rec.translatedText) {
    return {
      ...base,
      text: rec.translatedText,
      shownAs: 'translation',
      label: null,
    };
  }
  return {
    ...base,
    text: rec.sourceText,
    shownAs: 'original',
    label: originalLanguageLabel(rec.sourceLang, rec.targetLang),
  };
}

/**
 * وصف حالات ترجمة كيان بعد applyContentI18n: لكل زوج حقول،
 * سجل لكل لغة هدف. ترجمة يدوية والأصل اتغير => stale. ترجمة
 * مولدة والأصل اتغير => أعيد توليدها في الحفظ فهي completed
 * لنسخة الأصل الحالية. مصدر بلا ترجمة => pending (أو failed لو
 * التوليد المحلي رجع فاضي لمصدر غير فاضي).
 */
export function describeContentTranslations(
  entityTable: string,
  entity: Record<string, unknown>,
  old?: Record<string, unknown> | null,
  at = new Date(),
): TranslationRecord[] {
  const out: TranslationRecord[] = [];
  const entityId = typeof entity.id === 'string' ? entity.id : null;
  for (const [primaryKey, enKey] of CONTENT_I18N_PAIRS) {
    const arKey = primaryKey.endsWith('Ar') ? primaryKey : `${primaryKey}Ar`;
    if (!(enKey in entity) && !(primaryKey in entity) && !(arKey in entity))
      continue;
    const arRaw = scalarText(entity[arKey] ?? entity[primaryKey]);
    const enRaw = scalarText(entity[enKey]);
    const ar = arRaw.trim();
    const en = enRaw.trim();
    const oldAr = old ? scalarText(old[arKey] ?? old[primaryKey]).trim() : '';
    const oldEn = old ? scalarText(old[enKey]).trim() : '';
    const sides: Array<{
      field: string;
      sourceField: string;
      source: string;
      sourceRaw: string;
      sourceLang: TranslationLang;
      targetLang: TranslationLang;
      translated: string;
      oldSource: string;
      oldTranslated: string;
    }> = [
      {
        field: enKey,
        sourceField: entity[arKey] != null ? arKey : primaryKey,
        source: ar,
        sourceRaw: arRaw,
        sourceLang: 'ar',
        targetLang: 'en',
        translated: en,
        oldSource: oldAr,
        oldTranslated: oldEn,
      },
      {
        field: arKey,
        sourceField: enKey,
        source: en,
        sourceRaw: enRaw,
        sourceLang: 'en',
        targetLang: 'ar',
        translated: ar,
        oldSource: oldEn,
        oldTranslated: oldAr,
      },
    ];
    for (const s of sides) {
      if (!s.source && !s.translated) continue;
      // الجهة اللي هي الأصل نفسه (نفس اللغة) مش ترجمة.
      if (
        s.source &&
        detectContentLang(s.source) === s.targetLang &&
        s.translated === s.source
      )
        continue;
      if (!s.source) continue;
      // يدوية = الترجمة الموجودة مش ناتج المولد للأصل الحالي:
      // صاحب المحتوى كتبها/عدلها بنفسه (عند الإنشاء أو في حفظ
      // التعديل نفسه أو ثابتة من قبل). قبل إصلاح 2026-12-17 كان
      // كشف اليدوي يشترط ثباتها من الصف القديم، فحفظ تعديل
      // المالك نفسه كان يُسجل manual=false (ثبت باختبار تكامل
      // على PG حقيقية: translation-lifecycle-integration).
      const generatedNow =
        s.targetLang === 'en'
          ? translateArToEn(s.source)
          : translateEnToAr(s.source);
      const generatedOld =
        s.targetLang === 'en'
          ? translateArToEn(s.oldSource)
          : translateEnToAr(s.oldSource);
      // مصدر غير قابل للترجمة (تنوين وحده مثلًا): المولد يرجع
      // فاضيًا وسلسلة الأمان ترجع الأصل أو نطقه الوهمي («An»).
      // ده ليس ترجمة مكتملة ولا تعديلًا يدويًا — failed صريحة
      // بسببها، والعرض يرجع للأصل مع لافتة لغته.
      const emptyResult =
        !!s.source &&
        !generatedNow.trim() &&
        (!s.translated ||
          s.translated === s.source ||
          s.translated ===
            ensureLocalTranslation(s.source, s.targetLang).trim());
      // P1-1/P1-3: مولدة ناقصة الجودة أو بلغة خاطئة ليست
      // completed؛ يدوية بلغة الهدف الصحيحة تفضل مكتملة.
      const quality = assessTranslationQuality(s.source, s.targetLang);
      const generatedIncomplete =
        !!s.translated && s.translated === generatedNow && !quality.complete;
      const wrongLanguage =
        !!s.translated &&
        detectContentLang(s.translated) !== 'none' &&
        detectContentLang(s.translated) !== s.targetLang &&
        s.translated !== s.source;
      const targetEdited =
        !!old &&
        s.translated !== s.oldTranslated &&
        s.translated
          .split(/[^\p{L}\p{N}]+/u)
          .filter((t) => t.length >= 3)
          .some((t) => s.source.includes(t));
      const manual =
        !emptyResult &&
        !generatedIncomplete &&
        !wrongLanguage &&
        !!s.translated &&
        (s.translated !== generatedNow || targetEdited) &&
        (!old ||
          s.translated !== s.oldTranslated ||
          s.translated !== generatedOld);
      let rec = base({
        entityTable,
        entityId,
        field: s.field,
        sourceField: s.sourceField,
        // Coverage TR-P1-5: sourceText is the owner's literal text
        // (spacing included), not a trimmed copy.
        sourceText: s.sourceRaw,
        sourceLang: s.sourceLang,
        targetLang: s.targetLang,
        translatedText: s.translated || null,
        manual,
        targetEdited,
        attemptAt: at,
      });
      if (emptyResult || generatedIncomplete || wrongLanguage) {
        rec = failTranslation(
          { ...rec, translatedText: null, manual: false },
          emptyResult
            ? 'empty_translation_result'
            : wrongLanguage
              ? 'translation_wrong_language'
              : 'incomplete_translation_unknown_words',
          at,
        );
      } else if (!s.translated) {
        // sourceField يفضل محفوظًا حتى في failed: حارس مطابقة
        // الصف الحالي في المشترك يحتاجه، وبدونه كانت حالة الفشل
        // لكيان بلا updatedAt تُرفض بصمت بدل ما تُسجل بسببها.
        const attempt = attemptLocalTranslation(
          {
            entityTable,
            entityId,
            field: s.field,
            sourceField: s.sourceField,
            sourceText: s.source,
            sourceLang: s.sourceLang,
            targetLang: s.targetLang,
          },
          at,
        );
        rec =
          attempt.status === 'failed' ? attempt : { ...rec, status: 'pending' };
      } else if (
        old &&
        s.source !== s.oldSource &&
        s.oldTranslated &&
        s.oldTranslated !== generatedOld &&
        s.oldTranslated !== s.translated &&
        detectContentLang(s.oldTranslated) === s.targetLang
      ) {
        // Notify8 P2-1: the source edit regenerated the twin and
        // would silently erase the owner's MANUAL translation.
        // Preserve it recoverably as a stale manual record (the
        // public twin is the fresh generation; the manual text
        // stays visible/restorable in translation status)
        // instead of overwriting it with a completed generation.
        rec = {
          ...rec,
          status: 'stale',
          manual: true,
          translatedText: s.oldTranslated,
          sourceVersion: sourceVersionOf(s.oldSource),
          failureReason: 'manual_translation_preserved_stale',
        };
      } else if (manual && old && s.source !== s.oldSource && !targetEdited) {
        // يدوية مبنية على نسخة أصل أقدم: stale ببصمة النسخة القديمة.
        rec = {
          ...rec,
          status: 'stale',
          sourceVersion: sourceVersionOf(s.oldSource),
        };
      } else if (
        old &&
        s.source !== s.oldSource &&
        s.translated &&
        s.translated === s.oldTranslated &&
        s.translated === generatedOld &&
        s.translated !== generatedNow
      ) {
        // Coverage TR-P1-1: generated twin left behind by a source
        // edit is STALE, never completed-as-current (both directions).
        rec = {
          ...rec,
          status: 'stale',
          manual: false,
          sourceVersion: sourceVersionOf(s.oldSource),
        };
      } else {
        rec = { ...rec, status: 'completed' };
      }
      out.push(rec);
    }
  }
  return out;
}
