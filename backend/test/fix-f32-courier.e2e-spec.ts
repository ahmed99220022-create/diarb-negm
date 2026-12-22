type ApiRow = {
  [key: string]: unknown;
  affiliationLabel: string;
  approveBody: ApiRow;
  availability: string;
  body: string;
  booking: ApiRow;
  cashOnDeliveryFee: number;
  code: string;
  company: string;
  courier: ApiRow;
  courierId: string;
  coverageAreas: string[];
  customer: ApiRow;
  data: ApiRow;
  deliveryCode: string;
  deliveryCodeSet: boolean;
  deliveryFee: number;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  fee: number;
  groupOrderIds: string[];
  handoverPending: boolean;
  hasLocation: boolean;
  id: string;
  isPickup: boolean;
  items: ApiRow[];
  lastLocationAt: unknown;
  lat: number;
  length: number;
  lines: ApiRow[];
  lng: number;
  name: string;
  nameAr: string;
  orange: string;
  order: ApiRow;
  orderId: string;
  orderNumber: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  phone: string;
  product: ApiRow;
  productId: string;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  token: string;
  totals: ApiRow;
  user: ApiRow;
  vehicleType: string;
  vehicleTypeLabelAr: string;
  vendor: ApiRow;
  vendorId: string;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}
// Finish-32 COURIER-DEEP — the full courier journey over real HTTP
// against $API_BASE (default http://localhost:3000), seeded DB
// (SEED=true), exactly like app.e2e-spec.ts. Every test creates its
// own fresh customer / courier / vendor, so it is safe to run
// alongside the other e2e specs (the seed courier 01000000004 is
// only READ for the GPS smoke — never mutated).
//
// Journey: self-register (GPS-gated) -> admin approve (role promotion)
// -> pooled task list (pickup tasks NEVER in the pool; delivery tasks
// only after order confirmation) -> accept (assign-only) -> lifecycle
// picked_up -> on_way -> delivered -> earnings («أرباحي», incl. zeros)
// -> vehicle + coverage edit (D3 re-verify) -> profile -> GPS gate ->
// affiliation visible («حر» or company name).
// Cancel-detach: POST /cancel AND PATCH-cancel must detach the task,
// free the courier, and (NEAR group) move the group fee to the next
// member. D3 is re-verified here at the API level; the routing trap
// itself stays pinned by backend/src/fix-r2-courier-frontend.spec.ts.
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string) {
  const res = await fetch(BASE + path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const body = (await res.json().catch(() => ({}))) as ApiRow;
  return { status: res.status, body };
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
  return { status: res.status, body };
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

function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw)
    throw new Error('SEED_DEFAULT_PASSWORD env var is required (R35 D-40)');
  return pw;
}

async function seedLogin(phone: string): Promise<string> {
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone,
    password: seedPassword(),
  });
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  return body.token;
}
const vendorToken = () => seedLogin('01000000001');

let phoneSeq = 0;
async function freshCustomer(): Promise<ApiRow> {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'F ثلاثة اثنان courier test عام',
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
  return { id: body.id, token: v.body.token, phone } as ApiRow;
}

async function seededRestaurant(): Promise<ApiRow> {
  const vendors = await get('/vendors');
  expect(vendors.status).toBe(200);
  const vendor = mustRow(
    asRows(asRows(vendors.body)).find((v) => v.nameAr.includes('الشيف')),
  );
  expect(vendor).toBeTruthy();
  const prods = await get(`/vendors/${vendor.id}/products`);
  expect(prods.status).toBe(200);
  const product = mustRow(
    asRows(asRows(prods.body)).find((p) => p.nameAr.includes('فراخ')),
  );
  expect(product).toBeTruthy();
  return { vendor, product } as ApiRow;
}

async function makeOrder(
  token: string,
  vendorId: string,
  productId: string,
  opts: {
    method?: string;
    deliveryType?: string;
    groupId?: string;
  } = {},
) {
  const { status, body } = await req('POST', '/orders', token, {
    vendorId,
    items: [{ productId, quantity: 1 }],
    deliveryType: opts.deliveryType ?? 'delivery',
    paymentMethod: opts.method ?? 'cash_on_delivery',
    place: 'ديرب نجم',
    ...(opts.groupId ? { deliveryGroupId: opts.groupId } : {}),
  });
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  expect(body.orderNumber).toBeTruthy();
  return body;
}

