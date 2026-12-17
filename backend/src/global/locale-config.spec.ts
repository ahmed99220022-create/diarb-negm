// Global-readiness foundations: flags OFF by default (2026-12-15).
import {
  resolveGlobalConfig,
  resolveBranchLocale,
  toE164,
  isValidE164,
  isValidIanaTimezone,
  normalizeLanguageTag,
  currencyMinorUnits,
  toMinorUnits,
  formatInstantInZone,
  GLOBAL_DEFAULTS,
} from './locale-config';

describe('resolveGlobalConfig defaults = today (Egypt only)', () => {
  it('no env → EG/EGP/ar-EG/Africa-Cairo, all flags off, no warnings', () => {
    const c = resolveGlobalConfig({});
    expect(c.country).toBe('EG');
    expect(c.currency).toBe('EGP');
    expect(c.language).toBe('ar-EG');
    expect(c.timezone).toBe('Africa/Cairo');
    expect(c.multiCountryEnabled).toBe(false);
    expect(c.multiCurrencyEnabled).toBe(false);
    expect(c.multiLanguageEnabled).toBe(false);
    expect(c.multiBranchEnabled).toBe(false);
    expect(c.aiForecastingEnabled).toBe(false);
    expect(c.warnings).toEqual([]);
  });
  it('foreign country without the flag warns and keeps EG', () => {
    const c = resolveGlobalConfig({ GLOBAL_COUNTRY: 'KW' });
    expect(c.country).toBe('EG');
    expect(c.currency).toBe('EGP');
    expect(c.warnings.join(' ')).toContain(
      'GLOBAL_MULTI_COUNTRY_ENABLED is off',
    );
  });
  it('flag on + supported country adopts its currency/zone', () => {
    const c = resolveGlobalConfig({
      GLOBAL_COUNTRY: 'KW',
      GLOBAL_MULTI_COUNTRY_ENABLED: 'true',
    });
    expect(c.country).toBe('KW');
    expect(c.currency).toBe('KWD');
    expect(c.timezone).toBe('Asia/Kuwait');
  });
  it('unsupported country/currency/language/timezone never take effect', () => {
    const c = resolveGlobalConfig({
      GLOBAL_COUNTRY: 'XX',
      GLOBAL_MULTI_COUNTRY_ENABLED: 'true',
      GLOBAL_CURRENCY: 'XXX',
      GLOBAL_MULTI_CURRENCY_ENABLED: 'true',
      GLOBAL_LANGUAGE: 'not a tag!!',
      GLOBAL_TIMEZONE: 'Mars/Olympus',
    });
    expect(c.country).toBe(GLOBAL_DEFAULTS.country);
    expect(c.currency).toBe('EGP');
    expect(c.language).toBe('ar-EG');
    expect(c.timezone).toBe('Africa/Cairo');
    expect(c.warnings.length).toBe(4);
  });
  it('currency override needs its own flag', () => {
    expect(resolveGlobalConfig({ GLOBAL_CURRENCY: 'USD' }).currency).toBe(
      'EGP',
    );
    expect(
      resolveGlobalConfig({
        GLOBAL_CURRENCY: 'USD',
        GLOBAL_MULTI_CURRENCY_ENABLED: '1',
      }).currency,
    ).toBe('USD');
  });
  it('P2 flag on warns it has no caller (no silent activation)', () => {
    const c = resolveGlobalConfig({ GLOBAL_AI_FORECASTING_ENABLED: 'true' });
    expect(c.aiForecastingEnabled).toBe(true);
    expect(c.warnings.join(' ')).toContain('no production caller');
  });
});

describe('ISO currency minor units', () => {
  it('EGP 2 (piasters), KWD 3, JPY 0', () => {
    expect(currencyMinorUnits('EGP')).toBe(2);
    expect(currencyMinorUnits('KWD')).toBe(3);
    expect(currencyMinorUnits('JPY')).toBe(0);
    expect(currencyMinorUnits('XXX')).toBeNull();
    expect(toMinorUnits(12.34, 'EGP')).toBe(1234);
    expect(toMinorUnits(1.234, 'KWD')).toBe(1234);
    expect(toMinorUnits(500, 'JPY')).toBe(500);
    expect(toMinorUnits(1, 'XXX')).toBeNull();
  });
});

describe('E.164 phones', () => {
  it('Egyptian national/international forms canonicalise to +20', () => {
    expect(toE164('0100 000 0004')).toBe('+201000000004');
    expect(toE164('+201000000004')).toBe('+201000000004');
    expect(toE164('00201000000004')).toBe('+201000000004');
  });
  it('other default country uses its dial code', () => {
    expect(toE164('50000000', 'KW')).toBe('+96550000000');
    expect(toE164('+96550000000')).toBe('+96550000000');
  });
  it('garbage is null, never half-parsed', () => {
    expect(toE164('abc')).toBeNull();
    expect(toE164('')).toBeNull();
    expect(toE164(null)).toBeNull();
    expect(toE164('+0123')).toBeNull();
    expect(isValidE164('+201000000004')).toBe(true);
    expect(isValidE164('01000000004')).toBe(false);
  });
});

describe('timezone / language validation + UTC display', () => {
  it('IANA zones validated by Intl', () => {
    expect(isValidIanaTimezone('Africa/Cairo')).toBe(true);
    expect(isValidIanaTimezone('Asia/Kuwait')).toBe(true);
    expect(isValidIanaTimezone('UTC+2')).toBe(false);
    expect(isValidIanaTimezone('')).toBe(false);
  });
  it('BCP-47 tags normalised, junk rejected', () => {
    expect(normalizeLanguageTag('ar-EG')).toBe('ar-EG');
    expect(normalizeLanguageTag('en')).toBe('en');
    expect(normalizeLanguageTag('!!')).toBeNull();
    expect(normalizeLanguageTag('')).toBeNull();
  });
  it('same UTC instant displays per-zone (Cairo vs Kuwait differ)', () => {
    const iso = '2026-12-15T22:30:00.000Z';
    const cairo = formatInstantInZone(iso, 'Africa/Cairo', 'en-GB');
    const kuwait = formatInstantInZone(iso, 'Asia/Kuwait', 'en-GB');
    expect(cairo).not.toBe(kuwait);
    expect(formatInstantInZone('bogus', 'Africa/Cairo')).toBe('');
    expect(formatInstantInZone(iso, 'Bad/Zone', 'en-GB')).toBe(cairo);
  });
});

describe('branch locale inheritance', () => {
  it('flags off: branch cannot diverge in country/currency', () => {
    const cfg = resolveGlobalConfig({});
    const { locale, warnings } = resolveBranchLocale(cfg, {
      country: 'KW',
      currency: 'KWD',
    });
    expect(locale.country).toBe('EG');
    expect(locale.currency).toBe('EGP');
    expect(warnings.length).toBe(2);
  });
  it('flags on: branch may diverge; bad zone/language fall back', () => {
    const cfg = resolveGlobalConfig({
      GLOBAL_MULTI_BRANCH_ENABLED: 'true',
      GLOBAL_MULTI_COUNTRY_ENABLED: 'true',
      GLOBAL_MULTI_CURRENCY_ENABLED: 'true',
    });
    const { locale, warnings } = resolveBranchLocale(cfg, {
      country: 'KW',
      currency: 'KWD',
      timezone: 'Bad/Zone',
      language: '!!',
    });
    expect(locale.country).toBe('KW');
    expect(locale.currency).toBe('KWD');
    expect(locale.timezone).toBe('Africa/Cairo');
    expect(warnings.length).toBe(2);
  });
});
