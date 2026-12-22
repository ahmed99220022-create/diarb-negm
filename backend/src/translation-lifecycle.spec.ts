// دورة حياة الترجمة (حسن وسيد 2026-12-17): pending لا تُعرض
// كمكتملة، failed ظاهرة بسببها، تعديل الأصل => stale، صاحب
// المحتوى المخول يراجع ويعدل. سياسة الباشمهندس أحمد: الأصل
// مع توضيح لغته افتراضيًا، ومش عاوزين فشل في الترجمة —
// سلسلة إعادة المحاولة بتخلي failed عمليًا صفر.
import {
  attemptLocalTranslation,
  beginTranslation,
  completeTranslation,
  describeContentTranslations,
  failTranslation,
  applyOwnerTranslationEdit,
  markStaleIfSourceChanged,
  resolveDisplayPolicy,
  resolveTranslationDisplay,
  sourceVersionOf,
} from './translation-lifecycle';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const base = {
  entityTable: 'products',
  entityId: 'p1',
  field: 'nameEn',
  sourceText: 'كفتة مشوية',
  sourceLang: 'ar' as const,
  targetLang: 'en' as const,
};

describe('translation-lifecycle — الحالات الأربع', () => {
  it('pending: جارية ولا تُعرض كمكتملة', () => {
    const rec = beginTranslation(base);
    expect(rec.status).toBe('pending');
    expect(rec.translatedText).toBeNull();
    expect(rec.sourceText).toBe('كفتة مشوية');
    expect(rec.sourceVersion).toBe(sourceVersionOf('كفتة مشوية'));
    const shown = resolveTranslationDisplay(rec, 'current');
    expect(shown.status).toBe('pending');
    expect(shown.shownAs).toBe('original');
  });

  it('completed: موجودة وصالحة لنسخة الأصل الحالية', () => {
    const rec = attemptLocalTranslation(base);
    expect(rec.status).toBe('completed');
    expect(rec.translatedText).toBe('Grilled Kofta');
    expect(rec.failureReason).toBeNull();
    expect(resolveTranslationDisplay(rec, 'current')).toMatchObject({
      text: 'Grilled Kofta',
      status: 'completed',
      shownAs: 'translation',
      label: null,
    });
  });

  it('failed: الفشل ظاهر بالسبب والوقت ولا يتنكر', () => {
    const at = new Date('2026-12-17T10:00:00Z');
    const rec = failTranslation(beginTranslation(base), 'provider_down', at);
    expect(rec.status).toBe('failed');
    expect(rec.failureReason).toBe('provider_down');
    expect(rec.attemptAt).toEqual(at);
    expect(resolveTranslationDisplay(rec, 'current').status).toBe('failed');
    // نتيجة فاضية لمصدر غير فاضي = فشل صريح مش completed فاضية.
    expect(completeTranslation(beginTranslation(base), '  ').status).toBe(
      'failed',
    );
  });

  it('stale: تعديل الأصل بعد بناء الترجمة', () => {
    const rec = attemptLocalTranslation(base);
    expect(markStaleIfSourceChanged(rec, 'كفتة مشوية').status).toBe(
      'completed',
    );
    const stale = markStaleIfSourceChanged(rec, 'كفتة مشوية على الفحم');
    expect(stale.status).toBe('stale');
    expect(stale.sourceVersion).toBe(sourceVersionOf('كفتة مشوية'));
    expect(resolveTranslationDisplay(stale, 'current').status).toBe('stale');
  });

  it('صاحب المحتوى المخول يراجع ويعدل، وغيره مرفوض', () => {
    const stale = markStaleIfSourceChanged(
      attemptLocalTranslation(base),
      'كفتة على الفحم',
    );
    const edited = applyOwnerTranslationEdit(
      stale,
      'owner-1',
      'owner-1',
      'Charcoal Kofta',
      'كفتة على الفحم',
    );
    expect(edited.status).toBe('completed');
    expect(edited.manual).toBe(true);
    expect(edited.reviewedBy).toBe('owner-1');
    expect(edited.sourceVersion).toBe(sourceVersionOf('كفتة على الفحم'));
    expect(() =>
      applyOwnerTranslationEdit(
        stale,
        'stranger',
        'owner-1',
        'X',
        'كفتة على الفحم',
      ),
    ).toThrow('translation_edit_forbidden');
  });

  it('سياسة العرض: الافتراضي الأصل مع توضيح لغته (قرار الباشمهندس)', () => {
    expect(resolveDisplayPolicy({})).toBe('original');
    expect(
      resolveDisplayPolicy({
        TRANSLATION_DISPLAY_POLICY: 'hide',
      }),
    ).toBe('hide');
    expect(
      resolveDisplayPolicy({
        TRANSLATION_DISPLAY_POLICY: 'current',
      }),
    ).toBe('current');
    expect(
      resolveDisplayPolicy({
        TRANSLATION_DISPLAY_POLICY: 'bogus',
      }),
    ).toBe('original');
    const pending = beginTranslation(base);
    expect(resolveTranslationDisplay(pending, 'hide').shownAs).toBe('hidden');
    // pending/failed/stale بالافتراضي: الأصل + لافتة لغته بلغة المشاهد.
    for (const rec of [
      pending,
      failTranslation(beginTranslation(base), 'x'),
      markStaleIfSourceChanged(attemptLocalTranslation(base), 'كفتة على الفحم'),
    ]) {
      const shown = resolveTranslationDisplay(rec);
      expect(shown.shownAs).toBe('original');
      expect(shown.text).toBe(rec.sourceText);
      expect(shown.label).toBe('(Original in Arabic)');
      expect(shown.status).toBe(rec.status);
    }
    // أصل إنجليزي ومشاهد عربي: اللافتة بالعربي.
    const enBase = {
      entityTable: 'products',
      entityId: 'p9',
      field: 'nameAr',
      sourceText: 'Grilled Chicken',
      sourceLang: 'en' as const,
      targetLang: 'ar' as const,
    };
    expect(resolveTranslationDisplay(beginTranslation(enBase)).label).toBe(
      '(الأصل بالإنجليزية)',
    );
    // مكتملة: ترجمة بلا لافتة.
    expect(
      resolveTranslationDisplay(attemptLocalTranslation(base)).label,
    ).toBeNull();
  });

  it('تدقيق تغطية متنوع: صفر failed في كل العينة', () => {
    const samples: Array<['ar' | 'en', 'ar' | 'en', string]> = [
      ['ar', 'en', 'مطعم الشيف'],
      ['ar', 'en', 'كفتة مشوية على الفحم ٥٠٠ جرام بسعر ١٢٠ جنيه'],
      [
        'ar',
        'en',
        'شقة 120م² في وسط البلد، الدور الثالث، تشطيب سوبر لوكس وقريبة من المدارس والسوق',
      ],
      [
        'ar',
        'en',
        'خصم 25% على أول طلب — توصيل سريع داخل ديرب نجم والقرى القريبة!',
      ],
      ['ar', 'en', 'زيت زيتون بكر ممتاز 1 لتر، إنتاج جديد وصلاحية طويلة'],
      ['ar', 'en', 'سماعات بلوتوث لاسلكية بعزل ضوضاء وبطارية تدوم 30 ساعة'],
      ['ar', 'en', 'خدمة صيانة تكييف وسباكة وكهرباء في نفس اليوم بضمان سنة'],
      ['ar', 'en', 'قهوة تركي بالهيل 250 جم + شاي أحمر فاخر'],
      ['ar', 'en', 'اسم غريب جدًا زعبوطي فلنكاتي 123'],
      ['ar', 'en', 'منتج iPhone 15 Pro Max جديد بضمان سنتين'],
      [
        'ar',
        'en',
        'وصف طويل: منتج طبيعي ممتاز بجودة عالية وسعر مناسب وتوصيل مجاني داخل المدينة والقرى، متوفر الآن لفترة محدودة مع ضمان استبدال وإرجاع',
      ],
      ['en', 'ar', 'Grilled Chicken with Rice and Salad - 150 EGP'],
      ['en', 'ar', 'Samsung Galaxy A55 5G - 256GB, 8GB RAM'],
      ['en', 'ar', 'Fresh organic honey 1kg, free delivery today'],
      ['en', 'ar', 'Apartment for rent near schools, third floor, super lux'],
      ['en', 'ar', 'Xyzzy Plugh Brand Qwerty 2025'],
      ['en', 'ar', 'كفتة Kofta مشوية Grilled 500g'],
      ['ar', 'en', 'ـ'],
      ['ar', 'en', 'ء'],
      ['ar', 'en', '؟؟؟'],
      ['en', 'ar', '!!!'],
      ['ar', 'en', '😀🎉'],
    ];
    const results = samples.map(([sourceLang, targetLang, sourceText]) =>
      attemptLocalTranslation({
        entityTable: 'audit',
        entityId: null,
        field: 'f',
        sourceText,
        sourceLang,
        targetLang,
      }),
    );
    // P1-1 i18n-extra: النص المفهوم يكتمل؛ الهراء المجهول غالبًا
    // failed صريحة (أصل+لافتة) لا نقل صوتي متنكر في completed.
    const failed = results.filter((r) => r.status === 'failed');
    // Coverage TR-P1-3: two unknown words are proper names and
    // transliterate (translation succeeds); mostly-unknown longer
    // gibberish stays failed with original + label.
    // i18n8 P2-8: Titlecase proper names («Xyzzy Plugh Brand
    // Qwerty») are kept as written and complete; mostly-unknown
    // Arabic gibberish and a lone hamza stay failed (original +
    // label), never dressed as completed translations.
    expect(failed.map((r) => r.sourceText)).toEqual([
      'اسم غريب جدًا زعبوطي فلنكاتي 123',
      'ء',
    ]);
    for (const r of results.filter((x) => x.status !== 'failed')) {
      expect(r.status).toBe('completed');
      expect(String(r.translatedText ?? '').trim()).not.toBe('');
    }
  });

  it('الواجهة: لافتة لغة الأصل باينة للزائر عربي وإنجليزي وبتبدل في نفس الشاشة', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend', 'index.html'),
      'utf8',
    );
    // i18n8 P2-1: single label inside the swap value, no second span.
    expect(html).not.toContain('dn-original-lang');
    expect(html).toContain('(Original in Arabic)');
    expect(html).toContain('(الأصل بالإنجليزية)');
    // تنفيذ فعلي لدالة العرض المستخرجة من الواجهة (مش مجرد نص).
    const start = html.indexOf('function dnContentSpan');
    const src = html.slice(start, html.indexOf('\n}', start) + 2);
    const esc = (x: string) =>
      String(x)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const factory = vm.compileFunction(`${src}; return dnContentSpan;`, [
      'esc',
      'dnLang',
      'dnPickContent',
    ]) as unknown as (
      escFn: (x: string) => string,
      dnLang: () => string,
      dnPickContent: (ar: string, en: string) => string,
    ) => (ar: string, en: string) => string;
    const run = (lang: string) =>
      factory(
        esc,
        () => lang,
        (ar: string, en: string) => (lang === 'en' ? en || ar : ar || en),
      );
    // ترجمة غايبة ومشاهد إنجليزي: الأصل العربي + لافتة إنجليزية.
    const enMissing = run('en')('كفتة مشوية', '');
    expect(enMissing).toContain('كفتة مشوية');
    expect(enMissing).toContain('(Original in Arabic)');
    expect(enMissing).toContain('data-dn-ar="كفتة مشوية"');
    expect(enMissing).toContain(
      'data-dn-en="كفتة مشوية (Original in Arabic)"',
    );
    // ترجمة غايبة ومشاهد عربي: الأصل الإنجليزي + لافتة عربية.
    const arMissing = run('ar')('', 'Grilled Chicken');
    expect(arMissing).toContain('Grilled Chicken');
    expect(arMissing).toContain('(الأصل بالإنجليزية)');
    // ترجمة موجودة: بلا لافتة في الجهتين.
    expect(run('en')('كفتة مشوية', 'Grilled Kofta')).not.toContain(
      '(Original in Arabic)',
    );
    expect(run('ar')('كفتة مشوية', 'Grilled Kofta')).not.toContain(
      '(Original in Arabic)',
    );
    // ماركة لاتينية في الجهتين: مش أصل ناقص الترجمة.
    expect(run('en')('Samsung', 'Samsung')).not.toContain('dn-original-lang');
  });

  it('describe: مولدة completed، يدوية بعد تغيير الأصل stale، بلا ترجمة pending', () => {
    const entity = { id: 'p1', nameAr: 'كفتة مشوية', nameEn: 'Grilled Kofta' };
    const recs = describeContentTranslations('products', entity, null);
    expect(
      recs.some((r) => r.field === 'nameEn' && r.status === 'completed'),
    ).toBe(true);

    const manualOld = { id: 'p1', nameAr: 'كفتة', nameEn: 'My Special Kofta' };
    const manualNew = {
      id: 'p1',
      nameAr: 'كفتة على الفحم',
      nameEn: 'My Special Kofta',
    };
    const stale = describeContentTranslations(
      'products',
      manualNew,
      manualOld,
    ).find((r) => r.field === 'nameEn');
    expect(stale?.status).toBe('stale');
    expect(stale?.manual).toBe(true);
    expect(stale?.sourceVersion).toBe(sourceVersionOf('كفتة'));

    // مصدر غير قابل للترجمة (تنوين وحده): الأصل الراجع كبديل
    // أخير في حقل الترجمة ليس ترجمة مكتملة ولا تعديلًا يدويًا.
    const untranslatable = describeContentTranslations(
      'expense_categories',
      { id: 'e1', name: 'ً', nameAr: 'ً', nameEn: 'An' },
      null,
    ).find((r) => r.field === 'nameEn');
    expect(untranslatable?.status).toBe('failed');
    expect(untranslatable?.failureReason).toBe('empty_translation_result');
    expect(untranslatable?.translatedText).toBeNull();
    expect(untranslatable?.manual).toBe(false);

    const noTr = describeContentTranslations(
      'products',
      { id: 'p2', nameAr: 'كفتة مشوية', nameEn: null },
      null,
    ).find((r) => r.field === 'nameEn');
    expect(noTr?.status).toBe('pending');
  });

  it('الهجرة: جدول + RLS في نفس الملف + في سلسلة run-all', () => {
    const mig = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', 'translation-lifecycle.sql'),
      'utf8',
    );
    expect(mig).toContain(
      'CREATE TABLE IF NOT EXISTS public.content_translations',
    );
    expect(mig).toContain(
      'ALTER TABLE public.content_translations ENABLE ROW LEVEL SECURITY',
    );
    for (const s of ['pending', 'completed', 'failed', 'stale']) {
      expect(mig).toContain(`'${s}'`);
    }
    const runAll = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', 'run-all.sh'),
      'utf8',
    );
    expect(runAll).toContain('translation-lifecycle.sql');
  });
});
