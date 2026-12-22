// F32 DISCOVERY — favorites + nearest-first + back-in-stock notify-me
// e2e spec (real HTTP, same pattern as reviews.e2e-spec.ts). The local
// API must be running first (fresh local DB, SEED=true).
// Covers:
//   1. favorites: pin/unpin vendor + product (idempotent), GET
//      /favorites («مفضلتي»), isFavorite flags, favoritesFirst
//      ordering on /vendors and /products, 401/404 guards.
//   2. nearest-first: GPS sort (distanceKm ascending, no-coords
//      last, never invented), invalid lat/lng 400s, and the no-GPS
//      zone fallback (same zone first, inMyZone flags).
//   3. back-in-stock: watch only while out of stock, one notification
//      per restock event (a second restock without a new stockout is
//      silent), a new sell-out re-arms the watch, unwatch, 401 guard.
//      Push is NOT configured in this env (no VAPID keys) — the
//      restock must still succeed and still write the in-app row.
// Contended-VM note (2026-12-08): two bcrypt logins + several
// sequential requests in beforeAll exceed the 60 s hook budget when
// the VM is loaded, so the hook gets 180 s and every test 120 s
// (same precedent as app.e2e-spec.ts / finish-notifs.e2e-spec.ts).
import { lettersOnlyName } from './letters-name';

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  already: boolean;
  area: string;
  code: string;
  data: ApiBody;
  distanceKm: number | null;
  id: string;
  inMyZone: boolean;
  isFavorite: boolean;
  lat: number;
  length: number;
  lng: number;
  nameAr: string;
  pinned: boolean;
  productId: string;
  products: ApiBody[];
  removed: boolean;
  status: string;
  stock: number;
  token: string;
  type: string;
  vendors: ApiBody[];
  watching: boolean;
}
jest.setTimeout(120000);
const BASE = process.env.API_BASE || 'http://localhost:3000';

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
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

async function login(phone: string, pw: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
async function freshCustomer(tag: string) {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: lettersOnlyName(`F32 discovery ${tag} user`),
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, token: v.body.token };
}

// Diarb Negm city centre (the frontend's map centre).
const CITY = { lat: 30.751545, lng: 31.457491 };

