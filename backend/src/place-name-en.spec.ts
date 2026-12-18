// أحمد (2026-12-15): يضيف منطقة التوصيل من→إلى وسعرها بالعربي،
// فتظهر بالإنجليزي في النسخة الإنجليزية تلقائيًا — وقابلة للتعديل،
// والعربي الأصلي محفوظ، والسعر واحد لا يتغيّر.
import * as fs from 'fs';
import * as path from 'path';
import { autoPlaceNameEn, transliterateWord } from './place-name-en';
import { DELIVERY_ZONE_EN } from './delivery-math';

describe('place-name-en — توليد اسم المنطقة بالإنجليزي', () => {
  it('الأماكن المعروفة من القاموس بنطق الخرائط المستقر', () => {
    expect(autoPlaceNameEn('ديرب نجم')).toBe('Diarb Negm');
    expect(autoPlaceNameEn('داخل مدينة ديرب نجم')).toBe(
      'Inside Diarb Negm City',
    );
    expect(autoPlaceNameEn('صفط زريق والقرى القريبة')).toBe(
      'Saft Zureiq and Nearby Villages',
    );
    expect(autoPlaceNameEn('بهنيا')).toBe('Bahnia');
    expect(autoPlaceNameEn('طحا المرج')).toBe('Taha Al-Marj');
    expect(
      autoPlaceNameEn(
        'القرى البعيدة (بهنيا — المناحريت — طحا المرج — العصايد)',
      ),
    ).toBe('Far Villages (Bahnia — Al-Manahrit — Taha Al-Marj — Al-Asayed)');
  });

  it('منطقة جديدة: العام يُترجم واسم العلم يُنطق', () => {
    expect(autoPlaceNameEn('قرية كفر الجنيدي')).toBe('Village Kafr Al-Junaidi');
    expect(autoPlaceNameEn('عزبة النور')).toBe('Ezbet Al-Nour');
    expect(autoPlaceNameEn('شارع النصر')).toBe('Street Al-Nasr');
    expect(autoPlaceNameEn('منطقة جديدة')).toBe('Area New');
  });

  it('المكتوب بالإنجليزي أو بأرقام يبقى كما هو، والفاضي فاضي', () => {
    expect(autoPlaceNameEn('New Village 2')).toBe('New Village 2');
    expect(autoPlaceNameEn('')).toBe('');
    expect(autoPlaceNameEn(null)).toBe('');
    expect(autoPlaceNameEn(undefined)).toBe('');
  });

  it('النطق ثابت وحتمي لنفس الاسم', () => {
    expect(transliterateWord('المناحريت')).toBe('Al-Mnahryt');
    expect(autoPlaceNameEn('كفر أبو نجم')).toBe(autoPlaceNameEn('كفر أبو نجم'));
  });

  it('مناطق المصفوفة الأربع لها إنجليزي', () => {
    expect(Object.keys(DELIVERY_ZONE_EN).sort()).toEqual([
      'z-city',
      'z-far',
      'z-hamlet',
      'z-near',
    ]);
    expect(DELIVERY_ZONE_EN['z-city']).toBe('Inside Diarb Negm City');
  });
});

describe('place-name-en — الحفظ والعرض (فحص ثابت)', () => {
  const admin = fs.readFileSync(
    path.join(__dirname, 'admin', 'admin.module.ts'),
    'utf-8',
  );
  const entities = fs.readFileSync(
    path.join(__dirname, 'entities.ts'),
    'utf-8',
  );
  const html = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'index.html'),
    'utf-8',
  );
  const migration = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', 'delivery-fee-place-name-en.sql'),
    'utf-8',
  );

  it('عمود placeNameEn + هجرة إضافية بـRLS وبلا جدول جديد', () => {
    expect(entities).toContain('placeNameEn');
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS "placeNameEn"');
    expect(migration).toContain('ENABLE ROW LEVEL SECURITY');
    expect(migration).not.toContain('CREATE TABLE');
  });

  it('الحفظ يولّد، وتعديل المالك يكسب، وتغيير السعر لا يمسّه', () => {
    expect(admin).toContain(
      'row.placeNameEn = dto.placeNameEn?.trim() || autoPlaceNameEn(dto.placeName)',
    );
    expect(admin).toContain(
      'dto.placeNameEn?.trim() || autoPlaceNameEn(existing.placeName)',
    );
    expect(admin).toContain('nameChanged || !f.placeNameEn');
    expect(admin).toMatch(/'placeName',\s*'placeNameEn',\s*'placeType'/);
  });

  it('الواجهة تعرض الإنجليزي في النسخة الإنجليزية والقيمة تبقى عربية', () => {
    expect(html).toContain('function dnPlaceName(f)');
    expect(html).toContain("esc(dnPlaceName(f))+' — رسوم '");
    expect(html).toContain('value="\'+esc(f.placeName)+\'"');
    expect(html).toContain('zone-name-en');
    expect(html).toContain('body.placeNameEn = enEl.value.trim()');
    expect(html).toContain('W3_ZONE_SHORT_EN');
  });
});
