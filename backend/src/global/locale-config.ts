// Global-readiness foundations (ChatGPT plan, Ahmed-approved
// 2026-12-15) — config-level only, every activation flag OFF.
//
// Today the app is Egypt/EGP/Arabic/Africa-Cairo by settled product
// rule, and money is piasters (money.ts). This module does NOT
// change any of that: it gives the future multi-country /
// multi-currency / multi-language / multi-branch expansion one
// validated config seam, mirroring scale/scale-config.ts — flags
// default OFF, an operator who sets a foreign country/currency
// while the matching flag is OFF gets a boot warning and the
// Egyptian default (never a silent global activation), and an
// invalid value can never take the app down or skew money.
//
// Conventions pinned for the expansion:
//  - instants stored UTC (timestamptz already), displayed in the
//    branch/user IANA timezone — never a fixed offset;
//  - currencies are ISO 4217 codes with their real minor-unit
//    exponent (KWD/BHD/OMR/JOD = 3, JPY = 0, EGP = 2);
//  - phones canonicalise to E.164 (+<dial><national>);
//  - languages are BCP-47 tags (ar-EG default, en available).
// Pure helpers, no imports.

export interface GlobalEnv {
  [key: string]: string | undefined;
}

export const GLOBAL_DEFAULTS = {
  country: 'EG',
  currency: 'EGP',
  language: 'ar-EG',
  timezone: 'Africa/Cairo',
} as const;

/** Supported-now country table (ISO 3166-1 alpha-2 → dial code,
 *  default currency, default IANA zone). Extending the product to
 *  a new country starts by adding its row here — deliberately not
 *  "any alpha-2", so a typo can never half-configure a market. */
export const COUNTRIES: Readonly<
  Record<
    string,
    {
      dialCode: string;
      currency: string;
      timezone: string;
      language: string;
    }
  >
> = {
  EG: {
    dialCode: '20',
    currency: 'EGP',
    timezone: 'Africa/Cairo',
    language: 'ar-EG',
  },
  KW: {
    dialCode: '965',
    currency: 'KWD',
    timezone: 'Asia/Kuwait',
    language: 'ar-KW',
  },
  SA: {
    dialCode: '966',
    currency: 'SAR',
    timezone: 'Asia/Riyadh',
    language: 'ar-SA',
  },
  AE: {
    dialCode: '971',
    currency: 'AED',
    timezone: 'Asia/Dubai',
    language: 'ar-AE',
  },
  QA: {
    dialCode: '974',
    currency: 'QAR',
    timezone: 'Asia/Qatar',
    language: 'ar-QA',
  },
  BH: {
    dialCode: '973',
    currency: 'BHD',
    timezone: 'Asia/Bahrain',
    language: 'ar-BH',
  },
  OM: {
    dialCode: '968',
    currency: 'OMR',
    timezone: 'Asia/Muscat',
    language: 'ar-OM',
  },
  JO: {
    dialCode: '962',
    currency: 'JOD',
    timezone: 'Asia/Amman',
    language: 'ar-JO',
  },
  PS: {
    dialCode: '970',
    currency: 'ILS',
    timezone: 'Asia/Hebron',
    language: 'ar-PS',
  },
  LB: {
    dialCode: '961',
    currency: 'LBP',
    timezone: 'Asia/Beirut',
    language: 'ar-LB',
  },
  IQ: {
    dialCode: '964',
    currency: 'IQD',
    timezone: 'Asia/Baghdad',
    language: 'ar-IQ',
  },
  MA: {
    dialCode: '212',
    currency: 'MAD',
    timezone: 'Africa/Casablanca',
    language: 'ar-MA',
  },
  DZ: {
    dialCode: '213',
    currency: 'DZD',
    timezone: 'Africa/Algiers',
    language: 'ar-DZ',
  },
  TN: {
    dialCode: '216',
    currency: 'TND',
    timezone: 'Africa/Tunis',
    language: 'ar-TN',
  },
  LY: {
    dialCode: '218',
    currency: 'LYD',
    timezone: 'Africa/Tripoli',
    language: 'ar-LY',
  },
  SD: {
    dialCode: '249',
    currency: 'SDG',
    timezone: 'Africa/Khartoum',
    language: 'ar-SD',
  },
  YE: {
    dialCode: '967',
    currency: 'YER',
    timezone: 'Asia/Aden',
    language: 'ar-YE',
  },
  SY: {
    dialCode: '963',
    currency: 'SYP',
    timezone: 'Asia/Damascus',
    language: 'ar-SY',
  },
  TR: {
    dialCode: '90',
    currency: 'TRY',
    timezone: 'Europe/Istanbul',
    language: 'tr-TR',
  },
  US: {
    dialCode: '1',
    currency: 'USD',
    timezone: 'America/New_York',
    language: 'en-US',
  },
  GB: {
    dialCode: '44',
    currency: 'GBP',
    timezone: 'Europe/London',
    language: 'en-GB',
  },
  DE: {
    dialCode: '49',
    currency: 'EUR',
    timezone: 'Europe/Berlin',
    language: 'de-DE',
  },
  FR: {
    dialCode: '33',
    currency: 'EUR',
    timezone: 'Europe/Paris',
    language: 'fr-FR',
  },
  JP: {
    dialCode: '81',
    currency: 'JPY',
    timezone: 'Asia/Tokyo',
    language: 'ja-JP',
  },
};

