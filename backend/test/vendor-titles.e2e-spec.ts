// Vendor titles + customer honorifics e2e (Ahmed 2026-12-06) — real HTTP
// against $API_BASE (local test API on a fresh DB, seeded).
// Covers: User.gender on register (both paths) + PATCH /auth/me +
// owner PATCH /admin/users/:id (owner-only, invalid values 400),
// server-computed ownerTitle on GET /vendors (per category × gender),
// bookingsCounts rows + CSV header fix, user details, and the
// notify-time titles in live bell bodies (new order + receipt confirm).
// Typed view of the JSON bodies this suite reads over HTTP: each
// field it touches, in the shape it is used as. The index
// signature keeps untouched fields as plain JSON values.
interface ApiRow {
  [key: string]:
    string | number | boolean | null | ApiRow | ApiRow[] | string[];
  body: string;
  bodyAr: string;
  categoryId: string;
  code: string;
  csv: string;
  customerTitle: string;
  data: ApiRow;
  gender: string | null;
  id: string;
  merchantTitle: string;
  nameAr: string;
  not: string;
  orderNumber: string;
  ownerId: string;
  ownerTitle: string | null;
  phone: string;
  rows: ApiRow[];
  setTimeout: string;
  slug: string;
  status: string;
  token: string;
  total: number;
  type: string;
  user: ApiRow;
}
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
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
}
async function reqText(method: string, path: string, token?: string) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  return { status: res.status, text: await res.text() };
}
async function get(path: string, token?: string) {
  return req('GET', path, token);
}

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
async function ownerToken(): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: ownerPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
async function loginAs(phone: string, pw?: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: pw ?? seedPassword(),
  });
  expect([200, 201]).toContain(status);
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer(gender?: string) {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const payload: Record<string, unknown> = {
    phone,
    password: 'TestPass2026!',
    fullName: 'لقب اختبار عميل أول',
  };
  if (gender !== undefined) payload.gender = gender;
  const { status, body } = await req(
    'POST',
    '/auth/register',
    undefined,
    payload,
  );
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { phone, id: body.id, token: v.body.token };
}

async function seedVendorsBySlug(owner: string) {
  const cats = await get('/categories');
  expect(cats.status).toBe(200);
  const slugById = new Map(
    (cats.body as unknown as ApiRow[]).map((c) => [c.id, c.slug]),
  );
  // Depths P1-3 presenter allowlist: the PUBLIC vendor shape no longer
  // carries ownerId (privacy — the server-computed ownerTitle is the
  // public title, the owner's account id is not storefront data).
  // This suite needs ownerId only to set recorded genders as the
  // platform owner, so it reads the list with the owner token (the
  // private shape) — and pins the public shape stays ownerId-free.
  const pub = await get('/vendors');
  expect(pub.status).toBe(200);
  for (const v of pub.body as unknown as ApiRow[]) {
    expect('ownerId' in v).toBe(false);
    expect('ownerTitle' in v).toBe(true);
  }
  const vendors = await get('/vendors', owner);
  expect(vendors.status).toBe(200);
  const bySlug = new Map<string, ApiRow>();
  for (const v of vendors.body as unknown as ApiRow[]) {
    const slug = slugById.get(v.categoryId);
    if (slug && !bySlug.has(slug)) bySlug.set(slug, v);
  }
  for (const v of bySlug.values()) expect(v.ownerId).toBeTruthy();
  return bySlug;
}

