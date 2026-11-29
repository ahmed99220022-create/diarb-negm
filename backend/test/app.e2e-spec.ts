// Diarb Negm backend e2e smoke spec (jest).
//
// Tests the REAL built API over HTTP (http://localhost:3000 by
// default, or $API_BASE) — the same surface the published app talks
// to. The local API must be running first (bash run-local-e2e.sh
// starts it, exactly like test-e2e.py requires).
//
// Why HTTP and not an in-process AppModule boot: the old spec booted
// the app in-process, but @nestjs/typeorm v11 ships ESM-only and
// jest 30 + ts-jest (CJS) cannot load it — the suite failed at the
// import before running a single test. Booting in-process adds no
// coverage here: the deep e2e suite is test-e2e.py (200+ real-HTTP
// checks); this spec is the fast public-surface smoke test.
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string) {
  const res = await fetch(BASE + path);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function req(method: string, path: string, token?: string, payload?: unknown) {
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

// Fix round 11 — owner login for the admin-only steps below. Local dev
// uses the documented seed fallback when OWNER_PASSWORD is unset.
async function ownerToken(): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: process.env.OWNER_PASSWORD || 'admin123',
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}

let phoneSeq = 0;
async function freshCustomer() {
  // Unique 11-digit phone per run (ms clock + sequence, no collisions
  // across re-runs on the same DB).
  const phone = `010${String(Date.now()).slice(-8)}${phoneSeq++}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone, password: 'TestPass2026!', fullName: 'R11 test user',
  });
  expect(status).toBe(201);
  expect(body.token).toBeTruthy();
  expect(body.id).toBeTruthy();
  return { id: body.id as string, token: body.token as string };
}

async function seededServiceProduct() {
  // Mirror test-e2e.py R8: vendor «أبو يوسف — كهرباء وصيانة» + its
  // product «محمود السباك». Fix round 12: that product's kind is
  // 'service' in the seed (and healed on the live DB by the boot
  // backfill) — match by vendor + name, not by kind.
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('أبو يوسف'));
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const prod = (prods.body as any[]).find((p) => p.nameAr === 'محمود السباك');
  expect(prod).toBeTruthy();
  return { vendorId: vendor.id as string, productId: prod.id as string };
}

function tomorrow(): string {
  return new Date(Date.now() + 86400000).toISOString().slice(0, 10);
}

async function createServiceBooking(token: string, vendorId: string, productId: string) {
  const { status, body } = await req('POST', '/bookings/service', token, {
    vendorId, productId, date: tomorrow(), timeSlot: 'morning',
    paymentMethod: 'vodafone_cash', notes: 'R11 regression probe',
  });
  expect(status).toBe(201);
  expect(body.id).toBeTruthy();
  return body.id as string;
}

describe('Diarb Negm API (e2e smoke)', () => {
  it('API is up (start it with: bash run-local-e2e.sh)', async () => {
    const { status, body } = await get('/health');
    expect(status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.db).toBe('postgresql');
  });

  it('GET / -> API info (not Hello World)', async () => {
    const { status, body } = await get('/');
    expect(status).toBe(200);
    expect(body.app).toMatch(/Diarb Negm/);
    expect(body.health).toBe('/health');
  });

  it('GET /categories -> public catalog list', async () => {
    const { status, body } = await get('/categories');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThan(0);
  });

  it('GET /ads/active -> public active ads list', async () => {
    const { status, body } = await get('/ads/active');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
  });

  it('GET /products -> every product carries kind service|product', async () => {
    const { status, body } = await get('/products');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThan(0);
    for (const p of body) expect(['service', 'product']).toContain(p.kind);
    const maint = body.filter((p: any) => p.nameAr?.startsWith('صيانة سيارات'));
    expect(maint.length).toBe(4);
    for (const p of maint) expect(p.kind).toBe('service');
  });

  it('GET /delivery-fees -> fixed per-place fees', async () => {
    const { status, body } = await get('/delivery-fees');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBeGreaterThan(0);
  });
});

// Fix round 11 — GET /public-settings (public by design) + the two
// booking-delete regressions behind the round-10 re-check. Runs in
// declaration order: (a) reads the fresh-DB default first, (b) flips
// the key and restores false at the end so a re-run on the same DB
// still starts from false.
describe('Round 11 — GET /public-settings + booking delete regressions', () => {
  it('(a) GET /public-settings with no token -> 200, {newsVisible:false} by default', async () => {
    const { status, body } = await get('/public-settings');
    expect(status).toBe(200);
    expect(body).toEqual({ newsVisible: false });
  });

  it('(b) owner sets news_visible=true -> public read true; set back to false -> public read false', async () => {
    const admin = await ownerToken();
    const set1 = await req('POST', '/admin/config', admin, {
      key: 'news_visible', value: { visible: true },
    });
    expect(set1.status).toBe(201);
    expect((await get('/public-settings')).body).toEqual({ newsVisible: true });
    const set2 = await req('POST', '/admin/config', admin, {
      key: 'news_visible', value: { visible: false },
    });
    expect(set2.status).toBe(201);
    expect((await get('/public-settings')).body).toEqual({ newsVisible: false });
  });

  it('(c) deleteUser cascade covers service bookings', async () => {
    const admin = await ownerToken();
    const { vendorId, productId } = await seededServiceProduct();
    const user = await freshCustomer();
    const bookingId = await createServiceBooking(user.token, vendorId, productId);
    const del = await req('DELETE', `/admin/users/${user.id}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    const { status, body } = await req('GET', '/bookings', admin);
    expect(status).toBe(200);
    expect((body as any[]).some((b) => b.id === bookingId)).toBe(false);
  });

  it('(d) owner DELETE /bookings/:id works for a service booking', async () => {
    const admin = await ownerToken();
    const { vendorId, productId } = await seededServiceProduct();
    const user = await freshCustomer();
    const bookingId = await createServiceBooking(user.token, vendorId, productId);
    const del = await req('DELETE', `/bookings/${bookingId}`, admin);
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    const list = await req('GET', '/bookings', admin);
    expect(list.status).toBe(200);
    expect((list.body as any[]).some((b) => b.id === bookingId)).toBe(false);
    const gone = await req('GET', `/bookings/${bookingId}`, admin);
    expect(gone.status).toBe(404);
    // Tidy up the probe account (the booking is already gone).
    const delUser = await req('DELETE', `/admin/users/${user.id}`, admin);
    expect(delUser.status).toBe(200);
  });
});

