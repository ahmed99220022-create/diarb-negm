// دورة حياة الترجمة (حسن وسيد 2026-12-17): pending لا تُعرض
// كمكتملة، failed ظاهرة بسببها، تعديل الأصل => stale، صاحب
// المحتوى المخول يراجع ويعدل، سياسة العرض قابلة للضبط
// والافتراضي يطابق سلوك اليوم لحد ما الباشمهندس أحمد يقرر.
import {
  attemptLocalTranslation, beginTranslation, completeTranslation,
  describeContentTranslations, failTranslation,
  applyOwnerTranslationEdit, markStaleIfSourceChanged,
  resolveDisplayPolicy, resolveTranslationDisplay, sourceVersionOf,
} from './translation-lifecycle';
import * as fs from 'fs';
import * as path from 'path';

const base = {
  entityTable: 'products', entityId: 'p1', field: 'nameEn',
  sourceText: 'كفتة مشوية', sourceLang: 'ar' as const,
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
    expect(resolveTranslationDisplay(rec, 'current'))
      .toEqual({ text: 'Grilled Kofta', status: 'completed', shownAs: 'translation' });
  });

  it('failed: الفشل ظاهر بالسبب والوقت ولا يتنكر', () => {
    const at = new Date('2026-12-17T10:00:00Z');
    const rec = failTranslation(beginTranslation(base), 'provider_down', at);
    expect(rec.status).toBe('failed');
    expect(rec.failureReason).toBe('provider_down');
    expect(rec.attemptAt).toEqual(at);
    expect(resolveTranslationDisplay(rec, 'current').status).toBe('failed');
    // نتيجة فاضية لمصدر غير فاضي = فشل صريح مش completed فاضية.
    expect(completeTranslation(beginTranslation(base), '  ').status).toBe('failed');
  });

  it('stale: تعديل الأصل بعد بناء الترجمة', () => {
    const rec = attemptLocalTranslation(base);
    expect(markStaleIfSourceChanged(rec, 'كفتة مشوية').status).toBe('completed');
    const stale = markStaleIfSourceChanged(rec, 'كفتة مشوية على الفحم');
    expect(stale.status).toBe('stale');
    expect(stale.sourceVersion).toBe(sourceVersionOf('كفتة مشوية'));
    expect(resolveTranslationDisplay(stale, 'current').status).toBe('stale');
  });

  it('صاحب المحتوى المخول يراجع ويعدل، وغيره مرفوض', () => {
    const stale = markStaleIfSourceChanged(
      attemptLocalTranslation(base), 'كفتة على الفحم');
    const edited = applyOwnerTranslationEdit(
      stale, 'owner-1', 'owner-1', 'Charcoal Kofta', 'كفتة على الفحم');
    expect(edited.status).toBe('completed');
    expect(edited.manual).toBe(true);
    expect(edited.reviewedBy).toBe('owner-1');
    expect(edited.sourceVersion).toBe(sourceVersionOf('كفتة على الفحم'));
    expect(() => applyOwnerTranslationEdit(
      stale, 'stranger', 'owner-1', 'X', 'كفتة على الفحم'))
      .toThrow('translation_edit_forbidden');
  });

  it('سياسة العرض قابلة للضبط والافتراضي الحالي', () => {
    expect(resolveDisplayPolicy({} as NodeJS.ProcessEnv)).toBe('current');
    expect(resolveDisplayPolicy(
      { TRANSLATION_DISPLAY_POLICY: 'hide' } as NodeJS.ProcessEnv)).toBe('hide');
    expect(resolveDisplayPolicy(
      { TRANSLATION_DISPLAY_POLICY: 'bogus' } as NodeJS.ProcessEnv)).toBe('current');
    const pending = beginTranslation(base);
    expect(resolveTranslationDisplay(pending, 'hide').shownAs).toBe('hidden');
    expect(resolveTranslationDisplay(pending, 'original').text).toBe('كفتة مشوية');
  });

  it('describe: مولدة completed، يدوية بعد تغيير الأصل stale، بلا ترجمة pending', () => {
    const entity = { id: 'p1', nameAr: 'كفتة مشوية', nameEn: 'Grilled Kofta' };
    const recs = describeContentTranslations('products', entity, null);
    expect(recs.some((r) => r.field === 'nameEn' && r.status === 'completed')).toBe(true);

    const manualOld = { id: 'p1', nameAr: 'كفتة', nameEn: 'My Special Kofta' };
    const manualNew = { id: 'p1', nameAr: 'كفتة على الفحم', nameEn: 'My Special Kofta' };
    const stale = describeContentTranslations('products', manualNew, manualOld)
      .find((r) => r.field === 'nameEn');
    expect(stale?.status).toBe('stale');
    expect(stale?.manual).toBe(true);
    expect(stale?.sourceVersion).toBe(sourceVersionOf('كفتة'));

    const noTr = describeContentTranslations(
      'products', { id: 'p2', nameAr: 'كفتة مشوية', nameEn: null }, null)
      .find((r) => r.field === 'nameEn');
    expect(noTr?.status).toBe('pending');
  });

  it('الهجرة: جدول + RLS في نفس الملف + في سلسلة run-all', () => {
    const mig = fs.readFileSync(path.join(
      __dirname, '..', 'migrations', 'translation-lifecycle.sql'), 'utf8');
    expect(mig).toContain('CREATE TABLE IF NOT EXISTS public.content_translations');
    expect(mig).toContain('ALTER TABLE public.content_translations ENABLE ROW LEVEL SECURITY');
    for (const s of ['pending', 'completed', 'failed', 'stale']) {
      expect(mig).toContain(`'${s}'`);
    }
    const runAll = fs.readFileSync(path.join(
      __dirname, '..', 'migrations', 'run-all.sh'), 'utf8');
    expect(runAll).toContain('translation-lifecycle.sql');
  });
});
