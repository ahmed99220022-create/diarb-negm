// Vendor-titles union regression (2026-12-22, candidate 63d25d25:
// vendor-titles e2e 3/6 in Actions shard 9, green on be1aa4d3).
// Two independent breaks, neither in vendor-titles.ts itself:
// 1) depths P1-3 presenter allowlist (2ebd1778, in stage4 parent
//    4b1c8b0a, NOT in ci-pins parent 42644631) removed ownerId from
//    the public vendor shape — correct privacy, stale e2e pin that
//    read ownerId off the public list to set recorded genders.
// 2) dynamic-api casts (abdaa000, ancestor of BOTH parents) cast
//    pv.id::text in reportAggregates but products."vendorId" is a
//    uuid column, so text = uuid 500'd GET /admin/reports/
//    bookings-counts (the ownerTitle report) on any fresh DB.
// Product rule pinned here: profession+gender title everywhere,
// never a generic «التاجر» for a non-trade profession, and gender
// is explicit-only — unknown/invalid never yields a guessed title.
import * as fs from 'fs';
import * as path from 'path';
import { vendorTitleFor, normalizeGender } from './vendor-titles';
import {
  VENDOR_PUBLIC_FIELDS,
  VENDOR_FULL_FIELDS,
} from './presenter-allowlist';

const adminSrc = fs.readFileSync(
  path.join(__dirname, 'admin', 'admin.module.ts'),
  'utf8',
);
const e2eSrc = fs.readFileSync(
  path.join(__dirname, '..', 'test', 'vendor-titles.e2e-spec.ts'),
  'utf8',
);

describe('vendor-titles union regression', () => {
  it('reportAggregates casts BOTH sides of the product-vendor join (no text = uuid)', () => {
    const fixed = adminSrc.match(/pv\.id::text = p\."vendorId"::text/g) ?? [];
    expect(fixed.length).toBe(5);
    // Negative: the half-cast that 500'd bookings-counts is gone.
    expect(adminSrc).not.toMatch(/pv\.id::text = p\."vendorId"(?!::text)/);
  });

  it('public vendor shape stays ownerId-free; private shape keeps it', () => {
    expect(VENDOR_PUBLIC_FIELDS).not.toContain('ownerId');
    expect(VENDOR_FULL_FIELDS).toContain('ownerId');
  });

  it('e2e reads ownerId via the owner-authenticated list, never the public one', () => {
    expect(e2eSrc).toContain('seedVendorsBySlug(owner)');
    expect(e2eSrc).toContain("get('/vendors', owner)");
    // Negative pin: public rows must not regain ownerId.
    expect(e2eSrc).toContain("expect('ownerId' in v).toBe(false)");
  });

  it('profession title follows category x explicit gender only', () => {
    expect(vendorTitleFor('restaurants', 'male')).toBe('التاجر');
    expect(vendorTitleFor('restaurants', 'female')).toBe('التاجرة');
    expect(vendorTitleFor('doctors', 'female')).toBe('دكتورة');
    expect(vendorTitleFor('education', 'male')).toBe('أستاذ');
    // Negative: unknown gender / unknown slug / no-title section
    // never guesses a gendered (or generic-«التاجر») title.
    expect(vendorTitleFor('doctors', null)).toBeNull();
    expect(vendorTitleFor('education', null)).toBeNull();
    expect(vendorTitleFor('no-such-slug', 'male')).toBeNull();
    expect(vendorTitleFor('government', 'male')).toBeNull();
    expect(vendorTitleFor(null, 'female')).toBeNull();
    expect(normalizeGender('ذكر')).toBeNull();
    expect(normalizeGender(undefined)).toBeNull();
  });
});
