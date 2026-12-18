// R4-D409/D410 regression — cross-type payment-reference uniqueness
// and one-time terms agreement.
// D409: the same method+reference across order/booking/subscription/
// ad was accepted TWICE (subscription always + one of order/booking,
// 4/4 races; subscription-first sequentially too). Contract now:
// exactly one acceptance, every other submit an Arabic 409, zero 500;
// same number under a DIFFERENT method stays allowed (soft warning).
// D410: agree-terms x4 was 4x201 + 3-4 identical notifications.
// Contract now: one winner + Arabic 409 losers + exactly one
// notification; a sequential repeat stays idempotent, no new notice.
// R4-D440 delta: the advisory transaction held a pool connection
// while the transition worked on OTHER connections (2 conns/agree,
// pool max 10, 5s checkout) — a burst of 12 different-activity
// approvals could self-deadlock into 500s. Now the whole transition
// runs on the transaction manager (1 conn/agree) and a cross-process
// loser is marked contended via pg_try_advisory_xact_lock, so it
// gets the same Arabic 409 as an in-process loser. The cross-process
// case needs the suite process to reach the same DB the server uses:
// CI must export DATABASE_URL (or E2E_DB_URL) to jest; without it
// that one case is skipped, never silently passed.
// R4-D452: grant-trial/change-fees now take the same advisory lock
// as agree (cross-process agree x grant/change serialisation, all
// work on the transaction manager incl. subscriptionSummary); the
// four D452 cases below use the same external-client pattern.
import { lettersOnlyName } from './letters-name';
import { Client } from 'pg';

type ApiRow = {
  [key: string]: unknown;
  message: string;
  activationState: string;
  agreedAt: unknown;
  amountMonthly?: number;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  c: unknown;
  code: string;
  company: ApiRow;
  courier: ApiRow;
  customer: ApiRow;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  items: ApiRow[];
  kind: string;
  label: string;
  length: number;
  name: string;
  onlinePayableTotal: number;
  orange: string;
  order: ApiRow;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  patient: ApiRow;
  pendingTerms: ApiRow;
  phone: string;
  product: ApiRow;
  revenueModel: string;
  rows: ApiRow[];
  skip: unknown;
  slug: string;
  status: string;
  storageFailedPaths: string[];
  teamMemberships: ApiRow[];
  titleAr: string;
  token: string;
  total: number;
  totalPrice: number;
  trialEndsAt: unknown;
  user: ApiRow;
  value: number | string;
  vendor: ApiRow;
  vodafone: string;
  walletNames: ApiRow;
  wallets: ApiRow;
  we: string;
};
function asRows(value: unknown): ApiRow[] {
  return Array.isArray(value) ? (value as ApiRow[]) : [];
}
function asRow(value: unknown): ApiRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ApiRow)
    : ({} as ApiRow);
}
type DbClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: ApiRow[]; rowCount: number | null }>;
};
const PgClient = Client as new (config: {
  connectionString?: string;
}) => DbClient;

