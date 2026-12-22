// i18n-extra 2026-12-21: إصلاحات تقرير adv-extra-i18n (6P1+14P2).
// القاعدة: لا نقل صوتي كترجمة مكتملة؛ الأصل مع لافتة لغته ملاذ أخير.
import * as fs from 'fs';
import * as path from 'path';
import {
  applyContentI18n,
  assessTranslationQuality,
  bilingualPair,
  fillContentI18nOnRead,
  resolveBilingualUpdate,
  translateArToEn,
  translateEnToAr,
} from './content-i18n';
import {
  attemptLocalTranslation,
  describeContentTranslations,
  resolveTranslationDisplay,
} from './translation-lifecycle';
import { errorMessageEn } from './http-exception-filter';
import { ORDER_EXTRAS_CATALOG } from './order-extras';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const html = () =>
  fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend/index.html'),
    'utf8',
  );

describe('P1-1 safety/negation translation + quality gate', () => {
  it('أمثلة التقرير تترجم بمعنى لا نقلًا صوتيًا', () => {
    expect(translateArToEn('لا يحتوي على مكسرات')).toMatch(/does not contain/i);
    expect(translateArToEn('لا يحتوي على مكسرات')).toMatch(/nuts/i);
    expect(translateArToEn('ممنوع لمرضى الضغط')).toMatch(/not allowed/i);
    expect(translateArToEn('خالي من الجلوتين')).toMatch(/free from/i);
    expect(translateArToEn('فراخ بدون عظم')).toMatch(/without/i);
    expect(translateArToEn('فراخ بدون عظم')).toMatch(/bone/i);
    expect(translateArToEn('لا توصيل يوم الجمعة')).toMatch(/no delivery/i);
    expect(translateArToEn('جلاش باللحمة')).not.toBe('Goulash Meat');
    expect(translateArToEn('قطر 30 سم')).toContain('diameter');
    expect(translateArToEn('ساعة واحدة')).toMatch(/one hour/i);
    expect(translateEnToAr('Gluten free')).toContain('خالٍ من');
    expect(translateEnToAr('Gluten free')).not.toContain('مجاني');
    expect(translateEnToAr('No nuts')).toContain('لا');
    expect(translateEnToAr('Do not take during pregnancy')).toContain(
      'لا يؤخذ',
    );
    expect(translateEnToAr('Cream 50ml')).toContain('كريم');
    expect(translateEnToAr('Cream 50ml')).not.toContain('قشطة');
  });
  it('مجهول غالب = غير مكتمل، حقل الترجمة فاضي (أصل+لافتة)', () => {
    expect(
      assessTranslationQuality('زعبوطي فلنكاتي برقوقي', 'en').complete,
    ).toBe(false);
    expect(bilingualPair('زعبوطي فلنكاتي برقوقي', null).en).toBe('');
    expect(bilingualPair('كفتة مشوية', null).en).toBe('Grilled Kofta');
    const rec = attemptLocalTranslation({
      entityTable: 'products',
      field: 'nameEn',
      sourceText: 'زعبوطي فلنكاتي برقوقي',
      sourceLang: 'ar',
      targetLang: 'en',
    });
    expect(rec.status).toBe('failed');
    expect(rec.failureReason).toBe('incomplete_translation_unknown_words');
    const disp = resolveTranslationDisplay(rec, 'original');
    expect(disp.shownAs).toBe('original');
    expect(disp.label).toContain('Original in Arabic');
  });
  it('describe: مولدة ناقصة/لغة خاطئة ليست completed', () => {
    const recs = describeContentTranslations('products', {
      id: 'x',
      nameAr: 'فراخ مشوية',
      nameEn: 'فراخ مشوية حارة',
    });
    const en = recs.find((r) => r.field === 'nameEn');
    expect(en?.status).toBe('failed');
    expect(en?.failureReason).toBe('translation_wrong_language');
  });
});

