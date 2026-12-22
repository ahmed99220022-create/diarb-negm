// R3-F1b «ذرّية التسوية والمندوب والدخول» — اختبارات رجوع دائمة:
// R3-D120 تسوية نفس تاجر+فترة متزامنة = صف واحد، فائز واحد وخاسرون 409 عربي.
// R3-D121 mark-paid متزامن = نجاح واحد والباقي 409، أثر واحد.
// R3-D122/D205 تشغيل تسوية عمولة متزامن = كشف واحد وإشعار واحد وصفر 500
//   (إعادة التشغيل آمنة موثقة: الخاسر يُتخطى skippedExisting لا ينهار).
// R3-D113 إسناد مندوب متزامن = فائز واحد وخاسرون 409 عربي وإشعار واحد؛
//   إعادة الإسناد الصريحة من الإدارة بعد القبول تفضل شغالة، وسباقها فائز واحد.
// R3-D123 10 كلمات سر خاطئة متزامنة = 5×401 + 5×429 أثناء الدفعة نفسها،
//   والدلالة التسلسلية (5/15 ثم 429، نجاح يصفّر) كما هي.
// Real HTTP against $API_BASE with a seeded DB, like the other e2e specs.

interface ApiBody {
  amountDueOnline: unknown;
  code: unknown;
  courierId: string;
  id: string;
  message: unknown;
  owed: unknown;
  statements: ApiBody3;
  token: string;
  total: unknown;
  [key: string]: unknown;
}
interface RestCat {
  amount: unknown;
  data: RestCatData;
  id: string;
  nameAr: string;
  orderId: string;
  paidBy: unknown;
  period: unknown;
  slug: string;
  status: string;
  title: string;
  titleAr: string;
  type: string;
  vendorId: unknown;
}
interface ApiBody2 {
  amount: unknown;
  id: unknown;
  vendorId: string;
}
type ApiBody2Item = unknown;
interface ApiBody3 {
  vendorId: string;
}
interface ApiBody3Item {
  amount: number;
  id: string;
  vendorId: string;
}
type ApiBody4 = Record<string, ApiBody4Value>;
interface ApiBody4Item {
  body: ApiBody;
  status: number;
}
interface ApiBody5 {
  courierId: string;
  [key: string]: unknown;
}
interface ApiBody5Item {
  courierId: string;
  id: string;
  phone: string;
  token: string;
}
interface RestCatData {
  deliveryId: string;
  statementId: unknown;
}
interface ApiBody4Value {
  body: ApiBody4ValueBody;
}
interface ApiBody4ValueBody {
  courierId: unknown;
}
function asArray(value: ApiBody): RestCat[];
function asArray(value: ApiBody2): ApiBody2Item[];
function asArray(value: ApiBody3): ApiBody3Item[];
function asArray(value: ApiBody4): ApiBody4Item[];
function asArray(value: ApiBody5): ApiBody5Item[];
function asArray<Item>(value: Item[]): Item[];
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected an array response');
  return value as unknown[];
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
  return { status: res.status, body: body };
}
const get = (path: string, token?: string) => req('GET', path, token);

async function ownerToken(): Promise<string> {
  const pw = process.env.OWNER_PASSWORD;
  if (!pw) throw new Error('OWNER_PASSWORD env var is required');
  const { status, body } = await req('POST', '/auth/login', undefined, {
    phone: '01000000000',
    password: pw,
  });
  expect([200, 201]).toContain(status);
  return body.token;
}
function seedPassword(): string {
  const pw = process.env.SEED_DEFAULT_PASSWORD;
  if (!pw) throw new Error('SEED_DEFAULT_PASSWORD env var is required');
  return pw;
}