/** Fresh approved courier with a COMPLETE delivery profile. */
async function freshCourier(
  opts: {
    vehicleType?: string;
    coverageAreas?: string[];
    company?: string;
  } = {},
) {
  const customer = await freshCustomer();
  const admin = await ownerToken();
  const { status, body } = await req(
    'POST',
    '/couriers/register',
    customer.token,
    {
      vehicleType: opts.vehicleType ?? 'motorcycle',
      coverageAreas: opts.coverageAreas ?? ['ديرب نجم'],
      ...(opts.company !== undefined ? { company: opts.company } : {}),
      gpsAcknowledged: true,
    },
  );
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  expect(body.status).toBe('pending_approval');
  const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
  expect([200, 201]).toContain(ap.status);
  expect(ap.body.status).toBe('approved');
  return { ...customer, courierId: body.id };
}

/** One fresh vendor (owner = a fresh customer) with one product.
 *  Same area/city as the seed restaurant, so two such vendors are
 *  NEAR each other (one-trip group). */
async function freshVendor(tag: string) {
  const owner = await freshCustomer();
  const cats = await get('/categories');
  expect(cats.status).toBe(200);
  const rest = mustRow(
    asRows(asRows(cats.body)).find((c: ApiRow) => c.slug === 'restaurants'),
  );
  expect(rest).toBeTruthy();
  const name = `نشاط F32 ${tag} ` + Date.now();
  const { status, body } = await req('POST', '/vendors', owner.token, {
    nameAr: name,
    categoryId: rest.id,
    city: 'ديرب نجم',
    area: 'وسط البلد',
    lat: 30.751545,
    lng: 31.457491,
  });
  expect([200, 201]).toContain(status);
  const vendorId = body.id;
  const admin = await ownerToken();
  const ap = await req('POST', `/vendors/${vendorId}/approve`, admin, {
    amountMonthly: 500,
    commissionPercent: 10,
  });
  expect([200, 201]).toContain(ap.status);
  // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر الجديد لا ينشر
  // منتجًا قبل تأكيد دفع أول اشتراك — المالك يسمح بالنشر الأول هنا عشان
  // الاختبار يختبر دورة حياة التوصيل مش البوابة.
  const allow = await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/grant-trial`,
    admin,
    { days: 365 },
  );
  expect([200, 201]).toContain(allow.status);
  const prod = await req('POST', `/vendors/${vendorId}/products`, owner.token, {
    description: 'وصف منتج اختبار',
    nameAr: 'منتج اختبار F32',
    categoryId: rest.id,
    price: 50,
    stock: 100000,
  });
  expect([200, 201]).toContain(prod.status);
  return { vendorId, productId: prod.body.id, owner };
}

async function pool(token: string) {
  const r = await req('GET', '/deliveries/pool', token);
  expect(r.status).toBe(200);
  const list = Array.isArray(r.body) ? asRows(r.body) : (r.body.items ?? []);
  expect(Array.isArray(list)).toBe(true);
  return asRows(list);
}

async function taskForOrder(admin: string, orderId: string) {
  const r = await req('GET', '/deliveries', admin);
  expect(r.status).toBe(200);
  const list = Array.isArray(r.body) ? asRows(r.body) : (r.body.items ?? []);
  return asRows(list).find(
    (d: ApiRow) =>
      d.orderId === orderId ||
      (Array.isArray(d.groupOrderIds) && d.groupOrderIds.includes(orderId)),
  );
}

async function earnings(token: string) {
  const r = await req('GET', '/finance/report', token);
  expect(r.status).toBe(200);
  expect(Array.isArray(r.body.lines)).toBe(true);
  expect(r.body.totals).toBeTruthy();
  return r.body as { lines: ApiRow[]; totals: ApiRow };
}

async function confirmCod(orderId: string, token: string) {
  // بطاقة مهمة المندوب: تجهيز فوري (prepMinutes 0) فالاستلام
  // (picked_up) مسموح مباشرة — قبل وقت الجاهزية بيترفض 400.
  const conf = await req('PATCH', `/orders/${orderId}/status`, token, {
    status: 'confirmed',
    prepMinutes: 0,
  });
  expect([200, 201]).toContain(conf.status);
  expect(conf.body.status).toBe('confirmed');
  return conf.body;
}

describe('F32 courier-deep — self-register + admin approve (GPS gate)', () => {
  it('register without the GPS acknowledgement is a 400', async () => {
    const customer = await freshCustomer();
    const { status, body } = await req(
      'POST',
      '/couriers/register',
      customer.token,
      {
        vehicleType: 'motorcycle',
        coverageAreas: ['ديرب نجم'],
      },
    );
    expect(status).toBe(400);
    expect(JSON.stringify(body)).toMatch(/«gpsAcknowledged» مطلوب/);
    const me = await req('GET', '/couriers/me', customer.token);
    expect(me.status).toBe(200);
    // No courier row exists yet: the server returns null, which the
    // fetch helper surfaces as {} (empty body fails res.json()).
    // Either representation means "no profile".
    expect(me.body === null || Object.keys(me.body).length === 0).toBe(true);
  }, 30000);

  it('join-request without the GPS acknowledgement is a 400', async () => {
    const customer = await freshCustomer();
    const { status, body } = await req(
      'POST',
      '/couriers/join-request',
      customer.token,
      {
        vehicleType: 'motorcycle',
        coverageAreas: ['ديرب نجم'],
        detail: 'عايز أوصل',
      },
    );
    expect(status).toBe(400);
    expect(JSON.stringify(body)).toMatch(/«gpsAcknowledged» مطلوب/);
  }, 30000);

  it('register with GPS ack creates pending_approval + owner bell, approve promotes the role', async () => {
    const customer = await freshCustomer();
    const admin = await ownerToken();
    const { status, body } = await req(
      'POST',
      '/couriers/register',
      customer.token,
      {
        vehicleType: 'motorcycle',
        coverageAreas: ['ديرب نجم'],
        gpsAcknowledged: true,
      },
    );
    expect([200, 201]).toContain(status);
    expect(body.status).toBe('pending_approval');
    expect(body.affiliationLabel).toBe('حر');
    // Owner bell: the join request reached him with the applicant name.
    const bell = await req('GET', '/notifications?limit=100', admin);
    expect(bell.status).toBe(200);
    const notes = Array.isArray(bell.body)
      ? asRows(bell.body)
      : (bell.body.items ?? []);
    expect(
      asRows(notes).some((n: ApiRow) => n?.data?.courierId === body.id),
    ).toBe(true);
    // Pending courier cannot post a location (GPS gate, auth side).
    const loc = await req('POST', '/couriers/me/location', customer.token, {
      lat: 30.75,
      lng: 31.45,
      accuracy: 10,
    });
    expect(loc.status).toBe(403);
    // Approve -> approved; the account is now a courier (pool opens).
    const ap = await req('PATCH', `/couriers/${body.id}/approve`, admin, {});
    expect([200, 201]).toContain(ap.status);
    expect(ap.body.status).toBe('approved');
    const me = await req('GET', '/couriers/me', customer.token);
    expect(me.status).toBe(200);
    expect(me.body.status).toBe('approved');
    const p = await pool(customer.token);
    expect(Array.isArray(p)).toBe(true);
  }, 180000);

  it('a rejected courier may register again (re-opens as pending)', async () => {
    const customer = await freshCustomer();
    const admin = await ownerToken();
    const first = await req('POST', '/couriers/register', customer.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(first.status);
    const rej = await req(
      'PATCH',
      `/couriers/${first.body.id}/reject`,
      admin,
      {},
    );
    expect([200, 201]).toContain(rej.status);
    expect(rej.body.status).toBe('rejected');
    const again = await req('POST', '/couriers/register', customer.token, {
      vehicleType: 'car',
      coverageAreas: ['صفط زريق'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(again.status);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.status).toBe('pending_approval');
    expect(again.body.vehicleType).toBe('car');
    expect(again.body.coverageAreas).toEqual(['صفط زريق']);
  }, 180000);

  it('F32-3: a rejected courier who re-registers keeps his company affiliation', async () => {
    const customer = await freshCustomer();
    const admin = await ownerToken();
    const first = await req('POST', '/couriers/register', customer.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      company: 'شركة النيل',
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(first.status);
    expect(first.body.affiliationLabel).toBe('شركة النيل');
    const rej = await req(
      'PATCH',
      `/couriers/${first.body.id}/reject`,
      admin,
      {},
    );
    expect([200, 201]).toContain(rej.status);
    expect(rej.body.status).toBe('rejected');
    // Re-apply in the join-form shape (no company field at all):
    // the affiliation survives — only a field the new form carries
    // is overwritten, like vehicle/coverage.
    const again = await req('POST', '/couriers/register', customer.token, {
      vehicleType: 'car',
      coverageAreas: ['صفط زريق'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(again.status);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.status).toBe('pending_approval');
    expect(again.body.company).toBe('شركة النيل');
    expect(again.body.affiliationLabel).toBe('شركة النيل');
  }, 180000);

  it('affiliation: company at register shows «شركة X»; owner can set/clear it; empty means «حر»', async () => {
    const withCompany = await freshCourier({ company: 'شركة التوصيل السريع' });
    const me1 = await req('GET', '/couriers/me', withCompany.token);
    expect(me1.status).toBe(200);
    expect(me1.body.company).toBe('شركة التوصيل السريع');
    expect(me1.body.affiliationLabel).toBe('شركة التوصيل السريع');
    const admin = await ownerToken();
    const cleared = await req(
      'PATCH',
      `/couriers/${withCompany.courierId}`,
      admin,
      { company: '' },
    );
    expect([200, 201]).toContain(cleared.status);
    expect(cleared.body.affiliationLabel).toBe('حر');
    const set = await req(
      'PATCH',
      `/couriers/${withCompany.courierId}`,
      admin,
      { company: 'شركة النيل' },
    );
    expect([200, 201]).toContain(set.status);
    expect(set.body.affiliationLabel).toBe('شركة النيل');
    // A company name that already starts with «شركة» is not doubled.
    const set2 = await req(
      'PATCH',
      `/couriers/${withCompany.courierId}`,
      admin,
      { company: 'شركة النيل' },
    );
    expect(set2.body.affiliationLabel).toBe('شركة النيل');
    const free = await freshCourier();
    const me2 = await req('GET', '/couriers/me', free.token);
    expect(me2.body.company).toBeNull();
    expect(me2.body.affiliationLabel).toBe('حر');
  }, 180000);

  it('F32-3: owner PATCH without company keeps the affiliation; explicit empty still clears it', async () => {
    const withCompany = await freshCourier({ company: 'شركة التوصيل السريع' });
    const admin = await ownerToken();
    // Vehicle-only correction: affiliation must survive (PATCH is partial).
    const vOnly = await req(
      'PATCH',
      `/couriers/${withCompany.courierId}`,
      admin,
      { vehicleType: 'car' },
    );
    expect([200, 201]).toContain(vOnly.status);
    expect(vOnly.body.vehicleType).toBe('car');
    expect(vOnly.body.company).toBe('شركة التوصيل السريع');
    expect(vOnly.body.affiliationLabel).toBe('شركة التوصيل السريع');
    // Coverage-only correction: same.
    const cOnly = await req(
      'PATCH',
      `/couriers/${withCompany.courierId}`,
      admin,
      { coverageAreas: ['صفط زريق'] },
    );
    expect([200, 201]).toContain(cOnly.status);
    expect(cOnly.body.coverageAreas).toEqual(['صفط زريق']);
    expect(cOnly.body.company).toBe('شركة التوصيل السريع');
    expect(cOnly.body.affiliationLabel).toBe('شركة التوصيل السريع');
    // Explicit empty still clears it → freelance.
    const cleared = await req(
      'PATCH',
      `/couriers/${withCompany.courierId}`,
      admin,
      { company: '' },
    );
    expect([200, 201]).toContain(cleared.status);
    expect(cleared.body.affiliationLabel).toBe('حر');
  }, 180000);
});

describe('F32 courier-deep — pool rules', () => {
  it('an UNCONFIRMED delivery order creates NO pool task', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    expect(order.status).toBe('new');
    const inPool = (await pool(courier.token)).filter(
      (d: ApiRow) =>
        d.orderId === order.id || (d.groupOrderIds ?? []).includes(order.id),
    );
    expect(inPool.length).toBe(0);
    expect(await taskForOrder(admin, order.id)).toBeUndefined();
  }, 180000);

  it('a CONFIRMED pickup order creates NO pool task (pickup needs no courier)', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer.token, vendor.id, product.id, {
      deliveryType: 'pickup',
    });
    await confirmCod(order.id, vTok);
    const inPool = (await pool(courier.token)).filter(
      (d: ApiRow) =>
        d.orderId === order.id || (d.groupOrderIds ?? []).includes(order.id),
    );
    expect(inPool.length).toBe(0);
    expect(await taskForOrder(admin, order.id)).toBeUndefined();
  }, 180000);

  it('a CONFIRMED delivery order appears in the pool with the zone fee', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    await confirmCod(order.id, vTok);
    const task = mustRow(await taskForOrder(admin, order.id));
    expect(task).toBeTruthy();
    expect(task.status).toBe('pending');
    expect(Number(task.fee)).toBe(Number(order.cashOnDeliveryFee));
    expect(Number(task.fee)).toBeGreaterThan(0);
    // City rate: the seeded default delivery fee for ديرب نجم is 15.
    expect(Number(task.fee)).toBe(15);
    const inPool = (await pool(courier.token)).filter(
      (d: ApiRow) => d.id === task.id,
    );
    expect(inPool.length).toBe(1);
    expect(inPool[0].isPickup).toBe(false);
    expect(inPool[0].fee).toBe(15);
  }, 180000);

  it('an approved courier with an INCOMPLETE profile sees no pool until he completes it (D3 path)', async () => {
    const customer = await freshCustomer();
    const admin = await ownerToken();
    const reg = await req('POST', '/couriers/register', customer.token, {
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(reg.status);
    const ap = await req(
      'PATCH',
      `/couriers/${reg.body.id}/approve`,
      admin,
      {},
    );
    expect(ap.status).toBe(200);
    const blocked = await req('GET', '/deliveries/pool', customer.token);
    expect(blocked.status).toBe(403);
    expect(JSON.stringify(blocked.body)).toMatch(/بيانات التوصيل/);
    // D3: the vehicle + coverage edit unblocks the pool.
    const saved = await req('PATCH', '/couriers/me', customer.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
    });
    expect([200, 201]).toContain(saved.status);
    expect(saved.body.vehicleType).toBe('motorcycle');
    expect(saved.body.coverageAreas).toEqual(['ديرب نجم']);
    const p = await pool(customer.token);
    expect(Array.isArray(p)).toBe(true);
  }, 180000);

  it('a task offered to courier A is invisible to courier B, and B cannot accept it', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const a = await freshCourier();
    const b = await freshCourier();
    const admin = await ownerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    await confirmCod(order.id, vTok);
    const task = mustRow(await taskForOrder(admin, order.id));
    expect(task).toBeTruthy();
    const offered = await req('POST', `/deliveries/${task.id}/assign`, admin, {
      courierId: a.courierId,
    });
    expect([200, 201]).toContain(offered.status);
    expect(offered.body.courierId).toBe(a.courierId);
    const bPool = (await pool(b.token)).filter((d: ApiRow) => d.id === task.id);
    expect(bPool.length).toBe(0);
    const bAccept = await req('POST', `/deliveries/${task.id}/accept`, b.token);
    expect([403, 409]).toContain(bAccept.status);
    const aPool = (await pool(a.token)).filter((d: ApiRow) => d.id === task.id);
    expect(aPool.length).toBe(1);
  }, 180000);

  it('a refused task goes back to the pool but never to the refuser', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const a = await freshCourier();
    const b = await freshCourier();
    const admin = await ownerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    await confirmCod(order.id, vTok);
    const task = mustRow(await taskForOrder(admin, order.id));
    expect(task).toBeTruthy();
    await req('POST', `/deliveries/${task.id}/assign`, admin, {
      courierId: a.courierId,
    });
    const rej = await req('POST', `/deliveries/${task.id}/reject`, a.token);
    expect([200, 201]).toContain(rej.status);
    const after = mustRow(await taskForOrder(admin, order.id));
    expect(after.status).toBe('pending');
    expect(after.courierId ?? null).toBeNull();
    expect(
      (await pool(a.token)).filter((d: ApiRow) => d.id === task.id).length,
    ).toBe(0);
    expect(
      (await pool(b.token)).filter((d: ApiRow) => d.id === task.id).length,
    ).toBe(1);
  }, 180000);
});

describe('F32 courier-deep — accept (assign-only) + lifecycle + earnings', () => {
  it('accept assigns only: courier busy, order NOT delivered; a second accept conflicts', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const other = await freshCourier();
    const admin = await ownerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    await confirmCod(order.id, vTok);
    const task = mustRow(await taskForOrder(admin, order.id));
    const acc = await req(
      'POST',
      `/deliveries/${task.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    expect(acc.body.status).toBe('accepted');
    expect(acc.body.courierId).toBe(courier.courierId);
    // Accept is assign-only: the order is still confirmed, not delivered.
    const ord = await req('GET', `/orders/${order.id}`, admin);
    expect(ord.body.status).toBe('confirmed');
    const me = await req('GET', '/couriers/me', courier.token);
    expect(me.body.availability).toBe('busy');
    // Second courier cannot take the same task; the holder cannot take a second one.
    const second = await req(
      'POST',
      `/deliveries/${task.id}/accept`,
      other.token,
    );
    expect([403, 409]).toContain(second.status);
    const order2 = await makeOrder(customer.token, vendor.id, product.id);
    await confirmCod(order2.id, vTok);
    const task2 = mustRow(await taskForOrder(admin, order2.id));
    const busy = await req(
      'POST',
      `/deliveries/${task2.id}/accept`,
      courier.token,
    );
    expect(busy.status).toBe(409);
  }, 180000);

  it('picked_up -> on_way -> delivered frees the courier and delivers the order', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    await confirmCod(order.id, vTok);
    const task = mustRow(await taskForOrder(admin, order.id));
    await req('POST', `/deliveries/${task.id}/accept`, courier.token);
    for (const st of ['picked_up', 'on_way']) {
      const r = await req(
        'PATCH',
        `/deliveries/${task.id}/status`,
        courier.token,
        { status: st },
      );
      expect([200, 201]).toContain(r.status);
      expect(r.body.status).toBe(st);
      const ord = await req('GET', `/orders/${order.id}`, admin);
      expect(ord.body.status).not.toBe('delivered');
    }
    // «تم التسليم» طلب تسليم فقط: المهمة لسه on_way والطلب مش
    // delivered والمندوب لسه مشغول — كود العميل (OTP) هو التأكيد.
    const done = await req(
      'PATCH',
      `/deliveries/${task.id}/status`,
      courier.token,
      { status: 'delivered' },
    );
    expect([200, 201]).toContain(done.status);
    expect(done.body.handoverPending).toBe(true);
    expect(done.body.status).toBe('on_way');
    const ordPending = await req('GET', `/orders/${order.id}`, admin);
    expect(ordPending.body.status).not.toBe('delivered');
    const mine0 = await req('GET', '/deliveries/my-orders', customer.token);
    const myD = mustRow(
      asRows(asRows(mine0.body)).find((d) => d.id === task.id),
    );
    expect(myD?.deliveryCodeSet).toBe(true);
    const conf = await req(
      'POST',
      `/deliveries/${task.id}/confirm-code`,
      customer.token,
      { code: String(myD.deliveryCode) },
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('delivered');
    const ord = await req('GET', `/orders/${order.id}`, admin);
    expect(ord.body.status).toBe('delivered');
    const me = await req('GET', '/couriers/me', courier.token);
    expect(me.body.availability).toBe('available');
    const mine = await req('GET', '/deliveries/mine', courier.token);
    expect(mine.status).toBe(200);
    const rows = Array.isArray(mine.body)
      ? asRows(mine.body)
      : (mine.body.items ?? []);
    expect(
      asRows(rows).some(
        (d: ApiRow) => d.id === task.id && d.status === 'delivered',
      ),
    ).toBe(true);
  }, 180000);

  it('earnings («أرباحي») are zero before any delivery and exact after one', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const vTok = await vendorToken();
    // Zeros: a fresh courier's report is empty and totals are 0.
    const zero = await earnings(courier.token);
    expect(zero.lines.length).toBe(0);
    expect(Number(zero.totals.count)).toBe(0);
    expect(Number(zero.totals.paid)).toBe(0);
    expect(Number(zero.totals.hold)).toBe(0);
    expect(Number(zero.totals.gross)).toBe(0);
    // One accepted (not yet delivered) task: hold = fee, paid = 0.
    const order = await makeOrder(customer.token, vendor.id, product.id);
    await confirmCod(order.id, vTok);
    const task = mustRow(await taskForOrder(admin, order.id));
    await req('POST', `/deliveries/${task.id}/accept`, courier.token);
    const held = await earnings(courier.token);
    expect(held.lines.length).toBe(1);
    expect(String(held.lines[0].kind)).toBe('delivery');
    expect(String(held.lines[0].bucket)).toBe('pending');
    expect(Number(held.totals.paid)).toBe(0);
    expect(Number(held.totals.hold)).toBe(15);
    // Delivered (مراحل بالترتيب + كود العميل): paid = fee, hold = 0,
    // line bucket sold.
    for (const st of ['picked_up', 'on_way', 'delivered']) {
      const step = await req(
        'PATCH',
        `/deliveries/${task.id}/status`,
        courier.token,
        { status: st },
      );
      expect([200, 201]).toContain(step.status);
    }
    const mine = await req('GET', '/deliveries/my-orders', customer.token);
    const myD = mustRow(
      asRows(asRows(mine.body)).find((d) => d.id === task.id),
    );
    expect(myD?.deliveryCodeSet).toBe(true);
    const conf = await req(
      'POST',
      `/deliveries/${task.id}/confirm-code`,
      customer.token,
      { code: String(myD.deliveryCode) },
    );
    expect([200, 201]).toContain(conf.status);
    expect(conf.body.status).toBe('delivered');
    const paid = await earnings(courier.token);
    expect(paid.lines.length).toBe(1);
    expect(String(paid.lines[0].bucket)).toBe('sold');
    expect(Number(paid.lines[0].amount)).toBe(15);
    expect(Number(paid.totals.paid)).toBe(15);
    expect(Number(paid.totals.hold)).toBe(0);
    expect(Number(paid.totals.gross)).toBe(15);
    // Scoping: another courier's report does not see this delivery.
    const other = await freshCourier();
    const otherRep = await earnings(other.token);
    expect(otherRep.lines.length).toBe(0);
    expect(Number(otherRep.totals.paid)).toBe(0);
  }, 180000);

  it('vehicle + coverage edit (D3) round-trips and never wipes the other field', async () => {
    const courier = await freshCourier();
    const v = await req('PATCH', '/couriers/me', courier.token, {
      vehicleType: 'car',
    });
    expect([200, 201]).toContain(v.status);
    expect(v.body.vehicleType).toBe('car');
    expect(v.body.coverageAreas).toEqual(['ديرب نجم']);
    const c = await req('PATCH', '/couriers/me', courier.token, {
      coverageAreas: ['صفط زريق', 'بهنيا'],
    });
    expect([200, 201]).toContain(c.status);
    expect(c.body.coverageAreas).toEqual(['صفط زريق', 'بهنيا']);
    expect(c.body.vehicleType).toBe('car');
    const me = await req('GET', '/couriers/me', courier.token);
    expect(me.body.vehicleType).toBe('car');
    expect(me.body.coverageAreas).toEqual(['صفط زريق', 'بهنيا']);
    expect(me.body.vehicleTypeLabelAr).toBeTruthy();
  }, 180000);

  it('GPS: approved courier posts a live position and reads it back', async () => {
    const courier = await freshCourier();
    const posted = await req('POST', '/couriers/me/location', courier.token, {
      lat: 30.7515,
      lng: 31.4574,
      accuracy: 10,
    });
    expect([200, 201]).toContain(posted.status);
    expect(Number(posted.body.lat)).toBe(30.7515);
    expect(posted.body.lastLocationAt).toBeTruthy();
    const back = await req('GET', '/couriers/me/location', courier.token);
    expect(back.status).toBe(200);
    expect(back.body.hasLocation).toBe(true);
    expect(Number(back.body.lat)).toBe(30.7515);
    const me = await req('GET', '/couriers/me', courier.token);
    expect(typeof me.body.lat).toBe('number');
    expect(typeof me.body.lng).toBe('number');
  }, 180000);
});

