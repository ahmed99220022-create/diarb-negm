// subscription-heals text=uuid root (2026-12-22) — vendors."ownerId"
// is a uuid column (ManyToOne relation FK type, despite the plain
// @Column() string), so the one-sided form
//   u.id::text = v."ownerId"
// is `text = uuid` and Postgres rejects the whole heal-probe query
// at parse time; runSubscriptionHealsIfNeeded swallows it, so the
// lazy heals never ran on the stage4 lineage. The both-cast form
//   u.id::text = v."ownerId"::text
// is safe whether ownerId is uuid or varchar (schema divergence
// guard, same rule as the casts sweep). Dynamic proof: isolated
// PG16 synthetic schema — old form ERROR text = uuid, both-cast
// form returns the seed-arrears probe row in both schemas.
import { readFileSync } from 'fs';
import { join } from 'path';

const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

describe('subscription-heals ownerId cast', () => {
  const people = read('people/people.module.ts');
  const catalog = read('catalog/catalog.module.ts');
  const admin = read('admin/admin.module.ts');

  it('heal probe + seed-arrears reset cast ownerId on both sides', () => {
    const hits = people.match(/u\.id::text = v\."ownerId"::text/g) ?? [];
    expect(hits.length).toBe(2);
  });

  it('no one-sided ownerId cast remains in people/catalog/admin', () => {
    for (const src of [people, catalog, admin]) {
      expect(src).not.toMatch(/u\.id::text = v\."ownerId"(?!::text)/);
      expect(src).not.toMatch(/v\."ownerId"(?!::text) = u\.id::text/);
    }
    expect(catalog).toContain('u.id::text = v."ownerId"::text');
    expect(admin).toContain('v."ownerId"::text = u.id::text');
  });
});
