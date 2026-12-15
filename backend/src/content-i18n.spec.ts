// ترجمة المحتوى عربي/إنجليزي (أحمد 2026-12-15): منتجات وخدمات
// وأنشطة وإعلانات ووظائف وفعاليات — الأصل محفوظ، الترجمة مولدة
// وقابلة للتعديل، الأسماء لا تُشوّه، الأرقام/الأسعار ثابتة.
import {
  translateArToEn, translateEnToAr, bilingualPair,
  resolveBilingualUpdate, applyContentI18n, detectContentLang,
} from './content-i18n';
import { validateProductImport, PRODUCT_IMPORT_HEADERS } from './catalog/product-excel';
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
    expect(bilingualPair('كفتة مشوية', null))
      .toEqual({ ar: 'كفتة مشوية', en: 'Grilled Kofta' });
    // أصل إنجليزي لا يُستبدل بترجمته العربية في حقله أبدًا
    // (fix-r2-forms: عنوان وظيفة 'R2 owner job N' رجع
    // 'R2 owner وظيفة N') — حقل الإنجليزي هو الأصل حرفيًا.
    expect(bilingualPair('R2 owner job 7', null))
      .toEqual({ ar: 'R2 owner job 7', en: 'R2 owner job 7' });
    expect(bilingualPair('Grilled Chicken', null))
      .toEqual({ ar: 'Grilled Chicken', en: 'Grilled Chicken' });
    expect(bilingualPair('كفتة', 'My Kofta'))
      .toEqual({ ar: 'كفتة', en: 'My Kofta' });
    // إنجليزي مكتوب وحده والأصلي فاضي: الأصل محفوظ في حقل
    // الإنجليزي والترجمة العربية تتملى في الأصلي الفاضي بس.
    expect(bilingualPair(null, 'Grilled Chicken'))
      .toEqual({ ar: 'فراخ مشوية', en: 'Grilled Chicken' });
    expect(bilingualPair('', '')).toEqual({ ar: '', en: '' });
    expect(detectContentLang('كفتة')).toBe('ar');
    expect(detectContentLang('Kofta')).toBe('en');
  });

  it('التعديل اليدوي للترجمة لا يُمسح عند تغيير الأصل', () => {
    // إنجليزي يدوي مختلف عن المولد: يفضل.
    expect(resolveBilingualUpdate('كفتة', 'My Special Kofta', 'فراخ', 'My Special Kofta'))
      .toEqual({ ar: 'فراخ', en: 'My Special Kofta' });
    // إنجليزي مولد: يتجدد مع الأصل.
    expect(resolveBilingualUpdate('كفتة', 'Kofta', 'فراخ مشوية', 'Kofta'))
      .toEqual({ ar: 'فراخ مشوية', en: 'Grilled Chicken' });
    // مسح الإنجليزي = إعادة توليد.
    expect(resolveBilingualUpdate('كفتة', 'Kofta', 'كفتة', ''))
      .toEqual({ ar: 'كفتة', en: 'Kofta' });
    // تغيير الأصل لإنجليزي: يفضل حرفيًا في حقله، والمولد يتجدد له.
    expect(resolveBilingualUpdate('مطلوب موظف', 'Employee Wanted', 'R2 owner job 7', 'Employee Wanted'))
      .toEqual({ ar: 'R2 owner job 7', en: 'R2 owner job 7' });
    // تعديل الترجمة يدويًا لا يعيد ترجمتها فوق الأصل أبدًا.
    expect(resolveBilingualUpdate('مطلوب موظف', 'Employee Wanted', 'مطلوب موظف', 'Senior Employee Wanted'))
      .toEqual({ ar: 'مطلوب موظف', en: 'Senior Employee Wanted' });
    expect(resolveBilingualUpdate('R2 owner job 7', 'R2 owner job 7', 'R2 owner job 7', 'وظيفة المالك'))
      .toEqual({ ar: 'R2 owner job 7', en: 'وظيفة المالك' });
  });

  it('applyContentI18n: كل أزواج المحتوى، وأسماء الأشخاص بره', () => {
    const product: Record<string, unknown> = {
      nameAr: 'بيتزا خضار', nameEn: null,
      description: 'طازجة كل يوم', descriptionEn: null, price: 150,
    };
    applyContentI18n(product);
    expect(product.nameEn).toBe('Vegetable Pizza');
    expect(product.descriptionEn).toContain('Fresh');
    expect(product.price).toBe(150);

    const job: Record<string, unknown> = {
      title: 'مطلوب موظف', titleEn: null,
      companyName: 'شركة النور', companyNameEn: null,
      description: 'دوام كامل', descriptionEn: null,
    };
    applyContentI18n(job);
    expect(job.title).toBe('مطلوب موظف');
    expect(job.titleEn).toBe('Employee Wanted');
    expect(String(job.companyNameEn)).toContain('Company');
    expect(job.descriptionEn).toBe('Full Time');

    // وظيفة المالك بعنوان إنجليزي (fix-r2-forms): العنوان يرجع
    // حرفيًا والترجمة/النسخة الإنجليزية في حقلها المنفصل بس.
    const ownerJob: Record<string, unknown> = {
      title: 'R2 owner job 7', titleEn: null,
      companyName: 'R2 Company', companyNameEn: null,
      description: 'Full time job', descriptionEn: null,
    };
    applyContentI18n(ownerJob);
    expect(ownerJob.title).toBe('R2 owner job 7');
    expect(ownerJob.titleEn).toBe('R2 owner job 7');
    expect(ownerJob.companyName).toBe('R2 Company');
    expect(ownerJob.description).toBe('Full time job');

    // نفس الحماية لأسماء nameAr/titleAr/name الإنجليزية.
    const named: Record<string, unknown> = {
      nameAr: 'Grilled Chicken', nameEn: null,
      titleAr: 'Senior Job', titleEn: null,
    };
    applyContentI18n(named);
    expect(named.nameAr).toBe('Grilled Chicken');
    expect(named.nameEn).toBe('Grilled Chicken');
    expect(named.titleAr).toBe('Senior Job');
    const company: Record<string, unknown> = { name: 'Nile Company', nameEn: null };
    applyContentI18n(company);
    expect(company.name).toBe('Nile Company');
    expect(company.nameEn).toBe('Nile Company');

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
    arRow[0] = 'كفتة مشوية'; arRow[1] = '150'; arRow[3] = 'طازجة';
    const enRow = header.map(() => '');
    enRow[0] = 'Grilled Chicken'; enRow[1] = '200.50';
    const res = validateProductImport([header, arRow, enRow], {});
    expect(res.errors).toEqual([]);
    expect(res.valid[0].data.nameAr).toBe('كفتة مشوية');
    expect(res.valid[0].data.nameEn).toBe('Grilled Kofta');
    expect(res.valid[0].data.price).toBe(150);
    expect(res.valid[1].data.nameEn).toBe('Grilled Chicken');
    // الاسم الإنجليزي المكتوب في عمود الاسم يفضل حرفيًا فيه،
    // لا يُستبدل بترجمته العربية.
    expect(res.valid[1].data.nameAr).toBe('Grilled Chicken');
    expect(res.valid[1].data.price).toBe(200.5);
  });

  it('المشترك مسجل في app.module والهجرة في السلسلة قبل كنس RLS', () => {
    const root = path.join(__dirname, '..');
    const app = fs.readFileSync(path.join(root, 'src/app.module.ts'), 'utf8');
    expect(app).toContain('subscribers: [ContentI18nSubscriber]');
    const runAll = fs.readFileSync(
      path.join(root, 'migrations/run-all.sh'), 'utf8');
    expect(runAll.indexOf('content-i18n-columns.sql'))
      .toBeLessThan(runAll.indexOf('rls-deny-all-tables.sql'));
    const mig = fs.readFileSync(
      path.join(root, 'migrations/content-i18n-columns.sql'), 'utf8');
    expect(mig).toContain('ENABLE ROW LEVEL SECURITY');
    expect(mig).toContain("'products', 'nameEn'");
  });

  it('العروض ترجع الأصل والترجمة المنفصلة معًا (وظائف/بانر/كوبون/منتج)', () => {
    const src = (rel: string) => fs.readFileSync(
      path.join(__dirname, rel), 'utf8');
    const jobs = src('jobs/jobs.module.ts');
    expect(jobs).toContain('title: j.title, titleEn: j.titleEn ?? null');
    expect(jobs).toContain('companyNameEn: j.companyNameEn ?? null');
    expect(jobs).toContain('titleEn: s.titleEn ?? null');
    expect(src('banners/banners.module.ts'))
      .toContain('title: b.title, titleEn: b.titleEn ?? null');
    expect(src('coupons/coupons.module.ts'))
      .toContain('descriptionEn: c.descriptionEn ?? null');
    // عرض المنتجات عند القراءة لا يستبدل الاسم/الوصف الأصلي بترجمته.
    const catalog = src('catalog/catalog.module.ts');
    expect(catalog).toContain(
      'nameAr: p.nameAr?.trim() ? p.nameAr : (nm.ar || p.nameAr)');
    expect(catalog).not.toContain('description: ds.ar,');
  });

  it('الواجهة: عرض بلغة الشاشة وبحث باللغتين وتبديل في نفس المكان', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend/index.html'), 'utf8');
    expect(html).toContain('dnContentSpan(p.nameAr || p.name, p.nameEn)');
    expect(html).toContain('matchAr(p.nameEn,q)');
    expect(html).toContain('dnSwapContent(lang)');
    expect(html).toContain('pf-name-en');
  });
});
