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
  EntitySubscriberInterface,
  EventSubscriber,
  InsertEvent,
  RemoveEvent,
  UpdateEvent,
} from 'typeorm';
import { applyContentI18n, setTranslationFrozenCache } from './content-i18n';
import { redactLogString } from './observability';
import { describeContentTranslations } from './translation-lifecycle';

@EventSubscriber()
export class ContentI18nSubscriber implements EntitySubscriberInterface {
  beforeInsert(event: InsertEvent<Record<string, unknown>>): void {
    if (event.entity) applyContentI18n(event.entity);
  }

  beforeUpdate(event: UpdateEvent<Record<string, unknown>>): void {
    if (event.entity) {
      applyContentI18n(event.entity, event.databaseEntity ?? null);
    }
  }

  async afterInsert(
    event: InsertEvent<Record<string, unknown>>,
  ): Promise<void> {
    await this.persistLifecycle(event, null);
  }

  async afterUpdate(
    event: UpdateEvent<Record<string, unknown>>,
  ): Promise<void> {
    await this.persistLifecycle(event, event.databaseEntity ?? null);
  }

  /** Coverage TR-P2-3: deleting an entity deletes its translation
   *  lifecycle rows too — originals do not outlive their content. */
  async afterRemove(
    event: RemoveEvent<Record<string, unknown>>,
  ): Promise<void> {
    const table = event.metadata?.tableName;
    const id =
      (event.entity as { id?: unknown } | undefined)?.id ??
      (event.databaseEntity as { id?: unknown } | undefined)?.id;
    if (!table || table === 'content_translations' || typeof id !== 'string')
      return;
    try {
      await event.manager.query(
        'DELETE FROM public.content_translations WHERE "entityTable" = $1 AND "entityId" = $2::uuid',
        [table, id],
      );
    } catch (e) {
      console.error(
        `[translation-lifecycle] orphan cleanup failed ${table}:`,
        redactLogString(e instanceof Error ? e.message : String(e)),
      );
    }
  }

