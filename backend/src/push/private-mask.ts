// قناع الخصوصية لشاشة القفل وواتساب — ملف ورقي بلا تبعيات حتى
// يستخدمه push وwhatsapp بلا دورة استيراد (coverage-mail 2026-12-21).
// الجرس داخل التطبيق لا يُمس أبدًا؛ القناع لنسخة القفل/واتساب فقط.

/** خصوصية هاتف العميل وبيانات الدفع في الـpush (قرار افتراضي فريق D،
 *  2026-12-11؛ تدقيق الإشعارات الأخير 2026-12-11): نص الـpush بيظهر
 *  على شاشة القفل لأي حد ماسك الموبايل، فالبيانات الحساسة بتتحجب
 *  منه هنا عند نقطة الإرسال الوحيدة:
 *  - أرقام الموبايل المصرية (01[0125] + 8 أرقام، ببادئة +20/0020،
 *    بفواصل مسافة/شرطة/نقطة، وبأرقام عربية مشرقية أو فارسية كمان —
 *    رقم الإيصال نص حر من العميل وقد يكتبه بأي صورة).
 *  - بيانات دفع المالك المضمّنة في نص إشعار الموافقة على الشروط
 *    (ownerPaymentDetailsAr في people): حساب بنكي/IBAN طويل
 *    (≥12 رقمًا متصلًا بفواصل اختيارية أو EG + أرقام) ومعرّف
 *    إنستاباي (name@instapay) — كانت تصل شاشة القفل مكشوفة لأن
 *    الحجب كان للموبايل بس، وأرقام المحافظ وحدها هي اللي اتحجبت
 *    صدفة لأنها موبايلات.
 *  - البريد الإلكتروني (إشعار تسجيل جديد للمالك).
 *  إشعار الجرس داخل التطبيق ما بيتلمسش — صاحب النشاط وموظف تأكيد
 *  الدفع الممنوح والتاجر الموافق على الشروط بيشوفوا البيانات جوه
 *  التطبيق زي ما هي (بالقدر اللازم لتنفيذ الطلب/الدفع). أرقام الطلب/الحجز القصيرة والأكواد القصيرة ما بتتمسش؛
 *  المبالغ المالية (بعملة أو بعد تسمية مالية) بتتحجب من 2026-12-21. */
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const EASTERN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
function normalizeDigits(s: string): string {
  return s.replace(/[٠-٩۰-۹]/g, (ch) => {
    const i = ARABIC_DIGITS.indexOf(ch);
    return String(i >= 0 ? i : EASTERN_DIGITS.indexOf(ch));
  });
}
export function maskPhonesForPush(text: string): string {
  const masked = String(text ?? '')
    // Notify-extra P2-7: zero-width/bidi controls inside a number
    // («0101\u200b2345678») split the digit run and slipped past every
    // pattern below. They carry no meaning in notification copy —
    // strip them before any scan (also kills bidi-spoofed labels).
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\u00ad]/g, '')
    // «+20 (101) 234 5678»: parenthesised trunk group after the
    // country code — fold it into the digit run before scanning.
    .replace(/(\+[0-9٠-٩۰-۹]{1,3})\s*\(\s*([0-9٠-٩۰-۹]{2,4})\s*\)/g, '$1$2')
    // معرّف إنستاباي والبريد أولًا (قبل مسح الأرقام).
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'رقم مخفي')
    .replace(/@?[A-Za-z0-9._-]+@instapay\b/gi, 'رقم مخفي')
    // فريق 13 جولة 1 (2026-12-12): بيانات دفع المالك تُضمَّن كنص
    // «حساب بنكي {اسم البنك} {الحساب}، إنستاباي {المعرّف}» —
    // المعرّف العاري بلا @instapay والحساب القصير (≥8 أرقام،
    // بشرطات مائلة أو مسافات) كانا يصلان شاشة القفل مكشوفين.
    // الحجب سياقي: الكلمة المفتاحية نفسها تفضل، والقيمة تتحجب.
    .replace(
      /(إنستاباي|instapay)(\s*[:：]?\s+)([A-Za-z][A-Za-z0-9._-]{2,})/gi,
      '$1$2رقم مخفي',
    )
    .replace(
      /(حساب بنكي(?:\s+[^\s\d٠-٩۰-۹،,]+){0,4}\s+)([0-9٠-٩۰-۹][0-9٠-٩۰-۹\s.\-/_]{6,}[0-9٠-٩۰-۹])/g,
      (whole, prefix: string, token: string) =>
        normalizeDigits(token).replace(/[\s.\-/_]/g, '').length >= 8
          ? `${prefix}رقم مخفي`
          : whole,
    )
    // IBAN مصري: EG + رقما تحقق + حتى 27 حرفًا/رقمًا بفواصل اختيارية.
    .replace(
      /(?<![A-Za-z0-9])EG\d{2}(?:[\s-]?[A-Z0-9]){10,27}(?![A-Za-z0-9])/gi,
      'رقم مخفي',
    );
  // مسح رموز رقمية (أي نظام أرقام، فواصل مسافة/شرطة/نقطة/شرطة
  // مائلة، ومجموعة أولى بين قوسين «(0101) 234 5678»): يُحجب
  // الموبايل المصري والهاتف الأرضي (02+8) وأي سلسلة ≥11 رقمًا
  // (حساب بنكي/مرجع طويل — حسابات مصرية كتير 11 رقمًا)، ويبقى
  // غير الحساس حرفيًا كما هو (مبلغ/كود/تاريخ قصير). رقم الطلب/
  // الحجز المسبوق بكود حرفي (DN-…) مش بيانات دفع فيفضل زي ما هو.
  return (
    masked
      // مجموعة أولى بين قوسين «(0101) 234 5678» تُفك قبل المسح،
      // وقوسا رقم كامل «(01012345678)» يفضلان حول «رقم مخفي».
      .replace(/\((0[0-9٠-٩۰-۹]{2,3})\)\s*(?=[0-9٠-٩۰-۹])/g, '$1 ')
      .replace(
        /(?<![0-9٠-٩۰-۹+])(?<![A-Za-z]{2}-)\+?[0-9٠-٩۰-۹](?:[\s.\-/_]?[0-9٠-٩۰-۹]){7,}(?![0-9٠-٩۰-۹])/g,
        (token) => {
          const digits = normalizeDigits(token).replace(/[\s.\-/_()]/g, '');
          const isMobile =
            /^(\+20|0020|0)?1[0125]\d{8}$/.test(digits) &&
            (digits.startsWith('01') ||
              digits.startsWith('+20') ||
              digits.startsWith('0020'));
          const isLandline = /^02\d{8}$/.test(digits);
          const isLongAccount = /^\+?\d{11,}$/.test(digits);
          return isMobile || isLandline || isLongAccount ? 'رقم مخفي' : token;
        },
      )
  );
}