/** ISO 4217 minor-unit exponents for the currencies above. */
export const CURRENCY_MINOR_UNITS: Readonly<Record<string, number>> = {
  EGP: 2,
  KWD: 3,
  SAR: 2,
  AED: 2,
  QAR: 2,
  BHD: 3,
  OMR: 3,
  JOD: 3,
  ILS: 2,
  LBP: 2,
  IQD: 3,
  MAD: 2,
  DZD: 2,
  TND: 3,
  LYD: 3,
  SDG: 2,
  YER: 2,
  SYP: 2,
  TRY: 2,
  USD: 2,
  GBP: 2,
  EUR: 2,
  JPY: 0,
};

export function isSupportedCountry(code: unknown): boolean {
  return typeof code === 'string' && code in COUNTRIES;
}
export function isSupportedCurrency(code: unknown): boolean {
  return typeof code === 'string' && code in CURRENCY_MINOR_UNITS;
}
export function currencyMinorUnits(code: string): number | null {
  return isSupportedCurrency(code) ? CURRENCY_MINOR_UNITS[code] : null;
}
/** Minor units for a major amount, exponent-aware and integer-safe.
 *  EGP keeps today's piaster behaviour (x100); KWD x1000; JPY x1.
 *  Returns null for an unsupported currency — never a guessed rate. */
export function toMinorUnits(
  amountMajor: number,
  currency: string,
): number | null {
  const exp = currencyMinorUnits(currency);
  if (exp === null || !Number.isFinite(amountMajor)) return null;
  return Math.round(amountMajor * 10 ** exp);
}

