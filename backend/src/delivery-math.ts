// Diarb Negm — delivery maths (fix round 14, 2026-11-29, notes 10/27/31).
//
// Dependency-free on purpose: the jest unit suite (rootDir src, ts-jest
// CJS) cannot import @nestjs/typeorm v11 (ESM-only), so anything the unit
// tests must cover lives here with NO imports at all. CommerceService
// imports these helpers; the HTTP behaviour is covered by test-e2e.py.
//
// Rules (Ahmed, notes 27 + 31):
// - Two merchants are NEAR when they are < 1 km apart (haversine over
//   their registered lat/lng). Near merchants = ONE trip, ONE courier,
//   ONE delivery fee (the customer's area fee).
// - When either merchant has no coordinates, nearness falls back to the
//   registered area name: the same area string = near, anything else =
//   far (separate legs). An unknown distance is never silently called
//   "near" — the courier is paid per leg he actually rides.
// - A place with no coordinates AND no area cannot be proven near
//   anything, so it counts as far.
export const NEAR_MERCHANT_KM = 1;

export interface MerchantPoint {
  lat?: number | null;
  lng?: number | null;
  area?: string | null;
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
 *  registered area name decides; no data at all means far. */
export function merchantsAreNear(a: MerchantPoint, b: MerchantPoint): boolean {
  if (hasCoords(a) && hasCoords(b)) {
    return haversineKm(a.lat, a.lng, b.lat, b.lng) < NEAR_MERCHANT_KM;
  }
  const areaA = a.area?.trim();
  const areaB = b.area?.trim();
  if (areaA && areaB) return areaA === areaB;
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
