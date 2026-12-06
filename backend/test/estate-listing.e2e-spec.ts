// R35 (D-01) — real-estate PAID LISTING fee (jest e2e, real HTTP).
//
// The brief's "real estate has payment but NO booking": the payment is a
// fee to publish the listing, owner-settable via AppConfig
// `estate_listing_fee`. Flow: poster submits the listing (fee snapshot at
// creation, status pending, paymentStatus unpaid) -> owner approval is
// REFUSED while the fee is unpaid -> poster submits a transfer receipt
// (four direct methods only, amount == fee exactly) -> owner confirms
// receipt -> owner approval publishes it. Viewing requests stay FREE.
//
// Runs against the live local API (like app.e2e-spec.ts): start it first
// (fresh local DB, SEED=true). Cleans up after itself: deletes the test
// listings and resets the fee to 0, cancels the viewing request.
const BASE = process.env.API_BASE || 'http://localhost:3000';
const FEE = 100;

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
async function get(path: string, token?: string) {
  return req('GET', path, token);
}

async function login(phone: string, password: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, { phone, password });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token as string;
}
// Owner login: same env-first pattern as app.e2e-spec.ts (the R35
// seed has no password fallback — OWNER_PASSWORD is required).
async function ownerToken(): Promise<string> {
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword) throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  return login('01000000000', ownerPassword);
}

// R35 (D-40) — every non-owner seed account shares SEED_DEFAULT_PASSWORD
// (same env-first pattern as app.e2e-spec.ts; never a hardcoded literal).
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

let phoneSeq = 0;
async function freshCustomer() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  // R35 D-01/D-69: register returns an activation code, NO token, and the
  // name must be 4 parts — verify the phone, then use the verify token
  // (same flow as app.e2e-spec.ts freshCustomer).
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone, password: 'TestPass2026!', fullName: 'R35 estate test user',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  expect(body.id).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, { phone, code: body.code });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { token: v.body.token as string };
}

let receiptSeq = 0;
function receiptNo() {
  return `R35EST-${Date.now()}-${receiptSeq++}`;
}