describe('vendor titles: gender field', () => {
  it('register accepts gender; /auth/me exposes it; self-set + clear work; invalid values 400', async () => {
    const c = await freshCustomer('female');
    const me = await get('/auth/me', c.token);
    expect(me.status).toBe(200);
    expect(me.body.gender).toBe('female');
    // Self-set to male, then clear back to unknown.
    const set = await req('PATCH', '/auth/me', c.token, { gender: 'male' });
    expect([200, 201]).toContain(set.status);
    expect(set.body.gender).toBe('male');
    const cleared = await req('PATCH', '/auth/me', c.token, { gender: null });
    expect([200, 201]).toContain(cleared.status);
    expect(cleared.body.gender).toBeNull();
    // Invalid value is rejected, never stored.
    const bad = await req('PATCH', '/auth/me', c.token, { gender: 'other' });
    expect(bad.status).toBe(400);
    const me2 = await get('/auth/me', c.token);
    expect(me2.body.gender).toBeNull();
  });

  it('register rejects an invalid gender; register without gender stays unknown (no inference)', async () => {
    const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
    const bad = await req('POST', '/auth/register', undefined, {
      phone,
      password: 'TestPass2026!',
      fullName: 'لقب اختبار عميل ثان',
      gender: 'ذكر',
    });
    expect(bad.status).toBe(400);
    const c = await freshCustomer();
    const me = await get('/auth/me', c.token);
    expect(me.body.gender).toBeNull();
  });

  it('owner sets gender via PATCH /admin/users/:id; a non-owner gets 403; invalid 400', async () => {
    const owner = await ownerToken();
    const c = await freshCustomer();
    const upd = await req('PATCH', `/admin/users/${c.id}`, owner, {
      gender: 'female',
    });
    expect([200, 201]).toContain(upd.status);
    expect(upd.body.gender).toBe('female');
    const bad = await req('PATCH', `/admin/users/${c.id}`, owner, {
      gender: 'unknown',
    });
    expect(bad.status).toBe(400);
    const forbidden = await req('PATCH', `/admin/users/${c.id}`, c.token, {
      gender: 'male',
    });
    expect([401, 403]).toContain(forbidden.status);
    // The directory list carries gender (the frontend's join source).
    const list = await get('/admin/users', owner);
    expect(list.status).toBe(200);
    const row = (list.body as unknown as ApiRow[]).find(
      (u) => u.id === c.id,
    ) as ApiRow;
    expect(row).toBeTruthy();
    expect(row.gender).toBe('female');
    // The user file carries gender + per-vendor ownerTitle.
    const det = await get(`/admin/users/${c.id}/details`, owner);
    expect(det.status).toBe(200);
    expect(det.body.user.gender).toBe('female');
  });
});

describe('vendor titles: server-computed ownerTitle', () => {
  it('per-category titles follow the owner gender; unknown gender -> null (neutral fallback)', async () => {
    const owner = await ownerToken();
    const bySlug = await seedVendorsBySlug(owner);
    const restaurant = bySlug.get('restaurants') as ApiRow;
    const doctors = bySlug.get('doctors') as ApiRow;
    const education = bySlug.get('education') as ApiRow;
    expect(restaurant).toBeTruthy();
    expect(doctors).toBeTruthy();
    expect(education).toBeTruthy();
    // Before any gender is set, every seed vendor reads ownerTitle null.
    for (const v of [restaurant, doctors, education]) {
      const one = await get(`/vendors/${v.id}`);
      expect(one.status).toBe(200);
      expect(one.body.ownerTitle).toBeNull();
    }
    // Set genders: doctors owner female when distinct, everyone else male.
    // (Seed owners are shared across sections — a shared owner keeps one
    // gender and the title follows the category, not the person alone.)
    const owners = new Map<string, string>();
    owners.set(restaurant.ownerId, 'male');
    owners.set(education.ownerId, 'male');
    if (
      doctors.ownerId !== restaurant.ownerId &&
      doctors.ownerId !== education.ownerId
    ) {
      owners.set(doctors.ownerId, 'female');
    } else {
      owners.set(doctors.ownerId, 'male');
    }
    for (const [uid, gender] of owners) {
      const upd = await req('PATCH', `/admin/users/${uid}`, owner, { gender });
      expect([200, 201]).toContain(upd.status);
    }
    const docGender = owners.get(doctors.ownerId);
    const rest = await get(`/vendors/${restaurant.id}`);
    expect(rest.body.ownerTitle).toBe('التاجر');
    const edu = await get(`/vendors/${education.id}`);
    expect(edu.body.ownerTitle).toBe('أستاذ');
    const doc = await get(`/vendors/${doctors.id}`);
    expect(doc.body.ownerTitle).toBe(
      docGender === 'female' ? 'دكتورة' : 'دكتور',
    );
    // The list read carries the same titles.
    const list = await get('/vendors');
    const listRest = (list.body as unknown as ApiRow[]).find(
      (v) => v.id === restaurant.id,
    ) as ApiRow;
    expect(listRest.ownerTitle).toBe('التاجر');
  });

  it('bookingsCounts rows carry ownerTitle; the CSV header is اللقب + النشاط (never التاجر for a business name)', async () => {
    const owner = await ownerToken();
    const rep = await get('/admin/reports/bookings-counts', owner);
    expect(rep.status).toBe(200);
    expect(Array.isArray(rep.body.rows)).toBe(true);
    for (const row of rep.body.rows) {
      expect('ownerTitle' in row).toBe(true);
    }
    const csv = await reqText(
      'GET',
      '/admin/reports/bookings-counts.csv',
      owner,
    );
    expect(csv.status).toBe(200);
    const lines = csv.text.split('\n').filter((l) => l.trim().length);
    const detail = lines.find((l) => l.startsWith('اللقب'));
    expect(detail).toBeTruthy();
    expect(detail).toContain('النشاط');
    // The header itself must never call a business-name column «التاجر»
    // (data rows legitimately START with a title value such as «التاجر,»
    // when the row's owner is a male restaurant/shop owner — that is the
    // per-row اللقب column working as designed).
    expect(detail).not.toContain('التاجر');
  });
});

