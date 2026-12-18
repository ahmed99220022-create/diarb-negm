// Guest/customer round 1 (2026-12-12) — empty-items order gate.
// An order with no items is a prescription (Rx) order and must only be
// accepted by a pharmacy. Before the fix, a customer could create a
// zero-total item-less order at a restaurant (201, verified on the
// isolated test env), polluting the vendor panel/notifications.
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(30000);

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

let seq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-7)}${seq++ % 10}`;
  const reg = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'عميل روشتة اختبار جولة',
  });
  expect(reg.status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: reg.body.code,
  });
  expect([200, 201]).toContain(v.status);
  return v.body.token as string;
}

describe('guest-r1: empty-items (Rx) orders are pharmacies-only', () => {
  it('empty order at a restaurant is 400; at a pharmacy it still works', async () => {
    const token = await freshCustomer();
    const cats = await req('GET', '/categories');
    const slugOf = new Map((cats.body as any[]).map((c) => [c.id, c.slug]));
    const vendors = await req('GET', '/vendors');
    const restaurant = (vendors.body as any[]).find(
      (v) => slugOf.get(v.categoryId) === 'restaurants',
    );
    const pharmacy = (vendors.body as any[]).find(
      (v) => slugOf.get(v.categoryId) === 'pharmacies',
    );
    expect(restaurant).toBeTruthy();
    expect(pharmacy).toBeTruthy();

    const bad = await req('POST', '/orders', token, {
      vendorId: restaurant.id,
      items: [],
      deliveryType: 'delivery',
      place: 'ديرب نجم',
      notes: 'روشتة مرفوعة: test.jpg',
    });
    expect(bad.status).toBe(400);
    expect(String(bad.body.message)).toContain('روشتة');

    const ok = await req('POST', '/orders', token, {
      vendorId: pharmacy.id,
      items: [],
      deliveryType: 'delivery',
      place: 'ديرب نجم',
      notes: 'روشتة مرفوعة: test.jpg',
    });
    expect([200, 201]).toContain(ok.status);
    expect(ok.body.id).toBeTruthy();
  });
});
