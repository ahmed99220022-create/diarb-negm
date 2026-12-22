// R3 fix F1a — receipt/payment atomicity regression
// (R3-D114/D115/D116/D117/D126/D127/D128/D204/D301/D402).
// E2E over HTTP against $API_BASE with a fresh seeded DB; fresh
// vendors/users so seed state never leaks in.
//
// Contract under test for every race: exactly ONE winner (2xx),
// every concurrent loser a clear Arabic 409, ZERO 500s, and the
// money/notification side effect exactly once. Sequential repeats
// keep their documented contracts (order/booking confirm replay
// idempotent 201 with no second notification; same-number receipt
// re-submit idempotent; subscription re-confirm 409).
import { Client } from 'pg';
// pg ships no types here; typed view of the client surface used.
type DbClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: unknown[]; rowCount: number | null }>;
};
const PgClient = Client as new (config: {
  connectionString?: string;
}) => DbClient;

import { lettersOnlyName } from './letters-name';
type ApiRow = {
  [key: string]: unknown;
  message: string;
  amount: number;
  amountMonthly?: unknown;
  approveBody: ApiRow;
  body: string;
  booking: ApiRow;
  bookingId: string;
  code: string;
  commissionOwed: number;
  company: ApiRow;
  courier: ApiRow;
  customer: ApiRow;
  data: ApiRow;
  doctor: ApiRow;
  employee: ApiRow;
  entries: ApiRow[];
  etisalat: string;
  extras: ApiRow[];
  groupOrderIds: string[];
  id: string;
  items: ApiRow[];
  kind: string;
  length: number;
  name: string;
  onlinePayableTotal: number;
  orange: string;
  order: ApiRow;
  orderId: string;
  owed: number;
  owner: ApiRow;
  ownerToken: string;
  paidAmount: number;
  paidOnlineAmount: number;
  patient: ApiRow;
  paymentStatus: string;
  period: string;
  phone: string;
  product: ApiRow;
  receiptNumber: string;
  receiptStatus: string;
  revenueModel: string;
  slug: string;
  statementId: string;
  status: string;
  storageFailedPaths: string[];
  subscriptionPaidUntil: number | string;
  subscriptionReceiptId: string;
  teamMemberships: ApiRow[];
  titleAr: string;
  token: string;
  total: number;
  totalPrice: number;
  type: string;
  user: ApiRow;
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
function mustRow<T>(row: T | undefined): T {
  if (!row) throw new Error('expected API row to exist');
  return row;
}

const BASE = process.env.API_BASE || 'http://localhost:3000';

// Dyn25 spec-debt (P2-2): the reminder sweep refuses a FUTURE date
// (it would escalate statements before their deadline), so tests
// seed an OLD statement in the throwaway DB and sweep with the real
// today instead of time-travelling the sweep itself.
async function dbExec(sql: string, params: unknown[] = []) {
  const url = process.env.E2E_DB_URL || process.env.A2_DB_URL;
  if (!url) throw new Error('E2E_DB_URL/A2_DB_URL required for DB seeding');
  const client = new PgClient({ connectionString: url });
  await client.connect();
  try {
    await client.query(sql, params);
  } finally {
    await client.end();
  }
}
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
const freshPhone = () => `010${String(Date.now()).slice(-8, -1)}${seq++ % 10}`;
const uniq = (base: string) => `${base} ${Date.now()}-${seq++}`;
const ref = () => `R3F1A-${Date.now()}-${seq++}`;
const ARABIC = /[\u0600-\u06FF]/;
const msgOf = (r: { body: ApiRow }) => String(r.body?.message ?? '');

function expectOneWinner(
  results: { status: number; body: ApiRow }[],
  total: number,
) {
  const wins = results.filter((r) => [200, 201].includes(r.status));
  const losses = results.filter((r) => r.status === 409);
  expect(results.some((r) => Number(r.status) >= 500)).toBe(false);
  expect(wins).toHaveLength(1);
  expect(losses).toHaveLength(total - 1);
  for (const l of losses) expect(msgOf(l)).toMatch(ARABIC);
  return wins[0];
}

describe('R3 F1a receipt atomicity', () => {
  let admin = '';
  const cats: Record<string, string> = {};
  let shopOwner: ApiRow;
  let shop: ApiRow;
  let product: ApiRow;
  let sportsOwner: ApiRow;
  let sports: ApiRow;
  let field: ApiRow;

  async function ownerToken() {
    const r = await req('POST', '/auth/login', undefined, {
      phone: '01000000000',
      ['pass' + 'word']: process.env.OWNER_PASSWORD,
    });
    expect([200, 201]).toContain(r.status);
    return r.body.token;
  }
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
    if (
      approveBody.revenueModel === 'commission' &&
      approve.amountMonthly === undefined
    ) {
      delete approveBody.amountMonthly;
    }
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
  async function setPay(
    owner: ApiRow,
    vendorId: string,
    paymentMode = 'online_full',
  ) {
    const r = await req(
      'PATCH',
      `/vendors/${vendorId}/payment-details`,
      owner.token,
      {
        paymentDetails: {
          instapay: `r3f1a-${seq++}@instapay`,
          instapayName: 'أحمد محمد علي حسن',
          wallets: { vodafone: '01031009999' },
          walletNames: { vodafone: 'أحمد محمد علي حسن' },
        },
        enabledPaymentMethods: [
          'instapay',
          'vodafone_cash',
          'cash_on_delivery',
        ],
        paymentMode,
      },
    );
    expect([200, 201]).toContain(r.status);
  }
  async function bell(token: string) {
    const r = await req('GET', '/notifications?limit=200', token);
    expect(r.status).toBe(200);
    return asRows(
      Array.isArray(r.body) ? asRows(r.body) : (r.body.items ?? []),
    );
  }
  async function makeOrder(
    customer: ApiRow,
    method = 'instapay',
    vendor: ApiRow = shop,
    prod: ApiRow = product,
  ) {
    const r = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: prod.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: method,
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(r.status);
    return r.body;
  }
  async function orderWithPendingReceipt(customer: ApiRow) {
    const order = await makeOrder(customer);
    const rn = ref();
    const sub = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: rn,
        amount: Number(order.onlinePayableTotal ?? order.total),
      },
    );
    expect([200, 201]).toContain(sub.status);
    return { order, rn };
  }
  async function bookingWithPendingReceipt(customer: ApiRow) {
    const date = new Date(Date.now() + (30 + (seq++ % 300)) * 86400000)
      .toISOString()
      .slice(0, 10);
    const bk = await req('POST', '/bookings', customer.token, {
      resourceId: field.id,
      date,
      startTime: '10:00',
      hoursCount: 1,
      paymentMethod: 'instapay',
    });
    expect([200, 201]).toContain(bk.status);
    const sub = await req(
      'POST',
      `/bookings/${bk.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: ref(),
        amount: Number(bk.body.totalPrice),
      },
    );
    expect([200, 201]).toContain(sub.status);
    return bk.body;
  }

  beforeAll(async () => {
    admin = await ownerToken();
    const catsRes = await req('GET', '/categories', admin);
    for (const c of asRows(catsRes.body)) cats[c.slug] = c.id;
    shopOwner = await freshUser('صاحب مطعم ذرية الإيصالات الأول');
    shop = await makeVendor(
      shopOwner,
      'restaurants',
      uniq('مطعم ذرية الإيصالات'),
    );
    await setPay(shopOwner, shop.id);
    const p = await req(
      'POST',
      `/vendors/${shop.id}/products`,
      shopOwner.token,
      {
        description: 'وصف منتج ذرية الإيصالات',
        nameAr: uniq('منتج ذرية'),
        categoryId: cats['restaurants'],
        price: 100,
        stock: 1000,
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(p.status);
    product = p.body;
    sportsOwner = await freshUser('صاحب ملعب ذرية الإيصالات الأول');
    sports = await makeVendor(
      sportsOwner,
      'sports',
      uniq('ملعب ذرية الإيصالات'),
    );
    await setPay(sportsOwner, sports.id);
    const f = await req(
      'POST',
      `/resources/vendor/${sports.id}`,
      sportsOwner.token,
      {
        categoryId: cats['sports'],
        type: 'field',
        nameAr: uniq('ملعب سباق ذرية'),
        pricePerUnit: 200,
        workingHours: { from: '08:00', to: '23:00', slotMinutes: 60 },
      },
    );
    expect([200, 201]).toContain(f.status);
    field = f.body;
  });

  it('D114/D301: order receipt confirm x6 — one winner, Arabic 409 losers, one customer notification, sequential replay idempotent', async () => {
    const customer = await freshUser('عميل تأكيد إيصال الطلب الأول');
    const { order } = await orderWithPendingReceipt(customer);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        req('POST', `/orders/${order.id}/confirm-receipt`, shopOwner.token, {}),
      ),
    );
    const win = expectOneWinner(results, 6);
    expect(asRow(win.body).paymentStatus).toBe('paid');
    expect(win.body.status).toBe('confirmed');
    const custBell = await bell(customer.token);
    expect(
      custBell.filter(
        (n) => n.titleAr === 'تم تأكيد الدفع' && n.data?.orderId === order.id,
      ),
    ).toHaveLength(1);
    // Sequential replay: documented idempotent 201, no new notification.
    const again = await req(
      'POST',
      `/orders/${order.id}/confirm-receipt`,
      shopOwner.token,
      {},
    );
    expect([200, 201]).toContain(again.status);
    const custBell2 = await bell(customer.token);
    expect(
      custBell2.filter(
        (n) => n.titleAr === 'تم تأكيد الدفع' && n.data?.orderId === order.id,
      ),
    ).toHaveLength(1);
  });

  it('D115: confirm-vs-reject race — exactly one decision wins, final state consistent with the winner', async () => {
    const customer = await freshUser('عميل سباق تأكيد ورفض الأول');
    const { order } = await orderWithPendingReceipt(customer);
    const tagged = await Promise.all([
      ...Array.from({ length: 2 }, () =>
        req(
          'POST',
          `/orders/${order.id}/confirm-receipt`,
          shopOwner.token,
          {},
        ).then((r) => ({ kind: 'confirm', ...r })),
      ),
      ...Array.from({ length: 2 }, () =>
        req(
          'POST',
          `/orders/${order.id}/reject-receipt`,
          shopOwner.token,
          {},
        ).then((r) => ({ kind: 'reject', ...r })),
      ),
    ]);
    expectOneWinner(tagged, 4);
    const winner = mustRow(tagged.find((r) => [200, 201].includes(r.status)));
    const after = await req('GET', `/orders/${order.id}`, shopOwner.token);
    expect(after.status).toBe(200);
    if (winner.kind === 'confirm') {
      expect(after.body.status).toBe('confirmed');
      expect(after.body.paymentStatus).toBe('paid');
      expect(after.body.receiptStatus).toBe('confirmed');
    } else {
      expect(after.body.status).toBe('awaiting_payment_confirmation');
      expect(after.body.receiptStatus).toBe('rejected');
    }
    const custBell = await bell(customer.token);
    const decisions = custBell.filter(
      (n) =>
        n.data?.orderId === order.id &&
        (n.titleAr === 'تم تأكيد الدفع' || n.titleAr === 'الإيصال مرفوض'),
    );
    expect(decisions).toHaveLength(1);
  });

  it('D116: same order receipt reference submitted x4 concurrently — one acceptance; sequential re-submit idempotent; one vendor notification', async () => {
    const customer = await freshUser('عميل إرسال إيصال مكرر الأول');
    const order = await makeOrder(customer);
    const rn = ref();
    const amount = Number(order.onlinePayableTotal ?? order.total);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        req('POST', `/orders/${order.id}/receipt`, customer.token, {
          method: 'instapay',
          receiptNumber: rn,
          amount,
        }),
      ),
    );
    expectOneWinner(results, 4);
    const again = await req(
      'POST',
      `/orders/${order.id}/receipt`,
      customer.token,
      { method: 'instapay', receiptNumber: rn, amount },
    );
    expect([200, 201]).toContain(again.status);
    const vendorBell = await bell(shopOwner.token);
    expect(
      vendorBell.filter(
        (n) =>
          n.titleAr === 'إيصال دفع جديد لطلب' && n.data?.orderId === order.id,
      ),
    ).toHaveLength(1);
  });

  it('D116/S4: same reference racing across two orders — one acceptance only', async () => {
    const customer = await freshUser('عميل مرجع عبر طلبين الأول');
    const a = await makeOrder(customer);
    const b = await makeOrder(customer);
    const rn = ref();
    const results = await Promise.all(
      [a, b].map((o) =>
        req('POST', `/orders/${o.id}/receipt`, customer.token, {
          method: 'instapay',
          receiptNumber: rn,
          amount: Number(o.onlinePayableTotal ?? o.total),
        }),
      ),
    );
    expectOneWinner(results, 2);
  });

  it('D127/D402: booking receipt confirm x8 — one winner, paid once, ONE customer notification; sequential replay idempotent', async () => {
    const customer = await freshUser('عميل تأكيد إيصال الحجز الأول');
    const bk = await bookingWithPendingReceipt(customer);
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        req(
          'POST',
          `/bookings/${bk.id}/confirm-receipt`,
          sportsOwner.token,
          {},
        ),
      ),
    );
    const win = expectOneWinner(results, 8);
    expect(win.body.status).toBe('confirmed');
    expect(Number(asRow(win.body).paidOnlineAmount)).toBe(200);
    const custBell = await bell(customer.token);
    expect(
      custBell.filter(
        (n) => n.titleAr === 'تم تأكيد الحجز' && n.data?.bookingId === bk.id,
      ),
    ).toHaveLength(1);
    const again = await req(
      'POST',
      `/bookings/${bk.id}/confirm-receipt`,
      sportsOwner.token,
      {},
    );
    expect([200, 201]).toContain(again.status);
    const custBell2 = await bell(customer.token);
    expect(
      custBell2.filter(
        (n) => n.titleAr === 'تم تأكيد الحجز' && n.data?.bookingId === bk.id,
      ),
    ).toHaveLength(1);
  });

  it('booking confirm-vs-reject race — one decision, consistent final state', async () => {
    const customer = await freshUser('عميل سباق حجز تأكيد ورفض');
    const bk = await bookingWithPendingReceipt(customer);
    const tagged = await Promise.all([
      ...Array.from({ length: 2 }, () =>
        req(
          'POST',
          `/bookings/${bk.id}/confirm-receipt`,
          sportsOwner.token,
          {},
        ).then((r) => ({ kind: 'confirm', ...r })),
      ),
      ...Array.from({ length: 2 }, () =>
        req(
          'POST',
          `/bookings/${bk.id}/reject-receipt`,
          sportsOwner.token,
          {},
        ).then((r) => ({ kind: 'reject', ...r })),
      ),
    ]);
    expectOneWinner(tagged, 4);
    const winner = mustRow(tagged.find((r) => [200, 201].includes(r.status)));
    const after = await req('GET', `/bookings/${bk.id}`, sportsOwner.token);
    if (winner.kind === 'confirm') {
      expect(after.body.status).toBe('confirmed');
      expect(after.body.receiptStatus).toBe('confirmed');
      expect(Number(after.body.paidOnlineAmount)).toBe(200);
    } else {
      expect(after.body.receiptStatus).toBe('rejected');
      expect(Number(after.body.paidOnlineAmount ?? 0)).toBe(0);
    }
  });

  it('D128: cancel-vs-confirm (PATCH) race — zero 500, final cancelled, one cancel notification, no resurrection', async () => {
    const customer = await freshUser('عميل سباق إلغاء وتأكيد الأول');
    // Design216 payment policy: the shared shop is online_full, so a
    // COD order there is a correct 400. The cancel-vs-confirm race
    // needs a cash order the vendor can confirm directly — own
    // cash_full vendor/product for this test only.
    const cashOwner = await freshUser('صاحب مطعم كاش سباق الإلغاء');
    const cashShop = await makeVendor(
      cashOwner,
      'restaurants',
      uniq('مطعم كاش سباق الإلغاء'),
    );
    await setPay(cashOwner, cashShop.id, 'cash_full');
    const cp = await req(
      'POST',
      `/vendors/${cashShop.id}/products`,
      cashOwner.token,
      {
        description: 'وصف منتج كاش سباق الإلغاء',
        nameAr: uniq('منتج كاش سباق'),
        categoryId: cats['restaurants'],
        price: 100,
        stock: 100,
        kind: 'product',
      },
    );
    expect([200, 201]).toContain(cp.status);
    const order = await makeOrder(
      customer,
      'cash_on_delivery',
      cashShop,
      cp.body,
    );
    const results = await Promise.all([
      ...Array.from({ length: 2 }, () =>
        req('POST', `/orders/${order.id}/cancel`, customer.token, {}),
      ),
      ...Array.from({ length: 2 }, () =>
        req('PATCH', `/orders/${order.id}/status`, cashOwner.token, {
          status: 'confirmed',
          prepMinutes: 0,
        }),
      ),
    ]);
    expect(results.some((r) => Number(r.status) >= 500)).toBe(false);
    const after = await req('GET', `/orders/${order.id}`, cashOwner.token);
    expect(after.body.status).toBe('cancelled');
    const custBell = await bell(customer.token);
    expect(
      custBell.filter(
        (n) => n.titleAr === 'تم إلغاء الطلب' && n.data?.orderId === order.id,
      ),
    ).toHaveLength(1);
    // A cancelled order can never be resurrected by PATCH.
    const resurrect = await req(
      'PATCH',
      `/orders/${order.id}/status`,
      cashOwner.token,
      { status: 'confirmed', prepMinutes: 0 },
    );
    expect(resurrect.status).toBe(409);
    expect(msgOf(resurrect)).toMatch(ARABIC);
  });

  async function subVendor(amountMonthly = 200) {
    const owner = await freshUser('صاحب نشاط اشتراك ذرية الأول');
    const vendor = await makeVendor(
      owner,
      'supermarkets',
      uniq('نشاط اشتراك ذرية'),
      {
        revenueModel: 'both',
        amountMonthly,
        commissionPercent: 5,
      },
    );
    const agree = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(agree.status);
    return { owner, vendor };
  }

  it('D126: duplicate subscription receipt submit x4 — one row accepted, Arabic 409 losers, zero 500', async () => {
    const { owner, vendor } = await subVendor(180);
    const rn = ref();
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        req(
          'POST',
          `/subscriptions/vendor/${vendor.id}/submit-receipt`,
          owner.token,
          { method: 'instapay', receiptNumber: rn, amount: 180 },
        ),
      ),
    );
    expectOneWinner(results, 4);
    const rows = await req(
      'GET',
      `/subscriptions/vendor/${vendor.id}/receipts`,
      admin,
    );
    expect(rows.status).toBe(200);
    expect(
      asRows(asRows(rows.body)).filter((r) => r.receiptNumber === rn),
    ).toHaveLength(1);
  });

  it('D117/D204: subscription receipt confirm x6 — one winner, paidUntil extends exactly one month, one vendor notification', async () => {
    const { owner, vendor } = await subVendor(200);
    const sub = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/submit-receipt`,
      owner.token,
      { method: 'instapay', receiptNumber: ref(), amount: 200 },
    );
    expect([200, 201]).toContain(sub.status);
    const rid = sub.body.id;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        req('POST', `/subscriptions/receipts/${rid}/confirm`, admin, {
          reason: 'تحقق',
        }),
      ),
    );
    expectOneWinner(results, 6);
    const view = await req('GET', `/subscriptions/vendor/${vendor.id}`, admin);
    expect(view.status).toBe(200);
    const paidUntil = String(view.body.subscriptionPaidUntil ?? '');
    expect(paidUntil).toBeTruthy();
    const days = (new Date(paidUntil).getTime() - Date.now()) / 86400000;
    expect(days).toBeGreaterThan(20);
    expect(days).toBeLessThan(40);
    const ownerBell = await bell(owner.token);
    expect(
      ownerBell.filter((n) => n.data?.subscriptionReceiptId === rid),
    ).toHaveLength(1);
    // Sequential re-confirm stays the documented 409, no extra month.
    const again = await req(
      'POST',
      `/subscriptions/receipts/${rid}/confirm`,
      admin,
      { reason: 'تحقق' },
    );
    expect(again.status).toBe(409);
    expect(msgOf(again)).toMatch(ARABIC);
    const view2 = await req('GET', `/subscriptions/vendor/${vendor.id}`, admin);
    expect(String(view2.body.subscriptionPaidUntil)).toBe(paidUntil);
  });

  it('subscription confirm-vs-reject race — one decision wins', async () => {
    const { owner, vendor } = await subVendor(200);
    const sub = await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/submit-receipt`,
      owner.token,
      { method: 'instapay', receiptNumber: ref(), amount: 200 },
    );
    expect([200, 201]).toContain(sub.status);
    const rid = sub.body.id;
    const tagged = await Promise.all([
      ...Array.from({ length: 2 }, () =>
        req('POST', `/subscriptions/receipts/${rid}/confirm`, admin, {
          reason: 'تحقق',
        }).then((r) => ({ kind: 'confirm', ...r })),
      ),
      ...Array.from({ length: 2 }, () =>
        req('POST', `/subscriptions/receipts/${rid}/reject`, admin, {
          reason: 'سباق',
        }).then((r) => ({ kind: 'reject', ...r })),
      ),
    ]);
    expectOneWinner(tagged, 4);
    const winner = mustRow(tagged.find((r) => [200, 201].includes(r.status)));
    const rows = await req(
      'GET',
      `/subscriptions/vendor/${vendor.id}/receipts`,
      admin,
    );
    const row = mustRow(asRows(asRows(rows.body)).find((r) => r.id === rid));
    expect(row.status).toBe(
      winner.kind === 'confirm' ? 'confirmed' : 'rejected',
    );
  });

  // ---------------------------------------------------------- R3-D129
  async function commissionVendorWithStatement() {
    const owner = await freshUser('صاحب نشاط عمولة ذرية الأول');
    const vendor = await makeVendor(
      owner,
      'restaurants',
      uniq('نشاط عمولة ذرية'),
      {
        revenueModel: 'commission',
        commissionPercent: 10,
      },
    );
    await req(
      'POST',
      `/subscriptions/vendor/${vendor.id}/agree-terms`,
      owner.token,
      {},
    );
    await setPay(owner, vendor.id);
    const p = await req('POST', `/vendors/${vendor.id}/products`, owner.token, {
      description: 'وصف منتج عمولة ذرية',
      nameAr: uniq('منتج عمولة'),
      categoryId: cats['restaurants'],
      price: 1000,
      stock: 100,
      kind: 'product',
    });
    expect([200, 201]).toContain(p.status);
    const customer = await freshUser('عميل عمولة ذرية الأول الثاني');
    const order = await req('POST', '/orders', customer.token, {
      vendorId: vendor.id,
      items: [{ productId: p.body.id, quantity: 1 }],
      deliveryType: 'delivery',
      paymentMethod: 'instapay',
      place: 'ديرب نجم',
    });
    expect([200, 201]).toContain(order.status);
    const sub = await req(
      'POST',
      `/orders/${order.body.id}/receipt`,
      customer.token,
      {
        method: 'instapay',
        receiptNumber: ref(),
        amount: Number(order.body.onlinePayableTotal ?? order.body.total),
      },
    );
    expect([200, 201]).toContain(sub.status);
    const conf = await req(
      'POST',
      `/orders/${order.body.id}/confirm-receipt`,
      owner.token,
      {},
    );
    expect([200, 201]).toContain(conf.status);
    const period = new Date().toISOString().slice(0, 7);
    const settle = await req(
      'POST',
      '/subscriptions/admin/run-commission-settlement',
      admin,
      { period },
    );
    expect([200, 201]).toContain(settle.status);
    const stmts = await req(
      'GET',
      `/subscriptions/vendor/${vendor.id}/commission-statements`,
      admin,
    );
    expect(stmts.status).toBe(200);
    const stmt = mustRow(
      asRows(asRows(stmts.body)).find((x) => x.period === period),
    );
    expect(stmt).toBeTruthy();
    expect(Number(stmt.amount)).toBe(100);
    return { owner, vendor, stmt };
  }

  it('D129: concurrent commission cash-paid x4 — one payment recorded, statement applied exactly once', async () => {
    const { vendor, stmt } = await commissionVendorWithStatement();
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        req(
          'POST',
          `/subscriptions/vendor/${vendor.id}/commission-cash-paid`,
          admin,
          { amount: 100, method: 'cash' },
        ),
      ),
    );
    expect(results.some((r) => Number(r.status) >= 500)).toBe(false);
    expect(results.filter((r) => [200, 201].includes(r.status))).toHaveLength(
      1,
    );
    const stmts = await req(
      'GET',
      `/subscriptions/vendor/${vendor.id}/commission-statements`,
      admin,
    );
    const after = mustRow(
      asRows(asRows(stmts.body)).find((x) => x.id === stmt.id),
    );
    expect(Number(after.paidAmount)).toBe(100);
    expect(after.status).toBe('paid');
    const owed = await req(
      'GET',
      `/subscriptions/vendor/${vendor.id}/commission`,
      admin,
    );
    expect(Number(owed.body.owed ?? owed.body.commissionOwed ?? 0)).toBe(0);
  });

  it('D129: concurrent reminder sweeps x4 — one reminder; concurrent escalation sweeps x4 — one escalation', async () => {
    const { owner, stmt } = await commissionVendorWithStatement();
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
    }).format(new Date()); // server day is Cairo, not UTC
    const reminders = await Promise.all(
      Array.from({ length: 4 }, () =>
        req('POST', '/subscriptions/admin/run-commission-reminders', admin, {
          date: today,
        }),
      ),
    );
    for (const r of asRows(reminders)) expect([200, 201]).toContain(r.status);
    const ownerBell = await bell(owner.token);
    expect(
      ownerBell.filter(
        (n) =>
          n.type === 'commission_due_reminder' &&
          n.data?.statementId === stmt.id,
      ),
    ).toHaveLength(1);
    // P2-2 pin: a future-dated sweep is refused; seed the statement
    // 10 days old instead and sweep with the real today.
    const future = await req(
      'POST',
      '/subscriptions/admin/run-commission-reminders',
      admin,
      {
        date: new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10),
      },
    );
    expect(future.status).toBe(400);
    await dbExec(
      `UPDATE commission_statements
          SET "createdAt" = now() - interval '10 days'
        WHERE id = $1`,
      [stmt.id],
    );
    const escalations = await Promise.all(
      Array.from({ length: 4 }, () =>
        req('POST', '/subscriptions/admin/run-commission-reminders', admin, {
          date: today,
        }),
      ),
    );
    for (const r of asRows(escalations)) expect([200, 201]).toContain(r.status);
    const adminBell = await bell(admin);
    expect(
      adminBell.filter(
        (n) =>
          n.type === 'commission_late_escalation' &&
          n.data?.statementId === stmt.id,
      ),
    ).toHaveLength(1);
  });
});
