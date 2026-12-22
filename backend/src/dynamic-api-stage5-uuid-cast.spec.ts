import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Dynamic API rescan on stage5 cb3841b2 (2026-12-22): 8 routes returned
// 500 `operator does not exist: text = uuid` / `uuid = character varying`
// because mixed-type columns were compared without a cast:
// - products."vendorId" is uuid, vendors.id::text is text (admin reports)
// - bookable_resources.id is uuid, bookings."resourceId" is varchar
//   (finance vendor-account orphan-booking join)
// - users.id is uuid, notifications."userId" is varchar
//   (notifications cleanup-orphans evidence guard)
// These pins keep the ::text casts in place.
describe('dynamic-api stage5 uuid/varchar cast pins', () => {
  const read = (rel: string) =>
    readFileSync(join(__dirname, rel), 'utf8');

  it('admin report aggregates cast products.vendorId to text', () => {
    const src = read('admin/admin.module.ts');
    expect(src).not.toMatch(/pv\.id::text = p\."vendorId"(?!::text)/);
    expect(
      src.split('pv.id::text = p."vendorId"::text').length - 1,
    ).toBeGreaterThanOrEqual(5);
  });

  it('finance vendor-account casts resource id to text', () => {
    const src = read('finance/finance.module.ts');
    expect(src).not.toContain('res.id = b."resourceId"');
    expect(src).toContain('res.id::text = b."resourceId"');
  });

  it('notifications cleanup casts owner id to text', () => {
    const src = read('people/people.module.ts');
    expect(src).not.toContain('ou.id = n2."userId"');
    expect(src).toContain('ou.id::text = n2."userId"');
  });
});