describe('F32 courier-deep — cancel detaches the task + frees the courier', () => {
  it('POST /cancel after accept: task cancelled, courierId null, courier free, gone from pool', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    await confirmCod(order.id, vTok);
    const task = mustRow(await taskForOrder(admin, order.id));
    await req('POST', `/deliveries/${task.id}/accept`, courier.token);
    const cancel = await req(
      'POST',
      `/orders/${order.id}/cancel`,
      customer.token,
      { reason: 'F32 probe' },
    );
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.status).toBe('cancelled');
    const after = mustRow(await taskForOrder(admin, order.id));
    expect(after.status).toBe('cancelled');
    expect(after.courierId ?? null).toBeNull();
    const me = await req('GET', '/couriers/me', courier.token);
    expect(me.body.availability).toBe('available');
    expect(
      (await pool(courier.token)).filter((d: ApiRow) => d.id === task.id)
        .length,
    ).toBe(0);
  }, 180000);

  it('PATCH-cancel after accept: same detach + free (mirrors POST /cancel)', async () => {
    const { vendor, product } = await seededRestaurant();
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const vTok = await vendorToken();
    const order = await makeOrder(customer.token, vendor.id, product.id);
    await confirmCod(order.id, vTok);
    const task = mustRow(await taskForOrder(admin, order.id));
    await req('POST', `/deliveries/${task.id}/accept`, courier.token);
    const cancel = await req('PATCH', `/orders/${order.id}/status`, vTok, {
      status: 'cancelled',
    });
    expect([200, 201]).toContain(cancel.status);
    expect(cancel.body.status).toBe('cancelled');
    const after = mustRow(await taskForOrder(admin, order.id));
    expect(after.status).toBe('cancelled');
    expect(after.courierId ?? null).toBeNull();
    const me = await req('GET', '/couriers/me', courier.token);
    expect(me.body.availability).toBe('available');
  }, 180000);

  it('NEAR group: cancelling the anchor moves the single fee to the next member and the job survives; cancelling the last member cancels the job and frees the courier', async () => {
    const va = await freshVendor('A');
    const vb = await freshVendor('B');
    const customer = await freshCustomer();
    const courier = await freshCourier();
    const admin = await ownerToken();
    const groupId = `GRP-F32-${Date.now()}`;
    const o1 = await makeOrder(customer.token, va.vendorId, va.productId, {
      groupId,
    });
    const o2 = await makeOrder(customer.token, vb.vendorId, vb.productId, {
      groupId,
    });
    // Confirm both: the second joins the first's job (ONE trip, ONE fee).
    await confirmCod(o1.id, admin);
    await confirmCod(o2.id, admin);
    const job = mustRow(await taskForOrder(admin, o1.id));
    expect(job).toBeTruthy();
    expect(job.groupOrderIds).toEqual(expect.arrayContaining([o1.id, o2.id]));
    expect(job.groupOrderIds.length).toBe(2);
    expect(Number(job.fee)).toBe(15);
    const o2Before = await req('GET', `/orders/${o2.id}`, admin);
    expect(Number(o2Before.body.cashOnDeliveryFee)).toBe(0);
    // Courier takes the shared job.
    const acc = await req(
      'POST',
      `/deliveries/${job.id}/accept`,
      courier.token,
    );
    expect([200, 201]).toContain(acc.status);
    // Cancel the anchor (fee carrier): job survives, fee moves to o2,
    // courier stays busy on the remaining member.
    const cx1 = await req('POST', `/orders/${o1.id}/cancel`, customer.token, {
      reason: 'F32 group probe',
    });
    expect([200, 201]).toContain(cx1.status);
    const jobAfter1 = mustRow(await taskForOrder(admin, o2.id));
    expect(jobAfter1).toBeTruthy();
    expect(jobAfter1.id).toBe(job.id);
    expect(['accepted', 'picked_up', 'on_way']).toContain(jobAfter1.status);
    expect(jobAfter1.groupOrderIds).toEqual([o2.id]);
    expect(jobAfter1.courierId).toBe(courier.courierId);
    const o2After = await req('GET', `/orders/${o2.id}`, admin);
    expect(Number(o2After.body.cashOnDeliveryFee)).toBe(15);
    expect(Number(o2After.body.deliveryFee)).toBe(15);
    const meBusy = await req('GET', '/couriers/me', courier.token);
    expect(meBusy.body.availability).toBe('busy');
    // Cancel the last member: the job is cancelled and the courier freed.
    const cx2 = await req('POST', `/orders/${o2.id}/cancel`, customer.token, {
      reason: 'F32 group probe 2',
    });
    expect([200, 201]).toContain(cx2.status);
    const jobAfter2 = mustRow(await taskForOrder(admin, o2.id));
    expect(jobAfter2.status).toBe('cancelled');
    expect(jobAfter2.courierId ?? null).toBeNull();
    const meFree = await req('GET', '/couriers/me', courier.token);
    expect(meFree.body.availability).toBe('available');
  }, 180000);
});
