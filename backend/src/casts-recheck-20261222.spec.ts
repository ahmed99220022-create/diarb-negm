// Independent casts recheck (2026-12-22) over f0bb135d.
//
// Finding: the symmetric ::text rule is semantically safe, but on
// uuid=uuid comparisons it defeats BOTH btree indexes (proven on
// isolated PG 16.4: pv.id::text = p."vendorId"::text plans a Seq
// Scan + Hash Join even with enable_seqscan=off, while the direct
// form uses vendors_pkey + the vendorId index; varchar::text is
// binary-coercible and keeps its index, so uuid=varchar both-cast
// loses nothing). The 12 uuid=uuid sites are the relation FKs
// (uuid in BOTH the synchronize and migrated schemas):
// vendors.ownerId x4, products.vendorId x5 (admin reports),
// order_items.orderId (commerce + catalog delete IN),
// order_status_history.orderId (catalog delete IN). They are now
// direct equality; every uuid=varchar / varchar=varchar site keeps
// the symmetric ::text form from f0bb135d.
import * as fs from 'fs';
import * as path from 'path';

const src = (rel: string) =>
  fs.readFileSync(path.join(__dirname, rel), 'utf8');
const root = path.join(__dirname, '..', '..');

describe('casts recheck: uuid=uuid direct, index-usable', () => {
  it('no both-cast remains on relation-FK columns', () => {
    for (const f of [
      'admin/admin.module.ts',
      'catalog/catalog.module.ts',
      'commerce/commerce.module.ts',
      'people/people.module.ts',
    ]) {
      const body = src(f);
      expect(body).not.toContain('pv.id::text = p."vendorId"::text');
      expect(body).not.toContain('"ownerId"::text = u.id::text');
      expect(body).not.toContain('u.id::text = v."ownerId"::text');
      expect(body).not.toContain('i."orderId"::text = o.id::text');
    }
    const catalog = src('catalog/catalog.module.ts');
    expect(catalog).toContain(
      'DELETE FROM order_items WHERE "orderId" IN (SELECT id FROM orders',
    );
    expect(catalog).toContain(
      'DELETE FROM order_status_history WHERE "orderId" IN (SELECT id FROM orders',
    );
    // varchar orderId tables keep symmetric ::text (index-safe).
    expect(catalog).toContain(
      'DELETE FROM deliveries WHERE "orderId"::text IN (SELECT id::text',
    );
    expect(catalog).toContain(
      'DELETE FROM payment_confirmations WHERE "orderId"::text IN (SELECT id::text',
    );
  });

  it('direct forms present with exact counts', () => {
    expect(
      src('admin/admin.module.ts').match(/pv\.id = p\."vendorId"/g),
    ).toHaveLength(5);
    expect(
      src('people/people.module.ts').match(/u\.id = v\."ownerId"/g),
    ).toHaveLength(2);
    expect(src('admin/admin.module.ts')).toContain('v."ownerId" = u.id');
    expect(src('catalog/catalog.module.ts')).toContain('u.id = v."ownerId"');
    expect(src('commerce/commerce.module.ts')).toContain(
      'i."orderId" = o.id',
    );
  });

  it('uuid=varchar symmetric form retained (varchar index survives ::text)', () => {
    expect(src('admin/admin.module.ts')).toContain(
      'v.id::text = o."vendorId"::text',
    );
    expect(src('people/people.module.ts')).toContain(
      'ou.id::text = n2."userId"::text',
    );
  });
});

describe('casts recheck: DICT fragment meaning fixes', () => {
  const html = fs.readFileSync(
    path.join(root, 'frontend', 'index.html'),
    'utf8',
  );
  it('composite fragments translate with their in-context meaning', () => {
    // «بنعرض أقرب N مكان من M» — من is "out of", not "from".
    expect(html).toContain('"مكان من":"places out of"');
    expect(html).not.toContain('"مكان من":"Place from"');
    // «اتحذف N غير مستخدمة وفضل M» — remaining count follows.
    expect(html).toContain('"غير مستخدمة وفضل":"unused; remaining"');
    // Banner sortOrder label, not a purchase order.
    expect(html).toContain('"الترتيب":"Sort order"');
    // Slot picker: DICT and dnPick call site agree.
    expect(html).toContain('"اختر فترة":"pick a slot"');
    expect(html).toContain("dnPick('اختر فترة','pick a slot')");
  });
});
