// مركز تحكم التوسع — مالك المنصة فقط (أحمد 2026-12-16).
// كل خدمة تعرض المستخدم حاليًا والرابط الشغال جنب خانات البديل.
// كتابة بديل لا تغيّر الشغال؛ الاختبار مربوط ببصمة البديل، والتفعيل
// بضغطة المالك فقط بعد نجاحه. السابق محفوظ للرجوع الفوري، والتجميد
// للخدمات الاختيارية فقط حتى لا ينكسر التطبيق. الأسرار مشفّرة على
// الخادم ولا ترجع للمتصفح أو سجل التدقيق أبدًا.
import {
  Module,
  Injectable,
  Controller,
  Post,
  Body,
  UseGuards,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  HttpCode,
  Optional,
  Inject,
} from '@nestjs/common';
import {
  TypeOrmModule,
  InjectRepository,
  InjectDataSource,
} from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import {
  IsString,
  IsOptional,
  MaxLength,
  IsObject,
  IsBoolean,
} from 'class-validator';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'crypto';
import { AppConfig, AuditLog, User } from '../entities';
import { setTranslationFrozenCache } from '../content-i18n';
import { JwtAuthGuard, CurrentUser } from '../common';
import type { AuthedUser } from '../common';
import {
  PermissionsGuard,
  RequirePermissions,
  assertExplicitPrepare,
  platformOwnerEmail,
} from '../rbac';

// Owner identity lives in rbac.ts (shared with the destructive-route
// guard); re-exported here so existing imports keep working.
export { platformOwnerEmail, DEFAULT_PLATFORM_OWNER_EMAIL } from '../rbac';
import { assertStepUpFor } from '../auth/session-revoke';
import { fetchPinnedPublicUrl, loopbackEscapeAllowed } from '../ssrf-guard';
import { assertProbeRateLimit } from '../probe-rate-limit';
import { isLocalDevEnv } from '../prod-env';
import { cardGatewayMasterKey } from '../card-gateway/card-gateway-credentials';

export const EXPANSION_CENTER_KEY = 'expansion_center_v1';
export const EXPANSION_CENTER_FETCH = Symbol('EXPANSION_CENTER_FETCH');
const AAD = Buffer.from('diarb-negm:expansion-center:v1', 'utf8');

export interface ExpansionField {
  key: string;
  labelAr: string;
  helpAr: string;
  required: boolean;
  secret?: boolean;
  type: 'text' | 'url' | 'password' | 'email' | 'tel';
}
export interface ExpansionServiceDef {
  id: string;
  titleAr: string;
  purposeAr: string;
  currentProvider: string;
  currentLink: string | null;
  status: 'active' | 'off' | 'standby';
  critical: boolean;
  freezeAllowed: boolean;
  testKind: 'link' | 'backend_health' | 'config';
  activationNoteAr: string;
  fields: ExpansionField[];
  categoryAr?: string;
  dashboardLink?: string | null;
  alternativesAr?: string[];
  envVars?: string[];
  autoApplyAr?: string;
  externalStepAr?: string;
}
const providerField = (helpAr: string): ExpansionField => ({
  key: 'provider',
  labelAr: 'اسم المزود الجديد — مطلوب',
  helpAr,
  required: true,
  type: 'text',
});
const linkField = (
  labelAr: string,
  helpAr: string,
  required = true,
): ExpansionField => ({
  key: 'link',
  labelAr,
  helpAr,
  required,
  type: 'url',
});
const secretField = (
  labelAr: string,
  helpAr: string,
  required = false,
): ExpansionField => ({
  key: 'secret',
  labelAr,
  helpAr,
  required,
  secret: true,
  type: 'password',
});
const accountField = (labelAr: string, helpAr: string): ExpansionField => ({
  key: 'accountId',
  labelAr,
  helpAr,
  required: false,
  type: 'text',
});

