// Fix round 14 (notes 27 + 31) — unit tests for the delivery maths in
// src/delivery-math.ts. Pure functions, no imports, no DB, no HTTP:
// haversine distance, the < 1 km NEAR rule, and the area-name fallback
// when coordinates are missing.
import {
  NEAR_MERCHANT_KM,
  haversineKm,
  merchantsAreNear,
  allMerchantsNear,
  maxPairwiseKm,
  normalizeArea,
  areaZoneId,
  namesakeZoneId,
  courierDistanceKm,
  sortCouriersForVendor,
  numCoord,
  FRESH_LOCATION_MINUTES,
  DEFAULT_DELIVERY_FEE,
  defaultDeliveryFeeOf,
  COURIER_NEARBY_KM,
  COURIER_NEARBY_TOWN_SPEED_KMH,
  isValidLatLng,
  etaMinutesForKm,
  etaMinutesAr,
  courierNearDestination,
  courierNearbyPushTag,
  SAME_ZONE_DELIVERY_FEE,
  sameZoneDeliveryFeeOf,
  placeZoneId,
  resolveRouteFee,
  vendorLocationComplete,
  vendorDirectionsUrl,
  DELIVERY_ZONE_IDS,
  vendorDistanceKm,
  zoneRank,
  sortVendorsNearest,
  isDeliveryOfferExpired,
  DELIVERY_OFFER_TTL_MINUTES,
  effectiveDeliveryFee,
  cashToCollectForOrders,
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
    expect(
      haversineKm(CITY.lat, CITY.lng, nextDoor.lat, nextDoor.lng),
    ).toBeLessThan(0.1);
    expect(merchantsAreNear(CITY, nextDoor)).toBe(true);
  });

  it('merchants ~12 km apart are FAR (separate legs)', () => {
    const far = { lat: 30.85, lng: 31.55, area: 'بهنيا' };
    expect(haversineKm(CITY.lat, CITY.lng, far.lat, far.lng)).toBeGreaterThan(
      10,
    );
    expect(merchantsAreNear(CITY, far)).toBe(false);
  });

  it('merchants 0.9 km apart are NEAR, 1.1 km apart are FAR (boundary)', () => {
    // 0.009 degrees of latitude ≈ 1.0 km.
    const justInside = {
      lat: CITY.lat + 0.008,
      lng: CITY.lng,
      area: 'ديرب نجم',
    };
    const justOutside = {
      lat: CITY.lat + 0.0105,
      lng: CITY.lng,
      area: 'ديرب نجم',
    };
    expect(
      haversineKm(CITY.lat, CITY.lng, justInside.lat, justInside.lng),
    ).toBeLessThan(1);
    expect(merchantsAreNear(CITY, justInside)).toBe(true);
    expect(
      haversineKm(CITY.lat, CITY.lng, justOutside.lat, justOutside.lng),
    ).toBeGreaterThan(1);
    expect(merchantsAreNear(CITY, justOutside)).toBe(false);
  });

  it('no coordinates: same area = NEAR, different areas = FAR', () => {
    expect(merchantsAreNear({ area: 'وسط البلد' }, { area: 'وسط البلد' })).toBe(
      true,
    );
    expect(merchantsAreNear({ area: 'وسط البلد' }, { area: 'بهنيا' })).toBe(
      false,
    );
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
    expect(
      maxPairwiseKm([
        { lat: 30.7515, lng: 31.4575 },
        { lat: 30.7518, lng: 31.4578 },
      ]),
    ).toBeCloseTo(0.04, 1);
    expect(
      maxPairwiseKm([{ lat: 30.7515, lng: 31.4575 }, { area: 'بهنيا' }]),
    ).toBeNull();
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
    // A compound name is a specific place, not the tier itself —
    // EXCEPT a hamlet: «عزبة X» IS a hamlet by definition (R36,
    // decision 1 — published fee schedule: hamlets pay 45; S12/D-08
    // pin is authoritative, the old null pin here was the stale side).
    expect(namesakeZoneId('عزبة النور')).toBe('z-hamlet');
    expect(namesakeZoneId('عزبة النور، ديرب نجم')).toBe('z-hamlet');
    expect(namesakeZoneId('عزبه السلام')).toBe('z-hamlet');
    expect(namesakeZoneId('كفر بهنيا')).toBeNull();
    expect(namesakeZoneId('القرى البعيدة')).toBeNull();
    expect(namesakeZoneId(null)).toBeNull();
  });

  it('R-12 repro pair is NEAR: «وسط البلد» + «وسط البلد — شارع النصر»', () => {
    expect(
      merchantsAreNear(
        { area: 'وسط البلد' },
        { area: 'وسط البلد — شارع النصر' },
      ),
    ).toBe(true);
  });

  it('same city zone by different keywords is NEAR', () => {
    expect(
      merchantsAreNear({ area: 'شارع النصر' }, { area: 'وسط البلد' }),
    ).toBe(true);
    expect(
      merchantsAreNear(
        { area: 'شارع الجمهورية' },
        { area: 'وسط البلد — شارع النصر' },
      ),
    ).toBe(true);
    expect(merchantsAreNear({ area: 'ديرب نجم' }, { area: 'وسط البلد' })).toBe(
      true,
    );
  });

  it('different zones stay FAR', () => {
    expect(merchantsAreNear({ area: 'وسط البلد' }, { area: 'بهنيا' })).toBe(
      false,
    );
    expect(merchantsAreNear({ area: 'صفط زريق' }, { area: 'بهنيا' })).toBe(
      false,
    );
    expect(
      merchantsAreNear({ area: 'وسط البلد' }, { area: 'عزبة النور' }),
    ).toBe(false);
  });

  it('unmapped areas: same normalised base is NEAR, different bases FAR', () => {
    expect(
      merchantsAreNear(
        { area: 'مول ديرب — الدور الثاني' },
        { area: 'مول ديرب — الدور الثالث' },
      ),
    ).toBe(true);
    expect(
      merchantsAreNear(
        { area: 'مول ديرب — الدور الثاني' },
        { area: 'وسط البلد' },
      ),
    ).toBe(false);
  });

  it('coordinates still win over the area rule when both merchants have them', () => {
    const a = { lat: 30.751545, lng: 31.457491, area: 'وسط البلد' };
    const farSameArea = {
      lat: 30.85,
      lng: 31.55,
      area: 'وسط البلد — شارع النصر',
    };
    expect(merchantsAreNear(a, farSameArea)).toBe(false);
  });
});

