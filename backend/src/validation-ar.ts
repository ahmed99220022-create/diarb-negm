// F32 api-contract (F1) — Arabic validation messages.
//
// class-validator's default messages are English («phone must be a
// string», «stars must not be greater than 5»). The API's users read
// Arabic, so the global ValidationPipe translates every DTO
// validation failure to Arabic before it leaves the server. The
// translator maps by CONSTRAINT (not by message text), so a DTO's own
// custom English message is replaced too — except a custom message
// that is ALREADY Arabic, which is passed through unchanged (so an
// Arabic @Matches/@IsIn message keeps its detail, e.g. the allowed
// payment-method list).
//
// Field labels are Arabic for the common fields; an unknown property
// falls back to its raw name so the message never drops the field.
import { ValidationError } from 'class-validator';

const AR = /[؀-ۿ]/;

const FIELD_AR: Record<string, string> = {
  phone: 'رقم الموبايل',
  password: 'كلمة المرور',
  newPassword: 'كلمة المرور الجديدة',
  currentPassword: 'كلمة المرور الحالية',
  fullName: 'الاسم الكامل',
  email: 'البريد الإلكتروني',
  code: 'الكود',
  nameAr: 'الاسم بالعربية',
  nameEn: 'الاسم بالإنجليزية',
  name: 'الاسم',
  title: 'العنوان',
  titleAr: 'العنوان',
  subject: 'الموضوع',
  message: 'الرسالة',
  body: 'نص الرسالة',
  vendorId: 'التاجر',
  vendorIds: 'التجار',
  productId: 'المنتج',
  categoryId: 'الفئة',
  category: 'الفئة',
  resourceId: 'المورد',
  items: 'الأصناف',
  quantity: 'الكمية',
  price: 'السعر',
  amount: 'المبلغ',
  paymentMethod: 'طريقة الدفع',
  method: 'طريقة الدفع',
  receiptNumber: 'رقم الإيصال',
  receiptPhotoUrl: 'صورة الإيصال',
  stars: 'التقييم',
  comment: 'التعليق',
  gender: 'النوع',
  city: 'المدينة',
  area: 'المنطقة',
  street: 'الشارع',
  date: 'التاريخ',
  startTime: 'وقت البدء',
  endTime: 'وقت الانتهاء',
  slug: 'الرابط المختصر',
  description: 'الوصف',
  specialization: 'التخصص',
  notes: 'الملاحظات',
  note: 'ملاحظة',
  oldPrice: 'السعر قبل الخصم',
  stock: 'المخزون',
  unit: 'الوحدة',
  imageUrl: 'رابط الصورة',
  lat: 'خط العرض',
  lng: 'خط الطول',
  hours: 'مواعيد العمل',
  bankAccount: 'رقم الحساب البنكي',
  instapay: 'إنستاباي',
  wallets: 'المحافظ',
  enabledPaymentMethods: 'طرق الدفع المفعّلة',
  paymentDetails: 'بيانات الدفع',
  search: 'البحث',
  q: 'البحث',
  status: 'الحالة',
  type: 'النوع',
  kind: 'النوع',
  package: 'الباقة',
  days: 'عدد الأيام',
  label: 'الاسم',
  phoneVerified: 'تأكيد الموبايل',
  isDefault: 'الافتراضي',
  isAvailable: 'متاح',
  sizes: 'المقاسات',
  // R4-D462/D463: labels for the newly capped fields, so a cap
  // rejection names the field in Arabic, never its English key.
  amountMonthly: 'الاشتراك الشهري',
  subscriptionAmountMonthly: 'الاشتراك الشهري',
  priceMonthly: 'الاشتراك الشهري',
  commissionPercent: 'نسبة العمولة',
  trialDays: 'أيام التجربة',
  fee: 'الرسم',
  sales: 'المبيعات',
  refundsAmt: 'الاستردادات',
  net: 'الصافي',
  value: 'القيمة',
  period: 'الفترة',
  sortOrder: 'الترتيب',
  etaMin: 'وقت التوصيل المتوقع',
  coverageAreas: 'مناطق التغطية',
  permissions: 'الصلاحيات',
  packages: 'الباقات',
  daysOff: 'أيام الإجازة',
  workingDays: 'أيام العمل',
  followUpPrices: 'أسعار المتابعة',
  disabledSlots: 'المواعيد المعطلة',
  categoryIds: 'الأقسام',
  keepIds: 'قائمة الاستثناء',
  sizeSqm: 'المساحة',
  paidAmount: 'المبلغ المدفوع',
  itemPrice: 'سعر المنتج',
  depositAmount: 'العربون',
  pricePerUnit: 'السعر',
  hoursCount: 'عدد الساعات',
  slotMinutes: 'مدة الموعد',
  timeHour: 'الساعة',
  followUpCount: 'عدد المتابعات',
};

