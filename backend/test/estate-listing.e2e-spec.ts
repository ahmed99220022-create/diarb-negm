// Estate listings publish FREE (Ahmed 2026-12-09 «شيلها من الكود»):
// the per-ad real-estate publishing fee (AppConfig `estate_listing_fee`,
// estateListingFee(), the receipt flow, the reviewAd fee gate and the
// /ads/estate-listing-fee* routes) was removed from the code entirely.
// An estate listing now publishes under the vendor's ordinary
// subscription/commission model: create with NO package payment and NO
// receipt -> owner approves -> public. The fee routes are gone (404).
// D-05 package fee (200) on NON-estate ads is untouched and is
// still enforced (negative control below). Viewing requests stay FREE.
//
// Runs against the live local API (like app.e2e-spec.ts): start it first
// (fresh local DB, SEED=true). Cleans up after itself: deletes the test
// listings.

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  code: string;
  fromTime: string | null;
  id: string;
  listingFee: number | null;
  message: string;
  nameAr: string;
  paidAmount: number | null;
  paymentStatus: string | null;
  price: number;
  slug: string;
  status: string;
  titleAr: string;
  token: string;
}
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
async function get(path: string, token?: string) {
  return req('GET', path, token);
}

async function login(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password,
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}
// Owner login: same env-first pattern as app.e2e-spec.ts (the R35
// seed has no password fallback — OWNER_PASSWORD is required).
async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  return login('01000000000', ownerPassword);
}

// R35 (D-40) — every non-owner seed account shares SEED_DEFAULT_PASSWORD
// (same env-first pattern as app.e2e-spec.ts; never a hardcoded literal).
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  // R35 D-01/D-69: register returns an activation code, NO token, and the
  // name must be 4 parts — verify the phone, then use the verify token
  // (same flow as app.e2e-spec.ts freshCustomer).
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'R ثلاثة خمسة estate test user',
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
  return { token: v.body.token };
}

