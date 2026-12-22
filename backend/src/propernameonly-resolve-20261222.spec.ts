// properNameOnly doubt resolution probe (2026-12-22): the core
// Arabic all-unknown short-text gate stays STRICTER (depths P2-3)
// pending Ahmed/Hassan's semantic decision — unmarked Arabic
// cannot be told apart from a slogan. What IS a provable defect:
// explicit proper-name signals the EN gate already intends to
// honour (CamelCase brand, acronym) failing on common brand
// shapes, and @mentions (explicit handles) mangled by the
// translator while #hashtags are preserved.
import {
  assessTranslationQuality,
  bilingualPair,
  translateArToEn,
} from './content-i18n';

describe('properNameOnly: explicit EN brand shapes complete', () => {
  it.each([
    'iPhone cream',
    'eBay cream',
    "O'Brien cream",
    "D'Angelo cream",
    "L'Oreal cream",
    'H&M cream',
    'AT&T cream',
    'M&M cream',
    'Zorbax™ cream',
    'Zorbax® cream',
    "vendor's cream",
  ])('%s', (src) => {
    expect(assessTranslationQuality(src, 'ar').complete).toBe(true);
    const pair = bilingualPair(src, null);
    expect(pair.ar).toContain('كريم');
    expect(pair.en).toBe(src);
  });
  it('brand token preserved verbatim in the Arabic twin', () => {
    expect(bilingualPair('iPhone cream', null).ar).toContain('iPhone');
    expect(bilingualPair("O'Brien cream", null).ar).toContain("O'Brien");
    expect(bilingualPair('H&M cream', null).ar).toContain('H&M');
  });
});

describe('properNameOnly: @mention is a preserved handle, like #hashtag', () => {
  it('Arabic text with mention completes, handle unmangled', () => {
    expect(assessTranslationQuality('كريم @زعبوطي', 'en').complete).toBe(true);
    expect(translateArToEn('كريم @زعبوطي')).toBe('Cream @زعبوطي');
    expect(bilingualPair('كريم @زعبوطي', null).en).toBe('Cream @زعبوطي');
  });
  it('English text with mention completes, handle unmangled', () => {
    expect(assessTranslationQuality('@zorbax cream', 'ar').complete).toBe(
      true,
    );
    expect(bilingualPair('@zorbax cream', null).ar).toContain('@zorbax');
    expect(bilingualPair('@zorbax cream', null).ar).toContain('كريم');
  });
  it('email still protected whole', () => {
    expect(bilingualPair('كريم cream@zorbax.com', null).en).toContain(
      'cream@zorbax.com',
    );
  });
});

describe('properNameOnly: stricter gate unchanged (decision pending)', () => {
  it('unmarked all-unknown Arabic stays incomplete at 1-4 words', () => {
    for (const src of [
      'زعبوطي',
      'زعبوطي فلنكاتي',
      'زعبوطي فلنكاتي برقوقي',
      'زعبوطي فلنكاتي برقوقي طرطوقي',
      'محمد الشاذلي',
      'ديرب نجم',
    ]) {
      expect(assessTranslationQuality(src, 'en').complete).toBe(false);
      expect(bilingualPair(src, null).en).toBe('');
    }
  });
  it('quoted unknown label stays incomplete (i18n8 pin)', () => {
    expect(assessTranslationQuality('«زعبوطي» مطلوب', 'en').complete).toBe(
      false,
    );
  });
  it('lowercase unknown EN stays incomplete, incl. safety context', () => {
    expect(assessTranslationQuality('fresh zorbax cream', 'ar').complete).toBe(
      false,
    );
    expect(assessTranslationQuality('ahmed nagah farag', 'ar').complete).toBe(
      false,
    );
    expect(
      assessTranslationQuality('do not take zorbax', 'ar').complete,
    ).toBe(false);
    expect(assessTranslationQuality('zorbax cream', 'ar').complete).toBe(
      false,
    );
  });
  it('Titlecase EN names still complete', () => {
    expect(assessTranslationQuality('Ahmed Nagah Farag', 'ar').complete).toBe(
      true,
    );
  });
});
