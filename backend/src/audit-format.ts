// مساعدات سجل التدقيق (جولة إصلاح الأدوار، F12) — دوال نقية بلا
// استيرادات، حتى تغطيها وحدة اختبارات jest (نفس قاعدة
// role-permissions.ts: وحدة الاختبارات لا تستورد ‎@nestjs/typeorm).
//
// القاعدة الزمنية: كل الأوقات المخزنة لحظات UTC (timestamptz +
// now() من قاعدة البيانات)، والعرض بتوقيت القاهرة دائمًا. التدقيق
// الحي (leg 5 part C) رأى أوقات السجل متأخرة ساعة عن ساعة الحائط:
// الأرقام نفسها تثبت السبب — إدخالات 17:22/17:19 بينما الساق كان
// يعمل 18:18–18:25 بتوقيت +03 (الكويت)؛ أي أن العرض كان بتوقيت
// القاهرة (+02) وساعة حائط المدقق كانت +03. اللحظات المخزنة
// صحيحة؛ والثغرة أن العرض كان يعتمد على Intl في المتصفح. من الآن
// يعيد الخادم مع كل صف سلسلة `createdAtCairo` منسقة server-side
// بتوقيت Africa/Cairo، فلا يعتمد العرض على منطقة المتصفح أبدًا.
//
// تصحيح 2026-12-09: بند 6 في Part-B «وحّد» العرض على +03 ثابتة
// لأن الفاحص كان على ساعة حائط +03 (الكويت)؛ ده كان غلط — التطبيق
// لديرب نجم في مصر وكل مواعيده بتوقيت مصر الحقيقي (القاهرة +02
// شتاءً و+03 صيفًا مع DST التلقائي)، و+03 الثابتة كانت هتعرض وقت
// متقدم ساعة عن القاهرة الحقيقية في الشتا. رجعنا لـ Africa/Cairo.

/** اسم إجراء تسجيل الدخول — ثابت ومستقر: أي تغيير فيه يكسر قراءة
 *  وكيل المالية GET /finance/approvals لصفوف الاعتماد. */
export const LOGIN_AUDIT_ACTION = 'user.login';

/** نسّق لحظة على شكل «YYYY-MM-DD HH:mm» بتوقيت القاهرة — نفس
 *  خوارزمية w3FmtCairo في الواجهة (بما فيها إصلاح ساعة '24' عند
 *  منتصف الليل)، حتى يتطابق العرضان حرفيًا. قيمة فارغة أو غير
 *  صالحة تعود إلى قصّ السلسلة كما كان. */
export function formatCairoDateTime(
  input: Date | string | null | undefined,
): string {
  if (!input) return '';
  const s = input instanceof Date ? input.toISOString() : String(input);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s.slice(0, 16).replace('T', ' ');
  try {
    const p = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(d);
    let y = '',
      m = '',
      dd = '',
      hh = '',
      mm = '';
    for (const x of p) {
      if (x.type === 'year') y = x.value;
      else if (x.type === 'month') m = x.value;
      else if (x.type === 'day') dd = x.value;
      else if (x.type === 'hour') hh = x.value;
      else if (x.type === 'minute') mm = x.value;
    }
    if (hh === '24') hh = '00';
    return `${y}-${m}-${dd} ${hh}:${mm}`;
  } catch {
    return s.slice(0, 16).replace('T', ' ');
  }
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
  return input.jobTitle?.trim() || input.customRoleName?.trim() || input.role;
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
  'phone' | 'email' | 'verify-email' | 'verify-phone' | 'impersonate';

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
    if (input.impersonatedByName)
      details.impersonatedByName = input.impersonatedByName;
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