// Fix round 12 — FLAG 8: the seeded plumber «محمود السباك» was
// stored with kind 'product', so the frontend's kind-only service
// filter hid him from the home-services section. The seed now marks
// all 21 home-service providers kind 'service' (same as the 4 car-
// maintenance services since round 10), and the boot heal in
// healRound8Catalog backfills the live rows from the seed list.
// These tests assert the seeded catalog as the frontend sees it:
// every product of both home-service vendors is a service, the
// plumber specifically, and the total service count (21 home +
// 4 car-maintenance = 25) — so a future seed row that forgets kind
// fails here instead of silently vanishing from the section.
describe('Round 12 — home-service products are kind service (FLAG 8)', () => {
  async function homeServiceVendorProducts(vendorNamePart: string) {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const vendor = (vendors.body as any[]).find((v) =>
      (v.nameAr as string).includes(vendorNamePart),
    );
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    expect(prods.status).toBe(200);
    return prods.body as any[];
  }

  it('(a) «محمود السباك» has kind service', async () => {
    const prods = await homeServiceVendorProducts('أبو يوسف');
    const plumber = prods.find((p) => p.nameAr === 'محمود السباك');
    expect(plumber).toBeTruthy();
    expect(plumber.kind).toBe('service');
    expect(Number(plumber.price)).toBe(200);
  });

  it('(b) all 21 home-service providers are kind service (9 + 12)', async () => {
    const hsv1 = await homeServiceVendorProducts('أبو يوسف');
    expect(hsv1.length).toBe(9);
    for (const p of hsv1) expect(p.kind).toBe('service');
    const hsv2 = await homeServiceVendorProducts('اللمسة للنظافة');
    expect(hsv2.length).toBe(12);
    for (const p of hsv2) expect(p.kind).toBe('service');
  });

  it('(c) total service-kind products is 25 (21 home + 4 car maintenance)', async () => {
    const { status, body } = await get('/products');
    expect(status).toBe(200);
    const services = (body as any[]).filter((p) => p.kind === 'service');
    expect(services.length).toBe(25);
    const maint = services.filter((p: any) => p.nameAr?.startsWith('صيانة سيارات'));
    expect(maint.length).toBe(4);
  });
});

