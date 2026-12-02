// Fix round 14 (notes 27 + 31) — unit tests for the delivery maths in
// src/delivery-math.ts. Pure functions, no imports, no DB, no HTTP:
// haversine distance, the < 1 km NEAR rule, and the area-name fallback
// when coordinates are missing.
import {
  NEAR_MERCHANT_KM, haversineKm, merchantsAreNear, allMerchantsNear,
  maxPairwiseKm, normalizeArea, areaZoneId, namesakeZoneId,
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

// Fix round 16 (R-12) — the server nearness rule must match the UI zone
// rule (v91 bizZoneId / MAP_ZONE_KEYWORDS): the exact repro pair is
// مطعم الشيف «وسط البلد» + سوبر ماركت الخير «وسط البلد — شارع النصر».
describe('delivery-math (round 16, R-12 zone alignment)', () => {
  it('normalizeArea strips the « — …» suffix', () => {
    expect(normalizeArea('وسط البلد — شارع النصر')).toBe('وسط البلد');
    expect(normalizeArea('وسط البلد')).toBe('وسط البلد');
    expect(normalizeArea('شارع النصر — برج الأطباء')).toBe('شارع النصر');
    expect(normalizeArea(null)).toBe('');
    expect(normalizeArea('')).toBe('');
  });

  it('areaZoneId mirrors the UI keyword table', () => {
    expect(areaZoneId('وسط البلد')).toBe('z-city');
    expect(areaZoneId('وسط البلد — شارع النصر')).toBe('z-city');
    expect(areaZoneId('شارع النصر — برج الأطباء')).toBe('z-city');
    expect(areaZoneId('شارع الجمهورية')).toBe('z-city');
    expect(areaZoneId('ديرب نجم')).toBe('z-city');
    expect(areaZoneId('صفط زريق')).toBe('z-near');
    expect(areaZoneId('طريق صفط زريق')).toBe('z-near');
    expect(areaZoneId('بهنيا')).toBe('z-far');
    expect(areaZoneId('المناحريت')).toBe('z-far');
    expect(areaZoneId('عزبة النور')).toBe('z-hamlet');
    expect(areaZoneId('مول ديرب — الدور الثاني')).toBeNull();
    expect(areaZoneId(null)).toBeNull();
  });

  it('areaZoneId (R35 fees D4): the specific place beats the city qualifier suffix', () => {
    // A far-village address written as a full address («بهنيا، ديرب نجم»)
    // must zone as the village, not as the city qualifier after the comma.
    expect(areaZoneId('بهنيا، ديرب نجم')).toBe('z-far');
    expect(areaZoneId('بهنيا - ديرب نجم')).toBe('z-far');
    expect(areaZoneId('المناحريت، ديرب نجم')).toBe('z-far');
    expect(areaZoneId('صفط زريق، ديرب نجم')).toBe('z-near');
    expect(areaZoneId('عزبة النور، ديرب نجم')).toBe('z-hamlet');
  });

  it('namesakeZoneId (R35 fees D4/F-D6): only a place that IS the zone namesake takes the tier', () => {
    expect(namesakeZoneId('بهنيا')).toBe('z-far');
    expect(namesakeZoneId('بهنيا، ديرب نجم')).toBe('z-far');
    expect(namesakeZoneId('صفط زريق')).toBe('z-near');
    expect(namesakeZoneId('ديرب نجم')).toBe('z-city');
    expect(namesakeZoneId('وسط البلد')).toBe('z-city');
    // A compound name is a specific place, not the tier itself.
    expect(namesakeZoneId('عزبة النور')).toBeNull();
    expect(namesakeZoneId('كفر بهنيا')).toBeNull();
    expect(namesakeZoneId('القرى البعيدة')).toBeNull();
    expect(namesakeZoneId(null)).toBeNull();
  });

  it('R-12 repro pair is NEAR: «وسط البلد» + «وسط البلد — شارع النصر»', () => {
    expect(merchantsAreNear(
      { area: 'وسط البلد' }, { area: 'وسط البلد — شارع النصر' },
    )).toBe(true);
  });

  it('same city zone by different keywords is NEAR', () => {
    expect(merchantsAreNear(
      { area: 'شارع النصر' }, { area: 'وسط البلد' },
    )).toBe(true);
    expect(merchantsAreNear(
      { area: 'شارع الجمهورية' }, { area: 'وسط البلد — شارع النصر' },
    )).toBe(true);
    expect(merchantsAreNear(
      { area: 'ديرب نجم' }, { area: 'وسط البلد' },
    )).toBe(true);
  });

  it('different zones stay FAR', () => {
    expect(merchantsAreNear(
      { area: 'وسط البلد' }, { area: 'بهنيا' },
    )).toBe(false);
    expect(merchantsAreNear(
      { area: 'صفط زريق' }, { area: 'بهنيا' },
    )).toBe(false);
    expect(merchantsAreNear(
      { area: 'وسط البلد' }, { area: 'عزبة النور' },
    )).toBe(false);
  });

  it('unmapped areas: same normalised base is NEAR, different bases FAR', () => {
    expect(merchantsAreNear(
      { area: 'مول ديرب — الدور الثاني' }, { area: 'مول ديرب — الدور الثالث' },
    )).toBe(true);
    expect(merchantsAreNear(
      { area: 'مول ديرب — الدور الثاني' }, { area: 'وسط البلد' },
    )).toBe(false);
  });

  it('coordinates still win over the area rule when both merchants have them', () => {
    const a = { lat: 30.751545, lng: 31.457491, area: 'وسط البلد' };
    const farSameArea = { lat: 30.85, lng: 31.55, area: 'وسط البلد — شارع النصر' };
    expect(merchantsAreNear(a, farSameArea)).toBe(false);
  });
});
