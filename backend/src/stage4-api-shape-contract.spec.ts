// Stage4 union API-shape contract (2026-12-22).
//
// The external full gate on 262b790d failed with
// `resources.body.find is not a function` (x14), `vendors.body.find`
// (x5) and Python `KeyError: 0` at resources[0]. Root cause was NOT
// a pagination envelope: the documented contract (pagination.ts,
// API.md, frontend Array.isArray reads) is a bare array, and the
// endpoints were returning 500 error objects instead:
//   1. GET /resources — listResources ordered by the quoted column
//      'r."createdAt"' while joining + take/skip; TypeORM's DISTINCT
//      pagination subquery rewrote it to distinctAlias.r_"createdAt"
//      (does not exist) -> 500 for every non-admin read.
//   2. GET /vendors?q= — owner search compared u.id::text to
//      v."ownerId", but vendors.ownerId is a uuid column
//      (text = uuid -> 500). Same class in admin reports:
//      v."ownerId" = u.id::text and pv.id::text = p."vendorId"
//      (products.vendorId is uuid too).
// These pins keep the fixed forms; the live shape itself is proven
// by the e2e suites + test-e2e.py array assertions.
import * as fs from 'fs';
import * as path from 'path';

const read = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf-8');

describe('stage4 API shape contract', () => {
  const commerce = read('commerce/commerce.module.ts');
  const catalog = read('catalog/catalog.module.ts');
  const admin = read('admin/admin.module.ts');
  const html = read('../../frontend/index.html');

  it('listResources orders by property path, never the quoted column', () => {
    const i = commerce.indexOf('async listResources(');
    expect(i).toBeGreaterThan(-1);
    const body = commerce.slice(i, i + 7000);
    expect(body).toContain(".orderBy('r.createdAt', 'ASC')");
    expect(body).not.toContain('.orderBy(\'r."createdAt"\'');
  });

  it('listResources order is deterministic past the shared seed createdAt', () => {
    // Seed = ONE transaction, so now() gives every seeded resource
    // the same createdAt; createdAt+UUID-id ordering shuffled
    // same-type rows between fresh DBs (academy pitch / 17:00
    // doctor surfacing first flaked Python FULL). Both branches
    // must tiebreak on nameAr before id.
    const i = commerce.indexOf('async listResources(');
    const body = commerce.slice(i, i + 9000);
    expect(body).toContain(
      "order: { createdAt: 'ASC', nameAr: 'ASC', id: 'ASC' }",
    );
    expect(body).toContain(".addOrderBy('r.nameAr', 'ASC')");
    expect(body.indexOf(".addOrderBy('r.nameAr', 'ASC')")).toBeLessThan(
      body.indexOf(".addOrderBy('r.id', 'ASC')"),
    );
  });

  it('python suite picks seed resources by name and uses no blocklisted password', () => {
    const py = read('../test-e2e.py');
    expect(py).not.toContain('resources[0]');
    expect(py).not.toContain('doc_resources[0]');
    expect(py).toContain('ملعب النجوم الخماسي');
    expect(py).toContain('د. أحمد — أطفال');
    // assertPasswordStrength blocklists this literal; the suite
    // registers with a strong synthetic fixture password instead.
    expect(py).not.toContain('secret123');
    expect(py).toContain('FIXTURE_PW');
  });

  it('listResources public gate mirrors resourcePubliclyVisible (gov/news hidden)', () => {
    const i = commerce.indexOf('async listResources(');
    const body = commerce.slice(i, i + 7000);
    expect(body).toMatch(/c\.slug NOT IN \(\\'government\\', \\'news\\'\)/);
    expect(body).toContain('v.status = :approved');
    expect(body).toContain('activityFrozen');
  });

  it('vendors owner search casts the uuid ownerId to text', () => {
    expect(catalog).toContain('u.id::text = v."ownerId"::text');
    expect(catalog).not.toMatch(/u\.id::text = v\."ownerId"(?!::text)/);
  });

  it('admin reports cast uuid ownerId/vendorId to text', () => {
    expect(admin).toContain('v."ownerId"::text = u.id::text');
    expect(admin).not.toMatch(/pv\.id::text = p\."vendorId"(?!::text)/);
    expect(admin).toContain('pv.id::text = p."vendorId"::text');
  });

  it('escJs/escU are defined exactly once and escJs is used, not dropped', () => {
    expect(html.match(/function escJs\(/g)).toHaveLength(1);
    expect(html.match(/function escU\(/g)).toHaveLength(1);
    expect((html.match(/escJs\(/g) ?? []).length).toBeGreaterThan(100);
    // Union invariants from the screens/depths merge stay intact:
    // no fake-zero money, no empty catch.
    expect(html).not.toMatch(/egp\([^)]*\|\|\s*0/);
    expect(html).not.toContain('catch(e){}');
    expect(html).toContain('function dnCatchLog(');
  });

  it('vendor-delete cascade casts match the real column types', () => {
    // Python FULL vendor-delete cluster (R31-R34/R11/F2/H6/I1, all
    // 500): order_items."orderId" and order_status_history."orderId"
    // are uuid columns (fresh-schema-convergence.sql; FK join
    // columns), so comparing them to id::text is uuid = text and
    // Postgres refuses the statement — every owner vendor delete
    // 500s inside the cascade transaction and rolls back. The
    // varchar columns (bookings."resourceId", deliveries."orderId",
    // payment_confirmations."orderId") keep id::text.
    const i = catalog.indexOf('private async deleteVendorCascade(');
    expect(i).toBeGreaterThan(-1);
    const body = catalog.slice(i, i + 12000);
    expect(body).toContain(
      '\'DELETE FROM order_items WHERE "orderId" IN (SELECT id FROM orders WHERE "vendorId" = $1)\'',
    );
    expect(body).toContain(
      '\'DELETE FROM order_status_history WHERE "orderId" IN (SELECT id FROM orders WHERE "vendorId" = $1)\'',
    );
    expect(body).not.toContain(
      'order_items WHERE "orderId" IN (SELECT id::text',
    );
    expect(body).not.toContain(
      'order_status_history WHERE "orderId" IN (SELECT id::text',
    );
    expect(body).toContain(
      '\'DELETE FROM deliveries WHERE "orderId" IN (SELECT id::text FROM orders WHERE "vendorId" = $1)\'',
    );
    expect(body).toContain(
      '\'DELETE FROM payment_confirmations WHERE "orderId" IN (SELECT id::text FROM orders WHERE "vendorId" = $1)\'',
    );
    expect(body).toContain(
      '\'DELETE FROM bookings WHERE "resourceId" IN (SELECT id::text FROM bookable_resources WHERE "vendorId" = $1)\'',
    );
  });

  it('seed hour products are kind=service so productId booking works', () => {
    const seed = read('seed.ts');
    expect(seed).toContain("['p17', 'p18', 'p25', 'p26'].includes(pid)");
    expect(seed).toContain("? 'service'");
  });
});