describe('P1-2/P1-3 stale + wrong-language fields', () => {
  it('تعديل الأصل وحده يجدّد التوأم (Notify7)؛ تعديل الجهتين يفضل حرفيًا', () => {
    // Notify7 P1-2 supersedes keep-manual-stale: a kept manual
    // twin was shown to the public as current with no stale
    // label, so an Arabic-only edit regenerates the twin from
    // the new original instead of keeping 'My Kofta'.
    expect(
      resolveBilingualUpdate('كفتة', 'My Kofta', 'فراخ مشوية', 'My Kofta'),
    ).toEqual({ ar: 'فراخ مشوية', en: 'Grilled Chicken' });
    // Editing both sides in one save is a manual edit of both:
    // both literals stay exactly as written.
    expect(
      resolveBilingualUpdate('كفتة', 'My Kofta', 'فراخ', 'My Chicken'),
    ).toEqual({ ar: 'فراخ', en: 'My Chicken' });
    // Mirror: an English-only edit over a generated Arabic twin
    // regenerates the Arabic twin from the new English.
    expect(
      resolveBilingualUpdate(
        'كفتة مشوية',
        'Grilled Kofta',
        'كفتة مشوية',
        'Grilled Chicken',
      ),
    ).toEqual({ ar: 'فراخ مشوية', en: 'Grilled Chicken' });
  });
  it('حقلان مبدلان أو عربي في حقل الإنجليزي يُصلحان', () => {
    expect(bilingualPair('Grilled Chicken', 'دجاج مشوي')).toEqual({
      ar: 'دجاج مشوي',
      en: 'Grilled Chicken',
    });
    // Coverage TR-P1-5: both Arabic literals preserved; the twin
    // shows as original + label and is recorded wrong-language.
    const p = bilingualPair('فراخ مشوية', 'فراخ مشوية حارة');
    expect(p.ar).toBe('فراخ مشوية');
    expect(p.en).toBe('فراخ مشوية حارة');
  });
  it('frontend dnContentSpan يكشف اللغة الفعلية', () => {
    const h = html();
    expect(h).toContain('function langOf(t)');
    expect(h).toContain('missingEn = true');
    expect(h).toContain('(Original in Arabic)');
  });
});

describe('P1-4/P1-5/P1-6 search, snapshots, push/mail/lang', () => {
  it('بحث التوائم في الكتالوج والوظائف', () => {
    const cat = read('catalog/catalog.module.ts');
    expect(cat).toContain('nameEn');
    expect(cat).toContain('ILIKE :n');
    // Stage4: stale pin (absent already at 0bd398d7) — vendor
    // descriptionAr search is Arabic-folded translate(...) ILIKE.
    expect(cat).toContain('translate(v."descriptionAr"');
    expect(cat).toContain('nameEn: p.nameEn ?? null');
    expect(cat).toContain('pharmacyNameEn');
    const jobs = read('jobs/jobs.module.ts');
    for (const f of ['titleAr', 'titleEn', 'descriptionAr', 'specializationEn'])
      expect(jobs).toContain(f);
  });
  it('لقطة الطلب وإضافاته بالإنجليزية', () => {
    expect(read('entities.ts')).toContain('nameSnapshotEn');
    expect(read('commerce/commerce.module.ts')).toContain(
      'nameSnapshotEn: p.nameEn ?? null',
    );
    expect(read('recurring/recurring.service.ts')).toContain('nameSnapshotEn');
    expect(ORDER_EXTRAS_CATALOG.every((x) => x.nameEn)).toBe(true);
  });
  it('لغة مستخدم على الخادم + push/mail/sw', () => {
    expect(read('entities.ts')).toContain('preferredLang');
    expect(read('auth/auth.module.ts')).toContain('preferredLang');
    expect(read('push/push.module.ts')).toContain('localizePayload');
    expect(read('push/push.module.ts')).toContain('"preferredLang"');
    expect(read('mail/mailer.service.ts')).toContain('Diarb Negm');
    const sw = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend/sw.js'),
      'utf8',
    );
    // Stage4: stale pin — sw derives `lang` from data.lang with
    // script-detection fallback, then dir from that lang.
    expect(sw).toContain("dir: lang === 'en' ? 'ltr' : 'rtl'");
    expect(html()).toContain("apiPatch('/auth/me', {preferredLang: lang})");
  });
});

