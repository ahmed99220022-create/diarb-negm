// Diarb Negm — delivery maths (fix round 14, 2026-11-29, notes 10/27/31;
// nearness rule aligned with the UI zone rule in fix round 16, 2026-11-30,
// R-12: the server used to demand the EXACT same area string, while the
// UI maps areas to zones by keyword, so «وسط البلد» vs
// «وسط البلد — شارع النصر» was NEAR on screen and FAR on the server —
// the cart showed one trip / 15 EGP while the server stored 15+15).
//
// Dependency-free on purpose: the jest unit suite (rootDir src, ts-jest
// CJS) cannot import @nestjs/typeorm v11 (ESM-only), so anything the unit
// tests must cover lives here with NO imports at all. CommerceService
// imports these helpers; the HTTP behaviour is covered by test-e2e.py.
//
// Rules (Ahmed, notes 27 + 31; R-12 alignment, round 16):
// - Two merchants are NEAR when they are < 1 km apart (haversine over
//   their registered lat/lng). Near merchants = ONE trip, ONE courier,
//   ONE delivery fee (the customer's area fee).
// - When either merchant has no coordinates, nearness falls back to the
//   registered area name, judged the way the UI judges it
//   (v91 `bizZoneId` + `MAP_ZONE_KEYWORDS`): the area maps to a delivery
//   zone by keyword substring, and two merchants in the SAME zone are
//   near. An area that maps to no zone falls back to its normalised
//   base name (the part before a « — …» / « - …» / «، …» suffix, e.g.
//   «وسط البلد — شارع النصر» → «وسط البلد»): equal base names are near.
// - A place with no coordinates AND no area cannot be proven near
//   anything, so it counts as far.
// - Coordinates still win when BOTH merchants have them: a real
//   distance is ground truth, and the UI has no coordinates to compare
//   (v91 `hasRealCoords` — today no seeded merchant carries lat/lng,
//   so the area/zone rule is the live one; the < 1 km boundary stays
//   unit-tested).
export const NEAR_MERCHANT_KM = 1;

export interface MerchantPoint {
  lat?: number | null;
  lng?: number | null;
  area?: string | null;
}

/** Delivery-zone keywords, mirroring the UI's `MAP_ZONE_KEYWORDS`
 *  (v91 export) verbatim — same keywords, same zone order, so the
 *  server and the UI map an area string to the same zone. Keep the two
 *  in sync: if the owner renames a zone's keywords in the UI, this
 *  table must change with it. */
export const AREA_ZONE_KEYWORDS: Record<string, string[]> = {
  'z-city': ['وسط البلد', 'ديرب نجم', 'شارع النصر', 'شارع الجمهورية'],
  'z-near': ['صفط زريق'],
  'z-far': ['بهنيا', 'المناحريت', 'طحا المرج', 'العصايد'],
  'z-hamlet': ['عزبة', 'عزبه'],
};

/** Base area name: the part before a « — …» / « – …» / « - …» /
 *  «، …» / «, …» suffix, trimmed with collapsed whitespace.
 *  «وسط البلد — شارع النصر» → «وسط البلد»; «بهنيا» → «بهنيا». */
export function normalizeArea(area?: string | null): string {
  if (!area) return '';
  const cut = area.split(/[\u2014\u2013-]|\u060c|,/)[0] ?? '';
  return cut.trim().replace(/\s+/g, ' ');
}

/** Zone id an area string maps to by keyword substring, or null when
 *  no keyword matches. R35 (fees D4): match the NORMALISED BASE area
 *  first (the part before a «، …» / « — …» suffix — the specific place,
 *  e.g. «بهنيا» in «بهنيا، ديرب نجم»), and among the keywords in one
 *  text take the LONGEST match. The old order-first scan let the city
 *  keyword «ديرب نجم» (a mere qualifier suffix) outrank the village
 *  «بهنيا» and mis-zone far-village addresses as city.
 *  R35 (S12/F-D8): `keywords` defaults to the compiled table; callers
 *  pass the server-owned `city.zoneKeywords` so an owner keyword edit
 *  changes server and UI together. */
// من نص العنوان إلى معرّف منطقة التوصيل (بكلمات مفتاحية لكل منطقة)؛ null إن لم يُعرف العنوان.
export function areaZoneId(
  area?: string | null,
  keywords: Record<string, string[]> = AREA_ZONE_KEYWORDS,
): string | null {
  if (!area) return null;
  const bestIn = (text: string): string | null => {
    let bestZone: string | null = null;
    let bestLen = -1;
    for (const zoneId of Object.keys(keywords)) {
      for (const keyword of keywords[zoneId]) {
        if (text.includes(keyword) && keyword.length > bestLen) {
          bestZone = zoneId;
          bestLen = keyword.length;
        }
      }
    }
    return bestZone;
  };
  return bestIn(normalizeArea(area)) ?? bestIn(area);
}

/** R35 (fees D4/F-D6): the zone whose keyword the NORMALISED BASE area
 *  IS (exact equality), or null. Fee-tier matching uses this stricter
 *  rule, not the looser areaZoneId above: a compound name such as
 *  «كفر بهنيا» is a specific village, not the far tier itself — it
 *  prices from its own fee row, else the default (R14 pin: unknown
 *  place → city default 15). Only a place that IS the zone's namesake
 *  («بهنيا», «صفط زريق», «ديرب نجم») takes the tier price. The zone
 *  itself (areaZoneId, for nearness grouping) is unchanged.
 *  R36 (REPORT-3X D-V3-2/D-V3-3, decision 1): ONE exception — a
 *  compound name whose FIRST word IS the hamlet keyword («عزبة
 *  النور», «عزبه …») IS a hamlet by definition (the word «عزبة»
 *  itself designates a hamlet, unlike «كفر بهنيا» where the keyword
 *  is a qualifier of a distinct village), so it takes the hamlet
 *  tier (45 per the published fee schedule and the S12/D-08 pin),
 *  not the city default. Hamlet-only on purpose: no other zone's
 *  keyword is a place-type designator.
 *  R35 (S12/F-D8): `keywords` defaults to the compiled table. */
