// ترجمة المحتوى عربي/إنجليزي (أحمد 2026-12-15): منتجات وخدمات
// وأنشطة وإعلانات ووظائف وفعاليات — الأصل محفوظ، الترجمة مولدة
// وقابلة للتعديل، الأسماء لا تُشوّه، الأرقام/الأسعار ثابتة.
import {
  translateArToEn,
  translateEnToAr,
  bilingualPair,
  resolveBilingualUpdate,
  applyContentI18n,
  detectContentLang,
  ensureLocalTranslation,
} from './content-i18n';
import {
  validateProductImport,
  PRODUCT_IMPORT_HEADERS,
} from './catalog/product-excel';
import * as fs from 'fs';
import * as path from 'path';

describe('content-i18n — ترجمة قاموسية بلا خدمة خارجية', () => {
  it('عربي -> إنجليزي: منتج معروف', () => {
    expect(translateArToEn('كفتة مشوية')).toBe('Grilled Kofta');
    expect(translateArToEn('فراخ مشوية ١ كيلو')).toBe('Grilled Chicken 1 Kilo');
    expect(translateArToEn('زيت زيتون 500 مل')).toContain('Olive Oil');
    expect(translateArToEn('زيت زيتون 500 مل')).toContain('500');
  });

  it('إنجليزي -> عربي: منتج معروف', () => {
    expect(translateEnToAr('Grilled Chicken')).toBe('فراخ مشوية');
    expect(translateEnToAr('Olive Oil 500')).toContain('زيت زيتون');
    expect(translateEnToAr('Olive Oil 500')).toContain('500');
  });

  it('سلسلة لا تفشل: أي نص غير فاضي يطلع له ناتج (إعادة محاولة + أصل أخيرًا)', () => {
    for (const t of ['ـ', 'ء', 'ًٌٍ', '؟؟؟', '😀', 'زعبوطي فلنكاتي']) {
      expect(ensureLocalTranslation(t, 'en').trim()).not.toBe('');
    }
    for (const t of ['!!!', 'Xyzzy Plugh', '😀']) {
      expect(ensureLocalTranslation(t, 'ar').trim()).not.toBe('');
    }
    expect(ensureLocalTranslation('', 'en')).toBe('');
    // جودة التغطية الموسعة: كلمات كانت بتتنطق صوتيًا بقت مترجمة.
    expect(translateArToEn('توصيل داخل القرى')).toContain('Inside');
    expect(translateArToEn('توصيل داخل القرى')).toContain('Villages');
    expect(translateArToEn('صيانة سباكة وكهرباء بضمان سنة')).toContain(
      'Plumbing',
    );
    expect(translateArToEn('صيانة سباكة وكهرباء بضمان سنة')).toContain(
      'Electricity',
    );
    expect(translateArToEn('زيت زيتون بكر')).toContain(
      'Extra Virgin Olive Oil',
    );
    expect(translateEnToAr('free delivery today')).toContain('اليوم');
    expect(translateEnToAr('near schools')).toContain('بالقرب');
    // ماركة لاتينية في نص عربي تفضل بحروفها، ونص مخلوط لا يتكسر.
    expect(translateArToEn('منتج iPhone 15 جديد')).toContain('iPhone');
    const mixed = translateEnToAr('كفتة Kofta مشوية Grilled 500g');
    expect(mixed).toContain('كفتة');
    expect(mixed).toContain('500g');
  });

  it('الماركة/الاسم العلم لا يُشوّه', () => {
    // إنجليزي مجهول يفضل بحروفه في العربي.
    expect(translateEnToAr('Zylophone X200')).toContain('Zylophone');
    // عربي مجهول يُنطق صوتيًا لا يُترجم معناه.
    const en = translateArToEn('منتج الشيف');
    expect(en).toContain('Product');
    expect(en).toMatch(/Al-/);
  });

  it('الأرقام والأسعار ثابتة القيمة في الجهتين', () => {
    expect(translateArToEn('عرض خصم ٢٥٪')).toContain('25');
    expect(translateEnToAr('Discount 25%')).toContain('25');
  });

  it('bilingualPair: الأصل حرفيًا في حقله والترجمة في حقل منفصل', () => {
    expect(bilingualPair('كفتة مشوية', null)).toEqual({
      ar: 'كفتة مشوية',
      en: 'Grilled Kofta',
    });
    // أصل إنجليزي: ترجمته العربية مخزنة في جهة ar والأصل حرفيًا
    // في en (فجوة EN->AR 2026-12-16 — قبل كده الجهتين إنجليزي).
    expect(bilingualPair('R2 owner job 7', null)).toEqual({
      ar: 'R2 مالك وظيفة 7',
      en: 'R2 owner job 7',
    });
    expect(bilingualPair('Grilled Chicken', null)).toEqual({
      ar: 'فراخ مشوية',
      en: 'Grilled Chicken',
    });
    expect(bilingualPair('كفتة', 'My Kofta')).toEqual({
      ar: 'كفتة',
      en: 'My Kofta',
    });
    // إنجليزي مكتوب وحده والأصلي فاضي: الأصل محفوظ في حقل
    // الإنجليزي والترجمة العربية تتملى في الأصلي الفاضي بس.
    expect(bilingualPair(null, 'Grilled Chicken')).toEqual({
      ar: 'فراخ مشوية',
      en: 'Grilled Chicken',
    });
    expect(bilingualPair('', '')).toEqual({ ar: '', en: '' });
    expect(detectContentLang('كفتة')).toBe('ar');
    expect(detectContentLang('Kofta')).toBe('en');
  });

  it('تعديل الأصل: اليدوي يفضل stale (لا يُمسح) والمولد يتجدد', () => {
    const out = resolveBilingualUpdate(
      'كفتة',
      'My Special Kofta',
      'فراخ',
      'My Special Kofta',
    );
    expect(out.ar).toBe('فراخ');
    // Manual twin kept in storage; lifecycle marks it stale and
    // the read path masks it to original + language label.
    expect(out.en).toBe('My Special Kofta');
    // إنجليزي مولد: يتجدد مع الأصل.
    expect(
      resolveBilingualUpdate('كفتة', 'Kofta', 'فراخ مشوية', 'Kofta'),
    ).toEqual({ ar: 'فراخ مشوية', en: 'Grilled Chicken' });
    // مسح الإنجليزي = إعادة توليد.
    expect(resolveBilingualUpdate('كفتة', 'Kofta', 'كفتة', '')).toEqual({
      ar: 'كفتة',
      en: 'Kofta',
    });
    // تغيير الأصل لإنجليزي: العربي المخزن يتولد منه والإنجليزي حرفيًا.
    expect(
      resolveBilingualUpdate(
        'مطلوب موظف',
        'Employee Wanted',
        'R2 owner job 7',
        'Employee Wanted',
      ),
    ).toEqual({ ar: 'R2 مالك وظيفة 7', en: 'R2 owner job 7' });
    // تعديل الترجمة يدويًا لا يعيد ترجمتها فوق الأصل أبدًا.
    expect(
      resolveBilingualUpdate(
        'عاوز موظف شاطر',
        'Employee Wanted',
        'عاوز موظف شاطر',
        'Senior Employee Wanted',
      ),
    ).toEqual({ ar: 'عاوز موظف شاطر', en: 'Senior Employee Wanted' });
    // Notify7 P1-2: Arabic twin generated from old English
    // regenerates when the English original is edited.
    const regen = resolveBilingualUpdate(
      'R2 مالك وظيفة 7',
      'R2 owner job 7',
      'R2 مالك وظيفة 7',
      'Owner Job',
    );
    expect(regen.en).toBe('Owner Job');
    expect(regen.ar).not.toBe('R2 مالك وظيفة 7');
  });

  it('حفظان متزامنان من نسختين قديمتين: ترجمة النسخة القديمة لا تُقرأ يدوية', () => {
    // النسخة الخاسرة تحمل nameEn المولدة من الأصل قبل التعديلين،
    // بينما قاعدة البيانات تحمل تعديل الطرف الآخر. اختلاف الجهتين
    // عن الصف الحالي لا يعني أن صاحب المحتوى عدّل الترجمة يدويًا.
    const staleAutoEn = ensureLocalTranslation('شحن سريع 123', 'en');
    const currentEn = ensureLocalTranslation('توصيل طلبات 123', 'en');
    expect(
      resolveBilingualUpdate(
        'توصيل طلبات 123',
        currentEn,
        'توصيل سريع 123',
        staleAutoEn,
      ),
    ).toEqual({
      ar: 'توصيل سريع 123',
      en: ensureLocalTranslation('توصيل سريع 123', 'en'),
    });
  });

  it('manual EN edit never back-translates over the Arabic original', () => {
    // Regression (e2e-rest manual candidate): nameAr original whose
    // generated English round-trips byte-identically was misread as
    // a generated twin, so a manual nameEn edit overwrote nameAr
    // with its back-translation and lifecycle recorded manual=false.
    const product: Record<string, unknown> = {
      nameAr: 'كفتة مشوية',
      nameEn: 'House Grilled Kofta Special',
    };
    applyContentI18n(product, {
      nameAr: 'كفتة مشوية',
      nameEn: 'Grilled Kofta',
    });
    expect(product.nameAr).toBe('كفتة مشوية');
    expect(product.nameEn).toBe('House Grilled Kofta Special');
    // Source edit after the manual edit: manual text kept (stale),
    // original is the new Arabic literal.
    const edited: Record<string, unknown> = {
      nameAr: 'كفتة على الفحم',
      nameEn: 'House Grilled Kofta Special',
    };
    applyContentI18n(edited, {
      nameAr: 'كفتة مشوية',
      nameEn: 'House Grilled Kofta Special',
    });
    expect(edited.nameAr).toBe('كفتة على الفحم');
    expect(edited.nameEn).toBe('House Grilled Kofta Special');
    // Common expense/subscription vocabulary translates (must
    // succeed; no failed/null twin for known-domain words).
    expect(translateArToEn('مصروفات أكل')).toBe('Expenses Food');
    expect(translateArToEn('اشتراك شهري')).toBe('Subscription Monthly');
    expect(translateArToEn('اشتراك سنوي')).toBe('Subscription Annual');
  });

  it('applyContentI18n: كل أزواج المحتوى، وأسماء الأشخاص بره', () => {
    const product: Record<string, unknown> = {
      nameAr: 'بيتزا خضار',
      nameEn: null,
      description: 'طازجة كل يوم',
      descriptionEn: null,
      price: 150,
    };
    applyContentI18n(product);
    expect(product.nameEn).toBe('Vegetable Pizza');
    expect(product.descriptionEn).toContain('Fresh');
    expect(product.price).toBe(150);

    const job: Record<string, unknown> = {
      title: 'مطلوب موظف',
      titleEn: null,
      companyName: 'شركة النور',
      companyNameEn: null,
      description: 'دوام كامل',
      descriptionEn: null,
    };
    applyContentI18n(job);
    expect(job.title).toBe('مطلوب موظف');
    expect(job.titleEn).toBe('Employee Wanted');
    expect(String(job.companyNameEn)).toContain('Company');
    expect(job.descriptionEn).toBe('Full Time');

    // وظيفة بعنوان إنجليزي: الأصل حرفيًا في title/titleEn
    // وترجمته العربية مخزنة في التوأم titleAr (EN->AR).
    const ownerJob: Record<string, unknown> = {
      title: 'R2 owner job 7',
      titleAr: null,
      titleEn: null,
      companyName: 'R2 Company',
      companyNameAr: null,
      companyNameEn: null,
      description: 'Full time job',
      descriptionAr: null,
      descriptionEn: null,
    };
    applyContentI18n(ownerJob);
    expect(ownerJob.title).toBe('R2 owner job 7');
    expect(ownerJob.titleEn).toBe('R2 owner job 7');
    expect(ownerJob.titleAr).toBe('R2 مالك وظيفة 7');
    expect(ownerJob.companyName).toBe('R2 Company');
    expect(String(ownerJob.companyNameAr)).toContain('شركة');
    expect(ownerJob.description).toBe('Full time job');
    expect(String(ownerJob.descriptionAr)).toContain('وظيفة');

    // أسماء *Ar الإنجليزية: الأصل يتنقل حرفيًا لـ*En والعربي
    // المخزن يحل في *Ar؛ وname غير العربي يفضل مع توأم nameAr.
    const named: Record<string, unknown> = {
      nameAr: 'Grilled Chicken',
      nameEn: null,
      titleAr: 'Senior Job',
      titleEn: null,
    };
    applyContentI18n(named);
    expect(named.nameAr).toBe('فراخ مشوية');
    expect(named.nameEn).toBe('Grilled Chicken');
    expect(String(named.titleAr)).toContain('وظيفة');
    expect(named.titleEn).toBe('Senior Job');
    const company: Record<string, unknown> = {
      name: 'Nile Company',
      nameAr: null,
      nameEn: null,
    };
    applyContentI18n(company);
    expect(company.name).toBe('Nile Company');
    expect(company.nameEn).toBe('Nile Company');
    expect(String(company.nameAr)).toContain('شركة');

    // صف قديم أصلُه إنجليزي وتوأمه فاضي: العربي يتولد عند الحفظ،
    // وتغيير الأصل يجدد التوأم المولد بس لا اليدوي.
    const legacy: Record<string, unknown> = {
      title: 'Grilled Chicken',
      titleAr: null,
      titleEn: 'Grilled Chicken',
    };
    applyContentI18n(legacy, {
      title: 'Grilled Chicken',
      titleAr: null,
      titleEn: 'Grilled Chicken',
    });
    expect(legacy.titleAr).toBe('فراخ مشوية');
    const changed: Record<string, unknown> = {
      title: 'Olive Oil',
      titleAr: 'فراخ مشوية',
      titleEn: 'Grilled Chicken',
    };
    applyContentI18n(changed, {
      title: 'Grilled Chicken',
      titleAr: 'فراخ مشوية',
      titleEn: 'Grilled Chicken',
    });
    expect(changed.titleAr).toBe('زيت زيتون');
    expect(changed.titleEn).toBe('Olive Oil');

    // تحديث كيان كامل أرسل nameEn=null (نموذج المنتج): الترجمة
    // المولدة ترجع لحقلها ولا تُحفظ null؛ الأصل لا يُمس.
    const upd: Record<string, unknown> = { nameAr: 'كفتة', nameEn: null };
    applyContentI18n(upd, { nameAr: 'كفتة', nameEn: 'Kofta' });
    expect(upd.nameAr).toBe('كفتة');
    expect(upd.nameEn).toBe('Kofta');

    // كيان بلا حقل إنجليزي (اسم شخص) لا يُلمس.
    const user: Record<string, unknown> = { name: 'أحمد نجاح' };
    applyContentI18n(user);
    expect(user).toEqual({ name: 'أحمد نجاح' });
  });

  it('Excel: الأصل حرفيًا في حقله والترجمة منفصلة، والسعر ثابت', () => {
    const header = [...PRODUCT_IMPORT_HEADERS];
    const arRow = header.map(() => '');
    arRow[0] = 'كفتة مشوية';
    arRow[1] = '150';
    arRow[3] = 'طازجة';
    const enRow = header.map(() => '');
    enRow[0] = 'Grilled Chicken';
    enRow[1] = '200.50';
    const res = validateProductImport([header, arRow, enRow], {});
    expect(res.errors).toEqual([]);
    expect(res.valid[0].data.nameAr).toBe('كفتة مشوية');
    expect(res.valid[0].data.nameEn).toBe('Grilled Kofta');
    expect(res.valid[0].data.price).toBe(150);
    expect(res.valid[1].data.nameEn).toBe('Grilled Chicken');
    // الاسم الإنجليزي في عمود الاسم: أصله في nameEn وترجمته
    // العربية مخزنة في nameAr (EN->AR).
    expect(res.valid[1].data.nameAr).toBe('فراخ مشوية');
    expect(res.valid[1].data.price).toBe(200.5);
  });

  it('المشترك مسجل في app.module والهجرة في السلسلة قبل كنس RLS', () => {
    const root = path.join(__dirname, '..');
    const app = fs.readFileSync(path.join(root, 'src/app.module.ts'), 'utf8');
    expect(app).toContain('subscribers: [ContentI18nSubscriber]');
    const runAll = fs.readFileSync(
      path.join(root, 'migrations/run-all.sh'),
      'utf8',
    );
    expect(runAll.indexOf('content-i18n-columns.sql')).toBeLessThan(
      runAll.indexOf('rls-deny-all-tables.sql'),
    );
    const mig = fs.readFileSync(
      path.join(root, 'migrations/content-i18n-columns.sql'),
      'utf8',
    );
    expect(mig).toContain('ENABLE ROW LEVEL SECURITY');
    expect(mig).toContain("'products', 'nameEn'");
    const migAr = fs.readFileSync(
      path.join(root, 'migrations/content-i18n-ar-columns.sql'),
      'utf8',
    );
    expect(migAr).toContain('ENABLE ROW LEVEL SECURITY');
    expect(migAr).toContain("'jobs', 'titleAr'");
    expect(runAll.indexOf('content-i18n-ar-columns.sql')).toBeLessThan(
      runAll.indexOf('rls-deny-all-tables.sql'),
    );
  });

  it('العروض ترجع الأصل والترجمة المنفصلة معًا (وظائف/بانر/كوبون/منتج)', () => {
    const src = (rel: string) =>
      fs.readFileSync(path.join(__dirname, rel), 'utf8');
    const jobs = src('jobs/jobs.module.ts');
    expect(jobs).toMatch(
      /title: j\.title,\s*titleAr: j\.titleAr \?\? null,\s*titleEn: j\.titleEn \?\? null/,
    );
    expect(jobs).toContain('companyNameEn: j.companyNameEn ?? null');
    expect(jobs).toContain('titleEn: s.titleEn ?? null');
    expect(src('banners/banners.module.ts')).toMatch(
      /title: b\.title,\s*titleAr: b\.titleAr \?\? null,\s*titleEn: b\.titleEn \?\? null/,
    );
    expect(src('coupons/coupons.module.ts')).toContain(
      'descriptionEn: c.descriptionEn ?? null',
    );
    // عرض المنتجات عند القراءة لا يستبدل الاسم/الوصف الأصلي بترجمته.
    const catalog = src('catalog/catalog.module.ts');
    expect(catalog).toContain('nameAr: nm.ar || p.nameAr,');
    expect(catalog).toContain('descriptionAr: p.descriptionAr');
    expect(catalog).not.toContain('description: ds.ar,');
  });

  it('الواجهة: عرض بلغة الشاشة وبحث باللغتين وتبديل في نفس المكان', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend/index.html'),
      'utf8',
    );
    expect(html).toContain('dnContentSpan(p.nameAr || p.name, p.nameEn)');
    expect(html).toContain('matchAr(p.nameEn,q)');
    expect(html).toContain('dnSwapContent(lang)');
    expect(html).toContain('pf-name-en');
  });
});
