// Finish-32 edge-cases — duplicate submits, huge lists, 429 Retry-After.
// E2E over HTTP, same harness as revenue-followup-1.e2e-spec.ts: fresh
// vendors + real orders, so the R45 day-8 seed-vendor suspension can
// never false-positive these tests.
//
// Covered here:
//  F32-1  POST /orders replayed with the same deliveryGroupId returns
//         the ORIGINAL order (no duplicate) — the server half of the
//         double-click / double-tap fix (the frontend half is the
//         dnSubmitLock guard + one group id per checkout modal).
//  F32-2  GET /orders + GET /bookings honour ?limit= / ?offset= and
//         cap at 200 rows by default (huge-list bound; the admin tab
//         renders at most 100 cards).
//  F32-3  the /auth flood guard answers 429 with a Retry-After header
//         (the frontend maps 429 to an Arabic "try again in a minute"
//         message). Runs LAST in this file: it burns the per-IP budget
//         for 60 s, so no auth call may follow it in this file, and the
//         harness's 65 s gap between specs must be kept.
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  all: string;
  body: string;
  code: string;
  e2e: string;
  id: string;
  not: string;
  orderNumber: string;
  phone: string;
  slug: string;
  status: string;
  token: string;
  ts: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body, headers: res.headers };
}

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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body, headers: res.headers };
}

async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let phoneSeq = 0;
async function freshUser() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'F ثلاثة اثنان edge test user عام',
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
  return { id: body.id, phone, token: v.body.token };
}

async function login(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: 'TestPass2026!',
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}

let nameSeq = 0;
const uniqName = (base: string) => `${base} F32 ${Date.now()}-${nameSeq++}`;

