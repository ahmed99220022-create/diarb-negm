// News / events / government adversarial-extra fixes (2026-12-21).
// Pure helpers shared by ops (news + gov directory), catalog
// (official-entity impersonation + landline phones) and commerce
// (resource-type/section binding). No DB access here — services own
// reads/writes and HTTP errors.

/** News categories the server accepts (mirrors the admin select).
 *  Free-text `cat` let any label through; the list is closed now. */
export const NEWS_CATEGORIES = [
  'أخبار المدينة',
  'أخبار القرى',
  'فعاليات',
  'أنشطة رياضية',
  'مناسبات عامة',
  'مبادرات خيرية',
] as const;

export function isNewsCategory(v: unknown): boolean {
  return (
    typeof v === 'string' &&
    (NEWS_CATEGORIES as readonly string[]).includes(v.trim())
  );
}

/** Arabic name normalisation for the approved-twin guard: hamza/ya/
 *  ta-marbuta variants, tatweel, diacritics, Arabic-Indic digits and
 *  repeated whitespace all fold to one form, so «مدينه» vs «مدينة»
 *  or a double space cannot mint a look-alike official entity. */
export function normalizeArabicName(name: string): string {
  return String(name ?? '')
    .normalize('NFKC')
    .replace(/[ً-ٰٟ]/g, '') // diacritics
    .replace(/ـ/g, '') // tatweel
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Reserved official-entity name fragments: an activity in ANY
 *  section whose normalised name contains one of these is claiming
 *  to BE an official body. Only the platform owner may approve /
 *  rename into such a name in government/news (catalog enforces);
 *  elsewhere it is refused outright at approval/rename time. */
export const RESERVED_OFFICIAL_FRAGMENTS = [
  'رياسه مركز ومدينه',
  'رياسه مركز مدينه',
  'مجلس مدينه',
  'مجلس محلي',
  'الوحده المحليه',
  'مديريه',
  'محافظه',
  'محافظ',
  'حكومه',
  'داخليه',
  'وزاره',
  'النيابه',
  'شرطه',
  'مستشفي ديرب نجم المركزي',
  'هييه البريد',
  'مكتب بريد',
  'الشهر العقاري',
  'السجل المدني',
  'اداره المرور',
  'مصلحه الضرائب',
  // ADV8 P1-N1b: Latin spellings in nameAr itself («Ministry of
  // Health Diarb Negm») claimed the same official trust.
  'ministry',
  'directorate',
  'city council',
  'local council',
  'municipality',
  'governorate',
  'government',
  'police',
  'public prosecution',
  'civil registry',
  'traffic department',
  'post office',
] as const;

/** ADV8 P1-N1b: fold the definite article (and its وال/بال/لل
 *  compounds) off every token before fragment matching, so
 *  «مجلس المدينة» / «المحافظة» / «الحكومة» / «الشرطة» cannot slip
 *  past fragments written without «ال». Applied to BOTH the name
 *  and the fragments, so «الوحدة المحلية» still matches. A token
 *  too short to strip safely is kept as-is. */
export function foldDefiniteArticles(normalized: string): string {
  return normalized
    .split(' ')
    .map((tok) => {
      for (const prefix of ['وال', 'بال', 'فال', 'كال', 'لل', 'ال']) {
        if (tok.startsWith(prefix) && tok.length - prefix.length >= 3) {
          return tok.slice(prefix.length);
        }
      }
      return tok;
    })
    .join(' ');
}

export function hasReservedOfficialName(name: string): boolean {
  const tokens = foldDefiniteArticles(normalizeArabicName(name))
    .split(' ')
    .filter(Boolean);
  return RESERVED_OFFICIAL_FRAGMENTS.some((f) => {
    const frag = foldDefiniteArticles(normalizeArabicName(f))
      .split(' ')
      .filter(Boolean);
    if (!frag.length || frag.length > tokens.length) return false;
    return tokens.some((_, i) => frag.every((t, j) => tokens[i + j] === t));
  });
}

/** Sections whose approved activities carry official trust. */
export const OFFICIAL_TRUST_SLUGS = ['government', 'news'] as const;
export function isOfficialTrustSlug(slug?: string | null): boolean {
  return !!slug && (OFFICIAL_TRUST_SLUGS as readonly string[]).includes(slug);
}

/** Vendor phone: Egyptian mobile (01+9) for every section, PLUS a
 *  landline for government/news entities (055… Sharqia etc.):
 *  0 + area code (2-3 digits) + 6-8 digits, spaces/dashes stripped.
 *  Returns the normalised digits, or null when invalid. */
export function normalizeVendorPhone(
  raw: string,
  slug?: string | null,
): string | null {
  const digits = String(raw ?? '')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[\s()-]/g, '');
  if (/^01[0-9]{9}$/.test(digits)) return digits;
  if (isOfficialTrustSlug(slug) && /^0[0-9]{8,10}$/.test(digits)) return digits;
  return null;
}

/** Bookable resource types (closed enum — was free text ≤255). */
export const RESOURCE_TYPES = [
  'field',
  'table',
  'doctor',
  'hall',
  'lesson',
  'outings',
  'rental',
  'salon',
] as const;

/** Which resource types each KNOWN section may create/book. A known
 *  section absent from this map takes no bookable resource at all.
 *  Unknown (owner-added) slugs return null = any known type allowed,
 *  so expansion sections are not bricked by this table. */
