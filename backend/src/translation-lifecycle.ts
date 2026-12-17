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
// سياسة العرض عند غياب/قدم الترجمة قرار الباشمهندس أحمد ولسه
// مجاش — فهي قابلة للضبط (TRANSLATION_DISPLAY_POLICY) والافتراضي
// 'current' يطابق سلوك اليوم حرفيًا لحد ما يقرر. لا مزود مدفوع:
// المترجم هو قاموس content-i18n المحلي.
import { createHash } from 'crypto';
import {
  CONTENT_I18N_PAIRS, detectContentLang,
  translateArToEn, translateEnToAr,
} from './content-i18n';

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
}

export function sourceVersionOf(sourceText: string): string {
  return createHash('sha256').update(String(sourceText ?? ''), 'utf8').digest('hex');
}

function base(
  partial: Partial<TranslationRecord> & Pick<TranslationRecord,
    'entityTable' | 'field' | 'sourceText' | 'sourceLang' | 'targetLang'>,
): TranslationRecord {
  return {
    entityId: null, translatedText: null, status: 'pending',
    manual: false, attemptAt: new Date(), failureReason: null,
    reviewedBy: null, reviewedAt: null,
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
  rec: TranslationRecord, translatedText: string, at = new Date(),
): TranslationRecord {
  const text = String(translatedText ?? '').trim();
  if (!text && rec.sourceText.trim()) {
    return failTranslation(rec, 'empty_translation_result', at);
  }
  return {
    ...rec, status: 'completed', translatedText: text || null,
    attemptAt: at, failureReason: null,
    sourceVersion: sourceVersionOf(rec.sourceText),
  };
}

/** الفشل لا يُخفى: الحالة والسبب والوقت محفوظين ومعروضين لصاحبه. */
export function failTranslation(
  rec: TranslationRecord, reason: string, at = new Date(),
): TranslationRecord {
  return {
    ...rec, status: 'failed', attemptAt: at,
    failureReason: String(reason || 'translation_failed').slice(0, 500),
  };
}

/** تعديل الأصل بعد بناء الترجمة => stale (الترجمة لنسخة أقدم). */
export function markStaleIfSourceChanged(
  rec: TranslationRecord, currentSourceText: string,
): TranslationRecord {
  if (sourceVersionOf(currentSourceText) === rec.sourceVersion) return rec;
  if (rec.status === 'pending') {
    return { ...rec, sourceText: currentSourceText, sourceVersion: sourceVersionOf(currentSourceText) };
  }
  return { ...rec, status: 'stale' };
}

/** صاحب المحتوى المخول يراجع ويعدل: تعديله يدوي ومكتمل لنسخة
 *  الأصل الحالية، ولا يُمسح تلقائيًا بعد كده. غير المخول يُرفض. */
export function applyOwnerTranslationEdit(
  rec: TranslationRecord, editorId: string, ownerId: string,
  newText: string, currentSourceText: string, at = new Date(),
): TranslationRecord {
  if (!editorId || editorId !== ownerId) {
    throw new Error('translation_edit_forbidden');
  }
  const text = String(newText ?? '').trim();
  if (!text) throw new Error('translation_edit_empty');
  return {
    ...rec, sourceText: currentSourceText,
    sourceVersion: sourceVersionOf(currentSourceText),
    translatedText: text, status: 'completed', manual: true,
    attemptAt: at, failureReason: null,
    reviewedBy: editorId, reviewedAt: at,
  };
}

/** محاولة توليد محلية كاملة: pending -> completed | failed. */
export function attemptLocalTranslation(
  p: Parameters<typeof base>[0], at = new Date(),
): TranslationRecord {
  const rec = beginTranslation(p);
  try {
    const out = p.targetLang === 'en'
      ? translateArToEn(p.sourceText) : translateEnToAr(p.sourceText);
    return completeTranslation(rec, out, at);
  } catch (e) {
    return failTranslation(rec, e instanceof Error ? e.message : 'translation_failed', at);
  }
}

export type TranslationDisplayPolicy = 'current' | 'original' | 'hide';

export function resolveDisplayPolicy(
  env: NodeJS.ProcessEnv = process.env,
): TranslationDisplayPolicy {
  const v = String(env.TRANSLATION_DISPLAY_POLICY ?? '').trim().toLowerCase();
  return v === 'original' || v === 'hide' ? v : 'current';
}

/**
 * ما يُعرض للمشاهد حسب السياسة المضبوطة. الافتراضي 'current' =
 * سلوك اليوم: الترجمة المخزنة تُعرض إن وجدت وإلا الأصل، مع
 * إرجاع الحالة الحقيقية دايمًا (pending/failed/stale لا تتنكر
 * في صورة completed). تغيير السياسة قرار الباشمهندس أحمد.
 */
export function resolveTranslationDisplay(
  rec: TranslationRecord,
  policy: TranslationDisplayPolicy = resolveDisplayPolicy(),
): { text: string; status: TranslationStatus; shownAs: 'translation' | 'original' | 'hidden' } {
  if (rec.status === 'completed' && rec.translatedText) {
    return { text: rec.translatedText, status: rec.status, shownAs: 'translation' };
  }
  if (policy === 'hide' && rec.status !== 'stale') {
    return { text: '', status: rec.status, shownAs: 'hidden' };
  }
  if (policy === 'current' && rec.translatedText) {
    return { text: rec.translatedText, status: rec.status, shownAs: 'translation' };
  }
  return { text: rec.sourceText, status: rec.status, shownAs: 'original' };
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
    if (!(enKey in entity) && !(primaryKey in entity) && !(arKey in entity)) continue;
    const ar = String(entity[arKey] ?? entity[primaryKey] ?? '').trim();
    const en = String(entity[enKey] ?? '').trim();
    const oldAr = old ? String(old[arKey] ?? old[primaryKey] ?? '').trim() : '';
    const oldEn = old ? String(old[enKey] ?? '').trim() : '';
    const sides: Array<{
      field: string; sourceField: string; source: string;
      sourceLang: TranslationLang;
      targetLang: TranslationLang; translated: string;
      oldSource: string; oldTranslated: string;
    }> = [
      { field: enKey, sourceField: entity[arKey] != null ? arKey : primaryKey, source: ar, sourceLang: 'ar', targetLang: 'en', translated: en, oldSource: oldAr, oldTranslated: oldEn },
      { field: arKey, sourceField: enKey, source: en, sourceLang: 'en', targetLang: 'ar', translated: ar, oldSource: oldEn, oldTranslated: oldAr },
    ];
    for (const s of sides) {
      if (!s.source && !s.translated) continue;
      // الجهة اللي هي الأصل نفسه (نفس اللغة) مش ترجمة.
      if (s.source && detectContentLang(s.source) === s.targetLang
        && s.translated === s.source) continue;
      if (!s.source) continue;
      // يدوية = الترجمة الموجودة مش ناتج المولد للأصل الحالي:
      // صاحب المحتوى كتبها/عدلها بنفسه (عند الإنشاء أو في حفظ
      // التعديل نفسه أو ثابتة من قبل). قبل إصلاح 2026-12-17 كان
      // كشف اليدوي يشترط ثباتها من الصف القديم، فحفظ تعديل
      // المالك نفسه كان يُسجل manual=false (ثبت باختبار تكامل
      // على PG حقيقية: translation-lifecycle-integration).
      const generatedNow = s.targetLang === 'en'
        ? translateArToEn(s.source) : translateEnToAr(s.source);
      const generatedOld = s.targetLang === 'en'
        ? translateArToEn(s.oldSource) : translateEnToAr(s.oldSource);
      const manual = !!s.translated && s.translated !== generatedNow
        && (!old || s.translated !== s.oldTranslated
          || s.translated !== generatedOld);
      let rec = base({
        entityTable, entityId, field: s.field, sourceField: s.sourceField,
        sourceText: s.source,
        sourceLang: s.sourceLang, targetLang: s.targetLang,
        translatedText: s.translated || null, manual, attemptAt: at,
      });
      if (!s.translated) {
        // sourceField يفضل محفوظًا حتى في failed: حارس مطابقة
        // الصف الحالي في المشترك يحتاجه، وبدونه كانت حالة الفشل
        // لكيان بلا updatedAt تُرفض بصمت بدل ما تُسجل بسببها.
        const attempt = attemptLocalTranslation({
          entityTable, entityId, field: s.field, sourceField: s.sourceField,
          sourceText: s.source,
          sourceLang: s.sourceLang, targetLang: s.targetLang,
        }, at);
        rec = attempt.status === 'failed'
          ? attempt
          : { ...rec, status: 'pending' };
      } else if (manual && old && s.source !== s.oldSource) {
        // يدوية مبنية على نسخة أصل أقدم: stale ببصمة النسخة القديمة.
        rec = {
          ...rec, status: 'stale',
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
