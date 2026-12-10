// إشعارات مزدوجة (فكرة 2 — توضيحات أحمد 2026-12-10): «أي إشعار
// ييجي لموظف/مندوب الشركة لازم ييجي للشركة (التاجر) بتاعته كمان —
// إشعارات الشغل تروح للمندوب التابع وللشركة معًا، من غير تكرار لنفس
// الشخص». الوحدة دي بتحسب مين أصحاب الأنشطة اللي يستحقوا نسخة من
// إشعار شغل رايح لموظف/مندوب تابع لهم؛ كل وحدة عندها notify()
// (commerce / people / ops) بتستدعيها بعد الإشعار الأصلي وتبعت
// النسخة بنفس النوع مع data.mirroredForUserId — والنسخة نفسها ما
// تتمسّخش تاني (لا حلقة)، ونفس الشخص ما ياخدش نسختين، ونفس حدث
// الشغل (مهمة/طلب) ما يوصلش الشركة مرتين لو عندها مندوبين كتير
// وصلهم نفس البث (الفحص عند المرسل بمفتاح الحدث).
import type { DataSource } from 'typeorm';
import { Courier, DeliveryCompany, Vendor, VendorTeamMember } from './entities';

/** أنواع إشعارات الشغل اللي تتمسّخ للشركة/التاجر. الإشعارات
 *  الشخصية (محفظة، استرداد كعميل، حساب) ما تروحش لصاحب الشغل. */
export const WORK_NOTIFICATION_TYPES = new Set([
  'delivery', 'courier', 'courier_company', 'team', 'order', 'booking',
  'order_chat', 'service_request', 'task',
]);

export async function mirrorOwnersForWorkNotification(
  ds: DataSource,
  userId: string,
  type: string,
  data: Record<string, unknown>,
): Promise<string[]> {
  if (!WORK_NOTIFICATION_TYPES.has(type)) return [];
  if (data.mirroredForUserId) return []; // النسخة ما تتمسّخش
  const owners = new Set<string>();
  try {
    // مندوب شركة: صاحب الشركة (التاجر) ياخد نسخة إشعارات شغله.
    const courier = await ds.getRepository(Courier).findOne({ where: { userId } });
    if (courier?.companyId) {
      const company = await ds.getRepository(DeliveryCompany).findOne({ where: { id: courier.companyId } });
      if (company?.ownerUserId) owners.add(company.ownerUserId);
    }
    // موظف فريق نشاط: صاحب النشاط ياخد نسخة إشعارات شغل نشاطه.
    // لو الإشعار شايل vendorId، النسخة لصاحب النشاط ده بس؛ من غيره
    // (إشعار فريق/مهمة عام) لكل نشاط هو موظف نشط فيه.
    const teamRows = await ds.getRepository(VendorTeamMember).find({
      where: { userId, status: 'active' },
    });
    const vendorIds = teamRows
      .map((r) => r.vendorId)
      .filter((id) => !data.vendorId || String(data.vendorId) === id);
    if (vendorIds.length) {
      const vendors = await ds.getRepository(Vendor).find({
        where: vendorIds.map((id) => ({ id })),
      });
      for (const v of vendors) owners.add(v.ownerId);
    }
  } catch {
    return []; // النسخة جهد إضافي — فشلها ما يكسرش الإشعار الأصلي
  }
  owners.delete(userId); // من غير تكرار لنفس الشخص
  if (data.actorId) owners.delete(String(data.actorId)); // الفاعل نفسه ما ياخدش نسخة من فعله
  return [...owners];
}

/** مفتاح حدث الشغل لمنع تكرار النسخة عند الشركة: نفس المهمة/الطلب
 *  اللي وصل كذا مندوب عند نفس الشركة يوصلها مرة واحدة. */
export function mirrorEventKey(type: string, titleAr: string, data: Record<string, unknown>): string | null {
  const id = data.deliveryId ?? data.orderId ?? data.bookingId ?? data.invitationId ?? null;
  return id ? `${type}:${String(id)}:${titleAr}` : null;
}
