// i18n8 meaning fix (adv8 i18n-meaning, P0=0 P1=3 P2=8):
// stale manual twins never reach the customer as current,
// «X free» is خالٍ من (never مجاني), polysemous content words
// translate only in a disambiguating phrase, and the P2
// terminology/label/messageEn/quality-gate items are pinned.
import * as fs from 'fs';
import * as path from 'path';
import {
  assessTranslationQuality,
  bilingualPair,
  fetchStaleTranslationFields,
  fillContentI18nOnRead,
  maskStaleTranslationFields,
  resolveBilingualUpdate,
  staleFieldsMatchingRow,
  translateArToEn,
  translateEnToAr,
} from './content-i18n';
import { errorMessageEn } from './http-exception-filter';
import { ROLE_AR } from './notification-copy';
import { fieldLabelEn } from './validation-ar';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const html = () =>
  fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend/index.html'),
    'utf8',
  );

describe('i18n8 P1-1 stale manual twin masked on customer read', () => {
  it('update regenerates twin; legacy stale manual twin masked on read', () => {
    // Notify7 P1-2: an Arabic-only edit no longer creates a new
    // stale manual twin — the twin regenerates from the new
    // original, so the fresh pair reads back unmasked.
    const pair = resolveBilingualUpdate(
      'كفتة',
      'My Kofta',
      'فراخ مشوية',
      'My Kofta',
    );
    expect(pair).toEqual({ ar: 'فراخ مشوية', en: 'Grilled Chicken' });
    const fresh = fillContentI18nOnRead({
      nameAr: pair.ar,
      nameEn: pair.en,
    }) as Record<string, unknown>;
    expect(fresh.nameEn).toBe('Grilled Chicken');
    expect(fresh.nameEnTranslationStale).toBeUndefined();
    // A legacy row still carrying a recorded stale manual twin
    // is masked to original+label on customer read; the stored
    // manual text itself is untouched by masking.
    const row = fillContentI18nOnRead(
      { nameAr: 'فراخ مشوية', nameEn: 'My Kofta' },
      ['nameEn'],
    ) as Record<string, unknown>;
    expect(row.nameEn).toBeNull();
    expect(row.nameAr).toBe('فراخ مشوية');
    expect(row.nameEnTranslationStale).toBe(true);
    expect(row.translationStaleFields).toEqual(['nameEn']);
  });
  it('hide policy empties + marks; current policy keeps + marks', () => {
    const prev = process.env.TRANSLATION_DISPLAY_POLICY;
    try {
      process.env.TRANSLATION_DISPLAY_POLICY = 'hide';
      const hidden = maskStaleTranslationFields({ nameEn: 'Old' }, [
        'nameEn',
      ]) as Record<string, unknown>;
      expect(hidden.nameEn).toBe('');
      expect(hidden.nameEnTranslationHidden).toBe(true);
      process.env.TRANSLATION_DISPLAY_POLICY = 'current';
      const kept = maskStaleTranslationFields({ nameEn: 'Old' }, [
        'nameEn',
      ]) as Record<string, unknown>;
      expect(kept.nameEn).toBe('Old');
      expect(kept.nameEnTranslationStale).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.TRANSLATION_DISPLAY_POLICY;
      else process.env.TRANSLATION_DISPLAY_POLICY = prev;
    }
  });
  it('fetch + match: only a recorded twin still on the row masks', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const ds = {
      query: jest.fn(async () => [
        { entityId: id, field: 'nameEn', translatedText: 'My Kofta' },
        { entityId: id, field: 'descriptionEn', translatedText: 'Old desc' },
      ]),
    };
    const map = await fetchStaleTranslationFields(ds, 'products', [id]);
    expect(
      staleFieldsMatchingRow(
        { nameEn: 'My Kofta', descriptionEn: 'New manual desc' },
        map.get(id),
      ),
    ).toEqual(['nameEn']);
    const broken = {
      query: jest.fn(async () => {
        throw new Error('no table');
      }),
    };
    expect(
      (await fetchStaleTranslationFields(broken, 'products', [id])).size,
    ).toBe(0);
  });
  it('customer read paths consume stale state', () => {
    const cat = read('catalog/catalog.module.ts');
    for (const table of ['products', 'vendors', 'categories'])
      expect(cat).toContain(`'${table}'`);
    expect(cat).toContain('fetchStaleTranslationFields');
    expect(cat).toContain('maskStaleTranslationFields(presented, stale)');
    expect(read('coupons/coupons.module.ts')).toContain("'coupons'");
    const ops = read('ops/ops.module.ts');
    expect(ops).toContain("'ad_campaigns'");
    expect(ops).toContain("'news_items'");
  });
});

