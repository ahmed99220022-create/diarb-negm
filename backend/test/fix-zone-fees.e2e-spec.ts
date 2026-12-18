// Typed view of the JSON this spec reads back from the API: every
// field the assertions below touch, with the type they rely on.
type ApiBody = {
  [key: string]: unknown;
  body: ApiBody;
  cashOnDeliveryFee: number;
  cells: ApiBody[];
  code: string;
  courierCount: number;
  deliveryFee: number;
  destinationZoneId: string;
  directionsUrl: string;
  fee: number;
  feeSource: string;
  id: string;
  instructionsAr: string;
  key: string;
  lat: number;
  legs: ApiBody[];
  lng: number;
  locationComplete: boolean;
  orderId: string;
  originZoneId: string;
  pickupInfo: ApiBody;
  productId: string;
  sameZoneFee: number;
  singleTrip: boolean;
  slug: string;
  status: string;
  token: string;
  totalFee: number;
  value: ApiBody;
  vendorArea: string;
  vendorId: string;
  zones: ApiBody[];
};

// find() can miss: fail loudly here instead of dereferencing undefined
// later (the specs assert these rows exist right after looking them up).
const must = <T>(value: T | undefined, label = 'expected row'): T => {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
};
// Zone-to-zone delivery fees + vendor location at registration +
// per-vendor pickup at checkout (Ahmed 2026-12-08 11:11 + 11:12).
//
// Tests the REAL built API over HTTP (http://localhost:3000 by
// default, or $API_BASE) — the same surface the published app talks
// to. The local API must be running first (run-all.sh boots it, like
// test-e2e.py requires). Same pattern as
// fix-subscription-grace.e2e-spec.ts: OWNER_PASSWORD +
// SEED_DEFAULT_PASSWORD come from env vars (R35 D-40 — never a
// hardcoded literal).
//
// 1. Matrix surface: the fresh seed backfills the city row 15/25/35/45
//    (GET /delivery-fees/matrix is public); the owner sets a cell
//    (near → far = 40) and reads it back; invalid zones are 400; a
//    non-owner is 403; deleting the cell restores the fallback.
// 2. Same-zone fee: the seed plants same_zone_delivery_fee {fee: 10};
//    the owner sets 12 and reads it back; invalid shapes are 400.
// 3. Quote: same-village (بهنيا → بهنيا) 10; village → city 35
//    (reverse of the city → far cell); city → near 25 (matrix);
//    near → far after the cell is set 40; after the cell is deleted
//    the pair falls back to the city → far fee 35.
// 4. Orders: a same-village delivery order pays 10; a pickup order
//    pays 0, carries pickupInfo (vendor area + directions link +
//    instructions), and — even after the vendor confirms it — never
//    appears in the courier pool; a confirmed delivery order appears
//    in the pool with the route fee (35 for بهنيا → ديرب نجم).
// 5. Registration: a vendor join without area/lat/lng is 400; with
//    them the vendor is saved with locationComplete true and the pin
//    is used as the fee origin (the same-village quote proves it).
const BASE = process.env.API_BASE || 'http://localhost:3000';

