import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { returningRows } from './auth/session-revoke';

// Migrated-schema recheck 2026-12-22 (dynmig5): two live defects.
// 1. TypeORM pg resolves UPDATE...RETURNING as [rows, affectedCount].
//    revokeSessions/centralRevoke/admin single-revoke treated the
//    tuple as rows: r.id was undefined, so exceptCurrent revoke-all
//    stamped ALL logout nonces and killed the current session's
//    access token (401) while its session row stayed live, counts
//    were a constant 2, and the admin one-audit-row transition
//    never fired.
// 2. ADV5-GEO added a service-area pin gate to createVendorByOwner,
//    but createDemoVendor passed no lat/lng (NaN): every demo
//    section failed and POST /admin/seed-demo returned 500.
describe('dynmig5 revoke/seed fixes', () => {
  const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

  it('returningRows unwraps the pg [rows, count] tuple', () => {
    expect(returningRows([[{ id: 'a' }, { id: 'b' }], 2])).toEqual([
      { id: 'a' },
      { id: 'b' },
    ]);
    expect(returningRows([[], 0])).toEqual([]);
    // Fake DataSources in unit specs return plain rows.
    expect(returningRows([{ id: 'a' }])).toEqual([{ id: 'a' }]);
    expect(returningRows(undefined)).toEqual([]);
    expect(returningRows(null)).toEqual([]);
  });

  it('auth revoke paths unwrap RETURNING results', () => {
    const src = read('auth/auth.module.ts');
    expect(src).toContain('returningRows<{ id: string }>(');
    expect(src).not.toMatch(
      /RETURNING id`,\s*\[[^\]]*\],\s*\)\) as Array<\{ id: string \}>/,
    );
  });

  it('admin single-session revoke unwraps RETURNING results', () => {
    const src = read('admin/admin.module.ts');
    expect(src).toContain('returningRows<{ id: string }>(');
    expect(src).not.toContain('rows.length === 1;\n      try {\n        this.realtime?.closeSession');
  });

  it('demo vendor creation passes a service-area pin', () => {
    const src = read('reset/reset.module.ts');
    expect(src).toContain('lat: SERVICE_CITY_CENTER.lat');
    expect(src).toContain('lng: SERVICE_CITY_CENTER.lng');
  });
});