describe('i18n8 P1-2 «X free» = خالٍ من, never مجاني', () => {
  it.each([
    'Gluten free',
    'gluten-free',
    'Sugar free',
    'sugar-free',
    'Lactose free',
    'Dairy free',
    'free of sugar',
    'free from gluten',
    'gluten and sugar free',
  ])('%s', (src) => {
    const ar = translateEnToAr(src);
    expect(ar).toContain('خالٍ من');
    expect(ar).not.toContain('مجاني');
    expect(assessTranslationQuality(src, 'ar').complete).toBe(true);
    expect(bilingualPair(src, null).ar).toContain('خالٍ من');
  });
});

describe('i18n8 P1-3 polysemous words only in phrase context', () => {
  it('مضاد/شراب meanings follow the phrase, alone = original+label', () => {
    expect(translateArToEn('مضاد التهاب')).toMatch(/anti-inflammatory/i);
    expect(translateArToEn('مضاد التهاب')).not.toMatch(/antibiotic/i);
    expect(translateArToEn('مضاد حيوي')).toMatch(/antibiotic/i);
    expect(translateArToEn('شراب كحة')).toMatch(/cough syrup/i);
    expect(translateArToEn('شراب قطن')).toMatch(/cotton socks/i);
    for (const alone of [
      'مضاد',
      'شراب',
      'قرص',
      'دور',
      'عرض',
      'سوداني',
      'حار',
      'كشف',
    ]) {
      expect(assessTranslationQuality(alone, 'en').complete).toBe(false);
      expect(bilingualPair(alone, null).en).toBe('');
    }
  });
  it('disambiguated phrases still translate complete', () => {
    expect(translateArToEn('قرص واحد كل ٨ ساعات')).toMatch(/tablet/i);
    expect(translateArToEn('قرص صلب')).toMatch(/hard disk/i);
    expect(translateArToEn('فول سوداني')).toMatch(/peanuts/i);
    expect(translateArToEn('أكل حار')).toMatch(/spicy food/i);
    expect(translateArToEn('جو حار')).toMatch(/hot weather/i);
    expect(translateArToEn('كشف حساب')).toMatch(/account statement/i);
    expect(translateArToEn('كشف طبي')).toMatch(/medical checkup/i);
    expect(translateArToEn('عرض خاص')).toMatch(/special offer/i);
    expect(translateArToEn('دور أرضي')).toMatch(/ground floor/i);
  });
});

describe('i18n8 P2-8 EN->AR overrides + quality gate', () => {
  it('used/allergic/pregnant keep their meaning', () => {
    expect(translateEnToAr('used car')).toContain('مستعملة');
    expect(translateEnToAr('used car')).not.toContain('يستخدم');
    expect(translateEnToAr('allergic to nuts')).toContain('حساسية');
    expect(translateEnToAr('pregnant')).toBe('حامل');
    expect(translateEnToAr('pregnant women')).toContain('حوامل');
  });
  it('one unknown word in a short EN text is incomplete; names pass', () => {
    expect(assessTranslationQuality('fresh zorbax bread', 'ar').complete).toBe(
      false,
    );
    expect(assessTranslationQuality('Ahmed Nagah', 'ar').complete).toBe(true);
    expect(bilingualPair('fresh zorbax bread', null).ar).toBe('');
  });
  it('backend terminology: نشاط = Business', () => {
    expect(translateArToEn('نشاط')).toBe('Business');
  });
});

describe('i18n8 P2-6 messageEn dynamic detail', () => {
  it('field label itself is translated', () => {
    expect(errorMessageEn('«التقييم» مطلوب')).toBe('«Rating» is required');
    expect(errorMessageEn('«السعر» قصير جدًا — الحد الأدنى 3 أحرف')).toBe(
      '«Price» is too short — minimum 3 characters',
    );
    expect(fieldLabelEn('التقييم')).toBe('Rating');
  });
  it('unknown Arabic label = empty (original + label), never half-EN', () => {
    expect(errorMessageEn('«زعبوطي» مطلوب')).toBe('');
  });
  it('dynamic suffix detail is preserved, not dropped', () => {
    expect(
      errorMessageEn(
        'ماعندكش صلاحية تنفيذ هذا الإجراء (الصلاحية المطلوبة: admin.users)',
      ),
    ).toContain('required permission: admin.users');
    const withDetail = errorMessageEn(
      'ماعندكش صلاحية تنفيذ هذا الإجراء (زعبوطي فلنكاتي برقوقي)',
    );
    expect(withDetail).toContain('Original in Arabic: زعبوطي فلنكاتي برقوقي');
  });
});

