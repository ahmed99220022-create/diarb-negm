// مشترك TypeORM: ترجمة المحتوى على كل مسار حفظ (أحمد 2026-12-15)
// — إنشاء/تعديل/استيراد Excel/نسخ/زرع، لأي كيان عنده زوج حقول
// (عربي، إنجليزي) في content-i18n.ts. كده مفيش مسار كتابة ينسى
// الترجمة، والأصل يفضل محفوظًا والتعديل اليدوي لا يُمسح.
import {
  EntitySubscriberInterface, EventSubscriber,
  InsertEvent, UpdateEvent,
} from 'typeorm';
import { applyContentI18n } from './content-i18n';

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
}
