// مشترك TypeORM: ترجمة المحتوى على كل مسار حفظ (أحمد 2026-12-15)
// — إنشاء/تعديل/استيراد Excel/نسخ/زرع، لأي كيان عنده زوج حقول
// (عربي، إنجليزي) في content-i18n.ts. كده مفيش مسار كتابة ينسى
// الترجمة، والأصل يفضل محفوظًا والتعديل اليدوي لا يُمسح.
// دورة الحياة (حسن وسيد 2026-12-17): بعد الحفظ تُكتب حالة كل
// ترجمة (pending/completed/failed/stale) في content_translations
// مع الأصل حرفيًا ونسخته ووقت المحاولة وسبب الفشل — الفشل في
// كتابة الحالة نفسها يُسجل بصوت عالٍ ولا يُخفى، لكنه لا يكسر
// حفظ المحتوى نفسه (الجدول قد لا يكون هُجّر بعد في بيئة قديمة).
import {
  EntitySubscriberInterface, EventSubscriber,
  InsertEvent, UpdateEvent,
} from 'typeorm';
import { applyContentI18n } from './content-i18n';
import { redactLogString } from './observability';
import { describeContentTranslations } from './translation-lifecycle';

@EventSubscriber()
export class ContentI18nSubscriber implements EntitySubscriberInterface {
  beforeInsert(event: InsertEvent<Record<string, unknown>>): void {
    if (event.entity) applyContentI18n(event.entity);
  }

  beforeUpdate(event: UpdateEvent<Record<string, unknown>>): void {
    if (event.entity) {
      applyContentI18n(
        event.entity,
        (event.databaseEntity ?? null) as Record<string, unknown> | null,
      );
    }
  }

  async afterInsert(event: InsertEvent<Record<string, unknown>>): Promise<void> {
    await this.persistLifecycle(event, null);
  }

  async afterUpdate(event: UpdateEvent<Record<string, unknown>>): Promise<void> {
    await this.persistLifecycle(
      event,
      (event.databaseEntity ?? null) as Record<string, unknown> | null,
    );
  }

