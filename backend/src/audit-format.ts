// مساعدات سجل التدقيق (جولة إصلاح الأدوار، F12) — دوال نقية بلا
// استيرادات، حتى تغطيها وحدة اختبارات jest (نفس قاعدة
// role-permissions.ts: وحدة الاختبارات لا تستورد ‎@nestjs/typeorm).
//
// القاعدة الزمنية: كل الأوقات المخزنة لحظات UTC (timestamptz +
// now() من قاعدة البيانات)، والعرض على ساعة المنصة الموحّدة +03
// ثابتة (Part-B بند 6). قبل كده كان العرض Africa/Cairo — ومصر في
// الشتاء +02، فالتدقيق الحي (leg 5 part C) رأى أوقات السجل متأخرة
// ساعة عن ساعة الحائط: إدخالات 17:22/17:19 بينما الساق كان يعمل
// 18:18–18:25 بتوقيت +03 (الكويت). اللحظات المخزنة صحيحة؛ والثغرة
// كانت في العرض بس. من الآن يعيد الخادم مع كل صف سلسلة
// `createdAtCairo` منسقة server-side على +03 ثابتة، فلا يعتمد
// العرض على منطقة المتصفح أبدًا.

/** اسم إجراء تسجيل الدخول — ثابت ومستقر: أي تغيير فيه يكسر قراءة
 *  وكيل المالية GET /finance/approvals لصفوف الاعتماد. */
export const LOGIN_AUDIT_ACTION = 'user.login';

/** نسّق لحظة على شكل «YYYY-MM-DD HH:mm» بتوقيت المنصة الموحّد
 *  (+03 ثابتة — Part-B بند 6) — نفس خوارزمية w3FmtCairo في الواجهة
 *  (إزاحة ثابتة 3 ساعات عن UTC بلا DST)، حتى يتطابق العرضان
 *  حرفيًا. قيمة فارغة أو غير صالحة تعود إلى قصّ السلسلة كما كان. */
export function formatCairoDateTime(input: Date | string | null | undefined): string {
  if (!input) return '';
  const s = input instanceof Date ? input.toISOString() : String(input);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 16).replace('T', ' ');
  const p = new Date(d.getTime() + 3 * 3600 * 1000);
  const pad = (n: number) => (n < 10 ? '0' : '') + n;
  return `${p.getUTCFullYear()}-${pad(p.getUTCMonth() + 1)}-${pad(p.getUTCDate())} ${pad(p.getUTCHours())}:${pad(p.getUTCMinutes())}`;
}

/** الاسم المعروض لدور الفاعل في سجل التدقيق — الأولوية نفسها في
 *  الكتابة (لقطة وقت الحدث) والقراءة (حلّ وقت العرض للصفوف
 *  القديمة): المسمى الوظيفي للموظف أولًا (الأوضح للمالك: «موظفة
 *  استقبال»)، ثم اسم الدور المخصص المُسند، ثم الدور الأساسي. */
export function actorRoleLabel(input: {
  role: string;
  customRoleName?: string | null;
  jobTitle?: string | null;
}): string {
  return input.jobTitle?.trim()
    || input.customRoleName?.trim()
    || input.role;
}

/** صف سجل دخول جاهز لـ audit.create — نفس حقول AuditLog. */
export interface LoginAuditRow {
  actorId: string;
  actorName: string;
  actorRole: string;
  action: string;
  resourceType: string;
  resourceId: string;
  details: Record<string, unknown>;
}

export type LoginAuditMethod =
  | 'phone' | 'email' | 'verify-email' | 'verify-phone' | 'impersonate';

/** ابنِ صف تسجيل الدخول (F12a): الفاعل باسمه ودوره ولقطة وقت
 *  الحدث، والطريقة في التفاصيل. لا كلمة مرور ولا رمز هنا أبدًا. */
export function buildLoginAuditRow(input: {
  userId: string;
  fullName: string;
  role: string;
  customRoleName?: string | null;
  jobTitle?: string | null;
  method: LoginAuditMethod;
  impersonatedBy?: string | null;
  impersonatedByName?: string | null;
}): LoginAuditRow {
  const details: Record<string, unknown> = { method: input.method };
  if (input.method === 'impersonate') {
    details.impersonated = true;
    if (input.impersonatedBy) details.impersonatedBy = input.impersonatedBy;
    if (input.impersonatedByName) details.impersonatedByName = input.impersonatedByName;
  }
  return {
    actorId: input.userId,
    actorName: input.fullName,
    actorRole: actorRoleLabel({
      role: input.role,
      customRoleName: input.customRoleName ?? null,
      jobTitle: input.jobTitle ?? null,
    }),
    action: LOGIN_AUDIT_ACTION,
    resourceType: 'user',
    resourceId: input.userId,
    details,
  };
}