// Next Friday at least 30 days out (UTC, matching the backend's
// weekdayOf which reads the date at UTC noon) — far from any other
// test's viewing slots.
function viewingFriday(): string {
  const d = new Date(Date.now() + 30 * 86400000);
  while (d.getUTCDay() !== 5) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

describe('Estate listings publish free — no per-ad fee (Ahmed 2026-12-09)', () => {
  // Defensive cleanup: if a test fails midway, its R35 ads must not
  // leak into the next run.
  afterAll(async () => {
    try {
      const admin = await ownerToken();
      const list = await get('/ads', admin);
      const mine = ((list.body as unknown as ApiBody[]) || []).filter(
        (a) => typeof a.titleAr === 'string' && a.titleAr.includes('R35'),
      );
      for (const a of mine) await req('DELETE', `/ads/${a.id}`, admin);
    } catch {
      /* best-effort only */
    }
  });

  it('estate listing publishes with NO per-ad fee under subscription/commission', async () => {
    const admin = await ownerToken();
    // Seeded estate vendor «مكتب النجم للعقارات» (b-est1), owned by the
    // seeded vendor user 01000000010.
    const poster = await login('01000000010', seedPassword());
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const estateCat = (cats.body as unknown as ApiBody[]).find(
      (c) => c.slug === 'real-estate',
    )!;
    expect(estateCat).toBeTruthy();
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const estateVendor = (vendors.body as unknown as ApiBody[]).find((v) =>
      v.nameAr.includes('مكتب النجم للعقارات'),
    )!;
    expect(estateVendor).toBeTruthy();
    const vendorId = estateVendor.id;
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر
    // البذري لم يدفع اشتراكًا بعد — المالك يسمح له بالنشر الأول
    // عشان الاختبار يختبر رسم النشر مش البوابة.
    const allow = await req(
      'POST',
      `/subscriptions/vendor/${vendorId}/grant-trial`,
      admin,
      { days: 365 },
    );
    expect([200, 201]).toContain(allow.status);
    const title = `شقة اختبار بلا رسم R35 ${Date.now()}`;

    // The estate listing: NO package payment, NO receipt — the DTO
    // still requires package + price (sent as weekly / 0); the server
    // prices estate at 0 with a 30-day duration and writes no ledger row.
    const { status, body: ad } = await req('POST', '/ads', poster, {
      vendorId,
      package: 'weekly',
      titleAr: title,
      price: 0,
      targetSectionId: estateCat.id,
      adType: 'شقة للبيع',
      kind: 'listing',
      itemPrice: 250000,
    });
    expect(status).toBe(201);
    expect(ad.price).toBe(0);
    expect(ad.paidAmount == null).toBe(true);
    expect('listingFee' in ad).toBe(false);
    expect(ad.paymentStatus).toBe('unpaid');
    expect(ad.status).toBe('pending');
    const adId = ad.id;

    // Owner approval works directly — no fee gate anymore — and the
    // listing goes public.
    const { status: revOk, body: approved } = await req(
      'POST',
      `/ads/${adId}/review`,
      admin,
      { status: 'approved' },
    );
    expect([200, 201]).toContain(revOk);
    expect(approved.status).toBe('approved');
    const activeAfter = await get('/ads/active');
    expect(activeAfter.status).toBe(200);
    expect(
      (activeAfter.body as unknown as ApiBody[]).some((a) => a.id === adId),
    ).toBe(true);

    // Cleanup: delete the test ad.
    const del = await req('DELETE', `/ads/${adId}`, admin);
    expect(del.status).toBe(200);
  });

  it('the estate fee routes are gone (404 — the public path now hits the authed :id route, so guests get 401, never a fee)', async () => {
    const admin = await ownerToken();
    const poster = await login('01000000010', seedPassword());
    // The literal path is gone: a guest hits GET /ads/:id's auth guard
    // (401 — no fee is disclosed publicly anymore); an authed caller
    // gets 404 (no ad with that id, no fee endpoint).
    const feeGuest = await get('/ads/estate-listing-fee');
    expect(feeGuest.status).toBe(401);
    const fee = await get('/ads/estate-listing-fee', poster);
    expect(fee.status).toBe(404);
    const payee = await get('/ads/estate-listing-fee/payee', poster);
    expect(payee.status).toBe(404);
    const payeeAdmin = await get('/ads/estate-listing-fee/payee', admin);
    expect(payeeAdmin.status).toBe(404);
    // The receipt flow is gone too: posting a receipt to any ad id 404s.
    const receipt = await req(
      'POST',
      '/ads/00000000-0000-0000-0000-000000000000/receipt',
      poster,
      {
        method: 'vodafone_cash',
        receiptNumber: `R35EST-GONE-${Date.now()}`,
        amount: 100,
      },
    );
    expect(receipt.status).toBe(404);
    const confirm = await req(
      'POST',
      '/ads/00000000-0000-0000-0000-000000000000/confirm-receipt',
      admin,
      {},
    );
    expect(confirm.status).toBe(404);
    const reject = await req(
      'POST',
      '/ads/00000000-0000-0000-0000-000000000000/reject-receipt',
      admin,
      { reason: 'x' },
    );
    expect(reject.status).toBe(404);
  });

  it('D-05 is untouched: a non-estate ad without payment is still rejected', async () => {
    const poster = await login('01000000010', seedPassword());
    const cats = await get('/categories');
    const classifiedCat = (cats.body as unknown as ApiBody[]).find(
      (c) => c.slug === 'classifieds',
    )!;
    expect(classifiedCat).toBeTruthy();
    // Resident posting (no vendorId — filed under the merged ads
    // activity), so the one-section gate does not fire first and the
    // D-05 payment gate is what rejects it.
    const { status, body } = await req('POST', '/ads', poster, {
      package: 'monthly',
      kind: 'listing',
      titleAr: `إعلان مبوب بلا دفع R35 ${Date.now()}`,
      price: 200,
      targetSectionId: classifiedCat.id,
      adType: 'بيع',
      itemPrice: 5000,
    });
    expect(status).toBe(400);
    expect(String(body.message || '')).toMatch(
      /200|receipt|إيصال|package price/i,
    );
  });

  it('viewing request stays FREE and working (no fee, no receipt)', async () => {
    const admin = await ownerToken();
    const poster = await login('01000000010', seedPassword());
    const customer = await freshCustomer();
    const vendors = await get('/vendors');
    const estateVendor = (vendors.body as unknown as ApiBody[]).find((v) =>
      v.nameAr.includes('مكتب النجم للعقارات'),
    )!;
    const vendorId = estateVendor.id;
    // Owner sets viewing hours Fri+Sat 10:00-18:00 (the state the R14
    // suite already tolerates for this vendor).
    const { status: hs } = await req(
      'PATCH',
      `/vendors/${vendorId}/viewing-hours`,
      poster,
      {
        fromTime: '10:00',
        toTime: '18:00',
        days: [5, 6],
      },
    );
    expect([200, 201]).toContain(hs);
    const date = viewingFriday();
    const { status, body: vr } = await req(
      'POST',
      '/viewing-requests',
      customer.token,
      {
        vendorId,
        date,
        startTime: '17:00',
      },
    );
    expect(status).toBe(201);
    expect(vr.status).toBe('pending');
    expect(vr.listingFee == null).toBe(true);
    expect(vr.paymentStatus == null).toBe(true);
    // Cancel it so the slot is free for the next run.
    const { status: cx } = await req(
      'PATCH',
      `/viewing-requests/${vr.id}/status`,
      customer.token,
      {
        status: 'cancelled',
      },
    );
    expect([200, 201]).toContain(cx);
    void admin;
  });

  it('viewing hours can be CLEARED (W5 §10 item 5): DELETE unsets, GET says set:false, viewing is refused', async () => {
    const poster = await login('01000000010', seedPassword());
    const customer = await freshCustomer();
    const vendors = await get('/vendors');
    const estateVendor = (vendors.body as unknown as ApiBody[]).find((v) =>
      v.nameAr.includes('مكتب النجم للعقارات'),
    )!;
    const vendorId = estateVendor.id;
    // Set hours first (order-independent: this test must not rely on
    // the previous test having left hours set).
    const { status: hs } = await req(
      'PATCH',
      `/vendors/${vendorId}/viewing-hours`,
      poster,
      {
        fromTime: '10:00',
        toTime: '18:00',
        days: [5, 6],
      },
    );
    expect([200, 201]).toContain(hs);
    const { status: gs1, body: set } = await get(
      `/vendors/${vendorId}/viewing-hours`,
    );
    expect(gs1).toBe(200);
    expect(set.fromTime).toBe('10:00');
    // A stranger (not the vendor owner, not the platform owner) cannot clear.
    const { status: denied } = await req(
      'DELETE',
      `/vendors/${vendorId}/viewing-hours`,
      customer.token,
    );
    expect(denied).toBe(403);
    // The vendor owner clears; a second clear is a no-op success.
    const { status: cl, body: cleared } = await req(
      'DELETE',
      `/vendors/${vendorId}/viewing-hours`,
      poster,
    );
    expect(cl).toBe(200);
    expect(cleared.set).toBe(false);
    expect(cleared.fromTime).toBeNull();
    const { status: cl2 } = await req(
      'DELETE',
      `/vendors/${vendorId}/viewing-hours`,
      poster,
    );
    expect(cl2).toBe(200);
    // GET now reports unset…
    const { status: gs2, body: unset } = await get(
      `/vendors/${vendorId}/viewing-hours`,
    );
    expect(gs2).toBe(200);
    expect(unset.set).toBe(false);
    expect(unset.fromTime).toBeNull();
    // …and no viewing slot is offered at all (D-20: unset = no viewing).
    const date = viewingFriday();
    const { status: noHours, body: noHoursBody } = await req(
      'POST',
      '/viewing-requests',
      customer.token,
      {
        vendorId,
        date,
        startTime: '17:00',
      },
    );
    expect(noHours).toBe(400);
    expect(String(noHoursBody.message || '')).toMatch(
      /مواعيد المعاينة مش متحددة/,
    );
    // Unknown vendor / non-UUID are 404, never 500.
    const { status: noVendor } = await req(
      'DELETE',
      '/vendors/00000000-0000-0000-0000-000000000000/viewing-hours',
      poster,
    );
    expect(noVendor).toBe(404);
    const { status: badId } = await req(
      'DELETE',
      '/vendors/not-a-uuid/viewing-hours',
      poster,
    );
    expect(badId).toBe(404);
  });
});
