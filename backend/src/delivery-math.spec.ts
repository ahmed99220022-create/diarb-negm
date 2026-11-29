// Fix round 14 (notes 27 + 31) — unit tests for the delivery maths in
// src/delivery-math.ts. Pure functions, no imports, no DB, no HTTP:
// haversine distance, the < 1 km NEAR rule, and the area-name fallback
// when coordinates are missing.
import {
  NEAR_MERCHANT_KM, haversineKm, merchantsAreNear, allMerchantsNear,
  maxPairwiseKm,
} from './delivery-math';

// Diarb Negm city centre (the frontend's map centre).
const CITY = { lat: 30.751545, lng: 31.457491, area: 'ديرب نجم' };

describe('delivery-math (round 14)', () => {
  it('haversine: one degree of latitude is ~111.19 km', () => {
    const d = haversineKm(30, 31, 31, 31);
    expect(d).toBeGreaterThan(110.5);
    expect(d).toBeLessThan(111.9);
  });

  it('haversine: same point is 0 km', () => {
    expect(haversineKm(30.751545, 31.457491, 30.751545, 31.457491)).toBe(0);
  });

  it('NEAR threshold is 1 km', () => {
    expect(NEAR_MERCHANT_KM).toBe(1);
  });

  it('merchants ~40 m apart are NEAR (one trip)', () => {
    const nextDoor = { lat: 30.7518, lng: 31.4578, area: 'ديرب نجم' };
    expect(haversineKm(CITY.lat, CITY.lng, nextDoor.lat, nextDoor.lng)).toBeLessThan(0.1);
    expect(merchantsAreNear(CITY, nextDoor)).toBe(true);
  });

  it('merchants ~12 km apart are FAR (separate legs)', () => {
    const far = { lat: 30.85, lng: 31.55, area: 'بهنيا' };
    expect(haversineKm(CITY.lat, CITY.lng, far.lat, far.lng)).toBeGreaterThan(10);
    expect(merchantsAreNear(CITY, far)).toBe(false);
  });

  it('merchants 0.9 km apart are NEAR, 1.1 km apart are FAR (boundary)', () => {
    // 0.009 degrees of latitude ≈ 1.0 km.
    const justInside = { lat: CITY.lat + 0.008, lng: CITY.lng, area: 'ديرب نجم' };
    const justOutside = { lat: CITY.lat + 0.0105, lng: CITY.lng, area: 'ديرب نجم' };
    expect(haversineKm(CITY.lat, CITY.lng, justInside.lat, justInside.lng)).toBeLessThan(1);
    expect(merchantsAreNear(CITY, justInside)).toBe(true);
    expect(haversineKm(CITY.lat, CITY.lng, justOutside.lat, justOutside.lng)).toBeGreaterThan(1);
    expect(merchantsAreNear(CITY, justOutside)).toBe(false);
  });

  it('no coordinates: same area = NEAR, different areas = FAR', () => {
    expect(merchantsAreNear(
      { area: 'وسط البلد' }, { area: 'وسط البلد' },
    )).toBe(true);
    expect(merchantsAreNear(
      { area: 'وسط البلد' }, { area: 'بهنيا' },
    )).toBe(false);
  });

  it('no coordinates and no area = FAR (never silently near)', () => {
    expect(merchantsAreNear({}, {})).toBe(false);
    expect(merchantsAreNear({ area: 'وسط البلد' }, {})).toBe(false);
  });

  it('allMerchantsNear: a group is one trip only when every pair is near', () => {
    const a = { lat: 30.7515, lng: 31.4575, area: 'ديرب نجم' };
    const b = { lat: 30.7518, lng: 31.4578, area: 'ديرب نجم' };
    const c = { lat: 30.85, lng: 31.55, area: 'بهنيا' };
    expect(allMerchantsNear([a])).toBe(true);
    expect(allMerchantsNear([a, b])).toBe(true);
    expect(allMerchantsNear([a, b, c])).toBe(false);
  });

  it('maxPairwiseKm: null when any pair lacks coordinates', () => {
    expect(maxPairwiseKm([
      { lat: 30.7515, lng: 31.4575 },
      { lat: 30.7518, lng: 31.4578 },
    ])).toBeCloseTo(0.04, 1);
    expect(maxPairwiseKm([
      { lat: 30.7515, lng: 31.4575 },
      { area: 'بهنيا' },
    ])).toBeNull();
  });
});