// منطقة سُمّيت على اسم مكان (مثل «عزبة X») — تُطابَق بالاسم لا بالكلمات المفتاحية.
export function namesakeZoneId(
  area?: string | null,
  keywords: Record<string, string[]> = AREA_ZONE_KEYWORDS,
): string | null {
  const base = normalizeArea(area);
  if (!base) return null;
  for (const zoneId of Object.keys(keywords)) {
    if (keywords[zoneId].includes(base)) return zoneId;
  }
  // R36 (decision 1): «عزبة X» — first word is the hamlet keyword.
  const hamletKeywords = keywords['z-hamlet'] ?? [];
  const firstWord = base.split(/\s+/)[0];
  if (firstWord && hamletKeywords.includes(firstWord)) return 'z-hamlet';
  return null;
}

/** S3 (2026-12-07, Ahmed: «أجور التوصيل أنا اللي بحددها») — the
 *  DEFAULT delivery fee (city rate) is an owner-managed setting, not a
 *  hardcoded price: app_config `default_delivery_fee` ({fee}), seeded
 *  15. `DEFAULT_DELIVERY_FEE` is only the last resort when the config
 *  row is missing or corrupt — the one documented fallback every fee
 *  quote funnels through (deliveryFeeForPlace, public-settings). */
export const DEFAULT_DELIVERY_FEE = 15;

/** Zone-to-zone fees (2026-12-08 — Ahmed: «مفيش من منطقة لمنطقة»):
 *  today's table prices everything as city → zone, so a vendor in a
 *  village delivering to a customer in the SAME village was charged
 *  the city → village price. The matrix prices origin zone →
 *  destination zone instead. The four zone ids are the same tiers the
 *  fee table already uses (z-city / z-near / z-far / z-hamlet). */
// معرّفات مناطق التوصيل الأربع — نفس شرائح جدول الرسوم.
export const DELIVERY_ZONE_IDS = [
  'z-city',
  'z-near',
  'z-far',
  'z-hamlet',
] as const;

/** Arabic display name of each delivery zone (the seeded tier-row
 *  names; the matrix editor prefers the live tier-row name when it
 *  can read the fee table, and falls back to these). */
// الاسم العربي لكل منطقة توصيل (لجدول المصفوفة في اللوحة).
export const DELIVERY_ZONE_AR: Record<string, string> = {
  'z-city': 'داخل مدينة ديرب نجم',
  'z-near': 'صفط زريق والقرى القريبة',
  'z-far': 'القرى البعيدة',
  'z-hamlet': 'عزبة / تجمع سكني بعيد',
};

/** English display name of each delivery zone (Ahmed 2026-12-15:
 *  the from→to matrix labels show in English in the English UI). */
// الاسم الإنجليزي لكل منطقة توصيل (لجدول المصفوفة بالإنجليزي).
export const DELIVERY_ZONE_EN: Record<string, string> = {
  'z-city': 'Inside Diarb Negm City',
  'z-near': 'Saft Zureiq and Nearby Villages',
  'z-far': 'Far Villages',
  'z-hamlet': 'Hamlet / Far Residential Area',
};

/** Same-zone fee (2026-12-08): a vendor delivering inside his own
 *  zone pays the cheapest rate — the owner-set app_config
 *  `same_zone_delivery_fee` ({fee}), seeded 10 EGP. It applies ONLY
 *  when no matrix cell exists for that pair: an explicit cell always
 *  wins (so the seeded city → city cell, 15 on a fresh DB / the live
 *  city fee on the live DB, keeps charging the city rate inside the
 *  city). `SAME_ZONE_DELIVERY_FEE` is only the last resort when the
 *  config row is missing or corrupt. */
// رسم التوصيل داخل المنطقة نفسها (الافتراضي 10 ج.م — يحدده المالك).
export const SAME_ZONE_DELIVERY_FEE = 10;

/** مفتاح إعداد رسم المنطقة نفسها في app_config. */
export const SAME_ZONE_DELIVERY_FEE_KEY = 'same_zone_delivery_fee';

/** Read the owner-set same-zone fee out of an app_config value
 *  ({fee}); anything missing, non-numeric or negative falls back to
 *  10 — a corrupt row must never price a quote NaN or negative. */
// اقرأ رسم المنطقة نفسها من الإعداد؛ الغائب/الفاسد يرجع 10.
export function sameZoneDeliveryFeeOf(value: unknown): number {
  const fee = (value as { fee?: unknown } | null)?.fee;
  return typeof fee === 'number' && Number.isFinite(fee) && fee >= 0
    ? fee
    : SAME_ZONE_DELIVERY_FEE;
}

/** The zone a place string maps to: the strict namesake rule first
 *  («بهنيا» IS the far tier), then the looser keyword rule («وسط
 *  البلد» is in the city). Null when the place maps to no zone — the
 *  caller falls back to the legacy per-place fee table. */
