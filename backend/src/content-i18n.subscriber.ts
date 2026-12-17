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
    const records = describeContentTranslations(table, entity, old);
    for (const r of records) {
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
                 AND content_translations.manual AND EXCLUDED.manual
                 AND content_translations."translatedText"
                     IS NOT DISTINCT FROM EXCLUDED."translatedText"
               THEN content_translations."sourceVersion"
               ELSE EXCLUDED."sourceVersion" END,
             status=CASE
               WHEN content_translations.status='stale'
                 AND content_translations.manual AND EXCLUDED.manual
                 AND content_translations."translatedText"
                     IS NOT DISTINCT FROM EXCLUDED."translatedText"
                 AND EXCLUDED.status IN ('completed','stale')
               THEN 'stale' ELSE EXCLUDED.status END,
             manual=EXCLUDED.manual,
             "attemptAt"=EXCLUDED."attemptAt",
             "failureReason"=EXCLUDED."failureReason",
             "updatedAt"=now()`,
          [r.entityTable, r.entityId, r.field, r.sourceText, r.sourceLang,
            r.targetLang, r.translatedText, r.sourceVersion, r.status,
            r.manual, r.attemptAt, r.failureReason, r.reviewedBy, r.reviewedAt],
        );
      } catch (e) {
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
