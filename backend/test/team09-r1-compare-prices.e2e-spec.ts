// team09-r1 sections 1-6 audit (2026-12-12, main 03a8caa):
// GET /products/compare 500'd on EVERY call — the category-gates
// EXISTS compared categories.id (uuid) to vendors."categoryId"
// (varchar) with no cast: "operator does not exist: uuid =
// character varying". Fixed with c.id::text (same cast admin/people
// already use). Real HTTP against $API_BASE on a fresh seed.
const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(60000);

describe('team09-r1 — product price comparison (mobiles/fashion/…)', () => {
  it('compare returns seeded same-name products cheapest-first, never 500', async () => {
    const res = await fetch(
      BASE +
        '/products/compare?nameAr=' +
        encodeURIComponent('سماعات بلوتوث لاسلكية'),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThanOrEqual(2);
    const prices = body.map((r: any) => Number(r.price));
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    for (const row of body) {
      expect(row.productId).toBeTruthy();
      expect(row.vendorId).toBeTruthy();
      expect(row.vendorName).toBeTruthy();
    }
  });

  it('compare with no match is 200 [] and empty name is 400, not 500', async () => {
    const none = await fetch(
      BASE +
        '/products/compare?nameAr=' +
        encodeURIComponent('منتج-غير-موجود-أبدًا-ت09'),
    );
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual([]);
    const empty = await fetch(BASE + '/products/compare');
    expect(empty.status).toBe(400);
  });
});