export const EXPANSION_SERVICES: ExpansionServiceDef[] = [
  {
    id: 'domain',
    titleAr: 'الدومين الأساسي',
    purposeAr: 'العنوان اللي الناس تفتح منه التطبيق',
    currentProvider: 'GitHub Pages — لسه من غير دومين خاص',
    currentLink: 'https://ahmed99220022-create.github.io/diarb-negm/',
    status: 'active',
    critical: true,
    freezeAllowed: false,
    testKind: 'link',
    activationNoteAr:
      'التفعيل يثبت الدومين الجديد كعنوان أساسي بعد ما يرد بنجاح؛ ربط DNS وشهادة الأمان عند مزود الدومين لازم يكونوا جاهزين قبلها.',
    fields: [
      providerField(
        'اكتب اسم شركة الدومين أو الاستضافة، مثال Cloudflare أو Namecheap.',
      ),
      linkField(
        'الدومين أو الرابط الجديد — مطلوب',
        'الصق الدومين الجديد كاملًا ويبدأ بـ https، مثال https://example.com',
      ),
    ],
  },
  {
    id: 'frontend',
    titleAr: 'واجهة التطبيق',
    purposeAr: 'مكان نشر صفحات التطبيق اللي العميل يشوفها',
    currentProvider: 'GitHub Pages',
    currentLink: 'https://ahmed99220022-create.github.io/diarb-negm/',
    status: 'active',
    critical: true,
    freezeAllowed: false,
    testKind: 'link',
    activationNoteAr:
      'التفعيل يثبت رابط الواجهة الجديد بعد نجاح فتحه؛ السابق يفضل محفوظ للرجوع.',
    fields: [
      providerField('اكتب مزود نشر الواجهة الجديد.'),
      linkField(
        'رابط الواجهة الجديد — مطلوب',
        'الصق رابط الواجهة المنشورة ويبدأ بـ https.',
      ),
    ],
  },
  {
    id: 'frontend_mirror',
    titleAr: 'مرآة الواجهة',
    purposeAr: 'نسخة احتياطية سريعة من الواجهة',
    currentProvider: 'Cloudflare Pages',
    currentLink: 'https://diarb-negm.pages.dev',
    status: 'active',
    critical: false,
    freezeAllowed: true,
    testKind: 'link',
    activationNoteAr:
      'التفعيل يبدل المرآة للرابط الجديد بعد نجاح فتحه، والتجميد يوقف الاعتماد عليها من غير مسحها.',
    fields: [
      providerField('اكتب مزود المرآة الجديد.'),
      linkField(
        'رابط المرآة الجديد — مطلوب',
        'الصق رابط المرآة المنشورة ويبدأ بـ https.',
      ),
    ],
  },
  {
    id: 'backend',
    titleAr: 'الخادم والعمليات',
    purposeAr: 'تشغيل الطلبات والحسابات والمدفوعات وكل العمليات',
    currentProvider: 'Railway',
    currentLink: 'https://diarb-negm-production.up.railway.app',
    status: 'active',
    critical: true,
    freezeAllowed: false,
    testKind: 'backend_health',
    activationNoteAr:
      'التفعيل لا يتم إلا لو الخادم الجديد رد على فحص الصحة؛ تبديل حركة المستخدمين يتم في جولة نشر آمنة والسابق يفضل للرجوع. ولحماية كلمات السر، التطبيق لا يقبل أي خادم بديل إلا لو رابطه الدقيق مضاف لقائمة السماح في نسخة منشورة قبل التفعيل.',
    fields: [
      providerField('اكتب مزود الخادم الجديد، مثال Railway أو Render.'),
      linkField(
        'رابط الخادم الجديد — مطلوب',
        'الصق رابط الخادم من غير مسار إضافي، مثال https://api.example.com',
      ),
    ],
  },
  {
    id: 'database',
    titleAr: 'قاعدة البيانات الأساسية',
    purposeAr: 'حفظ الحسابات والطلبات والفلوس وكل البيانات',
    currentProvider: 'Supabase PostgreSQL',
    currentLink: null,
    status: 'active',
    critical: true,
    freezeAllowed: false,
    testKind: 'config',
    activationNoteAr:
      'رابط قاعدة البيانات سري ولا يظهر. التفعيل يجهز البديل المشفر؛ النقل الفعلي يتم في وقت هادي بعد نسخة احتياطية وفحص، ولا يوجد رجوع تلقائي للبيانات.',
    fields: [
      providerField('اكتب مزود قاعدة البيانات الجديد، مثال Supabase أو Aiven.'),
      secretField(
        'رابط الاتصال السري بقاعدة البيانات — مطلوب',
        'انسخه من لوحة مزود قاعدة البيانات. هيتحفظ مشفر ومش هيظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'database_fallback',
    titleAr: 'قاعدة البيانات البديلة',
    purposeAr: 'بديل جاهز لو الأساسية وقفت أو امتلأت',
    currentProvider: 'Aiven PostgreSQL — جاهزة وغير مفعلة',
    currentLink: null,
    status: 'standby',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'التفعيل يثبت البديلة الجاهزة؛ نقل البيانات الفعلي يتم بخطة نقل ونسخة احتياطية قبل أي تبديل.',
    fields: [
      providerField('اكتب مزود القاعدة البديلة.'),
      secretField(
        'رابط الاتصال السري بالقاعدة البديلة — مطلوب',
        'انسخه من لوحة المزود. هيتحفظ مشفر ومش هيظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'storage',
    titleAr: 'تخزين الصور والملفات',
    purposeAr: 'صور المنتجات والإيصالات والمستندات',
    currentProvider: 'Supabase Storage / داخل قاعدة البيانات',
    currentLink: null,
    status: 'active',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'التفعيل يجهز التخزين الجديد؛ نقل الصور القديمة يحتاج نسخ وفحص قبل إيقاف السابق.',
    fields: [
      providerField('اكتب مزود التخزين الجديد.'),
      linkField(
        'رابط التخزين — مطلوب',
        'الصق رابط خدمة التخزين من لوحة المزود ويبدأ بـ https.',
      ),
      accountField(
        'اسم الحاوية Bucket — اختياري',
        'انسخ اسم حاوية الصور والملفات لو المزود طلبها.',
      ),
      secretField(
        'مفتاح التخزين السري — مطلوب',
        'انسخه من لوحة المزود. هيتحفظ مشفر ومش هيظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'email',
    titleAr: 'البريد الإلكتروني',
    purposeAr: 'أكواد التفعيل واستعادة كلمة المرور والإشعارات',
    currentProvider: 'Gmail API — وSMTP بديل',
    currentLink: null,
    status: 'active',
    critical: true,
    freezeAllowed: false,
    testKind: 'config',
    activationNoteAr:
      'التفعيل يجهز مزود الإيميل الجديد بعد اكتمال بياناته؛ الإرسال الحقيقي يتبدل بعد اختبار وصول آمن.',
    fields: [
      providerField('اكتب مزود الإيميل الجديد.'),
      linkField(
        'رابط خدمة الإيميل — اختياري',
        'الصق رابط API أو اتركه فاضي لو المزود SMTP بس.',
        false,
      ),
      accountField(
        'إيميل الإرسال — اختياري',
        'اكتب الإيميل اللي الرسائل هتطلع منه لو المزود حدده.',
      ),
      secretField(
        'مفتاح أو كلمة سر الإيميل — مطلوب',
        'انسخها من لوحة مزود الإيميل. هتتحفظ مشفرة ومش هتظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'push',
    titleAr: 'إشعارات الموبايل والمتصفح',
    purposeAr: 'تنبيهات الطلبات والحجوزات والمدفوعات',
    currentProvider: 'Web Push بمفاتيح VAPID',
    currentLink: null,
    status: 'active',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'تسجيل وتجهيز بس: التفعيل والتجميد هنا لا يغيّران إرسال Push الفعلي (مفاتيح VAPID على الخادم هي الشغالة) — إيقاف Push فعليًا يتم من متغيرات الخادم.',
    fields: [
      providerField('اكتب مزود الإشعارات الجديد.'),
      accountField(
        'رقم المشروع Project ID — اختياري',
        'انسخه من لوحة مزود الإشعارات لو موجود.',
      ),
      secretField(
        'مفتاح الإشعارات السري — مطلوب',
        'انسخه من لوحة المزود. هيتحفظ مشفر ومش هيظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'maps',
    titleAr: 'الخرائط والموقع',
    purposeAr: 'عرض العناوين وفتح الاتجاهات وتحديد المواقع',
    currentProvider: 'خرائط SVG وروابط Google Maps',
    currentLink: 'https://www.google.com/maps',
    status: 'active',
    critical: false,
    freezeAllowed: true,
    testKind: 'link',
    activationNoteAr:
      'التفعيل يبدل رابط الخرائط الأساسي بعد نجاح فتحه؛ التجميد يخلي الخرائط الداخلية بس.',
    fields: [
      providerField('اكتب مزود الخرائط الجديد.'),
      linkField(
        'رابط الخرائط الجديد — مطلوب',
        'الصق رابط خدمة الخرائط ويبدأ بـ https.',
      ),
      secretField(
        'مفتاح الخرائط — اختياري',
        'الصقه بس لو المزود طلب مفتاح؛ هيتحفظ مشفر ومش هيظهر تاني.',
      ),
    ],
  },
  {
    id: 'whatsapp',
    titleAr: 'واتساب',
    purposeAr: 'رسائل واتساب للطلبات والتنبيهات',
    currentProvider: 'WhatsApp Business — مبني ومقفول',
    currentLink: null,
    status: 'off',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'التفعيل هنا يجهز بيانات واتساب بس؛ تشغيل/إيقاف الإرسال نفسه من خانة واتساب بعد ربط Meta — التجميد هنا تسجيل حالة ولا يوقف إرسالًا شغالًا.',
    fields: [
      providerField('اكتب مزود واتساب، غالبًا Meta WhatsApp Business.'),
      accountField(
        'رقم تعريف رقم الهاتف Phone Number ID — اختياري',
        'انسخه من WhatsApp Manager في Meta.',
      ),
      secretField(
        'توكن واتساب السري — مطلوب',
        'انسخه من Meta. هيتحفظ مشفر ومش هيظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'card_payment',
    titleAr: 'الدفع بالبطاقة',
    purposeAr: 'بوابة دفع البطاقة لكل المعاملات بعد تفعيلك',
    currentProvider: 'غير مربوطة — مقفولة ومخفية',
    currentLink: null,
    status: 'off',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'بيانات البوابة وتفعيلها من خانة الدفع بالبطاقة نفسها ومش هيظهر للعملاء من هنا؛ لكن التجميد هنا فعلي: بيوقف فتح صفحات دفع بطاقة جديدة فورًا حتى لو البوابة مفعّلة، وفك التجميد يرجّعها.',
    fields: [
      providerField('اكتب اسم بوابة البطاقة، مثال Kashier.'),
      linkField(
        'رابط لوحة البوابة — اختياري',
        'الصق رابط لوحة البوابة للرجوع السريع، من غير أي مفاتيح.',
        false,
      ),
    ],
  },
  {
    id: 'ai',
    titleAr: 'الذكاء الاصطناعي',
    purposeAr:
      'صور المنتجات بالذكاء الاصطناعي (المساعد والترجمة محليان بلا مزوّد)',
    currentProvider: 'غير مفعّل',
    currentLink: null,
    status: 'off',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'التجميد هنا يوقف توليد الصور فورًا حتى لو إعدادات الخادم مفعّلة. التفعيل الفعلي للتوليد يحتاج كمان ضبط متغيرات الخادم (AI_PRODUCT_IMAGE_*) — الخانة دي لوحدها مش بتشغّله. نشر الصورة المولدة بإقرار صاحبها استثناء محتاج اعتماد مالك موثق في متغيرات الخادم (AI_IMAGE_ATTESTATION_*: مين اعتمد وإمتى ونطاقه وانتهاؤه)؛ من غيره التوليد واقف قبل حرق الحصة، وإطفاء الاعتماد أو انتهاؤه يسحب الصور المنشورة. أي صورة مولدة تفضل مستنية موافقة التاجر قبل النشر.',
    fields: [
      providerField('اكتب مزود الذكاء الاصطناعي الجديد.'),
      linkField(
        'رابط خدمة الذكاء الاصطناعي — اختياري',
        'الصق رابط API لو المزود له رابط خاص.',
        false,
      ),
      accountField(
        'رقم الحساب أو النموذج — اختياري',
        'انسخ رقم الحساب أو اسم النموذج من لوحة المزود.',
      ),
      secretField(
        'مفتاح الذكاء الاصطناعي السري — مطلوب',
        'انسخه من لوحة المزود. هيتحفظ مشفر ومش هيظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'backup',
    titleAr: 'النسخ الاحتياطي',
    purposeAr: 'نسخ البيانات والرجوع وقت الطوارئ',
    currentProvider: 'نسخ داخل قاعدة البيانات — ليلي ويدوي',
    currentLink: null,
    status: 'active',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'التفعيل يجهز وجهة النسخ الجديدة؛ لا تعتبر النسخة الخارجية كاملة إلا بعد نجاح نسخ واسترجاع تجريبي.',
    fields: [
      providerField('اكتب مزود النسخ الاحتياطي الجديد.'),
      linkField(
        'رابط وجهة النسخ — مطلوب',
        'الصق رابط التخزين أو الخدمة ويبدأ بـ https.',
      ),
      accountField(
        'اسم الحاوية أو المجلد — اختياري',
        'اكتب اسم الحاوية أو المجلد اللي النسخ هتروح له.',
      ),
      secretField(
        'مفتاح النسخ الاحتياطي السري — مطلوب',
        'انسخه من لوحة المزود. هيتحفظ مشفر ومش هيظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'analytics',
    titleAr: 'التحليلات والمراقبة',
    purposeAr: 'قياس الاستخدام واكتشاف الأعطال',
    currentProvider: 'غير مفعّلة',
    currentLink: null,
    status: 'off',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'تسجيل وتجهيز بس: لا قياس شغال من الخانة دي، والتجميد لا يوقف أي قياس خارجي — ربط كود القياس خطوة خارجية.',
    fields: [
      providerField('اكتب مزود التحليلات أو المراقبة.'),
      linkField(
        'رابط الخدمة — اختياري',
        'الصق رابط لوحة الخدمة أو API لو موجود.',
        false,
      ),
      accountField('رقم المشروع Project ID — اختياري', 'انسخه من لوحة المزود.'),
      secretField(
        'مفتاح التحليلات السري — اختياري',
        'الصقه بس لو المزود طلبه؛ هيتحفظ مشفر ومش هيظهر تاني.',
      ),
    ],
  },
  {
    id: 'sms',
    titleAr: 'رسائل SMS',
    purposeAr: 'أكواد ورسائل موبايل عند الحاجة',
    currentProvider: 'غير مربوطة',
    currentLink: null,
    status: 'off',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'التفعيل يجهز مزود SMS؛ الإرسال الفعلي يحتاج ربط واختبار ورصيد عند المزود.',
    fields: [
      providerField('اكتب مزود رسائل SMS.'),
      linkField(
        'رابط خدمة SMS — اختياري',
        'الصق رابط API من لوحة المزود لو موجود.',
        false,
      ),
      accountField(
        'اسم المرسل Sender ID — اختياري',
        'اكتب اسم المرسل المعتمد عند المزود.',
      ),
      secretField(
        'مفتاح SMS السري — مطلوب',
        'انسخه من لوحة المزود. هيتحفظ مشفر ومش هيظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'code',
    titleAr: 'الكود والنشر',
    purposeAr: 'حفظ الكود ومتابعة النسخ والنشر',
    currentProvider: 'GitHub',
    currentLink: 'https://github.com/ahmed99220022-create/diarb-negm',
    status: 'active',
    critical: false,
    freezeAllowed: true,
    testKind: 'link',
    activationNoteAr:
      'التفعيل يثبت رابط الكود الجديد بعد نجاح فتحه؛ نقل المستودع نفسه يتم من مزود الكود.',
    fields: [
      providerField('اكتب مزود الكود الجديد.'),
      linkField(
        'رابط مستودع الكود — مطلوب',
        'الصق رابط المستودع ويبدأ بـ https.',
      ),
    ],
  },
  {
    id: 'offsite_backup',
    titleAr: 'النسخ الخارجي المشفر',
    purposeAr: 'نسخة مشفرة بره السيرفر للرجوع وقت الطوارئ',
    currentProvider: 'Backblaze B2 — Europe Central (eu-central-003)',
    currentLink: 'https://secure.backblaze.com/b2_buckets.htm',
    status: 'standby',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'التفعيل يجهز وجهة النسخ الخارجية؛ لا تعتبر كاملة إلا بعد أول نسخة توصل فعلًا واسترجاع تجريبي ناجح. مفتاح التشفير نفسه لا يظهر هنا أبدًا.',
    fields: [
      providerField('اكتب مزود النسخ الخارجي الجديد، مثال Backblaze B2.'),
      linkField(
        'رابط خدمة النسخ — مطلوب',
        'الصق رابط endpoint من لوحة المزود ويبدأ بـ https.',
      ),
      accountField(
        'اسم الحاوية Bucket والمنطقة — اختياري',
        'اكتب اسم الحاوية والمنطقة زي ما ظهروا في لوحة المزود.',
      ),
      secretField(
        'مفتاح النسخ الخارجي السري — مطلوب',
        'انسخه من لوحة المزود بمفتاح مقيد بالحاوية بس. هيتحفظ مشفر ومش هيظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'monitoring',
    titleAr: 'المراقبة والتنبيهات',
    purposeAr: 'فحص إن التطبيق شغال وتنبيه عند الوقوع',
    currentProvider: 'GitHub Actions — فحص كل 30 دقيقة',
    currentLink: 'https://github.com/ahmed99220022-create/diarb-negm/actions',
    status: 'active',
    critical: false,
    freezeAllowed: true,
    testKind: 'link',
    activationNoteAr:
      'التفعيل يثبت رابط المراقبة الجديد بعد نجاح فتحه؛ وصول تنبيه الفشل بالإيميل لازم يتجرب لوحده.',
    fields: [
      providerField('اكتب مزود المراقبة الجديد.'),
      linkField(
        'رابط لوحة المراقبة — مطلوب',
        'الصق رابط لوحة المراقبة ويبدأ بـ https.',
      ),
      secretField(
        'مفتاح المراقبة السري — اختياري',
        'الصقه بس لو المزود طلبه؛ هيتحفظ مشفر ومش هيظهر تاني.',
      ),
    ],
  },
  {
    id: 'redis_cache',
    titleAr: 'الكاش والطوابير Redis',
    purposeAr: 'تسريع التكرار وتوزيع الشغل عند كبر عدد المستخدمين',
    currentProvider: 'مقفول — كاش داخل الخادم بس',
    currentLink: null,
    status: 'off',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'التفعيل يجهز Redis؛ تشغيله الفعلي يحتاج ضبط متغيرات الخادم واختبار تعدد النسخ قبل الاعتماد عليه.',
    fields: [
      providerField('اكتب مزود Redis الجديد.'),
      secretField(
        'رابط اتصال Redis السري — مطلوب',
        'انسخه من لوحة المزود. هيتحفظ مشفر ومش هيظهر تاني.',
        true,
      ),
    ],
  },
  {
    id: 'ci_tests',
    titleAr: 'الاختبارات والنشر الآلي CI',
    purposeAr: 'تشغيل الاختبارات التقيلة قبل أي نشر',
    currentProvider: 'GitHub Actions وCircleCI',
    currentLink: 'https://github.com/ahmed99220022-create/diarb-negm/actions',
    status: 'active',
    critical: false,
    freezeAllowed: true,
    testKind: 'link',
    activationNoteAr:
      'التفعيل يثبت رابط الاختبارات الجديد بعد نجاح فتحه؛ نقل خطوات الاختبار نفسه يتم في مستودع الكود.',
    fields: [
      providerField('اكتب مزود الاختبارات الجديد.'),
      linkField(
        'رابط لوحة الاختبارات — مطلوب',
        'الصق رابط لوحة CI ويبدأ بـ https.',
      ),
    ],
  },
  {
    id: 'translation',
    titleAr: 'الترجمة عربي/إنجليزي',
    purposeAr: 'ترجمة المنتجات والخدمات حسب لغة الشاشة',
    currentProvider: 'ترجمة داخل التطبيق مع قاموس محلي',
    currentLink: null,
    status: 'active',
    critical: false,
    freezeAllowed: true,
    testKind: 'config',
    activationNoteAr:
      'التفعيل يجهز مزود ترجمة جديد؛ الأصل يفضل محفوظ، ولو الترجمة فشلت يظهر الأصل مع توضيح لغته. التجميد يوقف توليد ترجمات جديدة فعلًا ويعرض الأصل مع توضيح لغته.',
    fields: [
      providerField('اكتب مزود الترجمة الجديد.'),
      linkField(
        'رابط خدمة الترجمة — اختياري',
        'الصق رابط API لو المزود له رابط خاص.',
        false,
      ),
      secretField(
        'مفتاح الترجمة السري — اختياري',
        'الصقه بس لو المزود طلبه؛ هيتحفظ مشفر ومش هيظهر تاني.',
      ),
    ],
  },
];

// بيانات توضيحية لكل موقع/خدمة: التصنيف ولوحة المزود والبدائل وأسماء
// متغيرات الخادم بس — أسماء من غير أي قيم أو أسرار.
export const EXPANSION_SERVICE_META: Record<
  string,
  {
    categoryAr: string;
    dashboardLink: string | null;
    alternativesAr: string[];
    envVars: string[];
    autoApplyAr: string;
    externalStepAr: string;
  }
> = {
  domain: {
    categoryAr: 'العنوان والدومين',
    dashboardLink: 'https://nic.eu.org',
    alternativesAr: [
      'EU.org المجاني (منتظر)',
      'Cloudflare Registrar',
      'Namecheap',
    ],
    envVars: [],
    autoApplyAr:
      'الرابط يتحفظ ويظهر في اللوحة والروابط العامة بس — الواجهة لا تستهلكه كعنوان أساسي لحد نشر يربطه',
    externalStepAr:
      'ربط DNS وشهادة HTTPS عند مزود الدومين — خطوة خارجية لا تتم من هنا',
  },
  frontend: {
    categoryAr: 'الهوست والواجهة',
    dashboardLink:
      'https://github.com/ahmed99220022-create/diarb-negm/settings/pages',
    alternativesAr: ['Cloudflare Pages', 'Surge', 'Netlify'],
    envVars: [],
    autoApplyAr: 'الرابط الشغال وروابط الرجوع في اللوحة تتحدث فور التفعيل',
    externalStepAr:
      'نشر ملفات الواجهة على الهوست الجديد نفسه — خطوة نشر خارجية',
  },
  frontend_mirror: {
    categoryAr: 'الهوست والواجهة',
    dashboardLink: 'https://dash.cloudflare.com',
    alternativesAr: ['GitHub Pages', 'Surge', 'Netlify'],
    envVars: [],
    autoApplyAr: 'رابط المرآة في اللوحة والروابط العامة يتحدث فور التفعيل',
    externalStepAr: 'نشر نسخة الواجهة على المرآة الجديدة — خطوة نشر خارجية',
  },
  backend: {
    categoryAr: 'الهوست والخادم',
    dashboardLink: 'https://railway.com/dashboard',
    alternativesAr: ['Render', 'Koyeb', 'Fly.io'],
    envVars: ['DATABASE_URL', 'JWT_SECRET', 'NODE_ENV'],
    autoApplyAr:
      'الرابط يتحفظ في اللوحة والروابط العامة بس — الواجهة ترفض أي خادم خارج قائمة سماح نسخة منشورة، فالتطبيق لا يتبدل لحد نشر يضيف الرابط الدقيق للقائمة',
    externalStepAr:
      'تشغيل الخادم الجديد ومتغيراته عند المزود — خطوة خارجية قبل التفعيل',
  },
  database: {
    categoryAr: 'قاعدة البيانات',
    dashboardLink: 'https://supabase.com/dashboard',
    alternativesAr: ['Aiven PostgreSQL', 'Neon', 'Railway PostgreSQL'],
    envVars: ['DATABASE_URL'],
    autoApplyAr: 'البيانات تتحفظ مشفرة وجاهزة للنقل',
    externalStepAr:
      'نقل البيانات وضبط DATABASE_URL وإعادة تشغيل الخادم — خطوة خارجية مجدولة، لا تتم لوحدها',
  },
  database_fallback: {
    categoryAr: 'قاعدة البيانات',
    dashboardLink: 'https://console.aiven.io',
    alternativesAr: ['Neon', 'Supabase', 'Railway PostgreSQL'],
    envVars: ['DATABASE_URL'],
    autoApplyAr: 'البيانات تتحفظ مشفرة وجاهزة للنقل',
    externalStepAr: 'نقل البيانات والتبديل الفعلي — خطوة خارجية مجدولة',
  },
  storage: {
    categoryAr: 'التخزين والصور',
    dashboardLink: 'https://supabase.com/dashboard',
    alternativesAr: ['Backblaze B2', 'Cloudflare R2', 'داخل قاعدة البيانات'],
    envVars: ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'],
    autoApplyAr: 'البيانات تتحفظ مشفرة وجاهزة للربط',
    externalStepAr: 'نسخ الصور القديمة وضبط متغيرات التخزين — خطوة خارجية',
  },
  email: {
    categoryAr: 'التواصل',
    dashboardLink: 'https://console.cloud.google.com',
    alternativesAr: ['Brevo', 'Mailjet', 'SMTP أي مزود'],
    envVars: [
      'GMAIL_CLIENT_ID',
      'GMAIL_CLIENT_SECRET',
      'GMAIL_REFRESH_TOKEN',
      'SMTP_HOST',
    ],
    autoApplyAr: 'البيانات تتحفظ مشفرة وجاهزة للربط',
    externalStepAr:
      'ضبط متغيرات الإيميل على الخادم واختبار وصول حقيقي — خطوة خارجية',
  },
  push: {
    categoryAr: 'التواصل',
    dashboardLink: null,
    alternativesAr: ['Firebase Cloud Messaging', 'OneSignal'],
    envVars: ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'],
    autoApplyAr:
      'تسجيل حالة في اللوحة بس — التجميد لا يوقف إشعارات Push الفعلية',
    externalStepAr: 'مفاتيح VAPID على الخادم واشتراكات الأجهزة — خطوة خارجية',
  },
  maps: {
    categoryAr: 'الخرائط والموقع',
    dashboardLink: 'https://www.google.com/maps',
    alternativesAr: ['OpenStreetMap', 'Mapbox'],
    envVars: [],
    autoApplyAr: 'روابط الخرائط والاتجاهات في التطبيق تتحدث فور التفعيل',
    externalStepAr: 'لا خطوة خارجية لو الرابط عام؛ مفتاح API لو المزود طلبه',
  },
  whatsapp: {
    categoryAr: 'التواصل',
    dashboardLink: 'https://business.facebook.com/wa/manage',
    alternativesAr: ['Twilio WhatsApp', 'رسائل SMS'],
    envVars: ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID'],
    autoApplyAr:
      'تسجيل حالة في اللوحة بس — التجميد لا يوقف إرسال واتساب الفعلي',
    externalStepAr: 'ربط Meta وتشغيل الإرسال من خانة واتساب — خطوة خارجية',
  },
  card_payment: {
    categoryAr: 'المدفوعات',
    dashboardLink: null,
    alternativesAr: ['Kashier', 'Paymob', 'بوابة مستضافة عامة'],
    envVars: [],
    autoApplyAr:
      'تسجيل المزود في اللوحة، والتجميد فعلي: يوقف صفحات دفع بطاقة جديدة',
    externalStepAr:
      'بيانات البوابة وتفعيلها من خانة الدفع بالبطاقة — خطوة خارجية عند البوابة',
  },
  ai: {
    categoryAr: 'الذكاء الاصطناعي',
    dashboardLink: null,
    alternativesAr: ['Cloudflare Workers AI', 'Gemini', 'مزود صور آخر'],
    envVars: [],
    autoApplyAr: 'البيانات تتحفظ مشفرة وجاهزة للربط',
    externalStepAr: 'ضبط متغيرات المزود على الخادم — خطوة خارجية',
  },
  backup: {
    categoryAr: 'النسخ والاسترجاع',
    dashboardLink: null,
    alternativesAr: ['نسخ خارجي مشفر', 'نسخ يدوي من اللوحة'],
    envVars: ['PLATFORM_BACKUP_ENABLED', 'BACKUP_ENCRYPTION_REQUIRED'],
    autoApplyAr: 'البيانات تتحفظ مشفرة وجاهزة للربط',
    externalStepAr: 'جدولة النسخ واختبار استرجاع فعلي — خطوة خارجية',
  },
  analytics: {
    categoryAr: 'المراقبة والقياس',
    dashboardLink: null,
    alternativesAr: ['Plausible', 'Umami', 'Google Analytics'],
    envVars: [],
    autoApplyAr: 'تسجيل حالة في اللوحة بس — لا قياس فعلي يتوقف بالتجميد',
    externalStepAr: 'ربط كود القياس عند المزود — خطوة خارجية',
  },
  sms: {
    categoryAr: 'التواصل',
    dashboardLink: null,
    alternativesAr: ['Twilio', 'مزود SMS مصري', 'واتساب'],
    envVars: [],
    autoApplyAr: 'البيانات تتحفظ مشفرة وجاهزة للربط',
    externalStepAr: 'رصيد واسم مرسل معتمد عند المزود — خطوة خارجية',
  },
  code: {
    categoryAr: 'الكود والنشر',
    dashboardLink: 'https://github.com/ahmed99220022-create/diarb-negm',
    alternativesAr: ['GitLab', 'Bitbucket'],
    envVars: [],
    autoApplyAr: 'رابط الكود في اللوحة يتحدث فور التفعيل',
    externalStepAr: 'نقل المستودع نفسه عند مزود الكود — خطوة خارجية',
  },
  offsite_backup: {
    categoryAr: 'النسخ والاسترجاع',
    dashboardLink: 'https://secure.backblaze.com/b2_buckets.htm',
    alternativesAr: ['Cloudflare R2', 'Supabase Storage', 'أي تخزين S3'],
    envVars: [
      'BACKUP_OFFSITE_ENABLED',
      'BACKUP_OFFSITE_ENDPOINT',
      'BACKUP_OFFSITE_BUCKET',
      'BACKUP_OFFSITE_REGION',
      'BACKUP_OFFSITE_ACCESS_KEY_ID',
      'BACKUP_OFFSITE_SECRET_ACCESS_KEY',
    ],
    autoApplyAr: 'البيانات تتحفظ مشفرة وجاهزة للربط',
    externalStepAr:
      'ضبط متغيرات النسخ على الخادم وجدولة الرفع وأول استرجاع تجريبي — خطوة خارجية',
  },
  monitoring: {
    categoryAr: 'المراقبة والقياس',
    dashboardLink: 'https://github.com/ahmed99220022-create/diarb-negm/actions',
    alternativesAr: ['UptimeRobot', 'Better Stack', 'Healthchecks'],
    envVars: [],
    autoApplyAr: 'رابط المراقبة في اللوحة يتحدث فور التفعيل',
    externalStepAr:
      'إنشاء فحوصات المزود الجديد واختبار وصول تنبيه الفشل — خطوة خارجية',
  },
  redis_cache: {
    categoryAr: 'الأداء والتوسع',
    dashboardLink: null,
    alternativesAr: ['Upstash Redis', 'Redis Cloud', 'كاش داخل الخادم'],
    envVars: ['SCALE_REDIS_ENABLED', 'REDIS_URL'],
    autoApplyAr: 'البيانات تتحفظ مشفرة وجاهزة للربط',
    externalStepAr:
      'ضبط REDIS_URL وتفعيل SCALE_REDIS_ENABLED واختبار تعدد النسخ — خطوة خارجية',
  },
  ci_tests: {
    categoryAr: 'الكود والنشر',
    dashboardLink: 'https://github.com/ahmed99220022-create/diarb-negm/actions',
    alternativesAr: ['CircleCI', 'GitHub Actions', 'تشغيل محلي'],
    envVars: [],
    autoApplyAr: 'رابط الاختبارات في اللوحة يتحدث فور التفعيل',
    externalStepAr: 'نقل خطوات الاختبار للمزود الجديد — خطوة خارجية',
  },
  translation: {
    categoryAr: 'اللغة والمحتوى',
    dashboardLink: null,
    alternativesAr: ['قاموس محلي', 'مزود ترجمة API', 'ترجمة يدوية'],
    envVars: ['TRANSLATION_DISPLAY_POLICY'],
    autoApplyAr:
      'التجميد يوقف التوليد الجديد فورًا، والأصل محفوظ دائمًا مع توضيح لغته',
    externalStepAr: 'ضبط متغيرات مزود الترجمة على الخادم — خطوة خارجية',
  },
};
/* Coverage-card P1-1: honest effect per service — which freeze/
   activate actually changes runtime behaviour vs registration
   only (secret stored encrypted, never consumed). Shown in the
   owner view so no claim exceeds the wiring. */
export const EXPANSION_EFFECT_AR: Record<string, string> = {
  domain: 'تسجيل رابط عام ولوحة بس — لا تبديل عنوان فعلي من هنا',
  frontend: 'تسجيل رابط عام ولوحة بس — النشر خطوة خارجية',
  frontend_mirror: 'تسجيل رابط عام ولوحة بس — لا مستهلك فعلي للمرآة',
  backend:
    'تسجيل رابط وفحص صحة بس — التبديل يحتاج نشرًا يضيف المضيف لقائمة السماح',
  database: 'تسجيل سر مشفر بس — لا نقل ولا تبديل فعلي من هنا',
  database_fallback: 'تسجيل سر مشفر بس — لا تبديل فعلي من هنا',
  storage: 'تسجيل سر مشفر بس — التخزين الفعلي لا يتبدل من هنا',
  email: 'تسجيل سر مشفر بس — الإرسال الفعلي لا يتبدل من هنا',
  push: 'تسجيل حالة بس — التجميد لا يوقف Push الفعلي',
  maps: 'فعلي جزئيًا: رابط الخرائط يتبدل بس لو المضيف والمسار في قائمة السماح المنشورة، والتجميد يخلي الخرائط الداخلية بس',
  whatsapp: 'تسجيل حالة بس — التجميد لا يوقف إرسال واتساب الفعلي',
  card_payment:
    'فعلي: التجميد يوقف صفحات دفع بطاقة جديدة فورًا؛ التفعيل نفسه من خانة البطاقة',
  ai: 'فعلي جزئيًا: التجميد يوقف توليد الصور؛ السر المسجل لا يُستخدم والتشغيل من متغيرات الخادم',
  backup: 'تسجيل سر مشفر بس — النسخ الفعلي لا يتبدل من هنا',
  analytics: 'تسجيل حالة بس — لا قياس فعلي',
  sms: 'تسجيل سر مشفر بس — لا إرسال فعلي من هنا',
  code: 'تسجيل رابط عام ولوحة بس',
  offsite_backup: 'تسجيل سر مشفر بس — النسخ الخارجي الفعلي من متغيرات الخادم',
  monitoring: 'تسجيل رابط عام ولوحة بس',
  redis_cache: 'تسجيل سر مشفر بس — Redis الفعلي من متغيرات الخادم',
  ci_tests: 'تسجيل رابط عام ولوحة بس',
  translation:
    'فعلي جزئيًا: التجميد يوقف توليد ترجمات جديدة فورًا ويعرض الأصل مع توضيح لغته؛ مزود الترجمة المسجل لا يُستخدم والتشغيل من متغيرات الخادم',
};
const ACCOUNT_FIELDS: ExpansionField[] = [
  {
    key: 'accountEmail',
    labelAr: 'إيميل حساب الخدمة — اختياري',
    helpAr:
      'الإيميل المسجل به الحساب عند المزود. لتغييره: غيّره الأول من لوحة المزود (إعدادات الحساب)، وبعد تأكيد الإيميل الجديد اكتبه هنا واحفظ. لا تكتب كلمة السر هنا أبدًا.',
    required: false,
    type: 'email',
  },
  {
    key: 'accountMobile',
    labelAr: 'رقم موبايل حساب الخدمة — اختياري',
    helpAr:
      'رقم الموبايل المرتبط بالحساب عند المزود للتحقق والاسترداد. لتغييره: حدّثه الأول من لوحة المزود وأكد الكود اللي هيوصلك، وبعدها اكتب الرقم الجديد هنا واحفظ.',
    required: false,
    type: 'tel',
  },
];

interface ExpansionConfig {
  provider: string;
  link: string | null;
  accountId: string | null;
  accountEmail?: string | null;
  accountMobile?: string | null;
  secretEncrypted: string | null;
  secretPresent: boolean;
  fingerprint: string;
  savedAt: string;
  activatedAt?: string | null;
}
interface ExpansionServiceState {
  account?: { email: string | null; mobile: string | null } | null;
  active?: ExpansionConfig | null;
  previous?: ExpansionConfig | null;
  draft?: ExpansionConfig | null;
  frozen?: boolean;
  lastTest?: {
    ok: boolean;
    at: string;
    fingerprint: string;
    messageAr: string;
  } | null;
  version?: number;
}
interface ExpansionStore {
  services: Record<string, ExpansionServiceState>;
}

export class ExpansionDraftDto {
  @IsString() @MaxLength(64) serviceId!: string;
  @IsOptional() @IsString() @MaxLength(160) provider?: string;
  @IsOptional() @IsString() @MaxLength(2048) link?: string;
  @IsOptional() @IsString() @MaxLength(512) accountId?: string;
  @IsOptional() @IsString() @MaxLength(254) accountEmail?: string;
  @IsOptional() @IsString() @MaxLength(32) accountMobile?: string;
  @IsOptional() @IsString() @MaxLength(4096) secret?: string;
  @IsOptional() @IsBoolean() clearAccount?: boolean;
}
export class ExpansionActionDto {
  @IsString() @MaxLength(64) serviceId!: string;
  @IsOptional() @IsObject() draft?: Record<string, unknown>;
  // Coverage-card P1-2: without the decorator the global
  // whitelist ValidationPipe stripped frozen:false, so unfreeze
  // always arrived as freeze.
  @IsOptional() @IsBoolean() frozen?: boolean;
}
/** Coverage-API P2-6: freeze body as a real DTO class (was an
 *  intersection type the global whitelist pipe could not see). */
export class ExpansionFreezeDto extends ExpansionActionDto {
  @IsOptional() @IsBoolean() declare frozen?: boolean;
}

function clean(v: unknown, max = 2048): string | null {
  const s = (
    typeof v === 'string' ||
    typeof v === 'number' ||
    typeof v === 'bigint' ||
    typeof v === 'boolean'
      ? String(v)
      : ''
  ).trim();
  return s ? s.slice(0, max) : null;
}
function normalizeLink(raw: string | null, serviceId: string): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (serviceId === 'domain' && !/^https?:\/\//i.test(value))
    value = 'https://' + value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestException(
      'الرابط شكله مش مظبوط — الصقه كاملًا ويبدأ بـ https',
    );
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !url.hostname.includes('.')
  ) {
    throw new BadRequestException(
      'الرابط لازم يكون عامًا ويبدأ بـ https ومن غير اسم مستخدم أو كلمة سر',
    );
  }
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}
function encryptSecret(secret: string): string {
  const key = cardGatewayMasterKey();
  if (!key)
    throw new BadRequestException(
      'مفتاح تشفير الخادم مش مضبوط — السر ما اتحفظش',
    );
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, {
    authTagLength: 16,
  });
  cipher.setAAD(AAD);
  const ct = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return [
    'v1',
    nonce.toString('base64'),
    ct.toString('base64'),
    cipher.getAuthTag().toString('base64'),
  ].join('.');
}
export function decryptSecret(blob: string | null): string | null {
  if (!blob) return null;
  const key = cardGatewayMasterKey();
  if (!key) return null;
  try {
    const [v, nonce, ct, tag] = blob.split('.');
    if (v !== 'v1') return null;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(nonce, 'base64'),
      { authTagLength: 16 },
    );
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(ct, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}
function fingerprint(
  cfg: Omit<ExpansionConfig, 'fingerprint' | 'savedAt' | 'activatedAt'>,
): string {
  return createHash('sha256')
    .update(JSON.stringify(cfg))
    .digest('hex')
    .slice(0, 24);
}
function publicConfig(cfg?: ExpansionConfig | null) {
  if (!cfg) return null;
  return {
    provider: cfg.provider,
    link: cfg.link,
    accountId: cfg.accountId,
    accountEmail: cfg.accountEmail ?? null,
    accountMobile: cfg.accountMobile ?? null,
    secretPresent: cfg.secretPresent,
    // P2-7: a rotated encryption key leaves secretPresent true
    // but the blob undecryptable — surface that honestly.
    secretReadable: cfg.secretPresent
      ? decryptSecret(cfg.secretEncrypted) !== null
      : false,
    savedAt: cfg.savedAt,
    activatedAt: cfg.activatedAt ?? null,
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
}

@Injectable()
export class ExpansionCenterService {
  constructor(
    @InjectRepository(AppConfig) private config: Repository<AppConfig>,
    @InjectRepository(AuditLog) private audit: Repository<AuditLog>,
    @InjectRepository(User) private users: Repository<User>,
    @InjectDataSource() private ds: DataSource,
    @Optional()
    @Inject(EXPANSION_CENTER_FETCH)
    private fetchFn?: (
      url: string,
    ) => Promise<{ status: number; body: string }>,
  ) {}

  private def(serviceId: string): ExpansionServiceDef {
    const def = EXPANSION_SERVICES.find((s) => s.id === serviceId);
    if (!def)
      throw new BadRequestException('الخدمة دي مش موجودة في مركز التحكم');
    return def;
  }
  private async assertOwner(user: AuthedUser, stepUp = false): Promise<void> {
    const db = user?.id
      ? await this.users.findOne({ where: { id: user.id } })
      : null;
    // Ahmed the Platform Owner alone: DB role admin AND the owner
    // email. Another admin account, or a platform employee granted
    // admin.config (which passes the route guard), is still refused
    // here — the grant stays valid for other config areas, it just
    // never opens the servers control centre.
    if (
      !db ||
      db.role !== 'admin' ||
      (db.email ?? '').trim().toLowerCase() !== platformOwnerEmail()
    )
      throw new ForbiddenException('مركز تحكم التوسع لمالك المنصة بس');
    if (stepUp) await assertStepUpFor(this.ds, user.id, user.sid ?? null);
  }
  private async readStore(): Promise<ExpansionStore> {
    return (await this.readStoreCas()).store;
  }
  /** Read + the exact stored value, canonicalised, as the CAS token
   *  writeStore compares against. Mutators must use this pair: the
   *  store is one JSON row, so a plain read-modify-write loses a
   *  concurrent tab/replica update to a DIFFERENT service. */
  private async readStoreCas(): Promise<{
    store: ExpansionStore;
    expected: string;
  }> {
    const row = await this.config.findOne({
      where: { key: EXPANSION_CENTER_KEY },
    });
    const value = row?.value as ExpansionStore | undefined;
    return {
      // Deep clone: mutators assign into store.services, and that
      // must never alias the stored row value the CAS token was
      // captured from.
      store: {
        services:
          value?.services && typeof value.services === 'object'
            ? structuredClone(value.services)
            : {},
      },
      expected: canonicalJson(row?.value ?? null),
    };
  }
  /** Advisory-lock + CAS write (Hassan P0): one transaction takes
   *  pg_advisory_xact_lock (app_config.key has no unique constraint,
   *  so first creation needs serialising too), locks the row(s)
   *  FOR UPDATE, and refuses 409 if the stored value no longer
   *  equals what the caller read — the caller re-reads/re-previews
   *  instead of silently overwriting the other writer. Duplicate
   *  rows (pre-existing) are healed to the same value. */
  private async writeStore(
    store: ExpansionStore,
    expected: string,
  ): Promise<void> {
    await this.ds.transaction(async (mgr) => {
      await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        'expansion_center_store',
      ]);
      const locked = await mgr.query<Array<{ id: string; value: unknown }>>(
        'SELECT id, value FROM app_config WHERE key = $1 FOR UPDATE',
        [EXPANSION_CENTER_KEY],
      );
      const current = canonicalJson(locked[0]?.value ?? null);
      if (current !== expected)
        throw new ConflictException(
          'بيانات سيرفرات التحكم اتغيرت من مكان تاني — حدّث الصفحة وعاين من جديد',
        );
      const cfgRepo = mgr.getRepository(AppConfig);
      if (locked.length) {
        for (const row of locked)
          await cfgRepo.update({ id: row.id }, { value: store });
      } else {
        await cfgRepo.save(
          cfgRepo.create({ key: EXPANSION_CENTER_KEY, value: store }),
        );
      }
    });
  }
  private async log(
    actorId: string,
    action: string,
    serviceId: string,
    details: Record<string, unknown> = {},
  ) {
    const actor = await this.users.findOne({ where: { id: actorId } });
    await this.audit.save(
      this.audit.create({
        actorId,
        actorName: actor?.fullName ?? null,
        action,
        resourceType: 'expansion_center',
        resourceId: serviceId,
        details,
      }),
    );
  }
  private view(def: ExpansionServiceDef, state: ExpansionServiceState = {}) {
    const active = state.active ?? null;
    const status = state.frozen ? 'frozen' : active ? 'active' : def.status;
    return {
      id: def.id,
      titleAr: def.titleAr,
      purposeAr: def.purposeAr,
      currentProvider: active?.provider ?? def.currentProvider,
      currentLink: active?.link ?? def.currentLink,
      status,
      statusAr:
        status === 'active'
          ? 'شغال'
          : status === 'frozen'
            ? 'مجمّد'
            : status === 'standby'
              ? 'جاهز وغير مفعّل'
              : 'مقفول',
      critical: def.critical,
      freezeAllowed: def.freezeAllowed,
      activationNoteAr: def.activationNoteAr,
      categoryAr: EXPANSION_SERVICE_META[def.id]?.categoryAr ?? 'خدمة خارجية',
      dashboardLink: EXPANSION_SERVICE_META[def.id]?.dashboardLink ?? null,
      alternativesAr: EXPANSION_SERVICE_META[def.id]?.alternativesAr ?? [],
      envVars: EXPANSION_SERVICE_META[def.id]?.envVars ?? [],
      autoApplyAr: EXPANSION_SERVICE_META[def.id]?.autoApplyAr ?? '',
      effectAr: EXPANSION_EFFECT_AR[def.id] ?? 'تسجيل حالة في اللوحة بس',
      frozen: state.frozen === true,
      externalStepAr: EXPANSION_SERVICE_META[def.id]?.externalStepAr ?? '',
      fields: [...ACCOUNT_FIELDS, ...def.fields],
      accountEmail: state.account?.email ?? active?.accountEmail ?? null,
      accountMobile: state.account?.mobile ?? active?.accountMobile ?? null,
      active: publicConfig(active),
      previous: publicConfig(state.previous),
      draft: publicConfig(state.draft),
      lastTest: state.lastTest ?? null,
      canActivate:
        !!state.draft &&
        state.lastTest?.ok === true &&
        state.lastTest.fingerprint === state.draft.fingerprint,
      version: state.version ?? 0,
    };
  }
  private async statusView(store?: ExpansionStore) {
    const s = store ?? (await this.readStore());
    return {
      services: EXPANSION_SERVICES.map((def) =>
        this.view(def, s.services[def.id]),
      ),
    };
  }
  async getStatus(user: AuthedUser) {
    await this.assertOwner(user, true);
    return this.statusView();
  }
  /** Action-registry preview for provider.activate / provider.rollback:
   *  read-only owner view of what would change, plus the live-state
   *  fingerprint components the executor binds into the preview hash
   *  (service version + draft/active/previous fingerprints + test
   *  verdict). Any edit after preview changes the hash and the
   *  executor refuses the stale preview. No secret ever leaves here:
   *  publicConfig exposes secretPresent only. */
  async previewProviderAction(
    user: AuthedUser,
    serviceId: string,
    kind: 'activate' | 'rollback',
    preparePermission?: string,
  ): Promise<{
    data: Record<string, unknown>;
    state: Record<string, unknown>;
  }> {
    // Delegate-prepare (2026-12-21): a registry preparer holding the
    // explicit preparePermission may PREVIEW; execution stays
    // owner-only in activate/rollback. Without a prepare grant this
    // is the owner alone, exactly as before. The grant is
    // re-verified here — never trusted from the caller.
    if (preparePermission) {
      await assertExplicitPrepare(this.ds, user, preparePermission);
    } else {
      await this.assertOwner(user, true);
    }
    const def = this.def(serviceId);
    const store = await this.readStore();
    const state = store.services[def.id] ?? {};
    const view = this.view(def, state);
    const data: Record<string, unknown> =
      kind === 'activate'
        ? {
            serviceId: def.id,
            titleAr: def.titleAr,
            currentProvider: view.currentProvider,
            currentLink: view.currentLink,
            draft: view.draft,
            canActivate: view.canActivate,
            lastTest: view.lastTest,
            autoApplyAr: view.autoApplyAr,
            externalStepAr: view.externalStepAr,
          }
        : {
            serviceId: def.id,
            titleAr: def.titleAr,
            currentProvider: view.currentProvider,
            currentLink: view.currentLink,
            active: view.active,
            previous: view.previous,
            canRollback: !!state.previous,
          };
    if (preparePermission) {
      // P2-1: delegate preview must not leak provider-account
      // recovery data (account email/mobile, link, fingerprint).
      const redact = (cfg: unknown) =>
        cfg && typeof cfg === 'object'
          ? {
              provider: (cfg as { provider?: unknown }).provider ?? null,
              secretPresent:
                (cfg as { secretPresent?: unknown }).secretPresent === true,
              savedAt: (cfg as { savedAt?: unknown }).savedAt ?? null,
            }
          : null;
      if ('draft' in data) data.draft = redact(data.draft);
      if ('active' in data) data.active = redact(data.active);
      if ('previous' in data) data.previous = redact(data.previous);
      data.currentLink = null;
    }
    return {
      data,
      state: {
        kind,
        serviceId: def.id,
        version: state.version ?? 0,
        frozen: state.frozen === true,
        draftFingerprint: state.draft?.fingerprint ?? null,
        activeFingerprint: state.active?.fingerprint ?? null,
        previousFingerprint: state.previous?.fingerprint ?? null,
        lastTestOk: state.lastTest?.ok ?? null,
        lastTestFingerprint: state.lastTest?.fingerprint ?? null,
      },
    };
  }
  private buildDraft(
    def: ExpansionServiceDef,
    dto: ExpansionDraftDto,
    existing?: ExpansionConfig | null,
  ): ExpansionConfig {
    const provider = clean(dto.provider, 160);
    if (!provider)
      throw new BadRequestException('اكتب اسم المزود الجديد جنب خانته');
    const link = normalizeLink(clean(dto.link), def.id);
    const accountId = clean(dto.accountId, 512);
    // Adv 2026-12-22: same rule as the secret below — the previous
    // provider's account email/mobile must not silently attach to a
    // different provider's draft.
    const sameProviderEarly =
      !!existing &&
      existing.provider.trim().toLowerCase() === provider.toLowerCase();
    const accountEmail =
      clean(dto.accountEmail, 254) ??
      (sameProviderEarly ? (existing?.accountEmail ?? null) : null);
    if (accountEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(accountEmail))
      throw new BadRequestException(
        'إيميل حساب الخدمة شكله مش مظبوط — راجعه واحفظ تاني',
      );
    const accountMobile =
      clean(dto.accountMobile, 32)?.replace(/[\s-]/g, '') ??
      (sameProviderEarly ? (existing?.accountMobile ?? null) : null);
    if (accountMobile && !/^\+?[0-9]{8,15}$/.test(accountMobile))
      throw new BadRequestException(
        'رقم موبايل حساب الخدمة شكله مش مظبوط — اكتبه بأرقام بس مع كود الدولة لو بره مصر',
      );
    const secret = clean(dto.secret, 4096);
    // P2-6: a blank secret may only carry over for the SAME
    // provider — changing provider with a blank secret used to
    // silently attach the previous provider's secret to the new
    // one. A provider change requires a fresh secret (or none,
    // when the field is optional).
    const sameProvider =
      !!existing &&
      existing.provider.trim().toLowerCase() === provider.toLowerCase();
    const carriedSecret =
      !secret && sameProvider ? (existing?.secretEncrypted ?? null) : null;
    for (const field of def.fields) {
      if (!field.required) continue;
      if (field.key === 'link' && !link)
        throw new BadRequestException(`خانة «${field.labelAr}» مطلوبة`);
      if (field.key === 'secret' && !secret && !carriedSecret) {
        throw new BadRequestException(
          existing && !sameProvider
            ? `غيّرت المزود — الصق سر المزود الجديد في خانة «${field.labelAr}» (سر المزود السابق لا ينتقل)`
            : `خانة «${field.labelAr}» مطلوبة`,
        );
      }
    }
    const base = {
      provider,
      link,
      accountId,
      accountEmail,
      accountMobile,
      secretEncrypted: secret ? encryptSecret(secret) : carriedSecret,
      secretPresent: !!(secret || carriedSecret),
    };
    return {
      ...base,
      fingerprint: fingerprint(base),
      savedAt: new Date().toISOString(),
      activatedAt: null,
    };
  }
  async saveAccount(user: AuthedUser, dto: ExpansionDraftDto) {
    await this.assertOwner(user, true);
    const def = this.def(dto.serviceId);
    const email = clean(dto.accountEmail, 254);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new BadRequestException(
        'إيميل حساب الخدمة شكله مش مظبوط — راجعه واحفظ تاني',
      );
    const mobile = clean(dto.accountMobile, 32)?.replace(/[\s-]/g, '') ?? null;
    if (mobile && !/^\+?[0-9]{8,15}$/.test(mobile))
      throw new BadRequestException(
        'رقم موبايل حساب الخدمة شكله مش مظبوط — اكتبه بأرقام بس مع كود الدولة لو بره مصر',
      );
    const { store, expected } = await this.readStoreCas();
    const state = store.services[def.id] ?? {};
    // P2-6: blank fields preserve the saved account (a save with
    // empty boxes used to wipe recovery email/mobile); clearing
    // requires the explicit clearAccount flag.
    const nextAccount = dto.clearAccount
      ? { email: null, mobile: null }
      : {
          email: email ?? state.account?.email ?? null,
          mobile: mobile ?? state.account?.mobile ?? null,
        };
    store.services[def.id] = {
      ...state,
      account: nextAccount,
      version: (state.version ?? 0) + 1,
    };
    await this.writeStore(store, expected);
    await this.log(user.id, 'expansion_center.account_saved', def.id, {
      hasEmail: !!nextAccount.email,
      hasMobile: !!nextAccount.mobile,
      cleared: dto.clearAccount === true,
    });
    return this.statusView(store);
  }
  async saveDraft(user: AuthedUser, dto: ExpansionDraftDto) {
    await this.assertOwner(user, true);
    const def = this.def(dto.serviceId);
    const { store, expected } = await this.readStoreCas();
    const state = store.services[def.id] ?? {};
    const draft = this.buildDraft(def, dto, state.draft ?? state.active);
    store.services[def.id] = {
      ...state,
      draft,
      lastTest: null,
      version: (state.version ?? 0) + 1,
    };
    await this.writeStore(store, expected);
    await this.log(user.id, 'expansion_center.draft_saved', def.id, {
      provider: draft.provider,
      hasLink: !!draft.link,
      secretPresent: draft.secretPresent,
    });
    return this.statusView(store);
  }
  private async probe(
    def: ExpansionServiceDef,
    cfg: ExpansionConfig,
  ): Promise<{ ok: boolean; messageAr: string }> {
    if (def.testKind === 'config') {
      const missing = def.fields.filter(
        (f) =>
          f.required &&
          ((f.key === 'link' && !cfg.link) ||
            (f.key === 'secret' && !cfg.secretPresent)),
      );
      if (missing.length)
        return {
          ok: false,
          messageAr: 'البيانات المطلوبة ناقصة — راجع الخانات اللي جنبها مطلوب.',
        };
      // P2-7/P2-9: presence is not validity. The stored secret
      // must actually decrypt (key rotation) and match the
      // service's expected shape — a database secret of "x" or a
      // random Redis string used to pass and activate.
      if (cfg.secretPresent) {
        const plain = decryptSecret(cfg.secretEncrypted);
        if (plain === null)
          return {
            ok: false,
            messageAr:
              'السر المحفوظ مش قابل للفك (مفتاح التشفير اتغير غالبًا) — الصقه من جديد واحفظ واختبر.',
          };
        const shapeOk =
          def.id === 'database' || def.id === 'database_fallback'
            ? /^postgres(ql)?:\/\/.+/.test(plain)
            : def.id === 'redis_cache'
              ? /^rediss?:\/\/.+/.test(plain)
              : plain.trim().length >= 8;
        if (!shapeOk)
          return {
            ok: false,
            messageAr:
              'شكل السر مش مطابق للخدمة دي — انسخه كاملًا من لوحة المزود واحفظ واختبر تاني.',
          };
      }
      return {
        ok: true,
        messageAr:
          'البيانات كاملة الشكل ومحفوظة مشفرة وقابلة للفك. ده اختبار إعداد بس — لا اتصال فعلي بالمزود — والتشغيل الفعلي يتبع ملحوظة الخدمة.',
      };
    }
    if (!cfg.link)
      return { ok: false, messageAr: 'الصق الرابط الجديد الأول وبعدها اختبر.' };
    const target =
      def.testKind === 'backend_health'
        ? cfg.link.replace(/\/$/, '') + '/health'
        : cfg.link;
    try {
      const result = this.fetchFn
        ? await this.fetchFn(target)
        : await fetchPinnedPublicUrl(target, {
            timeoutMs: 8000,
            maxBytes: 64 * 1024,
            // Adv5-sec P2-3: loopback-literal target required too.
            allowLoopback: loopbackEscapeAllowed(
              target,
              isLocalDevEnv() && process.env.LOCAL_DEV === 'true',
            ),
          }).then((r) => ({ status: r.status, body: r.body.toString('utf8') }));
      if (def.testKind === 'backend_health') {
        let body: unknown = null;
        try {
          body = JSON.parse(result.body) as unknown;
        } catch {
          body = null;
        }
        const healthy =
          !!body &&
          typeof body === 'object' &&
          (body as { status?: unknown }).status === 'ok';
        return result.status >= 200 && result.status < 300 && healthy
          ? { ok: true, messageAr: 'الخادم الجديد رد على فحص الصحة بنجاح.' }
          : {
              ok: false,
              messageAr:
                'الخادم الجديد ما ردش بصحة سليمة — الشغال الحالي ما اتغيرش.',
            };
      }
      // P2-9: a 3xx is NOT success — redirects are never
      // followed, so a link bouncing anywhere used to pass.
      if (result.status >= 300 && result.status < 400)
        return {
          ok: false,
          messageAr:
            'الرابط الجديد بيحوّل لمكان تاني (redirect) — الصق الرابط النهائي المباشر واختبره، والشغال الحالي ما اتغيرش.',
        };
      return result.status >= 200 && result.status < 300
        ? { ok: true, messageAr: 'الرابط الجديد فتح ورد بنجاح.' }
        : {
            ok: false,
            messageAr: 'الرابط الجديد ما ردش بنجاح — الشغال الحالي ما اتغيرش.',
          };
    } catch {
      return {
        ok: false,
        messageAr:
          'ماقدرناش نوصل للرابط الجديد — راجعه وحاول تاني، والشغال الحالي ما اتغيرش.',
      };
    }
  }
  async test(user: AuthedUser, dto: ExpansionActionDto) {
    await this.assertOwner(user, true);
    assertProbeRateLimit('expansion-test', user.id);
    const def = this.def(dto.serviceId);
    const { store, expected } = await this.readStoreCas();
    const state = store.services[def.id] ?? {};
    if (!state.draft)
      throw new BadRequestException('اكتب البديل واحفظه الأول، وبعدها اختبره');
    const result = await this.probe(def, state.draft);
    store.services[def.id] = {
      ...state,
      lastTest: {
        ok: result.ok,
        at: new Date().toISOString(),
        fingerprint: state.draft.fingerprint,
        messageAr: result.messageAr,
      },
    };
    await this.writeStore(store, expected);
    await this.log(user.id, 'expansion_center.tested', def.id, {
      provider: state.draft.provider,
      ok: result.ok,
    });
    return {
      ...(await this.statusView(store)),
      testOk: result.ok,
      testMessageAr: result.messageAr,
    };
  }
  async activate(user: AuthedUser, dto: ExpansionActionDto) {
    await this.assertOwner(user, true);
    const def = this.def(dto.serviceId);
    const { store, expected } = await this.readStoreCas();
    const state = store.services[def.id] ?? {};
    if (!state.draft)
      throw new BadRequestException('اكتب البديل واحفظه واختبره الأول');
    if (
      !state.lastTest?.ok ||
      state.lastTest.fingerprint !== state.draft.fingerprint
    ) {
      throw new BadRequestException(
        'لازم اختبار البديل ينجح بنفس البيانات قبل التفعيل — الشغال الحالي ما اتغيرش',
      );
    }
    const previous = state.active ?? {
      provider: def.currentProvider,
      link: def.currentLink,
      accountId: null,
      secretEncrypted: null,
      secretPresent: false,
      fingerprint: 'initial-' + def.id,
      savedAt: new Date().toISOString(),
      activatedAt: null,
    };
    store.services[def.id] = {
      ...state,
      previous,
      active: { ...state.draft, activatedAt: new Date().toISOString() },
      draft: null,
      // P2-6: activation no longer silently unfreezes — a frozen
      // service stays frozen until the owner unfreezes it.
      frozen: state.frozen === true,
      version: (state.version ?? 0) + 1,
    };
    await this.writeStore(store, expected);
    await this.log(user.id, 'expansion_center.activated', def.id, {
      provider: state.draft.provider,
      hasLink: !!state.draft.link,
      frozenPreserved: state.frozen === true,
    });
    return this.statusView(store);
  }
  async freeze(user: AuthedUser, dto: ExpansionActionDto) {
    await this.assertOwner(user, true);
    const def = this.def(dto.serviceId);
    // Adv 2026-12-22: only FREEZING a critical service is blocked.
    // Unfreezing must always work — a frozen critical service
    // (legacy/corrupt/manual state) was otherwise unrecoverable
    // from the control centre.
    if (!def.freezeAllowed && dto.frozen !== false) {
      throw new BadRequestException(
        'الخدمة دي أساسية وتجميدها هيكسر التطبيق — تقدر تختبر بديل وتفعّله أو ترجع للسابق بس',
      );
    }
    const { store, expected } = await this.readStoreCas();
    const state = store.services[def.id] ?? {};
    const frozen = dto.frozen !== false;
    store.services[def.id] = {
      ...state,
      frozen,
      version: (state.version ?? 0) + 1,
    };
    await this.writeStore(store, expected);
    // Coverage TR-P2-4: freezing translation stops new automatic
    // generation immediately in this process (subscriber refreshes
    // the same cache from app_config on every save).
    if (def.id === 'translation') setTranslationFrozenCache(frozen);
    await this.log(
      user.id,
      frozen ? 'expansion_center.frozen' : 'expansion_center.unfrozen',
      def.id,
      {},
    );
    return this.statusView(store);
  }
  async rollback(user: AuthedUser, dto: ExpansionActionDto) {
    await this.assertOwner(user, true);
    const def = this.def(dto.serviceId);
    const { store, expected } = await this.readStoreCas();
    const state = store.services[def.id] ?? {};
    if (!state.previous)
      throw new BadRequestException('مفيش سابق محفوظ نرجع له');
    store.services[def.id] = {
      ...state,
      active: state.previous.fingerprint.startsWith('initial-')
        ? null
        : state.previous,
      previous: state.active ?? null,
      frozen: state.frozen === true,
      version: (state.version ?? 0) + 1,
    };
    await this.writeStore(store, expected);
    await this.log(user.id, 'expansion_center.rolled_back', def.id, {
      provider: state.previous.provider,
      frozenPreserved: state.frozen === true,
    });
    return this.statusView(store);
  }
  /** روابط عامة بس لبدء الواجهة — بلا أسرار وبلا روابط داخلية. */
  async publicLinks(): Promise<
    Record<string, { provider: string; link: string | null; frozen: boolean }>
  > {
    const store = await this.readStore();
    const out: Record<
      string,
      { provider: string; link: string | null; frozen: boolean }
    > = {};
    for (const def of EXPANSION_SERVICES) {
      // Adv 2026-12-22: same public allowlist as
      // expansionPublicLinks — internal services (database,
      // storage, email...) must never surface here even if a
      // future caller wires this method to a public route.
      if (!EXPANSION_PUBLIC_ALLOWLIST.has(def.id)) continue;
      const state = store.services[def.id];
      if (!state?.active && !state?.frozen) continue;
      out[def.id] = {
        provider: state.active?.provider ?? def.currentProvider,
        link: state.active?.link ?? def.currentLink,
        frozen: state.frozen === true,
      };
    }
    return out;
  }
}

/* قائمة سماح النشر العلني (P2 2026-12-18): خدمات عامة بس تظهر في
   public-settings. الداخلية (قاعدة/نسخ/Redis/إيميل/تخزين...) لا
   يظهر اسم مزودها ولا رابطها ولا تجميدها لأي زائر. */
export const EXPANSION_PUBLIC_ALLOWLIST = new Set([
  'domain',
  'frontend',
  'frontend_mirror',
  'backend',
  'maps',
  'code',
  'monitoring',
  'ci_tests',
]);
export async function expansionPublicLinks(config: Repository<AppConfig>) {
  const row = await config.findOne({ where: { key: EXPANSION_CENTER_KEY } });
  const services = (row?.value as ExpansionStore | undefined)?.services ?? {};
  const out: Record<
    string,
    { provider: string; link: string | null; frozen: boolean }
  > = {};
  for (const def of EXPANSION_SERVICES) {
    if (!EXPANSION_PUBLIC_ALLOWLIST.has(def.id)) continue;
    const state = services[def.id];
    if (!state?.active && !state?.frozen) continue;
    out[def.id] = {
      provider: state.active?.provider ?? def.currentProvider,
      link: state.active?.link ?? def.currentLink,
      frozen: state.frozen === true,
    };
  }
  return out;
}

/** هل جمّد المالك خانة AI في مركز التوسع؟ مسار توليد الصور يفحص
 *  هذا قبل أي شبكة (P1-2) — التجميد يوقف فعلًا، لا مجرد عرض. */
export async function expansionTranslationFrozen(
  config: Repository<AppConfig>,
): Promise<boolean> {
  const row = await config.findOne({ where: { key: EXPANSION_CENTER_KEY } });
  const services = (row?.value as ExpansionStore | undefined)?.services ?? {};
  return services['translation']?.frozen === true;
}
export async function expansionAiFrozen(
  config: Repository<AppConfig>,
): Promise<boolean> {
  const row = await config.findOne({ where: { key: EXPANSION_CENTER_KEY } });
  const services = (row?.value as ExpansionStore | undefined)?.services ?? {};
  return services['ai']?.frozen === true;
}

/** Coverage-card P1-1: freezing card_payment in the expansion
 *  centre ACTUALLY stops new card checkouts (the card gateway
 *  consults this), instead of being a panel-only flag while
 *  checkout kept running. */
export async function expansionCardPaymentFrozen(
  config: Repository<AppConfig>,
): Promise<boolean> {
  const row = await config.findOne({ where: { key: EXPANSION_CENTER_KEY } });
  const services = (row?.value as ExpansionStore | undefined)?.services ?? {};
  return services['card_payment']?.frozen === true;
}

/* Phase 1 action registry: status/draft/activate/rollback legacy
   routes are REMOVED — they run only through POST
   /admin/actions/:id/preview|execute (provider.status,
   provider.draft.save, provider.activate, provider.rollback) so no
   path bypasses the registry contract. account/test/freeze stay
   legacy until their migration phase (classified in
   action-registry/admin-route-classification.ts). */
@Controller('admin/expansion-center')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ExpansionCenterController {
  constructor(private svc: ExpansionCenterService) {}
  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('account')
  account(@CurrentUser() u: AuthedUser, @Body() dto: ExpansionDraftDto) {
    return this.svc.saveAccount(u, dto);
  }
  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('test')
  test(@CurrentUser() u: AuthedUser, @Body() dto: ExpansionActionDto) {
    return this.svc.test(u, dto);
  }
  @RequirePermissions('admin.config')
  @HttpCode(200)
  @Post('freeze')
  freeze(@CurrentUser() u: AuthedUser, @Body() dto: ExpansionFreezeDto) {
    return this.svc.freeze(u, dto);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([AppConfig, AuditLog, User])],
  controllers: [ExpansionCenterController],
  providers: [ExpansionCenterService],
  exports: [ExpansionCenterService],
})
export class ExpansionCenterModule {}
