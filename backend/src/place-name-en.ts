// اسم المكان بالإنجليزية تلقائيًا (أحمد 2026-12-15): المالك يضيف
// منطقة التوصيل بالعربي وسعرها، فتظهر في النسخة الإنجليزية
// بالإنجليزي من غير ما يكتبها مرتين.
//
// الآلية بصراحة: لا خدمة ترجمة خارجية (المجاني بلا بطاقة غير
// مضمون الاستمرار، واسم قرية اسم عَلَم لا يُترجم معناه أصلًا بل
// يُنطق بحروف لاتينية كما في الخرائط). لذلك: قاموس أماكن معروفة
// في نطاق ديرب نجم + كلمات عامة (قرية/كفر/عزبة/شارع…) تُترجم،
// وباقي الاسم يُنطق صوتيًا (transliteration) بقواعد ثابتة.
// الناتج يُحفظ في placeNameEn عند الحفظ، والمالك يقدر يعدّله
// بنفسه في أي وقت — تعديله لا يُمسح إلا لو غيّر الاسم العربي
// أو مسح الإنجليزي بنفسه (فيرجع يتولّد). الاسم العربي الأصلي
// لا يتغيّر أبدًا، وأسماء المستخدمين/التجار لا تمرّ هنا أصلًا:
// هذه الدالة لعناوين يضيفها المالك (مناطق/أماكن) فقط.

/** أماكن معروفة في نطاق التغطية — نطقها المستقر على الخرائط. */
export const KNOWN_PLACE_EN: Record<string, string> = {
  'ديرب نجم': 'Diarb Negm',
  'داخل مدينة ديرب نجم': 'Inside Diarb Negm City',
  'مدينة ديرب نجم': 'Diarb Negm City',
  'وسط البلد': 'Downtown',
  'صفط زريق': 'Saft Zureiq',
  'صفط زريق والقرى القريبة': 'Saft Zureiq and Nearby Villages',
  بهنيا: 'Bahnia',
  المناحريت: 'Al-Manahrit',
  'طحا المرج': 'Taha Al-Marj',
  العصايد: 'Al-Asayed',
  'القرى البعيدة': 'Far Villages',
  'القرى القريبة': 'Nearby Villages',
  'عزبة / تجمع سكني بعيد': 'Hamlet / Far Residential Area',
  'كفر الجنيدي': 'Kafr Al-Junaidi',
  الشرقية: 'Sharqia',
};

/** كلمات عامة في أسماء الأماكن تُترجم لا تُنطق. */
const GENERIC_WORD_EN: Record<string, string> = {
  قرية: 'Village',
  قريه: 'Village',
  القرية: 'The Village',
  القرى: 'Villages',
  كفر: 'Kafr',
  عزبة: 'Ezbet',
  عزبه: 'Ezbet',
  مدينة: 'City',
  المدينة: 'The City',
  داخل: 'Inside',
  مركز: 'Center',
  شارع: 'Street',
  طريق: 'Road',
  حي: 'District',
  الحي: 'The District',
  منطقة: 'Area',
  المنطقة: 'The Area',
  تجمع: 'Residential',
  سكني: 'Area',
  بعيد: 'Far',
  بعيدة: 'Far',
  البعيدة: 'Far',
  قريب: 'Nearby',
  قريبة: 'Nearby',
  القريبة: 'Nearby',
  جديد: 'New',
  جديدة: 'New',
  الجديدة: 'New',
  قديم: 'Old',
  قديمة: 'Old',
  القديمة: 'Old',
  كبير: 'Big',
  كبيرة: 'Big',
  الكبيرة: 'Big',
  صغير: 'Small',
  صغيرة: 'Small',
  الصغيرة: 'Small',
  شمال: 'North',
  جنوب: 'South',
  شرق: 'East',
  غرب: 'West',
  و: 'and',
  وال: 'and',
  أبو: 'Abu',
  ابو: 'Abu',
  أم: 'Umm',
  ام: 'Umm',
  بني: 'Bani',
  أولاد: 'Awlad',
  اولاد: 'Awlad',
  ميت: 'Mit',
  النور: 'Al-Nour',
  النصر: 'Al-Nasr',
  الجنيدي: 'Al-Junaidi',
  الكبير: 'Al-Kabir',
  الصغير: 'Al-Saghir',
  الجديد: 'Al-Jadid',
  القديم: 'Al-Qadim',
  البحر: 'Al-Bahr',
  النيل: 'Al-Nile',
};