export function isValidIanaTimezone(tz: unknown): boolean {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** BCP-47 tag that Intl accepts and that names a real language
 *  subtag (ar, ar-EG, en, en-US …). */
export function normalizeLanguageTag(tag: unknown): string | null {
  if (typeof tag !== 'string' || !tag.trim()) return null;
  try {
    const loc = new Intl.Locale(tag.trim());
    if (!loc.language || loc.language === 'und') return null;
    return loc.toString();
  } catch {
    return null;
  }
}

/** E.164: + then 8–15 digits, first digit non-zero. */
export function isValidE164(phone: unknown): phone is string {
  return typeof phone === 'string' && /^\+[1-9]\d{7,14}$/.test(phone);
}

/** Canonicalise a phone to E.164. Accepts +…, 00…, or a national
 *  number in `defaultCountry` (trunk 0 stripped). Egyptian mobiles
 *  keep today's exact rule via the EG row (+20, 01xxxxxxxxx).
 *  Returns null when it cannot be canonicalised — callers must
 *  reject, never store a half-parsed number. */
export function toE164(
  phone: unknown,
  defaultCountry: string = GLOBAL_DEFAULTS.country,
): string | null {
  if (typeof phone !== 'string') return null;
  const raw = phone.replace(/[\s\-()]/g, '');
  if (!raw) return null;
  if (raw.startsWith('+')) return isValidE164(raw) ? raw : null;
  if (raw.startsWith('00')) {
    const intl = '+' + raw.slice(2);
    return isValidE164(intl) ? intl : null;
  }
  if (!/^\d+$/.test(raw)) return null;
  const country = COUNTRIES[defaultCountry];
  if (!country) return null;
  const national = raw.replace(/^0+/, '');
  if (!national) return null;
  const candidate = `+${country.dialCode}${national}`;
  return isValidE164(candidate) ? candidate : null;
}

/** Display an instant (stored UTC) in a branch/user IANA zone.
 *  Falls back to the platform zone on a bad value so a stored
 *  preference can never break rendering. */
export function formatInstantInZone(
  instant: Date | string,
  timezone: string,
  language: string = GLOBAL_DEFAULTS.language,
): string {
  const d = instant instanceof Date ? instant : new Date(instant);
  if (isNaN(d.getTime())) return '';
  const tz = isValidIanaTimezone(timezone)
    ? timezone
    : GLOBAL_DEFAULTS.timezone;
  const lang = normalizeLanguageTag(language) ?? GLOBAL_DEFAULTS.language;
  return new Intl.DateTimeFormat(lang, {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
}

function flag(env: GlobalEnv, name: string): boolean {
  const v = (env[name] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes' || v === 'on';
}

export interface GlobalConfig {
  country: string;
  currency: string;
  language: string;
  timezone: string;
  multiCountryEnabled: boolean;
  multiCurrencyEnabled: boolean;
  multiLanguageEnabled: boolean;
  multiBranchEnabled: boolean;
  /** P2 foundations — present so the seam exists, always OFF
   *  unless explicitly enabled in a later, separately-approved
   *  activation. Nothing in the app consumes them yet. */
  aiForecastingEnabled: boolean;
  automationEnabled: boolean;
  loyaltyEnabled: boolean;
  warnings: string[];
}

/** Resolve global config from env. Defaults = today's Egypt-only
 *  behaviour, byte-for-byte. A non-default country/currency/
 *  language only takes effect when its flag is ON (the paid/
 *  expansion activation step); otherwise it warns and the default
 *  stands. Timezone may be set alone (display-only, no money). */
export function resolveGlobalConfig(
  env: GlobalEnv = process.env,
): GlobalConfig {
  const warnings: string[] = [];
  const multiCountryEnabled = flag(env, 'GLOBAL_MULTI_COUNTRY_ENABLED');
  const multiCurrencyEnabled = flag(env, 'GLOBAL_MULTI_CURRENCY_ENABLED');
  const multiLanguageEnabled = flag(env, 'GLOBAL_MULTI_LANGUAGE_ENABLED');
  const multiBranchEnabled = flag(env, 'GLOBAL_MULTI_BRANCH_ENABLED');

  let country: string = GLOBAL_DEFAULTS.country;
  const wantCountry = (env.GLOBAL_COUNTRY ?? '').trim().toUpperCase();
  if (wantCountry && wantCountry !== GLOBAL_DEFAULTS.country) {
    if (!isSupportedCountry(wantCountry)) {
      warnings.push(
        `GLOBAL_COUNTRY=${wantCountry} is not a supported country — using ${GLOBAL_DEFAULTS.country}`,
      );
    } else if (!multiCountryEnabled) {
      warnings.push(
        `GLOBAL_COUNTRY=${wantCountry} ignored: GLOBAL_MULTI_COUNTRY_ENABLED is off — using ${GLOBAL_DEFAULTS.country}`,
      );
    } else {
      country = wantCountry;
    }
  }

  let currency: string = COUNTRIES[country].currency;
  const wantCurrency = (env.GLOBAL_CURRENCY ?? '').trim().toUpperCase();
  if (wantCurrency && wantCurrency !== currency) {
    if (!isSupportedCurrency(wantCurrency)) {
      warnings.push(
        `GLOBAL_CURRENCY=${wantCurrency} is not a supported ISO currency — using ${currency}`,
      );
    } else if (!multiCurrencyEnabled) {
      warnings.push(
        `GLOBAL_CURRENCY=${wantCurrency} ignored: GLOBAL_MULTI_CURRENCY_ENABLED is off — using ${currency}`,
      );
    } else {
      currency = wantCurrency;
    }
  }

  let language: string = GLOBAL_DEFAULTS.language;
  const wantLanguage = (env.GLOBAL_LANGUAGE ?? '').trim();
  if (wantLanguage) {
    const normalized = normalizeLanguageTag(wantLanguage);
    if (!normalized) {
      warnings.push(
        `GLOBAL_LANGUAGE=${wantLanguage} is not a valid BCP-47 tag — using ${language}`,
      );
    } else if (
      normalized !== GLOBAL_DEFAULTS.language &&
      !multiLanguageEnabled
    ) {
      warnings.push(
        `GLOBAL_LANGUAGE=${normalized} ignored: GLOBAL_MULTI_LANGUAGE_ENABLED is off — using ${language}`,
      );
    } else {
      language = normalized;
    }
  }

  let timezone: string = COUNTRIES[country].timezone;
  const wantTz = (env.GLOBAL_TIMEZONE ?? '').trim();
  if (wantTz) {
    if (!isValidIanaTimezone(wantTz)) {
      warnings.push(
        `GLOBAL_TIMEZONE=${wantTz} is not a valid IANA timezone — using ${timezone}`,
      );
    } else {
      timezone = wantTz;
    }
  }

  const p2 = (name: string): boolean => {
    const on = flag(env, name);
    if (on)
      warnings.push(
        `${name}=true but the feature has no production caller yet — no behaviour change`,
      );
    return on;
  };

  return {
    country,
    currency,
    language,
    timezone,
    multiCountryEnabled,
    multiCurrencyEnabled,
    multiLanguageEnabled,
    multiBranchEnabled,
    aiForecastingEnabled: p2('GLOBAL_AI_FORECASTING_ENABLED'),
    automationEnabled: p2('GLOBAL_AUTOMATION_ENABLED'),
    loyaltyEnabled: p2('GLOBAL_LOYALTY_ENABLED'),
    warnings,
  };
}

/** One branch's locale, inheriting the platform config. With
 *  multi-branch OFF a branch may not diverge from the platform
 *  country/currency — the first branch IS the activity location. */
export interface BranchLocale {
  country: string;
  currency: string;
  language: string;
  timezone: string;
}
export function resolveBranchLocale(
  cfg: GlobalConfig,
  branch?: Partial<BranchLocale> | null,
): { locale: BranchLocale; warnings: string[] } {
  const warnings: string[] = [];
  const locale: BranchLocale = {
    country: cfg.country,
    currency: cfg.currency,
    language: cfg.language,
    timezone: cfg.timezone,
  };
  if (!branch) return { locale, warnings };
  if (branch.country && branch.country !== cfg.country) {
    if (!cfg.multiBranchEnabled || !cfg.multiCountryEnabled) {
      warnings.push(
        'branch country ignored: multi-branch/multi-country is off',
      );
    } else if (!isSupportedCountry(branch.country)) {
      warnings.push(
        `branch country ${branch.country} is not supported — using ${cfg.country}`,
      );
    } else {
      locale.country = branch.country;
    }
  }
  if (branch.currency && branch.currency !== cfg.currency) {
    if (!cfg.multiBranchEnabled || !cfg.multiCurrencyEnabled) {
      warnings.push(
        'branch currency ignored: multi-branch/multi-currency is off',
      );
    } else if (!isSupportedCurrency(branch.currency)) {
      warnings.push(
        `branch currency ${branch.currency} is not supported — using ${cfg.currency}`,
      );
    } else {
      locale.currency = branch.currency;
    }
  }
  if (branch.language) {
    const normalized = normalizeLanguageTag(branch.language);
    if (normalized) locale.language = normalized;
    else
      warnings.push(
        `branch language ${branch.language} is not a valid BCP-47 tag — using ${cfg.language}`,
      );
  }
  if (branch.timezone) {
    if (isValidIanaTimezone(branch.timezone)) locale.timezone = branch.timezone;
    else
      warnings.push(
        `branch timezone ${branch.timezone} is not a valid IANA timezone — using ${cfg.timezone}`,
      );
  }
  return { locale, warnings };
}