describe('delivery-math (round 35 — courier distance order)', () => {
  const NOW = new Date('2026-12-02T12:00:00Z').getTime();
  const minsAgo = (m: number) => new Date(NOW - m * 60 * 1000).toISOString();
  const daysAgo = (d: number) => new Date(NOW - d * 86400 * 1000).toISOString();

  it('courierDistanceKm: ~0 km at the vendor door, null without coords', () => {
    expect(courierDistanceKm(CITY, { lat: 30.751545, lng: 31.457491 })).toBe(0);
    expect(
      courierDistanceKm(CITY, { lat: 30.7518, lng: 31.4578 }),
    ).toBeLessThan(0.1);
    expect(courierDistanceKm(CITY, {})).toBeNull();
    expect(courierDistanceKm(null, { lat: 30.75, lng: 31.45 })).toBeNull();
    expect(
      courierDistanceKm({ area: 'ديرب نجم' }, { lat: 30.75, lng: 31.45 }),
    ).toBeNull();
  });

  it('sortCouriersForVendor: fresh couriers nearest-first by true distance', () => {
    const near = {
      id: 'near',
      lat: 30.752,
      lng: 31.458,
      lastLocationAt: minsAgo(1),
      createdAt: daysAgo(2),
    };
    const mid = {
      id: 'mid',
      lat: 30.76,
      lng: 31.47,
      lastLocationAt: minsAgo(2),
      createdAt: daysAgo(1),
    };
    const far = {
      id: 'far',
      lat: 30.85,
      lng: 31.55,
      lastLocationAt: minsAgo(1),
      createdAt: daysAgo(3),
    };
    const out = sortCouriersForVendor(CITY, [far, mid, near], NOW);
    expect(out.map((c) => c.id)).toEqual(['near', 'mid', 'far']);
    expect(out[0].distanceKm).toBeLessThan(0.2);
    expect(out[2].distanceKm).toBeGreaterThan(10);
  });

  it('sortCouriersForVendor: stale beats no-location; fresh-with-distance beats stale even when farther', () => {
    const staleNear = {
      id: 'staleNear',
      lat: 30.752,
      lng: 31.458,
      lastLocationAt: minsAgo(30),
      createdAt: daysAgo(2),
    };
    const freshFar = {
      id: 'freshFar',
      lat: 30.85,
      lng: 31.55,
      lastLocationAt: minsAgo(1),
      createdAt: daysAgo(1),
    };
    const noLoc = { id: 'noLoc', lastLocationAt: null, createdAt: daysAgo(3) };
    const out = sortCouriersForVendor(CITY, [noLoc, staleNear, freshFar], NOW);
    expect(out.map((c) => c.id)).toEqual(['freshFar', 'staleNear', 'noLoc']);
    expect(out[1].distanceKm).toBeLessThan(0.2); // stale still gets its distance
    expect(out[2].distanceKm).toBeNull();
  });

  it('courierDistanceKm: TypeORM decimal strings ("30.7515") still count as coordinates', () => {
    // Postgres decimal columns read back as strings — a stored position
    // must not silently become «no coordinates».
    expect(
      courierDistanceKm(
        {
          lat: '30.751545' as unknown as number,
          lng: '31.457491' as unknown as number,
        },
        {
          lat: '30.7518' as unknown as number,
          lng: '31.4578' as unknown as number,
        },
      ),
    ).toBeLessThan(0.1);
  });

  it('sortCouriersForVendor: no vendor coords = old F17 fresh-first order, all distances null', () => {
    const fresh = {
      id: 'fresh',
      lat: 30.75,
      lng: 31.45,
      lastLocationAt: minsAgo(1),
      createdAt: daysAgo(2),
    };
    const stale = {
      id: 'stale',
      lat: 30.75,
      lng: 31.45,
      lastLocationAt: minsAgo(30),
      createdAt: daysAgo(1),
    };
    const noLoc = { id: 'noLoc', lastLocationAt: null, createdAt: daysAgo(3) };
    const out = sortCouriersForVendor(null, [noLoc, stale, fresh], NOW);
    expect(out.map((c) => c.id)).toEqual(['fresh', 'stale', 'noLoc']);
    expect(out.every((c) => c.distanceKm === null)).toBe(true);
  });

  it('numCoord (R53): numbers, numeric strings, and non-coords', () => {
    expect(numCoord(30.7515)).toBe(30.7515);
    expect(numCoord('30.7515')).toBe(30.7515);
    expect(numCoord(' 31.4575 ')).toBe(31.4575);
    expect(numCoord(null)).toBeNull();
    expect(numCoord(undefined)).toBeNull();
    expect(numCoord('')).toBeNull();
    expect(numCoord('abc')).toBeNull();
    expect(numCoord(NaN)).toBeNull();
    expect(numCoord(Infinity)).toBeNull();
  });

  it('sortCouriersForVendor (R53): the 10-minute freshness boundary is inclusive', () => {
    expect(FRESH_LOCATION_MINUTES).toBe(10);
    const atCutoff = {
      id: 'atCutoff',
      lat: 30.752,
      lng: 31.458,
      lastLocationAt: minsAgo(10),
      createdAt: daysAgo(2),
    };
    const justStale = {
      id: 'justStale',
      lat: 30.752,
      lng: 31.458,
      lastLocationAt: new Date(NOW - 10 * 60 * 1000 - 1).toISOString(),
      createdAt: daysAgo(1),
    };
    const noLoc = { id: 'noLoc', lastLocationAt: null, createdAt: daysAgo(3) };
    const out = sortCouriersForVendor(CITY, [noLoc, justStale, atCutoff], NOW);
    // Exactly at the cutoff counts as fresh (>=); 1 ms older is stale.
    expect(out.map((c) => c.id)).toEqual(['atCutoff', 'justStale', 'noLoc']);
  });
});

