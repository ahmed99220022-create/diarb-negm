// F32 api-contract slice (2026-12-08) — real HTTP against a running API
// (API_BASE, default http://localhost:3000), same pattern as
// security-finish.e2e-spec.ts. OWNER_PASSWORD / SEED_DEFAULT_PASSWORD
// come from env. Covers the api-contract findings that the probe
// established on main @ 73a9696 (see
// ~/workspace/diarb-negm-test/finish-32-2026-12-08/api-contract-REPORT.md):
//  1. validation errors are 400 with an ARABIC message (never the raw
//     English class-validator array, never a 500)
//  2. PATCH /auth/me: changing an EXISTING phone is 403 + Arabic
//     WhatsApp direction (Ahmed S2 rule); ADDING a phone to a
//     phone-less legacy account still works (R61)
//  3. public ad reads (/ads/active, /ads/unified) carry no
//     payment-evidence or internal fields (receiptNumber,
//     paymentMethod, receiptMethod, receiptAmount, receiptStatus,
//     receiptSubmittedAt, receiptConfirmedAt, idempotencyKey,
//     createdById, reviewedBy, reviewNote); GET /ads/:id is auth-gated
//     (guest 401) and stripped for every reader except the owner, the
//     creator, and the owning vendor
//  4. POST /payments/admin/escalate-stale-receipts is owner-only
//     (vendors hold the confirm permissions but must never trigger
//     the owner escalation sweep)
//  5. pending vendors are invisible in the public list (guests see
//     approved only; the owner sees all; a vendor sees his own)
//  6. bad UUIDs are 404, never 500 (spot-checks beyond the R55 set)
//  7. the login lockout answers 429 with an Arabic message; a seeker
//     profile with a malformed phone is a 400 Arabic (never stored);
//     duplicate registration is a clean Arabic 400 (the 305-login
//     flood guard itself is probe-covered, not spec-covered)

/**
 * Shape of the JSON objects this suite reads from the API: every field
 * the suite touches, typed as the suite uses it. List endpoints return
 * ApiBody[] (cast at the call site); nested objects reuse this shape.
 */
interface ApiBody {
  [key: string]: unknown;
  ads: ApiBody[];
  code: string;
  escalated: number;
  id: string;
  message: string | string[];
  ownerId: string;
  phone: string;
  receiptNumber: string;
  status: string;
  token: string;
}
const BASE = process.env.API_BASE || 'http://localhost:3000';

jest.setTimeout(60000);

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
const get = (p: string, t?: string) => req('GET', p, t);
const post = (p: string, t?: string, b?: unknown) => req('POST', p, t, b);
const patch = (p: string, t?: string, b?: unknown) => req('PATCH', p, t, b);

function ownerPassword(): string {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  return pw;
}
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

async function loginPhone(phone: string, password: string) {
  return post('/auth/login', undefined, { phone, password });
}

let ownerTok: string | null = null;
async function ownerToken(): Promise<string> {
  if (ownerTok) return ownerTok;
  const { status, body } = await loginPhone('01000000000', ownerPassword());
  expect([200, 201]).toContain(status);
  ownerTok = body.token;
  return ownerTok;
}

