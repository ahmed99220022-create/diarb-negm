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

/** Zone id an area string maps to by keyword substring (first match
 *  in zone order), or null when no keyword matches. */
export function areaZoneId(area?: string | null): string | null {
  if (!area) return null;
  for (const zoneId of Object.keys(AREA_ZONE_KEYWORDS)) {
    for (const keyword of AREA_ZONE_KEYWORDS[zoneId]) {
      if (area.includes(keyword)) return zoneId;
    }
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
export function numCoord(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function courierHasCoords(c: CourierPoint): c is CourierPoint & { lat: number; lng: number } {
  return numCoord(c.lat) !== null && numCoord(c.lng) !== null;
}

function courierLastAtMs(c: CourierPoint): number {
  if (!c.lastLocationAt) return 0;
  const ms = new Date(c.lastLocationAt).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function courierCreatedMs(c: CourierPoint): number {
  if (!c.createdAt) return 0;
  const ms = new Date(c.createdAt).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/** R35 — distance in km from the vendor's registered place to a courier's
 *  last reported position, or null when either side has no real
 *  coordinates. Never invented: a null means «no live distance», not 0. */
export function courierDistanceKm(
  vendor: MerchantPoint | null | undefined,
  c: CourierPoint,
): number | null {
  const vLat = vendor ? numCoord(vendor.lat) : null;
  const vLng = vendor ? numCoord(vendor.lng) : null;
  const cLat = numCoord(c.lat);
  const cLng = numCoord(c.lng);
  if (vLat === null || vLng === null || cLat === null || cLng === null) return null;
  return haversineKm(vLat, vLng, cLat, cLng);
}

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
      (x._fresh && x.distanceKm !== null) ? 0
      : x._fresh ? 1
      : x._hasLoc ? 2 : 3;
    const ga = group(a); const gb = group(b);
    if (ga !== gb) return ga - gb;
    if (ga === 0 && a.distanceKm !== b.distanceKm) return (a.distanceKm ?? 0) - (b.distanceKm ?? 0);
    if (a._lastMs !== b._lastMs) return b._lastMs - a._lastMs;
    return a._createdMs - b._createdMs;
  });
  return withDist.map(({ _fresh, _hasLoc, _lastMs, _createdMs, ...rest }) => rest as (T & { distanceKm: number | null }));
}
