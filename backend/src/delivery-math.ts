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
 *  «بهنيا» and mis-zone far-village addresses as city. */
export function areaZoneId(area?: string | null): string | null {
  if (!area) return null;
  const bestIn = (text: string): string | null => {
    let bestZone: string | null = null;
    let bestLen = -1;
    for (const zoneId of Object.keys(AREA_ZONE_KEYWORDS)) {
      for (const keyword of AREA_ZONE_KEYWORDS[zoneId]) {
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
 *  «عزبة النور» is a specific hamlet, not the hamlet tier itself — it
 *  prices from its own fee row, else the default (R14 pin: unknown
 *  place → city default 15). Only a place that IS the zone's namesake
 *  («بهنيا», «صفط زريق», «ديرب نجم») takes the tier price. The zone
 *  itself (areaZoneId, for nearness grouping) is unchanged. */
export function namesakeZoneId(area?: string | null): string | null {
  const base = normalizeArea(area);
  if (!base) return null;
  for (const zoneId of Object.keys(AREA_ZONE_KEYWORDS)) {
    if (AREA_ZONE_KEYWORDS[zoneId].includes(base)) return zoneId;
  }
  return null;
}

function hasCoords(p: MerchantPoint): p is MerchantPoint & { lat: number; lng: number } {
  return typeof p.lat === 'number' && typeof p.lng === 'number'
    && Number.isFinite(p.lat) && Number.isFinite(p.lng);
}

/** Great-circle distance in kilometres (mean Earth radius 6371 km). */
export function haversineKm(
  lat1: number, lng1: number, lat2: number, lng2: number,
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

/** Are two merchants near each other (one trip) or far (one leg each)?
 *  Coordinates win when both merchants have them; otherwise the
 *  registered area name decides — same delivery zone (keyword), else
 *  the same normalised base area; no data at all means far. */
export function merchantsAreNear(a: MerchantPoint, b: MerchantPoint): boolean {
  if (hasCoords(a) && hasCoords(b)) {
    return haversineKm(a.lat, a.lng, b.lat, b.lng) < NEAR_MERCHANT_KM;
  }
  const zoneA = areaZoneId(a.area);
  const zoneB = areaZoneId(b.area);
  if (zoneA && zoneB) return zoneA === zoneB;
  const baseA = normalizeArea(a.area);
  const baseB = normalizeArea(b.area);
  if (baseA && baseB) return baseA === baseB;
  return false;
}

/** True when every pair in the list is near (a one-trip group). A list
 *  of 0–1 merchants is trivially one trip. */
export function allMerchantsNear(points: MerchantPoint[]): boolean {
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (!merchantsAreNear(points[i], points[j])) return false;
    }
  }
  return true;
}

/** Largest pairwise distance in km, or null when any pair lacks
 *  coordinates (the quote then says so instead of inventing a number). */
export function maxPairwiseKm(points: MerchantPoint[]): number | null {
  let max: number | null = null;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (!hasCoords(points[i]) || !hasCoords(points[j])) return null;
      const d = haversineKm(points[i].lat!, points[i].lng!, points[j].lat!, points[j].lng!);
      if (max === null || d > max) max = d;
    }
  }
  return max;
}
