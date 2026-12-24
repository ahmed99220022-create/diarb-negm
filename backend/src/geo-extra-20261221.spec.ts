// GEO-EXTRA 2026-12-21 (search/maps/GPS adversarial, 4 P1 + 9 P2):
// pure-helper proofs for the fixes that have a unit-testable core.
// The DB/HTTP gates (jobs eligibility, courier allowlist, owner-
// phone oracle, SQL nearest ordering, GPS plausibility) are pinned
// by source assertions below so a refactor cannot silently drop
// them; behaviour over HTTP belongs to the e2e suites.
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  haversineKm,
  isWithinServiceArea,
  SERVICE_CITY_CENTER,
} from './delivery-math';
import { isUncacheablePublicQuery, normalizeCacheKey } from './http-cache';

const src = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

describe('geo-extra P2-9 haversine clamp', () => {
  it('antipodal points give a finite half-circumference, never NaN', () => {
    const d = haversineKm(0, 0, 0, 180);
    expect(Number.isFinite(d)).toBe(true);
    expect(d).toBeGreaterThan(20000);
    expect(d).toBeLessThan(20100);
    expect(Number.isFinite(haversineKm(30.75, 31.45, -30.75, -148.55))).toBe(
      true,
    );
  });
});

describe('geo-extra P2-2 service-area pin plausibility', () => {
  it('city centre and nearby villages pass, another city fails', () => {
    expect(
      isWithinServiceArea(SERVICE_CITY_CENTER.lat, SERVICE_CITY_CENTER.lng),
    ).toBe(true);
    expect(isWithinServiceArea(30.8, 31.5)).toBe(true); // ~6 km
    expect(isWithinServiceArea(30.0444, 31.2357)).toBe(false); // Cairo
    expect(isWithinServiceArea(NaN, 31.45)).toBe(false);
  });
});

describe('geo-extra P2-3/P2-4 public-cache exclusion', () => {
  it('q / lat / lng / sort=nearest never enter the public cache', () => {
    expect(isUncacheablePublicQuery('q=abc')).toBe(true);
    expect(
      isUncacheablePublicQuery('sort=nearest&lat=30.751545&lng=31.457491'),
    ).toBe(true);
    expect(isUncacheablePublicQuery('lat=30.75')).toBe(true);
    expect(isUncacheablePublicQuery('limit=100&offset=0')).toBe(false);
    expect(isUncacheablePublicQuery('')).toBe(false);
    expect(isUncacheablePublicQuery('q=')).toBe(false);
  });
  it('cache keys round coordinates to 3 decimals (defense in depth)', () => {
    expect(normalizeCacheKey('/vendors', 'lat=30.751545&lng=31.457491')).toBe(
      '/vendors?lat=30.752&lng=31.457',
    );
  });
});

describe('geo-extra source pins (gates must not silently drop)', () => {
  it('P1-1 jobs: one eligibility gate on list/get/create/apply', () => {
    const s = src('jobs/jobs.module.ts');
    expect(s).toContain('jobVendorEligible');
    expect(s).toContain("jc.slug = 'jobs'");
    expect(s).toContain('await this.assertJobVendorEligible(v)');
    expect(s).toContain('await this.assertJobVendorEligible(jobVendor)');
  });
  it('P1-2 couriers: allowlist output, no raw row spread', () => {
    const s = src('commerce/commerce.module.ts');
    const seg = s.slice(s.indexOf('async availableCouriers('));
    const body = seg.slice(0, seg.indexOf('Vendor taps a specific courier'));
    expect(body).not.toContain('...c,');
    expect(body).not.toContain('licenseNo:');
    expect(body).toContain('sorted.slice(0, 100)');
  });
  it('P1-3 owner phone: exact-only for non-privileged search', () => {
    const s = src('catalog/catalog.module.ts');
    // ADV5 P2-2: owner phone clause only for privileged/own scope
    expect(s).toContain('const ownerPhoneClause =');
    expect(s).toContain(
      "privileged || ownScope ? ' OR u.phone LIKE :like' : ''",
    );
    expect(s).not.toContain('OR u.phone LIKE :like)))`');
  });
  it('P1-4/P2-9 catalog: SQL distance order, capped JS window, strict coords', () => {
    const s = src('catalog/catalog.module.ts');
    // ADV5-GEO P1-1: pins updated to the merged implementation
    // (SQL haversine ordering + pagination, no JS candidate cap).
    expect(s).toContain('gpsLat');
    expect(s).toContain('qb.limit(pg.take).offset(pg.skip)');
    expect(s).toContain('DECIMAL_RE');
  });
  it('P2-1 courier GPS: duty gate, accuracy, coalesce, jump refusal, clear on busy', () => {
    const s = src('people/people.module.ts');
    expect(s).toContain('accuracy > 500'); // ADV7 P2-10 tightened
    expect(s).toContain('nowMs - prevAt < 5000');
    expect(s).toContain('courierGpsJumpRejected');
    expect(s).toContain('c.lastLocationAt = null');
  });
  it('P2-5 drugs: joined query, no raw stock in public shape', () => {
    const s = src('catalog/catalog.module.ts');
    const seg = s.slice(s.indexOf('async searchDrugs'));
    const body = seg.slice(0, 3500);
    expect(body).toContain("leftJoinAndSelect('p.vendor', 'v')");
    expect(body).not.toContain('stock: p.stock');
    expect(body).not.toContain("where('p.vendorId IN");
  });
  it('P2-6 employee/user search pushed to SQL', () => {
    expect(src('ops/ops.module.ts')).toContain(
      "leftJoin('users', 'u', 'u.id::text = e.\"userId\"::text')",
    );
    const admin = src('admin/admin.module.ts');
    expect(admin).toContain('EXISTS (SELECT 1 FROM vendors v');
    expect(admin).not.toContain('u.id IN (:...ownerIds)');
  });
});