const RESOURCE_TYPES_BY_SLUG: Record<string, readonly string[]> = {
  sports: ['field'],
  restaurants: ['table'],
  doctors: ['doctor'],
  education: ['lesson'],
  events: ['hall'],
  outings: ['outings'],
  cars: ['rental'],
  'home-services': ['salon'],
  shops: ['salon'],
};
const KNOWN_NO_RESOURCE_SLUGS = [
  'fashion',
  'mobiles',
  'pharmacies',
  'supermarkets',
  'real-estate',
  'jobs',
  'transport',
  'government',
  'classifieds',
  'news',
];

export function resourceTypeAllowedInSlug(
  slug: string | null | undefined,
  type: string | null | undefined,
): boolean {
  if (!type || !(RESOURCE_TYPES as readonly string[]).includes(type))
    return false;
  if (!slug) return false;
  const allowed = RESOURCE_TYPES_BY_SLUG[slug];
  if (allowed) return allowed.includes(type);
  if (KNOWN_NO_RESOURCE_SLUGS.includes(slug)) return false;
  return true; // owner-added section: any known type
}

/** Government directory (P1-1): server-stored in app_config key
 *  `gov_directory`. Defaults are the former frontend seed — served
 *  only until the owner first saves (an explicitly saved EMPTY list
 *  stays empty; deleted entries never resurrect). */
export interface GovDirectoryEntry {
  id: string;
  group: string;
  name: string;
  details: string;
  icon: string;
}

export const GOV_DIRECTORY_DEFAULTS: GovDirectoryEntry[] = [
  {
    id: 'gov-hosp-1',
    group: 'مستشفيات',
    name: 'مستشفى ديرب نجم المركزي',
    details: 'مستشفى حكومي — طوارئ وعيادات خارجية — ت: 055 377 2000',
    icon: 'landmark',
  },
  {
    id: 'gov-off-1',
    group: 'مكاتب حكومية',
    name: 'رئاسة مركز ومدينة ديرب نجم',
    details: 'خدمات المحليات والتراخيص',
    icon: 'landmark',
  },
  {
    id: 'gov-post-1',
    group: 'مكاتب بريد',
    name: 'مكتب بريد ديرب نجم السوق',
    details: 'خدمات بريدية وتحويلات',
    icon: 'landmark',
  },
  {
    id: 'gov-post-2',
    group: 'مكاتب بريد',
    name: 'مكتب بريد كفر العكل',
    details: 'خدمات بريدية',
    icon: 'landmark',
  },
  {
    id: 'gov-bank-1',
    group: 'بنوك',
    name: 'بنك القاهرة — فرع ديرب نجم',
    details: 'ميدان العروبة — ت: 0553760390',
    icon: 'landmark',
  },
  {
    id: 'gov-bank-2',
    group: 'بنوك',
    name: 'بنك مصر',
    details: 'فرع ديرب نجم',
    icon: 'landmark',
  },
  {
    id: 'gov-bank-3',
    group: 'بنوك',
    name: 'البنك الزراعي المصري',
    details: 'فرع ديرب نجم',
    icon: 'landmark',
  },
  {
    id: 'gov-bank-4',
    group: 'بنوك',
    name: 'البنك الأهلي المصري ATM',
    details: 'صراف آلي',
    icon: 'landmark',
  },
  {
    id: 'gov-emg-1',
    group: 'أرقام طوارئ',
    name: 'أرقام طوارئ عامة',
    details: 'الشرطة 122 — الإسعاف 123 — المطافئ 180 — طوارئ الكهرباء 121',
    icon: 'phone',
  },
];

const GOV_ICONS = ['landmark', 'phone', 'hospital', 'bank', 'mail', 'shield'];

/** Validate + normalise a whole-directory save. Returns null on any
 *  invalid entry (caller 400s) — never a partial save. */
export function cleanGovDirectory(raw: unknown): GovDirectoryEntry[] | null {
  if (!Array.isArray(raw) || raw.length > 200) return null;
  const seen = new Set<string>();
  const out: GovDirectoryEntry[] = [];
  for (const e of raw as Record<string, unknown>[]) {
    if (!e || typeof e !== 'object') return null;
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const id = str(e.id);
    const group = str(e.group);
    const name = str(e.name);
    const details = str(e.details);
    const icon = str(e.icon) || 'landmark';
    if (!id || id.length > 64 || seen.has(id)) return null;
    if (!group || group.length > 100) return null;
    if (!name || name.length > 255) return null;
    if (details.length > 1000) return null;
    seen.add(id);
    out.push({
      id,
      group,
      name,
      details,
      icon: GOV_ICONS.includes(icon) ? icon : 'landmark',
    });
  }
  return out;
}

/** Parse the stored app_config value; null = never saved (defaults). */
export function parseGovDirectory(value: unknown): GovDirectoryEntry[] | null {
  if (!value || typeof value !== 'object') return null;
  const entries = (value as { entries?: unknown }).entries;
  return cleanGovDirectory(entries);
}

/** Viewing/meeting anti-squatting caps (P1-3). */
export const VIEWING_MAX_PENDING_PER_USER = 3;
export const VIEWING_MAX_PENDING_PER_USER_VENDOR = 2;
export const VIEWING_HORIZON_DAYS = 60;
export const VIEWING_PENDING_TTL_HOURS = 48;