describe('F32 discovery (favorites + nearest-first + back-in-stock)', () => {
  let admin: string;
  let restId: string;
  let farVendorId: string;
  let prodId: string;
  let prodInStockId: string;
  let zoneArea: string; // an area that maps to a non-city zone (e.g. 'بهنيا')

  beforeAll(async () => {
    const ownerPassword = process.env.OWNER_PASSWORD;
    if (!ownerPassword)
      throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
    admin = await login('01000000000', ownerPassword);
    await login('01000000001', seedPassword());
    // Flake root (2026-12-22, 1/4 passed once then PASS x3): the
    // fixtures MUST be picked from the PUBLIC (guest) vendor list,
    // because every assertion below reads guest/customer lists.
    // Picking others[0] from the ADMIN list was the bug: the admin
    // list also carries owner-hidden vendors (the news section is
    // seeded inactive/hidden, so its approved vendors are visible
    // to admin but gated out of every public list), and the list
    // order (createdAt DESC, id DESC over seed rows created in one
    // transaction) makes others[0] effectively random per fresh
    // DB — whenever it landed on a news vendor, that vendor was
    // absent from the customer/guest lists and 3 of 4 tests failed
    // (isFavorite of undefined, farIdx -1, favoritesFirst head).
    // The public list is exactly the surface under test, so a
    // fixture chosen from it can never be gated out underneath us.
    const { status: vs, body: vendors } = await req('GET', '/vendors');
    expect(vs).toBe(200);
    const rest = (vendors as unknown as ApiBody[]).find((v) =>
      String(v.nameAr).includes('الشيف'),
    )!;
    expect(rest).toBeTruthy();
    restId = rest.id;
    // A second publicly-visible approved vendor for the far point.
    const others = (vendors as unknown as ApiBody[]).filter(
      (v) => v.id !== restId && v.status === 'approved',
    );
    expect(others.length).toBeGreaterThan(0);
    farVendorId = others[0].id;
    // Zone-fallback areas: one far-village area + one city area, both
    // present in the seed (searched dynamically, never hardcoded ids).
    const farAreaVendor = (vendors as unknown as ApiBody[]).find((v) =>
      String(v.area || '').includes('بهنيا'),
    )!;
    expect(farAreaVendor).toBeTruthy();
    zoneArea = farAreaVendor.area;
    // Pin real coordinates on the two test vendors (admin profile edit).
    const { status: p1 } = await req('PATCH', `/vendors/${restId}`, admin, {
      lat: 30.752,
      lng: 31.458,
    });
    expect(p1).toBe(200);
    const { status: p2 } = await req(
      'PATCH',
      `/vendors/${farVendorId}`,
      admin,
      { lat: 30.85, lng: 31.55 },
    );
    expect(p2).toBe(200);
    const { status: ps, body: prods } = await req(
      'GET',
      `/vendors/${restId}/products`,
      admin,
    );
    expect(ps).toBe(200);
    const stocked = (prods as unknown as ApiBody[]).filter(
      (p) => Number(p.stock) > 0,
    );
    expect(stocked.length).toBeGreaterThanOrEqual(2);
    prodId = stocked[0].id;
    prodInStockId = stocked[1].id;
  }, 180000); // bcrypt logins + sequential setup; 60 s trips on a loaded VM

  test('favorites: pin/unpin vendor + product, my-favorites list, favorites-first order', async () => {
    const a = await freshCustomer('Fav');
    // 401 without a token; 404 for an unknown target.
    expect(
      (
        await req('POST', '/favorites', undefined, {
          targetType: 'vendor',
          targetId: restId,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await req('POST', '/favorites', a.token, {
          targetType: 'vendor',
          targetId: '00000000-0000-0000-0000-000000000000',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await req('POST', '/favorites', a.token, {
          targetType: 'order',
          targetId: restId,
        })
      ).status,
    ).toBe(400);

    // Pin the vendor + the product (idempotent second pin).
    const { status: s1, body: b1 } = await req('POST', '/favorites', a.token, {
      targetType: 'vendor',
      targetId: restId,
    });
    expect([200, 201]).toContain(s1);
    expect(b1.pinned).toBe(true);
    expect(b1.already).toBe(false);
    const { status: s2, body: b2 } = await req('POST', '/favorites', a.token, {
      targetType: 'vendor',
      targetId: restId,
    });
    expect([200, 201]).toContain(s2);
    expect(b2.already).toBe(true);
    const { status: s3, body: b3 } = await req('POST', '/favorites', a.token, {
      targetType: 'product',
      targetId: prodId,
    });
    expect([200, 201]).toContain(s3);
    expect(b3.pinned).toBe(true);

    // «مفضلتي» lists both, and the vendor list carries isFavorite.
    const { status: gs, body: mine } = await req('GET', '/favorites', a.token);
    expect(gs).toBe(200);
    expect(mine.vendors.map((v: ApiBody) => v.id)).toContain(restId);
    expect(mine.products.map((p: ApiBody) => p.id)).toContain(prodId);
    const { status: vs, body: vendors } = await req('GET', '/vendors', a.token);
    expect(vs).toBe(200);
    const pinnedRow = (vendors as unknown as ApiBody[]).find(
      (v) => v.id === restId,
    )!;
    expect(pinnedRow.isFavorite).toBe(true);
    expect(
      (vendors as unknown as ApiBody[]).find((v) => v.id === farVendorId)!
        .isFavorite,
    ).toBe(false);
    // Guests get no star state (false, never an error).
    const { status: gvs, body: guestVendors } = await req('GET', '/vendors');
    expect(gvs).toBe(200);
    expect(
      (guestVendors as unknown as ApiBody[]).find((v) => v.id === restId)!
        .isFavorite,
    ).toBe(false);

    // favoritesFirst: the pinned vendor/product sort first.
    const { status: fs, body: favFirst } = await req(
      'GET',
      '/vendors?favoritesFirst=1',
      a.token,
    );
    expect(fs).toBe(200);
    expect((favFirst as unknown as ApiBody[])[0].id).toBe(restId);
    const { status: fps, body: favProds } = await req(
      'GET',
      `/products?vendorId=${restId}&favoritesFirst=1`,
      a.token,
    );
    expect(fps).toBe(200);
    expect((favProds as unknown as ApiBody[])[0].id).toBe(prodId);
    expect((favProds as unknown as ApiBody[])[0].isFavorite).toBe(true);

    // Unpin: removed, gone from the list, flag cleared (idempotent).
    const { status: d1, body: db1 } = await req(
      'DELETE',
      `/favorites/vendor/${restId}`,
      a.token,
    );
    expect(d1).toBe(200);
    expect(db1.removed).toBe(true);
    const { status: d2, body: db2 } = await req(
      'DELETE',
      `/favorites/vendor/${restId}`,
      a.token,
    );
    expect(d2).toBe(200);
    expect(db2.removed).toBe(false);
    const { status: d3, body: db3 } = await req(
      'DELETE',
      `/favorites/product/${prodId}`,
      a.token,
    );
    expect(d3).toBe(200);
    expect(db3.removed).toBe(true);
    const { body: mine2 } = await req('GET', '/favorites', a.token);
    expect(mine2.vendors).toEqual([]);
    expect(mine2.products).toEqual([]);
  });

  test('nearest-first (GPS): nearer vendor first, distanceKm ascending, no-coords last', async () => {
    const { status, body: vendors } = await req(
      'GET',
      `/vendors?sort=nearest&lat=${CITY.lat}&lng=${CITY.lng}`,
    );
    expect(status).toBe(200);
    const rows = vendors as unknown as ApiBody[];
    const nearIdx = rows.findIndex((v) => v.id === restId);
    const farIdx = rows.findIndex((v) => v.id === farVendorId);
    expect(nearIdx).toBeGreaterThanOrEqual(0);
    expect(farIdx).toBeGreaterThanOrEqual(0);
    expect(nearIdx).toBeLessThan(farIdx);
    const nearRow = rows[nearIdx];
    const farRow = rows[farIdx];
    expect(nearRow.distanceKm).toBeLessThan(0.5);
    expect(farRow.distanceKm).toBeGreaterThan(10);
    // Distances ascend among vendors that have coordinates...
    const withCoords = rows.filter((v) => v.distanceKm !== null);
    expect(withCoords.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < withCoords.length; i++) {
      expect(withCoords[i].distanceKm).toBeGreaterThanOrEqual(
        withCoords[i - 1].distanceKm!,
      );
    }
    // ...and every coordinate-less vendor sorts after them, with null.
    const firstNull = rows.findIndex((v) => v.distanceKm === null);
    expect(firstNull).toBeGreaterThanOrEqual(0);
    expect(rows.slice(firstNull).every((v) => v.distanceKm === null)).toBe(
      true,
    );
    // Invalid GPS input is an honest 400, never a silent default order.
    expect(
      (await req('GET', '/vendors?sort=nearest&lat=abc&lng=31')).status,
    ).toBe(400);
    expect((await req('GET', '/vendors?sort=nearest&lat=30.75')).status).toBe(
      400,
    );
    expect(
      (await req('GET', '/vendors?sort=nearest&lat=200&lng=31')).status,
    ).toBe(400);
  });

  test('nearest-first (zone fallback): same zone first when GPS is unavailable', async () => {
    const { status, body: vendors } = await req(
      'GET',
      `/vendors?sort=nearest&area=${encodeURIComponent(zoneArea)}`,
    );
    expect(status).toBe(200);
    const rows = vendors as unknown as ApiBody[];
    const firstZone = rows.findIndex((v) =>
      String(v.area || '').includes('بهنيا'),
    );
    const firstCity = rows.findIndex((v) =>
      String(v.area || '').includes('وسط البلد'),
    );
    expect(firstZone).toBeGreaterThanOrEqual(0);
    expect(firstCity).toBeGreaterThanOrEqual(0);
    expect(firstZone).toBeLessThan(firstCity);
    expect(rows[firstZone].inMyZone).toBe(true);
    expect(rows[firstCity].inMyZone).toBe(false);
    // No GPS was shared, so no distance is claimed for anyone.
    expect(rows.every((v) => v.distanceKm === null)).toBe(true);
    // The zone fallback composes with favorites-first: pin + zone sort.
    const a = await freshCustomer('ZoneFav');
    await req('POST', '/favorites', a.token, {
      targetType: 'vendor',
      targetId: farVendorId,
    });
    const { status: fs, body: favZone } = await req(
      'GET',
      `/vendors?sort=nearest&area=${encodeURIComponent(zoneArea)}&favoritesFirst=1`,
      a.token,
    );
    expect(fs).toBe(200);
    expect((favZone as unknown as ApiBody[])[0].id).toBe(farVendorId);
    await req('DELETE', `/favorites/vendor/${farVendorId}`, a.token);
  });

  test('back-in-stock: one notification per restock event, re-armed by a new sell-out', async () => {
    const a = await freshCustomer('Stock');
    const countNotifs = async () => {
      const { status, body } = await req(
        'GET',
        '/notifications?limit=100',
        a.token,
      );
      expect(status).toBe(200);
      return (body as unknown as ApiBody[]).filter(
        (n) => n.type === 'back_in_stock' && n.data?.productId === prodId,
      ).length;
    };
    // 401 without a token.
    expect(
      (await req('POST', `/products/${prodId}/notify-me`, undefined)).status,
    ).toBe(401);
    // Watching an in-stock product is a 400.
    expect(
      (await req('POST', `/products/${prodInStockId}/notify-me`, a.token))
        .status,
    ).toBe(400);
    // Sell out the product (admin restock path), then watch it.
    const { status: z0 } = await req('PATCH', `/products/${prodId}`, admin, {
      stock: 0,
    });
    expect(z0).toBe(200);
    const { status: w1, body: wb1 } = await req(
      'POST',
      `/products/${prodId}/notify-me`,
      a.token,
    );
    expect([200, 201]).toContain(w1);
    expect(wb1.watching).toBe(true);
    expect(wb1.already).toBe(false);
    const { status: w2, body: wb2 } = await req(
      'POST',
      `/products/${prodId}/notify-me`,
      a.token,
    );
    expect([200, 201]).toContain(w2);
    expect(wb2.already).toBe(true);
    const { status: ws, body: wsb } = await req(
      'GET',
      `/products/${prodId}/notify-me`,
      a.token,
    );
    expect(ws).toBe(200);
    expect(wsb.watching).toBe(true);
    expect(await countNotifs()).toBe(0);

    // First restock (0 -> 5): exactly one notification (push is not
    // configured here — the PATCH must still succeed).
    const { status: r1 } = await req('PATCH', `/products/${prodId}`, admin, {
      stock: 5,
    });
    expect(r1).toBe(200);
    expect(await countNotifs()).toBe(1);
    // Second restock (5 -> 10) with no new out-of-stock period: silence.
    const { status: r2 } = await req('PATCH', `/products/${prodId}`, admin, {
      stock: 10,
    });
    expect(r2).toBe(200);
    expect(await countNotifs()).toBe(1);
    // A new sell-out (10 -> 0) + restock (0 -> 3) INSIDE the
    // 10-minute anti-toggle cooldown (stock-watch P2-6): toggling
    // out->in repeatedly must not re-notify every cycle, so the
    // count stays 1 and the watcher is re-armed to this event.
    // (A second notification is due only for a stockout event
    // starting >=10min after the notified one.)
    const { status: z1 } = await req('PATCH', `/products/${prodId}`, admin, {
      stock: 0,
    });
    expect(z1).toBe(200);
    expect(await countNotifs()).toBe(1);
    const { status: r3 } = await req('PATCH', `/products/${prodId}`, admin, {
      stock: 3,
    });
    expect(r3).toBe(200);
    expect(await countNotifs()).toBe(1);

    // Unwatch: the bell state clears (idempotent).
    const { status: u1, body: ub1 } = await req(
      'DELETE',
      `/products/${prodId}/notify-me`,
      a.token,
    );
    expect(u1).toBe(200);
    expect(ub1.removed).toBe(true);
    const { status: u2, body: ub2 } = await req(
      'DELETE',
      `/products/${prodId}/notify-me`,
      a.token,
    );
    expect(u2).toBe(200);
    expect(ub2.removed).toBe(false);
    const { body: wsb2 } = await req(
      'GET',
      `/products/${prodId}/notify-me`,
      a.token,
    );
    expect(wsb2.watching).toBe(false);
    // Leave the product in stock for later suites.
    await req('PATCH', `/products/${prodId}`, admin, { stock: 5 });
  });
});