describe('defaultDeliveryFeeOf (S3 — owner-set default delivery fee)', () => {
  it('the seeded city rate is 15', () => {
    expect(DEFAULT_DELIVERY_FEE).toBe(15);
  });
  it('reads the owner-set {fee} value', () => {
    expect(defaultDeliveryFeeOf({ fee: 22 })).toBe(22);
    expect(defaultDeliveryFeeOf({ fee: 0 })).toBe(0);
  });
  it('a missing or corrupt row falls back to the city rate, never NaN', () => {
    expect(defaultDeliveryFeeOf(undefined)).toBe(15);
    expect(defaultDeliveryFeeOf(null)).toBe(15);
    expect(defaultDeliveryFeeOf({})).toBe(15);
    expect(defaultDeliveryFeeOf({ fee: '22' })).toBe(15);
    expect(defaultDeliveryFeeOf({ fee: NaN })).toBe(15);
    expect(defaultDeliveryFeeOf({ fee: -5 })).toBe(15);
  });
});

// F32 DISCOVERY — nearest-first sorting: GPS distance (real coords
// only, never invented) + the no-GPS zone fallback.
describe('delivery-math (F32 discovery — nearest-first)', () => {
  const CUSTOMER = { lat: 30.751545, lng: 31.457491 }; // city centre
  const near = {
    id: 'near',
    lat: 30.752,
    lng: 31.458,
    area: 'وسط البلد',
    createdAt: '2026-12-01T10:00:00Z',
  };
  const mid = {
    id: 'mid',
    lat: 30.76,
    lng: 31.47,
    area: 'وسط البلد',
    createdAt: '2026-12-02T10:00:00Z',
  };
  const far = {
    id: 'far',
    lat: 30.85,
    lng: 31.55,
    area: 'بهنيا',
    createdAt: '2026-12-03T10:00:00Z',
  };
  const noCoords = {
    id: 'noCoords',
    area: 'وسط البلد',
    createdAt: '2026-12-04T10:00:00Z',
  };

  it('vendorDistanceKm: real distance from real coords, null without them', () => {
    expect(vendorDistanceKm(CUSTOMER.lat, CUSTOMER.lng, near)).toBeLessThan(
      0.2,
    );
    expect(vendorDistanceKm(CUSTOMER.lat, CUSTOMER.lng, far)).toBeGreaterThan(
      10,
    );
    expect(vendorDistanceKm(CUSTOMER.lat, CUSTOMER.lng, noCoords)).toBeNull();
    expect(vendorDistanceKm(CUSTOMER.lat, CUSTOMER.lng, {})).toBeNull();
  });

  it('vendorDistanceKm: TypeORM decimal strings ("30.752") still count as coordinates', () => {
    const strCoords = {
      lat: '30.752' as unknown as number,
      lng: '31.458' as unknown as number,
    };
    expect(
      vendorDistanceKm(CUSTOMER.lat, CUSTOMER.lng, strCoords),
    ).toBeLessThan(0.2);
    expect(
      vendorDistanceKm(CUSTOMER.lat, CUSTOMER.lng, {
        lat: 'abc' as unknown as number,
        lng: 31.45,
      }),
    ).toBeNull();
  });

  it('zoneRank: same zone 0, same base area 1, everything else 2', () => {
    expect(zoneRank('وسط البلد', 'شارع النصر')).toBe(0); // both z-city by keyword
    expect(zoneRank('بهنيا', 'بهنيا، ديرب نجم')).toBe(0); // both z-far
    expect(zoneRank('مول ديرب — الدور الثاني', 'مول ديرب — الدور الثالث')).toBe(
      1,
    ); // same base, no zone
    expect(zoneRank('وسط البلد', 'بهنيا')).toBe(2);
    expect(zoneRank('وسط البلد', null)).toBe(2);
    expect(zoneRank(null, 'بهنيا')).toBe(2);
  });

  it('sortVendorsNearest (GPS): nearest first, no-coords last, distanceKm annotated', () => {
    const out = sortVendorsNearest([far, noCoords, mid, near], {
      lat: CUSTOMER.lat,
      lng: CUSTOMER.lng,
    });
    expect(out.map((v) => v.id)).toEqual(['near', 'mid', 'far', 'noCoords']);
    expect(out[0].distanceKm).toBeLessThan(0.2);
    expect(out[2].distanceKm).toBeGreaterThan(10);
    expect(out[3].distanceKm).toBeNull();
    expect(out.every((v) => v.inMyZone === null)).toBe(true);
  });

  it('sortVendorsNearest (GPS): ties break by createdAt DESC, order is stable', () => {
    const a = {
      id: 'a',
      lat: 30.752,
      lng: 31.458,
      area: 'وسط البلد',
      createdAt: '2026-12-01T10:00:00Z',
    };
    const b = {
      id: 'b',
      lat: 30.752,
      lng: 31.458,
      area: 'وسط البلد',
      createdAt: '2026-12-02T10:00:00Z',
    };
    const out = sortVendorsNearest([a, b], {
      lat: CUSTOMER.lat,
      lng: CUSTOMER.lng,
    });
    expect(out.map((v) => v.id)).toEqual(['b', 'a']);
  });

  it('sortVendorsNearest (zone fallback): same zone first, then same base, then rest', () => {
    const rows = [
      { id: 'v-far', area: 'بهنيا', createdAt: '2026-12-03T10:00:00Z' },
      {
        id: 'v-base',
        area: 'مول ديرب — الدور الثاني',
        createdAt: '2026-12-02T10:00:00Z',
      },
      { id: 'v-zone', area: 'شارع النصر', createdAt: '2026-12-01T10:00:00Z' },
      { id: 'v-none', area: null, createdAt: '2026-12-04T10:00:00Z' },
    ];
    const out = sortVendorsNearest(rows, { area: 'وسط البلد' });
    // Rank 0 (same z-city zone) first; the rank-2 rest sorts newest-first.
    expect(out.map((v) => v.id)).toEqual([
      'v-zone',
      'v-none',
      'v-far',
      'v-base',
    ]);
    expect(out[0].inMyZone).toBe(true);
    expect(out.slice(1).every((v) => v.inMyZone === false)).toBe(true);
    expect(out.every((v) => v.distanceKm === null)).toBe(true);
  });

  it('sortVendorsNearest (no GPS, no area): order unchanged, annotations null', () => {
    const rows = [far, mid, near];
    const out = sortVendorsNearest(rows, {});
    expect(out.map((v) => v.id)).toEqual(['far', 'mid', 'near']);
    expect(out.every((v) => v.distanceKm === null && v.inMyZone === null)).toBe(
      true,
    );
  });
});
describe('courier nearby (فكرة 8 — تنبيه «المندوب قرب منك»)', () => {
  // نقطة توصيل ثابتة: ~460 م شمال شرق المطعم البذرة (وسط البلد).
  const DEST = { lat: 30.755, lng: 31.46 };

  it('the threshold is 1 km — the same NEAR rule as merchants', () => {
    expect(COURIER_NEARBY_KM).toBe(1);
    expect(COURIER_NEARBY_KM).toBe(NEAR_MERCHANT_KM);
    expect(COURIER_NEARBY_TOWN_SPEED_KMH).toBe(20);
  });

  it('courier at the door (~30 m) is NEAR with a ~1-minute ETA', () => {
    const r = courierNearDestination(30.7552, 31.4602, DEST.lat, DEST.lng);
    expect(r).not.toBeNull();
    expect(r!.near).toBe(true);
    expect(r!.distanceKm).toBeLessThan(0.1);
    expect(r!.etaMinutes).toBe(1);
  });

  it('courier 0.9 km away is NEAR, 1.1 km away is FAR (boundary)', () => {
    const inside = courierNearDestination(
      CITY.lat + 0.008,
      CITY.lng,
      CITY.lat,
      CITY.lng,
    );
    expect(inside).not.toBeNull();
    expect(inside!.distanceKm).toBeLessThan(1);
    expect(inside!.near).toBe(true);
    const outside = courierNearDestination(
      CITY.lat + 0.0105,
      CITY.lng,
      CITY.lat,
      CITY.lng,
    );
    expect(outside).not.toBeNull();
    expect(outside!.distanceKm).toBeGreaterThan(1);
    expect(outside!.near).toBe(false);
  });

  it('courier ~6 km away is FAR', () => {
    const r = courierNearDestination(30.8, 31.5, DEST.lat, DEST.lng);
    expect(r).not.toBeNull();
    expect(r!.near).toBe(false);
    expect(r!.distanceKm).toBeGreaterThan(5);
  });

  it('missing coordinates on either side -> null (never a guessed near/far)', () => {
    expect(courierNearDestination(null, null, DEST.lat, DEST.lng)).toBeNull();
    expect(courierNearDestination(30.75, 31.45, null, null)).toBeNull();
    expect(
      courierNearDestination(30.75, 31.45, DEST.lat, undefined),
    ).toBeNull();
    expect(
      courierNearDestination(undefined, 31.45, DEST.lat, DEST.lng),
    ).toBeNull();
  });

  it('out-of-range coordinates -> null, never a distance', () => {
    expect(courierNearDestination(91, 31.45, DEST.lat, DEST.lng)).toBeNull();
    expect(courierNearDestination(30.75, 181, DEST.lat, DEST.lng)).toBeNull();
    expect(courierNearDestination(30.75, 31.45, -91, DEST.lng)).toBeNull();
    expect(isValidLatLng(30.75, 31.45)).toBe(true);
    expect(isValidLatLng(91, 31.45)).toBe(false);
    expect(isValidLatLng(30.75, 181)).toBe(false);
    expect(isValidLatLng(NaN, 31.45)).toBe(false);
    expect(isValidLatLng('30.75', 31.45)).toBe(false);
  });

  it('TypeORM decimal strings still count as coordinates', () => {
    const r = courierNearDestination('30.7552', '31.4602', '30.755', '31.46');
    expect(r).not.toBeNull();
    expect(r!.near).toBe(true);
  });

  it('etaMinutesForKm: 1 km at town speed is 3 minutes; zero is 1, never 0', () => {
    expect(etaMinutesForKm(1)).toBe(3);
    expect(etaMinutesForKm(0.5)).toBe(2);
    expect(etaMinutesForKm(0)).toBe(1);
    expect(etaMinutesForKm(2)).toBe(6);
    expect(etaMinutesForKm(1, 60)).toBe(1);
  });

  it('etaMinutesAr: correct Arabic plural (1 دقيقة واحدة / 2 دقيقتان / 3+ دقائق)', () => {
    expect(etaMinutesAr(1)).toBe('دقيقة واحدة');
    expect(etaMinutesAr(2)).toBe('دقيقتان');
    expect(etaMinutesAr(3)).toBe('3 دقائق');
    expect(etaMinutesAr(0)).toBe('دقيقة واحدة');
  });

  it('courierNearbyPushTag: ≤ 32 chars, web-push-safe charset, unique per order', () => {
    const a = courierNearbyPushTag('a61e5e34-1111-2222-3333-444455556666');
    const b = courierNearbyPushTag('b72f6f45-1111-2222-3333-444455556666');
    expect(a.length).toBeLessThanOrEqual(32);
    expect(a).toMatch(/^[A-Za-z0-9\-_]{1,32}$/);
    expect(a.startsWith('near-')).toBe(true);
    expect(a).not.toBe(b);
    // A short/non-UUID id still yields a valid tag.
    expect(courierNearbyPushTag('abc')).toBe('near-abc');
    expect(courierNearbyPushTag('')).toBe('near-');
  });
});