  private async persistLifecycle(
    event:
      | InsertEvent<Record<string, unknown>>
      | UpdateEvent<Record<string, unknown>>,
    old: Record<string, unknown> | null,
  ): Promise<void> {
    const entity = event.entity;
    if (!entity || typeof entity.id !== 'string') return;
    const table = event.metadata?.tableName;
    if (!table || table === 'content_translations') return;
    // ترتيب الأحداث (R2 2026-12-17): attemptAt هو وقت حفظ الكيان
    // (updatedAt) لا وقت وصول الحدث — حدث قديم يوصل بعد الأحدث
    // (إعادة محاولة/إعادة ترتيب) لا يكتب فوقه، والحارس في WHERE
    // تحت.
    // كيانات قابلة للترجمة بلا updatedAt أصلًا (subscription_plans
    // وnotifications وexpense_categories — createdAt فقط): وقت
    // الوصول ليس ترتيبًا موثوقًا (رسالة قديمة مُعادة بعد الاسترداد
    // توصل «أحدث» من الجديدة فتكتب فوقها). البديل الموثوق لها هو
    // حارس البصمة/الصف الحالي: لا تُعتمد ترجمة — إدخالًا أو
    // تحديثًا — إلا لو نص الأصل المقترح (وبصمته sourceVersion
    // مشتقة منه حرفيًا) ونص الترجمة يطابقان صف الكيان كما هو
    // الآن في DB. رسالة قديمة بعد تعديل الأصل تُرفض صراحة،
    // وإعادة إرسال نفس الرسالة الحالية idempotent بلا صف مكرر.
    // تساوي طابعي updatedAt (حفظان في نفس المللي ثانية) لا يكفي
    // وحده أيضًا: يلزم معه مطابقة الصف الحالي.
    const rawUpdatedAt: unknown = entity.updatedAt;
    const entityAt =
      rawUpdatedAt instanceof Date
        ? rawUpdatedAt
        : typeof rawUpdatedAt === 'string' || typeof rawUpdatedAt === 'number'
          ? new Date(rawUpdatedAt)
          : null;
    const entityAtValid = !!entityAt && !Number.isNaN(entityAt.getTime());
    // أعمدة الكيان الحقيقية من metadata (أسماء داخلية ثابتة، لا
    // مدخلات مستخدم) لبناء شرط مطابقة الصف الحالي تحت.
    const colByProp = new Map<string, string>(
      (
        (
          event.metadata as
            | {
                columns?: Array<{
                  propertyName: string;
                  databaseName: string;
                }>;
              }
            | undefined
        )?.columns ?? []
      ).map((c) => [c.propertyName, c.databaseName]),
    );
    // موثوق = عمود updatedAt موجود فعلًا على الكيان وقيمته صالحة.
    // metadata بلا أعمدة (حدث محاكى) ترجع لوجود قيمة صالحة فقط.
    const reliableOrder =
      entityAtValid && (colByProp.size === 0 || colByProp.has('updatedAt'));
    const at = reliableOrder && entityAt ? entityAt : new Date();
    // Coverage TR-P2-4: refresh the freeze cache from the stored
    // expansion-center state on every save (best-effort).
    try {
      const rows: Array<{
        value?: { services?: Record<string, { frozen?: boolean }> };
      }> = await event.manager.query(
        "SELECT value FROM public.app_config WHERE key = 'expansion_center_v1' LIMIT 1",
      );
      setTranslationFrozenCache(
        rows?.[0]?.value?.services?.['translation']?.frozen === true,
      );
    } catch {
      /* cache keeps last known state */
    }
    const records = describeContentTranslations(table, entity, old, at);
    const q = (ident: string) => `"${ident.replace(/"/g, '""')}"`;
    for (const r of records) {
      // مطابقة الصف الحالي (R2): حفظان متزامنان من نسختين
      // قديمتين — آخر مُسلِّم قد يكون بدأ أبكر (توكنه أقدم) لكنه
      // صاحب صف الكيان الحالي فعليًا داخل معاملته. لو نصا الأصل
      // والترجمة المقترحان يطابقان صف الكيان الحالي في DB فالكتابة
      // هي الحقيقة الحالية لا حدث قديم مُعاد. الشرط داخل SQL
      // فيُعاد تقييمه بعد انتظار قفل الصف (READ COMMITTED)،
      // ويعمل في الإدخال الأول كما في التحديث (رسالة قديمة تصل
      // قبل أي صف حالة لا تزرع completed لنسخة أصل ماضية).
      const srcCol = r.sourceField ? colByProp.get(r.sourceField) : undefined;
      const tgtCol = colByProp.get(r.field);
      const canVerifyCurrent = !!(srcCol && tgtCol);
      if (!reliableOrder && !canVerifyCurrent) {
        // بلا updatedAt وبلا عمودي أصل/ترجمة حقيقيين للتحقق من
        // الصف الحالي: رفض آمن صريح — لا اعتماد بلا حارس ترتيب.
        // (يشمل حقولًا بلا توأم مخزن أصلًا مثل notifications.type
        // وsubscription_plans.features: ليست ترجمات مخزنة.)
        continue;
      }
      const matchesCurrent = canVerifyCurrent
        ? `EXISTS (SELECT 1 FROM public.${q(table)} e
             WHERE e.id = $2::uuid
               AND trim(coalesce(e.${q(srcCol)}::text, ''))
                   = trim($4::text)
               AND (trim(coalesce(e.${q(tgtCol)}::text, ''))
                     = trim(coalesce($7::text, ''))
                    -- فشل صريح لنتيجة فارغة: حقل الترجمة يحمل
                    -- الأصل نفسه كبديل أخير بينما سجل الحالة
                    -- translatedText=null — لا يُرفض تسجيل الفشل.
                    OR ($9::varchar = 'failed'
                        AND $7::text IS NULL
                        AND $12::varchar IN (
                          'empty_translation_result',
                          'incomplete_translation_unknown_words',
                          'translation_wrong_language'))
                    -- Stage6 audit: a preserved stale MANUAL twin
                    -- (manual_translation_preserved_stale) by design
                    -- differs from the entity's fresh generated twin,
                    -- so the target-match above rejected its insert
                    -- and the manual text was never preserved.
                    OR ($9::varchar = 'stale'
                        AND $10::boolean
                        AND $12::varchar =
                          'manual_translation_preserved_stale')))`
        : 'FALSE';
      const insertGuard = canVerifyCurrent ? `WHERE ${matchesCurrent}` : '';
      // Stage6 proof (real PG): a NEW manual edit replacing a
      // preserved stale twin was rejected when it landed in the
      // same millisecond as the previous save — applyContentI18n
      // regenerates the Arabic twin in beforeUpdate, TypeORM does
      // not persist that mutation (not in the update diff), so
      // matchesCurrent's source half fails while the manual target
      // IS the entity's current twin. A manual record whose text
      // is the current stored twin replaces a preserved stale row
      // regardless of the equal timestamp; generated saves and
      // replays with non-current text stay guarded as before.
      const targetMatches = tgtCol
        ? `EXISTS (SELECT 1 FROM public.${q(table)} e
             WHERE e.id = $2::uuid
               AND trim(coalesce(e.${q(tgtCol)}::text, ''))
                   = trim(coalesce($7::text, '')))`
        : 'FALSE';
      const preservedStaleManualReplace = `(content_translations.status = 'stale'
             AND content_translations.manual
             AND content_translations."failureReason" =
               'manual_translation_preserved_stale'
             AND (EXCLUDED.manual OR $16::boolean)
             AND content_translations."attemptAt" <= EXCLUDED."attemptAt"
             AND ${targetMatches})`;
      const updateOrderGuard = reliableOrder
        ? `(content_translations."attemptAt" < EXCLUDED."attemptAt"
             OR ${matchesCurrent}
             OR ${preservedStaleManualReplace})`
        : `(${matchesCurrent} OR ${preservedStaleManualReplace})`;
      // SAVEPOINT (R2 2026-12-17): كتابة الحالة داخل نفس معاملة
      // حفظ المحتوى؛ فشلها بدون savepoint يُجهض المعاملة كلها
      // فيتراجع حفظ المحتوى نفسه رغم ابتلاع الخطأ في JS (ثبت
      // باختبار trigger على PG حقيقية). خارج معاملة يفشل
      // SAVEPOINT نفسه فنتابع بدونه — لا إجهاض هناك أصلًا.
      let savepoint = false;
      try {
        await event.manager.query('SAVEPOINT tl_lifecycle');
        savepoint = true;
      } catch {
        /* not in a transaction */
      }
      try {
        await event.manager.query(
          `INSERT INTO public.content_translations
             ("entityTable","entityId",field,"sourceText","sourceLang",
              "targetLang","translatedText","sourceVersion",status,manual,
              "attemptAt","failureReason","reviewedBy","reviewedAt","dictVersion")
           SELECT $1::varchar,$2::uuid,$3::varchar,$4::text,$5::varchar,
             $6::varchar,$7::text,$8::varchar,$9::varchar,$10::boolean,
             $11::timestamptz,$12::varchar,$13::uuid,$14::timestamptz,$15::varchar
           ${insertGuard}
           ON CONFLICT ("entityTable","entityId",field,"targetLang")
           DO UPDATE SET "sourceText"=EXCLUDED."sourceText",
             "sourceLang"=EXCLUDED."sourceLang",
             -- Stage6 audit: a preserved stale manual twin survives
             -- later unrelated/generated saves (it was overwritten
             -- by the fresh generation on the next product save).
             -- A new MANUAL edit (EXCLUDED.manual) still replaces it.
             "translatedText"=CASE
               WHEN content_translations.status='stale'
                 AND content_translations.manual
                 AND content_translations."failureReason"=
                   'manual_translation_preserved_stale'
                 AND NOT EXCLUDED.manual
                 AND NOT $16::boolean
                 AND EXCLUDED.status='completed'
               THEN content_translations."translatedText"
               ELSE EXCLUDED."translatedText" END,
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
                 AND content_translations.manual
                 AND content_translations."failureReason"=
                   'manual_translation_preserved_stale'
                 AND NOT EXCLUDED.manual
                 AND NOT $16::boolean
                 AND EXCLUDED.status='completed'
               THEN 'stale'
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
               WHEN content_translations.status='stale'
                 AND content_translations.manual
                 AND content_translations."failureReason"=
                   'manual_translation_preserved_stale'
                 AND NOT EXCLUDED.manual
                 AND NOT $16::boolean
                 AND EXCLUDED.status='completed'
               THEN content_translations.manual
               WHEN content_translations."sourceText"
                     IS NOT DISTINCT FROM EXCLUDED."sourceText"
                 AND content_translations."translatedText"
                     IS NOT DISTINCT FROM EXCLUDED."translatedText"
               THEN content_translations.manual
               ELSE EXCLUDED.manual END,
             "attemptAt"=EXCLUDED."attemptAt",
             "failureReason"=CASE
               WHEN content_translations.status='stale'
                 AND content_translations.manual
                 AND content_translations."failureReason"=
                   'manual_translation_preserved_stale'
                 AND NOT EXCLUDED.manual
                 AND NOT $16::boolean
                 AND EXCLUDED.status='completed'
               THEN content_translations."failureReason"
               ELSE EXCLUDED."failureReason" END,
             "dictVersion"=EXCLUDED."dictVersion",
             "updatedAt"=now()
           -- حارسا R2 (2026-12-17):
           -- (أ) الترتيب: حدث أقدم (attemptAt أصغر) لا يكتب فوق
           --     حالة أحدث منه مهما وصل متأخرًا؛ التساوي أو غياب
           --     updatedAt الموثوق يلزمه مطابقة الصف الحالي
           --     (updateOrderGuard فوق).
           -- (ب) لا إعادة كتابة بلا تغيير فعلي: حفظ سعر مثلًا بعد
           --     ترجمة يدوية يترك الصف حرفيًا كما هو (حالة ومحتوى
           --     وattemptAt/updatedAt) — المقارنة بالحالة الفعالة
           --     بعد قاعدة stale اليدوية فوق، لا بالمقترحة خامًا.
           WHERE ${updateOrderGuard}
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
          [
            r.entityTable,
            r.entityId,
            r.field,
            r.sourceText,
            r.sourceLang,
            r.targetLang,
            r.translatedText,
            r.sourceVersion,
            r.status,
            r.manual,
            r.attemptAt,
            r.failureReason,
            r.reviewedBy,
            r.reviewedAt,
            r.dictVersion ?? null,
            r.targetEdited === true,
          ],
        );
        if (savepoint) {
          await event.manager
            .query('RELEASE SAVEPOINT tl_lifecycle')
            .catch(() => undefined);
        }
      } catch (e) {
        if (savepoint) {
          await event.manager
            .query('ROLLBACK TO SAVEPOINT tl_lifecycle')
            .catch(() => undefined);
          await event.manager
            .query('RELEASE SAVEPOINT tl_lifecycle')
            .catch(() => undefined);
        }
        // لا إخفاء: يُسجل الفشل صراحة، وحفظ المحتوى لا ينكسر.
        // رسالة الخطأ منقحة: تفاصيل DB قد تحمل نص المحتوى نفسه.
        console.error(
          `[translation-lifecycle] persist failed ${table}.${r.field} ` +
            `status=${r.status}:`,
          redactLogString(e instanceof Error ? e.message : String(e)),
        );
        // Coverage TR-P1-4: the failure is also recorded where the
        // owner status surface can show it, not only in server logs.
        try {
          await event.manager.query(
            `INSERT INTO public.app_config (id, key, value, "updatedAt")
             VALUES (gen_random_uuid(), 'translation-lifecycle-last-failure',
                     $1::jsonb, now())
             ON CONFLICT (key) DO UPDATE
               SET value = EXCLUDED.value, "updatedAt" = now()`,
            [
              JSON.stringify({
                at: new Date().toISOString(),
                entityTable: table,
                field: r.field,
                status: r.status,
              }),
            ],
          );
        } catch {
          /* log above remains the record */
        }
      }
    }
  }
}
