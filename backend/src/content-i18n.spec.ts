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

  it('bilingualPair: الأصل حرفيًا في حقل لغته', () => {
    expect(bilingualPair('كفتة مشوية', null))
      .toEqual({ ar: 'كفتة مشوية', en: 'Grilled Kofta' });
    expect(bilingualPair('Grilled Chicken', null))
      .toEqual({ ar: 'فراخ مشوية', en: 'Grilled Chicken' });
    expect(bilingualPair('كفتة', 'My Kofta'))
      .toEqual({ ar: 'كفتة', en: 'My Kofta' });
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
    expect(job.titleEn).toBe('Employee Wanted');
    expect(String(job.companyNameEn)).toContain('Company');
    expect(job.descriptionEn).toBe('Full Time');

    // كيان بلا حقل إنجليزي (اسم شخص) لا يُلمس.
    const user: Record<string, unknown> = { name: 'أحمد نجاح' };
    applyContentI18n(user);
    expect(user).toEqual({ name: 'أحمد نجاح' });
  });

  it('Excel: منتج عربي أو إنجليزي يطلع باللغتين، والسعر ثابت', () => {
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
    expect(res.valid[1].data.nameAr).toBe('فراخ مشوية');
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

  it('الواجهة: عرض بلغة الشاشة وبحث باللغتين وتبديل في نفس المكان', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', '..', 'frontend/index.html'), 'utf8');
    expect(html).toContain('dnContentSpan(p.nameAr || p.name, p.nameEn)');
    expect(html).toContain('matchAr(p.nameEn,q)');
    expect(html).toContain('dnSwapContent(lang)');
    expect(html).toContain('pf-name-en');
  });
});