describe('P2 backend', () => {
  it('P2-1 أرقام/وحدات/شرطة مائلة', () => {
    expect(translateArToEn('خصم ٥٠٪')).toContain('50%');
    expect(translateArToEn('١٢٫٥ جنيه')).toContain('12.5');
    expect(translateArToEn('٪٥٠')).toContain('50%');
    expect(translateArToEn('فراخ/لحمة')).toMatch(/Chicken\s*\/\s*Meat/i);
  });
  it('P2-2 حروف تحكم لا تصنع undefined', () => {
    expect(translateArToEn('فراخ \u00010\u0002 مشوية')).not.toContain(
      'undefined',
    );
    expect(bilingualPair('كفتة\u0003', null).ar).toBe('كفتة');
  });
  it('P2-3 روابط/هاشتاج وحدات محمية', () => {
    expect(translateArToEn('عرض https://example.com/عروض جديد')).toContain(
      'https://example.com/عروض',
    );
    expect(translateArToEn('عرض #عرض اليوم')).toContain('#عرض');
  });
  it('P2-4 أزواج مكررة لا تتصارع', () => {
    const a: Record<string, unknown> = {
      name: 'Chicken Shop',
      nameAr: 'فراخ',
      nameEn: '',
    };
    applyContentI18n(a);
    expect(a.nameEn).toBe('Chicken Shop');
    expect(a.nameAr).toBe('فراخ');
    const b: Record<string, unknown> = {
      title: 'فراخ مشوية',
      titleAr: 'دجاج مشوي يدوي',
      titleEn: '',
    };
    applyContentI18n(b);
    expect(b.titleEn).toBe('Grilled Chicken');
  });
  it('P2-5 نسخة قاموس مسجلة', () => {
    const rec = attemptLocalTranslation({
      entityTable: 'products',
      field: 'nameEn',
      sourceText: 'كفتة',
      sourceLang: 'ar',
      targetLang: 'en',
    });
    expect(rec.dictVersion).toBeTruthy();
    expect(read('content-i18n.subscriber.ts')).toContain('"dictVersion"');
  });
  it('P2-6 توائم كيانات جديدة + مصفوفات', () => {
    const e = read('entities.ts');
    for (const f of [
      'commentEn',
      'subjectEn',
      'labelEn',
      'coverageAreasEn',
      'featuresEn',
      'sizesEn',
      'areaEn',
    ])
      expect(e).toContain(f);
    const courier: Record<string, unknown> = {
      coverageAreas: ['ديرب نجم'],
      coverageAreasEn: null,
    };
    applyContentI18n(courier);
    expect(Array.isArray(courier.coverageAreasEn)).toBe(true);
    const plan: Record<string, unknown> = {
      features: { delivery: 'توصيل' },
      featuresEn: null,
    };
    applyContentI18n(plan);
    expect((plan.featuresEn as Record<string, unknown>).delivery).toBeTruthy();
  });
  it('P2-7 خطأ خادم ناقص الجودة بلا messageEn صوتي + errorsEn', () => {
    expect(errorMessageEn('زعبوطي فلنكاتي برقوقي')).toBe('');
    expect(read('http-exception-filter.ts')).toContain('errorsEn');
  });
  it('P2 mutations run2: الرسائل العامة لها messageEn بشرية لا فاضية ولا رديئة', () => {
    expect(errorMessageEn('المسار المطلوب غير موجود')).toBe(
      'The requested route was not found',
    );
    expect(
      errorMessageEn('حدث خطأ داخلي في الخادم — حاول مرة أخرى'),
    ).toBe('An internal server error occurred — please try again');
    expect(errorMessageEn('ماعندكش صلاحية تنفيذ هذا الإجراء')).toContain(
      'permission',
    );
    expect(errorMessageEn('المطلوب غير موجود')).toContain('not found');
  });
  it('fillOnRead يخفي نقلًا صوتيًا قديمًا', () => {
    const row = fillContentI18nOnRead({
      nameAr: 'زعبوطي فلنكاتي برقوقي',
      nameEn: translateArToEn('زعبوطي فلنكاتي برقوقي'),
    });
    expect(row.nameEn).toBeNull();
  });
});

describe('P2 frontend + coverage', () => {
  it('P2-8 سمات/جذر/alt', () => {
    const h = html();
    expect(h).toContain("'aria-description'");
    expect(h).toContain('els.unshift(root)');
    expect(h).toContain('dnAltAttrs');
    expect(h).toContain("attrList = ATTRS.concat(['value'])");
  });
  it('P2-9 عنوان/ميتا/مانيفست', () => {
    const h = html();
    expect(h).toContain('manifest-en.webmanifest');
    expect(h).toContain('apple-mobile-web-app-title');
    expect(
      fs.existsSync(
        path.join(__dirname, '..', '..', 'frontend/manifest-en.webmanifest'),
      ),
    ).toBe(true);
  });
  it('P2-10/P2-11 حدود كلمات وذاكرة ودمج بالقيم', () => {
    const h = html();
    expect(h).toContain('(?<![A-Za-z])');
    expect(h).toContain('pruneTracked');
    expect(h).toContain('pickMergedSig');
  });
  it('P2-12/P2-13 صوت وتواريخ وعملة وساعة صفر', () => {
    const h = html();
    expect(h).not.toContain("r.lang = 'ar-EG';");
    expect(h).not.toContain("u.lang = 'ar-EG';");
    expect(h).toContain("' EGP'");
    expect(h).toContain('Number(h)===0');
  });
  it('P2-14 أداة تغطية صادقة + حارس تكرار', () => {
    const tool = fs.readFileSync(
      path.join(__dirname, '..', '..', 'tools/i18n-coverage.mjs'),
      'utf8',
    );
    expect(tool).toContain('conflictingDuplicateDictKeys');
    expect(tool).toContain('notMeasured');
    expect(tool).toContain('--strict-duplicates');
  });
  it('هجرة i18n-extra في السلسلة قبل RLS', () => {
    const runAll = fs.readFileSync(
      path.join(__dirname, '..', 'migrations/run-all.sh'),
      'utf8',
    );
    expect(runAll.indexOf('i18n-extra-columns.sql')).toBeGreaterThan(-1);
    expect(runAll.indexOf('i18n-extra-columns.sql')).toBeLessThan(
      runAll.indexOf('rls-deny-all-tables.sql'),
    );
    const mig = fs.readFileSync(
      path.join(__dirname, '..', 'migrations/i18n-extra-columns.sql'),
      'utf8',
    );
    expect(mig).toContain('ENABLE ROW LEVEL SECURITY');
  });
});