let phoneSeq = 0;
function freshPhone(): string {
  return `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
}

async function freshCustomer(password = 'TestPass2026!') {
  const phone = freshPhone();
  const { status, body } = await post('/auth/register', undefined, {
    phone,
    password,
    fullName: 'اختبار عميل عقد أول',
  });
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await post('/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { phone, password, token: v.body.token };
}

const AR = /[؀-ۿ]/;
function messageOf(body: ApiBody): string {
  return Array.isArray(body.message)
    ? body.message.join(' | ')
    : String(body.message ?? '');
}

describe('f32-api-contract: validation errors are Arabic 400s', () => {
  it('register with a bad phone is 400 with an Arabic message', async () => {
    const r = await post('/auth/register', undefined, {
      phone: '12345',
      password: 'TestPass2026!',
      fullName: 'اختبار عميل عقد أول',
    });
    expect(r.status).toBe(400);
    expect(messageOf(r.body)).toMatch(AR);
    expect(JSON.stringify(r.body)).not.toMatch(/stack|at .*\.ts:/);
  });
  it('register {} is 400 with an Arabic message', async () => {
    const r = await post('/auth/register', undefined, {});
    expect(r.status).toBe(400);
    expect(messageOf(r.body)).toMatch(AR);
  });
  it('login {} is 400 with an Arabic message', async () => {
    const r = await post('/auth/login', undefined, {});
    expect(r.status).toBe(400);
    expect(messageOf(r.body)).toMatch(AR);
  });
  it('create order {} is 400 with an Arabic message', async () => {
    const c = await freshCustomer();
    const r = await post('/orders', c.token, {});
    expect(r.status).toBe(400);
    expect(messageOf(r.body)).toMatch(AR);
  });
  it('create ticket with a bad category is 400 with an Arabic message', async () => {
    const c = await freshCustomer();
    const r = await post('/tickets', c.token, {
      title: 't',
      message: 'm',
      category: 'nope',
    });
    expect(r.status).toBe(400);
    expect(messageOf(r.body)).toMatch(AR);
  });
});

describe('f32-api-contract: PATCH /auth/me phone rule (S2)', () => {
  it('changing an existing phone is 403 with the WhatsApp direction', async () => {
    const c = await freshCustomer();
    const r = await patch('/auth/me', c.token, { phone: '01000000992' });
    expect(r.status).toBe(403);
    expect(messageOf(r.body)).toMatch(AR);
    expect(messageOf(r.body)).toContain('01091463109');
    const me = await get('/auth/me', c.token);
    expect(me.body.phone).toBe(c.phone);
  });
  it('a phone-less legacy account can still ADD its phone (R61)', async () => {
    // A phone-less account cannot be created through the API any more
    // (RegisterEmailDto.phone is required since R61) — the harness
    // seeds one legacy row directly in the DB (run-e2e.sh) and passes
    // its credentials via LEGACY_EMAIL / LEGACY_PASSWORD.
    const email = process.env.LEGACY_EMAIL;
    const password = process.env.LEGACY_PASSWORD;
    if (!email || !password)
      throw new Error('LEGACY_EMAIL and LEGACY_PASSWORD env vars are required');
    const login = await post('/auth/login-email', undefined, {
      email,
      password,
    });
    expect([200, 201]).toContain(login.status);
    const tok = login.body.token;
    const me0 = await get('/auth/me', tok);
    expect(me0.body.phone).toBeNull();
    const phone = freshPhone();
    const r = await patch('/auth/me', tok, { phone });
    expect(r.status).toBe(200);
    const me1 = await get('/auth/me', tok);
    expect(me1.body.phone).toBe(phone);
  });
});

describe('f32-api-contract: public ad reads carry no payment evidence', () => {
  const AD_FIELDS = [
    'receiptNumber',
    'receiptMethod',
    'receiptAmount',
    'receiptStatus',
    'receiptSubmittedAt',
    'receiptConfirmedAt',
    'idempotencyKey',
    'createdById',
    'reviewedBy',
    'reviewNote',
    'paymentMethod',
  ];
  it('guest /ads/active + /ads/unified hide receipt/internal fields; owner + creator still see them', async () => {
    // A vendor posts a paid campaign; the owner approves it; guests read it.
    const owner = await ownerToken();
    const vendorTok = await loginPhone('01000000001', seedPassword()).then(
      (r) => {
        expect([200, 201]).toContain(r.status);
        return r.body.token;
      },
    );
    const vendorMe = await get('/auth/me', vendorTok);
    const vendors = await get('/vendors', owner);
    const v =
      (vendors.body as unknown as ApiBody[]).find(
        (x) => x.ownerId === vendorMe.body.id,
      ) ?? (vendors.body as unknown as ApiBody[])[0];
    expect(v?.id).toBeTruthy();
    // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر
    // البذري لم يدفع اشتراكًا بعد — المالك يسمح له بالنشر الأول
    // عشان الاختبار يختبر إخفاء حقول الإيصال مش البوابة.
    const allow = await post(
      `/subscriptions/vendor/${v.id}/grant-trial`,
      owner,
      { days: 365 },
    );
    expect([200, 201]).toContain(allow.status);
    const ad = await post('/ads', vendorTok, {
      vendorId: v.id,
      package: 'monthly',
      titleAr: 'إعلان اختبار عقد API',
      price: 200,
      paidAmount: 200,
      receiptNumber: 'RCPT-F32-1',
      paymentMethod: 'vodafone_cash',
    });
    expect([200, 201]).toContain(ad.status);
    const adId = ad.body.id;
    expect(adId).toBeTruthy();
    const rev = await post(`/ads/${adId}/review`, owner, {
      status: 'approved',
    });
    expect([200, 201]).toContain(rev.status);
    // Public lists: stripped.
    const active = await get('/ads/active');
    expect(active.status).toBe(200);
    const mine = (active.body as unknown as ApiBody[]).find(
      (a) => a.id === adId,
    )!;
    expect(mine).toBeTruthy();
    for (const k of AD_FIELDS) expect(mine[k]).toBeUndefined();
    const unified = await get('/ads/unified');
    expect(unified.status).toBe(200);
    const inUnified = unified.body.ads.find((a) => a.id === adId)!;
    expect(inUnified).toBeTruthy();
    for (const k of AD_FIELDS) expect(inUnified[k]).toBeUndefined();
    // Single read: guests need auth (ads.view) — 401; another signed-in
    // customer (ads.view holder, not creator) gets the STRIPPED shape.
    const pub = await get(`/ads/${adId}`);
    expect(pub.status).toBe(401);
    const other = await freshCustomer();
    const asOther = await get(`/ads/${adId}`, other.token);
    expect(asOther.status).toBe(200);
    for (const k of AD_FIELDS) expect(asOther.body[k]).toBeUndefined();
    // Owner + creator still see the full row (their receipt screens).
    const asOwner = await get(`/ads/${adId}`, owner);
    expect(asOwner.status).toBe(200);
    expect(asOwner.body.receiptNumber).toBe('RCPT-F32-1');
    const asCreator = await get(`/ads/${adId}`, vendorTok);
    expect(asCreator.status).toBe(200);
    expect(asCreator.body.receiptNumber).toBe('RCPT-F32-1');
  });
});

describe('f32-api-contract: escalation sweep is owner-only', () => {
  it('a vendor gets 403; the owner gets 200', async () => {
    const vendorTok = await loginPhone('01000000001', seedPassword()).then(
      (r) => r.body.token,
    );
    const asVendor = await post(
      '/payments/admin/escalate-stale-receipts',
      vendorTok,
      { olderThanHours: 0 },
    );
    expect(asVendor.status).toBe(403);
    const owner = await ownerToken();
    const asOwner = await post(
      '/payments/admin/escalate-stale-receipts',
      owner,
      { olderThanHours: 0 },
    );
    expect([200, 201]).toContain(asOwner.status);
    expect(typeof asOwner.body.escalated).toBe('number');
  });
});

describe('f32-api-contract: pending vendors stay out of the public list', () => {
  it('guest list hides a pending vendor; owner + own-vendor reads still see it', async () => {
    const c = await freshCustomer();
    const cats = await get('/categories');
    const catId = (cats.body as unknown as ApiBody[])[0]?.id;
    expect(catId).toBeTruthy();
    const pv = await post('/vendors', c.token, {
      nameAr: 'متجر اختبار عقد API',
      categoryId: catId,
      phone: c.phone,
      area: 'ديرب نجم',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(pv.status);
    const pendingId = pv.body.id;
    expect(pv.body.status).toBe('pending');
    const guestList = await get('/vendors');
    expect(
      (guestList.body as unknown as ApiBody[]).some((v) => v.id === pendingId),
    ).toBe(false);
    const owner = await ownerToken();
    const ownerList = await get('/vendors', owner);
    expect(
      (ownerList.body as unknown as ApiBody[]).some((v) => v.id === pendingId),
    ).toBe(true);
    const ownList = await get(
      `/vendors?ownerId=${(await get('/auth/me', c.token)).body.id}`,
      c.token,
    );
    expect(
      (ownList.body as unknown as ApiBody[]).some((v) => v.id === pendingId),
    ).toBe(true);
    // Direct read: guests get 404 (the business is not public yet);
    // the owner and the vendor himself still read it.
    const singleGuest = await get(`/vendors/${pendingId}`);
    expect(singleGuest.status).toBe(404);
    const singleOwner = await get(`/vendors/${pendingId}`, owner);
    expect(singleOwner.status).toBe(200);
    const singleSelf = await get(`/vendors/${pendingId}`, c.token);
    expect(singleSelf.status).toBe(200);
  });
});

describe('f32-api-contract: bad UUIDs are 404, never 500', () => {
  it.each([
    '/orders/not-a-uuid',
    '/bookings/not-a-uuid',
    '/refunds/not-a-uuid',
    '/couriers/not-a-uuid',
    '/categories/not-a-uuid',
    '/tickets/not-a-uuid',
  ])('%s -> 404', async (p) => {
    const owner = await ownerToken();
    const r = await get(p, owner);
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toMatch(/stack/);
  });
});

describe('f32-api-contract: lockout + seeker phone (F1/F6)', () => {
  it('6th wrong login for one phone is 429 with an Arabic message', async () => {
    const phone = freshPhone();
    for (let i = 0; i < 5; i++) {
      await post('/auth/login', undefined, { phone, password: 'WrongPass1!' });
    }
    const sixth = await post('/auth/login', undefined, {
      phone,
      password: 'WrongPass1!',
    });
    expect(sixth.status).toBe(429);
    expect(messageOf(sixth.body)).toMatch(AR);
  });
  it('a seeker profile with a malformed phone is 400 Arabic, never stored', async () => {
    const c = await freshCustomer();
    const r = await post('/jobs/seekers', c.token, {
      name: 'باحث سيئ',
      phone: '123',
    });
    expect(r.status).toBe(400);
    expect(messageOf(r.body)).toMatch(AR);
    const list = await get('/jobs/seekers');
    expect(
      (list.body as unknown as ApiBody[]).some((s) => s.phone === '123'),
    ).toBe(false);
  });
  it('duplicate phone registration is a clean Arabic 400', async () => {
    const r = await post('/auth/register', undefined, {
      phone: '01000000001',
      password: 'TestPass2026!',
      fullName: 'اختبار عميل عقد أول',
    });
    expect(r.status).toBe(400);
    expect(messageOf(r.body)).toMatch(AR);
    expect(messageOf(r.body)).toContain('مسجّل');
  });
});