const CHAR_EN: Record<string, string> = {
  ا: 'a',
  أ: 'a',
  إ: 'i',
  آ: 'a',
  ب: 'b',
  ت: 't',
  ث: 'th',
  ج: 'j',
  ح: 'h',
  خ: 'kh',
  د: 'd',
  ذ: 'z',
  ر: 'r',
  ز: 'z',
  س: 's',
  ش: 'sh',
  ص: 's',
  ض: 'd',
  ط: 't',
  ظ: 'z',
  ع: "'",
  غ: 'gh',
  ف: 'f',
  ق: 'q',
  ك: 'k',
  ل: 'l',
  م: 'm',
  ن: 'n',
  ه: 'h',
  ة: 'a',
  و: 'w',
  ؤ: 'w',
  ي: 'y',
  ى: 'a',
  ئ: 'y',
  ء: "'",
  'َ': 'a',
  'ُ': 'u',
  'ِ': 'i',
  'ّ': '',
  'ْ': '',
  'ً': 'an',
  'ٌ': 'un',
  'ٍ': 'in',
  ـ: '',
};

/** نطق كلمة عربية واحدة بحروف لاتينية (قواعد ثابتة، بلا ادّعاء
 *  ترجمة معنى): «ال» في الأول تبقى Al- كما في أسماء الخرائط،
 *  والشدة تُضعّف الحرف، و«ية» في الآخر تبقى ya. */
export function transliterateWord(word: string): string {
  let w = word.trim();
  if (!w) return '';
  if (!/[\u0600-\u06FF]/.test(w)) return w; // لاتيني/أرقام كما هو
  let prefix = '';
  if (w.startsWith('ال') && w.length > 3) {
    prefix = 'Al-';
    w = w.slice(2);
  } else if (w.startsWith('وال') && w.length > 4) {
    prefix = 'Wal-';
    w = w.slice(3);
  }
  let out = '';
  for (let i = 0; i < w.length; i++) {
    const ch = w[i];
    if (ch === 'ّ') {
      // شدة: ضعّف آخر حرف لاتيني
      if (out) out += out[out.length - 1];
      continue;
    }
    // «ية» أخيرة = ya (بهنية/قرية الشكل) لا y+a منفصلة
    if (ch === 'ي' && w[i + 1] === 'ة' && i === w.length - 2) {
      out += 'ya';
      i++;
      continue;
    }
    out += CHAR_EN[ch] ?? ch;
  }
  out = out.replace(/''/g, "'").replace(/^'+/, '').replace(/'+$/, '');
  if (!out) return prefix.replace(/-$/, '');
  return prefix + out.charAt(0).toUpperCase() + out.slice(1);
}

/** الاسم الإنجليزي التلقائي لاسم مكان عربي: المعروف من القاموس،
 *  والعام يُترجم، والباقي يُنطق. الفواصل (— / ،) تبقى كما هي. */
export function autoPlaceNameEn(placeName?: string | null): string {
  const ar = String(placeName ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!ar) return '';
  if (KNOWN_PLACE_EN[ar]) return KNOWN_PLACE_EN[ar];
  if (!/[\u0600-\u06FF]/.test(ar)) return ar; // مكتوب بالإنجليزي أصلًا
  return ar
    .split(/(\s*[—–\-/،,()]\s*)/)
    .map((part) => {
      if (!part || /^\s*[—–\-/،,()]\s*$/.test(part)) {
        return part.replace(/،/g, ',');
      }
      if (KNOWN_PLACE_EN[part.trim()]) return KNOWN_PLACE_EN[part.trim()];
      return part
        .trim()
        .split(/\s+/)
        .map((word) => GENERIC_WORD_EN[word] ?? transliterateWord(word))
        .join(' ');
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}