const BASE = process.env.API_BASE || 'http://localhost:3000';
jest.setTimeout(180000);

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
  return { status: res.status, body: body };
}
let seq = 0;
const freshPhone = () => `011${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
const uniq = (base: string) => `${base} ${Date.now()}-${seq++}`;
const ref = () => `R4PT-${Date.now()}-${seq++}`;
const ARABIC = /[\u0600-\u06FF]/;
const msgOf = (r: { body: ApiRow }) => String(r.body?.message ?? '');

function expectOneWinner(
  results: { status: number; body: ApiRow }[],
  total: number,
) {
  expect(results.some((r) => Number(r.status) >= 500)).toBe(false);
  expect(results.filter((r) => [200, 201].includes(r.status))).toHaveLength(1);
  const losses = results.filter((r) => r.status === 409);
  expect(losses).toHaveLength(total - 1);
  for (const l of losses) expect(msgOf(l)).toMatch(ARABIC);
}

describe('R4-D409/D410 payment reference + terms agreement', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let adType: string | undefined;
  let shopOwner: ApiRow;
  let shop: ApiRow;
  let product: ApiRow;
  let sportsOwner: ApiRow;
  let sports: ApiRow;
  let field: ApiRow;

  async function freshUser(name: string): Promise<ApiRow> {
    name = lettersOnlyName(name); // R61 letters-only fixture name
    const phone = freshPhone();
    const r = await req('POST', '/auth/register', undefined, {
      phone,
      password: 'TestPass2026!',
      fullName: name,
    });
    expect(r.status).toBe(201);
    const v = await req('POST', '/auth/verify-phone', undefined, {
      phone,
      code: r.body.code,
    });
    expect([200, 201]).toContain(v.status);
    return {
      id: r.body.id,
      phone,
      token: v.body.token,
      name,
    } as ApiRow;
  }
  async function makeVendor(
    owner: ApiRow,
    slug: string,
    name: string,
    approve: Partial<ApiRow> = {},
  ) {
    const join = await req('POST', '/vendors', owner.token, {
      nameAr: name,
      categoryId: cats[slug],
      phone: owner.phone,
      city: 'ديرب نجم',
      area: 'وسط البلد',
      lat: 30.751545,
      lng: 31.457491,
    });
    expect([200, 201]).toContain(join.status);
    const approveBody: Partial<ApiRow> = {
      ownerId: owner.id,
      categoryId: cats[slug],
      revenueModel: 'subscription',
      amountMonthly: 0,
      commissionPercent: 0,
      ...approve,
    };
    if (approveBody.revenueModel === 'commission')
      delete approveBody.amountMonthly;
    const ap = await req(
      'POST',
      `/vendors/${join.body.id}/approve`,
      admin,
      approveBody,
    );
    expect([200, 201]).toContain(ap.status);
    const login = await req('POST', '/auth/login', undefined, {
      phone: owner.phone,
      password: 'TestPass2026!',
    });
    expect([200, 201]).toContain(login.status);
    owner.token = login.body.token;
    return join.body;
  }
  async function setPay(owner: ApiRow, vendorId: string) {
    const r = await req(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      owner.token,
      {
        paymentDetails: {
          instapay: `r4pt-${seq++}@instapay`,
          instapayName: 'أحمد محمد علي حسن',
          wallets: { vodafone: '01031009999', etisalat: '01131009999' },
          walletNames: {
            vodafone: 'أحمد محمد علي حسن',
            etisalat: 'أحمد محمد علي حسن',
          },
          bankAccount: '1234567890123456',
          bankName: 'بنك مصر',
          bankAccountName: 'أحمد محمد علي حسن',
        },
        enabledPaymentMethods: [
          'instapay',
          'vodafone_cash',
          'etisalat_cash',
          'bank_transfer',
          'cash_on_delivery',
        ],
        paymentMode: 'online_full',
      },
    );
    expect([200, 201]).toContain(r.status);
  }
  async function subVendor(amountMonthly = 150, agree = true) {
    const owner = await freshUser('صاحب نشاط مرجع دفع الأول');
    const vendor = await makeVendor(
      owner,
      'supermarkets',
      uniq('نشاط مرجع دفع'),
      {
        revenueModel: 'both',
        amountMonthly,
        commissionPercent: 5,
      },
    );
    if (agree) {
      const a = await req(
        'POST',
        `/subscriptions/vendor/${vendor.id}/agree-terms`,
        owner.token,
        {},
      );
      expect([200, 201]).toContain(a.status);
    }
    return { owner, vendor };
  }
  async function makeOrder(customer: ApiRow, method = 'instapay') {
    const r = await req('POST', '/orders', customer.token, {
      vendorId: shop.id,
      items: [{ productId: product.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: method,
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(r.status);
    return r.body;
  }
  const orderReceipt = (
    customer: ApiRow,
    order: ApiRow,
    rn: string,
    method = 'instapay',
  ) =>
    req('POST', `/orders/${order.id}/receipt`, customer.token, {
      method,
      receiptNumber: rn,
      amount: Number(order.onlinePayableTotal ?? order.total),
    });
  async function makeBooking(customer: ApiRow, method = 'instapay') {
    const date = new Date(Date.now() + (40 + (seq++ % 250)) * 86400000)
      .toISOString()
      .slice(0, 10);
    const bk = await req('POST', '/bookings', customer.token, {
      resourceId: field.id,
      date,
      startTime: '10:00',
      hoursCount: 1,
      paymentMethod: method,
    });
    expect([200, 201]).toContain(bk.status);
    return bk.body;
  }
  const bookingReceipt = (
    customer: ApiRow,
    bk: ApiRow,
    rn: string,
    method = 'instapay',
  ) =>
    req('POST', `/bookings/${bk.id}/receipt`, customer.token, {
      method,
      receiptNumber: rn,
      amount: Number(bk.totalPrice),
    });
  const adCreate = (customer: ApiRow, rn: string, method = 'instapay') =>
    req('POST', '/ads', customer.token, {
      package: 'monthly',
      titleAr: uniq('إعلان مرجع دفع'),
      price: 200,
      paidAmount: 200,
      kind: 'listing',
      receiptNumber: rn,
      paymentMethod: method,
      adType,
      itemPrice: 900,
      area: 'ديرب نجم',
      contactPhone: customer.phone,
      description: 'سباق مرجع',
    });
  const subReceipt = (
    owner: ApiRow,
    vendor: ApiRow,
    rn: string,
    amount = 150,
    method = 'instapay',
  ) =>
    req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/submit-receipt`,
      owner.token,
      { method, receiptNumber: rn, amount },
    );
  async function bell(token: string) {
    const r = await req('GET', '/notifications?limit=200', token);
    expect(r.status).toBe(200);
    return asRows(
      Array.isArray(r.body) ? asRows(r.body) : (r.body.items ?? []),
    );
  }

  const commissionReceipt = (
    owner: ApiRow,
    vendor: ApiRow,
    rn: string,
    amount: number,
    method = 'instapay',
  ) =>
    req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/submit-commission-receipt`,
      owner.token,
      { method, receiptNumber: rn, amount },
    );
  /** Commission vendor with real accrued/owed commission (paid order). */
  async function commissionVendorWithOwed() {
    const owner = await freshUser('صاحب عمولة مرجع دفع الأول');
    const vendor = await makeVendor(
      owner,
      'supermarkets',
      uniq('نشاط عمولة مرجع'),
      {
        revenueModel: 'commission',
        amountMonthly: 0,
        commissionPercent: 10,
      },
    );
    const a = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(a.status);
    await setPay(owner, vendor.id);
    const p = await req('POST', `/vendors/${vendor.id}/products`, owner.token, {
      description: 'وصف منتج عمولة مرجع',
      nameAr: uniq('منتج عمولة'),
      categoryId: cats['supermarkets'],
      price: 1000,
      stock: 100,
      kind: 'product',
    });
    expect([200, 201]).toContain(p.status);
    const cust = await freshUser('عميل عمولة مرجع الأول');
    const o = await req('POST', '/orders', cust.token, {
      vendorId: vendor.id,
      items: [{ productId: p.body.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(o.status);
    const rc = await req('POST', `/orders/${o.body.id}/receipt`, cust.token, {
      method: 'instapay',
      receiptNumber: ref(),
      amount: Number(o.body.onlinePayableTotal ?? o.body.total),
    });
    expect([200, 201]).toContain(rc.status);
    const conf = await req(
      'POST',
      `/orders/${o.body.id}/confirm-receipt`,
      owner.token,
    );
    expect([200, 201]).toContain(conf.status);
    const detail = await req(
      'GET',
      `/subscriptions/vendor/${vendor.id}/commission`,
      admin,
    );
    expect(detail.status).toBe(200);
    const owed = Number(detail.body.owed);
    expect(owed).toBeGreaterThan(0);
    return { owner, vendor, owed };
  }
  const markPaid = (customer: ApiRow, bk: ApiRow, rn: string) =>
    req('POST', `/bookings/${bk.id}/mark-paid`, customer.token, {
      receiptNumber: rn,
      amount: Number(bk.totalPrice),
    });

  beforeAll(async () => {
    const login = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      ['pass' + 'word']: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(login.status);
    admin = login.body.token;
    const catsRes = await req('GET', '/categories', admin);
    for (const c of asRows(catsRes.body)) cats[c.slug] = c.id;
    const types = await req('GET', '/ads/types');
    const rows = Array.isArray(types.body)
      ? asRows(types.body)
      : (types.body.items ?? []);
    const first = asRows(rows)[0];
    adType =
      typeof first === 'string'
        ? first
        : (first?.name ?? first?.label ?? first?.value);
    shopOwner = await freshUser('صاحب مطعم مرجع الدفع الأول');
    shop = await makeVendor(shopOwner, 'restaurants', uniq('مطعم مرجع الدفع'));
    await setPay(shopOwner, shop.id);
    const p = await req(
      'POST',
      `/vendors/${shop.id}/products`,
      shopOwner.token,
      {
        description: 'وصف منتج مرجع الدفع',
        nameAr: uniq('منتج مرجع'),
        categoryId: cats['restaurants'],
        price: 100,
        stock: 1000,
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(p.status);
    product = p.body;
    sportsOwner = await freshUser('صاحب ملعب مرجع الدفع الأول');
    sports = await makeVendor(sportsOwner, 'sports', uniq('ملعب مرجع الدفع'));
    await setPay(sportsOwner, sports.id);
    const f = await req(
      'POST',
      `/resources/vendor/${sports.id}`,
      sportsOwner.token,
      {
        categoryId: cats['sports'],
        type: 'field',
        nameAr: uniq('ملعب مرجع دفع'),
        pricePerUnit: 200,
        workingHours: { from: '08:00', to: '23:00', slotMinutes: 60 },
      },
    );
    expect([200, 201]).toContain(f.status);
    field = f.body;
  });

  it('D409: cross-type race order/booking/subscription/ad same method+reference — exactly one winner, 3 Arabic 409, zero 500', async () => {
    const rn = ref();
    const custOrder = await freshUser('عميل سباق مرجع الطلب الأول');
    const custBooking = await freshUser('عميل سباق مرجع الحجز الأول');
    const custAd = await freshUser('عميل سباق مرجع الإعلان الأول');
    const order = await makeOrder(custOrder);
    const bk = await makeBooking(custBooking);
    const { owner, vendor } = await subVendor(150);
    const results = await Promise.all([
      orderReceipt(custOrder, order, rn),
      bookingReceipt(custBooking, bk, rn),
      subReceipt(owner, vendor, rn),
      adCreate(custAd, rn),
    ]);
    expectOneWinner(results, 4);
  });

  it('D409: sequential subscription-first then order/ad same reference — both Arabic 409', async () => {
    const rn = ref();
    const { owner, vendor } = await subVendor(150);
    expect([200, 201]).toContain((await subReceipt(owner, vendor, rn)).status);
    const cust = await freshUser('عميل مرجع تسلسلي الأول');
    const order = await makeOrder(cust);
    const dupOrder = await orderReceipt(cust, order, rn);
    expect(dupOrder.status).toBe(409);
    expect(msgOf(dupOrder)).toMatch(ARABIC);
    const dupAd = await adCreate(cust, rn);
    expect(dupAd.status).toBe(409);
    expect(msgOf(dupAd)).toMatch(ARABIC);
  });

  it('D409: sequential ad-first then subscription/order same reference — both Arabic 409', async () => {
    const rn = ref();
    const cust = await freshUser('معلن مرجع تسلسلي الأول');
    expect([200, 201]).toContain((await adCreate(cust, rn)).status);
    const { owner, vendor } = await subVendor(150);
    const dupSub = await subReceipt(owner, vendor, rn);
    expect(dupSub.status).toBe(409);
    expect(msgOf(dupSub)).toMatch(ARABIC);
    const cust2 = await freshUser('عميل بعد إعلان مرجع الأول');
    const order = await makeOrder(cust2);
    expect((await orderReceipt(cust2, order, rn)).status).toBe(409);
  });

  it('D409: wallet subscription vs vodafone_cash order race — one winner (compatible methods)', async () => {
    const rn = ref();
    const { owner, vendor } = await subVendor(150);
    const cust = await freshUser('عميل محفظة مرجع الأول');
    const order = await makeOrder(cust, 'vodafone_cash');
    const results = await Promise.all([
      subReceipt(owner, vendor, rn, 150, 'wallet'),
      orderReceipt(cust, order, rn, 'vodafone_cash'),
    ]);
    expectOneWinner(results, 2);
  });

  it('D409: same number under a different method stays allowed (soft warning, no rejection)', async () => {
    const rn = ref();
    const cust = await freshUser('عميل وسيلة مختلفة الأول');
    const order = await makeOrder(cust, 'instapay');
    expect([200, 201]).toContain(
      (await orderReceipt(cust, order, rn, 'instapay')).status,
    );
    const cust2 = await freshUser('عميل وسيلة مختلفة الثاني');
    const bk = await makeBooking(cust2, 'vodafone_cash');
    const second = await bookingReceipt(cust2, bk, rn, 'vodafone_cash');
    expect([200, 201]).toContain(second.status);
  });

  it('D410: agree-terms x4 — one winner, 3 Arabic 409, exactly one notification, sequential repeat idempotent', async () => {
    const { owner, vendor } = await subVendor(180, false);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        req(
          'POST',
          `/subscriptions/vendor/${vendor.id}/agree-terms`,
          owner.token,
          {},
        ),
      ),
    );
    expectOneWinner(results, 4);
    const title = 'وافقت على الشروط — ادفع الاشتراك';
    const notices = (await bell(owner.token)).filter(
      (n) => n.titleAr === title,
    );
    expect(notices).toHaveLength(1);
    const again = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(again.status);
    const notices2 = (await bell(owner.token)).filter(
      (n) => n.titleAr === title,
    );
    expect(notices2).toHaveLength(1);
  });

  it('D410: commission-only agree x4 — one winner, losers 409, one activation notification', async () => {
    const owner = await freshUser('صاحب عمولة موافقة الأول');
    const vendor = await makeVendor(
      owner,
      'supermarkets',
      uniq('نشاط عمولة موافقة'),
      {
        revenueModel: 'commission',
        amountMonthly: 0,
        commissionPercent: 5,
      },
    );
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        req(
          'POST',
          `/subscriptions/vendor/${vendor.id}/agree-terms`,
          owner.token,
          {},
        ),
      ),
    );
    expectOneWinner(results, 4);
    const notices = (await bell(owner.token)).filter(
      (n) => n.titleAr === 'تم الموافقة على كونك تاجر',
    );
    expect(notices).toHaveLength(1);
  });

  it('D440: burst of 12 concurrent agree-terms for different vendors — zero 500, all succeed, one notification each', async () => {
    const pending: { owner: ApiRow; vendor: ApiRow }[] = [];
    for (let i = 0; i < 12; i++) pending.push(await subVendor(150 + i, false));
    const results = await Promise.all(
      pending.map(({ owner, vendor }) =>
        req(
          'POST',
          `/subscriptions/vendor/${vendor.id}/agree-terms`,
          owner.token,
          {},
        ),
      ),
    );
    expect(results.some((r) => Number(r.status) >= 500)).toBe(false);
    for (const r of asRows(results)) expect([200, 201]).toContain(r.status);
    for (const { owner } of pending) {
      const notices = (await bell(owner.token)).filter(
        (n) => n.titleAr === 'وافقت على الشروط — ادفع الاشتراك',
      );
      expect(notices).toHaveLength(1);
    }
  });

  const e2eDbUrl = process.env.DATABASE_URL || process.env.E2E_DB_URL;
  const itDb = e2eDbUrl ? it : it.skip;
  itDb(
    'D410: agree blocked by another process advisory lock — loser gets Arabic 409, no second notification',
    async () => {
      const { owner, vendor } = await subVendor(190, false);
      const view = await req(
        'GET',
        `/subscriptions/vendor/${vendor.id}/activation`,
        owner.token,
      );
      expect(view.status).toBe(200);
      const pendingTerms = {
        ...view.body.pendingTerms,
        agreedAt: new Date().toISOString(),
      };
      const db = new PgClient({ connectionString: e2eDbUrl });
      await db.connect();
      try {
        // Simulate the winner in ANOTHER process: hold the advisory
        // lock, then commit agreedAt and release it.
        await db.query('BEGIN');
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `vendor-terms:${vendor.id}`,
        ]);
        const agreePromise = req(
          'POST',
          `/subscriptions/vendor/${vendor.id}/agree-terms`,
          owner.token,
          {},
        );
        // Deterministic: wait until the server is actually queued on
        // the advisory lock (try failed => contended) before releasing.
        let waiting = 0;
        for (let i = 0; i < 100 && waiting < 1; i++) {
          const q = await db.query(
            "SELECT count(*)::int AS c FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
          );
          waiting = Number(q.rows[0].c);
          if (waiting < 1) await new Promise((r) => setTimeout(r, 100));
        }
        expect(waiting).toBeGreaterThanOrEqual(1);
        await db.query(
          'UPDATE vendors SET "pendingTerms" = $1::jsonb, "termsAgreedAt" = now() WHERE id = $2',
          [JSON.stringify(pendingTerms), vendor.id],
        );
        await db.query('COMMIT');
        const loser = await agreePromise;
        expect(loser.status).toBe(409);
        expect(msgOf(loser)).toMatch(ARABIC);
        const notices = (await bell(owner.token)).filter(
          (n) => n.titleAr === 'وافقت على الشروط — ادفع الاشتراك',
        );
        expect(notices).toHaveLength(0);
        // Sequential repeat afterwards stays idempotent, still no bell.
        const again = await req(
          'POST',
          `/subscriptions/vendor/${vendor.id}/agree-terms`,
          owner.token,
          {},
        );
        expect([200, 201]).toContain(again.status);
        const notices2 = (await bell(owner.token)).filter(
          (n) => n.titleAr === 'وافقت على الشروط — ادفع الاشتراك',
        );
        expect(notices2).toHaveLength(0);
      } finally {
        await db.query('ROLLBACK').catch(() => null);
        await db.end().catch(() => null);
      }
    },
  );

  // R4-D452 — agree x grant-trial / change-fees serialise
  // CROSS-PROCESS on `vendor-terms:<vendorId>`. An external PG
  // client plays the winner in another process: it holds the
  // advisory lock, the server request must queue on it
  // (deterministic pg_locks wait, no guessed sleep), the winner
  // commits, and only then does the queued request apply —
  // sequentially on the committed state, never overwriting it.
  // Before D452 grant/change took no advisory lock, so they never
  // queued and could overwrite the winner's pendingTerms.
  async function queuedBehindExternalLock(
    vendorId: string,
    fire: () => Promise<{ status: number; body: ApiRow }>,
    mutate: (db: DbClient) => Promise<void>,
  ) {
    const db = new PgClient({ connectionString: e2eDbUrl });
    await db.connect();
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `vendor-terms:${vendorId}`,
      ]);
      const pending = fire();
      let waiting = 0;
      for (let i = 0; i < 100 && waiting < 1; i++) {
        const q = await db.query(
          "SELECT count(*)::int AS c FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
        );
        waiting = Number(q.rows[0].c);
        if (waiting < 1) await new Promise((r) => setTimeout(r, 100));
      }
      expect(waiting).toBeGreaterThanOrEqual(1);
      await mutate(db);
      await db.query('COMMIT');
      return await pending;
    } finally {
      await db.query('ROLLBACK').catch(() => null);
      await db.end().catch(() => null);
    }
  }
  const futureDay = (days: number) =>
    new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
  async function agreedPending(vendor: ApiRow, owner: ApiRow) {
    const view = await req(
      'GET',
      `/subscriptions/vendor/${vendor.id}/activation`,
      owner.token,
    );
    expect(view.status).toBe(200);
    return { ...view.body.pendingTerms, agreedAt: new Date().toISOString() };
  }

  itDb(
    'D452: grant-trial blocked by another process agree — trial applies on agreed terms, agreedAt preserved, one trial bell',
    async () => {
      const { owner, vendor } = await subVendor(190, false);
      const pendingTerms = await agreedPending(vendor, owner);
      const grant = await queuedBehindExternalLock(
        vendor.id,
        () =>
          req('POST', `/subscriptions/vendor/${vendor.id}/grant-trial`, admin, {
            days: 7,
          }),
        async (db: DbClient) => {
          await db.query(
            'UPDATE vendors SET "pendingTerms" = $1::jsonb, "termsAgreedAt" = now(), "activationState" = $2 WHERE id = $3',
            [JSON.stringify(pendingTerms), 'pending_payment', vendor.id],
          );
        },
      );
      expect([200, 201]).toContain(grant.status);
      expect(asRow(grant.body).activationState).toBe('trial');
      expect(asRow(grant.body).pendingTerms.kind).toBe('trial');
      expect(asRow(grant.body).pendingTerms.amountMonthly).toBe(190);
      expect(asRow(grant.body).pendingTerms.agreedAt).toBeTruthy();
      const notices = await bell(owner.token);
      expect(
        notices.filter((n) => n.titleAr === 'بدأت فترة تجربتك كتاجر'),
      ).toHaveLength(1);
      expect(
        notices.filter((n) => n.titleAr === 'وافقت على الشروط — ادفع الاشتراك'),
      ).toHaveLength(0);
    },
  );

  itDb(
    'D452: change-fees blocked by another process agree — new terms supersede sequentially, one fee-change bell',
    async () => {
      const { owner, vendor } = await subVendor(190, false);
      const pendingTerms = await agreedPending(vendor, owner);
      const change = await queuedBehindExternalLock(
        vendor.id,
        () =>
          req('POST', `/subscriptions/vendor/${vendor.id}/change-fees`, admin, {
            amountMonthly: 240,
            effectiveDate: futureDay(30),
          }),
        async (db: DbClient) => {
          await db.query(
            'UPDATE vendors SET "pendingTerms" = $1::jsonb, "termsAgreedAt" = now(), "activationState" = $2 WHERE id = $3',
            [JSON.stringify(pendingTerms), 'pending_payment', vendor.id],
          );
        },
      );
      expect([200, 201]).toContain(change.status);
      expect(asRow(change.body).pendingTerms.kind).toBe('fee_change');
      expect(asRow(change.body).pendingTerms.amountMonthly).toBe(240);
      expect(asRow(change.body).pendingTerms.agreedAt).toBeFalsy();
      const notices = await bell(owner.token);
      expect(
        notices.filter(
          (n) => n.titleAr === 'رسوم جديدة لنشاطك — راجعها واضغط موافق',
        ),
      ).toHaveLength(1);
    },
  );

  itDb(
    'D452: agree blocked by another process grant-trial — agrees inside trial, trialEndsAt unchanged, one agreed bell',
    async () => {
      const { owner, vendor } = await subVendor(190, false);
      const view = await req(
        'GET',
        `/subscriptions/vendor/${vendor.id}/activation`,
        owner.token,
      );
      expect(view.status).toBe(200);
      const pendingTerms = {
        ...view.body.pendingTerms,
        kind: 'trial',
        agreedAt: null,
      };
      const trialEndsAt = futureDay(6);
      const agree = await queuedBehindExternalLock(
        vendor.id,
        () =>
          req(
            'POST',
            `/subscriptions/vendor/${vendor.id}/agree-terms`,
            owner.token,
            {},
          ),
        async (db: DbClient) => {
          await db.query(
            'UPDATE vendors SET "pendingTerms" = $1::jsonb, "activationState" = $2, "trialEndsAt" = $3, "trialDays" = 7 WHERE id = $4',
            [JSON.stringify(pendingTerms), 'trial', trialEndsAt, vendor.id],
          );
        },
      );
      expect([200, 201]).toContain(agree.status);
      expect(asRow(agree.body).activationState).toBe('trial');
      expect(asRow(agree.body).trialEndsAt).toBe(trialEndsAt);
      expect(asRow(agree.body).pendingTerms.kind).toBe('trial');
      expect(asRow(agree.body).pendingTerms.agreedAt).toBeTruthy();
      const notices = await bell(owner.token);
      expect(
        notices.filter((n) => n.titleAr === 'وافقت على الشروط'),
      ).toHaveLength(1);
      expect(
        notices.filter((n) => n.titleAr === 'بدأت فترة تجربتك كتاجر'),
      ).toHaveLength(0);
    },
  );

  itDb(
    'D452: agree blocked by another process change-fees — agrees to the NEW terms, never overwrites them',
    async () => {
      const { owner, vendor } = await subVendor(190, false);
      const view = await req(
        'GET',
        `/subscriptions/vendor/${vendor.id}/activation`,
        owner.token,
      );
      expect(view.status).toBe(200);
      const pendingTerms = {
        ...view.body.pendingTerms,
        kind: 'fee_change',
        amountMonthly: 260,
        effectiveDate: futureDay(30),
        agreedAt: null,
        paidConfirmedAt: null,
      };
      const agree = await queuedBehindExternalLock(
        vendor.id,
        () =>
          req(
            'POST',
            `/subscriptions/vendor/${vendor.id}/agree-terms`,
            owner.token,
            {},
          ),
        async (db: DbClient) => {
          await db.query(
            'UPDATE vendors SET "pendingTerms" = $1::jsonb, "activationState" = $2, "termsAgreedAt" = NULL WHERE id = $3',
            [JSON.stringify(pendingTerms), 'active', vendor.id],
          );
        },
      );
      expect([200, 201]).toContain(agree.status);
      expect(Boolean(asRow(agree.body).needsPayment)).toBe(true);
      expect(asRow(agree.body).pendingTerms.kind).toBe('fee_change');
      expect(asRow(agree.body).pendingTerms.amountMonthly).toBe(260);
      expect(asRow(agree.body).pendingTerms.agreedAt).toBeTruthy();
      const notices = await bell(owner.token);
      expect(
        notices.filter((n) => n.titleAr === 'وافقت على الرسوم الجديدة'),
      ).toHaveLength(1);
    },
  );

  it('D409: commission receipt first, then order/ad same method+reference — Arabic 409; order first, then commission — Arabic 409', async () => {
    const rn = ref();
    const first = await commissionVendorWithOwed();
    expect([200, 201]).toContain(
      (await commissionReceipt(first.owner, first.vendor, rn, first.owed))
        .status,
    );
    const cust = await freshUser('عميل بعد عمولة مرجع الأول');
    const order = await makeOrder(cust);
    const dupOrder = await orderReceipt(cust, order, rn);
    expect(dupOrder.status).toBe(409);
    expect(msgOf(dupOrder)).toMatch(ARABIC);
    const dupAd = await adCreate(cust, rn);
    expect(dupAd.status).toBe(409);
    expect(msgOf(dupAd)).toMatch(ARABIC);
    // Reverse direction with a second accrued commission vendor.
    const rn2 = ref();
    const cust2 = await freshUser('عميل قبل عمولة مرجع الأول');
    const order2 = await makeOrder(cust2);
    expect([200, 201]).toContain(
      (await orderReceipt(cust2, order2, rn2)).status,
    );
    const second = await commissionVendorWithOwed();
    const dupComm = await commissionReceipt(
      second.owner,
      second.vendor,
      rn2,
      second.owed,
    );
    expect(dupComm.status).toBe(409);
    expect(msgOf(dupComm)).toMatch(ARABIC);
  });

  it('D409: booking mark-paid with reference already used by subscription/ad — Arabic 409; mark-paid first, then order same reference — Arabic 409', async () => {
    const rn = ref();
    const { owner, vendor } = await subVendor(150);
    expect([200, 201]).toContain((await subReceipt(owner, vendor, rn)).status);
    const cust = await freshUser('عميل تأكيد دفع مرجع الأول');
    const bk = await makeBooking(cust);
    const dupMark = await markPaid(cust, bk, rn);
    expect(dupMark.status).toBe(409);
    expect(msgOf(dupMark)).toMatch(ARABIC);
    const rnAd = ref();
    expect([200, 201]).toContain((await adCreate(cust, rnAd)).status);
    const bkAd = await makeBooking(cust);
    expect((await markPaid(cust, bkAd, rnAd)).status).toBe(409);
    // Reverse: mark-paid first wins, order with same reference loses.
    const rn2 = ref();
    const cust2 = await freshUser('عميل تأكيد دفع مرجع الثاني');
    const bk2 = await makeBooking(cust2);
    expect([200, 201]).toContain((await markPaid(cust2, bk2, rn2)).status);
    const order = await makeOrder(cust2);
    const dupOrder = await orderReceipt(cust2, order, rn2);
    expect(dupOrder.status).toBe(409);
    expect(msgOf(dupOrder)).toMatch(ARABIC);
  });

  it('D409: bank ad vs bank_transfer order/subscription same reference — one winner, Arabic 409 both directions', async () => {
    const rn = ref();
    const cust = await freshUser('معلن بنكي مرجع الأول');
    expect([200, 201]).toContain((await adCreate(cust, rn, 'bank')).status);
    const cust2 = await freshUser('عميل تحويل بنكي مرجع الأول');
    const order = await makeOrder(cust2, 'bank_transfer');
    const dupOrder = await orderReceipt(cust2, order, rn, 'bank_transfer');
    expect(dupOrder.status).toBe(409);
    expect(msgOf(dupOrder)).toMatch(ARABIC);
    const { owner, vendor } = await subVendor(150);
    const dupSub = await subReceipt(owner, vendor, rn, 150, 'bank_transfer');
    expect(dupSub.status).toBe(409);
    expect(msgOf(dupSub)).toMatch(ARABIC);
    // Reverse: bank_transfer order first, bank ad loses.
    const rn2 = ref();
    const order2 = await makeOrder(cust2, 'bank_transfer');
    expect([200, 201]).toContain(
      (await orderReceipt(cust2, order2, rn2, 'bank_transfer')).status,
    );
    const dupAd = await adCreate(cust, rn2, 'bank');
    expect(dupAd.status).toBe(409);
    expect(msgOf(dupAd)).toMatch(ARABIC);
  });

  it('D409: rejected subscription receipt frees reference for its owner across types (order resubmit OK), never for another user (409)', async () => {
    const rn = ref();
    const { owner, vendor } = await subVendor(150);
    const submitted = await subReceipt(owner, vendor, rn);
    expect([200, 201]).toContain(submitted.status);
    const rejected = await req(
      'POST',
      `/subscriptions/receipts/${submitted.body.id}/reject`,
      admin,
      { reason: 'رقم غير واضح' },
    );
    expect([200, 201]).toContain(rejected.status);
    // Another user first: still blocked — rejected frees owner only.
    const other = await freshUser('عميل مرفوض مرجع غيره الأول');
    const otherOrder = await makeOrder(other);
    const dupOther = await orderReceipt(other, otherOrder, rn);
    expect(dupOther.status).toBe(409);
    expect(msgOf(dupOther)).toMatch(ARABIC);
    // The owner himself resubmits the same reference on an order.
    const ownOrder = await makeOrder(owner);
    expect([200, 201]).toContain(
      (await orderReceipt(owner, ownOrder, rn)).status,
    );
  });

  it('D410: agree-terms during trial x4 — one winner, 3 Arabic 409, exactly one vendor_terms_agreed bell, trialEndsAt unchanged, sequential repeat idempotent with no new bell', async () => {
    const { owner, vendor } = await subVendor(170, false);
    const trial = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/grant-trial`,
      admin,
      { days: 7 },
    );
    expect([200, 201]).toContain(trial.status);
    expect(trial.body.activationState).toBe('trial');
    const trialEndsAt = trial.body.trialEndsAt;
    expect(trialEndsAt).toBeTruthy();
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        req(
          'POST',
          `/subscriptions/vendor/${vendor.id}/agree-terms`,
          owner.token,
          {},
        ),
      ),
    );
    expectOneWinner(results, 4);
    const agreed = (await bell(owner.token)).filter(
      (n) => n.titleAr === 'وافقت على الشروط',
    );
    expect(agreed).toHaveLength(1);
    const view = await req(
      'GET',
      `/subscriptions/vendor/${vendor.id}/activation`,
      owner.token,
    );
    expect(view.status).toBe(200);
    expect(view.body.activationState).toBe('trial');
    expect(view.body.trialEndsAt).toBe(trialEndsAt);
    const again = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(again.status);
    const agreed2 = (await bell(owner.token)).filter(
      (n) => n.titleAr === 'وافقت على الشروط',
    );
    expect(agreed2).toHaveLength(1);
  });
});