  private async persistLifecycle(
    event: InsertEvent<Record<string, unknown>> | UpdateEvent<Record<string, unknown>>,
    old: Record<string, unknown> | null,
  ): Promise<void> {
    const entity = event.entity as Record<string, unknown> | undefined;
    if (!entity || typeof entity.id !== 'string') return;
    const table = event.metadata?.tableName;
    if (!table || table === 'content_translations') return;
    // ترتيب الأحداث (R2 2026-12-17): attemptAt هو وقت حفظ الكيان
    // (updatedAt) لا وقت وصول الحدث — حدث قديم يوصل بعد الأحدث
    // (إعادة محاولة/إعادة ترتيب) لا يكتب فوقه، والحارس في WHERE
    // تحت. كيان بلا updatedAt صالح يرجع لوقت الوصول (حد صريح:
    // حماية الترتيب له أضعف). تساوي الطابعين مسموح به للأحدث
    // لأن حفظين متتاليين بسرعة قد يقعا في نفس المللي ثانية.
    const rawUpdatedAt = entity.updatedAt;
    const entityAt = rawUpdatedAt instanceof Date
      ? rawUpdatedAt
      : typeof rawUpdatedAt === 'string' || typeof rawUpdatedAt === 'number'
        ? new Date(rawUpdatedAt) : null;
    const at = entityAt && !Number.isNaN(entityAt.getTime())
      ? entityAt : new Date();
    const records = describeContentTranslations(table, entity, old, at);
    // أعمدة الكيان الحقيقية من metadata (أسماء داخلية ثابتة، لا
    // مدخلات مستخدم) لبناء شرط مطابقة الصف الحالي تحت.
    const colByProp = new Map<string, string>(
      ((event.metadata as { columns?: Array<{
        propertyName: string; databaseName: string;
      }> } | undefined)?.columns ?? [])
        .map((c) => [c.propertyName, c.databaseName]),
    );
    const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;
    for (const r of records) {
      // استثناء حارس الترتيب (R2): حفظان متزامنان من نسختين
      // قديمتين — آخر مُسلِّم قد يكون بدأ أبكر (توكنه أقدم) لكنه
      // صاحب صف الكيان الحالي فعليًا داخل معاملته. لو نصا الأصل
      // والترجمة المقترحان يطابقان صف الكيان الحالي في DB فالكتابة
      // هي الحقيقة الحالية لا حدث قديم مُعاد. الشرط داخل SQL
      // فيُعاد تقييمه بعد انتظار قفل الصف (READ COMMITTED).
      const srcCol = r.sourceField ? colByProp.get(r.sourceField) : undefined;
      const tgtCol = colByProp.get(r.field);
      const matchesCurrent = srcCol && tgtCol
        ? `OR EXISTS (SELECT 1 FROM public.${q(table)} e
             WHERE e.id = EXCLUDED."entityId"
               AND trim(coalesce(e.${q(srcCol)}::text, ''))
                   = EXCLUDED."sourceText"
               AND trim(coalesce(e.${q(tgtCol)}::text, ''))
                   = coalesce(EXCLUDED."translatedText", ''))`
        : '';
      // SAVEPOINT (R2 2026-12-17): كتابة الحالة داخل نفس معاملة
      // حفظ المحتوى؛ فشلها بدون savepoint يُجهض المعاملة كلها
      // فيتراجع حفظ المحتوى نفسه رغم ابتلاع الخطأ في JS (ثبت
      // باختبار trigger على PG حقيقية). خارج معاملة يفشل
      // SAVEPOINT نفسه فنتابع بدونه — لا إجهاض هناك أصلًا.
      let savepoint = false;
      try {
        await event.manager.query('SAVEPOINT tl_lifecycle');
        savepoint = true;
      } catch { /* not in a transaction */ }
      try {
        await event.manager.query(
          `INSERT INTO public.content_translations
             ("entityTable","entityId",field,"sourceText","sourceLang",
              "targetLang","translatedText","sourceVersion",status,manual,
              "attemptAt","failureReason","reviewedBy","reviewedAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           ON CONFLICT ("entityTable","entityId",field,"targetLang")
           DO UPDATE SET "sourceText"=EXCLUDED."sourceText",
             "sourceLang"=EXCLUDED."sourceLang",
             "translatedText"=EXCLUDED."translatedText",
             -- ترجمة يدوية stale ثابتة النص: حفظ لاحق لا علاقة له
             -- (سعر مثلًا) لا يعيد إكمالها لنسخة الأصل الجديدة،
             -- وتغيير أصل ثانٍ لا يقرّب بصمتها. تخرج من stale فقط
             -- بتعديل نص الترجمة نفسه (إصلاح 2026-12-17، ثبت
             -- باختبار تكامل على PG حقيقية).
             "sourceVersion"=CASE
               WHEN content_translations.status='stale'
                 AND (content_translations.manual OR EXCLUDED.manual)
                 AND content_translations."translatedText"
                     IS NOT DISTINCT FROM EXCLUDED."translatedText"
               THEN content_translations."sourceVersion"
               ELSE EXCLUDED."sourceVersion" END,
             status=CASE
               WHEN content_translations.status='stale'
                 AND (content_translations.manual OR EXCLUDED.manual)
                 AND content_translations."translatedText"
                     IS NOT DISTINCT FROM EXCLUDED."translatedText"
                 AND EXCLUDED.status IN ('completed','stale')
               THEN 'stale' ELSE EXCLUDED.status END,
             -- علم اليدوي لا يُعاد تصنيفه بحفظ لا يمس النصين:
             -- كشف اليدوي الاستدلالي قد يتقلب في الجهة العكسية
             -- (قاموس يرجع نفس النص) فيقلب العلم بحفظ سعر (R2).
             manual=CASE
               WHEN content_translations."sourceText"
                     IS NOT DISTINCT FROM EXCLUDED."sourceText"
                 AND content_translations."translatedText"
                     IS NOT DISTINCT FROM EXCLUDED."translatedText"
               THEN content_translations.manual
               ELSE EXCLUDED.manual END,
             "attemptAt"=EXCLUDED."attemptAt",
             "failureReason"=EXCLUDED."failureReason",
             "updatedAt"=now()
           -- حارسا R2 (2026-12-17):
           -- (أ) الترتيب: حدث أقدم (attemptAt أصغر) لا يكتب فوق
           --     حالة أحدث منه مهما وصل متأخرًا.
           -- (ب) لا إعادة كتابة بلا تغيير فعلي: حفظ سعر مثلًا بعد
           --     ترجمة يدوية يترك الصف حرفيًا كما هو (حالة ومحتوى
           --     وattemptAt/updatedAt) — المقارنة بالحالة الفعالة
           --     بعد قاعدة stale اليدوية فوق، لا بالمقترحة خامًا.
           WHERE (content_translations."attemptAt" <= EXCLUDED."attemptAt"
             ${matchesCurrent})
             AND (
               content_translations."sourceText"
                 IS DISTINCT FROM EXCLUDED."sourceText"
               OR content_translations."sourceLang"
                 IS DISTINCT FROM EXCLUDED."sourceLang"
               OR content_translations."translatedText"
                 IS DISTINCT FROM EXCLUDED."translatedText"
               OR content_translations.manual IS DISTINCT FROM (CASE
                 WHEN content_translations."sourceText"
                       IS NOT DISTINCT FROM EXCLUDED."sourceText"
                   AND content_translations."translatedText"
                       IS NOT DISTINCT FROM EXCLUDED."translatedText"
                 THEN content_translations.manual
                 ELSE EXCLUDED.manual END)
               OR content_translations."failureReason"
                 IS DISTINCT FROM EXCLUDED."failureReason"
               OR content_translations.status IS DISTINCT FROM (CASE
                 WHEN content_translations.status='stale'
                   AND (content_translations.manual OR EXCLUDED.manual)
                   AND content_translations."translatedText"
                       IS NOT DISTINCT FROM EXCLUDED."translatedText"
                   AND EXCLUDED.status IN ('completed','stale')
                 THEN 'stale' ELSE EXCLUDED.status END)
               OR content_translations."sourceVersion" IS DISTINCT FROM (CASE
                 WHEN content_translations.status='stale'
                   AND (content_translations.manual OR EXCLUDED.manual)
                   AND content_translations."translatedText"
                       IS NOT DISTINCT FROM EXCLUDED."translatedText"
                 THEN content_translations."sourceVersion"
                 ELSE EXCLUDED."sourceVersion" END)
             )`,
          [r.entityTable, r.entityId, r.field, r.sourceText, r.sourceLang,
            r.targetLang, r.translatedText, r.sourceVersion, r.status,
            r.manual, r.attemptAt, r.failureReason, r.reviewedBy, r.reviewedAt],
        );
        if (savepoint) {
          await event.manager.query('RELEASE SAVEPOINT tl_lifecycle')
            .catch(() => undefined);
        }
      } catch (e) {
        if (savepoint) {
          await event.manager.query('ROLLBACK TO SAVEPOINT tl_lifecycle')
            .catch(() => undefined);
          await event.manager.query('RELEASE SAVEPOINT tl_lifecycle')
            .catch(() => undefined);
        }
        // لا إخفاء: يُسجل الفشل صراحة، وحفظ المحتوى لا ينكسر.
        // رسالة الخطأ منقحة: تفاصيل DB قد تحمل نص المحتوى نفسه.
        console.error(
          `[translation-lifecycle] persist failed ${table}.${r.field} `
          + `status=${r.status}:`,
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
      }
    }
  }
}