function labelOf(property: string): string {
  const leaf = property.split('.').pop() ?? property;
  return FIELD_AR[leaf] ?? leaf;
}

/** First integer in a default English message («… 6 characters» → 6). */
function firstNumber(text: string): string | null {
  // D502 expansion (R4): keep the SIGN and the FRACTION — the old
  // integer-only match turned @Min(0.01) into «0 أو أكثر» and
  // @Min(-90) into «90 أو أكثر», both wrong numbers shown to users.
  const m = text.match(/(-?\d+(?:\.\d+)?)/);
  return m ? m[1] : null;
}

function translateOne(property: string, constraint: string, rawMsg: string): string {
  if (AR.test(rawMsg)) return rawMsg;
  const L = labelOf(property);
  const n = firstNumber(rawMsg);
  switch (constraint) {
    case 'isString':
      return `«${L}» يجب أن يكون نصًا`;
    case 'isNumber':
    case 'isInt':
      return `«${L}» يجب أن يكون رقمًا`;
    case 'isBoolean':
      return `«${L}» يجب أن يكون صح أو خطأ`;
    case 'isEmail':
      return 'البريد الإلكتروني غير صحيح';
    case 'isEnum':
    case 'isIn':
      return `قيمة «${L}» غير صحيحة`;
    case 'isArray':
      return `«${L}» يجب أن يكون قائمة`;
    case 'isObject':
      return `«${L}» يجب أن يكون بيانات صحيحة`;
    case 'isNotEmpty':
    case 'isDefined':
      return `«${L}» مطلوب`;
    case 'isUUID':
      return `«${L}» غير صحيح`;
    case 'isDate':
    case 'isDateString':
      return `«${L}» يجب أن يكون تاريخًا صحيحًا`;
    case 'isUrl':
      return `«${L}» يجب أن يكون رابطًا صحيحًا`;
    case 'isPhoneNumber':
      return 'رقم الهاتف غير صحيح';
    case 'minLength':
      return n ? `«${L}» قصير جدًا — الحد الأدنى ${n} أحرف` : `«${L}» قصير جدًا`;
    case 'maxLength':
      return n ? `«${L}» طويل جدًا — الحد الأقصى ${n} حرفًا` : `«${L}» طويل جدًا`;
    case 'min':
      return n ? `«${L}» يجب أن يكون ${n} أو أكثر` : `قيمة «${L}» صغيرة جدًا`;
    case 'max':
      return n ? `«${L}» يجب أن يكون ${n} أو أقل` : `قيمة «${L}» كبيرة جدًا`;
    case 'arrayMinSize':
      return `«${L}» يجب أن يحتوي على عنصر واحد على الأقل`;
    case 'arrayMaxSize':
      return n ? `«${L}» فيه عناصر أكثر من المسموح — الحد الأقصى ${n} عنصر` : `«${L}» فيه عناصر أكثر من المسموح`;
    case 'matches':
      return `صيغة «${L}» غير صحيحة`;
    case 'isPositive':
      return `«${L}» يجب أن يكون أكبر من صفر`;
    case 'isNotEmptyObject':
      return `«${L}» مطلوب`;
    default:
      return `قيمة «${L}» غير صحيحة`;
  }
}

function flatten(errors: ValidationError[], prefix: string, out: string[]): void {
  for (const e of errors) {
    const prop = prefix ? `${prefix}.${e.property}` : e.property;
    if (e.constraints) {
      for (const [constraint, rawMsg] of Object.entries(e.constraints)) {
        out.push(translateOne(prop, constraint, rawMsg));
      }
    }
    if (e.children?.length) flatten(e.children, prop, out);
  }
}

/** One Arabic message for a ValidationError list (joined with ' | '). */
export function arabicValidationMessage(errors: ValidationError[]): string {
  const out: string[] = [];
  flatten(errors, '', out);
  return out.length ? out.join(' | ') : 'البيانات المرسلة غير صحيحة';
}