let phoneSeq = 0;
async function freshUser() {
  const phone = `010${String(Date.now()).slice(-8, -1)}${phoneSeq++ % 10}`;
  const { status, body } = await req('POST', '/auth/register', undefined, {
    phone,
    password: 'TestPass2026!',
    fullName: 'اختبار ذرية تسوية واحد',
  });
  expect(status).toBe(201);
  const v = await req('POST', '/auth/verify-phone', undefined, {
    phone,
    code: body.code,
  });
  expect([200, 201]).toContain(v.status);
  return { id: body.id, phone, token: v.body.token };
}
async function login(phone: string, password = 'TestPass2026!') {
  return req('POST', '/auth/login', undefined, { phone, password });
}

let nameSeq = 0;
const uniqName = (base: string) => `${base} R3F1B ${Date.now()}-${nameSeq++}`;

describe('R3-F1b settlement/courier/login atomicity', () => {
  jest.setTimeout(180000);
  let admin: string;
  let restCat!: RestCat;
  let customer: { id: string; phone: string; token: string };

  beforeAll(async () => {
    admin = await ownerToken();
    const cats = await get('/categories');
    restCat = asArray(cats.body).find((c) => c.slug === 'restaurants')!;
    expect(restCat).toBeTruthy();
    customer = await freshUser();
  });

  async function seededRestaurant() {
    const vendors = await get('/vendors');
    const vendor = asArray(vendors.body).find((v) =>
      v.nameAr.includes('الشيف'),
    )!;
    expect(vendor).toBeTruthy();
    const prods = await get(`/vendors/${vendor.id}/products`);
    const product = asArray(prods.body).find((p) => p.nameAr.includes('فراخ'))!;
    expect(product).toBeTruthy();
    return { vendor, product };
  }

  // ---------- R3-D120 + D121 ----------
  it('D120/D121: concurrent settlement create = one row; concurrent mark-paid = one winner, losers Arabic 409, zero 500', async () => {
    // RC-F1 + calc v2 (b1e3399f): amounts are server-recomputed and
    // a settlement pays out ONLY platform-collected money — use a
    // fresh vendor whose paid order is delivered with a settled
    // card session seeded in the test db (gateway OFF; see
    // makeCommissionVendor), so the net is that held amount.
    const vendor = await makeCommissionVendor();
    const period = `R3F1B-${Date.now()}`;
    const creates = await Promise.all(
      Array.from({ length: 6 }, () =>
        req('POST', '/settlements', admin, { vendorId: vendor.id, period }),
      ),
    );
    const codes = creates.map((r) => r.status).sort();
    expect(codes).toEqual([201, 409, 409, 409, 409, 409]);
    for (const loser of creates.filter((r) => r.status === 409)) {
      expect(String(loser.body.message)).toContain('تسوية');
    }
    const winner = creates.find((r) => r.status === 201)!.body;
    const list = await get('/settlements', admin);
    const rows = asArray(list.body).filter(
      (s) => s.vendorId === vendor.id && s.period === period,
    );
    expect(asArray(rows).length).toBe(1);
    expect(asArray(rows)[0].id).toBe(winner.id);

    const pays = await Promise.all(
      Array.from({ length: 4 }, () =>
        req('POST', `/settlements/${winner.id}/mark-paid`, admin, {}),
      ),
    );
    expect(pays.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
    for (const loser of pays.filter((r) => r.status === 409)) {
      expect(String(loser.body.message)).toContain('مدفوعة بالفعل');
    }
    const after = await get('/settlements', admin);
    const row = asArray(after.body).find((s) => s.id === winner.id)!;
    expect(row.status).toBe('paid');
    expect(row.paidBy).toBeTruthy();
    // Sequential duplicate create + delete of paid also 409 (no regression).
    expect(
      (
        await req('POST', '/settlements', admin, {
          vendorId: vendor.id,
          period,
        })
      ).status,
    ).toBe(409);
    expect(
      (await req('DELETE', `/settlements/${winner.id}`, admin)).status,
    ).toBe(409);
  });

  it('D121-adjacent: delete vs mark-paid race — exactly one wins, paid history never deleted, zero 500', async () => {
    const vendor = await makeCommissionVendor();
    const period = `R3F1B-DEL-${Date.now()}`;
    const created = await req('POST', '/settlements', admin, {
      vendorId: vendor.id,
      period,
    });
    expect(created.status).toBe(201);
    const id = created.body.id;
    const [del, pay] = await Promise.all([
      req('DELETE', `/settlements/${id}`, admin),
      req('POST', `/settlements/${id}/mark-paid`, admin, {}),
    ]);
    expect([del.status, pay.status]).not.toContain(500);
    const delWon = del.status === 200;
    const payWon = pay.status === 201;
    expect(delWon !== payWon).toBe(true); // exactly one winner
    const list = await get('/settlements', admin);
    const row = asArray(list.body).find((s) => s.id === id)!;
    if (payWon) {
      expect(del.status).toBe(409);
      expect(row?.status).toBe('paid');
    } else {
      expect(pay.status).toBe(404);
      expect(row).toBeUndefined();
    }
  });

  // ---------- R3-D122 / D205 ----------
  // Calc v2 fixture (b1e3399f): a settlement pays out ONLY money
  // the platform collected (settled card) on an earned (delivered)
  // order — vendor-collected instapay alone nets 0 and create is
  // an honest 400, which is why this suite went red. The card
  // gateway is OFF (no real checkout/webhook), so seed the settled
  // session + delivered status directly in the TEST db only
  // (synthetic stand-in; gateway stays OFF, no provider/card
  // data). Delivery/courier flow is not under test here — the
  // concurrency of settlement create/mark-paid/delete is.
  async function seedPlatformHeldOrder(
    orderId: string,
    customerId: string,
    amountEgp: number,
  ) {
    const { Client } = (await import('pg')) as unknown as {
      Client: new (config: {
        host?: string;
        port?: number;
        user?: string;
        database?: string;
      }) => {
        connect(): Promise<void>;
        end(): Promise<void>;
        query(
          text: string,
          params?: unknown[],
        ): Promise<{ rowCount: number | null }>;
      };
    };
    const client = new Client({
      host: process.env.E2E_DB_HOST || '127.0.0.1',
      port: Number(process.env.E2E_DB_PORT || '5517'),
      user: process.env.E2E_DB_USER || 'diarbnegm',
      database: process.env.E2E_DB_NAME || 'diarbnegm_r3f1b',
    });
    await client.connect();
    try {
      // Backdate 2 months too: commission accrues by transaction
      // month (order createdAt), and the D122 runs below statement
      // the current + previous month — both must be able to claim
      // the same owed (future periods are refused, P2-2, so the
      // accrual itself has to be in the past for the race to be
      // real, as it was with the old 2098 periods).
      const upd = await client.query(
        `UPDATE orders
            SET status = 'delivered',
                "createdAt" = NOW() - interval '2 months',
                "paidAt" = NOW() - interval '2 months'
          WHERE id = $1`,
        [orderId],
      );
      expect(upd.rowCount).toBe(1);
      const stamp = `R3F1B-${Date.now()}-${String(orderId).slice(0, 8)}`;
      const ins = await client.query(
        `INSERT INTO card_gateway_checkout_sessions
           ("userId", purpose, "referenceId", "amountMinor", currency,
            status, provider, "providerSessionId", "idempotencyKey",
            "requestHash", metadata, "paidAt", "settlementStatus",
            "settledAt")
         VALUES ($1, 'order', $2, $3, 'EGP', 'paid', 'synthetic-e2e',
                 $4, $5, $6, '{}'::jsonb, NOW(), 'settled', NOW())`,
        [
          customerId,
          orderId,
          Math.round(amountEgp * 100),
          `synthetic-session-${stamp}`,
          `synthetic-idem-${stamp}`,
          'a'.repeat(64),
        ],
      );
      expect(ins.rowCount).toBe(1);
    } finally {
      await client.end();
    }
  }

  async function makeCommissionVendor() {
    const owner = await freshUser();
    const pending = await req('POST', '/vendors', owner.token, {
      nameAr: uniqName('مطعم عمولة ذرية'),
      categoryId: restCat.id,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(pending.status);
    const vendorId = pending.body.id;
    const approved = await req('POST', `/vendors/${vendorId}/approve`, admin, {
      ownerId: owner.id,
      revenueModel: 'commission',
      commissionPercent: 10,
      categoryId: restCat.id,
    });
    expect([200, 201]).toContain(approved.status);
    const ownerTok = (await login(owner.phone)).body.token;
    expect(
      (
        await req(
          'POST',
          `/subscriptions/vendor/${vendorId}/agree-terms`,
          ownerTok,
          {},
        )
      ).status,
    ).toBeLessThan(300);
    expect(
      (
        await req('PATCH', `/vendors/${vendorId}/payment-details`, ownerTok, {
          paymentDetails: {
            instapay: 'r3f1b@instapay',
            instapayName: 'محمد أحمد علي حسن',
            wallets: { vodafone: '01001234567' },
            walletNames: { vodafone: 'محمد أحمد علي حسن' },
          },
        })
      ).status,
    ).toBe(200);
    const product = await req(
      'POST',
      `/vendors/${vendorId}/products`,
      ownerTok,
      {
        description: 'وصف منتج اختبار',
        nameAr: uniqName('منتج عمولة'),
        categoryId: restCat.id,
        price: 100,
        stock: 1000,
      },
    );
    expect([200, 201]).toContain(product.status);
    const order = await req('POST', '/orders', customer.token, {
      vendorId,
      items: [{ productId: product.body.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const paidAmount = Number(order.body.amountDueOnline ?? order.body.total);
    const rc = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: `R3F1B-${Date.now()}-${String(order.body.id).slice(0, 8)}`,
        amount: paidAmount,
      },
    );
    expect([200, 201]).toContain(rc.status);
    const cf = await req(
      'POST',
      `/orders/${order.body.id}/confirm-payment`,
      ownerTok,
      {},
    );
    expect([200, 201]).toContain(cf.status);
    await seedPlatformHeldOrder(order.body.id, customer.id, paidAmount);
    const view = await get(
      `/subscriptions/vendor/${vendorId}/commission`,
      admin,
    );
    expect(Number(view.body.owed)).toBeGreaterThan(0);
    return {
      id: vendorId,
      owner,
      ownerToken: ownerTok,
      owed: Number(view.body.owed),
    };
  }

  it('D122/D205: concurrent commission settlement runs = one statement, one notification, zero 500 (safe-skip losers)', async () => {
    const v = await makeCommissionVendor();
    // P2-2: a future period is refused 400 by the manual run — the
    // old 2098 fixture predates that guard. Current Cairo month is
    // allowed; the vendor is fresh, so no statement exists yet.
    const period = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
    })
      .format(new Date())
      .slice(0, 7);
    const runs = await Promise.all(
      Array.from({ length: 4 }, () =>
        req('POST', '/subscriptions/admin/run-commission-settlement', admin, {
          period,
        }),
      ),
    );
    for (const r of runs) expect([200, 201]).toContain(r.status); // never 500
    const mine = runs
      .flatMap((r) => asArray(r.body.statements ?? []))
      .filter((s) => s.vendorId === v.id);
    expect(mine.length).toBe(1);
    expect(Number(mine[0].amount)).toBeCloseTo(v.owed, 2);
    const list = await get(
      `/subscriptions/vendor/${v.id}/commission-statements`,
      admin,
    );
    expect(asArray(list.body).length).toBe(1);
    const bells = await get('/notifications?limit=100', v.ownerToken);
    const due = asArray(bells.body).filter(
      (n) =>
        n.type === 'commission_monthly_due' &&
        n.data?.statementId === mine[0].id,
    );
    expect(asArray(due).length).toBe(1);
    // Sequential re-run stays a safe skip (documented idempotency).
    const again = await req(
      'POST',
      '/subscriptions/admin/run-commission-settlement',
      admin,
      { period },
    );
    expect([200, 201]).toContain(again.status);
    expect(
      asArray(
        asArray(again.body.statements ?? []).filter((s) => s.vendorId === v.id),
      ).length,
    ).toBe(0);
  });

  it('D122-adjacent: concurrent runs for two different periods statement the same owed only once', async () => {
    const v = await makeCommissionVendor();
    // Current + previous Cairo month (future periods are 400, P2-2).
    const nowCairo = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
    }).format(new Date());
    const [y, m] = nowCairo.split('-').map(Number);
    const prev = new Date(Date.UTC(y, m - 2, 1));
    const prevPeriod = `${prev.getUTCFullYear()}-${String(
      prev.getUTCMonth() + 1,
    ).padStart(2, '0')}`;
    const runs = await Promise.all([
      req('POST', '/subscriptions/admin/run-commission-settlement', admin, {
        period: nowCairo.slice(0, 7),
      }),
      req('POST', '/subscriptions/admin/run-commission-settlement', admin, {
        period: prevPeriod,
      }),
    ]);
    for (const r of runs) expect([200, 201]).toContain(r.status);
    const mine = runs
      .flatMap((r) => asArray(r.body.statements ?? []))
      .filter((s) => s.vendorId === v.id);
    expect(mine.length).toBe(1);
    const list = await get(
      `/subscriptions/vendor/${v.id}/commission-statements`,
      admin,
    );
    expect(asArray(list.body).length).toBe(1);
    expect(Number(asArray(list.body)[0].amount)).toBeCloseTo(v.owed, 2);
  });

  // ---------- R3-D113 ----------
  async function freshCourier() {
    const user = await freshUser();
    const reg = await req('POST', '/couriers/register', user.token, {
      vehicleType: 'motorcycle',
      coverageAreas: ['ديرب نجم'],
      gpsAcknowledged: true,
    });
    expect([200, 201]).toContain(reg.status);
    expect(
      (await req('PATCH', `/couriers/${reg.body.id}/approve`, admin, {}))
        .status,
    ).toBeLessThan(300);
    expect(
      (
        await req('PATCH', '/couriers/me/availability', user.token, {
          availability: 'available',
        })
      ).status,
    ).toBeLessThan(300);
    return { ...user, courierId: reg.body.id };
  }
  async function confirmedDelivery() {
    const { vendor, product } = await seededRestaurant();
    const cust = await freshUser();
    const order = await req('POST', '/orders', cust.token, {
      vendorId: vendor.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'cash_on_delivery',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const vTok = (await login('01000000001', seedPassword())).body.token;
    const acc = await req('PATCH', `/orders/${order.body.id}/status`, vTok, {
      status: 'confirmed',
    });
    expect([200, 201]).toContain(acc.status);
    const pool = await get('/deliveries/pool', admin);
    const delivery = asArray(pool.body).find(
      (d) => d.orderId === order.body.id,
    )!;
    expect(delivery).toBeTruthy();
    return { order: order.body, delivery, vTok };
  }
  async function assignBells(token: string, deliveryId: string) {
    const bells = await get('/notifications?limit=100', token);
    return asArray(bells.body).filter(
      (n) =>
        n.data?.deliveryId === deliveryId &&
        String(n.titleAr ?? n.title ?? '').includes('مهمة توصيل جديدة'),
    );
  }

  it('D113: concurrent assigns (3 couriers x2) = one winner, Arabic 409 losers, one notification, zero 500', async () => {
    const { delivery, vTok } = await confirmedDelivery();
    const couriers = [
      await freshCourier(),
      await freshCourier(),
      await freshCourier(),
    ];
    const attempts = [...asArray(couriers), ...asArray(couriers)].map((c) =>
      req('POST', `/deliveries/${delivery.id}/assign`, vTok, {
        courierId: c.courierId,
      }),
    );
    const res = await Promise.all(attempts);
    expect(
      asArray(res)
        .map((r) => r.status)
        .sort(),
    ).toEqual([201, 409, 409, 409, 409, 409]);
    for (const loser of asArray(res).filter((r) => r.status === 409)) {
      expect(String(loser.body.message)).toContain('مسندة بالفعل');
    }
    const winnerIdx = asArray(res).findIndex((r) => r.status === 201);
    const winner = couriers[winnerIdx % 3];
    expect(res[winnerIdx].body.courierId).toBe(winner.courierId);
    // Exactly one assignment notification, to the winner only.
    expect(asArray(await assignBells(winner.token, delivery.id)).length).toBe(
      1,
    );
    for (const c of asArray(couriers).filter((x) => x !== winner)) {
      expect(asArray(await assignBells(c.token, delivery.id)).length).toBe(0);
    }
    // Sequential re-assign (same or different courier) is also Arabic 409.
    const againSame = await req(
      'POST',
      `/deliveries/${delivery.id}/assign`,
      vTok,
      { courierId: winner.courierId },
    );
    expect(againSame.status).toBe(409);
    const other = asArray(couriers).find((c) => c !== winner)!;
    const againOther = await req(
      'POST',
      `/deliveries/${delivery.id}/assign`,
      vTok,
      { courierId: other.courierId },
    );
    expect(againOther.status).toBe(409);
    expect(String(againOther.body.message)).toContain('مندوب آخر');
  });

  it('D113: explicit admin reassign after accept still works; concurrent reassigns = one winner, Arabic 409 loser', async () => {
    const { delivery, vTok } = await confirmedDelivery();
    const a = await freshCourier();
    const b = await freshCourier();
    const c = await freshCourier();
    expect(
      (
        await req('POST', `/deliveries/${delivery.id}/assign`, vTok, {
          courierId: a.courierId,
        })
      ).status,
    ).toBe(201);
    expect(
      (await req('POST', `/deliveries/${delivery.id}/accept`, a.token, {}))
        .status,
    ).toBeLessThan(300);
    // Intentional admin reassign (explicit path) succeeds.
    const re = await req('POST', `/deliveries/${delivery.id}/reassign`, admin, {
      courierId: b.courierId,
      reason: 'اختبار إعادة إسناد مقصودة',
    });
    expect([200, 201]).toContain(re.status);
    expect(re.body.courierId).toBe(b.courierId);
    // b accepts, then two concurrent admin reassigns race: one wins.
    expect(
      (await req('POST', `/deliveries/${delivery.id}/accept`, b.token, {}))
        .status,
    ).toBeLessThan(300);
    const d = await freshCourier();
    const race = await Promise.all([
      req('POST', `/deliveries/${delivery.id}/reassign`, admin, {
        courierId: c.courierId,
      }),
      req('POST', `/deliveries/${delivery.id}/reassign`, admin, {
        courierId: d.courierId,
      }),
    ]);
    const codes = race.map((r) => r.status).sort();
    expect(codes[0]).toBeLessThan(300);
    expect(codes[1]).toBe(409);
    const loser = race.find((r) => r.status === 409)!;
    expect(String(loser.body.message)).toMatch(/[\u0600-\u06FF]/);
  });

  // ---------- R3-D123 ----------
  it('D123: 10 concurrent wrong passwords = 5x401 + 5x429 in-flight; correct after = 429; other account unaffected', async () => {
    const victim = await freshUser();
    const res = await Promise.all(
      Array.from({ length: 10 }, (_, i) => login(victim.phone, `wrong-${i}`)),
    );
    const codes = res.map((r) => r.status).sort();
    expect(codes).toEqual([401, 401, 401, 401, 401, 429, 429, 429, 429, 429]);
    expect((await login(victim.phone)).status).toBe(429);
    const bystander = await freshUser();
    expect((await login(bystander.phone)).status).toBeLessThan(300);
  });

  it('D123 sequential semantics unchanged: 4 wrong then correct succeeds and clears; 5 wrong locks', async () => {
    const user = await freshUser();
    for (let i = 0; i < 4; i++)
      expect((await login(user.phone, `bad-${i}`)).status).toBe(401);
    expect((await login(user.phone)).status).toBeLessThan(300); // success clears
    for (let i = 0; i < 5; i++)
      expect((await login(user.phone, `bad2-${i}`)).status).toBe(401);
    expect((await login(user.phone)).status).toBe(429);
  });
});