describe('Finish-32 edge-cases — duplicate orders, list caps, 429 header', () => {
  let admin: string;
  let restCat: ApiRow;
  let customer: { token: string };
  let vendorId: string;
  let productId: string;
  let vendorOwnerToken: string;

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    restCat = (cats.body as unknown as ApiRow[]).find(
      (c) => c.slug === 'restaurants',
    ) as ApiRow;
    expect(restCat).toBeTruthy();
    customer = await freshUser();
    // Fresh vendor (never suspended — unlike the seed vendors on day 8+).
    const owner = await freshUser();
    const { status, body } = await req('POST', '/vendors', owner.token, {
      nameAr: uniqName('مطعم اختبار الحافة'),
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('pending');
    vendorId = body.id;
    const appr = await req('POST', `/vendors/${vendorId}/approve`, admin, {
      ownerId: owner.id,
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(appr.status);
    vendorOwnerToken = await login(owner.phone);
    await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/agree-terms`,
      vendorOwnerToken,
      {},
    );
    const prod = await req(
      'POST',
      `/vendors/${vendorId}/products`,
      vendorOwnerToken,
      {
        description: 'وصف منتج اختبار',
        nameAr: uniqName('منتج اختبار'),
        categoryId: restCat.id,
        price: 100,
        stock: 100000,
      },
    );
    expect([200, 201]).toContain(prod.status);
    productId = prod.body.id;
  });

  async function postOrder(groupId?: string) {
    return req('POST', '/orders', customer.token, {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
      ...(groupId ? { deliveryGroupId: groupId } : {}),
    });
  }

  async function ownerOrderCount(): Promise<number> {
    const list = await get('/orders?limit=500', admin);
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    return (list.body as unknown as ApiRow[]).length;
  }

  it('F32-1: replaying POST /orders with the same deliveryGroupId returns the original order, no duplicate', async () => {
    const groupId = `dg-f32-${Date.now()}-${nameSeq++}`;
    const before = await ownerOrderCount();
    const first = await postOrder(groupId);
    expect([200, 201]).toContain(first.status);
    expect(first.body.id).toBeTruthy();
    const firstNo = first.body.orderNumber;
    // The double-click / double-tap / retried POST: same group id again.
    const replay = await postOrder(groupId);
    expect([200, 201]).toContain(replay.status);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.orderNumber).toBe(firstNo);
    const after = await ownerOrderCount();
    expect(after).toBe(before + 1);
  });

  it('F32-1: a different deliveryGroupId is a genuinely new order', async () => {
    const before = await ownerOrderCount();
    const a = await postOrder(`dg-f32-${Date.now()}-a${nameSeq++}`);
    const b = await postOrder(`dg-f32-${Date.now()}-b${nameSeq++}`);
    expect([200, 201]).toContain(a.status);
    expect([200, 201]).toContain(b.status);
    expect(a.body.id).not.toBe(b.body.id);
    expect(await ownerOrderCount()).toBe(before + 2);
  });

  it('F32-1: after cancelling, the same deliveryGroupId may create a fresh order', async () => {
    const groupId = `dg-f32-${Date.now()}-c${nameSeq++}`;
    const first = await postOrder(groupId);
    expect([200, 201]).toContain(first.status);
    const cancel = await req(
      'POST',
      `/orders/${first.body.id}/cancel`,
      customer.token,
      { reason: 'F32 re-order probe' },
    );
    expect([200, 201]).toContain(cancel.status);
    const before = await ownerOrderCount();
    const again = await postOrder(groupId);
    expect([200, 201]).toContain(again.status);
    expect(again.body.id).not.toBe(first.body.id);
    expect(await ownerOrderCount()).toBe(before + 1);
  });

  it('F32-2: GET /orders honours ?limit= and ?offset=, default cap 200', async () => {
    const one = await get('/orders?limit=1', admin);
    expect(one.status).toBe(200);
    expect(Array.isArray(one.body)).toBe(true);
    expect((one.body as unknown as ApiRow[]).length).toBe(1);
    const firstId = (one.body as unknown as ApiRow[])[0].id;
    const second = await get('/orders?limit=1&offset=1', admin);
    expect(second.status).toBe(200);
    expect((second.body as unknown as ApiRow[]).length).toBe(1);
    expect((second.body as unknown as ApiRow[])[0].id).not.toBe(firstId);
    const all = await get('/orders', admin);
    expect(all.status).toBe(200);
    expect((all.body as unknown as ApiRow[]).length).toBeLessThanOrEqual(200);
    const capped = await get('/orders?limit=9999', admin);
    expect(capped.status).toBe(200);
    expect((capped.body as unknown as ApiRow[]).length).toBeLessThanOrEqual(
      500,
    );
  });

  it('F32-2: GET /bookings honours ?limit=', async () => {
    const one = await get('/bookings?limit=1', admin);
    expect(one.status).toBe(200);
    expect(Array.isArray(one.body)).toBe(true);
    expect((one.body as unknown as ApiRow[]).length).toBeLessThanOrEqual(1);
    const all = await get('/bookings', admin);
    expect(all.status).toBe(200);
    expect((all.body as unknown as ApiRow[]).length).toBeLessThanOrEqual(200);
  });

  it('F32-3 (LAST): the /auth flood guard answers 429 with Retry-After: 60', async () => {
    // 301 distinct-phone login attempts: the per-identifier lockout
    // (5 failures / identifier) never trips, the per-IP flood guard
    // (300 / min) does — the 301st+ attempt must be 429 + Retry-After.
    // Fired in batches of 10: sequential attempts take >60 s under
    // load (bcrypt per attempt); the guard counts per IP either way.
    let saw429 = false;
    let retryAfter: string | null = null;
    const phones = Array.from(
      { length: 310 },
      (_, i) => `015${String(90000000 + i)}`,
    );
    outer: for (let b = 0; b < phones.length; b += 10) {
      const batch = phones.slice(b, b + 10);
      const results = await Promise.all(
        batch.map(async (phone) => {
          const res = await fetch(BASE + '/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone, password: 'WrongPass2026!' }),
          });
          await res.text().catch(() => '');
          return res;
        }),
      );
      for (const res of results) {
        if (res.status === 429) {
          saw429 = true;
          retryAfter = res.headers.get('retry-after');
          break outer;
        }
      }
    }
    expect(saw429).toBe(true);
    expect(retryAfter).toBe('60');
  }, 180000);
});