// Next Friday at least 30 days out (UTC, matching the backend's
// weekdayOf which reads the date at UTC noon) — far from any other
// test's viewing slots.
function viewingFriday(): string {
  const d = new Date(Date.now() + 30 * 86400000);
  while (d.getUTCDay() !== 5) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

describe('R35 estate paid-listing fee (D-01)', () => {
  // Defensive cleanup: if a test fails midway, its R35 ads + the fee
  // must not leak into the next run (fee back to 0 = free, as before).
  afterAll(async () => {
    try {
      const admin = await ownerToken();
      const list = await get('/ads', admin);
      const mine = ((list.body as any[]) || []).filter((a) => typeof a.titleAr === 'string' && a.titleAr.includes('R35'));
      for (const a of mine) await req('DELETE', `/ads/${a.id}`, admin);
      await req('POST', '/admin/config', admin, { key: 'estate_listing_fee', value: { amount: 0 } });
    } catch { /* best-effort only */ }
  });

  it('fee defaults to 0 (free) and is owner-settable', async () => {
    const admin = await ownerToken();
    const { status, body } = await get('/ads/estate-listing-fee');
    expect(status).toBe(200);
    expect(typeof body.fee).toBe('number');
    expect(body.fee).toBeGreaterThanOrEqual(0);
    const { status: s2 } = await req('POST', '/admin/config', admin, {
      key: 'estate_listing_fee', value: { amount: FEE },
    });
    expect([200, 201]).toContain(s2);
    const after = await get('/ads/estate-listing-fee');
    expect(after.body.fee).toBe(FEE);
  });

  it('unpaid estate listing stays unpublished; receipt -> confirm -> approve publishes it', async () => {
    const admin = await ownerToken();
    // Seeded estate vendor «مكتب النجم للعقارات» (b-est1), owned by the
    // seeded vendor user 01000000010.
    const poster = await login('01000000010', seedPassword());
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const estateCat = (cats.body as any[]).find((c) => c.slug === 'real-estate');
    const classifiedCat = (cats.body as any[]).find((c) => c.slug === 'classifieds');
    expect(estateCat).toBeTruthy();
    expect(classifiedCat).toBeTruthy();
    const vendors = await get('/vendors');
    expect(vendors.status).toBe(200);
    const estateVendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('مكتب النجم للعقارات'));
    expect(estateVendor).toBeTruthy();
    const vendorId = estateVendor.id as string;
    const title = `شقة اختبار رسم النشر R35 ${Date.now()}`;

    // Negative control: a classified ad from the same vendor carries NO fee.
    // R35 (D-05): non-estate ads are PAID while creating — price +
    // paidAmount == the weekly package price (150), receipt-backed.
    // (The estate listing below is exempt per D-80; D-01 is its sole gate.)
    const { status: cs, body: classified } = await req('POST', '/ads', poster, {
      vendorId, package: 'weekly', titleAr: `إعلان مبوب ضابط R35 ${Date.now()}`,
      price: 150, paidAmount: 150, receiptNumber: `RCPT-JEST-CL-${Date.now()}`,
      paymentMethod: 'vodafone_cash', targetSectionId: classifiedCat.id, adType: 'بيع',
    });
    expect(cs).toBe(201);
    expect(classified.listingFee == null || Number(classified.listingFee) === 0).toBe(true);

    // The estate listing: fee snapshot at creation, unpaid, pending.
    const { status, body: ad } = await req('POST', '/ads', poster, {
      vendorId, package: 'weekly', titleAr: title, price: 0, paidAmount: 0,
      targetSectionId: estateCat.id, adType: 'شقة للبيع',
    });
    expect(status).toBe(201);
    expect(Number(ad.listingFee)).toBe(FEE);
    expect(ad.paymentStatus).toBe('unpaid');
    expect(ad.status).toBe('pending');
    const adId = ad.id as string;

    // Owner approval of the UNPAID listing is refused, and it is not public.
    const { status: revBad } = await req('POST', `/ads/${adId}/review`, admin, { status: 'approved' });
    expect(revBad).toBe(400);
    const activeBefore = await get('/ads/active');
    expect(activeBefore.status).toBe(200);
    expect((activeBefore.body as any[]).some((a) => a.id === adId)).toBe(false);

    // Receipt guards: wrong amount, cash method, then the real receipt.
    const wrong = await req('POST', `/ads/${adId}/receipt`, poster, {
      method: 'vodafone_cash', receiptNumber: receiptNo(), amount: FEE - 1,
    });
    expect(wrong.status).toBe(400);
    const cash = await req('POST', `/ads/${adId}/receipt`, poster, {
      method: 'cash_on_delivery', receiptNumber: receiptNo(), amount: FEE,
    });
    expect(cash.status).toBe(400);
    const rn = receiptNo();
    const { status: rs, body: submitted } = await req('POST', `/ads/${adId}/receipt`, poster, {
      method: 'vodafone_cash', receiptNumber: rn, amount: FEE,
    });
    expect(rs).toBe(201);
    expect(submitted.paymentStatus).toBe('receipt_submitted');
    expect(submitted.receiptNumber).toBe(rn);

    // Same receipt re-submit is idempotent; a different number while one
    // waits is a 409; a non-owner cannot confirm.
    const again = await req('POST', `/ads/${adId}/receipt`, poster, {
      method: 'vodafone_cash', receiptNumber: rn, amount: FEE,
    });
    expect([200, 201]).toContain(again.status);
    expect(again.body.paymentStatus).toBe('receipt_submitted');
    const clash = await req('POST', `/ads/${adId}/receipt`, poster, {
      method: 'vodafone_cash', receiptNumber: receiptNo(), amount: FEE,
    });
    expect(clash.status).toBe(409);
    const confirmByPoster = await req('POST', `/ads/${adId}/confirm-receipt`, poster, {});
    expect(confirmByPoster.status).toBe(403);

    // Owner confirms receipt: paid, ledger written; then approval works.
    const { status: cfs, body: confirmed } = await req('POST', `/ads/${adId}/confirm-receipt`, admin, {});
    expect([200, 201]).toContain(cfs);
    expect(confirmed.paymentStatus).toBe('paid');
    expect(Number(confirmed.paidAmount)).toBe(FEE);
    const { status: revOk, body: approved } = await req('POST', `/ads/${adId}/review`, admin, { status: 'approved' });
    expect([200, 201]).toContain(revOk);
    expect(approved.status).toBe('approved');
    const activeAfter = await get('/ads/active');
    expect((activeAfter.body as any[]).some((a) => a.id === adId)).toBe(true);

    // Cleanup: delete both test ads, reset the fee to 0 (free, as before).
    const del1 = await req('DELETE', `/ads/${adId}`, admin);
    expect(del1.status).toBe(200);
    const del2 = await req('DELETE', `/ads/${classified.id}`, admin);
    expect(del2.status).toBe(200);
    const { status: reset } = await req('POST', '/admin/config', admin, {
      key: 'estate_listing_fee', value: { amount: 0 },
    });
    expect([200, 201]).toContain(reset);
    const feeAfter = await get('/ads/estate-listing-fee');
    expect(feeAfter.body.fee).toBe(0);
  });

  it('fee-free estate listing approves without payment (fee 0 = as before)', async () => {
    const admin = await ownerToken();
    const poster = await login('01000000010', seedPassword());
    const cats = await get('/categories');
    const estateCat = (cats.body as any[]).find((c) => c.slug === 'real-estate');
    const vendors = await get('/vendors');
    const estateVendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('مكتب النجم للعقارات'));
    const { status, body: ad } = await req('POST', '/ads', poster, {
      vendorId: estateVendor.id, package: 'weekly',
      titleAr: `شقة مجانية R35 ${Date.now()}`, price: 0, paidAmount: 0,
      targetSectionId: estateCat.id, adType: 'شقة للإيجار',
    });
    expect(status).toBe(201);
    expect(Number(ad.listingFee)).toBe(0);
    const { status: rev } = await req('POST', `/ads/${ad.id}/review`, admin, { status: 'approved' });
    expect([200, 201]).toContain(rev);
    const del = await req('DELETE', `/ads/${ad.id}`, admin);
    expect(del.status).toBe(200);
  });

  it('viewing request stays FREE and working (no fee, no receipt)', async () => {
    const admin = await ownerToken();
    const poster = await login('01000000010', seedPassword());
    const customer = await freshCustomer();
    const vendors = await get('/vendors');
    const estateVendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('مكتب النجم للعقارات'));
    const vendorId = estateVendor.id as string;
    // Owner sets viewing hours Fri+Sat 10:00-18:00 (the state the R14
    // suite already tolerates for this vendor).
    const { status: hs } = await req('PATCH', `/vendors/${vendorId}/viewing-hours`, poster, {
      fromTime: '10:00', toTime: '18:00', days: [5, 6],
    });
    expect([200, 201]).toContain(hs);
    const date = viewingFriday();
    const { status, body: vr } = await req('POST', '/viewing-requests', customer.token, {
      vendorId, date, startTime: '17:00',
    });
    expect(status).toBe(201);
    expect(vr.status).toBe('pending');
    expect(vr.listingFee == null).toBe(true);
    expect(vr.paymentStatus == null).toBe(true);
    // Cancel it so the slot is free for the next run.
    const { status: cx } = await req('PATCH', `/viewing-requests/${vr.id}/status`, customer.token, {
      status: 'cancelled',
    });
    expect([200, 201]).toContain(cx);
    void admin;
  });

  it('viewing hours can be CLEARED (W5 §10 item 5): DELETE unsets, GET says set:false, viewing is refused', async () => {
    const poster = await login('01000000010', seedPassword());
    const customer = await freshCustomer();
    const vendors = await get('/vendors');
    const estateVendor = (vendors.body as any[]).find((v) => (v.nameAr as string).includes('مكتب النجم للعقارات'));
    const vendorId = estateVendor.id as string;
    // Set hours first (order-independent: this test must not rely on
    // the previous test having left hours set).
    const { status: hs } = await req('PATCH', `/vendors/${vendorId}/viewing-hours`, poster, {
      fromTime: '10:00', toTime: '18:00', days: [5, 6],
    });
    expect([200, 201]).toContain(hs);
    const { status: gs1, body: set } = await get(`/vendors/${vendorId}/viewing-hours`);
    expect(gs1).toBe(200);
    expect(set.fromTime).toBe('10:00');
    // A stranger (not the vendor owner, not the platform owner) cannot clear.
    const { status: denied } = await req('DELETE', `/vendors/${vendorId}/viewing-hours`, customer.token);
    expect(denied).toBe(403);
    // The vendor owner clears; a second clear is a no-op success.
    const { status: cl, body: cleared } = await req('DELETE', `/vendors/${vendorId}/viewing-hours`, poster);
    expect(cl).toBe(200);
    expect(cleared.set).toBe(false);
    expect(cleared.fromTime).toBeNull();
    const { status: cl2 } = await req('DELETE', `/vendors/${vendorId}/viewing-hours`, poster);
    expect(cl2).toBe(200);
    // GET now reports unset…
    const { status: gs2, body: unset } = await get(`/vendors/${vendorId}/viewing-hours`);
    expect(gs2).toBe(200);
    expect(unset.set).toBe(false);
    expect(unset.fromTime).toBeNull();
    // …and no viewing slot is offered at all (D-20: unset = no viewing).
    const date = viewingFriday();
    const { status: noHours, body: noHoursBody } = await req('POST', '/viewing-requests', customer.token, {
      vendorId, date, startTime: '17:00',
    });
    expect(noHours).toBe(400);
    expect(String(noHoursBody.message || '')).toMatch(/Viewing hours are not set/);
    // Unknown vendor / non-UUID are 404, never 500.
    const { status: noVendor } = await req('DELETE', '/vendors/00000000-0000-0000-0000-000000000000/viewing-hours', poster);
    expect(noVendor).toBe(404);
    const { status: badId } = await req('DELETE', '/vendors/not-a-uuid/viewing-hours', poster);
    expect(badId).toBe(404);
  });
});