describe('vendor titles: notify-time titles in live bell bodies', () => {
  it('new order bell names the customer «السيدة»; receipt confirm names the vendor «التاجر»', async () => {
    const owner = await ownerToken();
    const bySlug = await seedVendorsBySlug(owner);
    // W6: pick the SEEDED fixture by name, not the first restaurants
    // row: listVendors is createdAt-DESC, so after another spec runs,
    // the first row can be a spec-created vendor with no payment
    // methods (or no products) and the vodafone_cash order below 400s.
    // The fixture always carries products + a Vodafone wallet.
    const allVendors = await get('/vendors', owner);
    const restaurant = ((allVendors.body as unknown as ApiRow[]).find(
      (v) => v.nameAr === 'مطعم الشيف — ديرب نجم',
    ) ?? bySlug.get('restaurants')) as ApiRow;
    expect(restaurant).toBeTruthy();
    // Restaurant owner male -> «التاجر».
    await req('PATCH', `/admin/users/${restaurant.ownerId}`, owner, {
      gender: 'male',
    });
    const prods = await get(`/vendors/${restaurant.id}/products`);
    expect(prods.status).toBe(200);
    const meal = (prods.body as unknown as ApiRow[])[0];
    expect(meal).toBeTruthy();
    // Female customer places an order.
    const cust = await freshCustomer('female');
    const o = await req('POST', '/orders', cust.token, {
      vendorId: restaurant.id,
      items: [{ productId: meal.id, quantity: 1 }],
      paymentMethod: 'vodafone_cash',
      place: 'داخل مدينة ديرب نجم',
      deliveryType: 'delivery',
    });
    expect(o.status).toBe(201);
    const order = o.body;
    expect(order.customerTitle).toBeTruthy();
    expect(order.customerTitle.startsWith('السيدة ')).toBe(true);
    // Vendor bell: «طلب جديد من «السيدة …»».
    const users = await get('/admin/users', owner);
    const vOwner = (users.body as unknown as ApiRow[]).find(
      (u) => u.id === restaurant.ownerId,
    ) as ApiRow;
    expect(vOwner).toBeTruthy();
    let vTok: string;
    try {
      vTok = await loginAs(vOwner.phone);
    } catch {
      vTok = owner; // admin may confirm receipts too
    }
    const vbell = await get('/notifications?limit=100', vTok);
    expect(vbell.status).toBe(200);
    const newOrder = (vbell.body as unknown as ApiRow[]).find(
      (n) =>
        n.type === 'order' &&
        String(n.bodyAr || '').includes(order.orderNumber),
    ) as ApiRow;
    expect(newOrder).toBeTruthy();
    expect(String(newOrder.bodyAr)).toContain('السيدة');
    expect(String(newOrder.data?.customerTitle || '')).toContain('السيدة');
    // Customer submits a receipt; vendor confirms -> customer bell
    // carries «التاجر «…» استلم مبلغ الطلب».
    const r = await req('POST', `/orders/${order.id}/receipt`, cust.token, {
      method: 'vodafone_cash',
      receiptNumber: `VT-${Date.now()}`,
      amount: order.total,
    });
    expect([200, 201]).toContain(r.status);
    const c = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      vTok,
      {},
    );
    expect([200, 201]).toContain(c.status);
    const cbell = await get('/notifications?limit=100', cust.token);
    expect(cbell.status).toBe(200);
    const confirmed = (cbell.body as unknown as ApiRow[]).find(
      (n) =>
        String(n.bodyAr || '').includes('استلم مبلغ الطلب') &&
        String(n.bodyAr || '').includes(order.orderNumber),
    ) as ApiRow;
    expect(confirmed).toBeTruthy();
    expect(String(confirmed.bodyAr)).toContain('التاجر');
    expect(String(confirmed.data?.merchantTitle || '')).toBe('التاجر');
  });
});
