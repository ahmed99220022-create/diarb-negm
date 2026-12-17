// Unit tests for the Outings & Games section (2026-12-09).
// Pure functions + seed constants — no Nest, no DB, no HTTP.
import {
  normalizeOutingsSubtype,
  outingsSubtypeLabelAr,
  OUTINGS_SUBTYPE_MAX_LEN,
} from './entities';
import { vendorTitleFor } from './vendor-titles';
import { REFUND_POLICY, REFUND_RULE_LABELS } from './refund-rules';
import { CATEGORIES_19, OUTINGS_SUBSCRIPTION_TIER_EGP } from './seed';

describe('outings venue subtype normalization', () => {
  it('known keys pass through unchanged', () => {
    expect(normalizeOutingsSubtype('kids_play')).toBe('kids_play');
    expect(normalizeOutingsSubtype('playstation')).toBe('playstation');
    expect(normalizeOutingsSubtype('bowling')).toBe('bowling');
    expect(normalizeOutingsSubtype('other')).toBe('other');
  });
  it('known Arabic labels map to their keys', () => {
    expect(normalizeOutingsSubtype('ملاهي أطفال')).toBe('kids_play');
    expect(normalizeOutingsSubtype('بلايستيشن')).toBe('playstation');
    expect(normalizeOutingsSubtype('بولينج')).toBe('bowling');
    expect(normalizeOutingsSubtype('نوع آخر')).toBe('other');
  });
  it('free text for a new type passes through trimmed (addable list)', () => {
    expect(normalizeOutingsSubtype('  سينما أطفال  ')).toBe('سينما أطفال');
    expect(normalizeOutingsSubtype('escape room')).toBe('escape room');
  });
  it('empty / null / non-string = no subtype', () => {
    expect(normalizeOutingsSubtype('')).toBeNull();
    expect(normalizeOutingsSubtype('   ')).toBeNull();
    expect(normalizeOutingsSubtype(null)).toBeNull();
    expect(normalizeOutingsSubtype(undefined)).toBeNull();
    expect(normalizeOutingsSubtype(42)).toBeNull();
    expect(normalizeOutingsSubtype({})).toBeNull();
  });
  it('subtype labels: known keys show Arabic, free text shows as written', () => {
    expect(outingsSubtypeLabelAr('kids_play')).toBe('ملاهي أطفال');
    expect(outingsSubtypeLabelAr('bowling')).toBe('بولينج');
    expect(outingsSubtypeLabelAr('سينما أطفال')).toBe('سينما أطفال');
    expect(outingsSubtypeLabelAr(null)).toBeNull();
    expect(outingsSubtypeLabelAr(undefined)).toBeNull();
  });
  it('free-text subtype cap is 40 characters', () => {
    expect(OUTINGS_SUBTYPE_MAX_LEN).toBe(40);
  });
});

describe('outings vendor title', () => {
  it('male / female titles match the 2026-12-09 decision', () => {
    expect(vendorTitleFor('outings', 'male')).toBe('صاحب مكان الألعاب');
    expect(vendorTitleFor('outings', 'female')).toBe('صاحبة مكان الألعاب');
  });
});

describe('outings refund policy is published', () => {
  it('REFUND_POLICY carries a bookings_outings scope', () => {
    const scope = REFUND_POLICY.find((p) => p.scope === 'bookings_outings');
    expect(scope).toBeDefined();
    expect(scope!.titleAr).toContain('أماكن الألعاب');
    expect(scope!.ruleAr).toContain('48 ساعة');
    expect(scope!.ruleAr).toContain('50%');
  });
  it('outings rule labels exist and mention the venue', () => {
    expect(REFUND_RULE_LABELS.outings_full_48h).toContain('مكان الألعاب');
    expect(REFUND_RULE_LABELS.outings_half_48_24h).toContain('50%');
    expect(REFUND_RULE_LABELS.outings_none_24h).toContain('لا يوجد استرداد');
  });
});

describe('outings seed constants', () => {
  it('CATEGORIES_19 ends with outings (19 sections, old order untouched)', () => {
    expect(CATEGORIES_19).toHaveLength(19);
    expect(CATEGORIES_19[18]).toEqual([
      'outings',
      'الخروجات والألعاب',
      'Outings & Games',
    ]);
    expect(CATEGORIES_19[0][0]).toBe('sports');
  });
  it('outings subscription tier is 500 EGP', () => {
    expect(OUTINGS_SUBSCRIPTION_TIER_EGP).toBe(500);
  });
});
