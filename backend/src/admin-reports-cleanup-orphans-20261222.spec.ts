// Admin-reports + cleanup-orphans (2026-12-22): the two cast groups
// left NOT RUN by the register-conflicts resolution. products.vendorId
// is a relation FK (uuid in both synchronize and migrated schemas), so
// the 5 admin report joins are direct uuid=uuid (index-usable); the
// one-sided pv.id::text form was the live text=uuid 500. notifications
// .userId is varchar, so the cleanup evidence guard stays symmetric
// ::text on both sides. Retention sweep params are [isRead, days,
// ownerEmail], so its guard must bind the owner email as $3, not $2
// (days) — lower($2) errored / never matched the owner.
import * as fs from 'fs';
import * as path from 'path';

const src = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('admin-reports cast group', () => {
  it('5 direct uuid=uuid joins, no one-sided half-cast, 6 report routes', () => {
    const admin = src('admin/admin.module.ts');
    expect(admin.match(/pv\.id = p\."vendorId"/g)).toHaveLength(5);
    expect(admin).not.toMatch(/pv\.id::text = p\."vendorId"(?!::text)/);
    for (const route of [
      'reports/revenue',
      'reports/revenue.csv',
      'reports/revenue.xlsx',
      'reports/bookings-counts',
      'reports/bookings-counts.csv',
      'reports/bookings-counts.xlsx',
    ]) {
      expect(admin).toContain(route);
    }
  });
});

describe('cleanup-orphans cast group + retention guard', () => {
  it('symmetric guard, kinds binds owner as $2, retention as $3', () => {
    const people = src('people/people.module.ts');
    expect(people).toContain('ou.id::text = n2."userId"::text');
    expect(people).not.toMatch(/ou\.id = n2\."userId"/);
    expect(people).toContain("const evidenceGuard = (ownerParam = '$2') =>");
    expect(people).toContain('lower(${ownerParam})');
    expect(people).toContain('${evidenceGuard()}');
    expect(people).toContain("${evidenceGuard('$3')}");
    expect(people).toContain('[isRead, days, ownerEmail]');
    expect(people).not.toContain('lower($2)');
  });
});