// منطقة مكان ما (بالاسم الصارم أولًا ثم الكلمات المفتاحية)؛ null إن لم تُعرف.
export function placeZoneId(
  area?: string | null,
  keywords: Record<string, string[]> = AREA_ZONE_KEYWORDS,
): string | null {
  return namesakeZoneId(area, keywords) ?? areaZoneId(area, keywords);
}

/** Zone-to-zone fee resolution (pure — the DB-backed caller in
 *  CommerceService supplies the inputs; the rule itself is unit-
 *  tested here with no imports). Precedence, in order:
 *    1. an explicit matrix cell for (origin → destination);
 *    2. same zone, no cell → the owner-set same-zone fee (cheapest);
 *    3. an explicit cell for the REVERSE pair (destination →
 *       origin) — the same road in the other direction, so a
 *       village → city leg costs what city → village costs until
 *       the owner prices it separately;
 *    4. otherwise the legacy city → destination fee (the published
 *       zone price) — never a silent 0, never a crash.
 *  A fee of 0 is a real price (free delivery for that pair) and is
 *  honoured; only a missing / non-finite / negative cell is treated
 *  as "no cell". When either zone is unknown the caller passes the
 *  legacy fee as `fallbackFee`, so the result is the old behaviour. */
// حلّ رسم التوصيل من منطقة لمنطقة: خلية صريحة، ثم رسم المنطقة نفسها، ثم الاتجاه العكسي، ثم رسم المدينة→الوجهة.
export interface RouteFeeInput {
  originZone: string | null;
  destZone: string | null;
  /** Explicit matrix cell (origin → destination), or null when unset. */
  matrixFee: number | null;
  /** Explicit matrix cell (destination → origin), or null when unset. */
  reverseFee: number | null;
  /** Owner-set same-zone fee (default 10). */
  sameZoneFee: number;
  /** Legacy city → destination fee (never 0 by construction). */
  fallbackFee: number;
}

export interface RouteFeeResult {
  fee: number;
  source: 'matrix' | 'same-zone' | 'reverse' | 'fallback';
}

export function resolveRouteFee(i: RouteFeeInput): RouteFeeResult {
  const cell = (v: number | null): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  const matrixFee = cell(i.matrixFee);
  const reverseFee = cell(i.reverseFee);
  if (i.originZone && i.destZone) {
    if (matrixFee !== null) return { fee: matrixFee, source: 'matrix' };
    if (i.originZone === i.destZone)
      return { fee: i.sameZoneFee, source: 'same-zone' };
    if (reverseFee !== null) return { fee: reverseFee, source: 'reverse' };
  }
  return { fee: i.fallbackFee, source: 'fallback' };
}

/** Vendor location (2026-12-08 — Ahmed: every vendor registers his
 *  EXACT place — GPS pin / map pick + area). A vendor's registered
 *  place is the fee origin AND the customer's directions target. The
 *  coordinates are postgres `decimal`, so TypeORM reads them back as
 *  STRINGS — `numCoord` coerces numeric strings, so a stored pin
 *  counts as complete. `locationComplete` is false for legacy rows
 *  that predate the registration requirement: they keep working
 *  (listings, orders, fees fall back to the area) and the owner /
 *  vendor panel prompts them to add the pin instead of breaking. */
// هل سجّل التاجر موقعه كاملًا (منطقة + إحداثيات)؟ الصفوف القديمة بلا موقع تستمر وتُطالب بإضافته.
export function vendorLocationComplete(v: {
  area?: string | null;
  lat?: unknown;
  lng?: unknown;
}): boolean {
  return !!(
    v.area?.trim() &&
    numCoord(v.lat) !== null &&
    numCoord(v.lng) !== null
  );
}

/** Google Maps directions URL for a vendor's registered pin (free
 *  external link — no API key), or null when the vendor has no pin. */