// Fix round 14 (B4 — notes 22, 23, 25, 26, 12, 36): hall pricing
// matrix, viewing hours/requests, and the ONE merged ads section.
// These tests are deliberately order-independent: they pass whether
// test-e2e.py ran first on the same DB (matrix + viewing hours set)
// or not (defaults) — they assert the shape and the rules (Thursday
// premium applied, «الكل» first, 20+ types), never a value only one
// order produces.
describe('Round 14 — halls/ads (B4)', () => {
  function nextWeekday(from: Date, wd: number): Date {
    const d = new Date(from);
    while (d.getUTCDay() !== wd) d.setUTCDate(d.getUTCDate() + 1);
    return d;
  }
  async function hallResource() {
    const { status, body } = await get('/resources?type=hall');
    expect(status).toBe(200);
    const hall = (body as any[])[0];
    expect(hall).toBeTruthy();
    return hall;
  }

  it('(a) GET /ads/types is public: 20+ general types', async () => {
    const { status, body } = await get('/ads/types');
    expect(status).toBe(200);
    expect((body as any).count).toBeGreaterThanOrEqual(20);
    for (const t of ['بيع', 'شراء', 'إيجار', 'حيوانات', 'مفقودات', 'عقارات']) {
      expect((body as any).types).toContain(t);
    }
  });

  it('(b) GET /ads/areas is public: «الكل» first, then city + villages', async () => {
    const { status, body } = await get('/ads/areas');
    expect(status).toBe(200);
    const areas = (body as any).areas as string[];
    expect(areas[0]).toBe('الكل');
    for (const a of ['ديرب نجم', 'بهنيا', 'المناحريت', 'طحا المرج', 'العصايد', 'صفط زريق', 'كفر الجنيدي']) {
      expect(areas).toContain(a);
    }
  });

  it('(c) GET /ads/unified is public: one merged section', async () => {
    const { status, body } = await get('/ads/unified');
    expect(status).toBe(200);
    expect((body as any).section).toBe('unified');
    expect((body as any).sectionNameAr).toBe('إعلانات أهالي ديرب');
    expect(Array.isArray((body as any).ads)).toBe(true);
  });

  it('(d) hall price quote: Thursday costs more (premium applied)', async () => {
    const hall = await hallResource();
    const dec1 = new Date();
    dec1.setUTCFullYear(dec1.getUTCMonth() < 11 ? dec1.getUTCFullYear() : dec1.getUTCFullYear() + 1, 11, 1);
    const thu = nextWeekday(dec1, 4); // Thursday (JS: 4)
    const date = thu.toISOString().slice(0, 10);
    const { status, body } = await get(`/resources/${hall.id}/hall-price?date=${date}&timeOfDay=night`);
    expect(status).toBe(200);
    expect((body as any).season).toBe('winter');
    expect((body as any).isThursday).toBe(true);
    expect(Number((body as any).thursdayPremiumPercent)).toBeGreaterThan(0);
    expect(Number((body as any).price)).toBe(
      Math.round(Number((body as any).basePrice) * (1 + Number((body as any).thursdayPremiumPercent) / 100)),
    );
    expect(Number((body as any).price)).toBeGreaterThan(Number((body as any).basePrice));
    const noDate = await get(`/resources/${hall.id}/hall-price?timeOfDay=night`);
    expect(noDate.status).toBe(400);
  });

  it('(e) viewing hours read is public and shaped', async () => {
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const hallVendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('ليالينا'));
    expect(hallVendor).toBeTruthy();
    const { status, body } = await get(`/vendors/${hallVendor.id}/viewing-hours`);
    expect(status).toBe(200);
    expect((body as any).vendorId).toBe(hallVendor.id);
    // Unset (defaults) or set by the E2E run (Fri+Sat 10:00-18:00) — both are valid states.
    if ((body as any).set === false) {
      expect((body as any).fromTime).toBeNull();
    } else {
      expect((body as any).fromTime).toBe('10:00');
      expect((body as any).days).toEqual(expect.arrayContaining([5, 6]));
    }
  });
});
