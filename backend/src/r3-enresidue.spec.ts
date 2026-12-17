// R3 EN residue (2026-12-17): Arabic leftovers on the English screens
// cus-011-offers, cus-016-guest-gate, cus-043-estate-tx,
// sheet-17-employee-panel, company/sheet-01 dashboard, owner-reports.
// Root causes pinned here: (1) legacy/demo rows with empty *En reached
// EN as raw Arabic — fill-on-read now fills them without touching the
// stored row or a manual translation; (2) the content translator
// turned seed names/descriptions into transliteration gibberish
// (و-glued words, units, missing vocabulary); (3) frontend composites
// (guest-gate action label, vendor/employee title, roles ممنوع banner,
// estate fields) rendered Arabic-only strings in EN.
import { readFileSync } from 'fs';
import { join } from 'path';
import { bilingualPair, fillContentI18nOnRead } from './content-i18n';

const html = readFileSync(join(__dirname, '../../frontend/index.html'), 'utf8');

describe('R3 content translator: seed/demo text becomes real English', () => {
  const cases: Array<[string, string]> = [
    ['مشويات مشكلة (1 كجم)', 'Mixed Grill (1 kg)'],
    ['كنافة نابلسية', 'Nabulsi Kunafa'],
    ['زيت عباد الشمس 1 لتر', 'Sunflower Oil 1 Liter'],
    ['فستان سهرة', 'Evening Dress'],
    ['مطعم الشيف', 'Al-Chef Restaurant'],
    ['سوبر ماركت الخير', 'Al-Khair Supermarket'],
    ['مول ديرب للأزياء', 'Diarb Fashion Mall'],
    ['محل النور للموبايلات', 'Al-Nour Mobile Shop'],
    ['وسط البلد', 'Downtown'],
    ['شقة للبيع', 'Apartment for Sale'],
    ['معلن تجريبي (أبو أحمد)', 'Demo advertiser (Abu Ahmed)'],
  ];
  it.each(cases)('%s -> %s', (ar, en) => {
    expect(bilingualPair(ar, null).en).toBe(en);
    expect(bilingualPair(ar, null).ar).toBe(ar);
  });

  it('descriptions: و-glued words, units and hours translate, no Arabic left', () => {
    const samples = [
      'كباب وكفتة وريش على الفحم مع أرز بسمتي وسلطات.',
      'كنافة بالجبن العكاوي وقطر خفيف.',
      'زيت نقي للطهي والقلي.',
      'فستان سهرة بقصّة عصرية، مقاسات 38–46.',
      'سماعات بلوتوث لاسلكية',
      'عزل ضوضاء وبطارية 30 ساعة.',
      'خصم ترحيبي على أول طلب',
      'شقة 120م — وسط البلد',
      'قريبة من المدارس والسوق',
    ];
    for (const s of samples) {
      const en = bilingualPair(s, null).en;
      expect(en).not.toMatch(/[؀-ۿ]/);
      expect(en.length).toBeGreaterThan(3);
    }
    expect(bilingualPair('عزل ضوضاء وبطارية 30 ساعة.', null).en).toContain(
      '30 hours',
    );
    expect(bilingualPair('شقة 120م — وسط البلد', null).en).toBe(
      'Apartment 120 m — Downtown',
    );
  });
});

describe('R3 fillContentI18nOnRead: legacy rows filled, originals untouched', () => {
  it('fills missing nameEn/descriptionEn on a copy, stored row unchanged', () => {
    const row = {
      id: 'p1',
      nameAr: 'مشويات مشكلة (1 كجم)',
      nameEn: null,
      description: 'كباب وكفتة وريش على الفحم مع أرز بسمتي وسلطات.',
      descriptionEn: null,
      price: 250,
    };
    const out = fillContentI18nOnRead(
      row as unknown as Record<string, unknown>,
    );
    expect(out.nameEn).toBe('Mixed Grill (1 kg)');
    expect(String(out.descriptionEn)).not.toMatch(/[؀-ۿ]/);
    expect(row.nameEn).toBeNull();
    expect(row.descriptionEn).toBeNull();
    expect(out.nameAr).toBe(row.nameAr);
    expect(out.price).toBe(250);
  });

  it('never overwrites a manual translation', () => {
    const out = fillContentI18nOnRead({
      nameAr: 'كنافة نابلسية',
      nameEn: 'My Own Kunafa',
    });
    expect(out.nameEn).toBe('My Own Kunafa');
  });

  it('fills coupon descriptionEn and listing title/features En', () => {
    const coupon = fillContentI18nOnRead({
      code: 'WELCOME10',
      description: 'خصم ترحيبي على أول طلب',
      descriptionEn: null,
    });
    expect(coupon.descriptionEn).toBe('Welcome discount on first order');
    const ad = fillContentI18nOnRead({
      titleAr: 'شقة 120م — وسط البلد',
      titleEn: null,
      features: 'قريبة من المدارس والسوق',
      featuresEn: null,
    });
    expect(String(ad.titleEn)).not.toMatch(/[؀-ۿ]/);
    expect(ad.featuresEn).toBe('Close to schools and the market');
  });
});

describe('R3 frontend pins: target screens render bilingually', () => {
  it('guest gate action label has an EN map and bilingual span', () => {
    expect(html).toContain('DN_GUEST_ACTION_EN');
    expect(html).toContain("'إتمام الطلب':'Checkout'");
    expect(html).toContain('dnContentSpan(act, dnGuestActionEn(act))');
  });

  it('estate inquiry fields are bilingual spans with m² in EN', () => {
    expect(html).toContain('dnContentSpan(l.title, l.titleEn)');
    expect(html).toContain('dnContentSpan(l.features, l.featuresEn)');
    expect(html).toContain("dnPick(' م²', ' m²')");
  });

  it('ads mapping carries En fields into listings', () => {
    expect(html).toContain('titleEn: a.titleEn');
    expect(html).toContain('featuresEn: (a.featuresEn');
  });

  it('vendor/employee panel title is bilingual (no «الطلبات» residue)', () => {
    expect(html).toContain('_vtTitleEn');
    expect(html).toContain("orders:'Orders'");
    expect(html).toContain('dnT(_vtTitle, _vtTitleEn)');
  });

  it('roles banner ممنوع/مسموح is bilingual', () => {
    expect(html).toContain(
      "dnT(v ? 'مسموح' : 'ممنوع', v ? 'Allowed' : 'Not allowed')",
    );
  });

  it('offers business name and DICT composites are translated', () => {
    expect(html).toContain('dnContentSpan(b.nameAr || b.name, b.nameEn)');
    expect(html).toContain("'العروض والخصومات':'Offers & discounts'");
    expect(html).toContain("'الطلبات والحجوزات':'Orders & bookings'");
  });
});