async function get(path: string, token?: string, base: string = BASE) {
  const res = await fetch(base + path, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const body = (await res.json().catch(() => ({}))) as ApiBody;
  return { status: res.status, body };
}

async function req(
  method: string,
  path: string,
  token?: string,
  payload?: unknown,
  base: string = BASE,
) {
  const res = await fetch(base + path, {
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

const ownerTokens = new Map<string, string>();
async function ownerToken(base: string = BASE): Promise<string> {
  const cached = ownerTokens.get(base);
  if (cached) return cached;
  const ownerPassword = process.env.OWNER_PASSWORD;
  if (!ownerPassword)
    throw new Error('OWNER_PASSWORD env var is required (R35 D-40)');
  const { status, body } = await req(
    'POST',
    '/auth/login',
    undefined,
    {
      phone: '01000000000',
      password: ownerPassword,
    },
    base,
  );
  expect([200, 201]).toContain(status);
  expect(body.token).toBeTruthy();
  ownerTokens.set(base, body.token);
  return body.token;
}

let phoneSeq = 0;
async function freshCustomer(base: string = BASE) {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req(
    'POST',
    '/auth/register',
    undefined,
    {
      phone,
      password: 'TestPass2026!',
      fullName: 'ZONE test user عام',
    },
    base,
  );
  expect(status).toBe(201);
  expect(body.code).toBeTruthy();
  const v = await req(
    'POST',
    '/auth/verify-phone',
    undefined,
    { phone, code: body.code },
    base,
  );
  expect([200, 201]).toContain(v.status);
  expect(v.body.token).toBeTruthy();
  return { id: body.id, phone, token: v.body.token };
}

// S4b — a name is mandatory with every number, so the fixture
// carries names too (same shape as the R63 fixture).
const ZONE_DETAILS = {
  bankAccount: 'EG001234567890123456789',
  bankAccountName: 'محمد أحمد علي حسن',
  bankName: 'البنك الأهلي المصري',
  wallets: { vodafone: '01001234567', etisalat: '01111234567' },
  walletNames: { vodafone: 'محمد أحمد علي حسن', etisalat: 'محمد أحمد علي حسن' },
  instapay: 'zone@instapay',
  instapayName: 'محمد أحمد علي حسن',
};

/** A probe vendor with a registered place (area + pin), approved,
 *  with payment details and one 100-EGP product. The pin is the
 *  fee origin: «بهنيا» + the far-centroid pin, «صفط زريق» + the
 *  near pin, «ديرب نجم» + the city pin. */
async function makeZoneVendor(
  owner: { id: string; token: string },
  tag: string,
  area: string,
  lat: number,
  lng: number,
  base: string = BASE,
): Promise<{ vendorId: string; productId: string }> {
  const cats = await get('/categories', undefined, base);
  expect(cats.status).toBe(200);
  const rest = must(
    (cats.body as unknown as ApiBody[]).find(
      (c: ApiBody) => c.slug === 'restaurants',
    ),
    'rest',
  );
  expect(rest).toBeTruthy();
  const name = `نشاط رسوم مناطق ${tag} ` + Date.now();
  const { status, body } = await req(
    'POST',
    '/vendors',
    owner.token,
    {
      nameAr: name,
      categoryId: rest.id,
      city: 'ديرب نجم',
      area,
      lat,
      lng,
    },
    base,
  );
  expect([200, 201]).toContain(status);
  const vendorId = body.id;
  const admin = await ownerToken(base);
  const ap = await req(
    'POST',
    `/vendors/${vendorId}/approve`,
    admin,
    {
      amountMonthly: 500,
      commissionPercent: 10,
    },
    base,
  );
  expect([200, 201]).toContain(ap.status);
  // «ادفع الاشتراك الأول قبل النشر» (أحمد 2026-12-09): التاجر الجديد لا ينشر
  // منتجًا قبل تأكيد دفع أول اشتراك — المالك يسمح بالنشر الأول هنا عشان
  // الاختبار يختبر رسوم المناطق مش البوابة.
  const allow = await req(
    'POST',
    `/subscriptions/vendor/${vendorId}/grant-trial`,
    admin,
    { days: 365 },
    base,
  );
  expect([200, 201]).toContain(allow.status);
  const pd = await req(
    'PATCH',
    `/vendors/${vendorId}/payment-details`,
    owner.token,
    {
      paymentDetails: ZONE_DETAILS,
    },
    base,
  );
  expect(pd.status).toBe(200);
  const prod = await req(
    'POST',
    `/vendors/${vendorId}/products`,
    owner.token,
    {
      description: 'وصف منتج اختبار',
      nameAr: 'منتج اختبار رسوم مناطق',
      categoryId: rest.id,
      price: 100,
      stock: 100000,
    },
    base,
  );
  expect([200, 201]).toContain(prod.status);
  return { vendorId, productId: prod.body.id };
}

async function quote(
  token: string,
  vendorIds: string[],
  place: string,
  base: string = BASE,
) {
  const r = await req(
    'POST',
    '/delivery-fees/quote',
    token,
    { vendorIds, place },
    base,
  );
  // POST endpoints answer 201 by default (Nest) — accept either.
  expect([200, 201]).toContain(r.status);
  return r.body;
}

async function makeOrder(
  token: string,
  vendorId: string,
  productId: string,
  place: string,
  deliveryType: 'delivery' | 'pickup',
  base: string = BASE,
) {
  const { status, body } = await req(
    'POST',
    '/orders',
    token,
    {
      vendorId,
      items: [{ productId, quantity: 1 }],
      deliveryType,
      paymentMethod: 'cash_on_delivery',
      place,
    },
    base,
  );
  expect([200, 201]).toContain(status);
  expect(body.id).toBeTruthy();
  return body;
}

async function getSameZoneFee(
  token: string,
  base: string = BASE,
): Promise<number | null> {
  const cfg = await get('/admin/config', token, base);
  expect(cfg.status).toBe(200);
  const row = (cfg.body as unknown as ApiBody[]).find(
    (r: ApiBody) => r.key === 'same_zone_delivery_fee',
  );
  return row ? Number(row.value?.fee) : null;
}

async function setSameZoneFee(
  token: string,
  fee: unknown,
  base: string = BASE,
) {
  return req(
    'POST',
    '/admin/config',
    token,
    { key: 'same_zone_delivery_fee', value: { fee } },
    base,
  );
}

describe('ZONE-1 — matrix surface (owner-only, validated, persisted)', () => {
  it('fresh seed backfills the city row 15/25/35/45; owner sets (near → far) = 40, reads it back, deletes it', async () => {
    const admin = await ownerToken();
    const pub = await get('/delivery-fees/matrix');
    expect(pub.status).toBe(200);
    expect(pub.body.sameZoneFee).toBe(10);
    const zones = pub.body.zones;
    expect(zones.map((z) => z.id)).toEqual([
      'z-city',
      'z-near',
      'z-far',
      'z-hamlet',
    ]);
    const cells = pub.body.cells;
    const cityRow = new Map(
      cells
        .filter((c) => c.originZoneId === 'z-city')
        .map((c) => [c.destinationZoneId, Number(c.fee)]),
    );
    expect(cityRow.get('z-city')).toBe(15);
    expect(cityRow.get('z-near')).toBe(25);
    expect(cityRow.get('z-far')).toBe(35);
    expect(cityRow.get('z-hamlet')).toBe(45);

    let cellId: string | undefined;
    try {
      // Invalid zones are 400; a non-owner is 403.
      expect(
        (
          await req('POST', '/admin/delivery-fee-matrix', admin, {
            originZoneId: 'z-nope',
            destinationZoneId: 'z-far',
            fee: 40,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await req('POST', '/admin/delivery-fee-matrix', admin, {
            originZoneId: 'z-near',
            destinationZoneId: 'z-far',
            fee: -1,
          })
        ).status,
      ).toBe(400);
      const customer = await freshCustomer();
      expect(
        (
          await req('POST', '/admin/delivery-fee-matrix', customer.token, {
            originZoneId: 'z-near',
            destinationZoneId: 'z-far',
            fee: 40,
          })
        ).status,
      ).toBe(403);

      const set = await req('POST', '/admin/delivery-fee-matrix', admin, {
        originZoneId: 'z-near',
        destinationZoneId: 'z-far',
        fee: 40,
      });
      expect([200, 201]).toContain(set.status);
      cellId = set.body.id;
      expect(cellId).toBeTruthy();
      // The set persists: a fresh read shows the cell.
      const after = await get('/delivery-fees/matrix');
      const row = must(
        after.body.cells.find(
          (c) => c.originZoneId === 'z-near' && c.destinationZoneId === 'z-far',
        ),
        'row',
      );
      expect(row).toBeTruthy();
      expect(Number(row.fee)).toBe(40);
    } finally {
      if (cellId) {
        const del = await req(
          'DELETE',
          `/admin/delivery-fee-matrix/${cellId}`,
          admin,
        );
        expect([200, 201]).toContain(del.status);
        const after = await get('/delivery-fees/matrix');
        expect(
          after.body.cells.find(
            (c) =>
              c.originZoneId === 'z-near' && c.destinationZoneId === 'z-far',
          ),
        ).toBeUndefined();
      }
    }
  });
});

describe('ZONE-2 — same-zone fee (owner-settable, default 10)', () => {
  it('seeded default is 10; owner sets 12 and reads it back; invalid rejected; customer 403', async () => {
    const admin = await ownerToken();
    try {
      expect(await getSameZoneFee(admin)).toBe(10);
      const set = await setSameZoneFee(admin, 12);
      expect([200, 201]).toContain(set.status);
      expect(await getSameZoneFee(admin)).toBe(12);
      for (const bad of [-1, '12', null]) {
        expect((await setSameZoneFee(admin, bad)).status).toBe(400);
      }
      // A fractional fee (12.5 EGP) IS valid money here — same rule as
      // default_delivery_fee and the matrix cells (@IsNumber + @Min(0),
      // decimal(10,2) column): only non-numbers and negatives are 400.
      const frac = await setSameZoneFee(admin, 12.5);
      expect([200, 201]).toContain(frac.status);
      expect(await getSameZoneFee(admin)).toBe(12.5);
      expect(
        (
          await req('POST', '/admin/config', admin, {
            key: 'same_zone_delivery_fee',
            value: {},
          })
        ).status,
      ).toBe(400);
      expect(await getSameZoneFee(admin)).toBe(12.5);
      const customer = await freshCustomer();
      expect((await setSameZoneFee(customer.token, 10)).status).toBe(403);
      expect(await getSameZoneFee(admin)).toBe(12.5);
    } finally {
      const r = await setSameZoneFee(admin, 10);
      expect([200, 201]).toContain(r.status);
      expect(await getSameZoneFee(admin)).toBe(10);
    }
  });
});

describe('ZONE-3 — quotes follow the origin → destination pair', () => {
  let customer: { token: string };
  let village: { vendorId: string; productId: string };
  let near: { vendorId: string; productId: string };
  let city: { vendorId: string; productId: string };

  beforeAll(async () => {
    customer = await freshCustomer();
    village = await makeZoneVendor(
      await freshCustomer(),
      'بهنيا',
      'بهنيا',
      30.85,
      31.55,
    );
    near = await makeZoneVendor(
      await freshCustomer(),
      'صفط',
      'صفط زريق',
      30.78,
      31.48,
    );
    city = await makeZoneVendor(
      await freshCustomer(),
      'مدينة',
      'ديرب نجم',
      30.751545,
      31.457491,
    );
  });

  it('same village → same village is the cheapest (10); village → city is the reverse cell (35); city → near is the matrix (25)', async () => {
    const same = await quote(customer.token, [village.vendorId], 'بهنيا');
    expect(Number(same.totalFee)).toBe(10);
    expect(same.legs[0].feeSource).toBe('same-zone');

    const toCity = await quote(customer.token, [village.vendorId], 'ديرب نجم');
    expect(Number(toCity.totalFee)).toBe(35);
    expect(toCity.legs[0].feeSource).toBe('reverse');

    const cityNear = await quote(customer.token, [city.vendorId], 'صفط زريق');
    expect(Number(cityNear.totalFee)).toBe(25);
    expect(cityNear.legs[0].feeSource).toBe('matrix');
  });

  it('an owner-set (near → far) = 40 cell prices that pair; deleting it falls back to the city → far fee (35)', async () => {
    const admin = await ownerToken();
    const set = await req('POST', '/admin/delivery-fee-matrix', admin, {
      originZoneId: 'z-near',
      destinationZoneId: 'z-far',
      fee: 40,
    });
    expect([200, 201]).toContain(set.status);
    const cellId = set.body.id;
    try {
      const priced = await quote(customer.token, [near.vendorId], 'بهنيا');
      expect(Number(priced.totalFee)).toBe(40);
      expect(priced.legs[0].feeSource).toBe('matrix');
    } finally {
      const del = await req(
        'DELETE',
        `/admin/delivery-fee-matrix/${cellId}`,
        admin,
      );
      expect([200, 201]).toContain(del.status);
    }
    const fallback = await quote(customer.token, [near.vendorId], 'بهنيا');
    expect(Number(fallback.totalFee)).toBe(35);
    expect(fallback.legs[0].feeSource).toBe('fallback');
  });

  it('multi-vendor cart: each leg carries its own origin fee and the total is the sum', async () => {
    const q = await quote(
      customer.token,
      [near.vendorId, village.vendorId],
      'بهنيا',
    );
    expect(q.singleTrip).toBe(false);
    expect(q.courierCount).toBe(2);
    // near → far falls back to city → far (35); far → far is same-zone (10).
    expect(q.legs.map((l: ApiBody) => Number(l.fee))).toEqual([35, 10]);
    expect(Number(q.totalFee)).toBe(45);
  });
});

describe('ZONE-4 — orders, pickup, and the courier pool', () => {
  let customer: { token: string };
  let village: { vendorId: string; productId: string };
  let villageOwner: { id: string; token: string };

  beforeAll(async () => {
    customer = await freshCustomer();
    villageOwner = await freshCustomer();
    village = await makeZoneVendor(
      villageOwner,
      'بهنيا-طلب',
      'بهنيا',
      30.85,
      31.55,
    );
  });

  it('same-village delivery order pays 10; a confirmed delivery order enters the pool with the route fee', async () => {
    const admin = await ownerToken();
    // Village → city: the reverse fee (35) reaches the courier task.
    const order = await makeOrder(
      customer.token,
      village.vendorId,
      village.productId,
      'ديرب نجم',
      'delivery',
    );
    expect(Number(order.cashOnDeliveryFee)).toBe(35);
    const pool = async () => {
      const p = await get('/deliveries/pool', admin);
      expect(p.status).toBe(200);
      // Absence is asserted before confirmation: return it as-is.
      return (p.body as unknown as ApiBody[]).find(
        (d) => d.orderId === order.id,
      );
    };
    expect(await pool()).toBeUndefined();
    const acc = await req(
      'PATCH',
      `/orders/${order.id}/status`,
      villageOwner.token,
      { status: 'confirmed' },
    );
    expect([200, 201]).toContain(acc.status);
    const task = await pool();
    expect(task).toBeTruthy();
    expect(Number(task?.fee)).toBe(35);
    // Same-village order: the 10-EGP same-zone fee.
    const same = await makeOrder(
      customer.token,
      village.vendorId,
      village.productId,
      'بهنيا',
      'delivery',
    );
    expect(Number(same.cashOnDeliveryFee)).toBe(10);
  });

  it('pickup order: 0 fee, pickupInfo with directions, and NO task even after confirmation', async () => {
    const admin = await ownerToken();
    const pick = await makeOrder(
      customer.token,
      village.vendorId,
      village.productId,
      'بهنيا',
      'pickup',
    );
    expect(Number(pick.deliveryFee)).toBe(0);
    expect(Number(pick.cashOnDeliveryFee)).toBe(0);
    expect(pick.pickupInfo).toBeTruthy();
    expect(pick.pickupInfo.vendorArea).toBe('بهنيا');
    expect(pick.pickupInfo.directionsUrl).toContain('google.com/maps');
    expect(pick.pickupInfo.directionsUrl).toContain('30.85');
    expect(pick.pickupInfo.locationComplete).toBe(true);
    expect(pick.pickupInfo.instructionsAr).toBeTruthy();
    const pool = async () => {
      const p = await get('/deliveries/pool', admin);
      expect(p.status).toBe(200);
      // A pickup order must never enter the pool: absence is asserted.
      return (p.body as unknown as ApiBody[]).find(
        (d) => d.orderId === pick.id,
      );
    };
    expect(await pool()).toBeUndefined();
    const acc = await req(
      'PATCH',
      `/orders/${pick.id}/status`,
      villageOwner.token,
      { status: 'confirmed' },
    );
    expect([200, 201]).toContain(acc.status);
    expect(await pool()).toBeUndefined();
  });
});

describe('ZONE-5 — registration requires the exact place', () => {
  it('no area / no pin is 400; with area + pin the vendor is saved location-complete', async () => {
    const owner = await freshCustomer();
    const cats = await get('/categories');
    expect(cats.status).toBe(200);
    const rest = must(
      (cats.body as unknown as ApiBody[]).find(
        (c: ApiBody) => c.slug === 'restaurants',
      ),
      'rest',
    );
    expect(rest).toBeTruthy();
    const base = {
      nameAr: 'نشاط بلا موقع ' + Date.now(),
      categoryId: rest.id,
      city: 'ديرب نجم',
    };
    // No area at all.
    expect(
      (await req('POST', '/vendors', owner.token, { ...base })).status,
    ).toBe(400);
    // Area but no pin.
    expect(
      (await req('POST', '/vendors', owner.token, { ...base, area: 'بهنيا' }))
        .status,
    ).toBe(400);
    // Pin but no area.
    expect(
      (
        await req('POST', '/vendors', owner.token, {
          ...base,
          lat: 30.85,
          lng: 31.55,
        })
      ).status,
    ).toBe(400);
    // Half a pin.
    expect(
      (
        await req('POST', '/vendors', owner.token, {
          ...base,
          area: 'بهنيا',
          lat: 30.85,
        })
      ).status,
    ).toBe(400);
    // The full place: saved, location-complete, and the pin is the fee origin.
    const ok = await req('POST', '/vendors', owner.token, {
      ...base,
      area: 'بهنيا',
      lat: 30.85,
      lng: 31.55,
    });
    expect([200, 201]).toContain(ok.status);
    const vendorId = ok.body.id;
    const read = await get(`/vendors/${vendorId}`, await ownerToken());
    expect(read.status).toBe(200);
    expect(read.body.locationComplete).toBe(true);
    expect(Number(read.body.lat)).toBe(30.85);
    expect(Number(read.body.lng)).toBe(31.55);
    expect(read.body.directionsUrl).toContain('google.com/maps');
    const customer = await freshCustomer();
    const q = await quote(customer.token, [vendorId], 'بهنيا');
    // The vendor is unapproved (join only), so the quote still prices
    // the route — the pin is the origin. Same village → same-zone 10.
    expect(Number(q.totalFee)).toBe(10);
    expect(q.legs[0].feeSource).toBe('same-zone');
  });
});