describe('zone-to-zone fees (2026-12-08 — Ahmed: «مفيش من منطقة لمنطقة»)', () => {
  it('the four zone ids are the fee-table tiers', () => {
    expect([...DELIVERY_ZONE_IDS]).toEqual([
      'z-city',
      'z-near',
      'z-far',
      'z-hamlet',
    ]);
  });

  it('placeZoneId: namesake first, then keyword (city / village / hamlet)', () => {
    expect(placeZoneId('بهنيا')).toBe('z-far');
    expect(placeZoneId('صفط زريق')).toBe('z-near');
    expect(placeZoneId('وسط البلد')).toBe('z-city');
    expect(placeZoneId('ديرب نجم')).toBe('z-city');
    expect(placeZoneId('عزبة النور')).toBe('z-hamlet');
    expect(placeZoneId('قرية الاختبار ر14')).toBeNull();
    expect(placeZoneId('قرية مجهولة تماما')).toBeNull();
    expect(placeZoneId(null)).toBeNull();
    expect(placeZoneId('')).toBeNull();
  });

  it('sameZoneDeliveryFeeOf: the owner-set same-zone rate, default 10', () => {
    expect(SAME_ZONE_DELIVERY_FEE).toBe(10);
    expect(sameZoneDeliveryFeeOf({ fee: 12 })).toBe(12);
    expect(sameZoneDeliveryFeeOf({ fee: 0 })).toBe(0);
    expect(sameZoneDeliveryFeeOf(undefined)).toBe(10);
    expect(sameZoneDeliveryFeeOf(null)).toBe(10);
    expect(sameZoneDeliveryFeeOf({})).toBe(10);
    expect(sameZoneDeliveryFeeOf({ fee: '10' })).toBe(10);
    expect(sameZoneDeliveryFeeOf({ fee: NaN })).toBe(10);
    expect(sameZoneDeliveryFeeOf({ fee: -1 })).toBe(10);
  });

  it('resolveRouteFee: an explicit cell wins over everything', () => {
    expect(
      resolveRouteFee({
        originZone: 'z-city',
        destZone: 'z-far',
        matrixFee: 35,
        reverseFee: 99,
        sameZoneFee: 10,
        fallbackFee: 35,
      }),
    ).toEqual({ fee: 35, source: 'matrix' });
    expect(
      resolveRouteFee({
        originZone: 'z-far',
        destZone: 'z-far',
        matrixFee: 20,
        reverseFee: null,
        sameZoneFee: 10,
        fallbackFee: 35,
      }),
    ).toEqual({ fee: 20, source: 'matrix' });
    // A 0 cell is a real price (free delivery for that pair), not "no cell".
    expect(
      resolveRouteFee({
        originZone: 'z-city',
        destZone: 'z-near',
        matrixFee: 0,
        reverseFee: null,
        sameZoneFee: 10,
        fallbackFee: 25,
      }),
    ).toEqual({ fee: 0, source: 'matrix' });
  });

  it('resolveRouteFee: same zone with no cell pays the same-zone rate (cheapest)', () => {
    expect(
      resolveRouteFee({
        originZone: 'z-far',
        destZone: 'z-far',
        matrixFee: null,
        reverseFee: null,
        sameZoneFee: 10,
        fallbackFee: 35,
      }),
    ).toEqual({ fee: 10, source: 'same-zone' });
    expect(
      resolveRouteFee({
        originZone: 'z-near',
        destZone: 'z-near',
        matrixFee: null,
        reverseFee: null,
        sameZoneFee: 12,
        fallbackFee: 25,
      }),
    ).toEqual({ fee: 12, source: 'same-zone' });
  });

  it('resolveRouteFee: unset cross-zone pair tries the reverse pair, then the city → destination fee', () => {
    // Village → city: the reverse cell (city → village) prices the same road.
    expect(
      resolveRouteFee({
        originZone: 'z-far',
        destZone: 'z-city',
        matrixFee: null,
        reverseFee: 35,
        sameZoneFee: 10,
        fallbackFee: 15,
      }),
    ).toEqual({ fee: 35, source: 'reverse' });
    // Nothing set either way: the published city → destination fee.
    expect(
      resolveRouteFee({
        originZone: 'z-near',
        destZone: 'z-far',
        matrixFee: null,
        reverseFee: null,
        sameZoneFee: 10,
        fallbackFee: 35,
      }),
    ).toEqual({ fee: 35, source: 'fallback' });
  });

  it('resolveRouteFee: an unknown zone falls back to the legacy fee (never a silent 0)', () => {
    expect(
      resolveRouteFee({
        originZone: null,
        destZone: 'z-far',
        matrixFee: null,
        reverseFee: null,
        sameZoneFee: 10,
        fallbackFee: 35,
      }),
    ).toEqual({ fee: 35, source: 'fallback' });
    expect(
      resolveRouteFee({
        originZone: 'z-city',
        destZone: null,
        matrixFee: null,
        reverseFee: null,
        sameZoneFee: 10,
        fallbackFee: 15,
      }),
    ).toEqual({ fee: 15, source: 'fallback' });
    expect(
      resolveRouteFee({
        originZone: null,
        destZone: null,
        matrixFee: null,
        reverseFee: null,
        sameZoneFee: 10,
        fallbackFee: 15,
      }),
    ).toEqual({ fee: 15, source: 'fallback' });
  });

  it('resolveRouteFee: a corrupt cell (negative / NaN) counts as unset', () => {
    expect(
      resolveRouteFee({
        originZone: 'z-city',
        destZone: 'z-far',
        matrixFee: -5,
        reverseFee: NaN,
        sameZoneFee: 10,
        fallbackFee: 35,
      }),
    ).toEqual({ fee: 35, source: 'fallback' });
  });

  it('vendorLocationComplete: area + both coords (numbers or TypeORM decimal strings)', () => {
    expect(
      vendorLocationComplete({
        area: 'وسط البلد',
        lat: 30.751545,
        lng: 31.457491,
      }),
    ).toBe(true);
    expect(
      vendorLocationComplete({
        area: 'بهنيا',
        lat: '30.85',
        lng: '31.55',
      }),
    ).toBe(true);
    // Legacy rows: missing area, missing pin, or half a pin are incomplete — never blocked, just prompted.
    expect(
      vendorLocationComplete({ area: 'وسط البلد', lat: null, lng: null }),
    ).toBe(false);
    expect(vendorLocationComplete({ area: null, lat: 30.75, lng: 31.45 })).toBe(
      false,
    );
    expect(vendorLocationComplete({ area: '  ', lat: 30.75, lng: 31.45 })).toBe(
      false,
    );
    expect(
      vendorLocationComplete({ area: 'وسط البلد', lat: 30.75, lng: null }),
    ).toBe(false);
    expect(vendorLocationComplete({})).toBe(false);
  });

  it('vendorDirectionsUrl: a free Google Maps link for the pin, null without one', () => {
    expect(vendorDirectionsUrl({ lat: 30.751545, lng: 31.457491 })).toBe(
      'https://www.google.com/maps/dir/?api=1&destination=30.751545,31.457491',
    );
    expect(
      vendorDirectionsUrl({
        lat: '30.85',
        lng: '31.55',
      }),
    ).toBe('https://www.google.com/maps/dir/?api=1&destination=30.85,31.55');
    expect(vendorDirectionsUrl({ lat: null, lng: null })).toBeNull();
    expect(vendorDirectionsUrl({})).toBeNull();
  });
});