// رابط اتجاهات جوجل لموقع التاجر؛ null بلا دبوس مسجل.
export function vendorDirectionsUrl(v: {
  lat?: unknown;
  lng?: unknown;
}): string | null {
  const lat = numCoord(v.lat);
  const lng = numCoord(v.lng);
  if (lat === null || lng === null) return null;
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}`;
}

/** Read the owner-set default fee out of an app_config value ({fee});
 *  anything missing, non-numeric or negative falls back to the city
 *  rate — a corrupt row must never price a quote NaN or negative. */
// الرسوم الافتراضية التي حددها المالك (15 ج.م إن لم تُضبط) — مصدر الحقيقة الوحيد لرسوم التوصيل.
export function defaultDeliveryFeeOf(value: unknown): number {
  const fee = (value as { fee?: unknown } | null)?.fee;
  return typeof fee === 'number' && Number.isFinite(fee) && fee >= 0
    ? fee
    : DEFAULT_DELIVERY_FEE;
}

/** R35 (S12/F-D6, D-08) — the explicit zone link for a delivery-fee
 *  row: the admin's place-type choice maps to a zone id. Per-village
 *  rows ('village') carry no link — the exact place-name match handles
 *  them; only the grouped tier rows need a zone. */
// من نوع المكان (مدينة/قرية/عزبة) إلى معرّف المنطقة.
export function zoneIdFromPlaceType(placeType?: string | null): string | null {
  switch ((placeType ?? '').trim()) {
    case 'center':
      return 'z-city';
    case 'near':
      return 'z-near';
    case 'far':
      return 'z-far';
    case 'hamlet':
      return 'z-hamlet';
    default:
      return null;
  }
}

// هل لهذا النشاط إحداثيات حقيقية مسجلة؟ (بلا إحداثيات لا دبوس على الخريطة أبدًا)
function hasCoords(
  p: MerchantPoint,
): p is MerchantPoint & { lat: number; lng: number } {
  return (
    typeof p.lat === 'number' &&
    typeof p.lng === 'number' &&
    Number.isFinite(p.lat) &&
    Number.isFinite(p.lng)
  );
}

/** Great-circle distance in kilometres (mean Earth radius 6371 km). */
// المسافة بالكيلومتر بين نقطتين بخط مستقيم (معادلة هافرساين) — للترتيب «الأقرب» فقط، لا تُعرض كمسافة دقيقة.
export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  // GEO-EXTRA P2-9: floating point can push `a` a hair past 1 for
  // (near-)antipodal points — asin(sqrt(a>1)) is NaN, which then
  // poisons sort comparators and rounds to null. Clamp to [0,1].
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}

/** Are two merchants near each other (one trip) or far (one leg each)?
 *  Coordinates win when both merchants have them; otherwise the
 *  registered area name decides — same delivery zone (keyword), else
 *  the same normalised base area; no data at all means far. */
// هل النشاطان في المنطقة نفسها (أو قريبان جغرافيًا)؟
/** GEO-EXTRA P2-2: service-city centre (Diarb Negm, same point the
 *  frontend CITY_CONFIG.mapCenter uses) and the plausibility radius
 *  for a vendor pin. The markaz villages sit well inside 50 km; a
 *  pin beyond it is a different city — moving there after approval
 *  games nearest-ordering, merchant-proximity fees and courier
 *  distance, so the write path refuses it. */
export const SERVICE_CITY_CENTER = { lat: 30.751545, lng: 31.457491 };
export const SERVICE_AREA_RADIUS_KM = 50;
/** ADV7 P2-9 OPEN LIMIT (needs owner approval + data, not invented
 *  here): the destination pin is only plausibility-checked against
 *  this 50km radius; delivery pricing follows the declared place /
 *  zone keywords. DeliveryFee rows carry no coordinates or polygon,
 *  so the server cannot prove pin<->zone mismatch without an
 *  owner-maintained per-place centre/radius dataset. Inventing
 *  distance bands would reprice villages without Ahmed's approval.
 *  Closure path: owner sets centre+radius per fee row/zone in the
 *  admin panel, then order creation compares the pin to it. */
export function isWithinServiceArea(
  lat: number,
  lng: number,
  radiusKm: number = SERVICE_AREA_RADIUS_KM,
): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return (
    haversineKm(SERVICE_CITY_CENTER.lat, SERVICE_CITY_CENTER.lng, lat, lng) <=
    radiusKm
  );
}

export function merchantsAreNear(
  a: MerchantPoint,
  b: MerchantPoint,
  keywords: Record<string, string[]> = AREA_ZONE_KEYWORDS,
): boolean {
  if (hasCoords(a) && hasCoords(b)) {
    return haversineKm(a.lat, a.lng, b.lat, b.lng) < NEAR_MERCHANT_KM;
  }
  const zoneA = areaZoneId(a.area, keywords);
  const zoneB = areaZoneId(b.area, keywords);
  if (zoneA && zoneB) return zoneA === zoneB;
  const baseA = normalizeArea(a.area);
  const baseB = normalizeArea(b.area);
  if (baseA && baseB) return baseA === baseB;
  return false;
}

/** True when every pair in the list is near (a one-trip group). A list
 *  of 0–1 merchants is trivially one trip. */
// هل كل الأنشطة في القائمة قريبة من بعضها؟
export function allMerchantsNear(
  points: MerchantPoint[],
  keywords: Record<string, string[]> = AREA_ZONE_KEYWORDS,
): boolean {
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (!merchantsAreNear(points[i], points[j], keywords)) return false;
    }
  }
  return true;
}

/** Largest pairwise distance in km, or null when any pair lacks
 *  coordinates (the quote then says so instead of inventing a number). */
// أكبر مسافة بين أي نشاطين في القائمة؛ null إن لم توجد إحداثيات كافية.
export function maxPairwiseKm(points: MerchantPoint[]): number | null {
  let max: number | null = null;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (!hasCoords(points[i]) || !hasCoords(points[j])) return null;
      const d = haversineKm(
        points[i].lat!,
        points[i].lng!,
        points[j].lat!,
        points[j].lng!,
      );
      if (max === null || d > max) max = d;
    }
  }
  return max;
}

/** F32 DISCOVERY — nearest-first sorting (pure, unit-tested).
 *
 *  GPS MODE (customer shares a location): distance in km from the
 *  customer point, or null when the vendor registered no coordinates.
 *  A null distance is NEVER invented — the vendor sorts last and the
 *  UI says «الموقع غير محدد», never a made-up kilometre figure.
 *  ZONE MODE (no GPS — the documented fallback): the customer picks
 *  their zone/area as a proxy; vendors in the SAME delivery zone
 *  (keyword-mapped, the same rule as merchantsAreNear) come first,
 *  then the same normalised base area, then the rest. The UI must say
 *  the list is zone-ordered because GPS was unavailable — see the
 *  frontend's near-sort control + the F32 discovery report.
 *
 *  Ordering inside each group is createdAt DESC (the list's standing
 *  order), so the sort is stable and never reorders equal rows. */
export function vendorDistanceKm(
  lat: number,
  lng: number,
  v: MerchantPoint,
): number | null {
  // R53 lesson: Postgres decimal columns read back as STRINGS
  // ("30.7515") — numCoord coerces them, or the sort would treat
  // every vendor as coordinate-less.
  const vLat = numCoord(v.lat);
  const vLng = numCoord(v.lng);
  if (vLat === null || vLng === null) return null;
  return haversineKm(lat, lng, vLat, vLng);
}

/** Zone-order rank for the no-GPS fallback: 0 = same delivery zone as
 *  the customer's area, 1 = same normalised base area, 2 = rest.
 *  No area on either side ranks 2 (cannot be proven near). */
export function zoneRank(
  customerArea: string | null | undefined,
  vendorArea: string | null | undefined,
  keywords: Record<string, string[]> = AREA_ZONE_KEYWORDS,
): number {
  if (!customerArea || !vendorArea) return 2;
  const zc = areaZoneId(customerArea, keywords);
  const zv = areaZoneId(vendorArea, keywords);
  if (zc && zv && zc === zv) return 0;
  const bc = normalizeArea(customerArea);
  const bv = normalizeArea(vendorArea);
  if (bc && bv && bc === bv) return 1;
  return 2;
}

export interface NearestSortRow extends MerchantPoint {
  createdAt: string | Date;
}

/** Sort vendor rows nearest-first. Returns the rows in order, each
 *  annotated with distanceKm (GPS mode only; null otherwise / no
 *  coords) and inMyZone (zone mode only; null in GPS mode). The
 *  input order is preserved inside each group (stable sort). */
export function sortVendorsNearest<T extends NearestSortRow>(
  rows: T[],
  opts: { lat?: number | null; lng?: number | null; area?: string | null },
): Array<T & { distanceKm: number | null; inMyZone: boolean | null }> {
  const createdMs = (r: T): number => {
    const t = new Date(r.createdAt).getTime();
    return Number.isFinite(t) ? t : 0;
  };
  if (
    typeof opts.lat === 'number' &&
    typeof opts.lng === 'number' &&
    Number.isFinite(opts.lat) &&
    Number.isFinite(opts.lng)
  ) {
    const annotated = rows.map((r, i) => ({
      row: r,
      i,
      distanceKm: vendorDistanceKm(opts.lat as number, opts.lng as number, r),
    }));
    annotated.sort((a, b) => {
      if (a.distanceKm === null && b.distanceKm === null)
        return createdMs(b.row) - createdMs(a.row) || a.i - b.i;
      if (a.distanceKm === null) return 1;
      if (b.distanceKm === null) return -1;
      if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
      return createdMs(b.row) - createdMs(a.row) || a.i - b.i;
    });
    return annotated.map(({ row, distanceKm }) => ({
      ...row,
      distanceKm,
      inMyZone: null,
    }));
  }
  if (opts.area) {
    const annotated = rows.map((r, i) => ({
      row: r,
      i,
      rank: zoneRank(opts.area ?? null, r.area),
    }));
    annotated.sort(
      (a, b) =>
        a.rank - b.rank || createdMs(b.row) - createdMs(a.row) || a.i - b.i,
    );
    return annotated.map(({ row, rank }) => ({
      ...row,
      distanceKm: null,
      inMyZone: rank === 0,
    }));
  }
  return rows.map((r) => ({ ...r, distanceKm: null, inMyZone: null }));
}

/** Fresh-location window (minutes) — shared with the available-couriers
 *  list (F17): a courier whose position was reported inside the window
 *  is «fresh»; older is «stale». */
export const FRESH_LOCATION_MINUTES = 10;

/** A courier row as the available-couriers sort needs it. */
export interface CourierPoint {
  lat?: number | null;
  lng?: number | null;
  lastLocationAt?: Date | string | null;
  createdAt?: Date | string | null;
}

/** A coordinate as a finite number. TypeORM returns postgres `decimal`
 *  columns as STRINGS, so a stored 30.7515 reads back as "30.7515" —
 *  a bare `typeof === 'number'` check would call every stored position
 *  «no coordinates» and every distance null. Coerce numeric strings. */
// حوّل أي قيمة إلى رقم إحداثي صالح، أو null إن كانت غير صالحة.
export function numCoord(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)))
    return Number(v);
  return null;
}

// هل لدى المندوب موقع حيّ مسجل؟
function courierHasCoords(
  c: CourierPoint,
): c is CourierPoint & { lat: number; lng: number } {
  return numCoord(c.lat) !== null && numCoord(c.lng) !== null;
}

// وقت آخر موقع معروف للمندوب (بالمللي ثانية)؛ 0 إن لم يوجد.
function courierLastAtMs(c: CourierPoint): number {
  if (!c.lastLocationAt) return 0;
  const ms = new Date(c.lastLocationAt).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

// وقت إنشاء سجل المندوب (بالمللي ثانية) — بديل عند غياب آخر موقع.
function courierCreatedMs(c: CourierPoint): number {
  if (!c.createdAt) return 0;
  const ms = new Date(c.createdAt).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/** R35 — distance in km from the vendor's registered place to a courier's
 *  last reported position, or null when either side has no real
 *  coordinates. Never invented: a null means «no live distance», not 0. */
// مسافة المندوب عن نقطة الطلب بالكيلومتر؛ null بلا إحداثيات.
export function courierDistanceKm(
  vendor: MerchantPoint | null | undefined,
  c: CourierPoint,
): number | null {
  const vLat = vendor ? numCoord(vendor.lat) : null;
  const vLng = vendor ? numCoord(vendor.lng) : null;
  const cLat = numCoord(c.lat);
  const cLng = numCoord(c.lng);
  if (vLat === null || vLng === null || cLat === null || cLng === null)
    return null;
  return haversineKm(vLat, vLng, cLat, cLng);
}

// رتّب المناديب المتاحين لتاجر واحد: الأقرب أولًا بالمسافة الحقيقية، ثم الأحدث موقعًا؛ بلا إحداثيات يبقى الترتيب الأصلي.
/** R35 — order the free couriers for ONE vendor, nearest first by TRUE
 *  distance (haversine over real coordinates), with the F17 freshness
 *  rule kept as the frame:
 *    1. fresh location (<= 10 min) WITH a computable distance — nearest first;
 *    2. fresh location, no distance (vendor has no coordinates) — newest first;
 *    3. stale location — newest first;
 *    4. no location at all — oldest-registered first (stable, deterministic).
 *  Each row gains `distanceKm` (km, 3 decimals, or null). When the vendor
 *  has no coordinates every distanceKm is null and the order is exactly
 *  the old F17 fresh-first order — no behaviour change for vendors that
 *  never registered a place location. */
export function sortCouriersForVendor<T extends CourierPoint>(
  vendor: MerchantPoint | null | undefined,
  rows: T[],
  nowMs: number = Date.now(),
): (T & { distanceKm: number | null })[] {
  const freshCutoff = nowMs - FRESH_LOCATION_MINUTES * 60 * 1000;
  const withDist = rows.map((c) => {
    const d = courierDistanceKm(vendor, c);
    return {
      ...c,
      distanceKm: d === null ? null : Math.round(d * 1000) / 1000,
      _fresh: courierHasCoords(c) && courierLastAtMs(c) >= freshCutoff,
      _hasLoc: courierHasCoords(c),
      _lastMs: courierLastAtMs(c),
      _createdMs: courierCreatedMs(c),
    };
  });
  withDist.sort((a, b) => {
    const group = (x: (typeof withDist)[number]) =>
      x._fresh && x.distanceKm !== null ? 0 : x._fresh ? 1 : x._hasLoc ? 2 : 3;
    const ga = group(a);
    const gb = group(b);
    if (ga !== gb) return ga - gb;
    if (ga === 0 && a.distanceKm !== b.distanceKm)
      return (a.distanceKm ?? 0) - (b.distanceKm ?? 0);
    if (a._lastMs !== b._lastMs) return b._lastMs - a._lastMs;
    return a._createdMs - b._createdMs;
  });
  return withDist.map(({ _fresh, _hasLoc, _lastMs, _createdMs, ...rest }) => {
    void _fresh;
    void _hasLoc;
    void _lastMs;
    void _createdMs;
    return rest as T & { distanceKm: number | null };
  });
}

// ---- تنبيه «المندوب قرب منك» (فكرة 8 من better-features-PROPOSAL.md) ----
//
// القاعدة: لما المندوب يحدّث موقعه الحي وهو في طريقه للعميل (استلم
// الطلب، حالته picked_up/on_way)، نحسب المسافة بين موقعه الحي وبين
// إحداثيات التوصيل المخزنة على الطلب (Order.deliveryLat/deliveryLng).
// إن كان على بعد COURIER_NEARBY_KM أو أقل يُبعت إشعار واحد للعميل —
// مرة واحدة بس لكل مهمة توصيل (علَم Delivery.courierNearbyNotifiedAt).
//
// الحد: 1 كم — نفس حد «قريب» المعتمد في هذا الملف أصلًا
// (NEAR_MERCHANT_KM: تاجران على بعد أقل من 1 كم = مشوار واحد).
// بسرعة المدينة المفترضة 20 كم/ساعة (موتوسيكل/توكتوك داخل ديرب نجم)
// 1 كم ≈ 3 دقائق، أي داخل «على بعد دقائق» التي وعد بها المقترح.
// المسافة خط مستقيم (هافرساين)، لا مسافة طريق — فالوقت المتوقع
// تقريبي ويُعرض بكلمة «حوالي» في نص الإشعار، لا كرقم دقيق.

/** حد القرب: المندوب «قرب منك» حين يبعد عن مكان التوصيل هذا القدر أو أقل. */
export const COURIER_NEARBY_KM = 1;
/** سرعة المدينة المفترضة (كم/ساعة) لتحويل المسافة إلى وقت متوقع. */
export const COURIER_NEARBY_TOWN_SPEED_KMH = 20;

// هل الإحداثيتان صالحتان (أرقام محدودة وفي النطاق الجغرافي)؟
export function isValidLatLng(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/** الوقت المتوقع بالدقائق لمسافة (كم) بالسرعة المعطاة — سقف صحيح،
// بحد أدنى دقيقة واحدة (مسافة صفر لا تعني «وصل فورًا» في نص الإشعار). */
export function etaMinutesForKm(
  km: number,
  speedKmh: number = COURIER_NEARBY_TOWN_SPEED_KMH,
): number {
  if (
    !Number.isFinite(km) ||
    km <= 0 ||
    !Number.isFinite(speedKmh) ||
    speedKmh <= 0
  )
    return 1;
  return Math.max(1, Math.ceil((km / speedKmh) * 60));
}

/** صياغة عدد الدقائق بالعربية (1 → «دقيقة واحدة»، 2 → «دقيقتان»،
// 3+ → «N دقائق») لنص الإشعار. */
export function etaMinutesAr(etaMinutes: number): string {
  if (etaMinutes <= 1) return 'دقيقة واحدة';
  if (etaMinutes === 2) return 'دقيقتان';
  return `${etaMinutes} دقائق`;
}

/** نتيجة فحص القرب: المسافة والوقت المتوقع، أو null حين تنقص
 *  إحداثيات أي طرف أو تكون غير صالحة — null تعني «لا نعرف»، لا «قريب»
 *  ولا «بعيد»، فلا إشعار يُبنى على تخمين أبدًا. */
// هل المندوب قريب من مكان التوصيل؟ null بلا إحداثيات صالحة من الطرفين.
export function courierNearDestination(
  courierLat: unknown,
  courierLng: unknown,
  destLat: unknown,
  destLng: unknown,
  thresholdKm: number = COURIER_NEARBY_KM,
): { near: boolean; distanceKm: number; etaMinutes: number } | null {
  const cLat = numCoord(courierLat);
  const cLng = numCoord(courierLng);
  const dLat = numCoord(destLat);
  const dLng = numCoord(destLng);
  if (cLat === null || cLng === null || dLat === null || dLng === null)
    return null;
  if (!isValidLatLng(cLat, cLng) || !isValidLatLng(dLat, dLng)) return null;
  const distanceKm = haversineKm(cLat, cLng, dLat, dLng);
  return {
    near: distanceKm <= thresholdKm,
    distanceKm,
    etaMinutes: etaMinutesForKm(distanceKm),
  };
}

/** وسم الـ push لإشعار قرب المندوب لطلب واحد: قصير عمدًا (≤ 32 حرفًا
 *  وبحروف [A-Za-z0-9-_] فقط) لأن web-push 4.0.0 يرفض أي topic أطول
 *  من 32 حرفًا أو بحروف خارج مجموعة Base64 الآمنة (إصلاح P0-14 في
 *  finish-32-journeys — على main ما زال fcmTopic() يسمح بـ 64 حرفًا،
 *  فوسم `order-<uuid>` الكامل (42 حرفًا) كان سيُسقِط الإرسال صامتًا).
 *  `near-` + أول 26 حرفًا من الـ UUID = 31 حرفًا كحد أقصى، وما زال
 *  فريدًا لكل طلب عمليًا، فينهار إشعارا قرب المندوب لنفس الطلب في
 *  إشعار واحد على الجهاز بينما تتراكم إشعارات الطلبات المختلفة. */
// وسم push قصير (≤32 حرفًا) لإشعار قرب المندوب — فريد لكل طلب.
export function courierNearbyPushTag(orderId: string): string {
  const clean = String(orderId ?? '').replace(/[^A-Za-z0-9\-_]/g, '');
  return `near-${clean}`.slice(0, 32);
}

// ---- Delivery-extra adversarial fixes (2026-12-21) ----

/** مدة عرض مهمة على مندوب بعينه قبل ما يرجع للمجمّع تلقائيًا.
 *  العرض كان بلا انتهاء: مندوب اختفى = مهمة مقفولة للأبد والتاجر
 *  ما يقدرش يبدّل، والمندوب نفسه محبوس من أي عرض تاني. 30 دقيقة
 *  مهلة معقولة للرد أثناء الشغل؛ بعدها العرض يسقط والمهمة ترجع
 *  متاحة (assign/pool/accept يحرّروها كسولًا بشرط ذرّي). */
export const DELIVERY_OFFER_TTL_MINUTES = 30;

// هل عرض المهمة على المندوب ده انتهى؟ ADV5 P2-5: المهلة من لحظة
// الإسناد (courierAssignedAt) لا من updatedAt — أي تحديث للصف
// (وقت تجهيز/انضمام مجموعة) كان يصفّر المهلة ويمدّ الحبس 30 دقيقة.
export function isDeliveryOfferExpired(
  status: string | null | undefined,
  courierId: string | null | undefined,
  courierAssignedAt: Date | string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (status !== 'pending' || !courierId || !courierAssignedAt) return false;
  const t = new Date(courierAssignedAt).getTime();
  if (!Number.isFinite(t)) return false;
  return nowMs - t >= DELIVERY_OFFER_TTL_MINUTES * 60 * 1000;
}

/** الأجرة الفعلية لتوصيلة منفذة: المخزنة لو موجبة، وإلا أجرة الطلب
 *  (صفوف قديمة قبل F17 مخزنة صفر والعميل دفع أجرة حقيقية — العرض
 *  كان يعالجها والكشوف لا، فعمولة الشركة وأجر المندوب يطلعوا صفر). */
export function effectiveDeliveryFee(
  storedFee: number | string | null | undefined,
  orderCashFee: number | string | null | undefined,
  orderFee: number | string | null | undefined,
): number {
  const stored = Number(storedFee ?? 0);
  if (Number.isFinite(stored) && stored > 0) return stored;
  const cash = Number(orderCashFee ?? 0);
  if (Number.isFinite(cash) && cash > 0) return cash;
  const fee = Number(orderFee ?? 0);
  return Number.isFinite(fee) && fee > 0 ? fee : 0;
}

export interface CashCollectOrderInput {
  total?: number | string | null;
  status?: string | null;
  paymentStatus?: string | null;
  receiptStatus?: string | null;
  balanceMethod?: string | null;
  balanceDue?: number | string | null;
  walletCreditApplied?: number | string | null;
  isOpenRequest?: boolean | null;
  purchaseAmount?: number | string | null;
}

/** الكاش الواجب تحصيله عند الباب لمهمة (مجموعة أو مفردة): مجموع
 *  مكوّن الكاش لكل طلب راكب المهمة + أجرة المشوار مرة واحدة.
 *  قبل كده كان بيتحسب من طلب الـanchor بس، فمندوب مهمة متعددة
 *  التجار COD يقرأ أقل من المستحق ويحصّل ناقصًا. مكوّن كل طلب:
 *  مدفوع ومؤكد = صفر؛ جزئي بباقي كاش = الباقي؛ جزئي غير كاش =
 *  صفر؛ غير كده = إجمالي الطلب. الطلب المفتوح = مبلغ الشراء. */
export function cashToCollectForOrders(
  orders: CashCollectOrderInput[],
  displayFee: number,
): number {
  let sum = Number.isFinite(displayFee) && displayFee > 0 ? displayFee : 0;
  for (const o of orders) {
    // Money-adv5 P2-6: a cancelled/refunded order still riding a
    // stale groupOrderIds list is not cash to collect, and a
    // receipt-submitted order is awaiting confirmation, not COD.
    if (
      o.status === 'cancelled' ||
      o.paymentStatus === 'refunded' ||
      o.paymentStatus === 'receipt_submitted'
    )
      continue;
    if (o.isOpenRequest) {
      const p = Number(o.purchaseAmount ?? 0);
      if (Number.isFinite(p) && p > 0) sum += p;
      continue;
    }
    if (
      o.paymentStatus === 'paid' &&
      o.receiptStatus !== 'pending' &&
      o.receiptStatus !== 'rejected'
    ) {
      // Orders-extra P1-1 legacy rows: 'paid' with a cash balance
      // still owed must still collect it (fee added once above).
      if (o.balanceMethod === 'cash_on_delivery') {
        const b = Number(o.balanceDue ?? 0);
        if (Number.isFinite(b) && b > 0) sum += b;
      }
      continue;
    }
    if (
      o.paymentStatus === 'partially_paid' &&
      o.balanceMethod === 'cash_on_delivery'
    ) {
      const b = Number(o.balanceDue ?? 0);
      if (Number.isFinite(b) && b > 0) sum += b;
      continue;
    }
    if (o.paymentStatus === 'partially_paid') continue;
    // Money-adv5 P2-8: legacy COD rows carrying wallet credit —
    // the courier collects the total MINUS the credit the vendor
    // already holds (matches the courier liability side).
    const t =
      Number(o.total ?? 0) - Math.max(0, Number(o.walletCreditApplied ?? 0));
    if (Number.isFinite(t) && t > 0) sum += t;
  }
  return Math.round((sum + Number.EPSILON) * 100) / 100;
}

// ---- ADV5 delivery/geo fixes (2026-12-21) ----

/** ADV5-GEO P1-2: GPS plausibility. The old gate required BOTH
 *  jump>2km AND speed>200km/h inside 10 minutes, so 1.99km hops
 *  every ~5s crossed the country unrefused, and waiting 10 minutes
 *  made any teleport free. Now: implied speed above 120 km/h is
 *  refused at any jump size (with a 0.5km GPS-drift allowance),
 *  whatever the elapsed time. A first fix has no predecessor —
 *  the caller gates it by service area instead. */
export const COURIER_GPS_MAX_SPEED_KMH = 120;
export function courierGpsJumpRejected(
  prevLat: number | null | undefined,
  prevLng: number | null | undefined,
  prevAtMs: number | null | undefined,
  lat: number,
  lng: number,
  nowMs: number = Date.now(),
): boolean {
  if (prevLat == null || prevLng == null || !prevAtMs) return false;
  const jumpKm = haversineKm(Number(prevLat), Number(prevLng), lat, lng);
  if (!Number.isFinite(jumpKm) || jumpKm <= 0.5) return false;
  const hours = Math.max((nowMs - prevAtMs) / 3600000, 1 / 3600);
  return jumpKm / hours > COURIER_GPS_MAX_SPEED_KMH;
}

/** ADV5-DELIVERY P1-2: does a courier's declared coverage cover a
 *  job whose pickup/destination areas are `targets`? Same zone, or
 *  a substring match either way on the normalised base name. No
 *  target known at all = cannot filter, so it matches (the pool
 *  itself stays open; this only bounds the push fan-out). */
export function courierCoverageMatches(
  coverageAreas: string[] | null | undefined,
  targets: Array<string | null | undefined>,
): boolean {
  const wanted = targets.map((t) => (t ?? '').trim()).filter(Boolean);
  if (!wanted.length) return true;
  const areas = (coverageAreas ?? []).map((a) => a.trim()).filter(Boolean);
  if (!areas.length) return false;
  return areas.some((area) =>
    wanted.some((target) => {
      const za = areaZoneId(area);
      const zt = areaZoneId(target);
      if (za && zt && za === zt) return true;
      const ba = normalizeArea(area);
      const bt = normalizeArea(target);
      return !!ba && !!bt && (ba.includes(bt) || bt.includes(ba));
    }),
  );
}

/** ADV5-DELIVERY P2-9: free text shown before acceptance (open-
 *  request text) must not carry a phone number — customers write
 *  their own number into it. Egyptian mobiles and long digit runs
 *  (Arabic-Indic digits too) are masked. */
export function redactPhonesInText(
  text: string | null | undefined,
): string | null {
  if (text == null) return null;
  return String(text)
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/(?:\+?20|0)?1[0125](?:[\s-]?\d){8}/g, '•••')
    .replace(/\d{9,}/g, '•••');
}

/** ADV5-DELIVERY P1-5: accept↔apologize loop cap. The third
 *  apology on the SAME job (2 prior), or the eleventh in 24h,
 *  turns the apologizer into a decliner for that job — he can no
 *  longer re-accept it and re-fire every notification + code. */
export function apologizeBecomesDecline(
  priorSameJob: number,
  priorLast24h: number,
): boolean {
  return priorSameJob >= 2 || priorLast24h >= 10;
}