describe('i18n8 P2-7 roles aligned', () => {
  it('owner = platform owner, vendor = business owner', () => {
    expect(ROLE_AR.owner).toBe('مالك المنصة');
    expect(ROLE_AR.admin).toBe('مالك المنصة');
    expect(ROLE_AR.vendor).toBe('صاحب نشاط');
    expect(ROLE_AR.delivery_company).toBe('شركة توصيل');
  });
});

describe('i18n8 P2-1/P2-5 frontend label once, swap keeps label', () => {
  function harness(lang: string) {
    const h = html();
    const start = h.indexOf('function dnPickContent');
    const end = h.indexOf('/* ===== Team C', start);
    const code = h.slice(start, end);
    const esc = (s: unknown) =>
      String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/"/g, '&quot;');
    const dnLang = () => lang;
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    return new Function(
      'esc',
      'dnLang',
      `${code}; return { dnPickContent, dnAltAttrs, dnContentSpan };`,
    )(esc, dnLang) as {
      dnPickContent: (a: string, e: string, s?: boolean) => string;
      dnAltAttrs: (a: string, e: string, s?: boolean) => string;
      dnContentSpan: (a: string, e: string, s?: boolean) => string;
    };
  }
  it('missing twin: label exactly once in EN, none in AR, swap value labelled', () => {
    const en = harness('en').dnContentSpan('فراخ مشوية', '');
    expect(en.match(/Original in Arabic/g)).toHaveLength(2); // swap value + shown text
    expect(en).toContain('data-dn-en="فراخ مشوية (Original in Arabic)"');
    expect(en).not.toContain('dn-original-lang');
    const ar = harness('ar').dnContentSpan('فراخ مشوية', '');
    expect(ar).toContain('>فراخ مشوية</span>');
    const enOrig = harness('ar').dnContentSpan('', 'Grilled chicken');
    expect(enOrig).toContain('(الأصل بالإنجليزية)');
    expect(enOrig).not.toContain('dn-original-lang');
  });
  it('alt swap values carry the label both ways', () => {
    const attrs = harness('ar').dnAltAttrs('فراخ مشوية', '');
    expect(attrs).toContain('data-dn-alt-en="فراخ مشوية (Original in Arabic)"');
    const attrs2 = harness('en').dnAltAttrs('', 'Grilled chicken');
    expect(attrs2).toContain(
      'data-dn-alt-ar="Grilled chicken (الأصل بالإنجليزية)"',
    );
  });
  it('stale flag shows original + label, never the stale twin', () => {
    const f = harness('en');
    expect(f.dnPickContent('فراخ مشوية', 'Old chicken', true)).toBe(
      'فراخ مشوية (Original in Arabic)',
    );
    expect(f.dnContentSpan('فراخ مشوية', 'Old chicken', true)).not.toContain(
      'Old chicken',
    );
  });
});

describe('i18n8 P2-2/P2-3/P2-4 DICT terminology + dead keys', () => {
  it('courier/vendor unified, no dead code keys, titles fixed', () => {
    const h = html();
    const start = h.indexOf('var DICT = {');
    const end = h.indexOf('\n};', start);
    const dict = h.slice(start, end);
    expect(dict).not.toMatch(/delivery (manager|person|officer|agent|staff)/i);
    expect(dict).not.toMatch(/merchant(?! ID)/i);
    expect(dict).not.toContain('Professor');
    expect(dict).toMatch(/موقوف دلوقتي['"]\s*:\s*"Suspended now"/);
    expect(dict).toMatch(/إيقاف المنتج['"]\s*:\s*"Unpublish product"/);
    expect(dict).toContain('Email (sign-in identity)');
    // No DICT key embeds code concatenation any more.
    const dead = dict.match(
      /'[^'\n]*(?:\+egp\(|msT\(|dnT\(|\+[A-Za-z_]+\()[^'\n]*'\s*:/g,
    );
    expect(dead ?? []).toEqual([]);
  });
});
