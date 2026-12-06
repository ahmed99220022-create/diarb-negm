// R64 Path A (D17) — سجلّات التشغيل الواحد المشتركة بين حذف
// المستخدم (deleteUser) وإعادة تعيين المنصة (POST /admin/reset).
// كانت خريطة inflightUserDeletes ثابتًا محليًا في admin.module.ts؛
// نُقلت هنا لأن خدمة إعادة التعيين (ResetService) يجب أن تراها هي
// الأخرى: إعادة التعيين ترفض 409 أثناء حذف مستخدم جارٍ، وحذف
// المستخدم يرفض 409 أثناء إعادة تعيين جارية. كائن واحد مشترك
// (resetFlight) بدل قيمة بدائية حتى يرى كل مستورِد التغيير.
export const inflightUserDeletes = new Map<string, { fullName: string; startedAt: number }>();

/** إعادة تعيين جارية الآن؟ (409 RESET_IN_PROGRESS لأي إعادة ثانية
 *  أو حذف مستخدم أثناءها). */
export const resetFlight = { running: false, startedAt: 0 };