// Delivery-extra adversarial fixes (2026-12-21): offer expiry,
// legacy zero-fee fallback, group cash-to-collect.
describe('delivery-extra fixes — pure helpers', () => {
  it('offer expires only for pending assigned jobs past the TTL', () => {
    const now = Date.now();
    const old = new Date(now - (DELIVERY_OFFER_TTL_MINUTES + 1) * 60000);
    const fresh = new Date(now - 5 * 60000);
    expect(isDeliveryOfferExpired('pending', 'c1', old, now)).toBe(true);
    expect(isDeliveryOfferExpired('pending', 'c1', fresh, now)).toBe(false);
    expect(isDeliveryOfferExpired('pending', null, old, now)).toBe(false);
    expect(isDeliveryOfferExpired('accepted', 'c1', old, now)).toBe(false);
    expect(isDeliveryOfferExpired('pending', 'c1', null, now)).toBe(false);
  });

  it('effective fee falls back to the order fee for legacy zero rows', () => {
    expect(effectiveDeliveryFee(20, 15, 15)).toBe(20);
    expect(effectiveDeliveryFee(0, 15, 10)).toBe(15);
    expect(effectiveDeliveryFee('0', null, '25')).toBe(25);
    expect(effectiveDeliveryFee(0, 0, 0)).toBe(0);
    expect(effectiveDeliveryFee(null, undefined, null)).toBe(0);
  });

  it('group cash sums every riding order plus the fee once', () => {
    const orders = [
      { total: 100, paymentStatus: 'pending_cod' },
      { total: 50, paymentStatus: 'pending_cod' },
      { total: 80, paymentStatus: 'paid', receiptStatus: 'confirmed' },
      {
        total: 200,
        paymentStatus: 'partially_paid',
        balanceMethod: 'cash_on_delivery',
        balanceDue: 60,
      },
      { total: 70, paymentStatus: 'partially_paid', balanceMethod: 'online' },
    ];
    expect(cashToCollectForOrders(orders, 15)).toBe(100 + 50 + 60 + 15);
    expect(cashToCollectForOrders([orders[2]], 15)).toBe(15);
    expect(
      cashToCollectForOrders(
        [{ isOpenRequest: true, purchaseAmount: 120 }],
        15,
      ),
    ).toBe(135);
  });
});
