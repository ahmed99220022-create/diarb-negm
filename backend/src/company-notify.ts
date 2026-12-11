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
  // R4-D417: وحدات كانت بلا مرآة (jobs/reviews/reports) — أنواع شغلها
  // تتمسّخ لصاحب النشاط زي باقي الوحدات. payment/refund/viewing
  // تفضل برّه عمدًا: نسخ موظفيها صريحة بصلاحية في commerce، ومسخها
  // كان هيكرر نسخة الصاحب الصريحة أو يسرّب إشعار عميل لصاحب شغله.
  'job', 'review', 'ad',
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
  const id = data.deliveryId ?? data.orderId ?? data.bookingId ?? data.invitationId
    ?? data.serviceRequestId ?? data.requestId ?? data.jobId ?? data.applicationId
    ?? data.reviewId ?? data.adId ?? data.viewingRequestId ?? data.refundRequestId ?? null;
  return id ? `${type}:${String(id)}:${titleAr}` : null;
}

/** R4-D417 — إرسال نسخة المرآة المشترك لكل الوحدات: نفس منطق
 *  commerce/people/ops (مفتاح حدث يمنع تكرار نفس الحدث عند نفس
 *  الصاحب، والنسخة نفسها لا تتمسّخ). الوحدات اللي كانت بلا مرآة
 *  (service-requests/catalog/jobs/reports/reviews) تستدعيه من
 *  notify() بتاعتها بعد الإشعار الأصلي. أي فشل يُبتلع عند المستدعي. */
export type NotifyFn = (
  userId: string, type: string, titleAr: string, bodyAr: string,
  data: Record<string, unknown>,
) => Promise<void>;

export async function dispatchWorkMirror(
  ds: DataSource,
  notifications: { find: (opts: unknown) => Promise<Array<{ data: unknown }>> },
  notify: NotifyFn,
  userId: string, type: string, titleAr: string, bodyAr: string,
  data: Record<string, unknown>,
): Promise<void> {
  const owners = await mirrorOwnersForWorkNotification(ds, userId, type, data);
  const key = mirrorEventKey(type, titleAr, data);
  for (const ownerId of owners) {
    if (key) {
      const seen = await notifications.find({ where: { userId: ownerId, type } });
      if (seen.some((n) => (n.data as any)?.mirrorEventKey === key)) continue;
    }
    await notify(ownerId, type, titleAr,
      `${bodyAr} (نسخة لصاحب النشاط — إشعار شغل موظف/مندوب تابع لك)`,
      { ...data, mirroredForUserId: userId, mirrorEventKey: key });
  }
}

/** R4-D412/D417 — نسخة حدث شغل لموظفي النشاط أصحاب الصلاحية،
 *  باستبعاد صاحب النشاط والفاعل، وبلا مرآة راجعة للصاحب
 *  (actorId=الصاحب يمنع المسخ؛ الفاعل الحقيقي في realActorId).
 *  نفس عقد notifyVendorTeamWithPerm في commerce، مشترك للوحدات
 *  اللي ما عندهاش نسختها. */
export async function notifyVendorTeamWithPermShared(
  ds: DataSource,
  notify: NotifyFn,
  vendor: { id: string; ownerId: string; nameAr: string },
  perm: string | string[], type: string, titleAr: string, bodyAr: string,
  data: Record<string, unknown>, excludeUserId?: string,
): Promise<void> {
  try {
    const perms = Array.isArray(perm) ? perm : [perm];
    const rows = await ds.getRepository(VendorTeamMember).find({
      where: { vendorId: vendor.id, status: 'active' },
    });
    for (const row of rows) {
      if (row.userId === vendor.ownerId) continue;
      if (excludeUserId && row.userId === excludeUserId) continue;
      if (!Array.isArray(row.permissions) || !perms.some((x) => row.permissions.includes(x))) continue;
      await notify(row.userId, type, titleAr, bodyAr,
        { ...data, vendorId: vendor.id, merchantName: vendor.nameAr, actorId: vendor.ownerId, realActorId: excludeUserId ?? null });
    }
  } catch { /* إشعار الموظف جهد إضافي — فشله ما يكسرش الحدث */ }
}