/** Phase8-B P-1 (safer default, declared): lock-screen push must not
 *  carry names, addresses or delivery/OTP codes either — masking was
 *  identifier-shaped only (phone/payment/email). Free-text names
 *  cannot be recognised reliably in general, so the enforceable
 *  conservative rules are contextual + quoted-span:
 *  - delivery/OTP/verification codes after their label,
 *  - address values after an address label, and bare street+number,
 *  - «quoted» spans (how notify() callers embed customer/vendor/
 *    courier/shop/product names) except a small allowlist of fixed
 *    UI labels the instruction itself needs («تم الاستلام»…),
 *  - unquoted names in the narrow «إيصال من <name>» / «العميل: <name>»
 *    shapes, and medicine names after their label.
 *  The in-app bell row is saved BEFORE push and is never touched —
 *  full detail stays inside the app for the authorised recipient.
 *  Residual (declared): an unquoted free-text name outside these
 *  shapes can still reach the lock screen; fully generic push copy
 *  remains Ahmed's product option if he wants that stronger rule. */
const PUSH_QUOTED_ALLOWLIST = new Set([
  'تم الاستلام',
  'موافق',
  'إلغاء',
  'تأكيد',
  'ديرب نجم',
  'مخفي',
]);
export function maskPrivateForPush(text: string): string {
  return (
    maskPhonesForPush(text)
      // Delivery / OTP / verification codes (label + digits, any digit
      // system). «أدخل كود التسليم في تطبيقك» has no digits — untouched.
      // Privacy audit 2026-12-15: plain «الكود 123456» / «كود: …» /
      // bare «رمز 1234» reached the lock screen. Generic «وكود 4821»
      // (order code, no separator) deliberately stays — pinned spec.
      .replace(
        /(كود\s+(?:التسليم|الاستلام|التأكيد|التحقق|التفعيل|السري)|الكود(?:\s+السري)?|رمز\s+(?:التحقق|التأكيد|التسليم|الاستلام|السري)|رمزك(?:\s+السري)?|الرقم\s+السري|رمز|كودك|otp|verification\s+code|delivery\s+code|your\s+code|passcode|pin\s+code)(\s*(?:هو|is|:|：|=)?\s*)[0-9٠-٩۰-۹]{3,8}/gi,
        '$1$2مخفي',
      )
      .replace(/(كود|code)(\s*[:：=]\s*)[0-9٠-٩۰-۹]{3,8}/gi, '$1$2مخفي')
      // «Your code is 482913» / «code is …» (notify-extra P2-7).
      .replace(/\b(code\s+is)(\s+)[0-9٠-٩۰-۹]{3,8}/gi, '$1$2مخفي')
      // Labelled short wallet/account number (below the >=11 bare-run
      // rule in maskPhonesForPush): «المحفظة: 12345678».
      .replace(
        /(المحفظة|محفظة|رقم الحساب|الحساب البنكي|حساب بنكي|الحساب|حسابك|حسابه|حسابها|حساب)(\s*[:：]?\s+)([0-9٠-٩۰-۹][0-9٠-٩۰-۹\s.\-/_]{4,}[0-9٠-٩۰-۹])/g,
        (whole, label: string, sep: string, token: string) =>
          // Bare «حساب 1234567890» (10 digits, no «بنكي») leaked
          // (P2-7); a bare حساب needs >=8 digits so «حساب 123456»
          // (a short reference) stays, labelled forms keep >=6.
          normalizeDigits(token).replace(/[\s.\-/_]/g, '').length >=
          (['حساب', 'الحساب', 'حسابك', 'حسابه', 'حسابها'].includes(label)
            ? 8
            : 6)
            ? `${label}${sep}رقم مخفي`
            : whole,
      )
      // Address value after its label, up to the clause separator.
      .replace(
        /(العنوان(?:\s+التفصيلي)?|عنوان\s+(?:التوصيل|الاستلام|العميل|السكن)|عنوانه|عنوانها)(\s*[:：]\s*)[^،\n—;]+/g,
        '$1$2مخفي',
      )
      .replace(
        /(العنوان)\s+((?:شارع|طريق|حي|قرية|عزبة|بجوار|أمام)[^،\n—;]*)/g,
        '$1: مخفي',
      )
      // Bare street address with a building number.
      .replace(
        /شارع\s+[^\s،,]+(?:\s+[^\s،,]+){0,3}?\s*(?:رقم|عمارة|برج|منزل|بيت)\s*[0-9٠-٩۰-۹]+/g,
        'عنوان مخفي',
      )
      // Medicine after its label (rx context).
      .replace(
        /(الدواء|العلاج|الروشتة|الوصفة(?:\s+الطبية)?)(\s*[:：]\s*)[^،\n—;]+/g,
        '$1$2مخفي',
      )
      // Unquoted name in narrow sender shapes.
      .replace(
        /(إيصال من|دفعة من|طلب من|حجز من|رسالة من|تقييم من)\s+[ء-ي]{2,}(?:\s+[ء-ي]{2,}){0,2}(?=\s*(?:\(|،|,|بقيمة|$))/g,
        '$1 مخفي',
      )
      .replace(
        /(العميل|المستخدم|المريض|الزبون)(\s*[:：]\s*)[^\s،,—(]+(?:\s+[^\s،,—(]+){0,2}/g,
        '$1$2مخفي',
      )
      // Coverage-mail P1-5/P2-2 (2026-12-21): lock screen / WhatsApp
      // must not carry money amounts, debtor/creditor-style names or
      // clickable free-text links. Bell row stays full inside app.
      .replace(/https?:\/\/[^\s،,؛;]+/gi, 'رابط مخفي')
      .replace(/\bwww\.[^\s،,؛;]+/gi, 'رابط مخفي')
      .replace(
        /(المدين|الدائن|صاحب النشاط|التاجر|المندوب|الموظف|الموظفة|العميلة|المريضة|المستلم|المرسل|الطالب|الطالبة|ولي الأمر|المشتري|البائع|المؤجر|المستأجر)(\s*[:：]\s*)[^\s،,—(]+(?:\s+[^\s،,—(]+){0,2}/g,
        '$1$2مخفي',
      )
      .replace(
        /(مصروف متكرر (?:قرب موعده|متأخر))(\s*[:：]\s*)[^\n]+/g,
        '$1$2مخفي',
      )
      // Amount after a financial label (بمبلغ/قيمة/راتب/إيجار/الفعلي…)
      .replace(
        /(بمبلغ|المبلغ|مبلغ|بقيمة|قيمة|بسعر|السعر|سعر|الإجمالي|إجمالي|المستحق|المتبقي|المدفوع|الراتب|راتب|الإيجار|إيجار|المصروف الفعلي|الفعلي|المخطط|المنفق|الرصيد|العمولة|الخصم|الاسترداد|الدفعة|القسط|المقدم|العربون)(\s*(?:هو|:|：|=)?\s*)[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*(?:\s*(?:جنيهًا|جنيها|جنيه|ج\.م\.?|EGP))?(\s+(?:منتج|منتجات|قطعة|قطع|طلب|طلبات|يوم|أيام|ساعة|ساعات|عميل|عملاء|مقعد|مقاعد|تذكرة|تذاكر))?/gi,
        (whole, label: string, sep: string, countNoun?: string) =>
          countNoun ? whole : `${label}${sep}مبلغ مخفي`,
      )
      // Notify7 P2-2: English financial labels without EGP leaked
      // («total 5000», «salary: 9000») to lock screen / EN WhatsApp.
      // Notify8 P2-3 over-mask guard: a count/year after a soft
      // label is not money («remaining 3 items», «actual 2026»,
      // «paid 2») — mask soft labels only for money-shaped
      // numbers (currency, decimal/comma, k-suffix, or >= 100),
      // and never when a count noun follows.
      .replace(
        /\b(total|subtotal|amount|salary|rent|balance|price|cost|fee|fees|due|owed|payment|paid|deposit|commission|discount|refund|installment|budget|spent|planned|actual|remaining|debt)(\s*(?:is|:|=)?\s*)(\$|€|£)?\s*([0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*)(\s*(?:k|K|EGP|pounds?|LE|dollars?|USD|euros?|EUR))?(\s+(?:items?|units?|pieces?|orders?|days?|hours?|minutes?|people|customers?|products?|seats?|tickets?|%))?/gi,
        (
          whole,
          label: string,
          sep: string,
          symbol: string | undefined,
          num: string,
          suffix: string | undefined,
          countNoun: string | undefined,
        ) => {
          if (countNoun) return whole;
          const soft = [
            'paid',
            'planned',
            'actual',
            'remaining',
            'spent',
            'due',
          ].includes(label.toLowerCase());
          const plain = normalizeDigits(num).replace(/[,٬]/g, '');
          const value = Number(plain);
          const moneyShaped =
            !!symbol ||
            !!suffix ||
            /[.,٫]/.test(num) ||
            (Number.isFinite(value) && value >= 100);
          const yearLike =
            /^(19|20)\d{2}$/.test(plain) && !symbol && !suffix;
          if (soft && (yearLike || !moneyShaped)) return whole;
          return `${label}${sep}مبلغ مخفي`;
        },
      )
      // Bare owing amount, no currency/label («عليك 5000»).
      .replace(
        /(عليك|عليكي|عليه|عليها|مديون(?:\s+ب)?|you owe|owes you|owe you)(\s*[:：]?\s*)[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*/gi,
        '$1$2مبلغ مخفي',
      )
      // Spelled-out amount + currency («خمسة آلاف جنيه»,
      // «five thousand pounds») — numeric rules never saw it.
      .replace(
        /(?:[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*\s*)?(?:(?:واحد|اثنان|اثنين|ثلاثة|ثلاث|أربعة|أربع|خمسة|خمس|ستة|ست|سبعة|سبع|ثمانية|ثماني|تسعة|تسع|عشرة|عشر|عشرين|ثلاثين|أربعين|خمسين|ستين|سبعين|ثمانين|تسعين|مائة|مئة|مائتين|ألف|الف|آلاف|الاف|مليون|و)\s+){1,6}(?:جنيهًا|جنيها|جنيه)/g,
        'مبلغ مخفي',
      )
      .replace(
        /\b(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|and)\s+){1,6}(?:pounds?|EGP)\b/gi,
        'مبلغ مخفي',
      )
      // Bare amount + currency, either order.
      .replace(
        /[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*\s*(?:جنيهًا|جنيها|جنيه|ج\.م\.?|EGP)\b/gi,
        'مبلغ مخفي',
      )
      .replace(/\b(?:EGP|ج\.م\.?)\s*[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*/gi, 'مبلغ مخفي')
      // Notify8 P2-3: $/€/£ amounts, k-abbreviations and
      // dollars/USD/euros leaked («total: $5,000», «5k EGP»,
      // «5000 dollars», «$5k»).
      .replace(
        /(?:\$|€|£)\s*[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*\s*(?:k|K|thousand|million)?\b/gi,
        'مبلغ مخفي',
      )
      .replace(
        /[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*\s*(?:k|K)\s*(?:EGP|pounds?|dollars?|USD|euros?|EUR|جنيهًا|جنيها|جنيه)\b/gi,
        'مبلغ مخفي',
      )
      .replace(
        /[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*\s*(?:dollars?|USD|euros?|EUR)\b/gi,
        'مبلغ مخفي',
      )
      .replace(
        /\b(?:USD|EUR)\s*[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*/gi,
        'مبلغ مخفي',
      )
      .replace(
        /\b(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|and)\s+){1,6}(?:dollars?|euros?)\b/gi,
        'مبلغ مخفي',
      )
      .replace(
        /(من ميزانية)(\s+)[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*(?:\s*(?:جنيهًا|جنيها|جنيه|ج\.م\.?|EGP))?/gi,
        '$1$2مبلغ مخفي',
      )
      // Stage6 audit: spelled amount after an owing/salary label
      // with NO currency («عليك خمسة آلاف», «راتبك خمسة آلاف»,
      // «you owe five thousand»), bare «5000 LE», and digit+scale
      // («٥ آلاف جنيه» left the digit) reached the lock screen.
      .replace(
        /(عليك|عليكي|عليه|عليها|راتبك|راتبه|راتبها|الراتب|راتب|مديون(?:\s+ب)?)(\s*[:：]?\s*)(?:(?:واحد|اثنان|اثنين|ثلاثة|ثلاث|أربعة|أربع|خمسة|خمس|ستة|ست|سبعة|سبع|ثمانية|ثماني|تسعة|تسع|عشرة|عشر|عشرين|ثلاثين|أربعين|خمسين|ستين|سبعين|ثمانين|تسعين|مائة|مئة|مائتين|ألف|الف|آلاف|الاف|مليون|و)\s*){1,6}/g,
        '$1$2مبلغ مخفي',
      )
      .replace(
        /\b(you owe|owes you|owe you|salary|rent)(\s*(?:is|:|=)?\s*)(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|and)\s+){1,6}/gi,
        '$1$2مبلغ مخفي ',
      )
      .replace(
        /[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*\s*(?:LE|L\.E\.)\b/g,
        'مبلغ مخفي',
      )
      .replace(
        /[0-9٠-٩۰-۹][0-9٠-٩۰-۹.,٬٫]*\s*(?:آلاف|الاف|ألف|الف|مليون)\s*(?:جنيهًا|جنيها|جنيه)?/g,
        'مبلغ مخفي',
      )
      // Notify-extra P1-1: a «…» span longer than 80 chars (free-text
      // order/review/ticket copy, up to 2000 chars) was NOT masked at
      // all, and a stray » inside free text ended the span early so
      // the remainder leaked unquoted. Mask quoted spans of ANY
      // length, the tail after an embedded », and an unclosed « to
      // end-of-text. Fixed UI labels stay readable (allowlist).
      .replace(/»[^«»]+»/g, '»')
      .replace(/«([^»]*)»/g, (whole, inner: string) =>
        PUSH_QUOTED_ALLOWLIST.has(inner.trim()) ? whole : '«مخفي»',
      )
      .replace(/«[^»]*$/, '«مخفي»')
  );
}
